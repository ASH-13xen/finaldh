import McqAttempt from '../models/McqAttempt.js';
import McqAttemptQuota from '../models/McqAttemptQuota.js';
import McqQuestion from '../models/McqQuestion.js';
import McqFlag from '../models/McqFlag.js';
import McqNote from '../models/McqNote.js';
import McqPracticeItem from '../models/McqPracticeItem.js';
import { applyScoring, round2 } from './mcqScoring.js';
import { recordOnFinalize, communityView, difficultyFromStats, statsTargetId, isBankSession } from './mcqLearning.js';
import { UPSC_RULES } from '../constants/mcqProducts.js';

export const DEFAULT_MAX_ATTEMPTS = 2;
export const isFinished = (status) => status === 'submitted' || status === 'auto-submitted';

// Does this student have access to the test (free, bought individually, or bought the whole subject)?
export function userCanAccessTest(user, test) {
  if (!test.requiresPurchase) return true;
  const ownedTest = (user?.purchasedMcqTests || []).some((id) => String(id) === String(test._id));
  const ownedSubject = (user?.purchasedMcqSubjects || []).includes(test.subject);
  return ownedTest || ownedSubject;
}

// ---------- attempt quota (Test + Practice combined) ----------

export const maxAttemptsFor = (test) => Number.isFinite(test?.maxAttempts) && test.maxAttempts >= 1 ? test.maxAttempts : DEFAULT_MAX_ATTEMPTS;

// Atomically uses up one attempt. The increment is ONE conditional findOneAndUpdate: the filter only
// matches while used < allowed, so when several requests race for the last slot exactly one of them
// matches and the rest get null - a read-then-write check could let them all through.
// (MongoDB does not allow $expr in an upsert filter, so the row is created in a separate, idempotent step.)
// Returns the updated quota row, or null when the student is out of attempts.
export async function consumeAttempt(userId, testId, maxAttempts) {
  try {
    await McqAttemptQuota.updateOne(
      { user: userId, test: testId },
      { $setOnInsert: { used: 0, extra: 0 } },
      { upsert: true }
    );
  } catch (err) {
    if (err.code !== 11000) throw err; // two requests created the row at once - fine, it exists now
  }
  return McqAttemptQuota.findOneAndUpdate(
    { user: userId, test: testId, $expr: { $lt: ['$used', { $add: [maxAttempts, { $ifNull: ['$extra', 0] }] }] } },
    { $inc: { used: 1 } },
    { returnDocument: 'after' }
  );
}

export async function refundAttempt(userId, testId) {
  await McqAttemptQuota.updateOne({ user: userId, test: testId, used: { $gt: 0 } }, { $inc: { used: -1 } });
}

export async function quotaInfo(userId, test) {
  const max = maxAttemptsFor(test);
  const row = await McqAttemptQuota.findOne({ user: userId, test: test._id });
  const extra = row?.extra || 0;
  const used = row?.used || 0;
  return { max: max + extra, base: max, extra, used, remaining: Math.max(0, max + extra - used) };
}

// ---------- attempt lifecycle ----------

// Computes final score/aggregates server-side and marks the attempt submitted.
export async function finalizeAttempt(attempt, isAuto) {
  applyScoring(attempt);
  attempt.status = isAuto ? 'auto-submitted' : 'submitted';
  attempt.submittedAt = new Date();
  await recordOnFinalize(attempt); // practice memory + community stats (marks responses recorded)
  await attempt.save();
  return attempt;
}

export const isExpired = (attempt, graceMs = 0) =>
  attempt.status === 'in-progress' && attempt.mode !== 'practice' && attempt.serverDeadline && Date.now() > attempt.serverDeadline.getTime() + graceMs;

// Auto-submits a timed attempt whose deadline has passed. Returns true when it did.
export async function finalizeIfExpired(attempt) {
  if (!isExpired(attempt)) return false;
  await finalizeAttempt(attempt, true);
  return true;
}

// Builds the per-question snapshot stored on an attempt. Question `order` here is the position within
// THIS attempt (1..N), so cross-test sessions and retired questions never leave gaps.
// Question-bank questions have no test: they use the UPSC marking (+2 / -0.66).
export function buildResponses(questions, testsById = new Map(), statsById = new Map()) {
  return questions.map((q, i) => {
    const test = q.test ? testsById.get(String(q.test)) : null;
    const maxMarks = q.marks ?? test?.marksPerQuestion ?? UPSC_RULES.marksPerQuestion;
    const ratio = test?.negativeMarkingRatio ?? UPSC_RULES.negativeMarkingRatio;
    const stats = statsById.get(String(q.bankQuestion || q._id)) || q.stats;
    const out = {
      question: q._id,
      order: i + 1,
      questionText: q.questionText,
      options: q.options.map((o) => ({ label: o.label, text: o.text })),
      difficulty: difficultyFromStats(stats, q.difficulty || 'Medium'),
      tags: q.tags.map((t) => ({ section: t.section, title: t.title })),
      maxMarks,
      negativeMarks: round2(maxMarks * ratio),
      correctOption: q.correctOption,
      status: 'not-visited'
    };
    if (q.images?.length) out.images = q.images;
    if (q.format) out.format = q.format;
    if (q.source?.label) {
      out.sourceLabel = q.source.label;
      out.sourceExam = q.source.exam || '';
      if (q.source.year) out.sourceYear = q.source.year;
    }
    if (q.bankQuestion) out.bankQuestion = q.bankQuestion;
    return out;
  });
}

export const imageUrl = (id) => `/api/mcq/images/${id}`;

// Everything shown after a question is checked (practice) or in the review: the key's explanation,
// where it was asked, whether the key is verified and how others answered.
export async function revealDetails(responses) {
  const ids = responses.map((r) => r.question);
  const statIds = responses.map((r) => statsTargetId(r));
  const [docs, statDocs] = await Promise.all([
    McqQuestion.find({ _id: { $in: ids } }).select('explanation examSource verified source alsoAsked topic subtopic simpleExplanation').lean(),
    McqQuestion.find({ _id: { $in: statIds } }).select('stats').lean()
  ]);
  const byId = new Map(docs.map((d) => [String(d._id), d]));
  const statsById = new Map(statDocs.map((d) => [String(d._id), d.stats]));
  const out = new Map();
  for (const r of responses) {
    const d = byId.get(String(r.question));
    out.set(String(r.question), {
      explanation: d?.explanation || '',
      examSource: d?.source?.label || d?.examSource || r.sourceLabel || '',
      verified: !!d?.verified,
      alsoAsked: (d?.alsoAsked || []).map((s) => s.label).filter(Boolean),
      simpler: d?.simpleExplanation?.text || '',
      community: communityView(statsById.get(String(statsTargetId(r))))
    });
  }
  return out;
}

// What the runner needs to render/resume an attempt. Correct answers and explanations are only ever
// included for practice questions the student has already checked.
export async function attemptPayload(attempt, extra = {}) {
  const responses = attempt.responses;

  // Older attempts have no snapshot: fall back to a live lookup by question id (never by test + order).
  const needLive = responses.filter((r) => !r.questionText).map((r) => r.question);
  const liveById = new Map();
  if (needLive.length) {
    const live = await McqQuestion.find({ _id: { $in: needLive } }).select('questionText options');
    live.forEach((q) => liveById.set(String(q._id), q));
  }

  const revealed = responses.filter((r) => r.revealed);
  const revealedById = revealed.length ? await revealDetails(revealed) : new Map();
  // Abhyas shows where each question was asked while you practise (like the real PYQ books);
  // Kasauti keeps the paper clean until the result.
  const showSource = attempt.mode === 'practice';

  const flags = await McqFlag.find({ user: attempt.user, question: { $in: responses.map((r) => r.question) } }).select('question');
  const flaggedIds = new Set(flags.map((f) => String(f.question)));
  // Abhyas: the student's own notes come back with their questions
  const noteRows = isBankSession(attempt)
    ? await McqNote.find({ user: attempt.user, question: { $in: responses.map((r) => r.question) } }).select('question text').lean()
    : [];
  const noteById = new Map(noteRows.map((n) => [String(n.question), n.text]));
  // Abhyas: has the student met each question before this session? ('new' | 'right' | 'missed'; 'seen' once
  // this session has recorded it and the earlier result is no longer known). Shown as a chip before checking.
  const itemRows = isBankSession(attempt)
    ? await McqPracticeItem.find({ user: attempt.user, question: { $in: responses.filter((r) => !r.recorded).map((r) => r.question) } }).select('question lastResult').lean()
    : [];
  const itemById = new Map(itemRows.map((i) => [String(i.question), i]));
  const historyOf = (r) => {
    if (r.recorded) return r.firstTime ? 'new' : 'seen';
    const item = itemById.get(String(r.question));
    return !item ? 'new' : item.lastResult === 'correct' ? 'right' : 'missed';
  };

  return {
    attemptId: attempt._id,
    mode: attempt.mode || 'test',
    source: attempt.source || 'test',
    timerEnabled: attempt.timerEnabled !== false,
    serverNow: new Date().toISOString(),
    serverDeadline: attempt.serverDeadline || null,
    durationMinutes: attempt.durationMinutes,
    startedAt: attempt.startedAt,
    subject: attempt.subject,
    lastActiveQuestionOrder: attempt.lastActiveQuestionOrder,
    responses: responses.map((r) => {
      const base = {
        order: r.order,
        status: r.status,
        selectedOption: r.selectedOption,
        confidenceTag: r.confidenceTag,
        eliminated: r.eliminated || [],
        timeSpentSeconds: r.timeSpentSeconds || 0,
        revealed: !!r.revealed
      };
      if (r.revealed) {
        base.correctOption = r.correctOption;
        Object.assign(base, revealedById.get(String(r.question)) || { explanation: '', examSource: '' });
      }
      return base;
    }),
    questions: responses.map((r) => {
      const live = liveById.get(String(r.question));
      const tag = r.tags?.[0];
      return {
        _id: r.question,
        order: r.order,
        questionText: r.questionText ?? live?.questionText ?? '(question no longer available)',
        options: r.options?.length ? r.options.map((o) => ({ label: o.label, text: o.text })) : (live?.options || []),
        images: (r.images || []).map(imageUrl),
        format: r.format || '',
        ...(showSource ? { sourceLabel: r.sourceLabel || '', topic: tag?.section || '', subtopic: tag?.title || '' } : {}),
        ...(noteById.has(String(r.question)) ? { note: noteById.get(String(r.question)) } : {}),
        ...(isBankSession(attempt) ? { history: historyOf(r) } : {})
      };
    }),
    flaggedOrders: responses.filter((r) => flaggedIds.has(String(r.question))).map((r) => r.order),
    ...extra
  };
}

// ---------- background sweep ----------
// Timed attempts are normally auto-submitted lazily the next time the student touches them. This closes
// the ones nobody ever came back to, so they don't stay "in progress" (and out of results) forever.
export async function sweepExpiredAttempts(limit = 200) {
  const cutoff = new Date(Date.now() - 60 * 1000); // one minute of grace for a final autosave in flight
  const stale = await McqAttempt.find({
    status: 'in-progress',
    mode: { $ne: 'practice' },
    serverDeadline: { $lt: cutoff }
  }).limit(limit);
  for (const attempt of stale) {
    try {
      await finalizeAttempt(attempt, true);
    } catch (err) {
      console.error('[mcq sweeper] failed to finalize attempt', attempt._id, err.message);
    }
  }
  return stale.length;
}

export function startMcqSweeper(intervalMs = 5 * 60 * 1000) {
  const run = () => sweepExpiredAttempts().catch((err) => console.error('[mcq sweeper]', err.message));
  setTimeout(run, 30 * 1000).unref?.();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return timer;
}
