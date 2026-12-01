-- Pedido vinculado a una Acción HTTP (reserva o pedido de un sistema externo).
-- Aditiva: columnas opcionales; los pedidos existentes quedan con null y no cambian.
ALTER TABLE "Order" ADD COLUMN "externalRef" TEXT;
ALTER TABLE "Order" ADD COLUMN "externalActionId" UUID;
ALTER TABLE "Order" ADD COLUMN "expiresAt" TIMESTAMP(3);
ALTER TABLE "HttpAction" ADD COLUMN "createOrder" JSONB;

CREATE INDEX "Order_companyId_externalRef_idx" ON "Order"("companyId", "externalRef");
CREATE INDEX "Order_expiresAt_idx" ON "Order"("expiresAt");
