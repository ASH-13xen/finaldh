import mongoose from 'mongoose';
import McqQuestion from '../models/McqQuestion.js';
import McqAttempt from '../models/McqAttempt.js';
import { communityView, statsTargetId } from './mcqLearning.js';
import { FORMAT_LABELS, EXAM_NAMES } from './mcqDocx.js';

// The analysis added with the Word-file overhaul (on top of the original topic / difficulty / time /
// confidence / DII analysis in getAttemptResult). Each block says when it has too little data, so
// the page can hide it instead of showing empty charts.

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
const r2 = (n) => Math.round(n * 100) / 100;
const outcome = (r) => (r.selectedOption === null || r.selectedOption === undefined ? 'skipped' : r.isCorrect ? 'correct' : 'wrong');

function tally(rows, keyOf) {
  const map = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    if (key === null || key === undefined || key === '') continue;
    if (!map.has(key)) map.set(key, { key, correct: 0, wrong: 0, skipped: 0, time: 0, marks: 0 });
    const t = map.get(key);
    t[outcome(r)] += 1;
    t.time += r.timeSpentSeconds || 0;
    t.marks += r.marksAwarded || 0;
  }
  return [...map.values()].map((t) => {
    const total = t.correct + t.wrong + t.skipped;
    return { ...t, total, attempted: t.correct + t.wrong, accuracy: pct(t.correct, t.correct + t.wrong), avgTime: total ? Math.round(t.time / total) : 0, marks: r2(t.marks) };
  });
}

const yearBand = (y) => {
  if (!y) return null;
  if (y <= 2005) return 'Up to 2005';
  if (y <= 2010) return '2006–2010';
  if (y <= 2015) return '2011–2015';
  if (y <= 2020) return '2016–2020';
  return '2021 onwards';
};
const YEAR_ORDER = ['Up to 2005', '2006–2010', '2011–2015', '2016–2020', '2021 onwards'];

export async function buildResultExtras({ attempt, test, rankAgg }) {
  const responses = attempt.responses;
  const n = responses.length;

  // Community numbers for every question in the attempt (pooled on the bank question when copied)
  const statDocs = await McqQuestion.find({ _id: { $in: responses.map((r) => statsTargetId(r)) } }).select('stats').lean();
  const statsById = new Map(statDocs.map((d) => [String(d._id), d.stats]));
  const communityByOrder = new Map(responses.map((r) => [r.order, communityView(statsById.get(String(statsTargetId(r))))]));

  // --- Subtopic drill-down (topic › subtopic) ---
  const subtopicRows = tally(responses, (r) => {
    const t = r.tags?.[0];
    return t?.title ? `${t.section}\u0000${t.title}` : null;
  }).map((row) => {
    const [topic, subtopic] = row.key.split('\u0000');
    return { topic, subtopic, ...row, key: undefined };
  }).sort((a, b) => (a.accuracy ?? -1) - (b.accuracy ?? -1));

  // --- Community difficulty: easy misses and tough wins ---
  const banded = responses.map((r) => ({ r, c: communityByOrder.get(r.order) })).filter((x) => x.c?.enough);
  const band = (c) => (c.correctPct >= 70 ? 'Easy for most' : c.correctPct <= 40 ? 'Tough for most' : 'Moderate');
  const communityDifficulty = {
    available: banded.length >= Math.min(10, Math.ceil(n / 3)),
    coverage: banded.length,
    bands: ['Easy for most', 'Moderate', 'Tough for most'].map((b) => {
      const rows = banded.filter((x) => band(x.c) === b).map((x) => x.r);
      const t = tally(rows, () => b)[0];
      return t ? { band: b, total: t.total, correct: t.correct, wrong: t.wrong, skipped: t.skipped, accuracy: t.accuracy } : { band: b, total: 0, correct: 0, wrong: 0, skipped: 0, accuracy: null };
    }),
    easyMisses: banded.filter((x) => x.c.correctPct >= 70 && outcome(x.r) !== 'correct').map((x) => ({ order: x.r.order, communityPct: x.c.correctPct, outcome: outcome(x.r) })),
    toughWins: banded.filter((x) => x.c.correctPct <= 40 && outcome(x.r) === 'correct').map((x) => ({ order: x.r.order, communityPct: x.c.correctPct })),
    skippedButEasy: banded.filter((x) => x.c.correctPct >= 70 && outcome(x.r) === 'skipped').length
  };

  // --- Attempt strategy: when is answering worth it? ---
  const avgMax = n ? responses.reduce((s, r) => s + r.maxMarks, 0) / n : 2;
  const avgNeg = n ? responses.reduce((s, r) => s + r.negativeMarks, 0) / n : 0.66;
  const breakEven = avgMax + avgNeg > 0 ? avgNeg / (avgMax + avgNeg) : 0.25; // accuracy at which an attempt is worth 0
  const attempted = responses.filter((r) => outcome(r) !== 'skipped');
  const acc = attempted.length ? attempted.filter((r) => r.isCorrect).length / attempted.length : null;
  const byConfidence = ['sure', 'elimination', 'guess'].map((tag) => {
    const rows = attempted.filter((r) => r.confidenceTag === tag);
    const correct = rows.filter((r) => r.isCorrect).length;
    const a = rows.length ? correct / rows.length : null;
    return { tag, count: rows.length, accuracy: a === null ? null : Math.round(a * 1000) / 10, netMarks: r2(rows.reduce((s, r) => s + (r.marksAwarded || 0), 0)), worthIt: a === null ? null : a > breakEven };
  });
  const attemptStrategy = {
    breakEvenAccuracy: Math.round(breakEven * 1000) / 10,
    yourAccuracy: acc === null ? null : Math.round(acc * 1000) / 10,
    netMarksPerAttempt: acc === null ? null : r2(acc * avgMax - (1 - acc) * avgNeg),
    attemptRate: pct(attempted.length, n),
    byConfidence,
    advice: acc === null
      ? 'You did not answer any question, so there is nothing to judge yet.'
      : acc > breakEven + 0.25
        ? `At ${Math.round(acc * 100)}% accuracy every attempt earns about ${r2(acc * avgMax - (1 - acc) * avgNeg)} marks on average. You can afford to attempt more - an answer is worth giving once you can rule out even one option.`
        : acc > breakEven
          ? `Your attempts are paying off, but only just (${Math.round(acc * 100)}% vs the ${Math.round(breakEven * 100)}% break-even). Attempt when you can eliminate two options; skip pure guesses.`
          : `At ${Math.round(acc * 100)}% accuracy your attempts are losing marks overall (break-even is ${Math.round(breakEven * 100)}%). Attempt fewer questions and only when you can eliminate at least two options.`
  };

  // --- Question formats, exams and years ---
  const formatBreakdown = tally(responses, (r) => r.format || null)
    .map((t) => ({ format: t.key, label: FORMAT_LABELS[t.key] || t.key, ...t, key: undefined }))
    .sort((a, b) => b.total - a.total);
  const sourceBreakdown = tally(responses, (r) => (r.sourceExam && r.sourceExam !== 'Other' ? (EXAM_NAMES[r.sourceExam] || r.sourceExam) : null))
    .map((t) => ({ exam: t.key, ...t, key: undefined }))
    .sort((a, b) => b.total - a.total);
  const yearBreakdown = tally(responses, (r) => yearBand(r.sourceYear))
    .map((t) => ({ years: t.key, ...t, key: undefined }))
    .sort((a, b) => YEAR_ORDER.indexOf(a.years) - YEAR_ORDER.indexOf(b.years));

  // --- Your time vs everyone's ---
  const timed = responses.map((r) => ({ r, c: communityByOrder.get(r.order) })).filter((x) => x.c?.enough && x.c.avgSeconds && x.r.timeSpentSeconds > 0);
  const timeVsCommunity = {
    available: timed.length >= 5,
    questions: timed.length,
    yourAvg: timed.length ? Math.round(timed.reduce((s, x) => s + x.r.timeSpentSeconds, 0) / timed.length) : null,
    othersAvg: timed.length ? Math.round(timed.reduce((s, x) => s + x.c.avgSeconds, 0) / timed.length) : null,
    muchSlower: timed.filter((x) => x.r.timeSpentSeconds > 1.5 * x.c.avgSeconds).map((x) => x.r.order),
    muchFaster: timed.filter((x) => x.r.timeSpentSeconds < 0.5 * x.c.avgSeconds && outcome(x.r) === 'wrong').map((x) => x.r.order)
  };

  // --- Option habits: do you lean on one letter? ---
  const chosen = { A: 0, B: 0, C: 0, D: 0 };
  const keys = { A: 0, B: 0, C: 0, D: 0 };
  for (const r of responses) {
    if (r.selectedOption && chosen[r.selectedOption] !== undefined) chosen[r.selectedOption] += 1;
    if (keys[r.correctOption] !== undefined) keys[r.correctOption] += 1;
  }
  const answeredCount = Object.values(chosen).reduce((a, b) => a + b, 0);
  const optionHabits = {
    available: answeredCount >= 20,
    yourPicks: Object.fromEntries(Object.entries(chosen).map(([k, v]) => [k, pct(v, answeredCount)])),
    answerKey: Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, pct(v, n)]))
  };

  // --- Mistake log (the student's own reasons) ---
  const mistakeTags = { concept: 0, silly: 0, guess: 0, time: 0, misread: 0 };
  let untagged = 0;
  for (const r of responses) {
    if (outcome(r) !== 'wrong') continue;
    if (r.mistakeTag && mistakeTags[r.mistakeTag] !== undefined) mistakeTags[r.mistakeTag] += 1;
    else untagged += 1;
  }

  // --- You vs average vs topper (ranked tests only) ---
  let peers = null;
  if (rankAgg?.length && attempt.test) {
    const best = rankAgg.map((r) => r.bestMarks);
    const avg = best.reduce((a, b) => a + b, 0) / best.length;
    const topicAvg = await McqAttempt.aggregate([
      { $match: { test: new mongoose.Types.ObjectId(String(attempt.test)), status: { $in: ['submitted', 'auto-submitted'] }, mode: { $ne: 'practice' }, source: { $in: ['test', null] } } },
      { $sort: { submittedAt: 1 } },
      { $group: { _id: '$user', first: { $first: '$responses' } } },
      { $unwind: '$first' },
      { $project: { topic: { $ifNull: [{ $arrayElemAt: ['$first.tags.section', 0] }, 'Untagged'] }, sel: '$first.selectedOption', ok: '$first.isCorrect' } },
      { $group: { _id: '$topic', attempted: { $sum: { $cond: [{ $ne: ['$sel', null] }, 1, 0] } }, correct: { $sum: { $cond: ['$ok', 1, 0] } } } }
    ]);
    peers = {
      participants: rankAgg.length,
      you: attempt.totalMarksObtained,
      average: r2(avg),
      topper: r2(Math.max(...best)),
      topicAverages: topicAvg.map((t) => ({ topic: t._id, accuracy: pct(t.correct, t.attempted) }))
    };
  }

  // --- Cutoff gap ---
  let cutoff = null;
  if (test?.expectedCutoff != null && Number.isFinite(test.expectedCutoff)) {
    const gap = r2(attempt.totalMarksObtained - test.expectedCutoff);
    cutoff = {
      expected: test.expectedCutoff,
      score: attempt.totalMarksObtained,
      gap,
      cleared: gap >= 0,
      moreCorrectNeeded: gap >= 0 ? 0 : Math.ceil(-gap / avgMax),
      // turning a wrong answer into a skip saves the negative mark; into a right answer adds both
      wrongToFix: gap >= 0 ? 0 : Math.ceil(-gap / (avgMax + avgNeg))
    };
  }

  // --- Trend across this subject's tests ---
  const trendRows = await McqAttempt.find({
    user: attempt.user,
    subject: attempt.subject,
    status: { $in: ['submitted', 'auto-submitted'] },
    source: attempt.source && attempt.source !== 'test' ? attempt.source : { $in: ['test', null] },
    mode: attempt.mode || 'test'
  }).sort({ submittedAt: -1 }).limit(10).populate('test', 'title').select('-responses').lean();
  const trend = trendRows.reverse().map((a) => ({
    attemptId: a._id,
    title: a.test?.title || a.scope?.label || 'Session',
    submittedAt: a.submittedAt,
    score: a.totalMarksObtained,
    totalMarks: a.totalMaxMarks,
    accuracy: a.accuracyPercent,
    current: String(a._id) === String(attempt._id)
  }));

  return {
    subtopicBreakdown: subtopicRows,
    communityDifficulty,
    attemptStrategy,
    formatBreakdown,
    sourceBreakdown,
    yearBreakdown,
    timeVsCommunity,
    optionHabits,
    mistakeLog: { ...mistakeTags, untagged },
    peers,
    cutoff,
    trend,
    communityByOrder
  };
}
