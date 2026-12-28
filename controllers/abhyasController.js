import mongoose from 'mongoose';
import McqQuestion from '../models/McqQuestion.js';
import McqAttempt from '../models/McqAttempt.js';
import McqPracticeItem from '../models/McqPracticeItem.js';
import McqNote from '../models/McqNote.js';
import McqSubtopicMastery from '../models/McqSubtopicMastery.js';
import McqAiUsage from '../models/McqAiUsage.js';
import User from '../models/User.js';
import { practiceAccess, previewQuestionIds, mastery } from './mcqBankController.js';
import { MASTERED_BOX, MCQ_PRODUCTS } from '../constants/mcqProducts.js';
import { istDay } from '../utils/mcqLearning.js';
import { generateFromUrls, GeminiUnavailableError, isBillingError, GEMINI_MODEL } from '../lib/interview/gemini.js';

// Abhyas extras: daily goal, notes on questions, question search, similar questions, the subtopic report
// card and "Explain it simpler". Practice sessions themselves live in mcqBankController.js.

const ACTIVE = { isActive: { $ne: false } };
const oid = (id) => new mongoose.Types.ObjectId(String(id));
const round1 = (n) => Math.round(n * 10) / 10;
const isMasteredItem = (i) => i?.lastResult === 'correct' && (i.box || 0) >= MASTERED_BOX;
const statusOf = (i) => (!i ? 'new' : i.lastResult === 'correct' ? 'right' : 'wrong');
const snippet = (text, n = 180) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const fail = (res, err, what) => {
  console.error(`[abhyas] ${what}:`, err);
  res.status(500).json({ error: `Server error: ${what}` });
};

// An Abhyas bank question the student may use: the subject is unlocked (or the question is in its free sample)
async function loadUsableQuestion(req, res, id, { needOwned = false } = {}) {
  if (!mongoose.isValidObjectId(id)) { res.status(400).json({ error: 'Invalid question' }); return null; }
  const q = await McqQuestion.findOne({ _id: id, bank: true, ...ACTIVE });
  if (!q) { res.status(404).json({ error: 'Question not found' }); return null; }
  const access = await practiceAccess(req, q.subject);
  if (!access.owned) {
    const inSample = !needOwned && (await previewQuestionIds(q.subject, access.previewCount)).has(String(q._id));
    if (!inSample) {
      res.status(403).json({ error: `Unlock ${MCQ_PRODUCTS.practice.name} for ${q.subject} to use this.`, code: 'PRACTICE_LOCKED' });
      return null;
    }
  }
  return { q, access };
}

// ======================= Daily goal =======================

const GOALS = [0, 10, 20, 30, 50, 100];

// PUT /api/mcq/practice/goal { goal } - 0 switches it off
export const setDailyGoal = async (req, res) => {
  try {
    const goal = Number(req.body?.goal);
    if (!GOALS.includes(goal)) return res.status(400).json({ error: `Pick one of ${GOALS.filter(Boolean).join(', ')} (or 0 for no goal)` });
    await User.updateOne({ _id: req.userId }, { $set: { mcqDailyGoal: goal } });
    res.json({ ok: true, goal });
  } catch (err) {
    fail(res, err, 'saving your daily goal');
  }
};

// ======================= Notes =======================

// PUT /api/mcq/practice/notes/:questionId { text } - empty text deletes the note
export const saveNote = async (req, res) => {
  try {
    const found = await loadUsableQuestion(req, res, req.params.questionId);
    if (!found) return;
    const { q } = found;
    const text = String(req.body?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) {
      await McqNote.deleteOne({ user: req.userId, question: q._id });
      return res.json({ ok: true, note: null });
    }
    const note = await McqNote.findOneAndUpdate(
      { user: req.userId, question: q._id },
      { $set: { text, subject: q.subject, topic: q.topic, subtopic: q.subtopic } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ ok: true, note: { text: note.text, updatedAt: note.updatedAt } });
  } catch (err) {
    fail(res, err, 'saving your note');
  }
};

// GET /api/mcq/practice/notes?subject= - My notes, newest first, with the question they belong to
export const listNotes = async (req, res) => {
  try {
    const filter = { user: req.userId, ...(req.query.subject ? { subject: String(req.query.subject) } : {}) };
    const notes = await McqNote.find(filter).sort({ updatedAt: -1 }).limit(500).lean();
    const qs = await McqQuestion.find({ _id: { $in: notes.map((n) => n.question) } }).select('questionText source').lean();
    const qBy = new Map(qs.map((q) => [String(q._id), q]));
    res.json({
      notes: notes.filter((n) => qBy.has(String(n.question))).map((n) => ({
        questionId: n.question,
        text: n.text,
        subject: n.subject,
        topic: n.topic,
        subtopic: n.subtopic,
        updatedAt: n.updatedAt,
        question: snippet(qBy.get(String(n.question)).questionText, 220),
        sourceLabel: qBy.get(String(n.question)).source?.label || ''
      }))
    });
  } catch (err) {
    fail(res, err, 'loading your notes');
  }
};

// ======================= Search =======================

// GET /api/mcq/practice/search?subject=&q= - questions whose text or options contain the words (all of
// them, in any order). Only in a subject the student has unlocked.
export const searchQuestions = async (req, res) => {
  try {
    const subject = String(req.query.subject || '');
    const raw = String(req.query.q || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    const words = raw.split(' ').filter((w) => w.length >= 2).slice(0, 6);
    if (!words.length) return res.status(400).json({ error: 'Type at least two letters to search.' });
    const access = await practiceAccess(req, subject);
    if (!access.owned) return res.status(403).json({ error: `Unlock ${MCQ_PRODUCTS.practice.name} for ${subject} to search its questions.`, code: 'PRACTICE_LOCKED' });

    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = {
      bank: true, subject, ...ACTIVE,
      $and: words.map((w) => {
        const re = new RegExp(esc(w), 'i');
        return { $or: [{ questionText: re }, { 'options.text': re }] };
      })
    };
    const LIMIT = 60;
    const rows = await McqQuestion.find(filter)
      .sort({ partOrder: 1, topicOrder: 1, subtopicOrder: 1, numberInFile: 1 })
      .limit(LIMIT + 1)
      .select('questionText topic subtopic source').lean();
    const items = await McqPracticeItem.find({ user: req.userId, question: { $in: rows.map((r) => r._id) } }).select('question lastResult box').lean();
    const itemBy = new Map(items.map((i) => [String(i.question), i]));
    res.json({
      query: raw,
      more: rows.length > LIMIT,
      results: rows.slice(0, LIMIT).map((r) => ({
        _id: r._id,
        question: snippet(r.questionText, 220),
        topic: r.topic,
        subtopic: r.subtopic,
        sourceLabel: r.source?.label || '',
        status: statusOf(itemBy.get(String(r._id)))
      }))
    });
  } catch (err) {
    fail(res, err, 'searching questions');
  }
};

// ======================= Similar questions =======================

const STOP = new Set(('the of and in to a an is are was were be been being with by for on from as at its it this that these those or ' +
  'which following statements statement correct incorrect given below above consider select answer using code codes only both ' +
  'neither nor none all one two three four not true false about into than then their there they he she his her who whom whose ' +
  'what when where why how has have had also can could may might will would shall should do does did is am but if so such ' +
  'other others most more less many much some any each every same between among during after before under over against ' +
  'list match pair pairs matched option options question questions refers refer known called name named regarding respect ' +
  'india indian').split(/\s+/));
const tokens = (text) => [...new Set(String(text || '').toLowerCase().match(/[a-z][a-z-]{2,}/g) || [])].filter((w) => !STOP.has(w));
const questionWords = (q) => tokens(`${q.questionText} ${(q.options || []).map((o) => o.text).join(' ')}`);

// GET /api/mcq/practice/questions/:id/similar - up to 3 questions like this one: same topic (same subtopic
// counts extra), scored by the rarer words they share. Plain word matching, no AI.
export const similarQuestions = async (req, res) => {
  try {
    const found = await loadUsableQuestion(req, res, req.params.id, { needOwned: true });
    if (!found) return;
    const { q } = found;
    let candidates = await McqQuestion.find({ bank: true, subject: q.subject, topic: q.topic, _id: { $ne: q._id }, ...ACTIVE })
      .select('questionText options topic subtopic source hash').lean();
    if (candidates.length < 6) {
      candidates = await McqQuestion.find({ bank: true, subject: q.subject, _id: { $ne: q._id }, ...ACTIVE })
        .select('questionText options topic subtopic source hash').lean();
    }
    const mine = questionWords(q);
    if (!mine.length || !candidates.length) return res.json({ similar: [] });
    const words = candidates.map(questionWords);
    const df = new Map();
    for (const ws of words) for (const w of ws) df.set(w, (df.get(w) || 0) + 1);
    const N = candidates.length;
    const scored = candidates.map((c, i) => {
      const set = new Set(words[i]);
      let score = 0;
      for (const w of mine) if (set.has(w)) score += Math.log((N + 1) / (df.get(w) || 1));
      if (c.subtopic === q.subtopic) score += 1.5;
      return { c, score };
    })
      .filter((x) => x.score > 2 && x.c.hash !== q.hash)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const items = await McqPracticeItem.find({ user: req.userId, question: { $in: scored.map((x) => x.c._id) } }).select('question lastResult box').lean();
    const itemBy = new Map(items.map((i) => [String(i.question), i]));
    res.json({
      similar: scored.map(({ c }) => ({
        _id: c._id,
        question: snippet(c.questionText, 200),
        topic: c.topic,
        subtopic: c.subtopic,
        sourceLabel: c.source?.label || '',
        status: statusOf(itemBy.get(String(c._id)))
      }))
    });
  } catch (err) {
    fail(res, err, 'finding similar questions');
  }
};

// ======================= Subtopic report card =======================

// GET /api/mcq/practice/subjects/:subject/report?topic=&subtopic= - one subtopic (or a whole topic when
// subtopic is left out): level, first try vs now, mastered questions, time vs others, accuracy session by
// session, and when it was mastered.
export const subtopicReport = async (req, res) => {
  try {
    const subject = String(req.params.subject);
    const topic = String(req.query.topic || '');
    const subtopic = req.query.subtopic !== undefined ? String(req.query.subtopic) : null;
    if (!topic) return res.status(400).json({ error: 'topic is required' });
    const access = await practiceAccess(req, subject);
    const userId = oid(req.userId);

    const scope = { bank: true, subject, topic, ...(subtopic !== null ? { subtopic } : {}), ...ACTIVE };
    const questions = await McqQuestion.find(scope).select('_id subtopic stats source').lean();
    if (!questions.length) return res.status(404).json({ error: 'No questions here' });
    const ids = questions.map((q) => q._id);
    const [items, masteryRows, sessions] = await Promise.all([
      McqPracticeItem.find({ user: userId, question: { $in: ids } }).lean(),
      McqSubtopicMastery.find({ user: userId, subject, topic, ...(subtopic !== null ? { subtopic } : {}) }).lean(),
      McqAttempt.aggregate([
        { $match: { user: userId, subject, source: 'bank', 'responses.question': { $in: ids } } },
        { $project: { submittedAt: 1, updatedAt: 1, responses: 1 } },
        { $unwind: '$responses' },
        { $match: { 'responses.question': { $in: ids }, $or: [{ 'responses.selectedOption': { $ne: null } }, { 'responses.revealed': true }] } },
        { $group: {
          _id: '$_id',
          at: { $first: { $ifNull: ['$submittedAt', '$updatedAt'] } },
          answered: { $sum: { $cond: [{ $ne: ['$responses.selectedOption', null] }, 1, 0] } },
          correct: { $sum: { $cond: [{ $and: [{ $ne: ['$responses.selectedOption', null] }, { $eq: ['$responses.selectedOption', '$responses.correctOption'] }] }, 1, 0] } },
          seconds: { $sum: '$responses.timeSpentSeconds' }
        } },
        { $match: { answered: { $gt: 0 } } },
        { $sort: { at: 1 } },
        { $limit: 40 }
      ])
    ]);

    const seen = items.length;
    const right = items.filter((i) => i.lastResult === 'correct').length;
    const firstRight = items.filter((i) => i.firstResult === 'correct').length;
    const mastered = items.filter(isMasteredItem).length;
    const answers = items.reduce((s, i) => s + (i.seen || 0), 0);
    const mySeconds = items.reduce((s, i) => s + (i.totalTimeSeconds || 0), 0);
    // Everyone's average time on the questions this student has answered
    const seenIds = new Set(items.map((i) => String(i.question)));
    let commTotal = 0, commCount = 0;
    for (const q of questions) {
      if (!seenIds.has(String(q._id)) || !q.stats?.timeCount) continue;
      commTotal += q.stats.timeTotal / q.stats.timeCount;
      commCount += 1;
    }
    const level = mastery(questions.length, seen, right);
    // A whole topic: how many of its subtopics are mastered right now
    let subtopics, subtopicsMastered;
    if (subtopic === null) {
      const per = new Map();
      for (const q of questions) {
        const row = per.get(q.subtopic) || { total: 0, seen: 0, right: 0 };
        row.total += 1;
        per.set(q.subtopic, row);
      }
      for (const i of items) {
        const row = per.get(i.subtopic);
        if (!row) continue;
        row.seen += 1;
        if (i.lastResult === 'correct') row.right += 1;
      }
      subtopics = per.size;
      subtopicsMastered = [...per.values()].filter((r) => mastery(r.total, r.seen, r.right) === 'Mastered').length;
    }
    // When the subtopic first reached Mastered (kept even if it has slipped since)
    const masteredAt = subtopic !== null && masteryRows.length ? masteryRows[0].masteredAt : null;

    res.json({
      subject, topic, subtopic,
      owned: access.owned,
      questions: questions.length,
      cse: questions.filter((q) => q.source?.cse).length,
      seen, right, mastered,
      due: items.filter((i) => i.nextReviewAt && i.nextReviewAt <= new Date()).length,
      mistakes: items.filter((i) => i.lastResult === 'wrong' || i.lastResult === 'skipped').length,
      level,
      firstTryAccuracy: seen ? round1((firstRight / seen) * 100) : null,
      accuracyNow: seen ? round1((right / seen) * 100) : null,
      avgSeconds: answers ? Math.round(mySeconds / answers) : null,
      othersAvgSeconds: commCount ? Math.round(commTotal / commCount) : null,
      masteredAt,
      subtopics,
      subtopicsMastered,
      sessions: sessions.map((s) => ({
        attemptId: s._id,
        at: s.at,
        answered: s.answered,
        correct: s.correct,
        accuracy: round1((s.correct / s.answered) * 100)
      }))
    });
  } catch (err) {
    fail(res, err, 'building the report card');
  }
};

// ======================= Explain it simpler (AI) =======================

const AI_DAILY_LIMIT = () => Math.max(1, Number(process.env.MCQ_AI_DAILY_LIMIT) || 25);   // new explanations per student per day
const AI_MONTHLY_CAP = () => Math.max(0, Number(process.env.MCQ_AI_MONTHLY_CAP) || 2500); // new explanations per month, site-wide

const monthStartIst = () => {
  const d = istDay();
  return new Date(`${d.slice(0, 7)}-01T00:00:00+05:30`);
};

const SYSTEM = 'You are a friendly, careful UPSC Prelims mentor. You explain answers to multiple-choice questions in simple, '
  + 'plain English for a student who found the printed explanation hard. You never add facts, dates or numbers that are not in '
  + 'the question, its options or the explanation you are given.';

const buildPrompt = (q) => {
  const opts = (q.options || []).map((o) => `(${o.label}) ${o.text}`).join('\n');
  return [
    `Question:\n${q.questionText}`,
    `Options:\n${opts}`,
    `Correct answer: (${q.correctOption}) ${(q.options || []).find((o) => o.label === q.correctOption)?.text || ''}`,
    `Printed explanation:\n${q.explanation || '(none)'}`,
    '',
    'Write the simpler explanation now:',
    '- 4 to 6 short sentences, everyday words, no headings, no markdown, no bullet points.',
    '- Say plainly why the correct option is right, and why the most tempting wrong option is wrong.',
    '- End with one line that starts with "Remember:" and gives an easy way to recall it.',
    '- Use only facts from the question, the options and the printed explanation.'
  ].join('\n');
};

// POST /api/mcq/practice/questions/:id/explain-simpler - written once per question by AI, then saved and
// shown to everyone instantly. Only after the student has answered the question (so it is never a way to
// see answers first). Limits: per student per day, and site-wide per month.
export const explainSimpler = async (req, res) => {
  try {
    const found = await loadUsableQuestion(req, res, req.params.id);
    if (!found) return;
    const { q, access } = found;
    if (q.simpleExplanation?.text) return res.json({ text: q.simpleExplanation.text, cached: true });

    if (!access.isAdmin) {
      const answered = await McqPracticeItem.exists({ user: req.userId, question: q._id });
      if (!answered) return res.status(400).json({ error: 'Answer the question first, then ask for a simpler explanation.' });
      const usage = await McqAiUsage.findOne({ user: req.userId, day: istDay() }).lean();
      if ((usage?.count || 0) >= AI_DAILY_LIMIT()) {
        return res.status(429).json({ error: `You have used today's ${AI_DAILY_LIMIT()} simpler explanations. More tomorrow.`, code: 'AI_DAILY_LIMIT' });
      }
    }
    const thisMonth = await McqQuestion.countDocuments({ 'simpleExplanation.createdAt': { $gte: monthStartIst() } });
    if (thisMonth >= AI_MONTHLY_CAP()) {
      return res.status(503).json({ error: 'Simpler explanations are paused for this month. The printed explanation is above.', code: 'AI_MONTHLY_CAP' });
    }

    let text = '';
    try {
      // The budget covers Gemini's thinking too, so it is generous; a reply cut short is never saved
      const out = await generateFromUrls({ system: SYSTEM, prompt: buildPrompt(q), temperature: 0.3, maxOutputTokens: 4096, retries: 1, thinking: 'low', timeoutMs: 60000 });
      if (out.finishReason === 'STOP') text = out.text;
      else console.warn(`[abhyas] explain-simpler for ${q._id} stopped early: ${out.finishReason}`);
    } catch (err) {
      if (err instanceof GeminiUnavailableError || isBillingError(err)) {
        return res.status(503).json({ error: 'Simpler explanations are not available right now. Please try again later.', code: 'AI_UNAVAILABLE' });
      }
      console.error('[abhyas] explain-simpler failed:', err?.message || err);
    }
    text = String(text || '').replace(/[*#`_]+/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500);
    if (!text) return res.status(503).json({ error: 'Could not write a simpler explanation this time. Please try again in a minute.', code: 'AI_EMPTY' });

    // Saved for everyone; if two students asked at the same moment, the first one saved wins
    await McqQuestion.updateOne(
      { _id: q._id, 'simpleExplanation.text': { $exists: false } },
      { $set: { simpleExplanation: { text, model: GEMINI_MODEL, createdAt: new Date() } } }
    );
    if (!access.isAdmin) {
      await McqAiUsage.updateOne({ user: req.userId, day: istDay() }, { $inc: { count: 1 } }, { upsert: true });
    }
    const saved = await McqQuestion.findById(q._id).select('simpleExplanation').lean();
    res.json({ text: saved?.simpleExplanation?.text || text, cached: false });
  } catch (err) {
    fail(res, err, 'writing a simpler explanation');
  }
};

// ======================= Practice session report =======================

// The parts of the result that only make sense for an Abhyas practice session (getAttemptResult adds them):
// first time vs revision, when the questions come back, the level of every subtopic touched, subtopics
// mastered for the first time in this session (and still mastered at its end), and the student's notes.
export async function practiceReportExtras(attempt) {
  const responses = attempt.responses || [];
  const answeredRs = responses.filter((r) => r.selectedOption || r.revealed);
  const ids = responses.map((r) => r.question);
  const [items, notes, masteredRows] = await Promise.all([
    McqPracticeItem.find({ user: attempt.user, question: { $in: ids } }).select('question nextReviewAt lastResult box').lean(),
    McqNote.find({ user: attempt.user, question: { $in: ids } }).select('question text').lean(),
    McqSubtopicMastery.find({ user: attempt.user, subject: attempt.subject, masteredAt: { $gte: attempt.startedAt } }).lean()
  ]);

  // First time vs revision (sessions recorded before this existed have no flag and are left out)
  const flagged = answeredRs.filter((r) => typeof r.firstTime === 'boolean');
  const part = (rs) => ({ count: rs.length, correct: rs.filter((r) => r.selectedOption && r.selectedOption === r.correctOption).length });
  const firstTime = flagged.length ? { first: part(flagged.filter((r) => r.firstTime)), revision: part(flagged.filter((r) => !r.firstTime)) } : null;

  // When this session's questions come back for revision
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const buckets = [
    { key: 'soon', label: 'Tomorrow (or now)', upTo: 1.5 },
    { key: 'week', label: 'Within a week', upTo: 8 },
    { key: 'month', label: 'In 2–5 weeks', upTo: 36 },
    { key: 'later', label: 'In about 3 months', upTo: Infinity }
  ].map((b) => ({ ...b, count: 0 }));
  const answeredIds = new Set(answeredRs.map((r) => String(r.question)));
  for (const i of items) {
    if (!answeredIds.has(String(i.question)) || !i.nextReviewAt) continue;
    const days = (new Date(i.nextReviewAt).getTime() - now) / DAY;
    buckets.find((b) => days <= b.upTo).count += 1;
  }

  // Level of every subtopic this session touched, as it stands now
  const subKeys = new Map();
  for (const r of responses) {
    const tag = r.tags?.[0];
    if (tag?.section) subKeys.set(`${tag.section}\u0000${tag.title || ''}`, { topic: tag.section, subtopic: tag.title || '' });
  }
  const subtopics = [];
  for (const { topic, subtopic } of [...subKeys.values()].slice(0, 30)) {
    const [total, its] = await Promise.all([
      McqQuestion.countDocuments({ bank: true, subject: attempt.subject, topic, subtopic, ...ACTIVE }),
      McqPracticeItem.find({ user: attempt.user, subject: attempt.subject, topic, subtopic }).select('lastResult box').lean()
    ]);
    const right = its.filter((i) => i.lastResult === 'correct').length;
    subtopics.push({
      topic, subtopic, questions: total, seen: its.length, right,
      mastered: its.filter(isMasteredItem).length,
      accuracy: its.length ? round1((right / its.length) * 100) : null,
      level: mastery(total, its.length, right)
    });
    const last = subtopics[subtopics.length - 1];
    last.masteredNow = last.level === 'Mastered' && masteredRows.some((m) => m.topic === topic && m.subtopic === subtopic);
  }
  const ORDER = { Mastered: 0, 'Getting there': 1, Learning: 2, 'Not started': 3 };
  subtopics.sort((a, b) => (ORDER[a.level] - ORDER[b.level]) || a.subtopic.localeCompare(b.subtopic));

  return {
    firstTime,
    revisionPlan: buckets.filter((b) => b.count > 0).map(({ key, label, count }) => ({ key, label, count })),
    subtopics,
    masteredNow: subtopics.filter((s) => s.masteredNow).map((s) => s.subtopic),
    notes: Object.fromEntries(notes.map((n) => [String(n.question), n.text]))
  };
}
