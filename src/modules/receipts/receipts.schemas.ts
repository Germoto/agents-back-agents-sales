import { z } from "zod";

export const receiptIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const rejectReceiptSchema = z.object({
  rejectionReason: z.string().min(1),
});

export const approveReceiptSchema = z.object({
  // Asociar el comprobante a un producto al aprobarlo manualmente (opcional)
  productId: z.string().uuid().nullable().optional(),
  // Teléfono que hizo el pago (puede no existir en Conversaciones)
  payerPhone: z.string().trim().max(30).nullable().optional(),
  // Pedido al que corresponde el pago, cuando el cliente tiene más de uno posible.
  orderId: z.string().uuid().nullable().optional(),
});

// «Aprobar con este pedido»: el pago suelto corresponde a un pedido de la tienda web.
export const approveStoreOrderSchema = z.object({ storeOrderId: z.string().uuid() });

export const deliverReceiptSchema = z.object({
  // Producto entregado (obligatorio): se vincula al comprobante.
  productId: z.string().uuid(),
  // Teléfono del pagador (el del chat). Opcional.
  payerPhone: z.string().trim().max(30).nullable().optional(),
  // Conversación a marcar como ENTREGADO en el embudo. Opcional (si no, se resuelve
  // por el cliente del comprobante).
  conversationId: z.string().uuid().nullable().optional(),
  // Correo opcional: además de aprobar/entregar, envía el acceso por email.
  email: z.string().trim().max(160).nullable().optional(),
});

export const emailDeliverySchema = z.object({
  // Correo destino (se guarda en la ficha del cliente).
  email: z.string().trim().min(3).max(160),
  // Chat donde dejar la nota «📧 Acceso enviado por correo» (opcional).
  conversationId: z.string().uuid().nullable().optional(),
});

export const associateReceiptSchema = z.object({
  // Asociar/cambiar el producto de un comprobante ya APROBADO (sin tocar el estado)
  productId: z.string().uuid().nullable().optional(),
  // Teléfono que hizo el pago (puede no existir en Conversaciones)
  payerPhone: z.string().trim().max(30).nullable().optional(),
});

export const resendDeliverySchema = z.object({
  // Chat al que se reenvía la entrega.
  conversationId: z.string().uuid(),
  // Producto cuya entrega configurada se reenvía.
  productId: z.string().uuid(),
  // true = solo contar lo que saldría (vista previa del modal), sin enviar.
  preview: z.boolean().optional(),
});
