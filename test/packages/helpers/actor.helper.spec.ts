import { hideLessonExercisesFor } from '@packages/helpers/actor.helper';

describe('hideLessonExercisesFor (S10)', () => {
  const lesson = { id: 'l1', exerciseUrls: [{ key: 'ex.pdf' }] };

  it('keeps exercise files for TUTOR and ADMIN', () => {
    expect(hideLessonExercisesFor(lesson, 'TUTOR').exerciseUrls).toEqual([{ key: 'ex.pdf' }]);
    expect(hideLessonExercisesFor(lesson, 'ADMIN').exerciseUrls).toEqual([{ key: 'ex.pdf' }]);
  });

  it('blanks exercise files for STUDENT and PARENT', () => {
    expect(hideLessonExercisesFor(lesson, 'STUDENT').exerciseUrls).toEqual([]);
    expect(hideLessonExercisesFor(lesson, 'PARENT').exerciseUrls).toEqual([]);
  });

  it('blanks exercise files when the role is missing (fail closed)', () => {
    expect(hideLessonExercisesFor(lesson, undefined).exerciseUrls).toEqual([]);
    expect(hideLessonExercisesFor(lesson, null).exerciseUrls).toEqual([]);
    expect(hideLessonExercisesFor(lesson, '').exerciseUrls).toEqual([]);
    // the original object is not mutated
    expect(lesson.exerciseUrls).toEqual([{ key: 'ex.pdf' }]);
  });
});
