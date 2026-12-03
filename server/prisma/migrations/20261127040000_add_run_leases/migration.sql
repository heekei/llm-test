ALTER TABLE "TaskRun" ADD COLUMN "executionOwner" TEXT;
ALTER TABLE "TaskRun" ADD COLUMN "leaseExpiresAt" DATETIME;

CREATE INDEX "TaskRun_status_leaseExpiresAt_idx" ON "TaskRun"("status", "leaseExpiresAt");

UPDATE "TaskRun"
SET "status" = 'interrupted', "error" = 'Run execution was interrupted'
WHERE "executionOwner" IS NULL AND "status" IN ('running', 'pending');
