/**
 * Recuperación por WhatsApp de un carrito abandonado en la tienda web.
 * El comprador escribió su celular en el checkout y no terminó de pagar: a los X minutos
 * el negocio le escribe con un link personal (producto en el carrito, su celular puesto y
 * el mismo precio). Si no responde, un segundo mensaje opcional a las X horas.
 * El chat queda con el contexto de esa compra (state.webCart) para que el agente la
 * retome en vez de tratarlo como un lead nuevo. Apagada por defecto.
 */
import { Prisma, ScheduledMessageStatus, ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { applySpintax } from "../agent/reminder-templates";
import { getConversationRuntime, loadOrCreateConversation, saveState, type ConversationState } from "../agent/conversation.service";
import { scheduleReminder } from "../scheduler/scheduler.service";
import { storeOrderUrl, storeUrl } from "./storefront-url";
import { issuePersonalLink, realPhoneDigits } from "./store-links.service";
import { symbolFor } from "../../lib/currency";

export type WhatsappRecoveryConfig = {
  enabled: boolean;
  /** Minutos sin pagar antes del primer mensaje. */
  delayMinutes: number;
  message: string;
  second: { enabled: boolean; delayHours: number; message: string };
  /** Tope de carritos a los que se escribe por día. */
  dailyCap: number;
};

export const DEFAULT_WHATSAPP_RECOVERY: WhatsappRecoveryConfig = {
  enabled: false,
  delayMinutes: 15,
  message: "Hola {nombre}, te quedó pendiente tu {producto} 🛒 Aquí lo terminas en un clic 👇\n{link_oferta}",
  second: {
    enabled: false,
    delayHours: 20,
    message: "Sigue disponible tu {producto} a {precio}. Si prefieres, te lo cobro por aquí mismo 👍\n{link_oferta}",
  },
  dailyCap: 40,
};

/** A un mismo número se le escribe por un carrito como máximo una vez en esta ventana. */
export const RECOVERY_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
/** Tiempo en que el chat sigue «retomando» esa compra. */
export const WEB_CART_ACTIVE_MS = 7 * 24 * 60 * 60 * 1000;

const clampInt = (v: unknown, min: number, max: number, def: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const text = (v: unknown, def: string) => {
  const t = typeof v === "string" ? v.trim().slice(0, 1000) : "";
  return t || def;
};

/** Normaliza la configuración guardada (o lo que llega del panel / Copiloto). Puro. */
export function sanitizeWhatsappRecovery(raw: unknown): WhatsappRecoveryConfig {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const s = (r.second && typeof r.second === "object" ? r.second : {}) as Record<string, unknown>;
  const d = DEFAULT_WHATSAPP_RECOVERY;
  return {
    enabled: r.enabled === true,
    delayMinutes: clampInt(r.delayMinutes, 5, 24 * 60, d.delayMinutes),
    message: text(r.message, d.message),
    second: {
      enabled: s.enabled === true,
      delayHours: clampInt(s.delayHours, 1, 72, d.second.delayHours),
      message: text(s.message, d.second.message),
    },
    dailyCap: clampInt(r.dailyCap, 1, 500, d.dailyCap),
  };
}

/**
 * Texto final del mensaje: variables {nombre} {producto} {precio} y el link. Sin nombre,
 * el saludo no queda con una coma colgando; si la plantilla no trae {link_oferta}, el
 * link va al final. Puro.
 */
export function renderRecoveryMessage(template: string, vars: { nombre?: string | null; producto: string; precio: string; link: string | null }): string {
  const nombre = (vars.nombre ?? "").trim().split(/\s+/)[0] ?? "";
  let out = applySpintax(template)
    .replace(/\{producto\}/gi, vars.producto)
    .replace(/\{precio\}/gi, vars.precio)
    .replace(/\{nombre\}/gi, nombre);
  if (!nombre) out = out.replace(/[ \t]+,/g, ",");
  const hasVar = /\{link_oferta\}/i.test(out);
  if (vars.link) out = hasVar ? out.replace(/\{link_oferta\}/gi, vars.link) : `${out.trimEnd()}\n${vars.link}`;
  else out = out.split("\n").filter((l) => !/^\s*\{link_oferta\}\s*$/i.test(l)).join("\n").replace(/\{link_oferta\}/gi, "");
  return out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim();
}

export type WebCartState = {
  storeOrderId: string;
  productIds: string[];
  productName: string;
  price: number;
  priceText: string;
  linkUrl: string | null;
  at: string;
};

/** ¿El chat sigue retomando una compra de la web? Puro. */
export function webCartOf(state: { webCart?: unknown } | null | undefined, now: Date = new Date()): WebCartState | null {
  const w = state?.webCart as WebCartState | null | undefined;
  if (!w?.storeOrderId || !w.at) return null;
  return now.getTime() - new Date(w.at).getTime() < WEB_CART_ACTIVE_MS ? w : null;
}

type OrderMd = { draft?: boolean; recovery?: { scheduledAt?: string; sentAt?: string; sent?: number }; pricing?: { total?: number }; listPrice?: number };

/** Programa los avisos de recuperación de un pedido pendiente de la tienda (idempotente por pedido). */
export async function scheduleWebCartRecovery(orderId: string): Promise<boolean> {
  const order = await prisma.storeOrder.findUnique({
    where: { id: orderId },
    select: { id: true, companyId: true, customerId: true, phone: true, status: true, metadata: true, receiptMediaUrl: true, customer: { select: { optOutAt: true } } },
  });
  if (!order || order.status !== "PENDIENTE" || order.receiptMediaUrl) return false;
  const md = (order.metadata ?? {}) as OrderMd;
  if (md.recovery?.scheduledAt) return false;
  const digits = realPhoneDigits(order.phone);
  if (!digits || order.customer.optOutAt) return false;
  const [cfgRow, company] = await Promise.all([
    prisma.storefrontConfig.findUnique({ where: { companyId: order.companyId }, select: { whatsappRecovery: true, enabled: true } }),
    prisma.company.findUnique({ where: { id: order.companyId }, select: { timezone: true } }),
  ]);
  const cfg = sanitizeWhatsappRecovery(cfgRow?.whatsappRecovery);
  if (!cfgRow?.enabled || !cfg.enabled) return false;

  const now = Date.now();
  const [recent, today] = await Promise.all([
    // Un número no recibe dos recuperaciones seguidas (también frena a quien escribe celulares ajenos).
    prisma.scheduledMessage.count({
      where: {
        companyId: order.companyId,
        customerId: order.customerId,
        type: ScheduledMessageType.WEB_CART,
        status: { in: [ScheduledMessageStatus.PENDING, ScheduledMessageStatus.SENT] },
        createdAt: { gte: new Date(now - RECOVERY_COOLDOWN_MS) },
      },
    }),
    prisma.scheduledMessage.count({
      where: { companyId: order.companyId, type: ScheduledMessageType.WEB_CART, createdAt: { gte: new Date(now - 24 * 3600_000) }, metadata: { path: ["stepIndex"], equals: 0 } },
    }),
  ]);
  if (recent > 0 || today >= cfg.dailyCap) return false;

  // Con varias líneas de WhatsApp, la tienda escribe por su línea (la misma de la confirmación del pedido).
  const { storeLineId } = await import("./storefront.service");
  const convo = await loadOrCreateConversation(order.companyId, `+${digits}`, null, await storeLineId(order.companyId));
  const agentCfg = await prisma.agentConfig.findUnique({ where: { companyId: order.companyId }, select: { followupConfig: true } });
  const quietHours = (agentCfg?.followupConfig as { quietHours?: unknown } | null)?.quietHours;
  const stepCount = cfg.second.enabled ? 2 : 1;
  const base = { companyId: order.companyId, customerId: order.customerId, conversationId: convo.conversationId, type: ScheduledMessageType.WEB_CART, timezone: company?.timezone ?? null, quietHours };
  await scheduleReminder({ ...base, sendAt: new Date(now + cfg.delayMinutes * 60_000), body: cfg.message, metadata: { kind: "web-cart", storeOrderId: order.id, stepIndex: 0, stepCount } });
  if (cfg.second.enabled) {
    await scheduleReminder({ ...base, sendAt: new Date(now + cfg.second.delayHours * 3600_000), body: cfg.second.message, metadata: { kind: "web-cart", storeOrderId: order.id, stepIndex: 1, stepCount } });
  }
  await prisma.storeOrder.update({ where: { id: order.id }, data: { metadata: { ...(md as object), recovery: { scheduledAt: new Date().toISOString() } } as Prisma.InputJsonValue } });
  return true;
}

/**
 * Justo antes de enviar un aviso WEB_CART: confirma que el pedido sigue pendiente, arma el
 * texto con el link personal y deja el contexto de la compra en el chat. Devuelve el texto
 * a enviar o el motivo por el que el aviso se cancela.
 */
export async function prepareWebCartMessage(msg: {
  companyId: string;
  customerId: string;
  conversationId: string | null;
  body: string;
  metadata: unknown;
}): Promise<{ body: string } | { cancel: string }> {
  const meta = (msg.metadata ?? {}) as { storeOrderId?: string; stepIndex?: number };
  if (!meta.storeOrderId) return { cancel: "sin pedido asociado" };
  const order = await prisma.storeOrder.findFirst({
    where: { id: meta.storeOrderId, companyId: msg.companyId },
    select: { id: true, status: true, productId: true, productIds: true, productName: true, amount: true, currency: true, metadata: true, receiptMediaUrl: true, items: true, paymentMethod: true, accessToken: true, customer: { select: { name: true, origenDeLead: true } } },
  });
  if (!order) return { cancel: "el pedido ya no existe" };
  if (order.status !== "PENDIENTE" || order.receiptMediaUrl) return { cancel: "el pedido ya no está pendiente" };
  const cfgRow = await prisma.storefrontConfig.findUnique({ where: { companyId: msg.companyId }, select: { whatsappRecovery: true, enabled: true } });
  if (!cfgRow?.enabled || !sanitizeWhatsappRecovery(cfgRow.whatsappRecovery).enabled) return { cancel: "recuperación por WhatsApp apagada" };

  const md = (order.metadata ?? {}) as OrderMd;
  const productIds = order.productIds.length ? order.productIds : [order.productId];
  const total = Number(md.pricing?.total ?? order.amount);
  const priceText = `${symbolFor(order.currency)} ${total.toFixed(2)}`;
  const company = await prisma.company.findUnique({ where: { id: msg.companyId }, select: { slug: true } });

  // Link personal con el MISMO precio que tenía (un solo producto); con varios, el carrito armado.
  let linkUrl: string | null = null;
  // Ya llenó el checkout y eligió Yape/Plin: el link va directo a confirmar su pago,
  // sin llenar el formulario otra vez.
  if (company?.slug && order.paymentMethod === "MANUAL" && !(md as { draft?: unknown }).draft) {
    linkUrl = storeOrderUrl(company.slug, order.id, order.accessToken);
  } else if (productIds.length === 1) {
    const issued = await issuePersonalLink(msg.companyId, {
      customerId: msg.customerId,
      productId: productIds[0],
      discountType: "PRICE",
      discountValue: total,
      origin: "carrito_abandonado",
      metadata: { storeOrderId: order.id },
    }).catch(() => null);
    linkUrl = issued?.url ?? null;
  } else if (company?.slug) {
    linkUrl = `${storeUrl(company.slug)}/carrito?items=${productIds.join(",")}`;
  }

  // Contexto para el agente: retoma ESTA compra (no es un lead nuevo).
  if (msg.conversationId) {
    const runtime = await getConversationRuntime(msg.conversationId);
    if (runtime) {
      const state = (runtime.state ?? {}) as ConversationState;
      const webCart: WebCartState = { storeOrderId: order.id, productIds, productName: order.productName, price: total, priceText, linkUrl, at: new Date().toISOString() };
      state.webCart = webCart;
      const purchased = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
      if (productIds.length === 1 && !purchased.includes(productIds[0])) {
        state.selectedProductId = productIds[0];
        // Mismo precio en el chat que en la web (mecanismo de precio personal).
        state.activeOffer = { productId: productIds[0], priceText: total.toFixed(2), at: new Date().toISOString(), source: "web" };
        if (!state.status || ["NUEVO", "PAGADO", "ENTREGADO"].includes(state.status)) state.status = "INTERESADO";
      }
      await saveState(msg.conversationId, state);
    }
  }
  if (!order.customer.origenDeLead) {
    await prisma.customer.update({ where: { id: msg.customerId }, data: { origenDeLead: "Carrito abandonado web" } }).catch(() => undefined);
  }
  const sent = (md.recovery?.sent ?? 0) + 1;
  await prisma.storeOrder
    .update({ where: { id: order.id }, data: { metadata: { ...(md as object), recovery: { ...(md.recovery ?? {}), sentAt: md.recovery?.sentAt ?? new Date().toISOString(), sent } } as Prisma.InputJsonValue } })
    .catch(() => undefined);

  return { body: renderRecoveryMessage(msg.body, { nombre: order.customer.name, producto: order.productName, precio: priceText, link: linkUrl }) };
}

/** Cancela los avisos de recuperación pendientes de un cliente (respondió, pagó o pasó a un asesor). */
export async function cancelWebCartReminders(companyId: string, customerId: string, reason: string): Promise<void> {
  await prisma.scheduledMessage
    .updateMany({
      where: { companyId, customerId, type: ScheduledMessageType.WEB_CART, status: ScheduledMessageStatus.PENDING },
      data: { status: ScheduledMessageStatus.CANCELLED, failureReason: reason },
    })
    .catch(() => undefined);
}

/**
 * El cliente pagó la compra que venía de la web. Cierre único, sin duplicar venta ni entrega:
 *  - por el CHAT: el pedido web pendiente queda «Pagado por chat» (la venta es la del chat);
 *  - por la WEB: el pedido pagado ya es la venta; si quedó otro borrador suelto, se borra.
 */
export async function closeWebCart(
  companyId: string,
  customerId: string,
  state: { webCart?: unknown },
  paidBy: "chat" | "web",
  paidOrderId?: string | null,
): Promise<void> {
  const w = state.webCart as WebCartState | null | undefined;
  state.webCart = null;
  await cancelWebCartReminders(companyId, customerId, "el cliente ya pagó");
  if (!w?.storeOrderId || w.storeOrderId === paidOrderId) return;
  const pending = await prisma.storeOrder.findFirst({ where: { id: w.storeOrderId, companyId, status: "PENDIENTE" }, select: { id: true, metadata: true } });
  if (!pending) return;
  if (paidBy === "chat") {
    await prisma.storeOrder
      .update({ where: { id: pending.id }, data: { status: "PAGADO_CHAT", metadata: { ...((pending.metadata as object) ?? {}), closedBy: "chat", closedAt: new Date().toISOString() } as Prisma.InputJsonValue } })
      .catch(() => undefined);
  } else {
    await prisma.storeOrder.delete({ where: { id: pending.id } }).catch(() => undefined);
  }
}

/** Métricas de la recuperación en un rango. */
export async function webCartRecoveryMetrics(companyId: string, from: Date, to: Date) {
  const [orders, sent] = await Promise.all([
    prisma.storeOrder.findMany({
      where: { companyId, createdAt: { gte: from, lt: to }, phone: { not: null } },
      select: { status: true, amount: true, metadata: true },
    }),
    prisma.scheduledMessage.count({ where: { companyId, type: ScheduledMessageType.WEB_CART, status: ScheduledMessageStatus.SENT, sentAt: { gte: from, lt: to } } }),
  ]);
  let carts = 0, web = 0, chat = 0, revenue = 0;
  for (const o of orders) {
    const md = (o.metadata ?? {}) as OrderMd;
    if (!md.recovery?.scheduledAt) continue;
    carts++;
    if (!md.recovery.sentAt) continue;
    const amount = Number(md.pricing?.total ?? o.amount);
    if (o.status === "PAGADO_CHAT") { chat++; revenue += amount; }
    else if (o.status === "PAGADO" || o.status === "ENTREGADO") { web++; revenue += amount; }
  }
  return { carritosConCelular: carts, mensajesEnviados: sent, recuperadosWeb: web, recuperadosChat: chat, solesRecuperados: Math.round(revenue * 100) / 100 };
}
