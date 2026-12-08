/**
 * Portadas de la biblioteca de productos (solo superadmin).
 * Imágenes PNG, WebP o JPG de hasta 2 MB, en `uploads/platform/product-library/covers/`.
 * Al subir se reducen a 1280 px de ancho en WebP: la galería carga muchas portadas a la vez.
 * Sin SVG: puede traer código y estos archivos son públicos.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import multer, { type FileFilterCallback } from "multer";
import sharp from "sharp";
import { env } from "../../config/env";
import { AppError } from "../../lib/app-error";

const MAX_COVER_MB = 2;
const COVER_MAX_WIDTH = 1280;
const EXT_BY_MIME: Record<string, string> = { "image/png": ".png", "image/webp": ".webp", "image/jpeg": ".jpg" };
const SUBDIR = ["platform", "product-library", "covers"] as const;

const coverDir = () => path.resolve(process.cwd(), env.UPLOAD_DIR, ...SUBDIR);
const publicPrefix = () => `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/uploads/${SUBDIR.join("/")}/`;

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = coverDir();
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${EXT_BY_MIME[file.mimetype] ?? ".png"}`),
});

function fileFilter(_req: Request, file: Express.Multer.File, cb: FileFilterCallback) {
  if (!EXT_BY_MIME[file.mimetype]) return cb(new AppError("La portada debe ser una imagen PNG, WebP o JPG", 415));
  cb(null, true);
}

const single = multer({ storage, fileFilter, limits: { fileSize: MAX_COVER_MB * 1024 * 1024 } }).single("file");

/** Middleware de subida con errores claros (peso, formato). */
export function libraryCoverUpload(req: Request, res: Response, next: NextFunction) {
  single(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof AppError) return next(err);
    const code = (err as { code?: string }).code;
    next(new AppError(code === "LIMIT_FILE_SIZE" ? `La portada supera los ${MAX_COVER_MB} MB` : "No se pudo subir la portada", 400));
  });
}

/**
 * Reduce la portada recién subida (ancho máximo 1280 px, WebP) y devuelve el nombre del
 * archivo final. Si no se puede procesar, se queda la original.
 */
export async function optimizeCover(filename: string): Promise<string> {
  const src = path.join(coverDir(), filename);
  const outName = `${crypto.randomUUID()}.webp`;
  try {
    await sharp(src).rotate().resize({ width: COVER_MAX_WIDTH, withoutEnlargement: true }).webp({ quality: 82 }).toFile(path.join(coverDir(), outName));
    fs.unlink(src, () => undefined);
    return outName;
  } catch {
    fs.unlink(path.join(coverDir(), outName), () => undefined);
    return filename;
  }
}

export const coverPublicUrl = (filename: string) => `${publicPrefix()}${filename}`;

/** Borra del disco una portada que ya no se usa. Nunca lanza. */
export function removeCoverFile(url: string | null | undefined): void {
  if (!url) return;
  const prefix = publicPrefix();
  const name = url.startsWith(prefix) ? url.slice(prefix.length) : "";
  if (!/^[0-9a-f-]{36}\.(png|webp|jpg)$/.test(name)) return;
  fs.unlink(path.join(coverDir(), name), () => undefined);
}
