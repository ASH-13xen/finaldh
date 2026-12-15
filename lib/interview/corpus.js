// Turns parsed transcripts (from either parser) into the three collections the app reads: transcripts,
// tagged questions, and question families with their "asked N times" statistics.
import { tagQuestion, isTrivialQuestion, TOPIC_LABELS, HOOK_TYPES, QTYPES } from './taxonomy.js';
import { clusterQuestions, representativeText } from './families.js';
import { normalizeText, tokenize, canonicalBoard, boardForYear, canonicalOptional, canonicalState, uniq, KNOWN_BOARDS } from './text.js';
import { normProfile, hookLabel } from './keywords.js';
import { computeMeta } from './meta.js';

export const ASKERS = ['chairman', 'm1', 'm2', 'm3', 'm4', 'm5', 'member', 'unknown'];
const HOOK_PLACEHOLDER = 'xhookx';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// "History of kabaddi and its link to the Mahabharata?" hooked on hobby:kabaddi ->
// { pattern: 'history xhookx link mahabharata', patternText: 'History of {X} and its link to the Mahabharata?' }
export const maskHook = (text, value, type = '') => {
  if (!value) return null;
  const re = new RegExp(`\\b${value.split(/\s+/).map(escapeRe).join('[\\s\\-]+')}\\b`, 'i');
  if (!re.test(text)) return null;
  const patternText = text.replace(re, '{X}');
  const pattern = tokenize(patternText.replace('{X}', ` ${HOOK_PLACEHOLDER} `)).join(' ');
  if (!pattern.includes(HOOK_PLACEHOLDER) || pattern.split(' ').length < 2) return null;
  return { pattern, patternText, type };
};

const cleanList = (arr, max = 20) => uniq((arr || []).map((s) => String(s || '').replace(/\s+/g, ' ').trim()).filter((s) => s.length >= 2 && s.length <= 100)).slice(0, max);

const sanitizeProfile = (p = {}, engine, K = null, year = 0) => {
  const norm = K ? normProfile(K, p) : undefined;
  return {
  board: boardForYear(canonicalBoard(p.board || p.boardRaw || '', { allowUnknown: engine === 'gemini' }) || '', year),
  boardRaw: String(p.boardRaw || p.board || '').slice(0, 120),
  date: String(p.date || '').slice(0, 80),
  session: ['FN', 'AN'].includes(p.session) ? p.session : '',
  optional: canonicalOptional(p.optional || '') || '',
  // Missing in about a third of transcripts; the cleaned home ("Nagpur" -> Maharashtra) fills it in.
  homeState: canonicalState(p.homeState || '') || norm?.state || '',
  home: String(p.home || p.homeDistrict || '').slice(0, 120),
  keywords: cleanList(p.keywords, 30),
  hobbies: cleanList(p.hobbies, 15),
  education: cleanList(p.education, 10),
  work: cleanList(p.work, 10),
  achievements: cleanList(p.achievements, 15),
  servicePreference: String(p.servicePreference || '').slice(0, 120),
  duration: String(p.duration || '').slice(0, 40),
  ...(norm ? { norm } : {})
  };
};

const pickTags = (q, profile, K = null) => {
  const auto = tagQuestion(q.text, profile);
  const hooks = Array.isArray(q.hooks) && q.hooks.length
    ? q.hooks.filter((h) => h && HOOK_TYPES[h.type]).map((h) => {
      const label = K ? hookLabel(K, h.type, h.value) : '';
      return { type: h.type, value: normalizeText(h.value || '').slice(0, 60), ...(label ? { label } : {}) };
    })
    : auto.hooks;
  const topics = Array.isArray(q.topics) && q.topics.length ? q.topics.filter((t) => TOPIC_LABELS[t]).slice(0, 2) : auto.topics;
  return {
    hooks,
    topics: topics.length ? topics : auto.topics,
    qtype: QTYPES[q.qtype] ? q.qtype : auto.qtype,
    shelfLife: q.shelfLife === 'event' || q.shelfLife === 'evergreen' ? q.shelfLife : auto.shelfLife
  };
};

const countBy = (arr) => {
  const m = {};
  for (const x of arr) if (x !== undefined && x !== null && x !== '') m[x] = (m[x] || 0) + 1;
  return m;
};
const topKeys = (counts, n) => Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
const majority = (arr, fallback) => topKeys(countBy(arr), 1)[0] || fallback;

// The compilations sometimes contain the same transcript twice (a post shared again). A transcript whose
// questions are mostly the same as an earlier one's in the same year is left out, so it isn't counted
// as a second interview. Questions are compared by their key words, not exact wording: Gemini rewords
// each copy slightly differently ("You studied at TISS..." / "You studied in TISS..."). Stock questions
// asked in many interviews ("Why civil services?") don't count as evidence, and two transcripts that
// name different boards are never the same interview.
const REPOST_SHARE = 0.5;
const MIN_UNKNOWN_BOARD_INTERVIEWS = 3;
const STOCK_QUESTION_TRANSCRIPTS = 5;
const keySig = (text) => {
  const toks = [...new Set(tokenize(text))];
  return toks.length >= 2 ? toks.sort().join(' ') : '';
};
const dropReposts = (list, year = 0) => {
  const sigsOf = list.map((t) => [...new Set((t.questions || []).map((q) => keySig(q.text)).filter(Boolean))]);
  const df = new Map();
  for (const sigs of sigsOf) for (const s of sigs) df.set(s, (df.get(s) || 0) + 1);
  const seenBy = new Map(); // key-word signature -> indexes of kept transcripts
  const kept = [];
  let dropped = 0;
  list.forEach((t, ti) => {
    const qs = sigsOf[ti].filter((s) => df.get(s) <= STOCK_QUESTION_TRANSCRIPTS);
    const board = boardForYear(canonicalBoard(t.profile?.board || t.profile?.boardRaw || '', { allowUnknown: true }) || '', year);
    const overlap = new Map();
    for (const k of qs) for (const i of seenBy.get(k) || []) overlap.set(i, (overlap.get(i) || 0) + 1);
    const repost = [...overlap].some(([i, n]) => n >= Math.max(3, REPOST_SHARE * Math.min(qs.length, kept[i].size)) && !(board && kept[i].board && board !== kept[i].board));
    if (repost) { dropped++; return; }
    const idx = kept.length;
    kept.push({ t, size: qs.length, board });
    for (const k of qs) {
      if (!seenBy.has(k)) seenBy.set(k, []);
      seenBy.get(k).push(idx);
    }
  });
  return { list: kept.map((k) => k.t), dropped };
};

// parsedYears: [{ year, engine, transcripts }]. embeddings (optional): Map(normalizedText -> Float32Array).
export const buildCorpus = (parsedYears, { embeddings = null, keywords = null, moods = null } = {}) => {
  const transcripts = [];
  const questions = [];
  let reposts = 0;
  for (const { year, engine, transcripts: all } of parsedYears) {
    const { list, dropped } = dropReposts(all, year);
    reposts += dropped;
    for (const t of list) {
      const key = `${year}-${t.seq}`;
      const profile = sanitizeProfile(t.profile, engine, keywords, year);
      const qs = (t.questions || []).filter((q) => q && q.text && String(q.text).trim().length >= 4);
      transcripts.push({
        key, year, seq: t.seq, engine,
        pageStart: t.pageStart || null, pageEnd: t.pageEnd || null,
        profile,
        experience: String(t.experience || '').slice(0, 1500),
        mood: moods?.[key] && moods[key] !== 'unknown' ? moods[key] : '',
        rawText: String(t.rawText || ''),
        questionCount: qs.length
      });
      qs.forEach((q, i) => {
        const text = String(q.text).replace(/\s+/g, ' ').trim().slice(0, 600);
        const tags = pickTags({ ...q, text }, profile, keywords);
        const masked = tags.hooks.map((h) => maskHook(text, h.value, h.type)).find(Boolean) || null;
        questions.push({
          key: `${key}-${i + 1}`,
          transcriptKey: key,
          year,
          board: profile.board,
          order: i + 1,
          asker: ASKERS.includes(q.asker) ? q.asker : 'unknown',
          text,
          originalText: q.originalText && q.originalText !== text ? String(q.originalText).slice(0, 600) : '',
          followUp: !!q.followUp,
          note: String(q.note || '').slice(0, 600),
          ...tags,
          trivial: isTrivialQuestion(text),
          pattern: masked?.pattern || '',
          patternText: masked?.patternText || '',
          patternType: masked?.type || '',
          familyKey: null
        });
      });
    }
  }

  // A board name the list doesn't know, seen in fewer than MIN_UNKNOWN_BOARD_INTERVIEWS interviews, is a
  // misspelling or a one-off ("Keshav", "Suman Verma"): the interview is kept, without a board.
  const boardCount = new Map();
  for (const t of transcripts) if (t.profile.board) boardCount.set(t.profile.board, (boardCount.get(t.profile.board) || 0) + 1);
  const known = new Set(KNOWN_BOARDS);
  const dropBoard = new Set([...boardCount].filter(([b, n]) => !known.has(b) && n < MIN_UNKNOWN_BOARD_INTERVIEWS).map(([b]) => b));
  if (dropBoard.size) {
    for (const t of transcripts) if (dropBoard.has(t.profile.board)) t.profile.board = '';
    for (const q of questions) if (dropBoard.has(q.board)) q.board = '';
  }

  const byKey = new Map(questions.map((q) => [q.key, q]));
  const { families: groups, familyOf } = clusterQuestions(
    questions.map((q) => ({ key: q.key, text: q.text, trivial: q.trivial, hooks: q.hooks, embedding: embeddings?.get(normalizeText(q.text)) || null }))
  );
  for (const [qk, fk] of familyOf) byKey.get(qk).familyKey = fk;

  const families = groups.map((g) => {
    const members = g.memberKeys.map((k) => byKey.get(k));
    const years = members.map((m) => m.year);
    return {
      key: g.key,
      text: representativeText(members.map((m) => m.text)),
      size: members.length,
      transcriptCount: new Set(members.map((m) => m.transcriptKey)).size,
      years: uniq(years).sort(),
      yearCounts: countBy(years),
      firstYear: Math.min(...years),
      lastYear: Math.max(...years),
      boards: topKeys(countBy(members.map((m) => m.board)), 12),
      boardCounts: Object.entries(countBy(members.map((m) => m.board))).map(([board, n]) => ({ board, n })),
      topics: topKeys(countBy(members.flatMap((m) => m.topics)), 2),
      hookTypes: topKeys(countBy(members.flatMap((m) => m.hooks.map((h) => h.type))), 4),
      hookValues: topKeys(countBy(members.flatMap((m) => m.hooks.map((h) => h.value))), 12),
      hookLabels: topKeys(countBy(members.flatMap((m) => m.hooks.filter((h) => h.label).map((h) => `${h.type}:${h.label}`))), 12),
      askers: countBy(members.map((m) => m.asker)),
      qtype: majority(members.map((m) => m.qtype), 'other'),
      shelfLife: majority(members.map((m) => m.shelfLife), 'evergreen')
    };
  });

  const meta = computeMeta({ transcripts, questions, families }, keywords);
  return { transcripts, questions, families, reposts, meta };
};

// Corpus-wide numbers for the landing page.
export const corpusStats = ({ transcripts, questions, families }) => ({
  transcripts: transcripts.length,
  questions: questions.length,
  families: families.length,
  repeatedFamilies: families.filter((f) => f.transcriptCount >= 2).length,
  years: uniq(transcripts.map((t) => t.year)).sort(),
  boards: uniq(transcripts.map((t) => t.profile.board)).length
});
