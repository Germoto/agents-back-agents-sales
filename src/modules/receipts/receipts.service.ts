import { receiptProductHint } from "../agent/payment-product";
import { emitBusinessEvent } from "../outgoing-webhooks/outgoing-webhooks.service";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { validatePaymentInValidPay } from "../../lib/validpay-client";
import { persistInboundMedia } from "../../lib/inbound-media";
import { env } from "../../config/env";
import { socketService, SOCKET_EVENTS } from "../../lib/socket";
import { ConversationState, saveState } from "../agent/conversation.service";
import { markFollowupReset } from "../scheduler/smart-followup";
import { clearMpLinkState } from "../agent/payment-methods";
import { resumeFlowOnPaymentOutcome } from "../flows/flow-engine";
import { recordSaleForMeta } from "../meta-capi/meta-sales.service";
import { singleOpenOrderFor, applyOrderPayment } from "../orders/order-money";
import { candidatesText, paymentCandidatesFor, pickPaymentOrder, reopenIfLateExpired, type PayCandidate } from "../orders/payment-target";
import { afterOrderPaymentOutsideChat, resumeChatAfterOwnerReview } from "../orders/order-notify.service";
import { waChannelWhere } from "../../lib/wa-channel";
import { stampReceiptChat } from "../agent/chat-receipt";

export interface ReceiptFilters {
  status?: string | null;
  from?: string | null;
  to?: string | null;
  customerId?: string | null;
}

export async function listReceipts(companyId: string, filters?: ReceiptFilters) {
  const where: Prisma.PaymentReceiptWhereInput = { companyId };
  if (filters?.status && filters.status !== "ALL") {
    where.status = filters.status as Prisma.PaymentReceiptWhereInput["status"];
  }
  if (filters?.customerId) {
    where.customerId = filters.customerId;
  }
  if (filters?.from || filters?.to) {
    where.createdAt = {};
    if (filters.from) (where.createdAt as Prisma.DateTimeFilter).gte = new Date(filters.from);
    if (filters.to) {
      // 'to' inclusivo: hasta el final del día indicado.
      const end = new Date(filters.to);
      end.setHours(23, 59, 59, 999);
      (where.createdAt as Prisma.DateTimeFilter).lte = end;
    }
  }
  const receipts = await prisma.paymentReceipt.findMany({
    where,
    include: {
      customer: true,
      product: {
        select: {
          id: true,
          slug: true,
          name: true,
        },
      },
      digitalSale: true,
    },
    orderBy: { createdAt: "desc" },
  });
  const hints = await productHintsFor(companyId, receipts).catch(() => new Map<string, ReceiptProductHint>());
  // Chat (línea de WhatsApp) de cada pago, para mostrar por dónde se compró.
  const chatIds = [...new Set(receipts.map((r) => r.conversationId).filter((x): x is string => !!x))];
  const chats = chatIds.length
    ? new Map((await prisma.conversation.findMany({ where: { companyId, id: { in: chatIds } }, select: { id: true, channel: true, lineId: true } }).catch(() => [])).map((c) => [c.id, { channel: c.channel, lineId: c.lineId }]))
    : new Map<string, { channel: string; lineId: string | null }>();
  return receipts.map((r) => ({ ...r, productHint: hints.get(r.id) ?? null, chatLine: (r.conversationId ? chats.get(r.conversationId) : null) ?? null }));
}

export type ReceiptProductHint = { productId: string; name: string; price: string };

/**
 * Comprobantes del chat por aprobar cuyo monto es el de la oferta posventa de ese chat
 * y no el del producto guardado: el panel y el Copiloto lo muestran antes de aprobar.
 */
async function productHintsFor(
  companyId: string,
  receipts: Array<{ id: string; status: string; source: string | null; customerId: string | null; conversationId?: string | null; productId: string | null; amountPaid: unknown; amountExpected: unknown }>,
): Promise<Map<string, ReceiptProductHint>> {
  const out = new Map<string, ReceiptProductHint>();
  const pending = receipts.filter((r) => (r.status === "PENDIENTE" || r.status === "EN_REVISION") && r.source === "chat" && r.customerId);
  if (!pending.length) return out;
  const customerIds = [...new Set(pending.map((r) => r.customerId as string))];
  const [chats, products] = await Promise.all([
    prisma.conversation.findMany({ where: { companyId, customerId: { in: customerIds } }, orderBy: { updatedAt: "desc" }, select: { id: true, customerId: true, state: true } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true, price: true, offerPrice: true } }),
  ]);
  const num = (v: unknown): number | null => {
    const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const byId = new Map(products.map((p) => [p.id, p]));
  const pricesOf = (id: string): number[] => {
    const p = byId.get(id);
    return p ? [num(p.price), num(p.offerPrice)].filter((n): n is number => n !== null) : [];
  };
  // El chat más reciente de cada cliente (la lista ya viene ordenada).
  const stateOf = new Map<string, { offeredCrossSellProductId?: string | null; purchasedProductIds?: string[] }>();
  for (const c of chats) if (!stateOf.has(c.customerId)) stateOf.set(c.customerId, (c.state ?? {}) as { offeredCrossSellProductId?: string | null; purchasedProductIds?: string[] });
  // Con varias líneas manda el chat del propio comprobante, no el más reciente del cliente.
  const stateOfChat = new Map(chats.map((c) => [c.id, (c.state ?? {}) as { offeredCrossSellProductId?: string | null; purchasedProductIds?: string[] }]));
  for (const r of pending) {
    const st = (r.conversationId ? stateOfChat.get(r.conversationId) : undefined) ?? stateOf.get(r.customerId as string);
    const id = receiptProductHint({
      amount: num(r.amountPaid) ?? num(r.amountExpected),
      currentProductId: r.productId,
      offeredProductId: st?.offeredCrossSellProductId ?? null,
      purchasedProductIds: st?.purchasedProductIds ?? [],
      pricesOf,
    });
    const p = id ? byId.get(id) : null;
    if (p) out.set(r.id, { productId: p.id, name: p.name, price: p.price });
  }
  return out;
}

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)(\?|$)/i;

function isImageMedia(url: string | null, mediaType: string | null): boolean {
  if (!url) return false;
  if ((mediaType ?? "").toLowerCase() === "image") return true;
  return IMAGE_EXT.test(url);
}

export type ReceiptProof = {
  mediaUrl: string | null;
  mediaType: string | null;
  source: "receipt" | "chat" | null;
};

/**
 * Imagen de la constancia de pago para mostrar en la lupa del panel. Si el
 * comprobante trae imagen propia la usa; si no (p. ej. pagos "ValidPay · auto"
 * confirmados por API), busca la captura que el cliente envió por WhatsApp más
 * cercana al momento del comprobante.
 */
/** ¿La URL ya está en nuestro almacenamiento estático (carga en el navegador)? */
function isLocalUrl(url: string): boolean {
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  return url.startsWith(`${base}/uploads/`) || url.startsWith("/uploads/");
}

/**
 * Si la URL es externa (SMS Tools, que expira y no carga en <img>), la descarga a
 * /uploads y persiste la URL local en el mensaje para que el chat también la vea.
 * Best-effort: si falla devuelve la URL original.
 */
async function ensureLocalProof(
  companyId: string,
  messageId: string,
  url: string,
): Promise<string> {
  if (isLocalUrl(url)) return url;
  const local = await persistInboundMedia(companyId, url, "image");
  if (!local) return url;
  await prisma.conversationMessage.update({ where: { id: messageId }, data: { mediaUrl: local } }).catch(() => undefined);
  return local;
}

export async function getReceiptProof(companyId: string, receiptId: string): Promise<ReceiptProof> {
  const receipt = await findReceipt(companyId, receiptId);
  if (receipt.mediaUrl) {
    return { mediaUrl: receipt.mediaUrl, mediaType: "image", source: "receipt" };
  }
  if (!receipt.customerId) return { mediaUrl: null, mediaType: null, source: null };

  // Solo mensajes-imagen SIN texto: la captura del pago llega sin caption. Los
  // mensajes con texto que traen una "imagen" son la foto de perfil fantasma.
  const pick = (rows: { id: string; message: string | null; mediaUrl: string | null; mediaType: string | null }[]) =>
    rows.find((m) => (!m.message || !m.message.trim()) && isImageMedia(m.mediaUrl, m.mediaType)) ?? null;

  // 1) Ventana alrededor del momento del comprobante (la captura suele llegar justo antes).
  const windowStart = new Date(receipt.createdAt.getTime() - 6 * 60 * 60 * 1000);
  const windowEnd = new Date(receipt.createdAt.getTime() + 30 * 60 * 1000);
  const near = await prisma.conversationMessage.findMany({
    where: {
      companyId,
      customerId: receipt.customerId,
      role: "USER",
      mediaUrl: { not: null },
      createdAt: { gte: windowStart, lte: windowEnd },
    },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, message: true, mediaUrl: true, mediaType: true },
  });

  // 2) Fallback: la última imagen que envió el cliente (sin ventana de tiempo).
  const hit =
    pick(near) ??
    pick(
      await prisma.conversationMessage.findMany({
        where: { companyId, customerId: receipt.customerId, role: "USER", mediaUrl: { not: null } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, message: true, mediaUrl: true, mediaType: true },
      }),
    );

  if (!hit?.mediaUrl) return { mediaUrl: null, mediaType: null, source: null };
  const mediaUrl = await ensureLocalProof(companyId, hit.id, hit.mediaUrl);
  return { mediaUrl, mediaType: hit.mediaType ?? "image", source: "chat" };
}

/**
 * Vincula el comprobante a su CLIENTE cuando quedó huérfano: los receipts de
 * webhook nacen sin customerId y solo la validación AUTOMÁTICA lo resolvía —
 * las aprobaciones manuales del panel lo dejaban null y la venta no podía
 * atribuirse al anuncio de origen en el dashboard. Prioridad: conversación
 * desde la que se aprueba (dato exacto) → teléfono del pagador. Solo aplica
 * hacia adelante (nunca reescribe un customerId ya asignado).
 */
async function resolveReceiptCustomerId(
  companyId: string,
  receipt: { customerId: string | null; payerPhone: string | null },
  opts: { conversationId?: string | null; payerPhone?: string | null } = {},
): Promise<string | null> {
  if (receipt.customerId) return null; // ya vinculado: no tocar
  if (opts.conversationId) {
    const convo = await prisma.conversation.findFirst({
      where: { id: opts.conversationId, companyId },
      select: { customerId: true },
    });
    if (convo?.customerId) return convo.customerId;
  }
  const digits = (opts.payerPhone ?? receipt.payerPhone ?? "").replace(/\D/g, "");
  if (digits.length < 8) return null;
  const customer = await prisma.customer.findFirst({
    where: { companyId, phone: { contains: digits } },
    select: { id: true },
  });
  return customer?.id ?? null;
}

async function findReceipt(companyId: string, receiptId: string) {
  const receipt = await prisma.paymentReceipt.findFirst({
    where: { id: receiptId, companyId },
  });

  if (!receipt) {
    throw new AppError("Comprobante no encontrado", 404);
  }

  return receipt;
}

/**
 * Helper reutilizable: aprueba un comprobante y, si tiene DigitalSale asociada,
 * actualiza su estado a COMPROBANTE_RECIBIDO — todo en una misma transacción.
 * Puede recibir un PrismaClient o una transacción Prisma existente.
 */
export type ApprovedVia = "MANUAL" | "MCP";

export async function applyReceiptApproval(
  tx: Prisma.TransactionClient,
  receiptId: string,
  digitalSaleId: string | null,
  /** Quién aprueba: el panel (MANUAL) o el Copiloto/MCP (MCP). */
  via: ApprovedVia = "MANUAL",
) {
  // Registro de cómo y cuándo se aprobó. La hora y el modo anteriores solo se completan
  // si estaban vacíos: lo que ya leen el dashboard y los reportes no cambia.
  const before = await tx.paymentReceipt.findUnique({ where: { id: receiptId }, select: { validatedAt: true, validationMode: true } });
  const updated = await tx.paymentReceipt.update({
    where: { id: receiptId },
    data: {
      status: "APROBADO",
      rejectionReason: null,
      approvedVia: via,
      ...(before?.validatedAt ? {} : { validatedAt: new Date() }),
      ...(before?.validationMode ? {} : { validationMode: "MANUAL" }),
    },
  });

  if (digitalSaleId) {
    await tx.digitalSale.update({
      where: { id: digitalSaleId },
      data: { status: "COMPROBANTE_RECIBIDO" },
    });
  }

  return updated;
}

export async function approveReceipt(
  companyId: string,
  receiptId: string,
  productId?: string | null,
  payerPhone?: string | null,
  /** Pedido elegido por el dueño cuando el cliente tiene más de uno posible. */
  orderId?: string | null,
  /** Quién aprueba (por defecto el panel). */
  via: ApprovedVia = "MANUAL",
) {
  const receipt = await findReceipt(companyId, receiptId);

  // Asociar a un producto al aprobar (opcional, solo productos de la empresa)
  if (productId) {
    const product = await prisma.product.findFirst({
      where: { id: productId, companyId },
      select: { id: true },
    });
    if (!product) throw new AppError("Producto no encontrado", 404);
  }

  // Teléfono que hizo el pago: puede no estar en Conversaciones (venta iniciada
  // por chat humano). Se normaliza a solo dígitos.
  const normalizedPhone =
    payerPhone != null ? payerPhone.replace(/\D/g, "") || null : undefined;

  // Vincular al cliente si el receipt estaba huérfano (atribución por anuncio).
  const resolvedCustomerId = await resolveReceiptCustomerId(companyId, receipt, { payerPhone });

  // A qué pedido va el pago. Se decide ANTES de aprobar: si hay más de un pedido posible
  // y no hay una señal clara, la aprobación se detiene para que el dueño elija.
  const orderPlan = await planReceiptOrder(companyId, { ...receipt, customerId: resolvedCustomerId ?? receipt.customerId }, orderId ?? null);

  const updated = await prisma.$transaction(async (tx) => {
    const approved = await applyReceiptApproval(tx, receipt.id, receipt.digitalSaleId, via);
    if (productId || normalizedPhone !== undefined || resolvedCustomerId) {
      return tx.paymentReceipt.update({
        where: { id: receipt.id },
        data: {
          // Producto distinto al guardado: la lista de productos del pago cambia con él.
          ...(productId ? { productId, ...(productId !== receipt.productId ? { productIds: [productId] } : {}) } : {}),
          ...(normalizedPhone !== undefined ? { payerPhone: normalizedPhone } : {}),
          ...(resolvedCustomerId ? { customerId: resolvedCustomerId } : {}),
        },
      });
    }
    return approved;
  });

  // Notificar a ValidPay de forma asíncrona (best-effort) si el receipt viene de ValidPay
  // y el endpoint tiene una API Key configurada.
  if (receipt.source === "validpay" && receipt.externalId) {
    notifyValidPayApproval(companyId, receipt.externalId).catch((err) => {
      console.error("[ValidPay] No se pudo notificar aprobación:", err.message);
    });
  }

  // Pedido con «Envíos»: si el cliente tiene UN solo pedido con saldo, el comprobante
  // aprobado se le acredita (adelanto o saldo). No-op para los pedidos de siempre.
  const credited = await creditReceiptToOpenOrder(companyId, updated, orderPlan).catch((err) => {
    console.warn("[receipts] no se pudo acreditar el comprobante al pedido:", err instanceof Error ? err.message : err);
    return null;
  });

  // Meta Conversions API: reportar la venta (best-effort). DESPUÉS de acreditar al
  // pedido: así un comprobante de pedido cuenta como UNA compra por pedido.
  void recordSaleForMeta(companyId, { receiptId: receipt.id });
  // «La reviso yo» sin pedido que acreditar: el bot vuelve al chat con el pago confirmado
  // (con pedido ya lo hizo afterOrderPaymentOutsideChat). No-op si el chat no esperaba al dueño.
  if ((!credited || credited.already) && updated.customerId) {
    await resumeChatAfterOwnerReview(companyId, updated.customerId).catch(() => undefined);
  }

  // Emitir evento Socket.IO para que el frontend actualice en tiempo real
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_UPDATED, {
    id: updated.id,
    status: updated.status,
    source: updated.source,
    externalId: updated.externalId,
  });

  // Si un FLUJO estaba esperando este pago («Validar pago»), continuar por la
  // rama aprobada (no-op absoluto en modo AI).
  void resumeFlowOnPaymentOutcome({
    companyId,
    customerId: receipt.customerId ?? null,
    outcome: "approved",
  }).catch(() => undefined);

  // Webhooks salientes (no-op si el negocio no tiene ninguno). Va al final: el
  // comprobante ya quedó acreditado a su pedido, si tenía uno.
  void emitBusinessEvent(companyId, "comprobante.aprobado", { receiptId: updated.id });

  return updated;
}

type ReceiptOrderPlan = "LEGACY" | null | { orderId: string; orderCode: string; balance: number; reopen: boolean };

/**
 * Decide a qué pedido se acredita un comprobante que se va a aprobar a mano.
 *  - Cliente sin pedidos creados por una Acción HTTP: "LEGACY" (la regla de siempre: el
 *    único pedido con saldo).
 *  - Con pedidos externos: el que diga payment-target. Si hay más de un pedido posible y
 *    ninguna señal clara, lanza 409 con los candidatos para que el dueño elija.
 */
async function planReceiptOrder(
  companyId: string,
  receipt: { id: string; customerId: string | null; amountPaid: string | null; orderId?: string | null },
  chosenOrderId: string | null,
): Promise<ReceiptOrderPlan> {
  if (!receipt.customerId || receipt.orderId) return null;
  const { candidatos, hasExternal } = await paymentCandidatesFor(companyId, receipt.customerId);
  const asPlan = (c: PayCandidate) => ({ orderId: c.id, orderCode: c.orderCode, balance: c.money.balance, reopen: c.reopen });
  if (chosenOrderId) {
    const c = candidatos.find((x) => x.id === chosenOrderId);
    if (!c) throw new AppError("Ese pedido no es uno de los posibles para este pago (debe ser del mismo cliente y tener cobro pendiente)", 422);
    return asPlan(c);
  }
  if (!hasExternal) return "LEGACY";
  const amount = Number(String(receipt.amountPaid ?? "").replace(/[^0-9.]/g, ""));
  // El pedido que el chat estaba cobrando, si lo hay.
  const convo = await prisma.conversation.findFirst({ where: { companyId, customerId: receipt.customerId }, orderBy: { lastMessageAt: "desc" }, select: { state: true } });
  const hintOrderId = ((convo?.state as { pendingOrderId?: string | null } | null) ?? null)?.pendingOrderId ?? null;
  const target = pickPaymentOrder(candidatos, { hintOrderId, amount });
  if (target.tipo === "NINGUNO") return null;
  if (target.tipo === "AMBIGUO") {
    throw new AppError(`Este cliente tiene más de un pedido posible para este pago: ${candidatesText(target.candidatos)}. Elige a cuál corresponde.`, 409, {
      code: "ORDER_CHOICE_REQUIRED",
      details: { pedidosPosibles: target.candidatos.map((c) => ({ id: c.id, codigo: c.orderCode, referenciaExterna: c.externalRef, porCobrar: c.money.now, vencido: c.reopen })) },
    });
  }
  return asPlan(target.pedido);
}

/**
 * Acredita un comprobante aprobado a mano a su pedido. Solo si el monto cabe en el saldo;
 * si no, lo decide el dueño en Pedidos. Un pedido vencido hace poco se reabre antes.
 */
async function creditReceiptToOpenOrder(
  companyId: string,
  receipt: { id: string; customerId: string | null; amountPaid: string | null; orderId?: string | null },
  plan: ReceiptOrderPlan,
) {
  if (!receipt.customerId || receipt.orderId || !plan) return null;
  let due: { orderId: string; balance: number; reopen: boolean };
  if (plan === "LEGACY") {
    const single = await singleOpenOrderFor(companyId, receipt.customerId);
    if (!single) return null;
    due = { orderId: single.orderId, balance: single.balance, reopen: false };
  } else due = plan;
  const amount = Number(String(receipt.amountPaid ?? "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > due.balance + 0.005) return null;
  // Pago que llegó después del vencimiento: el pedido vuelve a estar pendiente de pago.
  if (due.reopen) await reopenIfLateExpired(companyId, due.orderId);
  const payment = await applyOrderPayment({
    companyId,
    orderId: due.orderId,
    amount,
    source: "PANEL",
    receiptId: receipt.id,
    note: due.reopen ? "Comprobante aprobado en el panel (pago tras el vencimiento)" : "Comprobante aprobado en el panel",
    createdBy: "panel",
  });
  if (payment && !payment.already) await afterOrderPaymentOutsideChat(companyId, due.orderId, { fullyPaid: payment.fullyPaid });
  return payment;
}

/**
 * Entrega manual desde el panel de Conversaciones: replica una venta auto-validada.
 * Aprueba un comprobante PENDIENTE, lo vincula a un producto y al teléfono del chat,
 * marca la venta digital (si la hay) como ENTREGADO, y deja el embudo del chat en
 * ENTREGADO. La parte de la conversación es best-effort: nunca aborta la aprobación.
 */
export async function deliverReceiptManually(
  companyId: string,
  receiptId: string,
  params: { productId: string; payerPhone?: string | null; conversationId?: string | null },
) {
  const receipt = await findReceipt(companyId, receiptId);

  // El producto es obligatorio y debe pertenecer a la empresa.
  const product = await prisma.product.findFirst({
    where: { id: params.productId, companyId },
    select: { id: true },
  });
  if (!product) throw new AppError("Producto no encontrado", 404);

  // Teléfono del pagador (el del chat): normalizado a solo dígitos. undefined = no tocar.
  const normalizedPhone =
    params.payerPhone != null ? params.payerPhone.replace(/\D/g, "") || null : undefined;

  // Vincular al cliente si el receipt estaba huérfano (atribución por anuncio):
  // aquí tenemos la conversación exacta desde la que se entrega.
  const resolvedCustomerId = await resolveReceiptCustomerId(companyId, receipt, {
    conversationId: params.conversationId,
    payerPhone: params.payerPhone,
  });

  const updated = await prisma.$transaction(async (tx) => {
    await applyReceiptApproval(tx, receipt.id, receipt.digitalSaleId);
    const result = await tx.paymentReceipt.update({
      where: { id: receipt.id },
      data: {
        productId: params.productId,
        ...(normalizedPhone !== undefined ? { payerPhone: normalizedPhone } : {}),
        ...(resolvedCustomerId ? { customerId: resolvedCustomerId } : {}),
      },
    });
    // Si había venta digital asociada, la marcamos ENTREGADO (sobreescribe el
    // COMPROBANTE_RECIBIDO que dejó applyReceiptApproval).
    if (receipt.digitalSaleId) {
      await tx.digitalSale.update({
        where: { id: receipt.digitalSaleId },
        data: { status: "ENTREGADO", deliveredAt: new Date() },
      });
    }
    return result;
  });

  // Meta Conversions API: reportar la venta al anuncio de origen (best-effort).
  void recordSaleForMeta(companyId, { receiptId: receipt.id });

  // Embudo del chat → ENTREGADO (best-effort, no rompe la aprobación).
  try {
    const conversation = params.conversationId
      ? await prisma.conversation.findFirst({
          where: { id: params.conversationId, companyId },
          select: { id: true, state: true },
        })
      : receipt.customerId
        ? await prisma.conversation.findFirst({
            where: { companyId, customerId: receipt.customerId, channel: waChannelWhere() },
            select: { id: true, state: true },
          })
        : null;
    if (conversation) {
      // El pago queda en el chat (la línea) desde el que se entregó.
      await stampReceiptChat(companyId, receipt.id, conversation.id);
      const state = ((conversation.state as ConversationState) ?? {}) as ConversationState;
      state.status = "ENTREGADO";
      state.lastDeliveryAt = new Date().toISOString();
      state.emptyDeliveries = null;
      // Una compra futura empieza su seguimiento desde el paso 1 y sin pausa.
      markFollowupReset(state);
      clearMpLinkState(state);
      const purchased = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
      state.purchasedProductIds = Array.from(new Set([...purchased, params.productId]));
      await saveState(conversation.id, state);
    }
  } catch (err) {
    console.error("[receipts] entrega manual: no se pudo actualizar el embudo:", err instanceof Error ? err.message : err);
  }

  // Notificar a ValidPay si aplica (igual que la aprobación normal).
  if (receipt.source === "validpay" && receipt.externalId) {
    notifyValidPayApproval(companyId, receipt.externalId).catch((err) => {
      console.error("[ValidPay] No se pudo notificar aprobación:", err.message);
    });
  }

  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_UPDATED, {
    id: updated.id,
    status: updated.status,
    source: updated.source,
    externalId: updated.externalId,
  });

  // Flujo esperando este pago → continuar por la rama aprobada (no-op en modo AI).
  void resumeFlowOnPaymentOutcome({
    companyId,
    conversationId: params.conversationId ?? null,
    customerId: receipt.customerId ?? null,
    outcome: "approved",
  }).catch(() => undefined);

  return updated;
}

/**
 * Asocia (o cambia) el producto de un comprobante ya APROBADO, sin tocar el estado.
 * Opcionalmente corrige el teléfono que hizo el pago. No notifica a ValidPay
 * porque el estado no cambia. Reutilizado por el panel para comprobantes "Sin asociar".
 */
export async function associateReceiptProduct(
  companyId: string,
  receiptId: string,
  productId?: string | null,
  payerPhone?: string | null,
) {
  const receipt = await findReceipt(companyId, receiptId);

  // Solo productos de la empresa (si se asocia uno)
  if (productId) {
    const product = await prisma.product.findFirst({
      where: { id: productId, companyId },
      select: { id: true },
    });
    if (!product) throw new AppError("Producto no encontrado", 404);
  }

  // Teléfono que hizo el pago: se normaliza a solo dígitos. undefined = no tocar.
  const normalizedPhone =
    payerPhone != null ? payerPhone.replace(/\D/g, "") || null : undefined;

  // Vincular al cliente si el receipt estaba huérfano (atribución por anuncio).
  const resolvedCustomerId = await resolveReceiptCustomerId(companyId, receipt, { payerPhone });

  const updated = await prisma.paymentReceipt.update({
    where: { id: receiptId },
    data: {
      productId: productId ?? null,
      // Producto distinto al guardado: la lista de productos del pago cambia con él.
      ...((productId ?? null) !== receipt.productId ? { productIds: productId ? [productId] : [] } : {}),
      ...(normalizedPhone !== undefined ? { payerPhone: normalizedPhone } : {}),
      ...(resolvedCustomerId ? { customerId: resolvedCustomerId } : {}),
    },
  });

  // Comprobante ya APROBADO (p. ej. por el webhook de ValidPay, sin cliente) que
  // recién ahora queda ligado a su cliente: es el momento de reportar la venta a
  // Meta. No-op si aún no está aprobado, sigue sin cliente o ya se reportó.
  if (updated.status === "APROBADO") void recordSaleForMeta(companyId, { receiptId: updated.id });

  // Refresco en vivo del panel
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_UPDATED, {
    id: updated.id,
    status: updated.status,
    source: updated.source,
    externalId: updated.externalId,
  });

  return updated;
}

/**
 * Busca la API Key de ValidPay del endpoint activo de la empresa
 * y llama a ValidPay para marcar el pago como validado.
 */
async function notifyValidPayApproval(companyId: string, externalId: string): Promise<void> {
  const endpoint = await prisma.webhookEndpoint.findFirst({
    where: { companyId, source: "validpay", active: true, validpayApiKey: { not: null } },
    select: { validpayApiKey: true },
  });

  if (!endpoint?.validpayApiKey) return; // Sin API Key configurada, silencio

  await validatePaymentInValidPay(endpoint.validpayApiKey, externalId);
}

/**
 * Marca un comprobante como IGNORADO ("otros"): es un pago real pero ajeno a
 * una venta. NO notifica a ValidPay ni toca la venta digital asociada.
 */
export async function ignoreReceipt(companyId: string, receiptId: string) {
  const receipt = await findReceipt(companyId, receiptId);

  const updated = await prisma.paymentReceipt.update({
    where: { id: receipt.id },
    data: { status: "IGNORADO", rejectionReason: null },
  });

  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_UPDATED, {
    id: updated.id,
    status: updated.status,
    source: updated.source,
    externalId: updated.externalId,
  });

  return updated;
}

export async function deleteReceipt(companyId: string, receiptId: string) {
  await findReceipt(companyId, receiptId);
  await prisma.paymentReceipt.delete({ where: { id: receiptId } });
}

export async function rejectReceipt(companyId: string, receiptId: string, rejectionReason: string) {
  const receipt = await findReceipt(companyId, receiptId);

  const updated = await prisma.$transaction(async (tx) => {
    const result = await tx.paymentReceipt.update({
      where: { id: receipt.id },
      data: {
        status: "RECHAZADO",
        rejectionReason,
      },
    });

    if (receipt.digitalSaleId) {
      await tx.digitalSale.update({
        where: { id: receipt.digitalSaleId },
        data: {
          status: "PAGO_RECHAZADO",
        },
      });
    }

    return result;
  });

  // Emitir evento Socket.IO para que el frontend actualice en tiempo real
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_UPDATED, {
    id: updated.id,
    status: updated.status,
    source: updated.source,
    externalId: updated.externalId,
  });

  void emitBusinessEvent(companyId, "comprobante.rechazado", { receiptId: updated.id });

  // Flujo esperando este pago → continuar por la rama rechazada (no-op en modo AI).
  void resumeFlowOnPaymentOutcome({
    companyId,
    customerId: receipt.customerId ?? null,
    outcome: "rejected",
  }).catch(() => undefined);

  return updated;
}
