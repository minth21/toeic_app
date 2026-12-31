import { Router } from 'express';
import multer from 'multer';
import { uploadExamImage, uploadAudio, mergeAudio } from '../controllers/upload.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { roleMiddleware } from '../middlewares/role.middleware';
import { Role } from '@prisma/client';

const router = Router();

// Configure multer for memory storage (Cloudinary upload from buffer)
const storage = multer.memoryStorage();
const upload = multer({
    storage: storage,
    limits: {
        fileSize: 50 * 1024 * 1024, // 50MB limit
    },
    fileFilter: (_req, file, cb) => {
        if (file.mimetype.startsWith('image/') || file.mimetype.startsWith('audio/')) {
            cb(null, true);
        } else {
            cb(new Error('Only images and audio are allowed'));
        }
    }
});
const aiStaffOnly = roleMiddleware([Role.ADMIN, Role.SPECIALIST]);

// Route: POST /api/upload/image
// Protected by auth middleware
router.post('/image', authMiddleware, aiStaffOnly, upload.single('image'), uploadExamImage);

// Route: POST /api/upload/audio
// Protected by auth middleware
router.post('/audio', authMiddleware, aiStaffOnly, upload.single('audio'), uploadAudio);

// Route: POST /api/upload/audio/merge
// Protected by auth middleware, supports up to 2 files
router.post('/audio/merge', authMiddleware, aiStaffOnly, upload.array('audios', 2), mergeAudio);

export default router;
