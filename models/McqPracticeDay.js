import mongoose from 'mongoose';

// Questions answered per student per day (India time) - powers the streak and the activity strip.
const mcqPracticeDaySchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  day: { type: String, required: true }, // 'YYYY-MM-DD' in Asia/Kolkata
  answered: { type: Number, default: 0 },
  correct: { type: Number, default: 0 },
  seconds: { type: Number, default: 0 }
}, { timestamps: true });

mcqPracticeDaySchema.index({ user: 1, day: 1 }, { unique: true });

export default mongoose.model('McqPracticeDay', mcqPracticeDaySchema);
