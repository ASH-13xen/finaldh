import mongoose from 'mongoose';

// "Explain it simpler" requests that cost an AI call, per student per day (India time) - for the daily limit.
const mcqAiUsageSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  day: { type: String, required: true },
  count: { type: Number, default: 0 }
}, { timestamps: true });

mcqAiUsageSchema.index({ user: 1, day: 1 }, { unique: true });

export default mongoose.model('McqAiUsage', mcqAiUsageSchema);
