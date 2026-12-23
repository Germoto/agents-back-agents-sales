/**
 * Evento «comprobante.sin_validar»: un comprobante lleva N minutos en PENDIENTE o
 * EN_REVISION y nadie lo resolvió. Se avisa UNA sola vez por comprobante a los webhooks
 * suscritos (típicamente una Acción HTTP que abre un trabajo en otro sistema).
 *
 * Aditivo: sin un webhook activo suscrito a este evento, la revisión no hace nada. No toca
 * la validación automática, el recheck ni los avisos por WhatsApp al dueño.
 */

import { prisma } from "../../lib/prisma";
import * as webhooks from "../outgoing-webhooks/outgoing-webhooks.service";
import * as cart from "../agent/cart.service";
import * as owner from "../agent/conversation.service";
import { awayModeActive } from "../agent/payment-methods";

/** Comprobantes más viejos que esto no se avisan (evita una ráfaga al estrenar o tras una caída larga). */
export const UNVALIDATED_MAX_AGE_MS = 2 * 60 * 60_000;
/** Tope de avisos por negocio y hora: cada aviso puede abrir un trabajo en el destino. */
export const UNVALIDATED_MAX_PER_HOUR = 20;
const WAITING_WINDOW_MS = 24 * 60 * 60_000;
const WAITING_STATES = ["ESPERANDO_PAGO", "ESPERANDO_VALIDACION"];
const DEFAULT_MINUTES = 3;

export type UnvalidatedReason = "sin_captura" | "nombre_no_coincide" | "monto_distinto" | "sin_cliente" | "validador_sin_respuesta" | "otro";

/** Minutos de espera válidos (1 a 60); cualquier otra cosa vuelve al valor de fábrica. */
export function cleanUnvalidatedMinutes(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 60 ? n : DEFAULT_MINUTES;
}

/** Monto de un texto («S/ 10.00», «10,50», 10) o null. */
export function parseAmount(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const m = String(v).replace(/\s/g, "").match(/\d+(?:[.,]\d+)?/);
  if (!m) return null;
  const n = Number(m[0].replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const sameAmount = (a: number | null, b: number | null): boolean => a != null && b != null && Math.abs(a - b) < 0.005;

/** Un chat que espera un pago, con los montos por los que podría estar esperando. */
export interface WaitingChat {
  customerId: string;
  name: string | null;
  phone: string | null;
  amounts: number[];
  /** Ya mandó una captura en este cobro. */
  hasCapture: boolean;
  /** Último dato que el agente le pidió al validar (state.lastValidationAsk.kind). */
  askKind: string | null;
}

export interface ReasonInput {
  /** Captura enviada por el cliente en el chat (comprobante con cliente), o pago recibido por el validador. */
  fromChat: boolean;
  amount: number | null;
  /** «La reviso yo», modo ausente o chat con una persona: se retuvo a propósito. */
  heldOnPurpose: boolean;
  /** Para una captura del chat: hay un pago recibido por el validador con ese monto. */
  validatorHasAmount: boolean;
  /** Para una captura del chat: lo último que el agente le pidió a ese cliente. */
  askKind: string | null;
  waiting: WaitingChat[];
}

/** Por qué sigue sin validar, con los datos que hay al momento de avisar. */
export function unvalidatedReason(input: ReasonInput): UnvalidatedReason {
  if (input.fromChat) {
    if (input.heldOnPurpose) return "otro";
    if (input.askKind === "amount_mismatch") return "monto_distinto";
    return input.validatorHasAmount ? "nombre_no_coincide" : "validador_sin_respuesta";
  }
  const matches = input.waiting.filter((w) => w.amounts.some((a) => sameAmount(a, input.amount)));
  if (matches.length > 1) return "otro";
  if (matches.length === 1) return matches[0].hasCapture ? "nombre_no_coincide" : "sin_captura";
  // Nadie espera ese monto exacto: si un único chat tiene anotado que pagó otro monto, es ese caso.
  const mismatched = input.waiting.filter((w) => w.askKind === "amount_mismatch");
  if (mismatched.length === 1) return "monto_distinto";
  return "sin_cliente";
}

/** El chat que espera ese monto, solo si es exactamente uno. */
export function probableCustomer(amount: number | null, waiting: WaitingChat[]): { id: string; nombre: string | null; telefono: string | null } | null {
  const matches = waiting.filter((w) => w.amounts.some((a) => sameAmount(a, amount)));
  if (matches.length !== 1) return null;
  const digits = (matches[0].phone ?? "").replace(/\D/g, "");
  return { id: matches[0].customerId, nombre: matches[0].name, telefono: digits || null };
}

type JsonObj = Record<string, unknown>;
const obj = (v: unknown): JsonObj => (v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : {});

/** Chats del negocio que esperan un pago (últimas 24 h), con sus montos posibles. */
async function loadWaitingChats(companyId: string, now: Date): Promise<WaitingChat[]> {
  const rows = await prisma.conversation.findMany({
    where: {
      companyId,
      lastMessageAt: { gte: new Date(now.getTime() - WAITING_WINDOW_MS) },
      OR: WAITING_STATES.map((s) => ({ state: { path: ["status"], equals: s } })),
    },
    orderBy: { lastMessageAt: "desc" },
    take: 40,
    select: { customerId: true, state: true, customer: { select: { name: true, phone: true } } },
  });
  const out: WaitingChat[] = [];
  for (const r of rows) {
    const st = obj(r.state);
    const lastReceipt = obj(st.lastReceipt);
    const amounts = [parseAmount(lastReceipt.amountText), parseAmount(st.mpAmount), parseAmount(obj(st.activeOffer).priceText)];
    try {
      amounts.push(parseAmount((await cart.summarizeCart(companyId, r.customerId)).totalText));
    } catch {
      // Sin carrito legible: quedan los montos del estado.
    }
    out.push({
      customerId: r.customerId,
      name: r.customer?.name ?? null,
      phone: r.customer?.phone ?? null,
      amounts: [...new Set(amounts.filter((a): a is number => a != null && a > 0))],
      hasCapture: Boolean(lastReceipt.mediaUrl || lastReceipt.at),
      askKind: typeof obj(st.lastValidationAsk).kind === "string" ? (obj(st.lastValidationAsk).kind as string) : null,
    });
  }
  return out;
}

/** La captura llegó por un chat: el cliente ya se conoce. */
async function knownCustomer(companyId: string, customerId: string): Promise<{ id: string; nombre: string | null; telefono: string | null } | null> {
  const c = await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true, name: true, phone: true } }).catch(() => null);
  if (!c) return null;
  const digits = (c.phone ?? "").replace(/\D/g, "");
  return { id: c.id, nombre: c.name ?? null, telefono: digits || null };
}

/** Negocios con un webhook activo suscrito al evento. */
async function subscribedCompanies(): Promise<string[]> {
  const hooks = await prisma.outgoingWebhook.findMany({ where: { active: true }, select: { companyId: true, events: true } });
  const ids = new Set<string>();
  for (const h of hooks) {
    if (Array.isArray(h.events) && (h.events as unknown[]).map(String).includes(webhooks.UNVALIDATED_EVENT)) ids.add(h.companyId);
  }
  return [...ids];
}

// Un aviso al dueño por negocio y hora cuando se alcanza el tope.
const capNoticeHour = new Map<string, string>();

/**
 * Una pasada: avisa los comprobantes que ya cumplieron su espera. Devuelve cuántos avisó.
 * Segura ante reinicios: la cola de webhooks tiene una clave única por comprobante y webhook
 * (guardada en base de datos) y el comprobante queda marcado al encolar.
 */
export async function processUnvalidatedReceipts(now: Date = new Date()): Promise<number> {
  const companies = await subscribedCompanies();
  let sent = 0;
  for (const companyId of companies) {
    try {
      sent += await processCompany(companyId, now);
    } catch (err) {
      console.error(`[sin-validar] company=${companyId}:`, err instanceof Error ? err.message : err);
    }
  }
  return sent;
}

async function processCompany(companyId: string, now: Date): Promise<number> {
  const cfg = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { unvalidatedAlertMinutes: true, awayMode: true, awayUntil: true } });
  // Modo ausente: los pagos se retienen a propósito y se concilian al volver.
  if (awayModeActive(cfg, now)) return 0;
  const minutes = cleanUnvalidatedMinutes(cfg?.unvalidatedAlertMinutes);
  const pendingWhere = {
    companyId,
    status: { in: ["PENDIENTE", "EN_REVISION"] as ("PENDIENTE" | "EN_REVISION")[] },
    unvalidatedNotifiedAt: null,
    // Una validación en curso (reserva vigente) no es un pago atascado.
    OR: [{ claimedUntil: null }, { claimedUntil: { lt: now } }],
  };
  const due = await prisma.paymentReceipt.findMany({
    where: { ...pendingWhere, createdAt: { lte: new Date(now.getTime() - minutes * 60_000), gte: new Date(now.getTime() - UNVALIDATED_MAX_AGE_MS) } },
    orderBy: { createdAt: "asc" },
    take: UNVALIDATED_MAX_PER_HOUR,
  });
  if (!due.length) return 0;

  const usedThisHour = await prisma.paymentReceipt.count({ where: { companyId, unvalidatedNotifiedAt: { gte: new Date(now.getTime() - 60 * 60_000) } } });
  let room = UNVALIDATED_MAX_PER_HOUR - usedThisHour;
  if (room <= 0) {
    const hour = now.toISOString().slice(0, 13);
    if (capNoticeHour.get(companyId) !== hour) {
      capNoticeHour.set(companyId, hour);
      void owner
        .notifyOwner(companyId, `⚠️ Hay más pagos sin validar de los que se avisan por hora (${UNVALIDATED_MAX_PER_HOUR}). Los siguientes se avisarán en la próxima hora; revísalos en Comprobantes.`)
        .catch(() => undefined);
    }
    return 0;
  }

  let waiting: WaitingChat[] | null = null;
  let sent = 0;
  for (const r of due) {
    if (room <= 0) break;
    // Al cumplirse el tiempo se vuelve a leer el estado: si ya se aprobó, rechazó o ignoró
    // (o entró a validarse ahora mismo), no se envía.
    const still = await prisma.paymentReceipt.findFirst({ where: { ...pendingWhere, id: r.id }, select: { id: true } });
    if (!still) continue;
    room -= 1;
    const md = obj(r.metadata);
    const amount = parseAmount(r.amountPaid) ?? parseAmount(r.amountExpected);
    const fromChat = Boolean(r.customerId) && r.source !== "validpay";
    waiting = waiting ?? (await loadWaitingChats(companyId, now).catch(() => []));
    let askKind: string | null = null;
    let validatorHasAmount = false;
    if (fromChat) {
      askKind = waiting.find((w) => w.customerId === r.customerId)?.askKind ?? null;
      const other = amount == null
        ? null
        : await prisma.paymentReceipt.findFirst({
            where: { companyId, source: "validpay", status: "PENDIENTE", id: { not: r.id }, createdAt: { gte: new Date(now.getTime() - UNVALIDATED_MAX_AGE_MS) }, amountPaid: r.amountPaid ?? undefined },
            select: { id: true },
          });
      validatorHasAmount = Boolean(other);
    }
    const motivo = unvalidatedReason({
      fromChat,
      amount,
      heldOnPurpose: md.ownerReview === true || md.away === true || md.humanChat === true,
      validatorHasAmount,
      askKind,
      waiting,
    });
    const queued = await webhooks.emitBusinessEvent(companyId, webhooks.UNVALIDATED_EVENT, {
      receiptId: r.id,
      customerId: r.customerId ?? null,
      conversationId: typeof md.conversationId === "string" ? md.conversationId : null,
      receiptExtra: {
        metodo: r.paymentSource ?? null,
        pagador: r.payerName ?? null,
        motivo,
        minutosEsperando: Math.max(0, Math.floor((now.getTime() - r.createdAt.getTime()) / 60_000)),
      },
      rootExtra: { clienteProbable: fromChat ? await knownCustomer(companyId, r.customerId!) : probableCustomer(amount, waiting) },
    });
    // Se marca DESPUÉS de encolar: si el servidor cae en medio, la siguiente pasada lo
    // intenta otra vez y la clave única de la cola impide el duplicado.
    await prisma.paymentReceipt.updateMany({ where: { id: r.id, unvalidatedNotifiedAt: null }, data: { unvalidatedNotifiedAt: now } });
    if (queued) sent += 1;
  }
  return sent;
}
