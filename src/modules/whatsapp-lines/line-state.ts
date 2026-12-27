/**
 * Estado de envío de una línea de WhatsApp (la principal o una adicional) y reglas de
 * los recordatorios cuando una línea cae y cuando vuelve. Lo puro vive aquí para poder
 * probarlo sin base de datos.
 *
 * - Línea caída: los recordatorios ESPERAN (no se marcan fallidos) y no nacen series nuevas.
 * - Al volver: se descartan los que vencieron durante la caída, y por 24 h la línea
 *   sale con un tope por hora reducido y en orden de prioridad.
 */

import { prisma } from "../../lib/prisma";
import { companyHasLines, getLine, type LineRow } from "./lines.core";

/** Motivo visible en «Programados» mientras el recordatorio espera. */
export const HOLD_REASON_DOWN = "línea desconectada";
export const HOLD_REASON_OFF = "línea apagada";
/** Cuánto dura el ritmo reducido tras reconectar. */
export const RECONNECT_WINDOW_MS = 24 * 60 * 60_000;
export const RECONNECT_MAX_PER_HOUR_DEFAULT = 10;

export type MainHealth = {
  provider: string;
  connected: boolean;
  downSince: Date | null;
  reconnectedAt: Date | null;
  reconnectMaxPerHour: number;
};

export type LineSendState = "ok" | "down" | "off";

/** ¿Es un motivo de espera por línea (y no un motivo de fallo o cancelación)? Puro. */
export function isHoldReason(reason: string | null | undefined): boolean {
  return reason === HOLD_REASON_DOWN || reason === HOLD_REASON_OFF;
}

/**
 * ¿Puede enviar ahora la línea de un chat? `lineId` null = la principal. La principal
 * solo se considera caída con SMS Tools y estado guardado «desconectada»; sin datos se
 * asume que envía, como siempre. Puro.
 */
export function lineSendState(lineId: string | null, line: LineRow | null, main: MainHealth | null): LineSendState {
  if (lineId) {
    if (!line || !line.isActive || !line.account || line.archivedAt) return "off";
    return line.connected ? "ok" : "down";
  }
  if (!main || main.provider !== "SMSTOOLS") return "ok";
  return main.connected ? "ok" : "down";
}

/** El gateway rechazó el envío porque la cuenta de WhatsApp está desconectada. Puro. */
export function isDisconnectedError(message: string | null | undefined): boolean {
  return /account is disconnected|whatsapp.*disconnected|cuenta.*desconectad/i.test(message ?? "");
}

/** ¿La línea está en sus primeras 24 h tras reconectar? Puro. */
export function inReconnectWindow(reconnectedAt: Date | null | undefined, now: Date): boolean {
  if (!reconnectedAt) return false;
  const since = now.getTime() - reconnectedAt.getTime();
  return since >= 0 && since < RECONNECT_WINDOW_MS;
}

/** Tope por hora de una línea: el normal, o el reducido si acaba de reconectar. Puro. */
export function hourlyCap(normal: number, reconnectMax: number, reconnectedAt: Date | null | undefined, now: Date): number {
  if (!inReconnectWindow(reconnectedAt, now)) return normal;
  return Math.max(1, Math.min(normal, reconnectMax));
}

export type ReminderKind = {
  type: string;
  postponed: boolean;
  manual: boolean;
};

const FOLLOWUP_TYPES = ["ABANDONED_CART", "LEFT_ON_READ", "WEB_CART"];
const INTERNAL_TYPES = ["FLOW_TIMEOUT", "PAYMENT_RECHECK"];

/** Tipos de serie automática: no nacen mientras la línea del chat está caída. Puro. */
export function isAutoSeries(kind: ReminderKind): boolean {
  return FOLLOWUP_TYPES.includes(kind.type) && !kind.postponed && !kind.manual;
}

/**
 * ¿Venció durante la caída? Solo mira recordatorios cuya hora ORIGINAL es anterior a la
 * reconexión (los que la caída retuvo). El atraso se mide contra esa hora original, nunca
 * contra `sendAt`, que se fue corriendo mientras esperaba.
 * - Seguimiento automático (carrito, dejado en visto, carrito web): más de `maxLateMs` (12 h).
 * - Pedido por el cliente («escríbeme el sábado») o puesto a mano: más de `maxLateLastMs` (48 h).
 * - Citas, renovaciones e internos: no vencen aquí.
 * Devuelve el motivo de cancelación, o null si debe salir. Puro.
 */
export function outageExpiry(input: ReminderKind & { dueAtMs: number; reconnectedAt: Date | null | undefined; now: Date; maxLateMs: number; maxLateLastMs: number }): string | null {
  if (!input.reconnectedAt || input.dueAtMs >= input.reconnectedAt.getTime()) return null;
  if (INTERNAL_TYPES.includes(input.type) || input.type === "BOOKING_REMINDER" || input.type === "RENEWAL") return null;
  const lateMs = input.now.getTime() - input.dueAtMs;
  const hours = (ms: number) => Math.round(ms / 3_600_000);
  if (isAutoSeries(input)) {
    return lateMs > input.maxLateMs ? `venció durante la caída de la línea: más de ${hours(input.maxLateMs)} h de atraso` : null;
  }
  return lateMs > input.maxLateLastMs ? `venció durante la caída de la línea: más de ${hours(input.maxLateLastMs)} h de atraso` : null;
}

/**
 * Grupo de salida con el ritmo reducido: 0 internos, citas y renovaciones; 1 lo que pidió
 * el cliente o puso el dueño a mano; 2 carrito abandonado, carrito web y el resto;
 * 3 «dejado en visto». Puro.
 */
export function reconnectRank(kind: ReminderKind): number {
  if (INTERNAL_TYPES.includes(kind.type) || kind.type === "BOOKING_REMINDER" || kind.type === "RENEWAL") return 0;
  if (kind.postponed || kind.manual) return 1;
  if (kind.type === "LEFT_ON_READ") return 3;
  return 2;
}

/**
 * Orden de salida con el ritmo reducido: por grupo; lo pedido por el cliente del más
 * antiguo al más nuevo (su promesa vence primero); carritos y «dejado en visto» del más
 * RECIENTE al más viejo (el lead más fresco es el que más vale). Puro.
 */
export function compareReconnect(a: ReminderKind & { dueAtMs: number }, b: ReminderKind & { dueAtMs: number }): number {
  const ra = reconnectRank(a);
  const rb = reconnectRank(b);
  if (ra !== rb) return ra - rb;
  return ra <= 1 ? a.dueAtMs - b.dueAtMs : b.dueAtMs - a.dueAtMs;
}

// ───────── lectura (con memoria corta) ─────────

const TTL_MS = 30_000;
const mainCache = new Map<string, { at: number; value: MainHealth | null }>();

/** Salud guardada de la línea principal de un negocio. null = sin WhatsApp configurado. */
export async function loadMainHealth(companyId: string): Promise<MainHealth | null> {
  const hit = mainCache.get(companyId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const row = await prisma.whatsappConfig
    .findUnique({ where: { companyId }, select: { provider: true, connected: true, downSince: true, reconnectedAt: true, reconnectMaxPerHour: true } })
    .catch(() => null);
  const value: MainHealth | null = row ? { ...row, provider: String(row.provider) } : null;
  mainCache.set(companyId, { at: Date.now(), value });
  return value;
}

export function invalidateMainHealth(companyId?: string): void {
  if (companyId) mainCache.delete(companyId);
  else mainCache.clear();
}

/** Estado de envío de la línea de un chat. Sin chat (o negocio sin líneas) = la principal. */
export async function sendStateOfChat(companyId: string, conversationId: string | null | undefined): Promise<LineSendState> {
  let lineId: string | null = null;
  if (conversationId && (await companyHasLines(companyId))) {
    const c = await prisma.conversation.findUnique({ where: { id: conversationId }, select: { lineId: true } });
    lineId = c?.lineId ?? null;
  }
  if (lineId) return lineSendState(lineId, await getLine(companyId, lineId), null);
  return lineSendState(null, null, await loadMainHealth(companyId));
}
