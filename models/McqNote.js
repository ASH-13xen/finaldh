import mongoose from 'mongoose';

// A student's own one-line note on an Abhyas question. Shown again whenever the question comes back,
// in the review, and on the My notes page.
const mcqNoteSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  question: { type: mongoose.Schema.Types.ObjectId, ref: 'McqQuestion', required: true },
  subject: { type: String, default: '' },
  topic: { type: String, default: '' },
  subtopic: { type: String, default: '' },
  text: { type: String, required: true, maxlength: 300 }
}, { timestamps: true });

mcqNoteSchema.index({ user: 1, question: 1 }, { unique: true });
mcqNoteSchema.index({ user: 1, subject: 1, updatedAt: -1 });

export default mongoose.model('McqNote', mcqNoteSchema);
