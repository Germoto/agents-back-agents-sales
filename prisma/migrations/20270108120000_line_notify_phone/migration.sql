-- Avisos al dueño desde cada línea: número propio de avisos por línea (opcional).
-- Vacío = el número de avisos del negocio (PaymentConfig.notificationPhone), como siempre.
ALTER TABLE "WhatsappLine" ADD COLUMN "notifyPhone" TEXT;
