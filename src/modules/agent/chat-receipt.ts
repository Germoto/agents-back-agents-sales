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

export type ChatReceiptCandidate = {
  id: string;
  validatedAt: Date | null;
  createdAt: Date;
  /** Chat guardado en el pago. Vacío en los pagos anteriores al registro. */
  conversationId?: string | null;
};

const when = (r: ChatReceiptCandidate): number => (r.validatedAt ?? r.createdAt).getTime();

type ChatScope = {
  /** Chat que pregunta. Con él, un pago guardado en este chat es suyo y uno guardado en otro no. */
  conversationId?: string | null;
  recordedIds: string[];
  otherChatsRecordedIds: string[];
  chatCreatedAt: Date | null;
  hasOtherChats: boolean;
  /** Cuándo nació cada uno de los otros chats del cliente (para repartir los pagos sin chat guardado). */
  otherChatsCreatedAt?: Date[];
  /** El negocio comparte las compras entre sus líneas: todos los pagos cuentan. */
  shared?: boolean;
};

/**
 * Los pagos aprobados que pertenecen al chat. Puro.
 * - Pago con chat guardado: es de ese chat y de ningún otro.
 * - Pago sin chat guardado (anterior al registro): nunca uno anotado en OTRO chat; con
 *   un solo chat son todos suyos; con más chats (otras líneas), solo los anotados en
 *   este o los aprobados desde que este chat existe y, si al pagar ya existían varios,
 *   el pago es del más nuevo (donde el cliente estaba conversando; así fue en los
 *   casos reales revisados).
 * - Con las compras compartidas entre líneas, todos.
 */
export function receiptsOfChat<T extends ChatReceiptCandidate>(input: ChatScope & { receipts: T[] }): T[] {
  if (input.shared) return [...input.receipts];
  const mine = new Set(input.recordedIds);
  const theirs = new Set(input.otherChatsRecordedIds.filter((id) => !mine.has(id)));
  const since = input.chatCreatedAt ? input.chatCreatedAt.getTime() : 0;
  return input.receipts.filter((r) => {
    if (r.conversationId && input.conversationId) return r.conversationId === input.conversationId;
    if (theirs.has(r.id)) return false;
    if (!input.hasOtherChats) return true;
    if (mine.has(r.id)) return true;
    if (when(r) < since) return false;
    return !(input.otherChatsCreatedAt ?? []).some((t) => t.getTime() > since && t.getTime() <= when(r));
  });
}

/** El pago aprobado más reciente que pertenece al chat (ver receiptsOfChat). Puro. */
export function pickChatReceipt<T extends ChatReceiptCandidate>(input: ChatScope & { receipts: T[] }): T | null {
  const pool = receiptsOfChat(input);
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

export type ChatPurchase = {
  id: string;
  validatedAt: Date | null;
  createdAt: Date;
  conversationId: string | null;
  productId: string | null;
  productIds: string[];
};

export type ChatPurchases = {
  /** Pagos aprobados que cuentan para este chat (su línea). */
  mine: ChatPurchase[];
  /** Todos los pagos aprobados del cliente, de cualquier línea. */
  all: ChatPurchase[];
  /** El cliente tiene chat en más de una línea y el negocio no comparte las compras. */
  split: boolean;
};

/** Productos de una lista de pagos (carrito y producto único). Puro. */
export function productIdsOf(receipts: Array<{ productId: string | null; productIds: string[] }>): string[] {
  const ids = new Set<string>();
  for (const r of receipts) {
    for (const id of r.productIds ?? []) ids.add(id);
    if (r.productId) ids.add(r.productId);
  }
  return [...ids];
}

/**
 * Compras del cliente vistas desde un chat: las de su línea y todas. Es el ÚNICO punto
 * que decide «ya compró» por línea. El interruptor del negocio solo se consulta cuando
 * el cliente tiene más de un chat (un negocio sin líneas extra no paga esa consulta).
 */
export async function loadChatPurchases(
  companyId: string,
  customerId: string,
  conversationId: string,
  liveState?: { approvedReceiptIds?: string[] } | null,
): Promise<ChatPurchases> {
  const [all, chats] = await Promise.all([
    prisma.paymentReceipt.findMany({
      where: { companyId, customerId, status: "APROBADO" },
      select: { id: true, validatedAt: true, createdAt: true, conversationId: true, productId: true, productIds: true },
    }),
    prisma.conversation.findMany({ where: { companyId, customerId }, select: { id: true, createdAt: true, state: true } }),
  ]);
  if (!all.length) return { mine: [], all: [], split: false };
  const self = chats.find((c) => c.id === conversationId);
  const others = chats.filter((c) => c.id !== conversationId);
  const shared = others.length > 0 ? await linePurchasesShared(companyId) : false;
  const mine = receiptsOfChat({
    receipts: all,
    conversationId,
    // El estado en memoria del turno manda: puede traer un pago recién aprobado aún sin guardar.
    recordedIds: liveState ? recordedOf(liveState) : recordedOf(self?.state),
    otherChatsRecordedIds: others.flatMap((c) => recordedOf(c.state)),
    chatCreatedAt: self?.createdAt ?? null,
    hasOtherChats: others.length > 0,
    otherChatsCreatedAt: others.map((c) => c.createdAt),
    shared,
  });
  return { mine, all, split: others.length > 0 && !shared };
}

/**
 * ¿Dónde compró el cliente ESTE producto, visto desde un chat? Puro.
 * - "here": en este chat (o el negocio comparte las compras): la entrega le corresponde.
 * - "otherLine": solo por otra línea: aquí es un cliente nuevo.
 * - "none": no hay ninguna compra registrada de ese producto.
 */
export function productLineStatus(p: Pick<ChatPurchases, "mine" | "all" | "split">, productId: string): "here" | "otherLine" | "none" {
  if (productIdsOf(p.mine).includes(productId)) return "here";
  if (p.split && productIdsOf(p.all).includes(productId)) return "otherLine";
  return "none";
}

/** ¿El negocio comparte las compras entre sus líneas? (interruptor, apagado por defecto). */
export async function linePurchasesShared(companyId: string): Promise<boolean> {
  const cfg = await prisma.agentConfig.findUnique({ where: { companyId }, select: { shareLinePurchases: true } });
  return cfg?.shareLinePurchases === true;
}

/** Id del pago aprobado de este chat (null = el chat no tiene ninguno). */
export async function findChatApprovedReceiptId(companyId: string, customerId: string, conversationId: string, liveState?: { approvedReceiptIds?: string[] } | null): Promise<string | null> {
  const { mine } = await loadChatPurchases(companyId, customerId, conversationId, liveState);
  if (!mine.length) return null;
  return mine.reduce((best, r) => (when(r) > when(best) ? r : best)).id;
}

/**
 * Guarda en el pago el chat al que pertenece. Solo si está vacío: un pago no cambia de
 * chat. Nunca lanza (es un dato de apoyo, no debe frenar una aprobación ni una entrega).
 */
export async function stampReceiptChat(companyId: string, receiptId: string | null | undefined, conversationId: string | null | undefined): Promise<void> {
  if (!receiptId || !conversationId) return;
  try {
    await prisma.paymentReceipt.updateMany({ where: { id: receiptId, companyId, conversationId: null }, data: { conversationId } });
  } catch (err) {
    console.warn("[receipts] no se pudo guardar el chat del pago:", err instanceof Error ? err.message : err);
  }
}

/**
 * ¿El bot atiende en este chat a un número de la lista de atención humana? Sí cuando el
 * cliente está en la lista por una compra hecha en OTRA línea: aquí es un lead nuevo.
 * Un número puesto a mano (sin compras) sigue sin bot en todas las líneas. Puro.
 */
export function mutedOnlyByOtherLine(input: {
  /** Pagos aprobados del cliente en cualquier línea. */
  totalPurchases: number;
  /** Pagos aprobados que cuentan para este chat. */
  chatPurchases: number;
  /** El cliente tiene chat en más de una línea y el negocio no comparte las compras. */
  split: boolean;
  /** Este chat quedó en atención humana por una venta hecha en él. */
  saleMutedHere: boolean;
  /** El chat está derivado a un asesor (HUMAN[...]). */
  humanTag: boolean;
  /** Un asesor escribió hace poco en este chat. */
  advisorRecent: boolean;
}): boolean {
  if (!input.split || input.humanTag || input.advisorRecent || input.saleMutedHere) return false;
  return input.totalPurchases > 0 && input.chatPurchases === 0;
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
