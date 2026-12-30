/**
 * Campañas en negocios con varias líneas de WhatsApp: por qué línea sale cada contacto.
 *
 * Regla: un contacto sale SIEMPRE por la línea de su chat (el más reciente si tiene
 * varios). Sin chat en ninguna línea no se envía, y nunca se crea un chat para enviar:
 * así ningún cliente recibe un mensaje desde un número al que no escribió.
 *
 * Un negocio sin líneas adicionales no pasa por aquí: sus campañas siguen como siempre.
 */

import { prisma } from "../../lib/prisma";
import { lineChannel, waChannelWhere } from "../../lib/wa-channel";
import { companyHasLines, lineCanSend, listLines, MAIN_LINE_LABEL, type LineRow } from "../whatsapp-lines/lines.core";
import { lineSendState, loadMainHealth, type LineSendState, type MainHealth } from "../whatsapp-lines/line-state";
import { generalMaxPerHour, lineHourCap, lineHourUsage } from "../whatsapp-lines/line-pace";

export const SKIP_NO_CHAT = "Omitido: sin chat en ninguna línea";
export function skipLineOff(label: string | null | undefined): string {
  return `Omitido: línea ${label?.trim() || "quitada"} apagada`;
}

/** Clave de una línea en mapas y respuestas: el id, o "main" para la principal. */
export const MAIN_KEY = "main";
export function lineKey(lineId: string | null | undefined): string {
  return lineId || MAIN_KEY;
}

export type ChatRow = { id: string; lineId: string | null; digits: string; lastMessageAt: Date | null };

export type RecipientLine = {
  /** Chat por el que sale. null = no se envía. */
  conversationId: string | null;
  lineId: string | null;
  /** Motivo por el que no se envía, o null si sale. */
  skip: string | null;
};

function digitsOf(phone: string | null | undefined): string {
  return String(phone ?? "").replace(/\D/g, "");
}

/**
 * Chat por el que sale cada teléfono: el más reciente entre los de una línea que puede
 * enviar (la principal siempre cuenta). Si solo tiene chats en líneas apagadas o
 * quitadas, se omite con ese motivo; sin chats, «sin chat en ninguna línea». Puro.
 */
export function pickRecipientLines(phones: string[], chats: ChatRow[], lines: LineRow[]): RecipientLine[] {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const byDigits = new Map<string, ChatRow[]>();
  for (const c of chats) {
    const list = byDigits.get(c.digits);
    if (list) list.push(c);
    else byDigits.set(c.digits, [c]);
  }
  const recent = (a: ChatRow, b: ChatRow) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0);
  return phones.map((phone) => {
    const own = [...(byDigits.get(digitsOf(phone)) ?? [])].sort(recent);
    if (!own.length) return { conversationId: null, lineId: null, skip: SKIP_NO_CHAT };
    const usable = own.find((c) => !c.lineId || lineCanSend(byId.get(c.lineId)));
    if (usable) return { conversationId: usable.id, lineId: usable.lineId, skip: null };
    return { conversationId: null, lineId: own[0].lineId, skip: skipLineOff(byId.get(own[0].lineId as string)?.label) };
  });
}

/**
 * Línea y chat de cada destinatario. Devuelve null cuando el negocio no usa líneas
 * adicionales (ahí la campaña sigue por el camino de siempre).
 */
export async function resolveAudienceLines(companyId: string, phones: string[]): Promise<RecipientLine[] | null> {
  if (!(await companyHasLines(companyId))) return null;
  const lines = await listLines(companyId);
  const wanted = [...new Set(phones.map((p) => `+${digitsOf(p)}`).filter((p) => p.length > 1))];
  const rows = wanted.length
    ? await prisma.conversation.findMany({
        where: { companyId, channel: waChannelWhere(), customer: { phone: { in: wanted } } },
        select: { id: true, lineId: true, lastMessageAt: true, customer: { select: { phone: true } } },
      })
    : [];
  const chats: ChatRow[] = rows.map((r) => ({ id: r.id, lineId: r.lineId, digits: digitsOf(r.customer.phone), lastMessageAt: r.lastMessageAt }));
  return pickRecipientLines(phones, chats, lines);
}

/** Chat del teléfono en UNA línea concreta (sin crear nada). Para la prueba. */
export async function findChatOnLine(companyId: string, phone: string, lineId: string | null) {
  const digits = digitsOf(phone);
  if (!digits) return null;
  return prisma.conversation.findFirst({
    where: { companyId, channel: lineChannel(lineId), customer: { phone: `+${digits}` } },
    select: { id: true, customerId: true, lineId: true, state: true },
  });
}

/** Chat guardado de un destinatario (sin crear nada). */
export async function loadRecipientChat(companyId: string, conversationId: string) {
  return prisma.conversation.findFirst({
    where: { id: conversationId, companyId, channel: waChannelWhere() },
    select: { id: true, customerId: true, lineId: true, state: true },
  });
}

export type LineSplitRow = {
  /** Id de la línea adicional, o null para la principal. */
  lineId: string | null;
  nombre: string;
  telefono: string | null;
  contactos: number;
  estado: LineSendState;
  /** Tope por hora vigente de la línea y cuánto lleva usado en la última hora. */
  topePorHora: number | null;
  usadosUltimaHora: number | null;
};

export type LineSplit = {
  lineas: LineSplitRow[];
  /** Contactos sin chat en ninguna línea: no se envían. */
  sinLinea: number;
  /** Contactos cuyo chat es de una línea apagada o quitada: no se envían. */
  lineaApagada: number;
  /** Línea con más contactos (para la prueba). undefined = ningún contacto sale. */
  mayoritaria: string | null | undefined;
};

/**
 * Reparto de una audiencia por línea. Siempre incluye la principal y las líneas que
 * pueden enviar, aunque tengan 0 contactos. Puro.
 */
export function summarizeLines(
  resolved: RecipientLine[],
  lines: LineRow[],
  main: MainHealth | null,
  pace: Map<string, { cap: number; used: number }> = new Map(),
): LineSplit {
  const counts = new Map<string, number>();
  let sinLinea = 0;
  let lineaApagada = 0;
  for (const r of resolved) {
    if (r.skip === SKIP_NO_CHAT) sinLinea++;
    else if (r.skip) lineaApagada++;
    else counts.set(lineKey(r.lineId), (counts.get(lineKey(r.lineId)) ?? 0) + 1);
  }
  const row = (lineId: string | null, line: LineRow | null): LineSplitRow => {
    const p = pace.get(lineKey(lineId));
    return {
      lineId,
      nombre: line?.label ?? MAIN_LINE_LABEL,
      telefono: line?.phone ?? null,
      contactos: counts.get(lineKey(lineId)) ?? 0,
      estado: lineSendState(lineId, line, main),
      topePorHora: p?.cap ?? null,
      usadosUltimaHora: p?.used ?? null,
    };
  };
  const lineas = [...lines.filter((l) => lineCanSend(l)).map((l) => row(l.id, l)), row(null, null)];
  const top = [...lineas].filter((l) => l.contactos > 0).sort((a, b) => b.contactos - a.contactos)[0];
  return { lineas, sinLinea, lineaApagada, mayoritaria: top ? top.lineId : undefined };
}

/** Reparto por línea de una lista de teléfonos, con estado y tope. null = negocio sin líneas. */
export async function audienceLineSplit(companyId: string, phones: string[]): Promise<LineSplit | null> {
  const resolved = await resolveAudienceLines(companyId, phones);
  if (!resolved) return null;
  const [lines, main, general] = await Promise.all([listLines(companyId), loadMainHealth(companyId), generalMaxPerHour(companyId)]);
  const now = new Date();
  const pace = new Map<string, { cap: number; used: number }>();
  for (const lineId of [...lines.filter((l) => lineCanSend(l)).map((l) => l.id as string | null), null]) {
    const [cap, usage] = await Promise.all([lineHourCap(companyId, lineId, now, general), lineHourUsage(companyId, lineId, now)]);
    pace.set(lineKey(lineId), { cap, used: usage.sent });
  }
  return summarizeLines(resolved, lines, main, pace);
}

/** Reparto por línea en palabras del dueño, para el Copiloto y el MCP. Puro. */
export function describeLineSplit(split: LineSplit) {
  const estado = { ok: "conectada", down: "desconectada", off: "apagada" } as const;
  const waiting = split.lineas.filter((l) => l.contactos > 0 && l.estado === "down").map((l) => l.nombre);
  const full = split.lineas.filter((l) => l.contactos > 0 && l.estado === "ok" && l.topePorHora !== null && (l.usadosUltimaHora ?? 0) >= l.topePorHora).map((l) => l.nombre);
  const notes = [
    "Cada contacto sale por la línea de su chat y respeta el tope por hora de esa línea (compartido con los recordatorios).",
    split.sinLinea ? `${split.sinLinea} no tienen chat en ninguna línea: no se les envía ni se crea un chat.` : "",
    split.lineaApagada ? `${split.lineaApagada} tienen su chat en una línea apagada o quitada: no se les envía.` : "",
    waiting.length ? `Línea desconectada (${waiting.join(", ")}): sus contactos esperan hasta que se reconecte.` : "",
    full.length ? `Línea en su tope de esta hora (${full.join(", ")}): sus contactos saldrán a medida que se liberen huecos.` : "",
  ].filter(Boolean);
  return {
    porLinea: split.lineas.map((l) => ({
      linea: l.nombre,
      telefono: l.telefono,
      contactos: l.contactos,
      estado: estado[l.estado],
      topePorHora: l.topePorHora,
      usadosUltimaHora: l.usadosUltimaHora,
    })),
    sinLinea: split.sinLinea,
    lineaApagada: split.lineaApagada,
    notaLineas: notes.join(" "),
  };
}
