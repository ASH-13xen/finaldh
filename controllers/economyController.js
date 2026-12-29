// economyController.js — the Economy Master File module, and since the Master File hub every
// other subject's Master File too (utils/masterSubjects.js). The same routes are mounted at
// /api/economy (subject economy) and /api/master/:subject; the router puts the subject on
// req.subject. Themes carry the subject; topics and progress are scoped through their theme keys.
// The PYQ bank / placement / trends endpoints exist for Economy only.
//
// Student
//   GET    /api/economy/themes                 theme cards + my progress + "continue" pointer
//   GET    /api/economy/themes/:key            one theme: topics (styled blocks) + my progress
//   GET    /api/economy/themes/:key/pyqs       linked Question Bank topics + PDF-tagged PYQ topics
//   GET    /api/economy/search?q=              topic search across published themes
//   GET    /api/economy/revision               topics due for revision today
//   GET    /api/economy/topics/:id             one topic (used to reopen it from My Notes)
//   GET    /api/economy/topics/:id/pyqs        Question Bank PYQs placed under this topic (no answers)
//   POST   /api/economy/pyqs/:id/check         { key } → correct answer + explanation
//   PUT    /api/economy/progress/:topicId      { status: read|revised|mastered|null }
//   GET    /api/economy/source-page/:page      that one page of the source PDF (1-page PDF)
//   GET    /api/economy/images/:key            a diagram of a topic (PNG; <img> sends ?token=)
//
// Admin (/api/economy/admin/…)
//   GET    /status                             counts + source PDF info
//   GET    /topics?theme=&source=&q=&hidden=   topic list for editing
//   PATCH  /topics/:id                         edit title/theme/body/facts/research/hidden
//   POST   /topics/:id/ai-extras               AI-draft facts + research (saved as draft)
//   PATCH  /themes/:key                        title/description/publish/order/PYQ link
//   POST   /themes/:key/ai-extras { redraft }  background job: AI-draft every topic with no extras
//   POST   /themes/:key/ai-extras/stop         stop that job after the topics in flight
//   GET    /ai-extras-jobs                     progress of those jobs, by theme
//   POST   /themes/:key/publish-extras         publish every draft in the theme
//   POST   /import?mode=&dryRun=&overwriteEdited=   parsed JSON (file or body)
//   POST   /source-pdf                         upload the source PDF (for "view original page")
//   GET    /pyqs?status=&section=&q=           Economy PYQs with their topic placements, for review
//   PATCH  /pyqs/:id                           { topicIds } — place a PYQ by hand (AI never overrides it)
//   POST   /pyq-tagging { retag, limit }       background job: AI places untagged PYQs under topics
//   POST   /pyq-tagging/stop                   stop that job after the batch in flight
//   GET    /pyq-tagging                        progress of that job + placement counts

import fs from 'fs/promises';
import mongoose from 'mongoose';
import { PDFDocument } from 'pdf-lib';
import { PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { r2Client } from '../config/r2.js';
import EconomyTopic from '../models/EconomyTopic.js';
import EconomyTheme from '../models/EconomyTheme.js';
import EconomyProgress, { STATUSES } from '../models/EconomyProgress.js';
import SiteFile from '../models/SiteFile.js';
import QuizQuestion from '../models/QuizQuestion.js';
import User from '../models/User.js';
import { ECONOMY_THEMES } from '../utils/economyThemes.js';
import { MASTER_SUBJECTS, getSubject, themeSubjectFilter } from '../utils/masterSubjects.js';
import { importParsed, seedThemes, IMAGE_KEY_RE, imageStorageKey } from '../utils/economyImport.js';
import { assertAiConfigured, getActiveModelLabel } from '../utils/aiProvider.js';
import { draftTopicExtras, startThemeExtrasJob, stopThemeExtrasJob, getExtrasJobs } from '../utils/economyExtras.js';
import { ECONOMY_PYQ_SUBJECT, startPyqTagJob, stopPyqTagJob, getPyqTagJob } from '../utils/economyPyqTagging.js';

const subjectOf = (req) => getSubject(req.subject || 'economy');
const themeKeysOf = (req) => subjectOf(req).themes.map((t) => t.key);
const REVIEW_STEPS_DAYS = [1, 3, 7, 21];
const DAY = 24 * 60 * 60 * 1000;

const isId = (v) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v);
const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const escapeRegex = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isAdminUser = async (userId) => {
  const user = await User.findById(userId).select('email').lean();
  const admins = [process.env.ADMIN_EMAIL, process.env.ADMIN_EMAIL1, process.env.ADMIN_EMAIL2]
    .filter(Boolean)
    .map((e) => e.toLowerCase());
  return !!user && admins.includes((user.email || '').toLowerCase());
};

const sendError = (res, err, label) => {
  if (err?.status) return res.status(err.status).json({ error: err.message });
  console.error(`economy ${label}:`, err);
  return res.status(500).json({ error: label });
};

// Students see published themes; admins see everything (so they can preview before publishing).
const visibleThemeKeys = async (userId, subject = 'economy') => {
  const admin = await isAdminUser(userId);
  const themes = await EconomyTheme.find({ ...themeSubjectFilter(subject), ...(admin ? {} : { isPublished: true }) }).sort({ order: 1 }).lean();
  return { admin, themes };
};

// What a student is sent for one topic. Facts / research only once an admin publishes them.
const shapeTopic = (t, { admin = false } = {}) => {
  const showExtras = t.extrasStatus === 'published' || admin;
  return {
    _id: t._id,
    themeKey: t.themeKey,
    source: t.source,
    sourceTheme: t.sourceTheme,
    number: t.number,
    title: t.title,
    pages: t.pages,
    blocks: t.blocks,
    images: t.images || [],
    pyqTags: t.pyqTags,
    testRef: t.testRef || null,
    answer: t.answer || null,
    facts: showExtras ? t.facts : [],
    research: showExtras ? t.research : '',
    extrasStatus: admin ? t.extrasStatus : undefined,
    pyqCount: t.pyqCount || 0,
  };
};

// How many Economy PYQs are placed under each of these topics: { topicId: n }.
const pyqCountsFor = async (topicIds) => {
  const rows = await QuizQuestion.aggregate([
    { $match: { subject: ECONOMY_PYQ_SUBJECT, econTopics: { $in: topicIds } } },
    { $unwind: '$econTopics' },
    { $match: { econTopics: { $in: topicIds } } },
    { $group: { _id: '$econTopics', n: { $sum: 1 } } },
  ]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
};

// A PYQ as the student sees it before answering — same secrecy rule as quizController.
const shapePyq = (q) => ({
  _id: q._id,
  questionText: q.questionText,
  statements: q.statements,
  matchLists: q.matchLists,
  options: q.options,
  questionType: q.questionType,
  examSource: q.examSource,
});

const shapeProgress = (p) => ({
  status: p.status,
  reviews: p.reviews,
  lastReviewedAt: p.lastReviewedAt,
  nextReviewAt: p.nextReviewAt,
});

// ---------------------------------------------------------------- student

// GET /themes
export const listThemes = async (req, res) => {
  try {
    const { admin, themes } = await visibleThemeKeys(req.userId, req.subject);
    const keys = themes.map((t) => t.key);
    const userId = new mongoose.Types.ObjectId(req.userId);
    const now = new Date();
    const [counts, pyqCounts, mine, due, last] = await Promise.all([
      EconomyTopic.aggregate([
        { $match: { themeKey: { $in: keys }, hidden: false } },
        { $group: { _id: { theme: '$themeKey', source: '$source' }, n: { $sum: 1 } } },
      ]),
      EconomyTopic.aggregate([
        { $match: { themeKey: { $in: keys }, hidden: false, 'pyqTags.0': { $exists: true } } },
        { $group: { _id: '$themeKey', n: { $sum: 1 } } },
      ]),
      EconomyProgress.aggregate([
        { $match: { user: userId, themeKey: { $in: keys } } },
        { $group: { _id: { theme: '$themeKey', status: '$status' }, n: { $sum: 1 } } },
      ]),
      EconomyProgress.aggregate([
        { $match: { user: userId, themeKey: { $in: keys }, status: { $ne: 'mastered' }, nextReviewAt: { $lte: now } } },
        { $group: { _id: '$themeKey', n: { $sum: 1 } } },
      ]),
      EconomyProgress.findOne({ user: req.userId, themeKey: { $in: keys } }).sort({ updatedAt: -1 }).lean(),
    ]);

    let resume = null;
    if (last) {
      const t = await EconomyTopic.findById(last.topic).select('themeKey title number').lean();
      if (t) resume = { topicId: t._id, themeKey: t.themeKey, title: t.title, number: t.number, at: last.updatedAt };
    }

    res.json({
      admin,
      resume,
      themes: themes.map((th) => {
        const bySource = Object.fromEntries(counts.filter((c) => c._id.theme === th.key).map((c) => [c._id.source, c.n]));
        const progress = Object.fromEntries(mine.filter((c) => c._id.theme === th.key).map((c) => [c._id.status, c.n]));
        return {
          key: th.key,
          title: th.title,
          description: th.description,
          order: th.order,
          isPublished: th.isPublished,
          topicCount: Object.values(bySource).reduce((a, b) => a + b, 0),
          bySource,
          pyqTopicCount: pyqCounts.find((c) => c._id === th.key)?.n || 0,
          hasLinkedPyqs: !!(th.pyq?.subject && th.pyq?.topics?.length),
          progress: { read: progress.read || 0, revised: progress.revised || 0, mastered: progress.mastered || 0 },
          due: due.find((d) => d._id === th.key)?.n || 0,
        };
      }),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load themes');
  }
};

// The bank's original sections that clearly belong to one syllabus chapter. "Miscellaneous",
// "Important Concepts In Economy" and "Important Index And Reports" span several chapters, so
// they count as unplaced until the AI (Admin → MCQ Test Data → Syllabus) places them.
const SECTION_CHAPTER = {
  'banking sector in india': 'money-and-banking',
  'banking & financial inclusion': 'money-and-banking',
  'money market': 'financial-markets',
  'security market in india': 'financial-markets',
  'external sector of india': 'external-sector',
  industry: 'industry-and-infrastructure',
  agriculture: 'agriculture',
  'economic growth': 'growth-development-and-welfare',
  'public finance': 'public-finance-and-fiscal-policy',
  taxation: 'taxation',
  inflation: 'inflation',
};

// GET /pyq-stats — how many Economy PYQs each syllabus chapter got, all years and per year.
// A question's chapter: its syllabus placement, else its Master File topic's chapter, else its
// bank section when that maps cleanly (SECTION_CHAPTER), else unplaced.
export const pyqStats = async (req, res) => {
  try {
    if (!subjectOf(req).hasPyqBank) return res.json({ total: 0, firstYear: null, lastYear: null, placedBy: {}, types: { conceptual: 0, factual: 0 }, chapters: [] });
    const { themes } = await visibleThemeKeys(req.userId, req.subject);
    const visible = new Set(themes.map((t) => t.key));
    const qs = await QuizQuestion.find({ subject: ECONOMY_PYQ_SUBJECT })
      .select('examSource syllabusTag econTopics sourceTopic topic questionType').lean();
    const topicIds = [...new Set(qs.flatMap((q) => (q.econTopics || []).slice(0, 1).map(String)))];
    const topics = await EconomyTopic.find({ _id: { $in: topicIds } }).select('themeKey').lean();
    const themeOfTopic = new Map(topics.map((t) => [String(t._id), t.themeKey]));
    const valid = new Set(ECONOMY_THEMES.map((t) => t.key));

    const rows = qs.map((q) => {
      let chapter = q.syllabusTag?.chapter || '';
      let by = chapter ? 'syllabus' : '';
      if (!chapter && q.econTopics?.length) { chapter = themeOfTopic.get(String(q.econTopics[0])) || ''; by = chapter ? 'topic' : ''; }
      if (!chapter) { chapter = SECTION_CHAPTER[String(q.sourceTopic || q.topic || '').trim().toLowerCase()] || ''; by = chapter ? 'section' : ''; }
      if (!valid.has(chapter)) { chapter = ''; by = ''; }
      const type = q.questionType === 'factual' ? 'factual' : 'conceptual';
      return { chapter, by, type, year: Number(String(q.examSource || '').match(/\b(19|20)\d{2}\b/)?.[0]) || null };
    });

    const years = rows.map((r) => r.year).filter(Boolean);
    res.json({
      total: rows.length,
      firstYear: years.length ? Math.min(...years) : null,
      lastYear: years.length ? Math.max(...years) : null,
      placedBy: rows.reduce((a, r) => ({ ...a, [r.by || 'none']: (a[r.by || 'none'] || 0) + 1 }), {}),
      types: { conceptual: rows.filter((r) => r.type === 'conceptual').length, factual: rows.filter((r) => r.type === 'factual').length },
      // [{ key, title, visible, total, years: { 2023: 2, … }, types: { conceptual: { total, years }, factual: {…} } }];
      // key '' = not yet placed
      chapters: [...ECONOMY_THEMES.map((t) => ({ key: t.key, title: t.title })), { key: '', title: 'Not yet placed' }].map((c) => {
        const mine = rows.filter((r) => r.chapter === c.key);
        const tally = (list) => {
          const years = {};
          for (const r of list) if (r.year) years[r.year] = (years[r.year] || 0) + 1;
          return { total: list.length, years };
        };
        const all = tally(mine);
        return {
          key: c.key,
          title: c.title,
          visible: !!c.key && visible.has(c.key),
          total: all.total,
          years: all.years,
          types: {
            conceptual: tally(mine.filter((r) => r.type === 'conceptual')),
            factual: tally(mine.filter((r) => r.type === 'factual')),
          },
        };
      }),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQ stats');
  }
};

const loadVisibleTheme = async (userId, key, subject = 'economy') => {
  const { admin, themes } = await visibleThemeKeys(userId, subject);
  const theme = themes.find((t) => t.key === key);
  if (!theme) throw Object.assign(new Error('Theme not found'), { status: 404 });
  return { admin, theme };
};

// GET /themes/:key
export const getTheme = async (req, res) => {
  try {
    const { admin, theme } = await loadVisibleTheme(req.userId, req.params.key, req.subject);
    const topics = await EconomyTopic.find({ themeKey: theme.key, hidden: false }).sort({ order: 1 }).lean();
    const ids = topics.map((t) => t._id);
    const [progress, pyqCounts] = await Promise.all([
      EconomyProgress.find({ user: req.userId, topic: { $in: ids } }).lean(),
      pyqCountsFor(ids),
    ]);
    res.json({
      admin,
      theme: { key: theme.key, title: theme.title, description: theme.description, isPublished: theme.isPublished, pyq: theme.pyq },
      topics: topics.map((t) => shapeTopic({ ...t, pyqCount: pyqCounts[String(t._id)] }, { admin })),
      progress: Object.fromEntries(progress.map((p) => [String(p.topic), shapeProgress(p)])),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load theme');
  }
};

// GET /topics/:id
export const getTopic = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Topic not found' });
    const t = await EconomyTopic.findById(req.params.id).lean();
    if (!t || t.hidden) return res.status(404).json({ error: 'Topic not found' });
    const { admin } = await loadVisibleTheme(req.userId, t.themeKey, req.subject);
    const pyqCounts = await pyqCountsFor([t._id]);
    res.json({ topic: shapeTopic({ ...t, pyqCount: pyqCounts[String(t._id)] }, { admin }) });
  } catch (err) {
    sendError(res, err, 'Failed to load topic');
  }
};

// GET /topics/:id/pyqs
export const getTopicPyqs = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Topic not found' });
    const t = await EconomyTopic.findById(req.params.id).select('themeKey hidden').lean();
    if (!t || t.hidden) return res.status(404).json({ error: 'Topic not found' });
    await loadVisibleTheme(req.userId, t.themeKey, req.subject);
    const qs = await QuizQuestion.find({ subject: ECONOMY_PYQ_SUBJECT, econTopics: t._id }).lean();
    // newest exam first
    const year = (q) => Number(String(q.examSource).match(/\d{4}/)?.[0]) || 0;
    qs.sort((a, b) => year(b) - year(a) || a.seq - b.seq);
    res.json({ pyqs: qs.map(shapePyq) });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQs');
  }
};

// POST /pyqs/:id/check { key }
export const checkPyq = async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Question not found' });
    const q = await QuizQuestion.findOne({ _id: req.params.id, subject: ECONOMY_PYQ_SUBJECT, 'econTopics.0': { $exists: true } })
      .select('correctKey whyCorrect econTopics').lean();
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const { themes } = await visibleThemeKeys(req.userId, req.subject);
    const ok = await EconomyTopic.exists({ _id: { $in: q.econTopics }, hidden: false, themeKey: { $in: themes.map((th) => th.key) } });
    if (!ok) return res.status(404).json({ error: 'Question not found' });
    const key = String(req.body?.key || '').toUpperCase();
    res.json({ correct: key === q.correctKey, correctKey: q.correctKey, whyCorrect: q.whyCorrect || '' });
  } catch (err) {
    sendError(res, err, 'Failed to check answer');
  }
};

// GET /themes/:key/pyqs
export const getThemePyqs = async (req, res) => {
  try {
    const { theme } = await loadVisibleTheme(req.userId, req.params.key, req.subject);
    let linked = null;
    if (theme.pyq?.subject && theme.pyq?.topics?.length) {
      const rows = await QuizQuestion.aggregate([
        { $match: { subject: theme.pyq.subject, topic: { $in: theme.pyq.topics } } },
        { $group: { _id: '$topic', n: { $sum: 1 } } },
      ]);
      linked = {
        subject: theme.pyq.subject,
        topics: theme.pyq.topics.map((t) => ({ topic: t, count: rows.find((r) => r._id === t)?.n || 0 })).filter((t) => t.count),
      };
    }
    const tagged = await EconomyTopic.find({ themeKey: theme.key, hidden: false, 'pyqTags.0': { $exists: true } })
      .sort({ order: 1 }).select('title number source pyqTags').lean();
    res.json({ linked, tagged });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQs');
  }
};

// GET /search?q=
export const searchTopics = async (req, res) => {
  try {
    const q = clip(req.query.q, 100);
    if (q.length < 2) return res.json({ results: [] });
    const { admin, themes } = await visibleThemeKeys(req.userId, req.subject);
    const rx = new RegExp(escapeRegex(q), 'i');
    const rows = await EconomyTopic.find({
      themeKey: { $in: themes.map((t) => t.key) },
      hidden: false,
      $or: [{ title: rx }, { 'blocks.spans.t': rx }, { pyqTags: rx }],
    }).sort({ order: 1 }).limit(60).select('themeKey title number source blocks pyqTags').lean();
    const titleOf = Object.fromEntries(themes.map((t) => [t.key, t.title]));
    res.json({
      admin,
      results: rows
        .map((t) => {
          const inTitle = rx.test(t.title);
          let snippet = '';
          for (const b of t.blocks) {
            const text = b.spans.map((s) => s.t || '').join('');
            const i = text.search(rx);
            if (i >= 0) { snippet = `${i > 40 ? '…' : ''}${text.slice(Math.max(0, i - 40), i + 100)}`; break; }
          }
          return { _id: t._id, themeKey: t.themeKey, themeTitle: titleOf[t.themeKey], title: t.title, number: t.number, source: t.source, snippet, inTitle };
        })
        .sort((a, b) => Number(b.inTitle) - Number(a.inTitle)),
    });
  } catch (err) {
    sendError(res, err, 'Search failed');
  }
};

// GET /revision — due (or overdue) topics, oldest first.
export const revisionQueue = async (req, res) => {
  try {
    const { themes } = await visibleThemeKeys(req.userId, req.subject);
    const rows = await EconomyProgress.find({
      user: req.userId,
      themeKey: { $in: themes.map((t) => t.key) },
      status: { $ne: 'mastered' },
      nextReviewAt: { $lte: new Date() },
    }).sort({ nextReviewAt: 1 }).limit(100).lean();
    const topics = await EconomyTopic.find({ _id: { $in: rows.map((r) => r.topic) }, hidden: false })
      .select('themeKey title number source').lean();
    const byId = new Map(topics.map((t) => [String(t._id), t]));
    const titleOf = Object.fromEntries(themes.map((t) => [t.key, t.title]));
    res.json({
      due: rows
        .filter((r) => byId.has(String(r.topic)))
        .map((r) => {
          const t = byId.get(String(r.topic));
          return { _id: t._id, themeKey: t.themeKey, themeTitle: titleOf[t.themeKey], title: t.title, number: t.number, source: t.source, ...shapeProgress(r) };
        }),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load revision queue');
  }
};

// PUT /progress/:topicId  { status }
// read / revised schedule the next revision on the 1-3-7-21 day ladder; mastered clears it;
// null removes the row (un-tick).
export const setProgress = async (req, res) => {
  try {
    const { topicId } = req.params;
    if (!isId(topicId)) return res.status(400).json({ error: 'Invalid topic id' });
    const status = req.body?.status ?? null;
    if (status !== null && !STATUSES.includes(status)) return res.status(400).json({ error: `status must be one of ${STATUSES.join(', ')} or null` });

    const topic = await EconomyTopic.findById(topicId).select('themeKey hidden').lean();
    if (!topic || topic.hidden) return res.status(404).json({ error: 'Topic not found' });
    await loadVisibleTheme(req.userId, topic.themeKey, req.subject);

    if (status === null) {
      await EconomyProgress.deleteOne({ user: req.userId, topic: topicId });
      return res.json({ progress: null });
    }
    const prev = await EconomyProgress.findOne({ user: req.userId, topic: topicId }).lean();
    const now = new Date();
    // read = first rung (again tomorrow); each revised climbs one rung; mastered stops the ladder
    const reviews = status === 'read' ? 1 : status === 'revised' ? Math.max(prev?.reviews || 0, 1) + 1 : prev?.reviews || 0;
    const step = REVIEW_STEPS_DAYS[Math.min(reviews - 1, REVIEW_STEPS_DAYS.length - 1)] || 1;
    const doc = await EconomyProgress.findOneAndUpdate(
      { user: req.userId, topic: topicId },
      {
        $set: {
          themeKey: topic.themeKey,
          status,
          reviews,
          lastReviewedAt: now,
          nextReviewAt: status === 'mastered' ? null : new Date(now.getTime() + step * DAY),
        },
      },
      { upsert: true, returnDocument: 'after' }
    ).lean();
    res.json({ progress: shapeProgress(doc) });
  } catch (err) {
    sendError(res, err, 'Failed to save progress');
  }
};

// The source PDF is fetched from storage once and kept in memory; each request gets a fresh
// single-page PDF, so the full file is never handed to the browser.
const sourceCaches = new Map(); // SiteFile key -> { storageKey, updatedAt, doc }
const loadSourcePdf = async (siteKey) => {
  const meta = await SiteFile.findOne({ key: siteKey }).lean();
  if (!meta) return null;
  const sourceCache = sourceCaches.get(siteKey);
  if (sourceCache && sourceCache.storageKey === meta.storageKey && +sourceCache.updatedAt === +meta.updatedAt) return sourceCache.doc;
  const obj = await r2Client.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: meta.storageKey.replace('r2://', '') }));
  const bytes = Buffer.from(await obj.Body.transformToByteArray());
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  sourceCaches.set(siteKey, { storageKey: meta.storageKey, updatedAt: meta.updatedAt, doc });
  return doc;
};

// GET /source-page/:page
export const getSourcePage = async (req, res) => {
  try {
    const page = parseInt(req.params.page, 10);
    // only pages that hold a topic of a theme this user can see
    const { themes } = await visibleThemeKeys(req.userId, req.subject);
    const ok = await EconomyTopic.exists({ themeKey: { $in: themes.map((t) => t.key) }, hidden: false, pages: page });
    if (!ok) return res.status(404).json({ error: 'Page not available' });
    const src = await loadSourcePdf(subjectOf(req).sourcePdfKey);
    if (!src) return res.status(404).json({ error: 'The source PDF has not been uploaded yet' });
    if (page < 1 || page > src.getPageCount()) return res.status(404).json({ error: 'Page out of range' });
    const out = await PDFDocument.create();
    const [copied] = await out.copyPages(src, [page - 1]);
    out.addPage(copied);
    const bytes = await out.save();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(bytes));
  } catch (err) {
    sendError(res, err, 'Failed to load page');
  }
};

// GET /images/:key — only images of a topic in a theme this user can see
export const getTopicImage = async (req, res) => {
  try {
    const { key } = req.params;
    if (!IMAGE_KEY_RE.test(key)) return res.status(404).json({ error: 'Image not found' });
    const { themes } = await visibleThemeKeys(req.userId, req.subject);
    const ok = await EconomyTopic.exists({ themeKey: { $in: themes.map((t) => t.key) }, hidden: false, 'images.key': key });
    if (!ok) return res.status(404).json({ error: 'Image not found' });
    const obj = await r2Client.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: imageStorageKey(subjectOf(req).key, key) }));
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(await obj.Body.transformToByteArray()));
  } catch (err) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return res.status(404).json({ error: 'Image not found' });
    sendError(res, err, 'Failed to load image');
  }
};

// ---------------------------------------------------------------- admin

const adminOnly = async (req, res) => {
  if (await isAdminUser(req.userId)) return true;
  res.status(403).json({ error: 'Access denied: Admin only' });
  return false;
};

// GET /admin/status
export const adminStatus = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    await seedThemes(req.subject);
    const keys = themeKeysOf(req);
    const [themes, counts, extras, pdf] = await Promise.all([
      EconomyTheme.find(themeSubjectFilter(req.subject)).sort({ order: 1 }).lean(),
      EconomyTopic.aggregate([{ $match: { themeKey: { $in: keys } } }, { $group: { _id: { theme: '$themeKey', hidden: '$hidden' }, n: { $sum: 1 } } }]),
      EconomyTopic.aggregate([{ $match: { hidden: false, themeKey: { $in: keys } } }, { $group: { _id: { theme: '$themeKey', st: '$extrasStatus' }, n: { $sum: 1 } } }]),
      SiteFile.findOne({ key: subjectOf(req).sourcePdfKey }).lean(),
    ]);
    const banks = await QuizQuestion.aggregate([{ $group: { _id: '$subject', topics: { $addToSet: '$topic' } } }]);
    res.json({
      themes: themes.map((t) => ({
        ...t,
        topicCount: counts.find((c) => c._id.theme === t.key && !c._id.hidden)?.n || 0,
        hiddenCount: counts.find((c) => c._id.theme === t.key && c._id.hidden)?.n || 0,
        extras: Object.fromEntries(extras.filter((e) => e._id.theme === t.key).map((e) => [e._id.st, e.n])),
      })),
      sourcePdf: pdf ? { originalName: pdf.originalName, pageCount: pdf.pageCount, size: pdf.size, updatedAt: pdf.updatedAt } : null,
      banks: banks.map((b) => ({ subject: b._id, topics: b.topics.filter(Boolean).sort() })).sort((a, b) => a.subject.localeCompare(b.subject)),
      ai: getActiveModelLabel(),
      subject: { key: subjectOf(req).key, title: subjectOf(req).title, hasPyqBank: subjectOf(req).hasPyqBank },
    });
  } catch (err) {
    sendError(res, err, 'Failed to load status');
  }
};

// GET /admin/topics
export const adminListTopics = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const keys = themeKeysOf(req);
    const filter = { themeKey: { $in: keys } };
    if (typeof req.query.theme === 'string' && keys.includes(req.query.theme)) filter.themeKey = req.query.theme;
    if (['forum', 'partB', 'vision'].includes(req.query.source)) filter.source = req.query.source;
    if (req.query.hidden === 'only') filter.hidden = true;
    else if (req.query.hidden !== 'all') filter.hidden = false;
    if (['none', 'draft', 'published'].includes(req.query.extras)) filter.extrasStatus = req.query.extras;
    const q = clip(req.query.q, 100);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      filter.$or = [{ title: rx }, { 'blocks.spans.t': rx }, { sourceTheme: rx }];
    }
    const topics = await EconomyTopic.find(filter).sort({ order: 1 }).limit(1000).lean();
    res.json({ topics: topics.map((t) => ({ ...shapeTopic(t, { admin: true }), hidden: t.hidden, editedAt: t.editedAt, importKey: t.importKey })) });
  } catch (err) {
    sendError(res, err, 'Failed to load topics');
  }
};

const cleanEditedBlocks = (blocks) => (Array.isArray(blocks) ? blocks : []).slice(0, 300).map((b) => ({
  level: Math.max(0, Math.min(3, Number(b?.level) || 0)),
  glyph: typeof b?.glyph === 'string' ? b.glyph.slice(0, 4) : null,
  heading: !!b?.heading,
  spans: (Array.isArray(b?.spans) ? b.spans : []).slice(0, 200).map((s) => {
    const o = { t: typeof s?.t === 'string' ? s.t.slice(0, 4000) : '' };
    if (s?.b) o.b = 1;
    if (['g', 'c', 'y'].includes(s?.hl)) o.hl = s.hl;
    if (['ok', 'no'].includes(s?.m)) { o.m = s.m; o.t = ''; }
    return o;
  }).filter((s) => s.t || s.m),
})).filter((b) => b.spans.length);

// PATCH /admin/topics/:id
export const adminUpdateTopic = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Topic not found' });
    const t = await EconomyTopic.findById(req.params.id);
    if (!t || !themeKeysOf(req).includes(t.themeKey)) return res.status(404).json({ error: 'Topic not found' });
    const b = req.body || {};
    if (typeof b.title === 'string' && b.title.trim()) { t.title = clip(b.title, 300); t.editedAt = new Date(); }
    if (Array.isArray(b.blocks)) { t.blocks = cleanEditedBlocks(b.blocks); t.editedAt = new Date(); }
    if (typeof b.themeKey === 'string') {
      if (!themeKeysOf(req).includes(b.themeKey)) return res.status(400).json({ error: 'Unknown theme' });
      t.themeKey = b.themeKey;
      await EconomyProgress.updateMany({ topic: t._id }, { $set: { themeKey: b.themeKey } });
    }
    if (Array.isArray(b.facts)) t.facts = b.facts.map((f) => clip(f, 600)).filter(Boolean).slice(0, 10);
    if (typeof b.research === 'string') t.research = clip(b.research, 4000);
    if (['none', 'draft', 'published'].includes(b.extrasStatus)) t.extrasStatus = b.extrasStatus;
    if (typeof b.hidden === 'boolean') t.hidden = b.hidden;
    if (Array.isArray(b.pyqTags)) t.pyqTags = b.pyqTags.map((x) => clip(x, 60)).filter(Boolean).slice(0, 20);
    await t.save();
    res.json({ topic: { ...shapeTopic(t.toObject(), { admin: true }), hidden: t.hidden, editedAt: t.editedAt } });
  } catch (err) {
    sendError(res, err, 'Failed to save topic');
  }
};

// POST /admin/topics/:id/ai-extras
export const adminAiExtras = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Topic not found' });
    const t = await EconomyTopic.findById(req.params.id);
    if (!t) return res.status(404).json({ error: 'Topic not found' });
    try { assertAiConfigured(); } catch (e) { return res.status(503).json({ error: e.message }); }

    await draftTopicExtras(t);
    res.json({ topic: { ...shapeTopic(t.toObject(), { admin: true }), hidden: t.hidden, editedAt: t.editedAt }, model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'AI draft failed');
  }
};

// POST /admin/themes/:key/ai-extras  { redraft?: boolean }
export const adminThemeAiExtras = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!themeKeysOf(req).includes(req.params.key)) return res.status(404).json({ error: 'Theme not found' });
    try { assertAiConfigured(); } catch (e) { return res.status(503).json({ error: e.message }); }
    const job = await startThemeExtrasJob(req.params.key, { redraft: req.body?.redraft === true });
    res.json({ job, model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'Failed to start AI drafts');
  }
};

// POST /admin/themes/:key/ai-extras/stop
export const adminStopThemeAiExtras = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ stopping: stopThemeExtrasJob(req.params.key) });
};

// GET /admin/ai-extras-jobs
export const adminAiExtrasJobs = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ jobs: getExtrasJobs() });
};

// POST /admin/themes/:key/publish-extras
export const adminPublishThemeExtras = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!themeKeysOf(req).includes(req.params.key)) return res.status(404).json({ error: 'Theme not found' });
    const r = await EconomyTopic.updateMany({ themeKey: req.params.key, extrasStatus: 'draft' }, { $set: { extrasStatus: 'published' } });
    res.json({ published: r.modifiedCount });
  } catch (err) {
    sendError(res, err, 'Failed to publish extras');
  }
};

// PATCH /admin/themes/:key
export const adminUpdateTheme = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    await seedThemes(req.subject);
    if (!themeKeysOf(req).includes(req.params.key)) return res.status(404).json({ error: 'Theme not found' });
    const th = await EconomyTheme.findOne({ key: req.params.key });
    if (!th) return res.status(404).json({ error: 'Theme not found' });
    const b = req.body || {};
    if (typeof b.title === 'string' && b.title.trim()) th.title = clip(b.title, 120);
    if (typeof b.description === 'string') th.description = clip(b.description, 600);
    if (typeof b.isPublished === 'boolean') th.isPublished = b.isPublished;
    if (Number.isFinite(b.order)) th.order = b.order;
    if (b.pyq && typeof b.pyq === 'object') {
      th.pyq = {
        subject: clip(b.pyq.subject, 120),
        topics: (Array.isArray(b.pyq.topics) ? b.pyq.topics : []).map((x) => clip(x, 200)).filter(Boolean).slice(0, 100),
      };
    }
    await th.save();
    res.json({ theme: th });
  } catch (err) {
    sendError(res, err, 'Failed to save theme');
  }
};

// POST /admin/import  (multipart "file" or JSON body)
export const adminImport = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    let parsed = req.body;
    if (req.file) {
      try { parsed = JSON.parse(await fs.readFile(req.file.path, 'utf8')); }
      catch { return res.status(400).json({ error: 'File is not valid JSON' }); }
      finally { fs.unlink(req.file.path).catch(() => {}); }
    }
    const report = await importParsed(parsed, {
      subject: subjectOf(req).key,
      mode: req.query.mode === 'replace' ? 'replace' : 'merge',
      overwriteEdited: req.query.overwriteEdited === 'true',
      dryRun: req.query.dryRun === 'true',
    });
    res.json({ ...report, errors: report.errors.slice(0, 100), dryRun: req.query.dryRun === 'true' });
  } catch (err) {
    sendError(res, err, 'Import failed');
  }
};

// POST /admin/source-pdf  (multipart "file")
export const adminUploadSourcePdf = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!req.file) return res.status(400).json({ error: 'PDF file is required' });
    try {
      const bytes = await fs.readFile(req.file.path);
      let pageCount;
      try { pageCount = (await PDFDocument.load(bytes, { ignoreEncryption: true })).getPageCount(); }
      catch { return res.status(400).json({ error: 'That file is not a readable PDF' }); }
      const key = `${subjectOf(req).key}-master/source-${Date.now()}.pdf`;
      await r2Client.send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: key, Body: bytes, ContentType: 'application/pdf' }));
      const doc = await SiteFile.findOneAndUpdate(
        { key: subjectOf(req).sourcePdfKey },
        { $set: { storageKey: `r2://${key}`, originalName: req.file.originalname, pageCount, size: bytes.length } },
        { upsert: true, returnDocument: 'after' }
      ).lean();
      sourceCaches.delete(subjectOf(req).sourcePdfKey);
      res.json({ sourcePdf: { originalName: doc.originalName, pageCount: doc.pageCount, size: doc.size, updatedAt: doc.updatedAt } });
    } finally {
      fs.unlink(req.file.path).catch(() => {});
    }
  } catch (err) {
    sendError(res, err, 'Upload failed');
  }
};

// ---------------------------------------------------------------- admin: PYQ placement

const placementSummary = async () => {
  const [total, placed, untagged, admin] = await Promise.all([
    QuizQuestion.countDocuments({ subject: ECONOMY_PYQ_SUBJECT }),
    QuizQuestion.countDocuments({ subject: ECONOMY_PYQ_SUBJECT, 'econTopics.0': { $exists: true } }),
    QuizQuestion.countDocuments({ subject: ECONOMY_PYQ_SUBJECT, 'econTag.by': null }),
    QuizQuestion.countDocuments({ subject: ECONOMY_PYQ_SUBJECT, 'econTag.by': 'admin' }),
  ]);
  return { total, placed, untagged, unplaced: total - placed - untagged, byAdmin: admin };
};

// GET /admin/pyqs?status=placed|unplaced|untagged|low|admin&section=&q=
export const adminListPyqs = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const filter = { subject: ECONOMY_PYQ_SUBJECT };
    const st = req.query.status;
    if (st === 'placed') filter['econTopics.0'] = { $exists: true };
    else if (st === 'unplaced') Object.assign(filter, { 'econTopics.0': { $exists: false }, 'econTag.by': { $ne: null } });
    else if (st === 'untagged') filter['econTag.by'] = null;
    else if (st === 'low') Object.assign(filter, { 'econTag.by': 'ai', 'econTag.confidence': { $lt: 0.75 } });
    else if (st === 'admin') filter['econTag.by'] = 'admin';
    if (typeof req.query.section === 'string' && req.query.section) filter.topic = req.query.section;
    const q = clip(req.query.q, 100);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      filter.$or = [{ questionText: rx }, { statements: rx }, { examSource: rx }, { sourceRef: rx }];
    }
    const [qs, sections] = await Promise.all([
      QuizQuestion.find(filter).sort({ seq: 1 }).limit(500).lean(),
      QuizQuestion.distinct('topic', { subject: ECONOMY_PYQ_SUBJECT }),
    ]);
    const topicIds = [...new Set(qs.flatMap((x) => x.econTopics.map(String)))];
    const topics = await EconomyTopic.find({ _id: { $in: topicIds } }).select('themeKey title source number').lean();
    const byId = Object.fromEntries(topics.map((t) => [String(t._id), t]));
    res.json({
      summary: await placementSummary(),
      sections,
      pyqs: qs.map((x) => ({
        ...shapePyq(x),
        section: x.topic,
        sourceRef: x.sourceRef,
        correctKey: x.correctKey,
        econTag: x.econTag,
        topics: x.econTopics.map((id) => byId[String(id)]).filter(Boolean),
      })),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQs');
  }
};

// PATCH /admin/pyqs/:id { topicIds }
export const adminPlacePyq = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Question not found' });
    const q = await QuizQuestion.findOne({ _id: req.params.id, subject: ECONOMY_PYQ_SUBJECT });
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const ids = (Array.isArray(req.body?.topicIds) ? req.body.topicIds : []).filter(isId).slice(0, 10);
    const found = await EconomyTopic.find({ _id: { $in: ids } }).select('_id themeKey title source number').lean();
    q.econTopics = found.map((t) => t._id);
    q.econTag = { by: 'admin', confidence: null, at: new Date() };
    await q.save();
    res.json({ pyq: { _id: q._id, econTag: q.econTag, topics: found } });
  } catch (err) {
    sendError(res, err, 'Failed to place PYQ');
  }
};

// POST /admin/pyq-tagging { retag, limit }
export const adminStartPyqTagging = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    try { assertAiConfigured(); } catch (e) { return res.status(503).json({ error: e.message }); }
    const limit = Math.max(0, Math.min(1000, parseInt(req.body?.limit, 10) || 0));
    const job = await startPyqTagJob({ retag: !!req.body?.retag, limit });
    res.json({ job, model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'Failed to start tagging');
  }
};

// POST /admin/pyq-tagging/stop
export const adminStopPyqTagging = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ stopping: stopPyqTagJob() });
};

// GET /admin/pyq-tagging
export const adminPyqTaggingStatus = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    res.json({ job: getPyqTagJob(), summary: await placementSummary(), model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'Failed to load tagging status');
  }
};

// ---------------------------------------------------------------- Master File hub

// GET /api/master/subjects — the hub's cards: every subject with its published chapters, topic
// count and my progress. Admins also see subjects with nothing published yet.
export const listMasterSubjects = async (req, res) => {
  try {
    const admin = await isAdminUser(req.userId);
    const userId = new mongoose.Types.ObjectId(req.userId);
    const out = await Promise.all(Object.values(MASTER_SUBJECTS).map(async (s) => {
      const themes = await EconomyTheme.find({ ...themeSubjectFilter(s.key), ...(admin ? {} : { isPublished: true }) }).select('key isPublished').lean();
      const keys = themes.map((t) => t.key);
      const [topicCount, done, due] = await Promise.all([
        keys.length ? EconomyTopic.countDocuments({ themeKey: { $in: keys }, hidden: false }) : 0,
        keys.length ? EconomyProgress.countDocuments({ user: userId, themeKey: { $in: keys } }) : 0,
        keys.length ? EconomyProgress.countDocuments({ user: userId, themeKey: { $in: keys }, status: { $ne: 'mastered' }, nextReviewAt: { $lte: new Date() } }) : 0,
      ]);
      return {
        key: s.key,
        title: s.title,
        themeCount: themes.length,
        publishedCount: themes.filter((t) => t.isPublished).length,
        topicCount,
        done,
        due,
      };
    }));
    // ?topic=<id>: which subject a topic is in (My Notes reopens a topic by id alone)
    let topicSubject = null;
    if (isId(req.query.topic)) {
      const t = await EconomyTopic.findById(req.query.topic).select('themeKey').lean();
      topicSubject = t ? Object.values(MASTER_SUBJECTS).find((s) => s.themes.some((th) => th.key === t.themeKey))?.key || null : null;
    }
    res.json({ admin, topicSubject, subjects: admin ? out : out.filter((s) => s.topicCount > 0) });
  } catch (err) {
    sendError(res, err, 'Failed to load Master Files');
  }
};
