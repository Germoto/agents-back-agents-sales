/**
 * Consola del superadmin: catálogo de integraciones.
 *   GET/POST   /control-room-7m4x/integration-templates
 *   PUT/DELETE /control-room-7m4x/integration-templates/:id
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { validate } from "../../middlewares/validate";
import { createTemplate, deleteTemplate, listTemplates, templateCreateSchema, templateUpdateSchema, updateTemplate } from "./integration-catalog.service";

const idParams = z.object({ id: z.string().uuid() });
const router = Router();
router.use(requireAuth, requireRole("SUPERADMIN"));

router.get(
  "/",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listTemplates() });
  }),
);
router.post(
  "/",
  validate({ body: templateCreateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await createTemplate(req.body) });
  }),
);
router.put(
  "/:id",
  validate({ params: idParams, body: templateUpdateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateTemplate(String(req.params.id), req.body) });
  }),
);
router.delete(
  "/:id",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteTemplate(String(req.params.id)) });
  }),
);

export default router;
