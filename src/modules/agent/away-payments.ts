/**
 * Modo ausente: conciliación de los pagos que quedaron en espera.
 *
 * Mientras el dueño está ausente, cada pago queda registrado «en revisión» y el chat
 * guarda `state.paymentReview.away`. Cuando por fin entra un aviso de ValidPay (aunque
 * llegue horas tarde), aquí se prueba validar cada chat en espera con el mecanismo de
 * siempre (monto + código de la captura). Solo se entrega si la validación aprueba: un
 * chat que no coincide queda igual, con su comprobante en revisión para aprobar a mano.
 */

import { prisma } from "../../lib/prisma";
import { AWAY_WAIT_MS, awayPaymentWaiting } from "./payment-methods";
import type { ConversationState } from "./conversation.service";

/** Chats en espera que se revisan por pasada. */
const MAX_CHATS = 100;
/** Una conciliación por negocio a la vez; si llega otro aviso mientras tanto, se repite al terminar. */
const running = new Map<string, { again: boolean }>();

/** Chats del negocio con un pago del modo ausente todavía en espera. */
export async function awayWaitingChats(companyId: string, now = Date.now()) {
  const rows = await prisma.conversation.findMany({
    where: {
      companyId,
      botPaused: false,
      updatedAt: { gte: new Date(now - AWAY_WAIT_MS - 24 * 60 * 60 * 1000) },
      state: { path: ["paymentReview", "away"], equals: true },
    },
    orderBy: { updatedAt: "asc" },
    take: MAX_CHATS,
    select: { id: true, customerId: true, state: true, customer: { select: { phone: true } } },
  });
  return rows.filter((r) => awayPaymentWaiting(r.state as ConversationState, now));
}

/** Cuántos pagos del modo ausente siguen en espera (para el panel). */
export async function countAwayWaiting(companyId: string): Promise<number> {
  return (await awayWaitingChats(companyId)).length;
}

/**
 * Prueba validar los pagos en espera del negocio. Lo dispara cada aviso de pago que
 * entra (ValidPay) y el apagado del modo. Nunca lanza. Devuelve cuántos revisó y aprobó.
 */
export async function settleAwayPayments(companyId: string): Promise<{ checked: number; approved: number }> {
  const current = running.get(companyId);
  if (current) {
    current.again = true;
    return { checked: 0, approved: 0 };
  }
  const slot = { again: false };
  running.set(companyId, slot);
  const total = { checked: 0, approved: 0 };
  try {
    for (let pass = 0; pass < 3; pass++) {
      slot.again = false;
      const r = await settleOnce(companyId);
      total.checked += r.checked;
      total.approved += r.approved;
      if (!slot.again) break;
    }
  } catch (err) {
    console.warn("[modo ausente] la conciliación falló:", err instanceof Error ? err.message : err);
  } finally {
    running.delete(companyId);
  }
  if (total.checked) console.log(`[modo ausente] conciliación company=${companyId}: revisados=${total.checked} aprobados=${total.approved}`);
  return total;
}

async function settleOnce(companyId: string): Promise<{ checked: number; approved: number }> {
  const waiting = await awayWaitingChats(companyId);
  if (!waiting.length) return { checked: 0, approved: 0 };
  // Import diferido: agent.service es pesado y este módulo lo llama el webhook de pagos.
  const { recheckPayment } = await import("./agent.service");
  let approved = 0;
  for (const chat of waiting) {
    const state = (chat.state ?? {}) as ConversationState;
    // Un flujo con «Validar pago» en espera lo resuelve su propio bloque.
    if ((state.flow as { awaitingKind?: string } | undefined)?.awaitingKind === "payment") continue;
    await recheckPayment(
      {
        companyId,
        customerId: chat.customerId,
        conversationId: chat.id,
        metadata: {
          // Sin nombre: en espera solo vale el código de la captura (no se le pidió el titular).
          payerName: null,
          expectedAmount: null,
          operationCode: state.lastReceipt?.operationNumber ?? null,
          customerPhone: chat.customer.phone,
          receiptMediaUrl: state.lastReceipt?.mediaUrl ?? null,
        },
      },
      { onMiss: "wait" },
    );
    const after = await prisma.conversation.findUnique({ where: { id: chat.id }, select: { state: true } });
    const status = ((after?.state ?? {}) as ConversationState).status ?? "";
    if (status === "PAGADO" || status === "ENTREGADO") {
      approved++;
      await closeProvisionalReceipts(companyId, chat.customerId, chat.id);
    }
  }
  return { checked: waiting.length, approved };
}

/**
 * El pago ya se validó con el aviso de ValidPay: el comprobante provisional que dejó el
 * chat se cierra para que no quede uno «en revisión» duplicando la venta.
 */
async function closeProvisionalReceipts(companyId: string, customerId: string, conversationId: string): Promise<void> {
  await prisma.paymentReceipt
    .updateMany({
      where: {
        companyId,
        customerId,
        source: "chat",
        status: "EN_REVISION",
        AND: [{ metadata: { path: ["away"], equals: true } }, { metadata: { path: ["conversationId"], equals: conversationId } }],
      },
      data: { status: "IGNORADO", validationNote: "Modo ausente: el pago se validó después con el aviso de ValidPay (este registro era provisional)." },
    })
    .catch((err) => console.warn("[modo ausente] no se pudo cerrar el comprobante provisional:", err instanceof Error ? err.message : err));
}
