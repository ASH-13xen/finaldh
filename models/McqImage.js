import mongoose from 'mongoose';

// Pictures from the Word files (maps, diagrams). Small (15-80 KB each), so they live in MongoDB and are
// served by /api/mcq/images/:id - no extra storage service needed, and they import in tests too.
// Deduplicated by content hash, so re-uploading a file never stores a picture twice.
const mcqImageSchema = new mongoose.Schema({
  sha1: { type: String, required: true, unique: true },
  contentType: { type: String, required: true },
  size: { type: Number, default: 0 },
  data: { type: Buffer, required: true }
}, { timestamps: true });

export default mongoose.model('McqImage', mcqImageSchema);
