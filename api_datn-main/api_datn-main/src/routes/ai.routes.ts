import { Router } from 'express';
import {
    generatePart6Explanations,
    generateExplanation,
    generateBatchExplanations,
    scanPart7,
    scanPart6,
    generatePart7Explanations,
    magicScanPart7,
    magicScanPart6,
    translateWord,
    enrichPart5Question,
    enrichPart5Batch,
    getAiTimeline,
    assessStudentRoadmap,
    submitForApproval,
    approveRoadmap,
    rejectRoadmap,
    updateRoadmap,
    exportRoadmapPdf,
    getAllRoadmaps,
    getAiAssessmentById,
    generatePart4Explanations
} from '../controllers/ai.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { roleMiddleware } from '../middlewares/role.middleware';
import { Role } from '@prisma/client';
import multer from 'multer';

const upload = multer();
const router = Router();
const aiStaffOnly = roleMiddleware([Role.ADMIN, Role.SPECIALIST]);
const roadmapStaff = roleMiddleware([Role.ADMIN, Role.SPECIALIST, Role.TEACHER]);
const adminOnly = roleMiddleware([Role.ADMIN]);

router.post('/generate-part6', authMiddleware, aiStaffOnly, generatePart6Explanations);
router.post('/generate-explanation', authMiddleware, aiStaffOnly, generateExplanation);
router.post('/generate-batch-explanations', authMiddleware, aiStaffOnly, generateBatchExplanations);
router.post('/generate-part4', authMiddleware, aiStaffOnly, generatePart4Explanations);

// Part 5 specific AI Auto-Parser routes
router.post('/enrich-part5', authMiddleware, aiStaffOnly, enrichPart5Question);
router.post('/enrich-part5-batch', authMiddleware, aiStaffOnly, enrichPart5Batch);

// Multimodal Scan routes
router.post('/scan-part7', authMiddleware, aiStaffOnly, upload.single('image'), scanPart7);
router.post('/magic-scan-part7', authMiddleware, aiStaffOnly, upload.fields([{ name: 'passageImages', maxCount: 10 }, { name: 'questionImages', maxCount: 10 }]), magicScanPart7);
router.post('/scan-part6', authMiddleware, aiStaffOnly, upload.single('image'), scanPart6);
router.post('/magic-scan-part6', authMiddleware, aiStaffOnly, upload.fields([{ name: 'passageImages', maxCount: 10 }, { name: 'questionImages', maxCount: 10 }]), magicScanPart6);
router.post('/generate-part7', authMiddleware, aiStaffOnly, upload.array('images'), generatePart7Explanations);
router.post('/translate-word', authMiddleware, translateWord);

// AI Timeline & Coaching Journey
router.get('/timeline/:userId', authMiddleware, getAiTimeline);
router.post('/assess-roadmap/:userId', authMiddleware, roadmapStaff, assessStudentRoadmap);
router.patch('/update-roadmap/:id', authMiddleware, roadmapStaff, updateRoadmap);
router.post('/submit-roadmap/:id', authMiddleware, roadmapStaff, submitForApproval);
router.post('/approve-roadmap/:id', authMiddleware, adminOnly, approveRoadmap);
router.post('/reject-roadmap/:id', authMiddleware, adminOnly, rejectRoadmap);
router.get('/export-roadmap-pdf/:id', authMiddleware, exportRoadmapPdf);
router.get('/assessment/:id', authMiddleware, getAiAssessmentById);
router.get('/roadmaps/admin/all', authMiddleware, adminOnly, getAllRoadmaps);

export default router;
