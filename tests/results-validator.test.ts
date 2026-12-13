import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PrismaClient } from '@prisma/client';
import { ResultsValidator } from '../src/domain/results/ResultsValidator.ts';
import { DEFAULT_ASSESSMENT_COMPONENTS } from '../src/services/result-score-calculation.ts';

const activePupils = [
  { id: 'active-1', firstName: 'Ada', lastName: 'One', isActive: true, status: 'ACTIVE' },
  { id: 'active-2', firstName: 'Ben', lastName: 'Two', isActive: true, status: 'ACTIVE' },
];
const inactivePupil = {
  id: 'inactive-1',
  firstName: 'Cal',
  lastName: 'Three',
  isActive: false,
  status: 'INACTIVE',
};

function makeResult(
  pupil: typeof activePupils[number] | typeof inactivePupil,
  totalScore: number | null,
  subject: { id?: string | null; name?: string | null } = {},
) {
  const isComplete = totalScore !== null;
  const scoreRatio = (totalScore ?? 0) / 100;
  return {
    pupilId: pupil.id,
    pupil,
    subjectId: subject.id ?? null,
    subject: subject.name ?? null,
    totalScore,
    grade: isComplete ? 'F' : null,
    classPosition: isComplete ? 1 : null,
    subjectPosition: isComplete ? 1 : null,
    participationStatus: 'ENROLLED',
    caScore: isComplete ? 20 * scoreRatio : null,
    testScore: isComplete ? 20 * scoreRatio : null,
    examScore: isComplete ? 60 * scoreRatio : null,
    scores: null,
  };
}

function makeValidator(
  results: ReturnType<typeof makeResult>[],
  subjectNames: string[] = [],
  electiveNames: string[] = [],
) {
  const assessment = {
    id: 'assessment-1',
    schoolId: 'school-1',
    phase: 'PRIMARY',
    classId: null,
    class: null,
    componentData: JSON.stringify({ components: DEFAULT_ASSESSMENT_COMPONENTS }),
    results,
  };
  const classRows = [
    {
      pupils: [...activePupils, inactivePupil],
      subjectClasses: subjectNames.map((name, index) => ({
        isElective: electiveNames.includes(name),
        subject: { id: `subject-${index + 1}`, name },
      })),
    },
  ];
  const prisma = {
    assessment: { findFirst: async () => assessment },
    gradingScale: { findMany: async () => [] },
    class: { findMany: async () => classRows },
  } as unknown as PrismaClient;

  return new ResultsValidator(prisma);
}

describe('ResultsValidator active roster coverage', () => {
  it('reports missing active pupil coverage as a non-blocking review warning', async () => {
    const validator = makeValidator([
      makeResult(activePupils[0], 0),
      makeResult(inactivePupil, 70),
    ]);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');
    const coverageWarning = validation.warnings.find((warning) => warning.field === 'studentCoverage');

    assert.equal(validation.isValid, true);
    assert.ok(coverageWarning);
    assert.deepEqual(coverageWarning.details, { expected: 2, recorded: 1, missing: 1 });
    assert.equal(validation.blockers.some((blocker) => blocker.field === 'studentCoverage'), false);
  });

  it('retains but does not require incomplete saved rows for inactive pupils', async () => {
    const validator = makeValidator([
      makeResult(activePupils[0], 0),
      makeResult(activePupils[1], 80),
      makeResult(inactivePupil, null),
    ]);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, true);
    assert.deepEqual(validation.blockers, []);
  });

  it('recognizes legacy subject-name results for active pupils and ignores inactive pupils', async () => {
    const validator = makeValidator([
      makeResult(activePupils[0], 75, { name: '  Mathematics  ' }),
      makeResult(activePupils[1], 80, { name: 'mathematics' }),
    ], ['Mathematics']);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, true);
    assert.deepEqual(validation.blockers, []);
  });

  it('blocks unconfirmed elective participation while preserving review samples', async () => {
    const validator = makeValidator([
      makeResult(activePupils[0], 75, { id: 'subject-1', name: 'Mathematics' }),
      makeResult(activePupils[1], 80, { id: 'subject-1', name: 'Mathematics' }),
      makeResult(activePupils[0], 70, { id: 'subject-2', name: 'Art' }),
    ], ['Mathematics', 'Art'], ['Art']);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');
    const subjectCoverageWarning = validation.warnings.find((warning) => warning.field === 'subjectCoverage');

    assert.equal(validation.isValid, false);
    assert.ok(subjectCoverageWarning);
    assert.equal(subjectCoverageWarning.details?.count, 1);
    assert.ok(validation.blockers.some((blocker) => blocker.field === 'electiveParticipation'));
    assert.equal(validation.blockers.some((blocker) => blocker.field === 'subjectCoverage'), false);
  });

  it('allows explicitly non-participating pupils to omit elective scores and positions', async () => {
    const notTaking = {
      ...makeResult(activePupils[1], null, { id: 'subject-2', name: 'Art' }),
      participationStatus: 'NOT_TAKING',
    };
    const validator = makeValidator([
      makeResult(activePupils[0], 75, { id: 'subject-1', name: 'Mathematics' }),
      makeResult(activePupils[1], 80, { id: 'subject-1', name: 'Mathematics' }),
      makeResult(activePupils[0], 70, { id: 'subject-2', name: 'Art' }),
      notTaking,
    ], ['Mathematics', 'Art'], ['Art']);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, true);
    assert.deepEqual(validation.blockers, []);
  });

  it('blocks missing core subject results', async () => {
    const validator = makeValidator([
      makeResult(activePupils[0], 75, { id: 'subject-1', name: 'Mathematics' }),
      makeResult(activePupils[1], 80, { id: 'subject-1', name: 'Mathematics' }),
    ], ['Mathematics', 'English']);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, false);
    assert.ok(validation.blockers.some((blocker) => blocker.field === 'subjectCoverage'));
  });

  it('continues to block assessments with invalid scores', async () => {
    const validator = makeValidator([makeResult(activePupils[0], 101)]);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, false);
    assert.ok(validation.blockers.some((blocker) => blocker.field === 'scoreRange'));
  });

  it('continues to block assessments with no recorded results', async () => {
    const validator = makeValidator([]);

    const validation = await validator.validateAssessmentResults('assessment-1', 'school-1');

    assert.equal(validation.isValid, false);
    assert.ok(validation.blockers.some((blocker) => blocker.field === 'results'));
  });
});
