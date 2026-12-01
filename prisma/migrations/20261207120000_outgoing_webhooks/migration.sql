-- Webhooks salientes (aditivo: dos tablas nuevas; ningún negocio tiene webhooks hasta crearlos).
CREATE TABLE "OutgoingWebhook" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "events" JSONB NOT NULL DEFAULT '[]',
    "url" TEXT,
    "actionId" UUID,
    "secret" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OutgoingWebhook_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "OutgoingWebhookEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "webhookId" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastStatus" INTEGER,
    "lastError" TEXT,
    "nextAttemptAt" TIMESTAMP(3) DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutgoingWebhookEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OutgoingWebhook_companyId_idx" ON "OutgoingWebhook"("companyId");
CREATE UNIQUE INDEX "OutgoingWebhookEvent_webhookId_dedupeKey_key" ON "OutgoingWebhookEvent"("webhookId", "dedupeKey");
CREATE INDEX "OutgoingWebhookEvent_status_nextAttemptAt_idx" ON "OutgoingWebhookEvent"("status", "nextAttemptAt");
CREATE INDEX "OutgoingWebhookEvent_companyId_createdAt_idx" ON "OutgoingWebhookEvent"("companyId", "createdAt");

ALTER TABLE "OutgoingWebhook" ADD CONSTRAINT "OutgoingWebhook_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OutgoingWebhookEvent" ADD CONSTRAINT "OutgoingWebhookEvent_webhookId_fkey" FOREIGN KEY ("webhookId") REFERENCES "OutgoingWebhook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
