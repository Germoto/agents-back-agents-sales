-- Acciones HTTP: manejo de la respuesta e instrucciones por conexión.
-- Aditiva: columnas nuevas con valores neutros; nada existente cambia de comportamiento.
ALTER TABLE "HttpAction" ADD COLUMN "responseSelect" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "HttpAction" ADD COLUMN "responseMaxItems" INTEGER;
ALTER TABLE "HttpAction" ADD COLUMN "replyField" TEXT;
ALTER TABLE "HttpAction" ADD COLUMN "errorMap" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "HttpAction" ADD COLUMN "saveVars" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "HttpAction" ADD COLUMN "requireConfirmation" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "HttpConnection" ADD COLUMN "agentInstructions" TEXT;
