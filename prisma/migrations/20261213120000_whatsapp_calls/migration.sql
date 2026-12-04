-- Llamadas de WhatsApp (SMS Tools): rechazo configurable por negocio y resultado de la llamada.
-- Aditivo: por defecto todo negocio sigue rechazando, como hasta ahora.
ALTER TABLE "WhatsappConfig" ADD COLUMN IF NOT EXISTS "rejectCalls" BOOLEAN NOT NULL DEFAULT true;
-- Resultado de la llamada en su mensaje: ringing | answered | missed | declined | rejected.
-- NULL = mensaje normal (o llamada anterior a este cambio).
ALTER TABLE "ConversationMessage" ADD COLUMN IF NOT EXISTS "callStatus" TEXT;
