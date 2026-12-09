-- Biblioteca de productos: en cuentas de prueba el producto gratuito se importa sin la
-- entrega (con una plantilla) y se completa al tener un plan pagado o con créditos.
-- Aditiva: columnas nuevas, todas opcionales o con valor por defecto.

ALTER TABLE "LibraryProduct" ADD COLUMN "trialPricePen" DECIMAL(10,2);
ALTER TABLE "LibraryProduct" ADD COLUMN "heldFiles" JSONB;

ALTER TABLE "InstalledLibraryProduct" ADD COLUMN "deliveryPending" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "InstalledLibraryProduct" ADD COLUMN "deliveryTemplate" JSONB;
