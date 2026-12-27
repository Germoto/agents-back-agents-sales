/**
 * Qué pago aprobado le corresponde a ESTE chat.
 *
 * Un cliente puede tener un chat por línea de WhatsApp y cada línea es independiente. La
 * entrega y el correo buscaban «el último pago aprobado del cliente», sin mirar el chat, y
 * además ordenaban por una fecha que los pagos antiguos no tienen (quedaban primero).
 * Caso real (Pack Digital, 27-dic-2026): un cliente pagó el Megapack por la Línea 2 y
 * recibió la Guía Fitness que había comprado en agosto por la línea principal; antes de
 * pagar, el correo le reenvió otra compra vieja.
 */

import { prisma } from "../../lib/prisma";

export type ChatReceiptCandidate = { id: string; validatedAt: Date | null; createdAt: Date };

const when = (r: ChatReceiptCandidate): number => (r.validatedAt ?? r.createdAt).getTime();

/**
 * El pago aprobado más reciente que pertenece al chat. Puro.
 * - Nunca uno anotado en OTRO chat del cliente.
 * - Si el cliente tiene más chats (otras líneas): solo los anotados en este chat o los
 *   aprobados desde que este chat existe.
 * - Con un solo chat, todos sus pagos son de ese chat.
 */
export function pickChatReceipt<T extends ChatReceiptCandidate>(input: {
  receipts: T[];
  recordedIds: string[];
  otherChatsRecordedIds: string[];
  chatCreatedAt: Date | null;
  hasOtherChats: boolean;
}): T | null {
  const mine = new Set(input.recordedIds);
  const theirs = new Set(input.otherChatsRecordedIds.filter((id) => !mine.has(id)));
  const since = input.chatCreatedAt ? input.chatCreatedAt.getTime() : 0;
  const pool = input.receipts.filter((r) => {
    if (theirs.has(r.id)) return false;
    if (!input.hasOtherChats) return true;
    return mine.has(r.id) || when(r) >= since;
  });
  if (!pool.length) return null;
  return pool.reduce((best, r) => (when(r) > when(best) ? r : best));
}

const RECORDED_MAX = 20;

/** Anota en el estado del chat un pago aprobado en él. */
export function noteChatReceipt(state: { approvedReceiptIds?: string[] }, receiptId: string | null | undefined): void {
  if (!receiptId) return;
  const prev = Array.isArray(state.approvedReceiptIds) ? state.approvedReceiptIds : [];
  state.approvedReceiptIds = [...prev.filter((id) => id !== receiptId), receiptId].slice(-RECORDED_MAX);
}

const recordedOf = (state: unknown): string[] => {
  const ids = (state as { approvedReceiptIds?: unknown } | null)?.approvedReceiptIds;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
};

/** Id del pago aprobado de este chat (null = el chat no tiene ninguno). */
export async function findChatApprovedReceiptId(companyId: string, customerId: string, conversationId: string, liveState?: { approvedReceiptIds?: string[] } | null): Promise<string | null> {
  const [receipts, chats] = await Promise.all([
    prisma.paymentReceipt.findMany({ where: { companyId, customerId, status: "APROBADO" }, select: { id: true, validatedAt: true, createdAt: true } }),
    prisma.conversation.findMany({ where: { companyId, customerId }, select: { id: true, createdAt: true, state: true } }),
  ]);
  if (!receipts.length) return null;
  const self = chats.find((c) => c.id === conversationId);
  const others = chats.filter((c) => c.id !== conversationId);
  const picked = pickChatReceipt({
    receipts,
    // El estado en memoria del turno manda: puede traer un pago recién aprobado aún sin guardar.
    recordedIds: liveState ? recordedOf(liveState) : recordedOf(self?.state),
    otherChatsRecordedIds: others.flatMap((c) => recordedOf(c.state)),
    chatCreatedAt: self?.createdAt ?? null,
    hasOtherChats: others.length > 0,
  });
  return picked?.id ?? null;
}

// «ya quedó enviado a tu correo», «te lo mandé al correo», «listo, enviado a x@gmail.com».
const EMAIL_SENT_RE =
  /\b(?:ya\s+(?:qued[oó]|est[aá]|fue|se)\s+(?:lo\s+)?(?:enviad[oa]|mandad[oa]|envi[oó]|mand[oó])|ya\s+(?:te|se)\s+(?:lo|la|los|las)\s+(?:envi[eé]|mand[eé]|enviamos|mandamos)|(?:te|se)\s+(?:lo|la|los|las)\s+(?:envi[eé]|mand[eé]|acabo\s+de\s+(?:enviar|mandar))|(?:listo|hecho)[,.! ]+(?:ya\s+)?(?:qued[oó]\s+)?(?:enviad[oa]|mandad[oa])|enviad[oa]\s+a\s+\S+@\S+|revisa\s+(?:tu\s+)?(?:bandeja|spam|correo))/i;

/** ¿El texto le afirma al cliente que el acceso ya salió por correo? */
export function claimsEmailSent(text: string | null | undefined): boolean {
  return !!text && EMAIL_SENT_RE.test(text);
}

/** Nota para el reintento: el modelo afirmó un envío por correo que no ocurrió. */
export function emailPendingRetryNote(): string {
  return (
    "[SISTEMA · no visible para el cliente] Tu respuesta anterior NO se envió: le decías al cliente que el acceso ya salió a su correo y NO es cierto. " +
    "No hay un pago aprobado en este chat, así que no se envió ningún correo; su correo solo quedó anotado. " +
    "Responde de nuevo en una o dos líneas: que anotaste su correo y que el acceso le llega ahí apenas se confirme su pago. No digas que revise su bandeja ni el spam."
  );
}
