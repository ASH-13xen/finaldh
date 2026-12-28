// GET /api/progress/summary: what is left in each syllabus tracker, for the Today page.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

const URI = process.env.TEST_MONGODB_URI;

if (!URI) {
  test('progress summary integration tests (skipped: set TEST_MONGODB_URI)', { skip: true }, () => {});
} else {
  process.env.JWT_SECRET = 'test-secret';
  process.env.ADMIN_EMAIL = 'admin@test.dev';

  const { default: express } = await import('express');
  const { default: mongoose } = await import('mongoose');
  const { default: jwt } = await import('jsonwebtoken');
  const { default: progressRoutes } = await import('../routes/progressRoutes.js');
  const { default: User } = await import('../models/User.js');
  const { default: Course } = await import('../models/Course.js');
  const { default: Topic } = await import('../models/Topic.js');
  const { default: ProgressQuestion } = await import('../models/ProgressQuestion.js');
  const { default: QuestionProgress } = await import('../models/QuestionProgress.js');
  const { openPeopleDb, closePeopleDb, peopleConn } = await import('../config/peopleDb.js');

  let server, base;
  const tokens = {};
  const ids = {};
  const get = async (who) => {
    const res = await fetch(`${base}/api/progress/summary`, { headers: { Authorization: `Bearer ${tokens[who]}` } });
    return { status: res.status, data: await res.json() };
  };

  before(async () => {
    await mongoose.connect(URI, { dbName: 'progress_summary_integration' });
    await mongoose.connection.dropDatabase();
    await openPeopleDb(URI, { dbName: 'progress_summary_integration_people' });
    await peopleConn.dropDatabase();
    await Promise.all([User, Course, Topic, ProgressQuestion, QuestionProgress].map((m) => m.init()));

    const course = (courseId, extra = {}) => Course.create({ courseId, name: `Course ${courseId}`, subject: 'GS', fileName: 'a.pdf', fileUrl: 'u', progressEnabled: true, ...extra });
    const mmf = await course('MMF', { fileNames: ['Geography', 'Polity'], fileUrls: ['u1', 'u2'] });
    const other = await course('OTHER');
    await course('OFF', { progressEnabled: false });
    ids.mmf = mmf._id;

    // Geography: Unit 1 (3 points), Unit 2 (2 points); Polity: Unit A (1 point). OTHER: one unit.
    const unit = (c, fileIndex, name, order) => Topic.create({ course: c._id, fileIndex, name, order });
    const points = (t, n) => ProgressQuestion.insertMany(Array.from({ length: n }, (_, i) => ({ topic: t._id, course: t.course, fileIndex: t.fileIndex, questionText: `${t.name} ${i + 1}`, order: i + 1 })));
    const u2 = await unit(mmf, 0, 'Unit 2: Climatology', 2); // made first: order, not insertion, decides
    const u1 = await unit(mmf, 0, 'Unit 1: Geomorphology', 1);
    const ua = await unit(mmf, 1, 'Unit A: Preamble', 1);
    await unit(mmf, 0, 'Unit 3: Empty', 3);
    const ou = await unit(other, 0, 'Only unit', 1);
    const [p1] = [await points(u1, 3)];
    await points(u2, 2);
    const [pa] = [await points(ua, 1)];
    await points(ou, 4);

    const student = await User.create({ googleId: 'g-s', email: 's@test.dev', name: 's', purchasedCourses: [mmf._id] });
    const none = await User.create({ googleId: 'g-n', email: 'n@test.dev', name: 'n' });
    const admin = await User.create({ googleId: 'g-a', email: 'admin@test.dev', name: 'a' });
    for (const [k, u] of [['s', student], ['none', none], ['admin', admin]]) tokens[k] = jwt.sign({ userId: u._id, email: u.email }, 'test-secret');

    // The student ticked 2 of Unit 1's 3 points and the only Polity point; one more record is un-ticked
    await QuestionProgress.insertMany([
      { user: student._id, question: p1[0]._id, course: mmf._id, fileIndex: 0, completed: true },
      { user: student._id, question: p1[1]._id, course: mmf._id, fileIndex: 0, completed: true },
      { user: student._id, question: p1[2]._id, course: mmf._id, fileIndex: 0, completed: false },
      { user: student._id, question: pa[0]._id, course: mmf._id, fileIndex: 1, completed: true }
    ]);

    const app = express();
    app.use(express.json());
    app.use('/api/progress', progressRoutes);
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await peopleConn.dropDatabase();
    await mongoose.disconnect();
    await closePeopleDb();
  });

  test('a student sees only the trackers they own, with the first unfinished unit of each file', async () => {
    const r = await get('s');
    assert.equal(r.status, 200);
    assert.equal(r.data.courses.length, 1, 'not OTHER (not bought) and not OFF (no tracker)');
    const c = r.data.courses[0];
    assert.equal(c.name, 'Course MMF');
    assert.deepEqual([c.total, c.done], [6, 3]);
    const [geo, polity] = c.files;
    assert.deepEqual([geo.fileIndex, geo.name, geo.total, geo.done], [0, 'Geography', 5, 2]);
    assert.deepEqual(geo.next, { name: 'Unit 1: Geomorphology', total: 3, left: 1 }, 'syllabus order, un-ticked records do not count');
    assert.deepEqual([polity.name, polity.total, polity.done, polity.next], ['Polity', 1, 1, null], 'a finished file has no next unit');
  });

  test('nothing bought: an empty list; admins see every tracker', async () => {
    assert.deepEqual((await get('none')).data, { courses: [] });
    const admin = await get('admin');
    assert.deepEqual(admin.data.courses.map((c) => c.name).sort(), ['Course MMF', 'Course OTHER']);
    const other = admin.data.courses.find((c) => c.name === 'Course OTHER');
    assert.deepEqual(other.files[0].next, { name: 'Only unit', total: 4, left: 4 });
  });

  test('signed out: refused', async () => {
    const res = await fetch(`${base}/api/progress/summary`);
    assert.equal(res.status, 401);
  });
}
