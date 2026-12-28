import crypto from 'node:crypto';
import mongoose from 'mongoose';
import McqQuestion from '../models/McqQuestion.js';
import McqTest from '../models/McqTest.js';
import McqAttempt from '../models/McqAttempt.js';
import McqFlag from '../models/McqFlag.js';
import McqImage from '../models/McqImage.js';
import McqImport from '../models/McqImport.js';
import McqPracticeItem from '../models/McqPracticeItem.js';
import McqSubjectPricing from '../models/McqSubjectPricing.js';
import McqPurchaseRequest from '../models/McqPurchaseRequest.js';
import McqNote from '../models/McqNote.js';
import User from '../models/User.js';
import { isAdminEmail } from '../middlewares/adminMiddleware.js';
import { parseQuestionDocx, FORMAT_LABELS } from '../utils/mcqDocx.js';
import { buildResponses, attemptPayload } from '../utils/mcqAttempts.js';
import { streakFor } from '../utils/mcqLearning.js';
import { UPSC_RULES, MCQ_PRODUCTS, KASAUTI_RESERVE, MASTERED_BOX } from '../constants/mcqProducts.js';

// Abhyas (topic-wise practice from the question bank) and the Word-file tools behind it and behind
// Kasauti's full tests.

const ACTIVE = { isActive: { $ne: false } };
const FINISHED = ['submitted', 'auto-submitted'];

const loadAdmin = async (req, res) => {
  const user = await User.findById(req.userId).select('email');
  if (!user || !isAdminEmail(user.email)) {
    res.status(403).json({ error: 'Access denied: Admin only' });
    return null;
  }
  return user;
};

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ======================= Admin: Word files =======================

function parseUpload(req, res) {
  if (!req.file?.buffer) { res.status(400).json({ error: 'Choose a Word (.docx) file first.' }); return null; }
  if (!/\.docx$/i.test(req.file.originalname || '')) { res.status(400).json({ error: 'Only .docx Word files can be imported (not .doc or PDF).' }); return null; }
  try {
    return parseQuestionDocx(req.file.buffer);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not read this Word file.' });
    return null;
  }
}

const cleanName = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 120);

// What the admin sees before importing: totals, every repaired/doubtful question, and (for the bank)
// what will change compared with what is already live.
function reportFor(parsed, { subject, part, target }) {
  const problems = parsed.questions
    .filter((q) => q.issues.length || q.fixes.length)
    .map((q) => ({
      number: q.numberInFile,
      topic: q.topic,
      subtopic: q.subtopic,
      importable: q.importable,
      issues: q.issues,
      fixes: q.fixes,
      preview: q.questionText.split('\n')[0].slice(0, 140)
    }));
  const samples = parsed.questions.filter((q) => q.importable).slice(0, 3).map(sampleView);
  const formats = {};
  for (const q of parsed.questions) if (q.importable) formats[q.format] = (formats[q.format] || 0) + 1;
  return {
    target,
    subject,
    part,
    fileTitle: parsed.subject,
    counts: parsed.counts,
    fileIssues: parsed.fileIssues,
    topics: parsed.topics,
    formats: Object.entries(formats).map(([format, count]) => ({ format, label: FORMAT_LABELS[format] || format, count })),
    images: parsed.images.size,
    verified: parsed.questions.filter((q) => q.importable && q.verified).length,
    cse: parsed.questions.filter((q) => q.importable && q.source?.cse).length,
    problems,
    samples
  };
}

const sampleView = (q) => ({
  number: q.numberInFile,
  topic: q.topic,
  subtopic: q.subtopic,
  questionText: q.questionText,
  options: q.options,
  correctOption: q.correctOption,
  explanation: q.explanation,
  source: q.source?.label || '',
  alsoAsked: (q.alsoAsked || []).map((s) => s.label),
  verified: q.verified,
  format: q.format,
  hasImage: q.images.length > 0
});

async function compareWithBank(parsed, subject, part) {
  const existing = await McqQuestion.find({ bank: true, subject, part }).select('hash correctOption isActive').lean();
  const byHash = new Map(existing.map((q) => [q.hash, q]));
  const inFile = new Set();
  let added = 0, keyChanged = 0, same = 0, revived = 0;
  for (const q of parsed.questions) {
    if (!q.importable) continue;
    inFile.add(q.hash);
    const old = byHash.get(q.hash);
    if (!old) added += 1;
    else {
      if (old.isActive === false) revived += 1;
      if (old.correctOption !== q.correctOption) keyChanged += 1;
      else same += 1;
    }
  }
  const retired = existing.filter((q) => q.isActive !== false && !inFile.has(q.hash)).length;
  return { existing: existing.filter((q) => q.isActive !== false).length, added, keyChanged, unchanged: same, revived, retired };
}

// POST /api/mcq/admin/docx/check  (multipart: file, target=bank|test, subject?)
export const checkDocx = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  const parsed = parseUpload(req, res);
  if (!parsed) return;
  try {
    const target = req.body?.target === 'test' ? 'test' : 'bank';
    const subject = cleanName(req.body?.subject) || parsed.subject;
    const part = parsed.subject || subject;
    const report = reportFor(parsed, { subject, part, target });
    if (target === 'bank' && subject) report.compare = await compareWithBank(parsed, subject, part);
    if (target === 'test' && parsed.counts.importable !== UPSC_RULES.questionCount) {
      report.fileIssues = [...report.fileIssues, { severity: 'warn', message: `A full test is normally ${UPSC_RULES.questionCount} questions; this file gives ${parsed.counts.importable}.` }];
    }
    res.json(report);
  } catch (err) {
    console.error('Error checking question file:', err);
    res.status(500).json({ error: 'Server error checking the file' });
  }
};

async function storeImages(parsed) {
  const idByTarget = new Map();
  for (const [target, img] of parsed.images) {
    const sha1 = crypto.createHash('sha1').update(img.data).digest('hex');
    const doc = await McqImage.findOneAndUpdate(
      { sha1 },
      { $setOnInsert: { sha1, contentType: img.contentType, size: img.data.length, data: img.data } },
      { upsert: true, new: true, projection: { _id: 1 } }
    );
    idByTarget.set(target, doc._id);
  }
  return idByTarget;
}

// The fields a Word-file question carries, for both the bank and full tests
function questionFields(q, { subject, part, partOrder, imageIds, importId }) {
  return {
    subject,
    part,
    partOrder,
    topic: q.topic,
    topicOrder: q.topicOrder,
    subtopic: q.subtopic,
    subtopicOrder: q.subtopicOrder,
    numberInFile: q.numberInFile,
    questionText: q.questionText,
    options: q.options,
    correctOption: q.correctOption,
    explanation: q.explanation,
    tags: [{ section: q.topic, title: q.subtopic, matched: true }],
    rawTags: q.source ? [q.source.raw] : [],
    examSource: q.source?.label || '',
    source: q.source || undefined,
    alsoAsked: q.alsoAsked?.length ? q.alsoAsked : undefined,
    // From the file's "[Moderate | Conceptual]" bracket; a question without one keeps the defaults
    difficulty: q.difficulty || undefined,
    questionType: q.questionType || undefined,
    verified: !!q.verified,
    format: q.format,
    images: q.images.length ? q.images.map((t) => imageIds.get(t)).filter(Boolean) : undefined,
    hash: q.hash,
    reviewNotes: q.issues.filter((i) => i.severity === 'warn').map((i) => i.message),
    importId
  };
}

// POST /api/mcq/admin/docx/import  (multipart: file, target=bank|test, subject?, title?, durationMinutes?, expectedCutoff?)
export const importDocx = async (req, res) => {
  const admin = await loadAdmin(req, res);
  if (!admin) return;
  const parsed = parseUpload(req, res);
  if (!parsed) return;
  const target = req.body?.target === 'test' ? 'test' : 'bank';
  const subject = cleanName(req.body?.subject) || parsed.subject;
  if (!subject) return res.status(400).json({ error: 'Type the subject name (the file has no title line).' });
  const part = parsed.subject || subject;
  const importable = parsed.questions.filter((q) => q.importable);
  if (!importable.length) return res.status(400).json({ error: 'Nothing to import: no question in this file passed the checks.' });

  try {
    const imageIds = await storeImages(parsed);
    const record = new McqImport({
      target, subject, part,
      fileName: req.file.originalname,
      uploadedBy: admin._id,
      uploadedByEmail: admin.email,
      counts: parsed.counts,
      fileIssues: parsed.fileIssues.map((i) => i.message)
    });

    if (target === 'test') {
      const durationMinutes = Number(req.body?.durationMinutes) > 0 ? Number(req.body.durationMinutes) : UPSC_RULES.durationMinutes;
      const cutoff = req.body?.expectedCutoff !== undefined && req.body.expectedCutoff !== '' ? Number(req.body.expectedCutoff) : null;
      const test = await McqTest.create({
        title: cleanName(req.body?.title) || `${subject} — Full Test`,
        subject,
        description: `${importable.length} questions · ${durationMinutes} minutes · +${UPSC_RULES.marksPerQuestion} / −${Math.round(UPSC_RULES.marksPerQuestion * UPSC_RULES.negativeMarkingRatio * 100) / 100}`,
        durationMinutes,
        marksPerQuestion: UPSC_RULES.marksPerQuestion,
        negativeMarkingRatio: UPSC_RULES.negativeMarkingRatio,
        isPublished: false,
        requiresPurchase: true,
        kind: 'full',
        expectedCutoff: Number.isFinite(cutoff) ? cutoff : null,
        importId: record._id,
        instructions: [
          `${importable.length} questions, ${durationMinutes} minutes.`,
          `+${UPSC_RULES.marksPerQuestion} for a correct answer, −${Math.round(UPSC_RULES.marksPerQuestion * UPSC_RULES.negativeMarkingRatio * 100) / 100} for a wrong one, 0 if you leave it.`,
          'The test submits itself when the time is up.'
        ]
      });
      const docs = importable.map((q, i) => ({
        ...questionFields(q, { subject, part, partOrder: 0, imageIds, importId: record._id }),
        test: test._id,
        order: i + 1,
        bank: false
      }));
      const created = await McqQuestion.insertMany(docs);
      test.questionCount = created.length;
      test.totalMarks = created.length * UPSC_RULES.marksPerQuestion;
      await test.save();
      record.test = test._id;
      record.createdIds = created.map((d) => d._id);
      record.result = { created: created.length };
      await record.save();
      return res.json({ ok: true, target, test: { _id: test._id, title: test.title, questionCount: test.questionCount, isPublished: false }, result: record.result });
    }

    // Question bank: match on the text fingerprint so a corrected re-upload updates questions in place
    // (students keep their progress) instead of duplicating them.
    const partRow = await McqQuestion.findOne({ bank: true, subject, part }).select('partOrder').lean();
    let partOrder = partRow?.partOrder;
    if (partOrder === undefined) {
      const maxRow = await McqQuestion.findOne({ bank: true, subject }).sort({ partOrder: -1 }).select('partOrder').lean();
      partOrder = maxRow ? (maxRow.partOrder || 0) + 1 : 0;
    }
    const existing = await McqQuestion.find({ bank: true, subject, part }).select('hash correctOption isActive explanation').lean();
    const byHash = new Map(existing.map((q) => [q.hash, q]));
    const ops = [];
    const createdDocs = [];
    let updated = 0, keyChanged = 0, revived = 0;
    for (const q of importable) {
      const fields = questionFields(q, { subject, part, partOrder, imageIds, importId: record._id });
      const old = byHash.get(q.hash);
      if (!old) {
        createdDocs.push({ ...fields, bank: true, order: q.numberInFile, isActive: true });
        continue;
      }
      const update = { $set: { ...fields, isActive: true } };
      if (old.isActive === false) revived += 1;
      if (old.correctOption !== q.correctOption) {
        keyChanged += 1;
        update.$push = { answerHistory: { changedBy: admin._id, fromOption: old.correctOption, toOption: q.correctOption, explanationChanged: old.explanation !== q.explanation, note: `Re-upload of ${req.file.originalname}` } };
      }
      ops.push({ updateOne: { filter: { _id: old._id }, update } });
      updated += 1;
    }
    const inFile = new Set(importable.map((q) => q.hash));
    const toRetire = existing.filter((q) => q.isActive !== false && !inFile.has(q.hash)).map((q) => q._id);
    if (ops.length) await McqQuestion.bulkWrite(ops, { ordered: false });
    const created = createdDocs.length ? await McqQuestion.insertMany(createdDocs) : [];
    if (toRetire.length) await McqQuestion.updateMany({ _id: { $in: toRetire } }, { $set: { isActive: false } });

    record.createdIds = created.map((d) => d._id);
    record.retiredIds = toRetire;
    record.result = { created: created.length, updated, keyChanged, revived, retired: toRetire.length };
    await record.save();
    res.json({ ok: true, target, subject, part, result: record.result });
  } catch (err) {
    console.error('Error importing question file:', err);
    res.status(500).json({ error: 'Server error importing the file' });
  }
};

// GET /api/mcq/admin/bank/subjects - every bank subject with counts, plus recent uploads
export const listBankSubjectsAdmin = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  try {
    const rows = await McqQuestion.aggregate([
      { $match: { bank: true } },
      { $group: {
        _id: '$subject',
        active: { $sum: { $cond: [{ $ne: ['$isActive', false] }, 1, 0] } },
        retired: { $sum: { $cond: [{ $eq: ['$isActive', false] }, 1, 0] } },
        needsReview: { $sum: { $cond: [{ $and: [{ $ne: ['$isActive', false] }, { $gt: [{ $size: { $ifNull: ['$reviewNotes', []] } }, 0] }] }, 1, 0] } },
        topics: { $addToSet: '$topic' },
        parts: { $addToSet: '$part' },
        kasautiOnly: { $sum: { $cond: [{ $and: [{ $ne: ['$isActive', false] }, { $eq: ['$pool', 'kasauti'] }] }, 1, 0] } },
        shared: { $sum: { $cond: [{ $and: [{ $ne: ['$isActive', false] }, { $eq: ['$pool', 'both'] }] }, 1, 0] } },
        // reserved or shared, not used by a full test yet, nothing flagged: what the next full tests can use
        unusedForTests: { $sum: { $cond: [{ $and: [
          { $ne: ['$isActive', false] },
          { $in: ['$pool', ['kasauti', 'both']] },
          { $not: [{ $ifNull: ['$usedInFullTest', false] }] },
          { $eq: [{ $size: { $ifNull: ['$reviewNotes', []] } }, 0] }
        ] }, 1, 0] } }
      } },
      { $sort: { _id: 1 } }
    ]);
    const [imports, fullTests] = await Promise.all([
      McqImport.find({}).sort({ createdAt: -1 }).limit(30).select('-createdIds -retiredIds').populate('test', 'title isPublished').lean(),
      McqTest.aggregate([{ $match: { kind: 'full' } }, { $group: { _id: '$subject', n: { $sum: 1 }, published: { $sum: { $cond: ['$isPublished', 1, 0] } } } }])
    ]);
    const fullBy = new Map(fullTests.map((t) => [t._id, t]));
    res.json({
      subjects: rows.map((r) => ({
        subject: r._id, active: r.active, retired: r.retired, needsReview: r.needsReview, topicCount: r.topics.length, parts: r.parts.filter(Boolean),
        kasautiOnly: r.kasautiOnly, shared: r.shared, inAbhyas: r.active - r.kasautiOnly, unusedForTests: r.unusedForTests,
        fullTestsPossible: Math.floor(r.unusedForTests / UPSC_RULES.questionCount),
        fullTests: fullBy.get(r._id)?.n || 0, fullTestsPublished: fullBy.get(r._id)?.published || 0
      })),
      imports
    });
  } catch (err) {
    console.error('Error listing bank subjects:', err);
    res.status(500).json({ error: 'Server error listing the question bank' });
  }
};

// GET /api/mcq/admin/bank/questions?subject=&topic=&subtopic=&review=1&q=&page=
export const listBankQuestionsAdmin = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  try {
    const { subject, topic, subtopic, review, q, retired, pool } = req.query;
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    const filter = { bank: true, subject: String(subject) };
    if (topic) filter.topic = String(topic);
    if (subtopic) filter.subtopic = String(subtopic);
    if (retired === '1') filter.isActive = false; else Object.assign(filter, ACTIVE);
    if (review === '1') filter['reviewNotes.0'] = { $exists: true };
    if (pool === 'kasauti' || pool === 'both') filter.pool = pool;
    else if (pool === 'abhyas') filter.pool = { $nin: ['kasauti', 'both'] };
    if (q) filter.questionText = { $regex: escapeRegex(String(q).slice(0, 80)), $options: 'i' };
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = 25;
    const [total, questions] = await Promise.all([
      McqQuestion.countDocuments(filter),
      McqQuestion.find(filter).sort({ partOrder: 1, topicOrder: 1, subtopicOrder: 1, numberInFile: 1 }).skip((page - 1) * pageSize).limit(pageSize)
        .select('questionText options correctOption explanation topic subtopic numberInFile source alsoAsked verified format images reviewNotes isActive stats part pool usedInFullTest').lean()
    ]);
    res.json({
      total, page, pageSize,
      questions: questions.map((x) => ({ ...x, pool: x.pool || 'abhyas', images: (x.images || []).map((id) => `/api/mcq/images/${id}`), sourceLabel: x.source?.label || '' }))
    });
  } catch (err) {
    console.error('Error listing bank questions:', err);
    res.status(500).json({ error: 'Server error listing questions' });
  }
};

// PATCH /api/mcq/admin/bank/questions/:id - fix a question, retire/restore it, mark it checked, or move it
// between Abhyas and Kasauti
export const updateBankQuestionAdmin = async (req, res) => {
  const admin = await loadAdmin(req, res);
  if (!admin) return;
  try {
    const q = await McqQuestion.findOne({ _id: req.params.id, bank: true });
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const b = req.body || {};
    if (typeof b.questionText === 'string' && b.questionText.trim()) q.questionText = b.questionText.trim();
    if (Array.isArray(b.options)) {
      const opts = b.options.filter((o) => ['A', 'B', 'C', 'D'].includes(o?.label) && String(o.text || '').trim()).map((o) => ({ label: o.label, text: String(o.text).trim() }));
      if (opts.length < 2) return res.status(400).json({ error: 'At least two options are needed' });
      q.options = opts;
    }
    if (b.correctOption && b.correctOption !== q.correctOption) {
      if (!q.options.some((o) => o.label === b.correctOption)) return res.status(400).json({ error: 'The answer must be one of the options' });
      q.answerHistory.push({ changedBy: admin._id, fromOption: q.correctOption, toOption: b.correctOption, explanationChanged: typeof b.explanation === 'string' && b.explanation !== q.explanation, note: 'Edited in the question bank' });
      q.correctOption = b.correctOption;
    }
    if (typeof b.explanation === 'string') q.explanation = b.explanation;
    if (typeof b.isActive === 'boolean') q.isActive = b.isActive;
    if (b.markChecked === true) q.reviewNotes = [];
    // Move between Abhyas and Kasauti: 'abhyas' | 'kasauti' | 'both'
    if (['abhyas', 'kasauti', 'both'].includes(b.pool)) q.pool = b.pool === 'abhyas' ? undefined : b.pool;
    await q.save();
    res.json({ ok: true, question: { _id: q._id, isActive: q.isActive, correctOption: q.correctOption, reviewNotes: q.reviewNotes || [], pool: q.pool || 'abhyas' } });
  } catch (err) {
    console.error('Error updating bank question:', err);
    res.status(500).json({ error: 'Server error updating question' });
  }
};

// Spread `count` picks over groups in proportion to their size (largest remainder), at random inside each.
function proportionalPick(groups, count) {
  const total = groups.reduce((s, g) => s + g.items.length, 0);
  if (total <= count) return groups.flatMap((g) => g.items);
  const quotas = groups.map((g) => {
    const exact = (g.items.length / total) * count;
    return { g, n: Math.floor(exact), rem: exact - Math.floor(exact) };
  });
  let left = count - quotas.reduce((s, q) => s + q.n, 0);
  for (const q of [...quotas].sort((a, b) => b.rem - a.rem)) { if (left <= 0) break; if (q.n < q.g.items.length) { q.n += 1; left -= 1; } }
  return quotas.flatMap((q) => shuffle(q.g.items).slice(0, q.n));
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

// Copies bank questions into a new draft Kasauti test. Questions are copied (so later bank edits don't
// change a test students already took) and keep a link to the bank question for community stats.
async function createTestFromBank({ subject, title, picked, kind, description, durationMinutes, cutoff }) {
  const test = await McqTest.create({
    title: cleanName(title),
    subject,
    description,
    durationMinutes,
    marksPerQuestion: UPSC_RULES.marksPerQuestion,
    negativeMarkingRatio: UPSC_RULES.negativeMarkingRatio,
    isPublished: false,
    requiresPurchase: true,
    kind,
    scope: [...new Set(picked.map((q) => q.topic))],
    expectedCutoff: Number.isFinite(cutoff) ? cutoff : null,
    instructions: [
      `${picked.length} questions, ${durationMinutes} minutes.`,
      `+${UPSC_RULES.marksPerQuestion} for a correct answer, −${Math.round(UPSC_RULES.marksPerQuestion * UPSC_RULES.negativeMarkingRatio * 100) / 100} for a wrong one, 0 if you leave it.`
    ]
  });
  const copies = picked.map((q, i) => {
    const { _id, createdAt, updatedAt, __v, stats, answerHistory, importId, pool, usedInFullTest, ...rest } = q;
    return { ...rest, bank: false, test: test._id, order: i + 1, bankQuestion: _id, reviewNotes: undefined };
  });
  await McqQuestion.insertMany(copies);
  test.questionCount = copies.length;
  test.totalMarks = copies.length * UPSC_RULES.marksPerQuestion;
  await test.save();
  return test;
}

const readCutoff = (v) => (v !== undefined && v !== '' && v !== null ? Number(v) : null);
const fileOrderSort = (a, b) => (a.partOrder - b.partOrder) || (a.topicOrder - b.topicOrder) || (a.subtopicOrder - b.subtopicOrder) || (a.numberInFile - b.numberInFile);
const subtopicGroups = (rows) => {
  const groups = new Map();
  for (const p of rows) {
    const key = `${p.topic}\u0000${p.subtopic}`;
    if (!groups.has(key)) groups.set(key, { items: [] });
    groups.get(key).items.push(p._id);
  }
  return [...groups.values()];
};

// Questions Kasauti tests may use: the reserve plus the small subtopics shared with Abhyas
const IN_KASAUTI = { pool: { $in: ['kasauti', 'both'] } };
// Questions Abhyas shows: every question bank question. (Abhyas and Kasauti are separate products now, and
// Kasauti gets its own question files, so nothing is held back from Abhyas any more - a question an admin
// once set aside for Kasauti still shows in Abhyas.)
const IN_ABHYAS = {};

// POST /api/mcq/admin/tests/sectional { subject, title, topics?: [], subtopics?: [{topic, subtopic}], count?, onlyCse?, durationMinutes?, expectedCutoff? }
// Builds a draft Kasauti test from the subject's Kasauti questions, spread across the chosen topics.
// Sectional tests may reuse questions from full tests (both are Kasauti) but never Abhyas-only ones.
export const buildSectionalTest = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  try {
    const { subject, title } = req.body || {};
    if (!subject || !title) return res.status(400).json({ error: 'subject and title are required' });
    const count = Math.min(200, Math.max(5, Number(req.body.count) || UPSC_RULES.questionCount));
    const filter = { bank: true, subject, ...ACTIVE, ...IN_KASAUTI };
    const topics = Array.isArray(req.body.topics) ? req.body.topics.filter(Boolean) : [];
    const subtopics = Array.isArray(req.body.subtopics) ? req.body.subtopics.filter((s) => s?.topic && s?.subtopic) : [];
    if (topics.length || subtopics.length) {
      filter.$or = [
        ...(topics.length ? [{ topic: { $in: topics } }] : []),
        ...subtopics.map((s) => ({ topic: s.topic, subtopic: s.subtopic }))
      ];
    }
    if (req.body.onlyCse) filter['source.cse'] = true;
    if (req.body.skipReview !== false) filter['reviewNotes.0'] = { $exists: false };
    const pool = await McqQuestion.find(filter).select('_id topic subtopic').lean();
    if (pool.length < 5) {
      const reserved = await McqQuestion.countDocuments({ bank: true, subject, ...ACTIVE, ...IN_KASAUTI });
      return res.status(400).json({ error: reserved ? `Only ${pool.length} Kasauti questions match - pick more topics.` : `No questions of ${subject} are set aside for Kasauti yet. Reserve them first (Kasauti tests tab).` });
    }
    const pickedIds = proportionalPick(subtopicGroups(pool), count);
    const picked = (await McqQuestion.find({ _id: { $in: pickedIds } }).lean()).sort(fileOrderSort);
    const durationMinutes = Number(req.body.durationMinutes) > 0 ? Number(req.body.durationMinutes) : Math.max(5, Math.round(picked.length * (UPSC_RULES.durationMinutes / UPSC_RULES.questionCount)));
    const test = await createTestFromBank({
      subject, title, picked, kind: 'sectional', durationMinutes, cutoff: readCutoff(req.body.expectedCutoff),
      description: `${picked.length} questions from ${topics.length || subtopics.length ? 'the chosen topics' : 'the whole subject'} · ${durationMinutes} minutes`
    });
    res.json({ ok: true, test: { _id: test._id, title: test.title, questionCount: test.questionCount, durationMinutes, isPublished: false, topics: test.scope } });
  } catch (err) {
    console.error('Error building sectional test:', err);
    res.status(500).json({ error: 'Server error building the test' });
  }
};

// ---- Kasauti reserve: questions held back from Abhyas for full tests ----

// Splits `need` over groups in proportion to their size, never above a group's cap (largest remainder).
function allocate(groups, need) {
  const totalN = groups.reduce((s, g) => s + g.n, 0);
  if (!totalN || need <= 0) return groups.map(() => 0);
  const rows = groups.map((g) => {
    const exact = (need * g.n) / totalN;
    return { cap: g.cap, n: g.n, take: Math.min(Math.floor(exact), g.cap), rem: exact - Math.floor(exact) };
  });
  let left = need - rows.reduce((s, r) => s + r.take, 0);
  while (left > 0) {
    const open = rows.filter((r) => r.take < r.cap).sort((a, b) => (b.rem - a.rem) || (b.n - a.n));
    if (!open.length) break;
    for (const r of open) { if (left <= 0) break; r.take += 1; r.rem = -1; left -= 1; }
    for (const r of rows) if (r.rem === -1) r.rem = 0;
  }
  return rows.map((r) => r.take);
}

// Picks k of a subtopic's questions so the reserve has the same mix as the rest: sorted by
// asked-in-CSE, question type and year, then evenly spaced picks.
function spreadPick(items, k) {
  if (k <= 0) return [];
  const sorted = [...items].sort((a, b) =>
    (Number(!!b.source?.cse) - Number(!!a.source?.cse)) || String(a.format || '').localeCompare(String(b.format || '')) ||
    ((b.source?.year || 0) - (a.source?.year || 0)) || ((a.numberInFile || 0) - (b.numberInFile || 0)));
  const out = [];
  for (let i = 0; i < k; i++) out.push(sorted[Math.min(sorted.length - 1, Math.floor(((i + 0.5) * sorted.length) / k))]);
  return [...new Set(out)];
}

async function planReserve(subject, target) {
  const qs = await McqQuestion.find({ bank: true, subject, ...ACTIVE })
    .select('_id topic subtopic pool reviewNotes source.cse source.year format numberInFile partOrder topicOrder subtopicOrder usedInFullTest').lean();
  const groups = new Map();
  for (const q of qs) {
    const key = `${q.topic}\u0000${q.subtopic}`;
    if (!groups.has(key)) groups.set(key, { topic: q.topic, subtopic: q.subtopic, order: [q.partOrder, q.topicOrder, q.subtopicOrder], items: [] });
    groups.get(key).items.push(q);
  }
  const all = [...groups.values()];
  const isAbhyasOnly = (q) => !q.pool || q.pool === 'abhyas';
  const toShared = [];
  const large = [];
  for (const g of all) {
    if (g.items.length <= KASAUTI_RESERVE.sharedUpTo) toShared.push(...g.items.filter(isAbhyasOnly));
    else large.push(g);
  }
  const already = qs.filter((q) => q.pool === 'kasauti').length;
  const need = Math.max(0, target - already);
  // Only questions nobody has flagged go into the reserve, and every subtopic keeps at least 2 in Abhyas
  const slots = large.map((g) => {
    const eligible = g.items.filter((q) => isAbhyasOnly(q) && !(q.reviewNotes || []).length);
    const inAbhyas = g.items.filter((q) => q.pool !== 'kasauti').length;
    return { g, eligible, n: g.items.length, cap: Math.max(0, Math.min(eligible.length, inAbhyas - 2)) };
  });
  const takes = allocate(slots, need);
  const toKasauti = slots.flatMap((s, i) => spreadPick(s.eligible, takes[i]));

  const kasautiIds = new Set(toKasauti.map((q) => String(q._id)));
  const sharedIds = new Set(toShared.map((q) => String(q._id)));
  const poolAfter = (q) => (kasautiIds.has(String(q._id)) ? 'kasauti' : sharedIds.has(String(q._id)) ? 'both' : q.pool || 'abhyas');
  const topics = new Map();
  for (const g of all.sort((a, b) => (a.order[0] - b.order[0]) || (a.order[1] - b.order[1]) || (a.order[2] - b.order[2]))) {
    if (!topics.has(g.topic)) topics.set(g.topic, { topic: g.topic, questions: 0, kasauti: 0, shared: 0, abhyas: 0 });
    const t = topics.get(g.topic);
    for (const q of g.items) {
      const p = poolAfter(q);
      t.questions += 1;
      if (p === 'kasauti') t.kasauti += 1; else if (p === 'both') t.shared += 1; else t.abhyas += 1;
    }
  }
  const after = { kasauti: 0, both: 0, abhyas: 0 };
  let testReady = 0;
  for (const q of qs) {
    const p = poolAfter(q);
    after[p] += 1;
    if ((p === 'kasauti' || p === 'both') && !q.usedInFullTest && !(q.reviewNotes || []).length) testReady += 1;
  }
  return {
    toKasauti: toKasauti.map((q) => q._id),
    toShared: toShared.map((q) => q._id),
    summary: {
      subject,
      target,
      active: qs.length,
      reservedBefore: already,
      newlyReserved: toKasauti.length,
      newlyShared: toShared.length,
      kasautiOnly: after.kasauti,
      shared: after.both,
      abhyasOnly: after.abhyas,
      inAbhyas: after.abhyas + after.both,
      unusedForTests: testReady,
      fullTestsPossible: Math.floor(testReady / UPSC_RULES.questionCount),
      shortBy: Math.max(0, target - already - toKasauti.length),
      topics: [...topics.values()]
    }
  };
}

// POST /api/mcq/admin/bank/kasauti-reserve { subject, questions?: 300, apply?: false }
// Sets aside `questions` of the subject's bank for Kasauti full tests (hidden from Abhyas), spread over
// every subtopic in proportion to its size; subtopics of 3 or fewer questions are shared by both.
// Without apply it only shows the plan. Running it again only tops up - it never moves questions back.
export const reserveForKasauti = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  try {
    const subject = String(req.body?.subject || '');
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    const target = Math.max(0, Math.min(5000, Math.round(Number(req.body?.questions ?? KASAUTI_RESERVE.questions))));
    if (!Number.isFinite(target)) return res.status(400).json({ error: 'questions must be a number' });
    const plan = await planReserve(subject, target);
    if (!plan.summary.active) return res.status(404).json({ error: 'This subject has no questions' });
    if (req.body?.apply === true) {
      if (plan.toKasauti.length) await McqQuestion.updateMany({ _id: { $in: plan.toKasauti }, bank: true }, { $set: { pool: 'kasauti' } });
      if (plan.toShared.length) await McqQuestion.updateMany({ _id: { $in: plan.toShared }, bank: true }, { $set: { pool: 'both' } });
    }
    res.json({ ok: true, applied: req.body?.apply === true, ...plan.summary });
  } catch (err) {
    console.error('Error reserving Kasauti questions:', err);
    res.status(500).json({ error: 'Server error reserving questions' });
  }
};

// POST /api/mcq/admin/tests/full { subject, title?, durationMinutes?, expectedCutoff? }
// Builds the next 100-question Kasauti full test from reserved questions no other full test has used,
// spread across every subtopic. Saved unpublished.
export const buildFullTestFromReserve = async (req, res) => {
  if (!(await loadAdmin(req, res))) return;
  try {
    const subject = String(req.body?.subject || '');
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    const count = UPSC_RULES.questionCount;
    const pool = await McqQuestion.find({ bank: true, subject, ...ACTIVE, ...IN_KASAUTI, usedInFullTest: { $exists: false }, 'reviewNotes.0': { $exists: false } })
      .select('_id topic subtopic').lean();
    if (pool.length < count) {
      return res.status(400).json({ error: `Only ${pool.length} unused Kasauti questions are left in ${subject}; a full test needs ${count}. Reserve more first.` });
    }
    const pickedIds = proportionalPick(subtopicGroups(pool), count);
    const picked = (await McqQuestion.find({ _id: { $in: pickedIds } }).lean()).sort(fileOrderSort);
    const fullTests = await McqTest.countDocuments({ subject, kind: 'full' });
    const durationMinutes = Number(req.body?.durationMinutes) > 0 ? Number(req.body.durationMinutes) : UPSC_RULES.durationMinutes;
    const test = await createTestFromBank({
      subject,
      title: cleanName(req.body?.title) || `${subject} — Full Test ${fullTests + 1}`,
      picked,
      kind: 'full',
      durationMinutes,
      cutoff: readCutoff(req.body?.expectedCutoff),
      description: `${picked.length} questions across every topic · ${durationMinutes} minutes · +${UPSC_RULES.marksPerQuestion} / −${Math.round(UPSC_RULES.marksPerQuestion * UPSC_RULES.negativeMarkingRatio * 100) / 100}`
    });
    await McqQuestion.updateMany({ _id: { $in: pickedIds }, bank: true }, { $set: { usedInFullTest: test._id } });
    const left = pool.length - picked.length;
    res.json({ ok: true, test: { _id: test._id, title: test.title, questionCount: test.questionCount, durationMinutes, isPublished: false }, unusedLeft: left, moreFullTests: Math.floor(left / count) });
  } catch (err) {
    console.error('Error building full test:', err);
    res.status(500).json({ error: 'Server error building the full test' });
  }
};

// GET /api/mcq/images/:id - pictures used in questions (public: <img> tags can't send a login token;
// ids are unguessable and the pictures are only maps/diagrams).
export const getImage = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).end();
    const img = await McqImage.findById(req.params.id);
    if (!img) return res.status(404).end();
    res.set('Content-Type', img.contentType);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
    res.send(img.data);
  } catch (err) {
    console.error('Error serving MCQ image:', err);
    res.status(500).end();
  }
};

// ======================= Student: Abhyas =======================

// Abhyas is bought per subject on its own (User.purchasedAbhyasSubjects); a Kasauti purchase does not unlock it.
export async function practiceAccess(req, subject) {
  const user = await User.findById(req.userId).select('email purchasedAbhyasSubjects');
  const pricing = await McqSubjectPricing.findOne({ subject }).lean();
  const isAdmin = !!user && isAdminEmail(user.email);
  const owned = isAdmin || (user?.purchasedAbhyasSubjects || []).includes(subject) || !!pricing?.abhyas?.isFree;
  return { owned, isAdmin, pricing, previewCount: owned ? null : Math.max(0, pricing?.previewCount || 0) };
}

// The question ids a student who has not bought the subject may practise: the first `n` of every subtopic
export async function previewQuestionIds(subject, n) {
  if (!n) return new Set();
  const all = await McqQuestion.find({ bank: true, subject, ...ACTIVE, ...IN_ABHYAS })
    .select('_id topic subtopic partOrder topicOrder subtopicOrder numberInFile').lean();
  all.sort((a, b) => (a.partOrder - b.partOrder) || (a.topicOrder - b.topicOrder) || (a.subtopicOrder - b.subtopicOrder) || (a.numberInFile - b.numberInFile));
  const per = new Map();
  const ids = new Set();
  for (const q of all) {
    const k = `${q.topic}\u0000${q.subtopic}`;
    const c = (per.get(k) || 0) + 1;
    per.set(k, c);
    if (c <= n) ids.add(String(q._id));
  }
  return ids;
}

// Kasauti price (top-level fields) and Abhyas price (`abhyas`), as students see them
const priceView = (p) => p ? { price: p.price, discountedPrice: p.discountedPrice || 0, useDiscount: !!p.useDiscount, isFree: !!p.isFree } : null;
const abhyasPriceView = (p) => (p?.abhyas && p.abhyas.price > 0)
  ? { price: p.abhyas.price, discountedPrice: p.abhyas.discountedPrice || 0, useDiscount: !!p.abhyas.useDiscount, isFree: !!p.abhyas.isFree, previewCount: p.previewCount || 0 }
  : null;

// A question counts as mastered once it was answered right again on revision
const MASTERED_ITEM = { $and: [{ $eq: ['$lastResult', 'correct'] }, { $gte: ['$box', MASTERED_BOX] }] };

// GET /api/mcq/practice/subjects - every Abhyas subject with the student's progress: questions practised and
// mastered (for the two-colour progress bars) and subtopics mastered.
export const getPracticeSubjects = async (req, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.userId);
    const now = new Date();
    const [rows, subRows, mine, user, pricing] = await Promise.all([
      McqQuestion.aggregate([
        { $match: { bank: true, ...ACTIVE, ...IN_ABHYAS } },
        { $group: { _id: '$subject', questions: { $sum: 1 }, topics: { $addToSet: '$topic' }, subtopics: { $addToSet: { $concat: ['$topic', '|', '$subtopic'] } }, cse: { $sum: { $cond: ['$source.cse', 1, 0] } } } },
        { $sort: { _id: 1 } }
      ]),
      McqQuestion.aggregate([
        { $match: { bank: true, ...ACTIVE, ...IN_ABHYAS } },
        { $group: { _id: { subject: '$subject', topic: '$topic', subtopic: '$subtopic' }, questions: { $sum: 1 } } }
      ]),
      McqPracticeItem.aggregate([
        { $match: { user: userId } },
        { $group: {
          _id: { subject: '$subject', topic: '$topic', subtopic: '$subtopic' },
          seen: { $sum: 1 },
          right: { $sum: { $cond: [{ $eq: ['$lastResult', 'correct'] }, 1, 0] } },
          mastered: { $sum: { $cond: [MASTERED_ITEM, 1, 0] } },
          due: { $sum: { $cond: [{ $lte: ['$nextReviewAt', now] }, 1, 0] } },
          lastAt: { $max: '$lastAnsweredAt' }
        } }
      ]),
      User.findById(req.userId).select('email purchasedAbhyasSubjects').lean(),
      McqSubjectPricing.find({}).lean()
    ]);
    const key = (x) => `${x.subject}\u0000${x.topic}\u0000${x.subtopic}`;
    const mineBy = new Map(mine.map((m) => [key(m._id), m]));
    // Per subject: sums over its subtopics, and how many subtopics are mastered
    const bySubject = new Map();
    for (const r of subRows) {
      const m = mineBy.get(key(r._id));
      const agg = bySubject.get(r._id.subject) || { seen: 0, right: 0, mastered: 0, due: 0, lastAt: null, subtopicsMastered: 0 };
      if (m) {
        agg.seen += m.seen; agg.right += m.right; agg.mastered += m.mastered; agg.due += m.due;
        if (m.lastAt && (!agg.lastAt || m.lastAt > agg.lastAt)) agg.lastAt = m.lastAt;
      }
      if (mastery(r.questions, m?.seen || 0, m?.right || 0) === 'Mastered') agg.subtopicsMastered += 1;
      bySubject.set(r._id.subject, agg);
    }
    const priceBy = new Map(pricing.map((p) => [p.subject, p]));
    const isAdmin = !!user && isAdminEmail(user.email);
    const owned = new Set(user?.purchasedAbhyasSubjects || []);
    res.json({
      product: MCQ_PRODUCTS.practice,
      subjects: rows.map((r) => {
        const m = bySubject.get(r._id) || { seen: 0, right: 0, mastered: 0, due: 0, lastAt: null, subtopicsMastered: 0 };
        const p = priceBy.get(r._id);
        return {
          subject: r._id,
          questions: r.questions,
          topics: r.topics.length,
          subtopics: r.subtopics.length,
          cseQuestions: r.cse,
          isOwned: isAdmin || owned.has(r._id) || !!p?.abhyas?.isFree,
          pricing: abhyasPriceView(p),
          progress: {
            seen: m.seen,
            mastered: m.mastered,
            accuracy: m.seen ? Math.round((m.right / m.seen) * 1000) / 10 : null,
            due: m.due,
            subtopicsMastered: m.subtopicsMastered,
            lastAt: m.lastAt
          }
        };
      })
    });
  } catch (err) {
    console.error('Error listing practice subjects:', err);
    res.status(500).json({ error: 'Server error loading practice subjects' });
  }
};

// GET /api/mcq/store - the MCQ subjects on Buy & Plans. Open to visitors (no token) so the purchase page can
// show them before sign-in; a signed-in student also sees what they own or have paid for. Abhyas and
// Kasauti are sold separately, so each subject carries both products with their own price and status.
export const getMcqStore = async (req, res) => {
  try {
    const [bankRows, testRows, pricing, user] = await Promise.all([
      McqQuestion.aggregate([
        { $match: { bank: true, ...ACTIVE, ...IN_ABHYAS } },
        { $group: { _id: '$subject', questions: { $sum: 1 }, topics: { $addToSet: '$topic' }, subtopics: { $addToSet: { $concat: ['$topic', '|', '$subtopic'] } }, cse: { $sum: { $cond: ['$source.cse', 1, 0] } } } }
      ]),
      McqTest.aggregate([
        { $match: { isPublished: true } },
        { $group: {
          _id: '$subject',
          tests: { $sum: 1 },
          full: { $sum: { $cond: [{ $eq: ['$kind', 'full'] }, 1, 0] } },
          sectional: { $sum: { $cond: [{ $eq: ['$kind', 'sectional'] }, 1, 0] } },
          free: { $sum: { $cond: ['$requiresPurchase', 0, 1] } }
        } }
      ]),
      McqSubjectPricing.find({}).lean(),
      req.userId ? User.findById(req.userId).select('email purchasedMcqSubjects purchasedAbhyasSubjects').lean() : null
    ]);
    const isAdmin = !!user && isAdminEmail(user.email);
    const ownedTests = new Set(user?.purchasedMcqSubjects || []);
    const ownedAbhyas = new Set(user?.purchasedAbhyasSubjects || []);
    const pendingRows = user
      ? await McqPurchaseRequest.find({ userId: user._id, purchaseType: 'subject', status: 'pending' }).select('subject product').lean()
      : [];
    // Requests from before Abhyas was sold on its own have no product: they are Kasauti
    const pendingAbhyas = new Set(pendingRows.filter((r) => r.product === 'practice').map((r) => r.subject));
    const pendingTests = new Set(pendingRows.filter((r) => r.product !== 'practice').map((r) => r.subject));
    const bankBy = new Map(bankRows.map((r) => [r._id, r]));
    const testsBy = new Map(testRows.map((r) => [r._id, r]));
    const priceBy = new Map(pricing.map((p) => [p.subject, p]));
    const subjects = [...new Set([...bankBy.keys(), ...testsBy.keys()])].filter(Boolean).sort().map((subject) => {
      const b = bankBy.get(subject);
      const t = testsBy.get(subject);
      const p = priceBy.get(subject);
      return {
        subject,
        abhyas: {
          questions: b?.questions || 0, topics: b?.topics.length || 0, subtopics: b?.subtopics.length || 0, cseQuestions: b?.cse || 0,
          pricing: b ? abhyasPriceView(p) : null,
          owned: isAdmin || ownedAbhyas.has(subject) || !!p?.abhyas?.isFree,
          pending: pendingAbhyas.has(subject)
        },
        kasauti: {
          tests: t?.tests || 0, full: t?.full || 0, sectional: t?.sectional || 0, free: t?.free || 0,
          pricing: t && p ? priceView(p) : null,
          owned: isAdmin || ownedTests.has(subject) || !!p?.isFree,
          pending: pendingTests.has(subject)
        }
      };
    })
      // Students only see subjects with something ready to sell; the admin sees every one, to spot a missing price
      .filter((s) => isAdmin || s.abhyas.pricing || s.kasauti.pricing);
    res.json({ subjects, signedIn: !!user, isAdmin });
  } catch (err) {
    console.error('Error loading the MCQ store:', err);
    res.status(500).json({ error: 'Server error loading MCQ subjects' });
  }
};

export const mastery = (total, seen, right) => {
  if (!seen) return 'Not started';
  const coverage = seen / total;
  const acc = right / seen;
  if (coverage >= 0.6 && acc >= 0.8) return 'Mastered';
  if (coverage >= 0.3 && acc >= 0.6) return 'Getting there';
  return 'Learning';
};

// GET /api/mcq/practice/subjects/:subject/tree - topics and subtopics with counts, how often UPSC CSE
// asked them, and this student's progress in each. The admin may ask for ?pool=kasauti (the questions
// Kasauti tests can use) or ?pool=all instead of what Abhyas shows.
export const getPracticeTree = async (req, res) => {
  try {
    const subject = String(req.params.subject);
    const userId = new mongoose.Types.ObjectId(req.userId);
    const access = await practiceAccess(req, subject);
    const poolMatch = access.isAdmin && req.query.pool === 'kasauti' ? IN_KASAUTI : access.isAdmin && req.query.pool === 'all' ? {} : IN_ABHYAS;
    const [rows, mine] = await Promise.all([
      McqQuestion.aggregate([
        { $match: { bank: true, subject, ...ACTIVE, ...poolMatch } },
        { $group: {
          _id: { topic: '$topic', subtopic: '$subtopic' },
          topicOrder: { $min: { $add: [{ $multiply: ['$partOrder', 1000] }, '$topicOrder'] } },
          subtopicOrder: { $min: '$subtopicOrder' },
          questions: { $sum: 1 },
          cse: { $sum: { $cond: ['$source.cse', 1, 0] } },
          cseRecent: { $sum: { $cond: [{ $and: ['$source.cse', { $gte: ['$source.year', new Date().getFullYear() - 6] }] }, 1, 0] } },
          lastCse: { $max: { $cond: ['$source.cse', '$source.year', null] } },
          verified: { $sum: { $cond: ['$verified', 1, 0] } },
          withImages: { $sum: { $cond: [{ $gt: [{ $size: { $ifNull: ['$images', []] } }, 0] }, 1, 0] } }
        } }
      ]),
      McqPracticeItem.aggregate([
        { $match: { user: userId, subject } },
        { $group: {
          _id: { topic: '$topic', subtopic: '$subtopic' },
          seen: { $sum: 1 },
          right: { $sum: { $cond: [{ $eq: ['$lastResult', 'correct'] }, 1, 0] } },
          wrong: { $sum: { $cond: [{ $in: ['$lastResult', ['wrong', 'skipped']] }, 1, 0] } },
          mastered: { $sum: { $cond: [MASTERED_ITEM, 1, 0] } },
          due: { $sum: { $cond: [{ $lte: ['$nextReviewAt', new Date()] }, 1, 0] } }
        } }
      ])
    ]);
    if (!rows.length) return res.status(404).json({ error: 'No questions in this subject yet' });

    // "How important": rank subtopics by how many UPSC CSE questions came from them
    const cseSorted = rows.map((r) => r.cse).filter((n) => n > 0).sort((a, b) => b - a);
    const hiCut = cseSorted[Math.floor(cseSorted.length * 0.25)] ?? Infinity;
    const midCut = cseSorted[Math.floor(cseSorted.length * 0.6)] ?? Infinity;
    const importance = (n) => (n <= 0 ? 'low' : n >= hiCut ? 'high' : n >= midCut ? 'medium' : 'low');

    const mineBy = new Map(mine.map((m) => [`${m._id.topic}\u0000${m._id.subtopic}`, m]));
    const topics = new Map();
    for (const r of rows) {
      const m = mineBy.get(`${r._id.topic}\u0000${r._id.subtopic}`);
      if (!topics.has(r._id.topic)) topics.set(r._id.topic, { topic: r._id.topic, order: r.topicOrder, subtopics: [] });
      topics.get(r._id.topic).subtopics.push({
        subtopic: r._id.subtopic,
        order: r.subtopicOrder,
        questions: r.questions,
        cse: r.cse,
        cseRecent: r.cseRecent,
        lastCse: r.lastCse,
        verified: r.verified,
        withImages: r.withImages,
        importance: importance(r.cse),
        seen: m?.seen || 0,
        right: m?.right || 0,
        wrong: m?.wrong || 0,
        mastered: m?.mastered || 0,
        due: m?.due || 0,
        accuracy: m?.seen ? Math.round((m.right / m.seen) * 1000) / 10 : null,
        mastery: mastery(r.questions, m?.seen || 0, m?.right || 0)
      });
    }
    const list = [...topics.values()].sort((a, b) => a.order - b.order).map((t) => {
      t.subtopics.sort((a, b) => a.order - b.order);
      const sum = (k) => t.subtopics.reduce((s, x) => s + (x[k] || 0), 0);
      const questions = sum('questions'), seen = sum('seen'), right = sum('right');
      return {
        topic: t.topic,
        questions, cse: sum('cse'), seen, right, wrong: sum('wrong'), due: sum('due'), mastered: sum('mastered'),
        subtopicsMastered: t.subtopics.filter((x) => x.mastery === 'Mastered').length,
        accuracy: seen ? Math.round((right / seen) * 1000) / 10 : null,
        mastery: mastery(questions, seen, right),
        subtopics: t.subtopics
      };
    });
    const topicCse = list.map((t) => t.cse).filter((n) => n > 0).sort((a, b) => b - a);
    const tHi = topicCse[Math.floor(topicCse.length * 0.25)] ?? Infinity;
    const tMid = topicCse[Math.floor(topicCse.length * 0.6)] ?? Infinity;
    for (const t of list) t.importance = t.cse <= 0 ? 'low' : t.cse >= tHi ? 'high' : t.cse >= tMid ? 'medium' : 'low';
    res.json({
      subject,
      access: { owned: access.owned, previewCount: access.previewCount, pricing: abhyasPriceView(access.pricing) },
      totals: {
        questions: list.reduce((s, t) => s + t.questions, 0),
        seen: list.reduce((s, t) => s + t.seen, 0),
        right: list.reduce((s, t) => s + t.right, 0),
        mastered: list.reduce((s, t) => s + t.mastered, 0),
        due: list.reduce((s, t) => s + t.due, 0),
        wrong: list.reduce((s, t) => s + t.wrong, 0),
        subtopics: list.reduce((s, t) => s + t.subtopics.length, 0),
        subtopicsMastered: list.reduce((s, t) => s + t.subtopicsMastered, 0)
      },
      topics: list
    });
  } catch (err) {
    console.error('Error building practice tree:', err);
    res.status(500).json({ error: 'Server error loading topics' });
  }
};

const WHICH_LABELS = {
  new: 'New questions', mistakes: 'My mistakes', due: 'Revision due', bookmarked: 'Bookmarked',
  noted: 'Questions with my notes', weak: 'Weak-areas mix', all: 'All questions'
};

// Fix my weak areas: about 40% mistakes, 30% questions due for revision, the rest new questions from the
// weakest subtopics; whatever is short is filled from the other two kinds.
async function weakMix(userId, pool, count) {
  const items = await McqPracticeItem.find({ user: userId, question: { $in: pool.map((q) => q._id) } })
    .select('question lastResult nextReviewAt topic subtopic').lean();
  const byQ = new Map(items.map((i) => [String(i.question), i]));
  const now = new Date();
  const mistakes = pool.filter((q) => ['wrong', 'skipped'].includes(byQ.get(String(q._id))?.lastResult));
  const due = pool.filter((q) => { const i = byQ.get(String(q._id)); return i?.lastResult === 'correct' && i.nextReviewAt && i.nextReviewAt <= now; });
  const subStats = new Map();
  for (const i of items) {
    const k = `${i.topic}\u0000${i.subtopic}`;
    const st = subStats.get(k) || { seen: 0, right: 0 };
    st.seen += 1;
    if (i.lastResult === 'correct') st.right += 1;
    subStats.set(k, st);
  }
  const weakSubs = new Set([...subStats.entries()]
    .filter(([, st]) => st.seen >= 3 && st.right / st.seen < 0.7)
    .sort((a, b) => a[1].right / a[1].seen - b[1].right / b[1].seen)
    .slice(0, 5).map(([k]) => k));
  const fresh = pool.filter((q) => !byQ.has(String(q._id)) && weakSubs.has(`${q.topic}\u0000${q.subtopic}`));
  const picked = [];
  const used = new Set();
  const take = (arr, n) => {
    for (const q of shuffle(arr)) {
      if (n <= 0) break;
      if (used.has(String(q._id))) continue;
      used.add(String(q._id)); picked.push(q); n -= 1;
    }
  };
  take(mistakes, Math.round(count * 0.4));
  take(due, Math.round(count * 0.3));
  take(fresh, count - picked.length);
  take([...mistakes, ...due, ...fresh], count - picked.length);
  return picked;
}

// POST /api/mcq/practice/start
// { subject, topic?, subtopic?, scopes?: [{ topic, subtopic? }], questionIds?: [], label?,
//   which: new|mistakes|due|bookmarked|noted|weak|all, count, onlyCse?, yearFrom?, yearTo?, format?,
//   order: file|random|recent, timerEnabled? }
// scopes = several topics/subtopics in one session; questionIds = a chosen set (search results, similar
// questions), kept in the order given.
export const startPractice = async (req, res) => {
  try {
    const b = req.body || {};
    const subject = String(b.subject || '');
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    const ids = Array.isArray(b.questionIds) ? b.questionIds.map(String).filter((id) => mongoose.isValidObjectId(id)).slice(0, 100) : [];
    const which = ids.length ? 'all' : WHICH_LABELS[b.which] ? b.which : 'new';
    const count = ids.length ? ids.length : Math.min(100, Math.max(5, Number(b.count) || 20));
    const access = await practiceAccess(req, subject);
    if (!access.owned && !access.previewCount) {
      return res.status(403).json({ error: `${MCQ_PRODUCTS.practice.name} for ${subject} is not unlocked yet.`, code: 'PRACTICE_LOCKED' });
    }

    const filter = { bank: true, subject, ...ACTIVE, ...IN_ABHYAS };
    const scopes = Array.isArray(b.scopes)
      ? b.scopes.filter((x) => x && x.topic).slice(0, 80).map((x) => ({ topic: String(x.topic), ...(x.subtopic ? { subtopic: String(x.subtopic) } : {}) }))
      : [];
    if (ids.length) filter._id = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
    else if (scopes.length) filter.$or = scopes;
    else {
      if (b.topic) filter.topic = String(b.topic);
      if (b.subtopic) filter.subtopic = String(b.subtopic);
    }
    if (b.onlyCse) filter['source.cse'] = true;
    const yf = Number(b.yearFrom), yt = Number(b.yearTo);
    if (yf || yt) filter['source.year'] = { ...(yf ? { $gte: yf } : {}), ...(yt ? { $lte: yt } : {}) };
    if (b.format && FORMAT_LABELS[b.format]) filter.format = b.format;

    let pool = await McqQuestion.find(filter).select('_id topic subtopic partOrder topicOrder subtopicOrder numberInFile source.year').lean();
    if (!access.owned) {
      // Free sample: only the first N questions of every subtopic, whatever the filters
      const allowed = await previewQuestionIds(subject, access.previewCount);
      pool = pool.filter((q) => allowed.has(String(q._id)));
    }
    const poolIds = pool.map((q) => q._id);

    let chosen = pool;
    if (which === 'weak') {
      chosen = await weakMix(req.userId, pool, count);
    } else if (which === 'bookmarked' || which === 'noted') {
      const Model = which === 'bookmarked' ? McqFlag : McqNote;
      const marks = await Model.find({ user: req.userId, question: { $in: poolIds } }).select('question').lean();
      const set = new Set(marks.map((f) => String(f.question)));
      chosen = pool.filter((q) => set.has(String(q._id)));
    } else if (which !== 'all') {
      const itemFilter = { user: req.userId, question: { $in: poolIds } };
      if (which === 'mistakes') itemFilter.lastResult = { $in: ['wrong', 'skipped'] };
      if (which === 'due') itemFilter.nextReviewAt = { $lte: new Date() };
      const items = await McqPracticeItem.find(itemFilter).select('question nextReviewAt').lean();
      const set = new Set(items.map((i) => String(i.question)));
      chosen = which === 'new' ? pool.filter((q) => !set.has(String(q._id))) : pool.filter((q) => set.has(String(q._id)));
    }
    if (!chosen.length) {
      const msg = {
        new: 'You have already seen every question here. Try "My mistakes" or "Revision due", or practise all of them again.',
        mistakes: 'No mistakes to fix here - well done.',
        due: 'Nothing is due for revision here yet.',
        bookmarked: 'You have not bookmarked any question here yet.',
        noted: 'You have not written a note on any question here yet.',
        weak: 'Nothing to fix yet. Your weak areas show up once you have practised a few subtopics.',
        all: ids.length && !access.owned ? 'These questions are not in the free sample. Unlock the subject to practise them.' : 'No questions match these filters.'
      }[which];
      return res.status(400).json({ error: msg, code: 'EMPTY' });
    }

    const order = ids.length ? 'given' : which === 'weak' ? 'random' : b.order === 'random' ? 'random' : b.order === 'recent' ? 'recent' : 'file';
    const fileOrder = (a, c) => (a.partOrder - c.partOrder) || (a.topicOrder - c.topicOrder) || (a.subtopicOrder - c.subtopicOrder) || (a.numberInFile - c.numberInFile);
    if (order === 'given') { const at = new Map(ids.map((id, i) => [id, i])); chosen = [...chosen].sort((a, c) => at.get(String(a._id)) - at.get(String(c._id))); }
    else if (order === 'random') chosen = shuffle(chosen);
    else if (order === 'recent') chosen = [...chosen].sort((a, c) => ((c.source?.year || 0) - (a.source?.year || 0)) || fileOrder(a, c));
    else chosen = [...chosen].sort(fileOrder);
    const pickIds = chosen.slice(0, count).map((q) => q._id);
    const questions = await McqQuestion.find({ _id: { $in: pickIds } });
    const rank = new Map(pickIds.map((id, i) => [String(id), i]));
    questions.sort((a, c) => rank.get(String(a._id)) - rank.get(String(c._id)));

    const customLabel = typeof b.label === 'string' ? b.label.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const where = scopes.length > 1 ? `${scopes.length} topics` : scopes[0]?.subtopic || scopes[0]?.topic || b.subtopic || b.topic || subject;
    const label = customLabel || (which === 'weak' ? `${WHICH_LABELS.weak} · ${subject}` : `${where} · ${WHICH_LABELS[which]}`);
    const startedAt = new Date();
    const durationMinutes = Math.max(5, Math.ceil(questions.length * (UPSC_RULES.durationMinutes / UPSC_RULES.questionCount)));
    const attempt = await McqAttempt.create({
      user: req.userId,
      subject,
      mode: 'practice',
      source: 'bank',
      scope: { topic: scopes.length ? '' : b.topic || '', subtopic: scopes.length ? '' : b.subtopic || '', which, label },
      timerEnabled: b.timerEnabled !== false,
      startedAt,
      durationMinutes,
      responses: buildResponses(questions),
      lastActiveQuestionOrder: 1
    });
    res.json(await attemptPayload(attempt, {
      testTitle: label,
      ...(access.owned ? {} : { preview: true, previewCount: access.previewCount }),
      available: chosen.length
    }));
  } catch (err) {
    console.error('Error starting practice:', err);
    res.status(500).json({ error: 'Server error starting practice' });
  }
};

// GET /api/mcq/practice/summary?subject= - the Abhyas dashboard: streak, what is due, weak and strong
// subtopics, recent sessions and what to do next.
export const getPracticeSummary = async (req, res) => {
  try {
    const userId = new mongoose.Types.ObjectId(req.userId);
    const subject = req.query.subject ? String(req.query.subject) : null;
    const match = { user: userId, ...(subject ? { subject } : {}) };
    const now = new Date();
    const [streak, totals, perSub, bookmarked, recent, open, me, notes] = await Promise.all([
      streakFor(userId),
      McqPracticeItem.aggregate([
        { $match: match },
        { $group: {
          _id: null,
          seen: { $sum: 1 },
          right: { $sum: { $cond: [{ $eq: ['$lastResult', 'correct'] }, 1, 0] } },
          firstRight: { $sum: { $cond: [{ $eq: ['$firstResult', 'correct'] }, 1, 0] } },
          mistakes: { $sum: { $cond: [{ $in: ['$lastResult', ['wrong', 'skipped']] }, 1, 0] } },
          due: { $sum: { $cond: [{ $lte: ['$nextReviewAt', now] }, 1, 0] } },
          fixed: { $sum: { $cond: [{ $and: [{ $ne: ['$firstResult', 'correct'] }, { $eq: ['$lastResult', 'correct'] }] }, 1, 0] } },
          mastered: { $sum: { $cond: [MASTERED_ITEM, 1, 0] } },
          time: { $sum: '$totalTimeSeconds' },
          answers: { $sum: '$seen' }
        } }
      ]),
      McqPracticeItem.aggregate([
        { $match: match },
        { $group: {
          _id: { subject: '$subject', topic: '$topic', subtopic: '$subtopic' },
          seen: { $sum: 1 },
          right: { $sum: { $cond: [{ $eq: ['$lastResult', 'correct'] }, 1, 0] } },
          wrong: { $sum: { $cond: [{ $in: ['$lastResult', ['wrong', 'skipped']] }, 1, 0] } },
          due: { $sum: { $cond: [{ $lte: ['$nextReviewAt', now] }, 1, 0] } },
          lastAt: { $max: '$lastAnsweredAt' }
        } }
      ]),
      McqFlag.countDocuments({ user: userId, ...(subject ? { subject } : {}) }),
      McqAttempt.find({ user: userId, source: { $in: ['bank', 'mastery'] }, status: { $in: FINISHED }, ...(subject ? { subject } : {}) })
        .sort({ submittedAt: -1 }).limit(8).select('subject scope source totalCorrect totalWrong totalUnattempted accuracyPercent submittedAt totalMarksObtained totalMaxMarks').lean(),
      McqAttempt.find({ user: userId, source: { $in: ['bank', 'mastery'] }, status: 'in-progress', ...(subject ? { subject } : {}) })
        .sort({ updatedAt: -1 }).limit(3).select('subject scope source responses.selectedOption serverDeadline mode updatedAt').lean(),
      User.findById(req.userId).select('mcqDailyGoal').lean(),
      McqNote.countDocuments({ user: userId, ...(subject ? { subject } : {}) })
    ]);
    const t = totals[0] || { seen: 0, right: 0, firstRight: 0, mistakes: 0, due: 0, fixed: 0, mastered: 0, time: 0, answers: 0 };
    const subs = perSub.map((s) => ({
      subject: s._id.subject, topic: s._id.topic, subtopic: s._id.subtopic,
      seen: s.seen, accuracy: Math.round((s.right / s.seen) * 1000) / 10, due: s.due, wrong: s.wrong, lastAt: s.lastAt
    }));
    // The subject with the most to fix (mistakes + revision due): where "Fix my weak areas" starts
    const fixBy = new Map();
    for (const s of subs) fixBy.set(s.subject, (fixBy.get(s.subject) || 0) + s.wrong + s.due);
    const [fixSubject, toFix] = [...fixBy.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const weak = subs.filter((s) => s.seen >= 5 && s.accuracy < 60).sort((a, b) => a.accuracy - b.accuracy).slice(0, 5);
    const strong = subs.filter((s) => s.seen >= 5 && s.accuracy >= 80).sort((a, b) => b.accuracy - a.accuracy).slice(0, 5);
    const last = [...subs].sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt))[0] || null;

    const next = [];
    if (open[0]) next.push({ kind: 'resume', attemptId: open[0]._id, label: open[0].scope?.label || 'Unfinished session', subject: open[0].subject });
    if (toFix >= 3) next.push({ kind: 'weakmix', subject: fixSubject, count: toFix, label: 'Fix my weak areas' });
    if (t.due > 0) next.push({ kind: 'due', count: t.due, label: `Revise ${t.due} question${t.due === 1 ? '' : 's'} due today`, subject });
    if (weak[0]) next.push({ kind: 'weak', subject: weak[0].subject, topic: weak[0].topic, subtopic: weak[0].subtopic, label: `Strengthen ${weak[0].subtopic} (${weak[0].accuracy}%)` });
    if (last) next.push({ kind: 'continue', subject: last.subject, topic: last.topic, subtopic: last.subtopic, label: `Continue ${last.subtopic}` });

    const goal = me?.mcqDailyGoal || 0;
    res.json({
      streak,
      goal: { target: goal, today: streak.today, met: goal > 0 && streak.today >= goal },
      weakMix: fixSubject && toFix >= 3 ? { subject: fixSubject, count: toFix } : null,
      totals: {
        questionsSeen: t.seen,
        mastered: t.mastered,
        notes,
        answers: t.answers,
        accuracy: t.seen ? Math.round((t.right / t.seen) * 1000) / 10 : null,
        firstTryAccuracy: t.seen ? Math.round((t.firstRight / t.seen) * 1000) / 10 : null,
        mistakesOpen: t.mistakes,
        mistakesFixed: t.fixed,
        due: t.due,
        bookmarked,
        minutes: Math.round(t.time / 60)
      },
      weak,
      strong,
      recent: recent.map((a) => ({ attemptId: a._id, subject: a.subject, label: a.scope?.label || 'Session', mastery: a.source === 'mastery', correct: a.totalCorrect, wrong: a.totalWrong, skipped: a.totalUnattempted, accuracy: a.accuracyPercent, score: a.totalMarksObtained, maxScore: a.totalMaxMarks, submittedAt: a.submittedAt })),
      open: open.map((a) => ({ attemptId: a._id, subject: a.subject, label: a.scope?.label || 'Session', mastery: a.source === 'mastery', answered: (a.responses || []).filter((r) => r.selectedOption).length, total: (a.responses || []).length, serverDeadline: a.serverDeadline })),
      next: next.slice(0, 3)
    });
  } catch (err) {
    console.error('Error building practice summary:', err);
    res.status(500).json({ error: 'Server error loading your practice summary' });
  }
};
