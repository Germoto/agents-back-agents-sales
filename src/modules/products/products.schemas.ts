import { z } from "zod";

const orderedValueSchema = z.object({
  value: z.string().min(1),
  sortOrder: z.coerce.number().int().min(0),
});

const qaSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
  sortOrder: z.coerce.number().int().min(0),
});

// Las preguntas frecuentes conservan su id entre guardados: la tienda guarda por id
// cuáles están ocultas (landing.faqHiddenIds).
const faqSchema = qaSchema.extend({ id: z.string().uuid().optional() });

const productVariantSchema = z.object({
  name: z.string().min(1),
  options: z.array(z.string().min(1)).default([]),
  sortOrder: z.coerce.number().int().min(0).default(0),
});

// Mensajes adicionales con multimedia (texto y/o media). Reutilizado por la entrega
// (digitalDelivery.followupMessages) y la presentación (presentationFollowups).
const followupListSchema = z
  .array(
    z.object({
      message: z.string().optional().default(""),
      mediaUrl: z.string().optional().default(""),
      mediaType: z.string().optional().default(""),
    }),
  )
  .optional()
  .default([]);

const productFileSchema = z.object({
  id: z.string().uuid().optional(),
  type: z.enum(["IMAGE", "PDF", "VIDEO", "AUDIO", "OTHER"]),
  url: z.string().min(1),
  storagePath: z.string().min(1),
  originalName: z.string().default(""),
  extension: z.string().default(""),
  mimeType: z.string().default(""),
  size: z.coerce.number().int().min(0).default(0),
  description: z.string().default(""),
  sortOrder: z.coerce.number().int().min(0).default(0),
  // Incluir en la presentación/info inicial del producto (envío bulk). Default true.
  showInPresentation: z.boolean().default(true),
  // Adjuntar en el correo de entrega (entrega por correo a pedido del cliente). Default false.
  sendByEmail: z.boolean().default(false),
  // Archivo privado: solo descargable con enlace firmado (se mueve fuera de /uploads).
  privateDownload: z.boolean().default(false),
});

export const productBodySchema = z.object({
  slug: z.string().min(1),
  active: z.boolean().default(true),
  showInCatalog: z.boolean().default(true),
  // Si ON, tras vender este producto el bot pasa el chat a atención humana (override).
  pauseHumanAfterSale: z.boolean().default(false),
  // Opcional: el backend lo deriva de Company.vertical. Para OTHER se respeta el enviado.
  productType: z.enum(["DIGITAL", "PHYSICAL"]).optional(),
  name: z.string().min(1),
  price: z.string().min(1),
  regularPrice: z.string().nullable().optional(),
  // Oferta con vigencia: vigente => el agente presenta/cobra/valida offerPrice.
  offerPrice: z.string().nullable().optional(),
  offerStartsAt: z.coerce.date().nullable().optional(),
  offerEndsAt: z.coerce.date().nullable().optional(),
  stock: z.coerce.number().int().nullable().optional(),
  // Agenda (rubro SERVICE): datos tipados del motor de disponibilidad.
  durationMin: z.coerce.number().int().min(5).max(600).nullable().optional(),
  slotCapacity: z.coerce.number().int().min(1).max(50).nullable().optional(),
  bookingLeadMinutes: z.coerce.number().int().min(0).max(10080).nullable().optional(),
  bookingHorizonDays: z.coerce.number().int().min(1).max(120).nullable().optional(),
  shortDescription: z.string().min(1),
  // Opcional: varios rubros (restaurante/streaming) no usan descripción completa.
  fullDescription: z.string().optional().default(""),
  presentationMessage: z.string().nullable().optional(),
  // Multimedia opcional adjunta a la info completa (se envía con el texto como caption).
  presentationMessageMediaUrl: z.string().optional().default(""),
  presentationMessageMediaType: z.string().optional().default(""),
  // Mensajes adicionales (texto/media) que acompañan la info completa de presentación.
  presentationFollowups: followupListSchema,
  // Ficha con cierre propio: tras la ficha el agente no agrega texto (apagado por defecto).
  presentationClosesTurn: z.boolean().optional(),
  deliveryMethod: z.string().nullable().optional(),
  support: z.string().nullable().optional(),
  // Atributos flexibles por rubro (clave→valor). Ej. restaurante: {ingredientes, tiempo_preparacion};
  // streamer: {duracion_suscripcion}; servicio: {duracion, modalidad}.
  attributes: z.record(z.string(), z.string()).nullable().optional(),
  category: z.string().nullable().optional(),
  // Datos del vertical pack (estructura depende del rubro). Validación laxa aquí;
  // la UI construye la forma correcta según Company.vertical.
  verticalData: z.record(z.string(), z.unknown()).nullable().optional(),
  // Override de recordatorios por producto y tipo: { <tipo>: { message?, mediaUrl? } }.
  reminderConfig: z.record(z.string(), z.unknown()).nullable().optional(),
  // Grupo de WhatsApp al que se agrega al cliente (id de un grupo guardado) al comprar,
  // al presentar o al enviar los métodos de pago. No enviarlo = no tocar; null = quitar.
  whatsappGroupConfig: z
    .object({
      onSale: z.string().uuid().nullable().optional(),
      onPresentation: z.string().uuid().nullable().optional(),
      onPayment: z.string().uuid().nullable().optional(),
    })
    .nullable()
    .optional(),
  // Orden ya NO se teclea: en create se auto-asigna (append) y en la lista se reordena
  // arrastrando. Opcional para compat.
  sortOrder: z.coerce.number().int().min(0).optional(),
  aliases: z.array(z.string().min(1)).default([]),
  benefits: z.array(orderedValueSchema).default([]),
  includes: z.array(orderedValueSchema).default([]),
  bonuses: z.array(orderedValueSchema).default([]),
  faqs: z.array(faqSchema).default([]),
  objections: z.array(qaSchema).default([]),
  files: z.array(productFileSchema).default([]),
  // Tolerante al registrar (se puede guardar borrador sin link); el requisito real
  // para INFOPRODUCT/STREAMER es rubro-aware en bot.service.buildBotConfig.
  digitalDelivery: z.object({
    link: z.string().optional().default(""),
    instructions: z.string().optional().default(""),
    assignmentMode: z.enum(["STATIC", "POOL_AUTO", "MANUAL", "HTTP_ACTION"]).optional().default("STATIC"),
    // HTTP_ACTION: acción HTTP (Integraciones → Acciones HTTP) que genera el acceso al confirmar el pago.
    httpActionId: z.string().uuid().nullable().optional(),
    // HTTP_ACTION: la acción solo suma un extra; si falla, el mensaje de entrega sale igual.
    httpActionOptional: z.boolean().optional().default(false),
    // Videos pesados de Drive: enviarlos como video en vez del link, y segundos del recorte.
    driveVideoAttach: z.boolean().optional().default(false),
    driveClipSeconds: z.number().int().min(15).max(60).optional().default(45),
    // Mensajes adicionales opcionales tras la entrega (cada uno media + texto) y cross-sell.
    followupMessages: followupListSchema,
    // Legacy single (compat; el front ya no los envía).
    followupMessage: z.string().optional().default(""),
    followupMediaUrl: z.string().optional().default(""),
    followupMediaType: z.string().optional().default(""),
    crossSellProductId: z.string().uuid().nullable().optional(),
    crossSellPitch: z.string().optional().default(""),
    crossSellPitchMediaUrl: z.string().optional().default(""),
    crossSellPitchMediaType: z.string().optional().default(""),
    // Entrega por correo a pedido del cliente (solo STATIC). Asunto/cuerpo opcionales.
    emailEnabled: z.boolean().optional().default(false),
    emailSubject: z.string().trim().max(200).nullable().optional(),
    emailBody: z.string().trim().max(8000).nullable().optional(),
    storeInviteEnabled: z.boolean().optional().default(false),
    storeInviteText: z.string().trim().max(600).optional().default(""),
    // Acciones al cerrar la venta: mover al cliente a una pestaña del CRM y/o etiquetar.
    onSaleCrmId: z.string().uuid().nullable().optional(),
    onSaleCrmColumnId: z.string().uuid().nullable().optional(),
    onSaleTagIds: z.array(z.string().uuid()).optional().default([]),
    onSaleRemoveTagIds: z.array(z.string().uuid()).optional().default([]),
    // Acciones al ENVIAR la info completa (presentación): mismo patrón que onSale*.
    onPresentationCrmId: z.string().uuid().nullable().optional(),
    onPresentationCrmColumnId: z.string().uuid().nullable().optional(),
    onPresentationTagIds: z.array(z.string().uuid()).optional().default([]),
    onPresentationRemoveTagIds: z.array(z.string().uuid()).optional().default([]),
    // Acciones al ENVIAR LOS MÉTODOS DE PAGO (cliente caliente): mismo patrón.
    onPaymentCrmId: z.string().uuid().nullable().optional(),
    onPaymentCrmColumnId: z.string().uuid().nullable().optional(),
    onPaymentTagIds: z.array(z.string().uuid()).optional().default([]),
    onPaymentRemoveTagIds: z.array(z.string().uuid()).optional().default([]),
  }).nullable().optional(),
  physicalDelivery: z.object({
    requiresAddress: z.boolean().default(true),
    deliveryCost: z.string().nullable().optional(),
    deliveryTime: z.string().nullable().optional(),
    pickupAvailable: z.boolean().default(false),
    deliveryAreas: z.array(z.string().min(1)).default([]),
  }).nullable().optional(),
  variants: z.array(productVariantSchema).default([]),
});
// Nota: el requisito de entrega (digital/físico) ya no se valida aquí; pasa a ser
// rubro-aware en bot.service.buildBotConfig (restaurante usa entrega del negocio,
// servicio no requiere entrega, etc.).

export const productIdParamsSchema = z.object({
  id: z.string().uuid(),
});
