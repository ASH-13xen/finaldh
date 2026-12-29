import express from 'express';
import { authenticateToken } from '../middlewares/authMiddleware.js';
import { listMasterSubjects, adminCreateMasterSubject } from '../controllers/economyController.js';
import economyRoutes from './economyRoutes.js';

// /api/master — the Master File hub. /subjects lists the subjects (built-in + admin-created);
// POST /subjects creates a new subject; every subject's Master File is served at /api/master/:subject.
const router = express.Router();
router.get('/subjects', authenticateToken, listMasterSubjects);
router.post('/subjects', authenticateToken, adminCreateMasterSubject);
router.use('/:subject', economyRoutes);

export default router;
