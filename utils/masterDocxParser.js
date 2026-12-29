// masterDocxParser.js — parse up to 4 Word (.docx) files for any Master File subject directly
// in the backend (used by the Admin panel direct upload job, utils/masterUploadJob.js):
//   1. notes            "Master File Theme-wise Tests ..."   → themes, sub-themes, topics, boxes, tables, diagrams
//   2. peripheral       "Peripheral Knowledge Box ..."       → topic.research + peripheral maps/images
//   3. pyqsArranged     "PYQs arranged by Master File topics" → UPSC MCQs matched to topics / sub-themes
//   4. pyqsCompilation  "Subject_PYQs_2010-2026 ..."         → complete chapter-wise UPSC PYQ bank (deduped)
//
// Keeps embedded images on disk inside `imagesDir` so utils/economyImport.js#uploadParsedImages
// can hash & upload them straight to S3/R2.

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { slugify } from './masterSubjects.js';

const unzip = (file, name) => execFileSync('unzip', ['-p', file, name], { maxBuffer: 256 * 1024 * 1024 });

const decode = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');

const parseXml = (xml) => {
  const root = { tag: '#', attrs: {}, kids: [] };
  const stack = [root];
  for (const m of xml.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { if (top.tag === 'w:t') top.kids.push(decode(m[5])); continue; }
    if (m[1]) { stack.pop(); continue; }
    const node = {
      tag: m[2],
      attrs: Object.fromEntries([...m[3].matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], decode(a[2])])),
      kids: [],
    };
    top.kids.push(node);
    if (!m[4]) stack.push(node);
  }
  return root;
};

const child = (n, tag) => n?.kids.find((k) => k.tag === tag);
const all = (n, tag, acc = []) => {
  for (const k of n.kids || []) {
    if (k.tag === tag) acc.push(k);
    else if (k.kids) all(k, tag, acc);
  }
  return acc;
};
const on = (n) => !!n && !['0', 'false', 'none'].includes(n.attrs['w:val']);

const fixGaps = (s) => s
  .replace(/\b([A-Za-z]+f) t\b(?!')/g, '$1t')
  .replace(/\b(Amaravat|Udant|Hemavat|Shakt) i\b/g, '$1i');

const styleKey = (s) => `${s.b || ''}|${s.hl || ''}`;
const mergeSpans = (raw) => {
  const spans = raw.filter((s) => s.t).map((s) => ({ ...s }));
  for (let i = 1; i < spans.length - 1; i++) {
    if (!spans[i].t.trim() && styleKey(spans[i - 1]) === styleKey(spans[i + 1])) spans[i] = { ...spans[i - 1], t: spans[i].t };
  }
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && (styleKey(last) === styleKey(s) || !s.t.trim())) last.t += s.t;
    else merged.push(s);
  }
  for (const s of merged) s.t = fixGaps(s.t.replace(/\s+/g, ' '));
  if (merged.length) {
    merged[0].t = merged[0].t.trimStart();
    merged[merged.length - 1].t = merged[merged.length - 1].t.trimEnd();
  }
  return merged.filter((s) => s.t);
};
const textOf = (spans) => spans.map((s) => s.t).join('').replace(/\s+/g, ' ').trim();

const HL = { yellow: 'y', green: 'g', cyan: 'c' };
const readParagraph = (p, rels) => {
  const pPr = child(p, 'w:pPr');
  const num = child(pPr, 'w:numPr');
  const spans = [];
  const images = [];
  for (const r of all(p, 'w:r')) {
    const rPr = child(r, 'w:rPr');
    const s = { t: '' };
    if (on(child(rPr, 'w:b'))) s.b = 1;
    const hl = HL[child(rPr, 'w:highlight')?.attrs['w:val']];
    if (hl) s.hl = hl;
    for (const k of r.kids) {
      if (k.tag === 'w:t') s.t += k.kids.join('');
      else if (k.tag === 'w:tab' || k.tag === 'w:br') s.t += ' ';
      else if (k.tag === 'w:drawing') {
        const ext = all(k, 'wp:extent')[0]?.attrs || {};
        const rid = all(k, 'a:blip')[0]?.attrs['r:embed'];
        if (rels[rid]) images.push({ target: rels[rid], w: Math.round(ext.cx / 12700), h: Math.round(ext.cy / 12700) });
      }
    }
    spans.push(s);
  }
  const merged = mergeSpans(spans);
  return {
    kind: 'p',
    style: child(pPr, 'w:pStyle')?.attrs['w:val'] || '',
    list: num ? Number(child(num, 'w:ilvl')?.attrs['w:val'] || 0) : null,
    spans: merged,
    text: textOf(merged),
    images,
  };
};

const readDocx = (file) => {
  const rels = Object.fromEntries(
    [...unzip(file, 'word/_rels/document.xml.rels').toString('utf8').matchAll(/<Relationship\s[^>]*>/g)]
      .map(([m]) => [m.match(/\bId="([^"]+)"/)[1], m.match(/\bTarget="([^"]+)"/)[1]])
  );
  const walk = (node, acc = []) => {
    for (const k of node.kids) {
      if (k.tag === 'w:p') acc.push(readParagraph(k, rels));
      else if (k.tag === 'w:tbl') {
        acc.push({ kind: 'table', rows: k.kids.filter((x) => x.tag === 'w:tr').map((tr) => tr.kids.filter((x) => x.tag === 'w:tc').map((tc) => walk(tc))) });
      } else if (k.tag === 'w:sdt') walk(child(k, 'w:sdtContent') || { kids: [] }, acc);
    }
    return acc;
  };
  return walk(child(child(parseXml(unzip(file, 'word/document.xml').toString('utf8')), 'w:document'), 'w:body'));
};

export const extractDocxPlainText = (file) =>
  readDocx(file)
    .map((el) => (el.kind === 'p' ? el.text : el.rows.map((r) => r.map((c) => c.filter((p) => p.kind === 'p').map((p) => p.text).join(' ')).join(' | ')).join('\n')))
    .filter(Boolean)
    .join('\n');

const SUB_RE = /^(\d+\.\d+)\s*[-–—]\s*(.+)$/;
const THEME_RE = /^THEME\s*[-–—]\s*(.+)$/i;
const norm = (s) => fixGaps(String(s || '')).toLowerCase().replace(/[^a-z0-9]+/g, '');
const refOf = (sub, number, title) => `${sub || ''}|${number ?? ''}|${norm(title)}`;
const normQKey = (q) => `${q?.question_text || ''} ${(q?.statements || []).join(' ')}`.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 220);

const BOXES = [
  [/^question context\s*:?\s*/i, 'context'],
  [/^potential trap\s*:?\s*/i, 'trap'],
  [/^value addition\s*:?\s*/i, 'value'],
  [/^pyq connect\s*:?\s*/i, 'pyq'],
];

const dropChars = (spans, n) => {
  const res = [];
  let left = n;
  for (const s of spans) {
    if (left >= s.t.length) { left -= s.t.length; continue; }
    res.push(left ? { ...s, t: s.t.slice(left) } : s);
    left = 0;
  }
  if (res.length) res[0] = { ...res[0], t: res[0].t.trimStart() };
  return res.filter((s) => s.t);
};

const readBox = (box, paras, re, topic) => {
  let lines = paras.map((p, i) => ({
    list: p.list,
    spans: i === 0 ? dropChars(p.spans, p.spans.map((s) => s.t).join('').match(re)[0].length) : p.spans,
  })).filter((l) => l.spans.length);
  if (box === 'pyq') {
    lines = lines.flatMap((l) => {
      const cuts = [];
      l.spans.forEach((s, i) => { if (i && /^\s*(19|20)\d{2}\s*:/.test(s.t)) cuts.push(i); });
      return [0, ...cuts].map((from, k, a) => ({ ...l, spans: mergeSpans(l.spans.slice(from, a[k + 1])) }));
    });
    lines = lines.reduce((acc, l) => {
      if (acc.length && !/^(19|20)\d{2}/.test(textOf(l.spans))) {
        acc.at(-1).spans = mergeSpans([...acc.at(-1).spans, { t: ' ' }, ...l.spans.map((x, i) => (i ? x : { ...x, t: x.t.replace(/^\*\s*/, '→ ') }))]);
      } else acc.push(l);
      return acc;
    }, []);
    for (const l of lines) {
      for (const y of textOf(l.spans).match(/^[^:]*:/)?.[0].match(/\b(19|20)\d{2}\b/g) || []) {
        if (!topic.pyqTags.includes(y)) topic.pyqTags.push(y);
      }
    }
  }
  return lines.map((l) => {
    let spans = l.spans;
    if (box === 'trap') {
      const wrong = /^[✗✘×]\s*/.exec(spans[0].t);
      if (wrong) spans = [{ m: 'no', t: '' }, ...dropChars(spans, wrong[0].length).map((s, i) => (i ? s : { ...s, t: ` ${s.t}` }))];
      else if (l.list !== null) spans = [{ m: 'ok', t: '' }, { ...spans[0], t: ` ${spans[0].t}` }, ...spans.slice(1)];
    }
    return { level: 0, glyph: null, box, spans };
  });
};

/**
 * Parse whichever of the 4 Word files were uploaded.
 * Returns { topics, discoveredThemes, pyqRows, warnings, stats }.
 */
export const parseMasterDocxBundle = ({ subjectKey, brand = 'default', notesPath, peripheralPath, pyqsArrangedPath, pyqsCompilationPath, imagesDir, existingTopics = [] }) => {
  const warnings = [];
  const discoveredThemes = [];
  const seenThemes = new Set();
  const trackTheme = (h) => {
    const clean = String(h || '').trim();
    if (!clean || seenThemes.has(norm(clean))) return;
    seenThemes.add(norm(clean));
    discoveredThemes.push(clean);
  };

  if (imagesDir) fs.mkdirSync(imagesDir, { recursive: true });
  const saveImage = (filePath, docKey, img, at) => {
    if (!imagesDir || !filePath) return null;
    try {
      const ext = path.extname(img.target).toLowerCase().replace('jpeg', 'jpg') || '.png';
      const name = `${docKey}_${path.basename(img.target, path.extname(img.target))}${ext}`;
      const zipPath = `word/${String(img.target || '').replace(/^\/?(?:word\/)+/i, '').replace(/^\/+/, '')}`;
      fs.writeFileSync(path.join(imagesDir, name), unzip(filePath, zipPath));
      return { file: name, w: img.w, h: img.h, at };
    } catch (e) {
      warnings.push(`could not extract image ${img.target}: ${e.message}`);
      return null;
    }
  };

  const topics = [];
  const testsOf = {};

  // ---- 1. Notes (.docx)
  if (notesPath) {
    let theme = null;
    let sub = null;
    let t = null;
    let inBody = false;
    let bullet = null;
    for (const el of readDocx(notesPath)) {
      if (el.kind === 'p') {
        const { text } = el;
        const isPlain = !el.style && el.list === null;
        const isThemeLine = el.list === null && THEME_RE.test(text);
        const s = (isPlain || el.style === 'Heading1' || el.style === 'Heading2') && el.list === null && text.match(SUB_RE);
        if (!inBody) {
          if (isThemeLine) inBody = true;
          else {
            if (s) testsOf[s[1]] = [];
            const c = text.match(/^\d+\.\s*(.+?)\s*\*?\s*\(TEST\W?(\d+)\)$/);
            if (c && Object.keys(testsOf).length) testsOf[Object.keys(testsOf).at(-1)].push({ title: norm(c[1]), test: `TEST-${c[2]}` });
            continue;
          }
        }
        if (isThemeLine) {
          theme = text.match(THEME_RE)[1].trim();
          trackTheme(theme);
          t = null;
          continue;
        }
        if (s) { sub = { no: s[1], title: s[2].trim() }; t = null; continue; }
        const h = (el.style === 'Heading2' || el.style === 'Heading1') && text.match(/^(\d+)\.\s*\(([a-d])\)\s*(.+)$/i);
        if (h) {
          const number = Number(h[1]);
          const title = h[3].trim();
          const subNo = sub?.no || '';
          const listed = subNo ? testsOf[subNo]?.shift() : null;
          t = {
            ref: refOf(subNo, number, title),
            source: 'forum',
            sourceTheme: theme || 'General',
            section: sub ? `${sub.no} ${sub.title}` : '',
            number,
            title,
            answer: h[2].toUpperCase(),
            testRef: listed?.test || null,
            pages: [],
            blocks: [],
            images: [],
            pyqTags: [],
          };
          topics.push(t);
          bullet = null;
          continue;
        }
        for (const im of el.images) {
          if (!t) continue;
          const saved = saveImage(notesPath, 'notes', im, t.blocks.length);
          if (saved) t.images.push(saved);
        }
        if (!text) continue;
        if (!t) {
          if (!/^(TEST-\d+\s*)+$/.test(text)) warnings.push(`skipped outside a topic: ${text.slice(0, 80)}`);
          continue;
        }
        if (el.style === 'BodyText') t.blocks.push({ level: 0, glyph: null, box: 'caption', spans: el.spans });
        else if (el.list !== null) {
          bullet = { level: Math.max(0, el.list - 1), glyph: '•', spans: el.spans };
          t.blocks.push(bullet);
        } else if (el.style === 'Heading3' || (bullet && t.blocks.at(-1) === bullet && t.images.at(-1)?.at !== t.blocks.length)) {
          const open = [...t.blocks].reverse().find((b) => b.glyph && !/[.!?]$/.test(textOf(b.spans))) || bullet;
          const rest = el.spans.map((x, i) => (i ? x : { ...x, t: x.t.replace(/^\*\s*/, '→ ') }));
          open.spans = mergeSpans([...open.spans, { t: ' ' }, ...rest]);
        } else if (t.images.at(-1)?.at === t.blocks.length) t.blocks.push({ level: 0, glyph: null, box: 'caption', spans: el.spans });
        else t.blocks.push({ level: 0, glyph: null, spans: el.spans });
      } else if (t) {
        const first = el.rows[0]?.[0]?.filter((p) => p.kind === 'p' && p.text) || [];
        const box = el.rows.length === 1 && el.rows[0].length === 1 && BOXES.find(([re]) => re.test(first[0]?.text || ''));
        if (box) t.blocks.push(...readBox(box[1], first, box[0], t));
        else {
          el.rows.forEach((cells, i) => t.blocks.push({
            level: 0,
            glyph: null,
            heading: i === 0,
            spans: [],
            cells: cells.map((c) => ({ spans: mergeSpans(c.filter((p) => p.kind === 'p' && p.text).flatMap((p, k) => (k ? [{ t: ' ' }, ...p.spans] : p.spans))) })),
          }));
        }
      }
    }
  }

  // Build lookup maps (new topics from notes, or existing DB topics when uploading peripheral/PYQs alone)
  const byRef = new Map();
  const byNumTitle = new Map();
  const byTitle = new Map();
  const indexTopic = (tp) => {
    if (tp.ref) byRef.set(tp.ref, tp);
    const subNo = (tp.section || '').match(/^(\d+\.\d+)/)?.[1] || '';
    if (subNo) byRef.set(refOf(subNo, tp.number, tp.title), tp);
    byNumTitle.set(`${tp.number ?? ''}|${norm(tp.title)}`, tp);
    byTitle.set(norm(tp.title), tp);
  };
  (topics.length ? topics : existingTopics).forEach(indexTopic);
  const findTopic = (subNo, num, title) =>
    byRef.get(refOf(subNo, num, title)) || byNumTitle.get(`${num ?? ''}|${norm(title)}`) || byTitle.get(norm(title)) || null;

  // ---- 2. Peripheral Knowledge Box (.docx)
  const peripheralPatches = []; // used when uploading peripheral without notes
  let withResearch = 0;
  if (peripheralPath) {
    let sub = null;
    let t = null;
    for (const el of readDocx(peripheralPath)) {
      if (el.kind !== 'p') continue;
      if (el.style === 'Heading1') { t = null; continue; }
      if (el.style === 'Heading2') { sub = el.text.match(SUB_RE)?.[1] || null; t = null; continue; }
      const h = el.style === 'Heading3' && el.text.match(/^(\d+)\.\s*(.+)$/);
      if (h) {
        t = findTopic(sub, Number(h[1]), h[2]);
        if (!t) warnings.push(`peripheral box has no topic: ${sub || ''} ${el.text}`);
        else {
          t.researchLines = [];
          t.peripheralImages = [];
          withResearch += 1;
        }
        continue;
      }
      if (!t) continue;
      for (const im of el.images) {
        const saved = saveImage(peripheralPath, 'peripheral', im, t.blocks?.length || 0);
        if (saved) {
          const entry = { ...saved, part: 'peripheral' };
          if (t.images) t.images.push(entry);
          t.peripheralImages.push(entry);
        }
      }
      if (!el.text || /^peripheral knowledge box$/i.test(el.text)) continue;
      if (el.list === null) {
        const map = t.peripheralImages.at(-1);
        if (map?.part === 'peripheral') map.caption = el.text;
        else warnings.push(`peripheral, skipped: ${el.text.slice(0, 80)}`);
        continue;
      }
      const label = el.text.match(/^(.{2,60}?):\s+/);
      const body = label ? dropChars(el.spans, el.spans.map((s) => s.t).join('').search(/:\s/) + 1) : el.spans;
      const md = body.map((s) => (s.b && s.t.trim() ? s.t.replace(/^(\s*)([\s\S]*?)(\s*)$/, '$1**$2**$3') : s.t)).join('');
      t.researchLines.push(label ? `${label[1]}: ${md}` : md);
    }
    const pool = topics.length ? topics : existingTopics;
    for (const tp of pool) {
      if (tp.researchLines) {
        tp.research = tp.researchLines.join('\n');
        delete tp.researchLines;
        if (!topics.length && tp._id) peripheralPatches.push({ topicId: tp._id, research: tp.research, images: tp.peripheralImages || [] });
      }
      delete tp.peripheralImages;
    }
  }

  // ---- 3. PYQs arranged by Master File topics (.docx)
  const subjSlug = slugify(subjectKey).slice(0, 6) || 'mf';
  const brandSlug = brand && brand !== 'default' ? `-${slugify(brand).slice(0, 6)}` : '';
  const prefix = `${subjSlug}${brandSlug}-pyq`;
  const pyqRows = [];
  const pyqByRef = new Map();
  const pyqByNorm = new Map();

  const registerPyq = (q) => {
    pyqRows.push(q);
    if (q.source_ref) pyqByRef.set(q.source_ref, q);
    pyqByNorm.set(normQKey(q), q);
  };

  if (pyqsArrangedPath) {
    let sub = null;
    let t = null;
    let q = null;
    let state = '';
    const seeAlso = [];
    for (const el of readDocx(pyqsArrangedPath)) {
      const { text } = el;
      if (el.kind !== 'p' || !text) continue;
      if (THEME_RE.test(text)) { sub = null; t = null; q = null; continue; }
      const s = text.match(SUB_RE);
      if (s) { sub = s; t = null; q = null; continue; }
      if (!sub) continue;
      if (/^(related|sub-theme) questions/i.test(text)) { t = null; q = null; state = ''; continue; }
      const h = text.match(/^(\d+\.\d+\.\d+)\s+\((\d{4})\)\s*(?:\[(\w+)\])?$/);
      if (h) {
        if (q && !q.tick_answer) warnings.push(`PYQ missing Answer line: ${q.source_ref}`);
        q = {
          source_ref: `${prefix}:${h[1]}`,
          exam_source: `UPSC CSE ${h[2]}`,
          topic: sub[2].trim(),
          type: h[3] || '',
          question_text: '',
          statements: [],
          options: {},
          tick_answer: null,
          topics: t ? [t.ref || String(t._id)] : [],
        };
        registerPyq(q);
        state = 'q';
        continue;
      }
      if (/^pyq connect only$/i.test(text)) { q = null; state = 'connect'; continue; }
      if (state === 'connect' && text.startsWith('•')) continue;
      const see = text.match(/^See also Q (\S+)/);
      if (see) { seeAlso.push([see[1], t]); continue; }
      const topicHeadLook = q && !q.tick_answer && Object.keys(q.options).length === 4 && text.match(/^(\d+)\.\s*(?:\([a-d]\)\s*)?(.+)$/i);
      if (topicHeadLook) {
        warnings.push(`PYQ missing Answer line: ${q.source_ref}`);
        q = null;
      }
      if (q && !q.tick_answer) {
        const a = text.match(/^Answer:\s*\(([a-d])\)/i);
        if (a) {
          q.tick_answer = a[1].toLowerCase();
          delete q.tick;
          q = null;
          continue;
        }
        const o = text.match(/^\(([a-d])\)\s*(.*)$/i);
        if (o) {
          if (/✓\s*$/.test(o[2])) q.tick = o[1].toLowerCase();
          q.options[o[1].toLowerCase()] = o[2].replace(/\s*✓\s*$/, '').trim();
          continue;
        }
        if (!q.question_text) q.question_text = text;
        else q.statements.push(text);
        continue;
      }
      const topicHead = text.match(/^(\d+)\.\s*(?:\([a-d]\)\s*)?(.+)$/i);
      if (topicHead) {
        t = findTopic(sub[1], Number(topicHead[1]), topicHead[2]);
        if (!t) warnings.push(`PYQ heading has no topic: ${sub[1]} ${text}`);
        state = '';
        continue;
      }
    }
    for (const [n, topic] of seeAlso) {
      const r = pyqByRef.get(`${prefix}:${n}`);
      const ref = topic?.ref || (topic?._id ? String(topic._id) : null);
      if (r && ref && !r.topics.includes(ref)) r.topics.push(ref);
    }
  }

  // ---- 4. Complete PYQ Compilation (.docx) — merges any missing questions or Factual/Conceptual tags
  let compilationAdded = 0;
  let compilationEnriched = 0;
  if (pyqsCompilationPath) {
    let chapter = '';
    let subtopic = '';
    let q = null;
    for (const el of readDocx(pyqsCompilationPath)) {
      const { text } = el;
      if (el.kind !== 'p' || !text) continue;
      // Skip TOC/index lines until actual questions appear or chapter headers without trailing question counts
      const ch = text.match(/^Chapter\s+\d+\s*\|\s*(.+?)(?:\s*[-–]\s*\d+\s*questions?)?$/i);
      if (ch) { chapter = ch[1].trim(); continue; }
      const st = text.match(/^(\d+\.\d+)\s+([^[\]]+)$/);
      if (st && !/^\d+\.\d+\.\d+/.test(text)) { subtopic = st[2].trim(); continue; }
      const h = text.match(/^(\d+\.\d+\.\d+)\s+\((\d{4})\)\s*(?:\[(\w+)\])?$/);
      if (h) {
        if (q && !q.tick_answer) warnings.push(`PYQ compilation missing Answer line: ${q.source_ref}`);
        q = {
          source_ref: `${prefix}:${h[1]}`,
          exam_source: `UPSC CSE ${h[2]}`,
          topic: subtopic || chapter || 'Miscellaneous',
          type: h[3] || '',
          question_text: '',
          statements: [],
          options: {},
          tick_answer: null,
          topics: [],
        };
        continue;
      }
      if (q && !q.tick_answer) {
        const a = text.match(/^Answer:\s*\(([a-d])\)/i);
        if (a) {
          q.tick_answer = a[1].toLowerCase();
          delete q.tick;
          delete q._pending;
          const existing = pyqByRef.get(q.source_ref) || pyqByNorm.get(normQKey(q));
          if (existing) {
            let touched = false;
            if (!existing.type && q.type) { existing.type = q.type; touched = true; }
            if (!existing.exam_source && q.exam_source) { existing.exam_source = q.exam_source; touched = true; }
            if (touched) compilationEnriched++;
          } else if (Object.keys(q.options).length === 4) {
            registerPyq(q);
            compilationAdded++;
          }
          q = null;
          continue;
        }
        const o = text.match(/^\(([a-d])\)\s*(.*)$/i);
        if (o) {
          if (/✓\s*$/.test(o[2])) q.tick = o[1].toLowerCase();
          q.options[o[1].toLowerCase()] = o[2].replace(/\s*✓\s*$/, '').trim();
          continue;
        }
        if (!q.question_text) q.question_text = text;
        else q.statements.push(text);
      }
    }
  }

  return {
    topics,
    discoveredThemes,
    peripheralPatches,
    pyqRows: pyqRows.filter((r) => Object.keys(r.options).sort().join('') === 'abcd' && r.tick_answer),
    warnings,
    stats: {
      topicsParsed: topics.length,
      withPeripheral: withResearch,
      imagesExtracted: topics.reduce((n, t) => n + (t.images?.length || 0), 0),
      tablesParsed: topics.reduce((n, t) => n + (t.blocks?.filter((b) => b.cells && b.heading).length || 0), 0),
      pyqsParsed: pyqRows.length,
      pyqsWithTopic: pyqRows.filter((r) => r.topics?.length).length,
      compilationAdded,
      compilationEnriched,
      discoveredThemes: discoveredThemes.length,
    },
  };
};
