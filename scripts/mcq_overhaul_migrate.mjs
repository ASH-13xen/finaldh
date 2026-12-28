// One-off move to the Word-file MCQ system (Abhyas + Kasauti). "Start fresh, but keep the old ones":
//
//   node scripts/mcq_overhaul_migrate.mjs            dry run - prints what would happen, changes nothing
//   node scripts/mcq_overhaul_migrate.mjs --apply    does it (asks nothing; run the dry run first)
//   node scripts/mcq_overhaul_migrate.mjs --undo migration-backups/mcq-overhaul-<time>.json
//
// --apply:
//   1. writes every old MCQ test, question, attempt, attempt allowance, bookmark and question report to
//      migration-backups/mcq-overhaul-<time>.json (outside git), and copies them into archive_* collections
//      in the same database (a second copy that needs no file);
//   2. removes them from the live collections, so students start with a clean slate;
//   Prices (mcqsubjectpricings), students' purchases (users.purchasedMcqSubjects) and payment records are
//   NOT touched: one purchase per subject unlocks both Abhyas and Kasauti, so an old buyer of a subject
//   gets both - as long as the new subject has the same name (see the printed list of buyers).
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { openPeopleDb, peopleConn } from '../config/peopleDb.js';

const COLLECTIONS = ['mcqtests', 'mcqquestions', 'mcqattempts', 'mcqattemptquotas', 'mcqflags', 'mcqreports'];
const args = process.argv.slice(2);
const apply = args.includes('--apply');
const undoFile = args.includes('--undo') ? args[args.indexOf('--undo') + 1] : null;

await mongoose.connect(process.env.MONGODB_URI);
await openPeopleDb();
const db = mongoose.connection.db;

const EJSON = mongoose.mongo.BSON.EJSON;

if (undoFile) {
  const backup = EJSON.parse(fs.readFileSync(undoFile, 'utf8'), { relaxed: false });
  for (const name of COLLECTIONS) {
    const docs = backup.collections[name] || [];
    if (!docs.length) continue;
    const res = await db.collection(name).bulkWrite(docs.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })), { ordered: false });
    console.log(`restored ${name}: ${res.upsertedCount + res.modifiedCount} of ${docs.length}`);
  }
  console.log('Undo finished. (The archive_* copies were left in place.)');
  await mongoose.disconnect(); await peopleConn.close();
  process.exit(0);
}

// --- what is there now ---
const snapshot = {};
for (const name of COLLECTIONS) snapshot[name] = await db.collection(name).find({ bank: { $ne: true } }).toArray();
// Questions imported from Word files (bank or full tests) are the NEW system - never archive those.
snapshot.mcqquestions = snapshot.mcqquestions.filter((q) => !q.importId && !q.bankQuestion);
const newTestIds = new Set((await db.collection('mcqtests').find({ kind: { $in: ['full', 'sectional'] } }).project({ _id: 1 }).toArray()).map((t) => String(t._id)));
snapshot.mcqtests = snapshot.mcqtests.filter((t) => !newTestIds.has(String(t._id)));
const oldTestIds = new Set(snapshot.mcqtests.map((t) => String(t._id)));
snapshot.mcqquestions = snapshot.mcqquestions.filter((q) => !q.test || oldTestIds.has(String(q.test)));
snapshot.mcqattempts = snapshot.mcqattempts.filter((a) => !['bank', 'mastery'].includes(a.source) && (!a.test || oldTestIds.has(String(a.test))));
snapshot.mcqattemptquotas = snapshot.mcqattemptquotas.filter((q) => oldTestIds.has(String(q.test)));
const oldQuestionIds = new Set(snapshot.mcqquestions.map((q) => String(q._id)));
snapshot.mcqflags = snapshot.mcqflags.filter((f) => oldQuestionIds.has(String(f.question)));
snapshot.mcqreports = snapshot.mcqreports.filter((r) => oldQuestionIds.has(String(r.question)));

const pricing = await db.collection('mcqsubjectpricings').find({}).toArray();
const buyers = await peopleConn.db.collection('users').find({ purchasedMcqSubjects: { $exists: true, $ne: [] } }).project({ email: 1, fullName: 1, name: 1, purchasedMcqSubjects: 1 }).toArray();

console.log(apply ? '== APPLYING ==' : '== DRY RUN (nothing changes; add --apply to do it) ==');
for (const name of COLLECTIONS) console.log(`  ${name.padEnd(18)} ${snapshot[name].length} to archive`);
console.log('  tests:', snapshot.mcqtests.map((t) => `${t.subject} / ${t.title}${t.isPublished ? ' (published)' : ''}`).join(' | ') || 'none');
console.log(`  pricing rows (kept as they are): ${pricing.map((p) => `${p.subject} Rs${p.useDiscount ? p.discountedPrice : p.price}`).join(', ') || 'none'}`);
console.log(`  students who bought an old subject (kept; it now unlocks Abhyas + Kasauti of the subject with that exact name): ${buyers.length}`);
for (const b of buyers) console.log(`    - ${b.fullName || b.name || ''} <${b.email}>: ${b.purchasedMcqSubjects.join(', ')}`);

if (!apply) { await mongoose.disconnect(); await peopleConn.close(); process.exit(0); }

const dir = path.join(process.cwd(), 'migration-backups');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `mcq-overhaul-${Date.now()}.json`);
const body = { createdAt: new Date(), collections: snapshot, pricing };
fs.writeFileSync(file, EJSON.stringify(body, { relaxed: false }));
console.log('backup written:', file);

for (const name of COLLECTIONS) {
  const docs = snapshot[name];
  if (!docs.length) continue;
  await db.collection(`archive_${name}`).bulkWrite(docs.map((d) => ({ replaceOne: { filter: { _id: d._id }, replacement: d, upsert: true } })), { ordered: false });
  const res = await db.collection(name).deleteMany({ _id: { $in: docs.map((d) => d._id) } });
  console.log(`archived ${name}: ${res.deletedCount}`);
}
console.log('Done. To put the old tests back: node scripts/mcq_overhaul_migrate.mjs --undo', path.relative(process.cwd(), file));
await mongoose.disconnect();
await peopleConn.close();
