#!/usr/bin/env node
// Parse the Geography Master File (three Word files that share the same topics) for the
// Master File hub. No AI.
//
//   node scripts/parse_geography_master.mjs --notes "<Theme-wise Tests>.docx" \
//     --peripheral "<Peripheral Knowledge Box>.docx" --pyqs "<PYQs arranged by topic>.docx" \
//     --out data/geography_master.json --pyq-out data/geography_pyq.json
//
//   notes       "THEME - X" > "1.1 - Sub-theme" > "5. (a) Topic" with bullets, tables, diagrams and
//               boxes (Question Context / Potential Trap / Value Addition / PYQ Connect)
//   peripheral  the same topics, 6 "Label: fact" lines each → topic.research (**bold** kept)
//   pyqs        full UPSC MCQs under the same topic headings → --pyq-out rows with their topic refs
//
// Diagrams go to <out>_images/. Load everything with scripts/import_geography_master.mjs.

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { getSubject } from '../utils/masterSubjects.js';

const argv = process.argv.slice(2);
const val = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const files = { notes: val('notes'), peripheral: val('peripheral'), pyqs: val('pyqs') };
const out = val('out');
const pyqOut = val('pyq-out');
if (!files.notes || !files.peripheral || !files.pyqs || !out || !pyqOut) {
  console.error('usage: parse_geography_master.mjs --notes <docx> --peripheral <docx> --pyqs <docx> --out <json> --pyq-out <json>');
  process.exit(1);
}
const warnings = [];
const imagesDir = `${out.replace(/\.json$/i, '')}_images`;

// ------------------------------------------------------------------ docx reading

const unzip = (file, name) => execFileSync('unzip', ['-p', file, name], { maxBuffer: 256 * 1024 * 1024 });

const decode = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');

// Small XML → tree reader; enough for Word's machine-written document.xml.
const parseXml = (xml) => {
  const root = { tag: '#', attrs: {}, kids: [] };
  const stack = [root];
  for (const m of xml.matchAll(/<(\/?)([\w:]+)((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>|([^<]+)/g)) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { if (top.tag === 'w:t') top.kids.push(decode(m[5])); continue; }
    if (m[1]) { stack.pop(); continue; }
    const node = { tag: m[2], attrs: Object.fromEntries([...m[3].matchAll(/([\w:.-]+)="([^"]*)"/g)].map((a) => [a[1], decode(a[2])])), kids: [] };
    top.kids.push(node);
    if (!m[4]) stack.push(node);
  }
  return root;
};
const child = (n, tag) => n?.kids.find((k) => k.tag === tag);
const all = (n, tag, acc = []) => { for (const k of n.kids || []) { if (k.tag === tag) acc.push(k); else if (k.kids) all(k, tag, acc); } return acc; };
const on = (n) => !!n && !['0', 'false', 'none'].includes(n.attrs['w:val']);

// The Word file came from a PDF whose ligatures left gaps: "rif t valleys", "Amaravat i".
const fixGaps = (s) => s
  .replace(/\b([A-Za-z]+f) t\b(?!')/g, '$1t')
  .replace(/\b(Amaravat|Udant|Hemavat|Shakt) i\b/g, '$1i');

const styleKey = (s) => `${s.b || ''}|${s.hl || ''}`;
// Word styles every word as its own run: merge equal neighbours, let a lone space take the style
// around it, tidy whitespace.
const mergeSpans = (raw) => {
  const spans = raw.filter((s) => s.t).map((s) => ({ ...s }));
  for (let i = 1; i < spans.length - 1; i++) {
    if (!spans[i].t.trim() && styleKey(spans[i - 1]) === styleKey(spans[i + 1])) spans[i] = { ...spans[i - 1], t: spans[i].t };
  }
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && (styleKey(last) === styleKey(s) || !s.t.trim())) last.t += s.t; else merged.push(s);
  }
  for (const s of merged) s.t = fixGaps(s.t.replace(/\s+/g, ' '));
  if (merged.length) {
    merged[0].t = merged[0].t.trimStart();
    merged[merged.length - 1].t = merged[merged.length - 1].t.trimEnd();
  }
  return merged.filter((s) => s.t);
};
const textOf = (spans) => spans.map((s) => s.t).join('').replace(/\s+/g, ' ').trim();

const HL = { yellow: 'y', green: 'g' };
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
  const rels = Object.fromEntries([...unzip(file, 'word/_rels/document.xml.rels').toString('utf8').matchAll(/<Relationship\s[^>]*>/g)]
    .map(([m]) => [m.match(/\bId="([^"]+)"/)[1], m.match(/\bTarget="([^"]+)"/)[1]]));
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

// ------------------------------------------------------------------ shared headings

const SUB_RE = /^(\d+\.\d+)\s*-\s*(.+)$/;
const THEME_RE = /^THEME\s*-\s*(.+)$/i;
const norm = (s) => fixGaps(s).toLowerCase().replace(/[^a-z0-9]+/g, '');
const refOf = (sub, number, title) => `${sub}|${number}|${norm(title)}`;
const themeFor = (heading) => getSubject('geography').themeForTopic({ sourceTheme: heading });

fs.mkdirSync(imagesDir, { recursive: true });
const saveImage = (docKey, img, at) => {
  const ext = path.extname(img.target).toLowerCase().replace('jpeg', 'jpg');
  const name = `${docKey}_${path.basename(img.target, path.extname(img.target))}${ext}`;
  fs.writeFileSync(path.join(imagesDir, name), unzip(files[docKey], `word/${img.target}`));
  return { file: name, w: img.w, h: img.h, at };
};

// ------------------------------------------------------------------ notes

const BOXES = [[/^question context\s*:?\s*/i, 'context'], [/^potential trap\s*:?\s*/i, 'trap'], [/^value addition\s*:?\s*/i, 'value'], [/^pyq connect\s*:?\s*/i, 'pyq']];

// Drop the first n characters of a list of spans (the box's own label).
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
  let lines = paras.map((p, i) => ({ list: p.list, spans: i === 0 ? dropChars(p.spans, p.spans.map((s) => s.t).join('').match(re)[0].length) : p.spans })).filter((l) => l.spans.length);
  if (box === 'pyq') {
    // two years can share a line: "2002: … (Assertion-Reason). 2015: Why …"
    lines = lines.flatMap((l) => {
      const cuts = [];
      l.spans.forEach((s, i) => { if (i && /^\s*(19|20)\d{2}\s*:/.test(s.t)) cuts.push(i); });
      return [0, ...cuts].map((from, k, a) => ({ ...l, spans: mergeSpans(l.spans.slice(from, a[k + 1])) }));
    });
    // a wrapped line carries no year: it is the end of the line before it
    lines = lines.reduce((acc, l) => {
      if (acc.length && !/^(19|20)\d{2}/.test(textOf(l.spans))) acc.at(-1).spans = mergeSpans([...acc.at(-1).spans, { t: ' ' }, ...l.spans.map((x, i) => (i ? x : { ...x, t: x.t.replace(/^\*\s*/, '→ ') }))]);
      else acc.push(l);
      return acc;
    }, []);
    for (const l of lines) for (const y of textOf(l.spans).match(/^[^:]*:/)?.[0].match(/\b(19|20)\d{2}\b/g) || []) if (!topic.pyqTags.includes(y)) topic.pyqTags.push(y);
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

const topics = [];
const testsOf = {};               // sub-theme → [{ title, test }] in the contents list's order
{
  let theme = null;
  let sub = null;
  let t = null;
  let inBody = false;
  let bullet = null;              // last bullet, for lines the PDF conversion cut off
  for (const el of readDocx(files.notes)) {
    if (el.kind === 'p') {
      const { text } = el;
      const isPlain = !el.style && el.list === null;
      const s = isPlain && text.match(SUB_RE);
      if (!inBody) {
        if (isPlain && THEME_RE.test(text)) inBody = true;
        else {
          if (s) testsOf[s[1]] = [];
          const c = text.match(/^\d+\.\s*(.+?)\s*\*?\s*\(TEST\W?(\d+)\)$/);
          if (c && Object.keys(testsOf).length) testsOf[Object.keys(testsOf).at(-1)].push({ title: norm(c[1]), test: `TEST-${c[2]}` });
          continue;
        }
      }
      if (isPlain && THEME_RE.test(text)) { theme = text.match(THEME_RE)[1]; t = null; if (!themeFor(theme)) warnings.push(`unknown theme "${theme}"`); continue; }
      if (s) { sub = { no: s[1], title: s[2] }; t = null; continue; }
      const h = el.style === 'Heading2' && text.match(/^(\d+)\.\s*\(([a-d])\)\s*(.+)$/i);
      if (h) {
        const number = Number(h[1]);
        const title = h[3];
        const listed = testsOf[sub.no]?.shift();
        if (!listed || listed.title !== norm(title)) warnings.push(`${sub.no} "${title}": contents list says "${listed?.title}"`);
        t = {
          ref: refOf(sub.no, number, title), source: 'forum', sourceTheme: theme, section: `${sub.no} ${sub.title}`,
          number, title, answer: h[2].toUpperCase(), testRef: listed?.test || null, pages: [], blocks: [], images: [], pyqTags: [],
        };
        topics.push(t);
        bullet = null;
        continue;
      }
      for (const im of el.images) if (t) t.images.push(saveImage('notes', im, t.blocks.length));
      if (!text) continue;
      if (!t) { if (!/^(TEST-\d+\s*)+$/.test(text)) warnings.push(`skipped outside a topic: ${text.slice(0, 80)}`); continue; }
      if (el.style === 'BodyText') t.blocks.push({ level: 0, glyph: null, box: 'caption', spans: el.spans });
      else if (el.list !== null) {
        bullet = { level: Math.max(0, el.list - 1), glyph: '•', spans: el.spans };
        t.blocks.push(bullet);
      } else if (el.style === 'Heading3' || (bullet && t.blocks.at(-1) === bullet && t.images.at(-1)?.at !== t.blocks.length)) {
        // the wrapped end of a bullet: it belongs to the last one left without a full stop. Its
        // arrow sometimes came out as "*".
        const open = [...t.blocks].reverse().find((b) => b.glyph && !/[.!?]$/.test(textOf(b.spans))) || bullet;
        const rest = el.spans.map((x, i) => (i ? x : { ...x, t: x.t.replace(/^\*\s*/, '→ ') }));
        open.spans = mergeSpans([...open.spans, { t: ' ' }, ...rest]);
      } else if (t.images.at(-1)?.at === t.blocks.length) t.blocks.push({ level: 0, glyph: null, box: 'caption', spans: el.spans });
      else t.blocks.push({ level: 0, glyph: null, spans: el.spans });
    } else if (t) {
      const first = el.rows[0]?.[0]?.filter((p) => p.kind === 'p' && p.text) || [];
      const box = el.rows.length === 1 && el.rows[0].length === 1 && BOXES.find(([re]) => re.test(first[0]?.text || ''));
      if (el.rows.flat(2).some((p) => p.images?.length)) warnings.push(`"${t.title}": image inside a table is not kept`);
      if (el.rows.flat(2).some((p) => p.kind === 'table')) warnings.push(`"${t.title}": nested table is not kept`);
      if (box) t.blocks.push(...readBox(box[1], first, box[0], t));
      else {
        el.rows.forEach((cells, i) => t.blocks.push({
          level: 0, glyph: null, heading: i === 0, spans: [],
          cells: cells.map((c) => ({ spans: mergeSpans(c.filter((p) => p.kind === 'p' && p.text).flatMap((p, k) => (k ? [{ t: ' ' }, ...p.spans] : p.spans))) })),
        }));
      }
    } else warnings.push('table outside a topic');
  }
}
const byRef = new Map(topics.map((t) => [t.ref, t]));

// ------------------------------------------------------------------ peripheral knowledge

let withResearch = 0;
{
  let sub = null;
  let t = null;
  for (const el of readDocx(files.peripheral)) {
    if (el.kind !== 'p') continue;
    if (el.style === 'Heading1') { t = null; continue; }
    if (el.style === 'Heading2') { sub = el.text.match(SUB_RE)?.[1]; t = null; continue; }
    const h = el.style === 'Heading3' && el.text.match(/^(\d+)\.\s*(.+)$/);
    if (h) {
      t = byRef.get(refOf(sub, Number(h[1]), h[2]));
      if (!t) warnings.push(`peripheral box has no topic: ${sub} ${el.text}`);
      else { t.researchLines = []; withResearch += 1; }
      continue;
    }
    if (!t) continue;
    for (const im of el.images) t.images.push({ ...saveImage('peripheral', im, t.blocks.length), part: 'peripheral' });
    if (!el.text || /^peripheral knowledge box$/i.test(el.text)) continue;
    if (el.list === null) { const map = t.images.at(-1); if (map?.part === 'peripheral') map.caption = el.text; else warnings.push(`peripheral, not understood: ${el.text.slice(0, 80)}`); continue; }
    const label = el.text.match(/^(.{2,60}?):\s+/);
    const body = label ? dropChars(el.spans, el.spans.map((s) => s.t).join('').search(/:\s/) + 1) : el.spans;
    const md = body.map((s) => (s.b && s.t.trim() ? s.t.replace(/^(\s*)([\s\S]*?)(\s*)$/, '$1**$2**$3') : s.t)).join('');
    t.researchLines.push(label ? `${label[1]}: ${md}` : md);
  }
}
for (const t of topics) { t.research = (t.researchLines || []).join('\n'); delete t.researchLines; }

// ------------------------------------------------------------------ PYQs

const rows = [];
{
  let sub = null;
  let t = null;                   // null under "Related questions": placed by sub-theme only
  let q = null;
  let state = '';
  const seeAlso = [];
  for (const el of readDocx(files.pyqs)) {
    const { text } = el;
    if (el.kind !== 'p' || !text) continue;
    if (THEME_RE.test(text)) { sub = null; t = null; q = null; continue; }
    const s = text.match(SUB_RE);
    if (s) { sub = s; t = null; q = null; continue; }
    if (!sub) continue;
    if (/^(related|sub-theme) questions/i.test(text)) { t = null; q = null; state = ''; continue; }
    const h = text.match(/^(\d+\.\d+\.\d+)\s+\((\d{4})\)\s*(?:\[(\w+)\])?$/);
    if (h) {
      q = { source_ref: `geo-pyq:${h[1]}`, exam_source: `UPSC CSE ${h[2]}`, topic: sub[2], type: h[3] || '', question_text: '', statements: [], options: {}, tick_answer: null, topics: t ? [t.ref] : [] };
      rows.push(q);
      state = 'q';
      continue;
    }
    if (/^pyq connect only$/i.test(text)) { q = null; state = 'connect'; continue; }
    if (state === 'connect' && text.startsWith('•')) continue;       // already in the notes' PYQ Connect box
    const see = text.match(/^See also Q (\S+)/);
    if (see) { seeAlso.push([see[1], t]); continue; }
    if (q && !q.tick_answer) {
      const a = text.match(/^Answer:\s*\(([a-d])\)/i);
      if (a) {
        q.tick_answer = a[1].toLowerCase();
        if (q.tick !== q.tick_answer) warnings.push(`${q.source_ref}: tick on ${q.tick}, answer ${q.tick_answer}`);
        delete q.tick;
        q = null;
        continue;
      }
      const o = text.match(/^\(([a-d])\)\s*(.*)$/i);
      if (o) { if (/✓\s*$/.test(o[2])) q.tick = o[1].toLowerCase(); q.options[o[1].toLowerCase()] = o[2].replace(/\s*✓\s*$/, ''); continue; }
      if (!q.question_text) q.question_text = text; else q.statements.push(text);
      continue;
    }
    const topicHead = text.match(/^(\d+)\.\s*(?:\([a-d]\)\s*)?(.+)$/i);
    if (topicHead) {
      t = byRef.get(refOf(sub[1], Number(topicHead[1]), topicHead[2]));
      if (!t) warnings.push(`PYQ heading has no topic: ${sub[1]} ${text}`);
      state = '';
      continue;
    }
    warnings.push(`PYQ file, not understood: ${text.slice(0, 90)}`);
  }
  for (const [n, topic] of seeAlso) {
    const r = rows.find((x) => x.source_ref === `geo-pyq:${n}`);
    if (!r || !topic) warnings.push(`"See also Q ${n}" not resolved`);
    else if (!r.topics.includes(topic.ref)) r.topics.push(topic.ref);
  }
  for (const r of rows) if (Object.keys(r.options).sort().join('') !== 'abcd' || !r.tick_answer) warnings.push(`${r.source_ref}: options [${Object.keys(r.options)}] answer ${r.tick_answer}`);
}

fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
fs.writeFileSync(out, JSON.stringify({ subject: 'geography', topics }, null, 1));
fs.writeFileSync(pyqOut, JSON.stringify(rows, null, 1));

const count = (f) => topics.reduce((n, t) => n + f(t), 0);
console.log(`${topics.length} topics, ${withResearch} with peripheral knowledge, ${count((t) => t.images.length)} images, ${count((t) => t.blocks.filter((b) => b.cells && b.heading).length)} tables → ${out}`);
console.log(`boxes: ${BOXES.map(([, b]) => `${b} ${count((t) => (t.blocks.some((x) => x.box === b) ? 1 : 0))}`).join(', ')}`);
console.log(`${rows.length} PYQs (${rows.filter((r) => r.topics.length).length} under a topic, ${rows.filter((r) => !r.topics.length).length} by sub-theme only) → ${pyqOut}`);
if (warnings.length) console.log(`\n${warnings.length} warning(s):\n${warnings.map((w) => `  - ${w}`).join('\n')}`);
