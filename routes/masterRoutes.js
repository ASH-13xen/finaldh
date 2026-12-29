import express from 'express';
import { authenticateToken } from '../middlewares/authMiddleware.js';
import { listMasterSubjects, adminCreateMasterSubject, adminCreateMasterBrand } from '../controllers/economyController.js';
import economyRoutes from './economyRoutes.js';

// /api/master — the Master File hub. /subjects lists subjects + their brand Master Files;
// POST /subjects creates a new subject; POST /:subject/brands creates a brand Master File inside it;
// /:subject/b/:brand serves a specific brand Master File; /:subject serves the subject's default Master File.
const router = express.Router();
router.get('/subjects', authenticateToken, listMasterSubjects);
router.post('/subjects', authenticateToken, adminCreateMasterSubject);
router.post('/:subject/brands', authenticateToken, adminCreateMasterBrand);
router.use('/:subject/b/:brand', economyRoutes);
router.use('/:subject', economyRoutes);

export default router;
