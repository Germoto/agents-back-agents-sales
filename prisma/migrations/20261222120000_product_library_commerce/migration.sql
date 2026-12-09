-- Biblioteca de productos: capa comercial, visibilidad por negocio y vitrina en la landing.
-- Aditiva: columnas nuevas con valor por defecto (todo sigue gratis y visible para todos),
-- dos tablas nuevas y un valor nuevo en dos enums.

ALTER TYPE "VoucherType" ADD VALUE IF NOT EXISTS 'LIBRARY';
ALTER TYPE "CreditTxType" ADD VALUE IF NOT EXISTS 'LIBRARY_PURCHASE';

ALTER TABLE "Voucher" ADD COLUMN "libraryProductId" UUID;

ALTER TABLE "LibraryProduct" ADD COLUMN "pricePen" DECIMAL(10,2);
ALTER TABLE "LibraryProduct" ADD COLUMN "offerPricePen" DECIMAL(10,2);
ALTER TABLE "LibraryProduct" ADD COLUMN "offerEndsAt" TIMESTAMP(3);
ALTER TABLE "LibraryProduct" ADD COLUMN "includedPlanIds" UUID[] DEFAULT ARRAY[]::UUID[];
ALTER TABLE "LibraryProduct" ADD COLUMN "visibility" TEXT NOT NULL DEFAULT 'ALL';
ALTER TABLE "LibraryProduct" ADD COLUMN "showInLanding" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "LibraryProductCompany" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "libraryProductId" UUID NOT NULL,
    "companyId" UUID NOT NULL,
    CONSTRAINT "LibraryProductCompany_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LibraryProductCompany_libraryProductId_companyId_key" ON "LibraryProductCompany"("libraryProductId", "companyId");
CREATE INDEX "LibraryProductCompany_companyId_idx" ON "LibraryProductCompany"("companyId");
ALTER TABLE "LibraryProductCompany" ADD CONSTRAINT "LibraryProductCompany_libraryProductId_fkey" FOREIGN KEY ("libraryProductId") REFERENCES "LibraryProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LibraryProductCompany" ADD CONSTRAINT "LibraryProductCompany_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "LibraryEntitlement" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "libraryProductId" UUID,
    "productName" TEXT NOT NULL,
    "via" TEXT NOT NULL,
    "pricePaidPen" DECIMAL(10,2) NOT NULL DEFAULT 0,
    "voucherId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LibraryEntitlement_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LibraryEntitlement_companyId_libraryProductId_key" ON "LibraryEntitlement"("companyId", "libraryProductId");
CREATE INDEX "LibraryEntitlement_libraryProductId_idx" ON "LibraryEntitlement"("libraryProductId");
ALTER TABLE "LibraryEntitlement" ADD CONSTRAINT "LibraryEntitlement_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "LibraryEntitlement" ADD CONSTRAINT "LibraryEntitlement_libraryProductId_fkey" FOREIGN KEY ("libraryProductId") REFERENCES "LibraryProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;
