import McqQuestion from '../models/McqQuestion.js';
import McqSubjectPricing from '../models/McqSubjectPricing.js';
import { abhyasOpen } from '../constants/mcqProducts.js';
import { readSwitch, writeSwitch, ABHYAS_SWITCH } from '../lib/featureSwitches.js';

// What the admin must type to flip the Abhyas switch (checked here, not only in the browser)
export const ABHYAS_CONFIRM = { on: 'MAKE ABHYAS LIVE', off: 'HIDE ABHYAS' };

// GET /api/mcq/live - public: which MCQ sections are open to students. The frontend shows or hides
// Abhyas from this, so the site and the server always agree.
export const getLiveSwitches = async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json({ abhyas: await abhyasOpen() });
  } catch (err) {
    console.error('Error reading the live switches:', err);
    res.status(500).json({ error: 'Server error reading live switches' });
  }
};

const abhyasStatus = async () => {
  const [sw, bankSubjects, pricing, questions] = await Promise.all([
    readSwitch(ABHYAS_SWITCH),
    McqQuestion.distinct('subject', { bank: true, isActive: { $ne: false } }),
    McqSubjectPricing.find({ abhyas: { $exists: true } }).select('subject').lean(),
    McqQuestion.countDocuments({ bank: true, isActive: { $ne: false } })
  ]);
  const priced = new Set(pricing.map((p) => p.subject));
  const subjects = bankSubjects.filter(Boolean).sort();
  return {
    live: process.env.ABHYAS_LIVE === 'true' || sw.on,
    forcedByEnv: process.env.ABHYAS_LIVE === 'true',
    changedBy: sw.changedBy,
    changedAt: sw.changedAt,
    subjects: subjects.length,
    questions,
    // Students see a subject on Buy & Plans only once its Abhyas price is saved
    unpriced: subjects.filter((s) => !priced.has(s)),
    confirm: ABHYAS_CONFIRM
  };
};

// GET /api/mcq/admin/abhyas-live - admin: is Abhyas open to students, who opened it, and is it ready
export const getAbhyasLiveAdmin = async (req, res) => {
  try {
    res.json(await abhyasStatus());
  } catch (err) {
    console.error('Error reading the Abhyas switch:', err);
    res.status(500).json({ error: 'Server error reading the Abhyas switch' });
  }
};

// POST /api/mcq/admin/abhyas-live { live: true|false, confirm } - admin: open Abhyas to every student, or
// hide it again. `confirm` must be the phrase in ABHYAS_CONFIRM, typed by the admin.
export const setAbhyasLiveAdmin = async (req, res) => {
  try {
    const live = req.body?.live === true;
    if (req.body?.live !== true && req.body?.live !== false) return res.status(400).json({ error: 'Say live: true or live: false.' });
    const phrase = live ? ABHYAS_CONFIRM.on : ABHYAS_CONFIRM.off;
    if (String(req.body?.confirm || '').trim().toUpperCase() !== phrase) {
      return res.status(400).json({ error: `Type ${phrase} to confirm.` });
    }
    if (!live && process.env.ABHYAS_LIVE === 'true') {
      return res.status(409).json({ error: 'Abhyas is switched on by ABHYAS_LIVE=true in the server settings on Render. Remove it there to hide Abhyas.' });
    }
    await writeSwitch(ABHYAS_SWITCH, live, req.adminUser);
    console.log(`[abhyas-live] ${live ? 'ON' : 'OFF'} by ${req.adminUser?.email || req.userId}`);
    res.json(await abhyasStatus());
  } catch (err) {
    console.error('Error changing the Abhyas switch:', err);
    res.status(500).json({ error: 'Server error changing the Abhyas switch' });
  }
};
