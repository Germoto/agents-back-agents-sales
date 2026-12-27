/**
 * Líneas adicionales de WhatsApp: lo que hace el dueño desde el panel (ver, agregar,
 * vincular por QR, renombrar, tope por hora, activar, quitar). La línea principal no se
 * administra aquí: sigue en whatsapp-config.
 *
 * Una línea adicional es otra cuenta de SMS Tools bajo la misma clave del negocio; se
 * vincula con el mismo QR de siempre y aquí solo se registra a qué línea corresponde.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { AppError } from "../../lib/app-error";
import { smsTools, type SmsToolsAccount, type SmsToolsCredentials } from "../../lib/smstools-client";
import { digitsOf, invalidateLines, listLines, samePhone } from "./lines.core";
import { RECONNECT_MAX_PER_HOUR_DEFAULT, RECONNECT_WINDOW_MS, inReconnectWindow, invalidateMainHealth } from "./line-state";
import { linePurchasesShared } from "../agent/chat-receipt";

/** Tope por hora con el que nace una línea: un número nuevo aguanta menos que uno con meses de uso. */
export const NEW_LINE_MAX_PER_HOUR = 30;

export type LineView = {
  id: string;
  label: string;
  phone: string | null;
  /** `unique` de la cuenta en SMS Tools (para re-vincularla). null = aún sin vincular. */
  account: string | null;
  linked: boolean;
  isActive: boolean;
  connected: boolean;
  maxPerHour: number | null;
  /** Número propio de avisos al dueño (solo dígitos). null = el del negocio. */
  notifyPhone: string | null;
  chatsToday: number;
  sentToday: number;
  /** Anuncios que entraron hoy por esta línea, del que más al que menos. */
  adsToday: Array<{ title: string; leads: number }>;
};

/** ¿SMS Tools da la cuenta por conectada? Puro. */
export function isConnectedStatus(status: string | null | undefined): boolean {
  return (status ?? "").toLowerCase() === "connected";
}

/** Inicio del día de hoy en la zona horaria del negocio. Puro. */
export function startOfTodayIn(tz: string, now = new Date()): Date {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(now);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const elapsed = ((get("hour") % 24) * 3600 + get("minute") * 60 + get("second")) * 1000 + now.getMilliseconds();
    return new Date(now.getTime() - elapsed);
  } catch {
    return new Date(now.getTime() - 24 * 3600_000);
  }
}

async function requireContext(companyId: string): Promise<{ creds: SmsToolsCredentials; mainAccount: string | null; rejectCalls: boolean; quota: number; timezone: string }> {
  const [config, company] = await Promise.all([
    prisma.whatsappConfig.findUnique({ where: { companyId } }),
    prisma.company.findUnique({ where: { id: companyId }, select: { extraWhatsappLines: true, timezone: true } }),
  ]);
  const quota = company?.extraWhatsappLines ?? 0;
  if (quota <= 0) throw new AppError("Tu negocio no tiene líneas adicionales habilitadas.", 403);
  if (!config || config.provider !== "SMSTOOLS") throw new AppError("Las líneas adicionales funcionan con SMS Tools (QR).", 400);
  if (config.provisionPending || !config.secret || !config.apiUrl) throw new AppError("Tu canal de WhatsApp todavía se está preparando.", 400);
  if (!config.account) throw new AppError("Primero vincula tu número principal.", 400);
  return { creds: { apiUrl: config.apiUrl, secret: config.secret }, mainAccount: config.account, rejectCalls: config.rejectCalls, quota, timezone: company?.timezone ?? "America/Lima" };
}

/** Cupo, uso y líneas del negocio para el panel. Con cupo 0 devuelve todo vacío sin consultar más. */
export async function listLinesForPanel(
  companyId: string,
): Promise<{ quota: number; used: number; lines: LineView[]; sharePurchases: boolean; ownerNotifyPhone: string | null }> {
  const core = await listLinesCore(companyId);
  // Sin líneas no hay nada que compartir ni número de avisos que mostrar: no se consulta.
  if (!core.lines.length) return { ...core, sharePurchases: false, ownerNotifyPhone: null };
  const pay = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { notificationPhone: true } }).catch(() => null);
  return {
    ...core,
    sharePurchases: await linePurchasesShared(companyId).catch(() => false),
    /** Número de avisos del negocio: a él avisa cada línea que no tenga uno propio. */
    ownerNotifyPhone: (pay?.notificationPhone ?? "").replace(/\D/g, "") || null,
  };
}

/**
 * Ajustes comunes a las líneas del negocio: «Compartir compras entre líneas» (apagado =
 * cada línea es independiente) y el tope por hora del primer día tras reconectar. Parcial.
 */
export async function setLineSettings(companyId: string, data: { sharePurchases?: boolean; reconnectMaxPerHour?: number }): Promise<{ sharePurchases?: boolean; reconnectMaxPerHour?: number }> {
  if (data.sharePurchases !== undefined) {
    const r = await prisma.agentConfig.updateMany({ where: { companyId }, data: { shareLinePurchases: data.sharePurchases } });
    if (!r.count) throw new AppError("Configura primero el agente del negocio.", 409);
  }
  if (data.reconnectMaxPerHour !== undefined) {
    const r = await prisma.whatsappConfig.updateMany({ where: { companyId }, data: { reconnectMaxPerHour: data.reconnectMaxPerHour } });
    if (!r.count) throw new AppError("Conecta primero tu WhatsApp.", 409);
    invalidateMainHealth(companyId);
  }
  return data;
}

export type LineHealthView = {
  /** La principal solo se vigila con SMS Tools y cuenta vinculada. */
  main: { watched: boolean; connected: boolean; downSince: Date | null; reconnectedAt: Date | null; slowUntil: Date | null; held: number };
  /** Líneas adicionales caídas o recién reconectadas. */
  lines: Array<{ id: string; label: string; connected: boolean; downSince: Date | null; slowUntil: Date | null; held: number }>;
  /** Tope de recordatorios por hora en las primeras 24 h tras reconectar. */
  reconnectMaxPerHour: number;
  /** Horas de atraso tras las que un seguimiento retenido se descarta al reconectar. */
  discardAfterHours: number;
};

/** Recordatorios visibles pendientes por línea (clave "" = la principal). */
async function pendingByLine(companyId: string): Promise<Map<string, number>> {
  const rows = await prisma.$queryRaw<Array<{ lineId: string | null; n: bigint }>>(Prisma.sql`
    SELECT c."lineId" AS "lineId", count(*) AS n FROM "ScheduledMessage" s LEFT JOIN "Conversation" c ON c.id = s."conversationId"
    WHERE s."companyId" = ${companyId}::uuid AND s.status = 'PENDING' AND s.type NOT IN ('FLOW_TIMEOUT', 'PAYMENT_RECHECK')
    GROUP BY c."lineId"`);
  return new Map(rows.map((r) => [r.lineId ?? "", Number(r.n)]));
}

/** Salud de las líneas para el panel y el Copiloto: quién está caída, desde cuándo y cuántos recordatorios esperan. */
export async function lineHealthForPanel(companyId: string, now = new Date()): Promise<LineHealthView> {
  const [config, lines] = await Promise.all([
    prisma.whatsappConfig.findUnique({ where: { companyId }, select: { provider: true, account: true, isActive: true, connected: true, downSince: true, reconnectedAt: true, reconnectMaxPerHour: true } }),
    listLines(companyId),
  ]);
  const watched = !!config && config.provider === "SMSTOOLS" && config.isActive && !!config.account;
  const mainDown = watched && !config!.connected;
  const slowUntil = (at: Date | null | undefined) => (inReconnectWindow(at, now) ? new Date(at!.getTime() + RECONNECT_WINDOW_MS) : null);
  const shown = lines.filter((l) => !l.archivedAt && l.isActive && l.account && (!l.connected || inReconnectWindow(l.reconnectedAt, now)));
  const pending = mainDown || shown.some((l) => !l.connected) ? await pendingByLine(companyId).catch(() => new Map<string, number>()) : new Map<string, number>();
  const downSinceOf = shown.length
    ? new Map((await prisma.whatsappLine.findMany({ where: { id: { in: shown.map((l) => l.id) } }, select: { id: true, downSince: true } })).map((r) => [r.id, r.downSince]))
    : new Map<string, Date | null>();
  return {
    main: {
      watched,
      connected: !mainDown,
      downSince: mainDown ? config!.downSince : null,
      reconnectedAt: watched ? config!.reconnectedAt : null,
      slowUntil: watched ? slowUntil(config!.reconnectedAt) : null,
      held: mainDown ? pending.get("") ?? 0 : 0,
    },
    lines: shown.map((l) => ({ id: l.id, label: l.label, connected: l.connected, downSince: downSinceOf.get(l.id) ?? null, slowUntil: slowUntil(l.reconnectedAt), held: l.connected ? 0 : pending.get(l.id) ?? 0 })),
    reconnectMaxPerHour: config?.reconnectMaxPerHour ?? RECONNECT_MAX_PER_HOUR_DEFAULT,
    discardAfterHours: env.REMINDER_MAX_LATE_HOURS,
  };
}

async function listLinesCore(companyId: string): Promise<{ quota: number; used: number; lines: LineView[] }> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { extraWhatsappLines: true, timezone: true } });
  const quota = company?.extraWhatsappLines ?? 0;
  if (quota <= 0) return { quota: 0, used: 0, lines: [] };
  const rows = await prisma.whatsappLine.findMany({ where: { companyId, archivedAt: null }, orderBy: { createdAt: "asc" } });
  if (!rows.length) return { quota, used: 0, lines: [] };
  const since = startOfTodayIn(company?.timezone ?? "America/Lima");
  const ids = rows.map((r) => r.id);
  const [chats, sent] = await Promise.all([
    prisma.conversation.groupBy({ by: ["lineId"], where: { companyId, lineId: { in: ids }, lastMessageAt: { gte: since } }, _count: { _all: true } }),
    prisma.conversationMessage.groupBy({
      by: ["conversationId"],
      where: { companyId, role: { in: ["ASSISTANT", "ADMIN"] }, createdAt: { gte: since }, conversation: { lineId: { in: ids } } },
      _count: { _all: true },
    }),
  ]);
  const convoLine = sent.length
    ? new Map((await prisma.conversation.findMany({ where: { id: { in: sent.map((s) => s.conversationId).filter((x): x is string => !!x) } }, select: { id: true, lineId: true } })).map((c) => [c.id, c.lineId]))
    : new Map<string, string | null>();
  const sentByLine = new Map<string, number>();
  for (const s of sent) {
    const lineId = s.conversationId ? convoLine.get(s.conversationId) : null;
    if (lineId) sentByLine.set(lineId, (sentByLine.get(lineId) ?? 0) + s._count._all);
  }
  const chatsByLine = new Map(chats.map((c) => [c.lineId, c._count._all]));
  const adsByLine = await adsByLineSince(companyId, ids, since);
  return {
    quota,
    used: rows.length,
    lines: rows.map((r) => ({
      id: r.id,
      label: r.label,
      phone: r.phone,
      account: r.account,
      linked: !!r.account,
      isActive: r.isActive,
      connected: r.connected,
      maxPerHour: r.maxPerHour,
      notifyPhone: r.notifyPhone ?? null,
      chatsToday: chatsByLine.get(r.id) ?? 0,
      sentToday: sentByLine.get(r.id) ?? 0,
      adsToday: adsByLine.get(r.id) ?? [],
    })),
  };
}

/**
 * Anuncios que entraron por cada línea desde una fecha: nombre del catálogo (o el título
 * del anuncio) y cuántos clientes distintos trajo. Es el «mapeo de anuncio por línea»:
 * no se configura, sale de los clics que ya se registran.
 */
export async function adsByLineSince(companyId: string, lineIds: string[], since: Date): Promise<Map<string, Array<{ title: string; leads: number }>>> {
  const out = new Map<string, Array<{ title: string; leads: number }>>();
  if (!lineIds.length) return out;
  const touches = await prisma.adTouch.findMany({
    where: { companyId, lineId: { in: lineIds }, createdAt: { gte: since } },
    select: { lineId: true, adSourceId: true, adTitle: true, entryId: true, customerId: true },
  });
  if (!touches.length) return out;
  const entryIds = [...new Set(touches.map((t) => t.entryId).filter((x): x is string => !!x))];
  const entries = entryIds.length ? await prisma.adCatalogEntry.findMany({ where: { companyId, id: { in: entryIds } }, select: { id: true, description: true } }) : [];
  const nameOfEntry = new Map(entries.map((e) => [e.id, e.description]));
  const acc = new Map<string, Map<string, { title: string; customers: Set<string> }>>();
  for (const t of touches) {
    if (!t.lineId) continue;
    const byAd = acc.get(t.lineId) ?? new Map<string, { title: string; customers: Set<string> }>();
    const title = (t.entryId ? nameOfEntry.get(t.entryId) : null)?.trim() || t.adTitle?.trim() || `Anuncio ${t.adSourceId.slice(-6)}`;
    const row = byAd.get(t.adSourceId) ?? { title, customers: new Set<string>() };
    row.customers.add(t.customerId);
    byAd.set(t.adSourceId, row);
    acc.set(t.lineId, byAd);
  }
  for (const [lineId, byAd] of acc) {
    out.set(lineId, [...byAd.values()].map((r) => ({ title: r.title, leads: r.customers.size })).sort((a, b) => b.leads - a.leads));
  }
  return out;
}

/** Crea la línea (aún sin número). El siguiente paso es vincularla por QR. */
export async function createLine(companyId: string, label: string): Promise<{ id: string; label: string }> {
  const { quota } = await requireContext(companyId);
  const used = await prisma.whatsappLine.count({ where: { companyId, archivedAt: null } });
  if (used >= quota) throw new AppError(`Ya usas tus ${quota} líneas adicionales.`, 409);
  const line = await prisma.whatsappLine.create({ data: { companyId, label, maxPerHour: NEW_LINE_MAX_PER_HOUR }, select: { id: true, label: true } });
  invalidateLines(companyId);
  return line;
}

/**
 * Qué cuenta de SMS Tools puede quedar como una línea. Puro: valida contra la cuenta
 * principal, contra las demás líneas y exige un número. Devuelve el motivo si no se puede.
 */
export function linkProblem(input: {
  account: SmsToolsAccount | null | undefined;
  mainAccount: string | null;
  mainPhone: string | null | undefined;
  otherLines: Array<{ id: string; account: string | null; phone: string | null }>;
  lineId: string;
}): string | null {
  const acc = input.account;
  if (!acc) return "No encontramos esa cuenta en tu WhatsApp. Vuelve a escanear el QR.";
  if (acc.unique === input.mainAccount) return "Esa cuenta ya es tu línea principal.";
  const phone = digitsOf(acc.phone);
  if (phone.length < 8) return "La cuenta todavía no reporta su número. Espera unos segundos y vuelve a intentar.";
  if (samePhone(phone, input.mainPhone)) return "Ese número ya es tu línea principal.";
  const clash = input.otherLines.find((l) => l.id !== input.lineId && (l.account === acc.unique || samePhone(l.phone, phone)));
  if (clash) return "Ese número ya está en otra de tus líneas.";
  return null;
}

/** Registra en la línea la cuenta que se acaba de vincular por QR. */
export async function linkLine(companyId: string, lineId: string, unique: string): Promise<{ id: string; phone: string }> {
  const { creds, mainAccount, rejectCalls } = await requireContext(companyId);
  const line = await prisma.whatsappLine.findFirst({ where: { id: lineId, companyId, archivedAt: null } });
  if (!line) throw new AppError("Línea no encontrada", 404);
  const accounts = await smsTools.getAccounts(creds, 1, 100);
  const account = accounts.find((a) => a.unique === unique) ?? null;
  const others = await prisma.whatsappLine.findMany({ where: { companyId }, select: { id: true, account: true, phone: true } });
  const problem = linkProblem({ account, mainAccount, mainPhone: accounts.find((a) => a.unique === mainAccount)?.phone, otherLines: others, lineId });
  if (problem) throw new AppError(problem, 409);
  const phone = digitsOf(account!.phone);
  // El número y la cuenta son únicos en toda la plataforma (otro negocio no puede tenerlos).
  const taken = await prisma.whatsappLine.findFirst({ where: { id: { not: lineId }, OR: [{ account: unique }, { phone }] }, select: { id: true } });
  if (taken) throw new AppError("Ese número ya está registrado en otra línea.", 409);
  await prisma.whatsappLine.update({
    where: { id: lineId },
    data: { account: unique, phone, connected: isConnectedStatus(account!.status), statusCheckedAt: new Date(), downSince: null, downNotifiedAt: null },
  });
  invalidateLines(companyId);
  // SMS Tools crea la cuenta rechazando llamadas: si el negocio eligió no rechazar, se aplica también aquí.
  if (!rejectCalls) await smsTools.callReject(creds, unique, false).catch(() => undefined);
  return { id: lineId, phone };
}

export async function updateLine(companyId: string, lineId: string, data: { label?: string; maxPerHour?: number | null; isActive?: boolean; notifyPhone?: string | null }): Promise<void> {
  const line = await prisma.whatsappLine.findFirst({ where: { id: lineId, companyId, archivedAt: null }, select: { id: true } });
  if (!line) throw new AppError("Línea no encontrada", 404);
  await prisma.whatsappLine.update({
    where: { id: lineId },
    data: {
      ...(data.label !== undefined ? { label: data.label } : {}),
      ...(data.maxPerHour !== undefined ? { maxPerHour: data.maxPerHour } : {}),
      // Solo dígitos; vacío = volver al número de avisos del negocio.
      ...(data.notifyPhone !== undefined ? { notifyPhone: (data.notifyPhone ?? "").replace(/\D/g, "") || null } : {}),
      // Al reactivar, la caída anterior deja de contar: si sigue caída se vuelve a avisar.
      ...(data.isActive !== undefined ? { isActive: data.isActive, ...(data.isActive ? { downSince: null, downNotifiedAt: null } : {}) } : {}),
    },
  });
  invalidateLines(companyId);
}

/**
 * Quita la línea. Si ya tiene chats se archiva (deja de enviar y de recibir, libera el
 * cupo y su número) para que esos chats sigan visibles; sin chats se borra.
 */
export async function removeLine(companyId: string, lineId: string): Promise<{ archived: boolean }> {
  const line = await prisma.whatsappLine.findFirst({ where: { id: lineId, companyId, archivedAt: null }, select: { id: true } });
  if (!line) throw new AppError("Línea no encontrada", 404);
  const chats = await prisma.conversation.count({ where: { companyId, lineId } });
  if (chats > 0) {
    await prisma.whatsappLine.update({ where: { id: lineId }, data: { archivedAt: new Date(), isActive: false, account: null, phone: null, connected: false } });
  } else {
    await prisma.whatsappLine.delete({ where: { id: lineId } });
  }
  invalidateLines(companyId);
  return { archived: chats > 0 };
}
