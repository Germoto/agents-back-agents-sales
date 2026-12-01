-- Historial de cambios de integraciones (aditivo: tabla nueva, nada existente cambia).
CREATE TABLE "IntegrationRevision" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" UUID NOT NULL,
    "entityName" TEXT NOT NULL,
    "change" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "changed" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IntegrationRevision_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "IntegrationRevision_companyId_entityType_entityId_createdAt_idx" ON "IntegrationRevision"("companyId", "entityType", "entityId", "createdAt");

ALTER TABLE "IntegrationRevision" ADD CONSTRAINT "IntegrationRevision_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
