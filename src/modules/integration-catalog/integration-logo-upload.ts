/**
 * Subida de logos de la vitrina de integraciones (solo superadmin).
 * Imágenes PNG, WebP o JPG de hasta 300 KB, en `uploads/platform/integrations/`.
 * No se acepta SVG: un SVG puede traer código y estos archivos son públicos.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";
import multer, { type FileFilterCallback } from "multer";
import { env } from "../../config/env";
import { AppError } from "../../lib/app-error";

const MAX_LOGO_KB = 300;
const EXT_BY_MIME: Record<string, string> = { "image/png": ".png", "image/webp": ".webp", "image/jpeg": ".jpg" };
const SUBDIR = ["platform", "integrations"] as const;

const logoDir = () => path.resolve(process.cwd(), env.UPLOAD_DIR, ...SUBDIR);
const publicPrefix = () => `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/uploads/${SUBDIR.join("/")}/`;

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = logoDir();
    fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
  },
  filename: (_req, file, cb) => cb(null, `${crypto.randomUUID()}${EXT_BY_MIME[file.mimetype] ?? ".png"}`),
});

function fileFilter(_req: Request, file: Express.Multer.File, cb: FileFilterCallback) {
  if (!EXT_BY_MIME[file.mimetype]) return cb(new AppError("El logo debe ser una imagen PNG, WebP o JPG", 415));
  cb(null, true);
}

const single = multer({ storage, fileFilter, limits: { fileSize: MAX_LOGO_KB * 1024 } }).single("file");

/** Middleware de subida con errores claros (peso, formato). */
export function integrationLogoUpload(req: Request, res: Response, next: NextFunction) {
  single(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof AppError) return next(err);
    const code = (err as { code?: string }).code;
    next(new AppError(code === "LIMIT_FILE_SIZE" ? `El logo supera los ${MAX_LOGO_KB} KB` : "No se pudo subir el logo", 400));
  });
}

export const logoPublicUrl = (filename: string) => `${publicPrefix()}${filename}`;

/** ¿Es la URL de un logo subido por esta vía? (lo único que se acepta guardar). */
export function isOwnLogoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const prefix = publicPrefix();
  return url.startsWith(prefix) && /^[0-9a-f-]{36}\.(png|webp|jpg)$/.test(url.slice(prefix.length));
}

/** Borra del disco un logo que ya no se usa. Nunca lanza. */
export function removeLogoFile(url: string | null | undefined): void {
  if (!isOwnLogoUrl(url)) return;
  fs.unlink(path.join(logoDir(), String(url).slice(publicPrefix().length)), () => undefined);
}
