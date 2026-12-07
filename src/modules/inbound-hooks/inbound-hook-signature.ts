/**
 * Verificación de la firma de un aviso entrante. Cada sistema firma distinto, así que
 * el formato y el nombre de la cabecera se configuran por URL:
 *
 *   HMAC_HEX        cabecera = HMAC-SHA256(secreto, cuerpo) en hexadecimal (admite «sha256=…»)
 *   HMAC_BASE64     lo mismo en base64 (o base64url)
 *   HMAC_TIMESTAMP  cabecera = «t=<segundos>,v1=<hex de HMAC(secreto, "<t>.<cuerpo>")>»
 *   HMAC_TIMESTAMP_CABECERA  la firma va en una cabecera y el timestamp en OTRA; se configura
 *                   qué se firma (plantilla, por defecto "{timestamp}.{cuerpo}"), el prefijo
 *                   del valor ("sha256=") y si sale en hex o base64
 *   TOKEN           la cabecera trae el secreto tal cual (sistemas que no firman)
 *   NONE            sin verificación (solo la dirección protege; no recomendado)
 */
import crypto from "crypto";
import { z } from "zod";

export const SIGN_MODES = ["HMAC_HEX", "HMAC_BASE64", "HMAC_TIMESTAMP", "HMAC_TIMESTAMP_CABECERA", "TOKEN", "NONE"] as const;
export type SignMode = (typeof SIGN_MODES)[number];

/** Antigüedad máxima de un aviso con marca de tiempo. */
export const TIMESTAMP_TOLERANCE_SEC = 300;

const HEADER_NAME = /^[A-Za-z0-9-]{2,60}$/;

/** Opciones del modo HMAC_TIMESTAMP_CABECERA (todas con valor por defecto). */
export const signOptionsSchema = z.object({
  cabeceraTimestamp: z.string().trim().regex(HEADER_NAME, "Nombre de cabecera no válido").default("X-Timestamp"),
  /** Qué se firma. {cuerpo} es el cuerpo crudo del aviso; {timestamp}, el valor de su cabecera. */
  plantilla: z
    .string()
    .max(200)
    .default("{timestamp}.{cuerpo}")
    .refine((v) => v.split("{cuerpo}").length === 2, "La plantilla debe contener {cuerpo} una sola vez"),
  /** Texto que antecede a la firma en la cabecera (ej. "sha256="). */
  prefijo: z.string().max(40).default(""),
  salida: z.enum(["hex", "base64"]).default("hex"),
  /** Antigüedad máxima del aviso en segundos. 0 = no se comprueba. */
  toleranciaSeg: z.number().int().min(0).max(86_400).default(TIMESTAMP_TOLERANCE_SEC),
});
export type SignOptions = z.infer<typeof signOptionsSchema>;

/** Lee las opciones guardadas; cualquier cosa rara vuelve a los valores por defecto. */
export function asSignOptions(raw: unknown): SignOptions {
  const p = signOptionsSchema.safeParse(raw ?? {});
  return p.success ? p.data : signOptionsSchema.parse({});
}

/** Segundos desde 1970 de un timestamp en segundos, milisegundos o fecha ISO. Null si no se entiende. */
export function timestampToSec(value: string): number | null {
  const v = value.trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
  }
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Quita prefijos habituales: «sha256=», «v1=», «hmac ». */
const stripPrefix = (v: string) => v.trim().replace(/^(sha256|hmac-sha256|v1|hmac)[=:\s]+/i, "").trim();
const unpad = (v: string) => v.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

export function verifyHookSignature(input: { mode: SignMode; secret: string; header: string | null | undefined; rawBody: Buffer | string; nowSec?: number; timestampHeader?: string | null; options?: SignOptions | null }): { ok: boolean; error?: string } {
  const { mode, secret } = input;
  if (mode === "NONE") return { ok: true };
  const header = String(input.header ?? "").trim();
  if (!header) return { ok: false, error: "Falta la cabecera de la firma" };
  if (!secret) return { ok: false, error: "La URL todavía no tiene secreto" };
  const body = typeof input.rawBody === "string" ? Buffer.from(input.rawBody) : input.rawBody;

  if (mode === "TOKEN") {
    return safeEqual(header.replace(/^Bearer\s+/i, ""), secret) ? { ok: true } : { ok: false, error: "El secreto no coincide" };
  }
  if (mode === "HMAC_TIMESTAMP_CABECERA") {
    const o = input.options ?? asSignOptions(null);
    const ts = String(input.timestampHeader ?? "").trim();
    if (!ts) return { ok: false, error: `Falta la cabecera del timestamp (${o.cabeceraTimestamp})` };
    if (o.toleranciaSeg > 0) {
      const sec = timestampToSec(ts);
      if (sec === null) return { ok: false, error: "El timestamp del aviso no se entiende" };
      const now = input.nowSec ?? Math.floor(Date.now() / 1000);
      if (Math.abs(now - sec) > o.toleranciaSeg) return { ok: false, error: "El aviso es demasiado antiguo" };
    }
    // El cuerpo entra CRUDO (los mismos bytes que firmó el otro sistema); el secreto, tal cual.
    const [before, after] = o.plantilla.split("{cuerpo}");
    const fill = (t: string) => t.split("{timestamp}").join(ts);
    const mac = crypto.createHmac("sha256", secret).update(fill(before)).update(body).update(fill(after));
    let given = header;
    if (o.prefijo && given.toLowerCase().startsWith(o.prefijo.toLowerCase())) given = given.slice(o.prefijo.length).trim();
    const same = o.salida === "base64" ? safeEqual(unpad(given), unpad(mac.digest("base64"))) : safeEqual(given.toLowerCase(), mac.digest("hex"));
    return same ? { ok: true } : { ok: false, error: "La firma no coincide" };
  }
  if (mode === "HMAC_TIMESTAMP") {
    // Puede llegar más de un «v1» (el otro sistema está rotando su secreto): vale cualquiera.
    const pairs = header.split(",").map((p) => p.trim().split("=").map((s) => s.trim()) as [string, string]);
    const t = Number(pairs.find(([k]) => k === "t")?.[1]);
    const v1s = pairs.filter(([k, v]) => k === "v1" && v).map(([, v]) => v.toLowerCase());
    if (!Number.isFinite(t) || !v1s.length) return { ok: false, error: "Firma con formato no válido (se espera t=…,v1=…)" };
    const now = input.nowSec ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - t) > TIMESTAMP_TOLERANCE_SEC) return { ok: false, error: "El aviso es demasiado antiguo" };
    const mac = crypto.createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");
    return v1s.some((v1) => safeEqual(v1, mac)) ? { ok: true } : { ok: false, error: "La firma no coincide" };
  }
  const given = stripPrefix(header);
  const mac = crypto.createHmac("sha256", secret).update(body);
  if (mode === "HMAC_BASE64") {
    return safeEqual(unpad(given), unpad(mac.digest("base64"))) ? { ok: true } : { ok: false, error: "La firma no coincide" };
  }
  return safeEqual(given.toLowerCase(), mac.digest("hex")) ? { ok: true } : { ok: false, error: "La firma no coincide" };
}
