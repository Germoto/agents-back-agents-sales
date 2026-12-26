/** Rutas PÚBLICAS de la tienda web (/api/public/store): sin JWT, con rate limit. */

import { Router } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { validate } from "../../middlewares/validate";
import { makeRateLimiter } from "../../middlewares/rate-limit.middleware";
import { storeAgenciesQuerySchema, storeCheckoutSchema, storeCouponPreviewSchema, storeQuoteSchema, storeEventsSchema, storeVisitSchema, storeSubscribeSchema, storeOrderParamsSchema, storeOrderQuerySchema, storeReceiptBodySchema, storeSlugParamsSchema } from "./storefront.schemas";
import {
  getPublicOrderController,
  getPublicStoreController,
  storeAgenciesController,
  storeCheckoutController,
  storeCouponPreviewController,
  storeQuoteController,
  storeEventsController,
  storeCardStatusController,
  storeSongSearchController,
  storeVisitController,
  storeOgController,
  storeReceiptController,
  storeSubscribeController,
  storeUnsubController,
  tlsAskController,
} from "./storefront.controller";
import { storeOrderAccess, storeReceiptUploadMiddleware } from "./storefront-upload.middleware";

import { publicStoreLinkController, storeDraftController } from "./store-links.controller";
import { storeDraftSchema, storeLinkParamsSchema, storeLinkQuerySchema } from "./storefront.schemas";

const router = Router();

const catalogLimiter = makeRateLimiter({ windowMs: 15 * 60_000, max: 240, message: "Demasiadas solicitudes, intenta en unos minutos." });
const checkoutLimiter = makeRateLimiter({ windowMs: 15 * 60_000, max: 10, message: "Demasiados intentos de compra, intenta en unos minutos." });
const orderLimiter = makeRateLimiter({ windowMs: 5 * 60_000, max: 120, message: "Demasiadas consultas, intenta en un momento." });
const eventsLimiter = makeRateLimiter({ windowMs: 5 * 60_000, max: 120, message: "Demasiados eventos." });
const agenciesLimiter = makeRateLimiter({ windowMs: 5 * 60_000, max: 90, message: "Demasiadas búsquedas, intenta en un momento." });
// Pocos por visitante: cada uno puede terminar en un WhatsApp del negocio a ese número.
const draftLimiter = makeRateLimiter({ windowMs: 15 * 60_000, max: 6, message: "Demasiados intentos, intenta en unos minutos." });
// Buscador de canciones: pocas consultas por visitante, para que no se pueda copiar el catálogo.
const songSearchLimiter = makeRateLimiter({ windowMs: 5 * 60_000, max: 30, message: "Demasiadas búsquedas, intenta en unos minutos." });
const receiptLimiter = makeRateLimiter({ windowMs: 15 * 60_000, max: 5, message: "Demasiados comprobantes enviados, intenta en unos minutos." });

// Caddy on_demand_tls `ask`: ¿este subdominio tiene tienda activa?
router.get("/tls-ask", asyncHandler(tlsAskController));
// Preview al compartir (bots): ?host=<slug>.flowapp.pe&path=/p/<producto>
router.get("/og", catalogLimiter, asyncHandler(storeOgController));
// Baja de correos (enlace firmado en cada correo).
router.get("/unsub", orderLimiter, asyncHandler(storeUnsubController));
router.get("/order/:id", orderLimiter, validate({ params: storeOrderParamsSchema, query: storeOrderQuerySchema }), asyncHandler(getPublicOrderController));
// Comprobante Yape/Plin: el acceso (id + token) se valida ANTES de recibir el archivo.
router.post(
  "/order/:id/receipt",
  receiptLimiter,
  validate({ params: storeOrderParamsSchema, query: storeOrderQuerySchema }),
  asyncHandler(storeOrderAccess),
  storeReceiptUploadMiddleware,
  validate({ body: storeReceiptBodySchema }),
  asyncHandler(storeReceiptController),
);
// Tarjeta en el formulario: tras la verificación del banco, la tienda pregunta cómo quedó el pago.
router.post("/order/:id/card-status", orderLimiter, validate({ params: storeOrderParamsSchema, query: storeOrderQuerySchema }), asyncHandler(storeOrderAccess), asyncHandler(storeCardStatusController));
router.get("/:slug", catalogLimiter, validate({ params: storeSlugParamsSchema }), asyncHandler(getPublicStoreController));
// Buscador de agencias del checkout físico (solo las couriers que usa el negocio).
router.get("/:slug/agencies", agenciesLimiter, validate({ params: storeSlugParamsSchema, query: storeAgenciesQuerySchema }), asyncHandler(storeAgenciesController));
// «¿Está tu canción?»: nombres de archivos del producto, nunca links.
router.get("/:slug/product/:id/search", songSearchLimiter, asyncHandler(storeSongSearchController));
router.post("/:slug/events", eventsLimiter, validate({ params: storeSlugParamsSchema, body: storeEventsSchema }), asyncHandler(storeEventsController));
// Visita: de dónde llegó la persona (su anuncio). No devuelve nada útil a quien la llama.
router.post("/:slug/visit", eventsLimiter, validate({ params: storeSlugParamsSchema, body: storeVisitSchema }), asyncHandler(storeVisitController));
router.post("/:slug/subscribe", receiptLimiter, validate({ params: storeSlugParamsSchema, body: storeSubscribeSchema }), asyncHandler(storeSubscribeController));
router.post("/:slug/quote", orderLimiter, validate({ params: storeSlugParamsSchema, body: storeQuoteSchema }), asyncHandler(storeQuoteController));
router.post("/:slug/coupon", checkoutLimiter, validate({ params: storeSlugParamsSchema, body: storeCouponPreviewSchema }), asyncHandler(storeCouponPreviewController));
// Link de compra: abre la landing del producto con el descuento a la vista y aplicado en el pago.
router.get("/:slug/link/:token", catalogLimiter, validate({ params: storeLinkParamsSchema, query: storeLinkQuerySchema }), asyncHandler(publicStoreLinkController));
// El comprador escribió su celular: pedido pendiente para recuperarlo por WhatsApp si no termina.
router.post("/:slug/draft", draftLimiter, validate({ params: storeSlugParamsSchema, body: storeDraftSchema }), asyncHandler(storeDraftController));
router.post("/:slug/checkout", checkoutLimiter, validate({ params: storeSlugParamsSchema, body: storeCheckoutSchema }), asyncHandler(storeCheckoutController));

export default router;
