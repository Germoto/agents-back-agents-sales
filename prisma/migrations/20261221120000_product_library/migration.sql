-- Biblioteca de productos listos (rubro infoproductos) y kit de marketing.
-- Aditiva: cuatro tablas nuevas; no toca ninguna tabla existente.

CREATE TABLE "LibraryProduct" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT,
    "coverUrl" TEXT,
    "suggestedPrice" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'PEN',
    "published" BOOLEAN NOT NULL DEFAULT false,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "notes" TEXT,
    "access" TEXT NOT NULL DEFAULT 'FREE',
    "manifest" JSONB NOT NULL,
    "summary" JSONB NOT NULL DEFAULT '{}',
    "mediaBytes" INTEGER NOT NULL DEFAULT 0,
    "sourceCompanyId" UUID,
    "sourceProductId" UUID,
    "sourceSyncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LibraryProduct_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LibraryProduct_slug_key" ON "LibraryProduct"("slug");
CREATE INDEX "LibraryProduct_published_sortOrder_idx" ON "LibraryProduct"("published", "sortOrder");

CREATE TABLE "LibraryResource" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "libraryProductId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "url" TEXT,
    "storagePath" TEXT,
    "size" INTEGER NOT NULL DEFAULT 0,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "LibraryResource_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LibraryResource_libraryProductId_sortOrder_idx" ON "LibraryResource"("libraryProductId", "sortOrder");
ALTER TABLE "LibraryResource" ADD CONSTRAINT "LibraryResource_libraryProductId_fkey" FOREIGN KEY ("libraryProductId") REFERENCES "LibraryProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "InstalledLibraryProduct" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "libraryProductId" UUID,
    "productId" UUID,
    "name" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "installedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "InstalledLibraryProduct_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "InstalledLibraryProduct_companyId_idx" ON "InstalledLibraryProduct"("companyId");
CREATE INDEX "InstalledLibraryProduct_libraryProductId_idx" ON "InstalledLibraryProduct"("libraryProductId");
ALTER TABLE "InstalledLibraryProduct" ADD CONSTRAINT "InstalledLibraryProduct_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InstalledLibraryProduct" ADD CONSTRAINT "InstalledLibraryProduct_libraryProductId_fkey" FOREIGN KEY ("libraryProductId") REFERENCES "LibraryProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MarketingResource" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "productId" UUID,
    "libraryProductId" UUID,
    "productName" TEXT NOT NULL DEFAULT '',
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "url" TEXT,
    "storagePath" TEXT,
    "size" INTEGER NOT NULL DEFAULT 0,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketingResource_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MarketingResource_companyId_createdAt_idx" ON "MarketingResource"("companyId", "createdAt");
ALTER TABLE "MarketingResource" ADD CONSTRAINT "MarketingResource_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
