/**
 * Herramientas (tool-calling) del agente. Cada una mapea a lógica/Prisma ya
 * existente; el modelo decide cuándo usarlas. Las que envían algo al cliente
 * (multimedia, métodos de pago, entrega) empujan mensajes al `outbox` que el
 * runtime vacía en orden por WhatsApp; el resto sólo devuelven datos al modelo.
 */

import { repeatsVoiceNote } from "./voice-guard";
import { pickPaymentProducts, type PaymentProductPick } from "./payment-product";
import { applyPronunciations } from "../voice/voice-speech";
import { VoiceError, cleanSpokenText, generateVoiceNote, voiceModelHasTags, voiceNotesToday, voiceTextProblem } from "../voice/voice-tts";
import { loadVoiceApiKey } from "../agent-config/agent-config.service";
import { matchProductFile } from "../../lib/product";
import { isPlainAmount, planOptions } from "../products/product-plans";
import { actionInScope, actionToolName, baseVars, contextVars, executeAction, type ActionScope } from "../http-actions/http-actions.service";
import { isRequiredParam, paramToolProperty, validateAgentParams, type AgentParam } from "../http-actions/http-action-params";
import { createExternalOrder, type CreateOrderConfig } from "../orders/external-order.service";
import { errorMessageOf, matchErrorRule, selectResponse, textAt, varsToSave, type ErrorRule, type SaveVar } from "../http-actions/http-action-response";
import { flattenJson, renderSingleBrace, type FlatVars } from "../../lib/http-template";
import { extOf, isDocumentExt } from "../../lib/document-types";
import { Prisma, ScheduledMessageType } from "@prisma/client";
import { cleanDriveQuery } from "../drive/drive-link-guard";
import { prisma } from "../../lib/prisma";
import type { ToolDefinition } from "../../lib/openai";
import { AGREED_PRICE_TOOL, agreedPriceFromReceipt, priceDealOf, runAgreedPriceTool } from "./agreed-price";
import { isUnderpaid, isUnknownOverpay, paidAmountToSearch } from "./payment-amount";
import { OPTIONAL_ACTION_WAIT_MS, actionVarPrefix, renderOptionalFollowups, savedDeliveryVars, stripActionParts, withDeadline } from "./delivery-optional";
import type { getBotConfig } from "../bot/bot.service";
import { symbolFor } from "../../lib/currency";
import type { ConversationState } from "./conversation.service";
import { setBotPaused } from "./conversation.service";
import { applyCrmAndTagActions } from "../crm/crm.service";
import { createNote } from "../customers/customers.service";
import { mediaKindFor } from "./outbound";
import {
  addToCart,
  removeFromCart,
  clearCart,
  setCartQuantity,
  summarizeCart,
  renderCartText,
  checkoutCart,
  parsePrice,
} from "./cart.service";
import { env } from "../../config/env";
import {
  deliveryDriveRefs,
  driveSearchEnabled,
  getFile,
  driveFileKind,
  driveMediaPlayable,
  driveFormatLabel,
  driveViewLink,
  driveDownloadUrl,
  describeEntry,
  DRIVE_ATTACH_MAX_BYTES,
  DriveAccessError,
  type DriveEntry,
} from "../../lib/google-drive";
import { searchProductDrive, browseProductFolder, pickSample, pickOwnSample, fallbackSample, onDemandFiles, MATCH_LEVELS, type MatchLevel } from "../drive/drive-search";

/** Valida el parámetro minCoincidencia de obtener_muestra (default parcial). */
export function matchLevelArg(v: unknown): MatchLevel {
  const s = String(v ?? "").toLowerCase();
  return (MATCH_LEVELS as string[]).includes(s) ? (s as MatchLevel) : "parcial";
}
import { drivePurchased, blockedFolderIds, allowedFolderIds, documentLocked, type DeliveryDocKind } from "../drive/drive-guard";
import { prepareDrivePdfSample } from "../drive/drive-pdf-sample";
import { needsMediaProbe, probeDriveMedia } from "../../lib/drive-media-probe";
import { fallbackLinkText } from "./delivery";
import { cleanClipSeconds, isHeavyDriveVideo, requestDriveVideo } from "../drive/drive-video";
import { findChatApprovedReceiptId, noteChatReceipt, stampReceiptChat } from "./chat-receipt";
import { decryptCredential } from "../../lib/credentials-crypto";
import {
  composePaymentMethodsMessage,
  mpChatOn,
  clearMpLinkState,
  ownerReviewsPayments,
  DEFAULT_RECEIPT_REVIEW_MESSAGE,
  OWNER_REVIEW_HANDOFF,
  AWAY_WAIT_MS,
  DEFAULT_AWAY_MESSAGE,
  awayModeActive,
  type ChargeInfo,
} from "./payment-methods";
import { mpCreatePreference, mpLinkAmount } from "../../lib/mercadopago-client";
import { getEntitlements } from "../billing/entitlements";
import { publicStoreUrlIfLive } from "../storefront/storefront-public-url";
import { noteDelivery, noteEmptyDelivery, repurchaseNeedsHuman } from "./repurchase";
import { closeWebCart, webCartOf } from "../storefront/store-recovery.service";
import { consumePersonalLinksPaidByChat, hasLinkVar, linkPrice, renderLinkVars, replaceLinkVars } from "../storefront/store-links.service";
import {
  matchPayments,
  claimPayment,
  updatePaymentStatus,
} from "../public-payments/public-payments.service";
import { createAgentOrder, createOrderFromCart, findOpenChatOrder, sameProducts, type OrderShippingInput } from "./order.service";
import { markOrderPaid, findPendingOrderForCustomer } from "../orders/orders.service";
import { recordSaleForMeta } from "../meta-capi/meta-sales.service";
import {
  createBooking,
  reasonMessage,
  findUpcomingBookingForCustomer,
  updateBookingStatus,
  rescheduleBooking,
} from "../bookings/bookings.service";
import { getAvailabilityByDay, formatSlotLabel, isSlotAvailable, localDateKey, type AvailabilityDay } from "../bookings/availability.service";
import { calendarLinksMessage, type CalendarLinks } from "../bookings/calendar.service";
import { schedulePaymentRecheck, CANCEL_REASON, cancelPendingReminders } from "../scheduler/scheduler.service";
import { claimAvailableCredential, countAvailable, peekAvailableCredential } from "../streaming-inventory/streaming-inventory.service";
import { createSubscriptionForSale, type RenewalReminderConfig } from "../subscriptions/subscriptions.service";
import { mailerEnabled } from "../../lib/mailer";
import { sendDigitalDeliveryEmail, EmailDeliveryError } from "./email-delivery";
import { applySpintax } from "./reminder-templates";
import { normalizeSmartFollowup, resolvePostponeDate, formatPostponeDate, markFollowupReset, activePostpone } from "../scheduler/smart-followup";
import { normalizeQuietHours, zonedParts } from "../scheduler/quiet-hours";
import {
  shippingOn,
  enabledDeliveryTypes,
  type ShippingConfig,
  handoffOnOrderFor,
} from "../shipping/shipping-config";
import { searchAgencies, courierLabel } from "../shipping/agency-search";
import { resolveOrderShipping, resolvePaymentModeChoice, type OrderPayMode } from "../shipping/order-shipping-resolver";
import { autoGroupAdd, autoGroupAddOnSale } from "../whatsapp-groups/whatsapp-groups.service";
import { orderDueFor, applyOrderPayment, acceptsAmount, moneyOf, type OrderDue } from "../orders/order-money";
import { candidatesText, reopenIfLateExpired, resolvePaymentOrder, type PayCandidate } from "../orders/payment-target";

/** Tope de archivos por envío (enviar_multimedia con fileIds y presentación). */
const MAX_FILES_PER_SEND = 12;

/** Tope de búsquedas de agencias por turno (buscar_agencias). */
const MAX_AGENCY_SEARCHES_PER_TURN = 4;

/** Comparación laxa de nombres (acentos/orden) para detectar confusión de titular. */
function looseNameNorm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function sameHolder(input: string, holder: string): boolean {
  const a = looseNameNorm(input);
  const b = looseNameNorm(holder);
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = new Set(a.split(" ").filter((t) => t.length >= 3));
  const tb = new Set(b.split(" ").filter((t) => t.length >= 3));
  let common = 0;
  for (const t of ta) if (tb.has(t)) common++;
  return common >= 2; // ≥2 nombres/apellidos en común = es nuestro titular
}

/** Muletillas del flujo de pago que NO cuentan como evidencia de un nombre de
 *  titular escrito por el cliente (guarda anti-payerName-inventado de validar_pago):
 *  aunque aparezcan en sus mensajes, un "listo"/"pago"/"yape" no es un nombre. */
const PAYMENT_FILLER_WORDS = new Set([
  "listo", "vale", "claro", "bueno", "buenas", "hola", "gracias", "ahora", "rato",
  "momento", "luego", "ahorita", "mando", "envio", "confirmo", "pago", "pague",
  "pagado", "pagare", "yape", "yapee", "plin", "transferencia", "deposito",
  "comprobante", "captura", "titular", "nombre", "cuenta", "numero", "operacion",
  "codigo", "señor", "senor", "amigo", "hermano", "todavia", "aun",
  // stopwords comunes que sobreviven al filtro de ≥3 letras
  "mas", "una", "uno", "unos", "unas", "este", "esta", "esto", "ese", "esa", "eso",
  "para", "pero", "porque", "cuando", "donde", "como", "aqui", "alli", "algo",
  "todo", "nada", "con", "sin", "los", "las", "del", "que", "por",
]);

type BotConfig = Awaited<ReturnType<typeof getBotConfig>>;
type BotProduct = BotConfig["products"][number];

/**
 * Entrega por correo disponible para este negocio: SMTP de la plataforma
 * configurado y al menos un producto digital con emailEnabled. Se usa para
 * exponer la tool y el bloque del prompt SOLO a esos tenants.
 */
export function emailDeliveryAvailable(config: BotConfig): boolean {
  if (!mailerEnabled()) return false;
  return config.products.some(
    (p) => p.productType === "digital" && Boolean((p.digitalDelivery as { emailEnabled?: boolean } | null)?.emailEnabled),
  );
}

/** Herramienta de CRM del agente: solo si el dueño la activó con una lista blanca (bot.service la resuelve). */
export function crmToolAvailable(config: BotConfig): boolean {
  const t = config.agent.crmTool;
  return !!t?.enabled && (t.columns.length > 0 || t.addTags.length > 0);
}

/** Herramienta de grupos de WhatsApp del agente: solo con lista blanca activa y canal SMS Tools (bot.service la resuelve). */
export function groupToolAvailable(config: BotConfig): boolean {
  const t = config.agent.groupTool;
  return !!t?.enabled && t.groups.length > 0;
}

/**
 * Tras una nota de voz, el texto final solo sirve para datos que el cliente deba copiar.
 * Un texto que solo la anuncia («aquí te envié la nota de voz») delata al bot: se descarta.
 * No se toca si trae cifras, links o una pregunta.
 */
export function shouldDropFinalTextAfterVoice(ctx: TurnContext, finalText: string): boolean {
  const t = finalText.trim();
  if (!t || !ctx.voiceSentThisTurn) return false;
  // Repite lo que ya dijo en la nota (sin links que copiar): sobra.
  const transcript = (ctx.outbox ?? []).find((m) => m.voice)?.voice?.transcript ?? "";
  if (transcript && !/https?:\/\//.test(t) && repeatsVoiceNote(t, transcript)) return true;
  if (/\d|https?:\/\/|[?¿]/.test(t)) return false;
  return t.length <= 160 && /\b(nota de voz|audio|mensaje de voz|te lo (dije|explique|expliqué)|escuchal[oa]|esc[uú]chal[oa])\b/i.test(t);
}

/** Aviso al dueño cuando la voz falla por su cuenta de ElevenLabs: uno cada 6 h por negocio. */
const voiceWarnedAt = new Map<string, number>();
function warnVoiceFailure(ctx: TurnContext, reason: string): void {
  const last = voiceWarnedAt.get(ctx.companyId) ?? 0;
  if (Date.now() - last < 6 * 60 * 60_000) return;
  voiceWarnedAt.set(ctx.companyId, Date.now());
  ctx.adminNotices.push(`⚠️ Notas de voz: el agente no pudo generar un audio y respondió por texto.\nMotivo: ${reason}\nRevísalo en Agente IA → Voz.`);
}

/** Herramienta de stickers del agente: solo con lista blanca activa (bot.service la resuelve contra la galería). */
export function stickerToolAvailable(config: BotConfig): boolean {
  const t = config.agent.stickerTool;
  return !!t?.enabled && t.stickers.length > 0;
}

/** Notas de voz del agente: solo si el dueño las activó con voz, clave y regla «cuándo» (bot.service la resuelve). */
export function voiceToolAvailable(config: BotConfig): boolean {
  const t = config.agent.voiceTool;
  return !!t?.enabled && !!t.voiceId;
}

/** Productos digitales cuya entrega contiene links de Google Drive (carpetas/archivos públicos). */
export function productsWithDrive(config: BotConfig): BotProduct[] {
  return config.products.filter((p) => p.productType === "digital" && deliveryDriveRefs(p.digitalDelivery).length > 0);
}

/**
 * Búsqueda en Drive disponible: API key de la plataforma configurada y al menos un
 * producto con links de Drive en su entrega. Solo esos tenants ven las tools y el bloque del prompt.
 */
export function driveSearchAvailable(config: BotConfig): boolean {
  return driveSearchEnabled() && productsWithDrive(config).length > 0;
}

/** El dueño activó «Posponer cuando el cliente lo pide» (Recordatorios → Seguimiento inteligente). */
export function postponeAvailable(config: BotConfig): boolean {
  return normalizeSmartFollowup(config.agent.followupConfig).postpone.enabled;
}

/**
 * «Envíos» encendido con al menos un tipo de entrega (Empresa → Envíos, solo rubro
 * comercial). null = el negocio registra y cobra pedidos como siempre.
 */
export function shippingOf(config: BotConfig): ShippingConfig | null {
  const cfg = config.business.shipping;
  return shippingOn(cfg) && enabledDeliveryTypes(cfg).length > 0 ? cfg : null;
}

/** Buscador de agencias disponible: envío por agencia encendido con una courier que tiene catálogo. */
export function agencySearchAvailable(config: BotConfig): boolean {
  const cfg = shippingOf(config);
  return !!cfg && cfg.types.agencia.enabled && cfg.types.agencia.couriers.length > 0;
}

/**
 * Con «Envíos» encendido, registrar_pedido y registrar_pedido_carrito ganan los datos
 * del envío y cambian la secuencia: primero el pedido (el sistema calcula envío, total
 * y adelanto) y después el cobro. Mismo recurso que PAYMENT_TOOL_WITH_MP_LINK.
 */
function orderToolWithShipping(tool: ToolDefinition, cfg: ShippingConfig): ToolDefinition {
  const params = tool.function.parameters as { required?: string[]; properties?: Record<string, unknown> };
  const agencia = cfg.types.agencia;
  const needsDocument = cfg.askDocument && (agencia.enabled || cfg.types.recojo.enabled);
  const properties: Record<string, unknown> = {
    ...params.properties,
    address: {
      type: "string",
      description:
        "Dirección exacta de entrega, con calle y número (un distrito o una ciudad sola no basta). Solo en entrega a domicilio; en agencia o recojo se omite.",
    },
    adicional: {
      type: "boolean",
      description:
        "Solo true si el cliente ya tiene un pedido abierto y pide OTRO pedido aparte. Sin esto, registrar de nuevo los mismos productos corrige el pedido abierto (no crea otro).",
    },
    tipoEntrega: {
      type: "string",
      enum: enabledDeliveryTypes(cfg).map((t) => t.toLowerCase()),
      description: "Cómo recibe el pedido el cliente (lo que eligió).",
    },
    cobro: {
      type: "string",
      enum: ["adelantado", "contra_entrega"],
      description: "Solo si la herramienta lo pide (el negocio deja elegir al cliente cómo pagar): lo que el cliente eligió.",
    },
    telefonoRecibe: { type: "string", description: "Teléfono de quien recibe o recoge, solo si es distinto al de este chat." },
  };
  if (agencia.enabled) {
    const couriers = [...agencia.couriers.map((c) => courierLabel(c)), ...agencia.otrosCouriers];
    if (agencia.couriers.length) {
      properties.agenciaId = { type: "string", description: "Envío por agencia: id de la agencia elegida, tal cual lo devolvió buscar_agencias." };
    }
    properties.agenciaTexto = {
      type: "string",
      description:
        "Envío por agencia sin id de catálogo: nombre o zona de la agencia tal como la dijo el cliente, o 'por coordinar' si se define después.",
    };
    properties.courier = { type: "string", description: `Courier del envío por agencia. Opciones del negocio: ${couriers.join(", ") || "la que indique el negocio"}.` };
  }
  if (needsDocument) {
    properties.documento = { type: "string", description: "DNI o documento de quien recoge (agencia o recojo en tienda)." };
  }
  const required = [...(params.required ?? []).filter((k) => k !== "address"), "tipoEntrega"];
  const cart = tool.function.name === "registrar_pedido_carrito";
  return {
    ...tool,
    function: {
      ...tool.function,
      description:
        (cart
          ? "Registra UN pedido con todo el carrito y sus datos de envío. "
          : "Registra el pedido de un producto FÍSICO con sus datos de envío (un solo producto; si ya lo agregaste al carrito también sirve: se registra con lo que hay en el carrito. Con VARIOS productos distintos usa registrar_pedido_carrito). ") +
        "Úsalo cuando el cliente confirme la compra y tengas el nombre de quien recibe, el tipo de entrega y los datos de ese tipo" +
        (needsDocument ? " (en agencia o recojo también el documento de quien recoge)" : "") +
        ". Registra PRIMERO: el sistema calcula envío, total y adelanto y los devuelve. El cobro va DESPUÉS con enviar_metodos_pago, que toma el monto del pedido." +
        " Si el cliente ya tiene un pedido abierto con los mismos productos, esta herramienta lo corrige con los datos nuevos y conserva su código.",
      parameters: { ...params, required, properties },
    },
  };
}

/** Nombres de las tools que se ocultan al modelo cuando no aplican al negocio. */
/** De qué trata el chat, para el alcance de las acciones externas (producto en foco y anuncio de origen). */
export interface ChatScope {
  productIds: string[];
  adSourceIds: string[];
}

export function chatScopeOf(ctx: TurnContext): ChatScope {
  const productIds = [ctx.state.selectedProductId, ctx.adFocusProductId].filter((x): x is string => !!x);
  return { productIds: [...new Set(productIds)], adSourceIds: ctx.adSourceIds ?? [] };
}

/**
 * Herramientas del agente. `chat` (opcional) aplica el alcance de las acciones externas:
 * una acción limitada a ciertos productos o anuncios solo aparece en los chats que
 * corresponden. Sin `chat` no se filtra nada (uso fuera de un turno).
 */
export function toolDefinitionsFor(config: BotConfig, chat?: ChatScope, opts?: { answerOnly?: boolean }): ToolDefinition[] {
  const hidden = new Set<string>();
  // «Responder con el bot»: solo consulta. Todo lo que cobra, entrega, agenda o deriva se oculta.
  if (opts?.answerOnly) {
    for (const t of TOOL_DEFINITIONS) if (!ANSWER_ONLY_TOOLS.has(t.function.name)) hidden.add(t.function.name);
  }
  if (!agencySearchAvailable(config)) hidden.add("buscar_agencias");
  if (!emailDeliveryAvailable(config)) hidden.add("entregar_por_correo");
  if (!crmToolAvailable(config)) hidden.add("actualizar_crm");
  if (!groupToolAvailable(config)) hidden.add("agregar_a_grupo");
  if (!stickerToolAvailable(config)) hidden.add("enviar_sticker");
  if (!priceDealOf(config)) hidden.add(AGREED_PRICE_TOOL);
  if (!voiceToolAvailable(config)) hidden.add("enviar_nota_de_voz");
  if (!postponeAvailable(config)) hidden.add("posponer_seguimiento");
  // El dueño revisa cada pago: el agente no valida, solo reporta el pago (y al revés en automático).
  hidden.add(ownerReviewsPayments(config.payment) ? "validar_pago" : "reportar_pago");
  if (!driveSearchAvailable(config)) {
    hidden.add("buscar_en_drive");
    hidden.add("enviar_archivo_drive");
    hidden.add("obtener_muestra");
  }
  let base = hidden.size ? TOOL_DEFINITIONS.filter((t) => !hidden.has(t.function.name)) : TOOL_DEFINITIONS;
  // Con Mercado Pago encendido en el chat, enviar_metodos_pago gana el parámetro soloLink.
  if (mpChatOn(config.payment)) {
    base = base.map((t) => (t.function.name === "enviar_metodos_pago" ? PAYMENT_TOOL_WITH_MP_LINK : t));
  }
  // Con «Envíos» encendido, los dos registros de pedido piden los datos del envío.
  const shipCfg = shippingOf(config);
  if (shipCfg) {
    base = base.map((t) =>
      t.function.name === "registrar_pedido" || t.function.name === "registrar_pedido_carrito" ? orderToolWithShipping(t, shipCfg) : t,
    );
  }
  // «Responder con el bot»: las acciones externas (otros sistemas) tampoco se ofrecen.
  if (opts?.answerOnly) return base;
  const dynamic = agentHttpActionsOf(config)
    .filter((a) => !chat || actionInScope(a.scope, chat))
    .map(httpActionToolDef);
  return dynamic.length ? [...base, ...dynamic] : base;
}

/**
 * Herramientas que quedan en «Responder con el bot» (turno único en un chat en atención
 * humana): buscar y mostrar información. Nada que cobre, valide, entregue, agende,
 * programe seguimientos o derive.
 */
export const ANSWER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "buscar_producto",
  "enviar_ficha",
  "enviar_catalogo",
  "enviar_multimedia",
  "buscar_agencias",
  "buscar_en_drive",
  "obtener_muestra",
  "enviar_archivo_drive",
  "ver_carrito",
  "consultar_disponibilidad",
  "enviar_sticker",
  "enviar_nota_de_voz",
]);

/** ¿La herramienta se puede usar en «Responder con el bot»? Puro. */
export function allowedInAnswerOnly(name: string): boolean {
  return ANSWER_ONLY_TOOLS.has(name);
}

/** Variante de enviar_metodos_pago para negocios con Mercado Pago en el chat. */
const PAYMENT_TOOL_WITH_MP_LINK: ToolDefinition = {
  type: "function",
  function: {
    name: "enviar_metodos_pago",
    description:
      "Envía al cliente los métodos de pago y el monto a pagar (del carrito o del producto seleccionado). Úsalo SOLO cuando exprese intención clara de pagar/comprar/activar. Con soloLink:true envía ÚNICAMENTE el link de pago de Mercado Pago (tarjeta y otros medios), sin los métodos manuales. Puedes llamarla las veces que haga falta: cada llamada envía un link NUEVO con el monto vigente. El link solo llega al cliente si llamas a esta herramienta (tú no conoces la URL).",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        soloLink: {
          type: "boolean",
          description:
            "true = enviar solo el link de pago de Mercado Pago (mensaje corto con el monto y el link; la confirmación es automática). Para cuando el cliente quiere pagar con tarjeta u otro medio distinto a los métodos manuales, según las instrucciones del negocio.",
        },
      },
    },
  },
};

/** Acciones HTTP que el dueño marcó "disponible para el agente" (bot.service las carga). */
export type AgentHttpAction = {
  id: string;
  name: string;
  toolName: string;
  description: string;
  params: AgentParam[];
  oncePerCustomer: boolean;
  resultHint: string | null;
  responseVar: string;
  /** Manejo de la respuesta (opcionales: una configuración vieja no los trae). */
  method?: string;
  idempotencyAuto?: boolean;
  responseSelect?: string[];
  responseMaxItems?: number | null;
  replyField?: string | null;
  errorMap?: ErrorRule[];
  saveVars?: SaveVar[];
  requireConfirmation?: boolean;
  integration?: { id: string; name: string; instructions: string } | null;
  /** «Crear pedido con la respuesta» (null = no crea pedido). */
  createOrder?: CreateOrderConfig | null;
  /** Alcance por producto o anuncio (null = siempre disponible). */
  scope?: ActionScope | null;
};

/**
 * ¿El negocio tiene alguna acción que crea pedidos desde un sistema externo? Es la
 * compuerta de todo el cobro de esos pedidos: sin esto, el agente se comporta igual
 * que siempre.
 */
export function externalOrdersEnabled(config: BotConfig): boolean {
  return agentHttpActionsOf(config).some((a) => !!a.createOrder);
}
export function agentHttpActionsOf(config: BotConfig): AgentHttpAction[] {
  const list = (config as { httpActions?: AgentHttpAction[] }).httpActions;
  return Array.isArray(list) ? list : [];
}

/** Definición de tool para una acción HTTP: el "cuándo" lo decide el dueño (descripción + su prompt). */
function httpActionToolDef(a: AgentHttpAction): ToolDefinition {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  const askClient: string[] = [];
  for (const p of a.params) {
    if (!p?.name) continue;
    properties[p.name] = paramToolProperty(p);
    if (isRequiredParam(p)) required.push(p.name);
    // Lo que sale de otra acción no se le pide al cliente.
    if (isRequiredParam(p) && !p.source) askClient.push(p.name);
  }
  return {
    type: "function",
    function: {
      name: a.toolName,
      description:
        `${a.description} (acción externa configurada por el negocio: llama a su API).` +
        (a.oncePerCustomer ? " Se ejecuta UNA sola vez por cliente: si ya se hizo, devuelve los mismos datos." : "") +
        (askClient.length ? ` Antes de llamarla pide al cliente: ${askClient.join(", ")}.` : "") +
        (a.requireConfirmation ? " Requiere que el cliente CONFIRME: la primera llamada no ejecuta nada y te pide confirmar con él; ejecuta al llamarla de nuevo con los mismos datos después de su «sí»." : ""),
      parameters: { type: "object", additionalProperties: false, required, properties },
    },
  };
}

const MAX_HTTP_ACTIONS_PER_TURN = 3;
/** Una confirmación pedida vale una hora: después hay que volver a pedirla. */
const CONFIRM_TTL_MS = 60 * 60_000;

/** Ejecuta una acción HTTP del agente (tool dinámica accion_<slug>). */
async function runAgentHttpAction(ctx: TurnContext, action: AgentHttpAction, args: Record<string, unknown>): Promise<string> {
  const slug = action.toolName.replace(/^accion_/, "");
  const results = ctx.state.httpResults ?? {};
  const resultHint = action.resultHint || "Usa estos datos en tu respuesta al cliente (cópialos tal cual); no inventes campos que no estén.";
  // El runtime ya empujó ESTA llamada a toolsCalled: las anteriores son calls - 1.
  const allCalls = (ctx.toolsCalled ?? []).filter((n) => n.startsWith("accion_"));
  const previousCalls = Math.max(0, allCalls.length - 1);
  // Misma acción con los MISMOS datos repetida en el turno: devolver lo ya obtenido sin
  // volver a llamar a la API. Con datos distintos (otra fecha, otra reserva) sí se llama.
  const callKey = `${action.toolName}|${JSON.stringify(action.params.map((p) => [p.name, String(args[p.name] ?? "").trim()]))}`;
  const cached = ctx.httpCallCache?.[callKey];
  if (cached) {
    return JSON.stringify({ ok: true, repetida: true, datos: cached, nota: `Ya ejecutaste esta acción con estos mismos datos en este turno: usa este resultado, no la vuelvas a llamar. ${resultHint}` });
  }
  if (previousCalls >= MAX_HTTP_ACTIONS_PER_TURN) {
    return JSON.stringify({ ok: false, error: `Ya ejecutaste ${MAX_HTTP_ACTIONS_PER_TURN} acciones externas en este turno.`, nota: "Responde al cliente con lo que ya tienes; si falta algo, continúa en el siguiente mensaje." });
  }
  // Validación ANTES de llamar a la API: tipos, listas, rangos y valores que deben
  // copiarse de la respuesta de otra acción. El error va al modelo, nunca al cliente.
  const check = validateAgentParams(action.params, args, { sourceResults: results, slugOf: (n) => actionToolName(n).replace(/^accion_/, ""), skipSource: Boolean(ctx.simulate) });
  if (!check.ok) {
    if (check.missing.length && !check.errors.length) {
      return JSON.stringify({ ok: false, error: `Faltan datos: ${check.missing.join(", ")}`, nota: `Pídele al cliente ${check.missing.join(", ")} en UNA línea y vuelve a llamar.` });
    }
    return JSON.stringify({
      ok: false,
      error: `Datos no válidos: ${[...check.errors, ...(check.missing.length ? [`faltan: ${check.missing.join(", ")}`] : [])].join("; ")}`,
      nota: "Corrige esos datos y vuelve a llamar a la herramienta. NO le muestres este error al cliente ni le hables de formatos: si te falta un dato suyo, pídeselo en palabras simples.",
    });
  }

  // Confirmación previa: la primera llamada NO ejecuta. Solo se ejecuta cuando el agente
  // vuelve a llamar con los mismos datos en un turno POSTERIOR (el cliente ya contestó).
  if (action.requireConfirmation && !ctx.simulate) {
    const now = Date.now();
    const pending = Object.fromEntries(Object.entries(ctx.state.httpPendingConfirm ?? {}).filter(([, at]) => now - at < CONFIRM_TTL_MS));
    const askedAt = pending[callKey];
    const askedThisTurn = ctx.httpConfirmAsked?.includes(callKey) ?? false;
    if (!askedAt || askedThisTurn) {
      ctx.state.httpPendingConfirm = { ...pending, [callKey]: askedAt ?? now };
      ctx.httpConfirmAsked = [...(ctx.httpConfirmAsked ?? []), callKey];
      return JSON.stringify({
        ok: false,
        pendienteConfirmacion: true,
        nota: "Esta acción necesita la confirmación EXPLÍCITA del cliente y todavía NO se ejecutó. Dile en una línea qué vas a hacer exactamente (con los datos concretos) y pregúntale si confirma. Cuando responda que sí, vuelve a llamar a esta herramienta con los MISMOS datos. Si dice que no o cambia algo, no la llames con estos datos.",
      });
    }
    delete pending[callKey];
    ctx.state.httpPendingConfirm = Object.keys(pending).length ? pending : null;
  }

  if (ctx.simulate) {
    const vars: FlatVars = { [`${action.responseVar}.status`]: "200", [`${action.responseVar}.ok`]: "true", [`${action.responseVar}.body`]: "{simulado}" };
    ctx.state.httpResults = { ...results, [slug]: vars };
    return JSON.stringify({ ok: true, simulado: true, datos: vars, nota: `(Simulación: no se llamó a la API real.) ${resultHint}` });
  }

  const product = ctx.state.selectedProductId ? findProductById(ctx, ctx.state.selectedProductId) : null;
  const customer = await prisma.customer.findUnique({ where: { id: ctx.customerId }, select: { name: true, email: true, metadata: true } }).catch(() => null);
  // Variables guardadas por otras acciones ({{var.x}}): disponibles siempre. El resto de
  // variables de la ficha solo entra en modo híbrido, como hasta ahora.
  const md = (customer?.metadata && typeof customer.metadata === "object" && !Array.isArray(customer.metadata) ? customer.metadata : {}) as Record<string, unknown>;
  const stored = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, unknown>;
  const savedVars = Object.fromEntries(Object.entries(stored).filter(([k, v]) => k.startsWith("var.") && typeof v === "string")) as FlatVars;
  const vars: FlatVars = {
    ...baseVars({
      companyName: ctx.config.business.name,
      customer: { id: ctx.customerId, name: customer?.name ?? null, phone: ctx.customerPhone, email: customer?.email ?? null },
      conversationId: ctx.conversationId,
      product: product ? { id: product.id, name: product.name, price: product.price } : null,
    }),
    ...(await contextVars({ companyId: ctx.companyId, conversationId: ctx.conversationId, customerId: ctx.customerId, timezone: ctx.config.business.timezone ?? null })),
    ...savedVars,
    ...(ctx.customerFlowVars ?? {}),
  };
  for (const p of action.params) if (p?.name) vars[`param.${p.name}`] = check.values[p.name] ?? "";

  const run = () =>
    executeAction({
      companyId: ctx.companyId,
      actionId: action.id,
      vars,
      source: "AGENT",
      refs: { customerId: ctx.customerId, conversationId: ctx.conversationId, productId: product?.id ?? null },
      idempotencyKey: action.oncePerCustomer ? `agent:${action.id}:${ctx.customerId}` : null,
    });

  try {
    let { result } = await run();
    // Tope de llamadas de la acción: no es un error del sistema externo ni aplican las reglas de error.
    if (!result.ok && result.status === "BLOCKED" && /^Límite de llamadas/.test(result.error ?? "")) {
      (ctx.guardEvents ??= []).push(`acción externa «${action.name}» bloqueada: ${result.error}`);
      return JSON.stringify({ ok: false, error: result.error, nota: "Esta gestión ya se intentó demasiadas veces. NO la vuelvas a llamar en esta conversación. Dile al cliente, sin tecnicismos, que por ahora no puedes completarla y ofrécele otra vía." });
    }
    if (!result.ok) {
      // Reglas del dueño para este error. La primera que aplica manda.
      let rule = matchErrorRule(action.errorMap ?? [], result.httpStatus, result.json);
      // «Reintentar» lo hace el sistema una vez, y solo si repetir no puede duplicar nada.
      if (rule?.conducta === "reintentar" && (action.method === "GET" || action.idempotencyAuto)) {
        ({ result } = await run());
        if (!result.ok) rule = null;
      }
      if (!result.ok) {
        const base = { ok: false, error: result.error ?? `La API respondió ${result.httpStatus ?? "sin estado"}` };
        const noTech = "Nunca le muestres al cliente códigos, nombres de herramientas ni datos técnicos.";
        if (rule?.conducta === "consultar_accion" && rule.accion) {
          const next = actionToolName(rule.accion);
          return JSON.stringify({ ...base, nota: `No le hables de un error al cliente. Ejecuta AHORA la herramienta ${next} para obtener datos actualizados y, con ese resultado, ofrécele alternativas reales. ${noTech}` });
        }
        if (rule?.conducta === "explicar_motivo") {
          const motivo = errorMessageOf(result.json, rule.mensajeCampo);
          return JSON.stringify({
            ...base,
            motivo: motivo || null,
            nota: motivo
              ? `Explícale al cliente este motivo con tus palabras, en una línea y sin tecnicismos: «${motivo}». Luego ofrécele cómo seguir. ${noTech}`
              : `Dile al cliente que no se pudo completar esa gestión y ofrécele cómo seguir. ${noTech}`,
          });
        }
        if (rule?.conducta === "derivar_humano") {
          markHandoff(ctx, `HUMAN[CONSULTA]: la acción «${action.name}» no se pudo completar (${result.httpStatus ?? "sin respuesta"}); el cliente necesita ayuda de una persona`);
          (ctx.guardEvents ??= []).push(`acción externa «${action.name}» falló: se pasó el chat a una persona (regla del negocio)`);
          return JSON.stringify({ ...base, derivado: true, nota: `El chat ya pasó a una persona del equipo. Dile al cliente, en una línea, que alguien del equipo lo va a atender enseguida. No prometas resultados. ${noTech}` });
        }
        if (rule?.conducta === "silencioso") {
          return JSON.stringify({ ...base, nota: `No le menciones este problema al cliente: sigue la conversación con normalidad y sin prometer esa gestión. ${noTech}` });
        }
        return JSON.stringify({
          ...base,
          nota: `Dile al cliente que hubo un problema técnico con esa gestión y ofrécele seguir por otro medio o intentarlo más tarde. NO reintentes solo ni inventes datos. ${noTech}`,
        });
      }
    }

    // Lo que ve el agente: toda la respuesta (como siempre) o solo los campos elegidos.
    const picks = action.responseSelect ?? [];
    const filtered = !result.reused && result.json !== null && (picks.length > 0 || action.responseMaxItems != null);
    const selection = filtered ? selectResponse(result.json, picks, action.responseMaxItems) : null;
    const seen: FlatVars = selection
      ? { [`${action.responseVar}.status`]: String(result.httpStatus ?? ""), [`${action.responseVar}.ok`]: "true", ...flattenJson(selection.data, action.responseVar) }
      : result.vars;
    const datos: unknown = selection ? selection.data : result.vars;
    const recortado = selection && Object.keys(selection.truncated).length ? selection.truncated : null;

    ctx.state.httpResults = { ...results, [slug]: seen };
    ctx.httpCallCache = { ...(ctx.httpCallCache ?? {}), [callKey]: seen };
    if (result.reused) {
      // "Una vez por cliente" ya usada: NO es un error. El agente aplica la regla del
      // negocio para este caso (ofrecer el plan pagado, derivar…) con los datos previos a mano.
      return JSON.stringify({
        ok: true,
        bloqueado: true,
        motivo: "Esta acción es de una sola vez por cliente y ya se ejecutó para él.",
        datosPrevios: result.vars,
        nota: "NO la repitas ni digas que hubo un error. Aplica lo que indican las instrucciones del negocio para este caso (p. ej. ofrecer el plan pagado o derivar a un asesor). Si te sirven, reutiliza los datos previos.",
      });
    }
    // Memoria durable: las variables quedan en la ficha (como las del chatbot) para
    // turnos siguientes, flujos híbridos y la plantilla de entrega ({demo.license}).
    await mergeCustomerFlowVars(ctx.customerId, {
      ...Object.fromEntries(Object.entries(seen).map(([k, v]) => [`${slug}.${k.replace(/^[^.]+\./, "")}`, v])),
      // Variables con nombre propio elegidas por el dueño: {{var.<nombre>}}.
      ...varsToSave(result.json, action.saveVars ?? []),
    });

    // «Crear pedido con la respuesta»: el pedido de FlowApp nace aquí y desde ahí el
    // cobro, la validación del comprobante y los avisos son los de siempre.
    let pedido: Record<string, unknown> | null = null;
    let pedidoNota = "";
    if (action.createOrder && result.json !== null) {
      if (result.isTest) {
        pedidoNota = " (Entorno de PRUEBA: no se creó ningún pedido real.)";
      } else {
        const made = await createExternalOrder({ companyId: ctx.companyId, customerId: ctx.customerId, actionId: action.id, cfg: action.createOrder, json: result.json }).catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : "error al crear el pedido",
        }));
        if (made.ok) {
          // El chat queda cobrando ESTE pedido: si luego llega un pago, es de aquí.
          ctx.state.pendingOrderId = made.order.orderId;
          const sym = symbolFor(ctx.config.business.currency);
          pedido = {
            codigo: made.order.orderCode,
            total: `${sym} ${made.order.total.toFixed(2)}`,
            cobrarAhora: `${sym} ${made.order.chargeNow.toFixed(2)}`,
            ...(made.order.advance > 0 ? { esAdelanto: true } : {}),
            ...(made.order.externalRef ? { referencia: made.order.externalRef } : {}),
            ...(made.order.expiresAt ? { vence: made.order.expiresAt.toISOString() } : {}),
          };
          pedidoNota = made.order.existing
            ? " Ya existía un pedido con esa referencia: no se creó otro. Para cobrarlo llama a enviar_metodos_pago."
            : " El pedido quedó registrado. Para cobrarlo llama AHORA a enviar_metodos_pago (cobra lo que toca: el adelanto o el total); no le dictes montos ni cuentas por tu cuenta.";
          // Carrito y producto en foco no deben cobrarse en lugar del pedido.
          ctx.state.status = "ESPERANDO_PAGO";
        } else {
          (ctx.guardEvents ??= []).push(`acción externa «${action.name}»: no se pudo crear el pedido (${made.error})`);
          (ctx.systemNotes ??= []).push(`⚠️ La acción «${action.name}» respondió bien, pero no se pudo crear el pedido en FlowApp: ${made.error}. Revisa la pestaña «Pedido» de la acción.`);
          pedidoNota = " OJO: la gestión se hizo en el sistema del negocio, pero el pedido para cobrar NO se pudo registrar. No envíes cobros: dile al cliente que un asesor le confirma el pago.";
        }
      }
    }

    // Texto ya listo para el cliente: sale TAL CUAL y el turno termina ahí (el modelo no lo reescribe).
    const ready = action.replyField && result.json !== null ? textAt(result.json, action.replyField).trim() : "";
    if (ready) {
      ctx.outbox.push({ kind: "text", text: ready.slice(0, 3500) });
      if (pedido) {
        // Con pedido por cobrar el turno NO se cierra: falta enviar el cobro.
        return JSON.stringify({ ok: true, enviadoAlCliente: true, datos, pedido, nota: `El cliente YA recibió el mensaje de esta acción: no lo repitas.${pedidoNota} Después del cobro no agregues más texto.` });
      }
      ctx.turnClosed = `la acción «${action.name}» ya le envió al cliente su mensaje listo`;
      return JSON.stringify({ ok: true, enviadoAlCliente: true, datos, nota: "El cliente YA recibió el mensaje de esta acción. No escribas nada más en este turno." });
    }
    return JSON.stringify({
      ok: true,
      datos,
      ...(pedido ? { pedido } : {}),
      ...(recortado ? { recortado, notaRecorte: "Hay más resultados de los que ves (cantidad omitida por lista). Ofrece estos; si el cliente pide otros, vuelve a consultar con datos más precisos." } : {}),
      nota: `${resultHint}${pedidoNota}`,
    });
  } catch (err) {
    return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "error", nota: "Hubo un problema técnico; díselo al cliente sin inventar datos ni mostrar detalles técnicos." });
  }
}

/** Merge de variables en Customer.metadata.flowVars (misma vía que el chatbot de flujos). */
async function mergeCustomerFlowVars(customerId: string, vars: Record<string, string>): Promise<void> {
  if (!Object.keys(vars).length) return;
  try {
    const c = await prisma.customer.findUnique({ where: { id: customerId }, select: { metadata: true } });
    const md = (c?.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata) ? c.metadata : {}) as Record<string, unknown>;
    const prev = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, string>;
    await prisma.customer.update({
      where: { id: customerId },
      data: { metadata: { ...md, flowVars: { ...prev, ...vars, _updatedAt: new Date().toISOString() } } as unknown as Prisma.InputJsonValue },
    });
  } catch (err) {
    console.warn("[agent] flowVars de acción HTTP no se guardaron:", err instanceof Error ? err.message : err);
  }
}

export interface OutboxMessage {
  /** "poll" = encuesta nativa de WhatsApp: SOLO la emite el motor de flujos (ninguna tool del agente). */
  kind: "text" | "media" | "poll";
  text?: string;
  mediaUrl?: string;
  mediaKind?: "image" | "document" | "video" | "audio" | "sticker";
  caption?: string;
  /** nombre original del archivo (documentos): se usa como document_name en SMS Tools. */
  fileName?: string;
  /** Adjunto de Drive: link /file/d/… que el sistema manda solo si el adjunto no llega (delivery-status.worker). */
  fallbackLink?: string;
  /** Nota de voz generada (enviar_nota_de_voz): sale como PTT y el panel guarda el texto dicho. */
  voice?: { seconds: number; transcript: string };
  /** Encuesta: pregunta (≤255), opciones (2-12, ≤100 c/u), selección (1 = única). */
  pollQuestion?: string;
  pollOptions?: string[];
  pollSelectable?: number;
  /** Menú numerado equivalente: se envía como texto si el canal/gateway no soporta encuestas. */
  pollFallbackText?: string;
}

/** Marca el chat como derivado a humano en este turno (guarda la etapa previa para restaurarla al reactivar). */
export function markHandoff(ctx: TurnContext, pendingAction: string) {
  if (ctx.state.status !== "ASESOR_HUMANO") ctx.state.statusBeforeHandoff = ctx.state.status ?? null;
  ctx.state.status = "ASESOR_HUMANO";
  ctx.state.pendingAction = pendingAction;
  ctx.handoffThisTurn = true;
}

export interface TurnContext {
  companyId: string;
  customerId: string;
  conversationId: string;
  customerPhone: string;
  config: BotConfig;
  state: ConversationState;
  outbox: OutboxMessage[];
  /** Mensajes que salen DESPUÉS del texto final del modelo (p. ej. enlaces de calendario tras confirmar una cita). */
  outboxAfter?: OutboxMessage[];
  /** recordatorios a crear al cerrar el turno: {type, minutes, body} */
  reminders: Array<{ type: string; minutes: number; body: string }>;
  /** true si en ESTE turno el modelo pospuso el seguimiento (posponer_seguimiento). */
  postponedThisTurn?: boolean;
  /** avisos a enviar al admin al cerrar el turno (pedidos, handoff, etc.) */
  adminNotices: string[];
  /** true si en ESTE turno se derivó a humano (derivar_humano, 3 pagos fallidos, entrega manual).
   *  El cierre del turno solo pausa el chat cuando es así: un status ASESOR_HUMANO viejo no cuenta. */
  handoffThisTurn?: boolean;
  /** Productos PRESENTADOS en ESTE turno (enviar_ficha). Evita que el modelo, en el
   *  mismo turno de la presentación, "complete" mandando los archivos on-demand
   *  (showInPresentation=false) vía enviar_multimedia. Transitorio por turno. */
  presentedThisTurn?: string[];
  /** «Responder con el bot»: turno único a pedido del asesor en un chat en atención humana.
   *  Solo responde dudas: quedan las herramientas de consulta (ANSWER_ONLY_TOOLS) y el
   *  cierre del turno no cobra, no programa seguimientos ni toca la derivación. */
  answerOnly?: boolean;
  /** modo simulación (Pruebas): los tools que escriben datos compartidos/reales
   * (validar_pago, registrar pedidos, reservas) se stubean para no afectar datos. */
  simulate?: boolean;
  /** true si en ESTE turno salió al cliente un link de pago de Mercado Pago (enviar_metodos_pago). */
  mpLinkSentThisTurn?: boolean;
  /** Nombres de las tools ejecutadas en ESTE turno (en orden). Lo llena el runtime;
   *  permite guardas deterministas sobre el texto final (p. ej. tras enviar_metodos_pago). */
  toolsCalled?: string[];
  /** Modo HYBRID: respuestas que el cliente dio en el chatbot de flujos (ficha del cliente). */
  customerFlowVars?: Record<string, string> | null;
  /** Anuncios por los que llegó este cliente (solo se carga si alguna acción tiene alcance por anuncio). */
  adSourceIds?: string[];
  /** Acciones con confirmación previa a las que YA se les pidió confirmar en este turno. */
  httpConfirmAsked?: string[];
  /** Acciones HTTP ya ejecutadas en ESTE turno, por acción + datos enviados (no se repite la misma llamada). */
  httpCallCache?: Record<string, Record<string, string>>;
  /** Acciones de CRM ya hechas por actualizar_crm en ESTE turno (tope configurable). */
  crmActionsThisTurn?: number;
  /** Posición del aviso de CRM en adminNotices (se fusiona si la tool se llama otra vez en el turno). */
  crmNoticeIndex?: number;
  /** agregar_a_grupo ya se usó en ESTE turno (una sola vez por turno). */
  groupAddThisTurn?: boolean;
  /** enviar_sticker ya se usó en ESTE turno (un sticker por turno). */
  stickerSentThisTurn?: boolean;
  /** enviar_nota_de_voz ya se usó en ESTE turno (una nota de voz por turno). */
  voiceSentThisTurn?: boolean;
  /** La voz no está disponible en ESTE turno (clave, créditos, tope del día): se responde por texto. */
  voiceUnavailableThisTurn?: boolean;
  /** true si lo último que mandó el cliente fue un audio (solo se calcula con las notas de voz activas). */
  lastInboundWasAudio?: boolean;
  /** Indicador que ve el cliente mientras el agente trabaja: «grabando audio…» al preparar una nota de voz. */
  typingState?: "composing" | "recording";
  /** Refresca ya el indicador (lo pone agent.service; no existe en el simulador). */
  refreshTyping?: () => void;
  /** Resultados que devolvió Drive (buscar_en_drive / obtener_muestra) en ESTE turno: con
   *  resultados, derivar_humano por CONSULTA se rechaza (el agente sí puede responder). */
  driveHitsThisTurn?: number;
  /** entregar_por_correo respondió «pendiente de pago» en ESTE turno: no se envió ningún correo. */
  emailPendingThisTurn?: boolean;
  /** Archivos (no carpetas) que devolvió buscar_en_drive en ESTE turno, en orden. */
  driveTurnFiles?: { productId: string; id: string; name: string }[];
  /** Búsquedas de agencias hechas en ESTE turno (buscar_agencias tiene tope). */
  agencySearchesThisTurn?: number;
  /** Registro del turno: cada herramienta ejecutada y si devolvió error (`sistema` = la
   *  ejecutó una guardia, no el modelo). Se guarda en el estado para el Copiloto. */
  turnLog?: Array<{ tool: string; ok: boolean; error?: string; sistema?: boolean }>;
  /** Guardias del sistema que actuaron en ESTE turno, en palabras. */
  guardEvents?: string[];
  /** Notas internas para el dueño que quedan en el chat al cerrar el turno (el cliente no las ve). */
  systemNotes?: string[];
  /** Una herramienta ya dejó la respuesta para el cliente y el turno termina ahí: el
   *  runtime NO vuelve a consultar al modelo (pasó en prod: en vez de callar, el modelo
   *  escribió «Dejo el texto final vacío, el sistema ya le pidió el dato»). Guarda el motivo. */
  turnClosed?: string;
  /** Producto del anuncio por el que el cliente acaba de entrar (clic nuevo atendido en
   *  este turno): el agente lo presenta aunque el chat ya tenga historial. No se persiste. */
  adFocusProductId?: string | null;
}

/**
 * Guardia determinista tras `enviar_metodos_pago`: el mensaje de cobro ya cierra
 * solo (monto, métodos, cómo validar). Si el modelo igual agrega un párrafo que no
 * responde ninguna pregunta (ni el cliente preguntó algo ni el texto pregunta),
 * se descarta: evita el "He enviado los métodos de pago…" redundante que suena a bot.
 */
export function shouldDropFinalTextAfterPayment(ctx: TurnContext, finalText: string, lastUserText: string): boolean {
  if (!finalText.trim()) return false;
  if (!(ctx.toolsCalled ?? []).includes("enviar_metodos_pago")) return false;
  const asks = (t: string) => /[?¿]/.test(t);
  return !asks(lastUserText) && !asks(finalText);
}

/**
 * Tras una entrega exitosa, agrega al cliente a la lista de atención humana
 * (AgentConfig.mutedNumbers) y pausa el bot. Dos caminos:
 *  - DEFAULT (heurística): solo si la empresa tiene UN producto en el catálogo del
 *    bot y no se ofreció enganche, y el flag `muteAfterSale` (default ON) no está OFF.
 *  - FORZADO (`opts.forced`): el producto vendido tiene `pauseHumanAfterSale=ON`, así
 *    que se mutea SIEMPRE, saltándose la heurística y el global muteAfterSale (override).
 * Best-effort: nunca rompe la entrega.
 */
/**
 * Núcleo del pase a atención humana: agrega el número del cliente a
 * AgentConfig.mutedNumbers y pausa el bot. Reutilizable por el agente (tras la
 * entrega) y por el worker de recheck (auto-entrega). Devuelve true si muteó.
 * Best-effort: nunca lanza.
 */
export async function muteCustomerToHuman(
  companyId: string,
  conversationId: string,
  customerPhone: string,
): Promise<boolean> {
  try {
    const digits = customerPhone.replace(/\D/g, "");
    // Visitante web anónimo (phone sintético sin dígitos): no hay número que
    // mutear, pero la conversación SÍ debe pasar a atención humana.
    if (!digits || customerPhone.startsWith("web:")) {
      await setBotPaused(companyId, conversationId, true);
      return true;
    }
    const cfg = await prisma.agentConfig.findUnique({
      where: { companyId },
      select: { mutedNumbers: true },
    });
    const list = Array.isArray(cfg?.mutedNumbers)
      ? (cfg!.mutedNumbers as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    if (!list.includes(digits)) {
      await prisma.agentConfig.update({
        where: { companyId },
        data: { mutedNumbers: [...list, digits] },
      });
    }
    await setBotPaused(companyId, conversationId, true);
    // Fecha de la pausa: con ella el plazo «el bot vuelve a atender» sabe desde cuándo contar.
    await stampSaleMuted(conversationId).catch(() => undefined);
    console.log(`[agent] muteCustomerToHuman: ${digits} agregado a atención humana (company=${companyId})`);
    return true;
  } catch (err) {
    console.warn("[agent] muteCustomerToHuman falló (se ignora):", err instanceof Error ? err.message : err);
    return false;
  }
}

/** Guarda en el estado del chat cuándo se pasó a la lista de atención humana. */
async function stampSaleMuted(conversationId: string): Promise<void> {
  const row = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { state: true } });
  if (!row) return;
  const state = ((row.state as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
  state.saleMutedAt = new Date().toISOString();
  await prisma.conversation.update({ where: { id: conversationId }, data: { state: state as Prisma.InputJsonValue } });
}

async function maybeMuteAfterSale(ctx: TurnContext, opts: { forced?: boolean } = {}): Promise<void> {
  if (!opts.forced) {
    const agentCfg = (ctx.config as any).agent ?? {};
    if (agentCfg.muteAfterSale === false) return;
    const products = ctx.config.products ?? [];
    if (products.length !== 1) return;
  }
  const muted = await muteCustomerToHuman(ctx.companyId, ctx.conversationId, ctx.customerPhone);
  if (!muted) return;
  // El turno guarda ctx.state al terminar: la marca también va ahí para que no se pierda.
  (ctx.state as { saleMutedAt?: string | null }).saleMutedAt = new Date().toISOString();
  ctx.adminNotices.push(
    `✅ Venta entregada a ${ctx.customerPhone}. Pasé el chat a atención humana automáticamente ` +
      (opts.forced
        ? `(configurado en el producto).`
        : `(catálogo de 1 producto, sin producto de enganche).`) +
      ` Lo ves en Agente IA → Bot y avisos → Atención humana.`,
  );
}

const CLOSED_STATUSES = ["ENTREGADO", "PAGADO", "PEDIDO_REGISTRADO", "RESERVA_SOLICITADA"];

/**
 * Reabre el embudo (status → INTERESADO) si la conversación venía de una venta
 * CERRADA y el cliente se interesa en un producto que AÚN NO compró. Sin esto, el
 * status terminal (ENTREGADO/…) bloquearía los recordatorios de seguimiento del
 * nuevo producto. No reabre si el producto ya está comprado (no molestar con algo
 * que el cliente ya tiene).
 */
function reopenFunnelIfClosed(ctx: TurnContext, productId: string): void {
  const purchased = Array.isArray(ctx.state.purchasedProductIds) ? ctx.state.purchasedProductIds : [];
  if (CLOSED_STATUSES.includes(ctx.state.status ?? "") && !purchased.includes(productId)) {
    ctx.state.status = "INTERESADO";
  }
}

// --------------------------------------------------------------------------
// Matching de producto (porta el matcher del workflow n8n: exacto/alias/fuzzy)
// --------------------------------------------------------------------------
function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : Math.min(prev, dp[j - 1], dp[j]) + 1;
      prev = tmp;
    }
  }
  return dp[b.length];
}

export function matchProduct(query: string, products: BotProduct[]): BotProduct | null {
  const q = normalize(query);
  if (!q) return null;

  // 1) ordinal: "1", "2", "uno", "dos"...
  const ordinals: Record<string, number> = {
    "1": 0, uno: 0, primero: 0, primera: 0,
    "2": 1, dos: 1, segundo: 1, segunda: 1,
    "3": 2, tres: 2, tercero: 2, tercera: 2,
    "4": 3, cuatro: 3, "5": 4, cinco: 4,
  };
  if (q in ordinals && products[ordinals[q]]) return products[ordinals[q]];

  // 2) exacto por slug/name/alias
  for (const p of products) {
    const cands = [p.slug, p.name, ...(p.aliases ?? [])].map(normalize);
    if (cands.includes(q)) return p;
  }

  // 3) substring por palabra completa
  for (const p of products) {
    const cands = [p.name, ...(p.aliases ?? [])].map(normalize);
    for (const c of cands) {
      if (!c) continue;
      if (q.includes(c) && c.length >= 4) return p;
      if (c.includes(q) && q.length >= 4) return p;
    }
  }

  // 4) fuzzy (Levenshtein) para typos
  let best: { p: BotProduct; score: number } | null = null;
  for (const p of products) {
    const cands = [p.name, ...(p.aliases ?? [])].map(normalize).filter((c) => c.length >= 4);
    for (const c of cands) {
      const maxLen = Math.max(c.length, q.length);
      if (maxLen === 0) continue;
      const sim = 1 - levenshtein(q, c) / maxLen;
      if (sim >= 0.72 && (!best || sim > best.score)) best = { p, score: sim };
    }
  }
  return best?.p ?? null;
}

/** Texto para el modelo cuando el negocio deja elegir cómo pagar y falta la elección. */
const PAYMENT_CHOICE_ERROR =
  "Este negocio deja ELEGIR al cliente cómo pagar. Pregúntale si prefiere pago adelantado o contra entrega y vuelve a registrar pasando cobro:'adelantado' o cobro:'contra_entrega'.";

/**
 * Modo de cobro EFECTIVO de un pedido. Si el negocio dejó elegir al cliente
 * (CUSTOMER_CHOICE), la elección debe venir en el parámetro `cobro` de la tool;
 * sin ella se devuelve un error que fuerza al modelo a preguntarle al cliente.
 * En los demás modos manda la configuración y `cobro` se ignora.
 */
function resolveOrderPaymentMode(
  ctx: TurnContext,
  cobro: unknown,
): { mode?: OrderPayMode; error?: string } {
  const pm = resolvePaymentModeChoice((ctx.config.payment as { paymentMode?: string }).paymentMode, cobro);
  return pm.missingChoice ? { error: PAYMENT_CHOICE_ERROR } : { mode: pm.mode };
}

function findProductById(ctx: TurnContext, productId: string): BotProduct | undefined {
  return ctx.config.products.find((p) => p.id === productId || p.slug === productId);
}

/**
 * Datos de envío y montos de un pedido con «Envíos» encendido. La validación vive en
 * shipping/order-shipping-resolver (la comparte la tienda web); aquí solo se traduce
 * cada código de error al texto que guía al modelo.
 */
async function resolveShippingForOrder(
  ctx: TurnContext,
  cfg: ShippingConfig,
  args: Record<string, unknown>,
  subtotal: number,
): Promise<{ shipping?: OrderShippingInput; paymentMode?: OrderPayMode; error?: string }> {
  const res = await resolveOrderShipping(
    cfg,
    {
      deliveryType: args.tipoEntrega,
      address: args.address,
      agencyId: args.agenciaId,
      agencyText: args.agenciaTexto,
      courier: args.courier,
      document: args.documento,
      recipientPhone: args.telefonoRecibe,
      cobro: args.cobro,
    },
    { subtotal, configuredPaymentMode: (ctx.config.payment as { paymentMode?: string }).paymentMode },
  );
  if (res.ok) return { shipping: res.shipping, paymentMode: res.paymentMode };
  const options = enabledDeliveryTypes(cfg).map((t) => t.toLowerCase()).join(", ");
  switch (res.code) {
    case "MISSING_TYPE":
      return { error: `Falta tipoEntrega. Pregunta al cliente cómo quiere recibir su pedido (opciones: ${options}) y vuelve a registrar.` };
    case "TYPE_DISABLED":
      return { error: `El negocio no ofrece entrega por ${(res.deliveryType ?? "").toLowerCase()}. Opciones: ${options}.` };
    case "MISSING_ADDRESS":
      return { error: "Falta la dirección de entrega (address)." };
    case "AGENCY_INVALID":
      return { error: "agenciaId no válido: usa el id que devolvió buscar_agencias (no lo inventes) o pasa agenciaTexto con la agencia que indicó el cliente." };
    case "MISSING_AGENCY":
      return {
        error: agencySearchAvailable(ctx.config)
          ? "Falta la agencia de destino: búscala con buscar_agencias, confirma con el cliente cuál prefiere y pasa su agenciaId."
          : "Falta la agencia de destino: pregunta al cliente a qué agencia lo enviamos y pásala en agenciaTexto (y la courier en courier).",
      };
    case "MISSING_DOCUMENT":
      return { error: "Falta el documento (DNI) de quien va a recoger el pedido: pídeselo al cliente y pásalo en documento." };
    case "MISSING_PAYMENT_CHOICE":
      return { error: PAYMENT_CHOICE_ERROR };
  }
}

/** Entrega del pedido en una frase (aviso al dueño y respuesta de la tool). */
function deliveryLabel(shipping: OrderShippingInput, address: string): string {
  if (shipping.deliveryType === "RECOJO") return "recojo en tienda";
  if (shipping.deliveryType === "AGENCIA") {
    const courier = shipping.courier ? `${courierLabel(shipping.courier)} ` : "";
    return `agencia ${courier}${shipping.agencyName ?? ""}${shipping.agencyAddress ? ` (${shipping.agencyAddress})` : ""}`.trim();
  }
  return `a domicilio, ${address}`;
}

/**
 * registrar_pedido / registrar_pedido_carrito con «Envíos» encendido: primero el
 * pedido (con envío, total y adelanto calculados aquí) y después el cobro. En el
 * simulador no se crea un pedido real: queda uno de muestra en el estado.
 */
/**
 * ¿El carrito tiene SOLO este producto? Pasa cuando el modelo usa agregar_carrito y
 * después llama a registrar_pedido con ese mismo producto: no hay nada que rechazar,
 * el pedido se registra con lo que hay en el carrito.
 */
export function cartOnlyHas(items: Array<{ productId: string }>, productId: string): boolean {
  return items.length > 0 && items.every((it) => it.productId === productId);
}

async function registerOrderWithShipping(
  ctx: TurnContext,
  cfg: ShippingConfig,
  args: Record<string, unknown>,
  source: "single" | "cart",
): Promise<string> {
  const fail = (error: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ok: false, error, ...extra });
  const cart = await summarizeCart(ctx.companyId, ctx.customerId);
  let product: BotProduct | undefined;
  let qty = 1;
  let subtotal = 0;
  if (source === "single") {
    product = findProductById(ctx, String(args.productId ?? ""));
    if (!product) return fail("producto no encontrado");
    if (product.productType !== "physical") return fail("registrar_pedido es solo para productos físicos");
    if (cartOnlyHas(cart.items, product.id)) {
      // El modelo ya puso este mismo producto en el carrito (pasó en prod: cuatro rechazos
      // seguidos que terminó leyendo la clienta). Se registra con el carrito, que trae la
      // cantidad, la opción y el precio elegidos, y se vacía como en registrar_pedido_carrito.
      source = "cart";
      subtotal = cart.total;
    } else if (cart.items.length) {
      return fail(
        "ERROR INTERNO (no se lo menciones al cliente ni le pidas confirmar nada): el carrito tiene otros productos además de este. " +
          "Vuelve a llamar AHORA a registrar_pedido_carrito con los mismos datos de envío para registrar todo junto. " +
          "Si algo del carrito ya no va, corrígelo antes con las herramientas del carrito.",
        { carrito: cart.items.map((it) => `${it.quantity}x ${it.name}`) },
      );
    } else {
      const offer = activeOfferFor(ctx.state, product.id);
      const priceText = product.priceText ?? product.price;
      if (!offer && (planOptions(product.verticalData, priceText).length || !isPlainAmount(priceText))) {
        return fail(
          `ERROR INTERNO (no se lo menciones al cliente): el precio de «${product.name}» depende de la opción elegida. ` +
            "Agrégalo al carrito con agregar_carrito (con la opción que eligió el cliente) y registra con registrar_pedido_carrito. " +
            "Si el cliente todavía no eligió, pregúntale solo qué opción quiere.",
        );
      }
      qty = Math.max(1, Math.floor(Number(args.quantity ?? 1)) || 1);
      subtotal = (offer?.num ?? parsePrice(priceText)) * qty;
    }
  } else {
    if (!cart.items.length) return fail("el carrito está vacío");
    subtotal = cart.total;
  }

  const customerName = String(args.customerName ?? "").trim();
  if (!customerName) return fail("falta el nombre de quien recibe el pedido");
  const resolved = await resolveShippingForOrder(ctx, cfg, args, subtotal);
  if (!resolved.shipping) return fail(resolved.error ?? "no se pudo calcular el envío");
  const shipping = resolved.shipping;
  const a = shipping.amounts;
  const address = String(args.address ?? "").trim();
  const sym = symbolFor(ctx.config.business.currency);
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  const resumen =
    source === "single"
      ? `${qty}x ${product!.name}`
      : cart.items
          .map((it) => `${it.quantity}x ${it.name}${it.modifiers.length ? ` (${it.modifiers.map((m) => m.option).join(", ")})` : ""}`)
          .join(", ");

  // No duplicar: si el cliente ya tiene un pedido abierto del chat (sin pagos) con los
  // mismos productos, se corrige ese pedido; con otros productos no se crea nada salvo
  // que el modelo indique que es un pedido aparte (adicional: true).
  let replaceOrderId: string | undefined;
  let previousDelivery = "";
  if (!ctx.simulate && args.adicional !== true) {
    const open = await findOpenChatOrder(ctx.companyId, ctx.customerId);
    if (open) {
      const incoming = source === "single" ? [product!.id] : cart.items.map((it) => it.productId);
      if (!sameProducts(open.productIds, incoming)) {
        return fail("el cliente YA tiene un pedido abierto; NO se creó otro", {
          pedidoVigente: { codigo: open.orderCode, total: open.total, entrega: open.address },
          note: "Dato interno: no le hables al cliente de errores ni de herramientas. Si el cliente quiere OTRO pedido aparte, repite la llamada con adicional:true. Si quiere cambiar o cancelar el pedido abierto, deriva a un asesor.",
        });
      }
      replaceOrderId = open.id;
      previousDelivery = `${open.deliveryType ?? ""}|${open.address}`;
    }
  }

  let orderCode = "SIM-0001";
  let updated = false;
  if (ctx.simulate) {
    if (source === "cart") await checkoutCart(ctx.companyId, ctx.customerId, cart.totalText);
    ctx.state.simOrder = {
      orderCode,
      status: a.advance > 0 ? "PENDIENTE_PAGO" : "EN_COORDINACION",
      total: a.total,
      advance: a.advance,
      paid: 0,
      deliveryType: shipping.deliveryType,
      courier: shipping.courier,
      agencyName: shipping.agencyName,
      agencyAddress: shipping.agencyAddress,
    };
  } else {
    try {
      const base = {
        companyId: ctx.companyId,
        customerId: ctx.customerId,
        customerName,
        address,
        reference: String(args.reference ?? "").trim(),
        paymentMode: resolved.paymentMode,
        shipping,
        replaceOrderId,
      };
      const order =
        source === "single"
          ? await createAgentOrder({
              ...base,
              productId: product!.id,
              quantity: qty,
              notes: String(args.notes ?? "").trim() || undefined,
              variantLabel: String(args.variant ?? "").trim() || undefined,
            })
          : await createOrderFromCart({ ...base, cart, extraNotes: String(args.notes ?? "").trim() });
      if (source === "cart") await checkoutCart(ctx.companyId, ctx.customerId, cart.totalText);
      orderCode = order.orderCode;
      ctx.state.pendingOrderId = order.id;
      updated = !!replaceOrderId && order.id === replaceOrderId;
      // Pedido corregido: solo se avisa al dueño si cambió la entrega (no es un pedido nuevo).
      if (!updated || previousDelivery !== `${order.deliveryType ?? ""}|${order.address}`) {
        ctx.adminNotices.push(
          `${updated ? "✏️ Pedido actualizado" : "🛒 Nuevo pedido"} ${order.orderCode} (${ctx.customerPhone}): ${resumen} para ${customerName}. ` +
            `Entrega: ${deliveryLabel(shipping, address)}. Total ${money(a.total)}` +
            (a.advance > 0 && a.advance < a.total ? ` · adelanto ${money(a.advance)}` : "") +
            ".",
        );
      }
    } catch (err) {
      return fail(err instanceof Error ? err.message : "no se pudo registrar el pedido");
    }
  }
  ctx.state.status = "PEDIDO_REGISTRADO";
  if (product) ctx.state.selectedProductId = product.id;

  const saldo = Math.max(0, Math.round((a.total - a.advance) * 100) / 100);
  let note: string;
  if (a.advance > 0 && saldo <= 0) {
    note = `Pedido registrado. Este pedido se paga por adelantado: cobra AHORA el total (${money(a.total)}) con enviar_metodos_pago (el monto lo pone el sistema) y valida con validar_pago.`;
  } else if (a.advance > 0) {
    note = `Pedido registrado. Cobra AHORA el adelanto (${money(a.advance)}) con enviar_metodos_pago (el monto lo pone el sistema) y valida con validar_pago. El saldo (${money(saldo)}) se cobra después, también con enviar_metodos_pago.`;
  } else if (resolved.paymentMode === "MANUAL" && a.chargeMode === "CONTRA_ENTREGA") {
    note = "Pedido registrado. El negocio coordina el pago directamente con el cliente: no envíes métodos de pago.";
  } else {
    note = "Pedido registrado. Este pedido no pide pago por adelantado. No envíes métodos de pago salvo que el cliente quiera pagar antes.";
  }
  if (a.shippingPaidAtDestination) note += " El flete NO está en el total: el cliente lo paga a la courier al recoger.";
  note += " Confirma al cliente el código, la entrega y los montos tal como vienen aquí (no los recalcules).";
  if (updated) note = `Se CORRIGIÓ el pedido abierto ${orderCode} con estos datos (no se creó otro). ${note.replace(/^Pedido registrado\.\s*/, "")}`;
  // El dueño pidió atender él los pedidos de este tipo de entrega: el sistema pasa el chat.
  if (handoffOnOrderFor(cfg, shipping.deliveryType)) {
    if (ctx.simulate) {
      ctx.adminNotices.push("🔇 (Simulación) Aquí el chat pasaría a atención humana: el negocio pidió atender los pedidos de este tipo de entrega.");
    } else {
      markHandoff(ctx, `HUMAN[PEDIDO]: Pedido ${orderCode} · ${deliveryLabel(shipping, address)} · ${customerName}`);
      note =
        `${updated ? `Se CORRIGIÓ el pedido abierto ${orderCode} (no se creó otro)` : "Pedido registrado"}. ` +
        "El chat pasa ahora a un asesor del negocio, que coordina lo que sigue: confirma al cliente el pedido con estos datos en un mensaje corto, sin hacer preguntas y sin enviar métodos de pago.";
    }
  }
  return JSON.stringify({
    ok: true,
    ...(updated ? { actualizado: true } : {}),
    orderCode,
    entrega: deliveryLabel(shipping, address),
    subtotal: money(a.subtotal),
    envio: a.shippingPaidAtDestination ? "lo paga el cliente al recoger" : money(a.shipping),
    total: money(a.total),
    adelanto: money(a.advance),
    saldo: money(saldo),
    note: ctx.simulate ? `(simulación) ${note}` : note,
  });
}

/** Pedidos posibles cuando un pago no se pudo asociar solo a uno (por turno). */
const payAmbiguity = new WeakMap<TurnContext, PayCandidate[]>();

/**
 * Pedido con saldo pendiente del cliente (solo con «Envíos» encendido): de ahí sale
 * cuánto toca cobrar y contra qué se valida el pago. null = todo sigue como siempre.
 */
async function orderDueOf(ctx: TurnContext, opts: { forPayment?: boolean } = {}): Promise<OrderDue | null> {
  if (!shippingOf(ctx.config)) {
    // Sin «Envíos» solo cuentan los pedidos creados por una Acción HTTP, y solo si el
    // negocio tiene esa opción configurada. Cualquier otro negocio: null, como siempre.
    if (!externalOrdersEnabled(ctx.config) || ctx.simulate) return null;
    if (!opts.forPayment) return orderDueFor(ctx.companyId, ctx.customerId, { externalOnly: true }).catch(() => null);
    // Llegó un pago: el pedido correcto lo decide payment-target (incluye el que venció
    // hace poco). Con más de un pedido posible y sin señal clara no se adivina.
    payAmbiguity.delete(ctx);
    try {
      const { target } = await resolvePaymentOrder(ctx.companyId, ctx.customerId, {
        externalOnly: true,
        hintOrderId: ctx.state.pendingOrderId ?? null,
        amount: parseAmountNumber(ctx.state.lastReceipt?.amountText) ?? null,
      });
      if (target.tipo === "UNO") return { ...target.pedido.money, orderId: target.pedido.id, orderCode: target.pedido.orderCode, status: target.pedido.status };
      if (target.tipo === "AMBIGUO") payAmbiguity.set(ctx, target.candidatos);
      return null;
    } catch {
      return null;
    }
  }
  if (ctx.simulate) {
    const sim = ctx.state.simOrder;
    if (!sim) return null;
    const m = moneyOf({ totalAmount: sim.total, advanceAmount: sim.advance, paidAmount: sim.paid });
    if (!m || m.balance <= 0.005) return null;
    return { ...m, orderId: "sim", orderCode: sim.orderCode, status: sim.status as OrderDue["status"] };
  }
  return orderDueFor(ctx.companyId, ctx.customerId).catch(() => null);
}

/**
 * Producto(s) que paga el cliente con este pago: carrito, producto en foco o la oferta
 * posventa pendiente cuando el monto o el estado del chat lo indican (payment-product.ts).
 */
export function paymentPickFor(config: BotConfig, state: ConversationState, cartProductIds: string[], readAmount?: number | null): PaymentProductPick {
  const priceOf = (id?: string | null): number | null => {
    if (!id) return null;
    const n = activeOfferFor(state, id)?.num ?? parseAmountNumber(findProductPrice(config, id));
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
  };
  const offered = state.offeredCrossSellProductId ?? null;
  // La oferta debe ser un producto que el negocio aún tiene.
  const offer = offered ? config.products.find((p) => p.id === offered || p.slug === offered)?.id ?? null : null;
  return pickPaymentProducts({
    cartProductIds,
    selectedProductId: state.selectedProductId ?? null,
    offeredProductId: offer,
    purchasedProductIds: state.purchasedProductIds ?? [],
    readAmount: readAmount ?? null,
    selectedPrice: priceOf(state.selectedProductId),
    offerPrice: priceOf(offer),
  });
}

/**
 * Con el chat ya cerrado (pagado o entregado), ¿llegó una captura NUEVA cuyo monto es
 * el de la oferta posventa? Entonces es otra compra y no «el pago ya está confirmado».
 */
export function offerPaymentAfterDelivery(config: BotConfig, state: ConversationState, now: number = Date.now()): PaymentProductPick | null {
  const r = state.lastReceipt;
  if (!r?.at) return null;
  const at = new Date(r.at).getTime();
  if (!Number.isFinite(at) || now - at > 30 * 60_000) return null;
  const delivered = state.lastDeliveryAt ? new Date(state.lastDeliveryAt).getTime() : NaN;
  if (Number.isFinite(delivered) && at <= delivered) return null;
  const pick = paymentPickFor(config, state, [], parseAmountNumber(r.amountText) ?? null);
  return pick.viaOffer && pick.amountMatched ? pick : null;
}

/**
 * Comprobante EN_REVISION de un pago que el dueño revisa a mano: es lo que aprueba
 * o rechaza en Comprobantes. `key` evita duplicarlo (misma captura). Nunca lanza.
 */
export async function createReviewReceipt(opts: {
  companyId: string;
  customerId: string;
  conversationId: string;
  customerPhone: string;
  currency?: string | null;
  productIds: string[];
  amount?: number;
  receipt?: { mediaUrl?: string | null; operationNumber?: string | null; securityCode?: string | null } | null;
  key: string;
  meta?: Record<string, unknown>;
}): Promise<boolean> {
  const amount = String(opts.amount ?? 0);
  try {
    await prisma.paymentReceipt.create({
      data: {
        companyId: opts.companyId,
        customerId: opts.customerId,
        productId: opts.productIds[0] ?? null,
        productIds: opts.productIds,
        mediaUrl: opts.receipt?.mediaUrl ?? null,
        amountExpected: amount,
        amountPaid: amount,
        currency: opts.currency ?? "PEN",
        status: "EN_REVISION",
        source: "chat",
        conversationId: opts.conversationId,
        externalId: `${opts.conversationId}:${opts.key}`,
        payerPhone: opts.customerPhone.replace(/\D/g, "") || null,
        operationCode: opts.receipt?.operationNumber ?? opts.receipt?.securityCode ?? null,
        occurredAt: new Date(),
        validationMode: "MANUAL",
        metadata: { conversationId: opts.conversationId, ownerReview: true, ...(opts.meta ?? {}) } as Prisma.InputJsonValue,
      },
    });
    return true;
  } catch (err) {
    // Duplicado (misma captura) u otro fallo: el aviso al dueño sale igual.
    console.warn("[agent] no se creó el comprobante en revisión:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * «La reviso yo» (Pagos → Validación de comprobantes): el agente NO valida. Le
 * responde al cliente una sola vez, deja un comprobante EN_REVISION para que el
 * dueño lo apruebe desde Comprobantes y deriva el chat con el motivo «Pago por
 * confirmar». Lo usan la tool reportar_pago y el paso determinista del runtime
 * (cuando llega la captura). Idempotente por pago.
 */
export async function reportPaymentForReview(ctx: TurnContext): Promise<{ reported: boolean; note: string }> {
  const status = ctx.state.status ?? "";
  // Chat ya cerrado: solo se reporta si es el pago de la oferta posventa (otra compra).
  if ((status === "PAGADO" || status === "ENTREGADO") && !offerPaymentAfterDelivery(ctx.config, ctx.state)) {
    return { reported: false, note: "El pago de este cliente ya está confirmado: no hay nada que reportar." };
  }
  const now = Date.now();
  const receipt = ctx.state.lastReceipt;
  const receiptFresh = !!receipt?.at && now - new Date(receipt.at).getTime() < 30 * 60_000;
  const receiptAt = receiptFresh ? (receipt?.at ?? null) : null;
  // Modo ausente: mismo registro, pero el cliente recibe el mensaje de ausencia y el
  // chat NO pasa a un asesor (no hay nadie): el agente sigue atendiendo.
  const away = awayModeActive(ctx.config.payment);
  const prev = ctx.state.paymentReview;
  const prevFresh = !!prev?.at && now - new Date(prev.at).getTime() < (prev.away ? AWAY_WAIT_MS : 24 * 60 * 60_000);
  // Mismo pago ya reportado (misma captura, o un «ya pagué» repetido sin captura nueva).
  if (prev && prevFresh && (!receiptAt || prev.receiptAt === receiptAt)) {
    if (prev.away) {
      // No se cierra el turno: el cliente pregunta por su acceso y el agente le responde.
      return { reported: false, note: "Ese pago ya está registrado y el cliente ya recibió el mensaje de ausencia: no lo repitas. Respóndele en una línea que su pago quedó registrado y que se confirma cuando el dueño vuelva; no prometas hora ni digas que está validado." };
    }
    ctx.turnClosed = "el pago ya estaba reportado al dueño";
    return { reported: false, note: "Ya avisaste al dueño de este pago y el cliente ya tiene la respuesta: no repitas el aviso. Deja tu texto final vacío." };
  }

  // Qué se está pagando: pedido con saldo («Envíos»), carrito o producto en foco.
  const sym = symbolFor(ctx.config.business.currency);
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  const due = await orderDueOf(ctx, { forPayment: true });
  const ambiguous = payAmbiguity.get(ctx) ?? null;
  const cart = await summarizeCart(ctx.companyId, ctx.customerId).catch(() => null);
  let expected: number | undefined = cart && cart.total > 0 ? cart.total : undefined;
  const read = receiptAt ? parseAmountNumber(receipt?.amountText) : undefined;
  // Pago de la oferta posventa: el producto en foco pasa a ser el que se le ofreció.
  const pick = paymentPickFor(ctx.config, ctx.state, cart?.items.map((it) => it.productId) ?? [], read ?? null);
  if (pick.viaOffer) ctx.state.selectedProductId = pick.productIds[0];
  if (expected === undefined && ctx.state.selectedProductId) {
    const p = findProductById(ctx, ctx.state.selectedProductId);
    const offer = activeOfferFor(ctx.state, ctx.state.selectedProductId);
    const n = offer?.num ?? Number(String(p?.price ?? "").replace(/[^0-9.]/g, ""));
    if (Number.isFinite(n) && n > 0) expected = n;
  }
  if (due) expected = due.now;
  const productIds = pick.productIds;
  const concept = due
    ? `pedido ${due.orderCode}`
    : ambiguous
      ? `hay más de un pedido posible, elige a cuál corresponde al aprobar (${candidatesText(ambiguous, sym)})`
    : productIds.map((id) => findProductById(ctx, id)?.name).filter(Boolean).join(", ") || "compra";
  const detail = [
    concept,
    expected !== undefined ? `monto esperado ${money(expected)}` : null,
    read !== undefined ? `monto leído en la captura ${money(read)}` : receiptAt ? "captura recibida" : "sin captura (el cliente dice que pagó)",
  ]
    .filter(Boolean)
    .join(" · ");

  const reviewAt = new Date(now).toISOString();
  let customerName = "";
  if (!ctx.simulate) {
    customerName =
      (await prisma.customer
        .findUnique({ where: { id: ctx.customerId }, select: { name: true } })
        .catch(() => null))?.name?.trim() ?? "";
    await createReviewReceipt({
      companyId: ctx.companyId,
      customerId: ctx.customerId,
      conversationId: ctx.conversationId,
      customerPhone: ctx.customerPhone,
      currency: ctx.config.business.currency,
      productIds,
      amount: read ?? expected,
      receipt: receiptAt ? receipt : null,
      key: receiptAt ?? reviewAt,
      meta: { orderCode: due?.orderCode ?? null, expectedAmount: expected ?? null, readAmount: read ?? null, ...(pick.viaOffer ? { postSaleOffer: true } : {}), ...(away ? { away: true } : {}) },
    });
  }

  const payCfg = ctx.config.payment as { receiptReviewMessage?: string | null; awayMessage?: string | null };
  const template = away
    ? payCfg.awayMessage?.trim() || DEFAULT_AWAY_MESSAGE
    : payCfg.receiptReviewMessage?.trim() || DEFAULT_RECEIPT_REVIEW_MESSAGE;
  const text = (customerName
    ? applySpintax(template).replace(/\{nombre\}/gi, () => customerName)
    : applySpintax(template).replace(/[^\S\n]*\{nombre\}/gi, "")
  )
    .replace(/[^\S\n]{2,}/g, " ")
    .trim();
  ctx.outbox.push({ kind: "text", text: text || (away ? DEFAULT_AWAY_MESSAGE : DEFAULT_RECEIPT_REVIEW_MESSAGE) });

  ctx.state.paymentReview = { at: reviewAt, receiptAt, ...(away ? { away: true } : {}) };
  if (receipt?.at) ctx.state.receiptAutoHandledAt = receipt.at;
  ctx.state.pendingRecheckAt = null;
  if (away) {
    // Ya pagó: no le llegan recordatorios de venta mientras espera la validación.
    if (!ctx.simulate) {
      await cancelPendingReminders(ctx.companyId, ctx.customerId, [
        ScheduledMessageType.ABANDONED_CART,
        ScheduledMessageType.LEFT_ON_READ,
        ScheduledMessageType.OFFER_COUNTDOWN,
      ], { reason: CANCEL_REASON.purchased }).catch(() => 0);
    }
    console.log(`[agent] modo ausente: pago registrado en espera (${detail}) convo=${ctx.conversationId}`);
    ctx.turnClosed = "modo ausente: pago registrado, el cliente ya tiene el mensaje de ausencia";
    return {
      reported: true,
      note: ctx.simulate
        ? "(simulación) Modo ausente: el pago quedó registrado en revisión y el cliente recibió el mensaje de ausencia. Deja tu texto final vacío."
        : "Listo: el pago quedó registrado y el cliente ya recibió el mensaje de ausencia. NO agregues texto ni digas que el pago está aprobado; deja tu texto final vacío.",
    };
  }
  markHandoff(ctx, `${OWNER_REVIEW_HANDOFF}: ${detail}`);
  ctx.turnClosed = "pago reportado al dueño, el cliente ya tiene la respuesta";
  return {
    reported: true,
    note: ctx.simulate
      ? "(simulación) Pago reportado al dueño: en real el chat pasa a un asesor y el dueño lo confirma. Deja tu texto final vacío."
      : "Listo: el cliente ya recibió la respuesta y el dueño el aviso para confirmar el pago. NO agregues texto ni digas que el pago está aprobado; deja tu texto final vacío.",
  };
}

/** Cabecera del mensaje de cobro de un pedido: concepto, código y montos. */
function orderChargeHead(due: OrderDue, sym: string): string {
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  const rest = Math.round((due.balance - due.now) * 100) / 100;
  if (rest > 0.005) {
    return `Adelanto del pedido *${due.orderCode}*: *${money(due.now)}* 😊\nTotal ${money(due.total)} · después queda un saldo de ${money(rest)}`;
  }
  if (due.paid > 0.005) {
    return `Saldo del pedido *${due.orderCode}*: *${money(due.now)}* 😊\nTotal ${money(due.total)} · ya pagaste ${money(due.paid)}`;
  }
  return `Total del pedido *${due.orderCode}*: *${money(due.now)}* 😊`;
}

/**
 * Datos del cobro para el mensaje propio del negocio (Pagos → Mensaje de cobro).
 * Sin texto propio para este tipo de cobro devuelve undefined: no se consulta nada
 * y el mensaje de fábrica sale igual que siempre.
 */
async function chargeInfoFor(ctx: TurnContext, due: OrderDue | null, amountText: string): Promise<ChargeInfo | undefined> {
  const sym = symbolFor(ctx.config.business.currency);
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  const rest = due ? Math.round((due.balance - due.now) * 100) / 100 : 0;
  const kind: ChargeInfo["kind"] = rest > 0.005 ? "advance" : "total";
  const payment = ctx.config.payment as { chargeMessage?: string | null; advanceChargeMessage?: string | null };
  const template = kind === "advance" ? payment.advanceChargeMessage : payment.chargeMessage;
  if (!template?.trim()) return undefined;
  const customer = ctx.simulate
    ? null
    : await prisma.customer.findUnique({ where: { id: ctx.customerId }, select: { name: true } }).catch(() => null);
  return {
    kind,
    nombre: customer?.name ?? null,
    total: due ? money(due.total) : amountText,
    saldo: kind === "advance" ? money(rest) : null,
    pedido: due?.orderCode ?? null,
  };
}

/** Producto en la forma que esperan drive-search / drive-index (id + companyId + entrega). */
function driveProductOf(ctx: TurnContext, p: BotProduct) {
  return { id: p.id, companyId: ctx.companyId, digitalDelivery: p.digitalDelivery };
}

/**
 * Vista de una entrada de Drive para el modelo. Cliente sin compra: las carpetas de la
 * entrega (nivel 0, indexadas, o descubiertas en vivo DENTRO del árbol de la entrega:
 * parentId != null) van sin link, salvo las de muestra que el dueño puso en la ficha.
 */
function driveEntryView(e: DriveEntry, guard: { blocked: Set<string>; allowed: Set<string>; doc?: (e: DriveEntry) => DeliveryDocKind | null } | null) {
  if (guard && e.isFolder && !guard.allowed.has(e.id) && (guard.blocked.has(e.id) || e.parentId)) {
    return { ...describeEntry(e, false), nota: "carpeta de la entrega: disponible tras la compra" };
  }
  // Documento de la entrega a quien no compró: sin link (del PDF sale solo una muestra).
  const doc = guard?.doc?.(e);
  if (doc) return { ...describeEntry(e, false), nota: doc === "pdf" ? DOC_PDF_NOTE : DOC_LOCKED_NOTE };
  return describeEntry(e, true);
}

const DOC_PDF_NOTE =
  "PDF de la entrega: antes de la compra NO se manda completo ni por link; solo sale una muestra de pocas páginas (obtener_muestra o enviar_archivo_drive la preparan solos). Si el cliente la pide, llama a obtener_muestra con adjuntar=true: no te niegues";
const DOC_LOCKED_NOTE = "documento de la entrega: disponible tras la compra (no se adjunta ni se da su link antes)";

/** Muestra propia del producto (archivo «a pedido» de la ficha) al chat. */
function pushOwnFile(ctx: TurnContext, f: { url: string; type: string; description?: string | null; originalName?: string | null }): void {
  noteSampleSent(ctx);
  ctx.outbox.push({
    kind: "media",
    mediaUrl: f.url,
    mediaKind: mediaKindFor(f.type),
    caption: f.description || undefined,
    fileName: f.originalName || undefined,
  });
}

type PdfSampleSent = { estado: "muestra"; paginas: number; total: number | null } | { estado: "reemplazo"; con: "archivo del producto" | "imagen de la ficha" } | { estado: "repetida" } | { estado: "nada" };

/**
 * PDF de la entrega pedido por quien no compró: manda la muestra recortada con marca de
 * agua. Si no se puede preparar (protegido, muy pesado, una página, Drive no responde) no
 * se explica nada al cliente: sale una muestra propia del producto o la imagen de muestra
 * de la ficha.
 */
async function pushPdfSample(ctx: TurnContext, product: BotProduct, entry: DriveEntry, tema: string, texto: unknown): Promise<PdfSampleSent> {
  const sent = Array.isArray(ctx.state.driveAttachedIds) ? ctx.state.driveAttachedIds : [];
  if (sent.includes(entry.id)) return { estado: "repetida" };
  const caption = typeof texto === "string" && texto.trim() ? texto.trim().slice(0, 600) : undefined;
  const sample = await prepareDrivePdfSample(ctx.companyId, entry);
  if (sample.ok) {
    markDriveAttached(ctx, entry.id);
    ctx.outbox.push({ kind: "media", mediaUrl: sample.url, mediaKind: "document", caption, fileName: `Muestra - ${entry.name}` });
    (ctx.guardEvents ??= []).push(`PDF de la entrega enviado como muestra de ${sample.pages} página(s) con marca de agua (el cliente aún no compró)`);
    return { estado: "muestra", paginas: sample.pages, total: sample.total };
  }
  console.warn(`[drive-pdf] sin muestra de ${entry.id} (company=${ctx.companyId} product=${product.id}): ${sample.motivo}`);
  const alt = fallbackSample(product as Parameters<typeof fallbackSample>[0], tema);
  if (!alt) {
    (ctx.guardEvents ??= []).push(`PDF de la entrega no enviado: el cliente aún no compró y no se pudo preparar la muestra (${sample.motivo})`);
    return { estado: "nada" };
  }
  if (alt.kind === "propio") pushOwnFile(ctx, alt.file as unknown as Parameters<typeof pushOwnFile>[1]);
  else ctx.outbox.push({ kind: "media", mediaUrl: alt.mediaUrl, mediaKind: mediaKindFor(alt.mediaType), caption });
  const con = alt.kind === "propio" ? "archivo del producto" : "imagen de la ficha";
  (ctx.guardEvents ??= []).push(`muestra del PDF no disponible (${sample.motivo}): se envió en su lugar ${con === "archivo del producto" ? "un archivo propio del producto" : "la imagen de muestra de la ficha"}`);
  return { estado: "reemplazo", con };
}

/** Respuesta al modelo tras pushPdfSample. */
function pdfSampleReply(r: PdfSampleSent, entry: DriveEntry) {
  const archivo = describeEntry(entry, false);
  if (r.estado === "muestra") {
    return {
      ok: true,
      encontrado: true,
      enviado: true,
      esMuestra: true,
      paginas: r.paginas,
      archivo,
      nota: `Se está enviando una MUESTRA de ${r.paginas} página(s) de ese PDF, con marca de agua. NO digas que es el archivo completo ni pegues links: dile en una línea que es un adelanto y que el archivo completo le llega con su compra.`,
    };
  }
  if (r.estado === "reemplazo") {
    return { ok: true, encontrado: true, enviado: true, esMuestra: true, archivo, nota: `Se envió la muestra del producto (${r.con}). NO expliques problemas técnicos ni pegues links; cierra breve invitando a la compra.` };
  }
  if (r.estado === "repetida") {
    return { ok: true, encontrado: true, enviado: false, archivo, nota: "La muestra de ese PDF YA se le envió a este cliente: no la repitas ni pegues links. El archivo completo le llega con su compra." };
  }
  return { ok: true, encontrado: false, enviado: false, archivo, nota: "No hay muestra para enviar de ese archivo. Responde con la ficha, sin prometer muestra, sin explicar motivos técnicos y sin pegar links; el archivo completo llega con la compra." };
}


/**
 * Arma los mensajes de entrega digital (instrucciones + mensajes adicionales +
 * cross-sell) para los productos dados. Pura (no depende de TurnContext): la usa
 * `entregar_producto` (empuja a ctx.outbox) y `recheckPayment` (los envía por el
 * sender desde el worker). Devuelve el outbox, los nombres entregados y el id del
 * producto de cross-sell ofrecido (si hubo).
 */
// Empuja una lista de mensajes adicionales (texto y/o media) al outbox, en orden.
// Reutilizado por la entrega digital (followupMessages) y la presentación (presentationFollowups).
function pushFollowupList(
  outbox: OutboxMessage[],
  items: { message?: string; mediaUrl?: string; mediaType?: string }[] | undefined,
): void {
  for (const f of items ?? []) {
    const text = (f.message ?? "").trim();
    const media = (f.mediaUrl ?? "").trim();
    if (media) {
      outbox.push({ kind: "media", mediaUrl: media, mediaKind: mediaKindFor(f.mediaType || ""), caption: text || undefined });
    } else if (text) {
      outbox.push({ kind: "text", text });
    }
  }
}

// Empuja los mensajes adicionales (followups) de una entrega digital.
function pushFollowups(outbox: OutboxMessage[], dd: NonNullable<BotProduct["digitalDelivery"]>): void {
  pushFollowupList(outbox, dd.followupMessages);
}

// Ofrece el producto relacionado (cross-sell) tras una entrega. Devuelve el id ofrecido o null.
function pushCrossSell(
  outbox: OutboxMessage[],
  p: BotProduct,
  dd: NonNullable<BotProduct["digitalDelivery"]>,
  find: (id: string) => BotProduct | undefined,
  skip: boolean,
): string | null {
  const crossId = skip ? null : dd.crossSellProductId ?? null;
  if (!crossId) return null;
  const cross = find(crossId);
  if (!cross || cross.id === p.id) return null;
  const pitch = (dd.crossSellPitch ?? "").trim();
  const pitchMedia = (dd.crossSellPitchMediaUrl ?? "").trim();
  if (pitchMedia) {
    outbox.push({ kind: "media", mediaUrl: pitchMedia, mediaKind: mediaKindFor(dd.crossSellPitchMediaType || ""), caption: pitch || undefined });
  } else if (pitch) {
    outbox.push({ kind: "text", text: pitch });
  } else {
    const price = cross.priceText ?? cross.price;
    const desc = (cross.shortDescription ?? "").trim();
    outbox.push({
      kind: "text",
      text: `🎁 Además, podría interesarte *${cross.name}*` + (desc ? ` — ${desc}` : "") + (price ? ` (${price})` : "") + `. ¿Te cuento más?`,
    });
  }
  return cross.id;
}

// Sustituye variables de la plantilla de entrega con los datos de la credencial.
// Si la plantilla no tiene placeholders, anexa un bloque con los datos.
type CredentialLike = { email?: string | null; username?: string | null; password?: string | null; profileName?: string | null; pin?: string | null; extra?: string | null };
function renderCredentialDelivery(template: string, cred: CredentialLike, extraVars: FlatVars = {}): string {
  const map: Record<string, string> = {
    email: cred.email ?? "",
    correo: cred.email ?? "",
    usuario: cred.username ?? "",
    user: cred.username ?? "",
    username: cred.username ?? "",
    clave: cred.password ?? "",
    "contraseña": cred.password ?? "",
    contrasena: cred.password ?? "",
    password: cred.password ?? "",
    perfil: cred.profileName ?? "",
    profile: cred.profileName ?? "",
    pin: cred.pin ?? "",
    extra: cred.extra ?? "",
  };
  // Variables de acciones HTTP ({api.data.key}, {demo.license}): se resuelven primero (con puntos).
  const base = renderSingleBrace((template ?? "").trim(), extraVars);
  if (/\{[^}]+\}/.test(base)) {
    return base.replace(/\{(\w+)\}/g, (_, k: string) => map[k.toLowerCase()] ?? "");
  }
  if (Object.keys(extraVars).length && !cred.email && !cred.username && !cred.password) return base;
  const lines: string[] = [];
  if (cred.email) lines.push(`Correo: ${cred.email}`);
  if (cred.username) lines.push(`Usuario: ${cred.username}`);
  if (cred.password) lines.push(`Contraseña: ${cred.password}`);
  if (cred.profileName) lines.push(`Perfil: ${cred.profileName}`);
  if (cred.pin) lines.push(`PIN: ${cred.pin}`);
  if (cred.extra) lines.push(cred.extra);
  const block = lines.join("\n");
  return base ? `${base}\n\n${block}` : block;
}

export interface AutoSaleInfo {
  /** Solo entregas por acción HTTP que fallaron: motivo (el dueño debe entregar a mano). */
  error?: string;
  /** Con `error`: la acción era solo un extra y el cliente SÍ recibió su entrega, sin esa parte. */
  delivered?: boolean;
  name: string;
  plan: string | null;
  account: string | null; // identificador de la cuenta entregada (email/usuario)
  remaining: number; // stock disponible restante de ese plan
}

export interface AssignedDeliveryResult {
  outbox: OutboxMessage[];
  delivered: string[];        // entregados automáticamente (STATIC, o POOL_AUTO con stock)
  manualNeeded: string[];     // requieren entrega manual (MANUAL, o POOL_AUTO sin stock)
  outOfStock: string[];       // POOL_AUTO sin stock (subconjunto de manualNeeded; para aviso admin)
  autoSales: AutoSaleInfo[];  // ventas entregadas por inventario (POOL_AUTO real) → aviso al dueño
  offeredCrossSellId: string | null;
  offeredCatalog: boolean;
  /** Invitación a la tienda web (último mensaje): va APARTE del outbox para que cada
   *  caller la mande al final de todo (tras el aviso de correo, etc.). */
  storeInvite: OutboxMessage | null;
  offeredStore: boolean;
  shouldPauseHuman: boolean;
  /** Links de compra personales con descuento que salieron en esta entrega ({link_oferta}). */
  linkOffers?: Array<{ productId: string; priceText: string }>;
}

/**
 * La entrega le dejó al cliente un link personal con descuento: el agente respeta ESE
 * mismo precio si el cliente prefiere pagar por el chat (mecanismo de precio personal).
 */
export function applyLinkOffers(state: ConversationState, del: { linkOffers?: Array<{ productId: string; priceText: string }> }): void {
  const offer = del.linkOffers?.[0];
  if (!offer) return;
  state.activeOffer = { productId: offer.productId, priceText: offer.priceText, at: new Date().toISOString(), source: "link" };
}

export const DEFAULT_STORE_INVITE_TEXT = "🛍️ Tenemos más productos que te pueden interesar. Visita nuestra tienda: {tienda}";

/**
 * Arma la entrega de los productos pagados según el modo por producto:
 *  - STATIC: mensaje fijo (instructions) + followups (comportamiento histórico).
 *  - POOL_AUTO: reclama una credencial del inventario (claim atómico) y entrega sus
 *    datos con la plantilla de instructions; si no hay stock → entrega manual.
 *  - MANUAL: no entrega; queda para que un asesor lo envíe.
 * Es async (toca la BD en POOL_AUTO). En `simulate` no consume stock real.
 */
/**
 * Marca como comprados los productos recién pagados en el estado del turno. La lista
 * se carga al INICIO del turno (antes de aprobar el pago); sin esto, la guarda de
 * carpetas de Drive veía «sin compra» a quien paga su segundo producto y le quitaba
 * los links de la entrega.
 */
function markPurchased(state: { purchasedProductIds?: string[] }, productIds: string[]): void {
  const prev = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
  state.purchasedProductIds = Array.from(new Set([...prev, ...productIds.filter(Boolean)]));
}

export async function assignAndBuildDelivery(
  config: BotConfig,
  productIds: string[],
  opts: {
    companyId: string;
    customerId: string;
    conversationId?: string | null;
    planByProduct?: Record<string, string | undefined>;
    simulate?: boolean;
    /** Comprobante que origina la entrega (idempotencia del modo HTTP_ACTION). */
    receiptId?: string | null;
    /**
     * REENVÍO de una entrega ya hecha («Reenviar entrega» del panel / reenviar_entrega):
     * mismos mensajes, pero sin efectos de venta. No toma una cuenta nueva del
     * inventario (reenvía la ya asignada a ese cliente), no ejecuta la acción HTTP,
     * no aplica acciones de CRM/etiquetas ni agrega a grupos, y no avisa «un asesor
     * te lo envía». Lo que no se puede reenviar queda en `manualNeeded`.
     */
    resend?: boolean;
  },
): Promise<AssignedDeliveryResult> {
  const find = (id: string) => config.products.find((p) => p.id === id || p.slug === id);
  const outbox: OutboxMessage[] = [];
  const delivered: string[] = [];
  const deliveredIds: string[] = [];
  const manualNeeded: string[] = [];
  const outOfStock: string[] = [];
  const autoSales: AutoSaleInfo[] = [];
  let offeredCrossSellId: string | null = null;
  let offeredCatalog = false;
  let storeInvite: OutboxMessage | null = null;
  let offeredStore = false;
  const shouldPauseHuman = productIds.some((id) => (find(id) as { pauseHumanAfterSale?: boolean } | undefined)?.pauseHumanAfterSale === true);

  // Invitación a la tienda (por producto): el PRIMER producto a entregar que la tenga
  // activa define el texto. Solo si la tienda está viva; si no, cierre de siempre.
  // Con invitación, NO se ofrece cross-sell ni catálogo (un solo cierre). Se envía
  // AUNQUE el producto pase a humano tras la venta (es solo un link, no abre diálogo).
  const storeInviteProduct = productIds
    .map((id) => find(id))
    .find((p) => p && p.productType === "digital" && p.digitalDelivery?.storeInviteEnabled && (p.digitalDelivery as { assignmentMode?: string }).assignmentMode !== "MANUAL");
  let storeInviteUrl: string | null = null;
  if (storeInviteProduct) {
    storeInviteUrl = await publicStoreUrlIfLive(opts.companyId, { source: "whatsapp", campaign: "entrega" }).catch(() => null);
    if (!storeInviteUrl) {
      console.warn(`[agent] invitación a la tienda activa en "${storeInviteProduct.name}" pero la tienda no está publicada (slug/activación/plan): se omite`);
    }
  }
  // El cross-sell sale también cuando el producto pasa a atención humana tras vender:
  // primero la oferta y recién después la pausa (antes nunca se enviaba). La invitación
  // a la tienda lo sigue reemplazando.
  // Reenvío de una entrega: sale la entrega, no la oferta de otro producto (el cliente
  // puede ya tenerlo y la oferta le dejaría un precio especial en el chat).
  const skipCrossSell = Boolean(storeInviteUrl) || Boolean(opts.resend);

  for (const id of productIds) {
    const p = find(id);
    const dd = p?.digitalDelivery;
    if (!p || p.productType !== "digital" || !dd) continue;
    const mode = (dd as { assignmentMode?: string }).assignmentMode ?? "STATIC";

    if (mode === "MANUAL") {
      manualNeeded.push(p.name);
      continue;
    }

    if (mode === "POOL_AUTO") {
      const days = Number((p.verticalData as Record<string, unknown> | null)?.durationDays);
      const expiresAt = Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86400000) : null;
      const optionLabel = opts.planByProduct?.[p.id] ?? opts.planByProduct?.[p.slug] ?? null;
      let cred: CredentialLike | null = null;
      if (opts.resend) {
        // Reenvío: la cuenta que este cliente YA tiene asignada; nunca una nueva.
        cred = await prisma.streamingCredential.findFirst({
          where: { companyId: opts.companyId, productId: p.id, assignedCustomerId: opts.customerId, status: "ASSIGNED" },
          orderBy: { updatedAt: "desc" },
        });
      } else if (opts.simulate) {
        // Simulador: muestra una credencial REAL del inventario como vista previa,
        // SIN consumir stock (read-only). Si no hay, cred=null → flujo "sin stock".
        cred = await peekAvailableCredential(opts.companyId, p.id, optionLabel);
      } else {
        cred = await claimAvailableCredential(opts.companyId, p.id, optionLabel, {
          customerId: opts.customerId,
          conversationId: opts.conversationId,
          expiresAt,
        });
      }
      if (!cred) {
        manualNeeded.push(p.name);
        if (!opts.resend) outOfStock.push(p.name);
        continue;
      }
      outbox.push({ kind: "text", text: renderCredentialDelivery(dd.instructions ?? "", cred) });
      pushFollowups(outbox, dd);
      const crossId = pushCrossSell(outbox, p, dd, find, skipCrossSell);
      if (crossId) offeredCrossSellId = crossId;
      delivered.push(p.name);
      deliveredIds.push(p.id);
      // Aviso al dueño (solo venta real por inventario): cuenta entregada + stock restante.
      if (!opts.simulate && !opts.resend) {
        const remaining = await countAvailable(opts.companyId, p.id, optionLabel);
        autoSales.push({
          name: p.name,
          plan: optionLabel ?? null,
          account: cred.email || cred.username || cred.profileName || null,
          remaining,
        });
      }
      continue;
    }

    // La acción es solo un extra (apagado por defecto): si falla, el mensaje sale igual.
    const actionOptional = mode === "HTTP_ACTION" && (dd as { httpActionOptional?: boolean }).httpActionOptional === true;

    if (mode === "HTTP_ACTION" && opts.resend && !actionOptional) {
      // Reenvío: la acción externa no se vuelve a ejecutar (crearía otra cuenta/pedido).
      manualNeeded.push(p.name);
      continue;
    }

    if (mode === "HTTP_ACTION") {
      const actionId = (dd as { httpActionId?: string | null }).httpActionId ?? null;
      let vars: FlatVars | null = null;
      let failure = "";
      if (opts.resend) {
        // Reenvío (solo con la acción como extra): nunca se ejecuta la acción; se usa la
        // respuesta guardada de ESA venta de ESE cliente, o el mensaje va sin esa parte.
        vars = await savedDeliveryVars({ companyId: opts.companyId, customerId: opts.customerId, productId: p.id }).catch(() => null);
      } else if (!actionId) {
        failure = "sin acción HTTP configurada";
      } else if (opts.simulate) {
        vars = { "api.status": "200", "api.ok": "true", "api.body": "{simulado}" };
      } else {
        try {
          const customer = await prisma.customer.findUnique({ where: { id: opts.customerId }, select: { name: true, phone: true, email: true, metadata: true } });
          const md = (customer?.metadata && typeof customer.metadata === "object" && !Array.isArray(customer.metadata) ? customer.metadata : {}) as Record<string, unknown>;
          const flowVars = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, string>;
          const inVars: FlatVars = {
            ...baseVars({
              companyName: config.business.name,
              customer: { id: opts.customerId, name: customer?.name ?? null, phone: customer?.phone ?? null, email: customer?.email ?? null },
              conversationId: opts.conversationId ?? null,
              product: { id: p.id, name: p.name, price: p.price },
              receiptId: opts.receiptId ?? null,
            }),
            ...(await contextVars({ companyId: opts.companyId, conversationId: opts.conversationId ?? null, customerId: opts.customerId, timezone: config.business.timezone ?? null })),
            ...Object.fromEntries(Object.entries(flowVars).filter(([k, v]) => !k.startsWith("_") && typeof v === "string")),
          };
          const running = executeAction({
            companyId: opts.companyId,
            actionId,
            vars: inVars,
            source: "DELIVERY",
            refs: { customerId: opts.customerId, conversationId: opts.conversationId ?? null, receiptId: opts.receiptId ?? null, productId: p.id },
            idempotencyKey: opts.receiptId ? `delivery:${opts.receiptId}:${p.id}` : null,
          });
          if (actionOptional) {
            // Un extra no retiene la entrega: se espera poco y, si no llega, sale sin él.
            const waited = await withDeadline(running, OPTIONAL_ACTION_WAIT_MS);
            if (waited.timedOut) failure = `no respondió en ${OPTIONAL_ACTION_WAIT_MS / 1000} segundos`;
            else if (waited.value.result.ok) vars = waited.value.result.vars;
            else failure = waited.value.result.error ?? `HTTP ${waited.value.result.httpStatus ?? "?"}`;
          } else {
            const { result } = await running;
            if (result.ok) vars = result.vars;
            else failure = result.error ?? `HTTP ${result.httpStatus ?? "?"}`;
          }
        } catch (err) {
          failure = err instanceof Error ? err.message : "error";
        }
      }
      if (actionOptional) {
        // El mensaje sale con lo que haya: variables resueltas si la acción respondió y,
        // si no, sin los párrafos que dependían de ella (nunca una variable a la vista).
        const prefix = await actionVarPrefix(opts.companyId, actionId);
        const template = dd.instructions ?? "";
        const pre = vars ? { text: template, removed: false } : stripActionParts(template, prefix);
        const main = stripActionParts(renderCredentialDelivery(pre.text, {}, vars ?? {}).trim(), prefix);
        const extras = renderOptionalFollowups(dd.followupMessages, vars ?? {}, prefix);
        const incomplete = pre.removed || main.removed || extras.removed;
        if (main.text.trim()) {
          if (!vars && !opts.resend) console.warn(`[agent] entrega HTTP_ACTION sin el extra para "${p.name}": ${failure}`);
          outbox.push({ kind: "text", text: main.text });
          pushFollowupList(outbox, extras.items);
          const crossId = pushCrossSell(outbox, p, dd, find, skipCrossSell);
          if (crossId) offeredCrossSellId = crossId;
          delivered.push(p.name);
          deliveredIds.push(p.id);
          if (!opts.simulate && !opts.resend) {
            autoSales.push(
              !vars || incomplete
                ? { name: p.name, plan: null, account: null, remaining: -1, delivered: true, error: failure || "la respuesta no trajo un dato que usa el mensaje" }
                : { name: p.name, plan: null, account: null, remaining: -1 },
            );
          }
          continue;
        }
        // Todo el mensaje dependía de la acción: no hay nada que entregar sin ella.
        if (opts.resend) {
          manualNeeded.push(p.name);
          continue;
        }
        vars = null;
        failure = failure || "el mensaje de entrega depende por completo de la acción";
      }
      if (!vars) {
        // Igual que el pool sin stock: el cliente recibe "te lo envía un asesor" y el dueño el aviso con el motivo.
        console.warn(`[agent] entrega HTTP_ACTION falló para "${p.name}": ${failure}`);
        manualNeeded.push(p.name);
        outOfStock.push(p.name);
        autoSales.push({ name: p.name, plan: null, account: null, remaining: -1, error: failure || "la API no respondió" });
        continue;
      }
      outbox.push({ kind: "text", text: renderCredentialDelivery(dd.instructions ?? "", {}, vars) });
      pushFollowups(outbox, dd);
      const crossId = pushCrossSell(outbox, p, dd, find, skipCrossSell);
      if (crossId) offeredCrossSellId = crossId;
      delivered.push(p.name);
      deliveredIds.push(p.id);
      if (!opts.simulate) autoSales.push({ name: p.name, plan: null, account: null, remaining: -1 });
      continue;
    }

    // STATIC (default) — comportamiento histórico (infoproducto).
    if (!dd.instructions?.trim()) continue;
    outbox.push({ kind: "text", text: dd.instructions.trim() });
    pushFollowups(outbox, dd);
    const crossId = pushCrossSell(outbox, p, dd, find, skipCrossSell);
    if (crossId) offeredCrossSellId = crossId;
    delivered.push(p.name);
    deliveredIds.push(p.id);
  }

  // Invitación al resto del catálogo (solo si hubo entrega automática, sin cross-sell,
  // sin handoff pendiente y sin pasar a humano).
  if (delivered.length && !opts.resend && !offeredCrossSellId && !storeInviteUrl && !shouldPauseHuman && !manualNeeded.length) {
    const deliveredIds = new Set(productIds);
    const remaining = catalogProducts(config.products).filter(
      (p) => !deliveredIds.has(p.id) && !deliveredIds.has(p.slug),
    );
    if (remaining.length) {
      outbox.push({
        kind: "text",
        text: "😊 Por cierto, tenemos más en el catálogo. ¿Quieres que te muestre las demás opciones? 👀",
      });
      offeredCatalog = true;
    }
  }

  // Productos con entrega manual / sin stock: avisar al cliente que un asesor envía el acceso.
  if (manualNeeded.length && !opts.resend) {
    let manualText: string;
    if (delivered.length === 0) {
      // Todo el pedido es manual: mensaje genérico (no listamos producto por producto).
      manualText =
        manualNeeded.length > 1
          ? "¡Listo! ✅ Un asesor te enviará tus accesos en breve 🙏"
          : `¡Listo! ✅ Un asesor te enviará tu acceso de *${manualNeeded[0]}* en breve 🙏`;
    } else {
      // Mixto: ya entregamos lo automático; avisamos solo de lo que falta (manual/sin stock).
      manualText = `Y para *${manualNeeded.join(", ")}* un asesor te enviará el acceso en breve 🙏`;
    }
    outbox.push({ kind: "text", text: manualText });
  }

  // Invitación a la tienda: ÚLTIMO mensaje (el caller la envía después de todo lo demás).
  if (storeInviteUrl && delivered.length) {
    const tpl = (storeInviteProduct?.digitalDelivery?.storeInviteText ?? "").trim() || DEFAULT_STORE_INVITE_TEXT;
    const text = tpl.includes("{tienda}") ? tpl.split("{tienda}").join(storeInviteUrl) : `${tpl}\n${storeInviteUrl}`;
    storeInvite = { kind: "text", text };
    offeredStore = true;
  }

  // Acciones de venta configuradas por producto (mover en CRM / etiquetar / quitar
  // etiquetas): aquí cubren TODOS los caminos de entrega — tool entregar_producto,
  // auto-validación de comprobantes, recheck y webhook de Mercado Pago. Best-effort.
  if (!opts.simulate && !opts.resend) {
    for (const pid of deliveredIds) {
      const dd = find(pid)?.digitalDelivery;
      if (
        dd &&
        (dd.onSaleCrmId || (dd.onSaleTagIds?.length ?? 0) > 0 || (dd.onSaleRemoveTagIds?.length ?? 0) > 0)
      ) {
        try {
          await applyCrmAndTagActions(opts.companyId, opts.customerId, {
            tagIds: dd.onSaleTagIds,
            removeTagIds: dd.onSaleRemoveTagIds,
            crmId: dd.onSaleCrmId,
            crmColumnId: dd.onSaleCrmColumnId,
          });
        } catch (err) {
          console.error("[agent] acciones CRM de venta fallaron:", err instanceof Error ? err.message : err);
        }
      }
      // Grupo de WhatsApp «al comprar»: se encola y se intenta en segundo plano.
      // Con grupo de compradores en la línea del chat, entra a ese antes que al del producto.
      void autoGroupAddOnSale(opts.companyId, [find(pid)?.whatsappGroupConfig?.onSale], opts.customerId, { conversationId: opts.conversationId ?? null });
    }
  }

  // {link_oferta}: cada comprador recibe SU link de compra personal. Sin código apunta al
  // producto ofrecido en el cross-sell; {link_oferta:CODIGO} usa la plantilla del panel.
  const linkOffers: Array<{ productId: string; priceText: string }> = [];
  const textOf = (m: OutboxMessage): string => (m.kind === "text" ? (m.text ?? "") : m.kind === "media" ? (m.caption ?? "") : "");
  const withVars = [...outbox, ...(storeInvite ? [storeInvite] : [])].filter((m) => hasLinkVar(textOf(m)));
  for (const m of withVars) {
    let text: string = textOf(m) ?? "";
    if (opts.simulate) {
      text = replaceLinkVars(text, new Proxy({}, { get: () => "https://tu-tienda.flowapp.pe/l/ejemplo" }) as Record<string, string>);
    } else {
      const r = await renderLinkVars(text, {
        companyId: opts.companyId,
        customerId: opts.customerId,
        offer: offeredCrossSellId ? { productId: offeredCrossSellId, origin: "oferta_post_venta" } : null,
      });
      text = r.text;
      for (const l of r.issued) {
        const list = parseAmountNumber(findProductPrice(config, l.productId));
        const priced = list ? linkPrice(list, l.discountType, l.discountValue) : null;
        if (priced && priced.discount > 0) linkOffers.push({ productId: l.productId, priceText: priced.final.toFixed(2) });
      }
    }
    if (m.kind === "text") m.text = text;
    else if (m.kind === "media") m.caption = text || undefined;
  }

  return { outbox, delivered, manualNeeded, outOfStock, autoSales, offeredCrossSellId, offeredCatalog, storeInvite, offeredStore, shouldPauseHuman, linkOffers };
}

/** Formatea el aviso al dueño de una venta automática (entrega por inventario). */
export function autoSaleNotice(s: AutoSaleInfo, customerPhone: string): string {
  if (s.error && s.delivered) {
    return `⚠️ Venta de *${s.name}* a ${customerPhone}: el cliente recibió su entrega, pero la acción falló (${s.error}). No recibió esa parte: envíasela a mano si hace falta.`;
  }
  if (s.error) {
    return `⚠️ Venta de *${s.name}* a ${customerPhone}: la API de entrega falló (${s.error}). Le dijimos al cliente que un asesor le envía el acceso: entrégalo a mano desde el chat.`;
  }
  if (s.remaining < 0) {
    return `💰 Venta automática: *${s.name}* a ${customerPhone}. Acceso generado por tu API y entregado.`;
  }
  return (
    `💰 Venta automática: *${s.name}*${s.plan ? ` (${s.plan})` : ""} a ${customerPhone}.` +
    (s.account ? ` Cuenta entregada: ${s.account}.` : "") +
    ` Stock restante: ${s.remaining}.`
  );
}

// --------------------------------------------------------------------------
// Núcleo de validación de pago (compartido por validar_pago, la auto-validación
// al llegar la imagen, y el reintento del worker). El N° de operación / código
// del comprobante es la llave; el nombre solo se usa si no hay imagen.
// --------------------------------------------------------------------------
export interface ApprovePaymentResult {
  approved: boolean;
  /** 'already' ya pagado; resto = motivo del no-aprobado para el mensaje. */
  kind?: "already" | "confusion" | "needs_info" | "amount_mismatch" | "timing" | "review";
  /** Mensaje listo para el cliente (no-aprobado, o confirmación). */
  customerMessage?: string;
  /** Mensajes de entrega (solo cuando deliver=true y se aprobó un digital). */
  deliveryOutbox?: OutboxMessage[];
  /** Invitación a la tienda: enviar al FINAL, después del outbox y de cualquier aviso. */
  deliveryStoreInvite?: OutboxMessage | null;
  delivered?: string[];
  offeredCrossSellId?: string | null;
  /** El producto entregado tiene pauseHumanAfterSale=ON → el caller debe pasar a humano. */
  shouldPauseHuman?: boolean;
  /** Productos que requieren entrega manual (modo MANUAL o POOL_AUTO sin stock). */
  manualNeeded?: string[];
  /** Productos POOL_AUTO sin stock (subconjunto de manualNeeded; para aviso al admin). */
  outOfStock?: string[];
  /** Ventas entregadas por inventario (POOL_AUTO) → aviso al dueño con cuenta + stock. */
  autoSales?: AutoSaleInfo[];
  /** Si quedó pendiente por timing (el caller decide si agenda el recheck). */
  shouldRecheck?: boolean;
  /** Pago acreditado a un pedido con «Envíos» (adelanto, saldo o total). */
  order?: { orderCode: string; kind: string; amount: number; total: number; paid: number; balance: number; fullyPaid: boolean };
}

export function parseAmountNumber(text: string | null | undefined): number | undefined {
  if (!text) return undefined;
  const n = Number(String(text).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Mapa productId -> plan elegido (opción del grupo "Plan") leído del carrito. */
/** Guarda en el comprobante el plan elegido de cada producto (metadata.plans: [{producto, plan}]). Best-effort. */
async function tagReceiptPlans(companyId: string, receiptId: string, config: BotConfig, planByProduct: Record<string, string | undefined>): Promise<void> {
  const entries = Object.entries(planByProduct).filter(([, plan]) => !!plan);
  if (!entries.length) return;
  try {
    const r = await prisma.paymentReceipt.findFirst({ where: { id: receiptId, companyId }, select: { metadata: true } });
    if (!r) return;
    const md = (r.metadata && typeof r.metadata === "object" && !Array.isArray(r.metadata) ? r.metadata : {}) as Record<string, unknown>;
    const plans = entries.map(([pid, plan]) => ({ productId: pid, producto: config.products.find((p) => p.id === pid)?.name ?? null, plan }));
    await prisma.paymentReceipt.update({ where: { id: receiptId }, data: { metadata: { ...md, plans } as unknown as Prisma.InputJsonValue } });
  } catch (err) {
    console.warn("[agent] no se pudo guardar el plan en el comprobante:", err instanceof Error ? err.message : err);
  }
}

function planByProductFromCart(cart: Awaited<ReturnType<typeof summarizeCart>>): Record<string, string | undefined> {
  const m: Record<string, string | undefined> = {};
  for (const it of cart.items) {
    const plan = it.modifiers?.find((x) => (x.group ?? "").toLowerCase().trim() === "plan")?.option;
    if (plan) m[it.productId] = plan;
  }
  return m;
}

/**
 * Registra suscripciones (vencimiento) para los productos STREAMER con `durationDays`
 * recién vendidos. Best-effort y con dedupe (no duplica si ya hay una vigente). Solo
 * aplica a productos con duración → no afecta INFOPRODUCT (no tiene durationDays).
 */
async function registerStreamingSubscriptions(opts: {
  config: BotConfig;
  companyId: string;
  customerId: string;
  conversationId?: string | null;
  productIds: string[];
  planByProduct: Record<string, string | undefined>;
}): Promise<void> {
  for (const pid of opts.productIds) {
    const p = opts.config.products.find((x) => x.id === pid || x.slug === pid);
    if (!p) continue;
    const dur = Number((p.verticalData as Record<string, unknown> | null)?.durationDays);
    if (!Number.isFinite(dur) || dur <= 0) continue;
    const renewal = (p.reminderConfig as { renewal?: RenewalReminderConfig } | null)?.renewal;
    await createSubscriptionForSale({
      companyId: opts.companyId,
      customerId: opts.customerId,
      conversationId: opts.conversationId ?? null,
      productId: p.id,
      productName: p.name,
      planLabel: opts.planByProduct[p.id] ?? opts.planByProduct[p.slug] ?? null,
      durationDays: dur,
      amount: p.priceText ?? p.price ?? null,
      reminder: renewal,
    });
  }
}

/**
 * Productos del pedido web cuando el pago del chat es por el TOTAL de ese pedido (varios
 * productos: el pack y su agregado). Vale el monto esperado o lo que el cliente pagó según
 * su captura: el total ya trae el cupón de la tienda. Con otro monto, el chat sigue con su
 * producto en foco.
 */
export function webOrderProductIds(state: ConversationState, amount: number | null | undefined, paid?: number | null): string[] | null {
  const w = webCartOf(state);
  if (!w || w.productIds.length < 2 || w.status === "EN_REVISION") return null;
  const hit = (n: number | null | undefined) => typeof n === "number" && Math.abs(n - w.price) < 0.011;
  return hit(amount) || hit(paid) ? w.productIds : null;
}

/** Total del pedido web que el chat está retomando (null si no hay o ya está en revisión). */
export function webOrderTotal(state: ConversationState): number | null {
  const w = webCartOf(state);
  return w && w.status !== "EN_REVISION" && w.price > 0 ? w.price : null;
}

/**
 * Montos que un cliente puede pagar de más sin que sea un error: el precio de lista del
 * producto en foco (cuando había oferta), sus planes y el total del pedido web.
 */
export function knownPayAmounts(config: BotConfig, state: ConversationState): number[] {
  const p = config.products.find((x) => x.id === state.selectedProductId || x.slug === state.selectedProductId);
  const list = parseAmountNumber(p?.priceText ?? p?.price);
  const plans = p ? planOptions((p as { verticalData?: unknown }).verticalData, p.price).map((o) => o.price) : [];
  return [list, ...plans, webOrderTotal(state)].filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0);
}

/** Entrega por correo de un pedido web que el cliente terminó pagando por el chat. Nunca lanza. */
async function emailWebOrderPaidByChat(companyId: string, customerId: string, storeOrderId: string, receiptId: string): Promise<void> {
  try {
    const order = await prisma.storeOrder.findFirst({ where: { id: storeOrderId, companyId }, select: { email: true } });
    if (!order?.email) return;
    await sendDigitalDeliveryEmail({ companyId, customerId, receiptId, email: order.email, trigger: "web" });
  } catch (err) {
    console.warn("[agent] no salió el correo del pedido web pagado por chat:", err instanceof Error ? err.message : err);
  }
}

/**
 * El cliente pagó por el CHAT algo que también tenía en la tienda web: el pedido web
 * pendiente queda «Pagado por chat» (sin duplicar venta ni entrega) y su link personal
 * de ese producto queda usado. Best-effort.
 */
export async function settleWebPurchaseByChat(companyId: string, customerId: string, state: ConversationState, productIds: string[], receiptId?: string | null): Promise<void> {
  try {
    const web = state.webCart ?? null;
    if (web) await closeWebCart(companyId, customerId, state, "chat");
    // El pedido web tenía correo: la entrega también sale por ahí, como en la tienda.
    if (web?.storeOrderId && receiptId) void emailWebOrderPaidByChat(companyId, customerId, web.storeOrderId, receiptId);
    await consumePersonalLinksPaidByChat(companyId, customerId, productIds);
  } catch (err) {
    console.warn("[agent] no se cerró la compra web al pagar por el chat:", err instanceof Error ? err.message : err);
  }
}

/**
 * Aprueba una venta cuyo pago YA fue confirmado por una pasarela externa
 * (Mercado Pago vía webhook verificado contra su API): sin matching de
 * comprobantes. Reutiliza el mismo camino post-aprobación de tryApprovePayment
 * (checkout del carrito, cancelar recordatorios, entrega digital,
 * suscripciones, estado de la conversación).
 */
export async function approveExternalPayment(opts: {
  companyId: string;
  customerId: string;
  conversationId: string;
  config: BotConfig;
  state: ConversationState;
  productIds?: string[];
  /** Comprobante que origina el pago (idempotencia de la entrega por API). */
  receiptId?: string | null;
  /**
   * Venta nueva confirmada por su propio origen (pedido de la tienda web, idempotente
   * por pedido): se entrega aunque el chat ya tuviera una venta cerrada. Sin esto, un
   * cliente que ya compró no recibía por WhatsApp su compra de la tienda.
   */
  newSale?: boolean;
}): Promise<ApprovePaymentResult> {
  const { companyId, customerId, config, state } = opts;
  const status = state.status ?? "";
  if (!opts.newSale && (status === "PAGADO" || status === "ENTREGADO")) {
    return { approved: true, kind: "already" };
  }

  const cart = await summarizeCart(companyId, customerId);
  const productIds = opts.productIds?.length
    ? opts.productIds
    : cart.productIds.length
    ? cart.productIds
    : state.selectedProductId
    ? [state.selectedProductId]
    : [];
  const planByProduct = planByProductFromCart(cart);
  if (opts.receiptId) await tagReceiptPlans(companyId, opts.receiptId, config, planByProduct);

  if (cart.items.length) await checkoutCart(companyId, customerId, cart.totalText);
  state.pendingRecheckAt = null;
  state.paymentAttempts = 0;
  state.mpPreferenceId = null;
  clearMpLinkState(state);
  // Pagó: una compra futura empieza su seguimiento desde el paso 1 y sin pausa.
  markFollowupReset(state);
  // Pago por el chat de una compra que venía de la web: el pedido web se cierra solo
  // (la venta nueva de la tienda cierra el suyo en fulfillStoreOrder).
  if (!opts.newSale) await settleWebPurchaseByChat(companyId, customerId, state, productIds);
  try {
    await cancelPendingReminders(companyId, customerId, [
      ScheduledMessageType.ABANDONED_CART,
      ScheduledMessageType.LEFT_ON_READ,
      ScheduledMessageType.OFFER_COUNTDOWN,
      ScheduledMessageType.POST_SALE,
    ], { reason: CANCEL_REASON.purchased, chatId: opts.conversationId });
  } catch {
    /* best-effort */
  }

  const del = await assignAndBuildDelivery(config, productIds, {
    companyId,
    customerId,
    conversationId: opts.conversationId,
    planByProduct,
    receiptId: opts.receiptId ?? null,
  });
  if (del.delivered.length || del.manualNeeded.length) {
    state.status = del.delivered.length ? "ENTREGADO" : "PAGADO";
    if (del.delivered.length) noteDelivery(state);
    markPurchased(state, productIds);
    if (del.offeredCrossSellId) state.offeredCrossSellProductId = del.offeredCrossSellId;
    applyLinkOffers(state, del);
    await registerStreamingSubscriptions({
      config,
      companyId,
      customerId,
      conversationId: opts.conversationId,
      productIds,
      planByProduct,
    });
    return {
      approved: true,
      deliveryOutbox: del.outbox,
      deliveryStoreInvite: del.storeInvite,
      delivered: del.delivered,
      offeredCrossSellId: del.offeredCrossSellId,
      shouldPauseHuman: del.shouldPauseHuman || del.manualNeeded.length > 0,
      manualNeeded: del.manualNeeded,
      outOfStock: del.outOfStock,
      autoSales: del.autoSales,
      customerMessage: del.delivered.length
        ? "¡Pago confirmado! ✅ Te entrego tu acceso ahora mismo 👇"
        : "¡Pago confirmado! ✅",
    };
  }
  // Sin entrega digital automática (producto físico/servicio o sin productos):
  // marcar pagado; el dueño recibe el aviso desde el caller.
  state.status = "PAGADO";
  state.activeOffer = null; // la oferta escalonada ya cumplió su función
  // Rubro Comercial: si hay un pedido pendiente, marcarlo PAGADO (no-op si no existe).
  const paidOrderId =
    (state as { pendingOrderId?: string | null }).pendingOrderId ??
    (await findPendingOrderForCustomer(companyId, customerId));
  if (paidOrderId) {
    await markOrderPaid(companyId, paidOrderId, { source: "pago validado" }).catch(() => undefined);
    (state as { pendingOrderId?: string | null }).pendingOrderId = null;
  }
  return { approved: true, customerMessage: "¡Pago confirmado! ✅ Gracias por tu compra 🙌" };
}

/**
 * Intenta aprobar el pago con las señales disponibles. Si matchea (código u
 * nombre), reclama y aprueba el comprobante; con `deliver=true` arma además la
 * entrega del producto digital. Devuelve el resultado para que cada caller emita
 * los mensajes (a outbox o por el sender). No agenda el recheck (lo decide el
 * caller). No lanza.
 */
export async function tryApprovePayment(opts: {
  companyId: string;
  customerId: string;
  conversationId: string;
  customerPhone: string;
  config: BotConfig;
  state: ConversationState;
  payerName?: string;
  codes: string[];
  expected?: number;
  deliver: boolean;
  /** Pedido con saldo pendiente («Envíos»): el pago se valida y se acredita a ese pedido. */
  orderDue?: OrderDue | null;
}): Promise<ApprovePaymentResult> {
  const { companyId, customerId, config, state } = opts;
  const payerName = (opts.payerName ?? "").trim();
  const codes = (opts.codes ?? []).map((c) => String(c).replace(/\D/g, "")).filter((c) => c.length >= 3);

  if (opts.orderDue) return approveOrderPayment(opts, opts.orderDue, payerName, codes);

  // Idempotencia: ya pagado/entregado → no re-aprobar ni re-entregar. Salvo que la
  // captura nueva sea por el monto de la oferta posventa: esa es otra compra.
  const status = state.status ?? "";
  const closed = status === "PAGADO" || status === "ENTREGADO";
  if (closed && !offerPaymentAfterDelivery(config, state)) {
    return {
      approved: true,
      kind: "already",
      customerMessage: "Tu pago ya está confirmado ✅. ¿Te ayudo con algo más?",
    };
  }

  const cart = await summarizeCart(companyId, customerId);
  // Pago de la oferta posventa: se valida contra su precio y se entrega ese producto.
  const offerPick = paymentPickFor(config, state, cart.productIds, parseAmountNumber(state.lastReceipt?.amountText) ?? null);
  if (offerPick.viaOffer) state.selectedProductId = offerPick.productIds[0];
  let expected =
    (offerPick.viaOffer ? undefined : opts.expected) ??
    (cart.total > 0
      ? cart.total
      : activeOfferFor(state, state.selectedProductId)?.num ??
        parseAmountNumber(findProductPrice(config, state.selectedProductId)));
  // Pedido web pagado por el chat: si la captura es por el TOTAL del pedido (con su cupón),
  // ese es el monto a validar aunque el chat tuviera en foco uno solo de sus productos.
  const readPaid = parseAmountNumber(state.lastReceipt?.amountText);
  const webTotal = !cart.items.length && !offerPick.viaOffer ? webOrderTotal(state) : null;
  const paysWebOrder = webTotal !== null && typeof readPaid === "number" && Math.abs(readPaid - webTotal) < 0.011;
  if (paysWebOrder) expected = webTotal!;
  // Comprobante por menos de lo esperado: si ese monto se lo ofreció el negocio a este
  // cliente en el chat y respeta el mínimo, se valida con él (ver agreed-price.ts).
  if (!cart.items.length && !paysWebOrder) {
    const agreed = await agreedPriceFromReceipt({
      companyId,
      customerId,
      conversationId: opts.conversationId,
      config,
      state,
      expected,
      paid: parseAmountNumber(state.lastReceipt?.amountText),
    });
    if (agreed) expected = agreed;
  }

  const findPayment = async (amount: number | undefined) => {
    const found = await matchPayments(companyId, {
      payerName: payerName || undefined,
      amountPaid: amount,
      operationCodes: codes,
      limit: 5,
    } as any);
    const first = found[0] as any;
    const why: string[] = (first?.matchReasons ?? []) as string[];
    const hit = !!first && (why.includes("operation_code_exact") || why.includes("payer_name_exact") || why.includes("payer_name_similar"));
    return { top: first, reasons: why, hit };
  };
  // Primero por el precio vigente, como siempre. Si no aparece y la captura es por ese
  // precio o más (payment-amount.ts), se busca por lo que el cliente realmente pagó: el
  // comprobante aprobado conserva su monto real.
  const readAmount = parseAmountNumber(state.lastReceipt?.amountText);
  let match = await findPayment(expected);
  // Pagó de MÁS y el monto no calza con nada conocido (precio de lista, plan, pedido web):
  // no se aprueba como si fuera este producto; lo revisa el dueño.
  if (!match.hit && !cart.items.length && isUnknownOverpay(expected, readAmount, knownPayAmounts(config, state))) {
    console.log(`[agent] pago por ${readAmount} no calza con el precio ${expected} ni con otro monto conocido: a revisión convo=${opts.conversationId}`);
    return { approved: false, kind: "review" };
  }
  if (!match.hit) {
    const paid = paidAmountToSearch(expected, readAmount);
    if (paid !== null) {
      const byPaid = await findPayment(paid);
      if (byPaid.hit) {
        match = byPaid;
        console.log(`[agent] pago por ${paid} aceptado con precio vigente ${expected} convo=${opts.conversationId}`);
      }
    }
  }
  const { top, reasons } = match;

  if (match.hit) {
    // Pedido web pagado por el chat: la captura por el TOTAL del pedido paga todos sus productos.
    const webIds = webOrderProductIds(state, expected, paysWebOrder ? readPaid : null);
    const productIds = cart.productIds.length
      ? cart.productIds
      : webIds
      ? webIds
      : state.selectedProductId
      ? [state.selectedProductId]
      : [];
    try {
      await claimPayment(companyId, top.id, { claimedBy: "agent", claimTtlSeconds: 120 } as any);
      await updatePaymentStatus(companyId, top.id, {
        status: "APROBADO",
        validationMode: "AUTO",
        matchScore: top.matchScore,
        matchStrategy: reasons.join("+") || "agent_auto",
        matchedPayerNameInput: payerName || (codes[0] ?? ""),
        customerPhone: opts.customerPhone,
        customerId,
        productIds,
      } as any);
      await tagReceiptPlans(companyId, top.id, config, planByProductFromCart(cart));
      // El pago queda anotado en este chat: de aquí salen su entrega y su correo.
      noteChatReceipt(state, top.id);
      await stampReceiptChat(companyId, top.id, opts.conversationId);
    } catch {
      return {
        approved: false,
        kind: "timing",
        customerMessage:
          "Estoy validando tu pago automáticamente 🙏 dame un momentito y te confirmo.",
        shouldRecheck: true,
      };
    }
    if (cart.items.length) await checkoutCart(companyId, customerId, cart.totalText);
    state.pendingRecheckAt = null;
    state.paymentAttempts = 0;
    clearMpLinkState(state);
    // Una compra futura empieza su seguimiento desde el paso 1 y sin pausa.
    markFollowupReset(state);
    await settleWebPurchaseByChat(companyId, customerId, state, productIds, top.id);

    // Pagó: cancelar los follow-ups de abandono/silencio pendientes (ya no aplican).
    try {
      await cancelPendingReminders(companyId, customerId, [
        ScheduledMessageType.ABANDONED_CART,
        ScheduledMessageType.LEFT_ON_READ,
        ScheduledMessageType.OFFER_COUNTDOWN,
        ScheduledMessageType.POST_SALE,
      ], { reason: CANCEL_REASON.purchased, chatId: opts.conversationId });
    } catch {
      /* best-effort */
    }

    if (opts.deliver) {
      const del = await assignAndBuildDelivery(config, productIds, {
        companyId,
        customerId,
        conversationId: opts.conversationId,
        planByProduct: planByProductFromCart(cart),
        receiptId: (top?.id as string | undefined) ?? null,
      });
      if (del.delivered.length || del.manualNeeded.length) {
        const needsHandoff = del.manualNeeded.length > 0;
        state.status = del.delivered.length ? "ENTREGADO" : "PAGADO";
        if (del.delivered.length) noteDelivery(state);
        markPurchased(state, productIds);
        if (del.offeredCrossSellId) state.offeredCrossSellProductId = del.offeredCrossSellId;
        // El precio personal del producto que acaba de pagar ya cumplió su función (el de
        // otro producto, p. ej. la oferta post-venta, se conserva).
        if (state.activeOffer && (!state.activeOffer.productId || productIds.includes(state.activeOffer.productId))) state.activeOffer = null;
    applyLinkOffers(state, del);
        // Suscripciones de vencimiento (solo productos STREAMER con duración).
        await registerStreamingSubscriptions({
          config,
          companyId,
          customerId,
          conversationId: opts.conversationId,
          productIds,
          planByProduct: planByProductFromCart(cart),
        });
        return {
          approved: true,
          deliveryOutbox: del.outbox,
          deliveryStoreInvite: del.storeInvite,
          delivered: del.delivered,
          offeredCrossSellId: del.offeredCrossSellId,
          shouldPauseHuman: del.shouldPauseHuman || needsHandoff,
          manualNeeded: del.manualNeeded,
          outOfStock: del.outOfStock,
          autoSales: del.autoSales,
          customerMessage: del.delivered.length
            ? "¡Pago confirmado! ✅ Te entrego tu acceso ahora mismo 👇"
            : "¡Pago confirmado! ✅",
        };
      }
    }
    // Aprobado sin entrega automática (no digital o deliver=false): el flujo del
    // modelo continúa con entregar_producto/registrar_pedido.
    state.status = "PAGADO";
    state.activeOffer = null; // la oferta escalonada ya cumplió su función
    return { approved: true };
  }

  // No aprobado: decidir el motivo y el mensaje al cliente.
  state.status = "ESPERANDO_VALIDACION";

  // (a) Confusión de titular: mandó NUESTRO nombre y no hay código.
  const holders = ((config.payment?.methods ?? []) as Array<{ holder?: string }>)
    .map((m) => m.holder ?? "")
    .filter(Boolean);
  if (payerName && !codes.length && holders.some((h) => sameHolder(payerName, h))) {
    return {
      approved: false,
      kind: "confusion",
      customerMessage:
        "Ese es el titular de NUESTRA cuenta 🙂 (a quién le pagaste), no el tuyo. Para validar tu pago necesito el nombre del titular de TU Yape/Plin (desde donde pagaste) o que me reenvíes la captura del comprobante.",
    };
  }

  // (b) Sin ninguna señal útil: pedir el nombre del titular de SU Yape/Plin.
  if (!payerName && !codes.length) {
    return {
      approved: false,
      kind: "needs_info",
      customerMessage:
        "¡Gracias! Para validar tu pago, dime por favor el *nombre del titular* de tu Yape o Plin (la cuenta DESDE donde hiciste el pago) 🙏",
    };
  }

  // (c) Pagó MENOS que el precio vigente: avisar. Pagar de más no es un error: si aún
  // no aparece el pago, sigue al reintento de (d).
  const sym = symbolFor(config.business.currency);
  if (expected && readAmount && isUnderpaid(expected, readAmount)) {
    return {
      approved: false,
      kind: "amount_mismatch",
      customerMessage: `Veo un comprobante por ${sym} ${readAmount}, pero el monto a pagar es ${sym} ${expected}. ¿Me reenvías el comprobante correcto? 🙏`,
    };
  }

  // (d) Timing: el comprobante puede no haber entrado aún → reintento en 2º plano.
  return {
    approved: false,
    kind: "timing",
    customerMessage: "Estoy validando tu pago automáticamente 🙏 dame un momentito y te confirmo.",
    shouldRecheck: true,
  };
}

/** Mensaje al cliente tras acreditar un pago a su pedido. */
export function orderPaymentMessage(o: NonNullable<ApprovePaymentResult["order"]>, sym: string): string {
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  return o.fullyPaid
    ? `¡Pago confirmado! ✅ Tu pedido *${o.orderCode}* quedó pagado por completo (${money(o.total)}).`
    : `¡Pago confirmado! ✅ Recibí ${money(o.amount)} de tu pedido *${o.orderCode}*. Saldo pendiente: ${money(o.balance)}.`;
}

/**
 * Acredita un pago YA confirmado a un pedido con montos y deja la conversación lista:
 * pago parcial = sigue abierta para validar el saldo; pago completo = PAGADO.
 * null si el pedido no admite pagos; `already` si ese comprobante ya estaba aplicado.
 */
export async function creditOrderPayment(opts: {
  companyId: string;
  customerId: string;
  orderId: string;
  amount: number;
  source: "AGENTE" | "MERCADOPAGO";
  method?: string | null;
  receiptId?: string | null;
  state: ConversationState;
  sym: string;
}): Promise<{ already: boolean; order: NonNullable<ApprovePaymentResult["order"]>; customerMessage: string } | null> {
  const { state } = opts;
  // Pago que llegó después del vencimiento: el pedido vuelve a estar pendiente de pago
  // antes de acreditarlo. No-op en cualquier otro pedido.
  await reopenIfLateExpired(opts.companyId, opts.orderId).catch(() => false);
  const applied = await applyOrderPayment({
    companyId: opts.companyId,
    orderId: opts.orderId,
    amount: opts.amount,
    source: opts.source,
    method: opts.method ?? null,
    receiptId: opts.receiptId ?? null,
  });
  if (!applied) return null;
  const order = {
    orderCode: applied.orderCode,
    kind: applied.kind,
    amount: applied.amount,
    total: applied.money.total,
    paid: applied.money.paid,
    balance: applied.money.balance,
    fullyPaid: applied.fullyPaid,
  };
  if (applied.already) return { already: true, order, customerMessage: "" };
  state.pendingRecheckAt = null;
  state.paymentAttempts = 0;
  clearMpLinkState(state);
  markFollowupReset(state);
  // El comprobante ya se aplicó: que no se vuelva a validar con el mismo.
  state.lastReceipt = null;
  state.activeOffer = null;
  // Pago parcial: la conversación sigue abierta para validar el saldo después.
  state.status = applied.fullyPaid ? "PAGADO" : "PEDIDO_REGISTRADO";
  if (applied.fullyPaid) state.pendingOrderId = null;
  try {
    await cancelPendingReminders(opts.companyId, opts.customerId, [
      ScheduledMessageType.ABANDONED_CART,
      ScheduledMessageType.LEFT_ON_READ,
      ScheduledMessageType.OFFER_COUNTDOWN,
      ScheduledMessageType.POST_SALE,
    ], { reason: CANCEL_REASON.orderPaid });
  } catch {
    /* best-effort */
  }
  return { already: false, order, customerMessage: orderPaymentMessage(order, opts.sym) };
}

/**
 * Validación de un pago contra un pedido con «Envíos»: mismo cruce con los
 * comprobantes de ValidPay que tryApprovePayment, pero el monto sale del pedido
 * (adelanto mínimo o saldo; si el comprobante leído trae un monto intermedio, vale
 * ese) y al aprobar se acredita al pedido. No entrega nada ni cierra el carrito.
 */
async function approveOrderPayment(
  opts: Parameters<typeof tryApprovePayment>[0],
  due: OrderDue,
  payerName: string,
  codes: string[],
): Promise<ApprovePaymentResult> {
  const { companyId, customerId, config, state } = opts;
  const sym = symbolFor(config.business.currency);
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  const readAmount = parseAmountNumber(state.lastReceipt?.amountText);
  const amounts = readAmount && acceptsAmount(due, readAmount) ? [readAmount] : Array.from(new Set([due.now, due.balance]));

  let top: any = null;
  let reasons: string[] = [];
  let amount = amounts[0];
  for (const candidate of amounts) {
    const found = await matchPayments(companyId, {
      payerName: payerName || undefined,
      amountPaid: candidate,
      operationCodes: codes,
      limit: 5,
    } as any);
    const first = found[0] as any;
    const r: string[] = (first?.matchReasons ?? []) as string[];
    if (first && (r.includes("operation_code_exact") || r.includes("payer_name_exact") || r.includes("payer_name_similar"))) {
      top = first;
      reasons = r;
      amount = candidate;
      break;
    }
  }

  if (top) {
    try {
      const items = await prisma.orderItem.findMany({ where: { orderId: due.orderId }, select: { productId: true } });
      const productIds = Array.from(new Set(items.map((it) => it.productId).filter((id): id is string => !!id)));
      await claimPayment(companyId, top.id, { claimedBy: "agent", claimTtlSeconds: 120 } as any);
      await updatePaymentStatus(companyId, top.id, {
        status: "APROBADO",
        validationMode: "AUTO",
        matchScore: top.matchScore,
        matchStrategy: reasons.join("+") || "agent_auto",
        matchedPayerNameInput: payerName || (codes[0] ?? ""),
        customerPhone: opts.customerPhone,
        customerId,
        // La venta la reporta el pedido (una sola compra por pedido, con su total).
        reportToMeta: false,
        productIds,
      } as any);
      await stampReceiptChat(companyId, top.id, opts.conversationId);
      const credited = await creditOrderPayment({
        companyId,
        customerId,
        orderId: due.orderId,
        amount,
        source: "AGENTE",
        receiptId: top.id,
        state,
        sym,
      });
      if (!credited) throw new Error("el pedido no admite pagos");
      return { approved: true, order: credited.order, customerMessage: orderPaymentMessage(credited.order, sym) };
    } catch (err) {
      // Si el comprobante llegó a aprobarse pero no se pudo acreditar al pedido, la
      // venta igual se reporta (no-op si no quedó aprobado o el pedido ya la reportó).
      void recordSaleForMeta(companyId, { receiptId: top.id });
      console.warn("[agent] no se pudo acreditar el pago al pedido:", err instanceof Error ? err.message : err);
      return {
        approved: false,
        kind: "timing",
        customerMessage: "Estoy validando tu pago automáticamente 🙏 dame un momentito y te confirmo.",
        shouldRecheck: true,
      };
    }
  }

  // No aprobado: mismos motivos que en una venta normal, con los montos del pedido.
  state.status = "ESPERANDO_VALIDACION";
  const holders = ((config.payment?.methods ?? []) as Array<{ holder?: string }>).map((m) => m.holder ?? "").filter(Boolean);
  if (payerName && !codes.length && holders.some((h) => sameHolder(payerName, h))) {
    return {
      approved: false,
      kind: "confusion",
      customerMessage:
        "Ese es el titular de NUESTRA cuenta 🙂 (a quién le pagaste), no el tuyo. Para validar tu pago necesito el nombre del titular de TU Yape/Plin (desde donde pagaste) o que me reenvíes la captura del comprobante.",
    };
  }
  if (!payerName && !codes.length) {
    return {
      approved: false,
      kind: "needs_info",
      customerMessage:
        "¡Gracias! Para validar tu pago, dime por favor el *nombre del titular* de tu Yape o Plin (la cuenta DESDE donde hiciste el pago) 🙏",
    };
  }
  if (readAmount && !acceptsAmount(due, readAmount)) {
    const expectedText =
      due.now < due.balance - 0.005
        ? `el adelanto mínimo es ${money(due.now)} y el saldo total es ${money(due.balance)}`
        : `el saldo pendiente es ${money(due.balance)}`;
    return {
      approved: false,
      kind: "amount_mismatch",
      customerMessage: `Veo un comprobante por ${money(readAmount)}, pero para tu pedido *${due.orderCode}* ${expectedText}. ¿Me reenvías el comprobante correcto? 🙏`,
    };
  }
  return {
    approved: false,
    kind: "timing",
    customerMessage: "Estoy validando tu pago automáticamente 🙏 dame un momentito y te confirmo.",
    shouldRecheck: true,
  };
}

/** Lo que lee el modelo cuando intenta cobrar sin nada que cobrar. */
export const NO_PRODUCT_TO_CHARGE =
  "Todavía no hay un producto elegido en este chat, así que no hay monto que cobrar: NO se envió nada al cliente. Identifica primero qué producto quiere (buscar_producto con lo que pidió, o enviar_ficha si aún no se lo presentaste): eso deja el producto en foco. Después vuelve a llamar a enviar_metodos_pago. No escribas el monto ni los datos de pago a mano. Si no queda claro cuál producto quiere, pregúntaselo en una línea.";

/** ¿Es un monto que se puede cobrar? Mayor que cero y finito. Puro. */
export function chargeAmountOk(amount: number | null | undefined): boolean {
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0;
}

/**
 * Oferta ESCALONADA activa de la conversación (escrita por el scheduler al
 * enviar un recordatorio con offerPrice). Aplica si no tiene producto asociado
 * o si coincide con el producto en foco. Precio personal de ESE cliente.
 */
function activeOfferFor(
  state: ConversationState,
  productId?: string | null,
): { priceText: string; num: number } | null {
  const o = state.activeOffer;
  if (!o?.priceText) return null;
  if (o.productId && productId && o.productId !== productId) return null;
  const num = Number(String(o.priceText).replace(/[^0-9.]/g, ""));
  return Number.isFinite(num) && num > 0 ? { priceText: o.priceText, num } : null;
}

function findProductPrice(config: BotConfig, productId: string | null | undefined): string | undefined {
  if (!productId) return undefined;
  const p = config.products.find((x) => x.id === productId || x.slug === productId);
  return (p?.priceText ?? p?.price) || undefined;
}

/**
 * Empuja al outbox la multimedia de PRESENTACIÓN del producto (archivos marcados
 * `showInPresentation`), respetando el guard `mediaSentProductIds` para no
 * re-dumpearla en seguimientos. Devuelve cuántos archivos encoló. Se usa tanto
 * desde `enviar_ficha` (acople determinista ficha+media) como desde el envío BULK
 * de `enviar_multimedia`, para que el modelo no pueda "olvidar" mandar la media.
 */
/**
 * Tipo de adjunto WhatsApp para un archivo de Drive, o null si va como link: imagen,
 * video, audio y pdf como siempre; documentos/otros solo si su extensión está en el
 * catálogo de documentos (zip, xlsx, docx…). Los Google Docs nativos (sin extensión)
 * no se pueden descargar como bytes → link.
 */
function driveAttachKind(entry: Pick<DriveEntry, "isFolder" | "mimeType" | "name">): "image" | "video" | "audio" | "document" | null {
  const kind = driveFileKind(entry);
  if (kind === "imagen") return "image";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  if (kind === "pdf") return "document";
  if ((kind === "documento" || kind === "otro") && isDocumentExt(extOf(entry.name))) return "document";
  return null;
}

/**
 * ¿Se puede adjuntar este archivo de Drive por WhatsApp? Tipo soportado, formato
 * que el celular reproduce y peso bajo el tope. Si no, el motivo para el agente.
 */
function driveAttachCheck(entry: DriveEntry): { mediaKind: "image" | "video" | "audio" | "document" } | { motivo: string } {
  const kind = driveFileKind(entry);
  const mediaKind = driveAttachKind(entry);
  const max = DRIVE_ATTACH_MAX_BYTES[kind];
  if (!mediaKind || !max) return { motivo: `tipo ${kind}: no se adjunta, manda el link` };
  if (!driveMediaPlayable(entry)) return { motivo: `formato ${driveFormatLabel(entry)}: WhatsApp no lo reproduce, manda el link` };
  if (entry.size == null || entry.size > max) {
    return { motivo: `pesa ${entry.size != null ? Math.round(entry.size / 1024 / 1024) : "?"} MB (tope ${Math.round(max / 1024 / 1024)} MB): manda el link` };
  }
  return { mediaKind };
}

/** Adjuntos de Drive que este cliente ya recibió (para no repetir el mismo adjunto). */
const DRIVE_ATTACHED_MAX = 40;

/**
 * Decisión final de adjuntar: además del chequeo por nombre/peso, no repite un
 * adjunto ya enviado a este cliente (va el link) y revisa el formato REAL de
 * los mp4/3gp/m4a (un MOV con HEVC renombrado a .mp4 no abre en muchos celulares).
 */
async function driveAttachDecision(
  ctx: TurnContext,
  entry: DriveEntry,
): Promise<{ mediaKind: "image" | "video" | "audio" | "document" } | { motivo: string } | { repetido: true }> {
  const check = driveAttachCheck(entry);
  if ("motivo" in check) return check;
  const sent = Array.isArray(ctx.state.driveAttachedIds) ? ctx.state.driveAttachedIds : [];
  if (sent.includes(entry.id)) return { repetido: true };
  if (needsMediaProbe(entry.name)) {
    const probe = await probeDriveMedia(entry.id);
    if (probe.ok === false) return { motivo: `${probe.motivo}: manda el link` };
  }
  return check;
}

/** Lleva la cuenta de las muestras que salieron en este chat. */
function noteSampleSent(ctx: TurnContext): void {
  ctx.state.samplesSent = (Number(ctx.state.samplesSent) || 0) + 1;
}

function markDriveAttached(ctx: TurnContext, fileId: string): void {
  noteSampleSent(ctx);
  const sent = Array.isArray(ctx.state.driveAttachedIds) ? ctx.state.driveAttachedIds : [];
  ctx.state.driveAttachedIds = [...sent.filter((id) => id !== fileId), fileId].slice(-DRIVE_ATTACHED_MAX);
}

/** Adjunto repetido: el sistema manda el link del archivo en vez de volver a adjuntarlo. */
function pushDriveLinkInstead(ctx: TurnContext, entry: DriveEntry): void {
  noteSampleSent(ctx);
  ctx.outbox.push({ kind: "text", text: fallbackLinkText(driveViewLink(entry)) });
}

const DRIVE_REPEAT_NOTE =
  "Este archivo YA se le adjuntó antes a este cliente: no se repite el adjunto. El sistema le acaba de mandar el link del archivo en un mensaje aparte: NO lo pegues de nuevo; cierra breve.";

const DRIVE_VIDEO_PENDING_NOTE =
  "El video pesa mucho y el sistema lo está preparando: saldrá SOLO como video en cerca de un minuto (a veces dos), sin que hagas nada más. Dile al cliente en una línea que te dé un minuto que se lo estás preparando; NO digas «unos segundos» ni «ya te llega». NO pegues el link del archivo ni lo vuelvas a pedir.";

const DRIVE_VIDEO_BUSY_NOTE =
  "Ya hay un video preparándose para este cliente y saldrá SOLO en cerca de un minuto: no se prepara otro a la vez. Dile en una línea que ese ya está en camino y que le dé un minuto. NO pegues links ni lo vuelvas a pedir en este turno.";

/**
 * Video de Drive que hoy saldría como link solo por su peso, en un producto con «Enviar los
 * videos pesados como video» encendido: se adjunta el video preparado (o queda preparándose
 * y sale solo). Devuelve null cuando no aplica o no se pudo: sigue el camino de siempre.
 */
export async function driveVideoInstead(ctx: TurnContext, product: BotProduct, entry: DriveEntry, texto: unknown): Promise<{ estado: "enviado" | "preparando"; ocupado?: boolean } | null> {
  const dd = product.digitalDelivery as { driveVideoAttach?: boolean; driveClipSeconds?: number } | null | undefined;
  if (!dd?.driveVideoAttach || !isHeavyDriveVideo(entry)) return null;
  const caption = typeof texto === "string" && texto.trim() ? texto.trim().slice(0, 600) : undefined;
  if (ctx.simulate) {
    (ctx.systemNotes ??= []).push(`🎬 Se enviaría «${entry.name}» como video comprimido (en la simulación no se prepara).`);
    return { estado: "enviado" };
  }
  if (!ctx.conversationId) return null;
  const r = await requestDriveVideo({ companyId: ctx.companyId, customerId: ctx.customerId, conversationId: ctx.conversationId, entry, clipSeconds: cleanClipSeconds(dd.driveClipSeconds), clipOnly: !drivePurchased(ctx.state, product), caption });
  if (r.status === "pending") return { estado: "preparando", ...(r.busy ? { ocupado: true } : {}) };
  if (r.status === "failed") return null;
  markDriveAttached(ctx, entry.id);
  ctx.outbox.push({ kind: "media", mediaUrl: r.video.url, mediaKind: "video", caption, fileName: entry.name, fallbackLink: driveViewLink(entry) });
  return { estado: "enviado" };
}

const DRIVE_SENT_NOTE =
  "El archivo se está enviando como adjunto: NO afirmes que ya le llegó ni pegues el link en tu texto final; cierra breve. Si no se le abre, el sistema le manda el link solo.";

function pushPresentationMedia(ctx: TurnContext, product: BotProduct, kind: string = "all"): number {
  const mediaSent = Array.isArray(ctx.state.mediaSentProductIds) ? ctx.state.mediaSentProductIds : [];
  if (mediaSent.includes(product.id)) return 0;
  const files = (product.files ?? []).filter((f) => {
    if (!f.showInPresentation) return false; // fuera de la presentación: solo on-demand vía fileIds
    if (kind === "all") return true;
    if (kind === "pdf") return f.type === "pdf";
    if (kind === "document") return f.type === "pdf" || f.type === "other";
    return f.type === kind;
  });
  if (!files.length) return 0;
  for (const f of files.slice(0, 6)) {
    ctx.outbox.push({
      kind: "media",
      mediaUrl: f.url,
      mediaKind: mediaKindFor(f.type), // image|video|audio → media; pdf/other → document
      caption: f.description || undefined,
      fileName: f.originalName || undefined,
    });
  }
  ctx.state.mediaSentProductIds = [...mediaSent, product.id];
  return Math.min(files.length, 6);
}

/** Ficha customer-facing de un producto con los campos configurados (paso 3). */
function parseFichaPrice(value: unknown): number {
  if (value == null) return 0;
  const n = Number(String(value).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** Planes/modalidades (verticalData.modifierGroups) con precio ABSOLUTO = base + delta. Solo STREAMER. */
function streamerPlanLines(p: BotProduct, symbol: string = "S/", vertical: string = "STREAMER"): string[] {
  const v = (p.verticalData ?? null) as Record<string, unknown> | null;
  const allGroups = v && Array.isArray(v.modifierGroups) ? (v.modifierGroups as any[]) : [];
  // Streaming: todas sus modalidades. Otros rubros: solo el grupo "Plan" (los demás son extras).
  const groups = vertical === "STREAMER" ? allGroups : allGroups.filter((g) => /^plan(es)?$/i.test(String(g?.name ?? "").trim()));
  if (!groups.length) return [];
  const base = parseFichaPrice(p.priceText ?? p.price);
  const lines: string[] = [];
  for (const grp of groups) {
    for (const o of grp.options ?? []) {
      if (!o?.label) continue;
      lines.push(`• ${o.label} — ${symbol} ${(base + (Number(o.priceDelta) || 0)).toFixed(2)}`);
    }
  }
  return lines;
}

function renderProductFicha(p: BotProduct, vertical?: string, symbol: string = "S/"): string {
  const parts: string[] = [`*${p.name}*`];
  const desc = (p.fullDescription || p.shortDescription || "").trim();
  if (desc) parts.push(desc);
  if (p.benefits?.length) parts.push(`*Lo que logras:*\n${p.benefits.join("\n")}`);
  if (p.includes?.length) parts.push(`*Incluye:*\n${p.includes.join("\n")}`);
  if (p.bonuses?.length) parts.push(`*Bonos:*\n${p.bonuses.join("\n")}`);
  // STREAMER con varios planes: listar cada plan con su precio (en vez de un precio fijo).
  const planLines = streamerPlanLines(p, symbol, vertical ?? "");
  if (planLines.length) {
    parts.push(`📋 *Planes y precios:*\n${planLines.join("\n")}`);
  } else {
    const price = (p.priceText ?? p.price ?? "").trim();
    if (price) {
      const offer = p.offerActive ? (p.offerEndsText ? ` · 🔥 Oferta hasta ${p.offerEndsText}` : " · 🔥 En oferta") : "";
      parts.push(
        p.regularPriceText ? `💰 *${price}*  ~antes ${p.regularPriceText}~${offer}` : `💰 *${price}*${offer}`,
      );
    }
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------
// Preview de la ficha (copiloto/MCP): la MISMA secuencia que enviar_ficha
// mandaría al cliente, como dato puro (sin ctx/estado, sin enviar nada).
// Mantener en sincronía con las ramas de enviar_ficha.
// ---------------------------------------------------------------------------
/** Motivo de `ctx.turnClosed` cuando la ficha del producto trae su propio cierre. */
export const FICHA_CLOSES_TURN_REASON = "ficha enviada; el negocio configuró que el agente no agregue nada después";

export interface FichaPreviewMessage {
  tipo: "texto" | "media";
  texto?: string;
  mediaUrl?: string;
  mediaTipo?: string;
  caption?: string;
  fileName?: string;
}

export function buildFichaPreview(
  product: BotProduct,
  vertical?: string,
  symbol: string = "S/",
): { modo: string; mensajes: FichaPreviewMessage[]; notas: string[]; cierraTurno: boolean } {
  const mensajes: FichaPreviewMessage[] = [];
  const notas: string[] = [];
  const p = product as BotProduct & {
    presentationClosesTurn?: boolean;
    presentationMessage?: string | null;
    presentationMessageMediaUrl?: string | null;
    presentationMessageMediaType?: string | null;
    presentationFollowups?: { message?: string; mediaUrl?: string; mediaType?: string }[];
  };
  const presentationMessage = p.presentationMessage?.trim();
  const followups = p.presentationFollowups ?? [];

  const presentationFiles = (product.files ?? []).filter((f) => f.showInPresentation).slice(0, MAX_FILES_PER_SEND);
  const pushPresentationFiles = () => {
    for (const f of presentationFiles) {
      mensajes.push({
        tipo: "media",
        mediaUrl: f.url,
        mediaTipo: mediaKindFor(f.type),
        caption: f.description || undefined,
        fileName: f.originalName || undefined,
      });
    }
  };
  const pushFollowups = () => {
    for (const m of followups) {
      if (!m?.message && !m?.mediaUrl) continue;
      if (m.mediaUrl) {
        mensajes.push({ tipo: "media", mediaUrl: m.mediaUrl, mediaTipo: mediaKindFor(m.mediaType || ""), caption: m.message || undefined });
      } else {
        mensajes.push({ tipo: "texto", texto: m.message });
      }
    }
  };

  // STREAMER sin mensaje fijo: el AGENTE redacta la presentación en vivo.
  if (vertical === "STREAMER" && !presentationMessage) {
    pushPresentationFiles();
    pushFollowups();
    const planes = streamerPlanLines(product, symbol);
    notas.push(
      "STREAMING sin mensaje de presentación fijo: el agente REDACTA la presentación con sus palabras en cada chat (no hay texto fijo que auditar)." +
        (planes.length ? ` Incluye estos planes con precios exactos: ${planes.join(" | ")}` : ""),
    );
    if (p.presentationClosesTurn === true) {
      notas.push("La ficha con cierre propio está prendida pero NO aplica aquí: sin mensaje de presentación fijo, la presentación la redacta el agente.");
    }
    return { modo: "streamer_redaccion_libre", mensajes, notas, cierraTurno: false };
  }

  const fichaText = presentationMessage || renderProductFicha(product, vertical, symbol);
  const presMediaUrl = p.presentationMessageMediaUrl?.trim();
  if (presMediaUrl) {
    mensajes.push({
      tipo: "media",
      mediaUrl: presMediaUrl,
      mediaTipo: mediaKindFor(p.presentationMessageMediaType?.trim() || ""),
      caption: fichaText || undefined,
    });
    notas.push("La ficha viaja como UN solo mensaje: la multimedia de presentación configurada con el texto como caption.");
  } else if (fichaText) {
    mensajes.push({ tipo: "texto", texto: fichaText });
  }
  pushPresentationFiles();
  pushFollowups();

  if (presentationMessage) {
    notas.push("Mensaje de presentación FIJO configurado por el dueño: se envía tal cual (saltos de línea incluidos).");
  } else {
    notas.push("Ficha AUTO-GENERADA con los campos estructurados (nombre, descripción, beneficios, incluye, bonos y precio).");
    if (product.offerActive) {
      notas.push(
        `Oferta vigente aplicada: presenta y valida ${product.priceText ?? product.price}` +
          (product.regularPriceText ? ` con el precio normal tachado (antes ${product.regularPriceText})` : "") +
          ".",
      );
    }
  }
  if (presentationFiles.length) {
    notas.push(`Adjunta ${presentationFiles.length} archivo(s) marcados "mostrar en presentación" (máx 6).`);
  }
  const onDemand = (product.files ?? []).filter((f) => !f.showInPresentation).length;
  if (onDemand) {
    notas.push(`${onDemand} archivo(s) on-demand NO van en la presentación: el agente los envía solo si el cliente los pide.`);
  }
  const cierraTurno = p.presentationClosesTurn === true;
  if (cierraTurno) {
    notas.push("FICHA CON CIERRE PROPIO: tras estos mensajes el agente NO agrega ningún texto y responde recién cuando el cliente vuelva a escribir.");
    // Aviso (no bloquea): el último texto debería invitar a responder.
    const lastText = [...mensajes].reverse().map((m) => m.texto ?? m.caption ?? "").find((t) => t.trim()) ?? "";
    if (!lastText.includes("?")) {
      notas.push("OJO: el último texto de la ficha no termina en una pregunta. Conviene agregar el cierre al final de la ficha o como último mensaje adicional, para que el cliente sepa qué responder.");
    }
  }
  // Spintax {a|b|c}: igual que al enviar (deliver), la preview muestra UNA variante.
  const hasSpintax = mensajes.some((m) => /\{[^{}]*\|[^{}]*\}/.test(`${m.texto ?? ""}${m.caption ?? ""}`));
  for (const m of mensajes) {
    if (m.texto) m.texto = applySpintax(m.texto);
    if (m.caption) m.caption = applySpintax(m.caption);
  }
  if (hasSpintax) {
    notas.push("Los textos con variantes {a|b|c} cambian en cada envío (cada cliente recibe una combinación distinta); esta preview muestra UNA versión.");
  }
  return { modo: presentationMessage ? "mensaje_fijo" : "ficha_automatica", mensajes, notas, cierraTurno };
}

/** Productos visibles en el catálogo (excluye los marcados como secundarios). */
function catalogProducts(products: BotProduct[]): BotProduct[] {
  return products.filter((p) => (p as { showInCatalog?: boolean }).showInCatalog !== false);
}

/** Catálogo customer-facing (sin ids/alias), agrupado por categoría si existe. */
function renderCustomerCatalog(products: BotProduct[], vertical?: string, symbol: string = "S/"): string {
  const line = (p: BotProduct) => {
    let price = p.priceText ?? p.price;
    // Con varios planes (Streaming o grupo "Plan"): mostrar "desde S/{mínimo}" en vez de un precio fijo.
    if (vertical === "STREAMER" || planOptions(p.verticalData, p.priceText ?? p.price).length) {
      const lines = streamerPlanLines(p, symbol, vertical ?? "");
      if (lines.length) {
        const base = parseFichaPrice(p.priceText ?? p.price);
        const v = (p.verticalData ?? null) as Record<string, unknown> | null;
        const groups = v && Array.isArray(v.modifierGroups) ? (v.modifierGroups as any[]) : [];
        const prices = groups.flatMap((g) =>
          (g.options ?? []).map((o: any) => base + (Number(o.priceDelta) || 0)),
        );
        if (prices.length) price = `desde ${symbol} ${Math.min(...prices).toFixed(2)}`;
      }
    }
    // Trim del nombre: los espacios dentro de *...* rompen el negrita de WhatsApp
    // y se ven feos ("* *"). La descripción va en una línea aparte para que respire.
    const name = (p.name ?? "").trim();
    const desc = p.shortDescription?.trim() ? `\n${p.shortDescription.trim()}` : "";
    return `• *${name}* — ${price}${desc}`;
  };
  // Línea en blanco entre productos: se ve más limpio.
  const hasCat = products.some((p) => p.category && p.category.trim());
  if (!hasCat) return products.map(line).join("\n\n");
  const groups = new Map<string, BotProduct[]>();
  for (const p of products) {
    const c = p.category?.trim() || "Otros";
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c)!.push(p);
  }
  const sections: string[] = [];
  for (const [cat, items] of groups) sections.push(`*${cat}*\n\n${items.map(line).join("\n\n")}`);
  return sections.join("\n\n");
}

// --------------------------------------------------------------------------
// Definiciones de herramientas (schema para OpenAI)
// --------------------------------------------------------------------------
export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "buscar_producto",
      description:
        "Identifica un producto del catálogo a partir de lo que escribe el cliente (nombre, alias, número de opción o texto con errores). Devuelve la ficha para que puedas responder. Úsalo cuando el cliente mencione o pregunte por un producto.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: { query: { type: "string", description: "Texto del cliente para identificar el producto" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_ficha",
      description:
        "Envía al cliente la ficha del producto con su descripción, beneficios, qué incluye y bonos (tal como están configurados). Úsalo para PRESENTAR un producto cuando el cliente lo elige o pregunta por él, ANTES de enviar la multimedia.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: { productId: { type: "string", description: "id del producto" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_catalogo",
      description:
        "Envía al cliente el catálogo/lista de productos (agrupado por categoría). Úsalo cuando el cliente salude por primera vez, pregunte qué vendes / qué tienes, o pida ver opciones.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_multimedia",
      description:
        "Envía al cliente los archivos (imágenes, PDF, video, audio u otros) de un producto. Úsalo cuando pida fotos, una muestra, ficha o material; también cuando el cliente RE-pida un archivo que ya enviaste (reenvíaselo) o cuando su consulta se relacione con un archivo concreto: en ese caso envía SOLO ese archivo pasando su id en `fileIds`. Cada archivo y su descripción están en el catálogo del producto.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string", description: "id del producto" },
          fileIds: {
            type: "array",
            items: { type: "string" },
            description: "ids (o nombres exactos) de los archivos concretos a enviar, de la lista de multimedia del producto (hasta 12 por llamada). Úsalo para enviar SOLO el/los archivo(s) que el cliente pide o que se relacionan con su consulta; si lo pasas, se envían esos sin importar si ya se enviaron antes. Si ninguno coincide, la respuesta trae archivosDisponibles para corregir.",
          },
          kind: { type: "string", enum: ["image", "pdf", "document", "video", "audio", "all"], description: "filtra por tipo cuando NO indicas fileIds; 'document' = PDF y demás archivos (zip, Excel, Word…); 'all' envía todos" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_agencias",
      description:
        "Busca en el catálogo real de agencias de la courier del negocio por departamento, provincia, distrito, nombre o dirección, sin importar mayúsculas, tildes ni errores pequeños de tipeo. Devuelve hasta 5 agencias con id, nombre, dirección, horario y `coincidencia` (exacta | parcial | debil). Paginado: `offset` + `siguienteOffset` para ver más. Úsala cuando el cliente quiera envío por agencia o pregunte qué agencias hay en su zona: no inventes agencias ni direcciones. El `id` de la agencia que elija va en `agenciaId` al registrar el pedido.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["consulta"],
        properties: {
          consulta: { type: "string", description: "zona o nombre que dijo el cliente ('chiclayo', 'ferreñafe', 'av parra arequipa')" },
          offset: { type: "integer", minimum: 0, description: "desde qué resultado seguir (usa el siguienteOffset de la respuesta anterior)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_en_drive",
      description:
        "Busca dentro de las carpetas públicas de Google Drive que forman la ENTREGA de un producto (lo que recibe quien compra), en TODOS los niveles: archivos y subcarpetas por nombre o tema, sin importar mayúsculas, tildes, orden de palabras ni errores pequeños de tipeo. Con `busqueda` devuelve coincidencias (nombre, tipo, tamaño, ruta y link). Con `carpetaId` lista el contenido de esa carpeta (y `busqueda` filtra dentro). Paginado: `offset` + `siguienteOffset` para ver más. Las carpetas de la entrega salen SIN link si el cliente aún no compró (lo decide el sistema); los archivos sueltos sí llevan link. Copia los links tal cual del resultado.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string", description: "id del producto cuya entrega se busca" },
          busqueda: { type: "string", description: "qué busca el cliente: tema, nicho, género, artista o nombre ('daddy yankee', 'cumbia sureña', 'gatos', 'prompts')" },
          carpetaId: { type: "string", description: "id de una carpeta devuelta antes, para listar/explorar su contenido" },
          offset: { type: "integer", minimum: 0, description: "desde qué resultado seguir (usa el siguienteOffset de la respuesta anterior)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "obtener_muestra",
      description:
        "LLÁMALA SIEMPRE que el cliente pida una muestra, un adelanto o ver un archivo del producto, antes de responder: tú no decides si se puede mandar, el sistema decide qué sale (muestra propia, PDF recortado o nada). Nunca niegues una muestra ni digas que buscaste sin haberla llamado en este turno. Vía corta para 'mándame una muestra de X' / 'tienes de X?': devuelve UN solo archivo suelto (nunca una carpeta) de la entrega del producto que coincide con el tema: nombre, tipo, tamaño y link de archivo, más `coincidencia` (exacta | parcial | debil) y `puntaje` (0-1). Si el tema coincide con una carpeta, elige un archivo de dentro. Solo da por encontrado coincidencias exacta o parcial (palabras completas del tema en el nombre o la ruta); si solo hay parecido de letras (ej. 'metallica' ≈ 'medallita') responde encontrado:false con `sugerencias` (carpetas/categorías cercanas del pack) para que ofrezcas lo más parecido en vez de mandar algo que no es. Con `adjuntar=true` además lo envía por el chat como video/imagen/audio/PDF si pesa poco (tope de WhatsApp) y su formato se reproduce en WhatsApp (mp4/3gp, mp3/m4a/aac/ogg, jpg/png; prefiere esos); si no, solo devuelve el link y el motivo. Si no hay nada, lo dice: no inventes. MUESTRAS PROPIAS: si el producto tiene archivos propios a pedido (muestras subidas a la ficha) y el cliente aún no compró, primero se busca el tema ahí: si uno coincide lo envía (origen 'archivo del producto') y no toca Drive; si varios empatan devuelve `muestrasDelProducto` para que elijas con enviar_multimedia. DOCUMENTOS SIN COMPRA: de un PDF de la entrega sale solo una muestra de pocas páginas con marca de agua (nunca el archivo completo ni su link); Word, Excel, zip y otros documentos no salen antes de la compra.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "tema"],
        properties: {
          productId: { type: "string", description: "id del producto" },
          tema: { type: "string", description: "tema/nicho/género/artista que pide el cliente" },
          adjuntar: { type: "boolean", description: "true = enviarlo como adjunto por el chat (si cabe); false = solo devolver el link" },
          texto: { type: "string", description: "texto corto que acompaña al adjunto (opcional)" },
          minCoincidencia: { type: "string", enum: ["exacta", "parcial", "debil"], description: "coincidencia mínima para dar por encontrado (default parcial)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_archivo_drive",
      description:
        "Envía por el chat, como adjunto (video, imagen, audio o PDF), UN archivo encontrado con buscar_en_drive u obtener_muestra, en vez de mandar solo el link. A quien aún no compró, de un PDF de la entrega manda solo una muestra de pocas páginas con marca de agua, y Word, Excel, zip u otros documentos de la entrega no los manda. Solo archivos pequeños (video/audio hasta 16 MB, imagen 5 MB, PDF 20 MB, límite de WhatsApp) y en formatos que WhatsApp reproduce (video mp4/3gp, audio mp3/m4a/aac/ogg, imagen jpg/png); si no cumple, la tool devuelve el motivo y el link para que lo mandes. Las carpetas no se adjuntan.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "fileId"],
        properties: {
          productId: { type: "string", description: "id del producto" },
          fileId: { type: "string", description: "id del archivo (de los resultados de buscar_en_drive / obtener_muestra)" },
          texto: { type: "string", description: "texto corto que acompaña al adjunto (opcional)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agregar_carrito",
      description:
        "Agrega un producto al carrito. Úsalo cuando quiera comprar uno o varios. Para rubros con modificadores (restaurante), pasa los modificadores elegidos (tamaño, extras); el precio de la línea se ajusta con sus deltas.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string" },
          quantity: { type: "integer", minimum: 1 },
          modifiers: {
            type: "array",
            description: "Modificadores elegidos (ej. {group:'Tamaño', option:'Familiar'}). Solo si el producto los define.",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["group", "option"],
              properties: { group: { type: "string" }, option: { type: "string" } },
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_carrito",
      description: "Devuelve el contenido y total actual del carrito del cliente.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "quitar_carrito",
      description:
        "Quita un producto del carrito (o baja su cantidad con quantity). Úsala cuando el cliente cambie de opinión o quiera menos unidades; para REEMPLAZAR un producto: quita el anterior y agrega el nuevo. NUNCA digas que quitaste o cambiaste algo sin llamarla.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string" },
          quantity: { type: "integer", minimum: 1, description: "Cuántas unidades quitar. Omite para quitar el producto COMPLETO." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "vaciar_carrito",
      description: "Vacía TODO el carrito. Úsala solo cuando el cliente quiera empezar el pedido de cero.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "fijar_cantidad",
      description:
        "Deja la cantidad EXACTA de un producto en el carrito (idempotente: repetirla no duplica). Úsala para CORREGIR el carrito cuando el cliente diga cuántas unidades quiere EN TOTAL, o para ajustar un error de cantidades. quantity 0 elimina el producto.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "quantity"],
        properties: {
          productId: { type: "string" },
          quantity: { type: "integer", minimum: 0, description: "Cantidad TOTAL que debe quedar (0 = eliminar)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_metodos_pago",
      description:
        "Envía al cliente los métodos de pago y el monto a pagar (del carrito o del producto seleccionado). Úsalo SOLO cuando exprese intención clara de pagar/comprar/activar.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "validar_pago",
      description:
        "Valida automáticamente el pago del cliente buscando un comprobante recibido que coincida por el N° de operación / código del comprobante o por el nombre del titular y el monto. Devuelve si quedó APROBADO. Úsalo SOLO cuando el cliente AFIRME que ya pagó o mande su comprobante; si dice que pagará más tarde o responde un simple ok/listo, NO la llames (todavía no hay pago). Si el cliente mandó la captura (ya se leyó el N° de operación), NO necesitas el nombre: llama sin payerName. El nombre solo hace falta si el cliente NO mandó imagen, y solo si él lo ESCRIBIÓ en el chat (nunca lo inventes ni uses su nombre de perfil).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          payerName: {
            type: "string",
            description: "Opcional. Nombre del titular del Yape/Plin de DONDE pagó el cliente (no el nuestro). Omítelo si el cliente mandó la captura del comprobante.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reportar_pago",
      description:
        "Este negocio revisa los pagos A MANO (el dueño confirma cada uno). Úsala UNA vez cuando el cliente AFIRME que ya pagó o mande su comprobante: le responde al cliente, avisa al dueño con el detalle y pasa el chat a un asesor. NO valida ni aprueba nada. Si el cliente dice que pagará más tarde o responde un simple ok/listo, NO la llames. Después de llamarla deja tu texto final vacío.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "entregar_producto",
      description:
        "Entrega el/los producto(s) digital(es) comprados (envía enlace e instrucciones). Solo funciona si hay un pago APROBADO para este cliente.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "entregar_por_correo",
      description:
        "Envía POR CORREO el acceso del producto digital YA PAGADO (pago APROBADO) cuando el cliente pide recibirlo por email. Complementa a entregar_producto (la entrega por WhatsApp sigue igual). Pasa `email` si el cliente lo escribió en el chat; si lo omites se usa el correo guardado en su ficha y, si no hay ninguno, responde needsEmail (pídeselo). Solo funciona para productos con entrega por correo habilitada; NUNCA antes de que el pago esté aprobado.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          email: {
            type: "string",
            description: "Correo que escribió el cliente (tal cual). Omítelo si no lo dio en el chat.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "registrar_pedido",
      description:
        "Registra un pedido de un producto FÍSICO una vez que tienes los datos de entrega. Úsalo cuando el cliente confirme la compra de un físico y te haya dado nombre y dirección (y, si aplica, la variante elegida). Para físicos con pago anticipado, valida el pago ANTES de registrar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "customerName", "address"],
        properties: {
          productId: { type: "string" },
          customerName: { type: "string", description: "Nombre de quien recibe" },
          address: { type: "string", description: "Dirección completa de entrega" },
          reference: { type: "string", description: "Referencia o indicaciones del domicilio" },
          quantity: { type: "integer", minimum: 1 },
          variant: { type: "string", description: "Variante/opción elegida (talla, color, etc.) si aplica" },
          notes: { type: "string", description: "Notas adicionales del pedido" },
          cobro: {
            type: "string",
            enum: ["adelantado", "contra_entrega"],
            description:
              "OBLIGATORIO si el negocio deja elegir al cliente cómo pagar: lo que el cliente eligió (pago adelantado o contra entrega). En otros modos se ignora.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "registrar_pedido_carrito",
      description:
        "Registra UN pedido con todo el carrito (ej. restaurante: varios platos con sus modificadores). Úsalo cuando el cliente confirme el pedido y tengas los datos de entrega. Para pago anticipado, valida el pago ANTES.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["customerName", "address"],
        properties: {
          customerName: { type: "string", description: "Nombre de quien recibe" },
          address: { type: "string", description: "Dirección de entrega (o 'recojo en local')" },
          reference: { type: "string", description: "Referencia del domicilio" },
          notes: { type: "string", description: "Notas del pedido (ej. sin picante, tocar timbre)" },
          cobro: {
            type: "string",
            enum: ["adelantado", "contra_entrega"],
            description:
              "OBLIGATORIO si el negocio deja elegir al cliente cómo pagar: lo que el cliente eligió (pago adelantado o contra entrega). En otros modos se ignora.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agendar_servicio",
      description:
        "Agenda la CITA de un SERVICIO. Usa 'startsAt' con uno de los horarios EXACTOS que devolvió consultar_disponibilidad (la cita queda confirmada al instante). Solo si el cliente no quiere fijar hora, manda 'requestedText' con lo que dijo y un asesor coordinará. Si el cliente YA tiene una cita vigente, esta herramienta NO crea otra: usa reprogramar_cita para moverla (o 'adicional':true solo si quiere una cita MÁS).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string", description: "id del servicio" },
          startsAt: {
            type: "string",
            description: "Inicio EXACTO de la cita en ISO (copiado tal cual de consultar_disponibilidad)",
          },
          requestedText: { type: "string", description: "Solo si no hay hora exacta: lo que dijo el cliente (ej. 'sábado por la tarde')" },
          modality: { type: "string", description: "presencial | online (si aplica)" },
          notes: { type: "string", description: "Detalles o requisitos del cliente" },
          adicional: { type: "boolean", description: "true SOLO si el cliente quiere una cita ADICIONAL además de la que ya tiene vigente" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancelar_cita",
      description:
        "Cancela la cita/reserva VIGENTE del cliente (la próxima, o la del bookingCode si lo menciona). Úsala cuando el cliente pida cancelar su cita. NUNCA digas que cancelaste o solicitaste la cancelación sin haber llamado esta herramienta.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          bookingCode: { type: "string", description: "Código de la reserva (solo si el cliente lo menciona)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reprogramar_cita",
      description:
        "Mueve la cita VIGENTE del cliente a un nuevo horario. Usa 'startsAt' con un horario EXACTO que devolvió consultar_disponibilidad. NUNCA digas que cambiaste la cita sin haber llamado esta herramienta.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["startsAt"],
        properties: {
          startsAt: {
            type: "string",
            description: "Nuevo inicio EXACTO en ISO (copiado tal cual de consultar_disponibilidad)",
          },
          bookingCode: { type: "string", description: "Código de la reserva (solo si el cliente lo menciona)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "consultar_disponibilidad",
      description:
        "Devuelve los horarios LIBRES reales de un servicio AGRUPADOS POR DÍA, con el horario de atención del negocio. Pasa SIEMPRE el día y la franja que mencionó el cliente (fecha, horaDesde, horaHasta). Úsalo antes de agendar. Nunca inventes horarios ni digas que un día o franja está lleno sin haberlo consultado.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string", description: "id del servicio" },
          fecha: {
            type: "string",
            description: "Día concreto que pidió el cliente, 'YYYY-MM-DD' en hora del negocio (calcúlalo con la fecha actual del contexto: 'mañana', 'el jueves'). Omítelo si no dijo día.",
          },
          horaDesde: {
            type: "string",
            description: "Franja: hora mínima 'HH:mm' del negocio. 'a partir de las 2 pm' → '14:00'; 'en la tarde' → '12:00'. Omítelo si no la mencionó.",
          },
          horaHasta: {
            type: "string",
            description: "Franja: hora máxima 'HH:mm' del negocio (exclusiva). 'en la mañana' → '12:00'; 'antes de las 5' → '17:00'.",
          },
          desde: {
            type: "string",
            description: "Compatibilidad: fecha ISO desde la que buscar. Prefiere 'fecha'.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agendar_recordatorio",
      description:
        "Programa un mensaje de seguimiento futuro (abandono de carrito, dejado en visto, timer de oferta, post-venta).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["type", "minutes", "message"],
        properties: {
          type: { type: "string", enum: ["ABANDONED_CART", "LEFT_ON_READ", "OFFER_COUNTDOWN", "POST_SALE", "CUSTOM"] },
          minutes: { type: "integer", minimum: 1, description: "minutos desde ahora para enviarlo" },
          message: { type: "string", description: "texto del recordatorio" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "posponer_seguimiento",
      description:
        "Pospone el seguimiento automático de ESTE cliente cuando pide que lo contacten más adelante (\"lo vemos el sábado\", \"escríbeme mañana a las 4\", \"luego te aviso\") O cuando ÉL dice que va a pagar o escribir después (\"mañana te yapeo\", \"el viernes te deposito\", \"te hablo más tarde\"): úsala también en ese caso, aunque tú no prometas nada. Hasta ese momento NO le salen recordatorios; ese día se le envía `mensaje` y los recordatorios siguen desde ahí. Calcula `fecha` y `hora` a partir de la \"Fecha y hora actual\" del prompt: si dijo día y hora envía ambas; si solo dijo el día envía solo `fecha`; si solo dijo la hora envía solo `hora`; si no dijo cuándo (\"después\", \"luego\") NO envíes ninguna y se usa la espera configurada por el negocio. El día sale SOLO de lo que el cliente dijo en ESTE mensaje: si menciona una hora o un momento del día sin decir el día (\"a mediodía\", \"a las 4\", \"en la tarde\"), envía solo `hora` (será hoy si aún no pasó) y NO arrastres el día de un seguimiento que tú mismo ofreciste antes. Devuelve `programadoPara`: confírmale al cliente ese momento en tu respuesta. Si el cliente retoma la compra antes, llama con cancelar:true.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          fecha: { type: "string", description: "día en que quiere que le escriban, formato AAAA-MM-DD (zona horaria del negocio)" },
          hora: { type: "string", description: "hora de 24 h, formato HH:mm (ej. 16:00)" },
          mensaje: {
            type: "string",
            description: "texto que se le enviará ese día: breve, natural y retomando lo que conversaron (sin prometer precios ni condiciones que no estén configuradas). Obligatorio salvo con cancelar:true.",
          },
          cancelar: { type: "boolean", description: "true = quita la pausa (el cliente retomó la conversación o la compra ahora)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "derivar_humano",
      description:
        "Pausa el bot y avisa a un asesor humano. Úsalo si el cliente lo pide, si hay un problema que no puedes resolver, (si la política del negocio lo permite) cuando el cliente insiste en negociar el precio, con motivo CONSULTA cuando (si la política del negocio lo indica) no puedes responder con lo configurado, o con motivo NO_CONTACTAR cuando el cliente pide que NO le escriban más (el sistema cancela sus recordatorios y lo excluye de campañas).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["reason"],
        properties: {
          reason: { type: "string" },
          motivo: {
            type: "string",
            enum: ["NEGOCIACION", "RECLAMO", "PAGO", "CONSULTA", "NO_CONTACTAR", "OTRO"],
            description: "Categoría del traspaso. NEGOCIACION = el cliente pide rebaja/descuento. CONSULTA = preguntó algo que no puedes responder con lo configurado. NO_CONTACTAR = el cliente pide que no le escriban más / que dejen de molestarlo.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_crm",
      description:
        "Mueve al cliente a una columna PERMITIDA del CRM y/o le pone/quita etiquetas PERMITIDAS. Úsala SOLO cuando se cumpla LITERALMENTE la condición configurada para esa columna/etiqueta (sección CRM del prompt); si dudas, NO la uses. Nunca por suposición, nunca en cada mensaje. `motivo` = cita breve de lo que dijo el cliente que cumple la condición.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["motivo"],
        properties: {
          columna: { type: "string", description: "Nombre EXACTO de una columna permitida" },
          agregarEtiquetas: { type: "array", items: { type: "string" }, description: "Nombres de etiquetas permitidas a poner" },
          quitarEtiquetas: { type: "array", items: { type: "string" }, description: "Nombres de etiquetas permitidas a quitar" },
          motivo: { type: "string", description: "Qué dijo el cliente (cita breve)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agregar_a_grupo",
      description:
        "Agrega al cliente a un grupo de WhatsApp PERMITIDO del negocio. Úsala SOLO cuando se cumpla LITERALMENTE la condición configurada para ese grupo (sección GRUPOS DE WHATSAPP del prompt); si dudas, NO la uses. Una sola vez por turno. `motivo` = cita breve de lo que dijo el cliente que cumple la condición.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo", "motivo"],
        properties: {
          grupo: { type: "string", description: "Nombre EXACTO de un grupo permitido" },
          motivo: { type: "string", description: "Qué dijo el cliente (cita breve)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fijar_precio_acordado",
      description:
        "Guarda el precio MENOR al vigente que le dejas a ESTE cliente por un producto (una rebaja que tus instrucciones permiten, o aceptar lo que dice que tiene). Llámala en el MISMO turno en que le dices ese precio y ANTES de escribírselo: sin esto su pago no valida porque el sistema espera el precio normal. El cobro, el link de pago y la validación del comprobante usarán ese monto. Si responde que hay un mínimo, NO le ofrezcas menos que ese mínimo. No la uses para informar el precio normal ni una oferta que el cliente ya tiene.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          productId: { type: "string", description: "id del producto del catálogo al que aplica el precio" },
          precio: { type: "number", description: "precio final total que pagará el cliente, en número (ej. 7 o 12.5)" },
        },
        required: ["productId", "precio"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_sticker",
      description:
        "Envía al cliente UN sticker PERMITIDO del negocio (sección STICKERS del prompt). Úsala SOLO cuando se cumpla la condición configurada para ese sticker; si dudas, NO la uses. Un sticker por turno; sale después de tu mensaje de texto. No reemplaza tu respuesta: escribe igual lo que corresponda.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["numero"],
        properties: {
          numero: { type: "integer", description: "Número del sticker permitido, tal como aparece en la sección STICKERS" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_nota_de_voz",
      description:
        "Responde al cliente con UNA nota de voz con la voz del negocio. Llámala por tu cuenta cada vez que el mensaje del cliente cumpla la condición de la sección NOTAS DE VOZ del prompt (no esperes a que pida un audio). Una por turno; sale ANTES de tu mensaje de texto. En `texto` escribe lo que DIRÍAS en un audio, no lo que escribirías: con tu MISMO estilo, trato y palabras de siempre (nada formal, sin saludar otra vez), frases cortas como al hablar, pausas con comas y puntos suspensivos, sin emojis, listas, formato ni links. Todo va como se pronuncia: cifras, unidades, monedas, porcentajes, horas y siglas en palabras («150 GB» es «ciento cincuenta gigas»). Sigue la forma de hablar y la pronunciación indicada en la sección NOTAS DE VOZ del prompt. Tu texto final después de la nota es SOLO para datos que el cliente deba copiar (precio, link, número de cuenta, código); si no hay, responde SIN_RESPUESTA. Nunca anuncies la nota. Si devuelve error, responde por texto sin mencionarlo.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["texto"],
        properties: {
          texto: { type: "string", description: "Lo que se dirá en la nota de voz, escrito para ser hablado" },
        },
      },
    },
  },
];

// --------------------------------------------------------------------------
// Agenda: memoria de los horarios ofrecidos (los resultados de tools no
// sobreviven entre turnos; el cliente responde "a las 3" en el turno siguiente)
// --------------------------------------------------------------------------
const OFFERED_SLOTS_MAX = 18;

function rememberOfferedSlots(ctx: TurnContext, productId: string, dias: AvailabilityDay[]) {
  const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
  const slots = dias
    .flatMap((d) => d.horarios.map((h) => ({ startsAt: h.startsAt, label: formatSlotLabel(new Date(h.startsAt), tz) })))
    .slice(0, OFFERED_SLOTS_MAX);
  ctx.state.offeredSlots = slots.length ? { productId, at: new Date().toISOString(), slots } : null;
}

/**
 * Si el modelo manda un startsAt que no es ISO ("15:00", "27/10 15:00", "mar 27 oct, 15:00"),
 * lo resuelve contra los horarios ofrecidos en este chat. Devuelve el ISO exacto o el
 * valor original (que fallará en la validación normal si no es válido).
 */
function resolveOfferedStart(ctx: TurnContext, raw: string): string {
  if (!raw) return raw;
  const offered = ctx.state.offeredSlots?.slots ?? [];
  if (!offered.length) return raw;
  if (offered.some((s) => s.startsAt === raw)) return raw;
  const asDate = new Date(raw);
  if (!isNaN(asDate.getTime()) && /\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const exact = offered.find((s) => new Date(s.startsAt).getTime() === asDate.getTime());
    return exact ? exact.startsAt : raw;
  }
  const hm = /(\d{1,2}):(\d{2})/.exec(raw);
  if (!hm) return raw;
  const hour = `${hm[1].padStart(2, "0")}:${hm[2]}`;
  const matches = offered.filter((s) => s.label.endsWith(hour) || s.label.includes(`${hour}`));
  if (matches.length === 1) return matches[0].startsAt;
  // Varias fechas con la misma hora: intenta por día numérico ("27") presente en el texto.
  const dayNum = /\b(\d{1,2})\b(?!:)/.exec(raw.replace(hm[0], ""));
  if (dayNum) {
    const byDay = matches.filter((s) => new RegExp(`\\b${dayNum[1]}\\b`).test(s.label));
    if (byDay.length === 1) return byDay[0].startsAt;
  }
  return matches[0]?.startsAt ?? raw;
}

const CALENDAR_NOTE = " El sistema envía solo, DESPUÉS de tu mensaje, los enlaces para que el cliente agregue la cita a su calendario (Google/iPhone) y, si la cita es online con enlace configurado, el enlace de la videollamada: NO los menciones ni inventes enlaces.";
const CALENDAR_SIM_TEXT = "📅 (simulación) Aquí el cliente recibe los enlaces para agregar la cita a Google Calendar o al iPhone (y el enlace de videollamada si el servicio es online y lo tiene configurado).";

/** Encola, para después del texto final, el mensaje con los enlaces de calendario de la cita. */
function queueCalendarLinks(ctx: TurnContext, links: CalendarLinks | null | undefined, opts: { rescheduled?: boolean } = {}) {
  const text = ctx.simulate ? CALENDAR_SIM_TEXT : links ? calendarLinksMessage(links, opts) : "";
  if (!text) return;
  ctx.outboxAfter ??= [];
  // Si el modelo agenda/reprograma dos veces en el mismo turno, el cliente recibe un solo mensaje.
  if (ctx.outboxAfter.some((m) => m.kind === "text" && m.text === text)) return;
  ctx.outboxAfter.push({ kind: "text", text });
}

/** Alternativas reales agrupadas por día (para reproponer cuando un horario falló). */
async function alternativesFor(ctx: TurnContext, productId: string): Promise<AvailabilityDay[]> {
  const res = await getAvailabilityByDay(ctx.companyId, productId, { maxDays: 2, perDay: 4 });
  const dias = res.dias.length ? res.dias : (res.alternativas ?? []);
  rememberOfferedSlots(ctx, productId, dias);
  return dias;
}

// --------------------------------------------------------------------------
// Ejecutor de herramientas
// --------------------------------------------------------------------------
export async function executeTool(
  name: string,
  args: Record<string, any>,
  ctx: TurnContext,
): Promise<string> {
  // Segunda red de «Responder con el bot»: aunque el modelo (o una guardia) la nombre, no corre.
  if (ctx.answerOnly && !allowedInAnswerOnly(name)) {
    return JSON.stringify({
      ok: false,
      error: "No disponible en este turno.",
      nota: "Este chat lo atiende un asesor. Responde solo la duda del cliente; si pide esta gestión, dile que el asesor la atiende.",
    });
  }
  if (name.startsWith("accion_")) {
    const action = agentHttpActionsOf(ctx.config).find((a) => a.toolName === name);
    if (!action) return JSON.stringify({ ok: false, error: `acción no disponible: ${name}` });
    // Fuera de su alcance (otro producto u otro anuncio): no se ejecuta aunque el modelo la nombre.
    if (!actionInScope(action.scope, chatScopeOf(ctx))) {
      return JSON.stringify({ ok: false, error: "Esta acción no aplica a este chat.", nota: "No la uses aquí: corresponde a otro producto o a otra campaña. Sigue la conversación sin esa gestión." });
    }
    return runAgentHttpAction(ctx, action, args);
  }
  switch (name) {
    case "buscar_producto": {
      const product = matchProduct(String(args.query ?? ""), ctx.config.products);
      if (!product) return JSON.stringify({ found: false, hint: "No se identificó un producto. Ofrece el catálogo." });
      ctx.state.selectedProductId = product.id;
      return JSON.stringify({
        found: true,
        product: {
          id: product.id,
          name: product.name,
          price: product.priceText ?? product.price,
          regularPrice: product.regularPriceText,
          productType: product.productType,
          shortDescription: product.shortDescription,
          fullDescription: product.fullDescription,
          benefits: product.benefits,
          includes: product.includes,
          bonuses: product.bonuses,
          faqs: product.faqs,
          objections: product.objections,
          hasMedia: (product.files?.length ?? 0) > 0,
          mediaCount: product.files?.length ?? 0,
          media: (product.files ?? []).map((f, i) => ({
            id: f.id,
            posicion: i + 1,
            type: f.type,
            nombre: f.originalName ?? null,
            description: f.description ?? null,
            enPresentacion: f.showInPresentation !== false,
          })),
        },
      });
    }

    case "enviar_ficha": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      ctx.state.selectedProductId = product.id;
      // Re-enganche tras una venta cerrada: presentar un producto nuevo reabre el embudo.
      reopenFunnelIfClosed(ctx, product.id);
      const presented = Array.isArray(ctx.state.presentedProductIds) ? ctx.state.presentedProductIds : [];
      if (presented.includes(product.id)) {
        return JSON.stringify({ ok: true, alreadySent: true, nota: "Ya enviaste la ficha de este producto en esta conversación. NO la reenvíes; responde la consulta del cliente directamente con la base de conocimiento (faq, objeciones, descripción)." });
      }
      ctx.state.presentedProductIds = [...presented, product.id];
      // Marca que se presentó en ESTE turno: enviar_multimedia no debe "completar"
      // con los archivos on-demand junto a la presentación (solo si el cliente los pide después).
      ctx.presentedThisTurn = [...(ctx.presentedThisTurn ?? []), product.id];

      // Acciones al ENVIAR la info completa: mover al cliente a una pestaña del CRM
      // y/o etiquetarlo (best-effort, no rompe la presentación). Corre una sola vez
      // por producto presentado (la guarda `presented.includes` arriba ya hizo return).
      if (!ctx.simulate) {
        const ddPres = product.digitalDelivery;
        if (
          ddPres &&
          (ddPres.onPresentationCrmId ||
            (ddPres.onPresentationTagIds?.length ?? 0) > 0 ||
            (ddPres.onPresentationRemoveTagIds?.length ?? 0) > 0)
        ) {
          try {
            await applyCrmAndTagActions(ctx.companyId, ctx.customerId, {
              tagIds: ddPres.onPresentationTagIds,
              removeTagIds: ddPres.onPresentationRemoveTagIds,
              crmId: ddPres.onPresentationCrmId,
              crmColumnId: ddPres.onPresentationCrmColumnId,
            });
          } catch (err) {
            console.error("[agent] acciones CRM al presentar fallaron:", err instanceof Error ? err.message : err);
          }
        }
        // Grupo de WhatsApp «al presentar» (segundo plano, no frena la ficha).
        void autoGroupAdd(ctx.companyId, product.whatsappGroupConfig?.onPresentation, ctx.customerId, "PRESENTACION");
      }

      const fichaVertical = (ctx.config.business as { vertical?: string }).vertical;
      const presentationMessage = (product as { presentationMessage?: string | null }).presentationMessage?.trim();
      const presentationFollowups = (product as { presentationFollowups?: { message?: string; mediaUrl?: string; mediaType?: string }[] }).presentationFollowups ?? [];

      // STREAMER (sin mensaje de presentación fijo): el AGENTE redacta la presentación
      // (más natural, con emojis y espaciada). Solo adjuntamos la multimedia y le pasamos
      // los planes con precios EXACTOS para que no invente. Otros rubros: ficha determinista.
      if (fichaVertical === "STREAMER" && !presentationMessage) {
        const mediaSent = pushPresentationMedia(ctx, product);
        pushFollowupList(ctx.outbox, presentationFollowups);
        const planes = streamerPlanLines(product, symbolFor(ctx.config.business.currency));
        return JSON.stringify({
          ok: true,
          present: true,
          mediaSent,
          producto: { nombre: product.name, descripcion: product.shortDescription ?? "", planes },
          nota:
            "PRESENTA TÚ este producto al cliente, con tus palabras: claro y atractivo, con algún emoji y líneas separadas (NO lo pongas todo pegado). " +
            (planes.length ? "Incluye los planes con sus precios EXACTOS de 'planes' (no inventes ni cambies precios; no digas que es 'fijo'). " : "") +
            "Cierra con una pregunta para que elija." +
            (mediaSent ? " (Ya adjunté la multimedia; no la describas.)" : ""),
        });
      }

      // Si el dueño configuró un mensaje de presentación, se envía TAL CUAL (respeta
      // saltos de línea); si no, el bot arma la ficha con los campos estructurados.
      const fichaText = presentationMessage || renderProductFicha(product, fichaVertical, symbolFor(ctx.config.business.currency));
      // Si la info completa tiene multimedia adjunta, se envía como UN solo mensaje
      // (media con el texto como caption); si no, como texto plano (como antes).
      const presMediaUrl = (product as { presentationMessageMediaUrl?: string | null }).presentationMessageMediaUrl?.trim();
      const presMediaType = (product as { presentationMessageMediaType?: string | null }).presentationMessageMediaType?.trim();
      if (presMediaUrl) {
        ctx.outbox.push({ kind: "media", mediaUrl: presMediaUrl, mediaKind: mediaKindFor(presMediaType || ""), caption: fichaText || undefined });
      } else {
        ctx.outbox.push({ kind: "text", text: fichaText });
      }
      // Acople determinista: adjuntamos AQUÍ mismo la multimedia de presentación
      // (showInPresentation) en lugar de depender de que el modelo encadene
      // enviar_multimedia después (a veces lo omitía → la ficha llegaba sin media).
      const fichaMedia = pushPresentationMedia(ctx, product);
      // Mensajes adicionales de la info completa (texto/media), tras el principal y la media.
      pushFollowupList(ctx.outbox, presentationFollowups);
      // Ficha con cierre propio (opcional por producto): el dueño ya escribió el cierre en
      // la ficha o en sus mensajes adicionales. El turno termina aquí: no se vuelve a
      // consultar al modelo, así que no agrega texto. Responde cuando el cliente escriba.
      if ((product as { presentationClosesTurn?: boolean }).presentationClosesTurn === true) {
        ctx.turnClosed = FICHA_CLOSES_TURN_REASON;
        return JSON.stringify({
          ok: true,
          sent: true,
          mediaSent: fichaMedia,
          nota: "Ya envié la ficha con el cierre configurado por el negocio. NO agregues nada: deja tu texto final VACÍO.",
        });
      }
      return JSON.stringify({
        ok: true,
        sent: true,
        mediaSent: fichaMedia,
        nota: fichaMedia
          ? "Ya envié la ficha (descripción, beneficios, incluye, bonos, precio) Y la multimedia de presentación al cliente. NO los repitas ni describas su contenido en tu texto final; cierra con UNA frase breve preguntando si lo quiere."
          : "Ya envié la ficha (descripción, beneficios, incluye, bonos, precio) al cliente. NO la repitas en tu texto final.",
      });
    }

    case "enviar_catalogo": {
      // Solo productos visibles en catálogo (excluye los secundarios/oculto).
      const products = catalogProducts(ctx.config.products);
      if (!products.length) return JSON.stringify({ ok: false, error: "no hay productos en el catálogo" });

      // Carta/catálogo multimedia configurable (Agente IA → Catálogo):
      // text = solo lista de texto; media = solo la carta (PDF/imagen); both = carta + lista.
      const agentCfg = ctx.config.agent as {
        catalogMediaMode?: string;
        catalogMediaUrl?: string | null;
        catalogMediaType?: string | null;
        catalogMediaFileName?: string | null;
      };
      const mediaMode = agentCfg.catalogMediaUrl ? (agentCfg.catalogMediaMode ?? "text") : "text";

      if (mediaMode === "media" || mediaMode === "both") {
        ctx.outbox.push({
          kind: "media",
          mediaUrl: agentCfg.catalogMediaUrl as string,
          mediaKind: mediaKindFor(agentCfg.catalogMediaType ?? "PDF"),
          caption: `¡Hola! 👋 Aquí tienes la carta de *${ctx.config.business.name}* 📖`,
          fileName: agentCfg.catalogMediaFileName ?? undefined,
        });
      }
      if (mediaMode !== "media") {
        const body = renderCustomerCatalog(products, (ctx.config.business as { vertical?: string }).vertical, symbolFor(ctx.config.business.currency));
        const saludo =
          mediaMode === "both"
            ? `Y aquí un resumen rápido:\n\n${body}\n\n¿Cuál te llama la atención? Con gusto te cuento más 😊`
            : `¡Hola! 👋 Gracias por escribirnos a *${ctx.config.business.name}* ✨ Esto es lo que tenemos para ti:\n\n${body}\n\n¿Cuál te llama la atención? Con gusto te cuento más 😊`;
        ctx.outbox.push({ kind: "text", text: saludo });
      } else {
        ctx.outbox.push({ kind: "text", text: "¿Qué te provoca? 😋 Cuéntame y lo vamos armando." });
      }
      return JSON.stringify({ ok: true, count: products.length, sent: true, nota: "Ya envié el catálogo al cliente. NO repitas la lista en tu texto final; deja el texto vacío o cierra con una sola frase breve." });
    }

    case "enviar_multimedia": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      const allFiles = product.files ?? [];

      // Envío TARGETED: el modelo indica archivos concretos (los que el cliente
      // pide o que se relacionan con su consulta). Se envían siempre, sin guard
      // (cubre reenvíos explícitos y el "manda solo ese archivo").
      const requestedIds = Array.isArray(args.fileIds)
        ? args.fileIds.map((x: unknown) => String(x)).filter(Boolean)
        : [];
      if (requestedIds.length) {
        // Cada entrada puede ser el id, la URL o el nombre del archivo (match tolerante).
        const resolved = requestedIds.map((k) => matchProductFile(allFiles, k).match).filter((f): f is NonNullable<typeof f> => Boolean(f));
        let files = allFiles.filter((f) => resolved.includes(f));
        if (!files.length) {
          return JSON.stringify({
            ok: false,
            error: "no encontré ese archivo en el producto; elige uno de archivosDisponibles (por id o nombre) y vuelve a llamar",
            archivosDisponibles: allFiles.map((f, i) => ({ id: f.id, posicion: i + 1, type: f.type, nombre: f.originalName ?? null, description: f.description || null })),
          });
        }
        // GUARDA: si el producto se acaba de PRESENTAR en este mismo turno, NO "completar"
        // mandando los archivos on-demand (showInPresentation=false). La presentación ya envió
        // los marcados; los on-demand solo salen si el cliente los pide explícitamente en un
        // mensaje aparte (en ese turno ctx.presentedThisTurn ya no incluye el producto).
        if ((ctx.presentedThisTurn ?? []).includes(product.id)) {
          const filtered = files.filter((f) => f.showInPresentation !== false);
          if (filtered.length !== files.length) {
            files = filtered;
            if (!files.length) {
              return JSON.stringify({ ok: true, sent: 0, nota: "Esos archivos NO están marcados para la presentación inicial (son on-demand). Acabas de presentar el producto, así que NO los envíes ahora: solo mándalos si el cliente pide ESE archivo o contenido en concreto en un mensaje posterior. Cierra preguntando si quiere comprarlo o si tiene alguna duda." });
            }
          }
        }
        for (const f of files.slice(0, MAX_FILES_PER_SEND)) {
          // Un archivo «a pedido» que sale por el chat cuenta como muestra enviada.
          if (f.showInPresentation === false) noteSampleSent(ctx);
          ctx.outbox.push({
            kind: "media",
            mediaUrl: f.url,
            mediaKind: mediaKindFor(f.type), // image|video|audio → media; pdf/other → document
            caption: f.description || undefined,
            fileName: f.originalName || undefined,
          });
        }
        return JSON.stringify({ ok: true, sent: Math.min(files.length, MAX_FILES_PER_SEND), nota: "Ya reenvié el/los archivo(s) pedido(s) al cliente. NO describas su contenido en tu texto final; cierra breve o deja el texto vacío." });
      }

      // Envío BULK (presentación/info inicial): solo los archivos marcados para la
      // presentación (showInPresentation). Con guard para no re-dumpear todo en
      // cada seguimiento. Para enviar algo puntual (marcado o no), usa fileIds.
      const mediaSent = Array.isArray(ctx.state.mediaSentProductIds) ? ctx.state.mediaSentProductIds : [];
      if (mediaSent.includes(product.id)) {
        return JSON.stringify({ ok: true, alreadySent: true, nota: "Ya enviaste la multimedia de presentación de este producto. Si el cliente pide un archivo puntual o su consulta se relaciona con uno, reenvíalo con enviar_multimedia pasando su fileId en `fileIds`; si no, responde su consulta directamente sin reenviar todo." });
      }
      const sentCount = pushPresentationMedia(ctx, product, String(args.kind ?? "all"));
      if (!sentCount) return JSON.stringify({ ok: true, sent: 0, nota: "Este producto no tiene archivos marcados para la presentación inicial. No envíes multimedia ahora; si el cliente pide un archivo específico, búscalo en la lista del catálogo y mándalo con fileIds." });
      return JSON.stringify({ ok: true, sent: sentCount, nota: "Ya envié los archivos (con su texto) al cliente. NO repitas ni describas su contenido en tu texto final; cierra breve o deja el texto vacío." });
    }

    case "buscar_agencias": {
      const shipCfg = shippingOf(ctx.config);
      if (!shipCfg || !agencySearchAvailable(ctx.config)) {
        return JSON.stringify({ ok: false, error: "este negocio no tiene envío por agencia con buscador" });
      }
      const query = String(args.consulta ?? "").trim().slice(0, 120);
      if (!query) {
        return JSON.stringify({ ok: false, error: "indica consulta: la zona (departamento, provincia o distrito) o el nombre de la agencia" });
      }
      if ((ctx.agencySearchesThisTurn ?? 0) >= MAX_AGENCY_SEARCHES_PER_TURN) {
        return JSON.stringify({
          ok: false,
          error: "ya buscaste agencias varias veces en este turno: responde con lo encontrado o pide al cliente un dato más preciso (distrito o provincia)",
        });
      }
      ctx.agencySearchesThisTurn = (ctx.agencySearchesThisTurn ?? 0) + 1;
      try {
        const r = await searchAgencies({
          query,
          couriers: shipCfg.types.agencia.couriers,
          offset: Math.max(0, Number(args.offset) || 0),
          limit: 5,
        });
        return JSON.stringify({
          ok: true,
          total: r.total,
          siguienteOffset: r.siguienteOffset,
          resultados: r.results,
          nota: r.results.length
            ? `${r.total} agencia(s) coinciden${r.hayMas ? `; para ver más llama de nuevo con offset=${r.siguienteOffset}` : ""}. Copia nombre y dirección tal cual. Las de coincidencia 'debil' solo se parecen: confírmalas con el cliente. Al registrar el pedido pasa el id elegido en agenciaId.`
            : "Sin agencias para esa búsqueda. Pide al cliente el distrito o la provincia; no inventes agencias.",
        });
      } catch (err) {
        console.error("[agent] buscar_agencias falló:", (err as Error).message);
        return JSON.stringify({
          ok: false,
          error: "no se pudo consultar el catálogo de agencias ahora; si el cliente ya sabe a qué agencia quiere el envío, regístrala con agenciaTexto",
        });
      }
    }

    case "buscar_en_drive": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      if (!deliveryDriveRefs(product.digitalDelivery).length) return JSON.stringify({ ok: false, error: "la entrega de este producto no tiene links de Google Drive; responde con la ficha/FAQ" });
      // Sin palabras de relleno («a ver enséñame… de la…»): cuentan el artista y el título.
      const query = cleanDriveQuery(String(args.busqueda ?? "").trim().slice(0, 120));
      const folderId = String(args.carpetaId ?? "").trim();
      const offset = Math.max(0, Number(args.offset) || 0);
      if (!query && !folderId) return JSON.stringify({ ok: false, error: "indica busqueda (qué busca el cliente) o carpetaId (carpeta a explorar)" });
      try {
        const purchased = drivePurchased(ctx.state, product);
        const guard = purchased ? null : { blocked: blockedFolderIds(product), allowed: allowedFolderIds(product), doc: (e: DriveEntry) => documentLocked(product, e, false) };
        const view = (e: DriveEntry) => driveEntryView(e, guard);
        if (folderId) {
          const r = await browseProductFolder(driveProductOf(ctx, product), folderId, { query, offset, limit: 30 });
          if (!r.folder) return JSON.stringify({ ok: false, error: "esa carpeta no existe o ya no es pública" });
          if (r.entries.length) ctx.driveHitsThisTurn = (ctx.driveHitsThisTurn ?? 0) + r.entries.length;
          return JSON.stringify({
            ok: true,
            carpeta: view(r.folder),
            totalEnCarpeta: r.total,
            offset: r.offset,
            siguienteOffset: r.nextOffset,
            resultados: r.entries.map(view),
            nota: r.entries.length
              ? `${r.total} elemento(s) en la carpeta${r.nextOffset != null ? `; para ver más llama de nuevo con offset=${r.nextOffset}` : ""}. Copia los links tal cual.${purchased ? "" : " Las carpetas sin link son de la entrega: disponibles tras la compra (lo decide el sistema)."}`
              : "Carpeta vacía o sin coincidencias con ese filtro.",
          });
        }
        const r = await searchProductDrive(driveProductOf(ctx, product), query, { offset, limit: 12 });
        if (r.entries.length) ctx.driveHitsThisTurn = (ctx.driveHitsThisTurn ?? 0) + r.entries.length;
        for (const e of r.entries) if (!e.isFolder) (ctx.driveTurnFiles ??= []).push({ productId: product.id, id: e.id, name: e.name });
        const indiceNota = r.indice.estado === "construyendo" || r.indice.estado === "sin indice" ? " (la lista de archivos se está cargando: se buscó solo en las carpetas de arriba y falta casi todo el contenido)" : r.indice.parcial ? " (índice parcial: carpetas muy grandes)" : "";
        return JSON.stringify({
          ok: true,
          total: r.total,
          offset: r.offset,
          siguienteOffset: r.nextOffset,
          ...(r.inaccessible.length ? { sinAcceso: r.inaccessible.slice(0, 5) } : {}),
          resultados: r.entries.map(view),
          nota: r.entries.length
            ? `${r.total} coincidencia(s)${r.nextOffset != null ? `; más con offset=${r.nextOffset}. Solo ves las primeras: si el cliente pidió un tema puntual y no está en esta página, busca de nuevo con artista + título antes de decir que no existe` : ""}${indiceNota}. Los videos se mandan con enviar_archivo_drive, no pegando su link; los demás links cópialos tal cual.${purchased ? "" : " Las carpetas sin link son de la entrega: disponibles tras la compra (lo decide el sistema)."}`
            : r.indice.estado === "construyendo" || r.indice.estado === "sin indice"
              ? `Sin coincidencias${indiceNota}. Esto NO significa que no exista: NO le digas al cliente que no lo tienes ni que no aparece. Dile que lo estás revisando y que te lo pida de nuevo en un par de minutos. No inventes links ni nombres.`
              : `Sin coincidencias${indiceNota}. Prueba otra palabra (sinónimo, en inglés, nombre del artista o del género) o explora una carpeta con carpetaId; si no está, dilo con naturalidad. No inventes links ni nombres.`,
        });
      } catch (error) {
        const msg = error instanceof DriveAccessError ? error.message : error instanceof Error ? error.message : "error";
        console.warn(`[drive] buscar_en_drive falló (company=${ctx.companyId} product=${product.id}): ${msg}`);
        return JSON.stringify({ ok: false, error: "Google Drive no respondió ahora; responde con la ficha/FAQ y, si hace falta, ofrece revisarlo luego. No inventes links." });
      }
    }

    case "obtener_muestra": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      const tema = cleanDriveQuery(String(args.tema ?? "").trim().slice(0, 120));
      const samplePurchased = drivePurchased(ctx.state, product);
      // Muestras propias del producto primero: a quien no compró no se le saca la muestra
      // de la entrega si la ficha ya trae una para ese tema.
      const ownFiles = samplePurchased ? [] : onDemandFiles(product.files ?? []);
      const ownView = (f: (typeof ownFiles)[number]) => ({ id: f.id, type: f.type, nombre: f.originalName ?? null, description: f.description || null });
      const own = ownFiles.length ? pickOwnSample(ownFiles, tema) : null;
      if (own?.file) {
        pushOwnFile(ctx, own.file);
        return JSON.stringify({
          ok: true,
          encontrado: true,
          origen: "archivo del producto",
          archivo: ownView(own.file),
          enviado: true,
          nota: "Ya envié la muestra del producto al cliente. NO describas su contenido ni busques en Drive para esto; cierra breve.",
        });
      }
      if (own && !own.file) {
        return JSON.stringify({
          ok: true,
          encontrado: false,
          muestrasDelProducto: own.opciones.map(ownView),
          nota: "El producto tiene varias muestras propias y el pedido no deja claro cuál. Elige la que corresponde leyendo su description (p. ej. el grado o el tema que pidió el cliente) y envíala con enviar_multimedia fileIds=[id]. Si no sabes cuál, pregúntale al cliente. No busques en Drive para esto.",
        });
      }
      if (!deliveryDriveRefs(product.digitalDelivery).length) {
        return JSON.stringify(
          ownFiles.length
            ? { ok: true, encontrado: false, muestrasDelProducto: ownFiles.map(ownView), nota: "No hay una muestra propia de ese tema. Si alguna de estas sirve, envíala con enviar_multimedia fileIds=[id]; si no, responde con la ficha." }
            : { ok: false, error: "la entrega de este producto no tiene links de Google Drive" },
        );
      }
      if (!tema) return JSON.stringify({ ok: false, error: "indica el tema" });
      try {
        const minCoincidencia = matchLevelArg(args.minCoincidencia);
        // Sin compra: Word, Excel, zip y demás documentos de la entrega no salen como muestra.
        const pick = await pickSample(driveProductOf(ctx, product), tema, { minCoincidencia, skip: (e) => documentLocked(product, e, samplePurchased) === "otro" });
        if (!pick.file) {
          return JSON.stringify({
            ok: true,
            encontrado: false,
            coincidencia: pick.coincidencia,
            puntaje: pick.puntaje,
            sugerencias: pick.sugerencias,
            nota:
              pick.coincidencia === "debil"
                ? "Hay archivos que solo se PARECEN en las letras al tema, no son de ese tema: no los mandes como muestra. Ofrece lo más cercano de `sugerencias` (puedes revisar esas carpetas con buscar_en_drive) sin inventar."
                : "No hay archivos de ese tema en la entrega. Ofrece lo más cercano de `sugerencias` o prueba otra palabra; no inventes.",
          });
        }
        ctx.driveHitsThisTurn = (ctx.driveHitsThisTurn ?? 0) + 1;
        const purchased = samplePurchased;
        const guard = purchased ? null : { blocked: blockedFolderIds(product), allowed: allowedFolderIds(product) };
        // PDF de la entrega a quien no compró: sale solo la muestra recortada, nunca el link.
        if (documentLocked(product, pick.file, purchased) === "pdf") {
          if (args.adjuntar !== true) {
            return JSON.stringify({ ok: true, encontrado: true, coincidencia: pick.coincidencia, puntaje: pick.puntaje, archivo: describeEntry(pick.file, false), enviado: false, nota: `${DOC_PDF_NOTE}. Llama de nuevo con adjuntar=true para mandarla.` });
          }
          const r = await pushPdfSample(ctx, product, pick.file, tema, args.texto);
          return JSON.stringify({ ...pdfSampleReply(r, pick.file), coincidencia: pick.coincidencia, puntaje: pick.puntaje });
        }
        const archivo = describeEntry(pick.file, true);
        const carpeta = pick.folder ? driveEntryView(pick.folder, guard) : undefined;
        let enviado = false;
        let motivoNoAdjunto: string | undefined;
        let linkEnviado = false;
        let videoEnPreparacion = false;
        if (args.adjuntar === true) {
          const check = await driveAttachDecision(ctx, pick.file);
          const heavy = "motivo" in check ? await driveVideoInstead(ctx, product, pick.file, args.texto) : null;
          if (heavy?.estado === "enviado") enviado = true;
          else if (heavy?.estado === "preparando") videoEnPreparacion = true;
          else if ("repetido" in check) {
            pushDriveLinkInstead(ctx, pick.file);
            linkEnviado = true;
          } else if ("motivo" in check) motivoNoAdjunto = check.motivo;
          else {
            markDriveAttached(ctx, pick.file.id);
            ctx.outbox.push({
              kind: "media",
              mediaUrl: driveDownloadUrl(pick.file.id),
              mediaKind: check.mediaKind,
              caption: typeof args.texto === "string" && args.texto.trim() ? args.texto.trim().slice(0, 600) : undefined,
              fileName: pick.file.name,
              fallbackLink: driveViewLink(pick.file),
            });
            enviado = true;
          }
        }
        return JSON.stringify({
          ok: true,
          encontrado: true,
          coincidencia: pick.coincidencia,
          puntaje: pick.puntaje,
          archivo,
          ...(carpeta ? { carpeta, nota_carpeta: pick.via === "carpeta" ? "el tema coincidió con esta carpeta; el archivo es uno de dentro" : undefined } : {}),
          enviado,
          ...(linkEnviado ? { linkEnviado } : {}),
          ...(videoEnPreparacion ? { videoEnPreparacion } : {}),
          ...(motivoNoAdjunto ? { motivoNoAdjunto } : {}),
          nota: enviado
            ? DRIVE_SENT_NOTE
            : videoEnPreparacion
              ? DRIVE_VIDEO_PENDING_NOTE
            : linkEnviado
              ? DRIVE_REPEAT_NOTE
              : motivoNoAdjunto
              ? "No se adjuntó (ver motivoNoAdjunto): comparte el link del archivo tal cual."
              : "Para que el cliente lo vea, adjúntalo con enviar_archivo_drive (o llama de nuevo con adjuntar=true). Un video no se manda pegando su link: no abre bien en el celular.",
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "error";
        console.warn(`[drive] obtener_muestra falló (company=${ctx.companyId} product=${product.id}): ${msg}`);
        return JSON.stringify({ ok: false, error: "Google Drive no respondió ahora; responde con la ficha/FAQ. No inventes links." });
      }
    }

    case "enviar_archivo_drive": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      if (!deliveryDriveRefs(product.digitalDelivery).length) return JSON.stringify({ ok: false, error: "la entrega de este producto no tiene links de Google Drive" });
      const fileId = String(args.fileId ?? "").trim();
      if (!fileId) return JSON.stringify({ ok: false, error: "falta fileId" });
      try {
        const meta = await getFile(fileId);
        if (!meta) return JSON.stringify({ ok: false, error: "archivo no encontrado o ya no es público" });
        const entry: DriveEntry = {
          id: meta.id,
          name: meta.name,
          mimeType: meta.mimeType,
          size: meta.size != null && meta.size !== "" ? Number(meta.size) : null,
          isFolder: meta.mimeType === "application/vnd.google-apps.folder",
          parentId: null,
          path: meta.name,
        };
        if (entry.isFolder) {
          const purchased = drivePurchased(ctx.state, product);
          const allowed = purchased || !blockedFolderIds(product).has(entry.id);
          return JSON.stringify({ ok: false, error: "es una carpeta: no se adjunta", link: allowed ? driveViewLink(entry) : null, nota: allowed ? "compártela por link si corresponde" : "carpeta de la entrega: disponible tras la compra (lo decide el sistema)" });
        }
        // Documento de la entrega a quien no compró: del PDF sale la muestra; el resto no sale.
        const locked = documentLocked(product, entry, drivePurchased(ctx.state, product));
        if (locked === "otro") {
          (ctx.guardEvents ??= []).push("documento de la entrega no enviado: el cliente aún no compró");
          return JSON.stringify({ ok: false, error: DOC_LOCKED_NOTE, archivo: describeEntry(entry, false), nota: "No lo mandes ni pegues su link. Responde con la ficha; el archivo le llega con su compra." });
        }
        if (locked === "pdf") return JSON.stringify(pdfSampleReply(await pushPdfSample(ctx, product, entry, entry.name, args.texto), entry));
        const check = await driveAttachDecision(ctx, entry);
        if ("repetido" in check) {
          pushDriveLinkInstead(ctx, entry);
          return JSON.stringify({ ok: true, enviado: false, linkEnviado: true, archivo: describeEntry(entry, true), nota: DRIVE_REPEAT_NOTE });
        }
        if ("motivo" in check) {
          const heavy = await driveVideoInstead(ctx, product, entry, args.texto);
          if (heavy?.estado === "enviado") return JSON.stringify({ ok: true, enviado: true, archivo: describeEntry(entry, false), nota: `${DRIVE_SENT_NOTE} No lo describas de nuevo.` });
          if (heavy?.estado === "preparando") return JSON.stringify({ ok: true, enviado: false, videoEnPreparacion: true, archivo: describeEntry(entry, false), nota: heavy.ocupado ? DRIVE_VIDEO_BUSY_NOTE : DRIVE_VIDEO_PENDING_NOTE });
          return JSON.stringify({ ok: false, error: check.motivo, archivo: describeEntry(entry, true), nota: "mándalo por link" });
        }
        markDriveAttached(ctx, entry.id);
        ctx.outbox.push({
          kind: "media",
          mediaUrl: driveDownloadUrl(entry.id),
          mediaKind: check.mediaKind,
          caption: typeof args.texto === "string" && args.texto.trim() ? args.texto.trim().slice(0, 600) : undefined,
          fileName: entry.name,
          fallbackLink: driveViewLink(entry),
        });
        return JSON.stringify({ ok: true, enviado: true, archivo: describeEntry(entry, true), nota: `${DRIVE_SENT_NOTE} No lo describas de nuevo.` });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "error";
        console.warn(`[drive] enviar_archivo_drive falló (company=${ctx.companyId} file=${fileId}): ${msg}`);
        return JSON.stringify({ ok: false, error: "Google Drive no respondió ahora; manda el link si lo tienes o inténtalo luego." });
      }
    }

    case "agregar_carrito": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      // Guard anti-reventa: no agregar al carrito un producto DIGITAL ya comprado.
      const purchasedCart = Array.isArray(ctx.state.purchasedProductIds) ? ctx.state.purchasedProductIds : [];
      if (purchasedCart.includes(product.id) && product.productType !== "physical") {
        return JSON.stringify({ ok: false, error: "El cliente YA compró este producto digital; no lo agregues al carrito ni lo cobres de nuevo. Es soporte post-venta; si hay un problema con su compra usa derivar_humano." });
      }
      const qty = Math.max(1, Number(args.quantity ?? 1));
      const modifiers = Array.isArray(args.modifiers)
        ? args.modifiers
            .map((m: any) => ({ group: String(m?.group ?? ""), option: String(m?.option ?? "") }))
            .filter((m: { option: string }) => m.option)
        : undefined;
      // Stock real solo para entrega por inventario (POOL_AUTO): no agregar lo que no
      // podremos entregar. Para STATIC/MANUAL y otros rubros no aplica.
      if (!ctx.simulate && (product.digitalDelivery as { assignmentMode?: string } | null)?.assignmentMode === "POOL_AUTO") {
        const plan = modifiers?.find((m) => m.group.toLowerCase().trim() === "plan")?.option ?? null;
        const available = await countAvailable(ctx.companyId, product.id, plan);
        if (available < qty) {
          return JSON.stringify({
            ok: false,
            outOfStock: true,
            available,
            error: available === 0
              ? `Sin stock de "${product.name}"${plan ? ` (${plan})` : ""} por ahora. Ofrece otra modalidad/plataforma disponible o avisa que un asesor lo consigue; NO lo agregues al carrito.`
              : `Solo quedan ${available} de "${product.name}"${plan ? ` (${plan})` : ""}. Ajusta la cantidad u ofrece otra opción.`,
          });
        }
      }
      // Stock físico (rubro Comercial): si el negocio controla stock, no agregar
      // más de lo disponible (cantidad ya en el carrito + la nueva).
      const trackStock = (ctx.config.agent as { trackStock?: boolean }).trackStock ?? true;
      if (!ctx.simulate && trackStock && product.productType === "physical") {
        const stock = (product as { stock?: number | null }).stock;
        if (stock != null) {
          const current = await summarizeCart(ctx.companyId, ctx.customerId);
          const already = current.items
            .filter((it) => it.productId === product.id)
            .reduce((acc, it) => acc + it.quantity, 0);
          if (already + qty > stock) {
            const left = Math.max(0, stock - already);
            return JSON.stringify({
              ok: false,
              outOfStock: true,
              available: left,
              error:
                left === 0
                  ? `Sin stock de "${product.name}" por ahora. Ofrece otro producto o avisa que un asesor lo consigue; NO lo agregues.`
                  : `Solo quedan ${left} de "${product.name}". Ajusta la cantidad.`,
            });
          }
        }
      }
      // ¿El producto YA estaba en el carrito antes de esta llamada? (para avisar
      // al modelo y que se auto-corrija si no era una unidad adicional pedida).
      const before = await summarizeCart(ctx.companyId, ctx.customerId);
      const alreadyInCart = before.items.some((it) => it.productId === product.id);
      const summary = await addToCart(ctx.companyId, ctx.customerId, product.id, qty, modifiers);
      ctx.state.selectedProductId = product.id;
      // Re-enganche tras una venta cerrada: agregar un producto nuevo reabre el embudo.
      reopenFunnelIfClosed(ctx, product.id);
      const nowQty = summary.items
        .filter((it) => it.productId === product.id)
        .reduce((acc, it) => acc + it.quantity, 0);
      return JSON.stringify({
        ok: true,
        cart: summary.items.map((it) => ({
          name: it.name,
          qty: it.quantity,
          modifiers: it.modifiers.map((m) => m.option),
          lineTotal: (it.unitPrice * it.quantity).toFixed(2),
        })),
        total: summary.totalText,
        ...(alreadyInCart
          ? {
              aviso: `OJO: "${product.name}" YA estaba en el carrito; ahora hay ${nowQty} unidad(es) en total. Si el cliente NO pidió unidades adicionales, corrige AHORA con fijar_cantidad.`,
            }
          : {}),
      });
    }

    case "fijar_cantidad": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      const qty = Math.max(0, Math.floor(Number(args.quantity ?? 0)));
      const summary = await setCartQuantity(ctx.companyId, ctx.customerId, product.id, qty);
      return JSON.stringify({
        ok: true,
        items: summary.items,
        total: summary.totalText,
        nota: `Cantidad de "${product.name}" fijada en ${qty}. Este es el carrito REAL: usa estas cantidades y este total al responder.`,
      });
    }

    case "ver_carrito": {
      const summary = await summarizeCart(ctx.companyId, ctx.customerId);
      return JSON.stringify({ items: summary.items, total: summary.totalText });
    }

    case "quitar_carrito": {
      const qty = Number(args.quantity ?? 0) > 0 ? Math.floor(Number(args.quantity)) : undefined;
      const summary = await removeFromCart(ctx.companyId, ctx.customerId, String(args.productId ?? ""), qty);
      return JSON.stringify({
        ok: true,
        items: summary.items,
        total: summary.totalText,
        nota: "Este es el carrito REAL actualizado: usa ESTAS cantidades y ESTE total al responder.",
      });
    }

    case "vaciar_carrito": {
      const summary = await clearCart(ctx.companyId, ctx.customerId);
      return JSON.stringify({
        ok: true,
        items: summary.items,
        total: summary.totalText,
        nota: "Carrito vaciado. Confírmalo al cliente y ayúdalo a armar el pedido de nuevo si quiere.",
      });
    }

    case "enviar_metodos_pago": {
      const mpCfg = ctx.config.payment.mp;
      if (!ctx.config.payment.enabled || (!ctx.config.payment.methods.length && !mpCfg?.enabled)) {
        return JSON.stringify({ ok: false, error: "pagos no configurados" });
      }
      const cart = await summarizeCart(ctx.companyId, ctx.customerId);
      // Rubros de CARRITO (restaurante/comercial): nunca cobrar con el carrito
      // vacío — el fallback al selectedProduct cobraría UN solo ítem cuando el
      // cliente pidió varios (y sin que exista pedido real).
      const cartVertical =
        (ctx.config.business as { vertical?: string }).vertical === "RESTAURANT" ||
        (ctx.config.business as { vertical?: string }).vertical === "PHYSICAL_GOODS";
      // «Envíos»: primero el pedido y después el cobro; se cobra lo que toca del pedido.
      const shipCfgPay = shippingOf(ctx.config);
      let orderDue: OrderDue | null = null;
      if (shipCfgPay) {
        if (cart.items.some((it) => findProductById(ctx, it.productId)?.productType === "physical")) {
          return JSON.stringify({
            ok: false,
            error:
              "Primero registra el pedido con registrar_pedido_carrito (tipo de entrega y datos de envío): el sistema calcula el envío, el total y cuánto se cobra ahora. Después vuelve a llamar enviar_metodos_pago.",
          });
        }
        if (!cart.items.length) {
          orderDue = await orderDueOf(ctx);
          if (!orderDue) {
            return JSON.stringify({
              ok: false,
              error:
                "No hay un pedido con saldo pendiente que cobrar. Si el cliente quiere comprar, arma el carrito y registra el pedido (registrar_pedido_carrito o registrar_pedido); después se cobra.",
            });
          }
        }
      }
      // Pedido creado por una acción externa (reserva, etc.) en un negocio sin «Envíos»:
      // con el carrito vacío se cobra lo que toca de ese pedido. orderDueOf devuelve null
      // si el negocio no tiene esa opción, así que para los demás nada cambia.
      if (!shipCfgPay && !cart.items.length) orderDue = await orderDueOf(ctx);
      if (cartVertical && !cart.items.length && !orderDue) {
        return JSON.stringify({
          ok: false,
          error:
            "El carrito está VACÍO: no hay nada que cobrar. Agrega primero CADA producto que pidió el cliente con agregar_carrito (una llamada por ítem), confirma con ver_carrito y recién entonces vuelve a llamar enviar_metodos_pago.",
        });
      }
      // Guard anti-reventa: no re-cobrar un producto DIGITAL que el cliente YA compró.
      // (Un físico sí podría re-pedirse; un infoproducto ya entregado no.)
      const purchased = Array.isArray(ctx.state.purchasedProductIds) ? ctx.state.purchasedProductIds : [];
      const chargeIds = orderDue
        ? []
        : cart.productIds.length
        ? cart.productIds
        : ctx.state.selectedProductId
        ? [ctx.state.selectedProductId]
        : [];
      const newIds = chargeIds.filter((id) => !purchased.includes(id));
      if (chargeIds.length && newIds.length === 0) {
        const allDigital = chargeIds.every((id) => findProductById(ctx, id)?.productType !== "physical");
        if (allDigital) {
          return JSON.stringify({ ok: false, error: "El cliente YA compró este producto (es suyo); NO le cobres de nuevo ni le ofrezcas 'activarlo/comprarlo'. Es SOPORTE post-venta: responde su duda. Si dice que no le llegó el acceso o hay un problema con su compra, usa derivar_humano." });
        }
      }
      // Carrito vacío: cobrar el producto seleccionado SOLO si su precio es un monto claro.
      // Con PLANES el plan elegido tiene que estar en el carrito (si no se cobraría el "desde")
      // y un precio de texto ("Desde S/ 19.99 al mes") nunca se manda como monto a pagar.
      if (!orderDue && !cart.items.length && ctx.state.selectedProductId) {
        const sel = findProductById(ctx, ctx.state.selectedProductId);
        const offerSel = activeOfferFor(ctx.state, ctx.state.selectedProductId);
        if (sel && !offerSel) {
          const plans = planOptions(sel.verticalData, sel.priceText ?? sel.price);
          if (plans.length) {
            return JSON.stringify({
              ok: false,
              error: `«${sel.name}» tiene PLANES: agrega al carrito el plan que eligió el cliente (agregar_carrito con modifiers [{group:'Plan', option:'<plan>'}]) y vuelve a llamar enviar_metodos_pago. Si aún no eligió, pregúntale cuál quiere.`,
              planes: plans.map((pl) => `${pl.label}: ${pl.price.toFixed(2)}`),
            });
          }
          if (!isPlainAmount(sel.priceText ?? sel.price)) {
            return JSON.stringify({
              ok: false,
              error: `El precio de «${sel.name}» no es un monto fijo («${sel.priceText ?? sel.price}»): no lo uses como monto a cobrar. Confirma con el cliente qué va a pagar según lo configurado; si no hay un monto claro, deriva a un asesor (derivar_humano) para que lo cobre.`,
            });
          }
        }
      }
      // Sin pedido, sin carrito y sin producto en foco no hay NADA que cobrar: el mensaje
      // saldría con el total de un carrito vacío («son S/ 0.00», pasó en prod el
      // 11-dic-2026 con un anuncio cuyo texto no coincidía con ningún producto). Con un
      // solo producto en el catálogo se cobra ese; si hay varios, el modelo debe dejar
      // primero el producto en foco.
      if (!orderDue && !cart.items.length && !ctx.state.selectedProductId) {
        const only = ctx.config.products.length === 1 ? ctx.config.products[0] : null;
        if (only && isPlainAmount(only.priceText ?? only.price) && !planOptions(only.verticalData, only.priceText ?? only.price).length) {
          ctx.state.selectedProductId = only.id;
        } else {
          return JSON.stringify({ ok: false, error: NO_PRODUCT_TO_CHARGE });
        }
      }
      let amountText = cart.totalText;
      let amountNum = cart.total;
      let mpTitle = "Compra";
      if (orderDue) {
        amountNum = orderDue.now;
        amountText = `${symbolFor(ctx.config.business.currency)} ${orderDue.now.toFixed(2)}`;
        mpTitle = `Pedido ${orderDue.orderCode}`;
      } else if (!cart.items.length && ctx.state.selectedProductId) {
        const p = findProductById(ctx, ctx.state.selectedProductId);
        // Oferta escalonada (personal, activada por recordatorio) manda sobre el catálogo.
        const offer = activeOfferFor(ctx.state, ctx.state.selectedProductId);
        amountText = offer?.priceText ?? p?.priceText ?? p?.price ?? amountText;
        amountNum = offer?.num ?? parsePrice(p?.priceText ?? p?.price);
        if (p?.name) mpTitle = p.name;
      } else if (cart.items.length === 1) {
        mpTitle = cart.items[0].name;
      } else if (cart.items.length > 1) {
        mpTitle = `Pedido (${cart.items.length} productos)`;
      }

      // Última barrera: un cobro sin monto no sale nunca.
      if (!chargeAmountOk(amountNum)) {
        console.warn(`[agent] cobro sin monto bloqueado (monto=${amountNum}) convo=${ctx.conversationId}`);
        return JSON.stringify({ ok: false, error: NO_PRODUCT_TO_CHARGE });
      }

      // soloLink: el cliente pidió pagar por el link de Mercado Pago (solo si está activo en el chat).
      const soloLink = args.soloLink === true && mpChatOn(ctx.config.payment);
      // Texto de cobro compartido (métodos manuales + link MP) — ver payment-methods.ts.
      const { text, mpLinkIncluded, mpLinkAvailable } = await composePaymentMethodsMessage({
        companyId: ctx.companyId,
        conversationId: ctx.conversationId,
        payment: ctx.config.payment,
        state: ctx.state,
        amountNum,
        amountText,
        currency: ctx.config.business.currency,
        title: mpTitle,
        productIds: newIds.length ? newIds : chargeIds,
        simulate: ctx.simulate,
        mpLink: soloLink ? "only" : "auto",
        timezone: (ctx.config.business as { timezone?: string }).timezone,
        ...(orderDue
          ? {
              head: orderChargeHead(orderDue, symbolFor(ctx.config.business.currency)),
              orderId: orderDue.orderId === "sim" ? undefined : orderDue.orderId,
            }
          : {}),
        charge: await chargeInfoFor(ctx, orderDue, amountText),
      });
      // Sin link no hay nada que enviar: que el agente no lo prometa.
      if (soloLink && !text) {
        return JSON.stringify({
          ok: false,
          error:
            "No se pudo generar el link de pago de Mercado Pago en este momento. NO le digas al cliente que se lo enviaste ni lo prometas. " +
            (ctx.config.payment.methods.length
              ? "Ofrécele los métodos manuales (enviar_metodos_pago sin soloLink) o, si no le sirven, deriva a un asesor (derivar_humano)."
              : "Deriva a un asesor (derivar_humano) para que coordine el pago."),
        });
      }
      if (!soloLink && !ctx.simulate && !ctx.config.payment.methods.length && !mpLinkIncluded) {
        return JSON.stringify({
          ok: false,
          error:
            "No se pudo generar el link de pago (es el único medio de pago del negocio). NO le digas al cliente que se lo enviaste; deriva a un asesor (derivar_humano) para que coordine el pago.",
        });
      }
      const mpLine = mpLinkIncluded ? "x" : "";
      ctx.outbox.push({ kind: "text", text });
      if (mpLinkIncluded) ctx.mpLinkSentThisTurn = true;
      ctx.state.status = "ESPERANDO_PAGO";
      ctx.state.lastPaymentPromptAt = new Date().toISOString();
      // El cliente retomó la compra: la pausa de seguimiento que pidió antes ya no aplica
      // (salvo que la haya pedido en este mismo turno: "pásame el Yape, pago el sábado").
      if (!ctx.postponedThisTurn) ctx.state.followupPostponed = null;

      // Acciones CRM "cliente caliente" configuradas por producto: al enviar los
      // métodos de pago, mover al cliente de pestaña y/o etiquetar/quitar etiquetas
      // (best-effort, no rompe el cobro).
      if (!ctx.simulate) {
        for (const pid of Array.from(new Set(chargeIds))) {
          const ddPay = findProductById(ctx, pid)?.digitalDelivery;
          if (
            ddPay &&
            (ddPay.onPaymentCrmId ||
              (ddPay.onPaymentTagIds?.length ?? 0) > 0 ||
              (ddPay.onPaymentRemoveTagIds?.length ?? 0) > 0)
          ) {
            try {
              await applyCrmAndTagActions(ctx.companyId, ctx.customerId, {
                tagIds: ddPay.onPaymentTagIds,
                removeTagIds: ddPay.onPaymentRemoveTagIds,
                crmId: ddPay.onPaymentCrmId,
                crmColumnId: ddPay.onPaymentCrmColumnId,
              });
            } catch (err) {
              console.error("[agent] acciones CRM al cobrar fallaron:", err instanceof Error ? err.message : err);
            }
          }
          // Grupo de WhatsApp «al enviar los métodos de pago» (segundo plano).
          void autoGroupAdd(ctx.companyId, findProductById(ctx, pid)?.whatsappGroupConfig?.onPayment, ctx.customerId, "COBRO");
        }
      }

      if (soloLink) {
        return JSON.stringify({
          ok: true,
          amount: amountText,
          sent: true,
          mercadoPagoLink: true,
          nota:
            "Ya envié al cliente el monto y el link de pago de Mercado Pago. Deja tu texto final VACÍO: NO repitas el monto ni el link. La confirmación y la entrega por ese medio son AUTOMÁTICAS: no le pidas comprobante. Solo escribe algo si el cliente hizo una pregunta concreta que ese mensaje no responde (en UNA línea).",
        });
      }
      const linkOnRequest = mpLinkAvailable && !mpLinkIncluded;
      return JSON.stringify({
        ok: true,
        amount: amountText,
        sent: true,
        mercadoPagoLink: Boolean(mpLine),
        ...(linkOnRequest ? { linkMercadoPagoDisponible: true } : {}),
        nota:
          "Ya envié el monto y los métodos de pago al cliente (con la instrucción de mandar el comprobante). Deja tu texto final VACÍO: NO repitas el monto, los métodos ni 'envíame el comprobante'. Solo escribe algo si el cliente hizo una pregunta concreta que el mensaje de cobro no responde (y contéstala en UNA línea)." +
          (mpLine
            ? " Si el cliente paga por el link de Mercado Pago, la confirmación y la entrega son AUTOMÁTICAS: no le pidas comprobante por ese medio."
            : "") +
          (linkOnRequest
            ? " El link de pago de Mercado Pago (tarjeta y otros medios) NO se envió en este mensaje: está disponible con enviar_metodos_pago soloLink:true si el cliente lo pide."
            : ""),
      });
    }

    case "reportar_pago": {
      if (!ownerReviewsPayments(ctx.config.payment)) {
        return JSON.stringify({ ok: false, error: "Este negocio valida los pagos automáticamente: usa validar_pago." });
      }
      const res = await reportPaymentForReview(ctx);
      return JSON.stringify({ ok: true, reportado: res.reported, note: res.note });
    }

    case "validar_pago": {
      if (ownerReviewsPayments(ctx.config.payment)) {
        return JSON.stringify({ ok: false, error: "Este negocio revisa los pagos a mano: no valides. Si el cliente afirma que pagó o mandó su comprobante, llama a reportar_pago." });
      }
      // ¿Hay un comprobante con datos leídos por visión? (monto/op/código). Se usa
      // en la guarda de secuencia y en la de "nada con qué validar".
      const lastReceipt = ctx.state.lastReceipt;
      const hasReceiptData = !!(
        lastReceipt &&
        (lastReceipt.operationNumber || lastReceipt.amountText || lastReceipt.securityCode)
      );

      // Recompra en un chat ya cerrado (repurchase.ts): llegó otra captura. Si no se
      // puede saber qué producto pagó, no se confirma a ciegas: lo ve un asesor.
      if (ctx.state.saleReopenedAt && ctx.state.saleReopenedAt === lastReceipt?.at) {
        const ev = "compra nueva: el chat ya tenía una venta cerrada y llegó otro comprobante";
        if (!(ctx.guardEvents ??= []).includes(ev)) ctx.guardEvents.push(ev);
      }
      if (!ctx.simulate && repurchaseNeedsHuman(ctx.state)) {
        ctx.state.repurchaseUnknownAt = null;
        markHandoff(ctx, "HUMAN[PAGO]: el cliente ya había comprado y envió un comprobante nuevo; no se pudo saber qué producto pagó");
        ctx.outbox.push({
          kind: "text",
          text: "Recibí tu comprobante 🙏 Un asesor confirma tu pago y te envía tu acceso en un momentito.",
        });
        ctx.turnClosed = "pago nuevo de un cliente que ya compró, derivado a un asesor; el cliente ya tiene el aviso";
        return JSON.stringify({ ok: true, approved: false, derived: true, note: "Pago nuevo de un cliente que ya había comprado: quedó derivado a un asesor porque no se sabe qué producto pagó. NO lo des por confirmado ni entregues. Deja tu texto final vacío." });
      }

      // Guard de secuencia: no se puede validar si nunca se enviaron los métodos de
      // pago al cliente (no tendría cómo pagar). EXCEPCIÓN: con un comprobante real
      // y fresco, el cliente evidentemente ya tenía los datos y pagó por su cuenta
      // (cliente recurrente, o el dato salió en texto libre): se habilita el contexto
      // de pago implícitamente y se valida normal. La frescura evita que un
      // lastReceipt viejo (no se limpia) habilite esto en estados raros.
      if (!ctx.state.lastPaymentPromptAt) {
        const receiptFresh =
          hasReceiptData &&
          !!lastReceipt?.at &&
          Date.now() - new Date(lastReceipt.at).getTime() < 30 * 60 * 1000;
        if (!receiptFresh) {
          return JSON.stringify({
            ok: false,
            error: "Aún no enviaste los métodos de pago al cliente. Usa primero enviar_metodos_pago; recién cuando el cliente diga que pagó, valida con el N° de operación del comprobante o el nombre del titular.",
          });
        }
        ctx.state.lastPaymentPromptAt = new Date().toISOString();
      }

      // «Envíos»: el pago se valida contra el pedido registrado (adelanto o saldo).
      const dueVp = await orderDueOf(ctx, { forPayment: true });
      const symVp = symbolFor(ctx.config.business.currency);
      const ambiguousVp = payAmbiguity.get(ctx);
      if (ambiguousVp && !dueVp) {
        // Más de un pedido posible y ninguna señal clara: no se acredita a ciegas.
        markHandoff(ctx, `HUMAN[PAGO]: el cliente pagó y tiene más de un pedido posible (${candidatesText(ambiguousVp, symVp)}); elige a cuál corresponde`);
        return JSON.stringify({
          ok: false,
          approved: false,
          note: "El cliente tiene más de un pedido al que podría corresponder este pago y no se puede saber cuál: NO lo des por confirmado. Ya quedó derivado a una persona, que lo confirma en breve. Díselo al cliente en una línea y no vuelvas a llamar a validar_pago.",
        });
      }
      if (shippingOf(ctx.config) && !dueVp && ctx.state.status !== "PAGADO" && ctx.state.status !== "ENTREGADO") {
        const cartShip = await summarizeCart(ctx.companyId, ctx.customerId);
        const physicalCtx = cartShip.items.length
          ? cartShip.items.some((it) => findProductById(ctx, it.productId)?.productType === "physical")
          : !!ctx.state.selectedProductId && findProductById(ctx, ctx.state.selectedProductId)?.productType === "physical";
        if (physicalCtx) {
          return JSON.stringify({
            ok: false,
            error:
              "Todavía no hay un pedido registrado al que aplicar este pago. Registra primero el pedido (registrar_pedido_carrito o registrar_pedido, con el tipo de entrega y los datos de envío) y vuelve a llamar validar_pago: el comprobante ya quedó guardado, no se lo pidas de nuevo al cliente.",
          });
        }
      }
      if (ctx.simulate && dueVp && ctx.state.simOrder) {
        const sim = ctx.state.simOrder;
        const readSim = parseAmountNumber(ctx.state.lastReceipt?.amountText);
        const paidNow = readSim && acceptsAmount(dueVp, readSim) ? readSim : dueVp.now;
        sim.paid = Math.round((sim.paid + paidNow) * 100) / 100;
        const balanceSim = Math.max(0, Math.round((sim.total - sim.paid) * 100) / 100);
        const full = balanceSim <= 0.005;
        sim.status = full ? "PAGADO" : "PEDIDO_REGISTRADO";
        ctx.state.status = full ? "PAGADO" : "PEDIDO_REGISTRADO";
        ctx.state.lastReceipt = null;
        clearMpLinkState(ctx.state);
        return JSON.stringify({
          ok: true,
          approved: true,
          pedido: sim.orderCode,
          pagado: `${symVp} ${sim.paid.toFixed(2)}`,
          saldo: `${symVp} ${balanceSim.toFixed(2)}`,
          note: full
            ? "(simulación) Pago aprobado: el pedido quedó pagado por completo. Confírmaselo al cliente; no hay nada que entregar por chat."
            : "(simulación) Pago aprobado y acreditado al pedido. Confirma al cliente lo recibido y el saldo pendiente tal como vienen aquí.",
        });
      }

      // SIMULACIÓN: no tocar PaymentReceipt reales; aprobar de frente.
      if (ctx.simulate) {
        const cartSim = await summarizeCart(ctx.companyId, ctx.customerId);
        // Capturar el combo ANTES de cerrar el carrito: entregar_producto (sim) lee de aquí
        // (si no, summarizeCart devolvería vacío y se perdería todo menos el último producto).
        ctx.state.pendingDeliveryProductIds = cartSim.productIds.length
          ? cartSim.productIds
          : ctx.state.selectedProductId
          ? [ctx.state.selectedProductId]
          : [];
        if (cartSim.items.length) await checkoutCart(ctx.companyId, ctx.customerId, cartSim.totalText);
        ctx.state.status = "PAGADO";
        ctx.state.activeOffer = null;
        clearMpLinkState(ctx.state);
        return JSON.stringify({ ok: true, approved: true, note: "(simulación) Pago aprobado. Ahora entrega el producto con entregar_producto." });
      }

      // La llave es el CÓDIGO DE SEGURIDAD (solo Yape→Yape); ValidPay lo manda como
      // "Nombre (cód: xxx)". En otros casos no hay código → se valida por nombre.
      const codes = [ctx.state.lastReceipt?.securityCode]
        .map((c) => (c ?? "").trim())
        .filter(Boolean) as string[];
      // Si la captura trae código, validamos SOLO por el código e IGNORAMOS el texto
      // que el cliente haya mandado (ej. "Mio personal"): ese texto no es un nombre de
      // titular útil y solo ensucia las ramas de confusión/intentos. Sin código (Plin)
      // sí usamos el nombre que el cliente dé.
      let payerName = codes.length ? "" : String(args.payerName ?? "").trim();

      // GUARDA anti-nombre-inventado: sin comprobante leído, el nombre del titular
      // solo sirve si el CLIENTE realmente lo escribió en el chat. El modelo a veces
      // lo inventa (el nombre del perfil, o un "listo/ok" tomado como nombre) y un
      // nombre inventado se salta la guarda de abajo → rama timing → recheck a +60s →
      // derivación a humano por un pago que nunca existió. Se exige que algún token
      // del nombre (≥3 letras y que no sea muletilla del flujo de pago) aparezca en
      // los últimos mensajes del cliente.
      if (!hasReceiptData && payerName) {
        const recent = await prisma.conversationMessage.findMany({
          where: { conversationId: ctx.conversationId, role: "USER" },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { message: true },
        });
        const haystack = looseNameNorm(recent.map((m) => m.message ?? "").join(" "));
        const tokens = looseNameNorm(payerName)
          .split(" ")
          .filter((t) => t.length >= 3 && !PAYMENT_FILLER_WORDS.has(t));
        if (!tokens.length || !tokens.some((t) => haystack.includes(t))) payerName = "";
      }

      // GUARDA: no hay con qué validar. Si NO hay un comprobante con datos leídos
      // (monto/op/código) NI el cliente dio nombre/código, el modelo está intentando
      // validar sin que haya pago real (típico: el cliente mandó una imagen que NO es
      // comprobante estando en contexto de pago). NO le pidas el titular en automático
      // (eso confunde y mete en bucle); deja que el agente decida por contexto.
      if (!hasReceiptData && !payerName && !codes.length) {
        return JSON.stringify({
          ok: false,
          error:
            "El cliente todavía no envió un comprobante de pago ni un nombre de titular escrito por él: NO hay ningún pago que validar. " +
            "PROHIBIDO decirle que estás validando, verificando o confirmando su pago (no es cierto y quedarías mal al no confirmarle nunca). NO le pidas automáticamente el nombre del titular. " +
            "Si envió una imagen que NO es un comprobante, conversa normal sobre ella según el contexto de la conversación. " +
            "Si dice que YA pagó, pídele con naturalidad que te mande la CAPTURA del comprobante (o, si paga por Plin, el nombre del titular de su Yape/Plin). " +
            "Si dice que pagará MÁS TARDE, respóndele natural en una línea y queda atento a su pago.",
        });
      }

      // Monto esperado (para el match y el recheck).
      const cartVp = await summarizeCart(ctx.companyId, ctx.customerId);
      let expectedVp: number | undefined = cartVp.total > 0 ? cartVp.total : undefined;
      if (expectedVp === undefined && ctx.state.selectedProductId) {
        const p = findProductById(ctx, ctx.state.selectedProductId);
        const offer = activeOfferFor(ctx.state, ctx.state.selectedProductId);
        const n = offer?.num ?? Number(String(p?.price ?? "").replace(/[^0-9.]/g, ""));
        if (Number.isFinite(n) && n > 0) expectedVp = n;
      }
      if (dueVp) expectedVp = dueVp.now;

      const result = await tryApprovePayment({
        companyId: ctx.companyId,
        customerId: ctx.customerId,
        conversationId: ctx.conversationId,
        customerPhone: ctx.customerPhone,
        config: ctx.config,
        state: ctx.state,
        payerName: payerName || undefined,
        codes,
        expected: expectedVp,
        deliver: false, // el modelo entrega con entregar_producto
        orderDue: dueVp,
      });

      if (result.approved && result.order) {
        const o = result.order;
        const m = (n: number) => `${symVp} ${n.toFixed(2)}`;
        ctx.adminNotices.push(
          `💰 Pago de ${m(o.amount)} validado para el pedido ${o.orderCode} (${ctx.customerPhone}). ` +
            (o.fullyPaid ? "Pedido pagado por completo." : `Pagado ${m(o.paid)} de ${m(o.total)} · saldo ${m(o.balance)}.`),
        );
        return JSON.stringify({
          ok: true,
          approved: true,
          pedido: o.orderCode,
          recibido: m(o.amount),
          pagado: m(o.paid),
          saldo: m(o.balance),
          note: o.fullyPaid
            ? "Pago aprobado: el pedido quedó pagado por completo. Confírmaselo al cliente; no hay nada que entregar por chat (NO llames entregar_producto)."
            : "Pago aprobado y acreditado al pedido. Confirma al cliente lo recibido y el saldo pendiente tal como vienen aquí (NO llames entregar_producto).",
        });
      }
      if (result.approved) {
        if (result.kind === "already") {
          if (result.customerMessage) ctx.outbox.push({ kind: "text", text: result.customerMessage });
          ctx.turnClosed = "el pago ya estaba confirmado, el cliente ya tiene el aviso";
          return JSON.stringify({ ok: true, approved: true, note: "El pago ya estaba confirmado. NO vuelvas a entregar ni a validar. Ya le avisé al cliente; deja tu texto final vacío." });
        }
        return JSON.stringify({
          ok: true,
          approved: true,
          note: ctx.state.pendingDeliveryEmail
            ? `Pago aprobado. Entrega el producto con entregar_producto y LUEGO llama entregar_por_correo con email "${ctx.state.pendingDeliveryEmail}" (el cliente pidió recibirlo también por correo).`
            : "Pago aprobado. Ahora entrega el producto con entregar_producto.",
        });
      }

      // Pago de más que no calza con ningún monto conocido: no se aprueba solo. Queda en
      // revisión para el dueño (mismo camino que «La reviso yo»).
      if (result.kind === "review") {
        const rep = await reportPaymentForReview(ctx);
        return JSON.stringify({ ok: true, approved: false, kind: "review", note: rep.note });
      }

      // TIMING (hay un dato pero el comprobante aún no entró): reintento en 2º plano
      // a +60s; si no aparece, el worker deriva a un asesor. Mensaje tranquilizador.
      if (result.kind === "timing") {
        if (result.customerMessage) {
          // Si dejó su correo, que sepa que también le llegará ahí apenas se confirme.
          const pendingEmail = ctx.state.pendingDeliveryEmail;
          ctx.outbox.push({
            kind: "text",
            text: pendingEmail ? `${result.customerMessage} Apenas lo confirme, te envío el acceso también a ${pendingEmail} ✉️` : result.customerMessage,
          });
        }
        const recheckedRecently =
          ctx.state.pendingRecheckAt &&
          Date.now() - new Date(ctx.state.pendingRecheckAt).getTime() < 3 * 60 * 1000;
        if (!recheckedRecently) {
          await schedulePaymentRecheck({
            companyId: ctx.companyId,
            customerId: ctx.customerId,
            conversationId: ctx.conversationId,
            sendAt: new Date(Date.now() + 60 * 1000),
            payerName: payerName || undefined,
            expectedAmount: expectedVp,
            operationCode: codes[0],
            customerPhone: ctx.customerPhone,
            receiptMediaUrl: ctx.state.lastReceipt?.mediaUrl ?? undefined,
          });
          ctx.state.pendingRecheckAt = new Date().toISOString();
        }
        ctx.turnClosed = "pago en validación, el cliente ya tiene la respuesta";
        return JSON.stringify({ ok: true, approved: false, kind: "timing", note: "Ya le respondí al cliente (estoy validando). NO agregues texto ni apruebes; deja tu texto final vacío." });
      }

      // FALTA DATO (confusión / sin nombre / monto distinto): pedir el dato al
      // cliente, pero SIN insistir mucho — tras 3 intentos sin lograrlo, derivar a
      // un asesor (no hacer dar vueltas al cliente).
      const attempts = (Number(ctx.state.paymentAttempts) || 0) + 1;
      ctx.state.paymentAttempts = attempts;
      // El mismo pedido de dato no se repite seguido (pasó en prod: «dime el nombre del
      // titular» tres veces): si toca repetirlo, se deriva al asesor de una vez.
      const lastAsk = ctx.state.lastValidationAsk;
      const repeated =
        !!result.kind && lastAsk?.kind === result.kind && Date.now() - new Date(lastAsk.at).getTime() < 30 * 60_000;
      ctx.state.lastValidationAsk = result.kind ? { kind: result.kind, at: new Date().toISOString() } : null;
      if (attempts >= 3 || repeated) {
        markHandoff(
          ctx,
          `HUMAN[PAGO]: no se pudo validar el pago automáticamente (${repeated && attempts < 3 ? "el cliente no dio el dato pedido" : "3 intentos"})`,
        );
        ctx.state.paymentAttempts = 0;
        ctx.state.lastValidationAsk = null;
        ctx.outbox.push({
          kind: "text",
          text: "Voy a pasar tu caso a un asesor para validar tu pago cuanto antes 🙏 En un momentito te confirma. ¡Gracias por tu paciencia!",
        });
        ctx.turnClosed = "pago derivado a un asesor, el cliente ya tiene el aviso";
        return JSON.stringify({ ok: true, approved: false, derived: true, note: "Derivado a un asesor: no se pudo validar el pago. Deja tu texto final vacío." });
      }
      if (result.customerMessage) ctx.outbox.push({ kind: "text", text: result.customerMessage });
      ctx.turnClosed = "ya se le pidió al cliente el dato para validar el pago";
      return JSON.stringify({ ok: true, approved: false, kind: result.kind, note: "Ya le respondí al cliente pidiéndole el dato para validar. NO agregues texto ni apruebes; deja tu texto final vacío." });
    }

    case "entregar_producto": {
      let approvedReceiptId: string | null = null;
      // Idempotencia: si ya se entregó (p.ej. la auto-validación de la imagen ya
      // entregó), no volver a enviar el acceso.
      // No se reenvía, pero tampoco se responde «éxito»: en este turno NO salió nada.
      // (Pasó en prod: el bot insistió siete veces «ya se te envió» a un cliente que
      // había pagado otra compra y no había recibido nada.)
      if (!ctx.simulate && ctx.state.status === "ENTREGADO") {
        const empties = noteEmptyDelivery(ctx.state);
        const last = ctx.state.lastDeliveryAt
          ? ` La última entrega de este chat fue el ${new Date(ctx.state.lastDeliveryAt).toLocaleString("es-PE", { timeZone: ctx.config.business.timezone || "America/Lima", dateStyle: "short", timeStyle: "short" })}.`
          : "";
        if (empties >= 2) {
          markHandoff(ctx, "HUMAN[RECLAMO]: el cliente insiste en que no recibió su acceso y no hay ninguna entrega pendiente que enviar");
          ctx.state.emptyDeliveries = null;
          ctx.outbox.push({ kind: "text", text: "Voy a pasar tu caso a un asesor para revisarlo ahora mismo 🙏 En un momentito te escribe." });
          ctx.turnClosed = "reclamo de entrega derivado a un asesor, el cliente ya tiene el aviso";
          return JSON.stringify({ ok: false, sent: 0, derived: true, note: "No se envió nada: no hay una entrega pendiente. Ya derivé el chat a un asesor y le avisé al cliente. Deja tu texto final vacío." });
        }
        return JSON.stringify({
          ok: false,
          sent: 0,
          error:
            "NO se envió NADA en este turno: no hay ninguna venta aprobada pendiente de entregar en este chat." +
            last +
            " PROHIBIDO decirle al cliente que «ya se le envió» o «revisa arriba» si tú no ves el acceso en el historial de ESTA compra. " +
            "Si el cliente pagó otra compra, pídele la captura del comprobante para validarla. " +
            "Si dice que no le llegó su acceso, llama a derivar_humano (motivo RECLAMO) en vez de insistir.",
        });
      }
      // En SIMULACIÓN no hay PaymentReceipt real: entregar según carrito/seleccionado.
      let ids: string[];
      if (ctx.simulate) {
        // Preferir el combo capturado al validar el pago (el carrito ya se cerró en sim).
        const pending = ctx.state.pendingDeliveryProductIds ?? [];
        const cartSim = await summarizeCart(ctx.companyId, ctx.customerId);
        ids = pending.length
          ? pending
          : cartSim.productIds.length
          ? cartSim.productIds
          : ctx.state.selectedProductId
          ? [ctx.state.selectedProductId]
          : [];
        ctx.state.pendingDeliveryProductIds = [];
        if (!ids.length) {
          return JSON.stringify({ ok: false, error: "(simulación) No hay un producto seleccionado para entregar." });
        }
      } else {
        // Verificar que exista un pago aprobado reciente para este cliente
        // El pago de ESTE chat (cada línea es independiente), no «el último del cliente».
        const chatReceiptId = await findChatApprovedReceiptId(ctx.companyId, ctx.customerId, ctx.conversationId, ctx.state);
        const approved = chatReceiptId
          ? await prisma.paymentReceipt.findFirst({
              where: { id: chatReceiptId, companyId: ctx.companyId, status: "APROBADO" },
              select: { id: true, productIds: true, productId: true },
            })
          : null;
        if (!approved) {
          return JSON.stringify({ ok: false, error: "No hay un pago aprobado para este cliente. No entregues nada todavía." });
        }
        approvedReceiptId = approved.id;
        noteChatReceipt(ctx.state, approved.id);
        ids = approved.productIds?.length
          ? approved.productIds
          : approved.productId
          ? [approved.productId]
          : ctx.state.selectedProductId
          ? [ctx.state.selectedProductId]
          : [];
      }

      const cartForPlan = await summarizeCart(ctx.companyId, ctx.customerId);
      const del = await assignAndBuildDelivery(ctx.config, ids, {
        companyId: ctx.companyId,
        customerId: ctx.customerId,
        conversationId: ctx.conversationId,
        planByProduct: planByProductFromCart(cartForPlan),
        simulate: ctx.simulate,
        receiptId: approvedReceiptId,
      });
      const { delivered, offeredCatalog, offeredStore, shouldPauseHuman, manualNeeded, outOfStock } = del;
      ctx.outbox.push(...del.outbox);
      // La invitación a la tienda cierra la secuencia (el modelo deja su texto vacío).
      if (del.storeInvite) ctx.outbox.push(del.storeInvite);
      // Aclaración en el simulador: la credencial mostrada es una vista previa real del
      // inventario, pero NO se consumió stock (en real sí se asigna y baja el stock).
      if (
        ctx.simulate &&
        delivered.length &&
        ids.some((id) => (findProductById(ctx, id)?.digitalDelivery as { assignmentMode?: string } | null)?.assignmentMode === "POOL_AUTO")
      ) {
        ctx.adminNotices.push(
          "🔎 (Simulación) Mostré una credencial REAL de tu inventario como vista previa; NO se consumió stock. En real, esa cuenta se asigna al cliente y el stock baja.",
        );
      }
      const offeredCrossSell = Boolean(del.offeredCrossSellId);
      if (del.offeredCrossSellId) {
        // Contexto para el siguiente turno: el agente sabe qué producto ofreció.
        ctx.state.offeredCrossSellProductId = del.offeredCrossSellId;
      }
      applyLinkOffers(ctx.state, del);
      if (!delivered.length && !manualNeeded.length) {
        return JSON.stringify({ ok: false, error: "No se encontró entrega digital configurada para el producto pagado." });
      }
      const needsHandoff = manualNeeded.length > 0;
      // Si todo quedó manual (nada entregado automático), el estado no es ENTREGADO.
      ctx.state.status = delivered.length ? "ENTREGADO" : "PAGADO";
      if (delivered.length) noteDelivery(ctx.state);
      markPurchased(ctx.state, ids);

      // Aviso al dueño por cada venta automática (entrega por inventario).
      for (const s of del.autoSales) {
        ctx.adminNotices.push(autoSaleNotice(s, ctx.customerPhone));
      }

      // Suscripciones de vencimiento (solo productos STREAMER con duración; no en simulación).
      if (!ctx.simulate) {
        await registerStreamingSubscriptions({
          config: ctx.config,
          companyId: ctx.companyId,
          customerId: ctx.customerId,
          conversationId: ctx.conversationId,
          productIds: ids,
          planByProduct: planByProductFromCart(cartForPlan),
        });
      }

      // (Las acciones CRM de venta las aplica assignAndBuildDelivery para cubrir
      // también los caminos de entrega automática.)

      // Entrega MANUAL / sin stock: pasar el chat a atención humana y avisar al asesor.
      if (needsHandoff) {
        if (ctx.simulate) {
          ctx.adminNotices.push(
            `🔇 (Simulación) ${manualNeeded.join(", ")} requiere entrega manual${outOfStock.length ? " (SIN STOCK en inventario)" : ""}; el chat pasaría a atención humana.`,
          );
        } else {
          markHandoff(
            ctx,
            `Entrega manual pendiente: ${manualNeeded.join(", ")}` +
              (outOfStock.length ? ` · SIN STOCK: ${outOfStock.join(", ")}` : ""),
          );
        }
      } else if (ctx.simulate) {
        // En el simulador NO se mutea de verdad (no tocamos mutedNumbers ni pausamos).
        if (shouldPauseHuman) {
          ctx.adminNotices.push("🔇 (Simulación) Aquí el chat pasaría a atención humana porque el producto tiene activado “pasar a humano tras vender”. En real el bot dejaría de responder a este cliente.");
        }
      } else if (shouldPauseHuman || (!offeredCrossSell && !offeredStore)) {
        await maybeMuteAfterSale(ctx, { forced: shouldPauseHuman });
      }

      // El recordatorio post-venta se programa automáticamente (plantilla configurada).
      const notaEntrega = needsHandoff
        ? "Le confirmé el pago y avisé que un asesor le enviará el acceso pendiente en breve. El chat pasa a atención humana: NO ofrezcas nada más ni agregues cierre. Deja tu texto final VACÍO."
        : shouldPauseHuman
        ? (offeredStore
            ? "Ya entregué el acceso y los mensajes configurados, y como ÚLTIMO mensaje invité al cliente a visitar la tienda web con su link. "
            : offeredCrossSell
            ? "Ya entregué el acceso y los mensajes configurados, y al final le ofrecí el producto relacionado. "
            : "Ya entregué el acceso y los mensajes configurados. ") +
          "Este producto pasa a atención humana tras la venta: NO ofrezcas más productos ni el catálogo, NO repitas ni inventes el link, NO agregues cierre ni 'gracias por tu compra'. Deja tu texto final VACÍO; un asesor humano continúa desde aquí."
        : offeredCrossSell
        ? "Ya entregué el acceso, los mensajes adicionales y al final ofrecí otro producto con una pregunta abierta ('¿Te cuento más?'). NO agregues ningún cierre ni 'gracias por tu compra': deja tu texto final VACÍO para que la conversación quede ABIERTA en esa oferta y el cliente pueda responder."
        : offeredStore
        ? "Ya entregué el acceso y los mensajes adicionales, y como ÚLTIMO mensaje invité al cliente a visitar la tienda web con su link. NO agregues ningún cierre, NO repitas ni inventes el link y NO ofrezcas catálogo: deja tu texto final VACÍO. Si el cliente pregunta por la tienda, dile que el link está en el mensaje anterior."
        : offeredCatalog
        ? "Ya entregué el acceso y los mensajes adicionales, y al final invité al cliente a ver el resto del catálogo. NO agregues ningún cierre ni 'gracias por tu compra': deja tu texto final VACÍO. Si el cliente acepta ('sí', 'muéstrame'), usa enviar_catalogo en el siguiente turno."
        : "Ya entregué el acceso y los mensajes adicionales configurados (suelen incluir el saludo/agradecimiento). NO repitas el link ni vuelvas a agradecer; deja tu texto final VACÍO. Mantente disponible, no cierres la conversación.";
      return JSON.stringify({
        ok: true,
        delivered,
        manualNeeded,
        offeredCrossSell,
        offeredCatalog,
        offeredStore,
        nota: notaEntrega,
      });
    }

    case "entregar_por_correo": {
      if (!emailDeliveryAvailable(ctx.config)) {
        return JSON.stringify({
          ok: false,
          error: "noDisponible",
          nota: "Este negocio NO entrega por correo. Dile al cliente con naturalidad que el acceso se entrega por WhatsApp (aquí mismo) y NO prometas ningún correo.",
        });
      }
      const rawEmail = typeof args.email === "string" ? args.email.trim() : "";
      // Prioridad: lo que escribió el cliente ahora > correo pendiente del estado > ficha.
      let email = rawEmail || (ctx.state.pendingDeliveryEmail ?? "");
      if (!email) {
        const customer = await prisma.customer.findFirst({
          where: { id: ctx.customerId, companyId: ctx.companyId },
          select: { email: true },
        });
        email = customer?.email ?? "";
      }
      if (!email) {
        return JSON.stringify({
          ok: false,
          error: "needsEmail",
          nota: "No tengo el correo del cliente. Pídele su correo electrónico en UNA línea y vuelve a llamar esta herramienta cuando lo escriba.",
        });
      }
      if (ctx.simulate) {
        return JSON.stringify({
          ok: true,
          simulated: true,
          email,
          nota: "(Simulación) Aquí se enviaría el acceso por correo. Confírmale al cliente que se lo enviaste a ese correo y que revise spam.",
        });
      }
      try {
        const r = await sendDigitalDeliveryEmail({
          companyId: ctx.companyId,
          customerId: ctx.customerId,
          email,
          trigger: "agent",
          conversationId: ctx.conversationId,
          chatState: ctx.state,
        });
        ctx.state.lastEmailDeliveryAt = new Date().toISOString();
        ctx.state.lastEmailDeliveredTo = r.email;
        ctx.state.pendingDeliveryEmail = null;
        return JSON.stringify({
          ok: true,
          email: r.email,
          productos: r.products,
          adjuntos: r.attachments,
          ...(r.skippedProducts.length ? { sinEntregaPorCorreo: r.skippedProducts } : {}),
          nota:
            `Correo enviado a ${r.email}. Confírmaselo al cliente en UNA línea (menciona el correo exacto y que revise spam/promociones si no lo ve).` +
            (r.skippedProducts.length ? ` Aclara que ${r.skippedProducts.join(", ")} se entrega solo por WhatsApp.` : ""),
        });
      } catch (err) {
        if (err instanceof EmailDeliveryError) {
          const notes: Record<string, string> = {
            INVALID_EMAIL: "El correo no es válido. Pídele al cliente que lo escriba de nuevo completo (ej. nombre@gmail.com). NO digas que lo enviaste.",
            NO_RECEIPT: "PENDIENTE DE PAGO: no hay un pago aprobado en este chat y NO se envió ningún correo. El correo quedó guardado: el sistema manda el acceso ahí solo, apenas se confirme el pago. PROHIBIDO decir que ya se envió o que revise su bandeja. Dile en una línea que anotaste su correo y que le llega ahí al confirmar su pago.",
            NOT_APPROVED: "PENDIENTE DE PAGO: el pago aún no está aprobado y NO se envió ningún correo. El correo quedó guardado: el sistema manda el acceso ahí solo al confirmarse. PROHIBIDO decir que ya se envió. Dile en una línea que le llega a ese correo al confirmar su pago.",
            NO_ELIGIBLE: "El producto pagado no tiene entrega por correo: explica con naturalidad que el acceso se entrega por WhatsApp (ya lo tiene aquí o lo recibirá aquí).",
            MAIL_DISABLED: "El envío por correo no está disponible: dile que la entrega es por WhatsApp. NO prometas correo.",
            LIMIT: "Se alcanzó el límite de envíos por correo para esta compra: dile que ya se lo enviamos varias veces, que revise spam, y que igual tiene el acceso aquí en WhatsApp.",
            ALREADY_SENT: "Ese correo ya se envió hace un momento: dile que revise la bandeja y spam; NO lo reenvíes.",
            SEND_FAILED: "Falló el envío del correo: dile que hubo un inconveniente con el correo y que su acceso está disponible aquí en WhatsApp (ya avisé al equipo).",
          };
          if (err.code === "ALREADY_SENT" || err.code === "NO_ELIGIBLE" || err.code === "INVALID_EMAIL" || err.code === "LIMIT") {
            ctx.state.pendingDeliveryEmail = null;
          }
          // Sin pago en este chat: el correo queda pendiente y sale solo al aprobarse.
          const pendingPay = err.code === "NO_RECEIPT" || err.code === "NOT_APPROVED";
          if (pendingPay) {
            ctx.state.pendingDeliveryEmail = email;
            ctx.emailPendingThisTurn = true;
          }
          return JSON.stringify({ ok: false, error: err.code, ...(pendingPay ? { pendienteDePago: true, correoGuardado: email } : {}), ...err.extra, nota: notes[err.code] });
        }
        throw err;
      }
    }

    case "registrar_pedido": {
      const shipCfgOrder = shippingOf(ctx.config);
      if (shipCfgOrder) return registerOrderWithShipping(ctx, shipCfgOrder, args, "single");
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "producto no encontrado" });
      if (product.productType !== "physical") {
        return JSON.stringify({ ok: false, error: "registrar_pedido es solo para productos físicos" });
      }
      const resolvedMode = resolveOrderPaymentMode(ctx, args.cobro);
      if (resolvedMode.error) return JSON.stringify({ ok: false, error: resolvedMode.error });
      if (ctx.simulate) {
        ctx.state.status = "PEDIDO_REGISTRADO";
        ctx.state.selectedProductId = product.id;
        return JSON.stringify({ ok: true, orderCode: "SIM-0001", note: "(simulación) Pedido registrado. Confirma al cliente con el código y los próximos pasos." });
      }
      const customerName = String(args.customerName ?? "").trim();
      const address = String(args.address ?? "").trim();
      if (!customerName || !address) {
        return JSON.stringify({ ok: false, error: "faltan nombre o dirección de entrega" });
      }
      const variant = String(args.variant ?? "").trim();
      const notes = String(args.notes ?? "").trim() || undefined;
      const paymentMode = resolvedMode.mode;

      try {
        const order = await createAgentOrder({
          companyId: ctx.companyId,
          customerId: ctx.customerId,
          productId: product.id,
          quantity: Math.max(1, Number(args.quantity ?? 1)),
          customerName,
          address,
          reference: String(args.reference ?? "").trim(),
          notes,
          variantLabel: variant || undefined,
          paymentMode,
        });
        ctx.state.status = "PEDIDO_REGISTRADO";
        ctx.state.selectedProductId = product.id;
        ctx.state.pendingOrderId = order.id;
        ctx.adminNotices.push(
          `🛒 Nuevo pedido ${order.orderCode}: ${order.quantity}x ${product.name} para ${customerName} (${ctx.customerPhone}). Dirección: ${address}.`,
        );
        return JSON.stringify({
          ok: true,
          orderCode: order.orderCode,
          note: "Pedido registrado. Confirma al cliente con el código y los próximos pasos de entrega.",
        });
      } catch (err) {
        return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo registrar el pedido" });
      }
    }

    case "registrar_pedido_carrito": {
      const shipCfgCart = shippingOf(ctx.config);
      if (shipCfgCart) return registerOrderWithShipping(ctx, shipCfgCart, args, "cart");
      const cart = await summarizeCart(ctx.companyId, ctx.customerId);
      if (!cart.items.length) return JSON.stringify({ ok: false, error: "el carrito está vacío" });
      const customerName = String(args.customerName ?? "").trim();
      const address = String(args.address ?? "").trim();
      if (!customerName || !address) {
        return JSON.stringify({ ok: false, error: "faltan nombre o dirección/recojo" });
      }
      const resolvedMode = resolveOrderPaymentMode(ctx, args.cobro);
      if (resolvedMode.error) return JSON.stringify({ ok: false, error: resolvedMode.error });
      if (ctx.simulate) {
        await checkoutCart(ctx.companyId, ctx.customerId, cart.totalText);
        ctx.state.status = "PEDIDO_REGISTRADO";
        return JSON.stringify({ ok: true, orderCode: "SIM-0001", total: cart.totalText, note: "(simulación) Pedido registrado. Confirma con el código y el total." });
      }
      try {
        const order = await createOrderFromCart({
          companyId: ctx.companyId,
          customerId: ctx.customerId,
          cart,
          customerName,
          address,
          reference: String(args.reference ?? "").trim(),
          extraNotes: String(args.notes ?? "").trim(),
          paymentMode: resolvedMode.mode,
        });
        await checkoutCart(ctx.companyId, ctx.customerId, cart.totalText);
        ctx.state.status = "PEDIDO_REGISTRADO";
        ctx.state.pendingOrderId = order.id;
        const resumen = cart.items
          .map((it) => `${it.quantity}x ${it.name}${it.modifiers.length ? ` (${it.modifiers.map((m) => m.option).join(", ")})` : ""}`)
          .join(", ");
        ctx.adminNotices.push(
          `🍽️ Nuevo pedido ${order.orderCode} (${ctx.customerPhone}): ${resumen}. Total ${cart.totalText}. Entrega: ${address}.`,
        );
        return JSON.stringify({
          ok: true,
          orderCode: order.orderCode,
          total: cart.totalText,
          note: "Pedido registrado. Confirma al cliente con el código, el total y el tiempo estimado.",
        });
      } catch (err) {
        return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo registrar el pedido" });
      }
    }

    case "consultar_disponibilidad": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "servicio no encontrado" });
      // La consulta es de SOLO LECTURA: el simulador usa el motor real para que
      // el dueño vea exactamente los horarios que ofrecería en producción.
      const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
      let fecha = String(args.fecha ?? "").trim();
      if (!fecha && args.desde) {
        // Compatibilidad: 'desde' ISO → día en la TZ del negocio.
        const d = new Date(String(args.desde));
        if (!isNaN(d.getTime())) fecha = localDateKey(d, tz);
      }
      if (fecha && !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
        return JSON.stringify({ ok: false, error: "fecha inválida: usa 'YYYY-MM-DD' (hora del negocio)" });
      }
      const parseHour = (v: unknown, label: string): number | { error: string } | undefined => {
        const raw = String(v ?? "").trim();
        if (!raw) return undefined;
        const m = /^(\d{1,2}):(\d{2})$/.exec(raw);
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return { error: `${label} inválida: usa 'HH:mm' (ej. '14:00')` };
        return Number(m[1]) * 60 + Number(m[2]);
      };
      const hFrom = parseHour(args.horaDesde, "horaDesde");
      const hTo = parseHour(args.horaHasta, "horaHasta");
      if (typeof hFrom === "object") return JSON.stringify({ ok: false, error: hFrom.error });
      if (typeof hTo === "object") return JSON.stringify({ ok: false, error: hTo.error });
      try {
        const res = await getAvailabilityByDay(ctx.companyId, product.id, {
          date: fecha || null,
          minuteFrom: hFrom,
          minuteTo: hTo,
          maxDays: 3,
          perDay: 6,
        });
        if (!res.configured) {
          return JSON.stringify({
            ok: false,
            error: "el negocio aún no configuró su horario de atención",
            note: "No inventes horarios: pídele al cliente su preferencia y agenda con requestedText para que un asesor confirme.",
          });
        }
        const franja = hFrom !== undefined || hTo !== undefined ? ` en la franja ${args.horaDesde ?? "…"}–${args.horaHasta ?? "…"}` : "";
        if (!res.dias.length) {
          const motivoText: Record<string, string> = {
            cerrado: "ese día el negocio no atiende",
            "sin-huecos": "ese día no quedan huecos libres",
            "fuera-de-franja": `ese día no hay huecos${franja} (sí hay en otras horas)`,
            pasado: "esa fecha ya pasó",
            "fuera-de-horizonte": "esa fecha está más allá del plazo máximo de reserva",
          };
          rememberOfferedSlots(ctx, product.id, res.alternativas ?? []);
          return JSON.stringify({
            ok: true,
            timezone: res.timezone,
            durationMin: res.durationMin,
            atencion: res.atencion,
            dias: [],
            motivo: res.motivo,
            alternativas: res.alternativas ?? [],
            hayMas: res.hayMas,
            note: `No hay horarios para lo que pidió el cliente (${motivoText[res.motivo ?? "sin-huecos"]}). Díselo con honestidad (el horario de atención es ${res.atencion}) y ofrécele 2-3 de 'alternativas' en lenguaje natural. NO inventes horarios.`,
          });
        }
        rememberOfferedSlots(ctx, product.id, res.dias);
        return JSON.stringify({
          ok: true,
          timezone: res.timezone,
          durationMin: res.durationMin,
          atencion: res.atencion,
          dias: res.dias,
          hayMas: res.hayMas,
          note: `Ofrece 2-3 de estos horarios${fecha ? " del día pedido" : ""}${franja} en lenguaje natural.${
            res.hayMas ? " Hay MÁS huecos además de estos: NO digas que son los únicos; si el cliente quiere otro día u hora, consulta de nuevo con fecha/horaDesde/horaHasta." : ""
          } Para agendar usa agendar_servicio con el startsAt EXACTO.`,
        });
      } catch (err) {
        return JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo consultar la agenda" });
      }
    }

    case "agendar_servicio": {
      const product = findProductById(ctx, String(args.productId ?? ""));
      if (!product) return JSON.stringify({ ok: false, error: "servicio no encontrado" });
      const requestedText = String(args.requestedText ?? "").trim();
      const startsAtRaw = resolveOfferedStart(ctx, String(args.startsAt ?? "").trim());
      if (!requestedText && !startsAtRaw) {
        return JSON.stringify({ ok: false, error: "falta el horario: usa consultar_disponibilidad y pasa startsAt" });
      }
      // Cita vigente: NO crear una segunda por accidente. Los resultados de tools no
      // sobreviven entre turnos y el modelo tiende a "agendar" en vez de mover.
      if (args.adicional !== true) {
        let current: Awaited<ReturnType<typeof findUpcomingBookingForCustomer>> = null;
        try {
          current = await findUpcomingBookingForCustomer(ctx.companyId, ctx.customerId);
        } catch {
          current = null;
        }
        if (current) {
          const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
          const cuando = current.startsAt ? formatSlotLabel(current.startsAt, tz) : current.requestedText || "sin hora fijada";
          const sameService = current.productId === product.id;
          if (current.status === "SOLICITADA" && !current.startsAt && sameService && startsAtRaw) {
            // La reserva pendiente (sin hora) del mismo servicio recibe hora: se confirma ESA.
            const parsed = new Date(startsAtRaw);
            if (isNaN(parsed.getTime())) {
              return JSON.stringify({ ok: false, error: "fecha inválida: usa el startsAt EXACTO de consultar_disponibilidad" });
            }
            if (ctx.simulate) {
              const check = await isSlotAvailable(ctx.companyId, product.id, parsed, { ignoreBookingId: current.id });
              if (!check.ok) {
                return JSON.stringify({ ok: false, error: reasonMessage(check.reason), alternativas: await alternativesFor(ctx, product.id) });
              }
              ctx.state.status = "RESERVA_SOLICITADA";
              ctx.state.selectedProductId = product.id;
              ctx.state.offeredSlots = null;
              queueCalendarLinks(ctx, null);
              return JSON.stringify({
                ok: true,
                reprogramada: true,
                bookingCode: current.bookingCode,
                when: formatSlotLabel(parsed, tz),
                note: `(simulación) La reserva pendiente del cliente quedaría CONFIRMADA para ${formatSlotLabel(parsed, tz)} (no se crea otra). Confírmasela al cliente.${CALENDAR_NOTE}`,
              });
            }
            try {
              const updated = await rescheduleBooking(ctx.companyId, current.id, startsAtRaw);
              ctx.state.status = "RESERVA_SOLICITADA";
              ctx.state.selectedProductId = product.id;
              ctx.state.offeredSlots = null;
              const when = updated.startsAt ? formatSlotLabel(updated.startsAt, tz) : startsAtRaw;
              ctx.adminNotices.push(
                `📅 Reserva pendiente CONFIRMADA con hora (${ctx.customerPhone}): ${product.name} — ${when}${updated.bookingCode ? ` · ${updated.bookingCode}` : ""}.`,
              );
              queueCalendarLinks(ctx, updated.calendar);
              return JSON.stringify({
                ok: true,
                reprogramada: true,
                bookingId: updated.id,
                bookingCode: updated.bookingCode,
                startsAt: updated.startsAt,
                when,
                videollamada: updated.calendar?.meetingUrl ?? null,
                note: `La reserva pendiente del cliente quedó CONFIRMADA para ${when} (no se creó otra). Confírmasela con día y hora y dile que le recordaremos antes.${updated.calendar ? CALENDAR_NOTE : ""}`,
              });
            } catch (err) {
              const message = err instanceof Error ? err.message : "no se pudo fijar la hora";
              let alternativas: unknown = [];
              try {
                alternativas = await alternativesFor(ctx, product.id);
              } catch {
                alternativas = [];
              }
              return JSON.stringify({ ok: false, error: message, alternativas, note: "Ofrece estas alternativas al cliente (son reales)." });
            }
          }
          return JSON.stringify({
            ok: false,
            error: "el cliente YA tiene una cita vigente; NO se creó otra",
            citaVigente: { codigo: current.bookingCode, servicio: current.product?.name ?? null, cuando, estado: current.status },
            note: "Si el cliente quiere MOVER esa cita, usa reprogramar_cita con el startsAt (antes consultar_disponibilidad si hace falta). Solo si de verdad quiere una cita ADICIONAL además de la vigente, repite agendar_servicio con adicional:true.",
          });
        }
      }
      if (ctx.simulate) {
        // Validación REAL del slot (solo lectura), sin crear la cita ni
        // recordatorios: el simulador se comporta igual que producción pero
        // no toca la agenda.
        if (startsAtRaw) {
          const parsed = new Date(startsAtRaw);
          if (isNaN(parsed.getTime())) {
            return JSON.stringify({ ok: false, error: "fecha inválida: usa el startsAt EXACTO de consultar_disponibilidad" });
          }
          try {
            const check = await isSlotAvailable(ctx.companyId, product.id, parsed);
            if (!check.ok) {
              const alt = await alternativesFor(ctx, product.id);
              return JSON.stringify({
                ok: false,
                error: reasonMessage(check.reason),
                alternativas: alt,
                note: "Ese horario no está disponible. Ofrece estas alternativas al cliente (son reales).",
              });
            }
            ctx.state.status = "RESERVA_SOLICITADA";
            ctx.state.selectedProductId = product.id;
            ctx.state.offeredSlots = null;
            const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
            queueCalendarLinks(ctx, null);
            return JSON.stringify({
              ok: true,
              bookingId: "SIM-0001",
              when: formatSlotLabel(parsed, tz),
              note: `(simulación) Cita validada contra tu agenda real para ${formatSlotLabel(parsed, tz)}. Confírmasela al cliente. En producción se crearía la cita con código y recordatorios 24h/2h; en el simulador NO se guarda nada.${CALENDAR_NOTE}`,
            });
          } catch {
            // Si la validación falla (p. ej. sin horario configurado), cae al flujo genérico.
          }
        }
        ctx.state.status = "RESERVA_SOLICITADA";
        ctx.state.selectedProductId = product.id;
        return JSON.stringify({
          ok: true,
          bookingId: "SIM-0001",
          note: "(simulación) Reserva registrada como SOLICITADA. En producción un asesor confirmaría el horario; en el simulador no se guarda nada.",
        });
      }
      try {
        const booking = await createBooking({
          companyId: ctx.companyId,
          customerId: ctx.customerId,
          productId: product.id,
          requestedText: requestedText || null,
          startsAt: startsAtRaw || null,
          modality: String(args.modality ?? "").trim() || null,
          notes: String(args.notes ?? "").trim() || null,
        });
        ctx.state.status = "RESERVA_SOLICITADA";
        ctx.state.selectedProductId = product.id;
        ctx.state.offeredSlots = null;
        const when = booking.startsAt
          ? formatSlotLabel(booking.startsAt, (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima")
          : requestedText;
        ctx.adminNotices.push(
          `📅 ${booking.startsAt ? "Nueva CITA" : "Nueva reserva"} (${ctx.customerPhone}): ${product.name} — ${when}${
            args.modality ? ` · ${args.modality}` : ""
          }${booking.bookingCode ? ` · ${booking.bookingCode}` : ""}.`,
        );
        if (booking.startsAt) queueCalendarLinks(ctx, booking.calendar);
        return JSON.stringify({
          ok: true,
          bookingId: booking.id,
          bookingCode: booking.bookingCode,
          startsAt: booking.startsAt,
          when,
          videollamada: booking.calendar?.meetingUrl ?? null,
          note: booking.startsAt
            ? `Cita CONFIRMADA para ${when}. Confírmasela al cliente con día y hora, y dile que le recordaremos antes.${booking.calendar ? CALENDAR_NOTE : ""}`
            : "Reserva registrada como SOLICITADA. Confirma al cliente que un asesor coordinará el horario exacto.",
        });
      } catch (err) {
        // Slot ocupado / fuera de horario: devolver alternativas para reproponer.
        const message = err instanceof Error ? err.message : "no se pudo registrar la reserva";
        try {
          const alt = await alternativesFor(ctx, product.id);
          return JSON.stringify({
            ok: false,
            error: message,
            alternativas: alt,
            note: "Ese horario ya no está disponible. Ofrece estas alternativas al cliente (son reales).",
          });
        } catch {
          return JSON.stringify({ ok: false, error: message });
        }
      }
    }

    case "cancelar_cita": {
      const booking = await findUpcomingBookingForCustomer(
        ctx.companyId,
        ctx.customerId,
        String(args.bookingCode ?? "").trim() || undefined,
      );
      if (!booking) {
        return JSON.stringify({ ok: false, error: "el cliente no tiene citas vigentes para cancelar" });
      }
      const when = booking.startsAt
        ? formatSlotLabel(booking.startsAt, ctx.config.business.timezone)
        : booking.requestedText || "sin horario fijado";
      if (ctx.simulate) {
        return JSON.stringify({
          ok: true,
          bookingCode: booking.bookingCode,
          note: `(simulación) Cita ${booking.bookingCode ?? ""} (${when}) cancelada; en real se cancela de verdad y se avisa al negocio. Confírmalo al cliente y ofrece reagendar si quiere.`,
        });
      }
      await updateBookingStatus(ctx.companyId, booking.id, "CANCELADA");
      ctx.adminNotices.push(
        `🗓️ Cita CANCELADA por el cliente: ${booking.bookingCode ?? booking.id} — ${booking.product?.name ?? "servicio"} (${when}) · ${ctx.customerPhone}`,
      );
      return JSON.stringify({
        ok: true,
        bookingCode: booking.bookingCode,
        startsAt: booking.startsAt,
        note: "Cita cancelada correctamente (los recordatorios también). Confírmalo al cliente y ofrece reagendar cuando quiera.",
      });
    }

    case "reprogramar_cita": {
      const booking = await findUpcomingBookingForCustomer(
        ctx.companyId,
        ctx.customerId,
        String(args.bookingCode ?? "").trim() || undefined,
      );
      if (!booking) {
        return JSON.stringify({ ok: false, error: "el cliente no tiene citas vigentes para reprogramar" });
      }
      const newStart = resolveOfferedStart(ctx, String(args.startsAt ?? "").trim());
      if (!newStart) return JSON.stringify({ ok: false, error: "falta startsAt (usa un horario de consultar_disponibilidad)" });
      if (ctx.simulate) {
        // Validación real de disponibilidad, sin persistir.
        const parsed = new Date(newStart);
        if (isNaN(parsed.getTime())) return JSON.stringify({ ok: false, error: "fecha inválida" });
        const check = await isSlotAvailable(ctx.companyId, booking.productId, parsed, { ignoreBookingId: booking.id });
        if (!check.ok) {
          return JSON.stringify({ ok: false, error: reasonMessage(check.reason), note: "Ofrece otro horario de consultar_disponibilidad." });
        }
        ctx.state.offeredSlots = null;
        queueCalendarLinks(ctx, null, { rescheduled: true });
        return JSON.stringify({
          ok: true,
          bookingCode: booking.bookingCode,
          startsAt: newStart,
          note: `(simulación) Cita movida a ${formatSlotLabel(parsed, ctx.config.business.timezone)}; en real se reprograma de verdad. Confírmalo al cliente.${CALENDAR_NOTE}`,
        });
      }
      try {
        const updated = await rescheduleBooking(ctx.companyId, booking.id, newStart);
        ctx.state.offeredSlots = null;
        const when = updated.startsAt ? formatSlotLabel(updated.startsAt, ctx.config.business.timezone) : newStart;
        ctx.adminNotices.push(
          `🗓️ Cita REPROGRAMADA por el cliente: ${updated.bookingCode ?? updated.id} — ${updated.product?.name ?? "servicio"} → ${when} · ${ctx.customerPhone}`,
        );
        queueCalendarLinks(ctx, updated.calendar, { rescheduled: true });
        return JSON.stringify({
          ok: true,
          bookingCode: updated.bookingCode,
          startsAt: updated.startsAt,
          videollamada: updated.calendar?.meetingUrl ?? null,
          note: `Cita reprogramada y CONFIRMADA para ${when} (recordatorios actualizados). Confírmasela al cliente con día y hora.${updated.calendar ? CALENDAR_NOTE : ""}`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo reprogramar la cita";
        try {
          const alt = await alternativesFor(ctx, booking.productId);
          return JSON.stringify({
            ok: false,
            error: message,
            alternativas: alt,
            note: "Ese horario no está disponible. Ofrece estas alternativas al cliente (son reales).",
          });
        } catch {
          return JSON.stringify({ ok: false, error: message });
        }
      }
    }

    case "agendar_recordatorio": {
      const minutes = Math.max(1, Number(args.minutes ?? 60));
      ctx.reminders.push({
        type: String(args.type ?? "CUSTOM"),
        minutes,
        body: String(args.message ?? ""),
      });
      return JSON.stringify({ ok: true, scheduledInMinutes: minutes });
    }

    case "posponer_seguimiento": {
      const followup = ctx.config.agent.followupConfig;
      const smart = normalizeSmartFollowup(followup);
      if (!smart.postpone.enabled) return JSON.stringify({ ok: false, error: "posponer el seguimiento no está activo en este negocio" });
      if (args.cancelar === true) {
        const had = Boolean(activePostpone(ctx.state));
        ctx.state.followupPostponed = null;
        return JSON.stringify({ ok: true, cancelado: had, nota: "Sin pausa: el seguimiento automático vuelve a su ritmo normal." });
      }
      const mensaje = String(args.mensaje ?? "").trim();
      if (!mensaje) return JSON.stringify({ ok: false, error: "falta `mensaje`: el texto que se le enviará ese día" });
      const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
      const now = new Date();
      const res = resolvePostponeDate(
        { fecha: typeof args.fecha === "string" ? args.fecha : null, hora: typeof args.hora === "string" ? args.hora : null },
        { now, tz, defaultHours: smart.postpone.defaultHours, defaultHour: smart.postpone.defaultHour },
      );
      if (!res.ok) return JSON.stringify({ ok: false, error: res.error });
      ctx.state.followupPostponed = { until: res.until.toISOString(), body: mensaje.slice(0, 1000), setAt: now.toISOString() };
      ctx.postponedThisTurn = true;
      // Fuera del horario de envío del negocio el mensaje sale al abrir: se le avisa al
      // modelo para que no prometa una hora que no se va a cumplir.
      const quiet = normalizeQuietHours((followup as { quietHours?: unknown } | null)?.quietHours);
      const hour = zonedParts(res.until, tz).hour;
      const outside = hour < quiet.startHour || hour >= quiet.endHour;
      return JSON.stringify({
        ok: true,
        programadoPara: formatPostponeDate(res.until, tz),
        ...(outside
          ? { nota: `Esa hora está fuera del horario de envío del negocio (${quiet.startHour}:00 a ${quiet.endHour}:00): el mensaje saldrá al abrir. Díselo así al cliente, sin prometer la hora exacta.` }
          : { nota: "Confírmale al cliente ese momento en una línea. Hasta entonces no le salen recordatorios automáticos." }),
      });
    }

    case "derivar_humano": {
      // El motivo va tipado entre corchetes para que el aviso al dueño y el
      // panel puedan distinguir una negociación de un reclamo o un problema.
      const motivo = String(args.motivo ?? "").toUpperCase();
      // Guarda: si en este turno Drive SÍ devolvió resultados, la consulta se puede responder.
      if (motivo === "CONSULTA" && (ctx.driveHitsThisTurn ?? 0) > 0) {
        return JSON.stringify({ ok: false, error: "No derives: la búsqueda en Drive de este turno SÍ trajo resultados. Responde con ellos (nombres, cantidades, links permitidos) y sigue la venta." });
      }
      const tag = ["NEGOCIACION", "RECLAMO", "PAGO", "CONSULTA", "NO_CONTACTAR", "OTRO"].includes(motivo) ? `[${motivo}]` : "";
      markHandoff(ctx, `HUMAN${tag}: ${String(args.reason ?? "")}`);
      if (motivo === "NO_CONTACTAR") {
        return JSON.stringify({
          ok: true,
          note: "Listo: el cliente queda marcado como NO CONTACTAR (se cancelan sus recordatorios y se excluye de campañas). Despídete en UNA línea breve y respetuosa, sin vender ni preguntar nada.",
        });
      }
      if (motivo === "CONSULTA") {
        return JSON.stringify({ ok: true, note: "Listo: un asesor recibió la consulta con el link al chat. Dile al cliente en UNA línea que un asesor lo revisará y le responderá por aquí; no inventes la respuesta." });
      }
      return JSON.stringify({ ok: true, note: "Conversación marcada para asesor humano. Despídete amablemente indicando que un asesor continuará." });
    }

    case "actualizar_crm": {
      // Salvaguardas en servidor (no dependen del prompt): lista blanca estricta,
      // tope por turno, no repetir, solo avanzar, auditoría y aviso al dueño.
      const tool = ctx.config.agent.crmTool;
      if (!tool || !crmToolAvailable(ctx.config)) return JSON.stringify({ ok: false, error: "La herramienta de CRM no está activada para este negocio." });
      const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
      const allowedCols = tool.columns.map((c) => `«${c.name}»`).join(", ") || "ninguna";
      const allowedAdd = tool.addTags.map((t) => `«${t.name}»`).join(", ") || "ninguna";
      const allowedRemove = tool.removeTags.map((t) => `«${t.name}»`).join(", ") || "ninguna";
      const motivo = String(args.motivo ?? "").trim().slice(0, 200);
      if (!motivo) return JSON.stringify({ ok: false, error: "Indica en motivo qué dijo el cliente que cumple la condición." });
      if ((ctx.crmActionsThisTurn ?? 0) >= tool.maxPerTurn) {
        return JSON.stringify({ ok: false, error: `Ya hiciste ${tool.maxPerTurn} acción(es) de CRM en este turno; no hagas más.` });
      }
      const wantCol = norm(args.columna);
      const target = wantCol ? tool.columns.find((c) => norm(c.name) === wantCol) : null;
      if (wantCol && !target) {
        return JSON.stringify({ ok: false, error: `La columna «${String(args.columna)}» NO está permitida. Columnas permitidas: ${allowedCols}.` });
      }
      const addNames = Array.isArray(args.agregarEtiquetas) ? (args.agregarEtiquetas as unknown[]).map(norm).filter(Boolean) : [];
      const removeNames = Array.isArray(args.quitarEtiquetas) ? (args.quitarEtiquetas as unknown[]).map(norm).filter(Boolean) : [];
      const addTags = addNames.map((n) => tool.addTags.find((t) => norm(t.name) === n) ?? null);
      const removeTags = removeNames.map((n) => tool.removeTags.find((t) => norm(t.name) === n) ?? null);
      const badAdd = addNames.filter((_, i) => !addTags[i]);
      const badRemove = removeNames.filter((_, i) => !removeTags[i]);
      if (badAdd.length || badRemove.length) {
        return JSON.stringify({
          ok: false,
          error: `Etiqueta(s) NO permitida(s): ${[...badAdd, ...badRemove].map((n) => `«${n}»`).join(", ")}. Puedes poner: ${allowedAdd}. Puedes quitar: ${allowedRemove}.`,
        });
      }
      if (!target && !addTags.length && !removeTags.length) {
        return JSON.stringify({ ok: false, error: `Indica una columna permitida (${allowedCols}) o etiquetas permitidas.` });
      }
      // Columna actual del cliente en el tablero (para no repetir ni retroceder).
      let current: { id: string; name: string; sortOrder: number } | null = null;
      if (target) {
        const card = await prisma.crmCard
          .findUnique({ where: { crmId_customerId: { crmId: tool.board.id, customerId: ctx.customerId } }, select: { column: { select: { id: true, name: true, sortOrder: true } } } })
          .catch(() => null);
        current = card?.column ?? null;
      }
      const sameColumn = !!target && !!current && current.id === target.id;
      if (target && current && !sameColumn && tool.onlyForward && target.sortOrder < current.sortOrder) {
        return JSON.stringify({
          ok: false,
          error: `No puedes retroceder: el cliente está en «${current.name}» y «${target.name}» es una columna anterior. Solo avanza o no lo muevas.`,
        });
      }
      const moveTo = target && !sameColumn ? target : null;
      // Delta real de etiquetas: no "agregar" las que ya tiene ni "quitar" las que no tiene
      // (si no, cada llamada repetida generaba un aviso al dueño sin cambiar nada).
      const owned = new Set(
        (await prisma.customerTagLink.findMany({ where: { customerId: ctx.customerId }, select: { tagId: true } }).catch(() => [])).map((l) => l.tagId),
      );
      const addTagsDelta = addTags.filter((t): t is NonNullable<typeof t> => !!t && !owned.has(t.id));
      const removeTagsDelta = removeTags.filter((t): t is NonNullable<typeof t> => !!t && owned.has(t.id));
      const tagIds = addTagsDelta.map((t) => t.id);
      const removeTagIds = removeTagsDelta.map((t) => t.id);
      if (!moveTo && !tagIds.length && !removeTagIds.length) {
        return JSON.stringify({ ok: true, unchanged: true, note: target ? `El cliente ya está en «${target.name}» y ya tiene esas etiquetas; no hay nada que cambiar. No lo menciones al cliente.` : "El cliente ya tenía esas etiquetas; no hay nada que cambiar. No lo menciones al cliente." });
      }
      const resumen =
        (moveTo ? `movido a «${moveTo.name}»${current ? ` (antes «${current.name}»)` : ""}` : "") +
        (tagIds.length ? `${moveTo ? " · " : ""}etiquetas +${addTagsDelta.map((t) => t.name).join(", ")}` : "") +
        (removeTagIds.length ? ` · etiquetas −${removeTagsDelta.map((t) => t.name).join(", ")}` : "");
      ctx.crmActionsThisTurn = (ctx.crmActionsThisTurn ?? 0) + 1;
      if (ctx.simulate) {
        ctx.adminNotices.push(`🗂️ (Simulación) El agente habría actualizado el CRM: ${resumen}. Motivo: “${motivo}”.`);
        return JSON.stringify({ ok: true, simulado: true, resumen, note: "Listo (simulación). NO le digas al cliente que lo moviste/etiquetaste." });
      }
      try {
        await applyCrmAndTagActions(ctx.companyId, ctx.customerId, {
          ...(moveTo ? { crmId: tool.board.id, crmColumnId: moveTo.id } : {}),
          ...(tagIds.length ? { tagIds } : {}),
          ...(removeTagIds.length ? { removeTagIds } : {}),
        });
      } catch (err) {
        console.error("[agent] actualizar_crm falló:", err instanceof Error ? err.message : err);
        return JSON.stringify({ ok: false, error: "No se pudo actualizar el CRM ahora; sigue la conversación normalmente." });
      }
      // Rastro auditable en Notas del cliente.
      await createNote(ctx.companyId, ctx.customerId, {
        conversationId: ctx.conversationId,
        text: `🤖 Agente IA (CRM «${tool.board.name}»): ${resumen}. Motivo: “${motivo}”.`,
      }).catch((err) => console.error("[agent] nota de actualizar_crm falló:", err instanceof Error ? err.message : err));
      if (tool.notifyOwner) {
        // Un solo aviso de CRM por turno: si ya hay uno, se fusiona el resumen.
        const text = `🗂️ El agente actualizó el CRM de ${ctx.customerPhone}: ${resumen}. Motivo: “${motivo}”. Si no corresponde, corrígelo desde el CRM.`;
        if (ctx.crmNoticeIndex != null && ctx.adminNotices[ctx.crmNoticeIndex]) {
          ctx.adminNotices[ctx.crmNoticeIndex] = ctx.adminNotices[ctx.crmNoticeIndex].replace(". Si no corresponde", ` · ${resumen}. Si no corresponde`);
        } else {
          ctx.crmNoticeIndex = ctx.adminNotices.push(text) - 1;
        }
      }
      return JSON.stringify({ ok: true, resumen, note: "Listo. NO le digas al cliente que lo moviste o etiquetaste; sigue la conversación con naturalidad." });
    }

    case "agregar_a_grupo": {
      // Salvaguardas en servidor: lista blanca estricta, una vez por turno, rastro y aviso.
      const tool = ctx.config.agent.groupTool;
      if (!tool || !groupToolAvailable(ctx.config)) return JSON.stringify({ ok: false, error: "La herramienta de grupos no está activada para este negocio." });
      const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
      const allowed = tool.groups.map((g) => `«${g.name}»`).join(", ");
      const motivo = String(args.motivo ?? "").trim().slice(0, 200);
      if (!motivo) return JSON.stringify({ ok: false, error: "Indica en motivo qué dijo el cliente que cumple la condición." });
      const target = tool.groups.find((g) => norm(g.name) === norm(args.grupo));
      if (!target) return JSON.stringify({ ok: false, error: `El grupo «${String(args.grupo ?? "")}» NO está permitido. Grupos permitidos: ${allowed}.` });
      if (ctx.groupAddThisTurn) return JSON.stringify({ ok: false, error: "Ya agregaste al cliente a un grupo en este turno; no lo hagas otra vez." });
      ctx.groupAddThisTurn = true;
      if (ctx.simulate) {
        ctx.adminNotices.push(`👥 (Simulación) El agente habría agregado al cliente al grupo «${target.name}». Motivo: “${motivo}”.`);
        return JSON.stringify({ ok: true, simulado: true, note: `Listo (simulación): el cliente entraría al grupo «${target.name}».` });
      }
      const r = await autoGroupAdd(ctx.companyId, target.id, ctx.customerId, "AGENTE");
      if (!r.ok) {
        const why: Record<string, string> = {
          no_contactar: "el cliente pidió no ser contactado",
          salio_del_grupo: "el cliente salió de ese grupo hace poco y no se le vuelve a agregar",
          sin_whatsapp: "este chat no es de WhatsApp",
          otra_linea: "ese grupo lo administra otro número del negocio, no el de este chat",
        };
        return JSON.stringify({ ok: false, error: `No se pudo agregar al grupo: ${why[r.reason ?? ""] ?? "no está disponible ahora"}. No lo prometas; sigue la conversación normalmente.` });
      }
      if (r.reason === "ya_estaba") {
        return JSON.stringify({ ok: true, unchanged: true, note: `El cliente ya estaba en el grupo «${target.name}» (o su alta ya está en curso). No hace falta repetirlo.` });
      }
      await createNote(ctx.companyId, ctx.customerId, {
        conversationId: ctx.conversationId,
        text: `🤖 Agente IA: agregado al grupo de WhatsApp «${target.name}». Motivo: “${motivo}”.`,
      }).catch((err) => console.error("[agent] nota de agregar_a_grupo falló:", err instanceof Error ? err.message : err));
      if (tool.notifyOwner) {
        ctx.adminNotices.push(`👥 El agente agregó a ${ctx.customerPhone} al grupo «${target.name}». Motivo: “${motivo}”.`);
      }
      return JSON.stringify({
        ok: true,
        note: `Listo: el alta al grupo «${target.name}» quedó en curso. Si su privacidad no permite agregarlo directo, WhatsApp le envía una invitación para unirse. Puedes decírselo en UNA línea.`,
      });
    }

    case AGREED_PRICE_TOOL:
      return runAgreedPriceTool(ctx, args as { productId?: unknown; precio?: unknown });
    case "enviar_sticker": {
      // Salvaguardas en servidor: lista blanca estricta y un sticker por turno.
      const tool = ctx.config.agent.stickerTool;
      if (!tool || !stickerToolAvailable(ctx.config)) return JSON.stringify({ ok: false, error: "La herramienta de stickers no está activada para este negocio." });
      const n = Math.floor(Number(args.numero));
      const target = Number.isFinite(n) ? tool.stickers[n - 1] : undefined;
      if (!target) return JSON.stringify({ ok: false, error: `Ese sticker NO está permitido. Usa un número del 1 al ${tool.stickers.length}.` });
      if (ctx.stickerSentThisTurn) return JSON.stringify({ ok: false, error: "Ya enviaste un sticker en este turno; no envíes otro." });
      ctx.stickerSentThisTurn = true;
      // Va después del texto final del turno, como lo haría una persona.
      (ctx.outboxAfter ??= []).push({ kind: "media", mediaUrl: target.url, mediaKind: "sticker" });
      return JSON.stringify({
        ok: true,
        ...(ctx.simulate ? { simulado: true } : {}),
        note: `Listo: el sticker ${n} sale después de tu mensaje. No lo anuncies ni lo describas al cliente; escribe tu respuesta normal.`,
      });
    }

    case "enviar_nota_de_voz": {
      // Salvaguardas en servidor: una por turno, sin links, tope de largo y tope del día.
      const tool = ctx.config.agent.voiceTool;
      const internal = "ERROR INTERNO (no se lo menciones al cliente): ";
      if (!tool || !voiceToolAvailable(ctx.config)) return JSON.stringify({ ok: false, error: `${internal}las notas de voz no están activadas. Responde por texto.` });
      if (ctx.voiceSentThisTurn) return JSON.stringify({ ok: false, error: `${internal}ya enviaste una nota de voz en este turno; sigue por texto.` });
      // La lista de pronunciación del dueño se aplica aquí también, por si el modelo escribió la sigla.
      const spoken = applyPronunciations(cleanSpokenText(String(args.texto ?? ""), { keepTags: voiceModelHasTags(tool.model) }), tool.pronunciations);
      // Tolerancia del 25 % sobre el tope: una nota un poco más larga vale más que quedarse sin voz.
      const problem = voiceTextProblem(spoken, Math.round(tool.maxChars * 1.25));
      if (problem) {
        return JSON.stringify({ ok: false, error: `${internal}${problem} Corrige el texto y vuelve a llamar a enviar_nota_de_voz AHORA; no le digas al cliente que le enviaste o enviarás un audio si no lo hiciste.` });
      }
      const okNote = "Listo: la nota de voz ya responde este turno. NO la anuncies ni la comentes. Si hay datos que el cliente deba copiar (precio, link, cuenta, código) escribe SOLO esos datos; si no hay ninguno responde exactamente SIN_RESPUESTA.";
      if (ctx.simulate) {
        // Pruebas: no se gasta voz; se muestra lo que diría.
        ctx.voiceSentThisTurn = true;
        ctx.outbox.push({ kind: "text", text: `🎙️ (nota de voz) ${spoken}` });
        return JSON.stringify({ ok: true, simulado: true, note: okNote });
      }
      try {
        const usedToday = await voiceNotesToday(ctx.companyId, ctx.config.business.timezone ?? null);
        if (usedToday >= tool.perDay) {
          ctx.voiceUnavailableThisTurn = true;
          return JSON.stringify({ ok: false, error: `${internal}se alcanzó el máximo de notas de voz de hoy. Responde por texto.` });
        }
        const apiKey = await loadVoiceApiKey(ctx.companyId);
        if (!apiKey) {
          ctx.voiceUnavailableThisTurn = true;
          return JSON.stringify({ ok: false, error: `${internal}falta la clave de voz. Responde por texto.` });
        }
        // El cliente ve «grabando audio…» mientras se genera.
        ctx.typingState = "recording";
        ctx.refreshTyping?.();
        const note = await generateVoiceNote(ctx.companyId, apiKey, tool, spoken);
        ctx.voiceSentThisTurn = true;
        ctx.outbox.push({ kind: "media", mediaUrl: note.url, mediaKind: "audio", voice: { seconds: note.seconds, transcript: spoken } });
        return JSON.stringify({ ok: true, note: okNote });
      } catch (err) {
        ctx.voiceUnavailableThisTurn = true;
        ctx.typingState = "composing";
        ctx.refreshTyping?.();
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[agent] nota de voz falló (company=${ctx.companyId}): ${reason}`);
        // Falla de la cuenta de voz (clave, créditos, voz borrada): el dueño debe saberlo.
        if (err instanceof VoiceError) warnVoiceFailure(ctx, reason);
        return JSON.stringify({ ok: false, error: `${internal}no se pudo generar la nota de voz. Responde por texto.` });
      }
    }

    default:
      return JSON.stringify({ ok: false, error: `herramienta desconocida: ${name}` });
  }
}
