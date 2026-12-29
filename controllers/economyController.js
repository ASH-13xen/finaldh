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
//   GET    /visibility · PUT /visibility { notes: false, … }   which parts the subject shows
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
import { getAllSubjectsWithBrands, getSubject, createDynamicSubject, createMasterBrand, themeSubjectFilter, DEFAULT_BRAND, normBrand, scopeKey } from '../utils/masterSubjects.js';
import { importParsed, seedThemes, IMAGE_KEY_RE, imageStorageKey, imageType, blockExtras } from '../utils/economyImport.js';
import { PARTS, getShow, setShow, applyShow, contentFilter, imageFilter } from '../utils/masterVisibility.js';
import { assertAiConfigured, isGeminiConfigured, getActiveModelLabel } from '../utils/aiProvider.js';
import { draftTopicExtras, startThemeExtrasJob, stopThemeExtrasJob, getExtrasJobs } from '../utils/economyExtras.js';
import { ECONOMY_PYQ_SUBJECT, startPyqTagJob, stopPyqTagJob, getPyqTagJob } from '../utils/economyPyqTagging.js';
import { startMasterUploadJob, getUploadJob, stopUploadJob } from '../utils/masterUploadJob.js';

const subjectOf = (req) => req.subjectObj || getSubject(req.subject || 'economy');
const brandOf = (req) => normBrand(req.brand || subjectOf(req)?.brand || DEFAULT_BRAND);
const scopeOf = (req) => scopeKey(subjectOf(req).key, brandOf(req));
const themeKeysOf = (req) => subjectOf(req).themes.map((t) => t.key);
const pyqSubjectOf = (req) => subjectOf(req).pyqSubject || (req.subject === 'economy' ? ECONOMY_PYQ_SUBJECT : `${subjectOf(req).title} UPSC PYQs`);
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
const visibleThemeKeys = async (userId, subject = 'economy', brand = DEFAULT_BRAND) => {
  const admin = await isAdminUser(userId);
  const themes = await EconomyTheme.find({ ...themeSubjectFilter(subject, brand), ...(admin ? {} : { isPublished: true }) }).sort({ order: 1 }).lean();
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
    section: t.section || '',
    number: t.number,
    title: t.title,
    pages: t.pages,
    blocks: t.blocks,
    images: t.images || [],
    pyqTags: t.pyqTags,
    testRef: t.testRef || null,
    answer: t.answer || null,
    facts: showExtras ? t.facts : [],
    additionalFacts: showExtras ? (t.additionalFacts || '') : '',
    research: showExtras ? t.research : '',
    extrasStatus: admin ? t.extrasStatus : undefined,
    pyqCount: t.pyqCount || 0,
    pyqTypes: t.pyqTypes || null,
    pyqYears: t.pyqYears || [],
  };
};

const pyqYear = (q) => Number(String(q.examSource || '').match(/\b(19|20)\d{2}\b/)?.[0]) || null;
const pyqType = (q) => (q.questionType === 'factual' ? 'factual' : 'conceptual');

// The PYQs placed under each of these topics: { topicId: { pyqCount, pyqTypes, pyqYears } }.
const pyqInfoFor = async (topicIds) => {
  const wanted = new Set(topicIds.map(String));
  const out = {};
  for (const q of await QuizQuestion.find({ econTopics: { $in: topicIds } }).select('econTopics examSource questionType').lean()) {
    for (const id of new Set(q.econTopics.map(String))) {
      if (!wanted.has(id)) continue;
      const o = (out[id] ||= { pyqCount: 0, pyqTypes: { conceptual: 0, factual: 0 }, pyqYears: [] });
      o.pyqCount += 1;
      o.pyqTypes[pyqType(q)] += 1;
      if (pyqYear(q) && !o.pyqYears.includes(pyqYear(q))) o.pyqYears.push(pyqYear(q));
    }
  }
  return out;
};

// The theme's heat map: every PYQ once, as { row, topicId, year, type }. A row is the sub-theme,
// or the topic where a subject has no sub-themes (Economy). Questions filed under a sub-theme
// only (theme.pyq) count too; they have no topicId.
const pyqMixFor = async (theme, topics) => {
  const byId = new Map(topics.map((t) => [String(t._id), t]));
  const nameOf = (section) => section.replace(/^[\d.]+\s+/, '');
  const sections = new Map(topics.filter((t) => t.section).map((t) => [nameOf(t.section), t.section]));
  const loose = sections.size && theme.pyq?.subject
    ? [{ subject: theme.pyq.subject, topic: { $in: theme.pyq.topics.filter((x) => sections.has(x)) }, 'econTopics.0': { $exists: false } }] : [];
  const qs = await QuizQuestion.find({ $or: [{ econTopics: { $in: topics.map((t) => t._id) } }, ...loose] })
    .select('econTopics topic examSource questionType').lean();
  return qs.map((q) => {
    const t = q.econTopics.map((id) => byId.get(String(id))).find(Boolean);
    return { row: t ? t.section || t.title : sections.get(q.topic), topicId: t?._id || null, year: pyqYear(q), type: pyqType(q) };
  });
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
    const brand = brandOf(req);
    const { admin, themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const keys = themes.map((t) => t.key);
    const userId = new mongoose.Types.ObjectId(req.userId);
    const now = new Date();
    const show = await getShow(req.subject, brand);
    const content = await contentFilter(show, { admin });
    const [counts, pyqCounts, mine, due, last] = await Promise.all([
      EconomyTopic.aggregate([
        { $match: { themeKey: { $in: keys }, hidden: false, ...content } },
        { $group: { _id: { theme: '$themeKey', source: '$source' }, n: { $sum: 1 } } },
      ]),
      show.pyqConnect ? EconomyTopic.aggregate([
        { $match: { themeKey: { $in: keys }, hidden: false, 'pyqTags.0': { $exists: true } } },
        { $group: { _id: '$themeKey', n: { $sum: 1 } } },
      ]) : [],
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
      const t = await EconomyTopic.findOne({ _id: last.topic, hidden: false, ...content }).select('themeKey title number').lean();
      if (t) resume = { topicId: t._id, themeKey: t.themeKey, title: t.title, number: t.number, at: last.updatedAt };
    }

    res.json({
      admin,
      resume,
      show,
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
          pyqTopicCount: (show.pyqConnect && pyqCounts.find((c) => c._id === th.key)?.n) || 0,
          hasLinkedPyqs: show.pyqs && !!(th.pyq?.subject && th.pyq?.topics?.length),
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

// { key, title, visible, total, years: { 2023: 2, … }, types: { conceptual: { total, years }, factual: {…} } }
const pyqTally = (rows) => {
  const count = (list) => {
    const years = {};
    for (const r of list) if (r.year) years[r.year] = (years[r.year] || 0) + 1;
    return { total: list.length, years };
  };
  return { ...count(rows), types: { conceptual: count(rows.filter((r) => r.type === 'conceptual')), factual: count(rows.filter((r) => r.type === 'factual')) } };
};

// Economy: the whole Economy bank. A question's chapter: its syllabus placement, else its Master
// File topic's chapter, else its bank section when that maps cleanly (SECTION_CHAPTER), else ''.
const economyPyqRows = async () => {
  const qs = await QuizQuestion.find({ subject: ECONOMY_PYQ_SUBJECT })
    .select('examSource syllabusTag econTopics sourceTopic topic questionType').lean();
  const topicIds = [...new Set(qs.flatMap((q) => (q.econTopics || []).slice(0, 1).map(String)))];
  const topics = await EconomyTopic.find({ _id: { $in: topicIds } }).select('themeKey').lean();
  const themeOfTopic = new Map(topics.map((t) => [String(t._id), t.themeKey]));
  const valid = new Set(ECONOMY_THEMES.map((t) => t.key));
  return qs.map((q) => {
    const chapter = q.syllabusTag?.chapter
      || (q.econTopics?.length && themeOfTopic.get(String(q.econTopics[0])))
      || SECTION_CHAPTER[String(q.sourceTopic || q.topic || '').trim().toLowerCase()] || '';
    return { chapter: valid.has(chapter) ? chapter : '', type: pyqType(q), year: pyqYear(q) };
  });
};

// Other subjects / brand Master Files: the PYQs placed under the topics of the themes this user sees,
// plus those filed under a linked Question Bank (theme.pyq). A question under two themes counts in the first.
const masterPyqRows = async (themes) => {
  const topics = await EconomyTopic.find({ themeKey: { $in: themes.map((t) => t.key) }, hidden: false }).select('themeKey section').lean();
  const themeOfTopic = new Map(topics.map((t) => [String(t._id), t.themeKey]));
  const linked = themes.filter((t) => t.pyq?.subject && t.pyq.topics?.length);
  const qs = await QuizQuestion.find({
    $or: [
      { econTopics: { $in: topics.map((t) => t._id) } },
      ...linked.map((t) => ({ subject: t.pyq.subject, topic: { $in: t.pyq.topics }, 'econTopics.0': { $exists: false } })),
    ],
  }).select('subject topic econTopics examSource questionType').lean();
  return qs.map((q) => ({
    chapter: q.econTopics.map((id) => themeOfTopic.get(String(id))).find(Boolean)
      || linked.find((t) => t.pyq.subject === q.subject && t.pyq.topics.includes(q.topic))?.key || '',
    type: pyqType(q),
    year: pyqYear(q),
  }));
};

// GET /pyq-stats — how many PYQs each chapter / theme got, all years and per year.
export const pyqStats = async (req, res) => {
  try {
    const subject = subjectOf(req);
    const brand = brandOf(req);
    if (!(await getShow(req.subject, brand)).pyqs) return res.json({ total: 0, firstYear: null, lastYear: null, chapters: [] });
    const { themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const visible = new Set(themes.map((t) => t.key));
    const isLegacyEconomy = subject.key === 'economy' && brand === DEFAULT_BRAND;
    const rows = isLegacyEconomy ? await economyPyqRows() : await masterPyqRows(themes);
    const years = rows.map((r) => r.year).filter(Boolean);
    // Economy default lists all its chapters; elsewhere a student doesn't see the names of draft themes
    const chapters = isLegacyEconomy ? ECONOMY_THEMES : themes;
    res.json({
      total: rows.length,
      firstYear: years.length ? Math.min(...years) : null,
      lastYear: years.length ? Math.max(...years) : null,
      // key '' = not yet placed
      chapters: [...chapters.map((t) => ({ key: t.key, title: t.title })), { key: '', title: 'Not yet placed' }]
        .map((c) => ({ ...c, visible: !!c.key && visible.has(c.key), ...pyqTally(rows.filter((r) => r.chapter === c.key)) })),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQ stats');
  }
};

const loadVisibleTheme = async (userId, key, subject = 'economy', brand = DEFAULT_BRAND) => {
  const { admin, themes } = await visibleThemeKeys(userId, subject, brand);
  const theme = themes.find((t) => t.key === key);
  if (!theme) throw Object.assign(new Error('Theme not found'), { status: 404 });
  return { admin, theme };
};

// GET /themes/:key
export const getTheme = async (req, res) => {
  try {
    const brand = brandOf(req);
    const { admin, theme } = await loadVisibleTheme(req.userId, req.params.key, req.subject, brand);
    const show = await getShow(req.subject, brand);
    const topics = await EconomyTopic.find({ themeKey: theme.key, hidden: false, ...(await contentFilter(show, { admin })) }).sort({ order: 1 }).lean();
    const ids = topics.map((t) => t._id);
    const [progress, pyqInfo, pyqMix] = await Promise.all([
      EconomyProgress.find({ user: req.userId, topic: { $in: ids } }).lean(),
      pyqInfoFor(ids),
      show.pyqs ? pyqMixFor(theme, topics) : [],
    ]);
    res.json({
      admin,
      show,
      theme: { key: theme.key, title: theme.title, description: theme.description, isPublished: theme.isPublished, pyq: theme.pyq },
      pyqMix,
      topics: topics.map((t) => shapeTopic(applyShow({ ...t, ...pyqInfo[String(t._id)] }, show), { admin })),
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
    const brand = brandOf(req);
    const { admin } = await loadVisibleTheme(req.userId, t.themeKey, req.subject, brand);
    const show = await getShow(req.subject, brand);
    if (!(await EconomyTopic.exists({ $and: [{ _id: t._id }, await contentFilter(show, { admin })] }))) return res.status(404).json({ error: 'Topic not found' });
    const pyqInfo = await pyqInfoFor([t._id]);
    res.json({ topic: shapeTopic(applyShow({ ...t, ...pyqInfo[String(t._id)] }, show), { admin }) });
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
    const brand = brandOf(req);
    await loadVisibleTheme(req.userId, t.themeKey, req.subject, brand);
    if (!(await getShow(req.subject, brand)).pyqs) return res.json({ pyqs: [] });
    const qs = await QuizQuestion.find({ econTopics: t._id }).lean();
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
    const q = await QuizQuestion.findOne({ _id: req.params.id, 'econTopics.0': { $exists: true } })
      .select('correctKey whyCorrect econTopics').lean();
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const brand = brandOf(req);
    const { themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const ok = await EconomyTopic.exists({ _id: { $in: q.econTopics }, hidden: false, themeKey: { $in: themes.map((th) => th.key) } });
    if (!ok || !(await getShow(req.subject, brand)).pyqs) return res.status(404).json({ error: 'Question not found' });
    const key = String(req.body?.key || '').toUpperCase();
    res.json({ correct: key === q.correctKey, correctKey: q.correctKey, whyCorrect: q.whyCorrect || '' });
  } catch (err) {
    sendError(res, err, 'Failed to check answer');
  }
};

// GET /themes/:key/pyqs
export const getThemePyqs = async (req, res) => {
  try {
    const brand = brandOf(req);
    const { theme } = await loadVisibleTheme(req.userId, req.params.key, req.subject, brand);
    const show = await getShow(req.subject, brand);
    let linked = null;
    if (show.pyqs && theme.pyq?.subject && theme.pyq?.topics?.length) {
      const rows = await QuizQuestion.aggregate([
        { $match: { subject: theme.pyq.subject, topic: { $in: theme.pyq.topics } } },
        { $group: { _id: '$topic', n: { $sum: 1 } } },
      ]);
      linked = {
        subject: theme.pyq.subject,
        topics: theme.pyq.topics.map((t) => ({ topic: t, count: rows.find((r) => r._id === t)?.n || 0 })).filter((t) => t.count),
      };
    }
    const tagged = !show.pyqConnect ? [] : await EconomyTopic.find({ themeKey: theme.key, hidden: false, 'pyqTags.0': { $exists: true } })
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
    const brand = brandOf(req);
    const { admin, themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const rx = new RegExp(escapeRegex(q), 'i');
    const show = await getShow(req.subject, brand);
    const hits = await EconomyTopic.find({
      themeKey: { $in: themes.map((t) => t.key) },
      hidden: false,
      $and: [await contentFilter(show, { admin })],
      $or: [
        { title: rx },
        { 'blocks.spans.t': rx },
        { 'blocks.cells.spans.t': rx },
        { pyqTags: rx },
        { additionalFacts: rx, ...(admin ? {} : { extrasStatus: 'published' }) },
        { research: rx, ...(admin ? {} : { extrasStatus: 'published' }) },
        { facts: rx, ...(admin ? {} : { extrasStatus: 'published' }) },
      ],
    }).sort({ order: 1 }).limit(show.notes ? 60 : 300).select('themeKey title number source blocks pyqTags additionalFacts research facts').lean();
    // a match inside a hidden part must not show up
    const lineOf = (b) => (b.cells?.length ? b.cells.map((c) => c.spans.map((s) => s.t || '').join('')).join(' · ') : b.spans.map((s) => s.t || '').join(''));
    const rows = hits.map((t) => applyShow(t, show)).map((t) => ({
      ...t,
      lines: [
        ...t.blocks.map(lineOf),
        ...(t.facts || []),
        ...(t.additionalFacts || '').replace(/\*\*/g, '').split('\n'),
        ...(t.research || '').replace(/\*\*/g, '').split('\n'),
      ],
    })).filter((t) => rx.test(t.title) || t.pyqTags.some((x) => rx.test(x)) || t.lines.some((l) => rx.test(l))).slice(0, 60);
    const titleOf = Object.fromEntries(themes.map((t) => [t.key, t.title]));
    res.json({
      admin,
      results: rows
        .map((t) => {
          const inTitle = rx.test(t.title);
          let snippet = '';
          for (const text of t.lines) {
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
    const brand = brandOf(req);
    const { admin, themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const rows = await EconomyProgress.find({
      user: req.userId,
      themeKey: { $in: themes.map((t) => t.key) },
      status: { $ne: 'mastered' },
      nextReviewAt: { $lte: new Date() },
    }).sort({ nextReviewAt: 1 }).limit(100).lean();
    const topics = await EconomyTopic.find({ _id: { $in: rows.map((r) => r.topic) }, hidden: false, $and: [await contentFilter(await getShow(req.subject, brand), { admin })] })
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
    await loadVisibleTheme(req.userId, topic.themeKey, req.subject, brandOf(req));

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
    const brand = brandOf(req);
    // only pages that hold a topic of a theme this user can see
    const { themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const ok = (await getShow(req.subject, brand)).notes && await EconomyTopic.exists({ themeKey: { $in: themes.map((t) => t.key) }, hidden: false, pages: page });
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
    const brand = brandOf(req);
    const { themes } = await visibleThemeKeys(req.userId, req.subject, brand);
    const allowed = imageFilter(key, await getShow(req.subject, brand));
    const ok = allowed && await EconomyTopic.exists({ themeKey: { $in: themes.map((t) => t.key) }, hidden: false, ...allowed });
    if (!ok) return res.status(404).json({ error: 'Image not found' });
    const obj = await r2Client.send(new GetObjectCommand({ Bucket: process.env.R2_BUCKET_NAME, Key: imageStorageKey(subjectOf(req).key, key) }));
    res.setHeader('Content-Type', imageType(key));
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
    const brand = brandOf(req);
    const subj = subjectOf(req);
    await seedThemes(req.subject, brand, subj);
    const keys = themeKeysOf(req);
    const [themes, counts, extras, pdf] = await Promise.all([
      EconomyTheme.find(themeSubjectFilter(req.subject, brand)).sort({ order: 1 }).lean(),
      EconomyTopic.aggregate([{ $match: { themeKey: { $in: keys } } }, { $group: { _id: { theme: '$themeKey', hidden: '$hidden' }, n: { $sum: 1 } } }]),
      EconomyTopic.aggregate([{ $match: { hidden: false, themeKey: { $in: keys } } }, { $group: { _id: { theme: '$themeKey', st: '$extrasStatus' }, n: { $sum: 1 } } }]),
      SiteFile.findOne({ key: subj.sourcePdfKey }).lean(),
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
      geminiReady: isGeminiConfigured(),
      uploadJob: getUploadJob(scopeOf(req)),
      subject: {
        key: subj.key,
        title: subj.title,
        brand,
        brandTitle: subj.brandTitle || subj.title,
        isDynamic: !!subj.isDynamic,
        pyqSubject: pyqSubjectOf(req),
        hasPyqBank: true,
      },
    });
  } catch (err) {
    sendError(res, err, 'Failed to load status');
  }
};

// GET /admin/visibility — the parts, whether each is shown, how many topics have it, and how many
// topics students would see with the current switches
export const adminVisibility = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const brand = brandOf(req);
    const show = req.method === 'PUT' ? await setShow(subjectOf(req).key, req.body, brand) : await getShow(req.subject, brand);
    const base = { themeKey: { $in: themeKeysOf(req) }, hidden: false };
    const has = {
      notes: { blocks: { $elemMatch: { box: { $nin: ['trap', 'value', 'pyq'] } } } },
      trap: { 'blocks.box': 'trap' },
      value: { 'blocks.box': 'value' },
      answer: { answer: { $ne: null } },
      depth: { 'facts.0': { $exists: true } },
      additionalFacts: { additionalFacts: { $nin: ['', null] } },
      peripheral: { research: { $nin: ['', null] } },
      pyqConnect: { $or: [{ 'blocks.box': 'pyq' }, { 'pyqTags.0': { $exists: true } }] },
      pyqs: { _id: { $in: await QuizQuestion.distinct('econTopics') } },
    };
    const [total, visible, ...counts] = await Promise.all([
      EconomyTopic.countDocuments(base),
      EconomyTopic.countDocuments({ ...base, ...(await contentFilter(show)) }),
      ...PARTS.map((p) => EconomyTopic.countDocuments({ ...base, ...has[p.key] })),
    ]);
    res.json({ total, visible, parts: PARTS.map((p, i) => ({ ...p, on: show[p.key], topics: counts[i] })) });
  } catch (err) {
    sendError(res, err, 'Failed to load the show / hide settings');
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
      filter.$or = [{ title: rx }, { 'blocks.spans.t': rx }, { 'blocks.cells.spans.t': rx }, { sourceTheme: rx }];
    }
    const topics = await EconomyTopic.find(filter).sort({ order: 1 }).limit(1000).lean();
    res.json({ topics: topics.map((t) => ({ ...shapeTopic(t, { admin: true }), hidden: t.hidden, editedAt: t.editedAt, importKey: t.importKey })) });
  } catch (err) {
    sendError(res, err, 'Failed to load topics');
  }
};

const cleanEditedSpans = (spans) => (Array.isArray(spans) ? spans : []).slice(0, 200).map((s) => {
  const o = { t: typeof s?.t === 'string' ? s.t.slice(0, 4000) : '' };
  if (s?.b) o.b = 1;
  if (['g', 'c', 'y'].includes(s?.hl)) o.hl = s.hl;
  if (['ok', 'no'].includes(s?.m)) { o.m = s.m; o.t = ''; }
  return o;
}).filter((s) => s.t || s.m);

const cleanEditedBlocks = (blocks) => (Array.isArray(blocks) ? blocks : []).slice(0, 300).map((b) => ({
  level: Math.max(0, Math.min(3, Number(b?.level) || 0)),
  glyph: typeof b?.glyph === 'string' ? b.glyph.slice(0, 4) : null,
  heading: !!b?.heading,
  spans: cleanEditedSpans(b?.spans),
  ...blockExtras(b, cleanEditedSpans),
})).filter((b) => b.spans.length || b.cells);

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
    if (typeof b.additionalFacts === 'string') t.additionalFacts = clip(b.additionalFacts, 4000);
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
    if (!t || !themeKeysOf(req).includes(t.themeKey)) return res.status(404).json({ error: 'Topic not found' });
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
    await seedThemes(req.subject, brandOf(req), subjectOf(req));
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
      brand: brandOf(req),
      subjectObj: subjectOf(req),
      mode: req.query.mode === 'replace' ? 'replace' : 'merge',
      overwriteEdited: req.query.overwriteEdited === 'true',
      dryRun: req.query.dryRun === 'true',
    });
    res.json({ ...report, indexMap: undefined, errors: report.errors.slice(0, 100), dryRun: req.query.dryRun === 'true' });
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
      const key = `${subjectOf(req).key}${brandOf(req) === DEFAULT_BRAND ? '' : `-${brandOf(req)}`}-master/source-${Date.now()}.pdf`;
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

// ---------------------------------------------------------------- admin: direct .docx upload + Gemini build

// POST /admin/upload-docx  (multipart: notes, peripheral, pyqsArranged, pyqsCompilation)
export const adminUploadDocxBundle = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const f = req.files || {};
    const files = {
      notesPath: f.notes?.[0]?.path || null,
      peripheralPath: f.peripheral?.[0]?.path || null,
      pyqsArrangedPath: f.pyqsArranged?.[0]?.path || null,
      pyqsCompilationPath: f.pyqsCompilation?.[0]?.path || null,
    };
    const b = req.body || {};
    const bool = (v, def = false) => (v === undefined ? def : v === true || v === 'true' || v === '1' || v === 'on');
    const job = await startMasterUploadJob({
      subjectKey: subjectOf(req).key,
      brand: brandOf(req),
      files,
      options: {
        mode: b.mode === 'replace' ? 'replace' : 'merge',
        overwriteEdited: bool(b.overwriteEdited, false),
        overwriteExtras: bool(b.overwriteExtras, false),
        autoPublishThemes: bool(b.autoPublishThemes, false),
        useGeminiPyqs: bool(b.useGeminiPyqs, true),
        useGeminiFallback: bool(b.useGeminiFallback, true),
        useGeminiExtras: bool(b.useGeminiExtras, false),
      },
    });
    res.status(202).json({ job });
  } catch (err) {
    // Clean up multer temp files on sync validation error
    const all = Object.values(req.files || {}).flat();
    for (const file of all) fs.unlink(file.path).catch(() => {});
    sendError(res, err, 'Failed to start upload job');
  }
};

// GET /admin/upload-docx
export const adminGetUploadDocxStatus = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ job: getUploadJob(scopeOf(req)), geminiReady: isGeminiConfigured() });
};

// POST /admin/upload-docx/stop
export const adminStopUploadDocx = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ stopping: stopUploadJob(scopeOf(req)) });
};

// ---------------------------------------------------------------- admin: PYQ placement

const placementSummary = async (pyqSubject, brandTopicIds = null) => {
  if (brandTopicIds) {
    const [total, placed, admin] = await Promise.all([
      QuizQuestion.countDocuments({ subject: pyqSubject }),
      QuizQuestion.countDocuments({ subject: pyqSubject, econTopics: { $in: brandTopicIds } }),
      QuizQuestion.countDocuments({ subject: pyqSubject, econTopics: { $in: brandTopicIds }, 'econTag.by': 'admin' }),
    ]);
    return { total, placed, untagged: total - placed, unplaced: 0, byAdmin: admin };
  }
  const [total, placed, untagged, admin] = await Promise.all([
    QuizQuestion.countDocuments({ subject: pyqSubject }),
    QuizQuestion.countDocuments({ subject: pyqSubject, 'econTopics.0': { $exists: true } }),
    QuizQuestion.countDocuments({ subject: pyqSubject, 'econTag.by': null }),
    QuizQuestion.countDocuments({ subject: pyqSubject, 'econTag.by': 'admin' }),
  ]);
  return { total, placed, untagged, unplaced: total - placed - untagged, byAdmin: admin };
};

// GET /admin/pyqs?status=placed|unplaced|untagged|low|admin&section=&q=
export const adminListPyqs = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const pyqSubject = pyqSubjectOf(req);
    const keys = themeKeysOf(req);
    const keySet = new Set(keys);
    const brandTopicIds = (await EconomyTopic.find({ themeKey: { $in: keys } }).select('_id').lean()).map((t) => t._id);
    const isCustomBrand = brandOf(req) !== DEFAULT_BRAND;
    const filter = { subject: pyqSubject };
    const st = req.query.status;
    if (st === 'placed') filter.econTopics = { $in: brandTopicIds };
    else if (st === 'unplaced') Object.assign(filter, isCustomBrand ? { econTopics: { $nin: brandTopicIds } } : { 'econTopics.0': { $exists: false }, 'econTag.by': { $ne: null } });
    else if (st === 'untagged') Object.assign(filter, isCustomBrand ? { econTopics: { $nin: brandTopicIds } } : { 'econTag.by': null });
    else if (st === 'low') Object.assign(filter, { 'econTag.by': 'ai', 'econTag.confidence': { $lt: 0.75 }, ...(isCustomBrand ? { econTopics: { $in: brandTopicIds } } : {}) });
    else if (st === 'admin') Object.assign(filter, { 'econTag.by': 'admin', ...(isCustomBrand ? { econTopics: { $in: brandTopicIds } } : {}) });
    if (typeof req.query.section === 'string' && req.query.section) filter.topic = req.query.section;
    const q = clip(req.query.q, 100);
    if (q) {
      const rx = new RegExp(escapeRegex(q), 'i');
      filter.$or = [{ questionText: rx }, { statements: rx }, { examSource: rx }, { sourceRef: rx }];
    }
    const [qs, sections] = await Promise.all([
      QuizQuestion.find(filter).sort({ seq: 1 }).limit(500).lean(),
      QuizQuestion.distinct('topic', { subject: pyqSubject }),
    ]);
    const topicIds = [...new Set(qs.flatMap((x) => x.econTopics.map(String)))];
    const topics = await EconomyTopic.find({ _id: { $in: topicIds }, themeKey: { $in: keys } }).select('themeKey title source number').lean();
    const byId = Object.fromEntries(topics.map((t) => [String(t._id), t]));
    res.json({
      pyqSubject,
      summary: await placementSummary(pyqSubject, isCustomBrand ? brandTopicIds : null),
      sections,
      pyqs: qs.map((x) => ({
        ...shapePyq(x),
        section: x.topic,
        sourceRef: x.sourceRef,
        correctKey: x.correctKey,
        econTag: x.econTag,
        topics: x.econTopics.map((id) => byId[String(id)]).filter((t) => t && keySet.has(t.themeKey)),
      })),
    });
  } catch (err) {
    sendError(res, err, 'Failed to load PYQs');
  }
};

// PATCH /admin/pyqs/:id { topicIds } — replaces only this subject+brand's topic links on the PYQ
export const adminPlacePyq = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    if (!isId(req.params.id)) return res.status(404).json({ error: 'Question not found' });
    const pyqSubject = pyqSubjectOf(req);
    const keys = themeKeysOf(req);
    const q = await QuizQuestion.findOne({ _id: req.params.id, subject: pyqSubject });
    if (!q) return res.status(404).json({ error: 'Question not found' });
    const ids = (Array.isArray(req.body?.topicIds) ? req.body.topicIds : []).filter(isId).slice(0, 10);
    const [found, existingScoped] = await Promise.all([
      EconomyTopic.find({ _id: { $in: ids }, themeKey: { $in: keys } }).select('_id themeKey title source number').lean(),
      EconomyTopic.find({ _id: { $in: q.econTopics || [] }, themeKey: { $in: keys } }).select('_id').lean(),
    ]);
    const scopedSet = new Set(existingScoped.map((t) => String(t._id)));
    const otherBrandIds = (q.econTopics || []).map(String).filter((id) => !scopedSet.has(id));
    q.econTopics = [...new Set([...otherBrandIds, ...found.map((t) => String(t._id))])];
    q.econTag = { by: 'admin', confidence: null, at: new Date() };
    await q.save();
    res.json({ pyq: { _id: q._id, econTag: q.econTag, topics: found } });
  } catch (err) {
    sendError(res, err, 'Failed to place PYQ');
  }
};

// POST /admin/pyq-tagging { retag, limit, includeEmpty }
export const adminStartPyqTagging = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    try { assertAiConfigured({ provider: 'gemini' }); } catch (e) { return res.status(503).json({ error: e.message }); }
    const limit = Math.max(0, Math.min(1000, parseInt(req.body?.limit, 10) || 0));
    const subject = subjectOf(req);
    const job = await startPyqTagJob({
      subjectKey: scopeOf(req),
      pyqSubject: pyqSubjectOf(req),
      themeKeys: themeKeysOf(req),
      subjectTitle: subject.title,
      retag: !!req.body?.retag,
      includeEmpty: !!req.body?.includeEmpty,
      limit,
      forceGemini: true,
      preserveOtherBrands: true,
    });
    res.json({ job, model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'Failed to start tagging');
  }
};

// POST /admin/pyq-tagging/stop
export const adminStopPyqTagging = async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  res.json({ stopping: stopPyqTagJob(scopeOf(req)) });
};

// GET /admin/pyq-tagging
export const adminPyqTaggingStatus = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const isCustomBrand = brandOf(req) !== DEFAULT_BRAND;
    const brandTopicIds = isCustomBrand
      ? (await EconomyTopic.find({ themeKey: { $in: themeKeysOf(req) } }).select('_id').lean()).map((t) => t._id)
      : null;
    res.json({ job: getPyqTagJob(scopeOf(req)), summary: await placementSummary(pyqSubjectOf(req), brandTopicIds), model: getActiveModelLabel() });
  } catch (err) {
    sendError(res, err, 'Failed to load tagging status');
  }
};

// ---------------------------------------------------------------- Master File hub

// GET /api/master/subjects — the hub's cards: every subject (built-in + admin-created) with its
// brand Master Files, published chapters, topic count and my progress.
// Admins also see subjects and brands with nothing published yet.
export const listMasterSubjects = async (req, res) => {
  try {
    const admin = await isAdminUser(req.userId);
    const userId = new mongoose.Types.ObjectId(req.userId);
    const allSubjects = await getAllSubjectsWithBrands();
    const out = await Promise.all(allSubjects.map(async (s) => {
      const brandStats = await Promise.all(s.brands.map(async (b) => {
        const themes = await EconomyTheme.find({ ...themeSubjectFilter(s.key, b.brand), ...(admin ? {} : { isPublished: true }) }).select('key isPublished').lean();
        const keys = themes.map((t) => t.key);
        const content = await contentFilter(await getShow(s.key, b.brand), { admin });
        const [topicCount, done, due] = await Promise.all([
          keys.length ? EconomyTopic.countDocuments({ themeKey: { $in: keys }, hidden: false, ...content }) : 0,
          keys.length ? EconomyProgress.countDocuments({ user: userId, themeKey: { $in: keys } }) : 0,
          keys.length ? EconomyProgress.countDocuments({ user: userId, themeKey: { $in: keys }, status: { $ne: 'mastered' }, nextReviewAt: { $lte: new Date() } }) : 0,
        ]);
        return {
          key: b.brand,
          title: b.brandTitle || s.title,
          blurb: b.brandBlurb || '',
          color: b.brandColor || s.color || '',
          isDefault: b.brand === DEFAULT_BRAND,
          themeCount: themes.length,
          publishedCount: themes.filter((t) => t.isPublished).length,
          topicCount,
          done,
          due,
        };
      }));
      const visibleBrands = admin ? brandStats : brandStats.filter((b) => b.topicCount > 0);
      const totals = visibleBrands.reduce((a, b) => ({
        themeCount: a.themeCount + b.themeCount,
        publishedCount: a.publishedCount + b.publishedCount,
        topicCount: a.topicCount + b.topicCount,
        done: a.done + b.done,
        due: a.due + b.due,
      }), { themeCount: 0, publishedCount: 0, topicCount: 0, done: 0, due: 0 });
      return {
        key: s.key,
        title: s.title,
        blurb: s.blurb || '',
        color: s.color || '',
        isDynamic: !!s.isDynamic,
        brandCount: visibleBrands.length,
        brands: visibleBrands,
        ...totals,
      };
    }));
    // ?topic=<id>: which subject + brand a topic is in (My Notes reopens a topic by id alone)
    let topicSubject = null;
    let topicBrand = null;
    if (isId(req.query.topic)) {
      const t = await EconomyTopic.findById(req.query.topic).select('themeKey').lean();
      if (t) {
        for (const s of allSubjects) {
          const hit = s.brands.find((b) => b.themes.some((th) => th.key === t.themeKey));
          if (hit) { topicSubject = s.key; topicBrand = hit.brand; break; }
        }
      }
    }
    res.json({ admin, topicSubject, topicBrand, subjects: admin ? out : out.filter((s) => s.brands.length > 0) });
  } catch (err) {
    sendError(res, err, 'Failed to load Master Files');
  }
};

// POST /api/master/subjects — admin creates a new subject for the Master File hub
export const adminCreateMasterSubject = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const created = await createDynamicSubject({
      title: req.body?.title,
      key: req.body?.key,
      blurb: req.body?.blurb,
      color: req.body?.color,
    });
    res.status(201).json({
      subject: {
        key: created.key,
        title: created.title,
        blurb: created.blurb,
        color: created.color,
        isDynamic: true,
        brandCount: 1,
        brands: [{
          key: DEFAULT_BRAND,
          title: created.title,
          blurb: created.blurb,
          color: created.color,
          isDefault: true,
          themeCount: created.themes.length,
          publishedCount: 0,
          topicCount: 0,
          done: 0,
          due: 0,
        }],
        themeCount: created.themes.length,
        publishedCount: 0,
        topicCount: 0,
        done: 0,
        due: 0,
      },
    });
  } catch (err) {
    sendError(res, err, 'Failed to create subject');
  }
};

// POST /api/master/:subject/brands — admin creates a coaching-brand Master File inside a subject
export const adminCreateMasterBrand = async (req, res) => {
  try {
    if (!(await adminOnly(req, res))) return;
    const created = await createMasterBrand(req.params.subject, {
      title: req.body?.title,
      key: req.body?.key,
      blurb: req.body?.blurb,
      color: req.body?.color,
    });
    res.status(201).json({
      brand: {
        key: created.brand,
        title: created.brandTitle,
        blurb: created.brandBlurb,
        color: created.brandColor,
        isDefault: false,
        themeCount: 0,
        publishedCount: 0,
        topicCount: 0,
        done: 0,
        due: 0,
      },
    });
  } catch (err) {
    sendError(res, err, 'Failed to create brand Master File');
  }
};
