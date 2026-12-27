/**
 * El cliente pagó y la acción del sistema externo enlazada a ese pago respondió error
 * (p. ej. «confirmar reserva» falló). Sin esto nadie se enteraba y el cliente quedaba
 * sin respuesta: se avisa al dueño y el chat pasa a una persona.
 *
 * Solo en el PRIMER intento de la entrega (los reintentos siguen su curso en silencio)
 * y nunca en un reenvío manual. No depende del interruptor de alertas HTTP.
 */
import { prisma } from "../../lib/prisma";

const PAYMENT_EVENTS = new Set(["comprobante.aprobado", "pago.mercadopago_aprobado"]);

/** ¿Este evento significa «el cliente pagó»? */
export function isPaymentEvent(event: string, payload: Record<string, unknown>): boolean {
  if (PAYMENT_EVENTS.has(event)) return true;
  if (event !== "pedido.estado_cambiado") return false;
  const datos = (payload.datos ?? null) as { estadoNuevo?: unknown } | null;
  return String(datos?.estadoNuevo ?? "").toUpperCase() === "PAGADO";
}

export function shouldAlertPaymentFailure(i: { ok: boolean; isAction: boolean; attempts: number; manual: boolean; event: string; payload: Record<string, unknown> }): boolean {
  return !i.ok && i.isAction && i.attempts === 1 && !i.manual && isPaymentEvent(i.event, i.payload);
}

// Un mismo pago puede disparar dos eventos (comprobante aprobado y pedido pagado): un solo aviso.
const recent = new Map<string, number>();
const DEDUPE_MS = 10 * 60_000;

export async function alertPaymentActionFailure(input: { companyId: string; actionId: string; payload: Record<string, unknown>; error: string | null; httpStatus: number | null }): Promise<void> {
  try {
    const cliente = (input.payload.cliente ?? null) as { id?: string; nombre?: string | null; telefonoE164?: string | null } | null;
    const pedido = (input.payload.pedido ?? null) as { codigo?: string; referenciaExterna?: string | null } | null;
    const key = `${input.companyId}:${cliente?.id ?? pedido?.codigo ?? "?"}`;
    const now = Date.now();
    for (const [k, at] of recent) if (now - at > DEDUPE_MS) recent.delete(k);
    if (recent.has(key)) return;
    recent.set(key, now);

    const action = await prisma.httpAction.findFirst({ where: { id: input.actionId, companyId: input.companyId }, select: { name: true } });
    const actionName = action?.name ?? "la acción";
    const why = input.error?.slice(0, 160) || (input.httpStatus ? `HTTP ${input.httpStatus}` : "sin respuesta");
    const convo = cliente?.id
      ? await prisma.conversation.findFirst({ where: { companyId: input.companyId, customerId: cliente.id }, orderBy: { lastMessageAt: "desc" }, select: { id: true, botPaused: true } })
      : null;
    const reason = `El cliente pagó y «${actionName}» respondió error`;
    // Imports diferidos: conversation.service arrastra medio módulo del agente.
    const { notifyOwner, recordMessage, setBotPaused, setHumanReason } = await import("../agent/conversation.service");
    const { panelConversationUrl } = await import("../../lib/panel-url");
    if (convo && cliente?.id) {
      await recordMessage({ companyId: input.companyId, customerId: cliente.id, conversationId: convo.id, role: "SYSTEM", message: `⚠️ ${reason}: ${why}. El chat pasó a atención humana.`, rawPayload: { source: "payment_action_failed" }, silent: true }).catch(() => undefined);
      if (!convo.botPaused) {
        await setHumanReason(convo.id, "INTEGRACION", reason);
        await setBotPaused(input.companyId, convo.id, true, { reason });
      }
    }
    const who = cliente?.nombre || cliente?.telefonoE164 || "un cliente";
    const order = pedido?.codigo ? ` del pedido ${pedido.codigo}${pedido.referenciaExterna ? ` (ref. ${pedido.referenciaExterna})` : ""}` : "";
    const link = convo ? panelConversationUrl(convo.id) : null;
    await notifyOwner(
      input.companyId,
      `⚠️ *Pago recibido, pero tu sistema respondió error*\n${who} pagó${order} y «${actionName}» falló: ${why}.\nEl chat quedó en atención humana para que lo resuelvas.${link ? `\n${link}` : ""}`,
      { conversationId: convo?.id ?? null },
    );
  } catch (err) {
    console.warn("[webhooks salientes] aviso de fallo tras un pago no enviado:", err instanceof Error ? err.message : err);
  }
}
