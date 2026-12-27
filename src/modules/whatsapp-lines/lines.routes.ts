import { Router } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validate } from "../../middlewares/validate";
import { createLineController, lineHealthController, lineSettingsController, linkLineController, listLinesController, removeLineController, updateLineController } from "./lines.controller";
import { createLineSchema, lineSettingsSchema, linkLineSchema, updateLineSchema } from "./lines.schemas";

/** Líneas adicionales de WhatsApp del negocio. La línea principal sigue en /whatsapp-config. */
const router = Router();
router.use(requireAuth);
router.get("/", asyncHandler(listLinesController));
router.get("/health", asyncHandler(lineHealthController));
router.put("/settings", validate({ body: lineSettingsSchema }), asyncHandler(lineSettingsController));
router.post("/", validate({ body: createLineSchema }), asyncHandler(createLineController));
router.post("/:id/link", validate({ body: linkLineSchema }), asyncHandler(linkLineController));
router.patch("/:id", validate({ body: updateLineSchema }), asyncHandler(updateLineController));
router.delete("/:id", asyncHandler(removeLineController));

export default router;
