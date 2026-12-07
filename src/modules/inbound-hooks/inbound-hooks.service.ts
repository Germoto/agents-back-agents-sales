/**
 * URL de avisos entrantes por conexión.
 *
 * El sistema externo pega UNA dirección (https://…/api/v1/avisos/<token>) en su sección
 * de webhooks. Cada aviso se valida (firma), se guarda (idempotencia por id) y se
 * procesa según el mapeo evento → acciones. Las acciones reutilizan las operaciones de
 * la API entrante, así que pasan por las mismas reglas de envío (no contactar, ventana
 * de 24 h de Meta, ritmo anti-bloqueo). Nace apagada.
 */
import crypto from "crypto";
import { Prisma, ScheduledMessageStatus, ScheduledMessageType } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { env } from "../../config/env";
import { decryptCredential, encryptCredential } from "../../lib/credentials-crypto";
import { runAsActor } from "../../lib/actor-context";
import { connectionHosts, runInAviso } from "../../lib/aviso-context";
import { getEntitlements } from "../billing/entitlements";
import { recordRevision } from "../http-actions/integration-revisions.service";
import { cancelRemindersByIds } from "../scheduler/scheduler.service";
import { recordMessage } from "../agent/conversation.service";
import { applyOrderPayment, moneyOf } from "../orders/order-money";
import { afterOrderPaymentOutsideChat } from "../orders/order-notify.service";
import { EXTERNAL_NOTE_SOURCE } from "../agent/external-notes";
import {
  apiCancelReminder,
  apiCrm,
  apiHandoff,
  apiScheduleReminder,
  apiSendMessage,
  apiUpdateOrder,
  crmSchema,
  findOrder,
  handoffSchema,
  resolveChat,
  resolveCustomer,
  scheduleReminderSchema,
  sendMessageSchema,
  updateOrderSchema,
  type ClienteRef,
} from "../inbound-api/inbound-api.service";
import { SIGN_MODES, asSignOptions, signOptionsSchema, verifyHookSignature, type SignMode, type SignOptions } from "./inbound-hook-signature";
import {
  asRules,
  avisoVars,
  checkRules,
  eventNameOf,
  externalIdOf,
  ignoreOriginSchema,
  matchRule,
  overallStatus,
  parseAmount,
  paymentDelta,
  renderAction,
  shouldIgnore,
  type HookAction,
  type HookRule,
  type IgnoreOrigin,
} from "./inbound-hook-mapping";

/** Prefijo del autor de todo lo que hace un aviso entrante (historial y anti-bucles). */
export const HOOK_ACTOR_PREFIX = "Aviso · ";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");
const newToken = () => `av_${crypto.randomBytes(24).toString("base64url")}`;
const newSecret = () => `avsec_${crypto.randomBytes(24).toString("base64url")}`;

export function hookUrl(token: string): string {
  return `${env.PUBLIC_BASE_URL.replace(/\/+$/, "")}/api/v1/avisos/${token}`;
}

type HookRow = Prisma.InboundHookGetPayload<{ include: { connection: { select: { name: true } } } }>;
const withConn = { connection: { select: { name: true } } } as const;

const asIgnore = (raw: unknown): IgnoreOrigin | null => {
  const p = ignoreOriginSchema.safeParse(raw);
  return p.success ? p.data : null;
};

function serialize(h: HookRow) {
  return {
    id: h.id,
    connectionId: h.connectionId,
    conexion: h.connection.name,
    url: hookUrl(decryptCredential(h.tokenEnc)),
    active: h.active,
    signMode: h.signMode as SignMode,
    signHeader: h.signHeader,
    signOptions: h.signMode === "HMAC_TIMESTAMP_CABECERA" ? asSignOptions(h.signOptions) : null,
    idHeader: h.idHeader ?? "",
    eventHeader: h.eventHeader ?? "",
    secretSource: h.secretSource as "FLOWAPP" | "EXTERNO",
    secretSet: Boolean(h.secret),
    eventField: h.eventField,
    idField: h.idField,
    ignoreOrigin: asIgnore(h.ignoreOrigin),
    rules: asRules(h.rules),
    createdAt: h.createdAt,
    updatedAt: h.updatedAt,
  };
}
export type InboundHookView = ReturnType<typeof serialize>;

function snapshot(h: HookRow) {
  const { secret: _s, tokenEnc: _t, tokenHash: _h, connection: _c, ...rest } = h;
  return { ...rest, secretSet: Boolean(h.secret) } as Record<string, unknown>;
}

async function revision(h: HookRow, change: "CREATE" | "UPDATE" | "DELETE", extraChanged?: string[]) {
  await recordRevision({ companyId: h.companyId, entityType: "INBOUND_HOOK", entityId: h.id, entityName: `Avisos · ${h.connection.name}`, change, snapshot: snapshot(h), extraChanged });
}

async function connectionOf(companyId: string, connectionId: string) {
  if (!UUID_RE.test(connectionId)) throw new AppError("Conexión no encontrada", 404);
  const conn = await prisma.httpConnection.findFirst({ where: { id: connectionId, companyId } });
  if (!conn) throw new AppError("Conexión no encontrada", 404);
  return conn;
}

async function loadHook(companyId: string, connectionId: string): Promise<HookRow> {
  const h = await prisma.inboundHook.findFirst({ where: { companyId, connectionId }, include: withConn });
  if (!h) throw new AppError("Esa conexión todavía no tiene URL de avisos", 404);
  return h;
}

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------
export async function listHooks(companyId: string): Promise<InboundHookView[]> {
  const rows = await prisma.inboundHook.findMany({ where: { companyId }, include: withConn, orderBy: { createdAt: "asc" } });
  return rows.map(serialize);
}

export async function getHook(companyId: string, connectionId: string): Promise<InboundHookView | null> {
  const h = await prisma.inboundHook.findFirst({ where: { companyId, connectionId }, include: withConn });
  return h ? serialize(h) : null;
}

/**
 * Crea la URL de avisos de una conexión (o la devuelve si ya existe). `externalSecret`:
 * el secreto lo pondrá el dueño (el que da el otro sistema); si no, FlowApp genera uno y
 * lo devuelve UNA vez en `secreto`. Nace apagada.
 */
export async function createHook(companyId: string, connectionId: string, opts: { externalSecret?: boolean } = {}): Promise<{ hook: InboundHookView; secreto: string | null; creada: boolean }> {
  await connectionOf(companyId, connectionId);
  const existing = await prisma.inboundHook.findFirst({ where: { companyId, connectionId }, include: withConn });
  if (existing) return { hook: serialize(existing), secreto: null, creada: false };
  const token = newToken();
  const secret = opts.externalSecret ? null : newSecret();
  const row = await prisma.inboundHook.create({
    data: { companyId, connectionId, tokenHash: hashToken(token), tokenEnc: encryptCredential(token), secret: secret ? encryptCredential(secret) : null, secretSource: opts.externalSecret ? "EXTERNO" : "FLOWAPP" },
    include: withConn,
  });
  await revision(row, "CREATE");
  return { hook: serialize(row), secreto: secret, creada: true };
}

/** Cambia la dirección: la anterior deja de funcionar al instante. */
export async function regenerateHookUrl(companyId: string, connectionId: string): Promise<InboundHookView> {
  const h = await loadHook(companyId, connectionId);
  const token = newToken();
  const row = await prisma.inboundHook.update({ where: { id: h.id }, data: { tokenHash: hashToken(token), tokenEnc: encryptCredential(token) }, include: withConn });
  await revision(row, "UPDATE", ["url"]);
  return serialize(row);
}

/** FlowApp genera un secreto nuevo (se devuelve una sola vez). */
export async function rotateHookSecret(companyId: string, connectionId: string): Promise<{ hook: InboundHookView; secreto: string }> {
  const h = await loadHook(companyId, connectionId);
  const secret = newSecret();
  const row = await prisma.inboundHook.update({ where: { id: h.id }, data: { secret: encryptCredential(secret), secretSource: "FLOWAPP" }, include: withConn });
  await revision(row, "UPDATE", ["secreto"]);
  return { hook: serialize(row), secreto: secret };
}

/** El dueño pega el secreto que le dio el otro sistema. Solo escritura: nunca vuelve. */
export async function setHookExternalSecret(companyId: string, connectionId: string, value: string): Promise<InboundHookView> {
  const h = await loadHook(companyId, connectionId);
  const secret = value.trim();
  if (secret.length < 8) throw new AppError("El secreto debe tener al menos 8 caracteres", 422);
  if (secret.length > 500) throw new AppError("El secreto es demasiado largo", 422);
  const row = await prisma.inboundHook.update({ where: { id: h.id }, data: { secret: encryptCredential(secret), secretSource: "EXTERNO" }, include: withConn });
  await revision(row, "UPDATE", ["secreto"]);
  return serialize(row);
}

/** Deja la URL esperando un secreto externo (borra el actual y la apaga). */
export async function expectExternalSecret(companyId: string, connectionId: string): Promise<InboundHookView> {
  const h = await loadHook(companyId, connectionId);
  if (h.secretSource === "EXTERNO") return serialize(h);
  const row = await prisma.inboundHook.update({ where: { id: h.id }, data: { secret: null, secretSource: "EXTERNO", active: false }, include: withConn });
  await revision(row, "UPDATE", ["secreto"]);
  return serialize(row);
}

export interface HookPatch {
  active?: boolean;
  signMode?: SignMode;
  signHeader?: string;
  /** Opciones de HMAC_TIMESTAMP_CABECERA (lo que no se indique conserva su valor). */
  signOptions?: Partial<SignOptions> | null;
  eventField?: string;
  idField?: string;
  /** Cabecera con el id único del aviso; vacío = se lee del cuerpo. */
  idHeader?: string | null;
  /** Cabecera con el nombre del evento; vacío = se lee del cuerpo. */
  eventHeader?: string | null;
  ignoreOrigin?: IgnoreOrigin | null;
  rules?: unknown;
}

export async function updateHook(companyId: string, connectionId: string, patch: HookPatch, opts: { allowNoSignature?: boolean } = {}): Promise<InboundHookView> {
  const h = await loadHook(companyId, connectionId);
  const data: Prisma.InboundHookUpdateInput = {};
  if (patch.signMode !== undefined) {
    if (!(SIGN_MODES as readonly string[]).includes(patch.signMode)) throw new AppError(`Formato de firma no válido. Usa: ${SIGN_MODES.join(", ")}`, 422);
    if (patch.signMode === "NONE" && !opts.allowNoSignature) throw new AppError("Recibir avisos sin firma solo se puede activar desde el panel", 422);
    data.signMode = patch.signMode;
  }
  if (patch.signHeader !== undefined) {
    const name = patch.signHeader.trim();
    if (!/^[A-Za-z0-9-]{2,60}$/.test(name)) throw new AppError("Nombre de cabecera no válido (letras, números y guiones)", 422);
    data.signHeader = name;
  }
  if (patch.eventField !== undefined) {
    const f = patch.eventField.trim();
    if (!f || f.length > 80) throw new AppError("Indica el campo donde viene el nombre del evento", 422);
    data.eventField = f;
  }
  if (patch.idField !== undefined) data.idField = patch.idField.trim().slice(0, 80);
  if (patch.idHeader !== undefined) {
    const name = (patch.idHeader ?? "").trim();
    if (name && !/^[A-Za-z0-9-]{2,60}$/.test(name)) throw new AppError("Nombre de la cabecera del id no válido (letras, números y guiones)", 422);
    data.idHeader = name || null;
  }
  if (patch.eventHeader !== undefined) {
    const name = (patch.eventHeader ?? "").trim();
    if (name && !/^[A-Za-z0-9-]{2,60}$/.test(name)) throw new AppError("Nombre de la cabecera del evento no válido (letras, números y guiones)", 422);
    data.eventHeader = name || null;
  }
  if (patch.signOptions !== undefined) {
    if (patch.signOptions === null) data.signOptions = Prisma.DbNull;
    else {
      // Se mezcla con lo guardado: cambiar un campo no borra los demás.
      const p = signOptionsSchema.safeParse({ ...(h.signOptions && typeof h.signOptions === "object" ? (h.signOptions as object) : {}), ...patch.signOptions });
      if (!p.success) throw new AppError(`Opciones de firma no válidas: ${p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, 422);
      data.signOptions = p.data;
    }
  }
  if (patch.ignoreOrigin !== undefined) {
    if (patch.ignoreOrigin === null) data.ignoreOrigin = Prisma.DbNull;
    else {
      const p = ignoreOriginSchema.safeParse(patch.ignoreOrigin);
      if (!p.success) throw new AppError("Filtro de origen no válido: indica campo y valores", 422);
      data.ignoreOrigin = p.data;
    }
  }
  if (patch.rules !== undefined) {
    const c = checkRules(patch.rules);
    if (!c.ok) throw new AppError(`Mapeo no válido: ${c.errores.join(" ")}`, 422);
    data.rules = c.reglas as unknown as Prisma.InputJsonValue;
  }
  if (patch.active !== undefined) {
    const mode = (data.signMode as string | undefined) ?? h.signMode;
    if (patch.active && mode !== "NONE" && !h.secret) throw new AppError("Antes de activarla hay que poner el secreto de la firma", 422);
    data.active = patch.active;
  }
  if (!Object.keys(data).length) return serialize(h);
  const row = await prisma.inboundHook.update({ where: { id: h.id }, data, include: withConn });
  await revision(row, "UPDATE");
  return serialize(row);
}

/** Pone, cambia o quita (acciones = null) el mapeo de UN evento, sin tocar los demás. */
export async function setHookRule(companyId: string, connectionId: string, evento: string, acciones: unknown[] | null): Promise<InboundHookView> {
  const h = await loadHook(companyId, connectionId);
  const name = evento.trim();
  if (!name) throw new AppError("Indica el evento", 422);
  const rest = asRules(h.rules).filter((r) => r.evento.toLowerCase() !== name.toLowerCase());
  const next = acciones === null ? rest : [...rest, { evento: name, acciones }];
  return updateHook(companyId, connectionId, { rules: next });
}

export async function deleteHook(companyId: string, connectionId: string): Promise<void> {
  const h = await loadHook(companyId, connectionId);
  await prisma.inboundHook.delete({ where: { id: h.id } });
  await revision(h, "DELETE");
}

// ---------------------------------------------------------------------------
// Recepción
// ---------------------------------------------------------------------------
const PAYLOAD_MAX = 20_000;
function clipPayload(payload: unknown): Prisma.InputJsonValue {
  const text = JSON.stringify(payload ?? null);
  if (text.length <= PAYLOAD_MAX) return payload as Prisma.InputJsonValue;
  return { recortado: true, inicio: text.slice(0, PAYLOAD_MAX) };
}

export interface ReceiveResult {
  status: number;
  body: Record<string, unknown>;
  /** Id del aviso guardado que hay que procesar (si corresponde). */
  processId?: string;
}

/** ¿Es el aviso de prueba que algunos sistemas mandan al dar de alta el webhook? Puro. */
export function isSetupPing(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const keys = Object.keys(payload as Record<string, unknown>);
  return keys.length === 1 && keys[0] === "webhook_id";
}

/**
 * Valida y guarda un aviso. No procesa: devuelve `processId` para hacerlo en segundo
 * plano, así el sistema externo recibe la respuesta al instante.
 */
export async function receiveHook(token: string, rawBody: Buffer | undefined, payload: unknown, headerOf: (name: string) => string | undefined): Promise<ReceiveResult> {
  const notFound: ReceiveResult = { status: 404, body: { ok: false, error: "Dirección de avisos no válida" } };
  if (!/^av_[A-Za-z0-9_-]{20,60}$/.test(token)) return notFound;
  const h = await prisma.inboundHook.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!h || !h.active) return notFound;
  // «Ping» de alta de WooCommerce: un formulario con solo `webhook_id`, sin firma. Se
  // responde bien para que el otro sistema no muestre error, y no se guarda ni se procesa nada.
  if (!rawBody && isSetupPing(payload)) return { status: 200, body: { ok: true, ping: true } };
  if (!rawBody || payload === null || typeof payload !== "object") return { status: 415, body: { ok: false, error: "El aviso debe llegar en JSON (Content-Type: application/json)" } };

  const mode = h.signMode as SignMode;
  if (mode !== "NONE") {
    if (!h.secret) return { status: 409, body: { ok: false, error: "Esta dirección todavía no tiene secreto configurado" } };
    const options = mode === "HMAC_TIMESTAMP_CABECERA" ? asSignOptions(h.signOptions) : null;
    const v = verifyHookSignature({ mode, secret: decryptCredential(h.secret), header: headerOf(h.signHeader), rawBody, options, timestampHeader: options ? headerOf(options.cabeceraTimestamp) : null });
    if (!v.ok) return { status: 401, body: { ok: false, error: v.error ?? "Firma no válida" } };
  }
  const ent = await getEntitlements(h.companyId);
  if (!ent.legacy && ent.blocked) return { status: 403, body: { ok: false, error: "La suscripción del negocio venció" } };

  const event = eventNameOf(payload, h.eventField, h.eventHeader ? headerOf(h.eventHeader) : null) || "(sin evento)";
  const externalId = externalIdOf(payload, h.idField, event, rawBody, h.idHeader ? headerOf(h.idHeader) : null);
  try {
    const row = await prisma.inboundHookEvent.create({ data: { companyId: h.companyId, hookId: h.id, externalId, event, payload: clipPayload(payload) }, select: { id: true } });
    return { status: 202, body: { ok: true, recibido: true, id: row.id }, processId: row.id };
  } catch (err) {
    // P2002 = ese aviso ya había llegado: no se procesa dos veces.
    if ((err as { code?: string }).code === "P2002") return { status: 200, body: { ok: true, recibido: true, duplicado: true } };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Proceso
// ---------------------------------------------------------------------------
export interface ActionResult {
  tipo: HookAction["tipo"];
  ok: boolean;
  omitida?: boolean;
  detalle?: string;
  error?: string;
}

// Un pedido a la vez: dos avisos simultáneos con el mismo acumulado no deben sumar dos veces.
const orderLocks = new Map<string, Promise<unknown>>();
function withOrderLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const prev = orderLocks.get(orderId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  orderLocks.set(orderId, next);
  void next.catch(() => undefined).finally(() => {
    if (orderLocks.get(orderId) === next) orderLocks.delete(orderId);
  });
  return next;
}

/**
 * El otro sistema informa cuánto lleva PAGADO el pedido (acumulado). Se registra solo la
 * diferencia contra lo que FlowApp ya tiene, así un aviso repetido no suma dos veces. El
 * estado de pago se recalcula solo (pago parcial o pagado) con el registro de siempre.
 */
async function applyAccumulatedPaid(companyId: string, ref: string, pagado: unknown, opts: { referencia?: string; metodo?: string; avisar: boolean; actorName: string }): Promise<string> {
  const accumulated = parseAmount(pagado);
  if (accumulated === null) throw new AppError(`«pagado» no es un monto válido: ${String(pagado).slice(0, 40)}`, 422);
  const found = await findOrder(companyId, ref);
  return withOrderLock(found.id, async () => {
    const order = await prisma.order.findFirst({ where: { id: found.id, companyId }, select: { id: true, orderCode: true, status: true, totalAmount: true, advanceAmount: true, paidAmount: true } });
    if (!order) throw new AppError("Pedido no encontrado", 404);
    const money = moneyOf(order);
    if (!money) throw new AppError(`El pedido ${order.orderCode} no maneja montos: no se puede registrar un pago`, 409);
    const delta = paymentDelta(accumulated, money.paid);
    if (!delta) return `Pago sin cambios (ya tenía ${money.paid.toFixed(2)} pagado)`;
    if (order.status === "CANCELADO") throw new AppError(`El pedido ${order.orderCode} está cancelado: no se registró el pago`, 409);
    const note = [opts.referencia ? `Ref. ${opts.referencia}` : null, `Acumulado informado: ${accumulated.toFixed(2)}`].filter(Boolean).join(" · ");
    const r = await applyOrderPayment({ companyId, orderId: order.id, amount: delta, source: "AVISO", method: opts.metodo ?? null, note, createdBy: opts.actorName.slice(0, 60) });
    if (!r) throw new AppError("No se pudo registrar el pago", 409);
    // Deja el chat listo para seguir; al cliente solo se le avisa si la acción lo pide.
    await afterOrderPaymentOutsideChat(companyId, order.id, { fullyPaid: r.fullyPaid, notify: opts.avisar }).catch(() => undefined);
    return `Pago registrado: ${delta.toFixed(2)} (${r.fullyPaid ? "pagado completo" : `pago parcial, saldo ${r.money.balance.toFixed(2)}`})`;
  });
}

/** Cliente dueño de un pedido ubicado por referencia externa, código o id. */
async function customerOfOrder(companyId: string, ref: string): Promise<string | null> {
  const raw = ref.trim();
  if (!raw) return null;
  const where = UUID_RE.test(raw) ? { id: raw } : { OR: [{ externalRef: { equals: raw, mode: "insensitive" as const } }, { orderCode: { equals: raw, mode: "insensitive" as const } }] };
  const o = await prisma.order.findFirst({ where: { companyId, ...where }, orderBy: { createdAt: "desc" }, select: { customerId: true } });
  return o?.customerId ?? null;
}

async function runAction(companyId: string, action: HookAction, fallbackCliente: () => Promise<ClienteRef | null>, actorName: string): Promise<string> {
  const clienteOf = async (c: ClienteRef | undefined): Promise<ClienteRef> => {
    if (c) return c;
    const fb = await fallbackCliente();
    if (!fb) throw new AppError("No se pudo ubicar al cliente: indica «cliente» en la acción o un pedido en la misma regla", 422);
    return fb;
  };
  switch (action.tipo) {
    case "actualizar_pedido": {
      const { pedido, tipo: _t, costoEnvio, pagado, referenciaPago, metodo, ...rest } = action;
      const parts: string[] = [];
      // Primero el pago: así un cambio de estado posterior ya ve el pedido con su monto al día.
      if (pagado !== undefined) parts.push(await applyAccumulatedPaid(companyId, pedido, pagado, { referencia: referenciaPago, metodo, avisar: rest.avisar === true, actorName }));
      const changes = { ...rest, ...(costoEnvio !== undefined ? { costoEnvio } : {}) };
      const hasUpdate = Boolean(rest.estado) || rest.guia !== undefined || rest.clave !== undefined || rest.courier !== undefined || costoEnvio !== undefined;
      if (hasUpdate) {
        const o = await apiUpdateOrder(companyId, pedido, updateOrderSchema.parse(changes), actorName);
        parts.unshift(`Pedido ${o.codigo}: ${o.estado}`);
      }
      return parts.join(" · ");
    }
    case "enviar_mensaje": {
      const { tipo: _t, cliente, ...rest } = action;
      const r = await apiSendMessage(companyId, sendMessageSchema.parse({ ...rest, cliente: await clienteOf(cliente) }));
      return `Mensaje enviado a ${r.cliente.nombre ?? r.cliente.telefono}`;
    }
    case "programar_recordatorio": {
      const { tipo: _t, cliente, ...rest } = action;
      const r = await apiScheduleReminder(companyId, scheduleReminderSchema.parse({ ...rest, cliente: await clienteOf(cliente) }));
      return `Recordatorio programado para ${r.enviaEl}`;
    }
    case "cancelar_recordatorio": {
      if (action.id) {
        await apiCancelReminder(companyId, action.id);
        return "Recordatorio cancelado";
      }
      const customer = await resolveCustomer(companyId, await clienteOf(action.cliente));
      const rows = await prisma.scheduledMessage.findMany({ where: { companyId, customerId: customer.id, type: ScheduledMessageType.CUSTOM, status: ScheduledMessageStatus.PENDING }, select: { id: true } });
      const n = await cancelRemindersByIds(companyId, rows.map((r) => r.id), "Cancelado por un aviso de un sistema externo");
      return `${n} recordatorio(s) cancelado(s)`;
    }
    case "atencion_humana": {
      const { tipo: _t, cliente, ...rest } = action;
      const r = await apiHandoff(companyId, handoffSchema.parse({ ...rest, cliente: await clienteOf(cliente) }));
      return r.atencionHumana ? "Chat en atención humana" : "Chat devuelto al agente";
    }
    case "crm": {
      const { tipo: _t, cliente, ...rest } = action;
      await apiCrm(companyId, crmSchema.parse({ ...rest, cliente: await clienteOf(cliente) }));
      return "CRM actualizado";
    }
    case "nota_conversacion": {
      const { customer, convo } = await resolveChat(companyId, await clienteOf(action.cliente));
      await recordMessage({ companyId, customerId: customer.id, conversationId: convo.id, role: "SYSTEM", message: `🔔 ${action.texto.slice(0, 500)}`, rawPayload: { source: EXTERNAL_NOTE_SOURCE, autor: actorName }, silent: true });
      return "Nota guardada en el chat";
    }
  }
}

const errorText = (err: unknown): string => {
  if (err instanceof AppError) return err.message;
  const issues = (err as { issues?: Array<{ path: unknown[]; message: string }> }).issues;
  if (Array.isArray(issues)) return issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
  return err instanceof Error ? err.message : "error";
};

/** Ejecuta (o simula) las acciones de una regla sobre un aviso. */
async function runRule(companyId: string, rule: HookRule, payload: unknown, actorName: string, simulate: boolean): Promise<Array<ActionResult & { haria?: unknown; faltan?: string[] }>> {
  const vars = avisoVars(payload);
  const rendered = rule.acciones.map((a) => renderAction(a, vars));
  const orderRef = rendered.map((r) => r.value).find((a) => a.tipo === "actualizar_pedido") as Extract<HookAction, { tipo: "actualizar_pedido" }> | undefined;
  let cached: ClienteRef | null | undefined;
  const fallbackCliente = async () => {
    if (cached !== undefined) return cached;
    const id = orderRef ? await customerOfOrder(companyId, orderRef.pedido) : null;
    cached = id ? { id } : null;
    return cached;
  };
  const out: Array<ActionResult & { haria?: unknown; faltan?: string[] }> = [];
  let stopped = false;
  for (const r of rendered) {
    const tipo = r.value.tipo;
    if (simulate) {
      out.push({ tipo, ok: !r.faltan.length, haria: r.value, ...(r.faltan.length ? { faltan: r.faltan, error: `El aviso no trae: ${r.faltan.join(", ")}` } : {}) });
      continue;
    }
    if (stopped) {
      out.push({ tipo, ok: false, omitida: true, detalle: "No se ejecutó porque una acción anterior falló" });
      continue;
    }
    if (r.faltan.length) {
      out.push({ tipo, ok: false, error: `El aviso no trae: ${r.faltan.join(", ")}` });
      stopped = true;
      continue;
    }
    try {
      out.push({ tipo, ok: true, detalle: await runAction(companyId, r.value, fallbackCliente, actorName) });
    } catch (err) {
      out.push({ tipo, ok: false, error: errorText(err).slice(0, 300) });
      stopped = true;
    }
  }
  return out;
}

/** Procesa un aviso guardado. Nunca lanza: el resultado queda en el registro. */
export async function processHookEvent(eventId: string): Promise<void> {
  try {
    const ev = await prisma.inboundHookEvent.findUnique({ where: { id: eventId }, include: { hook: { include: { connection: true } } } });
    if (!ev) return;
    const finish = (status: string, results: unknown[]) =>
      prisma.inboundHookEvent.update({ where: { id: ev.id }, data: { status, results: results as Prisma.InputJsonValue, processedAt: new Date() } });
    const hook = ev.hook;
    if (shouldIgnore(asIgnore(hook.ignoreOrigin), ev.payload)) {
      await finish("IGNORADO", [{ detalle: "Ignorado por el filtro de origen" }]);
      return;
    }
    const rule = matchRule(asRules(hook.rules), ev.event);
    if (!rule) {
      await finish("IGNORADO", [{ detalle: "No hay mapeo para este evento" }]);
      return;
    }
    const actorName = `${HOOK_ACTOR_PREFIX}${hook.connection.name}`;
    const results = await runAsActor(actorName, () =>
      runInAviso({ connectionId: hook.connectionId, hosts: connectionHosts(hook.connection) }, () => runRule(ev.companyId, rule, ev.payload, actorName, false)),
    );
    await finish(overallStatus(results), results);
  } catch (err) {
    console.error("[avisos entrantes] procesar falló:", err instanceof Error ? err.message : err);
    await prisma.inboundHookEvent.update({ where: { id: eventId }, data: { status: "ERROR", results: [{ ok: false, error: "Error interno al procesar" }], processedAt: new Date() } }).catch(() => undefined);
  }
}

/** Dice qué haría FlowApp con un aviso de ejemplo. No ejecuta ni le escribe a nadie. */
export async function previewHook(companyId: string, connectionId: string, sample: unknown, headerEvent?: string | null) {
  const h = await loadHook(companyId, connectionId);
  if (sample === null || typeof sample !== "object") throw new AppError("El ejemplo debe ser un objeto JSON", 422);
  // `headerEvent`: el nombre del evento que en un aviso real llegaría en la cabecera configurada.
  const event = eventNameOf(sample, h.eventField, h.eventHeader ? headerEvent : null);
  const base = { evento: event || null, campoEvento: h.eventField, ...(h.eventHeader ? { cabeceraEvento: h.eventHeader } : {}), idAviso: externalIdOf(sample, h.idField, event || "(sin evento)", JSON.stringify(sample)), variables: Object.keys(avisoVars(sample)).slice(0, 60) };
  if (h.idHeader) Object.assign(base, { notaId: `En un aviso real el id sale de la cabecera ${h.idHeader}; en esta simulación se toma del cuerpo.` });
  if (!event) {
    const nota = h.eventHeader
      ? `En un aviso real el evento llega en la cabecera ${h.eventHeader}. Para simular, indica el nombre del evento junto al ejemplo.`
      : `El ejemplo no trae el campo «${h.eventField}». Cambia el campo del evento en la configuración.`;
    return { ...base, resultado: "SIN_EVENTO", nota, acciones: [] };
  }
  if (shouldIgnore(asIgnore(h.ignoreOrigin), sample)) return { ...base, resultado: "IGNORADO", nota: "Se ignoraría por el filtro de origen.", acciones: [] };
  const rule = matchRule(asRules(h.rules), event);
  if (!rule) return { ...base, resultado: "SIN_MAPEO", nota: `No hay mapeo para «${event}»: solo quedaría en el registro.`, acciones: [] };
  const acciones = await runRule(companyId, rule, sample, "simulación", true);
  return { ...base, resultado: acciones.every((a) => a.ok) ? "OK" : "FALTAN_DATOS", nota: "Simulación: no se ejecutó nada.", acciones };
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------
export interface HookEventFilter {
  connectionId?: string;
  event?: string;
  status?: string;
  from?: Date;
  to?: Date;
  page?: number;
  limit?: number;
}

export async function listHookEvents(companyId: string, f: HookEventFilter = {}) {
  const limit = Math.min(Math.max(f.limit ?? 30, 1), 100);
  const page = Math.max(f.page ?? 1, 1);
  const where: Prisma.InboundHookEventWhereInput = {
    companyId,
    ...(f.connectionId ? { hook: { connectionId: f.connectionId } } : {}),
    ...(f.event ? { event: { contains: f.event, mode: "insensitive" } } : {}),
    ...(f.status ? { status: f.status.toUpperCase() } : {}),
    ...(f.from || f.to ? { createdAt: { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.inboundHookEvent.count({ where }),
    prisma.inboundHookEvent.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit, include: { hook: { select: { connectionId: true, connection: { select: { name: true } } } } } }),
  ]);
  return {
    total,
    page,
    limit,
    items: rows.map((r) => ({ id: r.id, connectionId: r.hook.connectionId, conexion: r.hook.connection.name, event: r.event, externalId: r.externalId, status: r.status, results: r.results, payload: r.payload, createdAt: r.createdAt, processedAt: r.processedAt })),
  };
}

/** Vuelve a procesar un aviso que no terminó bien (nunca uno ya procesado). */
export async function reprocessHookEvent(companyId: string, eventId: string) {
  if (!UUID_RE.test(eventId)) throw new AppError("Aviso no encontrado", 404);
  const ev = await prisma.inboundHookEvent.findFirst({ where: { id: eventId, companyId }, select: { id: true, status: true } });
  if (!ev) throw new AppError("Aviso no encontrado", 404);
  if (ev.status === "PROCESADO") throw new AppError("Ese aviso ya se procesó completo: no se repite", 409);
  if (ev.status === "PARCIAL") throw new AppError("Ese aviso ya ejecutó parte de sus acciones: repetirlo las duplicaría. Hazlo a mano.", 409);
  await processHookEvent(ev.id);
  const after = await prisma.inboundHookEvent.findUnique({ where: { id: ev.id }, select: { status: true, results: true } });
  return { id: ev.id, status: after?.status ?? "ERROR", results: after?.results ?? [] };
}
