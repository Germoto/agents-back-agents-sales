-- Guardia «no lo tengo sin buscar» (Drive): pasa a ser un interruptor del agente por
-- negocio, apagado por defecto. Aditiva.
ALTER TABLE "AgentConfig" ADD COLUMN "driveDenialGuard" BOOLEAN NOT NULL DEFAULT false;
