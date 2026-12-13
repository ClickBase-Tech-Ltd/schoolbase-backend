import { PDFDocument, PDFPage, rgb, degrees, PageSizes } from 'pdf-lib';
import ReportCardService from './report-card.service.js';
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';

interface ReportCardData {
  student: {
    id: string;
    name: string;
    admissionNo: string | null;
    gender: string | null;
    dateOfBirth: string | null;
    photoUrl: string | null;
  };
  previewMode?: boolean;
  school: {
    id: string;
    name: string;
    address: string | null;
    logoUrl: string | null;
    stampUrl: string | null;
    principalName: string | null;
    principalSignatureUrl: string | null;
    principalComment?: string | null;
    initials: string | null;
  };
  class: { name: string; phase: string };
  term: { name: string; session: string; sortOrder: number | null };
  gradingScale: Array<{
    grade: string;
    minScore: number;
    maxScore: number;
  }>;
  subjects: Array<{
    subjectId: string;
    subjectName: string;
    totalScore: number;
    grade: string;
    subjectPosition: number | null;
    teacherRemark: string | null;
    comment: string | null;
  }>;
  averageScore: number;
  classPosition: number | null;
  classSize: number | null;
  totalSubjects: number;
  teacherRemark: string | null;
  principalRemark: string | null;
  nextTermBegins?: string | null;
  reportCardSections?: {
    affective?: Record<string, string>;
    psychomotor?: Record<string, string>;
    teacherCommentsEnabled?: boolean;
    principalCommentsEnabled?: boolean;
    nextTermBeginsEnabled?: boolean;
    termPrincipalRemark?: string | null;
    attendance?: {
      present: number;
      late: number;
      absent: number;
      excused: number;
      recordedDays: number;
      classRecordedDays: number;
      percentage: number | null;
      coverageComplete: boolean;
      unavailableReason: string | null;
    };
  };
  statistics: {
    highestScore: number;
    lowestScore: number;
    passRate: number;
  };
  thirdTermHistory?: {
    terms: Array<{
      id: string;
      name: string;
      sortOrder: number;
    }>;
    entries: Array<{
      subjectId: string | null;
      subjectName: string;
      currentTotal: number | null;
      cumulativeTotal: number | null;
      previousTotals: Array<{
        termId: string;
        termName: string;
        sortOrder: number;
        totalScore: number | null;
        examScore: number | null;
      }>;
    }>;
  } | null;
}

type ReportCardSubject = ReportCardData['subjects'][number] & {
  caScore?: number | null;
  testScore?: number | null;
  examScore?: number | null;
};

type InlineReportCardData = ReportCardData & {
  subjects: ReportCardSubject[];
  studentPhotoDataUrl?: string | null;
  schoolLogoDataUrl?: string | null;
  schoolStampDataUrl?: string | null;
  principalSignatureDataUrl?: string | null;
};

class PDFReportCardService {
  private prisma: PrismaClient;
  private reportCardService: ReportCardService;

  constructor(prismaClient?: PrismaClient) {
    this.prisma = prismaClient || new PrismaClient();
    this.reportCardService = new ReportCardService(prismaClient);
  }

  /**
   * Generate PDF for a single report card
   */
  async generateReportCardPDF(
    assessmentId: string,
    pupilId: string,
    schoolId: string,
    explicitSignatoryId?: string | null,
    explicitSignatoryMode?: 'auto' | 'principal' | null,
    includeUnpublishedTermSections = false,
  ): Promise<Uint8Array> {
    // Get report card data
    const reportCard = await this.reportCardService.generateReportCard(
      assessmentId,
      pupilId,
      schoolId,
      explicitSignatoryId ?? null,
      explicitSignatoryMode ?? null,
      includeUnpublishedTermSections,
    );
    const html = await PDFReportCardService.buildReportCardHtml(reportCard as InlineReportCardData);
    return await PDFReportCardService.renderHtmlToPdf(html);
  }

  private static escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  private static buildImageHtml(src?: string | null, alt = ''): string {
    if (!src) return '';
    const safeSrc = this.escapeHtml(src);
    const safeAlt = this.escapeHtml(alt);
    return `<img src="${safeSrc}" alt="${safeAlt}" />`;
  }

  private static buildAssetUrl(value?: string | null): string | null {
    if (!value) return null;
    if (/^https?:\/\//i.test(value) || value.startsWith('data:')) {
      return value;
    }

    const baseUrl = process.env.NEXT_PUBLIC_API_URL || process.env.BACKEND_URL || 'http://localhost:3006';
    const normalizedBase = baseUrl.replace(/\/$/, '');
    return new URL(value.startsWith('/') ? value : `/${value}`, normalizedBase).toString();
  }

  private static async fetchAssetDataUrl(value?: string | null): Promise<string | null> {
    const assetUrl = this.buildAssetUrl(value);
    if (!assetUrl) return null;

    try {
      const response = await fetch(assetUrl);
      if (!response.ok) return assetUrl;

      const buffer = Buffer.from(await response.arrayBuffer());
      const contentType = response.headers.get('content-type') || 'image/png';
      return `data:${contentType};base64,${buffer.toString('base64')}`;
    } catch {
      return assetUrl;
    }
  }

  private static async buildReportCardHtml(reportCard: InlineReportCardData): Promise<string> {
    const studentPhotoDataUrl = reportCard.studentPhotoDataUrl ?? (await this.fetchAssetDataUrl(reportCard.student.photoUrl));
    const schoolLogoDataUrl = reportCard.schoolLogoDataUrl ?? (await this.fetchAssetDataUrl(reportCard.school.logoUrl));
    const schoolStampDataUrl = reportCard.schoolStampDataUrl ?? (await this.fetchAssetDataUrl(reportCard.school.stampUrl));
    // Use resolved signatory data only; do not fall back to School principal fields
    const signatorySignatureUrl = (reportCard as any).signatory?.signatureUrl ?? null;
    const signatoryName = (reportCard as any).signatory?.name ?? (reportCard as any).signatory?.title ?? null;
    const signatoryTitle = (reportCard as any).signatory?.title ?? null;
    const signatoryComment = reportCard.reportCardSections?.principalCommentsEnabled
      ? null
      : (reportCard as any).signatory?.comment ?? null;
    const principalSignatureDataUrl =
      reportCard.principalSignatureDataUrl ?? (await this.fetchAssetDataUrl(signatorySignatureUrl));

    const subjects = reportCard.subjects as ReportCardSubject[];
    const totalLabel = 'Total';
    const gradingScale = reportCard.gradingScale.length > 0
      ? reportCard.gradingScale
      : [
          { grade: 'A', minScore: 70, maxScore: 100 },
          { grade: 'B', minScore: 60, maxScore: 69 },
          { grade: 'C', minScore: 50, maxScore: 59 },
          { grade: 'D', minScore: 45, maxScore: 49 },
          { grade: 'E', minScore: 40, maxScore: 44 },
          { grade: 'F', minScore: 0, maxScore: 39 },
        ];
    const getPerformanceRemark = (grade: string, score: number) => {
      switch (grade.toUpperCase()) {
        case 'A': return 'Excellent';
        case 'B': return 'Very Good';
        case 'C': return 'Good';
        case 'D': return 'Fair';
        case 'E': return 'Pass';
        case 'F': return 'Needs Improvement';
        default:
          if (score >= 70) return 'Excellent';
          if (score >= 60) return 'Very Good';
          if (score >= 50) return 'Good';
          if (score >= 45) return 'Fair';
          if (score >= 40) return 'Pass';
          return 'Needs Improvement';
      }
    };
    const formatRatings = (ratings?: Record<string, string>) => ratings
      ? Object.entries(ratings).length
        ? Object.entries(ratings)
        .map(([indicator, rating]) => `<div><strong>${this.escapeHtml(indicator)}:</strong> ${this.escapeHtml(rating.replace(/_/g, ' ').toLowerCase())}</div>`)
        .join('')
        : '<div>Not assessed</div>'
      : '';
    const sections = reportCard.reportCardSections;
    const nextTermBeginsHtml = sections?.nextTermBeginsEnabled && reportCard.nextTermBegins
      ? `<div class="next-term">NEXT TERM BEGINS: <strong>${new Date(reportCard.nextTermBegins).toLocaleDateString('en-NG', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</strong></div>`
      : '';
    const optionalSectionsHtml = sections ? `
      ${sections.affective || sections.psychomotor ? '<p class="section-title">PERSONAL DEVELOPMENT</p>' : ''}
      ${sections.affective ? `<div class="remark-box"><div class="remark-title">AFFECTIVE DEVELOPMENT</div>${formatRatings(sections.affective)}</div>` : ''}
      ${sections.psychomotor ? `<div class="remark-box"><div class="remark-title">PSYCHOMOTOR SKILLS</div>${formatRatings(sections.psychomotor)}</div>` : ''}
    ` : '';
    const previewBannerHtml = reportCard.previewMode
      ? '<div class="preview-banner">STAFF PREVIEW — NOT PUBLISHED</div>'
      : '';

    const hasSubjectTeacherRemarks = subjects.some((subject) => subject.teacherRemark || subject.comment);
    const subjectsHtml = subjects
      .map((subject) => `
        <tr>
          <td class="subject">${this.escapeHtml(subject.subjectName)}</td>
          <td class="num">${subject.caScore ?? '-'}</td>
          <td class="num">${subject.testScore ?? '-'}</td>
          <td class="num">${subject.examScore ?? '-'}</td>
          <td class="num total">${subject.totalScore.toFixed(1)}</td>
          <td class="grade"><span>${this.escapeHtml(subject.grade)}</span></td>
          <td class="num">${subject.subjectPosition ?? '-'}</td>
          <td class="performance-remark">${this.escapeHtml(getPerformanceRemark(subject.grade, subject.totalScore))}</td>
          ${hasSubjectTeacherRemarks
            ? `<td>${this.escapeHtml(subject.teacherRemark?.trim() || subject.comment?.trim() || '—')}</td>`
            : ''}
        </tr>
      `)
      .join('');

    const summaryPosition = reportCard.classPosition !== null
      ? `${PDFReportCardService.formatOrdinal(reportCard.classPosition)}${reportCard.classSize ? ` of ${reportCard.classSize}` : ''}`
      : null;
    const principalName = signatoryName || 'Principal/Headmaster';
    const showThirdTermHistory = reportCard.term.sortOrder === 3 && reportCard.thirdTermHistory?.entries?.length;
    const thirdTermHistoryHtml = showThirdTermHistory
      ? `
        <section class="history-section">
            <p class="section-title">THIRD TERM CUMULATIVE HISTORY</p>
            <div>
              <table style="font-size: 9px; width: 100%; border-collapse: collapse;">
                <thead>
                  <tr>
                    <th style="text-align:left; border: 1px solid #d1d5db; padding: 4px; background: #f3f4f6;">Subject</th>
                    ${reportCard.thirdTermHistory?.terms.map((term) => `<th style="border: 1px solid #d1d5db; padding: 4px; background: #f3f4f6;">${this.escapeHtml(term.name)}</th>`).join('')}
                    <th style="border: 1px solid #d1d5db; padding: 4px; background: #f3f4f6;">Term 3</th>
                    <th style="border: 1px solid #d1d5db; padding: 4px; background: #f3f4f6;">Cumulative</th>
                  </tr>
                </thead>
                <tbody>
                  ${reportCard.thirdTermHistory?.entries.map((entry) => `
                    <tr>
                      <td style="border: 1px solid #d1d5db; padding: 4px; font-weight: 700;">${this.escapeHtml(entry.subjectName)}</td>
                      ${entry.previousTotals.map((termTotal) => `<td style="border: 1px solid #d1d5db; padding: 4px; text-align: center;">${termTotal.totalScore !== null ? termTotal.totalScore.toFixed(1) : '—'}</td>`).join('')}
                      <td style="border: 1px solid #d1d5db; padding: 4px; text-align: center;">${entry.currentTotal !== null ? entry.currentTotal.toFixed(1) : '—'}</td>
                      <td style="border: 1px solid #d1d5db; padding: 4px; text-align: center; font-weight: 700;">${entry.cumulativeTotal !== null ? entry.cumulativeTotal.toFixed(1) : '—'}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
        </section>
      `
      : '';

    return `
      <!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <style>
            @page { size: A4; margin: 3mm; }
            * { box-sizing: border-box; }
            body {
              margin: 0;
              padding: 0;
              background: #fff;
              font-family: Arial, sans-serif;
              color: #111827;
              -webkit-print-color-adjust: exact;
              print-color-adjust: exact;
            }
            .page {
              width: 100%;
              margin: 5mm 0 0;
            }
            .card {
              border: 1px solid #111827;
              padding: 1mm 3mm 2mm;
            }
            .header {
              text-align: center;
              padding-bottom: 4px;
              border-bottom: 1px solid #111827;
              margin-bottom: 5px;
            }
            .preview-banner {
              margin: 0 0 6px;
              padding: 3px 6px;
              border: 1px solid #d97706;
              background: #fffbeb;
              color: #92400e;
              text-align: center;
              font-size: 8px;
              font-weight: 700;
              letter-spacing: 0.06em;
            }
            .logo {
              width: 48px;
              height: 48px;
              object-fit: contain;
              margin: 0 auto 2px;
            }
            .title {
              margin: 0;
              font-size: 20px;
              font-weight: 700;
            }
            .subtle {
              margin: 4px 0 0;
              font-size: 11px;
              color: #374151;
            }
            .report-tag {
              margin: 6px 0 0;
              font-size: 12px;
              font-weight: 700;
            }
            .meta-grid {
              display: grid;
              grid-template-columns: repeat(4, 1fr);
              gap: 4px;
              margin-top: 5px;
              font-size: 10px;
              color: #374151;
            }
            .meta-grid strong { display: block; color: #6b7280; font-size: 9px; }
            .student {
              display: flex;
              gap: 10px;
              margin-bottom: 6px;
              break-inside: avoid;
              page-break-inside: avoid;
            }
            .photo {
              flex: 0 0 auto;
              width: 64px;
              height: 78px;
              border: 1px solid #9ca3af;
              border-radius: 6px;
              overflow: hidden;
              display: flex;
              align-items: center;
              justify-content: center;
              background: #f3f4f6;
            }
            .photo img { width: 100%; height: 100%; object-fit: cover; }
            .info-grid {
              flex: 1;
              display: grid;
              grid-template-columns: repeat(2, minmax(0, 1fr));
              gap: 6px 18px;
              font-size: 10px;
              padding-top: 2px;
            }
            .info-grid .label { color: #6b7280; font-weight: 700; }
            .info-grid .value { color: #111827; font-weight: 700; }
            .section-title {
              font-size: 11px;
              font-weight: 700;
              margin: 0 0 2px;
              break-after: avoid;
              page-break-after: avoid;
            }
            table {
              width: 100%;
              border-collapse: collapse;
              font-size: 9px;
            }
            thead { display: table-header-group; }
            tr { break-inside: avoid; page-break-inside: avoid; }
            thead th {
              background: #1f2937;
              color: #fff;
              padding: 3px 4px;
              border: 1px solid #6b7280;
              text-align: center;
            }
            tbody td {
              border: 1px solid #6b7280;
              padding: 2px 4px;
              background: #fff;
            }
            tbody tr:nth-child(even) td { background: #f9fafb; }
            td.subject { font-weight: 700; text-align: left; }
            td.num { text-align: center; }
            td.total { font-weight: 700; }
            td.grade span {
              display: inline-block;
              background: #dbeafe;
              color: #1e3a8a;
              font-weight: 700;
              padding: 2px 7px;
              border-radius: 999px;
            }
            .summary-grid {
              display: grid;
              grid-template-columns: repeat(${reportCard.reportCardSections?.attendance ? 5 : 4}, 1fr);
              gap: 4px;
              margin: 6px 0;
              font-size: 10px;
            }
            .summary-box {
              border: 1px solid #9ca3af;
              border-radius: 6px;
              padding: 4px;
              text-align: center;
              break-inside: avoid;
              page-break-inside: avoid;
            }
            .summary-box .name { color: #6b7280; font-weight: 700; }
            .summary-box .value { font-size: 14px; font-weight: 700; color: #111827; margin-top: 2px; }
            .summary-box .detail { margin-top: 2px; font-size: 8px; color: #92400e; }
            .remarks { margin-top: 4px; }
            .remark-box {
              border: 1px solid #9ca3af;
              border-radius: 4px;
              padding: 4px;
              font-size: 10px;
              margin-bottom: 4px;
              break-inside: avoid;
              page-break-inside: avoid;
            }
            .remark-box .remark-title { font-weight: 700; margin-bottom: 4px; }
            .history-section { margin-top: 5px; }
            .history-section table { break-inside: auto; page-break-inside: auto; }
            .history-section thead { display: table-header-group; }
            .performance-remark { text-align: center; }
            .grading-scale { margin-top: 3px; }
            .grading-scale table { width: auto; min-width: 55%; }
            .grading-scale th { padding: 2px 4px; }
            .grading-scale td { padding: 1px 4px; }
            .footer-signatures {
              display: grid;
              grid-template-columns: repeat(3, 1fr);
              gap: 4px;
              margin-top: 4px;
              font-size: 9px;
            }
            .sig { border-top: 1px solid #4b5563; padding-top: 3px; }
            .sig-line { height: 24px; display:flex; align-items:center; justify-content:center; margin-bottom: 2px; }
            .sig-line img { max-width: 100%; max-height: 24px; object-fit: contain; }
            .stamp {
              border: 1px dashed #9ca3af;
              border-radius: 6px;
              display:flex;
              align-items:center;
              justify-content:center;
              min-height: 40px;
              padding: 3px;
            }
            .stamp img { max-width: 100%; max-height: 32px; object-fit: contain; }
            .footer-note {
              margin-top: 4px;
              padding-top: 3px;
              border-top: 1px solid #d1d5db;
              text-align: center;
              font-size: 9px;
              color: #6b7280;
            }
            .next-term {
              margin: 5px 0;
              padding: 5px 8px;
              border: 1px solid #d1d5db;
              text-align: center;
              font-size: 10px;
              color: #111827;
            }
          </style>
        </head>
        <body>
          <div class="page">
            <div class="card">
              <div class="header">
                ${schoolLogoDataUrl ? `<img class="logo" src="${this.escapeHtml(schoolLogoDataUrl)}" alt="School Logo" />` : '<div class="logo" style="border:4px solid #111827;border-radius:999px;display:flex;align-items:center;justify-content:center;background:linear-gradient(135deg,#2563eb,#1e3a8a);color:#fff;font-weight:700;font-size:18px;">SB</div>'}
                <h1 class="title">${this.escapeHtml(reportCard.school.name)}</h1>
                ${reportCard.school.address ? `<p class="subtle">${this.escapeHtml(reportCard.school.address)}</p>` : ''}
                <p class="report-tag">STATEMENT OF RESULT</p>
                <p class="subtle">${this.escapeHtml(reportCard.term.session)}</p>
                <div class="meta-grid">
                  <div><strong>TERM</strong>${this.escapeHtml(reportCard.term.name)}</div>
                  <div><strong>CLASS</strong>${this.escapeHtml(reportCard.class.name)}</div>
                  <div><strong>ASSESSMENT</strong>${this.escapeHtml('Assessment')}</div>
                  <div><strong>DATE</strong>${new Date().toLocaleDateString()}</div>
                </div>
              </div>
              ${previewBannerHtml}

              <div class="student">
                <div class="photo">
                  ${studentPhotoDataUrl ? `<img src="${this.escapeHtml(studentPhotoDataUrl)}" alt="Student Photo" />` : '<span style="font-size:10px;color:#6b7280;text-align:center;padding:4px;">Student Photo</span>'}
                </div>
                <div class="info-grid">
                  <div><div class="label">Pupil's Name:</div><div class="value">${this.escapeHtml(reportCard.student.name)}</div></div>
                  <div><div class="label">Admission No:</div><div class="value">${this.escapeHtml(reportCard.student.admissionNo || 'N/A')}</div></div>
                  <div><div class="label">Class:</div><div class="value">${this.escapeHtml(reportCard.class.name)}</div></div>
                  <div><div class="label">Term/Session:</div><div class="value">${this.escapeHtml(reportCard.term.name)} ${this.escapeHtml(reportCard.term.session)}</div></div>
                  <div><div class="label">Date of Birth:</div><div class="value">${this.escapeHtml(reportCard.student.dateOfBirth || '—')}</div></div>
                  <div><div class="label">Gender:</div><div class="value">${this.escapeHtml(reportCard.student.gender || '—')}</div></div>
                </div>
              </div>

              <div>
                <p class="section-title">ACADEMIC PERFORMANCE</p>
                <table>
                  <thead>
                    <tr>
                      <th style="text-align:left">Subject</th>
                      <th>CA</th>
                      <th>Test</th>
                      <th>Exam</th>
                      <th>${totalLabel}</th>
                      <th>Grade</th>
                      <th>Position</th>
                      <th>Remarks</th>
                      ${hasSubjectTeacherRemarks ? '<th>Subject Teacher’s Remark</th>' : ''}
                    </tr>
                  </thead>
                  <tbody>
                    ${subjectsHtml}
                  </tbody>
                </table>
              </div>

              <div class="summary-grid">
                <div class="summary-box"><div class="name">Average</div><div class="value">${reportCard.averageScore.toFixed(1)}%</div></div>
                ${summaryPosition ? `<div class="summary-box"><div class="name">Class Position</div><div class="value">${summaryPosition}</div></div>` : ''}
                <div class="summary-box"><div class="name">Subjects</div><div class="value">${reportCard.totalSubjects}</div></div>
                <div class="summary-box"><div class="name">Pass Rate</div><div class="value">${reportCard.statistics.passRate.toFixed(0)}%</div></div>
                ${reportCard.reportCardSections?.attendance ? `<div class="summary-box"><div class="name">Attendance</div><div class="value">${reportCard.reportCardSections.attendance.classRecordedDays === 0
                  ? 'No records'
                  : reportCard.reportCardSections.attendance.percentage !== null
                    ? `${reportCard.reportCardSections.attendance.percentage}%`
                    : 'Incomplete'}</div>${reportCard.reportCardSections.attendance.percentage !== null
                  ? `<div class="name">${reportCard.reportCardSections.attendance.present + reportCard.reportCardSections.attendance.late}/${reportCard.reportCardSections.attendance.present + reportCard.reportCardSections.attendance.late + reportCard.reportCardSections.attendance.absent} days</div>`
                  : ''}${reportCard.reportCardSections.attendance.unavailableReason
                    ? `<div class="detail">${this.escapeHtml(reportCard.reportCardSections.attendance.unavailableReason)}</div>`
                    : ''}</div>` : ''}
              </div>

              <div class="remarks">
                ${optionalSectionsHtml}
                ${reportCard.teacherRemark ? `<div class="remark-box"><div class="remark-title">CLASS TEACHER'S COMMENT:</div><div>${this.escapeHtml(reportCard.teacherRemark)}</div></div>` : ''}
                ${reportCard.principalRemark ? `<div class="remark-box"><div class="remark-title">PRINCIPAL'S REMARK:</div><div>${this.escapeHtml(reportCard.principalRemark)}</div></div>` : ''}
                ${thirdTermHistoryHtml}
              </div>

              <section class="grading-scale">
                <p class="section-title">GRADING SCALE</p>
                <table>
                  <thead>
                    <tr><th>Score Range</th><th>Grade</th><th>Performance</th></tr>
                  </thead>
                  <tbody>
                    ${gradingScale.map((scale) => `
                      <tr>
                        <td>${scale.minScore}–${scale.maxScore}</td>
                        <td class="num total">${this.escapeHtml(scale.grade)}</td>
                        <td>${this.escapeHtml(getPerformanceRemark(scale.grade, scale.maxScore))}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </section>

              <div class="footer-signatures">
                <div class="sig">
                  <div class="sig-line"></div>
                  <div><strong>Teacher's Signature</strong></div>
                  <div>${new Date().toLocaleDateString()}</div>
                </div>
                <div class="sig">
                  <div class="stamp">
                    ${schoolStampDataUrl ? `<img src="${this.escapeHtml(schoolStampDataUrl)}" alt="School Stamp" />` : '<div style="color:#9ca3af;font-weight:700;text-align:center;">SCHOOL STAMP</div>'}
                  </div>
                </div>
                <div class="sig">
                  <div class="sig-line">
                    ${principalSignatureDataUrl ? `<img src="${this.escapeHtml(principalSignatureDataUrl)}" alt="Signature" />` : ''}
                  </div>
                  <div><strong>${this.escapeHtml(signatoryTitle ?? "Principal's Signature")}</strong></div>
                  <div>${this.escapeHtml(principalName)}</div>
                  ${signatoryComment ? `<div class="text-xs" style="color:#6b7280;margin-top:4px;">${this.escapeHtml(signatoryComment)}</div>` : ''}
                </div>
              </div>

              <div class="footer-note">
                ${nextTermBeginsHtml}
                <div>Verification Code: ${this.escapeHtml(reportCard.student.id.slice(0, 8).toUpperCase())}</div>
                <div>Generated on ${new Date().toLocaleString()}</div>
              </div>
            </div>
          </div>
        </body>
      </html>
    `;
  }

  private static formatOrdinal(position: number): string {
    const remainder = position % 100;
    const suffix = remainder >= 11 && remainder <= 13
      ? 'th'
      : position % 10 === 1
        ? 'st'
        : position % 10 === 2
          ? 'nd'
          : position % 10 === 3
            ? 'rd'
            : 'th';
    return `${position}${suffix}`;
  }

  private static async renderHtmlToPdf(html: string): Promise<Uint8Array> {
    const puppeteer = await import('puppeteer-core');
    let executablePath = this.resolveChromeExecutable();
    let launchArgs = ['--no-sandbox', '--disable-setuid-sandbox'];
    if (!executablePath) {
      const chromium = (await import('@sparticuz/chromium')).default;
      executablePath = await chromium.executablePath();
      launchArgs = chromium.args;
    }

    const browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: launchArgs,
    });

    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1240, height: 1754, deviceScaleFactor: 2 });
      await page.setContent(html, { waitUntil: 'networkidle0' });
      await page.emulateMediaType('print');
      const printScale = await page.evaluate(() => {
        const browserGlobal = globalThis as typeof globalThis & {
          document: {
            querySelector: (selector: string) => {
              getBoundingClientRect: () => { height: number };
            } | null;
          };
        };
        const card = browserGlobal.document.querySelector('.card');
        if (!card) throw new Error('Report card content was not rendered');
        const availableHeight = (286 * 96) / 25.4;
        return Math.max(0.1, Math.min(1, availableHeight / card.getBoundingClientRect().height));
      });
      const pdf = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
        scale: printScale,
        margin: { top: '0', right: '0', bottom: '0', left: '0' },
      });
      await page.close();
      return new Uint8Array(pdf);
    } finally {
      await browser.close();
    }
  }

  private static resolveChromeExecutable(): string | null {
    const candidates = [
      process.env.CHROME_PATH,
      process.env.CHROME_EXECUTABLE_PATH,
      process.env.PUPPETEER_EXECUTABLE_PATH,
      process.env.GOOGLE_CHROME_BIN,
      process.env.CHROMIUM_BIN,
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Google Chrome 2.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ].filter((candidate): candidate is string => Boolean(candidate));

    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  /**
   * Generate PDFs for all students in an assessment
   * Returns zip file or individual PDFs
   */
  async generateBulkReportCardPDFs(
    assessmentId: string,
    schoolId: string,
    explicitSignatoryId?: string | null,
    explicitSignatoryMode?: 'auto' | 'principal' | null,
    includeUnpublishedTermSections = false,
  ): Promise<Map<string, Uint8Array>> {
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, schoolId },
    });

    if (!assessment) {
      throw new Error('Assessment not found');
    }

    // Get all students in this assessment
    const results = await this.prisma.result.findMany({
      where: {
        assessmentId,
        deletedAt: null,
        participationStatus: 'ENROLLED',
        assessment: { schoolId },
      },
      select: { pupilId: true },
      distinct: ['pupilId'],
    });

    const pdfMap = new Map<string, Uint8Array>();

    for (const result of results) {
      try {
        const pdfBytes = await this.generateReportCardPDF(
          assessmentId,
          result.pupilId,
          schoolId,
          explicitSignatoryId ?? null,
          explicitSignatoryMode ?? null,
          includeUnpublishedTermSections,
        );

        // Get pupil name for filename
        const pupil = await this.prisma.pupil.findFirst({
          where: { id: result.pupilId, schoolId },
        });

        const filename = `${pupil?.firstName}_${pupil?.lastName}_${assessmentId}.pdf`;
        pdfMap.set(filename, pdfBytes);
      } catch (error) {
        console.error(`Error generating PDF for pupil ${result.pupilId}:`, error);
      }
    }

    return pdfMap;
  }

  /**
   * Generate class ranking report PDF
   */
  async generateClassRankingPDF(
    assessmentId: string,
    schoolId: string
  ): Promise<Uint8Array> {
    const pdfDoc = await PDFDocument.create();
    const helvetica = await pdfDoc.embedFont('Helvetica');
    const page = pdfDoc.addPage(PageSizes.A4);
    const { width, height } = page.getSize();

    let yPosition = height - 40;
    const leftMargin = 40;
    const rightMargin = width - 40;
    const contentWidth = rightMargin - leftMargin;
    const lineHeight = 12;

    // Helper function
    const drawText = (text: string, x: number, y: number, size: number = 11) => {
      page.drawText(text, { x, y, size, font: helvetica, color: rgb(0, 0, 0) });
    };

    const drawBoldText = (text: string, x: number, y: number, size: number = 11) => {
      page.drawText(text, { x, y, size, font: helvetica, color: rgb(0, 0, 0) });
    };

    const drawLine = (y: number) => {
      page.drawLine({
        start: { x: leftMargin, y },
        end: { x: rightMargin, y },
        thickness: 0.5,
        color: rgb(0.5, 0.5, 0.5),
      });
    };

    // Get assessment details
    const assessment = await this.prisma.assessment.findFirst({
      where: { id: assessmentId, schoolId },
      include: {
        class: true,
        term: { include: { academicYear: true } },
      },
    });

    if (!assessment) {
      throw new Error('Assessment not found');
    }

    // Header
    drawBoldText(assessment.class?.name || 'Class Report', leftMargin, yPosition, 16);
    yPosition -= lineHeight * 1.5;

    drawText(`Assessment: ${assessment.name}`, leftMargin, yPosition, 11);
    yPosition -= lineHeight;

    drawText(
      `Term: ${assessment.term?.name} - ${assessment.term?.academicYear?.name}`,
      leftMargin,
      yPosition,
      11
    );
    yPosition -= lineHeight * 2;

    drawLine(yPosition);
    yPosition -= 15;

    // Get ranking data
    const rankingData = await this.reportCardService.getReportCardSummaries(
      assessmentId,
      schoolId
    );

    // Table header
    drawBoldText('RANK', leftMargin, yPosition, 10);
    drawBoldText('STUDENT NAME', leftMargin + 60, yPosition, 10);
    drawBoldText('AVE. SCORE', leftMargin + 250, yPosition, 10);
    drawBoldText('GRADE', leftMargin + 330, yPosition, 10);

    yPosition -= lineHeight;
    drawLine(yPosition);
    yPosition -= 10;

    // Rankings
    for (const student of rankingData.summaries) {
      if (yPosition < 80) {
        const newPage = pdfDoc.addPage(PageSizes.A4);
        yPosition = newPage.getSize().height - 40;
      }

      drawText(student.classPosition?.toString() || '-', leftMargin, yPosition, 10);
      drawText(student.pupilName.substring(0, 30), leftMargin + 60, yPosition, 10);
      drawText(student.totalScore?.toFixed(2) || '-', leftMargin + 250, yPosition, 10);
      drawText(student.grade || '-', leftMargin + 330, yPosition, 10);

      yPosition -= lineHeight;
    }

    const pdfBytes = await pdfDoc.save();
    return pdfBytes;
  }
}

export default PDFReportCardService;
