import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma';
import { evaluateProgress } from '../services/ai.service';
import { calculateEstimatedScore } from '../services/user.service';
import { calculateRawToeicScore } from '../utils/score.util';
import { NotificationService } from '../services/notification.service';

const p = prisma as any;

interface SubmitPartRequest {
    partId: string;
    answers: {
        questionId: string;
        selectedOption: string;
        isFlagged?: boolean;
        timeSpent?: number;
    }[];
    timeTaken?: number; // Seconds
}

const canAccessStudentPractice = async (requester: Request['user'], studentId: string): Promise<boolean> => {
    if (!requester) return false;
    if (requester.id === studentId) return true;
    if (requester.role === 'ADMIN' || requester.role === 'SPECIALIST') return true;
    if (requester.role !== 'TEACHER') return false;

    const student = await p.user.findFirst({
        where: { id: studentId, role: 'STUDENT' },
        select: { studentClassId: true },
    });
    if (!student?.studentClassId) return false;

    const managedClass = await p.class.findFirst({
        where: { id: student.studentClassId, teacherId: requester.id },
        select: { id: true },
    });
    return Boolean(managedClass);
};

/**
 * Submit answers for a part
 * POST /api/practice/submit
 */
export const submitPart = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const userId = req.user?.id;
        let { partId, answers, timeTaken }: SubmitPartRequest = req.body;
        if (partId) partId = partId.trim().replace(/[^a-f0-9-]/gi, '');

        if (!userId) {
            res.status(401).json({ success: false, message: 'Unauthorized' });
            return;
        }

        if (!partId || !answers) {
            res.status(400).json({ success: false, message: 'Missing required fields' });
            return;
        }

        // 1. Fetch Part & Question Correct Answers AND Topic Tags
        const [part, questionsSource] = await Promise.all([
            p.part.findUnique({
                where: { id: partId },
                select: { partNumber: true, partName: true, testId: true }
            }),
            (prisma.question as any).findMany({
                where: {
                    partId,
                    // [FIX] Include PENDING questions too — Part 1/2/3/4 questions may not be ACTIVE
                    // Only exclude explicitly LOCKED questions
                    status: { not: 'LOCKED' }
                },
                select: {
                    id: true,
                    questionNumber: true,
                    correctAnswer: true,
                    topic_tag: true,
                    questionText: true,
                    explanation: true,
                    optionA: true,
                    optionB: true,
                    optionC: true,
                    optionD: true
                }
            })
        ]);

        if (!part) {
            res.status(404).json({ success: false, message: 'Part not found' });
            return;
        }

        const questions = questionsSource as unknown as {
            id: string,
            questionNumber: number,
            correctAnswer: string,
            topic_tag?: string,
            questionText?: string,
            explanation?: string,
            optionA?: string,
            optionB?: string,
            optionC?: string,
            optionD?: string
        }[];

        if (questions.length === 0) {
            res.status(404).json({ success: false, message: 'Part definition not found or empty' });
            return;
        }

        // 2. Calculate Score & Collect Details on Mistakes
        let correctCount = 0;
        const totalQuestions = questions.length;
        const answerMap = new Map(answers.map(a => [a.questionId, a.selectedOption]));
        const flaggedMap = new Map(answers.map(a => [a.questionId, a.isFlagged || false]));
        const timeMap = new Map(answers.map(a => [a.questionId, a.timeSpent || 0]));
        const errorDetails: any[] = [];
        const correctQuestionNumbers: number[] = [];
        const incorrectQuestionNumbers: number[] = [];

        questions.forEach(q => {
            const selected = (answerMap.get(q.id) || '').toString().trim().toUpperCase();
            const correct = (q.correctAnswer || '').toString().trim().toUpperCase();

            if (selected === correct && selected.length > 0) {
                correctCount++;
                correctQuestionNumbers.push(q.questionNumber);
            } else {
                incorrectQuestionNumbers.push(q.questionNumber);
                // Wrong answer, collect tag and details for AI
                // [FIX] Part 1 has no questionText — use placeholder so AI prompt is not broken
                errorDetails.push({
                    questionText: q.questionText || '(Câu hỏi nghe - không có văn bản)',
                    selectedOption: selected || 'Không chọn',
                    correctAnswer: q.correctAnswer,
                    explanation: q.explanation,
                    options: {
                        A: q.optionA || 'A',
                        B: q.optionB || 'B',
                        C: q.optionC || 'C',
                        D: q.optionD || 'D'
                    }
                });
            }
        });

        // 3. Fetch History
        const history = await p.userPartProgress.findMany({
            where: { userId, partId },
            orderBy: { createdAt: 'desc' }
        });

        const attemptNumber = history.length + 1;
        const percentage = parseFloat(((correctCount / totalQuestions) * 100).toFixed(1));

        // 4. Call AI for Evaluation


        const skillType = part.partNumber <= 4 ? 'LISTENING' : 'READING';
        const toeicScore = calculateRawToeicScore(correctCount, skillType);
        // Recalculate percentage to match TOEIC score (User request for consistency)
        // 210/495 approx 42.4% -> 42%
        // const scoreBasedPercentage = parseFloat(((toeicScore / 495) * 100).toFixed(0));

        // 4. Save to DB (Legacy and New structure) + Update Analytics
        const savedProgress = await (prisma as any).$transaction(async (tx: any) => {
            // Get current user stats for comparison
            const currentUser = await tx.user.findUnique({
                where: { id: userId },
                select: {
                    highestScore: true,
                    studentClassId: true,
                    totalAttempts: true,
                    averageScore: true,
                    currentStreak: true,
                    lastActiveAt: true
                }
            });


            // A. Save to Legacy Board (UserPartProgress)
            const progress = await tx.userPartProgress.create({
                data: {
                    userId,
                    partId,
                    attemptNumber,
                    score: correctCount,
                    totalQuestions,
                    percentage: percentage,
                    userAnswers: JSON.stringify(answers),
                    aiAssessment: null,
                    aiProgressScore: percentage,
                    toeicScore: toeicScore
                }
            });

            // B. Save to NEW Board (TestAttempt)
            const attempt = await tx.testAttempt.create({
                data: {
                    userId,
                    testId: part.testId,
                    partId,
                    startTime: new Date(Date.now() - (timeTaken || 0) * 1000), // Approximate start time
                    endTime: new Date(),
                    durationSeconds: timeTaken || 0,
                    correctCount,
                    totalQuestions,
                    totalScore: toeicScore,
                    listeningScore: skillType === 'LISTENING' ? toeicScore : 0,
                    readingScore: skillType === 'READING' ? toeicScore : 0,
                    correctQuestionNumbers,
                    incorrectQuestionNumbers
                }
            });

            // C. Save Details (AttemptDetail)
            const detailData = questions.map(q => {
                const selected = (answerMap.get(q.id) || '').toString().trim().toUpperCase();
                const correct = (q.correctAnswer || '').toString().trim().toUpperCase();
                return {
                    attemptId: attempt.id,
                    questionId: q.id,
                    userAnswer: answerMap.get(q.id) || null,
                    isCorrect: selected === correct && selected.length > 0,
                    isFlagged: flaggedMap.get(q.id) || false,
                    timeSpent: timeMap.get(q.id) || 0,
                };
            });

            await tx.attemptDetail.createMany({
                data: detailData
            });

            // D. Update User Aggregate Stats & STREAK Logic
            const newHighestScore = Math.max(currentUser?.highestScore || 0, toeicScore);
            const oldTotalAttempts = currentUser?.totalAttempts || 0;
            const oldAverage = currentUser?.averageScore || 0;
            const newAverage = Math.round((oldAverage * oldTotalAttempts + toeicScore) / (oldTotalAttempts + 1));

            // --- STREAK CALCULATION ---
            let newStreak = currentUser?.currentStreak || 0;
            const now = new Date();
            const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

            if (!currentUser?.lastActiveAt) {
                newStreak = 1;
            } else {
                const lastActive = new Date(currentUser.lastActiveAt);
                const lastActiveStart = new Date(lastActive.getFullYear(), lastActive.getMonth(), lastActive.getDate()).getTime();

                const msPerDay = 24 * 60 * 60 * 1000;
                const diffDays = (todayStart - lastActiveStart) / msPerDay;

                if (diffDays === 1) {
                    // Yesterday was active -> Increment
                    newStreak += 1;
                } else if (diffDays > 1) {
                    // Gap found -> Reset to 1
                    newStreak = 1;
                } else if (diffDays === 0) {
                    // Already active today -> Keep current
                }
            }
            // --- END STREAK ---

            await tx.user.update({
                where: { id: userId },
                data: {
                    updatedAt: new Date(),
                    lastActiveAt: new Date(),
                    currentStreak: newStreak,
                    progress: Math.round(percentage),
                    totalAttempts: { increment: 1 },
                    highestScore: newHighestScore,
                    averageScore: newAverage
                }
            });


            // E. Update Class Activity
            if (currentUser?.studentClassId) {
                await tx.class.update({
                    where: { id: currentUser.studentClassId },
                    data: { lastActivityAt: new Date() }
                });
            }

            return { progress, attempt };
        });

        // 7. ASYNC NOTIFICATION (Do not block response)
        (async () => {
            try {
                const student = await p.user.findUnique({
                    where: { id: userId },
                    include: { studentClass: true }
                });

                if (student?.studentClass?.teacherId) {
                    await NotificationService.createNotification({
                        userId: student.studentClass.teacherId, // Gửi cho giáo viên
                        title: 'Học viên nộp bài mới',
                        content: `${student.name} vừa hoàn thành ${part.partName} với số câu đúng là ${correctCount}/${totalQuestions} (Quy đổi: ${toeicScore}/495).`,
                        type: 'TEST_SUBMITTED' as any,
                        relatedId: savedProgress.attempt.id
                    });
                }
            } catch (error) {
                console.error('Failed to send notification:', error);
            }
        })();

        // 8. RETURN TO CLIENT
        res.status(200).json({
            success: true,
            data: {
                id: savedProgress.progress.id,
                attemptId: savedProgress.attempt.id,
                score: correctCount,
                total: totalQuestions,
                percentage,
                userAnswers: answers,
                aiAssessment: null,
                aiProgressScore: percentage,
                attemptNumber
                // [REMOVE] toeicScore - Anti-Illusion policy: Only show raw score for Parts
            }
        });

        // 7. BACKGROUND JOBS (AI Assessment)
        (async () => {
            let finalAiResult: any = null;
            try {
                // Ensure we have correct counts
                const score = correctCount;
                const total = totalQuestions;

                // 1. Fetch User & Part Data for context
                const [user, partData] = await Promise.all([
                    p.user.findUnique({
                        where: { id: userId },
                        select: { name: true, targetScore: true }
                    }),
                    p.part.findUnique({
                        where: { id: partId },
                        select: { partNumber: true }
                    })
                ]).catch(() => [null, null]);

                // 2. Calculate Topic Matrix & Detailed Results for AI
                const topicMatrix: Record<string, { correct: number, total: number }> = {};
                const questionResults: any[] = [];

                questions.forEach(q => {
                    const tag = q.topic_tag || 'Tổng quát';
                    if (!topicMatrix[tag]) topicMatrix[tag] = { correct: 0, total: 0 };
                    topicMatrix[tag].total++;
                    const selected = (answerMap.get(q.id) || '').toString().trim().toUpperCase();
                    const correct = (q.correctAnswer || '').toString().trim().toUpperCase();
                    const isCorrect = selected === correct && selected.length > 0;

                    if (isCorrect) {
                        topicMatrix[tag].correct++;
                    } else {
                        // Only send wrong questions to AI for efficiency/specific feedback
                        questionResults.push({
                            id: q.id,
                            questionNumber: q.questionNumber,
                            isCorrect: false,
                            userAnswer: selected || 'N/A',
                            correctAnswer: correct
                        });
                    }
                });

                finalAiResult = await evaluateProgress(
                    score,
                    total,
                    timeTaken || 0,
                    user?.name || 'Học viên',
                    JSON.stringify(topicMatrix),
                    `Part ${partData?.partNumber || 5}`,
                    user?.targetScore || undefined,
                    false,
                    JSON.stringify(questionResults)
                );

                const aiResultJson = JSON.stringify(finalAiResult);

                // 1. Update TestAttempt (Main Record)
                await prisma.testAttempt.update({
                    where: { id: savedProgress.attempt.id },
                    data: { aiAnalysis: aiResultJson }
                }).catch((err: any) => console.error("[AI] Failed to update TestAttempt:", err));

                // 2. CREATE AI ASSESSMENT TIMELINE RECORD (For Web Dashboard/Teacher)
                // Consolidated logic to ensure one high-quality record per attempt
                await (prisma as any).aiAssessment.create({
                    data: {
                        userId: userId,
                        testAttemptId: savedProgress.attempt.id,
                        type: 'COACHING', // PERFORMANCE, COACHING, EXPLANATION
                        title: `Tư vấn chiến thuật ${partData?.partNumber ? `Part ${partData.partNumber}` : 'Bài tập'}`,
                        summary: finalAiResult.detailedAssessment || finalAiResult.shortFeedback || "AI đã đánh giá xong bài làm của bạn.",
                        content: finalAiResult, // Save full JSON for metrics
                        score: toeicScore,  // Store the actual score reached at this milestone (Corrected variable)
                        trend: 'STABLE', // Could be calculated comparing history
                        isPublished: true, // Mặc định CÔNG BỐ để HV thấy ngay Tư vấn chiến thuật (Legacy support)
                        status: 'PUBLISHED', // [FIX] Cập nhật status để API timeline của STUDENT có thể lấy được
                        createdAt: new Date()
                    }
                }).catch((err: any) => console.error("[AI] Failed to create AiAssessment record:", err));

                // 3. Update UserPartProgress (Legacy support)
                await prisma.userPartProgress.update({
                    where: { id: savedProgress.progress.id },
                    data: {
                        aiAssessment: aiResultJson,
                        aiProgressScore: percentage
                    }
                }).catch((err: any) => console.error("[AI] Failed to update UserPartProgress:", err));

                // 4. Update individual question AI Feedbacks in AttemptDetail
                if (finalAiResult.questionFeedbacks && Array.isArray(finalAiResult.questionFeedbacks)) {
                    for (const fb of finalAiResult.questionFeedbacks) {
                        if (fb.questionId && fb.comment) {
                            await prisma.attemptDetail.updateMany({
                                where: { attemptId: savedProgress.attempt.id, questionId: fb.questionId },
                                data: { aiFeedback: fb.comment }
                            }).catch((err: any) => console.error("[AI] Failed to update attempt detail feedback:", err));
                        }
                    }
                }

                // Secondary tasks - wrap in try/catch so they don't break the main flow
                try {
                    await prisma.user.update({
                        where: { id: userId },
                        data: { progress: Math.round(finalAiResult.progressScore || percentage) }
                    });

                    await calculateEstimatedScore(userId);

                    // console.log("[AI] Consolidated assessment created above.");

                    // Smart Notification
                    if (user) {
                        const userData = await p.user.findUnique({ where: { id: userId }, select: { allowAiPushNotification: true } });
                        if (userData?.allowAiPushNotification) {
                            await NotificationService.createNotification({
                                userId,
                                title: 'Phân tích: Lời khuyên từ AI Coach',
                                content: `Kết quả ${score}/${total} cực kỳ ấn tượng! Hãy xem phân tích chi tiết nhé.`,
                                type: 'FEEDBACK_RESOLVED' as any,
                                relatedId: savedProgress.attempt.id
                            });
                        }
                    }
                } catch (secondaryErr) {
                    console.error("[AI Background] Secondary tasks failed:", secondaryErr);
                }

            } catch (err) {
                console.error("[AI Background] FATAL ERROR:", err);
                // FINAL FALLBACK: If everything failed, try to save at least SOMETHING
                try {
                    const fallback = {
                        progressScore: Math.round((correctCount / totalQuestions) * 100),
                        shortFeedback: "Hệ thống ghi nhận kết quả thành công.",
                        skills: { grammar: 5, vocabulary: 5, inference: 5, mainIdea: 5 },
                        strengths: ["Hoàn thành bài tập"],
                        weaknesses: ["Cần kiểm tra kỹ kết quả"],
                        vocabularyFlashcards: [],
                        detailedAssessment: "<p>Dữ liệu bài làm đã được lưu. AI đang gặp chút sự cố khi phân tích chi tiết, bạn hãy xem lại các câu sai trong tab 'Xem lại' nhé.</p>"
                    };
                    await prisma.testAttempt.update({
                        where: { id: savedProgress.attempt.id },
                        data: { aiAnalysis: JSON.stringify(fallback) }
                    });
                } catch (lastDitchErr) {
                    console.error("[AI Background] Last ditch effort failed:", lastDitchErr);
                }
            }
        })();

    } catch (error) {
        next(error);
    }
};

/**
 * Submit answers for a Full Test (200 questions)
 * POST /api/practice/submit-test
 */
export const submitFullTest = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const userId = req.user?.id;
        const { testId, answers, timeTaken } = req.body;

        if (!userId) {
            res.status(401).json({ success: false, message: 'Unauthorized' });
            return;
        }

        if (!testId || !answers) {
            res.status(400).json({ success: false, message: 'Missing required fields' });
            return;
        }

        // 1. Fetch Test and all its questions
        const test = await prisma.test.findUnique({
            where: { id: testId },
            include: {
                parts: {
                    include: {
                        questions: {
                            select: { id: true, questionNumber: true, correctAnswer: true, topic_tag: true }
                        }
                    }
                }
            }
        });

        if (!test) {
            res.status(404).json({ success: false, message: 'Test not found' });
            return;
        }

        // 2. Map all questions for scoring
        const allQuestions: any[] = [];
        test.parts.forEach((p: any) => {
            p.questions.forEach((q: any) => {
                allQuestions.push({ ...q, partNumber: p.partNumber, partId: p.id });
            });
        });

        const answerMap = new Map(answers.map((a: any) => [a.questionId, a.selectedOption]));
        const flaggedMap = new Map(answers.map((a: any) => [a.questionId, a.isFlagged || false]));
        const timeMap = new Map(answers.map((a: any) => [a.questionId, a.timeSpent || 0]));

        // 3. Calculate scores per Section
        let correctListening = 0;
        let totalListening = 0;
        let correctReading = 0;
        let totalReading = 0;

        const partCorrectCounts: Record<string, number> = {};
        const correctQuestionNumbers: number[] = [];
        const incorrectQuestionNumbers: number[] = [];

        allQuestions.forEach(q => {
            const selected = (answerMap.get(q.id) || '').toString().trim().toUpperCase();
            const correct = (q.correctAnswer || '').toString().trim().toUpperCase();
            const isCorrect = selected === correct && selected.length > 0;

            if (isCorrect) {
                correctQuestionNumbers.push(q.questionNumber);
            } else {
                incorrectQuestionNumbers.push(q.questionNumber);
            }

            if (q.partNumber <= 4) {
                totalListening++;
                if (isCorrect) correctListening++;
            } else {
                totalReading++;
                if (isCorrect) correctReading++;
            }

            // Track for individual parts (for updating UserPartProgress if needed)
            if (!partCorrectCounts[q.partId]) partCorrectCounts[q.partId] = 0;
            if (isCorrect) partCorrectCounts[q.partId]++;
        });

        // 4. Convert to TOEIC Scaled Score (5-495)
        const listeningScore = calculateRawToeicScore(correctListening, 'LISTENING');
        const readingScore = calculateRawToeicScore(correctReading, 'READING');
        const totalScore = listeningScore + readingScore;

        // 5. Transaction: Save Attempt + Update Analytics
        const result = await (prisma as any).$transaction(async (tx: any) => {
            // Get user data for streak
            const currentUser = await tx.user.findUnique({
                where: { id: userId },
                select: {
                    currentStreak: true,
                    lastActiveAt: true,
                    totalAttempts: true,
                    highestScore: true,
                    averageScore: true
                }
            });

            // --- STREAK CALCULATION ---
            let newStreak = currentUser?.currentStreak || 0;
            const now = new Date();
            const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

            if (!currentUser?.lastActiveAt) {
                newStreak = 1;
            } else {
                const lastActive = new Date(currentUser.lastActiveAt);
                const lastActiveStart = new Date(lastActive.getFullYear(), lastActive.getMonth(), lastActive.getDate()).getTime();

                const msPerDay = 24 * 60 * 60 * 1000;
                const diffDays = (todayStart - lastActiveStart) / msPerDay;

                if (diffDays === 1) {
                    newStreak += 1;
                } else if (diffDays > 1) {
                    newStreak = 1;
                }
            }
            // --- END STREAK ---

            // A. Create main TestAttempt
            const attempt = await tx.testAttempt.create({
                data: {
                    userId,
                    testId,
                    startTime: new Date(Date.now() - (timeTaken || 0) * 1000),
                    endTime: new Date(),
                    durationSeconds: timeTaken || 0,
                    correctCount: correctListening + correctReading,
                    totalQuestions: allQuestions.length,
                    totalScore,
                    listeningScore,
                    readingScore,
                    correctQuestionNumbers,
                    incorrectQuestionNumbers
                }
            });


            // B. Bulk Save AttemptDetail
            const detailData = allQuestions.map(q => {
                const uAns = (answerMap.get(q.id) || '').toString().trim().toUpperCase();
                const cAns = (q.correctAnswer || '').toString().trim().toUpperCase();
                return {
                    attemptId: attempt.id,
                    questionId: q.id,
                    userAnswer: answerMap.get(q.id) || null,
                    isCorrect: uAns === cAns && uAns.length > 0,
                    isFlagged: flaggedMap.get(q.id) || false,
                    timeSpent: timeMap.get(q.id) || 0
                };
            });

            await tx.attemptDetail.createMany({ data: detailData });

            // C. Update UserPartProgress for each Part (Legacy + Progress tracking)
            for (const part of test.parts) {
                const pCorrect = partCorrectCounts[part.id] || 0;
                const pTotal = part.questions.length;

                // Find latest attempt number
                const latest = await tx.userPartProgress.findFirst({
                    where: { userId, partId: part.id },
                    orderBy: { attemptNumber: 'desc' }
                });

                await tx.userPartProgress.create({
                    data: {
                        userId,
                        partId: part.id,
                        attemptNumber: (latest?.attemptNumber || 0) + 1,
                        score: pCorrect,
                        totalQuestions: pTotal,
                        percentage: parseFloat(((pCorrect / pTotal) * 100).toFixed(1)),
                        userAnswers: JSON.stringify(answers.filter((a: any) => part.questions.some((pq: any) => pq.id === a.questionId))),
                        toeicScore: calculateRawToeicScore(pCorrect, part.partNumber <= 4 ? 'LISTENING' : 'READING')
                    }
                });
            }

            return attempt;
        });

        // 6. Refresh Global Estimated Score (Cumulative Raw)
        await calculateEstimatedScore(userId);

        res.status(200).json({
            success: true,
            data: {
                attemptId: result.id,
                totalScore,
                listeningScore,
                readingScore,
                correctCount: result.correctCount,
                totalQuestions: result.totalQuestions
            }
        });

        // 7. ASYNC NOTIFICATION TO TEACHER
        (async () => {
            try {
                const student = await p.user.findUnique({
                    where: { id: userId },
                    include: { studentClass: true }
                });

                if (student?.studentClass?.teacherId) {
                    await NotificationService.createNotification({
                        userId: student.studentClass.teacherId,
                        title: 'Thông báo: Học viên nộp bài Full Test',
                        content: `Học viên ${student.name} vừa hoàn thành đề thi "${test.title}" với tổng điểm ${totalScore}/990. Kết quả: L ${listeningScore}, R ${readingScore}.`,
                        type: 'TEST_SUBMITTED' as any,
                        relatedId: result.id
                    });
                }
            } catch (error) {
                console.error('Failed to send teacher notification for full test:', error);
            }
        })();

        // 8. ASYNC AI Analysis (Top 5 Weakest Tags)
        (async () => {
            try {
                // 1. Fetch User data for context
                const user = await p.user.findUnique({
                    where: { id: userId },
                    select: { name: true, targetScore: true }
                });

                // 2. Calculate Global Topic Matrix & Results
                const topicMatrix: Record<string, { correct: number, total: number }> = {};
                const questionResults: any[] = [];

                allQuestions.forEach((q: any) => {
                    const tag = q.topic_tag || 'Tổng quát';
                    if (!topicMatrix[tag]) topicMatrix[tag] = { correct: 0, total: 0 };
                    topicMatrix[tag].total++;
                    const selected = answerMap.get(q.id);
                    const isCorrect = selected === q.correctAnswer;

                    if (isCorrect) {
                        topicMatrix[tag].correct++;
                    } else {
                        questionResults.push({
                            id: q.id,
                            questionNumber: q.questionNumber,
                            isCorrect: false,
                            userAnswer: selected || 'N/A',
                            correctAnswer: q.correctAnswer
                        });
                    }
                });

                // 3. Evaluate progress focusing on Top 5 Weakest Tags
                const finalAiResult = await evaluateProgress(
                    correctListening + correctReading,
                    allQuestions.length,
                    timeTaken || 0,
                    user?.name || 'Học viên',
                    JSON.stringify(topicMatrix),
                    test.title,
                    user?.targetScore || undefined,
                    true, // isFullTest = true
                    JSON.stringify(questionResults)
                );

                const aiResultJson = JSON.stringify(finalAiResult);

                // 4. Update Records
                await prisma.testAttempt.update({
                    where: { id: result.id },
                    data: { aiAnalysis: aiResultJson }
                });

                await (prisma as any).aiAssessment.create({
                    data: {
                        userId: userId,
                        testAttemptId: result.id,
                        type: 'COACHING',
                        title: `Phân tích chiến thuật: ${test.title}`,
                        summary: finalAiResult.shortFeedback || "AI đã hoàn thành phân tích đề thi.",
                        content: finalAiResult,
                        score: totalScore,
                        trend: 'STABLE',
                        isPublished: true, // Mặc định CÔNG BỐ để HV thấy ngay Tư vấn chiến thuật (Legacy support)
                        status: 'PUBLISHED', // [FIX] Cập nhật status để API timeline của STUDENT có thể lấy được
                        createdAt: new Date()
                    }
                });

                // Update individual question AI Feedbacks in AttemptDetail
                if (finalAiResult.questionFeedbacks && Array.isArray(finalAiResult.questionFeedbacks)) {
                    for (const fb of finalAiResult.questionFeedbacks) {
                        if (fb.questionId && fb.comment) {
                            await prisma.attemptDetail.updateMany({
                                where: { attemptId: result.id, questionId: fb.questionId },
                                data: { aiFeedback: fb.comment }
                            }).catch((err: any) => console.error("[FullTest AI] Failed to update attempt detail feedback:", err));
                        }
                    }
                }

                // Update User aggregate if needed
                if (user) {
                    // Update lastActiveAt and potentially other stats if not already updated in transaction
                    // (Actually we updated in transaction above, but let's ensure lastActiveAt is fresh)
                    await prisma.user.update({
                        where: { id: userId },
                        data: {
                            lastActiveAt: new Date(),
                        }
                    });
                }


            } catch (err) {
                console.error("[FullTest AI] Background error:", err);
            }
        })();

    } catch (error) {
        next(error);
    }
};

/**
 * Get history for a part (New Structure)
 * GET /api/practice/history/:userId/:partId
 */
export const getPartHistory = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        let { userId, partId } = req.params;
        if (partId) partId = partId.trim().replace(/[^a-f0-9-]/gi, '');

        if (!(await canAccessStudentPractice(req.user, userId))) {
            res.status(404).json({ success: false, message: 'Practice history not found' });
            return;
        }

        // Tìm partNumber để lấy lịch sử toàn cục
        const targetPart = await (prisma as any).part.findUnique({
            where: { id: partId },
            select: { partNumber: true }
        });

        const history = await prisma.testAttempt.findMany({
            where: {
                userId,
                part: {
                    partNumber: targetPart?.partNumber || 0
                }
            },
            orderBy: { createdAt: 'desc' },
            select: {
                id: true,
                startTime: true,
                durationSeconds: true,
                totalScore: true,
                correctCount: true,
                totalQuestions: true,
                aiAnalysis: true,
                createdAt: true
            }
        });

        // Map correctCount to score for legacy frontend compatibility
        const mappedHistory = history.map(item => ({
            ...item,
            score: item.correctCount
        }));

        res.status(200).json({
            success: true,
            data: mappedHistory
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get specific attempt detail with Question Data
 * GET /api/practice/attempt/:id
 */
export const getAttemptDetail = async (
    req: Request,
    res: Response,
    next: NextFunction
): Promise<void> => {
    try {
        const { id } = req.params; // TestAttempt ID

        const attemptOwner = await prisma.testAttempt.findUnique({
            where: { id },
            select: { userId: true },
        });

        if (!attemptOwner || !(await canAccessStudentPractice(req.user, attemptOwner.userId))) {
            res.status(404).json({ success: false, message: 'Attempt not found' });
            return;
        }

        const attempt = await prisma.testAttempt.findUnique({
            where: { id },
            include: {
                user: {
                    select: {
                        id: true,
                        name: true,
                        avatarUrl: true
                    }
                },
                part: {
                    include: {
                        test: {
                            select: {
                                id: true,
                                title: true
                            }
                        }
                    }
                },
                details: {
                    include: {
                        question: {
                            select: {
                                id: true,
                                questionNumber: true,
                                questionText: true,
                                optionA: true,
                                optionB: true,
                                optionC: true,
                                optionD: true,
                                correctAnswer: true,
                                explanation: true,
                                evidence: true,
                                analysis: true,
                                questionTranslation: true,
                                optionTranslations: true,
                                imageUrl: true,
                                audioUrl: true,
                                keyVocabulary: true
                            }
                        }
                    },
                    orderBy: {
                        question: { questionNumber: 'asc' }
                    }
                }
            }
        });

        if (!attempt) {
            res.status(404).json({ success: false, message: 'Attempt not found' });
            return;
        }

        res.status(200).json({
            success: true,
            data: attempt
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Lấy lịch sử làm bài của người dùng
 */
export const getUserHistory = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const { userId } = req.params;

        if (!(await canAccessStudentPractice(req.user, userId))) {
            res.status(404).json({ success: false, message: 'Practice history not found' });
            return;
        }

        const attempts = await prisma.testAttempt.findMany({
            where: { userId },
            include: {
                part: {
                    select: {
                        id: true,
                        partName: true,
                        partNumber: true,
                        totalQuestions: true,
                    }
                },
                test: {
                    select: {
                        id: true,
                        title: true,
                    }
                }
            },
            orderBy: {
                createdAt: 'desc'
            }
        });

        const mappedAttempts = attempts.map(item => ({
            ...item,
            score: (item as any).correctCount
        }));

        res.status(200).json({
            success: true,
            data: mappedAttempts
        });
    } catch (error) {
        next(error);
    }
};
