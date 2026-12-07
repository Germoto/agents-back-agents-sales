/**
 * Consola del superadmin: catálogo de integraciones.
 *   GET/POST   /control-room-7m4x/integration-templates
 *   PUT/DELETE /control-room-7m4x/integration-templates/:id
 *   POST/DELETE /control-room-7m4x/integration-templates/:id/logo     logo de la plantilla
 *   GET        /control-room-7m4x/integration-templates/builtin        plantillas incluidas
 *   POST       /control-room-7m4x/integration-templates/builtin/:slug/add
 *   GET/PUT    /control-room-7m4x/integration-templates/showcase       logos extra de la landing
 *   POST       /control-room-7m4x/integration-templates/showcase/logo  sube un logo y devuelve su URL
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { AppError } from "../../lib/app-error";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { validate } from "../../middlewares/validate";
import { addBuiltinTemplate, createTemplate, deleteTemplate, listBuiltinTemplates, listTemplates, setTemplateLogo, templateCreateSchema, templateUpdateSchema, updateTemplate } from "./integration-catalog.service";
import { integrationLogoUpload, logoPublicUrl, removeLogoFile } from "./integration-logo-upload";
import { getShowcaseExtras, setShowcaseExtras, showcaseExtrasSchema } from "./integration-showcase.service";

const idParams = z.object({ id: z.string().uuid() });
const router = Router();
router.use(requireAuth, requireRole("SUPERADMIN"));

const uploadedFile = (req: Request): Express.Multer.File => {
  const file = (req as Request & { file?: Express.Multer.File }).file;
  if (!file) throw new AppError("Adjunta la imagen del logo", 422);
  return file;
};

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

// --- Plantillas incluidas (rutas fijas ANTES de /:id) ---
router.get(
  "/builtin",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listBuiltinTemplates() });
  }),
);
router.post(
  "/builtin/:slug/add",
  validate({ params: z.object({ slug: z.string().trim().min(3).max(50) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await addBuiltinTemplate(String(req.params.slug)) });
  }),
);

// --- Logos extra de la landing ---
router.get(
  "/showcase",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await getShowcaseExtras() });
  }),
);
router.put(
  "/showcase",
  validate({ body: z.object({ items: showcaseExtrasSchema }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setShowcaseExtras(req.body.items) });
  }),
);
router.post(
  "/showcase/logo",
  integrationLogoUpload,
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: { logoUrl: logoPublicUrl(uploadedFile(req).filename) } });
  }),
);

router.put(
  "/:id",
  validate({ params: idParams, body: templateUpdateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateTemplate(String(req.params.id), req.body) });
  }),
);
router.post(
  "/:id/logo",
  validate({ params: idParams }),
  integrationLogoUpload,
  asyncHandler(async (req: Request, res: Response) => {
    const url = logoPublicUrl(uploadedFile(req).filename);
    try {
      const { row, previous } = await setTemplateLogo(String(req.params.id), url);
      removeLogoFile(previous);
      res.json({ success: true, data: row });
    } catch (err) {
      removeLogoFile(url);
      throw err;
    }
  }),
);
router.delete(
  "/:id/logo",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const { row, previous } = await setTemplateLogo(String(req.params.id), null);
    removeLogoFile(previous);
    res.json({ success: true, data: row });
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
