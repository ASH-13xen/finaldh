// Loads a built corpus (scripts/interview/pipeline.mjs build) into the content database, replacing the
// previous one. Admin corrections made after a seed are lost by the next seed of the same years, so
// re-seed only after re-parsing.
import mongoose from 'mongoose';
import InterviewTranscript from '../../models/InterviewTranscript.js';
import InterviewQuestion from '../../models/InterviewQuestion.js';
import InterviewFamily from '../../models/InterviewFamily.js';
import InterviewMeta from '../../models/InterviewMeta.js';
import { invalidateCorpusIndex } from './corpusIndex.js';

const BATCH = 2000;

const insertInBatches = async (Model, docs, log, label) => {
  for (let i = 0; i < docs.length; i += BATCH) {
    await Model.insertMany(docs.slice(i, i + BATCH), { ordered: false, lean: true });
    if (log && docs.length > BATCH) log(`  ${label}: ${Math.min(i + BATCH, docs.length)}/${docs.length}`);
  }
};

// The corpus-wide facts and the latest season ("2026 Interviews", lib/interview/season.js) go with the corpus.
const saveMeta = async (meta, season) => {
  if (meta) await InterviewMeta.findOneAndUpdate({ key: 'corpus' }, { key: 'corpus', data: meta }, { upsert: true });
  else await InterviewMeta.deleteOne({ key: 'corpus' });
  if (season) await InterviewMeta.findOneAndUpdate({ key: 'season' }, { key: 'season', data: season }, { upsert: true });
  else await InterviewMeta.deleteOne({ key: 'season' });
};

export const seedCorpus = async ({ transcripts, questions, families, meta = null }, { log, season = null } = {}) => {
  await Promise.all([InterviewTranscript.init(), InterviewQuestion.init(), InterviewFamily.init()]);
  await InterviewQuestion.deleteMany({});
  await InterviewTranscript.deleteMany({});
  await InterviewFamily.deleteMany({});

  const famId = new Map(families.map((f) => [f.key, new mongoose.Types.ObjectId()]));
  const trId = new Map(transcripts.map((t) => [t.key, new mongoose.Types.ObjectId()]));

  await insertInBatches(InterviewFamily, families.map(({ vec, ...f }) => ({
    _id: famId.get(f.key),
    ...f,
    ...(vec ? { vec: Buffer.from(vec, 'base64') } : {})
  })), log, 'families');

  await insertInBatches(InterviewTranscript, transcripts.map((t) => ({ _id: trId.get(t.key), ...t })), log, 'transcripts');

  await insertInBatches(InterviewQuestion, questions.map(({ transcriptKey, familyKey, ...q }) => ({
    ...q,
    transcript: trId.get(transcriptKey),
    family: familyKey ? famId.get(familyKey) : null
  })), log, 'questions');

  await saveMeta(meta, season);

  invalidateCorpusIndex();
  return { transcripts: transcripts.length, questions: questions.length, families: families.length };
};

// Pairs each new family with the old family most of its questions came from (largest overlaps first, each old
// family used once), so it keeps that family's id. Returns the new key -> id map and, for every old family that
// has no successor, the id of the new family holding most of its questions (to repair links that pointed at it).
export const matchFamilies = (questions, families, oldQuestionFamily) => {
  const overlap = new Map(); // new family key -> Map(old family id -> questions in common)
  const oldTo = new Map(); // old family id -> Map(new family key -> questions in common)
  for (const q of questions) {
    const old = oldQuestionFamily.get(q.key);
    if (!old || !q.familyKey) continue;
    if (!overlap.has(q.familyKey)) overlap.set(q.familyKey, new Map());
    overlap.get(q.familyKey).set(old, (overlap.get(q.familyKey).get(old) || 0) + 1);
    if (!oldTo.has(old)) oldTo.set(old, new Map());
    oldTo.get(old).set(q.familyKey, (oldTo.get(old).get(q.familyKey) || 0) + 1);
  }
  const pairs = [];
  for (const [fk, m] of overlap) for (const [old, n] of m) pairs.push([fk, old, n]);
  pairs.sort((a, b) => b[2] - a[2] || a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
  const famId = new Map();
  const used = new Set();
  for (const [fk, old] of pairs) {
    if (famId.has(fk) || used.has(old)) continue;
    famId.set(fk, old);
    used.add(old);
  }
  let fresh = 0;
  for (const f of families) if (!famId.has(f.key)) { famId.set(f.key, String(new mongoose.Types.ObjectId())); fresh++; }
  const successor = new Map();
  for (const [old, m] of oldTo) {
    if (used.has(old)) continue;
    const best = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    if (best) successor.set(old, famId.get(best[0]));
  }
  return { famId, kept: used.size, fresh, successor };
};

const writeInBatches = async (Model, ops, log, label) => {
  for (let i = 0; i < ops.length; i += BATCH) {
    await Model.bulkWrite(ops.slice(i, i + BATCH), { ordered: false, timestamps: false });
    if (log && ops.length > BATCH) log(`  ${label}: ${Math.min(i + BATCH, ops.length)}/${ops.length}`);
  }
};

// Loads a corpus over the one in the database, keeping ids: transcripts and questions by their keys ("<year>-<seq>",
// "<year>-<seq>-<n>", stable while a year's parse is reused), families by matchFamilies. Links students keep
// (saved questions, predictions, the published guide) go on pointing at the same questions. Nothing is emptied
// first: documents are replaced in place, new ones added, and what is left over removed at the end. Returns the
// counts and, in `successor`, old family ids that were removed -> the family that took most of their questions.
export const seedCorpusKeepIds = async ({ transcripts, questions, families, meta = null }, { log, season = null, dryRun = false } = {}) => {
  await Promise.all([InterviewTranscript.init(), InterviewQuestion.init(), InterviewFamily.init()]);
  const oldT = new Map();
  for await (const t of InterviewTranscript.find().select('key').lean().cursor()) oldT.set(t.key, String(t._id));
  const oldQ = new Map();
  const oldQuestionFamily = new Map();
  for await (const q of InterviewQuestion.find().select('key family').lean().cursor()) {
    oldQ.set(q.key, String(q._id));
    if (q.family) oldQuestionFamily.set(q.key, String(q.family));
  }
  const oldFamilyCount = await InterviewFamily.countDocuments();

  const { famId, kept, fresh, successor } = matchFamilies(questions, families, oldQuestionFamily);
  const oid = (s) => new mongoose.Types.ObjectId(s);
  const trId = new Map(transcripts.map((t) => [t.key, oldT.get(t.key) || String(new mongoose.Types.ObjectId())]));
  const qId = new Map(questions.map((q) => [q.key, oldQ.get(q.key) || String(new mongoose.Types.ObjectId())]));
  const ids = {
    transcripts: { kept: transcripts.filter((t) => oldT.has(t.key)).length, added: transcripts.filter((t) => !oldT.has(t.key)).length, removed: [...oldT.keys()].filter((k) => !trId.has(k)).length },
    questions: { kept: questions.filter((q) => oldQ.has(q.key)).length, added: questions.filter((q) => !oldQ.has(q.key)).length, removed: [...oldQ.keys()].filter((k) => !qId.has(k)).length },
    families: { kept, added: fresh, removed: oldFamilyCount - kept, withSuccessor: successor.size }
  };
  const out = { transcripts: transcripts.length, questions: questions.length, families: families.length, ids, successor };
  if (dryRun) return out;

  // Family keys are handed out afresh by each build: park the old ones so no replace collides with a key in use.
  await InterviewFamily.updateMany({}, [{ $set: { key: { $concat: ['old-', { $toString: '$_id' }] } } }], { updatePipeline: true });
  await writeInBatches(InterviewFamily, families.map(({ vec, ...f }) => ({
    replaceOne: { filter: { _id: oid(famId.get(f.key)) }, replacement: { ...f, ...(vec ? { vec: Buffer.from(vec, 'base64') } : {}), createdAt: new Date(), updatedAt: new Date() }, upsert: true }
  })), log, 'families');
  await writeInBatches(InterviewTranscript, transcripts.map((t) => ({
    replaceOne: { filter: { _id: oid(trId.get(t.key)) }, replacement: { ...t, createdAt: new Date(), updatedAt: new Date() }, upsert: true }
  })), log, 'transcripts');
  await writeInBatches(InterviewQuestion, questions.map(({ transcriptKey, familyKey, ...q }) => ({
    replaceOne: {
      filter: { _id: oid(qId.get(q.key)) },
      replacement: { ...q, transcript: oid(trId.get(transcriptKey)), family: familyKey ? oid(famId.get(familyKey)) : null, createdAt: new Date(), updatedAt: new Date() },
      upsert: true
    }
  })), log, 'questions');

  // Leftovers: questions and transcripts no longer in the corpus, families no new family took over.
  await InterviewQuestion.deleteMany({ key: { $nin: questions.map((q) => q.key) } });
  await InterviewTranscript.deleteMany({ key: { $nin: transcripts.map((t) => t.key) } });
  await InterviewFamily.deleteMany({ key: /^old-/ });

  await saveMeta(meta, season);
  invalidateCorpusIndex();
  return out;
};
