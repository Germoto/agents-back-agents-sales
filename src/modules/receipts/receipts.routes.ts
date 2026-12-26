import { Router } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validate } from "../../middlewares/validate";
import { approveReceiptStoreOrderController, approveReceiptController, associateReceiptController, deleteReceiptController, deliverReceiptController, emailDeliveryController, getReceiptProofController, ignoreReceiptController, listReceiptsController, rejectReceiptController, resendDeliveryController } from "./receipts.controller";
import { approveStoreOrderSchema, approveReceiptSchema, associateReceiptSchema, deliverReceiptSchema, emailDeliverySchema, receiptIdParamsSchema, rejectReceiptSchema, resendDeliverySchema } from "./receipts.schemas";

const router = Router();

router.use(requireAuth);
router.get("/", asyncHandler(listReceiptsController));
// «Reenviar entrega del producto»: la entrega configurada, sin comprobante ni venta nueva.
router.post("/resend-delivery", validate({ body: resendDeliverySchema }), asyncHandler(resendDeliveryController));
router.get("/:id/proof", validate({ params: receiptIdParamsSchema }), asyncHandler(getReceiptProofController));
router.post("/:id/approve", validate({ params: receiptIdParamsSchema, body: approveReceiptSchema }), asyncHandler(approveReceiptController));
// Pago suelto que corresponde a un pedido de la tienda web: aprueba y entrega por la tienda.
router.post("/:id/approve-store-order", validate({ params: receiptIdParamsSchema, body: approveStoreOrderSchema }), asyncHandler(approveReceiptStoreOrderController));
router.post("/:id/associate", validate({ params: receiptIdParamsSchema, body: associateReceiptSchema }), asyncHandler(associateReceiptController));
router.post("/:id/deliver", validate({ params: receiptIdParamsSchema, body: deliverReceiptSchema }), asyncHandler(deliverReceiptController));
router.post("/:id/email-delivery", validate({ params: receiptIdParamsSchema, body: emailDeliverySchema }), asyncHandler(emailDeliveryController));
router.post("/:id/ignore", validate({ params: receiptIdParamsSchema }), asyncHandler(ignoreReceiptController));
router.post("/:id/reject", validate({ params: receiptIdParamsSchema, body: rejectReceiptSchema }), asyncHandler(rejectReceiptController));
router.delete("/:id", validate({ params: receiptIdParamsSchema }), asyncHandler(deleteReceiptController));

export default router;
