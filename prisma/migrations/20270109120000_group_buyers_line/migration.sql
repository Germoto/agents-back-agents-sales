-- Grupos de WhatsApp por línea: grupo de compradores de cada línea (apagado por defecto)
-- y marcas para avisar una sola vez (grupo casi lleno, cuenta sin admin). Aditiva.
ALTER TABLE "WhatsappGroup" ADD COLUMN "buyersGroup" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "WhatsappGroup" ADD COLUMN "nearFullNotifiedAt" TIMESTAMP(3);
ALTER TABLE "WhatsappGroup" ADD COLUMN "notAdminNotifiedAt" TIMESTAMP(3);
