import { z } from "zod";

/** Query de GET /agent/conversations (lista paginada del visor). */
export const conversationsQuerySchema = z.object({
  q: z.string().trim().max(80).default(""),
  /** Etapa del embudo (NUEVO, INTERESADO, …) o HUMANO / NO_CONTACTAR. */
  status: z.string().trim().max(40).default(""),
  tagId: z.string().uuid().optional(),
  adSourceId: z.string().trim().max(80).optional(),
  /** Línea de WhatsApp: "main" = la principal, o el id de una línea adicional. */
  lineId: z.union([z.literal("main"), z.string().uuid()]).optional(),
  /** "1" | "true" = solo chats favoritos. */
  favorite: z
    .enum(["0", "1", "true", "false"])
    .optional()
    .transform((v) => v === "1" || v === "true"),
  sortBy: z.enum(["last", "opened"]).default("last"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Query de GET /agent/conversations/:id/messages (tramos hacia atrás). */
export const messagesQuerySchema = z.object({
  /** ISO del createdAt más viejo ya cargado: devuelve los anteriores. */
  before: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});

/** Body de PATCH /agent/reminders/:id (todo opcional; mediaUrl null quita la multimedia). */
export const updateReminderSchema = z
  .object({
    body: z.string().max(4000).optional(),
    mediaUrl: z.string().trim().max(2048).nullable().optional(),
    mediaType: z.enum(["image", "video", "audio", "pdf", "document", "sticker"]).nullable().optional(),
    sendAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict();
