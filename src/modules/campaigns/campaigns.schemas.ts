import { z } from "zod";
import { isStickerGalleryUrl, STICKER_URL_ERROR } from "../stickers/sticker-url";

/** Mensaje de la acción send-message (mismo shape que QuickReply.messages). */
const campaignMessageSchema = z
  .object({
    type: z.enum(["text", "image", "video", "audio", "document", "sticker"]),
    text: z.string().trim().max(4000).optional(),
    mediaUrl: z.string().trim().url().optional(),
    fileName: z.string().trim().max(255).optional(),
  })
  .refine((m) => (m.type === "text" ? Boolean(m.text) : Boolean(m.mediaUrl)), {
    message: "Los mensajes de texto requieren texto; los multimedia requieren mediaUrl",
  })
  .refine((m) => m.type !== "sticker" || isStickerGalleryUrl(m.mediaUrl), { message: STICKER_URL_ERROR });

/** Una acción de la secuencia de la campaña (discriminada por `type`). */
const campaignActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("send-message"),
    messages: z.array(campaignMessageSchema).min(1, "Agrega al menos un mensaje").max(10),
  }),
  z.object({
    type: z.literal("wait"),
    seconds: z.coerce.number().int().min(1).max(3600),
  }),
  z.object({
    type: z.literal("tag"),
    addTagIds: z.array(z.string().uuid()).max(20).optional(),
    removeTagIds: z.array(z.string().uuid()).max(20).optional(),
  }),
  z.object({
    type: z.literal("crm-move"),
    crmId: z.string().uuid(),
    columnId: z.string().uuid(),
  }),
  z.object({
    type: z.literal("handoff"),
    notifyOwner: z.boolean().optional().default(false),
  }),
]);

// Plantilla de Meta para destinatarios fuera de la ventana de 24h (opcional;
// solo aplica cuando el proveedor del tenant es la API oficial de Meta).
const campaignMetaTemplateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  language: z.string().trim().min(2).max(10).default("es"),
  params: z.array(z.string().max(300)).max(10).default([]),
});

// Defaults alineados con DEFAULT_SEND_CONFIG (campaigns.types.ts). Los topes de
// rango (intervalMaxSec / pauseMaxSec) DEBEN estar declarados: validate() reemplaza
// req.body por lo parseado y zod descarta las claves desconocidas (bug histórico:
// el panel guardaba el rango y la API lo perdía).
const sendConfigSchema = z.object({
  intervalSec: z.coerce.number().int().min(0).max(3600).default(45),
  intervalMaxSec: z.coerce.number().int().min(0).max(3600).default(0),
  pauseEvery: z.coerce.number().int().min(0).max(10000).default(10),
  pauseSec: z.coerce.number().int().min(0).max(86400).default(180),
  pauseMaxSec: z.coerce.number().int().min(0).max(86400).default(0),
  randomize: z.boolean().default(true),
  dailyLimit: z.coerce.number().int().min(0).max(100000).default(0),
  sendFrom: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
  sendUntil: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable().optional(),
  excludeMuted: z.boolean().default(true),
  metaTemplate: campaignMetaTemplateSchema.nullable().optional(),
});

const audienceRecipientSchema = z.object({
  customerId: z.string().uuid().nullable().optional(),
  phone: z.string().trim().min(1).max(40),
  name: z.string().trim().max(160).nullable().optional(),
});

const audienceSchema = z.object({
  recipients: z.array(audienceRecipientSchema).max(50000).default([]),
});

export const createCampaignSchema = z.object({
  name: z.string().trim().min(1, "Nombre requerido").max(120),
});

export const updateCampaignSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  actions: z.array(campaignActionSchema).max(50).optional(),
  sendConfig: sendConfigSchema.optional(),
  audience: audienceSchema.optional(),
  contextProductId: z.string().uuid().nullable().optional(),
  contextTagIds: z.array(z.string().uuid()).max(20).optional(),
  contextRemoveTagIds: z.array(z.string().uuid()).max(20).optional(),
});

export const campaignIdParamsSchema = z.object({ id: z.string().uuid() });

export const testCampaignSchema = z.object({
  phone: z.string().trim().min(6, "Teléfono inválido").max(40),
  name: z.string().trim().max(160).optional(),
  /** Con varias líneas: por cuál sale la prueba (id, nombre o «principal»). */
  linea: z.string().trim().max(120).optional(),
});

export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;
