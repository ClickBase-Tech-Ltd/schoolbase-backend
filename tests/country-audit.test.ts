import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCountryAuditWhere } from '../src/services/country-audit.js';

test('country audit filter is restricted to the representative and assigned country', () => {
  const where = buildCountryAuditWhere({
    representativeUserId: 'representative-1',
    countryCode: 'NG',
  });

  assert.equal(where.userId, 'representative-1');
  assert.deepEqual(where.actorRole, { in: ['COUNTRY_REP', 'SCHOOL_ADMIN'] });
  assert.deepEqual(where.AND, [
    {
      OR: [
        { school: { country: 'NG' } },
        { schoolId: null, details: { contains: '"countryCode":"NG"' } },
      ],
    },
  ]);
});

test('country audit filter allows school and date restrictions', () => {
  const from = new Date('2026-12-01T00:00:00Z');
  const to = new Date('2026-12-23T23:59:59Z');
  const where = buildCountryAuditWhere({
    representativeUserId: 'representative-1',
    countryCode: 'GH',
    schoolId: 'school-1',
    category: 'COUNTRY_OPERATIONS',
    outcome: 'SUCCESS',
    from,
    to,
  });

  assert.equal(where.schoolId, 'school-1');
  assert.equal(where.category, 'COUNTRY_OPERATIONS');
  assert.equal(where.outcome, 'SUCCESS');
  assert.deepEqual(where.createdAt, { gte: from, lte: to });
});

test('country audit filter adds search terms across audit content and school name', () => {
  const where = buildCountryAuditWhere({
    representativeUserId: 'representative-1',
    countryCode: 'NG',
    search: 'renewal',
  });

  assert.ok(Array.isArray(where.OR));
  assert.equal(where.OR?.some((condition) => 'summary' in condition), true);
  assert.equal(where.OR?.some((condition) => 'school' in condition), true);
});
