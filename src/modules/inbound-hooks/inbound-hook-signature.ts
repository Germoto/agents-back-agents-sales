/**
 * Verificación de la firma de un aviso entrante. Cada sistema firma distinto, así que
 * el formato y el nombre de la cabecera se configuran por URL:
 *
 *   HMAC_HEX        cabecera = HMAC-SHA256(secreto, cuerpo) en hexadecimal (admite «sha256=…»)
 *   HMAC_BASE64     lo mismo en base64 (o base64url)
 *   HMAC_TIMESTAMP  cabecera = «t=<segundos>,v1=<hex de HMAC(secreto, "<t>.<cuerpo>")>»
 *   TOKEN           la cabecera trae el secreto tal cual (sistemas que no firman)
 *   NONE            sin verificación (solo la dirección protege; no recomendado)
 */
import crypto from "crypto";

export const SIGN_MODES = ["HMAC_HEX", "HMAC_BASE64", "HMAC_TIMESTAMP", "TOKEN", "NONE"] as const;
export type SignMode = (typeof SIGN_MODES)[number];

/** Antigüedad máxima de un aviso con marca de tiempo. */
export const TIMESTAMP_TOLERANCE_SEC = 300;

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Quita prefijos habituales: «sha256=», «v1=», «hmac ». */
const stripPrefix = (v: string) => v.trim().replace(/^(sha256|hmac-sha256|v1|hmac)[=:\s]+/i, "").trim();
const unpad = (v: string) => v.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export function verifyHookSignature(input: { mode: SignMode; secret: string; header: string | null | undefined; rawBody: Buffer | string; nowSec?: number }): { ok: boolean; error?: string } {
  const { mode, secret } = input;
  if (mode === "NONE") return { ok: true };
  const header = String(input.header ?? "").trim();
  if (!header) return { ok: false, error: "Falta la cabecera de la firma" };
  if (!secret) return { ok: false, error: "La URL todavía no tiene secreto" };
  const body = typeof input.rawBody === "string" ? Buffer.from(input.rawBody) : input.rawBody;

  if (mode === "TOKEN") {
    return safeEqual(header.replace(/^Bearer\s+/i, ""), secret) ? { ok: true } : { ok: false, error: "El secreto no coincide" };
  }
  if (mode === "HMAC_TIMESTAMP") {
    const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=").map((s) => s.trim()) as [string, string]));
    const t = Number(parts.t);
    const v1 = String(parts.v1 ?? "").toLowerCase();
    if (!Number.isFinite(t) || !v1) return { ok: false, error: "Firma con formato no válido (se espera t=…,v1=…)" };
    const now = input.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - t) > TIMESTAMP_TOLERANCE_SEC) return { ok: false, error: "El aviso es demasiado antiguo" };
    const mac = crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
    return safeEqual(v1, mac) ? { ok: true } : { ok: false, error: "La firma no coincide" };
  }
  const given = stripPrefix(header);
  const mac = crypto.createHmac("sha256", secret).update(body);
  if (mode === "HMAC_BASE64") {
    return safeEqual(unpad(given), unpad(mac.digest("base64"))) ? { ok: true } : { ok: false, error: "La firma no coincide" };
  }
  return safeEqual(given.toLowerCase(), mac.digest("hex")) ? { ok: true } : { ok: false, error: "La firma no coincide" };
}
