/**
 * Catálogo de integraciones.
 *
 *  - El SUPERADMIN publica paquetes (manifiesto sin credenciales: conexión, acciones,
 *    instrucciones del agente y webhooks). Cada cambio del manifiesto sube la versión.
 *  - Cada NEGOCIO instala un paquete con vista previa, lo actualiza cuando hay una
 *    versión nueva y lo desinstala. Desinstalar borra SOLO lo que la instalación creó.
 *
 * Instalar nunca activa nada por su cuenta: las acciones nuevas nacen sin acceso del
 * agente, los webhooks nuevos apagados y las conexiones sin credencial.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { currentActor, runAsActor } from "../../lib/actor-context";
import { checkManifest, importIntegration, type ImportCreated } from "../http-actions/integration-manifest.service";
import { deleteAction, deleteConnection } from "../http-actions/http-actions.service";
import { deleteWebhook } from "../outgoing-webhooks/outgoing-webhooks.service";
import { BUILTIN_TEMPLATES } from "./builtin";
import { removeLogoFile } from "./integration-logo-upload";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "Mínimo 3 caracteres")
  .max(50)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Solo minúsculas, números y guiones (ej. reservas-canchas)");

export const templateCreateSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(2, "Ingresa un nombre").max(80),
  description: z.string().trim().max(600).optional().nullable(),
  category: z.string().trim().max(40).optional().nullable(),
  notes: z.string().trim().max(600).optional().nullable(),
  /** Pasos para conectarla, en texto simple (una línea por paso). Lo ve el dueño. */
  setupGuide: z.string().trim().max(2000).optional().nullable(),
  /** Objeto o texto JSON con el manifiesto (el que da «Exportar»). */
  manifest: z.unknown(),
  published: z.boolean().optional(),
});
export const templateUpdateSchema = templateCreateSchema.omit({ slug: true }).partial();

function parseManifestInput(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new AppError("El manifiesto no es un JSON válido", 422);
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("El manifiesto debe ser un objeto JSON", 422);
  const check = checkManifest(value);
  if (!check.ok) throw new AppError(`Manifiesto no válido: ${check.errores.slice(0, 4).join(" · ")}`, 422);
  return value as Record<string, unknown>;
}

const summaryOf = (manifest: unknown) => checkManifest(manifest).resumen;

// ---------------------------------------------------------------------------
// Superadmin
// ---------------------------------------------------------------------------
export async function listTemplates() {
  const rows = await prisma.integrationTemplate.findMany({ orderBy: [{ published: "desc" }, { name: "asc" }] });
  const installs = await prisma.installedIntegration.groupBy({ by: ["slug"], _count: { _all: true } });
  const count = new Map(installs.map((i) => [i.slug, i._count._all]));
  return rows.map((t) => ({ ...t, resumen: summaryOf(t.manifest), instalaciones: count.get(t.slug) ?? 0 }));
}

export async function createTemplate(input: z.infer<typeof templateCreateSchema>) {
  const manifest = parseManifestInput(input.manifest);
  if (await prisma.integrationTemplate.findUnique({ where: { slug: input.slug }, select: { id: true } })) throw new AppError(`Ya existe una integración con el identificador «${input.slug}»`, 409);
  return prisma.integrationTemplate.create({
    data: { slug: input.slug, name: input.name, description: input.description || null, category: input.category || null, notes: input.notes || null, setupGuide: input.setupGuide || null, manifest: manifest as Prisma.InputJsonValue, published: input.published ?? false },
  });
}

export async function updateTemplate(id: string, input: z.infer<typeof templateUpdateSchema>) {
  const existing = await prisma.integrationTemplate.findUnique({ where: { id } });
  if (!existing) throw new AppError("Integración no encontrada", 404);
  const data: Prisma.IntegrationTemplateUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description || null;
  if (input.category !== undefined) data.category = input.category || null;
  if (input.notes !== undefined) data.notes = input.notes || null;
  if (input.setupGuide !== undefined) data.setupGuide = input.setupGuide || null;
  if (input.published !== undefined) data.published = input.published;
  if (input.manifest !== undefined) {
    const manifest = parseManifestInput(input.manifest);
    // La versión sube solo si el contenido cambió de verdad.
    if (!sameManifest(manifest, existing.manifest)) {
      data.manifest = manifest as Prisma.InputJsonValue;
      data.version = existing.version + 1;
    }
  }
  return prisma.integrationTemplate.update({ where: { id }, data });
}

/** Guarda (o quita, con null) el logo de una plantilla. Devuelve el logo anterior para borrarlo del disco. */
export async function setTemplateLogo(id: string, logoUrl: string | null) {
  const existing = await prisma.integrationTemplate.findUnique({ where: { id }, select: { logoUrl: true } });
  if (!existing) throw new AppError("Integración no encontrada", 404);
  const row = await prisma.integrationTemplate.update({ where: { id }, data: { logoUrl } });
  return { row, previous: existing.logoUrl };
}

/** Borra el paquete del catálogo. Lo ya instalado en los negocios sigue funcionando. */
export async function deleteTemplate(id: string) {
  const existing = await prisma.integrationTemplate.findUnique({ where: { id }, select: { id: true, logoUrl: true } });
  if (!existing) throw new AppError("Integración no encontrada", 404);
  await prisma.integrationTemplate.delete({ where: { id } });
  removeLogoFile(existing.logoUrl);
  return { success: true };
}

// ---------------------------------------------------------------------------
// Negocio
// ---------------------------------------------------------------------------
const asItems = (v: unknown): ImportCreated => {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const ids = (x: unknown) => (Array.isArray(x) ? x.filter((i): i is string => typeof i === "string") : []);
  return { connectionIds: ids(o.connectionIds), actionIds: ids(o.actionIds), webhookIds: ids(o.webhookIds) };
};

/** Une lo creado en una actualización con lo de instalaciones anteriores (sin repetir). */
export function mergeItems(prev: ImportCreated, next: ImportCreated): ImportCreated {
  const u = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  return { connectionIds: u(prev.connectionIds, next.connectionIds), actionIds: u(prev.actionIds, next.actionIds), webhookIds: u(prev.webhookIds, next.webhookIds) };
}

/** Catálogo que ve un negocio: lo publicado, con su estado de instalación. */
export async function listCatalog(companyId: string) {
  const [templates, installed] = await Promise.all([
    prisma.integrationTemplate.findMany({ where: { published: true }, orderBy: { name: "asc" } }),
    prisma.installedIntegration.findMany({ where: { companyId } }),
  ]);
  const bySlug = new Map(installed.map((i) => [i.slug, i]));
  const rows = templates.map((t) => {
    const inst = bySlug.get(t.slug);
    return {
      slug: t.slug,
      name: t.name,
      description: t.description,
      category: t.category,
      version: t.version,
      notes: t.notes,
      logoUrl: t.logoUrl,
      setupGuide: t.setupGuide,
      resumen: summaryOf(t.manifest),
      installed: Boolean(inst),
      installedVersion: inst?.version ?? null,
      updateAvailable: Boolean(inst && inst.version < t.version),
      installedAt: inst?.createdAt ?? null,
      retired: false,
    };
  });
  // Instaladas cuyo paquete ya no está publicado: se pueden desinstalar, no actualizar.
  const published = new Set(templates.map((t) => t.slug));
  for (const inst of installed) {
    if (published.has(inst.slug)) continue;
    rows.push({ slug: inst.slug, name: inst.name, description: null, category: null, version: inst.version, notes: null, logoUrl: null, setupGuide: null, resumen: { conexiones: 0, acciones: 0, webhooks: 0 }, installed: true, installedVersion: inst.version, updateAvailable: false, installedAt: inst.createdAt, retired: true });
  }
  return rows;
}

async function findPublished(ref: string) {
  const raw = ref.trim();
  if (!raw) throw new AppError("Indica la integración (su identificador o su nombre)", 422);
  const t =
    (await prisma.integrationTemplate.findFirst({ where: { published: true, slug: raw.toLowerCase() } })) ??
    (await prisma.integrationTemplate.findFirst({ where: { published: true, name: { equals: raw, mode: "insensitive" } } }));
  if (!t) throw new AppError(`No hay una integración «${raw}» en el catálogo`, 404);
  return t;
}

/**
 * Instala o actualiza una integración del catálogo. Sin `apply` solo devuelve el plan.
 * Lo que ya existía con el mismo nombre se actualiza, pero NO pasa a ser «de la
 * instalación»: desinstalar no lo borra.
 */
export async function installFromCatalog(companyId: string, ref: string, opts: { apply?: boolean } = {}) {
  const template = await findPublished(ref);
  const existing = await prisma.installedIntegration.findUnique({ where: { companyId_slug: { companyId, slug: template.slug } } });
  const operacion = existing ? (existing.version < template.version ? "actualizar" : "reinstalar") : "instalar";
  const head = { integracion: template.name, slug: template.slug, version: template.version, versionInstalada: existing?.version ?? null, operacion, novedades: template.notes, guia: template.setupGuide };

  const result = await runAsActor(`${currentActor()} · catálogo «${template.name}» v${template.version}`, () => importIntegration(companyId, template.manifest, { apply: opts.apply === true, safeDefaults: true }));
  if (!result.aplicado || !result.creados) return { ...head, aplicado: false, plan: result.plan, avisos: result.avisos, errores: result.errores, nota: result.errores.length ? "Hay errores: no se cambió nada." : "Vista previa: no se cambió nada. Para aplicar, repite con aplicar." };

  const items = mergeItems(asItems(existing?.items), result.creados);
  await prisma.installedIntegration.upsert({
    where: { companyId_slug: { companyId, slug: template.slug } },
    create: { companyId, templateId: template.id, slug: template.slug, name: template.name, version: template.version, items: items as unknown as Prisma.InputJsonValue, installedBy: currentActor() },
    update: { templateId: template.id, name: template.name, version: template.version, items: items as unknown as Prisma.InputJsonValue },
  });
  return {
    ...head,
    aplicado: true,
    plan: result.plan,
    avisos: result.avisos,
    errores: [] as string[],
    nota: "Listo. Siguientes pasos: 1) escribe la credencial de la conexión, 2) prueba la integración, 3) dale acceso al agente a las acciones que quieras y enciende los webhooks.",
  };
}

/**
 * Desinstala: borra los webhooks, las acciones y las conexiones que la instalación creó.
 * Una conexión que todavía usan otras acciones se conserva. Sin `apply` solo dice qué borraría.
 */
export async function uninstallFromCatalog(companyId: string, ref: string, opts: { apply?: boolean } = {}) {
  const raw = ref.trim();
  const inst =
    (await prisma.installedIntegration.findUnique({ where: { companyId_slug: { companyId, slug: raw.toLowerCase() } } })) ??
    (await prisma.installedIntegration.findFirst({ where: { companyId, name: { equals: raw, mode: "insensitive" } } }));
  if (!inst) throw new AppError(`La integración «${raw}» no está instalada en este negocio`, 404);
  const items = asItems(inst.items);
  const [hooks, actions, conns] = await Promise.all([
    prisma.outgoingWebhook.findMany({ where: { companyId, id: { in: items.webhookIds } }, select: { id: true, name: true } }),
    prisma.httpAction.findMany({ where: { companyId, id: { in: items.actionIds } }, select: { id: true, name: true } }),
    prisma.httpConnection.findMany({ where: { companyId, id: { in: items.connectionIds } }, select: { id: true, name: true, actions: { select: { id: true } } } }),
  ]);
  const going = new Set(actions.map((a) => a.id));
  // Otros webhooks (no del paquete) que ejecutan una acción que se va a borrar.
  const foreignHooks = going.size ? await prisma.outgoingWebhook.findMany({ where: { companyId, actionId: { in: [...going] }, id: { notIn: hooks.map((h) => h.id) } }, select: { name: true } }) : [];
  const keptConns = conns.filter((c) => c.actions.some((a) => !going.has(a.id)));
  const plan = {
    webhooks: hooks.map((h) => h.name),
    acciones: actions.map((a) => a.name),
    conexiones: conns.filter((c) => !keptConns.includes(c)).map((c) => c.name),
    seConservan: keptConns.map((c) => `Conexión «${c.name}»: la usan otras acciones.`),
    avisos: foreignHooks.map((h) => `El webhook «${h.name}» ejecuta una acción de este paquete: quedará sin destino. Revísalo o bórralo.`),
  };
  const head = { integracion: inst.name, slug: inst.slug, version: inst.version };
  if (opts.apply !== true) return { ...head, aplicado: false, seBorraria: plan, nota: "Vista previa: no se borró nada. Lo que ya existía antes de instalar no se toca. Para desinstalar, repite con aplicar." };

  const fallas: string[] = [];
  const attempt = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      fallas.push(`${label}: ${err instanceof Error ? err.message : "no se pudo borrar"}`);
    }
  };
  await runAsActor(`${currentActor()} · desinstalar «${inst.name}»`, async () => {
    for (const h of hooks) await attempt(`Webhook «${h.name}»`, () => deleteWebhook(companyId, h.id));
    for (const a of actions) await attempt(`Acción «${a.name}»`, () => deleteAction(companyId, a.id));
    for (const c of conns) if (!keptConns.includes(c)) await attempt(`Conexión «${c.name}»`, () => deleteConnection(companyId, c.id));
  });
  await prisma.installedIntegration.delete({ where: { id: inst.id } });
  return { ...head, aplicado: true, borrado: plan, fallas, nota: fallas.length ? "Desinstalada, pero algo no se pudo borrar: revísalo en el panel." : "Desinstalada. Todo queda en el historial y se puede restaurar." };
}

// ---------------------------------------------------------------------------
// Plantillas incluidas (vienen con FlowApp; el superadmin decide cuáles agrega)
// ---------------------------------------------------------------------------
/** Texto estable de un JSON: mismas claves en cualquier orden dan el mismo texto (la base las reordena al guardar). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}
const sameManifest = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

/** Plantillas que trae FlowApp, con su estado en el catálogo. No escribe nada. */
export async function listBuiltinTemplates() {
  const rows = await prisma.integrationTemplate.findMany({ where: { slug: { in: BUILTIN_TEMPLATES.map((b) => b.slug) } } });
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  return BUILTIN_TEMPLATES.map((b) => {
    const row = bySlug.get(b.slug);
    const check = checkManifest(b.manifest);
    return {
      slug: b.slug,
      name: b.name,
      description: b.description,
      category: b.category,
      setupGuide: b.setupGuide,
      resumen: check.resumen,
      valida: check.ok,
      enCatalogo: Boolean(row),
      publicada: row?.published ?? false,
      // Hay diferencias entre lo incluido y lo que está en el catálogo (se puede actualizar).
      hayCambios: Boolean(row && (!sameManifest(row.manifest, b.manifest) || (row.setupGuide ?? "") !== b.setupGuide || (row.description ?? "") !== b.description)),
    };
  });
}

/**
 * Agrega una plantilla incluida al catálogo (nace SIN publicar) o, si ya está, la pone
 * al día: manifiesto, descripción, categoría y guía. No toca el logo ni si está publicada.
 */
export async function addBuiltinTemplate(slug: string) {
  const b = BUILTIN_TEMPLATES.find((x) => x.slug === slug);
  if (!b) throw new AppError("Esa plantilla incluida no existe", 404);
  const manifest = parseManifestInput(b.manifest);
  const existing = await prisma.integrationTemplate.findUnique({ where: { slug: b.slug } });
  if (!existing) {
    const row = await prisma.integrationTemplate.create({
      data: { slug: b.slug, name: b.name, description: b.description, category: b.category, setupGuide: b.setupGuide, manifest: manifest as Prisma.InputJsonValue, published: false },
    });
    return { operacion: "agregada" as const, template: row };
  }
  const changed = !sameManifest(existing.manifest, manifest);
  const row = await prisma.integrationTemplate.update({
    where: { id: existing.id },
    data: {
      name: b.name,
      description: b.description,
      category: b.category,
      setupGuide: b.setupGuide,
      ...(changed ? { manifest: manifest as Prisma.InputJsonValue, version: existing.version + 1, notes: "Actualizada a la última versión incluida en FlowApp." } : {}),
    },
  });
  return { operacion: "actualizada" as const, template: row };
}
