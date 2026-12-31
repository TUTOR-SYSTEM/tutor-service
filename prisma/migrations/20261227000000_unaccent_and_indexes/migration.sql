-- Accent-insensitive search (classes, curriculums) calls unaccent().
CREATE EXTENSION IF NOT EXISTS unaccent;

CREATE INDEX IF NOT EXISTS "classes_tutor_id_idx" ON "classes"("tutor_id");
CREATE INDEX IF NOT EXISTS "class_students_student_id_idx" ON "class_students"("student_id");
CREATE INDEX IF NOT EXISTS "schedules_class_id_idx" ON "schedules"("class_id");
CREATE INDEX IF NOT EXISTS "class_sessions_class_id_idx" ON "class_sessions"("class_id");
CREATE INDEX IF NOT EXISTS "exercises_tutor_id_idx" ON "exercises"("tutor_id");
CREATE INDEX IF NOT EXISTS "exercises_student_id_idx" ON "exercises"("student_id");

-- File-access checks use jsonb containment (@>).
CREATE INDEX IF NOT EXISTS "class_sessions_theory_urls_idx" ON "class_sessions" USING GIN ("theory_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "class_sessions_exercise_urls_idx" ON "class_sessions" USING GIN ("exercise_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "lessons_theory_urls_idx" ON "lessons" USING GIN ("theory_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "lessons_exercise_urls_idx" ON "lessons" USING GIN ("exercise_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "exercises_issue_urls_idx" ON "exercises" USING GIN ("issue_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "exercises_exercise_urls_idx" ON "exercises" USING GIN ("exercise_urls" jsonb_path_ops);
CREATE INDEX IF NOT EXISTS "exercises_answer_key_urls_idx" ON "exercises" USING GIN ("answer_key_urls" jsonb_path_ops);
