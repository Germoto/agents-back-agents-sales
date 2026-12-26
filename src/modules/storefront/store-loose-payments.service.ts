/**
 * Pagos sueltos y pedidos web. Un aviso de Yape/Plin que llega sin chat (ValidPay) puede
 * ser de alguien que llenó el checkout de la tienda y pagó por fuera, sin confirmar.
 *
 * Se cruza en dos pasos: primero código de seguridad + monto (Yape, exacto) y después
 * monto en ±60 minutos + nombre parecido, contra el titular que puso el comprador y
 * contra el nombre del pedido. Con un solo candidato claro y el interruptor encendido se
 * aprueba y entrega solo; en cualquier otro caso queda como «posible pedido web» en
 * Comprobantes para aprobarlo con un clic.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { parseMoney } from "../../lib/money";
import { extractCod, nameSimilarity } from "../public-payments/public-payments.service";
import { salesSettingsOf } from "./storefront-sales";

/** Cuánto antes o después del pago pudo crearse el pedido. */
export const LOOSE_MATCH_WINDOW_MS = 60 * 60 * 1000;
const MAX_CANDIDATES = 5;

export type LooseReason = "codigo" | "nombre" | "monto";

export type StoreCandidate = {
  storeOrderId: string;
  nombre: string;
  producto: string;
  monto: number;
  motivo: LooseReason;
  creado: string;
  borrador: boolean;
};

type OrderForMatch = {
  id: string;
  name: string;
  payerName: string | null;
  productName: string;
  amount: Prisma.Decimal | number | string;
  createdAt: Date;
  metadata: Prisma.JsonValue | null;
};

type ReceiptForMatch = { payerName: string | null; operationCode: string | null; reference: string | null };

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");

/** Códigos que trae el aviso del pago: el de «(cód: 934)», el de operación y la referencia. Puro. */
export function receiptCodes(r: ReceiptForMatch): string[] {
  return [extractCod(r.payerName), digits(r.operationCode), digits(r.reference)].filter((c): c is string => !!c && c.length >= 3);
}

/** Nombre del pagador sin el «(cód: 934)» que le agrega ValidPay. Puro. */
export function cleanPayerName(name: string | null | undefined): string {
  return String(name ?? "").replace(/\(?\s*c[oó]d\.?\s*:?\s*\d{2,6}\s*\)?/i, "").trim();
}

/**
 * Por qué un pedido calza con un pago: «codigo» (el de seguridad que puso el comprador),
 * «nombre» (el titular que puso, o el nombre del pedido) o solo «monto». Un borrador
 * (solo dejó su celular) nunca pasa de «monto». Puro.
 */
export function looseReasonFor(receipt: ReceiptForMatch, order: OrderForMatch): LooseReason {
  const md = (order.metadata ?? {}) as { draft?: unknown; receipt?: { securityCode?: unknown; operationNumber?: unknown } };
  const orderCodes = [digits(md.receipt?.securityCode), digits(md.receipt?.operationNumber)].filter((c) => c.length >= 3);
  const codes = receiptCodes(receipt);
  if (orderCodes.some((c) => codes.includes(c))) return "codigo";
  if (md.draft) return "monto";
  const payer = cleanPayerName(receipt.payerName);
  if (!payer) return "monto";
  for (const target of [order.payerName, order.name]) {
    if (target && target.trim().length >= 3 && nameSimilarity(payer, target) !== "no") return "nombre";
  }
  return "monto";
}

/**
 * Candidatos ordenados (código, nombre, monto) y, si lo hay, el único claro: exactamente
 * un pedido que calza por código o por nombre. Puro.
 */
export function rankLooseCandidates(receipt: ReceiptForMatch, orders: OrderForMatch[]): { candidates: StoreCandidate[]; clear: StoreCandidate | null } {
  const weight: Record<LooseReason, number> = { codigo: 0, nombre: 1, monto: 2 };
  const all = orders
    .map((o) => ({
      storeOrderId: o.id,
      nombre: (o.name || "").trim() || "Sin nombre",
      producto: o.productName,
      monto: Number(o.amount),
      motivo: looseReasonFor(receipt, o),
      creado: o.createdAt.toISOString(),
      borrador: Boolean(((o.metadata ?? {}) as { draft?: unknown }).draft),
    }))
    .sort((a, b) => weight[a.motivo] - weight[b.motivo] || b.creado.localeCompare(a.creado));
  const byCode = all.filter((c) => c.motivo === "codigo");
  const strong = all.filter((c) => c.motivo !== "monto");
  // Un código exacto manda aunque otro pedido calce por nombre.
  const clear = byCode.length === 1 ? byCode[0] : byCode.length === 0 && strong.length === 1 ? strong[0] : null;
  return { candidates: all.slice(0, MAX_CANDIDATES), clear };
}

const ORDER_SELECT = { id: true, name: true, payerName: true, productName: true, amount: true, createdAt: true, metadata: true } as const;

/** Pedidos web Yape/Plin sin pago ligado, del mismo monto y dentro de la ventana del pago. */
async function pendingOrdersFor(companyId: string, amount: number, at: Date): Promise<OrderForMatch[]> {
  return prisma.storeOrder.findMany({
    where: {
      companyId,
      paymentMethod: "MANUAL",
      status: { in: ["PENDIENTE", "EN_REVISION"] },
      receiptId: null,
      amount: new Prisma.Decimal(amount.toFixed(2)),
      createdAt: { gte: new Date(at.getTime() - LOOSE_MATCH_WINDOW_MS), lte: new Date(at.getTime() + LOOSE_MATCH_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: ORDER_SELECT,
  });
}

/**
 * Llegó un pago suelto: busca su pedido web. Con el interruptor de la tienda encendido y
 * un único candidato claro, lo aprueba y entrega; si no, deja los candidatos en el
 * comprobante (`metadata.storeCandidates`) para aprobar con un clic. Nunca lanza.
 */
export async function matchLooseReceipt(companyId: string, receiptId: string): Promise<"auto" | "candidatos" | "nada"> {
  try {
    const receipt = await prisma.paymentReceipt.findFirst({
      where: { id: receiptId, companyId, status: "PENDIENTE", customerId: null },
      select: { id: true, amountPaid: true, payerName: true, operationCode: true, reference: true, occurredAt: true, createdAt: true, metadata: true },
    });
    if (!receipt) return "nada";
    const amount = parseMoney(receipt.amountPaid);
    if (!(amount > 0)) return "nada";
    const orders = await pendingOrdersFor(companyId, amount, receipt.occurredAt ?? receipt.createdAt);
    if (!orders.length) return "nada";
    const { candidates, clear } = rankLooseCandidates(receipt, orders);

    if (clear) {
      const cfg = await prisma.storefrontConfig.findUnique({ where: { companyId }, select: { enabled: true, salesSettings: true } });
      if (cfg?.enabled && salesSettingsOf(cfg.salesSettings).autoMatchLoosePayments) {
        const ok = await approveReceiptForStoreOrder(companyId, receiptId, clear.storeOrderId, { mode: "AUTO", reason: clear.motivo }).then(() => true).catch(() => false);
        if (ok) return "auto";
      }
    }
    const md = receipt.metadata && typeof receipt.metadata === "object" && !Array.isArray(receipt.metadata) ? (receipt.metadata as Record<string, unknown>) : {};
    await prisma.paymentReceipt.update({
      where: { id: receipt.id },
      data: { metadata: { ...md, storeCandidates: candidates } as unknown as Prisma.InputJsonValue },
    });
    return "candidatos";
  } catch (err) {
    console.warn("[storefront] cruce de pago suelto falló:", err instanceof Error ? err.message : err);
    return "nada";
  }
}

/**
 * Aprueba un comprobante para un pedido web concreto y lo entrega por la tienda (la
 * compra sale a Meta con los datos de su visita). Es el «Aprobar con este pedido» de
 * Comprobantes y también el camino del cruce automático.
 */
export async function approveReceiptForStoreOrder(
  companyId: string,
  receiptId: string,
  storeOrderId: string,
  opts: { mode: "AUTO" | "MANUAL"; reason?: LooseReason; via?: "MANUAL" | "MCP" } = { mode: "MANUAL" },
): Promise<{ ok: true; storeOrderId: string }> {
  const [receipt, order] = await Promise.all([
    prisma.paymentReceipt.findFirst({ where: { id: receiptId, companyId }, select: { id: true, status: true, amountPaid: true, payerName: true } }),
    prisma.storeOrder.findFirst({ where: { id: storeOrderId, companyId } }),
  ]);
  if (!receipt) throw new AppError("Comprobante no encontrado", 404);
  if (!order) throw new AppError("Pedido de la tienda no encontrado", 404);
  if (receipt.status !== "PENDIENTE" && receipt.status !== "EN_REVISION") throw new AppError("Este comprobante ya fue resuelto", 409);
  if (order.paymentMethod !== "MANUAL") throw new AppError("Ese pedido no se paga con Yape/Plin", 409);
  if (order.status !== "PENDIENTE" && order.status !== "EN_REVISION") throw new AppError("Ese pedido ya no está pendiente", 409);
  if (order.receiptId) throw new AppError("Ese pedido ya tiene un pago ligado", 409);
  if (Math.abs(Number(order.amount) - parseMoney(receipt.amountPaid)) > 0.01) {
    throw new AppError("El monto del pago no coincide con el del pedido", 409);
  }
  // Un borrador (solo dejó su celular) se completa con el nombre de quien pagó.
  const md = (order.metadata ?? {}) as Record<string, unknown>;
  if (md.draft || !order.name.trim()) {
    const { draft: _draft, ...rest } = md;
    void _draft;
    const name = order.name.trim() || cleanPayerName(receipt.payerName) || "Cliente";
    Object.assign(order, await prisma.storeOrder.update({ where: { id: order.id }, data: { name, metadata: rest as Prisma.InputJsonValue } }));
  }
  const { settleStoreOrderWithReceipt } = await import("./storefront.service");
  const auto = opts.mode === "AUTO";
  const ok = await settleStoreOrderWithReceipt(order, receiptId, {
    mode: opts.mode,
    score: auto ? (opts.reason === "codigo" ? 100 : 80) : 100,
    strategy: auto ? `storefront_loose_${opts.reason ?? "nombre"}` : "storefront_manual_pick",
    matchedInput: cleanPayerName(receipt.payerName) || order.name,
    note: auto ? "Pago suelto unido a su pedido de la tienda web automáticamente" : "Pago aprobado para un pedido de la tienda web",
    approvedVia: auto ? "AUTO" : opts.via ?? "MANUAL",
  });
  if (!ok) throw new AppError("No se pudo aprobar: otro proceso ya tomó este comprobante", 409);
  return { ok: true, storeOrderId: order.id };
}

/** Candidatos guardados en un comprobante (los que siguen pendientes). */
export async function storeCandidatesOf(companyId: string, metadata: unknown): Promise<StoreCandidate[]> {
  const list = ((metadata ?? {}) as { storeCandidates?: unknown }).storeCandidates;
  if (!Array.isArray(list) || !list.length) return [];
  const saved = list.filter((c): c is StoreCandidate => !!c && typeof c === "object" && typeof (c as StoreCandidate).storeOrderId === "string");
  const alive = await prisma.storeOrder.findMany({
    where: { companyId, id: { in: saved.map((c) => c.storeOrderId) }, status: { in: ["PENDIENTE", "EN_REVISION"] }, receiptId: null },
    select: { id: true },
  });
  const ids = new Set(alive.map((o) => o.id));
  return saved.filter((c) => ids.has(c.storeOrderId));
}
