-- Entrega «Generar por API»: la acción puede ser solo un extra. Aditivo: false = igual que
-- siempre (si la acción falla, entrega manual). Ningún producto cambia hasta encenderlo.
ALTER TABLE "DigitalDelivery" ADD COLUMN IF NOT EXISTS "httpActionOptional" BOOLEAN NOT NULL DEFAULT false;
