import { Router } from 'express';
import { PrismaClient } from '@prisma/client';
import ReportCardService from '../services/report-card.service.js';
import { verifyAuth, AuthenticatedRequest } from '../middleware/roleAuth.js';
import { evaluateResultFeeAccess, RESTRICTED_RESULT_MESSAGE } from '../services/result-access.js';
import { requireTenantSubscription } from '../middleware/subscriptionGuard.js';

const router = Router();
const prisma = new PrismaClient();
const reportCardService = new ReportCardService(prisma);

/**
 * Report Card API Routes - Phase 4
 * 
 * Handles:
 * - Generate individual report cards
 * - Generate bulk report cards
 * - Get report card summaries
 * - Get class statistics
 */

// Apply authentication middleware to all routes
router.use(verifyAuth);
router.use(requireTenantSubscription);

// GET /api/report-cards/:assessmentId/:pupilId
// Get report card for a specific student
router.get('/:assessmentId/:pupilId', async (req: AuthenticatedRequest, res) => {
  try {
    const { assessmentId, pupilId } = req.params;
    const schoolId = req.user?.schoolId;

    if (!schoolId || !assessmentId || !pupilId) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }
    if (req.user?.role === 'STUDENT') {
      return res.status(403).json({ error: 'Use an approved result access channel.' });
    }

    if (req.user?.role === 'PARENT') {
      const guardianId = (req.user as typeof req.user & { guardianId?: string }).guardianId;
      const guardianLink = guardianId
        ? await prisma.guardianPupil.findFirst({
          where: { guardianId, pupilId, guardian: { is: { schoolId } } },
          select: { pupilId: true },
        })
        : null;
      if (!guardianLink) return res.status(404).json({ error: 'Published result not found for this student' });

      const publishedAssessment = await prisma.assessment.findFirst({
        where: { id: assessmentId, schoolId, status: 'PUBLISHED' },
        select: { termId: true },
      });
      const [publishedResult, student] = await Promise.all([
        prisma.result.findFirst({
          where: { assessmentId, pupilId, publishedAt: { not: null }, deletedAt: null },
          select: { id: true },
        }),
        prisma.pupil.findFirst({ where: { id: pupilId, schoolId }, select: { id: true } }),
      ]);
      if (!publishedAssessment || !publishedResult || !student) {
        return res.status(404).json({ error: 'Published result not found for this student' });
      }

      const feeAccess = await evaluateResultFeeAccess(prisma, schoolId, pupilId, publishedAssessment.termId);
      if (!feeAccess.allowed) {
        return res.status(403).json({
          code: 'RESULT_ACCESS_RESTRICTED',
          error: 'RESULT_ACCESS_RESTRICTED',
          message: RESTRICTED_RESULT_MESSAGE,
          restricted: true,
        });
      }
    }

    const explicitSignatoryId = req.query.signatoryId as string | undefined;
    const explicitSignatoryMode = (req.query.signatoryMode as string | undefined) ?? null;
    let includeUnpublishedTermSections =
      req.user?.role === 'SCHOOL_ADMIN' || req.user?.role === 'TEACHER';

    if (req.user?.role === 'PARENT') {
      const assessment = await prisma.assessment.findFirst({
        where: { id: assessmentId, schoolId },
        select: { status: true },
      });
      includeUnpublishedTermSections = assessment?.status === 'PUBLISHED';
    }

    const reportCard = await reportCardService.generateReportCard(
      assessmentId,
      pupilId,
      schoolId,
      explicitSignatoryId ?? null,
      explicitSignatoryMode === 'principal' ? 'principal' : null,
      includeUnpublishedTermSections,
    );

    res.json(reportCard);
  } catch (error: any) {
    console.error('Error generating report card:', error);
    res.status(500).json({ error: error.message || 'Failed to generate report card' });
  }
});

// GET /api/report-cards/assessment/:assessmentId
// Get report card summary for all students in an assessment
router.get('/assessment/:assessmentId/summaries', async (req: AuthenticatedRequest, res) => {
  try {
    if (req.user?.role === 'PARENT' || req.user?.role === 'STUDENT') {
      return res.status(403).json({ error: 'Staff access required for bulk report-card summaries.' });
    }
    const { assessmentId } = req.params;
    const schoolId = req.user?.schoolId;

    if (!schoolId || !assessmentId) {
      return res.status(400).json({ error: 'Missing school ID or assessment ID' });
    }

    const summaries = await reportCardService.getReportCardSummaries(
      assessmentId,
      schoolId
    );

    res.json(summaries);
  } catch (error: any) {
    console.error('Error fetching report card summaries:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch summaries' });
  }
});

// GET /api/report-cards/assessment/:assessmentId/bulk
// Generate all report cards for an assessment
router.get('/assessment/:assessmentId/bulk', async (req: AuthenticatedRequest, res) => {
  try {
    if (req.user?.role === 'PARENT' || req.user?.role === 'STUDENT') {
      return res.status(403).json({ error: 'Staff access required for bulk report cards.' });
    }
    const { assessmentId } = req.params;
    const schoolId = req.user?.schoolId;

    if (!schoolId || !assessmentId) {
      return res.status(400).json({ error: 'Missing school ID or assessment ID' });
    }

    const explicitSignatoryId = req.query.signatoryId as string | undefined;
    const explicitSignatoryMode = (req.query.signatoryMode as string | undefined) ?? null;

    const reportCards = await reportCardService.generateBulkReportCards(
      assessmentId,
      schoolId,
      explicitSignatoryId ?? null,
      explicitSignatoryMode === 'principal' ? 'principal' : null,
      req.user?.role === 'SCHOOL_ADMIN' || req.user?.role === 'TEACHER',
    );

    res.json({
      assessmentId,
      totalReportCards: reportCards.length,
      reportCards,
    });
  } catch (error: any) {
    console.error('Error generating bulk report cards:', error);
    res
      .status(500)
      .json({ error: error.message || 'Failed to generate report cards' });
  }
});

// GET /api/report-cards/assessment/:assessmentId/statistics
// Get class statistics for an assessment
router.get('/assessment/:assessmentId/statistics', async (req: AuthenticatedRequest, res) => {
  try {
    if (req.user?.role === 'PARENT' || req.user?.role === 'STUDENT') {
      return res.status(403).json({ error: 'Staff access required for report-card statistics.' });
    }
    const { assessmentId } = req.params;
    const schoolId = req.user?.schoolId;

    if (!schoolId || !assessmentId) {
      return res.status(400).json({ error: 'Missing school ID or assessment ID' });
    }

    const statistics = await reportCardService.getClassStatistics(
      assessmentId,
      schoolId
    );

    res.json(statistics);
  } catch (error: any) {
    console.error('Error fetching statistics:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch statistics' });
  }
});

export default router;
