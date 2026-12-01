-- Acciones HTTP: límites de llamadas, alertas por fallos y entorno de prueba por conexión.
-- Aditiva: columnas con valores neutros y una tabla nueva; las alertas nacen apagadas.
ALTER TABLE "HttpAction" ADD COLUMN "maxPerMinute" INTEGER;
ALTER TABLE "HttpAction" ADD COLUMN "maxPerCustomerDay" INTEGER;
ALTER TABLE "HttpAction" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "HttpAction" ADD COLUMN "alertedAt" TIMESTAMP(3);
ALTER TABLE "HttpConnection" ADD COLUMN "testBaseUrl" TEXT;
ALTER TABLE "HttpConnection" ADD COLUMN "testAuthSecret" TEXT;
ALTER TABLE "HttpConnection" ADD COLUMN "useTest" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "HttpActionRun" ADD COLUMN "isTest" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "HttpAlertConfig" (
    "companyId" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "failThreshold" INTEGER NOT NULL DEFAULT 3,
    "extraPhone" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HttpAlertConfig_pkey" PRIMARY KEY ("companyId")
);

ALTER TABLE "HttpAlertConfig" ADD CONSTRAINT "HttpAlertConfig_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE CASCADE ON UPDATE CASCADE;
