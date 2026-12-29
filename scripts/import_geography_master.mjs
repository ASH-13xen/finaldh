#!/usr/bin/env node
// Load the parsed Geography Master File (scripts/parse_geography_master.mjs) into Mongo: topics +
// diagrams, the peripheral knowledge box of each topic, and the UPSC PYQs under their topics.
//
//   node scripts/import_geography_master.mjs [--file data/geography_master.json] \
//     [--pyqs data/geography_pyq.json] [--overwrite-extras] [--dry-run]
//
// Safe to re-run: topics are matched by importKey and PYQs by sourceRef, so ids (and the progress,
// notes and placements that point at them) stay. Extras already on a topic are kept unless
// --overwrite-extras, and a PYQ's topics are only set when it is first added. Themes start as
// Draft — publish them from Admin → Master File Data.
//
// The PYQs go in a bank of their own (PYQ_SUBJECT), never in the existing "Geography" practice bank.

import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import EconomyTopic from '../models/EconomyTopic.js';
import EconomyTheme from '../models/EconomyTheme.js';
import QuestionBank from '../models/QuestionBank.js';
import QuizQuestion from '../models/QuizQuestion.js';
import { importParsed, uploadParsedImages, normaliseParsed } from '../utils/economyImport.js';
import { mapBankRow } from '../utils/bankImport.js';
import { getSubject } from '../utils/masterSubjects.js';

dotenv.config({ quiet: true });
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const val = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const PYQ_SUBJECT = 'Geography UPSC PYQs';

const file = val('file', 'data/geography_master.json');
const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
const pyqRows = JSON.parse(fs.readFileSync(val('pyqs', 'data/geography_pyq.json'), 'utf8'));
const dryRun = flag('dry-run');

await mongoose.connect(process.env.MONGODB_URI);
console.log(`db: ${mongoose.connection.db.databaseName}${dryRun ? ' (dry run — nothing written)' : ''}`);
try {
  // ---- topics + diagrams
  if (!dryRun) console.log('images:', JSON.stringify(await uploadParsedImages(parsed, path.resolve(`${file.replace(/\.json$/i, '')}_images`), 'geography')));
  const report = await importParsed(parsed, { subject: 'geography', overwriteEdited: flag('overwrite-edited'), dryRun });
  console.log('topics:', JSON.stringify(report));
  if (report.errors.length) throw new Error('some topics were not imported — see the errors above');

  // normaliseParsed keeps the file's order, so topic i of the file has import key i
  const keys = normaliseParsed(parsed, 'geography').topics.map((t) => t.importKey);
  const keyOfRef = new Map(parsed.topics.map((t, i) => [t.ref, keys[i]]));
  const saved = await EconomyTopic.find({ importKey: { $in: keys } }).select('importKey').lean();
  const idOfKey = new Map(saved.map((t) => [t.importKey, t._id]));

  // ---- peripheral knowledge
  const extras = parsed.topics.map((t, i) => ({ key: keys[i], research: t.research })).filter((x) => x.research);
  if (!dryRun) {
    const r = await EconomyTopic.bulkWrite(extras.map((x) => ({
      updateOne: {
        filter: { importKey: x.key, ...(flag('overwrite-extras') ? {} : { extrasStatus: 'none', research: '' }) },
        update: { $set: { research: x.research, extrasStatus: 'published' } },
      },
    })), { ordered: false });
    console.log(`peripheral knowledge: ${extras.length} in the file, ${r.modifiedCount} written`);
  } else console.log(`peripheral knowledge: ${extras.length} in the file`);

  // ---- PYQs
  const mapped = pyqRows.map((row) => ({ row, ...mapBankRow(row) }));
  for (const m of mapped.filter((x) => x.skip)) console.log(`  PYQ skipped ${m.row.source_ref}: ${m.skip.reason}`);
  const good = mapped.filter((m) => m.doc);
  console.log(`PYQs: ${good.length} usable, ${good.filter((m) => m.row.topics.length).length} under a topic`);
  if (!dryRun) {
    if (!(await QuestionBank.exists({ subject: PYQ_SUBJECT }))) {
      await QuestionBank.create({ subject: PYQ_SUBJECT, title: 'Geography — UPSC PYQs (Master File)', order: await QuestionBank.countDocuments({}) });
    }
    const r = await QuizQuestion.bulkWrite(good.map(({ row, doc }, seq) => {
      const { whyCorrect, aiStatus, ...body } = doc;           // explanations added later must survive a re-import
      const ids = row.topics.map((ref) => idOfKey.get(keyOfRef.get(ref))).filter(Boolean);
      if (ids.length !== row.topics.length) console.log(`  ${row.source_ref}: a topic was not found`);
      return {
        updateOne: {
          filter: { subject: PYQ_SUBJECT, sourceRef: doc.sourceRef },
          update: {
            $set: { ...body, topic: row.topic, seq },          // the sub-theme's own spelling, not bankImport's title case
            $setOnInsert: { whyCorrect, aiStatus, econTopics: ids, econTag: { by: ids.length ? 'admin' : null, confidence: null, at: new Date() } },
          },
          upsert: true,
        },
      };
    }));
    console.log(`  ${r.upsertedCount} added, ${r.modifiedCount} updated in bank "${PYQ_SUBJECT}"`);

    // each theme's PYQs tab practises its sub-themes' questions (this also covers the PYQs with no topic)
    const themeOfSection = new Map(parsed.topics.map((t) => [t.section.replace(/^\S+\s/, ''), getSubject('geography').themeForTopic(t)]));
    const topicsOfTheme = {};
    for (const { row } of good) (topicsOfTheme[themeOfSection.get(row.topic)] ||= new Set()).add(row.topic);
    for (const [key, set] of Object.entries(topicsOfTheme)) {
      const u = await EconomyTheme.updateOne({ key, 'pyq.subject': { $in: ['', PYQ_SUBJECT, null] } }, { $set: { pyq: { subject: PYQ_SUBJECT, topics: [...set] } } });
      if (!u.matchedCount) console.log(`  theme "${key}": PYQ link left as the admin set it`);
    }
  }
} finally {
  await mongoose.disconnect();
}
