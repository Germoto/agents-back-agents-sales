/**
 * Alertas al dueño cuando una Acción HTTP falla: N fallos seguidos de la misma acción,
 * o un 401/403 (credencial vencida o acceso suspendido) al primer intento.
 *
 * Apagadas por defecto (una fila por negocio en HttpAlertConfig). El aviso sale por el
 * WhatsApp del propio negocio al número de avisos del dueño y, si se configuró, a un
 * número extra. Un aviso por acción cada 6 horas como máximo; al volver a funcionar
 * la acción el contador se reinicia. Nunca rompe la ejecución que la dispara.
 */
import { prisma } from "../../lib/prisma";

const REALERT_MS = 6 * 60 * 60_000;
export const DEFAULT_FAIL_THRESHOLD = 3;

export interface HttpAlertSettings {
  enabled: boolean;
  failThreshold: number;
  extraPhone: string | null;
}

export async function getAlertConfig(companyId: string): Promise<HttpAlertSettings> {
  const row = await prisma.httpAlertConfig.findUnique({ where: { companyId } });
  return { enabled: row?.enabled ?? false, failThreshold: row?.failThreshold ?? DEFAULT_FAIL_THRESHOLD, extraPhone: row?.extraPhone ?? null };
}

export async function setAlertConfig(companyId: string, patch: Partial<HttpAlertSettings>): Promise<HttpAlertSettings> {
  const data = {
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(patch.failThreshold !== undefined ? { failThreshold: Math.min(Math.max(Math.round(patch.failThreshold), 1), 20) } : {}),
    ...(patch.extraPhone !== undefined ? { extraPhone: (patch.extraPhone ?? "").replace(/\D/g, "") || null } : {}),
  };
  await prisma.httpAlertConfig.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
  return getAlertConfig(companyId);
}

/** ¿Toca avisar? (función pura, para probarla aislada). */
export function shouldAlert(input: { enabled: boolean; threshold: number; failures: number; httpStatus: number | null; alertedAt: Date | null; now: Date }): boolean {
  if (!input.enabled) return false;
  const authProblem = input.httpStatus === 401 || input.httpStatus === 403;
  if (!authProblem && input.failures < input.threshold) return false;
  if (input.alertedAt && input.now.getTime() - input.alertedAt.getTime() < REALERT_MS) return false;
  return true;
}

/** Texto del aviso. No lleva datos técnicos de más: el detalle está en Ejecuciones. */
export function alertText(input: { actionName: string; connectionName: string | null; failures: number; httpStatus: number | null; error: string | null }): string {
  const where = "Revisa el detalle en Integraciones → Acciones HTTP → Ejecuciones.";
  if (input.httpStatus === 401 || input.httpStatus === 403) {
    return (
      `⚠️ *Integración sin acceso*\n` +
      `La acción «${input.actionName}» fue rechazada por tu sistema (código ${input.httpStatus}). ` +
      `Suele pasar cuando la clave venció o el acceso fue suspendido.` +
      (input.connectionName ? ` Revisa la conexión «${input.connectionName}».` : "") +
      `\n${where}`
    );
  }
  return (
    `⚠️ *Integración con fallos*\n` +
    `La acción «${input.actionName}» falló ${input.failures} veces seguidas` +
    (input.error ? ` (último error: ${input.error.slice(0, 120)})` : "") +
    `. Mientras siga así, el agente no puede completar esa gestión con tus clientes.\n${where}`
  );
}

/**
 * Se llama después de cada ejecución real (no de las pruebas ni de las bloqueadas por
 * límite): lleva la cuenta de fallos seguidos y avisa si corresponde.
 */
export async function trackRunForAlerts(input: { companyId: string; actionId: string; ok: boolean; httpStatus: number | null; error: string | null }): Promise<void> {
  try {
    if (input.ok) {
      await prisma.httpAction.updateMany({ where: { id: input.actionId, OR: [{ consecutiveFailures: { gt: 0 } }, { alertedAt: { not: null } }] }, data: { consecutiveFailures: 0, alertedAt: null } });
      return;
    }
    const action = await prisma.httpAction.update({
      where: { id: input.actionId },
      data: { consecutiveFailures: { increment: 1 } },
      select: { name: true, consecutiveFailures: true, alertedAt: true, connection: { select: { name: true } } },
    });
    const cfg = await getAlertConfig(input.companyId);
    const now = new Date();
    if (!shouldAlert({ enabled: cfg.enabled, threshold: cfg.failThreshold, failures: action.consecutiveFailures, httpStatus: input.httpStatus, alertedAt: action.alertedAt, now })) return;
    await prisma.httpAction.update({ where: { id: input.actionId }, data: { alertedAt: now } });
    const text = alertText({ actionName: action.name, connectionName: action.connection?.name ?? null, failures: action.consecutiveFailures, httpStatus: input.httpStatus, error: input.error });
    // Import diferido: conversation.service arrastra medio módulo del agente.
    const { notifyOwner } = await import("../agent/conversation.service");
    await notifyOwner(input.companyId, text);
    if (cfg.extraPhone) {
      const { loadWhatsappSender, sendText } = await import("../agent/outbound");
      const sender = await loadWhatsappSender(input.companyId);
      if (sender) await sendText(sender, cfg.extraPhone, text).catch(() => undefined);
    }
  } catch (err) {
    console.warn("[http-actions] alerta no enviada:", err instanceof Error ? err.message : err);
  }
}
