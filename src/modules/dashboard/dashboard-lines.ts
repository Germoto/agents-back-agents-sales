/**
 * Dashboard por línea de WhatsApp. Solo se usa en negocios con líneas adicionales: sin
 * ellas el dashboard no llama nada de este archivo y calcula exactamente lo de siempre.
 *
 * Criterio: las ventas y los contactos son del CLIENTE, no del chat. Cada cliente cuenta
 * en la línea de su chat de WhatsApp más reciente (el mismo criterio que la tarjeta del
 * CRM). Un cliente sin chat en una línea adicional es de la principal.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { WA_CHANNEL, lineChannel } from "../../lib/wa-channel";

/** Clave de la línea principal en filtros y filas. Las adicionales usan su id. */
export const MAIN_LINE_KEY = "main";

/** Línea de cada cliente que tiene algún chat en una línea adicional (null = hoy está en la principal). */
export type CustomerLines = Map<string, string | null>;

/** Clave de línea de un cliente. Puro. */
export function lineKeyOf(lines: CustomerLines, customerId: string | null | undefined): string {
  if (!customerId) return MAIN_LINE_KEY;
  return lines.get(customerId) ?? MAIN_LINE_KEY;
}

/** Clave de línea a partir del lineId de una fila (null = principal). Puro. */
export const lineKeyOfId = (lineId: string | null | undefined): string => lineId ?? MAIN_LINE_KEY;

/** Canal de chat que corresponde a una clave de línea. Puro. */
export const channelOfLineKey = (key: string): string => (key === MAIN_LINE_KEY ? WA_CHANNEL : lineChannel(key));

/** Filtro de AdTouch.lineId para una clave de línea. Puro. */
export const touchLineWhere = (key: string): { lineId: string | null } => ({ lineId: key === MAIN_LINE_KEY ? null : key });

/**
 * Línea del chat más reciente de cada cliente que alguna vez habló por una línea
 * adicional. Los demás clientes no aparecen: son de la principal.
 */
export async function loadCustomerLines(companyId: string): Promise<CustomerLines> {
  const rows = await prisma.$queryRaw<Array<{ customerId: string; lineId: string | null }>>(Prisma.sql`
    SELECT DISTINCT ON (c."customerId") c."customerId"::text AS "customerId", c."lineId"::text AS "lineId"
    FROM "Conversation" c
    WHERE c."companyId" = ${companyId}::uuid
      AND c."channel" LIKE 'whatsapp%'
      AND c."customerId" IN (
        SELECT x."customerId" FROM "Conversation" x WHERE x."companyId" = ${companyId}::uuid AND x."lineId" IS NOT NULL
      )
    ORDER BY c."customerId", c."lastMessageAt" DESC
  `);
  return new Map(rows.map((r) => [r.customerId, r.lineId]));
}

/** Recordatorios enviados en un rango, por clave de línea (según el chat del recordatorio). */
export async function remindersByLine(companyId: string, types: string[], from: Date, to: Date): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ lineId: string | null; n: bigint }>>(Prisma.sql`
    SELECT c."lineId"::text AS "lineId", COUNT(*) AS n
    FROM "ScheduledMessage" s
    LEFT JOIN "Conversation" c ON c."id" = s."conversationId"
    WHERE s."companyId" = ${companyId}::uuid
      AND s."status"::text = 'SENT'
      AND s."type"::text IN (${Prisma.join(types)})
      AND s."sentAt" >= ${from} AND s."sentAt" <= ${to}
    GROUP BY c."lineId"
  `);
  return sumByLine(rows);
}

/** Mensajes que el negocio envió (agente y asesor) en un rango, por clave de línea. */
export async function sentByLine(companyId: string, from: Date, to: Date): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ lineId: string | null; n: bigint }>>(Prisma.sql`
    SELECT c."lineId"::text AS "lineId", COUNT(*) AS n
    FROM "ConversationMessage" m
    JOIN "Conversation" c ON c."id" = m."conversationId"
    WHERE m."companyId" = ${companyId}::uuid
      AND m."role"::text IN ('ASSISTANT', 'ADMIN')
      AND m."createdAt" >= ${from} AND m."createdAt" <= ${to}
      AND c."channel" LIKE 'whatsapp%'
    GROUP BY c."lineId"
  `);
  return sumByLine(rows);
}

function sumByLine(rows: Array<{ lineId: string | null; n: bigint }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) out.set(lineKeyOfId(r.lineId), (out.get(lineKeyOfId(r.lineId)) ?? 0) + Number(r.n));
  return out;
}

export interface LineInfo {
  id: string;
  label: string;
  phone: string | null;
  isActive: boolean;
  connected: boolean;
  linked: boolean;
  archived: boolean;
}

export interface LineRowStats {
  /** «main» o el id de la línea. */
  lineId: string;
  label: string;
  phone: string | null;
  leads: number;
  bought: number;
  conversionRate: number;
  sales: number;
  revenue: number;
  sent: number;
  /** null en la principal (su estado se ve en Canales). */
  status: "connected" | "disconnected" | "off" | "unlinked" | "archived" | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number) => Math.round(n * 10000) / 100;

/** Estado visible de una línea adicional. Puro. */
export function lineStatusOf(line: LineInfo): NonNullable<LineRowStats["status"]> {
  if (line.archived) return "archived";
  if (!line.linked) return "unlinked";
  if (!line.isActive) return "off";
  return line.connected ? "connected" : "disconnected";
}

/**
 * Filas del bloque «Por línea»: la principal primero y luego cada línea. Una línea
 * archivada solo aparece si tuvo movimiento en el periodo. Puro.
 */
export function buildLineRows(input: {
  lines: LineInfo[];
  mainPhone: string | null;
  /** Contactos nuevos del periodo: clave de línea y si ya compraron. */
  leads: Array<{ lineKey: string; bought: boolean }>;
  /** Ventas del periodo: clave de línea y monto. */
  sales: Array<{ lineKey: string; amount: number }>;
  sent: Map<string, number>;
}): LineRowStats[] {
  const acc = new Map<string, { leads: number; bought: number; sales: number; revenue: number }>();
  const at = (key: string) => {
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { leads: 0, bought: 0, sales: 0, revenue: 0 }));
    return a;
  };
  for (const l of input.leads) {
    const a = at(l.lineKey);
    a.leads += 1;
    if (l.bought) a.bought += 1;
  }
  for (const s of input.sales) {
    const a = at(s.lineKey);
    a.sales += 1;
    a.revenue += s.amount;
  }
  const row = (lineId: string, label: string, phone: string | null, status: LineRowStats["status"]): LineRowStats => {
    const a = acc.get(lineId) ?? { leads: 0, bought: 0, sales: 0, revenue: 0 };
    return {
      lineId,
      label,
      phone,
      leads: a.leads,
      bought: a.bought,
      conversionRate: a.leads > 0 ? pct(a.bought / a.leads) : 0,
      sales: a.sales,
      revenue: r2(a.revenue),
      sent: input.sent.get(lineId) ?? 0,
      status,
    };
  };
  const rows = [row(MAIN_LINE_KEY, "Principal", input.mainPhone, null)];
  for (const l of input.lines) {
    const r = row(l.id, l.label, l.phone, lineStatusOf(l));
    if (l.archived && !r.leads && !r.sales && !r.sent) continue;
    rows.push(r);
  }
  return rows;
}

/** Líneas por las que entró cada anuncio en un conjunto de clics. Puro. */
export function linesByAd(touches: Array<{ adSourceId: string | null; lineId?: string | null }>): Map<string, string[]> {
  const sets = new Map<string, Set<string>>();
  for (const t of touches) {
    if (!t.adSourceId) continue;
    const s = sets.get(t.adSourceId) ?? new Set<string>();
    s.add(lineKeyOfId(t.lineId));
    sets.set(t.adSourceId, s);
  }
  return new Map([...sets.entries()].map(([k, v]) => [k, [...v]]));
}
