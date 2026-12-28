import mongoose from 'mongoose';

// What one student knows about one question-bank question (Abhyas). Drives "new / mistakes / due for
// revision", per-subtopic progress and mastery. Spaced revision is a simple Leitner box: a correct
// answer moves the question up a box (revisit later), a wrong one sends it back to box 0 (revisit soon).
export const REVIEW_DAYS = [1, 3, 7, 16, 35, 90]; // box 0..5

const mcqPracticeItemSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  question: { type: mongoose.Schema.Types.ObjectId, ref: 'McqQuestion', required: true },
  subject: { type: String, required: true },
  topic: { type: String, default: '' },
  subtopic: { type: String, default: '' },
  seen: { type: Number, default: 0 },
  correct: { type: Number, default: 0 },
  firstResult: { type: String, enum: ['correct', 'wrong', 'skipped'], default: undefined },
  lastResult: { type: String, enum: ['correct', 'wrong', 'skipped'], default: undefined },
  lastSelected: { type: String, default: null },
  lastAnsweredAt: { type: Date, default: null },
  box: { type: Number, default: 0 },
  nextReviewAt: { type: Date, default: null },
  totalTimeSeconds: { type: Number, default: 0 }
}, { timestamps: true });

mcqPracticeItemSchema.index({ user: 1, question: 1 }, { unique: true });
mcqPracticeItemSchema.index({ user: 1, subject: 1, topic: 1, subtopic: 1 });
mcqPracticeItemSchema.index({ user: 1, subject: 1, nextReviewAt: 1 });

export default mongoose.model('McqPracticeItem', mcqPracticeItemSchema);
