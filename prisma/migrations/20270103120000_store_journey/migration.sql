-- Recorrido del cliente en la tienda web. Solo columnas e índices nuevos; apagado por defecto.
ALTER TABLE "StoreEvent" ADD COLUMN IF NOT EXISTS "visitorId" TEXT;
ALTER TABLE "StoreEvent" ADD COLUMN IF NOT EXISTS "customerId" UUID;
ALTER TABLE "StoreEvent" ADD COLUMN IF NOT EXISTS "eventId" TEXT;
ALTER TABLE "StoreEvent" ADD COLUMN IF NOT EXISTS "meta" JSONB;
ALTER TABLE "StoreEvent" ADD COLUMN IF NOT EXISTS "capiStatus" TEXT;
CREATE INDEX IF NOT EXISTS "StoreEvent_companyId_customerId_createdAt_idx" ON "StoreEvent"("companyId", "customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "StoreEvent_companyId_visitorId_idx" ON "StoreEvent"("companyId", "visitorId");
CREATE INDEX IF NOT EXISTS "StoreEvent_capiStatus_createdAt_idx" ON "StoreEvent"("capiStatus", "createdAt");
ALTER TABLE "MetaCapiConfig" ADD COLUMN IF NOT EXISTS "storeJourney" BOOLEAN NOT NULL DEFAULT false;
