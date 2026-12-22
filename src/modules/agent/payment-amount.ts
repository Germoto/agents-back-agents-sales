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
