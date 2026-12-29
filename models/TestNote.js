import mongoose from 'mongoose';

// Test Notes — the notes file that comes with a Prelims test ("Test07_Notes.docx"), kept apart from
// the Master File. The admin uploads one Word file per test (TestNoteSet); it is split into its
// numbered topics (TestNoteTopic). Each topic is filed under a chapter of the subject's syllabus
// (models/SubjectSyllabus.js) and gets the UPSC PYQs (QuizQuestion, same subject) that test it, so a
// student reads every test's notes chapter by chapter. See utils/testNotes.js.

const testNoteSetSchema = new mongoose.Schema({
  subject: { type: String, required: true, trim: true },   // same string as SubjectSyllabus.subject
  title: { type: String, required: true, trim: true },     // "Test 07"
  fileName: { type: String, default: '' },
  order: { type: Number, default: 0 },                     // tests list in this order (then by date)
  isPublished: { type: Boolean, default: false },
}, { timestamps: true });

const blockSchema = new mongoose.Schema({
  lvl: { type: Number, default: 0 },   // 0 = ● point, 1 = ➢ sub-point, 2 = – detail
  text: { type: String, default: '' },
}, { _id: false });

// chapter: a syllabus chapter key, OTHER for topics outside the subject (current affairs etc.),
// or '' while not yet placed. placedBy 'admin' is never overwritten by an AI run; same for pyqBy.
export const OTHER = 'other';

const testNoteTopicSchema = new mongoose.Schema({
  set: { type: mongoose.Schema.Types.ObjectId, ref: 'TestNoteSet', required: true, index: true },
  subject: { type: String, required: true },
  number: { type: Number, required: true },
  title: { type: String, required: true },
  blocks: { type: [blockSchema], default: [] },
  hidden: { type: Boolean, default: false },

  chapter: { type: String, default: '' },
  placedBy: { type: String, enum: ['ai', 'admin', null], default: null },
  confidence: { type: Number, default: null },

  pyqs: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'QuizQuestion' }], default: [] },
  pyqBy: { type: String, enum: ['ai', 'admin', null], default: null },
  pyqsAt: { type: Date, default: null },
}, { timestamps: true });

testNoteTopicSchema.index({ subject: 1, chapter: 1 });

export const TestNoteSet = mongoose.model('TestNoteSet', testNoteSetSchema);
export const TestNoteTopic = mongoose.model('TestNoteTopic', testNoteTopicSchema);
