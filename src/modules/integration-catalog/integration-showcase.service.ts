/**
 * Vitrina de integraciones de la landing pública.
 *
 * Junta dos fuentes:
 *  - la lista «extra» que arma el superadmin (lo que FlowApp trae de fábrica: WhatsApp,
 *    Mercado Pago, etc.), guardada en PlatformConfig.landingIntegrations, y
 *  - las plantillas PUBLICADAS del catálogo.
 * Solo salen nombre, categoría y logo: nada del manifiesto.
 */
import crypto from "crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { isOwnLogoUrl, removeLogoFile } from "./integration-logo-upload";

const PLATFORM_CONFIG_ID = "global";
export const SHOWCASE_MAX = 40;

export interface ShowcaseExtra {
  id: string;
  name: string;
  logoUrl: string | null;
}

export const showcaseExtrasSchema = z
  .array(
    z.object({
      id: z.string().trim().max(60).optional(),
      name: z.string().trim().min(2, "Ingresa un nombre").max(40),
      logoUrl: z.string().trim().max(500).nullable().optional(),
    }),
  )
  .max(SHOWCASE_MAX, `Máximo ${SHOWCASE_MAX} logos`);

/** Lee la lista guardada tolerando basura. */
export function asExtras(raw: unknown): ShowcaseExtra[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    if (!name) return [];
    return [{ id: typeof o.id === "string" && o.id ? o.id : crypto.randomUUID(), name, logoUrl: typeof o.logoUrl === "string" && o.logoUrl ? o.logoUrl : null }];
  });
}

export async function getShowcaseExtras(): Promise<ShowcaseExtra[]> {
  const cfg = await prisma.platformConfig.findUnique({ where: { id: PLATFORM_CONFIG_ID }, select: { landingIntegrations: true } });
  return asExtras(cfg?.landingIntegrations);
}

/** Reemplaza la lista (el orden recibido es el orden en que se muestra). */
export async function setShowcaseExtras(input: z.infer<typeof showcaseExtrasSchema>): Promise<ShowcaseExtra[]> {
  const seen = new Set<string>();
  const next: ShowcaseExtra[] = [];
  for (const item of input) {
    const key = item.name.toLowerCase();
    if (seen.has(key)) throw new AppError(`«${item.name}» está repetido`, 422);
    seen.add(key);
    if (item.logoUrl && !isOwnLogoUrl(item.logoUrl)) throw new AppError(`El logo de «${item.name}» debe subirse desde esta pantalla`, 422);
    next.push({ id: item.id || crypto.randomUUID(), name: item.name, logoUrl: item.logoUrl || null });
  }
  const previous = await getShowcaseExtras();
  const cfg = await prisma.platformConfig.findUnique({ where: { id: PLATFORM_CONFIG_ID }, select: { id: true } });
  if (!cfg) throw new AppError("La configuración de la plataforma todavía no existe", 409);
  await prisma.platformConfig.update({ where: { id: PLATFORM_CONFIG_ID }, data: { landingIntegrations: next as unknown as Prisma.InputJsonValue } });
  // Logos que salieron de la lista: se borran del disco.
  const kept = new Set(next.map((n) => n.logoUrl).filter(Boolean));
  for (const p of previous) if (p.logoUrl && !kept.has(p.logoUrl)) removeLogoFile(p.logoUrl);
  return next;
}

export interface ShowcaseItem {
  name: string;
  category: string | null;
  logoUrl: string | null;
}

/** Une extras y plantillas publicadas sin repetir nombres (manda el extra). Puro. */
export function mergeShowcase(extras: ShowcaseExtra[], templates: { name: string; category: string | null; logoUrl: string | null }[]): ShowcaseItem[] {
  const out: ShowcaseItem[] = [];
  const seen = new Set<string>();
  for (const e of extras) {
    const k = e.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ name: e.name, category: null, logoUrl: e.logoUrl });
  }
  for (const t of templates) {
    const k = t.name.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ name: t.name, category: t.category, logoUrl: t.logoUrl });
  }
  return out;
}

/** Lo que muestra la landing pública. */
export async function listPublicShowcase(): Promise<ShowcaseItem[]> {
  const [extras, templates] = await Promise.all([
    getShowcaseExtras(),
    prisma.integrationTemplate.findMany({ where: { published: true }, orderBy: { name: "asc" }, select: { name: true, category: true, logoUrl: true } }),
  ]);
  return mergeShowcase(extras, templates);
}
