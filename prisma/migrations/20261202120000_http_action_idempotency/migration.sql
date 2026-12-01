-- Acciones HTTP: llave de idempotencia automática (cabecera hacia la API externa).
-- Aditiva: apagada por defecto, las acciones existentes no cambian.
ALTER TABLE "HttpAction" ADD COLUMN "idempotencyAuto" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "HttpAction" ADD COLUMN "idempotencyHeader" TEXT;
