import prisma from '../config/prisma.js';
import { getIO } from '../sockets/proctorSocket.js';
import { redisClient, isRedisConnected } from '../config/redis.js';
import { v4 as uuidv4 } from 'uuid';
import { jobQueue } from '../services/backgroundJobs.js';

export const createExam = async (req, res) => {
  try {
    const { questions, proctoring, randomizeQuestions, questionsToServe, targetBatch, targetSection, departmentId, subjectId, ...examData } = req.body;

    if (!departmentId) {
      return res.status(400).json({ success: false, message: 'Department is required' });
    }

    if (req.user.role !== 'superadmin' && req.user.departmentId && req.user.departmentId !== departmentId) {
      return res.status(403).json({ success: false, message: 'You can only create exams for your own department' });
    }

    const isRand = req.body.randomizeQuestions === true || req.body.randomizeQuestions === 'true';
    const serveNum = req.body.questionsToServe ? parseInt(req.body.questionsToServe, 10) : null;

    const formattedQuestions = questions?.map(q => ({
      type: q.type,
      title: q.title,
      description: q.description || '',
      points: q.points || 10,
      constraints: q.constraints || '',
      timeLimitSeconds: q.timeLimitSeconds || 5,
      options: q.options && q.options.length > 0 ? { create: q.options.map(o => ({ text: o.text, isCorrect: o.isCorrect })) } : undefined,
      testCases: q.testCases && q.testCases.length > 0 ? { create: q.testCases.map(tc => ({ input: tc.input, expectedOutput: tc.expectedOutput, isHidden: tc.isHidden })) } : undefined,
      matchingPairs: q.matchingPairs && q.matchingPairs.length > 0 ? { create: q.matchingPairs.map(mp => ({ leftItem: mp.leftItem, rightItem: mp.rightItem })) } : undefined
    }));

    const examId = uuidv4();
    const examCode = `EXAM-TCH-${Math.floor(1000 + Math.random() * 9000)}-${Date.now().toString().slice(-4)}`;

    // 🚀 OPTIMIZATION: Fire and forget the heavy transaction in the background
    jobQueue.emit('createExam', {
      examId, reqUser: req.user, examData, targetBatch, targetSection,
      departmentId, subjectId, isRand, serveNum, proctoring,
      formattedQuestions, examCode
    });

    res.status(202).json({ success: true, data: { _id: examId }, message: "Exam creation started in background" });
  } catch (err) {
    console.error("Create Exam Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const isSectionAllowed = (targetSection, studentSection) => {
  if (!targetSection) return true; // No section restriction: available to all sections
  const cleanTarget = String(targetSection).trim().toUpperCase();
  if (['', 'ALL', 'ALL SECTIONS', 'NULL', 'UNDEFINED'].includes(cleanTarget)) return true;

  if (!studentSection) return false; // Section-specific exam requires student to have matching section
  const cleanStudent = String(studentSection).trim().toUpperCase().replace(/^SECTION\s+/i, '');

  const allowedSections = cleanTarget
    .split(',')
    .map(s => s.trim().toUpperCase().replace(/^SECTION\s+/i, ''))
    .filter(Boolean);

  return allowedSections.includes(cleanStudent);
};

export const isCourseAllowed = (examCourse, studentCourse) => {
  if (!examCourse) return true; // No course restriction
  const cleanExamCourse = String(examCourse).trim().toLowerCase();
  if (['', 'all', 'all courses', 'null', 'undefined'].includes(cleanExamCourse)) return true;

  if (!studentCourse) return false;
  const cleanStudentCourse = String(studentCourse).trim().toLowerCase();

  if (cleanExamCourse === cleanStudentCourse) return true;

  // Handle common variations e.g. "b.tech" vs "b.tech cse"
  if (cleanStudentCourse.startsWith('b.tech') && cleanExamCourse.startsWith('b.tech')) return true;
  if (cleanStudentCourse.replace(/[^a-z0-9]/g, '') === cleanExamCourse.replace(/[^a-z0-9]/g, '')) return true;

  return false;
};

export const getExams = async (req, res) => {
  try {
    const cacheKey = `exams:user:${req.user.id}:role:${req.user.role}`;
    if (isRedisConnected) {
      const cached = await redisClient.get(cacheKey);
      if (cached) return res.json({ success: true, data: JSON.parse(cached), serverTime: new Date().toISOString() });
    }

    let filter = {};
    let student = null;
    let batch = null;

    if (['teacher', 'faculty', 'admin', 'superadmin'].includes(req.user.role)) {
      filter = { creatorId: req.user.id };
    } else {
      student = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { studentId: true, course: true, section: true, departmentId: true }
      });
      batch = student?.studentId && student.studentId.length >= 2 ? '20' + student.studentId.substring(0, 2) : null;

      filter = {
        status: { in: ['published', 'active', 'ended'] }
      };

      if (student?.departmentId) {
        filter.OR = [
          { departmentId: student.departmentId },
          { departmentId: null }
        ];
      }
    }

    const isStudent = req.user.role === 'student';
    const exams = await prisma.exam.findMany({
      where: filter,
      include: {
        creator: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
        questions: isStudent
          ? { select: { id: true, points: true, type: true } }
          : { include: { options: true, testCases: true, matchingPairs: true } },
        settings: true,
        schedule: true
      },
      orderBy: { createdAt: 'desc' }
    });

    let studentFilteredExams = exams;
    if (isStudent && student) {
      studentFilteredExams = exams.filter(exam => {
        // 1. Batch filter
        if (exam.targetBatch && exam.targetBatch.trim() !== '' && exam.targetBatch.toLowerCase() !== 'all') {
          if (!batch || exam.targetBatch.trim() !== batch) return false;
        }

        // 2. Course filter
        if (!isCourseAllowed(exam.course, student.course)) {
          return false;
        }

        // 3. Section filter: strict course-wise section check!
        if (!isSectionAllowed(exam.targetSection, student.section)) {
          return false;
        }

        return true;
      });
    }

    const formattedExams = studentFilteredExams.map(exam => {
      try {
        const proctoring = {
          maxViolations: exam.settings?.autoTerminateViolations || 3,
          restrictionMinutes: exam.settings?.sessionTimeoutMinutes === 120 ? 0 : (exam.settings?.sessionTimeoutMinutes || 0),
          requireFullscreen: exam.settings?.fullscreenRequired || false,
          enableWebcam: exam.settings?.aiFaceDetection || false,
          disableCopyPaste: exam.settings?.clipboardDetection !== false,
          enableTypeDistribution: exam.settings?.enableTypeDistribution || false,
          typeDistribution: exam.settings?.typeDistribution || null,
        };
        const examCopy = {
          ...exam,
          _id: exam.id,
          faculty: exam.creator ? { ...exam.creator, _id: exam.creator.id } : { name: 'Academic Core', _id: 'system' },
          proctoring,
          randomizeQuestions: exam.settings?.randomizeQuestions || false,
          questionsToServe: exam.settings?.questionPoolSize || null,
          startTime: exam.schedule?.startDate,
          endTime: exam.schedule?.endDate,
          durationMinutes: exam.schedule?.durationMinutes
        };

        if (req.user.role === 'student') {
          const marksOverride = examCopy.randomizeQuestions && examCopy.proctoring?.marksPerNode ? parseInt(examCopy.proctoring.marksPerNode, 10) : null;
          examCopy.questions = (examCopy.questions || []).map(q => {
            const qCopy = { ...q, _id: q.id };
            if (marksOverride) qCopy.points = marksOverride;
            if (qCopy.testCases) qCopy.testCases = qCopy.testCases.filter(tc => !tc.isHidden);
            if (qCopy.options) qCopy.options = qCopy.options.map(opt => ({ ...opt, isCorrect: undefined }));
            return qCopy;
          });
        }
        return examCopy;
      } catch (mappingError) { return exam; }
    });

    if (isRedisConnected) {
      await redisClient.setEx(cacheKey, 300, JSON.stringify(formattedExams));
    }

    res.json({ success: true, data: formattedExams, serverTime: new Date().toISOString() });
  } catch (err) {
    console.error("Get Exams Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getExam = async (req, res) => {
  try {
    const cacheKey = `exam:${req.params.id}:user:${req.user.id}:role:${req.user.role}`;
    if (isRedisConnected) {
      const cached = await redisClient.get(cacheKey);
      if (cached) return res.json({ success: true, data: JSON.parse(cached), serverTime: new Date().toISOString() });
    }

    const isStudent = req.user.role === 'student';
    const exam = await prisma.exam.findUnique({
      where: { id: req.params.id },
      include: {
        creator: { select: { id: true, name: true, email: true } },
        department: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } },
        questions: isStudent
          ? {
            select: {
              id: true,
              type: true,
              title: true,
              description: true,
              points: true,
              difficulty: true,
              topic: true,
              constraints: true,
              timeLimitSeconds: true,
              inputFormat: true,
              outputFormat: true,
              sampleInput: true,
              sampleOutput: true,
              explanation: true,
              stubJava: true,
              stubPython: true,
              stubC: true,
              stubCpp: true,
              options: { select: { id: true, text: true } },
              testCases: {
                where: { isHidden: false },
                select: { id: true, input: true, expectedOutput: true, isHidden: true, points: true }
              },
              matchingPairs: { select: { id: true, leftItem: true, rightItem: true } }
            }
          }
          : { include: { options: true, testCases: true, matchingPairs: true } },
        settings: true,
        schedule: true
      }
    });

    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });

    if (isStudent) {
      const studentData = await prisma.user.findUnique({
        where: { id: req.user.id },
        select: { studentId: true, course: true, section: true }
      });

      if (!isCourseAllowed(exam.course, studentData?.course)) {
        return res.status(403).json({ success: false, message: `Access Denied: This exam is only scheduled for ${exam.course || 'another course'}.` });
      }

      if (!isSectionAllowed(exam.targetSection, studentData?.section)) {
        return res.status(403).json({ success: false, message: `Access Denied: This exam is only scheduled for Section ${exam.targetSection}. Your registered section is ${studentData?.section || 'unassigned'}.` });
      }
    }

    const proctoring = {
      maxViolations: exam.settings?.autoTerminateViolations || 3,
      restrictionMinutes: exam.settings?.sessionTimeoutMinutes === 120 ? 0 : (exam.settings?.sessionTimeoutMinutes || 0),
      requireFullscreen: exam.settings?.fullscreenRequired || false,
      enableWebcam: exam.settings?.aiFaceDetection || false,
      disableCopyPaste: exam.settings?.clipboardDetection !== false,
      enableTypeDistribution: exam.settings?.enableTypeDistribution || false,
      typeDistribution: exam.settings?.typeDistribution || null,
    };

    const examCopy = {
      ...exam,
      _id: exam.id,
      faculty: exam.creator ? { ...exam.creator, _id: exam.creator.id } : { name: 'Academic Core', _id: 'system' },
      proctoring,
      randomizeQuestions: exam.settings?.randomizeQuestions || false,
      questionsToServe: exam.settings?.questionPoolSize || null,
      startTime: exam.schedule?.startDate,
      endTime: exam.schedule?.endDate,
      durationMinutes: exam.schedule?.durationMinutes
    };

    if (req.user.role === 'student') {
      const rescheduleTicket = await prisma.missedExamTicket.findFirst({
        where: { examId: exam.id, studentId: req.user.id, isRescheduled: true, status: 'approved' },
        select: { rescheduledStartTime: true, rescheduledEndTime: true },
        orderBy: { createdAt: 'desc' }
      });
      if (rescheduleTicket && rescheduleTicket.rescheduledStartTime && rescheduleTicket.rescheduledEndTime) {
        examCopy.startTime = rescheduleTicket.rescheduledStartTime;
        examCopy.endTime = rescheduleTicket.rescheduledEndTime;
        examCopy.durationMinutes = Math.round((new Date(rescheduleTicket.rescheduledEndTime) - new Date(rescheduleTicket.rescheduledStartTime)) / 60000);
      }

      const marksOverride = examCopy.randomizeQuestions && examCopy.proctoring?.marksPerNode ? parseInt(examCopy.proctoring.marksPerNode, 10) : null;
      examCopy.questions = (examCopy.questions || []).map(q => {
        const qCopy = { ...q, _id: q.id };
        if (marksOverride) qCopy.points = marksOverride;
        if (qCopy.testCases) qCopy.testCases = qCopy.testCases.filter(tc => !tc.isHidden);
        if (qCopy.options) qCopy.options = qCopy.options.map(opt => ({ ...opt, isCorrect: undefined }));
        return qCopy;
      });
    }

    if (isRedisConnected) {
      await redisClient.setEx(cacheKey, 300, JSON.stringify(examCopy));
    }

    res.json({ success: true, data: examCopy, serverTime: new Date().toISOString() });
  } catch (err) {
    console.error("Get Exam Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateExam = async (req, res) => {
  try {
    const examId = req.params.id;
    const { questions, proctoring, randomizeQuestions, questionsToServe, targetBatch, targetSection, departmentId, subjectId, ...examData } = req.body;

    if (!departmentId) {
      return res.status(400).json({ success: false, message: 'Department is required' });
    }

    if (req.user.role !== 'superadmin' && req.user.departmentId && req.user.departmentId !== departmentId) {
      return res.status(403).json({ success: false, message: 'You can only update exams for your own department' });
    }

    const isRand = req.body.randomizeQuestions === true || req.body.randomizeQuestions === 'true';
    const serveNum = req.body.questionsToServe ? parseInt(req.body.questionsToServe, 10) : null;

    const existingExam = await prisma.exam.findUnique({ where: { id: examId } });
    if (!existingExam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if (existingExam.creatorId !== req.user.id) return res.status(403).json({ success: false, message: 'Not authorized' });

    const formattedQuestions = questions?.map(q => ({
      type: q.type, title: q.title, description: q.description || '', points: q.points || 10, constraints: q.constraints || '', timeLimitSeconds: q.timeLimitSeconds || 5,
      options: q.options && q.options.length > 0 ? { create: q.options.map(o => ({ text: o.text, isCorrect: o.isCorrect })) } : undefined,
      testCases: q.testCases && q.testCases.length > 0 ? { create: q.testCases.map(tc => ({ input: tc.input, expectedOutput: tc.expectedOutput, isHidden: tc.isHidden })) } : undefined,
      matchingPairs: q.matchingPairs && q.matchingPairs.length > 0 ? { create: q.matchingPairs.map(mp => ({ leftItem: mp.leftItem, rightItem: mp.rightItem })) } : undefined
    }));

    const [updatedExam] = await prisma.$transaction([
      prisma.question.deleteMany({ where: { examId: examId } }),
      prisma.exam.update({
        where: { id: examId },
        data: {
          title: examData.title, description: examData.description, course: examData.course,
          targetBatch: targetBatch || null, targetSection: targetSection || null,
          departmentId: departmentId, subjectId: subjectId || null,
          status: examData.status || 'draft',
          schedule: {
            upsert: {
              create: {
                startDate: examData.startTime ? new Date(examData.startTime) : new Date(),
                endDate: examData.endTime ? new Date(examData.endTime) : new Date(Date.now() + (examData.durationMinutes || 60) * 60000),
                durationMinutes: examData.durationMinutes || 60,
              },
              update: {
                startDate: examData.startTime ? new Date(examData.startTime) : new Date(),
                endDate: examData.endTime ? new Date(examData.endTime) : new Date(Date.now() + (examData.durationMinutes || 60) * 60000),
                durationMinutes: examData.durationMinutes || 60,
              }
            }
          },
          settings: {
            upsert: {
              create: {
                randomizeQuestions: isRand,
                questionPoolSize: serveNum,
                browserLock: proctoring?.requireFullscreen || false,
                fullscreenRequired: proctoring?.requireFullscreen || false,
                aiFaceDetection: proctoring?.enableWebcam || false,
                clipboardDetection: proctoring?.disableCopyPaste !== false,
                autoTerminateViolations: proctoring?.maxViolations ? parseInt(proctoring.maxViolations, 10) : 5,
                sessionTimeoutMinutes: proctoring?.restrictionMinutes !== undefined ? parseInt(proctoring.restrictionMinutes, 10) : 30,
                enableTypeDistribution: proctoring?.enableTypeDistribution || false,
                typeDistribution: proctoring?.typeDistribution || null,
              },
              update: {
                randomizeQuestions: isRand,
                questionPoolSize: serveNum,
                browserLock: proctoring?.requireFullscreen || false,
                fullscreenRequired: proctoring?.requireFullscreen || false,
                aiFaceDetection: proctoring?.enableWebcam || false,
                clipboardDetection: proctoring?.disableCopyPaste !== false,
                autoTerminateViolations: proctoring?.maxViolations ? parseInt(proctoring.maxViolations, 10) : 5,
                sessionTimeoutMinutes: proctoring?.restrictionMinutes !== undefined ? parseInt(proctoring.restrictionMinutes, 10) : 30,
                enableTypeDistribution: proctoring?.enableTypeDistribution || false,
                typeDistribution: proctoring?.typeDistribution || null,
              }
            }
          },
          questions: { create: formattedQuestions || [] }
        },
        include: { questions: { include: { options: true, testCases: true, matchingPairs: true } }, creator: true, settings: true, schedule: true }
      })
    ], {
      maxWait: 10000,
      timeout: 30000
    });

    const responseData = {
      ...updatedExam,
      _id: updatedExam.id,
      proctoring: proctoring || {},
      randomizeQuestions: updatedExam.settings?.randomizeQuestions,
      questionsToServe: updatedExam.settings?.questionPoolSize
    };

    if (responseData.status === 'published' || responseData.status === 'active') {
      try { const io = getIO(); io.emit('exam_published', responseData); } catch (e) { console.error(e); }
    }

    if (isRedisConnected) {
      await redisClient.deletePattern('exam*');
    }

    res.json({ success: true, data: responseData, message: "Exam updated successfully" });
  } catch (err) {
    console.error("Update Exam Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteExam = async (req, res) => {
  try {
    const exam = await prisma.exam.findUnique({ where: { id: req.params.id }, select: { id: true, creatorId: true } });
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if (exam.creatorId !== req.user.id) return res.status(403).json({ success: false, message: 'Not authorized' });

    await prisma.exam.delete({ where: { id: req.params.id } });
    try { const io = getIO(); io.emit('exam_deleted', { examId: req.params.id }); } catch (e) { }

    if (isRedisConnected) {
      await redisClient.deletePattern('exam*');
    }

    res.json({ success: true, message: 'Exam deleted' });
  } catch (err) {
    console.error("Delete Exam Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateExamStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const exam = await prisma.exam.findUnique({ where: { id: req.params.id }, select: { id: true, creatorId: true } });
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });
    if (exam.creatorId !== req.user.id) return res.status(403).json({ success: false, message: 'Not authorized' });

    const updatedExam = await prisma.exam.update({ where: { id: req.params.id }, data: { status: status }, include: { settings: true, schedule: true } });
    const responseData = { ...updatedExam, _id: updatedExam.id };

    try { const io = getIO(); io.emit('exam_status_changed', { examId: updatedExam.id, status }); io.emit('exam_published', responseData); } catch (e) { }

    if (isRedisConnected) {
      await redisClient.deletePattern('exam*');
    }

    res.json({ success: true, data: responseData, message: "Status updated successfully" });
  } catch (err) {
    console.error("Update Exam Status Error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Ultra-lightweight endpoint for client heartbeat.
 * Only selects id and status with 0 joins, using 0.1ms DB time.
 */
export const getExamLiveStatus = async (req, res) => {
  try {
    const exam = await prisma.exam.findUnique({
      where: { id: req.params.id },
      select: { id: true, status: true, course: true, targetSection: true }
    });
    if (!exam) return res.status(404).json({ success: false, message: 'Exam not found' });

    let submissionStatus = null;
    let effectiveExamStatus = exam.status;
    if (req.user.role === 'student') {
      const [studentData, sub, rescheduleTicket] = await Promise.all([
        prisma.user.findUnique({
          where: { id: req.user.id },
          select: { studentId: true, course: true, section: true }
        }),
        prisma.submission.findFirst({
          where: { examId: exam.id, studentId: req.user.id },
          orderBy: { createdAt: 'desc' },
          select: { status: true }
        }),
        prisma.missedExamTicket.findFirst({
          where: { examId: exam.id, studentId: req.user.id, isRescheduled: true, status: 'approved' },
          orderBy: { createdAt: 'desc' },
          select: { rescheduledStartTime: true, rescheduledEndTime: true }
        })
      ]);
      submissionStatus = sub?.status || null;
      if (rescheduleTicket?.rescheduledStartTime && rescheduleTicket?.rescheduledEndTime) {
        const now = new Date();
        if (now >= new Date(rescheduleTicket.rescheduledStartTime) && now <= new Date(rescheduleTicket.rescheduledEndTime)) {
          effectiveExamStatus = 'active';
        }
      }

      if (!isCourseAllowed(exam.course, studentData?.course)) {
        return res.status(403).json({ success: false, message: `Access Denied: This exam is only scheduled for ${exam.course || 'another course'}.` });
      }

      if (!isSectionAllowed(exam.targetSection, studentData?.section)) {
        return res.status(403).json({ success: false, message: `Access Denied: This exam is only scheduled for Section ${exam.targetSection}. Your registered section is ${studentData?.section || 'unassigned'}.` });
      }
    }
    res.json({ success: true, data: { status: effectiveExamStatus, submissionStatus, serverTime: new Date().toISOString() } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
