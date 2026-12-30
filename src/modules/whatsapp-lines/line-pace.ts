/**
 * Tope por hora de una línea de WhatsApp, compartido por todo lo que sale por ella:
 * recordatorios y campañas llevan UNA sola cuenta de la última hora por número, así
 * entre los dos nunca pasan del tope de esa línea.
 *
 * Solo aplica a negocios con líneas adicionales. `lineId` null = la línea principal.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { normalizePacing } from "../scheduler/quiet-hours";
import { getLine } from "./lines.core";
import { hourlyCap, loadMainHealth, RECONNECT_MAX_PER_HOUR_DEFAULT } from "./line-state";

const HOUR_MS = 60 * 60_000;

export type LineHourUsage = {
  /** Envíos de la última hora por esa línea (recordatorios + contactos de campaña). */
  sent: number;
  /** El más antiguo de esa hora: cuando cumple 60 min se libera un hueco. */
  oldest: Date | null;
};

/**
 * Envíos de la última hora por una línea. Un recordatorio cuenta 1 y un contacto de
 * campaña cuenta 1 (también mientras se está enviando: así el hueco queda reservado).
 */
export async function lineHourUsage(companyId: string, lineId: string | null, now: Date): Promise<LineHourUsage> {
  const hourAgo = new Date(now.getTime() - HOUR_MS);
  const chatOfLine = lineId === null ? Prisma.sql`c."lineId" IS NULL` : Prisma.sql`c."lineId" = ${lineId}::uuid`;
  const recipientOfLine = lineId === null ? Prisma.sql`r."lineId" IS NULL` : Prisma.sql`r."lineId" = ${lineId}::uuid`;
  const rows = await prisma.$queryRaw<Array<{ n: bigint; oldest: Date | null }>>(Prisma.sql`
    SELECT count(*) AS n, min(x.t) AS oldest FROM (
      SELECT s."sentAt" AS t
      FROM "ScheduledMessage" s
      LEFT JOIN "Conversation" c ON c.id = s."conversationId"
      WHERE s."companyId" = ${companyId}::uuid AND s.status = 'SENT' AND s."sentAt" >= ${hourAgo}
        AND s.type NOT IN ('FLOW_TIMEOUT', 'PAYMENT_RECHECK') AND ${chatOfLine}
      UNION ALL
      SELECT r."sentAt" AS t
      FROM "CampaignRecipient" r
      WHERE r."companyId" = ${companyId}::uuid AND r.status IN ('SENT', 'SENDING') AND r."sentAt" >= ${hourAgo}
        AND ${recipientOfLine}
    ) x`);
  const oldest = rows[0]?.oldest ?? null;
  return { sent: Number(rows[0]?.n ?? 0), oldest: oldest ? new Date(oldest) : null };
}

/** Tope por hora general del negocio (el de los recordatorios), para la línea sin tope propio. */
export async function generalMaxPerHour(companyId: string): Promise<number> {
  const cfg = await prisma.agentConfig.findUnique({ where: { companyId }, select: { followupConfig: true } }).catch(() => null);
  const followup = cfg?.followupConfig as { pacing?: unknown } | null;
  return normalizePacing(followup?.pacing, {
    minSec: env.REMINDER_PACING_MIN_SEC,
    maxSec: env.REMINDER_PACING_MAX_SEC,
    maxPerHour: env.REMINDER_MAX_PER_HOUR,
  }).maxPerHour;
}

/**
 * Tope por hora vigente de una línea: el suyo (o el general), reducido en las 24 h tras
 * reconectar. Es exactamente el mismo cálculo que usan los recordatorios.
 */
export async function lineHourCap(companyId: string, lineId: string | null, now: Date, general?: number): Promise<number> {
  const [line, main] = await Promise.all([getLine(companyId, lineId), loadMainHealth(companyId)]);
  const normal = line?.maxPerHour ?? general ?? (await generalMaxPerHour(companyId));
  const reconnectedAt = lineId ? line?.reconnectedAt ?? null : main?.reconnectedAt ?? null;
  return hourlyCap(normal, main?.reconnectMaxPerHour ?? RECONNECT_MAX_PER_HOUR_DEFAULT, reconnectedAt, now);
}

/** ¿Queda hueco en la hora? Puro. */
export function hasHourRoom(usage: LineHourUsage, cap: number): boolean {
  return usage.sent < cap;
}

/** Momento en que se libera el próximo hueco de una línea que llegó a su tope. Puro. */
export function nextHourSlot(usage: LineHourUsage, now: Date): Date {
  const free = usage.oldest ? usage.oldest.getTime() + HOUR_MS : now.getTime() + 5 * 60_000;
  return new Date(Math.max(free, now.getTime() + 60_000));
}
