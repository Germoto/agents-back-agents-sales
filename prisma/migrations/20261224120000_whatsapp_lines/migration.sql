-- Varias líneas de WhatsApp por negocio. La línea principal sigue en "WhatsappConfig"
-- y no se toca: las líneas adicionales van en una tabla nueva.
-- Aditiva: una tabla nueva y columnas opcionales o con valor por defecto. No se modifica
-- ni se elimina ningún índice existente; el código anterior funciona sobre esta base.

CREATE TABLE "WhatsappLine" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "companyId" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "account" TEXT,
    "phone" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "statusCheckedAt" TIMESTAMP(3),
    "downSince" TIMESTAMP(3),
    "downNotifiedAt" TIMESTAMP(3),
    "maxPerHour" INTEGER,
    "groupAddPacing" JSONB,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WhatsappLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsappLine_account_key" ON "WhatsappLine"("account");
CREATE UNIQUE INDEX "WhatsappLine_phone_key" ON "WhatsappLine"("phone");
CREATE INDEX "WhatsappLine_companyId_idx" ON "WhatsappLine"("companyId");

ALTER TABLE "WhatsappLine" ADD CONSTRAINT "WhatsappLine_companyId_fkey"
    FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Cupo de líneas adicionales por negocio. 0 = la función no existe para él.
ALTER TABLE "Company" ADD COLUMN "extraWhatsappLines" INTEGER NOT NULL DEFAULT 0;

-- Línea de cada chat, clic de anuncio y grupo. NULL = línea principal (todo lo actual).
ALTER TABLE "Conversation" ADD COLUMN "lineId" UUID;
CREATE INDEX "Conversation_companyId_lineId_idx" ON "Conversation"("companyId", "lineId");
ALTER TABLE "AdTouch" ADD COLUMN "lineId" UUID;
ALTER TABLE "WhatsappGroup" ADD COLUMN "lineId" UUID;

-- Línea por la que la tienda web le escribe al comprador. NULL = línea principal.
ALTER TABLE "StorefrontConfig" ADD COLUMN "whatsappLineId" UUID;
