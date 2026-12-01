-- E8 (aditivo): catálogo de integraciones del superadmin e integraciones instaladas por negocio.
CREATE TABLE IF NOT EXISTS "IntegrationTemplate" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "notes" TEXT,
    "manifest" JSONB NOT NULL,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "IntegrationTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "IntegrationTemplate_slug_key" ON "IntegrationTemplate"("slug");

CREATE TABLE IF NOT EXISTS "InstalledIntegration" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "templateId" UUID,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "items" JSONB NOT NULL DEFAULT '{}',
    "installedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "InstalledIntegration_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "InstalledIntegration_companyId_slug_key" ON "InstalledIntegration"("companyId", "slug");
ALTER TABLE "InstalledIntegration" DROP CONSTRAINT IF EXISTS "InstalledIntegration_companyId_fkey";
ALTER TABLE "InstalledIntegration" ADD CONSTRAINT "InstalledIntegration_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
