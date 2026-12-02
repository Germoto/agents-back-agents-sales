-- E9 (aditivo): firma con el timestamp en su propia cabecera e id del aviso por cabecera.
ALTER TABLE "InboundHook" ADD COLUMN IF NOT EXISTS "signOptions" JSONB;
ALTER TABLE "InboundHook" ADD COLUMN IF NOT EXISTS "idHeader" TEXT;
