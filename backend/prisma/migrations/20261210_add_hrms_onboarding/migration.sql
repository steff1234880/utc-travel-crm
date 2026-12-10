-- Migration: HRMS Employee Joining & Onboarding
-- Additive and idempotent. No table is dropped, no existing row is changed or deleted.
-- Documents and contracts are Google Drive links only (no file storage).

-- 1. Allow an Employee to exist before a system login is created.
--    Existing rows keep their userId; the unique constraint and FK stay as they are.
ALTER TABLE "Employee" ALTER COLUMN "userId" DROP NOT NULL;

-- 2. Concurrency-safe counters (Employment ID: UTC-EMP-0001, ...)
CREATE TABLE IF NOT EXISTS "HrSequence" (
    "key" TEXT NOT NULL PRIMARY KEY,
    "lastValue" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 3. Joining / onboarding details (1:1 with Employee)
CREATE TABLE IF NOT EXISTS "EmployeeOnboarding" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "personalEmail" TEXT,
    "phone" TEXT,
    "gender" TEXT,
    "workLocation" TEXT,
    "probationEndDate" TIMESTAMP(3),
    "emergencyContactName" TEXT,
    "emergencyContactPhone" TEXT,
    "onboardingStatus" TEXT NOT NULL DEFAULT 'IN_PROGRESS',
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmployeeOnboarding_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "EmployeeOnboarding_employeeId_key" ON "EmployeeOnboarding"("employeeId");

-- 4. Employee documents as Google Drive links
CREATE TABLE IF NOT EXISTS "EmployeeDriveDocument" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "documentType" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "driveUrl" TEXT NOT NULL,
    "driveFileId" TEXT,
    "remarks" TEXT NOT NULL,
    "verificationStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "verificationRemarks" TEXT,
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "isArchived" BOOLEAN NOT NULL DEFAULT false,
    "createdById" TEXT,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmployeeDriveDocument_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "EmployeeDriveDocument_employeeId_idx" ON "EmployeeDriveDocument"("employeeId");
CREATE INDEX IF NOT EXISTS "EmployeeDriveDocument_verificationStatus_idx" ON "EmployeeDriveDocument"("verificationStatus");

-- 5. Employment contracts with version history (Drive links)
CREATE TABLE IF NOT EXISTS "EmploymentContract" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "contractType" TEXT NOT NULL,
    "startDate" TIMESTAMP(3) NOT NULL,
    "endDate" TIMESTAMP(3),
    "driveUrl" TEXT NOT NULL,
    "driveFileId" TEXT,
    "remarks" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmploymentContract_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "EmploymentContract_employeeId_version_key" ON "EmploymentContract"("employeeId", "version");
CREATE INDEX IF NOT EXISTS "EmploymentContract_employeeId_idx" ON "EmploymentContract"("employeeId");
CREATE INDEX IF NOT EXISTS "EmploymentContract_status_idx" ON "EmploymentContract"("status");
