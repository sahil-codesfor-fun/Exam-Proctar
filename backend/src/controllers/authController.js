import prisma, { withDbRetry } from '../config/prisma.js';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { redisClient } from '../config/redis.js';

const generateToken = (id, sid) => {
  return jwt.sign({ id, sid }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '30d' });
};

export const registerUser = async (req, res) => {
  const { name, studentId, email, password, course, section, departmentId } = req.body;

  try {
    const cleanEmail = email ? email.trim().toLowerCase() : '';
    const cleanStudentId = studentId ? studentId.trim() : '';

    const userExists = await withDbRetry(() =>
      prisma.user.findFirst({
        where: {
          OR: [
            { email: cleanEmail },
            ...(cleanStudentId ? [{ studentId: cleanStudentId }] : [])
          ]
        },
        select: { id: true }
      })
    );

    if (userExists) {
      return res.status(400).json({ success: false, message: 'User already exists with this email or Student ID!' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    let newUserData = {
      name: name ? name.trim() : 'Student',
      email: cleanEmail,
      password: hashedPassword,
      role: 'student',
      isActive: true,
      passwordResetRequired: false,
      course: course || null,
      section: section || null,
      departmentId: departmentId || null,
      studentId: cleanStudentId || null
    };

    const user = await withDbRetry(() => prisma.user.create({ data: newUserData }));
    const sid = crypto.randomUUID();
    await redisClient.setEx(`active_session:${user.id}`, 30 * 24 * 60 * 60, sid);

    res.status(201).json({
      success: true,
      _id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      studentId: user.studentId,
      token: generateToken(user.id, sid),
    });
  } catch (error) {
    console.error('Registration error:', error);
    const isPoolTimeout = error?.code === 'P2024' || error?.message?.includes('connection pool');
    const msg = isPoolTimeout
      ? 'The server is currently experiencing heavy traffic. Please try registering again in a few moments.'
      : 'Registration error: ' + (error.message?.includes('prisma') ? 'Database operation timed out. Please retry.' : error.message);
    res.status(500).json({ success: false, message: msg });
  }
};

export const loginUser = async (req, res) => {
  const { email, password, id, role: requestedRole } = req.body;
  const rawIdentifier = (email || id || '').trim();
  const lowerIdentifier = rawIdentifier.toLowerCase();

  try {
    const user = await withDbRetry(() =>
      prisma.user.findFirst({
        where: {
          OR: [
            { email: lowerIdentifier },
            { email: rawIdentifier },
            { studentId: rawIdentifier },
            { facultyId: rawIdentifier }
          ]
        },
        include: {
          departmentRel: { select: { name: true, code: true } }
        }
      })
    );

    if (!user) return res.status(401).json({ success: false, message: 'Invalid credentials. Please check your email or ID.' });
    if (!user.isActive) return res.status(403).json({ success: false, message: 'Account is disabled. Please contact administrator.' });

    if (requestedRole) {
      const isFacultyPortal = requestedRole === 'teacher' || requestedRole === 'faculty';
      const isUserFaculty = user.role === 'teacher' || user.role === 'faculty';

      if (isFacultyPortal && !isUserFaculty) {
        return res.status(403).json({ success: false, message: `Access Denied` });
      } else if (!isFacultyPortal && user.role !== requestedRole) {
        return res.status(403).json({ success: false, message: `Access Denied` });
      }
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (isMatch) {
      const userAgent = req.headers['user-agent'] || '';
      const browser = userAgent.match(/(firefox|edge|msie|chrome|safari|trident)/i)?.[0] || 'Unknown';
      const os = userAgent.match(/(windows|macintosh|linux|android|iphone|ipad)/i)?.[0] || 'Unknown';
      const deviceType = userAgent.match(/(mobi|tablet)/i) ? 'Mobile/Tablet' : 'Desktop';
      const ipAddress = req.ip || req.headers['x-forwarded-for'] || 'Unknown';

      // Non-blocking telemetry updates so database write spikes never slow down student logins
      prisma.user.update({
        where: { id: user.id },
        data: { lastLogin: new Date() }
      }).catch(err => console.warn('Non-fatal: lastLogin update failed:', err.message));

      prisma.loginHistory.create({
        data: {
          userId: user.id,
          ipAddress: String(ipAddress),
          browser,
          os,
          deviceType
        }
      }).catch(err => console.warn('Non-fatal: loginHistory create failed:', err.message));

      const sid = crypto.randomUUID();
      if (user.role === 'student') {
        await redisClient.setEx(`active_session:${user.id}`, 30 * 24 * 60 * 60, sid);
        try {
          const { getIO } = await import('../sockets/proctorSocket.js');
          getIO().to(`user_${user.id}`).emit('force_logout', {
            sid,
            reason: 'You have been logged out because your account was signed in from another device or browser.'
          });
        } catch (_) {}
      }

      res.json({
        success: true,
        _id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        studentId: user.studentId,
        facultyId: user.facultyId,
        departmentRel: user.departmentRel,
        passwordResetRequired: user.passwordResetRequired,
        token: generateToken(user.id, sid),
      });
    } else {
      res.status(401).json({ success: false, message: 'Invalid credentials. Password is incorrect.' });
    }
  } catch (error) {
    console.error('Login error:', error);
    const isPoolTimeout = error?.code === 'P2024' || error?.message?.includes('connection pool');
    const msg = isPoolTimeout
      ? 'The server is currently experiencing heavy traffic. Please try logging in again in a few moments.'
      : 'Server error: ' + (error.message?.includes('prisma') ? 'Database operation timed out. Please retry.' : error.message);
    res.status(500).json({ success: false, message: msg });
  }
};

export const changePassword = async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  try {
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ success: false, message: 'Current password is required.' });
    }

    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters long.' });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'New password must be different from current password.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, password: true }
    });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) return res.status(400).json({ success: false, message: 'Current password incorrect' });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.user.update({
      where: { id: user.id },
      data: { password: hashedPassword, passwordResetRequired: false }
    });

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getPublicDepartments = async (req, res) => {
  try {
    const departments = await prisma.department.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, name: true, code: true }
    });
    res.json({ success: true, data: departments });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getFacultyProfile = async (req, res) => {
  try {
    const [user, activeExams, draftedExams] = await Promise.all([
      prisma.user.findUnique({
        where: { id: req.user.id },
        include: {
          departmentRel: { select: { name: true, code: true } },
          subjectsTeaching: {
            include: {
              subject: true
            }
          },
          _count: {
            select: {
              examsCreated: true,
              practiceSheetsCreated: true
            }
          }
        }
      }),
      prisma.exam.count({
        where: { creatorId: req.user.id, status: 'active' }
      }),
      prisma.exam.count({
        where: { creatorId: req.user.id, status: 'draft' }
      })
    ]);

    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    res.json({
      success: true,
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        facultyId: user.facultyId,
        department: user.departmentRel,
        designation: user.designation,
        qualification: user.qualification,
        experience: user.experience,
        phone: user.phone,
        joinedAt: user.createdAt,
        subjects: user.subjectsTeaching.map(st => st.subject),
        stats: {
          totalExamsCreated: user._count.examsCreated,
          activeExams,
          draftedExams,
          totalPracticeSheets: user._count.practiceSheetsCreated
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};