-- Enlaces seguros de un solo uso, alcance por acción y dominios permitidos por conexión.
-- Aditiva: columnas con valores neutros y una tabla nueva.
ALTER TABLE "HttpConnection" ADD COLUMN "allowedHosts" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "HttpAction" ADD COLUMN "scope" JSONB;

CREATE TABLE "SecureLink" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" UUID,
    "tokenHash" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecureLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "SecureLink_tokenHash_key" ON "SecureLink"("tokenHash");
CREATE INDEX "SecureLink_companyId_createdAt_idx" ON "SecureLink"("companyId", "createdAt");
ALTER TABLE "SecureLink" ADD CONSTRAINT "SecureLink_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
