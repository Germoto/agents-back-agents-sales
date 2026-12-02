-- E9 (aditivo): URL de avisos entrantes por conexión y registro de avisos recibidos.
CREATE TABLE IF NOT EXISTS "InboundHook" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "connectionId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" TEXT NOT NULL,
    "secret" TEXT,
    "secretSource" TEXT NOT NULL DEFAULT 'FLOWAPP',
    "signMode" TEXT NOT NULL DEFAULT 'HMAC_HEX',
    "signHeader" TEXT NOT NULL DEFAULT 'X-Signature',
    "eventField" TEXT NOT NULL DEFAULT 'evento',
    "idField" TEXT NOT NULL DEFAULT 'id',
    "ignoreOrigin" JSONB,
    "rules" JSONB NOT NULL DEFAULT '[]',
    "active" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InboundHook_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "InboundHook_connectionId_key" ON "InboundHook"("connectionId");
CREATE UNIQUE INDEX IF NOT EXISTS "InboundHook_tokenHash_key" ON "InboundHook"("tokenHash");
CREATE INDEX IF NOT EXISTS "InboundHook_companyId_idx" ON "InboundHook"("companyId");
ALTER TABLE "InboundHook" DROP CONSTRAINT IF EXISTS "InboundHook_companyId_fkey";
ALTER TABLE "InboundHook" ADD CONSTRAINT "InboundHook_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InboundHook" DROP CONSTRAINT IF EXISTS "InboundHook_connectionId_fkey";
ALTER TABLE "InboundHook" ADD CONSTRAINT "InboundHook_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "HttpConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "InboundHookEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "hookId" UUID NOT NULL,
    "externalId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'RECIBIDO',
    "results" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "InboundHookEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "InboundHookEvent_hookId_externalId_key" ON "InboundHookEvent"("hookId", "externalId");
CREATE INDEX IF NOT EXISTS "InboundHookEvent_companyId_createdAt_idx" ON "InboundHookEvent"("companyId", "createdAt");
ALTER TABLE "InboundHookEvent" DROP CONSTRAINT IF EXISTS "InboundHookEvent_hookId_fkey";
ALTER TABLE "InboundHookEvent" ADD CONSTRAINT "InboundHookEvent_hookId_fkey" FOREIGN KEY ("hookId") REFERENCES "InboundHook"("id") ON DELETE CASCADE ON UPDATE CASCADE;
