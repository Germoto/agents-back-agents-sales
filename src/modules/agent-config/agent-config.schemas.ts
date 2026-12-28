import { z } from "zod";
import { VOICE_LIMITS, VOICE_MODELS } from "../voice/voice-limits";

// Un mensaje (step) de la secuencia: demora (seg) + texto + multimedia.
const reminderStepSchema = z.object({
  delaySeconds: z.coerce.number().min(1).max(100000000),
  message: z.string().optional().default(""),
  mediaUrl: z.string().nullable().optional(),
  mediaType: z.string().optional().default(""),
  // Oferta escalonada: al enviarse este paso, el agente ofrece/cobra/valida
  // este precio SOLO para ese cliente. Usa {oferta} en el mensaje para mostrarlo.
  offerPrice: z.string().trim().max(40).nullable().optional(),
  // Más mensajes del mismo paso (salen seguidos tras el principal): texto + audio + texto.
  extraMessages: z
    .array(
      z.object({
        message: z.string().max(4000).optional().default(""),
        mediaUrl: z.string().nullable().optional(),
        mediaType: z.string().optional().default(""),
      }),
    )
    .max(5, "Máximo 5 mensajes adicionales por paso")
    .optional(),
});

// Secuencia de recordatorios por tipo: activar + varios mensajes. Se mantiene laxa
// (campos legacy opcionales) para compatibilidad con datos viejos.
const reminderSequenceSchema = z
  .object({
    enabled: z.boolean().optional(),
    steps: z.array(reminderStepSchema).optional(),
    // legacy (un solo mensaje): se normaliza a 1 step al resolver
    delayMinutes: z.coerce.number().optional(),
    message: z.string().optional(),
    mediaUrl: z.string().nullable().optional(),
  })
  .optional();

// Franja horaria (hora local del tenant) en que se permiten enviar recordatorios.
const quietHoursSchema = z
  .object({
    startHour: z.coerce.number().int().min(0).max(23),
    endHour: z.coerce.number().int().min(1).max(24),
    // Dispersión al abrir: lo acumulado fuera de horario se reparte al azar en los
    // primeros N minutos de la ventana (0 = todo a la hora exacta). Default 90.
    spreadMinutes: z.coerce.number().int().min(0).max(180).optional(),
  })
  .optional();

// Ritmo anti-ráfaga de recordatorios por empresa: separación al azar entre envíos
// consecutivos [minSec, maxSec] y tope de recordatorios visibles por hora.
const pacingSchema = z
  .object({
    minSec: z.coerce.number().int().min(5).max(600),
    maxSec: z.coerce.number().int().min(5).max(900),
    maxPerHour: z.coerce.number().int().min(5).max(500),
  })
  .refine((p) => p.maxSec >= p.minSec, { message: "maxSec debe ser ≥ minSec" })
  .nullable()
  .optional();

// Plantilla de Meta de respaldo para recordatorios fuera de la ventana de 24h
// (solo tenants con proveedor META; opcional — sin ella el recordatorio se omite).
const metaTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    language: z.string().trim().min(2).max(10).default("es"),
    params: z.array(z.string().max(300)).max(10).default([]),
  })
  .nullable()
  .optional();

// Seguimiento inteligente (todo apagado por defecto; clave ausente = comportamiento de siempre).
// resume: la secuencia continúa en el paso siguiente en vez de repetir los ya enviados.
const resumeSchema = z.object({ enabled: z.boolean().default(false) }).optional();
// postpone: el agente puede posponer el seguimiento cuando el cliente lo pide (tool posponer_seguimiento).
const postponeSchema = z
  .object({
    enabled: z.boolean().default(false),
    // Espera cuando el cliente no dice cuándo ("lo vemos después").
    defaultHours: z.coerce.number().int().min(1).max(720).default(24),
    // Hora del día cuando el cliente dice el día pero no la hora ("el sábado").
    defaultHour: z.coerce.number().int().min(0).max(23).default(10),
    // Mensaje que programa el sistema si el agente promete una fecha y no la agenda
    // (vacío = el texto por defecto). Admite variantes {a|b}.
    fallbackMessage: z.string().trim().max(600).optional(),
  })
  .optional();
// aiReview: antes de enviar un recordatorio a un cliente que respondió, la IA lee el chat y decide.
const aiReviewSchema = z
  .object({
    enabled: z.boolean().default(false),
    dailyLimit: z.coerce.number().int().min(10).max(2000).default(100),
    criteria: z.string().trim().max(600).nullable().optional(),
  })
  .optional();

// Config de recordatorios/seguimientos que consume el agente y el scheduler.
export const followupConfigSchema = z
  .object({
    abandonedCart: reminderSequenceSchema,
    leftOnRead: reminderSequenceSchema,
    quietHours: quietHoursSchema,
    pacing: pacingSchema,
    metaTemplate: metaTemplateSchema,
    resume: resumeSchema,
    postpone: postponeSchema,
    aiReview: aiReviewSchema,
  })
  .nullable()
  .optional();

// Herramienta de CRM del agente (actualizar_crm). Cada columna/etiqueta
// permitida lleva su regla "cuándo" (va al prompt y es obligatoria): sin ella
// el agente no tiene criterio y haría cambios mal.
const whenRule = z.string().trim().min(10, "Escribe cuándo debe hacerlo (mínimo 10 caracteres)").max(300);
export const crmToolConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    crmId: z.string().uuid().nullable().optional(),
    columns: z.array(z.object({ columnId: z.string().uuid(), when: whenRule })).max(10).default([]),
    addTags: z.array(z.object({ tagId: z.string().uuid(), when: whenRule })).max(15).default([]),
    removeTagIds: z.array(z.string().uuid()).max(15).default([]),
    onlyForward: z.boolean().default(true),
    maxPerTurn: z.number().int().min(1).max(3).default(1),
    notifyOwner: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (!v.enabled) return;
    if (!v.crmId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["crmId"], message: "Elige el tablero sobre el que puede actuar" });
    if (!v.columns.length && !v.addTags.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["columns"], message: "Permite al menos una columna o una etiqueta" });
    }
  });
export type CrmToolConfig = z.infer<typeof crmToolConfigSchema>;

// Herramienta de grupos de WhatsApp del agente (agregar_a_grupo). Lista blanca
// de grupos guardados, cada uno con su regla "cuándo" obligatoria.
export const groupToolConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    groups: z.array(z.object({ groupId: z.string().uuid(), when: whenRule })).max(5).default([]),
    notifyOwner: z.boolean().default(true),
  })
  .superRefine((v, ctx) => {
    if (v.enabled && !v.groups.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["groups"], message: "Permite al menos un grupo" });
    }
  });
export type GroupToolConfig = z.infer<typeof groupToolConfigSchema>;

// Herramienta de stickers del agente (enviar_sticker). Lista blanca de stickers de
// la galería del negocio, cada uno con su regla "cuándo" obligatoria.
export const stickerToolConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    stickers: z.array(z.object({ stickerId: z.string().uuid(), when: whenRule })).max(12).default([]),
  })
  .superRefine((v, ctx) => {
    if (v.enabled && !v.stickers.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stickers"], message: "Permite al menos un sticker" });
    }
    const ids = v.stickers.map((s) => s.stickerId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stickers"], message: "Hay un sticker repetido" });
    }
  });
export type StickerToolConfig = z.infer<typeof stickerToolConfigSchema>;

// Rebajas en el chat: el agente guarda el precio menor que acuerda con el cliente
// (fijar_precio_acordado). El piso es la oferta más baja de los recordatorios del
// producto; si no tiene, la rebaja máxima es este porcentaje del precio vigente.
export const priceDealConfigSchema = z.object({
  enabled: z.boolean().default(false),
  maxDiscountPct: z.coerce.number().min(1).max(90).default(10),
});
export type PriceDealConfig = z.infer<typeof priceDealConfigSchema>;

// Notas de voz del agente (enviar_nota_de_voz): voz de ElevenLabs del negocio, ajustes,
// regla "cuándo" obligatoria y topes. La clave NO vive aquí (voiceApiKey, cifrada).
export const voiceToolConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    voiceId: z.string().trim().max(80).default(""),
    voiceName: z.string().trim().max(120).default(""),
    model: z.enum(VOICE_MODELS).default(VOICE_MODELS[0]),
    speed: z.coerce.number().min(VOICE_LIMITS.speed.min).max(VOICE_LIMITS.speed.max).default(VOICE_LIMITS.speed.def),
    stability: z.coerce.number().min(0).max(1).default(VOICE_LIMITS.stability.def),
    similarity: z.coerce.number().min(0).max(1).default(VOICE_LIMITS.similarity.def),
    style: z.coerce.number().min(VOICE_LIMITS.style.min).max(VOICE_LIMITS.style.max).default(VOICE_LIMITS.style.def),
    when: z.string().trim().max(300).default(""),
    // «Cómo hablas»: muletillas, trato y ritmo del dueño al mandar un audio (opcional).
    speechStyle: z.string().trim().max(VOICE_LIMITS.speechStyleMax).default(""),
    // «Pronunciación»: cómo se dicen siglas y términos del negocio, una regla por línea («GB = gigas»).
    pronunciations: z.string().trim().max(VOICE_LIMITS.pronunciationsMax).default(""),
    maxChars: z.coerce.number().int().min(VOICE_LIMITS.maxChars.min).max(VOICE_LIMITS.maxChars.max).default(VOICE_LIMITS.maxChars.def),
    perDay: z.coerce.number().int().min(VOICE_LIMITS.perDay.min).max(VOICE_LIMITS.perDay.max).default(VOICE_LIMITS.perDay.def),
  })
  .superRefine((v, ctx) => {
    if (!v.enabled) return;
    if (!v.voiceId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["voiceId"], message: "Elige una voz" });
    if (v.when.length < 10) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["when"], message: "Escribe cuándo debe enviar una nota de voz (mínimo 10 caracteres)" });
    }
  });
export type VoiceToolConfig = z.infer<typeof voiceToolConfigSchema>;

// POST /agent-config/voice/test — audio de prueba con los ajustes en pantalla.
export const voiceTestSchema = z.object({
  text: z.string().trim().min(3).max(VOICE_LIMITS.maxChars.max),
  voiceId: z.string().trim().min(1).max(80),
  model: z.enum(VOICE_MODELS).default(VOICE_MODELS[0]),
  speed: z.coerce.number().min(VOICE_LIMITS.speed.min).max(VOICE_LIMITS.speed.max).default(VOICE_LIMITS.speed.def),
  stability: z.coerce.number().min(0).max(1).default(VOICE_LIMITS.stability.def),
  similarity: z.coerce.number().min(0).max(1).default(VOICE_LIMITS.similarity.def),
  style: z.coerce.number().min(VOICE_LIMITS.style.min).max(VOICE_LIMITS.style.max).default(VOICE_LIMITS.style.def),
  // Lo que hay en pantalla (aunque no esté guardado), para que la prueba suene como un chat real.
  speechStyle: z.string().trim().max(VOICE_LIMITS.speechStyleMax).default(""),
  pronunciations: z.string().trim().max(VOICE_LIMITS.pronunciationsMax).default(""),
});

// Núcleo de Agente IA (modelo + prompt). Recordatorios y modo de respuesta se
// guardan por separado (módulos Recordatorios y Pruebas) para no pisarlos.
/** Frase que el panel guardaba en `rules` para el viejo toggle «Derivar si no sabe responder» (compat). */
export const LEGACY_UNKNOWN_HANDOFF_RULE =
  "Si no sabes algo o no puedes resolverlo, ofrece pasar la conversación con un asesor humano (no inventes).";

export const coreAgentConfigSchema = z.object({
  // Proveedor de IA: openaiModel/openaiApiKey son el modelo/key del proveedor elegido.
  aiProvider: z.enum(["OPENAI", "ANTHROPIC", "GOOGLE"]).default("OPENAI"),
  openaiModel: z.string().min(1).default("gpt-4o-mini"),
  // Opcional: vacío/ausente conserva la key ya guardada (nunca se reenvía desde el panel).
  openaiApiKey: z.string().trim().max(200).optional(),
  // Key de OpenAI para audios (Whisper) e imágenes (gpt-image) cuando aiProvider != OPENAI. Misma semántica.
  transcriptionApiKey: z.string().trim().max(200).optional(),
  temperature: z.coerce.number().min(0).max(2).default(0.25),
  basePrompt: z.string().min(1),
  salesStyle: z.string().min(1),
  rules: z.array(z.string().min(1)).default([]),
  // Si el cliente pide rebaja: intentar una vez y derivar a un asesor humano.
  negotiationHandoff: z.boolean().optional(),
  // Guardia de Drive: si el agente niega un tema que el cliente pidió sin buscarlo, el sistema lo busca.
  driveDenialGuard: z.boolean().optional(),
  // Si el cliente pregunta algo que no está configurado: derivar (motivo CONSULTA) en vez de inventar.
  unknownHandoff: z.boolean().optional(),
  // Caché del texto fijo (solo Anthropic): mismo texto, se cobra menos. Apagado por defecto.
  promptCache: z.boolean().optional(),
  // Avisar al dueño cuando un cliente escribe en un chat en atención humana.
  humanChatAlerts: z.boolean().optional(),
  // Rubro Comercial: comportamiento del agente configurable.
  catalogMode: z.enum(["preguntar", "resumen_humano", "primeros_n"]).optional(),
  keywordMode: z.enum(["detalle_y_preguntar", "agregar_directo", "auto"]).optional(),
  trackStock: z.boolean().optional(),
  // Presentación del catálogo: texto, carta (PDF/imagen) o ambos. null en la
  // url = quitar la carta guardada.
  catalogMediaMode: z.enum(["text", "media", "both"]).optional(),
  catalogMediaUrl: z.string().trim().max(2000).nullable().optional(),
  catalogMediaType: z.string().trim().max(40).nullable().optional(),
  catalogMediaFileName: z.string().trim().max(255).nullable().optional(),
  // Herramienta de CRM del agente: undefined = no tocar; null = apagar.
  crmToolConfig: crmToolConfigSchema.nullable().optional(),
  // Herramienta de grupos del agente: undefined = no tocar; null = apagar.
  groupToolConfig: groupToolConfigSchema.nullable().optional(),
  // Herramienta de stickers del agente: undefined = no tocar; null = apagar.
  stickerToolConfig: stickerToolConfigSchema.nullable().optional(),
  priceDealConfig: priceDealConfigSchema.nullable().optional(),
  // Notas de voz del agente: undefined = no tocar; null = apagar.
  voiceToolConfig: voiceToolConfigSchema.nullable().optional(),
  // Clave de ElevenLabs: solo se escribe si el dueño tipeó una nueva.
  voiceApiKey: z.string().trim().max(200).optional(),
});

// PUT /agent-config/reminders — solo followupConfig.
export const remindersConfigSchema = z.object({
  followupConfig: followupConfigSchema,
});

// PUT /agent-config/reply-mode — solo modo de respuesta (módulo Pruebas).
export const replyModeConfigSchema = z.object({
  replyMode: z.enum(["OPEN", "ALLOWLIST"]).default("OPEN"),
  testNumbers: z.array(z.string().min(1)).default([]),
});

// PUT /agent-config/muted-numbers — números en atención humana forzada.
// Límite alto para permitir importaciones masivas desde Excel/CSV.
export const mutedNumbersConfigSchema = z.object({
  mutedNumbers: z.array(z.string().trim().regex(/^\+?\d{6,20}$/, "Número inválido")).max(5000).default([]),
  // Flag: auto-pasar a atención humana tras entregar una venta (catálogo de 1
  // producto sin enganche). Opcional para no pisarlo al guardar solo la lista.
  muteAfterSale: z.boolean().optional(),
  // Horas para que el bot vuelva a atender al comprador. null = nunca. Opcional para no pisarlo.
  muteAfterSaleHours: z.number().int().min(1).max(720).nullable().optional(),
});
