/**
 * Firma de FlowApp para lo que sale hacia sistemas externos (webhooks salientes y
 * peticiones de Acciones HTTP con firma activada).
 *
 *   X-FlowApp-Signature: t=<segundos>,v1=<HMAC-SHA256 hex de "<t>.<cuerpo>">
 *
 * El destino recalcula con su copia del secreto y rechaza si no coincide o si `t` es viejo.
 */
import crypto from "crypto";

export function signPayload(secret: string, body: string, timestampSec: number): string {
  const mac = crypto.createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}

/** Secreto nuevo para firmar (se muestra una sola vez). */
export function newSigningSecret(): string {
  return `whsec_${crypto.randomBytes(24).toString("base64url")}`;
}
