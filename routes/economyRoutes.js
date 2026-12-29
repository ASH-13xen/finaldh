import express from 'express';
import multer from 'multer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { authenticateToken } from '../middlewares/authMiddleware.js';
import { getSubjectAsync, DEFAULT_BRAND, normBrand } from '../utils/masterSubjects.js';
import {
  listThemes,
  getTheme,
  getThemePyqs,
  getTopic,
  getTopicPyqs,
  pyqStats,
  checkPyq,
  searchTopics,
  revisionQueue,
  setProgress,
  getSourcePage,
  getTopicImage,
  adminStatus,
  adminVisibility,
  adminListTopics,
  adminUpdateTopic,
  adminAiExtras,
  adminThemeAiExtras,
  adminStopThemeAiExtras,
  adminPublishThemeExtras,
  adminAiExtrasJobs,
  adminUpdateTheme,
  adminImport,
  adminUploadSourcePdf,
  adminUploadDocxBundle,
  adminGetUploadDocxStatus,
  adminStopUploadDocx,
  adminListPyqs,
  adminPlacePyq,
  adminStartPyqTagging,
  adminStopPyqTagging,
  adminPyqTaggingStatus,
} from '../controllers/economyController.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, '../uploads/temp');
if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, tempDir),
    filename: (req, file, cb) => cb(null, `em-${Date.now()}-${Math.round(Math.random() * 1e9)}${path.extname(file.originalname || '').slice(0, 10)}`),
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

const docxBundleUpload = upload.fields([
  { name: 'notes', maxCount: 1 },
  { name: 'peripheral', maxCount: 1 },
  { name: 'pyqsArranged', maxCount: 1 },
  { name: 'pyqsCompilation', maxCount: 1 },
]);
const withDocxUpload = (req, res, next) => docxBundleUpload(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));

// /api/economy — Economy Master File. See controllers/economyController.js for the contract.
// The same router serves every Master File subject at /api/master/:subject (routes/masterRoutes.js).
const router = express.Router({ mergeParams: true });
router.use(authenticateToken);
router.use(async (req, res, next) => {
  try {
    req.subject = req.params.subject || 'economy';
    req.brand = normBrand(req.params.brand || DEFAULT_BRAND);
    const subj = await getSubjectAsync(req.subject, req.brand);
    if (!subj) return res.status(404).json({ error: req.brand === DEFAULT_BRAND ? 'Unknown Master File subject' : 'Unknown Master File brand' });
    req.subjectObj = subj;
    next();
  } catch (err) {
    next(err);
  }
});

router.get('/themes', listThemes);
router.get('/pyq-stats', pyqStats);
router.get('/themes/:key', getTheme);
router.get('/themes/:key/pyqs', getThemePyqs);
router.get('/topics/:id', getTopic);
router.get('/topics/:id/pyqs', getTopicPyqs);
router.post('/pyqs/:id/check', checkPyq);
router.get('/search', searchTopics);
router.get('/revision', revisionQueue);
router.put('/progress/:topicId', setProgress);
router.get('/source-page/:page', getSourcePage);
router.get('/images/:key', getTopicImage);

router.get('/admin/status', adminStatus);
router.get('/admin/visibility', adminVisibility);
router.put('/admin/visibility', adminVisibility);
router.get('/admin/topics', adminListTopics);
router.patch('/admin/topics/:id', adminUpdateTopic);
router.post('/admin/topics/:id/ai-extras', adminAiExtras);
router.patch('/admin/themes/:key', adminUpdateTheme);
router.post('/admin/themes/:key/ai-extras', adminThemeAiExtras);
router.post('/admin/themes/:key/ai-extras/stop', adminStopThemeAiExtras);
router.post('/admin/themes/:key/publish-extras', adminPublishThemeExtras);
router.get('/admin/ai-extras-jobs', adminAiExtrasJobs);
router.post('/admin/import', upload.single('file'), adminImport);
router.post('/admin/source-pdf', upload.single('file'), adminUploadSourcePdf);
router.post('/admin/upload-docx', withDocxUpload, adminUploadDocxBundle);
router.get('/admin/upload-docx', adminGetUploadDocxStatus);
router.post('/admin/upload-docx/stop', adminStopUploadDocx);
router.get('/admin/pyqs', adminListPyqs);
router.patch('/admin/pyqs/:id', adminPlacePyq);
router.post('/admin/pyq-tagging', adminStartPyqTagging);
router.post('/admin/pyq-tagging/stop', adminStopPyqTagging);
router.get('/admin/pyq-tagging', adminPyqTaggingStatus);

export default router;
