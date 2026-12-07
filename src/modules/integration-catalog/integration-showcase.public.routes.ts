/**
 * Vitrina pública de integraciones (sección «Integraciones» de la landing).
 *   GET /api/public/integrations   sin auth: solo nombre, categoría y logo.
 */
import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { listPublicShowcase } from "./integration-showcase.service";

const router = Router();

router.get(
  "/",
  asyncHandler(async (_req: Request, res: Response) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json({ success: true, data: await listPublicShowcase() });
  }),
);

export default router;
