/**
 * Pedido de FlowApp creado a partir de la respuesta de una Acción HTTP (p. ej. una
 * reserva hecha en el sistema del negocio). El monto, el adelanto y la descripción
 * salen de esa respuesta; el producto lo elige el dueño en el catálogo.
 *
 * El pedido nace con montos (`totalAmount`), así que todo lo existente funciona sin
 * cambios: mensaje de cobro (total o adelanto), validación de comprobantes, pagos
 * parciales, métricas y avisos. Sin esta opción configurada, nada de esto se ejecuta.
 */
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { socketService, SOCKET_EVENTS } from "../../lib/socket";
import { symbolFor } from "../../lib/currency";
import { textAt } from "../http-actions/http-action-response";
import { toDec } from "./order-money";

const pathSchema = z.string().trim().min(1).max(120).regex(/^[\w.[\]*-]+$/, "Ruta no válida (ej. reserva.total)");
const optPath = pathSchema.optional().nullable();

export const createOrderSchema = z
  .object({
    /** Producto del catálogo que representa lo vendido (ej. «Reserva de cancha»). */
    productId: z.string().uuid("Elige un producto del catálogo"),
    /** Ruta del monto total en la respuesta. */
    total: pathSchema,
    /** Ruta del adelanto a cobrar ahora (vacío = se cobra el total). */
    adelanto: optPath,
    /** Ruta de la moneda (opcional): si viene y no es la del negocio, no se crea el pedido. */
    moneda: optPath,
    /** Texto del pedido; admite {{r.campo}} con campos de la respuesta. */
    descripcion: z.string().trim().max(300).optional().nullable(),
    /** Ruta del código o id en el sistema externo. */
    referenciaExterna: optPath,
    /** Ruta de la fecha y hora de vencimiento (ISO): sin pago a esa hora, se cancela solo. */
    venceEn: optPath,
    /**
     * Minutos tras el vencimiento en que todavía se acepta el pago: si llega a tiempo, el
     * pedido se reabre y se avisa al sistema externo, que decide. 0 = no se acepta.
     * Sin indicar: 120.
     */
    pagoTardioMin: z.number().int().min(0).max(7 * 24 * 60).optional().nullable(),
  })
  .nullable();

export type CreateOrderConfig = NonNullable<z.infer<typeof createOrderSchema>>;

/** Normaliza lo guardado en la base (null si no hay configuración válida). */
export function asCreateOrderConfig(raw: unknown): CreateOrderConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = createOrderSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Número de un valor de la respuesta: acepta 80, "80", "80.50", "S/ 80,50". */
export function amountOf(raw: string): number | null {
  const cleaned = raw.replace(/[^\d.,-]/g, "");
  if (!cleaned) return null;
  // Coma decimal solo si no hay punto (80,50); con ambos, la coma es de miles (1,250.00).
  const normalized = cleaned.includes(".") ? cleaned.replace(/,/g, "") : cleaned.replace(",", ".");
  const n = Number(normalized);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** Reemplaza {{r.campo}} por el valor de ese campo en la respuesta. */
export function renderOrderText(template: string, json: unknown): string {
  return template
    .replace(/\{\{\s*r\.([\w.[\]*-]+)\s*\}\}/g, (_m, path: string) => textAt(json, path))
    .replace(/\s+/g, " ")
    .trim();
}

export interface ExternalOrderPlan {
  total: number;
  advance: number;
  description: string;
  externalRef: string | null;
  expiresAt: Date | null;
}

/**
 * Lee de la respuesta lo necesario para el pedido (función pura). Devuelve el motivo
 * si la respuesta no trae un monto válido o viene en otra moneda.
 */
export function planExternalOrder(cfg: CreateOrderConfig, json: unknown, companyCurrency: string, now: Date = new Date()): { ok: true; plan: ExternalOrderPlan } | { ok: false; error: string } {
  const total = amountOf(textAt(json, cfg.total));
  if (total === null || !(total > 0)) return { ok: false, error: `la respuesta no trae un monto válido en «${cfg.total}»` };
  if (cfg.moneda) {
    const cur = textAt(json, cfg.moneda).trim().toUpperCase();
    if (cur && cur !== companyCurrency.toUpperCase()) return { ok: false, error: `la respuesta viene en ${cur} y el negocio cobra en ${companyCurrency}` };
  }
  let advance = 0;
  if (cfg.adelanto) {
    const a = amountOf(textAt(json, cfg.adelanto));
    if (a !== null && a > 0) advance = Math.min(a, total);
  }
  const externalRef = cfg.referenciaExterna ? textAt(json, cfg.referenciaExterna).trim().slice(0, 120) || null : null;
  let expiresAt: Date | null = null;
  if (cfg.venceEn) {
    const d = new Date(textAt(json, cfg.venceEn));
    // Un vencimiento ya pasado o ilegible se ignora: el pedido no nace cancelado.
    if (!Number.isNaN(d.getTime()) && d.getTime() > now.getTime()) expiresAt = d;
  }
  const description = cfg.descripcion?.trim() ? renderOrderText(cfg.descripcion, json).slice(0, 300) : "";
  return { ok: true, plan: { total, advance, description, externalRef, expiresAt } };
}

function buildOrderCode(seed: number): string {
  const t = seed.toString(36).toUpperCase().slice(-6);
  const r = Math.floor((seed % 1000) + (seed % 97)).toString(36).toUpperCase().slice(-2);
  return `PED-${t}${r}`;
}

export interface ExternalOrderResult {
  orderId: string;
  orderCode: string;
  total: number;
  advance: number;
  /** Lo que toca cobrar ahora: el adelanto o, sin adelanto, el total. */
  chargeNow: number;
  externalRef: string | null;
  expiresAt: Date | null;
  /** true = ya existía un pedido con esa referencia (no se duplicó). */
  existing: boolean;
}

/**
 * Crea el pedido. Si ya existe uno NO cancelado con la misma referencia externa, lo
 * devuelve sin crear otro (un reintento de la acción no duplica el pedido).
 */
export async function createExternalOrder(input: {
  companyId: string;
  customerId: string;
  actionId: string;
  cfg: CreateOrderConfig;
  json: unknown;
}): Promise<{ ok: true; order: ExternalOrderResult } | { ok: false; error: string }> {
  const [company, product, customer] = await Promise.all([
    prisma.company.findUnique({ where: { id: input.companyId }, select: { currency: true } }),
    prisma.product.findFirst({ where: { id: input.cfg.productId, companyId: input.companyId }, select: { id: true, name: true, active: true } }),
    prisma.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId }, select: { name: true, phone: true } }),
  ]);
  if (!product) return { ok: false, error: "el producto elegido para el pedido ya no existe en el catálogo" };
  if (!customer) return { ok: false, error: "cliente no encontrado" };
  const currency = company?.currency ?? "PEN";
  const planned = planExternalOrder(input.cfg, input.json, currency);
  if (!planned.ok) return planned;
  const { total, advance, description, externalRef, expiresAt } = planned.plan;
  const chargeNow = advance > 0 ? advance : total;

  if (externalRef) {
    const prev = await prisma.order.findFirst({
      where: { companyId: input.companyId, externalRef, status: { not: "CANCELADO" } },
      orderBy: { createdAt: "desc" },
      select: { id: true, orderCode: true, totalAmount: true, advanceAmount: true, externalRef: true, expiresAt: true },
    });
    if (prev) {
      const t = Number(prev.totalAmount ?? total);
      const a = Number(prev.advanceAmount ?? 0);
      return { ok: true, order: { orderId: prev.id, orderCode: prev.orderCode, total: t, advance: a, chargeNow: a > 0 ? a : t, externalRef: prev.externalRef, expiresAt: prev.expiresAt, existing: true } };
    }
  }

  const symbol = symbolFor(currency);
  const totalText = `${symbol} ${total.toFixed(2)}`;
  const label = description || product.name;
  let order: { id: string; orderCode: string; status: string; customerName: string } | null = null;
  for (let attempt = 0; attempt < 4 && !order; attempt++) {
    try {
      order = await prisma.order.create({
        data: {
          companyId: input.companyId,
          customerId: input.customerId,
          productId: product.id,
          orderCode: buildOrderCode(Date.now() + attempt * 7919),
          quantity: 1,
          customerName: customer.name?.trim() || customer.phone || "Cliente",
          // `address` es obligatorio en el modelo: un pedido externo no lleva envío.
          address: "Sin envío",
          reference: externalRef ?? "",
          notes: description || null,
          status: "PENDIENTE_PAGO",
          paymentStatus: "PENDIENTE_PAGO",
          paymentMethod: advance > 0 ? "Adelanto y saldo" : null,
          total: totalText,
          subtotalAmount: toDec(total),
          shippingAmount: toDec(0),
          totalAmount: toDec(total),
          advanceAmount: toDec(advance),
          paidAmount: toDec(0),
          source: "EXTERNO",
          externalRef,
          externalActionId: input.actionId,
          expiresAt,
          items: { create: [{ productId: product.id, productName: label, quantity: 1, unitPrice: total.toFixed(2), lineTotal: totalText }] },
          statusHistory: { create: [{ toStatus: "PENDIENTE_PAGO", changedBy: "agente", note: externalRef ? `Creado por una acción externa (ref. ${externalRef})` : "Creado por una acción externa" }] },
        },
        select: { id: true, orderCode: true, status: true, customerName: true },
      });
    } catch (err) {
      // orderCode único: se reintenta con otra semilla.
      if ((err as { code?: string }).code !== "P2002" || attempt >= 3) throw err;
    }
  }
  if (!order) return { ok: false, error: "no se pudo generar el código del pedido" };

  socketService.emitToCompany(input.companyId, SOCKET_EVENTS.ORDER_NEW, { id: order.id, orderCode: order.orderCode, status: order.status, customerName: order.customerName, product: label });
  return { ok: true, order: { orderId: order.id, orderCode: order.orderCode, total, advance, chargeNow, externalRef, expiresAt, existing: false } };
}

/**
 * Cancela los pedidos externos que vencieron sin ningún pago. Un pedido con algún pago
 * registrado NO se cancela solo (lo decide el dueño). Devuelve cuántos canceló.
 */
export async function expireExternalOrders(limit = 20): Promise<number> {
  const due = await prisma.order.findMany({
    where: {
      expiresAt: { lte: new Date() },
      externalActionId: { not: null },
      status: { in: ["PENDIENTE_PAGO", "PEDIDO_REGISTRADO"] },
      OR: [{ paidAmount: null }, { paidAmount: { lte: 0 } }],
    },
    orderBy: { expiresAt: "asc" },
    take: limit,
    select: { id: true, companyId: true, customerId: true, createdAt: true },
  });
  if (!due.length) return 0;
  // Import diferido: orders.service importa order-money, que comparte ciclo con este módulo.
  const { updateOrderStatus } = await import("./orders.service");
  let n = 0;
  for (const o of due) {
    try {
      // Un comprobante en revisión del pedido lo mantiene vivo: el dueño aún puede aprobarlo.
      // (El comprobante en revisión se enlaza al cliente, no siempre al pedido.)
      const pending = await prisma.paymentReceipt.count({
        where: { companyId: o.companyId, status: { in: ["PENDIENTE", "EN_REVISION"] }, createdAt: { gte: o.createdAt }, OR: [{ orderId: o.id }, { customerId: o.customerId }] },
      });
      if (pending) {
        await prisma.order.update({ where: { id: o.id }, data: { expiresAt: null } });
        continue;
      }
      await updateOrderStatus(o.companyId, o.id, "CANCELADO", { changedBy: "sistema", note: "Venció sin pago" });
      n++;
    } catch (err) {
      console.error("[pedidos externos] no se pudo vencer", o.id, err instanceof Error ? err.message : err);
    }
  }
  return n;
}
