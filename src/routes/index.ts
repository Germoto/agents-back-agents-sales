import { Router } from "express";
import authRoutes from "../modules/auth/auth.routes";
import businessRoutes from "../modules/business/business.routes";
import agentConfigRoutes from "../modules/agent-config/agent-config.routes";
import whatsappConfigRoutes from "../modules/whatsapp-config/whatsapp-config.routes";
import whatsappLinesRoutes from "../modules/whatsapp-lines/lines.routes";
import whatsappGroupsRoutes from "../modules/whatsapp-groups/whatsapp-groups.routes";
import paymentConfigRoutes from "../modules/payment-config/payment-config.routes";
import productsRoutes from "../modules/products/products.routes";
import copilotRoutes from "../modules/copilot/copilot.routes";
import productFilesRoutes from "../modules/product-files/product-files.routes";
import customersRoutes from "../modules/customers/customers.routes";
import ordersRoutes from "../modules/orders/orders.routes";
import shippingRoutes from "../modules/shipping/shipping.routes";
import bookingsRoutes from "../modules/bookings/bookings.routes";
import { calendarPublicRoutes } from "../modules/bookings/calendar.routes";
import {
  bookingWidgetConfigRoutes,
  bookingWidgetPublicRoutes,
} from "../modules/bookings/booking-widget.routes";
import digitalSalesRoutes from "../modules/digital-sales/digital-sales.routes";
import streamingInventoryRoutes from "../modules/streaming-inventory/streaming-inventory.routes";
import subscriptionsRoutes from "../modules/subscriptions/subscriptions.routes";
import receiptsRoutes from "../modules/receipts/receipts.routes";
import botRoutes from "../modules/bot/bot.routes";
import agentRoutes from "../modules/agent/agent.routes";
import stickersRoutes from "../modules/stickers/stickers.routes";
import metaWebhookRoutes from "../modules/meta-webhook/meta-webhook.routes";
import webchatRoutes from "../modules/webchat/webchat.routes";
import webchatConfigRoutes from "../modules/webchat/webchat-config.routes";
import { mcpPublicRoutes, mcpConfigRoutes } from "../modules/mcp/mcp.routes";
import adCatalogRoutes from "../modules/ad-catalog/ad-catalog.routes";
import metaCapiRoutes from "../modules/meta-capi/meta-capi.routes";
import httpActionsRoutes from "../modules/http-actions/http-actions.routes";
import outgoingWebhooksRoutes from "../modules/outgoing-webhooks/outgoing-webhooks.routes";
import quickRepliesRoutes from "../modules/quick-replies/quick-replies.routes";
import crmRoutes from "../modules/crm/crm.routes";
import campaignsRoutes from "../modules/campaigns/campaigns.routes";
import flowsRoutes from "../modules/flows/flows.routes";
import dashboardRoutes from "../modules/dashboard/dashboard.routes";
import reportsRoutes from "../modules/reports/reports.routes";
import setupRoutes from "../modules/setup/setup.routes";
import adminConsoleRoutes from "../modules/admin-console/admin-console.routes";
import webhookEndpointsRoutes from "../modules/webhook-endpoints/webhook-endpoints.routes";
import webhooksRoutes from "../modules/webhooks/webhooks.routes";
import platformConfigPublicRoutes from "../modules/platform-config/platform-config.routes";
import integrationShowcasePublicRoutes from "../modules/integration-catalog/integration-showcase.public.routes";
import productLibraryPublicRoutes from "../modules/product-library/product-library.public.routes";
import billingRoutes from "../modules/billing/billing.routes";
import trainingRoutes from "../modules/training/training.routes";
import registrationRoutes from "../modules/registration/registration.routes";
import billingPublicRoutes from "../modules/billing/billing-public.routes";
import storefrontPublicRoutes from "../modules/storefront/storefront.public.routes";
import storefrontRoutes from "../modules/storefront/storefront.routes";
import downloadPublicRoutes from "../modules/product-files/download.public.routes";
import uploadLinkPublicRoutes from "../modules/product-files/upload-link.public.routes";
import secureLinksPublicRoutes from "../modules/secure-links/secure-links.public.routes";
import integrationCatalogAdminRoutes from "../modules/integration-catalog/integration-catalog.admin.routes";
import productLibraryAdminRoutes from "../modules/product-library/product-library.admin.routes";
import inboundApiRoutes from "../modules/inbound-api/inbound-api.routes";
import inboundKeysRoutes from "../modules/inbound-api/inbound-keys.routes";
import inboundHooksRoutes from "../modules/inbound-hooks/inbound-hooks.routes";
import inboundHooksPublicRoutes from "../modules/inbound-hooks/inbound-hooks.public.routes";
import { billingGuard } from "../middlewares/billing.middleware";

const router = Router();

// billingGuard: monetización SaaS. Con `module` exige que el paquete del
// tenant incluya ese módulo; sin argumentos solo bloquea ESCRITURAS cuando la
// suscripción está vencida. Empresas sin suscripción (legacy) pasan siempre.
// NO montarlo en /auth, /billing, /setup, /bot, /agent, /meta, /webhooks,
// /public/* ni /control-room-7m4x.
router.use("/auth", authRoutes);
router.use("/business", billingGuard(), businessRoutes);
router.use("/agent-config", billingGuard(), agentConfigRoutes);
// Grupos de WhatsApp (SMS Tools): va ANTES para que no lo capture el router del canal.
router.use("/whatsapp-config/groups", billingGuard(), whatsappGroupsRoutes);
router.use("/whatsapp-config", billingGuard(), whatsappConfigRoutes);
router.use("/whatsapp-lines", billingGuard(), whatsappLinesRoutes);
router.use("/payment-config", billingGuard(), paymentConfigRoutes);
router.use("/products", billingGuard(), productsRoutes);
router.use("/copilot", billingGuard(), copilotRoutes);
router.use("/product-files", billingGuard(), productFilesRoutes);
// Galería de stickers del negocio (panel de Conversaciones)
router.use("/stickers", billingGuard(), stickersRoutes);
router.use("/customers", billingGuard(), customersRoutes);
router.use("/orders", billingGuard(), ordersRoutes);
// Catálogo de agencias de courier (rubro comercial con «Envíos»)
router.use("/shipping", billingGuard(), shippingRoutes);
// Agenda de citas (rubro SERVICE): disponibilidad, citas y bloqueos
router.use("/bookings", billingGuard(), bookingsRoutes);
// Config del widget de reservas (panel). El widget público va en /public/booking.
router.use("/booking-widget", billingGuard(), bookingWidgetConfigRoutes);
router.use("/digital-sales", billingGuard(), digitalSalesRoutes);
// Inventario de credenciales/cuentas de streaming (rubro STREAMER)
router.use("/streaming-inventory", billingGuard(), streamingInventoryRoutes);
// Suscripciones/ventas con vencimiento (rubro STREAMER): seguimiento + recordatorio
router.use("/subscriptions", billingGuard(), subscriptionsRoutes);
router.use("/receipts", billingGuard(), receiptsRoutes);
router.use("/bot", botRoutes);
// Webhook inbound del agente autónomo (reemplaza n8n)
router.use("/agent", agentRoutes);
// Webhook de la API oficial de Meta WhatsApp (verificación GET + inbound/statuses
// POST firmados con X-Hub-Signature-256; tenant por metadata.phone_number_id)
router.use("/meta", metaWebhookRoutes);
// Canal web embebible: rutas públicas de los visitantes del widget (el gate de
// leads/billing se aplica adentro, como en el inbound del agente).
router.use("/webchat", webchatRoutes);
// Configuración del Chat Web desde el panel del tenant (módulo de paquete)
router.use("/webchat-config", billingGuard({ module: "WEBCHAT" }), webchatConfigRoutes);
// Configuración de la tienda web desde el panel (módulo de paquete)
router.use("/storefront", billingGuard({ module: "STOREFRONT" }), storefrontRoutes);
// Conector MCP: protocolo público (auth por token en el path — NUNCA billingGuard)
// y configuración desde el panel (activar/regenerar token).
router.use("/mcp", mcpPublicRoutes);
router.use("/mcp-config", billingGuard(), mcpConfigRoutes);
// Catálogo de anuncios (atribución CTWA): mapea ids/títulos → descripción amigable
router.use("/ad-catalog", billingGuard(), adCatalogRoutes);
// Meta Conversions API (reportar ventas al anuncio de origen)
router.use("/meta-capi-config", billingGuard(), metaCapiRoutes);
// Acciones HTTP (conexiones, acciones y su historial): flujos, entrega por API y tools del agente
router.use("/http-actions", billingGuard(), httpActionsRoutes);
// Webhooks salientes (avisos a sistemas externos): mismo criterio que Acciones HTTP.
router.use("/outgoing-webhooks", billingGuard(), outgoingWebhooksRoutes);
// Claves de la API entrante (panel).
router.use("/inbound-api", billingGuard(), inboundKeysRoutes);
router.use("/inbound-hooks", billingGuard(), inboundHooksRoutes);
// API entrante v1: la usa un sistema externo con su clave (sin JWT; el propio router valida la clave y la suscripción).
// Avisos entrantes (una URL por conexión): va ANTES de la API con clave, que exige Authorization.
router.use("/v1/avisos", inboundHooksPublicRoutes);
router.use("/v1", inboundApiRoutes);
// Respuestas rápidas del panel de conversaciones
router.use("/quick-replies", billingGuard({ module: "QUICK_REPLIES" }), quickRepliesRoutes);
// CRM kanban (tableros, etiquetas internas, valores de negocio). El embudo
// (GET /crm/funnel) es su propio módulo de paquete: se gatea como FUNNEL.
router.use(
  "/crm",
  (req, res, next) => billingGuard({ module: req.path.startsWith("/funnel") ? "FUNNEL" : "CRM" })(req, res, next),
  crmRoutes,
);
// Campañas de envío masivo (broadcast) por WhatsApp
router.use("/campaigns", billingGuard({ module: "CAMPAIGNS" }), campaignsRoutes);
// Flujos guiados de chatbot (alternativa al agente IA)
router.use("/flows", billingGuard({ module: "FLOWS" }), flowsRoutes);
// Métricas del dashboard del tenant
router.use("/dashboard", billingGuard(), dashboardRoutes);
// Reportes automáticos del dashboard (config + envío de prueba)
router.use("/reports", billingGuard({ module: "REPORTS" }), reportsRoutes);
// Estado de activación / onboarding (checklist + % de avance)
router.use("/setup", setupRoutes);
// Catálogo de integraciones (superadmin). Va antes del router general de la consola.
router.use("/control-room-7m4x/integration-templates", integrationCatalogAdminRoutes);
// Biblioteca de productos (superadmin). También antes del router general de la consola.
router.use("/control-room-7m4x/product-library", productLibraryAdminRoutes);
router.use("/control-room-7m4x", adminConsoleRoutes);
// Gestión de endpoints de webhook (CRUD para admins)
// Configuración de endpoints de webhook (módulo de paquete). El procesamiento
// INBOUND (/webhooks, HMAC) NO se gatea: los endpoints ya configurados siguen
// validando pagos aunque el plan pierda el módulo.
router.use("/webhook-endpoints", billingGuard({ module: "WEBHOOKS" }), webhookEndpointsRoutes);
// Recepción de webhooks entrantes (público, autenticado via HMAC)
router.use("/webhooks", webhooksRoutes);
// Tienda web pública por tenant (<slug>.flowapp.pe): catálogo, checkout MP y
// estado del pedido. Sin auth (rate limit propio); el gate de plan va adentro.
router.use("/public/store", storefrontPublicRoutes);
// Descarga de archivos privados de entrega con enlace firmado (sin auth; token en ?t=).
router.use("/public/dl", downloadPublicRoutes);
// Enlace temporal de subida a un producto (Copiloto/MCP; sin auth, token JWT de 30 min).
router.use("/public/upload", uploadLinkPublicRoutes);
// Enlaces seguros de un solo uso (credenciales y secretos): sin login, el token es el permiso.
router.use("/public/secure-link", secureLinksPublicRoutes);
// Config pública del landing (animación 3D elegida por el superadmin)
router.use("/public/landing", platformConfigPublicRoutes);
// Vitrina pública de integraciones (logos de la landing): sin auth y sin billingGuard.
router.use("/public/integrations", integrationShowcasePublicRoutes);
// Vitrina pública de la biblioteca de productos (landing). Sin auth ni billingGuard.
router.use("/public/product-library", productLibraryPublicRoutes);
// Billing del tenant (Mi plan, canje de vales, créditos). Debe funcionar
// también con la suscripción vencida: NUNCA montarle billingGuard.
router.use("/billing", billingRoutes);
// Paquetes públicos para la sección Precios del landing
router.use("/public/plans", billingPublicRoutes);
// Recursos de capacitación globales (Centro de ayuda del tenant). Siempre
// visibles, incluso con la suscripción vencida: NUNCA montarle billingGuard.
router.use("/training-resources", trainingRoutes);
// Widget de reservas embebido en la web del tenant (sin auth: token + dominio).
router.use("/public/booking", bookingWidgetPublicRoutes);
// Calendario: .ics/Google por cita (token de la cita) y feed suscrito del dueño (token secreto).
router.use("/public/calendar", calendarPublicRoutes);
// Pre-registro público del landing (sin auth, con rate limiting propio).
router.use("/public/registration", registrationRoutes);

export default router;
