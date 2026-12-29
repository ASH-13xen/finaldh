import express from 'express';
import { authenticateToken } from '../middlewares/authMiddleware.js';
import { listMasterSubjects } from '../controllers/economyController.js';
import economyRoutes from './economyRoutes.js';

// /api/master — the Master File hub. /subjects lists the subjects; every subject's Master File is
// served by the Economy Master File routes at /api/master/:subject (economy, polity, environment).
const router = express.Router();
router.get('/subjects', authenticateToken, listMasterSubjects);
router.use('/:subject', economyRoutes);

export default router;
