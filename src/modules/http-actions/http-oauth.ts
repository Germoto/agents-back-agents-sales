/**
 * OAuth2 «client credentials» para conexiones HTTP: FlowApp pide el token al servidor
 * de autorización con el client id y el client secret de la conexión, lo guarda en
 * memoria hasta poco antes de que venza y lo renueva solo.
 *
 * El client secret viaja SOLO a la URL del token que configuró el dueño. A la API
 * viaja el token, nunca el secreto.
 */
import crypto from "crypto";
import { AppError } from "../../lib/app-error";
import { safeFetch } from "../../lib/safe-fetch";

export interface OAuthClient {
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope?: string | null;
  timeoutMs?: number;
}

interface Cached {
  token: string;
  expiresAt: number;
}

const cache = new Map<string, Cached>();
/** Margen antes del vencimiento para no usar un token a punto de morir. */
const SKEW_MS = 60_000;
const DEFAULT_TTL_S = 300;
const MAX_TTL_S = 24 * 3600;

/** Llave del caché: cambia si cambia cualquier dato del cliente (nunca guarda el secreto en claro). */
export function oauthCacheKey(c: OAuthClient): string {
  return crypto.createHash("sha256").update([c.tokenUrl, c.clientId, c.clientSecret, c.scope ?? ""].join("\n")).digest("hex");
}

/** Lee la respuesta del servidor de autorización. Exportada para pruebas. */
export function parseTokenResponse(status: number, text: string): { token: string; ttlS: number } {
  let json: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (status < 200 || status >= 300 || !json) {
    const why = json && typeof json.error === "string" ? `: ${json.error}${typeof json.error_description === "string" ? ` (${json.error_description.slice(0, 120)})` : ""}` : "";
    throw new AppError(`El servidor de autorización no dio un token (HTTP ${status})${why}. Revisa el client id, el client secret y la URL del token de la conexión.`, 422);
  }
  const token = typeof json.access_token === "string" ? json.access_token.trim() : "";
  if (!token) throw new AppError("El servidor de autorización respondió sin access_token.", 422);
  const raw = Number(json.expires_in);
  const ttlS = Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_TTL_S) : DEFAULT_TTL_S;
  return { token, ttlS };
}

async function requestToken(c: OAuthClient, mode: "basic" | "body") {
  const params = new URLSearchParams({ grant_type: "client_credentials" });
  if (c.scope?.trim()) params.set("scope", c.scope.trim());
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "FlowApp-HttpAction/1.0" };
  if (mode === "basic") headers.Authorization = `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`;
  else {
    params.set("client_id", c.clientId);
    params.set("client_secret", c.clientSecret);
  }
  return safeFetch(c.tokenUrl, { method: "POST", headers, body: params.toString(), timeoutMs: Math.min(c.timeoutMs ?? 15000, 15000), retries: 0 });
}

/**
 * Token vigente para este cliente. `force` descarta el guardado (la API respondió 401).
 * Las dos formas estándar de identificarse: primero en la cabecera (Basic) y, si el
 * servidor la rechaza, en el cuerpo.
 */
export async function oauthAccessToken(c: OAuthClient, opts: { force?: boolean } = {}): Promise<string> {
  if (!/^https:\/\/\S+$/i.test(c.tokenUrl)) throw new AppError("La conexión usa OAuth2 pero no tiene una URL del token válida (https://…).", 422);
  if (!c.clientId || !c.clientSecret) throw new AppError("La conexión usa OAuth2 pero le falta el client id o el client secret.", 422);
  const key = oauthCacheKey(c);
  const hit = cache.get(key);
  if (!opts.force && hit && hit.expiresAt - SKEW_MS > Date.now()) return hit.token;
  cache.delete(key);
  let res = await requestToken(c, "basic");
  if (res.status === 400 || res.status === 401) res = await requestToken(c, "body");
  const { token, ttlS } = parseTokenResponse(res.status, res.text);
  cache.set(key, { token, expiresAt: Date.now() + ttlS * 1000 });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return token;
}
