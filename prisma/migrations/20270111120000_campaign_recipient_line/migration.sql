-- Campañas por línea: cada destinatario guarda el chat y la línea por la que sale.
-- Aditiva: los destinatarios anteriores quedan vacíos (línea principal, como siempre).
ALTER TABLE "CampaignRecipient" ADD COLUMN "conversationId" UUID;
ALTER TABLE "CampaignRecipient" ADD COLUMN "lineId" UUID;
-- Cuenta de envíos de la última hora por línea (tope por hora compartido con recordatorios).
CREATE INDEX "CampaignRecipient_companyId_lineId_sentAt_idx" ON "CampaignRecipient"("companyId", "lineId", "sentAt");
