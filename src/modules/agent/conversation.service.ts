/**
 * Persistencia de conversaciones del agente.
 *
 * Reemplaza el `staticData.customers` de n8n: cada cliente (por telefono) tiene
 * un Customer + una Conversation con `state` (JSON) y un historial real de
 * ConversationMessage que se le pasa a OpenAI cada turno.
 */

import { callHistoryText } from "./call-status";
import { emitBusinessEvent } from "../outgoing-webhooks/outgoing-webhooks.service";
import { customerWaGroupsSelect, toCustomerWaGroups } from "../whatsapp-groups/customer-groups";
import { Prisma, ConversationRole, ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { WA_CHANNEL, lineChannel, waChannelWhere } from "../../lib/wa-channel";
import { CANCEL_REASON, cancelPendingReminders, scheduleReminder } from "../scheduler/scheduler.service";
import { env } from "../../config/env";
import { AppError } from "../../lib/app-error";
import { socketService, SOCKET_EVENTS } from "../../lib/socket";
import { deleteCustomer } from "../customers/customers.service";
import { loadWhatsappSender, sendText, sendMedia, sendReaction, sendTyping, webSender } from "./outbound";
import { applyFirma } from "./firma";
import { resolveAdDescriptions, adInfoFor } from "../ad-catalog/ad-catalog.service";
import { normalizePhoneDigits } from "../../lib/identifier";
import { decodeEntities } from "../../lib/html-entities";
import { resolveAiSettings } from "../../lib/ai-providers";
import { transcribeAudio } from "./audio-transcribe";
import { onMessageDeliveryFailed } from "./invite-delivery";
import type { ChatMessage } from "../../lib/openai";
import { chatChannelsOf } from "../whatsapp-lines/lines.core";
import { sendOwnerNotice } from "../whatsapp-lines/owner-notice";

/** Estado conversacional persistido en Conversation.state (equivalente al customer.* de n8n). */
export interface ConversationState {
  status?: string;            // NUEVO, INTERESADO, ESPERANDO_PAGO, ENTREGADO, etc.
  selectedProductId?: string | null;
  /** Cliente que acaba de llegar desde un anuncio (cada clic nuevo, no solo el primero).
   *  `pending` lo consume el motor de flujos al evaluar disparadores (onAdLead) una sola vez. */
  adLead?: { adSourceId: string; adTitle: string | null; entryId: string | null; pending: boolean; at: string } | null;
  /** Pedido pendiente de pago recién registrado (para marcarlo PAGADO al aprobar el pago). */
  pendingOrderId?: string | null;
  /** Resumen del carrito REAL, refrescado en cada turno (rubros de carrito). */
  cartText?: string | null;
  // Precio personal de ESTE cliente (el agente lo ofrece/cobra/valida). Lo escribe el
  // scheduler.worker al enviar un recordatorio con offerPrice (source «reminder») o una
  // persona del negocio: leído de su mensaje en el chat («asesor»), puesto en la pestaña
  // Contacto («manual») o por el Copiloto («copiloto»); ver advisor-offer.ts. O el propio
  // agente al acordar una rebaja en el chat («agente»; ver agreed-price.ts). Se limpia
  // al aprobar el pago.
  activeOffer?: { productId?: string | null; priceText: string; at?: string; source?: string } | null;
  /** Última rebaja bajo el mínimo ya avisada al dueño («productId:monto»), para no repetir el aviso. */
  agreedPriceAlert?: string | null;
  lastPaymentPromptAt?: string | null;
  pendingAction?: string | null;
  /** Último aviso al dueño «cliente escribió en un chat en atención humana» (freno anti-spam). */
  humanAlertAt?: string | null;
  /** Etapa que tenía el chat antes de derivar a humano (para restaurarla al reactivar el bot). */
  statusBeforeHandoff?: string | null;
  /** Motivo de la última derivación ya atendida por un asesor (el prompt lo menciona tras reactivar). */
  lastHumanReason?: string | null;
  /** Momento en que un asesor devolvió el control al bot (reactivar). */
  botResumedAt?: string | null;
  offerExpiresAt?: string | null;
  /** Productos cuya ficha ya se envió en esta conversación (evita reenviarla). */
  presentedProductIds?: string[];
  /** Productos cuya multimedia ya se envió en esta conversación. */
  mediaSentProductIds?: string[];
  /** Producto relacionado (cross-sell) ofrecido tras la última entrega; da contexto al agente. */
  offeredCrossSellProductId?: string | null;
  /** Horarios de cita que el agente ya ofreció (consultar_disponibilidad): los resultados de
   *  tools no sobreviven entre turnos y el cliente elige "a las 3" en el siguiente. Se limpia al agendar. */
  offeredSlots?: { productId: string; at: string; slots: Array<{ startsAt: string; label: string }> } | null;
  /** Memoria durable: productos que el cliente YA compró y recibió (de comprobantes APROBADOS).
   *  Se recalcula cada turno; no depende del historial reciente (los últimos 16 mensajes). */
  purchasedProductIds?: string[];
  /** Resultados de Acciones HTTP ejecutadas por el agente en este chat (por slug de acción): variables aplanadas. */
  httpResults?: Record<string, Record<string, string>> | null;
  /** Acciones HTTP que esperan la confirmación del cliente: llave (acción + datos) → cuándo se pidió (ms). */
  httpPendingConfirm?: Record<string, number> | null;
  /** Datos leídos del último comprobante (visión): monto, hora, N° operación y código de seguridad. */
  lastReceipt?: {
    amountText?: string | null;
    time?: string | null;
    operationNumber?: string | null;
    securityCode?: string | null;
    mediaUrl?: string | null;
    at?: string;
  } | null;
  /** Compra que el cliente dejó a medias en la tienda web y se está recuperando por WhatsApp (store-recovery.service.ts). */
  webCart?: {
    storeOrderId: string; productIds: string[]; productName: string; price: number; priceText: string; linkUrl: string | null; at: string;
    /** "chat" = contexto cargado porque el cliente usa su chat (no salió un aviso de recuperación). */
    via?: "chat";
    /** Detalle del pedido web para el agente: productos, método elegido, estado y rechazo de Mercado Pago. */
    items?: { name: string; priceText: string; extra?: boolean }[];
    method?: string | null;
    status?: string | null;
    rejection?: { reason: string; attempts: number } | null;
  } | null;
  /** Lo último que el cliente buscó en el buscador de la tienda web (store-song-search.ts). */
  webSearches?: string[] | null;
  /** Recompra (repurchase.ts): `at` de la captura que reabrió una venta ya cerrada. */
  saleReopenedAt?: string | null;
  /** Recompra: `at` de la captura que reabrió la venta sin poder saber qué producto pagó. */
  repurchaseUnknownAt?: string | null;
  /** Pagos aprobados en ESTE chat (cada línea es independiente): de aquí salen la entrega y el correo. */
  approvedReceiptIds?: string[];
  /** Última entrega real hecha en este chat. */
  lastDeliveryAt?: string | null;
  /** Cuándo el sistema pasó este chat a la lista de atención humana (sale-mute.ts). */
  saleMutedAt?: string | null;
  /** Llamadas a entregar_producto que no enviaron nada desde la última entrega real. */
  emptyDeliveries?: { count: number; since: string } | null;
  /** Si hay un reintento de validación de pago agendado (evita duplicar el PAYMENT_RECHECK). */
  pendingRecheckAt?: string | null;
  /** «La reviso yo»: pago ya reportado al dueño (hora del aviso y de la captura que lo originó). */
  paymentReview?: { at: string; receiptAt?: string | null; /** Registrado con el modo ausente: espera el aviso de ValidPay. */ away?: boolean } | null;
  /** «La reviso yo»: el dueño aprobó y falta confirmar al cliente si la entrega no le escribe. */
  ownerReviewConfirmPending?: boolean;
  /** La auto-validación (al llegar la imagen) ya gestionó el pago; el turno del modelo no debe re-hacerlo. */
  receiptAutoHandledAt?: string | null;
  /** Intentos fallidos de validación por falta de dato (Plin sin nombre): tras 3 se deriva a un asesor. */
  paymentAttempts?: number;
  /** Último dato que validar_pago le pidió al cliente (motivo y hora): si toca repetirlo, se deriva. */
  lastValidationAsk?: { kind: string; at: string } | null;
  /** `at` del pedido para el que ya se forzó validar_pago (una vez por pedido). */
  validationAskForcedAt?: string | null;
  /** SIMULACIÓN: productIds del combo capturados al validar pago (el carrito se cierra antes de entregar). */
  pendingDeliveryProductIds?: string[];
  /** Mercado Pago: preference del último link de pago enviado y su monto (para el webhook). */
  mpPreferenceId?: string | null;
  mpAmount?: number | null;
  /** Muestras que ya salieron en este chat (propias, de Drive o recortes). */
  samplesSent?: number;
  /** Archivos de Drive ya adjuntados a este cliente (un adjunto repetido sale como link). */
  driveAttachedIds?: string[];
  /** Mercado Pago: cuándo recibió el cliente el último link de pago (el agente lo ve en su contexto). */
  mpLinkSentAt?: string | null;
  /** Monto SIN comisión con el que salió ese link (se compara con el monto vigente). */
  mpLinkBaseAmount?: number | null;
  /** Vencimiento de ese link (null = no vence). */
  mpLinkExpiresAt?: string | null;
  /** Última entrega del acceso por correo (entregar_por_correo). */
  lastEmailDeliveryAt?: string | null;
  /** Correo al que se hizo la última entrega (evita re-detectar el mismo correo del historial como pedido nuevo). */
  lastEmailDeliveredTo?: string | null;
  /** Correo que el cliente escribió para recibir su acceso y que aún no se envió
   *  (p. ej. lo mandó junto al comprobante y el pago se aprobó en 2º plano). */
  pendingDeliveryEmail?: string | null;
  /** Seguimiento inteligente: desde este instante la secuencia de recordatorios empieza de
   *  cero (pago aprobado o reinicio); los pasos enviados antes ya no cuentan. */
  followupResetAt?: string | null;
  /** Seguimiento pospuesto a pedido del cliente (tool posponer_seguimiento): hasta `until`
   *  no salen recordatorios; ese día se envía `body` y la secuencia sigue desde ahí. */
  followupPostponed?: { until: string; body: string; setAt: string } | null;
  /** Registro de los últimos turnos del agente: herramientas que llamó, si alguna devolvió
   *  error y qué guardias del sistema actuaron (lo muestra leer_conversacion del Copiloto). */
  turnLog?: Array<{
    at: string;
    tools: Array<{ tool: string; ok: boolean; error?: string; sistema?: boolean }>;
    guards?: string[];
  }>;
  /** SIMULACIÓN con «Envíos»: pedido de muestra para probar adelanto y saldo sin crear pedidos reales. */
  simOrder?: {
    orderCode: string;
    status: string;
    total: number;
    advance: number;
    paid: number;
    deliveryType?: string | null;
    courier?: string | null;
    agencyName?: string | null;
    agencyAddress?: string | null;
  } | null;
  [key: string]: unknown;
}

export interface LoadedConversation {
  customerId: string;
  conversationId: string;
  state: ConversationState;
  botPaused: boolean;
  lastInboundId: string | null;
  /** true si el Customer se creó en esta llamada (lead nuevo → enriquecer). */
  isNewCustomer: boolean;
}

export function normalizePhone(value: string) {
  const digits = value.replace(/\D/g, "");
  return digits.startsWith("+") ? digits : `+${digits}`;
}

/**
 * Resuelve (o crea) el Customer y la Conversation para un telefono entrante.
 * Devuelve null si el inbound ya fue procesado (idempotencia por messageId).
 */
export async function loadOrCreateConversation(
  companyId: string,
  fromPhone: string,
  inboundId: string | null,
  /** Línea adicional por la que llegó el mensaje. Sin valor = línea principal (el chat de siempre). */
  lineId: string | null = null,
): Promise<LoadedConversation> {
  const phone = normalizePhone(fromPhone);
  // Un chat por línea: la principal usa el canal "whatsapp" y cada línea adicional el suyo.
  const channel = lineChannel(lineId);

  // find→upsert para saber si el lead es NUEVO (dispara el enriquecimiento).
  const existingCustomer = await prisma.customer.findUnique({
    where: { companyId_phone: { companyId, phone } },
    select: { id: true },
  });
  const customer = await prisma.customer.upsert({
    where: { companyId_phone: { companyId, phone } },
    update: { lastInteractionAt: new Date() },
    create: {
      companyId,
      phone,
      status: "activo",
      lastInteractionAt: new Date(),
      metadata: { origin: "agent-inbound" },
    },
    select: { id: true },
  });

  const conversation = await prisma.conversation.upsert({
    where: {
      companyId_customerId_channel: { companyId, customerId: customer.id, channel },
    },
    update: { lastMessageAt: new Date() },
    create: { companyId, customerId: customer.id, channel, state: {}, ...(lineId ? { lineId } : {}) },
    select: { id: true, state: true, botPaused: true, lastInboundId: true },
  });
  // Webhooks salientes: primer contacto de este número (no-op sin webhooks).
  if (!existingCustomer) void emitBusinessEvent(companyId, "cliente.nuevo", { customerId: customer.id, conversationId: conversation.id });

  return {
    customerId: customer.id,
    conversationId: conversation.id,
    state: (conversation.state as ConversationState) ?? {},
    botPaused: conversation.botPaused,
    lastInboundId: conversation.lastInboundId,
    isNewCustomer: !existingCustomer,
  };
}

/** Marca el ultimo inbound procesado (idempotencia). */
export async function markInboundProcessed(conversationId: string, inboundId: string | null) {
  if (!inboundId) return;
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { lastInboundId: inboundId },
  });
}

export async function saveState(conversationId: string, state: ConversationState) {
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { state: state as Prisma.InputJsonValue, lastMessageAt: new Date() },
  });
}

/**
 * Limpia en el estado la derivación a humano cuando el bot vuelve a tomar el chat.
 * Sin esto, `status: "ASESOR_HUMANO"` quedaba pegado y el bloque post-turno del
 * agente volvía a pausar el chat (y a reenviar el aviso viejo) con cada mensaje
 * del cliente, aunque el modelo no hubiera derivado. Devuelve true si cambió algo.
 */
export function clearHumanHandoff(state: ConversationState, now = new Date()): boolean {
  let changed = false;
  const pending = typeof state.pendingAction === "string" ? state.pendingAction : "";
  if (pending.startsWith("HUMAN") || pending.startsWith("Entrega manual")) {
    const reason = pending.startsWith("HUMAN") ? humanReasonOf(state, true) : pending;
    state.lastHumanReason = reason || null;
    delete state.pendingAction;
    changed = true;
  }
  if (state.status === "ASESOR_HUMANO") {
    const prev = state.statusBeforeHandoff;
    if (prev && prev !== "ASESOR_HUMANO") state.status = prev;
    else if (state.lastPaymentPromptAt) state.status = "ESPERANDO_PAGO";
    else if (state.selectedProductId || (Array.isArray(state.presentedProductIds) && state.presentedProductIds.length)) state.status = "INTERESADO";
    else delete state.status;
    changed = true;
  }
  if (changed) {
    delete state.statusBeforeHandoff;
    state.botResumedAt = now.toISOString();
  }
  return changed;
}

export async function setBotPaused(
  companyId: string,
  conversationId: string,
  paused: boolean,
  opts: { reason?: string | null } = {},
) {
  // Al reactivar: limpiar la derivación en el MISMO update (panel, comando BOT por
  // WhatsApp y copiloto pasan todos por aquí).
  let stateData: { state: ConversationState } | null = null;
  let wasPaused = false;
  if (!paused) {
    const current = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { state: true, botPaused: true } });
    wasPaused = current?.botPaused === true;
    const state = ((current?.state as ConversationState | null) ?? {}) as ConversationState;
    if (clearHumanHandoff(state)) stateData = { state };
  }
  const updated = await prisma.conversation.update({
    where: { id: conversationId },
    data: { botPaused: paused, status: paused ? "HUMAN" : "OPEN", ...(stateData ? { state: stateData.state as Prisma.InputJsonValue } : {}) },
    select: { customerId: true },
  });
  // Webhooks salientes (no-op sin webhooks). Un aviso por chat cada 2 minutos como máximo.
  void emitBusinessEvent(companyId, paused ? "chat.pasado_a_humano" : "chat.devuelto_al_bot", {
    conversationId,
    customerId: updated.customerId,
    extra: { motivo: opts.reason ?? null },
    dedupe: String(Math.floor(Date.now() / 120_000)),
  });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, {
    conversationId,
    botPaused: paused,
    // Motivo de la derivación (si vino de derivar_humano): el panel lo muestra
    // como toast para que la pausa nunca sea silenciosa (clave en chat web).
    ...(opts.reason ? { humanReason: opts.reason } : {}),
  });
  // Al pasar a atención humana (derivación, "tomar control" o muteado), cancelar
  // los recordatorios de seguimiento pendientes: no queremos que un bot moleste a
  // un cliente que ya está con una persona. PAYMENT_RECHECK se mantiene (interno).
  if (paused) {
    try {
      await cancelPendingReminders(companyId, updated.customerId, [
        ScheduledMessageType.ABANDONED_CART,
        ScheduledMessageType.LEFT_ON_READ,
        ScheduledMessageType.OFFER_COUNTDOWN,
        ScheduledMessageType.POST_SALE,
        ScheduledMessageType.CUSTOM,
        ScheduledMessageType.FLOW_TIMEOUT,
      ], { reason: CANCEL_REASON.humanTakeover });
    } catch (err) {
      console.warn("[agent] cancelar recordatorios al pausar falló:", err instanceof Error ? err.message : err);
    }
  } else if (wasPaused) {
    // Al devolver el chat al bot se repone el seguimiento que la pausa canceló (si aplica).
    // Solo si de verdad estaba pausado: «reactivar» un chat activo no reinicia su serie.
    // Import diferido: agent.service ya importa este módulo.
    void import("./agent.service").then((m) => m.resumeFollowups(companyId, conversationId)).catch(() => undefined);
  }
}

/**
 * Motivo persistente de la atención humana (state.pendingAction = "HUMAN[ORIGEN]: razón"),
 * el mismo que escribe derivar_humano: así listar_conversaciones y el panel lo muestran
 * aunque el evento de socket ya haya pasado. `null` lo limpia solo si lo puso ese origen.
 * No toca lastMessageAt (no reordena la lista).
 */
export async function setHumanReason(conversationId: string, origin: string, reason: string | null) {
  const convo = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { state: true } });
  if (!convo) return;
  const state = ((convo.state as ConversationState) ?? {}) as ConversationState;
  const tag = `HUMAN[${origin}]`;
  if (reason === null) {
    if (typeof state.pendingAction !== "string" || !state.pendingAction.startsWith(tag)) return;
    state.pendingAction = null;
  } else {
    state.pendingAction = `${tag}: ${reason}`.trim();
  }
  await prisma.conversation.update({ where: { id: conversationId }, data: { state: state as Prisma.InputJsonValue } });
}

/** Persiste un mensaje y emite el evento de tiempo real al panel. */
export async function recordMessage(opts: {
  companyId: string;
  customerId: string;
  conversationId: string;
  role: ConversationRole;
  message?: string | null;
  mediaUrl?: string | null;
  mediaType?: string | null;
  /** Nombre visible del documento adjunto. */
  fileName?: string | null;
  productId?: string | null;
  rawPayload?: Prisma.InputJsonValue;
  gatewayId?: string | null;
  deliveryStatus?: string | null;
  wamid?: string | null;
  quotedWamid?: string | null;
  quotedPreview?: string | null;
  /** Solo en el aviso de una llamada de WhatsApp (ver call-status.ts). */
  callStatus?: string | null;
  /** Nota silenciosa: queda en el chat pero no lo sube en la lista ni avisa como mensaje nuevo. */
  silent?: boolean;
}): Promise<string> {
  const created = await prisma.conversationMessage.create({
    data: {
      companyId: opts.companyId,
      customerId: opts.customerId,
      conversationId: opts.conversationId,
      role: opts.role,
      // Nunca guardar entidades HTML (`&quot;`): venga de donde venga, el texto queda limpio.
      message: opts.message ? decodeEntities(opts.message) : null,
      mediaUrl: opts.mediaUrl ?? null,
      mediaType: opts.mediaType ?? null,
      fileName: opts.fileName ?? null,
      productId: opts.productId ?? null,
      gatewayId: opts.gatewayId ?? null,
      deliveryStatus: opts.deliveryStatus ?? null,
      wamid: opts.wamid ?? null,
      quotedWamid: opts.quotedWamid ?? null,
      quotedPreview: opts.quotedPreview ?? null,
      ...(opts.callStatus ? { callStatus: opts.callStatus } : {}),
      ...(opts.rawPayload !== undefined ? { rawPayload: opts.rawPayload } : {}),
    },
    select: { id: true, role: true, message: true, mediaUrl: true, mediaType: true, fileName: true, createdAt: true, deliveryStatus: true, quotedPreview: true, callStatus: true },
  });
  // Subir el chat al tope de la lista: TODO mensaje (entrante, del bot, del humano,
  // respuesta rápida o recordatorio) actualiza lastMessageAt. listConversations ordena
  // por este campo desc, así el panel se reordena en vivo.
  if (opts.silent) {
    // Solo refresca el chat si está abierto (sin reordenar ni saltar a él).
    socketService.emitToCompany(opts.companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
      conversationId: opts.conversationId,
      messageId: created.id,
    });
    return created.id;
  }
  await prisma.conversation
    .update({ where: { id: opts.conversationId }, data: { lastMessageAt: created.createdAt } })
    .catch(() => undefined);
  socketService.emitToCompany(opts.companyId, SOCKET_EVENTS.MESSAGE_NEW, {
    conversationId: opts.conversationId,
    customerId: opts.customerId,
    id: created.id,
    role: created.role,
    message: created.message,
    mediaUrl: created.mediaUrl,
    mediaType: created.mediaType,
    fileName: created.fileName,
    createdAt: created.createdAt,
    // El panel pinta el mensaje con este aviso, sin esperar la consulta: van los datos
    // que ya se conocen al guardarlo (el resto llega con la confirmación).
    deliveryStatus: created.deliveryStatus,
    quotedPreview: created.quotedPreview,
    callStatus: created.callStatus,
  });
  return created.id;
}

// ---------------------------------------------------------------------------
// Checks de entrega (webhook whatsapp_status / statuses de Meta) y reacciones
// ---------------------------------------------------------------------------
/** Escalera de estados: solo se hace UPGRADE (nunca read→delivered). */
const DELIVERY_RANK: Record<string, number> = { pending: 0, unknown: 0, sent: 1, delivered: 2, read: 3, played: 4 };

/**
 * Llaves válidas de un aviso de estado (id del envío y/o wamid). SMS Tools manda
 * id = 0 cuando el mensaje salió desde el celular o el aviso llegó antes de registrar
 * el envío: ese «0» no identifica nada y se descarta (queda el wamid).
 */
export function statusKeys(ids: Array<string | null | undefined>): string[] {
  return ids.map((v) => (v ?? "").trim()).filter((v) => v.length > 0 && !/^0+$/.test(v));
}

/**
 * Normaliza el estado del gateway a la escalera. «played» (el cliente escuchó el audio)
 * cuenta como leído, salvo con `keepPlayed`: los chats 1 a 1 lo guardan como un escalón más.
 */
export function normalizeDeliveryStatus(status: string, opts?: { keepPlayed?: boolean }): string | null {
  const s = status.toLowerCase();
  if (s === "played") return opts?.keepPlayed ? "played" : "read";
  if (["sent", "delivered", "read"].includes(s)) return s;
  if (["failed", "error", "rejected", "undelivered"].includes(s)) return "failed";
  return null;
}

/**
 * Aplica un estado de entrega a un mensaje por su gatewayId (id del gateway o
 * wamid). Solo upgrade por rango; "failed" siempre gana sobre pending/sent.
 * Emite MESSAGE_UPDATED para refrescar los checks del panel en vivo.
 */
export async function applyDeliveryStatus(ids: Array<string | null>, rawStatus: string): Promise<boolean> {
  const status = normalizeDeliveryStatus(rawStatus, { keepPlayed: true });
  const keys = statusKeys(ids);
  if (!status || !keys.length) return false;
  const msg = await prisma.conversationMessage.findFirst({
    where: { OR: [{ gatewayId: { in: keys } }, { wamid: { in: keys } }] },
    select: { id: true, companyId: true, conversationId: true, customerId: true, deliveryStatus: true, wamid: true, rawPayload: true },
  });
  if (!msg) return false;
  // PUENTE id↔wamid: el evento trae el par (id numérico del gateway + wamid de
  // WhatsApp). Los envíos SMS Tools van encolados (priority=2, sin wamid en la
  // respuesta), así que el wamid se APRENDE aquí — con él las reacciones/citas
  // (target_wamid/quoted_wamid) pueden anclar a los mensajes del bot.
  // El wamid es la llave NO numérica del par (el id del gateway es numérico).
  const learnedWamid = !msg.wamid ? keys.find((k) => !/^\d+$/.test(k)) ?? null : null;
  const current = msg.deliveryStatus ?? "pending";
  const isUpgrade =
    status === "failed"
      ? !["delivered", "read", "played", "failed"].includes(current) // ya llegó o ya avisado
      : (DELIVERY_RANK[status] ?? 0) > (DELIVERY_RANK[current] ?? -1); // no degradar ni repetir
  if (!isUpgrade && !learnedWamid) return false;
  await prisma.conversationMessage.update({
    where: { id: msg.id },
    data: {
      ...(isUpgrade ? { deliveryStatus: status } : {}),
      ...(learnedWamid ? { wamid: learnedWamid } : {}),
    },
  });
  if (!isUpgrade) return false;
  socketService.emitToCompany(msg.companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId: msg.conversationId,
    customerId: msg.customerId,
    id: msg.id,
    deliveryStatus: status,
  });
  // Invitación a un grupo que no llegó: el miembro deja de figurar como invitado.
  if (status === "failed") void onMessageDeliveryFailed(msg);
  return true;
}

/** Ancla una reacción emoji al mensaje target (por wamid); vacío la quita. */
export async function applyReaction(companyId: string, targetWamid: string, emoji: string): Promise<boolean> {
  const msg = await prisma.conversationMessage.findFirst({
    where: { companyId, OR: [{ wamid: targetWamid }, { gatewayId: targetWamid }] },
    select: { id: true, conversationId: true, customerId: true },
  });
  if (!msg) return false;
  await prisma.conversationMessage.update({
    where: { id: msg.id },
    data: { reaction: emoji.trim() || null },
  });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId: msg.conversationId,
    customerId: msg.customerId,
    id: msg.id,
    reaction: emoji.trim() || null,
  });
  return true;
}

/**
 * Transcripción MANUAL de un audio del chat (la pide el asesor, p. ej. en atención humana
 * o si la automática falló). Guarda el texto en el mensaje y avisa al panel; NO dispara
 * al agente. Si el mensaje ya tenía texto, la transcripción se agrega debajo.
 */
export async function transcribeConversationMessage(companyId: string, conversationId: string, messageId: string) {
  const msg = await prisma.conversationMessage.findFirst({
    where: { id: messageId, companyId, conversationId },
    select: { id: true, customerId: true, message: true, mediaUrl: true, mediaType: true },
  });
  if (!msg) throw new AppError("Mensaje no encontrado", 404);
  const isAudio = (msg.mediaType ?? "").toLowerCase() === "audio" || /\.(ogg|oga|opus|mp3|m4a|aac|wav)(\?|$)/i.test(msg.mediaUrl ?? "");
  if (!msg.mediaUrl || !isAudio) throw new AppError("Ese mensaje no es un audio", 400);
  const cfg = await prisma.agentConfig.findUnique({
    where: { companyId },
    select: { aiProvider: true, openaiModel: true, openaiApiKey: true, transcriptionApiKey: true, temperature: true },
  });
  const key = cfg ? resolveAiSettings(cfg).transcriptionApiKey : null;
  if (!key) throw new AppError("Para transcribir configura la key de OpenAI para audios en Agente IA → Modelo.", 422);
  const transcript = await transcribeAudio(key, msg.mediaUrl);
  if (!transcript?.trim()) throw new AppError("No se pudo transcribir el audio; intenta de nuevo.", 502);
  // Re-transcribir no duplica: la transcripción manual previa (🎙️ …) se reemplaza; el resto del texto se conserva.
  const base = (msg.message ?? "").replace(/\n?🎙️[\s\S]*$/u, "").trim();
  const text = base ? `${base}\n🎙️ ${transcript.trim()}` : `🎙️ ${transcript.trim()}`;
  await prisma.conversationMessage.update({ where: { id: msg.id }, data: { message: text } });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId,
    customerId: msg.customerId,
    id: msg.id,
    message: text,
  });
  return { id: msg.id, message: text };
}

/** Preview del mensaje citado (por wamid, misma empresa) para burbuja y contexto del agente. */
export async function resolveQuotedPreview(companyId: string, quotedWamid: string): Promise<string | null> {
  const quoted = await prisma.conversationMessage.findFirst({
    where: { companyId, OR: [{ wamid: quotedWamid }, { gatewayId: quotedWamid }] },
    select: { message: true, mediaType: true },
  });
  if (!quoted) return null;
  const text = (quoted.message ?? "").replace(/\s+/g, " ").trim();
  if (text) return text.slice(0, 160);
  return quoted.mediaType ? `[${quoted.mediaType}]` : null;
}

/**
 * Actualiza el texto de un mensaje ya registrado (sin reemitir socket). Lo usa el
 * análisis de imagen para anotar en el mensaje del cliente QUÉ muestra la imagen,
 * de modo que buildHistory se lo pase al agente (que es texto-only).
 */
export async function annotateMessageText(messageId: string, text: string): Promise<void> {
  await prisma.conversationMessage
    .update({ where: { id: messageId }, data: { message: text } })
    .catch(() => undefined);
}

// -------------------------------------------------------------------------
// Lecturas para el panel admin (visor de conversaciones en tiempo real)
// -------------------------------------------------------------------------
const conversationSummarySelect = {
  id: true,
  status: true,
  botPaused: true,
  pinnedAt: true,
  favoriteAt: true,
  state: true,
  channel: true,
  lineId: true,
  lastMessageAt: true,
  openedAt: true,
  customer: {
    select: {
      id: true,
      phone: true,
      name: true,
      avatarUrl: true,
      waUsername: true,
      adSourceId: true,
      adTitle: true,
      lastAdSourceId: true,
      lastAdTitle: true,
      optOutAt: true,
      tagLinks: { select: { tag: { select: { id: true, name: true, color: true } } } },
      whatsappGroupLinks: customerWaGroupsSelect,
    },
  },
  messages: {
    orderBy: { createdAt: "desc" as const },
    take: 1,
    select: { message: true, role: true, createdAt: true },
  },
} satisfies Prisma.ConversationSelect;

/** Precio personal vigente del chat, para el panel. null = no tiene. Puro. */
export function specialPriceOf(state: ConversationState | null | undefined): { productId: string | null; priceText: string; source: string; at: string | null } | null {
  const o = state?.activeOffer;
  if (!o?.priceText || !/\d/.test(o.priceText)) return null;
  return { productId: o.productId ?? null, priceText: o.priceText, source: o.source ?? "reminder", at: o.at ?? null };
}

type ConversationSummaryRow = Prisma.ConversationGetPayload<{ select: typeof conversationSummarySelect }>;

function serializeConversationSummary(c: ConversationSummaryRow, adMap: Map<string, string>) {
  return {
    id: c.id,
    status: c.status,
    botPaused: c.botPaused,
    pinnedAt: c.pinnedAt,
    favoriteAt: c.favoriteAt,
    channel: c.channel,
    // Línea adicional de WhatsApp del chat (null = principal o chat web).
    lineId: c.lineId,
    // Etapa del embudo (state.status). Distinto de `status` (OPEN/HUMAN/CLOSED).
    funnelStatus: ((c.state as ConversationState) ?? {}).status ?? null,
    humanReason: humanReasonOf(c.state as ConversationState, c.botPaused),
    // Precio personal de este cliente (oferta de recordatorio o precio acordado por un asesor).
    specialPrice: specialPriceOf(c.state as ConversationState),
    lastMessageAt: c.lastMessageAt,
    openedAt: c.openedAt,
    customer: serializeCustomerWithTags(c.customer, adMap),
    lastMessage: c.messages[0] ?? null,
  };
}

export type ConversationSummary = ReturnType<typeof serializeConversationSummary>;

const CONVERSATIONS_DEFAULT_LIMIT = 50;
const CONVERSATIONS_MAX_LIMIT = 100;

export interface ConversationListQuery {
  /** Búsqueda por nombre, usuario de WhatsApp o teléfono (dígitos). */
  q?: string;
  /** Etapa del embudo (state.status) o los especiales HUMANO / NO_CONTACTAR. */
  status?: string;
  tagId?: string;
  adSourceId?: string;
  /** Línea de WhatsApp: "main" = la principal; id = una línea adicional. */
  lineId?: string;
  /** Solo chats marcados como favoritos. */
  favorite?: boolean;
  sortBy?: "last" | "opened";
  dir?: "asc" | "desc";
  offset?: number;
  limit?: number;
}

export interface ConversationListPage {
  items: ConversationSummary[];
  /** Conversaciones que cumplen el filtro (fijadas incluidas). */
  total: number;
  hasMore: boolean;
  nextOffset: number;
}

/** `channels` = canales de chat del negocio (chatChannelsOf): WhatsApp de todas sus líneas y web. */
function conversationListWhere(companyId: string, q: ConversationListQuery, channels: string[]): Prisma.ConversationWhereInput {
  const where: Prisma.ConversationWhereInput = { companyId, channel: { in: channels } };
  const customer: Prisma.CustomerWhereInput = {};
  const term = (q.q ?? "").trim();
  if (term) {
    const digits = normalizePhoneDigits(term);
    customer.OR = [
      { name: { contains: term, mode: "insensitive" } },
      { waUsername: { contains: term, mode: "insensitive" } },
      ...(digits ? [{ phone: { contains: digits } }] : []),
    ];
  }
  if (q.tagId) customer.tagLinks = { some: { tagId: q.tagId } };
  // Por anuncio: cualquier clic del cliente (no solo el primero).
  if (q.adSourceId) customer.adTouches = { some: { adSourceId: q.adSourceId } };
  if (q.favorite) where.favoriteAt = { not: null };
  // Por línea: la principal son los chats de WhatsApp sin línea (el chat web no cuenta).
  if (q.lineId === "main") Object.assign(where, { lineId: null, channel: WA_CHANNEL });
  else if (q.lineId) where.lineId = q.lineId;
  const status = (q.status ?? "").trim().toUpperCase();
  if (status === "HUMANO") where.botPaused = true;
  else if (status === "NO_CONTACTAR") customer.optOutAt = { not: null };
  else if (status) where.state = { path: ["status"], equals: status };
  if (Object.keys(customer).length) where.customer = customer;
  return where;
}

function hasListFilters(q: ConversationListQuery): boolean {
  return Boolean((q.q ?? "").trim() || q.status || q.tagId || q.adSourceId || q.favorite || q.lineId);
}

/**
 * Lista paginada del visor de Conversaciones (whatsapp + web; excluye el
 * simulador, canal "sim"). Sin filtros, la página 0 trae TODOS los fijados
 * (un chat fijado antiguo no desaparece) y luego los recientes; las páginas
 * siguientes solo recientes no fijados. Con búsqueda o filtros, los fijados
 * entran en el orden normal.
 */
export async function listConversationsPage(companyId: string, opts: ConversationListQuery = {}): Promise<ConversationListPage> {
  const limit = Math.max(1, Math.min(opts.limit ?? CONVERSATIONS_DEFAULT_LIMIT, CONVERSATIONS_MAX_LIMIT));
  const offset = Math.max(0, opts.offset ?? 0);
  const dir = opts.dir ?? "desc";
  const orderBy: Prisma.ConversationOrderByWithRelationInput[] =
    opts.sortBy === "opened" ? [{ openedAt: dir }, { id: "asc" }] : [{ lastMessageAt: dir }, { id: "asc" }];
  const where = conversationListWhere(companyId, opts, await chatChannelsOf(companyId));
  const filtered = hasListFilters(opts);
  const recentWhere: Prisma.ConversationWhereInput = filtered ? where : { ...where, pinnedAt: null };

  const [pinned, recent, totalRecent, totalAll] = await Promise.all([
    !filtered && offset === 0
      ? prisma.conversation.findMany({ where: { ...where, pinnedAt: { not: null } }, orderBy: { pinnedAt: "desc" }, select: conversationSummarySelect })
      : Promise.resolve([] as ConversationSummaryRow[]),
    prisma.conversation.findMany({ where: recentWhere, orderBy, skip: offset, take: limit, select: conversationSummarySelect }),
    prisma.conversation.count({ where: recentWhere }),
    filtered ? Promise.resolve(-1) : prisma.conversation.count({ where }),
  ]);
  const seen = new Set<string>();
  const rows: ConversationSummaryRow[] = [];
  for (const c of [...pinned, ...recent]) {
    if (seen.has(c.id)) continue;
    seen.add(c.id);
    rows.push(c);
  }
  const adMap = await resolveAdDescriptions(companyId);
  const nextOffset = offset + recent.length;
  return {
    items: rows.map((c) => serializeConversationSummary(c, adMap)),
    total: totalAll >= 0 ? totalAll : totalRecent,
    hasMore: nextOffset < totalRecent,
    nextOffset,
  };
}

/** Compat (copiloto y usos internos): fijados + los `limit` más recientes, como lista plana. */
export async function listConversations(companyId: string, limit = CONVERSATIONS_DEFAULT_LIMIT): Promise<ConversationSummary[]> {
  const page = await listConversationsPage(companyId, { limit: Math.min(limit, 500) });
  return page.items;
}

/**
 * Motivo de la derivación a humano (si el bot está pausado por derivar_humano):
 * state.pendingAction guarda "HUMAN[MOTIVO]: razón" — se normaliza para el panel.
 */
export function humanReasonOf(state: ConversationState | null | undefined, botPaused: boolean): string | null {
  if (!botPaused) return null;
  const pending = state?.pendingAction;
  if (typeof pending !== "string" || !pending.startsWith("HUMAN")) return null;
  const reason = pending.replace(/^HUMAN(\[[A-Z_]+\])?:\s*/, "").trim();
  if (pending.startsWith("HUMAN[NO_CONTACTAR]")) return `El cliente pidió que no le escriban${reason ? ` — ${reason}` : ""}`;
  return reason || null;
}

/**
 * Fija / desfija un chat en el panel (sin límite de fijados). Orden: fijado más
 * reciente primero. Scoped por empresa.
 */
export async function setConversationPinned(companyId: string, conversationId: string, pinned: boolean) {
  const pinnedAt = pinned ? new Date() : null;
  const r = await prisma.conversation.updateMany({ where: { id: conversationId, companyId }, data: { pinnedAt } });
  if (!r.count) throw new AppError("Conversación no encontrada", 404);
  socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, { conversationId, pinnedAt });
  return { pinnedAt };
}

/** Marca / desmarca un chat como favorito (filtro «Favoritos»; no altera el orden). */
export async function setConversationFavorite(companyId: string, conversationId: string, favorite: boolean) {
  const favoriteAt = favorite ? new Date() : null;
  const r = await prisma.conversation.updateMany({ where: { id: conversationId, companyId }, data: { favoriteAt } });
  if (!r.count) throw new AppError("Conversación no encontrada", 404);
  socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, { conversationId, favoriteAt });
  return { favoriteAt };
}

/**
 * Destaca / quita la estrella de un mensaje del chat (solo en el panel: no
 * depende del proveedor ni del wamid, funciona también en chat web).
 */
export async function setMessageStarred(companyId: string, conversationId: string, messageId: string, starred: boolean) {
  const msg = await prisma.conversationMessage.findFirst({
    where: { id: messageId, companyId, conversationId },
    select: { id: true, customerId: true },
  });
  if (!msg) throw new AppError("Mensaje no encontrado", 404);
  const starredAt = starred ? new Date() : null;
  await prisma.conversationMessage.update({ where: { id: msg.id }, data: { starredAt } });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId,
    customerId: msg.customerId,
    id: msg.id,
    starredAt,
  });
  return { starredAt };
}

/** Mensajes destacados de un chat (los destacados más recientes primero, tope 100). */
export async function listStarredMessages(companyId: string, conversationId: string) {
  const rows = await prisma.conversationMessage.findMany({
    where: { companyId, conversationId, starredAt: { not: null } },
    orderBy: [{ starredAt: "desc" }, { id: "desc" }],
    take: 100,
    select: conversationMessageSelect,
  });
  const quoted = await resolveQuotedIds(companyId, conversationId, rows);
  return rows.map((r) => serializeMessage(r, quoted));
}

/**
 * Marca / desmarca a un CLIENTE como "no contactar" (pidió que no le escriban).
 * Al marcar: optOutAt = ahora, se cancelan TODOS sus recordatorios pendientes
 * (incluidos los manuales) y, si se indica, se pausa el bot con ese motivo.
 * Al desmarcar: solo se limpia la marca (reactivar el bot es decisión aparte).
 * Campañas (WhatsApp y correo) y recordatorios automáticos respetan la marca
 * aunque el dueño reactive el bot.
 */
export async function setCustomerOptOut(
  companyId: string,
  customerId: string,
  optOut: boolean,
  opts: { pauseBot?: boolean; reason?: string } = {},
): Promise<{ cancelled: number }> {
  const r = await prisma.customer.updateMany({ where: { id: customerId, companyId }, data: { optOutAt: optOut ? new Date() : null } });
  if (!r.count) throw new AppError("Cliente no encontrado", 404);
  let cancelled = 0;
  if (optOut) {
    cancelled = await cancelPendingReminders(companyId, customerId, undefined, {
      includeManual: true,
      reason: "el cliente pidió no ser contactado",
    }).catch(() => 0);
    if (opts.pauseBot) {
      const convos = await prisma.conversation.findMany({
        where: { companyId, customerId, channel: { in: await chatChannelsOf(companyId) } },
        select: { id: true, state: true, botPaused: true },
      });
      for (const c of convos) {
        const state = ((c.state as ConversationState) ?? {}) as ConversationState;
        state.status = "ASESOR_HUMANO";
        state.pendingAction = `HUMAN[NO_CONTACTAR]: ${opts.reason ?? "marcado desde el panel"}`;
        await prisma.conversation.update({ where: { id: c.id }, data: { state: state as Prisma.InputJsonValue } });
        await setBotPaused(companyId, c.id, true, { reason: humanReasonOf(state, true) });
      }
    }
  }
  // Refrescar listas del panel (badge "No contactar").
  const convo = await prisma.conversation.findFirst({ where: { companyId, customerId }, orderBy: { lastMessageAt: "desc" }, select: { id: true } });
  if (convo) socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, { conversationId: convo.id, optOut });
  return { cancelled };
}

/** Aplana tagLinks → tags y resuelve el anuncio de origen (atribución CTWA). */
function serializeCustomerWithTags(
  customer: {
    id: string;
    phone: string;
    name: string | null;
    avatarUrl?: string | null;
    waUsername?: string | null;
    adSourceId?: string | null;
    adTitle?: string | null;
    lastAdSourceId?: string | null;
    lastAdTitle?: string | null;
    optOutAt?: Date | null;
    tagLinks: Array<{ tag: { id: string; name: string; color: string } }>;
    whatsappGroupLinks?: Parameters<typeof toCustomerWaGroups>[0];
  },
  adMap?: Map<string, string>,
) {
  const { tagLinks, whatsappGroupLinks, adSourceId, adTitle, lastAdSourceId, lastAdTitle, ...rest } = customer;
  return {
    ...rest,
    tags: tagLinks.map((l) => l.tag),
    // Grupos de WhatsApp en los que está (o fue invitado): se ven en la lista y la cabecera.
    waGroups: toCustomerWaGroups(whatsappGroupLinks),
    // Insignia: el ÚLTIMO anuncio por el que escribió (si no hay, el de origen).
    ad: adInfoFor(adMap ?? new Map(), lastAdSourceId ?? adSourceId, lastAdSourceId ? lastAdTitle : adTitle),
  };
}

/**
 * Resumen de UNA conversación, con el mismo shape que un item de listConversations.
 * Para el panel: al abrir un chat enlazado (p.ej. desde el CRM) que no está entre
 * los últimos 50 de la lista, el front lo resuelve por id sin paginar.
 */
export async function getConversationSummary(companyId: string, conversationId: string) {
  const c = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId, channel: { in: await chatChannelsOf(companyId) } },
    select: conversationSummarySelect,
  });
  if (!c) return null;
  const adMap = await resolveAdDescriptions(companyId);
  return serializeConversationSummary(c, adMap);
}


/**
 * Estado runtime fresco de una conversación (para el turno debounced del agente,
 * que corre desfasado del inbound y debe leer el estado más reciente).
 */
export async function getConversationRuntime(
  conversationId: string,
): Promise<{ state: ConversationState; botPaused: boolean; channel: string } | null> {
  const c = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: { state: true, botPaused: true, channel: true },
  });
  if (!c) return null;
  return { state: (c.state as ConversationState) ?? {}, botPaused: c.botPaused, channel: c.channel };
}

/** customerId de una conversación (para reset/cancelar recordatorios desde el panel). */
export async function getConversationCustomerId(
  companyId: string,
  conversationId: string,
): Promise<string | null> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { customerId: true },
  });
  return convo?.customerId ?? null;
}

/** Envía un mensaje manual (humano/asesor) al cliente por su canal y lo registra. */
/**
 * wamid utilizable de un mensaje para reaccionar/citar: la columna wamid, o el
 * gatewayId cuando ya ES un wamid (Meta guarda el wamid ahí; el id numérico de
 * SMS Tools no sirve — el wamid real se aprende del webhook de estados).
 */
function whatsappIdOf(row: { wamid: string | null; gatewayId: string | null }): string | null {
  if (row.wamid) return row.wamid;
  return row.gatewayId && !/^\d+$/.test(row.gatewayId) ? row.gatewayId : null;
}

export async function sendHumanReply(
  companyId: string,
  conversationId: string,
  message: string,
  opts?: { quoteMessageId?: string | null; source?: string | null; sourceData?: Record<string, string> },
): Promise<{ messageId: string; text: string }> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, channel: true, customerId: true, customer: { select: { phone: true } } },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);

  // Canal web: el mensaje viaja por socket al widget del visitante, no por WhatsApp.
  const sender = convo.channel === "web" ? webSender(convo.id) : await loadWhatsappSender(companyId, { conversationId: convo.id });
  if (!sender) throw new AppError("No hay una cuenta de WhatsApp activa para enviar", 422);

  // Responder CITANDO: resolver el wamid del mensaje citado (misma conversación)
  // y quién lo escribió ("" = cliente, "me" = propio) + preview para la burbuja.
  let quote: { wamid: string; from: "" | "me"; preview: string | null } | null = null;
  if (opts?.quoteMessageId) {
    const quoted = await prisma.conversationMessage.findFirst({
      where: { id: opts.quoteMessageId, companyId, conversationId },
      select: { wamid: true, gatewayId: true, role: true, message: true, mediaType: true },
    });
    if (!quoted) throw new AppError("El mensaje a citar no existe en esta conversación", 404);
    const wamid = whatsappIdOf(quoted);
    if (!wamid) {
      throw new AppError(
        "Aún no tengo el ID de WhatsApp de ese mensaje (llega con el ✓✓). Intenta en unos segundos.",
        409,
      );
    }
    const previewText = (quoted.message ?? "").replace(/\s+/g, " ").trim();
    quote = {
      wamid,
      from: quoted.role === "USER" ? "" : "me",
      preview: previewText ? previewText.slice(0, 160) : quoted.mediaType ? `[${quoted.mediaType}]` : null,
    };
  }

  const to = convo.customer.phone.replace(/\D/g, "");
  const text = (await applyFirma(companyId, message)) ?? message;
  const sent = await sendText(sender, to, text, quote ? { quoteWamid: quote.wamid, quoteFrom: quote.from } : undefined);
  const messageId = await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId,
    role: "ADMIN",
    message: text,
    // Los mensajes del asesor también ganan checks y son anclables (wamid se
    // aprende del webhook de estados vía el gatewayId).
    gatewayId: sent.gatewayId,
    deliveryStatus: sent.gatewayId ? "pending" : null,
    quotedWamid: quote?.wamid ?? null,
    quotedPreview: quote?.preview ?? null,
    // Origen del envío (p. ej. "copilot"): el ritmo anti-bloqueo del copiloto
    // cuenta sus propios mensajes por este campo. El panel no lo manda.
    // sourceData: datos del origen (p. ej. el grupo de una invitación) para el seguimiento.
    ...(opts?.source ? { rawPayload: { ...(opts.sourceData ?? {}), source: opts.source } } : {}),
  });
  return { messageId, text };
}

/**
 * Dispara "escribiendo…" (o lo corta) hacia el WhatsApp del cliente cuando el
 * ASESOR redacta en el panel. Best-effort: nunca lanza — un fallo del gateway
 * no debe romper la experiencia de tipeo. Canal web y Meta: no-op.
 */
export async function sendTypingState(
  companyId: string,
  conversationId: string,
  state: "composing" | "recording" | "paused",
): Promise<void> {
  try {
    const convo = await prisma.conversation.findFirst({
      where: { id: conversationId, companyId },
      select: { channel: true, customer: { select: { phone: true } } },
    });
    if (!convo || convo.channel === "web") return;
    const sender = await loadWhatsappSender(companyId, { conversationId });
    if (!sender) return;
    await sendTyping(sender, convo.customer.phone.replace(/\D/g, ""), state);
  } catch (err) {
    console.warn("[agent] sendTypingState error:", err instanceof Error ? err.message : err);
  }
}

/**
 * Reacciona (o quita la reacción, emoji "") a un mensaje del chat desde el
 * panel. El target se ancla por su wamid (USER: llega en el inbound; bot/asesor:
 * se aprende del webhook de estados — si aún no llegó, error legible).
 */
export async function reactToMessage(
  companyId: string,
  conversationId: string,
  messageId: string,
  emoji: string,
): Promise<void> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, channel: true, customerId: true, customer: { select: { phone: true } } },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);
  if (convo.channel === "web") throw new AppError("Las reacciones no están disponibles en el chat web", 422);

  const msg = await prisma.conversationMessage.findFirst({
    where: { id: messageId, companyId, conversationId },
    select: { id: true, role: true, wamid: true, gatewayId: true },
  });
  if (!msg) throw new AppError("Mensaje no encontrado", 404);
  const targetWamid = whatsappIdOf(msg);
  if (!targetWamid) {
    throw new AppError(
      "Aún no tengo el ID de WhatsApp de ese mensaje (llega con el ✓✓). Intenta en unos segundos.",
      409,
    );
  }

  const sender = await loadWhatsappSender(companyId, { conversationId });
  if (!sender) throw new AppError("No hay una cuenta de WhatsApp activa para enviar", 422);

  await sendReaction(sender, convo.customer.phone.replace(/\D/g, ""), {
    wamid: targetWamid,
    emoji: emoji.trim(),
    fromMe: msg.role !== "USER",
  });

  await prisma.conversationMessage.update({
    where: { id: msg.id },
    data: { ownReaction: emoji.trim() || null },
  });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId,
    customerId: convo.customerId,
    id: msg.id,
    ownReaction: emoji.trim() || null,
  });
}

/**
 * Programa un recordatorio MANUAL desde el panel de Conversaciones (atención
 * humana). Se marca metadata.manual=true para que el worker lo envíe aunque la
 * conversación esté en atención humana (botPaused) — a diferencia de los
 * recordatorios del agente, que se cancelan al pausar. Respeta el horario hábil.
 */
export async function scheduleManualReminder(
  companyId: string,
  conversationId: string,
  opts: { message: string; sendAt: Date; mediaUrl?: string | null; mediaType?: string | null },
) {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { customerId: true, company: { select: { timezone: true } } },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);
  const body = (opts.message ?? "").trim();
  if (!body && !opts.mediaUrl) throw new AppError("El recordatorio necesita un mensaje", 400);
  if (!(opts.sendAt instanceof Date) || isNaN(opts.sendAt.getTime()) || opts.sendAt.getTime() <= Date.now()) {
    throw new AppError("La fecha del recordatorio debe ser futura", 400);
  }

  const followup = await prisma.agentConfig.findUnique({
    where: { companyId },
    select: { followupConfig: true },
  });

  await scheduleReminder({
    companyId,
    customerId: convo.customerId,
    conversationId,
    type: ScheduledMessageType.CUSTOM,
    sendAt: opts.sendAt,
    body,
    mediaUrl: opts.mediaUrl ?? null,
    metadata: {
      manual: true,
      ...(opts.mediaType ? { mediaType: opts.mediaType } : {}),
    },
    timezone: convo.company?.timezone ?? "America/Lima",
    quietHours: (followup?.followupConfig as { quietHours?: unknown } | null)?.quietHours,
  });
}

/**
 * Envío manual de multimedia por el operador humano (botón adjuntar del panel).
 * El caption (si trae texto) se firma igual que el resto de salidas.
 */
export async function sendHumanMedia(
  companyId: string,
  conversationId: string,
  media: { mediaUrl: string; mediaKind: "image" | "video" | "audio" | "document" | "sticker"; caption?: string; fileName?: string },
  opts?: { source?: string | null },
): Promise<{ messageId: string }> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, channel: true, customerId: true, customer: { select: { phone: true } } },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);

  const sender = convo.channel === "web" ? webSender(convo.id) : await loadWhatsappSender(companyId, { conversationId: convo.id });
  if (!sender) throw new AppError("No hay una cuenta de WhatsApp activa para enviar", 422);

  const to = convo.customer.phone.replace(/\D/g, "");
  // Un sticker nunca lleva texto (ni firma): el caption se manda como mensaje aparte.
  const caption = media.mediaKind === "sticker" ? undefined : ((await applyFirma(companyId, media.caption)) ?? media.caption);
  const sent = await sendMedia(sender, to, media.mediaKind, media.mediaUrl, caption, media.fileName);
  if (media.mediaKind === "sticker" && media.caption?.trim()) {
    await sendHumanReply(companyId, conversationId, media.caption.trim(), { source: opts?.source ?? null }).catch(() => undefined);
  }
  const messageId = await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId,
    role: "ADMIN",
    message: caption ?? null,
    mediaUrl: media.mediaUrl,
    mediaType: media.mediaKind,
    fileName: media.mediaKind === "document" ? (media.fileName ?? null) : null,
    // Igual que el texto: checks de entrega vía el gatewayId.
    gatewayId: sent.gatewayId,
    deliveryStatus: sent.gatewayId ? "pending" : null,
    ...(opts?.source ? { rawPayload: { source: opts.source } } : {}),
  });
  return { messageId };
}

/**
 * Inicia una conversación saliente desde el panel (botón "Nueva conversación"):
 * crea o reutiliza el chat del número indicado, envía el primer mensaje como asesor
 * humano y lo deja visible en Conversaciones. Útil cuando el mensaje del cliente no
 * llegó al sistema (p. ej. durante un despliegue). NO pausa el bot: si el cliente
 * responde, el agente puede continuar.
 */
export async function startConversation(
  companyId: string,
  phone: string,
  message: string,
  opts?: { source?: string | null; /** Línea adicional por la que sale. Sin valor = principal. */ lineId?: string | null },
): Promise<{ conversationId: string }> {
  const normalized = normalizePhone(phone);
  if (normalized.replace(/\D/g, "").length < 8) {
    throw new AppError("Número de teléfono inválido", 400);
  }
  const text = message.trim();
  if (!text) throw new AppError("El mensaje no puede estar vacío", 400);

  const lineId = opts?.lineId || null;
  const sender = await loadWhatsappSender(companyId, lineId ? { lineId } : undefined);
  if (!sender) throw new AppError(lineId ? "Esa línea de WhatsApp no está disponible para enviar" : "No hay una cuenta de WhatsApp activa para enviar", 422);

  // Con línea: se abre (o se crea) el chat del cliente EN esa línea.
  const convo = await loadOrCreateConversation(companyId, normalized, null, lineId);

  const finalText = (await applyFirma(companyId, text)) ?? text;
  const sent = await sendText(sender, normalized.replace(/\D/g, ""), finalText);
  await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.conversationId,
    role: "ADMIN",
    message: finalText,
    gatewayId: sent.gatewayId,
    deliveryStatus: sent.gatewayId ? "pending" : null,
    ...(opts?.source ? { rawPayload: { source: opts.source } } : {}),
  });
  // Subir al tope de la lista + refrescar el panel en tiempo real.
  await prisma.conversation.update({
    where: { id: convo.conversationId },
    data: { lastMessageAt: new Date() },
  });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, {
    conversationId: convo.conversationId,
  });
  return { conversationId: convo.conversationId };
}

/**
 * Elimina un chat = elimina el LEAD/cliente por completo (historial, estado, y su
 * presencia en TODOS los CRM). Unifica el borrado: lo que se borra en Conversaciones
 * también desaparece del CRM y viceversa. Bloquea solo si el cliente tiene una venta
 * aprobada (comprobante APROBADO). Delega en deleteCustomer (cascade + eventos).
 */
export async function deleteConversation(companyId: string, conversationId: string): Promise<void> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, customerId: true },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);
  await deleteCustomer(companyId, convo.customerId);
}

/**
 * Elimina en lote varias conversaciones (selección masiva del panel). Aplica los
 * mismos guards por chat que deleteConversation: las que tienen pago asociado o
 * están esperando pago se omiten (no se borran) y se reportan con su motivo.
 */
export async function deleteConversations(
  companyId: string,
  ids: string[],
): Promise<{ deleted: string[]; skipped: Array<{ id: string; reason: string }> }> {
  const clean = [...new Set(ids.map((s) => String(s).trim()).filter(Boolean))];
  const deleted: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  for (const id of clean) {
    try {
      await deleteConversation(companyId, id);
      deleted.push(id);
    } catch (err) {
      const reason = err instanceof AppError ? err.message : "No se pudo eliminar";
      skipped.push({ id, reason });
    }
  }
  return { deleted, skipped };
}

/**
 * Reinicia el contexto de una conversación (para pruebas / comando "reset" del
 * cliente): borra historial, carrito y estado; reactiva el bot.
 */
export async function resetConversation(
  companyId: string,
  conversationId: string,
  customerId: string,
): Promise<void> {
  await prisma.conversationMessage.deleteMany({ where: { companyId, conversationId } });
  await prisma.cart.deleteMany({ where: { companyId, customerId } });
  await prisma.conversation.update({
    where: { id: conversationId },
    // followupResetAt: los recordatorios ya enviados no cuentan para la conversación nueva
    // (con "no repetir pasos" encendido la secuencia vuelve a empezar en el paso 1).
    data: { state: { followupResetAt: new Date().toISOString() }, status: "OPEN", botPaused: false, lastInboundId: null },
  });
  // Acciones HTTP "una vez por cliente": reiniciar libera el bloqueo (el historial se conserva).
  await prisma.httpActionRun
    .updateMany({ where: { companyId, customerId, idempotencyKey: { startsWith: "agent:" } }, data: { idempotencyKey: null } })
    .catch(() => undefined);
  socketService.emitToCompany(companyId, SOCKET_EVENTS.CONVERSATION_UPDATED, {
    conversationId,
    reset: true,
  });
}

/** Resuelve una conversación (whatsapp) por el teléfono del cliente. */
export async function findConversationByCustomerPhone(
  companyId: string,
  phone: string,
  /** Con varias líneas: se prefiere el chat del cliente en esta línea (null = la principal). */
  prefer?: { lineId: string | null },
) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length < 8) return null;
  let cust = await prisma.customer.findFirst({
    where: { companyId, phone: `+${digits}` },
    select: { id: true, phone: true },
  });
  if (!cust) {
    cust = await prisma.customer.findFirst({
      where: { companyId, phone: { contains: digits.slice(-9) } },
      select: { id: true, phone: true },
    });
  }
  if (!cust) return null;
  const select = { id: true, botPaused: true, status: true } as const;
  const preferred = prefer
    ? await prisma.conversation.findFirst({ where: { companyId, customerId: cust.id, channel: lineChannel(prefer.lineId) }, select })
    : null;
  const convo =
    preferred ??
    (await prisma.conversation.findFirst({
      where: { companyId, customerId: cust.id, channel: waChannelWhere() },
      select,
    }));
  return convo
    ? { id: convo.id, botPaused: convo.botPaused, status: convo.status, customerPhone: cust.phone }
    : null;
}

/** Teléfono del cliente de una conversación. */
export async function getConversationCustomerPhone(
  companyId: string,
  conversationId: string,
): Promise<string | null> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { customer: { select: { phone: true } } },
  });
  return convo?.customer.phone ?? null;
}

/** Envía un aviso al WhatsApp del dueño (número de notificación de pago). */
export async function notifyOwner(
  companyId: string,
  message: string,
  /** Chat o línea de la que trata el aviso: con varias líneas, sale por esa línea. */
  opts?: { conversationId?: string | null; lineId?: string | null },
): Promise<void> {
  await sendOwnerNotice(companyId, message, opts ?? {});
}

const MESSAGES_DEFAULT_LIMIT = 60;
const MESSAGES_MAX_LIMIT = 200;

export interface MessagesQuery {
  /** Cursor: solo mensajes ANTERIORES a esta fecha (createdAt del más viejo cargado). */
  before?: Date | string | null;
  limit?: number;
}

const conversationMessageSelect = {
  id: true,
  role: true,
  message: true,
  mediaUrl: true,
  mediaType: true,
  fileName: true,
  createdAt: true,
  // Checks de entrega, reacción anclada y preview de la cita (panel).
  deliveryStatus: true,
  reaction: true,
  quotedPreview: true,
  starredAt: true,
  // Resultado de la llamada (solo en avisos de llamada).
  callStatus: true,
  // wamid (normalizado abajo): el panel decide si un mensaje ya es
  // reaccionable/citable; ownReaction: la reacción del asesor.
  wamid: true,
  gatewayId: true,
  ownReaction: true,
  // Solo para resolver el id interno del mensaje citado (no se expone al panel).
  quotedWamid: true,
  // Solo para derivar encuesta/voto (no se expone al panel).
  rawPayload: true,
} satisfies Prisma.ConversationMessageSelect;

type MessageRow = Prisma.ConversationMessageGetPayload<{ select: typeof conversationMessageSelect }>;

/** Encuesta nativa enviada por un flujo / voto del cliente, derivados del rawPayload. */
export function pollFieldsOf(rawPayload: unknown): { poll?: { question: string; options: string[] }; pollVote?: true } {
  const raw = (rawPayload ?? null) as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") return {};
  if (raw.source === "poll" && typeof raw.question === "string" && Array.isArray(raw.options)) {
    return { poll: { question: raw.question, options: (raw.options as unknown[]).map(String) } };
  }
  const data = (raw.data ?? null) as Record<string, unknown> | null;
  const pollWamid = raw.poll_wamid ?? data?.poll_wamid;
  if (typeof pollWamid === "string" && pollWamid.trim()) return { pollVote: true };
  return {};
}

function serializeMessage({ gatewayId, rawPayload, quotedWamid, ...r }: MessageRow, quotedIds: Map<string, string> = new Map()) {
  return {
    ...r,
    // Mensajes viejos guardados con `&quot;` (antes del arreglo): se muestran limpios.
    message: r.message ? decodeEntities(r.message) : r.message,
    wamid: whatsappIdOf({ wamid: r.wamid, gatewayId }),
    // Id interno del mensaje citado (si vive en esta conversación): el panel salta a él.
    quotedMessageId: quotedWamid ? (quotedIds.get(quotedWamid) ?? null) : null,
    ...pollFieldsOf(rawPayload),
  };
}

/**
 * Resuelve en UNA consulta los ids internos de los mensajes citados por un tramo
 * (por wamid o por gatewayId, que en Meta es el propio wamid), solo dentro de la
 * misma conversación. Los que no están (muy antiguos, de otro chat) quedan sin id.
 */
async function resolveQuotedIds(companyId: string, conversationId: string, rows: MessageRow[]): Promise<Map<string, string>> {
  const wamids = Array.from(new Set(rows.map((r) => r.quotedWamid).filter((w): w is string => Boolean(w))));
  const map = new Map<string, string>();
  if (!wamids.length) return map;
  const found = await prisma.conversationMessage.findMany({
    where: { companyId, conversationId, OR: [{ wamid: { in: wamids } }, { gatewayId: { in: wamids } }] },
    select: { id: true, wamid: true, gatewayId: true },
  });
  for (const f of found) {
    if (f.wamid && wamids.includes(f.wamid)) map.set(f.wamid, f.id);
    if (f.gatewayId && wamids.includes(f.gatewayId)) map.set(f.gatewayId, f.id);
  }
  return map;
}

/**
 * Mensajes de una conversación por tramos (los más recientes primero en la
 * consulta, devueltos en orden cronológico). `before` pide el tramo anterior.
 * Con un número (compat copiloto) devuelve los primeros N en orden ascendente.
 */
export async function listConversationMessages(companyId: string, conversationId: string, opts: MessagesQuery): Promise<{ items: ReturnType<typeof serializeMessage>[]; hasMore: boolean }>;
export async function listConversationMessages(companyId: string, conversationId: string, limit?: number): Promise<ReturnType<typeof serializeMessage>[]>;
export async function listConversationMessages(
  companyId: string,
  conversationId: string,
  arg: number | MessagesQuery = 200,
) {
  if (typeof arg === "number") {
    const rows = await prisma.conversationMessage.findMany({
      where: { companyId, conversationId },
      orderBy: { createdAt: "asc" },
      take: arg,
      select: conversationMessageSelect,
    });
    const quoted = await resolveQuotedIds(companyId, conversationId, rows);
    return rows.map((r) => serializeMessage(r, quoted));
  }
  const limit = Math.max(1, Math.min(arg.limit ?? MESSAGES_DEFAULT_LIMIT, MESSAGES_MAX_LIMIT));
  const before = arg.before ? new Date(arg.before) : null;
  const rows = await prisma.conversationMessage.findMany({
    where: { companyId, conversationId, ...(before && !Number.isNaN(before.getTime()) ? { createdAt: { lt: before } } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: conversationMessageSelect,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit).reverse();
  const quoted = await resolveQuotedIds(companyId, conversationId, page);
  return { items: page.map((r) => serializeMessage(r, quoted)), hasMore };
}

/**
 * Construye el historial (ultimos N turnos) en formato OpenAI. Incluye los
 * mensajes del ASESOR HUMANO (rol ADMIN), mapeados como "assistant", para que el
 * bot tenga continuidad de lo que se conversó durante el control humano.
 */
/** Prefijo que marca, en el historial, los mensajes que escribió un asesor humano
 *  del equipo (rol ADMIN: take-over manual o respuestas rápidas). El system prompt
 *  explica este marcador para que el modelo no los confunda con sus propios mensajes. */
export const HUMAN_AGENT_TAG = "「Asesor humano del equipo」";

/** Prefijo que marca, en el historial, los recordatorios/seguimientos que el negocio
 *  programó y envió solo (no los redactó el modelo en un turno). Sin la marca el modelo
 *  los veía como mensajes "suyos" que no reconocía y a veces se disculpaba por ellos
 *  («mi mensaje anterior se mezcló con textos internos»). */
export const REMINDER_TAG = "「Seguimiento automático del negocio」";

type HistoryRow = {
  role: string;
  message: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  fileName: string | null;
  quotedPreview: string | null;
  rawPayload?: unknown;
  callStatus?: string | null;
};

export async function buildHistory(conversationId: string): Promise<ChatMessage[]> {
  const limit = env.AGENT_HISTORY_LIMIT;
  const rows = await prisma.conversationMessage.findMany({
    where: { conversationId, role: { in: ["USER", "ASSISTANT", "ADMIN"] } },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { role: true, message: true, mediaUrl: true, mediaType: true, fileName: true, quotedPreview: true, rawPayload: true, callStatus: true },
  });
  rows.reverse();
  return rows.map(historyMessageFor);
}

/** Una fila del chat → mensaje del historial que lee el modelo (función pura). */
export function historyMessageFor(r: HistoryRow): ChatMessage {
  {
    // USER = cliente. ADMIN (asesor humano/respuesta rápida) y ASSISTANT (el bot y los
    // recordatorios) son el lado del negocio = assistant; al ADMIN le anteponemos un
    // marcador para que el modelo sepa que lo escribió un humano, no él.
    const isUser = r.role === "USER";
    const isHuman = r.role === "ADMIN";
    const role: "user" | "assistant" = isUser ? "user" : "assistant";

    let content = decodeEntities((r.message ?? "").trim());
    // Llamada de WhatsApp: el modelo lee qué pasó, no el texto «📞 Te estoy llamando».
    const callText = isUser ? callHistoryText(r.callStatus) : null;
    if (callText) return { role, content: callText };
    // Imagen/video CON texto: el modelo debe saber que hubo un adjunto (si no, solo ve el
    // caption — p. ej. "[@Cliente]" — y trata una captura de pago como un mensaje vacío).
    if (content && r.mediaUrl && isUser) {
      const mk = (r.mediaType ?? "").toLowerCase();
      if (mk === "image" || mk === "") content = `[el cliente envió una imagen con este texto] ${content}`;
      else if (mk === "video") content = `[el cliente envió un video con este texto] ${content}`;
    }
    if (!content && r.mediaUrl) {
      const mediaKind = (r.mediaType ?? "").toLowerCase();
      const isAudio = mediaKind === "audio";
      const isSticker = mediaKind === "sticker";
      const isDocument = mediaKind === "document" || mediaKind === "pdf" || mediaKind === "other";
      const docName = r.fileName?.trim() ? `: ${r.fileName.trim()}` : "";
      content = isUser
        ? isAudio
          ? "[el cliente envió un audio que no se pudo transcribir: pídele amablemente que lo repita por texto]"
          : isSticker
            ? "[el cliente envió un sticker]"
            : isDocument
              ? `[el cliente envió un archivo${docName}]`
              : "[el cliente envió una imagen]"
        : isSticker
          ? "[se envió un sticker al cliente]"
          : isDocument
            ? `[se envió un archivo al cliente${docName}]`
            : "[se envió una imagen/archivo al cliente]";
    }
    if (isHuman) content = `${HUMAN_AGENT_TAG} ${content}`;
    // Recordatorio/seguimiento automático (lo graba el worker con source "reminder").
    const source = (r.rawPayload as { source?: unknown } | null | undefined)?.source;
    if (r.role === "ASSISTANT" && source === "reminder") content = `${REMINDER_TAG} ${content}`;
    // Respuesta citando: el agente recibe QUÉ citó el cliente (el panel pinta su
    // propio bloque de cita — este prefijo es solo para el contexto del modelo).
    if (isUser && r.quotedPreview) content = `[Responde citando: "${r.quotedPreview}"] ${content}`;
    return { role, content };
  }
}
