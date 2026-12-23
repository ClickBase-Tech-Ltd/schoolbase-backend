import { Request, Response, NextFunction } from 'express';
import { jwtVerify } from 'jose';
import { PrismaClient } from '@prisma/client';
import { getSessionSecret } from '../services/security-config.js';

const SECRET = getSessionSecret();
const prisma = new PrismaClient();

export interface AuthenticatedRequest extends Request {
  user?: {
    userId: string;
    schoolId: string;
    email: string;
    name: string;
    role: string;
    sessionPurpose?: string;
    iat: number;
    exp: number;
  };
}

// Verify JWT token and extract user data
export function createVerifyAuth(database: Pick<PrismaClient, 'user' | 'guardian' | 'school'>, secret: Uint8Array = SECRET) {
  return async function verifyAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const token = req.cookies?.schoolbase_session || req.cookies?.schoolbase_staff || req.cookies?.staff_session;

      if (!token) {
        return res.status(401).json({ error: 'No authentication token' });
      }

      const { payload } = await jwtVerify(token, secret);

      if (!payload || typeof payload !== 'object') {
        return res.status(401).json({ error: 'Invalid token' });
      }

      const userId = typeof payload.userId === 'string' ? payload.userId : null;
      if (!userId) {
        const guardianId = typeof payload.guardianId === 'string' ? payload.guardianId : null;
        if (payload.role !== 'PARENT' || !guardianId) return res.status(401).json({ error: 'Invalid token' });
        const guardian = await database.guardian.findUnique({ where: { id: guardianId }, select: { id: true, schoolId: true } });
        const schoolArchived = guardian
          ? Boolean(await database.school.findUnique({ where: { id: guardian.schoolId }, select: { archivedAt: true } }).then((school) => school?.archivedAt))
          : false;
        if (!guardian || schoolArchived || (typeof payload.schoolId === 'string' && payload.schoolId !== guardian.schoolId)) {
          return res.status(401).json({ error: 'Session is no longer active' });
        }
        req.user = payload as any;
        next();
        return;
      }
      const user = await database.user.findUnique({
        where: { id: userId },
        select: { id: true, schoolId: true, role: true, countryCode: true, isActive: true },
      });
      const effectiveSchoolId = payload.sessionPurpose === 'SCHOOL_IMPERSONATION' && typeof payload.schoolId === 'string'
        ? payload.schoolId
        : user?.schoolId;
      const schoolArchived = effectiveSchoolId
        ? Boolean(await database.school.findUnique({ where: { id: effectiveSchoolId }, select: { archivedAt: true } }).then((school) => school?.archivedAt))
        : false;
      const isPlatformImpersonation = payload.sessionPurpose === 'SCHOOL_IMPERSONATION'
        && payload.role === 'SCHOOL_ADMIN'
        && user?.role === 'PLATFORM_ADMIN'
        && user.isActive
        && typeof payload.schoolId === 'string'
        && await database.school.findUnique({ where: { id: payload.schoolId }, select: { id: true } });
      const isCountryImpersonation = payload.sessionPurpose === 'SCHOOL_IMPERSONATION'
        && payload.role === 'SCHOOL_ADMIN'
        && payload.impersonatedByRole === 'COUNTRY_REP'
        && typeof payload.impersonatedByUserId === 'string'
        && typeof payload.schoolId === 'string'
        && typeof payload.countryCode === 'string'
        && user?.role === 'COUNTRY_REP'
        && user.id === payload.impersonatedByUserId
        && user.countryCode === payload.countryCode
        && user.isActive
        && Boolean(await database.school.findUnique({
          where: { id: payload.schoolId },
          select: { id: true, country: true, archivedAt: true },
        }).then((school) => school && !school.archivedAt && school.country === payload.countryCode));
      const isSchoolImpersonation = Boolean(isPlatformImpersonation || isCountryImpersonation);
      if (!user || !user.isActive || schoolArchived || (!isSchoolImpersonation && (user.role !== payload.role || (user.schoolId || null) !== (typeof payload.schoolId === 'string' ? payload.schoolId : null)))) {
        return res.status(401).json({ error: 'Session is no longer active' });
      }

      req.user = payload as any;
      next();
    } catch (error) {
      return res.status(401).json({ error: 'Invalid token' });
    }
  };
}

export const verifyAuth = createVerifyAuth(prisma);

// Ensure user is a teacher
export function requireTeacher(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'TEACHER') {
    return res.status(403).json({ error: 'Forbidden: Teacher access required' });
  }

  next();
}

export function requireParent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'PARENT') {
    return res.status(403).json({ error: 'Forbidden: Parent access required' });
  }

  next();
}

// Ensure user is an admin
export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'SCHOOL_ADMIN') {
    return res.status(403).json({ error: 'Forbidden: Admin access required' });
  }

  next();
}

// Allow both teacher and admin
export function requireStaff(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'TEACHER' && req.user.role !== 'SCHOOL_ADMIN' && req.user.role !== 'BURSAR') {
    return res.status(403).json({ error: 'Forbidden: Staff access required' });
  }

  next();
}

// Ensure user is a bursar/accountant
export function requireBursar(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'BURSAR') {
    return res.status(403).json({ error: 'Forbidden: Bursar/Accountant access required' });
  }

  next();
}

// Accounting is available to the school administrator and accounting staff.
export function requireAccountingAccess(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  if (req.user.role !== 'BURSAR' && req.user.role !== 'SCHOOL_ADMIN') {
    return res.status(403).json({ error: 'Forbidden: Accounting access required' });
  }

  next();
}
