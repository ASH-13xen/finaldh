import mongoose from 'mongoose';

// On/off switches an admin flips from the site (see lib/featureSwitches.js), e.g. 'abhyas_live'.
// Kept apart from SiteContent so the generic site-content endpoint cannot change them.
const featureSwitchSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  on: { type: Boolean, default: false },
  changedBy: { type: String, default: '' }, // the admin's name and email, shown on the admin page
  changedAt: { type: Date, default: null }
}, { timestamps: true });

export default mongoose.model('FeatureSwitch', featureSwitchSchema);
