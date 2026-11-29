-- Slice 4: Verticals migration

-- Booking (unified table for RENTAL | APPOINTMENT | INQUIRY | BLOCK)
CREATE TABLE "Booking" (
  "id"          TEXT NOT NULL,
  "kind"        TEXT NOT NULL,
  "listingId"   TEXT,
  "providerId"  TEXT NOT NULL,
  "userId"      TEXT,
  "startsAt"    TIMESTAMP(3) NOT NULL,
  "endsAt"      TIMESTAMP(3) NOT NULL,
  "status"      TEXT NOT NULL,
  "details"     JSONB NOT NULL DEFAULT '{}',
  "completedAt" TIMESTAMP(3),
  "confirmedAt" TIMESTAMP(3),
  "disputedAt"  TIMESTAMP(3),
  "reminded"    JSONB NOT NULL DEFAULT '{}',
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Booking_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Booking_providerId_kind_status_startsAt_idx" ON "Booking"("providerId","kind","status","startsAt");
CREATE INDEX "Booking_userId_kind_createdAt_idx" ON "Booking"("userId","kind","createdAt" DESC);
CREATE INDEX "Booking_listingId_kind_startsAt_idx" ON "Booking"("listingId","kind","startsAt");
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "Listing"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "User"("id") ON UPDATE CASCADE;
ALTER TABLE "Booking" ADD CONSTRAINT "Booking_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CandidateProfile
CREATE TABLE "CandidateProfile" (
  "userId"              TEXT NOT NULL,
  "dateOfBirth"         TIMESTAMP(3),
  "nationality"         TEXT,
  "city"                TEXT,
  "maritalStatus"       TEXT,
  "hasDrivingLicense"   BOOLEAN NOT NULL DEFAULT false,
  "licenseCategory"     TEXT,
  "licenseIssueDate"    TIMESTAMP(3),
  "ownsVehicle"         BOOLEAN NOT NULL DEFAULT false,
  "vehicleDetails"      TEXT,
  "education"           JSONB NOT NULL DEFAULT '[]',
  "experience"          JSONB NOT NULL DEFAULT '[]',
  "skills"              TEXT[] DEFAULT ARRAY[]::TEXT[],
  "languages"           JSONB NOT NULL DEFAULT '[]',
  "summary"             TEXT,
  "photoMediaId"        TEXT,
  "cvMediaId"           TEXT,
  "certificateMediaIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "updatedAt"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CandidateProfile_pkey" PRIMARY KEY ("userId")
);
ALTER TABLE "CandidateProfile" ADD CONSTRAINT "CandidateProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- JobApplication
CREATE TABLE "JobApplication" (
  "id"               TEXT NOT NULL,
  "listingId"        TEXT NOT NULL,
  "candidateId"      TEXT NOT NULL,
  "tier"             TEXT NOT NULL,
  "snapshot"         JSONB NOT NULL DEFAULT '{}',
  "documentMediaIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "answers"          JSONB NOT NULL DEFAULT '{}',
  "status"           TEXT NOT NULL DEFAULT 'SUBMITTED',
  "employerNotes"    TEXT,
  "viewedAt"         TIMESTAMP(3),
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "JobApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "JobApplication_listingId_candidateId_key" ON "JobApplication"("listingId","candidateId");
CREATE INDEX "JobApplication_listingId_status_idx" ON "JobApplication"("listingId","status");
CREATE INDEX "JobApplication_candidateId_createdAt_idx" ON "JobApplication"("candidateId","createdAt" DESC);
ALTER TABLE "JobApplication" ADD CONSTRAINT "JobApplication_candidateId_fkey" FOREIGN KEY ("candidateId") REFERENCES "User"("id") ON UPDATE CASCADE;

-- CvBuildRequest
CREATE TABLE "CvBuildRequest" (
  "id"               TEXT NOT NULL,
  "userId"           TEXT NOT NULL,
  "payload"          JSONB NOT NULL DEFAULT '{}',
  "status"           TEXT NOT NULL DEFAULT 'PENDING',
  "assignedTo"       TEXT,
  "deliveredMediaId" TEXT,
  "revisionNote"     TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CvBuildRequest_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CvBuildRequest_userId_createdAt_idx" ON "CvBuildRequest"("userId","createdAt" DESC);
CREATE INDEX "CvBuildRequest_status_idx" ON "CvBuildRequest"("status");
ALTER TABLE "CvBuildRequest" ADD CONSTRAINT "CvBuildRequest_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- BusinessProfile
CREATE TABLE "BusinessProfile" (
  "id"          TEXT NOT NULL,
  "ownerId"     TEXT NOT NULL,
  "type"        TEXT NOT NULL,
  "name"        TEXT NOT NULL,
  "slug"        TEXT NOT NULL,
  "logoUrl"     TEXT,
  "coverUrl"    TEXT,
  "description" TEXT,
  "hours"       JSONB NOT NULL DEFAULT '{}',
  "lat"         DOUBLE PRECISION,
  "lng"         DOUBLE PRECISION,
  "cityId"      TEXT,
  "contacts"    JSONB NOT NULL DEFAULT '{}',
  "verifiedAt"  TIMESTAMP(3),
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BusinessProfile_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BusinessProfile_ownerId_key" ON "BusinessProfile"("ownerId");
CREATE UNIQUE INDEX "BusinessProfile_slug_key" ON "BusinessProfile"("slug");
CREATE INDEX "BusinessProfile_slug_idx" ON "BusinessProfile"("slug");
CREATE INDEX "BusinessProfile_cityId_idx" ON "BusinessProfile"("cityId");
ALTER TABLE "BusinessProfile" ADD CONSTRAINT "BusinessProfile_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON UPDATE CASCADE;

-- BusinessStaff
CREATE TABLE "BusinessStaff" (
  "id"               TEXT NOT NULL,
  "businessId"       TEXT NOT NULL,
  "userId"           TEXT,
  "email"            TEXT NOT NULL,
  "role"             TEXT NOT NULL,
  "inviteTokenHash"  TEXT,
  "inviteExpiresAt"  TIMESTAMP(3),
  "acceptedAt"       TIMESTAMP(3),
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BusinessStaff_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "BusinessStaff_inviteTokenHash_key" ON "BusinessStaff"("inviteTokenHash");
CREATE UNIQUE INDEX "BusinessStaff_businessId_email_key" ON "BusinessStaff"("businessId","email");
CREATE INDEX "BusinessStaff_businessId_idx" ON "BusinessStaff"("businessId");
CREATE INDEX "BusinessStaff_userId_idx" ON "BusinessStaff"("userId");
ALTER TABLE "BusinessStaff" ADD CONSTRAINT "BusinessStaff_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "BusinessProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BusinessStaff" ADD CONSTRAINT "BusinessStaff_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Add businessId FK to Listing (already column exists from slice 2, just add FK)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'Listing_businessId_fkey'
  ) THEN
    ALTER TABLE "Listing" ADD CONSTRAINT "Listing_businessId_fkey"
      FOREIGN KEY ("businessId") REFERENCES "BusinessProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "Listing_businessId_status_idx" ON "Listing"("businessId","status");

-- Add businessId FK to ChatThread (column already exists)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE constraint_name = 'ChatThread_businessId_fkey'
  ) THEN
    ALTER TABLE "ChatThread" ADD CONSTRAINT "ChatThread_businessId_fkey"
      FOREIGN KEY ("businessId") REFERENCES "BusinessProfile"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS "ChatThread_businessId_idx" ON "ChatThread"("businessId");
