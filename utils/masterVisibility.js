// Which parts of a Master File subject are shown. Applied on the server, so a hidden part never
// reaches the browser (page, search, diagrams or original PDF page). Nothing is deleted:
// switching a part back on brings it back as it was.

import MasterSetting from '../models/MasterSetting.js';
import QuizQuestion from '../models/QuizQuestion.js';

export const PARTS = [
  { key: 'notes', label: 'Explanation', hint: 'The coaching notes: points, tables, their maps and the original PDF page' },
  { key: 'trap', label: 'Potential trap', hint: 'The "Potential trap" boxes' },
  { key: 'value', label: 'Value addition', hint: 'The "Value addition" boxes' },
  { key: 'answer', label: 'Answer label', hint: 'The "Answer (C)" tag of the test question' },
  { key: 'depth', label: 'Conceptual depth', hint: 'The "Conceptual depth" box' },
  { key: 'additionalFacts', label: 'Additional facts', hint: 'The "Additional facts" box' },
  { key: 'peripheral', label: 'Peripheral knowledge', hint: 'The "Peripheral knowledge" box and its maps' },
  { key: 'pyqConnect', label: 'PYQ connect', hint: 'The "PYQ connect" lines and the "Asked in" years' },
  { key: 'pyqs', label: 'PYQs', hint: 'Full UPSC questions on topics, theme practice and PYQ trends' },
];
const KEYS = PARTS.map((p) => p.key);

/** { notes: true, trap: false, … } for a subject (+ optional brand inside it). */
export const getShow = async (subject = 'economy', brand = 'default') => {
  const doc = await MasterSetting.findOne({ subject }).lean();
  const map = !brand || brand === 'default'
    ? doc?.show
    : (doc?.brands || []).find((b) => b.key === brand)?.show;
  return Object.fromEntries(KEYS.map((k) => [k, map?.[k] !== false]));
};

export const setShow = async (subject, patch, brand = 'default') => {
  const isDefault = !brand || brand === 'default';
  const set = {};
  for (const k of KEYS) if (typeof patch?.[k] === 'boolean') set[isDefault ? `show.${k}` : `brands.$.show.${k}`] = patch[k];
  if (Object.keys(set).length) {
    if (isDefault) await MasterSetting.updateOne({ subject }, { $set: set }, { upsert: true });
    else await MasterSetting.updateOne({ subject, 'brands.key': brand }, { $set: set });
  }
  return getShow(subject, brand);
};

// Box lines have their own switch; everything else in the body is the explanation.
const partOfBlock = (b) => ({ trap: 'trap', value: 'value', pyq: 'pyqConnect' }[b.box] || 'notes');
const partOfImage = (im) => (im.part === 'peripheral' ? 'peripheral' : 'notes');

/** A lean topic with the hidden parts taken out. */
export const applyShow = (t, show) => {
  const blocks = t.blocks || [];
  const kept = blocks.map((b) => show[partOfBlock(b)]);
  return {
    ...t,
    blocks: blocks.filter((_, i) => kept[i]),
    // `at` counts the blocks before the image, so it moves with the ones taken out
    images: (t.images || []).filter((im) => show[partOfImage(im)]).map((im) => ({ ...im, at: kept.slice(0, im.at).filter(Boolean).length })),
    pages: show.notes ? t.pages : [],
    answer: show.answer ? t.answer : null,
    pyqTags: show.pyqConnect ? t.pyqTags : [],
    facts: show.depth ? t.facts : [],
    additionalFacts: show.additionalFacts ? (t.additionalFacts || '') : '',
    research: show.peripheral ? t.research : '',
    pyqCount: show.pyqs ? t.pyqCount : 0,
    pyqTypes: show.pyqs ? t.pyqTypes : null,
    pyqYears: show.pyqs ? t.pyqYears : [],
  };
};

/** Mongo filter: topics that still have something to show. Admins' drafts count for admins. */
export const contentFilter = async (show, { admin = false } = {}) => {
  if (show.notes) return {};
  const extras = admin ? {} : { extrasStatus: 'published' };
  const or = [];
  if (show.additionalFacts) or.push({ additionalFacts: { $nin: ['', null] }, ...extras });
  if (show.peripheral) or.push({ research: { $nin: ['', null] }, ...extras });
  if (show.depth) or.push({ 'facts.0': { $exists: true }, ...extras });
  if (show.trap) or.push({ 'blocks.box': 'trap' });
  if (show.value) or.push({ 'blocks.box': 'value' });
  if (show.pyqConnect) or.push({ 'blocks.box': 'pyq' }, { 'pyqTags.0': { $exists: true } });
  if (show.pyqs) or.push({ _id: { $in: await QuizQuestion.distinct('econTopics') } });
  return or.length ? { $or: or } : { _id: null };
};

/** Mongo condition for an image a user may open, or null when no image is shown. */
export const imageFilter = (key, show) => {
  if (!show.notes && !show.peripheral) return null;
  const part = show.notes && show.peripheral ? {} : { part: show.notes ? { $ne: 'peripheral' } : 'peripheral' };
  return { images: { $elemMatch: { key, ...part } } };
};
