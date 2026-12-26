-- Clave pública de Mercado Pago: hace falta para cobrar Yape con código de aprobación. Solo columna nueva.
ALTER TABLE "PaymentConfig" ADD COLUMN IF NOT EXISTS "mpPublicKey" TEXT;
