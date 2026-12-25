import type { Prisma } from '@prisma/client';

export function buildCountryAuditWhere(input: {
  representativeUserId: string;
  countryCode: string;
  schoolId?: string;
  category?: string;
  outcome?: string;
  from?: Date | null;
  to?: Date | null;
  search?: string;
}): Prisma.PlatformAuditLogWhereInput {
  const search = input.search?.trim();
  return {
    userId: input.representativeUserId,
    actorRole: { in: ['COUNTRY_REP', 'SCHOOL_ADMIN'] },
    AND: [
      {
        OR: [
          { school: { country: input.countryCode } },
          {
            schoolId: null,
            details: { contains: `"countryCode":"${input.countryCode}"` },
          },
        ],
      },
    ],
    ...(input.schoolId ? { schoolId: input.schoolId } : {}),
    ...(input.category ? { category: input.category } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...((input.from || input.to) ? {
      createdAt: {
        ...(input.from ? { gte: input.from } : {}),
        ...(input.to ? { lte: input.to } : {}),
      },
    } : {}),
    ...(search ? {
      OR: [
        { event: { contains: search } },
        { action: { contains: search } },
        { summary: { contains: search } },
        { resourceType: { contains: search } },
        { resourceId: { contains: search } },
        { details: { contains: search } },
        { school: { name: { contains: search } } },
      ],
    } : {}),
  };
}
