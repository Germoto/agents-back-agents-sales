/**
 * Enlaces seguros de un solo uso (30 min). El Copiloto crea el enlace y el dueño lo abre
 * en flowapp.pe/conectar/<token> para:
 *   - ESCRIBIR una credencial: la de una conexión HTTP (nueva o rotación) o su credencial
 *     de prueba. La página muestra a qué servidor irá la credencial antes de aceptarla.
 *   - VER una sola vez un secreto: la firma de un webhook saliente.
 *
 * El Copiloto nunca ve ni recibe el secreto. En la base se guarda solo la huella del
 * token; al usarse queda marcado y no sirve de nuevo (aunque el servidor reinicie).
 */
import crypto from "crypto";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { env } from "../../config/env";
import { currentActor, runAsActor } from "../../lib/actor-context";
import { decryptCredential } from "../../lib/credentials-crypto";

export type SecureLinkKind = "CONNECTION_SECRET" | "CONNECTION_TEST_SECRET" | "WEBHOOK_SECRET" | "INBOUND_KEY" | "CONNECTION_SIGN_SECRET" | "INBOUND_HOOK_SECRET" | "INBOUND_HOOK_SECRET_WRITE";

const TTL_MS = 30 * 60_000;
export const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

const hostOf = (u: string | null | undefined): string | null => {
  try {
    return u ? new URL(u).host : null;
  } catch {
    return null;
  }
};

/** Crea el enlace y devuelve su URL (el token solo existe en esa URL). */
export async function createSecureLink(companyId: string, kind: SecureLinkKind, targetId: string | null): Promise<{ url: string; expiresAt: Date }> {
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + TTL_MS);
  await prisma.secureLink.create({ data: { companyId, kind, targetId, tokenHash: hashToken(token), createdBy: currentActor(), expiresAt } });
  const base = (env.FRONTEND_URL || "https://flowapp.pe").replace(/\/+$/, "");
  return { url: `${base}/conectar/${token}`, expiresAt };
}

async function loadLink(token: string) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) throw new AppError("Enlace no válido", 404);
  const link = await prisma.secureLink.findUnique({ where: { tokenHash: hashToken(token) }, include: { company: { select: { name: true } } } });
  if (!link) throw new AppError("Enlace no válido", 404);
  if (link.usedAt) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
  if (link.expiresAt.getTime() < Date.now()) throw new AppError("Este enlace venció. Pide uno nuevo.", 410);
  return link;
}

/** Datos para la página: qué se va a hacer y, si es una credencial, a qué servidor irá. */
export async function describeSecureLink(token: string) {
  const link = await loadLink(token);
  const base = { kind: link.kind as SecureLinkKind, negocio: link.company.name, expiresAt: link.expiresAt };
  if (link.kind === "CONNECTION_SECRET" || link.kind === "CONNECTION_TEST_SECRET") {
    const c = link.targetId ? await prisma.httpConnection.findFirst({ where: { id: link.targetId, companyId: link.companyId } }) : null;
    if (!c) throw new AppError("La conexión de este enlace ya no existe", 410);
    const test = link.kind === "CONNECTION_TEST_SECRET";
    return {
      ...base,
      conexion: {
        nombre: c.name,
        tipo: c.authType,
        nombreCredencial: c.authName,
        // El dueño ve a dónde viajará lo que escriba, antes de escribirlo.
        servidor: hostOf(test ? c.testBaseUrl : c.baseUrl),
        // OAuth2: el client secret viaja al servidor que entrega el token, no a la API.
        servidorToken: c.authType === "OAUTH2" ? hostOf(c.oauthTokenUrl) : null,
        yaTieneCredencial: Boolean(test ? c.testAuthSecret : c.authSecret),
      },
    };
  }
  if (link.kind === "WEBHOOK_SECRET") {
    const w = link.targetId ? await prisma.outgoingWebhook.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, url: true } }) : null;
    if (!w) throw new AppError("El webhook de este enlace ya no existe", 410);
    return { ...base, webhook: { nombre: w.name, destino: hostOf(w.url) } };
  }
  if (link.kind === "CONNECTION_SIGN_SECRET") {
    const c = link.targetId ? await prisma.httpConnection.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, baseUrl: true } }) : null;
    if (!c) throw new AppError("La conexión de este enlace ya no existe", 410);
    return { ...base, firma: { nombre: c.name, destino: hostOf(c.baseUrl) } };
  }
  if (link.kind === "INBOUND_HOOK_SECRET" || link.kind === "INBOUND_HOOK_SECRET_WRITE") {
    // targetId = la conexión dueña de la URL de avisos.
    const h = link.targetId ? await prisma.inboundHook.findFirst({ where: { connectionId: link.targetId, companyId: link.companyId }, select: { secret: true, connection: { select: { name: true } } } }) : null;
    if (!h) throw new AppError("La URL de avisos de este enlace ya no existe", 410);
    if (link.kind === "INBOUND_HOOK_SECRET" && !h.secret) throw new AppError("Esa URL de avisos no tiene un secreto para mostrar", 410);
    return { ...base, avisos: { nombre: h.connection.name, yaTieneSecreto: Boolean(h.secret) } };
  }
  if (link.kind === "INBOUND_KEY") {
    const k = link.targetId ? await prisma.inboundApiKey.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, keyHash: true, revokedAt: true } }) : null;
    if (!k || k.revokedAt || k.keyHash) throw new AppError("Esta clave ya se generó o se revocó. Pide una nueva.", 410);
    return { ...base, clave: { nombre: k.name } };
  }
  return base;
}

/** Marca el enlace como usado. Devuelve false si otro uso se adelantó. */
async function consume(id: string): Promise<boolean> {
  const r = await prisma.secureLink.updateMany({ where: { id, usedAt: null }, data: { usedAt: new Date() } });
  return r.count === 1;
}

/** El dueño escribe la credencial de una conexión. */
export async function submitSecureLinkSecret(token: string, secret: string): Promise<{ ok: true; conexion: string }> {
  const link = await loadLink(token);
  if (link.kind === "INBOUND_HOOK_SECRET_WRITE") {
    // El dueño pega el secreto que le dio el otro sistema para firmar sus avisos.
    if (!link.targetId) throw new AppError("Enlace no válido", 404);
    if (secret.trim().length < 8) throw new AppError("El secreto debe tener al menos 8 caracteres", 422);
    if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
    const { setHookExternalSecret } = await import("../inbound-hooks/inbound-hooks.service");
    const h = await runAsActor(`${link.createdBy} · enlace seguro`, () => setHookExternalSecret(link.companyId, link.targetId!, secret));
    return { ok: true, conexion: h.conexion };
  }
  if (link.kind !== "CONNECTION_SECRET" && link.kind !== "CONNECTION_TEST_SECRET") throw new AppError("Este enlace no es para escribir una credencial", 422);
  const value = secret.trim();
  if (!value) throw new AppError("Escribe la credencial", 422);
  if (value.length > 4000) throw new AppError("La credencial es demasiado larga", 422);
  if (!link.targetId) throw new AppError("Enlace no válido", 404);
  if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
  // Import diferido: evita un ciclo con el módulo de acciones.
  const { updateConnection } = await import("../http-actions/http-actions.service");
  const c = await runAsActor(`${link.createdBy} · enlace seguro`, () =>
    updateConnection(link.companyId, link.targetId!, link.kind === "CONNECTION_TEST_SECRET" ? { testAuthSecret: value } : { authSecret: value }),
  );
  return { ok: true, conexion: c.name };
}

/** El dueño ve UNA vez un secreto (firma de un webhook saliente). */
export async function revealSecureLinkSecret(token: string): Promise<{ secreto: string; nombre: string }> {
  const link = await loadLink(token);
  if (link.kind === "WEBHOOK_SECRET") {
    const w = link.targetId ? await prisma.outgoingWebhook.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, secret: true } }) : null;
    if (!w) throw new AppError("El webhook de este enlace ya no existe", 410);
    if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
    return { secreto: decryptCredential(w.secret), nombre: w.name };
  }
  if (link.kind === "CONNECTION_SIGN_SECRET") {
    const c = link.targetId ? await prisma.httpConnection.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, signSecret: true } }) : null;
    if (!c?.signSecret) throw new AppError("Esa conexión ya no tiene la firma encendida", 410);
    if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
    return { secreto: decryptCredential(c.signSecret), nombre: c.name };
  }
  if (link.kind === "INBOUND_HOOK_SECRET") {
    const h = link.targetId ? await prisma.inboundHook.findFirst({ where: { connectionId: link.targetId, companyId: link.companyId }, select: { secret: true, secretSource: true, connection: { select: { name: true } } } }) : null;
    // Solo se muestra el secreto que generó FlowApp; uno pegado por el dueño nunca vuelve.
    if (!h?.secret || h.secretSource !== "FLOWAPP") throw new AppError("Esa URL de avisos ya no tiene un secreto para mostrar", 410);
    if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
    return { secreto: decryptCredential(h.secret), nombre: `Avisos · ${h.connection.name}` };
  }
  if (link.kind === "INBOUND_KEY") {
    if (!link.targetId) throw new AppError("Enlace no válido", 404);
    if (!(await consume(link.id))) throw new AppError("Este enlace ya se usó. Pide uno nuevo.", 410);
    // La clave nace aquí: antes de abrir el enlace no existía en ningún lado.
    const { issuePendingInboundKey } = await import("../inbound-api/inbound-keys.service");
    const issued = await issuePendingInboundKey(link.companyId, link.targetId);
    return { secreto: issued.key, nombre: issued.name };
  }
  throw new AppError("Este enlace no muestra un secreto", 422);
}
