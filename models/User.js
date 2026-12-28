import mongoose from 'mongoose';
import { peopleConn } from '../config/peopleDb.js';

const userSchema = new mongoose.Schema({
  googleId: { type: String, required: true, unique: true },
  email: { type: String, required: true, unique: true },
  name: { type: String, required: true },
  fullName: { type: String },
  mobileNumber: { type: String },
  telegramUsername: { type: String },
  interestedCourses: { type: [String], default: [] },
  picture: { type: String },
  optionalSubject: { type: String, default: null },
  completedTopics: { type: [String], default: [] },
  purchasedCourses: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Course' }],
  purchasedMcqTests: [{ type: mongoose.Schema.Types.ObjectId, ref: 'McqTest' }],
  // Owning a subject unlocks every test in it - present and future - rather than a fixed
  // snapshot; see McqSubjectPricing and the isOwned checks in mcqController.js.
  purchasedMcqSubjects: [{ type: String }],
  // Abhyas (topic-wise practice) is bought separately from Kasauti: one entry per subject. Students who bought
  // the old MCQ test series (purchasedMcqSubjects) do not get Abhyas from that purchase.
  purchasedAbhyasSubjects: [{ type: String }],
  // Abhyas daily goal: questions a day the student aims for (0 = not set)
  mcqDailyGoal: { type: Number, default: 0, min: 0, max: 500 },
  downloadLimits: [{
    courseId: { type: String, required: true },
    downloadedCount: { type: Number, default: 0 },
    allowedCount: { type: Number, default: 1 }
  }]
}, { timestamps: true });

export default peopleConn.model('User', userSchema);
