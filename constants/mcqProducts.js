import { readSwitch, ABHYAS_SWITCH } from '../lib/featureSwitches.js';

// The two MCQ products. Students see these names everywhere (dashboard, purchase page, receipts), so
// renaming them is a one-line change here and in frontend/src/lib/mcqProducts.js.
// They are sold separately, per subject: buying a subject in Abhyas does not unlock it in Kasauti.
export const MCQ_PRODUCTS = {
  practice: { key: 'practice', name: 'Abhyas', what: 'topic-wise practice' },
  tests: { key: 'tests', name: 'Kasauti', what: '100-question test series' }
};

// Abhyas is open to admins only until an admin presses "Make it live for everybody" on Manage MCQ (the
// 'abhyas_live' switch, lib/featureSwitches.js), or ABHYAS_LIVE=true is set in the backend's environment.
// Until then students get "Admin only" from every Abhyas route (free sample questions included) and cannot
// pay for an Abhyas subject. The frontend asks GET /api/mcq/live, so both sides follow the same switch.
export const abhyasOpen = async () => process.env.ABHYAS_LIVE === 'true' || (await readSwitch(ABHYAS_SWITCH)).on;

// What a subject purchase is called on the checkout, receipts and admin screens. product: 'practice' | 'tests'
export const subjectItemLabel = (subject, product = 'tests') => `${subject} — ${(MCQ_PRODUCTS[product] || MCQ_PRODUCTS.tests).name}`;

// Abhyas: a question counts as mastered once it has been answered right again on revision (Leitner box 3+)
export const MASTERED_BOX = 3;

// UPSC Prelims GS rules, used for every new test and every Abhyas mastery test
export const UPSC_RULES = { questionCount: 100, durationMinutes: 120, marksPerQuestion: 2, negativeMarkingRatio: 0.33 };

// Kasauti's share of each subject's question bank: enough for three 100-question full tests, held back
// from Abhyas so students meet them fresh. Subtopics this small or smaller are shared by both.
export const KASAUTI_RESERVE = { questions: 300, fullTests: 3, sharedUpTo: 3 };
