-- CreateTable
CREATE TABLE "BlindReview" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "runAId" TEXT NOT NULL,
    "runBId" TEXT NOT NULL,
    "verdict" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BlindReview_runAId_fkey" FOREIGN KEY ("runAId") REFERENCES "TaskRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "BlindReview_runBId_fkey" FOREIGN KEY ("runBId") REFERENCES "TaskRun" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "BlindReview_runAId_idx" ON "BlindReview"("runAId");

-- CreateIndex
CREATE INDEX "BlindReview_runBId_idx" ON "BlindReview"("runBId");
