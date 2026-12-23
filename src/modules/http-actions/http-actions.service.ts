import crypto from "crypto";
import { publicChannel } from "../../lib/wa-channel";
import { lineInfoOfChannel } from "../whatsapp-lines/lines.core";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { decryptCredential, encryptCredential } from "../../lib/credentials-crypto";
import type { FlatVars } from "../../lib/http-template";
import type { CreateActionDto, CreateConnectionDto, HttpRequestDto, UpdateActionDto, UpdateConnectionDto } from "./http-actions.schemas";
import { asAgentParams } from "./http-action-params";
import { asErrorRules, asSaveVars, asStringList } from "./http-action-response";
import { asCreateOrderConfig } from "../orders/external-order.service";
import { isHiddenNumber } from "../whatsapp-groups/group-pacing";
import { ensureBaseline, getRevision, recordRevision, type RevisionChange } from "./integration-revisions.service";
import { createActionSchema, createConnectionSchema, updateActionSchema, updateConnectionSchema } from "./http-actions.schemas";
import { newSigningSecret } from "../../lib/hmac-signature";
import { cleanHosts, runHttpAction, toRunnableConnection, toRunnableRequest, type HttpRunSource } from "./http-action-runner";

// ---------------------------------------------------------------------------
// Conexiones
// ---------------------------------------------------------------------------

function maskSecret(stored: string | null): string | null {
  if (!stored) return null;
  const plain = decryptCredential(stored);
  return plain ? `•••${plain.slice(-4)}` : null;
}

const connectionSelect = {
  id: true,
  name: true,
  baseUrl: true,
  authType: true,
  authName: true,
  authSecret: true,
  headers: true,
  timeoutMs: true,
  agentInstructions: true,
  testBaseUrl: true,
  testAuthSecret: true,
  useTest: true,
  allowedHosts: true,
  oauthTokenUrl: true,
  oauthScope: true,
  signRequests: true,
  signSecret: true,
  createdAt: true,
  updatedAt: true,
  _count: { select: { actions: true } },
} satisfies Prisma.HttpConnectionSelect;

function serializeConnection(row: Prisma.HttpConnectionGetPayload<{ select: typeof connectionSelect }>) {
  // Las credenciales (principal y de prueba) nunca salen: solo si existen y sus últimos 4.
  const { authSecret, testAuthSecret, signSecret, _count, ...rest } = row;
  return {
    ...rest,
    signSecretSet: !!signSecret,
    authSecretSet: !!authSecret,
    authSecretMasked: maskSecret(authSecret),
    testSecretSet: !!testAuthSecret,
    testSecretMasked: maskSecret(testAuthSecret),
    actionsCount: _count.actions,
  };
}

export async function listConnections(companyId: string) {
  const rows = await prisma.httpConnection.findMany({ where: { companyId }, orderBy: { createdAt: "asc" }, select: connectionSelect });
  return rows.map(serializeConnection);
}

/** Límites con los que nace una acción nueva disponible para el agente. */
export const DEFAULT_MAX_PER_MINUTE = 30;
export const DEFAULT_MAX_PER_CUSTOMER_DAY = 30;

/** Copia de una conexión para el historial: nunca lleva la credencial, solo si existe. */
async function connectionSnapshot(id: string): Promise<Record<string, unknown> | null> {
  const row = await prisma.httpConnection.findUnique({ where: { id } });
  if (!row) return null;
  const { authSecret, testAuthSecret, signSecret, ...rest } = row;
  return { ...rest, authSecretSet: Boolean(authSecret), testSecretSet: Boolean(testAuthSecret), signSecretSet: Boolean(signSecret) };
}

async function actionSnapshot(id: string): Promise<Record<string, unknown> | null> {
  return prisma.httpAction.findUnique({ where: { id } });
}

export async function createConnection(companyId: string, dto: CreateConnectionDto, opts: { change?: RevisionChange } = {}) {
  const row = await prisma.httpConnection.create({
    data: {
      companyId,
      name: dto.name,
      baseUrl: dto.baseUrl ?? "",
      authType: dto.authType,
      authName: dto.authName?.trim() || null,
      authSecret: dto.authSecret?.trim() ? encryptCredential(dto.authSecret.trim()) : null,
      headers: dto.headers ?? {},
      timeoutMs: dto.timeoutMs ?? 15000,
      agentInstructions: dto.agentInstructions?.trim() || null,
      testBaseUrl: dto.testBaseUrl?.trim() || null,
      testAuthSecret: dto.testAuthSecret?.trim() ? encryptCredential(dto.testAuthSecret.trim()) : null,
      useTest: Boolean(dto.useTest && dto.testBaseUrl?.trim()),
      allowedHosts: cleanHosts(dto.allowedHosts ?? []),
      oauthTokenUrl: dto.oauthTokenUrl?.trim() || null,
      oauthScope: dto.oauthScope?.trim() || null,
      signRequests: Boolean(dto.signRequests),
      // Con la firma encendida la conexión nace con su secreto (se ve una vez, por enlace o en el panel).
      signSecret: dto.signRequests ? encryptCredential(newSigningSecret()) : null,
    },
    select: connectionSelect,
  });
  const snap = await connectionSnapshot(row.id);
  if (snap) await recordRevision({ companyId, entityType: "HTTP_CONNECTION", entityId: row.id, entityName: row.name, change: opts.change ?? "CREATE", snapshot: snap });
  return serializeConnection(row);
}

export async function updateConnection(companyId: string, id: string, dto: UpdateConnectionDto, opts: { change?: RevisionChange } = {}) {
  const existing = await prisma.httpConnection.findFirst({ where: { id, companyId }, select: { id: true, name: true, signSecret: true } });
  if (!existing) throw new AppError("Conexión no encontrada", 404);
  const before = await connectionSnapshot(id);
  if (before) await ensureBaseline({ companyId, entityType: "HTTP_CONNECTION", entityId: id, entityName: existing.name, snapshot: before });
  const data: Prisma.HttpConnectionUpdateInput = {};
  if (dto.name !== undefined) data.name = dto.name;
  if (dto.baseUrl !== undefined) data.baseUrl = dto.baseUrl ?? "";
  if (dto.authType !== undefined) data.authType = dto.authType;
  if (dto.authName !== undefined) data.authName = dto.authName?.trim() || null;
  if (dto.headers !== undefined) data.headers = dto.headers ?? {};
  if (dto.timeoutMs !== undefined) data.timeoutMs = dto.timeoutMs;
  if (dto.agentInstructions !== undefined) data.agentInstructions = dto.agentInstructions?.trim() || null;
  if (dto.testBaseUrl !== undefined) data.testBaseUrl = dto.testBaseUrl?.trim() || null;
  if (dto.useTest !== undefined) data.useTest = dto.useTest;
  if (dto.allowedHosts !== undefined) data.allowedHosts = cleanHosts(dto.allowedHosts ?? []);
  if (dto.oauthTokenUrl !== undefined) data.oauthTokenUrl = dto.oauthTokenUrl?.trim() || null;
  if (dto.oauthScope !== undefined) data.oauthScope = dto.oauthScope?.trim() || null;
  if (dto.signRequests !== undefined) {
    data.signRequests = dto.signRequests;
    // Primera vez que se enciende: se genera el secreto. Apagarla no lo borra (se puede volver a encender).
    if (dto.signRequests && !existing.signSecret) data.signSecret = encryptCredential(newSigningSecret());
  }
  // Credencial de prueba: mismas reglas que la principal (undefined / "" = no tocar; null = borrar).
  if (dto.testAuthSecret === null) data.testAuthSecret = null;
  else if (typeof dto.testAuthSecret === "string" && dto.testAuthSecret.trim()) data.testAuthSecret = encryptCredential(dto.testAuthSecret.trim());
  // Secreto: undefined / "" = no tocar; null = borrar; texto = reemplazar (cifrado).
  if (dto.authSecret === null) data.authSecret = null;
  else if (typeof dto.authSecret === "string" && dto.authSecret.trim()) data.authSecret = encryptCredential(dto.authSecret.trim());
  const row = await prisma.httpConnection.update({ where: { id }, data, select: connectionSelect });
  const snap = await connectionSnapshot(id);
  if (snap) {
    await recordRevision({
      companyId,
      entityType: "HTTP_CONNECTION",
      entityId: id,
      entityName: row.name,
      change: opts.change ?? "UPDATE",
      snapshot: snap,
      // La credencial no se guarda: solo queda anotado que se cambió.
      extraChanged: [
        ...(data.authSecret !== undefined && before?.authSecretSet === snap.authSecretSet ? ["credencial"] : []),
        ...(data.testAuthSecret !== undefined && before?.testSecretSet === snap.testSecretSet ? ["credencial de prueba"] : []),
      ],
    });
  }
  return serializeConnection(row);
}

/**
 * Genera un secreto de firma nuevo para la conexión y lo devuelve en claro UNA vez
 * (el anterior deja de valer). Solo para el panel del dueño y el enlace seguro.
 */
export async function rotateConnectionSignSecret(companyId: string, id: string): Promise<{ secret: string; name: string }> {
  const existing = await prisma.httpConnection.findFirst({ where: { id, companyId }, select: { id: true, name: true } });
  if (!existing) throw new AppError("Conexión no encontrada", 404);
  const secret = newSigningSecret();
  await prisma.httpConnection.update({ where: { id }, data: { signSecret: encryptCredential(secret), signRequests: true } });
  const snap = await connectionSnapshot(id);
  if (snap) await recordRevision({ companyId, entityType: "HTTP_CONNECTION", entityId: id, entityName: existing.name, change: "UPDATE", snapshot: snap, extraChanged: ["secreto de firma"] });
  return { secret, name: existing.name };
}

export async function deleteConnection(companyId: string, id: string) {
  const existing = await prisma.httpConnection.findFirst({
    where: { id, companyId },
    select: { id: true, actions: { select: { id: true, name: true } } },
  });
  if (!existing) throw new AppError("Conexión no encontrada", 404);
  if (existing.actions.length) {
    throw new AppError(
      `Esta conexión la usan ${existing.actions.length} acción(es): ${existing.actions.map((a) => a.name).join(", ")}. Cámbialas de conexión antes de borrarla.`,
      409,
    );
  }
  const snap = await connectionSnapshot(id);
  await prisma.httpConnection.delete({ where: { id } });
  if (snap) await recordRevision({ companyId, entityType: "HTTP_CONNECTION", entityId: id, entityName: String(snap.name ?? ""), change: "DELETE", snapshot: snap });
  return { success: true };
}

// ---------------------------------------------------------------------------
// Acciones
// ---------------------------------------------------------------------------

const actionSelect = {
  id: true,
  connectionId: true,
  name: true,
  description: true,
  method: true,
  url: true,
  query: true,
  headers: true,
  bodyType: true,
  body: true,
  responseVar: true,
  retries: true,
  agentEnabled: true,
  agentDescription: true,
  agentParams: true,
  oncePerCustomer: true,
  agentResultHint: true,
  idempotencyAuto: true,
  idempotencyHeader: true,
  responseSelect: true,
  responseMaxItems: true,
  replyField: true,
  errorMap: true,
  saveVars: true,
  requireConfirmation: true,
  maxPerMinute: true,
  maxPerCustomerDay: true,
  createOrder: true,
  scope: true,
  consecutiveFailures: true,
  lastRunAt: true,
  lastRunOk: true,
  lastResponseKeys: true,
  createdAt: true,
  updatedAt: true,
  connection: { select: { id: true, name: true, baseUrl: true, authType: true } },
} satisfies Prisma.HttpActionSelect;

export type HttpActionView = Prisma.HttpActionGetPayload<{ select: typeof actionSelect }> & { toolName: string | null };

/** Nombre de la tool dinámica del agente: accion_<slug> (≤ 40 chars). */
export function actionToolName(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return `accion_${slug || "sin_nombre"}`;
}

function withToolName<T extends { name: string; agentEnabled: boolean }>(row: T): T & { toolName: string | null } {
  return { ...row, toolName: row.agentEnabled ? actionToolName(row.name) : null };
}

async function assertConnection(companyId: string, connectionId: string | null | undefined) {
  if (!connectionId) return;
  const c = await prisma.httpConnection.findFirst({ where: { id: connectionId, companyId }, select: { id: true } });
  if (!c) throw new AppError("La conexión elegida no existe", 404);
}

export async function listActions(companyId: string): Promise<HttpActionView[]> {
  const rows = await prisma.httpAction.findMany({ where: { companyId }, orderBy: { createdAt: "asc" }, select: actionSelect });
  return rows.map(withToolName);
}

export async function getAction(companyId: string, id: string): Promise<HttpActionView> {
  const row = await prisma.httpAction.findFirst({ where: { id, companyId }, select: actionSelect });
  if (!row) throw new AppError("Acción no encontrada", 404);
  return withToolName(row);
}

async function assertUniqueToolName(companyId: string, name: string, agentEnabled: boolean, exceptId?: string) {
  if (!agentEnabled) return;
  const tool = actionToolName(name);
  const others = await prisma.httpAction.findMany({
    where: { companyId, agentEnabled: true, ...(exceptId ? { id: { not: exceptId } } : {}) },
    select: { name: true },
  });
  if (others.some((o) => actionToolName(o.name) === tool)) {
    throw new AppError(`Ya hay otra acción del agente con el mismo nombre de herramienta (${tool}). Cambia el nombre.`, 409);
  }
}

export interface ActionScope {
  productIds: string[];
  adSourceIds: string[];
}

/** Alcance guardado → forma usable (null = sin alcance: la acción está siempre disponible). */
export function asActionScope(raw: unknown): ActionScope | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as { productIds?: unknown; adSourceIds?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? "").trim()).filter(Boolean) : []);
  const scope = { productIds: list(r.productIds), adSourceIds: list(r.adSourceIds) };
  return scope.productIds.length || scope.adSourceIds.length ? scope : null;
}

/**
 * ¿La acción aplica a este chat? Sin alcance, siempre. Con alcance, basta con que el chat
 * trate de uno de sus productos O haya llegado por uno de sus anuncios.
 */
export function actionInScope(scope: ActionScope | null | undefined, chat: { productIds: string[]; adSourceIds: string[] }): boolean {
  if (!scope) return true;
  return scope.productIds.some((id) => chat.productIds.includes(id)) || scope.adSourceIds.some((id) => chat.adSourceIds.includes(id));
}

function scopeToStore(scope: { productIds?: string[]; adSourceIds?: string[] } | null | undefined): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const s = asActionScope(scope);
  return s ? (s as unknown as Prisma.InputJsonValue) : Prisma.JsonNull;
}

/** El producto del pedido debe ser del catálogo de este negocio. */
async function assertOrderProduct(companyId: string, productId: string) {
  const p = await prisma.product.findFirst({ where: { id: productId, companyId }, select: { id: true } });
  if (!p) throw new AppError("El producto elegido para «Crear pedido» no existe en tu catálogo", 404);
}

export async function createAction(companyId: string, dto: CreateActionDto, opts: { change?: RevisionChange } = {}): Promise<HttpActionView> {
  await assertConnection(companyId, dto.connectionId);
  if (dto.createOrder) await assertOrderProduct(companyId, dto.createOrder.productId);
  await assertUniqueToolName(companyId, dto.name, dto.agentEnabled ?? false);
  const row = await prisma.httpAction.create({
    data: {
      companyId,
      connectionId: dto.connectionId ?? null,
      name: dto.name,
      description: dto.description?.trim() || null,
      method: dto.method,
      url: dto.url,
      query: dto.query ?? [],
      headers: dto.headers ?? [],
      bodyType: dto.bodyType,
      body: dto.body ?? null,
      responseVar: dto.responseVar ?? "api",
      retries: dto.retries ?? 1,
      agentEnabled: dto.agentEnabled ?? false,
      agentDescription: dto.agentDescription?.trim() || null,
      agentParams: dto.agentParams ?? [],
      oncePerCustomer: dto.oncePerCustomer ?? false,
      agentResultHint: dto.agentResultHint?.trim() || null,
      idempotencyAuto: dto.idempotencyAuto ?? false,
      idempotencyHeader: dto.idempotencyHeader?.trim() || null,
      responseSelect: dto.responseSelect ?? [],
      responseMaxItems: dto.responseMaxItems ?? null,
      replyField: dto.replyField?.trim() || null,
      errorMap: (dto.errorMap ?? []) as Prisma.InputJsonValue,
      saveVars: (dto.saveVars ?? []) as Prisma.InputJsonValue,
      requireConfirmation: dto.requireConfirmation ?? false,
      // Una acción nueva para el agente nace con un límite prudente (un bucle no golpea
      // la API externa); null explícito = sin límite. Las que ya existían no cambian.
      maxPerMinute: dto.maxPerMinute !== undefined ? dto.maxPerMinute : dto.agentEnabled ? DEFAULT_MAX_PER_MINUTE : null,
      maxPerCustomerDay: dto.maxPerCustomerDay !== undefined ? dto.maxPerCustomerDay : dto.agentEnabled ? DEFAULT_MAX_PER_CUSTOMER_DAY : null,
      createOrder: dto.createOrder ? (dto.createOrder as Prisma.InputJsonValue) : Prisma.JsonNull,
      scope: scopeToStore(dto.scope),
    },
    select: actionSelect,
  });
  const snap = await actionSnapshot(row.id);
  if (snap) await recordRevision({ companyId, entityType: "HTTP_ACTION", entityId: row.id, entityName: row.name, change: opts.change ?? "CREATE", snapshot: snap });
  return withToolName(row);
}

export async function updateAction(companyId: string, id: string, dto: UpdateActionDto, opts: { change?: RevisionChange } = {}): Promise<HttpActionView> {
  const existing = await prisma.httpAction.findFirst({ where: { id, companyId }, select: { id: true, name: true, agentEnabled: true, body: true, bodyType: true } });
  if (!existing) throw new AppError("Acción no encontrada", 404);
  if (dto.connectionId !== undefined) await assertConnection(companyId, dto.connectionId);
  // Coherencia cuerpo/tipo: una edición parcial no debe dejar la acción inservible.
  const nextType = dto.bodyType ?? existing.bodyType;
  const nextBody = dto.body !== undefined ? dto.body : existing.body;
  // Al restaurar una versión se aplica la copia completa tal cual: estas guardas son para ediciones parciales.
  const partial = opts.change !== "RESTORE";
  if (partial && dto.body !== undefined && !(nextBody ?? "").trim() && nextType !== "NONE") {
    throw new AppError("Para quitar el cuerpo manda bodyType 'NONE'; si solo querías cambiar otra cosa, no envíes body.", 422);
  }
  if (partial && dto.bodyType !== undefined && dto.body === undefined && (existing.body ?? "").trim()) {
    const looksJson = /^\s*[[{]/.test(existing.body ?? "");
    if (nextType === "JSON" && !looksJson) throw new AppError("El cuerpo guardado no es JSON: si cambias bodyType a JSON manda también el body.", 422);
    if (nextType === "FORM" && looksJson) throw new AppError("El cuerpo guardado es JSON, no un formulario: manda también el body.", 422);
  }
  await assertUniqueToolName(companyId, dto.name ?? existing.name, dto.agentEnabled ?? existing.agentEnabled, id);
  const before = await actionSnapshot(id);
  if (before) await ensureBaseline({ companyId, entityType: "HTTP_ACTION", entityId: id, entityName: existing.name, snapshot: before });
  const data: Prisma.HttpActionUpdateInput = {};
  if (dto.connectionId !== undefined) data.connection = dto.connectionId ? { connect: { id: dto.connectionId } } : { disconnect: true };
  if (dto.name !== undefined) data.name = dto.name;
  if (dto.description !== undefined) data.description = dto.description?.trim() || null;
  if (dto.method !== undefined) data.method = dto.method;
  if (dto.url !== undefined) data.url = dto.url;
  if (dto.query !== undefined) data.query = dto.query ?? [];
  if (dto.headers !== undefined) data.headers = dto.headers ?? [];
  if (dto.bodyType !== undefined) data.bodyType = dto.bodyType;
  if (dto.body !== undefined) data.body = dto.body ?? null;
  if (dto.responseVar !== undefined) data.responseVar = dto.responseVar ?? "api";
  if (dto.retries !== undefined) data.retries = dto.retries ?? 1;
  if (dto.agentEnabled !== undefined) data.agentEnabled = dto.agentEnabled;
  if (dto.agentDescription !== undefined) data.agentDescription = dto.agentDescription?.trim() || null;
  if (dto.agentParams !== undefined) data.agentParams = dto.agentParams ?? [];
  if (dto.oncePerCustomer !== undefined) data.oncePerCustomer = dto.oncePerCustomer;
  if (dto.agentResultHint !== undefined) data.agentResultHint = dto.agentResultHint?.trim() || null;
  if (dto.idempotencyAuto !== undefined) data.idempotencyAuto = dto.idempotencyAuto;
  if (dto.idempotencyHeader !== undefined) data.idempotencyHeader = dto.idempotencyHeader?.trim() || null;
  if (dto.responseSelect !== undefined) data.responseSelect = dto.responseSelect ?? [];
  if (dto.responseMaxItems !== undefined) data.responseMaxItems = dto.responseMaxItems ?? null;
  if (dto.replyField !== undefined) data.replyField = dto.replyField?.trim() || null;
  if (dto.errorMap !== undefined) data.errorMap = (dto.errorMap ?? []) as Prisma.InputJsonValue;
  if (dto.saveVars !== undefined) data.saveVars = (dto.saveVars ?? []) as Prisma.InputJsonValue;
  if (dto.requireConfirmation !== undefined) data.requireConfirmation = dto.requireConfirmation;
  if (dto.maxPerMinute !== undefined) data.maxPerMinute = dto.maxPerMinute ?? null;
  if (dto.maxPerCustomerDay !== undefined) data.maxPerCustomerDay = dto.maxPerCustomerDay ?? null;
  if (dto.scope !== undefined) data.scope = scopeToStore(dto.scope);
  if (dto.createOrder !== undefined) {
    if (dto.createOrder) await assertOrderProduct(companyId, dto.createOrder.productId);
    data.createOrder = dto.createOrder ? (dto.createOrder as Prisma.InputJsonValue) : Prisma.JsonNull;
  }
  const row = await prisma.httpAction.update({ where: { id }, data, select: actionSelect });
  const snap = await actionSnapshot(id);
  if (snap) await recordRevision({ companyId, entityType: "HTTP_ACTION", entityId: id, entityName: row.name, change: opts.change ?? "UPDATE", snapshot: snap });
  return withToolName(row);
}

export async function deleteAction(companyId: string, id: string) {
  const existing = await prisma.httpAction.findFirst({ where: { id, companyId }, select: { id: true, name: true } });
  if (!existing) throw new AppError("Acción no encontrada", 404);
  const snap = await actionSnapshot(id);
  await prisma.httpAction.delete({ where: { id } });
  if (snap) await recordRevision({ companyId, entityType: "HTTP_ACTION", entityId: id, entityName: existing.name, change: "DELETE", snapshot: snap });
  return { success: true };
}

/**
 * Vuelve un elemento a una versión guardada. Si el elemento ya no existe (se borró) lo
 * crea de nuevo con otro id. La credencial de una conexión NO se restaura (nunca se
 * guardó): queda la actual, o vacía si la conexión se vuelve a crear.
 */
export async function restoreRevision(companyId: string, revisionId: string) {
  const rev = await getRevision(companyId, revisionId);
  if (!rev) throw new AppError("Versión no encontrada", 404);
  const snap = (rev.snapshot ?? {}) as Record<string, unknown>;
  if (rev.entityType === "HTTP_ACTION") {
    // La conexión guardada pudo borrarse: en ese caso la acción vuelve sin conexión.
    const connId = typeof snap.connectionId === "string" ? snap.connectionId : null;
    const connOk = connId ? await prisma.httpConnection.findFirst({ where: { id: connId, companyId }, select: { id: true } }) : null;
    const input = { ...snap, connectionId: connOk ? connId : null };
    const exists = await prisma.httpAction.findFirst({ where: { id: rev.entityId, companyId }, select: { id: true } });
    if (exists) {
      const dto = updateActionSchema.parse(input);
      const action = await updateAction(companyId, rev.entityId, dto, { change: "RESTORE" });
      return { tipo: "accion" as const, id: action.id, nombre: action.name, recreada: false, sinConexion: Boolean(connId && !connOk) };
    }
    const action = await createAction(companyId, createActionSchema.parse(input), { change: "RESTORE" });
    return { tipo: "accion" as const, id: action.id, nombre: action.name, recreada: true, sinConexion: Boolean(connId && !connOk) };
  }
  if (rev.entityType === "HTTP_CONNECTION") {
    const exists = await prisma.httpConnection.findFirst({ where: { id: rev.entityId, companyId }, select: { id: true } });
    if (exists) {
      const { authSecret: _omit, ...dto } = updateConnectionSchema.parse(snap);
      void _omit;
      const conn = await updateConnection(companyId, rev.entityId, dto, { change: "RESTORE" });
      return { tipo: "conexion" as const, id: conn.id, nombre: conn.name, recreada: false, sinConexion: false };
    }
    const conn = await createConnection(companyId, { ...createConnectionSchema.parse(snap), authSecret: undefined }, { change: "RESTORE" });
    return { tipo: "conexion" as const, id: conn.id, nombre: conn.name, recreada: true, sinConexion: false };
  }
  throw new AppError("Ese tipo de elemento aún no se puede restaurar", 422);
}

// ---------------------------------------------------------------------------
// Ejecución (compartida por panel, flujos, entrega y agente)
// ---------------------------------------------------------------------------

/** Carga acción + conexión del tenant listas para ejecutar. */
export async function loadRunnableAction(companyId: string, actionId: string) {
  const row = await prisma.httpAction.findFirst({ where: { id: actionId, companyId }, include: { connection: true } });
  if (!row) return null;
  return {
    row,
    request: toRunnableRequest(row),
    connection: toRunnableConnection(row.connection),
    auto: (vars: FlatVars) => autoIdempotencyFor(row, vars),
    limits: { perMinute: row.maxPerMinute, perCustomerDay: row.maxPerCustomerDay },
  };
}

/**
 * Llave de idempotencia automática de una acción (null si está apagada). La semilla es
 * `<mensaje>:<acción>`; sin mensaje (prueba, entrega) se usa un id al azar: la cabecera
 * sale igual, pero no hay reintento que deduplicar.
 */
export function autoIdempotencyFor(
  row: { name: string; idempotencyAuto?: boolean | null; idempotencyHeader?: string | null },
  vars: FlatVars,
): { header: string; seed: string } | null {
  if (!row.idempotencyAuto) return null;
  const slug = actionToolName(row.name).replace(/^accion_/, "");
  return { header: row.idempotencyHeader?.trim() || "Idempotency-Key", seed: `${vars.mensajeId || crypto.randomUUID()}:${slug}` };
}

/** Fecha y hora en la zona del negocio (AAAA-MM-DD y HH:mm), sin librería de fechas. */
function localDateTime(now: Date, timeZone: string): { date: string; time: string } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
    return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
  } catch {
    return { date: now.toISOString().slice(0, 10), time: now.toISOString().slice(11, 16) };
  }
}

/**
 * Variables de contexto (función pura): ids estables, teléfono normalizado, fecha y hora
 * del negocio y canal. `telefonoValido` es false cuando el «teléfono» es un identificador
 * de WhatsApp (número oculto / LID) o no parece un número real; ahí `telefonoE164` va vacío
 * para que el sistema externo no guarde un número que no existe.
 */
export function contextVarsFrom(input: {
  companyId?: string | null;
  timezone?: string | null;
  channel?: string | null;
  messageId?: string | null;
  phone?: string | null;
  waIsLid?: boolean | null;
  /** Línea de WhatsApp del chat (solo en negocios con líneas adicionales). */
  line?: { label: string; phone: string | null } | null;
  now?: Date;
}): FlatVars {
  const tz = input.timezone?.trim() || "America/Lima";
  const { date, time } = localDateTime(input.now ?? new Date(), tz);
  const digits = (input.phone ?? "").replace(/\D/g, "");
  const valid = digits.length >= 8 && digits.length <= 15 && !isHiddenNumber(digits, input.waIsLid);
  return {
    mensajeId: input.messageId ?? "",
    negocioId: input.companyId ?? "",
    canal: publicChannel(input.channel),
    // Línea de WhatsApp por la que habla el cliente; vacío si el negocio tiene un solo número.
    linea: input.line?.label ?? "",
    lineaNumero: input.line?.phone ?? "",
    telefonoE164: valid ? `+${digits}` : "",
    telefonoValido: valid ? "true" : "false",
    fechaHoy: date,
    horaActual: time,
    zonaHoraria: tz,
  };
}

/** Variables de contexto leídas de la base (conversación, cliente y negocio). Nunca lanza. */
export async function contextVars(input: { companyId: string; conversationId?: string | null; customerId?: string | null; timezone?: string | null }): Promise<FlatVars> {
  const isUuid = (v?: string | null): v is string => !!v && /^[0-9a-f-]{36}$/i.test(v);
  try {
    const [convo, customer, company] = await Promise.all([
      isUuid(input.conversationId)
        ? prisma.conversation.findFirst({ where: { id: input.conversationId, companyId: input.companyId }, select: { lastInboundId: true, channel: true } })
        : null,
      isUuid(input.customerId)
        ? prisma.customer.findFirst({ where: { id: input.customerId, companyId: input.companyId }, select: { phone: true, waIsLid: true } })
        : null,
      input.timezone ? null : prisma.company.findUnique({ where: { id: input.companyId }, select: { timezone: true } }),
    ]);
    return contextVarsFrom({
      companyId: input.companyId,
      timezone: input.timezone ?? company?.timezone ?? null,
      channel: convo?.channel ?? null,
      line: convo ? await lineInfoOfChannel(input.companyId, convo.channel) : null,
      messageId: convo?.lastInboundId ?? null,
      phone: customer?.phone ?? null,
      waIsLid: customer?.waIsLid ?? null,
    });
  } catch {
    return contextVarsFrom({ companyId: input.companyId, timezone: input.timezone ?? null });
  }
}

/** Variables base del negocio/cliente para cualquier petición. */
export function baseVars(input: {
  companyName?: string | null;
  customer?: { id?: string | null; name?: string | null; phone?: string | null; email?: string | null } | null;
  conversationId?: string | null;
  product?: { id?: string | null; name?: string | null; price?: string | number | null } | null;
  receiptId?: string | null;
}): FlatVars {
  const now = new Date();
  return {
    empresa: input.companyName ?? "",
    nombre: input.customer?.name ?? "",
    telefono: input.customer?.phone ?? "",
    correo: input.customer?.email ?? "",
    cliente_id: input.customer?.id ?? "",
    conversacion_id: input.conversationId ?? "",
    // Alias con el nombre nuevo (los de arriba siguen funcionando).
    clienteId: input.customer?.id ?? "",
    conversacionId: input.conversationId ?? "",
    producto: input.product?.name ?? "",
    producto_id: input.product?.id ?? "",
    precio: input.product?.price != null ? String(input.product.price) : "",
    pedido: input.receiptId ?? "",
    fecha: now.toISOString(),
    ahora_unix: String(Math.floor(now.getTime() / 1000)),
  };
}

/** Variables de prueba (contacto ficticio) para el botón Probar. */
export async function testVars(companyId: string, overrides: FlatVars = {}): Promise<FlatVars> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { name: true, timezone: true } });
  return {
    ...contextVarsFrom({ companyId, timezone: company?.timezone ?? null, channel: "whatsapp", messageId: "prueba", phone: "51999999999" }),
    ...baseVars({
      companyName: company?.name ?? "",
      customer: { id: "00000000-0000-0000-0000-000000000000", name: "Ana Torres", phone: "51999999999", email: "ana@ejemplo.com" },
      conversationId: "prueba",
      product: { id: "", name: "Producto de prueba", price: "0" },
      receiptId: "prueba",
    }),
    ...overrides,
  };
}

export interface ExecuteActionInput {
  companyId: string;
  actionId: string;
  vars: FlatVars;
  source: HttpRunSource;
  refs?: { customerId?: string | null; conversationId?: string | null; receiptId?: string | null; productId?: string | null };
  idempotencyKey?: string | null;
  /** Reintentos propios de la acción para esta ejecución (si se omite, los configurados). */
  retries?: number;
}

/** Ejecuta una acción guardada del tenant. Lanza 404 si no existe. */
export async function executeAction(input: ExecuteActionInput) {
  const loaded = await loadRunnableAction(input.companyId, input.actionId);
  if (!loaded) throw new AppError("Acción HTTP no encontrada", 404);
  const result = await runHttpAction({
    companyId: input.companyId,
    actionId: loaded.row.id,
    request: input.retries === undefined ? loaded.request : { ...loaded.request, retries: input.retries },
    connection: loaded.connection,
    vars: input.vars,
    source: input.source,
    refs: input.refs,
    idempotencyKey: input.idempotencyKey ?? null,
    autoIdempotency: loaded.auto(input.vars),
    limits: loaded.limits,
  });
  return { action: loaded.row, result };
}

export async function testAction(companyId: string, actionId: string, overrides: FlatVars) {
  const vars = await testVars(companyId, overrides);
  const { result } = await executeAction({ companyId, actionId, vars, source: "TEST" });
  return { ...result, variablesEntrada: vars };
}

export async function testInline(companyId: string, request: HttpRequestDto, overrides: FlatVars) {
  const vars = await testVars(companyId, overrides);
  let connection = null;
  if (request.connectionId) {
    const c = await prisma.httpConnection.findFirst({ where: { id: request.connectionId, companyId } });
    if (!c) throw new AppError("La conexión elegida no existe", 404);
    connection = toRunnableConnection(c);
  }
  const result = await runHttpAction({
    companyId,
    actionId: null,
    request: toRunnableRequest({ ...request, body: request.body ?? null }),
    connection,
    vars,
    source: "TEST",
  });
  return { ...result, variablesEntrada: vars };
}

// ---------------------------------------------------------------------------
// Historial
// ---------------------------------------------------------------------------

export interface ListRunsOptions {
  actionId?: string;
  customerId?: string;
  /** Teléfono (o parte) del cliente. */
  phone?: string;
  /** Estado exacto, o FALLIDAS = todo lo que no fue OK. */
  status?: "OK" | "ERROR" | "TIMEOUT" | "BLOCKED" | "FALLIDAS";
  source?: string;
  from?: string;
  to?: string;
  environment?: "prod" | "test";
  page: number;
  limit: number;
}

const validDate = (v?: string): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export async function listRuns(companyId: string, opts: ListRunsOptions) {
  const take = Math.min(Math.max(opts.limit, 1), 100);
  const skip = Math.max(opts.page - 1, 0) * take;
  const from = validDate(opts.from);
  const to = validDate(opts.to);
  // Filtro por teléfono: se resuelve a clientes del negocio (el registro guarda el id).
  let customerIds: string[] | null = null;
  const digits = (opts.phone ?? "").replace(/\D/g, "");
  if (digits.length >= 4) {
    const found = await prisma.customer.findMany({ where: { companyId, phone: { contains: digits } }, select: { id: true }, take: 50 });
    customerIds = found.map((c) => c.id);
  }
  const where: Prisma.HttpActionRunWhereInput = {
    companyId,
    ...(opts.actionId ? { actionId: opts.actionId } : {}),
    ...(opts.customerId ? { customerId: opts.customerId } : customerIds ? { customerId: { in: customerIds } } : {}),
    ...(opts.status === "FALLIDAS" ? { status: { not: "OK" } } : opts.status ? { status: opts.status } : {}),
    ...(opts.source ? { source: opts.source } : {}),
    ...(opts.environment ? { isTest: opts.environment === "test" } : {}),
    ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };
  const rows = await prisma.httpActionRun.findMany({
    where,
    orderBy: { createdAt: "desc" },
    skip,
    take: take + 1,
    select: {
      id: true,
      actionId: true,
      source: true,
      customerId: true,
      conversationId: true,
      receiptId: true,
      productId: true,
      status: true,
      httpStatus: true,
      durationMs: true,
      request: true,
      response: true,
      error: true,
      isTest: true,
      idempotencyKey: true,
      createdAt: true,
      action: { select: { name: true } },
    },
  });
  const hasMore = rows.length > take;
  const page = hasMore ? rows.slice(0, take) : rows;
  // Nombre y teléfono del cliente de cada ejecución (para leer el registro sin ids).
  const ids = [...new Set(page.map((r) => r.customerId).filter((x): x is string => !!x))];
  const customers = ids.length ? await prisma.customer.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true, phone: true } }) : [];
  const byId = new Map(customers.map((c) => [c.id, c]));
  // `bloqueado`: la ejecución aún sostiene una llave de idempotencia (una vez por cliente / por venta).
  const items = page.map(({ idempotencyKey, ...r }) => ({
    ...r,
    actionName: r.action?.name ?? null,
    action: undefined,
    customerName: r.customerId ? byId.get(r.customerId)?.name ?? null : null,
    customerPhone: r.customerId ? byId.get(r.customerId)?.phone ?? null : null,
    bloqueado: Boolean(idempotencyKey),
    bloqueoTipo: idempotencyKey ? idempotencyKey.split(":")[0] : null,
  }));
  return { items, hasMore };
}

/** Quita la llave de idempotencia de un run (permite ejecutar de nuevo una acción "una vez por cliente"). */
export async function releaseRun(companyId: string, runId: string) {
  const run = await prisma.httpActionRun.findFirst({ where: { id: runId, companyId }, select: { id: true, idempotencyKey: true } });
  if (!run) throw new AppError("Ejecución no encontrada", 404);
  if (!run.idempotencyKey) return { released: false };
  await prisma.httpActionRun.update({ where: { id: run.id }, data: { idempotencyKey: null } });
  return { released: true };
}

/** Libera el bloqueo "una vez por cliente" de una acción para un cliente concreto. */
export async function releaseAgentLock(companyId: string, actionId: string, customerId: string) {
  const r = await prisma.httpActionRun.updateMany({
    where: { companyId, actionId, customerId, idempotencyKey: { startsWith: "agent:" } },
    data: { idempotencyKey: null },
  });
  return { released: r.count };
}

/** Acciones expuestas al agente IA de un tenant (para buildBotConfig). */
export async function listAgentActions(companyId: string) {
  const rows = await prisma.httpAction.findMany({
    where: { companyId, agentEnabled: true },
    select: {
      id: true,
      name: true,
      description: true,
      agentDescription: true,
      agentParams: true,
      oncePerCustomer: true,
      agentResultHint: true,
      responseVar: true,
      method: true,
      idempotencyAuto: true,
      responseSelect: true,
      responseMaxItems: true,
      replyField: true,
      errorMap: true,
      saveVars: true,
      requireConfirmation: true,
      createOrder: true,
      scope: true,
      connection: { select: { id: true, name: true, agentInstructions: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    toolName: actionToolName(r.name),
    description: r.agentDescription?.trim() || r.description?.trim() || `Ejecuta la acción ${r.name}`,
    params: asAgentParams(r.agentParams),
    oncePerCustomer: r.oncePerCustomer,
    resultHint: r.agentResultHint?.trim() || null,
    responseVar: r.responseVar || "api",
    method: (r.method || "POST").toUpperCase(),
    idempotencyAuto: r.idempotencyAuto,
    responseSelect: asStringList(r.responseSelect),
    responseMaxItems: r.responseMaxItems ?? null,
    replyField: r.replyField?.trim() || null,
    errorMap: asErrorRules(r.errorMap),
    saveVars: asSaveVars(r.saveVars),
    requireConfirmation: r.requireConfirmation,
    createOrder: asCreateOrderConfig(r.createOrder),
    scope: asActionScope(r.scope),
    // Instrucciones de la integración (por conexión): van al prompt una vez por conexión.
    integration: r.connection?.agentInstructions?.trim() ? { id: r.connection.id, name: r.connection.name, instructions: r.connection.agentInstructions.trim() } : null,
  }));
}
