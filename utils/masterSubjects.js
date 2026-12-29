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

export const DEFAULT_BRAND = 'default';
export const normBrand = (brand) => {
  const k = slug(brand || '');
  return !k || k === DEFAULT_BRAND ? DEFAULT_BRAND : k;
};
export const scopeKey = (subject, brand = DEFAULT_BRAND) => {
  const b = normBrand(brand);
  return b === DEFAULT_BRAND ? subject : `${subject}::${b}`;
};

// In-memory cache of admin-created subjects loaded from MasterSetting (isDynamic: true).
const dynamicCache = new Map();

const themePrefixOf = (subjectKey) => ({ economy: 'econ', polity: 'polity', environment: 'env', geography: 'geo' }[subjectKey] || subjectKey);

const buildBrandDescriptor = (subjectBase, brandDoc) => {
  const bKey = normBrand(brandDoc?.key);
  if (bKey === DEFAULT_BRAND) {
    return {
      ...subjectBase,
      brand: DEFAULT_BRAND,
      brandTitle: subjectBase.title,
      brandBlurb: subjectBase.blurb || '',
      brandColor: subjectBase.color || '',
      isDefaultBrand: true,
      scopeKey: scopeKey(subjectBase.key, DEFAULT_BRAND),
    };
  }
  const themes = (brandDoc.themes || []).map((t, i) => ({ key: t.key, title: t.title, order: t.order ?? i + 1 }));
  return {
    ...subjectBase,
    brand: bKey,
    brandTitle: brandDoc.title || bKey,
    brandBlurb: brandDoc.blurb || '',
    brandColor: brandDoc.color || subjectBase.color || 'teal',
    isDefaultBrand: false,
    isDynamicThemes: true,
    themes,
    themeForTopic: ({ sourceTheme }) => themeByHeading(themes)(sourceTheme),
    sourcePdfKey: `${subjectBase.key}-${bKey}-master-pdf`,
    scopeKey: scopeKey(subjectBase.key, bKey),
  };
};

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
    isDynamicThemes: true,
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

export const getSubjectAsync = async (key, brand = DEFAULT_BRAND) => {
  const bKey = normBrand(brand);
  let base = MASTER_SUBJECTS[key] || null;
  const doc = await MasterSetting.findOne({ subject: key }).lean();
  if (!base) {
    if (!doc?.isDynamic) {
      dynamicCache.delete(key);
      return null;
    }
    base = buildDynamicSubject(doc);
    dynamicCache.set(key, base);
  }
  if (bKey === DEFAULT_BRAND) return buildBrandDescriptor(base, null);
  const brandDoc = (doc?.brands || []).find((b) => b.key === bKey);
  if (!brandDoc) return null;
  return buildBrandDescriptor(base, brandDoc);
};

/** Return every brand descriptor for a subject: [default, ...customBrands]. */
export const getSubjectBrandsAsync = async (key) => {
  const base = await getSubjectAsync(key, DEFAULT_BRAND);
  if (!base) return [];
  const doc = await MasterSetting.findOne({ subject: key }).select('brands').lean();
  return [
    base,
    ...(doc?.brands || []).map((b) => buildBrandDescriptor(MASTER_SUBJECTS[key] || base, b)),
  ];
};

/** Return all subjects with their nested brands array. */
export const getAllSubjectsWithBrands = async () => {
  const [subjects, settings] = await Promise.all([
    getAllSubjects(),
    MasterSetting.find({}).select('subject brands').lean(),
  ]);
  const bySubject = new Map(settings.map((s) => [s.subject, s.brands || []]));
  return subjects.map((s) => ({
    ...s,
    brands: [
      buildBrandDescriptor(s, null),
      ...(bySubject.get(s.key) || []).map((b) => buildBrandDescriptor(s, b)),
    ],
  }));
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
      $setOnInsert: { themes: [], show: {}, brands: [] },
    },
    { upsert: true, returnDocument: 'after' }
  ).lean();
  const built = buildDynamicSubject(doc);
  dynamicCache.set(key, built);
  return buildBrandDescriptor(built, null);
};

/** Create a new coaching-brand Master File inside an existing subject (e.g. Vajiram inside Geography). */
export const createMasterBrand = async (subjectKey, { title, key: rawKey, blurb = '', color = 'teal' }) => {
  const base = await getSubjectAsync(subjectKey, DEFAULT_BRAND);
  if (!base) throw Object.assign(new Error(`Unknown subject "${subjectKey}"`), { status: 404 });
  const cleanTitle = String(title || '').trim().slice(0, 100);
  if (!cleanTitle) throw Object.assign(new Error('Brand / Master File name is required'), { status: 400 });
  const key = slug(rawKey || cleanTitle).slice(0, 48);
  if (!key || key === DEFAULT_BRAND || !/^[a-z0-9][a-z0-9-]*$/.test(key)) {
    throw Object.assign(new Error('Invalid brand name'), { status: 400 });
  }
  const existing = await MasterSetting.findOne({ subject: subjectKey }).select('brands').lean();
  if ((existing?.brands || []).some((b) => b.key === key)) {
    throw Object.assign(new Error(`"${cleanTitle}" already exists inside ${base.title}`), { status: 409 });
  }
  const brandDoc = {
    key,
    title: cleanTitle,
    blurb: String(blurb || '').trim().slice(0, 260),
    color: String(color || 'teal').trim().slice(0, 30),
    show: {},
    themes: [],
  };
  await MasterSetting.findOneAndUpdate(
    { subject: subjectKey },
    {
      $push: { brands: brandDoc },
      $setOnInsert: { subject: subjectKey, show: {}, themes: [] },
    },
    { upsert: true }
  );
  return buildBrandDescriptor(MASTER_SUBJECTS[subjectKey] || base, brandDoc);
};

/** Merge newly discovered theme headings into a dynamic subject or a brand Master File. */
export const registerSubjectThemes = async (subjectKey, headings, brand = DEFAULT_BRAND) => {
  const bKey = normBrand(brand);
  const subj = await getSubjectAsync(subjectKey, bKey);
  if (!subj) return null;
  const isCustomBrand = bKey !== DEFAULT_BRAND;
  if (!isCustomBrand && !subj.isDynamic) return subj;

  const list = [...subj.themes];
  let changed = false;
  const prefix = isCustomBrand ? `${themePrefixOf(subjectKey)}--${bKey}` : subjectKey;
  for (const h of headings || []) {
    const clean = String(h || '').trim();
    if (!clean) continue;
    const matched = themeByHeading(list)(clean);
    if (matched) continue;
    const baseKey = `${prefix}-${slug(clean)}`;
    let key = baseKey;
    for (let n = 2; list.some((t) => t.key === key); n++) key = `${baseKey}-${n}`;
    list.push({ key, title: clean, order: list.length + 1 });
    changed = true;
  }
  if (changed) {
    if (isCustomBrand) {
      await MasterSetting.updateOne({ subject: subjectKey, 'brands.key': bKey }, { $set: { 'brands.$.themes': list } });
    } else {
      await MasterSetting.updateOne({ subject: subjectKey }, { $set: { themes: list } });
    }
    return getSubjectAsync(subjectKey, bKey);
  }
  return subj;
};

/** Mongo filter for the themes of a subject (+ optional brand). Legacy docs without brand belong to 'default'. */
export const themeSubjectFilter = (subject, brand = DEFAULT_BRAND) => {
  const bKey = normBrand(brand);
  return {
    ...(subject === 'economy' ? { subject: { $in: [null, 'economy'] } } : { subject }),
    ...(bKey === DEFAULT_BRAND ? { brand: { $in: [null, DEFAULT_BRAND] } } : { brand: bKey }),
  };
};
