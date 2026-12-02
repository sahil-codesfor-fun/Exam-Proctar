import jwt from 'jsonwebtoken';
import prisma, { withDbRetry } from '../config/prisma.js';
import { redisClient } from '../config/redis.js';

// Short-lived in-memory user cache (30s) to avoid hammering MySQL on every auto-save/heartbeat
const userCache = new Map();
const USER_CACHE_TTL_MS = 30000;

export const protect = async (req, res, next) => {
  let token;

  if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
    let decoded;
    try {
      token = req.headers.authorization.split(' ')[1];
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (jwtErr) {
      return res.status(401).json({ message: 'Not authorized, token failed' });
    }

    try {
      const now = Date.now();
      const cached = userCache.get(decoded.id);
      if (cached && now - cached.ts < USER_CACHE_TTL_MS) {
        if (cached.user.role === 'student' && decoded.sid) {
          const activeSid = await redisClient.get(`active_session:${decoded.id}`);
          if (activeSid && activeSid !== decoded.sid) {
            return res.status(401).json({
              message: 'You were logged out because your account was signed in from another device.',
              code: 'SESSION_REPLACED'
            });
          }
        }
        req.user = cached.user;
        return next();
      }

      const user = await withDbRetry(() =>
        prisma.user.findUnique({
          where: { id: decoded.id },
          include: { departmentRel: { select: { name: true, code: true } } }
        })
      , 3, 200);

      if (!user) {
        return res.status(401).json({ message: 'User not found' });
      }

      delete user.password;
      if (user.role === 'student' && decoded.sid) {
        const activeSid = await redisClient.get(`active_session:${user.id}`);
        if (activeSid && activeSid !== decoded.sid) {
          return res.status(401).json({
            message: 'You were logged out because your account was signed in from another device.',
            code: 'SESSION_REPLACED'
          });
        }
        if (!activeSid) {
          await redisClient.setEx(`active_session:${user.id}`, 30 * 24 * 60 * 60, decoded.sid);
        }
      }

      if (userCache.size > 5000) userCache.clear();
      userCache.set(decoded.id, { user, ts: now });
      req.user = user;

      return next();
    } catch (dbErr) {
      console.error('[AuthMiddleware] Database error during auth:', dbErr.message);
      return res.status(503).json({ message: 'Database temporarily busy. Please retry.' });
    }
  }

  return res.status(401).json({ message: 'Not authorized, no token' });
};

export const teacherOnly = (req, res, next) => {
  if (req.user?.role !== 'teacher' && req.user?.role !== 'faculty') {
    return res.status(403).json({ message: 'Teacher access only' });
  }
  next();
};

export const adminOnly = (req, res, next) => {
  if (req.user?.role !== 'admin' && req.user?.role !== 'superadmin') {
    return res.status(403).json({ message: 'Admin access only' });
  }
  next();
};

export const superAdminOnly = (req, res, next) => {
  console.log('superAdminOnly check - User:', req.user?.email, 'Role:', req.user?.role);
  if (req.user?.role !== 'superadmin') {
    return res.status(403).json({ message: `Super Admin access only. Detected role: ${req.user?.role || 'None'}` });
  }
  next();
};

export const facultyOnly = teacherOnly;

export const authorize = (...roles) => {
  return (req, res, next) => {
    if (!roles.includes(req.user?.role)) {
      return res.status(403).json({ message: `Access denied. Requires one of roles: ${roles.join(', ')}` });
    }
    next();
  };
};