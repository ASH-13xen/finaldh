import mongoose from 'mongoose';

// What a Master File subject shows (Admin → Master File Data → Show / hide), plus metadata for
// admin-created subjects (title, blurb, themes, pyqSubject). One doc per subject; `show` holds
// only the parts an admin has switched, e.g. { notes: false } — a missing part is on.
// The list of parts is utils/masterVisibility.js.
const themeDefSchema = new mongoose.Schema({
  key: { type: String, required: true },
  title: { type: String, required: true },
  order: { type: Number, default: 0 },
}, { _id: false });

const brandSchema = new mongoose.Schema({
  key: { type: String, required: true },
  title: { type: String, required: true },
  blurb: { type: String, default: '' },
  color: { type: String, default: '' },
  show: { type: Map, of: Boolean, default: {} },
  themes: { type: [themeDefSchema], default: [] },
}, { timestamps: true, _id: false });

const masterSettingSchema = new mongoose.Schema({
  subject: { type: String, required: true, unique: true },
  show: { type: Map, of: Boolean, default: {} },
  // Set for subjects created from the Admin panel (built-in subjects live in utils/masterSubjects.js).
  isDynamic: { type: Boolean, default: false },
  title: { type: String, default: '' },
  blurb: { type: String, default: '' },
  color: { type: String, default: '' },
  pyqSubject: { type: String, default: '' },
  themes: { type: [themeDefSchema], default: [] },
  // Additional coaching-brand Master Files inside this subject (e.g. Vajiram, PW).
  // The root doc's show / themes represent the default Master File (brand = 'default').
  brands: { type: [brandSchema], default: [] },
}, { timestamps: true });

export default mongoose.model('MasterSetting', masterSettingSchema);
