// The subjects of the Master File hub. Economy is the original module (utils/economyThemes.js);
// every other subject is a Master File PDF with the same layout — "THEME- X" bars, test labels
// ("TEST-22", "F-21") and numbered, answer-lettered topics ("6. (D) First Cabinet of India").
//
// All subjects share the EconomyTopic / EconomyTheme / EconomyProgress collections. A theme
// carries `subject` (missing = economy, so the existing data needs no migration) and theme keys
// are prefixed per subject, so a topic's themeKey alone says which subject it is in.

import { ECONOMY_THEMES, chapterForTopic } from './economyThemes.js';
import MasterSetting from '../models/MasterSetting.js';

export const slugify = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const slug = slugify;
const themesOf = (prefix, titles) => titles.map((title, i) => ({ key: `${prefix}-${slug(title)}`, title, order: i + 1 }));

// Titles follow each PDF's contents page (typos fixed); a few themes appear only in the body.
const POLITY_THEMES = themesOf('polity', [
  'Historical Underpinning', 'Constituent Assembly', 'Salient Features of Constitution', 'Preamble',
  'Fundamental Rights', 'DPSPs', 'Fundamental Duties', 'Citizenship', 'Union & Territory', 'Amendments',
  'Emergency Provisions', 'Systems of Govt.', 'Federalism', 'Centre-State Relations', 'Parliament',
  'President', 'Vice-President', 'Prime Minister', 'Supreme Court', 'State Legislature', 'Governor',
  'High Court', 'Subordinate Court', 'Constitutional Bodies', 'Non-Constitutional Bodies', 'Elections',
  'Anti-Defection', 'Languages', 'Panchayati Raj', 'Municipalities', '5th & 6th Schedule',
  'Governance and Administration', 'Miscellaneous',
]);

const ENVIRONMENT_THEMES = themesOf('env', [
  'Environmental Basic Concept', 'Marine Ecosystem', 'Biodiversity', 'Species', 'Forest Report',
  'Protected Areas', 'Pollution and its Impact', 'Hazardous Substances and Impact on Health',
  'Ozone Depletion', 'Water Related Issue', 'Climate Change', 'Renewable Energy', 'Green Hydrogen',
  'Biofuels', 'Environmental Technologies and Conservation Effort', 'Circular Economy',
  'Proactive Environmental Restoration Initiatives', 'Environmental Laws and Policy Framework',
  'Wildlife and Environmental Protection Agencies', 'International Conventions and Treaties',
]);

// Geography comes from Word files (scripts/parse_geography_master.mjs), one theme per "THEME - X".
const GEOGRAPHY_THEMES = themesOf('geo', [
  'Universe and the Earth', 'Geomorphology', 'Climatology', 'Oceanography', 'Biogeography',
  'Indian Physical Geography', 'Human Geography', 'Economic Geography', 'Current Affairs',
]);

// Letters only, so "Ant i Defection", "ANTI-DEFECTION" and "Anti Defection" compare equal, and
// the PDF's own typos ("IMACT", "ENVIRONMNETAL") are mapped by ALIASES.
const norm = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
const ALIASES = { imact: 'impact', environmnetal: 'environmental' };
const normFixed = (s) => Object.entries(ALIASES).reduce((t, [a, b]) => t.replaceAll(a, b), norm(s).replace(/(\d)(st|nd|rd|th)/g, '$1'));

// Theme for a PDF heading: exact match first, then the heading being the start of a theme title
// (the bar wraps long names: "THEME- Governance and" / "Administration").
const themeByHeading = (themes) => (heading) => {
  const h = normFixed(heading);
  if (!h) return null;
  const exact = themes.find((t) => normFixed(t.title) === h);
  if (exact) return exact.key;
  const prefix = themes.filter((t) => h.length >= 5 && normFixed(t.title).startsWith(h));
  if (prefix.length === 1) return prefix[0].key;
  const contains = themes.filter((t) => h.startsWith(normFixed(t.title)));
  return contains.length ? contains.sort((a, b) => b.title.length - a.title.length)[0].key : null;
};

export const MASTER_SUBJECTS = {
  economy: {
    key: 'economy',
    title: 'Economy',
    blurb: 'Forum, Part B and Vision notes merged into the 15 syllabus chapters, with PYQs and our research.',
    themes: ECONOMY_THEMES,
    themeForTopic: chapterForTopic,
    sourcePdfKey: 'economy-master-pdf',
    pyqSubject: 'Economy',
    hasPyqBank: true,
    isDynamic: false,
  },
  polity: {
    key: 'polity',
    title: 'Indian Polity',
    blurb: 'Test notes theme by theme: Constitution, Parliament, judiciary, bodies, local government and more.',
    themes: POLITY_THEMES,
    themeForTopic: ({ sourceTheme }) => themeByHeading(POLITY_THEMES)(sourceTheme),
    sourcePdfKey: 'polity-master-pdf',
    pyqSubject: 'Indian Polity UPSC PYQs',
    hasPyqBank: true,
    isDynamic: false,
  },
  environment: {
    key: 'environment',
    title: 'Environment',
    blurb: 'Test notes theme by theme: ecology, species, protected areas, pollution, climate change and conventions.',
    themes: ENVIRONMENT_THEMES,
    themeForTopic: ({ sourceTheme }) => themeByHeading(ENVIRONMENT_THEMES)(sourceTheme),
    sourcePdfKey: 'environment-master-pdf',
    pyqSubject: 'Environment UPSC PYQs',
    hasPyqBank: true,
    isDynamic: false,
  },
  geography: {
    key: 'geography',
    title: 'Geography',
    blurb: 'Test notes by theme and sub-theme, with maps, tables, traps, peripheral knowledge and UPSC PYQs.',
    themes: GEOGRAPHY_THEMES,
    themeForTopic: ({ sourceTheme }) => themeByHeading(GEOGRAPHY_THEMES)(sourceTheme),
    sourcePdfKey: 'geography-master-pdf',
    pyqSubject: 'Geography UPSC PYQs',
    hasPyqBank: true,
    isDynamic: false,
  },
};

export const SUBJECT_KEYS = Object.keys(MASTER_SUBJECTS);

// In-memory cache of admin-created subjects loaded from MasterSetting (isDynamic: true).
const dynamicCache = new Map();

const buildDynamicSubject = (doc) => {
  const themes = (doc.themes || []).map((t, i) => ({ key: t.key, title: t.title, order: t.order ?? i + 1 }));
  return {
    key: doc.subject,
    title: doc.title || doc.subject,
    blurb: doc.blurb || '',
    color: doc.color || 'slate',
    themes,
    themeForTopic: ({ sourceTheme }) => themeByHeading(themes)(sourceTheme),
    sourcePdfKey: `${doc.subject}-master-pdf`,
    pyqSubject: doc.pyqSubject || `${doc.title || doc.subject} UPSC PYQs`,
    hasPyqBank: true,
    isDynamic: true,
  };
};

export const loadDynamicSubjects = async ({ force = false } = {}) => {
  if (!force && dynamicCache.size > 0) return [...dynamicCache.values()];
  const docs = await MasterSetting.find({ isDynamic: true }).sort({ createdAt: 1 }).lean();
  dynamicCache.clear();
  for (const d of docs) dynamicCache.set(d.subject, buildDynamicSubject(d));
  return [...dynamicCache.values()];
};

export const getAllSubjects = async () => {
  await loadDynamicSubjects({ force: true });
  return [...Object.values(MASTER_SUBJECTS), ...dynamicCache.values()];
};

export const getSubject = (key) => MASTER_SUBJECTS[key] || dynamicCache.get(key) || null;

export const getSubjectAsync = async (key) => {
  if (MASTER_SUBJECTS[key]) return MASTER_SUBJECTS[key];
  const doc = await MasterSetting.findOne({ subject: key, isDynamic: true }).lean();
  if (!doc) {
    dynamicCache.delete(key);
    return null;
  }
  const built = buildDynamicSubject(doc);
  dynamicCache.set(key, built);
  return built;
};

/** Create a new dynamic Master File subject in Mongo. Returns the built subject descriptor. */
export const createDynamicSubject = async ({ title, key: rawKey, blurb = '', color = 'teal' }) => {
  const cleanTitle = String(title || '').trim().slice(0, 80);
  if (!cleanTitle) throw Object.assign(new Error('Subject title is required'), { status: 400 });
  const key = slug(rawKey || cleanTitle).slice(0, 48);
  if (!key || !/^[a-z0-9][a-z0-9-]*$/.test(key)) throw Object.assign(new Error('Invalid subject key'), { status: 400 });
  if (MASTER_SUBJECTS[key]) throw Object.assign(new Error(`Subject "${key}" already exists`), { status: 409 });
  if (await MasterSetting.exists({ subject: key, isDynamic: true })) {
    throw Object.assign(new Error(`Subject "${key}" already exists`), { status: 409 });
  }
  const doc = await MasterSetting.findOneAndUpdate(
    { subject: key },
    {
      $set: {
        isDynamic: true,
        title: cleanTitle,
        blurb: String(blurb || '').trim().slice(0, 260),
        color: String(color || 'teal').trim().slice(0, 30),
        pyqSubject: `${cleanTitle} UPSC PYQs`,
      },
      $setOnInsert: { themes: [], show: {} },
    },
    { upsert: true, returnDocument: 'after' }
  ).lean();
  const built = buildDynamicSubject(doc);
  dynamicCache.set(key, built);
  return built;
};

/** Merge newly discovered theme headings into a dynamic subject (preserves existing order/keys). */
export const registerSubjectThemes = async (subjectKey, headings) => {
  const subj = await getSubjectAsync(subjectKey);
  if (!subj) return null;
  const list = [...subj.themes];
  let changed = false;
  for (const h of headings || []) {
    const clean = String(h || '').trim();
    if (!clean) continue;
    const matched = themeByHeading(list)(clean);
    if (matched) continue;
    const baseKey = `${subjectKey}-${slug(clean)}`;
    let key = baseKey;
    for (let n = 2; list.some((t) => t.key === key); n++) key = `${baseKey}-${n}`;
    list.push({ key, title: clean, order: list.length + 1 });
    changed = true;
  }
  if (changed && subj.isDynamic) {
    await MasterSetting.updateOne({ subject: subjectKey }, { $set: { themes: list } });
    return getSubjectAsync(subjectKey);
  }
  return subj;
};

/** Mongo filter for the themes of a subject. Economy themes predate the field, so they may lack it. */
export const themeSubjectFilter = (subject) =>
  (subject === 'economy' ? { subject: { $in: [null, 'economy'] } } : { subject });
