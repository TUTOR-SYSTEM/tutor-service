-- Mirror of gateway/drizzle/0013 (gateway owns the schema).
ALTER TABLE "exercises" ADD COLUMN IF NOT EXISTS "submitted_late" BOOLEAN NOT NULL DEFAULT false;
