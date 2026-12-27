-- Salud de la línea principal de WhatsApp y ritmo reducido al reconectar. Aditiva.
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "connected" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "statusCheckedAt" TIMESTAMP(3);
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "downSince" TIMESTAMP(3);
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "downNotifiedAt" TIMESTAMP(3);
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "reconnectedAt" TIMESTAMP(3);
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "reconnectMaxPerHour" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "WhatsappLine" ADD COLUMN IF NOT EXISTS "reconnectedAt" TIMESTAMP(3);
