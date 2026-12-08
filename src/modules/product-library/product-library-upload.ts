/**
 * Portadas de la biblioteca de productos (solo superadmin).
 * Imágenes PNG, WebP o JPG de hasta 300 KB, en `uploads/platform/product-library/covers/`.
 * Sin SVG: puede traer código y estos archivos son públicos.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import multer, { type FileFilterCallback } from "multer";
import { env } from "../../config/env";
import { AppError } from "../../lib/app-error";

const MAX_COVER_KB = 300;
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

const single = multer({ storage, fileFilter, limits: { fileSize: MAX_COVER_KB * 1024 } }).single("file");

/** Middleware de subida con errores claros (peso, formato). */
export function libraryCoverUpload(req: Request, res: Response, next: NextFunction) {
  single(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof AppError) return next(err);
    const code = (err as { code?: string }).code;
    next(new AppError(code === "LIMIT_FILE_SIZE" ? `La portada supera los ${MAX_COVER_KB} KB` : "No se pudo subir la portada", 400));
  });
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
