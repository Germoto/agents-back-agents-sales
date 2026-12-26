-- Videos pesados de Drive enviados como video. Solo columnas nuevas, apagado por defecto.
ALTER TABLE "DigitalDelivery" ADD COLUMN IF NOT EXISTS "driveVideoAttach" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DigitalDelivery" ADD COLUMN IF NOT EXISTS "driveClipSeconds" INTEGER NOT NULL DEFAULT 45;
