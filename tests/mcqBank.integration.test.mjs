// Integration tests for the Word-file MCQ system: question-bank import (Abhyas), practice sessions,
// community stats, Abhyas tools (goal, notes, search, similar, report card, simpler explanations), full
// tests from a Word file and sectional tests (Kasauti). Abhyas and Kasauti are bought separately.
// Needs TEST_MONGODB_URI (never real data - the suite wipes its own databases).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeDocx, q } from './helpers/docxFixture.mjs';

const URI = process.env.TEST_MONGODB_URI;

if (!URI) {
  test('MCQ bank integration tests (skipped: set TEST_MONGODB_URI)', { skip: true }, () => {});
} else {
  process.env.JWT_SECRET = 'test-secret';
  process.env.ADMIN_EMAIL = 'admin@test.dev';
  process.env.ABHYAS_LIVE = 'true'; // the switched-off state has its own test below

  const { default: express } = await import('express');
  const { default: mongoose } = await import('mongoose');
  const { default: jwt } = await import('jsonwebtoken');
  const { default: mcqRoutes } = await import('../routes/mcqRoutes.js');
  const { default: User } = await import('../models/User.js');
  const { default: McqTest } = await import('../models/McqTest.js');
  const { default: McqQuestion } = await import('../models/McqQuestion.js');
  const { default: McqAttempt } = await import('../models/McqAttempt.js');
  const { default: McqPracticeItem } = await import('../models/McqPracticeItem.js');
  const { default: McqSubjectPricing } = await import('../models/McqSubjectPricing.js');
  const { default: McqImage } = await import('../models/McqImage.js');
  const { default: McqNote } = await import('../models/McqNote.js');
  const { openPeopleDb, closePeopleDb, peopleConn } = await import('../config/peopleDb.js');

  let server, base;
  const tokens = {};
  const users = {};

  const api = async (method, path, who, body) => {
    const headers = { Authorization: `Bearer ${tokens[who]}` };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(`${base}/api/mcq${path}`, { method, headers, body: payload });
    let data = null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('json')) data = await res.json(); else data = Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, type };
  };
  const upload = (path, who, buf, fields = {}, name = 'Geography.docx') => {
    const fd = new FormData();
    fd.append('file', new Blob([buf]), name);
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    return api('POST', path, who, fd);
  };
  const makeUser = async (key, email, extra = {}) => {
    users[key] = await User.create({ googleId: `g-${key}`, email, name: key, fullName: key, ...extra });
    tokens[key] = jwt.sign({ userId: users[key]._id, email }, 'test-secret');
  };

  // Subject "Geo": topic Physiography (Himalayas 4 q, Plateau 3 q incl. a map), topic Rivers (Ganga 3 q)
  const bankSpec = (changes = {}) => ({
    title: 'Geo',
    topics: [
      { name: 'Physiography', subtopics: [
        { name: 'Himalayas', questions: [q(1), q(2, { tag: 'CDS (I) 2018' }), q(3, { tag: 'CSE 2021' }), q(4, { tag: 'Expected: UPSC/CAPF PYQ' })] },
        { name: 'Plateau', questions: [q(5, { image: true, stem: ['Identify the place on the map.'] }), q(6, changes.q6 || {}), q(7)] }
      ] },
      { name: 'Rivers', subtopics: [
        { name: 'Ganga', questions: changes.dropQ10 ? [q(8), q(9)] : [q(8), q(9), q(10)] }
      ] }
    ]
  });

  before(async () => {
    await mongoose.connect(URI, { dbName: 'mcq_bank_integration' });
    await mongoose.connection.dropDatabase();
    await openPeopleDb(URI, { dbName: 'mcq_bank_integration_people' });
    await peopleConn.dropDatabase();
    await Promise.all([McqAttempt, McqQuestion, McqTest, McqPracticeItem, McqSubjectPricing, McqImage, McqNote, User].map((m) => m.init()));
    await makeUser('admin', 'admin@test.dev');
    for (const s of ['s1', 's2', 's3', 's4', 's5', 's6', 'free']) await makeUser(s, `${s}@test.dev`, s === 'free' ? {} : { purchasedMcqSubjects: ['Geo'], purchasedAbhyasSubjects: ['Geo'] });

    const app = express();
    app.use(express.json());
    app.use('/api/mcq', mcqRoutes);
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.disconnect();
    await closePeopleDb();
  });

  const startPractice = (who, body) => api('POST', '/practice/start', who, { subject: 'Geo', ...body });
  const answer = (who, attemptId, order, option) => api('PATCH', `/attempts/${attemptId}/responses/${order}`, who, { selectedOption: option, status: 'answered', deltaTimeSpentSeconds: 20 });
  const reveal = (who, attemptId, order, option) => api('POST', `/attempts/${attemptId}/responses/${order}/reveal`, who, { selectedOption: option, deltaTimeSpentSeconds: 30 });

  test('only admins can check or import a Word file', async () => {
    const r = await upload('/admin/docx/check', 's1', makeDocx(bankSpec()));
    assert.equal(r.status, 403);
    const bad = await upload('/admin/docx/check', 'admin', Buffer.from('not a docx'), {}, 'notes.docx');
    assert.equal(bad.status, 400);
    const pdf = await upload('/admin/docx/check', 'admin', makeDocx(bankSpec()), {}, 'paper.pdf');
    assert.equal(pdf.status, 400);
  });

  test('check: a report of what the file holds, before anything is written', async () => {
    const r = await upload('/admin/docx/check', 'admin', makeDocx(bankSpec()), { target: 'bank' });
    assert.equal(r.status, 200);
    assert.equal(r.data.subject, 'Geo');
    assert.equal(r.data.counts.importable, 10);
    assert.equal(r.data.images, 1);
    assert.equal(r.data.compare.added, 10);
    assert.equal(r.data.samples.length, 3);
    assert.equal(await McqQuestion.countDocuments({}), 0, 'checking writes nothing');
  });

  test('import into the bank: questions, topics, sources and the picture', async () => {
    const r = await upload('/admin/docx/import', 'admin', makeDocx(bankSpec()), { target: 'bank' });
    assert.equal(r.status, 200);
    assert.equal(r.data.result.created, 10);
    const qs = await McqQuestion.find({ bank: true, subject: 'Geo' }).sort({ numberInFile: 1 });
    assert.equal(qs.length, 10);
    assert.equal(qs[0].topic, 'Physiography');
    assert.equal(qs[0].subtopic, 'Himalayas');
    assert.deepEqual(qs[0].tags.map((t) => [t.section, t.title]), [['Physiography', 'Himalayas']]);
    assert.equal(qs[3].source.label, 'Expected: UPSC/CAPF PYQ');
    assert.equal(qs[4].images.length, 1);
    assert.equal(qs[4].format, 'map');
    const img = await api('GET', `/images/${qs[4].images[0]}`, 's1');
    assert.equal(img.status, 200);
    assert.equal(img.type, 'image/png');
  });

  test('until ABHYAS_LIVE=true, Abhyas is for admins only (students get "Admin only", free samples too)', async () => {
    delete process.env.ABHYAS_LIVE;
    try {
      for (const [method, path] of [['GET', '/practice/subjects'], ['GET', '/practice/subjects/Geo/tree'], ['GET', '/practice/summary'], ['POST', '/practice/start'], ['GET', '/practice/notes'], ['GET', '/practice/search?q=x']]) {
        assert.equal((await api(method, path, 's1', method === 'POST' ? {} : undefined)).status, 403, `student ${method} ${path}`);
      }
      assert.equal((await api('GET', '/practice/subjects', 'free')).status, 403, 'a student who owns nothing either');
      const admin = await api('GET', '/practice/subjects', 'admin');
      assert.equal(admin.status, 200, 'admins keep full access to test it');
    } finally {
      process.env.ABHYAS_LIVE = 'true';
    }
    assert.equal((await api('GET', '/practice/subjects', 's1')).status, 200, 'open to students once it is live');
  });

  test('"Make it live for everybody": only an admin, only with the typed phrase, and it can be undone', async () => {
    delete process.env.ABHYAS_LIVE;
    try {
      assert.deepEqual((await api('GET', '/live')).data, { abhyas: false }, 'the public switch starts off');
      assert.equal((await api('GET', '/admin/abhyas-live', 's1')).status, 403, 'students cannot read the admin view');
      assert.equal((await api('POST', '/admin/abhyas-live', 's1', { live: true, confirm: 'MAKE ABHYAS LIVE' })).status, 403, 'students cannot flip it');

      const status = await api('GET', '/admin/abhyas-live', 'admin');
      assert.equal(status.status, 200);
      assert.equal(status.data.live, false);
      assert.ok(status.data.subjects >= 1 && status.data.questions >= 1, 'it says how much is in the bank');
      assert.ok(Array.isArray(status.data.unpriced));

      for (const confirm of [undefined, '', 'make abhyas', 'HIDE ABHYAS']) {
        const wrong = await api('POST', '/admin/abhyas-live', 'admin', { live: true, confirm });
        assert.equal(wrong.status, 400, `refused with confirm=${JSON.stringify(confirm)}`);
      }
      assert.equal((await api('POST', '/admin/abhyas-live', 'admin', { confirm: 'MAKE ABHYAS LIVE' })).status, 400, 'live must be said');
      assert.equal((await api('GET', '/practice/subjects', 's1')).status, 403, 'still closed after the refusals');

      const on = await api('POST', '/admin/abhyas-live', 'admin', { live: true, confirm: ' make abhyas live ' });
      assert.equal(on.status, 200, 'case and spaces do not matter');
      assert.equal(on.data.live, true);
      assert.match(on.data.changedBy, /@/, 'it records which admin did it');
      assert.ok(on.data.changedAt);
      assert.deepEqual((await api('GET', '/live')).data, { abhyas: true });
      assert.equal((await api('GET', '/practice/subjects', 's1')).status, 200, 'students get in at once');
      assert.equal((await api('GET', '/practice/subjects', 'free')).status, 200);

      assert.equal((await api('POST', '/admin/abhyas-live', 'admin', { live: false, confirm: 'MAKE ABHYAS LIVE' })).status, 400, 'hiding needs its own phrase');
      const off = await api('POST', '/admin/abhyas-live', 'admin', { live: false, confirm: 'HIDE ABHYAS' });
      assert.equal(off.status, 200);
      assert.equal(off.data.live, false);
      assert.equal((await api('GET', '/practice/subjects', 's1')).status, 403, 'closed again');

      process.env.ABHYAS_LIVE = 'true';
      const forced = await api('POST', '/admin/abhyas-live', 'admin', { live: false, confirm: 'HIDE ABHYAS' });
      assert.equal(forced.status, 409, 'cannot hide it while the Render setting forces it on');
    } finally {
      process.env.ABHYAS_LIVE = 'true';
    }
  });

  test('Abhyas subjects and the topic tree', async () => {
    const subjects = await api('GET', '/practice/subjects', 's1');
    assert.equal(subjects.status, 200);
    const geo = subjects.data.subjects.find((s) => s.subject === 'Geo');
    assert.equal(geo.questions, 10);
    assert.equal(geo.topics, 2);
    assert.equal(geo.isOwned, true);
    const tree = await api('GET', '/practice/subjects/Geo/tree', 's1');
    assert.equal(tree.status, 200);
    assert.deepEqual(tree.data.topics.map((t) => t.topic), ['Physiography', 'Rivers']);
    assert.deepEqual(tree.data.topics[0].subtopics.map((s) => s.subtopic), ['Himalayas', 'Plateau']);
    assert.equal(tree.data.topics[0].subtopics[0].questions, 4);
    assert.ok(tree.data.topics[0].subtopics[0].cse >= 2);
  });

  test('practice is locked without buying; a free sample can be switched on per subject', async () => {
    const locked = await startPractice('free', { which: 'all' });
    assert.equal(locked.status, 403);
    assert.equal(locked.data.code, 'PRACTICE_LOCKED');
    const listed = await api('GET', '/practice/subjects', 'free');
    assert.equal(listed.data.subjects.find((s) => s.subject === 'Geo').isOwned, false);

    const priced = await api('PUT', '/admin/subject-pricing/Geo', 'admin', { product: 'practice', price: 500, previewCount: 1 });
    assert.equal(priced.status, 200);
    const kasauti = await api('PUT', '/admin/subject-pricing/Geo', 'admin', { price: 449 });
    assert.equal(kasauti.status, 200);
    assert.equal(await McqSubjectPricing.countDocuments({ subject: 'Geo' }), 1, 'one row per subject holds both prices');
    const rows = await api('GET', '/admin/subject-pricing', 'admin');
    const geoRow = rows.data.subjects.find((x) => x.subject === 'Geo');
    assert.equal(geoRow.price, 449, 'Kasauti price');
    assert.equal(geoRow.abhyas.price, 500, 'Abhyas price, set on its own');
    assert.equal(geoRow.abhyas.configured, true);
    assert.equal(geoRow.previewCount, 1, 'a Kasauti price change keeps the Abhyas free sample');
    assert.equal(geoRow.hasBank, true);
    const sample = await startPractice('free', { which: 'all', count: 50 });
    assert.equal(sample.status, 200);
    assert.equal(sample.data.questions.length, 3, 'one question from each of the 3 subtopics');
    assert.equal(sample.data.preview, true);
  });

  let firstSession;
  test('a practice session: new questions in file order, with the source and breadcrumb shown', async () => {
    const r = await startPractice('s1', { topic: 'Physiography', subtopic: 'Himalayas', which: 'new', count: 10 });
    assert.equal(r.status, 200);
    assert.equal(r.data.mode, 'practice');
    assert.equal(r.data.source, 'bank');
    assert.equal(r.data.questions.length, 4);
    assert.equal(r.data.questions[0].sourceLabel, 'UPSC CSE 2019');
    assert.equal(r.data.questions[0].subtopic, 'Himalayas');
    assert.ok(!JSON.stringify(r.data).includes('correctOption'), 'no key before checking');
    firstSession = r.data;
  });

  test('checking an answer shows the explanation, verification and how others answered', async () => {
    const a = firstSession.attemptId;
    const right = await reveal('s1', a, 1, 'B');
    assert.equal(right.status, 200);
    assert.equal(right.data.isCorrect, true);
    assert.ok(right.data.explanation.includes('Background'));
    assert.equal(right.data.examSource, 'UPSC CSE 2019');
    assert.equal(right.data.community.enough, false, 'hidden until 5 people answered');
    const wrong = await reveal('s1', a, 2, 'A');
    assert.equal(wrong.data.isCorrect, false);
    const items = await McqPracticeItem.find({ user: users.s1._id });
    assert.equal(items.length, 2);
    assert.equal(items.find((i) => i.lastResult === 'wrong').box, 0);
    assert.ok(items.find((i) => i.lastResult === 'correct').nextReviewAt > new Date(Date.now() + 2 * 86400000));
  });

  test('"New questions" skips what you have seen; "My mistakes" brings back what you got wrong', async () => {
    await api('POST', `/attempts/${firstSession.attemptId}/submit`, 's1', {});
    const fresh = await startPractice('s1', { topic: 'Physiography', subtopic: 'Himalayas', which: 'new' });
    assert.equal(fresh.data.questions.length, 2);
    const mistakes = await startPractice('s1', { which: 'mistakes' });
    assert.equal(mistakes.data.questions.length, 1);
    assert.equal(mistakes.data.questions[0].questionText, firstSession.questions[1].questionText);
    assert.equal(mistakes.data.questions[0].history, 'missed', 'shown as "You missed this last time"');
    assert.ok(fresh.data.questions.every((x) => x.history === 'new'));
    const due = await startPractice('s1', { which: 'due' });
    assert.equal(due.status, 400, 'nothing due on day one');
  });

  test('community stats count each student once, from their first answer', async () => {
    const qid = (await McqQuestion.findOne({ bank: true, numberInFile: 7 }))._id;
    for (const s of ['s1', 's2', 's3', 's4', 's5']) {
      const r = await startPractice(s, { topic: 'Physiography', subtopic: 'Plateau', which: 'all', count: 5 });
      const order = r.data.questions.find((x) => String(x._id) === String(qid)).order;
      await reveal(s, r.data.attemptId, order, s === 's5' ? 'C' : 'B');
    }
    // s1 again: must not count
    const again = await startPractice('s1', { topic: 'Physiography', subtopic: 'Plateau', which: 'all', count: 5 });
    const order = again.data.questions.find((x) => String(x._id) === String(qid)).order;
    const r = await reveal('s1', again.data.attemptId, order, 'C');
    const stats = (await McqQuestion.findById(qid)).stats;
    assert.equal(stats.attempts, 5);
    assert.equal(stats.correct, 4);
    assert.equal(stats.C, 1);
    assert.equal(r.data.community.enough, true);
    assert.equal(r.data.community.correctPct, 80);
    assert.equal(r.data.community.options.C, 20);
  });

  test('practice summary: streak, totals, weak spots and what to do next', async () => {
    const r = await api('GET', '/practice/summary?subject=Geo', 's1');
    assert.equal(r.status, 200);
    assert.equal(r.data.streak.streak, 1);
    assert.ok(r.data.streak.today >= 3);
    assert.ok(r.data.totals.questionsSeen >= 3);
    assert.ok(r.data.totals.mistakesOpen >= 1);
    assert.ok(Array.isArray(r.data.next));
  });

  test('re-upload: changed answers update in place, removed questions retire, progress is kept', async () => {
    const before = await McqQuestion.findOne({ bank: true, numberInFile: 6 });
    const check = await upload('/admin/docx/check', 'admin', makeDocx(bankSpec({ q6: { tick: 'c', answer: 'c' }, dropQ10: true })), { target: 'bank' });
    assert.equal(check.data.compare.keyChanged, 1);
    assert.equal(check.data.compare.retired, 1);
    const r = await upload('/admin/docx/import', 'admin', makeDocx(bankSpec({ q6: { tick: 'c', answer: 'c' }, dropQ10: true })), { target: 'bank' });
    assert.equal(r.status, 200);
    assert.equal(r.data.result.created, 0);
    assert.equal(r.data.result.keyChanged, 1);
    assert.equal(r.data.result.retired, 1);
    const after = await McqQuestion.findById(before._id);
    assert.equal(after.correctOption, 'C', 'same document, new key');
    assert.equal(after.answerHistory.length, 1);
    assert.equal(await McqQuestion.countDocuments({ bank: true, subject: 'Geo', isActive: { $ne: false } }), 9);
  });

  test('every Abhyas session is practice: struck-out options, first try vs revision, the practice report', async () => {
    const r = await startPractice('s3', { which: 'all', mode: 'mastery', count: 9 });
    assert.equal(r.status, 200);
    assert.equal(r.data.mode, 'practice', 'there is no mastery test any more');
    assert.equal(r.data.source, 'bank');
    const a = r.data.attemptId;
    // "New to you" / "You got this right before": s3 answered q7 right earlier, the other eight are new
    assert.deepEqual(r.data.questions.map((x) => x.history), ['new', 'new', 'new', 'new', 'new', 'new', 'right', 'new', 'new']);
    const save = await api('PATCH', `/attempts/${a}/responses/1`, 's3', { selectedOption: 'B', status: 'answered', deltaTimeSpentSeconds: 10, eliminated: ['D', 'C', 'Z', 'C'] });
    assert.equal(save.status, 200);
    let att = await McqAttempt.findById(a);
    assert.deepEqual([...att.responses[0].eliminated], ['C', 'D'], 'only real options, once each');
    // File order: Himalayas q1-4, Plateau q5-7, Ganga q8-9. Answer B (right except q6, re-keyed to C) then A (wrong)
    for (let i = 1; i <= 9; i++) await reveal('s3', a, i, i <= 6 ? 'B' : 'A');
    att = await McqAttempt.findById(a);
    assert.equal(att.responses.filter((x) => x.firstTime === false).length, 1, 's3 answered q7 before: revision');
    assert.equal(att.responses.filter((x) => x.firstTime === true).length, 8);
    const again = await api('GET', `/attempts/${a}`, 's3');
    assert.equal(again.data.questions[6].history, 'seen', 'once recorded, q7 still reads as met before');
    assert.equal(again.data.questions[0].history, 'new', 'and q1 as new, though it is now recorded');
    await api('POST', `/attempts/${a}/submit`, 's3', {});

    const res = await api('GET', `/attempts/${a}/result`, 's3');
    assert.equal(res.status, 200);
    const p = res.data.practice;
    assert.ok(p, 'practice sessions get their own report');
    const hist = await api('GET', '/attempts/history', 's3');
    const row = hist.data.history.find((h) => String(h.attemptId) === String(a));
    assert.deepEqual([row.source, row.totalCorrect, row.totalWrong, row.totalUnattempted], ['bank', 5, 4, 0], 'History lists "5 of 9 right" for Abhyas');
    assert.deepEqual(p.firstTime, { first: { count: 8, correct: 5 }, revision: { count: 1, correct: 0 } });
    assert.equal(p.revisionPlan.reduce((n, b) => n + b.count, 0), 9, 'every answered question has a return date');
    assert.equal(p.revisionPlan.find((b) => b.key === 'soon').count, 4, 'the four mistakes come back tomorrow');
    assert.deepEqual(p.subtopics.map((x) => x.subtopic).sort(), ['Ganga', 'Himalayas', 'Plateau']);
    assert.equal(p.subtopics[0].subtopic, 'Himalayas', 'strongest first');
    assert.equal(p.subtopics[0].level, 'Mastered');
    assert.deepEqual(p.masteredNow, ['Himalayas']);
    assert.deepEqual(res.data.questionReview[0].eliminated, ['C', 'D']);
    assert.ok(res.data.questionReview.every((x) => 'note' in x && 'simpler' in x));

  });

  test('Bookmarks of Abhyas questions: listed, and practised as an Abhyas session', async () => {
    const q1 = (await McqQuestion.findOne({ bank: true, subject: 'Geo', numberInFile: 1 }))._id;
    assert.equal((await api('PUT', `/flags/${q1}`, 's3', {})).status, 200);
    const list = await api('GET', '/flags', 's3');
    assert.equal(list.status, 200, 'a bank question has no test: the list must not fail');
    const row = list.data.flags.find((f) => String(f.questionId) === String(q1));
    assert.ok(row && /^Abhyas · /.test(row.testTitle) && row.answerVisible === true);
    const old = await api('POST', '/practice/flagged', 's3', {});
    assert.equal(old.status, 400, 'the test-based route skips bank questions instead of failing');
    const s = await startPractice('s3', { which: 'bookmarked', label: 'Bookmarks' });
    assert.equal(s.status, 200);
    assert.equal(s.data.source, 'bank');
    assert.equal(s.data.testTitle, 'Bookmarks');
    const q1Text = (await McqQuestion.findById(q1)).questionText;
    assert.ok(s.data.questions.some((x) => x.questionText === q1Text));
    assert.equal((await api('DELETE', `/flags/${q1}`, 's3')).status, 200);
  });

  test('Reports on Abhyas questions: admin list loads, accept and ignore work', async () => {
    const att = await McqAttempt.findOne({ user: users.s3._id, source: 'bank', 'responses.1': { $exists: true } });
    const [qa, qb] = att.responses.slice(0, 2).map((r) => String(r.question));
    const r1 = await api('POST', `/questions/${qa}/report`, 's3', { reason: 'typo', comment: 'spelling' });
    assert.ok([200, 201].includes(r1.status), `report: ${r1.status} ${JSON.stringify(r1.data)}`);
    const r2 = await api('POST', `/questions/${qb}/report`, 's3', { reason: 'wrong-explanation' });
    assert.ok([200, 201].includes(r2.status));
    const list = await api('GET', '/admin/reports', 'admin');
    assert.equal(list.status, 200, 'a bank question has no test: the admin list must not fail');
    const g = list.data.groups.find((x) => String(x.question._id) === qa);
    assert.ok(g, 'the reported question is listed');
    assert.match(g.question.testTitle, /^Abhyas · Geo$/);
    assert.equal(g.question.subject, 'Geo');
    const keyBefore = (await McqQuestion.findById(qa)).correctOption;
    const acc = await api('POST', `/admin/reports/${g.reports[0]._id}/resolve`, 'admin', { action: 'accept', applyAnswer: false });
    assert.equal(acc.status, 200, JSON.stringify(acc.data));
    assert.equal((await McqQuestion.findById(qa)).correctOption, keyBefore);
    const gb = list.data.groups.find((x) => String(x.question._id) === qb);
    const rej = await api('POST', `/admin/reports/${gb.reports[0]._id}/resolve`, 'admin', { action: 'reject' });
    assert.equal(rej.status, 200, JSON.stringify(rej.data));
    const count = await api('GET', '/admin/reports/count', 'admin');
    assert.equal(count.data.pending, 0);
  });

  test('Abhyas tools: daily goal, notes, search, similar questions, report card', async () => {
    assert.equal((await api('PUT', '/practice/goal', 's3', { goal: 7 })).status, 400);
    assert.equal((await api('PUT', '/practice/goal', 's3', { goal: 20 })).status, 200);
    const sum = await api('GET', '/practice/summary?subject=Geo', 's3');
    assert.equal(sum.data.goal.target, 20);
    assert.ok(sum.data.goal.today >= 9);

    const q1 = await McqQuestion.findOne({ bank: true, subject: 'Geo', numberInFile: 1 });
    const q2 = await McqQuestion.findOne({ bank: true, subject: 'Geo', numberInFile: 2 });
    const saved = await api('PUT', `/practice/notes/${q1._id}`, 's3', { text: '  remember   this ' });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.note.text, 'remember this');
    assert.equal((await api('PUT', `/practice/notes/${q1._id}`, 'free', { text: 'in the free sample' })).status, 200);
    assert.equal((await api('PUT', `/practice/notes/${q2._id}`, 'free', { text: 'not in the sample' })).status, 403);
    const notes = await api('GET', '/practice/notes?subject=Geo', 's3');
    assert.equal(notes.data.notes.length, 1);
    assert.match(notes.data.notes[0].question, /Question number 1/);
    const noted = await startPractice('s3', { which: 'noted' });
    assert.equal(noted.data.questions.length, 1);
    assert.equal(noted.data.questions[0].note, 'remember this', 'the note shows inside the session');
    await api('PUT', `/practice/notes/${q1._id}`, 's3', { text: '' });
    assert.equal(await McqNote.countDocuments({ user: users.s3._id }), 0, 'an empty note is deleted');

    const found = await api('GET', '/practice/search?subject=Geo&q=identify map', 's3');
    assert.equal(found.status, 200);
    assert.equal(found.data.results.length, 1);
    assert.equal(found.data.results[0].subtopic, 'Plateau');
    assert.equal(found.data.results[0].status, 'right');
    assert.equal((await api('GET', '/practice/search?subject=Geo&q=map', 'free')).status, 403, 'search is for buyers');
    assert.equal((await api('GET', '/practice/search?subject=Geo&q=x', 's3')).status, 400);
    const picked = await startPractice('s3', { questionIds: [String(q2._id), String(q1._id)], label: 'From search' });
    assert.equal(picked.data.testTitle, 'From search');
    assert.deepEqual(picked.data.questions.map((x) => String(x._id)), [String(q2._id), String(q1._id)], 'kept in the order given');

    const similar = await api('GET', `/practice/questions/${q1._id}/similar`, 's3');
    assert.equal(similar.status, 200);
    assert.equal(similar.data.similar.length, 3);
    assert.ok(similar.data.similar.every((x) => x.subtopic === 'Himalayas' && String(x._id) !== String(q1._id)));
    assert.equal((await api('GET', `/practice/questions/${q1._id}/similar`, 'free')).status, 403);

    const card = await api('GET', '/practice/subjects/Geo/report?topic=Physiography&subtopic=Himalayas', 's3');
    assert.equal(card.status, 200);
    assert.equal(card.data.questions, 4);
    assert.equal(card.data.seen, 4);
    assert.equal(card.data.level, 'Mastered');
    assert.equal(card.data.firstTryAccuracy, 100);
    assert.ok(card.data.masteredAt);
    assert.ok(card.data.sessions.length >= 1);
    const topicCard = await api('GET', '/practice/subjects/Geo/report?topic=Physiography', 's3');
    assert.equal(topicCard.data.questions, 7);
    assert.equal(topicCard.data.subtopicsMastered, 1);
  });

  test('"Explain it simpler": only after answering, then saved for everyone', async () => {
    const q1 = await McqQuestion.findOne({ bank: true, subject: 'Geo', numberInFile: 1 });
    const q2 = await McqQuestion.findOne({ bank: true, subject: 'Geo', numberInFile: 2 });
    const early = await api('POST', `/practice/questions/${q1._id}/explain-simpler`, 's4');
    assert.equal(early.status, 400, 's4 has not answered it yet');
    assert.equal((await api('POST', `/practice/questions/${q2._id}/explain-simpler`, 'free')).status, 403);
    await McqQuestion.updateOne({ _id: q1._id }, { $set: { simpleExplanation: { text: 'Plain words. Remember: B.', model: 'test', createdAt: new Date() } } });
    const cached = await api('POST', `/practice/questions/${q1._id}/explain-simpler`, 's3');
    assert.equal(cached.status, 200);
    assert.deepEqual(cached.data, { text: 'Plain words. Remember: B.', cached: true });
    const s = await startPractice('s3', { questionIds: [String(q1._id)] });
    const shown = await reveal('s3', s.data.attemptId, 1, 'B');
    assert.equal(shown.data.simpler, 'Plain words. Remember: B.', 'shown with the answer once it exists');
  });

  let fullTest;
  test('a Word file becomes a full Kasauti test with UPSC rules (draft until published)', async () => {
    const spec = { title: 'Geo Full Test 1', topics: [{ name: 'Mixed', subtopics: [{ name: 'All', questions: Array.from({ length: 6 }, (_, i) => q(i + 1, { tag: i % 2 ? 'CSE 2020' : 'NDA (I) 2015' })) }] }] };
    const check = await upload('/admin/docx/check', 'admin', makeDocx(spec), { target: 'test' });
    assert.ok(check.data.fileIssues.some((i) => /normally 100 questions/.test(i.message)));
    const r = await upload('/admin/docx/import', 'admin', makeDocx(spec), { target: 'test', subject: 'Geo', title: 'Geo Full Test 1', expectedCutoff: 4 });
    assert.equal(r.status, 200);
    fullTest = await McqTest.findById(r.data.test._id);
    assert.equal(fullTest.kind, 'full');
    assert.equal(fullTest.isPublished, false);
    assert.equal(fullTest.durationMinutes, 120);
    assert.equal(fullTest.marksPerQuestion, 2);
    assert.equal(fullTest.negativeMarkingRatio, 0.33);
    assert.equal(fullTest.questionCount, 6);
    assert.equal(await McqQuestion.countDocuments({ test: fullTest._id, bank: false }), 6);
    assert.equal(await McqQuestion.countDocuments({ bank: true, subject: 'Geo', isActive: { $ne: false } }), 9, 'full tests do not touch the bank');
    await api('PATCH', `/admin/tests/${fullTest._id}`, 'admin', { isPublished: true });
  });

  test('Kasauti result: cutoff gap, you vs average vs topper, formats, sources, mistake log', async () => {
    const take = async (who, picks) => {
      const s = await api('POST', `/tests/${fullTest._id}/start`, who, { mode: 'test' });
      assert.equal(s.status, 200);
      assert.ok(!s.data.questions[0].sourceLabel, 'the paper stays clean in a test');
      for (let i = 0; i < picks.length; i++) if (picks[i]) await answer(who, s.data.attemptId, i + 1, picks[i]);
      await api('POST', `/attempts/${s.data.attemptId}/submit`, who, {});
      return s.data.attemptId;
    };
    await take('s3', ['B', 'B', 'B', 'B', 'B', 'B']);
    const mine = await take('s4', ['B', 'A', null, 'B', 'C', null]);
    const res = await api('GET', `/attempts/${mine}/result`, 's4');
    assert.equal(res.status, 200);
    assert.equal(res.data.isRanked, true);
    assert.equal(res.data.practice, null, 'a Kasauti test keeps the full test report');
    assert.equal(res.data.cutoff.expected, 4);
    assert.equal(res.data.cutoff.score, 2.68);
    assert.equal(res.data.cutoff.cleared, false);
    assert.equal(res.data.peers.participants, 2);
    assert.equal(res.data.peers.topper, 12);
    assert.equal(res.data.peers.average, 7.34);
    assert.ok(res.data.sourceBreakdown.some((s) => s.exam === 'NDA'));
    assert.equal(res.data.trend.length, 1);

    const wrongOrder = res.data.questionReview.find((x) => x.isCorrect === false).order;
    const tag = await api('PATCH', `/attempts/${mine}/responses/${wrongOrder}/mistake`, 's4', { tag: 'silly' });
    assert.equal(tag.status, 200);
    const rightOrder = res.data.questionReview.find((x) => x.isCorrect === true).order;
    assert.equal((await api('PATCH', `/attempts/${mine}/responses/${rightOrder}/mistake`, 's4', { tag: 'silly' })).status, 400);
    const again = await api('GET', `/attempts/${mine}/result`, 's4');
    assert.equal(again.data.mistakeLog.silly, 1);
    assert.equal(again.data.questionReview.find((x) => x.order === wrongOrder).mistakeTag, 'silly');
  });

  test('sectional test built from Kasauti questions: spread over topics, linked for stats', async () => {
    const none = await api('POST', '/admin/tests/sectional', 'admin', { subject: 'Geo', title: 'Too early', count: 5 });
    assert.equal(none.status, 400, 'nothing is set aside for Kasauti yet');
    assert.match(none.data.error, /Reserve them first/);
    const reserve = await api('POST', '/admin/bank/kasauti-reserve', 'admin', { subject: 'Geo', questions: 2, apply: true });
    assert.equal(reserve.status, 200);
    assert.equal(reserve.data.kasautiOnly, 2, 'Himalayas (4 questions) gives 2 and keeps 2');
    assert.equal(reserve.data.shared, 5, 'Plateau (3) and Ganga (2) are small: shared');
    const r = await api('POST', '/admin/tests/sectional', 'admin', { subject: 'Geo', title: 'Physiography sectional', topics: ['Physiography'], count: 5, skipReview: false });
    assert.equal(r.status, 200);
    const t = await McqTest.findById(r.data.test._id);
    assert.equal(t.kind, 'sectional');
    assert.equal(t.questionCount, 5);
    const copies = await McqQuestion.find({ test: t._id });
    assert.ok(copies.every((c) => c.bankQuestion && c.topic === 'Physiography' && !c.bank));
    await api('PATCH', `/admin/tests/${t._id}`, 'admin', { isPublished: true });

    const bankQ = copies[0].bankQuestion;
    const statsBefore = (await McqQuestion.findById(bankQ)).stats?.attempts || 0;
    const s = await api('POST', `/tests/${t._id}/start`, 's6', { mode: 'test' });
    const order = s.data.questions.find((x) => String(x._id) === String(copies[0]._id)).order;
    await answer('s6', s.data.attemptId, order, 'B');
    await api('POST', `/attempts/${s.data.attemptId}/submit`, 's6', {});
    assert.equal((await McqQuestion.findById(bankQ)).stats.attempts, statsBefore + 1, 'test answers pool on the bank question');
  });

  test('admin bank tools: list subjects, list and fix questions', async () => {
    const subjects = await api('GET', '/admin/bank/subjects', 'admin');
    assert.equal(subjects.status, 200);
    const geo = subjects.data.subjects.find((s) => s.subject === 'Geo');
    assert.equal(geo.active, 9);
    assert.equal(geo.retired, 1);
    assert.ok(subjects.data.imports.length >= 3);
    const list = await api('GET', '/admin/bank/questions?subject=Geo&topic=Rivers', 'admin');
    assert.equal(list.data.total, 2);
    const id = list.data.questions[0]._id;
    const fix = await api('PATCH', `/admin/bank/questions/${id}`, 'admin', { correctOption: 'D', isActive: false });
    assert.equal(fix.status, 200);
    assert.equal(fix.data.question.isActive, false);
    assert.equal((await api('PATCH', `/admin/bank/questions/${id}`, 's1', { isActive: true })).status, 403);
  });

  test('Kasauti reserve: questions set aside for tests leave Abhyas; each full test uses them once', async () => {
    let n = 0;
    const sub = (name, k) => ({ name, questions: Array.from({ length: k }, () => { n += 1; return q(n, n % 3 === 0 ? { tag: 'CDS (I) 2018' } : {}); }) });
    const spec = { title: 'Big', topics: [
      { name: 'Alpha', subtopics: [sub('A1', 30), sub('A2', 30)] },
      { name: 'Beta', subtopics: [sub('B1', 30), sub('B2', 30)] },
      { name: 'Gamma', subtopics: [sub('C1', 28), sub('C2', 2)] }
    ] };
    const imp = await upload('/admin/docx/import', 'admin', makeDocx(spec), { target: 'bank' }, 'Big.docx');
    assert.equal(imp.status, 200);
    assert.equal((await api('POST', '/admin/bank/kasauti-reserve', 's1', { subject: 'Big' })).status, 403);

    const plan = await api('POST', '/admin/bank/kasauti-reserve', 'admin', { subject: 'Big', questions: 120 });
    assert.equal(plan.status, 200);
    assert.equal(plan.data.applied, false);
    assert.equal(plan.data.newlyReserved, 120);
    assert.equal(plan.data.newlyShared, 2, 'the 2-question subtopic is shared');
    assert.equal(await McqQuestion.countDocuments({ subject: 'Big', pool: { $exists: true } }), 0, 'a plan changes nothing');

    const applied = await api('POST', '/admin/bank/kasauti-reserve', 'admin', { subject: 'Big', questions: 120, apply: true });
    assert.equal(applied.data.kasautiOnly, 120);
    assert.equal(applied.data.shared, 2);
    assert.equal(applied.data.inAbhyas, 30);
    assert.equal(applied.data.fullTestsPossible, 1);
    const perSub = await McqQuestion.aggregate([{ $match: { subject: 'Big', pool: 'kasauti' } }, { $group: { _id: '$subtopic', n: { $sum: 1 } } }]);
    const by = Object.fromEntries(perSub.map((r) => [r._id, r.n]));
    assert.ok(by.A1 >= 23 && by.A1 <= 25 && by.B2 >= 23 && by.B2 <= 25, `in proportion: ${JSON.stringify(by)}`);
    assert.ok(by.C1 >= 21 && by.C1 <= 23 && !by.C2, `in proportion: ${JSON.stringify(by)}`);
    const cdsShare = await McqQuestion.countDocuments({ subject: 'Big', pool: 'kasauti', 'source.cse': { $ne: true } });
    assert.ok(cdsShare >= 36 && cdsShare <= 44, `same mix of exams as the bank (about a third CDS): ${cdsShare}`);

    // For now every question stays in Abhyas, reserved or not (Kasauti will get its own questions)
    const tree = await api('GET', '/practice/subjects/Big/tree', 'admin');
    assert.equal(tree.data.totals.questions, 150);
    const subjects = await api('GET', '/practice/subjects', 'admin');
    assert.equal(subjects.data.subjects.find((s) => s.subject === 'Big').questions, 150);

    const again = await api('POST', '/admin/bank/kasauti-reserve', 'admin', { subject: 'Big', questions: 120, apply: true });
    assert.equal(again.data.newlyReserved, 0, 'running it again only tops up');

    const full = await api('POST', '/admin/tests/full', 'admin', { subject: 'Big', expectedCutoff: 95 });
    assert.equal(full.status, 200);
    assert.equal(full.data.test.title, 'Big — Full Test 1');
    assert.equal(full.data.test.questionCount, 100);
    const t = await McqTest.findById(full.data.test._id);
    assert.equal(t.kind, 'full');
    assert.equal(t.durationMinutes, 120);
    assert.equal(t.isPublished, false);
    assert.equal(t.expectedCutoff, 95);
    const copies = await McqQuestion.find({ test: t._id });
    assert.equal(new Set(copies.map((c) => c.topic)).size, 3, 'every topic is in the paper');
    assert.ok(copies.every((c) => !c.pool && !c.usedInFullTest), 'test copies carry no bank-only fields');
    const banks = await McqQuestion.find({ _id: { $in: copies.map((c) => c.bankQuestion) } });
    assert.ok(banks.every((b) => ['kasauti', 'both'].includes(b.pool) && String(b.usedInFullTest) === String(t._id)));

    const second = await api('POST', '/admin/tests/full', 'admin', { subject: 'Big' });
    assert.equal(second.status, 400, 'only 22 unused questions are left');
    const sectional = await api('POST', '/admin/tests/sectional', 'admin', { subject: 'Big', title: 'Alpha sectional', topics: ['Alpha'], count: 20 });
    assert.equal(sectional.status, 200, 'sectional tests may reuse Kasauti questions');
    const secBanks = await McqQuestion.find({ _id: { $in: (await McqQuestion.find({ test: sectional.data.test._id })).map((c) => c.bankQuestion) } });
    assert.ok(secBanks.every((b) => b.pool === 'kasauti' || b.pool === 'both'));

    const del = await api('DELETE', `/admin/tests/${t._id}`, 'admin');
    assert.equal(del.status, 200);
    assert.equal(await McqQuestion.countDocuments({ subject: 'Big', usedInFullTest: { $exists: true } }), 0, 'a deleted full test frees its questions');

    const one = banks.find((b) => b.pool === 'kasauti');
    const mv = await api('PATCH', `/admin/bank/questions/${one._id}`, 'admin', { pool: 'abhyas' });
    assert.equal(mv.data.question.pool, 'abhyas');
    const list = await api('GET', '/admin/bank/questions?subject=Big&pool=kasauti', 'admin');
    assert.equal(list.data.total, 119);
    const admin = await api('GET', '/admin/bank/subjects', 'admin');
    const big = admin.data.subjects.find((s) => s.subject === 'Big');
    assert.equal(big.kasautiOnly, 119);
    assert.equal(big.shared, 2);
    assert.equal(big.inAbhyas, 31);
    assert.equal(big.fullTestsPossible, 1);
  });

  test('Abhyas and Kasauti of a subject are bought separately', async () => {
    await makeUser('buyer', 'buyer@test.dev');
    const locked = await api('POST', '/practice/start', 'buyer', { subject: 'Big', which: 'all' });
    assert.equal(locked.status, 403);
    await User.updateOne({ _id: users.buyer._id }, { $addToSet: { purchasedMcqSubjects: 'Big' } });
    const sec = await McqTest.findOne({ subject: 'Big', kind: 'sectional' });
    await api('PATCH', `/admin/tests/${sec._id}`, 'admin', { isPublished: true });
    const tests = await api('GET', '/subjects', 'buyer');
    assert.equal(tests.data.subjects.find((s) => s.subject === 'Big').isOwned, true, 'Kasauti is unlocked');
    const still = await api('POST', '/practice/start', 'buyer', { subject: 'Big', which: 'all' });
    assert.equal(still.status, 403, 'a Kasauti purchase does not unlock Abhyas');
    await User.updateOne({ _id: users.buyer._id }, { $addToSet: { purchasedAbhyasSubjects: 'Big' } });
    const open = await api('POST', '/practice/start', 'buyer', { subject: 'Big', which: 'all' });
    assert.equal(open.status, 200);
  });

  test('Buy & Plans store: visitors see priced subjects; a buyer sees what they own', async () => {
    const guest = await api('GET', '/store', 'nobody');
    assert.equal(guest.status, 200);
    assert.equal(guest.data.signedIn, false);
    assert.ok(guest.data.subjects.some((s) => s.subject === 'Geo'), 'priced subject is listed');
    assert.ok(!guest.data.subjects.some((s) => s.subject === 'Big'), 'no price yet: hidden from students');
    const adminView = await api('GET', '/store', 'admin');
    assert.ok(adminView.data.subjects.some((s) => s.subject === 'Big' && s.abhyas.pricing === null && s.kasauti.pricing === null), 'the admin sees the missing prices');
    await api('PUT', '/admin/subject-pricing/Big', 'admin', { price: 599, discountedPrice: 499, useDiscount: true });
    const kasautiOnly = await api('GET', '/store', 'buyer');
    assert.equal(kasautiOnly.data.subjects.find((s) => s.subject === 'Big').abhyas.pricing, null, 'Abhyas is not on sale until it has its own price');
    await api('PUT', '/admin/subject-pricing/Big', 'admin', { product: 'practice', price: 500 });
    const mine = await api('GET', '/store', 'buyer');
    const big = mine.data.subjects.find((s) => s.subject === 'Big');
    assert.equal(big.abhyas.owned, true);
    assert.equal(big.abhyas.pricing.price, 500);
    assert.equal(big.abhyas.questions, 150, 'every question is in Abhyas');
    assert.equal(big.kasauti.owned, true);
    assert.equal(big.kasauti.pricing.discountedPrice, 499);
    assert.equal(big.kasauti.sectional, 1);
    const geo = mine.data.subjects.find((s) => s.subject === 'Geo');
    assert.equal(geo.abhyas.owned, false);
    assert.equal(geo.kasauti.owned, false);
    assert.equal(geo.abhyas.pricing.previewCount, 1, 'visitors see the free sample size');
  });
}
