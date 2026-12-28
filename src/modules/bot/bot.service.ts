import { listAgentActions } from "../http-actions/http-actions.service";
import { AppError } from "../../lib/app-error";
import { prisma } from "../../lib/prisma";
import { resolveAiSettings } from "../../lib/ai-providers";
import { mapBotProduct, productRelations } from "../../lib/product";
import { symbolFor } from "../../lib/currency";
import { isPlatformSalesCompanyId, getLivePlansPromptSection } from "../admin-console/sales-agent.service";
import { listCrmStructure } from "../crm/crm.service";
import { getEntitlements } from "../billing/entitlements";
import type { VOICE_MODELS } from "../voice/voice-limits";
import { resolvePriceDeal } from "../agent/agreed-price";
import { LEGACY_UNKNOWN_HANDOFF_RULE, type CrmToolConfig, type GroupToolConfig, type StickerToolConfig, voiceToolConfigSchema } from "../agent-config/agent-config.schemas";
import { normalizeShippingConfig } from "../shipping/shipping-config";

/** Herramienta de CRM del agente resuelta con NOMBRES (lo que lee el prompt y la tool). */
export interface AgentCrmTool {
  enabled: boolean;
  board: { id: string; name: string };
  columns: Array<{ id: string; name: string; sortOrder: number; when: string }>;
  addTags: Array<{ id: string; name: string; when: string }>;
  removeTags: Array<{ id: string; name: string }>;
  onlyForward: boolean;
  maxPerTurn: number;
  notifyOwner: boolean;
}

/**
 * Resuelve crmToolConfig (ids) → nombres reales, descartando columnas/etiquetas
 * que ya no existen. Devuelve null si está apagada, sin módulo CRM o sin nada
 * permitido (así la tool no se expone y el prompt no cambia).
 */
async function resolveAgentCrmTool(companyId: string, raw: unknown): Promise<AgentCrmTool | null> {
  const cfg = raw && typeof raw === "object" ? (raw as Partial<CrmToolConfig>) : null;
  if (!cfg?.enabled || !cfg.crmId) return null;
  const ent = await getEntitlements(companyId);
  if (!ent.legacy && !ent.modules.includes("CRM")) return null;
  const { boards, tags } = await listCrmStructure(companyId);
  const board = boards.find((b) => b.id === cfg.crmId);
  if (!board) return null;
  const columns = (cfg.columns ?? [])
    .map((c) => {
      const col = board.columns.find((x) => x.id === c.columnId);
      return col ? { id: col.id, name: col.name, sortOrder: col.sortOrder, when: c.when } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  const addTags = (cfg.addTags ?? [])
    .map((t) => {
      const tag = tags.find((x) => x.id === t.tagId);
      return tag ? { id: tag.id, name: tag.name, when: t.when } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  const removeTags = (cfg.removeTagIds ?? [])
    .map((id) => tags.find((x) => x.id === id))
    .filter((x): x is NonNullable<typeof x> => !!x)
    .map((t) => ({ id: t.id, name: t.name }));
  if (!columns.length && !addTags.length) return null;
  return {
    enabled: true,
    board: { id: board.id, name: board.name },
    columns,
    addTags,
    removeTags,
    onlyForward: cfg.onlyForward !== false,
    maxPerTurn: Math.min(3, Math.max(1, Number(cfg.maxPerTurn) || 1)),
    notifyOwner: cfg.notifyOwner !== false,
  };
}

/** Herramienta de grupos del agente resuelta con NOMBRES. */
export interface AgentGroupTool {
  enabled: boolean;
  groups: Array<{ id: string; name: string; when: string }>;
  notifyOwner: boolean;
}

/**
 * Resuelve groupToolConfig (ids) → grupos guardados. null si está apagada, el
 * canal no es SMS Tools o ya no queda ningún grupo permitido (la tool no se
 * expone y el prompt no cambia).
 */
async function resolveAgentGroupTool(companyId: string, provider: string, raw: unknown): Promise<AgentGroupTool | null> {
  const cfg = raw && typeof raw === "object" ? (raw as Partial<GroupToolConfig>) : null;
  if (!cfg?.enabled || !cfg.groups?.length || provider !== "SMSTOOLS") return null;
  const saved = await prisma.whatsappGroup.findMany({
    where: { companyId, id: { in: cfg.groups.map((g) => g.groupId) } },
    select: { id: true, name: true },
  });
  const groups = cfg.groups
    .map((g) => {
      const row = saved.find((x) => x.id === g.groupId);
      return row ? { id: row.id, name: row.name, when: g.when } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  if (!groups.length) return null;
  return { enabled: true, groups, notifyOwner: cfg.notifyOwner !== false };
}

/** Herramienta de stickers del agente resuelta con las URLs de la galería. */
export interface AgentStickerTool {
  enabled: boolean;
  stickers: Array<{ id: string; url: string; when: string }>;
}

/**
 * Resuelve stickerToolConfig (ids) → stickers de la galería. null si está apagada
 * o ya no queda ningún sticker permitido (la tool no se expone y el prompt no cambia).
 */
async function resolveAgentStickerTool(companyId: string, raw: unknown): Promise<AgentStickerTool | null> {
  const cfg = raw && typeof raw === "object" ? (raw as Partial<StickerToolConfig>) : null;
  if (!cfg?.enabled || !cfg.stickers?.length) return null;
  const saved = await prisma.stickerAsset.findMany({
    where: { companyId, id: { in: cfg.stickers.map((s) => s.stickerId) } },
    select: { id: true, url: true },
  });
  const stickers = cfg.stickers
    .map((s) => {
      const row = saved.find((x) => x.id === s.stickerId);
      return row ? { id: row.id, url: row.url, when: s.when } : null;
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  if (!stickers.length) return null;
  return { enabled: true, stickers };
}

/** Notas de voz del agente ya validadas. La clave NO viaja aquí: se lee al generar. */
export interface AgentVoiceTool {
  enabled: boolean;
  voiceId: string;
  model: (typeof VOICE_MODELS)[number];
  speed: number;
  stability: number;
  similarity: number;
  style: number;
  when: string;
  /** Forma de hablar del dueño («Cómo hablas»); vacío = sin indicación extra. */
  speechStyle: string;
  /** Lista «GB = gigas» del dueño; vacío = sin lista. */
  pronunciations: string;
  maxChars: number;
  perDay: number;
}

/** null si está apagada, incompleta o sin clave (la tool no se expone y el prompt no cambia). */
function resolveAgentVoiceTool(raw: unknown, hasKey: boolean): AgentVoiceTool | null {
  if (!hasKey || !raw || typeof raw !== "object") return null;
  const parsed = voiceToolConfigSchema.safeParse(raw);
  if (!parsed.success || !parsed.data.enabled) return null;
  const { voiceId, model, speed, stability, similarity, style, when, speechStyle, pronunciations, maxChars, perDay } = parsed.data;
  return { enabled: true, voiceId, model, speed, stability, similarity, style, when, speechStyle, pronunciations, maxChars, perDay };
}

function normalizePhone(value: string) {
  return value.replace(/\D/g, "");
}

function phoneMatches(source: string, incoming: string) {
  const sourceDigits = normalizePhone(source);
  const incomingDigits = normalizePhone(incoming);

  if (!sourceDigits || !incomingDigits) {
    return false;
  }

  return (
    sourceDigits === incomingDigits ||
    sourceDigits.endsWith(incomingDigits) ||
    incomingDigits.endsWith(sourceDigits)
  );
}

async function findActiveUserByPhone(phone: string) {
  const users = await prisma.user.findMany({
    where: { isActive: true },
    select: {
      id: true,
      companyId: true,
      phone: true,
    },
  });

  return users.find((user) => phoneMatches(user.phone, phone)) ?? null;
}

export async function getBotConfig(account: string | undefined, phone: string) {
  const matchedUser = await findActiveUserByPhone(phone);
  if (!matchedUser) {
    throw new AppError("El numero indicado no pertenece a un usuario activo con acceso a esta configuracion", 403);
  }

  return buildBotConfig(matchedUser.companyId, account);
}

/**
 * Construye el contexto del agente para una empresa ya resuelta. Lo usa tanto
 * getBotConfig (resuelve la empresa por phone admin) como el runtime del agente
 * (resuelve la empresa por la cuenta SMS Tools que recibió el mensaje).
 */
export async function buildBotConfig(companyId: string, account?: string) {
  const whatsappConfig = await prisma.whatsappConfig.findFirst({
    where: {
      companyId,
      isActive: true,
      // El "account" puede ser el unique de SMS Tools o el phone_number_id de
      // Meta (que se guarda en metaPhoneNumberId). Aceptar ambos.
      ...(account ? { OR: [{ account }, { metaPhoneNumberId: account }] } : {}),
    },
    include: { company: true },
  });

  if (!whatsappConfig || !whatsappConfig.company.isActive) {
    if (account) {
      throw new AppError("No existe una configuracion activa para la cuenta de WhatsApp indicada", 404);
    }

    throw new AppError("No existe una configuracion activa de WhatsApp para el usuario indicado", 404);
  }

  const [agentConfig, paymentConfig, products, httpActions] = await Promise.all([
    prisma.agentConfig.findUnique({ where: { companyId: whatsappConfig.companyId } }),
    prisma.paymentConfig.findUnique({
      where: { companyId: whatsappConfig.companyId },
      include: {
        methods: {
          orderBy: { sortOrder: "asc" },
        },
      },
    }),
    prisma.product.findMany({
      where: {
        companyId: whatsappConfig.companyId,
        active: true,
      },
      include: productRelations,
      orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
    }),
    // Acciones HTTP expuestas al agente IA (tool dinámica accion_<slug>).
    listAgentActions(whatsappConfig.companyId).catch(() => []),
  ]);

  if (!agentConfig) {
    throw new AppError("Falta AgentConfig para esta empresa", 422);
  }

  // En modo FLOW (chatbot de flujos guiados) no se usa OpenAI ni el catálogo
  // del agente: no exigimos apiKey ni configuración de entrega por producto.
  // HYBRID (flujo califica → agente continúa) exige lo mismo que AI.
  const botMode = (whatsappConfig.company.botMode as "AI" | "FLOW" | "HYBRID") ?? "AI";

  if (!agentConfig.openaiApiKey && botMode !== "FLOW") {
    throw new AppError("Falta openaiApiKey para esta empresa", 422);
  }

  if (!paymentConfig) {
    throw new AppError("Falta PaymentConfig para esta empresa", 422);
  }

  // Entrega rubro-aware SIN tumbar el agente (antes un solo producto incompleto daba
  // 422 para toda la empresa; los creados por Copiloto/asistente/import no traían
  // estos campos). Ahora: físico sin physicalDelivery → mapBotProduct arma el objeto
  // por defecto y el prompt usa la entrega del negocio (deliveryConfig); digital
  // (infoproducto/streaming) en modo STATIC sin mensaje de entrega → se trata como
  // entrega MANUAL (el agente vende, valida el pago y avisa al dueño para que entregue)
  // y se marca deliveryMissing para que el prompt lo diga y el panel lo avise.
  const vertical = whatsappConfig.company.vertical;
  const digitalMissingDelivery = (product: { productType: string; digitalDelivery: { assignmentMode?: string | null; instructions?: string | null } | null }) =>
    (vertical === "INFOPRODUCT" || vertical === "STREAMER") &&
    product.productType === "DIGITAL" &&
    (product.digitalDelivery?.assignmentMode ?? "STATIC") === "STATIC" &&
    !product.digitalDelivery?.instructions?.trim();

  // Tenant de plataforma (agente de ventas del landing): anexar al prompt los
  // paquetes públicos EN VIVO — precios siempre actualizados sin recompilar.
  let basePrompt = agentConfig.basePrompt;
  try {
    if (await isPlatformSalesCompanyId(companyId)) {
      basePrompt += await getLivePlansPromptSection();
    }
  } catch {
    // Si billing falla, el chat sigue con el prompt lean sin la sección de precios.
  }

  return {
    success: true,
    business: {
      id: whatsappConfig.company.id,
      name: whatsappConfig.company.name,
      adminPhone: whatsappConfig.company.adminPhone,
      vertical: whatsappConfig.company.vertical,
      deliveryConfig: (whatsappConfig.company.deliveryConfig ?? null) as Record<string, unknown> | null,
      // «Envíos» (Empresa → Envíos): solo rubro comercial. null = apagado o sin configurar.
      shipping:
        whatsappConfig.company.vertical === "PHYSICAL_GOODS"
          ? normalizeShippingConfig(whatsappConfig.company.shippingConfig)
          : null,
      timezone: whatsappConfig.company.timezone,
      // Enlace fijo de videollamada por defecto (citas online); lo envía el sistema al confirmar.
      meetingUrl: whatsappConfig.company.meetingUrl ?? null,
      // Moneda del negocio: todo texto de dinero del agente deriva su símbolo de aquí.
      currency: whatsappConfig.company.currency ?? "PEN",
      botMode,
      // Pausa configurable entre mensajes consecutivos del bot (ver delivery.gapMsFor).
      messageGapEnabled: whatsappConfig.company.messageGapEnabled,
      messageGapSeconds: whatsappConfig.company.messageGapSeconds,
    },
    // Ajustes del proveedor de IA del tenant (OpenAI/Anthropic/Gemini): incluye
    // model/apiKey/temperature (shape histórico) + provider/baseUrl/caps/
    // transcriptionApiKey para los call sites multi-proveedor.
    openai: resolveAiSettings(agentConfig),
    whatsapp: {
      provider: whatsappConfig.provider,
      apiUrl: whatsappConfig.apiUrl,
      secret: whatsappConfig.secret,
      account: whatsappConfig.account,
    },
    payment: {
      enabled: paymentConfig.enabled,
      paymentMode: paymentConfig.paymentMode.toLowerCase(),
      methods: paymentConfig.methods.map((item) => ({
        method: item.method,
        number: item.number,
        holder: item.holder,
        sortOrder: item.sortOrder,
      })),
      notification: {
        whatsappPhone: paymentConfig.notificationPhone,
      },
      // Mensaje de cobro propio (null = el de fábrica): cobro total y cobro de adelanto.
      chargeMessage: paymentConfig.chargeMessage,
      advanceChargeMessage: paymentConfig.advanceChargeMessage,
      receiptReviewMode: paymentConfig.receiptReviewMode === "OWNER" ? "OWNER" : "AUTO",
      receiptReviewMessage: paymentConfig.receiptReviewMessage,
      // Modo ausente (apagado por defecto): ver awayModeActive en payment-methods.ts.
      awayMode: paymentConfig.awayMode,
      awayMessage: paymentConfig.awayMessage,
      awayUntil: paymentConfig.awayUntil,
      // Mercado Pago: el token viaja CIFRADO tal como está en BD; se descifra
      // recién al crear la preference (agent-tools) para no exponerlo en logs.
      mp: {
        enabled: paymentConfig.mpEnabled && Boolean(paymentConfig.mpAccessToken),
        accessTokenEnc: paymentConfig.mpAccessToken,
        feeMode: paymentConfig.mpFeeMode,
        feePercent: Number(paymentConfig.mpFeePercent),
        feeFixed: Number(paymentConfig.mpFeeFixed),
        feeIgv: paymentConfig.mpFeeIgv,
        // Canal chat: el link solo se agrega al cobro si está habilitado para el chat.
        chatEnabled: paymentConfig.mpChatEnabled,
        // ALWAYS = el link va en el mensaje de cobro; ON_REQUEST = solo si el cliente lo pide.
        chatMode: paymentConfig.mpChatMode === "ON_REQUEST" ? "ON_REQUEST" : "ALWAYS",
        // Link enviado aparte: mensaje propio (null = el de fábrica) y vigencia en días (null = no vence).
        chatLinkMessage: paymentConfig.mpChatLinkMessage,
        chatLinkExpiryDays: paymentConfig.mpChatLinkExpiryDays,
      },
    },
    agent: {
      basePrompt,
      salesStyle: agentConfig.salesStyle,
      rules: agentConfig.rules as string[],
      followupConfig: agentConfig.followupConfig ?? null,
      replyMode: (agentConfig.replyMode as string) ?? "OPEN",
      testNumbers: Array.isArray(agentConfig.testNumbers)
        ? (agentConfig.testNumbers as unknown[]).filter((x): x is string => typeof x === "string")
        : [],
      mutedNumbers: Array.isArray(agentConfig.mutedNumbers)
        ? (agentConfig.mutedNumbers as unknown[]).filter((x): x is string => typeof x === "string")
        : [],
      muteAfterSale: agentConfig.muteAfterSale ?? true,
      muteAfterSaleHours: agentConfig.muteAfterSaleHours ?? null,
      negotiationHandoff: agentConfig.negotiationHandoff ?? false,
      driveDenialGuard: agentConfig.driveDenialGuard ?? false,
      promptCache: agentConfig.promptCache ?? false,
      // Compat: antes el toggle del panel guardaba una frase en `rules`; si sigue
      // ahí, el negocio lo tenía activado → se respeta sin obligar a re-guardar.
      unknownHandoff:
        (agentConfig.unknownHandoff ?? false) ||
        (Array.isArray(agentConfig.rules) && (agentConfig.rules as unknown[]).includes(LEGACY_UNKNOWN_HANDOFF_RULE)),
      humanChatAlerts: agentConfig.humanChatAlerts ?? true,
      // Rubro Comercial: comportamiento configurable del agente.
      catalogMode: (agentConfig.catalogMode as string) ?? "preguntar",
      keywordMode: (agentConfig.keywordMode as string) ?? "detalle_y_preguntar",
      trackStock: agentConfig.trackStock ?? true,
      // Presentación del catálogo (texto / carta multimedia / ambos).
      catalogMediaMode: (agentConfig.catalogMediaMode as string) ?? "text",
      catalogMediaUrl: agentConfig.catalogMediaUrl ?? null,
      catalogMediaType: agentConfig.catalogMediaType ?? null,
      catalogMediaFileName: agentConfig.catalogMediaFileName ?? null,
      // Herramienta de CRM del agente (null = apagada: cero consultas extra).
      crmTool: await resolveAgentCrmTool(whatsappConfig.companyId, agentConfig.crmToolConfig),
      // Herramienta de grupos de WhatsApp del agente (null = apagada: cero consultas extra).
      groupTool: await resolveAgentGroupTool(whatsappConfig.companyId, whatsappConfig.provider, agentConfig.groupToolConfig),
      // Herramienta de stickers del agente (null = apagada: cero consultas extra).
      stickerTool: await resolveAgentStickerTool(whatsappConfig.companyId, agentConfig.stickerToolConfig),
      // Rebajas en el chat: el agente guarda el precio que acuerda (null = apagado).
      priceDeal: resolvePriceDeal(agentConfig.priceDealConfig),
      // Notas de voz del agente (null = apagada, sin voz elegida o sin clave).
      voiceTool: resolveAgentVoiceTool(agentConfig.voiceToolConfig, !!agentConfig.voiceApiKey),
      promptPreview: `${agentConfig.basePrompt}\n\nEstilo comercial: ${agentConfig.salesStyle}\nTemperatura: ${Number(agentConfig.temperature)}\nReglas:\n${Array.isArray(agentConfig.rules) ? agentConfig.rules.map((rule, index) => `${index + 1}. ${String(rule)}`).join("\n") : ""}`,
    },
    httpActions,
    products: products.map((p) => {
      const mapped = withVariantModifiers(
        mapBotProduct(p, {
          timezone: whatsappConfig.company.timezone,
          currencySymbol: symbolFor(whatsappConfig.company.currency),
        }),
      );
      if (!digitalMissingDelivery(p) || !mapped.digitalDelivery) return mapped;
      return {
        ...mapped,
        deliveryMissing: true,
        digitalDelivery: { ...mapped.digitalDelivery, assignmentMode: "MANUAL" },
      };
    }),
  };
}

/**
 * Variantes seleccionables en el carrito: para productos físicos con variantes
 * (talla/color), derivar modifierGroups sintéticos (priceDelta 0) que el carrito
 * ya sabe resolver, sin pisar modifierGroups reales (restaurante).
 */
function withVariantModifiers(p: ReturnType<typeof mapBotProduct>): ReturnType<typeof mapBotProduct> {
  // mapBotProduct deja productType en minúsculas ("physical"); comparar sin distinguir mayúsculas.
  if (String(p.productType).toUpperCase() !== "PHYSICAL" || !Array.isArray(p.variants) || !p.variants.length) return p;
  const vd = (p.verticalData ?? {}) as Record<string, unknown>;
  const existing = Array.isArray(vd.modifierGroups) ? (vd.modifierGroups as unknown[]) : [];
  const groups = (p.variants as Array<{ name: string; options: string[] }>).map((v) => ({
    name: v.name,
    required: true,
    options: (v.options ?? []).map((o) => ({ label: o, priceDelta: 0 })),
  }));
  return { ...p, verticalData: { ...vd, modifierGroups: [...existing, ...groups] } };
}
