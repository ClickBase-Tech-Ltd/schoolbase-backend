import { Request, Response, NextFunction } from 'express';
import { jwtVerify } from 'jose';
import { PrismaClient } from '@prisma/client';
import { resolveSchoolScope } from '../services/security-context.js';
import { getSessionSecret } from '../services/security-config.js';
import { isSubscriptionPastGracePeriod } from '../services/subscription-billing.js';

const prisma = new PrismaClient();

function secret() {
  return getSessionSecret();
}

export interface SubscriptionCheckResult {
  isActive: boolean;
  reason?: string;
  school?: {
    id: string;
    name: string;
    status: string;
    plan: string;
    trialEndsAt: Date | null;
    subscriptionExpiresAt: Date | null;
  };
}

export async function checkSubscription(schoolId: string): Promise<SubscriptionCheckResult> {
  try {
    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        status: true,
        plan: true,
        trialEndsAt: true,
        subscriptionExpiresAt: true,
      },
    });

    if (!school) {
      return { isActive: false, reason: 'School not found' };
    }

    const now = new Date();
    if (school.status === 'ACTIVE') {
      if (school.subscriptionExpiresAt && isSubscriptionPastGracePeriod(school.subscriptionExpiresAt, now)) {
        return { isActive: false, reason: `Subscription grace period ended after ${school.subscriptionExpiresAt}`, school };
      }
      return { isActive: true, school };
    }

    if (school.status === 'TRIAL') {
      if (school.trialEndsAt && now < new Date(school.trialEndsAt)) {
        return { isActive: true, school };
      }
      return { isActive: false, reason: `Trial expired on ${school.trialEndsAt}`, school };
    }

    if (school.status === 'SUSPENDED') return { isActive: false, reason: 'Subscription suspended', school };
    if (school.status === 'CANCELLED') return { isActive: false, reason: 'Subscription cancelled', school };
    if (school.status === 'PENDING') return { isActive: false, reason: 'Subscription pending approval', school };

    return { isActive: false, reason: `Unknown status: ${school.status}`, school };
  } catch (error) {
    console.error('[subscriptionGuard] Error checking subscription:', error);
    return { isActive: false, reason: 'Failed to verify subscription' };
  }
}

function getRequestedSchoolId(req: Request) {
  const schoolId =
    (req.params?.schoolId as string) ||
    (req.query.schoolId as string) ||
    (req.headers['x-school-id'] as string) ||
    (req.body?.schoolId as string);

  if (schoolId) return schoolId;

  const pathMatch = req.path?.match(/^\/school\/([^\/]+)/);
  if (pathMatch) {
    return pathMatch[1];
  }

  return null;
}

export async function requireSubscription(req: Request, res: Response, next: NextFunction) {
  try {
    // Allow platform admin or use schoolId from token when available
    const token = req.cookies?.schoolbase_session || req.cookies?.schoolbase_staff || req.cookies?.staff_session;
    let tokenSchoolId: string | null = null;
    let tokenRole: string | null = null;
    
    if (token) {
      try {
        const { payload } = await jwtVerify(token, secret());
        if (payload && typeof payload === 'object') {
          tokenRole = (payload as any).role;
          console.log(`[subscriptionGuard] Token role: ${tokenRole}, schoolId: ${(payload as any).schoolId || 'null'}`);
          
          if ((payload as any).role === 'PLATFORM_ADMIN') {
            console.log('[subscriptionGuard] Platform admin detected - bypassing guard');
            return next();
          }
          if (
            (payload as any).sessionPurpose === 'SCHOOL_IMPERSONATION'
            && (payload as any).impersonatedByRole === 'COUNTRY_REP'
          ) {
            console.log('[subscriptionGuard] Country representative impersonation detected - bypassing guard');
            return next();
          }
          
          if ((payload as any).schoolId) tokenSchoolId = String((payload as any).schoolId);
        }
      } catch (err) {
        console.error('[subscriptionGuard] Token verification failed:', (err as Error).message);
        // ignore invalid token and fall through to other checks
      }
    } else {
      console.log('[subscriptionGuard] No session token found');
    }

    const scope = resolveSchoolScope({
      authenticatedSchoolId: tokenSchoolId,
      authenticatedRole: tokenRole,
      requestedSchoolId: getRequestedSchoolId(req),
    });
    if (scope.rejected) {
      return res.status(403).json({ error: 'School scope does not match the authenticated account' });
    }

    const schoolId = scope.schoolId;
    if (!schoolId) return res.status(400).json({ error: 'School ID required to verify subscription' });

    const check = await checkSubscription(schoolId);
    console.log(`[subscriptionGuard] schoolId: ${schoolId}, source: ${tokenSchoolId ? 'token' : 'request'}, active: ${check.isActive}, reason: ${check.reason || 'OK'}`);
    
    if (!check.isActive) {
      return res.status(403).json({
        error: 'Subscription required',
        reason: check.reason,
        code: 'SUBSCRIPTION_INACTIVE',
        school: check.school,
      });
    }

    (req as any).subscriptionCheck = check;
    next();
  } catch (error) {
    console.error('[subscriptionGuard] Middleware error:', error);
    res.status(500).json({ error: 'Failed to verify subscription' });
  }
}

export function isSubscriptionExemptRequest(requestPath: string, method: string): boolean {
  const path = String(requestPath || '').trim();
  const normalizedMethod = String(method || 'GET').toUpperCase();
  const allowlist = [
    '/verify',
    '/subscribe',
    '/subscription/status',
    '/subscription/receipts',
    '/support',
    '/paystack',
    '/platform',
    '/impersonate',
    '/request-password-reset',
    '/reset-password',
  ];

  if (normalizedMethod === 'OPTIONS') return true;

  const isExemptPath = allowlist.some((prefix) =>
    path === prefix || path.startsWith(prefix + '/'),
  );

  const isReadOnlySchoolProfile = normalizedMethod === 'GET'
    && (path === '/school' || path.startsWith('/school/'));
  const isReadOnlyAdmissionsNotification = normalizedMethod === 'GET'
    && (path === '/admissions/notifications' || path.startsWith('/admissions/notifications/'));

  return isExemptPath || isReadOnlySchoolProfile || isReadOnlyAdmissionsNotification;
}

export function isParentAuthenticationRoute(requestPath: string, method: string): boolean {
  const path = String(requestPath || '').trim();
  const normalizedMethod = String(method || 'GET').toUpperCase();
  return normalizedMethod === 'POST' && (path === '/login' || path === '/verify');
}

export async function requireTenantSubscription(req: Request, res: Response, next: NextFunction) {
  const authenticated = (req as any).user as {
    schoolId?: string;
    role?: string;
    sessionPurpose?: string;
    impersonatedByRole?: string;
  } | undefined;
  const isPlatformImpersonation = authenticated?.role === 'PLATFORM_ADMIN';
  const isCountryImpersonation = authenticated?.sessionPurpose === 'SCHOOL_IMPERSONATION'
    && authenticated.impersonatedByRole === 'COUNTRY_REP';
  if (isPlatformImpersonation || isCountryImpersonation) return next();

  const schoolId = authenticated?.schoolId
    || (typeof req.params?.schoolId === 'string' ? req.params.schoolId : null)
    || (typeof req.query?.schoolId === 'string' ? req.query.schoolId : null)
    || (typeof req.headers['x-school-id'] === 'string' ? req.headers['x-school-id'] : null)
    || (typeof req.body?.schoolId === 'string' ? req.body.schoolId : null);

  if (!schoolId) {
    return res.status(400).json({
      error: 'School scope required',
      code: 'SCHOOL_SCOPE_REQUIRED',
    });
  }

  const check = await checkSubscription(schoolId);
  if (!check.isActive) {
    return res.status(403).json({
      error: 'School subscription suspended',
      reason: check.reason,
      code: 'SCHOOL_SUBSCRIPTION_SUSPENDED',
      school: check.school,
    });
  }

  (req as any).subscriptionCheck = check;
  return next();
}

export async function checkSubscriptionStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const token = req.cookies?.schoolbase_session || req.cookies?.schoolbase_staff || req.cookies?.staff_session;
    let tokenSchoolId: string | null = null;
    if (token) {
      try {
        const { payload } = await jwtVerify(token, secret());
        if (payload && typeof payload === 'object' && (payload as any).schoolId) {
          tokenSchoolId = String((payload as any).schoolId);
        }
      } catch {
        // ignore invalid token
      }
    }

    const scope = resolveSchoolScope({
      authenticatedSchoolId: tokenSchoolId,
      requestedSchoolId: getRequestedSchoolId(req),
    });
    const schoolId = scope.rejected ? null : scope.schoolId;
    if (schoolId) {
      const check = await checkSubscription(schoolId);
      (req as any).subscriptionCheck = check;
      (req as any).subscriptionWarning = !check.isActive ? check.reason : null;
    }
    next();
  } catch (error) {
    console.error('[subscriptionGuard] Soft check error:', error);
    next();
  }
}

export default requireSubscription;
