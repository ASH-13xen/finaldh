import mongoose from 'mongoose';

// When a student first reached "Mastered" in an Abhyas subtopic (for the subtopic report card).
const mcqSubtopicMasterySchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  subject: { type: String, required: true },
  topic: { type: String, default: '' },
  subtopic: { type: String, default: '' },
  masteredAt: { type: Date, required: true }
}, { timestamps: true });

mcqSubtopicMasterySchema.index({ user: 1, subject: 1, topic: 1, subtopic: 1 }, { unique: true });

export default mongoose.model('McqSubtopicMastery', mcqSubtopicMasterySchema);
