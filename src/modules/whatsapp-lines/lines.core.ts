/**
 * Líneas adicionales de WhatsApp: lectura y resolución. Lo usan la entrada de mensajes,
 * los envíos y los recordatorios.
 *
 * Regla de oro: un negocio sin líneas adicionales no debe notar que esto existe. Todo
 * punto que consulte líneas pregunta primero `companyHasLines`, que para esos negocios
 * responde false desde memoria, y sigue por el código de siempre.
 */

import { prisma } from "../../lib/prisma";
import { WA_CHANNEL, isWhatsappChannel, lineChannel, lineIdOfChannel } from "../../lib/wa-channel";

export type LineRow = {
  id: string;
  companyId: string;
  label: string;
  account: string | null;
  phone: string | null;
  isActive: boolean;
  connected: boolean;
  maxPerHour: number | null;
  /** Última vez que volvió de una caída avisada (ritmo reducido por 24 h). */
  reconnectedAt?: Date | null;
  /** Número propio de avisos al dueño (solo dígitos). null = el del negocio. */
  notifyPhone?: string | null;
  /** Línea quitada que se conserva por sus chats: no envía ni recibe. */
  archivedAt: Date | null;
};

const LINE_SELECT = { id: true, companyId: true, label: true, account: true, phone: true, isActive: true, connected: true, maxPerHour: true, reconnectedAt: true, notifyPhone: true, archivedAt: true } as const;

/** Cuánto vive en memoria la lista de líneas de un negocio. */
const CACHE_TTL_MS = 60_000;

type Entry = { lines: LineRow[]; quota: number; at: number };
const byCompany = new Map<string, Entry>();
let anyLineAt = 0;
let anyLine = false;

/** Solo dígitos. Puro. */
export function digitsOf(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "");
}

/**
 * Igualdad segura de teléfonos: exacta, o con un hueco de código de país (1 a 3 dígitos)
 * sobre un núcleo de 9 o más. Mismo criterio que la verificación de sesión del agente,
 * para que un número ajeno con sufijo parecido no se cuele. Puro.
 */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const da = digitsOf(a);
  const db = digitsOf(b);
  if (!da || !db) return false;
  if (da === db) return true;
  const [short, long] = da.length <= db.length ? [da, db] : [db, da];
  const gap = long.length - short.length;
  return gap >= 1 && gap <= 3 && short.length >= 9 && long.endsWith(short);
}

/**
 * Línea de una lista que corresponde a un mensaje entrante: primero por la cuenta del
 * proveedor (si vino), luego por el número receptor. Solo líneas activas y ya vinculadas. Puro.
 */
export function matchLine(lines: LineRow[], inbound: { account?: string | null; businessPhone?: string | null }): LineRow | null {
  const usable = lines.filter((l) => l.isActive && l.account && !l.archivedAt);
  if (inbound.account) {
    const byAccount = usable.find((l) => l.account === inbound.account);
    if (byAccount) return byAccount;
  }
  if (inbound.businessPhone) {
    const byPhone = usable.find((l) => samePhone(l.phone, inbound.businessPhone));
    if (byPhone) return byPhone;
  }
  return null;
}

async function load(companyId: string): Promise<Entry> {
  const cached = byCompany.get(companyId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached;
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { extraWhatsappLines: true } });
  const quota = company?.extraWhatsappLines ?? 0;
  // Con cupo 0 la función está apagada: ni siquiera se consultan las líneas.
  const lines = quota > 0 ? await prisma.whatsappLine.findMany({ where: { companyId }, select: LINE_SELECT, orderBy: { createdAt: "asc" } }) : [];
  const entry = { lines, quota, at: Date.now() };
  byCompany.set(companyId, entry);
  return entry;
}

/** Líneas adicionales del negocio (todas, activas o no). Vacío si tiene el cupo en 0. */
export async function listLines(companyId: string): Promise<LineRow[]> {
  return (await load(companyId)).lines;
}

/** Cupo de líneas adicionales que la plataforma le dio al negocio. */
export async function lineQuota(companyId: string): Promise<number> {
  return (await load(companyId)).quota;
}

/**
 * ¿El negocio usa líneas adicionales? Es la pregunta que hace cada punto del sistema
 * antes de salirse del camino de siempre.
 */
export async function companyHasLines(companyId: string): Promise<boolean> {
  return (await load(companyId)).lines.length > 0;
}

/** ¿La línea puede enviar ahora? Activa, vinculada y no archivada. Puro. */
export function lineCanSend(line: LineRow | null | undefined): boolean {
  return !!line && line.isActive && !!line.account && !line.archivedAt;
}

/**
 * Canales de chat del negocio para filtrar listas: WhatsApp (principal y líneas) y chat
 * web. Para un negocio sin líneas adicionales es exactamente ["whatsapp", "web"], la
 * misma lista fija que se usaba antes.
 */
export async function chatChannelsOf(companyId: string): Promise<string[]> {
  const lines = (await load(companyId)).lines;
  return [WA_CHANNEL, "web", ...lines.map((l) => lineChannel(l.id))];
}

/** Una línea del negocio por id (null si no existe o es de otro negocio). */
export async function getLine(companyId: string, lineId: string | null | undefined): Promise<LineRow | null> {
  if (!lineId) return null;
  return (await load(companyId)).lines.find((l) => l.id === lineId) ?? null;
}

/** Nombre de la línea principal en textos e integraciones. */
export const MAIN_LINE_LABEL = "Principal";

/**
 * Nombre y número de la línea de un chat, para integraciones y avisos. null cuando el
 * negocio no usa líneas adicionales o el chat no es de WhatsApp: ahí no hay nada que decir.
 */
export async function lineInfoOfChannel(companyId: string, channel: string | null | undefined): Promise<{ label: string; phone: string | null } | null> {
  if (!isWhatsappChannel(channel) || !(await companyHasLines(companyId))) return null;
  const lineId = lineIdOfChannel(channel);
  if (!lineId) return { label: MAIN_LINE_LABEL, phone: null };
  const line = await getLine(companyId, lineId);
  return { label: line?.label ?? "Línea quitada", phone: line?.phone ?? null };
}

/**
 * Línea que nombra un sistema externo o el Copiloto: por id, por nombre (sin distinguir
 * mayúsculas) o «principal». Devuelve el canal del chat, o null si no existe. Puro.
 */
export function channelForLineRef(lines: LineRow[], ref: string): string | null {
  const wanted = ref.trim().toLowerCase();
  if (!wanted) return null;
  if (wanted === "principal" || wanted === "main") return WA_CHANNEL;
  const line = lines.find((l) => !l.archivedAt && (l.id === wanted || l.label.trim().toLowerCase() === wanted));
  return line ? lineChannel(line.id) : null;
}

/**
 * ¿Existe alguna línea adicional en toda la plataforma? Atajo para la entrada de
 * mensajes: mientras nadie use líneas, un mensaje que no es de ninguna cuenta principal
 * se descarta como siempre, sin consultar la tabla.
 */
export async function platformHasLines(): Promise<boolean> {
  if (Date.now() - anyLineAt < CACHE_TTL_MS) return anyLine;
  anyLine = (await prisma.whatsappLine.count({ where: { isActive: true, archivedAt: null, account: { not: null } } })) > 0;
  anyLineAt = Date.now();
  return anyLine;
}

/**
 * Línea (y negocio) a la que llegó un mensaje, buscando en toda la plataforma. Solo
 * devuelve líneas activas de negocios activos con cupo. null = no es de ninguna línea.
 */
export async function findLineForInbound(inbound: { account?: string | null; businessPhone?: string | null }): Promise<LineRow | null> {
  if (!inbound.account && !inbound.businessPhone) return null;
  if (!(await platformHasLines())) return null;
  const phone = digitsOf(inbound.businessPhone);
  const rows = await prisma.whatsappLine.findMany({
    where: {
      isActive: true,
      archivedAt: null,
      account: { not: null },
      company: { isActive: true, extraWhatsappLines: { gt: 0 } },
      OR: [
        ...(inbound.account ? [{ account: inbound.account }] : []),
        // Por número: los últimos 9 dígitos acotan la búsqueda; la igualdad segura decide.
        ...(phone.length >= 9 ? [{ phone: { endsWith: phone.slice(-9) } }] : []),
      ],
    },
    select: LINE_SELECT,
    take: 5,
  });
  return matchLine(rows, inbound);
}

/** Olvida lo guardado en memoria de un negocio (tras crear, editar o quitar una línea). */
export function invalidateLines(companyId?: string): void {
  if (companyId) byCompany.delete(companyId);
  else byCompany.clear();
  anyLineAt = 0;
}
