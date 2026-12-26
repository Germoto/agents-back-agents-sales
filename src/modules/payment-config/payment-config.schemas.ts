import { z } from "zod";
import { AWAY_MESSAGE_MAX, CHARGE_MESSAGE_MAX, RECEIPT_REVIEW_MESSAGE_MAX, chargeTemplateError } from "../agent/payment-methods";

// Mensaje de cobro propio (omitido = no cambia; null o vacío = el de fábrica).
// Con texto, debe llevar {monto} y {metodos}.
const chargeMessageField = z
  .string()
  .trim()
  .max(CHARGE_MESSAGE_MAX)
  .nullable()
  .optional()
  .superRefine((value, ctx) => {
    const error = chargeTemplateError(value);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

export const upsertPaymentConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    notificationPhone: z.string().min(6, "notificationPhone es obligatoria"),
    methods: z.array(
      z.object({
        method: z.string().min(1),
        number: z.string().min(1),
        holder: z.string().min(1),
        sortOrder: z.coerce.number().int().min(0).default(0),
      }),
    ),
    paymentMode: z.enum(["BEFORE_DELIVERY", "CASH_ON_DELIVERY", "MANUAL", "CUSTOMER_CHOICE"]),
    chargeMessage: chargeMessageField,
    advanceChargeMessage: chargeMessageField,
    // Validación de comprobantes (omitidos = no cambian): AUTO = el agente valida; OWNER = el dueño revisa.
    receiptReviewMode: z.enum(["AUTO", "OWNER"]).optional(),
    receiptReviewMessage: z.string().trim().max(RECEIPT_REVIEW_MESSAGE_MAX).nullable().optional(),
    // Minutos sin validar antes del evento «comprobante.sin_validar» (omitido = no cambia).
    unvalidatedAlertMinutes: z.number().int().min(1).max(60).optional(),
  })
  // Contra entrega puede no tener medios digitales (se cobra al recibir); el resto exige al menos uno.
  .refine((v) => v.methods.length > 0 || v.paymentMode === "CASH_ON_DELIVERY", {
    message: "Debe existir al menos un medio de pago",
    path: ["methods"],
  });

export const updateMercadoPagoSchema = z.object({
  // undefined = no cambiar token; null = desconectar; string = nuevo token
  accessToken: z.string().trim().max(300).nullable().optional(),
  // Clave pública de la aplicación (para «Yape con aprobación» en la tienda web).
  publicKey: z.string().trim().max(120).nullable().optional(),
  enabled: z.boolean().default(false),
  feeMode: z.enum(["TENANT", "CUSTOMER"]).default("TENANT"),
  feePercent: z.coerce.number().min(0).max(30).default(3.99),
  feeFixed: z.coerce.number().min(0).max(50).default(1),
  feeIgv: z.boolean().default(true),
  // Canales (omitidos = no cambian): link en el cobro por chat / checkout de la tienda web.
  chatEnabled: z.boolean().optional(),
  storeEnabled: z.boolean().optional(),
  // Link en el chat (omitido = no cambia): siempre en el cobro o solo cuando el cliente lo pide.
  chatMode: z.enum(["ALWAYS", "ON_REQUEST"]).optional(),
  // Mensaje del link enviado aparte (omitido = no cambia; null o vacío = el de fábrica).
  chatLinkMessage: z.string().trim().max(600).nullable().optional(),
  // Vigencia del link del chat en días (omitido = no cambia; null = no vence).
  chatLinkExpiryDays: z.number().int().min(1).max(30).nullable().optional(),
});

// Modo ausente (omitidos = no cambian). awayUntil: fecha y hora ISO, o null para quitarla.
export const updateAwayModeSchema = z.object({
  awayMode: z.boolean().optional(),
  awayMessage: z.string().trim().max(AWAY_MESSAGE_MAX).nullable().optional(),
  awayUntil: z.string().datetime({ offset: true }).nullable().optional(),
});
