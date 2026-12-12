// testNotesController.js — Test Notes: each Prelims test's notes, read chapter by chapter.
// Separate from the Master File. See models/TestNote.js and utils/testNotes.js.
//
// Student (published tests only; admins also see drafts)
//   GET    /api/test-notes?subject=                 subjects, tests, chapters with topic counts
//   GET    /api/test-notes/chapters/:key?subject=&set=   topics of one chapter (key 'other' = outside the subject)
//   GET    /api/test-notes/search?subject=&q=        topic search
//   GET    /api/test-notes/topics/:id/pyqs           that topic's PYQs (no answers)
//   POST   /api/test-notes/pyqs/:id/check            { key } → correct answer + explanation
//
// Admin (/api/test-notes/admin/…)
//   GET    /sets                                     every test + counts + job progress + syllabi
//   POST   /sets                                     multipart: subject, title, file (.docx) — parse, then AI job
//   PATCH  /sets/:id                                 { title, isPublished, order }
//   DELETE /sets/:id                                 the test and its topics
//   POST   /sets/:id/run                             { steps: all|place|pyqs, redo }
//   POST   /sets/:id/stop
//   GET    /sets/:id/topics                          its topics with chapter + PYQ snippets
//   PATCH  /topics/:id                               { chapter, hidden, title, pyqs } — marks the admin's choice

import mongoose from 'mongoose';
import QuizQuestion from '../models/QuizQuestion.js';
import SubjectSyllabus from '../models/SubjectSyllabus.js';
import { TestNoteSet, TestNoteTopic, OTHER } from '../models/TestNote.js';
import { requireAdmin, isAdminRequest } from './progressController.js';
import { parseTestNotesDocx, startNotesJob, stopNotesJob, getNotesJob, chaptersFor } from '../utils/testNotes.js';
import { assertAiConfigured } from '../utils/aiProvider.js';

const OTHER_TITLE = 'Current Affairs & Other';
const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v);
const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const escapeRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const fail = (res, err, label) => {
  if (err?.status) return res.status(err.status).json({ error: err.message });
  console.error(`test notes ${label}:`, err);
  return res.status(500).json({ error: label });
};

const visibleSets = async (userId, subject) => {
  const admin = await isAdminRequest({ userId });
  const sets = await TestNoteSet.find({ ...(admin ? {} : { isPublished: true }), ...(subject ? { subject } : {}) })
    .sort({ order: 1, createdAt: 1 }).lean();
  return { admin, sets };
};

const shapeSet = (s) => ({ _id: s._id, subject: s.subject, title: s.title, isPublished: s.isPublished, order: s.order });

const shapeTopic = (t, setTitle) => ({
  _id: t._id,
  set: t.set,
  setTitle,
  number: t.number,
  title: t.title,
  blocks: t.blocks,
  chapter: t.chapter,
  pyqCount: t.pyqs?.length || 0,
});

const shapePyq = (q) => ({
  _id: q._id,
  questionText: q.questionText,
  statements: q.statements,
  matchLists: q.matchLists,
  options: q.options,
  questionType: q.questionType,
  examSource: q.examSource,
});

// ---------------------------------------------------------------- student

// GET /?subject=
export const overview = async (req, res) => {
  try {
    const { admin, sets: all } = await visibleSets(req.userId);
    const subjects = [...new Set(all.map((s) => s.subject))].sort();
    const subject = subjects.includes(req.query.subject) ? req.query.subject : subjects[0] || '';
    const sets = all.filter((s) => s.subject === subject);
    const chapters = subject ? await chaptersFor(subject) : [];
    const rows = sets.length ? await TestNoteTopic.aggregate([
      { $match: { set: { $in: sets.map((s) => s._id) }, hidden: false } },
      { $group: { _id: { chapter: '$chapter', set: '$set' }, n: { $sum: 1 }, pyqs: { $sum: { $size: '$pyqs' } } } },
    ]) : [];
    const countOf = (key) => {
      const mine = rows.filter((r) => r._id.chapter === key);
      return {
        topics: mine.reduce((n, r) => n + r.n, 0),
        pyqs: mine.reduce((n, r) => n + r.pyqs, 0),
        sets: mine.map((r) => String(r._id.set)),
      };
    };
    res.json({
      admin,
      subjects,
      subject,
      sets: sets.map(shapeSet),
      chapters: [
        ...chapters.map((c) => ({ key: c.key, number: c.number, title: c.title, ...countOf(c.key) })),
        { key: OTHER, number: null, title: OTHER_TITLE, ...countOf(OTHER) },
        ...(admin ? [{ key: '', number: null, title: 'Not yet placed', ...countOf('') }] : []),
      ],
    });
  } catch (err) {
    fail(res, err, 'Failed to load test notes');
  }
};

// GET /chapters/:key?subject=&set=
export const chapterTopics = async (req, res) => {
  try {
    const subject = clip(req.query.subject, 120);
    const { admin, sets: all } = await visibleSets(req.userId, subject);
    const key = req.params.key === '_unplaced' ? '' : req.params.key;
    if (key === '' && !admin) return res.status(404).json({ error: 'Chapter not found' });
    const sets = isId(req.query.set) ? all.filter((s) => String(s._id) === req.query.set) : all;
    const order = new Map(sets.map((s, i) => [String(s._id), i]));
    const titleOf = new Map(sets.map((s) => [String(s._id), s.title]));
    const topics = await TestNoteTopic.find({ set: { $in: sets.map((s) => s._id) }, chapter: key, hidden: false }).lean();
    topics.sort((a, b) => order.get(String(a.set)) - order.get(String(b.set)) || a.number - b.number);
    const chapters = await chaptersFor(subject);
    const chapter = chapters.find((c) => c.key === key);
    res.json({
      chapter: chapter ? { key, number: chapter.number, title: chapter.title, subtopics: chapter.subtopics }
        : { key, number: null, title: key === OTHER ? OTHER_TITLE : 'Not yet placed', subtopics: [] },
      topics: topics.map((t) => shapeTopic(t, titleOf.get(String(t.set)))),
    });
  } catch (err) {
    fail(res, err, 'Failed to load chapter');
  }
};

// GET /search?subject=&q=
export const search = async (req, res) => {
  try {
    const q = clip(req.query.q, 100);
    if (q.length < 2) return res.json({ results: [] });
    const { sets } = await visibleSets(req.userId, clip(req.query.subject, 120));
    const titleOf = new Map(sets.map((s) => [String(s._id), s.title]));
    const rx = new RegExp(escapeRegex(q), 'i');
    const rows = await TestNoteTopic.find({ set: { $in: sets.map((s) => s._id) }, hidden: false, $or: [{ title: rx }, { 'blocks.text': rx }] })
      .limit(60).lean();
    res.json({
      results: rows
        .map((t) => {
          const hit = t.blocks.find((b) => rx.test(b.text));
          return { ...shapeTopic(t, titleOf.get(String(t.set))), snippet: hit?.text.slice(0, 160) || '', inTitle: rx.test(t.title) };
        })
        .sort((a, b) => Number(b.inTitle) - Number(a.inTitle)),
    });
  } catch (err) {
    fail(res, err, 'Search failed');
  }
};

const loadVisibleTopic = async (userId, id) => {
  if (!isId(id)) return null;
  const t = await TestNoteTopic.findById(id).lean();
  if (!t || t.hidden) return null;
  const { sets } = await visibleSets(userId);
  return sets.some((s) => String(s._id) === String(t.set)) ? t : null;
};

// GET /topics/:id/pyqs
export const topicPyqs = async (req, res) => {
  try {
    const t = await loadVisibleTopic(req.userId, req.params.id);
    if (!t) return res.status(404).json({ error: 'Topic not found' });
    const qs = await QuizQuestion.find({ _id: { $in: t.pyqs } }).lean();
    const year = (q) => Number(String(q.examSource).match(/\d{4}/)?.[0]) || 0;
    qs.sort((a, b) => year(b) - year(a) || a.seq - b.seq);
    res.json({ pyqs: qs.map(shapePyq) });
  } catch (err) {
    fail(res, err, 'Failed to load PYQs');
  }
};

// POST /pyqs/:id/check { key }
export const checkPyq = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Question not found' });
    const { sets } = await visibleSets(req.userId);
    const linked = await TestNoteTopic.exists({ set: { $in: sets.map((s) => s._id) }, hidden: false, pyqs: req.params.id });
    if (!linked) return res.status(404).json({ error: 'Question not found' });
    const q = await QuizQuestion.findById(req.params.id).select('correctKey whyCorrect').lean();
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const key = String(req.body?.key || '').toUpperCase();
    res.json({ correct: key === q.correctKey, correctKey: q.correctKey, whyCorrect: q.whyCorrect || '' });
  } catch (err) {
    fail(res, err, 'Failed to check answer');
  }
};

// ---------------------------------------------------------------- admin

// GET /admin/sets
export const adminSets = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    const sets = await TestNoteSet.find({}).sort({ subject: 1, order: 1, createdAt: 1 }).lean();
    const rows = await TestNoteTopic.aggregate([
      { $group: {
        _id: '$set',
        topics: { $sum: 1 },
        unplaced: { $sum: { $cond: [{ $eq: ['$chapter', ''] }, 1, 0] } },
        other: { $sum: { $cond: [{ $eq: ['$chapter', OTHER] }, 1, 0] } },
        pyqs: { $sum: { $size: '$pyqs' } },
        withPyqs: { $sum: { $cond: [{ $gt: [{ $size: '$pyqs' }, 0] }, 1, 0] } },
      } },
    ]);
    const syllabi = await SubjectSyllabus.find({}).select('subject chapters.key chapters.number chapters.title').sort({ subject: 1 }).lean();
    res.json({
      aiReady: (() => { try { assertAiConfigured(); return true; } catch { return false; } })(),
      syllabi: syllabi.map((s) => ({ subject: s.subject, chapters: s.chapters.map((c) => ({ key: c.key, number: c.number, title: c.title })) })),
      sets: sets.map((s) => {
        const r = rows.find((x) => String(x._id) === String(s._id)) || {};
        return {
          ...shapeSet(s),
          fileName: s.fileName,
          createdAt: s.createdAt,
          topics: r.topics || 0,
          unplaced: r.unplaced || 0,
          other: r.other || 0,
          pyqs: r.pyqs || 0,
          withPyqs: r.withPyqs || 0,
          job: getNotesJob(s._id),
        };
      }),
    });
  } catch (err) {
    fail(res, err, 'Failed to load tests');
  }
};

// POST /admin/sets  multipart: subject, title, file
export const adminUpload = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  const subject = clip(req.body.subject, 120);
  const title = clip(req.body.title, 120);
  if (!subject) return res.status(400).json({ error: 'Pick a subject' });
  if (!title) return res.status(400).json({ error: 'Give the test a name, e.g. "Test 07"' });
  if (!req.file) return res.status(400).json({ error: 'A Word (.docx) file is required' });
  try {
    let topics;
    try {
      topics = parseTestNotesDocx(req.file.buffer);
    } catch (e) {
      return res.status(400).json({ error: `Could not read the Word file: ${e.message}` });
    }
    if (!topics.length) {
      return res.status(400).json({ error: 'No topics found. Each topic should start on its own line as "1. Title", "2. Title"…' });
    }
    const last = await TestNoteSet.findOne({ subject }).sort({ order: -1 }).select('order').lean();
    const set = await TestNoteSet.create({ subject, title, fileName: req.file.originalname, order: (last?.order || 0) + 1 });
    await TestNoteTopic.insertMany(topics.map((t) => ({ ...t, set: set._id, subject })));

    let job = null;
    let jobError = '';
    try {
      job = await startNotesJob(set._id, { steps: 'all' });
    } catch (e) {
      jobError = e.message;
    }
    res.status(201).json({ set: shapeSet(set), topics: topics.length, job, jobError });
  } catch (err) {
    fail(res, err, 'Failed to upload notes');
  }
};

// PATCH /admin/sets/:id
export const adminUpdateSet = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Test not found' });
    const set = {};
    if (typeof req.body.title === 'string' && clip(req.body.title, 120)) set.title = clip(req.body.title, 120);
    if (typeof req.body.isPublished === 'boolean') set.isPublished = req.body.isPublished;
    if (Number.isFinite(req.body.order)) set.order = req.body.order;
    const s = await TestNoteSet.findByIdAndUpdate(req.params.id, { $set: set }, { new: true }).lean();
    if (!s) return res.status(404).json({ error: 'Test not found' });
    res.json({ set: shapeSet(s) });
  } catch (err) {
    fail(res, err, 'Failed to update test');
  }
};

// DELETE /admin/sets/:id
export const adminDeleteSet = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Test not found' });
    stopNotesJob(req.params.id);
    const s = await TestNoteSet.findByIdAndDelete(req.params.id);
    if (!s) return res.status(404).json({ error: 'Test not found' });
    const { deletedCount } = await TestNoteTopic.deleteMany({ set: s._id });
    res.json({ deleted: true, topics: deletedCount });
  } catch (err) {
    fail(res, err, 'Failed to delete test');
  }
};

// POST /admin/sets/:id/run { steps, redo }
export const adminRun = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Test not found' });
    const steps = ['all', 'place', 'pyqs'].includes(req.body?.steps) ? req.body.steps : 'all';
    res.json({ job: await startNotesJob(req.params.id, { steps, redo: !!req.body?.redo }) });
  } catch (err) {
    fail(res, err, 'Failed to start');
  }
};

// POST /admin/sets/:id/stop
export const adminStop = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  stopNotesJob(req.params.id);
  res.json({ job: getNotesJob(req.params.id) });
};

// GET /admin/sets/:id/topics
export const adminTopics = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Test not found' });
    const topics = await TestNoteTopic.find({ set: req.params.id }).sort({ number: 1 }).lean();
    const qs = await QuizQuestion.find({ _id: { $in: topics.flatMap((t) => t.pyqs) } }).select('questionText examSource').lean();
    const byId = new Map(qs.map((q) => [String(q._id), { _id: q._id, examSource: q.examSource, text: q.questionText.slice(0, 180) }]));
    res.json({
      job: getNotesJob(req.params.id),
      topics: topics.map((t) => ({
        _id: t._id,
        number: t.number,
        title: t.title,
        blocks: t.blocks.length,
        hidden: t.hidden,
        chapter: t.chapter,
        placedBy: t.placedBy,
        confidence: t.confidence,
        pyqBy: t.pyqBy,
        pyqsDone: !!t.pyqsAt || t.pyqBy === 'admin',
        pyqs: t.pyqs.map((id) => byId.get(String(id))).filter(Boolean),
      })),
    });
  } catch (err) {
    fail(res, err, 'Failed to load topics');
  }
};

// PATCH /admin/topics/:id { chapter, hidden, title, pyqs }
export const adminUpdateTopic = async (req, res) => {
  if (!(await requireAdmin(req, res))) return;
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Topic not found' });
    const t = await TestNoteTopic.findById(req.params.id).select('subject').lean();
    if (!t) return res.status(404).json({ error: 'Topic not found' });
    const set = {};
    if (typeof req.body.chapter === 'string') {
      const keys = (await chaptersFor(t.subject)).map((c) => c.key);
      if (![...keys, OTHER, ''].includes(req.body.chapter)) return res.status(400).json({ error: 'Unknown chapter' });
      Object.assign(set, { chapter: req.body.chapter, placedBy: req.body.chapter ? 'admin' : null, confidence: null });
    }
    if (typeof req.body.hidden === 'boolean') set.hidden = req.body.hidden;
    if (typeof req.body.title === 'string' && clip(req.body.title, 200)) set.title = clip(req.body.title, 200);
    if (Array.isArray(req.body.pyqs)) {
      const ids = req.body.pyqs.filter(isId);
      const found = await QuizQuestion.find({ _id: { $in: ids }, subject: t.subject }).select('_id').lean();
      Object.assign(set, { pyqs: found.map((q) => q._id), pyqBy: 'admin', pyqsAt: new Date() });
    }
    await TestNoteTopic.updateOne({ _id: t._id }, { $set: set });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, 'Failed to update topic');
  }
};
