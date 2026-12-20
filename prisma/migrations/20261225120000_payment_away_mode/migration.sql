-- Modo ausente de los pagos: el dueño no puede recibir ni revisar pagos (viaje, celular
-- apagado). Aditivo y apagado por defecto: ningún negocio cambia hasta encenderlo.
ALTER TABLE "PaymentConfig" ADD COLUMN "awayMode" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "PaymentConfig" ADD COLUMN "awayMessage" TEXT;
ALTER TABLE "PaymentConfig" ADD COLUMN "awayUntil" TIMESTAMP(3);
