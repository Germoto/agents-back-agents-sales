-- Rebajas en el chat: el agente guarda el precio menor que acuerda con el cliente
-- (fijar_precio_acordado), con piso. Aditivo: null = apagado, ningún negocio cambia.
ALTER TABLE "AgentConfig" ADD COLUMN IF NOT EXISTS "priceDealConfig" JSONB;
