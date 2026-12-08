/**
 * Recursos extra de la biblioteca de productos y kit de marketing del negocio.
 *
 * El superadmin agrega a cada producto de la biblioteca material para campañas: un copy
 * (texto), un archivo subido o un enlace externo (Drive u otro). Cuando un negocio agrega
 * el producto, recibe una copia propia de esos recursos en su kit de marketing.
 * Los archivos tampoco se duplican en disco (enlace duro, con copia de respaldo).
 */
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import multer, { type FileFilterCallback } from "multer";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { env } from "../../config/env";
import { DOCUMENT_EXTS_LABEL, documentExtOfUpload } from "../../lib/document-types";
import { PRODUCT_FILE_LIMIT_MB } from "../../middlewares/upload.middleware";

export const RESOURCE_KINDS = ["COPY", "IMAGE", "VIDEO", "AUDIO", "FILE", "LINK"] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
export const FILE_KINDS = new Set<string>(["IMAGE", "VIDEO", "AUDIO", "FILE"]);
export const MAX_RESOURCES_PER_PRODUCT = 40;

const uploadsRoot = () => path.resolve(process.cwd(), env.UPLOAD_DIR);
const baseUrl = () => env.PUBLIC_BASE_URL.replace(/\/$/, "");
const extrasRel = (libraryId: string) => `platform/product-library/${libraryId}/extras`;
const marketingRel = (companyId: string) => `marketing/${companyId}`;
const publicUrl = (rel: string) => `${baseUrl()}/uploads/${rel}`;

/** Tipo del recurso según el archivo subido. */
export function kindOfUpload(mime: string): ResourceKind {
  const m = (mime || "").toLowerCase();
  if (m.startsWith("image/")) return "IMAGE";
  if (m.startsWith("video/")) return "VIDEO";
  if (m.startsWith("audio/")) return "AUDIO";
  return "FILE";
}

const httpUrl = z
  .string()
  .trim()
  .max(1000)
  .refine((v) => /^https?:\/\/[^\s]+\.[^\s]+/i.test(v), "Pega un enlace completo, que empiece con https://");

/** Copy (texto) o enlace externo. Los archivos entran por la subida. */
export const resourceCreateSchema = z
  .object({
    kind: z.enum(["COPY", "LINK"]),
    title: z.string().trim().min(2, "Ponle un título").max(120),
    body: z.string().trim().max(4000).optional(),
    url: httpUrl.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "COPY" && !v.body) ctx.addIssue({ code: "custom", path: ["body"], message: "Escribe el texto del copy" });
    if (v.kind === "LINK" && !v.url) ctx.addIssue({ code: "custom", path: ["url"], message: "Pega el enlace" });
  });

export const resourceUpdateSchema = z.object({
  title: z.string().trim().min(2, "Ponle un título").max(120).optional(),
  body: z.string().trim().max(4000).nullable().optional(),
  url: httpUrl.optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});

const view = (r: { id: string; kind: string; title: string; body: string | null; url: string | null; size: number; sortOrder: number }) => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  body: r.body,
  url: r.url,
  size: r.size,
  sortOrder: r.sortOrder,
});

async function assertLibraryProduct(libraryId: string) {
  const lib = await prisma.libraryProduct.findUnique({ where: { id: libraryId }, select: { id: true, _count: { select: { resources: true } } } });
  if (!lib) throw new AppError("Ese producto ya no está en la biblioteca", 404);
  return lib;
}

// ---------------------------------------------------------------------------
// Consola del superadmin
// ---------------------------------------------------------------------------

export async function listLibraryResources(libraryId: string) {
  await assertLibraryProduct(libraryId);
  const rows = await prisma.libraryResource.findMany({ where: { libraryProductId: libraryId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
  return rows.map(view);
}

async function nextOrder(libraryId: string): Promise<number> {
  const lib = await assertLibraryProduct(libraryId);
  if (lib._count.resources >= MAX_RESOURCES_PER_PRODUCT) throw new AppError(`Máximo ${MAX_RESOURCES_PER_PRODUCT} recursos por producto`, 422);
  const last = await prisma.libraryResource.aggregate({ where: { libraryProductId: libraryId }, _max: { sortOrder: true } });
  return (last._max.sortOrder ?? -1) + 1;
}

export async function createLibraryResource(libraryId: string, input: z.infer<typeof resourceCreateSchema>) {
  const sortOrder = await nextOrder(libraryId);
  const row = await prisma.libraryResource.create({
    data: {
      libraryProductId: libraryId,
      kind: input.kind,
      title: input.title,
      body: input.kind === "COPY" ? input.body! : input.body || null,
      url: input.kind === "LINK" ? input.url! : null,
      sortOrder,
    },
  });
  return view(row);
}

/** Registra un archivo ya subido por `libraryResourceUpload`. */
export async function createLibraryFileResource(libraryId: string, file: Express.Multer.File, title: string) {
  const rel = `${extrasRel(libraryId)}/${file.filename}`;
  try {
    const sortOrder = await nextOrder(libraryId);
    const row = await prisma.libraryResource.create({
      data: {
        libraryProductId: libraryId,
        kind: kindOfUpload(file.mimetype),
        title: title.trim().slice(0, 120) || file.originalname.slice(0, 120) || "Archivo",
        url: publicUrl(rel),
        storagePath: rel,
        size: file.size,
        sortOrder,
      },
    });
    return view(row);
  } catch (err) {
    await fsp.unlink(path.join(uploadsRoot(), rel)).catch(() => undefined);
    throw err;
  }
}

export async function updateLibraryResource(resourceId: string, input: z.infer<typeof resourceUpdateSchema>) {
  const current = await prisma.libraryResource.findUnique({ where: { id: resourceId } });
  if (!current) throw new AppError("Ese recurso ya no existe", 404);
  const row = await prisma.libraryResource.update({
    where: { id: resourceId },
    data: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.body !== undefined ? { body: input.body || null } : {}),
      // El enlace solo se cambia en recursos de tipo enlace (los archivos tienen el suyo).
      ...(input.url !== undefined && current.kind === "LINK" ? { url: input.url } : {}),
      ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
    },
  });
  if (current.kind === "COPY" && !row.body) throw new AppError("El copy no puede quedar vacío", 422);
  return view(row);
}

export async function deleteLibraryResource(resourceId: string) {
  const current = await prisma.libraryResource.findUnique({ where: { id: resourceId } });
  if (!current) throw new AppError("Ese recurso ya no existe", 404);
  await prisma.libraryResource.delete({ where: { id: resourceId } });
  if (current.storagePath && current.storagePath.startsWith(`${extrasRel(current.libraryProductId)}/`) && !current.storagePath.includes("..")) {
    await fsp.unlink(path.join(uploadsRoot(), current.storagePath)).catch(() => undefined);
  }
  return { success: true };
}

// --- Subida de archivos (solo superadmin; el id ya viene validado como UUID) ---

const storage = multer.diskStorage({
  destination: (req: Request, _file, cb) => {
    const id = String(req.params.id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) return cb(new AppError("Producto inválido", 400), "");
    const dir = path.join(uploadsRoot(), extrasRel(id));
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  filename: (_req, file, cb) => {
    const doc = documentExtOfUpload(file.originalname, file.mimetype);
    const raw = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, "").toLowerCase();
    const ext = doc ? `.${doc}` : raw && raw.length <= 10 ? raw : ".bin";
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

function fileFilter(_req: Request, file: Express.Multer.File, cb: FileFilterCallback) {
  const ok = ["image/", "video/", "audio/"].some((p) => file.mimetype.startsWith(p)) || documentExtOfUpload(file.originalname, file.mimetype) !== null;
  if (!ok) return cb(new AppError(`Tipo de archivo no permitido. Se admiten imagen, video, audio o archivos ${DOCUMENT_EXTS_LABEL}.`, 415));
  cb(null, true);
}

const single = multer({ storage, fileFilter, limits: { fileSize: PRODUCT_FILE_LIMIT_MB * 1024 * 1024 } }).single("file");

/** Middleware de subida con errores claros (peso, formato). */
export function libraryResourceUpload(req: Request, res: Response, next: NextFunction) {
  single(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof AppError) return next(err);
    const code = (err as { code?: string }).code;
    next(new AppError(code === "LIMIT_FILE_SIZE" ? `El archivo supera los ${PRODUCT_FILE_LIMIT_MB} MB` : "No se pudo subir el archivo", 400));
  });
}

// ---------------------------------------------------------------------------
// Negocio: kit de marketing
// ---------------------------------------------------------------------------

/**
 * Copia los recursos extra de un producto de la biblioteca al kit del negocio.
 * Devuelve cuántos copió y los archivos creados (para deshacer si algo falla después).
 */
export async function copyResourcesToCompany(
  libraryId: string,
  companyId: string,
  product: { id: string; name: string },
  link: (src: string, dest: string) => Promise<unknown>,
): Promise<{ count: number; files: string[] }> {
  const resources = await prisma.libraryResource.findMany({ where: { libraryProductId: libraryId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
  if (!resources.length) return { count: 0, files: [] };
  const destDir = path.join(uploadsRoot(), marketingRel(companyId));
  await fsp.mkdir(destDir, { recursive: true });
  const files: string[] = [];
  const data: Array<{ companyId: string; productId: string; libraryProductId: string; productName: string; kind: string; title: string; body: string | null; url: string | null; storagePath: string | null; size: number; sortOrder: number }> = [];
  for (const r of resources) {
    let url = r.url;
    let storagePath: string | null = null;
    if (FILE_KINDS.has(r.kind)) {
      if (!r.storagePath) continue;
      const name = `${crypto.randomUUID()}${path.extname(r.storagePath).replace(/[^a-zA-Z0-9.]/g, "").toLowerCase() || ".bin"}`;
      const destAbs = path.join(destDir, name);
      try {
        await link(path.join(uploadsRoot(), r.storagePath), destAbs);
      } catch {
        continue; // el archivo ya no está: ese recurso se omite
      }
      files.push(destAbs);
      storagePath = `${marketingRel(companyId)}/${name}`;
      url = publicUrl(storagePath);
    }
    data.push({ companyId, productId: product.id, libraryProductId: libraryId, productName: product.name, kind: r.kind, title: r.title, body: r.body, url, storagePath, size: r.size, sortOrder: r.sortOrder });
  }
  if (data.length) await prisma.marketingResource.createMany({ data });
  return { count: data.length, files };
}

export interface MarketingKitItem {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  url: string | null;
  size: number;
  productId: string | null;
  productName: string;
}

/** Kit de marketing del negocio, en el orden en que se muestra (por producto). */
export async function listMarketingKit(companyId: string): Promise<MarketingKitItem[]> {
  const rows = await prisma.marketingResource.findMany({ where: { companyId }, orderBy: [{ createdAt: "desc" }, { sortOrder: "asc" }] });
  // El nombre del producto se muestra al día si el dueño lo renombró.
  const ids = [...new Set(rows.flatMap((r) => (r.productId ? [r.productId] : [])))];
  const names = new Map((await prisma.product.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
  // Agrupado por producto (primero lo más reciente) y, dentro, en el orden de la biblioteca.
  const groups = new Map<string, Array<MarketingKitItem & { sortOrder: number }>>();
  for (const r of rows) {
    const alive = Boolean(r.productId && names.has(r.productId));
    const productName = (alive && names.get(r.productId!)) || r.productName || "Otros";
    const key = r.productId ?? `nombre:${productName}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push({ id: r.id, kind: r.kind, title: r.title, body: r.body, url: r.url, size: r.size, productId: alive ? r.productId : null, productName, sortOrder: r.sortOrder });
  }
  return [...groups.values()].flatMap((g) => g.sort((a, b) => a.sortOrder - b.sortOrder).map(({ sortOrder: _s, ...r }) => r));
}

export async function deleteMarketingResource(companyId: string, id: string) {
  const row = await prisma.marketingResource.findFirst({ where: { id, companyId } });
  if (!row) throw new AppError("Ese recurso ya no existe", 404);
  await prisma.marketingResource.delete({ where: { id } });
  if (row.storagePath && row.storagePath.startsWith(`${marketingRel(companyId)}/`) && !row.storagePath.includes("..")) {
    await fsp.unlink(path.join(uploadsRoot(), row.storagePath)).catch(() => undefined);
  }
  return { success: true };
}
