// Load parse_economy_master.mjs output into Mongo. Shared by the CLI importer and the admin
// "Import JSON" endpoint.
//
// Upserts by importKey, so re-importing a corrected parse updates topic text in place and keeps
// _ids — which progress, bookmarks and notes point at — plus the admin-added facts / research.
// Topics an admin hand-edited (editedAt set) keep their edited body unless `overwriteEdited`.

import EconomyTopic, { SOURCES } from '../models/EconomyTopic.js';
import EconomyTheme from '../models/EconomyTheme.js';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { r2Client } from '../config/r2.js';
import { getSubject, getSubjectAsync, DEFAULT_BRAND, normBrand } from './masterSubjects.js';

export const imageStorageKey = (subject, key) => `master-images/${subject}/${key}`;

export const imageType = (key) => (key.endsWith('.jpg') ? 'image/jpeg' : 'image/png');

// Upload the parser's cropped images (images[].file in `dir`) to storage and give each its key
// (content hash, so re-running uploads nothing new). Mutates `parsed`; returns { uploaded, reused, missing }.
export const uploadParsedImages = async (parsed, dir, subject) => {
  const report = { uploaded: 0, reused: 0, missing: [] };
  for (const t of parsed?.topics || []) {
    for (const im of t.images || []) {
      if (im.key || !im.file) continue;
      const file = path.join(dir, path.basename(im.file));
      if (!fs.existsSync(file)) { report.missing.push(im.file); continue; }
      const bytes = fs.readFileSync(file);
      const ext = /\.jpe?g$/i.test(file) ? 'jpg' : 'png';
      im.key = `${crypto.createHash('sha1').update(bytes).digest('hex')}.${ext}`;
      const Key = imageStorageKey(subject, im.key);
      const exists = await r2Client.send(new HeadObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key })).then(() => true, () => false);
      if (exists) { report.reused++; continue; }
      await r2Client.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key, Body: bytes, ContentType: imageType(im.key), CacheControl: 'private, max-age=31536000, immutable' }));
      report.uploaded++;
    }
  }
  return report;
};

const MAX_TOPICS = 5000;
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

// Economy default keys predate the hub and stay unprefixed; other subjects start with the subject;
// non-default brand Master Files prefix with subject:brand so brands never collide.
export const importKeyOf = (t, subject = 'economy', brand = DEFAULT_BRAND) => {
  const b = normBrand(brand);
  const head = b === DEFAULT_BRAND
    ? (subject === 'economy' ? [] : [subject, t.testRef || ''])
    : [`${subject}:${b}`, t.testRef || ''];
  return [...head, t.source, (t.sourceTheme || '').toLowerCase(), t.number ?? '', (t.title || '').toLowerCase()]
    .join('|').replace(/\s+/g, ' ').slice(0, 400);
};

const cleanSpan = (s) => {
  if (!s || typeof s !== 'object') return null;
  const out = { t: clip(s.t, 4000) };
  if (s.b) out.b = 1;
  if (['g', 'c', 'y'].includes(s.hl)) out.hl = s.hl;
  if (['ok', 'no'].includes(s.m)) { out.m = s.m; out.t = ''; }
  return out.t || out.m ? out : null;
};

// box / table-row fields of a block (see the EconomyTopic model); nothing for a plain line
export const BLOCK_BOXES = ['context', 'trap', 'value', 'pyq', 'caption'];
export const blockExtras = (b, spansOf) => ({
  ...(BLOCK_BOXES.includes(b?.box) ? { box: b.box } : {}),
  ...(Array.isArray(b?.cells) && b.cells.length ? { cells: b.cells.slice(0, 12).map((c) => ({ spans: spansOf(c?.spans) })) } : {}),
});

const cleanSpans = (spans) => (Array.isArray(spans) ? spans : []).map(cleanSpan).filter(Boolean);
const cleanBlocks = (blocks) => (Array.isArray(blocks) ? blocks : [])
  .map((b) => ({
    level: Math.max(0, Math.min(3, Number(b?.level) || 0)),
    glyph: typeof b?.glyph === 'string' ? b.glyph.slice(0, 4) : null,
    heading: !!b?.heading,
    spans: cleanSpans(b?.spans),
    ...blockExtras(b, cleanSpans),
  }))
  .filter((b) => b.spans.length || b.cells);

// Images keep only entries that already have a storage key: the CLI importer uploads the parser's
// cropped files first (uploadParsedImages) and fills the keys in.
export const IMAGE_KEY_RE = /^[a-f0-9]{40}\.(png|jpg)$/;
const cleanImages = (images) => (Array.isArray(images) ? images : [])
  .filter((im) => IMAGE_KEY_RE.test(im?.key || ''))
  .slice(0, 30)
  .map((im) => ({ key: im.key, w: Math.max(0, Number(im.w) || 0), h: Math.max(0, Number(im.h) || 0), at: Math.max(0, parseInt(im.at, 10) || 0),
    ...(im.part === 'peripheral' ? { part: 'peripheral' } : {}), ...(im.caption ? { caption: clip(im.caption, 200) } : {}) }));

// Validates + normalises; returns { topics, errors, indexMap }.
// `indexMap` maps each original row index i -> normalised topic (so callers never misalign on skipped rows).
export const normaliseParsed = (parsed, subjectKey = 'economy', brand = DEFAULT_BRAND, subjectOverride = null) => {
  const errors = [];
  const bKey = normBrand(brand);
  const subject = subjectOverride || getSubject(subjectKey);
  if (!subject) return { topics: [], errors: [`Unknown subject "${subjectKey}"`], indexMap: new Map() };
  if (parsed?.subject && parsed.subject !== subject.key) {
    return { topics: [], errors: [`This file was parsed for "${parsed.subject}", not "${subject.key}"`], indexMap: new Map() };
  }
  const rows = Array.isArray(parsed?.topics) ? parsed.topics : null;
  if (!rows) return { topics: [], errors: ['JSON has no "topics" array — is this parse_economy_master.mjs output?'], indexMap: new Map() };
  if (rows.length > MAX_TOPICS) return { topics: [], errors: [`Too many topics (${rows.length})`], indexMap: new Map() };
  const themeKeys = new Set(subject.themes.map((t) => t.key));
  const topics = [];
  const seen = new Set();
  const indexMap = new Map();
  rows.forEach((t, i) => {
    const title = clip(t?.title, 300).trim();
    if (!title) return errors.push(`#${i}: missing title`);
    if (!SOURCES.includes(t.source)) return errors.push(`#${i} "${title}": bad source "${t.source}"`);
    // Older parse files carry the previous theme keys, so the chapter is always worked out here.
    const themeKey = subject.themeForTopic({ title, sourceTheme: t.sourceTheme }) || t.themeKey;
    if (!themeKeys.has(themeKey)) return errors.push(`#${i} "${title}": unknown theme "${t.themeKey}"`);
    const doc = {
      themeKey,
      source: t.source,
      sourceTheme: clip(t.sourceTheme, 200),
      ...(t.section ? { section: clip(t.section, 200) } : {}),
      number: Number.isInteger(t.number) ? t.number : null,
      title,
      order: i,
      pages: (Array.isArray(t.pages) ? t.pages : []).filter(Number.isInteger).slice(0, 20),
      blocks: cleanBlocks(t.blocks),
      // a file whose images were never uploaded (no keys) leaves the stored images alone
      ...(Array.isArray(t.images) && t.images.some((im) => !im?.key) ? {} : { images: cleanImages(t.images) }),
      pyqTags: (Array.isArray(t.pyqTags) ? t.pyqTags : []).map((x) => clip(x, 60)).filter(Boolean).slice(0, 20),
      ...(subject.key === 'economy' && bKey === DEFAULT_BRAND ? {} : {
        testRef: clip(t.testRef, 20) || null,
        answer: /^[A-D]$/.test(t.answer) ? t.answer : null,
      }),
    };
    const baseKey = importKeyOf(doc, subject.key, bKey);
    let key = baseKey;
    // the same heading can legitimately repeat inside one part; disambiguate by occurrence
    for (let n = 2; seen.has(key); n++) key = `${baseKey}#${n}`;
    seen.add(key);
    doc.importKey = key;
    topics.push(doc);
    indexMap.set(i, doc);
  });
  return { topics, errors, indexMap };
};

export const seedThemes = async (subjectKey = 'economy', brand = DEFAULT_BRAND, subjectOverride = null) => {
  const bKey = normBrand(brand);
  const subject = subjectOverride || await getSubjectAsync(subjectKey, bKey);
  if (!subject?.themes?.length) return;
  await EconomyTheme.bulkWrite(subject.themes.map((t) => ({
    updateOne: {
      filter: { key: t.key },
      update: { $setOnInsert: { key: t.key, title: t.title, order: t.order, subject: subject.key, brand: bKey } },
      upsert: true,
    },
  })));
};

// mode 'merge' (default): upsert, leave topics missing from this parse alone.
// mode 'replace': additionally hide topics that are no longer in the parse (never deletes —
// students may have notes on them).
export const importParsed = async (parsed, { subject = 'economy', brand = DEFAULT_BRAND, subjectObj = null, mode = 'merge', overwriteEdited = false, dryRun = false } = {}) => {
  const bKey = normBrand(brand);
  const resolved = subjectObj || await getSubjectAsync(subject, bKey);
  const { topics, errors, indexMap } = normaliseParsed(parsed, subject, bKey, resolved);
  if (!topics.length) return { parsed: 0, created: 0, updated: 0, keptEdited: 0, hidden: 0, errors, indexMap };
  // only this subject+brand's topics: a replace must never hide another subject's or brand's
  const themeKeys = resolved.themes.map((t) => t.key);
  const existing = await EconomyTopic.find({ themeKey: { $in: themeKeys } }).select('importKey editedAt').lean();
  const byKey = new Map(existing.map((e) => [e.importKey, e]));
  const report = {
    parsed: topics.length,
    created: topics.filter((t) => !byKey.has(t.importKey)).length,
    updated: topics.filter((t) => byKey.has(t.importKey)).length,
    keptEdited: topics.filter((t) => byKey.get(t.importKey)?.editedAt && !overwriteEdited).length,
    hidden: 0,
    errors,
  };
  const incoming = new Set(topics.map((t) => t.importKey));
  const stale = mode === 'replace' ? existing.filter((e) => !incoming.has(e.importKey)) : [];
  report.hidden = stale.length;
  if (dryRun || !topics.length) return { ...report, indexMap };

  await seedThemes(subject, bKey, resolved);
  const ops = topics.map((t) => {
    const prev = byKey.get(t.importKey);
    const keepBody = prev?.editedAt && !overwriteEdited;
    const { blocks, title, ...meta } = t;
    const set = keepBody ? { ...meta, hidden: false } : { ...meta, title, blocks, hidden: false, editedAt: null };
    return { updateOne: { filter: { importKey: t.importKey }, update: { $set: set }, upsert: true } };
  });
  for (let i = 0; i < ops.length; i += 500) await EconomyTopic.bulkWrite(ops.slice(i, i + 500), { ordered: false });
  if (stale.length) await EconomyTopic.updateMany({ _id: { $in: stale.map((s) => s._id) } }, { $set: { hidden: true } });
  return { ...report, indexMap };
};
