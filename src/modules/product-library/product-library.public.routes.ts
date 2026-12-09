/**
 * Vitrina pública de la biblioteca de productos (sección de la landing).
 *   GET /api/public/product-library   sin auth: solo datos de vitrina de los productos
 *   publicados que el superadmin marcó «Mostrar en la landing». Nunca el contenido ni el origen.
 */
import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { prisma } from "../../lib/prisma";
import { currentPrice, type PriceFields } from "./product-library.core";

export interface PublicLibraryItem {
  name: string;
  category: string | null;
  description: string | null;
  coverUrl: string | null;
  /** Precio vigente en soles; 0 = gratis. */
  pricePen: number;
  /** Precio de venta sugerido al cliente final (solo el monto) y su moneda. */
  suggestedPrice: string | null;
  currency: string;
}

/** Lo único que sale a la landing de cada producto. Puro. */
export function toPublicItem(r: { name: string; category: string | null; description: string | null; coverUrl: string | null; suggestedPrice: string | null; currency: string } & PriceFields, now = new Date()): PublicLibraryItem {
  return { name: r.name, category: r.category, description: r.description, coverUrl: r.coverUrl, pricePen: currentPrice(r, now).price, suggestedPrice: r.suggestedPrice, currency: r.currency };
}

const router = Router();

router.get(
  "/",
  asyncHandler(async (_req: Request, res: Response) => {
    const rows = await prisma.libraryProduct.findMany({
      where: { published: true, showInLanding: true },
      select: { name: true, category: true, description: true, coverUrl: true, suggestedPrice: true, currency: true, access: true, pricePen: true, offerPricePen: true, offerEndsAt: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      take: 24,
    });
    res.set("Cache-Control", "public, max-age=300");
    res.json({ success: true, data: rows.map((r) => toPublicItem(r)) });
  }),
);

export default router;
