/**
 * Panel: claves de la API entrante (Integraciones → API entrante).
 * La clave completa viaja SOLO en la respuesta de crearla.
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { validate } from "../../middlewares/validate";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { runAsActor } from "../../lib/actor-context";
import { createInboundKey, listInboundKeys, revokeInboundKey } from "./inbound-keys.service";

const router = Router();
router.use(requireAuth, requireRole("ADMIN", "SUPERADMIN"));
router.use((req, _res, next) => runAsActor(`Panel · ${req.user?.name?.trim() || "usuario"}`, next));

router.get(
  "/keys",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listInboundKeys(req.user!.companyId) });
  }),
);
router.post(
  "/keys",
  validate({ body: z.object({ name: z.string().trim().min(2, "Ponle un nombre").max(60) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({ success: true, data: await createInboundKey(req.user!.companyId, req.body.name) });
  }),
);
router.post(
  "/keys/:id/revoke",
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await revokeInboundKey(req.user!.companyId, String(req.params.id)) });
  }),
);

export default router;
