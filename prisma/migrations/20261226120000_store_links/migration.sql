-- Links de compra directa y recuperación de carrito por WhatsApp (tienda web).
-- Todo aditivo y apagado por defecto: ningún negocio cambia hasta crear un link o
-- encender la recuperación.

-- Tipo de recordatorio para el carrito abandonado de la web y estado de cierre por chat.
ALTER TYPE "ScheduledMessageType" ADD VALUE IF NOT EXISTS 'WEB_CART';
ALTER TYPE "StoreOrderStatus" ADD VALUE IF NOT EXISTS 'PAGADO_CHAT';

-- Pedido de la tienda: link de compra con el que se abrió.
ALTER TABLE "StoreOrder" ADD COLUMN "linkId" UUID;
CREATE INDEX "StoreOrder_companyId_linkId_idx" ON "StoreOrder"("companyId", "linkId");

-- Evento «link abierto» de la analítica de la tienda.
ALTER TABLE "StoreEvent" ADD COLUMN "linkId" UUID;

-- Configuración de la recuperación por WhatsApp (null = apagada).
ALTER TABLE "StorefrontConfig" ADD COLUMN "whatsappRecovery" JSONB;

CREATE TABLE "StoreLink" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'PERSONAL',
    "productId" UUID NOT NULL,
    "discountType" TEXT NOT NULL DEFAULT 'NONE',
    "discountValue" DECIMAL(12,2),
    "expiresAt" TIMESTAMP(3),
    "maxUses" INTEGER,
    "uses" INTEGER NOT NULL DEFAULT 0,
    "opens" INTEGER NOT NULL DEFAULT 0,
    "customerId" UUID,
    "origin" TEXT NOT NULL DEFAULT 'otro',
    "templateCode" TEXT,
    "label" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdBy" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StoreLink_token_key" ON "StoreLink"("token");
CREATE INDEX "StoreLink_companyId_createdAt_idx" ON "StoreLink"("companyId", "createdAt");
CREATE INDEX "StoreLink_companyId_customerId_productId_idx" ON "StoreLink"("companyId", "customerId", "productId");
ALTER TABLE "StoreLink" ADD CONSTRAINT "StoreLink_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "StoreLinkTemplate" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "productId" UUID NOT NULL,
    "discountType" TEXT NOT NULL DEFAULT 'NONE',
    "discountValue" DECIMAL(12,2),
    "hours" INTEGER NOT NULL DEFAULT 48,
    "origin" TEXT NOT NULL DEFAULT 'oferta_post_venta',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StoreLinkTemplate_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "StoreLinkTemplate_companyId_code_key" ON "StoreLinkTemplate"("companyId", "code");
ALTER TABLE "StoreLinkTemplate" ADD CONSTRAINT "StoreLinkTemplate_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
