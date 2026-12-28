import mongoose from 'mongoose';

// One Word file imported by an admin - either into the Abhyas question bank or as a Kasauti full test.
// Keeps the check report and what changed, so the admin can see the history of uploads.
const mcqImportSchema = new mongoose.Schema({
  target: { type: String, enum: ['bank', 'test'], required: true },
  subject: { type: String, required: true },
  part: { type: String, default: '' },
  fileName: { type: String, default: '' },
  test: { type: mongoose.Schema.Types.ObjectId, ref: 'McqTest' },
  uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  uploadedByEmail: { type: String, default: '' },
  counts: { type: mongoose.Schema.Types.Mixed, default: {} },          // parser counts
  result: { type: mongoose.Schema.Types.Mixed, default: {} },          // created / updated / unchanged / retired
  fileIssues: { type: [String], default: [] },
  createdIds: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  retiredIds: { type: [mongoose.Schema.Types.ObjectId], default: [] }
}, { timestamps: true });

mcqImportSchema.index({ subject: 1, createdAt: -1 });

export default mongoose.model('McqImport', mcqImportSchema);
