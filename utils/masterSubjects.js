// The subjects of the Master File hub. Economy is the original module (utils/economyThemes.js);
// every other subject is a Master File PDF with the same layout — "THEME- X" bars, test labels
// ("TEST-22", "F-21") and numbered, answer-lettered topics ("6. (D) First Cabinet of India").
//
// All subjects share the EconomyTopic / EconomyTheme / EconomyProgress collections. A theme
// carries `subject` (missing = economy, so the existing data needs no migration) and theme keys
// are prefixed per subject, so a topic's themeKey alone says which subject it is in.

import { ECONOMY_THEMES, chapterForTopic } from './economyThemes.js';

const slug = (s) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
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
    themes: ECONOMY_THEMES,
    themeForTopic: chapterForTopic,
    sourcePdfKey: 'economy-master-pdf',
    hasPyqBank: true,
  },
  polity: {
    key: 'polity',
    title: 'Indian Polity',
    themes: POLITY_THEMES,
    themeForTopic: ({ sourceTheme }) => themeByHeading(POLITY_THEMES)(sourceTheme),
    sourcePdfKey: 'polity-master-pdf',
    hasPyqBank: false,
  },
  environment: {
    key: 'environment',
    title: 'Environment',
    themes: ENVIRONMENT_THEMES,
    themeForTopic: ({ sourceTheme }) => themeByHeading(ENVIRONMENT_THEMES)(sourceTheme),
    sourcePdfKey: 'environment-master-pdf',
    hasPyqBank: false,
  },
};

export const SUBJECT_KEYS = Object.keys(MASTER_SUBJECTS);
export const getSubject = (key) => MASTER_SUBJECTS[key] || null;

/** Mongo filter for the themes of a subject. Economy themes predate the field, so they may lack it. */
export const themeSubjectFilter = (subject) =>
  (subject === 'economy' ? { subject: { $in: [null, 'economy'] } } : { subject });
