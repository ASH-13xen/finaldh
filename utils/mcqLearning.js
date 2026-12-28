import McqQuestion from '../models/McqQuestion.js';
import McqAttempt from '../models/McqAttempt.js';
import McqPracticeItem, { REVIEW_DAYS } from '../models/McqPracticeItem.js';
import McqPracticeDay from '../models/McqPracticeDay.js';
import McqSubtopicMastery from '../models/McqSubtopicMastery.js';

// Everything a finished answer teaches us:
//  - community stats on the question ("how others answered", community difficulty) - counted once per
//    student, from their FIRST answer, so repeat practice can't skew them;
//  - the student's own memory of each question-bank question (new / mistake / due for revision);
//  - the daily activity log behind the streak.

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_COMMUNITY_SECONDS = 600; // longer than 10 minutes on one question = the tab was left open

// 'YYYY-MM-DD' in India time
export const istDay = (date = new Date()) => new Date(date.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);

export const statsTargetId = (response) => response.bankQuestion || response.question;

export const isBankSession = (attempt) => attempt.source === 'bank' || attempt.source === 'mastery';

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

// What students are shown about how everyone else did. Hidden below 5 answers - too few to mean anything.
export const MIN_COMMUNITY = 5;
export function communityView(stats) {
  const attempts = stats?.attempts || 0;
  if (attempts < MIN_COMMUNITY) return { attempts, enough: false };
  return {
    attempts,
    enough: true,
    correctPct: pct(stats.correct, attempts),
    options: { A: pct(stats.A || 0, attempts), B: pct(stats.B || 0, attempts), C: pct(stats.C || 0, attempts), D: pct(stats.D || 0, attempts) },
    avgSeconds: stats.timeCount > 0 ? Math.round(stats.timeTotal / stats.timeCount) : null
  };
}

// Difficulty from how everyone did, once enough people have answered; otherwise whatever was set.
export function difficultyFromStats(stats, fallback = 'Medium') {
  const attempts = stats?.attempts || 0;
  if (attempts < 20) return fallback;
  const rate = stats.correct / attempts;
  if (rate >= 0.7) return 'Easy';
  if (rate <= 0.4) return 'Hard';
  return 'Medium';
}

async function addCommunity(responses) {
  const ops = [];
  for (const r of responses) {
    if (!r.selectedOption) continue;
    const inc = { 'stats.attempts': 1, [`stats.${r.selectedOption}`]: 1 };
    if (r.selectedOption === r.correctOption) inc['stats.correct'] = 1;
    const t = Number(r.timeSpentSeconds) || 0;
    if (t > 0 && t <= MAX_COMMUNITY_SECONDS) { inc['stats.timeTotal'] = t; inc['stats.timeCount'] = 1; }
    ops.push({ updateOne: { filter: { _id: statsTargetId(r) }, update: { $inc: inc } } });
  }
  if (ops.length) await McqQuestion.bulkWrite(ops, { ordered: false });
}

// Records answers from an Abhyas session (practice or mastery test) into the student's memory, the
// community stats (first answer only) and the day log. Marks each response `recorded` - the caller saves.
export async function recordBankAnswers(attempt, responses) {
  const todo = responses.filter((r) => !r.recorded && (r.selectedOption || r.revealed));
  if (!todo.length) return;
  const ids = todo.map((r) => r.question);
  const existing = await McqPracticeItem.find({ user: attempt.user, question: { $in: ids } });
  const byId = new Map(existing.map((i) => [String(i.question), i]));

  const now = new Date();
  const ops = [];
  const firstTime = [];
  let answered = 0, correct = 0, seconds = 0;
  for (const r of todo) {
    const item = byId.get(String(r.question));
    const result = !r.selectedOption ? 'skipped' : r.selectedOption === r.correctOption ? 'correct' : 'wrong';
    const prevBox = item?.box ?? 0;
    const box = result === 'correct' ? Math.min(prevBox + (item ? 1 : 2), REVIEW_DAYS.length - 1) : 0;
    const tag = r.tags?.[0] || {};
    const set = {
      subject: attempt.subject,
      topic: tag.section || '',
      subtopic: tag.title || '',
      lastResult: result,
      lastSelected: r.selectedOption || null,
      lastAnsweredAt: now,
      box,
      nextReviewAt: new Date(now.getTime() + REVIEW_DAYS[box] * DAY_MS)
    };
    const update = { $set: set, $inc: { seen: 1, correct: result === 'correct' ? 1 : 0, totalTimeSeconds: Math.min(Number(r.timeSpentSeconds) || 0, MAX_COMMUNITY_SECONDS) } };
    if (!item) update.$setOnInsert = { firstResult: result };
    ops.push({ updateOne: { filter: { user: attempt.user, question: r.question }, update, upsert: true } });
    r.firstTime = !item;
    if (!item && r.selectedOption) firstTime.push(r);
    if (r.selectedOption) {
      answered += 1;
      if (result === 'correct') correct += 1;
      seconds += Math.min(Number(r.timeSpentSeconds) || 0, MAX_COMMUNITY_SECONDS);
    }
    r.recorded = true;
  }
  await McqPracticeItem.bulkWrite(ops, { ordered: false });
  await addCommunity(firstTime);
  if (answered) {
    await McqPracticeDay.updateOne(
      { user: attempt.user, day: istDay(now) },
      { $inc: { answered, correct, seconds } },
      { upsert: true }
    );
  }
  await noteSubtopicsMastered(attempt.user, attempt.subject, todo);
}

// Same rule as the Abhyas topic tree: 60% of the subtopic practised with 80% or more right
const isMasteredLevel = (total, seen, right) => total > 0 && seen > 0 && seen / total >= 0.6 && right / seen >= 0.8;

// Remembers the moment a subtopic first reaches "Mastered" (shown on its report card). Never moves it later.
async function noteSubtopicsMastered(userId, subject, responses) {
  try {
    const keys = new Map();
    for (const r of responses) {
      const tag = r.tags?.[0];
      if (tag?.section) keys.set(`${tag.section}\u0000${tag.title || ''}`, { topic: tag.section, subtopic: tag.title || '' });
    }
    for (const { topic, subtopic } of keys.values()) {
      if (await McqSubtopicMastery.exists({ user: userId, subject, topic, subtopic })) continue;
      const [total, items] = await Promise.all([
        McqQuestion.countDocuments({ bank: true, subject, topic, subtopic, isActive: { $ne: false } }),
        McqPracticeItem.find({ user: userId, subject, topic, subtopic }).select('lastResult').lean()
      ]);
      const right = items.filter((i) => i.lastResult === 'correct').length;
      if (isMasteredLevel(total, items.length, right)) {
        await McqSubtopicMastery.updateOne(
          { user: userId, subject, topic, subtopic },
          { $setOnInsert: { masteredAt: new Date() } },
          { upsert: true }
        );
      }
    }
  } catch (err) {
    console.error('[mcq learning] could not note mastered subtopics:', err.message);
  }
}

// Kasauti tests: the student's first finished attempt of a test feeds the community stats.
export async function recordTestAnswers(attempt) {
  if (!attempt.test || (attempt.source && attempt.source !== 'test')) return;
  const earlier = await McqAttempt.countDocuments({
    _id: { $ne: attempt._id },
    user: attempt.user,
    test: attempt.test,
    status: { $in: ['submitted', 'auto-submitted'] }
  });
  if (earlier > 0) return;
  await addCommunity(attempt.responses.filter((r) => r.selectedOption));
}

// Called once when any attempt is finalized (submit, auto-submit, sweeper).
export async function recordOnFinalize(attempt) {
  try {
    if (isBankSession(attempt)) await recordBankAnswers(attempt, attempt.responses);
    else await recordTestAnswers(attempt);
  } catch (err) {
    // Stats are a nice-to-have: never let them break a submission
    console.error('[mcq learning] could not record answers for attempt', String(attempt._id), err.message);
  }
}

// Streak = consecutive days (India time) with at least one answer, ending today or yesterday.
export async function streakFor(userId) {
  const days = await McqPracticeDay.find({ user: userId, answered: { $gt: 0 } }).sort({ day: -1 }).limit(400).select('day answered correct').lean();
  const set = new Set(days.map((d) => d.day));
  let cursor = new Date();
  if (!set.has(istDay(cursor))) cursor = new Date(cursor.getTime() - DAY_MS);
  let streak = 0;
  while (set.has(istDay(cursor))) { streak += 1; cursor = new Date(cursor.getTime() - DAY_MS); }
  const last14 = [];
  for (let i = 13; i >= 0; i--) {
    const day = istDay(new Date(Date.now() - i * DAY_MS));
    const row = days.find((d) => d.day === day);
    last14.push({ day, answered: row?.answered || 0, correct: row?.correct || 0 });
  }
  return { streak, today: last14[13].answered, last14, bestDay: days.reduce((m, d) => Math.max(m, d.answered), 0) };
}
