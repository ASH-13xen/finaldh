import zlib from 'node:zlib';

// Builds a small .docx in the content team's question format, for tests. Only the parts the parser
// reads are written (document, styles, relationships, pictures), stored without compression.

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const para = (text, style) => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p>`;
const picture = (rid) => `<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="${rid}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

// A 1x1 PNG
export const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082', 'hex');

// spec: { title, topics: [{ name, subtopics: [{ name, questions: [q] }] }] }
// q: { n, stem: [lines], tag, tagAfterOptions?, options: [4 texts], tick: 'a'..'d', answer: 'a'..'d', expl: [bullets], image?, extraBlankOptions? }
export function makeDocx(spec) {
  const body = [];
  const media = [];
  body.push(para(spec.title, 'Title'));
  body.push(para('Index'));
  for (const t of spec.topics) body.push(para(`${t.name} — ${t.subtopics.reduce((n, s) => n + s.questions.length, 0)} questions`));
  spec.topics.forEach((t, ti) => {
    const count = t.declared ?? t.subtopics.reduce((n, s) => n + s.questions.length, 0);
    body.push(para(`${ti + 1}. ${t.name} (${count})`, 'Heading1'));
    for (const s of t.subtopics) {
      body.push(para(s.name, 'Heading2'));
      for (const q of s.questions) {
        body.push(para(`Q${q.n}. ${q.stem[0]}`));
        for (const line of q.stem.slice(1)) body.push(para(line));
        if (q.tag && !q.tagAfterOptions) body.push(para(`[${q.tag}]`));
        if (q.image) { media.push(PNG); body.push(picture(`rId${100 + media.length}`)); }
        const letters = ['a', 'b', 'c', 'd'];
        q.options.forEach((o, i) => body.push(para(`(${letters[i]}) ${o}${q.tick === letters[i] && !q.extraBlankOptions ? '  ✓' : ''}`)));
        if (q.tag && q.tagAfterOptions) body.push(para(`[${q.tag}]`));
        if (q.extraBlankOptions) letters.forEach((l) => body.push(para(`(${l})${q.tick === l ? '   ✓' : ''}`)));
        if (q.answer) body.push(para(`Answer: (${q.answer}) ${q.options[letters.indexOf(q.answer)]}`));
        body.push(para('Explanation:'));
        for (const b of q.expl || []) body.push(para(`• ${b}`));
      }
    }
  });
  const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body.join('')}</w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style></w:styles>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${media.map((_, i) => `<Relationship Id="rId${101 + i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.png"/>`).join('')}</Relationships>`;
  const files = [
    ['word/document.xml', Buffer.from(document, 'utf8')],
    ['word/styles.xml', Buffer.from(styles, 'utf8')],
    ['word/_rels/document.xml.rels', Buffer.from(rels, 'utf8')],
    ...media.map((m, i) => [`word/media/image${i + 1}.png`, m])
  ];
  return zipStored(files);
}

function zipStored(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// A standard question with sensible defaults
export const q = (n, overrides = {}) => ({
  n,
  stem: [`Question number ${n} about the subject?`],
  tag: 'CSE 2019',
  options: [`Alpha ${n}`, `Beta ${n}`, `Gamma ${n}`, `Delta ${n}`],
  tick: 'b',
  answer: 'b',
  expl: [`Background: context for question ${n}.`, `Option (a) is wrong because of a reason.`, `Exam tip: remember ${n}.`],
  ...overrides
});
