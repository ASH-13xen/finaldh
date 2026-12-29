// economyExtras.js — AI drafts of the Master File add-on boxes per topic:
// `facts` = "Conceptual depth" (teal: the why/how behind the topic)
// `additionalFacts` = "Additional facts" (blue: latest official data, acts, committees, reports)
// `research` = "Peripheral knowledge" (amber: linked concepts & beyond-the-book prelims facts).
//
// Always saved as extrasStatus 'draft' — an admin reviews and publishes. Used by the per-topic
// admin button, the per-theme background job (Admin → Economy Data → Themes) and
// scripts/generate_economy_extras.mjs.

import EconomyTopic from '../models/EconomyTopic.js';
import { runJsonExtraction } from './aiProvider.js';

const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');

// Other Master File subjects get the same prompt with their own name and usual sources.
const SUBJECT_OF_THEME = [[/^polity-/, 'Indian Polity', 'the Constitution / Supreme Court judgments / Acts of Parliament / well-known history'],
  [/^env-/, 'Environment & Ecology', 'MoEFCC / IUCN / UNEP / official reports and conventions / well-known science'],
  [/^geo-/, 'Geography', 'Census / Survey of India / IMD / USGS / official reports / well-known science']];
const systemFor = (themeKey, subjectTitle) => {
  const hit = SUBJECT_OF_THEME.find(([re]) => re.test(themeKey || ''));
  if (hit) {
    return EXTRAS_SYSTEM.replace('revising Economy', `revising ${hit[1]}`).replace('RBI / Budget / Economic Survey / well-known\n  history', hit[2]);
  }
  if (subjectTitle && subjectTitle !== 'Economy') {
    return EXTRAS_SYSTEM.replace('revising Economy', `revising ${subjectTitle}`).replace('RBI / Budget / Economic Survey / well-known\n  history', 'official government reports / NCERT / standard UPSC textbooks / well-known facts');
  }
  return EXTRAS_SYSTEM;
};

const EXTRAS_SYSTEM = `You write short study add-ons for Indian UPSC aspirants revising Economy.
You are given one topic from a revision master file. Do NOT repeat or rephrase the notes — add to them.
Return JSON only: {"facts": [string], "additionalFacts": string, "research": string}
- facts ("Conceptual depth"): 2-3 lines that deepen understanding of the concept — the why and how
  behind it, cause and effect, how it links to a related concept; a well-known Indian or global
  episode or an everyday analogy is fine when it makes the idea click. One sentence each, max 30 words.
- additionalFacts ("Additional facts"): 2-4 crisp lines (separate with \\n) of concrete factual
  add-ons directly tied to the topic: latest official data or rule change you are confident about,
  the committee/report/act/body behind it, or key numbers. Start each line with a short bold-free
  label like "Latest:", "Source:", "Data:".
- research ("Peripheral knowledge"): 2-4 crisp lines (separate with \\n) of linked concepts,
  related terms, Indian/global cases, or adjacent facts likely to be asked in Prelims.
  Start each line with a short bold-free label like "Related:", "Example:", "Compare:".
  No "Mains angle" or answer-writing advice.
- Accuracy first: use only widely documented facts (RBI / Budget / Economic Survey / well-known
  history). Never invent an event, allocation, date or number; if unsure, leave it out — fewer
  items is fine. No markdown.`;

const spansText = (spans) => spans.map((s) => (s.m === 'ok' ? '[correct] ' : s.m === 'no' ? '[wrong] ' : s.t)).join('');
const notesOf = (t) =>
  t.blocks.map((b) => `${'  '.repeat(b.level)}- ${b.cells?.length ? b.cells.map((c) => spansText(c.spans)).join(' | ') : spansText(b.spans)}`).join('\n');

// Draft extras for one EconomyTopic document and save them. Throws if the AI returns nothing usable.
export const draftTopicExtras = async (t, { subjectTitle, forceGemini = false, publish = false } = {}) => {
  const out = await runJsonExtraction({
    system: systemFor(t.themeKey, subjectTitle),
    prompt: `Theme: ${t.themeKey}\nTopic: ${t.title}\n\nNotes:\n${notesOf(t)}`,
    maxOutputTokens: 1500,
    maxRetries: 3,
    forceProvider: forceGemini ? 'gemini' : undefined,
  });
  const facts = (Array.isArray(out?.facts) ? out.facts : []).map((f) => clip(String(f), 600)).filter(Boolean).slice(0, 5);
  const additionalFacts = clip(typeof out?.additionalFacts === 'string' ? out.additionalFacts : '', 4000)
    .split('\n').filter((l) => !/^\s*mains angle\s*:/i.test(l)).join('\n').trim();
  const research = clip(typeof out?.research === 'string' ? out.research : '', 4000)
    .split('\n').filter((l) => !/^\s*mains angle\s*:/i.test(l)).join('\n').trim();
  if (!facts.length && !additionalFacts && !research) throw Object.assign(new Error('The AI returned nothing usable — try again'), { status: 502 });
  if (!t.facts?.length && facts.length) t.facts = facts;
  if (!t.additionalFacts && additionalFacts) t.additionalFacts = additionalFacts;
  if (!t.research && research) t.research = research;
  if (publish) t.extrasStatus = 'published';
  else if (t.extrasStatus !== 'published') t.extrasStatus = 'draft';
  await t.save();
  return t;
};

// Topics a bulk run should fill: visible ones with no extras yet. `redraft` also redoes existing
// drafts. Published extras are never touched in bulk — unpublish a topic first to redo it.
export const bulkTargetFilter = (themeKey, { redraft = false } = {}) => ({
  themeKey,
  hidden: false,
  extrasStatus: redraft ? { $in: ['none', 'draft'] } : 'none',
});

// Run draftTopicExtras over a list of topic ids with a small worker pool.
// onProgress({ done, failed, total, lastError }) after each topic.
export const draftManyExtras = async (ids, { concurrency = 3, onProgress, shouldStop, subjectTitle, forceGemini = false, publish = false } = {}) => {
  const state = { total: ids.length, done: 0, failed: 0, errors: [] };
  let next = 0;
  const worker = async () => {
    while (next < ids.length && !shouldStop?.()) {
      const id = ids[next++];
      try {
        const t = await EconomyTopic.findById(id);
        if (!t) throw new Error('topic disappeared');
        await draftTopicExtras(t, { subjectTitle, forceGemini, publish });
        state.done += 1;
      } catch (e) {
        state.failed += 1;
        state.errors.push({ id: String(id), error: e.message });
      }
      onProgress?.(state);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
  return state;
};

// ---------------------------------------------------------------------------- per-theme jobs
// In-process background jobs, one per theme, so the admin button returns immediately and the UI
// polls. Lost on a server restart — topics already drafted stay drafted, so just start it again.

const jobs = new Map(); // themeKey -> { running, total, done, failed, errors, startedAt, finishedAt, stop }

export const getExtrasJobs = () =>
  Object.fromEntries([...jobs].map(([k, j]) => [k, { running: j.running, total: j.total, done: j.done, failed: j.failed, errors: j.errors.slice(-5), startedAt: j.startedAt, finishedAt: j.finishedAt }]));

export const startThemeExtrasJob = async (themeKey, { redraft = false, concurrency = 3 } = {}) => {
  if (jobs.get(themeKey)?.running) throw Object.assign(new Error('A draft job is already running for this theme'), { status: 409 });
  const ids = (await EconomyTopic.find(bulkTargetFilter(themeKey, { redraft })).sort({ order: 1 }).select('_id').lean()).map((t) => t._id);
  const job = { running: ids.length > 0, total: ids.length, done: 0, failed: 0, errors: [], startedAt: new Date(), finishedAt: ids.length ? null : new Date(), stopRequested: false };
  jobs.set(themeKey, job);
  if (ids.length) {
    draftManyExtras(ids, {
      concurrency,
      shouldStop: () => job.stopRequested,
      onProgress: (s) => Object.assign(job, { done: s.done, failed: s.failed, errors: s.errors }),
    })
      .catch((e) => job.errors.push({ error: e.message }))
      .finally(() => Object.assign(job, { running: false, finishedAt: new Date() }));
  }
  return getExtrasJobs()[themeKey];
};

export const stopThemeExtrasJob = (themeKey) => {
  const job = jobs.get(themeKey);
  if (job?.running) job.stopRequested = true;
  return !!job?.running;
};
