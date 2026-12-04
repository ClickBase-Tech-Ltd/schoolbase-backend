import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildReportCardAttendanceSummary,
  canShowClassPosition,
  canShowConfiguredTermSection,
  canShowTermPrincipalComment,
  canShowTermTeacherComment,
  DEFAULT_REPORT_CARD_SECTIONS,
  normalizeReportCardSectionsConfig,
  readReportCardSectionsConfig,
  resolveClassTeacherReportComment,
  resolvePrincipalReportComment,
} from '../src/services/report-card-sections.ts';

describe('report-card section configuration', () => {
  it('keeps every optional section disabled by default', () => {
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.affectiveEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.psychomotorEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.attendanceEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.teacherCommentsEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.principalCommentsEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.classPositionEnabled, false);
    assert.equal(DEFAULT_REPORT_CARD_SECTIONS.nextTermBeginsEnabled, false);
  });

  it('uses defaults only when no saved configuration exists', () => {
    assert.deepEqual(readReportCardSectionsConfig(null), DEFAULT_REPORT_CARD_SECTIONS);
    assert.throws(() => readReportCardSectionsConfig('{invalid'));
  });

  it('keeps class position disabled for legacy configurations and gates parent visibility on setting and result publication', () => {
    const legacyConfig = { ...DEFAULT_REPORT_CARD_SECTIONS };
    delete (legacyConfig as Partial<typeof legacyConfig>).classPositionEnabled;
    delete (legacyConfig as Partial<typeof legacyConfig>).nextTermBeginsEnabled;
    assert.equal(readReportCardSectionsConfig(JSON.stringify(legacyConfig)).classPositionEnabled, false);
    assert.equal(readReportCardSectionsConfig(JSON.stringify(legacyConfig)).nextTermBeginsEnabled, false);
    assert.equal(canShowClassPosition(true, true), true);
    assert.equal(canShowClassPosition(true, false), false);
    assert.equal(canShowClassPosition(true, false, true), true);
    assert.equal(canShowClassPosition(false, true), false);
    assert.equal(canShowClassPosition(false, false, true), false);
    assert.equal(canShowClassPosition(false, true, true), false);
  });

  it('shows enabled term sections in staff preview while keeping them hidden from parents before publication', () => {
    assert.equal(canShowConfiguredTermSection(true, false, true), true);
    assert.equal(canShowConfiguredTermSection(true, false, false), false);
    assert.equal(canShowConfiguredTermSection(true, true, false), true);
    assert.equal(canShowConfiguredTermSection(false, false, true), false);
  });

  it('rejects invalid flags, duplicate indicators, and excessive indicator lists', () => {
    assert.throws(() => normalizeReportCardSectionsConfig({ ...DEFAULT_REPORT_CARD_SECTIONS, attendanceEnabled: 'yes' }));
    assert.throws(() => normalizeReportCardSectionsConfig({ ...DEFAULT_REPORT_CARD_SECTIONS, affectiveIndicators: ['Focus', 'focus'] }));
    assert.throws(() => normalizeReportCardSectionsConfig({
      ...DEFAULT_REPORT_CARD_SECTIONS,
      psychomotorIndicators: Array.from({ length: 13 }, (_, index) => `Skill ${index}`),
    }));
  });
});

describe('principal report-card comments', () => {
  it('allows staff report previews to show configured comments before either publication step', () => {
    assert.equal(canShowTermPrincipalComment(true, false, true), true);
    assert.equal(canShowTermPrincipalComment(true, false, false), false);
  });

  it('keeps comments hidden before term-section publication for non-preview audiences', () => {
    assert.equal(canShowTermPrincipalComment(false, false, true), false);
    assert.equal(canShowTermPrincipalComment(true, true, false), true);
  });

  it('uses only the pupil-specific term comment when term comments are enabled', () => {
    assert.equal(resolvePrincipalReportComment({
      termCommentsEnabled: true,
      termRemark: 'Individual progress comment',
      legacyRemark: 'Keep up the good work',
      signatoryComment: 'Keep up the good work',
    }), 'Individual progress comment');
  });

  it('does not replace a blank pupil-specific term comment with a shared fallback', () => {
    assert.equal(resolvePrincipalReportComment({
      termCommentsEnabled: true,
      termRemark: null,
      legacyRemark: 'Keep up the good work',
      signatoryComment: 'Keep up the good work',
    }), null);
    assert.equal(resolvePrincipalReportComment({
      termCommentsEnabled: true,
      termRemark: '',
      legacyRemark: 'Keep up the good work',
      signatoryComment: 'Keep up the good work',
    }), null);
  });

  it('preserves legacy fallback behavior when term comments are disabled', () => {
    assert.equal(resolvePrincipalReportComment({
      termCommentsEnabled: false,
      termRemark: null,
      legacyRemark: 'Legacy remark',
      signatoryComment: 'Signatory remark',
    }), 'Signatory remark');
    assert.equal(resolvePrincipalReportComment({
      termCommentsEnabled: false,
      termRemark: null,
      legacyRemark: 'Legacy remark',
      signatoryComment: null,
    }), 'Legacy remark');
  });
});

describe('class-teacher report-card comments', () => {
  it('allows configured comments in staff previews before term-section publication', () => {
    assert.equal(canShowTermTeacherComment(true, false, true), true);
    assert.equal(canShowTermTeacherComment(true, false, false), false);
    assert.equal(canShowTermTeacherComment(false, true, true), false);
  });

  it('uses only the term-level class-teacher comment', () => {
    assert.equal(resolveClassTeacherReportComment({
      termCommentsEnabled: true,
      termRemark: 'A thoughtful, pupil-specific summary.',
    }), 'A thoughtful, pupil-specific summary.');
  });

  it('does not promote subject remarks or blank text to the class-teacher comment', () => {
    assert.equal(resolveClassTeacherReportComment({
      termCommentsEnabled: true,
      termRemark: '  ',
    }), null);
    assert.equal(resolveClassTeacherReportComment({
      termCommentsEnabled: false,
      termRemark: 'Term comment not enabled',
    }), null);
  });
});

describe('report-card attendance summary', () => {
  it('calculates attendance only when each class attendance day is recorded for the pupil', () => {
    const summary = buildReportCardAttendanceSummary([
      { status: 'PRESENT' },
      { status: 'LATE' },
      { status: 'ABSENT' },
      { status: 'EXCUSED' },
    ], 4);

    assert.equal(summary.percentage, 66.67);
    assert.equal(summary.coverageComplete, true);
    assert.equal(summary.excused, 1);
    assert.equal(summary.unavailableReason, null);
  });

  it('withholds a percentage when pupil attendance records are incomplete', () => {
    const summary = buildReportCardAttendanceSummary([
      { status: 'PRESENT' },
      { status: 'ABSENT' },
    ], 3);

    assert.equal(summary.percentage, null);
    assert.equal(summary.coverageComplete, false);
    assert.equal(summary.unavailableReason, 'Attendance records are incomplete for this pupil');
  });

  it('does not report a percentage when there are no class attendance records', () => {
    const summary = buildReportCardAttendanceSummary([], 0);

    assert.equal(summary.percentage, null);
    assert.equal(summary.unavailableReason, 'No attendance has been recorded for this class during the term');
  });
});
