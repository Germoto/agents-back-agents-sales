/**
 * Grupos de WhatsApp (solo gateway SMS Tools): grupos guardados del negocio y cola
 * de «agregar al cliente X al grupo Y». Nadie llama al gateway directo: todo pedido
 * (venta, botón, lote, flujo, agente, Copiloto) es una fila de WhatsappGroupMember.
 *
 * - Hay UNA cola por número (la principal y cada línea adicional despachan los grupos
 *   que administran) y sale de a un contacto, nunca dos seguidos: minutos entre altas
 *   (30 de fábrica, mínimo 15), tope diario y horario (reglas en group-pacing.ts).
 *   Con un alta por minuto WhatsApp bloqueó el número; ningún camino se salta la cola.
 * - Grupo de compradores por línea: quien compra entra al grupo marcado de la línea
 *   donde compró; sin grupo marcado en esa línea, al del producto, como siempre.
 * - Prioridad por niveles: venta y cobro, luego presentación/agente/flujo, luego las
 *   altas a mano y al final el lote del CRM. `immediate` solo intenta salir ya si el
 *   hueco está cumplido.
 * - Antes de cada alta se consulta el grupo (groupinfo): suspendido pausa ese grupo;
 *   sin admin, se invita con el link guardado (o se pausa si no hay link); quien ya es
 *   participante se marca sin llamar al gateway. Al llegar a 980 participantes se avisa.
 * - Un 500 del gateway (bloqueo o cuenta desconectada) pausa las altas de TODO el
 *   negocio (24 h, o 30 min si está desconectada); 401/403/404 pausan el grupo.
 * - Número oculto: no va a groupadd; se le envía el link del grupo por mensaje.
 * - No hay reintentos automáticos, y quien salió del grupo no se vuelve a agregar.
 */

import { Prisma, WhatsappGroupAddSource, WhatsappGroupMemberStatus } from "@prisma/client";
import { AppError } from "../../lib/app-error";
import { prisma } from "../../lib/prisma";
import type { ProductGroupConfig } from "../../lib/product";
import { smsTools, type SmsToolsGroupAddResult, type SmsToolsGroupInfo } from "../../lib/smstools-client";
import { SOCKET_EVENTS, socketService } from "../../lib/socket";
import { notifyOwner, recordMessage, sendHumanReply } from "../agent/conversation.service";
import { GROUP_INVITE_SOURCE, inviteGroupOf } from "../agent/invite-delivery";
import { applySpintax } from "../agent/reminder-templates";
import { WA_CHANNEL, isWhatsappChannel, lineChannel, waChannelWhere } from "../../lib/wa-channel";
import { MAIN_LINE_LABEL, companyHasLines, getLine, lineCanSend, listLines } from "../whatsapp-lines/lines.core";
import {
  BLOCK_PAUSE_MS,
  DEFAULT_GROUP_PACING,
  DISCONNECTED_RECHECK_MS,
  GROUP_MAX_PARTICIPANTS,
  GROUP_PACING_LIMITS,
  SOURCE_TIERS,
  buildLinkMessage,
  estimateMinutes,
  isHiddenNumber,
  isInviteLink,
  nearFullStep,
  nextAddWaitMs,
  pickSaleGroups,
  tierOf,
  normalizePacing,
  pauseKindFor,
  pauseOf,
  type GroupHours,
  type GroupPacing,
  type GroupPause,
  type GroupPauseKind,
} from "./group-pacing";

const TRANSIENT_RETRY_MS = 5 * 60_000;
const STALE_CLAIM_MS = 10 * 60_000;
/** El link de invitación de una venta recién hecha espera a que termine la entrega. */
const LINK_AFTER_SALE_MS = 2 * 60_000;

/** Estados en los que el cliente ya está (o ya fue invitado) y no hay nada que hacer. */
const SETTLED: WhatsappGroupMemberStatus[] = ["AGREGADO", "INVITADO", "YA_ESTABA"];
const IN_QUEUE: WhatsappGroupMemberStatus[] = ["PENDIENTE", "PROCESANDO"];

/** Candado en memoria por negocio (y por línea adicional): una sola alta a la vez por número. */
const processing = new Set<string>();

type Creds = { apiUrl: string; secret: string; account: string };

/** Credenciales del gateway si el canal del negocio es SMS Tools y está completo. */
export async function loadGroupCreds(companyId: string, lineId?: string | null): Promise<Creds | null> {
  const wa = await prisma.whatsappConfig.findUnique({
    where: { companyId },
    select: { provider: true, apiUrl: true, secret: true, account: true, provisionPending: true },
  });
  if (!wa || wa.provider !== "SMSTOOLS" || wa.provisionPending || !wa.apiUrl || !wa.secret || !wa.account) return null;
  if (lineId) {
    // Grupo de una línea adicional: se opera con la cuenta de ESA línea, nunca con otra.
    const line = await getLine(companyId, lineId);
    return lineCanSend(line) ? { apiUrl: wa.apiUrl, secret: wa.secret, account: line!.account! } : null;
  }
  return { apiUrl: wa.apiUrl, secret: wa.secret, account: wa.account };
}

export async function requireGroupCreds(companyId: string, lineId?: string | null): Promise<Creds> {
  const creds = await loadGroupCreds(companyId, lineId);
  if (!creds) {
    throw new AppError(
      lineId && (await loadGroupCreds(companyId))
        ? "La línea de este grupo no está vinculada o está apagada. Revísala en Canales → WhatsApp → Líneas."
        : "Los grupos de WhatsApp solo funcionan con el canal SMS Tools conectado.",
      400,
    );
  }
  return creds;
}

/** Valida que la línea sea de este negocio. null/undefined = línea principal. */
export async function requireLane(companyId: string, lineId: string | null | undefined): Promise<string | null> {
  if (!lineId) return null;
  const line = await getLine(companyId, lineId);
  if (!line || line.archivedAt) throw new AppError("Línea no encontrada", 404);
  return line.id;
}

/** Con líneas adicionales, cada número cuenta sus altas aparte; sin ellas no se filtra nada. */
async function laneOf(companyId: string, lineId: string | null): Promise<{ lineId: string | null } | undefined> {
  return (await companyHasLines(companyId)) ? { lineId } : undefined;
}

export async function groupsSupported(companyId: string): Promise<boolean> {
  return (await loadGroupCreds(companyId)) !== null;
}

export async function requireGroup(companyId: string, groupId: string) {
  const group = await prisma.whatsappGroup.findFirst({ where: { id: groupId, companyId } });
  if (!group) throw new AppError("Grupo no encontrado", 404);
  return group;
}

// ---------------------------------------------------------------------------
// Ritmo de altas (por negocio)
// ---------------------------------------------------------------------------

export { DEFAULT_GROUP_PACING, GROUP_PACING_LIMITS, estimateMinutes, normalizePacing, type GroupPacing };
export { GROUP_MAX_PARTICIPANTS, GROUP_NEAR_FULL, nearFullStep, pickSaleGroups } from "./group-pacing";

function rawPacingObj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

/** Ritmo, pausa de la cuenta y zona horaria del negocio en una sola lectura. */
async function loadQueueSettings(companyId: string, now = new Date(), lineId: string | null = null) {
  const [wa, company] = await Promise.all([
    // Una línea adicional guarda su propio ritmo y su propia pausa.
    lineId
      ? prisma.whatsappLine.findFirst({ where: { id: lineId, companyId }, select: { groupAddPacing: true } })
      : prisma.whatsappConfig.findUnique({ where: { companyId }, select: { groupAddPacing: true } }),
    prisma.company.findUnique({ where: { id: companyId }, select: { timezone: true } }),
  ]);
  return {
    raw: wa?.groupAddPacing ?? null,
    pacing: normalizePacing(wa?.groupAddPacing),
    pause: pauseOf(wa?.groupAddPacing, now),
    timeZone: company?.timezone || "America/Lima",
  };
}

/** Guarda el ritmo (y la pausa) de la línea principal o de una adicional. */
async function storePacing(companyId: string, lineId: string | null, value: Prisma.InputJsonValue): Promise<void> {
  if (lineId) await prisma.whatsappLine.updateMany({ where: { id: lineId, companyId }, data: { groupAddPacing: value } });
  else await prisma.whatsappConfig.update({ where: { companyId }, data: { groupAddPacing: value } });
}

export async function loadGroupPacing(companyId: string, lineId: string | null = null): Promise<GroupPacing> {
  return (await loadQueueSettings(companyId, new Date(), lineId)).pacing;
}

/** Pausa vigente de las altas del negocio (bloqueo de 24 h o cuenta desconectada). */
export async function loadGroupPause(companyId: string, lineId: string | null = null): Promise<GroupPause | null> {
  return (await loadQueueSettings(companyId, new Date(), lineId)).pause;
}

export async function saveGroupPacing(
  companyId: string,
  patch: { gapMinutes?: number; perDay?: number; hours?: Partial<GroupHours> },
  lineId: string | null = null,
): Promise<GroupPacing> {
  await requireGroupCreds(companyId);
  const { raw, pacing } = await loadQueueSettings(companyId, new Date(), lineId);
  const next = normalizePacing({ ...pacing, ...patch, hours: { ...pacing.hours, ...(patch.hours ?? {}) } });
  // La pausa de la cuenta vive en el mismo JSON: guardar el ritmo no la borra.
  const keep = rawPacingObj(raw);
  const stored = {
    ...next,
    ...(typeof keep.pausedUntil === "string" ? { pausedUntil: keep.pausedUntil, pauseKind: keep.pauseKind, pauseReason: keep.pauseReason } : {}),
  };
  await storePacing(companyId, lineId, stored as Prisma.InputJsonValue);
  return next;
}

/**
 * Detiene las altas de TODO el negocio (no de un grupo). Un 500 del gateway es señal de
 * bloqueo de WhatsApp: se espera 24 h. La cola sigue aceptando pedidos y al terminar
 * retoma con el mismo espaciado. Avisa al dueño una sola vez por pausa.
 */
async function pauseAccount(companyId: string, kind: GroupPauseKind, reason: string, lineId: string | null = null): Promise<void> {
  const now = new Date();
  const { raw, pacing } = await loadQueueSettings(companyId, now, lineId);
  const prev = rawPacingObj(raw);
  // Reaviso solo si es una pausa nueva (la de «desconectado» se renueva cada 30 min en silencio).
  const prevUntil = typeof prev.pausedUntil === "string" ? new Date(prev.pausedUntil).getTime() : 0;
  const renewing = prev.pauseKind === kind && now.getTime() - prevUntil < 2 * DISCONNECTED_RECHECK_MS;
  const until = new Date(now.getTime() + (kind === "desconectado" ? DISCONNECTED_RECHECK_MS : BLOCK_PAUSE_MS));
  await storePacing(companyId, lineId, { ...pacing, pausedUntil: until.toISOString(), pauseKind: kind, pauseReason: reason } as Prisma.InputJsonValue);
  socketService.emitToCompany(companyId, SOCKET_EVENTS.GROUP_UPDATED, { members: true });
  if (renewing) return;
  // En una línea adicional el aviso dice cuál: las demás siguen con sus altas.
  const lineLabel = lineId ? (await getLine(companyId, lineId))?.label ?? null : null;
  const where = lineLabel ? ` (línea «${lineLabel}»)` : "";
  void notifyOwner(
    companyId,
    kind === "desconectado"
      ? `⚠️ *Altas a grupos en espera${where}*\n${lineLabel ? "Esa línea de WhatsApp está desconectada" : "Tu WhatsApp está desconectado"}. Vuelve a conectarlo en Canales → WhatsApp: las altas pendientes se retoman solas, espaciadas.`
      : `⚠️ *Altas a grupos en pausa por 24 horas${where}*\nWhatsApp rechazó un alta. ${reason}\nPara cuidar ${lineLabel ? "ese" : "tu"} número no se agrega a nadie hasta mañana. Los pedidos nuevos quedan en cola y saldrán espaciados.`,
    { lineId },
  ).catch(() => undefined);
}

/** «Reanudar ahora»: quita la pausa de la cuenta. El hueco entre altas se sigue respetando. */
export async function resumeAccount(companyId: string, lineId: string | null = null): Promise<{ pacing: GroupPacing; pause: null }> {
  await requireGroupCreds(companyId);
  const { pacing } = await loadQueueSettings(companyId, new Date(), lineId);
  await storePacing(companyId, lineId, pacing as Prisma.InputJsonValue);
  return { pacing, pause: null };
}

/** Altas enviadas al gateway por el negocio en la última hora y en las últimas 24 h. */
export async function groupAddUsage(companyId: string, now = new Date(), lane?: { lineId: string | null }) {
  // `lane` solo llega en negocios con líneas adicionales: cuenta las altas de ese número.
  const ofLane = lane ? { group: { lineId: lane.lineId } } : {};
  const [lastHour, lastDay, last] = await Promise.all([
    prisma.whatsappGroupMember.count({ where: { companyId, ...ofLane, claimedAt: { gt: new Date(now.getTime() - 60 * 60_000) } } }),
    prisma.whatsappGroupMember.count({ where: { companyId, ...ofLane, claimedAt: { gt: new Date(now.getTime() - 24 * 60 * 60_000) } } }),
    prisma.whatsappGroupMember.findFirst({
      where: { companyId, ...ofLane, claimedAt: { not: null } },
      orderBy: { claimedAt: "desc" },
      select: { claimedAt: true },
    }),
  ]);
  return { lastHour, lastDay, lastAt: last?.claimedAt ?? null };
}

// ---------------------------------------------------------------------------
// Grupos guardados
// ---------------------------------------------------------------------------

type Counters = { agregados: number; invitados: number; pendientes: number; enEspera: number; fallidos: number };

function emptyCounters(): Counters {
  return { agregados: 0, invitados: 0, pendientes: 0, enEspera: 0, fallidos: 0 };
}

function addCount(c: Counters, status: WhatsappGroupMemberStatus, n: number) {
  if (status === "AGREGADO" || status === "YA_ESTABA") c.agregados += n;
  else if (status === "INVITADO") c.invitados += n;
  else if (status === "PENDIENTE" || status === "PROCESANDO") c.pendientes += n;
  else if (status === "EN_ESPERA") c.enEspera += n;
  else if (status === "FALLIDO") c.fallidos += n;
}

export async function listSavedGroups(companyId: string) {
  // Con líneas adicionales, lo de arriba (ritmo, uso, pausa, cola) es de la línea principal.
  const mainLane = await laneOf(companyId, null);
  const [supported, groups, counts, settings, usage] = await Promise.all([
    groupsSupported(companyId),
    prisma.whatsappGroup.findMany({ where: { companyId }, orderBy: { createdAt: "asc" } }),
    prisma.whatsappGroupMember.groupBy({ by: ["groupId", "status"], where: { companyId }, _count: { _all: true } }),
    loadQueueSettings(companyId),
    groupAddUsage(companyId, new Date(), mainLane),
  ]);
  const pacing = settings.pacing;
  const byGroup = new Map<string, Counters>();
  for (const row of counts) {
    const c = byGroup.get(row.groupId) ?? emptyCounters();
    addCount(c, row.status, row._count._all);
    byGroup.set(row.groupId, c);
  }
  // No leídos del chat de grupo: mensajes ajenos posteriores a la última lectura.
  const unread = new Map<string, number>();
  await Promise.all(
    groups
      .filter((g) => g.chatEnabled)
      .map(async (g) =>
        unread.set(
          g.id,
          await prisma.whatsappGroupMessage.count({
            where: {
              groupId: g.id,
              kind: "MENSAJE",
              fromMe: false,
              ...(g.lastReadAt ? { createdAt: { gt: g.lastReadAt } } : {}),
            },
          }),
        ),
      ),
  );
  const pendingOf = (lineId: string | null | undefined) =>
    groups.filter((g) => lineId === undefined || (g.lineId ?? null) === lineId).reduce((sum, g) => sum + (byGroup.get(g.id)?.pendientes ?? 0), 0);
  const totalPending = pendingOf(mainLane ? null : undefined);
  // Ritmo, uso y pausa de cada línea adicional (cada número cuida su propio límite).
  const lanes = mainLane
    ? await Promise.all(
        (await listLines(companyId))
          .filter((l) => !l.archivedAt)
          .map(async (l) => {
            const [s, u] = await Promise.all([loadQueueSettings(companyId, new Date(), l.id), groupAddUsage(companyId, new Date(), { lineId: l.id })]);
            const pending = pendingOf(l.id);
            return {
              lineId: l.id,
              label: l.label,
              pacing: s.pacing,
              usage: { lastHour: u.lastHour, lastDay: u.lastDay, lastAt: u.lastAt },
              pause: s.pause ? { until: s.pause.until, kind: s.pause.kind, reason: s.pause.reason } : null,
              queue: { pending, etaMinutes: estimateMinutes(pending, s.pacing) },
            };
          }),
      )
    : null;
  const pacingOfLane = new Map((lanes ?? []).map((l) => [l.lineId, l.pacing]));
  return {
    supported,
    lanes,
    pacing,
    usage: { lastHour: usage.lastHour, lastDay: usage.lastDay, lastAt: usage.lastAt },
    // Pausa de la cuenta (bloqueo de 24 h o WhatsApp desconectado): la cola acepta pero no envía.
    pause: settings.pause ? { until: settings.pause.until, kind: settings.pause.kind, reason: settings.pause.reason } : null,
    queue: { pending: totalPending, etaMinutes: estimateMinutes(totalPending, pacing) },
    groups: groups.map((g) => {
      const counters = byGroup.get(g.id) ?? emptyCounters();
      return {
        id: g.id,
        gid: g.gid,
        name: g.name,
        lineId: g.lineId,
        buyersGroup: g.buyersGroup,
        pausedReason: g.pausedReason,
        pausedAt: g.pausedAt,
        nextBatchAt: g.nextBatchAt,
        counters,
        etaMinutes: estimateMinutes(counters.pendientes, (g.lineId ? pacingOfLane.get(g.lineId) : null) ?? pacing),
        inviteMessage: g.inviteMessage,
        inviteLink: g.inviteLink,
        chatEnabled: g.chatEnabled,
        isAdmin: g.isAdmin,
        announce: g.announce,
        avatarUrl: g.avatarUrl,
        participantCount: g.participantCount,
        lastMessageAt: g.lastMessageAt,
        lastMessagePreview: g.lastMessagePreview,
        unread: unread.get(g.id) ?? 0,
      };
    }),
  };
}

/** Grupos de la cuenta en vivo, marcando cuáles ya están guardados. */
export async function listAvailableGroups(companyId: string, lineId: string | null = null) {
  const creds = await requireGroupCreds(companyId, await requireLane(companyId, lineId));
  const [live, saved] = await Promise.all([
    smsTools.getGroups(creds, creds.account),
    prisma.whatsappGroup.findMany({ where: { companyId }, select: { id: true, gid: true } }),
  ]);
  const savedByGid = new Map(saved.map((g) => [g.gid, g.id]));
  return live.map((g) => ({ gid: g.gid, name: g.name, savedId: savedByGid.get(g.gid) ?? null }));
}

export async function saveGroup(companyId: string, data: { gid: string; name: string; lineId?: string | null }) {
  // El grupo queda atado a la línea desde la que se guardó (vacío = principal). Un grupo
  // ya guardado conserva su línea.
  const lineId = await requireLane(companyId, data.lineId);
  await requireGroupCreds(companyId, lineId);
  return prisma.whatsappGroup.upsert({
    where: { companyId_gid: { companyId, gid: data.gid } },
    create: { companyId, gid: data.gid, name: data.name, lineId },
    update: { name: data.name },
  });
}

/**
 * Marca (o desmarca) el grupo como «grupo de compradores» de su línea: quien compra por
 * esa línea entra a este grupo, antes que al del producto. Uno por línea: al marcar uno
 * se desmarca el anterior de la misma línea.
 */
export async function setBuyersGroup(companyId: string, groupId: string, enabled: boolean) {
  const group = await requireGroup(companyId, groupId);
  const select = { id: true, name: true, lineId: true, buyersGroup: true } as const;
  if (!enabled) return prisma.whatsappGroup.update({ where: { id: groupId }, data: { buyersGroup: false }, select });
  const [, saved] = await prisma.$transaction([
    prisma.whatsappGroup.updateMany({
      where: { companyId, lineId: group.lineId, buyersGroup: true, id: { not: groupId } },
      data: { buyersGroup: false },
    }),
    prisma.whatsappGroup.update({ where: { id: groupId }, data: { buyersGroup: true }, select }),
  ]);
  return saved;
}

export async function removeGroup(companyId: string, groupId: string) {
  const group = await requireGroup(companyId, groupId);
  if (group.chatEnabled) {
    // Deja de vigilar el grupo en el gateway; si falla, se quita igual.
    const creds = await loadGroupCreds(companyId, group.lineId);
    if (creds) await smsTools.watchGroup(creds, creds.account, group.gid, false).catch(() => undefined);
  }
  await prisma.whatsappGroup.delete({ where: { id: groupId } });
}

export async function resumeGroup(companyId: string, groupId: string) {
  await requireGroup(companyId, groupId);
  return prisma.whatsappGroup.update({
    where: { id: groupId },
    data: { pausedReason: null, pausedAt: null, nextBatchAt: null },
  });
}

/** Tope del mensaje que acompaña la invitación. */
export const INVITE_MESSAGE_MAX = 1000;

/** Guarda (o apaga, con texto vacío) el mensaje que acompaña la invitación del grupo. */
export async function saveInviteMessage(companyId: string, groupId: string, message: string | null) {
  await requireGroup(companyId, groupId);
  const text = (message ?? "").trim().slice(0, INVITE_MESSAGE_MAX);
  const saved = await prisma.whatsappGroup.update({
    where: { id: groupId },
    data: { inviteMessage: text || null },
    select: { id: true, name: true, inviteMessage: true, inviteLink: true },
  });
  return saved;
}

/**
 * Guarda (o quita, con vacío) el link de invitación del grupo. Lo copia el dueño desde
 * WhatsApp; se usa para invitar por mensaje a los clientes con número oculto.
 */
export async function saveInviteLink(companyId: string, groupId: string, link: string | null) {
  await requireGroup(companyId, groupId);
  const value = (link ?? "").trim();
  if (value && !isInviteLink(value)) {
    throw new AppError("El link debe ser el de invitación del grupo (empieza con https://chat.whatsapp.com/).", 400);
  }
  return prisma.whatsappGroup.update({
    where: { id: groupId },
    data: { inviteLink: value || null },
    select: { id: true, name: true, inviteMessage: true, inviteLink: true },
  });
}

/**
 * Limpia la configuración de grupo de un producto antes de guardarla: solo quedan
 * ids de grupos guardados de ESTE negocio. undefined = no tocar; null = sin grupos.
 */
export async function cleanProductGroupConfig(
  companyId: string,
  cfg: ProductGroupConfig | null | undefined,
): Promise<ProductGroupConfig | null | undefined> {
  if (cfg === undefined) return undefined;
  if (cfg === null) return null;
  const wanted = [cfg.onSale, cfg.onPresentation, cfg.onPayment].filter((v): v is string => Boolean(v));
  if (wanted.length === 0) return null;
  const rows = await prisma.whatsappGroup.findMany({ where: { companyId, id: { in: wanted } }, select: { id: true } });
  const valid = new Set(rows.map((r) => r.id));
  const out: ProductGroupConfig = {};
  if (cfg.onSale && valid.has(cfg.onSale)) out.onSale = cfg.onSale;
  if (cfg.onPresentation && valid.has(cfg.onPresentation)) out.onPresentation = cfg.onPresentation;
  if (cfg.onPayment && valid.has(cfg.onPayment)) out.onPayment = cfg.onPayment;
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------------------
// Miembros
// ---------------------------------------------------------------------------

const STATUS_FILTERS: Record<string, WhatsappGroupMemberStatus[]> = {
  agregados: ["AGREGADO", "YA_ESTABA"],
  invitados: ["INVITADO"],
  pendientes: ["PENDIENTE", "PROCESANDO"],
  enEspera: ["EN_ESPERA"],
  fallidos: ["FALLIDO"],
  cancelados: ["CANCELADO"],
};

export type MemberFilter = keyof typeof STATUS_FILTERS;

export async function listMembers(
  companyId: string,
  groupId: string,
  opts: { filter?: string; search?: string; page: number; pageSize: number },
) {
  await requireGroup(companyId, groupId);
  const search = opts.search?.trim();
  const where: Prisma.WhatsappGroupMemberWhereInput = {
    companyId,
    groupId,
    ...(opts.filter && STATUS_FILTERS[opts.filter] ? { status: { in: STATUS_FILTERS[opts.filter] } } : {}),
    ...(search
      ? {
          OR: [
            { phone: { contains: search.replace(/\D/g, "") || search } },
            { customer: { name: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.whatsappGroupMember.count({ where }),
    prisma.whatsappGroupMember.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      skip: (opts.page - 1) * opts.pageSize,
      take: opts.pageSize,
      include: { customer: { select: { id: true, name: true, phone: true, waIsLid: true } } },
    }),
  ]);
  return {
    total,
    page: opts.page,
    pageSize: opts.pageSize,
    items: rows.map((m) => ({
      id: m.id,
      customerId: m.customerId,
      name: m.customer.name,
      phone: m.customer.waIsLid ? null : m.customer.phone,
      status: m.status,
      source: m.source,
      attempts: m.attempts,
      lastResult: m.lastResult,
      lastCode: m.lastCode,
      nextAttemptAt: m.nextAttemptAt,
      resolvedAt: m.resolvedAt,
      createdAt: m.createdAt,
    })),
  };
}

/** Grupos de un contacto (chips de la pestaña Contacto). */
export async function listCustomerGroups(companyId: string, customerId: string) {
  const rows = await prisma.whatsappGroupMember.findMany({
    where: { companyId, customerId },
    orderBy: { createdAt: "asc" },
    include: { group: { select: { id: true, name: true } } },
  });
  return rows.map((m) => ({
    memberId: m.id,
    groupId: m.groupId,
    groupName: m.group.name,
    status: m.status,
    lastResult: m.lastResult,
    updatedAt: m.updatedAt,
  }));
}

export async function retryMembers(companyId: string, groupId: string, memberIds?: string[]) {
  await requireGroup(companyId, groupId);
  const res = await prisma.whatsappGroupMember.updateMany({
    where: {
      companyId,
      groupId,
      // Quien salió del grupo (EN_ESPERA) no se vuelve a agregar: WhatsApp lo castiga.
      status: { in: ["FALLIDO", "CANCELADO"] },
      ...(memberIds?.length ? { id: { in: memberIds } } : { status: "FALLIDO" }),
      // Un número que WhatsApp ya rechazó («failed») no se vuelve a enviar: insistir es lo
      // que termina en bloqueo. Sí se reintenta lo que falló por nuestro lado (p. ej.
      // faltaba el link de invitación del grupo).
      OR: [{ lastResult: null }, { lastResult: { notIn: ["failed", HIDDEN_NUMBER] } }, { status: "CANCELADO" }],
    },
    data: { status: "PENDIENTE", attempts: 0, nextAttemptAt: new Date(), immediate: false, recheck: false },
  });
  return { requeued: res.count };
}

export async function cancelPending(companyId: string, groupId: string) {
  await requireGroup(companyId, groupId);
  // Los que solo se estaban re-consultando vuelven a «invitado»; el resto se cancela.
  const back = await prisma.whatsappGroupMember.updateMany({
    where: { companyId, groupId, status: "PENDIENTE", recheck: true },
    data: { status: "INVITADO", recheck: false },
  });
  const res = await prisma.whatsappGroupMember.updateMany({
    where: { companyId, groupId, status: "PENDIENTE" },
    data: { status: "CANCELADO", resolvedAt: new Date() },
  });
  return { cancelled: res.count, restored: back.count };
}

/**
 * «Actualizar estado»: consulta los participantes del grupo (groupinfo) y marca como
 * agregado a cada invitado que ya entró. No reenvía números al gateway.
 */
export async function refreshInvited(companyId: string, groupId: string) {
  const group = await requireGroup(companyId, groupId);
  // Primero lo que no depende del gateway: invitaciones por link que no se entregaron.
  const failed = await settleFailedInviteLinks(companyId, groupId).catch(() => 0);
  const creds = await requireGroupCreds(companyId, group.lineId);
  const info = await smsTools.getGroupInfo(creds, creds.account, group.gid);
  if (!info) throw new AppError("El proveedor no devolvió los datos del grupo.", 502);
  await checkNearFull(await prisma.whatsappGroup.update({ where: { id: groupId }, data: groupInfoData(info) }));
  const updated = await settleParticipants(groupId, info);
  return { queued: 0, updated: updated.joined, failed, etaMinutes: 0 };
}

// ---------------------------------------------------------------------------
// Encolar
// ---------------------------------------------------------------------------

export type EnqueueResult = {
  total: number;
  queued: number;
  skipped: { yaEnGrupo: number; enCola: number; noContactar: number; sinWhatsapp: number; salioDelGrupo: number; noEncontrados: number; otraLinea: number };
  etaMinutes: number;
};

/** Línea del chat de WhatsApp más reciente de cada cliente (null = principal o sin chat). */
async function latestChatLines(companyId: string, customerIds: string[]): Promise<Map<string, string | null>> {
  const rows = await prisma.conversation.findMany({
    where: { companyId, customerId: { in: customerIds }, channel: waChannelWhere() },
    orderBy: { lastMessageAt: "desc" },
    select: { customerId: true, lineId: true },
  });
  const out = new Map<string, string | null>();
  for (const r of rows) if (!out.has(r.customerId)) out.set(r.customerId, r.lineId);
  return out;
}

/**
 * Encola clientes para un grupo. Omite visitantes web, «No contactar», los que ya
 * están o ya fueron invitados y los que ya esperan en la cola. `dryRun` solo cuenta.
 * `immediate` (un contacto suelto) va primero en la cola y sale al momento si hay cupo.
 */
export async function enqueueGroupAdd(opts: {
  companyId: string;
  groupId: string;
  customerIds: string[];
  source: WhatsappGroupAddSource;
  immediate?: boolean;
  dryRun?: boolean;
  /** Se conserva por compatibilidad de los llamadores; ya no fuerza a quien salió del grupo. */
  force?: boolean;
  /** Línea del chat donde ocurrió (venta): evita deducirla del chat más reciente. */
  customerLineId?: string | null;
}): Promise<EnqueueResult> {
  const { companyId, groupId, source } = opts;
  const groupLineId = (await requireGroup(companyId, groupId)).lineId ?? null;
  await requireGroupCreds(companyId);

  const ids = [...new Set(opts.customerIds)];
  const [customers, existing] = await Promise.all([
    prisma.customer.findMany({
      where: { companyId, id: { in: ids } },
      select: { id: true, phone: true, optOutAt: true },
    }),
    prisma.whatsappGroupMember.findMany({
      where: { groupId, customerId: { in: ids } },
      select: { customerId: true, status: true },
    }),
  ]);
  const existingBy = new Map(existing.map((m) => [m.customerId, m.status]));
  const skipped = { yaEnGrupo: 0, enCola: 0, noContactar: 0, sinWhatsapp: 0, salioDelGrupo: 0, noEncontrados: ids.length - customers.length, otraLinea: 0 };
  // Varias líneas: un cliente solo entra a grupos de la MISMA línea de su chat. Agregarlo
  // desde un número que no conoce es lo que provoca bloqueos. Sin líneas adicionales no aplica.
  const lane = await laneOf(companyId, groupLineId);
  const lineOfCustomer = !lane
    ? null
    : opts.customerLineId !== undefined && ids.length === 1
      ? new Map<string, string | null>([[ids[0]!, opts.customerLineId]])
      : await latestChatLines(companyId, ids);
  const toCreate: Prisma.WhatsappGroupMemberCreateManyInput[] = [];
  const toRequeue: string[] = [];
  const immediate = opts.immediate === true;

  for (const c of customers) {
    const digits = c.phone.replace(/\D/g, "");
    if (c.phone.startsWith("web:") || digits.length < 6) { skipped.sinWhatsapp += 1; continue; }
    if (c.optOutAt) { skipped.noContactar += 1; continue; }
    if (lineOfCustomer && (lineOfCustomer.get(c.id) ?? null) !== groupLineId) { skipped.otraLinea += 1; continue; }
    const prev = existingBy.get(c.id);
    if (prev && SETTLED.includes(prev)) { skipped.yaEnGrupo += 1; continue; }
    if (prev && IN_QUEUE.includes(prev)) { skipped.enCola += 1; continue; }
    // Salió del grupo: no se vuelve a agregar por ninguna vía, tampoco a pedido del dueño.
    if (prev === "EN_ESPERA") { skipped.salioDelGrupo += 1; continue; }
    if (prev) toRequeue.push(c.id);
    else toCreate.push({ companyId, groupId, customerId: c.id, phone: digits, source, immediate });
  }

  const queued = toCreate.length + toRequeue.length;
  if (!opts.dryRun && queued > 0) {
    if (toCreate.length) await prisma.whatsappGroupMember.createMany({ data: toCreate, skipDuplicates: true });
    if (toRequeue.length) {
      await prisma.whatsappGroupMember.updateMany({
        where: { groupId, customerId: { in: toRequeue }, status: { in: ["FALLIDO", "CANCELADO"] } },
        data: { status: "PENDIENTE", source, attempts: 0, nextAttemptAt: new Date(), immediate, recheck: false, resolvedAt: null },
      });
    }
  }
  let etaMinutes = 0;
  if (queued > 0) {
    // Solo espera detrás de lo que tiene igual o más prioridad (ventas primero, lote al final).
    const tier = tierOf(source);
    const aheadSources = SOURCE_TIERS.slice(0, tier + 1).flat() as WhatsappGroupAddSource[];
    // Con líneas, la espera es la del número que administra el grupo (su ritmo y su cola).
    const [pacing, ahead] = await Promise.all([
      loadGroupPacing(companyId, lane ? groupLineId : null),
      prisma.whatsappGroupMember.count({
        where: { companyId, status: { in: IN_QUEUE }, source: { in: aheadSources }, ...(lane ? { group: { lineId: groupLineId } } : {}) },
      }),
    ]);
    const pending = opts.dryRun ? ahead + queued : ahead;
    // Sola y con el hueco ya cumplido: sale ya (0). Si no, se estima la espera.
    const goesNow = immediate && pending <= 1 && (await quotaWaitMs(companyId, lane ? groupLineId : null, lane)) === 0;
    etaMinutes = goesNow ? 0 : estimateMinutes(pending, pacing);
  }
  if (!opts.dryRun && queued > 0 && immediate) {
    // Sale al momento solo si el ritmo del negocio lo permite; si no, espera con prioridad.
    void processCompanyQueue(companyId, { single: true }).catch((err) =>
      console.error("[wa-groups] intento inmediato falló:", err instanceof Error ? err.message : err),
    );
  }
  return { total: ids.length, queued, skipped, etaMinutes };
}

/**
 * Alta automática (venta, presentación, cobro, flujo, agente): best-effort, nunca
 * lanza ni frena la entrega. Devuelve si quedó encolado.
 */
export async function autoGroupAdd(
  companyId: string,
  groupId: string | null | undefined,
  customerId: string,
  source: WhatsappGroupAddSource,
  opts?: { customerLineId?: string | null },
): Promise<{ ok: boolean; reason?: string; groupName?: string }> {
  if (!groupId) return { ok: false, reason: "sin_grupo" };
  try {
    const group = await prisma.whatsappGroup.findFirst({ where: { id: groupId, companyId }, select: { name: true } });
    if (!group) return { ok: false, reason: "grupo_no_existe" };
    const res = await enqueueGroupAdd({
      companyId,
      groupId,
      customerIds: [customerId],
      source,
      immediate: true,
      ...(opts?.customerLineId !== undefined ? { customerLineId: opts.customerLineId } : {}),
    });
    if (res.queued > 0) return { ok: true, groupName: group.name };
    if (res.skipped.otraLinea) {
      // El grupo es de otra línea: agregarlo desde un número que no conoce provoca bloqueos.
      console.warn(`[wa-groups] alta omitida: el grupo «${group.name}» es de otra línea que la del cliente ${customerId} (${source}).`);
      return { ok: false, reason: "otra_linea", groupName: group.name };
    }
    const reason = res.skipped.yaEnGrupo || res.skipped.enCola
      ? "ya_estaba"
      : res.skipped.noContactar
        ? "no_contactar"
        : res.skipped.salioDelGrupo
          ? "salio_del_grupo"
          : "sin_whatsapp";
    return { ok: reason === "ya_estaba", reason, groupName: group.name };
  } catch (err) {
    console.warn("[wa-groups] alta automática omitida:", err instanceof Error ? err.message : err);
    return { ok: false, reason: "no_disponible" };
  }
}

const MOMENT_SOURCE = { onSale: "VENTA", onPresentation: "PRESENTACION", onPayment: "COBRO" } as const;

/**
 * Alta automática por producto para los caminos que no pasan por el agente (tienda
 * web, respuesta rápida): lee el grupo configurado en cada producto. Best-effort.
 */
export async function autoGroupAddForProducts(
  companyId: string,
  productIds: Array<string | null | undefined>,
  customerId: string | null | undefined,
  moment: keyof typeof MOMENT_SOURCE,
): Promise<void> {
  const ids = [...new Set(productIds.filter((v): v is string => Boolean(v)))];
  if (!customerId || ids.length === 0) return;
  try {
    const products = await prisma.product.findMany({
      where: { companyId, id: { in: ids } },
      select: { whatsappGroupConfig: true },
    });
    const groupIds = new Set<string>();
    for (const p of products) {
      const gid = (p.whatsappGroupConfig as ProductGroupConfig | null)?.[moment];
      if (gid) groupIds.add(gid);
    }
    if (moment === "onSale") return await autoGroupAddOnSale(companyId, [...groupIds], customerId);
    for (const gid of groupIds) await autoGroupAdd(companyId, gid, customerId, MOMENT_SOURCE[moment]);
  } catch (err) {
    console.warn("[wa-groups] alta por producto omitida:", err instanceof Error ? err.message : err);
  }
}

/**
 * Alta «al comprar». El grupo sale de la línea donde compró: si esa línea tiene grupo de
 * compradores va a ese (aunque el producto no tenga grupo); si no, a los grupos del
 * producto. La línea es la del chat de la venta cuando se conoce; si no, la del chat de
 * WhatsApp más reciente del cliente. Sin ningún grupo marcado, todo sigue como siempre.
 * Best-effort: nunca lanza ni frena la entrega.
 */
export async function autoGroupAddOnSale(
  companyId: string,
  productGroupIds: Array<string | null | undefined>,
  customerId: string | null | undefined,
  opts?: { lineId?: string | null; conversationId?: string | null },
): Promise<void> {
  if (!customerId) return;
  try {
    const fromProduct = [...new Set(productGroupIds.filter((v): v is string => Boolean(v)))];
    const buyers = await prisma.whatsappGroup.findMany({ where: { companyId, buyersGroup: true }, select: { id: true, lineId: true } });
    if (buyers.length === 0) {
      for (const gid of fromProduct) await autoGroupAdd(companyId, gid, customerId, "VENTA");
      return;
    }
    let lineId: string | null | undefined = opts?.lineId;
    if (lineId === undefined && opts?.conversationId) {
      const conv = await prisma.conversation.findFirst({ where: { id: opts.conversationId, companyId }, select: { channel: true, lineId: true } });
      if (conv && isWhatsappChannel(conv.channel)) lineId = conv.lineId ?? null;
    }
    if (lineId === undefined) lineId = (await latestChatLines(companyId, [customerId])).get(customerId) ?? null;
    for (const gid of pickSaleGroups(lineId, buyers, fromProduct)) {
      await autoGroupAdd(companyId, gid, customerId, "VENTA", { customerLineId: lineId });
    }
  } catch (err) {
    console.warn("[wa-groups] alta al comprar omitida:", err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------
// Despacho
// ---------------------------------------------------------------------------

const RESULT_STATUS: Record<string, WhatsappGroupMemberStatus> = {
  added: "AGREGADO",
  invite_sent: "INVITADO",
  already_in: "YA_ESTABA",
  cooldown: "EN_ESPERA",
};

/** Resultado propio: el gateway devolvió failed con código 400 (cliente con número oculto). */
const HIDDEN_NUMBER = "hidden_number";

/** Resultados propios del camino «número oculto»: invitación por mensaje con el link del grupo. */
const LINK_SENT = "link_sent";
const NO_INVITE_LINK = "no_invite_link";
const LINK_FAILED = "link_failed";

/** Estado del gateway dentro del AppError (envelope.status), si lo hay. */
function gatewayStatusOf(err: unknown): number | null {
  if (!(err instanceof AppError)) return null;
  const d = err.details as { status?: unknown } | null | undefined;
  return d && typeof d === "object" && typeof d.status === "number" ? d.status : null;
}

/** Motivo que el gateway adjunta al fallar (envelope.data.error), si lo hay. */
function gatewayErrorOf(err: unknown): string {
  if (!(err instanceof AppError)) return "";
  const d = err.details as { data?: unknown } | null | undefined;
  const data = d && typeof d === "object" ? d.data : null;
  const raw = data && typeof data === "object" ? (data as { error?: unknown }).error : null;
  return typeof raw === "string" ? raw.trim().slice(0, 200) : "";
}

function pauseReasonFor(status: number, message: string, detail = ""): string {
  if (/not connected/i.test(detail)) return "Tu WhatsApp está desconectado. Vuelve a conectarlo en Canales → WhatsApp.";
  if (status === 401) return "La API key de SMS Tools no es válida.";
  if (status === 403) return "La API key de SMS Tools no tiene permiso de envío (wa_send).";
  if (status === 404) return "SMS Tools no encontró la cuenta de WhatsApp. Revisa que siga conectada.";
  if (status === 500) {
    return detail
      ? `WhatsApp no dejó agregar participantes. Motivo que dio SMS Tools: ${detail}`
      : "WhatsApp no dejó agregar participantes y SMS Tools no indicó el motivo.";
  }
  return message || "El proveedor de WhatsApp rechazó la operación.";
}

/**
 * Chat por el que se le escribe al cliente sobre un grupo. Con líneas adicionales es el
 * chat de la MISMA línea del grupo; sin ellas, su chat de WhatsApp de siempre.
 */
async function chatForGroup(companyId: string, customerId: string, groupLineId: string | null | undefined) {
  const scoped = groupLineId !== undefined && (await companyHasLines(companyId));
  return prisma.conversation.findFirst({
    where: { companyId, customerId, channel: scoped ? (groupLineId ? lineChannel(groupLineId) : WA_CHANNEL) : waChannelWhere() },
    orderBy: { lastMessageAt: "desc" },
    select: { id: true },
  });
}

/** Nota en el chat del cliente. Con `groupLineId`, en el chat de la línea del grupo. */
async function noteInChat(companyId: string, customerId: string, text: string, silent = false, groupLineId?: string | null): Promise<void> {
  const conv = await chatForGroup(companyId, customerId, groupLineId);
  if (!conv) return;
  await recordMessage({
    companyId,
    customerId,
    conversationId: conv.id,
    role: "SYSTEM",
    message: text,
    rawPayload: { source: "wa-group" },
    silent,
  }).catch(() => undefined);
}

/** Origen de los mensajes de invitación (rawPayload.source). */
const INVITE_SOURCE = GROUP_INVITE_SOURCE;

/**
 * Envía el mensaje propio del negocio tras la invitación de WhatsApp. Variables:
 * {nombre} y {grupo}; admite variantes {a|b}. Lleva la firma como todo mensaje
 * saliente. Nunca lanza: si falla, queda una nota en el chat y no se reintenta.
 */
async function sendInviteMessage(
  companyId: string,
  customerId: string,
  group: { name: string; inviteMessage: string | null; inviteLink?: string | null; lineId?: string | null },
): Promise<void> {
  const template = (group.inviteMessage ?? "").trim();
  // Con link guardado, el link va siempre (al final si el texto no lo trae), aunque no
  // haya mensaje propio: a quien bloquea que lo agreguen le sirve para entrar por su cuenta.
  const link = isInviteLink(group.inviteLink) ? (group.inviteLink ?? "").trim() : "";
  if (!template && !link) return;
  try {
    const customer = await prisma.customer.findFirst({
      where: { id: customerId, companyId },
      select: { name: true, optOutAt: true },
    });
    if (!customer || customer.optOutAt) return;
    const conv = await chatForGroup(companyId, customerId, group.lineId);
    if (!conv) return;
    const nombre = (customer.name ?? "").trim().split(/\s+/)[0] ?? "";
    const text = link
      ? buildLinkMessage(applySpintax(template), { nombre, grupo: group.name, link })
      : applySpintax(template)
          .replace(/\{nombre\}/gi, nombre)
          .replace(/\{grupo\}/gi, group.name)
          .replace(/[^\S\n]{2,}/g, " ")
          .replace(/[^\S\n]+([,.!?])/g, "$1")
          .trim();
    if (!text) return;
    // «companion»: acompaña a la tarjeta de WhatsApp; su fallo no cambia el estado del miembro.
    await sendHumanReply(companyId, conv.id, text, { source: INVITE_SOURCE, sourceData: { companion: "1" } });
  } catch (err) {
    console.warn(`[wa-groups] mensaje de invitación falló (cliente ${customerId}): ${err instanceof Error ? err.message : err}`);
    void noteInChat(companyId, customerId, `👥 No se pudo enviar tu mensaje de invitación al grupo «${group.name}».`, true, group.lineId);
  }
}

/**
 * Invitación por mensaje con el link del grupo, para quien no se puede agregar por la
 * API (número oculto, o el gateway no pudo ni agregar ni mandar la tarjeta). Devuelve
 * el resultado para la fila de la cola. Nunca lanza.
 */
async function sendInviteLink(
  companyId: string,
  customerId: string,
  group: { id: string; name: string; inviteMessage: string | null; inviteLink: string | null; lineId?: string | null },
): Promise<typeof LINK_SENT | typeof NO_INVITE_LINK | typeof LINK_FAILED> {
  const link = (group.inviteLink ?? "").trim();
  if (!isInviteLink(link)) return NO_INVITE_LINK;
  try {
    const customer = await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { name: true, optOutAt: true } });
    if (!customer || customer.optOutAt) return LINK_FAILED;
    const conv = await chatForGroup(companyId, customerId, group.lineId);
    if (!conv) return LINK_FAILED;
    const nombre = (customer.name ?? "").trim().split(/\s+/)[0] ?? "";
    const text = buildLinkMessage(applySpintax(group.inviteMessage ?? ""), { nombre, grupo: group.name, link });
    // Guarda el grupo: si el gateway luego lo marca fallido, se sabe qué invitación fue.
    await sendHumanReply(companyId, conv.id, text, { source: INVITE_SOURCE, sourceData: { groupId: group.id } });
    return LINK_SENT;
  } catch (err) {
    console.warn(`[wa-groups] invitación por link falló (cliente ${customerId}): ${err instanceof Error ? err.message : err}`);
    return LINK_FAILED;
  }
}

/**
 * El gateway marcó como fallido el mensaje con el link: el miembro pasa de «invitado» a
 * «fallido» (reintentable a mano). Sin grupo (mensajes antiguos) aplica a todas sus
 * invitaciones por link. No reenvía nada. Devuelve cuántos cambió.
 */
export async function markInviteLinkFailed(companyId: string, customerId: string, groupId?: string | null): Promise<number> {
  const rows = await prisma.whatsappGroupMember.findMany({
    where: { companyId, customerId, status: "INVITADO", lastResult: LINK_SENT, ...(groupId ? { groupId } : {}) },
    select: { id: true, groupId: true, group: { select: { name: true, lineId: true } } },
  });
  let changed = 0;
  for (const row of rows) {
    const res = await prisma.whatsappGroupMember.updateMany({
      where: { id: row.id, status: "INVITADO", lastResult: LINK_SENT },
      data: { status: "FALLIDO", lastResult: LINK_FAILED, resolvedAt: new Date(), recheck: false, immediate: false },
    });
    if (res.count === 0) continue;
    changed += 1;
    emitMembersChanged(companyId, row.groupId);
    await noteInChat(
      companyId,
      customerId,
      `👥 No se pudo entregar la invitación al grupo «${row.group.name}». Puedes reintentarla en Canales → WhatsApp → Grupos.`,
      true,
      row.group.lineId,
    );
  }
  return changed;
}

/**
 * Invitados por link cuyo último mensaje de invitación quedó fallido antes de que el
 * seguimiento lo avisara: se pasan a «fallido» para poder reintentarlos.
 */
async function settleFailedInviteLinks(companyId: string, groupId: string): Promise<number> {
  const invited = await prisma.whatsappGroupMember.findMany({
    where: { companyId, groupId, status: "INVITADO", lastResult: LINK_SENT },
    select: { customerId: true },
    take: 500,
  });
  if (invited.length === 0) return 0;
  const messages = await prisma.conversationMessage.findMany({
    where: {
      companyId,
      customerId: { in: invited.map((m) => m.customerId) },
      rawPayload: { path: ["source"], equals: INVITE_SOURCE },
    },
    orderBy: { createdAt: "desc" },
    select: { customerId: true, deliveryStatus: true, rawPayload: true },
  });
  const seen = new Set<string>();
  let changed = 0;
  for (const msg of messages) {
    // Solo cuenta la invitación más reciente de este grupo (o sin grupo: mensajes antiguos).
    const of = inviteGroupOf(msg.rawPayload);
    if (of !== null && of !== groupId) continue;
    if (seen.has(msg.customerId)) continue;
    seen.add(msg.customerId);
    if (msg.deliveryStatus === "failed") changed += await markInviteLinkFailed(companyId, msg.customerId, groupId);
  }
  return changed;
}

function emitMembersChanged(companyId: string, groupId: string) {
  socketService.emitToCompany(companyId, SOCKET_EVENTS.GROUP_UPDATED, { groupId, members: true });
}

function groupInfoData(info: SmsToolsGroupInfo): Prisma.WhatsappGroupUpdateInput {
  return {
    participantCount: info.participantCount,
    isAdmin: info.isAdmin,
    ...(info.isAdmin ? { notAdminNotifiedAt: null } : {}),
    announce: info.announce,
    participants: info.participants as unknown as Prisma.InputJsonValue,
    infoSyncedAt: new Date(),
  };
}

/**
 * Cruza la cola con los participantes reales del grupo: quien ya está no se envía al
 * gateway (pendiente → ya estaba) y el invitado que aceptó pasa a agregado.
 */
async function settleParticipants(groupId: string, info: SmsToolsGroupInfo) {
  const phones = [...new Set(info.participants.map((p) => p.phone).filter((p) => p.length >= 6))];
  if (phones.length === 0) return { already: 0, joined: 0 };
  const resolvedAt = new Date();
  // Invitados que ya entraron: se anota en su chat (sin moverlo en la lista).
  const accepted = await prisma.whatsappGroupMember.findMany({
    where: { groupId, status: "INVITADO", phone: { in: phones } },
    select: { companyId: true, customerId: true, group: { select: { name: true, lineId: true } } },
  });
  const [already, joined] = await Promise.all([
    prisma.whatsappGroupMember.updateMany({
      where: { groupId, status: "PENDIENTE", phone: { in: phones } },
      data: { status: "YA_ESTABA", lastResult: "already_in", lastCode: null, resolvedAt, immediate: false, recheck: false },
    }),
    prisma.whatsappGroupMember.updateMany({
      where: { groupId, status: "INVITADO", phone: { in: phones } },
      data: { status: "AGREGADO", lastResult: "joined", resolvedAt, recheck: false },
    }),
  ]);
  for (const m of accepted) {
    void noteInChat(m.companyId, m.customerId, `👥 Aceptó la invitación y entró al grupo «${m.group.name}».`, true, m.group.lineId);
  }
  return { already: already.count, joined: joined.count };
}

async function pauseGroup(group: { id: string; companyId: string; name: string; lineId?: string | null }, reason: string): Promise<void> {
  await prisma.whatsappGroup.update({ where: { id: group.id }, data: { pausedReason: reason, pausedAt: new Date() } });
  emitMembersChanged(group.companyId, group.id);
  void notifyOwner(
    group.companyId,
    `⚠️ *Grupo de WhatsApp en pausa*\nNo se pudo agregar clientes al grupo «${group.name}»${await lineSuffix(group.companyId, group.lineId)}.\n${reason}\nCuando lo corrijas, reanúdalo en Canales → WhatsApp → Grupos.`,
    { lineId: group.lineId ?? null },
  ).catch(() => undefined);
}

/** « (Línea 3)» para los avisos al dueño. Vacío si el negocio no usa líneas adicionales. */
async function lineSuffix(companyId: string, lineId: string | null | undefined): Promise<string> {
  if (!(await companyHasLines(companyId))) return "";
  const label = lineId ? ((await getLine(companyId, lineId))?.label ?? "Línea quitada") : MAIN_LINE_LABEL;
  return ` (${label})`;
}

/**
 * Aviso de grupo casi lleno: una sola vez al llegar al umbral, con la línea y el nombre.
 * Se rearma si el grupo vuelve a bajar. Nunca lanza.
 */
async function checkNearFull(group: {
  id: string;
  companyId: string;
  name: string;
  lineId: string | null;
  participantCount: number | null;
  nearFullNotifiedAt: Date | null;
}): Promise<void> {
  try {
    const step = nearFullStep(group.participantCount, group.nearFullNotifiedAt);
    if (!step) return;
    if (step === "rearm") {
      await prisma.whatsappGroup.update({ where: { id: group.id }, data: { nearFullNotifiedAt: null } });
      return;
    }
    // Marca atómica: dos pasadas a la vez no avisan dos veces.
    const marked = await prisma.whatsappGroup.updateMany({ where: { id: group.id, nearFullNotifiedAt: null }, data: { nearFullNotifiedAt: new Date() } });
    if (marked.count === 0) return;
    await notifyOwner(
      group.companyId,
      `⚠️ *Grupo de WhatsApp casi lleno*\nEl grupo «${group.name}»${await lineSuffix(group.companyId, group.lineId)} ya tiene ${group.participantCount} participantes. WhatsApp deja de aceptar gente al llegar a ${GROUP_MAX_PARTICIPANTS.toLocaleString("en-US")}.\nPrepara un grupo nuevo y guárdalo en Canales → WhatsApp → Grupos.`,
      { lineId: group.lineId },
    );
  } catch (err) {
    console.warn(`[wa-groups] aviso de grupo casi lleno falló (grupo ${group.id}): ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * La cuenta dejó de ser admin pero el grupo tiene link: la cola sigue por el link. El
 * dueño recibe un solo aviso (se rearma cuando la cuenta vuelve a ser admin).
 */
async function noteNotAdmin(group: { id: string; companyId: string; name: string; lineId?: string | null }): Promise<void> {
  const marked = await prisma.whatsappGroup.updateMany({ where: { id: group.id, notAdminNotifiedAt: null }, data: { notAdminNotifiedAt: new Date() } });
  if (marked.count === 0) return;
  void notifyOwner(
    group.companyId,
    `⚠️ *Grupo de WhatsApp sin administrador*\nTu número ya no es administrador del grupo «${group.name}»${await lineSuffix(group.companyId, group.lineId)}: no puede agregar participantes.\nMientras tanto, cada cliente recibe el link de invitación por su chat. Vuelve a hacerlo administrador para agregarlos directo.`,
    { lineId: group.lineId ?? null },
  ).catch(() => undefined);
}

/** Aparta al grupo unos minutos tras una caída o timeout del gateway. */
async function backoffGroup(groupId: string): Promise<void> {
  await prisma.whatsappGroup.update({
    where: { id: groupId },
    data: { nextBatchAt: new Date(Date.now() + TRANSIENT_RETRY_MS) },
  });
}

/**
 * Consulta previa a cada alta (la pide el gateway): grupo suspendido o cuenta sin
 * admin pausan la cola; los que ya son participantes se resuelven sin llamar.
 * Devuelve false si el grupo no puede recibir altas ahora.
 */
async function precheckGroup(
  group: { id: string; companyId: string; name: string; gid: string; inviteLink?: string | null; lineId?: string | null },
  creds: Creds,
  checked: Set<string>,
  lineId: string | null = null,
): Promise<boolean | "link"> {
  if (checked.has(group.id)) return true;
  let info: SmsToolsGroupInfo | null;
  try {
    info = await smsTools.getGroupInfo(creds, creds.account, group.gid);
  } catch (err) {
    const status = gatewayStatusOf(err);
    const message = err instanceof Error ? err.message : "Error del proveedor";
    const detail = gatewayErrorOf(err);
    if (status === 500) {
      // Señal de bloqueo (o cuenta desconectada): se detiene TODO el negocio, no solo el grupo.
      await pauseAccount(group.companyId, pauseKindFor(detail), pauseReasonFor(status, message, detail), lineId);
    } else if (status !== null && [401, 403, 404].includes(status)) {
      await pauseGroup(group, pauseReasonFor(status, message, detail));
    } else {
      await backoffGroup(group.id);
    }
    console.warn(`[wa-groups] groupinfo falló (grupo ${group.id}, estado ${status ?? "red"}): ${message}`);
    return false;
  }
  if (!info) {
    await pauseGroup(group, "SMS Tools no encontró el grupo. Puede que ya no exista o que tu número ya no esté en él.");
    return false;
  }
  await checkNearFull(await prisma.whatsappGroup.update({ where: { id: group.id }, data: groupInfoData(info) }));
  if (info.suspended) {
    await pauseGroup(group, "WhatsApp suspendió este grupo: no se puede agregar a nadie.");
    return false;
  }
  if (!info.isAdmin) {
    // Con link guardado la cola no se detiene: cada cliente recibe el link por su chat.
    if (isInviteLink(group.inviteLink)) {
      await noteNotAdmin(group);
      const done = await settleParticipants(group.id, info);
      if (done.already + done.joined > 0) emitMembersChanged(group.companyId, group.id);
      return "link";
    }
    await pauseGroup(group, "Tu número no es administrador de este grupo: no puede agregar participantes.");
    return false;
  }
  const settled = await settleParticipants(group.id, info);
  if (settled.already + settled.joined > 0) emitMembersChanged(group.companyId, group.id);
  checked.add(group.id);
  return true;
}

/**
 * Envía UN número al gateway: el siguiente pendiente del negocio (contactos sueltos
 * primero, luego el más antiguo). Devuelve true si la llamada salió bien.
 */
async function dispatchNext(
  companyId: string,
  creds: Creds,
  checked: Set<string>,
  lineId: string | null = null,
  lane?: { lineId: string | null },
): Promise<boolean> {
  for (let guard = 0; guard < 10; guard += 1) {
    const now = new Date();
    const next = await nextInQueue(companyId, now, lane);
    if (!next) return false;
    const group = next.group;

    // Número oculto: WhatsApp rechaza agregarlo por la API. Se le invita por mensaje con
    // el link del grupo, sin llamar al gateway de grupos. Ocupa su turno como un alta.
    if (isHiddenNumber(next.phone, next.customer.waIsLid)) {
      // Sin link guardado no hay nada que enviar: queda fallido con el motivo y NO gasta turno.
      if (!isInviteLink(group.inviteLink)) {
        const failed = await prisma.whatsappGroupMember.updateMany({
          where: { id: next.id, status: "PENDIENTE" },
          data: { status: "FALLIDO", lastResult: NO_INVITE_LINK, resolvedAt: now, immediate: false, recheck: false },
        });
        if (failed.count > 0) {
          emitMembersChanged(companyId, group.id);
          await noteInChat(
            companyId,
            next.customerId,
            `👥 No se pudo invitar al grupo «${group.name}»: su número está oculto y el grupo no tiene guardado el link de invitación (Canales → WhatsApp → Grupos).`,
            true,
            group.lineId,
          );
        }
        continue;
      }
      if (await holdLinkAfterSale(next, now)) continue;
      const claimHidden = await prisma.whatsappGroupMember.updateMany({
        where: { id: next.id, status: "PENDIENTE" },
        data: { status: "PROCESANDO", claimedAt: now },
      });
      if (claimHidden.count === 0) continue;
      await settleByLink(companyId, next, group);
      return true;
    }

    const pre = await precheckGroup(group, creds, checked, lineId);
    if (!pre) {
      // Si la consulta previa detuvo la cuenta entera, no se sigue con otro grupo.
      if (await loadGroupPause(companyId, lineId)) return false;
      continue;
    }
    if (pre === "link") {
      // La cuenta no es admin: no se llama a groupadd; sale el link y ocupa su turno.
      if (await holdLinkAfterSale(next, now)) continue;
      const claimLink = await prisma.whatsappGroupMember.updateMany({
        where: { id: next.id, status: "PENDIENTE" },
        data: { status: "PROCESANDO", claimedAt: now },
      });
      if (claimLink.count === 0) continue;
      await settleByLink(companyId, next, group, null, "not_admin");
      return true;
    }

    // Reclamo atómico: si la consulta previa ya lo resolvió (o alguien lo canceló), sigue otro.
    const claim = await prisma.whatsappGroupMember.updateMany({
      where: { id: next.id, status: "PENDIENTE" },
      data: { status: "PROCESANDO", claimedAt: now },
    });
    if (claim.count === 0) continue;

    let results: SmsToolsGroupAddResult[];
    try {
      results = await smsTools.addToGroup(creds, creds.account, group.gid, [next.phone], true);
    } catch (err) {
      const status = gatewayStatusOf(err);
      const message = err instanceof Error ? err.message : "Error del proveedor";
      const detail = gatewayErrorOf(err);
      const blocked = status === 500;
      const hard = status !== null && [401, 403, 404].includes(status);
      await prisma.whatsappGroupMember.update({
        where: { id: next.id },
        data: { status: "PENDIENTE", ...(hard || blocked ? {} : { nextAttemptAt: new Date(Date.now() + TRANSIENT_RETRY_MS) }) },
      });
      // 500 = WhatsApp rechazó (bloqueo) o cuenta desconectada: se detienen las altas del negocio.
      if (blocked) await pauseAccount(companyId, pauseKindFor(detail), pauseReasonFor(500, message, detail), lineId);
      else if (hard) await pauseGroup(group, pauseReasonFor(status!, message, detail));
      // Caída o timeout: reintentar es seguro (quien ya entró responde already_in).
      else await backoffGroup(group.id);
      console.warn(`[wa-groups] llamada falló (grupo ${group.id}, estado ${status ?? "red"}): ${message}${detail ? ` (${detail})` : ""}`);
      return false;
    }

    const r = results[0] ?? null;
    const code = typeof r?.code === "number" ? r.code : null;
    const hidden = r?.status === "failed" && code === 400;
    const raw = hidden ? HIDDEN_NUMBER : r?.status ?? "failed";
    // No se pudo agregar ni mandar la tarjeta (o resultó ser un número oculto): la
    // invitación sale por mensaje con el link del grupo.
    if (hidden || raw === "invite_failed") {
      await settleByLink(companyId, next, group, code);
      return true;
    }
    const status = RESULT_STATUS[raw] ?? null;
    const resolvedAt = new Date();
    const data: Prisma.WhatsappGroupMemberUpdateInput = {
      lastResult: raw,
      lastCode: code,
      recheck: false,
      immediate: false,
      attempts: next.attempts + 1,
    };
    if (status) {
      data.status = status;
      data.resolvedAt = resolvedAt;
    } else {
      // Un «failed» no se reintenta: insistir con el mismo número es lo que WhatsApp castiga.
      data.status = "FALLIDO";
      data.resolvedAt = resolvedAt;
    }
    await prisma.whatsappGroupMember.update({ where: { id: next.id }, data });
    emitMembersChanged(companyId, group.id);
    // Nota en el chat para contactos sueltos. La invitación se anota siempre (el dueño
    // no ve la tarjeta de WhatsApp en el panel), pero en silencio si viene de un lote:
    // no debe reordenar cientos de chats.
    if (next.immediate || status === "INVITADO") {
      const text =
        status === "AGREGADO"
          ? `👥 Agregado al grupo «${group.name}».`
          : status === "INVITADO"
            ? `👥 Invitación al grupo «${group.name}» enviada por WhatsApp (su privacidad no permite agregarlo directo). Entra cuando la acepte.`
            : status === "YA_ESTABA"
              ? null
              : status === "EN_ESPERA"
                ? `👥 No se pudo agregar al grupo «${group.name}»: salió del grupo hace poco.`
                : `👥 No se pudo agregar al grupo «${group.name}» (${raw}).`;
      if (text) await noteInChat(companyId, next.customerId, text, !next.immediate, group.lineId);
    }
    // Mensaje propio del negocio: una sola vez por persona y grupo (no en reintentos
    // de alguien a quien ya se le envió la invitación).
    if (status === "INVITADO" && next.lastResult !== "invite_sent") {
      void sendInviteMessage(companyId, next.customerId, group);
    }
    return true;
  }
  return false;
}

/**
 * Cuánto falta para que el ritmo del negocio permita otra alta: 0 = ya, null = tope
 * de la hora o del día alcanzado (se retoma solo cuando la ventana avanza).
 */
async function quotaWaitMs(companyId: string, lineId: string | null = null, lane?: { lineId: string | null }): Promise<number | null> {
  const now = new Date();
  const [settings, usage] = await Promise.all([loadQueueSettings(companyId, now, lineId), groupAddUsage(companyId, now, lane)]);
  return nextAddWaitMs({
    pacing: settings.pacing,
    now,
    timeZone: settings.timeZone,
    lastAt: usage.lastAt,
    lastDay: usage.lastDay,
    paused: settings.pause !== null,
  });
}

type QueueRow = Prisma.WhatsappGroupMemberGetPayload<{
  include: {
    group: { select: { id: true; companyId: true; name: true; gid: true; inviteMessage: true; inviteLink: true; lineId: true } };
    customer: { select: { waIsLid: true } };
  };
}>;

/**
 * Siguiente pendiente del negocio por NIVELES: primero lo que se va vendiendo (venta y
 * cobro), luego presentación, agente y flujos, luego las altas a mano y al final el
 * lote del CRM. Dentro de cada nivel, el más antiguo.
 */
async function nextInQueue(companyId: string, now: Date, lane?: { lineId: string | null }): Promise<QueueRow | null> {
  for (const tier of SOURCE_TIERS) {
    const row = await prisma.whatsappGroupMember.findFirst({
      where: {
        companyId,
        status: "PENDIENTE",
        source: { in: [...tier] as WhatsappGroupAddSource[] },
        nextAttemptAt: { lte: now },
        group: { pausedReason: null, ...(lane ? { lineId: lane.lineId } : {}), OR: [{ nextBatchAt: null }, { nextBatchAt: { lte: now } }] },
      },
      orderBy: { createdAt: "asc" },
      include: {
        group: { select: { id: true, companyId: true, name: true, gid: true, inviteMessage: true, inviteLink: true, lineId: true } },
        customer: { select: { waIsLid: true } },
      },
    });
    if (row) return row;
  }
  return null;
}

/** Resuelve una fila por el camino del link (número oculto o invitación fallida). */
async function settleByLink(
  companyId: string,
  next: QueueRow,
  group: QueueRow["group"],
  code: number | null = null,
  why: "hidden" | "not_admin" = "hidden",
): Promise<void> {
  const cause = why === "not_admin" ? "la línea no es administradora del grupo" : "su número está oculto";
  const result = await sendInviteLink(companyId, next.customerId, group);
  const sent = result === LINK_SENT;
  await prisma.whatsappGroupMember.update({
    where: { id: next.id },
    data: {
      status: sent ? "INVITADO" : "FALLIDO",
      lastResult: result,
      lastCode: code,
      recheck: false,
      immediate: false,
      attempts: next.attempts + 1,
      resolvedAt: new Date(),
    },
  });
  emitMembersChanged(companyId, group.id);
  const text = sent
    ? `👥 Invitación al grupo «${group.name}» enviada por mensaje con el link (${cause} y no se puede agregar directo).`
    : result === NO_INVITE_LINK
      ? `👥 No se pudo invitar al grupo «${group.name}»: ${cause} y el grupo no tiene guardado el link de invitación (Canales → WhatsApp → Grupos).`
      : `👥 No se pudo enviar la invitación al grupo «${group.name}».`;
  await noteInChat(companyId, next.customerId, text, true, group.lineId);
}

/**
 * El link de una venta recién hecha no debe llegar antes que la entrega: se aparta la
 * fila un par de minutos (no gasta turno). true = se apartó y hay que seguir con otra.
 */
async function holdLinkAfterSale(next: QueueRow, now: Date): Promise<boolean> {
  if (next.source !== "VENTA") return false;
  const readyAt = next.createdAt.getTime() + LINK_AFTER_SALE_MS;
  if (now.getTime() >= readyAt) return false;
  await prisma.whatsappGroupMember.updateMany({ where: { id: next.id, status: "PENDIENTE" }, data: { nextAttemptAt: new Date(readyAt) } });
  return true;
}

/**
 * Despacha la cola de un negocio respetando su ritmo: como máximo UNA alta por pasada
 * y solo si ya se cumplieron los minutos de espera. Devuelve cuántas altas salieron.
 */
export async function processCompanyQueue(companyId: string, opts?: { single?: boolean }): Promise<number> {
  void opts;
  // Sin líneas adicionales: la cola única del negocio, como siempre.
  if (!(await companyHasLines(companyId))) return processLane(companyId, null);
  // Con líneas: cada número despacha los grupos que administra, con su propio ritmo.
  let sent = await processLane(companyId, null, { lineId: null });
  for (const line of await listLines(companyId)) {
    if (lineCanSend(line)) sent += await processLane(companyId, line.id, { lineId: line.id });
  }
  return sent;
}

/** Una pasada de la cola de un número (principal o línea adicional). */
async function processLane(companyId: string, lineId: string | null, lane?: { lineId: string | null }): Promise<number> {
  const key = lineId ? `${companyId}:${lineId}` : companyId;
  if (processing.has(key)) return 0;
  processing.add(key);
  try {
    const creds = await loadGroupCreds(companyId, lineId);
    if (!creds) return 0;
    // UNA sola alta por pasada y solo si ya se cumplió el hueco, hay cupo del día, es
    // horario de altas y la cuenta no está en pausa. Nunca se espera dentro de la pasada.
    const wait = await quotaWaitMs(companyId, lineId, lane);
    if (wait !== 0) return 0;
    return (await dispatchNext(companyId, creds, new Set<string>(), lineId, lane)) ? 1 : 0;
  } finally {
    processing.delete(key);
  }
}

/** Tick del worker: recupera reclamos colgados y despacha la cola de cada negocio. */
export async function runGroupQueueTick(): Promise<void> {
  const now = new Date();
  await prisma.whatsappGroupMember.updateMany({
    where: { status: "PROCESANDO", claimedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) } },
    data: { status: "PENDIENTE" },
  });
  // Re-consultas del esquema anterior (invite=0): ya no viajan al gateway.
  await prisma.whatsappGroupMember.updateMany({
    where: { status: "PENDIENTE", recheck: true },
    data: { status: "INVITADO", recheck: false },
  });
  const due = await prisma.whatsappGroupMember.findMany({
    where: { status: "PENDIENTE", nextAttemptAt: { lte: now }, group: { pausedReason: null } },
    select: { companyId: true },
    distinct: ["companyId"],
    take: 200,
  });
  // Cada negocio lleva su propio ritmo: uno lento no frena a los demás.
  await Promise.all(
    due.map(({ companyId }) =>
      processCompanyQueue(companyId).catch((err) =>
        console.error("[wa-groups] cola falló:", err instanceof Error ? err.message : err),
      ),
    ),
  );
}
