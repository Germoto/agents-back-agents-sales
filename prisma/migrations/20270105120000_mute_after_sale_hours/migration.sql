-- Plazo (en horas) tras el cual el bot vuelve a atender a un comprador que quedó en
-- atención humana por una venta. NULL = nunca (comportamiento de siempre). Aditiva.
ALTER TABLE "AgentConfig" ADD COLUMN IF NOT EXISTS "muteAfterSaleHours" INTEGER;
