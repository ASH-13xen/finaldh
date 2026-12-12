import express from 'express';
import multer from 'multer';
import { authenticateToken } from '../middlewares/authMiddleware.js';
import {
  overview, chapterTopics, search, topicPyqs, checkPyq,
  adminSets, adminUpload, adminUpdateSet, adminDeleteSet, adminRun, adminStop, adminTopics, adminUpdateTopic,
} from '../controllers/testNotesController.js';

// /api/test-notes — Test Notes. See controllers/testNotesController.js for the contract.

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(/\.docx$/i.test(file.originalname) ? null : new Error('Only Word (.docx) files'), true),
});

const router = express.Router();
router.use(authenticateToken);

router.get('/', overview);
router.get('/chapters/:key', chapterTopics);
router.get('/search', search);
router.get('/topics/:id/pyqs', topicPyqs);
router.post('/pyqs/:id/check', checkPyq);

router.get('/admin/sets', adminSets);
router.post('/admin/sets', upload.single('file'), adminUpload);
router.patch('/admin/sets/:id', adminUpdateSet);
router.delete('/admin/sets/:id', adminDeleteSet);
router.post('/admin/sets/:id/run', adminRun);
router.post('/admin/sets/:id/stop', adminStop);
router.get('/admin/sets/:id/topics', adminTopics);
router.patch('/admin/topics/:id', adminUpdateTopic);

export default router;
