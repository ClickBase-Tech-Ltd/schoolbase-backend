import assert from 'node:assert/strict';
import test from 'node:test';
import {
  calculateApplicableOutstandingBalance,
  determineResultAccessStatus,
} from '../result-access.js';

const yearOne = { id: 'year-1', createdAt: new Date('2025-01-01T00:00:00Z') };
const yearTwo = { id: 'year-2', createdAt: new Date('2026-01-01T00:00:00Z') };
const term = { id: 'term-2', sortOrder: 2, academicYear: yearTwo };

function invoice(input: {
  termId: string;
  termOrder: number;
  year: typeof yearOne | typeof yearTwo;
  amountDue: number;
  amountPaid: number;
  status?: string;
}) {
  return {
    status: input.status ?? 'PART_PAID',
    amountDue: input.amountDue,
    amountPaid: input.amountPaid,
    feeSchedule: {
      termId: input.termId,
      term: { sortOrder: input.termOrder, academicYear: input.year },
    },
  };
}

test('current-term scope ignores earlier terms and other sessions', () => {
  const invoices = [
    invoice({ termId: 'term-1', termOrder: 1, year: yearTwo, amountDue: 10000, amountPaid: 0 }),
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 8000, amountPaid: 3000 }),
    invoice({ termId: 'term-3', termOrder: 3, year: yearTwo, amountDue: 9000, amountPaid: 0 }),
    invoice({ termId: 'old-term', termOrder: 3, year: yearOne, amountDue: 5000, amountPaid: 0 }),
  ];

  assert.equal(calculateApplicableOutstandingBalance(invoices, term, 'CURRENT_TERM'), 5000);
});


test('previous-balance scope includes older sessions and earlier terms, but not future terms', () => {
  const invoices = [
    invoice({ termId: 'term-1', termOrder: 1, year: yearTwo, amountDue: 10000, amountPaid: 4000 }),
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 8000, amountPaid: 3000 }),
    invoice({ termId: 'term-3', termOrder: 3, year: yearTwo, amountDue: 9000, amountPaid: 0 }),
    invoice({ termId: 'old-term', termOrder: 3, year: yearOne, amountDue: 5000, amountPaid: 1000 }),
  ];

  assert.equal(calculateApplicableOutstandingBalance(invoices, term, 'CURRENT_TERM_AND_PREVIOUS'), 15000);
});

test('paid and voided invoices do not contribute; partial and reversed payments use current amountPaid', () => {
  const invoices = [
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 10000, amountPaid: 10000, status: 'PAID' }),
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 5000, amountPaid: 0, status: 'VOIDED' }),
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 12000, amountPaid: 7000 }),
    invoice({ termId: 'term-2', termOrder: 2, year: yearTwo, amountDue: 9000, amountPaid: 2000 }),
  ];

  assert.equal(calculateApplicableOutstandingBalance(invoices, term, 'CURRENT_TERM'), 12000);
});

test('access status handles disabled restriction, clearance, active override, and revoked override', () => {
  assert.equal(determineResultAccessStatus({ restrictionEnabled: false, overrideEnabled: true, hasActiveOverride: false, outstandingBalance: 1 }), 'ACCESSIBLE');
  assert.equal(determineResultAccessStatus({ restrictionEnabled: true, overrideEnabled: false, hasActiveOverride: false, outstandingBalance: 0 }), 'ACCESSIBLE');
  assert.equal(determineResultAccessStatus({ restrictionEnabled: true, overrideEnabled: false, hasActiveOverride: false, outstandingBalance: 1 }), 'RESTRICTED_OUTSTANDING_FEES');
  assert.equal(determineResultAccessStatus({ restrictionEnabled: true, overrideEnabled: true, hasActiveOverride: true, outstandingBalance: 1 }), 'ACCESSIBLE_ADMIN_OVERRIDE');
  assert.equal(determineResultAccessStatus({ restrictionEnabled: true, overrideEnabled: true, hasActiveOverride: true, outstandingBalance: 0 }), 'ACCESSIBLE');
  assert.equal(determineResultAccessStatus({ restrictionEnabled: true, overrideEnabled: true, hasActiveOverride: false, outstandingBalance: 1 }), 'RESTRICTED_OUTSTANDING_FEES');
});