// Recompra en un chat ya cerrado.
// Cada cliente tiene UN solo chat para siempre y la etapa de la venta vive en su estado.
// Caso real (Pack Digital, 17-dic-2026): compró el 7-dic, el chat quedó en ENTREGADO; el
// 17-dic pagó otro pack y validar_pago respondió «tu pago ya está confirmado» sin buscar
// ningún comprobante, y entregar_producto devolvió éxito siete veces sin enviar nada.
// Aquí vive la regla: una captura NUEVA en un chat pagado/entregado abre una compra nueva.
// Funciones puras (sin base de datos) para poder probarlas.

export type ReceiptRead = {
  amountText?: string | null;
  time?: string | null;
  operationNumber?: string | null;
  securityCode?: string | null;
  mediaUrl?: string | null;
  at?: string;
} | null | undefined;

type RepurchaseState = {
  status?: string | null;
  selectedProductId?: string | null;
  purchasedProductIds?: string[];
  lastReceipt?: ReceiptRead;
  paymentAttempts?: number;
  lastValidationAsk?: unknown;
  pendingRecheckAt?: string | null;
  /** `at` de la captura que reabrió la venta (compra nueva en un chat ya cerrado). */
  saleReopenedAt?: string | null;
  /** `at` de la captura que reabrió la venta SIN poder saber qué producto pagó. */
  repurchaseUnknownAt?: string | null;
  /** Última entrega real hecha en este chat. */
  lastDeliveryAt?: string | null;
  /** Llamadas a entregar_producto que no enviaron nada desde la última entrega real. */
  emptyDeliveries?: { count: number; since: string } | null;
};

const norm = (v?: string | null) => (v ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** ¿La captura trae algún dato de pago leído? */
export function receiptHasData(r: ReceiptRead): boolean {
  return !!(r && (r.amountText || r.securityCode || r.operationNumber));
}

/** ¿Las dos lecturas son la MISMA captura (el cliente reenvió el comprobante ya usado)? */
export function sameReceipt(a: ReceiptRead, b: ReceiptRead): boolean {
  if (!a || !b) return false;
  const opA = norm(a.operationNumber);
  if (opA && opA === norm(b.operationNumber)) return true;
  const timeA = norm(a.time);
  const sameTime = !!timeA && timeA === norm(b.time);
  const codeA = norm(a.securityCode);
  if (codeA && codeA === norm(b.securityCode)) {
    // El código tiene 3 dígitos: con la hora leída en ambas, debe coincidir también.
    return timeA && norm(b.time) ? sameTime : true;
  }
  const amountA = norm(a.amountText);
  return !!amountA && amountA === norm(b.amountText) && sameTime;
}

export type ReopenResult = "no" | "reopened" | "unknown";

/**
 * Llega una captura con el chat en PAGADO/ENTREGADO. Si es una captura nueva, la venta
 * se reabre (ESPERANDO_PAGO) para que la validación corra como en cualquier compra.
 * - "reopened": se sabe qué producto paga (carrito, o el producto en foco aún no comprado).
 * - "unknown": no se puede saber (p. ej. el foco es un producto que ya compró): se reabre
 *   igual, pero validar_pago lo pasa a un asesor en vez de confirmar a ciegas.
 * - "no": no aplica (chat abierto, captura sin datos o la misma captura de antes).
 * `prev` es la lectura anterior, antes de pisarla con la nueva (ya puesta en state.lastReceipt).
 */
export function reopenSaleForNewReceipt(state: RepurchaseState, prev: ReceiptRead, cartProductIds: string[] = []): ReopenResult {
  const status = state.status ?? "";
  if (status !== "PAGADO" && status !== "ENTREGADO") return "no";
  const fresh = state.lastReceipt;
  if (!receiptHasData(fresh) || !fresh?.at) return "no";
  if (sameReceipt(prev, fresh)) return "no";

  const purchased = Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [];
  const candidates = cartProductIds.length ? cartProductIds : state.selectedProductId ? [state.selectedProductId] : [];
  const known = candidates.length > 0 && candidates.every((id) => !purchased.includes(id));

  state.status = "ESPERANDO_PAGO";
  state.paymentAttempts = 0;
  state.lastValidationAsk = null;
  state.pendingRecheckAt = null;
  state.saleReopenedAt = fresh.at;
  state.repurchaseUnknownAt = known ? null : fresh.at;
  return known ? "reopened" : "unknown";
}

/** ¿validar_pago debe pasar este pago a un asesor por no saber qué producto es? */
export function repurchaseNeedsHuman(state: RepurchaseState): boolean {
  return !!state.repurchaseUnknownAt && state.repurchaseUnknownAt === state.lastReceipt?.at;
}

/** Se entregó de verdad: se anota la hora y se reinicia la cuenta de entregas vacías. */
export function noteDelivery(state: RepurchaseState, now: Date = new Date()): void {
  state.lastDeliveryAt = now.toISOString();
  state.emptyDeliveries = null;
  state.repurchaseUnknownAt = null;
}

/** Ventana en la que dos entregas vacías seguidas cuentan como el mismo reclamo. */
export const EMPTY_DELIVERY_WINDOW_MS = 60 * 60 * 1000;

/**
 * entregar_producto no envió nada (no hay venta aprobada pendiente). Devuelve cuántas van
 * dentro de la ventana; a la segunda el sistema pasa el chat a un asesor.
 */
export function noteEmptyDelivery(state: RepurchaseState, now: Date = new Date()): number {
  const prev = state.emptyDeliveries;
  const within = !!prev && now.getTime() - new Date(prev.since).getTime() < EMPTY_DELIVERY_WINDOW_MS;
  const next = within ? { count: prev!.count + 1, since: prev!.since } : { count: 1, since: now.toISOString() };
  state.emptyDeliveries = next;
  return next.count;
}
