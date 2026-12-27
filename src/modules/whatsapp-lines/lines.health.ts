/**
 * Vigilancia de las líneas de WhatsApp: la PRINCIPAL de cada negocio con SMS Tools y sus
 * líneas adicionales. Cada pocos minutos lee de SMS Tools el estado y lo guarda. Es lo que
 * hace que los recordatorios de una línea caída esperen, y lo que le avisa al dueño aunque
 * nadie tenga el panel abierto.
 *
 * Un aviso por caída y otro al reconectar. El de caída dice cuántos recordatorios quedaron
 * en espera y qué anuncios le mandaron gente a esa línea en las últimas 24 horas, para
 * que el dueño los pause en Meta. El aviso sale por una línea que SÍ esté conectada (si
 * cayó la principal, por otra línea del negocio) y, si no hay ninguna, por correo.
 */

import cron from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { smsTools } from "../../lib/smstools-client";
import { loadWhatsappSender, sendText } from "../agent/outbound";
import { mailerEnabled, sendMail } from "../../lib/mailer";
import { invalidateLines, MAIN_LINE_LABEL } from "./lines.core";
import { invalidateMainHealth, RECONNECT_MAX_PER_HOUR_DEFAULT } from "./line-state";
import { isConnectedStatus } from "./lines.service";

/** Una línea debe llevar caída al menos esto antes de avisar (evita alarmas por un corte breve). */
export const DOWN_GRACE_MS = 5 * 60_000;

export type HealthLine = { connected: boolean; downSince: Date | null; downNotifiedAt: Date | null };
export type HealthStep = {
  patch: { connected?: boolean; downSince?: Date | null; downNotifiedAt?: Date | null; reconnectedAt?: Date };
  notify: "down" | "up" | null;
};

/**
 * Qué cambia en una línea según su estado actual en el proveedor. Puro.
 * - Cae: se anota desde cuándo; el aviso sale recién pasada la tolerancia, una sola vez.
 * - Vuelve: se limpia la caída; si se había avisado, sale el aviso de reconexión y se
 *   anota la hora (de ahí cuentan las 24 h de ritmo reducido). Un corte breve que nunca
 *   se avisó vuelve en silencio y sin ritmo reducido.
 */
export function healthStep(line: HealthLine, connectedNow: boolean, now: Date): HealthStep {
  if (connectedNow) {
    if (line.connected && !line.downSince) return { patch: {}, notify: null };
    const patch: HealthStep["patch"] = { connected: true, downSince: null, downNotifiedAt: null };
    if (line.downNotifiedAt) patch.reconnectedAt = now;
    return { patch, notify: line.downNotifiedAt ? "up" : null };
  }
  const downSince = line.downSince ?? now;
  const patch: HealthStep["patch"] = {};
  if (line.connected) patch.connected = false;
  if (!line.downSince) patch.downSince = downSince;
  const due = !line.downNotifiedAt && now.getTime() - downSince.getTime() >= DOWN_GRACE_MS;
  if (due) patch.downNotifiedAt = now;
  return { patch, notify: due ? "down" : null };
}

const fmtPhone = (digits: string | null) => (digits ? `+${digits}` : "sin número");

/** Texto del aviso de caída. Puro. */
export function lineDownMessage(input: { label: string; phone: string | null; held: number; ads: Array<{ title: string; leads: number }>; panelUrl?: string | null }): string {
  const lines = [`⚠️ Línea de WhatsApp desconectada: ${input.label}`, `El número ${fmtPhone(input.phone)} dejó de responder.`];
  lines.push(
    input.held > 0
      ? `• ${input.held} recordatorio${input.held === 1 ? "" : "s"} en espera. No se enviarán desde otro número y saldrán al reconectar.`
      : "• Sus chats quedan en espera. No se les escribirá desde otro número.",
  );
  if (input.ads.length) {
    const list = input.ads.slice(0, 5).map((a) => `${a.title} (${a.leads})`).join(", ");
    lines.push(`• Anuncios que le mandaron gente en las últimas 24 h: ${list}. Páusalos en Meta para no pagar clics a un número caído.`);
  }
  lines.push(`Para reconectar: Canales → Líneas → Re-vincular.${input.panelUrl ? `\n${input.panelUrl}` : ""}`);
  return lines.join("\n");
}

/** Texto del aviso de reconexión. Puro. */
export function lineUpMessage(input: { label: string; held: number; capPerHour?: number | null }): string {
  const pace = input.capPerHour ? ` Durante 24 h salen como máximo ${input.capPerHour} por hora, los más recientes primero; los que vencieron hace mucho se descartan.` : "";
  return (
    `✅ Línea de WhatsApp reconectada: ${input.label}` +
    (input.held > 0 ? `\nLos ${input.held} recordatorios en espera vuelven a salir, con el tope por hora de esa línea.${pace}` : "")
  );
}

/** Recordatorios visibles en espera de una línea. `lineId` null = la principal. */
async function heldReminders(companyId: string, lineId: string | null): Promise<number> {
  const ofLine = lineId === null ? Prisma.sql`c."lineId" IS NULL` : Prisma.sql`c."lineId" = ${lineId}::uuid`;
  const rows = await prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
    SELECT count(*) AS n FROM "ScheduledMessage" s LEFT JOIN "Conversation" c ON c.id = s."conversationId"
    WHERE s."companyId" = ${companyId}::uuid AND s.status = 'PENDING' AND ${ofLine}
      AND s.type NOT IN ('FLOW_TIMEOUT', 'PAYMENT_RECHECK')`);
  return Number(rows[0]?.n ?? 0);
}

/** Anuncios que entraron por una línea en las últimas 24 horas, del que más al que menos. */
export async function adsOfLine(companyId: string, lineId: string, since = new Date(Date.now() - 24 * 3600_000)): Promise<Array<{ adSourceId: string; title: string; leads: number }>> {
  const touches = await prisma.adTouch.findMany({ where: { companyId, lineId, createdAt: { gte: since } }, select: { adSourceId: true, adTitle: true, customerId: true } });
  const byAd = new Map<string, { title: string; customers: Set<string> }>();
  for (const t of touches) {
    const row = byAd.get(t.adSourceId) ?? { title: t.adTitle?.trim() || `Anuncio ${t.adSourceId.slice(-6)}`, customers: new Set<string>() };
    if (t.adTitle?.trim()) row.title = t.adTitle.trim();
    row.customers.add(t.customerId);
    byAd.set(t.adSourceId, row);
  }
  return [...byAd.entries()].map(([adSourceId, r]) => ({ adSourceId, title: r.title, leads: r.customers.size })).sort((a, b) => b.leads - a.leads);
}

/** Por dónde puede salir un aviso: la principal (null) o una línea adicional. */
export type NoticeRoute = { lineId: string | null; connected: boolean };

/**
 * Orden de los caminos para avisar al dueño: nunca la línea de la que trata el aviso si
 * está caída, primero la principal y luego las adicionales, solo las conectadas. Puro.
 */
export function noticeRoutes(routes: NoticeRoute[], aboutLineId: string | null, aboutIsDown: boolean): Array<string | null> {
  return routes
    .filter((r) => r.connected && !(aboutIsDown && r.lineId === aboutLineId))
    .map((r) => r.lineId);
}

/**
 * Avisa al dueño por la primera línea conectada que logre enviar; si ninguna puede, por
 * correo al administrador del negocio. Nunca lanza. Devuelve por dónde salió.
 */
async function notifyOwnerSomehow(companyId: string, text: string, routes: Array<string | null>): Promise<"whatsapp" | "correo" | "nada"> {
  const pay = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { notificationPhone: true } }).catch(() => null);
  const ownerPhone = (pay?.notificationPhone ?? "").replace(/\D/g, "");
  if (ownerPhone) {
    for (const lineId of routes) {
      try {
        const sender = await loadWhatsappSender(companyId, lineId ? { lineId } : undefined);
        if (!sender) continue;
        await sendText(sender, ownerPhone, text);
        return "whatsapp";
      } catch {
        /* se intenta por la siguiente línea */
      }
    }
  }
  if (!mailerEnabled()) return "nada";
  try {
    const admin = await prisma.user.findFirst({ where: { companyId, role: "ADMIN", email: { not: null } }, orderBy: { createdAt: "asc" }, select: { email: true } });
    if (!admin?.email) return "nada";
    const html = text.split("\n").map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`).join("");
    const r = await sendMail({ to: admin.email, subject: text.split("\n")[0].replace(/^[^\wÁÉÍÓÚáéíóúñÑ]+/, ""), html, text });
    return r.skipped ? "nada" : "correo";
  } catch {
    return "nada";
  }
}

let running = false;

/** Una pasada de vigilancia. Nunca lanza. */
export async function checkLinesHealth(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    const configs = await prisma.whatsappConfig.findMany({
      where: { provider: "SMSTOOLS", isActive: true, provisionPending: false, company: { isActive: true } },
      select: { companyId: true, apiUrl: true, secret: true, account: true, connected: true, statusCheckedAt: true, downSince: true, downNotifiedAt: true, reconnectMaxPerHour: true, company: { select: { extraWhatsappLines: true } } },
    });
    for (const config of configs) {
      const companyId = config.companyId;
      if (!config.secret || !config.apiUrl) continue;
      const own =
        config.company.extraWhatsappLines > 0
          ? await prisma.whatsappLine.findMany({
              where: { companyId, isActive: true, archivedAt: null, account: { not: null } },
              select: { id: true, label: true, phone: true, account: true, connected: true, downSince: true, downNotifiedAt: true },
            })
          : [];
      // Sin cuenta principal vinculada ni líneas no hay nada que vigilar.
      if (!config.account && !own.length) continue;
      // Si SMS Tools no responde no se concluye nada: no se marca ninguna línea como caída.
      const accounts = await smsTools.getAccounts({ apiUrl: config.apiUrl, secret: config.secret }, 1, 100).catch(() => null);
      if (!accounts) continue;
      const statusOf = (unique: string | null) => isConnectedStatus(accounts.find((a) => a.unique === unique)?.status);
      const capPerHour = config.reconnectMaxPerHour ?? RECONNECT_MAX_PER_HOUR_DEFAULT;

      // Estado real de cada camino en ESTA pasada: de ahí sale por dónde avisar.
      const mainNow = config.account ? statusOf(config.account) : false;
      const routes: NoticeRoute[] = [{ lineId: null, connected: mainNow }, ...own.map((l) => ({ lineId: l.id, connected: statusOf(l.account) }))];
      const announce = async (lineId: string | null, label: string, phone: string | null, kind: "down" | "up") => {
        const held = await heldReminders(companyId, lineId).catch(() => 0);
        const text =
          kind === "down"
            ? lineDownMessage({ label, phone, held, ads: lineId ? await adsOfLine(companyId, lineId).catch(() => []) : [] })
            : lineUpMessage({ label, held, capPerHour });
        const via = await notifyOwnerSomehow(companyId, text, noticeRoutes(routes, lineId, kind === "down"));
        console.warn(`[lineas] línea "${label}" ${kind === "down" ? "CAÍDA" : "reconectada"} (company=${companyId}, en espera=${held}, aviso=${via})`);
      };

      if (config.account) {
        // Primera vez que se mira esta principal y ya estaba caída (venía así de antes de
        // existir la vigilancia): se anota como caída ya avisada, sin mandar el aviso. Al
        // volver sí sale el de reconexión y aplica el ritmo reducido.
        const step: HealthStep =
          !config.statusCheckedAt && !mainNow
            ? { patch: { connected: false, downSince: now, downNotifiedAt: now }, notify: null }
            : healthStep(config, mainNow, now);
        await prisma.whatsappConfig.update({ where: { companyId }, data: { ...step.patch, statusCheckedAt: now } });
        if (Object.keys(step.patch).length) invalidateMainHealth(companyId);
        if (step.notify) await announce(null, MAIN_LINE_LABEL, null, step.notify);
      }

      let changed = false;
      for (const line of own) {
        const step = healthStep(line, statusOf(line.account), now);
        await prisma.whatsappLine.update({ where: { id: line.id }, data: { ...step.patch, statusCheckedAt: now } });
        if (Object.keys(step.patch).length) changed = true;
        if (step.notify) await announce(line.id, line.label, line.phone, step.notify);
      }
      if (changed) invalidateLines(companyId);
    }
  } catch (err) {
    console.warn("[lineas] vigilancia falló:", err instanceof Error ? err.message : err);
  } finally {
    running = false;
  }
}

/**
 * El gateway acaba de rechazar un envío por «cuenta desconectada»: se anota la caída en el
 * momento, sin esperar la próxima pasada. El aviso al dueño lo da la vigilancia, pasada la
 * tolerancia. Nunca lanza.
 */
export async function markLineDownNow(companyId: string, lineId: string | null, now = new Date()): Promise<void> {
  try {
    if (lineId) {
      await prisma.whatsappLine.updateMany({ where: { id: lineId, companyId, connected: true }, data: { connected: false } });
      await prisma.whatsappLine.updateMany({ where: { id: lineId, companyId, downSince: null }, data: { downSince: now } });
      invalidateLines(companyId);
    } else {
      await prisma.whatsappConfig.updateMany({ where: { companyId, connected: true }, data: { connected: false } });
      await prisma.whatsappConfig.updateMany({ where: { companyId, downSince: null }, data: { downSince: now } });
      invalidateMainHealth(companyId);
    }
  } catch (err) {
    console.warn("[lineas] no se pudo anotar la caída:", err instanceof Error ? err.message : err);
  }
}

let started = false;
export function startLinesHealthWorker(): void {
  if (started) return;
  started = true;
  cron.schedule("*/3 * * * *", () => void checkLinesHealth());
}
