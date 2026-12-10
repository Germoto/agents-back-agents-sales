import { z } from "zod";
import { businessVerticalSchema } from "../business/business.schemas";
import { usernameSchema } from "../../lib/identifier";

export const updateVerticalsSchema = z.object({
  enabledVerticals: z.array(businessVerticalSchema).min(1, "Debes habilitar al menos un rubro."),
});

// Acepta identifier (celular o usuario) con `phone` como alias legacy.
export const superadminLoginSchema = z
  .object({
    identifier: z.string().trim().min(4).max(30).optional(),
    phone: z.string().trim().min(4).max(30).optional(),
    password: z.string().min(6).max(100),
  })
  .refine((v) => Boolean(v.identifier || v.phone), { message: "Ingresa tu celular o usuario" });

// Edición de datos del cliente por el superadmin. Todos opcionales: solo se
// actualiza lo enviado. username null = quitar el usuario.
export const updateClientSchema = z.object({
  companyName: z.string().trim().min(2).max(80).optional(),
  adminName: z.string().trim().min(2).max(80).optional(),
  adminEmail: z.string().trim().toLowerCase().email().nullable().optional(),
  username: usernameSchema.nullable().optional(),
  adminPhone: z.string().trim().regex(/^\+?\d{8,20}$/).optional(),
  newPassword: z.string().min(8, "Mínimo 8 caracteres").max(100).optional(),
  timezone: z.string().min(3).optional(),
  // Líneas adicionales de WhatsApp permitidas (0 = la función no existe para el cliente).
  extraWhatsappLines: z.coerce.number().int().min(0).max(20).optional(),
  // IA de prueba: tope propio (null = global) y reinicio del contador.
  platformAiCap: z.coerce.number().int().min(1).max(100000).nullable().optional(),
  resetPlatformAi: z.boolean().optional(),
  // PLATFORM = asignar la IA de prueba de FlowApp a una cuenta existente; OWN = volver a key propia.
  aiKeySource: z.enum(["OWN", "PLATFORM"]).optional(),
});

export const createClientSchema = z.object({
  companyName: z.string().min(2),
  slug: z
    .string()
    .min(2)
    .regex(/^[a-z0-9-]+$/, "El slug solo puede tener minusculas, numeros y guiones"),
  adminName: z.string().min(2),
  adminEmail: z.string().trim().email("Ingresa un email valido"),
  adminPhone: z.string().trim().regex(/^\+?\d{8,20}$/, "Ingresa un celular valido"),
  password: z.string().min(6),
  timezone: z.string().min(3).default("America/Lima"),
  isActive: z.boolean().default(true),
  // Proveedor del canal WhatsApp. SMSTOOLS (default) aprovisiona la cuenta en
  // SMS Tools como siempre; META omite ese aprovisionamiento y acepta
  // credenciales opcionales (el tenant puede completarlas luego en /whatsapp).
  whatsappProvider: z.enum(["SMSTOOLS", "META"]).default("SMSTOOLS"),
  // Paquete inicial (opcional): crea la suscripción SaaS del tenant al crearlo.
  // Sin planId la empresa queda LEGACY (acceso libre sin límites).
  planId: z.string().uuid().optional(),
  planMonths: z.coerce.number().int().min(1).max(36).default(1),
  metaAccessToken: z.string().trim().optional(),
  metaPhoneNumberId: z.string().trim().regex(/^\d{5,20}$/, "El Phone Number ID son solo dígitos").optional(),
  metaWabaId: z.string().trim().regex(/^\d{5,20}$/, "El WABA ID son solo dígitos").optional(),
});

export const clientIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const updateClientStatusSchema = z.object({
  isActive: z.boolean(),
});

export const updateLandingSceneSchema = z
  .object({
    scene: z.string().min(2).max(40).optional(),
    accent: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Color inválido (#rrggbb)").optional(),
  })
  .refine((v) => v.scene !== undefined || v.accent !== undefined, { message: "Nada que actualizar" });

// Agente de ventas de la plataforma (chat del landing que capta tenants)
export const updateSalesAgentSchema = z.object({
  // Consola mínima: solo el toggle de la burbuja del landing. El resto se
  // edita impersonando el tenant (Agente IA / Productos / Chat Web).
  enabled: z.boolean(),
});

// Cobros de plataforma con Mercado Pago
export const updatePlatformMpSchema = z.object({
  // undefined = no cambiar token; null = desconectar; string = reemplazar
  accessToken: z.string().trim().max(300).nullish(),
  enabled: z.boolean(),
});

// Registro en un solo paso + IA de prueba (superadmin → Pre-registros)
export const updateRegistrationSettingsSchema = z.object({
  autoActivate: z.boolean().optional(),
  trialDays: z.coerce.number().int().min(1).max(90).optional(),
  trialAi: z
    .object({
      enabled: z.boolean().optional(),
      provider: z.enum(["OPENAI", "ANTHROPIC", "GOOGLE"]).optional(),
      model: z.string().trim().min(2).max(80).optional(),
      // undefined = no cambiar; null = quitar; string = reemplazar
      apiKey: z.string().trim().max(300).nullish(),
      messageCap: z.coerce.number().int().min(1).max(100000).optional(),
    })
    .optional(),
});
