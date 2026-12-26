/** Rutas del PANEL para configurar la tienda web (/api/storefront). */

import { Router } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { validate } from "../../middlewares/validate";
import { approveStoreOrderSchema, campaignAudiencePreviewSchema, campaignIdParamsSchema, campaignStartSchema, campaignTestSchema, couponIdParamsSchema, createCampaignSchema, createCouponSchema, emailContactsQuerySchema, rejectStoreOrderSchema, storeEmailTestSchema, storeEmailsQuerySchema, updateCampaignSchema, updateCouponSchema, storeMetricsQuerySchema, storeOrderParamsSchema, storeOrdersQuerySchema, updateStorefrontConfigSchema } from "./storefront.schemas";
import {
  approveStoreOrderController,
  customerJourneyController,
  songIndexController,
  deleteStoreOrderController,
  cancelCampaignController,
  campaignTestController,
  createCampaignController,
  deleteCampaignController,
  duplicateCampaignController,
  emailContactsController,
  emailTagsController,
  getCampaignController,
  listCampaignsController,
  previewAudienceController,
  startCampaignController,
  updateCampaignController,
  createCouponController,
  deleteCouponController,
  listCouponsController,
  listStoreEmailsController,
  storeEmailTestController,
  updateCouponController,
  getStorefrontConfigController,
  listStoreOrdersController,
  rejectStoreOrderController,
  storeMetricsController,
  updateStorefrontConfigController,
} from "./storefront.controller";

import {
  createLinkTemplateController, createStoreLinkController, deleteLinkTemplateController, getWhatsappRecoveryController,
  listLinkTemplatesController, listStoreLinksController, storeLinkMetricsController, updateLinkTemplateController,
  updateStoreLinkController, updateWhatsappRecoveryController,
} from "./store-links.controller";
import {
  createStoreLinkSchema, listStoreLinksQuerySchema, storeLinkIdParamsSchema, storeLinkTemplateSchema, storeRangeQuerySchema,
  updateStoreLinkSchema, whatsappRecoverySchema,
} from "./storefront.schemas";

const router = Router();

router.use(requireAuth);
router.get("/config", asyncHandler(getStorefrontConfigController));
router.put("/config", validate({ body: updateStorefrontConfigSchema }), asyncHandler(updateStorefrontConfigController));
// Correos automáticos: historial y prueba
router.get("/emails", validate({ query: storeEmailsQuerySchema }), asyncHandler(listStoreEmailsController));
router.post("/emails/test", validate({ body: storeEmailTestSchema }), asyncHandler(storeEmailTestController));
// Campañas de correo (promociones)
router.get("/email-campaigns", asyncHandler(listCampaignsController));
router.post("/email-campaigns", validate({ body: createCampaignSchema }), asyncHandler(createCampaignController));
router.post("/email-campaigns/preview-audience", validate({ body: campaignAudiencePreviewSchema }), asyncHandler(previewAudienceController));
router.get("/email-campaigns/contacts", validate({ query: emailContactsQuerySchema }), asyncHandler(emailContactsController));
router.get("/email-campaigns/tags", asyncHandler(emailTagsController));
router.get("/email-campaigns/:id", validate({ params: campaignIdParamsSchema }), asyncHandler(getCampaignController));
router.put("/email-campaigns/:id", validate({ params: campaignIdParamsSchema, body: updateCampaignSchema }), asyncHandler(updateCampaignController));
router.delete("/email-campaigns/:id", validate({ params: campaignIdParamsSchema }), asyncHandler(deleteCampaignController));
router.post("/email-campaigns/:id/duplicate", validate({ params: campaignIdParamsSchema }), asyncHandler(duplicateCampaignController));
router.post("/email-campaigns/:id/test", validate({ params: campaignIdParamsSchema, body: campaignTestSchema }), asyncHandler(campaignTestController));
router.post("/email-campaigns/:id/start", validate({ params: campaignIdParamsSchema, body: campaignStartSchema }), asyncHandler(startCampaignController));
router.post("/email-campaigns/:id/cancel", validate({ params: campaignIdParamsSchema }), asyncHandler(cancelCampaignController));
router.get("/metrics", validate({ query: storeMetricsQuerySchema }), asyncHandler(storeMetricsController));
// Buscador de canciones de un producto: estado del índice y «Reindexar ahora».
router.get("/products/:id/song-index", validate({ params: campaignIdParamsSchema }), asyncHandler(songIndexController));
router.post("/products/:id/song-index", validate({ params: campaignIdParamsSchema }), asyncHandler(songIndexController));
// Recorrido de un cliente en la tienda (pestaña «Tienda» de su ficha).
router.get("/customers/:id/journey", validate({ params: campaignIdParamsSchema }), asyncHandler(customerJourneyController));
router.get("/orders", validate({ query: storeOrdersQuerySchema }), asyncHandler(listStoreOrdersController));
// Pedidos Yape/Plin: aprobar (crea el comprobante y entrega) o rechazar.
router.post("/orders/:id/approve", validate({ params: storeOrderParamsSchema, body: approveStoreOrderSchema }), asyncHandler(approveStoreOrderController));
router.post("/orders/:id/reject", validate({ params: storeOrderParamsSchema, body: rejectStoreOrderSchema }), asyncHandler(rejectStoreOrderController));
router.delete("/orders/:id", validate({ params: storeOrderParamsSchema }), asyncHandler(deleteStoreOrderController));

// Cupones de descuento
router.get("/coupons", asyncHandler(listCouponsController));
router.post("/coupons", validate({ body: createCouponSchema }), asyncHandler(createCouponController));
router.put("/coupons/:id", validate({ params: couponIdParamsSchema, body: updateCouponSchema }), asyncHandler(updateCouponController));
router.delete("/coupons/:id", validate({ params: couponIdParamsSchema }), asyncHandler(deleteCouponController));

// Links de compra directa (producto en el carrito y descuento aplicado) y sus plantillas.
router.get("/links", validate({ query: listStoreLinksQuerySchema }), asyncHandler(listStoreLinksController));
router.post("/links", validate({ body: createStoreLinkSchema }), asyncHandler(createStoreLinkController));
router.patch("/links/:id", validate({ params: storeLinkIdParamsSchema, body: updateStoreLinkSchema }), asyncHandler(updateStoreLinkController));
router.get("/link-metrics", validate({ query: storeRangeQuerySchema }), asyncHandler(storeLinkMetricsController));
router.get("/link-templates", asyncHandler(listLinkTemplatesController));
router.post("/link-templates", validate({ body: storeLinkTemplateSchema }), asyncHandler(createLinkTemplateController));
router.put("/link-templates/:id", validate({ params: storeLinkIdParamsSchema, body: storeLinkTemplateSchema }), asyncHandler(updateLinkTemplateController));
router.delete("/link-templates/:id", validate({ params: storeLinkIdParamsSchema }), asyncHandler(deleteLinkTemplateController));

// Recuperación de carrito por WhatsApp (configuración y resultados).
router.get("/whatsapp-recovery", validate({ query: storeRangeQuerySchema }), asyncHandler(getWhatsappRecoveryController));
router.put("/whatsapp-recovery", validate({ body: whatsappRecoverySchema }), asyncHandler(updateWhatsappRecoveryController));

export default router;
