/**
 * Biblioteca de productos listos (rubro infoproductos).
 *
 * El superadmin publica una COPIA de un producto de un negocio: la configuración queda
 * en `LibraryProduct.manifest` y la multimedia en uploads/platform/product-library/<id>/.
 * El negocio la agrega a su catálogo: se crea un producto suyo, APAGADO, con su propia
 * multimedia. Reutiliza las piezas del export/import por ZIP (product-transfer.service).
 *
 * Multimedia sin duplicar: en vez de copiar se crea un enlace duro al mismo archivo
 * (instantáneo, sin espacio extra). Es seguro porque ningún archivo subido se reescribe
 * en su lugar (cada subida crea un nombre nuevo) y borrar uno solo quita ESE nombre.
 * Si el enlace no se puede crear (otro volumen), se copia.
 */
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { env } from "../../config/env";
import { slugify } from "../../lib/slug";
import { mapAdminProduct, productRelations } from "../../lib/product";
import { productBodySchema } from "../products/products.schemas";
import { createProduct } from "../products/products.service";
import { buildImportCandidate, safeExtension, uniqueSlug, uploadsRoot, urlToStoragePath, walkStrings, type ImportUrlMap } from "../products/product-transfer.service";
import { copyResourcesToCompany } from "./product-library-resources";
import { accessView, commerceContext, ensureUnlocked, salesByLibraryProduct } from "./product-library-commerce";
import { HEAVY_PRODUCT_BYTES, LIBRARY_VERTICAL, NEXT_STEPS, NEXT_STEPS_PARTIAL, PARTIAL_NOTICE, PERSONAL_DATA_NOTICE, asDeliveryTemplate, findLooseDownloadLinks, heldFileNames, mergeDelivery, splitDelivery, VISIBILITY_MODES, asLeaks, asManifest, asSummary, createInstallGate, findSourceLeaks, isVisibleTo, stripSourceIdentity, summarizeProduct, type LibraryManifest, type LibraryMediaEntry, type SourceLeak } from "./product-library.core";

const LIB_SUBDIR = ["platform", "product-library"] as const;
const baseUrl = () => env.PUBLIC_BASE_URL.replace(/\/$/, "");
const libDir = (id: string) => path.join(uploadsRoot(), ...LIB_SUBDIR, id);
const libUrl = (id: string, file: string) => `${baseUrl()}/uploads/${LIB_SUBDIR.join("/")}/${id}/${file}`;

const gate = createInstallGate();

/** Enlace duro al mismo archivo; si no se puede, copia. */
export async function linkOrCopy(src: string, dest: string): Promise<"link" | "copy"> {
  try {
    await fsp.link(src, dest);
    return "link";
  } catch {
    await fsp.copyFile(src, dest);
    return "copy";
  }
}

// ---------------------------------------------------------------------------
// Copia de un producto (la usan publicar y actualizar)
// ---------------------------------------------------------------------------

interface Snapshot {
  manifest: LibraryManifest;
  summary: ReturnType<typeof summarizeProduct> & { datosDelOrigen: SourceLeak[]; enlacesFuera: string[] };
  mediaBytes: number;
  name: string;
  shortDescription: string;
  category: string | null;
  price: string;
}

async function takeSnapshot(libraryId: string, companyId: string, productId: string): Promise<Snapshot> {
  const row = await prisma.product.findFirst({ where: { id: productId, companyId }, include: productRelations });
  if (!row) throw new AppError("El producto original ya no existe en ese negocio", 404);
  const product = stripSourceIdentity(mapAdminProduct(row) as unknown as Record<string, unknown>);

  // El enganche apunta a otro producto del negocio de origen: no viaja.
  const dd = product.digitalDelivery as Record<string, unknown> | null | undefined;
  if (dd) dd.crossSellProductId = null;

  const dir = libDir(libraryId);
  await fsp.mkdir(dir, { recursive: true });

  const sourceUrls = new Set<string>();
  walkStrings(product, (s) => {
    if (urlToStoragePath(s, companyId)) sourceUrls.add(s);
  });

  const media: Record<string, LibraryMediaEntry> = {};
  const newUrlBySource = new Map<string, string>();
  let missing = 0;
  let mediaBytes = 0;
  // De uno en uno: nunca varias copias en paralelo.
  for (const url of sourceUrls) {
    const storagePath = urlToStoragePath(url, companyId)!;
    const abs = path.resolve(uploadsRoot(), storagePath);
    const file = `${crypto.randomUUID()}${safeExtension(storagePath)}`;
    try {
      const stat = await fsp.stat(abs);
      await linkOrCopy(abs, path.join(dir, file));
      const newUrl = libUrl(libraryId, file);
      media[newUrl] = { file, size: stat.size };
      newUrlBySource.set(url, newUrl);
      mediaBytes += stat.size;
    } catch {
      missing++;
    }
  }

  const rewritten = walkStrings(product, (s) => {
    const mapped = newUrlBySource.get(s);
    if (mapped) return mapped;
    // Multimedia propia del origen que no se pudo traer: el campo queda vacío.
    if (sourceUrls.has(s)) return "";
    return undefined;
  }) as Record<string, unknown>;

  // Archivos: solo los que viajaron. Los privados (enlace firmado) no viajan en esta fase.
  const allFiles = Array.isArray(rewritten.files) ? (rewritten.files as Array<Record<string, unknown>>) : [];
  const privados = allFiles.filter((f) => f.privateDownload === true).length;
  rewritten.files = allFiles
    .filter((f) => typeof f.url === "string" && Boolean(media[f.url]))
    .map(({ id: _id, storagePath: _sp, privateDownload: _pd, ...f }) => f);

  // Datos que delatarían al negocio de origen dentro de los textos (solo los ve la consola).
  const source = await prisma.company.findUnique({
    where: { id: companyId },
    select: { name: true, adminPhone: true, users: { select: { phone: true } }, paymentConfig: { select: { methods: { select: { number: true, holder: true } } } } },
  });
  const methods = source?.paymentConfig?.methods ?? [];
  const datosDelOrigen = findSourceLeaks(rewritten, {
    names: [source?.name ?? "", ...methods.map((m) => m.holder)],
    numbers: [source?.adminPhone ?? "", ...(source?.users ?? []).map((u) => u.phone ?? ""), ...methods.map((m) => m.number)],
  });

  return {
    manifest: { product: rewritten, media },
    summary: { ...summarizeProduct(rewritten, { privadosOmitidos: privados, multimediaFaltante: missing }), datosDelOrigen, enlacesFuera: findLooseDownloadLinks(rewritten) },
    mediaBytes,
    name: row.name,
    shortDescription: row.shortDescription,
    category: row.category ?? null,
    price: row.price,
  };
}

async function removeMediaFiles(libraryId: string, files: string[]): Promise<void> {
  for (const f of files) await fsp.unlink(path.join(libDir(libraryId), f)).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Consola del superadmin
// ---------------------------------------------------------------------------

const adminSelect = {
  id: true,
  slug: true,
  name: true,
  description: true,
  category: true,
  coverUrl: true,
  suggestedPrice: true,
  currency: true,
  published: true,
  sortOrder: true,
  version: true,
  notes: true,
  summary: true,
  mediaBytes: true,
  sourceCompanyId: true,
  sourceProductId: true,
  sourceSyncedAt: true,
  updatedAt: true,
  visibility: true,
  companies: { select: { companyId: true } },
  access: true,
  pricePen: true,
  offerPricePen: true,
  offerEndsAt: true,
  includedPlanIds: true,
  showInLanding: true,
  trialPricePen: true,
  heldFiles: true,
  manifest: true,
} satisfies Prisma.LibraryProductSelect;

export async function listLibraryAdmin() {
  const rows = await prisma.libraryProduct.findMany({ select: adminSelect, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
  const sales = await salesByLibraryProduct(rows.map((r) => r.id));
  const [installs, companies, sources] = await Promise.all([
    prisma.installedLibraryProduct.findMany({ where: { libraryProductId: { in: rows.map((r) => r.id) } }, select: { libraryProductId: true, companyId: true, deliveryPending: true } }),
    prisma.company.findMany({ where: { id: { in: rows.flatMap((r) => (r.sourceCompanyId ? [r.sourceCompanyId] : [])) } }, select: { id: true, name: true } }),
    prisma.product.findMany({ where: { id: { in: rows.flatMap((r) => (r.sourceProductId ? [r.sourceProductId] : [])) } }, select: { id: true, updatedAt: true } }),
  ]);
  const companiesByLib = new Map<string, Set<string>>();
  for (const i of installs) {
    if (!i.libraryProductId) continue;
    if (!companiesByLib.has(i.libraryProductId)) companiesByLib.set(i.libraryProductId, new Set());
    companiesByLib.get(i.libraryProductId)!.add(i.companyId);
  }
  const companyName = new Map(companies.map((c) => [c.id, c.name]));
  const sourceUpdated = new Map(sources.map((p) => [p.id, p.updatedAt]));
  return rows.map(({ companies: visibilityRows, manifest, heldFiles, ...r }) => {
    const updated = r.sourceProductId ? sourceUpdated.get(r.sourceProductId) : undefined;
    const product = asManifest(manifest).product;
    const held = new Set(heldFileNames(product, heldFiles));
    const summaryRaw = (r.summary && typeof r.summary === "object" ? r.summary : {}) as Record<string, unknown>;
    return {
      ...r,
      trialPricePen: r.trialPricePen === null ? null : Number(r.trialPricePen),
      // Archivos de la copia y cuáles NO se entregan a una cuenta en prueba.
      archivos: (Array.isArray(product.files) ? (product.files as Array<Record<string, unknown>>) : []).map((f) => ({ nombre: String(f.originalName ?? ""), tipo: String(f.type ?? ""), size: Number(f.size) || 0, retenido: held.has(String(f.originalName ?? "")) })),
      retencionManual: Array.isArray(heldFiles),
      enlacesFuera: Array.isArray(summaryRaw.enlacesFuera) ? (summaryRaw.enlacesFuera as unknown[]).filter((c): c is string => typeof c === "string") : [],
      sinEntrega: installs.filter((i) => i.libraryProductId === r.id && i.deliveryPending).length,
      summary: asSummary(r.summary),
      datosDelOrigen: asLeaks(r.summary),
      pricePen: r.pricePen === null ? null : Number(r.pricePen),
      offerPricePen: r.offerPricePen === null ? null : Number(r.offerPricePen),
      desbloqueos: sales.get(r.id)?.desbloqueos ?? 0,
      ingresosPen: sales.get(r.id)?.ingresosPen ?? 0,
      visibilityCompanyIds: visibilityRows.map((c) => c.companyId),
      negocios: companiesByLib.get(r.id)?.size ?? 0,
      origen: r.sourceCompanyId ? companyName.get(r.sourceCompanyId) ?? null : null,
      // El original sigue ahí y cambió después de la última copia.
      origenDisponible: Boolean(updated),
      hayCambios: Boolean(updated && updated.getTime() > r.sourceSyncedAt.getTime() + 1000),
      pesado: r.mediaBytes > HEAVY_PRODUCT_BYTES,
    };
  });
}

/** Negocios de infoproductos de los que se puede copiar un producto. */
export async function listSourceCompanies() {
  const rows = await prisma.company.findMany({
    where: { vertical: LIBRARY_VERTICAL },
    select: { id: true, name: true, _count: { select: { products: true } } },
    orderBy: { name: "asc" },
  });
  return rows.map((c) => ({ id: c.id, name: c.name, productos: c._count.products }));
}

export async function listSourceProducts(companyId: string) {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } });
  if (!company) throw new AppError("Negocio no encontrado", 404);
  if (company.vertical !== LIBRARY_VERTICAL) throw new AppError("Solo se pueden copiar productos de negocios de infoproductos", 422);
  const [products, inLibrary] = await Promise.all([
    prisma.product.findMany({
      where: { companyId },
      select: { id: true, name: true, price: true, active: true, files: { select: { size: true, privateDownload: true } } },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    prisma.libraryProduct.findMany({ where: { sourceCompanyId: companyId }, select: { sourceProductId: true } }),
  ]);
  const taken = new Set(inLibrary.map((l) => l.sourceProductId));
  return products.map((p) => {
    const bytes = p.files.reduce((acc, f) => acc + (f.privateDownload ? 0 : f.size), 0);
    return {
      id: p.id,
      name: p.name,
      price: p.price,
      active: p.active,
      archivos: p.files.length,
      privados: p.files.filter((f) => f.privateDownload).length,
      bytes,
      pesado: bytes > HEAVY_PRODUCT_BYTES,
      yaEnBiblioteca: taken.has(p.id),
    };
  });
}

export const addFromCompanySchema = z.object({
  companyId: z.string().uuid(),
  productIds: z.array(z.string().uuid()).min(1, "Elige al menos un producto").max(30),
});

/** Copia uno o varios productos de un negocio a la biblioteca. Nacen SIN publicar. */
export async function addFromCompany(input: z.infer<typeof addFromCompanySchema>) {
  const company = await prisma.company.findUnique({ where: { id: input.companyId }, select: { vertical: true, currency: true } });
  if (!company) throw new AppError("Negocio no encontrado", 404);
  if (company.vertical !== LIBRARY_VERTICAL) throw new AppError("Solo se pueden copiar productos de negocios de infoproductos", 422);

  const taken = new Set((await prisma.libraryProduct.findMany({ select: { slug: true } })).map((l) => l.slug));
  const last = await prisma.libraryProduct.aggregate({ _max: { sortOrder: true } });
  let sortOrder = (last._max.sortOrder ?? -1) + 1;

  const results: Array<{ productId: string; name: string; status: "ok" | "error"; id?: string; error?: string; avisos?: string[] }> = [];
  for (const productId of input.productIds) {
    const id = crypto.randomUUID();
    try {
      const snap = await takeSnapshot(id, input.companyId, productId);
      const slug = uniqueSlug(slugify(snap.name, 60) || "producto", taken);
      await prisma.libraryProduct.create({
        data: {
          id,
          slug,
          name: snap.name,
          description: snap.shortDescription.slice(0, 300) || null,
          category: snap.category,
          suggestedPrice: snap.price,
          currency: company.currency,
          sortOrder: sortOrder++,
          manifest: snap.manifest as unknown as Prisma.InputJsonValue,
          summary: snap.summary as unknown as Prisma.InputJsonValue,
          mediaBytes: snap.mediaBytes,
          sourceCompanyId: input.companyId,
          sourceProductId: productId,
        },
      });
      const avisos: string[] = [];
      if (snap.summary.privadosOmitidos) avisos.push(`${snap.summary.privadosOmitidos} archivo(s) privado(s) no viajan a la biblioteca.`);
      if (snap.summary.multimediaFaltante) avisos.push(`${snap.summary.multimediaFaltante} archivo(s) del original ya no estaban en disco.`);
      if (snap.mediaBytes > HEAVY_PRODUCT_BYTES) avisos.push("Pesa más de 300 MB.");
      for (const l of snap.summary.datosDelOrigen) avisos.push(`Aparece «${l.dato}» en: ${l.campos.join(", ")}.`);
      results.push({ productId, name: snap.name, status: "ok", id, avisos });
    } catch (err) {
      // Nada a medias: se borra la carpeta de la copia que no llegó a guardarse.
      await fsp.rm(libDir(id), { recursive: true, force: true }).catch(() => undefined);
      results.push({ productId, name: "", status: "error", error: err instanceof Error ? err.message.slice(0, 300) : "Error desconocido" });
    }
  }
  return { agregados: results.filter((r) => r.status === "ok").length, productos: results };
}

export const libraryUpdateSchema = z.object({
  name: z.string().trim().min(2, "Ingresa un nombre").max(120).optional(),
  description: z.string().trim().max(300).nullable().optional(),
  category: z.string().trim().max(60).nullable().optional(),
  suggestedPrice: z.string().trim().max(20).regex(/^\d+([.,]\d{1,2})?$/, "Solo el monto, por ejemplo 15 o 15.50").nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  published: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

export async function updateLibraryProduct(id: string, input: z.infer<typeof libraryUpdateSchema>) {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { id: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  const data: Prisma.LibraryProductUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.description !== undefined) data.description = input.description || null;
  if (input.category !== undefined) data.category = input.category || null;
  if (input.suggestedPrice !== undefined) data.suggestedPrice = input.suggestedPrice ? input.suggestedPrice.replace(",", ".") : null;
  if (input.notes !== undefined) data.notes = input.notes || null;
  if (input.published !== undefined) data.published = input.published;
  if (input.sortOrder !== undefined) data.sortOrder = input.sortOrder;
  await prisma.libraryProduct.update({ where: { id }, data });
  return { success: true };
}

export const visibilitySchema = z.object({
  mode: z.enum(VISIBILITY_MODES),
  companyIds: z.array(z.string().uuid()).max(500).default([]),
});

/** Quién ve el producto: todos, solo una lista o todos menos una lista. */
export async function setLibraryVisibility(id: string, input: z.infer<typeof visibilitySchema>) {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { id: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  const ids = input.mode === "ALL" ? [] : [...new Set(input.companyIds)];
  if (input.mode === "ONLY" && !ids.length) throw new AppError("Elige al menos un negocio, o deja «Todos»", 422);
  const valid = ids.length ? (await prisma.company.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((c) => c.id) : [];
  await prisma.$transaction([
    prisma.libraryProductCompany.deleteMany({ where: { libraryProductId: id } }),
    prisma.libraryProductCompany.createMany({ data: valid.map((companyId) => ({ libraryProductId: id, companyId })) }),
    prisma.libraryProduct.update({ where: { id }, data: { visibility: input.mode } }),
  ]);
  return { mode: input.mode, companyIds: valid };
}

/** Negocios de infoproductos, para elegir en la visibilidad y en los regalos. */
export async function listLibraryCompanies() {
  return prisma.company.findMany({ where: { vertical: LIBRARY_VERTICAL }, select: { id: true, name: true }, orderBy: { name: "asc" } });
}

/** Vuelve a tomar la copia desde el producto original y sube la versión. */
export async function refreshLibraryProduct(id: string) {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { id: true, manifest: true, version: true, sourceCompanyId: true, sourceProductId: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  if (!current.sourceCompanyId || !current.sourceProductId) throw new AppError("Este producto no tiene un original del que actualizarse", 409);
  const oldFiles = Object.values(asManifest(current.manifest).media).map((m) => m.file);
  const snap = await takeSnapshot(id, current.sourceCompanyId, current.sourceProductId);
  await prisma.libraryProduct.update({
    where: { id },
    data: {
      manifest: snap.manifest as unknown as Prisma.InputJsonValue,
      summary: snap.summary as unknown as Prisma.InputJsonValue,
      mediaBytes: snap.mediaBytes,
      version: current.version + 1,
      sourceSyncedAt: new Date(),
    },
  });
  // La copia anterior ya no se usa: sus archivos salen del disco.
  await removeMediaFiles(id, oldFiles);
  return { version: current.version + 1, summary: snap.summary, mediaBytes: snap.mediaBytes };
}

export async function setLibraryCover(id: string, coverUrl: string | null): Promise<string | null> {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { coverUrl: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  await prisma.libraryProduct.update({ where: { id }, data: { coverUrl } });
  return current.coverUrl;
}

/** Quita el producto de la biblioteca con su copia. Lo que los negocios ya agregaron no se toca. */
export async function deleteLibraryProduct(id: string): Promise<{ coverUrl: string | null }> {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { coverUrl: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  await prisma.libraryProduct.delete({ where: { id } });
  await fsp.rm(libDir(id), { recursive: true, force: true }).catch(() => undefined);
  return { coverUrl: current.coverUrl };
}

// ---------------------------------------------------------------------------
// Negocio (solo rubro infoproductos)
// ---------------------------------------------------------------------------

async function assertLibraryAccess(companyId: string) {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true, currency: true } });
  if (!company) throw new AppError("Empresa no encontrada", 404);
  if (company.vertical !== LIBRARY_VERTICAL) throw new AppError("La biblioteca de productos es solo para negocios de infoproductos", 403);
  return company;
}

/** ¿Este negocio puede usar la biblioteca? (sin lanzar: para ocultar el botón y las tools). */
export async function hasLibraryAccess(companyId: string): Promise<boolean> {
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } });
  return company?.vertical === LIBRARY_VERTICAL;
}

/** Vitrina para el negocio: solo lo publicado y solo datos livianos (nunca el manifiesto). */
export async function listLibraryForCompany(companyId: string) {
  const company = await assertLibraryAccess(companyId);
  const all = await prisma.libraryProduct.findMany({
    where: { published: true },
    select: { id: true, slug: true, name: true, description: true, category: true, coverUrl: true, suggestedPrice: true, currency: true, version: true, summary: true, visibility: true, sourceCompanyId: true, access: true, pricePen: true, offerPricePen: true, offerEndsAt: true, includedPlanIds: true, trialPricePen: true, companies: { select: { companyId: true } }, _count: { select: { resources: true } } },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const rows = all
    .filter((r) => isVisibleTo({ visibility: r.visibility, sourceCompanyId: r.sourceCompanyId, companyIds: r.companies.map((c) => c.companyId) }, companyId))
    // Nada del origen ni de la visibilidad sale hacia el negocio.
    .map(({ visibility: _v, sourceCompanyId: _s, companies: _c, ...r }) => r);
  const installs = await prisma.installedLibraryProduct.findMany({ where: { companyId, libraryProductId: { in: rows.map((r) => r.id) }, productId: { not: null } }, select: { libraryProductId: true, productId: true } });
  const alive = new Set((await prisma.product.findMany({ where: { companyId, id: { in: installs.map((i) => i.productId!) } }, select: { id: true } })).map((p) => p.id));
  const productByLib = new Map<string, string>();
  for (const i of installs) if (i.libraryProductId && i.productId && alive.has(i.productId)) productByLib.set(i.libraryProductId, i.productId);
  const commerce = await commerceContext(companyId);
  return rows.map(({ _count, summary, access, pricePen, offerPricePen, offerEndsAt, includedPlanIds, trialPricePen, ...r }) => ({
    ...r,
    summary: asSummary(summary),
    // Gratis, comprado, incluido en su plan o de pago (con el precio vigente en soles).
    acceso: accessView({ id: r.id, name: r.name, access, pricePen, offerPricePen, offerEndsAt, includedPlanIds, trialPricePen }, commerce),
    saldoPen: commerce.balancePen,
    recursosExtra: _count.resources,
    // Ya lo agregó y el producto sigue en su catálogo.
    productoId: productByLib.get(r.id) ?? null,
    otraMoneda: r.currency !== company.currency,
  }));
}

/**
 * Agrega un producto de la biblioteca al catálogo del negocio. Nace APAGADO.
 * Una importación a la vez por negocio; si algo falla no queda nada a medias.
 */
export async function installLibraryProduct(companyId: string, libraryId: string, installedBy: string, pay: { cupon?: string | null; expectedPrice?: number | null; completo?: boolean } = {}) {
  const company = await assertLibraryAccess(companyId);
  return gate.run(
    companyId,
    () => new AppError("Ya hay una importación en curso. Espera a que termine.", 409),
    async () => {
      const lib = await prisma.libraryProduct.findFirst({ where: { id: libraryId, published: true }, include: { companies: { select: { companyId: true } } } });
      // Oculto para este negocio = no existe (mismo mensaje, sin dar pistas).
      if (!lib || !isVisibleTo({ visibility: lib.visibility, sourceCompanyId: lib.sourceCompanyId, companyIds: lib.companies.map((c) => c.companyId) }, companyId)) {
        throw new AppError("Ese producto ya no está disponible en la biblioteca", 404);
      }
      // De pago: primero queda desbloqueado (créditos, cupón o plan). Si la importación
      // fallara después, el desbloqueo se conserva y se reintenta sin pagar de nuevo.
      const unlock = await ensureUnlocked(companyId, installedBy, lib, pay);
      const manifest = asManifest(lib.manifest);
      // Cuenta en prueba: llega todo menos la entrega, con una plantilla en su lugar.
      const partial = unlock.entrega === "sin_entrega" ? splitDelivery(manifest.product, heldFileNames(manifest.product, lib.heldFiles), lib.name) : null;
      const sourceProduct = partial ? partial.product : manifest.product;
      // Solo viaja la multimedia que el producto resultante usa (la de la entrega retenida no).
      const needed = new Set<string>();
      walkStrings(sourceProduct, (v) => {
        if (manifest.media[v]) needed.add(v);
        return undefined;
      });

      const destDir = path.join(uploadsRoot(), "products", companyId);
      await fsp.mkdir(destDir, { recursive: true });
      const urlMap: ImportUrlMap = new Map();
      const created: string[] = [];
      const warnings: string[] = [];
      let productId: string | null = null;
      try {
        // Multimedia: de uno en uno, enlace duro (o copia) con nombre nuevo del servidor.
        for (const [url, entry] of Object.entries(manifest.media)) {
          if (!needed.has(url)) continue;
          const newName = `${crypto.randomUUID()}${safeExtension(entry.file)}`;
          const destAbs = path.join(destDir, newName);
          try {
            await linkOrCopy(path.join(libDir(lib.id), entry.file), destAbs);
          } catch {
            warnings.push("Un archivo multimedia no se pudo traer; ese campo quedó vacío.");
            continue;
          }
          created.push(destAbs);
          const newStoragePath = `products/${companyId}/${newName}`;
          urlMap.set(url, { newUrl: `${baseUrl()}/uploads/${newStoragePath}`, newStoragePath });
        }

        const rewritten = walkStrings(sourceProduct, (s) => {
          const mapped = urlMap.get(s);
          if (mapped) return mapped.newUrl;
          if (manifest.media[s]) return "";
          return undefined;
        }) as Record<string, unknown>;

        const existing = await prisma.product.findMany({ where: { companyId }, select: { slug: true } });
        // El nombre interno sale del nombre de vitrina, no del que tenía en el negocio de origen.
        const slug = uniqueSlug(slugify(lib.name, 60) || "producto", new Set(existing.map((p) => p.slug)));
        const candidate = buildImportCandidate(rewritten, slug, lib.name, urlMap);
        const payload = productBodySchema.parse({
          ...candidate,
          // Nace apagado: el dueño revisa el precio y lo activa.
          active: false,
          price: lib.suggestedPrice || candidate.price,
        });
        const product = await createProduct(companyId, payload as Parameters<typeof createProduct>[1]);
        productId = product.id;
      } catch (err) {
        // Nada a medias: lo que se alcanzó a crear en disco se borra.
        for (const abs of created) await fsp.unlink(abs).catch(() => undefined);
        if (err instanceof AppError) throw err;
        if (unlock.cobradoPen > 0) {
          console.error(`[product-library] «${lib.name}» quedó pagado pero no se agregó al negocio ${companyId}:`, err instanceof Error ? err.message : err);
          throw new AppError("Tu compra quedó registrada, pero no se pudo agregar el producto. Vuelve a intentarlo: no se te cobrará de nuevo.", 500);
        }
        console.error(`[product-library] no se pudo agregar «${lib.name}» al negocio ${companyId}:`, err instanceof Error ? err.message : err);
        throw new AppError("No se pudo agregar el producto. Inténtalo de nuevo.", 500);
      }

      const install = await prisma.installedLibraryProduct.create({
        data: { companyId, libraryProductId: lib.id, productId, name: lib.name, version: lib.version, installedBy, deliveryPending: Boolean(partial), ...(partial ? { deliveryTemplate: partial.template as unknown as Prisma.InputJsonValue } : {}) },
        select: { id: true },
      });
      // Recursos extra → kit de marketing del negocio. Si falla, el producto ya quedó bien: solo se avisa.
      let recursosExtra = 0;
      try {
        recursosExtra = (await copyResourcesToCompany(lib.id, companyId, { id: productId!, name: lib.name }, linkOrCopy)).count;
      } catch (err) {
        console.error(`[product-library] no se pudo copiar el kit de marketing de «${lib.name}»:`, err instanceof Error ? err.message : err);
        warnings.push("Los recursos extra no se pudieron copiar a tu kit de marketing.");
      }
      if (lib.currency !== company.currency) warnings.push(`El precio sugerido está en ${lib.currency} y tu negocio usa ${company.currency}: revísalo antes de activar.`);
      return {
        productId,
        name: lib.name,
        precio: lib.suggestedPrice,
        activo: false,
        recursosExtra,
        avisos: warnings,
        cobradoPen: unlock.cobradoPen,
        saldoPen: unlock.saldoPen,
        via: unlock.via,
        aviso: PERSONAL_DATA_NOTICE,
        siguientes: partial ? NEXT_STEPS_PARTIAL : NEXT_STEPS,
        // Sin la entrega: el negocio debe saberlo (y cómo se completa).
        entrega: unlock.entrega,
        instalacionId: install.id,
        avisoEntrega: partial ? PARTIAL_NOTICE : null,
        precioCompletar: partial && Number(lib.trialPricePen) > 0 ? Number(lib.trialPricePen) : null,
      };
    },
  );
}

// ---------------------------------------------------------------------------
// Entrega pendiente (productos importados en prueba)
// ---------------------------------------------------------------------------

/** Productos del negocio que llegaron sin la entrega y aún no se completan. */
export async function listPendingDeliveries(companyId: string) {
  if (!(await hasLibraryAccess(companyId))) return [];
  const rows = await prisma.installedLibraryProduct.findMany({
    where: { companyId, deliveryPending: true, productId: { not: null } },
    select: { id: true, productId: true, name: true, libraryProductId: true, libraryProduct: { select: { trialPricePen: true } } },
  });
  if (!rows.length) return [];
  const alive = new Set((await prisma.product.findMany({ where: { companyId, id: { in: rows.map((r) => r.productId!) } }, select: { id: true } })).map((p) => p.id));
  const commerce = await commerceContext(companyId);
  return rows
    .filter((r) => alive.has(r.productId!))
    .map((r) => {
      const price = r.libraryProduct && Number(r.libraryProduct.trialPricePen) > 0 ? Number(r.libraryProduct.trialPricePen) : null;
      return {
        instalacionId: r.id,
        productId: r.productId!,
        name: r.name,
        // Ya tiene plan (o lo compró): se completa sin pagar.
        gratis: commerce.paidPlan || (r.libraryProductId ? commerce.owned.has(r.libraryProductId) : false),
        precioCompletar: price,
        disponible: Boolean(r.libraryProductId),
        saldoPen: commerce.balancePen,
      };
    });
}

const fileType = (v: unknown) => (["IMAGE", "PDF", "VIDEO", "AUDIO", "OTHER"].includes(String(v)) ? (String(v) as "IMAGE" | "PDF" | "VIDEO" | "AUDIO" | "OTHER") : "OTHER");

/**
 * Completa la entrega de un producto importado en prueba. `auto` = sin cobrar: solo actúa
 * si el negocio ya tiene derecho (plan pagado o comprado) y devuelve null si aún no.
 * Respeta lo que el negocio escribió: rellena solo lo vacío o lo que sigue como plantilla.
 */
export async function completeDelivery(companyId: string, installId: string, userId: string, pay: { cupon?: string | null; expectedPrice?: number | null } = {}, opts: { auto?: boolean } = {}) {
  await assertLibraryAccess(companyId);
  return gate.run(
    companyId,
    () => new AppError("Ya hay una importación en curso. Espera a que termine.", 409),
    async () => {
      const inst = await prisma.installedLibraryProduct.findFirst({ where: { id: installId, companyId, deliveryPending: true } });
      if (!inst?.productId) throw new AppError("Ese producto ya tiene su entrega completa", 404);
      const product = await prisma.product.findFirst({ where: { id: inst.productId, companyId }, include: { digitalDelivery: true, files: true } });
      if (!product) {
        await prisma.installedLibraryProduct.update({ where: { id: inst.id }, data: { deliveryPending: false } });
        throw new AppError("Ese producto ya no está en tu catálogo", 404);
      }
      const lib = inst.libraryProductId ? await prisma.libraryProduct.findUnique({ where: { id: inst.libraryProductId } }) : null;
      if (!lib) throw new AppError("Este producto ya no está en la biblioteca, así que su entrega no se puede completar. Escribe la tuya en la pestaña Entrega.", 409, { code: "LIBRARY_GONE" });

      const unlock = await ensureUnlocked(companyId, userId, lib, { ...pay, completo: !opts.auto });
      if (unlock.entrega !== "completa") return null;

      const manifest = asManifest(lib.manifest);
      const held = heldFileNames(manifest.product, lib.heldFiles);
      const heldSet = new Set(held);
      const realPart = {
        digitalDelivery: manifest.product.digitalDelivery ?? null,
        files: (Array.isArray(manifest.product.files) ? (manifest.product.files as Array<Record<string, unknown>>) : []).filter((f) => heldSet.has(String(f.originalName ?? ""))),
      };
      const needed = new Set<string>();
      walkStrings(realPart, (v) => {
        if (manifest.media[v]) needed.add(v);
        return undefined;
      });

      const destDir = path.join(uploadsRoot(), "products", companyId);
      await fsp.mkdir(destDir, { recursive: true });
      const urlMap: ImportUrlMap = new Map();
      const created = new Map<string, string>();
      let faltantes = 0;
      try {
        for (const url of needed) {
          const entry = manifest.media[url];
          const newName = `${crypto.randomUUID()}${safeExtension(entry.file)}`;
          const destAbs = path.join(destDir, newName);
          try {
            await linkOrCopy(path.join(libDir(lib.id), entry.file), destAbs);
          } catch {
            faltantes++;
            continue;
          }
          const newStoragePath = `products/${companyId}/${newName}`;
          const newUrl = `${baseUrl()}/uploads/${newStoragePath}`;
          created.set(newUrl, destAbs);
          urlMap.set(url, { newUrl, newStoragePath });
        }
        const real = walkStrings(realPart, (v) => {
          const mapped = urlMap.get(v);
          if (mapped) return mapped.newUrl;
          if (manifest.media[v]) return "";
          return undefined;
        }) as { digitalDelivery: unknown; files: Array<Record<string, unknown>> };
        // Un archivo cuya copia falló no se agrega (quedaría sin URL).
        real.files = real.files.filter((f) => typeof f.url === "string" && created.has(f.url));

        const merge = mergeDelivery({ digitalDelivery: product.digitalDelivery, files: product.files }, asDeliveryTemplate(inst.deliveryTemplate), real, held);
        const storageByUrl = new Map([...urlMap.values()].map((m) => [m.newUrl, m.newStoragePath]));
        const lastOrder = product.files.reduce((m, f) => Math.max(m, f.sortOrder), -1);
        await prisma.$transaction(async (tx) => {
          if (product.digitalDelivery && Object.keys(merge.delivery).length) {
            await tx.digitalDelivery.update({ where: { productId: product.id }, data: merge.delivery as Prisma.DigitalDeliveryUncheckedUpdateInput });
          }
          for (const [i, f] of merge.files.entries()) {
            await tx.productFile.create({
              data: {
                productId: product.id,
                type: fileType(f.type),
                url: String(f.url),
                storagePath: storageByUrl.get(String(f.url)) ?? "",
                originalName: String(f.originalName ?? ""),
                extension: String(f.extension ?? ""),
                mimeType: String(f.mimeType ?? ""),
                size: Number(f.size) || 0,
                description: String(f.description ?? ""),
                sortOrder: lastOrder + 1 + i,
                showInPresentation: f.showInPresentation !== false,
                sendByEmail: f.sendByEmail === true,
              },
            });
          }
          await tx.installedLibraryProduct.update({ where: { id: inst.id }, data: { deliveryPending: false } });
        });

        // Lo copiado que al final no se usó (el negocio ya tenía su propia entrega) se borra.
        const used = new Set<string>();
        walkStrings({ d: merge.delivery, f: merge.files }, (v) => {
          if (created.has(v)) used.add(v);
          return undefined;
        });
        for (const [url, abs] of created) if (!used.has(url)) await fsp.unlink(abs).catch(() => undefined);

        return {
          productId: product.id,
          name: product.name,
          enlace: merge.enlace,
          mensajes: merge.mensajes,
          archivos: merge.files.length,
          respetados: merge.respetados,
          avisos: faltantes ? ["Un archivo de la entrega no se pudo traer."] : [],
          cobradoPen: unlock.cobradoPen,
          saldoPen: unlock.saldoPen,
          via: unlock.via,
        };
      } catch (err) {
        for (const abs of created.values()) await fsp.unlink(abs).catch(() => undefined);
        if (err instanceof AppError) throw err;
        console.error(`[product-library] no se pudo completar la entrega de «${inst.name}» en ${companyId}:`, err instanceof Error ? err.message : err);
        throw new AppError(unlock.cobradoPen > 0 ? "Tu compra quedó registrada, pero no se pudo completar la entrega. Vuelve a intentarlo: no se te cobrará de nuevo." : "No se pudo completar la entrega. Inténtalo de nuevo.", 500);
      }
    },
  );
}

/**
 * Completa, sin cobrar, todo lo pendiente a lo que el negocio ya tiene derecho. Se llama
 * cuando nace un plan pagado y al abrir Productos. Nunca lanza.
 */
export async function completePendingDeliveries(companyId: string): Promise<number> {
  let done = 0;
  try {
    const pending = (await listPendingDeliveries(companyId)).filter((p) => p.gratis && p.disponible);
    for (const p of pending) {
      const r = await completeDelivery(companyId, p.instalacionId, "sistema", {}, { auto: true }).catch((err) => {
        console.error(`[product-library] entrega pendiente de «${p.name}» en ${companyId}:`, err instanceof Error ? err.message : err);
        return null;
      });
      if (r) done++;
    }
  } catch (err) {
    console.error(`[product-library] revisión de entregas pendientes en ${companyId}:`, err instanceof Error ? err.message : err);
  }
  return done;
}

export const heldFilesSchema = z.object({ archivos: z.array(z.string().max(300)).max(500).nullable() });

/** Qué archivos cuentan como «de entrega» (null = volver a la regla automática). */
export async function setLibraryHeldFiles(id: string, input: z.infer<typeof heldFilesSchema>) {
  const current = await prisma.libraryProduct.findUnique({ where: { id }, select: { id: true } });
  if (!current) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  await prisma.libraryProduct.update({ where: { id }, data: { heldFiles: input.archivos === null ? Prisma.DbNull : input.archivos } });
  return { success: true };
}
