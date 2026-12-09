/**
 * Consola del superadmin: biblioteca de productos.
 *   GET    /control-room-7m4x/product-library                       lista
 *   GET    /control-room-7m4x/product-library/sources               negocios de infoproductos
 *   GET    /control-room-7m4x/product-library/sources/:companyId    productos de ese negocio
 *   POST   /control-room-7m4x/product-library/from-company          copia productos a la biblioteca
 *   PUT    /control-room-7m4x/product-library/:id                   vitrina, publicar/ocultar, orden
 *   POST   /control-room-7m4x/product-library/:id/refresh           vuelve a copiar desde el original
 *   POST|DELETE /control-room-7m4x/product-library/:id/cover        portada
 *   DELETE /control-room-7m4x/product-library/:id                   quitar de la biblioteca
 *   GET|POST /control-room-7m4x/product-library/:id/resources       recursos extra (copy o enlace)
 *   POST   /control-room-7m4x/product-library/:id/resources/file    recurso extra subido
 *   PUT|DELETE /control-room-7m4x/product-library/resources/:rid    editar o quitar un recurso
 */
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { AppError } from "../../lib/app-error";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { validate } from "../../middlewares/validate";
import { heldFilesSchema, setLibraryHeldFiles, addFromCompany, addFromCompanySchema, deleteLibraryProduct, libraryUpdateSchema, listLibraryAdmin, listSourceCompanies, listLibraryCompanies, listSourceProducts, refreshLibraryProduct, setLibraryVisibility, visibilitySchema, setLibraryCover, updateLibraryProduct } from "./product-library.service";
import { createLibraryFileResource, createLibraryResource, deleteLibraryResource, libraryResourceUpload, listLibraryResources, resourceCreateSchema, resourceUpdateSchema, updateLibraryResource } from "./product-library-resources";
import { commerceSchema, grantLibraryProduct, listLibraryEntitlements, listPlansForLibrary, setLibraryCommerce } from "./product-library-commerce";
import { coverPublicUrl, libraryCoverUpload, optimizeCover, removeCoverFile } from "./product-library-upload";

const idParams = z.object({ id: z.string().uuid() });
const companyParams = z.object({ companyId: z.string().uuid() });
const router = Router();
router.use(requireAuth, requireRole("SUPERADMIN"));

router.get(
  "/",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listLibraryAdmin() });
  }),
);
// Rutas fijas ANTES de /:id.
router.get(
  "/sources",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listSourceCompanies() });
  }),
);
router.get(
  "/sources/:companyId",
  validate({ params: companyParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listSourceProducts(String(req.params.companyId)) });
  }),
);
router.get(
  "/companies",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listLibraryCompanies() });
  }),
);
router.get(
  "/plans",
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listPlansForLibrary() });
  }),
);
router.post(
  "/from-company",
  validate({ body: addFromCompanySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await addFromCompany(req.body) });
  }),
);
const ridParams = z.object({ rid: z.string().uuid() });
// Recursos extra. Las rutas /resources/:rid van ANTES de /:id.
router.put(
  "/resources/:rid",
  validate({ params: ridParams, body: resourceUpdateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateLibraryResource(String(req.params.rid), req.body) });
  }),
);
router.delete(
  "/resources/:rid",
  validate({ params: ridParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteLibraryResource(String(req.params.rid)) });
  }),
);
router.get(
  "/:id/resources",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listLibraryResources(String(req.params.id)) });
  }),
);
router.post(
  "/:id/resources",
  validate({ params: idParams, body: resourceCreateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await createLibraryResource(String(req.params.id), req.body) });
  }),
);
router.post(
  "/:id/resources/file",
  validate({ params: idParams }),
  libraryResourceUpload,
  asyncHandler(async (req: Request, res: Response) => {
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file) throw new AppError("Adjunta el archivo", 422);
    res.status(201).json({ success: true, data: await createLibraryFileResource(String(req.params.id), file, String(req.body?.title ?? "")) });
  }),
);
router.put(
  "/:id",
  validate({ params: idParams, body: libraryUpdateSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await updateLibraryProduct(String(req.params.id), req.body) });
  }),
);
router.put(
  "/:id/visibility",
  validate({ params: idParams, body: visibilitySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setLibraryVisibility(String(req.params.id), req.body) });
  }),
);
router.put(
  "/:id/commerce",
  validate({ params: idParams, body: commerceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setLibraryCommerce(String(req.params.id), req.body) });
  }),
);
// Qué archivos cuentan como «de entrega» (no se copian a una cuenta en prueba).
router.put(
  "/:id/held-files",
  validate({ params: idParams, body: heldFilesSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await setLibraryHeldFiles(String(req.params.id), req.body) });
  }),
);
router.get(
  "/:id/entitlements",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listLibraryEntitlements(String(req.params.id)) });
  }),
);
router.post(
  "/:id/grant",
  validate({ params: idParams, body: z.object({ companyId: z.string().uuid() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await grantLibraryProduct(String(req.params.id), req.body.companyId) });
  }),
);
router.post(
  "/:id/refresh",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await refreshLibraryProduct(String(req.params.id)) });
  }),
);
router.post(
  "/:id/cover",
  validate({ params: idParams }),
  libraryCoverUpload,
  asyncHandler(async (req: Request, res: Response) => {
    const file = (req as Request & { file?: Express.Multer.File }).file;
    if (!file) throw new AppError("Adjunta la imagen de la portada", 422);
    const coverUrl = coverPublicUrl(await optimizeCover(file.filename));
    try {
      removeCoverFile(await setLibraryCover(String(req.params.id), coverUrl));
    } catch (err) {
      removeCoverFile(coverUrl);
      throw err;
    }
    res.json({ success: true, data: { coverUrl } });
  }),
);
router.delete(
  "/:id/cover",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    removeCoverFile(await setLibraryCover(String(req.params.id), null));
    res.json({ success: true, data: { coverUrl: null } });
  }),
);
router.delete(
  "/:id",
  validate({ params: idParams }),
  asyncHandler(async (req: Request, res: Response) => {
    const { coverUrl } = await deleteLibraryProduct(String(req.params.id));
    removeCoverFile(coverUrl);
    res.json({ success: true, data: { success: true } });
  }),
);

export default router;
