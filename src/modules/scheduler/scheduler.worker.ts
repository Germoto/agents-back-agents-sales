/**
 * Worker de recordatorios. Cada 60s busca ScheduledMessage PENDING vencidas,
 * las envía por WhatsApp (SMS Tools) y las marca SENT/FAILED. In-process
 * (sin Redis), arrancado desde server.ts.
 */

import { purgeOldAiUsage } from "../../lib/ai-usage";
import cron from "node-cron";
import { Prisma, ScheduledMessageStatus, ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { setCartUnitPrice } from "../agent/cart.service";
import { loadWhatsappSender, sendText, sendMedia, mediaKindFor } from "../agent/outbound";
import { companyHasLines, getLine } from "../whatsapp-lines/lines.core";
import {
  HOLD_REASON_DOWN,
  HOLD_REASON_OFF,
  RECONNECT_MAX_PER_HOUR_DEFAULT,
  RECONNECT_WINDOW_MS,
  compareReconnect,
  hourlyCap,
  inReconnectWindow,
  isDisconnectedError,
  isHoldReason,
  lineSendState,
  loadMainHealth,
  outageExpiry,
  type ReminderKind,
} from "../whatsapp-lines/line-state";
import { markLineDownNow } from "../whatsapp-lines/lines.health";
import { applyFirma } from "../agent/firma";
import { recordMessage } from "../agent/conversation.service";
import { NO_RETRY_SOURCES } from "../agent/delivery-policy";
import { recheckPayment } from "../agent/agent.service";
import { resumeFlowOnTimeout } from "../flows/flow-engine";
import {
  clampToBusinessHours,
  normalizeQuietHours,
  normalizePacing,
  pacingDelayMs,
  type QuietHours,
  type ReminderPacing,
} from "./quiet-hours";
import { applySpintax, extraMessagesFrom } from "../agent/reminder-templates";
import { env } from "../../config/env";
import type { WhatsappSender } from "../agent/outbound";
import { metaWa, META_WINDOW_REASON } from "../../lib/meta-wa-client";
import {
  isWithin24hWindow,
  parseMetaTemplate,
  substituteTemplateParams,
  type MetaTemplateConfig,
} from "../agent/session-window";
import { symbolFor } from "../../lib/currency";
import { normalizeSmartFollowup, type SmartFollowup } from "./smart-followup";
import { reviewReminderBeforeSend } from "./reminder-ai-review";
import { prepareWebCartMessage } from "../storefront/store-recovery.service";
import { hasLinkVar, renderLinkVars } from "../storefront/store-links.service";
import { stickerSafeKind, isStickerType, isStickerGalleryUrl } from "../stickers/sticker-url";

const CUSTOMER_VAR_RE = /\{\{\s*(var\.[A-Za-z][\w]*)\s*\}\}/g;

/**
 * Reemplaza {{var.nombre}} por lo que una Acción HTTP guardó en la ficha del cliente
 * (saveVars). Solo consulta la base si el texto trae alguna; una variable que no
 * existe queda vacía. Nunca rompe el envío.
 */
async function fillCustomerVars(text: string, customerId: string): Promise<string> {
  if (!text || !text.includes("{{")) return text;
  CUSTOMER_VAR_RE.lastIndex = 0;
  if (!CUSTOMER_VAR_RE.test(text)) return text;
  let vars: Record<string, unknown> = {};
  try {
    const c = await prisma.customer.findUnique({ where: { id: customerId }, select: { metadata: true } });
    const md = (c?.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata) ? c.metadata : {}) as Record<string, unknown>;
    vars = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, unknown>;
  } catch {
    /* sin variables: quedan vacías */
  }
  return text.replace(CUSTOMER_VAR_RE, (_m, key: string) => (typeof vars[key] === "string" ? (vars[key] as string) : ""));
}

// La mayoría de filas vencidas de una pasada solo se REPROGRAMAN (pacing), así
// que el lote puede ser amplio sin que una empresa con muchos vencidos deje sin
// atender a las demás.
const BATCH = 300;
/** Tipos de SECUENCIA (varios pasos por cliente): se colapsan y vencen; el resto no. */
const SEQUENCE_TYPES: ScheduledMessageType[] = [ScheduledMessageType.ABANDONED_CART, ScheduledMessageType.LEFT_ON_READ];
const MAX_LATE_MS = env.REMINDER_MAX_LATE_HOURS * 60 * 60_000;
const MAX_LATE_LAST_MS = env.REMINDER_MAX_LATE_LAST_HOURS * 60 * 60_000;
// El colapso es para atrasos REALES (horario de silencio, tope por hora). Dos pasos
// puestos juntos a propósito (a segundos o pocos minutos) no llevan ese atraso: salen
// los dos, en orden. Por debajo de este margen no se colapsa.
const COLLAPSE_MIN_LATE_MS = Number(process.env.REMINDER_COLLAPSE_MIN_LATE_MS) || 10 * 60_000;
// Pausa estándar entre los mensajes de un mismo paso (si el negocio no definió la suya).
const STEP_MESSAGE_GAP_MS = 1200;

/** Pausa entre mensajes seguidos según «Ritmo de mensajes» del negocio (cache por pasada). */
async function companyGapMs(companyId: string, cache: Map<string, number>): Promise<number> {
  const cached = cache.get(companyId);
  if (cached !== undefined) return cached;
  const c = await prisma.company
    .findUnique({ where: { id: companyId }, select: { messageGapEnabled: true, messageGapSeconds: true } })
    .catch(() => null);
  const ms = c?.messageGapEnabled && c.messageGapSeconds && c.messageGapSeconds > 0 ? c.messageGapSeconds * 1000 : STEP_MESSAGE_GAP_MS;
  cache.set(companyId, ms);
  return ms;
}

/** Inyectable en tests (reloj). */
export const schedulerInternals = { now: () => new Date() };
// Separación mínima entre recordatorios VISIBLES al mismo cliente en una misma pasada
// del worker: evita que dos seguimientos lleguen pegados (parece spam). Configurable.
const MIN_GAP_MS = Number(process.env.REMINDER_MIN_GAP_MS) || 120_000;
// Si la empresa tiene una campaña enviando ahora mismo, el ritmo de los
// recordatorios se duplica para no sumar volumen a la campaña.
const CAMPAIGN_ACTIVE_WINDOW_MS = 10 * 60_000;
const CAMPAIGN_PACING_FACTOR = 2;

type QuietConfig = {
  tz: string | null;
  quiet: QuietHours;
  pacing: ReminderPacing;
  metaTemplate: MetaTemplateConfig | null;
  /** Seguimiento inteligente (revisión con IA antes de enviar, entre otros). */
  smart: SmartFollowup;
};

/** Carga (y cachea por batch) la zona horaria + ventana de horario + ritmo del tenant. */
async function getQuietConfig(companyId: string, cache: Map<string, QuietConfig>): Promise<QuietConfig> {
  const hit = cache.get(companyId);
  if (hit) return hit;
  const [company, agentCfg] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { timezone: true } }),
    prisma.agentConfig.findUnique({ where: { companyId }, select: { followupConfig: true } }),
  ]);
  const followup = agentCfg?.followupConfig as { quietHours?: unknown; pacing?: unknown; metaTemplate?: unknown } | null;
  const quiet = normalizeQuietHours(followup?.quietHours);
  const cfg: QuietConfig = {
    tz: company?.timezone ?? null,
    quiet,
    pacing: normalizePacing(followup?.pacing, {
      minSec: env.REMINDER_PACING_MIN_SEC,
      maxSec: env.REMINDER_PACING_MAX_SEC,
      maxPerHour: env.REMINDER_MAX_PER_HOUR,
    }),
    // Plantilla de respaldo (tenants META) para recordatorios fuera de la
    // ventana de 24h. Sin plantilla, esos recordatorios se marcan FAILED.
    metaTemplate: parseMetaTemplate(followup?.metaTemplate),
    smart: normalizeSmartFollowup(followup),
  };
  cache.set(companyId, cfg);
  return cfg;
}

/**
 * Estado anti-ráfaga de una empresa dentro de una pasada: próximo instante en
 * que puede salir un recordatorio visible, cuántos salieron en la última hora
 * y si hay una campaña enviando ahora (ritmo ×2).
 */
type CompanyPace = {
  nextSlotMs: number;
  sentLastHour: number;
  campaignActive: boolean;
  /** Tope por hora alcanzado: próximo slot SECUENCIAL (arranca cuando el envío más
   *  antiguo de la última hora sale de la ventana). Mantiene el orden del lote. */
  capSlotMs: number;
};

/** Cuánto se pospone un recordatorio cuya línea está caída o apagada, antes de volver a mirar. */
const LINE_HOLD_MS = 10 * 60_000;

/**
 * Ritmo de UNA línea en un negocio con varias: cada número lleva su propia cuenta de la
 * última hora (así entre todos se ponen al día). `lineId` null = la línea principal.
 * Las campañas salen por la principal, así que el ritmo ×2 solo aplica ahí.
 */
async function getLinePace(companyId: string, lineId: string | null, key: string, now: Date, cache: Map<string, CompanyPace>): Promise<CompanyPace> {
  const hit = cache.get(key);
  if (hit) return hit;
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const ofLine = lineId === null ? Prisma.sql`c."lineId" IS NULL` : Prisma.sql`c."lineId" = ${lineId}::uuid`;
  const [rows, campaign] = await Promise.all([
    prisma.$queryRaw<Array<{ n: bigint; oldest: Date | null }>>(Prisma.sql`
      SELECT count(*) AS n, min(s."sentAt") AS oldest
      FROM "ScheduledMessage" s
      LEFT JOIN "Conversation" c ON c.id = s."conversationId"
      WHERE s."companyId" = ${companyId}::uuid AND s.status = 'SENT' AND s."sentAt" >= ${hourAgo}
        AND s.type NOT IN ('FLOW_TIMEOUT', 'PAYMENT_RECHECK') AND ${ofLine}`),
    lineId === null
      ? prisma.campaign.findFirst({
          where: { companyId, status: "RUNNING", nextSendAt: { gte: new Date(now.getTime() - CAMPAIGN_ACTIVE_WINDOW_MS) } },
          select: { id: true },
        })
      : Promise.resolve(null),
  ]);
  const oldest = rows[0]?.oldest ?? null;
  const capResetMs = oldest ? new Date(oldest).getTime() + 60 * 60_000 : now.getTime() + 5 * 60_000;
  const pace: CompanyPace = {
    nextSlotMs: 0,
    sentLastHour: Number(rows[0]?.n ?? 0),
    campaignActive: Boolean(campaign),
    capSlotMs: Math.max(capResetMs, now.getTime() + 60_000),
  };
  cache.set(key, pace);
  return pace;
}

async function getCompanyPace(companyId: string, now: Date, cache: Map<string, CompanyPace>): Promise<CompanyPace> {
  const hit = cache.get(companyId);
  if (hit) return hit;
  const hourAgo = new Date(now.getTime() - 60 * 60_000);
  const visible = { notIn: [ScheduledMessageType.FLOW_TIMEOUT, ScheduledMessageType.PAYMENT_RECHECK] };
  const [sentLastHour, oldestSent, campaign] = await Promise.all([
    prisma.scheduledMessage.count({
      where: { companyId, status: ScheduledMessageStatus.SENT, sentAt: { gte: hourAgo }, type: visible },
    }),
    prisma.scheduledMessage.findFirst({
      where: { companyId, status: ScheduledMessageStatus.SENT, sentAt: { gte: hourAgo }, type: visible },
      orderBy: { sentAt: "asc" },
      select: { sentAt: true },
    }),
    prisma.campaign.findFirst({
      where: { companyId, status: "RUNNING", nextSendAt: { gte: new Date(now.getTime() - CAMPAIGN_ACTIVE_WINDOW_MS) } },
      select: { id: true },
    }),
  ]);
  const capResetMs = oldestSent?.sentAt ? oldestSent.sentAt.getTime() + 60 * 60_000 : now.getTime() + 5 * 60_000;
  const pace: CompanyPace = {
    nextSlotMs: 0,
    sentLastHour,
    campaignActive: Boolean(campaign),
    capSlotMs: Math.max(capResetMs, now.getTime() + 60_000),
  };
  cache.set(companyId, pace);
  return pace;
}
let started = false;

export function startScheduler(): void {
  if (started) return;
  started = true;
  cron.schedule("* * * * *", () => {
    void processDue().catch((err) =>
      console.error("[scheduler] tick error:", err instanceof Error ? err.message : err),
    );
  });
  // Consumo de IA: una vez al día se borra lo anterior a 90 días.
  cron.schedule("17 4 * * *", () => {
    void purgeOldAiUsage().catch((err) =>
      console.error("[scheduler] limpieza del consumo de IA:", err instanceof Error ? err.message : err),
    );
  });
  console.log("[scheduler] worker de recordatorios iniciado (cada 60s)");
}

type DueRow = Prisma.ScheduledMessageGetPayload<{ include: { customer: { select: { phone: true; name: true; optOutAt: true } } } }>;
type SeqMeta = { stepIndex?: unknown; dueAt?: unknown; offerPrice?: unknown; manual?: unknown; productId?: unknown; postponed?: unknown };

/** Mensaje pospuesto a pedido del cliente (posponer_seguimiento): no es un paso de la secuencia. */
function isPostponed(row: { metadata: Prisma.JsonValue | null }): boolean {
  return metaOf(row).postponed === true;
}

function metaOf(row: { metadata: Prisma.JsonValue | null }): SeqMeta {
  const m = row.metadata;
  return m && typeof m === "object" && !Array.isArray(m) ? (m as SeqMeta) : {};
}
function stepIndexOf(row: { metadata: Prisma.JsonValue | null }): number | null {
  const v = Number(metaOf(row).stepIndex);
  return Number.isInteger(v) && v >= 0 ? v : null;
}
/** Hora planificada original (sendAt se mueve con el pacing). */
function dueAtOf(row: { sendAt: Date; metadata: Prisma.JsonValue | null }): number {
  const raw = metaOf(row).dueAt;
  const t = typeof raw === "string" ? new Date(raw).getTime() : NaN;
  return Number.isFinite(t) ? t : row.sendAt.getTime();
}
/** a es un paso MÁS NUEVO que b (por posición en la secuencia; si falta, por hora planificada). */
function isNewer(a: { sendAt: Date; metadata: Prisma.JsonValue | null }, b: { sendAt: Date; metadata: Prisma.JsonValue | null }): boolean {
  const ia = stepIndexOf(a);
  const ib = stepIndexOf(b);
  if (ia !== null && ib !== null && ia !== ib) return ia > ib;
  return dueAtOf(a) > dueAtOf(b);
}
/** Prioridad de envío: 0 = internos, citas, renovaciones, manuales, pospuestos a pedido del cliente y el PRIMER paso de una secuencia. */
function priorityOf(row: DueRow): number {
  if (
    row.type === ScheduledMessageType.FLOW_TIMEOUT ||
    row.type === ScheduledMessageType.PAYMENT_RECHECK ||
    row.type === ScheduledMessageType.BOOKING_REMINDER ||
    row.type === ScheduledMessageType.RENEWAL
  ) return 0;
  const meta = metaOf(row);
  if (meta.manual === true || meta.postponed === true) return 0;
  if (SEQUENCE_TYPES.includes(row.type) && stepIndexOf(row) === 0) return 0;
  return 1;
}
function kindOf(row: { type: ScheduledMessageType; metadata: Prisma.JsonValue | null }): ReminderKind {
  const meta = metaOf(row);
  return { type: row.type, postponed: meta.postponed === true, manual: meta.manual === true };
}
/**
 * Datos para dejar un recordatorio EN ESPERA por su línea: sigue pendiente, se vuelve a
 * mirar en unos minutos y guarda el motivo. La primera vez sella la hora ORIGINAL en
 * `metadata.dueAt` (si no la traía), porque `sendAt` se va a ir corriendo y el atraso
 * real se mide contra esa hora.
 */
function holdData(row: { sendAt: Date; metadata: Prisma.JsonValue | null }, now: Date, reason: string): Prisma.ScheduledMessageUpdateManyMutationInput {
  const meta = metaOf(row);
  const hasDueAt = typeof meta.dueAt === "string" && Number.isFinite(new Date(meta.dueAt).getTime());
  return {
    sendAt: new Date(now.getTime() + LINE_HOLD_MS),
    failureReason: reason,
    ...(hasDueAt ? {} : { metadata: { ...(meta as Record<string, unknown>), dueAt: row.sendAt.toISOString() } as Prisma.InputJsonValue }),
  };
}
/**
 * Con el lote lleno, los recordatorios más valiosos de un negocio que acaba de reconectar
 * pueden quedar fuera (el lote entra por `sendAt`). Se traen aparte los carritos y los
 * «dejado en visto» más recientes de esos negocios para que compitan por el tope reducido.
 */
async function reconnectExtras(now: Date, have: Set<string>): Promise<DueRow[]> {
  const since = new Date(now.getTime() - RECONNECT_WINDOW_MS);
  const [mains, lines] = await Promise.all([
    prisma.whatsappConfig.findMany({ where: { reconnectedAt: { gte: since } }, select: { companyId: true } }),
    prisma.whatsappLine.findMany({ where: { reconnectedAt: { gte: since } }, select: { companyId: true } }),
  ]);
  const companyIds = [...new Set([...mains, ...lines].map((r) => r.companyId))];
  if (!companyIds.length) return [];
  const groups: ScheduledMessageType[][] = [[ScheduledMessageType.ABANDONED_CART, ScheduledMessageType.WEB_CART], [ScheduledMessageType.LEFT_ON_READ]];
  const out: DueRow[] = [];
  for (const types of groups) {
    const rows = await prisma.scheduledMessage.findMany({
      where: { companyId: { in: companyIds }, status: ScheduledMessageStatus.PENDING, sendAt: { lte: now }, type: { in: types } },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { customer: { select: { phone: true, name: true, optOutAt: true } } },
    });
    for (const r of rows) {
      if (have.has(r.id)) continue;
      have.add(r.id);
      out.push(r);
    }
  }
  return out;
}
function priceNumber(text: unknown): number | null {
  const n = Number(String(text ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function processDue(): Promise<void> {
  const now = schedulerInternals.now();
  const due = await prisma.scheduledMessage.findMany({
    where: { status: ScheduledMessageStatus.PENDING, sendAt: { lte: now } },
    orderBy: { sendAt: "asc" },
    take: BATCH,
    include: { customer: { select: { phone: true, name: true, optOutAt: true } } },
  });
  if (!due.length) return;
  if (due.length >= BATCH) due.push(...(await reconnectExtras(now, new Set(due.map((r) => r.id))).catch(() => [])));
  // Orden justo: primero lo urgente y el PRIMER paso de cada lead (un lead nuevo no
  // espera detrás de pasos 4-6 atrasados); dentro de cada grupo, el que más espera.
  due.sort((a, b) => priorityOf(a) - priorityOf(b) || dueAtOf(a) - dueAtOf(b));
  const batchById = new Map(due.map((r) => [r.id, r]));

  const senderCache = new Map<string, WhatsappSender | null>();
  const quietCache = new Map<string, QuietConfig>();
  const gapCache = new Map<string, number>();
  const paceCache = new Map<string, CompanyPace>();
  // Clientes que ya recibieron un recordatorio VISIBLE en esta pasada: el resto de
  // sus recordatorios se reprograma para no encimarse.
  const sentToCustomer = new Set<string>();
  // Revisiones con IA usadas hoy por empresa (se carga una vez por pasada y se va sumando).
  const aiReviewUsage = new Map<string, number>();
  const stats = { sent: 0, paced: 0, capped: 0, spread: 0, cancelled: 0, failed: 0, collapsed: 0, expired: 0, aiSkipped: 0, held: 0 };
  // Varias líneas: línea de cada chat (se consulta una vez por pasada). En un negocio
  // sin líneas adicionales esto devuelve null sin consultar nada y todo sigue como siempre.
  const lineOfConvo = new Map<string, string | null>();
  const lineIdOf = async (m: { companyId: string; conversationId: string | null }): Promise<string | null> => {
    if (!m.conversationId || !(await companyHasLines(m.companyId))) return null;
    if (!lineOfConvo.has(m.conversationId)) {
      const c = await prisma.conversation.findUnique({ where: { id: m.conversationId }, select: { lineId: true } });
      lineOfConvo.set(m.conversationId, c?.lineId ?? null);
    }
    return lineOfConvo.get(m.conversationId) ?? null;
  };

  // Líneas en sus primeras 24 h tras reconectar: sus recordatorios salen en orden de
  // prioridad propio (carritos antes que «dejado en visto», lo más reciente primero),
  // ocupando los mismos puestos del lote. El resto del lote no cambia.
  const reconnectGroup = new Map<string, string>();
  for (const m of due) {
    const lid = await lineIdOf(m);
    const back = lid ? (await getLine(m.companyId, lid))?.reconnectedAt : (await loadMainHealth(m.companyId))?.reconnectedAt;
    if (inReconnectWindow(back, now)) reconnectGroup.set(m.id, lid ? `${m.companyId}:${lid}` : m.companyId);
  }
  for (const key of new Set(reconnectGroup.values())) {
    const slots = due.map((r, i) => (reconnectGroup.get(r.id) === key ? i : -1)).filter((i) => i >= 0);
    const ordered = slots
      .map((i) => due[i])
      .sort((a, b) => compareReconnect({ ...kindOf(a), dueAtMs: dueAtOf(a) }, { ...kindOf(b), dueAtMs: dueAtOf(b) }));
    slots.forEach((slot, n) => (due[slot] = ordered[n]));
  }

  for (const msg of due) {
    const isInternal =
      msg.type === ScheduledMessageType.FLOW_TIMEOUT || msg.type === ScheduledMessageType.PAYMENT_RECHECK;
    // Recordatorio de CITA: debe salir a SU hora exacta. Se exime del clamp de
    // horario hábil y del anti-spam (que lo correrían minutos u horas), igual
    // que los internos, pero sí es un mensaje visible para el cliente.
    const isBooking = msg.type === ScheduledMessageType.BOOKING_REMINDER;
    const keepExactTime = isInternal || isBooking;
    const custKey = `${msg.companyId}:${msg.customerId}`;

    // Guard de negocio (red de seguridad): un recordatorio de SEGUIMIENTO no debe
    // enviarse si el cliente ya pagó/cerró o si la conversación está en atención
    // humana (botPaused). Cubre filas programadas ANTES de que el cliente pagara o
    // se pausara (cuando la cancelación proactiva no alcanzó). Los internos
    // (FLOW_TIMEOUT/PAYMENT_RECHECK) se saltan el guard: deben correr siempre.
    if (!isInternal) {
      // Cliente que pidió NO ser contactado: nada visible sale, ni manual ni renovación.
      if (msg.customer.optOutAt) {
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: { status: ScheduledMessageStatus.CANCELLED, failureReason: "el cliente pidió no ser contactado" },
        });
        stats.cancelled += 1;
        continue;
      }
      // Visitante del chat web SIN WhatsApp (phone sintético "web:…"): no hay
      // adónde enviar el recordatorio. Si el visitante dejó su número real, el
      // recordatorio sale por WhatsApp normalmente (cross-channel).
      if (msg.customer.phone.startsWith("web:")) {
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: {
            status: ScheduledMessageStatus.CANCELLED,
            failureReason: "visitante del chat web sin número de WhatsApp",
          },
        });
        continue;
      }
      const convo = msg.conversationId
        ? await prisma.conversation.findUnique({
            where: { id: msg.conversationId },
            select: { botPaused: true, state: true },
          })
        : await prisma.conversation.findFirst({
            where: { companyId: msg.companyId, customerId: msg.customerId },
            orderBy: { updatedAt: "desc" },
            select: { botPaused: true, state: true },
          });
      const status = ((convo?.state as { status?: string } | null)?.status ?? "").toUpperCase();
      // RENEWAL (vencimiento de suscripción) ocurre JUSTO después de una venta cerrada
      // (ENTREGADO) y a veces con el chat en atención humana: debe dispararse igual.
      // Por eso se exime del cancel por "cerrado" y por "pausa". El resto de tipos
      // (ABANDONED_CART, LEFT_ON_READ, etc. — infoproductos) se comportan IGUAL que antes.
      // BOOKING_REMINDER se exime igual que RENEWAL: la cita existe aunque la
      // conversación esté "cerrada" (RESERVA_SOLICITADA es justamente el estado
      // que deja agendar) o en atención humana.
      const isRenewal = msg.type === ScheduledMessageType.RENEWAL || isBooking;
      // Carrito web (WEB_CART): quien dejó su celular en la tienda puede ser un cliente
      // que ya compró otra cosa (chat ENTREGADO). Lo que decide es si ESE pedido sigue
      // pendiente (se verifica abajo, al armar el mensaje); solo lo frena un asesor.
      const isWebCart = msg.type === ScheduledMessageType.WEB_CART;
      const closedStates = isWebCart ? ["ASESOR_HUMANO"] : ["PAGADO", "ENTREGADO", "PEDIDO_REGISTRADO", "RESERVA_SOLICITADA", "ASESOR_HUMANO"];
      const closed = !isRenewal && closedStates.includes(status);
      // Recordatorio MANUAL (programado por un humano desde el panel): se envía
      // aunque la conversación esté en atención humana (botPaused) — para eso lo
      // creó el asesor. Igual se cancela si el cliente ya cerró/compró.
      const isManual = (msg.metadata as { manual?: boolean } | null)?.manual === true;
      const cancelForPause = convo?.botPaused && !isManual && !isRenewal;
      if (cancelForPause || closed) {
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: {
            status: ScheduledMessageStatus.CANCELLED,
            failureReason: closed ? `cliente en estado ${status}` : "conversación en atención humana",
          },
        });
        console.log(`[scheduler] recordatorio ${msg.type} cancelado (${closed ? status : "pausado"}) cliente=${msg.customerId}`);
        stats.cancelled += 1;
        continue;
      }
    }

    // Línea del chat: su recordatorio sale por esa línea o espera. Vale para la
    // principal y para las adicionales.
    const lineId = await lineIdOf(msg);
    const line = lineId ? await getLine(msg.companyId, lineId) : null;
    const mainHealth = await loadMainHealth(msg.companyId);
    // Clave de ritmo y de remitente: la empresa (como siempre) o la empresa + su línea.
    const paceKey = lineId ? `${msg.companyId}:${lineId}` : msg.companyId;
    const reconnectedAt = lineId ? line?.reconnectedAt ?? null : mainHealth?.reconnectedAt ?? null;
    if (!isInternal) {
      if (lineId && (!line || line.archivedAt)) {
        // La línea fue quitada: ya no hay por dónde escribirle a este chat.
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: { status: ScheduledMessageStatus.CANCELLED, failureReason: "la línea de WhatsApp de este chat fue quitada" },
        });
        stats.cancelled += 1;
        continue;
      }
      // Recordatorio de una cita que ya pasó (quedó retenido): no se envía tarde.
      if (isBooking) {
        const bookingId = (msg.metadata as { bookingId?: unknown } | null)?.bookingId;
        const booking =
          typeof bookingId === "string"
            ? await prisma.serviceBooking.findUnique({ where: { id: bookingId }, select: { startsAt: true } }).catch(() => null)
            : null;
        if (booking?.startsAt && booking.startsAt.getTime() <= now.getTime()) {
          await prisma.scheduledMessage.updateMany({
            where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
            data: { status: ScheduledMessageStatus.CANCELLED, failureReason: "la cita ya pasó" },
          });
          stats.cancelled += 1;
          continue;
        }
      }
      const lineState = lineSendState(lineId, line, mainHealth);
      if (lineState !== "ok") {
        // Línea caída o apagada: el recordatorio ESPERA. No sale por otro número, no se
        // cancela ni se marca fallido; al reconectar vuelve a salir con su propio ritmo.
        // Va ANTES del colapso para que nada se descarte mientras la línea está caída.
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: holdData(msg, now, lineState === "down" ? HOLD_REASON_DOWN : HOLD_REASON_OFF),
        });
        stats.held += 1;
        continue;
      }
      // La línea volvió. Lo que venció durante la caída se descarta (el atraso se mide
      // con la hora original); lo demás sigue y se le quita el motivo de espera.
      const expired = outageExpiry({ ...kindOf(msg), dueAtMs: dueAtOf(msg), reconnectedAt, now, maxLateMs: MAX_LATE_MS, maxLateLastMs: MAX_LATE_LAST_MS });
      if (expired) {
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: { status: ScheduledMessageStatus.CANCELLED, failureReason: expired },
        });
        stats.expired += 1;
        continue;
      }
      if (isHoldReason(msg.failureReason)) {
        await prisma.scheduledMessage.updateMany({ where: { id: msg.id, status: ScheduledMessageStatus.PENDING }, data: { failureReason: null } });
        msg.failureReason = null;
      }
    }

    // Secuencias (carrito abandonado / dejado en visto): si este paso ya venció o
    // hay varios pasos atrasados del mismo cliente, se envía SOLO el más reciente
    // (con el precio de la oferta escalonada más avanzada) y el resto se cancela.
    // El mensaje pospuesto a pedido del cliente queda fuera: es una promesa, no un paso.
    if (SEQUENCE_TYPES.includes(msg.type) && !isPostponed(msg)) {
      const verdict = await collapseOverdueSiblings(msg, now, stats, batchById);
      if (verdict === "skip") continue;
    }

    // Horario hábil: los mensajes al cliente (no los timeouts internos de flujo
    // ni los reintentos de pago, que son urgentes) no se envían fuera de la
    // ventana del tenant; se reprograman al próximo horario válido sin
    // reclamarlos (cubre filas viejas o creadas con anticipación).
    if (!keepExactTime) {
      const qc = await getQuietConfig(msg.companyId, quietCache);
      if (qc.tz) {
        const next = clampToBusinessHours(now, qc.tz, qc.quiet);
        if (next.getTime() > now.getTime()) {
          await prisma.scheduledMessage.updateMany({
            where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
            data: { sendAt: next },
          });
          stats.spread += 1;
          continue;
        }
      }
    }

    // Anti-spam: si este cliente ya recibió un recordatorio visible en esta misma
    // pasada, no encimar el siguiente; reprogramarlo MIN_GAP_MS más tarde (sin
    // reclamarlo). En un tick posterior se reevalúa y vuelve a espaciarse si hace
    // falta, serializando la ráfaga con separación. Los internos no cuentan.
    if (!keepExactTime && sentToCustomer.has(custKey)) {
      await prisma.scheduledMessage.updateMany({
        where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
        data: { sendAt: new Date(now.getTime() + MIN_GAP_MS) },
      });
      stats.paced += 1;
      continue;
    }

    // ANTI-RÁFAGA por empresa: los recordatorios visibles de una misma empresa
    // salen con separación al azar [minSec, maxSec] (×2 si tiene una campaña
    // enviando) y con tope por hora. Lo que no entra se REPROGRAMA al siguiente
    // slot (sin reclamarlo): la ráfaga de la apertura se vuelve goteo.
    let pace: CompanyPace | null = null;
    if (!keepExactTime) {
      const qc = await getQuietConfig(msg.companyId, quietCache);
      // Con varias líneas cada número lleva su cuenta y su tope; sin ellas, la de la empresa.
      pace = (await companyHasLines(msg.companyId))
        ? await getLinePace(msg.companyId, lineId, paceKey, now, paceCache)
        : await getCompanyPace(msg.companyId, now, paceCache);
      // Recién reconectada: tope reducido por 24 h para no salir de golpe.
      const maxPerHour = hourlyCap(line?.maxPerHour ?? qc.pacing.maxPerHour, mainHealth?.reconnectMaxPerHour ?? RECONNECT_MAX_PER_HOUR_DEFAULT, reconnectedAt, now);
      if (pace.sentLastHour >= maxPerHour) {
        // Tope alcanzado: a slots SECUENCIALES desde que se libera la hora (antes
        // era +5-15 min al azar y la cola perdía el orden).
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: { sendAt: new Date(pace.capSlotMs) },
        });
        pace.capSlotMs += pacingDelayMs(qc.pacing, pace.campaignActive ? CAMPAIGN_PACING_FACTOR : 1);
        stats.capped += 1;
        continue;
      }
      if (pace.nextSlotMs > now.getTime()) {
        await prisma.scheduledMessage.updateMany({
          where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
          data: { sendAt: new Date(pace.nextSlotMs) },
        });
        // El siguiente de esta empresa va aún más tarde (goteo acumulativo).
        pace.nextSlotMs += pacingDelayMs(qc.pacing, pace.campaignActive ? CAMPAIGN_PACING_FACTOR : 1);
        stats.paced += 1;
        continue;
      }
    }

    // Claim optimista: solo procede quien logra pasarlo de PENDING a SENT
    const claim = await prisma.scheduledMessage.updateMany({
      where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
      data: { status: ScheduledMessageStatus.SENT, sentAt: new Date() },
    });
    if (claim.count === 0) continue;

    try {
      // Timeout de bloque de flujo: no envía un mensaje fijo, reanuda el motor
      // por la rama "sin responder" del bloque que quedó esperando.
      if (msg.type === ScheduledMessageType.FLOW_TIMEOUT) {
        await resumeFlowOnTimeout(msg);
        continue;
      }

      // Reintento de validación de pago: re-corre el matching y, si aparece,
      // aprueba y entrega; si no, deriva a un asesor (no es un mensaje fijo).
      if (msg.type === ScheduledMessageType.PAYMENT_RECHECK) {
        await recheckPayment({
          companyId: msg.companyId,
          customerId: msg.customerId,
          conversationId: msg.conversationId,
          metadata: msg.metadata,
        });
        continue;
      }

      // Revisión con IA (opcional, apagada por defecto): va DESPUÉS del claim para que
      // dos pasadas del cron no paguen dos consultas. Si la IA dice que no conviene,
      // la fila queda CANCELLED con el motivo, no consume ritmo y el dueño ve una nota.
      if (SEQUENCE_TYPES.includes(msg.type)) {
        const qc = await getQuietConfig(msg.companyId, quietCache);
        if (qc.smart.aiReview.enabled) {
          const verdict = await reviewReminderBeforeSend(msg, { smart: qc.smart, tz: qc.tz, now, usage: aiReviewUsage });
          if (verdict.reviewed && !verdict.send) {
            stats.aiSkipped += 1;
            if (msg.conversationId) {
              await recordMessage({
                companyId: msg.companyId,
                customerId: msg.customerId,
                conversationId: msg.conversationId,
                role: "SYSTEM",
                message: `🤖 Recordatorio no enviado (revisión con IA): ${verdict.reason}.`,
                rawPayload: { source: "reminder-ai-review" },
              }).catch(() => undefined);
            }
            console.log(`[scheduler] recordatorio ${msg.type} omitido por revisión IA cliente=${msg.customerId}: ${verdict.reason}`);
            continue;
          }
        }
      }

      if (!senderCache.has(paceKey)) {
        senderCache.set(paceKey, await loadWhatsappSender(msg.companyId, lineId ? { lineId } : undefined));
      }
      const sender = senderCache.get(paceKey);
      if (!sender) throw new Error("empresa sin WhatsappConfig activa");

      const to = msg.customer.phone.replace(/\D/g, "");

      // Ventana de 24h de Meta: un recordatorio libre fuera de ventana sería
      // rechazado (131047). Con plantilla de respaldo configurada se envía la
      // plantilla; sin ella, FAILED con la razón visible en el panel.
      if (sender.provider === "META" && !(await isWithin24hWindow(msg.companyId, msg.customerId))) {
        const qc = await getQuietConfig(msg.companyId, quietCache);
        if (!qc.metaTemplate) throw new Error(META_WINDOW_REASON);
        const params = substituteTemplateParams(qc.metaTemplate.params, { nombre: msg.customer.name });
        const tplSent = await metaWa.sendTemplate(sender, to, qc.metaTemplate.name, qc.metaTemplate.language, params);
        if (msg.conversationId) {
          await recordMessage({
            companyId: msg.companyId,
            customerId: msg.customerId,
            conversationId: msg.conversationId,
            role: "ASSISTANT",
            message: `📋 Plantilla de Meta "${qc.metaTemplate.name}" enviada (recordatorio fuera de la ventana de 24h).`,
            // Con el id de Meta, el webhook de estados le pone las aspas.
            gatewayId: tplSent.wamid,
            deliveryStatus: tplSent.wamid ? "pending" : null,
            rawPayload: { source: NO_RETRY_SOURCES.metaTemplate },
          });
        }
        sentToCustomer.add(custKey);
        markSent(pace, qc.pacing);
        continue;
      }

      if (msg.type === ScheduledMessageType.WEB_CART) {
        // Carrito web: confirmar que el pedido sigue pendiente, armar el texto con el
        // link personal y dejar el contexto de esa compra en el chat para el agente.
        const prepared = await prepareWebCartMessage(msg).catch((err) => ({ cancel: err instanceof Error ? err.message : "no se pudo armar el mensaje" }));
        if ("cancel" in prepared) {
          await prisma.scheduledMessage.updateMany({
            where: { id: msg.id, status: ScheduledMessageStatus.PENDING },
            data: { status: ScheduledMessageStatus.CANCELLED, failureReason: prepared.cancel },
          });
          stats.cancelled += 1;
          continue;
        }
        msg.body = prepared.body;
      } else if (hasLinkVar(msg.body)) {
        // {link_oferta}: link de compra PERSONAL de este cliente, creado al enviar (así la
        // vigencia cuenta desde ahora). Sin código usa el producto del recordatorio y, si
        // el paso trae precio de oferta, ese precio; {link_oferta:CODIGO} usa su plantilla.
        const md = (msg.metadata ?? {}) as { productId?: string | null; offerPrice?: string | number | null };
        const offerNum = Number(String(md.offerPrice ?? "").replace(/[^0-9.]/g, ""));
        const rendered = await renderLinkVars(msg.body, {
          companyId: msg.companyId,
          customerId: msg.customerId,
          offer: md.productId
            ? { productId: md.productId, discountType: offerNum > 0 ? "PRICE" : "NONE", discountValue: offerNum > 0 ? offerNum : null, origin: "recordatorio" }
            : null,
        });
        msg.body = rendered.text;
      }

      // Spintax {a|b} resuelto AL ENVIAR: dos clientes no reciben el mismo texto.
      // Variables que guardaron las Acciones HTTP ({{var.reservaCodigo}}) y luego el spintax.
      const rawBody = applySpintax(await fillCustomerVars(msg.body, msg.customerId));
      const body = (await applyFirma(msg.companyId, rawBody)) ?? rawBody;
      // El número de seguimiento del envío se guarda con el mensaje: de ahí salen las aspas.
      let sentResult: { gatewayId: string | null };
      if (msg.mediaUrl) {
        // El tipo de media va en metadata (image|video|audio|pdf); default image.
        const mediaType = (msg.metadata as { mediaType?: string } | null)?.mediaType || "image";
        sentResult = await sendMedia(sender, to, stickerSafeKind(mediaKindFor(mediaType), msg.mediaUrl), msg.mediaUrl, body);
      } else {
        sentResult = await sendText(sender, to, body);
      }

      // Registrar en la conversación para que aparezca en el panel
      if (msg.conversationId) {
        await recordMessage({
          companyId: msg.companyId,
          customerId: msg.customerId,
          conversationId: msg.conversationId,
          role: "ASSISTANT",
          message: body,
          mediaUrl: msg.mediaUrl,
          // Sticker de la galería: se guarda con su tipo para que el panel lo pinte como sticker.
          ...(msg.mediaUrl && isStickerType((msg.metadata as { mediaType?: string } | null)?.mediaType) && isStickerGalleryUrl(msg.mediaUrl)
            ? { mediaType: "sticker" }
            : {}),
          gatewayId: sentResult.gatewayId,
          deliveryStatus: sentResult.gatewayId ? "pending" : null,
          // Marca de recordatorio: el revisor de entrega le pone estado pero NO lo reenvía.
          rawPayload: { source: NO_RETRY_SOURCES.reminder },
        });
      }

      // Más mensajes del MISMO paso (texto + audio + texto): salen seguidos, en orden,
      // con la pausa entre mensajes del negocio. Si uno falla se sigue con el resto:
      // el paso ya salió y no debe reintentarse entero.
      const extras = extraMessagesFrom((msg.metadata as { extraMessages?: unknown } | null)?.extraMessages);
      if (extras.length) {
        const gapMs = await companyGapMs(msg.companyId, gapCache);
        const failedExtras: number[] = [];
        for (let i = 0; i < extras.length; i++) {
          const extra = extras[i];
          await new Promise((r) => setTimeout(r, gapMs));
          try {
            const text = extra.message.trim() ? applySpintax(await fillCustomerVars(extra.message, msg.customerId)) : "";
            const extraBody = text ? ((await applyFirma(msg.companyId, text)) ?? text) : "";
            const extraSent = extra.mediaUrl
              ? await sendMedia(sender, to, stickerSafeKind(mediaKindFor(extra.mediaType || "image"), extra.mediaUrl), extra.mediaUrl, extraBody || undefined)
              : await sendText(sender, to, extraBody);
            if (msg.conversationId) {
              await recordMessage({
                companyId: msg.companyId,
                customerId: msg.customerId,
                conversationId: msg.conversationId,
                role: "ASSISTANT",
                message: extraBody,
                mediaUrl: extra.mediaUrl,
                ...(extra.mediaUrl && isStickerType(extra.mediaType) && isStickerGalleryUrl(extra.mediaUrl) ? { mediaType: "sticker" } : {}),
                gatewayId: extraSent.gatewayId,
                deliveryStatus: extraSent.gatewayId ? "pending" : null,
                rawPayload: { source: NO_RETRY_SOURCES.reminder },
              });
            }
          } catch (err) {
            failedExtras.push(i + 2);
            console.warn(`[scheduler] mensaje adicional ${i + 2} del paso no salió (${msg.id}):`, err instanceof Error ? err.message : err);
          }
        }
        if (failedExtras.length) {
          await prisma.scheduledMessage
            .update({ where: { id: msg.id }, data: { failureReason: `enviado, pero no salió el mensaje ${failedExtras.join(", ")} del paso` } })
            .catch(() => undefined);
        }
      }

      // Oferta ESCALONADA: al ENVIARSE este paso, el precio ofrecido queda activo
      // SOLO para este cliente — el agente lo presenta, cobra y valida en su
      // conversación (state.activeOffer) y el carrito se reprecia si ya tenía
      // el producto. Best-effort: si falla, el recordatorio igual se envió.
      const offerMeta = msg.metadata as { offerPrice?: string; productId?: string } | null;
      if (offerMeta?.offerPrice) {
        try {
          const offerNum = Number(String(offerMeta.offerPrice).replace(/[^0-9.]/g, ""));
          const offerCompany = await prisma.company.findUnique({ where: { id: msg.companyId }, select: { currency: true } });
          const priceText = offerNum > 0 ? `${symbolFor(offerCompany?.currency)} ${offerNum.toFixed(2)}` : null;
          if (priceText) {
            // Nunca retroceder: si el cliente ya tiene activa una oferta MENOR, se conserva.
            let keepLower = false;
            if (msg.conversationId) {
              const row = await prisma.conversation.findUnique({
                where: { id: msg.conversationId },
                select: { state: true },
              });
              const state = (row?.state ?? {}) as Record<string, unknown>;
              const current = priceNumber((state.activeOffer as { priceText?: unknown } | null)?.priceText);
              keepLower = current !== null && current < offerNum;
              if (!keepLower) {
                state.activeOffer = {
                  productId: offerMeta.productId ?? null,
                  priceText,
                  at: new Date().toISOString(),
                  source: "reminder",
                };
                await prisma.conversation.update({
                  where: { id: msg.conversationId },
                  data: { state: state as Prisma.InputJsonValue },
                });
              }
            }
            if (!keepLower && offerMeta.productId) {
              await setCartUnitPrice(msg.companyId, msg.customerId, offerMeta.productId, priceText);
            }
            console.log(
              keepLower
                ? `[scheduler] oferta escalonada ${priceText} NO aplicada: el cliente ya tiene una menor cliente=${msg.customerId}`
                : `[scheduler] oferta escalonada activada (${priceText}) cliente=${msg.customerId}`,
            );
          }
        } catch (err) {
          console.warn("[scheduler] no se pudo activar la oferta del recordatorio:", err instanceof Error ? err.message : err);
        }
      }

      // Marcar que este cliente ya recibió un recordatorio visible en esta pasada
      // (los siguientes se reprograman para no encimarse).
      sentToCustomer.add(custKey);
      if (pace) markSent(pace, (await getQuietConfig(msg.companyId, quietCache)).pacing);
    } catch (err) {
      // El gateway dice que la cuenta está desconectada: no es un fallo del recordatorio.
      // Vuelve a espera y la línea se anota caída ya, para que los siguientes ni lo intenten.
      if (!isInternal && isDisconnectedError(err instanceof Error ? err.message : null)) {
        await prisma.scheduledMessage.update({
          where: { id: msg.id },
          data: { status: ScheduledMessageStatus.PENDING, sentAt: null, ...holdData(msg, now, HOLD_REASON_DOWN) },
        });
        await markLineDownNow(msg.companyId, lineId, now);
        senderCache.delete(paceKey);
        stats.held += 1;
        continue;
      }
      stats.failed += 1;
      await prisma.scheduledMessage.update({
        where: { id: msg.id },
        data: {
          status: ScheduledMessageStatus.FAILED,
          failureReason: err instanceof Error ? err.message : "envío falló",
        },
      });
    }
  }

  if (stats.sent || stats.paced || stats.capped || stats.spread || stats.failed || stats.collapsed || stats.expired || stats.aiSkipped || stats.held) {
    console.log(
      `[scheduler] pasada due=${due.length} enviados=${stats.sent}${stats.held ? ` en-espera-por-linea=${stats.held}` : ""} pacing=${stats.paced} tope=${stats.capped} dispersados=${stats.spread} cancelados=${stats.cancelled} colapsados=${stats.collapsed} vencidos=${stats.expired} omitidosIA=${stats.aiSkipped} fallidos=${stats.failed}`,
    );
  }

  /** Tras un envío visible: avanza el slot de la empresa y cuenta para el tope. */
  function markSent(p: CompanyPace | null, pacing: ReminderPacing): void {
    stats.sent += 1;
    if (!p) return;
    p.sentLastHour += 1;
    p.nextSlotMs = Date.now() + pacingDelayMs(pacing, p.campaignActive ? CAMPAIGN_PACING_FACTOR : 1);
  }
}

/**
 * Colapso + vencimiento de un paso de secuencia que está por enviarse.
 * - Vence si lleva > REMINDER_MAX_LATE_HOURS de atraso y hay un paso más nuevo
 *   pendiente (vencido o futuro), o > REMINDER_MAX_LATE_LAST_HOURS en cualquier caso.
 * - Si hay varios pasos vencidos del mismo cliente, gana el más reciente; los
 *   demás se cancelan. El precio de la oferta escalonada más avanzada entre los
 *   vencidos se traslada al ganador si este no trae uno.
 * Devuelve "skip" si la fila actual no debe enviarse.
 */
async function collapseOverdueSiblings(
  msg: DueRow,
  now: Date,
  stats: { collapsed: number; expired: number },
  batchById: Map<string, DueRow>,
): Promise<"send" | "skip"> {
  // Se excluye en JS el mensaje pospuesto (el filtro JSON de Prisma no ve claves ausentes).
  const siblings = (
    await prisma.scheduledMessage.findMany({
      where: { companyId: msg.companyId, customerId: msg.customerId, type: msg.type, status: ScheduledMessageStatus.PENDING },
      orderBy: { sendAt: "asc" },
      select: { id: true, sendAt: true, metadata: true },
    })
  ).filter((r) => !isPostponed(r));
  const me = siblings.find((r) => r.id === msg.id) ?? { id: msg.id, sendAt: msg.sendAt, metadata: msg.metadata };
  const nowMs = now.getTime();
  const lateMs = nowMs - dueAtOf(me);
  const hasNewer = siblings.some((r) => r.id !== me.id && isNewer(r, me));
  if (lateMs > MAX_LATE_LAST_MS || (lateMs > MAX_LATE_MS && hasNewer)) {
    await prisma.scheduledMessage.updateMany({
      where: { id: me.id, status: ScheduledMessageStatus.PENDING },
      data: {
        status: ScheduledMessageStatus.CANCELLED,
        failureReason: hasNewer
          ? "venció: se envía el paso más reciente de la secuencia"
          : `venció: más de ${env.REMINDER_MAX_LATE_LAST_HOURS} h de atraso`,
      },
    });
    stats.expired += 1;
    return "skip";
  }

  // "Vencido" = su hora PLANIFICADA ya pasó (sendAt puede estar corrido unos
  // segundos/minutos por el pacing y aun así el paso está atrasado).
  const overdue = siblings.filter((r) => dueAtOf(r) <= nowMs);
  if (overdue.length <= 1) return "send";
  // Sin atraso real (pasos puestos seguidos a propósito): no se descarta ninguno. Sale
  // primero el paso más antiguo; el siguiente espera a la próxima pasada del worker.
  const oldest = overdue.reduce((best, r) => (isNewer(best, r) ? r : best));
  if (nowMs - dueAtOf(oldest) <= COLLAPSE_MIN_LATE_MS) return oldest.id === me.id ? "send" : "skip";
  const winner = overdue.reduce((best, r) => (isNewer(r, best) ? r : best));
  const losers = overdue.filter((r) => r.id !== winner.id);
  const carrier = overdue
    .filter((r) => priceNumber(metaOf(r).offerPrice) !== null)
    .reduce<(typeof overdue)[number] | null>((best, r) => (!best || isNewer(r, best) ? r : best), null);
  const winnerStep = stepIndexOf(winner);
  await prisma.scheduledMessage.updateMany({
    where: { id: { in: losers.map((r) => r.id) }, status: ScheduledMessageStatus.PENDING },
    data: {
      status: ScheduledMessageStatus.CANCELLED,
      failureReason: `colapsado: se envía el paso${winnerStep !== null ? ` ${winnerStep + 1}` : ""} más reciente (el cliente tenía ${overdue.length} atrasados)`,
    },
  });
  stats.collapsed += losers.length;
  // Oferta escalonada: el ganador hereda el precio del paso vencido más avanzado que la traía.
  if (carrier && carrier.id !== winner.id && priceNumber(metaOf(winner).offerPrice) === null) {
    const carried = metaOf(carrier);
    const merged = { ...metaOf(winner), offerPrice: carried.offerPrice, carriedFromStep: stepIndexOf(carrier), productId: metaOf(winner).productId ?? carried.productId ?? null };
    await prisma.scheduledMessage.update({ where: { id: winner.id }, data: { metadata: merged as Prisma.InputJsonValue } });
    // El ganador puede venir más adelante en este mismo lote: actualizar su copia en memoria.
    const inBatch = batchById.get(winner.id);
    if (inBatch) inBatch.metadata = merged as Prisma.JsonValue;
    if (winner.id === me.id) msg.metadata = merged as Prisma.JsonValue;
  }
  if (winner.id !== me.id) return "skip";
  return "send";
}
