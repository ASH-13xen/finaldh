// masterUploadJob.js — direct Admin panel upload pipeline for Master File subjects.
// Accepts up to 4 Word (.docx) files:
//   notes            — Theme-wise Tests / notes (.docx)
//   peripheral       — Peripheral Knowledge Box (.docx)
//   pyqsArranged     — PYQs arranged by Master File topics (.docx)
//   pyqsCompilation  — Complete year/chapter-wise PYQ compilation (.docx)
//
// Steps (tracked in-memory per subject for live polling):
//   1. Parse .docx files (deterministic XML parser; optional Gemini fallback if notes layout differs)
//   2. Register discovered themes (dynamic subjects) + upload extracted images to S3/R2
//   3. Upsert topics + peripheral knowledge boxes
//   4. Upsert PYQs into the subject's Question Bank + link themes
//   5. Optional Gemini pass: place unplaced PYQs under Master File topics
//   6. Optional Gemini pass: draft missing Conceptual depth / Peripheral knowledge extras

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import EconomyTheme from '../models/EconomyTheme.js';
import EconomyTopic from '../models/EconomyTopic.js';
import QuestionBank from '../models/QuestionBank.js';
import QuizQuestion from '../models/QuizQuestion.js';
import { parseMasterDocxBundle, extractDocxPlainText } from './masterDocxParser.js';
import { importParsed, uploadParsedImages, normaliseParsed } from './economyImport.js';
import { mapBankRow } from './bankImport.js';
import { getSubjectAsync, registerSubjectThemes, DEFAULT_BRAND, normBrand, scopeKey } from './masterSubjects.js';
import { isGeminiConfigured, runJsonExtraction } from './aiProvider.js';
import { tagManyPyqs } from './economyPyqTagging.js';
import { draftManyExtras } from './economyExtras.js';

const jobs = new Map(); // subjectKey -> state

const safeRm = (p) => { if (p) fsp.rm(p, { recursive: true, force: true }).catch(() => {}); };

const GEMINI_FALLBACK_SYSTEM = `You convert raw UPSC study notes into structured Master File JSON.
Group notes under concise themes and numbered topics.
Return JSON only:
{
  "themes": ["Theme title"],
  "topics": [
    {
      "theme": "exact theme title from themes",
      "section": "optional sub-theme or empty string",
      "number": 1,
      "title": "concise topic title",
      "answer": "A|B|C|D or null",
      "bullets": ["key point 1", "key point 2"],
      "traps": ["common misconception"],
      "valueAddition": ["extra fact"],
      "pyqYears": ["2023"]
    }
  ]
}
Keep facts accurate and faithful to the input text. Never invent statistics.`;

const parseNotesWithGeminiFallback = async (notesPath, subjectTitle, onLog) => {
  const rawText = extractDocxPlainText(notesPath);
  if (!rawText.trim()) return { topics: [], discoveredThemes: [] };
  const chunks = [];
  const CHUNK_SIZE = 28000;
  const MAX_CHUNKS = 8;
  for (let i = 0; i < rawText.length && chunks.length < MAX_CHUNKS; i += CHUNK_SIZE) {
    chunks.push(rawText.slice(i, i + CHUNK_SIZE));
  }
  const truncated = rawText.length > CHUNK_SIZE * MAX_CHUNKS;
  const themes = new Set();
  const topics = [];
  for (let i = 0; i < chunks.length; i++) {
    onLog?.(`Gemini parsing notes chunk ${i + 1}/${chunks.length}…`);
    const out = await runJsonExtraction({
      system: GEMINI_FALLBACK_SYSTEM,
      prompt: `Subject: ${subjectTitle}\nChunk ${i + 1} of ${chunks.length}\n\nNOTES:\n${chunks[i]}`,
      maxOutputTokens: 8192,
      maxRetries: 3,
      forceProvider: 'gemini',
    });
    for (const th of Array.isArray(out?.themes) ? out.themes : []) {
      const clean = String(th || '').trim();
      if (clean) themes.add(clean);
    }
    for (const row of Array.isArray(out?.topics) ? out.topics : []) {
      const title = String(row?.title || '').trim();
      if (!title) continue;
      const sourceTheme = String(row?.theme || [...themes][0] || subjectTitle).trim();
      themes.add(sourceTheme);
      const blocks = [];
      for (const b of Array.isArray(row?.bullets) ? row.bullets : []) {
        const s = String(b || '').trim();
        if (s) blocks.push({ level: 0, glyph: '•', spans: [{ t: s }] });
      }
      for (const tr of Array.isArray(row?.traps) ? row.traps : []) {
        const s = String(tr || '').trim();
        if (s) blocks.push({ level: 0, glyph: null, box: 'trap', spans: [{ t: s }] });
      }
      for (const v of Array.isArray(row?.valueAddition) ? row.valueAddition : []) {
        const s = String(v || '').trim();
        if (s) blocks.push({ level: 0, glyph: null, box: 'value', spans: [{ t: s }] });
      }
      if (!blocks.length) continue;
      topics.push({
        ref: `ai|${topics.length + 1}|${title.toLowerCase().replace(/[^a-z0-9]+/g, '')}`,
        source: 'forum',
        sourceTheme,
        section: String(row?.section || '').trim(),
        number: Number.isInteger(row?.number) ? row.number : topics.length + 1,
        title,
        answer: /^[A-D]$/i.test(row?.answer || '') ? String(row.answer).toUpperCase() : null,
        testRef: null,
        pages: [],
        blocks,
        images: [],
        pyqTags: (Array.isArray(row?.pyqYears) ? row.pyqYears : []).map((y) => String(y).trim()).filter(Boolean).slice(0, 10),
      });
    }
  }
  return { topics, discoveredThemes: [...themes], truncated };
};

export const getUploadJob = (jobScope) => {
  const j = jobs.get(jobScope);
  if (!j) return null;
  return {
    running: j.running,
    stage: j.stage,
    message: j.message,
    progress: j.progress,
    stats: j.stats,
    warnings: (j.warnings || []).slice(0, 25),
    error: j.error || null,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
  };
};

export const stopUploadJob = (jobScope) => {
  const j = jobs.get(jobScope);
  if (j?.running) {
    j.stopRequested = true;
    return true;
  }
  return false;
};

export const startMasterUploadJob = async ({
  subjectKey,
  brand = DEFAULT_BRAND,
  files = {},
  options = {},
}) => {
  const bKey = normBrand(brand);
  const jobScope = scopeKey(subjectKey, bKey);
  if (jobs.get(jobScope)?.running) {
    throw Object.assign(new Error('An upload/build job is already running for this Master File'), { status: 409 });
  }
  const hasAnyFile = !!(files.notesPath || files.peripheralPath || files.pyqsArrangedPath || files.pyqsCompilationPath);
  if (!hasAnyFile) {
    throw Object.assign(new Error('Upload at least one Word (.docx) file'), { status: 400 });
  }

  const useGeminiPyqs = options.useGeminiPyqs !== false;
  const useGeminiExtras = !!options.useGeminiExtras;
  const useGeminiFallback = options.useGeminiFallback !== false;
  const overwriteEdited = !!options.overwriteEdited;
  const overwriteExtras = !!options.overwriteExtras;
  const autoPublishThemes = !!options.autoPublishThemes;
  const mode = options.mode === 'replace' ? 'replace' : 'merge';

  if ((useGeminiPyqs || useGeminiExtras || useGeminiFallback) && !isGeminiConfigured()) {
    throw Object.assign(new Error('GEMINI_API_KEY is not set in the backend .env — turn off Gemini options or add the key first.'), { status: 503 });
  }

  const job = {
    running: true,
    stage: 'parsing',
    message: 'Reading Word documents…',
    progress: { done: 0, total: 0 },
    stats: {},
    warnings: [],
    error: null,
    startedAt: new Date(),
    finishedAt: null,
    stopRequested: false,
  };
  jobs.set(jobScope, job);

  const imagesDir = fs.mkdtempSync(path.join(os.tmpdir(), `mf-${subjectKey}-${bKey}-`));

  // Run asynchronously so the HTTP request returns immediately and UI polls live progress.
  (async () => {
    try {
      let subject = await getSubjectAsync(subjectKey, bKey);
      if (!subject) throw new Error(`Unknown Master File "${subjectKey}" / "${bKey}"`);

      // Existing topics help match peripheral/PYQ-only uploads to topics already in Mongo.
      const existingTopics = await EconomyTopic.find({ themeKey: { $in: subject.themes.map((t) => t.key) }, hidden: false })
        .select('_id themeKey section number title')
        .lean();

      const bundle = parseMasterDocxBundle({
        subjectKey,
        brand: bKey,
        notesPath: files.notesPath,
        peripheralPath: files.peripheralPath,
        pyqsArrangedPath: files.pyqsArrangedPath,
        pyqsCompilationPath: files.pyqsCompilationPath,
        imagesDir,
        existingTopics,
      });
      job.warnings = bundle.warnings;

      // Optional Gemini fallback if notes.docx didn't match the structured heading layout
      if (files.notesPath && bundle.topics.length === 0 && useGeminiFallback) {
        job.stage = 'gemini-parse';
        job.message = 'Notes layout did not match standard headings — asking Gemini to extract topics…';
        const aiParsed = await parseNotesWithGeminiFallback(files.notesPath, subject.brandTitle || subject.title, (m) => { job.message = m; });
        if (aiParsed.truncated) {
          job.warnings.push('Gemini fallback parser processed only the first ~224,000 characters of notes.docx.');
        }
        bundle.topics = aiParsed.topics;
        bundle.discoveredThemes = aiParsed.discoveredThemes;
        bundle.stats.topicsParsed = aiParsed.topics.length;
        bundle.stats.discoveredThemes = aiParsed.discoveredThemes.length;
        bundle.stats.usedGeminiParser = true;
      }

      // Register newly discovered themes for dynamic subjects OR any custom brand Master File
      if (bundle.discoveredThemes.length && (subject.isDynamic || bKey !== DEFAULT_BRAND)) {
        subject = await registerSubjectThemes(subjectKey, bundle.discoveredThemes, bKey);
      } else if (!subject.isDynamic && bKey === DEFAULT_BRAND && bundle.stats.usedGeminiParser && subject.themes.length) {
        // Built-in default subject: map unmatched Gemini theme labels to the first theme so topics aren't silently dropped
        const fallbackKey = subject.themes[0].key;
        for (const tp of bundle.topics) {
          if (!subject.themeForTopic({ title: tp.title, sourceTheme: tp.sourceTheme })) tp.themeKey = fallbackKey;
        }
      }

      job.stats = { ...bundle.stats };

      const keyOfRef = new Map();
      let idOfKey = new Map();

      // ---- Topics + Images
      if (bundle.topics.length) {
        job.stage = 'images';
        job.message = `Uploading diagrams & maps (${bundle.stats.imagesExtracted} found)…`;
        const parsed = { subject: subject.key, topics: bundle.topics };
        if (bundle.stats.imagesExtracted > 0 || bundle.topics.some((t) => t.images?.some((im) => im.file))) {
          const imgReport = await uploadParsedImages(parsed, imagesDir, subject.key);
          job.stats.images = imgReport;
        }

        job.stage = 'topics';
        job.message = `Saving ${bundle.topics.length} topics…`;
        const topicReport = await importParsed(parsed, { subject: subject.key, brand: bKey, subjectObj: subject, mode, overwriteEdited });
        const { indexMap, ...publicTopicReport } = topicReport;
        job.stats.topics = publicTopicReport;
        if (topicReport.errors?.length) job.warnings.push(...topicReport.errors.slice(0, 10).map((e) => `Skipped topic: ${e}`));

        // Build keyOfRef & extras using original row index map (safe even if some rows were skipped!)
        const keys = [];
        const extras = [];
        bundle.topics.forEach((t, i) => {
          const normDoc = indexMap?.get(i);
          if (!normDoc?.importKey) return;
          keys.push(normDoc.importKey);
          if (t.ref) keyOfRef.set(t.ref, normDoc.importKey);
          if (t.research) extras.push({ key: normDoc.importKey, research: t.research });
        });
        const saved = await EconomyTopic.find({ importKey: { $in: keys } }).select('importKey').lean();
        idOfKey = new Map(saved.map((t) => [t.importKey, t._id]));

        // Save peripheral knowledge from the bundle onto imported topics
        if (extras.length) {
          const er = await EconomyTopic.bulkWrite(extras.map((x) => ({
            updateOne: {
              filter: { importKey: x.key, ...(overwriteExtras ? {} : { extrasStatus: 'none', research: '' }) },
              update: { $set: { research: x.research, extrasStatus: 'published' } },
            },
          })), { ordered: false });
          job.stats.peripheralWritten = er.modifiedCount;
        }

        if (autoPublishThemes) {
          const tKeys = [...new Set([...(indexMap?.values() || [])].map((t) => t.themeKey))];
          await EconomyTheme.updateMany({ key: { $in: tKeys } }, { $set: { isPublished: true } });
        }
      } else if (bundle.peripheralPatches.length) {
        // Peripheral-only upload against existing topics in Mongo
        job.stage = 'peripheral';
        job.message = `Updating peripheral knowledge on ${bundle.peripheralPatches.length} topics…`;
        let written = 0;
        for (const p of bundle.peripheralPatches) {
          let imgs = [];
          if (p.images?.length) {
            const fake = { topics: [{ images: p.images }] };
            await uploadParsedImages(fake, imagesDir, subject.key);
            imgs = fake.topics[0].images.filter((im) => im.key);
          }
          const topic = await EconomyTopic.findById(p.topicId);
          if (!topic) continue;
          if (overwriteExtras || !topic.research) {
            topic.research = p.research;
            topic.extrasStatus = 'published';
          }
          if (imgs.length) {
            const have = new Set((topic.images || []).map((i) => i.key));
            for (const im of imgs) if (!have.has(im.key)) topic.images.push(im);
          }
          await topic.save();
          written++;
        }
        job.stats.peripheralWritten = written;
      }

      // ---- PYQs (arranged + compilation) — shared bank per subject, topic IDs added for this brand
      const pyqSubject = subject.pyqSubject || `${subject.title} UPSC PYQs`;
      const brandThemeKeys = subject.themes.map((t) => t.key);
      let unplacedPyqIds = [];
      if (bundle.pyqRows.length) {
        job.stage = 'pyqs';
        job.message = `Saving ${bundle.pyqRows.length} PYQs into "${pyqSubject}"…`;
        const mapped = bundle.pyqRows.map((row) => ({ row, ...mapBankRow(row) }));
        const good = mapped.filter((m) => m.doc);
        if (!(await QuestionBank.exists({ subject: pyqSubject }))) {
          await QuestionBank.create({
            subject: pyqSubject,
            title: `${subject.title} — UPSC PYQs (Master File)`,
            order: await QuestionBank.countDocuments({}),
          });
        }

        const resolveTopicIds = (refs = []) => refs.map((ref) => {
          const k = keyOfRef.get(ref);
          if (k && idOfKey.has(k)) return idOfKey.get(k);
          if (/^[a-f0-9]{24}$/i.test(ref)) return ref;
          return null;
        }).filter(Boolean);

        const ops = good.map(({ row, doc }, seq) => {
          const { whyCorrect, aiStatus, ...body } = doc;
          const ids = resolveTopicIds(row.topics);
          return {
            updateOne: {
              filter: { subject: pyqSubject, sourceRef: doc.sourceRef },
              update: {
                $set: { ...body, topic: row.topic, seq },
                $setOnInsert: {
                  whyCorrect,
                  aiStatus,
                  econTag: { by: ids.length ? 'admin' : null, confidence: null, at: ids.length ? new Date() : null },
                },
                ...(ids.length ? { $addToSet: { econTopics: { $each: ids } } } : {}),
              },
              upsert: true,
            },
          };
        });
        const r = await QuizQuestion.bulkWrite(ops, { ordered: false });
        // Mark any existing untagged questions that just received arranged-PYQ topic links
        const linkedRefs = good.filter((m) => resolveTopicIds(m.row.topics).length > 0).map((m) => m.doc.sourceRef).filter(Boolean);
        if (linkedRefs.length) {
          await QuizQuestion.updateMany(
            { subject: pyqSubject, sourceRef: { $in: linkedRefs }, 'econTag.by': null },
            { $set: { econTag: { by: 'admin', confidence: null, at: new Date() } } }
          );
        }
        job.stats.pyqs = {
          usable: good.length,
          skipped: mapped.filter((m) => m.skip).length,
          added: r.upsertedCount,
          updated: r.modifiedCount,
          withTopicHeading: good.filter((m) => m.row.topics?.length).length,
        };

        // Link each theme's PYQs tab to its sub-themes (from newly parsed topics OR existing topics for this brand)
        const themeOfSection = new Map();
        for (const t of (bundle.topics.length ? bundle.topics : existingTopics)) {
          const secTitle = (t.section || '').replace(/^\S+\s/, '').trim();
          const tKey = t.themeKey || subject.themeForTopic({ title: t.title, sourceTheme: t.sourceTheme });
          if (secTitle && tKey) themeOfSection.set(secTitle, tKey);
        }
        const topicsOfTheme = {};
        for (const { row } of good) {
          const tk = themeOfSection.get(row.topic);
          if (tk) (topicsOfTheme[tk] ||= new Set()).add(row.topic);
        }
        for (const [tk, set] of Object.entries(topicsOfTheme)) {
          await EconomyTheme.updateOne(
            { key: tk, 'pyq.subject': { $in: ['', pyqSubject, null] } },
            { $set: { pyq: { subject: pyqSubject, topics: [...set] } } }
          );
        }

        // Gather PYQs that have no topic yet in THIS brand for the optional Gemini placement step
        const brandTopicIds = (await EconomyTopic.find({ themeKey: { $in: brandThemeKeys } }).select('_id').lean()).map((t) => t._id);
        unplacedPyqIds = (await QuizQuestion.find({
          subject: pyqSubject,
          econTopics: { $nin: brandTopicIds },
        }).select('_id').lean()).map((q) => q._id);
      }

      // ---- Optional Gemini: place unplaced PYQs under THIS brand's topics (preserves other brands!)
      if (!job.stopRequested && useGeminiPyqs && unplacedPyqIds.length > 0 && brandThemeKeys.length > 0) {
        job.stage = 'gemini-pyqs';
        job.message = `Gemini placing ${unplacedPyqIds.length} unplaced PYQs under topics…`;
        job.progress = { done: 0, total: unplacedPyqIds.length };
        const tagRes = await tagManyPyqs(unplacedPyqIds, {
          themeKeys: brandThemeKeys,
          subjectTitle: subject.title,
          forceGemini: true,
          preserveOtherBrands: true,
          shouldStop: () => job.stopRequested,
          onProgress: (s) => { job.progress = { done: s.done, total: s.total, placed: s.placed, failed: s.failed }; },
        });
        job.stats.geminiPyqs = { done: tagRes.done, placed: tagRes.placed, failed: tagRes.failed };
        if (tagRes.errors?.length) job.warnings.push(...tagRes.errors.map((e) => `Gemini PYQ tagging: ${e.error}`));
      }

      // ---- Optional Gemini: draft Conceptual depth / Peripheral knowledge where missing
      if (!job.stopRequested && useGeminiExtras && brandThemeKeys.length > 0) {
        const missingIds = (await EconomyTopic.find({
          themeKey: { $in: brandThemeKeys },
          hidden: false,
          $or: [{ research: { $in: ['', null] } }, { additionalFacts: { $in: ['', null] } }, { 'facts.0': { $exists: false } }],
        }).sort({ order: 1 }).select('_id').lean()).map((t) => t._id);
        if (missingIds.length) {
          job.stage = 'gemini-extras';
          job.message = `Gemini drafting extras for ${missingIds.length} topics…`;
          job.progress = { done: 0, total: missingIds.length };
          const exRes = await draftManyExtras(missingIds, {
            concurrency: 3,
            subjectTitle: subject.title,
            forceGemini: true,
            shouldStop: () => job.stopRequested,
            onProgress: (s) => { job.progress = { done: s.done, total: s.total, failed: s.failed }; },
          });
          job.stats.geminiExtras = { done: exRes.done, total: exRes.total, failed: exRes.failed };
          if (exRes.errors?.length) job.warnings.push(...exRes.errors.slice(0, 5).map((e) => `Gemini extras: ${e.error}`));
        }
      }

      job.stage = job.stopRequested ? 'stopped' : 'done';
      job.message = job.stopRequested ? 'Stopped before finishing — saved items are kept.' : 'Master File build complete.';
    } catch (err) {
      console.error(`master upload job (${jobScope}) failed:`, err);
      job.stage = 'failed';
      job.error = err.message || 'Upload failed';
      job.message = err.message || 'Upload failed';
    } finally {
      job.running = false;
      job.finishedAt = new Date();
      safeRm(imagesDir);
      for (const p of Object.values(files)) safeRm(p);
    }
  })();

  return getUploadJob(jobScope);
};
