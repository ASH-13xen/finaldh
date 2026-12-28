import mongoose from 'mongoose';

const tagSchema = new mongoose.Schema({
  section: { type: String, required: true },
  title: { type: String, default: '' },
  matched: { type: Boolean, default: true }
}, { _id: false });

const optionSchema = new mongoose.Schema({
  label: { type: String, required: true, enum: ['A', 'B', 'C', 'D'] },
  text: { type: String, required: true }
}, { _id: false });

// Audit trail for answer-key changes (made by an admin directly or by accepting a student's report).
const answerChangeSchema = new mongoose.Schema({
  changedAt: { type: Date, default: Date.now },
  changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  fromOption: { type: String, enum: ['A', 'B', 'C', 'D'] },
  toOption: { type: String, enum: ['A', 'B', 'C', 'D'] },
  explanationChanged: { type: Boolean, default: false },
  report: { type: mongoose.Schema.Types.ObjectId, ref: 'McqReport' },
  note: { type: String, default: '' }
}, { _id: false });

// Where a question was asked, parsed from the Word file's tag line ("[CDS (II) 2021]").
// "Expected: UPSC/CAPF PYQ" is stored word for word with expected: true.
const sourceSchema = new mongoose.Schema({
  label: { type: String, default: '' },   // what students see, e.g. "CDS (II) 2021"
  exam: { type: String, default: '' },    // family for filters/analysis: CSE, CDS, NDA, CAPF, ... 'Expected', 'Other'
  session: { type: String, default: '' },
  year: { type: Number, default: null },
  expected: { type: Boolean, default: false },
  cse: { type: Boolean, default: false }, // asked in UPSC Civil Services prelims
  raw: { type: String, default: '' }
}, { _id: false });

// How everyone who answered it did - powers "how others answered", community difficulty and
// "easy misses". Counted once per student (their first answer), never from repeats.
const communityStatsSchema = new mongoose.Schema({
  attempts: { type: Number, default: 0 },
  correct: { type: Number, default: 0 },
  A: { type: Number, default: 0 },
  B: { type: Number, default: 0 },
  C: { type: Number, default: 0 },
  D: { type: Number, default: 0 },
  timeTotal: { type: Number, default: 0 }, // seconds, summed over timed answers
  timeCount: { type: Number, default: 0 }
}, { _id: false });

const mcqQuestionSchema = new mongoose.Schema({
  // Test questions belong to a test. Question-bank (Abhyas) questions have no test - see `bank`.
  test: { type: mongoose.Schema.Types.ObjectId, ref: 'McqTest', required: function () { return !this.bank; } },
  order: { type: Number, required: true },
  questionText: { type: String, required: true },
  options: { type: [optionSchema], required: true },
  correctOption: { type: String, required: true, enum: ['A', 'B', 'C', 'D'] }, // never sent to the client before submission
  explanation: { type: String, default: '' }, // never sent to the client before submission
  difficulty: { type: String, enum: ['Easy', 'Medium', 'Hard'], default: 'Medium' },
  marks: { type: Number, default: null }, // overrides McqTest.marksPerQuestion when set
  tags: { type: [tagSchema], default: [] },
  rawTags: { type: [String], default: [] },
  examSource: { type: String, default: '' }, // real exam/year this question is attributed to, e.g. "UPSC IES 2023"
  questionType: { type: String, enum: ['conceptual', 'factual'], default: 'conceptual' },

  // false = retired: no longer used in new attempts, but kept because past attempts, flags and reports
  // still point at it. (Hard-deleting a question that has attempts would orphan all of them.)
  isActive: { type: Boolean, default: true },
  answerHistory: { type: [answerChangeSchema], default: [] },

  // ---- Word-file questions (question bank and full tests) ----
  bank: { type: Boolean, default: false },     // true = lives in the Abhyas question bank (no test)
  subject: { type: String, default: '' },
  part: { type: String, default: '' },         // the Word file's title line, when a subject is built from several files
  partOrder: { type: Number, default: 0 },
  topic: { type: String, default: '' },        // Heading 1
  topicOrder: { type: Number, default: 0 },
  subtopic: { type: String, default: '' },     // Heading 2
  subtopicOrder: { type: Number, default: 0 },
  numberInFile: { type: Number, default: null },
  source: { type: sourceSchema, default: undefined },
  alsoAsked: { type: [sourceSchema], default: undefined }, // the same question in other exams/years
  verified: { type: Boolean, default: false },  // "Key check: verified against a published answer key"
  format: { type: String, default: '' },        // map | assertion | match | sequence | statements | direct
  images: { type: [mongoose.Schema.Types.ObjectId], ref: 'McqImage', default: undefined },
  hash: { type: String, default: '' },          // text fingerprint: re-uploads update a question instead of duplicating it
  reviewNotes: { type: [String], default: undefined }, // what the importer wants a person to check
  importId: { type: mongoose.Schema.Types.ObjectId, ref: 'McqImport', default: undefined },
  // A test question copied from the bank: stats are pooled on the bank question
  bankQuestion: { type: mongoose.Schema.Types.ObjectId, ref: 'McqQuestion', default: undefined },
  // Bank questions only - who may see it:
  //   'abhyas'  (default) topic-wise practice only
  //   'kasauti' held back for Kasauti tests, hidden from Abhyas so test questions stay unseen
  //   'both'    a small subtopic (3 or fewer questions): in Abhyas and also usable in tests
  pool: { type: String, enum: ['abhyas', 'kasauti', 'both'], default: undefined },
  // Bank questions only: the Kasauti full test that used it (each question goes into one full test)
  usedInFullTest: { type: mongoose.Schema.Types.ObjectId, ref: 'McqTest', default: undefined },
  stats: { type: communityStatsSchema, default: undefined },
  // "Explain it simpler": written by AI the first time a student asks, then saved and shown to everyone
  simpleExplanation: {
    type: new mongoose.Schema({ text: String, model: String, createdAt: Date }, { _id: false }),
    default: undefined
  }
}, { timestamps: true });

mcqQuestionSchema.index({ test: 1, order: 1 });
mcqQuestionSchema.index({ 'tags.section': 1 });
mcqQuestionSchema.index({ bank: 1, subject: 1, isActive: 1, partOrder: 1, topicOrder: 1, subtopicOrder: 1, numberInFile: 1 });
mcqQuestionSchema.index({ subject: 1, bank: 1, hash: 1 });

export default mongoose.model('McqQuestion', mcqQuestionSchema);
