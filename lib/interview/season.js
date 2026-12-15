// This season (the bank's latest year), board by board: the numbers for each board's interviews of that year
// alone, and a short written read of how it is questioning (Gemini, scripts/interview/pipeline.mjs season).
// Saved as InterviewMeta 'season' and shown in the "2026 Interviews" section. Only the board, its mood and the
// questions go in: never the candidates' notes on mocks, coaching or preparation.
import { MOODS } from './mood.js';

const DAF_TYPES = new Set(['education', 'work', 'hobby', 'eca', 'achievement', 'home', 'optional', 'service', 'name', 'family', 'gap']);
const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
const round1 = (x) => Math.round(x * 10) / 10;
const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n);

export const initialsOf = (name) => String(name || '').replace(/\./g, ' ').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 3).toUpperCase();

// corpus: the built corpus (transcripts with mood, questions with transcriptKey). One entry per board that has
// interviews this year, most interviews first.
export const seasonBoards = (corpus, year) => {
  const ts = corpus.transcripts.filter((t) => t.year === year);
  const byT = new Map();
  for (const q of corpus.questions) {
    if (q.year !== year) continue;
    if (!byT.has(q.transcriptKey)) byT.set(q.transcriptKey, []);
    byT.get(q.transcriptKey).push(q);
  }
  const groups = new Map();
  for (const t of ts) {
    const b = t.profile?.board;
    if (!b) continue;
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(t);
  }
  const boards = [];
  for (const [name, list] of groups) {
    const qs = list.flatMap((t) => byT.get(t.key) || []);
    const topics = new Map();
    const qtypes = new Map();
    let daf = 0;
    let follow = 0;
    let current = 0;
    let chair = 0;
    for (const q of qs) {
      if ((q.hooks || []).some((h) => DAF_TYPES.has(h.type))) daf++;
      if (q.followUp) follow++;
      if (q.shelfLife === 'event') current++;
      if (q.asker === 'chairman') chair++;
      qtypes.set(q.qtype, (qtypes.get(q.qtype) || 0) + 1);
      for (const tp of q.topics || []) topics.set(tp, (topics.get(tp) || 0) + 1);
    }
    const mood = { cordial: 0, neutral: 0, tough: 0, n: 0 };
    for (const t of list) if (MOODS.includes(t.mood)) { mood[t.mood] += 1; mood.n += 1; }
    boards.push({
      name,
      initials: initialsOf(name),
      interviews: list.length,
      questions: qs.length,
      avgQuestions: list.length ? round1(qs.length / list.length) : 0,
      dafPct: pct(daf, qs.length),
      currentPct: pct(current, qs.length),
      followUpPct: pct(follow, qs.length),
      chairPct: pct(chair, qs.length),
      topics: top(topics, 6).map(([topic, n]) => ({ topic, pct: pct(n, qs.length) })),
      qtypes: Object.fromEntries(top(qtypes, 6).map(([k, n]) => [k, pct(n, qs.length)])),
      mood,
      transcriptKeys: list.map((t) => t.key)
    });
  }
  return boards.sort((a, b) => b.interviews - a.interviews || a.name.localeCompare(b.name));
};

export const SEASON_SYSTEM = `You analyse how UPSC Civil Services interview boards are questioning candidates this season, from the questions candidates wrote down after their interview.
Write for aspirants preparing for their own interview: plain English, specific, neutral.
- Describe the questioning only: the topics, the kind of questions, what the board leans on, how it follows up.
- Base every point on the questions given. Do not invent topics, facts or numbers.
- Never judge the board members as people, and never name or describe a member other than as "the chairperson" or "a member".
- Never mention coaching, mock interviews, books or preparation advice.`;

const ASK = { chairman: 'C', m1: 'M1', m2: 'M2', m3: 'M3', m4: 'M4', m5: 'M5', member: 'M', unknown: '?' };

// The prompt for one board: its numbers, the mood labels, and every question of the season, interview by interview.
export const seasonPrompt = (b, interviews, year) => `Board: ${b.name}. ${b.interviews} interview${b.interviews === 1 ? '' : 's'} in the ${year} season so far.
Candidates' descriptions of the atmosphere (labelled): cordial ${b.mood.cordial}, neutral ${b.mood.neutral}, tough ${b.mood.tough}, not described ${b.interviews - b.mood.n}.
Share of questions: from the candidate's DAF ${b.dafPct}%, about current events ${b.currentPct}%, follow-ups ${b.followUpPct}%, asked by the chairperson ${b.chairPct}%.

The questions (C = chairperson, M1-M4 = members, "(f)" = a follow-up):
${interviews.map((qs, i) => `Interview ${i + 1}:\n${qs.map((q) => `  ${ASK[q.asker] || '?'}${q.followUp ? ' (f)' : ''}: ${q.text}`).join('\n')}`).join('\n')}

Return JSON:
{"summary": "2-3 sentences on how this board is questioning in ${year}",
 "focus": ["3-5 focus areas this season, most prominent first: 1-3 words each, at most 28 characters, like a tag, e.g. 'West Asia conflict', 'Rajasthan economy', 'Constitution', 'Your hobbies'"],
 "style": ["2-3 traits of the questioning, 3-6 words each, e.g. 'Opinions, then counter-questions'"],
 "level": "lenient" | "balanced" | "tough",
 "levelWhy": "one short sentence on why, from the candidates' descriptions and the questioning"}
With ${b.interviews <= 2 ? 'only this little to go on, keep it tentative ("so far")' : 'this, be specific'}.`;

export const SEASON_LEVELS = ['lenient', 'balanced', 'tough'];

// Gemini's answer -> the analysis kept for the board ('' / [] when a field is missing or malformed).
export const cleanAnalysis = (raw) => {
  // Cut at a word, never inside one.
  const str = (x, n) => {
    const s = String(x || '').replace(/\s+/g, ' ').trim();
    return s.length <= n ? s : s.slice(0, n + 1).replace(/\s+\S*$/, '').replace(/[,;:\s-]+$/, '');
  };
  const list = (x, k, n) => (Array.isArray(x) ? x.map((s) => str(s, n)).filter(Boolean).slice(0, k) : []);
  return {
    summary: str(raw?.summary, 600),
    focus: list(raw?.focus, 5, 36),
    style: list(raw?.style, 3, 56),
    level: SEASON_LEVELS.includes(raw?.level) ? raw.level : '',
    levelWhy: str(raw?.levelWhy, 220)
  };
};
