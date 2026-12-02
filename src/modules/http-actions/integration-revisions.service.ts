/**
 * Historial de cambios de las integraciones (acciones y conexiones HTTP; después,
 * webhooks). Cada cambio guarda una copia completa SIN secretos y quién lo hizo, para
 * poder ver qué cambió y volver a una versión anterior.
 *
 * Guardar el historial nunca rompe la operación que lo dispara (best-effort).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { currentActor } from "../../lib/actor-context";

export type RevisionEntity = "HTTP_ACTION" | "HTTP_CONNECTION" | "OUTGOING_WEBHOOK" | "INBOUND_HOOK";
export type RevisionChange = "CREATE" | "UPDATE" | "DELETE" | "RESTORE";

/** Versiones que se conservan por elemento. */
const KEEP_PER_ENTITY = 30;

/** Campos que no son configuración: no cuentan como cambio ni se restauran. */
const VOLATILE = new Set(["id", "companyId", "createdAt", "updatedAt", "lastRunAt", "lastRunOk", "lastResponseKeys", "toolName", "connection", "actionsCount", "authSecretMasked", "testSecretMasked", "consecutiveFailures", "alertedAt"]);

type Snapshot = Record<string, unknown>;

/** Copia limpia para guardar: sin campos volátiles y serializable. */
export function cleanSnapshot(row: Record<string, unknown>): Snapshot {
  const out: Snapshot = {};
  for (const [k, v] of Object.entries(row)) {
    if (VOLATILE.has(k) || k === "authSecret" || k === "testAuthSecret" || k === "signSecret" || k === "secret" || k === "tokenEnc" || k === "tokenHash") continue;
    out[k] = v instanceof Date ? v.toISOString() : v;
  }
  return JSON.parse(JSON.stringify(out)) as Snapshot;
}

/** Nombres de los campos que difieren entre dos copias. */
export function changedFields(prev: Snapshot | null, next: Snapshot): string[] {
  if (!prev) return [];
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys].filter((k) => JSON.stringify(prev[k] ?? null) !== JSON.stringify(next[k] ?? null)).sort();
}

/** Guarda una versión. `extraChanged` suma cambios que no viven en la copia (p. ej. la credencial). */
export async function recordRevision(input: {
  companyId: string;
  entityType: RevisionEntity;
  entityId: string;
  entityName: string;
  change: RevisionChange;
  snapshot: Record<string, unknown>;
  extraChanged?: string[];
}): Promise<void> {
  try {
    const snapshot = cleanSnapshot(input.snapshot);
    const last = await prisma.integrationRevision.findFirst({
      where: { companyId: input.companyId, entityType: input.entityType, entityId: input.entityId },
      orderBy: { createdAt: "desc" },
      select: { snapshot: true },
    });
    const changed = [...changedFields((last?.snapshot as Snapshot | undefined) ?? null, snapshot), ...(input.extraChanged ?? [])];
    // Una edición que no cambió nada no ensucia el historial.
    if (input.change === "UPDATE" && last && !changed.length) return;
    await prisma.integrationRevision.create({
      data: {
        companyId: input.companyId,
        entityType: input.entityType,
        entityId: input.entityId,
        entityName: input.entityName.slice(0, 120),
        change: input.change,
        actor: currentActor(),
        snapshot: snapshot as Prisma.InputJsonValue,
        changed: changed as Prisma.InputJsonValue,
      },
    });
    const old = await prisma.integrationRevision.findMany({
      where: { companyId: input.companyId, entityType: input.entityType, entityId: input.entityId },
      orderBy: { createdAt: "desc" },
      skip: KEEP_PER_ENTITY,
      select: { id: true },
    });
    if (old.length) await prisma.integrationRevision.deleteMany({ where: { id: { in: old.map((r) => r.id) } } });
  } catch (err) {
    console.error("[integraciones] no se guardó el historial:", err instanceof Error ? err.message : err);
  }
}

/**
 * Si el elemento existía antes de que hubiera historial, guarda primero su estado actual
 * como punto de partida: así la primera edición también se puede deshacer.
 */
export async function ensureBaseline(input: { companyId: string; entityType: RevisionEntity; entityId: string; entityName: string; snapshot: Record<string, unknown> }): Promise<void> {
  try {
    const any = await prisma.integrationRevision.findFirst({
      where: { companyId: input.companyId, entityType: input.entityType, entityId: input.entityId },
      select: { id: true },
    });
    if (any) return;
    await prisma.integrationRevision.create({
      data: {
        companyId: input.companyId,
        entityType: input.entityType,
        entityId: input.entityId,
        entityName: input.entityName.slice(0, 120),
        change: "CREATE",
        actor: "Estado anterior al historial",
        snapshot: cleanSnapshot(input.snapshot) as Prisma.InputJsonValue,
        changed: [],
      },
    });
  } catch (err) {
    console.error("[integraciones] no se guardó el punto de partida:", err instanceof Error ? err.message : err);
  }
}

export async function listRevisions(companyId: string, filter: { entityType?: RevisionEntity; entityId?: string; limit?: number }) {
  const rows = await prisma.integrationRevision.findMany({
    where: { companyId, ...(filter.entityType ? { entityType: filter.entityType } : {}), ...(filter.entityId ? { entityId: filter.entityId } : {}) },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(filter.limit ?? 30, 1), 60),
  });
  return rows.map((r) => ({
    id: r.id,
    entityType: r.entityType as RevisionEntity,
    entityId: r.entityId,
    entityName: r.entityName,
    change: r.change as RevisionChange,
    actor: r.actor,
    changed: (Array.isArray(r.changed) ? r.changed : []) as string[],
    snapshot: r.snapshot as Snapshot,
    createdAt: r.createdAt,
  }));
}

export async function getRevision(companyId: string, id: string) {
  return prisma.integrationRevision.findFirst({ where: { id, companyId } });
}
