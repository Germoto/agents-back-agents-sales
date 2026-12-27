/**
 * Entrega al aprobar desde el panel / copiloto (botón «Aprobar» y
 * aprobar_comprobante): hasta ahora aprobar solo aprobaba, y si el chat estaba en
 * atención humana (p. ej. tras un reintento de pago sin match) nadie enviaba el
 * acceso. Reusa la misma entrega que el agente al validar (assignAndBuildDelivery
 * + flushOutbox): STATIC/POOL_AUTO se envían; MANUAL queda para el asesor.
 * Best-effort: nunca deshace la aprobación.
 */

import { ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { buildBotConfig } from "../bot/bot.service";
import { loadWhatsappSender, sendText, senderForChat, webSender } from "../agent/outbound";
import { applyLinkOffers, assignAndBuildDelivery, autoSaleNotice, muteCustomerToHuman, settleWebPurchaseByChat } from "../agent/agent-tools";
import { flushOutbox, gapMsFor } from "../agent/delivery";
import { getConversationRuntime, recordMessage, saveState, type ConversationState } from "../agent/conversation.service";
import { CANCEL_REASON, cancelPendingReminders } from "../scheduler/scheduler.service";
import { markFollowupReset } from "../scheduler/smart-followup";
import { clearMpLinkState } from "../agent/payment-methods";
import { noteDelivery } from "../agent/repurchase";
import { confirmOwnerReviewedPayment } from "../orders/order-notify.service";
import { companyHasLines, chatChannelsOf } from "../whatsapp-lines/lines.core";
import { stampReceiptChat, loadChatPurchases, productLineStatus } from "../agent/chat-receipt";

export type ApprovedReceiptDelivery = {
  /** true = se enviaron mensajes de entrega por el chat. */
  delivered: boolean;
  /** Mensajes enviados. */
  sent: number;
  /** Por qué no se entregó (ya entregado, sin producto/cliente, sin chat, entrega manual…). */
  reason: string | null;
  manualNeeded: string[];
  outOfStock: string[];
};

/** Enlaces de acceso de una entrega digital (campo link y los que van dentro del mensaje). Puro. */
export function deliveryLinksOf(delivery: { link?: string | null; instructions?: string | null } | null | undefined): string[] {
  const found = new Set<string>();
  const link = (delivery?.link ?? "").trim();
  if (/^https?:\/\//i.test(link)) found.add(link);
  for (const m of (delivery?.instructions ?? "").match(/https?:\/\/[^\s<>"')\]]+/gi) ?? []) found.add(m.replace(/[.,;:!?]+$/, ""));
  return [...found].filter((l) => l.length >= 12);
}

/** ¿El negocio ya mandó el acceso por el chat (a mano o con respuesta rápida)? Puro. */
export function deliveredByHand(links: string[], sentMessages: Array<string | null | undefined>): boolean {
  if (!links.length) return false;
  return sentMessages.some((m) => !!m && links.some((l) => m.includes(l)));
}

/** Cuánto atrás se busca una entrega hecha a mano en el chat. */
const HAND_DELIVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Margen antes de la llegada del comprobante en el que una entrega a mano aún es de esta venta. */
const HAND_DELIVERY_MARGIN_MS = 10 * 60 * 1000;

/** Lo que tarda en terminar de salir una entrega automática ya registrada. */
const PREVIOUS_DELIVERY_TAIL_MS = 90 * 1000;

/**
 * Desde cuándo se busca la entrega a mano de un comprobante. Puro. Con una entrega
 * anterior registrada en el chat (`lastDeliveryAt`), lo enviado hasta esa entrega es de
 * la venta anterior y no cuenta para este pago (pasó en prod: el pack entregado 3
 * minutos antes hacía que el pago siguiente saliera como «ya entregado»).
 */
export function handDeliverySince(receiptCreatedAt: Date, now: Date = new Date(), lastDeliveryAt?: string | Date | null): Date {
  const windowStart = now.getTime() - HAND_DELIVERY_WINDOW_MS;
  const arrived = receiptCreatedAt.getTime();
  let since = Math.max(windowStart, arrived - HAND_DELIVERY_MARGIN_MS);
  const prev = lastDeliveryAt ? new Date(lastDeliveryAt).getTime() : NaN;
  if (Number.isFinite(prev) && prev < arrived) since = Math.max(since, Math.min(prev + PREVIOUS_DELIVERY_TAIL_MS, arrived));
  return new Date(since);
}

const skip = (reason: string): ApprovedReceiptDelivery => ({ delivered: false, sent: 0, reason, manualNeeded: [], outOfStock: [] });

export async function deliverApprovedReceipt(companyId: string, receiptId: string): Promise<ApprovedReceiptDelivery> {
  let result: ApprovedReceiptDelivery | null = null;
  try {
    result = await deliverReceipt(companyId, receiptId);
    return result;
  } finally {
    // «La reviso yo»: si la entrega no le escribió al cliente, sale la confirmación corta.
    const r = await prisma.paymentReceipt
      .findFirst({ where: { id: receiptId, companyId }, select: { source: true, status: true, customerId: true } })
      .catch(() => null);
    if (r?.source === "chat" && r.status === "APROBADO" && r.customerId) {
      await confirmOwnerReviewedPayment(companyId, r.customerId, result?.delivered === true);
    }
  }
}

async function deliverReceipt(companyId: string, receiptId: string): Promise<ApprovedReceiptDelivery> {
  const receipt = await prisma.paymentReceipt.findFirst({
    where: { id: receiptId, companyId },
    select: { id: true, status: true, productId: true, customerId: true, digitalSaleId: true, createdAt: true, metadata: true, conversationId: true, customer: { select: { phone: true } } },
  });
  if (!receipt) return skip("comprobante no encontrado");
  if (receipt.status !== "APROBADO") return skip(`comprobante ${receipt.status}, no aprobado`);
  if (!receipt.productId) return skip("sin producto asociado: asócialo y entrega con la respuesta rápida");
  if (!receipt.customerId) return skip("sin cliente asociado");

  // Con líneas adicionales el cliente puede tener un chat por número: la entrega sale por
  // el chat donde llegó la captura (si el comprobante lo guardó), no por el más reciente.
  const sourceChatId = receipt.conversationId ?? (receipt.metadata as { conversationId?: unknown } | null)?.conversationId;
  const sourceChat =
    typeof sourceChatId === "string" && (await companyHasLines(companyId))
      ? await prisma.conversation.findFirst({ where: { id: sourceChatId, companyId, customerId: receipt.customerId }, select: { id: true } })
      : null;
  const conversation =
    sourceChat ??
    (await prisma.conversation.findFirst({
      where: { companyId, customerId: receipt.customerId, channel: { in: await chatChannelsOf(companyId) } },
      orderBy: { updatedAt: "desc" },
      select: { id: true },
    }));
  if (!conversation) return skip("el cliente no tiene chat");
  // El pago queda en el chat (la línea) por el que sale su entrega.
  await stampReceiptChat(companyId, receipt.id, conversation.id);
  const runtime = await getConversationRuntime(conversation.id);
  if (!runtime) return skip("el cliente no tiene chat");
  const state = (runtime.state ?? {}) as ConversationState;
  const purchased = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
  if (state.status === "ENTREGADO" && purchased.includes(receipt.productId)) return skip("ya estaba entregado en el chat");

  const config = await buildBotConfig(companyId);
  const product = config.products.find((p) => p.id === receipt.productId);
  if (!product) return skip("producto no encontrado");
  if (product.productType !== "digital" || !product.digitalDelivery) return skip("el producto no tiene entrega digital configurada");

  // El asesor ya mandó el acceso por el chat (pasó en prod: captura en chat con asesor,
  // entrega a mano y luego se aprueba el comprobante): no se entrega dos veces. El chat
  // queda igual que tras una entrega normal para que la venta cuente y pare el seguimiento.
  const links = deliveryLinksOf(product.digitalDelivery as { link?: string | null; instructions?: string | null });
  if (links.length) {
    const sent = await prisma.conversationMessage.findMany({
      where: {
        conversationId: conversation.id,
        role: { in: ["ASSISTANT", "ADMIN"] },
        // Solo cuenta lo enviado desde que llegó ESTE comprobante (con un margen): la
        // entrega de una compra anterior con el mismo link no es la de esta venta.
        createdAt: { gte: handDeliverySince(receipt.createdAt, new Date(), state.lastDeliveryAt ?? null) },
        OR: links.map((l) => ({ message: { contains: l } })),
      },
      select: { message: true },
      take: 5,
    });
    if (deliveredByHand(links, sent.map((m) => m.message))) {
      state.status = "ENTREGADO";
      noteDelivery(state);
      state.purchasedProductIds = Array.from(new Set([...purchased, receipt.productId]));
      state.activeOffer = null;
      state.pendingRecheckAt = null;
      markFollowupReset(state);
      clearMpLinkState(state);
      await saveState(conversation.id, state);
      if (receipt.digitalSaleId) {
        await prisma.digitalSale.update({ where: { id: receipt.digitalSaleId }, data: { status: "ENTREGADO", deliveredAt: new Date() } }).catch(() => undefined);
      }
      await cancelPendingReminders(companyId, receipt.customerId, [
        ScheduledMessageType.ABANDONED_CART,
        ScheduledMessageType.LEFT_ON_READ,
        ScheduledMessageType.OFFER_COUNTDOWN,
      ], { reason: CANCEL_REASON.purchased, chatId: conversation.id }).catch(() => undefined);
      await recordMessage({
        companyId,
        customerId: receipt.customerId,
        conversationId: conversation.id,
        role: "SYSTEM",
        message: `✅ Comprobante aprobado. La entrega de «${product.name}» ya se había enviado por este chat: no se volvió a enviar.`,
        rawPayload: { source: "approve-delivery" },
      }).catch(() => undefined);
      console.log(`[receipts] aprobado sin reenviar la entrega (ya enviada a mano) receipt=${receipt.id} conv=${conversation.id}`);
      return skip(`la entrega de «${product.name}» ya se había enviado por el chat`);
    }
  }

  const waSender = await loadWhatsappSender(companyId);
  const sender = runtime.channel === "web" ? webSender(conversation.id) : await senderForChat(companyId, conversation.id, waSender);
  const to = (receipt.customer?.phone ?? "").replace(/\D/g, "");
  if (!sender || (runtime.channel !== "web" && !to)) return skip("WhatsApp no configurado");

  const del = await assignAndBuildDelivery(config, [receipt.productId], {
    companyId,
    customerId: receipt.customerId,
    conversationId: conversation.id,
    receiptId: receipt.id,
  });
  const ids = { companyId, customerId: receipt.customerId, conversationId: conversation.id };

  // Solo cuenta como entrega si hubo acceso real (STATIC/POOL_AUTO). Con entrega
  // MANUAL el builder arma un "te lo envía un asesor" que aquí sobra: quien aprueba
  // desde el panel es ese asesor y lo manda con la respuesta rápida.
  if (!del.delivered.length || !del.outbox.length) {
    const reason = del.manualNeeded.length
      ? `entrega MANUAL configurada para ${del.manualNeeded.join(", ")}: envíala con la respuesta rápida`
      : del.outOfStock.length
        ? `sin stock en inventario: ${del.outOfStock.join(", ")}`
        : "el producto no tiene mensaje de entrega";
    await recordMessage({ ...ids, role: "SYSTEM", message: `✅ Comprobante aprobado. Sin entrega automática: ${reason}.`, rawPayload: { source: "approve-delivery" } }).catch(() => undefined);
    return { delivered: false, sent: 0, reason, manualNeeded: del.manualNeeded, outOfStock: del.outOfStock };
  }

  const r = await flushOutbox(sender, to, del.outbox, ids, gapMsFor(config.business));
  if (del.storeInvite) await flushOutbox(sender, to, [del.storeInvite], ids, gapMsFor(config.business));

  // Mismo estado que deja el agente al entregar.
  state.status = "ENTREGADO";
  noteDelivery(state);
  state.purchasedProductIds = Array.from(new Set([...purchased, receipt.productId]));
  state.activeOffer = null;
  state.pendingRecheckAt = null;
  // Una compra futura empieza su seguimiento desde el paso 1 y sin pausa.
  markFollowupReset(state);
  clearMpLinkState(state);
  if (del.offeredCrossSellId) state.offeredCrossSellProductId = del.offeredCrossSellId;
  applyLinkOffers(state, del);
  // Aprobado a mano: si esa compra también estaba pendiente en la tienda web, se cierra.
  await settleWebPurchaseByChat(companyId, receipt.customerId, state, [receipt.productId]);
  await saveState(conversation.id, state);
  if (receipt.digitalSaleId) {
    await prisma.digitalSale.update({ where: { id: receipt.digitalSaleId }, data: { status: "ENTREGADO", deliveredAt: new Date() } }).catch(() => undefined);
  }
  await cancelPendingReminders(companyId, receipt.customerId, [
    ScheduledMessageType.ABANDONED_CART,
    ScheduledMessageType.LEFT_ON_READ,
    ScheduledMessageType.OFFER_COUNTDOWN,
  ], { reason: CANCEL_REASON.purchased, chatId: conversation.id }).catch(() => undefined);
  await recordMessage({
    ...ids,
    role: "SYSTEM",
    message: `📦 Entrega enviada al aprobar el comprobante (${r.sent} mensaje${r.sent === 1 ? "" : "s"}${r.failed ? `, ${r.failed} fallido${r.failed === 1 ? "" : "s"}` : ""}).`,
    rawPayload: { source: "approve-delivery" },
  }).catch(() => undefined);

  // Igual que la auto-entrega del agente: pausa por configuración del producto y aviso de ventas por inventario.
  if (del.shouldPauseHuman) await muteCustomerToHuman(companyId, conversation.id, to).catch(() => undefined);
  if (del.autoSales.length && waSender) {
    const adminPhone = (config.payment.notification?.whatsappPhone || config.business.adminPhone || "").replace(/\D/g, "");
    if (adminPhone) {
      for (const s of del.autoSales) await sendText(waSender, adminPhone, autoSaleNotice(s, to)).catch(() => undefined);
    }
  }
  console.log(`[receipts] entrega al aprobar: ${r.sent} enviados (receipt=${receipt.id} conv=${conversation.id})`);
  return { delivered: r.sent > 0, sent: r.sent, reason: r.sent ? null : "no se pudo enviar", manualNeeded: del.manualNeeded, outOfStock: del.outOfStock };
}

export type ResendDeliveryResult = {
  ok: boolean;
  /** Mensajes que salen (vista previa) o que salieron. */
  messages: number;
  sent: number;
  failed: number;
  product: string | null;
  /** Incluye la oferta de otro producto (cross-sell). */
  offersCrossSell: boolean;
  /** Incluye la invitación a la tienda. */
  offersStore: boolean;
  /** Por qué no se pudo reenviar. */
  reason: string | null;
  /** No se reenvió: el cliente compró ese producto por OTRA línea de WhatsApp. */
  otherLine?: boolean;
  /** Se reenvía sin una compra registrada de ese producto en este chat. */
  noPurchase?: boolean;
};

/** Texto fijo del rechazo: lo leen el panel y el Copiloto. */
export const OTHER_LINE_REASON = "compra en otra línea: este cliente compró ese producto por otra línea de WhatsApp y cada línea es independiente";

const noResend = (reason: string, product: string | null = null): ResendDeliveryResult => ({
  ok: false, messages: 0, sent: 0, failed: 0, product, offersCrossSell: false, offersStore: false, reason,
});

/**
 * «Reenviar entrega del producto»: manda al chat la entrega TAL COMO está configurada
 * en el producto (mensaje de entrega, mensajes adicionales con su multimedia, oferta de
 * otro producto e invitación a la tienda). Evita duplicar la entrega en una respuesta
 * rápida. No registra una venta, no cambia la etapa del chat, no repite acciones de CRM
 * ni grupos y no toma cuentas nuevas del inventario. Con `preview` solo cuenta lo que saldría.
 */
export async function resendProductDelivery(
  companyId: string,
  conversationId: string,
  productId: string,
  opts: { preview?: boolean; source?: string } = {},
): Promise<ResendDeliveryResult> {
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, customerId: true, channel: true, customer: { select: { phone: true } } },
  });
  if (!conversation) return noResend("conversación no encontrada");
  const config = await buildBotConfig(companyId);
  const product = config.products.find((p) => p.id === productId);
  if (!product) return noResend("producto no encontrado");
  if (product.productType !== "digital" || !product.digitalDelivery) return noResend("el producto no tiene entrega digital configurada", product.name);
  const mode = (product.digitalDelivery as { assignmentMode?: string }).assignmentMode ?? "STATIC";
  if (mode === "MANUAL") return noResend("este producto se entrega a mano: no hay una entrega configurada que reenviar", product.name);
  // Con la acción como extra sí se reenvía: el mensaje sale sin ejecutar la acción.
  const actionOptional = (product.digitalDelivery as { httpActionOptional?: boolean }).httpActionOptional === true;
  if (mode === "HTTP_ACTION" && !actionOptional) return noResend("este producto se entrega con una acción externa, que no se vuelve a ejecutar", product.name);

  // Líneas independientes: una compra hecha por otra línea no da derecho a la entrega aquí.
  const purchases = await loadChatPurchases(companyId, conversation.customerId, conversation.id);
  const where = productLineStatus(purchases, product.id);
  if (where === "otherLine") return { ...noResend(OTHER_LINE_REASON, product.name), otherLine: true };
  const boughtHere = where === "here";

  const del = await assignAndBuildDelivery(config, [product.id], {
    companyId,
    customerId: conversation.customerId,
    conversationId: conversation.id,
    resend: true,
  });
  if (!del.delivered.length || !del.outbox.length) {
    return noResend(
      mode === "POOL_AUTO"
        ? "este cliente no tiene una cuenta asignada de este producto"
        : mode === "HTTP_ACTION"
          ? "el mensaje de entrega depende por completo de la acción externa, que no se vuelve a ejecutar"
          : "el producto no tiene mensaje de entrega",
      product.name,
    );
  }
  const all = del.storeInvite ? [...del.outbox, del.storeInvite] : del.outbox;
  const base = { product: product.name, offersCrossSell: Boolean(del.offeredCrossSellId), offersStore: Boolean(del.storeInvite), ...(boughtHere ? {} : { noPurchase: true }) };
  if (opts.preview) return { ok: true, messages: all.length, sent: 0, failed: 0, reason: null, ...base };

  // Sale por la línea del chat: un chat siempre responde por su propio número.
  const sender = conversation.channel === "web" ? webSender(conversation.id) : await senderForChat(companyId, conversation.id, await loadWhatsappSender(companyId));
  const to = (conversation.customer?.phone ?? "").replace(/\D/g, "");
  if (!sender || (conversation.channel !== "web" && !to)) return noResend("WhatsApp no configurado", product.name);

  const ids = { companyId, customerId: conversation.customerId, conversationId: conversation.id };
  const r = await flushOutbox(sender, to, all, ids, gapMsFor(config.business));
  if (del.offeredCrossSellId || del.linkOffers?.length) {
    // Mismo contexto que tras una entrega: el agente sabe qué producto se ofreció y a qué precio.
    const runtime = await getConversationRuntime(conversation.id);
    if (runtime) {
      const state = (runtime.state ?? {}) as ConversationState;
      if (del.offeredCrossSellId) state.offeredCrossSellProductId = del.offeredCrossSellId;
      applyLinkOffers(state, del);
      await saveState(conversation.id, state);
    }
  }
  await recordMessage({
    ...ids,
    role: "SYSTEM",
    message: `🔁 Entrega de «${product.name}» reenviada (${r.sent} mensaje${r.sent === 1 ? "" : "s"}${r.failed ? `, ${r.failed} fallido${r.failed === 1 ? "" : "s"}` : ""}). No registra una venta nueva.`,
    rawPayload: { source: opts.source ?? "resend-delivery" },
  }).catch(() => undefined);
  console.log(`[receipts] entrega reenviada producto=${product.id} conv=${conversation.id} sent=${r.sent} failed=${r.failed}`);
  return { ok: r.sent > 0, messages: all.length, sent: r.sent, failed: r.failed, reason: r.sent ? null : "no se pudo enviar ningún mensaje", ...base };
}
