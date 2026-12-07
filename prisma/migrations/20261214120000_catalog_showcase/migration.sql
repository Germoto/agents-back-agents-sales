-- Vitrina del catálogo de integraciones: logo y guía de conexión por plantilla,
-- y cabecera opcional de donde se lee el nombre del evento en los avisos entrantes.
-- Aditiva: todo nace en NULL y nada cambia para lo que ya existe.
ALTER TABLE "IntegrationTemplate" ADD COLUMN "logoUrl" TEXT;
ALTER TABLE "IntegrationTemplate" ADD COLUMN "setupGuide" TEXT;
ALTER TABLE "InboundHook" ADD COLUMN "eventHeader" TEXT;
-- Logos extra de la sección «Integraciones» de la landing: [{ id, name, logoUrl }].
ALTER TABLE "PlatformConfig" ADD COLUMN "landingIntegrations" JSONB;
