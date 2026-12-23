-- Aviso «comprobante.sin_validar» y registro de cómo se aprobó. Solo columnas nuevas.
ALTER TABLE "PaymentReceipt" ADD COLUMN IF NOT EXISTS "approvedVia" TEXT;
ALTER TABLE "PaymentReceipt" ADD COLUMN IF NOT EXISTS "unvalidatedNotifiedAt" TIMESTAMP(3);
ALTER TABLE "PaymentConfig" ADD COLUMN IF NOT EXISTS "unvalidatedAlertMinutes" INTEGER NOT NULL DEFAULT 3;
