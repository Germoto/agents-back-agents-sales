import { Router } from "express";
import { asyncHandler } from "../../lib/async-handler";
import { requireAuth } from "../../middlewares/auth.middleware";
import { requireRole } from "../../middlewares/role.middleware";
import { validate } from "../../middlewares/validate";
import {
  createClientController,
  deleteClientController,
  getLandingSceneController,
  getNotifyConfigController,
  updateNotifyConfigController,
  getRegistrationSettingsController,
  updateRegistrationSettingsController,
  getVerticalsController,
  impersonateClientController,
  listClientsController,
  superadminLoginController,
  superadminMeController,
  updateClientController,
  updateClientStatusController,
  updateLandingSceneController,
  updateVerticalsController,
  getSalesAgentController,
  updateSalesAgentController,
  impersonateSalesAgentController,
  getPlatformMpController,
  getAiUsageController,
  updatePlatformMpController,
} from "./admin-console.controller";
import {
  clientIdParamsSchema,
  createClientSchema,
  superadminLoginSchema,
  updateClientSchema,
  updateClientStatusSchema,
  updateLandingSceneSchema,
  updateRegistrationSettingsSchema,
  updateVerticalsSchema,
  updateSalesAgentSchema,
  updatePlatformMpSchema,
} from "./admin-console.schemas";
import billingAdminRoutes from "../billing/billing-admin.routes";
import trainingAdminRoutes from "../training/training-admin.routes";
import registrationAdminRoutes from "../registration/registration-admin.routes";

const router = Router();

// Monetización SaaS (paquetes, suscripciones, vales, créditos) — hereda el
// prefijo oculto /api/control-room-7m4x. Guardas propias adentro.
router.use(billingAdminRoutes);
// Recursos de capacitación globales (Centro de ayuda) — mismas guardas propias.
router.use(trainingAdminRoutes);
// Pre-registros del landing (revisión, edición y conversión) — guardas propias.
router.use(registrationAdminRoutes);

router.post("/auth/login", validate({ body: superadminLoginSchema }), asyncHandler(superadminLoginController));
router.get("/auth/me", requireAuth, requireRole("SUPERADMIN"), asyncHandler(superadminMeController));
router.get("/clients", requireAuth, requireRole("SUPERADMIN"), asyncHandler(listClientsController));
router.post("/clients", requireAuth, requireRole("SUPERADMIN"), validate({ body: createClientSchema }), asyncHandler(createClientController));
router.put(
  "/clients/:id",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ params: clientIdParamsSchema, body: updateClientSchema }),
  asyncHandler(updateClientController),
);
router.put(
  "/clients/:id/status",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ params: clientIdParamsSchema, body: updateClientStatusSchema }),
  asyncHandler(updateClientStatusController),
);
router.delete(
  "/clients/:id",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ params: clientIdParamsSchema }),
  asyncHandler(deleteClientController),
);
router.post(
  "/clients/:id/impersonate",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ params: clientIdParamsSchema }),
  asyncHandler(impersonateClientController),
);

// Config global de plataforma: rubros habilitados para todos los clientes.
router.get("/config/verticals", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getVerticalsController));
router.put(
  "/config/verticals",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ body: updateVerticalsSchema }),
  asyncHandler(updateVerticalsController),
);

// Agente de ventas de la PLATAFORMA (chat del landing que capta tenants):
// config del tenant oculto + impersonación 1-clic para ver CRM/conversaciones.
router.get("/sales-agent", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getSalesAgentController));
router.put(
  "/sales-agent",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ body: updateSalesAgentSchema }),
  asyncHandler(updateSalesAgentController),
);
router.post(
  "/sales-agent/impersonate",
  requireAuth,
  requireRole("SUPERADMIN"),
  asyncHandler(impersonateSalesAgentController),
);

// Cobros de la plataforma con Mercado Pago (checkout de Mi plan de los tenants)
router.get("/config/mercadopago", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getPlatformMpController));
router.put(
  "/config/mercadopago",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ body: updatePlatformMpSchema }),
  asyncHandler(updatePlatformMpController),
);

// Config global de plataforma: animación 3D del landing público.
router.get("/ai-usage", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getAiUsageController));
router.get("/config/notifications", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getNotifyConfigController));
// Registro en un solo paso: activación automática al verificar el correo + IA de prueba con tope.
router.get("/config/registration", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getRegistrationSettingsController));
router.put(
  "/config/registration",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ body: updateRegistrationSettingsSchema }),
  asyncHandler(updateRegistrationSettingsController),
);
router.put("/config/notifications", requireAuth, requireRole("SUPERADMIN"), asyncHandler(updateNotifyConfigController));
router.get("/config/landing", requireAuth, requireRole("SUPERADMIN"), asyncHandler(getLandingSceneController));
router.put(
  "/config/landing",
  requireAuth,
  requireRole("SUPERADMIN"),
  validate({ body: updateLandingSceneSchema }),
  asyncHandler(updateLandingSceneController),
);

export default router;
