/**
 * Claves de la API entrante: con una clave, un sistema externo del negocio le habla a
 * FlowApp (enviar un mensaje, programar un recordatorio, mover un pedido…).
 *
 * En la base se guarda solo la huella (SHA-256) y los primeros caracteres para
 * reconocerla. La clave completa se ve UNA vez: al crearla en el panel, o al abrir el
 * enlace seguro que da el Copiloto (ahí recién se genera).
 */
import crypto from "crypto";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { currentActor } from "../../lib/actor-context";

const MAX_KEYS = 10;
const KEY_RE = /^fa_[A-Za-z0-9_-]{30,60}$/;

export const hashInboundKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex");
/** Clave nueva: prefijo reconocible + 32 bytes al azar. */
export const newInboundKey = () => `fa_${crypto.randomBytes(32).toString("base64url")}`;
export const looksLikeInboundKey = (v: string) => KEY_RE.test(v);

const keySelect = { id: true, name: true, prefix: true, createdBy: true, lastUsedAt: true, revokedAt: true, createdAt: true } as const;

function serialize(k: { id: string; name: string; prefix: string | null; createdBy: string; lastUsedAt: Date | null; revokedAt: Date | null; createdAt: Date }) {
  return {
    id: k.id,
    name: k.name,
    // Solo el inicio: sirve para reconocerla, no para usarla.
    prefix: k.prefix ? `${k.prefix}…` : null,
    status: k.revokedAt ? ("REVOKED" as const) : k.prefix ? ("ACTIVE" as const) : ("PENDING" as const),
    createdBy: k.createdBy,
    lastUsedAt: k.lastUsedAt,
    revokedAt: k.revokedAt,
    createdAt: k.createdAt,
  };
}

export async function listInboundKeys(companyId: string) {
  const rows = await prisma.inboundApiKey.findMany({ where: { companyId }, orderBy: { createdAt: "desc" }, take: 50, select: keySelect });
  return rows.map(serialize);
}

async function assertRoom(companyId: string, name: string) {
  const clean = name.trim();
  if (clean.length < 2 || clean.length > 60) throw new AppError("Ponle un nombre a la clave (2 a 60 caracteres), por ejemplo el sistema que la va a usar.", 422);
  const active = await prisma.inboundApiKey.count({ where: { companyId, revokedAt: null } });
  if (active >= MAX_KEYS) throw new AppError(`Ya hay ${MAX_KEYS} claves activas. Revoca una que no uses antes de crear otra.`, 409);
  return clean;
}

/** Panel: crea la clave y la devuelve en claro UNA vez. */
export async function createInboundKey(companyId: string, name: string) {
  const clean = await assertRoom(companyId, name);
  const key = newInboundKey();
  const row = await prisma.inboundApiKey.create({
    data: { companyId, name: clean, prefix: key.slice(0, 9), keyHash: hashInboundKey(key), createdBy: currentActor() },
    select: keySelect,
  });
  return { ...serialize(row), key };
}

/** Copiloto: deja la clave «por generar»; nace cuando el dueño abre su enlace seguro. */
export async function createPendingInboundKey(companyId: string, name: string) {
  const clean = await assertRoom(companyId, name);
  const row = await prisma.inboundApiKey.create({ data: { companyId, name: clean, createdBy: currentActor() }, select: keySelect });
  return serialize(row);
}

/** Enlace seguro: genera la clave de una fila pendiente y la devuelve en claro UNA vez. */
export async function issuePendingInboundKey(companyId: string, id: string): Promise<{ key: string; name: string }> {
  const key = newInboundKey();
  const r = await prisma.inboundApiKey.updateMany({
    where: { id, companyId, keyHash: null, revokedAt: null },
    data: { prefix: key.slice(0, 9), keyHash: hashInboundKey(key) },
  });
  if (r.count !== 1) throw new AppError("Esta clave ya se generó o se revocó. Pide una nueva.", 410);
  const row = await prisma.inboundApiKey.findUnique({ where: { id }, select: { name: true } });
  return { key, name: row?.name ?? "" };
}

export async function revokeInboundKey(companyId: string, id: string) {
  const row = await prisma.inboundApiKey.findFirst({ where: { id, companyId }, select: keySelect });
  if (!row) throw new AppError("Clave no encontrada", 404);
  if (row.revokedAt) return serialize(row);
  const updated = await prisma.inboundApiKey.update({ where: { id }, data: { revokedAt: new Date() }, select: keySelect });
  return serialize(updated);
}

const TOUCH_EVERY_MS = 60_000;
const lastTouch = new Map<string, number>();

/** Clave en claro → negocio. Null si no existe o está revocada. */
export async function resolveInboundKey(key: string): Promise<{ id: string; companyId: string; name: string } | null> {
  if (!looksLikeInboundKey(key)) return null;
  const row = await prisma.inboundApiKey.findUnique({ where: { keyHash: hashInboundKey(key) }, select: { id: true, companyId: true, name: true, revokedAt: true } });
  if (!row || row.revokedAt) return null;
  // «Último uso»: como mucho una escritura por minuto y por clave.
  const now = Date.now();
  if (now - (lastTouch.get(row.id) ?? 0) > TOUCH_EVERY_MS) {
    lastTouch.set(row.id, now);
    void prisma.inboundApiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } }).catch(() => undefined);
  }
  return { id: row.id, companyId: row.companyId, name: row.name };
}
