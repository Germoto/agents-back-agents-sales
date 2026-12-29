/**
 * Regla del monto al validar un pago del chat: se acepta lo que el cliente pagó si
 * es el precio vigente o más (con una tolerancia de redondeo). Pagar de menos no
 * se acepta aquí: ese caso lo resuelve el precio acordado o un asesor.
 * Funciones puras, sin acceso a datos.
 */

/** Diferencia hacia abajo que se perdona por redondeo. */
export const PAY_TOLERANCE = 0.1;
const EPS = 0.005;

const valid = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** El comprobante es por menos del precio vigente (fuera de la tolerancia). */
export function isUnderpaid(expected: number | null | undefined, read: number | null | undefined): boolean {
  if (!valid(expected) || !valid(read)) return false;
  return read < expected - PAY_TOLERANCE - EPS;
}

/**
 * Monto alterno con el que buscar el pago cuando no apareció por el precio vigente:
 * el que se leyó en la captura, si cubre ese precio y es distinto a él. null = no hay
 * otro monto que probar (sin captura, pago menor o monto igual).
 */
export function paidAmountToSearch(expected: number | null | undefined, read: number | null | undefined): number | null {
  if (!valid(expected) || !valid(read)) return null;
  if (isUnderpaid(expected, read)) return null;
  if (Math.abs(read - expected) < EPS) return null;
  return Math.round(read * 100) / 100;
}

/** ¿Lo pagado coincide con ese monto? (misma tolerancia de redondeo, hacia arriba y hacia abajo). */
export function sameAmount(a: number | null | undefined, b: number | null | undefined): boolean {
  return valid(a) && valid(b) && Math.abs(a - b) <= PAY_TOLERANCE + EPS;
}

/**
 * Pago de MÁS que no calza con ningún monto conocido (precio vigente, precio de lista,
 * planes del producto, total del pedido web): no se aprueba solo, lo revisa el dueño.
 * Pagar el precio de lista cuando había una oferta sigue siendo válido. Puro.
 */
export function isUnknownOverpay(expected: number | null | undefined, read: number | null | undefined, known: (number | null | undefined)[]): boolean {
  if (!valid(expected) || !valid(read)) return false;
  if (read <= expected + PAY_TOLERANCE + EPS) return false;
  return !known.some((k) => sameAmount(k, read));
}
