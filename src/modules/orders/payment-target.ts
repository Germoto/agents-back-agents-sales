/**
 * A qué pedido va un pago. Un solo lugar para decidirlo cuando el cliente tiene pedidos
 * creados por una Acción HTTP (reservas y otras gestiones externas), porque acreditar al
 * pedido equivocado avisa al sistema externo con la referencia que no es.
 *
 * Candidatos:
 *  - los pedidos con saldo en estado cobrable, y
 *  - el pedido MÁS RECIENTE del cliente si es externo, se canceló solo por vencimiento,
 *    no tiene pagos y venció hace poco (plazo configurable en la acción).
 *
 * Regla: un candidato = ese. Varios = solo con una señal clara (el pedido que el chat
 * estaba cobrando, o el monto calza con el más reciente y con ningún otro). Sin señal
 * clara no se adivina: lo elige el dueño.
 */
import type { OrderStatus } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { COLLECTIBLE_STATUSES, acceptsAmount, moneyOf, type OrderMoney } from "./order-money";

/** Minutos tras el vencimiento en que todavía se acepta el pago, si la acción no dice otra cosa. */
export const LATE_PAYMENT_DEFAULT_MIN = 120;
/** Nota con la que el sistema cancela un pedido vencido (la escribe expireExternalOrders). */
export const EXPIRED_NOTE = "Venció sin pago";
export const REOPEN_NOTE = "Reabierto: llegó el pago después del vencimiento";

const EPS = 0.005;

export interface PayCandidate {
  id: string;
  orderCode: string;
  status: OrderStatus;
  externalRef: string | null;
  external: boolean;
  createdAt: Date;
  money: OrderMoney;
  /** true = está cancelado por vencimiento: hay que reabrirlo antes de acreditar el pago. */
  reopen: boolean;
}

export type PayTarget = { tipo: "UNO"; pedido: PayCandidate } | { tipo: "NINGUNO" } | { tipo: "AMBIGUO"; candidatos: PayCandidate[] };

/** Plazo de pago tardío de una acción (lo que haya en su «crear pedido»). */
export function lateWindowMin(createOrder: unknown): number {
  const raw = createOrder && typeof createOrder === "object" ? (createOrder as { pagoTardioMin?: unknown }).pagoTardioMin : undefined;
  const n = Number(raw);
  if (raw === undefined || raw === null || !Number.isFinite(n) || n < 0) return LATE_PAYMENT_DEFAULT_MIN;
  return Math.min(Math.floor(n), 7 * 24 * 60);
}

/**
 * ¿Un pedido cancelado todavía acepta un pago tardío? Solo si es externo, lo canceló el
 * sistema por vencimiento, no tiene ningún pago y venció dentro del plazo.
 */
export function isLateExpired(o: { status: string; external: boolean; paid: number; expiredAt: Date | null; windowMin: number }, now: Date): boolean {
  if (o.status !== "CANCELADO" || !o.external || o.paid > EPS || !o.expiredAt || o.windowMin <= 0) return false;
  const ageMin = (now.getTime() - o.expiredAt.getTime()) / 60_000;
  return ageMin >= 0 && ageMin <= o.windowMin;
}

/** Elige el pedido entre los candidatos (ver la regla arriba). Puro. */
export function pickPaymentOrder(candidates: PayCandidate[], opts: { hintOrderId?: string | null; amount?: number | null } = {}): PayTarget {
  const list = [...candidates].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  if (!list.length) return { tipo: "NINGUNO" };
  if (list.length === 1) return { tipo: "UNO", pedido: list[0] };
  // (a) El pedido que el chat estaba cobrando.
  const hinted = opts.hintOrderId ? list.find((c) => c.id === opts.hintOrderId) : undefined;
  if (hinted) return { tipo: "UNO", pedido: hinted };
  // (b) El monto calza con el más reciente y con ningún otro.
  const amount = Number(opts.amount);
  if (Number.isFinite(amount) && amount > 0) {
    const fits = list.filter((c) => acceptsAmount(c.money, amount));
    if (fits.length === 1 && fits[0].id === list[0].id) return { tipo: "UNO", pedido: list[0] };
  }
  return { tipo: "AMBIGUO", candidatos: list };
}

const SELECT = { id: true, orderCode: true, status: true, externalRef: true, externalActionId: true, createdAt: true, totalAmount: true, advanceAmount: true, paidAmount: true } as const;
type Row = { id: string; orderCode: string; status: OrderStatus; externalRef: string | null; externalActionId: string | null; createdAt: Date; totalAmount: unknown; advanceAmount: unknown; paidAmount: unknown };

function toCandidate(o: Row, money: OrderMoney, reopen: boolean): PayCandidate {
  return { id: o.id, orderCode: o.orderCode, status: o.status, externalRef: o.externalRef, external: Boolean(o.externalActionId), createdAt: o.createdAt, money, reopen };
}

/** Si el pedido se canceló por vencimiento y aún está en plazo, devuelve su candidato. */
async function lateCandidate(companyId: string, o: Row, now: Date): Promise<PayCandidate | null> {
  if (o.status !== "CANCELADO" || !o.externalActionId) return null;
  const money = moneyOf(o as Parameters<typeof moneyOf>[0]);
  if (!money) return null;
  const [last, action] = await Promise.all([
    prisma.orderStatusHistory.findFirst({ where: { orderId: o.id, toStatus: "CANCELADO" }, orderBy: { createdAt: "desc" }, select: { note: true, changedBy: true, createdAt: true } }),
    prisma.httpAction.findFirst({ where: { id: o.externalActionId, companyId }, select: { createOrder: true } }),
  ]);
  const byExpiry = last?.changedBy === "sistema" && (last.note ?? "").startsWith(EXPIRED_NOTE);
  const ok = isLateExpired({ status: o.status, external: true, paid: money.paid, expiredAt: byExpiry ? last!.createdAt : null, windowMin: lateWindowMin(action?.createOrder) }, now);
  return ok ? toCandidate(o, money, true) : null;
}

/**
 * Candidatos de un cliente. `externalOnly`: solo pedidos creados por una Acción HTTP
 * (negocios sin «Envíos»). `hasExternal` dice si el cliente tiene algún pedido externo:
 * sin ninguno, quien llama conserva su regla de siempre.
 */
export async function paymentCandidatesFor(companyId: string, customerId: string, opts: { externalOnly?: boolean; now?: Date } = {}): Promise<{ candidatos: PayCandidate[]; hasExternal: boolean }> {
  const now = opts.now ?? new Date();
  const base = { companyId, customerId, totalAmount: { not: null }, ...(opts.externalOnly ? { externalActionId: { not: null } } : {}) };
  const [open, latest, externalCount] = await Promise.all([
    prisma.order.findMany({ where: { ...base, status: { in: COLLECTIBLE_STATUSES } }, orderBy: { createdAt: "desc" }, take: 6, select: SELECT }),
    prisma.order.findFirst({ where: base, orderBy: { createdAt: "desc" }, select: SELECT }),
    prisma.order.count({ where: { companyId, customerId, externalActionId: { not: null } } }),
  ]);
  const candidatos: PayCandidate[] = [];
  for (const o of open as Row[]) {
    const money = moneyOf(o as Parameters<typeof moneyOf>[0]);
    if (money && money.balance > EPS) candidatos.push(toCandidate(o, money, false));
  }
  const late = latest ? await lateCandidate(companyId, latest as Row, now) : null;
  if (late) candidatos.unshift(late);
  return { candidatos, hasExternal: externalCount > 0 };
}

export async function resolvePaymentOrder(companyId: string, customerId: string, opts: { externalOnly?: boolean; hintOrderId?: string | null; amount?: number | null; now?: Date } = {}): Promise<{ target: PayTarget; hasExternal: boolean }> {
  const { candidatos, hasExternal } = await paymentCandidatesFor(companyId, customerId, opts);
  return { target: pickPaymentOrder(candidatos, opts), hasExternal };
}

/**
 * Deja listo para cobrar un pedido que se canceló por vencimiento y recibe su pago a
 * tiempo: vuelve a «pendiente de pago» y ya no vence solo. No-op si el pedido no está
 * cancelado o si ya no califica (venció hace mucho, lo canceló una persona): en ese caso
 * devuelve false y quien llama decide.
 */
export async function reopenIfLateExpired(companyId: string, orderId: string, now = new Date()): Promise<boolean> {
  const o = await prisma.order.findFirst({ where: { id: orderId, companyId }, select: SELECT });
  if (!o || o.status !== "CANCELADO") return false;
  const cand = await lateCandidate(companyId, o as Row, now);
  if (!cand) return false;
  await prisma.order.update({ where: { id: o.id }, data: { expiresAt: null } });
  // Import diferido: orders.service importa order-money, que comparte ciclo con este módulo.
  const { updateOrderStatus } = await import("./orders.service");
  await updateOrderStatus(companyId, o.id, "PENDIENTE_PAGO", { changedBy: "sistema", note: REOPEN_NOTE });
  return true;
}

/** Texto corto de los candidatos para el dueño. */
export function candidatesText(list: PayCandidate[], sym = ""): string {
  return list
    .map((c) => `${c.orderCode}${c.externalRef ? ` (ref. ${c.externalRef})` : ""}: ${c.reopen ? "vencido hace poco" : "pendiente"}, ${sym ? `${sym} ` : ""}${c.money.now.toFixed(2)} por cobrar`)
    .join(" · ");
}
