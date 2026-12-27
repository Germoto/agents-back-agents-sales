-- Líneas independientes: cada pago guarda el chat (y por tanto la línea de WhatsApp) al
-- que pertenece, para que una compra hecha en una línea no cuente en otra. Los pagos
-- anteriores quedan vacíos y se resuelven al leer. Sin FK, como Conversation.lineId.
ALTER TABLE "PaymentReceipt" ADD COLUMN IF NOT EXISTS "conversationId" UUID;
CREATE INDEX IF NOT EXISTS "PaymentReceipt_companyId_conversationId_idx" ON "PaymentReceipt"("companyId", "conversationId");

-- Interruptor del negocio: true = las compras valen en todas sus líneas (como antes).
-- false = cada línea es independiente. Aditiva.
ALTER TABLE "AgentConfig" ADD COLUMN IF NOT EXISTS "shareLinePurchases" BOOLEAN NOT NULL DEFAULT false;
