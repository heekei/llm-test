CREATE TABLE "SandboxReservation" (
    "runId" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL
);

CREATE UNIQUE INDEX "SandboxReservation_name_key" ON "SandboxReservation"("name");
