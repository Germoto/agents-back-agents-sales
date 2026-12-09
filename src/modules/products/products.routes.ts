import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validate } from "../../middlewares/validate";
import { createProductController, deleteProductController, getProductController, listProductsController, reorderProductsController, toggleProductActiveController, toggleProductCatalogController, updateProductController } from "./products.controller";
import { productBodySchema, productIdParamsSchema } from "./products.schemas";
import { aiSuggestBodySchema, aiSuggestProductFieldController } from "./products.ai";
import {
  analyzeImportController,
  confirmImportController,
  exportProductsController,
  importZipErrorTrap,
  importZipMiddleware,
} from "./product-transfer.controller";
import { confirmImportBodySchema } from "./product-transfer.schemas";
import { completeDelivery, completePendingDeliveries, installLibraryProduct, listLibraryForCompany, listPendingDeliveries } from "../product-library/product-library.service";
import { deleteMarketingResource, listMarketingKit } from "../product-library/product-library-resources";

const router = Router();

router.use(requireAuth);
router.get("/", asyncHandler(listProductsController));
router.post("/", validate({ body: productBodySchema }), asyncHandler(createProductController));
router.patch("/reorder", asyncHandler(reorderProductsController));
// Export/import del catálogo (ZIP con manifest + multimedia). ANTES de /:id.
router.post("/export", asyncHandler(exportProductsController));
router.post("/import", importZipMiddleware, importZipErrorTrap, asyncHandler(analyzeImportController));
router.post("/import/confirm", validate({ body: confirmImportBodySchema }), asyncHandler(confirmImportController));
// Biblioteca de productos listos (solo rubro infoproductos; se valida en el servicio). ANTES de /:id.
router.get(
  "/library",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listLibraryForCompany(req.user!.companyId) });
  }),
);
router.post(
  "/library/:id/install",
  validate({ params: z.object({ id: z.string().uuid() }), body: z.object({ cupon: z.string().trim().max(60).optional(), precioAceptado: z.number().min(0).max(100000).optional(), completo: z.boolean().optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json({ success: true, data: await installLibraryProduct(req.user!.companyId, String(req.params.id), req.user!.id, { cupon: req.body?.cupon, expectedPrice: req.body?.precioAceptado, completo: req.body?.completo === true }) });
  }),
);
// Productos importados en prueba sin la entrega. Al consultarlos se completan solos los
// que ya tienen derecho (plan pagado), por si el enganche del pago no corrió.
router.get(
  "/library/pending",
  asyncHandler(async (req: Request, res: Response) => {
    const companyId = req.user!.companyId;
    const completados = await completePendingDeliveries(companyId);
    res.json({ success: true, data: { completados, pendientes: await listPendingDeliveries(companyId) } });
  }),
);
router.post(
  "/library/installed/:id/complete",
  validate({ params: z.object({ id: z.string().uuid() }), body: z.object({ cupon: z.string().trim().max(60).optional(), precioAceptado: z.number().min(0).max(100000).optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await completeDelivery(req.user!.companyId, String(req.params.id), req.user!.id, { cupon: req.body?.cupon, expectedPrice: req.body?.precioAceptado }) });
  }),
);
// Kit de marketing: recursos extra recibidos con los productos de la biblioteca.
router.get(
  "/marketing-kit",
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await listMarketingKit(req.user!.companyId) });
  }),
);
router.delete(
  "/marketing-kit/:id",
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ success: true, data: await deleteMarketingResource(req.user!.companyId, String(req.params.id)) });
  }),
);
router.post("/ai-suggest", validate({ body: aiSuggestBodySchema }), asyncHandler(aiSuggestProductFieldController));
router.get("/:id", validate({ params: productIdParamsSchema }), asyncHandler(getProductController));
router.put("/:id", validate({ params: productIdParamsSchema, body: productBodySchema }), asyncHandler(updateProductController));
router.patch("/:id/toggle-active", validate({ params: productIdParamsSchema }), asyncHandler(toggleProductActiveController));
router.patch("/:id/toggle-catalog", validate({ params: productIdParamsSchema }), asyncHandler(toggleProductCatalogController));
router.delete("/:id", validate({ params: productIdParamsSchema }), asyncHandler(deleteProductController));

export default router;
