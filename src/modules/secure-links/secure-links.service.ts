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

export type SecureLinkKind = "CONNECTION_SECRET" | "CONNECTION_TEST_SECRET" | "WEBHOOK_SECRET" | "INBOUND_KEY";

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
        yaTieneCredencial: Boolean(test ? c.testAuthSecret : c.authSecret),
      },
    };
  }
  if (link.kind === "WEBHOOK_SECRET") {
    const w = link.targetId ? await prisma.outgoingWebhook.findFirst({ where: { id: link.targetId, companyId: link.companyId }, select: { name: true, url: true } }) : null;
    if (!w) throw new AppError("El webhook de este enlace ya no existe", 410);
    return { ...base, webhook: { nombre: w.name, destino: hostOf(w.url) } };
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
  throw new AppError("Este enlace no muestra un secreto", 422);
}
