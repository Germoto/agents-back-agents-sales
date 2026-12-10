/**
 * Vigilancia de las líneas adicionales de WhatsApp. Cada pocos minutos lee de SMS Tools
 * el estado de las líneas de los negocios que las usan y lo guarda. Es lo que hace que
 * los recordatorios de una línea caída esperen, y lo que le avisa al dueño (por su línea
 * principal) aunque nadie tenga el panel abierto.
 *
 * Un aviso por caída y otro al reconectar. El de caída dice cuántos recordatorios quedaron
 * en espera y qué anuncios le mandaron gente a esa línea en las últimas 24 horas, para
 * que el dueño los pause en Meta. Mientras ningún negocio tenga líneas, no hace nada.
 */

import cron from "node-cron";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { smsTools } from "../../lib/smstools-client";
import { notifyOwner } from "../agent/conversation.service";
import { invalidateLines, platformHasLines } from "./lines.core";
import { isConnectedStatus } from "./lines.service";

/** Una línea debe llevar caída al menos esto antes de avisar (evita alarmas por un corte breve). */
export const DOWN_GRACE_MS = 5 * 60_000;

export type HealthLine = { connected: boolean; downSince: Date | null; downNotifiedAt: Date | null };
export type HealthStep = {
  patch: { connected?: boolean; downSince?: Date | null; downNotifiedAt?: Date | null };
  notify: "down" | "up" | null;
};

/**
 * Qué cambia en una línea según su estado actual en el proveedor. Puro.
 * - Cae: se anota desde cuándo; el aviso sale recién pasada la tolerancia, una sola vez.
 * - Vuelve: se limpia la caída; si se había avisado, sale el aviso de reconexión.
 */
export function healthStep(line: HealthLine, connectedNow: boolean, now: Date): HealthStep {
  if (connectedNow) {
    if (line.connected && !line.downSince) return { patch: {}, notify: null };
    return { patch: { connected: true, downSince: null, downNotifiedAt: null }, notify: line.downNotifiedAt ? "up" : null };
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
export function lineUpMessage(input: { label: string; held: number }): string {
  return (
    `✅ Línea de WhatsApp reconectada: ${input.label}` +
    (input.held > 0 ? `\nLos ${input.held} recordatorios en espera vuelven a salir, con el tope por hora de esa línea.` : "")
  );
}

async function heldReminders(companyId: string, lineId: string): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
    SELECT count(*) AS n FROM "ScheduledMessage" s JOIN "Conversation" c ON c.id = s."conversationId"
    WHERE s."companyId" = ${companyId}::uuid AND s.status = 'PENDING' AND c."lineId" = ${lineId}::uuid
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

let running = false;

/** Una pasada de vigilancia. Nunca lanza. */
export async function checkLinesHealth(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  try {
    if (!(await platformHasLines())) return;
    const lines = await prisma.whatsappLine.findMany({
      where: { isActive: true, archivedAt: null, account: { not: null }, company: { isActive: true, extraWhatsappLines: { gt: 0 } } },
      select: { id: true, companyId: true, label: true, phone: true, account: true, connected: true, downSince: true, downNotifiedAt: true },
    });
    const byCompany = new Map<string, typeof lines>();
    for (const l of lines) byCompany.set(l.companyId, [...(byCompany.get(l.companyId) ?? []), l]);

    for (const [companyId, own] of byCompany) {
      const config = await prisma.whatsappConfig.findUnique({ where: { companyId }, select: { provider: true, apiUrl: true, secret: true, provisionPending: true } });
      if (!config || config.provider !== "SMSTOOLS" || config.provisionPending || !config.secret || !config.apiUrl) continue;
      // Si SMS Tools no responde no se concluye nada: no se marca ninguna línea como caída.
      const accounts = await smsTools.getAccounts({ apiUrl: config.apiUrl, secret: config.secret }, 1, 100).catch(() => null);
      if (!accounts) continue;
      let changed = false;
      for (const line of own) {
        const account = accounts.find((a) => a.unique === line.account);
        const step = healthStep(line, isConnectedStatus(account?.status), now);
        await prisma.whatsappLine.update({ where: { id: line.id }, data: { ...step.patch, statusCheckedAt: now } });
        if (Object.keys(step.patch).length) changed = true;
        if (!step.notify) continue;
        const held = await heldReminders(companyId, line.id).catch(() => 0);
        const text =
          step.notify === "down"
            ? lineDownMessage({ label: line.label, phone: line.phone, held, ads: await adsOfLine(companyId, line.id).catch(() => []) })
            : lineUpMessage({ label: line.label, held });
        console.warn(`[lineas] línea "${line.label}" ${step.notify === "down" ? "CAÍDA" : "reconectada"} (company=${companyId}, en espera=${held})`);
        await notifyOwner(companyId, text).catch((err) => console.warn("[lineas] no se pudo avisar al dueño:", err instanceof Error ? err.message : err));
      }
      if (changed) invalidateLines(companyId);
    }
  } catch (err) {
    console.warn("[lineas] vigilancia falló:", err instanceof Error ? err.message : err);
  } finally {
    running = false;
  }
}

let started = false;
export function startLinesHealthWorker(): void {
  if (started) return;
  started = true;
  cron.schedule("*/3 * * * *", () => void checkLinesHealth());
}
