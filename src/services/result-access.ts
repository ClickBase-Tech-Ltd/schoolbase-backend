import { Prisma, PrismaClient } from '@prisma/client';

export type ResultFeeClearanceScope = 'CURRENT_TERM' | 'CURRENT_TERM_AND_PREVIOUS';
export type ResultAccessStatus = 'ACCESSIBLE' | 'RESTRICTED_OUTSTANDING_FEES' | 'ACCESSIBLE_ADMIN_OVERRIDE';

type InvoiceForBalance = {
  status: string;
  amountDue: number;
  amountPaid: number;
  feeSchedule: {
    termId: string;
    term: {
      sortOrder: number;
      academicYear: { id: string; createdAt: Date };
    };
  };
};

type TargetTerm = {
  id: string;
  sortOrder: number;
  academicYear: { id: string; createdAt: Date };
};

const OUTSTANDING_STATUSES = new Set(['SENT', 'PART_PAID', 'OVERDUE']);

export const RESTRICTED_RESULT_MESSAGE = "Your child's result is ready. However, access is currently restricted due to an outstanding school fees balance. Kindly contact the school or clear the outstanding balance to access the result.";

export function calculateApplicableOutstandingBalance(
  invoices: readonly InvoiceForBalance[],
  term: TargetTerm,
  scope: ResultFeeClearanceScope,
): number {
  return invoices.reduce((balance, invoice) => {
    if (!OUTSTANDING_STATUSES.has(invoice.status)) return balance;

    const invoiceTerm = invoice.feeSchedule.term;
    const applies = scope === 'CURRENT_TERM'
      ? invoice.feeSchedule.termId === term.id
      : invoiceTerm.academicYear.createdAt.getTime() < term.academicYear.createdAt.getTime()
        || (invoiceTerm.academicYear.id === term.academicYear.id && invoiceTerm.sortOrder <= term.sortOrder);

    return applies ? balance + Math.max(0, invoice.amountDue - invoice.amountPaid) : balance;
  }, 0);
}


export function determineResultAccessStatus(input: {
  restrictionEnabled: boolean;
  overrideEnabled: boolean;
  hasActiveOverride: boolean;
  outstandingBalance: number;
}): ResultAccessStatus {
  if (!input.restrictionEnabled) return 'ACCESSIBLE';
  if (input.outstandingBalance <= 0) return 'ACCESSIBLE';
  if (input.overrideEnabled && input.hasActiveOverride) return 'ACCESSIBLE_ADMIN_OVERRIDE';
  return 'RESTRICTED_OUTSTANDING_FEES';
}

export async function evaluateResultFeeAccess(
  prisma: PrismaClient,
  schoolId: string,
  studentId: string,
  termId: string,
) {
  const evaluations = await evaluateResultFeeAccessForStudents(prisma, schoolId, [studentId], termId);
  const evaluation = evaluations.get(studentId);
  if (!evaluation) throw new Error('Result access context is invalid');
  return evaluation;
}

export async function evaluateResultFeeAccessForStudents(
  prisma: PrismaClient,
  schoolId: string,
  studentIds: readonly string[],
  termId: string,
) {
  const uniqueStudentIds = [...new Set(studentIds)];
  if (uniqueStudentIds.length === 0) return new Map();

  const [school, term] = await Promise.all([
    prisma.school.findUnique({
      where: { id: schoolId },
      select: {
        resultFeeRestrictionEnabled: true,
        resultFeeClearanceScope: true,
        resultFeeAdminOverrideEnabled: true,
      },
    }),
    prisma.term.findFirst({
      where: { id: termId, academicYear: { schoolId } },
      select: {
        id: true,
        sortOrder: true,
        academicYear: { select: { id: true, createdAt: true } },
      },
    }),
  ]);

  if (!school || !term) throw new Error('Result access context is invalid');

  const scope: ResultFeeClearanceScope = school.resultFeeClearanceScope === 'CURRENT_TERM_AND_PREVIOUS'
    ? 'CURRENT_TERM_AND_PREVIOUS'
    : 'CURRENT_TERM';

  const invoiceWhere: Prisma.InvoiceWhereInput = {
    schoolId,
    pupilId: { in: uniqueStudentIds },
    status: { in: ['SENT', 'PART_PAID', 'OVERDUE'] },
    ...(scope === 'CURRENT_TERM'
      ? { feeSchedule: { termId } }
      : { feeSchedule: { term: { academicYear: { createdAt: { lte: term.academicYear.createdAt } } } } }),
  };

  const [invoices, activeOverrides] = await Promise.all([
    prisma.invoice.findMany({
      where: invoiceWhere,
      select: {
        pupilId: true,
        status: true,
        amountDue: true,
        amountPaid: true,
        feeSchedule: {
          select: {
            termId: true,
            term: {
              select: {
                sortOrder: true,
                academicYear: { select: { id: true, createdAt: true } },
              },
            },
          },
        },
      },
    }),
    school.resultFeeAdminOverrideEnabled
      ? prisma.resultAccessOverride.findMany({
        where: { schoolId, studentId: { in: uniqueStudentIds }, academicYearId: term.academicYear.id, termId, revokedAt: null },
        select: { id: true, studentId: true, reason: true, administratorId: true, grantedAt: true },
      })
      : Promise.resolve([]),
  ]);

  const invoicesByStudent = new Map<string, InvoiceForBalance[]>();
  for (const invoice of invoices) {
    const studentInvoices = invoicesByStudent.get(invoice.pupilId) ?? [];
    studentInvoices.push(invoice);
    invoicesByStudent.set(invoice.pupilId, studentInvoices);
  }
  const overrideByStudent = new Map(activeOverrides.map((override) => [override.studentId, override]));

  return new Map(uniqueStudentIds.map((studentId) => {
    const activeOverride = overrideByStudent.get(studentId) ?? null;
    const outstandingBalance = calculateApplicableOutstandingBalance(invoicesByStudent.get(studentId) ?? [], term, scope);
    const status = determineResultAccessStatus({
      restrictionEnabled: school.resultFeeRestrictionEnabled,
      overrideEnabled: school.resultFeeAdminOverrideEnabled,
      hasActiveOverride: Boolean(activeOverride),
      outstandingBalance,
    });

    return [studentId, {
      allowed: status !== 'RESTRICTED_OUTSTANDING_FEES',
      status,
      outstandingBalance,
      override: status === 'ACCESSIBLE_ADMIN_OVERRIDE' ? activeOverride : null,
    }] as const;
  }));
}