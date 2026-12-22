-- Caché del texto fijo del agente (solo Anthropic). Aditivo: false = apagado,
-- ningún negocio cambia hasta que se encienda.
ALTER TABLE "AgentConfig" ADD COLUMN IF NOT EXISTS "promptCache" BOOLEAN NOT NULL DEFAULT false;
