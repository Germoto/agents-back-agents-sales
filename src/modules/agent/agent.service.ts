/**
 * Orquestación del agente: punto de entrada del webhook inbound de WhatsApp.
 *
 * Resuelve el tenant por la cuenta SMS Tools que recibió el mensaje, carga la
 * conversación, corre el turno del agente y envía las respuestas por WhatsApp.
 * Reemplaza por completo el workflow de n8n.
 */

import { awayPaymentWaiting } from "./payment-methods";
import { PERSON_OFFER_SOURCES, noteAdvisorMessage } from "./advisor-offer";
import { AGENT_OFFER_SOURCE, agreedPriceGuard } from "./agreed-price";
import { paymentTextGuard } from "./payment-text-guard";
import { Prisma, ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { saleMuteDecision } from "./sale-mute";
import { env } from "../../config/env";
import { buildBotConfig } from "../bot/bot.service";
import { isCallId, type CallEvent, type InboundMessage, type TypingEvent } from "../../lib/smstools-client";
import { callNoticeStartsTurn, callResultStartsTurn, initialCallStatus } from "./call-status";
import { socketService, SOCKET_EVENTS } from "../../lib/socket";
import { persistInboundMedia } from "../../lib/inbound-media";
import {
  loadOrCreateConversation,
  normalizePhone,
  markInboundProcessed,
  recordMessage,
  annotateMessageText,
  buildHistory,
  saveState,
  setBotPaused,
  humanReasonOf,
  sendHumanReply,
  findConversationByCustomerPhone,
  resetConversation,
  getConversationRuntime,
  applyReaction,
  resolveQuotedPreview,
  type ConversationState,
  setCustomerOptOut,
  clearHumanHandoff,
  notifyOwner,
} from "./conversation.service";
import { consumePlatformAi, getPlatformAiQuota, warnPlatformAiExhausted } from "./platform-ai-quota";
import { loadWhatsappSender, senderForChat, sendText, sendMedia, sendTyping, webSender, type WhatsappSender } from "./outbound";
import { readReceiptImage } from "./receipt-vision";
import { describeSticker } from "./sticker-vision";
import { fulfillPendingDeliveryEmail } from "./email-delivery";
import { NO_RETRY_SOURCES } from "./delivery-policy";
import { sendOwnerNotice } from "../whatsapp-lines/owner-notice";
import { companyHasLines, findLineForInbound, lineInfoOfChannel, listLines, matchLine, samePhone, type LineRow } from "../whatsapp-lines/lines.core";
import { runAgentTurn, isInternalNote, stripAnswerLabel, looksLikeQuestion, disownsPreviousMessage, stripDisownSentences, recordTurnLog } from "./agent-runtime";
import { deliver, flushOutbox, gapMsFor, sleep } from "./delivery";
import { alertAiProviderFailure, notifyAiProviderRecovered } from "./ai-alerts";
import { notifyHumanChatMessage } from "./human-chat-alert";
import { chatLinkLine } from "../../lib/panel-url";
import { markOrderPaid, findPendingOrderForCustomer } from "../orders/orders.service";
import { symbolFor } from "../../lib/currency";
import {
  runFlowTurn,
  buildRealFlowIO,
  trailingUserText,
  resumeFlowOnPaymentOutcome,
  recheckFlowPayment,
  type FlowSessionState,
  getCustomerFlowVars,
  type FlowTurnResult,
} from "../flows/flow-engine";
import { createReviewReceipt, paymentPickFor, parseAmountNumber, tryApprovePayment, approveExternalPayment, muteCustomerToHuman, driveVideoInstead, autoSaleNotice, shouldDropFinalTextAfterPayment, shouldDropFinalTextAfterVoice, shippingOf, creditOrderPayment, voiceToolAvailable, type TurnContext } from "./agent-tools";
import { orderDueFor } from "../orders/order-money";
import { recordSaleForMeta } from "../meta-capi/meta-sales.service";
import { blockedFolderIdsFor, stripBlockedFolderLinks, drivePurchased, driveDocIdsIn, lockedDocumentIdsFor, stripLockedDocumentLinks } from "../drive/drive-guard";
import { driveFileIdsIn, stripDriveFileLinks, pickSiblingVideo } from "../drive/drive-link-guard";
import { getIndex } from "../drive/drive-index.service";
import { isHeavyDriveVideo } from "../drive/drive-video";
import { summarizeCart } from "./cart.service";
import { reopenSaleForNewReceipt } from "./repurchase";
import { cancelWebCartReminders, syncWebOrderContext, webCartOf } from "../storefront/store-recovery.service";
import { recentSongSearches } from "../storefront/store-song-search";
import { resolveCompanyIdByPhone } from "../public-payments/public-payments.service";
import { getLinkedPhone } from "../whatsapp-config/whatsapp-config.service";
import {
  scheduleReminder,
  CANCEL_REASON,
  FOLLOWUP_TYPES,
  cancelPendingReminders,
  lastSentSequenceStep,
  minutesFromNow,
} from "../scheduler/scheduler.service";
import { resolveReminderSequence, type ReminderType } from "./reminder-templates";
import { normalizeSmartFollowup, activePostpone, followupMemoryCutoff, resumeOffsets } from "../scheduler/smart-followup";
import { getEntitlements } from "../billing/entitlements";
import { gateNewLead } from "../billing/billing.service";
import { transcribeAudio } from "./audio-transcribe";
import { extractInboundUsername } from "./inbound-username";
import { enrichCustomerFromWhatsapp } from "../customers/lead-enrich.service";
import { consumePendingAdTouch, recordAdTouch } from "../ad-catalog/ad-touch.service";
import { applyCrmAndTagActions } from "../crm/crm.service";
import { waChannelWhere, isWhatsappChannel } from "../../lib/wa-channel";
import { loadChatPurchases, productIdsOf, mutedOnlyByOtherLine, stampReceiptChat } from "./chat-receipt";

interface FollowupConfig {
  abandonedCartHours?: number;
  leftOnReadMinutes?: number;
}

/**
 * Número de la lista de atención humana que vuelve a escribir: si su última compra es
 * más antigua que el plazo del negocio, se quita de la lista y se reactiva el chat.
 * Devuelve true cuando el bot debe atender este mensaje. Nunca lanza.
 */
async function releaseSaleMute(
  companyId: string,
  convo: { conversationId: string; customerId: string; botPaused: boolean; state: ConversationState },
  config: unknown,
  fromPhone: string,
  muted: string[],
): Promise<boolean> {
  try {
    const hours = (config as { agent?: { muteAfterSaleHours?: number | null } }).agent?.muteAfterSaleHours ?? null;
    if (!hours || hours <= 0) return false;
    const [allChats, purchases, advisor] = await Promise.all([
      prisma.conversation.findMany({ where: { companyId, customerId: convo.customerId }, select: { id: true, state: true } }),
      loadChatPurchases(companyId, convo.customerId, convo.conversationId),
      prisma.conversationMessage.findFirst({
        where: { conversationId: convo.conversationId, role: "ADMIN" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
    ]);
    // Líneas independientes: la compra y su fecha se miran solo en este chat.
    const chats = purchases.split ? allChats.filter((c) => c.id === convo.conversationId) : allChats;
    const receipt = purchases.mine.length ? purchases.mine.reduce((b, r) => (r.createdAt > b.createdAt ? r : b)) : null;
    const states = chats.map((c) => ((c.state as ConversationState | null) ?? {}) as ConversationState);
    const own = states[chats.findIndex((c) => c.id === convo.conversationId)] ?? convo.state;
    const decision = saleMuteDecision({
      hours,
      purchaseDates: [...states.flatMap((s) => [s.saleMutedAt, s.lastDeliveryAt]), receipt ? (receipt.validatedAt ?? receipt.createdAt) : null],
      hasPurchase: !!receipt || states.some((s) => Array.isArray(s.purchasedProductIds) && s.purchasedProductIds.length > 0),
      lastAdvisorAt: advisor?.createdAt ?? null,
      humanTag: typeof own.pendingAction === "string" && own.pendingAction.startsWith("HUMAN["),
    });
    if (decision !== "release") return false;
    const rest = muted.filter((n) => !isPhoneAllowed(fromPhone, [n]));
    await prisma.agentConfig.update({ where: { companyId }, data: { mutedNumbers: rest as Prisma.InputJsonValue } });
    const agentCfg = (config as { agent?: { mutedNumbers?: string[] } }).agent;
    if (agentCfg) agentCfg.mutedNumbers = rest;
    if (convo.botPaused) {
      await setBotPaused(companyId, convo.conversationId, false);
      convo.botPaused = false;
      // setBotPaused puede haber limpiado la derivación en el estado: se toma el vigente.
      const fresh = await prisma.conversation.findUnique({ where: { id: convo.conversationId }, select: { state: true } });
      if (fresh) convo.state = ((fresh.state as ConversationState | null) ?? {}) as ConversationState;
    }
    console.log(`[agent] ${fromPhone} sale de la lista de atención humana: su última compra pasó el plazo de ${hours} h`);
    return true;
  } catch (err) {
    console.warn("[agent] releaseSaleMute falló (sigue en atención humana):", err instanceof Error ? err.message : err);
    return false;
  }
}

/** Un asesor que escribió hace menos de esto sigue a cargo del chat. */
const ADVISOR_RECENT_MS = 24 * 60 * 60 * 1000;

/**
 * Número de la lista de atención humana por una compra hecha en OTRA línea: en este chat
 * es un lead nuevo y el bot lo atiende. El número NO sale de la lista (la otra línea
 * sigue con su asesor). Devuelve true cuando el bot debe atender. Nunca lanza.
 */
async function answersOtherLineBuyer(
  companyId: string,
  convo: { conversationId: string; customerId: string; botPaused: boolean; state: ConversationState },
  fromPhone: string,
): Promise<boolean> {
  try {
    const purchases = await loadChatPurchases(companyId, convo.customerId, convo.conversationId, convo.state);
    if (!purchases.split) return false;
    const advisor = await prisma.conversationMessage.findFirst({
      where: { conversationId: convo.conversationId, role: "ADMIN" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    const answers = mutedOnlyByOtherLine({
      totalPurchases: purchases.all.length,
      chatPurchases: purchases.mine.length,
      split: purchases.split,
      saleMutedHere: Boolean(convo.state.saleMutedAt),
      humanTag: typeof convo.state.pendingAction === "string" && convo.state.pendingAction.startsWith("HUMAN["),
      advisorRecent: !!advisor && Date.now() - advisor.createdAt.getTime() < ADVISOR_RECENT_MS,
    });
    if (!answers) return false;
    if (convo.botPaused) {
      await setBotPaused(companyId, convo.conversationId, false);
      convo.botPaused = false;
      const fresh = await prisma.conversation.findUnique({ where: { id: convo.conversationId }, select: { state: true } });
      if (fresh) convo.state = ((fresh.state as ConversationState | null) ?? {}) as ConversationState;
    }
    console.log(`[agent] ${fromPhone} está en atención humana por una compra en otra línea: el bot lo atiende en este chat`);
    return true;
  } catch (err) {
    console.warn("[agent] answersOtherLineBuyer falló (sigue en atención humana):", err instanceof Error ? err.message : err);
    return false;
  }
}

/** Match tolerante por sufijo de dígitos (cubre con/sin código de país). */
function isPhoneAllowed(fromPhone: string, allow: string[]): boolean {
  const a = fromPhone.replace(/\D/g, "");
  if (!a) return false;
  for (const raw of allow) {
    const b = String(raw).replace(/\D/g, "");
    if (!b) continue;
    if (a === b || a.endsWith(b) || b.endsWith(a)) {
      // evita falsos positivos por sufijos muy cortos
      if (Math.min(a.length, b.length) >= 8) return true;
    }
  }
  return false;
}

/** Comando del cliente para limpiar el contexto y probar de cero (como en n8n). */
function isResetCommand(text: string | null | undefined): boolean {
  const t = (text ?? "").trim().toLowerCase();
  return t === "reset" || t === "/reset" || t === "reiniciar" || t === "reinicia";
}

async function resolveCompanyByAccount(account: string | null): Promise<string | null> {
  if (!account) return null;
  // `account` puede ser el unique de SMS Tools o el phone_number_id de Meta
  // (el parser de Meta lo pone en ese campo para reutilizar esta resolución).
  const cfg = await prisma.whatsappConfig.findFirst({
    where: { isActive: true, OR: [{ account }, { metaPhoneNumberId: account }] },
    select: { companyId: true, company: { select: { isActive: true } } },
  });
  if (!cfg || !cfg.company.isActive) return null;
  return cfg.companyId;
}

/**
 * Igualdad de teléfono SEGURA para verificar la sesión (anti-colisión).
 * A diferencia de `isPhoneAllowed`/`phoneMatches` (sufijo laxo), solo acepta:
 *  - igualdad exacta normalizada, o
 *  - un hueco de código de país (1..3 dígitos) sobre un núcleo largo (>=9),
 *    ej. `51928818265` vs `928818265`. Así evitamos que un wid ajeno con sufijo
 *    parecido se cuele.
 */
function sessionPhoneEquals(a: string, b: string): boolean {
  const da = a.replace(/\D/g, "");
  const db = b.replace(/\D/g, "");
  if (!da || !db) return false;
  if (da === db) return true;
  const [short, long] = da.length <= db.length ? [da, db] : [db, da];
  const gap = long.length - short.length;
  if (gap >= 1 && gap <= 3 && short.length >= 9 && long.endsWith(short)) return true;
  return false;
}

// Cache del teléfono de la cuenta vinculada (getLinkedPhone llama a SMS Tools).
// Evita una llamada de red por cada inbound; se refresca cada SESSION_PHONE_TTL_MS
// y conserva el último valor conocido si SMS Tools falla (no descartar todo en outage).
const SESSION_PHONE_TTL_MS = 10 * 60 * 1000;
const sessionPhoneCache = new Map<string, { digits: string; ts: number }>();

/** Dígitos del teléfono de la sesión (cuenta vinculada), igual que filtra WA API. */
async function getSessionPhoneDigits(companyId: string): Promise<string | null> {
  const cached = sessionPhoneCache.get(companyId);
  if (cached && Date.now() - cached.ts < SESSION_PHONE_TTL_MS) return cached.digits;
  let phone: string | null = null;
  try {
    phone = await getLinkedPhone(companyId);
  } catch {
    phone = null;
  }
  if (phone) {
    const digits = phone.replace(/\D/g, "");
    if (digits) {
      sessionPhoneCache.set(companyId, { digits, ts: Date.now() });
      return digits;
    }
  }
  // Sin valor nuevo (outage o sin cuenta vinculada): usar el último conocido.
  return cached?.digits ?? null;
}

/**
 * Verifica que el inbound pertenezca a la SESIÓN (cuenta de WhatsApp vinculada)
 * de la empresa ya resuelta. Filtra TAL CUAL las pestañas de WhatsApp API: la
 * fuente de verdad es la cuenta vinculada (WhatsappConfig.account → getLinkedPhone),
 * NO el User.phone del admin. Así, si la empresa tiene varios números vinculados,
 * solo entra el de la sesión configurada; los demás se descartan.
 *  (a) si vino `account` → debe coincidir EXACTO con WhatsappConfig.account;
 *  (b) si no, el número receptor (wid) debe ser el de la cuenta vinculada;
 *  (c) sin cuenta vinculada conocida → fallback a User.phone (no descartar todo);
 *  (d) sin account ni wid → no verificable → descartar (fail-closed).
 */
async function verifyInboundSession(companyId: string, inbound: InboundMessage): Promise<boolean> {
  if (inbound.account) {
    const cfg = await prisma.whatsappConfig.findFirst({
      where: { companyId, isActive: true },
      select: { account: true, metaPhoneNumberId: true },
    });
    if (!cfg) return false;
    // SMS Tools: unique de la cuenta vinculada. Meta: phone_number_id (el
    // parser de Meta lo entrega en inbound.account).
    return (
      (!!cfg.account && cfg.account === inbound.account) ||
      (!!cfg.metaPhoneNumberId && cfg.metaPhoneNumberId === inbound.account)
    );
  }
  if (inbound.businessPhone) {
    const businessPhone = inbound.businessPhone;
    const sessionDigits = await getSessionPhoneDigits(companyId);
    if (sessionDigits) return sessionPhoneEquals(sessionDigits, businessPhone);
    // Fallback: sin cuenta vinculada conocida (o SMS Tools caído) → User.phone.
    const users = await prisma.user.findMany({
      where: { companyId, isActive: true },
      select: { phone: true },
    });
    return users.some((u) => sessionPhoneEquals(u.phone, businessPhone));
  }
  return false;
}

/**
 * Resuelve el tenant del mensaje entrante. Prioridad:
 *  1) account SMS Tools si vino en el payload (raro en inbound),
 *  2) businessPhone (numero propio del negocio = data[wid]) contra el phone del
 *     admin, igual que hacía bot/config en n8n.
 */
async function resolveCompany(inbound: InboundMessage): Promise<string | null> {
  const byAccount = await resolveCompanyByAccount(inbound.account);
  if (byAccount) return byAccount;
  if (inbound.businessPhone) {
    try {
      return await resolveCompanyIdByPhone(inbound.businessPhone);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Mantiene vivo el indicador "escribiendo…" hacia el cliente mientras el agente
 * piensa. Devuelve el stop; no-op total fuera de SMS Tools. Fire-and-forget:
 * un fallo del gateway jamás afecta el turno.
 */
function startTypingKeepalive(sender: WhatsappSender, phone: string, ctx?: TurnContext): () => void {
  if (sender.provider !== "SMSTOOLS") return () => undefined;
  // Con una nota de voz en preparación el cliente ve «grabando audio…».
  const fire = () => {
    void sendTyping(sender, phone, ctx?.typingState ?? "composing").catch(() => undefined);
  };
  if (ctx) ctx.refreshTyping = fire;
  fire();
  const timer = setInterval(fire, 8_000);
  return () => clearInterval(timer);
}

/**
 * Evento efímero "el cliente está escribiendo/grabando" (webhook whatsapp_typing).
 * NO persiste nada ni corre el agente: solo reenvía la señal al panel por socket.
 * Resuelve el tenant por la cuenta si viene; si no, por el phone del cliente
 * (puede matchear en más de una empresa — se emite a cada una, señal inocua).
 */
export async function handleTypingEvent(event: TypingEvent): Promise<void> {
  const phone = normalizePhone(event.phone);
  if (!phone) return;
  const companyByAccount = await resolveCompanyByAccount(event.account);
  const customers = await prisma.customer.findMany({
    where: { phone, ...(companyByAccount ? { companyId: companyByAccount } : {}) },
    select: {
      id: true,
      companyId: true,
      conversations: { where: { channel: waChannelWhere() }, select: { id: true }, take: 1 },
    },
    take: 5,
  });
  for (const c of customers) {
    const conversationId = c.conversations[0]?.id;
    if (!conversationId) continue;
    socketService.emitToCompany(c.companyId, SOCKET_EVENTS.CONVERSATION_TYPING, {
      conversationId,
      customerId: c.id,
      state: event.state,
      at: Date.now(),
    });
  }
}

/** ¿El negocio rechaza solo las llamadas de WhatsApp? (valor por defecto: sí). */
async function companyRejectsCalls(companyId: string): Promise<boolean> {
  const cfg = await prisma.whatsappConfig.findUnique({ where: { companyId }, select: { rejectCalls: true } });
  return cfg?.rejectCalls ?? true;
}

const CALL_RESULT_RETRY_MS = 4000;

/**
 * Resultado de una llamada (webhook `whatsapp_call`): lo anota en el mensaje del aviso y
 * refresca el chat. Nunca crea clientes ni conversaciones. Si el aviso aún no se guardó
 * (el resultado llegó primero), reintenta una vez; si sigue sin existir, lo ignora.
 */
export async function handleCallEvent(event: CallEvent, attempt = 0): Promise<void> {
  const companyByAccount = await resolveCompanyByAccount(event.account);
  const msg = await prisma.conversationMessage.findFirst({
    where: {
      role: "USER",
      OR: [{ wamid: event.callId }, { gatewayId: event.callId }],
      ...(companyByAccount ? { companyId: companyByAccount } : {}),
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      companyId: true,
      customerId: true,
      conversationId: true,
      callStatus: true,
      customer: { select: { phone: true } },
    },
  });
  if (!msg) {
    if (attempt === 0) {
      setTimeout(() => {
        void handleCallEvent(event, 1).catch((err) => {
          console.warn("[agent] handleCallEvent error:", err instanceof Error ? err.message : err);
        });
      }, CALL_RESULT_RETRY_MS);
    } else {
      console.log(`[agent] resultado de llamada ${event.status} sin aviso previo: ignorado`);
    }
    return;
  }
  // Sin cuenta en el aviso: el teléfono debe ser el del cliente de ese mensaje.
  const phone = normalizePhone(event.phone);
  const customerPhone = normalizePhone(msg.customer?.phone ?? "");
  if (!companyByAccount && phone && customerPhone && phone.slice(-9) !== customerPhone.slice(-9)) return;
  if (msg.callStatus === event.status) return;

  await prisma.conversationMessage.update({ where: { id: msg.id }, data: { callStatus: event.status } });
  socketService.emitToCompany(msg.companyId, SOCKET_EVENTS.MESSAGE_UPDATED, {
    conversationId: msg.conversationId,
    customerId: msg.customerId,
    id: msg.id,
    callStatus: event.status,
  });

  // La llamada sonó en el celular y nadie la atendió: ahora sí responde el agente.
  if (!callResultStartsTurn(msg.callStatus, event.status) || !msg.conversationId) return;
  const convo = await prisma.conversation.findUnique({ where: { id: msg.conversationId }, select: { botPaused: true, channel: true } });
  if (!convo || convo.botPaused || !isWhatsappChannel(convo.channel) || !customerPhone) return;
  scheduleTurn({
    companyId: msg.companyId,
    conversationId: msg.conversationId,
    customerId: msg.customerId,
    customerPhone,
    account: event.account,
  });
}

/** Procesa un mensaje entrante. Pensado para correr en background (no bloquea el webhook). */

// Aviso al dueño cuando llegan audios y no hay key de transcripción: una vez
// cada 24 h por empresa (en memoria; un reinicio puede repetirlo, es aceptable).
const TRANSCRIPTION_WARN_MS = 24 * 60 * 60 * 1000;
const transcriptionWarnedAt = new Map<string, number>();

async function warnMissingTranscriptionKey(companyId: string): Promise<void> {
  const last = transcriptionWarnedAt.get(companyId) ?? 0;
  if (Date.now() - last < TRANSCRIPTION_WARN_MS) return;
  transcriptionWarnedAt.set(companyId, Date.now());
  await notifyOwner(
    companyId,
    "🎙️ Un cliente mandó un audio y no se pudo transcribir: configura la key de OpenAI para audios en Agente IA → Modelo. Mientras tanto el agente le pide que lo escriba.",
  ).catch(() => undefined);
}

/**
 * Monto esperado en el reintento de validación. Con un precio especial puesto por una
 * persona se devuelve undefined para que la validación lo calcule de nuevo (carrito ya
 * repreciado o precio especial). Con un pedido con saldo manda el pedido. Puro.
 */
export function recheckExpected(state: Pick<ConversationState, "activeOffer">, stored: number | null | undefined, hasOrderDue: boolean): number | undefined {
  const offer = state.activeOffer;
  if (!hasOrderDue && offer?.priceText && (PERSON_OFFER_SOURCES.has(offer.source ?? "") || offer.source === AGENT_OFFER_SOURCE)) return undefined;
  return stored ?? undefined;
}

/**
 * Línea de WhatsApp del chat, como renglón final de un aviso al dueño. Vacío cuando el
 * negocio tiene un solo número: sus avisos quedan idénticos.
 */
async function ownerLineNote(companyId: string | null, conversationId: string | null | undefined): Promise<string> {
  if (!conversationId || (companyId && !(await companyHasLines(companyId)))) return "";
  const convo = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { companyId: true, channel: true } }).catch(() => null);
  const line = convo ? await lineInfoOfChannel(convo.companyId, convo.channel) : null;
  return line ? `\n📱 Línea: ${line.label}` : "";
}

export async function handleInbound(inbound: InboundMessage): Promise<void> {
  if (inbound.fromMe) {
    return; // eco de un mensaje saliente del propio negocio
  }
  if (!inbound.fromPhone) {
    console.warn("[agent] inbound sin fromPhone, ignorado");
    return;
  }

  // Interceptor de USERNAME de WhatsApp (contactos LID): SMS Tools antepone
  // "[@usuario]" al texto. Se limpia AQUÍ (único punto de entrada) para que todo
  // el pipeline vea el mensaje limpio; el username se guarda como nombre del
  // contacto más abajo (cuando ya existe el Customer). El número no se toca.
  const { username: waUsername, text: cleanInboundText } = extractInboundUsername(inbound.text);
  if (waUsername) inbound.text = cleanInboundText;
  // El cliente no puede ser el mismo numero del negocio (evita loops por eco)
  if (inbound.businessPhone && inbound.fromPhone === inbound.businessPhone) {
    return;
  }

  // Líneas adicionales: la resolución de siempre va primero y no cambia. Solo si el
  // mensaje no es de ninguna cuenta principal se busca entre las líneas adicionales
  // (por la cuenta o por el número receptor). Sin líneas en la plataforma no se consulta nada.
  const mainCompanyId = await resolveCompany(inbound);
  let line: LineRow | null = mainCompanyId ? null : await findLineForInbound(inbound).catch(() => null);
  const companyId = mainCompanyId ?? line?.companyId ?? null;
  if (!companyId) {
    console.warn(
      `[agent] no se resolvió empresa (account=${inbound.account ?? "-"}, business=${inbound.businessPhone ?? "-"})`,
    );
    return;
  }

  // GATE de sesión: solo procesamos mensajes que llegaron al PROPIO número de la
  // empresa (su sesión de WhatsApp). Mensajes de otro número se descartan ANTES de
  // persistir: no se guardan, no crean conversación y no se ven en Conversaciones.
  const belongs = line ? true : await verifyInboundSession(companyId, inbound);
  // No llegó al número principal: ¿llegó a una línea adicional de este negocio?
  if (!belongs && (await companyHasLines(companyId))) {
    line = matchLine(await listLines(companyId), inbound);
  }
  if (!belongs && !line) {
    const sessionDigits = await getSessionPhoneDigits(companyId).catch(() => null);
    console.warn(
      `[agent] DROP inbound: no pertenece a la sesión de la empresa ` +
        `(company=${companyId} session=${sessionDigits ?? "-"} account=${inbound.account ?? "-"} ` +
        `business=${inbound.businessPhone ?? "-"} from=${inbound.fromPhone ?? "-"} ` +
        `msgId=${inbound.messageId ?? "-"})`,
    );
    return;
  }

  // Un número del propio negocio escribiéndole a otra de sus líneas no es un cliente.
  const ownLines = await listLines(companyId);
  if (ownLines.length) {
    const fromOwnLine = ownLines.some((l) => samePhone(l.phone, inbound.fromPhone));
    const fromMain = !fromOwnLine && samePhone(await getSessionPhoneDigits(companyId).catch(() => null), inbound.fromPhone);
    if (fromOwnLine || fromMain) {
      console.log(`[agent] mensaje entre números del propio negocio ignorado (company=${companyId})`);
      return;
    }
  }
  // El resto del turno identifica la cuenta principal por `account`; en una línea
  // adicional ese dato es de la línea y no debe usarse para cargar la configuración.
  if (line) inbound.account = null;

  // GATE de billing (1/2): suscripción vencida sin créditos => el bot no
  // responde nada para esta empresa. Cubre SMS Tools + Meta y modos AI/FLOW.
  const entitlements = await getEntitlements(companyId);
  if (entitlements.blocked) {
    console.warn(
      `[billing] DROP inbound: suscripción vencida (company=${companyId} from=${inbound.fromPhone ?? "-"})`,
    );
    return;
  }

  let config;
  try {
    config = await buildBotConfig(companyId, inbound.account ?? undefined);
  } catch (err) {
    console.error("[agent] buildBotConfig falló:", err instanceof Error ? err.message : err);
    return; // sin config (p.ej. falta openaiApiKey) no podemos responder
  }

  // Copiar la media entrante a /uploads (las URLs de SMS Tools expiran y no
  // renderizan en el navegador). Así se ve en el chat y en la lupa de comprobantes,
  // y queda persistida. Best-effort: si falla, se conserva la URL original.
  if (inbound.mediaUrl && inbound.type !== "text") {
    const local = await persistInboundMedia(companyId, inbound.mediaUrl, inbound.type, undefined, inbound.fileName);
    if (local) inbound.mediaUrl = local;
  }

  // Nota de voz: transcribirla ANTES de persistir el mensaje, para que el texto
  // quede como el mensaje del cliente (el panel muestra audio + transcripción y
  // el agente responde al contenido real, no a "[imagen]"). Best-effort.
  if (inbound.type === "audio" && inbound.mediaUrl) {
    // Whisper solo existe en OpenAI: si el proveedor es otro, usa la key de
    // transcripción dedicada (resolveAiSettings ya eligió la correcta).
    const transcriptionKey = (config as any).openai?.transcriptionApiKey as string | null | undefined;
    const transcript = await transcribeAudio(transcriptionKey, inbound.mediaUrl);
    if (transcript) {
      inbound.text = inbound.text?.trim() ? `${inbound.text}\n${transcript}` : transcript;
      console.log(`[agent] audio transcrito (${transcript.length} chars) de ${inbound.fromPhone}`);
    } else if (!transcriptionKey) {
      console.warn(`[agent] audio de ${inbound.fromPhone} sin transcribir: falta la key de OpenAI para audios`);
      void warnMissingTranscriptionKey(companyId);
    } else {
      console.warn(`[agent] no se pudo transcribir el audio de ${inbound.fromPhone}`);
    }
  }

  // Comandos del dueño (canal de control = número de notificación de pago). Si el
  // mensaje viene de ese número y es un comando, se procesa y NO se corre el agente.
  // Con varias líneas también vale el número propio de avisos de la línea a la que escribió.
  const ownerPhone = (config as any).payment?.notification?.whatsappPhone as string | null | undefined;
  const ownerPhones = [ownerPhone, line?.notifyPhone].filter((p): p is string => !!p);
  if (ownerPhones.length && isPhoneAllowed(inbound.fromPhone, ownerPhones)) {
    const handled = await handleOwnerCommand(companyId, config, inbound, line?.id ?? null);
    if (handled) return;
    // Si no era comando, el dueño puede probar el bot como un cliente más (sigue el flujo).
  }

  // Modo de respuesta: en ALLOWLIST (modo prueba) el agente solo responde a los
  // números configurados; a cualquier otro lo ignora por completo.
  const replyMode = (config as any).agent?.replyMode ?? "OPEN";
  if (replyMode === "ALLOWLIST") {
    const allow = ((config as any).agent?.testNumbers ?? []) as string[];
    if (!isPhoneAllowed(inbound.fromPhone, allow)) {
      console.log(`[agent] ignorado por ALLOWLIST: ${inbound.fromPhone}`);
      return;
    }
  }

  // GATE de billing (2/2): límite de leads del mes / modo créditos. Solo aplica
  // a números NUEVOS (sin Customer): los clientes existentes nunca se bloquean
  // ni se cobran. Si no pasa, el inbound se descarta SIN persistir (no se crea
  // Customer, no consume lead).
  if (!entitlements.legacy) {
    const normalizedFrom = normalizePhone(inbound.fromPhone);
    const existingCustomer = await prisma.customer.findUnique({
      where: { companyId_phone: { companyId, phone: normalizedFrom } },
      select: { id: true },
    });
    if (!existingCustomer) {
      const leadAllowed = await gateNewLead(companyId, normalizedFrom);
      if (!leadAllowed) {
        console.warn(
          `[billing] DROP lead nuevo: límite del plan alcanzado y sin saldo (company=${companyId} from=${normalizedFrom})`,
        );
        return;
      }
    }
  }

  const convo = await loadOrCreateConversation(companyId, inbound.fromPhone, inbound.messageId, line?.id ?? null);
  if (line) console.log(`[agent] inbound por línea adicional "${line.label}" (company=${companyId} convo=${convo.conversationId})`);

  // @username de WhatsApp: se persiste en su PROPIA columna (waUsername) y se
  // muestra en el panel junto al nombre ("E. @jahrmedd"). Ya no compite con
  // `name` (que queda para el nombre manual o el push_name del enriquecimiento).
  // updateMany condicional por PK: 1 write solo cuando cambia.
  if (waUsername) {
    await prisma.customer
      .updateMany({
        // OJO: en SQL `NOT (col = x)` no matchea NULL → el OR explícito cubre
        // el primer guardado (columna aún NULL).
        where: {
          id: convo.customerId,
          OR: [{ waUsername: null }, { waUsername: { not: waUsername } }],
        },
        data: { waUsername },
      })
      .catch(() => undefined);
  }

  // Atribución de anuncios Meta CTWA: el anuncio llega en el mensaje con el que
  // el cliente entra desde ese anuncio. CADA clic se registra (AdTouch): el primero
  // queda como origen del lead y el último es el que se reporta a Meta al comprar,
  // así un cliente que vuelve por OTRO anuncio queda bien atribuido. ctwaClid se
  // guarda ÍNTEGRO. Aquí solo se escribe en la base; lo que cambia la conversación
  // (disparador de flujos, producto en foco) lo aplica el turno (applyPendingAdTouch).
  if (inbound.adSourceId) {
    const touch = await recordAdTouch({
      companyId,
      customerId: convo.customerId,
      conversationId: convo.conversationId,
      lineId: line?.id ?? null,
      adSourceId: inbound.adSourceId,
      adTitle: inbound.adTitle,
      ctwaClid: inbound.ctwaClid,
      adSourceUrl: inbound.adSourceUrl,
      sourceType: inbound.adSourceType ?? null,
      messageId: inbound.messageId,
    });
    // Clic NUEVO (no un webhook repetido): acciones CRM del anuncio (etiquetas /
    // columna), solo con módulo CRM.
    const entry = touch.entry;
    if (touch.isNew && entry && (entry.tagIds.length || entry.crmColumnId)) {
      try {
        const ent = await getEntitlements(companyId);
        if (ent.legacy || ent.modules.includes("CRM")) {
          await applyCrmAndTagActions(companyId, convo.customerId, {
            tagIds: entry.tagIds,
            crmId: entry.crmId,
            crmColumnId: entry.crmColumnId,
          });
        }
      } catch (err) {
        console.error("[ads] acciones CRM del anuncio fallaron:", err instanceof Error ? err.message : err);
      }
    }
  }

  // Enriquecimiento del lead (API lead de SMS Tools): SOLO en lead nuevo o si
  // llegó con username y aún no fue enriquecido. Fire-and-forget (no bloquea el
  // turno); el caché interno (TTL 7 días) evita llamadas repetidas.
  if (convo.isNewCustomer || waUsername) {
    void enrichCustomerFromWhatsapp(companyId, convo.customerId).catch(() => undefined);
  }

  // Idempotencia: si ya procesamos este messageId, no repetir
  if (inbound.messageId && convo.lastInboundId === inbound.messageId) {
    return;
  }

  // Números en atención humana forzada (lista del panel): el bot NUNCA les
  // responde (ni al comando reset). El mensaje se persiste para que se vea en
  // Reacción emoji (target_wamid): se ANCLA al mensaje reaccionado — sin burbuja
  // nueva y sin turno del agente (antes corría el agente con "[reacción] 👍").
  if (inbound.targetWamid) {
    const emoji = (inbound.text ?? "").replace(/\[reacci[oó]n\]/gi, "").trim();
    const anchored = await applyReaction(companyId, inbound.targetWamid, emoji);
    console.log(`[agent] reacción "${emoji}" de ${inbound.fromPhone} → ${anchored ? "anclada" : "target no encontrado"}`);
    await markInboundProcessed(convo.conversationId, inbound.messageId);
    return;
  }

  // Respuesta citando (quoted_wamid): preview del texto citado para la burbuja
  // del panel y el contexto del agente.
  // Voto de encuesta nativa (poll_wamid): se ancla a la encuesta como si la citara.
  const anchorWamid = inbound.quotedWamid || inbound.pollWamid || null;
  const quotedPreview = anchorWamid ? await resolveQuotedPreview(companyId, anchorWamid) : null;

  // Conversaciones y la conversación pasa a HUMANO automáticamente.
  const muted = ((config as any).agent?.mutedNumbers ?? []) as string[];
  // Con plazo configurado, un comprador cuya última compra ya es antigua sale de la lista
  // y el bot lo atiende (sale-mute.ts). Sin plazo, todo sigue como siempre.
  const mutedHit = muted.length > 0 && isPhoneAllowed(inbound.fromPhone, muted);
  const released = mutedHit
    ? (await releaseSaleMute(companyId, convo, config, inbound.fromPhone, muted)) || (await answersOtherLineBuyer(companyId, convo, inbound.fromPhone))
    : false;
  if (mutedHit && !released) {
    await recordMessage({
      companyId,
      customerId: convo.customerId,
      conversationId: convo.conversationId,
      role: "USER",
      message: inbound.text || null,
      mediaUrl: inbound.mediaUrl,
      mediaType: inbound.mediaUrl && inbound.type !== "text" ? inbound.type : null,
      gatewayId: inbound.messageId,
      quotedWamid: inbound.quotedWamid,
      quotedPreview,
      rawPayload: inbound.raw as any,
    });
    await markInboundProcessed(convo.conversationId, inbound.messageId);
    if (!convo.botPaused) {
      await setBotPaused(companyId, convo.conversationId, true);
    } else {
      await notifyHumanChatMessage({
        companyId,
        conversationId: convo.conversationId,
        customerId: convo.customerId,
        customerPhone: inbound.fromPhone,
        state: convo.state,
        text: inbound.text,
        hasMedia: Boolean(inbound.mediaUrl),
        config,
      });
    }
    console.log(`[agent] ${inbound.fromPhone} en lista de atención humana: sin respuesta del bot`);
    return;
  }

  // Comando "reset" del cliente: limpia historial/carrito/estado para probar de cero.
  if (isResetCommand(inbound.text)) {
    await markInboundProcessed(convo.conversationId, inbound.messageId);
    await resetConversation(companyId, convo.conversationId, convo.customerId);
    await cancelPendingReminders(companyId, convo.customerId, [
      ScheduledMessageType.ABANDONED_CART,
      ScheduledMessageType.LEFT_ON_READ,
      ScheduledMessageType.OFFER_COUNTDOWN,
      ScheduledMessageType.POST_SALE,
      ScheduledMessageType.CUSTOM,
    ], { reason: CANCEL_REASON.reset });
    const sender = await loadWhatsappSender(companyId, { conversationId: convo.conversationId });
    if (sender) {
      try {
        await sendText(
          sender,
          inbound.fromPhone,
          "♻️ Listo, reinicié nuestra conversación. Empecemos de cero 🙂 ¿En qué te ayudo?",
        );
      } catch {
        /* best-effort */
      }
    }
    return;
  }

  // Aviso de llamada de WhatsApp («📞 Te estoy llamando», wamid CALL_<id>): se guarda con
  // su estado y, si el negocio no rechaza las llamadas, el agente espera el resultado.
  const isCall = isCallId(inbound.wamid) || isCallId(inbound.messageId);
  const rejectCalls = isCall ? await companyRejectsCalls(companyId) : true;

  // Persistir el mensaje del cliente (con su wamid: ancla de reacciones/citas)
  const userMessageId = await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.conversationId,
    role: "USER",
    message: inbound.text || null,
    mediaUrl: inbound.mediaUrl,
    mediaType: inbound.mediaUrl && inbound.type !== "text" ? inbound.type : null,
    fileName: inbound.mediaUrl && inbound.type === "document" ? (inbound.fileName ?? null) : null,
    gatewayId: inbound.messageId,
    wamid: inbound.wamid,
    quotedWamid: anchorWamid,
    quotedPreview,
    callStatus: isCall ? initialCallStatus(rejectCalls) : null,
    rawPayload: inbound.raw as any,
  });
  await markInboundProcessed(convo.conversationId, inbound.messageId);

  // Comprobante de pago (imagen): si el negocio cobra, cualquier adjunto entrante
  // se LEE con visión (side-channel) y se guarda en state.lastReceipt, y se reenvía
  // al admin como aviso. NO responde al cliente: el AGENTE es la única voz y validará
  // el pago en su turno (con los datos leídos) llamando a validar_pago/entregar_producto.
  const paymentsEnabled = !!(config as any).payment?.enabled;
  console.log(
    `[agent] inbound de ${inbound.fromPhone}: type=${inbound.type} media=${inbound.mediaUrl ? "yes" : "no"} textLen=${(inbound.text ?? "").trim().length} pay=${paymentsEnabled} payCtx=${isPaymentContext(convo.state)}`,
  );
  // El audio NUNCA va a visión (un .ogg no es una imagen): ya quedó transcrito arriba.
  // Los stickers no son comprobantes: van por su propio camino (solo descripción).
  if (inbound.mediaUrl && inbound.type === "sticker") {
    await processInboundSticker(config, convo, inbound, userMessageId);
  } else if (inbound.mediaUrl && inbound.type !== "text" && inbound.type !== "audio" && inbound.type !== "document") {
    // Un documento (zip, xlsx, pdf…) no es una imagen: visión no puede leerlo y solo
    // retrasaba el turno. El agente lo ve como "[el cliente envió un archivo: nombre]".
    await processInboundReceiptImage(companyId, config, convo, inbound, userMessageId);
  }

  // El cliente respondió => cancelar follow-ups de silencio/abandono pendientes.
  // En modo FLOW también los timeouts de bloque y los recordatorios del flujo
  // (CUSTOM): si el cliente vuelve a escribir, el flujo decide de nuevo.
  await cancelPendingReminders(companyId, convo.customerId, [
    ScheduledMessageType.LEFT_ON_READ,
    ScheduledMessageType.ABANDONED_CART,
    ...((config as any).business?.botMode === "FLOW" || (config as any).business?.botMode === "HYBRID"
      ? [ScheduledMessageType.FLOW_TIMEOUT, ScheduledMessageType.CUSTOM]
      : []),
  ], { reason: CANCEL_REASON.customerReplied });

  // Si la conversación está en manos de un humano, el bot no responde; se avisa
  // al dueño (con freno anti-spam) para que no se pierda el mensaje.
  if (convo.botPaused) {
    await notifyHumanChatMessage({
      companyId,
      conversationId: convo.conversationId,
      customerId: convo.customerId,
      customerPhone: inbound.fromPhone,
      state: convo.state,
      text: inbound.text,
      hasMedia: Boolean(inbound.mediaUrl),
      config,
    });
    return;
  }

  // Llamada que está sonando en el celular del negocio: el turno lo decide el resultado
  // (handleCallEvent). Contestada = el agente no escribe; perdida = responde.
  if (isCall && !callNoticeStartsTurn(rejectCalls)) return;

  // No respondemos inline: agendamos el turno con debounce para JUNTAR la ráfaga
  // de mensajes del cliente (escribe en varios mensajes seguidos) y responder UNA
  // sola vez. El mensaje ya quedó persistido arriba, así que cuando el turno corra
  // buildHistory incluirá toda la ráfaga.
  scheduleTurn({
    companyId,
    conversationId: convo.conversationId,
    customerId: convo.customerId,
    customerPhone: inbound.fromPhone,
    account: inbound.account ?? null,
  });
}

// -------------------------------------------------------------------------
// Debounce + serialización por conversación
// -------------------------------------------------------------------------
// Cada inbound persiste su mensaje al instante (idempotencia incluida) y agenda
// un turno. El turno se dispara `AGENT_DEBOUNCE_MS` después del ÚLTIMO mensaje
// (el temporizador se reinicia con cada mensaje nuevo). Además, solo corre UN
// turno por conversación a la vez: si llega un mensaje mientras se está
// respondiendo, se marca `dirty` y se re-agenda al terminar. Así una ráfaga de N
// mensajes produce 1 respuesta (a lo sumo 2 si algo entra durante el turno).
//
// Nota: el estado vive en memoria (single-instance). Si el proceso se reinicia
// dentro de la ventana, el último turno podría quedar sin responder; como los
// mensajes están persistidos, el siguiente inbound del cliente lo re-dispara con
// el historial completo. Para multi-instancia habría que mover el lock a Postgres.

export interface TurnJob {
  companyId: string;
  conversationId: string;
  customerId: string;
  customerPhone: string;
  account: string | null;
  /** «Responder con el bot»: turno único en un chat en atención humana (solo dudas). */
  answerOnly?: boolean;
}

interface PendingTurn {
  timer: NodeJS.Timeout | null;
  running: boolean;
  dirty: boolean;
  job: TurnJob;
}

const pendingTurns = new Map<string, PendingTurn>();

// Comprobantes (imágenes) que se están leyendo con visión, por conversación. Mientras
// haya uno en vuelo, el turno del agente se DIFIERE: debe ver el código leído
// (state.lastReceipt) antes de validar. Clave = conversationId. In-memory ⇒
// single-instance, igual que pendingTurns.
const receiptReadsInFlight = new Map<string, number>();
// Veces que un turno se difirió esperando una lectura de comprobante; tope de
// seguridad para que una visión colgada nunca bloquee el turno indefinidamente.
const turnDeferrals = new Map<string, number>();
const MAX_TURN_DEFERRALS = 10; // ~15s (10 × 1500ms)

// Exportado: el módulo webchat agenda turnos con el MISMO debounce (el canal
// se resuelve dentro del turno leyendo Conversation.channel).
export function scheduleTurn(job: TurnJob): void {
  const key = job.conversationId;
  let p = pendingTurns.get(key);
  if (!p) {
    p = { timer: null, running: false, dirty: false, job };
    pendingTurns.set(key, p);
  } else {
    p.job = job; // refresca los datos del último mensaje
  }

  // Si ya hay un turno corriendo, no rearmamos el timer ahora: marcamos que llegó
  // algo nuevo y al terminar el turno se re-agenda.
  if (p.running) {
    p.dirty = true;
    return;
  }

  if (p.timer) clearTimeout(p.timer);
  p.timer = setTimeout(() => {
    void fireTurn(key);
  }, env.AGENT_DEBOUNCE_MS);
}

async function fireTurn(key: string): Promise<void> {
  const p = pendingTurns.get(key);
  if (!p) return;

  // Si hay un comprobante leyéndose para esta conversación, espera: el turno debe
  // ver el código (state.lastReceipt) antes de validar. Re-arma el timer corto y
  // sale sin correr. Tope de seguridad por si la visión se cuelga.
  const deferrals = turnDeferrals.get(key) ?? 0;
  if ((receiptReadsInFlight.get(key) ?? 0) > 0 && deferrals < MAX_TURN_DEFERRALS) {
    turnDeferrals.set(key, deferrals + 1);
    console.log(`[agent] turno diferido (comprobante en lectura) convo=${key} intento=${deferrals + 1}`);
    p.timer = setTimeout(() => {
      void fireTurn(key);
    }, 1500);
    return;
  }
  turnDeferrals.delete(key);

  p.timer = null;
  p.running = true;
  p.dirty = false;

  try {
    await processConversationTurn(p.job);
  } catch (err) {
    console.error("[agent] processConversationTurn falló:", err instanceof Error ? err.message : err);
  } finally {
    p.running = false;
    // ¿Llegaron mensajes mientras respondíamos? Re-agendamos otra ventana.
    if (p.dirty) {
      p.dirty = false;
      p.timer = setTimeout(() => {
        void fireTurn(key);
      }, env.AGENT_DEBOUNCE_MS);
    } else {
      pendingTurns.delete(key);
    }
  }
}

/**
 * Aplica al turno el clic de anuncio pendiente del cliente (una sola vez por clic):
 *  - deja la señal `adLead` para el disparador «lead de anuncio» de los flujos;
 *  - pone en foco el producto ligado a ese anuncio en el catálogo, aunque el cliente
 *    ya tuviera otro (escribió desde ESE anuncio), salvo que haya un pago en curso;
 *  - marca `adFocusProductId` para que el agente presente ese producto en este turno.
 * Vive en el turno (no en el mensaje entrante) para no pisarse con el guardado del estado.
 */
async function applyPendingAdTouch(ctx: TurnContext): Promise<void> {
  const touch = await consumePendingAdTouch(ctx.companyId, ctx.customerId);
  if (!touch) return;
  // `pending` solo donde hay motor de flujos que lo consuma: en modo IA quedaría
  // colgado y se dispararía tarde si el negocio cambia de modo.
  const mode = ctx.config.business.botMode;
  ctx.state.adLead = {
    adSourceId: touch.adSourceId,
    adTitle: touch.adTitle,
    entryId: touch.entryId,
    pending: mode === "FLOW" || mode === "HYBRID",
    at: touch.at,
  };
  const productId = touch.productId;
  if (!productId) return;
  const status = ctx.state.status ?? "";
  const paying = status === "ESPERANDO_PAGO" || status === "ESPERANDO_VALIDACION";
  if (paying && ctx.state.selectedProductId && ctx.state.selectedProductId !== productId) return;
  ctx.state.selectedProductId = productId;
  ctx.adFocusProductId = productId;
  await prisma.customer
    .updateMany({ where: { id: ctx.customerId, companyId: ctx.companyId }, data: { selectedProductId: productId } })
    .catch(() => undefined);
}

/**
 * Corre un turno del agente para una conversación. Recarga config y estado
 * frescos (el turno está desfasado del inbound) y responde una sola vez con todo
 * el historial acumulado.
 */
/** Lo que deja un turno: cuántos mensajes salieron al cliente y, si la IA falló, el motivo. */
interface TurnOutcome {
  sent: number;
  error?: string;
}

async function processConversationTurn(job: TurnJob): Promise<TurnOutcome> {
  const { companyId, conversationId, customerId, customerPhone, account } = job;
  const answerOnly = job.answerOnly === true;
  const none: TurnOutcome = { sent: 0 };

  // Estado fresco: pudo haber cambiado (p.ej. el dueño pausó el bot entre medio).
  const runtime = await getConversationRuntime(conversationId);
  if (!runtime) return none;
  // «Responder con el bot» corre justamente con el chat pausado; el turno normal no.
  if (runtime.botPaused !== answerOnly) return none;
  // Defensivo: si el bot está activo pero el estado quedó con la derivación vieja
  // (chats pausados/reactivados antes de este fix), se limpia aquí mismo.
  if (!answerOnly && (runtime.state.status === "ASESOR_HUMANO" || String(runtime.state.pendingAction ?? "").startsWith("HUMAN"))) {
    clearHumanHandoff(runtime.state);
  }
  // El turno a pedido no cambia en qué quedó el chat: se repone al guardar.
  const keptStatus = runtime.state.status;
  const keptPendingAction = runtime.state.pendingAction;

  // Pedido de la tienda web sin cerrar: el agente lo recibe como contexto (productos, total,
  // método, estado y rechazo de Mercado Pago). Sin pedido web no cambia nada.
  if (customerId && (await syncWebOrderContext(companyId, customerId, runtime.state))) {
    await saveState(conversationId, runtime.state).catch(() => undefined);
  }
  // Lo que buscó en el buscador de la tienda (si lo usó): contexto para esta respuesta.
  if (customerId) runtime.state.webSearches = await recentSongSearches(companyId, customerId).catch(() => []);

  let config;
  try {
    config = await buildBotConfig(companyId, account ?? undefined);
  } catch (err) {
    console.error("[agent] buildBotConfig (turno) falló:", err instanceof Error ? err.message : err);
    return answerOnly ? { sent: 0, error: "No se pudo cargar la configuración del agente." } : none;
  }

  // Canal web (widget embebido): el sender emite por socket al visitante; los
  // avisos al ADMIN siguen saliendo por WhatsApp si la empresa lo tiene activo.
  const isWeb = runtime.channel === "web";
  const waSender = await loadWhatsappSender(companyId);
  // Al cliente se le responde por la línea de su chat; los avisos al dueño siguen por la principal.
  const sender = isWeb ? webSender(conversationId) : await senderForChat(companyId, conversationId, waSender);
  if (!sender) {
    console.warn(`[agent] empresa ${companyId} sin WhatsappConfig activa con account`);
    return answerOnly ? { sent: 0, error: "Este chat no tiene una línea de WhatsApp conectada." } : none;
  }

  const history = await buildHistory(conversationId);

  const ctx: TurnContext = {
    companyId,
    customerId,
    conversationId,
    customerPhone,
    config,
    state: runtime.state,
    outbox: [],
    reminders: [],
    adminNotices: [],
    ...(answerOnly ? { answerOnly: true } : {}),
  };

  // Memoria durable de compras: productos ya comprados/entregados (comprobantes
  // APROBADOS). Independiente de los últimos 16 mensajes de historial; se recalcula
  // cada turno y se inyecta al prompt para que el agente recuerde compras previas y
  // no se confunda con un catálogo de varios productos.
  // Con varias líneas cuentan solo las compras de la línea de este chat (chat-receipt.ts).
  ctx.state.purchasedProductIds = await getPurchasedProductIds(companyId, customerId, conversationId, ctx.state);

  // Clic de anuncio aún no atendido (primer mensaje del lead o cliente que vuelve
  // por otro anuncio): señal para los flujos y producto del anuncio en foco.
  if (!answerOnly) await applyPendingAdTouch(ctx);

  // Modo FLOW: corre el motor de flujos guiados en lugar del agente IA. El motor
  // envía todo por su propio IO (deliver) y deja el estado en ctx.state.
  // Modo HYBRID: el flujo va primero; si no habló (ningún flujo se disparó, o
  // terminó en «Pasar al agente IA» sin mensaje de transición) sigue el agente.
  const botMode = config.business.botMode;
  // «Responder con el bot» va directo al agente IA: los flujos no corren en un chat pausado.
  if (answerOnly) {
    if (botMode === "HYBRID") ctx.customerFlowVars = await getCustomerFlowVars(customerId);
  } else if (botMode === "FLOW" || botMode === "HYBRID") {
    const takeover = botMode === "HYBRID" && Boolean((ctx.state.flow as { aiTakeover?: unknown } | undefined)?.aiTakeover);
    let flowResult: FlowTurnResult | null = null;
    try {
      flowResult = await runFlowTurn(buildRealFlowIO(ctx, sender), trailingUserText(history), history, { onlyExplicit: takeover });
    } catch (err) {
      console.error("[flows] runFlowTurn falló:", err instanceof Error ? err.message : err);
    }
    const flowSpoke = Boolean(flowResult && (flowResult.paused || flowResult.awaiting || flowResult.emitted > 0));
    if (botMode === "FLOW" || flowSpoke) {
      await saveState(conversationId, ctx.state);
      return none;
    }
    // HYBRID → agente IA con lo que el flujo recogió (ficha del cliente).
    ctx.customerFlowVars = await getCustomerFlowVars(customerId);
  }

  // "escribiendo…" mientras el agente piensa: hace la espera natural para el
  // cliente. Solo SMS Tools (Meta no soporta typing saliente). WhatsApp expira
  // el indicador a los ~10s → keepalive cada 8s hasta terminar de pensar; el
  // primer mensaje enviado lo corta solo.
  // IA de prueba de la plataforma: con el tope agotado el agente no responde y
  // el dueño recibe el aviso (una vez cada 24 h) para poner su propia key.
  const aiQuota = await getPlatformAiQuota(companyId);
  if (aiQuota.exhausted) {
    console.warn(`[agent] IA de prueba agotada (${aiQuota.used}/${aiQuota.cap}) company=${companyId}; turno omitido`);
    void warnPlatformAiExhausted(companyId, aiQuota).catch(() => undefined);
    return answerOnly ? { sent: 0, error: "La IA de prueba ya llegó a su tope." } : none;
  }

  // Notas de voz activas: el agente sabe si lo último del cliente fue un audio.
  if (voiceToolAvailable(config)) {
    const lastUser = await prisma.conversationMessage
      .findFirst({ where: { conversationId, role: "USER" }, orderBy: { createdAt: "desc" }, select: { mediaType: true } })
      .catch(() => null);
    ctx.lastInboundWasAudio = lastUser?.mediaType === "audio";
  }

  const stopTyping = startTypingKeepalive(sender, customerPhone, ctx);
  let finalText: string;
  let aiError: string | undefined;
  try {
    finalText = await runAgentTurn(ctx, history);
    // Cuenta la respuesta contra el tope de la IA de prueba (no hace nada con key propia).
    void consumePlatformAi(companyId).catch(() => undefined);
    // Si veníamos de una falla accionable (sin créditos/key), avisar al dueño
    // que el agente ya se recuperó (una sola vez).
    void notifyAiProviderRecovered(companyId).catch(() => undefined);
  } catch (err) {
    console.error("[agent] runAgentTurn falló:", err instanceof Error ? err.message : err);
    // A pedido del asesor no sale la disculpa genérica: el error vuelve al panel.
    finalText = answerOnly ? "" : "Disculpa, estoy teniendo un inconveniente. En un momento te atiendo.";
    if (answerOnly) aiError = "La IA no pudo responder. Inténtalo de nuevo en un momento.";
    // Falla accionable del proveedor (sin créditos, key inválida): alertar al
    // dueño por WhatsApp al PRIMER fallo (anti-spam 6h). Fire-and-forget.
    void alertAiProviderFailure(companyId, err).catch(() => undefined);
  } finally {
    stopTyping();
  }
  if (shouldDropFinalTextAfterVoice(ctx, finalText)) {
    console.log(`[agent] texto final descartado tras la nota de voz (solo la anunciaba) convo=${ctx.conversationId}`);
    finalText = "";
  }
  if (shouldDropFinalTextAfterPayment(ctx, finalText, trailingUserText(history))) {
    // Con el texto y lo que escribió el cliente, para medir si alguna vez se pierde una respuesta útil.
    const asked = trailingUserText(history);
    console.log(
      `[agent] texto final descartado tras enviar_metodos_pago (redundante) convo=${ctx.conversationId} pregunta=${looksLikeQuestion(asked) ? "si" : "no"} cliente=${JSON.stringify(asked.slice(0, 160))} texto=${JSON.stringify(finalText.slice(0, 240))}`,
    );
    finalText = "";
  }

  // Dedup de multimedia repetida en el mismo turno: si el modelo reenvía con
  // enviar_multimedia (fileIds, sin guard) un archivo que enviar_ficha ya mandó en
  // la presentación, llegaría dos veces. Nunca mandamos la misma URL dos veces en un
  // turno (los reenvíos legítimos que pide el cliente ocurren en turnos posteriores,
  // con un outbox nuevo, así que no se ven afectados).
  const seenMedia = new Set<string>();
  ctx.outbox = ctx.outbox.filter((m) => {
    if (m.kind !== "media" || !m.mediaUrl) return true;
    if (seenMedia.has(m.mediaUrl)) return false;
    seenMedia.add(m.mediaUrl);
    return true;
  });

  // Guarda de sistema: links de CARPETAS de la entrega de Drive no salen a un cliente
  // que no compró (aunque el modelo los escriba). Los archivos sueltos no se tocan.
  // Guarda de sistema: link de un video pesado de Drive pegado en el texto, en un producto
  // con el envío como video encendido: sale el video preparado y el link se quita.
  finalText = await applyDriveVideoLinkGuard(ctx, finalText);
  finalText = await applyDriveFolderGuard(ctx, finalText);

  // Turno silencioso (sin nada que enviar): cortar el "escribiendo…" a mano
  // para no dejar al cliente esperando un mensaje que no llegará.
  if (!ctx.outbox.length && !finalText) {
    void sendTyping(sender, customerPhone, "paused").catch(() => undefined);
  }

  // Enviar adjuntos/mensajes acumulados por las herramientas, en orden, con la
  // pausa entre mensajes configurada por la empresa (Empresa → Ritmo de mensajes).
  const gapMs = gapMsFor(ctx.config.business);
  await flushOutbox(sender, customerPhone, ctx.outbox, ctx, gapMs);

  // Enviar y registrar el texto final (tras una pausa si ya se envió algo, para
  // que llegue DESPUÉS de la multimedia).
  // Red final: una etiqueta «Respuesta:» con la nota del modelo arriba tampoco sale.
  if (finalText) finalText = stripAnswerLabel(finalText);
  // Red final: un comentario interno del modelo NUNCA llega al cliente.
  if (finalText && isInternalNote(finalText)) {
    console.warn(`[agent] nota interna descartada (convo=${conversationId}): ${finalText.slice(0, 200)}`);
    finalText = "";
  }
  // Red final: tampoco sale una disculpa que desautoriza un mensaje anterior del negocio.
  if (finalText && disownsPreviousMessage(finalText)) {
    console.warn(`[agent] disculpa por mensaje anterior quitada (convo=${conversationId}): ${finalText.slice(0, 200)}`);
    finalText = stripDisownSentences(finalText);
  }
  if (finalText) {
    if (ctx.outbox.length) await sleep(gapMs);
    await deliver(sender, customerPhone, { kind: "text", text: finalText }, ctx);
  }
  const outcome: TurnOutcome = {
    sent: ctx.outbox.length + (finalText ? 1 : 0) + (ctx.outboxAfter?.length ?? 0),
    ...(aiError ? { error: aiError } : {}),
  };

  // Mensajes que deben llegar DESPUÉS de la respuesta (p. ej. enlaces de calendario
  // tras confirmar una cita).
  if (ctx.outboxAfter?.length) {
    if (finalText || ctx.outbox.length) await sleep(gapMs);
    await flushOutbox(sender, customerPhone, ctx.outboxAfter, ctx, gapMs);
  }

  // El agente le dijo un precio menor sin guardarlo: se guarda aquí (o se avisa si baja del mínimo).
  if (!answerOnly) await agreedPriceGuard(ctx, finalText);
  // El agente dio el número o el titular de pago por texto, sin la herramienta de cobro:
  // el chat queda en «esperando pago» para que nazca la serie «no pagó» (ver payment-text-guard.ts).
  if (!answerOnly) paymentTextGuard(ctx, finalText, trailingUserText(history));

  // Notas internas de las guardias del sistema: quedan en el chat para el dueño, el cliente no las ve.
  for (const note of ctx.systemNotes ?? []) {
    await recordMessage({
      companyId,
      customerId,
      conversationId,
      role: "SYSTEM",
      message: note,
      rawPayload: { source: "agent-guard" },
    }).catch(() => undefined);
  }

  if (answerOnly) {
    // Turno a pedido: el chat sigue como estaba (atención humana) y no se programa nada.
    (ctx.guardEvents ??= []).push("respuesta a pedido del asesor: solo dudas, el chat sigue en atención humana");
    ctx.state.status = keptStatus;
    ctx.state.pendingAction = keptPendingAction;
    recordTurnLog(ctx);
    await saveState(conversationId, ctx.state);
    console.log(`[agent] respuesta a pedido del asesor convo=${conversationId} enviados=${outcome.sent}`);
    return outcome;
  }

  recordTurnLog(ctx);
  await saveState(conversationId, ctx.state);

  // Reconciliación: los follow-ups de abandono y dejado-en-visto son EXCLUYENTES y
  // scheduleAutoReminders es su único dueño. Cancelamos los PENDING de turnos previos
  // antes de regenerarlos, así no se acumulan ambos tipos para el mismo cliente (el
  // re-disparo `dirty` corre un 2º turno que no pasa por handleInbound, donde está la
  // otra cancelación). Va ANTES del loop de ctx.reminders para no pisar un recordatorio
  // que el modelo acabe de pedir en este turno; los manuales quedan protegidos por
  // cancelPendingReminders (NOT metadata.manual).
  await cancelPendingReminders(companyId, customerId, [
    ScheduledMessageType.ABANDONED_CART,
    ScheduledMessageType.LEFT_ON_READ,
  ], { reason: CANCEL_REASON.rescheduled });
  // Carrito web: el cliente ya respondió, el segundo aviso de recuperación sobra.
  if (ctx.state.webCart) await cancelWebCartReminders(companyId, customerId, "el cliente respondió");

  // Recordatorios solicitados por el modelo (clampeados a horario hábil)
  for (const r of ctx.reminders) {
    await scheduleReminder({
      companyId,
      customerId,
      conversationId,
      type: toReminderType(r.type),
      sendAt: minutesFromNow(r.minutes),
      body: r.body,
      timezone: config.business.timezone,
      quietHours: (config.agent.followupConfig as { quietHours?: unknown } | null)?.quietHours,
    });
  }

  // Recordatorios automáticos (con plantillas configuradas): abandono de carrito,
  // dejado en visto y post-venta.
  await scheduleAutoReminders(companyId, customerId, conversationId, ctx.state, config);

  // Avisos al admin (pedidos registrados, etc.) — siempre por WhatsApp.
  if (ctx.adminNotices.length) {
    // Con varias líneas, el aviso sale por la línea del chat y dice por qué número habló el cliente.
    const lineNote = await ownerLineNote(companyId, conversationId);
    for (const notice of Array.from(new Set(ctx.adminNotices))) {
      await sendOwnerNotice(companyId, notice + lineNote, { conversationId, adminPhone: config.business.adminPhone });
    }
  }

  // Derivación a humano: SOLO si ocurrió en este turno (un status viejo no re-pausa).
  if (ctx.state.status === "ASESOR_HUMANO" && ctx.handoffThisTurn) {
    // "No me escribas más": el cliente queda NO CONTACTAR (marca durable en su
    // ficha), se cancelan TODOS sus recordatorios y el aviso al dueño es distinto.
    const optOut = String(ctx.state.pendingAction ?? "").includes("[NO_CONTACTAR]");
    // Garantía: el cliente NUNCA queda sin respuesta al derivar. Si el modelo no
    // escribió nada en este turno (ni texto final ni outbox), enviamos una
    // despedida por el mismo canal (web o WhatsApp) antes de pausar.
    const sentAnyToClient = Boolean(finalText?.trim()) || ctx.outbox.length > 0;
    if (!sentAnyToClient && sender) {
      try {
        await deliver(
          sender,
          customerPhone,
          {
            kind: "text",
            text: optOut
              ? "Entendido, no te escribiremos más. ¡Gracias por tu tiempo! 🙏"
              : "Un asesor humano continuará esta conversación en breve 🙌. Cuéntanos tu consulta y te respondemos apenas estemos disponibles.",
          },
          ctx,
        );
      } catch {
        /* best-effort */
      }
    }
    let cancelled = 0;
    if (optOut) {
      try {
        ({ cancelled } = await setCustomerOptOut(companyId, customerId, true));
      } catch (err) {
        console.warn("[agent] no se pudo marcar no-contactar:", err instanceof Error ? err.message : err);
      }
    }
    // El motivo viaja en el socket para que el panel muestre el aviso (clave en
    // chat web, donde no hay notificación por WhatsApp al dueño).
    await setBotPaused(companyId, conversationId, true, {
      reason: humanReasonOf(ctx.state, true),
    });
    await notifyAdmin(companyId, config, customerPhone, ctx.state.pendingAction, { optOut, cancelled, conversationId });
  }
  return outcome;
}

/**
 * Motivo por el que «Responder con el bot» no puede correr en este chat, o null si puede.
 * Puro: recibe los datos ya leídos.
 */
export function answerOnceBlock(input: {
  found: boolean;
  botPaused: boolean;
  lastRole: string | null;
  optedOut: boolean;
  botMode: string | null | undefined;
  running: boolean;
}): string | null {
  if (!input.found) return "No se encontró la conversación.";
  if (!input.botPaused) return "El bot ya está activo en este chat: responde solo.";
  if (input.optedOut) return "Este cliente pidió no ser contactado.";
  if (input.botMode === "FLOW") return "Este negocio trabaja solo con flujos: no hay agente IA que responda.";
  if (input.lastRole !== "USER") return "No hay nada pendiente del cliente: lo último del chat lo escribió el negocio.";
  if (input.running) return "El bot ya está respondiendo en este chat.";
  return null;
}

/**
 * «Responder con el bot»: en un chat en atención humana, el agente contesta UNA vez lo
 * que el cliente dejó sin responder (solo dudas) y el chat sigue pausado. Usa el mismo
 * candado por conversación que los turnos normales.
 */
export async function answerPendingOnce(companyId: string, conversationId: string): Promise<{ sent: number }> {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: {
      botPaused: true,
      customerId: true,
      customer: { select: { phone: true, optOutAt: true } },
      company: { select: { botMode: true } },
    },
  });
  // Lo último del chat sin contar notas internas ni avisos del sistema.
  const last = convo
    ? await prisma.conversationMessage.findFirst({
        where: { conversationId, role: { in: ["USER", "ASSISTANT", "ADMIN"] } },
        orderBy: { createdAt: "desc" },
        select: { role: true },
      })
    : null;
  const block = answerOnceBlock({
    found: !!convo,
    botPaused: convo?.botPaused === true,
    lastRole: last?.role ?? null,
    optedOut: !!convo?.customer?.optOutAt,
    botMode: convo?.company?.botMode,
    running: pendingTurns.get(conversationId)?.running === true,
  });
  if (block || !convo) throw new AppError(block ?? "No se encontró la conversación.", convo ? 409 : 404);

  const job: TurnJob = {
    companyId,
    conversationId,
    customerId: convo.customerId,
    customerPhone: convo.customer?.phone ?? "",
    account: null,
    answerOnly: true,
  };
  let p = pendingTurns.get(conversationId);
  if (!p) {
    p = { timer: null, running: false, dirty: false, job };
    pendingTurns.set(conversationId, p);
  }
  p.running = true;
  let outcome: TurnOutcome;
  try {
    outcome = await processConversationTurn(job);
  } finally {
    p.running = false;
    // Con el chat pausado no hay turnos normales en cola: se suelta el candado.
    if (!p.timer) pendingTurns.delete(conversationId);
  }
  if (outcome.error) throw new AppError(outcome.error, 422);
  return { sent: outcome.sent };
}

function toReminderType(value: string): ScheduledMessageType {
  const v = value.toUpperCase();
  if (v in ScheduledMessageType) return ScheduledMessageType[v as keyof typeof ScheduledMessageType];
  return ScheduledMessageType.CUSTOM;
}

async function getCustomerName(customerId: string): Promise<string> {
  const c = await prisma.customer.findUnique({ where: { id: customerId }, select: { name: true } });
  return c?.name ?? "";
}

/**
 * Reintento de validación de pago (lo dispara el worker del scheduler al vencer
 * un PAYMENT_RECHECK, ~1 min después de que el cliente dijo que pagó). Si el
 * comprobante ya entró, aprueba y ENTREGA automáticamente; si no, deriva a un
 * asesor humano (pausa el bot, avisa al admin con la imagen) y tranquiliza al
 * cliente. Best-effort: nunca lanza.
 */
export async function recheckPayment(
  msg: {
    companyId: string;
    customerId: string;
    conversationId: string | null;
    metadata: unknown;
  },
  /** `onMiss: "wait"` (modo ausente): si el pago no aparece no se deriva ni se toca nada. */
  opts: { onMiss?: "handoff" | "wait" } = {},
): Promise<void> {
  try {
    if (!msg.conversationId) return;
    const conversationId = msg.conversationId;
    const md = (msg.metadata ?? {}) as {
      payerName?: string | null;
      expectedAmount?: number | null;
      operationCode?: string | null;
      customerPhone?: string;
      receiptMediaUrl?: string | null;
    };

    // Idempotencia: si el propio turno del cliente ya aprobó/entregó, o ya está
    // en manos de un humano, no hacer nada.
    const runtime = await getConversationRuntime(conversationId);
    if (!runtime) return;
    const state = runtime.state ?? {};
    const status = (state.status as string) ?? "";
    if (status === "PAGADO" || status === "ENTREGADO" || runtime.botPaused) return;

    // Modo FLOW con «Validar pago» en espera: el recheck lo resuelve el motor
    // de flujos (aprueba → rama approved; no → rama review).
    const fsPay = state.flow as FlowSessionState | undefined;
    if (fsPay?.awaitingKind === "payment") {
      await recheckFlowPayment(msg as any, state as ConversationState);
      return;
    }

    let config: Awaited<ReturnType<typeof buildBotConfig>>;
    try {
      config = await buildBotConfig(msg.companyId);
    } catch {
      return;
    }
    const waSender = await loadWhatsappSender(msg.companyId);
    const sender = runtime.channel === "web" ? webSender(conversationId) : await senderForChat(msg.companyId, conversationId, waSender);
    if (!sender) return;
    const to = (md.customerPhone ?? "").replace(/\D/g, "");
    const noticeIds = { companyId: msg.companyId, customerId: msg.customerId, conversationId };

    // Llave = código de seguridad (Yape→Yape). El N° de operación no lo guarda ValidPay.
    const codes = [state.lastReceipt?.securityCode, md.operationCode]
      .map((c) => (c ?? "").trim())
      .filter(Boolean) as string[];

    // «Envíos»: el reintento valida contra el pedido con saldo pendiente. Si el turno
    // del cliente ya resolvió esta validación (p. ej. aprobó el adelanto), no insistir.
    const orderDue = shippingOf(config) ? await orderDueFor(msg.companyId, msg.customerId).catch(() => null) : null;
    if (orderDue && !state.pendingRecheckAt) return;

    const result = await tryApprovePayment({
      companyId: msg.companyId,
      customerId: msg.customerId,
      conversationId,
      customerPhone: md.customerPhone ?? to,
      config,
      state,
      payerName: md.payerName ?? undefined,
      codes,
      // Si una persona le dejó un precio especial después de que falló la primera
      // validación, manda ese precio y no el monto que se esperaba entonces.
      expected: recheckExpected(state, md.expectedAmount, Boolean(orderDue)),
      deliver: true,
      orderDue,
    });

    if (result.approved && result.order) {
      // Pago acreditado a un pedido: confirmar al cliente y avisar al dueño.
      if (result.customerMessage && to) {
        try {
          await sendCustomerNotice(sender, to, result.customerMessage, noticeIds);
        } catch {
          /* best-effort */
        }
      }
      await saveState(conversationId, state as ConversationState);
      const adminPhone = waSender
        ? (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "")
        : "";
      if (adminPhone) {
        const o = result.order;
        try {
          await sendText(
            waSender!,
            adminPhone,
            `💰 Pago de ${o.amount.toFixed(2)} validado para el pedido ${o.orderCode} (${md.customerPhone ?? to}). ` +
              (o.fullyPaid ? "Pedido pagado por completo." : `Saldo pendiente: ${o.balance.toFixed(2)}.`),
          );
        } catch {
          /* best-effort */
        }
      }
      console.log(`[agent] recheckPayment: pago acreditado al pedido ${result.order.orderCode} (conv=${conversationId})`);
      return;
    }

    if (result.approved && result.deliveryOutbox?.length) {
      if (result.customerMessage && to) {
        try {
          await sendCustomerNotice(sender, to, result.customerMessage, noticeIds);
        } catch {
          /* best-effort */
        }
      }
      await flushOutbox(
        sender,
        to,
        result.deliveryOutbox,
        {
          companyId: msg.companyId,
          customerId: msg.customerId,
          conversationId,
        },
        gapMsFor(config.business),
      );
      // Correo pendiente (el cliente lo dejó junto al comprobante): cumplirlo ahora.
      const emailNote = await fulfillPendingEmailAndNotify(sender, to, { companyId: msg.companyId, customerId: msg.customerId, conversationId, state });
      // Invitación a la tienda: SIEMPRE el último mensaje de la entrega.
      if (result.deliveryStoreInvite) {
        await flushOutbox(sender, to, [result.deliveryStoreInvite], { companyId: msg.companyId, customerId: msg.customerId, conversationId }, gapMsFor(config.business));
      }
      await saveState(conversationId, state as ConversationState);
      // Aviso al dueño por cada venta automática (entrega por inventario).
      if (result.autoSales?.length && waSender) {
        const adminPhone = (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "");
        if (adminPhone) {
          for (const s of result.autoSales) {
            try {
              await sendText(waSender, adminPhone, autoSaleNotice(s, md.customerPhone ?? to));
            } catch {
              /* best-effort */
            }
          }
        }
      }
      // Pasar a atención humana en este camino de auto-entrega (el modelo no llamó a
      // entregar_producto): por pauseHumanAfterSale, o por entrega manual / sin stock.
      if (result.shouldPauseHuman) {
        await muteCustomerToHuman(msg.companyId, conversationId, md.customerPhone ?? to);
        const adminPhone = waSender
          ? (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "")
          : "";
        if (adminPhone) {
          const manual = result.manualNeeded ?? [];
          const adminMsg = manual.length
            ? `🔔 Pago confirmado de ${md.customerPhone ?? to}. Falta ENTREGAR MANUALMENTE: ${manual.join(", ")}.` +
              (result.outOfStock?.length ? ` ⚠️ SIN STOCK en inventario: ${result.outOfStock.join(", ")}.` : "") +
              ` El chat quedó en atención humana (Agente IA → Bot y avisos → Atención humana).`
            : `✅ Venta entregada a ${md.customerPhone ?? to}. Pasé el chat a atención humana automáticamente (configurado en el producto). Lo ves en Agente IA → Bot y avisos → Atención humana.`;
          try {
            await sendText(waSender!, adminPhone, adminMsg + emailNote);
          } catch {
            /* best-effort */
          }
        }
      }
      if (emailNote && !result.shouldPauseHuman && waSender) {
        const adminPhone = (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "");
        if (adminPhone) {
          try {
            await sendText(waSender, adminPhone, `✉️ Venta de ${md.customerPhone ?? to}:${emailNote}`);
          } catch {
            /* best-effort */
          }
        }
      }
      console.log(`[agent] recheckPayment: aprobado y entregado (conv=${conversationId})`);
      return;
    }
    if (result.approved) {
      // Aprobado pero sin entrega digital (no digital): solo persistir estado.
      await saveState(conversationId, state as ConversationState);
      return;
    }

    // Conciliación del modo ausente: sin coincidencia el chat queda como estaba, en espera.
    if (opts.onMiss === "wait") return;
    // Sin match tras 1 min → derivar a un asesor humano y tranquilizar al cliente.
    await setBotPaused(msg.companyId, conversationId, true);
    state.pendingRecheckAt = null;
    await saveState(conversationId, state as ConversationState);
    if (to) {
      try {
        await sendText(
          sender,
          to,
          "Estoy verificando tu pago con un asesor para confirmarlo cuanto antes 🙏 En breve te confirmamos, ¡gracias por tu paciencia!",
        );
      } catch {
        /* best-effort */
      }
    }
    const adminPhone = waSender
      ? (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "")
      : "";
    if (adminPhone) {
      const caption =
        `🔔 Pago por validar de ${md.customerPhone ?? to}. No se encontró el comprobante automáticamente tras 1 min. ` +
        `Revísalo y confírmalo desde Comprobantes/Conversaciones. El bot quedó en atención humana para este cliente.` +
        (state.pendingDeliveryEmail ? ` El cliente pidió recibir el acceso también por correo (${state.pendingDeliveryEmail}): al aprobar, envíaselo desde Comprobantes.` : "");
      try {
        if (md.receiptMediaUrl) await sendMedia(waSender!, adminPhone, "image", md.receiptMediaUrl, caption);
        else await sendText(waSender!, adminPhone, caption);
      } catch {
        /* best-effort */
      }
    }
    console.log(`[agent] recheckPayment: sin match → derivado a humano (conv=${conversationId})`);
  } catch (err) {
    console.warn("[agent] recheckPayment falló:", err instanceof Error ? err.message : err);
  }
}

/**
 * Un pago YA CONFIRMADO por una pasarela externa (Mercado Pago, webhook
 * verificado contra su API) llegó para esta conversación: marcar pagado y
 * entregar automáticamente, fuera de un turno del modelo. Molde de
 * recheckPayment, pero sin matching (la pasarela es la fuente de verdad).
 */
export async function handleExternalPaymentApproved(opts: {
  /** Comprobante creado para este pago (si el caller lo tiene). */
  receiptId?: string | null;
  companyId: string;
  conversationId: string;
  productIds: string[];
  amountText: string;
  payerName?: string | null;
  provider?: string;
  /** Pedido con «Envíos» que cobraba el link: el pago se le acredita (adelanto o saldo). */
  orderId?: string | null;
  orderAmount?: number;
  /** Venta nueva idempotente por su origen (pedido de la tienda): entrega aunque el chat ya tuviera una venta cerrada. */
  newSale?: boolean;
}): Promise<void> {
  const provider = opts.provider ?? "Mercado Pago";
  try {
    const convo = await prisma.conversation.findFirst({
      where: { id: opts.conversationId, companyId: opts.companyId },
      select: { customerId: true, channel: true, customer: { select: { phone: true } } },
    });
    if (!convo) return;
    // Pago de pasarela o de la tienda: queda en el chat (la línea) por el que se entrega.
    await stampReceiptChat(opts.companyId, opts.receiptId, opts.conversationId);
    const runtime = await getConversationRuntime(opts.conversationId);
    if (!runtime) return;
    const state = runtime.state ?? {};

    let config: Awaited<ReturnType<typeof buildBotConfig>>;
    try {
      config = await buildBotConfig(opts.companyId);
    } catch {
      return;
    }
    // Canal web: la entrega va por socket al widget; los avisos al admin por WhatsApp.
    const isWeb = convo.channel === "web";
    const waSender = await loadWhatsappSender(opts.companyId);
    const sender = isWeb ? webSender(opts.conversationId) : await senderForChat(opts.companyId, opts.conversationId, waSender);
    if (!sender) return;
    // El sender WEB ignora `to`; el placeholder evita que un visitante anónimo
    // (phone sintético sin dígitos) se salte los guards `if (to)`.
    const to = isWeb ? "web" : convo.customer.phone.replace(/\D/g, "");
    const noticeIds = { companyId: opts.companyId, customerId: convo.customerId, conversationId: opts.conversationId };

    // Pedido con «Envíos»: el pago se acredita al pedido (adelanto o saldo). No hay
    // entrega digital ni cierre de carrito; con saldo pendiente el chat sigue abierto.
    if (opts.orderId) {
      const sym = symbolFor(config.business.currency);
      const credited = await creditOrderPayment({
        companyId: opts.companyId,
        customerId: convo.customerId,
        orderId: opts.orderId,
        amount: opts.orderAmount ?? 0,
        source: "MERCADOPAGO",
        method: provider,
        receiptId: opts.receiptId ?? null,
        state: state as ConversationState,
        sym,
      });
      if (!credited) {
        console.warn(`[agent] pago externo (${provider}): el pedido ${opts.orderId} no admite pagos (conv=${opts.conversationId})`);
        return;
      }
      if (credited.already) return;
      await saveState(opts.conversationId, state as ConversationState);
      if (to) {
        try {
          await sendCustomerNotice(sender, to, credited.customerMessage, noticeIds);
        } catch {
          /* best-effort */
        }
      }
      const o = credited.order;
      const adminPhoneOrder = waSender
        ? (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "")
        : "";
      if (adminPhoneOrder) {
        try {
          await sendText(
            waSender!,
            adminPhoneOrder,
            `💳 Pago por ${provider} confirmado para el pedido *${o.orderCode}*: ${sym} ${o.amount.toFixed(2)} de ${isWeb ? "un cliente del chat web" : convo.customer.phone}` +
              (opts.payerName ? ` (${opts.payerName})` : "") +
              (o.fullyPaid ? ". Pedido pagado por completo ✅" : `. Saldo pendiente: ${sym} ${o.balance.toFixed(2)}.`),
          );
        } catch {
          /* best-effort */
        }
      }
      console.log(`[agent] pago externo (${provider}) acreditado al pedido ${o.orderCode} (conv=${opts.conversationId})`);
      return;
    }

    // La entrega digital SIEMPRE va tras el pago aprobado (igual que el flujo de
    // comprobantes: tryApprovePayment/recheckPayment no consultan paymentMode —
    // ese modo gobierna pedidos físicos). assignAndBuildDelivery solo entrega
    // digitales; para físicos devuelve vacío → queda PAGADO + aviso al dueño.
    const result = await approveExternalPayment({
      companyId: opts.companyId,
      customerId: convo.customerId,
      conversationId: opts.conversationId,
      config,
      state,
      productIds: opts.productIds,
      receiptId: opts.receiptId ?? null,
      newSale: opts.newSale === true,
    });

    if ("kind" in result && result.kind === "already") {
      console.log(`[agent] pago externo (${provider}) ignorado: conversación ya pagada (conv=${opts.conversationId})`);
      return;
    }

    if (result.customerMessage && to) {
      try {
        await sendCustomerNotice(sender, to, result.customerMessage, noticeIds);
      } catch {
        /* best-effort */
      }
    }
    const deliveryOutbox = "deliveryOutbox" in result ? result.deliveryOutbox : undefined;
    if (deliveryOutbox?.length) {
      await flushOutbox(
        sender,
        to,
        deliveryOutbox,
        { companyId: opts.companyId, customerId: convo.customerId, conversationId: opts.conversationId },
        gapMsFor(config.business),
      );
    }
    const delivered = "delivered" in result ? result.delivered : undefined;
    const emailNote = delivered?.length
      ? await fulfillPendingEmailAndNotify(sender, to, { companyId: opts.companyId, customerId: convo.customerId, conversationId: opts.conversationId, state })
      : "";
    // Invitación a la tienda: SIEMPRE el último mensaje de la entrega.
    const storeInvite = "deliveryStoreInvite" in result ? result.deliveryStoreInvite : null;
    if (storeInvite) {
      await flushOutbox(sender, to, [storeInvite], { companyId: opts.companyId, customerId: convo.customerId, conversationId: opts.conversationId }, gapMsFor(config.business));
    }
    await saveState(opts.conversationId, state as ConversationState);

    const adminPhone = waSender
      ? (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "")
      : "";
    if (adminPhone) {
      try {
        await sendText(
          waSender!,
          adminPhone,
          `💳 Pago por ${provider} confirmado: *${opts.amountText}* de ${isWeb ? "un cliente del chat web" : convo.customer.phone}` +
            (opts.payerName ? ` (${opts.payerName})` : "") +
            (delivered?.length ? `. Producto entregado automáticamente ✅` : ". Coordina la entrega con el cliente.") +
            emailNote,
        );
      } catch {
        /* best-effort */
      }
      const autoSales = "autoSales" in result ? result.autoSales : undefined;
      if (autoSales?.length) {
        for (const s of autoSales) {
          try {
            await sendText(waSender!, adminPhone, autoSaleNotice(s, convo.customer.phone));
          } catch {
            /* best-effort */
          }
        }
      }
    }

    const shouldPauseHuman = "shouldPauseHuman" in result ? result.shouldPauseHuman : false;
    if (shouldPauseHuman) {
      await muteCustomerToHuman(opts.companyId, opts.conversationId, convo.customer.phone);
      const manualNeeded = ("manualNeeded" in result ? result.manualNeeded : undefined) ?? [];
      if (adminPhone && manualNeeded.length) {
        try {
          await sendText(
            waSender!,
            adminPhone,
            `🔔 Falta ENTREGAR MANUALMENTE: ${manualNeeded.join(", ")} (pago por ${provider} ya confirmado). El chat quedó en atención humana.`,
          );
        } catch {
          /* best-effort */
        }
      }
    }
    console.log(`[agent] pago externo (${provider}) aprobado y gestionado (conv=${opts.conversationId})`);

    // Rubro Comercial: marcar el pedido pendiente como PAGADO (no-op si no hay).
    const paidOrderId =
      (state as { pendingOrderId?: string | null }).pendingOrderId ??
      (await findPendingOrderForCustomer(opts.companyId, convo.customerId));
    if (paidOrderId) {
      await markOrderPaid(opts.companyId, paidOrderId, { source: provider }).catch(() => undefined);
    }

    // Si la conversación es de un FLUJO esperando en «Validar pago», continuar
    // por la rama aprobada (no-op absoluto en modo AI).
    await resumeFlowOnPaymentOutcome({
      companyId: opts.companyId,
      conversationId: opts.conversationId,
      outcome: "approved",
    });
  } catch (err) {
    console.warn("[agent] handleExternalPaymentApproved falló:", err instanceof Error ? err.message : err);
  } finally {
    // Meta Conversions API: el pago por pasarela también es una venta. Al final,
    // cuando el comprobante ya quedó ligado a su pedido (una compra por pedido).
    if (opts.receiptId) void recordSaleForMeta(opts.companyId, { receiptId: opts.receiptId });
  }
}

/** ¿La conversación está esperando/validando un pago? (contexto para leer comprobantes). */
function isPaymentContext(state: ConversationState): boolean {
  if (state.lastPaymentPromptAt) return true;
  const s = state.status ?? "";
  return s === "ESPERANDO_PAGO" || s === "ESPERANDO_VALIDACION";
}

/**
 * Imagen recibida del cliente. NO responde al cliente ni valida aquí: el AGENTE es
 * la ÚNICA voz. Esto le da "ojos" al agente (que es texto-only) y distingue dos casos:
 *
 *  A) Es un COMPROBANTE de pago (tiene datos leídos —monto/op/código— o el modelo lo
 *     clasifica como comprobante): guarda `state.lastReceipt` (el system prompt lo
 *     expone como `comprobanteLeido`) y reenvía el comprobante al admin como aviso. El
 *     turno (debounced) lo verá y llamará a validar_pago. — flujo de pago ACTUAL, intacto.
 *
 *  B) NO es comprobante (una foto cualquiera: producto, álbum, pantalla): NO se guarda
 *     como pago ni se avisa al dueño. Se anota en el mensaje del cliente QUÉ muestra la
 *     imagen (description) para que el agente la interprete y siga la conversación.
 */
/**
 * Pipeline de comprobante para una imagen entrante (WhatsApp o chat web), con el
 * gate `receiptReadsInFlight`: mientras la visión lee la imagen, el turno del
 * agente se DIFIERE para que valide con el código ya guardado en lastReceipt.
 * Si no, un texto que llega aparte (ej. "Listo") dispara su turno con el debounce
 * ANTES de que la visión guarde el código → valida con code=[] → pide el nombre
 * del titular en vano → bucle. (race del debounce vs. visión)
 * No hace nada si la empresa no tiene cobros habilitados. Channel-agnóstico:
 * de `inbound` solo usa fromPhone, mediaUrl y text (caption).
 */
export async function processInboundReceiptImage(
  companyId: string,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  convo: { conversationId: string; customerId: string; state: ConversationState },
  inbound: Pick<InboundMessage, "fromPhone" | "mediaUrl" | "text">,
  userMessageId: string,
): Promise<void> {
  if (!(config as { payment?: { enabled?: boolean } }).payment?.enabled) return;
  const rk = convo.conversationId;
  receiptReadsInFlight.set(rk, (receiptReadsInFlight.get(rk) ?? 0) + 1);
  try {
    await handleInboundImage(companyId, config, convo, inbound, userMessageId);
  } finally {
    const n = (receiptReadsInFlight.get(rk) ?? 1) - 1;
    if (n > 0) receiptReadsInFlight.set(rk, n);
    else receiptReadsInFlight.delete(rk);
  }
}

/**
 * Sticker entrante: UNA llamada de visión que describe qué muestra/expresa y lo
 * anota en el mensaje del cliente ("[El cliente envió un sticker que muestra: …]")
 * para que buildHistory se lo pase al agente. Sin lógica de comprobante, sin aviso
 * al admin y sin depender de que los pagos estén activos. Usa el mismo gate que la
 * lectura de comprobantes para que un texto que llegue aparte no dispare el turno
 * antes de tener la descripción. Best-effort: si falla, queda "[el cliente envió un sticker]".
 */
export async function processInboundSticker(
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  convo: { conversationId: string },
  inbound: Pick<InboundMessage, "fromPhone" | "mediaUrl" | "text">,
  userMessageId: string,
): Promise<void> {
  const ai = (config as { openai?: import("../../lib/ai-providers").AiSettings }).openai;
  if (!ai?.apiKey || !inbound.mediaUrl) return;
  if (inbound.text && inbound.text.trim()) return; // ya trae texto: no lo pisamos
  const rk = convo.conversationId;
  receiptReadsInFlight.set(rk, (receiptReadsInFlight.get(rk) ?? 0) + 1);
  try {
    const description = await describeSticker(ai, inbound.mediaUrl, { companyId: config.business.id, conversationId: convo.conversationId, purpose: "sticker" });
    if (description) {
      await annotateMessageText(userMessageId, `[El cliente envió un sticker que muestra: ${description}]`);
    }
    console.log(`[agent] sticker de ${inbound.fromPhone}: desc="${description ?? "-"}"`);
  } finally {
    const n = (receiptReadsInFlight.get(rk) ?? 1) - 1;
    if (n > 0) receiptReadsInFlight.set(rk, n);
    else receiptReadsInFlight.delete(rk);
  }
}

async function handleInboundImage(
  companyId: string,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  convo: { conversationId: string; customerId: string; state: ConversationState },
  inbound: Pick<InboundMessage, "fromPhone" | "mediaUrl" | "text">,
  userMessageId: string,
): Promise<void> {
  const imageUrl = inbound.mediaUrl;
  const fromPhone = inbound.fromPhone;
  if (!imageUrl || !fromPhone) return;

  // 1) Visión (best-effort; requiere la API key del tenant).
  const ai = (config as { openai?: import("../../lib/ai-providers").AiSettings }).openai;
  const receipt = ai?.apiKey ? await readReceiptImage(ai, imageUrl, { companyId, conversationId: convo.conversationId, purpose: "comprobante" }).catch(() => null) : null;

  // Datos de pago leídos (llaves de validación). Si hay datos, es comprobante seguro.
  const looksLikeReceipt = !!(receipt && (receipt.amountText || receipt.securityCode || receipt.operationNumber));
  // Salvaguarda anti-regresión: un comprobante real pero borroso (sin datos) que el
  // modelo igual reconoce como pago SIGUE entrando al flujo de validación de siempre.
  const treatAsReceipt = looksLikeReceipt || receipt?.isReceipt === true;

  // CASO B — no es comprobante: anotar la descripción y dejar que el agente converse.
  if (!treatAsReceipt) {
    const caption = (inbound.text ?? "").trim();
    if (receipt?.description) {
      // Anotamos qué muestra la imagen para que el agente (texto-only) responda en
      // contexto en vez de asumir que es un pago. Con caption, se conserva y se suma.
      await annotateMessageText(
        userMessageId,
        caption ? `${caption}\n[La imagen muestra: ${receipt.description}]` : `[El cliente envió una imagen que muestra: ${receipt.description}]`,
      );
    }
    console.log(`[agent] imagen de ${fromPhone}: NO es comprobante (desc="${receipt?.description ?? "-"}"); el agente la interpreta en contexto`);
    return;
  }

  // CASO A — comprobante: guardar lo leído (aunque sea parcial / nulo) para que el AGENTE
  // lo use en su turno y decida: con código valida solo; sin código pedirá el titular.
  const prevReceipt = convo.state.lastReceipt ?? null;
  convo.state.lastReceipt = {
    amountText: receipt?.amountText ?? null,
    time: receipt?.time ?? null,
    operationNumber: receipt?.operationNumber ?? null,
    securityCode: receipt?.securityCode ?? null,
    mediaUrl: imageUrl,
    at: new Date().toISOString(),
  };
  // Recompra: el chat ya tenía una venta cerrada y llega OTRA captura. Se reabre la
  // venta para que se valide como cualquier compra (antes respondía «ya está confirmado»
  // sin buscar el comprobante nuevo). Ver repurchase.ts.
  if (convo.state.status === "PAGADO" || convo.state.status === "ENTREGADO") {
    const cartNow = await summarizeCart(companyId, convo.customerId).catch(() => null);
    const reopened = reopenSaleForNewReceipt(convo.state, prevReceipt, cartNow?.productIds ?? []);
    if (reopened !== "no") {
      console.log(`[agent] compra nueva en chat cerrado (${reopened}) convo=${convo.conversationId}`);
    }
  }
  // Contexto de pago implícito: si nunca se enviaron los métodos por herramienta
  // (cliente recurrente que paga directo, o el dato salió en texto libre), un
  // comprobante con datos prueba que el cliente ya los tenía. Así el turno arranca
  // en esperandoPago y el prompt guía directo a validar_pago (cuya guarda de
  // secuencia, si esta escritura pierde una carrera, aplica el mismo criterio).
  if (looksLikeReceipt && !convo.state.lastPaymentPromptAt) {
    convo.state.lastPaymentPromptAt = new Date().toISOString();
  }
  await saveState(convo.conversationId, convo.state);

  // Chat con un asesor: no habrá turno del agente que registre el pago, así que el
  // comprobante se guarda aquí para que el dueño lo apruebe en Comprobantes.
  await saveReceiptForHumanChat(companyId, config, convo, fromPhone, convo.state.lastReceipt).catch((err) =>
    console.warn("[agent] no se guardó el comprobante del chat con asesor:", err instanceof Error ? err.message : err),
  );

  // Reenviar el comprobante al admin (solo aviso; NO pausa el bot, NO responde al cliente).
  {
    const adminPhone = (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "");
    if (adminPhone) {
      const name = await getCustomerName(convo.customerId);
      const datos = looksLikeReceipt
        ? `Monto: ${receipt!.amountText ?? "—"}` +
          (receipt!.securityCode ? ` · cód: ${receipt!.securityCode}` : "") +
          (receipt!.operationNumber ? ` · op: ${receipt!.operationNumber}` : "")
        : "No se pudo leer automáticamente; revísalo.";
      const caption = `🧾 Comprobante recibido${name ? ` de ${name}` : ""} (${fromPhone}).\n${datos}`;
      // Sale por la línea del chat donde llegó el comprobante.
      await sendOwnerNotice(companyId, "", {
        conversationId: convo.conversationId,
        adminPhone: config.business.adminPhone,
        media: { kind: "image", url: imageUrl, caption },
      });
    }
  }

  console.log(
    `[agent] comprobante de ${fromPhone} leído (monto=${receipt?.amountText ?? "-"} cód=${receipt?.securityCode ?? "-"}); lo validará el agente en su turno`,
  );
}

/**
 * Qué comprobante se guarda cuando la captura llega con el chat en manos de un asesor.
 * Con el bot activo devuelve null: ahí lo registra el agente en su turno. Puro.
 */
export function humanChatReceiptPlan(input: {
  botPaused: boolean;
  receipt: { amountText?: string | null; operationNumber?: string | null; securityCode?: string | null; mediaUrl?: string | null; at?: string | null } | null | undefined;
  cartProductIds: string[];
  selectedProductId?: string | null;
}): { amount: number | undefined; productIds: string[]; operation: string | null; key: string } | null {
  if (!input.botPaused || !input.receipt?.at) return null;
  const productIds = input.cartProductIds.length
    ? [...new Set(input.cartProductIds)]
    : input.selectedProductId
      ? [input.selectedProductId]
      : [];
  return {
    amount: parseAmountNumber(input.receipt.amountText),
    productIds,
    operation: input.receipt.operationNumber?.trim() || null,
    key: input.receipt.at,
  };
}

/** Ventana para tratar dos capturas sin número de operación como el mismo pago. */
const HUMAN_RECEIPT_DEDUP_MS = 30 * 60_000;

/**
 * Captura de pago en un chat con asesor: deja el comprobante EN_REVISION (pasó en prod:
 * salía el aviso al dueño pero no quedaba ningún comprobante ni la venta). No le escribe
 * al cliente; solo deja una nota interna. No duplica la misma operación ni el mismo pago.
 */
async function saveReceiptForHumanChat(
  companyId: string,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  convo: { conversationId: string; customerId: string; state: ConversationState },
  fromPhone: string,
  receipt: ConversationState["lastReceipt"],
): Promise<void> {
  const current = await prisma.conversation.findUnique({ where: { id: convo.conversationId }, select: { botPaused: true } });
  const cart = current?.botPaused ? await summarizeCart(companyId, convo.customerId).catch(() => null) : null;
  const plan = humanChatReceiptPlan({
    botPaused: current?.botPaused === true,
    receipt,
    cartProductIds: cart?.items.map((it) => it.productId) ?? [],
    selectedProductId: convo.state.selectedProductId ?? null,
  });
  if (!plan) return;
  // Pago de la oferta posventa: el comprobante queda con ese producto, no con el ya entregado.
  const productIds = paymentPickFor(config, convo.state, cart?.items.map((it) => it.productId) ?? [], plan.amount ?? null).productIds;

  const amount = String(plan.amount ?? 0);
  const duplicate = await prisma.paymentReceipt.findFirst({
    where: plan.operation
      ? { companyId, operationCode: plan.operation }
      : { companyId, customerId: convo.customerId, source: "chat", amountPaid: amount, createdAt: { gte: new Date(Date.now() - HUMAN_RECEIPT_DEDUP_MS) } },
    select: { id: true },
  });
  if (duplicate) return;

  const created = await createReviewReceipt({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.conversationId,
    customerPhone: fromPhone,
    currency: config.business.currency,
    productIds,
    amount: plan.amount,
    receipt,
    key: plan.key,
    meta: { humanChat: true, readAmount: plan.amount ?? null },
  });
  if (!created) return;

  const sym = symbolFor(config.business.currency);
  const detail = [plan.amount !== undefined ? `${sym} ${plan.amount.toFixed(2)}` : null, plan.operation ? `op ${plan.operation}` : null].filter(Boolean).join(", ");
  await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.conversationId,
    role: "SYSTEM",
    message: `🧾 Comprobante guardado en revisión${detail ? ` (${detail})` : ""}. Apruébalo o recházalo en Comprobantes.`,
    rawPayload: { source: "human-chat-receipt" },
  }).catch(() => undefined);
  console.log(`[agent] comprobante guardado en revisión (chat con asesor) convo=${convo.conversationId}`);
}

/**
 * Memoria durable de compras: ids de productos que el cliente YA compró y se le
 * entregaron (comprobantes APROBADOS), juntando productIds (carrito) y productId
 * (compra de un solo producto). No depende del historial reciente.
 */
async function getPurchasedProductIds(companyId: string, customerId: string, conversationId: string, liveState?: ConversationState | null): Promise<string[]> {
  const { mine } = await loadChatPurchases(companyId, customerId, conversationId, liveState);
  return productIdsOf(mine);
}

/** Ventana en la que todavía tiene sentido reponer el seguimiento al reactivar el bot. */
const RESUME_FOLLOWUPS_WINDOW_MS = 72 * 60 * 60 * 1000;

/**
 * ¿Se repone el seguimiento al devolver el chat al bot? Solo si el cliente escribió hace
 * poco y no tiene ya ningún seguimiento pendiente (tampoco uno manual: no se encima). Puro.
 */
export function shouldResumeFollowups(input: { lastCustomerMessageAt: Date | null; pendingFollowups: number; receiptsInReview?: number; now?: Date }): boolean {
  // Con un comprobante por aprobar es un comprador en espera: no se le insiste con la venta.
  if ((input.receiptsInReview ?? 0) > 0) return false;
  if (input.pendingFollowups > 0 || !input.lastCustomerMessageAt) return false;
  const age = (input.now ?? new Date()).getTime() - input.lastCustomerMessageAt.getTime();
  return age >= 0 && age <= RESUME_FOLLOWUPS_WINDOW_MS;
}

/**
 * Al pasar un chat a un asesor se cancelan sus recordatorios; al devolverlo al bot nadie
 * los reponía y el cliente quedaba sin ningún seguimiento (pasó en prod). Aquí se vuelve a
 * programar la serie normal. Los filtros de siempre (compró, pidió no ser contactado,
 * estado terminal) los aplica scheduleAutoReminders. Nunca lanza.
 */
export async function resumeFollowups(companyId: string, conversationId: string): Promise<boolean> {
  try {
    const convo = await prisma.conversation.findFirst({ where: { id: conversationId, companyId }, select: { customerId: true, state: true, botPaused: true } });
    if (!convo || convo.botPaused) return false;
    const [lastUser, pending, inReview] = await Promise.all([
      prisma.conversationMessage.findFirst({ where: { conversationId, role: "USER" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      prisma.scheduledMessage.count({ where: { companyId, customerId: convo.customerId, status: "PENDING", type: { in: FOLLOWUP_TYPES } } }),
      prisma.paymentReceipt.count({
        where: { companyId, customerId: convo.customerId, status: "EN_REVISION", createdAt: { gte: new Date(Date.now() - RESUME_FOLLOWUPS_WINDOW_MS) } },
      }),
    ]);
    if (!shouldResumeFollowups({ lastCustomerMessageAt: lastUser?.createdAt ?? null, pendingFollowups: pending, receiptsInReview: inReview })) return false;
    const config = await buildBotConfig(companyId);
    await scheduleAutoReminders(companyId, convo.customerId, conversationId, ((convo.state as ConversationState | null) ?? {}) as ConversationState, config);
    console.log(`[agent] seguimiento repuesto al reactivar el bot convo=${conversationId}`);
    return true;
  } catch (err) {
    console.warn("[agent] no se pudo reponer el seguimiento al reactivar:", err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Programa los recordatorios automáticos según el estado, usando las plantillas
 * configuradas (texto + imagen + variables) del negocio y el override por producto.
 */
async function scheduleAutoReminders(
  companyId: string,
  customerId: string,
  conversationId: string,
  state: ConversationState,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
): Promise<void> {
  // Modo ausente: quien ya pagó y espera la validación no recibe recordatorios de venta.
  if (awayPaymentWaiting(state)) return;
  // Carrito web en recuperación: a este chat solo le salen los avisos de esa recuperación,
  // no los recordatorios automáticos de un lead normal.
  // (El contexto cargado solo porque el cliente escribió no frena sus recordatorios de siempre.)
  const web = webCartOf(state);
  if (web && web.via !== "chat") return;
  const cart = await summarizeCart(companyId, customerId);
  const pid = cart.items[0]?.productId ?? state.selectedProductId ?? null;
  const product = pid ? config.products.find((p) => p.id === pid || p.slug === pid) : undefined;
  // Id real del producto (no el slug) para poder filtrar/cancelar recordatorios por producto en el panel.
  const productId = product?.id ?? null;
  const vars = {
    nombre: await getCustomerName(customerId),
    producto: product?.name,
    total: cart.items.length ? cart.totalText : undefined,
    negocio: config.business.name,
  };
  const followup = config.agent.followupConfig;
  const productReminder = (product as { reminderConfig?: unknown } | undefined)?.reminderConfig;
  const quietHours = (followup as { quietHours?: unknown } | null)?.quietHours;

  // Seguimiento inteligente (apagado por defecto): pausa pedida por el cliente y memoria
  // de pasos ya enviados. Sin esas opciones todo sale como siempre, contado desde ahora.
  const smart = normalizeSmartFollowup(followup);
  const now = new Date();
  const postponed = smart.postpone.enabled ? activePostpone(state, now) : null;
  const baseMs = postponed ? postponed.until.getTime() : now.getTime();

  // Programa la secuencia (varios mensajes) de un tipo: un ScheduledMessage por step,
  // cada uno con su delay (absoluto desde el momento base) y su contenido.
  const scheduleSeq = async (type: ReminderType, smType: ScheduledMessageType) => {
    // Pospuesto a pedido del cliente: ese día sale el mensaje que redactó el agente y
    // la secuencia normal se cuenta DESDE ahí (aunque la secuencia esté apagada, el
    // mensaje prometido sale igual).
    if (postponed?.body) {
      const meta: Record<string, unknown> = { postponed: true, dueAt: postponed.until.toISOString() };
      if (productId) meta.productId = productId;
      await scheduleReminder({
        companyId,
        customerId,
        conversationId,
        type: smType,
        sendAt: postponed.until,
        body: postponed.body,
        metadata: meta as Prisma.InputJsonValue,
        timezone: config.business.timezone,
        quietHours,
      });
    }
    const seq = resolveReminderSequence(followup, type, productReminder, vars);
    if (!seq.enabled) return;
    // No repetir pasos: se continúa en el siguiente al último que el cliente ya recibió
    // (derivado de las filas enviadas; no se guarda en el estado de la conversación).
    const lastSent = smart.resume.enabled
      ? await lastSentSequenceStep(companyId, customerId, smType, productId, followupMemoryCutoff(state, now))
      : -1;
    for (const { stepIndex, offsetSeconds } of resumeOffsets(seq.steps, lastSent)) {
      const step = seq.steps[stepIndex];
      const sendAt = new Date(baseMs + offsetSeconds * 1000);
      // Posición en la secuencia y hora planificada: el worker los usa para colapsar
      // pasos atrasados (envía solo el más reciente), vencerlos y ordenar con justicia
      // (sendAt se mueve con el pacing; dueAt conserva la hora original).
      const meta: Record<string, unknown> = { stepIndex, stepCount: seq.steps.length, dueAt: sendAt.toISOString() };
      if (step.mediaType) meta.mediaType = step.mediaType;
      if (productId) meta.productId = productId;
      // Oferta escalonada: viaja en la fila y se ACTIVA al enviarse el step (worker).
      if (step.offerPrice) meta.offerPrice = step.offerPrice;
      // Más mensajes del mismo paso: viajan en la fila y el worker los envía seguidos.
      if (step.extraMessages?.length) meta.extraMessages = step.extraMessages;
      await scheduleReminder({
        companyId,
        customerId,
        conversationId,
        type: smType,
        sendAt,
        body: step.message,
        mediaUrl: step.mediaUrl,
        metadata: meta as Prisma.InputJsonValue,
        timezone: config.business.timezone,
        quietHours,
      });
    }
  };

  const status = state.status ?? "";

  // Estados terminales/humano/entregado: no programar seguimiento (el post-venta lo
  // cubren los mensajes adicionales tras la entrega del Paso 5).
  if (["ENTREGADO", "PEDIDO_REGISTRADO", "RESERVA_SOLICITADA", "ASESOR_HUMANO"].includes(status)) return;
  // Cliente que pidió no ser contactado: nunca programar seguimientos (aunque el
  // dueño haya reactivado el bot y el cliente vuelva a escribir).
  const optOut = await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { optOutAt: true } });
  if (optOut?.optOutAt) return;

  // Abandono de carrito y dejado en visto son EXCLUYENTES: un mismo silencio no debe
  // disparar dos secuencias que se encimarían (parece spam). Si hay carrito/compra
  // pendiente → solo abandono de carrito (más específico y accionable); si no → solo
  // dejado en visto.
  if (status === "ESPERANDO_PAGO" && (cart.items.length || state.selectedProductId)) {
    await scheduleSeq("abandonedCart", ScheduledMessageType.ABANDONED_CART);
  } else {
    await scheduleSeq("leftOnRead", ScheduledMessageType.LEFT_ON_READ);
  }
}

/**
 * Tras una entrega automática fuera del turno del modelo: si el cliente dejó
 * un correo pendiente, se lo envía y le avisa por el chat. Devuelve una nota
 * corta para anexar al aviso del dueño ("" si no había correo pendiente).
 */
/**
 * Aviso al cliente que sale FUERA del turno del modelo (pago confirmado en segundo
 * plano, acceso enviado al correo). Se envía el mismo texto de siempre y además queda
 * en el chat con su número de seguimiento, así el panel lo muestra con aspas. El
 * revisor de entrega lo sigue pero no lo reenvía.
 */
async function sendCustomerNotice(
  sender: WhatsappSender,
  to: string,
  text: string,
  ids: { companyId: string; customerId: string; conversationId: string },
): Promise<void> {
  const r = await sendText(sender, to, text);
  await recordMessage({
    ...ids,
    role: "ASSISTANT",
    message: text,
    gatewayId: r.gatewayId,
    deliveryStatus: r.gatewayId ? "pending" : null,
    rawPayload: { source: NO_RETRY_SOURCES.paymentNotice },
  }).catch((err) => console.warn("[agent] no se pudo registrar el aviso al cliente:", err instanceof Error ? err.message : err));
}

async function fulfillPendingEmailAndNotify(
  sender: WhatsappSender,
  to: string,
  opts: { companyId: string; customerId: string; conversationId: string; state: ConversationState },
): Promise<string> {
  if (!opts.state.pendingDeliveryEmail) return "";
  const r = await fulfillPendingDeliveryEmail(opts);
  if (r.sent) {
    if (to) {
      try {
        await sendCustomerNotice(sender, to, `También te envié el acceso a tu correo ${r.email} ✉️ Si no lo ves, revisa spam o promociones.`, opts);
      } catch {
        /* best-effort */
      }
    }
    return ` Acceso enviado también al correo ${r.email} ✉️`;
  }
  if (r.code === "ALREADY_SENT") return "";
  return ` ⚠️ Pidió el acceso también al correo ${r.email ?? "—"} y no se pudo enviar (${r.code ?? "error"}): envíaselo desde Comprobantes.`;
}

export async function notifyAdmin(
  companyId: string,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  customerPhone: string,
  reason: unknown,
  opts: { optOut?: boolean; cancelled?: number; conversationId?: string | null } = {},
): Promise<void> {
  // Sale por la línea del chat (o por otra conectada si esa no puede enviar).
  const send = (text: string) => sendOwnerNotice(companyId, text, { conversationId: opts.conversationId, adminPhone: config.business.adminPhone });
  const num = customerPhone.replace(/\D/g, "");
  const reasonText = String(reason ?? "—");
  // Con varias líneas, el aviso dice por qué número habló el cliente (antes del enlace).
  const link = (await ownerLineNote(null, opts.conversationId)) + chatLinkLine(opts.conversationId);
  // "No me escribas más": aviso propio (no hay nada que atender; sí que respetar).
  if (opts.optOut) {
    const n = opts.cancelled ?? 0;
    try {
      await send(
        `🚫 El cliente (${customerPhone}) pidió que NO le escriban más.\n` +
          `Motivo: ${reasonText.replace(/^HUMAN(\[[A-Z_]+\])?:\s*/, "") || "—"}\n\n` +
          `Se pausó el bot, se cancelaron ${n} recordatorio${n === 1 ? "" : "s"} pendiente${n === 1 ? "" : "s"} y queda EXCLUIDO de campañas y seguimientos automáticos (aunque reactives el bot).\n` +
          `Si fue un malentendido, quítale la marca "No contactar" en Conversaciones.` +
          link,
      );
    } catch {
      /* best-effort */
    }
    return;
  }
  // Encabezado por motivo para que el dueño sepa de un vistazo si hay una venta
  // que cerrar, una consulta que responder o un problema que resolver.
  const motivo = /^HUMAN\[([A-Z_]+)\]/.exec(reasonText)?.[1] ?? "";
  const header =
    motivo === "NEGOCIACION"
      ? `💬 Negociación de precio: el cliente (${customerPhone}) pide una rebaja.`
      : motivo === "CONSULTA"
        ? `❓ Consulta sin respuesta: el cliente (${customerPhone}) preguntó algo que el agente no pudo responder.`
        : motivo === "RECLAMO"
          ? `⚠️ Reclamo del cliente (${customerPhone}).`
          : motivo === "PAGO_POR_CONFIRMAR"
            ? `🧾 Pago por confirmar del cliente (${customerPhone}).`
            : motivo === "PEDIDO"
              ? `🛒 Pedido por coordinar del cliente (${customerPhone}).`
            : motivo === "PAGO"
              ? `💳 Problema de pago del cliente (${customerPhone}).`
            : `🔔 Un cliente (${customerPhone}) necesita atención humana.`;
  try {
    await send(
      `${header}\n` +
        `${motivo === "PAGO_POR_CONFIRMAR" || motivo === "PEDIDO" ? "Detalle" : "Motivo"}: ${reasonText.replace(/^HUMAN(\[[A-Z_]+\])?:\s*/, "")}\n\n` +
        (motivo === "PAGO_POR_CONFIRMAR"
          ? `Apruébalo en Comprobantes o registra el pago en Pedidos: el bot se reactiva solo y el cliente recibe la confirmación.\n\n`
          : "") +
        `El bot quedó pausado para este cliente. Para atenderlo tú:\n` +
        `• Responder: *${num} tu mensaje*\n` +
        `• Reactivar el bot: *BOT ${num}*\n` +
        (link ? `(O atiéndelo desde la web:)${link}` : `(También puedes atenderlo desde la web, en Conversaciones.)`),
    );
  } catch {
    /* best-effort */
  }
}

/**
 * Procesa un comando del dueño enviado por WhatsApp (canal = número de notificación).
 * Devuelve true si era un comando (y ya se actuó); false si era texto normal.
 * Comandos: HUMANO/PAUSAR/ASESOR <num> [msg], BOT/REANUDAR/ACTIVAR <num>,
 * ESTADO <num>, y relay "<num> mensaje".
 */
async function handleOwnerCommand(
  companyId: string,
  config: Awaited<ReturnType<typeof buildBotConfig>>,
  inbound: InboundMessage,
  /** Línea a la que escribió el dueño (null = la principal): por ahí se le contesta. */
  lineId: string | null = null,
): Promise<boolean> {
  const text = (inbound.text ?? "").trim();
  if (!text) return false;

  // Se le contesta al número desde el que escribió y por la misma línea.
  const reply = async (msg: string) => {
    await sendOwnerNotice(companyId, msg, { lineId, to: inbound.fromPhone, adminPhone: config.business.adminPhone });
  };
  // Con varias líneas, el comando actúa sobre el chat del cliente en esa línea.
  const prefer = (await companyHasLines(companyId)) ? { lineId } : undefined;

  const m = text.match(/^(HUMANO|PAUSAR|ASESOR|BOT|REANUDAR|ACTIVAR|ESTADO)\s*\+?(\d{8,15})?\s*([\s\S]*)$/i);
  if (m) {
    const cmd = m[1].toUpperCase();
    const num = m[2];
    const rest = (m[3] ?? "").trim();
    if (!num) {
      await reply(`Indica el número del cliente. Ej: *${cmd} 51999888777*`);
      return true;
    }
    const convo = await findConversationByCustomerPhone(companyId, num, prefer);
    if (!convo) {
      await reply(`No encontré una conversación con ${num}.`);
      return true;
    }
    if (["HUMANO", "PAUSAR", "ASESOR"].includes(cmd)) {
      await setBotPaused(companyId, convo.id, true);
      if (rest) {
        await sendHumanReply(companyId, convo.id, rest);
        void noteAdvisorMessage(companyId, convo.id, rest);
      }
      await reply(
        `✅ Tomaste el control de ${num}. El bot quedó pausado.\n` +
          `Respóndele con: *${num} tu mensaje*\nReactivar el bot: *BOT ${num}*`,
      );
      return true;
    }
    if (["BOT", "REANUDAR", "ACTIVAR"].includes(cmd)) {
      await setBotPaused(companyId, convo.id, false);
      await reply(`✅ Bot reactivado para ${num}. El agente vuelve a responder.`);
      return true;
    }
    if (cmd === "ESTADO") {
      await reply(`Estado de ${num}: ${convo.botPaused ? "ATENCIÓN HUMANA (bot pausado)" : "BOT ACTIVO"}.`);
      return true;
    }
  }

  // Relay: "<num> mensaje" → responder al cliente (toma control si hace falta)
  const r = text.match(/^\+?(\d{8,15})\s+([\s\S]+)$/);
  if (r) {
    const num = r[1];
    const msg = r[2].trim();
    const convo = await findConversationByCustomerPhone(companyId, num, prefer);
    if (!convo) {
      await reply(`No encontré una conversación con ${num}.`);
      return true;
    }
    if (!convo.botPaused) await setBotPaused(companyId, convo.id, true);
    await sendHumanReply(companyId, convo.id, msg);
    void noteAdvisorMessage(companyId, convo.id, msg);
    return true;
  }

  // No es un comando: el dueño puede usar el bot como cliente.
  return false;
}

/** Videos que la guardia prepara como máximo en un turno (cada uno descarga y comprime). */
const DRIVE_LINK_GUARD_MAX = 2;

/**
 * El agente pegó el link de un video pesado de la entrega en vez de adjuntarlo. Si el
 * producto tiene «Enviar los videos pesados como video» y el cliente aún no compró, el
 * sistema manda el video preparado (mismo camino que enviar_archivo_drive) y quita el
 * link. Si ese video ya se le adjuntó, manda otro de la misma carpeta. Si no se pudo
 * preparar, el link se queda como estaba. Nunca lanza.
 */
async function applyDriveVideoLinkGuard(ctx: TurnContext, finalText: string): Promise<string> {
  try {
    const texts = [finalText, ...ctx.outbox.map((m) => m.text ?? m.caption ?? ""), ...(ctx.outboxAfter ?? []).map((m) => m.text ?? m.caption ?? "")];
    const ids = [...new Set(texts.flatMap((t) => driveFileIdsIn(t)))];
    if (!ids.length) return finalText;
    const products = (ctx.config.products ?? []).filter((p) => {
      const dd = p.digitalDelivery as { driveVideoAttach?: boolean } | null | undefined;
      return dd?.driveVideoAttach === true && !drivePurchased(ctx.state, p);
    });
    if (!products.length) return finalText;
    const replaced = new Set<string>();
    let prepared = 0;
    for (const id of ids) {
      if (prepared >= DRIVE_LINK_GUARD_MAX) break;
      for (const product of products) {
        const idx = getIndex(product.id);
        const entry = idx?.byId.get(id);
        if (!idx || !entry || !isHeavyDriveVideo(entry)) continue;
        const sent = Array.isArray(ctx.state.driveAttachedIds) ? ctx.state.driveAttachedIds : [];
        // Ya se le adjuntó: va otro video de la misma carpeta, no el mismo.
        const target = sent.includes(id)
          ? pickSiblingVideo(entry.parentId ? (idx.children.get(entry.parentId) ?? []) : [], id, sent, (e) => isHeavyDriveVideo(e))
          : entry;
        if (!target) break;
        const r = await driveVideoInstead(ctx, product, target, undefined);
        if (r) {
          replaced.add(id);
          prepared++;
        }
        break;
      }
    }
    if (!replaced.size) return finalText;
    const clean = (t: string | undefined) => (t ? stripDriveFileLinks(t, replaced).text : t);
    for (const list of [ctx.outbox, ctx.outboxAfter ?? []]) {
      for (const m of list) {
        if (m.kind === "text") m.text = clean(m.text);
        else if (m.caption) m.caption = clean(m.caption);
      }
      for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === "text" && !list[i].text) list.splice(i, 1);
    }
    (ctx.guardEvents ??= []).push(`link de video de Drive en el texto: el sistema lo quitó y mandó ${replaced.size === 1 ? "el video" : `${replaced.size} videos`} como adjunto`);
    console.warn(`[drive-guard] ${replaced.size} link(s) de video retirado(s) y enviado(s) como video convo=${ctx.conversationId}`);
    return clean(finalText) ?? "";
  } catch (err) {
    console.warn("[drive-guard] guardia de link de video falló (el texto sale como estaba):", err instanceof Error ? err.message : err);
    return finalText;
  }
}

/**
 * Retira de la respuesta (texto final, textos y captions del outbox) las URLs de
 * carpetas de la entrega de Drive de los productos que el cliente NO compró. Deja
 * nota SYSTEM en el chat y log. Devuelve el texto final ya limpio.
 */
async function applyDriveFolderGuard(ctx: TurnContext, finalText: string): Promise<string> {
  const candidates = [finalText, ...ctx.outbox.map((m) => m.text ?? m.caption ?? ""), ...(ctx.outboxAfter ?? []).map((m) => m.text ?? m.caption ?? "")];
  if (!candidates.some((t) => t && t.includes("google.com"))) return finalText;
  const blocked = blockedFolderIdsFor(ctx.config.products, ctx.state);
  // Links de DOCUMENTOS de la entrega (PDF, Word, zip…) de productos que el cliente no compró.
  const lockedDocs = lockedDocumentIdsFor(ctx.config.products, ctx.state, [...new Set(candidates.flatMap((t) => driveDocIdsIn(t)))]);
  if (!blocked.size && !lockedDocs.size) return finalText;
  let removed = 0;
  let removedDocs = 0;
  const clean = (t: string | undefined) => {
    if (!t) return t;
    const r = stripBlockedFolderLinks(t, blocked);
    removed += r.removed;
    const d = stripLockedDocumentLinks(r.text, lockedDocs);
    removedDocs += d.removed;
    return d.text;
  };
  const text = clean(finalText) ?? "";
  for (const list of [ctx.outbox, ctx.outboxAfter ?? []]) {
    for (const m of list) {
      if (m.kind === "text") m.text = clean(m.text);
      else if (m.caption) m.caption = clean(m.caption);
    }
    // Un texto que quedó vacío no se envía.
    for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === "text" && !list[i].text) list.splice(i, 1);
  }
  if (removed) {
    console.warn(`[drive-guard] ${removed} link(s) de carpeta retirado(s) (cliente sin compra) convo=${ctx.conversationId}`);
    await recordMessage({
      companyId: ctx.companyId,
      customerId: ctx.customerId,
      conversationId: ctx.conversationId,
      role: "SYSTEM",
      message: `🔒 Se retiró ${removed === 1 ? "un link de carpeta" : `${removed} links de carpetas`} de la entrega de Drive: el cliente aún no compró.`,
      rawPayload: { source: "drive-guard", removed },
    }).catch(() => undefined);
  }
  if (removedDocs) {
    console.warn(`[drive-guard] ${removedDocs} link(s) de documento retirado(s) (cliente sin compra) convo=${ctx.conversationId}`);
    (ctx.guardEvents ??= []).push(`${removedDocs === 1 ? "link de documento" : `${removedDocs} links de documentos`} de la entrega retirado(s): el cliente aún no compró`);
    await recordMessage({
      companyId: ctx.companyId,
      customerId: ctx.customerId,
      conversationId: ctx.conversationId,
      role: "SYSTEM",
      message: `🔒 Se retiró ${removedDocs === 1 ? "un link de documento" : `${removedDocs} links de documentos`} de la entrega de Drive: el cliente aún no compró.`,
      rawPayload: { source: "drive-guard", removedDocs },
    }).catch(() => undefined);
  }
  return text;
}
