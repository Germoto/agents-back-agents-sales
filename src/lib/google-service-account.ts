/**
 * Token de acceso de Google con una cuenta de servicio (solo lectura de Drive).
 *
 * Las descargas anónimas con la API key tienen un tope por IP: tras unas pocas descargas
 * grandes Google responde 403. Con un token de cuenta de servicio la descarga va
 * identificada y ese tope no aplica. La cuenta no necesita que le compartan nada: lee los
 * mismos archivos PÚBLICOS que ya lee la API key.
 *
 * Sin `GOOGLE_SERVICE_ACCOUNT_B64` todo sigue como antes (devuelve null). La clave nunca
 * se registra ni sale del backend.
 */

import jwt from "jsonwebtoken";
import { env } from "../config/env";

const SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const DEFAULT_TOKEN_URI = "https://oauth2.googleapis.com/token";
/** Se renueva con este margen antes de vencer. */
const RENEW_MARGIN_MS = 5 * 60_000;
/** Tras un fallo no se reintenta enseguida (evita una llamada por cada video). */
const FAILURE_PAUSE_MS = 60_000;

interface ServiceAccount {
  client_email: string;
  private_key: string;
  token_uri: string;
}

/** Lee la cuenta desde el JSON en base64. Null si falta o no es una cuenta de servicio. */
export function parseServiceAccount(b64: string | null | undefined): ServiceAccount | null {
  const raw = (b64 ?? "").trim();
  if (!raw) return null;
  try {
    const j = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as Record<string, unknown>;
    if (j.type !== "service_account" || typeof j.client_email !== "string" || typeof j.private_key !== "string") return null;
    const uri = typeof j.token_uri === "string" && j.token_uri.startsWith("https://") ? j.token_uri : DEFAULT_TOKEN_URI;
    return { client_email: j.client_email, private_key: j.private_key, token_uri: uri };
  } catch {
    return null;
  }
}

export const serviceAccountDeps = {
  now: (): number => Date.now(),
  source: (): string => env.GOOGLE_SERVICE_ACCOUNT_B64,
  exchange: async (uri: string, assertion: string): Promise<{ access_token?: string; expires_in?: number }> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const res = await fetch(uri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as { access_token?: string; expires_in?: number };
    } finally {
      clearTimeout(timer);
    }
  },
};

let cached: { token: string; expiresAt: number } | null = null;
let pausedUntil = 0;
let running: Promise<string | null> | null = null;

/** Solo para pruebas. */
export function resetServiceAccountCache(): void {
  cached = null;
  pausedUntil = 0;
  running = null;
}

export function serviceAccountConfigured(): boolean {
  return parseServiceAccount(serviceAccountDeps.source()) !== null;
}

/**
 * Token vigente para leer Drive, o null si no hay cuenta configurada o Google no lo dio.
 * Nunca lanza: quien llama cae a la descarga con la API key, como antes.
 */
export async function driveAccessToken(): Promise<string | null> {
  const now = serviceAccountDeps.now();
  if (cached && cached.expiresAt - RENEW_MARGIN_MS > now) return cached.token;
  if (now < pausedUntil) return null;
  if (running) return running;
  running = (async (): Promise<string | null> => {
    const account = parseServiceAccount(serviceAccountDeps.source());
    if (!account) return null;
    try {
      const iat = Math.floor(now / 1000);
      const assertion = jwt.sign({ iss: account.client_email, scope: SCOPE, aud: account.token_uri, iat, exp: iat + 3600 }, account.private_key, { algorithm: "RS256" });
      const out = await serviceAccountDeps.exchange(account.token_uri, assertion);
      if (!out.access_token) throw new Error("respuesta sin token");
      cached = { token: out.access_token, expiresAt: now + Math.max(60, Number(out.expires_in) || 3600) * 1000 };
      return cached.token;
    } catch (err) {
      pausedUntil = now + FAILURE_PAUSE_MS;
      console.warn("[google-sa] no se pudo obtener el token de la cuenta de servicio:", err instanceof Error ? err.message : "error");
      return null;
    }
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}
