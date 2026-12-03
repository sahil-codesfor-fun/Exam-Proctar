import prisma, { withDbRetry } from '../config/prisma.js';

export const logViolation = async (req, res) => {
  try {
    const { examId, type, severity, details } = req.body;
    
    const violation = await withDbRetry(() =>
      prisma.violation.create({
        data: {
          examId: examId,
          studentId: req.user.id,
          type: type,
          severity: severity || 'medium',
          details: details || '',
        }
      })
    );

    await withDbRetry(() =>
      prisma.submission.updateMany({
        where: { 
          examId: examId, 
          studentId: req.user.id,
          status: 'in_progress'
        },
        data: { 
          violationCount: { increment: 1 } 
        }
      })
    );

    const [exam, activeSub] = await withDbRetry(() =>
      Promise.all([
        prisma.exam.findUnique({
          where: { id: examId },
          select: {
            id: true,
            settings: {
              select: {
                autoTerminateViolations: true,
                autoSubmit: true
              }
            }
          }
        }),
        prisma.submission.findFirst({
          where: { examId, studentId: req.user.id },
          orderBy: { createdAt: 'desc' },
          select: { id: true, createdAt: true }
        })
      ])
    );
    
    if (exam) {
      const count = await withDbRetry(() =>
        prisma.violation.count({ 
          where: {
            examId: examId,
            studentId: req.user.id,
            ...(activeSub?.createdAt ? { timestamp: { gte: activeSub.createdAt } } : {})
          }
        })
      );
      
      const maxViolations = exam.settings?.autoTerminateViolations || 3;

      if (count >= maxViolations) {
        return res.json({
          success: true, 
          data: violation,
          count,
          restricted: true,
          autoSubmit: exam.settings?.autoSubmit !== false,
          message: `Exam automatically submitted due to excessive violations (${count}/${maxViolations}).`,
        });
      }

      return res.json({ success: true, data: violation, count, restricted: false });
    }

    res.json({ success: true, data: violation, restricted: false });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getExamViolations = async (req, res) => {
  try {
    const violations = await prisma.violation.findMany({
      where: { examId: req.params.examId },
      take: 200,
      include: {
        student: { select: { id: true, name: true, email: true, studentId: true } }
      },
      orderBy: { timestamp: 'desc' }
    });
    
    const formattedViolations = violations.map(v => ({ ...v, _id: v.id, student: { ...v.student, _id: v.student.id } }));
    res.json({ success: true, data: formattedViolations });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getMyViolations = async (req, res) => {
  try {
    const activeSub = await withDbRetry(() =>
      prisma.submission.findFirst({
        where: { examId: req.params.examId, studentId: req.user.id },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, violationCount: true }
      })
    );

    const violations = await withDbRetry(() =>
      prisma.violation.findMany({
        where: { 
          examId: req.params.examId, 
          studentId: req.user.id,
          ...(activeSub?.createdAt ? { timestamp: { gte: activeSub.createdAt } } : {})
        },
        take: 100,
        orderBy: { timestamp: 'desc' }
      })
    );
    
    const formattedViolations = violations.map(v => ({ ...v, _id: v.id }));
    res.json({ success: true, data: formattedViolations, count: Math.max(violations.length, activeSub?.violationCount || 0) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getRestrictions = async (req, res) => {
  res.json({ success: true, data: [] });
};