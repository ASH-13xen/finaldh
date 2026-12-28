import express from 'express';
import multer from 'multer';
import {
  createTest,
  uploadQuestionsCsv,
  listTestsAdmin,
  updateTest,
  deleteTest,
  listQuestionsAdmin,
  createQuestion,
  updateQuestion,
  deleteQuestionById,
  getSubjects,
  getTests,
  startTest,
  getAttempt,
  saveResponse,
  submitAttempt,
  getAttemptResult,
  getAttemptHistory,
  getOverview,
  revealAnswer,
  updateAttemptSettings,
  startFlaggedPractice,
  startMistakesPractice,
  getAttemptQuotaAdmin,
  updateAttemptQuotaAdmin,
  setMistakeTag
} from '../controllers/mcqController.js';
import {
  checkDocx,
  importDocx,
  listBankSubjectsAdmin,
  listBankQuestionsAdmin,
  updateBankQuestionAdmin,
  buildSectionalTest,
  reserveForKasauti,
  buildFullTestFromReserve,
  getImage,
  getPracticeSubjects,
  getMcqStore,
  getPracticeTree,
  startPractice,
  getPracticeSummary
} from '../controllers/mcqBankController.js';
import {
  setDailyGoal,
  saveNote,
  listNotes,
  searchQuestions,
  similarQuestions,
  subtopicReport,
  explainSimpler
} from '../controllers/abhyasController.js';
import { flagQuestion, unflagQuestion, listFlags } from '../controllers/mcqFlagController.js';
import {
  submitReport,
  myReports,
  listReportsAdmin,
  reportsCountAdmin,
  resolveReport,
  rejectAllForQuestion
} from '../controllers/mcqReportController.js';
import {
  getStudentMcqPurchaseRequests,
  getAdminMcqPurchaseRequests,
  approveMcqPurchaseRequest,
  rejectMcqPurchaseRequest,
  trackMcqTelegramNotification,
  highlightMcqPurchaseRequest,
  getMcqPurchaseRequestScreenshot,
  getSubjectPricingAdmin,
  upsertSubjectPricing
} from '../controllers/mcqPurchaseController.js';
import { authenticateToken, optionalAuth } from '../middlewares/authMiddleware.js';
import { requireAdmin } from '../middlewares/adminMiddleware.js';
import { abhyasOpen } from '../constants/mcqProducts.js';
import { getLiveSwitches, getAbhyasLiveAdmin, setAbhyasLiveAdmin } from '../controllers/mcqLiveController.js';

// CSVs are small text files - memory storage, same pattern as pdfPyqRoutes.js
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB
});

// Word question files carry pictures; the two sample files are 0.4 MB and 1.1 MB
const docxUpload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });

const router = express.Router();

// Abhyas routes: admins only until Abhyas is made live (see constants/mcqProducts.js)
const abhyasAccess = async (req, res, next) => {
  let open;
  try { open = await abhyasOpen(); } catch (err) {
    console.error('[abhyasAccess] could not read the Abhyas switch:', err);
    return res.status(500).json({ error: 'Server error checking Abhyas access' });
  }
  return open ? next() : requireAdmin(req, res, next);
};

// Which MCQ sections students can open (public), and the admin's "Make it live for everybody" switch
router.get('/live', getLiveSwitches);
router.get('/admin/abhyas-live', authenticateToken, requireAdmin, getAbhyasLiveAdmin);
router.post('/admin/abhyas-live', authenticateToken, requireAdmin, setAbhyasLiveAdmin);

// Pictures used in questions (public - see getImage)
router.get('/images/:id', getImage);

// Admin: Word files -> question bank (Abhyas) or a full test (Kasauti)
router.post('/admin/docx/check', authenticateToken, docxUpload.single('file'), checkDocx);
router.post('/admin/docx/import', authenticateToken, docxUpload.single('file'), importDocx);
router.get('/admin/bank/subjects', authenticateToken, listBankSubjectsAdmin);
router.get('/admin/bank/questions', authenticateToken, listBankQuestionsAdmin);
router.patch('/admin/bank/questions/:id', authenticateToken, updateBankQuestionAdmin);
router.post('/admin/tests/sectional', authenticateToken, buildSectionalTest);
router.post('/admin/tests/full', authenticateToken, buildFullTestFromReserve);
router.post('/admin/bank/kasauti-reserve', authenticateToken, reserveForKasauti);

// Admin
router.post('/admin/tests', authenticateToken, createTest);
router.post('/admin/tests/:testId/questions/upload-csv', authenticateToken, upload.single('file'), uploadQuestionsCsv);
router.get('/admin/tests', authenticateToken, listTestsAdmin);
router.patch('/admin/tests/:testId', authenticateToken, updateTest);
router.delete('/admin/tests/:testId', authenticateToken, deleteTest);
router.get('/admin/tests/:testId/questions', authenticateToken, listQuestionsAdmin);
router.post('/admin/tests/:testId/questions', authenticateToken, createQuestion);
router.patch('/admin/tests/:testId/questions/:questionId', authenticateToken, updateQuestion);
router.delete('/admin/tests/:testId/questions/:questionId', authenticateToken, deleteQuestionById);

// Admin: reported questions (grouped per question) + one-click resolution
router.get('/admin/reports/count', authenticateToken, reportsCountAdmin);
router.get('/admin/reports', authenticateToken, listReportsAdmin);
router.post('/admin/reports/:reportId/resolve', authenticateToken, resolveReport);
router.post('/admin/questions/:questionId/reports/reject-all', authenticateToken, rejectAllForQuestion);

// Admin: per-student attempt allowance (support tool)
router.get('/admin/quota', authenticateToken, getAttemptQuotaAdmin);
router.post('/admin/quota', authenticateToken, updateAttemptQuotaAdmin);

// Student
router.get('/subjects', authenticateToken, getSubjects);
router.get('/overview', authenticateToken, getOverview);
router.get('/tests', authenticateToken, getTests);
router.post('/tests/:testId/start', authenticateToken, startTest);
router.post('/practice/flagged', authenticateToken, startFlaggedPractice);
router.post('/practice/mistakes', authenticateToken, startMistakesPractice);
// Abhyas (question-bank practice)
router.get('/practice/subjects', authenticateToken, abhyasAccess, getPracticeSubjects);
router.get('/store', optionalAuth, getMcqStore);
router.get('/practice/subjects/:subject/tree', authenticateToken, abhyasAccess, getPracticeTree);
router.get('/practice/summary', authenticateToken, abhyasAccess, getPracticeSummary);
router.post('/practice/start', authenticateToken, abhyasAccess, startPractice);
router.put('/practice/goal', authenticateToken, abhyasAccess, setDailyGoal);
router.get('/practice/notes', authenticateToken, abhyasAccess, listNotes);
router.put('/practice/notes/:questionId', authenticateToken, abhyasAccess, saveNote);
router.get('/practice/search', authenticateToken, abhyasAccess, searchQuestions);
router.get('/practice/questions/:id/similar', authenticateToken, abhyasAccess, similarQuestions);
router.post('/practice/questions/:id/explain-simpler', authenticateToken, abhyasAccess, explainSimpler);
router.get('/practice/subjects/:subject/report', authenticateToken, abhyasAccess, subtopicReport);
router.get('/attempts/history', authenticateToken, getAttemptHistory);
router.get('/attempts/:attemptId', authenticateToken, getAttempt);
router.patch('/attempts/:attemptId/responses/:order', authenticateToken, saveResponse);
router.post('/attempts/:attemptId/responses/:order/reveal', authenticateToken, revealAnswer);
router.patch('/attempts/:attemptId/settings', authenticateToken, updateAttemptSettings);
router.post('/attempts/:attemptId/submit', authenticateToken, submitAttempt);
router.get('/attempts/:attemptId/result', authenticateToken, getAttemptResult);
router.patch('/attempts/:attemptId/responses/:order/mistake', authenticateToken, setMistakeTag);

// Flagged questions (a student's personal bookmarks) and question reports
router.get('/flags', authenticateToken, listFlags);
router.put('/flags/:questionId', authenticateToken, flagQuestion);
router.delete('/flags/:questionId', authenticateToken, unflagQuestion);
router.post('/questions/:questionId/report', authenticateToken, submitReport);
router.get('/reports/mine', authenticateToken, myReports);

// MCQ purchase requests: created by a confirmed Razorpay payment (/api/payments), verified here by the
// admin. (Students used to submit these directly with a UPI screenshot; that endpoint is gone.)
router.get('/purchase-requests', authenticateToken, getStudentMcqPurchaseRequests);
router.get('/purchase-requests/:id/screenshot', authenticateToken, getMcqPurchaseRequestScreenshot);
router.post('/purchase-requests/:id/notify-telegram', authenticateToken, trackMcqTelegramNotification);
router.get('/admin/purchase-requests', authenticateToken, getAdminMcqPurchaseRequests);
router.post('/admin/purchase-requests/:id/approve', authenticateToken, approveMcqPurchaseRequest);
router.post('/admin/purchase-requests/:id/reject', authenticateToken, rejectMcqPurchaseRequest);
router.put('/admin/purchase-requests/:id/highlight', authenticateToken, highlightMcqPurchaseRequest);

// Subject bundle pricing (Admin)
router.get('/admin/subject-pricing', authenticateToken, getSubjectPricingAdmin);
router.put('/admin/subject-pricing/:subject', authenticateToken, upsertSubjectPricing);

export default router;
