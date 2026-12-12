// testNotes.js — a test's notes file (Word) → numbered topics → filed under the subject's syllabus
// → the UPSC PYQs that test each topic. See models/TestNote.js.
//
//   parseTestNotesDocx   "7. World Trade Organization (WTO)" starts a topic; the ● / ➢ / – lines
//                        under it are its points (levels 0 / 1 / 2). No AI.
//   placement (AI)       each topic → one syllabus chapter, or OTHER when it is outside the subject
//                        (current affairs, defence, science…). Batches of PLACE_BATCH.
//   PYQs (AI)            for each placed topic, the bank's PYQs (QuizQuestion, same subject) are
//                        ranked by word overlap; the AI keeps only those the notes actually answer.
//
// Jobs live in this process, one per set. If the server restarts, what was saved stays saved and
// running it again picks up the rest. An admin's placement / PYQ list is never overwritten.

import QuizQuestion from '../models/QuizQuestion.js';
import SubjectSyllabus from '../models/SubjectSyllabus.js';
import { TestNoteSet, TestNoteTopic, OTHER } from '../models/TestNote.js';
import { readZipEntry, paragraphs } from './syllabusDocx.js';
import { runJsonExtraction } from './aiProvider.js';

// ------------------------------------------------------------------ parse

const HEADING = /^(\d{1,3})\s*[.)]\s+(\S.*)$/;
const BULLETS = [
  [/^[●•▪■◆]\s*/, 0],
  [/^[➢►▸➤○◦]\s*/, 1],
  [/^[–—-]\s*/, 2],
];

/** .docx buffer → [{ number, title, blocks: [{ lvl, text }] }]. Text before the first topic is skipped. */
export const parseTestNotesDocx = (buffer) => {
  const paras = paragraphs(readZipEntry(buffer, 'word/document.xml'));
  const topics = [];
  let current = null;
  for (const p of paras) {
    const h = p.text.match(HEADING);
    // A topic heading is the next number in sequence, so a numbered line inside a topic's notes
    // ("1. Brand recognition") does not start a new topic.
    if (h && (!current || Number(h[1]) === current.number + 1) && h[2].length <= 200) {
      current = { number: Number(h[1]), title: h[2].trim(), blocks: [] };
      topics.push(current);
      continue;
    }
    if (!current) continue;
    let text = p.text;
    let lvl = null;
    for (const [re, l] of BULLETS) {
      if (re.test(text)) { text = text.replace(re, ''); lvl = l; break; }
    }
    if (lvl === null) lvl = p.listLevel != null ? Math.min(2, p.listLevel) : 0;
    if (text.trim()) current.blocks.push({ lvl, text: text.trim() });
  }
  return topics;
};

// ------------------------------------------------------------------ syllabus

/** The subject's chapters: the uploaded syllabus. [{ key, number, title, subtopics }] */
export const chaptersFor = async (subject) => (await SubjectSyllabus.findOne({ subject }).lean())?.chapters || [];

const norm = (s) => String(s || '').toLowerCase().replace(/^\s*\d+\s*[.)]\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const pickChapter = (chapters, value) => {
  const k = norm(value);
  if (!k) return null;
  if (k === 'other' || k === 'none') return OTHER;
  const exact = chapters.find((c) => norm(c.title) === k);
  if (exact) return exact.key;
  const near = chapters.filter((c) => norm(c.title).includes(k) || k.includes(norm(c.title)));
  return near.length === 1 ? near[0].key : null;
};

const notesText = (t, maxBlocks, maxChars) =>
  t.blocks.slice(0, maxBlocks).map((b) => `${'  '.repeat(b.lvl)}- ${b.text}`).join('\n').slice(0, maxChars);

const PLACE_BATCH = 20;
const PLACE_SYSTEM = `You file the topics of an Indian UPSC Prelims test's study notes under the syllabus of one subject.
You get the subject's syllabus (numbered chapters with sub-topic lines) and a batch of note topics (title + the start of the notes).
For each topic pick the one chapter that holds its core concept. If the topic is not about this subject at all
(for example defence exercises, space science, awards, polity, culture or general current affairs with no real link to the subject), answer "OTHER".
A current-affairs item that is really about the subject (a new tax scheme, a banking law, an export scheme) goes under its chapter, not OTHER.
Copy the chapter title exactly as written, without its number.
Return JSON only: {"results": [{"t": <topic number>, "chapter": "<exact chapter title or OTHER>", "confidence": <0..1>}]}`;

export const placeBatch = async (topics, subject, chapters) => {
  const outline = chapters.map((c) => [`${c.number}. ${c.title}`, ...c.subtopics.map((s) => `   - ${s}`)].join('\n')).join('\n');
  const out = await runJsonExtraction({
    system: PLACE_SYSTEM,
    prompt: `SUBJECT: ${subject}\n\nSYLLABUS\n${outline}\n\nTOPICS\n\n${topics.map((t, i) => `T${i + 1}. ${t.title}\n${notesText(t, 5, 500)}`).join('\n\n')}`,
    maxOutputTokens: 2500,
    maxRetries: 3,
  });
  const results = Array.isArray(out?.results) ? out.results : [];
  return topics.map((t, i) => {
    const r = results.find((x) => Number(String(x?.t).replace(/\D/g, '')) === i + 1);
    const chapter = pickChapter(chapters, r?.chapter);
    return { _id: t._id, chapter: chapter || '', confidence: chapter ? Math.max(0, Math.min(1, Number(r?.confidence) || 0)) : null };
  });
};

// ------------------------------------------------------------------ PYQ candidates

const STOP = new Set(`the and for are but not you all any can had her was one our out has have his how its may new now old see two way who did get let put say she too use with that this from they will would there their what about which when were been into than then them these those some such only also other more most very over under after before between both each few many much same so own while where why upon being does doing having here just should could shall must following given above below statement statements correct incorrect consider select answer code codes using only none neither either true false india indian government year years per cent percent called known refers refer respect regard regarding context recently`.split(' '));

const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/)
  .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w))
  .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));

const pyqText = (q) => [q.questionText, ...(q.statements || []), ...(q.options || []).map((o) => o.text)].join(' ');

/** Index a PYQ pool once per job: per-question token sets + idf. */
export const indexPool = (pool) => {
  const docs = pool.map((q) => ({ q, toks: new Set(tokens(pyqText(q))) }));
  const df = new Map();
  for (const d of docs) for (const t of d.toks) df.set(t, (df.get(t) || 0) + 1);
  const idf = (t) => Math.log((docs.length + 1) / ((df.get(t) || 0) + 1));
  return { docs, idf };
};

const CANDIDATES = 12;
export const candidatesFor = (topic, { docs, idf }) => {
  const w = new Map();
  for (const t of tokens(topic.title)) w.set(t, (w.get(t) || 0) + 3);
  for (const b of topic.blocks) for (const t of new Set(tokens(b.text))) w.set(t, (w.get(t) || 0) + 1);
  // Cap so one word repeated in every bullet doesn't swamp the rest.
  for (const [t, v] of w) w.set(t, Math.min(v, 6));
  return docs
    .map((d) => {
      let s = 0;
      for (const t of d.toks) if (w.has(t)) s += w.get(t) * idf(t);
      return { q: d.q, s: s / Math.log(3 + d.toks.size) };
    })
    .filter((x) => x.s > 1)
    .sort((a, b) => b.s - a.s)
    .slice(0, CANDIDATES)
    .map((x) => x.q);
};

const PYQ_BATCH = 6;
const PYQ_SYSTEM = `You link UPSC Prelims previous year questions (PYQs) to a student's study-note topics.
For each note topic you get its notes and a short list of candidate PYQs with their correct answers.
Keep a PYQ only if it directly tests the concept or facts this topic's notes cover, so reading these notes would help answer it.
A PYQ that merely mentions a word from the topic, or that tests a different concept, must be left out. Most topics get 0 to 3; an empty list is normal.
Return JSON only: {"results": [{"t": <topic number>, "pyqs": ["<candidate id>", ...]}]}`;

const describePyq = (id, q) => {
  const correct = (q.options || []).find((o) => o.key === q.correctKey);
  return `${id}: ${[q.questionText, ...(q.statements || [])].join(' ').replace(/\s+/g, ' ').slice(0, 420)}`
    + `\n    Answer: ${correct ? correct.text.slice(0, 160) : q.correctKey}`;
};

export const pyqBatch = async (topics, index) => {
  const ids = new Map();      // "P3" → QuizQuestion _id
  const blocks = topics.map((t, i) => {
    const cands = candidatesFor(t, index);
    const lines = cands.map((q) => {
      const id = `P${ids.size + 1}`;
      ids.set(id, { _id: q._id, topic: i + 1 });
      return describePyq(id, q);
    });
    return { t, cands, text: `T${i + 1}. ${t.title}\nNOTES:\n${notesText(t, 14, 1200)}\nCANDIDATE PYQs:\n${lines.join('\n') || '(none)'}` };
  });
  if (!ids.size) return topics.map((t) => ({ _id: t._id, pyqs: [] }));
  const out = await runJsonExtraction({
    system: PYQ_SYSTEM,
    prompt: blocks.map((b) => b.text).join('\n\n---\n\n'),
    maxOutputTokens: 1500,
    maxRetries: 3,
  });
  const results = Array.isArray(out?.results) ? out.results : [];
  return topics.map((t, i) => {
    const r = results.find((x) => Number(String(x?.t).replace(/\D/g, '')) === i + 1);
    const picked = (Array.isArray(r?.pyqs) ? r.pyqs : [])
      .map((p) => ids.get(String(p).trim().toUpperCase()))
      .filter((x) => x && x.topic === i + 1)       // only its own candidates
      .map((x) => x._id);
    return { _id: t._id, pyqs: [...new Map(picked.map((id) => [String(id), id])).values()] };
  });
};

// ------------------------------------------------------------------ jobs

const jobs = new Map();   // setId → { state, step, done, total, placed, linked, error, stop }

export const getNotesJob = (setId) => {
  const j = jobs.get(String(setId));
  return j ? { state: j.state, step: j.step, done: j.done, total: j.total, placed: j.placed, linked: j.linked, error: j.error } : null;
};

export const stopNotesJob = (setId) => {
  const j = jobs.get(String(setId));
  if (j?.state === 'running') j.stop = true;
  return !!j;
};

/**
 * Place the set's topics, then link PYQs. steps: 'place' | 'pyqs' | 'all'.
 * redo: also redo topics the AI already did (never the admin's). Returns at once; runs in the background.
 */
export const startNotesJob = async (setId, { steps = 'all', redo = false } = {}) => {
  const key = String(setId);
  if (jobs.get(key)?.state === 'running') throw Object.assign(new Error('Already running for this test'), { status: 409 });
  const set = await TestNoteSet.findById(setId).lean();
  if (!set) throw Object.assign(new Error('Test not found'), { status: 404 });
  const chapters = await chaptersFor(set.subject);
  if (!chapters.length) throw Object.assign(new Error(`No syllabus uploaded for ${set.subject}. Upload it in Admin → Manage MCQ → Syllabus first.`), { status: 400 });

  const job = { state: 'running', step: '', done: 0, total: 0, placed: 0, linked: 0, error: '', stop: false };
  jobs.set(key, job);

  (async () => {
    try {
      if (steps === 'all' || steps === 'place') {
        const topics = await TestNoteTopic.find({
          set: setId,
          ...(redo ? { placedBy: { $ne: 'admin' } } : { chapter: '' }),
        }).sort({ number: 1 }).lean();
        Object.assign(job, { step: 'place', done: 0, total: topics.length });
        for (let i = 0; i < topics.length && !job.stop; i += PLACE_BATCH) {
          const batch = topics.slice(i, i + PLACE_BATCH);
          const results = await placeBatch(batch, set.subject, chapters);
          await TestNoteTopic.bulkWrite(results.filter((r) => r.chapter).map((r) => ({
            updateOne: { filter: { _id: r._id, placedBy: { $ne: 'admin' } }, update: { $set: { chapter: r.chapter, confidence: r.confidence, placedBy: 'ai' } } },
          })));
          job.placed += results.filter((r) => r.chapter).length;
          job.done += batch.length;
        }
      }

      if (!job.stop && (steps === 'all' || steps === 'pyqs')) {
        const topics = await TestNoteTopic.find({
          set: setId,
          hidden: false,
          chapter: { $nin: ['', OTHER] },
          pyqBy: { $ne: 'admin' },
          ...(redo ? {} : { pyqsAt: null }),
        }).sort({ number: 1 }).lean();
        Object.assign(job, { step: 'pyqs', done: 0, total: topics.length });
        const pool = await QuizQuestion.find({ subject: set.subject })
          .select('questionText statements options correctKey examSource').lean();
        if (pool.length) {
          const index = indexPool(pool);
          for (let i = 0; i < topics.length && !job.stop; i += PYQ_BATCH) {
            const batch = topics.slice(i, i + PYQ_BATCH);
            const results = await pyqBatch(batch, index);
            await TestNoteTopic.bulkWrite(results.map((r) => ({
              updateOne: { filter: { _id: r._id, pyqBy: { $ne: 'admin' } }, update: { $set: { pyqs: r.pyqs, pyqBy: 'ai', pyqsAt: new Date() } } },
            })));
            job.linked += results.reduce((n, r) => n + r.pyqs.length, 0);
            job.done += batch.length;
          }
        } else {
          job.done = job.total;
        }
      }
      job.state = job.stop ? 'stopped' : 'done';
    } catch (err) {
      console.error(`test notes job ${key}:`, err);
      Object.assign(job, { state: 'failed', error: err.message || 'AI step failed' });
    }
  })();

  return getNotesJob(key);
};
