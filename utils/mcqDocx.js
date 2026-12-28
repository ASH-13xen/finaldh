import crypto from 'node:crypto';
import { readZip } from './zipReader.js';

// Parser for the question-bank Word files the content team sends (one subject per file):
//
//   Title paragraph            -> subject ("Indian Geography")
//   Index lines                -> ignored
//   Heading 1 "N. Topic (237)" -> topic (the number in brackets is the declared question count)
//   Heading 2 "Subtopic"       -> subtopic
//   "QN. stem ..."             -> a question; numbering runs through the whole file
//   stem lines                 -> statements / List-I / "Select the correct answer ..."
//   "[CDS (II) 2021]"          -> where the question was asked ("[Expected: UPSC/CAPF PYQ]" kept word for word)
//   "(a) ... (d) ...  ✓"       -> options; the tick marks the key
//   "Answer: (d) text"         -> the key again
//   "Explanation:" + "• ..."   -> explanation bullets (Background:, option analysis, facts, Exam tip:, Key check:)
//   inline pictures            -> map / diagram for the question
//
// The parser never guesses silently. Everything it repairs is written to the question's `fixes`, and
// anything a person should look at goes to `issues` (severity 'warn' = imported, shown to the admin;
// 'error' = not imported).

const LETTERS = ['A', 'B', 'C', 'D'];

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function decodeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });
}

const clean = (s) => s.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
// Letters and digits only, for "is this the same line?" comparisons
export const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function styleNames(zip) {
  const xml = zip.text('word/styles.xml') || '';
  const map = new Map();
  const re = /<w:style\b[^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g;
  let m;
  while ((m = re.exec(xml))) {
    const name = /<w:name w:val="([^"]+)"/.exec(m[2]);
    map.set(m[1], (name ? name[1] : m[1]).toLowerCase());
  }
  return map;
}

function relationships(zip) {
  const xml = zip.text('word/_rels/document.xml.rels') || '';
  const map = new Map();
  const re = /<Relationship\b[^>]*>/g;
  let m;
  while ((m = re.exec(xml))) {
    const id = /Id="([^"]+)"/.exec(m[0]);
    const target = /Target="([^"]+)"/.exec(m[0]);
    if (id && target) map.set(id[1], target[1].startsWith('/') ? target[1].slice(1) : `word/${target[1]}`);
  }
  return map;
}

function paragraphs(zip) {
  const xml = zip.text('word/document.xml');
  if (!xml) throw new Error('This Word file has no document body.');
  const styles = styleNames(zip);
  const rels = relationships(zip);
  const out = [];
  const pRe = /<w:p\b(?!Pr)[^>]*\/>|<w:p\b(?!Pr)[^>]*>[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = pRe.exec(xml))) {
    const p = m[0];
    const styleId = /<w:pStyle w:val="([^"]+)"/.exec(p)?.[1] || '';
    const style = styles.get(styleId) || styleId.toLowerCase();
    let text = '';
    const images = [];
    const tRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>|r:embed="([^"]+)"/g;
    let t;
    while ((t = tRe.exec(p))) {
      if (t[1] !== undefined) text += decodeXml(t[1]);
      else if (t[2]) { const target = rels.get(t[2]); if (target) images.push(target); }
      else if (t[0] === '<w:tab/>') text += ' ';
      else text += '\n';
    }
    out.push({ style, text, images });
  }
  return out;
}

const kindOf = (style) => {
  if (style === 'title') return 'title';
  if (style === 'heading 1' || style === 'heading1') return 'h1';
  if (style === 'heading 2' || style === 'heading2') return 'h2';
  return 'p';
};

// ---------- exam tags ----------

const EXAMS = [
  // [test, family, display]
  [/^(upsc\s*)?cse\b|civil\s*services|^ias\b/i, 'CSE', 'UPSC CSE'],
  [/^cds\b/i, 'CDS', 'CDS'],
  [/^nda\b/i, 'NDA', 'NDA'],
  [/^ca(pf|pe|pp|pef)\b/i, 'CAPF', 'CAPF (AC)'],
  [/^(aeerb\s+)?ci(sf|sp|fs)|^cs[fp]\W*ldc/i, 'CISF', null],
  [/scr+a\b/i, 'SCRA', 'UPSC SCRA'],
  [/\bies\b|uspc\s*es\b/i, 'IES', 'UPSC IES'],
  [/^cgs\b|geo-?\s*scientist|geologist/i, 'GEO', 'Geo-Scientist'],
  [/^apfc\b/i, 'APFC', 'UPSC APFC'],
  [/^e?p?fo\b|^efo\b|^epfo/i, 'EPFO', null],
  [/^cbi\b/i, 'CBI', 'CBI DSP'],
  [/^so\b/i, 'SO', 'SO (LDC)'],
  [/\bmole\b/i, 'MoLE', 'UPSC MoLE'],
  [/\bmoe\b/i, 'MoE', 'UPSC MoE'],
  [/^drdo\b/i, 'DRDO', null],
  [/\besic\b/i, 'ESIC', 'UPSC ESIC'],
  [/\balc\b/i, 'ALC', 'UPSC ALC']
];

// Exam family -> the name shown in results ("By exam")
export const EXAM_NAMES = {
  CSE: 'UPSC CSE', CDS: 'CDS', NDA: 'NDA', CAPF: 'CAPF (AC)', CISF: 'CISF', SCRA: 'UPSC SCRA', IES: 'UPSC IES',
  GEO: 'Geo-Scientist', APFC: 'UPSC APFC', EPFO: 'EPFO', CBI: 'CBI DSP', SO: 'SO (LDC)', MoLE: 'UPSC MoLE',
  MoE: 'UPSC MoE', DRDO: 'DRDO', ESIC: 'UPSC ESIC', ALC: 'UPSC ALC', Expected: 'Expected (not yet asked)'
};

const ROMAN = { 1: 'I', 2: 'II', 3: 'III', i: 'I', ii: 'II', iii: 'III' };

// "[CDS-(2)-2021]", "[CDS (II) 2021]", "[CDS_(2)_2021]" all become { exam:'CDS', session:'II', year:2021, label:'CDS (II) 2021' }.
// "[Expected: UPSC/CAPF PYQ]" is kept exactly as written.
export function parseExamTag(raw) {
  const text = clean(String(raw || '').replace(/^\[|\]$/g, ''));
  if (!text) return null;
  if (/^expected\b/i.test(text)) return { raw: text, exam: 'Expected', session: '', year: null, label: text, expected: true, cse: false };
  const yearMatch = /(19|20)\d{2}/.exec(text);
  const year = yearMatch ? Number(yearMatch[0]) : null;
  const head = (yearMatch ? text.slice(0, yearMatch.index) : text).replace(/_+/g, " ");
  let family = 'Other';
  let display = null;
  for (const [re, fam, disp] of EXAMS) {
    if (re.test(head.replace(/^[\s\-_(]+/, ''))) { family = fam; display = disp; break; }
  }
  if (family === 'CISF') display = /ldc/i.test(head) ? 'CISF LDC' : 'CISF (AC)';
  if (family === 'EPFO') display = /\bpa\b/i.test(head) ? 'EPFO PA' : 'EPFO (EO/AO)';
  if (family === 'DRDO') display = /sao/i.test(head) ? 'DRDO (SAO)' : 'DRDO (SO)';

  let session = '';
  if (family === 'CDS' || family === 'NDA') {
    const rest = head.replace(/^\s*(cds|nda)/i, '');
    if (/\(\s*i\s*\)\s*&\s*\(\s*ii\s*\)/i.test(rest)) session = 'I & II';
    else {
      const s = /(?:^|[\s\-_(])\(?\s*(iii|ii|i|[123])\s*\)?(?=$|[\s\-_)])/i.exec(rest);
      if (s) session = ROMAN[s[1].toLowerCase()] || '';
    }
  }
  const name = display || clean(head.replace(/[\-_]+/g, ' ').replace(/\(\s*\)/g, '')) || text;
  const label = family === 'Other' && !year ? text : `${name}${session ? ` (${session})` : ''}${year ? ` ${year}` : ''}`;
  return { raw: text, exam: family, session, year, label, expected: false, cse: family === 'CSE' };
}

// ---------- question formats ----------

export const FORMAT_LABELS = {
  map: 'Map-based',
  assertion: 'Assertion–Reason',
  match: 'Match the pairs / lists',
  sequence: 'Sequence / order',
  statements: 'Statement-based',
  direct: 'Direct question'
};

export function detectFormat(stemLines, hasImage) {
  const all = stemLines.join('\n');
  if (hasImage || /\bmap\b/i.test(stemLines[0] || '')) return 'map';
  if (/assertion\s*\(?a\)?/i.test(all) && /reason\s*\(?r\)?/i.test(all)) return 'assertion';
  if (/\blist[\s-]*(i|1)\b|\bmatch\b|\bpairs?\b|correctly\s+matched/i.test(all)) return 'match';
  if (/chronolog|correct\s+(sequence|order)|\barrange\b|from\s+(north|south|east|west)\s+to/i.test(all)) return 'sequence';
  const numbered = stemLines.slice(1).filter((l) => /^(\d+|i{1,3}|iv|v)[.)]\s/i.test(l)).length;
  if (numbered >= 2 || /\bstatements?\b/i.test(all)) return 'statements';
  return 'direct';
}

// ---------- the parser ----------

const Q_RE = /^Q\s*(\d+)\s*[.):]\s*(.*)$/;
const OPT_RE = /^\(\s*([a-eA-E])\s*\)\s*([\s\S]*?)\s*([✓✔])?\s*$/;
const ANS_RE = /^Answer\s*[:\-–]?\s*\(?\s*([a-dA-D])\s*\)?\s*(.*)$/i;
const EXPL_RE = /^Explanation\s*[:\-–]?\s*(.*)$/i;
const TAG_RE = /^\[(.+)\]$/;
// "[CSE 2019] [Moderate | Conceptual]": the second bracket is the question's difficulty and type
const LEVEL_RE = /^\s*(easy|moderate|medium|difficult|hard)\s*(?:\|\s*(conceptual|factual)\s*)?$/i;
const DIFFICULTY = { easy: 'Easy', moderate: 'Medium', medium: 'Medium', difficult: 'Hard', hard: 'Hard' };
const isTagText = (inner) => /(19|20)\d{2}/.test(inner) || /^\s*expected\b/i.test(inner);

function contentType(name) {
  const ext = name.split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml' }[ext] || null;
}

export function questionHash(questionText, options) {
  const basis = [normKey(questionText), ...options.map((o) => normKey(o.text))].join('|');
  return crypto.createHash('sha1').update(basis).digest('hex');
}

function stripNumber(heading) {
  const m = /^\s*(\d+)\s*[.)]\s*(.*)$/.exec(heading);
  return m ? { n: Number(m[1]), name: m[2] } : { n: null, name: heading };
}

export function parseQuestionDocx(buffer) {
  const zip = readZip(buffer);
  const paras = paragraphs(zip);

  let subject = '';
  const topics = [];
  let topic = null;
  let subtopic = null;
  const raw = [];
  let cur = null;
  const fileIssues = [];

  const closeQuestion = () => { cur = null; };

  for (const para of paras) {
    const kind = kindOf(para.style);
    const text = clean(para.text.replace(/\n+/g, ' '));

    if (kind === 'title') { if (!subject && text) subject = text; continue; }
    if (kind === 'h1') {
      closeQuestion();
      const declared = /\((\d+)\)\s*$/.exec(text);
      const { n, name } = stripNumber(text.replace(/\s*\(\d+\)\s*$/, ''));
      topic = { name: clean(name) || `Topic ${topics.length + 1}`, order: n ?? topics.length + 1, declaredCount: declared ? Number(declared[1]) : null, subtopics: [] };
      topics.push(topic);
      subtopic = null;
      continue;
    }
    if (kind === 'h2') {
      closeQuestion();
      if (!topic) { fileIssues.push({ severity: 'warn', message: `Subtopic "${text}" appears before any topic heading - ignored.` }); continue; }
      // "Indian Awards (35)": the number in brackets is the declared count, not part of the name
      // (1-3 digits only, so a year such as "Government of India Act (1935)" stays in the name)
      const declaredSub = /\((\d{1,3})\)\s*$/.exec(text);
      const subName = clean(text.replace(/\s*\(\d{1,3}\)\s*$/, ''));
      subtopic = { name: subName || `Part ${topic.subtopics.length + 1}`, order: topic.subtopics.length + 1, declaredCount: declaredSub ? Number(declaredSub[1]) : null };
      topic.subtopics.push(subtopic);
      continue;
    }
    if (!topic) continue; // title page / index

    const q = Q_RE.exec(text);
    if (q) {
      if (!subtopic) {
        subtopic = { name: 'General', order: topic.subtopics.length + 1 };
        topic.subtopics.push(subtopic);
      }
      cur = {
        numberInFile: Number(q[1]), topic, subtopic,
        stem: q[2] ? [q[2]] : [], postTag: [], tagRaw: [], optionLines: [], strayOptionLines: [],
        answer: null, answerText: '', expl: [], images: [], explImages: [], phase: 'stem'
      };
      raw.push(cur);
      continue;
    }
    if (!cur) continue;

    if (para.images.length) {
      if (cur.phase === 'expl') cur.explImages.push(...para.images);
      else cur.images.push(...para.images);
    }
    if (!text) continue;

    if (cur.phase === 'expl') {
      cur.expl.push(text.replace(/^[•●▪\-*]\s*/, ''));
      continue;
    }
    const ex = EXPL_RE.exec(text);
    if (ex) {
      cur.phase = 'expl';
      if (ex[1]) cur.expl.push(ex[1].replace(/^[•●▪\-*]\s*/, ''));
      continue;
    }
    const an = ANS_RE.exec(text);
    if (an) { cur.answer = an[1].toUpperCase(); cur.answerText = clean(an[2]); cur.phase = 'ans'; continue; }
    if (cur.phase === 'ans') continue;

    const tg = TAG_RE.exec(text);
    if (tg) {
      // The difficulty/type bracket comes with the exam tag or on its own line; it is never part of the question
      const parts = tg[1].split(/\]\s*\[/);
      const level = parts.find((x) => LEVEL_RE.test(x));
      const examPart = parts.filter((x) => !LEVEL_RE.test(x)).join('] [');
      if (level) cur.level = level;
      if (examPart && isTagText(examPart)) { cur.tagRaw.push(examPart); continue; }
      if (level && !examPart) continue;
    }

    const op = OPT_RE.exec(text);
    if (op) {
      cur.phase = 'opts';
      cur.optionLines.push({ letter: op[1].toUpperCase(), text: clean(op[2]), tick: Boolean(op[3]) });
      continue;
    }
    if (cur.phase === 'opts') { cur.strayOptionLines.push(text); continue; }
    if (cur.tagRaw.length) cur.postTag.push(text); else cur.stem.push(text);
  }

  const images = new Map();
  const questions = raw.map((r) => finishQuestion(r, zip, images));

  // Whole-file checks. A question printed twice is imported once: an exact repeat is skipped, and a
  // repeat from another exam/year adds that tag to the first copy ("also asked in ...").
  const byHash = new Map();
  for (const q of questions) {
    if (!q.hash) continue;
    const first = byHash.get(q.hash);
    if (!first) { byHash.set(q.hash, q); continue; }
    q.skip = true;
    q.duplicateOf = first.numberInFile;
    const sameTag = (q.source?.label || '') === (first.source?.label || '');
    if (!sameTag && q.source) {
      if (!first.source) first.source = q.source;
      else if (!first.alsoAsked.some((s) => s.label === q.source.label)) first.alsoAsked.push(q.source);
    }
    q.issues.push({ severity: 'info', code: 'duplicate', message: sameTag ? `Exact repeat of Q${first.numberInFile} - skipped.` : `Same question as Q${first.numberInFile}; its tag (${q.source?.label || 'none'}) was added to Q${first.numberInFile} as "also asked in".` });
    if (q.correctOption !== first.correctOption) {
      first.issues.push({ severity: 'warn', code: 'key_conflict', message: `Repeated as Q${q.numberInFile} with a different answer (${(q.correctOption || '?').toLowerCase()}); kept (${(first.correctOption || '?').toLowerCase()}).` });
    }
  }
  const numbers = questions.map((q) => q.numberInFile);
  for (let i = 1; i < numbers.length; i++) {
    if (numbers[i] !== numbers[i - 1] + 1) fileIssues.push({ severity: 'warn', message: `Question numbers jump from Q${numbers[i - 1]} to Q${numbers[i]}.` });
  }
  const topicList = topics.map((t) => {
    const count = questions.filter((q) => q.topic === t.name).length;
    if (t.declaredCount != null && t.declaredCount !== count) {
      fileIssues.push({ severity: 'warn', message: `Topic "${t.name}" says (${t.declaredCount}) but ${count} questions were found under it.` });
    }
    const subtopics = t.subtopics.map((s) => {
      const subCount = questions.filter((q) => q.topic === t.name && q.subtopic === s.name).length;
      if (s.declaredCount != null && s.declaredCount !== subCount) {
        fileIssues.push({ severity: 'warn', message: `Subtopic "${s.name}" (in ${t.name}) says (${s.declaredCount}) but ${subCount} questions were found under it.` });
      }
      return { name: s.name, order: s.order, count: subCount };
    });
    return { name: t.name, order: t.order, declaredCount: t.declaredCount, count, subtopics: subtopics.filter((s) => s.count > 0) };
  });
  if (!subject) fileIssues.push({ severity: 'warn', message: 'The file has no Title line, so the subject name must be typed in.' });
  if (!questions.length) fileIssues.push({ severity: 'error', message: 'No questions were found. Questions must start with "Q1.", "Q2." ... under Heading 1 / Heading 2 titles.' });

  // ok = imports clean, warn = imports but someone should look, error = not imported, skipped = repeat
  const counts = { total: questions.length, ok: 0, warn: 0, error: 0, skipped: 0, fixed: 0, importable: 0 };
  for (const q of questions) {
    if (q.skip) counts.skipped++;
    else if (q.issues.some((i) => i.severity === 'error')) counts.error++;
    else if (q.issues.some((i) => i.severity === 'warn')) counts.warn++;
    else counts.ok++;
    if (q.fixes.length) counts.fixed++;
    q.importable = !q.skip && !q.issues.some((i) => i.severity === 'error');
    if (q.importable) counts.importable++;
  }
  return { subject, topics: topicList, questions, images, fileIssues, counts };
}

function dedupeStem(r) {
  // The tag usually follows the first stem line and the statements come after it - keep those.
  // Some questions repeat the whole stem after the tag; keep only one copy (the fuller one).
  const first = r.stem[0] || '';
  const preRest = r.stem.slice(1);
  let post = r.postTag.filter((l) => normKey(l) !== normKey(first));
  const dupOfFirst = r.postTag.length - post.length;
  if (!preRest.length) {
    return { lines: [first, ...post].filter(Boolean), fixed: dupOfFirst ? 'Removed a repeated copy of the question line.' : null };
  }
  const preKeys = preRest.map(normKey);
  const dupCount = post.filter((l) => { const k = normKey(l); return preKeys.some((p) => p === k || (k.length > 6 && (p.includes(k) || k.includes(p)))); }).length;
  if (post.length && dupCount / post.length >= 0.5) {
    const size = (ls) => ls.reduce((n, l) => n + l.length, 0);
    const keep = post.length > preRest.length || (post.length === preRest.length && size(post) > size(preRest)) ? post : preRest;
    return { lines: [first, ...keep], fixed: 'The statements/list were printed twice; kept one copy.' };
  }
  return { lines: [first, ...preRest, ...post].filter(Boolean), fixed: dupOfFirst ? 'Removed a repeated copy of the question line.' : null };
}

function finishQuestion(r, zip, images) {
  const issues = [];
  const fixes = [];
  const warn = (code, message) => issues.push({ severity: 'warn', code, message });
  const error = (code, message) => issues.push({ severity: 'error', code, message });

  // Stem
  const { lines: stemLines, fixed } = dedupeStem(r);
  if (fixed) fixes.push(fixed);
  if (!stemLines.length || !stemLines[0]) error('no_stem', 'The question text is empty.');

  // Options: split into blocks (a new block starts when the letters go back), then take the last
  // complete a-d block that has text in every option.
  const blocks = [];
  for (const line of r.optionLines) {
    const last = blocks[blocks.length - 1];
    if (!last || line.letter <= last[last.length - 1].letter) blocks.push([line]);
    else last.push(line);
  }
  const isSeq = (b, n) => b.length === n && b.every((l, i) => l.letter === LETTERS[i] || (n === 5 && l.letter === 'E' && i === 4));
  const filled = (b) => b.every((l) => l.text);
  let chosen = [...blocks].reverse().find((b) => isSeq(b, 4) && filled(b))
    || [...blocks].reverse().find((b) => isSeq(b, 4));
  if (!chosen) {
    const three = [...blocks].reverse().find((b) => isSeq(b, 3) && filled(b));
    if (three) { chosen = three; warn('three_options', 'Only options (a)-(c) are in the file; option (d) is missing.'); }
  }
  if (r.optionLines.some((l) => l.letter === 'E')) error('five_options', 'Has an option (e); only four options are supported.');
  if (!chosen) error('no_options', r.optionLines.length ? `Options are out of order (${r.optionLines.map((l) => l.letter.toLowerCase()).join('')}).` : 'No options found.');
  else if (blocks.length > 1 || chosen.length !== r.optionLines.length) {
    const blank = blocks.some((b) => b !== chosen && b.every((l) => !l.text));
    fixes.push(blank ? 'Removed an empty repeated set of options (a)-(d).' : 'Removed stray option lines printed before the real options.');
  }
  if (r.strayOptionLines.length) warn('stray_lines', `Text between the options was ignored: "${r.strayOptionLines.join(' / ').slice(0, 120)}".`);
  if (chosen && chosen.some((l) => /^[A-D](\s+[A-D]){2,3}$/.test(l.text))) warn('damaged_codes', 'An option is only "A B C D" - the code row looks damaged in the source.');

  // Answer key
  let correct = null;
  if (chosen) {
    const letters = chosen.map((l) => l.letter);
    const tick = chosen.filter((l) => l.tick).map((l) => l.letter);
    const anyTick = r.optionLines.filter((l) => l.tick).map((l) => l.letter);
    if (r.answer && letters.includes(r.answer)) {
      correct = r.answer;
      if (tick.length && !tick.includes(r.answer)) warn('tick_mismatch', `The ✓ is on (${tick[0].toLowerCase()}) but the Answer line says (${r.answer.toLowerCase()}); used the Answer line.`);
    } else if (tick.length === 1 || (!tick.length && anyTick.length === 1)) {
      correct = tick[0] || anyTick[0];
      warn('no_answer_line', 'No "Answer:" line; used the ✓.');
    } else {
      error('no_key', 'No answer: neither an "Answer:" line nor a single ✓.');
    }
    if (correct && r.answerText) {
      const want = normKey(r.answerText);
      const at = chosen.find((l) => l.letter === correct);
      const other = chosen.find((l) => l.letter !== correct && normKey(l.text) === want);
      if (at && want && normKey(at.text) !== want && other) warn('answer_text_mismatch', `The Answer line's text matches option (${other.letter.toLowerCase()}), not (${correct.toLowerCase()}).`);
    }
  }

  // Source tag
  const source = r.tagRaw.length ? parseExamTag(r.tagRaw[0]) : null;
  if (!source) warn('no_tag', 'No exam/year tag.');
  if (r.tagRaw.length > 1) warn('two_tags', `Two tags found (${r.tagRaw.join(', ')}); used the first.`);

  // Explanation
  const expl = r.expl.filter(Boolean);
  if (!expl.length) warn('no_explanation', 'No explanation.');
  const verified = expl.some((l) => /^key check\b/i.test(l) && /verified/i.test(l));
  if (expl.some((l) => /lost in printing|is damaged|are damaged|misprint|garbled/i.test(l))) warn('source_damaged', 'The explanation says part of this question is damaged in the source.');

  // Pictures
  const imageKeys = [];
  for (const target of r.images) {
    if (!images.has(target)) {
      const data = zip.read(target);
      const type = contentType(target);
      if (data && type) images.set(target, { data, contentType: type });
    }
    if (images.has(target)) imageKeys.push(target);
    else warn('image_missing', `A picture (${target}) could not be read.`);
  }

  const options = chosen ? chosen.map((l) => ({ label: l.letter, text: l.text || '—' })) : [];
  const questionText = stemLines.join('\n');
  const lv = r.level ? LEVEL_RE.exec(r.level) : null;
  return {
    numberInFile: r.numberInFile,
    topic: r.topic.name,
    topicOrder: r.topic.order,
    subtopic: r.subtopic.name,
    subtopicOrder: r.subtopic.order,
    questionText,
    options,
    correctOption: correct,
    explanation: expl.map((l) => `• ${l}`).join('\n'),
    source,
    alsoAsked: [],
    difficulty: lv ? DIFFICULTY[lv[1].toLowerCase()] : null,
    questionType: lv && lv[2] ? lv[2].toLowerCase() : null,
    verified,
    format: detectFormat(stemLines, imageKeys.length > 0),
    images: imageKeys,
    hash: options.length ? questionHash(questionText, options) : null,
    issues,
    fixes
  };
}
