/**
 * Ejecuta una Acción HTTP (petición configurada por el dueño) con las variables
 * del contexto, registra la ejecución (secretos enmascarados) y devuelve la
 * respuesta aplanada en variables `{{<responseVar>.…}}`.
 *
 * Lo usan: la prueba desde el panel (TEST), el bloque Petición HTTP de los
 * flujos (FLOW), la entrega digital en modo HTTP_ACTION (DELIVERY) y la tool
 * dinámica del agente IA (AGENT).
 */

import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { decryptCredential } from "../../lib/credentials-crypto";
import { flattenJson, renderVars, type FlatVars } from "../../lib/http-template";
import { safeFetch, SafeFetchTimeout } from "../../lib/safe-fetch";
import { AppError } from "../../lib/app-error";
import { trackRunForAlerts } from "./http-alerts.service";
import { oauthAccessToken } from "./http-oauth";
import { signPayload } from "../../lib/hmac-signature";

/** EVENT = la ejecutó un webhook saliente (un hecho del negocio); COPILOT = el dueño desde el Copiloto. */
export type HttpRunSource = "TEST" | "FLOW" | "DELIVERY" | "AGENT" | "EVENT" | "COPILOT";

export interface KV {
  key: string;
  value: string;
}

export interface RunnableRequest {
  method: string;
  url: string;
  query: KV[];
  headers: KV[];
  bodyType: "NONE" | "JSON" | "FORM" | "RAW";
  body?: string | null;
  responseVar: string;
  retries: number;
}

export interface RunnableConnection {
  baseUrl: string;
  authType: "NONE" | "BEARER" | "HEADER" | "QUERY" | "BASIC" | "OAUTH2";
  authName?: string | null;
  /** Cifrado (tal como está en BD). */
  authSecret?: string | null;
  headers: Record<string, string>;
  timeoutMs: number;
  /** true = es el entorno de prueba de la conexión (se marca en el registro). */
  isTest?: boolean;
  /** Dominios extra a los que la conexión puede mandar su credencial (además del de su URL base). */
  allowedHosts?: string[];
  /** OAuth2 (client credentials): authName = client id, authSecret = client secret. */
  oauthTokenUrl?: string | null;
  oauthScope?: string | null;
  /** Secreto (cifrado) para firmar las peticiones; solo viene si la firma está encendida. */
  signSecret?: string | null;
}

const AUTH_TYPES = ["NONE", "BEARER", "HEADER", "QUERY", "BASIC", "OAUTH2"];

const hostOf = (u: string | null | undefined): string | null => {
  try {
    return u ? new URL(u).host.toLowerCase() : null;
  } catch {
    return null;
  }
};

/** Limpia una lista de dominios escrita por el usuario: sin protocolo ni ruta, en minúsculas. */
export function cleanHosts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const x of raw) {
    const v = String(x ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (/^[a-z0-9.-]+(:\d+)?$/.test(v) && v.includes(".")) out.add(v);
  }
  return [...out].slice(0, 10);
}

/**
 * ¿La credencial de la conexión puede viajar a esta dirección? Solo al dominio de su
 * URL base o a uno de sus dominios permitidos. Así una acción con una URL absoluta
 * hacia otro servidor no puede llevarse la credencial. Una conexión sin URL base ni
 * dominios permitidos no restringe (no hay contra qué comparar).
 */
export function credentialHostAllowed(conn: Pick<RunnableConnection, "baseUrl" | "allowedHosts">, finalUrl: string): boolean {
  const allowed = [hostOf(conn.baseUrl), ...(conn.allowedHosts ?? [])].filter((h): h is string => !!h);
  if (!allowed.length) return true;
  const target = hostOf(finalUrl);
  return !!target && allowed.includes(target);
}

export interface HttpRunResult {
  ok: boolean;
  status: "OK" | "ERROR" | "TIMEOUT" | "BLOCKED";
  httpStatus: number | null;
  durationMs: number;
  /** Variables aplanadas bajo responseVar (api.status, api.body, api.<campo>…). */
  vars: FlatVars;
  /** Cuerpo recortado (para mostrar en el panel). */
  body: string;
  json: unknown | null;
  error: string | null;
  runId: string | null;
  /** true si se devolvió una ejecución previa por idempotencia. */
  reused: boolean;
  /** true = se ejecutó contra el entorno de prueba (no debe crear pedidos ni disparar eventos reales). */
  isTest?: boolean;
}

const BODY_LOG_LIMIT = 4000;
const MASK = "•••";

function asKvList(v: unknown): KV[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x) => x && typeof x === "object" && typeof (x as KV).key === "string")
    .map((x) => ({ key: String((x as KV).key), value: String((x as KV).value ?? "") }));
}

function asHeadersMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = String(val ?? "");
  return out;
}

/** Normaliza una fila HttpAction (o una petición inline) a RunnableRequest. */
export function toRunnableRequest(row: {
  method: string;
  url: string;
  query: unknown;
  headers: unknown;
  bodyType: string;
  body?: string | null;
  responseVar?: string | null;
  retries?: number | null;
}): RunnableRequest {
  const bodyType = (["NONE", "JSON", "FORM", "RAW"].includes(row.bodyType) ? row.bodyType : "JSON") as RunnableRequest["bodyType"];
  return {
    method: (row.method || "POST").toUpperCase(),
    url: row.url,
    query: asKvList(row.query),
    headers: asKvList(row.headers),
    bodyType,
    body: row.body ?? null,
    responseVar: row.responseVar?.trim() || "api",
    retries: Math.min(Math.max(row.retries ?? 1, 0), 2),
  };
}

/** Normaliza una fila HttpConnection a RunnableConnection. */
export function toRunnableConnection(row: {
  baseUrl: string;
  authType: string;
  authName?: string | null;
  authSecret?: string | null;
  headers: unknown;
  timeoutMs: number;
  allowedHosts?: unknown;
  testBaseUrl?: string | null;
  testAuthSecret?: string | null;
  useTest?: boolean | null;
  oauthTokenUrl?: string | null;
  oauthScope?: string | null;
  signRequests?: boolean | null;
  signSecret?: string | null;
} | null | undefined, opts: { forceTest?: boolean } = {}): RunnableConnection | null {
  if (!row) return null;
  // Entorno de prueba: otra dirección y otra credencial. Solo aplica si tiene dirección
  // de prueba; la credencial de prueba, si no se puso, es la misma de producción.
  const test = Boolean((opts.forceTest || row.useTest) && row.testBaseUrl?.trim());
  const extra = {
    oauthTokenUrl: row.oauthTokenUrl?.trim() || null,
    oauthScope: row.oauthScope?.trim() || null,
    signSecret: row.signRequests && row.signSecret ? row.signSecret : null,
  };
  if (test) {
    return {
      baseUrl: row.testBaseUrl!.trim(),
      authType: (AUTH_TYPES.includes(row.authType) ? row.authType : "NONE") as RunnableConnection["authType"],
      authName: row.authName ?? null,
      authSecret: row.testAuthSecret ?? row.authSecret ?? null,
      headers: asHeadersMap(row.headers),
      timeoutMs: row.timeoutMs,
      isTest: true,
      allowedHosts: cleanHosts(row.allowedHosts),
      ...extra,
    };
  }
  return {
    baseUrl: row.baseUrl,
    authType: (AUTH_TYPES.includes(row.authType) ? row.authType : "NONE") as RunnableConnection["authType"],
    authName: row.authName ?? null,
    authSecret: row.authSecret ?? null,
    headers: asHeadersMap(row.headers),
    timeoutMs: row.timeoutMs,
    allowedHosts: cleanHosts(row.allowedHosts),
    ...extra,
  };
}

/**
 * Campos de un cuerpo de formulario. Acepta los tres formatos en que puede llegar
 * (panel, cURL pegado o Copiloto): una línea por campo `clave=valor`, todo en una
 * línea unido con `&` (estilo cURL), o un objeto JSON {clave: valor}. Los valores
 * que ya vienen codificados (%2B, %40, +) se decodifican para no codificarlos dos veces.
 */
export function parseFormBody(raw: string): Array<[string, string]> {
  const text = raw.trim();
  if (!text) return [];
  if (/^\s*\{/.test(text)) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        return Object.entries(obj).map(([k, v]) => [k, v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)]);
      }
    } catch {
      /* no era JSON: sigue como texto */
    }
  }
  const pieces = text.includes("\n") ? text.split(/\r?\n/) : text.split("&");
  const out: Array<[string, string]> = [];
  for (const piece of pieces) {
    const idx = piece.indexOf("=");
    if (idx <= 0) continue;
    const key = piece.slice(0, idx).trim();
    let value = piece.slice(idx + 1).trim();
    // Ya codificado (viene de un cURL): decodificar; `+` es espacio solo en ese caso.
    if (/%[0-9a-fA-F]{2}/.test(value)) {
      try {
        value = decodeURIComponent(value.replace(/\+/g, " "));
      } catch {
        /* se deja tal cual */
      }
    }
    out.push([key, value]);
  }
  return out;
}

function joinUrl(baseUrl: string, url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (!baseUrl) return url;
  // «/» a secas = la URL base tal cual la escribió el dueño (webhooks de Make, Zapier, n8n).
  if (!url.replace(/^\/+/, "")) return baseUrl;
  return `${baseUrl.replace(/\/+$/, "")}/${url.replace(/^\/+/, "")}`;
}

function maskValue(v: string, secret: string | null): string {
  if (!v) return v;
  if (secret && v.includes(secret)) return v.split(secret).join(MASK);
  return v;
}

function maskHeaders(h: Record<string, string>, secret: string | null, authName: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    const lk = k.toLowerCase();
    if (lk === "authorization" || lk === "x-api-key" || lk === "api-key" || (authName && lk === authName.toLowerCase())) {
      out[k] = MASK;
    } else {
      out[k] = maskValue(v, secret);
    }
  }
  return out;
}

function errorMessage(err: unknown): string {
  if (err instanceof SafeFetchTimeout) return err.message;
  if (err instanceof AppError) return err.message;
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code) return `Error de red (${cause.code})`;
    return err.message || "Error de red";
  }
  return "Error desconocido";
}

/**
 * Arma URL, cabeceras y cuerpo a partir de la petición + conexión + variables.
 * Devuelve también la versión enmascarada para el historial.
 */
export function buildHttpRequest(req: RunnableRequest, conn: RunnableConnection | null, vars: FlatVars, extra: { accessToken?: string | null } = {}) {
  const secret = conn?.authSecret ? decryptCredential(conn.authSecret) : "";
  const url = new URL(joinUrl(conn?.baseUrl ?? "", renderVars(req.url, vars)));
  for (const q of req.query) {
    if (!q.key.trim()) continue;
    url.searchParams.set(renderVars(q.key, vars), renderVars(q.value, vars));
  }
  const headers: Record<string, string> = { ...(conn?.headers ?? {}) };
  for (const h of req.headers) {
    if (!h.key.trim()) continue;
    headers[renderVars(h.key, vars)] = renderVars(h.value, vars);
  }
  if (conn && secret) {
    // La credencial solo viaja al dominio de la conexión (o a los que el dueño permitió).
    if (!credentialHostAllowed(conn, url.toString())) {
      throw new AppError(`Esta acción apunta a ${url.host}, que no es el dominio de su conexión. Por seguridad la credencial no se envía a otro servidor: usa una dirección de la misma conexión o agrega ese dominio en «Dominios permitidos» de la conexión.`, 422);
    }
    if (conn.authType === "BEARER") headers.Authorization = `Bearer ${secret}`;
    else if (conn.authType === "HEADER") headers[conn.authName?.trim() || "X-API-Key"] = secret;
    else if (conn.authType === "QUERY") url.searchParams.set(conn.authName?.trim() || "api_key", secret);
    else if (conn.authType === "BASIC") headers.Authorization = `Basic ${Buffer.from(`${conn.authName ?? ""}:${secret}`).toString("base64")}`;
    // OAuth2: a la API viaja el token, nunca el client secret. Sin token (vista previa) queda el marcador.
    else if (conn.authType === "OAUTH2") headers.Authorization = `Bearer ${extra.accessToken || MASK}`;
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "accept")) headers.Accept = "application/json, text/*;q=0.8, */*;q=0.5";
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "user-agent")) headers["User-Agent"] = "FlowApp-HttpAction/1.0";

  let body: string | null = null;
  const hasBody = req.method !== "GET" && req.method !== "DELETE" ? req.bodyType !== "NONE" : false;
  if (hasBody) {
    const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
    if (req.bodyType === "JSON") {
      const rendered = renderVars(req.body ?? "{}", vars, { jsonSafe: true });
      try {
        body = JSON.stringify(JSON.parse(rendered.trim() || "{}"));
      } catch {
        throw new AppError("El cuerpo JSON no es válido después de reemplazar las variables. Revisa comillas y comas.", 422);
      }
      if (!hasCt) headers["Content-Type"] = "application/json";
    } else if (req.bodyType === "FORM") {
      const params = new URLSearchParams();
      for (const [k, v] of parseFormBody(req.body ?? "")) {
        params.set(renderVars(k, vars), renderVars(v, vars));
      }
      body = params.toString();
      if (!hasCt) headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      body = renderVars(req.body ?? "", vars);
      if (!hasCt) headers["Content-Type"] = "text/plain; charset=utf-8";
    }
  }

  const maskedUrl = new URL(url.toString());
  if (conn?.authType === "QUERY" && secret) maskedUrl.searchParams.set(conn.authName?.trim() || "api_key", MASK);
  const masked = {
    method: req.method,
    url: maskedUrl.toString(),
    headers: maskHeaders(headers, secret || null, conn?.authName ?? null),
    body: body ? maskValue(body.slice(0, BODY_LOG_LIMIT), secret || null) : null,
  };
  // Lo que hay que tapar en el registro: con OAuth2 es el token (lo único que viaja a la API).
  const sent = conn?.authType === "OAUTH2" ? extra.accessToken || null : secret || null;
  if (sent && sent !== secret && masked.body) masked.body = maskValue(masked.body, sent);
  return { url: url.toString(), headers, body, masked, secret: sent, timeoutMs: conn?.timeoutMs ?? 15000 };
}

/** Variables de respuesta: <var>.status, <var>.ok, <var>.body y el JSON aplanado bajo <var>. */
export function responseToVars(responseVar: string, status: number, text: string, contentType: string): { vars: FlatVars; json: unknown | null } {
  const vars: FlatVars = {};
  vars[`${responseVar}.status`] = String(status);
  vars[`${responseVar}.ok`] = status >= 200 && status < 300 ? "true" : "false";
  vars[`${responseVar}.body`] = text.slice(0, 2000);
  let json: unknown | null = null;
  const looksJson = contentType.includes("json") || /^\s*[[{]/.test(text);
  if (looksJson && text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  if (json !== null && typeof json === "object") {
    // El JSON pisa a status/ok/body solo si la API devuelve campos con ese nombre (raro).
    flattenJson(json, responseVar, vars);
  } else if (json !== null) {
    vars[`${responseVar}.value`] = String(json);
  }
  return { vars, json };
}

export interface RunHttpActionOptions {
  companyId: string;
  actionId?: string | null;
  request: RunnableRequest;
  connection: RunnableConnection | null;
  vars: FlatVars;
  source: HttpRunSource;
  refs?: { customerId?: string | null; conversationId?: string | null; receiptId?: string | null; productId?: string | null };
  /** Si existe un run OK con esta clave, se devuelve su resultado sin volver a llamar. */
  idempotencyKey?: string | null;
  /** Llave de idempotencia automática hacia la API externa (cabecera). Ver `autoIdempotencyValue`. */
  autoIdempotency?: { header: string; seed: string } | null;
  /** Límites de llamadas de la acción (null = sin límite). No aplican a las pruebas. */
  limits?: { perMinute?: number | null; perCustomerDay?: number | null } | null;
}

/**
 * ¿La acción ya llegó a su límite de llamadas? Cuenta las ejecuciones reales (las
 * bloqueadas no cuentan) del último minuto y, por cliente, de las últimas 24 horas.
 * Protege al sistema externo de un bucle del agente. Devuelve el motivo o null.
 */
async function limitReached(opts: RunHttpActionOptions): Promise<string | null> {
  const lim = opts.limits;
  if (!lim || !opts.actionId || opts.source === "TEST") return null;
  const now = Date.now();
  if (lim.perMinute && lim.perMinute > 0) {
    const n = await prisma.httpActionRun.count({ where: { actionId: opts.actionId, status: { not: "BLOCKED" }, createdAt: { gte: new Date(now - 60_000) } } });
    if (n >= lim.perMinute) return `Límite de llamadas alcanzado: ${lim.perMinute} por minuto`;
  }
  const customerId = opts.refs?.customerId;
  if (lim.perCustomerDay && lim.perCustomerDay > 0 && customerId) {
    const n = await prisma.httpActionRun.count({ where: { actionId: opts.actionId, customerId, status: { not: "BLOCKED" }, createdAt: { gte: new Date(now - 24 * 60 * 60_000) } } });
    if (n >= lim.perCustomerDay) return `Límite de llamadas alcanzado: ${lim.perCustomerDay} por cliente al día`;
  }
  return null;
}

/** Métodos que escriben: solo en ellos se manda la llave de idempotencia. */
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Valor de la llave automática: `<semilla>:<huella>`. La semilla es mensaje:acción y la
 * huella sale de la petición ya armada (método + URL + cuerpo): un reintento idéntico
 * repite la llave y dos operaciones distintas de la misma acción (dos reservas) no chocan.
 */
export function autoIdempotencyValue(seed: string, method: string, url: string, body: string | null): string {
  const hash = crypto.createHash("sha256").update(`${method}\n${url}\n${body ?? ""}`).digest("hex").slice(0, 12);
  return `${seed}:${hash}`.slice(0, 200);
}

/** Agrega la cabecera de idempotencia si corresponde y el dueño no puso ya una con ese nombre. */
function applyAutoIdempotency(built: ReturnType<typeof buildHttpRequest>, method: string, auto: RunHttpActionOptions["autoIdempotency"]): void {
  if (!auto || !WRITE_METHODS.has(method.toUpperCase())) return;
  const name = auto.header.trim() || "Idempotency-Key";
  if (Object.keys(built.headers).some((k) => k.toLowerCase() === name.toLowerCase())) return;
  const value = autoIdempotencyValue(auto.seed, method.toUpperCase(), built.url, built.body);
  built.headers[name] = value;
  built.masked.headers[name] = value;
}

/** Datos para pedir el token de una conexión OAuth2 (client credentials). */
export function oauthClientOf(conn: RunnableConnection) {
  return {
    tokenUrl: conn.oauthTokenUrl ?? "",
    clientId: conn.authName?.trim() ?? "",
    clientSecret: conn.authSecret ? decryptCredential(conn.authSecret) : "",
    scope: conn.oauthScope ?? null,
    timeoutMs: conn.timeoutMs,
  };
}

/**
 * Firma la petición si la conexión lo pide: X-FlowApp-Signature = t=<seg>,v1=<HMAC-SHA256
 * de "<t>.<cuerpo>"> (cuerpo vacío en un GET). Mismo formato que los webhooks salientes.
 */
export function applySignature(built: { headers: Record<string, string>; body: string | null; masked: { headers: Record<string, string> } }, conn: RunnableConnection | null, nowSec = Math.floor(Date.now() / 1000)): void {
  if (!conn?.signSecret) return;
  const secret = decryptCredential(conn.signSecret);
  if (!secret) return;
  const sig = signPayload(secret, built.body ?? "", nowSec);
  built.headers["X-FlowApp-Signature"] = sig;
  built.masked.headers["X-FlowApp-Signature"] = `t=${nowSec},v1=${MASK}`;
}

export async function runHttpAction(opts: RunHttpActionOptions): Promise<HttpRunResult> {
  const { request, connection, vars } = opts;
  const responseVar = request.responseVar || "api";

  if (opts.idempotencyKey) {
    const prev = await prisma.httpActionRun.findUnique({ where: { idempotencyKey: opts.idempotencyKey } });
    if (prev && prev.status === "OK") {
      const resp = (prev.response ?? {}) as { vars?: FlatVars; body?: string; status?: number };
      return {
        ok: true,
        status: "OK",
        httpStatus: prev.httpStatus,
        durationMs: prev.durationMs,
        vars: resp.vars ?? {},
        body: resp.body ?? "",
        json: null,
        error: null,
        runId: prev.id,
        reused: true,
      };
    }
  }

  const started = Date.now();
  let built: ReturnType<typeof buildHttpRequest> | null = null;
  let result: HttpRunResult;
  // Bloqueada por límite: no se llama a la API ni cuenta como fallo de la integración.
  let limited = false;
  try {
    const limitMsg = await limitReached(opts).catch(() => null);
    if (limitMsg) {
      limited = true;
      throw new AppError(limitMsg, 422);
    }
    const oauth = connection?.authType === "OAUTH2" ? oauthClientOf(connection) : null;
    const prepare = async (force: boolean) => {
      const accessToken = oauth ? await oauthAccessToken(oauth, { force }) : null;
      const b = buildHttpRequest(request, connection, vars, { accessToken });
      applyAutoIdempotency(b, request.method, opts.autoIdempotency);
      applySignature(b, connection);
      return b;
    };
    const send = (b: ReturnType<typeof buildHttpRequest>) =>
      safeFetch(b.url, { method: request.method, headers: b.headers, body: b.body, timeoutMs: b.timeoutMs, retries: request.retries });
    built = await prepare(false);
    let res = await send(built);
    // OAuth2: un 401 suele ser un token vencido o revocado. Se pide uno nuevo y se reintenta UNA vez.
    if (oauth && res.status === 401) {
      built = await prepare(true);
      res = await send(built);
    }
    const durationMs = Date.now() - started;
    if (res.status >= 300 && res.status < 400) {
      result = { ok: false, status: "ERROR", httpStatus: res.status, durationMs, vars: {}, body: "", json: null, error: `La API redirigió (HTTP ${res.status}); usa la URL final`, runId: null, reused: false };
    } else {
      const { vars: outVars, json } = responseToVars(responseVar, res.status, res.text, res.contentType);
      const ok = res.status >= 200 && res.status < 300;
      result = {
        ok,
        status: ok ? "OK" : "ERROR",
        httpStatus: res.status,
        durationMs,
        vars: outVars,
        body: res.text.slice(0, BODY_LOG_LIMIT),
        json,
        error: ok ? null : `La API respondió HTTP ${res.status}`,
        runId: null,
        reused: false,
      };
    }
  } catch (err) {
    const durationMs = Date.now() - started;
    const blocked = err instanceof AppError && err.statusCode === 422;
    result = {
      ok: false,
      status: err instanceof SafeFetchTimeout ? "TIMEOUT" : blocked ? "BLOCKED" : "ERROR",
      httpStatus: null,
      durationMs,
      vars: {},
      body: "",
      json: null,
      error: errorMessage(err),
      runId: null,
      reused: false,
    };
  }

  // Historial (best-effort). La clave de idempotencia solo se guarda en OK: un
  // fallo no debe impedir reintentar más tarde.
  try {
    const row = await prisma.httpActionRun.create({
      data: {
        companyId: opts.companyId,
        actionId: opts.actionId ?? null,
        source: opts.source,
        customerId: opts.refs?.customerId ?? null,
        conversationId: opts.refs?.conversationId ?? null,
        receiptId: opts.refs?.receiptId ?? null,
        productId: opts.refs?.productId ?? null,
        idempotencyKey: result.ok ? opts.idempotencyKey ?? null : null,
        status: result.status,
        httpStatus: result.httpStatus,
        durationMs: result.durationMs,
        request: (built?.masked ?? { method: request.method, url: request.url, headers: {}, body: null }) as Prisma.InputJsonValue,
        response: result.httpStatus !== null
          ? ({ status: result.httpStatus, body: maskValue(result.body, built?.secret ?? null), vars: result.vars } as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        error: result.error,
        isTest: Boolean(connection?.isTest),
      },
      select: { id: true },
    });
    result.runId = row.id;
    if (opts.actionId) {
      await prisma.httpAction
        .update({
          where: { id: opts.actionId },
          data: {
            lastRunAt: new Date(),
            lastRunOk: result.ok,
            ...(result.ok ? { lastResponseKeys: Object.keys(result.vars).slice(0, 200) } : {}),
          },
        })
        .catch(() => undefined);
    }
  } catch (err) {
    console.warn("[http-actions] no se pudo registrar la ejecución:", err instanceof Error ? err.message : err);
  }
  result.isTest = Boolean(connection?.isTest);
  // Alertas al dueño: solo ejecuciones reales (ni pruebas, ni entorno de prueba, ni bloqueos por límite o por seguridad).
  if (opts.actionId && opts.source !== "TEST" && !connection?.isTest && !limited && result.status !== "BLOCKED") {
    await trackRunForAlerts({ companyId: opts.companyId, actionId: opts.actionId, ok: result.ok, httpStatus: result.httpStatus, error: result.error });
  }
  return result;
}
