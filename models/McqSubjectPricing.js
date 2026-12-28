import mongoose from 'mongoose';

// A subject's prices, set by admin. Abhyas and Kasauti are sold separately:
//   Kasauti - every test in the subject, present and future (top-level fields; User.purchasedMcqSubjects)
//   Abhyas  - topic-wise practice from the subject's question bank (`abhyas`; User.purchasedAbhyasSubjects)
// Abhyas lives in a sub-document so the collection's unique index on `subject` stays as it is.
const abhyasPriceSchema = new mongoose.Schema({
  price: { type: Number, default: 500 },
  discountedPrice: { type: Number, default: 0 },
  useDiscount: { type: Boolean, default: false },
  isFree: { type: Boolean, default: false }
}, { _id: false });

const mcqSubjectPricingSchema = new mongoose.Schema({
  subject: { type: String, required: true, unique: true },
  price: { type: Number, required: true, default: 999 },
  discountedPrice: { type: Number, default: 0 },
  useDiscount: { type: Boolean, default: false },
  // Whole subject free for everyone (e.g. a launch offer). Off by default.
  isFree: { type: Boolean, default: false },
  // How many Abhyas questions of every subtopic anyone can practise before buying (0 = none)
  previewCount: { type: Number, default: 0, min: 0, max: 50 },
  // Abhyas price; absent = Abhyas of this subject is not on sale yet
  abhyas: { type: abhyasPriceSchema, default: undefined }
}, { timestamps: true });

export default mongoose.model('McqSubjectPricing', mcqSubjectPricingSchema);
