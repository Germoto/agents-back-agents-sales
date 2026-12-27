import { z } from "zod";

const label = z.string().trim().min(1, "Ponle un nombre a la línea").max(40);

export const createLineSchema = z.object({ label });

/** Ajustes comunes a todas las líneas del negocio. */
export const lineSettingsSchema = z
  .object({
    sharePurchases: z.boolean().optional(),
    /** Tope de recordatorios por hora de una línea en sus primeras 24 h tras reconectar. */
    reconnectMaxPerHour: z.number().int().min(1).max(120).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "No hay nada que cambiar");

export const linkLineSchema = z.object({
  /** `unique` de la cuenta recién vinculada por QR en SMS Tools. */
  unique: z.string().trim().min(3).max(120).regex(/^\S+$/, "Cuenta no válida"),
});

export const updateLineSchema = z
  .object({
    label: label.optional(),
    /** Tope de mensajes automáticos por hora. null = el del negocio. */
    maxPerHour: z.number().int().min(1).max(600).nullable().optional(),
    isActive: z.boolean().optional(),
    /** Número al que esta línea avisa al dueño. null o vacío = el del negocio. */
    notifyPhone: z
      .string()
      .trim()
      .refine((v) => v === "" || /^\+?[\d\s-]{6,20}$/.test(v), "Número no válido")
      .refine((v) => v === "" || (v.replace(/\D/g, "").length >= 6 && v.replace(/\D/g, "").length <= 15), "Número no válido")
      .nullable()
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "No hay nada que cambiar");
