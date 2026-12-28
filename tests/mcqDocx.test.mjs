// Unit tests for the Word question-file parser (no database needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseQuestionDocx, parseExamTag, detectFormat } from '../utils/mcqDocx.js';
import { makeDocx, q } from './helpers/docxFixture.mjs';

const sample = () => makeDocx({
  title: 'Indian Geography',
  topics: [
    {
      name: 'Physiography',
      subtopics: [
        { name: 'Himalayas', questions: [
          q(1),
          q(2, { stem: ['Consider the following statements:', '1. First statement.', '2. Second statement.', 'Which of the statements given above is/are correct?'], tag: 'CDS-(2)-2021', tick: 'c', answer: 'c' }),
          q(3, { extraBlankOptions: true, tick: 'd', answer: 'd', tag: 'NDA (I) 2015' }),
          q(4, { tag: 'Expected: UPSC/CAPF PYQ', expl: ['Background: x.', 'Key check: this answer was verified against a published answer key.'] })
        ] },
        { name: 'Plateau', questions: [
          q(5, { image: true, stem: ['Identify the place marked on the map below.'], tag: 'CAPF 2019' }),
          q(6, { tick: 'a', answer: 'b' }),
          q(7, { tagAfterOptions: true, tag: 'CDS_(I)_2012' }),
          q(8, { stem: ['Question number 1 about the subject?'], options: ['Alpha 1', 'Beta 1', 'Gamma 1', 'Delta 1'], tag: 'NDA (II) 2016' })
        ] }
      ]
    },
    {
      name: 'Rivers',
      declared: 3,
      subtopics: [{ name: 'Ganga System', questions: [q(9, { answer: null, tick: 'a' }), q(10, { options: ['A', 'B', 'C', 'D'], answer: null, tick: null })] }]
    }
  ]
});

test('reads subject, topics, subtopics and every question', () => {
  const r = parseQuestionDocx(sample());
  assert.equal(r.subject, 'Indian Geography');
  assert.deepEqual(r.topics.map((t) => t.name), ['Physiography', 'Rivers']);
  assert.deepEqual(r.topics[0].subtopics.map((s) => s.name), ['Himalayas', 'Plateau']);
  assert.equal(r.questions.length, 10);
  const q1 = r.questions[0];
  assert.equal(q1.topic, 'Physiography');
  assert.equal(q1.subtopic, 'Himalayas');
  assert.equal(q1.correctOption, 'B');
  assert.deepEqual(q1.options.map((o) => o.label), ['A', 'B', 'C', 'D']);
  assert.equal(q1.source.label, 'UPSC CSE 2019');
  assert.equal(q1.source.cse, true);
  assert.ok(q1.explanation.startsWith('• Background:'));
});

test('statement questions keep their lines and are recognised', () => {
  const q2 = parseQuestionDocx(sample()).questions[1];
  assert.equal(q2.questionText.split('\n').length, 4);
  assert.equal(q2.format, 'statements');
  assert.equal(q2.source.label, 'CDS (II) 2021');
  assert.equal(q2.correctOption, 'C');
});

test('an empty repeated set of options is dropped, the answer kept', () => {
  const q3 = parseQuestionDocx(sample()).questions[2];
  assert.deepEqual(q3.options.map((o) => o.text), ['Alpha 3', 'Beta 3', 'Gamma 3', 'Delta 3']);
  assert.equal(q3.correctOption, 'D');
  assert.equal(q3.importable, true);
  assert.ok(q3.fixes.some((f) => /empty repeated set/.test(f)));
});

test('"Expected: UPSC/CAPF PYQ" is kept word for word; Key check marks the answer verified', () => {
  const q4 = parseQuestionDocx(sample()).questions[3];
  assert.equal(q4.source.label, 'Expected: UPSC/CAPF PYQ');
  assert.equal(q4.source.expected, true);
  assert.equal(q4.verified, true);
});

test('pictures are attached and make the question map-based', () => {
  const r = parseQuestionDocx(sample());
  const q5 = r.questions[4];
  assert.equal(q5.images.length, 1);
  assert.equal(q5.format, 'map');
  assert.equal(r.images.size, 1);
  assert.equal([...r.images.values()][0].contentType, 'image/png');
});

test('when the tick and the Answer line disagree, the Answer line wins and it is flagged', () => {
  const q6 = parseQuestionDocx(sample()).questions[5];
  assert.equal(q6.correctOption, 'B');
  assert.ok(q6.issues.some((i) => i.code === 'tick_mismatch'));
});

test('a tag printed after the options is still read; underscores are understood', () => {
  const q7 = parseQuestionDocx(sample()).questions[6];
  assert.equal(q7.source.label, 'CDS (I) 2012');
});

test('a question printed twice is imported once and the other exam is added as "also asked in"', () => {
  const r = parseQuestionDocx(sample());
  const q8 = r.questions[7];
  assert.equal(q8.skip, true);
  assert.equal(q8.duplicateOf, 1);
  assert.deepEqual(r.questions[0].alsoAsked.map((s) => s.label), ['NDA (II) 2016']);
});

test('no Answer line: the tick is used; no answer at all: not imported', () => {
  const r = parseQuestionDocx(sample());
  assert.equal(r.questions[8].correctOption, 'A');
  assert.ok(r.questions[8].issues.some((i) => i.code === 'no_answer_line'));
  assert.equal(r.questions[9].importable, false);
  assert.ok(r.questions[9].issues.some((i) => i.code === 'no_key'));
  assert.equal(r.counts.importable, 8);
  assert.equal(r.counts.skipped, 1);
  assert.equal(r.counts.error, 1);
});

test('a topic whose heading count differs from what was found is reported', () => {
  const r = parseQuestionDocx(sample());
  assert.ok(r.fileIssues.some((i) => /Rivers.*says \(3\).*2 questions/.test(i.message)));
});

test('a count in brackets after a subtopic heading is not part of its name (a year is)', () => {
  const r = parseQuestionDocx(makeDocx({
    title: 'Polity',
    topics: [{
      name: 'Basics',
      subtopics: [
        { name: 'Sources and Borrowed Features (2)', questions: [q(1), q(2, { stem: ['Another question about sources?'] })] },
        { name: 'Constitution - Meaning (5)', questions: [q(3, { stem: ['A third question?'] })] },
        { name: 'Government of India Act (1935)', questions: [q(4, { stem: ['A fourth question?'] })] }
      ]
    }]
  }));
  assert.deepEqual(r.topics[0].subtopics.map((s) => s.name), ['Sources and Borrowed Features', 'Constitution - Meaning', 'Government of India Act (1935)']);
  assert.equal(r.questions[0].subtopic, 'Sources and Borrowed Features');
  assert.ok(r.fileIssues.some((i) => /Constitution - Meaning.*says \(5\).*1 questions/.test(i.message)));
  assert.ok(!r.fileIssues.some((i) => /Sources and Borrowed/.test(i.message)), 'a matching count raises nothing');
});

test('"[CSE 2019] [Moderate | Conceptual]": difficulty and type are read, never left in the question', () => {
  const r = parseQuestionDocx(makeDocx({
    title: 'Polity',
    topics: [{ name: 'Rights', subtopics: [{ name: 'Freedom', questions: [
      q(1, { tag: 'CSE 2019] [Difficult | Factual' }),
      q(2, { stem: ['Which article covers this?', '[Easy | Conceptual]'], tag: null }),
      q(3, { stem: ['A question with only an exam tag?'], tag: 'CDS (II) 2020' })
    ] }] }]
  }));
  const [a, b, c] = r.questions;
  assert.equal(a.source.label, 'UPSC CSE 2019');
  assert.equal(a.source.raw, 'CSE 2019', 'the exam tag alone');
  assert.equal(a.difficulty, 'Hard');
  assert.equal(a.questionType, 'factual');
  assert.equal(b.difficulty, 'Easy');
  assert.equal(b.questionType, 'conceptual');
  assert.ok(!/Easy|Conceptual|\[/.test(b.questionText), 'a level line on its own is not part of the question');
  assert.equal(c.difficulty, null, 'no bracket: the defaults apply on import');
  assert.equal(c.questionType, null);
});

test('exam tags in all their spellings', () => {
  const cases = {
    'CDS (II) 2021': 'CDS (II) 2021', 'CDS-(1)-2020': 'CDS (I) 2020', 'CDS_(2)_2019': 'CDS (II) 2019', 'NDA-1 2014': 'NDA (I) 2014',
    'NDA (I) & (II) 2013': 'NDA (I & II) 2013', 'CSE Prelims 2017': 'UPSC CSE 2017', 'UPSC CSE 2015': 'UPSC CSE 2015',
    'CAPE (AC) 2016': 'CAPF (AC) 2016', 'CISF-LDC-2018': 'CISF LDC 2018', 'CISF (AC) 2011-11': 'CISF (AC) 2011',
    'UPSC SCRRA 2010': 'UPSC SCRA 2010', 'CGS-2022': 'Geo-Scientist 2022', 'EPFO-PA-2023': 'EPFO PA 2023', 'SO (LDC) 2015-20': 'SO (LDC) 2015'
  };
  for (const [raw, label] of Object.entries(cases)) assert.equal(parseExamTag(raw).label, label, raw);
  assert.equal(parseExamTag('CSE 2017').cse, true);
  assert.equal(parseExamTag('CDS (I) 2017').cse, false);
});

test('question formats', () => {
  assert.equal(detectFormat(['Match List-I with List-II', 'A. x'], false), 'match');
  assert.equal(detectFormat(['Assertion (A): x', 'Reason (R): y'], false), 'assertion');
  assert.equal(detectFormat(['Arrange the following in chronological order'], false), 'sequence');
  assert.equal(detectFormat(['Who wrote this book?'], false), 'direct');
});

test('not a Word file -> a clear error', () => {
  assert.throws(() => parseQuestionDocx(Buffer.from('hello world, not a zip at all')), /not a Word/);
});

// The two real files from the content team, when present on this machine
const REAL = [
  ['C:/Users/ashan/Downloads/Indian_Geography (1).docx', 1076, 'Indian Geography'],
  ['C:/Users/ashan/Downloads/Modern_History (2).docx', 1081, 'Modern History']
];
for (const [file, total, subject] of REAL) {
  test(`real file: ${subject}`, { skip: !fs.existsSync(file) && 'sample file not on this machine' }, () => {
    const r = parseQuestionDocx(fs.readFileSync(file));
    assert.equal(r.subject, subject);
    assert.equal(r.questions.length, total);
    assert.equal(r.counts.error, 0, 'every question has options and an answer');
    for (const t of r.topics) assert.equal(t.count, t.declaredCount, `topic ${t.name} count matches its heading`);
    assert.ok(r.questions.filter((x) => x.importable).every((x) => x.options.length >= 3 && x.correctOption));
  });
}

// The 17 final subject files (December 2026), when present on this machine
const FINAL_DIR = 'C:/Users/ashan/Downloads/All_17_Subject_Final_Files';
const finalFiles = fs.existsSync(FINAL_DIR) ? fs.readdirSync(FINAL_DIR).filter((f) => f.endsWith('.docx')) : [];
test('final subject files: every question imports, every heading count matches', { skip: !finalFiles.length && 'final files not on this machine' }, () => {
  for (const f of finalFiles) {
    const r = parseQuestionDocx(fs.readFileSync(`${FINAL_DIR}/${f}`));
    assert.equal(r.counts.error, 0, `${f}: no question is rejected`);
    assert.ok(!r.fileIssues.some((i) => /says \(/.test(i.message)), `${f}: topic and subtopic counts match their headings`);
    for (const t of r.topics) for (const s of t.subtopics) assert.ok(!/\(\d{1,3}\)$/.test(s.name) || /\(32\)$/.test(s.name), `${f}: "${s.name}" has no count left in its name`);
    for (const x of r.questions.filter((y) => y.importable)) {
      assert.ok(x.difficulty && x.questionType, `${f} Q${x.numberInFile}: difficulty and type read from the file`);
      assert.ok(!/^\[?\s*(easy|moderate|difficult)\b/im.test(x.questionText), `${f} Q${x.numberInFile}: no level line in the question`);
    }
  }
});
