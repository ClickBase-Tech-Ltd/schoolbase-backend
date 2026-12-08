import { Router, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient, SchoolStatus } from '@prisma/client';
import { jwtVerify, SignJWT } from 'jose';
import axios from 'axios';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import {
  isValidEmail,
  sendSetupReminderEmail,
  sendSubscriptionManualRenewalReminderEmail,
} from '../services/email.js';
import { getPlatformSettings, serializePlatformSettingValue, normalizeEmailList, parsePlatformSettingValue, platformSettingDefaults, competitionFeatureKeys } from '../services/platform-settings.js';
import {
  billingMarkets,
  getBillingMarketCatalog,
  getFlutterwaveFrontendBaseUrl,
  getFlutterwaveWebhookSecret,
  getBillingMarket,
  getMarketPricing,
  isFlutterwaveSubscriptionConfigured,
  isValidBillingMarketCatalog,
  type BillingMarketCode,
} from '../services/billing-markets.js';
import { normalizeCompetitionFeatures } from '../services/competition-feature-gate.js';
import { isTuitionFinancingEnabled } from '../services/tuition-financing-feature-gate.js';
import {
  canApproveFinancingProduct,
  getFinancingProductActivationBlockers,
  getFinancingProductApprovalBlockers,
  InvalidFinancingProductInputError,
  parseFinancingProductInput,
} from '../services/financing-products.js';
import { sendWelcomeEmail, sendInternalSignupNotification } from '../services/email.js';
import { sendAdvertiserStatusEmail } from '../services/email.js';
import { normalizePlacementIds } from './ads-utils.js';
import { generateOtp, sendPendingSignupReminder } from '../services/otp.js';
import { allowPendingSignupReminder } from '../services/signup-rate-limit.js';
import { attemptAndAuditSignupReminder } from '../services/signup-operations-audit.js';
import { getSessionSecret } from '../services/security-config.js';
import { buildSchoolSetupStatus } from '../services/onboarding.js';
import {
  getRenewedExpiry,
  SUBSCRIPTION_GRACE_PERIOD_DAYS,
  SUBSCRIPTION_TERM_DAYS,
} from '../services/subscription-billing.js';
import { buildSubscriptionReceiptPdf, getSubscriptionReceiptData, sendSubscriptionReceipt } from '../services/subscription-receipts.js';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { URL } from 'node:url';
import { compactAuditEventFilters, inferPlatformAuditOutcome, normalizeLegacyPlatformAuditEvent, sanitizeLegacyAuditDetails } from '../services/platform-audit-events.js';
import { isSelfHostedVideoUrl, normalizeYouTubeVideoUrl, removeSelfHostedVideoFile } from '../services/video-tutorial-media.js';
import { chooseCountryRepresentativeForSchool } from '../services/country-work-assignment.js';

const router = Router();
type PlatformAdminRequest = Request & { platformAdminUserId?: string };
type AdsPrismaClient = PrismaClient & {
  advertiser: any;
  adCampaign: any;
  adCampaignPlacement: any;
  campaignApprovalLog: any;
  adAnalyticsEvent: any;
  adPlacement: any;
  adCreative: any;
};
const prisma = new PrismaClient() as AdsPrismaClient;
const supportDb = prisma as any;
type AdCampaignStatusValue = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' | 'LIVE' | 'PAUSED' | 'EXPIRED';

async function syncCampaignPlacements(campaignId: string, nextPlacementIds: unknown) {
  const placementIds = normalizePlacementIds(nextPlacementIds);
  const validPlacements = await prisma.adPlacement.findMany({
    where: { id: { in: placementIds } },
    select: { id: true },
  });

  const validPlacementIds = new Set(validPlacements.map((placement: { id: string }) => placement.id));
  const missingPlacements = placementIds.filter((placementId: string) => !validPlacementIds.has(placementId));
  if (missingPlacements.length > 0) {
    throw new Error(`One or more selected placements are unavailable: ${missingPlacements.join(', ')}`);
  }

  await prisma.$transaction(async (tx) => {
    const transactionClient = tx as typeof prisma & {
      adCampaignPlacement: {
        deleteMany: (args: any) => Promise<any>;
        createMany: (args: any) => Promise<any>;
      };
    };

    await transactionClient.adCampaignPlacement.deleteMany({ where: { campaignId } });
    if (placementIds.length > 0) {
      await transactionClient.adCampaignPlacement.createMany({
        data: placementIds.map((placementId: string) => ({ campaignId, placementId })),
      });
    }
  });

  return placementIds;
}

function getDeploymentVersion(): string {
  const configuredVersion = process.env.GIT_COMMIT_SHA || process.env.RELEASE_VERSION || process.env.VERCEL_GIT_COMMIT_SHA;
  if (configuredVersion) return configuredVersion;

  try {
    const packageJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8')) as { version?: unknown };
    return typeof packageJson.version === 'string' && packageJson.version.trim() ? packageJson.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function getSchoolSetupChecklistData(schoolId: string) {
  const [school, enabledPhases, academicYears, classes, subjects, teacherClasses, feeSchedules, pupils, announcements, assessments] = await Promise.all([
    prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        name: true,
        initials: true,
        country: true,
        currency: true,
        address: true,
        city: true,
        phone: true,
        email: true,
        logoUrl: true,
        principalName: true,
        principalComment: true,
        principalSignatureUrl: true,
        stampUrl: true,
        manualPaymentAccountName: true,
        manualPaymentAccountNumber: true,
        manualPaymentBankName: true,
        paystackPublicEncrypted: true,
        paystackSecretEncrypted: true,
      },
    }),
    prisma.schoolOnPhase.count({ where: { schoolId } }),
    prisma.academicYear.count({ where: { schoolId } }),
    prisma.class.count({ where: { schoolId } }),
    prisma.subject.count({ where: { schoolId } }),
    prisma.teacherClass.count({ where: { schoolId } }),
    prisma.feeSchedule.count({ where: { schoolId } }),
    prisma.pupil.count({ where: { schoolId, isActive: true } }),
    prisma.announcement.count({ where: { schoolId } }),
    prisma.assessment.count({ where: { schoolId } }),
  ]);

  const status = buildSchoolSetupStatus({
    school,
    counts: {
      enabledPhases,
      academicYears,
      classes,
      subjects,
      teacherClasses,
      feeSchedules,
      students: pupils,
      announcements,
      assessments,
    },
  });

  const completedItems = Object.entries(status.setupItems)
    .filter(([, value]) => Boolean(value))
    .map(([key]) => {
      const labels: Record<string, string> = {
        hasEnabledPhases: 'Enabled school phases',
        hasAcademicYears: 'Academic years',
        hasClasses: 'Classes',
        hasSubjects: 'Subjects',
        hasStaff: 'Staff / teacher setup',
        hasFees: 'Fee schedules',
        hasStudents: 'Students registered',
        hasSchoolProfile: 'School profile details',
        hasSchoolLogo: 'School logo / branding',
        hasPrincipalInfo: 'Principal info',
        hasPrincipalSignature: 'Principal signature',
        hasSchoolStamp: 'School stamp',
        hasAnnouncement: 'Send your first announcement',
        hasAssessment: 'Publish your first assessment',
      };
      return labels[key] || key;
    });

  const missingItems = Object.entries(status.setupItems)
    .filter(([, value]) => !Boolean(value))
    .map(([key]) => {
      const labels: Record<string, string> = {
        hasEnabledPhases: 'Enabled school phases',
        hasAcademicYears: 'Academic years',
        hasClasses: 'Classes',
        hasSubjects: 'Subjects',
        hasStaff: 'Staff / teacher setup',
        hasFees: 'Fee schedules',
        hasStudents: 'Students registered',
        hasSchoolProfile: 'School profile details',
        hasSchoolLogo: 'School logo / branding',
        hasPrincipalInfo: 'Principal info',
        hasPrincipalSignature: 'Principal signature',
        hasSchoolStamp: 'School stamp',
        hasAnnouncement: 'Send your first announcement',
        hasAssessment: 'Publish your first assessment',
      };
      return labels[key] || key;
    });

  return {
    completedItems,
    missingItems,
    requiredIncompleteItems: status.incompleteItems,
    completionPercentage: status.completionPercentage,
    setupItems: status.setupItems,
    isComplete: status.isComplete,
  };
}

// Helper to get JWT secret
function secret() {
  return getSessionSecret();
}

// Middleware to verify platform admin session
const requirePlatformAdminSession = async (req: Request, res: Response): Promise<string | null> => {
  const cachedUserId = (req as PlatformAdminRequest).platformAdminUserId;
  if (cachedUserId) return cachedUserId;

  try {
    const cookieToken = req.cookies?.schoolbase_session;
    const headerToken = req.get('x-schoolbase-session') || req.get('X-Schoolbase-Session');
    const sessionToken = cookieToken || headerToken;

    if (!sessionToken) {
      res.status(401).json({ message: 'Unauthorized - no session' });
      return null;
    }

    const { payload } = await jwtVerify(sessionToken, secret());

    if (payload.role !== 'PLATFORM_ADMIN') {
      res.status(403).json({ message: 'Forbidden - not a platform admin' });
      return null;
    }

    const userId = typeof payload.userId === 'string' ? payload.userId : null;
    if (!userId) {
      res.status(401).json({ message: 'Unauthorized - invalid session' });
      return null;
    }
    (req as PlatformAdminRequest).platformAdminUserId = userId;
    return userId;
  } catch (error) {
    console.error('[ADMIN] Session verification error:', error);
    res.status(401).json({ message: 'Unauthorized - invalid session' });
    return null;
  }
};

router.use(async (req: Request, res: Response, next) => {
  const userId = await requirePlatformAdminSession(req, res);
  if (!userId) return;
  next();
});

router.get('/schools/setup-statuses', async (req: Request, res: Response) => {
  try {
    const schools = await prisma.school.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
      },
    });

    const setupStatuses: Record<string, any> = {};
    const requiredKeys = [
      'hasSchoolProfile',
      'hasStaff',
      'hasStudents',
      'hasFees',
      'hasAnnouncement',
      'hasAssessment',
      'hasSchoolLogo',
      'hasPrincipalInfo',
      'hasPrincipalSignature',
      'hasSchoolStamp',
    ] as const;

    for (const school of schools) {
      const checklist = await getSchoolSetupChecklistData(school.id);
      const requiredCompleted = requiredKeys.filter((key) => Boolean(checklist.setupItems?.[key])).length;
      const requiredTotal = requiredKeys.length;
      const checklistTotal = Object.keys(checklist.setupItems ?? {}).length || requiredTotal;

      setupStatuses[school.id] = {
        isComplete: Boolean(checklist.isComplete),
        completionPercent: Number.isFinite(checklist.completionPercentage) ? checklist.completionPercentage : 0,
        incompleteTasks: Array.isArray(checklist.requiredIncompleteItems) ? checklist.requiredIncompleteItems : [],
        requiredCompleted,
        requiredTotal,
        checklistTotal,
        setupItems: checklist.setupItems ?? {},
      };
    }

    res.json({
      schools,
      setupStatuses,
      total: schools.length,
    });
  } catch (error: any) {
    console.error('[schoolbase-admin] Failed to load school setup statuses:', error);
    res.status(500).json({
      success: false,
      message: error?.message || 'Failed to load school setup statuses',
    });
  }
});

router.get('/ads/overview', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const [advertisers, campaigns, placements] = await Promise.all([
    prisma.advertiser.findMany({
      orderBy: { createdAt: 'desc' },
      include: { campaigns: true },
    }),
    prisma.adCampaign.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        advertiser: true,
        placements: { include: { placement: true } },
        creatives: { orderBy: { createdAt: 'asc' }, take: 1 },
        approvalLogs: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    }),
    prisma.adPlacement.findMany({ orderBy: { sortOrder: 'asc' } }),
  ]);

  const now = new Date();
  const activeCampaigns = campaigns.filter((campaign: any) => campaign.status === 'LIVE' && campaign.enabled && (!campaign.startDate || campaign.startDate <= now) && (!campaign.endDate || campaign.endDate >= now)).length;
  const pendingApprovals = campaigns.filter((campaign: any) => campaign.status === 'SUBMITTED' || campaign.status === 'DRAFT').length;
  const monthlyRevenue = campaigns.filter((campaign: any) => campaign.status === 'LIVE').reduce((total: number, campaign: any) => total + Number(campaign.budget || 0), 0);
  const impressions = await prisma.adAnalyticsEvent.count({ where: { eventType: 'IMPRESSION' } });
  const clicks = await prisma.adAnalyticsEvent.count({ where: { eventType: 'CLICK' } });
  const ctr = impressions > 0 ? (clicks / impressions) * 100 : 0;

  res.json({
    summary: {
      activeCampaigns,
      pendingApprovals,
      monthlyRevenue,
      impressions,
      clicks,
      ctr,
    },
    advertisers,
    campaigns,
    placements,
  });
});


router.get('/ads/advertisers', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const advertisers = await prisma.advertiser.findMany({
    orderBy: { createdAt: 'desc' },
    include: { campaigns: true },
  });

  res.json({ advertisers });
});

router.post('/ads/advertisers', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const { companyName, contactName, email, phone, website, category } = req.body || {};
  if (!companyName || !contactName || !email) {
    return res.status(400).json({ message: 'companyName, contactName, and email are required.' });
  }

  const advertiser = await prisma.advertiser.create({
    data: {
      companyName: String(companyName).trim(),
      contactName: String(contactName).trim(),
      email: String(email).trim(),
      phone: phone ? String(phone).trim() : null,
      website: website ? String(website).trim() : null,
      category: category ? String(category).trim() : null,
      verificationStatus: 'PENDING',
    },
  });

  res.status(201).json({ advertiser });
});

router.post('/ads/advertisers/:id/verify', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const advertiser = await prisma.advertiser.update({
    where: { id: req.params.id },
    data: { verificationStatus: 'VERIFIED', verifiedAt: new Date(), rejectionReason: null },
  });

  await sendAdvertiserStatusEmail({ email: advertiser.email, contactName: advertiser.contactName, companyName: advertiser.companyName, status: 'VERIFIED' }).catch((error) => console.error('[ADS] Advertiser verification email failed:', error));

  res.json({ advertiser });
});

router.post('/ads/advertisers/:id/reject', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const reason = req.body?.reason ? String(req.body.reason).trim() : 'Rejected by platform admin';
  const advertiser = await prisma.advertiser.update({
    where: { id: req.params.id },
    data: { verificationStatus: 'REJECTED', rejectionReason: reason, verifiedAt: null },
  });

  await sendAdvertiserStatusEmail({ email: advertiser.email, contactName: advertiser.contactName, companyName: advertiser.companyName, status: 'REJECTED', reason }).catch((error) => console.error('[ADS] Advertiser rejection email failed:', error));

  res.json({ advertiser });
});

router.get('/ads/campaigns', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const campaigns = await prisma.adCampaign.findMany({
    orderBy: { createdAt: 'desc' },
    include: { advertiser: true, placements: { include: { placement: true } }, creatives: true, approvalLogs: { orderBy: { createdAt: 'desc' } } },
  });

  res.json({ campaigns });
});

router.post('/ads/campaigns', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const { advertiserId, title, headline, summary, landingUrl, startDate, endDate, budget, currency, placements = [], creative } = req.body || {};
  if (!advertiserId || !title || !landingUrl) {
    return res.status(400).json({ message: 'advertiserId, title, and landingUrl are required.' });
  }

  const advertiser = await prisma.advertiser.findUnique({ where: { id: advertiserId } });
  if (!advertiser) {
    return res.status(404).json({ message: 'Advertiser not found.' });
  }

  const campaign = await prisma.adCampaign.create({
    data: {
      advertiserId,
      title: String(title).trim(),
      slug: `${String(title).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now()}`,
      headline: headline ? String(headline).trim() : null,
      summary: summary ? String(summary).trim() : null,
      landingUrl: String(landingUrl).trim(),
      startDate: startDate ? new Date(startDate) : null,
      endDate: endDate ? new Date(endDate) : null,
      budget: Number(budget || 0),
      currency: currency ? String(currency).trim() : 'NGN',
      status: 'DRAFT',
      enabled: true,
      creatives: creative ? {
        create: {
          imageUrl: creative.imageUrl ? String(creative.imageUrl).trim() : null,
          headline: creative.headline ? String(creative.headline).trim() : null,
          description: creative.description ? String(creative.description).trim() : null,
          ctaText: creative.ctaText ? String(creative.ctaText).trim() : 'Learn more',
          altText: creative.altText ? String(creative.altText).trim() : null,
        },
      } : undefined,
    },
    include: { creatives: true, placements: true },
  });

  if (Array.isArray(placements) && placements.length > 0) {
    await prisma.adCampaignPlacement.createMany({
      data: placements.map((placementId: string) => ({ campaignId: campaign.id, placementId })),
    });
  }

  res.status(201).json({ campaign });
});

router.patch('/ads/campaigns/:id', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const { id } = req.params;
  const updates = req.body || {};
  const nextStatus = updates.status ? String(updates.status) : undefined;

  const validStatusValues = new Set(['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'LIVE', 'PAUSED', 'EXPIRED']);
  if (nextStatus && !validStatusValues.has(nextStatus)) {
    return res.status(400).json({ message: 'Invalid campaign status.' });
  }

  try {
    const campaign = await prisma.adCampaign.update({
      where: { id },
      data: {
        title: updates.title ? String(updates.title).trim() : undefined,
        headline: updates.headline !== undefined ? (updates.headline ? String(updates.headline).trim() : null) : undefined,
        summary: updates.summary !== undefined ? (updates.summary ? String(updates.summary).trim() : null) : undefined,
        landingUrl: updates.landingUrl ? String(updates.landingUrl).trim() : undefined,
        startDate: updates.startDate ? new Date(updates.startDate) : undefined,
        endDate: updates.endDate ? new Date(updates.endDate) : undefined,
        budget: updates.budget !== undefined ? Number(updates.budget || 0) : undefined,
        currency: updates.currency ? String(updates.currency).trim() : undefined,
        enabled: updates.enabled !== undefined ? Boolean(updates.enabled) : undefined,
        status: nextStatus as AdCampaignStatusValue | undefined,
      },
    });

    let placements: string[] | undefined;
    if (updates.placements !== undefined) {
      placements = await syncCampaignPlacements(id, updates.placements);
    }

    const refreshedCampaign = await prisma.adCampaign.findUnique({
      where: { id },
      include: {
        advertiser: true,
        placements: { include: { placement: true } },
        creatives: { orderBy: { createdAt: 'asc' }, take: 1 },
        approvalLogs: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
    });

    res.json({ campaign: refreshedCampaign || campaign, placements });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update campaign.';
    res.status(400).json({ message });
  }
});

router.patch('/ads/campaigns/:id/placements', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const { id } = req.params;
  try {
    const placements = await syncCampaignPlacements(id, req.body?.placements ?? []);
    const campaign = await prisma.adCampaign.findUnique({
      where: { id },
      include: { advertiser: true, placements: { include: { placement: true } }, creatives: { orderBy: { createdAt: 'asc' }, take: 1 } },
    });
    res.json({ campaign, placements });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update campaign placements.';
    res.status(400).json({ message });
  }
});

router.post('/ads/campaigns/:id/submit', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const campaign = await prisma.adCampaign.update({
    where: { id: req.params.id },
    data: { status: 'SUBMITTED', submittedAt: new Date() },
  });

  res.json({ campaign });
});

router.post('/ads/campaigns/:id/approve', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const existingCampaign = await prisma.adCampaign.findUnique({
    where: { id: req.params.id },
    include: { advertiser: { select: { verificationStatus: true } } },
  });
  if (!existingCampaign || existingCampaign.status !== 'SUBMITTED') {
    return res.status(400).json({ message: 'Only submitted campaigns can be approved.' });
  }
  if (existingCampaign.advertiser.verificationStatus !== 'VERIFIED') {
    return res.status(400).json({ message: 'Verify the advertiser before approving this campaign.' });
  }

  const campaign = await prisma.adCampaign.update({
    where: { id: req.params.id },
    data: {
      status: 'APPROVED',
      approvedBy: session,
      approvedAt: new Date(),
      rejectedReason: null,
    },
  });

  await prisma.campaignApprovalLog.create({
    data: {
      campaignId: campaign.id,
      reviewerId: session,
      action: 'APPROVED',
      notes: req.body?.notes ? String(req.body.notes).trim() : 'Approved by platform admin',
    },
  });

  const approvedAdvertiser = await prisma.advertiser.findUnique({ where: { id: campaign.advertiserId }, select: { email: true, contactName: true, companyName: true } });
  if (approvedAdvertiser) await sendAdvertiserStatusEmail({ ...approvedAdvertiser, status: 'APPROVED' }).catch((error) => console.error('[ADS] Campaign approval email failed:', error));

  res.json({ campaign });
});

router.post('/ads/campaigns/:id/live', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const campaign = await prisma.adCampaign.findUnique({ where: { id: req.params.id } });
  if (!campaign || campaign.status !== 'APPROVED') {
    return res.status(400).json({ message: 'Only approved campaigns can go live.' });
  }

  const liveCampaign = await prisma.adCampaign.update({
    where: { id: campaign.id },
    data: { status: 'LIVE', enabled: true },
  });

  await prisma.campaignApprovalLog.create({
    data: { campaignId: campaign.id, reviewerId: session, action: 'LIVE', notes: 'Activated by platform admin' },
  });

  res.json({ campaign: liveCampaign });
});

router.post('/ads/campaigns/:id/resume', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const campaign = await prisma.adCampaign.findUnique({ where: { id: req.params.id } });
  if (!campaign || campaign.status !== 'PAUSED') {
    return res.status(400).json({ message: 'Only paused campaigns can be resumed.' });
  }

  const resumedCampaign = await prisma.adCampaign.update({
    where: { id: campaign.id },
    data: { status: 'LIVE', enabled: true },
  });

  await prisma.campaignApprovalLog.create({
    data: { campaignId: campaign.id, reviewerId: session, action: 'LIVE', notes: 'Resumed by platform admin after pause' },
  });

  res.json({ campaign: resumedCampaign });
});

router.post('/ads/campaigns/:id/reject', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const { reason } = req.body || {};
  const campaign = await prisma.adCampaign.update({
    where: { id: req.params.id },
    data: {
      status: 'REJECTED',
      approvedBy: session,
      rejectedReason: reason ? String(reason).trim() : 'Rejected by platform admin',
    },
  });

  await prisma.campaignApprovalLog.create({
    data: {
      campaignId: campaign.id,
      reviewerId: session,
      action: 'REJECTED',
      reason: reason ? String(reason).trim() : 'Rejected by platform admin',
    },
  });

  res.json({ campaign });
});

router.get('/operations/status', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const startedAt = Date.now();
  const localApiBase = `http://127.0.0.1:${process.env.API_PORT || 3006}`;
  const frontendBase = (process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/$/, '');
  const endpointDefinitions = [
    { key: 'api', label: 'Core API', url: `${localApiBase}/health` },
    { key: 'auth', label: 'Authentication API', url: `${localApiBase}/api/auth/login` },
    { key: 'public', label: 'Public API', url: `${localApiBase}/api/pricing?country=NG` },
    { key: 'country', label: 'Country API', url: `${localApiBase}/api/country/config` },
    { key: 'schoolAdminApp', label: 'School Admin App', url: `${localApiBase}/api/admin/students/data` },
    { key: 'admin', label: 'Admin API', url: `${localApiBase}/api/admin/verify` },
    { key: 'subscription', label: 'Subscription API', url: `${localApiBase}/api/admin/subscribe/data` },
    { key: 'adminComponents', label: 'Assessment Components', url: `${localApiBase}/api/admin/assessment-components` },
    { key: 'flexibleResults', label: 'Flexible Results', url: `${localApiBase}/api/admin/flexible-results` },
    { key: 'assessmentSetup', label: 'Assessment Setup', url: `${localApiBase}/api/assessments/setup` },
    { key: 'parentsApp', label: 'Parents App', url: `${localApiBase}/api/parent/children` },
    { key: 'parent', label: 'Parent API', url: `${localApiBase}/api/parent/verify` },
    { key: 'teachersApp', label: 'Teachers App', url: `${localApiBase}/api/teacher/classes` },
    { key: 'teacher', label: 'Teacher API', url: `${localApiBase}/api/teacher/dashboard` },
    { key: 'bursar', label: 'Bursar API', url: `${localApiBase}/api/bursar/overview` },
    { key: 'results', label: 'Results API', url: `${localApiBase}/api/results/data` },
    { key: 'reportCards', label: 'Report Cards', url: `${localApiBase}/api/report-cards` },
    { key: 'pdfReports', label: 'PDF Reports', url: `${localApiBase}/api/pdf-reports` },
    { key: 'resultPins', label: 'Result PINs', url: `${localApiBase}/api/result-pins/status` },
    { key: 'timetable', label: 'Timetable API', url: `${localApiBase}/api/admin/timetable` },
    { key: 'paystack', label: 'Paystack API', url: `${localApiBase}/api/paystack/status` },
    { key: 'signup', label: 'Signup & OTP API', url: `${localApiBase}/api/trial/status` },
    { key: 'whatsapp', label: 'WhatsApp API', url: `${localApiBase}/api/whatsapp/status` },
    { key: 'communications', label: 'Communication API', url: `${localApiBase}/api/admin/notifications/data` },
    { key: 'platformAdminApp', label: 'Platform Admin App', url: `${localApiBase}/schoolbase-admin/api/schools?limit=1` },
    { key: 'platformAdmin', label: 'Platform Admin API', url: `${localApiBase}/schoolbase-admin/api/stats` },
    { key: 'adsApi', label: 'Ads API', url: `${localApiBase}/schoolbase-admin/api/ads/overview` },
    { key: 'platformWhatsApp', label: 'Platform WhatsApp', url: `${localApiBase}/schoolbase-admin/api/whatsapp/status` },
    ...(frontendBase ? [{ key: 'frontend', label: 'Frontend', url: `${frontendBase}/login` }] : []),
  ];

  const endpointChecks = await Promise.all(endpointDefinitions.map(async (endpoint) => {
    const checkStartedAt = Date.now();
    try {
      const response = await fetch(endpoint.url, { method: 'GET', signal: AbortSignal.timeout(5000), redirect: 'manual' });
      const reachable = response.status < 500;
      let providerStatus: string | undefined;
      try {
        const payload = await response.clone().json() as { status?: unknown };
        if (typeof payload?.status === 'string') providerStatus = payload.status;
      } catch {
        // Most protected endpoint checks return HTML or an empty body; reachability is still valid.
      }
      const normalizedProviderStatus = providerStatus?.toUpperCase();
      const status = !reachable || normalizedProviderStatus === 'DOWN' ? 'DOWN'
        : ['DEGRADED', 'NOT_CONFIGURED', 'NOT_READY', 'DISABLED'].includes(normalizedProviderStatus || '') ? 'DEGRADED'
          : 'UP';
      return { ...endpoint, status, httpStatus: response.status, responseMs: Date.now() - checkStartedAt, providerStatus };
    } catch (error) {
      return { ...endpoint, status: 'DOWN', httpStatus: null, responseMs: Date.now() - checkStartedAt, error: error instanceof Error ? error.message : 'Request failed' };
    }
  }));

  try {
    await prisma.$queryRaw`SELECT 1`;
    const database = { status: 'UP', responseMs: Date.now() - startedAt };
    const downCount = endpointChecks.filter((check) => check.status === 'DOWN').length;
    const signalSince = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [recentAuditEvents, openSupportRequests, adCampaignCounts, adEventCounts] = await Promise.all([
      prisma.platformAuditLog.findMany({
        where: { createdAt: { gte: signalSince } },
        select: { id: true, event: true, details: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 12,
      }),
      (prisma as any).platformSupportRequest?.count?.({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }) ?? Promise.resolve(0),
      prisma.adCampaign.groupBy({ by: ['status'], _count: { _all: true } }).catch(() => []),
      prisma.adAnalyticsEvent.groupBy({ by: ['eventType'], _count: { _all: true } }).catch(() => []),
    ]);
    const attentionEvents = recentAuditEvents.filter((event: any) => /FAIL|ERROR|REJECT|DOWN|SCOPE/i.test(event.event));
    return res.json({
      service: downCount === endpointChecks.length ? 'down' : downCount > 0 ? 'degraded' : 'ready',
      database,
      endpointChecks,
      uptimeSeconds: Math.floor(process.uptime()),
      deploymentVersion: getDeploymentVersion(),
      checkedAt: new Date().toISOString(),
      responseMs: Date.now() - startedAt,
      environment: process.env.NODE_ENV || 'development',
      attention: {
        recentAuditEvents,
        attentionEvents,
        openSupportRequests,
      },
      ads: {
        campaignsByStatus: Object.fromEntries(adCampaignCounts.map((entry: any) => [entry.status, entry._count?._all || 0])),
        impressions: adEventCounts.find((entry: any) => entry.eventType === 'IMPRESSION')?._count?._all || 0,
        clicks: adEventCounts.find((entry: any) => entry.eventType === 'CLICK')?._count?._all || 0,
      },
    });
  } catch (error) {
    console.error('[platform operations] status check failed:', error);
    return res.status(503).json({ service: 'degraded', database: { status: 'DOWN', responseMs: Date.now() - startedAt }, endpointChecks, checkedAt: new Date().toISOString() });
  }
});

router.get('/operations/database-export', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) return res.status(503).json({ error: 'DATABASE_URL is not configured' });

  let tempDir: string | null = null;
  let defaultsFile: string | null = null;
  try {
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== 'mysql:') {
      return res.status(501).json({ error: 'Database export currently supports MySQL only' });
    }

    const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    if (!databaseName) return res.status(503).json({ error: 'Database name is missing from DATABASE_URL' });

    const dumpCandidates = [
      process.env.MYSQLDUMP_PATH,
      'mysqldump',
      '/usr/bin/mysqldump',
      '/usr/local/bin/mysqldump',
      '/Applications/XAMPP/xamppfiles/bin/mysqldump',
    ].filter((candidate): candidate is string => Boolean(candidate));
    let dumpBinary: string | null = null;
    for (const candidate of dumpCandidates) {
      if (candidate === 'mysqldump') {
        dumpBinary = candidate;
        break;
      }
      try {
        await access(candidate);
        dumpBinary = candidate;
        break;
      } catch {
        // Try the next known installation path.
      }
    }
    if (!dumpBinary) return res.status(503).json({ error: 'mysqldump is not installed or MYSQLDUMP_PATH is invalid' });

    tempDir = await mkdtemp(path.join(os.tmpdir(), 'schoolbase-db-export-'));
    defaultsFile = path.join(tempDir, 'client.cnf');
    const config = [
      '[client]',
      `host=${parsed.hostname}`,
      `user=${decodeURIComponent(parsed.username)}`,
      `password=${decodeURIComponent(parsed.password)}`,
      ...(parsed.port ? [`port=${parsed.port}`] : []),
      '',
    ].join('\n');
    await writeFile(defaultsFile, config, { mode: 0o600 });
    const cleanup = async () => {
      if (defaultsFile) await unlink(defaultsFile).catch(() => {});
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    };

    await prisma.platformAuditLog.create({
      data: {
        userId: session,
        event: 'DATABASE_EXPORT_STARTED',
        details: 'Platform administrator requested a complete database export.',
      },
    });

    const filename = `schoolbase-database-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
    const dumpFile = path.join(tempDir, 'database.sql');
    const dump = spawn(dumpBinary, [
      `--defaults-extra-file=${defaultsFile}`,
      '--single-transaction',
      '--quick',
      '--routines',
      '--triggers',
      '--set-gtid-purged=OFF',
      databaseName,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });

    let stderr = '';
    dump.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const outputChunks: Buffer[] = [];
    dump.stdout.on('data', (chunk) => outputChunks.push(Buffer.from(chunk)));
    const dumpResult = await new Promise<{ code: number | null }>((resolve, reject) => {
      dump.on('error', reject);
      dump.on('close', (code) => resolve({ code }));
    });
    await writeFile(dumpFile, Buffer.concat(outputChunks), { mode: 0o600 });
    const dumpStats = await stat(dumpFile);
    if (dumpResult.code !== 0 || dumpStats.size === 0) {
      console.error('[platform operations] mysqldump failed:', dumpResult.code, stderr);
      await prisma.platformAuditLog.create({
        data: {
          userId: session,
          event: 'DATABASE_EXPORT_FAILED',
          details: `Database export failed with exit code ${dumpResult.code ?? 'unknown'}${stderr ? `: ${stderr.slice(0, 500)}` : '.'}`,
        },
      }).catch((error) => console.error('[platform operations] export audit failed:', error));
      await cleanup();
      return res.status(502).json({ error: 'Database export failed. No download was created.' });
    }

    await prisma.platformAuditLog.create({
      data: { userId: session, event: 'DATABASE_EXPORT_COMPLETED', details: 'Complete database export finished.' },
    }).catch((error) => console.error('[platform operations] export audit failed:', error));
    res.status(200);
    res.setHeader('Content-Type', 'application/sql');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    const output = await readFile(dumpFile);
    await cleanup();
    res.send(output);
  } catch (error) {
    if (defaultsFile) await unlink(defaultsFile).catch(() => {});
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    console.error('[platform operations] database export setup failed:', error);
    return res.status(500).json({ error: 'Could not prepare database export' });
  }
});

// GET /schoolbase-admin/api/subscription-payments - Get platform subscription payment history
router.get('/subscription-payments', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const limit = parseInt(req.query.limit as string) || 100;
    const page = parseInt(req.query.page as string) || 1;
    const skip = (page - 1) * limit;

    const payments = await prisma.platformPayment.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        amount: true,
        method: true,
        reference: true,
        createdAt: true,
        recordedBy: true,
        note: true,
      },
    });

    const parseNote = (note: string | null) => {
      if (!note) return null;
      try {
        return JSON.parse(note);
      } catch {
        return null;
      }
    };

    const getSchoolNameFromNote = (noteText: string | null) => {
      if (!noteText) return null;
      const schoolNameMatch = noteText.match(/for\s+(.+?)\s*\(/i) || noteText.match(/for\s+(.+?)\s*—/i);
      if (schoolNameMatch?.[1]) {
        return schoolNameMatch[1].trim();
      }
      return null;
    };

    const paymentRecords = payments
      .map((payment: any) => {
        const parsedNote = parseNote(payment.note);
        const isManualSubscription = parsedNote?.source === 'manual-subscription-entry';
        const noteStatus = parsedNote?.paymentStatus?.toUpperCase() || parsedNote?.status?.toUpperCase();
        const noteText = typeof payment.note === 'string' ? payment.note : null;
        const reference = (payment.reference || '').toUpperCase();
        const isTrialLike = !isManualSubscription && (
          reference.startsWith('TRIAL-') ||
          /\btrial\b/i.test(noteText || '') ||
          payment.amount === 0 ||
          payment.method === 'OTHER'
        );
        const hasSuccessfulStatus = noteStatus ? ['COMPLETED', 'SUCCESSFUL', 'SUCCESS', 'PAID', 'ACTIVE'].includes(noteStatus) : false;
        const isRelevantSubscriptionPayment = isManualSubscription || (
          !isTrialLike &&
          parsedNote?.subscription !== false &&
          hasSuccessfulStatus
        );

        return {
          payment,
          parsedNote,
          noteStatus,
          noteText,
          isRelevantSubscriptionPayment,
        };
      })
      .filter((entry) => entry.isRelevantSubscriptionPayment);

    const schoolIds = [...new Set(paymentRecords.flatMap((entry) => {
      const ids = [] as string[];
      if (entry.payment.recordedBy) ids.push(entry.payment.recordedBy);
      if (entry.parsedNote?.schoolId) ids.push(entry.parsedNote.schoolId);
      return ids;
    }).filter(Boolean))];

    const schools = schoolIds.length > 0
      ? await prisma.school.findMany({
          where: { id: { in: schoolIds } },
          select: {
            id: true,
            name: true,
            slug: true,
            email: true,
            country: true,
            currency: true,
            plan: true,
            status: true,
            users: {
              where: { role: 'SCHOOL_ADMIN', isActive: true },
              orderBy: { createdAt: 'asc' },
              take: 1,
              select: { email: true },
            },
          },
        })
      : [];

    const schoolMap = new Map(schools.map((school: any) => [school.id, school]));

    const formattedPayments = await Promise.all(paymentRecords.map(async (entry) => {
      const { payment, parsedNote, noteStatus, noteText } = entry;
      let school = schoolMap.get(payment.recordedBy) || (parsedNote?.schoolId ? schoolMap.get(parsedNote.schoolId) : null);

      if (!school) {
        const schoolName = getSchoolNameFromNote(noteText);
        if (schoolName) {
          const schoolMatch = await prisma.school.findFirst({
            where: {
              OR: [
                { name: { equals: schoolName } },
                { slug: { equals: schoolName } },
              ],
            },
            select: {
              id: true,
              name: true,
              slug: true,
              email: true,
              country: true,
              currency: true,
              plan: true,
              status: true,
              users: {
                where: { role: 'SCHOOL_ADMIN', isActive: true },
                orderBy: { createdAt: 'asc' },
                take: 1,
                select: { email: true },
              },
            },
          });
          school = schoolMatch || null;
        }
      }

      return {
        id: payment.id,
        amount: payment.amount,
        method: payment.method,
        reference: payment.reference,
        createdAt: payment.createdAt,
        schoolId: payment.recordedBy || parsedNote?.schoolId || null,
        schoolName: school?.name || parsedNote?.schoolName || getSchoolNameFromNote(noteText) || 'Unknown school',
        schoolSlug: school?.slug || parsedNote?.schoolSlug || null,
        schoolEmail: school?.email || school?.users?.[0]?.email || parsedNote?.schoolEmail || null,
        schoolCountry: school?.country || parsedNote?.schoolCountry || null,
        plan: parsedNote?.plan || school?.plan || null,
        currency: parsedNote?.currency || school?.currency || 'NGN',
        status: school?.status || parsedNote?.status || null,
        paymentStatus: noteStatus || 'COMPLETED',
        subscriptionApplicationStatus: typeof parsedNote?.subscriptionApplicationStatus === 'string'
          ? parsedNote.subscriptionApplicationStatus
          : null,
        billingIntent: typeof parsedNote?.billingIntent === 'string' ? parsedNote.billingIntent : null,
      };
    }));

    const subscriptionSchools = await prisma.school.findMany({
      where: {
        archivedAt: null,
        plan: { in: ['STARTER', 'GROWTH', 'ENTERPRISE'] },
      },
      orderBy: [{ subscriptionExpiresAt: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        slug: true,
        email: true,
        country: true,
        currency: true,
        plan: true,
        status: true,
        createdAt: true,
        subscriptionExpiresAt: true,
        manualSubscriptionReminderCooldownUntil: true,
        lastManualSubscriptionReminderAt: true,
        lastManualSubscriptionReminderOutcome: true,
        users: {
          where: { role: 'SCHOOL_ADMIN', isActive: true },
          select: { email: true },
        },
      },
    });
    const billingCatalog = await getBillingMarketCatalog(prisma);
    const subscriptionSchoolIds = subscriptionSchools.map((school) => school.id);
    const planAssignmentLogs = subscriptionSchoolIds.length
      ? await prisma.platformAuditLog.findMany({
          where: {
            schoolId: { in: subscriptionSchoolIds },
            action: { in: ['SETPLAN', 'PLAN_ASSIGNED'] },
          },
          orderBy: { createdAt: 'desc' },
          select: { schoolId: true, createdAt: true },
        })
      : [];
    const planAssignedAt = new Map<string, Date>();
    for (const log of planAssignmentLogs) {
      if (log.schoolId && !planAssignedAt.has(log.schoolId)) planAssignedAt.set(log.schoolId, log.createdAt);
    }
    const total = formattedPayments.length;
    const startIndex = (page - 1) * limit;
    const paginatedPayments = formattedPayments.slice(startIndex, startIndex + limit);

    res.json({
      payments: formattedPayments,
      subscriptions: subscriptionSchools.map((school) => ({
        ...school,
        planAssignedAt: planAssignedAt.get(school.id) || null,
        lastManualReminderAt: school.lastManualSubscriptionReminderAt,
        lastManualReminderOutcome: school.lastManualSubscriptionReminderOutcome,
        manualReminderAvailableAt: school.manualSubscriptionReminderCooldownUntil,
        activeSchoolAdminCount: new Set(
          school.users
            .filter((user) => isValidEmail(user.email))
            .map((user) => user.email.trim().toLowerCase()),
        ).size,
        planListPriceMinor: getBillingMarket(school.country)
          ? billingCatalog[getBillingMarket(school.country)!.countryCode].plans[school.plan as 'STARTER' | 'GROWTH' | 'ENTERPRISE'].amountMinor
          : null,
        planPriceCurrency: getBillingMarket(school.country)?.currency || school.currency,
        subscriptionState: school.subscriptionExpiresAt && school.subscriptionExpiresAt < new Date()
          ? 'EXPIRED'
          : school.status,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching subscription payments:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch subscription payments' });
  }
});

router.get('/subscription-payments/:paymentId/receipt', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const receipt = await getSubscriptionReceiptData(req.params.paymentId);
    if (!receipt) return res.status(404).json({ message: 'A confirmed subscription payment receipt was not found.' });

    const pdf = await buildSubscriptionReceiptPdf(receipt);
    await prisma.platformAuditLog.create({
      data: {
        userId: session,
        schoolId: receipt.schoolId,
        event: 'SUBSCRIPTION_RECEIPT_DOWNLOADED',
        category: 'BILLING',
        action: 'DOWNLOAD_RECEIPT',
        outcome: 'SUCCESS',
        resourceType: 'PLATFORM_PAYMENT',
        resourceId: receipt.id,
        summary: `Downloaded payment receipt ${receipt.receiptNumber}`,
        actorRole: 'PLATFORM_ADMIN',
        details: JSON.stringify({ receiptNumber: receipt.receiptNumber }),
      },
    });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="SchoolBase-Receipt-${receipt.receiptNumber}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(Buffer.from(pdf));
  } catch (error) {
    console.error('Failed to generate platform subscription receipt:', error);
    return res.status(500).json({ message: 'Could not generate the subscription receipt.' });
  }
});

router.post('/subscription-payments/:paymentId/receipt/send', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  let auditLogId: string | null = null;
  let receipt: Awaited<ReturnType<typeof getSubscriptionReceiptData>> = null;
  try {
    receipt = await getSubscriptionReceiptData(req.params.paymentId);
    if (!receipt) return res.status(404).json({ message: 'A confirmed subscription payment receipt was not found.' });
    const auditLog = await prisma.platformAuditLog.create({
      data: {
        userId: session,
        schoolId: receipt.schoolId,
        event: 'SUBSCRIPTION_RECEIPT_EMAIL_REQUESTED',
        category: 'BILLING',
        action: 'SEND_RECEIPT',
        outcome: 'PENDING',
        resourceType: 'PLATFORM_PAYMENT',
        resourceId: receipt.id,
        summary: `Requested payment receipt ${receipt.receiptNumber}`,
        actorRole: 'PLATFORM_ADMIN',
        details: JSON.stringify({ receiptNumber: receipt.receiptNumber }),
      },
    });
    auditLogId = auditLog.id;

    const { emailResult } = await sendSubscriptionReceipt(req.params.paymentId);
    await prisma.platformAuditLog.update({
      where: { id: auditLog.id },
      data: {
        event: 'SUBSCRIPTION_RECEIPT_EMAIL_SENT',
        outcome: 'SUCCESS',
        summary: `Sent payment receipt ${receipt.receiptNumber}`,
        details: JSON.stringify({ receiptNumber: receipt.receiptNumber, recipients: emailResult.recipients }),
      },
    });
    return res.json({
      success: true,
      message: `Receipt ${receipt.receiptNumber} was emailed successfully.`,
      recipients: emailResult.recipients,
    });
  } catch (error) {
    console.error('Failed to send platform subscription receipt:', error);
    if (auditLogId && receipt) {
      await prisma.platformAuditLog.update({
        where: { id: auditLogId },
        data: {
          event: 'SUBSCRIPTION_RECEIPT_EMAIL_FAILED',
          outcome: 'FAILURE',
          summary: `Failed to send payment receipt ${receipt.receiptNumber}`,
          details: JSON.stringify({
            receiptNumber: receipt.receiptNumber,
            error: error instanceof Error ? error.message : 'Unknown receipt email error',
          }),
        },
      }).catch((auditError) => console.error('Failed to finalize subscription receipt email audit:', auditError));
    }
    return res.status(502).json({
      message: error instanceof Error ? error.message : 'Could not email the subscription receipt.',
    });
  }
});

// POST /schoolbase-admin/api/subscription-payments - Record a confirmed custom subscription payment
router.post('/subscription-payments', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    let schoolName = typeof req.body?.schoolName === 'string' ? req.body.schoolName.trim() : '';
    const amount = Number(req.body?.amount);
    const currency = typeof req.body?.currency === 'string' ? req.body.currency.trim().toUpperCase() : '';
    const paymentDate = typeof req.body?.paymentDate === 'string' ? req.body.paymentDate.trim() : '';
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';
    const schoolId = typeof req.body?.schoolId === 'string' ? req.body.schoolId.trim() : '';
    const requestedSchoolEmail = typeof req.body?.schoolEmail === 'string' ? req.body.schoolEmail.trim().toLowerCase() : '';
    const requestedPlan = typeof req.body?.plan === 'string' ? req.body.plan.trim().toUpperCase() : 'CUSTOM';
    const plans = ['STARTER', 'GROWTH', 'ENTERPRISE', 'CUSTOM'] as const;
    const plan = plans.find((value) => value === requestedPlan);
    const requestedBillingAction = typeof req.body?.billingAction === 'string'
      ? req.body.billingAction.trim().toUpperCase()
      : 'RECORD_ONLY';
    const billingActions = ['RECORD_ONLY', 'NEW', 'RENEWAL', 'UPGRADE'] as const;
    const billingAction = billingActions.find((value) => value === requestedBillingAction);
    const requestedMethod = typeof req.body?.method === 'string' ? req.body.method.trim().toUpperCase() : 'BANK_TRANSFER';
    const paymentMethods = ['BANK_TRANSFER', 'CASH', 'CARD', 'ONLINE', 'OTHER'] as const;
    const method = paymentMethods.find((value) => value === requestedMethod);

    if (!schoolName || schoolName.length > 160) {
      return res.status(400).json({ message: 'Enter a school name of 160 characters or fewer.' });
    }
    if (!plan) {
      return res.status(400).json({ message: 'Select a valid subscription plan.' });
    }
    if (!billingAction) {
      return res.status(400).json({ message: 'Select a valid subscription action.' });
    }
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100)) || Math.round(amount * 100) > 2147483647) {
      return res.status(400).json({ message: 'Enter a valid payment amount.' });
    }
    if (!/^[A-Z]{3}$/.test(currency)) {
      return res.status(400).json({ message: 'Enter a valid three-letter currency code.' });
    }
    if (paymentDate && !/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
      return res.status(400).json({ message: 'Enter a valid payment date.' });
    }
    if (paymentDate) {
      const parsedPaymentDate = new Date(`${paymentDate}T12:00:00.000Z`);
      if (Number.isNaN(parsedPaymentDate.getTime()) || parsedPaymentDate.toISOString().slice(0, 10) !== paymentDate) {
        return res.status(400).json({ message: 'Enter a valid payment date.' });
      }
    }
    if (!method) {
      return res.status(400).json({ message: 'Select a valid payment method.' });
    }
    if (billingAction !== 'RECORD_ONLY' && !schoolId) {
      return res.status(400).json({ message: 'Link an existing school to apply a payment to its subscription.' });
    }
    if (billingAction !== 'RECORD_ONLY' && plan === 'CUSTOM') {
      return res.status(400).json({ message: 'Choose a configured subscription plan before applying this payment.' });
    }
    if (reference.length > 120) {
      return res.status(400).json({ message: 'Payment reference must be 120 characters or fewer.' });
    }
    if (requestedSchoolEmail && !isValidEmail(requestedSchoolEmail)) {
      return res.status(400).json({ message: 'Enter a valid school receipt email address.' });
    }

    const school = schoolId
      ? await prisma.school.findUnique({
          where: { id: schoolId },
          select: {
            id: true,
            name: true,
            slug: true,
            country: true,
            currency: true,
            email: true,
            plan: true,
            status: true,
            subscriptionExpiresAt: true,
            users: {
              where: { role: 'SCHOOL_ADMIN', isActive: true },
              orderBy: { createdAt: 'asc' },
              take: 1,
              select: { email: true },
            },
          },
        })
      : null;
    if (schoolId && !school) {
      return res.status(404).json({ message: 'The selected school could not be found.' });
    }
    if (school) schoolName = school.name;
    if (billingAction !== 'RECORD_ONLY' && school) {
      const paidPlans = ['STARTER', 'GROWTH', 'ENTERPRISE'];
      const planRanks: Record<string, number> = { STARTER: 1, GROWTH: 2, ENTERPRISE: 3 };
      const currentPlan = paidPlans.includes(school.plan) ? school.plan : null;
      const currentExpiry = school.subscriptionExpiresAt;
      const paymentTime = paymentDate ? new Date(`${paymentDate}T12:00:00.000Z`) : new Date();
      const isActivePaid = Boolean(currentPlan && currentExpiry && currentExpiry.getTime() > Date.now());
      const billingMarket = getBillingMarket(school.country);
      if (!billingMarket || billingMarket.currency !== currency || String(school.currency ?? '').toUpperCase() !== currency) {
        return res.status(409).json({ message: 'The payment currency must match the selected school billing market before applying it.' });
      }
      if (billingAction === 'NEW' && isActivePaid) {
        return res.status(409).json({ message: 'This school already has an active paid subscription. Choose renewal or upgrade instead.' });
      }
      if (billingAction === 'RENEWAL' && (!currentPlan || plan !== currentPlan)) {
        return res.status(409).json({ message: 'A renewal must keep the school’s current paid plan. Use upgrade to change plans.' });
      }
      if (billingAction === 'UPGRADE' && (
        !currentPlan ||
        !currentExpiry ||
        currentExpiry.getTime() <= Date.now() ||
        planRanks[plan!] <= planRanks[currentPlan]
      )) {
        return res.status(409).json({ message: 'An upgrade requires an active paid subscription and a higher plan.' });
      }
      if (paymentTime.getTime() > Date.now()) {
        return res.status(400).json({ message: 'The payment date cannot be in the future when applying a subscription.' });
      }
    }
    if (reference) {
      const existingReference = await prisma.platformPayment.findFirst({
        where: { reference },
        select: { id: true },
      });
      if (existingReference) {
        return res.status(409).json({ message: 'This payment reference is already recorded.' });
      }
    }

    const amountMinor = Math.round(amount * 100);
    const createdAt = paymentDate ? new Date(`${paymentDate}T12:00:00.000Z`) : new Date();
    const noteBase = {
      source: 'manual-subscription-entry',
      paymentStatus: 'COMPLETED',
      status: 'ACTIVE',
      plan,
      schoolId: school?.id,
      schoolName,
      schoolSlug: school?.slug,
      schoolCountry: school?.country,
      schoolEmail: school?.email || school?.users?.[0]?.email || requestedSchoolEmail || null,
      currency,
      expectedAmountMinor: amountMinor,
      recordedByPlatformAdminId: session,
    };
    const transactionResult = await prisma.$transaction(async (transaction) => {
      const currentSchool = billingAction !== 'RECORD_ONLY' && school
        ? await transaction.school.findUnique({
            where: { id: school.id },
            select: { plan: true, subscriptionExpiresAt: true },
          })
        : null;
      if (billingAction !== 'RECORD_ONLY' && (
        !currentSchool ||
        currentSchool.plan !== school?.plan ||
        (currentSchool.subscriptionExpiresAt?.getTime() ?? null) !== (school?.subscriptionExpiresAt?.getTime() ?? null)
      )) {
        return { conflict: true as const };
      }

      const subscriptionExpiresAt = billingAction === 'UPGRADE'
        ? school?.subscriptionExpiresAt ?? null
        : billingAction === 'RENEWAL'
          ? getRenewedExpiry(school?.subscriptionExpiresAt ?? null, createdAt)
          : billingAction === 'NEW'
            ? getRenewedExpiry(null, createdAt)
          : null;
      const note = {
        ...noteBase,
        billingIntent: billingAction === 'RECORD_ONLY' ? undefined : billingAction,
        termDays: billingAction === 'RECORD_ONLY' ? undefined : SUBSCRIPTION_TERM_DAYS,
        previousPlan: billingAction === 'RECORD_ONLY' ? undefined : school?.plan,
        previousExpiry: billingAction === 'RECORD_ONLY' ? undefined : school?.subscriptionExpiresAt?.toISOString() ?? null,
        subscriptionApplied: billingAction !== 'RECORD_ONLY',
        subscriptionApplicationStatus: billingAction === 'RECORD_ONLY' ? 'RECORD_ONLY' : 'APPLIED',
        subscriptionExpiresAt: subscriptionExpiresAt?.toISOString() ?? null,
      };
      const createdPayment = await transaction.platformPayment.create({
        data: {
          amount: amountMinor,
          method,
          reference: reference || null,
          createdAt,
          recordedBy: school?.id || null,
          note: JSON.stringify(note),
        },
      });
      await transaction.platformAuditLog.create({
        data: {
          userId: session,
          schoolId: school?.id || null,
          event: 'SUBSCRIPTION_PAYMENT_RECORDED',
          category: 'BILLING',
          action: 'RECORD_PAYMENT',
          outcome: 'SUCCESS',
          resourceType: 'PLATFORM_PAYMENT',
          resourceId: createdPayment.id,
          summary: billingAction === 'RECORD_ONLY'
            ? `Recorded ${plan} subscription payment for ${schoolName}`
            : `${billingAction} subscription for ${schoolName} after confirmed payment`,
          actorRole: 'PLATFORM_ADMIN',
          details: JSON.stringify({
            amountMinor,
            currency,
            method,
            reference: reference || null,
            paymentDate: createdAt.toISOString(),
            billingAction,
            subscriptionExpiresAt: subscriptionExpiresAt?.toISOString() ?? null,
          }),
        },
      });
      if (billingAction !== 'RECORD_ONLY' && school && subscriptionExpiresAt && plan !== 'CUSTOM') {
        await transaction.school.update({
          where: { id: school.id },
          data: { status: 'ACTIVE', plan, subscriptionExpiresAt },
        });
      }
      return { conflict: false as const, payment: createdPayment, subscriptionExpiresAt };
    });
    if (transactionResult.conflict) {
      return res.status(409).json({ message: 'The school subscription changed while this payment was being recorded. Refresh and retry after reviewing the current subscription.' });
    }
    const payment = transactionResult.payment;
    let receiptEmailStatus: 'SENT' | 'FAILED' | 'NOT_SENT' = 'NOT_SENT';
    let receiptEmailMessage: string | null = null;
    let receiptNumber: string | null = null;
    let receiptRecipients: string[] = [];
    if (billingAction !== 'RECORD_ONLY') {
      try {
        const { receipt, emailResult } = await sendSubscriptionReceipt(payment.id);
        receiptNumber = receipt.receiptNumber;
        receiptRecipients = emailResult.recipients;
        receiptEmailStatus = 'SENT';
      } catch (error) {
        console.error('Subscription payment was applied, but its receipt email failed:', error);
        receiptEmailStatus = 'FAILED';
        receiptEmailMessage = error instanceof Error ? error.message : 'Receipt email delivery failed.';
      }

      if (receiptEmailStatus === 'SENT') {
        await prisma.platformAuditLog.create({
          data: {
            userId: session,
            schoolId: school?.id || null,
            event: 'SUBSCRIPTION_RECEIPT_EMAIL_SENT',
            category: 'BILLING',
            action: 'SEND_RECEIPT',
            outcome: 'SUCCESS',
            resourceType: 'PLATFORM_PAYMENT',
            resourceId: payment.id,
            summary: `Sent payment receipt ${receiptNumber}`,
            actorRole: 'PLATFORM_ADMIN',
            details: JSON.stringify({ receiptNumber, recipients: receiptRecipients }),
          },
        }).catch((auditError) => console.error('Receipt email was sent, but its audit record failed:', auditError));
      } else {
        await prisma.platformAuditLog.create({
          data: {
            userId: session,
            schoolId: school?.id || null,
            event: 'SUBSCRIPTION_RECEIPT_EMAIL_FAILED',
            category: 'BILLING',
            action: 'SEND_RECEIPT',
            outcome: 'FAILURE',
            resourceType: 'PLATFORM_PAYMENT',
            resourceId: payment.id,
            summary: 'Receipt email delivery failed after a confirmed subscription payment',
            actorRole: 'PLATFORM_ADMIN',
            details: JSON.stringify({ error: receiptEmailMessage }),
          },
        }).catch((auditError) => console.error('Failed to audit subscription receipt email failure:', auditError));
      }
    }

    return res.status(201).json({
      payment: {
        id: payment.id,
        amount: payment.amount,
        method: payment.method,
        reference: payment.reference,
        createdAt: payment.createdAt,
        schoolId: school?.id || null,
        schoolName,
        schoolSlug: school?.slug || null,
        schoolEmail: school?.email || school?.users?.[0]?.email || requestedSchoolEmail || null,
        schoolCountry: school?.country || null,
        plan,
        currency,
        status: 'ACTIVE',
        paymentStatus: 'COMPLETED',
      },
      subscriptionApplied: billingAction !== 'RECORD_ONLY',
      subscriptionExpiresAt: transactionResult.subscriptionExpiresAt,
      receiptEmailStatus,
      receiptEmailMessage,
    });
  } catch (error) {
    console.error('Error recording custom subscription payment:', error);
    return res.status(500).json({ message: 'Failed to record the custom subscription payment.' });
  }
});

// GET /schoolbase-admin/api/stats - Get platform dashboard statistics
router.get('/stats', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const [totalSchools, activeSchools, totalUsers, supportRequests, trialSchools] = await Promise.all([
      prisma.school.count(),
      prisma.school.count({ where: { status: 'ACTIVE' } }),
      prisma.user.count({ where: { role: { in: ['SCHOOL_ADMIN', 'BURSAR', 'TEACHER', 'PARENT'] } } }),
      (prisma as any).platformSupportRequest?.count?.() ?? Promise.resolve(0),
      prisma.school.count({ where: { status: 'TRIAL' } }),
    ]);

    res.json({
      totalSchools,
      activeSchools,
      totalUsers,
      supportRequests: supportRequests || 0,
      trialSchools,
      activePercentage: totalSchools > 0 ? Math.round((activeSchools / totalSchools) * 100) : 0,
    });
  } catch (error) {
    console.error('Error fetching platform stats:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch stats' });
  }
});

// GET /schoolbase-admin/api/profile - Get current platform admin profile
router.get('/profile', async (req: Request, res: Response) => {
  const userId = await requirePlatformAdminSession(req, res);
  if (!userId) return;

  try {
    const admin = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
      },
    });

    if (!admin || admin.role !== 'PLATFORM_ADMIN') {
      return res.status(403).json({ message: 'Platform admin session required' });
    }

    res.json({ admin });
  } catch (error) {
    console.error('Error fetching profile:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch profile' });
  }
});

// PATCH /schoolbase-admin/api/profile - Update current platform admin profile
router.patch('/profile', async (req: Request, res: Response) => {
  const userId = await requirePlatformAdminSession(req, res);
  if (!userId) return;

  try {
    const { name, email } = req.body;

    if (!name || !email) {
      return res.status(400).json({ message: 'Name and email are required' });
    }

    const admin = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (!admin || admin.role !== 'PLATFORM_ADMIN') {
      return res.status(403).json({ message: 'Platform admin session required' });
    }

    const updated = await prisma.user.update({
      where: { id: admin.id },
      data: {
        name: String(name).trim(),
        email: String(email).trim(),
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        createdAt: true,
      },
    });

    res.json({ admin: updated });
  } catch (error) {
    console.error('Error updating profile:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to update profile' });
  }
});

// GET /schoolbase-admin/api/settings - Get platform settings
router.get('/settings', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const settings = await getPlatformSettings(prisma);
    const billingMarketPricing = await getBillingMarketCatalog(prisma);
    const flutterwaveConfiguration = {
      secretKeyConfigured: Boolean(process.env.FLUTTERWAVE_SECRET_KEY?.trim()),
      webhookSecretConfigured: Boolean(getFlutterwaveWebhookSecret()),
      frontendUrlConfigured: Boolean(getFlutterwaveFrontendBaseUrl()),
    };
    const flutterwaveConfigured = isFlutterwaveSubscriptionConfigured();
    const billingReadiness = Object.fromEntries(
      (Object.keys(billingMarkets) as BillingMarketCode[]).map((code) => {
        const market = billingMarkets[code];
        const configuration = billingMarketPricing[code];
        const paystackConfigured = Boolean(process.env.PAYSTACK_SECRET_KEY?.trim());
        const providerReady = configuration.provider === 'PAYSTACK'
          ? code === 'NG' && paystackConfigured
          : code !== 'NG' && flutterwaveConfigured;
        const pricing = getMarketPricing(
          market,
          billingMarketPricing,
          paystackConfigured,
          flutterwaveConfigured,
        );
        const blockers: string[] = [];

        if (configuration.pricingStatus !== 'PUBLISHED') blockers.push('Publish approved prices.');
        if (!configuration.checkoutEnabled) blockers.push('Turn on Allow checkout.');
        if (code !== 'NG' && !configuration.providerVerified) blockers.push('Mark merchant setup reviewed.');
        if (configuration.provider === 'PAYSTACK' && code !== 'NG') blockers.push('Paystack checkout is only supported for Nigeria.');
        if (configuration.provider === 'FLUTTERWAVE' && code === 'NG') blockers.push('Flutterwave subscription checkout is not enabled for Nigeria; select Paystack.');
        if (configuration.provider === 'PAYSTACK' && code === 'NG' && !paystackConfigured) blockers.push('PAYSTACK_SECRET_KEY is not available to the backend process.');
        if (configuration.provider === 'FLUTTERWAVE' && code !== 'NG') {
          if (!flutterwaveConfiguration.secretKeyConfigured) blockers.push('FLUTTERWAVE_SECRET_KEY is not available to the backend process.');
          if (!flutterwaveConfiguration.webhookSecretConfigured) blockers.push('FLUTTERWAVE_WEBHOOK_SECRET_HASH or FLUTTERWAVE_WEBHOOK_SECRET is not available to the backend process.');
          if (!flutterwaveConfiguration.frontendUrlConfigured) blockers.push('FRONTEND_URL must be a trusted HTTPS URL.');
        }

        return [code, {
          checkoutAvailable: pricing.checkoutAvailable,
          provider: configuration.provider,
          providerReady,
          blockers,
        }];
      }),
    );
    res.json({
      settings: { ...settings, billingMarketPricing },
      defaults: platformSettingDefaults,
      billingReadiness: {
        markets: billingReadiness,
        flutterwave: flutterwaveConfiguration,
      },
    });
  } catch (error) {
    console.error('Error fetching platform settings:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch settings' });
  }
});

// PATCH /schoolbase-admin/api/settings - Update platform settings
router.patch('/settings', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { settings } = req.body ?? {};
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return res.status(400).json({ message: 'A settings object is required.' });
    }

    const input = settings as Record<string, unknown>;
    const normalizedSettings: Record<string, unknown> = { ...input };
    for (const key of ['signupNotificationRecipients', 'supportNotificationRecipients']) {
      if (key in input) {
        const recipients = normalizeEmailList(input[key]);
        if (recipients.length === 0) {
          return res.status(400).json({ message: `${key} must contain at least one valid email address.` });
        }
        normalizedSettings[key] = recipients;
      }
    }

    if ('paymentPlans' in input) {
      const plans = input.paymentPlans;
      if (!plans || typeof plans !== 'object' || Array.isArray(plans)) {
        return res.status(400).json({ message: 'paymentPlans must be an object.' });
      }
      for (const plan of ['STARTER', 'GROWTH', 'ENTERPRISE']) {
        const config = (plans as Record<string, any>)[plan];
        if (!config || typeof config.label !== 'string' || !config.label.trim() || typeof config.priceLabel !== 'string' || !config.priceLabel.trim() || !Number.isInteger(config.amountMinor) || config.amountMinor < 0 || (config.studentLimit !== null && (!Number.isInteger(config.studentLimit) || config.studentLimit <= 0))) {
          return res.status(400).json({ message: `Invalid ${plan} payment plan configuration.` });
        }
      }
    }

    if ('billingMarketPricing' in input) {
      if (!isValidBillingMarketCatalog(input.billingMarketPricing)) {
        return res.status(400).json({ message: 'billingMarketPricing must contain valid settings for all five supported markets.' });
      }

      normalizedSettings.billingMarketPricing = input.billingMarketPricing;
      const nigeriaPlans = input.billingMarketPricing.NG.plans;
      normalizedSettings.paymentPlans = {
        STARTER: {
          label: nigeriaPlans.STARTER.label,
          priceLabel: nigeriaPlans.STARTER.customPriceLabel || 'Custom pricing',
          amountMinor: nigeriaPlans.STARTER.amountMinor,
          studentLimit: nigeriaPlans.STARTER.studentLimit,
        },
        GROWTH: {
          label: nigeriaPlans.GROWTH.label,
          priceLabel: nigeriaPlans.GROWTH.customPriceLabel || 'Custom pricing',
          amountMinor: nigeriaPlans.GROWTH.amountMinor,
          studentLimit: nigeriaPlans.GROWTH.studentLimit,
        },
        ENTERPRISE: {
          label: nigeriaPlans.ENTERPRISE.label,
          priceLabel: nigeriaPlans.ENTERPRISE.customPriceLabel || 'Custom pricing',
          amountMinor: nigeriaPlans.ENTERPRISE.amountMinor,
          studentLimit: nigeriaPlans.ENTERPRISE.studentLimit,
        },
      };
    }

    if ('competitionFeatures' in input) {
      const features = input.competitionFeatures;
      if (!features || typeof features !== 'object' || Array.isArray(features)) {
        return res.status(400).json({ message: 'competitionFeatures must be an object.' });
      }
      const featureSettings = features as Record<string, unknown>;
      if (Object.keys(featureSettings).some((key) => !competitionFeatureKeys.includes(key as typeof competitionFeatureKeys[number])) ||
          competitionFeatureKeys.some((key) => typeof featureSettings[key] !== 'boolean')) {
        return res.status(400).json({ message: 'competitionFeatures must contain every supported feature key with a boolean value.' });
      }
      if (featureSettings['competition.enabled'] !== true &&
          competitionFeatureKeys.some((key) => key !== 'competition.enabled' && featureSettings[key] === true)) {
        return res.status(400).json({ message: 'Enable the Competition module before enabling individual Competition features.' });
      }
      normalizedSettings.competitionFeatures = normalizeCompetitionFeatures(featureSettings);
    }

    if ('tuitionFinancingEnabled' in input && typeof input.tuitionFinancingEnabled !== 'boolean') {
      return res.status(400).json({ message: 'tuitionFinancingEnabled must be a boolean.' });
    }

    const entries = Object.entries(normalizedSettings);
    await prisma.$transaction(
      entries.map(([key, value]) =>
        prisma.platformSetting.upsert({
          where: { key },
          create: { key, value: serializePlatformSettingValue(value) },
          update: { value: serializePlatformSettingValue(value) },
        })
      )
    );

    await prisma.platformAuditLog.create({
      data: {
        userId: session,
        event: 'PLATFORM_SETTINGS_UPDATED',
        details: `Updated settings: ${entries.map(([key]) => key).join(', ')}`,
      },
    });
    return res.json({ success: true, settings: normalizedSettings });
  } catch (error) {
    console.error('Error updating platform settings:', error);
    return res.status(500).json({ message: (error as Error).message || 'Failed to update settings' });
  }
});

    router.get('/financing', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      try {
        const [enabled, institutions, eventCounts, exceptionEvents, products] = await Promise.all([
          isTuitionFinancingEnabled(prisma),
          prisma.financingInstitution.findMany({
            orderBy: { displayName: 'asc' },
            select: {
              id: true,
              code: true,
              displayName: true,
              integrationMode: true,
              isDemo: true,
              status: true,
              createdAt: true,
              updatedAt: true,
              _count: { select: { applications: true, providerEvents: true } },
            },
          }),
          prisma.financingProviderEvent.groupBy({
            by: ['status'],
            _count: { _all: true },
          }),
          prisma.financingProviderEvent.findMany({
            where: { status: { in: ['REVIEW_REQUIRED', 'FAILED'] } },
            orderBy: { receivedAt: 'desc' },
            take: 30,
            select: {
              id: true,
              externalEventId: true,
              eventType: true,
              applicationReference: true,
              status: true,
              attempts: true,
              lastErrorCode: true,
              receivedAt: true,
              institution: { select: { displayName: true, code: true } },
            },
          }),
          prisma.financingProduct.findMany({
            orderBy: [{ institution: { displayName: 'asc' } }, { displayName: 'asc' }],
            select: {
              id: true,
              institutionId: true,
              code: true,
              displayName: true,
              summary: true,
              eligibilitySummary: true,
              termsSummary: true,
              termsUrl: true,
              termsVersion: true,
              currency: true,
              applicationMode: true,
              applicationUrl: true,
              approvalEvidenceReference: true,
              createdBy: true,
              effectiveAt: true,
              expiresAt: true,
              status: true,
              approvedAt: true,
              approvedBy: true,
              institution: { select: { displayName: true, status: true, integrationMode: true, isDemo: true } },
              _count: { select: { applications: true, schools: true } },
            },
          }),
        ]);

        return res.json({
          enabled,
          institutions,
          products,
          eventCounts: Object.fromEntries(eventCounts.map(({ status, _count }) => [status, _count._all])),
          exceptionEvents,
        });
      } catch (error) {
        console.error('[platform financing] failed to load operations data:', error);
        if ((error as { code?: string })?.code === 'P2021') {
          return res.status(503).json({
            code: 'FINANCING_SCHEMA_NOT_INSTALLED',
            message: 'Tuition financing operations are unavailable until the reviewed financing migration is installed.',
          });
        }
        return res.status(500).json({ message: 'Failed to load tuition financing operations.' });
      }
    });

    router.post('/financing/institutions', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
      const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
      const integrationMode = req.body?.integrationMode;
      if (!/^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(code)) {
        return res.status(400).json({ message: 'Institution code must be 2–64 letters, digits, underscores, or hyphens.' });
      }
      if (!displayName || displayName.length > 191) {
        return res.status(400).json({ message: 'Institution name is required and must be 191 characters or fewer.' });
      }
      if (!['HOSTED', 'API', 'MANUAL'].includes(integrationMode)) {
        return res.status(400).json({ message: 'Integration mode must be HOSTED, API, or MANUAL.' });
      }

      try {
        const institution = await prisma.$transaction(async (transaction) => {
          const created = await transaction.financingInstitution.create({
            data: {
              code,
              displayName,
              integrationMode,
              status: 'SUSPENDED',
            },
            select: { id: true, code: true, displayName: true, integrationMode: true, status: true },
          });
          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: 'TUITION_FINANCING_INSTITUTION_CREATED',
              details: JSON.stringify({
                institutionId: created.id,
                code: created.code,
                integrationMode: created.integrationMode,
                initialStatus: 'SUSPENDED',
              }),
            },
          });
          return created;
        });
        return res.status(201).json({ institution });
      } catch (error) {
        if ((error as { code?: string })?.code === 'P2002') {
          return res.status(409).json({ message: 'An institution with that code already exists.' });
        }
        console.error('[platform financing] failed to create institution:', error);
        if ((error as { code?: string })?.code === 'P2021') {
          return res.status(503).json({
            code: 'FINANCING_SCHEMA_NOT_INSTALLED',
            message: 'Institution management requires the reviewed financing migration.',
          });
        }
        return res.status(500).json({ message: 'Failed to create financing institution.' });
      }
    });

    router.patch('/financing/institutions/:institutionId/status', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      const institutionId = req.params.institutionId.trim();
      const status = req.body?.status;
      if (!institutionId) return res.status(400).json({ message: 'Institution ID is required.' });
      if (status !== 'ACTIVE' && status !== 'SUSPENDED') {
        return res.status(400).json({ message: 'Institution status must be ACTIVE or SUSPENDED.' });
      }

      try {
        const updated = await prisma.$transaction(async (transaction) => {
          const current = await transaction.financingInstitution.findUnique({
            where: { id: institutionId },
            select: { id: true, code: true, displayName: true, status: true },
          });
          if (!current) return null;
          if (current.status === status) return { ...current, unchanged: true };

          const result = await transaction.financingInstitution.updateMany({
            where: { id: institutionId, status: current.status },
            data: { status },
          });
          if (result.count !== 1) throw new Error('Institution status changed concurrently; reload and try again.');
          const suspendedProducts = status === 'SUSPENDED'
            ? await transaction.financingProduct.updateMany({
              where: { institutionId, status: 'ACTIVE' },
              data: { status: 'SUSPENDED' },
            })
            : { count: 0 };

          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: status === 'ACTIVE'
                ? 'TUITION_FINANCING_INSTITUTION_ACTIVATED'
                : 'TUITION_FINANCING_INSTITUTION_SUSPENDED',
              details: JSON.stringify({
                institutionId: current.id,
                code: current.code,
                fromStatus: current.status,
                toStatus: status,
                productsSuspended: suspendedProducts.count,
              }),
            },
          });
          return { ...current, status, unchanged: false };
        });

        if (!updated) return res.status(404).json({ message: 'Financing institution not found.' });
        return res.json({ institution: updated });
      } catch (error) {
        console.error('[platform financing] failed to update institution status:', error);
        if ((error as { code?: string })?.code === 'P2021') {
          return res.status(503).json({
            code: 'FINANCING_SCHEMA_NOT_INSTALLED',
            message: 'Institution management requires the reviewed financing migration.',
          });
        }
        if (error instanceof Error && error.message.includes('changed concurrently')) {
          return res.status(409).json({ message: 'Institution status changed concurrently. Reload and try again.' });
        }
        return res.status(500).json({ message: 'Failed to update financing institution status.' });
      }
    });

    router.post('/financing/products', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      try {
        const input = parseFinancingProductInput(req.body);
        const institution = await prisma.financingInstitution.findUnique({
          where: { id: input.institutionId },
          select: { id: true },
        });
        if (!institution) return res.status(404).json({ message: 'Financing institution not found.' });

        const product = await prisma.$transaction(async (transaction) => {
          const created = await transaction.financingProduct.create({
            data: { ...input, createdBy: session },
            select: { id: true, code: true, displayName: true, status: true },
          });
          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: 'TUITION_FINANCING_PRODUCT_CREATED',
              details: JSON.stringify({ productId: created.id, institutionId: input.institutionId, code: input.code }),
            },
          });
          return created;
        });
        return res.status(201).json({ product });
      } catch (error) {
        if (error instanceof InvalidFinancingProductInputError) {
          return res.status(400).json({ message: error.message });
        }
        if ((error as { code?: string })?.code === 'P2002') {
          return res.status(409).json({ message: 'That product code already exists for this institution.' });
        }
        console.error('[platform financing] failed to create product:', error);
        if (['P2021', 'P2022'].includes((error as { code?: string })?.code ?? '')) {
          return res.status(503).json({ code: 'FINANCING_SCHEMA_NOT_INSTALLED', message: 'Product catalogue migration is not installed.' });
        }
        return res.status(500).json({ message: 'Failed to create financing product.' });
      }
    });

    router.patch('/financing/products/:productId', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      try {
        const input = parseFinancingProductInput(req.body);
        const current = await prisma.financingProduct.findUnique({
          where: { id: req.params.productId },
          select: { id: true, status: true },
        });
        if (!current) return res.status(404).json({ message: 'Financing product not found.' });
        if (!['DRAFT', 'SUSPENDED'].includes(current.status)) {
          return res.status(409).json({ message: 'Suspend the product before editing it.' });
        }
        const institution = await prisma.financingInstitution.findUnique({
          where: { id: input.institutionId },
          select: { id: true },
        });
        if (!institution) return res.status(404).json({ message: 'Financing institution not found.' });

        const product = await prisma.$transaction(async (transaction) => {
          const result = await transaction.financingProduct.updateMany({
            where: { id: current.id, status: current.status },
            data: {
              ...input,
              status: 'DRAFT',
              approvedAt: null,
              approvedBy: null,
              approvalEvidenceReference: null,
              createdBy: session,
            },
          });
          if (result.count !== 1) throw new Error('Product changed concurrently; reload and try again.');
          const updated = await transaction.financingProduct.findUniqueOrThrow({
            where: { id: current.id },
            select: { id: true, code: true, displayName: true, status: true },
          });
          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: 'TUITION_FINANCING_PRODUCT_UPDATED',
              details: JSON.stringify({ productId: updated.id, institutionId: input.institutionId, statusReset: 'DRAFT' }),
            },
          });
          return updated;
        });
        return res.json({ product });
      } catch (error) {
        if (error instanceof InvalidFinancingProductInputError) {
          return res.status(400).json({ message: error.message });
        }
        if ((error as { code?: string })?.code === 'P2002') {
          return res.status(409).json({ message: 'That product code already exists for this institution.' });
        }
        if (error instanceof Error && error.message.includes('changed concurrently')) {
          return res.status(409).json({ message: 'Product changed concurrently. Reload and try again.' });
        }
        console.error('[platform financing] failed to update product:', error);
        return res.status(500).json({ message: 'Failed to update financing product.' });
      }
    });

    router.post('/financing/products/:productId/approve', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;

      const approvalEvidenceReference = typeof req.body?.approvalEvidenceReference === 'string'
        ? req.body.approvalEvidenceReference.trim()
        : '';
      if (req.body?.approvalConfirmed !== true || !approvalEvidenceReference || approvalEvidenceReference.length > 191) {
        return res.status(400).json({ message: 'Confirm the bank approval and provide its reference.' });
      }

      try {
        const current = await prisma.financingProduct.findUnique({
          where: { id: req.params.productId },
          select: { id: true, institutionId: true, status: true, createdBy: true },
        });
        if (!current) return res.status(404).json({ message: 'Financing product not found.' });
        if (current.status !== 'DRAFT' && current.status !== 'SUSPENDED') {
          return res.status(409).json({ message: 'Only draft or suspended products can be approved.' });
        }
        if (!canApproveFinancingProduct(current.createdBy, session)) {
          return res.status(409).json({ message: 'A Platform Admin must approve this product.' });
        }
        const productData = await prisma.financingProduct.findUnique({ where: { id: current.id } });
        if (!productData) return res.status(404).json({ message: 'Financing product not found.' });
        let parsedProduct: ReturnType<typeof parseFinancingProductInput>;
        try {
          parsedProduct = parseFinancingProductInput(productData);
        } catch (error) {
          if (error instanceof InvalidFinancingProductInputError) {
            return res.status(400).json({ message: error.message });
          }
          throw error;
        }
        const approvalBlockers = getFinancingProductApprovalBlockers(
          parsedProduct,
          approvalEvidenceReference,
        );
        if (approvalBlockers.length > 0) {
          return res.status(409).json({ message: approvalBlockers.join(' ') });
        }
        const product = await prisma.$transaction(async (transaction) => {
          const result = await transaction.financingProduct.updateMany({
            where: { id: current.id, status: current.status, updatedAt: productData.updatedAt },
            data: {
              status: 'APPROVED',
              approvedAt: new Date(),
              approvedBy: session,
              approvalEvidenceReference,
            },
          });
          if (result.count !== 1) throw new Error('Product changed concurrently; reload and try again.');
          const updated = await transaction.financingProduct.findUniqueOrThrow({
            where: { id: current.id },
            select: { id: true, code: true, displayName: true, status: true, approvedAt: true },
          });
          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: 'TUITION_FINANCING_PRODUCT_APPROVED',
              details: JSON.stringify({
                productId: updated.id,
                institutionId: current.institutionId,
                approvalEvidenceReference,
              }),
            },
          });
          return updated;
        });
        return res.json({ product });
      } catch (error) {
        if (error instanceof Error && error.message.includes('changed concurrently')) {
          return res.status(409).json({ message: 'Product changed concurrently. Reload and try again.' });
        }
        console.error('[platform financing] failed to approve product:', error);
        return res.status(500).json({ message: 'Failed to approve financing product.' });
      }
    });

    router.patch('/financing/products/:productId/status', async (req: Request, res: Response) => {
      const session = await requirePlatformAdminSession(req, res);
      if (!session) return;
      const status = req.body?.status;
      if (status !== 'ACTIVE' && status !== 'SUSPENDED') {
        return res.status(400).json({ message: 'Product status must be ACTIVE or SUSPENDED.' });
      }

      try {
        const current = await prisma.financingProduct.findUnique({
          where: { id: req.params.productId },
          include: { institution: { select: { status: true, integrationMode: true } } },
        });
        if (!current) return res.status(404).json({ message: 'Financing product not found.' });
        if (status === 'ACTIVE') {
          if (current.status !== 'APPROVED') {
            return res.status(409).json({ message: 'Approve the product before activating it.' });
          }
          if (current.institution.status !== 'ACTIVE') {
            return res.status(409).json({ message: 'Activate the approved institution before its products.' });
          }
          const blockers = getFinancingProductActivationBlockers(
            parseFinancingProductInput(current),
            current.institution.integrationMode,
            current.approvalEvidenceReference,
          );
          if (blockers.length > 0) return res.status(409).json({ message: blockers.join(' ') });
        } else if (current.status !== 'ACTIVE' && current.status !== 'APPROVED') {
          return res.status(409).json({ message: 'Only active or approved products can be suspended.' });
        }

        const product = await prisma.$transaction(async (transaction) => {
          const result = await transaction.financingProduct.updateMany({
            where: { id: current.id, status: current.status },
            data: { status },
          });
          if (result.count !== 1) throw new Error('Product changed concurrently; reload and try again.');
          const updated = await transaction.financingProduct.findUniqueOrThrow({
            where: { id: current.id },
            select: { id: true, code: true, displayName: true, status: true },
          });
          await transaction.platformAuditLog.create({
            data: {
              userId: session,
              event: status === 'ACTIVE' ? 'TUITION_FINANCING_PRODUCT_ACTIVATED' : 'TUITION_FINANCING_PRODUCT_SUSPENDED',
              details: JSON.stringify({ productId: updated.id, institutionId: current.institutionId, status }),
            },
          });
          return updated;
        });
        return res.json({ product });
      } catch (error) {
        if (error instanceof InvalidFinancingProductInputError) {
          return res.status(400).json({ message: error.message });
        }
        if (error instanceof Error && error.message.includes('changed concurrently')) {
          return res.status(409).json({ message: 'Product status changed concurrently. Reload and try again.' });
        }
        console.error('[platform financing] failed to change product status:', error);
        return res.status(500).json({ message: 'Failed to update financing product status.' });
      }
    });

// GET /schoolbase-admin/api/audit-logs - Get recent platform activity
router.get('/audit-logs', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const requestedLimit = parseInt(req.query.limit as string) || 50;
    const limit = Math.min(Math.max(requestedLimit, 10), 200);
    const requestedDays = Number.parseInt(String(req.query.days || '90'), 10);
    const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 365) : 90;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const skip = (page - 1) * limit;
    const fromDate = req.query.from ? new Date(String(req.query.from)) : null;
    const toDate = req.query.to ? new Date(String(req.query.to)) : null;
    if (fromDate && Number.isNaN(fromDate.getTime()) || toDate && Number.isNaN(toDate.getTime()) || fromDate && toDate && fromDate >= toDate) {
      return res.status(400).json({ message: 'A valid audit date range is required.' });
    }
    const search = String(req.query.search || '').trim();
    const schoolId = String(req.query.school || '').trim();
    const action = String(req.query.action || '').trim();
    const events = String(req.query.events || '').split(',').map((event) => event.trim()).filter(Boolean).slice(0, 50);
    const eventPrefixes = String(req.query.eventPrefixes || '').split(',').map((event) => event.trim()).filter(Boolean).slice(0, 50);
    const category = String(req.query.category || '').trim().toUpperCase();
    const outcome = String(req.query.outcome || '').trim().toUpperCase();
    const actor = String(req.query.actor || '').trim();
    const actorRole = String(req.query.actorRole || '').trim().toUpperCase();
    const country = String(req.query.country || '').trim().toUpperCase();
    if (country && !Object.hasOwn(billingMarkets, country)) {
      return res.status(400).json({ message: 'A supported country code is required.' });
    }

    const where: any = {
      createdAt: { gte: fromDate ?? since, ...(toDate ? { lt: toDate } : {}) },
    };
    if (actorRole) where.actorRole = actorRole;
    if (country) {
      where.AND = [...(where.AND ?? []), {
        OR: [
          { user: { is: { countryCode: country } } },
          { school: { is: { country } } },
          { details: { contains: `"countryCode":"${country}"` } },
        ],
      }];
    }
    if (schoolId) where.schoolId = schoolId;
    if (action) where.action = action;
    if (events.length) where.event = { in: events };
    if (eventPrefixes.length) {
      where.AND = [...(where.AND ?? []), { OR: eventPrefixes.map((prefix) => ({ event: { startsWith: prefix } })) }];
    }
    if (category) {
      const legacyCategoryFilters: Record<string, { events?: string[]; paths?: string[] }> = {
        ACCESS: { events: ['IMPERSONATE', 'LOGIN_SUCCESS', 'LOGIN_FAILED'], paths: ['/login', '/logout', '/session', '/auth'] },
        SCHOOL: { events: ['SUSPEND', 'ACTIVATE', 'SCHOOL_SIGNUP_COMPLETED', 'VERIFY', 'VERIFIED'], paths: ['/schools', '/signups', '/verify', '/verification'] },
        STUDENT: { events: ['STUDENT_REGISTERED', 'STUDENTS_IMPORTED'], paths: ['/students', '/pupils'] },
        ACADEMICS: { events: ['RESULTS_PUBLISHED', 'ATTENDANCE_RECORDED'], paths: ['/results', '/assessments', '/subjects', '/classes', '/teachers', '/timetable', '/attendance'] },
        FINANCE: { events: ['PAYMENT_RECORDED'], paths: ['/fees/invoices', '/fees/payments', '/fees/schedules', '/fees/cashbook', '/invoices', '/payments', '/cashbook'] },
        COMMUNICATIONS: { paths: ['/whatsapp', '/emails', '/communications', '/announcements'] },
        MARKETING: { paths: ['/ads', '/campaigns', '/advertisers'] },
        COMPETITION: { paths: ['/competition'] },
        CONFIGURATION: { events: ['UPGRADE', 'SETPLAN', 'SET_PLAN', 'CANCEL'], paths: ['/settings', '/configuration', '/plans', '/subscriptions'] },
      };
      const legacy = legacyCategoryFilters[category];
      const legacyConditions: any[] = [];
      if (legacy?.events?.length) legacyConditions.push({ event: { in: legacy.events } });
      for (const path of legacy?.paths ?? []) legacyConditions.push({ details: { contains: path } });
      where.AND = [...(where.AND ?? []), { OR: [{ category }, ...legacyConditions] }];
    }
    if (outcome) {
      const legacyOutcomeConditions: any[] = [];
      if (outcome === 'SUCCESS') legacyOutcomeConditions.push(
        { event: { contains: 'LOGIN_SUCCESS' } },
        { event: { contains: 'PARENT_LOGIN_SUCCESS' } },
        { details: { contains: 'status: 2' } },
      );
      if (outcome === 'FAILED') legacyOutcomeConditions.push(
        { event: { contains: 'LOGIN_FAILED' } },
        { event: { contains: 'FAILED' } },
        { details: { contains: 'status: 5' } },
      );
      if (outcome === 'REJECTED' || outcome === 'DENIED') legacyOutcomeConditions.push(
        { details: { contains: 'status: 4' } },
      );
      if (outcome === 'REDIRECTED') legacyOutcomeConditions.push({ details: { contains: 'status: 3' } });
      if (outcome === 'NOT_RECORDED') legacyOutcomeConditions.push({ outcome: null }, { outcome: 'UNKNOWN' });
      where.AND = [...(where.AND ?? []), { OR: [
        { outcome },
        ...legacyOutcomeConditions,
      ] }];
    }
    if (actor) where.user = { is: { OR: [{ name: { contains: actor } }, { email: { contains: actor } }] } };
    if (search) {
      where.OR = [
        { event: { contains: search } },
        { action: { contains: search } },
        { summary: { contains: search } },
        { resourceType: { contains: search } },
        { resourceId: { contains: search } },
        { requestId: { contains: search } },
        { details: { contains: search } },
        { user: { is: { name: { contains: search } } } },
        { user: { is: { email: { contains: search } } } },
        { school: { is: { name: { contains: search } } } },
      ];
    }

    const [logs, total] = await Promise.all([
      prisma.platformAuditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        select: {
          id: true,
          event: true,
          category: true,
          action: true,
          outcome: true,
          resourceType: true,
          resourceId: true,
          summary: true,
          actorRole: true,
          requestId: true,
          details: true,
          createdAt: true,
          user: {
            select: {
              name: true,
              email: true,
            },
          },
          school: {
            select: {
              name: true,
            },
          },
        },
      }),
      prisma.platformAuditLog.count({ where }),
    ]);

    res.json({
      logs: logs.map((log: any) => {
        const legacy = normalizeLegacyPlatformAuditEvent(log.event, log.details);
        return {
          id: log.id,
          event: log.event,
          category: log.category || legacy.category,
          action: log.action || legacy.action,
          outcome: inferPlatformAuditOutcome(log.event, log.details, log.outcome),
          resourceType: log.resourceType || legacy.resourceType,
          resourceId: log.resourceId,
          summary: log.summary || legacy.summary,
          actorRole: log.actorRole,
          requestId: log.requestId,
          details: sanitizeLegacyAuditDetails(log.details),
          createdAt: log.createdAt,
          user: log.user,
          school: log.school,
        };
      }),
      pagination: {
        page,
        limit,
        total,
        pages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (error) {
    console.error('Error fetching audit logs:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch activity' });
  }
});

// GET /schoolbase-admin/api/activity-summary - Summarize school activity for operations
router.get('/activity-summary', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const requestedDays = Number.parseInt(String(req.query.days || '30'), 10);
    const days = Number.isFinite(requestedDays) ? Math.min(Math.max(requestedDays, 1), 90) : 30;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const baseWhere = { createdAt: { gte: since } };
    const [schools, eventTotal, recentEvents, verificationEvents, failedEvents, groupedEvents, groupedSchools, groupedDays] = await Promise.all([
      prisma.school.findMany({
        orderBy: { createdAt: 'desc' },
        select: { id: true, name: true, status: true, createdAt: true },
      }),
      prisma.platformAuditLog.count({ where: baseWhere }),
      prisma.platformAuditLog.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } }),
      prisma.platformAuditLog.count({
        where: {
          ...baseWhere,
          OR: [{ event: { contains: 'VERIFY' } }, { details: { contains: 'verify' } }],
        },
      }),
      prisma.platformAuditLog.count({
        where: {
          ...baseWhere,
          OR: [
            { outcome: { in: ['FAILED', 'REJECTED', 'DENIED'] } },
            { event: { contains: 'FAILED' } },
            { details: { contains: 'status: 4' } },
            { details: { contains: 'status: 5' } },
          ],
        },
      }),
      prisma.platformAuditLog.groupBy({
        by: ['action', 'category', 'event', 'summary'],
        where: baseWhere,
        _count: { _all: true },
      }),
      prisma.platformAuditLog.groupBy({
        by: ['schoolId'],
        where: { ...baseWhere, schoolId: { not: null } },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
      prisma.$queryRaw<Array<{ day: Date | string; count: bigint | number }>>`
        SELECT DATE(createdAt) AS day, COUNT(*) AS count
        FROM PlatformAuditLog
        WHERE createdAt >= ${since}
        GROUP BY DATE(createdAt)
        ORDER BY day ASC
      `,
    ]);

    const actionCounts = new Map<string, { category: string; action: string; summary: string; count: number; events: Set<string> }>();
    for (const group of groupedEvents) {
      const legacy = group.action ? null : normalizeLegacyPlatformAuditEvent(group.event, null);
      const action = group.action || legacy!.action;
      const category = (group.category || legacy?.category || 'OPERATIONS').toString();
      const summary = group.summary || legacy?.summary || action;
      const key = `${category}:${action}:${summary}`;
      const current = actionCounts.get(key) || { category, action, summary, count: 0, events: new Set<string>() };
      current.count += group._count._all;
      current.events.add(group.event);
      actionCounts.set(key, current);
    }
    const schoolCounts = new Map(groupedSchools.filter((entry) => entry.schoolId).map((entry) => [entry.schoolId!, {
      count: entry._count._all,
      lastActivity: entry._max.createdAt,
    }]));
    const dailyCounts = new Map(groupedDays.map((entry) => [new Date(entry.day).toISOString().slice(0, 10), Number(entry.count)]));

    const schoolActivity = schools.map((school) => {
      const activity = schoolCounts.get(school.id);
      return {
        id: school.id,
        name: school.name,
        status: school.status,
        createdAt: school.createdAt,
          eventCount: activity?.count || 0,
          lastActivity: activity?.lastActivity || null,
      };
    }).sort((a, b) => {
      if (b.eventCount !== a.eventCount) return b.eventCount - a.eventCount;
      return a.name.localeCompare(b.name);
    });

    const schoolsWithEvents = schoolActivity.filter((school) => school.eventCount > 0).length;
    const schoolsWithoutEvents = schoolActivity.filter((school) => school.eventCount === 0).length;
    const trend = Array.from({ length: days }, (_, index) => {
      const date = new Date(Date.now() - (days - index - 1) * 24 * 60 * 60 * 1000);
      const key = date.toISOString().slice(0, 10);
      return { date: key, count: dailyCounts.get(key) || 0 };
    });

    res.json({
      days,
      since,
      totals: { events: eventTotal, recentEvents, verificationEvents, failedEvents, schools: schools.length, schoolsWithEvents, schoolsWithoutEvents },
      actionBreakdown: Array.from(actionCounts.values())
        .map((item) => ({
          category: item.category,
          action: item.action,
          summary: item.summary,
          count: item.count,
          ...compactAuditEventFilters(Array.from(item.events)),
        }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 50),
      trend,
      schoolActivity,
    });
  } catch (error) {
    console.error('Error building activity summary:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to build activity summary' });
  }
});

// GET /schoolbase-admin/api/schools - Get all schools with pagination and optional filtering
router.get('/schools', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 10;
    const status = req.query.status as string;
    const search = (req.query.search as string) || '';
    const skip = (page - 1) * limit;

    const where: any = {};
    if (status === 'ARCHIVED') {
      where.archivedAt = { not: null };
    } else {
      where.archivedAt = null;
    }
    if (status && ['ACTIVE', 'SUSPENDED', 'TRIAL', 'CANCELLED'].includes(status)) {
      where.status = status;
    }

    if (search.trim()) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
        { country: { contains: search, mode: 'insensitive' } },
        { plan: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [schools, total] = await Promise.all([
      prisma.school.findMany({
        where,
        select: {
          id: true,
          name: true,
          slug: true,
          email: true,
          phone: true,
          status: true,
          archivedAt: true,
          archivedBy: true,
          archiveReason: true,
          archivedPreviousStatus: true,
          plan: true,
          country: true,
          createdAt: true,
          updatedAt: true,
          trialEndsAt: true,
          subscriptionExpiresAt: true,
          logoUrl: true,
          users: {
            where: { role: 'SCHOOL_ADMIN' },
            select: { email: true }
          },
          _count: {
            select: { users: true, pupils: true, classes: true }
          }
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.school.count({ where }),
    ]);

    // Get verification status for all schools - check if admin email has verified OTP
    const verificationMap = new Map<string, boolean>();
    if (schools.length > 0) {
      const adminEmails = schools
        .map((s: any) => s.users[0]?.email)
        .filter(Boolean)
        .map((email: string) => email.trim().toLowerCase());

      if (adminEmails.length > 0) {
        const verifiedOtps = await prisma.signupOtp.findMany({
          where: {
            email: { in: adminEmails },
            verifiedAt: { not: null }
          },
          select: { email: true }
        });

        verifiedOtps.forEach((otp: any) => {
          verificationMap.set((otp.email || '').trim().toLowerCase(), true);
        });
      }
    }

    res.json({
      schools: schools.map((school: any) => ({
        id: school.id,
        name: school.name,
        slug: school.slug,
        email: school.email,
        phone: school.phone,
        status: school.status,
        archivedAt: school.archivedAt,
        archivedBy: school.archivedBy,
        archiveReason: school.archiveReason,
        archivedPreviousStatus: school.archivedPreviousStatus,
        plan: school.plan,
        country: school.country,
        createdAt: school.createdAt,
        updatedAt: school.updatedAt,
        trialEndsAt: school.trialEndsAt,
        subscriptionExpiresAt: school.subscriptionExpiresAt,
        logoUrl: school.logoUrl,
        userCount: school._count.users,
        pupilCount: school._count.pupils,
        classCount: school._count.classes,
        planLimit: getPlanStudentLimit(school.plan),
        isVerified: verificationMap.has(school.users[0]?.email) || false,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching schools:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch schools' });
  }
});

// GET /schoolbase-admin/api/school-insights - Aggregate school configuration and results workflow
router.get('/school-insights', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const page = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(String(req.query.limit || '25'), 10) || 25));
    const search = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';
    const country = typeof req.query.country === 'string' ? req.query.country.trim().toUpperCase() : '';
    const requestedStatus = typeof req.query.status === 'string' ? req.query.status.trim().toUpperCase() : '';
    const validStatuses: SchoolStatus[] = ['PENDING', 'TRIAL', 'ACTIVE', 'SUSPENDED', 'CANCELLED'];

    if (country && country !== 'ALL' && !/^[A-Z]{2}$/.test(country)) {
      return res.status(400).json({ message: 'Country must be a two-letter country code.' });
    }
    if (requestedStatus && requestedStatus !== 'ALL' && !validStatuses.includes(requestedStatus as SchoolStatus)) {
      return res.status(400).json({ message: 'Invalid school status filter.' });
    }

    const where: Prisma.SchoolWhereInput = {
      archivedAt: null,
      ...(country && country !== 'ALL' ? { country } : {}),
      ...(requestedStatus && requestedStatus !== 'ALL' ? { status: requestedStatus as SchoolStatus } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search } },
              { slug: { contains: search } },
              { city: { contains: search } },
            ],
          }
        : {}),
    };
    const skip = (page - 1) * limit;

    const [
      total,
      pupilCount,
      activePupilCount,
      classCount,
      subjectCount,
      guardianCount,
      assessmentCount,
      academicYearCount,
      teacherCount,
      bursarCount,
      staffCount,
      schoolAdminCount,
      websiteEnabledCount,
      admissionsAvailableCount,
      admissionsEnabledCount,
      financingEnabledCount,
      phaseClassGroups,
      assessmentWorkflowByStatus,
      resultWorkflowSummary,
      publishedResultCount,
      schools,
    ] = await Promise.all([
      prisma.school.count({ where }),
      prisma.pupil.count({ where: { school: { is: where } } }),
      prisma.pupil.count({ where: { school: { is: where }, isActive: true } }),
      prisma.class.count({ where: { school: { is: where } } }),
      prisma.subject.count({ where: { school: { is: where } } }),
      prisma.guardian.count({ where: { school: { is: where } } }),
      prisma.assessment.count({ where: { school: { is: where } } }),
      prisma.academicYear.count({ where: { school: { is: where } } }),
      prisma.user.count({ where: { school: { is: where }, role: 'TEACHER', isActive: true } }),
      prisma.user.count({ where: { school: { is: where }, role: 'BURSAR', isActive: true } }),
      prisma.user.count({ where: { school: { is: where }, role: 'STAFF', isActive: true } }),
      prisma.user.count({ where: { school: { is: where }, role: 'SCHOOL_ADMIN', isActive: true } }),
      prisma.school.count({ where: { ...where, websiteEnabled: true } }),
      prisma.school.count({ where: { ...where, admissionsCapabilityEnabled: true } }),
      prisma.school.count({ where: { ...where, admissionsEnabled: true } }),
      prisma.school.count({ where: { ...where, tuitionFinancingParticipationEnabled: true } }),
      prisma.class.groupBy({
        by: ['schoolId', 'phase'],
        where: { school: { is: where } },
      }),
      prisma.assessment.groupBy({
        by: ['status'],
        where: { school: { is: where } },
        _count: { _all: true },
      }),
      prisma.result.aggregate({
        where: { deletedAt: null, assessment: { is: { school: { is: where } } } },
        _count: { _all: true },
        _max: { publishedAt: true },
      }),
      prisma.result.count({
        where: {
          deletedAt: null,
          publishedAt: { not: null },
          assessment: { is: { school: { is: where } } },
        },
      }),
      prisma.school.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
        select: {
          id: true,
          name: true,
          logoUrl: true,
          country: true,
          plan: true,
          status: true,
          currency: true,
          timezone: true,
          termCount: true,
          websiteEnabled: true,
          showPositions: true,
          admissionsCapabilityEnabled: true,
          admissionsEnabled: true,
          tuitionFinancingParticipationEnabled: true,
          _count: {
            select: {
              pupils: true,
              classes: true,
              subjects: true,
              guardians: true,
              assessments: true,
              academicYears: true,
              resultSheets: true,
            },
          },
        },
      }),
    ]);

    const schoolIds = schools.map((school) => school.id);
    const [pageClassPhases, pageAssessmentStatuses, pageAssessments, pageResults, pagePublishedResults, pageActivePupils, pageStaffCounts] = schoolIds.length
      ? await Promise.all([
          prisma.class.groupBy({
            by: ['schoolId', 'phase'],
            where: { schoolId: { in: schoolIds } },
          }),
          prisma.assessment.groupBy({
            by: ['schoolId', 'status'],
            where: { schoolId: { in: schoolIds } },
            _count: { _all: true },
          }),
          prisma.assessment.findMany({
            where: { schoolId: { in: schoolIds } },
            select: { id: true, schoolId: true, status: true },
          }),
          prisma.result.groupBy({
            by: ['assessmentId'],
            where: {
              deletedAt: null,
              assessment: { is: { schoolId: { in: schoolIds } } },
            },
            _count: { _all: true },
            _max: { publishedAt: true },
          }),
          prisma.result.groupBy({
            by: ['assessmentId'],
            where: {
              deletedAt: null,
              publishedAt: { not: null },
              assessment: { is: { schoolId: { in: schoolIds } } },
            },
            _count: { _all: true },
          }),
          prisma.pupil.groupBy({
            by: ['schoolId'],
            where: { schoolId: { in: schoolIds }, isActive: true },
            _count: { _all: true },
          }),
          prisma.user.groupBy({
            by: ['schoolId', 'role'],
            where: {
              schoolId: { in: schoolIds },
              isActive: true,
              role: { in: ['TEACHER', 'BURSAR', 'STAFF', 'SCHOOL_ADMIN'] },
            },
            _count: { _all: true },
          }),
        ])
      : [[], [], [], [], [], [], []];
    const phasesBySchool = new Map<string, string[]>();
    for (const entry of pageClassPhases) {
      phasesBySchool.set(entry.schoolId, [...(phasesBySchool.get(entry.schoolId) || []), entry.phase]);
    }
    const schoolsByPhase = new Map<string, number>();
    for (const entry of phaseClassGroups) {
      schoolsByPhase.set(entry.phase, (schoolsByPhase.get(entry.phase) || 0) + 1);
    }
    type SchoolAssessmentMetric = {
      status: string;
      count: number;
      resultCount: number;
      publishedResultCount: number;
      latestPublishedAt: Date | null;
    };
    const workflowBySchool = new Map<string, Map<string, SchoolAssessmentMetric>>();
    for (const metric of pageAssessmentStatuses) {
      const byStatus = workflowBySchool.get(metric.schoolId) || new Map<string, SchoolAssessmentMetric>();
      byStatus.set(metric.status, {
        status: metric.status,
        count: metric._count._all,
        resultCount: 0,
        publishedResultCount: 0,
        latestPublishedAt: null,
      });
      workflowBySchool.set(metric.schoolId, byStatus);
    }
    const assessmentById = new Map(pageAssessments.map((assessment) => [assessment.id, assessment]));
    const resultMetricsByAssessment = new Map(pageResults.map((metric) => [metric.assessmentId, metric]));
    const publishedResultsByAssessment = new Map(pagePublishedResults.map((metric) => [metric.assessmentId, metric._count._all]));
    for (const assessment of pageAssessments) {
      const resultMetric = resultMetricsByAssessment.get(assessment.id);
      if (!resultMetric) continue;
      const metric = workflowBySchool.get(assessment.schoolId)?.get(assessment.status);
      if (!metric) continue;
      metric.resultCount += resultMetric._count._all;
      metric.publishedResultCount += publishedResultsByAssessment.get(assessment.id) || 0;
      const latestPublishedAt = resultMetric._max.publishedAt;
      if (latestPublishedAt && (!metric.latestPublishedAt || latestPublishedAt > metric.latestPublishedAt)) {
        metric.latestPublishedAt = latestPublishedAt;
      }
    }
    const resultMetricsBySchool = new Map<string, { resultCount: number; publishedResultCount: number; latestPublishedAt: Date | null }>();
    for (const [assessmentId, resultMetric] of resultMetricsByAssessment) {
      const assessment = assessmentById.get(assessmentId);
      if (!assessment) continue;
      const totals = resultMetricsBySchool.get(assessment.schoolId) || {
        resultCount: 0,
        publishedResultCount: 0,
        latestPublishedAt: null,
      };
      totals.resultCount += resultMetric._count._all;
      totals.publishedResultCount += publishedResultsByAssessment.get(assessmentId) || 0;
      const latestPublishedAt = resultMetric._max.publishedAt;
      if (latestPublishedAt && (!totals.latestPublishedAt || latestPublishedAt > totals.latestPublishedAt)) {
        totals.latestPublishedAt = latestPublishedAt;
      }
      resultMetricsBySchool.set(assessment.schoolId, totals);
    }
    const activePupilsBySchool = new Map(pageActivePupils.map((entry) => [entry.schoolId, entry._count._all]));
    const staffBySchool = new Map<string, { teachers: number; bursars: number; staff: number; schoolAdmins: number }>();
    for (const entry of pageStaffCounts) {
      if (!entry.schoolId) continue;
      const counts = staffBySchool.get(entry.schoolId) || { teachers: 0, bursars: 0, staff: 0, schoolAdmins: 0 };
      if (entry.role === 'TEACHER') counts.teachers = entry._count._all;
      if (entry.role === 'BURSAR') counts.bursars = entry._count._all;
      if (entry.role === 'STAFF') counts.staff = entry._count._all;
      if (entry.role === 'SCHOOL_ADMIN') counts.schoolAdmins = entry._count._all;
      staffBySchool.set(entry.schoolId, counts);
    }

    res.json({
      schools: schools.map((school) => ({
        ...school,
        schoolCounts: {
          pupils: school._count.pupils,
          classes: school._count.classes,
          subjects: school._count.subjects,
          guardians: school._count.guardians,
          assessments: school._count.assessments,
          academicYears: school._count.academicYears,
          resultSheets: school._count.resultSheets,
          resultRecords: resultMetricsBySchool.get(school.id)?.resultCount || 0,
          publishedResultRecords: resultMetricsBySchool.get(school.id)?.publishedResultCount || 0,
          activePupils: activePupilsBySchool.get(school.id) || 0,
          ...(staffBySchool.get(school.id) || { teachers: 0, bursars: 0, staff: 0, schoolAdmins: 0 }),
        },
        assessmentCount: school._count.assessments,
        resultRecordCount: resultMetricsBySchool.get(school.id)?.resultCount || 0,
        publishedResultRecordCount: resultMetricsBySchool.get(school.id)?.publishedResultCount || 0,
        phasesInUse: phasesBySchool.get(school.id) || [],
        assessmentWorkflow: [...(workflowBySchool.get(school.id)?.values() || [])],
      })),
      summary: {
        schoolCount: total,
        schoolCommunity: {
          pupils: pupilCount,
          activePupils: activePupilCount,
          teachers: teacherCount,
          bursars: bursarCount,
          staff: staffCount,
          schoolAdmins: schoolAdminCount,
          classes: classCount,
          subjects: subjectCount,
          guardians: guardianCount,
          assessments: assessmentCount,
          academicYears: academicYearCount,
        },
        configuration: {
          websiteEnabled: websiteEnabledCount,
          admissionsAvailable: admissionsAvailableCount,
          admissionsEnabled: admissionsEnabledCount,
          financingEnabled: financingEnabledCount,
        },
        phaseCounts: [...schoolsByPhase].map(([phase, count]) => ({ phase, count })),
        academicWorkflow: {
          assessmentCount,
          resultRecordCount: resultWorkflowSummary._count._all,
          publishedResultRecordCount: publishedResultCount,
          latestPublishedAt: resultWorkflowSummary._max.publishedAt,
          statuses: assessmentWorkflowByStatus.map((entry) => ({
            status: entry.status,
            count: entry._count._all,
          })),
        },
      },
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching school insights:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch school insights' });
  }
});

// GET /schoolbase-admin/api/schools/:schoolId - Get single school detail
router.get('/schools/:schoolId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { schoolId } = req.params;

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        slug: true,
        logoUrl: true,
        country: true,
        email: true,
        phone: true,
        tagline: true,
        address: true,
        city: true,
        plan: true,
        status: true,
        currency: true,
        timezone: true,
        termCount: true,
        websiteEnabled: true,
        showPositions: true,
        admissionsCapabilityEnabled: true,
        admissionsEnabled: true,
        tuitionFinancingParticipationEnabled: true,
        archivedAt: true,
        archivedBy: true,
        archiveReason: true,
        archivedPreviousStatus: true,
        trialEndsAt: true,
        createdAt: true,
        principalName: true,
        principalComment: true,
        stampUrl: true,
        principalSignatureUrl: true,
        _count: {
          select: {
            resultSheets: true,
            assessments: true,
          },
        },
        users: {
          where: { role: 'SCHOOL_ADMIN' },
          select: { email: true }
        },
      },
    });

    if (!school) {
      return res.status(404).json({ message: 'School not found.' });
    }

    const [phaseGroups, assessmentWorkflow, resultWorkflowSummary, publishedResultRecordCount] = await Promise.all([
      prisma.class.groupBy({
        by: ['phase'],
        where: { schoolId },
      }),
      prisma.assessment.groupBy({
        by: ['status'],
        where: { schoolId },
        _count: { _all: true },
      }),
      prisma.result.aggregate({
        where: {
          deletedAt: null,
          publishedAt: { not: null },
          assessment: { is: { schoolId } },
        },
        _count: { _all: true },
        _max: { publishedAt: true },
      }),
      prisma.result.count({
        where: { deletedAt: null, publishedAt: { not: null }, assessment: { is: { schoolId } } },
      }),
    ]);

    const adminEmail = school.users[0]?.email;
    let isVerified = false;

    if (adminEmail) {
      const normalizedEmail = adminEmail.trim().toLowerCase();
      const verifiedOtp = await prisma.signupOtp.findFirst({
        where: {
          email: normalizedEmail,
          verifiedAt: { not: null }
        },
        select: { email: true }
      });

      isVerified = !!verifiedOtp;
    }

    res.json({
      ...school,
      phasesInUse: phaseGroups.map(({ phase }) => phase).sort(),
      academicWorkflow: {
        assessmentCount: school._count.assessments,
        resultRecordCount: resultWorkflowSummary._count._all,
        publishedResultRecordCount,
        latestPublishedAt: resultWorkflowSummary._max.publishedAt,
        statuses: assessmentWorkflow.map((entry) => ({
          status: entry.status,
          count: entry._count._all,
        })),
      },
      isVerified,
    });
  } catch (error) {
    console.error('Error fetching school detail:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch school detail' });
  }
});

// GET /schoolbase-admin/api/email-logs - Get email logs with filtering
router.get('/email-logs', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const emailType = req.query.emailType as string;
    const campaignOnly = req.query.campaignOnly === 'true';
    const limit = parseInt(req.query.limit as string) || 50;
    const page = parseInt(req.query.page as string) || 1;
    const skip = (page - 1) * limit;

    // Valid email types from Prisma enum
    const validEmailTypes = [
      'SIGNUP_VERIFICATION',
      'PASSWORD_RESET',
      'TRIAL_STARTED',
      'PURCHASE_CONFIRMATION',
      'WELCOME',
      'GUARDIAN_REGISTRATION',
      'INVOICE_PAYMENT',
      'SETUP_COMPLETION_REMINDER',
      'GETTING_STARTED',
      'TRIAL_EXPIRY_WARNING',
      'SUBSCRIPTION_EXPIRY_WARNING',
      'ONBOARDING_CHECKLIST',
      'PRODUCT_UPDATE',
      'PRICE_UPDATE',
      'SUBSCRIPTION_THANK_YOU',
      'SUPPORT_UPDATE',
      'ONBOARDING_GUIDANCE',
      'BEST_PRACTICE_TIP',
      'MANUAL_ANNOUNCEMENT',
      'POLICY_UPDATE',
      'ACCOUNT_SECURITY',
      'ACCOUNT_VERIFICATION_SUSPENSION',
    ];

    const where: any = {};
    if (emailType && emailType !== 'ALL') {
      const normalizedEmailType = emailType;
      if (!validEmailTypes.includes(normalizedEmailType)) {
        return res.status(400).json({ 
          message: `Invalid email type: ${emailType}. Valid types are: ${validEmailTypes.join(', ')}`
        });
      }
      where.emailType = normalizedEmailType;
    }
    if (campaignOnly) {
      where.metadata = { contains: '"campaign":true' };
    }

    const [logs, total] = await Promise.all([
      (prisma as any).emailLog.findMany({
        where,
        select: {
          id: true,
          schoolId: true,
          school: { select: { name: true } },
          recipientEmail: true,
          recipientName: true,
          emailType: true,
          subject: true,
          sentAt: true,
          status: true,
        },
        orderBy: { sentAt: 'desc' },
        skip,
        take: limit,
      }),
      (prisma as any).emailLog.count({ where }),
    ]);

    res.json({
      logs: logs.map((log: any) => ({
        ...log,
        schoolName: log.school?.name,
        school: undefined,
      })),
      pagination: {
        page,
        limit,
        total,
        pages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    console.error('Error fetching email logs:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch email logs' });
  }
});

// POST /schoolbase-admin/api/reminders/send-bulk - Send setup reminders to all incomplete schools
router.post('/reminders/send-bulk', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    console.log('📧 Sending bulk setup completion reminders...');
    
    // Find all schools with incomplete setup (those created more than 7 days ago but not all data entered)
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    
    const allSchools = await prisma.school.findMany({
      where: {
        createdAt: { lt: sevenDaysAgo },
      },
      select: {
        id: true,
        name: true,
        email: true,
        users: {
          select: { email: true, name: true, role: true },
          where: { role: 'SCHOOL_ADMIN' },
        },
      },
    });

    const incompleteSchools: Array<typeof allSchools[number]> = [];
    for (const school of allSchools) {
      const checklist = await getSchoolSetupChecklistData(school.id);
      if (!checklist.isComplete) {
        incompleteSchools.push(school);
      }
    }

    console.log(`Found ${incompleteSchools.length} incomplete schools to send reminders to`);

    let sentCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    // Send reminder emails
    for (const school of incompleteSchools) {
      try {
        const admin = school.users[0];
        if (!admin || !admin.email) {
          console.warn(`⚠️ No admin email for school ${school.id}`);
          failedCount++;
          continue;
        }

        const checklist = await getSchoolSetupChecklistData(school.id);

        // Send actual email
        await sendSetupReminderEmail(
          admin.email,
          admin.name || 'School Administrator',
          school.name,
          [],
          checklist.completedItems,
          checklist.missingItems,
          checklist.completionPercentage,
        );

        // Log the successful email send attempt
        await (prisma as any).emailLog.create({
          data: {
            schoolId: school.id,
            recipientEmail: admin.email,
            recipientName: admin.name,
            emailType: 'SETUP_COMPLETION_REMINDER',
            subject: `Complete your SchoolBase setup - ${school.name}`,
            status: 'SENT',
            sentAt: new Date(),
          },
        });

        console.log(`✅ Reminder sent to ${school.name} (${admin.email})`);
        sentCount++;
      } catch (err: any) {
        console.error(`❌ Failed to send reminder to school ${school.id}:`, err);
        errors.push(`${school.name}: ${err.message}`);
        
        // Log the failed email attempt
        try {
          await (prisma as any).emailLog.create({
            data: {
              schoolId: school.id,
              recipientEmail: school.users[0]?.email,
              recipientName: school.users[0]?.name,
              emailType: 'SETUP_COMPLETION_REMINDER',
              subject: `Complete your SchoolBase setup - ${school.name}`,
              status: 'FAILED',
              error: err.message,
              sentAt: new Date(),
            },
          });
        } catch (logErr) {
          console.error('Failed to log email error:', logErr);
        }
        
        failedCount++;
      }
    }

    console.log(`📊 Summary: ${sentCount} sent, ${failedCount} failed`);
    
    res.json({ 
      success: true,
      sentCount, 
      failedCount,
      total: incompleteSchools.length,
      errors: errors.length > 0 ? errors : undefined
    });
  } catch (error: any) {
    console.error('❌ Error sending bulk reminders:', error);
    res.status(500).json({ 
      success: false,
      message: error.message || 'Failed to send reminders' 
    });
  }
});

// POST /schoolbase-admin/api/reminders/send-single - Send setup reminder to specific school
router.post('/reminders/send-single', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { schoolId } = req.body;

    if (!schoolId) {
      return res.status(400).json({ 
        success: false,
        message: 'schoolId is required' 
      });
    }

    console.log(`📧 Sending setup reminder to school ${schoolId}...`);

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        email: true,
        users: {
          select: { email: true, name: true, role: true },
          where: { role: 'SCHOOL_ADMIN' },
        },
      },
    });

    if (!school) {
      return res.status(404).json({ 
        success: false,
        message: 'School not found' 
      });
    }

    const admin = school.users[0];
    if (!admin || !admin.email) {
      return res.status(400).json({ 
        success: false,
        message: 'School admin email not found' 
      });
    }

    try {
      const checklist = await getSchoolSetupChecklistData(school.id);

      if (checklist.isComplete) {
        return res.status(200).json({
          success: false,
          message: 'This school has already completed onboarding. No reminder email was sent.',
        });
      }

      // Send actual email
      await sendSetupReminderEmail(
        admin.email,
        admin.name || 'School Administrator',
        school.name,
        [],
        checklist.completedItems,
        checklist.missingItems,
        checklist.completionPercentage,
      );

      // Log the email send attempt
      await (prisma as any).emailLog.create({
        data: {
          schoolId: school.id,
          recipientEmail: admin.email,
          recipientName: admin.name,
          emailType: 'SETUP_COMPLETION_REMINDER',
          subject: `Complete your SchoolBase setup - ${school.name}`,
          status: 'SENT',
          sentAt: new Date(),
        },
      });

      console.log(`✅ Reminder sent to ${school.name} (${admin.email})`);
      
      res.json({ 
        success: true, 
        message: 'Reminder sent successfully',
        school: {
          id: school.id,
          name: school.name,
          adminEmail: admin.email
        }
      });
    } catch (emailError: any) {
      console.error(`❌ Failed to send email:`, emailError);
      
      // Log the failed attempt
      try {
        await (prisma as any).emailLog.create({
          data: {
            schoolId: school.id,
            recipientEmail: admin.email,
            recipientName: admin.name,
            emailType: 'SETUP_COMPLETION_REMINDER',
            subject: `Complete your SchoolBase setup - ${school.name}`,
            status: 'FAILED',
            error: emailError.message,
            sentAt: new Date(),
          },
        });
      } catch (logErr) {
        console.error('Failed to log email error:', logErr);
      }
      
      throw emailError;
    }
  } catch (error: any) {
    console.error('❌ Error sending reminder:', error);
    res.status(500).json({ 
      success: false,
      message: error.message || 'Failed to send reminder' 
    });
  }
});

// Helper function to get the next plan tier
function getNextPlan(currentPlan: string): string {
  const planProgression: Record<string, string> = {
    'FREE': 'STARTER',
    'STARTER': 'GROWTH',
    'GROWTH': 'ENTERPRISE',
    'ENTERPRISE': 'ENTERPRISE' // Can't upgrade beyond ENTERPRISE
  };
  return planProgression[currentPlan] || currentPlan;
}

function getPlanStudentLimit(plan: string): number | null {
  const limits: Record<string, number | null> = {
    FREE: null,
    STARTER: 150,
    GROWTH: 600,
    ENTERPRISE: null,
  };
  return limits[plan] ?? null;
}

router.post('/schools/:schoolId/subscription-reminders', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  const schoolId = typeof req.params.schoolId === 'string' ? req.params.schoolId.trim() : '';
  if (!schoolId) return res.status(400).json({ message: 'A valid school ID is required.' });

  try {
    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        id: true,
        name: true,
        slug: true,
        plan: true,
        status: true,
        archivedAt: true,
        subscriptionExpiresAt: true,
        manualSubscriptionReminderCooldownUntil: true,
        users: {
          where: { role: 'SCHOOL_ADMIN', isActive: true },
          select: { email: true, name: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!school) return res.status(404).json({ message: 'School not found.' });
    if (school.archivedAt) return res.status(409).json({ message: 'Restore this school before sending a renewal reminder.' });
    if (!['STARTER', 'GROWTH', 'ENTERPRISE'].includes(school.plan) || !school.subscriptionExpiresAt) {
      return res.status(409).json({ message: 'This school does not have an expiring paid subscription to remind.' });
    }
    if (school.status !== 'ACTIVE' && school.status !== 'SUSPENDED') {
      return res.status(409).json({ message: 'A renewal reminder is not available for this subscription status.' });
    }

    const now = new Date();
    const cooldownUntil = school.manualSubscriptionReminderCooldownUntil;
    if (cooldownUntil && cooldownUntil > now) {
      return res.status(429).json({
        message: 'A manual renewal reminder was recently attempted. Please wait until the cooldown ends.',
        retryAt: cooldownUntil.toISOString(),
      });
    }

    const recipients = [...new Map(
      school.users
        .filter((user) => isValidEmail(user.email))
        .map((user) => [user.email.trim().toLowerCase(), {
          email: user.email.trim(),
          name: user.name || 'School Administrator',
        }]),
    ).values()];
    if (recipients.length === 0) {
      await prisma.platformAuditLog.create({
        data: {
          event: 'SCHOOL_SUBSCRIPTION_MANUAL_REMINDER',
          category: 'SUBSCRIPTION',
          action: 'SEND_MANUAL_REMINDER',
          outcome: 'FAILURE',
          resourceType: 'SCHOOL',
          resourceId: school.id,
          summary: `Could not send renewal reminder to ${school.name}`,
          actorRole: 'PLATFORM_ADMIN',
          details: JSON.stringify({ reason: 'No active school administrator has a valid email address.' }),
          schoolId: school.id,
          userId: session,
        },
      });
      return res.status(409).json({ message: 'No active school administrator has a valid email address.' });
    }

    const requestId = randomUUID();
    const stage = `MANUAL_${requestId.replace(/-/g, '').slice(0, 20)}`;
    const expiresAt = school.subscriptionExpiresAt;
    const graceDeadline = new Date(expiresAt.getTime() + SUBSCRIPTION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);
    const nextCooldownUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const deliveryIds = recipients.map(() => randomUUID());
    const audit = await prisma.$transaction(async (tx) => {
      const claim = await tx.school.updateMany({
        where: {
          id: school.id,
          archivedAt: null,
          status: school.status,
          plan: school.plan,
          subscriptionExpiresAt: expiresAt,
          OR: [
            { manualSubscriptionReminderCooldownUntil: null },
            { manualSubscriptionReminderCooldownUntil: { lte: now } },
          ],
        },
        data: {
          manualSubscriptionReminderCooldownUntil: nextCooldownUntil,
          lastManualSubscriptionReminderAt: now,
          lastManualSubscriptionReminderOutcome: 'PENDING',
        },
      });
      if (claim.count !== 1) return null;

      const auditRecord = await tx.platformAuditLog.create({
        data: {
          event: 'SCHOOL_SUBSCRIPTION_MANUAL_REMINDER',
          category: 'SUBSCRIPTION',
          action: 'SEND_MANUAL_REMINDER',
          outcome: 'PENDING',
          resourceType: 'SCHOOL',
          resourceId: school.id,
          summary: `Manual renewal reminder requested for ${school.name}`,
          actorRole: 'PLATFORM_ADMIN',
          requestId,
          details: JSON.stringify({
            requestId,
            subscriptionExpiresAt: expiresAt.toISOString(),
            recipientCount: recipients.length,
            cooldownUntil: nextCooldownUntil.toISOString(),
          }),
          schoolId: school.id,
          userId: session,
        },
      });
      await tx.subscriptionReminderDelivery.createMany({
        data: recipients.map((recipient, index) => ({
          id: deliveryIds[index],
          schoolId: school.id,
          subscriptionExpiresAt: expiresAt,
          stage,
          recipientEmail: recipient.email.trim().toLowerCase(),
          status: 'PROCESSING',
          claimedAt: now,
          createdAt: now,
          updatedAt: now,
        })),
      });
      return auditRecord;
    });

    if (!audit) {
      const latestSchool = await prisma.school.findUnique({
        where: { id: school.id },
        select: { manualSubscriptionReminderCooldownUntil: true },
      });
      if (latestSchool?.manualSubscriptionReminderCooldownUntil && latestSchool.manualSubscriptionReminderCooldownUntil > now) {
        return res.status(429).json({
          message: 'A manual renewal reminder was recently attempted. Please wait until the cooldown ends.',
          retryAt: latestSchool.manualSubscriptionReminderCooldownUntil.toISOString(),
        });
      }
      return res.status(409).json({ message: 'The school subscription changed. Refresh the billing list and try again.' });
    }

    const expiryLabel = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(expiresAt);
    const graceDeadlineLabel = new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(graceDeadline);
    const isInGracePeriod = school.status === 'ACTIVE' &&
      now >= expiresAt &&
      now < graceDeadline;
    const gracePeriodHasEnded = now >= graceDeadline;
    const reminderStatus = school.status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
    const failures: Array<{ email: string; error: string }> = [];
    let sentCount = 0;

    for (const [index, recipient] of recipients.entries()) {
      let deliveryError: string | null = null;
      try {
        await sendSubscriptionManualRenewalReminderEmail(
          recipient.email,
          school.name,
          recipient.name,
          school.plan,
          expiryLabel,
          graceDeadlineLabel,
          reminderStatus,
          isInGracePeriod,
          gracePeriodHasEnded,
        );
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
      }

      if (deliveryError) {
        failures.push({ email: recipient.email, error: deliveryError.slice(0, 500) });
        await prisma.subscriptionReminderDelivery.update({
          where: { id: deliveryIds[index] },
          data: { status: 'FAILED', claimedAt: new Date(), lastError: deliveryError.slice(0, 4000) },
        });
        continue;
      }

      await prisma.subscriptionReminderDelivery.update({
        where: { id: deliveryIds[index] },
        data: { status: 'SENT', sentAt: new Date(), lastError: null },
      });
      sentCount++;
    }

    const outcome = failures.length === 0 ? 'SUCCESS' : sentCount > 0 ? 'PARTIAL_FAILURE' : 'FAILURE';
    const auditDetails = JSON.stringify({
      requestId,
      subscriptionExpiresAt: expiresAt.toISOString(),
      recipientCount: recipients.length,
      sentCount,
      failedCount: failures.length,
      cooldownUntil: nextCooldownUntil.toISOString(),
    });
    await prisma.$transaction([
      prisma.school.update({
        where: { id: school.id },
        data: { lastManualSubscriptionReminderOutcome: outcome },
      }),
      prisma.platformAuditLog.update({
        where: { id: audit.id },
        data: { outcome, details: auditDetails },
      }),
    ]);

    if (sentCount === 0) {
      return res.status(502).json({
        success: false,
        message: 'The reminder could not be delivered to any school administrator. The attempt was recorded; check the audit log before trying again.',
        failedCount: failures.length,
        retryAt: nextCooldownUntil.toISOString(),
        requestId,
      });
    }

    return res.json({
      success: true,
      message: failures.length
        ? `Reminder sent to ${sentCount} administrator${sentCount === 1 ? '' : 's'}; ${failures.length} delivery${failures.length === 1 ? '' : 'ies'} failed.`
        : `Renewal reminder sent to ${sentCount} active school administrator${sentCount === 1 ? '' : 's'}.`,
      sentCount,
      failedCount: failures.length,
      retryAt: nextCooldownUntil.toISOString(),
      requestId,
    });
  } catch (error) {
    console.error(`[platform subscriptions] Manual renewal reminder failed for school ${schoolId}:`, error);
    return res.status(500).json({ message: 'Could not complete the renewal reminder request. Check the school audit history before retrying.' });
  }
});

// PATCH /schoolbase-admin/api/schools - School management actions
router.patch('/schools', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { schoolId, action, plan, days, confirmationSlug, reason } = req.body as {
      schoolId: string;
      action: string;
      plan?: string;
      days?: number;
      expiresAt?: string;
      confirmationSlug?: string;
      reason?: string;
    };

    const school = await prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) {
      return res.status(404).json({ message: 'School not found.' });
    }
    if (school.archivedAt && action !== 'restore') {
      return res.status(409).json({ message: 'Archived schools must be restored before other actions can be performed.' });
    }

    let updateData: Record<string, unknown> = {};
    let auditDetails = '';

    switch (action) {
      case 'archive': {
        if (!confirmationSlug || confirmationSlug.trim() !== school.slug) {
          return res.status(400).json({ message: 'Type the exact school slug to confirm archival.' });
        }
        const archiveReason = String(reason || '').trim();
        if (archiveReason.length < 10 || archiveReason.length > 500) {
          return res.status(400).json({ message: 'Provide an archival reason between 10 and 500 characters.' });
        }
        const archivedAt = new Date();
        const result = await prisma.$transaction(async (tx) => {
          const archived = await tx.school.updateMany({
            where: { id: schoolId, archivedAt: null },
            data: {
              archivedAt,
              archivedBy: session,
              archiveReason,
              archivedPreviousStatus: school.status,
              status: 'SUSPENDED',
            },
          });
          if (archived.count !== 1) throw new Error('School was archived by another request. Refresh and try again.');
          await tx.platformAuditLog.create({
            data: {
              event: 'SCHOOL_ARCHIVED',
              category: 'SCHOOL',
              action: 'ARCHIVE',
              outcome: 'SUCCESS',
              resourceType: 'SCHOOL',
              resourceId: schoolId,
              summary: `Archived school ${school.name}`,
              actorRole: 'PLATFORM_ADMIN',
              details: archiveReason,
              schoolId,
              userId: session,
            },
          });
          return tx.school.findUniqueOrThrow({ where: { id: schoolId } });
        });
        return res.json({ message: 'School archived. Its records are retained and can be restored.', school: result });
      }
      case 'restore': {
        const updated = await prisma.$transaction(async (tx) => {
          const restored = await tx.school.updateMany({
            where: { id: schoolId, archivedAt: { not: null } },
            data: {
              archivedAt: null,
              archivedBy: null,
              archiveReason: null,
              status: 'SUSPENDED',
            },
          });
          if (restored.count !== 1) throw new Error('School is not archived or was restored by another request.');
          await tx.platformAuditLog.create({
            data: {
              event: 'SCHOOL_RESTORED',
              category: 'SCHOOL',
              action: 'RESTORE',
              outcome: 'SUCCESS',
              resourceType: 'SCHOOL',
              resourceId: schoolId,
              summary: `Restored school ${school.name}`,
              actorRole: 'PLATFORM_ADMIN',
              details: 'School access restored by platform administrator.',
              schoolId,
              userId: session,
            },
          });
          return tx.school.findUniqueOrThrow({ where: { id: schoolId } });
        });
        return res.json({ message: 'School restored.', school: updated });
      }
      case 'suspend':
        updateData.status = 'SUSPENDED';
        auditDetails = `Suspended school ${school.name}`;
        break;
      case 'activate':
        updateData.status = 'ACTIVE';
        auditDetails = `Activated school ${school.name}`;
        break;
      case 'upgrade':
        const currentPlan = (school as any).plan;
        const nextPlan = getNextPlan(currentPlan);
        updateData.plan = nextPlan;
        updateData.status = 'ACTIVE';
        auditDetails = `Upgraded ${school.name} from ${currentPlan} to ${nextPlan}`;
        break;
      case 'setPlan':
        const validPlans = ['FREE', 'STARTER', 'GROWTH', 'ENTERPRISE'];
        if (!plan || !validPlans.includes(plan)) {
          return res.status(400).json({ message: 'A valid plan is required.' });
        }
        updateData.plan = plan;
        // Mirror the action modal: selecting any paid plan should activate the school.
        // If choosing FREE, only approve if the account is pending.
        if (plan !== 'FREE') {
          updateData.status = 'ACTIVE';
          auditDetails = `Approved subscription and set plan for ${school.name} to ${plan}`;
        } else if (school.status === 'PENDING') {
          updateData.status = 'ACTIVE';
          auditDetails = `Approved subscription and set plan for ${school.name} to ${plan}`;
        } else {
          auditDetails = `Set plan for ${school.name} to ${plan}`;
        }
        break;
      case 'setExpiry':
        // Set the subscription expiry date manually (ISO date string expected)
        const { expiresAt } = req.body as { expiresAt?: string };
        if (!expiresAt) {
          return res.status(400).json({ message: 'expiresAt is required.' });
        }
        const parsed = new Date(expiresAt);
        if (isNaN(parsed.getTime())) {
          return res.status(400).json({ message: 'Invalid expiresAt date.' });
        }
        updateData.subscriptionExpiresAt = parsed;
        // If setting a paid expiry ensure school is ACTIVE
        if (school.status !== 'ACTIVE') {
          updateData.status = 'ACTIVE';
        }
        auditDetails = `Set subscription expiry for ${school.name} to ${parsed.toISOString()}`;
        break;
      case 'extendTrial':
        if (!days) {
          return res.status(400).json({ message: 'Days are required to extend trial.' });
        }
        updateData.trialEndsAt = (school as any).trialEndsAt
          ? new Date(((school as any).trialEndsAt as Date).getTime() + days * 24 * 60 * 60 * 1000)
          : new Date(Date.now() + days * 24 * 60 * 60 * 1000);
        auditDetails = `Extended trial for ${school.name} by ${days} days`;
        break;
      case 'cancel':
        updateData.status = 'CANCELLED';
        auditDetails = `Cancelled subscription for ${school.name}`;
        break;
      default:
        return res.status(400).json({ message: 'Invalid action.' });
    }

    const updated = await prisma.$transaction(async (transaction) => {
      const changedSchool = await transaction.school.update({
        where: { id: schoolId },
        data: updateData,
      });
      if (action === 'setPlan' && plan && plan !== 'FREE' && plan !== school.plan) {
        await transaction.platformAuditLog.create({
          data: {
            userId: session,
            schoolId,
            event: 'SCHOOL_SUBSCRIPTION_PLAN_ASSIGNED',
            category: 'BILLING',
            action: 'PLAN_ASSIGNED',
            outcome: 'SUCCESS',
            resourceType: 'SCHOOL_SUBSCRIPTION',
            resourceId: schoolId,
            summary: `Assigned ${plan} plan to ${school.name}`,
            actorRole: 'PLATFORM_ADMIN',
            details: JSON.stringify({
              source: 'PLATFORM_ADMIN_ASSIGNMENT',
              previousPlan: school.plan,
              assignedPlan: plan,
              assignedAt: new Date().toISOString(),
              paymentRecorded: false,
            }),
          },
        });
      }
      return changedSchool;
    });

    // Record audit log
    try {
      if (action !== 'setPlan') {
      await (prisma as any).platformAuditLog.create({
        data: {
          action: action.toUpperCase(),
          details: auditDetails,
          schoolId,
        },
      });
      }
    } catch (err) {
      // Ignore audit log errors
    }

    res.json({ message: 'Action completed.', school: updated });
  } catch (error) {
    console.error('School action error:', error);
    res.status(500).json({ message: (error as Error).message || 'Action failed.' });
  }
});

// POST /schoolbase-admin/api/impersonate - Impersonate a school
router.post('/impersonate', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { schoolId } = req.body as { schoolId: string };

    const school = await prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) {
      return res.status(404).json({ message: 'School not found.' });
    }
    if (school.archivedAt) {
      return res.status(409).json({ message: 'Archived schools cannot be impersonated. Restore the school first.' });
    }

    // Create impersonation token (valid for 1 hour)
    const impersonationToken = await new SignJWT({
      schoolId,
      adminId: session,
      purpose: 'IMPERSONATION',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(secret());

    // Record audit log
    try {
      await (prisma as any).platformAuditLog.create({
        data: {
          action: 'IMPERSONATE',
          details: `Impersonated school ${school.name}`,
          schoolId,
          userId: session,
        },
      });
    } catch (err) {
      // Ignore audit log errors
    }

    res.json({
      message: 'Impersonation token created.',
      token: impersonationToken,
      redirectUrl: `/admin?impersonate=${impersonationToken}`,
    });
  } catch (error) {
    console.error('Impersonate error:', error);
    res.status(500).json({ message: (error as Error).message || 'Impersonation failed.' });
  }
});

// POST /schoolbase-admin/api/impersonate/exchange - Exchange impersonation token for a school session token
router.post('/impersonate/exchange', async (req: Request, res: Response) => {
  try {
    const { token } = req.body as { token: string };
    if (!token) {
      return res.status(400).json({ message: 'Impersonation token is required.' });
    }

    const { payload } = await jwtVerify(token, secret());
    const schoolId = (payload as any).schoolId;
    const purpose = (payload as any).purpose;
    const adminId = (payload as any).adminId ?? 'platform-admin';

    if (!schoolId || purpose !== 'IMPERSONATION') {
      return res.status(400).json({ message: 'Invalid impersonation token.' });
    }

    const sessionToken = await new SignJWT({
      userId: adminId,
      role: 'SCHOOL_ADMIN',
      email: `impersonation@schoolbase.local`,
      name: 'Platform Admin Impersonator',
      schoolId,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('7d')
      .sign(secret());

    res.json({
      message: 'Impersonation session created.',
      token: sessionToken,
      schoolId,
    });
  } catch (error) {
    console.error('Impersonation exchange error:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to exchange impersonation token.' });
  }
});

const supportUploadDir = path.join(process.cwd(), 'uploads', 'support');
if (!fs.existsSync(supportUploadDir)) {
  fs.mkdirSync(supportUploadDir, { recursive: true });
}

const supportStorage = multer.diskStorage({
  destination: supportUploadDir,
  filename: (req, file, cb) => {
    const extension = path.extname(file.originalname) || '.bin';
    const uniqueName = `${Date.now()}-${Math.random().toString(36).substring(7)}${extension}`;
    cb(null, uniqueName);
  },
});

const supportUpload = multer({
  storage: supportStorage,
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (req: any, file: any, cb: any) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'image/jpg', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/csv', 'text/plain'];
    if (allowed.includes(file.mimetype) || file.originalname.match(/\.(csv|xlsx|xls|doc|docx|pdf|png|jpg|jpeg|webp|txt)$/i)) {
      cb(null, true);
      return;
    }
    cb(new Error('Unsupported file type. Upload images, PDFs, documents, or CSV files.'));
  },
});

const allowedSupportStatuses = new Set(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const);

function normalizeSupportStatus(value: unknown): 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED' | undefined {
  if (typeof value !== 'string') return undefined;

  const normalized = value.trim().toUpperCase();
  return allowedSupportStatuses.has(normalized as 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED')
    ? (normalized as 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED')
    : undefined;
}

router.get('/support/agents', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const agents = await prisma.user.findMany({
      where: { role: 'PLATFORM_ADMIN' },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
    res.json({ agents });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch support agents' });
  }
});

router.get('/support/tasks', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const tasks = await supportDb.supportTeamTask.findMany({
      orderBy: [{ status: 'asc' }, { dueAt: 'asc' }, { createdAt: 'desc' }],
      include: {
        assignee: { select: { id: true, name: true, email: true } },
        creator: { select: { id: true, name: true, email: true } },
      },
    });
    res.json({ tasks });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch support tasks' });
  }
});

router.post('/support/tasks', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { title, description, priority = 'MEDIUM', assignedTo, dueAt } = req.body as Record<string, string | undefined>;
    if (!title?.trim()) return res.status(400).json({ message: 'Task title is required' });

    const task = await supportDb.supportTeamTask.create({
      data: {
        title: title.trim(),
        description: description?.trim() || null,
        priority: priority || 'MEDIUM',
        assignedTo: assignedTo || null,
        createdBy: session,
        dueAt: dueAt ? new Date(dueAt) : null,
      },
      include: { assignee: { select: { id: true, name: true, email: true } }, creator: { select: { id: true, name: true, email: true } } },
    });
    res.status(201).json({ task });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to create support task' });
  }
});

router.post('/support/requests', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { schoolId, subject, message, priority = 'MEDIUM' } = req.body as {
      schoolId?: string;
      subject?: string;
      message?: string;
      priority?: string;
    };

    if (!schoolId) return res.status(400).json({ message: 'School is required.' });
    if (!subject?.trim()) return res.status(400).json({ message: 'Ticket subject is required.' });
    if (!message?.trim()) return res.status(400).json({ message: 'Ticket details are required.' });

    const normalizedPriority = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(priority || '') ? (priority as 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL') : 'MEDIUM';

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true, email: true, country: true },
    });

    if (!school) return res.status(404).json({ message: 'School not found.' });

    const request = await prisma.$transaction(async (tx) => {
      const countryRepresentative = await chooseCountryRepresentativeForSchool(tx, school.id, 'support');
      const created = await tx.supportRequest.create({
        data: {
          schoolId: school.id,
          assignedCountryRepId: countryRepresentative?.id ?? null,
          createdByUserId: session,
          requesterName: 'SchoolBase Support',
          requesterEmail: null,
          requesterRole: 'PLATFORM_ADMIN',
          subject: subject.trim(),
          message: message.trim(),
          priority: normalizedPriority,
          status: 'OPEN',
          lastMessageAt: new Date(),
        },
      });

      await tx.supportRequestMessage.create({
        data: {
          supportRequestId: created.id,
          senderUserId: session,
          senderRole: 'PLATFORM_ADMIN',
          senderName: 'SchoolBase Support',
          senderEmail: null,
          body: message.trim(),
        },
      });

      return tx.supportRequest.findUniqueOrThrow({
        where: { id: created.id },
        include: {
          messages: { orderBy: { createdAt: 'asc' } },
          school: { select: { id: true, name: true, country: true, email: true } },
        },
      });
    });

    try {
      const { sendSupportRequestNotification } = await import('../services/email.js');
      sendSupportRequestNotification(
        request.id,
        request.subject,
        request.message,
        school.name,
        school.email,
      )
        .then(() => console.log('Platform-created support request notification queued'))
        .catch((err) => console.warn('Platform-created support request notification failed (non-blocking):', err));
    } catch (error) {
      console.warn('Could not import email service for platform-created support request:', error);
    }

    res.status(201).json({
      request: {
        id: request.id,
        subject: request.subject,
        message: request.message,
        response: request.response,
        status: request.status,
        priority: request.priority,
        createdAt: request.createdAt.toISOString(),
        updatedAt: request.updatedAt.toISOString(),
        school: request.school ? {
          id: request.school.id,
          name: request.school.name,
          country: request.school.country,
        } : null,
      },
      message: 'School support ticket created successfully.'
    });
  } catch (error) {
    console.error('Error creating platform support request:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to create school support ticket.' });
  }
});

router.patch('/support/tasks/:taskId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { title, description, status, priority, assignedTo, dueAt } = req.body as Record<string, string | null | undefined>;
    const task = await supportDb.supportTeamTask.update({
      where: { id: req.params.taskId },
      data: {
        ...(title !== undefined ? { title: title?.trim() || undefined } : {}),
        ...(description !== undefined ? { description: description?.trim() || null } : {}),
        ...(status !== undefined ? { status: status || 'OPEN' } : {}),
        ...(priority !== undefined ? { priority: priority || 'MEDIUM' } : {}),
        ...(assignedTo !== undefined ? { assignedTo: assignedTo || null } : {}),
        ...(dueAt !== undefined ? { dueAt: dueAt ? new Date(dueAt) : null } : {}),
      },
      include: { assignee: { select: { id: true, name: true, email: true } }, creator: { select: { id: true, name: true, email: true } } },
    });
    res.json({ task });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to update support task' });
  }
});

router.delete('/support/tasks/:taskId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    await supportDb.supportTeamTask.delete({ where: { id: req.params.taskId } });
    res.json({ message: 'Support task deleted' });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to delete support task' });
  }
});

router.get('/support/requests/:requestId/notes', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const notes = await supportDb.supportInternalNote.findMany({
      where: { supportRequestId: req.params.requestId },
      orderBy: { createdAt: 'asc' },
      include: { author: { select: { id: true, name: true, email: true } } },
    });
    res.json({ notes });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch internal notes' });
  }
});

router.post('/support/requests/:requestId/notes', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
    if (!body) return res.status(400).json({ message: 'Note cannot be empty' });

    const note = await supportDb.supportInternalNote.create({
      data: { supportRequestId: req.params.requestId, authorId: session, body },
      include: { author: { select: { id: true, name: true, email: true } } },
    });
    res.status(201).json({ note });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to create internal note' });
  }
});

router.delete('/support/notes/:noteId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    await supportDb.supportInternalNote.delete({ where: { id: req.params.noteId } });
    res.json({ message: 'Internal note deleted' });
  } catch (error) {
    res.status(500).json({ message: (error as Error).message || 'Failed to delete internal note' });
  }
});

router.post('/support/upload', supportUpload.array('files', 10), async (req: Request, res: Response) => {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    const forwardedProto = String(req.get('x-forwarded-proto') || req.protocol).split(',')[0].trim();
    const publicBaseUrl = process.env.PUBLIC_API_URL || `${forwardedProto === 'https' || process.env.NODE_ENV === 'production' ? 'https' : 'http'}://${req.get('host')}`;
    const attachments = files.map((file: any) => ({
      id: `local-${Date.now()}-${Math.random().toString(36).substring(7)}`,
      fileName: file.filename,
      originalName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      url: `${publicBaseUrl}/uploads/support/${file.filename}`,
    }));

    res.json({ attachments });
  } catch (error) {
    console.error('Error uploading support files:', error);
    res.status(500).json({ error: 'Failed to upload support files' });
  }
});

// GET /schoolbase-admin/api/support - Get all support requests from all schools
router.get('/support', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const supportRequests = await supportDb.supportRequest.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        messages: {
          orderBy: { createdAt: 'asc' },
          include: { attachments: { orderBy: { createdAt: 'asc' } } },
        },
        attachments: { orderBy: { createdAt: 'asc' } },
        school: { select: { id: true, name: true, country: true } }
      },
    });

    res.json({ 
      supportRequests: (supportRequests as any[]).map((request) => {
        const messages = ((request as any).messages || []).map((message: any) => {
          const isSchoolMessage = message.senderRole === 'SCHOOL';
          const normalizedSenderName = typeof message.senderName === 'string' ? message.senderName.trim() : '';
          const senderName = isSchoolMessage
            ? (request.school?.name || normalizedSenderName || 'School')
            : 'SchoolBase Support';

          return {
            id: message.id,
            senderRole: message.senderRole,
            senderName,
            senderEmail: message.senderEmail,
            body: message.body,
            createdAt: message.createdAt.toISOString(),
            attachments: ((message.attachments || []) as any[]).map((attachment: any) => ({
              id: attachment.id,
              fileName: attachment.fileName,
              originalName: attachment.originalName,
              mimeType: attachment.mimeType,
              size: attachment.size,
              url: attachment.url,
              createdAt: attachment.createdAt.toISOString(),
            })),
          };
        });

        if (request.response && !messages.some((message: any) => message.body === request.response)) {
          messages.push({
            id: `${request.id}-response`,
            senderRole: 'PLATFORM_ADMIN',
            senderName: 'SchoolBase Support',
            senderEmail: null,
            body: request.response,
            createdAt: request.updatedAt.toISOString(),
          });
        }

        return {
          id: request.id,
          subject: request.subject,
          message: request.message,
          response: request.response,
          status: request.status,
          priority: request.priority,
          createdAt: request.createdAt.toISOString(),
          updatedAt: request.updatedAt.toISOString(),
          messages,
          attachments: ((request as any).attachments || []).map((attachment: any) => ({
            id: attachment.id,
            fileName: attachment.fileName,
            originalName: attachment.originalName,
            mimeType: attachment.mimeType,
            size: attachment.size,
            url: attachment.url,
            createdAt: attachment.createdAt.toISOString(),
          })),
          school: request.school ? {
            id: request.school.id,
            name: request.school.name,
            country: request.school.country,
          } : null,
        };
      }),
    });
  } catch (error) {
    console.error('Error fetching support requests:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch support requests' });
  }
});

// PATCH /schoolbase-admin/api/support/reply - Send support replies
router.patch('/support/reply', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { requestId, response: responseText, status, attachments = [] } = req.body as {
      requestId: string;
      response?: string;
      status?: string;
      attachments?: Array<{ url: string; fileName?: string; originalName?: string; mimeType?: string; size?: number }>;
    };

    const normalizedStatus = normalizeSupportStatus(status);

    const supportRequest: any = await prisma.supportRequest.findUnique({
      where: { id: requestId },
      include: { school: { select: { id: true, name: true, country: true, email: true } } },
    });

    if (!supportRequest) {
      return res.status(404).json({ message: 'Support request not found.' });
    }

    // Update request with response only when provided and preserve existing response otherwise.
    const updateData: Record<string, unknown> = {};
    if (typeof responseText === 'string' && responseText.trim().length > 0) {
      updateData.response = responseText.trim();
    }
    if (normalizedStatus) {
      updateData.status = normalizedStatus;
    }

    const shouldNotifyStatus = Boolean(normalizedStatus && ['RESOLVED', 'CLOSED'].includes(normalizedStatus) && normalizedStatus !== supportRequest.status);

    const updated: any = await prisma.$transaction(async (tx) => {
      await tx.supportRequest.update({
        where: { id: requestId },
        data: updateData,
      });

      let createdMessage = null;
      if (responseText) {
        createdMessage = await tx.supportRequestMessage.create({
          data: {
            supportRequestId: requestId,
            senderRole: 'PLATFORM_ADMIN',
            senderName: 'SchoolBase Support',
            senderEmail: null,
            body: responseText,
          },
        });

        if (Array.isArray(attachments) && attachments.length > 0) {
          await (tx as any).supportAttachment.createMany({
            data: attachments.map((attachment) => ({
              supportRequestId: requestId,
              supportMessageId: createdMessage!.id,
              fileName: attachment.fileName || 'support-file',
              originalName: attachment.originalName || attachment.fileName || 'support-file',
              mimeType: attachment.mimeType || 'application/octet-stream',
              size: Number(attachment.size || 0),
              url: attachment.url,
            })),
          });
        }
      }

      return (tx as any).supportRequest.findUniqueOrThrow({
        where: { id: requestId },
        include: {
          messages: {
            orderBy: { createdAt: 'asc' },
            include: { attachments: { orderBy: { createdAt: 'asc' } } },
          },
          attachments: { orderBy: { createdAt: 'asc' } },
          school: { select: { id: true, name: true, country: true, email: true } },
        } as any,
      });
    });

    if (responseText && responseText.trim().length > 0) {
      try {
        const { sendSupportFollowupNotification } = await import('../services/email.js');
        sendSupportFollowupNotification(
          updated.id,
          responseText.trim(),
          updated.school?.name || supportRequest.school?.name,
          updated.school?.email || supportRequest.school?.email,
        )
          .then(() => console.log('Support followup notification queued'))
          .catch((err) => console.warn('Support followup notification failed (non-blocking):', err));
      } catch (err) {
        console.warn('Could not import email service for support followup notification:', err);
      }
    }

    if (shouldNotifyStatus) {
      try {
        const { sendSupportStatusUpdateNotification } = await import('../services/email.js');
        const statusMessage = typeof responseText === 'string' && responseText.trim().length > 0
          ? responseText.trim()
          : `Your support request has been marked as ${normalizedStatus?.toLowerCase() || 'updated'}.`;
        sendSupportStatusUpdateNotification(
          updated.id,
          normalizedStatus || updated.status,
          updated.subject,
          statusMessage,
          updated.school?.name || supportRequest.school?.name,
          updated.school?.email || supportRequest.school?.email,
        )
          .then(() => console.log('Support status notification queued'))
          .catch((err) => console.warn('Support status notification failed (non-blocking):', err));
      } catch (err) {
        console.warn('Could not import email service for support status notification:', err);
      }
    }

    const messages = ((updated as any).messages || []).map((message: any) => {
      const isSchoolMessage = message.senderRole === 'SCHOOL';
      const normalizedSenderName = typeof message.senderName === 'string' ? message.senderName.trim() : '';
      const senderName = isSchoolMessage
        ? (updated.school?.name || normalizedSenderName || 'School')
        : 'SchoolBase Support';

      return {
        id: message.id,
        senderRole: message.senderRole,
        senderName,
        senderEmail: message.senderEmail,
        body: message.body,
        createdAt: message.createdAt.toISOString(),
        attachments: ((message.attachments || []) as any[]).map((attachment: any) => ({
          id: attachment.id,
          fileName: attachment.fileName,
          originalName: attachment.originalName,
          mimeType: attachment.mimeType,
          size: attachment.size,
          url: attachment.url,
          createdAt: attachment.createdAt.toISOString(),
        })),
      };
    });

    if (updated.response && !messages.some((message: any) => message.body === updated.response)) {
      messages.push({
        id: `${updated.id}-response`,
        senderRole: 'PLATFORM_ADMIN',
        senderName: 'SchoolBase Support',
        senderEmail: null,
        body: updated.response,
        createdAt: updated.updatedAt.toISOString(),
      });
    }

    // Return in the same format as the GET endpoint
    res.json({ 
      message: 'Reply sent.',
      supportRequest: {
        id: updated.id,
        subject: updated.subject,
        message: updated.message,
        response: updated.response,
        status: updated.status,
        priority: updated.priority,
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
        messages,
        attachments: ((updated as any).attachments || []).map((attachment: any) => ({
          id: attachment.id,
          fileName: attachment.fileName,
          originalName: attachment.originalName,
          mimeType: attachment.mimeType,
          size: attachment.size,
          url: attachment.url,
          createdAt: attachment.createdAt.toISOString(),
        })),
        school: updated.school,
      }
    });
  } catch (error) {
    console.error('Support reply error:', error);
    res.status(500).json({ message: (error as Error).message || 'Reply failed.' });
  }
});

// GET /schoolbase-admin/api/videos - Get all video tutorials
router.get('/videos', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const videos = await prisma.videoTutorial.findMany({
      orderBy: [{ featured: 'desc' }, { createdAt: 'desc' }],
    });

    res.json({
      videos: videos.map((video: any) => ({
        id: video.id,
        title: video.title,
        description: video.description,
        videoUrl: video.videoUrl,
        isSelfHosted: isSelfHostedVideoUrl(video.videoUrl),
        category: video.category,
        featured: video.featured,
        createdAt: video.createdAt,
        updatedAt: video.updatedAt,
      })),
    });
  } catch (error) {
    console.error('Error fetching videos:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to fetch videos' });
  }
});

// GET /schoolbase-admin/api/videos/:videoId - Get a specific video tutorial
router.get('/videos/:videoId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { videoId } = req.params;

    const video = await prisma.videoTutorial.findUnique({
      where: { id: videoId },
    });

    if (!video) {
      return res.status(404).json({ message: 'Video not found' });
    }

    res.json({ video });
  } catch (error) {
    console.error('Error fetching video:', error);
    res.status(500).json({ message: 'Failed to fetch video' });
  }
});

// POST /schoolbase-admin/api/videos - Create new video tutorial
router.post('/videos', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;
  try {
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const description = typeof req.body.description === 'string' ? req.body.description.trim() : '';
    const category = typeof req.body.category === 'string' ? req.body.category.trim() : '';
    const videoUrl = normalizeYouTubeVideoUrl(req.body.videoUrl);
    const featured = req.body.featured === true || req.body.featured === 'true';

    if (!title || title.length > 160) return res.status(400).json({ message: 'Enter a video title up to 160 characters.' });
    if (description.length > 5000) return res.status(400).json({ message: 'Description must be 5,000 characters or fewer.' });
    if (!category || category.length > 80) return res.status(400).json({ message: 'Choose a category up to 80 characters.' });
    if (!videoUrl) return res.status(400).json({ message: 'Enter a valid YouTube video link.' });

    const video = await prisma.videoTutorial.create({
      data: { title, description, category, featured, videoUrl },
    });
    return res.status(201).json({ videoId: video.id, video: { ...video, isSelfHosted: false } });
  } catch (error) {
    console.error('Error creating video tutorial:', error);
    return res.status(500).json({ message: 'Failed to save video tutorial.' });
  }
});

// PATCH /schoolbase-admin/api/videos/:videoId - Update video tutorial
router.patch('/videos/:videoId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { videoId } = req.params;
    const { title, description, videoUrl, category, featured } = req.body;

    if (!videoId) {
      return res.status(400).json({ message: 'Video ID is required' });
    }
    const existing = await prisma.videoTutorial.findUnique({ where: { id: videoId } });
    if (!existing) return res.status(404).json({ message: 'Video not found.' });

    let normalizedVideoUrl: string | undefined;
    if (videoUrl !== undefined) {
      normalizedVideoUrl = normalizeYouTubeVideoUrl(videoUrl) ?? undefined;
      if (!normalizedVideoUrl && videoUrl !== existing.videoUrl) {
        return res.status(400).json({ message: 'Enter a valid YouTube video link.' });
      }
    }

    const video = await prisma.videoTutorial.update({
      where: { id: videoId },
      data: {
        ...(title && { title }),
        ...(description !== undefined && { description }),
        ...(category && { category }),
        ...(featured !== undefined && { featured }),
        ...(normalizedVideoUrl && { videoUrl: normalizedVideoUrl }),
      },
    });

    res.json(video);
  } catch (error) {
    console.error('Error updating video:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to update video' });
  }
});

// DELETE /schoolbase-admin/api/videos/:videoId - Delete video tutorial
router.delete('/videos/:videoId', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { videoId } = req.params;

    if (!videoId) {
      return res.status(400).json({ message: 'Video ID is required' });
    }

    const existing = await prisma.videoTutorial.findUnique({ where: { id: videoId } });
    if (!existing) return res.status(404).json({ message: 'Video not found' });

    await prisma.videoTutorial.delete({
      where: { id: videoId },
    });
    await removeSelfHostedVideoFile(existing.videoUrl).catch((error) => {
      console.error('Failed to remove deleted tutorial media:', error instanceof Error ? error.name : 'UnknownError');
    });

    res.json({ success: true, message: 'Video deleted successfully' });
  } catch (error) {
    console.error('Error deleting video:', error);
    res.status(500).json({ message: (error as Error).message || 'Failed to delete video' });
  }
});

// POST /schoolbase-admin/api/campaigns/send - Send a campaign to manually entered recipients
router.post('/campaigns/send', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { recipients, emailType, subject, body } = req.body as {
      recipients?: unknown;
      emailType?: string;
      subject?: string;
      body?: string;
    };

    const MAX_RECIPIENTS = 100;
    const allowedEmailTypes = new Set([
      'CONSULTANT_PARTNERSHIP', 'SCHOOL_PARTNERSHIP_INTRODUCTION', 'PARTNERSHIP_FOLLOW_UP',
      'PRODUCT_UPDATE', 'PRICE_UPDATE', 'SUBSCRIPTION_THANK_YOU', 'SUPPORT_UPDATE',
      'ONBOARDING_GUIDANCE', 'BEST_PRACTICE_TIP', 'MANUAL_ANNOUNCEMENT',
      'POLICY_UPDATE', 'ACCOUNT_SECURITY', 'ACCOUNT_VERIFICATION_SUSPENSION',
    ]);
    const isValidEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

    if (!Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ message: 'At least one recipient email is required.' });
    }
    if (recipients.length > MAX_RECIPIENTS) {
      return res.status(400).json({ message: `A campaign can contain at most ${MAX_RECIPIENTS} recipients.` });
    }
    if (!emailType || !allowedEmailTypes.has(emailType)) {
      return res.status(400).json({ message: 'A valid campaign template is required.' });
    }
    if (!subject?.trim() || !body?.trim()) {
      return res.status(400).json({ message: 'Subject and body are required.' });
    }

    const normalizedRecipients = Array.from(new Set(
      recipients
        .filter((recipient): recipient is string => typeof recipient === 'string')
        .map((recipient) => recipient.trim().toLowerCase())
        .filter(Boolean),
    ));
    const invalidRecipients = normalizedRecipients.filter((recipient) => !isValidEmail(recipient));
    if (invalidRecipients.length > 0) {
      return res.status(400).json({ message: `Invalid email address(es): ${invalidRecipients.join(', ')}` });
    }

    const { sendCampaignEmail } = await import('../services/email.js');
    const sent: string[] = [];
    const failed: { email: string; error: string }[] = [];

    for (const recipient of normalizedRecipients) {
      try {
        await sendCampaignEmail(recipient, emailType, subject.trim(), body.trim());
        sent.push(recipient);
        await (prisma as any).emailLog.create({
          data: { recipientEmail: recipient, recipientName: null, emailType, subject: subject.trim(), sentAt: new Date(), status: 'SENT', metadata: JSON.stringify({ campaign: true }) },
        }).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Email delivery failed';
        failed.push({ email: recipient, error: message });
        await (prisma as any).emailLog.create({
          data: { recipientEmail: recipient, recipientName: null, emailType, subject: subject.trim(), sentAt: new Date(), status: 'FAILED', error: message, metadata: JSON.stringify({ campaign: true }) },
        }).catch(() => {});
      }
    }

    return res.json({ success: failed.length === 0, sent, failed, sentCount: sent.length, failedCount: failed.length, total: normalizedRecipients.length });
  } catch (error) {
    console.error('Error sending campaign:', error);
    return res.status(500).json({ message: error instanceof Error ? error.message : 'Failed to send campaign' });
  }
});

// POST /schoolbase-admin/api/emails/send - Send platform communication emails
router.post('/emails/send', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { targetType, selectedSchoolId, selectedSegment, emailType, subject, body } = req.body as {
      targetType: 'school' | 'segment';
      selectedSchoolId?: string;
      selectedSegment?: string;
      emailType: string;
      subject: string;
      body: string;
    };

    // Validate required fields
    if (!emailType || !subject || !body) {
      return res.status(400).json({ message: 'Email type, subject, and body are required.' });
    }

    let schools: any[] = [];

    // Get schools based on target type
    if (targetType === 'school') {
      if (!selectedSchoolId) {
        return res.status(400).json({ message: 'School ID is required for single school target.' });
      }
      schools = await prisma.school.findMany({
        where: { id: selectedSchoolId },
        include: {
          users: {
            where: { role: 'SCHOOL_ADMIN' },
            select: { email: true, name: true },
          },
        },
      });
    } else if (targetType === 'segment') {
      const where: any = {};
      
      if (selectedSegment === 'active') {
        where.status = 'ACTIVE';
      } else if (selectedSegment === 'trial') {
        where.status = 'TRIAL';
      } else if (selectedSegment === 'new') {
        // New schools in the last 7 days
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        where.createdAt = { gte: sevenDaysAgo };
      }
      // 'all' segment has no where clause

      schools = await prisma.school.findMany({
        where,
        include: {
          users: {
            where: { role: 'SCHOOL_ADMIN' },
            select: { email: true, name: true },
          },
        },
      });
    }

    if (schools.length === 0) {
      return res.status(400).json({ message: 'No schools found matching the selection criteria.' });
    }

    // Send emails
    const { sendPlatformCommunicationEmail } = await import('../services/email.js');
    
    let sentCount = 0;
    let skippedCount = 0;

    for (const school of schools) {
      const adminUser = school.users[0];
      if (!adminUser?.email) {
        skippedCount++;
        continue;
      }

      try {
        await sendPlatformCommunicationEmail(
          adminUser.email,
          adminUser.name || 'School Admin',
          school.name,
          emailType,
          subject,
          body
        );

        // Log email sent
        await (prisma as any).emailLog.create({
          data: {
            schoolId: school.id,
            recipientEmail: adminUser.email,
            recipientName: adminUser.name,
            emailType,
            subject,
            sentAt: new Date(),
            status: 'SENT',
          },
        }).catch(() => {}); // Ignore logging errors

        sentCount++;
      } catch (err) {
        skippedCount++;
        console.error(`Failed to send email to ${adminUser.email}:`, err);
        
        // Log failed email
        await (prisma as any).emailLog.create({
          data: {
            schoolId: school.id,
            recipientEmail: adminUser.email,
            recipientName: adminUser.name,
            emailType,
            subject,
            sentAt: new Date(),
            status: 'FAILED',
            error: (err as Error).message,
          },
        }).catch(() => {}); // Ignore logging errors
      }
    }

    res.json({
      success: true,
      sentCount,
      skippedCount,
      total: schools.length,
    });
  } catch (error: any) {
    console.error('❌ Error sending platform emails:', error);
    res.status(500).json({ 
      message: error.message || 'Failed to send emails'
    });
  }
});

export default router;

// --- Pending signup management (platform admin) ---
// GET /schoolbase-admin/api/signups/pending - list pending signup OTP entries
router.get('/signups/pending', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const parsedLimit = Number.parseInt(String(req.query.limit ?? '50'), 10);
    const parsedPage = Number.parseInt(String(req.query.page ?? '1'), 10);
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 50;
    const page = Number.isFinite(parsedPage) ? Math.max(parsedPage, 1) : 1;
    const skip = (page - 1) * limit;
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
    const status = req.query.status === 'active' || req.query.status === 'expired' ? req.query.status : 'all';

    const now = new Date();
    const searchWhere = {
      verifiedAt: null,
      ...(query ? {
        OR: [
          { schoolName: { contains: query } },
          { adminName: { contains: query } },
          { email: { contains: query } },
          { phone: { contains: query } },
          { country: { contains: query } },
        ],
      } : {}),
    };
    const where = {
      ...searchWhere,
      ...(status === 'active' ? { expiresAt: { gt: now } } : {}),
      ...(status === 'expired' ? { expiresAt: { lte: now } } : {}),
    };
    const [items, total, pendingCount, activeCount, expiredCount, attemptAggregate] = await Promise.all([
      prisma.signupOtp.findMany({
        where,
        select: {
          id: true,
          email: true,
          schoolName: true,
          slug: true,
          adminName: true,
          phone: true,
          country: true,
          attempts: true,
          expiresAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.signupOtp.count({ where }),
      prisma.signupOtp.count({ where: searchWhere }),
      prisma.signupOtp.count({ where: { ...searchWhere, expiresAt: { gt: now } } }),
      prisma.signupOtp.count({ where: { ...searchWhere, expiresAt: { lte: now } } }),
      prisma.signupOtp.aggregate({ where: searchWhere, _sum: { attempts: true } }),
    ]);

    const signups = items.map((item) => ({
      ...item,
      isExpired: item.expiresAt.getTime() <= now.getTime(),
    }));

    res.json({
      success: true,
      signups,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      summary: { pendingCount, activeCount, expiredCount, failedOtpAttempts: attemptAggregate._sum.attempts ?? 0 },
      refreshedAt: now.toISOString(),
    });
  } catch (err) {
    console.error('Error listing pending signups:', err);
    res.status(500).json({ message: 'Failed to list pending signups', details: String(err) });
  }
});

// POST /schoolbase-admin/api/signups/remind - follow up on incomplete signups
router.post('/signups/remind', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const requestedEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : null;
    const pendingSignups = await prisma.signupOtp.findMany({
      where: { verifiedAt: null, ...(requestedEmail ? { email: requestedEmail } : {}) },
      select: { email: true, schoolName: true, adminName: true },
    });

    if (requestedEmail && pendingSignups.length === 0) {
      return res.status(404).json({ message: 'Pending signup not found or already verified' });
    }

    const results: Array<{ email: string; status: 'sent' | 'not-found' | 'conflict' | 'delivery-failed' | 'cooldown' }> = [];
    const reminderRequestId = typeof req.headers['x-request-id'] === 'string'
      ? req.headers['x-request-id'].slice(0, 191)
      : randomUUID();
    for (const signup of pendingSignups) {
      const result = await attemptAndAuditSignupReminder({
        actorUserId: session,
        email: signup.email,
        requestId: reminderRequestId,
        auditSecret: Buffer.from(getSessionSecret()).toString('base64url'),
        isCoolingDown: () => allowPendingSignupReminder(signup.email).then((allowed) => !allowed),
        sendReminder: () => sendPendingSignupReminder(signup.email),
        writeAudit: (event) => prisma.platformAuditLog.create({ data: event }).then(() => undefined),
      });
      if (!result.auditRecorded) {
        console.error(`Failed to persist pending signup reminder audit for request ${reminderRequestId}`);
      }
      results.push({ email: signup.email, status: result.outcome });
    }

    if (requestedEmail && results[0]?.status === 'cooldown') {
      return res.status(429).json({ message: 'A reminder was already attempted recently. Please wait 10 minutes before trying again.' });
    }

    const sentCount = results.filter((result) => result.status === 'sent').length;
    const failedCount = results.length - sentCount;
    return res.json({
      success: failedCount === 0,
      sentCount,
      failedCount,
      total: pendingSignups.length,
      results,
    });
  } catch (error: any) {
    console.error('Error sending pending signup reminders:', error);
    return res.status(500).json({ message: error.message || 'Failed to send pending signup reminders' });
  }
});

// POST /schoolbase-admin/api/signups/approve - Manual signup approval is disabled by policy.
// The approved default is that a pending signup cannot become a real school until email ownership is verified.
router.post('/signups/approve', async (req: Request, res: Response) => {
  const session = await requirePlatformAdminSession(req, res);
  if (!session) return;

  try {
    const { email } = req.body as { email?: string };
    if (!email) return res.status(400).json({ message: 'email is required' });

    const normalizedEmail = String(email).trim().toLowerCase();
    const otpEntry = await prisma.signupOtp.findUnique({ where: { email: normalizedEmail } });
    if (!otpEntry) return res.status(404).json({ message: 'Pending signup not found' });
    if (otpEntry.verifiedAt) return res.status(400).json({ message: 'Signup already verified' });

    const blockedMessage = 'Manual signup approval is disabled until product and security approve the email-ownership policy. Please resend the verification email or contact support.';

    try {
      const actorExists = await prisma.user.findUnique({
        where: { id: session },
        select: { id: true },
      });

      await (prisma as any).platformAuditLog.create({
        data: {
          event: 'MANUAL_SIGNUP_APPROVAL_BLOCKED',
          category: 'SCHOOL',
          action: 'MANUAL_APPROVAL_BLOCKED',
          outcome: 'BLOCKED',
          resourceType: 'SIGNUP_OTP',
          resourceId: otpEntry.id,
          summary: `Blocked manual approval for signup ${normalizedEmail} until policy is approved`,
          actorRole: 'PLATFORM_ADMIN',
          details: blockedMessage,
          ...(actorExists ? { userId: session } : {}),
        },
      });
    } catch (auditError) {
      console.warn('Failed to write blocked manual approval audit log:', auditError);
    }

    return res.status(409).json({
      success: false,
      message: blockedMessage,
      code: 'MANUAL_APPROVAL_DISABLED',
    });
  } catch (err) {
    console.error('Error blocking manual signup approval:', err);
    res.status(500).json({ message: 'Failed to process signup approval request', details: String(err) });
  }
});
