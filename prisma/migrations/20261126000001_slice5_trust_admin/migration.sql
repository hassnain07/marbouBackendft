-- Slice 5: Trust + Admin + Content

-- ─── Report ───────────────────────────────────────────────────────────────────
CREATE TABLE "Report" (
  "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "reporterId"  TEXT NOT NULL,
  "targetType"  TEXT NOT NULL,
  "targetId"    TEXT NOT NULL,
  "reason"      TEXT NOT NULL,
  "note"        TEXT,
  "status"      TEXT NOT NULL DEFAULT 'OPEN',
  "priority"    INTEGER NOT NULL DEFAULT 0,
  "resolvedBy"  TEXT,
  "resolvedAt"  TIMESTAMP(3),
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Report_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Report_reporter_target_open_uidx"
  ON "Report" ("reporterId", "targetType", "targetId")
  WHERE "status" = 'OPEN';
CREATE INDEX "Report_status_priority_idx" ON "Report" ("status", "priority" DESC);
CREATE INDEX "Report_targetType_targetId_idx" ON "Report" ("targetType", "targetId");

-- ─── ModerationAction ─────────────────────────────────────────────────────────
CREATE TABLE "ModerationAction" (
  "id"               TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "adminId"          TEXT,
  "targetType"       TEXT NOT NULL,
  "targetId"         TEXT NOT NULL,
  "action"           TEXT NOT NULL,
  "reasonCode"       TEXT NOT NULL,
  "note"             TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "appealMessage"    TEXT,
  "appealStatus"     TEXT,
  "appealAt"         TIMESTAMP(3),
  "appealDecidedBy"  TEXT,
  "appealNote"       TEXT,
  CONSTRAINT "ModerationAction_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ModerationAction_targetType_targetId_idx" ON "ModerationAction" ("targetType", "targetId");
CREATE INDEX "ModerationAction_appealStatus_idx" ON "ModerationAction" ("appealStatus") WHERE "appealStatus" IS NOT NULL;

-- ─── Blacklist ────────────────────────────────────────────────────────────────
CREATE TABLE "Blacklist" (
  "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "type"        TEXT NOT NULL,
  "value"       TEXT NOT NULL,
  "note"        TEXT,
  "createdBy"   TEXT NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Blacklist_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Blacklist_type_value_key" UNIQUE ("type", "value")
);

-- ─── Review ───────────────────────────────────────────────────────────────────
CREATE TABLE "Review" (
  "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "reviewerId"  TEXT NOT NULL,
  "subjectId"   TEXT NOT NULL,
  "context"     TEXT NOT NULL,
  "contextRef"  TEXT NOT NULL,
  "rating"      INTEGER NOT NULL,
  "body"        TEXT,
  "status"      TEXT NOT NULL DEFAULT 'VISIBLE',
  "reply"       TEXT,
  "repliedAt"   TIMESTAMP(3),
  "hiddenBy"    TEXT,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Review_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Review_reviewer_context_ref_key" UNIQUE ("reviewerId", "context", "contextRef")
);
CREATE INDEX "Review_subjectId_status_idx" ON "Review" ("subjectId", "status");

-- ─── ContentBlock ─────────────────────────────────────────────────────────────
CREATE TABLE "ContentBlock" (
  "id"        TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "type"      TEXT NOT NULL,
  "slug"      TEXT NOT NULL,
  "titleAr"   TEXT NOT NULL,
  "titleEn"   TEXT NOT NULL,
  "bodyAr"    TEXT,
  "bodyEn"    TEXT,
  "data"      JSONB NOT NULL DEFAULT '{}',
  "startsAt"  TIMESTAMP(3),
  "endsAt"    TIMESTAMP(3),
  "order"     INTEGER NOT NULL DEFAULT 0,
  "published" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ContentBlock_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ContentBlock_type_slug_key" UNIQUE ("type", "slug")
);
CREATE INDEX "ContentBlock_type_published_idx" ON "ContentBlock" ("type", "published");

-- ─── LegalDocumentVersion ─────────────────────────────────────────────────────
CREATE TABLE "LegalDocumentVersion" (
  "id"                 TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "type"               TEXT NOT NULL,
  "version"            INTEGER NOT NULL,
  "titleAr"            TEXT NOT NULL,
  "titleEn"            TEXT NOT NULL,
  "bodyAr"             TEXT NOT NULL,
  "bodyEn"             TEXT NOT NULL,
  "effectiveAt"        TIMESTAMP(3) NOT NULL,
  "requiresAcceptance" BOOLEAN NOT NULL DEFAULT false,
  "createdBy"          TEXT NOT NULL,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LegalDocumentVersion_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LegalDocumentVersion_type_version_key" UNIQUE ("type", "version")
);
CREATE INDEX "LegalDocumentVersion_type_effectiveAt_idx" ON "LegalDocumentVersion" ("type", "effectiveAt" DESC);

-- ─── LegalAcceptance ──────────────────────────────────────────────────────────
CREATE TABLE "LegalAcceptance" (
  "id"         TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "userId"     TEXT NOT NULL,
  "documentId" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LegalAcceptance_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LegalAcceptance_userId_documentId_key" UNIQUE ("userId", "documentId")
);

-- ─── SupportTicket ────────────────────────────────────────────────────────────
CREATE TABLE "SupportTicket" (
  "id"         TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "userId"     TEXT,
  "email"      TEXT,
  "subject"    TEXT NOT NULL,
  "category"   TEXT,
  "status"     TEXT NOT NULL DEFAULT 'OPEN',
  "assignedTo" TEXT,
  "messages"   JSONB NOT NULL DEFAULT '[]',
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "SupportTicket_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SupportTicket_userId_idx" ON "SupportTicket" ("userId");
CREATE INDEX "SupportTicket_status_idx" ON "SupportTicket" ("status");

-- ─── Broadcast ────────────────────────────────────────────────────────────────
CREATE TABLE "Broadcast" (
  "id"          TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "titleAr"     TEXT NOT NULL,
  "titleEn"     TEXT NOT NULL,
  "bodyAr"      TEXT NOT NULL,
  "bodyEn"      TEXT NOT NULL,
  "audience"    JSONB NOT NULL DEFAULT '{}',
  "scheduledAt" TIMESTAMP(3),
  "status"      TEXT NOT NULL DEFAULT 'DRAFT',
  "sentAt"      TIMESTAMP(3),
  "stats"       JSONB NOT NULL DEFAULT '{}',
  "createdBy"   TEXT NOT NULL,
  "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Broadcast_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Broadcast_status_scheduledAt_idx" ON "Broadcast" ("status", "scheduledAt");

-- ─── Payment ──────────────────────────────────────────────────────────────────
CREATE SEQUENCE IF NOT EXISTS payment_invoice_seq START 1;

CREATE TABLE "Payment" (
  "id"             TEXT NOT NULL DEFAULT gen_random_uuid()::text,
  "userId"         TEXT NOT NULL,
  "purpose"        TEXT NOT NULL,
  "refId"          TEXT,
  "amount"         DECIMAL(18,2) NOT NULL,
  "currency"       TEXT NOT NULL,
  "method"         TEXT NOT NULL DEFAULT 'BANKAK',
  "reference"      TEXT NOT NULL,
  "receiptMediaId" TEXT,
  "receiptHash"    TEXT,
  "state"          TEXT NOT NULL DEFAULT 'PENDING',
  "reason"         TEXT,
  "note"           TEXT,
  "decidedBy"      TEXT,
  "decidedAt"      TIMESTAMP(3),
  "flags"          TEXT[] NOT NULL DEFAULT '{}',
  "invoiceNo"      INTEGER UNIQUE,
  "refOf"          TEXT,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Payment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Payment_userId_reference_key" UNIQUE ("userId", "reference")
);
CREATE INDEX "Payment_reference_idx" ON "Payment" ("reference");
CREATE INDEX "Payment_receiptHash_idx" ON "Payment" ("receiptHash") WHERE "receiptHash" IS NOT NULL;
CREATE INDEX "Payment_state_createdAt_idx" ON "Payment" ("state", "createdAt" DESC);
CREATE INDEX "Payment_userId_idx" ON "Payment" ("userId");

-- ─── CvBuildRequest: add deliveredAt ─────────────────────────────────────────
ALTER TABLE "CvBuildRequest" ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3);
