import FeatureSwitch from '../models/FeatureSwitch.js';

// Switches an admin flips from the site instead of an environment variable. Read on almost every Abhyas
// request, so each value is kept in memory for CACHE_MS; flipping a switch on this server takes effect at
// once, and on any other server instance within CACHE_MS.
const CACHE_MS = 30 * 1000;
const cache = new Map(); // key -> { doc, at }

export const ABHYAS_SWITCH = 'abhyas_live';

export async function readSwitch(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.doc;
  const doc = await FeatureSwitch.findOne({ key }).lean();
  const view = { on: !!doc?.on, changedBy: doc?.changedBy || '', changedAt: doc?.changedAt || null };
  cache.set(key, { doc: view, at: Date.now() });
  return view;
}

export async function writeSwitch(key, on, adminUser) {
  const changedBy = [adminUser?.name, adminUser?.email && `(${adminUser.email})`].filter(Boolean).join(' ');
  const doc = await FeatureSwitch.findOneAndUpdate(
    { key },
    { $set: { on: !!on, changedBy, changedAt: new Date() } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();
  const view = { on: !!doc.on, changedBy: doc.changedBy, changedAt: doc.changedAt };
  cache.set(key, { doc: view, at: Date.now() });
  return view;
}

// Tests start each case from an empty database
export const clearSwitchCache = () => cache.clear();
