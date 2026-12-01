-- E7b (aditivo): API entrante con clave por negocio, OAuth2 en conexiones y firma de peticiones salientes.
ALTER TYPE "HttpAuthType" ADD VALUE IF NOT EXISTS 'OAUTH2';

ALTER TABLE "HttpConnection" ADD COLUMN IF NOT EXISTS "oauthTokenUrl" TEXT;
ALTER TABLE "HttpConnection" ADD COLUMN IF NOT EXISTS "oauthScope" TEXT;
ALTER TABLE "HttpConnection" ADD COLUMN IF NOT EXISTS "signRequests" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "HttpConnection" ADD COLUMN IF NOT EXISTS "signSecret" TEXT;

CREATE TABLE IF NOT EXISTS "InboundApiKey" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT,
    "keyHash" TEXT,
    "createdBy" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InboundApiKey_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "InboundApiKey_keyHash_key" ON "InboundApiKey"("keyHash");
CREATE INDEX IF NOT EXISTS "InboundApiKey_companyId_createdAt_idx" ON "InboundApiKey"("companyId", "createdAt");
ALTER TABLE "InboundApiKey" DROP CONSTRAINT IF EXISTS "InboundApiKey_companyId_fkey";
ALTER TABLE "InboundApiKey" ADD CONSTRAINT "InboundApiKey_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
