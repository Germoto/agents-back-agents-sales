-- Visitante de la tienda web: de dónde llegó (anuncio, clic de Meta, utm). Solo tabla nueva.
CREATE TABLE IF NOT EXISTS "StoreVisitor" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "companyId" UUID NOT NULL,
  "visitorKey" TEXT NOT NULL,
  "customerId" UUID,
  "fbclid" TEXT,
  "fbc" TEXT,
  "fbp" TEXT,
  "utmSource" TEXT,
  "utmMedium" TEXT,
  "utmCampaign" TEXT,
  "utmContent" TEXT,
  "utmTerm" TEXT,
  "adId" TEXT,
  "referrer" TEXT,
  "landingUrl" TEXT,
  "device" TEXT,
  "ip" TEXT,
  "userAgent" TEXT,
  "lastTouch" JSONB,
  "linkedAt" TIMESTAMP(3),
  "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StoreVisitor_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "StoreVisitor_companyId_visitorKey_key" ON "StoreVisitor"("companyId", "visitorKey");
CREATE INDEX IF NOT EXISTS "StoreVisitor_companyId_customerId_lastSeenAt_idx" ON "StoreVisitor"("companyId", "customerId", "lastSeenAt");
CREATE INDEX IF NOT EXISTS "StoreVisitor_companyId_adId_firstSeenAt_idx" ON "StoreVisitor"("companyId", "adId", "firstSeenAt");
DO $$ BEGIN
  ALTER TABLE "StoreVisitor" ADD CONSTRAINT "StoreVisitor_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
