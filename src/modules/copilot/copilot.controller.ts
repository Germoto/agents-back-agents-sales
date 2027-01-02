/**
 * Copiloto de CONFIGURACIÓN del panel (Fase 1: productos + visión).
 *
 * Chat con la OpenAI key del TENANT donde el dueño configura su negocio
 * conversando (y enviando fotos de su carta/lista de precios). El modelo lee,
 * propone y — SOLO tras confirmación del usuario en la conversación — crea,
 * modifica o elimina productos vía los servicios existentes (validación y
 * scoping por companyId garantizados). Patrón heredado del copiloto de flujos.
 */

import crypto from "crypto";
import { consumePlatformAi, getPlatformAiQuota } from "../agent/platform-ai-quota";
import { signProductUploadToken } from "../../lib/jwt";
import { buildPlanGroup, parsePlanInput, planOptions } from "../products/product-plans";
import { createConnection as createHttpConnection, createAction as createHttpAction, listActions as listHttpActions, listConnections as listHttpConnections, releaseAgentLock as releaseHttpAgentLock, restoreRevision as restoreIntegrationRevision, listRuns as listHttpRuns, testAction as testHttpAction, updateAction as updateHttpAction, updateConnection as updateHttpConnection, rotateConnectionSignSecret as rotateHttpConnectionSignSecret } from "../http-actions/http-actions.service";
import { listRevisions as listIntegrationRevisions } from "../http-actions/integration-revisions.service";
import { previewAgentOutcome } from "../http-actions/http-action-response";
import { exportIntegration, importIntegration } from "../http-actions/integration-manifest.service";
import { runActionByOwner } from "../http-actions/http-action-manual.service";
import {
  createHook as createInboundHook,
  expectExternalSecret as expectInboundHookExternalSecret,
  listHookEvents as listInboundHookEvents,
  listHooks as listInboundHooks,
  previewHook as previewInboundHook,
  regenerateHookUrl as regenerateInboundHookUrl,
  rotateHookSecret as rotateInboundHookSecret,
  setHookRule as setInboundHookRule,
  updateHook as updateInboundHook,
  type InboundHookView,
} from "../inbound-hooks/inbound-hooks.service";
import { createSecureLink } from "../secure-links/secure-links.service";
import { createPendingInboundKey, listInboundKeys, revokeInboundKey } from "../inbound-api/inbound-keys.service";
import { installFromCatalog, listCatalog as listIntegrationCatalog, uninstallFromCatalog } from "../integration-catalog/integration-catalog.service";
import { completeDelivery, hasLibraryAccess, installLibraryProduct, listLibraryForCompany, listPendingDeliveries } from "../product-library/product-library.service";
import { listMarketingKit } from "../product-library/product-library-resources";
import { testIntegration } from "../http-actions/integration-test.service";
import {
  WEBHOOK_EVENTS as OUTGOING_WEBHOOK_EVENTS,
  createWebhook as createOutgoingWebhook,
  deleteWebhook as deleteOutgoingWebhook,
  listWebhookEvents as listOutgoingWebhookEvents,
  listWebhooks as listOutgoingWebhooks,
  resendWebhookEvent as resendOutgoingWebhookEvent,
  updateWebhook as updateOutgoingWebhook,
} from "../outgoing-webhooks/outgoing-webhooks.service";
import { getAlertConfig as getHttpAlertConfig, setAlertConfig as setHttpAlertConfig } from "../http-actions/http-alerts.service";
import { runAsActor } from "../../lib/actor-context";
import { createActionSchema as httpCreateActionSchema, updateActionSchema as httpUpdateActionSchema, updateConnectionSchema as httpUpdateConnectionSchema, createConnectionSchema as httpCreateConnectionSchema } from "../http-actions/http-actions.schemas";
import type { Request, Response } from "express";
import { env } from "../../config/env";
import { prisma } from "../../lib/prisma";
import { generateImage, saveGeneratedImage, type ImageGenSize, type ImageGenQuality } from "../../lib/image-gen";
import { symbolFor } from "../../lib/currency";
import { storagePathFromUrl, resolveOwnUpload } from "../../lib/uploads";
import { AppError } from "../../lib/app-error";
import { deliveryDriveRefs, driveSearchEnabled, describeEntry, driveViewLink, driveFileKind, DRIVE_ATTACH_MAX_BYTES, DriveAccessError } from "../../lib/google-drive";
import { searchProductDrive, browseProductFolder, pickSample } from "../drive/drive-search";
import { indexSummary, ensureIndexNow } from "../drive/drive-index.service";
import { chatCompletion, chatCompletionStream, type ChatMessage, type ContentPart, type ToolDefinition } from "../../lib/openai";
import { productBodySchema } from "../products/products.schemas";
import { matchProductFile } from "../../lib/product";
import { createProduct, updateProduct, deleteProduct, getProduct } from "../products/products.service";
import { updateBusinessProfile, type DeliveryConfigInput } from "../business/business.service";
import { upsertAgentConfig, updateAgentReminders } from "../agent-config/agent-config.service";
import { upsertPaymentConfig, updateMercadoPagoConfig } from "../payment-config/payment-config.service";
import {
  DEFAULT_ADVANCE_CHARGE_MESSAGE,
  DEFAULT_CHARGE_MESSAGE,
  DEFAULT_RECEIPT_REVIEW_MESSAGE,
  DEFAULT_AWAY_MESSAGE,
  AWAY_MESSAGE_MAX,
  awayModeActive,
  RECEIPT_REVIEW_MESSAGE_MAX,
  DEFAULT_MP_LINK_MESSAGE,
  MP_LINK_MESSAGE_MAX,
  chargeTemplateError,
} from "../agent/payment-methods";
import {
  createCrm,
  updateCrm,
  deleteCrm,
  createColumn,
  updateColumn,
  deleteColumn,
  reorderColumns,
  createTag,
  updateTag,
  deleteTag,
  applyCrmAndTagActions,
} from "../crm/crm.service";
import { updateWebchatConfig } from "../webchat/webchat.service";
import { followupConfigSchema } from "../agent-config/agent-config.schemas";
import {
  listQuickReplies,
  createQuickReply,
  updateQuickReply,
  deleteQuickReply,
  listCategories,
  createCategory,
} from "../quick-replies/quick-replies.service";
import { upsertQuickReplySchema } from "../quick-replies/quick-replies.schemas";
import { getBillingMe } from "../billing/billing.service";
import { getLivePlansPromptSection } from "../admin-console/sales-agent.service";
import { getDashboardStats } from "../dashboard/dashboard.service";
import { clearSpecialPrice, noteAdvisorMessage, setSpecialPrice, specialPriceView } from "../agent/advisor-offer";
import { resolvePriceDeal } from "../agent/agreed-price";
import { updateAwayMode } from "../payment-config/payment-config.service";
import type { ConversationState } from "../agent/conversation.service";
import { approveReceipt, associateReceiptProduct, ignoreReceipt, listReceipts, rejectReceipt } from "../receipts/receipts.service";
import { paymentCandidatesFor } from "../orders/payment-target";
import { getOrderDetail, listOrders, registerOrderPayment, updateOrderShipping, updateOrderStatus } from "../orders/orders.service";
import type { PaymentKind } from "../orders/order-money";
import { searchAgencies } from "../shipping/agency-search";
import { agencyCatalogStatus } from "../shipping/courier-sync.service";
import { getShippingConfig, patchShippingConfig } from "../shipping/shipping.service";
import { createNote, deleteCustomer, getCustomer, listNotes, updateCustomer, removeCustomerFlowVars } from "../customers/customers.service";
import { listCrmStructure } from "../crm/crm.service";
import { crmToolConfigSchema, groupToolConfigSchema, priceDealConfigSchema, stickerToolConfigSchema, voiceToolConfigSchema } from "../agent-config/agent-config.schemas";
import { loadVoiceApiKey } from "../agent-config/agent-config.service";
import { listVoices, VoiceError } from "../voice/voice-tts";
import { listStickers } from "../stickers/stickers.service";
import {
  cancelPending as cancelGroupPending,
  enqueueGroupAdd,
  listAvailableGroups,
  listMembers as listGroupMembers,
  listSavedGroups,
  refreshInvited,
  removeGroup,
  resumeGroup,
  retryMembers as retryGroupMembers,
  saveGroup,
  setBuyersGroup,
  saveGroupPacing,
  saveInviteMessage,
  saveInviteLink,
  type GroupPacing,
  INVITE_MESSAGE_MAX,
  loadGroupPacing,
  DEFAULT_GROUP_PACING,
  GROUP_PACING_LIMITS,
  GROUP_NEAR_FULL,
} from "../whatsapp-groups/whatsapp-groups.service";
import { getCallSettings, setCallRejection } from "../whatsapp-config/whatsapp-config.service";
import { waGroupsByCustomer } from "../whatsapp-groups/customer-groups";
import {
  getGroupDetail,
  listGroupMessages,
  removeParticipants,
  sendGroupMessage,
  setGroupChat,
} from "../whatsapp-groups/whatsapp-group-chat.service";
import {
  transcribeConversationMessage,
  listConversations,
  listConversationMessages,
  setConversationPinned,
  setCustomerOptOut,
  sendHumanReply,
  sendHumanMedia,
  setBotPaused,
  setHumanReason,
  reactToMessage,
  scheduleManualReminder,
  startConversation,
  resetConversation,
} from "../agent/conversation.service";
import { loadWhatsappSender, mediaKindFor } from "../agent/outbound";
import { checkManualSendGate, COPILOT_SOURCE } from "../agent/manual-send-gate";
import { sendQuickReply } from "../quick-replies/quick-replies.service";
import { deliverApprovedReceipt, resendProductDelivery } from "../receipts/receipt-delivery";
import { publicStoreUrlIfLive } from "../storefront/storefront-public-url";
import { createStoreLinkForPanel, deleteLinkTemplate, listLinkTemplates, listStoreLinks, normalizeTemplateCode, saveLinkTemplate, setStoreLinkActive, storeLinkMetrics } from "../storefront/store-links.service";
import { sanitizeWhatsappRecovery, webCartRecoveryMetrics } from "../storefront/store-recovery.service";
import { rangeOf, saveWhatsappRecovery } from "../storefront/store-links.controller";
import { CANCEL_REASON, cancelPendingReminders } from "../scheduler/scheduler.service";
import { Prisma, ScheduledMessageType } from "@prisma/client";
import { createBooking, createScheduleBlock, deleteScheduleBlock, listBookings, listScheduleBlocks, rescheduleBooking, updateBookingStatus } from "../bookings/bookings.service";
import type { OrderStatus, ServiceBookingStatus } from "@prisma/client";
import { listCampaigns, getCampaign, listRecipients, createCampaign, updateCampaign, deleteCampaign, startCampaign, pauseCampaign, resumeCampaign, cancelCampaign, testCampaign, buildExclusionSets, filterAudience, campaignLinesPreview } from "../campaigns/campaigns.service";
import { audienceLineSplit, describeLineSplit } from "../campaigns/campaign-lines";
import type { CampaignAction } from "../campaigns/campaigns.types";
import { listResourceLibrary, type ResourceType as LibraryResourceType } from "../products/resource-library";
import { parseSendConfig, DEFAULT_SEND_CONFIG, AUTO_PAUSE_AFTER_FAILURES, type CampaignSendConfig, type CampaignMessageItem } from "../campaigns/campaigns.types";
import { createSubscription, listSubscriptions, markCancelled, markRenewed } from "../subscriptions/subscriptions.service";
import { createCredentials, credentialStats, deleteCredential, listCredentials, updateCredential } from "../streaming-inventory/streaming-inventory.service";
import { getReportConfig, sendReport, updateReportConfig } from "../reports/reports.service";
import { createFlow, getFlow, listFlows, toggleFlow, updateFlow } from "../flows/flows.service";
import { AUTHORING_HINTS, AUTHORING_EXAMPLE, HARD_RULES, NODE_DOCS, buildBusinessContext, describeFlow, describeTrigger, normalizeFlowDraft } from "../flows/flow-authoring";
import { getEntitlements } from "../billing/entitlements";
import type { FlowEdge, FlowNode, FlowTrigger } from "../flows/flow-types";
import { getMetaCapiConfig, listMetaEvents, updateMetaCapiConfig } from "../meta-capi/meta-capi.service";
import {
  listPendingReminders,
  listReminderHistory,
  countReminderHistory,
  cancelRemindersByIds,
  cancelRemindersByFilter,
  updateScheduledReminder,
  LISTABLE_TYPES,
} from "../scheduler/scheduler.service";
import { approveStoreOrder, createCoupon, deleteStoreOrder, getStorefrontConfig, listCoupons, songIndexOfProduct, listStoreOrders, rejectStoreOrder, storeMetrics, updateCoupon, updateStorefrontConfig } from "../storefront/storefront.service";
import { listStoreEmails } from "../storefront/storefront-email.service";
import { createCampaign as createEmailCampaign, listCampaigns as listEmailCampaigns, previewAudience as previewEmailAudience, sendCampaignTest as sendEmailCampaignTest, startCampaign as startEmailCampaign } from "../storefront/storefront-campaigns.service";
import { updateStorefrontConfigSchema } from "../storefront/storefront.schemas";
import { normalizeQuietHours, normalizePacing } from "../scheduler/quiet-hours";
import { describeSmartFollowup, normalizeSmartFollowup } from "../scheduler/smart-followup";
import { getAiReviewOverview } from "../scheduler/reminder-ai-review";
import { ScheduledMessageStatus } from "@prisma/client";
import { buildBotConfig } from "../bot/bot.service";
import { buildFichaPreview, matchLevelArg } from "../agent/agent-tools";
import { answerPendingOnce } from "../agent/agent.service";
import {
  listAdCatalog,
  createAdCatalogEntry,
  updateAdCatalogEntry,
  deleteAdCatalogEntry,
} from "../ad-catalog/ad-catalog.service";
import { prepareImageUrl, resolveAiSettings } from "../../lib/ai-providers";
import {
  addPending,
  canRetryConfirmed,
  confirmedArgs,
  describeAction,
  gateFor,
  pendingKey,
  PENDING_MAX_PER_TURN,
  takePending,
  type ConfirmCardItem,
  type CopilotPermission,
  type PendingAction,
} from "./copilot-permissions";
import { onboardingScript, onboardingSuggestions, type OnboardingStep } from "./onboarding-script";
import { getOnboarding } from "../onboarding/onboarding.service";
import { isStickerGalleryUrl, isCompanyStickerUrl, STICKER_URL_ERROR } from "../stickers/sticker-url";
import { waChannelWhere } from "../../lib/wa-channel";
import { MAIN_LINE_LABEL, channelForLineRef, chatChannelsOf, companyHasLines, listLines } from "../whatsapp-lines/lines.core";
import { lineHealthForPanel, listLinesForPanel, setLineSettings, updateLine } from "../whatsapp-lines/lines.service";
import { lineIdOfChannel } from "../../lib/wa-channel";

const MAX_ITERATIONS = 8;
const HISTORY_LIMIT = 16;

export interface CopilotAttachment {
  url: string;
  storagePath: string;
  originalName: string;
  extension: string;
  mimeType: string;
  size: number;
  type: "IMAGE" | "PDF" | "VIDEO" | "AUDIO" | "OTHER";
}

interface CopilotBody {
  messages: Array<{
    role: "user" | "assistant";
    content: string;
    attachments?: CopilotAttachment[];
    /** Legado: solo URLs para visión. */
    imageUrls?: string[];
  }>;
  /** Asistente de arranque: guion por paso. */
  mode?: "panel" | "onboarding";
  step?: OnboardingStep;
  /** Modo de permiso del chat (de fábrica: confirmar). */
  permiso?: CopilotPermission;
  /** Ids de la tarjeta de confirmación aceptados / descartados con los botones. */
  confirmar?: string[];
  cancelar?: string[];
}

/** Herramientas SOLO de interfaz (no escriben; el panel las dibuja). No se exportan al MCP. */
export const UI_ONLY_TOOLS = new Set(["proponer_productos", "proponer_formulario", "ofrecer_opciones", "mostrar_grafico"]);
/** Biblioteca de productos: solo se ofrecen a negocios del rubro infoproductos. */
export const LIBRARY_ONLY_TOOLS = new Set(["ver_biblioteca_productos", "agregar_producto_biblioteca", "completar_entrega_biblioteca", "ver_kit_marketing"]);
/** Quita las herramientas de la biblioteca si el negocio no tiene acceso. */
export async function toolsForCompany(companyId: string, tools: ToolDefinition[]): Promise<ToolDefinition[]> {
  return (await hasLibraryAccess(companyId)) ? tools : tools.filter((t) => !LIBRARY_ONLY_TOOLS.has(t.function.name));
}
/** Paso 2 del asistente: el modelo SOLO propone (la tabla del panel y «Crear N productos» hacen la creación). */
const ONBOARDING_STEP2_BLOCKED = new Set(["crear_producto", "actualizar_producto", "eliminar_producto"]);
function toolsFor(mode?: "panel" | "onboarding", step?: number): ToolDefinition[] {
  if (mode === "onboarding" && step === 2) return TOOLS.filter((t) => !ONBOARDING_STEP2_BLOCKED.has(t.function.name));
  return TOOLS;
}

/** Bloques de UI que el Copiloto puede devolver junto con el texto. */
export interface CopilotUi {
  options?: { pregunta?: string; opciones: { etiqueta: string; enviar: string }[] };
  products?: Array<Record<string, unknown>>;
  form?: Record<string, unknown>;
  /** Gráfico de barras o tarjetas de métricas dibujado por el panel (mostrar_grafico). */
  chart?: { titulo?: string; tipo: "barras" | "tarjetas"; series: { label: string; value: number; hint?: string }[] };
  /** Tarjeta de confirmación: acciones que el sistema retuvo hasta que el dueño pulse «Confirmar». */
  confirm?: { acciones: ConfirmCardItem[] };
}

/** Solo existe en el turno del panel cuando hay propuestas pendientes (no va en TOOLS ni en el MCP). */
const CONFIRM_PENDING_TOOL: ToolDefinition = {
  type: "function",
  function: {
    name: "confirmar_pendientes",
    description:
      "Ejecuta acciones PENDIENTES DE CONFIRMACIÓN propuestas en tu turno anterior, tal como se mostraron en la tarjeta. Úsala SOLO si el último mensaje del dueño las confirma con claridad ('sí', 'dale', 'confirmo'). {ids}: los ids de la lista de pendientes. No sirve para acciones propuestas en este mismo turno.",
    parameters: { type: "object", additionalProperties: false, required: ["ids"], properties: { ids: { type: "array", items: { type: "string" } } } },
  },
};

// ---------------------------------------------------------------------------
// Tools (laxas — la validación real es zod/servicios al ejecutar)
// ---------------------------------------------------------------------------
// Exportadas también para el conector MCP (mismas tools, otra puerta).
export const TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "listar_productos",
      description: "Lista los productos actuales del negocio (resumen).",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_producto",
      description: "Devuelve la ficha COMPLETA de un producto (para revisarla o antes de modificarla).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: { productId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "previsualizar_ficha",
      description:
        "Muestra EXACTAMENTE cómo el agente PRESENTA este producto al cliente en WhatsApp: la secuencia real de mensajes (texto de la ficha o mensaje fijo, multimedia de presentación, seguimientos), el modo de presentación y notas de la lógica aplicada (oferta vigente, archivos on-demand, etc.). Úsala para auditar la presentación y proponer mejoras de copy con fundamento.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: { productId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_producto",
      description:
        "Crea UN producto (una llamada por producto). Llámala SOLO después de que el usuario CONFIRME tu propuesta. `data` sigue la guía de campos del rubro del system prompt.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: {
          data: { type: "object", description: "Campos del producto según la guía del rubro (name y price obligatorios)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_producto",
      description:
        "Modifica un producto existente. `data` es PARCIAL y ADITIVO: las listas y objetos enviados (aliases, benefits, faqs, variants, attributes, verticalData...) se FUSIONAN con lo existente SIN borrar nada. Para QUITAR elementos o reescribir una lista, envía reemplazar=true con la versión FINAL completa (lee antes con ver_producto). PRESENTACIÓN también editable en data: presentationMessage (mensaje fijo de la ficha), presentationMessageMediaUrl/presentationMessageMediaType (el BANNER que viaja con la ficha como media+caption; '' lo quita), presentationFollowups [{message, mediaUrl?, mediaType?}] (mensajes adicionales de la presentación — al enviarlos REEMPLAZAN la lista completa). Verifica con previsualizar_ficha. Llámala SOLO tras la confirmación del usuario.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "data"],
        properties: {
          productId: { type: "string" },
          data: { type: "object", description: "Solo los campos a cambiar (aditivo por defecto)" },
          reemplazar: {
            type: "boolean",
            description: "true = las listas/objetos enviados REEMPLAZAN los existentes (para quitar o reescribir; envía la versión final completa)",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_producto",
      description:
        "ELIMINA un producto definitivamente. Llámala SOLO si el usuario lo pidió y CONFIRMÓ explícitamente el nombre del producto a eliminar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: { productId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "adjuntar_foto_producto",
      description:
        "Deja una imagen ADJUNTADA EN ESTA CONVERSACIÓN como foto del producto. `url` debe ser EXACTAMENTE la de un adjunto del usuario. Con principal=true queda como foto principal (la primera del catálogo/ficha). Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "url"],
        properties: {
          productId: { type: "string" },
          url: { type: "string", description: "URL exacta de la imagen adjuntada por el usuario" },
          description: { type: "string", description: "Descripción del archivo (ayuda al agente a saber cuándo enviarlo)" },
          principal: { type: "boolean", description: "true = foto principal del producto" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generar_imagen",
      description:
        "GENERA una imagen con IA (banners de oferta, fotos de producto, creativos) y la guarda en el servidor; devuelve su URL lista para adjuntar donde el usuario pida (banner de presentación, paso de recordatorio, followup, respuesta rápida, campaña o foto de producto con adjuntar_foto_producto). CUESTA DINERO al negocio (~$0.03–0.20 por imagen, con su key de OpenAI) → llámala SOLO tras confirmación. El prompt debe ser DETALLADO (estilo, colores, composición) y todo texto que deba aparecer en la imagen va LITERAL entre comillas y en el idioma correcto (ej.: el banner dice \"SOLO POR HOY S/10\"). Tras generar, muéstrale la URL al usuario para que la APRUEBE antes de adjuntarla; si algo salió mal (tildes, montos), regenera con el prompt corregido.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["prompt"],
        properties: {
          prompt: { type: "string", description: "Descripción detallada de la imagen; textos a renderizar entre comillas, literales" },
          formato: { type: "string", description: "cuadrado (default) | horizontal | vertical" },
          calidad: { type: "string", description: "normal (default) | alta (más cara y lenta)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_archivo_producto",
      description:
        "Edita la METADATA de un archivo YA SUBIDO de un producto (no sube archivos nuevos): showInPresentation (true = se adjunta al presentar la ficha; false = queda on-demand y el agente lo envía solo si el cliente lo pide), description (ayuda al agente a saber cuándo enviarlo), principal (true = primero de la ficha/catálogo), orden (posición 1-based: el orden del panel es el orden en que el agente ve y envía los archivos) y adjuntarEnCorreo (true = el archivo va ADJUNTO en el correo de entrega cuando el cliente pide recibir el acceso por email; requiere digitalDelivery.emailEnabled en el producto; si los adjuntos superan 15 MB van como links). Identifica el archivo por su URL exacta o su nombre. Verifica después con previsualizar_ficha. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "archivo"],
        properties: {
          productId: { type: "string" },
          archivo: { type: "string", description: "URL exacta o nombre (originalName) del archivo a editar" },
          showInPresentation: { type: "boolean" },
          description: { type: "string" },
          principal: { type: "boolean" },
          orden: { type: "integer", minimum: 1, description: "Nueva posición del archivo (1 = primero). Los demás conservan su orden relativo." },
          adjuntarEnCorreo: { type: "boolean", description: "true = adjuntar en el correo de entrega del producto" },
          privado: { type: "boolean", description: "true = archivo PROTEGIDO: sale de la URL pública y solo se descarga con enlace firmado de 7 días (correo, página de gracias, chat). Para archivos de entrega, no para imágenes de presentación." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_archivo_producto",
      description:
        "ELIMINA definitivamente un archivo YA SUBIDO de un producto (fila y archivo físico). Llámala SOLO si el dueño lo pidió y CONFIRMÓ el nombre del archivo. Identifica el archivo por su URL exacta o su nombre. Si el archivo se usa además como banner, mensaje adicional de presentación/entrega o en un recordatorio, la respuesta lo avisa (requiereConfirmacion) y NO borra hasta que llames de nuevo con confirmar=true. Para quitar un recurso que NO es archivo del producto (banner, seguimiento, recordatorio) usa actualizar_producto o configurar_recordatorios.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "archivo"],
        properties: {
          productId: { type: "string" },
          archivo: { type: "string", description: "URL exacta o nombre (originalName) del archivo a eliminar" },
          confirmar: { type: "boolean", description: "true = borrar aunque el archivo esté referenciado en otros lugares (el dueño ya lo confirmó)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_configuracion",
      description:
        "Devuelve la configuración ACTUAL del negocio: empresa (nombre, rubro, zona horaria, delivery, horario de atención), agente IA (prompt/estilo/reglas, sin credenciales), pagos (métodos y modo) y recordatorios (secuencias activas, horario de envío con dispersión al abrir, ritmo anti-bloqueo y tope por hora — valores EFECTIVOS, con defaults aplicados). Úsala antes de proponer cambios.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_empresa",
      description:
        "Actualiza la EMPRESA. `data` es PARCIAL (solo lo que cambia): {name?, timezone?, vertical? (SOLO si aún no hay productos), botMode? ('AI' agente IA | 'FLOW' chatbot de flujos | 'HYBRID' el flujo recibe y califica y luego responde el agente IA; HYBRID y AI requieren key de IA), currency? ('PEN' soles S/ | 'USD' dólares $ — la MONEDA del negocio: TODO el embudo la usa: fichas, carrito, cobro, validación, reportes), deliveryConfig? {cost?, time?, areas?: string[], pickupAvailable?, requiresAddress?}, businessHours? [{day (0=domingo..6=sábado), from 'HH:MM', to 'HH:MM'}], meetingUrl? (enlace FIJO de videollamada Meet/Zoom por defecto para citas online; null lo quita), firmaEnabled?, firmaText?}. OJO rubro comercial: el envío por AGENCIA (Shalom), el costo de envío que se SUMA al total, el adelanto y saldo y los avisos por estado del pedido NO van aquí: van en configurar_envios (deliveryConfig es solo texto informativo para el agente). Llámala SOLO tras la confirmación del usuario.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: { data: { type: "object", description: "Solo los campos a cambiar" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_agente",
      description:
        "Actualiza el AGENTE IA. `data` es PARCIAL: {basePrompt?, salesStyle? (cercano|profesional|directo|entusiasta|consultivo), rules?: string[] (se AGREGAN a las existentes; para quitar una usa reemplazarReglas=true con la lista final), negotiationHandoff?, driveDenialGuard? (true/false — GUARDIA «NO LO TENGO SIN BUSCAR», solo sirve en productos con carpetas de Drive en la entrega; APAGADA de fábrica: si el agente le dice al cliente que no tiene una canción, artista o género que el cliente PIDIÓ por su nombre sin haberlo buscado en ese turno, el sistema busca ese nombre en la entrega y, si aparece, descarta esa respuesta y le pide responder de nuevo; ante preguntas generales del pack (si es actual, cuánto dura, cómo llega) no actúa; cuesta una consulta corta extra a la IA solo en esos turnos; no apaga la búsqueda en Drive del agente, solo esta revisión), compartirComprasEntreLineas? (solo negocios con varias líneas de WhatsApp; false por defecto = CADA LÍNEA ES INDEPENDIENTE: quien compró por una línea es un cliente nuevo en las otras, el agente le vende normal y no se le reenvía la entrega; true = una compra vale en todas las líneas, como antes), reactivarBotTrasVentaHoras? (EL BOT VUELVE A ATENDER AL COMPRADOR: número de horas, p. ej. 24, o null = nunca, que es el valor por defecto. Tras una venta el cliente queda en la lista de atención humana y el bot no le responde; con este plazo, si vuelve a escribir cuando su última compra ya es más antigua que esas horas, el bot lo atiende otra vez y sale de la lista. No hay tarea de fondo: se revisa al llegar su mensaje. Los números sin compra registrada, puestos a mano en la lista, y los chats tomados por un asesor no se liberan. Panel: Agente IA → Bot y avisos → Atención humana), unknownHandoff? (DERIVAR SI NO SABE RESPONDER: si el cliente pregunta algo que no está configurado, el agente no inventa ni promete 'consultar': lo pasa a un asesor con motivo CONSULTA; default false), humanChatAlerts? (avisar al dueño por WhatsApp cuando un cliente escribe en un chat en atención humana, con freno anti-spam; default true), promptCache? (CACHÉ DEL TEXTO FIJO, solo con proveedor Anthropic y modelo claude-haiku-5-5: Anthropic recuerda por una hora las reglas y el catálogo y los cobra al 10 %; el agente recibe el mismo texto y si la conexión directa falla la llamada sigue por la de siempre; default false; enciéndelo solo si el dueño lo pide), catalogMode? (preguntar|resumen_humano|primeros_n), keywordMode? (detalle_y_preguntar|agregar_directo|auto), trackStock?, catalogMediaMode? (text|media|both), crmTool?, grupoTool?, stickerTool?, voiceTool?, rebajas?}. voiceTool = NOTAS DE VOZ DEL AGENTE (apagadas por defecto; voz generada con ElevenLabs): {enabled, voz (nombre de una voz de la cuenta de ElevenLabs del negocio), comoHabla (forma de hablar del dueño al mandar un audio, opcional), pronunciacion (lista 'GB = gigas', una por línea, opcional), expresividad (0-1), cuando (regla obligatoria, mín. 10 caracteres, p. ej. 'cuando el cliente envía un audio o duda antes de pagar'), velocidad (0.7 a 1.2), estabilidad (0 a 1), similitud (0 a 1), maxCaracteres (100 a 800), porDia (1 a 2000)}; es PARCIAL (lo no enviado se conserva) y null las apaga. La CLAVE de ElevenLabs y la voz clonada NO se gestionan por chat: el dueño escribe la clave en el panel (Agente IA → Voz) y clona su voz en elevenlabs.io; sin clave guardada no se puede activar ni elegir voz. rebajas = REBAJAS EN EL CHAT (apagadas por defecto): {enabled, rebajaMaximaPct (1-90, default 10)}; null las apaga. Encendidas, el agente GUARDA el precio menor que acuerda con un cliente (herramienta fijar_precio_acordado) y el cobro, el link de pago y la validación del comprobante usan ese monto. NO le da permiso de rebajar: cuánto y cuándo rebajar va en basePrompt/rules. Piso: nunca guarda menos que la oferta más baja de los recordatorios del producto; si el producto no tiene ofertas, la rebaja máxima es rebajaMaximaPct del precio vigente. Bajo el piso no se guarda y se avisa al dueño. stickerTool = HERRAMIENTA DE STICKERS DEL AGENTE (apagada por defecto): {enabled, stickers: [{sticker (URL de un sticker de la galería: listar_recursos tipo STICKER), cuando}] (máx. 12)}; null la apaga. Cada sticker necesita su regla 'cuando' (mín. 10 caracteres, p. ej. 'cuando el cliente agradece o se despide'); el agente envía como máximo UN sticker por turno, además de su texto, y solo de esa lista. grupoTool = HERRAMIENTA DE GRUPOS DE WHATSAPP DEL AGENTE (apagada por defecto; solo actúa con SMS Tools): {enabled, grupos: [{grupo (nombre de un grupo guardado, ver_grupos_whatsapp), cuando}] (máx. 5), avisarDueno? (default true)}; null la apaga. Cada grupo necesita su regla 'cuando' (mín. 10 caracteres, p. ej. 'Comunidad VIP: cuando el cliente pide entrar al grupo de novedades'); el agente agrega como máximo una vez por turno y solo a esos grupos. Para agregar SIEMPRE al comprar o al presentar un producto no hace falta esta tool: usa grupoWhatsapp del producto. crmTool = HERRAMIENTA DE CRM DEL AGENTE (apagada por defecto): {enabled, tablero (nombre), columnas: [{columna, cuando}], etiquetas: [{etiqueta, cuando}], quitarEtiquetas: [nombres], soloAvanzar? (default true), maxPorTurno? (1-3, default 1), avisarDueno? (default true)}; null la apaga. CADA columna/etiqueta permitida necesita su regla 'cuando' (mín. 10 caracteres, p. ej. 'Propuesta enviada: cuando el cliente pide la cotización por escrito'): sin ella se rechaza. Recomienda dejar las columnas de entrada al flujo/anuncio y las de pago a la validación de comprobantes. NUNCA gestiona la API key, el proveedor ni el modelo. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: {
          data: { type: "object", description: "Solo los campos a cambiar" },
          reemplazarReglas: { type: "boolean", description: "true = rules enviadas REEMPLAZAN todas las existentes" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_crm",
      description: "Devuelve los tableros CRM actuales (con sus columnas) y las etiquetas del negocio.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_crm",
      description:
        "Crea un tablero CRM con sus columnas (embudo). Llámala SOLO tras la confirmación del usuario. Ej: nombre 'Ventas' con columnas ['Nuevos','Interesados','Pagados'].",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["name", "columns"],
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          color: { type: "string", description: "Hex, ej. #6366f1 (opcional)" },
          columns: { type: "array", items: { type: "string" }, description: "Nombres de las columnas en orden" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_columna",
      description: "Agrega una columna a un tablero CRM existente (usa ver_crm para el crmId).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId", "name"],
        properties: { crmId: { type: "string" }, name: { type: "string" }, color: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_etiqueta",
      description: "Crea una etiqueta de clientes (ej. 'VIP', 'Mayorista').",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: { name: { type: "string" }, color: { type: "string", description: "Hex, default #6366f1" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_crm",
      description: "Renombra un tablero CRM o cambia su descripción/color (parcial: solo lo que envíes).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId"],
        properties: {
          crmId: { type: "string" },
          name: { type: "string" },
          description: { type: "string" },
          color: { type: "string", description: "Hex" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_crm",
      description:
        "ELIMINA un tablero CRM completo (los clientes no se borran, pero pierden su posición en ese embudo). SOLO tras confirmación explícita del nombre del tablero.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId"],
        properties: { crmId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_columna",
      description: "Renombra una columna del CRM o cambia su color (parcial).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId", "columnId"],
        properties: {
          crmId: { type: "string" },
          columnId: { type: "string" },
          name: { type: "string" },
          color: { type: "string", description: "Hex" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_columna",
      description:
        "ELIMINA una columna del CRM. Los clientes que estaban en ella VUELVEN al Inbox (avísalo al proponer). SOLO tras confirmación explícita.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId", "columnId"],
        properties: { crmId: { type: "string" }, columnId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reordenar_columnas",
      description: "Reordena las columnas de un tablero. Pasa TODOS los columnIds en el orden final deseado.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["crmId", "columnIds"],
        properties: {
          crmId: { type: "string" },
          columnIds: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_etiqueta",
      description: "Renombra una etiqueta o cambia su color (parcial).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tagId"],
        properties: { tagId: { type: "string" }, name: { type: "string" }, color: { type: "string", description: "Hex" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_etiqueta",
      description:
        "ELIMINA una etiqueta (se desasigna de todos los clientes que la tenían — avísalo). SOLO tras confirmación explícita.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tagId"],
        properties: { tagId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_respuestas_rapidas",
      description: "Lista las respuestas rápidas del asesor (id, título, /comando, categoría, nº de mensajes) y sus categorías.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_respuesta_rapida",
      description:
        "Crea una RESPUESTA RÁPIDA (atajo que el asesor humano envía con un clic o escribiendo /comando en Conversaciones; el bot NO las envía solo). messages es la secuencia (1-10): texto {type:'text', text} o multimedia {type:'image'|'video'|'audio'|'document'|'sticker', mediaUrl (puede ser un adjunto de esta conversación), text? como caption}. acciones (opcional) = lo que pasa con el CLIENTE al enviarla: {tablero (nombre del tablero del CRM), columna (nombre de la columna a la que se mueve), agregarEtiquetas: string[] (nombres), quitarEtiquetas: string[], marcarEntregado (true = si el chat tiene comprobante pendiente, el panel ofrece marcar la venta como entregada), presentaProducto (nombre del producto que esta respuesta presenta: el bot lo toma como ya presentado)}. Los nombres deben existir (ver_crm / listar_productos); si no, la tool falla sin crear nada. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["title", "messages"],
        properties: {
          title: { type: "string" },
          command: { type: "string", description: "Atajo, ej. '/gracias' (opcional, único por negocio)" },
          category: { type: "string", description: "Nombre de la categoría (se crea si no existe)" },
          messages: { type: "array", items: { type: "object" }, description: "Secuencia de mensajes" },
          acciones: { type: "object", description: "{tablero?, columna?, agregarEtiquetas?, quitarEtiquetas?, marcarEntregado?, presentaProducto?} por NOMBRES" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_respuesta_rapida",
      description:
        "Modifica una respuesta rápida. `data` es PARCIAL: {title?, command?, category?, messages?, acciones?}. Los messages enviados se AGREGAN al final de la secuencia; para reescribirla o quitar mensajes usa reemplazarMensajes=true con la secuencia final completa. acciones se fusiona campo a campo: {tablero, columna, agregarEtiquetas, quitarEtiquetas, marcarEntregado, presentaProducto} por NOMBRES; un campo en null lo quita (tablero: null quita el movimiento de CRM; agregarEtiquetas: null quita todas). Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["quickReplyId", "data"],
        properties: {
          quickReplyId: { type: "string" },
          data: { type: "object", description: "Solo los campos a cambiar" },
          reemplazarMensajes: { type: "boolean", description: "true = messages enviados REEMPLAZAN la secuencia completa" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_respuesta_rapida",
      description: "ELIMINA una respuesta rápida. SOLO tras confirmación explícita del título/comando.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["quickReplyId"],
        properties: { quickReplyId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "gestionar_cliente_crm",
      description:
        "Mueve un CLIENTE a una columna del CRM, le asigna/quita etiquetas y/o le quita respuestas del chatbot de flujos (📝 en su tarjeta). Identifica al cliente por su teléfono. La respuesta incluye `gruposWhatsapp` (grupos en los que está: AGREGADO, YA_ESTABA o INVITADO), los mismos que el panel muestra con 👥 en su tarjeta. Usa ver_crm para los ids de tablero/columna y los NOMBRES exactos de etiquetas.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: {
          phone: { type: "string", description: "Teléfono del cliente (como aparece en Conversaciones/CRM)" },
          crmId: { type: "string" },
          columnId: { type: "string" },
          addTagNames: { type: "array", items: { type: "string" }, description: "Etiquetas EXISTENTES a asignar (por nombre)" },
          removeTagNames: { type: "array", items: { type: "string" }, description: "Etiquetas a quitar (por nombre)" },
          quitarRespuestasFlujo: {
            type: "array",
            items: { type: "string" },
            description: "Claves de respuestas del chatbot a borrar de la ficha (las ves en ver_crm / leer_conversacion → respuestasDelFlujo); [\"*\"] = todas. El agente dejará de darlas por conocidas y las volverá a preguntar. Solo tras confirmación.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_chat_web",
      description:
        "Actualiza el CHAT WEB embebible. `data` es PARCIAL: {enabled?, welcomeMessage?, accentColor? (hex), allowedOrigins?: string[] (los dominios enviados se AGREGAN a los existentes; para quitar uno usa reemplazarDominios=true con la lista final)}. El token del widget NO se gestiona por chat. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: {
          data: { type: "object", description: "Solo los campos a cambiar" },
          reemplazarDominios: { type: "boolean", description: "true = allowedOrigins enviados REEMPLAZAN la lista completa" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_tienda",
      description:
        "TIENDA WEB pública del negocio (<slug>.flowapp.pe): devuelve si está activa, su URL, el checklist de requisitos (identificador/slug válido, módulos del plan, Mercado Pago configurado, Yape/Plin disponible = métodos manuales de Pagos + opción de la tienda, productos elegibles = digitales con entrega por correo activa, productos que faltan por habilitar), el `tipo` de tienda (DIGITAL = infoproductos con entrega por correo; PHYSICAL = tienda de PRODUCTOS FÍSICOS del rubro comercial, con envío y pedido real en Pedidos), la configuración visual, los últimos pedidos web con su estado (PENDIENTE/EN_REVISION/PAGADO/ENTREGADO/FALLIDO/CONFIRMADO), las MÉTRICAS (7/30/90 días con `dias`; visitas únicas, vistas de producto, carrito, checkouts, clics a WhatsApp, compras, ingresos, conversión % y tabla por producto) y los pedidos EN_REVISION (comprobante Yape/Plin subido sin validación automática: incluye id, comprador, monto, nombre del pagador, lo que la visión leyó y la URL del comprobante). TIENDA FÍSICA (tipo PHYSICAL): los elegibles son productos físicos activos con precio simple; el checklist suma `envio` (si «Envíos» está encendido, qué tipos de entrega salen en la web y por qué no los demás, costo y cobro de cada uno, contra entrega en la web, si controla stock), productosSinFoto y productosSinPrecioSimple; `config.physical` trae sus ajustes; cada pedido trae `monto` (lo que se paga en la web: total o adelanto), `total`, `entrega` y `pedido` {codigo, estado, pagado, saldo} = el PEDIDO REAL de Pedidos que nace al confirmarse el pago; CONFIRMADO = pedido contra entrega registrado sin pago en línea; PENDIENTE = checkout sin pagar que todavía no existe en Pedidos; en métricas, `cobrado` es lo pagado en la web y `porCobrar` el saldo de esos pedidos. Úsala antes de proponer cambios, cuando pregunten por ventas de la tienda o antes de aprobar/rechazar un pedido.",
      parameters: { type: "object", additionalProperties: false, properties: { pedidos: { type: "number", description: "cuántos pedidos recientes incluir (default 10, máx 50)" }, dias: { type: "number", description: "periodo de las métricas hacia atrás (default 30, máx 365); se ignora si mandas desde/hasta" }, desde: { type: "string", description: "YYYY-MM-DD (zona horaria del negocio)" }, hasta: { type: "string", description: "YYYY-MM-DD" }, productId: { type: "string", description: "métricas solo de ese producto" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_tienda",
      description:
        "Activa o configura la TIENDA WEB. Si la respuesta trae `avisos`, algún campo NO se guardó: léelos y díselo al dueño. `data` es PARCIAL y SE FUSIONA con lo guardado: manda SOLO los campos a cambiar y, en productOverrides, SOLO el producto que cambia y SOLO sus campos (lo demás se conserva; `null` borra un campo o el override entero del producto). OJO: las LISTAS se reemplazan completas cuando se envían (media, categories, hiddenImages, heroSlides, trustItems, faqs, productIds, volumePricing.tiers, volumePricing.bundles, emailReminders.*.steps, landing.stats/testimonials): para agregar o quitar un elemento, léela primero con ver_tienda y reenvía la lista completa. {enabled?, title? (nombre visible), tagline? (frase corta), accentColor? (hex), logoUrl? (URL de una imagen subida a FlowApp, p. ej. de adjuntar_foto_producto/generar_imagen; null quita el logo), whatsappNumber? (botón 'Escríbenos', solo dígitos con código de país), productIds? (uuid[]; vacío = todos los elegibles), manualPaymentsEnabled? (aceptar Yape/Plin en la tienda subiendo el comprobante; usa los métodos manuales de Pagos; default true), heroSlides? (PORTADA/carrusel: hasta 5 [{productId (elegible), style: 'ambiente' (banner desenfocado de fondo + imagen a la derecha, default) | 'tarjeta' (imagen grande + tarjeta blanca de compra) | 'poster' (imagen a sangre con el texto fundido encima), kicker ('LO MÁS VENDIDO'), headline, highlight (palabras EXACTAS del headline que van en color de acento), sub, bullets (hasta 3 frases cortas: chips en ambiente, lista ✓ en tarjeta), socialProof ('+2,300 compras'), accentColor (hex, default rosa #ff2d8a), ctaColor (hex, default amarillo #ffd400), ctaLabel ('Comprar ahora'), imageUrl? (URL de una imagen del producto — ver_tienda → productosElegibles[].images — o subida con adjuntar_foto_producto/generar_imagen; vacío = portada del producto), bg? (hex oscuro de fondo)}]; precio, precio anterior, -% y cuenta regresiva salen del producto (offerEndsAt)), carouselAutoplay?, carouselIntervalSec? (3-12), showOldPrice? (precio anterior tachado y -%), trustItems? (hasta 4 [{icon? (emoji), title, sub}]; null = por defecto), faqs? (OBSOLETO: ya no se muestra; usa productOverrides[id].landing.faqHiddenIds/faqExtra), footerTagline?, emailReminders? (CORREOS AUTOMÁTICOS de la tienda: {abandonedCheckout: {enabled, steps: [{delayMinutes, subject, body, couponCode?, couponByProduct? ({[productId]: code} cupón distinto según el producto del pedido; vacío = couponCode)}] hasta 3}, postPurchase: {enabled, delayDays, subject, body, couponCode?, couponByProduct?}, welcome: {enabled, subject, body, couponCode?}}; variables {nombre} {producto} {precio} {link} {cupon} {tienda} {relacionado} y spintax {a|b}; checkout abandonado = pedido sin pagar, se cancela solo al pagar), productOverrides? ({[productId]: {songSearch? (BUSCADOR «¿Está tu canción?» en la ficha, apagado por defecto: {enabled, title?, placeholder?, foundText? (admite {total} y {busqueda}), notFoundText?, buttonLabel?, examples? (1-8), showFolder?, position? ('after_video'|'after_samples'|'before_checkout'), excludeFolders? (string[])}; busca solo en los nombres de archivo de la carpeta de Drive de la entrega, nunca muestra links; null lo quita; ver_tienda → config.buscadores muestra cómo quedó y el estado del índice: listo/construyendo/parcial/error, archivos y última construcción; el parámetro reindexarBuscador=<productId> lo rehace ahora), imageUrl? (PORTADA en la tienda: URL de una imagen del producto o subida por adjuntar_foto_producto/generar_imagen), hiddenImages? (string[] de URLs de imágenes del producto que la tienda NO muestra — quitar solo de la tienda, el producto del agente no cambia), categories? (string[] hasta 6, tipo etiquetas; alimentan los filtros de la tienda), shortDescription?, sortOrder?, media? ([{url, type: IMAGE|VIDEO|PDF|OTHER, title?, description? (texto vendedor que ve el comprador; sin título ni descripción la tienda muestra solo el archivo), cta? (true = botón de compra debajo del recurso que lleva al checkout de la landing), ctaLabel? ('Comprar ahora')}] RECURSOS DE MUESTRA que se ven en la ficha — usa urls de archivos públicos del producto (ver_tienda → productosElegibles[].files, no privados); PDFs/videos nuevos solo se suben desde el panel), landing? (LANDING DE VENTAS de la ficha: {kicker? ('MEGAPACK DJ 2026'), headline? (titular gancho, default = nombre), ctaLabel? ('Sí, quiero mi Megapack →'), videoUrl? (YouTube/Vimeo o url de un archivo VIDEO del producto; se muestra con póster y botón ▶), stats? (hasta 4 [{value: '+250 GB', label: 'de música'}]), pain? ({kicker, headline, items: hasta 4 frases de dolor ✕, solution: frase ✓}), includesHeadline? (título de 'Lo que recibes hoy'; las tarjetas salen de includes/bonuses del producto: 'Título: detalle' se parte en título y detalle), sample? ({kicker, headline, text, externalUrl (ej. carpeta de Google Drive), externalLabel}; los recursos salen de media; si no se configura nada, la sección muestra solo los recursos sin cabecera), testimonialsHeadline?, testimonials? ([{url, type: IMAGE|VIDEO}] capturas de WhatsApp subidas desde el panel), orderBump? ({productId (otro producto visible), price (precio especial solo en ese checkout), title?, note?}), guarantee? ({enabled, days, title, text}; null = hereda la de la tienda), faqHiddenIds? (ids de las FAQ del producto que NO van en la tienda; ver_tienda → productosElegibles[].faqs trae {id, question, answer}), faqExtra? ([{question, answer}] hasta 10, preguntas SOLO para la tienda; las FAQ de la ficha = las del producto no ocultas + estas)})} | null} — personalización SOLO para la tienda, el producto del chat no cambia; null quita el override), announcement? (BARRA DE ANUNCIO superior: {enabled, text, countdown: 'none' | 'offer' (cuenta regresiva de la oferta más próxima) | fecha ISO}), volumePricing? (COMBOS: {enabled, tiers: hasta 3 [{minQty (≥2), discountPct}] ej. 3 o más → 20 %; allBundle: {enabled, price (precio fijo si el carrito lleva TODOS los productos visibles), label ('Los 6 packs')} (allBundle es solo de la tienda DIGITAL), bundles: (SOLO TIENDA FÍSICA) hasta 10 COMBOS ARMADOS [{name, productIds (2 a 6 productos visibles, una unidad de cada uno), price (precio fijo del juego), enabled? (default true)}]: se aplican por juego completo y las unidades que sobran siguen los tramos}; REGLA: los tramos aplican a carritos parciales; cuando el carrito lleva TODOS los visibles manda el precio fijo de allBundle (aunque un tramo diera más descuento), así que un tramo con minQty ≥ número de productos visibles nunca se aplica; el descuento se calcula solo en el checkout y se muestra en tarjetas, carrito y nudge 'agrega 1 más y ahorras X %' / 'agrega 1 más y llévate todo por S/ X'), salesSettings? ({ctaColor (hex del botón de compra, default amarillo #ffd60a), catalogTitle ('Todo a S/ 10'), comboSection: {kicker, headline, sub, ctaLabel} (usa {precio} para el precio del bundle), guarantee: {enabled, days, title, text} (garantía que ve el comprador en el checkout de la landing; {dias} en el título), cartRecommendations (sugerir 'Completa tu pedido' en el carrito), ctaEffect: 'none' | 'pulse' | 'shine' | 'bounce' (efecto que resalta los botones de compra; default pulse), landingBar: 'top' | 'bottom' | 'both' (dónde aparece la barra fija 'Comprar ahora' de la landing al hacer scroll; default top), footer: {theme: 'auto' (oscuro en la landing, claro en el resto) | 'dark' | 'light', showSubscribe (bloque 'Recibe ofertas y novedades' integrado en el pie), subscribeTitle, subscribeSub, showPayments (línea 'Yape · Plin · Tarjeta · Mercado Pago'), showWhatsapp (enlace 'Escríbenos'), note (texto libre extra), showInfo (línea del negocio: nombre, frase, pagos, WhatsApp, nota; con showSubscribe y showInfo en false no hay pie)}}), physical? (TIENDA DE PRODUCTOS FÍSICOS, SOLO rubro comercial; en otro rubro se ignora: {enabled (la tienda pasa a vender los productos físicos con envío; apagado al nacer), codEnabled (aceptar CONTRA ENTREGA en la web cuando Envíos lo permite; apagado al nacer), maxQtyPerItem (1-99, default 10), autoConfirm (mensaje automático de WhatsApp al comprador cuando su pedido queda registrado; default true), confirmMessage ('' = texto de fábrica; variables {nombre} {pedido} {total} {pagado} {saldo} {seguimiento}), agentShareLinks (el agente conoce la URL de la tienda y de cada producto; cuándo compartirla lo decide el prompt del dueño; apagado al nacer)})}. Para que funcione: slug válido (se cambia en configurar_empresa: minúsculas/números/guiones), AL MENOS un cobro: Mercado Pago conectado en Integraciones y habilitado para la tienda (el token NO se gestiona por chat; el canal sí: configurar_pagos {mpStoreEnabled:true}) o Yape/Plin (métodos en configurar_pagos + manualPaymentsEnabled), y productos con digitalDelivery.emailEnabled=true (actualizar_producto) y entrega por mensaje fijo o «Generar por API» (HTTP_ACTION; los de inventario o entrega manual no entran a la tienda). TIENDA FÍSICA (physical.enabled): «Envíos» encendido con al menos un tipo de entrega que salga en la web (configurar_envios: tipos, costos y cobro salen de ahí), productos físicos activos con precio simple y FOTO (adjuntar_foto_producto), y un cobro en línea salvo que todo sea contra entrega; el resultado devuelve `tipo` y los `pendientes`. Si enabled=true y falta un requisito, la tool lo explica. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: {
          data: { type: "object", description: "Solo los campos a cambiar ({} si solo se va a reindexar)" },
          reindexarBuscador: { type: "string", description: "Id de un producto: rehace AHORA el índice de su buscador de canciones (segundo plano) y devuelve el estado. Se puede mandar con data {}." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "aprobar_pedido_tienda",
      description:
        "Aprueba un pedido Yape/Plin de la TIENDA WEB que quedó EN_REVISION (o PENDIENTE con comprobante): crea el comprobante APROBADO (validación manual) y ENTREGA el producto por correo (y WhatsApp si dejó número). En una TIENDA FÍSICA no hay entrega digital: al aprobar nace el PEDIDO REAL en Pedidos con el adelanto o el total acreditado (el resultado trae `pedido` con código, pagado y saldo) y el comprador recibe la confirmación. Antes de llamarla, muestra al dueño el pedido (ver_tienda → pedidosEnRevision: producto, monto, comprador, nombre del pagador, URL del comprobante, lo que leyó la visión) y pide confirmación explícita. Es irreversible (es una venta). Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["orderId"],
        properties: {
          orderId: { type: "string", description: "id del pedido (ver_tienda → pedidosEnRevision[].id)" },
          nota: { type: "string", description: "nota opcional para el comprobante" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_pedido_tienda",
      description:
        "ELIMINA un pedido de la TIENDA WEB (pensado para pedidos de PRUEBA): borra el pedido, sus correos programados/enviados, sus eventos de analítica y el comprobante que creó si nada más lo usa. No toca al cliente ni la conversación. Si el pedido ya tiene un PEDIDO REAL en Pedidos (tienda física pagada o contra entrega) NO se elimina: el resultado indica el código para cancelarlo con actualizar_pedido. Es IRREVERSIBLE: muestra el pedido (ver_tienda → pedidos) y pide confirmación explícita antes. Llámala SOLO tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["orderId"], properties: { orderId: { type: "string", description: "id del pedido" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "rechazar_pedido_tienda",
      description:
        "Rechaza un pedido Yape/Plin de la TIENDA WEB EN_REVISION (comprobante falso, monto distinto, pago no recibido): lo deja FALLIDO con el motivo; no entrega nada. Un pedido que ya está registrado en Pedidos no se rechaza aquí: se cancela con actualizar_pedido (el resultado da el código). Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["orderId"],
        properties: {
          orderId: { type: "string", description: "id del pedido" },
          motivo: { type: "string", description: "motivo del rechazo (se guarda en el pedido)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_campanas_correo",
      description: "Lista las CAMPAÑAS DE CORREO (promociones) de la tienda web con estado, enviados, fallidos, clics y compras atribuidas.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_campana_correo",
      description:
        "Crea una CAMPAÑA DE CORREO (promoción) para contactos con correo y consentimiento. {name, subject, body (variables {nombre} {correo} {ultimo_producto} {productos_comprados} {dias_desde_compra} {tienda} {cupon} {link} {campo1..3} y spintax), ctaLabel? ('Ver la tienda'), ctaUrl? (vacío = portada de la tienda; o URL de un producto), couponCode?, audience: {source: 'all' (todos con correo) | 'buyers' (compradores de la tienda; productId? limita a quienes compraron ese producto) | 'subscribers' (suscriptores del pie) | 'whatsapp' (contactos de WhatsApp con correo) | 'manual' (solo los de abajo), tagId?, customerIds? (contactos a mano), emails? (correos sueltos), rows? ([{email, nombre, campo1, campo2, campo3, cupon}] para mensajes personalizados por persona)}, enviar?: false (default: queda en BORRADOR para revisar en el panel; true = envía ya), scheduledAt? (ISO para programar)}. Antes de crear, muestra al dueño el tamaño de la audiencia (previsualizar_audiencia_correo) y el texto, y pide confirmación. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["name", "subject", "body", "audience"],
        properties: {
          name: { type: "string" },
          subject: { type: "string" },
          body: { type: "string" },
          ctaLabel: { type: "string" },
          ctaUrl: { type: "string" },
          couponCode: { type: "string" },
          audience: { type: "object", description: "ver descripción" },
          enviar: { type: "boolean" },
          scheduledAt: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "previsualizar_audiencia_correo",
      description: "Cuenta cuántos contactos recibirían una campaña de correo con esa audiencia (misma forma que crear_campana_correo.audience) y muestra una muestra.",
      parameters: { type: "object", additionalProperties: false, required: ["audience"], properties: { audience: { type: "object" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_prueba_campana_correo",
      description: "Envía una campaña de correo existente como PRUEBA a un correo (con datos de ejemplo). {campaignId, to}.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId", "to"], properties: { campaignId: { type: "string" }, to: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_links_compra",
      description:
        "LINKS DE COMPRA de la tienda web (panel: Tienda web → Links de compra): un link abre la PÁGINA DEL PRODUCTO (su landing: fotos o video, qué incluye, muestra, preguntas) con el precio normal tachado, el precio del link destacado y una cuenta regresiva si vence; el botón «Comprar ahora» lleva al pago de esa misma página con el descuento YA aplicado, sin buscar el producto ni escribir cupones. Devuelve los links recientes (tipo PERSONAL o GENERAL, precio, vencimiento, usos, origen y URL), las PLANTILLAS con su variable {link_oferta:CODIGO}, los RESULTADOS por origen (generados, abiertos, pagos iniciados, compras y monto) y la configuración y resultados de la RECUPERACIÓN DE CARRITO por WhatsApp. `dias` (default 7) define el rango de los resultados.",
      parameters: { type: "object", additionalProperties: false, properties: { dias: { type: "number", description: "rango de los resultados en días (default 7, máx 365)" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_link_compra",
      description:
        "Crea un LINK DE COMPRA de la tienda web y devuelve su URL. tipo 'personal': para UN cliente (phone obligatorio); abre la página del producto con su celular ya puesto en el pago, un solo uso y vence en 48 h salvo que indiques otra vigencia; se le envía por WhatsApp. tipo 'general': para compartir en un grupo, anuncios o redes; NUNCA lleva datos de nadie; admite límite de usos (maxUsos) y vencimiento. Descuento opcional: descuentoTipo 'porcentaje' (valor = %), 'monto' (valor a restar) o 'precio' (valor = precio final). Un link vencido o agotado abre igual la página del producto, a precio normal y con el aviso «esta oferta ya venció» (nunca una página de error). El descuento del link no se suma con cupones. Como el cliente llega a la landing, conviene que el producto tenga foto o video, «qué incluye» y muestra antes de repartir links: revísalo con ver_producto y avisa al dueño si está vacío. origen: oferta_post_venta | recordatorio | asesor | carrito_abandonado | grupo | anuncio | redes | otro (sirve para medir de dónde vino la venta). Requiere la tienda web publicada. Ejemplo: {producto:'Pack de Techno 2026', tipo:'personal', phone:'51999888777', descuentoTipo:'porcentaje', descuentoValor:30}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["producto", "tipo"],
        properties: {
          producto: { type: "string", description: "id o nombre del producto" },
          tipo: { type: "string", enum: ["personal", "general"] },
          phone: { type: "string", description: "teléfono (o id) del cliente; obligatorio en tipo personal" },
          descuentoTipo: { type: "string", enum: ["porcentaje", "monto", "precio", "ninguno"] },
          descuentoValor: { type: "number" },
          horas: { type: "number", description: "vigencia en horas desde ahora (personal: default 48; general: sin vencimiento si se omite)" },
          maxUsos: { type: "number", description: "solo general: límite de compras con el link" },
          origen: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "desactivar_link_compra",
      description: "Desactiva (o reactiva con activo:true) un link de compra por su id (ver_links_compra). Desactivado abre igual, pero con el precio normal.",
      parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" }, activo: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "guardar_plantilla_link",
      description:
        "Crea o actualiza una PLANTILLA de link de compra: una oferta lista para usar como variable {link_oferta:CODIGO} en el mensaje de entrega, los mensajes adicionales, el cross-sell, los recordatorios y las respuestas rápidas. Al enviarse el mensaje, CADA cliente recibe su propio link personal, que abre la página del producto con el descuento a la vista (precio normal tachado y contador), su celular puesto en el pago y vigencia contada desde ese momento. codigo: letras y números sin espacios (ej. 'visuales30'). Para borrarla usa eliminar:true. La variable {link_oferta} SIN código funciona donde el producto se sabe por contexto: en el cross-sell (el producto ofrecido) y en los recordatorios (el producto del recordatorio, con el precio de oferta del paso si lo tiene).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["codigo"],
        properties: {
          codigo: { type: "string" },
          producto: { type: "string", description: "id o nombre del producto (obligatorio al crear)" },
          descuentoTipo: { type: "string", enum: ["porcentaje", "monto", "precio", "ninguno"] },
          descuentoValor: { type: "number" },
          horas: { type: "number", description: "vigencia del link desde que se envía (default 48)" },
          origen: { type: "string" },
          eliminar: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_recuperacion_carrito",
      description:
        "RECUPERACIÓN DE CARRITO POR WHATSAPP de la tienda web (panel: Tienda web → Recuperación → WhatsApp). Nace APAGADA. Cuando un comprador escribe su celular en el checkout y no termina de pagar, a los `minutos` el negocio le escribe por WhatsApp con un link personal que abre la página del producto directo en el pago (su celular puesto y el mismo precio). Segundo mensaje opcional a las `segundoHoras` si no respondió ni pagó. Variables de los mensajes: {nombre} {producto} {precio} {link_oferta}. El chat queda marcado como «carrito abandonado web» y el agente retoma esa compra (no lo trata como lead nuevo); si paga por la web o por el chat el pedido se cierra solo, sin duplicar venta ni entrega. Límites automáticos: horario del negocio, ritmo anti-bloqueo, no contactar, un aviso por número cada 7 días y `topeDiario`. Edición parcial: solo cambia lo que mandas. Sin argumentos muestra la configuración.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          activar: { type: "boolean" },
          minutos: { type: "number", description: "espera antes del primer mensaje (5 a 1440; default 15)" },
          mensaje: { type: "string" },
          segundoActivar: { type: "boolean" },
          segundoHoras: { type: "number", description: "1 a 72 (default 20)" },
          segundoMensaje: { type: "string" },
          topeDiario: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_cupones",
      description: "Lista los CUPONES de descuento de la tienda web (código, tipo PERCENT/FIXED, valor, productos a los que aplica, usos/máximo, vencimiento, activo). En una tienda física el cupón descuenta del subtotal de productos, antes de sumar el envío.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_cupon",
      description:
        "Crea un CUPÓN de descuento para la tienda web. {code (3-30 caracteres, se guarda en MAYÚSCULAS), type: 'PERCENT' (value = % 1-100) | 'FIXED' (value = monto en la moneda del negocio), value, productIds? (uuid[]; vacío = todos los productos), maxUses? (límite de usos), expiresAt? (fecha-hora ISO)}. El comprador lo escribe en el checkout de la tienda; el descuento se aplica sobre el precio de lista y el uso se cuenta al pagar. En una tienda física descuenta del subtotal de productos, antes de sumar el envío. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["code", "type", "value"],
        properties: {
          code: { type: "string" },
          type: { type: "string", enum: ["PERCENT", "FIXED"] },
          value: { type: "number" },
          productIds: { type: "array", items: { type: "string" } },
          maxUses: { type: "number" },
          expiresAt: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_cupon",
      description: "Edita un cupón existente de la tienda web: {couponId, maxUses? (null = sin límite), expiresAt? (ISO; null = sin vencimiento), productIds? (uuid[]; vacío = todos), active?}. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["couponId"],
        properties: {
          couponId: { type: "string" },
          maxUses: { type: ["number", "null"] },
          expiresAt: { type: ["string", "null"] },
          productIds: { type: "array", items: { type: "string" } },
          active: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "desactivar_cupon",
      description: "Desactiva (active=false) o reactiva (active=true) un cupón de la tienda web por id (ver_cupones). Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["couponId"],
        properties: { couponId: { type: "string" }, active: { type: "boolean", description: "default false (desactivar)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_recordatorios",
      description:
        "Actualiza los RECORDATORIOS automáticos. `data` es PARCIAL: {abandonedCart? {enabled, steps: [{delaySeconds, message, mediaUrl? (imagen/video/audio/archivo que sale con ese paso: URL de listar_recursos o de los archivos del producto; null la quita), mediaType? ('image'|'video'|'audio'|'document'|'sticker'), offerPrice? (OFERTA ESCALONADA: al enviarse ese paso el agente ofrece/cobra/valida ese precio SOLO a ese cliente; usa {oferta} en el mensaje), extraMessages? ([{message, mediaUrl?, mediaType?}], hasta 5: MÁS MENSAJES DEL MISMO PASO que salen seguidos tras el principal, en orden; úsalo para texto + audio + texto en vez de crear pasos separados por segundos)}]}, leftOnRead? {enabled, steps: [...]}, quietHours? {startHour 0-23, endHour 1-24, spreadMinutes 0-180 (DISPERSIÓN AL ABRIR: lo acumulado fuera de horario se reparte al azar en los primeros N minutos en vez de salir todo a la hora exacta; default 90)}, pacing? {minSec, maxSec, maxPerHour} (RITMO ANTI-BLOQUEO: separación al azar entre recordatorios de la empresa, default 25-70 s, y tope por hora, default 60), resume? {enabled}, postpone? {enabled, defaultHours 1-720, defaultHour 0-23, fallbackMessage? (máx. 600, admite variantes {a|b}; '' vuelve al texto por defecto)}, aiReview? {enabled, dailyLimit 10-2000, criteria?}}. SEGUIMIENTO INTELIGENTE (las tres nacen APAGADAS y se fusionan campo por campo: puedes enviar solo {aiReview:{dailyLimit:50}}): (1) resume.enabled=true = NO REPETIR PASOS: si el cliente responde y vuelve a callar, la secuencia sigue en el paso siguiente al último que recibió, no desde el 1 (ej. pasos a 1 h, 24 h y 48 h con 1 y 2 enviados: el 3 sale 24 h después de su última respuesta; las ofertas escalonadas conservan el orden); una compra aprobada o reiniciar la conversación vuelve al paso 1. (2) postpone.enabled=true = POSPONER A PEDIDO DEL CLIENTE: da al agente de ventas la herramienta posponer_seguimiento; si el cliente dice «lo vemos el sábado» programa UN mensaje para el sábado a las defaultHour (default 10) y si solo dice «después» lo programa en defaultHours (default 24); hasta esa fecha no salen recordatorios y la secuencia cuenta desde ahí. CUÁNDO posponer lo decide el PROMPT del agente: tras activarlo propón al dueño una línea para su prompt (configurar_agente), ej. «Si el cliente pide que le escriban otro día o dice que luego avisa, usa posponer_seguimiento y confírmale cuándo le escribirás». GUARDIA incluida: si el agente promete escribir en una fecha sin llamar a la herramienta, ese texto no sale y el sistema le exige programarla; si aun así no lo hace, el sistema programa ese día postpone.fallbackMessage (por defecto «{hola|buenas}.. como quedamos te escribo hoy.. {seguimos con tu pedido?|te paso los datos para el pago?}») y, si no logra leer la fecha, deja una nota interna 🗓️ en el chat sin programar nada. (3) aiReview.enabled=true = REVISIÓN CON IA: antes de enviar un recordatorio de carrito/visto a un cliente que escribió después del recordatorio anterior, la IA lee los últimos mensajes y decide enviar u omitir ESE paso (queda cancelado con motivo «Omitido por revisión IA: …» y una nota en el chat que solo ve el dueño). GASTA consultas de IA del negocio: avísalo antes de encenderla; dailyLimit es el tope de revisiones por día (default 100; al llegar al tope los recordatorios salen sin revisar); el primer recordatorio a cada cliente nunca se revisa; criteria es un texto opcional del dueño con cuándo NO enviar (null vuelve al criterio por defecto: no interesado, ya compró, pidió que no le escriban, pidió tiempo y aún no pasó). ver_configuracion → recordatorios.seguimientoInteligente muestra el estado interpretado y el contador de hoy. delaySeconds en segundos (ej. 3600 = 1 hora). En los mensajes se puede usar SPINTAX {Hola|Buenas|Qué tal} para que cada cliente reciba un texto distinto (anti-bloqueo). Tras un BLOQUEO de WhatsApp, recomienda calentar el número: pacing 60-120 s y maxPerHour 20-30 la primera semana. CÓMO FUNCIONA LA COLA: cada respuesta del bot programa TODOS los pasos de la secuencia de golpe (delaySeconds desde ese momento, no acumulativo); el envío respeta horario, ritmo y tope por hora; un paso puede llevar varios mensajes (extraMessages) y cuenta como UNO en la cola; un AUDIO con texto envía el audio y luego el texto como mensaje aparte (WhatsApp no muestra descripción en audios); dos pasos puestos seguidos a propósito (menos de 10 min de atraso) salen LOS DOS en orden, el segundo en la siguiente pasada (1-2 min); solo con atraso real (más de 10 min: horario, tope por hora), si varios pasos de un cliente están vencidos sale SOLO el más reciente (con el precio de la oferta escalonada más avanzada; nunca sube un precio ya ofrecido) y los demás se cancelan; un paso con más de 12 h de atraso vence si ya hay uno más nuevo (48 h si es el último); el paso 1 de cada lead tiene prioridad sobre los atrasados. CAPACIDAD ≈ maxPerHour × horas de envío por día; cada paso extra multiplica la demanda (leads/día × pasos) — antes de AGREGAR pasos o BAJAR el ritmo, compara con listar_recordatorios_programados (total/atrasados) y avisa al dueño si la cola no se va a cubrir. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: { data: { type: "object", description: "Solo los campos a cambiar" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_pagos",
      description:
        "Actualiza los PAGOS manuales. `data` es PARCIAL: {enabled?, notificationPhone? (WhatsApp donde avisar pagos), methods?: [{method (ej. 'Yape','Plin','BCP'), number, holder}] (se FUSIONAN por método+número: agrega nuevos y actualiza titulares; para QUITAR uno usa reemplazarMetodos=true con la lista final completa), paymentMode? (BEFORE_DELIVERY|CASH_ON_DELIVERY|MANUAL|CUSTOMER_CHOICE), mpChatMode? ('OFF' | 'ALWAYS' | 'ON_REQUEST': LINK DE MERCADO PAGO EN EL CHAT de WhatsApp), mpStoreEnabled? (true/false: Mercado Pago en la tienda web), mpChatEnabled? (compatibilidad: true/false enciende o apaga el chat sin cambiar el modo), mpLinkMessage? (texto propio del MENSAJE DEL LINK; null = el de fábrica), mpLinkExpiryDays? (1 a 30: días de vigencia del link del chat; null o 0 = no vence), mensajeCobro? (texto propio del MENSAJE DE COBRO total; null = el de fábrica), mensajeCobroAdelanto? (texto propio del cobro de ADELANTO de un pedido; null = el de fábrica)}. MENSAJE DE COBRO (mensajeCobro / mensajeCobroAdelanto): el texto con el que el sistema pide el pago (monto + cuentas) NO lo redacta la IA: es una plantilla. Por defecto sale la de fábrica de siempre y ningún negocio cambia solo; cada texto es opcional e independiente. mensajeCobro se usa en el cobro normal, el total de un pedido, el saldo final y el bloque «Validar pago» de los flujos; mensajeCobroAdelanto solo cuando un pedido con envío se paga en parte ahora y queda saldo. Variables: {nombre} (cliente), {monto} (lo que paga ahora), {total}, {saldo} (lo que queda después; solo adelanto), {metodos} (medios de pago con número y titular, sin negritas: uno solo va dentro de la frase, varios uno por línea), {pedido} (el código del pedido solo aparece si el texto lo usa) y variantes {a|b}. OBLIGATORIO que el texto lleve {monto} y {metodos} (sin ellos no se guarda); máximo 600 caracteres; una línea con {total}, {saldo} o {pedido} sin valor se omite. Ejemplo de adelanto: «Listo {nombre}, para separarlo yapea o plinea {monto} al {metodos}. Los {saldo} restantes los pagas cuando llegue a la agencia. Me mandas la captura y listo.» El link de Mercado Pago del modo ALWAYS se sigue agregando al final; un negocio que cobra solo con Mercado Pago (sin métodos manuales) mantiene el de fábrica. Al proponer un texto propio recomienda conservar el pedido de la captura o el nombre del titular (ayuda a validar el pago). El ESTILO del cobro se cambia AQUÍ, no en el prompt del agente. Muestra el texto al dueño antes de guardarlo. MODOS DEL CHAT: OFF = el agente cobra solo con los métodos manuales; ALWAYS = el link va dentro del mensaje de cobro junto a Yape/Plin (el de siempre); ON_REQUEST = el cobro lleva solo los métodos manuales y el agente manda el link en un mensaje aparte cuando el cliente pide otro medio (otro banco, transferencia, tarjeta), con el mismo monto del cobro (carrito u oferta activa de ese cliente); el pago por link se aprueba y entrega solo. Con ON_REQUEST: (a) CUÁNDO ofrecer el link lo decide el PROMPT del agente: tras activarlo revisa el prompt con ver_configuracion (si dice algo como «solo Yape o Plin» el agente seguirá negando otros medios) y propón al dueño una línea con configurar_agente, ej. «Si el cliente no puede pagar con Yape o Plin o pide tarjeta u otro banco, ofrécele el link de Mercado Pago»; (b) el bloque «Validar pago» de los flujos NO envía el link; (c) un negocio sin métodos manuales lo envía siempre. Si la comisión la paga el cliente, se suma al monto del link (ver_configuracion → pagos.mercadoPago.comision). REENVÍO DEL LINK: no hay límite de una vez; el agente puede enviarlo las veces que haga falta, cada envío genera un link NUEVO con el monto vigente (carrito u oferta activa de ese cliente) y el agente ve en su contexto si ya envió uno, por cuánto y hace cuánto. MENSAJE DEL LINK (mpLinkMessage): es el mensaje aparte con el que el agente envía el link cuando el cliente lo pide; variables {monto} (monto del cobro, con la comisión si la paga el cliente), {link} (si el texto no lo trae, el link va al final) y {vence} (fecha de vencimiento; si el link no vence, la línea que lo usa se omite); admite variantes {a|b}; máximo 600 caracteres. El ESTILO de ese mensaje se cambia AQUÍ, no en el prompt del agente; no aplica al link que va dentro del mensaje de cobro del modo ALWAYS. Muestra el texto al dueño antes de guardarlo. VENCIMIENTO (mpLinkExpiryDays): apagado por defecto (el link no vence); con N días, pasado el plazo Mercado Pago muestra el link como no disponible y, si el cliente lo vuelve a pedir, el agente genera otro con el monto vigente; aplica solo al link del chat, no a la tienda web. Requiere Mercado Pago conectado. Un cambio SOLO de Mercado Pago (mpChatMode / mpStoreEnabled / mpChatEnabled / mpLinkMessage / mpLinkExpiryDays) o SOLO del mensaje de cobro (mensajeCobro / mensajeCobroAdelanto) o de la validación de comprobantes no toca ni exige métodos manuales. VALIDACIÓN DE COMPROBANTES: minutosAvisoSinValidar (1 a 60, default 3: minutos que un comprobante puede seguir sin validar antes del evento de webhook «comprobante.sin_validar»; solo actúa si hay un webhook suscrito), validacionComprobantes 'automatica' (default: el agente valida solo) | 'dueno' (el agente NO valida ni pide el titular: ante una captura o un «ya pagué» responde una vez, deja un comprobante «En revisión», pasa el chat al dueño y le avisa; al aprobar en Comprobantes o registrar el pago del pedido el bot se reactiva solo); mensajePagoPorConfirmar = lo que recibe el cliente en modo 'dueno' (texto de hasta 300 caracteres, admite {nombre} y variantes {a|b}; null = «¡Gracias! Ya lo reviso y te confirmo en un ratito 🙌»). El Access Token de Mercado Pago NO se gestiona por chat: se conecta en Integraciones. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: {
          data: { type: "object", description: "Solo los campos a cambiar" },
          reemplazarMetodos: { type: "boolean", description: "true = methods enviados REEMPLAZAN la lista completa" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "modo_ausente_pagos",
      description:
        "MODO AUSENTE de los pagos (Pagos → «Modo ausente»; apagado por defecto): para cuando el dueño NO puede recibir ni revisar pagos (viaje, celular apagado, sin señal: ValidPay no reporta nada). Con el modo ACTIVO el agente sigue vendiendo y atendiendo, pero cuando un cliente paga o manda su captura NO valida, NO pide el titular ni otra captura y NO pasa el chat a un asesor: deja el pago registrado «En revisión» y le envía UNA vez el mensaje de ausencia. NADA se entrega sin validar. A quien ya pagó no le llegan recordatorios de venta. AL VOLVER: cuando entran los avisos de ValidPay (aunque lleguen horas tarde) el sistema busca solo a los clientes en espera y, si el código de la captura coincide, aprueba y ENTREGA; lo que no coincide queda en Comprobantes → En revisión para aprobar a mano (aprobar_comprobante entrega por el chat). Sin argumentos MUESTRA el estado (activo, mensaje, hora de regreso, pagos en espera). Para cambiar: activar (true/false), mensaje (texto para el cliente que paga; admite {nombre}; null = el de fábrica) y hasta (fecha y hora ISO de regreso con zona, p. ej. 2026-12-12T18:00:00-05:00; a esa hora se apaga solo; null = hasta apagarlo a mano). No cambia el modo de validación normal: al apagarse todo vuelve a como estaba. Cambiar SOLO tras confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          activar: { type: "boolean", description: "true = encender, false = apagar" },
          mensaje: { type: ["string", "null"], description: "mensaje para el cliente que paga (máx. 400 caracteres); null = el de fábrica" },
          hasta: { type: ["string", "null"], description: "fecha y hora ISO de regreso (se apaga solo); null = sin hora" },
        },
      },
    },
  },
  // ------------------------- ANÁLISIS (solo lectura) -------------------------
  {
    type: "function",
    function: {
      name: "ver_metricas",
      description:
        "MÉTRICAS del negocio en un rango (default: últimos 30 días) COMPARADAS con el periodo anterior: ingresos, ventas, ticket promedio, unidades, contactos nuevos, conversaciones, TASA DE CONVERSIÓN (contactos nuevos que ya compraron), embudo (contactos→conversaciones→ya compraron), top productos, métodos de pago, rendimiento por anuncio y serie temporal. Es la PRIMERA tool para cualquier pregunta de números. Usa `periodo` (p. ej. week = lunes a hoy, last_week = lunes a domingo pasados) en vez de calcular fechas. La fuente 'Tienda web' refleja lo cobrado EN LÍNEA por la tienda (en tienda física: el adelanto o el total pagado en la web; un pedido contra entrega no suma ahí); el detalle de la tienda, con cobrado y por cobrar, está en ver_tienda → metricas.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          periodo: {
            type: "string",
            enum: ["today", "yesterday", "week", "last_week", "7d", "30d", "month", "last_month", "12m"],
            description:
              "Periodo con nombre, calculado en la zona horaria del negocio (PREFIERE esto a calcular fechas): today = hoy, yesterday = ayer, week = esta semana (lunes a hoy), last_week = semana pasada (lunes a domingo), 7d, 30d, month = este mes, last_month = mes pasado, 12m.",
          },
          desde: { type: "string", description: "YYYY-MM-DD (solo para un rango a medida; se ignora si mandas periodo)" },
          hasta: { type: "string", description: "YYYY-MM-DD (solo para un rango a medida)" },
          productId: { type: "string", description: "Filtrar por un producto (opcional). Aplica a ventas, ingresos, conversión y también a rendimientoPorAnuncio (solo anuncios de ese producto)." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_ventas",
      description: "Ventas APROBADAS (pagos validados) con fecha, monto, método, producto y cliente. En negocios con varias líneas de WhatsApp cada venta trae `linea` (la línea del chat donde se compró; falta en ventas antiguas). Default: últimos 30 días.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          desde: { type: "string", description: "YYYY-MM-DD" },
          hasta: { type: "string", description: "YYYY-MM-DD" },
          limit: { type: "number", description: "máx 100 (default 30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_comprobantes",
      description: "Comprobantes de pago por estado (PENDIENTE, EN_REVISION, APROBADO, RECHAZADO, IGNORADO). Default PENDIENTE. EN_REVISION incluye las capturas de pago que llegaron con el chat en ATENCIÓN HUMANA (el agente no tuvo turno para validarlas): el sistema las guarda solas y deja una nota 🧾 en el chat; el dueño las aprueba o rechaza. Si el asesor ya envió el acceso por el chat, aprobar registra la venta SIN volver a entregar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          estado: { type: "string" },
          desde: { type: "string" },
          hasta: { type: "string" },
          limit: { type: "number", description: "máx 100 (default 30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_pedidos",
      description: "Pedidos (rubros restaurante/comercial) con código, estado, total, cliente e ítems. Filtro opcional por estado (PEDIDO_REGISTRADO, EN_COORDINACION, PENDIENTE_PAGO, PAGADO, DESPACHADO, LISTO_PARA_RECOGER, ENTREGADO, CANCELADO). En negocios con «Envíos» encendido (configurar_envios) cada pedido trae además `envio` {tipo DOMICILIO|AGENCIA|RECOJO, courier, agencia, direccionAgencia, documento, telefonoRecibe, guia, clave, costo} y `montos` {total, adelanto, pagado, saldo} en números; `pago` puede ser PENDIENTE_PAGO | PAGO_PARCIAL (adelanto recibido, falta saldo) | PAGADO. Con `codigo` devuelve UN pedido con su detalle: lista de `pagos` (monto, tipo ADELANTO/SALDO/TOTAL, método, origen AGENTE/PANEL/COPILOTO/MERCADOPAGO/WEB, fecha) e historial de estados. Cada pedido trae `origen`: TIENDA_WEB (nació en la tienda web de productos físicos), CHAT (lo registró el agente) o ACCION_EXTERNA (lo creó una Acción HTTP con la respuesta de un sistema externo, p. ej. una reserva; existen en CUALQUIER rubro, también servicios); con `origen` se filtra. Los de ACCION_EXTERNA traen `referenciaExterna` (el código en el sistema del negocio, ej. el código de reserva), `montos` y, si aplica, `vence` (a esa hora se cancela solo si no tiene ningún pago). `referenciaExterna` filtra por ese código (o parte) y también sirve como `codigo` para ver el detalle. Ejemplo: {referenciaExterna:'R7K2M9'}. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          estado: { type: "string" },
          origen: { type: "string", enum: ["WEB", "CHAT", "ACCION_EXTERNA"], description: "WEB = solo pedidos de la tienda web; CHAT = solo los que registró el agente; ACCION_EXTERNA = los creados por una Acción HTTP" },
          codigo: { type: "string", description: "código (PED-…), id o referencia externa de UN pedido: devuelve su detalle con pagos e historial" },
          referenciaExterna: { type: "string", description: "código del pedido en el sistema externo (o parte): filtra la lista" },
          limit: { type: "number", description: "máx 100 (default 30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_conversaciones",
      description:
        "Conversaciones recientes con estado, etapa del embudo (NUEVO/INTERESADO/ESPERANDO_PAGO/PAGADO/ENTREGADO...), si están en atención humana (y por qué), si están fijadas (fijado), si son favoritas (favorito), si el cliente pidió no ser contactado (noContactar) y el último mensaje. Filtros opcionales por etapa y favoritos.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          etapa: { type: "string" },
          favoritos: { type: "boolean", description: "true = solo chats marcados como favoritos en el panel" },
          limit: { type: "number", description: "máx 100 (default 30)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "leer_conversacion",
      description:
        "Lee los MENSAJES REALES de la conversación de un cliente (por teléfono). `cliente.gruposWhatsapp` lista los grupos de WhatsApp en los que está (AGREGADO, YA_ESTABA) o a los que fue INVITADO. Úsala para analizar objeciones, puntos de fuga y calidad de respuesta del agente antes de proponer mejoras. Devuelve también `turnosDelAgente`: los últimos turnos del agente IA con las herramientas que llamó (✓ = sin error, ✗ = devolvió error, «por el sistema» = la ejecutó una guardia y no el modelo) y las guardias que actuaron; sirve para responder «¿el agente llamó a la herramienta o no?» sin revisar logs. Cuando el turno usó Acciones HTTP trae además `accionesHttp`: por cada llamada, la acción, el estado (✓ / ✗), el código HTTP, la duración, lo ENVIADO (método, URL y cuerpo con los datos que mandó el agente; secretos enmascarados) y un resumen de la respuesta; una herramienta accion_… marcada ✗ que no aparece ahí no llegó a llamar a la API (falló la validación de datos o esperaba la confirmación del cliente). Un turno sin herramientas ni guardias no aparece. COBRO POR TEXTO: la guardia «cobro registrado por el sistema (el agente dio los datos de pago sin llamar a la herramienta; …)» significa que el agente escribió el número o el titular de pago a mano y el sistema dejó el chat en ESPERANDO_PAGO para que nazca la serie «no pagó»; entre paréntesis dice si fue porque pidió la captura o porque el cliente quiso pagar. PRECIO ACORDADO: `precioEspecial` es el precio personal vigente del chat y `precioEspecialOrigen` quién lo dejó (agente = lo acordó el agente IA). En `turnosDelAgente` se ve cuándo se guardó: «fijar_precio_acordado ✓» o la guardia «precio acordado S/ 7.00 ✓ guardado por el sistema»; «precio S/ 4.00 no guardado: bajo el mínimo» = el agente quiso bajar del piso. Tras aprobarse el pago el precio se borra, pero la nota 🏷️ queda en los mensajes.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: {
          phone: { type: "string", description: "Teléfono del cliente" },
          linea: { type: "string", description: "solo si el negocio tiene varias líneas de WhatsApp (ver_lineas_whatsapp): nombre de la línea o 'principal'. Sin valor = el chat más reciente del cliente" },
          limit: { type: "number", description: "máx 100 mensajes (default 50)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fijar_conversacion",
      description: "Fija (o desfija) el chat de un cliente arriba de la lista de Conversaciones del panel. Sin límite de fijados; el panel muestra los 2 más recientes y el resto con 'Ver más'.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["cliente"],
        properties: { cliente: { type: "string", description: "teléfono o id del cliente" }, fijar: { type: "boolean", description: "true = fijar (default), false = desfijar" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_mensaje_cliente",
      description:
        "ESCRIBE al cliente por WhatsApp (o chat web) COMO ASESOR (igual que responder desde el panel): texto y/o un adjunto por URL (imagen, video, audio o archivo pdf, xml, xls/xlsx, doc/docx, zip, rar, 7z, txt, csv, pptx; hasta 100 MB). Por defecto pasa el chat a ATENCIÓN HUMANA (el agente IA deja de responder a ese cliente hasta atencion_humana activar:false) y eso CANCELA sus recordatorios automáticos pendientes: al terminar devuelve el chat con atencion_humana {activar:false} (ahí se repone el seguimiento) o, si solo era un mensaje suelto y el bot debe seguir, envía con pasarAHumano:false. Antes lee la conversación con leer_conversacion. Respeta no contactar, la ventana de 24 h (Meta) y el ritmo anti-bloqueo (puede devolver reintentarEnSeg). La firma del negocio se agrega sola. Un mensaje por llamada; no inventes precios ni enlaces (usa ver_producto/ver_configuracion). No crea chats nuevos: para un número sin conversación usa iniciar_conversacion.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          linea: { type: "string", description: "solo si el negocio tiene varias líneas de WhatsApp (ver_lineas_whatsapp): nombre de la línea o 'principal'. Sin valor = el chat más reciente del cliente" },
          mensaje: { type: "string", description: "texto a enviar (opcional si va adjunto; con adjunto es el caption)" },
          mediaUrl: { type: "string", description: "URL http(s) de imagen/video/audio/archivo (pdf, zip, xlsx, docx…): archivo del producto, imagen de generar_imagen, recurso de listar_recursos o URL pública" },
          nombreArchivo: { type: "string", description: "nombre visible del archivo con su extensión (ej. Material.zip); si falta se usa el del recurso" },
          citarMensajeId: { type: "string", description: "id de un mensaje de leer_conversacion para responder citándolo (opcional)" },
          pasarAHumano: { type: "boolean", description: "default true: pausa el agente IA en este chat (atención humana). false = solo enviar" },
          motivo: { type: "string", description: "motivo corto que verá el dueño en el panel (ej. 'Copiloto cerrando venta')" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "atencion_humana",
      description:
        "Toma o DEVUELVE el control de un chat. activar:true = pausa el agente IA (atención humana). OJO: pausar CANCELA los recordatorios automáticos pendientes de ese cliente (carrito, dejado en visto, etc., con motivo «El chat pasó a un asesor»); los manuales (programar_recordatorio_cliente) se conservan. activar:false = REACTIVA el bot: el agente vuelve a responder y el sistema REPONE el seguimiento automático si el cliente escribió en las últimas 72 h, no tiene otro recordatorio pendiente, no compró y no pidió no ser contactado. Mientras el chat siga en atención humana el cliente NO tiene bot ni seguimiento: devuélvelo siempre al terminar de atender a alguien por aquí.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "activar"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          activar: { type: "boolean", description: "true = pausar el bot (humano atiende); false = reactivar el bot" },
          motivo: { type: "string", description: "motivo corto al pausar (lo ve el dueño en el panel)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "responder_con_bot",
      description:
        "En un chat que está en ATENCIÓN HUMANA, hace que el agente IA conteste UNA sola vez lo que el cliente dejó sin responder, SIN reactivar el bot (botón «Responder con el bot» del panel). Sirve para dudas puntuales antes o después de la compra (cómo descargar, qué incluye, precio, un archivo). En ese turno el agente SOLO responde dudas: puede buscar productos, enviar la ficha, archivos y resultados de Drive, pero NO cobra, NO envía métodos ni links de pago, NO valida pagos, NO entrega, NO registra pedidos ni citas, NO programa recordatorios y NO deriva. El chat sigue en atención humana y no se repone ningún seguimiento. Es un mensaje REAL al cliente: llámala tras confirmación del dueño y antes lee el chat con leer_conversacion. Falla con el motivo si el bot ya está activo (ahí responde solo), si lo último del chat lo escribió el negocio (no hay nada pendiente), si el cliente pidió no ser contactado, si el negocio trabaja solo con flujos o si el bot ya está respondiendo. Devuelve enviados (0 = el agente no encontró nada que responder). Cada uso gasta una respuesta de IA. Para que el bot vuelva a atender del todo usa atencion_humana {activar:false}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          linea: { type: "string", description: "línea de WhatsApp del chat (nombre o «principal»); sin esto, el chat más reciente del cliente" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reenviar_entrega",
      description:
        "REENVÍA al cliente la ENTREGA de un producto TAL COMO está configurada en el producto: mensaje de entrega, mensajes adicionales con su multimedia y la invitación a la tienda. NO incluye la oferta de otro producto (cross-sell) ni deja un precio especial en el chat: es un reenvío, no una venta. Es el botón «Reenviar entrega» del chat del panel. Úsala cuando el cliente dice que no le llegó su acceso, lo perdió o lo pide de nuevo; así no hace falta duplicar la entrega en una respuesta rápida. NO registra una venta nueva, NO cambia la etapa del chat, NO repite acciones de CRM ni grupos y NO pausa al agente. LÍNEAS INDEPENDIENTES: si el cliente compró ese producto por OTRA línea de WhatsApp, NO se reenvía y devuelve compraEnOtraLinea:true (en esta línea es un cliente nuevo: se le vende, no se le regala); `linea` elige el chat. Si no hay ninguna compra registrada reenvía igual y avisa con sinCompraRegistrada:true: confirma con el dueño antes de usarla así. En productos con inventario de cuentas reenvía la cuenta que ese cliente ya tiene asignada (nunca una nueva). No aplica a productos de entrega manual. En los que se entregan con una acción externa solo aplica si el producto tiene digitalDelivery.httpActionOptional=true (la acción es un extra): la acción NO se vuelve a ejecutar; el mensaje sale con la respuesta guardada de esa misma venta de ese cliente o, si no la hay, sin esa parte. Con soloVer:true dice cuántos mensajes saldrían sin enviar nada. Respeta no contactar, ventana de 24 h y ritmo anti-bloqueo. Ejemplo: {phone:'51999888777', producto:'Pack de Techno 2026'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "producto"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          linea: { type: "string", description: "línea de WhatsApp del chat (nombre o «principal»); sin esto, el chat más reciente del cliente" },
          producto: { type: "string", description: "id o nombre del producto cuya entrega se reenvía" },
          soloVer: { type: "boolean", description: "true = vista previa: cuenta los mensajes que saldrían y no envía" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "simular_conversacion",
      description:
        "PRUEBA al AGENTE como si fueras un cliente: envía UN mensaje al chat de simulación (el mismo de Agente IA → Pruebas del panel) y devuelve lo que el bot respondería. Corre el MISMO agente, con el prompt, las reglas, los productos y los recordatorios reales del negocio, pero NO envía nada por WhatsApp, NO programa recordatorios y NO escribe datos del negocio: el pago, la entrega, los pedidos y las citas son simulados (no prueba ValidPay, el correo ni el envío real). Devuelve: respuestas (los mensajes del bot en orden, con su multimedia), herramientas (qué herramientas usó el agente en ese turno y qué frenos del sistema actuaron), estado (etapa del chat y producto elegido), recordatorios (las secuencias que se dispararían, con sus tiempos) y avisos (lo que recibiría el dueño, p. ej. «pasaría a atención humana»). Úsala para revisar la configuración: antes y después de cambiar el prompt, una regla, un producto o los recordatorios, conversa varios turnos (saludo, pregunta de precio, objeción, «ya pagué», «luego te escribo») y dile al dueño qué responde bien y qué no. Empieza cada prueba con reiniciar:true para no arrastrar el chat anterior. CADA mensaje gasta IA igual que uno real (queda en Consumo de IA) y hay un tope de 40 mensajes simulados por hora: no la uses en bucle ni sin que el dueño o la tarea lo pidan. El chat de prueba es el mismo del panel: si el dueño está simulando a la vez, se mezclan.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["mensaje"],
        properties: {
          mensaje: { type: "string", description: "lo que escribe el cliente de prueba (máx. 1000 caracteres)" },
          reiniciar: { type: "boolean", description: "true = empieza un chat de prueba nuevo antes de enviar este mensaje (borra historial, carrito y estado de la simulación)" },
          modo: { type: "string", enum: ["agente", "flujos", "hibrido"], description: "qué se simula; si se omite, el modo del negocio" },
          anuncio: { type: "string", description: "id del anuncio (ver_catalogo_anuncios) para simular que el cliente llega desde ese anuncio" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_simulacion",
      description: "Devuelve el chat de SIMULACIÓN completo tal como está ahora (mensajes del cliente de prueba y del bot, en orden). No gasta IA ni envía nada. Sirve para repasar una prueba hecha con simular_conversacion o desde el panel.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { modo: { type: "string", enum: ["agente", "flujos", "hibrido"], description: "qué chat de prueba ver; por defecto el del agente" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_entrega_por_correo",
      description:
        "ENVÍA POR CORREO la entrega de una compra YA PAGADA: el mismo correo que manda el agente o el botón «Enviar por correo» de Comprobantes (mensaje de entrega, mensajes adicionales y archivos marcados para el correo). Para la entrega por WhatsApp usa reenviar_entrega. Reglas del servicio (no se pueden saltar): solo compras con pago APROBADO; solo productos con entrega por correo encendida (digitalDelivery.emailEnabled); no repite el mismo envío al mismo correo en pocos minutos; máximo 3 envíos por compra en 24 horas. Indica `phone` (usa la última compra aprobada en el chat de esa línea: con varias líneas cada una es independiente, `linea` elige el chat y si la compra fue por otra línea devuelve compraEnOtraLinea:true) o `comprobante` (id de listar_comprobantes, para una compra concreta). `email` es opcional: si falta se usa el correo guardado del cliente; el correo usado queda guardado en su ficha. soloVer:true dice qué productos irían y a qué correo, sin enviar. Deja una nota en el chat del cliente. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          linea: { type: "string", description: "línea de WhatsApp del chat (nombre o «principal»); sin esto, el chat más reciente del cliente" },
          comprobante: { type: "string", description: "id del comprobante aprobado (opcional; por defecto la última compra aprobada en el chat de esa línea)" },
          email: { type: "string", description: "correo de destino (opcional si el cliente ya tiene uno guardado)" },
          soloVer: { type: "boolean", description: "true = vista previa: no envía" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_respuesta_rapida",
      description:
        "Envía al cliente una RESPUESTA RÁPIDA del asesor (secuencia completa de mensajes/multimedia, con sus acciones de etiquetas/CRM/producto presentado), como el /comando del panel. Busca con ver_respuestas_rapidas. Por defecto toma el control del chat (pausa el agente IA y CANCELA los recordatorios automáticos pendientes de ese cliente; se reponen al devolverlo con atencion_humana {activar:false}). Respeta no contactar, ventana 24 h y ritmo anti-bloqueo.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "respuesta"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          respuesta: { type: "string", description: "id, /comando o título de la respuesta rápida" },
          tomarControl: { type: "boolean", description: "default true: pausa el agente IA en este chat" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reaccionar_mensaje",
      description: "Reacciona con un emoji a un mensaje del chat (como en WhatsApp). emoji '' quita la reacción. Necesita el id del mensaje (leer_conversacion). No disponible en chat web.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "mensajeId", "emoji"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          mensajeId: { type: "string", description: "id del mensaje (de leer_conversacion)" },
          emoji: { type: "string", description: "un emoji, o '' para quitar" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "programar_recordatorio_cliente",
      description:
        "Programa un RECORDATORIO MANUAL para un cliente (como el botón del chat): un mensaje (y opcional multimedia) que sale a la hora indicada aunque el chat esté en atención humana. Lo envía el sistema con su ritmo anti-bloqueo y horario hábil; en Meta fuera de la ventana de 24 h usa la plantilla de respaldo del negocio. Indica enviarEn (fecha-hora ISO en la zona del negocio) o enMinutos.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "mensaje"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          mensaje: { type: "string" },
          enviarEn: { type: "string", description: "fecha-hora ISO futura (ej. 2026-10-28T18:30:00-05:00)" },
          enMinutos: { type: "number", description: "alternativa: minutos desde ahora" },
          mediaUrl: { type: "string", description: "URL http(s) de imagen/video/audio/archivo (pdf, zip, xlsx, docx…) (opcional)" },
          mediaType: { type: "string", enum: ["image", "video", "audio", "document", "sticker"], description: "tipo del adjunto (default según extensión)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "precio_especial_cliente",
      description:
        "PRECIO ESPECIAL de UN cliente (pestaña Contacto del chat → «Precio especial»): el precio personal con el que el agente IA le ofrece, le cobra y le VALIDA el pago a ese cliente, en vez del precio de lista. Sirve cuando el dueño o un asesor le dejó una rebaja en el chat («te lo dejo en 9»): sin esto el agente niega la rebaja y el pago del monto rebajado no coincide. Normalmente se guarda SOLO: cuando una persona escribe la rebaja en el chat (panel, enviar_mensaje_cliente o comando por WhatsApp) el sistema la lee y deja una nota 🏷️ en el chat; y si el negocio tiene encendidas las «Rebajas en el chat» (configurar_agente rebajas), también cuando la acuerda el propio agente IA. Úsala para VER el vigente (solo phone), PONERLO o CAMBIARLO (precio + producto) o QUITARLO (quitar=true). Vale solo para ese chat y se borra solo cuando el pago se aprueba. No cambia el precio del producto para los demás clientes. Poner o quitar SOLO tras confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: {
          phone: { type: "string", description: "teléfono (o id) del cliente" },
          precio: { type: "number", description: "monto final que pagará este cliente (solo el número, en la moneda del negocio)" },
          producto: { type: "string", description: "nombre o id del producto al que aplica (obligatorio al poner un precio si el negocio tiene varios productos)" },
          quitar: { type: "boolean", description: "true = quitar el precio especial (vuelve el precio de lista)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "iniciar_conversacion",
      description:
        "Abre una conversación NUEVA con un número que aún no tiene chat y envía el primer mensaje como asesor (botón 'Nueva conversación' del panel). No pausa el bot: si el cliente responde, el agente IA continúa. Respeta el ritmo anti-bloqueo; con Meta un número que nunca escribió está fuera de la ventana de 24 h y se rechaza (usa una campaña con plantilla). SOLO tras confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "mensaje"],
        properties: {
          phone: { type: "string", description: "número con código de país (ej. 51999888777)" },
          linea: { type: "string", description: "solo con varias líneas de WhatsApp: nombre de la línea por la que sale el mensaje, o 'principal' (por defecto)" },
          mensaje: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reiniciar_conversacion",
      description:
        "REINICIA el chat de un cliente como el botón 'Reiniciar' del panel: borra el historial de mensajes y el carrito, limpia el estado del agente, reactiva el bot y cancela sus recordatorios pendientes. El cliente NO recibe nada. Irreversible: SOLO si el dueño lo pidió explícitamente y confirmó.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone"],
        properties: { phone: { type: "string", description: "teléfono (o id) del cliente" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_cliente",
      description: "Ficha de un CLIENTE por teléfono o id: datos (nombre, correo, origen, idioma…), etiquetas, producto en foco, deals y notas internas. Úsala antes de editar.",
      parameters: { type: "object", additionalProperties: false, required: ["cliente"], properties: { cliente: { type: "string", description: "teléfono o id" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_cliente",
      description: "Edita los datos de un CLIENTE (por teléfono o id). `data` PARCIAL: {name?, email?, phone? (corregir el número), sexo?, fechaNacimiento? (YYYY-MM-DD), idioma?, origenDeLead?, noContactar? (true = el cliente pidió que no le escriban: pausa el bot, cancela sus recordatorios y lo excluye de campañas; false = quitar la marca)}. Para CRM/etiquetas usa gestionar_cliente_crm. Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["cliente", "data"], properties: { cliente: { type: "string" }, data: { type: "object" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "agregar_nota_cliente",
      description: "Agrega una NOTA INTERNA a un cliente (solo la ve el equipo, no se envía).",
      parameters: { type: "object", additionalProperties: false, required: ["cliente", "texto"], properties: { cliente: { type: "string" }, texto: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_cliente",
      description: "ELIMINA un cliente con su conversación, notas y etiquetas. Irreversible: SOLO tras confirmación explícita con nombre y teléfono.",
      parameters: { type: "object", additionalProperties: false, required: ["cliente"], properties: { cliente: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_pedido",
      description: "Actualiza un pedido (rubros restaurante/comercial, y pedidos creados por una Acción HTTP en cualquier rubro; listar_pedidos → codigo; como `codigo` también vale la referencia externa, ej. el código de reserva). 1) ESTADO: PEDIDO_REGISTRADO | EN_COORDINACION | DESPACHADO | LISTO_PARA_RECOGER (llegó a la agencia o está listo en tienda) | CANCELADO | PENDIENTE_PAGO | PAGADO | ENTREGADO. 2) DATOS DE ENVÍO (sin cambiar estado o junto con él): guia (código de seguimiento), clave (clave de recojo de la agencia), agenciaId (id de buscar_agencias; guarda nombre y dirección) o agenciaTexto + courier (agencia escrita a mano), tipoEntrega (DOMICILIO | AGENCIA | RECOJO), documento (DNI de quien recoge), telefonoRecibe, costoEnvio (recalcula el total y el saldo; solo pedidos con montos). AVISO AL CLIENTE: cambiar el estado NO avisa por defecto; solo con avisar=true Y si ese aviso está encendido en Envíos → Avisos al cliente (configurar_envios notifications: DESPACHADO, LISTO_PARA_RECOGER, ENTREGADO, CANCELADO, PAGO_COMPLETO al pasar a PAGADO). El resultado dice en `aviso` si se envió o por qué no (aviso apagado, cliente en no contactar, ventana de 24 h de Meta). Si pones guía/clave y estado en la misma llamada, el aviso ya sale con esos datos. Para registrar un ADELANTO o SALDO no cambies el estado a PAGADO: usa registrar_pago_pedido. Los pedidos de la TIENDA WEB (origen TIENDA_WEB) se gestionan igual, y en sus avisos {seguimiento} lleva el enlace a la página del pedido. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["codigo"],
        properties: {
          codigo: { type: "string", description: "código o id del pedido" },
          estado: { type: "string" },
          nota: { type: "string" },
          avisar: { type: "boolean", description: "true = enviar al cliente el aviso de ese estado (si está encendido en Envíos)" },
          guia: { type: "string", description: "código de seguimiento; '' lo borra" },
          clave: { type: "string", description: "clave de recojo; '' la borra" },
          tipoEntrega: { type: "string", description: "DOMICILIO | AGENCIA | RECOJO" },
          agenciaId: { type: "string", description: "id devuelto por buscar_agencias" },
          agenciaTexto: { type: "string", description: "agencia escrita a mano (courier sin catálogo)" },
          courier: { type: "string" },
          documento: { type: "string", description: "DNI de quien recoge" },
          telefonoRecibe: { type: "string" },
          costoEnvio: { type: "number", description: "nuevo costo de envío; recalcula total y saldo" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "registrar_pago_pedido",
      description: "Registra A MANO un pago de un pedido con montos (negocios con «Envíos» encendido): el ADELANTO, el SALDO o el total. Úsala cuando el dueño confirma que recibió el dinero y la validación automática no lo acreditó (sin ValidPay, efectivo, depósito visto por él). Efectos: suma el pago, deja el pedido en PAGO_PARCIAL o PAGADO (y mueve el estado si aún no se despachó), REACTIVA el bot si el chat estaba pausado por ese pago, y envía al cliente el aviso «Adelanto recibido» o «Pago completo» si está encendido en Envíos → Avisos (el resultado lo dice en `aviso`). {codigo, monto (número, en la moneda del negocio), metodo? (yape, plin, transferencia, efectivo…), tipo? (ADELANTO | SALDO | TOTAL | OTRO; si falta se deduce), nota?}. No acepta pedidos sin montos (ahí se usa actualizar_pedido estado=PAGADO), cancelados ni ya pagados. Antes de llamarla revisa listar_pedidos codigo=… (pagado y saldo) y pide confirmación del monto: un pago registrado no se borra desde aquí. Sirve igual para el SALDO de un pedido de la tienda web (el saldo no se paga en línea).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["codigo", "monto"],
        properties: {
          codigo: { type: "string", description: "código o id del pedido" },
          monto: { type: "number" },
          metodo: { type: "string" },
          tipo: { type: "string", description: "ADELANTO | SALDO | TOTAL | OTRO" },
          nota: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_agencias",
      description: "Busca AGENCIAS de courier (hoy el catálogo de Shalom, ~560 agencias de todo el Perú) por zona o nombre: departamento, provincia, distrito, nombre de la agencia o dirección. Búsqueda aproximada (tildes, mayúsculas y errores pequeños no importan). Devuelve hasta 8 por página con id, nombre, dirección, horario, teléfono y `coincidencia` (exacta | parcial | debil: 'debil' solo se parece, confírmala). Paginado con offset/siguienteOffset. El catálogo es común a la plataforma: se copia de la lista pública de Shalom y se refresca solo cada 24 h (ver_configuracion → envios.catalogoAgencias dice cuántas hay y cuándo se actualizó); no es una API oficial y no cotiza fletes ni rastrea envíos. El AGENTE usa esta misma búsqueda con los clientes cuando el negocio tiene envío por agencia encendido (configurar_envios). El id sirve para actualizar_pedido agenciaId. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["consulta"],
        properties: { consulta: { type: "string", description: "zona o nombre, ej. 'chiclayo', 'av parra arequipa'" }, offset: { type: "number" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_envios",
      description: "ENVÍOS del rubro COMERCIAL (Empresa → pestaña Envíos; nace APAGADO y apagado todo sigue como siempre). `data` es PARCIAL y se FUSIONA con lo guardado (los objetos se combinan; las listas se reemplazan): {enabled?, types?: {domicilio?: {enabled, cost (número, se SUMA al total)}, agencia?: {enabled, couriers? (con catálogo: ['SHALOM']), otrosCouriers? (string[], otras couriers anotadas como texto), costMode ('INCLUIDO' el flete va en el precio | 'FIJO' se suma `cost` | 'PAGA_EN_DESTINO' el cliente lo paga al recoger), cost?}, recojo?: {enabled}}, askDocument? (pedir DNI de quien recoge en agencia), charge?: {domicilio?, agencia?, recojo?} cada uno {mode ('SEGUN_MODO' el modo de cobro de Pagos | 'TOTAL' todo antes | 'ADELANTO' adelanto al pedir y saldo después | 'CONTRA_ENTREGA'), advanceMode? ('FIXED' monto fijo | 'PERCENT' % del total | 'SHIPPING' solo el envío), advanceValue?}, pickupKeyRelease? ('AL_DESPACHAR' | 'AL_PAGAR_SALDO': cuándo el cliente puede ver la clave de recojo), handoffOnOrder?: {domicilio?, agencia?, recojo?} (booleanos, apagados al nacer: con true, apenas el agente registra un pedido de ese tipo de entrega el SISTEMA pasa el chat a un asesor y avisa al dueño «🛒 Pedido por coordinar» con link al chat; el bot deja de responder a ese cliente hasta reactivarlo, así que si ese tipo cobra adelanto lo cobra el asesor), notifications?: {DESPACHADO?, LISTO_PARA_RECOGER?, ENTREGADO?, CANCELADO?, ADELANTO_RECIBIDO?, PAGO_COMPLETO?} cada uno {enabled, message ('' = plantilla de fábrica)}}. Plantillas: variables {nombre} {pedido} {total} {pagado} {saldo} {agencia} {direccionAgencia} {guia} {clave} {courier} {seguimiento} (enlace a la página del pedido; solo los pedidos de la tienda web lo tienen) y variantes {Hola|Buenas}; una línea cuyas variables salen vacías se omite; {clave} sale vacía mientras no corresponda entregarla. QUÉ CAMBIA al encender: el agente ofrece los tipos de entrega encendidos, busca agencias (buscar_agencias), registra el pedido con su envío, SUMA el costo al total, cobra lo que toca (adelanto o saldo) y valida comprobantes por ese monto; el pedido guarda agencia, DNI, guía, clave, pagado y saldo. Cuándo ofrecer agencia o cómo pedir el adelanto lo redacta el dueño en el PROMPT del agente (configurar_agente), no hay reglas fijas. La validación AUTOMÁTICA del adelanto requiere ValidPay; sin ValidPay el dueño registra el pago con registrar_pago_pedido o en Pedidos. Devuelve `conEstaConfiguracion` (frases de lo que hará el agente): muéstraselas al dueño. TIENDA WEB: estas mismas reglas (tipos de entrega, costos, DNI y cobro) gobiernan el checkout de la tienda web de productos físicos (configurar_tienda physical); la opción contra entrega solo sale en la web si además physical.codEnabled=true. Solo rubro comercial. Llámala tras confirmación, mostrando antes qué va a cambiar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: { data: { type: "object", additionalProperties: true } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_cita",
      description: "Crea una CITA/reserva para un cliente (teléfono o id) y un servicio (producto por id o nombre) con fecha-hora ISO (zona del negocio). Valida disponibilidad y programa los recordatorios. Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["cliente", "servicio", "inicio"], properties: { cliente: { type: "string" }, servicio: { type: "string" }, inicio: { type: "string", description: "ISO, ej. 2026-10-20T15:00:00-05:00" }, modalidad: { type: "string" }, notas: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_cita",
      description: "Cambia el estado de una cita (listar_citas → codigo): SOLICITADA | CONFIRMADA | CANCELADA | COMPLETADA, o la REPROGRAMA con `inicio` (ISO). Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["codigo"], properties: { codigo: { type: "string", description: "código o id de la cita" }, estado: { type: "string" }, inicio: { type: "string", description: "nueva fecha-hora ISO (reprogramar)" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "bloquear_horario",
      description: "Bloquea un rango de la agenda (vacaciones, feriado, almuerzo): el bot no ofrece citas ahí. {inicio, fin} ISO, motivo opcional. Para ver/quitar bloqueos: listar=true o quitarId.",
      parameters: { type: "object", additionalProperties: false, properties: { inicio: { type: "string" }, fin: { type: "string" }, motivo: { type: "string" }, listar: { type: "boolean" }, quitarId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_citas",
      description: "Citas/reservas (rubros servicios/inmobiliaria) por rango y estado (SOLICITADA, CONFIRMADA, CANCELADA, COMPLETADA).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { desde: { type: "string" }, hasta: { type: "string" }, estado: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_catalogo_anuncios",
      description:
        "CATÁLOGO DE ANUNCIOS (atribución Meta CTWA): las entradas que mapean IDs o títulos de anuncios a una descripción amigable (la que se muestra en los leads y el reporte por anuncio), con su producto vinculado y sus ACCIONES CRM al llegar el lead (etiquetas, tablero/columna).",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_eventos_meta",
      description:
        "COMPRAS REPORTADAS A META (Conversions API): las últimas ventas enviadas o intentadas, con su estado (SENT enviada, PENDING en cola, FAILED fallida, SKIPPED omitida), el motivo cuando no salió, el anuncio al que se atribuyó, si tenía clic de anuncio, el monto y el cliente. Incluye el resumen de los últimos 30 días. Solo lectura; úsala para responder '¿se está trackeando?', '¿por qué Meta no cuenta mis ventas?' o '¿se reportó la compra de X?'.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { limite: { type: "number", description: "Cuántas mostrar (por defecto 20, máximo 100)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_anuncio",
      description:
        "Crea/edita/elimina una entrada del CATÁLOGO DE ANUNCIOS. Crear: {description, matchers: [ids o títulos EXACTOS como llegan del anuncio], productId?|productName?, etiquetas?, tablero?, columna?}. Editar: {id, description?, matchers?, productId?|productName?, etiquetas?, tablero?, columna?}. Eliminar: {id, eliminar: true}. El producto vinculado hace que el lead que llegue por ese anuncio entre con ese producto como PRODUCTO EN FOCO. ACCIONES CRM AL LLEGAR (primer mensaje del lead desde ese anuncio): etiquetas (nombres o ids; [] o null las quita) y tablero+columna (nombres o ids; null quita) — p. ej. etiqueta 'Origen: Meta Ads' y columna 'Nuevo lead'. PREFIERE productId (de listar_productos, infalible); productName hace match tolerante (\"\" desvincula). Varios matchers pueden apuntar a la misma descripción. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "id de la entrada (editar/eliminar)" },
          description: { type: "string" },
          matchers: { type: "array", items: { type: "string" } },
          productId: { type: "string", description: "ID del producto a vincular (preferido; de listar_productos)" },
          productName: { type: "string", description: "Alternativa: nombre del producto (match tolerante; \"\" desvincula)" },
          etiquetas: { type: "array", items: { type: "string" }, description: "Etiquetas a asignar al lead al llegar (nombres o ids); [] las quita" },
          tablero: { type: "string", description: "Tablero del CRM al que mover al lead (nombre o id); null quita" },
          columna: { type: "string", description: "Columna del tablero (nombre o id)" },
          eliminar: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_campanas",
      description: "Campañas de envío masivo con sus stats (enviados, fallidos, total, estado).",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_campana",
      description:
        "Crea una campaña de envío masivo de WhatsApp EN BORRADOR (no envía nada). La audiencia se arma con filtros combinables (tagIds del CRM, funnelStatus NUEVO|INTERESADO|ESPERANDO_PAGO|PAGADO|ENTREGADO, adSourceId del catálogo de anuncios) y/o phones explícitos. sendConfig controla el ritmo anti-ban y es PARCIAL (lo que no mandes toma el default seguro: 45–90 s entre contactos, pausa 180–300 s cada 10, tope 60/día, horario 09:00–21:00): intervalSec/intervalMaxSec (RANGO aleatorio en segundos entre contactos), pauseEvery + pauseSec/pauseMaxSec (pausa larga cada N), dailyLimit (tope diario que cuenta TODAS las campañas del negocio; con 0 no hay tope), sendFrom/sendUntil (HH:mm; SIN horario el tope reanuda a MEDIANOCHE), excludeMuted (no molestar a quienes están en atención humana, default true). Antes de crear, usa previsualizar_audiencia_campana para saber cuántos contactos reales saldrán. PASOS (opcional, `pasos`): secuencia por contacto en orden: {tipo:'mensaje', mensajes:[...]} | {tipo:'esperar', segundos} | {tipo:'etiquetar', agregar:[nombres], quitar:[nombres]} | {tipo:'mover_crm', tablero, columna} | {tipo:'modo_humano', avisarDueno?}; si no mandas pasos, se usa un único paso de mensaje con `mensajes`. etiquetasContexto / quitarEtiquetasContexto (nombres) se aplican a cada contacto alcanzado. Devuelve el total de contactos y un resumen interpretado del plan de envío: MUÉSTRASELO al usuario. Flujo seguro: previsualizar_audiencia_campana → crear borrador → enviar_prueba_campana al número del dueño → confirmación explícita → iniciar_campana → ver_campana para el seguimiento. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["name", "mensajes", "audiencia"],
        properties: {
          name: { type: "string" },
          mensajes: {
            type: "array",
            description: "Secuencia a enviar a cada contacto (1-10). {nombre} se sustituye por el nombre del contacto.",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                type: { type: "string", description: "text | image | video | audio | document | sticker (sticker: mediaUrl de la galería, listar_recursos tipo STICKER)" },
                text: { type: "string", description: "Texto del mensaje o caption de la multimedia" },
                mediaUrl: { type: "string", description: "URL de un adjunto de esta conversación o archivo ya subido" },
              },
            },
          },
          audiencia: {
            type: "object",
            additionalProperties: false,
            properties: {
              tagIds: { type: "array", items: { type: "string" }, description: "IDs de etiquetas del CRM (ver_crm)" },
              funnelStatus: { type: "string", description: "Etapa del embudo (ej. INTERESADO)" },
              adSourceId: { type: "string", description: "ID del anuncio de origen (catálogo de anuncios)" },
              phones: { type: "array", items: { type: "string" }, description: "Teléfonos explícitos a incluir" },
            },
          },
          sendConfig: {
            type: "object",
            additionalProperties: false,
            properties: {
              intervalSec: { type: "number" },
              intervalMaxSec: { type: "number" },
              pauseEvery: { type: "number" },
              pauseSec: { type: "number" },
              pauseMaxSec: { type: "number" },
              dailyLimit: { type: "number" },
              sendFrom: { type: "string", description: "HH:mm" },
              sendUntil: { type: "string", description: "HH:mm" },
              excludeMuted: { type: "boolean" },
            },
          },
          contextProductId: { type: "string", description: "Producto en foco: el agente sabrá de qué producto hablar cuando respondan" },
          contextTagIds: { type: "array", items: { type: "string" }, description: "Etiquetas (ids) a aplicar a cada contacto alcanzado" },
          etiquetasContexto: { type: "array", items: { type: "string" }, description: "Etiquetas (NOMBRES) a aplicar a cada contacto alcanzado" },
          quitarEtiquetasContexto: { type: "array", items: { type: "string" }, description: "Etiquetas (NOMBRES) a quitar a cada contacto alcanzado" },
          pasos: { type: "array", items: { type: "object" }, description: "Secuencia por contacto: mensaje | esperar | etiquetar | mover_crm | modo_humano (ver descripción)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_campana",
      description:
        "Modifica una campaña EN BORRADOR (las lanzadas solo admiten cambiar el nombre). `data` PARCIAL: {name?, pasos? (reemplaza la secuencia completa; mismo formato que crear_campana), audiencia? (mismos filtros; reemplaza la audiencia), sendConfig? (se fusiona), contextProductId?, etiquetasContexto?, quitarEtiquetasContexto? (nombres; reemplazan)}. Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId", "data"], properties: { campaignId: { type: "string" }, data: { type: "object" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_campana",
      description: "Elimina una campaña (borrador, terminada o cancelada; una en curso primero se detiene). Irreversible: SOLO tras confirmación explícita con el nombre.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId"], properties: { campaignId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "aprobar_comprobante",
      description:
        "APRUEBA un comprobante de pago del chat (listar_comprobantes → id) y lo marca como venta: opcionalmente lo asocia a un producto (productId o nombre) y al teléfono del pagador. ANTES de aprobar revisa que el `producto` del comprobante corresponda al `monto`: si listar_comprobantes trae `productoSugerido` (pago de la oferta posventa: el cliente ya compró un producto y pagó el que se le ofreció después), dile al dueño y aprueba pasando ese `producto`; se entrega el producto con el que queda el comprobante. Además ENVÍA LA ENTREGA por el chat del cliente (mensaje de acceso + archivos + mensajes adicionales del producto, igual que el agente al validar) si el comprobante tiene producto digital y cliente; con entrega MANUAL o sin producto NO envía nada y lo dice en 'entrega' (usa enviar_respuesta_rapida con la respuesta de entrega). Funciona aunque el chat esté en atención humana. PEDIDOS: si el cliente tiene un pedido con cobro pendiente, el pago se le acredita solo. Si tiene MÁS DE UNO posible (listar_comprobantes lo muestra en `pedidosPosibles`, incluido uno que venció hace poco) y no hay una señal clara, la aprobación se detiene y devuelve los candidatos: pregúntale al dueño a cuál corresponde y repite con `pedido` (código, id o referencia externa). Un pedido que se canceló por vencimiento hace poco se reabre al acreditarle el pago y se avisa al sistema externo, que decide. Irreversible: muestra monto, pagador, producto y pedido y pide confirmación explícita antes. Ejemplo: {receiptId:'…', pedido:'PED-74110BQG'}.",
      parameters: { type: "object", additionalProperties: false, required: ["receiptId"], properties: { receiptId: { type: "string" }, producto: { type: "string", description: "id o nombre del producto (opcional)" }, telefonoPagador: { type: "string", description: "teléfono del cliente (opcional)" }, pedido: { type: "string", description: "código, id o referencia externa del pedido al que corresponde el pago (solo si hay más de uno posible)" }, pedidoWeb: { type: "string", description: "id del pedido de la TIENDA WEB al que corresponde este pago suelto (de listar_comprobantes → posiblesPedidosWeb). Con esto el pago se aprueba y la entrega sale por la tienda; no uses producto ni telefonoPagador." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "rechazar_comprobante",
      description: "RECHAZA un comprobante pendiente del chat con un motivo (el cliente puede recibir aviso según el flujo). Llámala SOLO tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["receiptId", "motivo"], properties: { receiptId: { type: "string" }, motivo: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ignorar_comprobante",
      description: "Marca un comprobante pendiente como IGNORADO (no es un pago real: captura repetida, prueba, spam). Llámala SOLO tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["receiptId"], properties: { receiptId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "asociar_comprobante",
      description: "Asocia un comprobante a un producto (id o nombre) y/o al teléfono del pagador sin cambiar su estado (para ordenar antes de aprobar; p. ej. cuando listar_comprobantes trae `productoSugerido`). No envía ninguna entrega.",
      parameters: { type: "object", additionalProperties: false, required: ["receiptId"], properties: { receiptId: { type: "string" }, producto: { type: "string" }, telefonoPagador: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_prueba_campana",
      description:
        "Envía la secuencia de una campaña EN BORRADOR a UN número de prueba (el del dueño), sin tocar la audiencia ni las stats. Recomiéndala SIEMPRE antes de iniciar_campana. NEGOCIO CON VARIAS LÍNEAS de WhatsApp: `linea` elige por cuál sale (nombre de la línea, su id o 'principal'); si no la mandas sale por la línea con más contactos de la audiencia. Si esa línea está desconectada o apagada devuelve un error que lo dice («La línea X está desconectada») sin intentar el envío: ofrece otra línea. La prueba nunca crea un chat: si el número de prueba no tiene chat en esa línea, salen solo los mensajes. La respuesta dice por qué línea salió.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["campaignId", "phone"],
        properties: {
          campaignId: { type: "string" },
          phone: { type: "string" },
          linea: { type: "string", description: "Solo con varias líneas: nombre de la línea, su id o 'principal'. Opcional." },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "iniciar_campana",
      description:
        "LANZA una campaña en borrador: comienza el envío masivo REAL e IRREVERSIBLE a toda la audiencia. Llámala ÚNICAMENTE después de mostrarle al usuario el total de contactos + el resumen del plan de envío Y de que él confirme explícitamente el lanzamiento. Ante la duda, NO la llames. Solo puede haber UNA campaña en curso por negocio (mismo número de WhatsApp): si otra está corriendo, devuelve error con su nombre.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["campaignId"],
        properties: { campaignId: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "previsualizar_audiencia_campana",
      description:
        "Cuenta cuántos contactos recibirían una campaña de WhatsApp con esa audiencia (misma forma que crear_campana.audiencia: tagIds, funnelStatus, adSourceId, phones) aplicando las MISMAS exclusiones del lanzamiento (no contactar, atención humana si excludeMuted, duplicados, números inválidos) y devuelve una muestra. Úsala ANTES de crear_campana para que el dueño sepa el total real. No escribe nada. NEGOCIO CON VARIAS LÍNEAS de WhatsApp: devuelve además `porLinea` (cuántos contactos salen por cada línea, si está conectada, su tope por hora y cuánto lleva usado), `sinLinea` (contactos sin chat en ninguna línea: NO se les envía) y `lineaApagada`; cada contacto sale siempre por la línea de su chat. Muéstrale ese reparto al dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["audiencia"],
        properties: {
          audiencia: { type: "object", description: "{tagIds?, funnelStatus?, adSourceId?, phones?}" },
          excludeMuted: { type: "boolean", description: "default true (igual que la campaña)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_campana",
      description:
        "Detalle y SEGUIMIENTO de una campaña de WhatsApp (listar_campanas → id): estado, plan de envío interpretado, pasos en texto, ritmo (sendConfig), progreso (enviados/fallidos/pendientes), cuándo sale el próximo contacto y POR QUÉ espera (pausa entre lotes, tope diario, fuera de horario, pausada por fallos seguidos, tope por hora de la línea, línea desconectada), los últimos fallidos con su motivo y los omitidos (con varias líneas: contactos sin chat en ninguna línea o con la línea apagada). Úsala cuando el dueño pregunte cómo va, por qué está detenida o cuántos faltan.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId"], properties: { campaignId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "pausar_campana",
      description: "Pausa una campaña EN CURSO (deja de tomar contactos; lo enviado no se deshace). Reversible con reanudar_campana. Llámala cuando el dueño lo pida.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId"], properties: { campaignId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "reanudar_campana",
      description:
        "Continúa una campaña PAUSADA (manual o automática por fallos) desde donde quedó, con el mismo ritmo. Si se pausó por fallos seguidos, pide al dueño que confirme que su WhatsApp sigue conectado antes. Falla si otra campaña del negocio ya está en curso.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId"], properties: { campaignId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "cancelar_campana",
      description:
        "CANCELA definitivamente una campaña en curso o pausada: los pendientes NO se enviarán y no se puede reanudar (lo ya enviado queda). Irreversible: SOLO tras confirmación explícita con el nombre de la campaña. Para una pausa temporal usa pausar_campana.",
      parameters: { type: "object", additionalProperties: false, required: ["campaignId"], properties: { campaignId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "gestionar_suscripcion",
      description:
        "SUSCRIPCIONES (rubro STREAMER): accion 'crear' {cliente (teléfono o id), producto (id o nombre), plan?, vence? (ISO) o duracionDias?, monto?, nota?} | 'renovar' {subscriptionId} (extiende según su plan y reprograma el aviso de vencimiento) | 'cancelar' {subscriptionId}. listar_suscripciones da los ids. Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["accion"], properties: { accion: { type: "string", description: "crear | renovar | cancelar" }, subscriptionId: { type: "string" }, cliente: { type: "string" }, producto: { type: "string" }, plan: { type: "string" }, vence: { type: "string" }, duracionDias: { type: "number" }, monto: { type: "string" }, nota: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_inventario_streaming",
      description: "INVENTARIO de cuentas/credenciales de streaming (rubro STREAMER): resumen por producto (disponibles/asignadas/caídas/deshabilitadas) y, con productId, la lista (sin contraseñas completas).",
      parameters: { type: "object", additionalProperties: false, properties: { productId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "actualizar_inventario_streaming",
      description:
        "Gestiona credenciales de streaming: accion 'agregar' {producto (id o nombre), items: [{email?, username?, password?, profileName?, pin?, optionLabel? (perfil/plan), note?}]} | 'editar' {credentialId, data: {mismos campos, status?: AVAILABLE|DOWN|DISABLED}} | 'eliminar' {credentialId}. Las contraseñas se guardan tal cual (el bot las entrega al vender). Llámala tras confirmación.",
      parameters: { type: "object", additionalProperties: false, required: ["accion"], properties: { accion: { type: "string" }, producto: { type: "string" }, items: { type: "array", items: { type: "object" } }, credentialId: { type: "string" }, data: { type: "object" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_reportes",
      description:
        "REPORTES programados del dashboard por correo/WhatsApp: sin `data` devuelve la config actual; con `data` PARCIAL {email?, waPhone?, dailyEnabled?, weeklyEnabled?, monthlyEnabled?, sendHour? (0-23)} la actualiza; con `prueba`: 'daily'|'weekly'|'monthly' envía uno de prueba ahora. Llámala tras confirmación cuando cambies algo.",
      parameters: { type: "object", additionalProperties: false, properties: { data: { type: "object" }, prueba: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_flujos",
      description: "Lista los FLUJOS de chatbot del negocio (id, nombre, activo, disparador en palabras, nº de bloques, link /flujos/<id>). Úsala cuando el dueño pregunte qué flujos tiene o antes de editar/activar uno. Para ver los bloques de uno usa ver_flujo; para crear o cambiar, ver_bloques_flujo → crear_flujo / editar_flujo.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_bloques_flujo",
      description:
        "LEE antes de diseñar o editar un flujo (siempre, aunque creas recordarlo): devuelve los BLOQUES disponibles (tipos, campos de data, salidas y QUÉ VE EL CLIENTE en cada uno), las reglas obligatorias del grafo, las facilidades de crear_flujo (nombres en vez de ids, posiciones e ids de opción automáticos), un EJEMPLO COMPLETO válido para copiar su forma, y los DATOS REALES del negocio (tableros y columnas del CRM, etiquetas, servicios con agenda, anuncios, otros flujos, modo del bot) con sus ids. Sin esto NO sabes qué bloques existen ni qué ids usar.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_flujo",
      description: "Muestra un flujo existente {flowId (id o nombre)}: resumen legible bloque por bloque (con nombres de columnas/etiquetas y qué recibe el cliente en cada pregunta) y el JSON completo {trigger, nodes, edges}. Llámala SIEMPRE antes de editar_flujo y parte de ese JSON conservando ids (de nodos y de opciones) y posiciones de lo que no cambie.",
      parameters: { type: "object", additionalProperties: false, required: ["flowId"], properties: { flowId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_flujo",
      description:
        "CREA un flujo de chatbot completo {nombre*, descripcion?, trigger, nodes*, edges*, soloValidar?, activar?}. SECUENCIA: ver_bloques_flujo (y ver_crm si usa tablero/etiquetas) → proponer al dueño en lenguaje llano lo que recibirá el cliente → confirmación → crear_flujo soloValidar=true → crear_flujo. trigger = {onAnyMessage, keywords[], onFirstMessageOfDay, onFirstMessageEver, reactivationMinutes, onAdLead (lead que llega desde un anuncio de Meta), anuncios[] (descripciones o ids del catálogo; vacío = cualquier anuncio)}. nodes/edges siguen EXACTAMENTE los bloques, reglas y EJEMPLO de ver_bloques_flujo. Facilidades: position opcional (se ordena solo), ids de edge y de opciones opcionales, y referencias POR NOMBRE: crm-move {tablero, columna}; crm-add-tags/crm-remove-tags {etiquetas:[nombres]}; book-appointment/validate-payment {producto}; condition {etiqueta}; flow-control {flujo}. Bloque answers: el message es SOLO la pregunta; las opciones se muestran numeradas al cliente automáticamente y se aceptan por número o nombre — NO escribas la lista en el message ni crees opciones «1»,«2». Bloque poll: igual pero como ENCUESTA nativa de WhatsApp (botones, 2-12 opciones distintas). El servidor valida todo (zod + grafo + que los ids existan + modo del bot) y devuelve errores concretos: corrígelos y vuelve a llamar. soloValidar=true comprueba y devuelve el resumen SIN guardar (úsalo antes de guardar). El flujo se guarda INACTIVO (link /flujos/<id> para revisarlo); activar=true lo enciende en la misma llamada SOLO si el usuario lo pidió explícitamente. Llámala tras confirmación del usuario.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["nombre", "nodes", "edges"],
        properties: {
          nombre: { type: "string", description: "Nombre único del flujo (máx 60)" },
          descripcion: { type: "string" },
          trigger: { type: "object", description: "Disparador {onAnyMessage, keywords[], onFirstMessageOfDay, onFirstMessageEver, reactivationMinutes, onAdLead (alguien que escribe desde un anuncio de Meta: cada clic, lead nuevo o cliente que vuelve), anuncios[] (descripciones o ids del catálogo para restringir; vacío = cualquier anuncio)}" },
          nodes: { type: "array", items: { type: "object" }, description: "Nodos {id, type, data, position?} (ver ver_bloques_flujo)" },
          edges: { type: "array", items: { type: "object" }, description: "Aristas {id?, source, sourceHandle, target}" },
          soloValidar: { type: "boolean", description: "true = validar y resumir sin guardar" },
          activar: { type: "boolean", description: "true = activar tras crear (solo si el usuario lo pidió)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_flujo",
      description:
        "EDITA un flujo existente {flowId* (id o nombre), nombre?, descripcion?, trigger?, nodes?, edges?, soloValidar?}. Si mandas nodes/edges REEMPLAZAN el grafo COMPLETO (lo que no incluyas desaparece): primero ver_flujo, parte de su JSON y conserva ids de nodos, ids de opciones (los edges usan opt:<id>) y posiciones de lo que no cambie. Para simplificar un answers con opciones duplicadas («1» y «Página web» al mismo destino), deja una sola opción por rama con su nombre: el número ya se acepta solo. Mismas facilidades y validación que crear_flujo; usa soloValidar=true antes de guardar. Si el flujo estaba ACTIVO y queda con errores, se desactiva solo y se te informa. Sin nodes/edges solo cambia nombre/descripción/disparador. Llámala tras confirmación del usuario.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["flowId"],
        properties: {
          flowId: { type: "string" },
          nombre: { type: "string" },
          descripcion: { type: "string" },
          trigger: { type: "object" },
          nodes: { type: "array", items: { type: "object" } },
          edges: { type: "array", items: { type: "object" } },
          soloValidar: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "activar_flujo",
      description: "Activa o desactiva un flujo de chatbot {flowId (id o nombre), activo}. Al activar se valida con el modo actual del bot (to-agent solo en HYBRID): si tiene errores NO se activa y se devuelven para corregirlos con editar_flujo. Recuerda: los flujos solo corren con el bot en modo FLOW o HYBRID (configurar_empresa botMode); en FLOW el bot calla si ningún flujo se dispara, en HYBRID responde el agente IA. Avisa al dueño si el flujo tiene disparador onAnyMessage/onAdLead porque empezará a responder a leads reales de inmediato. Llámala tras confirmación explícita.",
      parameters: { type: "object", additionalProperties: false, required: ["flowId", "activo"], properties: { flowId: { type: "string" }, activo: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_pixel_tienda",
      description: "Enciende o apaga el PÍXEL de Meta en la tienda web {activo} y, aparte, el envío del RECORRIDO de la tienda a Meta por Conversions API {recorridoAMeta}: visitas, vistas de producto, carrito, inicio de checkout, método de pago y videos, con el mismo event_id del píxel para que Meta no los cuente doble (apagado por defecto; la compra se reporta siempre, con o sin esto). Requiere que Meta CAPI ya esté configurado en Integraciones (token y Dataset ID se gestionan SOLO desde el panel). Sin parámetros devuelve el estado.",
      parameters: { type: "object", additionalProperties: false, properties: { activo: { type: "boolean" }, recorridoAMeta: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_suscripciones",
      description: "Suscripciones de streaming: filtro 'active' (vigentes), 'due' (por vencer en 7 días) o 'expired' (vencidas).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { filtro: { type: "string", description: "active | due | expired" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_recordatorios_programados",
      description:
        "Recordatorios (seguimientos, citas, renovaciones) con fecha y cliente. Un ítem con `enEspera` («línea desconectada» o «línea apagada») NO está atrasado por la cola: espera a que su línea de WhatsApp vuelva (ver_lineas_whatsapp). Por defecto los PENDIENTES: devuelve el TOTAL real, cuántos van ATRASADOS (más de 1 h) y por tipo, y cada ítem con su id, paso de la secuencia y atrasoMin (minutos desde su hora planificada) — los ids sirven para cancelar_recordatorios; filtra con phone, tipo, productId o atrasadosMasDeHoras. PAGINADO: cada llamada devuelve una página (limit, máx 100) con total, pagina, paginas, hayMas y siguientePagina; para ver TODOS repite la llamada con pagina=siguientePagina (mismos filtros) hasta que hayMas sea false — nunca digas que «solo hay 100»: mira total. Un ítem con pospuesto:true es un mensaje que el CLIENTE pidió para esa fecha («escríbeme el sábado», función Posponer de Seguimiento inteligente): no es un atraso ni un paso de la secuencia. Con estado=SENT devuelve los ENVIADOS en un rango (desde/hasta ISO) más un RESUMEN para analizar ráfagas: envíos por hora, separación mínima/promedio entre envíos consecutivos y por tipo — úsalo para verificar que los recordatorios de la apertura (p. ej. 7am) salieron dispersos y espaciados. estado=FAILED o CANCELLED muestra el motivo. CICLO NORMAL (no es un fallo ni son duplicados): cada mensaje del cliente CANCELA su serie pendiente («El cliente respondió») y cada respuesta del agente programa una serie NUEVA («Se reprogramó tras la respuesta del agente» cancela la anterior), así que un cliente que conversó varios minutos deja VARIAS series canceladas seguidas y a lo sumo UNA activa; nunca hay dos series activas del mismo tipo. Otros motivos: «El chat pasó a un asesor» (se pausó el bot: panel, enviar_mensaje_cliente o atencion_humana; se repone al reactivarlo), «El cliente compró», «Se registró el pago del pedido», «Se reinició la conversación», «el cliente pidió no ser contactado», «Cancelado por el dueño». Un cliente SIN ningún recordatorio pendiente casi siempre está o estuvo en atención humana: revísalo con listar_conversaciones antes de hablar de un fallo. Los cancelados antes del 10-dic-2026 pueden venir sin motivo. Además, en CANCELLED, «colapsado…» o «venció…» es la COLA descartando pasos viejos a propósito (no es un fallo): cuando varios pasos de un cliente están vencidos sale solo el más reciente; «Omitido por revisión IA: …» es la revisión con IA de Seguimiento inteligente, que leyó el chat y decidió no enviar ESE paso (el motivo va en el texto).",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          limit: { type: "number", description: "filas por página, máx 100 (default 50)" },
          pagina: { type: "number", description: "página a leer, desde 1 (default 1). Usa siguientePagina de la respuesta anterior para seguir leyendo." },
          estado: { type: "string", enum: ["PENDING", "SENT", "FAILED", "CANCELLED"], description: "default PENDING" },
          desde: { type: "string", description: "ISO (solo con estado≠PENDING); default: últimas 24 h" },
          hasta: { type: "string", description: "ISO (solo con estado≠PENDING)" },
          phone: { type: "string", description: "solo PENDING: teléfono o id del cliente" },
          tipo: { type: "string", enum: LISTABLE_TYPES, description: "solo PENDING: filtrar por tipo" },
          productId: { type: "string", description: "solo PENDING: uuid del producto" },
          atrasadosMasDeHoras: { type: "number", description: "solo PENDING: solo los que llevan más de N horas de atraso respecto a su hora planificada" },
          soloAtrasados: { type: "boolean", description: "solo PENDING: solo los que llevan más de 1 h de atraso (lo mismo que cuenta 'atrasados')" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_recordatorio",
      description:
        "EDITA el contenido de UN recordatorio PENDIENTE (id de listar_recordatorios_programados): el texto (mensaje), la multimedia (mediaUrl http(s) de imagen/video/audio/PDF, o quitarMultimedia=true para dejarlo solo texto) y/o la hora de envío (enviarEn ISO futuro; también mueve su hora planificada). Parcial: envía solo lo que cambia; el texto reemplaza al anterior completo (pide/escribe la versión final; admite variantes {Hola|Buenas}; el nombre del cliente ya está reemplazado, escríbelo literal si lo quieres). AVISO para carrito/visto: si el cliente vuelve a escribir, el bot recrea la secuencia y el cambio se pierde (los manuales se conservan). Para cambiar MUCHOS recordatorios a la vez no edites uno por uno: cambia la secuencia (configurar_recordatorios o reminderConfig del producto) — eso aplica a los que se programen desde ahora. Llámala SOLO tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", description: "id del recordatorio pendiente" },
          mensaje: { type: "string", description: "texto final completo" },
          mediaUrl: { type: "string", description: "URL http(s) de la multimedia (archivo de producto, recurso de listar_recursos o adjunto)" },
          mediaType: { type: "string", enum: ["image", "video", "audio", "pdf", "document", "sticker"], description: "tipo del adjunto (default según extensión)" },
          quitarMultimedia: { type: "boolean", description: "true = quita la multimedia actual" },
          enviarEn: { type: "string", description: "nueva fecha-hora ISO futura (ej. 2026-11-02T18:30:00-05:00)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_en_drive",
      description:
        "BÚSQUEDA EN GOOGLE DRIVE: busca dentro de las carpetas públicas de Drive que forman la ENTREGA de un producto (los links de digitalDelivery.instructions y followupMessages), en TODOS los niveles, usando un ÍNDICE EN MEMORIA por producto (nombres, rutas, tamaños e ids; nada se guarda en la base) que el servidor rehace cada DRIVE_INDEX_REFRESH_HOURS (12 h) y cuando cambian los links de la entrega; tras un reinicio se carga al instante de una copia en disco (no queda vacío), y si un producto aún no tiene índice el agente no niega: pide al cliente que espere; mientras se construye busca en vivo. Búsqueda aproximada: sin importar mayúsculas, tildes, orden ni errores pequeños ('daddy yanke' encuentra 'Daddy Yankee'). Sin `busqueda` ni `carpetaId` devuelve los accesos de la entrega y el estado del índice; con `busqueda` devuelve archivos/carpetas que coinciden (nombre, tipo, tamaño, ruta, link); con `carpetaId` lista esa carpeta (`busqueda` filtra dentro). Paginado con `offset`/`siguienteOffset`. `reindexar=true` fuerza reconstruir el índice del producto ahora (espera a que termine). El AGENTE usa la misma búsqueda (tools buscar_en_drive, obtener_muestra y enviar_archivo_drive); qué comparte lo decide su PROMPT, y el SISTEMA retira por su cuenta los links de CARPETAS de la entrega a clientes sin compra (excepto las carpetas de muestra puestas en la ficha/FAQs/recordatorios). DOCUMENTOS ANTES DEL PAGO: a un cliente sin compra de ese producto, de un PDF de la entrega le sale solo una muestra de hasta 3 páginas con marca de agua «MUESTRA», y Word, Excel, zip y otros documentos no salen; si el producto tiene archivos propios a pedido, la muestra sale primero de ahí (recomienda subir una muestra por tema o nivel a la ficha). Requiere carpetas 'cualquiera con el enlace' y la API key de Google de la plataforma (ver_configuracion → driveBusqueda). ADJUNTOS: el agente solo adjunta formatos que WhatsApp reproduce (video mp4/3gp, audio mp3/m4a/aac/ogg, imagen jpg/png; al elegir muestra los prefiere); .mov, .mkv, .avi, .wav, .gif, etc. van por link /file/d/…. Si un adjunto no llega al celular (sigue con 1 check a los ~3 min mientras un mensaje posterior sí llegó, o el gateway lo marca fallido), el sistema manda solo el link 'Por si el archivo no se abre…'. Solo lectura. ADJUNTOS DE DRIVE, dos reglas del sistema: (1) antes de adjuntar un .mp4/.m4v/.3gp/.m4a revisa su formato REAL (no solo la extensión): si el video no es MP4 con H.264 (ej. un MOV o un HEVC/H.265 renombrado a .mp4, que muchos celulares y el panel no reproducen) o el audio no es AAC, NO lo adjunta y el agente lo manda por link; la solución de fondo es volver a exportar ese archivo en MP4 H.264. (2) Un mismo archivo de Drive no se adjunta dos veces al mismo cliente: si el agente lo vuelve a pedir (ej. el cliente dice 'no carga'), el sistema manda el link del archivo en su lugar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: {
          productId: { type: "string", description: "uuid del producto (listar_productos)" },
          busqueda: { type: "string", description: "palabras clave a buscar (tema, nicho, género, artista, nombre de archivo)" },
          carpetaId: { type: "string", description: "id de una carpeta (de un resultado anterior) para listar su contenido" },
          offset: { type: "integer", minimum: 0, description: "desde qué resultado seguir (siguienteOffset de la respuesta anterior)" },
          reindexar: { type: "boolean", description: "true = reconstruir el índice de este producto ahora mismo" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "obtener_muestra",
      description:
        "Devuelve UN archivo suelto (nunca carpeta) de la entrega de Drive del producto que coincide con el tema, igual que lo haría el agente con un cliente ('mándame una muestra de cumbia'): nombre, tipo, tamaño, ruta y link de archivo, más `coincidencia` (exacta | parcial | debil) y `puntaje` (0-1). Si el tema coincide con una carpeta, elige un archivo de dentro (el más pequeño que se pueda adjuntar). Solo da por encontrado coincidencias exacta/parcial; si solo hay parecido de letras ('metallica' ≈ 'medallita') responde encontrado:false con `sugerencias` (carpetas/categorías cercanas). `minCoincidencia` ajusta el umbral (default parcial). Sirve para probar qué recibiría el cliente. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId", "tema"],
        properties: {
          productId: { type: "string", description: "uuid del producto" },
          tema: { type: "string", description: "tema/nicho/género/artista" },
          minCoincidencia: { type: "string", enum: ["exacta", "parcial", "debil"], description: "coincidencia mínima para dar por encontrado (default parcial)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancelar_recordatorios",
      description:
        "CANCELA recordatorios PENDIENTES (no se envían). Individual o selección: ids (de listar_recordatorios_programados). En lote: filtro {phone?, tipo?, productId?, atrasadosMasDeHoras?} (al menos un campo; no existe 'cancelar todos' sin filtro). Sin tipo, el filtro solo toca SEGUIMIENTOS (carrito, visto, cuenta regresiva, post-venta, manuales); citas (BOOKING_REMINDER) y renovaciones (RENEWAL) solo si se nombran en tipo o por id. FLUJO OBLIGATORIO en lote: primero soloContar=true, muéstrale al dueño cuántos y la muestra, y cancela SOLO tras su confirmación explícita; por id, también tras confirmación. Es IRREVERSIBLE (quedan CANCELLED con motivo 'Cancelado por el dueño'); si el cliente vuelve a escribir, el bot programa su secuencia de nuevo, y uno puntual se repone con programar_recordatorio_cliente.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          ids: { type: "array", items: { type: "string" }, description: "ids de recordatorios (1-500)" },
          filtro: {
            type: "object",
            additionalProperties: false,
            properties: {
              phone: { type: "string", description: "teléfono o id del cliente: todos sus pendientes" },
              tipo: { type: "string", enum: LISTABLE_TYPES },
              productId: { type: "string", description: "uuid del producto" },
              atrasadosMasDeHoras: { type: "number", description: "solo los que llevan más de N horas de atraso" },
            },
          },
          soloContar: { type: "boolean", description: "true = solo cuenta y muestra 5 de ejemplo, no cancela" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_recursos",
      description:
        "BIBLIOTECA DE RECURSOS: lista TODA la multimedia reutilizable del negocio con su URL — archivos de los productos (ver_producto → files) MÁS la multimedia que vive en recordatorios (generales y por producto), banner y mensajes adicionales de presentación, mensajes post-venta y enganche. Cada ítem trae tipo (IMAGE/VIDEO/AUDIO/PDF/OTHER; OTHER = archivo zip, rar, 7z, Excel, Word, PowerPoint, txt, csv o xml), origen, en qué producto está, su descripción/mensaje y en qué otros lugares se usa (tambienEn). Úsala para REUTILIZAR algo ya subido (p. ej. 'usa el video del recordatorio en la campaña') en crear_campana, respuestas rápidas, recordatorios, presentación o tienda sin volver a subirlo. Es la misma lista que ve el dueño en la pestaña Recursos del chat, en 'Insertar recurso' de campañas y en los recursos de muestra de la tienda. Los marcados privado=true van con enlace firmado y NO sirven para campañas ni tienda. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          productId: { type: "string", description: "uuid del producto para ver solo sus recursos (los recordatorios generales no tienen producto)" },
          tipo: { type: "string", enum: ["IMAGE", "VIDEO", "AUDIO", "PDF", "OTHER", "STICKER"], description: "filtrar por tipo (STICKER = galería de stickers del negocio; OTHER = archivos zip/Excel/Word/etc.)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_mi_plan",
      description:
        "Consulta el plan/suscripción ACTUAL de este negocio en FlowApp: plan contratado, estado, fecha de vencimiento, leads usados del mes, módulos incluidos y saldo de créditos. Úsala para preguntas como '¿cuándo vence mi plan?', '¿cuántos leads llevo?', '¿mi plan incluye CRM?'. Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_grupos_whatsapp",
      description:
        "GRUPOS DE WHATSAPP (Canales → WhatsApp → Grupos; solo con SMS Tools): muestra los grupos GUARDADOS del negocio con sus contadores (agregados, invitados, pendientes, en espera, fallidos), el estado de la cola (minutos estimados, si está PAUSADA y por qué), el RITMO de altas del negocio (`ritmo`: minutos entre altas, tope por día y horario), lo ya usado (`usado`: altas en las últimas 24 h y hora de la última; con líneas adicionales estos datos de arriba son de la línea PRINCIPAL y `lineas` trae lo mismo de cada línea adicional), si las altas del negocio están EN PAUSA (`altasEnPausa`: bloqueo de 24 h tras un rechazo de WhatsApp, o cuenta desconectada), el link de invitación de cada grupo (`linkInvitacion`) y el total en cola con su tiempo estimado (`cola`), y, con traerDeLaCuenta=true, TODOS los grupos de la cuenta de WhatsApp para elegir cuál guardar. Con líneas adicionales cada grupo indica su `linea` (el número que lo administra y agrega) y si es el GRUPO DE COMPRADORES de esa línea (`grupoDeCompradores`); `casiLleno` aparece desde 980 participantes (WhatsApp corta en 1,024). Cada grupo indica además si tiene el CHAT encendido (chat), si la cuenta es admin, si es solo-admins, el último mensaje y los mensajes sin leer. FlowApp trabaja sobre grupos ya existentes: no crea grupos. Para agregar o sacar gente la cuenta de WhatsApp debe ser ADMIN del grupo. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          traerDeLaCuenta: { type: "boolean", description: "true = consulta en vivo los grupos de la cuenta de WhatsApp (con `linea`, los de la cuenta de esa línea; sin ella, la principal)" },
          linea: { type: "string", description: "muestra solo los grupos de esa línea (nombre de ver_lineas_whatsapp o 'principal'). Omitida = todos" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "guardar_grupo_whatsapp",
      description:
        "Guarda un grupo de la cuenta de WhatsApp en la lista del negocio (para poder usarlo en productos, flujos, el agente y lotes), lo QUITA de la lista (quitar=true: borra su registro de miembros en FlowApp, NO saca a nadie del grupo real) REANUDA su cola pausada (reanudar=true, tras corregir la causa: p. ej. hacer admin a la cuenta) o ENCIENDE / APAGA el «Chat del grupo» de un grupo ya guardado (chat=true/false: con el chat encendido FlowApp empieza a recibir y guardar los mensajes de ese grupo desde ese momento, sin historial anterior, y se puede leer y escribir con leer_chat_grupo / enviar_mensaje_grupo; el bot nunca responde en grupos). `grupo` = nombre o gid tal como sale en ver_grupos_whatsapp. LÍNEAS: con `linea` el grupo se busca y se guarda en la cuenta de ESA línea (su número debe estar en el grupo y ser admin); el grupo queda atado a esa línea y solo ese número agrega gente. grupoDeCompradores=true lo marca como GRUPO DE COMPRADORES de su línea: todo el que compra por esa línea entra a este grupo, antes que al grupo del producto (que queda de respaldo para las líneas sin grupo de compradores); uno por línea (al marcar uno se desmarca el anterior), false lo desmarca; vale también para la principal y para negocios sin líneas adicionales. Confirma con el dueño antes de quitar.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo"],
        properties: {
          grupo: { type: "string", description: "nombre o gid (…@g.us) del grupo" },
          quitar: { type: "boolean" },
          reanudar: { type: "boolean" },
          chat: { type: "boolean", description: "true enciende el chat del grupo, false lo apaga (el grupo debe estar guardado)" },
          linea: { type: "string", description: "línea de WhatsApp dueña del grupo: su nombre tal como sale en ver_lineas_whatsapp, o 'principal'. Solo en negocios con líneas adicionales; omitida = cualquier línea (o la principal al guardar un grupo nuevo o al tocar el ritmo)" },
          grupoDeCompradores: { type: "boolean", description: "true = quien compra por la línea de este grupo entra aquí (uno por línea); false lo desmarca" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agregar_a_grupo_whatsapp",
      description:
        "AGREGA UN cliente a un grupo GUARDADO de WhatsApp. Por aquí es DE A UN cliente por llamada. Si el dueño pide agregar a muchos, dile que lo haga desde el CRM (botón 👥 de la tarjeta o «+ Grupo» en la selección múltiple, hasta 100 por vez: entran al final de la cola y salen de a uno, así que un lote tarda días) o que deje el alta automática por producto; NO encadenes muchas llamadas por tu cuenta. No se agrega a visitantes del chat web, a clientes en «No contactar», a quien SALIÓ del grupo ni a quien ya está o ya espera en la cola. Con líneas adicionales solo entra a un grupo de la MISMA línea de su chat (si no, sale omitido como `otraLinea`: agregarlo desde un número que no conoce provoca bloqueos). Pasa por la cola del número que administra el grupo, que agrega DE A UNO con minutos de espera entre altas, tope diario y horario (configurar_ritmo_grupos): sale al momento solo si ya pasó la espera desde la última alta y, si no, espera su turno (minutosEstimados). A un cliente con el número oculto se le envía el link del grupo por mensaje (si el grupo lo tiene guardado). Muchos clientes reciben una INVITACIÓN en vez de entrar directo (su privacidad): cuenta como hecho. Requiere confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo", "cliente"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado (ver_grupos_whatsapp)" },
          cliente: { type: "string", description: "teléfono o id de UN cliente" },
          linea: { type: "string", description: "línea de WhatsApp dueña del grupo: su nombre tal como sale en ver_lineas_whatsapp, o 'principal'. Solo en negocios con líneas adicionales; omitida = cualquier línea (o la principal al guardar un grupo nuevo o al tocar el ritmo)" },
          soloContar: { type: "boolean", description: "true = solo revisa si entraría (u omitido y por qué), no lo agrega" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_mensaje_invitacion_grupo",
      description:
        "Guarda o apaga el MENSAJE QUE ACOMPAÑA LA INVITACIÓN de un grupo guardado de WhatsApp (Canales → WhatsApp → Grupos → tarjeta del grupo). Contexto: cuando la privacidad de una persona no deja agregarla directo, WhatsApp le envía por privado su tarjeta «Te invitaron al grupo»; esa tarjeta la arma WhatsApp y su texto NO se puede cambiar. Con este mensaje, FlowApp envía ADEMÁS un texto del negocio por el chat justo después de la invitación (queda en la conversación, lleva la firma). Solo se envía a quien quedó INVITADO, una sola vez por persona y grupo; nunca a quien entró directo ni a clientes en «No contactar». Sale al ritmo de la cola de altas. Variables: {nombre} (primer nombre) y {grupo}; admite variantes {Hola|Buenas} (recomiéndalas: es un mensaje repetido a muchas personas). Máximo 1000 caracteres. Si el grupo tiene LINK guardado, el link va al final de este mensaje (o donde pongas {link}); con link guardado y sin mensaje propio, al invitado le llega un texto de fábrica con el link. apagar=true quita el mensaje (sin link guardado no se envía nada extra). APAGADO de fábrica. Es un mensaje saliente más por invitado: muéstrale el texto al dueño y guárdalo SOLO tras su confirmación (confirmar=true). Sin mensaje ni apagar, muestra el actual.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado (ver_grupos_whatsapp)" },
          mensaje: { type: "string", description: "texto a enviar tras la invitación; admite {nombre}, {grupo} y variantes {a|b}" },
          apagar: { type: "boolean", description: "true = quitar el mensaje (no se envía nada extra)" },
          link: { type: "string", description: "LINK DE INVITACIÓN del grupo (https://chat.whatsapp.com/…) que el dueño copia desde WhatsApp → info del grupo → «Enlace de invitación»; '' lo quita. Se guarda sin pedir confirmar. Sirve para invitar POR MENSAJE a los clientes con número oculto, que no se pueden agregar directo: reciben el mensaje de invitación con el link (variable {link}; si el mensaje no la trae, el link va al final; sin mensaje propio se usa uno de fábrica)." },
          confirmar: { type: "boolean", description: "true solo después de que el dueño aprobó el texto" },
          linea: { type: "string", description: "línea de WhatsApp dueña del grupo: su nombre tal como sale en ver_lineas_whatsapp, o 'principal'. Solo en negocios con líneas adicionales; omitida = cualquier línea (o la principal al guardar un grupo nuevo o al tocar el ritmo)" },
        },
        required: ["grupo"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_voz_agente",
      description:
        "NOTAS DE VOZ DEL AGENTE (Agente IA → Voz; apagadas por defecto). El agente puede responder con una NOTA DE VOZ (audio con micrófono, voz generada con ElevenLabs y la cuenta del propio negocio) cuando se cumple la regla 'cuando' que escribe el dueño. SIN argumentos solo MUESTRA la configuración actual y las voces disponibles en la cuenta. Con argumentos la cambia (PARCIAL: lo no enviado se conserva). Para ACTIVAR hacen falta una voz elegida y la regla 'cuando' (mín. 10 caracteres, p. ej. 'cuando el cliente envía un audio o duda antes de pagar'). Reglas del sistema: una nota por turno, sale antes del texto, sin links; precios, links, cuentas y códigos van además por texto; si la voz falla o se llega al tope del día el agente responde por texto. La CLAVE de ElevenLabs NO se gestiona aquí: el dueño la escribe en el panel (Agente IA → Voz); sin clave guardada no se puede activar ni elegir voz. La voz clonada se crea en elevenlabs.io. SI SUENA ROBÓTICA O NEUTRA: (1) llena 'comoHabla' con la forma de hablar del dueño (muletillas, trato, ritmo), el agente escribe la nota así; (2) baja 'estabilidad' a 0.30-0.40 y sube 'expresividad' a 0.2-0.4; (3) prueba el modelo eleven_v4 (o eleven_v3), que además interpretan entonación; (4) si LEE MAL siglas, unidades o marcas (dice «ge be» en vez de «gigas»): el agente ya escribe la nota como se pronuncia, y para los casos propios del negocio usa 'pronunciacion' (una regla por línea: 'GB = gigas'); (5) el ACENTO sale del audio con que se clonó la voz: conviene grabar 1 a 2 minutos hablando como en un audio a un cliente, sin leer y sin ruido, o usar un clon profesional. Cambia algo SOLO tras confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          activar: { type: "boolean", description: "true = el agente puede enviar notas de voz; false = las apaga (conserva voz, regla y ajustes)" },
          voz: { type: "string", description: "nombre de una voz de la cuenta de ElevenLabs del negocio (se listan al llamar sin argumentos)" },
          cuando: { type: "string", description: "regla de CUÁNDO enviar una nota de voz (10 a 300 caracteres)" },
          velocidad: { type: "number", description: "0.7 (lenta) a 1.2 (rápida); 1 = normal" },
          estabilidad: { type: "number", description: "0 (más expresiva) a 1 (más pareja); de fábrica 0.5" },
          similitud: { type: "number", description: "parecido a la voz original, 0 a 1; de fábrica 0.75" },
          maxCaracteres: { type: "number", description: "máximo de caracteres por nota (100-800; 400 son unos 30 segundos)" },
          porDia: { type: "number", description: "máximo de notas de voz por día (1-2000)" },
          modelo: { type: "string", enum: ["eleven_multilingual_v2", "eleven_v4", "eleven_v3", "eleven_turbo_v2_5", "eleven_flash_v2_5"], description: "modelo de voz; multilingual_v2 es el de fábrica; eleven_v4 y eleven_v3 son los más expresivos (v4 es el recomendado para voces clonadas profesionales)" },
          expresividad: { type: "number", description: "0 (neutra, de fábrica) a 1 (muy marcada). Sube de a poco: 0.2 a 0.4 suele bastar" },
          comoHabla: { type: "string", description: "cómo habla el dueño al mandar un audio: muletillas, palabras, trato y ritmo, en sus palabras (máx. 600). El agente escribe la nota con esa forma de hablar. \"\" lo quita" },
          pronunciacion: { type: "string", description: "lista de pronunciación del negocio, una regla por línea con el formato 'GB = gigas' (máx. 400). Para siglas, marcas y términos que la voz lee mal. Reemplaza la lista completa; \"\" la quita" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_llamadas_whatsapp",
      description:
        "LLAMADAS DE WHATSAPP (Canales → WhatsApp → SMS Tools → «Llamadas»; solo con SMS Tools y con el número vinculado). Por defecto FlowApp RECHAZA sola toda llamada que entra al número del negocio. Con rechazar=false la llamada SUENA en el celular del dueño y la puede contestar. Sin argumentos solo muestra el ajuste: `rechazar` (lo elegido) y `rechazarReal` (lo que tiene hoy la cuenta; si no coinciden, vuelve a llamar con el mismo valor para reaplicarlo). En el chat cada llamada queda como un evento 📞 con su resultado (`callStatus` en leer_conversacion: rejected = rechazada sola, ringing = sonando, answered = contestada, missed = perdida, declined = rechazada desde el celular). Qué hace el agente: si el negocio rechaza, responde por chat sabiendo que el cliente intentó llamar; si NO rechaza, espera el resultado: contestada = no escribe nada, perdida o rechazada desde el celular = responde por chat. Qué decirle al cliente que llama lo define el dueño en el prompt del agente. Al volver a vincular el número el ajuste se reaplica solo. No informa la duración de la llamada.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          rechazar: { type: "boolean", description: "true = rechazar las llamadas automáticamente (de fábrica); false = que suenen en el celular" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_lineas_whatsapp",
      description:
        "LÍNEAS DE WHATSAPP (Canales → WhatsApp). Sirve en TODO negocio con SMS Tools: `principal` trae el estado real del número principal (conectada o desconectada, desde cuándo cayó, cuántos recordatorios esperan y hasta cuándo va con ritmo reducido) y `alReconectar` el tope por hora del primer día. Con cupo de líneas adicionales, además muestra la línea principal y las líneas ADICIONALES (otros números del mismo negocio) con su nombre, número, estado (conectada, desconectada, apagada, sin vincular), tope de mensajes automáticos por hora, chats y mensajes enviados hoy, y los ANUNCIOS que entraron hoy por cada una. `cupo` = cuántas líneas adicionales permite la plataforma (0 = función no disponible para este negocio; lo define FlowApp, no el dueño). Todas las líneas comparten productos, agente, CRM, pagos y recordatorios; cada chat responde por el número al que le escribió el cliente. Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_linea_whatsapp",
      description:
        "AJUSTE GENERAL (sin `linea`): topeAlReconectar = recordatorios por hora que salen como máximo durante las primeras 24 h después de reconectar una línea caída (principal o adicional; de fábrica 10; sirve también en negocios con un solo número). Y además cambia una línea ADICIONAL de WhatsApp ya creada: nombre visible (nombre), tope de mensajes automáticos por hora (topePorHora; 0 o null = usar el del negocio; un número nuevo debe empezar bajo, 30 es lo recomendado) encenderla o apagarla (activa) y su número de avisos (avisarA). AVISOS AL DUEÑO: cada línea avisa DESDE SU PROPIO número (el aviso de un chat sale por la línea de ese chat; si esa línea no puede enviar, por otra conectada) y llega al número de avisos del negocio, salvo que la línea tenga `avisarA` propio (por ejemplo, otro asesor atiende esa línea). Un aviso por evento: no se duplica. Apagada no envía ni recibe: sus recordatorios quedan EN ESPERA (no se cancelan) y sus chats siguen visibles. NO crea líneas, NO las vincula (el QR se escanea en el panel: Canales → WhatsApp → Líneas → Agregar línea) y NO las quita. No toca la línea principal. SOLO tras confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          linea: { type: "string", description: "nombre actual de la línea adicional (ver_lineas_whatsapp). No hace falta para topeAlReconectar" },
          topeAlReconectar: { type: "number", description: "AJUSTE GENERAL del negocio (principal y adicionales, también sin líneas adicionales): recordatorios por hora que salen como máximo en las primeras 24 h tras reconectar una línea caída (1 a 120; de fábrica 10)" },
          nombre: { type: "string", description: "nombre nuevo (1 a 40 caracteres)" },
          topePorHora: { type: ["number", "null"], description: "mensajes automáticos por hora (5 a 300); null o 0 = el tope del negocio" },
          activa: { type: "boolean", description: "true = encendida, false = apagada" },
          avisarA: { type: ["string", "null"], description: "número de WhatsApp (con código de país, 6 a 15 dígitos) al que ESTA línea manda sus avisos al dueño (pagos, derivaciones, pedidos, comprobantes). null o vacío = el número de avisos del negocio (Pagos), que es lo normal" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_ritmo_grupos",
      description:
        "Cambia el RITMO con que FlowApp agrega clientes a los grupos de WhatsApp (Canales → WhatsApp → Grupos → «Ritmo de altas»). Es UNO por NÚMERO: sin líneas adicionales es el del negocio; con líneas, la principal y cada línea tienen el suyo (parámetro `linea`; omitida = la principal) y una línea sin ritmo propio usa los valores de fábrica. Lo comparten todos los grupos de ese número y todas las vías (venta, cobro, flujo, agente, chat, CRM, Copiloto), porque lo que WhatsApp bloquea es el número. Si una línea cae, su cola espera: nunca pasa a otra línea. Ajustes: minutosEntreAltas (15 a 240; de fábrica 30), porDia (1 a 60 en las últimas 24 h; de fábrica 30) y horario de altas horaDesde/horaHasta en hora local (de fábrica 8 a 21; 0 y 24 = todo el día). La cola suelta UNA alta por vez, con un pequeño azar, y NUNCA lo acumulado de golpe. Bajar los minutos, subir el tope o ampliar el horario AUMENTA el riesgo de bloqueo: adviérteselo al dueño, muéstrale los valores actuales y los nuevos y cámbialo SOLO tras su confirmación explícita (confirmar=true). restablecer=true vuelve a los valores de fábrica. Sin confirmar=true solo muestra el ritmo actual.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          minutosEntreAltas: { type: "number", description: "minutos mínimos entre un alta y la siguiente (15-240; recomendado 30)" },
          porDia: { type: "number", description: "máximo de altas en 24 h (1-60)" },
          horaDesde: { type: "number", description: "hora local desde la que se agrega (0-23)" },
          horaHasta: { type: "number", description: "hora local hasta la que se agrega (1-24)" },
          restablecer: { type: "boolean", description: "true = volver a 30 minutos, 30 por día, de 8 a 21" },
          linea: { type: "string", description: "línea de WhatsApp dueña del grupo: su nombre tal como sale en ver_lineas_whatsapp, o 'principal'. Solo en negocios con líneas adicionales; omitida = cualquier línea (o la principal al guardar un grupo nuevo o al tocar el ritmo)" },
          confirmar: { type: "boolean", description: "true solo después de que el dueño confirmó los valores" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_miembros_grupo",
      description:
        "Lista a quién se pidió agregar a un grupo guardado y cómo quedó: AGREGADO, INVITADO (invitación enviada; no se sabe si aceptó hasta 'actualizar_invitados'), YA_ESTABA, PENDIENTE (en cola), EN_ESPERA (salió del grupo: se respeta), FALLIDO (resultado hidden_number = el cliente tiene el número oculto y no se puede agregar: no se reintenta; link_failed = el mensaje con el link del grupo no se entregó: SÍ se puede reintentar; no_invite_link = falta guardar el link del grupo), CANCELADO; con el origen (VENTA, PRESENTACION, COBRO, MANUAL, LOTE, FLUJO, AGENTE, COPILOTO). Filtros y paginación. Con `accion` además ejecuta: 'reintentar' (los fallidos, o los miembroIds indicados), 'cancelar_pendientes' (vacía la cola de ese grupo) o 'actualizar_invitados' (lee los participantes actuales del grupo y marca AGREGADO a los invitados que ya entraron; además pasa a FALLIDO link_failed a los invitados por link cuyo mensaje no se entregó; al instante, sin enviar nada). Las acciones requieren confirmación del dueño.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado" },
          linea: { type: "string", description: "línea de WhatsApp dueña del grupo: su nombre tal como sale en ver_lineas_whatsapp, o 'principal'. Solo en negocios con líneas adicionales; omitida = cualquier línea (o la principal al guardar un grupo nuevo o al tocar el ritmo)" },
          filtro: { type: "string", enum: ["agregados", "invitados", "pendientes", "enEspera", "fallidos", "cancelados"] },
          buscar: { type: "string", description: "nombre o teléfono" },
          pagina: { type: "number" },
          accion: { type: "string", enum: ["reintentar", "cancelar_pendientes", "actualizar_invitados"] },
          miembroIds: { type: "array", items: { type: "string" }, description: "ids de la lista, solo para 'reintentar'" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_info_grupo",
      description:
        "CHAT DE GRUPOS: detalle de un grupo GUARDADO de WhatsApp: descripción, cantidad de participantes, si la cuenta del negocio es ADMIN, si es «solo admins» (announce: solo los administradores pueden escribir), si el chat está encendido, mensajes sin leer y la lista de participantes (teléfono o identificador, nombre, si es admin y, si coincide con un cliente del negocio, su nombre e id). Con actualizar=true vuelve a consultar a WhatsApp. Solo lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado (ver_grupos_whatsapp)" },
          actualizar: { type: "boolean", description: "true = recarga los datos desde WhatsApp" },
          buscar: { type: "string", description: "filtra participantes por nombre o teléfono" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "leer_chat_grupo",
      description:
        "CHAT DE GRUPOS: lee los últimos mensajes de un grupo guardado que tenga el «Chat del grupo» ENCENDIDO (guardar_grupo_whatsapp chat=true). Cada mensaje trae id, autor (nombre y teléfono; propio=true si lo escribió el negocio y por dónde: TELEFONO, PANEL, COPILOTO o FLUJO), hora, texto, adjunto, a qué mensaje responde, menciones y reacciones; los EVENTOS (alguien entró, salió, cambió el nombre) salen como líneas de sistema. No hay historial anterior al momento en que se encendió el chat. Los mensajes de un grupo NO son leads: el bot no los responde. Solo lectura (no marca como leído).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado" },
          limite: { type: "number", description: "cuántos mensajes (1-50, por defecto 20)" },
          antesDe: { type: "string", description: "id de un mensaje: trae los anteriores a ese (paginación hacia atrás)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_mensaje_grupo",
      description:
        "CHAT DE GRUPOS: publica UN mensaje REAL en un grupo de WhatsApp guardado con el chat encendido; lo ven TODOS los participantes a nombre del negocio. Texto y/o un adjunto por URL (imagen, video, audio o documento). Para RESPONDER a un mensaje pasa citarMensajeId (id de leer_chat_grupo). Para MENCIONAR escribe @<número> en el texto y pasa esos números en `mencionar` (deben ser participantes). No se puede reaccionar. Falla si el chat está apagado, si el grupo es «solo admins» y la cuenta no es admin, o si se superó el tope de seguridad (12 mensajes automáticos por grupo y hora, sumando flujos y Copiloto). OBLIGATORIO: muéstrale al dueño el texto exacto y el grupo, y envía SOLO tras su confirmación explícita; nunca por iniciativa propia.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado" },
          mensaje: { type: "string", description: "texto (o caption del adjunto)" },
          mediaUrl: { type: "string", description: "URL pública del adjunto (opcional)" },
          nombreArchivo: { type: "string", description: "nombre visible si es un documento" },
          citarMensajeId: { type: "string", description: "id del mensaje del grupo al que responde" },
          mencionar: { type: "array", items: { type: "string" }, description: "números a mencionar (el texto debe traer @<número>)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "sacar_de_grupo",
      description:
        "CHAT DE GRUPOS: SACA participantes de un grupo de WhatsApp guardado (máx. 50 por llamada). La cuenta del negocio debe ser ADMIN del grupo. Es una acción real e inmediata: la persona deja de estar en el grupo y en la lista de FlowApp queda como CANCELADO (no se vuelve a agregar sola). `telefonos` = números o identificadores tal como salen en ver_info_grupo. OBLIGATORIO: confirma con el dueño a quién se saca y de qué grupo antes de llamar; nunca por iniciativa propia.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["grupo", "telefonos"],
        properties: {
          grupo: { type: "string", description: "nombre o id del grupo guardado" },
          telefonos: { type: "array", items: { type: "string" }, description: "participantes a sacar (1-50)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_acciones_http",
      description:
        "ACCIONES HTTP (Integraciones → Acciones HTTP): lista las CONEXIONES (credenciales a APIs del negocio: nombre, URL base, tipo de auth; el secreto NUNCA se muestra) y las ACCIONES (peticiones guardadas: método, URL, conexión, variable de respuesta, si está disponible para el agente IA y sus parámetros, última ejecución y las claves de respuesta {{api.…}} de la última prueba). Úsala antes de poner una acción en un flujo (bloque http-request con {accion}), en la entrega de un producto (digitalDelivery.assignmentMode HTTP_ACTION + httpActionId) o para explicar qué puede hacer el agente. Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "probar_accion_http",
      description:
        "Ejecuta una acción HTTP guardada con datos de prueba (contacto ficticio) y devuelve el estado HTTP, la duración, `conElAgente` (qué haría el agente con esa respuesta según la configuración: los campos que vería tras responseSelect, el mensaje listo que se enviaría al cliente por replyField, las variables {{var.x}} que guardaría y, si falló, qué regla de errorMap aplica; es una vista previa: no envía ni guarda nada), el cuerpo recortado y las variables aplanadas ({{api.status}}, {{api.<campo>…}}) para que el dueño vea qué devuelve su API. Puedes pasar variables extra (ej. {\"param.correo\":\"ana@ejemplo.com\"}). Nunca devuelve secretos. Llama a la API real: avisa al dueño antes si la acción crea algo (una cuenta, una licencia).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["actionId"],
        properties: {
          actionId: { type: "string", description: "id de listar_acciones_http" },
          variables: { type: "object", additionalProperties: { type: "string" }, description: "variables de entrada para la prueba (opcional)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_accion_http",
      description:
        "Crea una ACCIÓN HTTP guardada (como el nodo HTTP Request de n8n) a partir de lo que describa el dueño o de un cURL: name, connectionId? (conexión EXISTENTE de listar_acciones_http; para crear una conexión con credencial usa crear_enlace_conexion: el dueño escribe la credencial en un enlace seguro, nunca en el chat), method, url (https; admite variables, ver lista al final), query:[{key,value}], headers:[{key,value}] (NUNCA Authorization ni api keys: eso va en la conexión), bodyType JSON|FORM|RAW|NONE, body (JSON con variables; en FORM una línea por campo `clave=valor` o el string de --data de cURL `a=1&b=2`, con variables como valor), responseVar (default 'api'). Para exponerla al agente IA: agentEnabled=true, agentDescription (cuándo usarla, en lenguaje natural), agentParams [{name, description, required, type?, enum?, pattern?, min?, max?, default?, source?}] (datos que el agente manda → {{param.name}}; máx. 8). TIPOS de parámetro: type 'string' (por defecto; pattern = expresión regular, min/max = largo), 'number' | 'integer' (min/max = valor), 'boolean', 'date' (AAAA-MM-DD), 'datetime' (ISO 8601), 'enum' (con enum:[valores permitidos]). default = valor si el agente no lo manda (deja de ser obligatorio). source {accion:'<nombre de otra acción>', campo:'<ruta en su respuesta, ej. disponibles[*].canchaId>'} = el valor debe copiarse TAL CUAL de la respuesta de esa otra acción ya ejecutada en la conversación: el sistema rechaza un valor inventado o reformateado y le devuelve al agente los valores válidos (úsalo para ids y horarios que salen de una consulta previa). La validación ocurre ANTES de llamar a la API y el error nunca llega al cliente. Ejemplo: agentParams:[{name:'cancha',description:'id de la cancha',required:true,source:{accion:'consultar disponibilidad',campo:'disponibles[*].canchaId'}},{name:'fecha',description:'día de la reserva',required:true,type:'date'},{name:'personas',description:'cuántos juegan',required:false,type:'integer',min:2,max:14,default:'10'},{name:'turno',description:'turno',required:true,type:'enum',enum:['mañana','tarde','noche']}]. MANEJO DE LA RESPUESTA (todo opcional): responseSelect:['ruta', …] = solo esos campos de la respuesta llegan al agente (rutas a.b, a[0].b, a[*].b; ej. ['disponibles[*].canchaId','disponibles[*].inicio','disponibles[*].precio']) y responseMaxItems (1-50) recorta cada lista: úsalos cuando la API devuelve mucho. replyField:'ruta' = campo con un texto YA LISTO para el cliente (ej. 'mensaje'): el sistema lo envía TAL CUAL y el agente no agrega nada en ese turno. errorMap:[{status?, code?, valor?, conducta, accion?, mensajeCampo?}] = qué hacer ante cada error, en orden (gana la primera regla que aplica; sin status ni code vale para cualquier error): conducta 'reintentar' (el sistema reintenta una vez, solo en GET o con idempotencyAuto), 'consultar_accion' (con accion:'<nombre de otra acción>': el agente la ejecuta y ofrece alternativas, ej. horario ya tomado → volver a consultar disponibilidad), 'explicar_motivo' (le explica al cliente el mensaje de error del sistema; mensajeCampo = ruta del mensaje, por defecto message / error.message), 'derivar_humano' (pasa el chat a una persona y avisa al dueño), 'silencioso' (no se lo menciona al cliente). Ej.: errorMap:[{status:409, code:'error.code', valor:'SLOT_TAKEN', conducta:'consultar_accion', accion:'consultar disponibilidad'},{status:422, conducta:'explicar_motivo'},{conducta:'derivar_humano'}]. saveVars:[{var:'reservaCodigo', path:'reserva.codigo'}] = guarda ese campo en la ficha del cliente; se usa después como {{var.reservaCodigo}} en otras acciones y en recordatorios. maxPerMinute (1-600) y maxPerCustomerDay (1-500) = LÍMITE DE LLAMADAS de la acción, por minuto y por cliente al día (null = sin límite): si se pasa, no se llama a la API, queda «BLOQUEADA» en el registro y el agente deja de insistir; una acción nueva para el agente nace con 30 y 30. ALCANCE: scope:{productIds?:[ids], adSourceIds?:[ids de anuncio]} (null lo quita) = el agente solo ve y puede usar la acción en los chats que tratan de uno de esos productos o llegaron por uno de esos anuncios (ver_catalogo_anuncios); sin scope está disponible siempre. Úsalo cuando un negocio vende varias cosas y la acción solo sirve para una. CREAR PEDIDO CON LA RESPUESTA: createOrder:{productId, total, adelanto?, moneda?, descripcion?, referenciaExterna?, venceEn?, pagoTardioMin?} (null lo quita) = cuando la acción responde bien, FlowApp crea un PEDIDO propio para COBRAR lo que el sistema externo ya registró (una reserva, un pedido). productId = producto del catálogo que representa lo vendido (listar_productos; ej. «Reserva de cancha»; sirve cualquier tipo de producto y cualquier rubro); total, adelanto, moneda, referenciaExterna y venceEn son RUTAS de la respuesta (total es obligatorio; sin adelanto se cobra el total; con moneda, si no coincide con la del negocio no se crea el pedido; venceEn = fecha y hora ISO: si llega sin ningún pago, el pedido se cancela solo; pagoTardioMin = NÚMERO de minutos tras ese vencimiento en que todavía se acepta el pago, por defecto 120 y 0 para no aceptarlo: si el cliente paga dentro de ese plazo, el pedido se reabre, se registra el pago y se avisa al sistema externo, que decide si lo acepta); descripcion es texto con {{r.campo}} (ej. 'Reserva {{r.reserva.codigo}} · {{r.reserva.cancha}} · {{r.reserva.cuando}}'). Con el pedido creado funciona todo lo de siempre: el agente cobra con enviar_metodos_pago (el adelanto o el total), el comprobante se valida solo o lo revisa el dueño según Pagos, hay pagos parciales y aparece en Pedidos y en métricas. Si la acción se repite con la misma referencia externa NO se duplica el pedido. En el entorno de prueba de la conexión no se crea ningún pedido. Ejemplo: createOrder:{productId:'…', total:'reserva.total', adelanto:'reserva.adelanto', referenciaExterna:'reserva.codigo', venceEn:'reserva.venceEn', descripcion:'Reserva {{r.reserva.codigo}} · {{r.reserva.cuando}}'}. requireConfirmation:true = el agente debe pedirle confirmación al cliente antes de ejecutar (la primera llamada no ejecuta; ejecuta cuando vuelve a llamarla con los mismos datos en un mensaje posterior del cliente): úsalo en acciones que cancelan o cobran. El cliente nunca ve códigos HTTP, nombres de acciones ni JSON. oncePerCustomer (ej. una demo por cliente), agentResultHint (qué decir con la respuesta). LLAVE DE IDEMPOTENCIA: idempotencyAuto=true hace que en POST/PUT/PATCH/DELETE salga una cabecera (idempotencyHeader, por defecto 'Idempotency-Key') con valor mensaje:acción:huella, igual en un reintento y distinta si cambian los datos; actívala en acciones que crean o cobran algo (reservas, pedidos) si la API externa la soporta. Ejemplo: {name:'crear reserva', connectionId, method:'POST', url:'/reservas', bodyType:'JSON', body:'{\"canchaId\":\"{{param.cancha}}\",\"telefono\":\"{{telefonoE164}}\",\"fecha\":\"{{param.fecha}}\"}', idempotencyAuto:true, agentEnabled:true, agentDescription:'Cuando el cliente confirma el horario', agentParams:[{name:'cancha',description:'id de la cancha',required:true},{name:'fecha',description:'AAAA-MM-DD',required:true}]}. VARIABLES DISPONIBLES (en url, query, headers y body): del cliente {{nombre}}, {{telefono}}, {{telefonoE164}} (+51…; vacío si no es un número real), {{telefonoValido}} (true/false: false = número oculto de WhatsApp), {{correo}}, {{clienteId}} (alias {{cliente_id}}); del chat {{conversacionId}} (alias {{conversacion_id}}), {{mensajeId}} (último mensaje del cliente que disparó la acción), {{canal}} (whatsapp|web); del negocio {{empresa}}, {{negocioId}}, {{zonaHoraria}}, {{fechaHoy}} (AAAA-MM-DD en la zona del negocio), {{horaActual}} (HH:mm), {{fecha}} (ISO UTC), {{ahora_unix}}; del producto {{producto}}, {{producto_id}}, {{precio}}; {{pedido}} (id del comprobante en entregas); variables del flujo y del cliente por su nombre; y {{param.<x>}} (datos que pide el agente). Luego pruébala con probar_accion_http. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["data"],
        properties: { data: { type: "object", description: "campos de la acción (ver descripción)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transcribir_audio",
      description:
        "Transcribe un AUDIO que mandó el cliente (cuando no tiene texto, p. ej. si la transcripción automática falló o no hay key). Usa el id del mensaje de leer_conversacion. Guarda el texto en el chat (🎙️ …) y NO dispara al agente. Requiere la key de OpenAI para audios configurada en Agente IA → Modelo.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["phone", "mensajeId"],
        properties: { phone: { type: "string", description: "teléfono o id del cliente" }, mensajeId: { type: "string", description: "id del mensaje de audio (leer_conversacion)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_enlace_subida",
      description:
        "Genera un ENLACE TEMPORAL (30 min) para que el dueño suba archivos (imágenes, videos, audios, pdf, zip, Excel…) a UN producto desde su celular o computadora, sin entrar al panel. Úsala cuando el dueño quiera subir archivos que tiene en el chat de Claude o en su equipo (desde aquí no puedes leerlos). Pásale el enlace tal cual; cuando diga que terminó, usa ver_producto para ver los archivos nuevos (llegan on-demand y sin descripción) y configúralos con configurar_archivo_producto (description, showInPresentation, principal) o úsalos como banner/seguimientos.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productId"],
        properties: { productId: { type: "string", description: "id del producto (listar_productos)" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "liberar_accion_http",
      description:
        "Libera el bloqueo «una sola vez por cliente» de una acción HTTP para UN cliente (p. ej. volver a permitirle la demo o repetir una prueba), sin reiniciar la conversación. Reiniciar la conversación también lo libera. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["actionId", "phone"],
        properties: { actionId: { type: "string", description: "id de listar_acciones_http" }, phone: { type: "string", description: "teléfono o id del cliente" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_accion_http",
      description: "Edita una acción HTTP existente: manda en data SOLO los campos a cambiar (mismos nombres que crear_accion_http, incluidos idempotencyAuto, idempotencyHeader, responseSelect, responseMaxItems, replyField, errorMap, saveVars, requireConfirmation, maxPerMinute, maxPerCustomerDay, createOrder y scope, y las mismas variables; para vaciar una lista manda [] y para quitar replyField manda null); los demás se conservan tal cual (cuerpo, cabeceras, conexión…). Ejemplo: {idempotencyAuto:true}. Para cambiar el cuerpo manda body y bodyType juntos. Llámala tras confirmación.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["actionId", "data"],
        properties: { actionId: { type: "string" }, data: { type: "object", description: "campos a cambiar" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ejecutar_accion_http",
      description:
        "EJECUTA una Acción HTTP guardada por pedido del DUEÑO, sin pasar por el agente del cliente (ej. «confirma la reserva R7K2M9», «cancela la de Juan», «consulta la disponibilidad del sábado»). accion = id o nombre (listar_acciones_http); params = los datos que la acción pide (agentParams), ej. {codigo:'R7K2M9'}; phone (opcional) = cliente al que se refiere: con él se usan sus variables guardadas ({{var.x}}) y sus datos, se guardan las variables que la acción indique y, si la acción crea pedido, se crea a su nombre. SEGURIDAD: si la acción ESCRIBE (no es GET), la primera llamada NO ejecuta: devuelve `vistaPrevia` con lo que se enviaría; muéstrasela al dueño y solo si confirma repite con confirmar:true. Las de consulta (GET) se ejecutan directo. avisarCliente:true (requiere phone) = si la acción devuelve un mensaje listo para el cliente, enviárselo por el chat (respeta «no contactar», la ventana de 24 h de Meta y el ritmo de envíos); sin eso nunca se le escribe al cliente. Se validan los tipos y límites de los datos igual que con el agente (la regla «debe salir de otra acción» no aplica al dueño), cuenta para los límites de llamadas y queda en el registro con origen COPILOT. Ejemplo: {accion:'confirmar reserva', params:{codigo:'R7K2M9'}, phone:'51987654321', confirmar:true}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["accion"],
        properties: {
          accion: { type: "string", description: "id o nombre de la acción" },
          params: { type: "object", description: "datos que pide la acción" },
          phone: { type: "string", description: "teléfono o id del cliente (opcional)" },
          confirmar: { type: "boolean", description: "true = ejecutar una acción que escribe (tras la confirmación del dueño)" },
          avisarCliente: { type: "boolean", description: "true = enviar al cliente el mensaje listo de la acción" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_enlace_conexion",
      description:
        "Crea una CONEXIÓN de Acciones HTTP SIN que la credencial pase por el chat. Tú defines nombre, urlBase (https) y tipoAuth ('BEARER' token | 'HEADER' clave en una cabecera | 'QUERY' clave en la URL | 'BASIC' usuario y contraseña | 'NONE' sin credencial), más nombreAuth (nombre de la cabecera o del parámetro, o el usuario en BASIC) y dominiosPermitidos (opcional: otros dominios a los que también puede ir la credencial). OAUTH2 (tipoAuth 'OAUTH2', client credentials): nombreAuth = el CLIENT ID, urlToken = la dirección https donde se pide el token y scope (opcional) = los permisos; por el enlace el dueño escribe el CLIENT SECRET; FlowApp pide el token solo, lo renueva al vencer y a la API solo viaja el token. firmarPeticiones:true = cada petición sale además con la cabecera X-FlowApp-Signature (HMAC-SHA256, mismo formato que los webhooks); el secreto de esa firma lo ve el dueño con crear_enlace_firma_conexion. La conexión nace sin credencial y devuelvo un ENLACE de un solo uso (30 min) que el dueño abre en su navegador para escribir la credencial; la página le muestra a qué servidor irá antes de aceptarla. NUNCA le pidas la credencial por el chat ni la escribas tú. Con tipoAuth NONE no hace falta enlace. Después crea las acciones con crear_accion_http usando el connectionId devuelto. Llámala tras confirmación. Ejemplos: {nombre:'API Canchas', urlBase:'https://api.miscanchas.com', tipoAuth:'BEARER'} · {nombre:'ERP', urlBase:'https://api.erp.com', tipoAuth:'OAUTH2', nombreAuth:'mi-client-id', urlToken:'https://auth.erp.com/oauth/token', scope:'pedidos'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["nombre", "urlBase", "tipoAuth"],
        properties: {
          nombre: { type: "string" },
          urlBase: { type: "string" },
          tipoAuth: { type: "string", enum: ["NONE", "BEARER", "HEADER", "QUERY", "BASIC", "OAUTH2"] },
          nombreAuth: { type: "string" },
          dominiosPermitidos: { type: "array", items: { type: "string" } },
          urlToken: { type: "string" },
          scope: { type: "string" },
          firmarPeticiones: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "rotar_credencial",
      description:
        "Devuelve un ENLACE de un solo uso (30 min) para que el dueño escriba una credencial NUEVA en una conexión que ya existe (clave vencida o cambiada), sin que pase por el chat. conexion = id o nombre (listar_acciones_http). dePrueba:true = la credencial del entorno de prueba en vez de la principal. La credencial anterior sigue valiendo hasta que el dueño guarde la nueva. Úsala cuando una acción responde 401/403. Ejemplo: {conexion:'API Canchas'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["conexion"],
        properties: { conexion: { type: "string" }, dePrueba: { type: "boolean" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_enlace_secreto_webhook",
      description:
        "Devuelve un ENLACE de un solo uso (30 min) donde el dueño VE el secreto de la firma de un webhook saliente con destino URL, para ponerlo en su sistema. webhook = id o nombre (listar_webhooks). El secreto no cambia: solo se muestra una vez por enlace. Yo nunca lo veo. Ejemplo: {webhook:'Avisos a mi sistema'}.",
      parameters: { type: "object", additionalProperties: false, required: ["webhook"], properties: { webhook: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_enlace_firma_conexion",
      description:
        "FIRMA DE PETICIONES SALIENTES de una conexión: enciende la firma (si estaba apagada) y devuelve un ENLACE de un solo uso (30 min) donde el dueño VE el secreto para ponerlo en su sistema. Con la firma encendida, cada petición de las acciones de esa conexión lleva la cabecera X-FlowApp-Signature: t=<segundos>,v1=<HMAC-SHA256 hex de \"<t>.<cuerpo>\"> (cuerpo vacío en un GET); el sistema del negocio recalcula con el secreto y rechaza lo que no coincida. conexion = id o nombre (listar_acciones_http). regenerar:true crea un secreto NUEVO (el anterior deja de valer: úsalo solo si el dueño lo pide). Yo nunca veo el secreto. Para apagarla: editar_conexion_http {data:{signRequests:false}}. Ejemplo: {conexion:'API Canchas'}.",
      parameters: { type: "object", additionalProperties: false, required: ["conexion"], properties: { conexion: { type: "string" }, regenerar: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_claves_api_entrante",
      description:
        "API ENTRANTE de FlowApp (Integraciones → Acciones HTTP → API entrante): con una clave, un SISTEMA EXTERNO del negocio le habla a FlowApp. Lista las claves (nombre, inicio de la clave, estado ACTIVE | PENDING = creada por enlace y aún sin abrir | REVOKED, último uso) y devuelve la referencia de la API. La clave completa nunca se muestra aquí. Base: https://api.flowapp.pe/api/v1 · cabecera Authorization: Bearer <clave>. Operaciones: GET /ping · POST /mensajes {cliente, texto?, mediaUrl?, pasarAHumano?} · POST /recordatorios {cliente, mensaje, enviarEn (ISO) | enMinutos} · DELETE /recordatorios/:id · GET /pedidos/:ref · PATCH /pedidos/:ref {estado?, nota?, avisar?, guia?, clave?, courier?, costoEnvio?} (ref = id, código o referencia externa) · POST /chats/atencion-humana {cliente, activar, motivo?} · POST /clientes/crm {cliente, agregarEtiquetas?, quitarEtiquetas?, crm?, columna?}. `cliente` = {id} | {telefono} | {referenciaExterna}. Respuesta {ok:true, datos} o {ok:false, error}. Reglas que aplican solas: no escribe a clientes «no contactar», respeta la ventana de 24 h de Meta y el ritmo anti-bloqueo; 60 llamadas por minuto por clave; no inicia chats con números nuevos ni crea etiquetas. Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "generar_clave_api_entrante",
      description:
        "Crea una CLAVE de la API entrante para que un sistema externo del negocio le hable a FlowApp (enviar mensajes, programar recordatorios, mover pedidos, pasar a una persona, etiquetar). nombre = para qué sistema es (ej. 'Sistema de reservas'). Devuelve un ENLACE de un solo uso (30 min): al abrirlo el dueño ve la clave UNA sola vez y la copia a su sistema; antes de abrirlo la clave no existe. Yo nunca la veo. Máximo 10 claves activas. Llámala tras confirmación. La referencia de la API sale en listar_claves_api_entrante. Ejemplo: {nombre:'Sistema de reservas'}.",
      parameters: { type: "object", additionalProperties: false, required: ["nombre"], properties: { nombre: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "revocar_clave_api_entrante",
      description:
        "REVOCA una clave de la API entrante: el sistema que la usa deja de poder hablarle a FlowApp al instante. No se puede deshacer (se crea otra con generar_clave_api_entrante). clave = id o nombre (listar_claves_api_entrante). Solo tras confirmación explícita del dueño. Ejemplo: {clave:'Sistema de reservas'}.",
      parameters: { type: "object", additionalProperties: false, required: ["clave"], properties: { clave: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_webhooks",
      description:
        "WEBHOOKS SALIENTES (Integraciones → Acciones HTTP → Webhooks): avisos que FlowApp manda a un sistema externo cuando pasa algo en el negocio. Lista cada webhook con sus eventos, su destino (una URL, o una Acción HTTP que se ejecuta con los datos del evento) y si está activo. El secreto de la firma nunca se muestra aquí. Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_webhook_saliente",
      description:
        "Crea o edita un WEBHOOK SALIENTE. Sin `id` lo crea; con `id` (de listar_webhooks) edita solo lo que mandes. Campos: nombre; eventos (lista; valores: " + "comprobante.aprobado | comprobante.rechazado | pedido.estado_cambiado | pago.mercadopago_aprobado | chat.pasado_a_humano | chat.devuelto_al_bot | cliente.nuevo | comprobante.sin_validar" + "); destino = UNO de dos: `url` (https; recibe un POST JSON firmado) o `accionHttp` (id o nombre de una Acción HTTP guardada: se ejecuta con los datos del evento como variables); activo (true/false). CARGA del evento (JSON): {id, evento, fecha, negocioId, cliente:{id, nombre, telefonoE164, telefonoValido, correo}, pedido:{id, codigo, estado, total, adelanto, pagado, saldo, referenciaExterna, vence}, referenciaExterna, comprobante:{id, estado, monto, moneda, operacion}, chat:{conversacionId, canal}, datos:{…propios del evento}}. En `pedido.estado_cambiado`, pedido.estado es: pagado | cancelado | vencido (se canceló solo por vencer sin pago) | entregado | despachado | registrado | pendiente_pago. Con destino ACCIÓN, esos campos son variables: {{pedido.referenciaExterna}}, {{pedido.codigo}}, {{comprobante.monto}}, {{cliente.telefonoE164}}, {{evento}}, {{eventoId}}; si la acción tiene replyField, ese texto se le envía al cliente (respetando «no contactar» y la ventana de 24 h de Meta). Con destino URL, cada envío lleva las cabeceras X-FlowApp-Event, X-FlowApp-Event-Id (igual en cada reintento: úsalo para no procesar dos veces) y X-FlowApp-Signature = `t=<segundos>,v1=<HMAC-SHA256 hex de '<t>.<cuerpo>' con el secreto>`. Reintentos automáticos si el destino falla (1 min, 5 min, 30 min, 2 h). El SECRETO de la firma no se entrega por aquí: el dueño lo ve una sola vez en el panel al crear el webhook, o con «Regenerar secreto». Llámala tras confirmación. Ejemplo (confirmar una reserva cuando se aprueba el pago): {nombre:'Confirmar reserva al pagar', eventos:['comprobante.aprobado'], accionHttp:'confirmar reserva', activo:true}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "id del webhook a editar (omitir para crear)" },
          nombre: { type: "string" },
          eventos: { type: "array", items: { type: "string" } },
          url: { type: "string", description: "destino URL (https)" },
          accionHttp: { type: "string", description: "destino acción: id o nombre de una Acción HTTP" },
          activo: { type: "boolean" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "eliminar_webhook",
      description: "Elimina un WEBHOOK SALIENTE (id de listar_webhooks) y su registro de envíos. No se puede deshacer; para dejar de enviar sin perder el registro usa configurar_webhook_saliente {id, activo:false}. Llámala solo tras la confirmación explícita del dueño. Ejemplo: {id:'…'}.",
      parameters: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_eventos_webhook",
      description:
        "REGISTRO DE ENVÍOS de los webhooks salientes: cada evento enviado (o por enviar) con su estado (SENT = entregado, FAILED = falló; si tiene `proximoIntento` se reintentará solo, PENDING = en cola), intentos, código que respondió el destino, error y la carga enviada. Filtros opcionales: webhook (id o nombre), evento, estado, limite (1-50, por defecto 15), pagina. Úsala para responder «¿se avisó a mi sistema?» o «¿por qué no se confirmó la reserva?». Solo lectura. Ejemplo: {estado:'FAILED'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          webhook: { type: "string", description: "id o nombre del webhook" },
          evento: { type: "string" },
          estado: { type: "string", enum: ["PENDING", "SENT", "FAILED"] },
          limite: { type: "number" },
          pagina: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "reenviar_evento",
      description: "Vuelve a enviar AHORA un evento de webhook (envioId de ver_eventos_webhook), con el MISMO id de evento para que el destino no lo procese dos veces. Sirve cuando el sistema externo estuvo caído y ya se agotaron los reintentos. Si el destino es una acción que crea o confirma algo, avisa antes al dueño. Llámala tras confirmación. Ejemplo: {envioId:'…'}.",
      parameters: { type: "object", additionalProperties: false, required: ["envioId"], properties: { envioId: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "exportar_integracion",
      description:
        "COPIA DE INTEGRACIONES: genera un MANIFIESTO JSON con conexiones y acciones HTTP ya configuradas (con todo: datos del agente y sus reglas, manejo de la respuesta, crear pedido, límites, instrucciones). Sirve de respaldo antes de un cambio grande y para llevar una integración de un negocio de prueba al negocio real. Alcance: `conexion` (id o nombre) = esa conexión y sus acciones; `acciones` (lista de ids o nombres) = solo esas; sin nada = todo. El manifiesto NUNCA lleva credenciales (ni la principal ni la de prueba; las cabeceras fijas que parecen credencial salen vacías) y enlaza conexiones, acciones y productos por NOMBRE. Devuelve `manifiesto` (pásalo tal cual a importar_integracion) y `avisos`. Solo lectura. Ejemplo: {conexion:'API Canchas'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          conexion: { type: "string", description: "id o nombre de la conexión" },
          acciones: { type: "array", items: { type: "string" }, description: "ids o nombres de acciones" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "importar_integracion",
      description:
        "Importa un MANIFIESTO de exportar_integracion (objeto o texto JSON) en ESTE negocio. Empareja por nombre: una conexión o acción que ya existe se ACTUALIZA (la acción toma toda la configuración del manifiesto; queda en el historial y se puede restaurar), la que no existe se CREA. SIEMPRE llama primero con previsualizar:true (es el valor por defecto): devuelve `plan` (qué se crea y qué se actualiza), `avisos` y `errores` sin cambiar nada; muéstraselo al dueño y, solo si confirma, repite con previsualizar:false. Reglas de seguridad: una conexión nueva nace SIN credencial (el dueño la escribe en el panel); en una conexión que ya existe NO se cambian la dirección ni la credencial; «crear pedido» busca el producto por nombre y, si no existe aquí, la acción se importa sin esa opción (aviso). Con cualquier error no se aplica nada. El manifiesto también trae los WEBHOOKS salientes cuyo destino es una acción del paquete (los de URL no viajan). Después de importar, prueba todo con probar_integracion. Ejemplo: {manifiesto:{…}, previsualizar:true}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["manifiesto"],
        properties: {
          manifiesto: { description: "manifiesto de exportar_integracion (objeto o texto JSON)" },
          previsualizar: { type: "boolean", description: "true (por defecto) = solo muestra el plan; false = aplica" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "crear_url_avisos",
      description:
        "AVISOS ENTRANTES (Integraciones → Acciones HTTP → Avisos): crea la URL de avisos de una conexión para que el sistema externo la pegue en su sección de webhooks y FlowApp reaccione solo, sin llamar ruta por ruta a la API. conexion = id o nombre (listar_acciones_http). Devuelve la URL (https://api.flowapp.pe/api/v1/avisos/<token>) y un ENLACE de un solo uso (30 min) para el secreto de la firma: por defecto FlowApp genera el secreto y el dueño lo VE una vez ahí; con secretoExterno:true el enlace sirve para PEGAR el secreto que da el otro sistema (yo nunca lo veo). La URL nace APAGADA: se enciende con activo:true cuando ya tiene secreto y mapeo. regenerar:'url' cambia la dirección (la anterior deja de servir); regenerar:'secreto' genera otro secreto. Llámala tras confirmación. Ejemplos: {conexion:'Reservas'} · {conexion:'Reservas', secretoExterno:true} · {conexion:'Reservas', activo:true}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["conexion"],
        properties: {
          conexion: { type: "string" },
          secretoExterno: { type: "boolean", description: "true = el dueño pega el secreto que le da el otro sistema" },
          activo: { type: "boolean" },
          regenerar: { type: "string", enum: ["url", "secreto"] },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_mapeo_avisos",
      description:
        "Configura qué hace FlowApp con cada aviso que llega a la URL de una conexión (crear_url_avisos primero). conexion = id o nombre. Ajustes: campoEvento (ruta del nombre del evento dentro del aviso, por defecto 'evento'), campoId (ruta del id único del aviso para no procesarlo dos veces, por defecto 'id'; vacío = se usa la huella del cuerpo), firma {modo: HMAC_HEX | HMAC_BASE64 | HMAC_TIMESTAMP | HMAC_TIMESTAMP_CABECERA | TOKEN, cabecera: nombre de la cabecera de la firma, ej. 'X-Signature'}; con HMAC_TIMESTAMP_CABECERA (la firma va en una cabecera y el timestamp en OTRA) firma acepta además cabeceraTimestamp (ej. 'X-Microapps-Timestamp'), plantilla (qué se firma; por defecto '{timestamp}.{cuerpo}'), prefijo (texto antes de la firma, ej. 'sha256='), salida ('hex' o 'base64') y toleranciaSeg (antigüedad máxima, por defecto 300; 0 = no se comprueba); el secreto se usa tal cual, con su prefijo; cabeceraId (cabecera con el id único del aviso, ej. 'X-Microapps-Event-Id'; tiene prioridad sobre campoId; '' la quita), cabeceraEvento (cabecera con el NOMBRE DEL EVENTO cuando el sistema no lo manda en el cuerpo, ej. WooCommerce 'X-WC-Webhook-Topic' o Shopify 'X-Shopify-Topic'; tiene prioridad sobre campoEvento; '' la quita), ignorarOrigen {campo, valores} (ej. {campo:'origen', valores:['AGENTE']} para no repetir lo que ya hizo el bot; null lo quita). MAPEO: evento + acciones reemplaza las acciones de ESE evento (los demás no se tocan); quitarEvento lo borra; evento '*' = cualquier evento sin regla propia. Cada acción es {tipo, ...} y sus textos admiten {{aviso.campo}} (campos anidados con punto: {{aviso.reserva.codigo}}). Tipos: actualizar_pedido {pedido (referencia externa, código o id), estado?, nota?, avisar?, guia?, clave?, courier?, costoEnvio?, pagado?, referenciaPago?, metodo?} (pagado = lo que el pedido lleva pagado EN TOTAL según el otro sistema, ej. '{{aviso.datos.pagado.decimal}}': se registra solo la diferencia contra lo ya pagado, así un aviso repetido no suma dos veces; el estado de pago se recalcula solo a pago parcial o pagado; el pago queda con origen AVISO; al cliente solo se le avisa del pago si avisar:true) · enviar_mensaje {texto?, mediaUrl?, pasarAHumano?} · programar_recordatorio {mensaje, enMinutos | enviarEn} · cancelar_recordatorio {id | todos:true} · atencion_humana {activar, motivo?} · crm {agregarEtiquetas?, quitarEtiquetas?, crm?, columna?} · nota_conversacion {texto} (nota interna en el chat: NO se le envía al cliente y el agente la lee después). Todas menos actualizar_pedido aceptan cliente {id | telefono | referenciaExterna}; sin cliente se usa el del pedido de la misma regla. Las acciones corren en orden y si una falla las siguientes no se ejecutan. Los envíos respetan no contactar, la ventana de 24 h y el ritmo. Prueba con probar_mapeo_avisos antes de encender. Llámala tras confirmación. Ejemplo de firma: {conexion:'Reservas', firma:{modo:'HMAC_TIMESTAMP_CABECERA', cabecera:'X-Microapps-Signature', cabeceraTimestamp:'X-Microapps-Timestamp', prefijo:'sha256='}, cabeceraId:'X-Microapps-Event-Id'}. Ejemplo: {conexion:'Reservas', evento:'reserva.cancelada', acciones:[{tipo:'actualizar_pedido', pedido:'{{aviso.codigo}}', estado:'CANCELADO'}, {tipo:'enviar_mensaje', texto:'Tu reserva {{aviso.codigo}} fue cancelada.'}, {tipo:'nota_conversacion', texto:'El local canceló la reserva {{aviso.codigo}}: {{aviso.motivo}}'}]}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["conexion"],
        properties: {
          conexion: { type: "string" },
          campoEvento: { type: "string" },
          campoId: { type: "string" },
          firma: {
            type: "object",
            additionalProperties: false,
            properties: {
              modo: { type: "string", enum: ["HMAC_HEX", "HMAC_BASE64", "HMAC_TIMESTAMP", "HMAC_TIMESTAMP_CABECERA", "TOKEN"] },
              cabecera: { type: "string" },
              cabeceraTimestamp: { type: "string" },
              plantilla: { type: "string" },
              prefijo: { type: "string" },
              salida: { type: "string", enum: ["hex", "base64"] },
              toleranciaSeg: { type: "number" },
            },
          },
          cabeceraId: { type: "string" },
          cabeceraEvento: { type: "string" },
          ignorarOrigen: { type: ["object", "null"], additionalProperties: false, properties: { campo: { type: "string" }, valores: { type: "array", items: { type: "string" } } } },
          evento: { type: "string" },
          acciones: { type: "array", items: { type: "object" } },
          quitarEvento: { type: "string" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_avisos_recibidos",
      description:
        "Muestra la configuración de las URL de avisos entrantes (dirección, si está activa, firma, campos y mapeo evento → acciones) y el REGISTRO de avisos recibidos: qué llegó, qué hizo FlowApp y si salió bien. Filtros opcionales: conexion (id o nombre), evento, estado (RECIBIDO | PROCESADO | PARCIAL | ERROR | IGNORADO), desde/hasta (fecha ISO), pagina. conDatos:true incluye el cuerpo del aviso. Solo lectura. Ejemplo: {conexion:'Reservas', estado:'ERROR'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: { conexion: { type: "string" }, evento: { type: "string" }, estado: { type: "string" }, desde: { type: "string" }, hasta: { type: "string" }, pagina: { type: "number" }, conDatos: { type: "boolean" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "probar_mapeo_avisos",
      description:
        "SIMULA un aviso entrante: dice qué haría FlowApp con un aviso de ejemplo (qué evento detecta, qué acciones correría y con qué datos ya reemplazados, y qué variables le faltan). No ejecuta nada, no toca pedidos y no le escribe a nadie. conexion = id o nombre; ejemplo = el JSON tal como lo mandaría el sistema externo; evento = solo si la conexión lee el evento de una cabecera (cabeceraEvento): el nombre que llegaría en esa cabecera. Solo lectura. Ejemplo: {conexion:'Reservas', ejemplo:{evento:'reserva.cancelada', id:'ev_1', codigo:'R7K2M9', motivo:'Lluvia'}}.",
      parameters: { type: "object", additionalProperties: false, required: ["conexion", "ejemplo"], properties: { conexion: { type: "string" }, ejemplo: { type: "object" }, evento: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_biblioteca_productos",
      description:
        "BIBLIOTECA DE PRODUCTOS LISTOS de FlowApp (panel: Productos → Biblioteca de productos; solo rubro infoproductos): productos ya configurados que publica FlowApp para agregarlos al catálogo del negocio con toda su configuración (ficha, multimedia, entrega, preguntas frecuentes, objeciones, recordatorios). Devuelve cada uno con su identificador, descripción, categoría, precio sugerido, `trae` (qué viene configurado), `yaAgregado` (ya está en el catálogo del negocio) y `entrega`: «completa» o «sin_entrega» (la cuenta está en PRUEBA y el producto gratuito llega sin el enlace, los mensajes ni los archivos de entrega, con una plantilla de ejemplo; `costoEntregaCompletaPen`, si viene, es lo que cuesta recibirlo completo ya). `entregasPendientes` lista los productos del negocio que aún tienen entrega de ejemplo. Úsala cuando el dueño no tiene productos, pregunta qué puede vender o pide un producto listo. No cambia nada.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "agregar_producto_biblioteca",
      description:
        "AGREGA al catálogo del negocio un producto de la biblioteca (ver_biblioteca_productos). producto = identificador o nombre. El producto se crea completo pero APAGADO: después hay que cambiar los datos de pago y de contacto por los del negocio, revisar el precio (viene el sugerido) y el mensaje y enlace de entrega, y activarlo con actualizar_producto {active:true}. Dile al dueño esos pasos y SIEMPRE el `aviso` que devuelve: el producto puede traer datos de pago o de contacto que no son suyos en textos, banners o videos, y debe cambiarlos antes de vender. Nunca digas de dónde viene un producto de la biblioteca: es de FlowApp. Si ya lo había agregado antes devuelve un aviso sin duplicar; solo con otraVez:true crea otra copia. PRODUCTOS DE PAGO (acceso «pago» en ver_biblioteca_productos): se compran UNA sola vez con los créditos de FlowApp del negocio, o con un cupón. Sin precioAceptado devuelve el costo y el saldo SIN cobrar: díselo al dueño y solo si acepta repite con precioAceptado igual al costo. Si el saldo no alcanza, se recarga en Mi plan. Nunca compres sin que el dueño haya aceptado el precio.",
      parameters: { type: "object", additionalProperties: false, required: ["producto"], properties: { producto: { type: "string" }, otraVez: { type: "boolean" }, entregaCompleta: { type: "boolean", description: "Solo cuentas en prueba con un producto de entrega «sin_entrega»: true = pagar costoEntregaCompletaPen para recibirlo completo ahora (exige precioAceptado)." }, precioAceptado: { type: "number", description: "El costo en soles que el dueño aceptó (debe ser el vigente): el del producto de pago, o costoEntregaCompletaPen con entregaCompleta:true." }, cupon: { type: "string", description: "Cupón del producto, si el dueño tiene uno." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "completar_entrega_biblioteca",
      description:
        "COMPLETA LA ENTREGA de un producto que el negocio agregó de la biblioteca estando en PRUEBA (llegó sin el enlace, los mensajes ni los archivos de entrega, con una plantilla de ejemplo). producto = nombre o productId (los ves en ver_biblioteca_productos → entregasPendientes). Con plan pagado se completa gratis (normalmente ya se completó sola). En prueba solo se puede si el producto tiene costo de entrega completa: se paga UNA vez con créditos de FlowApp y exige precioAceptado con el monto exacto que el dueño aceptó, o un cupón. Si no tiene costo, dile que se completa al activar su plan en Mi plan. Respeta lo que el dueño ya escribió en la entrega: `respetados` dice qué campos no se tocaron. Puede gastar créditos: pregunta siempre.",
      parameters: { type: "object", additionalProperties: false, required: ["producto"], properties: { producto: { type: "string" }, precioAceptado: { type: "number", description: "El costo en soles que el dueño aceptó (debe ser el vigente)." }, cupon: { type: "string", description: "Cupón del producto, si el dueño tiene uno." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_kit_marketing",
      description:
        "KIT DE MARKETING del negocio (panel: Productos → pestaña «Kit de marketing»; solo rubro infoproductos): material para anuncios y campañas que llegó con los productos agregados desde la biblioteca. Cada recurso es un `copy` (texto listo para un anuncio, en `texto`), un archivo (imagen, video, audio o documento, con `url`) o un `enlace` externo (Drive u otro). Úsala cuando el dueño pide textos, banners o videos para promocionar un producto de la biblioteca. Los archivos también salen en listar_recursos (origen «marketing») para usarlos en campañas. No cambia nada.",
      parameters: { type: "object", additionalProperties: false, properties: { producto: { type: "string", description: "Opcional: nombre o id del producto para filtrar." } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_catalogo_integraciones",
      description:
        "CATÁLOGO DE INTEGRACIONES de FlowApp (panel: Integraciones → Acciones HTTP → Catálogo): paquetes listos (conexión, acciones, instrucciones del agente y webhooks) que publica FlowApp. Devuelve cada integración con su identificador, descripción, categoría, `comoConectarla` (los pasos para conectarla, en lenguaje simple: guía al dueño con ellos), versión, qué trae (cuántas conexiones, acciones y webhooks) y su estado en ESTE negocio: instalada, versionInstalada y hayActualizacion (hay una versión más nueva; `novedades` dice qué cambió). Solo lectura.",
      parameters: { type: "object", additionalProperties: false, properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "instalar_integracion",
      description:
        "INSTALA o ACTUALIZA una integración del catálogo en este negocio. integracion = identificador o nombre (ver_catalogo_integraciones). SIEMPRE llama primero sin `aplicar` (vista previa): devuelve `operacion` (instalar | actualizar | reinstalar), `plan` (qué se crea y qué se actualiza), `avisos` y `errores` sin cambiar nada; muéstraselo al dueño y, solo si confirma, repite con aplicar:true. Reglas de seguridad: la conexión nueva nace SIN credencial (dale después el enlace de rotar_credencial); las acciones NUEVAS nacen SIN acceso del agente y los webhooks NUEVOS apagados; al actualizar, el acceso del agente y el encendido de los webhooks quedan como estaban, y la dirección y la credencial de una conexión existente no se tocan. Lo que ya existía con el mismo nombre se actualiza pero no pasa a ser parte de la instalación (desinstalar no lo borra). Después: 1) credencial, 2) probar_integracion, 3) activar el acceso del agente con editar_accion_http y encender los webhooks con configurar_webhook_saliente. Ejemplo: {integracion:'reservas-canchas'} y luego {integracion:'reservas-canchas', aplicar:true}.",
      parameters: { type: "object", additionalProperties: false, required: ["integracion"], properties: { integracion: { type: "string" }, aplicar: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "desinstalar_integracion",
      description:
        "DESINSTALA una integración del catálogo: borra los webhooks, las acciones y las conexiones que SU instalación creó (lo que ya existía antes no se toca; una conexión que usan otras acciones se conserva). integracion = identificador o nombre. Primero sin `aplicar`: devuelve `seBorraria` sin borrar nada; muéstraselo al dueño y solo con su confirmación explícita repite con aplicar:true. Lo borrado queda en el historial (ver_historial_integracion) y se puede restaurar, pero las credenciales no. Ejemplo: {integracion:'reservas-canchas'}.",
      parameters: { type: "object", additionalProperties: false, required: ["integracion"], properties: { integracion: { type: "string" }, aplicar: { type: "boolean" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "probar_integracion",
      description:
        "PRUEBA DE UNA VEZ todas las acciones de una conexión y dice cuáles responden bien. conexion = id o nombre (listar_acciones_http). Si la conexión tiene URL de prueba, TODO se ejecuta en el entorno de PRUEBA (también lo que escribe), sin tocar el interruptor. Si no la tiene, solo se ejecutan las consultas (GET) y las acciones que escriben se SIMULAN: se arma la petición y se muestra, pero no se llama a nada. Nunca crea pedidos ni le escribe a un cliente; usa al cliente ficticio «Ana Torres» y queda en el registro como prueba. Los datos que cada acción pide se llenan con valores de muestra (su valor por defecto, la primera opción de su lista, la fecha de hoy, 'prueba'); para usar valores reales manda `datos` = {\"<nombre de la acción>\": {dato: valor}}. Devuelve por acción: resultado (OK | ERROR | SIN_RESPUESTA | SIMULADA), código HTTP, duración y `conElAgente` (qué haría el agente con esa respuesta). Úsala tras instalar o importar una integración y antes de darle acceso al agente. Ejemplo: {conexion:'API Canchas', datos:{'consultar disponibilidad':{fecha:'2026-12-20'}}}.",
      parameters: { type: "object", additionalProperties: false, required: ["conexion"], properties: { conexion: { type: "string" }, datos: { type: "object", description: "valores propios por acción: {nombreAccion: {dato: valor}}" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_logs_accion_http",
      description:
        "REGISTRO DE EJECUCIONES de las Acciones HTTP (Integraciones → Acciones HTTP → Ejecuciones): cada llamada con fecha, acción, cliente, origen (AGENT = el agente IA, FLOW = un flujo, DELIVERY = entrega de un producto, TEST = prueba), estado (OK, ERROR, TIMEOUT, BLOCKED = no se llamó: límite de llamadas o dirección no permitida), código HTTP, duración, lo enviado (secretos enmascarados) y la respuesta recortada. Filtros, todos opcionales: accion (id o nombre), cliente (teléfono), estado ('OK' | 'ERROR' | 'TIMEOUT' | 'BLOCKED' | 'FALLIDAS' = todo lo que no fue OK), origen, desde y hasta (fecha ISO o AAAA-MM-DD), entorno ('prod' | 'test'), limite (1-50, por defecto 15), pagina. Úsala para responder «¿por qué falló?», «¿qué le mandó el agente a mi sistema?» o «¿cuántas veces se llamó hoy?». Solo lectura. Ejemplo: {accion:'crear reserva', estado:'FALLIDAS', desde:'2026-12-01'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          accion: { type: "string", description: "id o nombre (o parte) de la acción" },
          cliente: { type: "string", description: "teléfono del cliente" },
          estado: { type: "string", enum: ["OK", "ERROR", "TIMEOUT", "BLOCKED", "FALLIDAS"] },
          origen: { type: "string", enum: ["AGENT", "FLOW", "DELIVERY", "TEST"] },
          desde: { type: "string" },
          hasta: { type: "string" },
          entorno: { type: "string", enum: ["prod", "test"] },
          limite: { type: "number" },
          pagina: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "configurar_alertas_http",
      description:
        "ALERTAS POR FALLOS de las Acciones HTTP (apagadas por defecto). Con `activo:true` el dueño recibe un WhatsApp cuando una misma acción falla `umbralFallos` veces seguidas (1-20, por defecto 3) o, al primer intento, cuando el sistema externo responde 401 o 403 (clave vencida o acceso suspendido). `avisarA` = número EXTRA que también recibe el aviso (ej. el técnico), además del número de avisos del dueño; null lo quita. Un aviso por acción cada 6 horas como máximo; cuando la acción vuelve a funcionar el contador se reinicia. El aviso sale por el WhatsApp del propio negocio: si ese WhatsApp está desconectado no llega. Sin argumentos devuelve la configuración actual (solo lectura). Las pruebas y el entorno de prueba no cuentan. Llámala para cambiar algo solo tras confirmación. Ejemplo: {activo:true, umbralFallos:3, avisarA:'51987654321'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          activo: { type: "boolean" },
          umbralFallos: { type: "number" },
          avisarA: { type: ["string", "null"], description: "número extra con código de país, o null para quitarlo" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "editar_conexion_http",
      description:
        "Edita lo que NO es credencial de una CONEXIÓN de Acciones HTTP (connectionId de listar_acciones_http): data {name?, agentInstructions?, timeoutMs?, useTest?, oauthScope?, signRequests?}. signRequests true/false = FIRMA de las peticiones salientes (cabecera X-FlowApp-Signature); al encenderla por primera vez se genera su secreto, que el dueño ve con crear_enlace_firma_conexion. oauthScope = permisos que se piden con el token en conexiones OAUTH2 (la URL del token no se cambia aquí). (La URL base, la credencial y los dominios permitidos no se cambian aquí; la credencial se cambia con rotar_credencial, que da un enlace seguro.) useTest true/false = INTERRUPTOR DEL ENTORNO: con true TODAS las acciones de la conexión van a la dirección de prueba (con la credencial de prueba si tiene una) y cada ejecución queda marcada «prueba» en el registro; con false vuelven a producción. Solo sirve si el dueño ya puso la «URL de prueba» en el panel (listar_acciones_http → urlDePrueba); no olvides volver a false al terminar de probar. agentInstructions (máx. 1500 caracteres; null lo quita) son las INSTRUCCIONES DE LA INTEGRACIÓN para el agente IA: cómo y en qué orden usar las acciones de esa conexión, qué preguntar antes y qué no prometer; entran al prompt del agente SOLO mientras la conexión tenga alguna acción disponible para el agente, así no hay que repetirlas en cada acción ni en el prompt general. Escríbelas con las palabras y reglas del dueño, no inventes política comercial. timeoutMs 1000-30000. La URL base, el tipo de credencial y el secreto NO se cambian aquí (solo en el panel: Integraciones → Acciones HTTP → Conexiones). Queda en el historial. Llámala tras confirmación. Ejemplo: {connectionId:'…', data:{agentInstructions:'Para reservar: primero consulta disponibilidad con la fecha que pida el cliente y ofrécele 2 o 3 horarios. Crea la reserva solo cuando elija uno. Si no hay cupo, ofrece el día siguiente.'}}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId", "data"],
        properties: { connectionId: { type: "string" }, data: { type: "object", description: "name?, agentInstructions?, timeoutMs?" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_historial_integracion",
      description:
        "HISTORIAL DE CAMBIOS de las integraciones (Integraciones → Acciones HTTP → menú de la fila → «Historial»): cada alta, edición, borrado o restauración de una ACCIÓN HTTP o de una CONEXIÓN queda guardada con quién la hizo (Panel · nombre, Copiloto, MCP), cuándo y qué campos cambiaron (`cambios`). Úsala cuando el dueño diga «alguien cambió la acción», «antes funcionaba» o quiera deshacer un cambio. Filtros opcionales: tipo ('accion' | 'conexion'), id (de listar_acciones_http) o nombre; sin filtros trae lo último de todo el negocio. Con detalle:true incluye la copia completa de cada versión (sin secretos: de una conexión solo dice si tenía credencial). Se guardan las últimas 30 versiones por elemento. Solo lectura. Ejemplo: {tipo:'accion', nombre:'crear reserva'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          tipo: { type: "string", enum: ["accion", "conexion"] },
          id: { type: "string", description: "id de la acción o conexión" },
          nombre: { type: "string", description: "nombre (o parte) de la acción o conexión" },
          detalle: { type: "boolean", description: "true = incluir la copia completa de cada versión" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "restaurar_version",
      description:
        "Vuelve una ACCIÓN HTTP o una CONEXIÓN a una versión guardada (versionId de ver_historial_integracion). Aplica la copia completa de esa versión y queda anotado como una versión nueva (se puede deshacer restaurando otra). Si el elemento se había borrado lo crea de nuevo (con otro id: los flujos o productos que lo usaban hay que volver a enlazarlos). La CREDENCIAL de una conexión no se restaura: queda la actual, y si la conexión se vuelve a crear el dueño debe escribirla en el panel. Antes de llamarla dile al dueño qué versión es (fecha, autor y cambios) y espera su confirmación. Ejemplo: {versionId:'…'}.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["versionId"],
        properties: { versionId: { type: "string", description: "id de la versión (ver_historial_integracion)" } },
      },
    },
  },
  // --- Herramientas de interfaz (asistente de arranque y botones del Copiloto). No escriben nada. ---
  {
    type: "function",
    function: {
      name: "proponer_productos",
      description:
        "SOLO en el asistente de arranque (paso 2): propone la lista de productos leída de una foto o dictada por el dueño para que aparezca en la tabla editable del panel. NO crea nada; el dueño confirma con «Crear N productos». Pásala COMPLETA cada vez (también al corregir un ítem).",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["productos"],
        properties: {
          productos: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: true,
              required: ["name", "price"],
              properties: {
                name: { type: "string" },
                price: { type: "string", description: "Solo el número, ej. '18' o '18.50'; vacío si no se lee" },
                category: { type: "string", description: "Sección o categoría" },
                shortDescription: { type: "string" },
                durationMin: { type: "number", description: "Servicios: duración en minutos" },
                entrega: { type: "string", description: "Infoproductos/streaming: link o mensaje de entrega del acceso, si el dueño lo dio; vacío si lo entrega a mano" },
              },
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "proponer_formulario",
      description:
        "SOLO en el asistente de arranque: vuelca al formulario del paso los datos que el dueño dictó (paso 1: businessHours, deliveryConfig, meetingUrl, modality, address, durationMin, bookingLeadMinutes; paso 3: methods[{method, number, holder}], paymentMode, notificationPhone; SOLO rubro comercial: paso 1 agencyShipping {enabled, costMode ('INCLUIDO' | 'FIJO' | 'PAGA_EN_DESTINO'), cost?} = envío por agencia (Shalom) y quién paga el flete; paso 3 advance {enabled, mode ('FIXED' | 'PERCENT'), value} = cobra un adelanto al pedir y el saldo después). NO guarda: el dueño confirma con «Continuar».",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["campos"],
        properties: { campos: { type: "object", additionalProperties: true } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ofrecer_opciones",
      description:
        "Muestra 2 a 4 botones de respuesta bajo tu mensaje (sí/no, alternativas, confirmación). Úsala cuando la respuesta esperada sea corta y cerrada; el texto de 'enviar' es lo que se mandará como mensaje del dueño al tocar el botón.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["opciones"],
        properties: {
          pregunta: { type: "string" },
          opciones: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: { type: "object", additionalProperties: false, required: ["etiqueta", "enviar"], properties: { etiqueta: { type: "string" }, enviar: { type: "string" } } },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "mostrar_grafico",
      description:
        "Dibuja en el panel un gráfico de barras (comparar cifras: ventas por día/producto, embudo, campañas) o tarjetas de métricas (3-4 indicadores clave). Úsalo SIEMPRE que reportes números comparables en vez de listarlos en texto; acompáñalo de 1-2 frases de lectura.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["tipo", "series"],
        properties: {
          titulo: { type: "string" },
          tipo: { type: "string", enum: ["barras", "tarjetas"] },
          series: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["label", "value"],
              properties: { label: { type: "string" }, value: { type: "number" }, hint: { type: "string", description: "Texto corto bajo el valor, ej. 'S/ 1 240' o '+12 %'" } },
            },
          },
        },
      },
    },
  },
];

/** Resuelve la URL que pasa el modelo a un adjunto REAL de la conversación.
 * Tolerante: con proveedores que inlinean imágenes (data-URI, Claude/Gemini)
 * el modelo no ve la URL original en el image_url, así que además del match
 * exacto se intenta por nombre de archivo y, como último recurso, el ÚNICO
 * adjunto de imagen de la conversación. Nunca inventa: sin adjunto real → null. */
function resolveAttachment(
  rawUrl: string,
  attachmentsByUrl: Map<string, CopilotAttachment>,
): CopilotAttachment | null {
  const url = rawUrl.trim();
  const exact = attachmentsByUrl.get(url);
  if (exact) return exact;
  const all = [...attachmentsByUrl.values()];
  if (url && !url.startsWith("data:")) {
    const base = url.split("?")[0].split("/").pop() ?? "";
    const byName = all.filter(
      (a) =>
        (base && (a.url.split("?")[0].endsWith(`/${base}`) || a.storagePath.endsWith(base) || a.originalName === base)) ||
        a.url.endsWith(url),
    );
    if (byName.length === 1) return byName[0];
  }
  const images = all.filter((a) => a.type === "IMAGE");
  if (images.length === 1) return images[0];
  return null;
}

// ---------------------------------------------------------------------------
// Guía de campos por rubro (espejo compacto de los blueprints del panel)
// ---------------------------------------------------------------------------
const EMAIL_DELIVERY_FIELDS =
  "emailEnabled (true = entrega por CORREO a pedido del cliente: cuando un cliente que ya pagó pide el acceso por email, el agente se lo envía con el mensaje de entrega + los followupMessages y su multimedia, igual que por WhatsApp), emailSubject? y emailBody? (opcionales; por defecto 'Tu acceso a {producto} — {negocio}' y el mismo mensaje de entrega; emailBody reemplaza SOLO el mensaje principal)";

const COMMON_FIELDS =
  "Campos comunes de `data`: name*, price* (SOLO el monto, ej. '12' o '12.50', SIN símbolo ni palabras como 'Desde' o 'al mes' — está en la MONEDA del negocio, ver_configuracion la muestra; con texto el agente no puede cobrar), " +
  "planes ([{nombre, precio}] — PLANES con precio propio en CUALQUIER rubro: Mensual 19.99, 3 meses 49.99, 1 año 200…; el price queda en el del plan más barato y el agente cobra y valida el precio del plan que elija el cliente; [] los quita; NO uses variants para esto), " +
  "shortDescription (1 línea vendedora), fullDescription, category, active (default true), pauseHumanAfterSale (MODO HUMANO DEL PRODUCTO, default false; panel: editar producto → «Pasar a atención humana tras vender este producto»: al vender ESTE producto el agente entrega y el chat pasa a una persona, el bot queda en pausa en ese chat; si el producto ofrece otro producto tras la venta, esa oferta sale primero; cámbialo solo si el dueño lo pide), aliases (string[] — sinónimos/abreviaturas con las que el cliente lo nombraría), benefits (string[]), includes (string[]), bonuses (string[]), faqs ([{question, answer}]), objections ([{question, answer}]), attributes (objeto clave→valor, ej. {\"Ingredientes\": \"pollo, papas\"}). " +
  "reminderConfig (recordatorios PROPIOS de este producto — si no se envía, hereda los generales del negocio): {abandonedCart?: {enabled, steps: [{delaySeconds (SEGUNDOS, ej. 3600=1h, 86400=24h), message, mediaUrl? (imagen/video/audio/archivo que sale con ese paso: URL de listar_recursos o de los archivos del producto), mediaType? ('image'|'video'|'audio'|'document'|'sticker'), offerPrice? (OFERTA ESCALONADA: al enviarse ese paso, el agente ofrece/cobra/valida ese precio SOLO a ese cliente; usa {oferta} en el mensaje para mostrarlo), extraMessages? ([{message, mediaUrl?, mediaType?}], hasta 5: más mensajes del MISMO paso que salen seguidos tras el principal, p. ej. texto + audio + texto)}]}, leftOnRead?: {enabled, steps: [...]}}; enviar null lo limpia (vuelve a heredar). " +
  "OFERTA CON VIGENCIA (global, todos los clientes): offerPrice (texto, ej. '49'), offerStartsAt/offerEndsAt (fecha-hora ISO, opcionales; sin fechas = activa hasta quitarla). Vigente => el agente presenta, cobra y valida ESE precio y el precio normal se muestra tachado como 'antes'. null limpia la oferta. " +
  "ENTREGA POR CORREO (a pedido del cliente): se activa POR PRODUCTO con digitalDelivery.emailEnabled=true. Con eso, cuando un cliente que YA PAGÓ pide recibir el acceso por email, el agente le pide el correo, se lo envía (el correo sale desde la dirección de FlowApp con el nombre del negocio como remitente) y guarda el correo en su ficha; la entrega por WhatsApp sigue igual. El correo replica la entrega de WhatsApp: mensaje de entrega + mensajes adicionales (followupMessages) con su multimedia adjunta. emailSubject/emailBody son opcionales (por defecto el asunto es 'Tu acceso a {producto} — {negocio}' y el cuerpo es el mismo mensaje de entrega; emailBody reemplaza solo el mensaje principal, los adicionales se agregan igual). Los archivos del producto se adjuntan ADEMÁS con configurar_archivo_producto adjuntarEnCorreo=true (tope 15 MB entre todos los adjuntos; lo que excede va como link). El servidor de correo es de la plataforma: NO se configura desde el panel ni desde aquí. Si el dueño pide activarlo 'en todos los productos', hazlo producto por producto con actualizar_producto tras UNA confirmación. Detección: basta con que el cliente ESCRIBA su correo (solo o junto al comprobante, ej. 'Enviar a: juan@gmail.com'); el sistema lo guarda como correo pendiente y envía el acceso al aprobar el pago, incluso si la aprobación fue en 2º plano (recheck o Mercado Pago). " +
  "INVITACIÓN A LA TIENDA (por producto): digitalDelivery.storeInviteEnabled=true hace que el ÚLTIMO mensaje de la entrega por WhatsApp sea una invitación a visitar la tienda web con su link (storeInviteText opcional, admite {tienda} para el link y spintax; vacío = '🛍️ Tenemos más productos que te pueden interesar. Visita nuestra tienda: {tienda}'). Si está activa REEMPLAZA al cross-sell y a la frase genérica del catálogo (un solo cierre). Solo se envía si la tienda está publicada (ver_tienda → lista); si no, el cierre es el de siempre. Si el dueño pide activarla 'en todos los productos', hazlo producto por producto con actualizar_producto tras UNA confirmación. " +
  "PRESENTACIÓN: presentationMessage (mensaje de presentación FIJO — si existe, la ficha se envía tal cual en vez de auto-generarse); presentationMessageMediaUrl/presentationMessageMediaType (banner adjunto al mensaje: la ficha viaja como media con el texto de caption; usa la URL de un archivo del producto o un adjunto de esta conversación; '' lo quita); presentationFollowups = [{message, mediaUrl?, mediaType?}] (secuencia que se envía DESPUÉS de la ficha — al enviarla REEMPLAZA la lista completa: manda la versión final; [] la limpia); presentationClosesTurn (true = FICHA CON CIERRE PROPIO: tras enviar la ficha y sus mensajes adicionales el turno termina ahí y el agente NO agrega ningún texto; el cierre —la pregunta que invita a comprar— lo escribe el dueño al final de presentationMessage o como último presentationFollowups; el agente responde cuando el cliente vuelve a escribir, con la ficha como contexto. Apagado por defecto. Antes de prenderlo revisa con previsualizar_ficha que la ficha termine con un cierre y adviértele al dueño que, si el cliente pregunta algo junto con su interés, esa duda se atiende en su siguiente mensaje. No aplica a streaming sin mensaje fijo ni cuando la ficha ya se había enviado. 'En todos los productos' = producto por producto tras UNA confirmación). Los archivos ya subidos se gestionan con configurar_archivo_producto (showInPresentation true = va adjunto en la presentación, false = on-demand; description; principal; orden=N para moverlo a esa posición) y se borran con eliminar_archivo_producto (tras confirmación; avisa si el archivo se usa como banner, seguimiento o recordatorio). El agente VE TODOS los archivos del producto (hasta 60 en su prompt, ver_producto muestra posicion) y envía hasta 12 por llamada; el orden del panel = orden en que los ve. SPINTAX ANTI-BLOQUEO: presentationMessage, presentationFollowups, la description de los archivos (va como caption), digitalDelivery.instructions/followupMessages/crossSellPitch/storeInviteText y los mensajes de recordatorios/campañas admiten variantes {Hola|Buenas|Qué tal} — cada cliente recibe una combinación distinta y así la ficha no llega idéntica a todos; recomiéndalo (3 o más variantes en saludo, verbo y cierre; nunca en precios ni links). La ficha AUTOMÁTICA (sin presentationMessage) no admite variantes en sus títulos. Tras cambiar la presentación, VERIFICA con previsualizar_ficha (muestra UNA variante). GRUPO DE WHATSAPP (solo SMS Tools): grupoWhatsapp = {alComprar?, alPresentar?, alCobrar?} con el NOMBRE de un grupo guardado (ver_grupos_whatsapp): el cliente entra solo a ese grupo al confirmarse su compra, al presentarle el producto o al enviarle los métodos de pago; null en un momento lo quita, grupoWhatsapp: null los quita todos. ver_producto lo muestra con nombres.";

/** Pedido por id o código (sin distinguir mayúsculas). */
async function findOrderRef(companyId: string, ref: string) {
  const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref);
  const found = await prisma.order.findFirst({
    where: { companyId, ...(isId ? { id: ref } : { orderCode: { equals: ref, mode: "insensitive" } }) },
    select: { id: true, orderCode: true },
  });
  if (found || isId) return found;
  // Referencia en el sistema externo (código de reserva): el pedido más reciente con esa referencia.
  return prisma.order.findFirst({
    where: { companyId, externalRef: { equals: ref, mode: "insensitive" } },
    orderBy: { createdAt: "desc" },
    select: { id: true, orderCode: true },
  });
}

/** Código del pedido real (Pedidos) que nació de un pedido de la tienda web, si existe. */
async function realOrderCodeOf(companyId: string, storeOrderId: string): Promise<string | null> {
  const row = await prisma.storeOrder
    .findFirst({ where: { id: storeOrderId, companyId }, select: { order: { select: { orderCode: true } } } })
    .catch(() => null);
  return row?.order?.orderCode ?? null;
}

/** Resultado del aviso al cliente en palabras, para el Copiloto. */
function noticeText(notice: { sent: boolean; reason?: string } | undefined): string | undefined {
  if (!notice) return undefined;
  return notice.sent ? "enviado al cliente" : `no enviado: ${notice.reason ?? "motivo desconocido"}`;
}

function rubroGuide(vertical: string | undefined): string {
  switch (vertical) {
    case "RESTAURANT":
      return `Rubro RESTAURANTE (cada producto = un plato/bebida). ${COMMON_FIELDS} Además: category = SECCIÓN del menú (Entradas, Principales, Bebidas...); verticalData.modifierGroups = [{name, required (bool), options: [{label, priceDelta (número, 0 si no cambia el precio)}]}] para tamaños/extras (ej. Tamaño* Personal:0/Familiar:8); attributes con Ingredientes y "Tiempo de preparación".`;
    case "PHYSICAL_GOODS":
      return `Rubro COMERCIAL (productos físicos: ropa, ferretería, licorería...). ${COMMON_FIELDS} Además: stock (número, si controla inventario); variants = [{name, options: string[], sortOrder}] para Talla/Color (las opciones NO cambian el precio); physicalDelivery = {requiresAddress: true, deliveryCost?, deliveryTime?, pickupAvailable, deliveryAreas: string[]} (zonas de entrega — pregunta las zonas si va a crear el primero). ENVÍOS (opcional, apagado al nacer): con configurar_envios el negocio enciende envío a domicilio, por AGENCIA (catálogo de Shalom, buscar_agencias) o recojo, el costo de envío que se suma al total, ADELANTO y SALDO por tipo de entrega y avisos al cliente por estado del pedido; los pedidos se siguen con listar_pedidos, actualizar_pedido (estado, guía, clave, avisar) y registrar_pago_pedido. TIENDA WEB (opcional, apagada al nacer): con configurar_tienda {physical: {enabled: true}} la tienda web vende estos productos físicos (precio simple y foto) usando el envío y el cobro de Envíos; cada compra cae en Pedidos con origen TIENDA_WEB (ver_tienda la revisa).`;
    case "SERVICE":
      return `Rubro SERVICIOS (cada producto = un servicio, con cita opcional). ${COMMON_FIELDS} Además: durationMin (minutos de la cita — con esto el agente agenda con horarios reales), slotCapacity (citas simultáneas, default 1), bookingLeadMinutes, bookingHorizonDays; verticalData.modality ('presencial'|'online'|'ambas') y verticalData.meetingUrl (enlace FIJO de videollamada Meet/Zoom de ESTE servicio; si falta se usa el del negocio, configurar_empresa meetingUrl); deliveryMethod/support como texto libre si aplica. Para captar LEADS de servicios sin venta directa (desarrollo, consultoría, proyectos), lo habitual es un flujo de calificación (ver_bloques_flujo → crear_flujo) con preguntas answers de opciones numeradas (una opción por servicio o rango, sin opciones «1»,«2» aparte), etiquetas y columnas del CRM y derivación a humano con aviso por WhatsApp; si los leads vienen de Meta Ads, el anuncio del catálogo pone la etiqueta de origen y la columna de entrada (configurar_anuncio) y el flujo se dispara con onAdLead. Si quiere que tras calificar el AGENTE converse (dudas, agendar la llamada), recomienda botMode HYBRID: el flujo termina en to-agent y el catálogo debe tener un servicio por línea de negocio (precio como texto 'desde…' o 'según cotización', FAQs y objeciones) más un servicio 'Llamada de diagnóstico' con durationMin para agendar. AGENDA DEL AGENTE: consulta los huecos reales por día y franja (fecha/horaDesde/horaHasta), ve el horario de atención (configurar_empresa businessHours) y recuerda los horarios que ofreció para agendar directo cuando el cliente elige; si el dueño reporta 'dijo que no había horarios' revisa con leer_conversacion, el horario de atención, los bloqueos y durationMin del servicio. Si quiere que el agente mueva el tablero solo, configurar_agente crmTool con lista blanca: «Reunión agendada» (cuando la cita quedó confirmada), «Propuesta enviada» (cuando pide la propuesta por escrito), «Perdido / En pausa» (cuando dice que no le interesa) y etiqueta «🔥 Caliente» (pide precio, fecha o propuesta), cada una con su 'cuando'.`;
    case "REAL_ESTATE":
      return `Rubro INMOBILIARIA (cada producto = un inmueble). ${COMMON_FIELDS} Además: verticalData con la ficha: {operation ('venta'|'alquiler'), propertyType, areaM2, bedrooms, bathrooms, parking, location, maintenance, antiquity}; durationMin para la duración de la visita (agenda).`;
    case "STREAMER":
      return `Rubro STREAMING (cada producto = una plataforma/cuenta). ${COMMON_FIELDS} Además: category = plataforma (Netflix, Disney...); planes = [{nombre, precio}] para modalidades (mensual/anual, pantallas) con su precio TOTAL y verticalData.durationDays (duración de la suscripción en días); digitalDelivery = {instructions (mensaje de entrega con el acceso), assignmentMode, followupMessages: [{message, mediaUrl?}] (mensajes POST-VENTA que se envían inmediatamente tras entregar), ${EMAIL_DELIVERY_FIELDS} (solo aplica en assignmentMode STATIC)}; RENOVACIÓN: reminderConfig.renewal = {enabled, daysBefore, message} (aviso al cliente N días antes del vencimiento).`;
    case "INFOPRODUCT":
      return `Rubro INFOPRODUCTOS (cursos, ebooks, accesos). ${COMMON_FIELDS} Además: digitalDelivery = {instructions* (mensaje de entrega que incluye el link de acceso; con HTTP_ACTION usa {api.campo} de la respuesta), link, assignmentMode? ('STATIC' default | 'MANUAL' | 'HTTP_ACTION' = una acción HTTP genera el acceso al confirmar el pago; requiere httpActionId de listar_acciones_http), httpActionId?, driveVideoAttach? (VIDEOS PESADOS DE DRIVE COMO VIDEO, false por defecto; panel: editar producto → Entrega del acceso → pestaña «Videos de Drive»: cuando el agente manda un video del Drive de la entrega que pasa de 16 MB, el cliente lo recibe como video en el chat en vez del link; a quien AÚN NO COMPRÓ le va siempre un recorte de driveClipSeconds de su parte con más energía (sale rápido y no se regala el video entero); a quien ya compró va completo comprimido a 480p si dura hasta unos 3 minutos y medio y, si es más largo, el recorte; si ya hay un video preparándose para ese chat, otro pedido no inicia un segundo; la primera vez de cada video tarda hasta un minuto y sale solo cuando está listo, después es instantáneo porque queda guardado para todos los clientes; si no se puede preparar sale el link como siempre; baja la calidad respecto del original; no cambia la entrega tras el pago; enciéndelo solo si el dueño lo pide), driveClipSeconds? (15 a 60, default 45: segundos del recorte para los videos demasiado largos), httpActionOptional? (solo con HTTP_ACTION, false por defecto: true = la acción es un EXTRA; si falla, tarda más de 8 s o no hay acción, el cliente recibe igual el mensaje de entrega sin los PÁRRAFOS que usan {api.…} y el dueño un aviso; pon ese extra en un párrafo aparte, separado por una línea en blanco), followupMessages: [{message, mediaUrl?}] (mensajes POST-VENTA que se envían inmediatamente tras entregar: agradecimiento, bonus, instrucciones extra), ${EMAIL_DELIVERY_FIELDS}, storeInviteEnabled?, storeInviteText?}; benefits/faqs/objections completos son CLAVE para que el agente venda bien.`;
    default:
      return `Rubro OTRO/general. ${COMMON_FIELDS} productType puede ser 'DIGITAL' o 'PHYSICAL'; si es físico agrega physicalDelivery; si es digital, digitalDelivery = {instructions* (mensaje de entrega con el link), followupMessages, ${EMAIL_DELIVERY_FIELDS}, storeInviteEnabled?, storeInviteText?}.`;
  }
}

// ---------------------------------------------------------------------------
// data del modelo (simple/parcial) → ProductPayload de products.service
// ---------------------------------------------------------------------------
type LooseData = Record<string, unknown>;

function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "producto";
}

// Acepta números (el modelo manda price: 18 en vez de "18").
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined);
const asStrList = (v: unknown): string[] | undefined =>
  Array.isArray(v) ? v.map((x) => String(x)).filter((s) => s.trim()) : undefined;
const asOrdered = (v: unknown): Array<{ value: string; sortOrder: number }> | undefined =>
  Array.isArray(v)
    ? v.map((x, i) => ({ value: String((x as { value?: unknown })?.value ?? x), sortOrder: i })).filter((x) => x.value.trim())
    : undefined;
const asQa = (v: unknown): Array<{ question: string; answer: string; sortOrder: number }> | undefined =>
  Array.isArray(v)
    ? v
        .map((x, i) => ({
          question: String((x as { question?: unknown })?.question ?? "").trim(),
          answer: String((x as { answer?: unknown })?.answer ?? "").trim(),
          sortOrder: i,
        }))
        .filter((x) => x.question && x.answer)
    : undefined;

type AdminProduct = Awaited<ReturnType<typeof getProduct>>;

// --- Merge ADITIVO (default de actualizar_producto): agregar sin borrar ------
const norm = (s: string) => s.trim().toLowerCase();

/** Unión de listas de strings sin duplicados (case-insensitive), conservando el orden existente. */
/**
 * crmTool por NOMBRES (copiloto/MCP) → crmToolConfig por ids, validado con el
 * mismo zod del panel (cada columna/etiqueta permitida exige su regla "cuando").
 */
async function resolveCrmToolConfig(companyId: string, raw: unknown): Promise<Record<string, unknown> | null> {
  if (raw === null || raw === false) return null;
  const r = (raw && typeof raw === "object" ? raw : {}) as LooseData;
  const { boards, tags } = await listCrmStructure(companyId);
  const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();
  const boardRef = asStr(r.tablero) ?? asStr(r.crmId);
  const board = boardRef ? boards.find((b) => b.id === boardRef || norm(b.name) === norm(boardRef)) : boards.length === 1 ? boards[0] : undefined;
  if (r.enabled !== false && !board) throw new AppError(`Indica el tablero (ver_crm lista: ${boards.map((b) => `«${b.name}»`).join(", ") || "ninguno"})`, 400);
  const columns = (Array.isArray(r.columnas) ? r.columnas : []).map((c) => {
    const o = (c && typeof c === "object" ? c : { columna: c }) as LooseData;
    const ref = asStr(o.columna) ?? asStr(o.columnId) ?? "";
    const col = board?.columns.find((x) => x.id === ref || norm(x.name) === norm(ref));
    if (!col) throw new AppError(`La columna «${ref}» no existe en el tablero «${board?.name ?? "?"}» (ver_crm)`, 400);
    return { columnId: col.id, when: String(o.cuando ?? o.when ?? "").trim() };
  });
  const addTags = (Array.isArray(r.etiquetas) ? r.etiquetas : []).map((t) => {
    const o = (t && typeof t === "object" ? t : { etiqueta: t }) as LooseData;
    const ref = asStr(o.etiqueta) ?? asStr(o.tagId) ?? "";
    const tag = tags.find((x) => x.id === ref || norm(x.name) === norm(ref));
    if (!tag) throw new AppError(`La etiqueta «${ref}» no existe (créala con crear_etiqueta)`, 400);
    return { tagId: tag.id, when: String(o.cuando ?? o.when ?? "").trim() };
  });
  const removeTagIds = (asStrList(r.quitarEtiquetas) ?? []).map((ref) => {
    const tag = tags.find((x) => x.id === ref || norm(x.name) === norm(ref));
    if (!tag) throw new AppError(`La etiqueta «${ref}» no existe (créala con crear_etiqueta)`, 400);
    return tag.id;
  });
  const candidate = {
    enabled: r.enabled !== false,
    crmId: board?.id ?? null,
    columns,
    addTags,
    removeTagIds,
    onlyForward: typeof r.soloAvanzar === "boolean" ? r.soloAvanzar : true,
    maxPerTurn: Number(r.maxPorTurno) || 1,
    notifyOwner: typeof r.avisarDueno === "boolean" ? r.avisarDueno : true,
  };
  const parsed = crmToolConfigSchema.safeParse(candidate);
  if (!parsed.success) {
    const msgs = parsed.error.issues.map((i) => {
      const path = i.path.join(".");
      const idx = typeof i.path[1] === "number" ? i.path[1] : -1;
      const who = i.path[0] === "columns" && idx >= 0 ? `columna «${board?.columns.find((c) => c.id === columns[idx]?.columnId)?.name ?? "?"}»` : i.path[0] === "addTags" && idx >= 0 ? `etiqueta «${tags.find((t) => t.id === addTags[idx]?.tagId)?.name ?? "?"}»` : path;
      return `${who}: ${i.message}`;
    });
    throw new AppError(`Configuración de la herramienta de CRM inválida — ${msgs.join("; ")}. Cada columna/etiqueta permitida necesita su regla "cuando".`, 400);
  }
  return parsed.data as unknown as Record<string, unknown>;
}

/** crmToolConfig (ids) → vista con nombres para ver_configuracion. */
async function describeCrmToolConfig(companyId: string, raw: unknown) {
  const cfg = raw && typeof raw === "object" ? (raw as LooseData) : null;
  if (!cfg) return { activa: false, nota: "Apagada: el agente no mueve ni etiqueta en el CRM por su cuenta (configurar_agente crmTool)." };
  const { boards, tags } = await listCrmStructure(companyId);
  const board = boards.find((b) => b.id === cfg.crmId);
  const colName = (id: unknown) => board?.columns.find((c) => c.id === id)?.name ?? "(eliminada)";
  const tagName = (id: unknown) => tags.find((t) => t.id === id)?.name ?? "(eliminada)";
  return {
    activa: cfg.enabled === true,
    tablero: board?.name ?? "(eliminado)",
    columnas: (Array.isArray(cfg.columns) ? cfg.columns : []).map((c) => ({ columna: colName((c as LooseData).columnId), cuando: (c as LooseData).when })),
    etiquetas: (Array.isArray(cfg.addTags) ? cfg.addTags : []).map((t) => ({ etiqueta: tagName((t as LooseData).tagId), cuando: (t as LooseData).when })),
    quitarEtiquetas: (Array.isArray(cfg.removeTagIds) ? cfg.removeTagIds : []).map(tagName),
    soloAvanzar: cfg.onlyForward !== false,
    maxPorTurno: Number(cfg.maxPerTurn) || 1,
    avisarDueno: cfg.notifyOwner !== false,
  };
}

// ---------------------------------------------------------------------------
// Grupos de WhatsApp (copiloto/MCP): todo por NOMBRE del grupo guardado.
// ---------------------------------------------------------------------------
type SavedGroupRef = { id: string; gid: string; name: string };

/** Grupos guardados. Con `lane` (null = principal, id = línea adicional), solo los de esa línea. */
async function savedGroupRefs(companyId: string, lane?: string | null): Promise<SavedGroupRef[]> {
  return prisma.whatsappGroup.findMany({
    where: { companyId, ...(lane !== undefined ? { lineId: lane } : {}) },
    select: { id: true, gid: true, name: true },
    orderBy: { name: "asc" },
  });
}

/**
 * Línea del argumento `linea` en las tools de grupos: undefined = sin preferencia,
 * null = principal, id = línea adicional. En un negocio sin líneas adicionales se ignora.
 */
async function groupLaneOfArg(companyId: string, linea: unknown): Promise<string | null | undefined> {
  const channel = await channelOfLineArg(companyId, linea);
  return channel === null ? undefined : lineIdOfChannel(channel);
}

function matchGroupRef(groups: SavedGroupRef[], ref: unknown): SavedGroupRef {
  const raw = String(ref ?? "").trim();
  const n = raw.toLowerCase();
  const g = raw ? groups.find((x) => x.id === raw || x.gid === raw || x.name.trim().toLowerCase() === n) : undefined;
  if (!g) {
    throw new AppError(
      `El grupo «${raw}» no está guardado (guardados: ${groups.map((x) => `«${x.name}»`).join(", ") || "ninguno"}; guárdalo con guardar_grupo_whatsapp)`,
      400,
    );
  }
  return g;
}

/** grupoTool por NOMBRES → groupToolConfig por ids, validado con el zod del panel. */
async function resolveGroupToolConfig(companyId: string, raw: unknown): Promise<Record<string, unknown> | null> {
  if (raw === null || raw === false) return null;
  const r = (raw && typeof raw === "object" ? raw : {}) as LooseData;
  const saved = await savedGroupRefs(companyId);
  const groups = (Array.isArray(r.grupos) ? r.grupos : []).map((g) => {
    const o = (g && typeof g === "object" ? g : { grupo: g }) as LooseData;
    return { groupId: matchGroupRef(saved, o.grupo ?? o.groupId).id, when: String(o.cuando ?? o.when ?? "").trim() };
  });
  const parsed = groupToolConfigSchema.safeParse({
    enabled: r.enabled !== false,
    groups,
    notifyOwner: typeof r.avisarDueno === "boolean" ? r.avisarDueno : true,
  });
  if (!parsed.success) {
    throw new AppError(
      `Configuración de la herramienta de grupos inválida — ${parsed.error.issues.map((i) => i.message).join("; ")}. Cada grupo permitido necesita su regla "cuando" (máximo 5 grupos).`,
      400,
    );
  }
  return parsed.data as unknown as Record<string, unknown>;
}

/** stickerTool por URL (o id) → stickerToolConfig por ids, validado con el zod del panel. */
async function resolveStickerToolConfig(companyId: string, raw: unknown): Promise<Record<string, unknown> | null> {
  if (raw === null || raw === false) return null;
  const r = (raw && typeof raw === "object" ? raw : {}) as LooseData;
  const gallery = await listStickers(companyId);
  const stickers = (Array.isArray(r.stickers) ? r.stickers : []).map((x) => {
    const o = (x && typeof x === "object" ? x : { sticker: x }) as LooseData;
    const ref = String(o.sticker ?? o.url ?? o.stickerId ?? "").trim();
    const row = gallery.find((g) => g.id === ref || g.url === ref || g.url.split("?")[0] === ref.split("?")[0]);
    if (!row) throw new AppError(`El sticker «${ref}» no está en la galería del negocio (listar_recursos con tipo STICKER da las URLs)`, 400);
    return { stickerId: row.id, when: String(o.cuando ?? o.when ?? "").trim() };
  });
  const parsed = stickerToolConfigSchema.safeParse({ enabled: r.enabled !== false, stickers });
  if (!parsed.success) {
    throw new AppError(
      `Configuración de la herramienta de stickers inválida — ${parsed.error.issues.map((i) => i.message).join("; ")}. Cada sticker permitido necesita su regla "cuando" (máximo 12 stickers).`,
      400,
    );
  }
  return parsed.data as unknown as Record<string, unknown>;
}

/**
 * voiceTool (parcial, en español) → voiceToolConfig validado. Se aplica sobre lo ya
 * guardado. La voz se elige por nombre o id entre las de la cuenta de ElevenLabs del
 * negocio. La clave NUNCA pasa por aquí: se escribe solo en el panel.
 */
async function resolveVoiceToolConfig(companyId: string, raw: unknown, currentRaw: unknown): Promise<Record<string, unknown> | null> {
  if (raw === null || raw === false) return null;
  const r = (raw && typeof raw === "object" ? raw : {}) as LooseData;
  const current = (currentRaw && typeof currentRaw === "object" ? currentRaw : {}) as LooseData;
  const next: LooseData = { ...current };
  const key = await loadVoiceApiKey(companyId);
  const voiceRef = String(r.voz ?? r.voice ?? r.voiceId ?? "").trim();
  if (voiceRef) {
    if (!key) throw new AppError("Falta la clave de ElevenLabs: el dueño la escribe en el panel, Agente IA → Voz (nunca por chat).", 400);
    let voices;
    try {
      voices = await listVoices(key);
    } catch (err) {
      throw new AppError(err instanceof VoiceError ? err.message : "No se pudieron leer las voces de ElevenLabs.", 400);
    }
    const low = voiceRef.toLowerCase();
    const hit = voices.find((v) => v.id === voiceRef) ?? voices.find((v) => v.name.toLowerCase() === low) ?? voices.find((v) => v.name.toLowerCase().includes(low));
    if (!hit) throw new AppError(`No hay una voz «${voiceRef}» en la cuenta de ElevenLabs. Disponibles: ${voices.slice(0, 20).map((v) => v.name).join(", ") || "ninguna"}.`, 400);
    next.voiceId = hit.id;
    next.voiceName = hit.name;
  }
  const pick = (target: string, ...names: string[]) => {
    for (const n of names) if (r[n] !== undefined && r[n] !== null) next[target] = r[n];
  };
  pick("when", "cuando", "when");
  pick("speed", "velocidad", "speed");
  pick("stability", "estabilidad", "stability");
  pick("similarity", "similitud", "similarity");
  pick("style", "expresividad", "style");
  pick("speechStyle", "comoHabla", "speechStyle");
  pick("pronunciations", "pronunciacion", "pronunciations");
  pick("maxChars", "maxCaracteres", "maxChars");
  pick("perDay", "porDia", "perDay");
  pick("model", "modelo", "model");
  next.enabled = r.enabled !== undefined ? r.enabled === true : r.activa !== undefined ? r.activa === true : current.enabled === true;
  if (next.enabled && !key) throw new AppError("Para activar las notas de voz falta la clave de ElevenLabs: el dueño la escribe en el panel, Agente IA → Voz (nunca por chat).", 400);
  const parsed = voiceToolConfigSchema.safeParse(next);
  if (!parsed.success) {
    throw new AppError(
      `Configuración de notas de voz inválida — ${parsed.error.issues.map((i) => i.message).join("; ")}. Para activarlas hacen falta una voz y la regla "cuando".`,
      400,
    );
  }
  return parsed.data as unknown as Record<string, unknown>;
}

/** voiceToolConfig → vista para ver_configuracion (sin la clave: solo si existe). */
function describeVoiceToolConfig(raw: unknown, hasKey: boolean) {
  const cfg = raw && typeof raw === "object" ? (raw as LooseData) : null;
  if (!cfg) {
    return { activa: false, claveConfigurada: hasKey, nota: "Apagada: el agente no envía notas de voz (configurar_agente voiceTool; la clave de ElevenLabs va en el panel, Agente IA → Voz)." };
  }
  return {
    activa: cfg.enabled === true && hasKey,
    claveConfigurada: hasKey,
    voz: cfg.voiceName || cfg.voiceId || null,
    cuando: cfg.when ?? "",
    velocidad: cfg.speed,
    estabilidad: cfg.stability,
    similitud: cfg.similarity,
    expresividad: cfg.style ?? 0,
    comoHabla: cfg.speechStyle ?? "",
    pronunciacion: cfg.pronunciations ?? "",
    maxCaracteres: cfg.maxChars,
    porDia: cfg.perDay,
    modelo: cfg.model,
  };
}

/** rebajas (copiloto/MCP) → priceDealConfig, validado con el zod del panel. null = apagadas. */
function resolvePriceDealConfig(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === false) return null;
  const r = (raw && typeof raw === "object" ? raw : {}) as LooseData;
  const parsed = priceDealConfigSchema.safeParse({
    enabled: r.enabled !== false,
    ...(r.rebajaMaximaPct !== undefined || r.maxDiscountPct !== undefined ? { maxDiscountPct: r.rebajaMaximaPct ?? r.maxDiscountPct } : {}),
  });
  if (!parsed.success) throw new AppError("Rebajas en el chat: rebajaMaximaPct debe ser un número entre 1 y 90.", 400);
  return parsed.data.enabled ? parsed.data : null;
}

/** priceDealConfig → vista para ver_configuracion. */
function describePriceDeal(raw: unknown) {
  const deal = resolvePriceDeal(raw);
  if (!deal) return { activas: false, nota: "Apagadas: el agente no guarda precios rebajados por su cuenta (configurar_agente rebajas). Si rebaja en el chat, el pago del monto rebajado no valida solo." };
  return {
    activas: true,
    rebajaMaximaPct: deal.maxDiscountPct,
    nota: "El agente guarda el precio que acuerda (fijar_precio_acordado). Piso: la oferta más baja de los recordatorios del producto; sin ofertas, rebajaMaximaPct del precio vigente.",
  };
}

/** stickerToolConfig (ids) → vista con URLs para ver_configuracion. */
async function describeStickerToolConfig(companyId: string, raw: unknown) {
  const cfg = raw && typeof raw === "object" ? (raw as LooseData) : null;
  if (!cfg) return { activa: false, nota: "Apagada: el agente no envía stickers por su cuenta (configurar_agente stickerTool)." };
  const gallery = await listStickers(companyId);
  return {
    activa: cfg.enabled === true,
    stickers: (Array.isArray(cfg.stickers) ? cfg.stickers : []).map((x, i) => ({
      numero: i + 1,
      sticker: gallery.find((g) => g.id === (x as LooseData).stickerId)?.url ?? "(eliminado de la galería)",
      cuando: (x as LooseData).when,
    })),
  };
}

/** groupToolConfig (ids) → vista con nombres para ver_configuracion. */
async function describeGroupToolConfig(companyId: string, raw: unknown) {
  const cfg = raw && typeof raw === "object" ? (raw as LooseData) : null;
  if (!cfg) return { activa: false, nota: "Apagada: el agente no agrega clientes a grupos por su cuenta (configurar_agente grupoTool)." };
  const saved = await savedGroupRefs(companyId);
  return {
    activa: cfg.enabled === true,
    grupos: (Array.isArray(cfg.groups) ? cfg.groups : []).map((g) => ({
      grupo: saved.find((x) => x.id === (g as LooseData).groupId)?.name ?? "(eliminado)",
      cuando: (g as LooseData).when,
    })),
    avisarDueno: cfg.notifyOwner !== false,
  };
}

const PRODUCT_GROUP_KEYS = [
  ["alComprar", "onSale"],
  ["alPresentar", "onPresentation"],
  ["alCobrar", "onPayment"],
] as const;

/**
 * grupoWhatsapp del producto por NOMBRES ({alComprar?, alPresentar?, alCobrar?}) →
 * whatsappGroupConfig por ids. Parcial: lo no enviado se conserva; null en un
 * momento lo quita; null entero limpia todo.
 */
async function resolveProductGroups(companyId: string, raw: unknown, current: unknown): Promise<Record<string, string> | null> {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object") throw new AppError("grupoWhatsapp debe ser {alComprar?, alPresentar?, alCobrar?} o null", 400);
  const r = raw as LooseData;
  const out: Record<string, string> = { ...((current && typeof current === "object" ? current : {}) as Record<string, string>) };
  const saved = await savedGroupRefs(companyId);
  for (const [es, key] of PRODUCT_GROUP_KEYS) {
    if (r[es] === undefined) continue;
    if (r[es] === null || r[es] === "") delete out[key];
    else out[key] = matchGroupRef(saved, r[es]).id;
  }
  return Object.keys(out).length ? out : null;
}

async function describeProductGroups(companyId: string, raw: unknown) {
  const cfg = raw && typeof raw === "object" ? (raw as Record<string, string>) : null;
  if (!cfg) return null;
  const saved = await savedGroupRefs(companyId);
  const out: Record<string, string> = {};
  for (const [es, key] of PRODUCT_GROUP_KEYS) {
    if (cfg[key]) out[es] = saved.find((g) => g.id === cfg[key])?.name ?? "(eliminado)";
  }
  return Object.keys(out).length ? out : null;
}

function mergeStrList(existing: string[], incoming: string[]): string[] {
  const seen = new Set(existing.map(norm));
  return [...existing, ...incoming.filter((v) => v.trim() && !seen.has(norm(v)))];
}

/** Merge de arrays de objetos por clave (name/label): mismo nombre reemplaza, el resto se conserva, nuevos al final. */
function mergeNamed(cur: unknown, inc: unknown, key: string): Record<string, unknown>[] {
  const curArr = Array.isArray(cur) ? (cur as Record<string, unknown>[]) : [];
  const incArr = Array.isArray(inc) ? (inc as Record<string, unknown>[]) : [];
  const nameOf = (x: Record<string, unknown>) => norm(String(x?.[key] ?? ""));
  const byName = new Map(incArr.map((x) => [nameOf(x), x]));
  const merged = curArr.map((x) => byName.get(nameOf(x)) ?? x);
  const curNames = new Set(curArr.map(nameOf));
  merged.push(...incArr.filter((x) => !curNames.has(nameOf(x))));
  return merged;
}

/**
 * Construye el ProductPayload COMPLETO fusionando la data parcial del modelo
 * sobre el producto existente (o defaults si es creación). Solo se reemplazan
 * las claves presentes en `data` — updateProduct reescribe relaciones, así que
 * el merge server-side evita que el modelo borre FAQs/variants por accidente.
 *
 * Con `replace=false` (default de actualizar_producto) las LISTAS y OBJETOS
 * enviados se FUSIONAN con lo existente (el modelo suele mandar solo lo nuevo
 * cuando el usuario pide "agrégale X") y `null` se ignora. Con `replace=true`
 * lo enviado es la versión FINAL (así se quitan elementos) y `null` limpia.
 */
/**
 * PLANES con precio (cualquier rubro): `planes:[{nombre, precio}]` (alias `plans`, o
 * verticalData.plans) -> grupo "Plan" en verticalData.modifierGroups + price = el más
 * barato. [] quita los planes. También rechaza variantes con opciones-objeto (antes se
 * guardaban como "[object Object]"). Devuelve un mensaje de error o null.
 */
function applyPlansToPayload(data: LooseData, payload: ReturnType<typeof buildPayload>): string | null {
  const variants = (data as { variants?: unknown }).variants;
  if (Array.isArray(variants)) {
    for (const v of variants as Array<{ name?: unknown; options?: unknown }>) {
      if (Array.isArray(v?.options) && (v.options as unknown[]).some((o) => o !== null && typeof o === "object")) {
        return `Las opciones de la variante «${String(v?.name ?? "")}» deben ser texto (ej. ["S","M","L"]). Si cada opción tiene su PRECIO (planes: Mensual, 1 año…), usa planes:[{nombre, precio}] en vez de variants.`;
      }
    }
  }
  const vdIn = (data as { verticalData?: Record<string, unknown> }).verticalData;
  const raw = (data as { planes?: unknown }).planes ?? (data as { plans?: unknown }).plans ?? (vdIn && typeof vdIn === "object" ? vdIn.plans : undefined);
  const vd = { ...((payload.verticalData ?? {}) as Record<string, unknown>) };
  const hadPlansKey = "plans" in vd;
  delete vd.plans;
  if (raw === undefined) {
    if (hadPlansKey) payload.verticalData = vd;
    return null;
  }
  const others = (Array.isArray(vd.modifierGroups) ? (vd.modifierGroups as Array<{ name?: string }>) : []).filter((g) => !/^plan(es)?$/i.test(String(g?.name ?? "").trim()));
  const plans = parsePlanInput(raw);
  if (!plans) return "planes debe ser una lista [{nombre, precio}]";
  if (!plans.length) {
    vd.modifierGroups = others;
    payload.verticalData = vd;
    return null;
  }
  try {
    const built = buildPlanGroup(plans);
    vd.modifierGroups = [...others, built.group];
    payload.verticalData = vd;
    payload.price = built.price;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "planes inválidos";
  }
}

export function buildPayload(data: LooseData, existing: AdminProduct | null, replace = false) {
  const e = existing;
  const additive = !replace && !!e;
  const name = asStr(data.name) ?? e?.name ?? "";

  const objField = <T extends Record<string, unknown>>(incoming: unknown, cur: T | null): T | null => {
    if (incoming === undefined) return cur;
    if (incoming === null) return additive ? cur : null;
    return additive && cur ? ({ ...cur, ...(incoming as T) } as T) : (incoming as T);
  };
  const orderedField = (incoming: ReturnType<typeof asOrdered>, cur: string[]) => {
    const curOrdered = cur.map((v, i) => ({ value: v, sortOrder: i }));
    if (incoming === undefined) return curOrdered;
    if (!additive) return incoming;
    const seen = new Set(cur.map(norm));
    return [...curOrdered, ...incoming.filter((x) => !seen.has(norm(x.value)))].map((x, i) => ({
      value: x.value,
      sortOrder: i,
    }));
  };
  const qaField = (
    incoming: ReturnType<typeof asQa>,
    cur: Array<{ question: string; answer: string; sortOrder: number }>,
  ) => {
    if (incoming === undefined) return cur;
    if (!additive) return incoming;
    const merged = cur.map((x) => incoming.find((n) => norm(n.question) === norm(x.question)) ?? x);
    const curQ = new Set(cur.map((x) => norm(x.question)));
    merged.push(...incoming.filter((n) => !curQ.has(norm(n.question))));
    return merged.map((x, i) => ({ question: x.question, answer: x.answer, sortOrder: i }));
  };

  return {
    slug: e?.slug ?? slugify(name),
    active: typeof data.active === "boolean" ? data.active : (e?.active ?? true),
    showInCatalog: typeof data.showInCatalog === "boolean" ? data.showInCatalog : (e?.showInCatalog ?? true),
    // Modo humano del producto: al venderlo, el chat pasa a una persona. Sin el campo se conserva.
    pauseHumanAfterSale: typeof data.pauseHumanAfterSale === "boolean" ? data.pauseHumanAfterSale : (e?.pauseHumanAfterSale ?? false),
    productType: (asStr(data.productType) as "DIGITAL" | "PHYSICAL" | undefined) ?? e?.productType,
    name,
    price: asStr(data.price) ?? e?.price ?? "",
    regularPrice: data.regularPrice !== undefined ? asStr(data.regularPrice) ?? null : (e?.regularPrice ?? null),
    // Oferta con vigencia (escalares: null limpia la oferta).
    offerPrice: data.offerPrice !== undefined ? asStr(data.offerPrice) ?? null : (e?.offerPrice ?? null),
    offerStartsAt:
      data.offerStartsAt !== undefined
        ? data.offerStartsAt
          ? new Date(String(data.offerStartsAt))
          : null
        : (e?.offerStartsAt ?? null),
    offerEndsAt:
      data.offerEndsAt !== undefined
        ? data.offerEndsAt
          ? new Date(String(data.offerEndsAt))
          : null
        : (e?.offerEndsAt ?? null),
    stock: data.stock !== undefined ? (Number.isFinite(Number(data.stock)) ? Number(data.stock) : null) : (e?.stock ?? null),
    durationMin: data.durationMin !== undefined ? Number(data.durationMin) || null : (e?.durationMin ?? null),
    slotCapacity: data.slotCapacity !== undefined ? Number(data.slotCapacity) || null : (e?.slotCapacity ?? null),
    bookingLeadMinutes:
      data.bookingLeadMinutes !== undefined ? Number(data.bookingLeadMinutes) || null : (e?.bookingLeadMinutes ?? null),
    bookingHorizonDays:
      data.bookingHorizonDays !== undefined ? Number(data.bookingHorizonDays) || null : (e?.bookingHorizonDays ?? null),
    // Sin descripción corta → el nombre (zod la exige; el modelo suele omitirla).
    shortDescription: asStr(data.shortDescription)?.trim() || e?.shortDescription || (asStr(data.name) ?? e?.name ?? "").trim().slice(0, 120),
    fullDescription: asStr(data.fullDescription) ?? e?.fullDescription ?? "",
    presentationMessage:
      data.presentationMessage !== undefined ? asStr(data.presentationMessage) ?? null : (e?.presentationMessage ?? null),
    // Banner del mensaje de presentación (la ficha viaja como media+caption). "" limpia.
    presentationMessageMediaUrl:
      data.presentationMessageMediaUrl !== undefined
        ? asStr(data.presentationMessageMediaUrl) ?? ""
        : (e?.presentationMessageMediaUrl ?? ""),
    presentationMessageMediaType:
      data.presentationMessageMediaType !== undefined
        ? asStr(data.presentationMessageMediaType) ?? ""
        : (e?.presentationMessageMediaType ?? ""),
    // Seguimientos de presentación (secuencia post-ficha): al venir REEMPLAZA la
    // lista completa (el modelo envía la versión final); null/[] la limpia.
    presentationFollowups: (() => {
      if (data.presentationFollowups === undefined) {
        return (e?.presentationFollowups ?? []) as { message?: string; mediaUrl?: string; mediaType?: string }[];
      }
      const inc = Array.isArray(data.presentationFollowups) ? data.presentationFollowups : [];
      return inc
        .map((m) => {
          const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
          return {
            message: asStr(o.message) ?? "",
            mediaUrl: asStr(o.mediaUrl) ?? "",
            mediaType: asStr(o.mediaType) ?? "",
          };
        })
        .filter((m) => m.message || m.mediaUrl);
    })(),
    // Ficha con cierre propio: sin el campo se conserva lo guardado (false al crear).
    presentationClosesTurn:
      typeof data.presentationClosesTurn === "boolean"
        ? data.presentationClosesTurn
        : ((e as { presentationClosesTurn?: boolean } | null)?.presentationClosesTurn ?? false),
    deliveryMethod: data.deliveryMethod !== undefined ? asStr(data.deliveryMethod) ?? null : (e?.deliveryMethod ?? null),
    support: data.support !== undefined ? asStr(data.support) ?? null : (e?.support ?? null),
    attributes: objField(data.attributes, (e?.attributes ?? null) as Record<string, string> | null),
    category: data.category !== undefined ? asStr(data.category) ?? null : (e?.category ?? null),
    verticalData: (() => {
      const cur = (e?.verticalData ?? null) as Record<string, unknown> | null;
      const merged = objField(data.verticalData, cur);
      // Dentro del verticalData, los arrays con identidad propia se fusionan por
      // nombre (modifierGroups del rubro restaurante, plans de streaming).
      if (additive && merged && cur && data.verticalData && typeof data.verticalData === "object") {
        const inc = data.verticalData as Record<string, unknown>;
        if (inc.modifierGroups !== undefined) merged.modifierGroups = mergeNamed(cur.modifierGroups, inc.modifierGroups, "name");
        if (inc.plans !== undefined) merged.plans = mergeNamed(cur.plans, inc.plans, "label");
      }
      return merged;
    })(),
    reminderConfig: objField(data.reminderConfig, (e?.reminderConfig ?? null) as Record<string, unknown> | null),
    sortOrder: e?.sortOrder,
    aliases: (() => {
      const inc = asStrList(data.aliases);
      const cur = e?.aliases ?? [];
      if (inc === undefined) return cur;
      return additive ? mergeStrList(cur, inc) : inc;
    })(),
    benefits: orderedField(asOrdered(data.benefits), e?.benefits ?? []),
    includes: orderedField(asOrdered(data.includes), e?.includes ?? []),
    bonuses: orderedField(asOrdered(data.bonuses), e?.bonuses ?? []),
    faqs: qaField(asQa(data.faqs), e?.faqs ?? []),
    objections: qaField(asQa(data.objections), e?.objections ?? []),
    files: (e?.files ?? []) as never[],
    digitalDelivery: objField(
      data.digitalDelivery,
      (e?.digitalDelivery ?? null) as Record<string, unknown> | null,
    ) as never,
    physicalDelivery: objField(
      data.physicalDelivery,
      (e?.physicalDelivery ?? null) as Record<string, unknown> | null,
    ) as never,
    variants: (() => {
      const curV = (e?.variants ?? []).map((v: { name: string; options: string[]; sortOrder: number }) => ({
        name: v.name,
        options: v.options,
        sortOrder: v.sortOrder,
      }));
      if (!Array.isArray(data.variants)) return curV;
      const incV = (data.variants as Array<{ name?: unknown; options?: unknown }>)
        .map((v, i) => ({ name: String(v?.name ?? "").trim(), options: asStrList(v?.options) ?? [], sortOrder: i }))
        .filter((v) => v.name);
      if (!additive) return incV;
      const merged = curV.map((cv) => {
        const nv = incV.find((x) => norm(x.name) === norm(cv.name));
        return nv ? { ...cv, options: mergeStrList(cv.options, nv.options) } : cv;
      });
      const curNames = new Set(curV.map((v) => norm(v.name)));
      merged.push(...incV.filter((nv) => !curNames.has(norm(nv.name))));
      return merged.map((v, i) => ({ ...v, sortOrder: i }));
    })(),
  };
}

/**
 * Link de Mercado Pago en el chat de WhatsApp, interpretado para el dueño:
 * APAGADO | SIEMPRE | A_PEDIDO + una frase con lo que hace el agente.
 */
function describeMpChatMode(
  payment: { mpEnabled: boolean; mpAccessToken: string | null; mpChatEnabled: boolean; mpChatMode: string; methods?: unknown[] } | null,
): { modo: "APAGADO" | "SIEMPRE" | "A_PEDIDO"; queHace: string } {
  if (!payment || !payment.mpChatEnabled) {
    return { modo: "APAGADO", queHace: "El agente no envía el link de Mercado Pago por WhatsApp: cobra solo con los métodos manuales." };
  }
  const sinConexion = !payment.mpAccessToken || !payment.mpEnabled ? " OJO: Mercado Pago no está conectado o activo, así que hoy no sale ningún link." : "";
  if (payment.mpChatMode === "ON_REQUEST") {
    const sinManuales = payment.methods && !payment.methods.length ? " Como no hay métodos manuales, el link va siempre en el cobro." : "";
    return {
      modo: "A_PEDIDO",
      queHace:
        "El mensaje de cobro lleva solo los métodos manuales; el agente envía el link en un mensaje aparte cuando el cliente pide otro medio (otro banco, tarjeta). CUÁNDO ofrecerlo se escribe en el prompt del agente. Si el cliente vuelve a pedirlo, el agente genera uno nuevo con el monto vigente. El pago por link se aprueba y entrega solo. En el bloque «Validar pago» de los flujos el link no se envía." +
        sinManuales +
        sinConexion,
    };
  }
  return {
    modo: "SIEMPRE",
    queHace:
      "El link de pago viaja dentro del mensaje de cobro, junto a los métodos manuales; si el cliente vuelve a pedirlo, el agente genera uno nuevo con el monto vigente. El pago por link se aprueba y entrega solo." +
      sinConexion,
  };
}

/** Mensaje aparte del link de Mercado Pago y vigencia del link del chat, interpretados para el dueño. */
function describeMpLinkOptions(payment: { mpChatLinkMessage: string | null; mpChatLinkExpiryDays: number | null } | null) {
  const custom = payment?.mpChatLinkMessage?.trim() || null;
  const days = payment?.mpChatLinkExpiryDays ?? null;
  return {
    mensajeLink: {
      personalizado: Boolean(custom),
      texto: custom ?? DEFAULT_MP_LINK_MESSAGE,
      variables:
        "{monto} = monto del cobro · {link} = el link (si falta, va al final) · {vence} = fecha de vencimiento (si el link no vence, la línea que lo usa se omite) · variantes {a|b}",
    },
    vencimientoLink: days ? `${days} ${days === 1 ? "día" : "días"}` : "no vence",
  };
}

/** Mensaje de cobro (Pagos → Mensaje de cobro): texto propio o el de fábrica, para total y adelanto. */
function describeChargeMessages(payment: { chargeMessage: string | null; advanceChargeMessage: string | null } | null) {
  const total = payment?.chargeMessage?.trim() || null;
  const advance = payment?.advanceChargeMessage?.trim() || null;
  return {
    cobroTotal: { personalizado: Boolean(total), texto: total ?? DEFAULT_CHARGE_MESSAGE },
    cobroAdelanto: { personalizado: Boolean(advance), texto: advance ?? DEFAULT_ADVANCE_CHARGE_MESSAGE },
    variables:
      "{nombre} = nombre del cliente · {monto} = lo que paga ahora · {total} = total de la compra o del pedido · {saldo} = lo que queda después (solo adelanto) · {metodos} = medios de pago con número y titular · {pedido} = código del pedido (solo sale si el texto lo usa) · variantes {a|b}",
    nota: "Se cambian con configurar_pagos {mensajeCobro, mensajeCobroAdelanto}; null vuelve al de fábrica. Un texto propio debe llevar {monto} y {metodos}.",
  };
}

/** Validación de comprobantes: quién confirma los pagos y qué hace el agente. */
/** Modo ausente de los pagos, para ver_configuracion y modo_ausente_pagos. */
function describeAwayMode(payment: { awayMode?: boolean | null; awayMessage?: string | null; awayUntil?: Date | string | null } | null, enEspera?: number) {
  const active = awayModeActive(payment);
  const text = payment?.awayMessage?.trim() || null;
  return {
    activo: active,
    ...(payment?.awayMode && !active ? { nota: "Estaba encendido, pero ya pasó la hora de regreso: se considera apagado." } : {}),
    hasta: payment?.awayUntil ? new Date(payment.awayUntil).toISOString() : null,
    mensajeAlCliente: { personalizado: Boolean(text), texto: text ?? DEFAULT_AWAY_MESSAGE },
    ...(enEspera !== undefined ? { pagosEnEspera: enEspera } : {}),
    queHace: active
      ? "El agente NO valida pagos: registra cada pago «En revisión», envía el mensaje de ausencia y sigue atendiendo. Nada se entrega sin validar. Al entrar los avisos de ValidPay se aprueba y entrega solo a quien coincida."
      : "Apagado: los pagos se validan como siempre.",
    comoCambiar: "modo_ausente_pagos {activar, mensaje, hasta}",
  };
}

function describeUnvalidatedAlert(payment: { unvalidatedAlertMinutes?: number | null } | null) {
  return {
    minutos: payment?.unvalidatedAlertMinutes ?? 3,
    nota: "Minutos que un comprobante puede seguir sin validar antes de emitir el evento «comprobante.sin_validar» (una sola vez por comprobante). Solo actúa si hay un webhook saliente suscrito a ese evento. Se cambia con configurar_pagos {minutosAvisoSinValidar: 1 a 60}.",
  };
}

function describeReceiptReview(payment: { receiptReviewMode?: string | null; receiptReviewMessage?: string | null } | null) {
  const owner = payment?.receiptReviewMode === "OWNER";
  const text = payment?.receiptReviewMessage?.trim() || null;
  return {
    modo: owner ? "dueno" : "automatica",
    queHace: owner
      ? "El agente NO valida pagos ni pide el titular: cuando llega una captura o el cliente dice que pagó, le responde una vez, deja un comprobante «En revisión», pasa el chat al dueño y le avisa por WhatsApp. Al aprobar (Comprobantes, aprobar_comprobante, o Pedidos → Registrar pago / registrar_pago_pedido) el bot se reactiva solo."
      : "El agente valida solo (código del comprobante, nombre del titular o ValidPay) y entrega al aprobar.",
    respuestaAlCliente: { personalizado: Boolean(text), texto: text ?? DEFAULT_RECEIPT_REVIEW_MESSAGE },
    nota: "Se cambia con configurar_pagos {validacionComprobantes: 'automatica' | 'dueno', mensajePagoPorConfirmar (texto; admite {nombre} y variantes {a|b}; null = el de fábrica)}. La respuesta solo se usa en modo 'dueno'.",
  };
}

/** Campos de primer nivel que acepta configurar_tienda. */
const STORE_CONFIG_KEYS = ["enabled", "title", "tagline", "accentColor", "logoUrl", "whatsappNumber", "productIds", "manualPaymentsEnabled", "heroSlides", "carouselAutoplay", "carouselIntervalSec", "showOldPrice", "trustItems", "faqs", "footerTagline", "productOverrides", "emailReminders", "announcement", "volumePricing", "salesSettings", "physical"];
const SONG_SEARCH_KEYS = ["enabled", "title", "placeholder", "foundText", "notFoundText", "buttonLabel", "examples", "showFolder", "position", "excludeFolders"];

/**
 * Avisos de lo que se mandó en productOverrides y no quedó guardado: campos que no existen,
 * ajustes del buscador mal escritos y productos que la tienda no muestra. Puro.
 */
export function droppedOverrideFields(sent: unknown, parsed: unknown, saved: unknown): string[] {
  const out: string[] = [];
  const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const sentAll = obj(sent);
  if (!sentAll) return out;
  for (const [pid, raw] of Object.entries(sentAll)) {
    const ov = obj(raw);
    if (!ov) continue;
    const kept = obj(obj(parsed)?.[pid]) ?? {};
    const lost = Object.keys(ov).filter((k) => !(k in kept));
    if (lost.length) out.push(`Producto ${pid}: NO se guardó ${lost.join(", ")} (ese campo no existe en productOverrides).`);
    const ss = obj(ov.songSearch);
    if (ss) {
      const bad = Object.keys(ss).filter((k) => !SONG_SEARCH_KEYS.includes(k));
      if (bad.length) out.push(`Producto ${pid}: el buscador no tiene los campos ${bad.join(", ")}; se ignoraron. Válidos: ${SONG_SEARCH_KEYS.join(", ")}.`);
      const savedSs = obj(obj(obj(saved)?.[pid])?.songSearch);
      if (ss.enabled === true && savedSs?.enabled !== true) out.push(`Producto ${pid}: el buscador NO quedó encendido. Revisa que el id sea de un producto que la tienda muestra (ver_tienda → checklist.productosElegibles).`);
    }
  }
  return out;
}

/** Buscador de canciones de cada producto que lo tiene configurado, con el estado de su índice. */
async function storeSongSearchView(companyId: string, overrides: unknown, eligible: Array<{ id: string; name: string }>) {
  const all = (overrides && typeof overrides === "object" ? overrides : {}) as Record<string, { songSearch?: unknown } | null>;
  const rows = [];
  for (const [pid, ov] of Object.entries(all)) {
    if (!ov?.songSearch) continue;
    const indice = await songIndexOfProduct(companyId, pid).catch(() => null);
    rows.push({ productId: pid, producto: eligible.find((p) => p.id === pid)?.name ?? null, songSearch: ov.songSearch, indice });
  }
  return rows;
}

function zodErrorsText(err: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return err.issues.map((i) => `${i.path.map(String).join(".") || "raíz"}: ${i.message}`).join("; ");
}

// ---------------------------------------------------------------------------
// Ejecución de tools
// ---------------------------------------------------------------------------
/**
 * Resuelve una URL de NUESTROS uploads (ej. imagen creada con generar_imagen) a
 * un adjunto utilizable como foto de producto. Anti path-traversal: el path
 * resuelto debe quedar DENTRO del UPLOAD_DIR. Devuelve null si no es nuestra o
 * no existe en disco.
 */
async function resolveOwnUploadImage(url: string): Promise<CopilotAttachment | null> {
  const rel = storagePathFromUrl(url);
  if (!rel) return null;
  const resolved = await resolveOwnUpload(rel);
  if (!resolved) return null;
  const extension = resolved.extension || "png";
  const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);
  if (!IMAGE_EXTS.has(extension)) return null;
  return {
    url,
    storagePath: resolved.storagePath,
    originalName: resolved.fileName,
    extension,
    mimeType: extension === "jpg" ? "image/jpeg" : `image/${extension}`,
    size: resolved.size,
    type: "IMAGE",
  };
}

/** Duración humana a partir de segundos (para el resumen del plan de envío). */
function fmtDurHuman(sec: number): string {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest ? `${h} h ${rest} min` : `${h} h`;
}

/** ¿Algún mensaje de texto de la campaña usa spintax {a|b|c}? (variantes anti-ban) */
function campaignHasSpintax(actions: CampaignAction[]): boolean {
  const re = /\{[^{}]*\|[^{}]*\}/;
  return actions.some((a) => a.type === "send-message" && a.messages.some((m) => re.test(m.text ?? "")));
}

/** Resumen interpretado del plan de envío (mismo espíritu que el wizard del panel) + avisos anti-ban. */
function describeSendPlan(cfg: CampaignSendConfig, total: number, actions?: CampaignAction[]): string {
  const avgInterval = cfg.intervalMaxSec > cfg.intervalSec ? (cfg.intervalSec + cfg.intervalMaxSec) / 2 : cfg.intervalSec;
  const avgPause = cfg.pauseMaxSec > cfg.pauseSec ? (cfg.pauseSec + cfg.pauseMaxSec) / 2 : cfg.pauseSec;
  const durationFor = (count: number) => {
    if (count <= 1) return 0;
    const pauses = cfg.pauseEvery > 0 ? Math.floor((count - 1) / cfg.pauseEvery) : 0;
    return (count - 1 - pauses) * avgInterval + pauses * avgPause;
  };
  const parts: string[] = [];
  parts.push(
    cfg.intervalMaxSec > cfg.intervalSec
      ? `Cada contacto sale entre ${cfg.intervalSec} y ${cfg.intervalMaxSec} s después del anterior (aleatorio).`
      : `Cada contacto sale exactamente cada ${cfg.intervalSec} s${cfg.randomize ? " (±25% aleatorio)" : " ⚠️ tiempos exactos = patrón detectable; recomienda un rango"}.`,
  );
  if (cfg.pauseEvery > 0) {
    parts.push(
      cfg.pauseMaxSec > cfg.pauseSec
        ? `Cada ${cfg.pauseEvery} contactos hay una pausa de ${cfg.pauseSec}–${cfg.pauseMaxSec} s.`
        : `Cada ${cfg.pauseEvery} contactos hay una pausa de ${cfg.pauseSec} s.`,
    );
  }
  const day1 = cfg.dailyLimit > 0 ? Math.min(cfg.dailyLimit, total) : total;
  parts.push(`Hoy salen ${day1} contacto(s) en ~${fmtDurHuman(durationFor(day1))}.`);
  const rest = total - day1;
  if (rest > 0) {
    const days = Math.ceil(rest / (cfg.dailyLimit || rest));
    parts.push(
      cfg.sendFrom
        ? `Los ${rest} restantes continúan al día siguiente desde las ${cfg.sendFrom} (${days} día(s) más).`
        : `⚠️ Los ${rest} restantes continúan a la MEDIANOCHE (sin "enviar desde" el tope diario reanuda a las 00:00) — recomienda configurar sendFrom/sendUntil.`,
    );
  }
  if (cfg.sendFrom && cfg.sendUntil) parts.push(`Horario de envío: ${cfg.sendFrom}–${cfg.sendUntil}.`);
  if (!cfg.excludeMuted) parts.push("⚠️ excludeMuted apagado: también recibirán la campaña los contactos en atención humana.");
  if (avgInterval < 30) parts.push(`⚠️ Intervalo medio de ${Math.round(avgInterval)} s: muy rápido para un número normal (riesgo de bloqueo); recomienda 45–120 s.`);
  if (cfg.dailyLimit <= 0 && total > 60) parts.push("⚠️ Sin tope diario: saldrían todos el mismo día; en números nuevos recomienda 30–60/día.");
  if (actions && actions.some((a) => a.type === "send-message") && !campaignHasSpintax(actions)) {
    parts.push("⚠️ Ningún mensaje usa variantes {Hola|Buenas|Qué tal}: todos recibirán el MISMO texto (patrón de spam); recomienda ≥3 variantes en saludo, verbo y cierre.");
  }
  parts.push(`Si ${AUTO_PAUSE_AFTER_FAILURES} envíos seguidos fallan, la campaña se pausa sola y avisa al dueño.`);
  return parts.join(" ");
}

/** Motivo de espera/pausa de una campaña en palabras para el dueño. */
function describePauseReason(status: string, reason: string | null, nextSendAt: Date | null): string | null {
  const when = nextSendAt ? ` (próximo contacto: ${nextSendAt.toLocaleString("es-PE", { timeZone: "America/Lima" })})` : "";
  if (status === "PAUSED") {
    if (reason === "line-down") return "Pausada AUTOMÁTICAMENTE: los contactos que faltan salen por una línea de WhatsApp desconectada. Hay que reconectarla (WhatsApp → Líneas) y luego reanudar_campana; esos contactos siguen pendientes";
    return reason === "failures"
      ? `Pausada AUTOMÁTICAMENTE: ${AUTO_PAUSE_AFTER_FAILURES} envíos seguidos fallaron (revisar la conexión de WhatsApp antes de reanudar_campana)`
      : "Pausada manualmente (reanudar_campana para continuar)";
  }
  if (status !== "RUNNING") return null;
  switch (reason) {
    case "auto": return `Pausa automática entre lotes${when}`;
    case "daily-limit": return `Tope diario alcanzado${when}`;
    case "schedule": return `Fuera del horario de envío${when}`;
    case "hourly-cap": return `Esperando hueco: la línea llegó a su tope por hora, que comparte con los recordatorios${when}`;
    default: return nextSendAt ? `Enviando${when}` : "Enviando";
  }
}

/** Pasos de una campaña en texto (ids de etiquetas/columnas → nombres). */
async function describeCampaignSteps(companyId: string, actions: CampaignAction[]): Promise<string[]> {
  const [tags, columns] = await Promise.all([
    prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true, crm: { select: { name: true } } } }),
  ]);
  const tagName = (id: string) => tags.find((t) => t.id === id)?.name ?? "(eliminada)";
  return actions.map((a, i) => {
    const n = `${i + 1}) `;
    if (a.type === "send-message") {
      const msgs = a.messages.map((m) => (m.type === "text" ? `«${(m.text ?? "").slice(0, 160)}${(m.text ?? "").length > 160 ? "…" : ""}»` : `[${m.type}]${m.text ? ` «${m.text.slice(0, 80)}»` : ""}`));
      return `${n}Mensaje: ${msgs.join(" + ")}`;
    }
    if (a.type === "wait") return `${n}Esperar ${a.seconds} s`;
    if (a.type === "tag") {
      const add = (a.addTagIds ?? []).map(tagName);
      const rem = (a.removeTagIds ?? []).map(tagName);
      return `${n}Etiquetar${add.length ? ` +${add.join(", ")}` : ""}${rem.length ? ` −${rem.join(", ")}` : ""}`;
    }
    if (a.type === "crm-move") {
      const c = columns.find((x) => x.id === a.columnId);
      return `${n}Mover al CRM: ${c ? `${c.crm.name} → ${c.name}` : "(columna eliminada)"}`;
    }
    if (a.type === "handoff") return `${n}Pasar a atención humana${a.notifyOwner ? " y avisar al dueño" : ""}`;
    return `${n}${(a as { type: string }).type}`;
  });
}

/** Audiencia de campaña por filtros combinables (tags/etapa/anuncio) y/o phones explícitos. */
async function resolveCampaignAudience(
  companyId: string,
  a: { tagIds?: unknown; funnelStatus?: unknown; adSourceId?: unknown; phones?: unknown },
): Promise<Array<{ customerId?: string | null; phone: string; name?: string | null }>> {
  const out = new Map<string, { customerId?: string | null; phone: string; name?: string | null }>();
  const tagIds = Array.isArray(a.tagIds) ? a.tagIds.map((t) => String(t)).filter(Boolean) : [];
  const funnelStatus = asStr(a.funnelStatus)?.trim().toUpperCase() || null;
  const adSourceId = asStr(a.adSourceId)?.trim() || null;
  if (tagIds.length || funnelStatus || adSourceId) {
    const customerWhere = {
      companyId,
      NOT: { phone: { startsWith: "web:" } },
      // Por anuncio: cualquiera que haya escrito desde ese anuncio (no solo su primer anuncio).
      ...(adSourceId ? { adTouches: { some: { adSourceId } } } : {}),
      ...(tagIds.length ? { tagLinks: { some: { tagId: { in: tagIds } } } } : {}),
    };
    if (funnelStatus) {
      // La etapa vive en Conversation.state.status (JSON) → se filtra en memoria.
      const convos = await prisma.conversation.findMany({
        where: { companyId, channel: waChannelWhere(), customer: customerWhere },
        select: { state: true, customer: { select: { id: true, phone: true, name: true } } },
        take: 5000,
      });
      for (const c of convos) {
        const status = String((c.state as Record<string, unknown> | null)?.status ?? "").toUpperCase();
        if (status === funnelStatus) {
          out.set(c.customer.phone, { customerId: c.customer.id, phone: c.customer.phone, name: c.customer.name });
        }
      }
    } else {
      const customers = await prisma.customer.findMany({
        where: customerWhere,
        select: { id: true, phone: true, name: true },
        orderBy: { lastInteractionAt: "desc" },
        take: 5000,
      });
      for (const c of customers) out.set(c.phone, { customerId: c.id, phone: c.phone, name: c.name });
    }
  }
  for (const p of Array.isArray(a.phones) ? a.phones : []) {
    const d = String(p ?? "").replace(/\D/g, "");
    if (d.length >= 8 && !out.has(d)) out.set(d, { phone: d });
  }
  return [...out.values()];
}

/** Resuelve una categoría de respuestas rápidas por NOMBRE (case-insensitive), creándola si no existe. */
/** Pasos de campaña por NOMBRES → CampaignAction[] (mensaje | esperar | etiquetar | mover_crm | modo_humano). */
async function resolveCampaignSteps(companyId: string, pasos: unknown[], fallbackMessages: CampaignMessageItem[]): Promise<CampaignAction[]> {
  const [tags, boards, columns] = await Promise.all([
    prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true, crmId: true } }),
  ]);
  const norm = (v: string) => v.trim().toLowerCase();
  const tagIds = (names: unknown) => (asStrList(names) ?? []).map((n) => {
    const t = tags.find((x) => x.id === n || norm(x.name) === norm(n));
    if (!t) throw new AppError(`La etiqueta «${n}» no existe (créala con crear_etiqueta)`, 400);
    return t.id;
  });
  const VALID = new Set(["text", "image", "video", "audio", "document", "sticker"]);
  const out: CampaignAction[] = [];
  for (const raw of pasos) {
    const st = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const tipo = String(st.tipo ?? st.type ?? "");
    if (tipo === "mensaje") {
      const msgs = (Array.isArray(st.mensajes) ? st.mensajes : fallbackMessages).map((m) => {
        const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
        const type = VALID.has(String(o.type ?? "")) ? (String(o.type) as CampaignMessageItem["type"]) : "text";
        return { type, text: asStr(o.text) ?? undefined, mediaUrl: asStr(o.mediaUrl) ?? undefined };
      }).filter((m) => m.text || m.mediaUrl);
      if (msgs.length) out.push({ type: "send-message", messages: msgs });
    } else if (tipo === "esperar") {
      out.push({ type: "wait", seconds: Math.max(1, Math.round(Number(st.segundos ?? st.seconds) || 60)) });
    } else if (tipo === "etiquetar") {
      const add = tagIds(st.agregar ?? st.agregarEtiquetas);
      const remove = tagIds(st.quitar ?? st.quitarEtiquetas);
      if (add.length || remove.length) out.push({ type: "tag", ...(add.length ? { addTagIds: add } : {}), ...(remove.length ? { removeTagIds: remove } : {}) });
    } else if (tipo === "mover_crm") {
      const bName = String(st.tablero ?? "");
      const cName = String(st.columna ?? "");
      const b = boards.find((x) => x.id === bName || norm(x.name) === norm(bName));
      const c = columns.find((x) => (b ? x.crmId === b.id : true) && (x.id === cName || norm(x.name) === norm(cName)));
      if (!c) throw new AppError(`Columna «${cName}»${bName ? ` del tablero «${bName}»` : ""} no existe (ver_crm)`, 400);
      out.push({ type: "crm-move", crmId: c.crmId, columnId: c.id });
    } else if (tipo === "modo_humano") {
      out.push({ type: "handoff", notifyOwner: st.avisarDueno !== false });
    } else {
      throw new AppError(`Paso desconocido «${tipo}» (usa mensaje | esperar | etiquetar | mover_crm | modo_humano)`, 400);
    }
  }
  if (!out.length) throw new AppError("La campaña necesita al menos un paso de mensaje", 400);
  return out;
}

/** Cliente por id o por teléfono (dígitos; coincidencia parcial). */
// ---------------------------------------------------------------------------
// Simulador por Copiloto/MCP: tope de gasto y lectura de lo que hizo el turno.
// ---------------------------------------------------------------------------
export const SIM_MAX_PER_HOUR = 40;
const SIM_MESSAGE_MAX = 1000;
const simUsage = new Map<string, number[]>();

/** Reserva un mensaje simulado de la hora en curso (cada uno gasta IA como uno real). */
export function takeSimQuota(companyId: string, now: number = Date.now()): { ok: true; left: number } | { ok: false; minutes: number } {
  const recent = (simUsage.get(companyId) ?? []).filter((t) => now - t < 60 * 60_000);
  if (recent.length >= SIM_MAX_PER_HOUR) {
    simUsage.set(companyId, recent);
    return { ok: false, minutes: Math.max(1, Math.ceil((60 * 60_000 - (now - recent[0])) / 60_000)) };
  }
  recent.push(now);
  simUsage.set(companyId, recent);
  return { ok: true, left: SIM_MAX_PER_HOUR - recent.length };
}

/** Modo del simulador a partir del argumento (undefined = el del negocio). */
export function simModeArg(v: unknown): "AI" | "FLOW" | "HYBRID" | undefined | "invalid" {
  if (v === undefined || v === null || v === "") return undefined;
  const m = String(v).trim().toLowerCase();
  if (["agente", "ia", "ai"].includes(m)) return "AI";
  if (["flujos", "flujo", "flow"].includes(m)) return "FLOW";
  if (["hibrido", "híbrido", "hybrid"].includes(m)) return "HYBRID";
  return "invalid";
}

/** Qué hizo el agente en el turno simulado que acaba de correr (herramientas, frenos, etapa). */
async function simSnapshot(companyId: string, startedAt: number): Promise<{ tools: Array<{ herramienta: string; ok: boolean; error?: string }>; guards: string[]; estado: Record<string, unknown> }> {
  const convo = await prisma.conversation
    .findFirst({
      where: { companyId, channel: { in: ["sim", "sim-flow", "sim-hybrid"] } },
      orderBy: { updatedAt: "desc" },
      select: { state: true },
    })
    .catch(() => null);
  const st = (convo?.state && typeof convo.state === "object" && !Array.isArray(convo.state) ? convo.state : {}) as Record<string, unknown>;
  const log = Array.isArray(st.turnLog) ? (st.turnLog as Array<{ at?: string; tools?: Array<{ tool: string; ok: boolean; error?: string }>; guards?: string[] }>) : [];
  const last = log[log.length - 1];
  const mine = last?.at && new Date(last.at).getTime() >= startedAt - 1000 ? last : null;
  const productId = typeof st.selectedProductId === "string" ? st.selectedProductId : null;
  const product = productId ? await prisma.product.findFirst({ where: { companyId, ...(/^[0-9a-f-]{36}$/i.test(productId) ? { id: productId } : { slug: productId }) }, select: { name: true } }).catch(() => null) : null;
  return {
    tools: (mine?.tools ?? []).map((t) => ({ herramienta: t.tool, ok: t.ok, ...(t.error ? { error: t.error } : {}) })),
    guards: mine?.guards ?? [],
    estado: { etapa: typeof st.status === "string" ? st.status : null, producto: product?.name ?? null },
  };
}

async function findCustomerRef(companyId: string, ref: unknown) {
  const raw = String(ref ?? "").trim();
  if (!raw) throw new AppError("Indica el teléfono o el id del cliente", 400);
  const byId = /^[0-9a-f-]{36}$/i.test(raw) ? await prisma.customer.findFirst({ where: { id: raw, companyId }, select: { id: true, name: true, phone: true } }) : null;
  if (byId) return byId;
  const digits = raw.replace(/\D/g, "");
  const c = digits ? await prisma.customer.findFirst({ where: { companyId, phone: { contains: digits } }, select: { id: true, name: true, phone: true } }) : null;
  if (!c) throw new AppError(`No encontré un cliente con «${raw}»`, 404);
  return c;
}

/**
 * Canal del chat para el argumento `linea` (nombre de la línea o «principal»). null = sin
 * preferencia: el chat más reciente. En un negocio sin líneas adicionales se ignora.
 */
async function channelOfLineArg(companyId: string, linea: unknown): Promise<string | null> {
  const ref = String(linea ?? "").trim();
  if (!ref || !(await companyHasLines(companyId))) return null;
  const channel = channelForLineRef(await listLines(companyId), ref);
  if (!channel) throw new AppError(`no existe una línea de WhatsApp llamada «${ref}» (ver_lineas_whatsapp)`, 404);
  return channel;
}

/** Nombre de la línea de cada chat de una lista; null si el negocio no usa líneas. */
async function lineLabeler(companyId: string): Promise<((channel: string | null | undefined, lineId?: string | null) => string) | null> {
  if (!(await companyHasLines(companyId))) return null;
  const lines = await listLines(companyId);
  return (channel, lineId) => {
    const id = lineId ?? lineIdOfChannel(channel);
    return id ? lines.find((l) => l.id === id)?.label ?? "Línea quitada" : MAIN_LINE_LABEL;
  };
}

/**
 * Cliente (id o teléfono) + su conversación más reciente de WhatsApp/chat web,
 * con lo que necesita la compuerta de envíos manuales del copiloto.
 */
const LINK_DISCOUNT_ES: Record<string, string> = { porcentaje: "PERCENT", monto: "FIXED", precio: "PRICE", ninguno: "NONE" };

/** Producto por id o nombre (exacto primero, luego «contiene»). */
async function findProductByRef(companyId: string, ref: unknown): Promise<{ id: string; name: string } | null> {
  const r = String(ref ?? "").trim();
  if (!r) return null;
  const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const low = r.toLowerCase();
  return products.find((p) => p.id === r) ?? products.find((p) => p.name.trim().toLowerCase() === low) ?? products.find((p) => p.name.toLowerCase().includes(low)) ?? null;
}

async function findChatByRef(companyId: string, ref: unknown, linea?: unknown) {
  const customer = await findCustomerRef(companyId, ref);
  const lineChannelWanted = await channelOfLineArg(companyId, linea);
  const convo = await prisma.conversation.findFirst({
    where: { companyId, customerId: customer.id, channel: { in: lineChannelWanted ? [lineChannelWanted] : await chatChannelsOf(companyId) } },
    orderBy: { lastMessageAt: "desc" },
    select: { id: true, channel: true, botPaused: true, status: true, customer: { select: { optOutAt: true } } },
  });
  if (!convo) throw new AppError(`${customer.name ?? customer.phone} no tiene conversación todavía (para escribirle por primera vez usa iniciar_conversacion)`, 404);
  return { customer, convo };
}

/** Proveedor con el que saldría un envío manual (la ventana de 24 h solo aplica a META). */
async function senderProviderFor(companyId: string, channel: string): Promise<"SMSTOOLS" | "META" | "WEB" | null> {
  if (channel === "web") return "WEB";
  const sender = await loadWhatsappSender(companyId);
  return sender?.provider ?? null;
}

/** Pausa el bot en nombre del copiloto con motivo persistente (si no estaba ya pausado). */
async function takeControlByCopilot(companyId: string, convo: { id: string; botPaused: boolean }, motivo: unknown) {
  if (convo.botPaused) return false;
  const reason = String(motivo ?? "").trim() || "Copiloto atendiendo el chat";
  await setHumanReason(convo.id, "COPILOTO", reason);
  await setBotPaused(companyId, convo.id, true, { reason });
  return true;
}

function mediaKindFromUrl(url: string, explicit?: unknown): "image" | "video" | "audio" | "document" | "sticker" {
  const e = String(explicit ?? "").toLowerCase();
  // Sticker: solo los de la galería del negocio (listar_recursos tipo STICKER da las URLs).
  if (isStickerGalleryUrl(url) && (e === "sticker" || !e)) return "sticker";
  if (e === "image" || e === "video" || e === "audio" || e === "document") return e;
  const ext = (url.split("?")[0].split("#")[0].match(/\.([a-z0-9]{2,5})$/i)?.[1] ?? "").toLowerCase();
  if (["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) return "image";
  if (["mp4", "mov", "3gp", "webm"].includes(ext)) return "video";
  if (["mp3", "ogg", "opus", "m4a", "aac", "wav"].includes(ext)) return "audio";
  // pdf, zip, xlsx, docx… y cualquier otra extensión: documento (el catálogo valida al enviar).
  return mediaKindFor("document");
}

const NOTA_ATENCION_HUMANA = "El agente IA NO responderá a este cliente hasta que lo reactives con atencion_humana {activar:false}. Al pausar se cancelaron sus recordatorios automáticos pendientes; al reactivarlo el sistema repone el seguimiento si el cliente escribió en las últimas 72 h y no compró.";

/** Nombres de etiquetas → ids (error si alguna no existe). */
async function tagIdsByName(companyId: string, names: unknown): Promise<string[] | undefined> {
  const list = asStrList(names);
  if (list === null || list === undefined) return undefined;
  const tags = await prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } });
  return list.map((n) => {
    const t = tags.find((x) => x.id === n || x.name.trim().toLowerCase() === n.trim().toLowerCase());
    if (!t) throw new AppError(`La etiqueta «${n}» no existe (créala con crear_etiqueta)`, 400);
    return t.id;
  });
}

/** Tablero + columna del CRM por nombre o id → ids. Columna sin tablero: se busca en todos los tableros. */
async function resolveBoardColumn(companyId: string, tablero: string | undefined, columna: string | undefined): Promise<{ crmId: string; crmColumnId: string }> {
  const [boards, columns] = await Promise.all([
    prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true, crmId: true } }),
  ]);
  const norm = (v: string) => v.trim().toLowerCase();
  let crmId: string | null = null;
  if (tablero?.trim()) {
    const b = boards.find((x) => x.id === tablero || norm(x.name) === norm(tablero));
    if (!b) throw new AppError(`El tablero «${tablero}» no existe (ver_crm lista los tableros)`, 400);
    crmId = b.id;
  }
  if (!columna?.trim()) throw new AppError("Indica también la columna del tablero (columna)", 400);
  const cands = columns.filter((c) => (crmId ? c.crmId === crmId : true));
  const c = cands.find((x) => x.id === columna || norm(x.name) === norm(columna));
  if (!c) throw new AppError(`La columna «${columna}» no existe${crmId ? " en ese tablero" : ""} (ver_crm lista las columnas)`, 400);
  return { crmId: c.crmId, crmColumnId: c.id };
}

/** Acciones de una respuesta rápida por NOMBRES (tablero, columna, etiquetas, producto) → ids. Nombre inexistente = error claro. */
async function resolveQuickReplyActions(
  companyId: string,
  raw: LooseData,
  current: Record<string, unknown> | null,
): Promise<{ tagIds: string[]; removeTagIds: string[]; crmId: string | null; crmColumnId: string | null; markDelivered: boolean; presentProductId: string | null } | null> {
  const cur = current ?? {};
  const [tags, boards, columns, products] = await Promise.all([
    prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true, crmId: true } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } }),
  ]);
  const norm = (v: string) => v.trim().toLowerCase();
  const tagIdsFrom = (names: string[] | null | undefined, keepCurrent: unknown): string[] => {
    if (names === undefined) return Array.isArray(keepCurrent) ? (keepCurrent as string[]) : [];
    if (names === null) return [];
    return names.map((n) => {
      const t = tags.find((x) => x.id === n || norm(x.name) === norm(n));
      if (!t) throw new AppError(`La etiqueta «${n}» no existe (créala con crear_etiqueta)`, 400);
      return t.id;
    });
  };
  const tagIds = tagIdsFrom(raw.agregarEtiquetas === undefined ? undefined : (asStrList(raw.agregarEtiquetas) ?? null), cur.tagIds);
  const removeTagIds = tagIdsFrom(raw.quitarEtiquetas === undefined ? undefined : (asStrList(raw.quitarEtiquetas) ?? null), cur.removeTagIds);
  let crmId = typeof cur.crmId === "string" ? cur.crmId : null;
  let crmColumnId = typeof cur.crmColumnId === "string" ? cur.crmColumnId : null;
  if (raw.tablero === null || raw.columna === null) { crmId = null; crmColumnId = null; }
  if (typeof raw.tablero === "string" && raw.tablero.trim()) {
    const b = boards.find((x) => x.id === raw.tablero || norm(x.name) === norm(String(raw.tablero)));
    if (!b) throw new AppError(`El tablero «${raw.tablero}» no existe (ver_crm lista los tableros)`, 400);
    crmId = b.id;
    if (raw.columna === undefined) crmColumnId = null;
  }
  if (typeof raw.columna === "string" && raw.columna.trim()) {
    const cands = columns.filter((c) => (crmId ? c.crmId === crmId : true));
    const c = cands.find((x) => x.id === raw.columna || norm(x.name) === norm(String(raw.columna)));
    if (!c) throw new AppError(`La columna «${raw.columna}» no existe${crmId ? " en ese tablero" : ""} (ver_crm lista las columnas)`, 400);
    crmId = c.crmId;
    crmColumnId = c.id;
  }
  if (crmId && !crmColumnId) throw new AppError("Indica también la columna del tablero (columna)", 400);
  let presentProductId = typeof cur.presentProductId === "string" ? cur.presentProductId : null;
  if (raw.presentaProducto === null) presentProductId = null;
  else if (typeof raw.presentaProducto === "string" && raw.presentaProducto.trim()) {
    const p = products.find((x) => x.id === raw.presentaProducto || norm(x.name) === norm(String(raw.presentaProducto)));
    if (!p) throw new AppError(`El producto «${raw.presentaProducto}» no existe`, 400);
    presentProductId = p.id;
  }
  const markDelivered = typeof raw.marcarEntregado === "boolean" ? raw.marcarEntregado : cur.markDelivered === true;
  const out = { tagIds, removeTagIds, crmId, crmColumnId, markDelivered, presentProductId };
  const empty = !tagIds.length && !removeTagIds.length && !crmId && !markDelivered && !presentProductId;
  return empty ? null : out;
}

/** Flujo por id o por nombre (trim + case-insensitive). */
async function findFlowRef(companyId: string, ref: string | undefined) {
  const r = (ref ?? "").trim();
  if (!r) throw new AppError("Indica el flujo (id o nombre)", 400);
  const byId = await prisma.chatFlow.findFirst({ where: { id: r, companyId }, select: { id: true } }).catch(() => null);
  if (byId) return getFlow(companyId, byId.id);
  const all = await prisma.chatFlow.findMany({ where: { companyId }, select: { id: true, name: true } });
  const hit = all.find((f) => f.name.trim().toLowerCase() === r.toLowerCase());
  if (!hit) throw new AppError(`El flujo «${r}» no existe (listar_flujos)`, 404);
  return getFlow(companyId, hit.id);
}

/** El MCP no pasa por billingGuard: el módulo Flujos se verifica aquí. */
async function assertFlowsAllowedByPlan(companyId: string) {
  const ent = await getEntitlements(companyId);
  if (!ent.legacy && !ent.modules.includes("FLOWS")) {
    throw new AppError("Tu paquete no incluye Flujos guiados. Mejora tu plan para activarlo.", 403, { code: "MODULE_NOT_AVAILABLE" });
  }
}

function flowErrorDetails(err: unknown): string {
  if (!(err instanceof AppError) || err.code !== "FLOW_INVALID") return "";
  const errs = (err.details as { errors?: { message: string }[] } | undefined)?.errors ?? [];
  return errs.length ? ` — ${errs.map((e) => e.message).join("; ")}` : "";
}

/** Acciones de una respuesta rápida con nombres (para ver_respuestas_rapidas). */
async function describeQuickReplyActions(companyId: string, replies: { actions: unknown }[]) {
  const [tags, boards, columns, products] = await Promise.all([
    prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } }),
  ]);
  const nameOf = (list: { id: string; name: string }[], id: unknown) => (typeof id === "string" ? list.find((x) => x.id === id)?.name ?? null : null);
  return replies.map((r) => {
    const a = (r.actions && typeof r.actions === "object" ? r.actions : {}) as Record<string, unknown>;
    const names = (ids: unknown) => (Array.isArray(ids) ? ids.map((id) => nameOf(tags, id)).filter(Boolean) : []);
    const out = {
      agregarEtiquetas: names(a.tagIds),
      quitarEtiquetas: names(a.removeTagIds),
      tablero: nameOf(boards, a.crmId),
      columna: nameOf(columns, a.crmColumnId),
      marcarEntregado: a.markDelivered === true,
      presentaProducto: nameOf(products, a.presentProductId),
    };
    const any = out.agregarEtiquetas.length || out.quitarEtiquetas.length || out.tablero || out.marcarEntregado || out.presentaProducto;
    return any ? out : null;
  });
}

async function resolveQuickReplyCategory(companyId: string, name?: string): Promise<string | undefined> {
  const trimmed = name?.trim();
  if (!trimmed) return undefined;
  const categories = await listCategories(companyId);
  const found = categories.find((c) => c.name.toLowerCase() === trimmed.toLowerCase());
  if (found) return found.id;
  const created = await createCategory(companyId, trimmed);
  return created.id;
}

export async function runCopilotTool(
  companyId: string,
  name: string,
  args: LooseData,
  attachmentsByUrl: Map<string, CopilotAttachment>,
): Promise<{ result: string; wrote: boolean }> {
  switch (name) {
    case "adjuntar_foto_producto": {
      const url = String(args.url ?? "").trim();
      // Adjunto de la conversación, o un archivo de NUESTROS uploads (p. ej.
      // una imagen recién creada con generar_imagen).
      const meta = resolveAttachment(url, attachmentsByUrl) ?? (await resolveOwnUploadImage(url));
      if (!meta) {
        const disponibles = [...attachmentsByUrl.keys()];
        return {
          result: JSON.stringify({
            ok: false,
            error: disponibles.length
              ? `URL no reconocida. Adjuntos disponibles en esta conversación: ${disponibles.join(" | ")}. Reintenta con una de esas URLs EXACTAS (no pidas re-adjuntar).`
              : /^https?:\/\//i.test(url)
                ? "no se pudo descargar esa URL como imagen; pide otra URL pública o usa crear_enlace_subida"
                : "no puedo leer archivos del chat (están en tu equipo/Claude, no en FlowApp). Usa crear_enlace_subida con el productId: le das al dueño un enlace, sube ahí sus archivos y luego los configuras.",
          }),
          wrote: false,
        };
      }
      const productId = String(args.productId ?? "");
      const existing = await getProduct(companyId, productId);
      const principal = args.principal === true;
      const currentFiles = (existing.files ?? []) as Array<{ sortOrder: number } & Record<string, unknown>>;
      if (currentFiles.some((f) => f.url === meta.url)) {
        return { result: JSON.stringify({ ok: false, error: "esa imagen ya está adjunta a este producto" }), wrote: false };
      }
      const newFile = {
        type: meta.type,
        url: meta.url,
        storagePath: meta.storagePath,
        originalName: meta.originalName,
        extension: meta.extension,
        mimeType: meta.mimeType,
        size: meta.size,
        description: asStr(args.description)?.trim() || `Foto de ${existing.name}`,
        sortOrder: principal ? 0 : currentFiles.length,
      };
      const payload = buildPayload({}, existing);
      payload.files = (principal
        ? [newFile, ...currentFiles.map((f) => ({ ...f, sortOrder: (f.sortOrder ?? 0) + 1 }))]
        : [...currentFiles, newFile]) as never[];
      const parsed = productBodySchema.safeParse(payload);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      await updateProduct(companyId, productId, parsed.data as Parameters<typeof updateProduct>[2]);
      return {
        result: JSON.stringify({
          ok: true,
          product: existing.name,
          principal,
          nota:
            (principal ? "Imagen adjuntada como foto PRINCIPAL del producto." : "Imagen adjuntada al producto.") +
            " OJO: si la intención era ponerla como BANNER del mensaje de presentación (viaja con la ficha como media+caption), eso NO es esto — usa actualizar_producto {data:{presentationMessageMediaUrl: <url>}} y verifica con previsualizar_ficha.",
        }),
        wrote: true,
      };
    }

    case "generar_imagen": {
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) return { result: JSON.stringify({ ok: false, error: "falta el prompt de la imagen" }), wrote: false };
      const cfgRow = await prisma.agentConfig.findUnique({
        where: { companyId },
        select: { aiProvider: true, openaiModel: true, openaiApiKey: true, transcriptionApiKey: true, temperature: true },
      });
      const apiKey = cfgRow ? resolveAiSettings(cfgRow).transcriptionApiKey : "";
      if (!apiKey) {
        return {
          result: JSON.stringify({
            ok: false,
            error:
              "El negocio no tiene una key de OpenAI configurada para generar imágenes. Deriva al panel: Agente IA → key de OpenAI (si su proveedor es Anthropic/Gemini, el campo de key para audios e imágenes). NUNCA pidas la key por chat.",
          }),
          wrote: false,
        };
      }
      const formato = String(args.formato ?? "cuadrado").toLowerCase();
      const size: ImageGenSize = formato === "horizontal" ? "1536x1024" : formato === "vertical" ? "1024x1536" : "1024x1024";
      const quality: ImageGenQuality = String(args.calidad ?? "").toLowerCase() === "alta" ? "high" : "medium";
      try {
        const buffer = await generateImage({ apiKey, prompt, size, quality });
        const saved = await saveGeneratedImage(companyId, buffer);
        return {
          result: JSON.stringify({
            ok: true,
            url: saved.url,
            formato,
            nota:
              "Imagen generada y guardada. MUÉSTRALE la URL al usuario para que la vea y la APRUEBE antes de adjuntarla. Destinos concretos: BANNER del mensaje de presentación → actualizar_producto {data:{presentationMessageMediaUrl}}; paso de recordatorio → actualizar_producto {data:{reminderConfig:{...steps con mediaUrl}}}; mensajes adicionales de presentación → actualizar_producto {data:{presentationFollowups}}; respuesta rápida → crear/actualizar_respuesta_rapida (mediaUrl en messages); campaña → crear_campana (mediaUrl en mensajes); foto de producto → adjuntar_foto_producto. Verifica con previsualizar_ficha cuando toque la presentación. Para reutilizar multimedia YA subida en vez de generar, listar_recursos da las URLs.",
          }),
          wrote: true,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo generar la imagen";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "configurar_archivo_producto": {
      const productId = String(args.productId ?? "");
      const existing = await getProduct(companyId, productId);
      const files = (existing.files ?? []) as Array<
        { url?: string; originalName?: string; sortOrder?: number; description?: string; showInPresentation?: boolean; sendByEmail?: boolean } & Record<string, unknown>
      >;
      if (!files.length) {
        return { result: JSON.stringify({ ok: false, error: "Este producto no tiene archivos subidos (súbelos desde el panel, paso Archivos)." }), wrote: false };
      }
      // Match tolerante compartido (lib/product): id → URL exacta → nombre exacto → único match parcial.
      const key = String(args.archivo ?? "").trim();
      const { match, matches } = matchProductFile(files, key);
      const available = files.map((f) => ({ nombre: f.originalName ?? "", url: f.url ?? "" }));
      if (!matches.length) {
        return { result: JSON.stringify({ ok: false, error: "No encontré ese archivo en el producto.", archivosDisponibles: available }), wrote: false };
      }
      if (!match) {
        return {
          result: JSON.stringify({ ok: false, error: "Hay varios archivos que coinciden — usa la URL exacta.", coincidencias: matches.map((f) => f.url) }),
          wrote: false,
        };
      }
      const target = match;
      const updated = files.map((f) =>
        f === target
          ? {
              ...f,
              ...(typeof args.showInPresentation === "boolean" ? { showInPresentation: args.showInPresentation } : {}),
              ...(typeof args.adjuntarEnCorreo === "boolean" ? { sendByEmail: args.adjuntarEnCorreo } : {}),
              ...(typeof args.privado === "boolean" ? { privateDownload: args.privado } : {}),
              ...(args.description !== undefined ? { description: asStr(args.description) ?? "" } : {}),
            }
          : f,
      );
      // principal=true: el archivo pasa a ser el primero (ficha/catálogo); orden=N lo mueve a esa
      // posición (1-based). El resto conserva su orden relativo; sortOrder se renumera.
      const ordenRaw = Number(args.orden);
      const wantedIndex = args.principal === true ? 0 : Number.isFinite(ordenRaw) && ordenRaw >= 1 ? Math.min(Math.round(ordenRaw), updated.length) - 1 : null;
      const ordered =
        wantedIndex != null
          ? (() => {
              const rest = updated.filter((f) => f.url !== target.url);
              const moved = updated.find((f) => f.url === target.url)!;
              rest.splice(wantedIndex, 0, moved);
              return rest.map((f, i) => ({ ...f, sortOrder: i }));
            })()
          : updated;
      const payload = buildPayload({}, existing);
      payload.files = ordered as never[];
      const parsed = productBodySchema.safeParse(payload);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      await updateProduct(companyId, productId, parsed.data as Parameters<typeof updateProduct>[2]);
      return {
        result: JSON.stringify({
          ok: true,
          product: existing.name,
          archivo: target.originalName ?? target.url,
          ...(wantedIndex != null ? { posicion: wantedIndex + 1 } : {}),
          nota: "Metadata actualizada. Verifica la presentación resultante con previsualizar_ficha.",
        }),
        wrote: true,
      };
    }

    case "eliminar_archivo_producto": {
      const productId = String(args.productId ?? "");
      const existing = await getProduct(companyId, productId);
      const files = (existing.files ?? []) as Array<{ url?: string; originalName?: string } & Record<string, unknown>>;
      if (!files.length) {
        return { result: JSON.stringify({ ok: false, error: "Este producto no tiene archivos subidos." }), wrote: false };
      }
      const { match, matches } = matchProductFile(files, String(args.archivo ?? ""));
      if (!matches.length) {
        return {
          result: JSON.stringify({ ok: false, error: "No encontré ese archivo en el producto.", archivosDisponibles: files.map((f) => ({ nombre: f.originalName ?? "", url: f.url ?? "" })) }),
          wrote: false,
        };
      }
      if (!match) {
        return { result: JSON.stringify({ ok: false, error: "Hay varios archivos que coinciden — usa la URL exacta.", coincidencias: matches.map((f) => f.url) }), wrote: false };
      }
      // ¿Se usa en otro lugar (banner, seguimientos, entrega, recordatorios)? La biblioteca ya lo sabe (tambienEn).
      const baseUrl = String(match.url ?? "").split("?")[0];
      const biblioteca = await listResourceLibrary(companyId, { productId }).catch(() => []);
      const entry = biblioteca.find((r) => r.origen === "archivo" && r.url.split("?")[0] === baseUrl);
      const referencias = entry?.tambienEn ?? [];
      if (referencias.length && args.confirmar !== true) {
        return {
          result: JSON.stringify({
            ok: false,
            requiereConfirmacion: true,
            archivo: match.originalName ?? match.url,
            referencias,
            nota: "Este archivo también se usa en esos lugares; al borrarlo dejarán de enviarse. Si el dueño confirma, vuelve a llamar con confirmar=true.",
          }),
          wrote: false,
        };
      }
      const payload = buildPayload({}, existing);
      payload.files = files.filter((f) => f !== match).map((f, i) => ({ ...f, sortOrder: i })) as never[];
      const parsed = productBodySchema.safeParse(payload);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      await updateProduct(companyId, productId, parsed.data as Parameters<typeof updateProduct>[2]);
      return {
        result: JSON.stringify({
          ok: true,
          product: existing.name,
          archivoEliminado: match.originalName ?? match.url,
          archivosRestantes: files.length - 1,
          ...(referencias.length ? { aviso: `Seguía referenciado en: ${referencias.join("; ")}. Revisa esos mensajes.` } : {}),
        }),
        wrote: true,
      };
    }

    case "listar_productos": {
      const products = await prisma.product.findMany({
        where: { companyId },
        select: { id: true, name: true, price: true, category: true, active: true, stock: true },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }],
        take: 100,
      });
      return { result: JSON.stringify({ count: products.length, products }), wrote: false };
    }

    case "ver_producto": {
      const product = await getProduct(companyId, String(args.productId ?? ""));
      const planes = planOptions((product as { verticalData?: unknown }).verticalData, (product as { price?: string }).price);
      // posicion (1-based) = orden en que el agente ve y envía los archivos (configurar_archivo_producto orden=N lo cambia).
      const withPos = { ...product, files: ((product.files ?? []) as Array<Record<string, unknown>>).map((f, i) => ({ ...f, posicion: i + 1 })) };
      // grupoWhatsapp: a qué grupo guardado entra el cliente al comprar / al presentarle el producto / al enviarle los métodos de pago.
      const grupoWhatsapp = await describeProductGroups(companyId, (product as { whatsappGroupConfig?: unknown }).whatsappGroupConfig);
      // Agregado de la biblioteca en prueba: su entrega es una plantilla hasta completarse.
      const entregaPendiente = (await listPendingDeliveries(companyId)).some((p) => p.productId === product.id);
      const view = { ...withPos, whatsappGroupConfig: undefined, grupoWhatsapp, ...(entregaPendiente ? { entregaDeEjemplo: true, notaEntrega: "La entrega de este producto es una PLANTILLA DE EJEMPLO (vino de la biblioteca en prueba): no es la entrega real. Se completa al activar el plan o con completar_entrega_biblioteca; el dueño también puede escribir la suya." } : {}) };
      return { result: JSON.stringify(planes.length ? { ...view, planes: planes.map((pl) => ({ nombre: pl.label, precio: pl.price })) } : view), wrote: false };
    }

    case "previsualizar_ficha": {
      // El MISMO BotProduct (precio efectivo, archivos, planes) que usa el agente
      // real: la preview replica las ramas de enviar_ficha sin enviar nada.
      const cfg = await buildBotConfig(companyId);
      const productId = String(args.productId ?? "");
      const botProduct = (cfg.products ?? []).find((p) => p.id === productId);
      if (!botProduct) {
        return {
          result: JSON.stringify({ ok: false, error: "Producto no encontrado o inactivo (la preview usa el catálogo que ve el agente)." }),
          wrote: false,
        };
      }
      const vertical = (cfg.business as { vertical?: string }).vertical;
      const preview = buildFichaPreview(botProduct, vertical, symbolFor((cfg.business as { currency?: string }).currency));
      return {
        result: JSON.stringify({
          ok: true,
          producto: botProduct.name,
          ...preview,
          nota: "Esta es la secuencia EXACTA que el agente envía al presentar el producto (enviar_ficha). Analízala como la vería el cliente.",
        }),
        wrote: false,
      };
    }

    case "crear_producto": {
      const payload = buildPayload((args.data ?? {}) as LooseData, null);
      const planErr = applyPlansToPayload((args.data ?? {}) as LooseData, payload);
      if (planErr) return { result: JSON.stringify({ ok: false, error: planErr }), wrote: false };
      const groupIn = ((args.data ?? {}) as LooseData).grupoWhatsapp;
      if (groupIn !== undefined && groupIn !== null) {
        (payload as Record<string, unknown>).whatsappGroupConfig = await resolveProductGroups(companyId, groupIn, null);
      }
      const parsed = productBodySchema.safeParse(payload);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      try {
        const created = await createProduct(companyId, parsed.data as Parameters<typeof createProduct>[1]);
        return {
          result: JSON.stringify({ ok: true, productId: created.id, name: created.name, nota: "Producto creado." }),
          wrote: true,
        };
      } catch (err) {
        // Slug duplicado u otro conflicto: reintentar con sufijo.
        const message = err instanceof Error ? err.message : "no se pudo crear";
        if (/unique|duplicad|P2002/i.test(message)) {
          parsed.data.slug = `${parsed.data.slug}-${Math.random().toString(36).slice(2, 6)}`;
          const created = await createProduct(companyId, parsed.data as Parameters<typeof createProduct>[1]);
          return {
            result: JSON.stringify({ ok: true, productId: created.id, name: created.name, nota: "Producto creado." }),
            wrote: true,
          };
        }
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "actualizar_producto": {
      const productId = String(args.productId ?? "");
      const existing = await getProduct(companyId, productId);
      const payload = buildPayload((args.data ?? {}) as LooseData, existing, args.reemplazar === true);
      const planErr = applyPlansToPayload((args.data ?? {}) as LooseData, payload);
      if (planErr) return { result: JSON.stringify({ ok: false, error: planErr }), wrote: false };
      const groupIn = ((args.data ?? {}) as LooseData).grupoWhatsapp;
      if (groupIn !== undefined) {
        (payload as Record<string, unknown>).whatsappGroupConfig = await resolveProductGroups(
          companyId,
          groupIn,
          (existing as { whatsappGroupConfig?: unknown }).whatsappGroupConfig,
        );
      }
      const parsed = productBodySchema.safeParse(payload);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      const updated = await updateProduct(companyId, productId, parsed.data as Parameters<typeof updateProduct>[2]);
      return {
        result: JSON.stringify({ ok: true, productId: updated.id, name: updated.name, nota: "Producto actualizado (lo no enviado se conservó)." }),
        wrote: true,
      };
    }

    case "eliminar_producto": {
      const productId = String(args.productId ?? "");
      const existing = await getProduct(companyId, productId);
      await deleteProduct(companyId, productId);
      return { result: JSON.stringify({ ok: true, deleted: existing.name }), wrote: true };
    }

    case "ver_configuracion": {
      const [company, agent, payment] = await Promise.all([
        prisma.company.findUnique({
          where: { id: companyId },
          select: {
            name: true,
            vertical: true,
            timezone: true,
            botMode: true,
            deliveryConfig: true,
            businessHours: true,
            meetingUrl: true,
            firmaEnabled: true,
            firmaText: true,
            _count: { select: { products: true } },
          },
        }),
        prisma.agentConfig.findUnique({
          where: { companyId },
          select: {
            basePrompt: true,
            salesStyle: true,
            rules: true,
            negotiationHandoff: true,
            driveDenialGuard: true,
            unknownHandoff: true,
            promptCache: true,
            humanChatAlerts: true,
            muteAfterSale: true,
            muteAfterSaleHours: true,
            shareLinePurchases: true,
            catalogMode: true,
            keywordMode: true,
            trackStock: true,
            catalogMediaMode: true,
            followupConfig: true,
            crmToolConfig: true,
            groupToolConfig: true,
            stickerToolConfig: true,
            priceDealConfig: true,
            voiceToolConfig: true,
            voiceApiKey: true,
          },
        }),
        prisma.paymentConfig.findUnique({
          where: { companyId },
          include: { methods: { orderBy: { sortOrder: "asc" } } },
        }),
      ]);
      // Recordatorios: valores EFECTIVOS (con defaults) para que el copiloto pueda
      // analizar/ajustar la protección anti-bloqueo sin adivinar.
      const fu = (agent?.followupConfig ?? null) as {
        abandonedCart?: { enabled?: boolean; steps?: unknown[] };
        leftOnRead?: { enabled?: boolean; steps?: unknown[] };
        quietHours?: unknown;
        pacing?: unknown;
        metaTemplate?: unknown;
      } | null;
      const quiet = normalizeQuietHours(fu?.quietHours);
      const pacing = normalizePacing(fu?.pacing, {
        minSec: env.REMINDER_PACING_MIN_SEC,
        maxSec: env.REMINDER_PACING_MAX_SEC,
        maxPerHour: env.REMINDER_MAX_PER_HOUR,
      });
      const smart = normalizeSmartFollowup(fu);
      const smartText = describeSmartFollowup(smart);
      const aiReviewToday = await getAiReviewOverview(companyId).catch(() => ({ revisadosHoy: 0, omitidosHoy: 0 }));
      const seqInfo = (s?: { enabled?: boolean; steps?: unknown[] }) => ({
        enabled: Boolean(s?.enabled),
        pasos: Array.isArray(s?.steps) ? s.steps.length : 0,
      });
      const mpChatView = describeMpChatMode(payment);
      const mpLinkView = describeMpLinkOptions(payment);
      const { followupConfig: _fu, crmToolConfig: _crmTool, groupToolConfig: _groupTool, stickerToolConfig: _stickerTool, priceDealConfig: _priceDeal, voiceToolConfig: _voiceTool, voiceApiKey: _voiceKey, ...agentRest } = (agent ?? { followupConfig: null, crmToolConfig: null }) as LooseData;
      const crmToolView = await describeCrmToolConfig(companyId, agent?.crmToolConfig);
      const groupToolView = await describeGroupToolConfig(companyId, _groupTool);
      const stickerToolView = await describeStickerToolConfig(companyId, _stickerTool);
      const aiQuota = await getPlatformAiQuota(companyId);
      const onboardingState = await getOnboarding(companyId).catch(() => null);
      void _fu;
      return {
        result: JSON.stringify({
          empresa: company ? { ...company, productCount: company._count.products, _count: undefined } : null,
          // Asistente de arranque (/bienvenida) y menú simple.
          puestaEnMarcha: onboardingState
            ? {
                completa: onboardingState.complete,
                pasoActual: onboardingState.nextStep,
                menuSimple: onboardingState.simpleMenu,
                porcentaje: onboardingState.setup.percent,
                // Digitales sin mensaje/link de entrega: el agente los vende y avisa al dueño para entregar a mano.
                productosSinEntrega: onboardingState.productsMissingDelivery,
              }
            : null,
          agente: agent
            ? {
                ...agentRest,
                herramientaCrm: crmToolView,
                herramientaStickers: stickerToolView,
                rebajasEnChat: describePriceDeal(_priceDeal),
                // Notas de voz: la clave no se muestra, solo si está configurada.
                herramientaVoz: describeVoiceToolConfig(_voiceTool, !!_voiceKey),
                herramientaGrupos: groupToolView,
                // Key de IA: propia del dueño o la IA de prueba de FlowApp (con tope de respuestas).
                ia:
                  aiQuota.source === "PLATFORM"
                    ? { fuenteKey: "plataforma", mensajesPrueba: { usados: aiQuota.used, tope: aiQuota.cap, agotado: aiQuota.exhausted } }
                    : { fuenteKey: "propia" },
              }
            : null,
          recordatorios: {
            abandonedCart: seqInfo(fu?.abandonedCart),
            leftOnRead: seqInfo(fu?.leftOnRead),
            horario: {
              enviarDesde: `${String(quiet.startHour).padStart(2, "0")}:00`,
              enviarHasta: `${String(quiet.endHour).padStart(2, "0")}:00`,
              dispersionAlAbrirMin: quiet.spreadMinutes,
            },
            ritmoAntiBloqueo: {
              pausaEntreEnviosSeg: { min: pacing.minSec, max: pacing.maxSec },
              maximoPorHora: pacing.maxPerHour,
              nota: "Con campaña enviando, la pausa se duplica. Configurable con configurar_recordatorios {quietHours.spreadMinutes, pacing}.",
            },
            plantillaMeta: fu?.metaTemplate ?? null,
            // Seguimiento inteligente: estado + frase interpretada de cada opción.
            seguimientoInteligente: {
              noRepetirPasos: { enabled: smart.resume.enabled, queHace: smartText.resume },
              posponerAPedido: {
                enabled: smart.postpone.enabled,
                siNoDiceCuandoHoras: smart.postpone.defaultHours,
                siDiceDiaSinHora: `${String(smart.postpone.defaultHour).padStart(2, "0")}:00`,
                mensajeDeRespaldo: smart.postpone.fallbackMessage,
                queHace: smartText.postpone,
              },
              revisionConIA: {
                enabled: smart.aiReview.enabled,
                topeDiario: smart.aiReview.dailyLimit,
                criterioPropio: smart.aiReview.criteria,
                hoy: { revisados: aiReviewToday.revisadosHoy, omitidos: aiReviewToday.omitidosHoy },
                queHace: smartText.aiReview,
              },
              nota: "Se cambia con configurar_recordatorios {resume, postpone, aiReview} o en Recordatorios → Seguimiento inteligente.",
            },
          },
          llamadasWhatsapp: {
            rechazar: (await prisma.whatsappConfig.findUnique({ where: { companyId }, select: { rejectCalls: true } }))?.rejectCalls ?? true,
            nota: "true = las llamadas entrantes se rechazan solas; false = suenan en el celular. Se cambia con configurar_llamadas_whatsapp o en Canales → WhatsApp → SMS Tools → Llamadas.",
          },
          driveBusqueda: await (async () => {
            const digitals = await prisma.product.findMany({
              where: { companyId, productType: "DIGITAL" },
              select: { id: true, name: true, digitalDelivery: { select: { instructions: true, followupMessages: true } } },
            });
            const conDrive = digitals
              .filter((p) => {
                const fu = p.digitalDelivery?.followupMessages;
                return deliveryDriveRefs({ instructions: p.digitalDelivery?.instructions ?? "", followupMessages: Array.isArray(fu) ? (fu as Array<{ message?: string }>) : [] }).length > 0;
              })
              .map((p) => ({ productId: p.id, producto: p.name, indice: indexSummary(p.id) }));
            return {
              activa: driveSearchEnabled() && conDrive.length > 0,
              keyConfigurada: driveSearchEnabled(),
              productosConDrive: conDrive,
              nota: "Índice en memoria por producto (se rehace al reiniciar y cada DRIVE_INDEX_REFRESH_HOURS). El agente busca con buscar_en_drive / obtener_muestra; qué comparte lo define su prompt; el sistema retira links de carpetas de la entrega a quien no compró. Requiere la API key de Google en el servidor y links de Drive en digitalDelivery.",
            };
          })().catch(() => null),
          // Envíos (solo rubro comercial): config efectiva + frases interpretadas + catálogo de agencias.
          envios: await getShippingConfig(companyId)
            .then(async (s) =>
              s.available
                ? {
                    enabled: s.config.enabled,
                    conEstaConfiguracion: s.summary,
                    config: s.config,
                    catalogoAgencias: await agencyCatalogStatus().catch(() => null),
                    nota: "Se cambia con configurar_envios (fusiona, no reemplaza) o en Empresa → Envíos. Apagado = pedidos y cobro como siempre. Los avisos por estado solo salen si están encendidos aquí; los mensajes vacíos usan la plantilla de fábrica.",
                  }
                : null,
            )
            .catch(() => null),
          tienda: await getStorefrontConfig(companyId)
            .then((c) => ({ enabled: c.enabled, url: c.status.url, lista: c.status.lista }))
            .catch(() => null),
          pagos: payment
            ? {
                enabled: payment.enabled,
                paymentMode: payment.paymentMode,
                notificationPhone: payment.notificationPhone,
                methods: payment.methods.map((m) => ({ method: m.method, number: m.number, holder: m.holder })),
                // Texto con el que el sistema pide el pago (cobro total y cobro de adelanto).
                mensajeCobro: describeChargeMessages(payment),
                // Quién confirma los pagos: el agente (automática) o el dueño.
                validacionComprobantes: describeReceiptReview(payment),
                avisoPagoSinValidar: describeUnvalidatedAlert(payment),
                modoAusente: describeAwayMode(payment),
                mercadoPago: {
                  conectado: Boolean(payment.mpAccessToken),
                  activo: payment.mpEnabled,
                  canales: { chat: payment.mpChatEnabled, tienda: payment.mpStoreEnabled },
                  // Link de pago en el chat de WhatsApp: APAGADO | SIEMPRE | A_PEDIDO.
                  modoChat: mpChatView.modo,
                  queHaceEnChat: mpChatView.queHace,
                  // Mensaje aparte con el que el agente envía el link y vigencia del link del chat.
                  mensajeLink: mpLinkView.mensajeLink,
                  vencimientoLink: mpLinkView.vencimientoLink,
                  comision: {
                    quienLaPaga: payment.mpFeeMode === "CUSTOMER" ? "cliente (se suma al monto del link)" : "negocio",
                    porcentaje: Number(payment.mpFeePercent),
                    fijo: Number(payment.mpFeeFixed),
                    masIgv: payment.mpFeeIgv,
                  },
                  nota: "Se conecta en Integraciones (token solo desde el panel); el modo del chat y la tienda se cambian con configurar_pagos {mpChatMode, mpStoreEnabled}, y el mensaje y el vencimiento del link con {mpLinkMessage, mpLinkExpiryDays}.",
                },
              }
            : null,
        }),
        wrote: false,
      };
    }

    case "configurar_empresa": {
      const data = (args.data ?? {}) as LooseData;
      const current = await prisma.company.findUnique({ where: { id: companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "empresa no encontrada" }), wrote: false };
      const botModeIn = asStr(data.botMode)?.trim().toUpperCase();
      if (botModeIn && !["AI", "FLOW", "HYBRID"].includes(botModeIn)) {
        return { result: JSON.stringify({ ok: false, error: "botMode debe ser AI, FLOW o HYBRID" }), wrote: false };
      }
      if (botModeIn && botModeIn !== "FLOW") {
        const ac = await prisma.agentConfig.findUnique({ where: { companyId }, select: { openaiApiKey: true } });
        if (!ac?.openaiApiKey) {
          return { result: JSON.stringify({ ok: false, error: `El modo ${botModeIn} necesita la key de IA configurada en Agente IA (desde el panel; nunca por chat).` }), wrote: false };
        }
      }
      const updated = await updateBusinessProfile(companyId, {
        name: asStr(data.name) ?? current.name,
        slug: current.slug,
        adminPhone: asStr(data.adminPhone) ?? current.adminPhone,
        vertical: (asStr(data.vertical) as typeof current.vertical | undefined) ?? current.vertical,
        timezone: asStr(data.timezone) ?? current.timezone,
        currency: ((asStr(data.currency)?.toUpperCase() === "USD" ? "USD" : asStr(data.currency)?.toUpperCase() === "PEN" ? "PEN" : undefined) as "PEN" | "USD" | undefined) ?? (current.currency as "PEN" | "USD"),
        botMode: (botModeIn as "AI" | "FLOW" | "HYBRID" | undefined) ?? (current.botMode as "AI" | "FLOW" | "HYBRID"),
        isActive: current.isActive,
        // undefined = no tocar (el service ya respeta esa semántica).
        deliveryConfig: data.deliveryConfig !== undefined ? (data.deliveryConfig as DeliveryConfigInput | null) : undefined,
        businessHours:
          data.businessHours !== undefined
            ? (data.businessHours as Array<{ day: number; from: string; to: string }> | null)
            : undefined,
        meetingUrl: data.meetingUrl !== undefined ? asStr(data.meetingUrl) ?? null : undefined,
        firmaEnabled: typeof data.firmaEnabled === "boolean" ? data.firmaEnabled : current.firmaEnabled,
        firmaText: data.firmaText !== undefined ? asStr(data.firmaText) ?? null : current.firmaText,
        messageGapEnabled: current.messageGapEnabled,
        messageGapSeconds: current.messageGapSeconds,
      });
      return {
        result: JSON.stringify({ ok: true, empresa: { name: updated.name, vertical: updated.vertical, timezone: updated.timezone, currency: (updated as { currency?: string }).currency }, nota: "Empresa actualizada (lo no enviado se conservó)." }),
        wrote: true,
      };
    }

    case "configurar_agente": {
      const data = (args.data ?? {}) as LooseData;
      const current = await prisma.agentConfig.findUnique({ where: { companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "config del agente no encontrada" }), wrote: false };
      const rulesIncoming = Array.isArray(data.rules) ? (data.rules as unknown[]).map(String).filter((r) => r.trim()) : undefined;
      const currentRules = (current.rules as string[]) ?? [];
      const rules =
        rulesIncoming === undefined
          ? currentRules
          : args.reemplazarReglas === true
            ? rulesIncoming
            : mergeStrList(currentRules, rulesIncoming);
      await upsertAgentConfig(companyId, {
        // Proveedor/modelo/key NO se gestionan por chat: se conservan tal cual
        // (sin aiProvider el upsert lo resetearía a OPENAI y fallaría el guard).
        aiProvider: current.aiProvider,
        openaiModel: current.openaiModel,
        temperature: Number(current.temperature),
        basePrompt: asStr(data.basePrompt) ?? current.basePrompt,
        salesStyle: asStr(data.salesStyle) ?? current.salesStyle,
        rules,
        negotiationHandoff:
          typeof data.negotiationHandoff === "boolean" ? data.negotiationHandoff : (current.negotiationHandoff ?? false),
        unknownHandoff: typeof data.unknownHandoff === "boolean" ? data.unknownHandoff : (current.unknownHandoff ?? false),
        ...(typeof data.driveDenialGuard === "boolean" ? { driveDenialGuard: data.driveDenialGuard } : {}),
        ...(typeof data.promptCache === "boolean" ? { promptCache: data.promptCache } : {}),
        humanChatAlerts: typeof data.humanChatAlerts === "boolean" ? data.humanChatAlerts : (current.humanChatAlerts ?? true),
        catalogMode: asStr(data.catalogMode) ?? (current.catalogMode as string),
        keywordMode: asStr(data.keywordMode) ?? (current.keywordMode as string),
        trackStock: typeof data.trackStock === "boolean" ? data.trackStock : (current.trackStock ?? true),
        catalogMediaMode: asStr(data.catalogMediaMode) ?? (current.catalogMediaMode as string),
        ...(data.crmTool !== undefined ? { crmToolConfig: await resolveCrmToolConfig(companyId, data.crmTool) } : {}),
        ...(data.grupoTool !== undefined ? { groupToolConfig: await resolveGroupToolConfig(companyId, data.grupoTool) } : {}),
        ...(data.stickerTool !== undefined ? { stickerToolConfig: await resolveStickerToolConfig(companyId, data.stickerTool) } : {}),
        ...(data.rebajas !== undefined ? { priceDealConfig: resolvePriceDealConfig(data.rebajas) } : {}),
        ...(data.voiceTool !== undefined ? { voiceToolConfig: await resolveVoiceToolConfig(companyId, data.voiceTool, current.voiceToolConfig) } : {}),
      });
      // Plazo para que el bot vuelva a atender al comprador (null = nunca).
      if (data.reactivarBotTrasVentaHoras !== undefined) {
        const raw = data.reactivarBotTrasVentaHoras;
        const hours = raw === null ? null : Math.round(Number(raw));
        if (hours !== null && (!Number.isFinite(hours) || hours < 1 || hours > 720)) {
          return { result: JSON.stringify({ ok: false, error: "reactivarBotTrasVentaHoras debe ser un número de horas entre 1 y 720, o null para nunca" }), wrote: false };
        }
        await prisma.agentConfig.update({ where: { companyId }, data: { muteAfterSaleHours: hours } });
      }
      // Varias líneas: true = las compras valen en todas; false = cada línea es independiente.
      if (typeof data.compartirComprasEntreLineas === "boolean") {
        await prisma.agentConfig.update({ where: { companyId }, data: { shareLinePurchases: data.compartirComprasEntreLineas } });
      }
      return {
        result: JSON.stringify({ ok: true, nota: "Agente IA actualizado (la API key y el modelo no se tocaron)." + (data.crmTool !== undefined ? " Herramienta de CRM del agente guardada; ver_configuracion la muestra con nombres." : "") + (data.grupoTool !== undefined ? " Herramienta de grupos del agente guardada (solo actúa con SMS Tools)." : "") }),
        wrote: true,
      };
    }

    case "configurar_pagos": {
      const data = (args.data ?? {}) as LooseData;
      const current = await prisma.paymentConfig.findUnique({
        where: { companyId },
        include: { methods: { orderBy: { sortOrder: "asc" } } },
      });
      const mode = asStr(data.paymentMode);
      if (mode && !["BEFORE_DELIVERY", "CASH_ON_DELIVERY", "MANUAL", "CUSTOMER_CHOICE"].includes(mode)) {
        return { result: JSON.stringify({ ok: false, error: "paymentMode inválido" }), wrote: false };
      }
      const mpChatMode = asStr(data.mpChatMode)?.toUpperCase();
      if (mpChatMode && !["OFF", "ALWAYS", "ON_REQUEST"].includes(mpChatMode)) {
        return { result: JSON.stringify({ ok: false, error: "mpChatMode inválido: usa OFF, ALWAYS u ON_REQUEST" }), wrote: false };
      }
      // Mensaje propio del link (null o vacío = el de fábrica) y vigencia en días (null o 0 = no vence).
      let mpLinkMessage: string | null | undefined;
      if (data.mpLinkMessage === null) mpLinkMessage = null;
      else if (typeof data.mpLinkMessage === "string") {
        mpLinkMessage = data.mpLinkMessage.trim() || null;
        if (mpLinkMessage && mpLinkMessage.length > MP_LINK_MESSAGE_MAX) {
          return {
            result: JSON.stringify({ ok: false, error: `mpLinkMessage admite hasta ${MP_LINK_MESSAGE_MAX} caracteres (tiene ${mpLinkMessage.length})` }),
            wrote: false,
          };
        }
      }
      let mpLinkExpiryDays: number | null | undefined;
      if (data.mpLinkExpiryDays !== undefined) {
        const days = data.mpLinkExpiryDays === null ? 0 : Number(data.mpLinkExpiryDays);
        if (!Number.isInteger(days) || days < 0 || days > 30) {
          return {
            result: JSON.stringify({ ok: false, error: "mpLinkExpiryDays inválido: usa de 1 a 30 días, o null para que el link no venza" }),
            wrote: false,
          };
        }
        mpLinkExpiryDays = days === 0 ? null : days;
      }
      // Mensaje de cobro propio (null o vacío = el de fábrica); con texto exige {monto} y {metodos}.
      const chargeTexts: {
        chargeMessage?: string | null;
        advanceChargeMessage?: string | null;
        receiptReviewMode?: "AUTO" | "OWNER";
        receiptReviewMessage?: string | null;
        unvalidatedAlertMinutes?: number;
      } = {};
      // Minutos sin validar antes del evento «comprobante.sin_validar».
      if (data.minutosAvisoSinValidar !== undefined) {
        const n = Number(data.minutosAvisoSinValidar);
        if (!Number.isInteger(n) || n < 1 || n > 60) {
          return { result: JSON.stringify({ ok: false, error: "minutosAvisoSinValidar debe ser un número entero de 1 a 60" }), wrote: false };
        }
        chargeTexts.unvalidatedAlertMinutes = n;
      }
      // Validación de comprobantes: automática (el agente valida) o la revisa el dueño.
      if (data.validacionComprobantes !== undefined) {
        const mode = String(data.validacionComprobantes ?? "").trim().toLowerCase();
        if (["automatica", "automática", "auto"].includes(mode)) chargeTexts.receiptReviewMode = "AUTO";
        else if (["dueno", "dueño", "owner", "manual"].includes(mode)) chargeTexts.receiptReviewMode = "OWNER";
        else return { result: JSON.stringify({ ok: false, error: "validacionComprobantes debe ser 'automatica' o 'dueno'" }), wrote: false };
      }
      if (data.mensajePagoPorConfirmar !== undefined) {
        const raw = data.mensajePagoPorConfirmar;
        if (raw !== null && typeof raw !== "string") {
          return { result: JSON.stringify({ ok: false, error: "mensajePagoPorConfirmar debe ser un texto, o null para volver al de fábrica" }), wrote: false };
        }
        const text = typeof raw === "string" ? raw.trim() || null : null;
        if (text && text.length > RECEIPT_REVIEW_MESSAGE_MAX) {
          return { result: JSON.stringify({ ok: false, error: `mensajePagoPorConfirmar: máximo ${RECEIPT_REVIEW_MESSAGE_MAX} caracteres` }), wrote: false };
        }
        chargeTexts.receiptReviewMessage = text;
      }
      const reviewTouched = Object.keys(chargeTexts).length > 0;
      for (const [arg, column] of [["mensajeCobro", "chargeMessage"], ["mensajeCobroAdelanto", "advanceChargeMessage"]] as const) {
        const raw = data[arg];
        if (raw === undefined) continue;
        if (raw !== null && typeof raw !== "string") {
          return { result: JSON.stringify({ ok: false, error: `${arg} debe ser un texto, o null para volver al de fábrica` }), wrote: false };
        }
        const text = typeof raw === "string" ? raw.trim() || null : null;
        const error = chargeTemplateError(text);
        if (error) return { result: JSON.stringify({ ok: false, error: `${arg}: ${error}` }), wrote: false };
        chargeTexts[column] = text;
      }
      const chargeTouched = Object.keys(chargeTexts).length > 0;
      const chargeMessagesTouched = chargeTexts.chargeMessage !== undefined || chargeTexts.advanceChargeMessage !== undefined;
      const mpTouched =
        Boolean(mpChatMode) ||
        typeof data.mpChatEnabled === "boolean" ||
        typeof data.mpStoreEnabled === "boolean" ||
        mpLinkMessage !== undefined ||
        mpLinkExpiryDays !== undefined;
      // Un cambio solo de Mercado Pago no toca los pagos manuales (un negocio que
      // cobra solo con MP no tiene métodos ni teléfono de avisos que validar).
      const manualTouched =
        data.enabled !== undefined ||
        data.notificationPhone !== undefined ||
        data.methods !== undefined ||
        data.paymentMode !== undefined ||
        args.reemplazarMetodos === true;
      const skipManual = (mpTouched || chargeTouched) && !manualTouched;
      const methods = Array.isArray(data.methods)
        ? (data.methods as Array<{ method?: unknown; number?: unknown; holder?: unknown }>)
            .map((m, i) => ({
              method: String(m?.method ?? "").trim(),
              number: String(m?.number ?? "").trim(),
              holder: String(m?.holder ?? "").trim(),
              sortOrder: i,
            }))
            .filter((m) => m.method && m.number && m.holder)
        : undefined;
      const notificationPhone = asStr(data.notificationPhone) ?? current?.notificationPhone ?? "";
      const curMethods = (current?.methods ?? []).map((m) => ({ method: m.method, number: m.number, holder: m.holder, sortOrder: m.sortOrder }));
      // Aditivo por defecto: los métodos enviados se fusionan por método+número
      // (coincide → actualiza titular; nuevo → se agrega). reemplazarMetodos=true
      // toma la lista enviada como la FINAL (así se quita un método).
      const finalMethods = (() => {
        if (methods === undefined) return curMethods;
        if (args.reemplazarMetodos === true || !curMethods.length) return methods;
        const keyOf = (m: { method: string; number: string }) => `${norm(m.method)}|${m.number.replace(/\s/g, "")}`;
        const byKey = new Map(methods.map((m) => [keyOf(m), m]));
        const merged = curMethods.map((m) => byKey.get(keyOf(m)) ?? m);
        const curKeys = new Set(curMethods.map(keyOf));
        merged.push(...methods.filter((m) => !curKeys.has(keyOf(m))));
        return merged.map((m, i) => ({ ...m, sortOrder: i }));
      })();
      if (!skipManual) {
        if (!finalMethods.length) {
          return {
            result: JSON.stringify({ ok: false, error: "se necesita al menos un método de pago (method/number/holder) para guardar" }),
            wrote: false,
          };
        }
        if (!notificationPhone) {
          return {
            result: JSON.stringify({ ok: false, error: "falta notificationPhone (WhatsApp donde avisar los pagos) — pídeselo al usuario" }),
            wrote: false,
          };
        }
        await upsertPaymentConfig(companyId, {
          enabled: typeof data.enabled === "boolean" ? data.enabled : (current?.enabled ?? true),
          notificationPhone,
          methods: finalMethods,
          paymentMode: (mode as "BEFORE_DELIVERY" | "CASH_ON_DELIVERY" | "MANUAL" | "CUSTOMER_CHOICE" | undefined) ??
            (current?.paymentMode ?? "BEFORE_DELIVERY"),
        });
      }
      // Mensaje de cobro: se guarda aparte para no exigir métodos ni teléfono de avisos.
      let chargeView: Record<string, unknown> = {};
      if (chargeTouched) {
        const saved = await prisma.paymentConfig.upsert({
          where: { companyId },
          update: chargeTexts,
          create: { companyId, enabled: true, paymentMode: "BEFORE_DELIVERY", ...chargeTexts },
        });
        chargeView = {
          ...(chargeMessagesTouched ? { mensajeCobro: describeChargeMessages(saved) } : {}),
          ...(reviewTouched ? { validacionComprobantes: describeReceiptReview(saved) } : {}),
          ...(chargeTexts.unvalidatedAlertMinutes !== undefined ? { avisoPagoSinValidar: describeUnvalidatedAlert(saved) } : {}),
        };
      }
      // Mercado Pago por canal (no toca el token ni la comisión).
      let mpNota = "";
      let mpView: Record<string, unknown> = {};
      if (mpTouched) {
        if (!current?.mpAccessToken) {
          mpNota = " Mercado Pago NO está conectado: los canales se guardarán pero no aplican hasta conectar el token en Integraciones.";
        }
        // mpChatMode manda sobre mpChatEnabled: OFF apaga el canal; los otros dos lo encienden con ese modo.
        const chatEnabled = mpChatMode ? mpChatMode !== "OFF" : typeof data.mpChatEnabled === "boolean" ? data.mpChatEnabled : undefined;
        await updateMercadoPagoConfig(companyId, {
          enabled: current?.mpEnabled ?? false,
          feeMode: (current?.mpFeeMode as "TENANT" | "CUSTOMER") ?? "TENANT",
          feePercent: Number(current?.mpFeePercent ?? 3.99),
          feeFixed: Number(current?.mpFeeFixed ?? 1),
          feeIgv: current?.mpFeeIgv ?? true,
          ...(chatEnabled !== undefined ? { chatEnabled } : {}),
          ...(mpChatMode && mpChatMode !== "OFF" ? { chatMode: mpChatMode as "ALWAYS" | "ON_REQUEST" } : {}),
          ...(typeof data.mpStoreEnabled === "boolean" ? { storeEnabled: data.mpStoreEnabled } : {}),
          ...(mpLinkMessage !== undefined ? { chatLinkMessage: mpLinkMessage } : {}),
          ...(mpLinkExpiryDays !== undefined ? { chatLinkExpiryDays: mpLinkExpiryDays } : {}),
        });
        const after = await prisma.paymentConfig.findUnique({ where: { companyId }, include: { methods: true } });
        const view = describeMpChatMode(after);
        mpView = {
          mercadoPago: {
            modoChat: view.modo,
            queHaceEnChat: view.queHace,
            tienda: after?.mpStoreEnabled ?? false,
            ...describeMpLinkOptions(after),
          },
          ...(view.modo === "A_PEDIDO"
            ? { siguientePaso: "Revisa el prompt del agente (ver_configuracion) y propón al dueño la línea que diga CUÁNDO ofrecer el link (configurar_agente): si el prompt dice que solo se acepta Yape o Plin, el agente seguirá negando otros medios." }
            : {}),
        };
      }
      return {
        result: JSON.stringify({
          ok: true,
          nota:
            (skipManual
              ? `${[chargeMessagesTouched ? "Mensaje de cobro" : "", reviewTouched ? "Validación de comprobantes" : "", mpTouched ? "Mercado Pago" : ""].filter(Boolean).join(" y ")} actualizado (los métodos manuales no se tocaron).`
              : "Pagos actualizados (lo no enviado se conservó).") + mpNota,
          ...chargeView,
          ...mpView,
        }),
        wrote: true,
      };
    }

    case "ver_crm": {
      const [crms, tags] = await Promise.all([
        prisma.crm.findMany({
          where: { companyId },
          select: {
            id: true,
            name: true,
            description: true,
            columns: { select: { id: true, name: true }, orderBy: { sortOrder: "asc" } },
          },
          orderBy: { sortOrder: "asc" },
        }),
        prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true, color: true } }),
      ]);
      return { result: JSON.stringify({ crms, tags }), wrote: false };
    }

    case "crear_crm": {
      const cols = asStrList(args.columns) ?? [];
      if (!asStr(args.name)?.trim()) return { result: JSON.stringify({ ok: false, error: "falta el nombre del tablero" }), wrote: false };
      const crm = await createCrm(companyId, {
        name: String(args.name).trim(),
        description: asStr(args.description) ?? null,
        color: asStr(args.color) ?? "#6366f1",
      });
      for (const colName of cols) {
        await createColumn(companyId, crm.id, { name: colName });
      }
      return { result: JSON.stringify({ ok: true, crmId: crm.id, name: crm.name, columns: cols }), wrote: true };
    }

    case "crear_columna": {
      const column = await createColumn(companyId, String(args.crmId ?? ""), {
        name: String(args.name ?? "").trim(),
        color: asStr(args.color) ?? null,
      });
      return { result: JSON.stringify({ ok: true, columnId: column.id, name: column.name }), wrote: true };
    }

    case "crear_etiqueta": {
      const tag = await createTag(companyId, {
        name: String(args.name ?? "").trim(),
        color: asStr(args.color) ?? "#6366f1",
      });
      return { result: JSON.stringify({ ok: true, tagId: tag.id, name: tag.name }), wrote: true };
    }

    case "actualizar_crm": {
      const crmId = String(args.crmId ?? "");
      const current = await prisma.crm.findFirst({ where: { id: crmId, companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "tablero no encontrado" }), wrote: false };
      const crm = await updateCrm(companyId, crmId, {
        name: asStr(args.name) ?? current.name,
        description: args.description !== undefined ? asStr(args.description) ?? null : current.description,
        color: asStr(args.color) ?? current.color,
      });
      return { result: JSON.stringify({ ok: true, crm: { id: crm.id, name: crm.name } }), wrote: true };
    }

    case "eliminar_crm": {
      const crmId = String(args.crmId ?? "");
      const current = await prisma.crm.findFirst({ where: { id: crmId, companyId }, select: { name: true } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "tablero no encontrado" }), wrote: false };
      await deleteCrm(companyId, crmId);
      return { result: JSON.stringify({ ok: true, deleted: current.name }), wrote: true };
    }

    case "actualizar_columna": {
      const crmId = String(args.crmId ?? "");
      const columnId = String(args.columnId ?? "");
      const current = await prisma.crmColumn.findFirst({ where: { id: columnId, crmId, companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "columna no encontrada" }), wrote: false };
      const column = await updateColumn(companyId, crmId, columnId, {
        name: asStr(args.name) ?? current.name,
        color: args.color !== undefined ? asStr(args.color) ?? null : current.color,
      });
      return { result: JSON.stringify({ ok: true, column: { id: column.id, name: column.name } }), wrote: true };
    }

    case "eliminar_columna": {
      const crmId = String(args.crmId ?? "");
      const columnId = String(args.columnId ?? "");
      const current = await prisma.crmColumn.findFirst({ where: { id: columnId, crmId, companyId }, select: { name: true } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "columna no encontrada" }), wrote: false };
      await deleteColumn(companyId, crmId, columnId);
      return {
        result: JSON.stringify({ ok: true, deleted: current.name, nota: "Los clientes de esa columna volvieron al Inbox." }),
        wrote: true,
      };
    }

    case "reordenar_columnas": {
      const crmId = String(args.crmId ?? "");
      const columnIds = asStrList(args.columnIds) ?? [];
      if (!columnIds.length) return { result: JSON.stringify({ ok: false, error: "faltan los columnIds en orden" }), wrote: false };
      await reorderColumns(companyId, crmId, columnIds);
      return { result: JSON.stringify({ ok: true, orden: columnIds }), wrote: true };
    }

    case "actualizar_etiqueta": {
      const tagId = String(args.tagId ?? "");
      const current = await prisma.customerTag.findFirst({ where: { id: tagId, companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "etiqueta no encontrada" }), wrote: false };
      const tag = await updateTag(companyId, tagId, {
        name: asStr(args.name) ?? current.name,
        color: asStr(args.color) ?? current.color,
      });
      return { result: JSON.stringify({ ok: true, tag: { id: tag.id, name: tag.name, color: tag.color } }), wrote: true };
    }

    case "eliminar_etiqueta": {
      const tagId = String(args.tagId ?? "");
      const current = await prisma.customerTag.findFirst({ where: { id: tagId, companyId }, select: { name: true } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "etiqueta no encontrada" }), wrote: false };
      await deleteTag(companyId, tagId);
      return {
        result: JSON.stringify({ ok: true, deleted: current.name, nota: "La etiqueta se quitó de todos los clientes que la tenían." }),
        wrote: true,
      };
    }

    case "ver_respuestas_rapidas": {
      const [replies, categories] = await Promise.all([listQuickReplies(companyId), listCategories(companyId)]);
      const acciones = await describeQuickReplyActions(companyId, replies);
      return {
        result: JSON.stringify({
          respuestas: replies.map((r, i) => ({
            id: r.id,
            title: r.title,
            command: r.command,
            categoryId: r.categoryId,
            // Contenido COMPLETO (máx 10 por respuesta): sin esto el modelo no
            // puede auditar/editar sin riesgo de perder lo existente.
            mensajes: Array.isArray(r.messages) ? r.messages : [],
            // Acciones al enviar (CRM, etiquetas, entregado, producto) con nombres.
            acciones: acciones[i],
          })),
          categorias: categories,
          nota:
            "Para modificar una usa actualizar_respuesta_rapida {quickReplyId, data, reemplazarMensajes?}: los messages enviados se AGREGAN al final; reemplazarMensajes=true reescribe la secuencia completa (envía la versión final). Las acciones (tablero/columna del CRM, etiquetas a agregar/quitar, marcarEntregado, presentaProducto) se cambian con data.acciones por NOMBRES.",
        }),
        wrote: false,
      };
    }

    case "crear_respuesta_rapida": {
      const categoryId = await resolveQuickReplyCategory(companyId, asStr(args.category));
      let actions: Awaited<ReturnType<typeof resolveQuickReplyActions>> = null;
      if (args.acciones && typeof args.acciones === "object") {
        try {
          actions = await resolveQuickReplyActions(companyId, args.acciones as LooseData, null);
        } catch (err) {
          return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "acciones inválidas" }), wrote: false };
        }
      }
      const parsed = upsertQuickReplySchema.safeParse({
        title: String(args.title ?? "").trim(),
        command: asStr(args.command) ?? null,
        ...(categoryId ? { categoryId } : {}),
        messages: Array.isArray(args.messages) ? args.messages : [],
        ...(actions ? { actions } : {}),
      });
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      try {
        const created = await createQuickReply(companyId, parsed.data);
        const [acc] = await describeQuickReplyActions(companyId, [created]);
        return { result: JSON.stringify({ ok: true, quickReplyId: created.id, title: created.title, command: created.command, acciones: acc }), wrote: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo crear";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "actualizar_respuesta_rapida": {
      const quickReplyId = String(args.quickReplyId ?? "");
      const current = await prisma.quickReply.findFirst({ where: { id: quickReplyId, companyId } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "respuesta rápida no encontrada" }), wrote: false };
      const data = (args.data ?? {}) as LooseData;
      const categoryId =
        data.category !== undefined ? await resolveQuickReplyCategory(companyId, asStr(data.category)) : current.categoryId;
      let nextActions: unknown = current.actions ?? null;
      if (data.acciones !== undefined) {
        if (data.acciones === null) nextActions = null;
        else {
          try {
            nextActions = await resolveQuickReplyActions(companyId, data.acciones as LooseData, (current.actions ?? null) as Record<string, unknown> | null);
          } catch (err) {
            return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "acciones inválidas" }), wrote: false };
          }
        }
      }
      const parsed = upsertQuickReplySchema.safeParse({
        title: asStr(data.title) ?? current.title,
        command: data.command !== undefined ? asStr(data.command) ?? null : current.command,
        ...(categoryId ? { categoryId } : {}),
        // Aditivo por defecto: los mensajes nuevos se AGREGAN al final de la
        // secuencia; reemplazarMensajes=true la reescribe completa.
        messages: Array.isArray(data.messages)
          ? args.reemplazarMensajes === true
            ? data.messages
            : [...((current.messages as unknown[]) ?? []), ...data.messages]
          : (current.messages as unknown[]),
        ...(nextActions ? { actions: nextActions } : {}),
      });
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      try {
        const updated = await updateQuickReply(companyId, quickReplyId, parsed.data);
        const [acc] = await describeQuickReplyActions(companyId, [updated]);
        return { result: JSON.stringify({ ok: true, title: updated.title, command: updated.command, acciones: acc, nota: "Respuesta rápida actualizada (lo no enviado se conservó)." }), wrote: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo actualizar";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "eliminar_respuesta_rapida": {
      const quickReplyId = String(args.quickReplyId ?? "");
      const current = await prisma.quickReply.findFirst({ where: { id: quickReplyId, companyId }, select: { title: true } });
      if (!current) return { result: JSON.stringify({ ok: false, error: "respuesta rápida no encontrada" }), wrote: false };
      await deleteQuickReply(companyId, quickReplyId);
      return { result: JSON.stringify({ ok: true, deleted: current.title }), wrote: true };
    }

    case "gestionar_cliente_crm": {
      const phoneDigits = String(args.phone ?? "").replace(/\D/g, "");
      if (!phoneDigits) return { result: JSON.stringify({ ok: false, error: "falta el teléfono del cliente" }), wrote: false };
      const customer = await prisma.customer.findFirst({
        where: { companyId, phone: { contains: phoneDigits } },
        select: { id: true, name: true, phone: true },
      });
      if (!customer) {
        return { result: JSON.stringify({ ok: false, error: `no encontré un cliente con el teléfono ${phoneDigits}` }), wrote: false };
      }
      const addNames = asStrList(args.addTagNames) ?? [];
      const removeNames = asStrList(args.removeTagNames) ?? [];
      const tags = addNames.length || removeNames.length
        ? await prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } })
        : [];
      const idsByName = (names: string[]) =>
        names
          .map((n) => tags.find((t) => t.name.toLowerCase() === n.trim().toLowerCase())?.id)
          .filter((id): id is string => Boolean(id));
      const tagIds = idsByName(addNames);
      const removeTagIds = idsByName(removeNames);
      const missing = [...addNames, ...removeNames].filter(
        (n) => !tags.some((t) => t.name.toLowerCase() === n.trim().toLowerCase()),
      );
      await applyCrmAndTagActions(companyId, customer.id, {
        tagIds: tagIds.length ? tagIds : null,
        removeTagIds: removeTagIds.length ? removeTagIds : null,
        crmId: asStr(args.crmId) ?? null,
        crmColumnId: asStr(args.columnId) ?? null,
      });
      // Respuestas del chatbot de flujos (📝 en la tarjeta): por clave o todas ("*").
      const quitarVars = asStrList(args.quitarRespuestasFlujo) ?? [];
      let respuestasEliminadas: string[] | undefined;
      if (quitarVars.length) {
        const r = await removeCustomerFlowVars(companyId, customer.id, quitarVars.includes("*") ? null : quitarVars);
        respuestasEliminadas = r.removed;
      }
      const gruposCrm = (await waGroupsByCustomer(companyId, [customer.id])).get(customer.id) ?? [];
      return {
        result: JSON.stringify({
          ok: true,
          customer: customer.name ?? customer.phone,
          ...(gruposCrm.length ? { gruposWhatsapp: gruposCrm.map((g) => ({ grupo: g.name, estado: g.status })) } : {}),
          ...(respuestasEliminadas ? { respuestasEliminadas } : {}),
          ...(missing.length ? { aviso: `Etiquetas inexistentes ignoradas: ${missing.join(", ")} (créalas con crear_etiqueta si hacen falta)` } : {}),
        }),
        wrote: true,
      };
    }

    case "configurar_chat_web": {
      const data = (args.data ?? {}) as LooseData;
      // Dominios: unión con los existentes por defecto; reemplazarDominios=true
      // toma la lista enviada como la final (así se quita un dominio).
      let allowedOrigins: string[] | undefined;
      if (data.allowedOrigins !== undefined) {
        const inc = asStrList(data.allowedOrigins) ?? [];
        if (args.reemplazarDominios === true) {
          allowedOrigins = inc;
        } else {
          const currentWc = await prisma.webchatConfig.findUnique({ where: { companyId }, select: { allowedOrigins: true } });
          const cur = Array.isArray(currentWc?.allowedOrigins) ? (currentWc.allowedOrigins as string[]) : [];
          allowedOrigins = mergeStrList(cur, inc);
        }
      }
      const updated = await updateWebchatConfig(companyId, {
        ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
        ...(data.welcomeMessage !== undefined ? { welcomeMessage: String(data.welcomeMessage ?? "") } : {}),
        ...(data.accentColor !== undefined ? { accentColor: String(data.accentColor ?? "") } : {}),
        ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
      });
      return {
        result: JSON.stringify({
          ok: true,
          chatWeb: { enabled: updated.enabled, welcomeMessage: updated.welcomeMessage, accentColor: updated.accentColor },
          nota: "Chat web actualizado (el token del widget no cambió).",
        }),
        wrote: true,
      };
    }

    case "ver_tienda": {
      const cfg = await getStorefrontConfig(companyId);
      const limit = Math.min(Math.max(Number(args.pedidos) || 10, 1), 50);
      const [orders, review, metricas30d, correos] = await Promise.all([
        listStoreOrders(companyId, 1, limit),
        listStoreOrders(companyId, 1, 20, "EN_REVISION"),
        storeMetrics(companyId, { days: Number(args.dias) || 30, from: asStr(args.desde) ?? undefined, to: asStr(args.hasta) ?? undefined, productId: asStr(args.productId) ?? null }).catch(() => null),
        listStoreEmails(companyId, undefined, 10).catch(() => null),
      ]);
      return {
        result: JSON.stringify({
          activa: cfg.enabled,
          url: cfg.status.url,
          lista: cfg.status.lista,
          tipo: cfg.status.kind,
          tiendaFisicaDisponible: cfg.status.fisicaDisponible,
          checklist: {
            slugValido: cfg.status.slugValido,
            slugProblema: cfg.status.slugProblema,
            moduloTienda: cfg.status.moduloTienda,
            moduloMercadoPago: cfg.status.moduloMp,
            mercadoPagoConfigurado: cfg.status.mpConfigurado,
            yapePlinDisponible: cfg.status.pagosManuales,
            yapePlinHabilitadoEnTienda: cfg.status.manualHabilitado,
            metodosManuales: cfg.status.metodosManuales,
            productosElegibles: cfg.status.productosElegibles,
            productosSinEntregaPorCorreo: cfg.status.productosSinCorreo,
            ...(cfg.status.kind === "PHYSICAL"
              ? { envio: cfg.status.envio, productosSinFoto: cfg.status.productosSinFoto, productosSinPrecioSimple: cfg.status.productosSinPrecioSimple }
              : {}),
          },
          config: {
            title: cfg.title, tagline: cfg.tagline, accentColor: cfg.accentColor, logoUrl: cfg.logoUrl, whatsappNumber: cfg.whatsappNumber, productIds: cfg.productIds, manualPaymentsEnabled: cfg.manualPaymentsEnabled,
            portada: { heroSlides: cfg.heroSlides, carouselAutoplay: cfg.carouselAutoplay, carouselIntervalSec: cfg.carouselIntervalSec, showOldPrice: cfg.showOldPrice, trustItems: cfg.trustItems, faqs: cfg.faqs, footerTagline: cfg.footerTagline },
            productOverrides: cfg.productOverrides,
            buscadores: await storeSongSearchView(companyId, cfg.productOverrides, cfg.status.productosElegibles),
            ventas: { announcement: cfg.announcement, volumePricing: cfg.volumePricing, salesSettings: cfg.salesSettings },
            ...(cfg.status.fisicaDisponible ? { physical: cfg.physical } : {}),
          },
          metricas: metricas30d,
          correos: correos ? { ...correos.stats, recientes: correos.items.map((m) => ({ tipo: m.kind, para: m.email, asunto: m.subject, estado: m.status, enviaEl: m.sendAt })) } : null,
          correosAutomaticos: cfg.emailReminders,
          pedidosEnRevision: review.items.map((o) => ({
            id: o.id,
            fecha: o.createdAt,
            producto: o.productName,
            comprador: o.name,
            email: o.email,
            monto: o.amountText,
            ...(o.kind === "PHYSICAL" ? { total: o.totalText, entrega: o.entrega, whatsapp: o.phone } : {}),
            nombrePagador: o.payerName,
            comprobanteUrl: o.receiptMediaUrl,
            lecturaVision: o.comprobante,
            reintentosAutomaticos: o.recheckAttempts,
          })),
          pedidosRecientes: { total: orders.total, items: orders.items.map((o) => ({ id: o.id, fecha: o.createdAt, producto: o.productName, comprador: o.name, email: o.email, whatsapp: o.phone, monto: o.amountText, metodo: o.paymentMethod === "MANUAL" ? "Yape/Plin" : o.paymentMethod === "CONTRA_ENTREGA" ? "Contra entrega" : "Mercado Pago", estado: o.status, motivo: o.failureReason, ...(o.kind === "PHYSICAL" ? { total: o.totalText, entrega: o.entrega, pedido: o.pedido } : {}) })) },
          nota:
            cfg.status.kind === "PHYSICAL"
              ? "TIENDA FÍSICA: cada compra crea un pedido real en Pedidos (campo `pedido`: código, estado, pagado y saldo) y desde ahí se gestiona con listar_pedidos / actualizar_pedido / registrar_pago_pedido. `monto` = lo que se paga en la web (total o adelanto); `total` = total del pedido. PAGADO = pago en línea confirmado; CONFIRMADO = contra entrega, sin pago en línea; PENDIENTE = checkout sin pagar, aún no existe en Pedidos. EN_REVISION = el comprador subió su comprobante Yape/Plin y no hubo validación automática: el dueño lo revisa (aprobar_pedido_tienda / rechazar_pedido_tienda). Un producto se vende en la tienda si es físico, está activo y en catálogo, y tiene precio simple y foto."
              : "Los pedidos ENTREGADOS son ventas reales (comprobante aprobado, canal 'tienda web'). EN_REVISION = el comprador subió su comprobante Yape/Plin y no hubo validación automática: el dueño lo revisa (aprobar_pedido_tienda / rechazar_pedido_tienda). Un producto solo se vende en la tienda si es digital, está en catálogo y tiene entrega por correo activa.",
        }),
        wrote: false,
      };
    }

    case "listar_campanas_correo": {
      return { result: JSON.stringify({ campanas: await listEmailCampaigns(companyId) }), wrote: false };
    }

    case "previsualizar_audiencia_correo": {
      return { result: JSON.stringify(await previewEmailAudience(companyId, args.audience)), wrote: false };
    }

    case "crear_campana_correo": {
      const name = asStr(args.name) ?? "";
      const subject = asStr(args.subject) ?? "";
      const body = asStr(args.body) ?? "";
      if (!name || !subject || !body) return { result: JSON.stringify({ ok: false, error: "faltan name/subject/body" }), wrote: false };
      const c = await createEmailCampaign(companyId, { name, subject, body, ctaLabel: asStr(args.ctaLabel) ?? null, ctaUrl: asStr(args.ctaUrl) ?? null, couponCode: asStr(args.couponCode) ?? null, audience: args.audience ?? { source: "buyers" } });
      if (args.enviar === true) {
        const started = await startEmailCampaign(companyId, c.id, { scheduledAt: asStr(args.scheduledAt) ?? null });
        return { result: JSON.stringify({ ok: true, campana: started, nota: started.status === "SCHEDULED" ? "Programada." : "Enviándose (ritmo controlado)." }), wrote: true };
      }
      return { result: JSON.stringify({ ok: true, campana: c, nota: "Quedó en BORRADOR: el dueño la revisa y envía desde Tienda web → Correos → Promociones (o vuelve a llamar con enviar=true)." }), wrote: true };
    }

    case "enviar_prueba_campana_correo": {
      const id = asStr(args.campaignId) ?? "";
      const to = asStr(args.to) ?? "";
      if (!id || !to) return { result: JSON.stringify({ ok: false, error: "faltan campaignId/to" }), wrote: false };
      return { result: JSON.stringify(await sendEmailCampaignTest(companyId, id, to)), wrote: true };
    }

    case "ver_links_compra": {
      const dias = Math.min(365, Math.max(1, Math.round(Number(args.dias) || 7)));
      const range = await rangeOf(companyId, { days: dias });
      const [links, plantillas, resultados, cfg, recuperacion] = await Promise.all([
        listStoreLinks(companyId, { take: 30 }),
        listLinkTemplates(companyId),
        storeLinkMetrics(companyId, range.from, range.to),
        prisma.storefrontConfig.findUnique({ where: { companyId }, select: { whatsappRecovery: true, enabled: true } }),
        webCartRecoveryMetrics(companyId, range.from, range.to),
      ]);
      return {
        result: JSON.stringify({
          tiendaPublicada: cfg?.enabled === true,
          links: links.items.map((l) => ({ id: l.id, url: l.url, tipo: l.kind, producto: l.productName, descuento: l.discountType === "NONE" ? null : { tipo: l.discountType, valor: l.discountValue }, vence: l.expiresAt, usos: l.uses, maxUsos: l.maxUses, abierto: l.opens, estado: l.state, origen: l.originLabel, cliente: l.customer ? { nombre: l.customer.name, phone: l.customer.phone } : null })),
          totalLinks: links.total,
          plantillas: plantillas.map((t) => ({ codigo: t.code, variable: t.variable, producto: t.productName, descuento: t.discountType === "NONE" ? null : { tipo: t.discountType, valor: t.discountValue }, horas: t.hours, origen: t.originLabel, activa: t.active })),
          resultados: { dias, totales: resultados.totals, porOrigen: resultados.rows.map((r) => ({ origen: r.originLabel, tipo: r.kind, generados: r.generated, abiertos: r.opened, pagosIniciados: r.started, compras: r.purchases, monto: r.revenue })) },
          recuperacionCarrito: { configuracion: sanitizeWhatsappRecovery(cfg?.whatsappRecovery), resultados: recuperacion },
        }),
        wrote: false,
      };
    }

    case "crear_link_compra": {
      try {
        const product = await findProductByRef(companyId, args.producto);
        if (!product) return { result: JSON.stringify({ ok: false, error: `no encontré el producto «${String(args.producto ?? "")}»` }), wrote: false };
        const personal = String(args.tipo) !== "general";
        const customer = personal ? await findCustomerRef(companyId, args.phone) : null;
        if (!(await publicStoreUrlIfLive(companyId))) return { result: JSON.stringify({ ok: false, error: "la tienda web no está publicada: actívala en Tienda web antes de crear links" }), wrote: false };
        const horas = Number(args.horas);
        const link = await createStoreLinkForPanel(companyId, {
          kind: personal ? "PERSONAL" : "GENERAL",
          productId: product.id,
          discountType: LINK_DISCOUNT_ES[String(args.descuentoTipo ?? "ninguno")] ?? "NONE",
          discountValue: Number(args.descuentoValor) || null,
          hours: Number.isFinite(horas) && horas > 0 ? horas : personal ? 48 : null,
          maxUses: Number(args.maxUsos) || null,
          customerId: customer?.id ?? null,
          origin: String(args.origen ?? (personal ? "asesor" : "otro")),
          createdBy: "copiloto",
        });
        return {
          result: JSON.stringify({
            ok: true,
            url: link.url,
            id: link.id,
            tipo: link.kind,
            producto: link.productName,
            vence: link.expiresAt,
            maxUsos: link.maxUses,
            origen: link.originLabel,
            nota: personal
              ? "Link personal creado (un solo uso). Para que le llegue al cliente, envíaselo con enviar_mensaje_cliente si el dueño lo pide."
              : "Link general creado: se puede compartir en un grupo, anuncio o red. No lleva datos de ningún cliente.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo crear el link" }), wrote: false };
      }
    }

    case "desactivar_link_compra": {
      try {
        const r = await setStoreLinkActive(companyId, String(args.id ?? ""), args.activo === true);
        return { result: JSON.stringify({ ok: true, activo: r.active }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo actualizar el link" }), wrote: false };
      }
    }

    case "guardar_plantilla_link": {
      try {
        const codigo = normalizeTemplateCode(args.codigo);
        const existing = (await listLinkTemplates(companyId)).find((t) => t.code === codigo);
        if (args.eliminar === true) {
          if (!existing) return { result: JSON.stringify({ ok: false, error: `no existe la plantilla «${codigo}»` }), wrote: false };
          await deleteLinkTemplate(companyId, existing.id);
          return { result: JSON.stringify({ ok: true, eliminada: codigo }), wrote: true };
        }
        const product = args.producto ? await findProductByRef(companyId, args.producto) : null;
        if (args.producto && !product) return { result: JSON.stringify({ ok: false, error: `no encontré el producto «${String(args.producto)}»` }), wrote: false };
        if (!existing && !product) return { result: JSON.stringify({ ok: false, error: "indica el producto de la plantilla" }), wrote: false };
        const t = await saveLinkTemplate(
          companyId,
          {
            code: codigo,
            productId: product?.id ?? existing!.productId,
            discountType: args.descuentoTipo !== undefined ? (LINK_DISCOUNT_ES[String(args.descuentoTipo)] ?? "NONE") : existing?.discountType,
            discountValue: args.descuentoValor !== undefined ? Number(args.descuentoValor) || null : existing?.discountValue,
            hours: args.horas !== undefined ? Number(args.horas) : existing?.hours,
            origin: args.origen !== undefined ? String(args.origen) : existing?.origin,
          },
          existing?.id ?? null,
        );
        return { result: JSON.stringify({ ok: true, plantilla: { codigo: t.code, variable: t.variable, producto: t.productName, descuento: t.discountType === "NONE" ? null : { tipo: t.discountType, valor: t.discountValue }, horas: t.hours, origen: t.originLabel }, nota: `Pega ${t.variable} en el mensaje donde quieras el link; cada cliente recibe el suyo.` }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo guardar la plantilla" }), wrote: false };
      }
    }

    case "configurar_recuperacion_carrito": {
      const patch: Record<string, unknown> = {};
      if (typeof args.activar === "boolean") patch.enabled = args.activar;
      if (args.minutos !== undefined) patch.delayMinutes = args.minutos;
      if (typeof args.mensaje === "string") patch.message = args.mensaje;
      if (args.topeDiario !== undefined) patch.dailyCap = args.topeDiario;
      const second: Record<string, unknown> = {};
      if (typeof args.segundoActivar === "boolean") second.enabled = args.segundoActivar;
      if (args.segundoHoras !== undefined) second.delayHours = args.segundoHoras;
      if (typeof args.segundoMensaje === "string") second.message = args.segundoMensaje;
      if (Object.keys(second).length) patch.second = second;
      if (!Object.keys(patch).length) {
        const cur = await prisma.storefrontConfig.findUnique({ where: { companyId }, select: { whatsappRecovery: true } });
        return { result: JSON.stringify({ configuracion: sanitizeWhatsappRecovery(cur?.whatsappRecovery), variables: ["{nombre}", "{producto}", "{precio}", "{link_oferta}"] }), wrote: false };
      }
      const cfg = await saveWhatsappRecovery(companyId, patch);
      return { result: JSON.stringify({ ok: true, configuracion: cfg }), wrote: true };
    }

    case "ver_cupones": {
      return { result: JSON.stringify({ cupones: await listCoupons(companyId) }), wrote: false };
    }

    case "crear_cupon": {
      const type = args.type === "FIXED" ? "FIXED" : "PERCENT";
      const value = Number(args.value);
      if (!asStr(args.code) || !Number.isFinite(value)) return { result: JSON.stringify({ ok: false, error: "faltan code/value" }), wrote: false };
      const c = await createCoupon(companyId, {
        code: asStr(args.code)!,
        type,
        value,
        productIds: asStrList(args.productIds) ?? [],
        maxUses: typeof args.maxUses === "number" ? args.maxUses : null,
        expiresAt: asStr(args.expiresAt) ?? null,
      });
      return { result: JSON.stringify({ ok: true, cupon: c, nota: "El comprador escribe el código en el checkout de la tienda web." }), wrote: true };
    }

    case "editar_cupon": {
      const id = asStr(args.couponId) ?? "";
      if (!id) return { result: JSON.stringify({ ok: false, error: "falta couponId" }), wrote: false };
      const c = await updateCoupon(companyId, id, {
        ...(args.maxUses !== undefined ? { maxUses: typeof args.maxUses === "number" ? args.maxUses : null } : {}),
        ...(args.expiresAt !== undefined ? { expiresAt: asStr(args.expiresAt) ?? null } : {}),
        ...(args.productIds !== undefined ? { productIds: asStrList(args.productIds) ?? [] } : {}),
        ...(typeof args.active === "boolean" ? { active: args.active } : {}),
      });
      return { result: JSON.stringify({ ok: true, cupon: c }), wrote: true };
    }

    case "desactivar_cupon": {
      const id = asStr(args.couponId) ?? "";
      if (!id) return { result: JSON.stringify({ ok: false, error: "falta couponId" }), wrote: false };
      const c = await updateCoupon(companyId, id, { active: typeof args.active === "boolean" ? args.active : false });
      return { result: JSON.stringify({ ok: true, cupon: c }), wrote: true };
    }

    case "aprobar_pedido_tienda": {
      const orderId = asStr(args.orderId) ?? "";
      if (!orderId) return { result: JSON.stringify({ ok: false, error: "falta orderId" }), wrote: false };
      const o = await approveStoreOrder(companyId, orderId, { note: asStr(args.nota) ?? null });
      // Tienda física: no hay entrega digital; la aprobación crea el pedido real con lo pagado.
      if (o.kind === "PHYSICAL") {
        return {
          result: JSON.stringify({
            ok: true,
            estado: o.status,
            producto: o.productName,
            comprador: o.name,
            whatsapp: o.phone,
            monto: o.amountText,
            total: o.totalText,
            entrega: o.entrega,
            pedido: o.pedido,
            motivo: o.failureReason,
            nota: o.pedido
              ? `Pago aprobado: el pedido ${o.pedido.codigo} quedó en Pedidos con lo pagado acreditado (mira \`pedido.saldo\` para saber si queda saldo). Se sigue con listar_pedidos / actualizar_pedido / registrar_pago_pedido.`
              : "Pago aprobado, pero el pedido todavía no aparece en Pedidos; revisa el motivo y vuelve a consultar ver_tienda.",
          }),
          wrote: true,
        };
      }
      return {
        result: JSON.stringify({ ok: true, estado: o.status, producto: o.productName, comprador: o.name, email: o.email, monto: o.amountText, motivo: o.failureReason, nota: o.status === "ENTREGADO" ? "Pago aprobado y acceso enviado por correo." : "Pago aprobado pero la entrega falló; revisa el motivo y reenvía desde la ficha del cliente." }),
        wrote: true,
      };
    }

    case "eliminar_pedido_tienda": {
      const orderId = asStr(args.orderId) ?? "";
      if (!orderId) return { result: JSON.stringify({ ok: false, error: "falta orderId" }), wrote: false };
      try {
        return { result: JSON.stringify(await deleteStoreOrder(companyId, orderId)), wrote: true };
      } catch (err) {
        // Con pedido real no se borra: se cancela desde Pedidos.
        const code = err instanceof AppError && err.statusCode === 409 ? await realOrderCodeOf(companyId, orderId) : null;
        if (!code) throw err;
        return {
          result: JSON.stringify({
            ok: false,
            error: (err as AppError).message,
            pedido: code,
            siguientePaso: `Este pedido de tienda ya es el pedido ${code} en Pedidos: para anularlo usa actualizar_pedido {codigo: "${code}", estado: "CANCELADO"} tras confirmación.`,
          }),
          wrote: false,
        };
      }
    }

    case "rechazar_pedido_tienda": {
      const orderId = asStr(args.orderId) ?? "";
      if (!orderId) return { result: JSON.stringify({ ok: false, error: "falta orderId" }), wrote: false };
      try {
        const o = await rejectStoreOrder(companyId, orderId, { reason: asStr(args.motivo) ?? null });
        return { result: JSON.stringify({ ok: true, estado: o.status, motivo: o.failureReason }), wrote: true };
      } catch (err) {
        // Con pedido real no se rechaza aquí: se cancela desde Pedidos.
        const code = err instanceof AppError && err.statusCode === 409 ? await realOrderCodeOf(companyId, orderId) : null;
        if (!code) throw err;
        return {
          result: JSON.stringify({
            ok: false,
            error: (err as AppError).message,
            pedido: code,
            siguientePaso: `Este pedido de tienda ya es el pedido ${code} en Pedidos: para anularlo usa actualizar_pedido {codigo: "${code}", estado: "CANCELADO"} tras confirmación.`,
          }),
          wrote: false,
        };
      }
    }

    case "configurar_tienda": {
      const data = (args.data ?? {}) as LooseData;
      // La tienda de productos físicos solo existe en el rubro comercial: fuera de él se ignora.
      const avisos: string[] = [];
      let physicalPatch: unknown;
      if (data.physical !== undefined) {
        const co = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } });
        if (co?.vertical === "PHYSICAL_GOODS") physicalPatch = data.physical;
        else avisos.push("`physical` se ignoró: la tienda de productos físicos solo existe en el rubro comercial.");
      }
      // «Reindexar ahora» del buscador de canciones de un producto.
      let indiceBuscador: unknown;
      const reindexId = asStr(args.reindexarBuscador);
      if (reindexId) {
        try {
          indiceBuscador = { productId: reindexId, ...(await songIndexOfProduct(companyId, reindexId, true)), nota: "Reindexado en marcha (segundo plano): vuelve a mirar el estado con ver_tienda en un minuto." };
        } catch (err) {
          return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo reindexar" }), wrote: false };
        }
        if (!Object.keys(data).length) return { result: JSON.stringify({ ok: true, indiceBuscador }), wrote: false };
      }
      // Campos que esta herramienta no conoce: se avisan en vez de perderse en silencio.
      const desconocidos = Object.keys(data).filter((k) => !STORE_CONFIG_KEYS.includes(k));
      if (desconocidos.length) avisos.push(`Campos que NO se guardaron porque no existen en la tienda: ${desconocidos.join(", ")}.`);
      const parsed = updateStorefrontConfigSchema.safeParse({
        ...(typeof data.enabled === "boolean" ? { enabled: data.enabled } : {}),
        ...(data.title !== undefined ? { title: asStr(data.title) } : {}),
        ...(data.tagline !== undefined ? { tagline: asStr(data.tagline) } : {}),
        ...(data.accentColor !== undefined ? { accentColor: asStr(data.accentColor) } : {}),
        ...(data.logoUrl !== undefined ? { logoUrl: asStr(data.logoUrl) ?? null } : {}),
        ...(data.whatsappNumber !== undefined ? { whatsappNumber: asStr(data.whatsappNumber) } : {}),
        ...(data.productIds !== undefined ? { productIds: asStrList(data.productIds) ?? [] } : {}),
        ...(typeof data.manualPaymentsEnabled === "boolean" ? { manualPaymentsEnabled: data.manualPaymentsEnabled } : {}),
        ...(data.heroSlides !== undefined ? { heroSlides: data.heroSlides } : {}),
        ...(typeof data.carouselAutoplay === "boolean" ? { carouselAutoplay: data.carouselAutoplay } : {}),
        ...(data.carouselIntervalSec !== undefined ? { carouselIntervalSec: data.carouselIntervalSec } : {}),
        ...(typeof data.showOldPrice === "boolean" ? { showOldPrice: data.showOldPrice } : {}),
        ...(data.trustItems !== undefined ? { trustItems: data.trustItems } : {}),
        ...(data.faqs !== undefined ? { faqs: data.faqs } : {}),
        ...(data.footerTagline !== undefined ? { footerTagline: asStr(data.footerTagline) ?? null } : {}),
        ...(data.productOverrides !== undefined ? { productOverrides: data.productOverrides } : {}),
        ...(data.emailReminders !== undefined ? { emailReminders: data.emailReminders } : {}),
        ...(data.announcement !== undefined ? { announcement: data.announcement } : {}),
        ...(data.volumePricing !== undefined ? { volumePricing: data.volumePricing } : {}),
        ...(data.salesSettings !== undefined ? { salesSettings: data.salesSettings } : {}),
        ...(physicalPatch !== undefined ? { physical: physicalPatch } : {}),
      });
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      const cfg = await updateStorefrontConfig(companyId, parsed.data);
      const st = cfg.status;
      avisos.push(...droppedOverrideFields(data.productOverrides, parsed.data.productOverrides, cfg.productOverrides));
      const sinPagos = "Sin cobro disponible: conecta Mercado Pago en Integraciones (token solo desde el panel) y habilítalo para la tienda (configurar_pagos {mpStoreEnabled:true}), o configura métodos Yape/Plin en Pagos (configurar_pagos) con manualPaymentsEnabled=true.";
      let pendientes: Record<string, string>;
      if (st.kind === "PHYSICAL") {
        const envio = st.envio;
        const fuera = (envio?.tiposEntrega ?? []).filter((t) => !t.enWeb).map((t) => `${t.label}: ${t.motivo}`);
        const hayEntregas = Boolean(envio?.entregasEnWeb.length);
        const todosSinFoto = st.productosElegibles.length > 0 && st.productosSinFoto.length >= st.productosElegibles.length;
        pendientes = {
          ...(st.slugProblema ? { slug: st.slugProblema } : {}),
          ...(envio?.enviosEncendido ? {} : { envios: "«Envíos» está apagado: enciéndelo con configurar_envios (tipos de entrega, costos y cobro); el checkout de la tienda sale de ahí." }),
          ...(envio?.enviosEncendido && !hayEntregas
            ? { entregas: `Ningún tipo de entrega sale en la web. ${fuera.length ? fuera.join("; ") : "Enciende al menos uno en configurar_envios"}.` }
            : {}),
          // Sin cobro en línea la tienda solo puede publicar entregas contra entrega.
          ...(!st.pagosListos && !hayEntregas ? { pagos: sinPagos } : {}),
          ...(st.productosElegibles.length
            ? todosSinFoto
              ? { productos: "Ningún producto tiene foto: agrega al menos una (adjuntar_foto_producto) para que la tienda tenga qué mostrar." }
              : {}
            : { productos: "Ningún producto físico elegible: deben estar activos, en catálogo y con precio simple (sin planes ni opciones con recargo)." }),
        };
        if (hayEntregas && fuera.length) avisos.push(`Tipos de entrega que no salen en la web: ${fuera.join("; ")}.`);
        if (!st.pagosListos && hayEntregas) avisos.push("Sin cobro en línea (Mercado Pago o Yape/Plin): en la web solo salen las entregas contra entrega.");
        if (!todosSinFoto && st.productosSinFoto.length) avisos.push(`Productos sin foto: ${st.productosSinFoto.map((p) => p.name).join(", ")}.`);
        if (st.productosSinPrecioSimple.length) avisos.push(`Productos físicos que no entran por no tener precio simple: ${st.productosSinPrecioSimple.map((p) => p.name).join(", ")}.`);
      } else {
        pendientes = {
          ...(st.slugProblema ? { slug: st.slugProblema } : {}),
          ...(st.pagosListos ? {} : { pagos: sinPagos }),
          ...(st.productosElegibles.length ? {} : { productos: "Ningún producto elegible: activa la entrega por correo en los productos digitales." }),
        };
      }
      return {
        result: JSON.stringify({
          ok: true,
          activa: cfg.enabled,
          tipo: st.kind,
          url: st.url,
          lista: st.lista,
          pendientes,
          ...(avisos.length ? { avisos } : {}),
          ...(indiceBuscador ? { indiceBuscador } : {}),
          nota: st.lista ? "Tienda lista para vender." : "Tienda guardada; revisa los pendientes antes de compartir la URL.",
        }),
        wrote: true,
      };
    }

    case "configurar_recordatorios": {
      const data = (args.data ?? {}) as LooseData;
      const current = await prisma.agentConfig.findUnique({ where: { companyId }, select: { followupConfig: true } });
      const merged = {
        ...((current?.followupConfig ?? {}) as Record<string, unknown>),
        ...(data.abandonedCart !== undefined ? { abandonedCart: data.abandonedCart } : {}),
        ...(data.leftOnRead !== undefined ? { leftOnRead: data.leftOnRead } : {}),
        ...(data.quietHours !== undefined
          ? {
              // Fusión parcial: permite cambiar solo spreadMinutes sin repetir start/end.
              quietHours: {
                ...(((current?.followupConfig as { quietHours?: Record<string, unknown> } | null)?.quietHours) ?? {}),
                ...(data.quietHours as Record<string, unknown>),
              },
            }
          : {}),
        ...(data.pacing !== undefined ? { pacing: data.pacing } : {}),
        // Seguimiento inteligente: fusión campo por campo (permite cambiar solo el tope o solo el interruptor).
        ...(["resume", "postpone", "aiReview"] as const).reduce<Record<string, unknown>>((acc, key) => {
          if (data[key] === undefined) return acc;
          const cur = ((current?.followupConfig as Record<string, unknown> | null)?.[key] ?? {}) as Record<string, unknown>;
          acc[key] = data[key] && typeof data[key] === "object" ? { ...cur, ...(data[key] as Record<string, unknown>) } : data[key];
          return acc;
        }, {}),
      };
      const parsed = followupConfigSchema.safeParse(merged);
      if (!parsed.success) {
        return { result: JSON.stringify({ ok: false, error: `datos inválidos: ${zodErrorsText(parsed.error)}` }), wrote: false };
      }
      await updateAgentReminders(companyId, (parsed.data ?? null) as Record<string, unknown> | null);
      const smartTouched = data.resume !== undefined || data.postpone !== undefined || data.aiReview !== undefined;
      const smartNow = normalizeSmartFollowup(parsed.data);
      return {
        result: JSON.stringify({
          ok: true,
          nota: "Recordatorios actualizados (lo no enviado se conservó).",
          ...(smartTouched
            ? {
                seguimientoInteligente: describeSmartFollowup(smartNow),
                ...(data.postpone !== undefined && smartNow.postpone.enabled
                  ? { siguientePaso: "Propón al dueño la línea para el prompt del agente que diga CUÁNDO posponer (configurar_agente): sin ella el agente tiene la herramienta pero no la regla del negocio." }
                  : {}),
              }
            : {}),
        }),
        wrote: true,
      };
    }

    // ---------------------- ANÁLISIS (solo lectura) ----------------------
    case "ver_metricas": {
      const stats = await getDashboardStats({
        companyId,
        period: asStr(args.periodo),
        from: /^\d{4}-\d{2}-\d{2}$/.test(asStr(args.desde) ?? "") ? asStr(args.desde) : undefined,
        to: /^\d{4}-\d{2}-\d{2}$/.test(asStr(args.hasta) ?? "") ? asStr(args.hasta) : undefined,
        productId: asStr(args.productId),
      });
      return {
        result: JSON.stringify({
          rango: stats.range,
          moneda: stats.currency,
          kpis: stats.kpis,
          embudo: stats.funnel,
          topProductos: stats.topProducts,
          metodosPago: stats.paymentMethods,
          resumenAnuncios: stats.adSummary,
          rendimientoPorAnuncio: stats.adPerformance,
          notaAnuncios:
            "Para responder «¿los que escribieron hoy/esta semana compraron?» usa resumenAnuncios y, por anuncio, rendimientoPorAnuncio: leads = personas que ESCRIBIERON en el periodo; buyers = cuántas de ellas ya compraron; pendingLeads = las que aún no compran. Lo COBRADO en el periodo (sales/revenue) se separa en salesFromPeriodLeads/revenueFromPeriodLeads (de quienes escribieron EN el periodo) y salesFromEarlierLeads/revenueFromEarlierLeads (de quienes escribieron ANTES y pagaron ahora): por eso un anuncio puede tener 0 compraron y 2 ventas, y NO es un error. revenuePerLead = cobrado a los leads del periodo ÷ leads (compáralo con lo que el dueño paga por lead en Meta; FlowApp NO recibe el gasto de Meta, así que no hay costo por lead ni retorno). avgHoursToBuy = horas promedio entre escribir y la primera compra. resumenAnuncios trae además leads {value, prev}, avgTicket, adsShareOfSales (% de las ventas del periodo que vienen de anuncios), bestAd (mayor conversión con al menos 3 leads; si ninguno llega, el de más compradores) y adsWithoutSales. Explícalo en frases simples, primero «escribieron / compraron» y luego «cobrado: de los del periodo / de antes». En el panel está en Dashboard → Por anuncio, y cada anuncio abre la lista de personas con enlace al chat.",
          serie: stats.series,
          pedidosPorEstado: stats.ordersByStatus,
          nota: "Cada KPI trae {value, prev} = periodo actual vs anterior (rango.prevFrom–prevTo; «esta semana» se compara con los mismos días de la semana pasada). VENTA = comprobante aprobado, o UN pedido con montos contado una vez con su total (adelanto + saldo no son dos ventas; contraentrega cuenta al confirmarse). conversionRate = % de los CONTACTOS NUEVOS del periodo que ya compraron (cohorte, nunca pasa de 100; su variación se lee en puntos); convertedLeads = cuántos son; embudo.sales = ese mismo número. rendimientoPorAnuncio agrupa por anuncio de Meta: leads = personas que escribieron desde ese anuncio en el periodo; returningLeads = cuántas ya eran contactos antes del periodo; buyers = cuántos de esos leads ya compraron después de escribir; conversionRate = buyers/leads; sales/revenue = ventas DEL PERIODO atribuidas al anuncio vigente al vender (pueden venir de leads de días anteriores, por eso sales puede ser mayor que buyers). adSourceId null = sin anuncio; 'storefront' = tienda web; 'unlinked' = pagos aprobados sin cliente asociado (se corrigen asociando el comprobante).",
        }),
        wrote: false,
      };
    }

    case "listar_ventas":
    case "listar_comprobantes": {
      const isVentas = name === "listar_ventas";
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
      const receipts = await listReceipts(companyId, {
        status: isVentas ? "APROBADO" : (asStr(args.estado) as never) ?? "PENDIENTE",
        from: asStr(args.desde),
        to: asStr(args.hasta),
      });
      // Línea de WhatsApp de cada pago (el chat donde se compró). Solo con varias líneas.
      const lineOfReceipt = await lineLabeler(companyId);
      const lineaDe = (r: { chatLine?: { channel: string; lineId: string | null } | null }): string | undefined =>
        lineOfReceipt && r.chatLine && r.chatLine.channel !== "web" ? lineOfReceipt(r.chatLine.channel, r.chatLine.lineId) : undefined;
      const rows = receipts.slice(0, limit).map((r) => ({
        id: r.id,
        linea: lineaDe(r),
        fecha: r.occurredAt ?? r.validatedAt ?? r.createdAt,
        monto: r.amountPaid ?? r.amountExpected,
        moneda: r.currency,
        metodo: r.paymentSource,
        estado: r.status,
        // Cómo se aprobó: AUTO, MANUAL (panel) o MCP (Copiloto). En lo antiguo, el modo que hubiera.
        validacion: (r as { approvedVia?: string | null }).approvedVia ?? r.validationMode,
        validadoEn: r.validatedAt ?? null,
        producto: r.product?.name ?? null,
        // El monto es el de la oferta posventa del chat y no el del producto guardado.
        productoSugerido: r.productHint ? { producto: r.productHint.name, precio: r.productHint.price, motivo: "el monto coincide con la oferta que recibió tras su compra, no con el producto guardado" } : undefined,
        planes: ((r as { metadata?: { plans?: unknown } }).metadata?.plans as unknown) ?? undefined,
        cliente: { nombre: r.customer?.name ?? r.payerName ?? null, phone: r.customer?.phone ?? r.payerPhone ?? null },
        pedidosPosibles: undefined as unknown,
        posiblesPedidosWeb: undefined as unknown,
      }));
      // Comprobantes por aprobar: a qué pedido iría el pago (solo si el cliente tiene pedidos con cobro).
      if (!isVentas) {
        const pending = receipts.slice(0, Math.min(limit, 15));
        await Promise.all(
          pending.map(async (r, i) => {
            const customerId = (r as { customerId?: string | null }).customerId;
            // Pago suelto que calza con pedidos de la tienda web (mismo monto, ±60 min).
            if (r.status === "PENDIENTE" || r.status === "EN_REVISION") {
              const { storeCandidatesOf } = await import("../storefront/store-loose-payments.service");
              const web = await storeCandidatesOf(companyId, (r as { metadata?: unknown }).metadata).catch(() => []);
              if (web.length) rows[i].posiblesPedidosWeb = web.map((c) => ({ pedidoWeb: c.storeOrderId, cliente: c.nombre, producto: c.producto, monto: c.monto, coincidePor: c.motivo, soloDejoSuCelular: c.borrador, creado: c.creado }));
            }
            if (!customerId || r.status === "APROBADO" || r.status === "RECHAZADO") return;
            const { candidatos } = await paymentCandidatesFor(companyId, customerId).catch(() => ({ candidatos: [] }));
            if (candidatos.length) rows[i].pedidosPosibles = candidatos.map((c) => ({ codigo: c.orderCode, referenciaExterna: c.externalRef, porCobrar: c.money.now, ...(c.reopen ? { vencidoHacePoco: true } : {}) }));
          }),
        );
      }
      return { result: JSON.stringify({ total: receipts.length, mostrados: rows.length, items: rows, ...(rows.some((x) => Array.isArray(x.pedidosPosibles) && (x.pedidosPosibles as unknown[]).length > 1) ? { nota: "Hay comprobantes con más de un pedido posible: al aprobar indica `pedido`." } : {}) }), wrote: false };
    }

    case "listar_pedidos": {
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
      const estado = asStr(args.estado)?.toUpperCase();
      // Envío y montos: solo en pedidos que los tienen (negocios con «Envíos»).
      const shippingOfOrder = (o: {
        deliveryType: string | null; courier: string | null; agencyName: string | null; agencyAddress: string | null;
        recipientDocument: string | null; recipientPhone: string | null; trackingCode: string | null; pickupKey: string | null;
        shippingAmount: number | null; totalAmount: number | null; advanceAmount: number | null; paidAmount: number | null; balanceAmount: number | null;
      }) => ({
        ...(o.deliveryType || o.trackingCode || o.pickupKey || o.agencyName
          ? {
              envio: {
                tipo: o.deliveryType,
                courier: o.courier,
                agencia: o.agencyName,
                direccionAgencia: o.agencyAddress,
                documento: o.recipientDocument,
                telefonoRecibe: o.recipientPhone,
                guia: o.trackingCode,
                clave: o.pickupKey,
                costo: o.shippingAmount,
              },
            }
          : {}),
        ...(o.totalAmount != null
          ? { montos: { total: o.totalAmount, adelanto: o.advanceAmount, pagado: o.paidAmount, saldo: o.balanceAmount } }
          : {}),
      });
      const codigoRef = asStr(args.codigo);
      if (codigoRef) {
        const ref = await findOrderRef(companyId, codigoRef);
        if (!ref) return { result: JSON.stringify({ ok: false, error: `pedido «${codigoRef}» no encontrado` }), wrote: false };
        const d = await getOrderDetail(companyId, ref.id);
        return {
          result: JSON.stringify({
            ok: true,
            pedido: {
              id: d.id,
              codigo: d.orderCode,
              origen: d.source === "WEB" ? "TIENDA_WEB" : d.source === "EXTERNO" ? "ACCION_EXTERNA" : "CHAT",
              ...(d.externalRef ? { referenciaExterna: d.externalRef } : {}),
              ...(d.expiresAt ? { vence: d.expiresAt } : {}),
              estado: d.status,
              total: d.total,
              pago: d.paymentStatus,
              metodoPago: d.paymentMethod,
              fecha: d.createdAt,
              cliente: { nombre: d.customer?.name ?? d.customerName, phone: d.customer?.phone ?? null },
              direccion: d.address,
              referencia: d.reference,
              notas: d.notes,
              items: (d.items ?? []).map((i) => ({ producto: i.productName, cantidad: i.quantity, variante: i.variantLabel, precio: i.unitPrice, subtotal: i.lineTotal })),
              ...shippingOfOrder(d),
              pagos: d.payments.map((p) => ({ monto: p.amount, tipo: p.kind, metodo: p.method, origen: p.source, nota: p.note, fecha: p.createdAt })),
              historial: (d.statusHistory ?? []).slice(0, 10).map((h) => ({ estado: h.toStatus, por: h.changedBy, nota: h.note, fecha: h.createdAt })),
            },
          }),
          wrote: false,
        };
      }
      const orders = await listOrders(companyId);
      // Origen: los pedidos de la tienda web llevan source WEB; el resto los registró el agente.
      const origen = asStr(args.origen)?.toUpperCase();
      const byOrigin =
        origen === "WEB" || origen === "TIENDA_WEB"
          ? orders.filter((o) => o.source === "WEB")
          : origen === "CHAT"
            ? orders.filter((o) => o.source !== "WEB" && o.source !== "EXTERNO")
            : origen === "ACCION_EXTERNA" || origen === "EXTERNO"
              ? orders.filter((o) => o.source === "EXTERNO")
              : orders;
      const refExt = asStr(args.referenciaExterna)?.toLowerCase();
      const byStatus = estado ? byOrigin.filter((o) => o.status === estado) : byOrigin;
      const filtered = refExt ? byStatus.filter((o) => (o.externalRef ?? "").toLowerCase().includes(refExt)) : byStatus;
      const rows = filtered.slice(0, limit).map((o) => ({
        id: o.id,
        codigo: o.orderCode,
        origen: o.source === "WEB" ? "TIENDA_WEB" : o.source === "EXTERNO" ? "ACCION_EXTERNA" : "CHAT",
        ...(o.externalRef ? { referenciaExterna: o.externalRef } : {}),
        ...(o.expiresAt ? { vence: o.expiresAt } : {}),
        estado: o.status,
        total: o.total,
        pago: o.paymentStatus,
        fecha: o.createdAt,
        cliente: { nombre: o.customer?.name ?? null, phone: o.customer?.phone ?? null },
        items: (o.items ?? []).map((i) => ({ producto: i.productName, cantidad: i.quantity })),
        ...shippingOfOrder(o),
      }));
      return { result: JSON.stringify({ total: filtered.length, mostrados: rows.length, items: rows }), wrote: false };
    }

    case "listar_conversaciones": {
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100);
      const etapa = asStr(args.etapa)?.toUpperCase();
      const convos = await listConversations(companyId, 200);
      const onlyFavorites = args.favoritos === true;
      const filtered = convos.filter(
        (c) =>
          (!etapa || (c.funnelStatus ?? "").toUpperCase() === etapa || c.status.toUpperCase() === etapa) &&
          (!onlyFavorites || Boolean(c.favoriteAt)),
      );
      const lineOf = await lineLabeler(companyId);
      const rows = filtered.slice(0, limit).map((c) => ({
        phone: c.customer.phone,
        nombre: c.customer.name,
        // Solo con varias líneas: por qué número habla este chat.
        ...(lineOf && c.channel !== "web" ? { linea: lineOf(c.channel, c.lineId) } : {}),
        estado: c.status,
        etapa: c.funnelStatus,
        atencionHumana: c.botPaused ? c.humanReason ?? true : false,
        fijado: Boolean(c.pinnedAt),
        favorito: Boolean(c.favoriteAt),
        noContactar: Boolean(c.customer.optOutAt),
        ultimoMensaje: c.lastMessage
          ? { rol: c.lastMessage.role, texto: String(c.lastMessage.message ?? "").slice(0, 200), fecha: c.lastMessage.createdAt }
          : null,
      }));
      return { result: JSON.stringify({ total: filtered.length, mostrados: rows.length, items: rows }), wrote: false };
    }

    case "leer_conversacion": {
      const phoneDigits = String(args.phone ?? "").replace(/\D/g, "");
      if (!phoneDigits) return { result: JSON.stringify({ ok: false, error: "phone requerido" }), wrote: false };
      const customer = await prisma.customer.findFirst({
        where: { companyId, phone: { contains: phoneDigits } },
        select: { id: true, name: true, phone: true, metadata: true },
      });
      if (!customer) return { result: JSON.stringify({ ok: false, error: `no encontré un cliente con teléfono ${phoneDigits}` }), wrote: false };
      const flowVarsRaw = (customer.metadata as { flowVars?: Record<string, unknown> } | null)?.flowVars;
      const respuestasDelFlujo = flowVarsRaw && typeof flowVarsRaw === "object"
        ? Object.fromEntries(Object.entries(flowVarsRaw).filter(([k, v]) => !k.startsWith("_") && typeof v === "string"))
        : undefined;
      // Con varias líneas el cliente puede tener un chat por número: `linea` elige cuál leer.
      let lineChannelWanted: string | null = null;
      try {
        lineChannelWanted = await channelOfLineArg(companyId, args.linea);
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "línea no encontrada" }), wrote: false };
      }
      const convo = await prisma.conversation.findFirst({
        where: { companyId, customerId: customer.id, ...(lineChannelWanted ? { channel: lineChannelWanted } : {}) },
        orderBy: { lastMessageAt: "desc" },
        select: { id: true, state: true, channel: true },
      });
      if (!convo) return { result: JSON.stringify({ ok: false, error: lineChannelWanted ? "el cliente no tiene conversación en esa línea" : "el cliente no tiene conversaciones" }), wrote: false };
      const lineOfChat = await lineLabeler(companyId);
      const otherLineChats = lineOfChat
        ? (await prisma.conversation.findMany({ where: { companyId, customerId: customer.id, channel: { startsWith: "whatsapp" }, id: { not: convo.id } }, select: { channel: true } })).map((c) => lineOfChat(c.channel))
        : [];
      // Con chat en más de una línea: qué compró en ESTA y qué en las otras (no se cruzan).
      const lineBuys = otherLineChats.length ? await (async () => {
        const { loadChatPurchases, productIdsOf } = await import("../agent/chat-receipt");
        const pc = await loadChatPurchases(companyId, customer.id, convo.id);
        if (!pc.split) return null;
        const mine = productIdsOf(pc.mine);
        const rest = productIdsOf(pc.all).filter((id) => !mine.includes(id));
        const names = new Map((await prisma.product.findMany({ where: { companyId, id: { in: [...mine, ...rest] } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));
        return { comprasEnEstaLinea: mine.map((id) => names.get(id) ?? id), comprasEnOtrasLineas: rest.map((id) => names.get(id) ?? id) };
      })().catch(() => null) : null;
      const turnLog = (convo.state as { turnLog?: Array<{ at?: string; tools?: Array<{ tool?: string; ok?: boolean; error?: string; sistema?: boolean }>; guards?: string[] }> } | null)?.turnLog;
      // Detalle de las Acciones HTTP que ejecutó el agente en este chat (del registro de ejecuciones).
      const httpRuns = Array.isArray(turnLog) && turnLog.some((t) => (t.tools ?? []).some((x) => String(x.tool ?? "").startsWith("accion_")))
        ? await prisma.httpActionRun.findMany({
            where: { companyId, conversationId: convo.id, source: "AGENT" },
            orderBy: { createdAt: "desc" },
            take: 40,
            select: { createdAt: true, status: true, httpStatus: true, durationMs: true, request: true, response: true, error: true, isTest: true, action: { select: { name: true } } },
          })
        : [];
      const runsOfTurn = (at?: string) => {
        const end = at ? new Date(at).getTime() : NaN;
        if (Number.isNaN(end)) return [];
        // El turno se anota al cerrar: sus llamadas ocurrieron en los minutos previos.
        return httpRuns
          .filter((r) => r.createdAt.getTime() <= end + 5_000 && r.createdAt.getTime() >= end - 180_000)
          .reverse()
          .map((r) => {
            const req = (r.request ?? {}) as { method?: string; url?: string; body?: string | null };
            const resp = (r.response ?? {}) as { body?: string };
            return {
              accion: r.action?.name ?? "(acción borrada)",
              estado: r.status === "OK" ? "✓" : `✗ ${r.status}`,
              codigoHttp: r.httpStatus,
              duracionMs: r.durationMs,
              enviado: `${req.method ?? ""} ${req.url ?? ""}${req.body ? ` · ${String(req.body).slice(0, 400)}` : ""}`.trim(),
              respuesta: r.error ? `${r.error}${resp.body ? ` · ${String(resp.body).slice(0, 200)}` : ""}` : String(resp.body ?? "").slice(0, 300),
              ...(r.isTest ? { entorno: "prueba" } : {}),
            };
          });
      };
      const turnosDelAgente = Array.isArray(turnLog)
        ? turnLog.map((t) => ({
            fecha: t.at,
            herramientas: (t.tools ?? []).map(
              (x) => `${x.tool} ${x.ok === false ? `✗${x.error ? ` (${x.error})` : ""}` : "✓"}${x.sistema ? " · por el sistema" : ""}`,
            ),
            ...(t.guards?.length ? { guardias: t.guards } : {}),
            ...((t.tools ?? []).some((x) => String(x.tool ?? "").startsWith("accion_")) && runsOfTurn(t.at).length ? { accionesHttp: runsOfTurn(t.at) } : {}),
          }))
        : [];
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
      const messages = await listConversationMessages(companyId, convo.id, limit);
      const gruposCliente = (await waGroupsByCustomer(companyId, [customer.id])).get(customer.id) ?? [];
      return {
        result: JSON.stringify({
          // Precio personal vigente de este cliente (el agente cobra y valida con él), si tiene.
          ...(specialPriceView(convo.state as ConversationState)
            ? {
                precioEspecial: specialPriceView(convo.state as ConversationState)!.priceText,
                // Quién lo dejó: agente (lo acordó el agente IA), asesor, manual, copiloto, reminder (recordatorio), link o web.
                precioEspecialOrigen: specialPriceView(convo.state as ConversationState)!.source,
                precioEspecialDesde: specialPriceView(convo.state as ConversationState)!.at,
              }
            : {}),
          // Solo con varias líneas de WhatsApp: por cuál es este chat y en cuáles más tiene chat.
          ...(lineOfChat && convo.channel !== "web" ? { linea: lineOfChat(convo.channel), ...(otherLineChats.length ? { tambienTieneChatEn: otherLineChats } : {}), ...(lineBuys ? { ...lineBuys, notaLineas: "Cada línea es independiente: lo comprado en otra línea no cuenta en este chat." } : {}) } : {}),
          cliente: {
            nombre: customer.name,
            phone: customer.phone,
            ...(gruposCliente.length ? { gruposWhatsapp: gruposCliente.map((g) => ({ grupo: g.name, estado: g.status })) } : {}),
          },
          ...(respuestasDelFlujo && Object.keys(respuestasDelFlujo).length ? { respuestasDelFlujo } : {}),
          mensajes: messages.map((m) => ({
            id: m.id,
            rol: m.role,
            texto: String(m.message ?? "").slice(0, 300),
            ...(m.mediaType ? { media: m.mediaType } : {}),
            ...(m.starredAt ? { destacado: true } : {}),
            fecha: m.createdAt,
          })),
          ...(turnosDelAgente.length ? { turnosDelAgente } : {}),
          nota: "Para responder como asesor usa enviar_mensaje_cliente (citarMensajeId = id); para reaccionar, reaccionar_mensaje.",
        }),
        wrote: false,
      };
    }

    case "fijar_conversacion": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        const convo = await prisma.conversation.findFirst({
          where: { companyId, customerId: ref.id, channel: { in: await chatChannelsOf(companyId) } },
          orderBy: { lastMessageAt: "desc" },
          select: { id: true },
        });
        if (!convo) return { result: JSON.stringify({ ok: false, error: "el cliente no tiene conversación" }), wrote: false };
        const fijar = args.fijar !== false;
        await setConversationPinned(companyId, convo.id, fijar);
        return { result: JSON.stringify({ ok: true, fijado: fijar }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no encontrado" }), wrote: false };
      }
    }

    case "enviar_mensaje_cliente": {
      try {
        const mensaje = String(args.mensaje ?? "").trim();
        const mediaUrl = String(args.mediaUrl ?? "").trim();
        if (!mensaje && !mediaUrl) return { result: JSON.stringify({ ok: false, error: "indica mensaje y/o mediaUrl" }), wrote: false };
        if (mediaUrl && !/^https?:\/\/\S+$/i.test(mediaUrl)) return { result: JSON.stringify({ ok: false, error: "mediaUrl debe ser una URL http(s) real (archivo del producto, generar_imagen, listar_recursos o URL pública); nunca un data:URI" }), wrote: false };
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        if (convo.status === "CLOSED") return { result: JSON.stringify({ ok: false, error: "la conversación está cerrada" }), wrote: false };
        const provider = await senderProviderFor(companyId, convo.channel);
        if (!provider) return { result: JSON.stringify({ ok: false, error: "no hay una cuenta de WhatsApp activa para enviar (panel → WhatsApp API)" }), wrote: false };
        const gate = await checkManualSendGate({ companyId, customerId: customer.id, provider, optOutAt: convo.customer.optOutAt });
        if (!gate.ok) return { result: JSON.stringify(gate), wrote: false };

        let tipo: string;
        if (mediaUrl) {
          const kind = mediaKindFromUrl(mediaUrl);
          await sendHumanMedia(
            companyId,
            convo.id,
            { mediaUrl, mediaKind: kind, caption: mensaje || undefined, fileName: args.nombreArchivo ? String(args.nombreArchivo) : undefined },
            { source: COPILOT_SOURCE },
          );
          tipo = kind;
        } else {
          await sendHumanReply(companyId, convo.id, mensaje, {
            quoteMessageId: args.citarMensajeId ? String(args.citarMensajeId) : null,
            source: COPILOT_SOURCE,
          });
          tipo = "text";
        }
        // Si el mensaje le deja un precio al cliente, queda como precio especial del chat (aparte del envío).
        if (mensaje) void noteAdvisorMessage(companyId, convo.id, mensaje);
        const pausado = args.pasarAHumano === false ? false : await takeControlByCopilot(companyId, convo, args.motivo);
        const atencionHumana = convo.botPaused || pausado;
        return {
          result: JSON.stringify({
            ok: true,
            enviado: { phone: customer.phone, nombre: customer.name, tipo, rol: "ADMIN", canal: convo.channel },
            atencionHumana,
            ritmo: { esperadoSeg: gate.esperadoSeg, enviadosUltimaHora: gate.enviadosUltimaHora + 1, topeHora: gate.topeHora },
            nota: atencionHumana ? NOTA_ATENCION_HUMANA : "El agente IA sigue activo en este chat.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo enviar" }), wrote: false };
      }
    }

    case "atencion_humana": {
      try {
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        const activar = args.activar === true;
        if (activar) {
          const pausado = await takeControlByCopilot(companyId, convo, args.motivo);
          return {
            result: JSON.stringify({ ok: true, atencionHumana: true, cambio: pausado, cliente: { phone: customer.phone, nombre: customer.name }, nota: pausado ? NOTA_ATENCION_HUMANA : "Ya estaba en atención humana." }),
            wrote: pausado,
          };
        }
        if (!convo.botPaused) {
          return { result: JSON.stringify({ ok: true, atencionHumana: false, cambio: false, nota: "El bot ya estaba activo en este chat." }), wrote: false };
        }
        await setHumanReason(convo.id, "COPILOTO", null);
        await setBotPaused(companyId, convo.id, false);
        return {
          result: JSON.stringify({ ok: true, atencionHumana: false, cambio: true, cliente: { phone: customer.phone, nombre: customer.name }, nota: "Bot reactivado: el agente IA vuelve a responder a este cliente." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no encontrado" }), wrote: false };
      }
    }

    case "responder_con_bot": {
      try {
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        const r = await answerPendingOnce(companyId, convo.id);
        return {
          result: JSON.stringify({
            ok: true,
            enviados: r.sent,
            cliente: { phone: customer.phone, nombre: customer.name },
            nota: r.sent
              ? "El agente respondió la duda pendiente. El chat SIGUE en atención humana: no volverá a responder solo."
              : "El agente no encontró nada que responder y no envió nada. El chat sigue en atención humana.",
          }),
          wrote: r.sent > 0,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo responder" }), wrote: false };
      }
    }

    case "simular_conversacion": {
      const mensaje = String(args.mensaje ?? "").trim();
      if (!mensaje) return { result: JSON.stringify({ ok: false, error: "indica el mensaje del cliente de prueba" }), wrote: false };
      if (mensaje.length > SIM_MESSAGE_MAX) return { result: JSON.stringify({ ok: false, error: `el mensaje no puede pasar de ${SIM_MESSAGE_MAX} caracteres` }), wrote: false };
      const mode = simModeArg(args.modo);
      if (mode === "invalid") return { result: JSON.stringify({ ok: false, error: "modo debe ser 'agente', 'flujos' o 'hibrido'" }), wrote: false };
      const quota = takeSimQuota(companyId);
      if (!quota.ok) {
        return { result: JSON.stringify({ ok: false, error: `Se alcanzó el tope de ${SIM_MAX_PER_HOUR} mensajes simulados por hora (cada uno gasta IA). Vuelve a intentar en unos ${quota.minutes} min.` }), wrote: false };
      }
      try {
        const sim = await import("../agent/agent-simulate.service");
        const reiniciado = args.reiniciar === true;
        if (reiniciado) await sim.resetSim(companyId, mode);
        const startedAt = Date.now();
        const anuncio = asStr(args.anuncio);
        const r = await sim.simulateTurn(companyId, mensaje, mode, anuncio ? { adSourceId: anuncio } : undefined);
        const snap = await simSnapshot(companyId, startedAt);
        return {
          result: JSON.stringify({
            ok: true,
            ...(reiniciado ? { reiniciado: true } : {}),
            respuestas: r.replies.map((m) => ({ texto: m.text, ...(m.mediaUrl ? { multimedia: m.mediaUrl, tipo: m.mediaKind ?? null } : {}), ...(m.source ? { de: m.source === "flow" ? "flujo" : "agente" } : {}) })),
            ...(r.replies.length ? {} : { nota: "El bot no respondió nada en este turno (silencio)." }),
            herramientas: snap.tools,
            ...(snap.guards.length ? { frenosDelSistema: snap.guards } : {}),
            estado: snap.estado,
            recordatorios: r.reminders.map((x) => ({ tipo: x.label, pasos: x.steps.map((s) => ({ enMinutos: Math.round(s.delaySeconds / 60), texto: s.text.slice(0, 300), ...(s.mediaUrl ? { multimedia: s.mediaUrl } : {}) })) })),
            avisosAlDueno: r.notices ?? [],
            ...(r.trace?.length ? { flujo: r.trace.map((t) => t.event) } : {}),
            simulacion: `No se envió nada por WhatsApp ni se programaron recordatorios. Pago y entrega simulados. Quedan ${quota.left} mensajes simulados en esta hora.`,
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo simular" }), wrote: false };
      }
    }

    case "ver_simulacion": {
      const mode = simModeArg(args.modo);
      if (mode === "invalid") return { result: JSON.stringify({ ok: false, error: "modo debe ser 'agente', 'flujos' o 'hibrido'" }), wrote: false };
      try {
        const sim = await import("../agent/agent-simulate.service");
        const msgs = await sim.getSimMessages(companyId, mode);
        return {
          result: JSON.stringify({
            ok: true,
            mensajes: msgs.map((m) => ({ de: m.role === "user" ? "cliente de prueba" : "bot", texto: m.text, ...(m.mediaUrl ? { multimedia: m.mediaUrl } : {}) })),
            total: msgs.length,
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer la simulación" }), wrote: false };
      }
    }

    case "enviar_entrega_por_correo": {
      try {
        const mail = await import("../agent/email-delivery");
        const receiptRef = asStr(args.comprobante);
        let customerId: string | null = null;
        let receiptId: string | null = null;
        let mailChat: { conversationId: string } | null = null;
        if (receiptRef) {
          const rc = await prisma.paymentReceipt.findFirst({ where: { id: receiptRef, companyId }, select: { id: true, customerId: true } }).catch(() => null);
          if (!rc) return { result: JSON.stringify({ ok: false, error: "comprobante no encontrado (usa el id de listar_comprobantes)" }), wrote: false };
          if (!rc.customerId) return { result: JSON.stringify({ ok: false, error: "ese comprobante no está vinculado a un cliente: asócialo primero (asociar_comprobante)" }), wrote: false };
          customerId = rc.customerId;
          receiptId = rc.id;
        } else if (asStr(args.phone)) {
          customerId = (await findCustomerRef(companyId, args.phone)).id;
          // Por teléfono vale solo el pago del chat de esa línea (las líneas no se cruzan).
          mailChat = await findChatByRef(companyId, args.phone, args.linea).then((f) => ({ conversationId: f.convo.id })).catch((e) => {
            if (asStr(args.linea)) throw e;
            return null;
          });
        } else {
          return { result: JSON.stringify({ ok: false, error: "indica phone (teléfono o id del cliente) o comprobante (id)" }), wrote: false };
        }
        const customer = await prisma.customer.findFirst({ where: { id: customerId, companyId }, select: { id: true, name: true, phone: true, email: true } });
        if (!customer) return { result: JSON.stringify({ ok: false, error: "cliente no encontrado" }), wrote: false };
        const email = asStr(args.email) ?? customer.email ?? null;
        if (!email) return { result: JSON.stringify({ ok: false, error: "el cliente no tiene un correo guardado: indica `email`" }), wrote: false };
        const cliente = { phone: customer.phone, nombre: customer.name };
        try {
          if (args.soloVer === true) {
            const f = await mail.findEmailDeliverableReceipt(companyId, customer.id, receiptId, mailChat);
            return {
              result: JSON.stringify({
                ok: f.eligible.length > 0,
                cliente,
                correo: email,
                comprobante: f.receipt.id,
                irian: f.eligible.map((p) => p.name),
                noIrian: f.skipped,
                nota: f.eligible.length ? "Vista previa: no se envió nada." : "Ninguno de los productos pagados tiene entrega por correo habilitada.",
              }),
              wrote: false,
            };
          }
          const r = await mail.sendDigitalDeliveryEmail({ companyId, customerId: customer.id, receiptId, email, trigger: "panel", ...(mailChat ? { conversationId: mailChat.conversationId } : {}) });
          const { recordEmailDeliveryNote } = await import("../receipts/receipts.controller");
          await recordEmailDeliveryNote(companyId, customer.id, null, r);
          return {
            result: JSON.stringify({
              ok: true,
              cliente,
              correo: r.email,
              comprobante: r.receiptId,
              productos: r.products,
              ...(r.skippedProducts.length ? { productosSinCorreo: r.skippedProducts } : {}),
              adjuntos: r.attachments,
              ...(r.byLinks ? { nota: "Algunos archivos fueron como enlace en vez de adjunto (por tamaño o por ser protegidos)." } : {}),
            }),
            wrote: true,
          };
        } catch (err) {
          if (err instanceof mail.EmailDeliveryError) {
            const otraLinea = err.code === "NO_RECEIPT" && mailChat ? (await prisma.paymentReceipt.count({ where: { companyId, customerId: customer.id, status: "APROBADO" } })) > 0 : false;
            return {
              result: JSON.stringify({
                ok: false,
                codigo: err.code,
                error: otraLinea ? "compra en otra línea: en el chat de esta línea no hay un pago aprobado. Indica `linea` (donde compró) o `comprobante`." : err.message,
                ...(otraLinea ? { compraEnOtraLinea: true } : {}),
                cliente,
                correo: email,
                ...err.extra,
              }),
              wrote: false,
            };
          }
          throw err;
        }
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo enviar el correo" }), wrote: false };
      }
    }

    case "reenviar_entrega": {
      try {
        const ref = String(args.producto ?? "").trim();
        if (!ref) return { result: JSON.stringify({ ok: false, error: "indica el producto (id o nombre)" }), wrote: false };
        const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true }, orderBy: { name: "asc" } });
        const refLower = ref.toLowerCase();
        const product =
          products.find((p) => p.id === ref) ??
          products.find((p) => p.name.trim().toLowerCase() === refLower) ??
          products.find((p) => p.name.toLowerCase().includes(refLower));
        if (!product) return { result: JSON.stringify({ ok: false, error: `no encontré el producto «${ref}»`, disponibles: products.slice(0, 30).map((p) => ({ id: p.id, nombre: p.name })) }), wrote: false };
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        const soloVer = args.soloVer === true;
        let gate: Awaited<ReturnType<typeof checkManualSendGate>> | null = null;
        if (!soloVer) {
          const provider = await senderProviderFor(companyId, convo.channel);
          if (!provider) return { result: JSON.stringify({ ok: false, error: "no hay una cuenta de WhatsApp activa para enviar (panel → WhatsApp API)" }), wrote: false };
          gate = await checkManualSendGate({ companyId, customerId: customer.id, provider, optOutAt: convo.customer.optOutAt });
          if (!gate.ok) return { result: JSON.stringify(gate), wrote: false };
        }
        const r = await resendProductDelivery(companyId, convo.id, product.id, { preview: soloVer, source: COPILOT_SOURCE });
        return {
          result: JSON.stringify({
            ok: r.ok,
            producto: { id: product.id, nombre: product.name },
            cliente: { phone: customer.phone, nombre: customer.name },
            ...(soloVer ? { saldrian: r.messages } : { enviados: r.sent, fallidos: r.failed }),
            incluyeOfertaDeOtroProducto: r.offersCrossSell,
            incluyeInvitacionATienda: r.offersStore,
            ...(r.reason ? { motivo: r.reason } : {}),
            ...(r.otherLine ? { compraEnOtraLinea: true, queHacer: "En esta línea es un cliente nuevo: se le vende normal. Si de verdad corresponde reenviar, hazlo en la línea donde compró (argumento `linea`)." } : {}),
            ...(r.noPurchase ? { sinCompraRegistrada: true } : {}),
            nota: r.ok
              ? soloVer
                ? "Vista previa: no se envió nada."
                : "Entrega reenviada. No se registró una venta nueva ni cambió la etapa del chat."
              : "No se reenvió la entrega.",
          }),
          wrote: r.ok && !soloVer,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo reenviar la entrega" }), wrote: false };
      }
    }

    case "enviar_respuesta_rapida": {
      try {
        const ref = String(args.respuesta ?? "").trim();
        if (!ref) return { result: JSON.stringify({ ok: false, error: "indica la respuesta rápida (id, /comando o título)" }), wrote: false };
        const replies = await listQuickReplies(companyId);
        const refCmd = ref.replace(/^\/+/, "").toLowerCase().replace(/\s+/g, "");
        const refLower = ref.toLowerCase();
        const qr =
          replies.find((r) => r.id === ref) ??
          replies.find((r) => (r.command ?? "").toLowerCase() === refCmd) ??
          replies.find((r) => r.title.trim().toLowerCase() === refLower) ??
          replies.find((r) => r.title.toLowerCase().includes(refLower));
        if (!qr) return { result: JSON.stringify({ ok: false, error: `no encontré la respuesta rápida «${ref}»`, disponibles: replies.slice(0, 20).map((r) => ({ id: r.id, titulo: r.title, comando: r.command ? `/${r.command}` : null })) }), wrote: false };
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        if (convo.channel === "web") return { result: JSON.stringify({ ok: false, error: "las respuestas rápidas solo salen por WhatsApp; en chat web usa enviar_mensaje_cliente" }), wrote: false };
        const provider = await senderProviderFor(companyId, convo.channel);
        if (!provider) return { result: JSON.stringify({ ok: false, error: "no hay una cuenta de WhatsApp activa para enviar (panel → WhatsApp API)" }), wrote: false };
        const gate = await checkManualSendGate({ companyId, customerId: customer.id, provider, optOutAt: convo.customer.optOutAt });
        if (!gate.ok) return { result: JSON.stringify(gate), wrote: false };
        const tomarControl = args.tomarControl !== false;
        if (tomarControl) await setHumanReason(convo.id, "COPILOTO", `Respuesta rápida «${qr.title}» enviada por el copiloto`);
        const r = await sendQuickReply(companyId, qr.id, convo.id, tomarControl);
        // Marcar el origen para el ritmo anti-bloqueo (sendQuickReply guarda ADMIN sin rawPayload).
        await prisma.conversationMessage.updateMany({
          where: { companyId, conversationId: convo.id, role: "ADMIN", rawPayload: { equals: Prisma.DbNull }, createdAt: { gte: new Date(Date.now() - 5 * 60_000) } },
          data: { rawPayload: { source: COPILOT_SOURCE } },
        }).catch(() => undefined);
        const atencionHumana = convo.botPaused || tomarControl;
        return {
          result: JSON.stringify({
            ok: true,
            respuesta: { id: qr.id, titulo: qr.title, comando: qr.command ? `/${qr.command}` : null },
            enviados: r.sentCount,
            total: r.total,
            ...(r.failedAtIndex !== undefined ? { falloEnMensaje: r.failedAtIndex + 1 } : {}),
            cliente: { phone: customer.phone, nombre: customer.name },
            atencionHumana,
            ritmo: { esperadoSeg: gate.esperadoSeg, enviadosUltimaHora: gate.enviadosUltimaHora + r.sentCount, topeHora: gate.topeHora },
            nota: atencionHumana ? NOTA_ATENCION_HUMANA : "El agente IA sigue activo en este chat.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo enviar" }), wrote: false };
      }
    }

    case "reaccionar_mensaje": {
      try {
        const mensajeId = String(args.mensajeId ?? "").trim();
        if (!mensajeId) return { result: JSON.stringify({ ok: false, error: "mensajeId requerido (de leer_conversacion)" }), wrote: false };
        const { convo } = await findChatByRef(companyId, args.phone, args.linea);
        const emoji = String(args.emoji ?? "");
        await reactToMessage(companyId, convo.id, mensajeId, emoji);
        return { result: JSON.stringify({ ok: true, mensajeId, reaccion: emoji.trim() || null }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo reaccionar" }), wrote: false };
      }
    }

    case "programar_recordatorio_cliente": {
      try {
        const mensaje = String(args.mensaje ?? "").trim();
        const mediaUrl = args.mediaUrl ? String(args.mediaUrl).trim() : null;
        if (mediaUrl && !/^https?:\/\/\S+$/i.test(mediaUrl)) return { result: JSON.stringify({ ok: false, error: "mediaUrl debe ser una URL http(s) real" }), wrote: false };
        let sendAt: Date;
        if (args.enviarEn) sendAt = new Date(String(args.enviarEn));
        else if (args.enMinutos != null && Number.isFinite(Number(args.enMinutos))) sendAt = new Date(Date.now() + Number(args.enMinutos) * 60_000);
        else return { result: JSON.stringify({ ok: false, error: "indica enviarEn (ISO) o enMinutos" }), wrote: false };
        if (isNaN(sendAt.getTime())) return { result: JSON.stringify({ ok: false, error: "enviarEn no es una fecha válida (usa ISO, ej. 2026-10-28T18:30:00-05:00)" }), wrote: false };
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        if (convo.customer.optOutAt) return { result: JSON.stringify({ ok: false, error: "el cliente pidió no ser contactado (noContactar)" }), wrote: false };
        if (convo.channel === "web") return { result: JSON.stringify({ ok: false, error: "el chat web no admite recordatorios programados" }), wrote: false };
        await scheduleManualReminder(companyId, convo.id, {
          message: mensaje,
          sendAt,
          mediaUrl,
          mediaType: mediaUrl ? mediaKindFromUrl(mediaUrl, args.mediaType) : null,
        });
        return {
          result: JSON.stringify({
            ok: true,
            cliente: { phone: customer.phone, nombre: customer.name },
            enviaEl: sendAt.toISOString(),
            nota: "Si cae fuera del horario hábil del negocio, el sistema lo mueve a la apertura. Se ve en listar_recordatorios_programados y se cancela con cancelar_recordatorios o desde el chat del panel.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo programar" }), wrote: false };
      }
    }

    case "precio_especial_cliente": {
      try {
        const { customer, convo } = await findChatByRef(companyId, args.phone);
        const row = await prisma.conversation.findUnique({ where: { id: convo.id }, select: { state: true } });
        const actual = specialPriceView((row?.state ?? {}) as ConversationState);
        const nameOf = async (productId: string | null) =>
          productId ? (await prisma.product.findFirst({ where: { id: productId, companyId }, select: { name: true } }))?.name?.trim() ?? null : null;
        const origen = (s: string) => (s === "reminder" ? "oferta de un recordatorio" : s === "asesor" ? "lo escribió una persona en el chat" : s === "copiloto" ? "puesto por el Copiloto" : "puesto a mano en el panel");
        const vista = async (v: NonNullable<typeof actual>) => ({ precio: v.priceText, producto: await nameOf(v.productId), origen: origen(v.source), desde: v.at });
        if (args.quitar === true) {
          const habia = await clearSpecialPrice(companyId, convo.id);
          return { result: JSON.stringify({ ok: true, cliente: customer.name ?? customer.phone, quitado: habia, nota: habia ? "Vuelve el precio de lista para este cliente." : "Este cliente no tenía precio especial." }), wrote: habia };
        }
        if (args.precio === undefined || args.precio === null) {
          return { result: JSON.stringify({ ok: true, cliente: customer.name ?? customer.phone, precioEspecial: actual ? await vista(actual) : null, nota: actual ? "El agente cobra y valida con ese monto. Se borra solo al aprobarse el pago." : "Sin precio especial: el agente cobra el precio de lista." }), wrote: false };
        }
        const precio = Number(args.precio);
        if (!Number.isFinite(precio) || precio <= 0) return { result: JSON.stringify({ ok: false, error: "precio debe ser un número mayor que cero" }), wrote: false };
        const products = await prisma.product.findMany({ where: { companyId, active: true }, select: { id: true, name: true, price: true } });
        const ref = String(args.producto ?? "").trim().toLowerCase();
        const chosen = ref
          ? products.filter((p) => p.id === ref || p.name.trim().toLowerCase() === ref).concat(products.filter((p) => p.name.trim().toLowerCase().includes(ref) && p.name.trim().toLowerCase() !== ref))[0]
          : products.find((p) => p.id === actual?.productId) ?? (products.length === 1 ? products[0] : undefined);
        if (!chosen) return { result: JSON.stringify({ ok: false, error: ref ? `no encontré el producto «${String(args.producto)}»` : "indica el producto al que aplica el precio especial", productos: products.map((p) => p.name.trim()).slice(0, 30) }), wrote: false };
        const saved = await setSpecialPrice(companyId, convo.id, { productId: chosen.id, amount: precio, source: "copiloto" });
        return {
          result: JSON.stringify({ ok: true, cliente: customer.name ?? customer.phone, precioEspecial: { precio: saved.priceText, producto: saved.productName, precioDeLista: chosen.price }, nota: "El agente le cobrará y validará ese monto a este cliente. Quedó una nota 🏷️ en el chat. Se borra solo al aprobarse el pago." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo gestionar el precio especial" }), wrote: false };
      }
    }

    case "iniciar_conversacion": {
      try {
        const phone = String(args.phone ?? "").trim();
        const mensaje = String(args.mensaje ?? "").trim();
        if (!phone || !mensaje) return { result: JSON.stringify({ ok: false, error: "phone y mensaje son requeridos" }), wrote: false };
        const digits = phone.replace(/\D/g, "");
        if (digits.length < 8) return { result: JSON.stringify({ ok: false, error: "número inválido (incluye el código de país, ej. 51999888777)" }), wrote: false };
        const existing = await prisma.customer.findFirst({ where: { companyId, phone: `+${digits}` }, select: { id: true, name: true, optOutAt: true } });
        // Con varias líneas se puede elegir por cuál sale; sin `linea`, la principal.
        const startChannel = await channelOfLineArg(companyId, args.linea);
        const startLineId = lineIdOfChannel(startChannel);
        const sender = await loadWhatsappSender(companyId, startLineId ? { lineId: startLineId } : undefined);
        if (!sender) return { result: JSON.stringify({ ok: false, error: startLineId ? "esa línea no está conectada ahora (Canales → WhatsApp → Líneas)" : "no hay una cuenta de WhatsApp activa para enviar (panel → WhatsApp API)" }), wrote: false };
        if (existing) {
          const convo = await prisma.conversation.findFirst({ where: { companyId, customerId: existing.id, channel: startChannel ?? waChannelWhere() }, select: { id: true } });
          if (convo) return { result: JSON.stringify({ ok: false, error: `${existing.name ?? phone} ya tiene conversación: usa enviar_mensaje_cliente` }), wrote: false };
        }
        // Número nuevo en META: nunca escribió → fuera de la ventana de 24 h (la compuerta lo rechaza).
        const gate = await checkManualSendGate({ companyId, customerId: existing?.id ?? null, provider: sender.provider, optOutAt: existing?.optOutAt ?? null });
        if (!gate.ok) return { result: JSON.stringify(gate), wrote: false };
        if (sender.provider === "META" && !existing) {
          return { result: JSON.stringify({ ok: false, error: "con WhatsApp Meta no se puede escribir primero a un número que nunca escribió (ventana de 24 h); usa una campaña con plantilla aprobada" }), wrote: false };
        }
        const r = await startConversation(companyId, phone, mensaje, { source: COPILOT_SOURCE, lineId: startLineId });
        return {
          result: JSON.stringify({ ok: true, conversacionId: r.conversationId, phone: `+${digits}`, ritmo: { esperadoSeg: gate.esperadoSeg, enviadosUltimaHora: gate.enviadosUltimaHora + 1, topeHora: gate.topeHora }, nota: "El bot sigue activo: si el cliente responde, el agente IA continúa. Para atenderlo tú, atencion_humana {activar:true}." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo iniciar" }), wrote: false };
      }
    }

    case "reiniciar_conversacion": {
      try {
        const { customer, convo } = await findChatByRef(companyId, args.phone, args.linea);
        await resetConversation(companyId, convo.id, customer.id);
        await cancelPendingReminders(companyId, customer.id, [
          ScheduledMessageType.ABANDONED_CART,
          ScheduledMessageType.LEFT_ON_READ,
          ScheduledMessageType.OFFER_COUNTDOWN,
          ScheduledMessageType.POST_SALE,
          ScheduledMessageType.CUSTOM,
        ], { reason: CANCEL_REASON.reset });
        return { result: JSON.stringify({ ok: true, cliente: { phone: customer.phone, nombre: customer.name }, nota: "Historial y carrito borrados, estado limpio, bot activo; las acciones HTTP de una sola vez por cliente vuelven a estar disponibles para él. El cliente no recibió nada." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo reiniciar" }), wrote: false };
      }
    }

    case "ver_cliente": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        const [c, notes, mdRow] = await Promise.all([
          getCustomer(companyId, ref.id),
          listNotes(companyId, ref.id),
          prisma.customer.findFirst({ where: { id: ref.id, companyId }, select: { metadata: true } }),
        ]);
        // Variables guardadas en la ficha, separadas por origen (para depurar integraciones).
        const mdObj = (mdRow?.metadata && typeof mdRow.metadata === "object" && !Array.isArray(mdRow.metadata) ? mdRow.metadata : {}) as Record<string, unknown>;
        const fv = (mdObj.flowVars && typeof mdObj.flowVars === "object" ? mdObj.flowVars : {}) as Record<string, unknown>;
        const fvEntries = Object.entries(fv).filter(([k, v]) => !k.startsWith("_") && typeof v === "string" && v !== "") as [string, string][];
        const variables = {
          guardadasPorAcciones: Object.fromEntries(fvEntries.filter(([k]) => k.startsWith("var.")).map(([k, v]) => [`{{${k}}}`, v])),
          respuestasDeAcciones: Object.fromEntries(fvEntries.filter(([k]) => !k.startsWith("var.") && k.includes("."))),
          respuestasDelChatbot: Object.fromEntries(fvEntries.filter(([k]) => !k.includes("."))),
          ultimaActualizacion: typeof fv._updatedAt === "string" ? fv._updatedAt : null,
          nota: "guardadasPorAcciones = variables con nombre propio que una Acción HTTP guardó (saveVars) y que otras acciones y recordatorios usan como {{var.nombre}}; respuestasDeAcciones = última respuesta de cada acción (<acción>.<campo>); respuestasDelChatbot = lo que el cliente contestó en un flujo.",
        };
        return {
          result: JSON.stringify({
            cliente: { ...c, noContactar: Boolean((c as { optOutAt?: Date | null }).optOutAt) },
            variables,
            notas: notes.map((n) => ({ id: n.id, texto: n.text, fecha: n.createdAt })),
            visitasTiendaWeb: await storeVisitsOfCustomer(companyId, ref.id),
            recorridoTiendaWeb: (await import("../storefront/store-journey.service").then((m) => m.customerStoreJourney(companyId, ref.id, 40)).catch(() => null))?.eventos.map((e) => ({ fecha: e.fecha, paso: e.texto })) ?? [],
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no encontrado" }), wrote: false };
      }
    }

    case "actualizar_cliente": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        const d = (args.data ?? {}) as LooseData;
        const data = {
          ...(d.phone !== undefined ? { phone: String(d.phone) } : {}),
          ...(d.name !== undefined ? { name: asStr(d.name) ?? null } : {}),
          ...(d.email !== undefined ? { email: asStr(d.email) ?? null } : {}),
          ...(d.sexo !== undefined ? { sexo: asStr(d.sexo) ?? null } : {}),
          ...(d.fechaNacimiento !== undefined ? { fechaNacimiento: asStr(d.fechaNacimiento) ?? null } : {}),
          ...(d.idioma !== undefined ? { idioma: asStr(d.idioma) ?? null } : {}),
          ...(d.origenDeLead !== undefined ? { origenDeLead: asStr(d.origenDeLead) ?? null } : {}),
        };
        let optOutNote: Record<string, unknown> = {};
        if (typeof d.noContactar === "boolean") {
          const r = await setCustomerOptOut(companyId, ref.id, d.noContactar, { pauseBot: true, reason: "marcado por el dueño (copiloto)" });
          optOutNote = { noContactar: d.noContactar, recordatoriosCancelados: r.cancelled };
        }
        if (!Object.keys(data).length) {
          if (!Object.keys(optOutNote).length) return { result: JSON.stringify({ ok: false, error: "nada que cambiar" }), wrote: false };
          return { result: JSON.stringify({ ok: true, ...optOutNote }), wrote: true };
        }
        const u = await updateCustomer(companyId, ref.id, data);
        return { result: JSON.stringify({ ok: true, cliente: { id: u.id, name: u.name, phone: u.phone, email: u.email }, ...optOutNote }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo actualizar" }), wrote: false };
      }
    }

    case "agregar_nota_cliente": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        const n = await createNote(companyId, ref.id, { text: asStr(args.texto) ?? "" });
        return { result: JSON.stringify({ ok: true, notaId: n.id }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo guardar" }), wrote: false };
      }
    }

    case "eliminar_cliente": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        await deleteCustomer(companyId, ref.id);
        return { result: JSON.stringify({ ok: true, eliminado: ref.name ?? ref.phone }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo eliminar" }), wrote: false };
      }
    }

    case "actualizar_pedido": {
      const codigo = asStr(args.codigo) ?? "";
      const estadoRaw = (asStr(args.estado) ?? "").toUpperCase();
      const VALID: OrderStatus[] = ["PEDIDO_REGISTRADO", "EN_COORDINACION", "DESPACHADO", "LISTO_PARA_RECOGER", "CANCELADO", "PENDIENTE_PAGO", "PAGADO", "ENTREGADO"];
      if (estadoRaw && !VALID.includes(estadoRaw as OrderStatus)) return { result: JSON.stringify({ ok: false, error: `estado inválido; usa ${VALID.join(" | ")}` }), wrote: false };
      const estado = (estadoRaw || null) as OrderStatus | null;
      // Datos de envío: solo los que vinieron ('' borra el dato).
      const text = (v: unknown) => (typeof v === "string" ? v.trim() || null : undefined);
      const shipping = {
        trackingCode: text(args.guia),
        pickupKey: text(args.clave),
        deliveryType: text(args.tipoEntrega)?.toUpperCase(),
        agencyId: asStr(args.agenciaId) || undefined,
        agencyText: text(args.agenciaTexto),
        courier: text(args.courier),
        recipientDocument: text(args.documento),
        recipientPhone: text(args.telefonoRecibe),
        shippingAmount: args.costoEnvio === undefined || args.costoEnvio === null || !Number.isFinite(Number(args.costoEnvio)) ? undefined : Number(args.costoEnvio),
      };
      const hasShipping = Object.values(shipping).some((v) => v !== undefined);
      if (!estado && !hasShipping) {
        return { result: JSON.stringify({ ok: false, error: "indica estado y/o datos de envío (guia, clave, agenciaId, agenciaTexto, tipoEntrega, documento, telefonoRecibe, costoEnvio)" }), wrote: false };
      }
      const order = await findOrderRef(companyId, codigo);
      if (!order) return { result: JSON.stringify({ ok: false, error: `pedido «${codigo}» no encontrado` }), wrote: false };
      let wroteShipping = false;
      try {
        // Primero el envío: así el aviso del estado ya sale con guía, clave y agencia.
        if (hasShipping) {
          await updateOrderShipping(companyId, order.id, shipping);
          wroteShipping = true;
        }
        const avisar = args.avisar === true;
        const u = estado
          ? await updateOrderStatus(companyId, order.id, estado, { note: asStr(args.nota) ?? null, changedBy: "copiloto", notify: avisar })
          : null;
        const d = await getOrderDetail(companyId, order.id);
        return {
          result: JSON.stringify({
            ok: true,
            codigo: order.orderCode,
            estado: d.status,
            pago: d.paymentStatus,
            total: d.total,
            ...(d.totalAmount != null ? { pagado: d.paidAmount, saldo: d.balanceAmount } : {}),
            envio: { tipo: d.deliveryType, courier: d.courier, agencia: d.agencyName, guia: d.trackingCode, clave: d.pickupKey, costo: d.shippingAmount },
            ...(estado
              ? {
                  aviso: avisar
                    ? noticeText(u?.notice) ?? "ese estado no tiene aviso al cliente"
                    : "no se avisó al cliente (pasa avisar=true para enviarlo)",
                }
              : {}),
          }),
          wrote: true,
        };
      } catch (err) {
        return {
          result: JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : "no se pudo actualizar",
            ...(wroteShipping ? { nota: "los datos de envío SÍ se guardaron; falló el cambio de estado" } : {}),
          }),
          wrote: wroteShipping,
        };
      }
    }

    case "registrar_pago_pedido": {
      const codigo = asStr(args.codigo) ?? "";
      const monto = Number(args.monto);
      if (!Number.isFinite(monto) || monto <= 0) return { result: JSON.stringify({ ok: false, error: "monto inválido: indica un número mayor a 0" }), wrote: false };
      const KINDS: PaymentKind[] = ["ADELANTO", "SALDO", "TOTAL", "OTRO"];
      const tipoRaw = (asStr(args.tipo) ?? "").toUpperCase();
      if (tipoRaw && !KINDS.includes(tipoRaw as PaymentKind)) return { result: JSON.stringify({ ok: false, error: `tipo inválido; usa ${KINDS.join(" | ")}` }), wrote: false };
      const order = await findOrderRef(companyId, codigo);
      if (!order) return { result: JSON.stringify({ ok: false, error: `pedido «${codigo}» no encontrado` }), wrote: false };
      try {
        const r = await registerOrderPayment(companyId, order.id, {
          amount: monto,
          method: asStr(args.metodo) ?? null,
          note: asStr(args.nota) ?? null,
          kind: (tipoRaw || undefined) as PaymentKind | undefined,
          source: "COPILOTO",
          createdBy: "copiloto",
        });
        return {
          result: JSON.stringify({
            ok: true,
            codigo: order.orderCode,
            registrado: { monto: r.payment.amount, tipo: r.payment.kind },
            estado: r.order.status,
            pago: r.order.paymentStatus,
            total: r.order.totalAmount,
            pagado: r.order.paidAmount,
            saldo: r.order.balanceAmount,
            pagadoCompleto: r.payment.fullyPaid,
            aviso: noticeText(r.notice) ?? "sin aviso al cliente",
            nota: "Si el chat estaba pausado por este pago, el bot ya quedó reactivado.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo registrar el pago" }), wrote: false };
      }
    }

    case "buscar_agencias": {
      const query = (asStr(args.consulta) ?? "").trim().slice(0, 120);
      if (!query) return { result: JSON.stringify({ ok: false, error: "indica consulta: la zona (departamento, provincia o distrito) o el nombre de la agencia" }), wrote: false };
      try {
        const r = await searchAgencies({ query, offset: Math.max(0, Number(args.offset) || 0), limit: 8 });
        return {
          result: JSON.stringify({
            ok: true,
            total: r.total,
            siguienteOffset: r.siguienteOffset,
            resultados: r.results,
            nota: r.results.length
              ? `${r.total} agencia(s) coinciden${r.hayMas ? `; más con offset=${r.siguienteOffset}` : ""}. Las de coincidencia 'debil' solo se parecen. El id sirve para actualizar_pedido agenciaId.`
              : "Sin agencias para esa búsqueda. Prueba con el distrito o la provincia. Si el catálogo está vacío, ver_configuracion → envios.catalogoAgencias lo indica (se sincroniza solo cada 24 h).",
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo buscar" }), wrote: false };
      }
    }

    case "configurar_envios": {
      const data = args.data;
      if (!data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) {
        return { result: JSON.stringify({ ok: false, error: "data vacío: indica qué cambiar (enabled, types, charge, askDocument, pickupKeyRelease, handoffOnOrder, notifications)" }), wrote: false };
      }
      try {
        const s = await patchShippingConfig(companyId, data);
        return {
          result: JSON.stringify({
            ok: true,
            enabled: s.config.enabled,
            conEstaConfiguracion: s.summary,
            config: s.config,
            nota: s.config.enabled
              ? "Guardado. Cuándo ofrecer cada tipo de entrega y cómo pedir el adelanto se redacta en el prompt del agente (configurar_agente). Los avisos apagados no se envían."
              : "Guardado, pero «Envíos» sigue APAGADO (enabled=false): el agente toma pedidos y cobra como siempre.",
          }),
          wrote: true,
        };
      } catch (err) {
        const zodIssues = (err as { issues?: Array<{ path?: unknown[]; message?: string }> }).issues;
        const msg = Array.isArray(zodIssues)
          ? zodIssues.slice(0, 5).map((i) => `${(i.path ?? []).join(".")}: ${i.message}`).join("; ")
          : err instanceof Error ? err.message : "no se pudo guardar";
        return { result: JSON.stringify({ ok: false, error: msg }), wrote: false };
      }
    }

    case "crear_cita": {
      try {
        const ref = await findCustomerRef(companyId, args.cliente);
        const sref = asStr(args.servicio) ?? "";
        const products = await prisma.product.findMany({ where: { companyId, active: true }, select: { id: true, name: true } });
        const p = products.find((x) => x.id === sref || x.name.trim().toLowerCase() === sref.trim().toLowerCase());
        if (!p) return { result: JSON.stringify({ ok: false, error: `servicio «${sref}» no encontrado` }), wrote: false };
        const b = await createBooking({ companyId, customerId: ref.id, productId: p.id, startsAt: asStr(args.inicio) ?? null, modality: asStr(args.modalidad) ?? null, notes: asStr(args.notas) ?? null, source: "copiloto" });
        return { result: JSON.stringify({ ok: true, cita: { codigo: (b as { bookingCode?: string }).bookingCode ?? null, estado: (b as { status?: string }).status ?? null, inicio: (b as { startsAt?: Date | null }).startsAt ?? null, calendario: (b as { calendar?: unknown }).calendar ?? null } }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo crear" }), wrote: false };
      }
    }

    case "actualizar_cita": {
      const codigo = asStr(args.codigo) ?? "";
      const booking = await prisma.serviceBooking.findFirst({ where: { companyId, OR: [{ id: /^[0-9a-f-]{36}$/i.test(codigo) ? codigo : "00000000-0000-0000-0000-000000000000" }, { bookingCode: codigo }] }, select: { id: true, bookingCode: true } });
      if (!booking) return { result: JSON.stringify({ ok: false, error: `cita «${codigo}» no encontrada` }), wrote: false };
      try {
        const inicio = asStr(args.inicio);
        if (inicio) await rescheduleBooking(companyId, booking.id, inicio);
        const estado = (asStr(args.estado) ?? "").toUpperCase() as ServiceBookingStatus;
        const VALID: ServiceBookingStatus[] = ["SOLICITADA", "CONFIRMADA", "CANCELADA", "COMPLETADA"];
        if (estado) {
          if (!VALID.includes(estado)) return { result: JSON.stringify({ ok: false, error: `estado inválido; usa ${VALID.join(" | ")}` }), wrote: false };
          await updateBookingStatus(companyId, booking.id, estado);
        }
        if (!inicio && !estado) return { result: JSON.stringify({ ok: false, error: "indica estado o inicio" }), wrote: false };
        return { result: JSON.stringify({ ok: true, codigo: booking.bookingCode }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo actualizar" }), wrote: false };
      }
    }

    case "bloquear_horario": {
      try {
        if (args.listar === true) {
          const blocks = await listScheduleBlocks(companyId);
          return { result: JSON.stringify({ bloqueos: blocks }), wrote: false };
        }
        const quitar = asStr(args.quitarId);
        if (quitar) {
          await deleteScheduleBlock(companyId, quitar);
          return { result: JSON.stringify({ ok: true, eliminado: quitar }), wrote: true };
        }
        const inicio = asStr(args.inicio); const fin = asStr(args.fin);
        if (!inicio || !fin) return { result: JSON.stringify({ ok: false, error: "indica inicio y fin (ISO), o listar=true, o quitarId" }), wrote: false };
        const b = await createScheduleBlock(companyId, { startsAt: inicio, endsAt: fin, reason: asStr(args.motivo) ?? null });
        return { result: JSON.stringify({ ok: true, bloqueo: b }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo bloquear" }), wrote: false };
      }
    }

    case "listar_citas": {
      const bookings = await listBookings(companyId, {
        status: asStr(args.estado)?.toUpperCase() as never,
        from: args.desde ? new Date(String(args.desde)) : undefined,
        to: args.hasta ? new Date(String(args.hasta)) : undefined,
      });
      const rows = bookings.slice(0, 100).map((b) => ({
        id: b.id,
        codigo: b.bookingCode,
        estado: b.status,
        inicio: b.startsAt,
        fin: b.endsAt,
        servicio: b.product?.name ?? null,
        cliente: { nombre: b.customer?.name ?? null, phone: b.customer?.phone ?? null },
      }));
      return { result: JSON.stringify({ total: bookings.length, mostrados: rows.length, items: rows }), wrote: false };
    }

    case "ver_eventos_meta": {
      const cfg = await getMetaCapiConfig(companyId);
      const data = await listMetaEvents(companyId, Number(args.limite) || 20);
      return {
        result: JSON.stringify({
          conversionsApiActiva: cfg.enabled,
          reportaVentasSinClic: cfg.reportWithoutClick,
          ultimoResultado: cfg.lastResult,
          ultimos30Dias: { enviadas: data.last30Days.SENT, pendientes: data.last30Days.PENDING, fallidas: data.last30Days.FAILED, omitidas: data.last30Days.SKIPPED },
          eventos: data.events.map((e) => ({
            fecha: e.createdAt,
            canal: e.kind === "STORE" ? "tienda web" : "chat",
            atribucionHeredadaDeLaTienda: e.viaStoreVisit,
            estado: e.status,
            motivo: e.lastError,
            anuncio: e.adTitle ?? e.adSourceId,
            conClicDeAnuncio: e.hasClick,
            monto: e.value,
            moneda: e.currency,
            intentos: e.attempts,
            cliente: e.customer ? e.customer.name ?? e.customer.phone : null,
          })),
          nota: cfg.enabled
            ? "SKIPPED casi siempre es un cliente que no llegó desde un anuncio. FAILED con reintento pendiente se reenvía solo. atribucionHeredadaDeLaTienda=true: venta del chat o aprobada a mano de un cliente que visitó la tienda web en los últimos 7 días; se reportó con los datos de esa visita y su anuncio."
            : "Conversions API está apagada: no se envía nada a Meta. Se configura en Integraciones → Meta (el token solo se pega en el panel).",
        }),
        wrote: false,
      };
    }

    case "ver_catalogo_anuncios": {
      const entries = await listAdCatalog(companyId);
      const [tags, boards, columns] = await Promise.all([
        prisma.customerTag.findMany({ where: { companyId }, select: { id: true, name: true } }),
        prisma.crm.findMany({ where: { companyId }, select: { id: true, name: true } }),
        prisma.crmColumn.findMany({ where: { crm: { companyId } }, select: { id: true, name: true } }),
      ]);
      const nameOf = (list: { id: string; name: string }[], id: string | null | undefined) => (id ? list.find((x) => x.id === id)?.name ?? null : null);
      return {
        result: JSON.stringify({
          total: entries.length,
          items: entries.map((e) => ({
            id: e.id,
            description: e.description,
            matchers: e.matchers,
            producto: e.product?.name ?? null,
            etiquetas: (e.tagIds ?? []).map((id) => nameOf(tags, id)).filter(Boolean),
            tablero: nameOf(boards, e.crmId),
            columna: nameOf(columns, e.crmColumnId),
          })),
          nota: "etiquetas/tablero/columna se aplican cada vez que alguien escribe desde ese anuncio (lead nuevo o cliente que vuelve por él); los flujos pueden dispararse con trigger onAdLead.",
        }),
        wrote: false,
      };
    }

    case "configurar_anuncio": {
      const id = asStr(args.id);
      if (args.eliminar === true) {
        if (!id) return { result: JSON.stringify({ ok: false, error: "falta id para eliminar" }), wrote: false };
        await deleteAdCatalogEntry(companyId, id);
        return { result: JSON.stringify({ ok: true, nota: "Entrada del catálogo eliminada." }), wrote: true };
      }
      // Vínculo a producto: por productId directo (infalible) o por nombre con
      // match TOLERANTE — los nombres guardados pueden traer espacios al inicio
      // o dobles espacios (el equals exacto fallaba sin salida para el modelo).
      let productId: string | null | undefined;
      if (asStr(args.productId)?.trim()) {
        const pid = asStr(args.productId)!.trim();
        const product = await prisma.product.findFirst({ where: { id: pid, companyId }, select: { id: true } });
        if (!product) {
          return { result: JSON.stringify({ ok: false, error: "productId no encontrado; usa un id de listar_productos" }), wrote: false };
        }
        productId = product.id;
      } else if (args.productName !== undefined) {
        const name = String(args.productName ?? "").trim();
        if (!name) {
          productId = null;
        } else {
          const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
          const wanted = norm(name);
          const products = await prisma.product.findMany({
            where: { companyId },
            select: { id: true, name: true },
            take: 300,
          });
          let matches = products.filter((p) => norm(p.name) === wanted);
          if (!matches.length) matches = products.filter((p) => norm(p.name).includes(wanted));
          if (matches.length === 1) {
            productId = matches[0].id;
          } else {
            return {
              result: JSON.stringify({
                ok: false,
                error: matches.length
                  ? `varios productos coinciden con "${name}" — usa productId de listar_productos`
                  : `no encontré un producto que coincida con "${name}" — usa productId de listar_productos`,
                productosDisponibles: products.map((p) => ({ id: p.id, name: p.name })),
              }),
              wrote: false,
            };
          }
        }
      }
      const matchers = asStrList(args.matchers);
      // Acciones CRM al llegar: etiquetas (nombres/ids; []/null quita) y tablero+columna (null quita).
      let crmActions: { tagIds?: string[]; crmId?: string | null; crmColumnId?: string | null } = {};
      try {
        if (args.etiquetas !== undefined) crmActions.tagIds = args.etiquetas === null ? [] : (await tagIdsByName(companyId, args.etiquetas)) ?? [];
        if (args.tablero === null || args.columna === null) crmActions = { ...crmActions, crmId: null, crmColumnId: null };
        else if (args.tablero !== undefined || args.columna !== undefined) {
          const bc = await resolveBoardColumn(companyId, asStr(args.tablero), asStr(args.columna));
          crmActions = { ...crmActions, crmId: bc.crmId, crmColumnId: bc.crmColumnId };
        }
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "acciones CRM inválidas" }), wrote: false };
      }
      const entryOut = (e: Awaited<ReturnType<typeof createAdCatalogEntry>>) => ({
        id: e.id,
        description: e.description,
        matchers: e.matchers,
        producto: e.product?.name ?? null,
        etiquetas: e.tagIds?.length ?? 0,
        tablero: e.crmId ?? null,
        columna: e.crmColumnId ?? null,
      });
      if (id) {
        const updated = await updateAdCatalogEntry(companyId, id, {
          ...(args.description !== undefined ? { description: String(args.description) } : {}),
          ...(matchers ? { matchers } : {}),
          ...(productId !== undefined ? { productId } : {}),
          ...crmActions,
        });
        return { result: JSON.stringify({ ok: true, entry: entryOut(updated), nota: "ver_catalogo_anuncios muestra etiquetas/columna con nombres." }), wrote: true };
      }
      const created = await createAdCatalogEntry(companyId, {
        description: String(args.description ?? ""),
        matchers: matchers ?? [],
        ...(productId !== undefined ? { productId } : {}),
        ...crmActions,
      });
      return { result: JSON.stringify({ ok: true, entry: entryOut(created), nota: "ver_catalogo_anuncios muestra etiquetas/columna con nombres." }), wrote: true };
    }

    case "listar_campanas": {
      const campaigns = await listCampaigns(companyId);
      return { result: JSON.stringify({ total: campaigns.length, items: campaigns }), wrote: false };
    }

    case "crear_campana": {
      const name = String(args.name ?? "").trim();
      if (!name) return { result: JSON.stringify({ ok: false, error: "falta el nombre de la campaña" }), wrote: false };
      const rawMsgs = Array.isArray(args.mensajes) ? args.mensajes : [];
      const VALID_TYPES = new Set(["text", "image", "video", "audio", "document", "sticker"]);
      const messages: CampaignMessageItem[] = rawMsgs
        .map((m) => {
          const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
          const type = VALID_TYPES.has(String(o.type ?? "")) ? (String(o.type) as CampaignMessageItem["type"]) : "text";
          return { type, text: asStr(o.text) ?? undefined, mediaUrl: asStr(o.mediaUrl) ?? undefined };
        })
        .filter((m) => m.text || m.mediaUrl)
        .slice(0, 10);
      if (!messages.length) {
        return { result: JSON.stringify({ ok: false, error: "la campaña necesita al menos un mensaje (text o mediaUrl)" }), wrote: false };
      }
      const recipients = await resolveCampaignAudience(companyId, (args.audiencia ?? {}) as Record<string, unknown>);
      if (!recipients.length) {
        return {
          result: JSON.stringify({
            ok: false,
            error:
              "La audiencia quedó vacía. Revisa los filtros (tagIds reales de ver_crm, funnelStatus NUEVO|INTERESADO|ESPERANDO_PAGO|PAGADO|ENTREGADO, adSourceId del catálogo de anuncios) o pasa phones explícitos.",
          }),
          wrote: false,
        };
      }
      const cfg = parseSendConfig({ ...DEFAULT_SEND_CONFIG, ...((args.sendConfig && typeof args.sendConfig === "object" ? args.sendConfig : {}) as Record<string, unknown>) });
      try {
        const actions: CampaignAction[] = Array.isArray(args.pasos) && args.pasos.length
          ? await resolveCampaignSteps(companyId, args.pasos, messages)
          : [{ type: "send-message", messages }];
        const ctxTags = (await tagIdsByName(companyId, args.etiquetasContexto)) ?? (Array.isArray(args.contextTagIds) ? args.contextTagIds.map((t) => String(t)).filter(Boolean) : undefined);
        const ctxRemove = await tagIdsByName(companyId, args.quitarEtiquetasContexto);
        const created = await createCampaign(companyId, { name });
        await updateCampaign(companyId, created.id, {
          actions,
          sendConfig: cfg,
          audience: { recipients },
          ...(args.contextProductId !== undefined ? { contextProductId: asStr(args.contextProductId) ?? null } : {}),
          ...(ctxTags ? { contextTagIds: ctxTags } : {}),
          ...(ctxRemove ? { contextRemoveTagIds: ctxRemove } : {}),
        });
        const lineas = await campaignLinesPreview(companyId, created.id).catch(() => null);
        return {
          result: JSON.stringify({
            ok: true,
            campaignId: created.id,
            estado: "BORRADOR",
            totalContactos: recipients.length,
            ...(lineas?.hasLines ? describeLineSplit(lineas) : {}),
            resumenDeEnvio: describeSendPlan(cfg, recipients.length, actions),
            nota:
              "Campaña creada EN BORRADOR: aún NO envía nada. Muéstrale al usuario el total de contactos y el resumen; recomiéndale una prueba con enviar_prueba_campana a su propio número, y lanza con iniciar_campana SOLO cuando él confirme explícitamente.",
          }),
          wrote: true,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo crear la campaña";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "actualizar_campana": {
      const campaignId = asStr(args.campaignId) ?? "";
      const data = (args.data ?? {}) as LooseData;
      if (!campaignId) return { result: JSON.stringify({ ok: false, error: "falta campaignId" }), wrote: false };
      try {
        const current = (await listCampaigns(companyId)).find((c) => c.id === campaignId);
        if (!current) return { result: JSON.stringify({ ok: false, error: "campaña no encontrada" }), wrote: false };
        const patch: Parameters<typeof updateCampaign>[2] = {};
        if (asStr(data.name)) patch.name = asStr(data.name) as string;
        if (Array.isArray(data.pasos) && data.pasos.length) patch.actions = await resolveCampaignSteps(companyId, data.pasos, []);
        if (data.audiencia && typeof data.audiencia === "object") {
          const recipients = await resolveCampaignAudience(companyId, data.audiencia as Record<string, unknown>);
          if (!recipients.length) return { result: JSON.stringify({ ok: false, error: "La audiencia quedó vacía." }), wrote: false };
          patch.audience = { recipients };
        }
        if (data.sendConfig && typeof data.sendConfig === "object") patch.sendConfig = parseSendConfig({ ...((current as { sendConfig?: Record<string, unknown> }).sendConfig ?? {}), ...(data.sendConfig as Record<string, unknown>) });
        if (data.contextProductId !== undefined) patch.contextProductId = asStr(data.contextProductId) ?? null;
        const ctxTags = await tagIdsByName(companyId, data.etiquetasContexto);
        if (ctxTags) patch.contextTagIds = ctxTags;
        const ctxRemove = await tagIdsByName(companyId, data.quitarEtiquetasContexto);
        if (ctxRemove) patch.contextRemoveTagIds = ctxRemove;
        const updated = await updateCampaign(companyId, campaignId, patch);
        return { result: JSON.stringify({ ok: true, campaignId: updated.id, estado: updated.status, nota: "Campaña actualizada (lo no enviado se conservó)." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo actualizar" }), wrote: false };
      }
    }

    case "eliminar_campana": {
      const campaignId = asStr(args.campaignId) ?? "";
      if (!campaignId) return { result: JSON.stringify({ ok: false, error: "falta campaignId" }), wrote: false };
      try {
        await deleteCampaign(companyId, campaignId);
        return { result: JSON.stringify({ ok: true }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo eliminar" }), wrote: false };
      }
    }

    case "aprobar_comprobante":
    case "asociar_comprobante": {
      const receiptId = asStr(args.receiptId) ?? "";
      if (!receiptId) return { result: JSON.stringify({ ok: false, error: "falta receiptId" }), wrote: false };
      let productId: string | null = null;
      const prodRef = asStr(args.producto);
      if (prodRef) {
        const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } });
        const p = products.find((x) => x.id === prodRef || x.name.trim().toLowerCase() === prodRef.trim().toLowerCase());
        if (!p) return { result: JSON.stringify({ ok: false, error: `producto «${prodRef}» no encontrado` }), wrote: false };
        productId = p.id;
      }
      const phone = asStr(args.telefonoPagador)?.replace(/\D/g, "") || null;
      try {
        // Pago suelto de un pedido de la tienda web: se aprueba y entrega por la tienda.
        const pedidoWeb = name === "aprobar_comprobante" ? asStr(args.pedidoWeb) : null;
        if (pedidoWeb) {
          const { approveReceiptForStoreOrder } = await import("../storefront/store-loose-payments.service");
          await approveReceiptForStoreOrder(companyId, receiptId, pedidoWeb, { mode: "MANUAL", via: "MCP" });
          return { result: JSON.stringify({ ok: true, estado: "APROBADO", nota: "Pago unido a su pedido de la tienda web: quedó aprobado, la entrega salió por la tienda (correo y WhatsApp si dejó número) y la compra se reportó a Meta con los datos de su visita." }), wrote: true };
        }
        let chosenOrderId: string | null = null;
        const pedidoRef = name === "aprobar_comprobante" ? asStr(args.pedido) : null;
        if (pedidoRef) {
          const o = await findOrderRef(companyId, pedidoRef);
          if (!o) return { result: JSON.stringify({ ok: false, error: `pedido «${pedidoRef}» no encontrado` }), wrote: false };
          chosenOrderId = o.id;
        }
        const r = name === "aprobar_comprobante" ? await approveReceipt(companyId, receiptId, productId, phone, chosenOrderId, "MCP") : await associateReceiptProduct(companyId, receiptId, productId, phone);
        const entrega =
          name === "aprobar_comprobante"
            ? await deliverApprovedReceipt(companyId, receiptId).catch((err) => ({ delivered: false, sent: 0, reason: err instanceof Error ? err.message : "no se pudo entregar", manualNeeded: [], outOfStock: [] }))
            : null;
        if (entrega) {
          return {
            result: JSON.stringify({
              ok: true,
              estado: (r as { status?: string }).status ?? null,
              entrega: entrega.delivered ? { enviada: true, mensajes: entrega.sent } : { enviada: false, motivo: entrega.reason },
              nota: entrega.delivered
                ? "Comprobante aprobado y entrega enviada por el chat (queda nota 📦 en la conversación)."
                : `Comprobante aprobado, pero la entrega NO se envió: ${entrega.reason}. Si corresponde, envíala con enviar_respuesta_rapida (respuesta de entrega).`,
            }),
            wrote: true,
          };
        }
        return { result: JSON.stringify({ ok: true, estado: (r as { status?: string }).status ?? null, nota: name === "aprobar_comprobante" ? "Comprobante aprobado: cuenta como venta y dispara la entrega configurada." : "Comprobante asociado." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo procesar" }), wrote: false };
      }
    }

    case "rechazar_comprobante":
    case "ignorar_comprobante": {
      const receiptId = asStr(args.receiptId) ?? "";
      if (!receiptId) return { result: JSON.stringify({ ok: false, error: "falta receiptId" }), wrote: false };
      try {
        const r = name === "rechazar_comprobante" ? await rejectReceipt(companyId, receiptId, asStr(args.motivo) ?? "rechazado por el dueño") : await ignoreReceipt(companyId, receiptId);
        return { result: JSON.stringify({ ok: true, estado: (r as { status?: string }).status ?? null }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo procesar" }), wrote: false };
      }
    }

    case "enviar_prueba_campana": {
      const phone = String(args.phone ?? "").replace(/\D/g, "");
      if (phone.length < 8) return { result: JSON.stringify({ ok: false, error: "teléfono de prueba inválido" }), wrote: false };
      try {
        const tested = await testCampaign(companyId, String(args.campaignId ?? ""), phone, undefined, asStr(args.linea) ?? null);
        const via = "linea" in tested && tested.linea ? ` por la línea ${tested.linea}` : "";
        const noChat = "sinChat" in tested && tested.sinChat ? " Ese número no tiene chat en esa línea: salieron solo los mensajes, sin etiquetas ni CRM." : "";
        return {
          result: JSON.stringify({ ok: true, ...("linea" in tested ? { linea: tested.linea } : {}), nota: `Prueba enviada a ${phone}${via}.${noChat} Pide al usuario verificar cómo llegó antes de lanzar.` }),
          wrote: true,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo enviar la prueba";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "iniciar_campana": {
      try {
        const started = await startCampaign(companyId, String(args.campaignId ?? ""));
        return {
          result: JSON.stringify({
            ok: true,
            estado: started?.status ?? "RUNNING",
            totalContactos: started?.totalCount ?? undefined,
            nota: "Campaña LANZADA: el envío masivo está en curso. El progreso en vivo se ve en el panel (Campañas).",
          }),
          wrote: true,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "no se pudo iniciar la campaña";
        return { result: JSON.stringify({ ok: false, error: message }), wrote: false };
      }
    }

    case "previsualizar_audiencia_campana": {
      const audiencia = (args.audiencia && typeof args.audiencia === "object" ? args.audiencia : {}) as Record<string, unknown>;
      const excludeMuted = typeof args.excludeMuted === "boolean" ? args.excludeMuted : true;
      const raw = await resolveCampaignAudience(companyId, audiencia);
      const { recipients, excluded } = filterAudience(raw, await buildExclusionSets(companyId, excludeMuted));
      const lineSplit = await audienceLineSplit(companyId, recipients.map((r) => r.phone)).catch(() => null);
      return {
        result: JSON.stringify({
          totalSeleccionados: raw.length,
          totalQueRecibiran: lineSplit ? recipients.length - lineSplit.sinLinea - lineSplit.lineaApagada : recipients.length,
          ...(lineSplit ? describeLineSplit(lineSplit) : {}),
          excluidos: { noContactar: excluded.optOut, atencionHumana: excluded.muted, duplicados: excluded.duplicates, invalidos: excluded.invalid },
          muestra: recipients.slice(0, 10).map((r) => ({ phone: r.phone, name: r.name ?? null })),
          nota: recipients.length ? "Muestra el total al dueño antes de crear_campana." : "Nadie recibiría la campaña: revisa los filtros.",
        }),
        wrote: false,
      };
    }

    case "ver_campana": {
      const campaignId = asStr(args.campaignId) ?? "";
      if (!campaignId) return { result: JSON.stringify({ ok: false, error: "falta campaignId" }), wrote: false };
      try {
        const c = await getCampaign(companyId, campaignId);
        const recipients = await listRecipients(companyId, campaignId);
        const pending = recipients.filter((r) => r.status === "PENDING" || r.status === "SENDING").length;
        const failed = recipients.filter((r) => r.status === "FAILED").slice(-10).map((r) => ({ phone: r.phone, motivo: r.error }));
        const skipped = recipients.filter((r) => r.status === "SKIPPED");
        const sent24h = recipients.filter((r) => r.status === "SENT" && r.sentAt && Date.now() - new Date(r.sentAt).getTime() < 86_400_000).length;
        return {
          result: JSON.stringify({
            campaignId: c.id,
            nombre: c.name,
            estado: c.status,
            situacion: describePauseReason(c.status, c.pauseReason, c.nextSendAt),
            progreso: { total: c.totalCount, enviados: c.sentCount, fallidos: c.failedCount, pendientes: pending, enviadosUltimas24h: sent24h },
            pasos: await describeCampaignSteps(companyId, c.actions),
            ritmo: c.sendConfig,
            resumenDeEnvio: describeSendPlan(c.sendConfig, c.status === "DRAFT" ? c.audience.recipients.length : pending, c.actions),
            contactosEnBorrador: c.status === "DRAFT" ? c.audience.recipients.length : undefined,
            ultimosFallidos: failed,
            ...(skipped.length ? { omitidos: skipped.length, ultimosOmitidos: skipped.slice(-10).map((r) => ({ phone: r.phone, motivo: r.error })) } : {}),
            inicio: c.startedAt,
            fin: c.completedAt,
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer la campaña" }), wrote: false };
      }
    }

    case "pausar_campana":
    case "reanudar_campana":
    case "cancelar_campana": {
      const campaignId = asStr(args.campaignId) ?? "";
      if (!campaignId) return { result: JSON.stringify({ ok: false, error: "falta campaignId" }), wrote: false };
      try {
        const c =
          name === "pausar_campana" ? await pauseCampaign(companyId, campaignId)
          : name === "reanudar_campana" ? await resumeCampaign(companyId, campaignId)
          : await cancelCampaign(companyId, campaignId);
        const pending = Math.max(0, c.totalCount - c.sentCount - c.failedCount);
        const nota =
          name === "pausar_campana" ? `Campaña pausada: quedan ${pending} contacto(s) sin enviar. reanudar_campana para continuar.`
          : name === "reanudar_campana" ? `Campaña reanudada: continúa con ${pending} contacto(s) pendiente(s). ${describeSendPlan(c.sendConfig, pending, c.actions)}`
          : `Campaña cancelada: ${pending} contacto(s) NO recibirán el mensaje; lo enviado (${c.sentCount}) queda.`;
        return { result: JSON.stringify({ ok: true, estado: c.status, enviados: c.sentCount, fallidos: c.failedCount, pendientes: pending, nota }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar el estado" }), wrote: false };
      }
    }

    case "gestionar_suscripcion": {
      const accion = asStr(args.accion) ?? "";
      try {
        if (accion === "crear") {
          const ref = await findCustomerRef(companyId, args.cliente);
          const pref = asStr(args.producto) ?? "";
          const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } });
          const p = products.find((x) => x.id === pref || x.name.trim().toLowerCase() === pref.trim().toLowerCase());
          const sub = await createSubscription(companyId, {
            customerId: ref.id,
            productId: p?.id ?? null,
            productName: p?.name ?? (pref || null),
            planLabel: asStr(args.plan) ?? null,
            expiresAt: asStr(args.vence) ?? null,
            durationDays: Number(args.duracionDias) || null,
            amount: asStr(args.monto) ?? null,
            note: asStr(args.nota) ?? null,
            source: "MANUAL",
          });
          return { result: JSON.stringify({ ok: true, subscriptionId: (sub as { id?: string }).id ?? null, vence: (sub as { expiresAt?: Date | null }).expiresAt ?? null }), wrote: true };
        }
        const id = asStr(args.subscriptionId) ?? "";
        if (!id) return { result: JSON.stringify({ ok: false, error: "falta subscriptionId" }), wrote: false };
        if (accion === "renovar") { const r = await markRenewed(companyId, id); return { result: JSON.stringify({ ok: true, vence: (r as { expiresAt?: Date | null }).expiresAt ?? null }), wrote: true }; }
        if (accion === "cancelar") { await markCancelled(companyId, id); return { result: JSON.stringify({ ok: true }), wrote: true }; }
        return { result: JSON.stringify({ ok: false, error: "accion inválida: crear | renovar | cancelar" }), wrote: false };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo procesar" }), wrote: false };
      }
    }

    case "ver_inventario_streaming": {
      const productId = asStr(args.productId);
      const [stats, products] = await Promise.all([credentialStats(companyId), prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } })]);
      const resumen = Object.entries(stats).map(([pid, st]) => ({ productId: pid, producto: products.find((p) => p.id === pid)?.name ?? pid, ...st }));
      const mask = (v: string | null | undefined) => (v ? `${v.slice(0, 2)}…${v.slice(-1)}` : null);
      const items = productId ? (await listCredentials(companyId, productId)).map((c) => ({ id: c.id, estado: c.status, perfil: c.optionLabel, email: c.email, usuario: c.username, password: mask(c.password), profileName: c.profileName, pin: mask(c.pin), nota: c.note })) : undefined;
      return { result: JSON.stringify({ resumen, ...(items ? { items } : {}) }), wrote: false };
    }

    case "actualizar_inventario_streaming": {
      const accion = asStr(args.accion) ?? "";
      try {
        if (accion === "agregar") {
          const pref = asStr(args.producto) ?? "";
          const products = await prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } });
          const p = products.find((x) => x.id === pref || x.name.trim().toLowerCase() === pref.trim().toLowerCase());
          if (!p) return { result: JSON.stringify({ ok: false, error: `producto «${pref}» no encontrado` }), wrote: false };
          const items = (Array.isArray(args.items) ? args.items : []).map((it) => {
            const o = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
            return { optionLabel: asStr(o.optionLabel) ?? null, email: asStr(o.email) ?? null, username: asStr(o.username) ?? null, password: asStr(o.password) ?? null, profileName: asStr(o.profileName) ?? null, pin: asStr(o.pin) ?? null, extra: asStr(o.extra) ?? null, note: asStr(o.note) ?? null };
          });
          if (!items.length) return { result: JSON.stringify({ ok: false, error: "items vacío" }), wrote: false };
          const created = await createCredentials(companyId, p.id, items);
          return { result: JSON.stringify({ ok: true, agregadas: Array.isArray(created) ? created.length : items.length }), wrote: true };
        }
        const id = asStr(args.credentialId) ?? "";
        if (!id) return { result: JSON.stringify({ ok: false, error: "falta credentialId" }), wrote: false };
        if (accion === "eliminar") { await deleteCredential(companyId, id); return { result: JSON.stringify({ ok: true }), wrote: true }; }
        if (accion === "editar") {
          const d = (args.data ?? {}) as LooseData;
          const u = await updateCredential(companyId, id, {
            ...(d.optionLabel !== undefined ? { optionLabel: asStr(d.optionLabel) ?? null } : {}),
            ...(d.email !== undefined ? { email: asStr(d.email) ?? null } : {}),
            ...(d.username !== undefined ? { username: asStr(d.username) ?? null } : {}),
            ...(d.password !== undefined ? { password: asStr(d.password) ?? null } : {}),
            ...(d.profileName !== undefined ? { profileName: asStr(d.profileName) ?? null } : {}),
            ...(d.pin !== undefined ? { pin: asStr(d.pin) ?? null } : {}),
            ...(d.note !== undefined ? { note: asStr(d.note) ?? null } : {}),
            ...(d.status !== undefined ? { status: String(d.status).toUpperCase() } : {}),
          });
          return { result: JSON.stringify({ ok: true, estado: (u as { status?: string }).status ?? null }), wrote: true };
        }
        return { result: JSON.stringify({ ok: false, error: "accion inválida: agregar | editar | eliminar" }), wrote: false };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo procesar" }), wrote: false };
      }
    }

    case "configurar_reportes": {
      try {
        const current = await getReportConfig(companyId);
        const d = (args.data ?? null) as LooseData | null;
        let cfg = current;
        if (d && Object.keys(d).length) {
          cfg = { ...(await updateReportConfig(companyId, {
            email: d.email !== undefined ? (asStr(d.email) ?? null) : current.email,
            waPhone: d.waPhone !== undefined ? (asStr(d.waPhone) ?? null) : current.waPhone,
            dailyEnabled: typeof d.dailyEnabled === "boolean" ? d.dailyEnabled : current.dailyEnabled,
            weeklyEnabled: typeof d.weeklyEnabled === "boolean" ? d.weeklyEnabled : current.weeklyEnabled,
            monthlyEnabled: typeof d.monthlyEnabled === "boolean" ? d.monthlyEnabled : current.monthlyEnabled,
            sendHour: d.sendHour !== undefined ? Number(d.sendHour) : current.sendHour,
          })), mailerEnabled: current.mailerEnabled };
        }
        const prueba = asStr(args.prueba);
        const test = prueba === "daily" || prueba === "weekly" || prueba === "monthly" ? await sendReport(companyId, prueba) : null;
        return { result: JSON.stringify({ ok: true, config: cfg, ...(test ? { prueba: test } : {}) }), wrote: Boolean(d && Object.keys(d).length) || Boolean(test) };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo procesar" }), wrote: false };
      }
    }

    case "listar_flujos": {
      const flujos = (await listFlows(companyId)).map((f) => ({
        id: f.id,
        nombre: f.name,
        descripcion: f.description,
        activo: f.isActive,
        disparador: describeTrigger(f.trigger),
        bloques: f.nodeCount,
        link: `/flujos/${f.id}`,
      }));
      return { result: JSON.stringify({ flujos, nota: "ver_flujo muestra los bloques de uno; crear_flujo / editar_flujo los crean o cambian (nacen inactivos); activar_flujo los enciende." }), wrote: false };
    }

    case "ver_bloques_flujo": {
      const [contexto, company] = await Promise.all([
        buildBusinessContext(companyId),
        prisma.company.findUnique({ where: { id: companyId }, select: { botMode: true } }),
      ]);
      return {
        result: [
          NODE_DOCS,
          "",
          HARD_RULES,
          "",
          AUTHORING_HINTS,
          "",
          AUTHORING_EXAMPLE,
          "",
          `DATOS REALES DEL NEGOCIO:\n${contexto}`,
          "",
          `MODO DEL BOT: ${company?.botMode ?? "AI"}. ${
            company?.botMode === "FLOW"
              ? "Los flujos responden; si ninguno se dispara el bot calla. Para que el agente IA continúe tras el flujo, pasa a HYBRID (configurar_empresa botMode)."
              : company?.botMode === "HYBRID"
                ? "El flujo va primero; si ninguno se dispara responde el agente IA. Termina los flujos de calificación con el bloque to-agent (y una note para el agente) en vez de handoff, salvo que el dueño quiera atender él."
                : "Los flujos NO corren: pasa a FLOW (solo flujos) o HYBRID (flujo + agente IA) con configurar_empresa botMode."
          }`,
        ].join("\n"),
        wrote: false,
      };
    }

    case "ver_flujo": {
      try {
        const flow = await findFlowRef(companyId, asStr(args.flowId));
        const resumen = await describeFlow(companyId, flow);
        return {
          result: JSON.stringify({ ok: true, resumen, flujo: { id: flow.id, nombre: flow.name, descripcion: flow.description, activo: flow.isActive, trigger: flow.trigger, nodes: flow.nodes, edges: flow.edges }, link: `/flujos/${flow.id}` }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer" }), wrote: false };
      }
    }

    case "crear_flujo": {
      try {
        await assertFlowsAllowedByPlan(companyId);
        const nombre = (asStr(args.nombre) ?? "").trim();
        if (!nombre) return { result: JSON.stringify({ ok: false, error: "Falta el nombre del flujo" }), wrote: false };
        const draft = await normalizeFlowDraft(companyId, { trigger: args.trigger, nodes: args.nodes, edges: args.edges });
        if (!draft.ok) return { result: JSON.stringify({ ok: false, errores: draft.errors, nota: "Corrige los errores y vuelve a llamar crear_flujo con el flujo completo." }), wrote: false };
        const company = await prisma.company.findUnique({ where: { id: companyId }, select: { botMode: true } });
        const avisoModo = company?.botMode === "FLOW" || company?.botMode === "HYBRID" ? undefined : "El bot está en modo AI: los flujos no corren hasta cambiar botMode a FLOW o HYBRID con configurar_empresa.";
        if (args.soloValidar === true) {
          const preview = await describeFlow(companyId, { id: "(sin guardar)", name: nombre, isActive: false, trigger: draft.trigger, nodes: draft.nodes, edges: draft.edges });
          return { result: JSON.stringify({ ok: true, validado: true, guardado: false, resumen: preview, warnings: draft.warnings, avisoModo }), wrote: false };
        }
        const created = await createFlow(companyId, { name: nombre, description: asStr(args.descripcion)?.trim() || undefined });
        const saved = await updateFlow(companyId, created.id, { trigger: draft.trigger, nodes: draft.nodes, edges: draft.edges });
        let activo = saved.flow.isActive;
        const warnings = [...draft.warnings];
        let activacion: string | undefined;
        if (args.activar === true) {
          try {
            const t = await toggleFlow(companyId, created.id, true);
            activo = t.flow.isActive;
            warnings.push(...t.warnings.map((w) => w.message));
          } catch (err) {
            activacion = `No se activó: ${err instanceof Error ? err.message : "error"}${flowErrorDetails(err)}`;
          }
        }
        const resumen = await describeFlow(companyId, { ...saved.flow, trigger: saved.flow.trigger, nodes: saved.flow.nodes, edges: saved.flow.edges });
        return {
          result: JSON.stringify({
            ok: true,
            flowId: created.id,
            nombre: saved.flow.name,
            activo,
            resumen,
            warnings,
            link: `/flujos/${created.id}`,
            avisoModo,
            activacion,
            nota: activo ? "Flujo creado y ACTIVO." : "Flujo creado INACTIVO: pídele al dueño que lo revise en el link y actívalo con activar_flujo cuando confirme.",
          }),
          wrote: true,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "no se pudo crear";
        const dup = err instanceof AppError && err.statusCode === 409;
        return { result: JSON.stringify({ ok: false, error: msg, nota: dup ? "Usa otro nombre o modifica el existente con editar_flujo." : undefined }), wrote: false };
      }
    }

    case "editar_flujo": {
      try {
        await assertFlowsAllowedByPlan(companyId);
        const flow = await findFlowRef(companyId, asStr(args.flowId));
        const hasGraph = args.nodes !== undefined || args.edges !== undefined;
        const patch: { name?: string; description?: string; trigger?: FlowTrigger; nodes?: FlowNode[]; edges?: FlowEdge[] } = {};
        if (typeof args.nombre === "string" && args.nombre.trim()) patch.name = args.nombre.trim();
        if (typeof args.descripcion === "string") patch.description = args.descripcion.trim();
        let warnings: string[] = [];
        if (hasGraph) {
          const draft = await normalizeFlowDraft(companyId, {
            trigger: args.trigger ?? flow.trigger,
            nodes: args.nodes ?? flow.nodes,
            edges: args.edges ?? flow.edges,
          });
          if (!draft.ok) return { result: JSON.stringify({ ok: false, errores: draft.errors, nota: "Corrige los errores y vuelve a llamar editar_flujo con el flujo completo." }), wrote: false };
          patch.trigger = draft.trigger;
          patch.nodes = draft.nodes;
          patch.edges = draft.edges;
          warnings = draft.warnings;
        } else if (args.trigger !== undefined) {
          const draft = await normalizeFlowDraft(companyId, { trigger: args.trigger, nodes: flow.nodes, edges: flow.edges });
          if (!draft.ok) return { result: JSON.stringify({ ok: false, errores: draft.errors }), wrote: false };
          patch.trigger = draft.trigger;
        }
        if (args.soloValidar === true) {
          const preview = await describeFlow(companyId, { id: flow.id, name: patch.name ?? flow.name, isActive: flow.isActive, trigger: patch.trigger ?? flow.trigger, nodes: patch.nodes ?? flow.nodes, edges: patch.edges ?? flow.edges });
          return { result: JSON.stringify({ ok: true, validado: true, guardado: false, resumen: preview, warnings }), wrote: false };
        }
        if (!Object.keys(patch).length) return { result: JSON.stringify({ ok: false, error: "No enviaste nada que cambiar (nombre, descripcion, trigger, nodes/edges)" }), wrote: false };
        const saved = await updateFlow(companyId, flow.id, patch);
        const resumen = await describeFlow(companyId, saved.flow);
        return {
          result: JSON.stringify({
            ok: true,
            flowId: flow.id,
            nombre: saved.flow.name,
            activo: saved.flow.isActive,
            desactivado: saved.deactivated || undefined,
            erroresQueLoDesactivaron: saved.deactivated ? saved.errors.map((e) => e.message) : undefined,
            resumen,
            warnings,
            link: `/flujos/${flow.id}`,
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo editar" }), wrote: false };
      }
    }

    case "activar_flujo": {
      try {
        const flow = await findFlowRef(companyId, asStr(args.flowId));
        const f = await toggleFlow(companyId, flow.id, args.activo === true);
        return {
          result: JSON.stringify({ ok: true, flujo: { id: f.flow.id, nombre: f.flow.name, activo: f.flow.isActive }, warnings: f.warnings.map((w) => w.message), link: `/flujos/${f.flow.id}` }),
          wrote: true,
        };
      } catch (err) {
        const details = err instanceof AppError && err.code === "FLOW_INVALID" ? (err.details as { errors?: { message: string }[] } | undefined)?.errors?.map((e) => e.message) : undefined;
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar", errores: details, nota: details ? "Corrige con editar_flujo y vuelve a activar." : undefined }), wrote: false };
      }
    }

    case "configurar_pixel_tienda": {
      const cfg = await getMetaCapiConfig(companyId);
      if (typeof args.activo !== "boolean" && typeof args.recorridoAMeta !== "boolean") return { result: JSON.stringify({ capiActivo: cfg.enabled, datasetId: cfg.datasetId ?? null, pixelTienda: cfg.pixelEnabled, recorridoAMeta: cfg.storeJourney }), wrote: false };
      if (!cfg.enabled || !cfg.datasetId) return { result: JSON.stringify({ ok: false, error: "Meta CAPI no está configurado: el token y el Dataset ID se cargan en Integraciones (solo desde el panel)." }), wrote: false };
      try {
        const pixel = typeof args.activo === "boolean" ? args.activo : cfg.pixelEnabled;
        const journey = typeof args.recorridoAMeta === "boolean" ? args.recorridoAMeta : cfg.storeJourney;
        await updateMetaCapiConfig(companyId, { enabled: cfg.enabled, datasetId: cfg.datasetId, pageId: cfg.pageId ?? null, testEventCode: cfg.testEventCode ?? null, pixelEnabled: pixel, storeJourney: journey });
        return { result: JSON.stringify({ ok: true, pixelTienda: pixel, recorridoAMeta: journey }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar" }), wrote: false };
      }
    }

    case "listar_suscripciones": {
      const filtro = asStr(args.filtro) as "active" | "due" | "expired" | undefined;
      const subs = await listSubscriptions(companyId, { filter: filtro ?? "active" });
      const rows = subs.slice(0, 100).map((s) => ({
        id: s.id,
        cliente: { nombre: s.customer?.name ?? null, phone: s.customer?.phone ?? null },
        producto: s.productName,
        plan: s.planLabel,
        vence: s.expiresAt,
        estado: s.status,
        monto: s.amount,
      }));
      return { result: JSON.stringify({ total: subs.length, mostrados: rows.length, items: rows }), wrote: false };
    }

    case "ver_grupos_whatsapp": {
      const saved = await listSavedGroups(companyId);
      if (!saved.supported) {
        return {
          result: JSON.stringify({ ok: false, disponible: false, nota: "Los grupos de WhatsApp solo funcionan con un número conectado por SMS Tools (Canales → WhatsApp). Con Meta o chat web no está disponible." }),
          wrote: false,
        };
      }
      let deLaCuenta: Array<{ gid: string; nombre: string; guardado: boolean }> | undefined;
      let errorCuenta: string | undefined;
      let laneFilter: string | null | undefined;
      try {
        laneFilter = await groupLaneOfArg(companyId, args.linea);
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "línea no encontrada" }), wrote: false };
      }
      const labelOf = await lineLabeler(companyId);
      const fmtPacing = (p: GroupPacing) => ({ minutosEntreAltas: p.gapMinutes, porDia: p.perDay, horario: { desde: p.hours.from, hasta: p.hours.to } });
      if (args.traerDeLaCuenta === true) {
        try {
          deLaCuenta = (await listAvailableGroups(companyId, laneFilter ?? null)).map((g) => ({ gid: g.gid, nombre: g.name, guardado: Boolean(g.savedId) }));
        } catch (err) {
          errorCuenta = err instanceof Error ? err.message : "no se pudieron traer los grupos de la cuenta";
        }
      }
      return {
        result: JSON.stringify({
          ok: true,
          guardados: saved.groups.filter((g) => laneFilter === undefined || (g.lineId ?? null) === laneFilter).map((g) => ({
            id: g.id,
            nombre: g.name,
            gid: g.gid,
            ...(labelOf ? { linea: labelOf(null, g.lineId) } : {}),
            grupoDeCompradores: g.buyersGroup,
            ...((g.participantCount ?? 0) >= GROUP_NEAR_FULL ? { casiLleno: true } : {}),
            ...g.counters,
            chat: g.chatEnabled,
            cuentaEsAdmin: g.isAdmin,
            soloAdmins: g.announce,
            participantes: g.participantCount,
            ...(g.chatEnabled ? { ultimoMensaje: g.lastMessagePreview, ultimoMensajeEl: g.lastMessageAt, sinLeer: g.unread } : {}),
            minutosEstimados: g.etaMinutes,
            mensajeInvitacion: g.inviteMessage,
            linkInvitacion: g.inviteLink,
            pausado: g.pausedReason ? { causa: g.pausedReason, desde: g.pausedAt } : null,
          })),
          ritmo: { minutosEntreAltas: saved.pacing.gapMinutes, porDia: saved.pacing.perDay, horario: { desde: saved.pacing.hours.from, hasta: saved.pacing.hours.to } },
          usado: { ultimas24h: saved.usage.lastDay, ultimaAlta: saved.usage.lastAt },
          altasEnPausa: saved.pause ? { hasta: saved.pause.until, tipo: saved.pause.kind, causa: saved.pause.reason } : null,
          cola: { pendientes: saved.queue.pending, minutosEstimados: saved.queue.etaMinutes },
          ...(saved.lanes
            ? {
                lineas: saved.lanes.map((l) => ({
                  linea: l.label,
                  ritmo: fmtPacing(l.pacing),
                  usado: { ultimas24h: l.usage.lastDay, ultimaAlta: l.usage.lastAt },
                  altasEnPausa: l.pause ? { hasta: l.pause.until, tipo: l.pause.kind, causa: l.pause.reason } : null,
                  cola: { pendientes: l.queue.pending, minutosEstimados: l.queue.etaMinutes },
                })),
              }
            : {}),
          ...(deLaCuenta ? { gruposDeLaCuenta: deLaCuenta } : {}),
          ...(errorCuenta ? { errorAlTraerDeLaCuenta: errorCuenta } : {}),
          nota: "Hay UNA cola por NÚMERO (sin líneas adicionales, una por negocio; con líneas, `ritmo`/`usado`/`altasEnPausa`/`cola` de arriba son de la línea principal y `lineas` trae los de cada línea adicional: cada número agrega solo a los grupos que administra y, si cae, su cola espera sin pasar a otra línea). Agrega de a un contacto, con minutos de espera entre altas, tope diario y horario (se cambia con configurar_ritmo_grupos); fuera de horario o al llegar al tope se detiene y retoma sola, siempre espaciada. Prioridad: venta y cobro, luego presentación/agente/flujo, luego altas a mano y al final el lote del CRM. Si `altasEnPausa` no es null, la cola acepta pedidos pero no envía hasta esa hora. Un grupo pausado no avanza hasta corregir la causa que indica `pausado.causa` (WhatsApp suspendió el grupo, la cuenta no es admin y el grupo no tiene link guardado, WhatsApp desconectado o el motivo que dio SMS Tools) y reanudarlo con guardar_grupo_whatsapp reanudar=true. `grupoDeCompradores`=true: quien compra por la línea de ese grupo entra ahí, antes que al grupo del producto. `casiLleno`: el grupo pasó de 980 participantes y WhatsApp corta en 1,024; conviene preparar otro grupo.",
        }),
        wrote: false,
      };
    }
    case "guardar_grupo_whatsapp": {
      try {
        const ref = String(args.grupo ?? "").trim();
        const lane = await groupLaneOfArg(companyId, args.linea);
        const labelOf = await lineLabeler(companyId);
        const markBuyers = async (id: string, enabled: boolean) => {
          const b = await setBuyersGroup(companyId, id, enabled);
          const de = labelOf ? ` de la línea «${labelOf(null, b.lineId)}»` : "";
          return {
            grupo: b.name,
            ...(labelOf ? { linea: labelOf(null, b.lineId) } : {}),
            grupoDeCompradores: b.buyersGroup,
            nota: enabled
              ? `Desde ahora, quien compra${labelOf ? " por esa línea" : ""} entra a este grupo, antes que al grupo del producto. Es el único grupo de compradores${de}. Recuerda guardar su link de invitación (configurar_mensaje_invitacion_grupo link) para los clientes que no se pueden agregar directo.`
              : `Ya no es el grupo de compradores${de}: los compradores vuelven al grupo que tenga cada producto.`,
          };
        };
        if (typeof args.grupoDeCompradores === "boolean" && args.quitar !== true && args.reanudar !== true && typeof args.chat !== "boolean") {
          // Sobre un grupo ya guardado solo cambia la marca; si no está guardado, se guarda abajo.
          let existing: { id: string } | null = null;
          try {
            existing = matchGroupRef(await savedGroupRefs(companyId, lane), ref);
          } catch {
            existing = null;
          }
          if (existing) return { result: JSON.stringify({ ok: true, ...(await markBuyers(existing.id, args.grupoDeCompradores)) }), wrote: true };
        }
        if (args.quitar === true || args.reanudar === true || typeof args.chat === "boolean") {
          const g = matchGroupRef(await savedGroupRefs(companyId, lane), ref);
          if (typeof args.chat === "boolean" && args.quitar !== true && args.reanudar !== true) {
            await setGroupChat(companyId, g.id, args.chat);
            return {
              result: JSON.stringify({
                ok: true,
                grupo: g.name,
                chatEncendido: args.chat,
                nota: args.chat
                  ? "Chat encendido: desde ahora se guardan los mensajes del grupo (lo anterior no existe). Se ve en Conversaciones → Grupos."
                  : "Chat apagado: FlowApp deja de recibir los mensajes de ese grupo. Lo ya guardado se conserva.",
              }),
              wrote: true,
            };
          }
          if (args.quitar === true) {
            await removeGroup(companyId, g.id);
            return { result: JSON.stringify({ ok: true, quitado: g.name, nota: "Se quitó de la lista de FlowApp con su registro de miembros. Nadie salió del grupo real. Los productos, flujos o el agente que lo usaban dejan de agregar." }), wrote: true };
          }
          await resumeGroup(companyId, g.id);
          return { result: JSON.stringify({ ok: true, reanudado: g.name, nota: "La cola vuelve a avanzar en el próximo minuto. Si la causa sigue, se pausará de nuevo." }), wrote: true };
        }
        const live = await listAvailableGroups(companyId, lane ?? null);
        const n = ref.toLowerCase();
        const matches = live.filter((x) => x.gid === ref || x.name.trim().toLowerCase() === n);
        if (matches.length !== 1) {
          return {
            result: JSON.stringify({
              ok: false,
              error: matches.length ? `Hay ${matches.length} grupos llamados «${ref}»: indica el gid.` : `No hay un grupo «${ref}» en la cuenta de WhatsApp.`,
              gruposDeLaCuenta: live.map((x) => ({ gid: x.gid, nombre: x.name })),
            }),
            wrote: false,
          };
        }
        const g = await saveGroup(companyId, { gid: matches[0].gid, name: matches[0].name, lineId: lane ?? null });
        if (args.grupoDeCompradores === true) {
          return { result: JSON.stringify({ ok: true, id: g.id, guardado: true, ...(await markBuyers(g.id, true)) }), wrote: true };
        }
        return { result: JSON.stringify({ ok: true, id: g.id, nombre: g.name, ...(labelOf ? { linea: labelOf(null, g.lineId) } : {}), nota: "Grupo guardado. Recuerda: la cuenta de WhatsApp debe ser ADMIN del grupo para poder agregar; se sabrá en el primer intento." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo guardar el grupo" }), wrote: false };
      }
    }
    case "agregar_a_grupo_whatsapp": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId, await groupLaneOfArg(companyId, args.linea)), args.grupo);
        const dryRun = args.soloContar === true;
        // De a un cliente por llamada: el alta en lote no existe (riesgo de suspensión del grupo).
        const legacy = Array.isArray(args.clientes) ? (args.clientes as unknown[]).map((v) => String(v).trim()).filter(Boolean) : [];
        const ref = asStr(args.cliente) ?? (legacy.length === 1 ? legacy[0] : undefined);
        if (!ref || legacy.length > 1 || args.etiquetas !== undefined || args.columna !== undefined) {
          return {
            result: JSON.stringify({
              ok: false,
              error:
                "Se agrega de a UN cliente por llamada (`cliente`). El alta en lote por lista, etiquetas o columna ya no existe: para varios, el dueño los agrega uno por uno desde el chat de cada cliente en Conversaciones (menú ⋯ o pestaña Contacto).",
            }),
            wrote: false,
          };
        }
        let customerId: string;
        try {
          customerId = (await findCustomerRef(companyId, ref)).id;
        } catch {
          return { result: JSON.stringify({ ok: false, error: `No encontré al cliente «${ref}».` }), wrote: false };
        }
        // Elegido a mano: va primero en la cola y entra aunque haya salido antes del grupo (pedido explícito del dueño).
        const res = await enqueueGroupAdd({
          companyId,
          groupId: g.id,
          customerIds: [customerId],
          source: "COPILOTO",
          immediate: true,
          force: true,
          dryRun,
        });
        return {
          result: JSON.stringify({
            ok: true,
            grupo: g.name,
            ...(dryRun ? { soloContar: true } : {}),
            [dryRun ? "entraria" : "entra"]: res.queued > 0,
            omitidos: res.skipped,
            minutosEstimados: res.etaMinutes,
            nota: dryRun
              ? "Cuéntale al dueño si entraría y agrega solo si confirma (misma llamada sin soloContar)."
              : res.queued > 0
                ? "Va primero en la cola: sale al momento si el ritmo del negocio lo permite; si no, espera su turno (minutosEstimados). El resultado aparece en ver_miembros_grupo y como nota 👥 en el chat."
                : "No se agregó: mira `omitidos` para la causa (`otraLinea` = el grupo lo administra otro número que el del chat de ese cliente).",
          }),
          wrote: !dryRun && res.queued > 0,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo agregar al grupo" }), wrote: false };
      }
    }
    case "configurar_mensaje_invitacion_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId, await groupLaneOfArg(companyId, args.linea)), args.grupo);
        const actual = (await prisma.whatsappGroup.findFirst({ where: { id: g.id, companyId }, select: { inviteMessage: true } }))?.inviteMessage ?? null;
        const apagar = args.apagar === true;
        const mensaje = String(args.mensaje ?? "").trim();
        if (typeof args.link === "string" && !apagar && !mensaje) {
          const savedLink = await saveInviteLink(companyId, g.id, args.link);
          return {
            result: JSON.stringify({
              ok: true,
              grupo: g.name,
              linkInvitacion: savedLink.inviteLink,
              nota: savedLink.inviteLink
                ? "Link guardado. Los clientes con número oculto reciben la invitación por mensaje con este link (ocupa un turno de la cola, como un alta)."
                : "Link quitado: un cliente con número oculto quedará como fallido con el motivo «falta el link».",
            }),
            wrote: true,
          };
        }
        if (!apagar && !mensaje) {
          return { result: JSON.stringify({ ok: true, grupo: g.name, mensajeInvitacion: actual, nota: actual ? "Este texto se envía tras la invitación de WhatsApp." : "Apagado: tras la invitación no se envía nada extra." }), wrote: false };
        }
        if (mensaje.length > INVITE_MESSAGE_MAX) {
          return { result: JSON.stringify({ ok: false, error: `el mensaje no puede pasar de ${INVITE_MESSAGE_MAX} caracteres (tiene ${mensaje.length})` }), wrote: false };
        }
        if (!apagar && args.confirmar !== true) {
          return {
            result: JSON.stringify({
              ok: false,
              requiereConfirmacion: true,
              grupo: g.name,
              mensajeActual: actual,
              mensajePropuesto: mensaje,
              nota: "Muéstrale al dueño el texto tal cual. Recuérdale que es un mensaje más por cada invitado y que conviene usar variantes {Hola|Buenas}. Vuelve a llamar con confirmar=true solo si lo aprueba.",
            }),
            wrote: false,
          };
        }
        const saved = await saveInviteMessage(companyId, g.id, apagar ? null : mensaje);
        return {
          result: JSON.stringify({
            ok: true,
            grupo: saved.name,
            mensajeInvitacion: saved.inviteMessage,
            nota: saved.inviteMessage ? "Se enviará a cada persona que quede invitada desde ahora." : "Apagado: ya no se envía nada extra tras la invitación.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo guardar el mensaje" }), wrote: false };
      }
    }
    case "configurar_voz_agente": {
      const row = await prisma.agentConfig.findUnique({ where: { companyId }, select: { voiceToolConfig: true, voiceApiKey: true } });
      if (!row) return { result: JSON.stringify({ ok: false, error: "El agente aún no está configurado." }), wrote: false };
      const hasKey = !!row.voiceApiKey;
      const writeKeys = ["activar", "voz", "cuando", "velocidad", "estabilidad", "similitud", "expresividad", "comoHabla", "pronunciacion", "maxCaracteres", "porDia", "modelo"];
      const isWrite = writeKeys.some((k) => args[k] !== undefined && args[k] !== null);
      if (!isWrite) {
        // Solo lectura: configuración actual y voces de la cuenta (si hay clave).
        let voces: string[] | string = "Falta la clave de ElevenLabs: el dueño la escribe en el panel, Agente IA → Voz.";
        if (hasKey) {
          try {
            voces = (await listVoices(await loadVoiceApiKey(companyId))).map((v) => (v.category === "premade" ? v.name : `${v.name} (propia)`));
          } catch (err) {
            voces = err instanceof VoiceError ? err.message : "No se pudieron leer las voces de ElevenLabs.";
          }
        }
        return { result: JSON.stringify({ ok: true, actual: describeVoiceToolConfig(row.voiceToolConfig, hasKey), vocesDisponibles: voces }), wrote: false };
      }
      try {
        const { activar, ...rest } = args;
        const next = await resolveVoiceToolConfig(companyId, { ...rest, ...(typeof activar === "boolean" ? { enabled: activar } : {}) }, row.voiceToolConfig);
        await prisma.agentConfig.update({ where: { companyId }, data: { voiceToolConfig: (next ?? Prisma.JsonNull) as Prisma.InputJsonValue } });
        return { result: JSON.stringify({ ok: true, guardado: describeVoiceToolConfig(next, hasKey), nota: "Notas de voz guardadas (la clave no se tocó). Para oír cómo suena: panel, Agente IA → Voz → «Probar voz»." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo guardar la voz." }), wrote: false };
      }
    }

    case "configurar_llamadas_whatsapp": {
      try {
        if (typeof args.rechazar !== "boolean") {
          return { result: JSON.stringify({ ok: true, llamadas: await getCallSettings(companyId) }), wrote: false };
        }
        const llamadas = await setCallRejection(companyId, args.rechazar);
        return {
          result: JSON.stringify({
            ok: true,
            llamadas,
            nota: args.rechazar ? "Las llamadas se rechazan solas." : "Las llamadas ahora suenan en el celular del negocio; si nadie contesta, el agente responde por chat.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo cambiar el ajuste de llamadas" }), wrote: false };
      }
    }
    case "modo_ausente_pagos": {
      try {
        const { countAwayWaiting } = await import("../agent/away-payments");
        const wantsChange = typeof args.activar === "boolean" || args.mensaje !== undefined || args.hasta !== undefined;
        if (!wantsChange) {
          const row = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { awayMode: true, awayMessage: true, awayUntil: true } });
          return { result: JSON.stringify({ ok: true, modoAusente: describeAwayMode(row, await countAwayWaiting(companyId).catch(() => 0)) }), wrote: false };
        }
        const data: { awayMode?: boolean; awayMessage?: string | null; awayUntil?: string | null } = {};
        if (typeof args.activar === "boolean") data.awayMode = args.activar;
        if (args.mensaje !== undefined) {
          if (args.mensaje !== null && typeof args.mensaje !== "string") return { result: JSON.stringify({ ok: false, error: "mensaje debe ser un texto, o null para volver al de fábrica" }), wrote: false };
          const text = typeof args.mensaje === "string" ? args.mensaje.trim() || null : null;
          if (text && text.length > AWAY_MESSAGE_MAX) return { result: JSON.stringify({ ok: false, error: `mensaje: máximo ${AWAY_MESSAGE_MAX} caracteres` }), wrote: false };
          data.awayMessage = text;
        }
        if (args.hasta !== undefined) {
          if (args.hasta !== null && (typeof args.hasta !== "string" || Number.isNaN(new Date(args.hasta).getTime()))) {
            return { result: JSON.stringify({ ok: false, error: "hasta debe ser una fecha y hora ISO (p. ej. 2026-12-12T18:00:00-05:00), o null" }), wrote: false };
          }
          data.awayUntil = args.hasta === null ? null : new Date(String(args.hasta)).toISOString();
        }
        const saved = await updateAwayMode(companyId, data);
        return {
          result: JSON.stringify({ ok: true, modoAusente: describeAwayMode(saved, saved.awayWaiting), nota: saved.awayActive ? "Activo: los pagos quedan registrados en espera y nada se entrega sin validar. Recuerda apagarlo al volver (o pon la hora de regreso)." : "Apagado: los pagos se validan como siempre. Lo que quedó en espera se intenta conciliar ahora y con cada aviso de ValidPay." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar el modo ausente" }), wrote: false };
      }
    }

    case "ver_lineas_whatsapp": {
      const overview = await listLinesForPanel(companyId);
      const health = await lineHealthForPanel(companyId).catch(() => null);
      const principal = {
        nombre: MAIN_LINE_LABEL,
        estado: !health || !health.main.watched ? "sin vigilancia (solo se vigila con SMS Tools y número vinculado)" : health.main.connected ? "conectada" : "desconectada",
        ...(health && !health.main.connected ? { caidaDesde: health.main.downSince, recordatoriosEnEspera: health.main.held } : {}),
        ...(health?.main.slowUntil ? { ritmoReducidoHasta: health.main.slowUntil } : {}),
        nota: "su número se ve en Canales → WhatsApp → SMS Tools; si está desconectada se re-vincula ahí con el QR",
      };
      const alReconectar = health
        ? { topePorHoraPrimerDia: health.reconnectMaxPerHour, seDescartanVencidosDeMasDeHoras: health.discardAfterHours, nota: "vale para la principal y las adicionales; se cambia con configurar_linea_whatsapp {topeAlReconectar}" }
        : null;
      if (overview.quota <= 0) {
        return { result: JSON.stringify({ ok: true, cupo: 0, principal, alReconectar, lineas: [], nota: "Este negocio trabaja con un solo número de WhatsApp. Las líneas adicionales las habilita FlowApp por negocio (y requieren el canal SMS Tools)." }), wrote: false };
      }
      const heldOf = new Map((health?.lines ?? []).map((l) => [l.id, l]));
      const estado = (l: { linked: boolean; isActive: boolean; connected: boolean }) => (!l.linked ? "sin vincular" : !l.isActive ? "apagada" : l.connected ? "conectada" : "desconectada");
      return {
        result: JSON.stringify({
          ok: true,
          cupo: overview.quota,
          usadas: overview.used,
          principal,
          alReconectar,
          lineas: overview.lines.map((l) => ({
            nombre: l.label,
            numero: l.phone ? `+${l.phone}` : null,
            estado: estado(l),
            ...(heldOf.get(l.id) && !heldOf.get(l.id)!.connected ? { caidaDesde: heldOf.get(l.id)!.downSince, recordatoriosEnEspera: heldOf.get(l.id)!.held } : {}),
            ...(heldOf.get(l.id)?.slowUntil ? { ritmoReducidoHasta: heldOf.get(l.id)!.slowUntil } : {}),
            topePorHora: l.maxPerHour ?? "el del negocio",
            avisaA: l.notifyPhone ? `+${l.notifyPhone} (propio de esta línea)` : overview.ownerNotifyPhone ? `+${overview.ownerNotifyPhone} (el del negocio)` : "sin número de avisos configurado (Pagos)",
            chatsHoy: l.chatsToday,
            enviadosHoy: l.sentToday,
            anunciosHoy: l.adsToday.map((a) => ({ anuncio: a.title, leads: a.leads })),
          })),
          nota: "El reparto lo hace cada anuncio (apunta a un número). Un chat siempre responde por el número al que escribió el cliente; si esa línea cae, sus recordatorios esperan y el dueño recibe un aviso con los anuncios que conviene pausar. Agregar o vincular una línea se hace en el panel (QR).",
        }),
        wrote: false,
      };
    }

    case "configurar_linea_whatsapp": {
      try {
        if (args.topeAlReconectar !== undefined) {
          const n = Number(args.topeAlReconectar);
          if (!Number.isInteger(n) || n < 1 || n > 120) return { result: JSON.stringify({ ok: false, error: "topeAlReconectar debe ser un entero entre 1 y 120" }), wrote: false };
          await setLineSettings(companyId, { reconnectMaxPerHour: n });
          if (!String(args.linea ?? "").trim()) {
            return { result: JSON.stringify({ ok: true, topeAlReconectar: n, nota: "Vale para todas las líneas del negocio (principal y adicionales) durante las primeras 24 h tras reconectar. Pasado ese día vuelve el tope normal." }), wrote: true };
          }
        }
        if (!String(args.linea ?? "").trim()) return { result: JSON.stringify({ ok: false, error: "indica la línea (linea) o el ajuste general topeAlReconectar" }), wrote: false };
        const overview = await listLinesForPanel(companyId);
        if (overview.quota <= 0) return { result: JSON.stringify({ ok: false, error: "este negocio no tiene líneas adicionales de WhatsApp" }), wrote: false };
        const ref = String(args.linea ?? "").trim().toLowerCase();
        const line = overview.lines.find((l) => l.label.trim().toLowerCase() === ref || l.id === ref);
        if (!line) return { result: JSON.stringify({ ok: false, error: `no existe la línea «${String(args.linea ?? "")}»`, lineas: overview.lines.map((l) => l.label) }), wrote: false };
        const data: { label?: string; maxPerHour?: number | null; isActive?: boolean; notifyPhone?: string | null } = {};
        if (args.avisarA !== undefined) {
          const digits = String(args.avisarA ?? "").replace(/\D/g, "");
          if (digits && (digits.length < 6 || digits.length > 15)) return { result: JSON.stringify({ ok: false, error: "avisarA debe ser un número con código de país (6 a 15 dígitos), o null para usar el del negocio" }), wrote: false };
          data.notifyPhone = digits || null;
        }
        if (typeof args.nombre === "string") {
          const label = args.nombre.trim();
          if (label.length < 1 || label.length > 40) return { result: JSON.stringify({ ok: false, error: "el nombre debe tener entre 1 y 40 caracteres" }), wrote: false };
          if (label.toLowerCase() === MAIN_LINE_LABEL.toLowerCase()) return { result: JSON.stringify({ ok: false, error: "«Principal» es el nombre de la línea principal; elige otro" }), wrote: false };
          data.label = label;
        }
        if (args.topePorHora !== undefined) {
          const n = args.topePorHora === null ? 0 : Number(args.topePorHora);
          if (!Number.isInteger(n) || (n !== 0 && (n < 5 || n > 300))) return { result: JSON.stringify({ ok: false, error: "topePorHora debe ser un entero entre 5 y 300 (o null para usar el del negocio)" }), wrote: false };
          data.maxPerHour = n === 0 ? null : n;
        }
        if (typeof args.activa === "boolean") data.isActive = args.activa;
        if (!Object.keys(data).length) return { result: JSON.stringify({ ok: false, error: "indica qué cambiar: nombre, topePorHora, activa o avisarA" }), wrote: false };
        await updateLine(companyId, line.id, data);
        return {
          result: JSON.stringify({ ok: true, linea: data.label ?? line.label, cambios: { ...(data.label ? { nombre: data.label } : {}), ...(data.maxPerHour !== undefined ? { topePorHora: data.maxPerHour ?? "el del negocio" } : {}), ...(data.isActive !== undefined ? { activa: data.isActive } : {}), ...(data.notifyPhone !== undefined ? { avisarA: data.notifyPhone ? `+${data.notifyPhone}` : "el número de avisos del negocio" } : {}) }, ...(data.isActive === false ? { nota: "Apagada: no envía ni recibe. Sus recordatorios quedan en espera y sus chats siguen visibles." } : {}) }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar la línea" }), wrote: false };
      }
    }

    case "configurar_ritmo_grupos": {
      try {
        const lane = (await groupLaneOfArg(companyId, args.linea)) ?? null;
        const laneLabel = (await lineLabeler(companyId))?.(null, lane);
        const deLinea = laneLabel ? { linea: laneLabel } : {};
        const actual = await loadGroupPacing(companyId, lane);
        const fmt = (p: GroupPacing) => ({ minutosEntreAltas: p.gapMinutes, porDia: p.perDay, horario: { desde: p.hours.from, hasta: p.hours.to } });
        const patch: { gapMinutes?: number; perDay?: number; hours?: { from: number; to: number } } = {};
        if (args.restablecer === true) Object.assign(patch, DEFAULT_GROUP_PACING);
        const L = GROUP_PACING_LIMITS;
        const intIn = (arg: string, min: number, max: number): number | string | undefined => {
          if (args[arg] === undefined || args[arg] === null) return undefined;
          const n = Number(args[arg]);
          return Number.isInteger(n) && n >= min && n <= max ? n : `${arg} debe ser un entero entre ${min} y ${max}`;
        };
        const gap = intIn("minutosEntreAltas", L.gapMinutes.min, L.gapMinutes.max);
        const dia = intIn("porDia", L.perDay.min, L.perDay.max);
        const desde = intIn("horaDesde", 0, 23);
        const hasta = intIn("horaHasta", 1, 24);
        const bad = [gap, dia, desde, hasta].find((v) => typeof v === "string");
        if (bad) return { result: JSON.stringify({ ok: false, error: bad }), wrote: false };
        if (typeof gap === "number") patch.gapMinutes = gap;
        if (typeof dia === "number") patch.perDay = dia;
        if (typeof desde === "number" || typeof hasta === "number") {
          const hours = { from: typeof desde === "number" ? desde : actual.hours.from, to: typeof hasta === "number" ? hasta : actual.hours.to };
          if (hours.to <= hours.from) return { result: JSON.stringify({ ok: false, error: "horaHasta debe ser posterior a horaDesde" }), wrote: false };
          patch.hours = hours;
        }
        if (!Object.keys(patch).length) {
          return { result: JSON.stringify({ ok: true, ...deLinea, ritmo: fmt(actual), deFabrica: fmt(DEFAULT_GROUP_PACING), nota: "Sin cambios: indica minutosEntreAltas, porDia, horaDesde/horaHasta o restablecer." }), wrote: false };
        }
        const propuesto: GroupPacing = { ...actual, ...patch, hours: patch.hours ?? actual.hours };
        if (args.confirmar !== true) {
          return {
            result: JSON.stringify({
              ok: false,
              requiereConfirmacion: true,
              ...deLinea,
              ritmoActual: fmt(actual),
              ritmoPropuesto: fmt(propuesto),
              nota: "Muéstrale al dueño el ritmo actual y el propuesto. Si BAJA los minutos entre altas, sube el tope del día o amplía el horario, adviértele que aumenta el riesgo de que WhatsApp bloquee el número (SMS Tools recomienda 30 minutos; con 1 por minuto bloquearon el número tras 6 a 8 altas). Vuelve a llamar con confirmar=true solo si acepta.",
            }),
            wrote: false,
          };
        }
        const saved = await saveGroupPacing(companyId, patch, lane);
        return { result: JSON.stringify({ ok: true, ...deLinea, ritmo: fmt(saved), nota: "Rige desde la siguiente alta de la cola." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cambiar el ritmo" }), wrote: false };
      }
    }
    case "ver_miembros_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId, await groupLaneOfArg(companyId, args.linea)), args.grupo);
        const accion = String(args.accion ?? "");
        let resultadoAccion: Record<string, unknown> | undefined;
        if (accion === "reintentar") {
          const ids = Array.isArray(args.miembroIds) ? (args.miembroIds as unknown[]).map(String).filter(Boolean) : undefined;
          resultadoAccion = { reencolados: (await retryGroupMembers(companyId, g.id, ids?.length ? ids : undefined)).requeued };
        } else if (accion === "cancelar_pendientes") {
          resultadoAccion = { ...(await cancelGroupPending(companyId, g.id)) };
        } else if (accion === "actualizar_invitados") {
          const r = await refreshInvited(companyId, g.id);
          resultadoAccion = { invitadosQueYaEntraron: r.updated, invitacionesPorLinkNoEntregadas: r.failed };
        }
        const filtro = String(args.filtro ?? "");
        const page = Math.max(1, Math.floor(Number(args.pagina) || 1));
        const list = await listGroupMembers(companyId, g.id, {
          filter: filtro || undefined,
          search: asStr(args.buscar) ?? undefined,
          page,
          pageSize: 25,
        });
        return {
          result: JSON.stringify({
            ok: true,
            grupo: g.name,
            ...(resultadoAccion ? { accion, resultadoAccion } : {}),
            total: list.total,
            pagina: list.page,
            hayMas: list.page * list.pageSize < list.total,
            miembros: list.items.map((m) => ({
              id: m.id,
              nombre: m.name,
              phone: m.phone,
              estado: m.status,
              origen: m.source,
              intentos: m.attempts,
              ultimoResultado: m.lastResult,
              proximoIntento: m.nextAttemptAt,
            })),
          }),
          wrote: Boolean(resultadoAccion),
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer el grupo" }), wrote: false };
      }
    }
    case "ver_info_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId), args.grupo);
        const d = await getGroupDetail(companyId, g.id, { refresh: args.actualizar === true });
        const q = String(args.buscar ?? "").trim().toLowerCase();
        const parts = q
          ? d.participants.filter((p) => `${p.phone} ${p.name ?? ""} ${p.customerName ?? ""}`.toLowerCase().includes(q))
          : d.participants;
        return {
          result: JSON.stringify({
            ok: true,
            id: d.id,
            nombre: d.name,
            descripcion: d.description,
            chatEncendido: d.chatEnabled,
            cuentaEsAdmin: d.isAdmin,
            soloAdmins: d.announce,
            participantes: d.participantCount,
            sinLeer: d.unread,
            datosDesactualizados: d.stale,
            actualizadoEl: d.infoSyncedAt,
            listaParticipantes: parts.slice(0, 200).map((p) => ({
              telefono: p.phone,
              nombre: p.customerName ?? p.name,
              admin: p.isAdmin || p.isSuperadmin,
              ...(p.customerId ? { clienteId: p.customerId } : {}),
            })),
            ...(parts.length > 200 ? { nota: `Se muestran 200 de ${parts.length}; usa buscar para filtrar.` } : {}),
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer el grupo" }), wrote: false };
      }
    }
    case "leer_chat_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId), args.grupo);
        const limite = Math.min(Math.max(Math.trunc(Number(args.limite) || 20), 1), 50);
        const antesDe = String(args.antesDe ?? "").trim() || null;
        const page = await listGroupMessages(companyId, g.id, { limit: limite, before: antesDe });
        return {
          result: JSON.stringify({
            ok: true,
            grupo: g.name,
            hayMasAnteriores: page.hasMore,
            mensajes: page.messages.map((m) => ({
              id: m.id,
              tipo: m.kind === "EVENTO" ? "evento" : "mensaje",
              hora: m.createdAt,
              ...(m.kind === "EVENTO"
                ? {}
                : m.fromMe
                  ? { propio: true, enviadoDesde: m.sentBy }
                  : { autor: m.authorName ?? m.authorPhone, telefono: m.authorPhone, ...(m.customerId ? { clienteId: m.customerId } : {}) }),
              texto: m.message,
              ...(m.mediaUrl ? { adjunto: { url: m.mediaUrl, tipo: m.mediaType, nombre: m.fileName } } : {}),
              ...(m.quotedPreview ? { respondeA: m.quotedPreview } : {}),
              ...(m.mentions.length ? { menciones: m.mentions } : {}),
              ...(m.reactions.length ? { reacciones: m.reactions.map((r) => `${r.emoji} ${r.name ?? r.phone}`) } : {}),
              ...(m.fromMe && m.deliveryStatus ? { estado: m.deliveryStatus } : {}),
            })),
            ...(page.messages.length ? {} : { nota: "Sin mensajes. El chat de un grupo empieza cuando se enciende «Chat del grupo»; lo anterior no existe." }),
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo leer el chat del grupo" }), wrote: false };
      }
    }
    case "enviar_mensaje_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId), args.grupo);
        const text = String(args.mensaje ?? "").trim();
        const mediaUrl = String(args.mediaUrl ?? "").trim() || null;
        if (!text && !mediaUrl) throw new AppError("Indica el mensaje o un adjunto.", 400);
        if (mediaUrl && !/^https?:\/\//i.test(mediaUrl)) throw new AppError("mediaUrl debe ser una URL pública (http/https).", 400);
        const sent = await sendGroupMessage(
          companyId,
          g.id,
          {
            text,
            mediaUrl,
            mediaKind: mediaUrl ? mediaKindFromUrl(mediaUrl) : null,
            fileName: String(args.nombreArchivo ?? "").trim() || null,
            quoteMessageId: String(args.citarMensajeId ?? "").trim() || null,
            mentions: Array.isArray(args.mencionar) ? (args.mencionar as unknown[]).map(String) : undefined,
          },
          "COPILOTO",
        );
        return {
          result: JSON.stringify({ ok: true, enviadoA: g.name, mensajeId: sent.id, texto: sent.message, nota: "Publicado en el grupo. El ✓✓ llega después (un solo estado por mensaje, no por persona)." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo enviar al grupo" }), wrote: false };
      }
    }
    case "sacar_de_grupo": {
      try {
        const g = matchGroupRef(await savedGroupRefs(companyId), args.grupo);
        const phones = Array.isArray(args.telefonos) ? (args.telefonos as unknown[]).map(String).filter(Boolean) : [];
        if (!phones.length || phones.length > 50) throw new AppError("Indica entre 1 y 50 participantes.", 400);
        const r = await removeParticipants(companyId, g.id, phones);
        return {
          result: JSON.stringify({ ok: r.removed.length > 0, grupo: g.name, sacados: r.removed, noSePudo: r.failed }),
          wrote: r.removed.length > 0,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo sacar del grupo" }), wrote: false };
      }
    }
    case "listar_acciones_http": {
      const [conexiones, acciones] = await Promise.all([listHttpConnections(companyId), listHttpActions(companyId)]);
      const avisosDe = new Map((await listInboundHooks(companyId).catch(() => [])).map((h) => [h.connectionId, { url: h.url, activa: h.active, eventos: h.rules.map((r) => r.evento) }]));
      return {
        result: JSON.stringify({
          conexiones: conexiones.map((c) => ({ id: c.id, nombre: c.name, urlBase: c.baseUrl, auth: c.authType, secretoConfigurado: c.authSecretSet, acciones: c.actionsCount, instruccionesAgente: c.agentInstructions ?? null, entorno: c.useTest && c.testBaseUrl ? "PRUEBA" : "producción", urlDePrueba: c.testBaseUrl ?? null, credencialDePruebaConfigurada: c.testSecretSet, dominiosPermitidos: c.allowedHosts ?? [], ...(c.authType === "OAUTH2" ? { oauth2: { clientId: c.authName ?? null, urlToken: c.oauthTokenUrl ?? null, scope: c.oauthScope ?? null } } : {}), firmaPeticiones: c.signRequests, ...(avisosDe.get(c.id) ? { avisosEntrantes: avisosDe.get(c.id) } : {}) })),
          acciones: acciones.map((a) => ({
            id: a.id,
            nombre: a.name,
            descripcion: a.description,
            conexion: a.connection?.name ?? null,
            metodo: a.method,
            url: a.url,
            variableRespuesta: a.responseVar,
            agente: a.agentEnabled ? { tool: a.toolName, cuando: a.agentDescription, parametros: a.agentParams, unaVezPorCliente: a.oncePerCustomer } : null,
            // Con el agente apagado los datos guardados se ven igual (tipo, reglas y origen).
            ...(!a.agentEnabled && Array.isArray(a.agentParams) && a.agentParams.length ? { parametrosGuardados: a.agentParams, notaParametros: "Guardados pero sin efecto: la acción no está disponible para el agente (agentEnabled=false)." } : {}),
            respuesta: {
              camposParaElAgente: a.responseSelect,
              maximoPorLista: a.responseMaxItems,
              textoListoParaCliente: a.replyField,
              reglasDeError: a.errorMap,
              variablesQueGuarda: a.saveVars,
            },
            pideConfirmacion: a.requireConfirmation,
            creaPedido: a.createOrder ?? null,
            alcance: a.scope ?? null,
            limites: { porMinuto: a.maxPerMinute, porClienteAlDia: a.maxPerCustomerDay },
            ...(a.consecutiveFailures > 0 ? { fallosSeguidos: a.consecutiveFailures } : {}),
            llaveIdempotencia: a.idempotencyAuto ? { activa: true, cabecera: a.idempotencyHeader || "Idempotency-Key" } : { activa: false },
            ultimaEjecucion: a.lastRunAt ? { fecha: a.lastRunAt, ok: a.lastRunOk } : null,
            clavesRespuesta: a.lastResponseKeys ?? null,
          })),
          nota: "En flujos: bloque http-request con {accion: nombre}. En productos: digitalDelivery.assignmentMode 'HTTP_ACTION' + httpActionId (y httpActionOptional:true si la acción solo suma un extra y el mensaje debe salir aunque falle). Las conexiones con credencial se crean solo desde el panel (Integraciones → Acciones HTTP).",
        }),
        wrote: false,
      };
    }
    case "probar_accion_http": {
      const actionId = String(args.actionId ?? "").trim();
      if (!actionId) return { result: JSON.stringify({ ok: false, error: "actionId requerido" }), wrote: false };
      const extra = args.variables && typeof args.variables === "object" ? Object.fromEntries(Object.entries(args.variables as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])) : {};
      const r = await testHttpAction(companyId, actionId, extra);
      // Qué haría el agente con esta respuesta según la configuración de la acción.
      const cfg = (await listHttpActions(companyId)).find((x) => x.id === actionId);
      return {
        result: JSON.stringify({
          ok: r.ok,
          estadoHttp: r.httpStatus,
          duracionMs: r.durationMs,
          error: r.error,
          ...(cfg ? { conElAgente: previewAgentOutcome(cfg, { ok: r.ok, httpStatus: r.httpStatus, json: r.json }) } : {}),
          cuerpo: r.body.slice(0, 1500),
          variables: r.vars,
          variablesEntrada: r.variablesEntrada,
          nota: r.ok ? "Usa estas variables como {{clave}} en flujos o {clave} en el mensaje de entrega." : "Revisa URL, conexión y cuerpo; el historial de Integraciones guarda la petición enmascarada.",
        }),
        wrote: false,
      };
    }
    case "transcribir_audio": {
      try {
        const { convo } = await findChatByRef(companyId, args.phone, args.linea);
        const r = await transcribeConversationMessage(companyId, convo.id, String(args.mensajeId ?? ""));
        return { result: JSON.stringify({ ok: true, texto: r.message }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo transcribir" }), wrote: false };
      }
    }
    case "crear_enlace_subida": {
      const productId = String(args.productId ?? "").trim();
      const product = productId ? await prisma.product.findFirst({ where: { id: productId, companyId }, select: { id: true, name: true } }) : null;
      if (!product) return { result: JSON.stringify({ ok: false, error: "Producto no encontrado (usa el id de listar_productos)." }), wrote: false };
      const base = (env.FRONTEND_URL || "https://flowapp.pe").replace(/\/$/, "");
      const token = signProductUploadToken({ companyId, productId: product.id, jti: crypto.randomUUID() });
      return {
        result: JSON.stringify({
          ok: true,
          producto: product.name,
          enlace: `${base}/subir/${token}`,
          venceEn: "30 minutos",
          maxArchivos: 30,
          nota: "Pásale el enlace al dueño tal cual. Cuando diga que terminó, usa ver_producto para ver los archivos nuevos (llegan on-demand, sin descripción) y configúralos.",
        }),
        wrote: false,
      };
    }
    case "liberar_accion_http": {
      try {
        const actionId = String(args.actionId ?? "").trim();
        if (!actionId) return { result: JSON.stringify({ ok: false, error: "actionId requerido" }), wrote: false };
        const { customer } = await findChatByRef(companyId, args.phone, args.linea);
        const r = await releaseHttpAgentLock(companyId, actionId, customer.id);
        return { result: JSON.stringify({ ok: true, liberadas: r.released, cliente: { phone: customer.phone, nombre: customer.name }, nota: r.released ? "El agente puede volver a ejecutar esa acción para este cliente." : "No había bloqueo vigente para ese cliente." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo liberar" }), wrote: false };
      }
    }
    case "ejecutar_accion_http": {
      const ref = String(args.accion ?? "").trim();
      if (!ref) return { result: JSON.stringify({ ok: false, error: "accion requerida (id o nombre)" }), wrote: false };
      const all = await listHttpActions(companyId);
      const hit = all.find((a) => a.id === ref) ?? all.find((a) => a.name.toLowerCase() === ref.toLowerCase());
      if (!hit) return { result: JSON.stringify({ ok: false, error: `No hay una acción «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
      let customerId: string | null = null;
      let conversationId: string | null = null;
      if (args.phone !== undefined && String(args.phone ?? "").trim()) {
        try {
          const c = await findCustomerRef(companyId, args.phone);
          customerId = c.id;
          const convo = await prisma.conversation.findFirst({ where: { companyId, customerId: c.id, channel: { in: await chatChannelsOf(companyId) } }, orderBy: { lastMessageAt: "desc" }, select: { id: true } });
          conversationId = convo?.id ?? null;
        } catch (err) {
          return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "cliente no encontrado" }), wrote: false };
        }
      }
      if (args.avisarCliente === true && !customerId) return { result: JSON.stringify({ ok: false, error: "avisarCliente necesita `phone`: indica a qué cliente se le envía." }), wrote: false };
      try {
        const out = await runActionByOwner(companyId, {
          actionId: hit.id,
          params: (args.params && typeof args.params === "object" ? args.params : {}) as Record<string, unknown>,
          customerId,
          conversationId,
          confirm: args.confirmar === true,
          notifyCustomer: args.avisarCliente === true,
        });
        return { result: JSON.stringify({ accion: hit.name, ...out }), wrote: "ejecutada" in out && out.ejecutada === true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo ejecutar la acción" }), wrote: false };
      }
    }
    case "crear_enlace_conexion": {
      const parsed = httpCreateConnectionSchema.safeParse({
        name: args.nombre,
        baseUrl: args.urlBase,
        authType: args.tipoAuth,
        authName: typeof args.nombreAuth === "string" ? args.nombreAuth : null,
        allowedHosts: Array.isArray(args.dominiosPermitidos) ? args.dominiosPermitidos : undefined,
        oauthTokenUrl: typeof args.urlToken === "string" ? args.urlToken : undefined,
        oauthScope: typeof args.scope === "string" ? args.scope : undefined,
        signRequests: args.firmarPeticiones === true,
      });
      if (!parsed.success) return { result: JSON.stringify({ ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }), wrote: false };
      if (!parsed.data.baseUrl) return { result: JSON.stringify({ ok: false, error: "urlBase requerida (https://…): es el servidor al que irá la credencial." }), wrote: false };
      if (parsed.data.authType === "OAUTH2" && (!parsed.data.oauthTokenUrl || !parsed.data.authName)) {
        return { result: JSON.stringify({ ok: false, error: "Con OAUTH2 hacen falta urlToken (https://… donde se pide el token) y nombreAuth (el client id)." }), wrote: false };
      }
      if ((await listHttpConnections(companyId)).some((c) => c.name.toLowerCase() === parsed.data.name.toLowerCase())) {
        return { result: JSON.stringify({ ok: false, error: `Ya existe una conexión «${parsed.data.name}». Para cambiar su credencial usa rotar_credencial.` }), wrote: false };
      }
      try {
        // La credencial nunca entra por aquí: la conexión nace sin ella.
        const c = await createHttpConnection(companyId, { ...parsed.data, authSecret: undefined, testAuthSecret: undefined });
        if (c.authType === "NONE") return { result: JSON.stringify({ ok: true, conexion: { id: c.id, nombre: c.name, urlBase: c.baseUrl }, nota: "Conexión sin credencial: ya se puede usar." }), wrote: true };
        const link = await createSecureLink(companyId, "CONNECTION_SECRET", c.id);
        return {
          result: JSON.stringify({
            ok: true,
            conexion: { id: c.id, nombre: c.name, urlBase: c.baseUrl, tipoAuth: c.authType, ...(c.authType === "OAUTH2" ? { urlToken: c.oauthTokenUrl } : {}), ...(c.signRequests ? { firmaPeticiones: true } : {}) },
            enlace: link.url,
            vence: link.expiresAt,
            nota: "Dale este enlace al dueño: lo abre en su navegador y escribe ahí la credencial (un solo uso, 30 minutos). Hasta entonces la conexión no tiene credencial. No le pidas la credencial por el chat.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo crear la conexión" }), wrote: false };
      }
    }
    case "rotar_credencial": {
      const ref = String(args.conexion ?? "").trim();
      const conns = await listHttpConnections(companyId);
      const c = conns.find((x) => x.id === ref) ?? conns.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!c) return { result: JSON.stringify({ ok: false, error: `No hay una conexión «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
      if (c.authType === "NONE") return { result: JSON.stringify({ ok: false, error: "Esa conexión no usa credencial." }), wrote: false };
      const test = args.dePrueba === true;
      if (test && !c.testBaseUrl) return { result: JSON.stringify({ ok: false, error: "Esa conexión no tiene entorno de prueba (URL de prueba)." }), wrote: false };
      const link = await createSecureLink(companyId, test ? "CONNECTION_TEST_SECRET" : "CONNECTION_SECRET", c.id);
      return { result: JSON.stringify({ ok: true, conexion: c.name, enlace: link.url, vence: link.expiresAt, nota: "Dale este enlace al dueño para que escriba la credencial nueva (un solo uso, 30 minutos). La anterior sigue valiendo hasta que guarde la nueva." }), wrote: true };
    }
    case "crear_enlace_secreto_webhook": {
      const ref = String(args.webhook ?? "").trim();
      const hooks = await listOutgoingWebhooks(companyId);
      const h = hooks.find((x) => x.id === ref) ?? hooks.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!h) return { result: JSON.stringify({ ok: false, error: `No hay un webhook «${ref}». Mira los nombres con listar_webhooks.` }), wrote: false };
      if (!h.url) return { result: JSON.stringify({ ok: false, error: "Ese webhook ejecuta una acción: no usa secreto de firma." }), wrote: false };
      const link = await createSecureLink(companyId, "WEBHOOK_SECRET", h.id);
      return { result: JSON.stringify({ ok: true, webhook: h.name, enlace: link.url, vence: link.expiresAt, nota: "Dale este enlace al dueño: ahí ve el secreto de la firma una sola vez (30 minutos)." }), wrote: true };
    }
    case "crear_enlace_firma_conexion": {
      const ref = String(args.conexion ?? "").trim();
      const conns = await listHttpConnections(companyId);
      const c = conns.find((x) => x.id === ref) ?? conns.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!c) return { result: JSON.stringify({ ok: false, error: `No hay una conexión «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
      try {
        // Regenerar deja sin valor el secreto anterior; el nuevo tampoco pasa por aquí.
        if (args.regenerar === true) await rotateHttpConnectionSignSecret(companyId, c.id);
        else if (!c.signRequests || !c.signSecretSet) await updateHttpConnection(companyId, c.id, { signRequests: true });
        const link = await createSecureLink(companyId, "CONNECTION_SIGN_SECRET", c.id);
        return {
          result: JSON.stringify({
            ok: true,
            conexion: c.name,
            firmaPeticiones: true,
            enlace: link.url,
            vence: link.expiresAt,
            cabecera: "X-FlowApp-Signature: t=<segundos>,v1=<HMAC-SHA256 hex de \"<t>.<cuerpo>\">",
            nota: "Dale este enlace al dueño: ahí ve el secreto de la firma una sola vez (30 minutos) y lo pone en su sistema.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo preparar la firma" }), wrote: false };
      }
    }
    case "listar_claves_api_entrante": {
      const keys = await listInboundKeys(companyId);
      return {
        result: JSON.stringify({
          claves: keys.map((k) => ({ id: k.id, nombre: k.name, inicio: k.prefix, estado: k.status, creadaPor: k.createdBy, creada: k.createdAt, ultimoUso: k.lastUsedAt })),
          api: {
            base: "https://api.flowapp.pe/api/v1",
            cabecera: "Authorization: Bearer <clave>",
            operaciones: [
              "GET /ping",
              "POST /mensajes {cliente, texto?, mediaUrl?, pasarAHumano?}",
              "POST /recordatorios {cliente, mensaje, enviarEn | enMinutos}",
              "DELETE /recordatorios/:id",
              "GET /pedidos/:ref",
              "PATCH /pedidos/:ref {estado?, nota?, avisar?, guia?, clave?, courier?, costoEnvio?}",
              "POST /chats/atencion-humana {cliente, activar, motivo?}",
              "POST /clientes/crm {cliente, agregarEtiquetas?, quitarEtiquetas?, crm?, columna?}",
            ],
            cliente: "{id} | {telefono} | {referenciaExterna}",
            limite: "60 llamadas por minuto por clave",
          },
          nota: keys.length ? "La clave completa no se muestra: solo se ve al crearla." : "Sin claves. Con generar_clave_api_entrante se crea una.",
        }),
        wrote: false,
      };
    }
    case "generar_clave_api_entrante": {
      try {
        const k = await createPendingInboundKey(companyId, String(args.nombre ?? ""));
        const link = await createSecureLink(companyId, "INBOUND_KEY", k.id);
        return {
          result: JSON.stringify({ ok: true, clave: { id: k.id, nombre: k.name, estado: k.status }, enlace: link.url, vence: link.expiresAt, nota: "Dale este enlace al dueño: al abrirlo ve la clave UNA sola vez (30 minutos) y la copia a su sistema. Si el enlace vence sin abrirse, revoca esta clave y genera otra." }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo crear la clave" }), wrote: false };
      }
    }
    case "revocar_clave_api_entrante": {
      const ref = String(args.clave ?? "").trim();
      const keys = await listInboundKeys(companyId);
      const live = keys.filter((k) => k.status !== "REVOKED");
      const k = keys.find((x) => x.id === ref) ?? live.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!k) return { result: JSON.stringify({ ok: false, error: `No hay una clave «${ref}». Mira los nombres con listar_claves_api_entrante.` }), wrote: false };
      if (k.status === "REVOKED") return { result: JSON.stringify({ ok: true, clave: k.name, estado: "REVOKED", nota: "Ya estaba revocada." }), wrote: false };
      const r = await revokeInboundKey(companyId, k.id);
      return { result: JSON.stringify({ ok: true, clave: r.name, estado: r.status, nota: "Revocada: el sistema que la usaba ya no puede llamar a FlowApp." }), wrote: true };
    }
    case "listar_webhooks": {
      const hooks = await listOutgoingWebhooks(companyId);
      return {
        result: JSON.stringify({
          webhooks: hooks.map((h) => ({ id: h.id, nombre: h.name, eventos: h.events, destino: h.url ? { url: h.url } : { accionHttp: h.actionName ?? h.actionId }, activo: h.active })),
          eventosDisponibles: OUTGOING_WEBHOOK_EVENTS,
          nota: hooks.length ? "El secreto de la firma se ve solo en el panel (al crear o con «Regenerar secreto»)." : "Sin webhooks salientes. Con configurar_webhook_saliente se crea uno.",
        }),
        wrote: false,
      };
    }
    case "configurar_webhook_saliente": {
      const id = String(args.id ?? "").trim();
      const patch: { name?: string; events?: string[]; url?: string | null; actionId?: string | null; active?: boolean } = {};
      if (typeof args.nombre === "string" && args.nombre.trim()) patch.name = args.nombre.trim();
      if (Array.isArray(args.eventos)) {
        const evs = (args.eventos as unknown[]).map((e) => String(e ?? "").trim());
        const bad = evs.filter((e) => !(OUTGOING_WEBHOOK_EVENTS as readonly string[]).includes(e));
        if (bad.length) return { result: JSON.stringify({ ok: false, error: `Eventos no válidos: ${bad.join(", ")}. Válidos: ${OUTGOING_WEBHOOK_EVENTS.join(", ")}` }), wrote: false };
        patch.events = evs;
      }
      if (typeof args.url === "string" && args.url.trim()) patch.url = args.url.trim();
      const actionRef = String(args.accionHttp ?? "").trim();
      if (actionRef) {
        const all = await listHttpActions(companyId);
        const hit = all.find((a) => a.id === actionRef) ?? all.find((a) => a.name.toLowerCase() === actionRef.toLowerCase());
        if (!hit) return { result: JSON.stringify({ ok: false, error: `No hay una acción HTTP «${actionRef}». Mira los nombres con listar_acciones_http.` }), wrote: false };
        patch.actionId = hit.id;
      }
      if (typeof args.activo === "boolean") patch.active = args.activo;
      try {
        if (id) {
          const w = await updateOutgoingWebhook(companyId, id, patch);
          return { result: JSON.stringify({ ok: true, webhook: { id: w.id, nombre: w.name, eventos: w.events, activo: w.active } }), wrote: true };
        }
        if (!patch.name || !patch.events?.length) return { result: JSON.stringify({ ok: false, error: "Para crear indica nombre y eventos, y un destino (url o accionHttp)." }), wrote: false };
        // El secreto se genera pero NO se devuelve al Copiloto.
        const { secret: _secret, ...w } = await createOutgoingWebhook(companyId, { name: patch.name, events: patch.events, url: patch.url ?? null, actionId: patch.actionId ?? null, active: patch.active });
        void _secret;
        return {
          result: JSON.stringify({
            ok: true,
            webhook: { id: w.id, nombre: w.name, eventos: w.events, activo: w.active },
            nota: w.url
              ? "Creado. El sistema destino necesita el SECRETO para verificar la firma: el dueño lo obtiene en el panel (Integraciones → Acciones HTTP → Webhooks → «Regenerar secreto»); yo no puedo verlo."
              : "Creado. Como el destino es una acción, no hace falta secreto: la acción usa la credencial de su conexión.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo guardar el webhook" }), wrote: false };
      }
    }
    case "eliminar_webhook": {
      try {
        await deleteOutgoingWebhook(companyId, String(args.id ?? "").trim());
        return { result: JSON.stringify({ ok: true }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo eliminar" }), wrote: false };
      }
    }
    case "ver_eventos_webhook": {
      const ref = String(args.webhook ?? "").trim();
      let webhookId: string | undefined;
      if (ref) {
        const hooks = await listOutgoingWebhooks(companyId);
        const hit = hooks.find((h) => h.id === ref) ?? hooks.find((h) => h.name.toLowerCase().includes(ref.toLowerCase()));
        if (!hit) return { result: JSON.stringify({ ok: false, error: `No hay un webhook «${ref}».` }), wrote: false };
        webhookId = hit.id;
      }
      const estado = String(args.estado ?? "").toUpperCase();
      const pagina = Math.max(Number(args.pagina) || 1, 1);
      const { items, hasMore } = await listOutgoingWebhookEvents(companyId, {
        webhookId,
        event: typeof args.evento === "string" && args.evento.trim() ? args.evento.trim() : undefined,
        status: ["PENDING", "SENT", "FAILED"].includes(estado) ? estado : undefined,
        page: pagina,
        limit: Math.min(Math.max(Number(args.limite) || 15, 1), 50),
      });
      return {
        result: JSON.stringify({
          envios: items.map((e) => ({
            envioId: e.id,
            eventoId: e.eventId,
            evento: e.event,
            webhook: e.webhookName,
            estado: e.status,
            intentos: e.attempts,
            codigoRespuesta: e.lastStatus,
            error: e.lastError,
            proximoIntento: e.nextAttemptAt,
            enviado: e.sentAt,
            fecha: e.createdAt,
            carga: e.payload,
          })),
          pagina,
          hayMas: hasMore,
          nota: items.length ? "FAILED sin proximoIntento = se agotaron los reintentos: usa reenviar_evento cuando el destino esté arreglado." : "Sin envíos para ese filtro.",
        }),
        wrote: false,
      };
    }
    case "reenviar_evento": {
      try {
        const r = await resendOutgoingWebhookEvent(companyId, String(args.envioId ?? "").trim());
        return { result: JSON.stringify({ ok: r.ok, codigoRespuesta: r.status, error: r.error }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo reenviar" }), wrote: false };
      }
    }
    case "exportar_integracion": {
      const connRef = String(args.conexion ?? "").trim();
      const actionRefs = Array.isArray(args.acciones) ? (args.acciones as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean) : [];
      const isUuid = (v: string) => /^[0-9a-f-]{36}$/i.test(v);
      let connectionId: string | null = null;
      if (connRef) {
        const conns = await listHttpConnections(companyId);
        const hit = conns.find((c) => c.id === connRef) ?? conns.find((c) => c.name.toLowerCase() === connRef.toLowerCase());
        if (!hit) return { result: JSON.stringify({ ok: false, error: `No hay una conexión «${connRef}». Mira los nombres con listar_acciones_http.` }), wrote: false };
        connectionId = hit.id;
      }
      let actionIds: string[] | null = null;
      if (actionRefs.length) {
        const all = await listHttpActions(companyId);
        actionIds = [];
        for (const r of actionRefs) {
          const hit = isUuid(r) ? all.find((a) => a.id === r) : all.find((a) => a.name.toLowerCase() === r.toLowerCase());
          if (!hit) return { result: JSON.stringify({ ok: false, error: `No hay una acción «${r}».` }), wrote: false };
          actionIds.push(hit.id);
        }
      }
      try {
        const out = await exportIntegration(companyId, { connectionId, actionIds });
        return { result: JSON.stringify({ ok: true, ...out, nota: "Guarda el manifiesto o pásalo a importar_integracion en el negocio destino. No lleva credenciales." }), wrote: false };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo exportar" }), wrote: false };
      }
    }
    case "importar_integracion": {
      if (args.manifiesto === undefined || args.manifiesto === null) return { result: JSON.stringify({ ok: false, error: "manifiesto requerido (sale de exportar_integracion)" }), wrote: false };
      const apply = args.previsualizar === false;
      try {
        const out = await importIntegration(companyId, args.manifiesto, { apply });
        return { result: JSON.stringify({ ok: !out.errores.length, ...out }), wrote: out.aplicado };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo importar" }), wrote: false };
      }
    }
    case "crear_url_avisos":
    case "configurar_mapeo_avisos":
    case "probar_mapeo_avisos": {
      const ref = String(args.conexion ?? "").trim();
      const conns = await listHttpConnections(companyId);
      const c = conns.find((x) => x.id === ref) ?? conns.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!c) return { result: JSON.stringify({ ok: false, error: `No hay una conexión «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
      const view = (h: InboundHookView) => ({ conexion: h.conexion, url: h.url, activa: h.active, firma: { modo: h.signMode, cabecera: h.signHeader, ...(h.signOptions ?? {}) }, cabeceraId: h.idHeader || null, cabeceraEvento: h.eventHeader || null, secreto: h.secretSet ? (h.secretSource === "EXTERNO" ? "puesto (lo dio el otro sistema)" : "puesto (generado por FlowApp)") : "FALTA", campoEvento: h.eventField, campoId: h.idField || null, ignorarOrigen: h.ignoreOrigin, mapeo: h.rules });
      try {
        if (name === "probar_mapeo_avisos") {
          const out = await previewInboundHook(companyId, c.id, args.ejemplo, typeof args.evento === "string" ? args.evento : null);
          return { result: JSON.stringify({ ok: true, ...out }), wrote: false };
        }
        if (name === "crear_url_avisos") {
          const externo = args.secretoExterno === true;
          const made = await createInboundHook(companyId, c.id, { externalSecret: externo });
          let hook = made.hook;
          let enlace: { url: string; expiresAt: Date } | null = null;
          let paraQue = "";
          if (args.regenerar === "url") hook = await regenerateInboundHookUrl(companyId, c.id);
          if (externo) {
            if (hook.secretSource !== "EXTERNO") hook = await expectInboundHookExternalSecret(companyId, c.id);
            enlace = await createSecureLink(companyId, "INBOUND_HOOK_SECRET_WRITE", c.id);
            paraQue = "En este enlace el dueño PEGA el secreto que le dio el otro sistema (30 minutos, un solo uso).";
          } else if (made.creada || args.regenerar === "secreto") {
            // El secreto generado no pasa por aquí: el dueño lo ve una vez en el enlace.
            if (!made.creada) hook = (await rotateInboundHookSecret(companyId, c.id)).hook;
            enlace = await createSecureLink(companyId, "INBOUND_HOOK_SECRET", c.id);
            paraQue = "En este enlace el dueño VE el secreto de la firma una sola vez (30 minutos) y lo pone en el otro sistema.";
          }
          if (typeof args.activo === "boolean") hook = await updateInboundHook(companyId, c.id, { active: args.activo });
          return {
            result: JSON.stringify({
              ok: true,
              creada: made.creada,
              avisos: view(hook),
              ...(enlace ? { enlaceSecreto: enlace.url, vence: enlace.expiresAt, paraQue } : {}),
              nota: hook.active ? "La URL está ACTIVA: ya recibe avisos." : "La URL está APAGADA. Falta: " + [hook.secretSet ? null : "poner el secreto (enlace)", hook.rules.length ? null : "el mapeo (configurar_mapeo_avisos)", "encenderla con activo:true"].filter(Boolean).join(", ") + ".",
            }),
            wrote: true,
          };
        }
        // configurar_mapeo_avisos
        const patch: Record<string, unknown> = {};
        if (typeof args.campoEvento === "string") patch.eventField = args.campoEvento;
        if (typeof args.campoId === "string") patch.idField = args.campoId;
        const firma = args.firma as { modo?: string; cabecera?: string; cabeceraTimestamp?: string; plantilla?: string; prefijo?: string; salida?: string; toleranciaSeg?: number } | undefined;
        if (firma?.modo) patch.signMode = firma.modo;
        if (firma?.cabecera) patch.signHeader = firma.cabecera;
        if (firma) {
          const opts: Record<string, unknown> = {};
          for (const k of ["cabeceraTimestamp", "plantilla", "prefijo", "salida", "toleranciaSeg"] as const) if (firma[k] !== undefined) opts[k] = firma[k];
          // Al pasar a este modo las opciones nacen con sus valores por defecto.
          if (Object.keys(opts).length || firma.modo === "HMAC_TIMESTAMP_CABECERA") patch.signOptions = opts;
        }
        if (typeof args.cabeceraId === "string") patch.idHeader = args.cabeceraId;
        if (typeof args.cabeceraEvento === "string") patch.eventHeader = args.cabeceraEvento;
        if (args.ignorarOrigen !== undefined) patch.ignoreOrigin = args.ignorarOrigen;
        let hook = Object.keys(patch).length ? await updateInboundHook(companyId, c.id, patch) : null;
        if (typeof args.quitarEvento === "string" && args.quitarEvento.trim()) hook = await setInboundHookRule(companyId, c.id, args.quitarEvento, null);
        if (typeof args.evento === "string" && args.evento.trim()) {
          if (!Array.isArray(args.acciones) || !args.acciones.length) return { result: JSON.stringify({ ok: false, error: "Indica `acciones` para ese evento (o usa quitarEvento para borrarlo)." }), wrote: false };
          hook = await setInboundHookRule(companyId, c.id, args.evento, args.acciones as unknown[]);
        }
        if (!hook) return { result: JSON.stringify({ ok: false, error: "No indicaste nada que cambiar." }), wrote: false };
        return { result: JSON.stringify({ ok: true, avisos: view(hook), nota: "Prueba el mapeo con probar_mapeo_avisos antes de encender la URL." }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo configurar los avisos" }), wrote: false };
      }
    }
    case "ver_avisos_recibidos": {
      const ref = String(args.conexion ?? "").trim();
      const hooks = await listInboundHooks(companyId);
      const h = ref ? hooks.find((x) => x.connectionId === ref) ?? hooks.find((x) => x.conexion.toLowerCase() === ref.toLowerCase()) : null;
      if (ref && !h) return { result: JSON.stringify({ ok: false, error: `La conexión «${ref}» no tiene URL de avisos. Créala con crear_url_avisos.` }), wrote: false };
      const date = (v: unknown) => (typeof v === "string" && !isNaN(new Date(v).getTime()) ? new Date(v) : undefined);
      const log = await listInboundHookEvents(companyId, { connectionId: h?.connectionId, event: asStr(args.evento) ?? undefined, status: asStr(args.estado) ?? undefined, from: date(args.desde), to: date(args.hasta), page: Number(args.pagina) || 1, limit: 20 });
      return {
        result: JSON.stringify({
          configuracion: (h ? [h] : hooks).map((x) => ({ conexion: x.conexion, url: x.url, activa: x.active, firma: { modo: x.signMode, cabecera: x.signHeader, ...(x.signOptions ?? {}) }, cabeceraId: x.idHeader || null, cabeceraEvento: x.eventHeader || null, secretoPuesto: x.secretSet, origenDelSecreto: x.secretSource, campoEvento: x.eventField, campoId: x.idField || null, ignorarOrigen: x.ignoreOrigin, mapeo: x.rules })),
          total: log.total,
          pagina: log.page,
          avisos: log.items.map((e) => ({ id: e.id, conexion: e.conexion, evento: e.event, idAviso: e.externalId, estado: e.status, recibido: e.createdAt, resultado: e.results, ...(args.conDatos === true ? { datos: e.payload } : {}) })),
          nota: hooks.length ? undefined : "Ninguna conexión tiene URL de avisos todavía. Se crea con crear_url_avisos.",
        }),
        wrote: false,
      };
    }
    case "ver_biblioteca_productos": {
      try {
        const rows = await listLibraryForCompany(companyId);
        const pendientes = await listPendingDeliveries(companyId);
        return {
          result: JSON.stringify({
            // Productos ya agregados que siguen con la entrega de ejemplo (cuenta en prueba).
            ...(pendientes.length ? { entregasPendientes: pendientes.map((p) => ({ productId: p.productId, nombre: p.name, ...(p.gratis ? { seCompletaGratis: true } : p.precioCompletar ? { costoEntregaCompletaPen: p.precioCompletar } : { requierePlan: true }) })) } : {}),
            productos: rows.map((r) => ({
              identificador: r.slug,
              nombre: r.name,
              descripcion: r.description,
              categoria: r.category,
              precioSugerido: r.suggestedPrice,
              moneda: r.currency,
              // Lo que le cuesta al NEGOCIO obtenerlo (en soles, de sus créditos de FlowApp).
              acceso: r.acceso.tipo,
              ...(r.acceso.tipo === "pago" ? { costoPen: r.acceso.precio, ...(r.acceso.precioRegular ? { costoNormalPen: r.acceso.precioRegular } : {}) } : {}),
              trae: { archivos: r.summary.archivos, preguntasFrecuentes: r.summary.preguntas, objeciones: r.summary.objeciones, pasosDeRecordatorio: r.summary.pasosRecordatorio, ficha: r.summary.tieneFicha, entrega: r.summary.tieneEntrega, recursosExtra: r.recursosExtra },
              yaAgregado: Boolean(r.productoId),
              entrega: r.acceso.entrega,
              ...(r.acceso.precioCompletar ? { costoEntregaCompletaPen: r.acceso.precioCompletar } : {}),
              ...(r.otraMoneda ? { nota: "El precio sugerido está en otra moneda que la del negocio." } : {}),
            })),
            saldoCreditosPen: rows[0]?.saldoPen ?? 0,
            nota: rows.length ? "Agrega uno con agregar_producto_biblioteca: nace apagado. Los de acceso «pago» se compran con créditos (o con un cupón)." : "La biblioteca está vacía por ahora.",
          }),
          wrote: false,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo leer la biblioteca" }), wrote: false };
      }
    }
    case "agregar_producto_biblioteca": {
      try {
        const rows = await listLibraryForCompany(companyId);
        const wanted = String(args.producto ?? "").trim().toLowerCase();
        const row = rows.find((r) => r.slug === wanted) ?? rows.find((r) => r.name.toLowerCase() === wanted) ?? rows.find((r) => wanted.length >= 4 && r.name.toLowerCase().includes(wanted));
        if (!row) return { result: JSON.stringify({ ok: false, error: "No encontré ese producto en la biblioteca. Revisa ver_biblioteca_productos." }), wrote: false };
        if (row.productoId && args.otraVez !== true) {
          return { result: JSON.stringify({ ok: false, yaAgregado: true, productId: row.productoId, mensaje: `«${row.name}» ya está en el catálogo del negocio. Para crear otra copia, repite con otraVez:true.` }), wrote: false };
        }
        const cupon = typeof args.cupon === "string" ? args.cupon.trim() : "";
        if (row.acceso.tipo === "pago" && !cupon) {
          const precio = row.acceso.precio;
          // Gastar créditos exige que el dueño haya aceptado el precio exacto.
          if (Number(args.precioAceptado) !== precio) {
            return { result: JSON.stringify({ ok: false, requierePago: true, costoPen: precio, saldoCreditosPen: row.saldoPen, alcanza: row.saldoPen >= precio, mensaje: `«${row.name}» cuesta S/ ${precio.toFixed(2)} de créditos (saldo: S/ ${row.saldoPen.toFixed(2)}). Díselo al dueño y, si acepta, repite con precioAceptado:${precio}. Si tiene un cupón, pásalo en cupon.` }), wrote: false };
          }
        }
        // Cuenta en prueba que quiere el producto gratuito COMPLETO ya: se paga el costo de la entrega.
        const completo = row.acceso.entrega === "sin_entrega" && args.entregaCompleta === true && !cupon;
        if (completo) {
          const costo = row.acceso.precioCompletar;
          if (!costo) return { result: JSON.stringify({ ok: false, requierePlan: true, mensaje: `La entrega completa de «${row.name}» llega al activar el plan del negocio (Mi plan). Puedes agregarlo ahora sin la entrega.` }), wrote: false };
          if (Number(args.precioAceptado) !== costo) {
            return { result: JSON.stringify({ ok: false, requierePago: true, costoPen: costo, saldoCreditosPen: row.saldoPen, alcanza: row.saldoPen >= costo, mensaje: `Recibir «${row.name}» completo cuesta S/ ${costo.toFixed(2)} de créditos (saldo: S/ ${row.saldoPen.toFixed(2)}). Díselo al dueño y, si acepta, repite con entregaCompleta:true y precioAceptado:${costo}.` }), wrote: false };
          }
        }
        const out = await installLibraryProduct(companyId, row.id, "copilot", { cupon: cupon || null, expectedPrice: completo ? row.acceso.precioCompletar : row.acceso.tipo === "pago" && !cupon ? row.acceso.precio : null, completo });
        return { result: JSON.stringify({ ok: true, ...out }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo agregar el producto" }), wrote: false };
      }
    }
    case "completar_entrega_biblioteca": {
      try {
        const pend = await listPendingDeliveries(companyId);
        const wanted = String(args.producto ?? "").trim().toLowerCase();
        const row = pend.find((p) => p.productId === wanted) ?? pend.find((p) => p.name.toLowerCase() === wanted) ?? pend.find((p) => wanted.length >= 4 && p.name.toLowerCase().includes(wanted));
        if (!row) return { result: JSON.stringify({ ok: false, error: "Ese producto no tiene la entrega pendiente (o no vino de la biblioteca)." }), wrote: false };
        const cupon = typeof args.cupon === "string" ? args.cupon.trim() : "";
        if (!row.gratis && !cupon) {
          if (!row.precioCompletar) return { result: JSON.stringify({ ok: false, requierePlan: true, mensaje: `La entrega de «${row.name}» se completa sola al activar el plan del negocio (Mi plan). También puede escribir su propia entrega en el producto.` }), wrote: false };
          if (Number(args.precioAceptado) !== row.precioCompletar) {
            return { result: JSON.stringify({ ok: false, requierePago: true, costoPen: row.precioCompletar, saldoCreditosPen: row.saldoPen, alcanza: row.saldoPen >= row.precioCompletar, mensaje: `Completar la entrega de «${row.name}» cuesta S/ ${row.precioCompletar.toFixed(2)} de créditos (saldo: S/ ${row.saldoPen.toFixed(2)}). Díselo al dueño y, si acepta, repite con precioAceptado:${row.precioCompletar}.` }), wrote: false };
          }
        }
        const out = await completeDelivery(companyId, row.instalacionId, "copilot", { cupon: cupon || null, expectedPrice: !row.gratis && !cupon ? row.precioCompletar : null });
        return { result: JSON.stringify({ ok: true, ...out }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo completar la entrega" }), wrote: false };
      }
    }
    case "ver_kit_marketing": {
      const all = await listMarketingKit(companyId);
      const wanted = String(args.producto ?? "").trim().toLowerCase();
      const rows = wanted ? all.filter((r) => r.productId === wanted || r.productName.toLowerCase().includes(wanted)) : all;
      const TIPO: Record<string, string> = { COPY: "copy", IMAGE: "imagen", VIDEO: "video", AUDIO: "audio", FILE: "archivo", LINK: "enlace" };
      return {
        result: JSON.stringify({
          recursos: rows.map((r) => ({ producto: r.productName, tipo: TIPO[r.kind] ?? "archivo", titulo: r.title, ...(r.body ? { texto: r.body } : {}), ...(r.url ? { url: r.url } : {}) })),
          nota: rows.length ? "Los copys se copian tal cual o se adaptan; los archivos se pueden usar en campañas." : "Todavía no hay recursos: llegan al agregar un producto de la biblioteca que los traiga.",
        }),
        wrote: false,
      };
    }
    case "ver_catalogo_integraciones": {
      const rows = await listIntegrationCatalog(companyId);
      return {
        result: JSON.stringify({
          integraciones: rows.map((r) => ({
            identificador: r.slug,
            nombre: r.name,
            descripcion: r.description,
            categoria: r.category,
            version: r.version,
            trae: r.resumen,
            ...(r.setupGuide ? { comoConectarla: r.setupGuide } : {}),
            instalada: r.installed,
            versionInstalada: r.installedVersion,
            hayActualizacion: r.updateAvailable,
            ...(r.updateAvailable && r.notes ? { novedades: r.notes } : {}),
            ...(r.retired ? { nota: "Ya no está en el catálogo: sigue funcionando y se puede desinstalar, pero no actualizar." } : {}),
          })),
          nota: rows.length ? "Instala con instalar_integracion (primero la vista previa)." : "El catálogo está vacío por ahora.",
        }),
        wrote: false,
      };
    }
    case "instalar_integracion": {
      try {
        const out = await installFromCatalog(companyId, String(args.integracion ?? ""), { apply: args.aplicar === true });
        return { result: JSON.stringify({ ok: !out.errores.length, ...out }), wrote: out.aplicado };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo instalar" }), wrote: false };
      }
    }
    case "desinstalar_integracion": {
      try {
        const out = await uninstallFromCatalog(companyId, String(args.integracion ?? ""), { apply: args.aplicar === true });
        return { result: JSON.stringify({ ok: true, ...out }), wrote: out.aplicado };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo desinstalar" }), wrote: false };
      }
    }
    case "probar_integracion": {
      const ref = String(args.conexion ?? "").trim();
      const conns = await listHttpConnections(companyId);
      const c = conns.find((x) => x.id === ref) ?? conns.find((x) => x.name.toLowerCase() === ref.toLowerCase());
      if (!c) return { result: JSON.stringify({ ok: false, error: `No hay una conexión «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
      try {
        const datos = args.datos && typeof args.datos === "object" && !Array.isArray(args.datos) ? (args.datos as Record<string, Record<string, unknown>>) : undefined;
        const out = await testIntegration(companyId, c.id, { datos });
        return { result: JSON.stringify({ ok: out.resumen.fallas === 0, ...out }), wrote: false };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo probar" }), wrote: false };
      }
    }
    case "ver_logs_accion_http": {
      const ref = String(args.accion ?? "").trim();
      let actionId: string | undefined;
      if (ref) {
        if (/^[0-9a-f-]{36}$/i.test(ref)) actionId = ref;
        else {
          const hit = (await listHttpActions(companyId)).filter((a) => a.name.toLowerCase().includes(ref.toLowerCase()));
          if (!hit.length) return { result: JSON.stringify({ ok: false, error: `No hay una acción que se llame «${ref}». Mira los nombres con listar_acciones_http.` }), wrote: false };
          if (hit.length > 1) return { result: JSON.stringify({ ok: false, error: `Varias acciones coinciden con «${ref}»: ${hit.map((a) => a.name).join(", ")}. Indica el nombre completo o el id.` }), wrote: false };
          actionId = hit[0].id;
        }
      }
      const dayEnd = (v: string) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T23:59:59.999` : v);
      const limite = Math.min(Math.max(Number(args.limite) || 15, 1), 50);
      const pagina = Math.max(Number(args.pagina) || 1, 1);
      const estado = String(args.estado ?? "").toUpperCase();
      const origen = String(args.origen ?? "").toUpperCase();
      const entorno = String(args.entorno ?? "").toLowerCase();
      const { items, hasMore } = await listHttpRuns(companyId, {
        actionId,
        phone: typeof args.cliente === "string" ? args.cliente : undefined,
        status: (["OK", "ERROR", "TIMEOUT", "BLOCKED", "FALLIDAS"].includes(estado) ? estado : undefined) as "OK" | "ERROR" | "TIMEOUT" | "BLOCKED" | "FALLIDAS" | undefined,
        source: ["AGENT", "FLOW", "DELIVERY", "TEST"].includes(origen) ? origen : undefined,
        from: typeof args.desde === "string" ? args.desde : undefined,
        to: typeof args.hasta === "string" ? dayEnd(args.hasta) : undefined,
        environment: entorno === "prod" || entorno === "test" ? entorno : undefined,
        page: pagina,
        limit: limite,
      });
      return {
        result: JSON.stringify({
          ejecuciones: items.map((r) => {
            const req = (r.request ?? {}) as { method?: string; url?: string; body?: string | null };
            const resp = (r.response ?? {}) as { body?: string };
            return {
              fecha: r.createdAt,
              accion: r.actionName ?? "(acción borrada o petición suelta)",
              cliente: r.customerPhone ? `${r.customerName ?? "sin nombre"} · ${r.customerPhone}` : null,
              origen: r.source,
              estado: r.status,
              codigoHttp: r.httpStatus,
              duracionMs: r.durationMs,
              enviado: `${req.method ?? ""} ${req.url ?? ""}${req.body ? ` · ${String(req.body).slice(0, 500)}` : ""}`.trim(),
              respuesta: String(resp.body ?? "").slice(0, 400) || null,
              error: r.error,
              ...(r.isTest ? { entorno: "prueba" } : {}),
            };
          }),
          pagina,
          hayMas: hasMore,
          ...(hasMore ? { siguientePagina: pagina + 1 } : {}),
          nota: items.length ? "La más reciente va primero. Los secretos salen enmascarados (•••)." : "Sin ejecuciones para ese filtro.",
        }),
        wrote: false,
      };
    }
    case "configurar_alertas_http": {
      const patch: { enabled?: boolean; failThreshold?: number; extraPhone?: string | null } = {};
      if (typeof args.activo === "boolean") patch.enabled = args.activo;
      if (args.umbralFallos !== undefined && Number.isFinite(Number(args.umbralFallos))) patch.failThreshold = Number(args.umbralFallos);
      if (args.avisarA === null) patch.extraPhone = null;
      else if (typeof args.avisarA === "string") {
        const d = args.avisarA.replace(/\D/g, "");
        if (d && (d.length < 8 || d.length > 15)) return { result: JSON.stringify({ ok: false, error: "avisarA debe ser un número con código de país (ej. 51987654321)" }), wrote: false };
        patch.extraPhone = d || null;
      }
      const changed = Object.keys(patch).length > 0;
      const cfg = changed ? await setHttpAlertConfig(companyId, patch) : await getHttpAlertConfig(companyId);
      const pay = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { notificationPhone: true } });
      return {
        result: JSON.stringify({
          ok: true,
          alertas: { activo: cfg.enabled, umbralFallos: cfg.failThreshold, avisarA: cfg.extraPhone, numeroDeAvisosDelDueno: pay?.notificationPhone ?? null },
          nota: !cfg.enabled
            ? "Las alertas están APAGADAS: nadie se entera si una integración empieza a fallar. Enciéndelas con {activo:true} si el dueño lo confirma."
            : !pay?.notificationPhone && !cfg.extraPhone
              ? "Están encendidas pero el negocio no tiene número de avisos (Pagos → número de notificación) ni número extra: el aviso no tiene a quién llegar."
              : "Encendidas. El aviso sale por el WhatsApp del negocio.",
        }),
        wrote: changed,
      };
    }
    case "editar_conexion_http": {
      const connectionId = String(args.connectionId ?? "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(connectionId)) return { result: JSON.stringify({ ok: false, error: "connectionId requerido (sale de listar_acciones_http)" }), wrote: false };
      const raw = (args.data && typeof args.data === "object" ? args.data : {}) as Record<string, unknown>;
      // Solo lo que no es credencial: cambiar la URL base o el secreto podría mandar la credencial a otro sitio.
      const blocked = Object.keys(raw).filter((k) => !["name", "agentInstructions", "timeoutMs", "useTest", "oauthScope", "signRequests"].includes(k));
      if (blocked.length) {
        return { result: JSON.stringify({ ok: false, error: `Desde aquí no se puede cambiar: ${blocked.join(", ")}. La URL base, el tipo de credencial y el secreto se cambian solo en el panel (Integraciones → Acciones HTTP → Conexiones).` }), wrote: false };
      }
      const parsed = httpUpdateConnectionSchema.safeParse(raw);
      if (!parsed.success) return { result: JSON.stringify({ ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }), wrote: false };
      try {
        const c = await updateHttpConnection(companyId, connectionId, parsed.data);
        if (parsed.data.useTest === true && !c.testBaseUrl) {
          await updateHttpConnection(companyId, connectionId, { useTest: false });
          return { result: JSON.stringify({ ok: false, error: "Esta conexión no tiene URL de prueba. El dueño debe ponerla en el panel (Integraciones → Acciones HTTP → Conexiones → Entorno de prueba) antes de encender el interruptor." }), wrote: false };
        }
        return { result: JSON.stringify({ ok: true, conexion: { id: c.id, nombre: c.name, instruccionesAgente: c.agentInstructions ?? null, tiempoEsperaMs: c.timeoutMs, entorno: c.useTest && c.testBaseUrl ? "PRUEBA" : "producción", firmaPeticiones: c.signRequests, ...(c.authType === "OAUTH2" ? { scope: c.oauthScope ?? null } : {}) } }), wrote: true };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo editar la conexión" }), wrote: false };
      }
    }
    case "ver_historial_integracion": {
      const tipoArg = String(args.tipo ?? "").toLowerCase();
      const entityType = tipoArg === "accion" ? ("HTTP_ACTION" as const) : tipoArg === "conexion" ? ("HTTP_CONNECTION" as const) : undefined;
      const id = String(args.id ?? "").trim();
      const nombre = String(args.nombre ?? "").trim().toLowerCase();
      let rows = await listIntegrationRevisions(companyId, { entityType, entityId: /^[0-9a-f-]{36}$/i.test(id) ? id : undefined, limit: 60 });
      if (nombre) rows = rows.filter((r) => r.entityName.toLowerCase().includes(nombre));
      const CAMBIO: Record<string, string> = { CREATE: "creación", UPDATE: "edición", DELETE: "borrado", RESTORE: "restauración" };
      return {
        result: JSON.stringify({
          versiones: rows.slice(0, 30).map((r) => ({
            versionId: r.id,
            tipo: r.entityType === "HTTP_ACTION" ? "accion" : "conexion",
            elementoId: r.entityId,
            nombre: r.entityName,
            cambio: CAMBIO[r.change] ?? r.change,
            autor: r.actor,
            fecha: r.createdAt,
            cambios: r.changed,
            ...(args.detalle === true ? { copia: r.snapshot } : {}),
          })),
          nota: rows.length
            ? "La más reciente va primero. Para deshacer un cambio, restaura la versión ANTERIOR a ese cambio con restaurar_version (tras confirmación del dueño)."
            : "Sin versiones guardadas para ese filtro. El historial empieza a guardarse desde la primera edición hecha después de activarse esta función.",
        }),
        wrote: false,
      };
    }
    case "restaurar_version": {
      const versionId = String(args.versionId ?? "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(versionId)) return { result: JSON.stringify({ ok: false, error: "versionId requerido (sale de ver_historial_integracion)" }), wrote: false };
      try {
        const r = await restoreIntegrationRevision(companyId, versionId);
        return {
          result: JSON.stringify({
            ok: true,
            restaurado: r,
            nota:
              (r.recreada ? "El elemento se había borrado y se creó de nuevo con otro id: vuelve a enlazarlo en los flujos o productos que lo usaban. " : "") +
              (r.sinConexion ? "La conexión que usaba esa versión ya no existe: la acción quedó sin conexión. " : "") +
              (r.tipo === "conexion" ? "La credencial no se restaura: revisa en el panel que siga puesta. " : "") +
              "Pruébala con probar_accion_http.",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "No se pudo restaurar" }), wrote: false };
      }
    }
    case "crear_accion_http":
    case "editar_accion_http": {
      const raw = (args.data && typeof args.data === "object" ? args.data : {}) as Record<string, unknown>;
      const hdrs = Array.isArray(raw.headers) ? (raw.headers as Array<{ key?: unknown }>) : [];
      if (hdrs.some((h) => typeof h?.key === "string" && /^(authorization|x-api-key|api-key)$/i.test(h.key))) {
        return { result: JSON.stringify({ ok: false, error: "No pongas credenciales en headers: el dueño debe crear una CONEXIÓN en Integraciones → Acciones HTTP y tú referenciarla con connectionId." }), wrote: false };
      }
      if (name === "crear_accion_http") {
        const parsed = httpCreateActionSchema.safeParse(raw);
        if (!parsed.success) return { result: JSON.stringify({ ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }), wrote: false };
        const created = await createHttpAction(companyId, parsed.data);
        return { result: JSON.stringify({ ok: true, accion: { id: created.id, nombre: created.name, tool: created.toolName }, nota: "Pruébala con probar_accion_http antes de usarla en un flujo o en la entrega." }), wrote: true };
      }
      const actionId = String(args.actionId ?? "").trim();
      if (!actionId) return { result: JSON.stringify({ ok: false, error: "actionId requerido" }), wrote: false };
      const parsed = httpUpdateActionSchema.safeParse(raw);
      if (!parsed.success) return { result: JSON.stringify({ ok: false, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }), wrote: false };
      const updated = await updateHttpAction(companyId, actionId, parsed.data);
      return { result: JSON.stringify({ ok: true, accion: { id: updated.id, nombre: updated.name, tool: updated.toolName } }), wrote: true };
    }
    case "listar_recursos": {
      const tipoRaw = String(args.tipo ?? "").toUpperCase();
      const tipo = (["IMAGE", "VIDEO", "AUDIO", "PDF", "OTHER", "STICKER"].includes(tipoRaw) ? tipoRaw : null) as LibraryResourceType | null;
      const productId = typeof args.productId === "string" && args.productId.trim() ? args.productId.trim() : null;
      const recursos = await listResourceLibrary(companyId, { productId, tipo });
      const porOrigen: Record<string, number> = {};
      for (const r of recursos) porOrigen[r.origen] = (porOrigen[r.origen] ?? 0) + 1;
      return {
        result: JSON.stringify({
          total: recursos.length,
          porOrigen,
          recursos,
          nota: recursos.length
            ? "Para reutilizar uno, pasa su url como mediaUrl (campañas, respuestas rápidas, recordatorios, presentationFollowups, configurar_tienda media). Los privado=true no sirven fuera del chat."
            : "No hay multimedia en productos, recordatorios ni presentaciones. Se sube desde el panel (Productos → Archivos, Recordatorios) o con adjuntar_foto_producto / generar_imagen.",
        }),
        wrote: false,
      };
    }
    case "listar_recordatorios_programados": {
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
      const pagina = Math.max(1, Math.floor(Number(args.pagina) || 1));
      const offset = (pagina - 1) * limit;
      // Bloque de paginación común a pendientes e historial.
      const paging = (total: number, shown: number) => {
        const paginas = Math.max(1, Math.ceil(total / limit));
        const hayMas = offset + shown < total;
        return { total, pagina, paginas, mostrados: shown, hayMas, ...(hayMas ? { siguientePagina: pagina + 1 } : {}) };
      };
      const estado = String(args.estado ?? "PENDING").toUpperCase();
      if (estado !== "PENDING") {
        const status =
          estado === "SENT" ? ScheduledMessageStatus.SENT : estado === "FAILED" ? ScheduledMessageStatus.FAILED : ScheduledMessageStatus.CANCELLED;
        const from = args.desde ? new Date(String(args.desde)) : new Date(Date.now() - 24 * 60 * 60_000);
        const to = args.hasta ? new Date(String(args.hasta)) : undefined;
        // El resumen se calcula sobre la ventana completa (hasta 500); la página puede ir más allá.
        const [history, totalHist] = await Promise.all([
          listReminderHistory(companyId, { status, from, to, limit: 500 }),
          countReminderHistory(companyId, { status, from, to }),
        ]);
        const pageRows =
          offset + limit <= history.length || history.length < 500
            ? history.slice(offset, offset + limit)
            : await listReminderHistory(companyId, { status, from, to, limit, skip: offset });
        const company = await prisma.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
        const tz = company?.timezone || "America/Lima";
        const hourOf = (d: Date) => new Intl.DateTimeFormat("es-PE", { timeZone: tz, hour: "2-digit", hour12: false }).format(d);
        const timeOf = (r: { sentAt: Date | null; sendAt: Date }) => r.sentAt ?? r.sendAt;
        // Resumen anti-ráfaga: envíos por hora, separación entre consecutivos y por tipo.
        const porHora: Record<string, number> = {};
        const porTipo: Record<string, number> = {};
        for (const r of history) {
          porHora[`${hourOf(timeOf(r))}:00`] = (porHora[`${hourOf(timeOf(r))}:00`] ?? 0) + 1;
          porTipo[r.type] = (porTipo[r.type] ?? 0) + 1;
        }
        const times = history.map((r) => timeOf(r).getTime()).sort((a, b) => a - b);
        const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000);
        const resumen = {
          total: history.length,
          porHora,
          porTipo,
          separacionSeg: gaps.length
            ? { minima: Math.round(Math.min(...gaps)), promedio: Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length), maxima: Math.round(Math.max(...gaps)) }
            : null,
          nota:
            status === ScheduledMessageStatus.SENT
              ? "Separación mínima < 20 s o decenas en la misma hora = ráfaga (riesgo de bloqueo). Ajusta con configurar_recordatorios {quietHours.spreadMinutes, pacing}."
              : "failureReason explica cada caso: «El cliente respondió» y «Se reprogramó tras la respuesta del agente» son el ciclo normal (cada mensaje cancela la serie y cada respuesta programa otra; no son duplicados), «El chat pasó a un asesor», «El cliente compró», fuera de ventana Meta, etc. Sin motivo = cancelado antes del 10-dic-2026.",
        };
        const rows = pageRows.map((r) => ({
          tipo: r.type,
          estado: r.status,
          fecha: timeOf(r),
          cliente: { nombre: r.customer?.name ?? null, phone: r.customer?.phone ?? null },
          ...(r.failureReason ? { motivo: r.failureReason } : {}),
          texto: String(r.body ?? "").slice(0, 120),
        }));
        return {
          result: JSON.stringify({
            resumen: { ...resumen, ...(totalHist > history.length ? { nota2: `El resumen cubre los ${history.length} más recientes de ${totalHist}; acota con desde/hasta para analizar una franja.` } : {}) },
            ...paging(totalHist, rows.length),
            items: rows,
          }),
          wrote: false,
        };
      }
      const tipo = String(args.tipo ?? "").toUpperCase();
      const customerId = args.phone ? (await findCustomerRef(companyId, args.phone)).id : undefined;
      const lateH = Number(args.atrasadosMasDeHoras);
      const page = await listPendingReminders(companyId, {
        type: (LISTABLE_TYPES as string[]).includes(tipo) ? (tipo as ScheduledMessageType) : undefined,
        productId: args.productId ? String(args.productId) : undefined,
        customerId,
        lateOnly: args.soloAtrasados === true,
        // El atraso se filtra en la consulta para que total y páginas sean reales.
        lateMoreThanHours: Number.isFinite(lateH) && lateH > 0 ? lateH : undefined,
        offset,
        limit,
      });
      const nowMs = Date.now();
      const rows = page.items.map((r) => ({
        id: r.id,
        tipo: r.type,
        enviaEl: r.sendAt,
        ...(r.stepIndex != null ? { paso: r.stepCount ? `${r.stepIndex + 1}/${r.stepCount}` : r.stepIndex + 1 } : {}),
              ...(r.extraCount ? { mensajesAdicionalesDelPaso: r.extraCount } : {}),
        ...(r.postponed ? { pospuesto: true } : {}),
        ...(r.holdReason ? { enEspera: r.holdReason } : {}),
        atrasoMin: Math.max(0, Math.round((nowMs - r.dueAt.getTime()) / 60_000)),
        cliente: { nombre: r.customer?.name ?? null, phone: r.customer?.phone ?? null },
        texto: String(r.body ?? "").slice(0, 150),
        multimedia: r.mediaUrl ? { tipo: r.mediaType ?? "image", url: r.mediaUrl } : null,
      }));
      return {
        result: JSON.stringify({
          ...paging(page.total, rows.length),
          atrasados: page.atrasados,
          porTipo: page.porTipo,
          nota:
            page.atrasados > 0
              ? "atrasados = pendientes con más de 1 h de retraso. Si crece día a día, la capacidad (tope por hora × horas de envío) no cubre la demanda: reduce pasos de las secuencias o sube el ritmo con configurar_recordatorios {pacing}. El worker envía solo el paso más reciente cuando varios de un cliente están vencidos y vence los muy atrasados."
              : "Sin atrasos: la cola se está cubriendo a tiempo.",
          ...(page.total > offset + rows.length ? { paginacion: `Hay más: repite la llamada con pagina=${pagina + 1} y los mismos filtros.` } : {}),
          items: rows,
        }),
        wrote: false,
      };
    }

    case "buscar_en_drive":
    case "obtener_muestra": {
      if (!driveSearchEnabled()) {
        return {
          result: JSON.stringify({ ok: false, error: "La búsqueda en Google Drive no está activa en esta plataforma (falta la API key de Google en el servidor). El agente tampoco la tiene. Pídele al soporte de FlowApp activarla." }),
          wrote: false,
        };
      }
      const productId = String(args.productId ?? "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(productId)) return { result: JSON.stringify({ ok: false, error: "productId inválido: usa el uuid de listar_productos" }), wrote: false };
      const product = await prisma.product.findFirst({
        where: { id: productId, companyId },
        select: { id: true, name: true, digitalDelivery: { select: { instructions: true, followupMessages: true } } },
      });
      if (!product) return { result: JSON.stringify({ ok: false, error: "producto no encontrado" }), wrote: false };
      const fu = product.digitalDelivery?.followupMessages;
      const driveProduct = {
        id: product.id,
        companyId,
        digitalDelivery: { instructions: product.digitalDelivery?.instructions ?? "", followupMessages: Array.isArray(fu) ? (fu as Array<{ message?: string }>) : [] },
      };
      const refs = deliveryDriveRefs(driveProduct.digitalDelivery);
      if (!refs.length) {
        return { result: JSON.stringify({ ok: false, error: "La entrega de este producto no tiene links de Google Drive (instructions/followupMessages). Agrégalos con actualizar_producto para que el agente pueda buscar dentro." }), wrote: false };
      }
      try {
        if (name === "obtener_muestra") {
          const tema = String(args.tema ?? "").trim().slice(0, 120);
          if (!tema) return { result: JSON.stringify({ ok: false, error: "indica el tema" }), wrote: false };
          const pick = await pickSample(driveProduct, tema, { minCoincidencia: matchLevelArg(args.minCoincidencia) });
          if (!pick.file) {
            return {
              result: JSON.stringify({
                ok: true,
                encontrado: false,
                producto: product.name,
                coincidencia: pick.coincidencia,
                puntaje: pick.puntaje,
                sugerencias: pick.sugerencias,
                indice: indexSummary(product.id),
                nota: pick.coincidencia === "debil" ? "Solo hay parecido de letras (no es el tema): el agente no lo manda como muestra y ofrece lo más cercano de `sugerencias`." : "No hay archivos de ese tema en la entrega.",
              }),
              wrote: false,
            };
          }
          const kind = driveFileKind(pick.file);
          const max = DRIVE_ATTACH_MAX_BYTES[kind];
          return {
            result: JSON.stringify({
              ok: true,
              encontrado: true,
              coincidencia: pick.coincidencia,
              puntaje: pick.puntaje,
              producto: product.name,
              archivo: describeEntry(pick.file, true),
              ...(pick.folder ? { carpeta: describeEntry(pick.folder, true), via: "carpeta" } : { via: "archivo" }),
              adjuntable: Boolean(max && pick.file.size != null && pick.file.size <= max),
              indice: indexSummary(product.id),
            }),
            wrote: false,
          };
        }
        if (args.reindexar === true) await ensureIndexNow(driveProduct, { force: true });
        const query = String(args.busqueda ?? "").trim().slice(0, 120);
        const folderId = String(args.carpetaId ?? "").trim();
        const offset = Math.max(0, Number(args.offset) || 0);
        if (folderId) {
          const r = await browseProductFolder(driveProduct, folderId, { query, offset, limit: 50 });
          if (!r.folder) return { result: JSON.stringify({ ok: false, error: "esa carpeta no existe o ya no es pública" }), wrote: false };
          return {
            result: JSON.stringify({ ok: true, producto: product.name, fuente: r.fuente, carpeta: describeEntry(r.folder, true), totalEnCarpeta: r.total, offset: r.offset, siguienteOffset: r.nextOffset, truncado: r.truncated, resultados: r.entries.map((e) => describeEntry(e, true)) }),
            wrote: false,
          };
        }
        if (!query) {
          return {
            result: JSON.stringify({
              ok: true,
              producto: product.name,
              accesos: refs.length,
              indice: indexSummary(product.id),
              resultados: refs.map((r) => ({ id: r.id, etiqueta: r.label, tipo: r.kind === "folder" ? "carpeta" : r.kind === "doc" ? "documento" : "archivo", link: driveViewLink({ id: r.id, isFolder: r.kind === "folder", mimeType: r.kind === "doc" ? "application/vnd.google-apps.document" : "" }) })),
              nota: "Pasa busqueda para buscar dentro de las carpetas, carpetaId para listar una, o reindexar=true para reconstruir el índice.",
            }),
            wrote: false,
          };
        }
        const r = await searchProductDrive(driveProduct, query, { offset, limit: 20 });
        return {
          result: JSON.stringify({
            ok: true,
            producto: product.name,
            fuente: r.fuente,
            indice: r.indice,
            ...(r.inaccessible.length ? { sinAcceso: r.inaccessible } : {}),
            total: r.total,
            offset: r.offset,
            siguienteOffset: r.nextOffset,
            resultados: r.entries.map((e) => describeEntry(e, true)),
            nota: r.entries.length ? "El agente ve exactamente esto cuando busca (las carpetas de la entrega sin link para quien no compró)." : "Sin coincidencias: prueba otra palabra, en inglés, el nombre del artista o explora una carpeta con carpetaId.",
          }),
          wrote: false,
        };
      } catch (error) {
        const msg = error instanceof DriveAccessError ? error.message : error instanceof Error ? error.message : "error";
        return { result: JSON.stringify({ ok: false, error: `Google Drive no respondió: ${msg.slice(0, 200)}` }), wrote: false };
      }
    }
    case "editar_recordatorio": {
      const id = String(args.id ?? "").trim();
      if (!id) return { result: JSON.stringify({ ok: false, error: "id requerido (de listar_recordatorios_programados)" }), wrote: false };
      const patch: { body?: string; mediaUrl?: string | null; mediaType?: string | null; sendAt?: Date } = {};
      if (typeof args.mensaje === "string") patch.body = args.mensaje;
      if (args.quitarMultimedia === true) patch.mediaUrl = null;
      else if (typeof args.mediaUrl === "string" && args.mediaUrl.trim()) patch.mediaUrl = args.mediaUrl.trim();
      if (typeof args.mediaType === "string" && args.mediaType.trim()) patch.mediaType = args.mediaType.trim();
      if (typeof args.enviarEn === "string" && args.enviarEn.trim()) patch.sendAt = new Date(args.enviarEn);
      if (!Object.keys(patch).length) return { result: JSON.stringify({ ok: false, error: "Indica qué cambiar: mensaje, mediaUrl/quitarMultimedia o enviarEn" }), wrote: false };
      try {
        const r = await updateScheduledReminder(companyId, id, patch);
        return {
          result: JSON.stringify({
            ok: true,
            recordatorio: {
              id: r.id,
              tipo: r.type,
              enviaEl: r.sendAt,
              ...(r.stepIndex != null ? { paso: r.stepCount ? `${r.stepIndex + 1}/${r.stepCount}` : r.stepIndex + 1 } : {}),
              ...(r.extraCount ? { mensajesAdicionalesDelPaso: r.extraCount } : {}),
              cliente: { nombre: r.customer?.name ?? null, phone: r.customer?.phone ?? null },
              texto: r.body,
              multimedia: r.mediaUrl ? { tipo: r.mediaType ?? "image", url: r.mediaUrl } : null,
            },
            nota:
              r.type === ScheduledMessageType.ABANDONED_CART || r.type === ScheduledMessageType.LEFT_ON_READ
                ? "Si el cliente vuelve a escribir, el bot recrea la secuencia y este cambio se pierde."
                : "Cambio guardado; se envía tal cual a la hora indicada (con el ritmo y horario del negocio).",
          }),
          wrote: true,
        };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo editar" }), wrote: false };
      }
    }

    case "cancelar_recordatorios": {
      const reason = "Cancelado por el dueño (copiloto)";
      const ids = Array.isArray(args.ids) ? (args.ids as unknown[]).map((v) => String(v).trim()).filter(Boolean) : [];
      const f = (args.filtro && typeof args.filtro === "object" ? args.filtro : {}) as Record<string, unknown>;
      const dryRun = args.soloContar === true;
      if (ids.length) {
        if (ids.length > 500) return { result: JSON.stringify({ ok: false, error: "Máximo 500 ids por llamada" }), wrote: false };
        if (dryRun) {
          const seCancelarian = await prisma.scheduledMessage.count({
            where: { id: { in: ids }, companyId, status: ScheduledMessageStatus.PENDING, type: { in: LISTABLE_TYPES } },
          });
          return { result: JSON.stringify({ ok: true, soloContar: true, seCancelarian }), wrote: false };
        }
        const count = await cancelRemindersByIds(companyId, ids, reason);
        const restantes = await listPendingReminders(companyId);
        return {
          result: JSON.stringify({
            ok: true,
            cancelados: count,
            ...(count < ids.length ? { nota: `${ids.length - count} id(s) no existían, no eran de este negocio o ya no estaban pendientes.` } : {}),
            pendientesRestantes: restantes.total,
          }),
          wrote: count > 0,
        };
      }
      const tipo = String(f.tipo ?? "").toUpperCase();
      const late = Number(f.atrasadosMasDeHoras);
      const hasFilter = !!f.phone || !!tipo || !!f.productId || (Number.isFinite(late) && late > 0);
      if (!hasFilter) {
        return { result: JSON.stringify({ ok: false, error: "Indica ids o un filtro (phone, tipo, productId o atrasadosMasDeHoras). No se cancela todo sin filtro." }), wrote: false };
      }
      if (tipo && !(LISTABLE_TYPES as string[]).includes(tipo)) {
        return { result: JSON.stringify({ ok: false, error: `Tipo inválido: ${tipo}` }), wrote: false };
      }
      try {
        const customerId = f.phone ? (await findCustomerRef(companyId, f.phone)).id : undefined;
        const res = await cancelRemindersByFilter(
          companyId,
          {
            type: tipo ? (tipo as ScheduledMessageType) : undefined,
            productId: f.productId ? String(f.productId) : undefined,
            customerId,
            lateMoreThanHours: Number.isFinite(late) && late > 0 ? late : undefined,
          },
          { reason, dryRun },
        );
        const muestra = res.muestra.map((r) => ({ id: r.id, tipo: r.type, horaPlanificada: r.dueAt, cliente: { nombre: r.customer?.name ?? null, phone: r.customer?.phone ?? null } }));
        if (dryRun) {
          return {
            result: JSON.stringify({ ok: true, soloContar: true, seCancelarian: res.count, muestra, nota: "Muestra este número al dueño y cancela solo si confirma (misma llamada sin soloContar)." }),
            wrote: false,
          };
        }
        const restantes = await listPendingReminders(companyId);
        return { result: JSON.stringify({ ok: true, cancelados: res.count, muestra, pendientesRestantes: restantes.total }), wrote: res.count > 0 };
      } catch (err) {
        return { result: JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "no se pudo cancelar" }), wrote: false };
      }
    }

    case "ver_mi_plan": {
      const me = await getBillingMe(companyId);
      if (me.legacy || !me.plan) {
        return {
          result: JSON.stringify({
            ok: true,
            plan: "Acceso completo sin suscripción (cuenta legacy): todos los módulos disponibles, sin vencimiento.",
          }),
          wrote: false,
        };
      }
      return {
        result: JSON.stringify({
          ok: true,
          plan: {
            nombre: me.plan.name,
            precio: `S/ ${me.plan.pricePen}/mes (USD ${me.plan.priceUsd})`,
            estado: me.status,
            vence: me.expiresAt,
            leadsDelMes: {
              usados: me.leadUsage.used,
              limite: me.leadUsage.limit ?? "ilimitados",
              // Regalo del mes dado por FlowApp (ya incluido en el límite).
              ...(me.leadUsage.bonus > 0 ? { leadsDeRegaloEsteMes: me.leadUsage.bonus } : {}),
            },
            modulosIncluidos: me.plan.modules,
            beneficios: me.plan.perks,
            creditosPen: me.wallet.balancePen,
          },
          nota: "Renovar, cambiar de plan, recargar créditos o canjear vales se hace en la página Mi plan (/mi-plan).",
        }),
        wrote: false,
      };
    }

    case "proponer_productos":
    case "proponer_formulario":
    case "ofrecer_opciones":
    case "mostrar_grafico": {
      // Herramientas de interfaz: el panel dibuja el bloque; aquí solo se confirma al modelo.
      return { result: JSON.stringify({ ok: true, nota: "Mostrado en el panel. Continúa con una frase corta." }), wrote: false };
    }

    default:
      return { result: JSON.stringify({ ok: false, error: `herramienta desconocida: ${name}` }), wrote: false };
  }
}

// ---------------------------------------------------------------------------
// Guía curada del sistema: fuente oficial para dudas de uso del panel.
// Mantenerla fiel a la UI real (rutas, labels y pasos) — el copiloto tiene
// PROHIBIDO inventar pasos que no estén aquí.
// ---------------------------------------------------------------------------
const SYSTEM_GUIDE = [
  "=== GUÍA DEL SISTEMA FLOWAPP (fuente oficial — para dudas de uso responde SOLO con esto) ===",
  "FlowApp es un panel donde el dueño configura un agente de ventas IA que atiende su WhatsApp (y opcionalmente un chat web): responde clientes, vende el catálogo, toma pedidos/citas y valida pagos.",
  "",
  "CONEXIÓN DE WHATSAPP — página 'WhatsApp API' (/whatsapp). Hay DOS formas, el tenant elige una:",
  "1) SMS Tools (QR): vincula su número de WhatsApp NORMAL escaneando un QR, igual que WhatsApp Web. Pasos: entrar a WhatsApp API → tarjeta 'SMS Tools (QR)' → botón 'Vincular por QR' → en el celular: WhatsApp → Configuración → Dispositivos vinculados → Vincular un dispositivo → escanear. Queda conectado en minutos y puede seguir usando WhatsApp en su celular. Si se desconecta, hay 'Re-vincular' (nuevo QR).",
  "2) API oficial de Meta (sin QR): número dedicado conectado a la API de WhatsApp Business (Cloud API). En la misma página está el botón 'Abrir guía de conexión' con un wizard paso a paso (~15 min, se hace una vez): crear app en Meta for Developers (tipo Empresa, producto WhatsApp), copiar Phone Number ID y WABA ID, generar un token permanente de Usuario del sistema, y 'Guardar y validar'. OJO: ese número queda dedicado a la plataforma (no se puede usar a la vez en la app normal de WhatsApp). Meta regala un número de prueba para empezar.",
  "Recomendación práctica: SMS Tools es lo más rápido para empezar; Meta es la vía oficial (más estable, requiere pasos técnicos).",
  "",
  "MAPA DEL PANEL (menú lateral, cinco grupos siempre visibles): INICIO (Inicio, Dashboard), BANDEJA (Conversaciones, Comprobantes y la página del rubro: Pedidos / Reservas / Vencimientos), VENTAS (CRM, Productos, Tienda web, Campañas, Embudo), AUTOMATIZACIÓN (Agente IA, Flujos, Recordatorios, Respuestas rápidas) y CONFIGURACIÓN (Empresa, Pagos, Canales, Integraciones, Mi plan). Las páginas de configuración usan PESTAÑAS y SUB-PESTAÑAS en la URL (?tab=…&sub=…) y una sola barra flotante «Guardar cambios». Centro de ayuda está fijo al PIE del menú. En móvil hay un menú inferior con Inicio, Chats, Ventas, Agente y Más: LINKS DE COMPRA (Tienda web → Links de compra; ver_links_compra, crear_link_compra, desactivar_link_compra, guardar_plantilla_link): un link abre la PÁGINA DEL PRODUCTO (landing con el detalle) mostrando el precio normal tachado, el precio del link y el contador si vence; «Comprar ahora» lleva al pago de esa página con el descuento aplicado, sin cupón. El link de un carrito abandonado abre directo en el pago. Antes de repartir links conviene que la landing del producto tenga contenido (foto o video, qué incluye, muestra). PERSONAL = para un cliente (un uso, 48 h por defecto, su celular ya puesto y el correo enmascarado); GENERAL = para grupo, anuncios o redes (sin datos de nadie, con límite de usos y vencimiento opcionales). Vencido o agotado abre igual la página del producto a precio normal con el aviso «esta oferta ya venció»; el descuento del link no se suma con cupones. VARIABLE {link_oferta}: en el cross-sell apunta al producto ofrecido y en los recordatorios al producto del recordatorio (con el precio de oferta del paso); {link_oferta:CODIGO} usa una plantilla y sirve además en el mensaje de entrega, los mensajes adicionales y las respuestas rápidas; cada cliente recibe su propio link y el agente respeta ese mismo precio si prefiere pagar por el chat. Cada venta guarda el link y su origen; los resultados (generados, abiertos, pagos iniciados, compras, monto) se ven por origen. CHECKOUT CORTO: el celular es el primer campo y el correo es opcional cuando hay celular. RECUPERACIÓN DE CARRITO POR WHATSAPP (Tienda web → Recuperación → WhatsApp; configurar_recuperacion_carrito; apagada al nacer): si el comprador deja su celular y no paga, el negocio le escribe con su link personal; el chat queda como «carrito abandonado web», el agente retoma esa compra y a ese chat no le salen los recordatorios de leads normales; al pagar por la web o por el chat el pedido se cierra solo (estado «Pagado por chat» cuando paga en el chat). CROSS-SELL Y ATENCIÓN HUMANA: si el producto pasa a atención humana tras vender, la oferta de otro producto sale primero y recién después se pasa el chat. RECOMPRA: si un cliente que ya compró envía el comprobante de otra compra, el sistema abre la venta nueva y la valida; si no se puede saber qué producto pagó, lo pasa a un asesor. Si el agente no tiene una entrega pendiente que enviar no dice «ya se te envió», y al segundo reclamo de «no me llegó» pasa el chat a un asesor (motivo RECLAMO).",
  "- Inicio (/inicio): estado del sistema (WhatsApp, bot, comprobantes por revisar, chats con una persona, recordatorios atrasados, tienda web), checklist de puesta en marcha con % de avance (se oculta al 100%), cifras de hoy, atajos y la lista de chats que necesitan una persona. /activacion redirige aquí.",
  "- Dashboard (/dashboard): solo métricas, con filtro de periodo/producto y pestañas Resumen · Embudo · Por anuncio · Pagos y entregas · Reportes programados (los reportes automáticos por correo/WhatsApp se configuran AQUÍ, ya no en Empresa).",
  "- PROBAR AL AGENTE (Agente IA → Pruebas; simular_conversacion / ver_simulacion): conversa con el agente real del negocio en un chat de simulación, sin enviar nada por WhatsApp ni programar recordatorios, con pago y entrega simulados. Sirve para dar feedback de la configuración: prueba varios turnos antes y después de cambiar el prompt, una regla, un producto o los recordatorios y reporta qué respondió, qué herramientas usó y qué recordatorios saldrían. Cada mensaje gasta IA como uno real y hay un tope de 40 por hora: úsalo cuando el dueño o la tarea lo pidan, no en bucle. ENTREGA POR CORREO de una compra ya pagada: enviar_entrega_por_correo (mismo servicio y límites que el botón de Comprobantes); por WhatsApp es reenviar_entrega.",
  "- Conversaciones (/conversaciones): chats en vivo; el asesor humano puede intervenir (el bot se pausa), usar respuestas rápidas con /comando y reactivar el bot. Los mensajes enviados muestran su estado: 🕓 enviando, ✓ enviado, ✓✓ entregado, ✓✓ azul leído, ⚠ no se pudo entregar y ✓ tenue cuando WhatsApp no confirmó la entrega. Lo llevan las respuestas del agente, los mensajes del asesor, las respuestas rápidas, los recordatorios y las confirmaciones de pago; las notas del sistema y el chat web no. Sin ✓✓ azul no hay error: el cliente (o la cuenta del negocio) tiene apagadas las confirmaciones de lectura. También se ven las reacciones emoji del cliente y las respuestas citadas. En atención humana el asesor también puede REACCIONAR con emoji a cualquier mensaje y RESPONDER CITANDO un mensaje (como en WhatsApp), pasando el mouse sobre la burbuja. El chat muestra en vivo cuando el cliente está escribiendo o grabando audio, y el cliente ve 'escribiendo…' en su WhatsApp cuando el asesor o el bot redactan. Las llamadas entrantes se rechazan automáticamente y aparecen como evento 📞 en el chat (el bot responde por texto). CHATS FIJADOS: el dueño puede fijar chats sin límite (botón Fijar en el chat o fijar_conversacion por aquí); la lista muestra los 2 fijados más recientes y el resto con 'Ver más'. CHATS FAVORITOS (distinto de fijar): «Marcar favorito» en el menú ⋯ pone un corazón en la lista y el filtro «Solo favoritos» los aísla (favorito en listar_conversaciones, filtro favoritos:true). MENSAJES DESTACADOS: la estrella de cada burbuja (hover en escritorio, mantener pulsado en móvil) lo marca y la pestaña «Destacados» del panel lateral los lista y salta al mensaje (destacado:true en leer_conversacion). CITAS: tocar la cita de un mensaje salta al mensaje citado. AUDIOS: se transcriben solos si hay key de OpenAI para audios; si no se transcribió (o el chat está en atención humana y quieres leerlo), el asesor usa clic derecho → Transcribir sobre el audio (en el celular, mantener pulsado) o tú transcribir_audio; no dispara al agente. STICKERS: los que manda el cliente se ven sin burbuja y se guardan en la galería del negocio con «Guardar sticker»; el asesor envía stickers desde el botón del composer (galería + «Subir imagen», que se convierte sola a WebP 512×512); STICKERS FUERA DEL CHAT: un sticker de la galería también puede ir en respuestas rápidas, campañas, recordatorios, mensajes adicionales de la entrega y de la ficha (followupMessages / presentationFollowups), venta cruzada y flujos (bloque send-sticker), y por aquí con enviar_mensaje_cliente: usa type/mediaType 'sticker' con una mediaUrl de la galería (listar_recursos tipo STICKER da las URLs; otra URL se rechaza o sale como imagen). Un sticker no lleva texto pegado: si hay texto, sale como mensaje aparte después. No se adjunta al correo de entrega. NOTAS DE VOZ DEL AGENTE (Agente IA → Voz, apagadas al nacer; herramienta configurar_voz_agente: sin argumentos muestra la configuración y las voces; también configurar_agente voiceTool): el agente puede responder con una nota de voz generada con la voz del dueño (ElevenLabs, con la clave y el plan del propio negocio). El dueño pega su clave en el panel (nunca por chat), elige la voz (la clonada se crea en elevenlabs.io), escribe CUÁNDO usarla y fija topes (caracteres por nota y notas por día). Para que suene natural: el campo «Cómo hablas» (su forma de hablar al mandar un audio), «Expresividad», estabilidad más baja y los modelos expresivos (Eleven v4 / v3). El agente escribe la nota como se pronuncia (unidades, monedas, siglas en palabras) y el dueño puede dejar una lista «Pronunciación» (GB = gigas). «Probar voz» también pasa el texto por la IA del negocio antes de generar el audio; el acento depende del audio con que se clonó la voz. Reglas del sistema: una nota por turno, sale antes del texto, sin links; precios, links, cuentas y códigos van además por texto; si la voz falla o se llega al tope, el agente responde por texto y el dueño recibe un aviso. El cliente ve «grabando audio…» y en el chat del panel queda el texto dicho; el estado «Escuchado» (aspas azules con 🎧) aparece cuando el cliente la reproduce. Los audios .ogg/.opus de entregas, recordatorios, campañas y respuestas rápidas también salen como nota de voz. En Pruebas (simulador) no se genera audio: se muestra el texto con 🎙️. STICKERS DEL AGENTE (Agente IA → Stickers, apagado al nacer; configurar_agente stickerTool): el dueño elige qué stickers puede enviar el agente y escribe CUÁNDO usa cada uno; el agente envía como máximo uno por turno, después de su texto. El agente IA SÍ 've' los stickers que manda el cliente: visión los describe en una frase (personaje, emoción, texto) y responde en contexto; no pasan por la lectura de comprobantes. NOTAS vs RESPUESTAS DEL FLUJO: la pestaña Notas son notas privadas del equipo (el agente NO las ve); las «Respuestas del flujo» (lo que el cliente contestó en bloques de pregunta de un flujo, chips 📝 en las tarjetas del CRM y lista en Contacto) SÍ entran al contexto del agente y se borran con la × (en el CRM o en Contacto) o con gestionar_cliente_crm quitarRespuestasFlujo. NO CONTACTAR: si un cliente pide que no le escriban más (ya no me escribas, no me molestes…), el agente se despide en una línea, pasa el chat a atención humana, cancela TODOS sus recordatorios pendientes y avisa al dueño por WhatsApp; el cliente queda marcado 'No contactar' (noContactar en ver_cliente/listar_conversaciones) y campañas de WhatsApp y correo + recordatorios automáticos lo excluyen aunque se reactive el bot. La marca se quita desde el chat (Quitar marca) o con actualizar_cliente {noContactar:false}; se pone a mano con {noContactar:true}. ACCIONES HTTP (Integraciones → Acciones HTTP, como el nodo HTTP Request de n8n): el dueño guarda CONEXIONES (URL base + credencial cifrada: Bearer, API key en cabecera o query, Basic; el secreto solo se escribe en el panel y nunca se muestra) y ACCIONES (peticiones con método, URL, query, cabeceras y cuerpo JSON con variables {{nombre}}, {{telefono}}, {{correo}}, {{producto}}, {{precio}}, {{pedido}}, variables del flujo y {{param.x}}; además variables de contexto: {{mensajeId}}, {{conversacionId}}, {{clienteId}}, {{negocioId}}, {{canal}}, {{telefonoE164}} (+51…; vacío si no es un número real), {{telefonoValido}} (false = número oculto de WhatsApp: ahí conviene pedirle el celular al cliente), {{fechaHoy}} (AAAA-MM-DD), {{horaActual}} (HH:mm) y {{zonaHoraria}} del negocio; la lista completa está en crear_accion_http). LLAVE DE IDEMPOTENCIA (por acción, apagada por defecto; en el panel: «Evitar duplicados»): con idempotencyAuto las peticiones que escriben (POST/PUT/PATCH/DELETE) llevan una cabecera, por defecto Idempotency-Key, con valor mensaje:acción:huella; un reintento manda la misma llave y el sistema externo no duplica la reserva o el cobro (solo sirve si esa API la soporta). PARÁMETROS CON TIPO (agentParams): cada dato que manda el agente puede tener type (string, number, integer, boolean, date AAAA-MM-DD, datetime ISO, enum con lista), pattern, min, max, default y source {accion, campo}; con source el valor tiene que copiarse TAL CUAL de la respuesta de otra acción ya ejecutada en el chat (ej. el id de la cancha y la hora que devolvió «consultar disponibilidad»): si el agente lo inventa o le cambia el formato, el sistema no llama a la API y le devuelve los valores válidos. La validación ocurre antes de llamar y el cliente nunca ve ese error. MANEJO DE LA RESPUESTA (por acción, en el panel pestaña «Respuesta»): responseSelect + responseMaxItems dejan pasar al agente solo los campos elegidos (evita respuestas enormes); replyField es un texto ya listo que el sistema envía tal cual y cierra el turno; errorMap decide qué hacer ante cada error (reintentar, consultar otra acción, explicar el motivo, pasar a una persona, callar); saveVars guarda campos de la respuesta en la ficha del cliente como {{var.nombre}} para otras acciones y para los recordatorios; requireConfirmation obliga a que el cliente confirme antes de ejecutar. INSTRUCCIONES DE LA INTEGRACIÓN: cada conexión puede llevar un texto para el agente (editar_conexion_http agentInstructions) que solo entra a su prompt mientras esa conexión tenga acciones activas para el agente; ahí va el «cómo se usa esta integración», no en el prompt general. Para depurar: ver_cliente muestra `variables` (lo que guardaron las acciones, la última respuesta de cada acción y las respuestas del chatbot) y leer_conversacion → turnosDelAgente dice si la acción se llamó. PEDIDO VINCULADO (createOrder en la acción; panel: pestaña «Pedido»): una acción puede crear un pedido de FlowApp con el monto, el adelanto, la referencia y el vencimiento que devuelve el sistema externo; así una reserva o un pedido hecho en ese sistema se COBRA con el flujo normal (mensaje de cobro, comprobante, modo «la reviso yo», Mercado Pago) en cualquier rubro, también servicios. En Pedidos se ve con su referencia externa (listar_pedidos origen ACCION_EXTERNA, filtro referenciaExterna); vencido sin pago se cancela solo. La CONFIRMACIÓN de vuelta al sistema externo cuando el pago se aprueba se hace con un WEBHOOK SALIENTE del evento comprobante.aprobado cuyo destino es una acción (ej. «confirmar reserva» con {{pedido.referenciaExterna}}); si esa acción devuelve un mensaje listo (replyField), el cliente lo recibe. WEBHOOKS SALIENTES (panel: Integraciones → Acciones HTTP → Webhooks): avisan a un sistema externo de comprobantes aprobados o rechazados, cambios de estado de pedidos (pagado, cancelado, vencido, entregado), pagos de Mercado Pago, chats pasados a una persona o devueltos al bot y clientes nuevos; destino URL (POST firmado con HMAC, cabecera X-FlowApp-Signature) o una Acción HTTP; reintentos 1 min, 5 min, 30 min, 2 h; el mismo id de evento en cada reintento. EVENTO «comprobante.sin_validar»: se emite UNA sola vez por comprobante cuando lleva N minutos en PENDIENTE o EN_REVISION sin resolverse (N en Pagos, configurar_pagos {minutosAvisoSinValidar}, 3 por defecto); si al cumplirse el tiempo ya está aprobado, rechazado o ignorado no sale; no sale con el modo ausente encendido ni para comprobantes de más de 2 horas; tope de 20 por hora por negocio. Su carga suma comprobante.metodo, comprobante.pagador, comprobante.motivo (sin_captura | nombre_no_coincide | monto_distinto | sin_cliente | validador_sin_respuesta | otro), comprobante.minutosEsperando y clienteProbable {id, nombre, telefono} (el único chat que espera ese monto, o null); con destino Acción HTTP son variables: {{comprobante.id}}, {{comprobante.monto}}, {{comprobante.moneda}}, {{comprobante.metodo}}, {{comprobante.pagador}}, {{comprobante.motivo}}, {{clienteProbable.telefono}}. Sirve para avisar a otro sistema (por ejemplo una tarea programada de un asistente que abre una sesión por cada aviso): este evento reintenta solo sin respuesta o con 5xx, 2 veces como mucho (al minuto y a los 5 minutos), la acción corre sin sus reintentos propios, y ante 401/403 no reintenta y avisa al dueño por WhatsApp que el token no sirve. El token va en la CONEXIÓN (Bearer), cargado por enlace seguro: nunca por chat. Herramientas: listar_webhooks, configurar_webhook_saliente, eliminar_webhook, ver_eventos_webhook, reenviar_evento. El secreto de la firma solo se ve en el panel. Un negocio sin webhooks no ejecuta nada de esto. CREDENCIALES SIN CHAT: crear_enlace_conexion crea una conexión y devuelve un enlace de un solo uso (30 min) donde el dueño escribe la credencial; rotar_credencial hace lo mismo para cambiarla; crear_enlace_secreto_webhook deja ver una vez el secreto de la firma de un webhook. Nunca pidas ni escribas credenciales en el chat. La credencial de una conexión solo viaja al dominio de su URL base (o a sus «dominios permitidos»): una acción con otra dirección queda bloqueada. OAUTH2: una conexión puede usar OAuth2 client credentials (crear_enlace_conexion con tipoAuth OAUTH2, client id, urlToken y scope); FlowApp pide y renueva el token solo y el client secret se escribe por el enlace. FIRMA DE PETICIONES: crear_enlace_firma_conexion enciende la firma de una conexión (cabecera X-FlowApp-Signature, HMAC-SHA256) y deja ver su secreto una vez. API ENTRANTE: un sistema externo del negocio puede hablarle a FlowApp con una clave (panel: Integraciones → Acciones HTTP → API entrante): enviar mensajes, programar o cancelar recordatorios, consultar y mover pedidos, pasar un chat a una persona o devolverlo al agente, y etiquetar o mover en el CRM. generar_clave_api_entrante da un enlace donde el dueño ve la clave una sola vez; listar_claves_api_entrante muestra las claves y la referencia de la API; revocar_clave_api_entrante la corta al instante. La API respeta «no contactar», la ventana de 24 h de Meta y el ritmo anti-bloqueo, y lo que cambia por la API no vuelve a ejecutar acciones hacia afuera (evita bucles). EJECUTAR A PEDIDO DEL DUEÑO: ejecutar_accion_http corre una acción sin pasar por el agente (confirmar o cancelar una reserva, consultar algo); las que escriben piden confirmación con vista previa, y al cliente solo se le escribe si el dueño lo pide. ALCANCE: una acción puede limitarse a ciertos productos o anuncios (scope). PAGOS DE PEDIDOS CREADOS POR UNA ACCIÓN: el pago se acredita al pedido que el chat estaba cobrando o, si el cliente tiene uno solo posible, a ese; con más de uno y sin señal clara NO se adivina: el chat pasa a una persona y al aprobar el comprobante hay que indicar el pedido (aprobar_comprobante con `pedido`). Un pedido que venció hace poco sin pagos acepta el pago dentro de su plazo (createOrder.pagoTardioMin): se reabre y se avisa al sistema externo. Si la acción enlazada a un evento de pago responde error, se avisa al dueño por WhatsApp y el chat pasa a atención humana. AVISOS ENTRANTES (panel: Integraciones → Acciones HTTP → Avisos): cada conexión puede tener UNA URL que el sistema externo pega en su sección de webhooks; FlowApp valida la firma, no procesa dos veces el mismo aviso y hace lo que diga el mapeo evento → acciones (actualizar pedido por su referencia externa (estado, datos de envío o registrar lo pagado acumulado), enviar mensaje, programar o cancelar recordatorio, pasar a humano o devolver al bot, etiquetar o mover en CRM, o dejar una NOTA interna en el chat que el cliente no ve y el agente sí lee). crear_url_avisos da la URL y un enlace seguro para el secreto (verlo, o pegarlo con secretoExterno:true si lo da el otro sistema); configurar_mapeo_avisos define campos, firma y acciones con {{aviso.campo}} (si el sistema manda la firma en una cabecera y el timestamp en otra, usa el modo HMAC_TIMESTAMP_CABECERA; el id único del aviso también puede leerse de una cabecera con cabeceraId); probar_mapeo_avisos simula sin ejecutar; ver_avisos_recibidos muestra la configuración y el registro. Nace apagada. Un cambio causado por un aviso no se le avisa de vuelta al mismo sistema. Es lo contrario de la API entrante: ahí el sistema externo llama ruta por ruta con una clave; aquí solo pega una dirección. CATÁLOGO DE INTEGRACIONES (panel: Integraciones → Acciones HTTP → Catálogo): paquetes listos que publica FlowApp (por ejemplo WooCommerce, Hotmart o «Make / Zapier / n8n» para llegar a Google Sheets y otras apps), con logo, categoría, versión y una guía «Cómo conectarla» en lenguaje simple (campo comoConectarla de ver_catalogo_integraciones y `guia` al instalar): sigue esa guía paso a paso con el dueño. ver_catalogo_integraciones los lista con su estado en este negocio; instalar_integracion instala o actualiza (siempre vista previa primero; las acciones nuevas nacen sin acceso del agente, los webhooks apagados y la conexión sin credencial); desinstalar_integracion borra solo lo que la instalación creó; probar_integracion corre todas las acciones de una conexión contra el entorno de prueba (sin entorno de prueba solo ejecuta las consultas y simula lo que escribe). Orden recomendado tras instalar: credencial por enlace, probar_integracion, y recién entonces dar acceso al agente y encender los webhooks. COPIA DE INTEGRACIONES: exportar_integracion genera un manifiesto JSON (sin credenciales) de conexiones y acciones; importar_integracion lo aplica en este u otro negocio, emparejando por nombre, SIEMPRE con vista previa primero (previsualizar:true) y aplicando solo tras la confirmación del dueño. En el panel: Integraciones → Acciones HTTP → «Exportar» / «Importar». Úsalo como respaldo antes de cambios grandes y para pasar una integración de un negocio de prueba al real. REGISTRO Y ALERTAS: ver_logs_accion_http lista las ejecuciones con filtros (acción, cliente, estado, origen, fechas, entorno) y qué se envió y qué respondió el sistema externo; leer_conversacion trae en cada turno `accionesHttp` con lo que mandó el agente. configurar_alertas_http enciende el aviso por WhatsApp al dueño cuando una acción falla N veces seguidas o recibe 401/403 (apagado por defecto: recomiéndalo cuando el negocio tenga integraciones en uso). LÍMITES: cada acción puede tener un tope por minuto y por cliente al día (maxPerMinute, maxPerCustomerDay); al pasarlo queda «BLOCKED» y el agente deja de insistir. ENTORNO DE PRUEBA: cada conexión puede tener una dirección y una credencial de prueba (se escriben solo en el panel) y un interruptor (editar_conexion_http useTest) que manda todas sus acciones a prueba; esas ejecuciones quedan marcadas «prueba» y no cuentan para las alertas. Si el dueño va a probar una integración nueva, sugiérele encender el entorno de prueba y apagarlo al terminar. HISTORIAL DE CAMBIOS: toda alta, edición, borrado o restauración de una acción o conexión queda guardada con autor (Panel · nombre, Copiloto, MCP) y campos cambiados; ver_historial_integracion la muestra y restaurar_version vuelve a una versión (la credencial nunca se guarda ni se restaura); en el panel: menú de la fila → «Historial». Si el dueño dice que una integración dejó de funcionar tras un cambio, mira primero el historial. En un mismo turno el agente no repite la misma acción con los mismos datos, pero sí puede llamarla con datos distintos (otra fecha), hasta 3 acciones por turno. La respuesta queda aplanada en variables {{api.status}}, {{api.body}}, {{api.<campo>.<subcampo>}} (responseVar cambia el prefijo). Se usan en TRES lugares: (1) FLUJOS, bloque «Petición HTTP» (http-request, salidas success/error); (2) ENTREGA DEL PRODUCTO, digitalDelivery.assignmentMode 'HTTP_ACTION' + httpActionId: al confirmar el pago se llama a la API y el mensaje de entrega usa {api.campo}; si la API falla el cliente recibe 'un asesor te lo envía', el dueño un aviso con el error y la venta queda en entrega manual; no se genera dos veces para la misma venta. TIENDA WEB: un producto «Generar por API» con entrega por correo encendida SÍ es elegible en la tienda; en una compra web la acción se ejecuta antes del correo (una sola vez por venta, el WhatsApp reutiliza esa respuesta) y el correo lleva lo que devuelve. Si la acción es obligatoria y falla, ese producto no va en el correo y queda para entrega manual. ACCIÓN COMO EXTRA (digitalDelivery.httpActionOptional, por producto, apagada por defecto; panel: editar producto → Entrega del acceso → «Si la acción falla, entregar igual el mensaje»): úsala cuando el mensaje ya entrega el producto (links fijos) y la acción solo suma algo más (un enlace de activación, una licencia de regalo). Encendida: si la acción falla, no responde en 8 segundos o el producto no tiene acción, el cliente recibe igual el mensaje de entrega y los mensajes adicionales SIN los párrafos que usan variables de la acción (un párrafo es el texto entre líneas en blanco, por eso el extra va en su propio párrafo), la venta queda entregada, el chat no pasa a una persona y el dueño recibe un aviso de que faltó el extra; con ella los mensajes adicionales también resuelven {api.campo} y reenviar_entrega vuelve a funcionar sin ejecutar la acción. NO la recomiendes cuando la acción es la que CREA el acceso (licencia, cuenta): ahí debe quedar apagada. No la enciendas por tu cuenta: solo si el dueño lo pide; (3) AGENTE IA: una acción con agentEnabled se vuelve la herramienta accion_<slug> (agentDescription = cuándo usarla; agentParams = datos que pide al cliente; oncePerCustomer = una vez por cliente, p. ej. una licencia demo); CUÁNDO ofrecerla lo decide el prompt del dueño, no el sistema. SUBIR ARCHIVOS DESDE CLAUDE.AI: las imágenes o archivos que el dueño pega en el chat de Claude NO llegan a FlowApp; usa crear_enlace_subida {productId} y dale el enlace (30 min) para que los suba ahí; luego configúralos. Herramientas: listar_acciones_http, probar_accion_http (llama a la API real), crear_accion_http / editar_accion_http (edición PARCIAL: solo lo que mandas cambia; sin credenciales en headers), liberar_accion_http (vuelve a permitir una acción 'una vez por cliente' a un cliente; reiniciar_conversacion también la libera). Si el agente recibe bloqueado:true es que esa acción ya se usó con el cliente y sigue la regla del prompt del dueño. El panel tiene «Importar cURL» y «Probar». Historial de ejecuciones en Integraciones → Acciones HTTP → Ejecuciones (secretos enmascarados). ARCHIVOS: se puede subir y enviar cualquier archivo pdf, xml, xls/xlsx, doc/docx, zip, rar, 7z, txt, csv o pptx (hasta 100 MB; imagen/video/audio hasta 50 MB) desde Recursos, respuestas rápidas, campañas, recordatorios, flujos (bloque Enviar documento), presentación y entrega del producto, tienda y el chat; el cliente lo recibe como documento descargable con su nombre. En Meta solo txt/xls/xlsx/doc/docx/ppt/pptx/pdf viajan como documento; zip/rar/7z/csv/xml se envían como enlace. El agente IA ve los archivos que manda el cliente como '[el cliente envió un archivo: nombre]' (no los abre) y puede enviar los del producto con enviar_multimedia. PESTAÑA RECURSOS del chat (junto a Contacto/Respuestas/Notas): lista la BIBLIOTECA de multimedia del negocio — archivos de productos + multimedia de recordatorios (generales y por producto), banner y mensajes adicionales de presentación y mensajes post-venta — con su origen, filtro por producto y buscador; el asesor la envía al cliente con un clic, con o sin su descripción (al enviarla, el panel resuelve las variantes {a|b} y {nombre}); la misma biblioteca se consulta por aquí con listar_recursos. AVISOS AL DUEÑO: cuando el agente deriva a humano (consulta sin respuesta, negociación, reclamo, pago, flujo, campaña) y cuando un cliente escribe en un chat en atención humana, el dueño recibe un WhatsApp con el link directo al chat (flowapp.pe/conversaciones?id=…). TOMAR EL CONTROL DE UN CHAT DESDE AQUÍ (lo mismo que hace el asesor en el panel): leer_conversacion (trae el id de cada mensaje) → enviar_mensaje_cliente (texto y/o imagen/video/audio/archivo por URL, citando con citarMensajeId; por defecto pasa el chat a atención humana) o enviar_respuesta_rapida (/comando con sus acciones) o reenviar_entrega (vuelve a mandar la entrega configurada del producto, sin venta nueva; en el panel es el botón «Reenviar entrega» de la pestaña Contacto del chat) o reaccionar_mensaje (emoji) → programar_recordatorio_cliente para un seguimiento a una hora → al terminar, atencion_humana {activar:false} REACTIVA el bot (si no, el agente IA no vuelve a responderle). Reactivar el bot (desde el panel, con BOT <número> por WhatsApp o con atencion_humana) limpia la derivación: el agente retoma con lo que respondió el asesor y NO vuelve a derivar por el mismo motivo (solo si el cliente pide una persona o hay un problema nuevo). atencion_humana {activar:true} pausa el bot sin escribir. iniciar_conversacion abre un chat con un número nuevo (solo tras confirmación; en Meta no se puede sin plantilla). reiniciar_conversacion borra el historial (irreversible, solo tras confirmación). Límites automáticos de los envíos del copiloto: nunca a clientes noContactar; en Meta solo dentro de la ventana de 24 h desde el último mensaje del cliente (fuera de ella usa un recordatorio o campaña con plantilla); ritmo anti-bloqueo igual al de los recordatorios (tope por hora y separación entre clientes distintos; si devuelve reintentarEnSeg, espera). La firma del negocio se agrega sola a cada mensaje. Escribe como una persona del negocio: corto, una idea y una pregunta; precios, pagos y enlaces SOLO de ver_producto/ver_configuracion/ver_tienda, nunca inventados.",
  "- CONVERSACIONES (/conversaciones): la lista del panel busca y filtra en TODO el historial del negocio (nombre, teléfono, etapa, etiqueta, anuncio) con scroll infinito, y los mensajes de cada chat se cargan por tramos (los más recientes primero, «Cargar anteriores» arriba). En móvil: lista → chat (atrás vuelve a la lista) → herramientas en hoja inferior (Contacto, Respuestas, Notas, Destacados, Recursos); el menú ⋯ del chat tiene Mensajes destacados, Fijar, Marcar favorito, Etiquetas, Recordatorio, No contactar, Fondo, Reiniciar y Eliminar; escribir en un chat con el bot activo toma el control automáticamente.\n" +
  "- PAGOS POR CHAT (cada línea de WhatsApp es independiente): la entrega (entregar_producto) y el correo (entregar_por_correo) usan SOLO el pago aprobado en ESE chat, nunca un pago del mismo cliente hecho por otra línea ni uno antiguo. Si en ese chat aún no hay pago aprobado, entregar_por_correo NO envía nada: guarda el correo como pendiente (pendienteDePago) y el acceso sale solo al aprobarse el pago; si el agente igual escribe «ya quedó enviado», el sistema no deja salir ese texto (guardia «correo pendiente de pago» en turnosDelAgente). Reenviar por correo una compra de otra línea se hace desde Comprobantes.\n" +
  "- LÍNEAS INDEPENDIENTES (negocios con varias líneas de WhatsApp): cada pago guarda el chat, y por tanto la línea, donde se compró. «Ya compró» se mira SOLO en la línea del chat: quien compró por una línea y escribe a otra es un LEAD NUEVO ahí; el agente le presenta el producto y le cobra normal, sin decirle que ya lo tiene. El comprador de otra línea NO queda sin bot en la línea nueva aunque su número esté en la lista de atención humana. reenviar_entrega y enviar_entrega_por_correo devuelven compraEnOtraLinea:true si la compra fue por otra línea: NO insistas ni regales la entrega; en esa línea se le vende. listar_ventas y listar_comprobantes traen `linea` en cada pago y leer_conversacion trae comprasEnEstaLinea y comprasEnOtrasLineas. El CRM sigue siendo una tarjeta por cliente. Interruptor del negocio: configurar_agente {compartirComprasEntreLineas: true} hace que una compra valga en todas las líneas (apagado por defecto); en el panel está en Canales → WhatsApp → Líneas. Los pagos anteriores a este registro se asignan solos: al único chat del cliente o, si tiene varios, al chat más reciente que ya existía cuando pagó.\n" +
  "- GUARDIAS DE DRIVE (las aplica el sistema, no el prompt; se ven en leer_conversacion → turnosDelAgente.guardias): (1) LINK DE VIDEO PEGADO: si el agente pega en su texto el link de un video pesado de la entrega, el producto tiene driveVideoAttach=true y el cliente aún no compró, el sistema quita el link y manda el video preparado (recorte de driveClipSeconds) como adjunto; si ese video ya se le adjuntó, manda otro de la misma carpeta. Sin driveVideoAttach el link sale como está. (3) MUESTRA PROMETIDA SIN ADJUNTO: si el agente buscó en Drive, encontró archivos y promete una muestra (o escribe una etiqueta como «[ENVIAR MUESTRA]») sin adjuntar nada, el sistema envía el archivo de esa búsqueda que mejor calza con lo que dijo, por el mismo camino de enviar_archivo_drive (aparece como «enviar_archivo_drive por el sistema»); la etiqueta entre corchetes nunca le llega al cliente. (2) «NO LO TENGO»: si el agente le dice al cliente que no tiene algo sin haber buscado en ese turno, el sistema busca con el mensaje del cliente y, si hay resultados, ese texto no sale y el agente responde de nuevo con los resultados a la vista (una llamada extra de IA, un intento). (3) buscar_en_drive y obtener_muestra ignoran palabras de relleno («a ver», «enséñame», «de la», «quiero»…) y buscan por artista y título. No hace falta escribir nada de esto en el prompt del agente.\n" +
  "- MUESTRAS Y DOCUMENTOS ANTES DEL PAGO (guardia del sistema, todos los negocios, sin interruptor y sin costo de IA): (1) MUESTRAS PROPIAS PRIMERO: si un producto tiene archivos propios «a pedido» (los que no van en la presentación) y el cliente aún no compró ESE producto, obtener_muestra del agente busca el tema ahí antes que en Drive; si uno coincide lo envía, si varios empatan el agente elige por la descripción. Por eso conviene subir a la ficha una muestra por tema o nivel, con una descripción clara (ej. «Muestra de 3er grado»). (2) DOCUMENTOS DE LA ENTREGA: a quien no compró ese producto nunca le llega un documento completo de la entrega de Drive. De un PDF sale solo una MUESTRA con las primeras páginas (hasta 3 y nunca más de la mitad del archivo) y la marca de agua «MUESTRA»; Word, Excel, PowerPoint, zip, rar y otros documentos no se adjuntan ni se da su link. Si la muestra del PDF no se puede preparar (PDF protegido, más de 50 MB, una sola página), el sistema manda en su lugar una muestra propia del producto o la imagen de muestra de la ficha, sin dar explicaciones al cliente. Aplica a obtener_muestra, enviar_archivo_drive, buscar_en_drive (el documento aparece sin link) y a los links que el agente pegue en su texto (se retiran). Excepción: los documentos dentro de una carpeta de muestra puesta en la ficha, las FAQs o los recordatorios, y los archivos enlazados ahí, salen completos. Audio, imagen y video no cambian (el video sigue recortado). «Compró» es por producto: comprar otro producto no abre este. En leer_conversacion → turnosDelAgente.guardias se ve «PDF de la entrega enviado como muestra…», «documento de la entrega no enviado…» o «link de documento… retirado». No hay nada que configurar. PEDIDO DE MUESTRA: el agente debe llamar siempre a obtener_muestra y el sistema decide qué sale; si el agente dice que buscó, o se niega a mandar una muestra, sin haber usado ninguna herramienta en ese turno, esa respuesta no sale: el sistema le exige pedir la muestra y responder de nuevo (guardias «negó una muestra sin pedirla al sistema…» y «dijo que buscó sin usar ninguna herramienta…»). Si ves esas guardias seguido en un negocio, revisa que el prompt del dueño no le prohíba al agente mandar muestras.\n" +
  "- BÚSQUEDA EN GOOGLE DRIVE (entrega): si la entrega de un producto digital (digitalDelivery.instructions / followupMessages) trae links de carpetas públicas de Drive, el servidor arma un ÍNDICE EN MEMORIA por producto (nombres, rutas, tamaños; nada en la base; se rehace al reiniciar, cada 12 h y cuando cambian los links; tope 30 000 entradas: packs enormes quedan 'parcial' y lo que falta se busca en vivo). El agente busca en TODOS los niveles con búsqueda aproximada (tool buscar_en_drive: mayúsculas, tildes, orden y errores pequeños no importan), lista carpetas paginadas (carpetaId + offset), saca UNA muestra directa (obtener_muestra: un archivo suelto, nunca carpeta; clasifica la coincidencia exacta/parcial/débil con `puntaje` 0-1 y NO da por encontrado lo débil —solo parecido de letras, ej. 'metallica' ≈ 'medallita'—: responde encontrado:false con `sugerencias` de carpetas/categorías cercanas; `minCoincidencia` ajusta el umbral, default parcial) y adjunta archivos pequeños (enviar_archivo_drive). Qué comparte antes/después del pago lo escribe el dueño en el PROMPT del agente (Agente → prompt/reglas o configurar_agente), sin reglas fijas; PERO el SISTEMA, por su cuenta, retira cualquier link de CARPETA de la entrega que el bot intente mandar a un cliente que no compró (deja nota 🔒 en el chat); si VARIOS productos comparten carpetas (el mismo contenido vendido con distinto ángulo), basta con haber comprado UNO para que esas carpetas pasen; las carpetas de muestra que el dueño puso en la ficha, FAQs, objeciones o recordatorios del producto siempre pasan, y los links de archivos sueltos no se tocan. Con resultados de Drive en el turno, el agente NO deriva por CONSULTA. Requiere carpetas 'cualquiera con el enlace' y la API key de Google de la plataforma (ver_configuracion → driveBusqueda muestra el estado del índice por producto; no la configura el dueño). El dueño prueba aquí con buscar_en_drive / obtener_muestra (reindexar=true fuerza el índice). Comillas: el sistema decodifica entidades HTML (&quot;) en mensajes entrantes y salientes. ADJUNTOS DE DRIVE, dos reglas del sistema: (1) antes de adjuntar un .mp4/.m4v/.3gp/.m4a revisa su formato REAL (no solo la extensión): si el video no es MP4 con H.264 (ej. un MOV o un HEVC/H.265 renombrado a .mp4, que muchos celulares y el panel no reproducen) o el audio no es AAC, NO lo adjunta y el agente lo manda por link; la solución de fondo es volver a exportar ese archivo en MP4 H.264. (2) Un mismo archivo de Drive no se adjunta dos veces al mismo cliente: si el agente lo vuelve a pedir (ej. el cliente dice 'no carga'), el sistema manda el link del archivo en su lugar.",
  "- MONTO DEL PAGO AL VALIDAR (chat, validación automática): el agente aprueba el pago si el cliente pagó el precio vigente (de lista, oferta o precio especial) O MÁS; la venta queda con el monto real pagado. Se perdona hasta 0.10 de redondeo. Si pagó MENOS, no se aprueba solo: el agente le avisa el monto correcto y lo ve un asesor (salvo que ese monto menor se le haya ofrecido como precio acordado).",
  "- CACHÉ DEL TEXTO FIJO (Agente IA → Modelo, interruptor «Caché del texto fijo»; configurar_agente promptCache): baja el costo de la IA sin cambiar lo que el agente sabe. Solo aplica con proveedor Anthropic y modelo claude-haiku-5-5; con otro proveedor o modelo no hace nada. Apagado por defecto. ver_configuracion lo muestra en el agente como promptCache.",
  "- PRECIO ESPECIAL DE UN CLIENTE (rebaja acordada en el chat): cada chat puede tener un precio PERSONAL. Con él el agente IA ofrece, cobra y VALIDA el pago con ese monto en vez del precio de lista, solo para ese cliente. Llega de tres formas: (1) SOLO: cuando el dueño o un asesor le escribe la rebaja al cliente («te lo dejo en 9 soles») desde el panel, con enviar_mensaje_cliente o con el comando por WhatsApp, el sistema lee ese mensaje con IA y lo guarda; (2) a mano en Conversaciones → pestaña Contacto → «Precio especial»; (3) con precio_especial_cliente. Siempre queda una nota interna 🏷️ en el chat (el cliente no la ve) y se ve en la pestaña Contacto, donde se cambia o se quita. REGLAS de la detección sola: solo mensajes escritos por personas (nunca los del agente ni los automáticos); solo si es una rebaja real (mayor que cero y menor al precio de lista); si no se sabe a qué producto aplica, si el producto se vende por planes o si el cliente tiene varios productos o unidades en su pedido, NO se guarda solo y la nota pide fijarlo a mano; ante duda no guarda nada. Se BORRA solo al aprobarse el pago. No cambia el precio del producto para otros clientes (para eso: offerPrice del producto) ni es la oferta escalonada de los recordatorios, aunque usa el mismo lugar. Si un cliente pagó el monto rebajado y la validación no coincidió, revisa con precio_especial_cliente si el chat tenía el precio guardado. leer_conversacion devuelve `precioEspecial` cuando existe.",
  "- REBAJAS EN EL CHAT (precio que acuerda el AGENTE): apagadas por defecto; se encienden en Agente IA → Comportamiento → Rebajas o con configurar_agente rebajas {enabled, rebajaMaximaPct}. Encendidas, cuando el agente IA le deja a un cliente un precio menor al vigente («quedó en 5», «te acepto los 9») ese precio queda guardado como precio personal del chat (herramienta fijar_precio_acordado; si el modelo no la llama, una guardia del sistema lo guarda igual) y el cobro, el link de pago y validar_pago usan ese monto: el cliente paga lo acordado y se aprueba y entrega solo. RESPALDO: si llega un comprobante por menos de lo esperado y ese monto se le ofreció a ese cliente en los últimos mensajes del chat, se valida con ese monto. PISO: nunca se guarda menos que la oferta más baja de los recordatorios del producto (offerPrice de sus pasos); si el producto no tiene ofertas, la rebaja máxima es rebajaMaximaPct del precio vigente (10 % por defecto). Bajo el piso el precio NO se guarda, queda una nota 🏷️ en el chat y se avisa al dueño; ese pago pasa a revisión como siempre. Esto NO autoriza al agente a rebajar: los escalones y las condiciones van en el prompt o en las reglas del dueño. Para subir o bajar el piso de un producto se cambian las ofertas de sus recordatorios (actualizar_producto reminderConfig). AUDITAR: leer_conversacion muestra precioEspecial + precioEspecialOrigen (agente) y en turnosDelAgente «fijar_precio_acordado ✓» o la guardia «precio acordado … guardado por el sistema». Si el dueño reporta «el agente aceptó una rebaja y el pago no validó», revisa primero si las rebajas están encendidas (ver_configuracion → agente.rebajasEnChat).",
  "- MODO AUSENTE DE LOS PAGOS (Pagos → «Modo ausente»; modo_ausente_pagos; apagado por defecto): para cuando el dueño no puede recibir ni revisar pagos (viaje, celular apagado: ValidPay lee los pagos desde ese celular y no reporta nada). Sin este modo, el agente no encuentra el pago, le pide datos al cliente, reintenta una vez y pasa el chat a un asesor que no está. CON EL MODO ACTIVO: el agente sigue vendiendo y respondiendo; cuando el cliente paga o manda su captura NO valida, no pide titular ni otra captura y NO pasa el chat a un asesor: registra el pago «En revisión» (Comprobantes) y envía UNA vez el mensaje de ausencia (uno solo para todos los productos, editable, admite {nombre}). NADA SE ENTREGA SIN VALIDAR, en ningún caso. Si el cliente pregunta por su acceso, el agente le dice que su pago quedó registrado y que se confirma al volver la conexión. A quien ya pagó no le llegan recordatorios de venta. No se avisa al dueño por cada pago. AL VOLVER: cada aviso de ValidPay que entra (aunque llegue horas tarde) hace que el sistema revise los chats en espera (hasta 72 h) y, si el código de seguridad de la captura coincide con un pago, aprueba y ENTREGA solo; lo que no coincide (sin código legible, Plin u otros) queda «En revisión» para aprobar a mano (aprobar_comprobante entrega por el chat). No es seguro que el celular entregue las notificaciones atrasadas al prenderse: si no llegan, se aprueba a mano. Se apaga a mano o a la hora de regreso (`hasta`); no cambia el modo de validación normal (automática o «La reviso yo»). ver_configuracion lo muestra en pagos.modoAusente.",
  "- LÍNEAS DE WHATSAPP (Canales → WhatsApp → subpestaña «Líneas»; solo SMS Tools y solo si FlowApp le dio CUPO al negocio; con cupo 0 la función no existe y nada de esto aplica): un negocio puede tener VARIOS NÚMEROS. Todos comparten productos, agente IA, CRM, pagos, recordatorios y dashboard. La línea PRINCIPAL es el número de siempre; las ADICIONALES se agregan en el panel escaneando un QR (no por chat) y usan la misma cuenta de SMS Tools del negocio. REGLAS: (1) UN CHAT POR NÚMERO: si un cliente escribe a dos líneas son dos chats separados y el agente no ve en uno lo hablado en el otro; las compras sí son del cliente. (2) Cada chat responde SIEMPRE por el número al que escribió el cliente: agente, asesor, entregas, recordatorios, flujos y respuestas rápidas. Nunca sale por otro número. (3) El REPARTO lo hace el anuncio: cada anuncio de Meta apunta a un número; FlowApp no puede mover a un cliente de línea. (4) Cada línea tiene su TOPE de mensajes automáticos por hora (un número nuevo empieza en 30) y su propio ritmo de recordatorios. (5) LÍNEA CAÍDA o apagada: sus recordatorios quedan EN ESPERA (no se cancelan) y siguen solos al reconectar; el dueño recibe UN aviso con cuántos recordatorios esperan y qué anuncios le mandaron gente en las últimas 24 h, para pausarlos en Meta (detalle en «LÍNEA DESCONECTADA», más abajo). (6) GRUPOS: cada grupo guardado es del número que lo administra; un cliente solo se agrega a grupos de la MISMA línea de su chat, y cada línea lleva su cola y su ritmo de altas. (7) AVISOS AL DUEÑO (pago, derivación, pedido, comprobante, CRM): cada línea avisa DESDE SU PROPIO número, el del chat donde pasó; si esa línea no puede enviar, sale por otra conectada (la principal o una adicional), así que una principal caída o baneada no deja al dueño sin avisos. Llegan al número de avisos del negocio (Pagos) salvo que la línea tenga su propio «Avisar a» (configurar_linea_whatsapp {avisarA}; panel: Canales → WhatsApp → Líneas). Un aviso por evento, sin duplicados; cada aviso dice la línea. Los avisos sin chat (falla de la IA, integraciones) salen por la principal o, si no puede, por la primera conectada; los de la tienda web por la «Línea de la tienda». COMANDOS DEL DUEÑO por WhatsApp (BOT número, HUMANO número, «número mensaje»): se contestan por la línea a la que el dueño escribió y actúan sobre el chat del cliente en esa línea (si no existe, sobre el que haya). Reportes y CAMPAÑAS masivas siguen saliendo por la principal. (8) La TIENDA WEB le escribe al comprador por la «Línea de la tienda» (Tienda web → Pagos; por defecto la principal). (9) El rechazo de llamadas vale para todas las líneas. HERRAMIENTAS: ver_lineas_whatsapp (estado, tope, chats y enviados de hoy, anuncios que entran por cada línea) y configurar_linea_whatsapp (renombrar, tope por hora, encender/apagar, número de avisos). listar_conversaciones y leer_conversacion devuelven `linea`; leer_conversacion, enviar_mensaje_cliente e iniciar_conversacion aceptan `linea` (nombre o 'principal') para elegir entre los chats de un mismo cliente; sin ella usan el chat más reciente. PANEL: etiqueta y filtro por línea en Conversaciones y CRM (el CRM tiene una tarjeta por cliente y muestra la línea de su chat más reciente), «Enviar por» al crear una conversación, selector de línea y pestaña «Por línea» en el Dashboard, «Entra por» en el catálogo de anuncios y en «Por anuncio», y selector de línea en Grupos, Mensajes y la prueba de envío. INTEGRACIONES: los webhooks salientes agregan chat.linea y chat.lineaNumero, las Acciones HTTP tienen las variables {{linea}} y {{lineaNumero}}, y la API entrante acepta `linea` al enviar un mensaje; el canal sigue siendo 'whatsapp'. NO garantiza evitar baneos: baja el volumen por número y limita el daño si uno cae. Campañas por línea y flujos por línea todavía no existen.",
  "- LLAMADAS DE WHATSAPP (solo SMS Tools): por defecto toda llamada entrante se rechaza sola y queda en el chat como evento 📞. El dueño puede apagar el rechazo (configurar_llamadas_whatsapp {rechazar:false} o Canales → WhatsApp → SMS Tools → Llamadas) para que la llamada suene en su celular. Cada llamada guarda su resultado (contestada, perdida, rechazada desde el celular, rechazada sola). El agente nunca atiende llamadas: con el rechazo prendido responde por chat sabiendo que el cliente intentó llamar; con el rechazo apagado espera el resultado y solo escribe si nadie contestó. Qué decirle a quien llama (ej. «por aquí te atiendo más rápido») va en el prompt del agente, no hay texto fijo. No se conoce la duración de la llamada.",
  "- GRUPOS DE WHATSAPP (Canales → WhatsApp → Grupos; solo con SMS Tools, con Meta o chat web aparece bloqueado): FlowApp AGREGA clientes a grupos que el dueño ya tiene y, si se enciende el «Chat del grupo», permite LEER y ESCRIBIR en ellos (no crea grupos, no cambia nombre/foto, no nombra admins). Primero se GUARDA el grupo (ver_grupos_whatsapp traerDeLaCuenta=true + guardar_grupo_whatsapp). Formas de agregar: automática por producto (grupoWhatsapp: alComprar / alPresentar / alCobrar), manual DE A UN cliente desde Conversaciones (menú ⋯ o pestaña Contacto; en el CRM, con el botón 👥 de cada tarjeta o «+ Grupo» en la selección múltiple, hasta 100 por vez, que entran al final de la cola) o con agregar_a_grupo_whatsapp, bloque de flujo «Agregar a grupo» (wa-group-add, salidas éxito/error) y la tool opcional del agente (configurar_agente grupoTool). YA NO EXISTE NINGÚN ALTA EN LOTE (ni selección múltiple del CRM, ni etiquetas, ni columna, ni compradores antiguos): se quitó porque WhatsApp suspendía el grupo; a mano se agrega lead por lead y la cola igual los espacia aunque el dueño agregue varios seguidos. REGLAS: la cuenta de WhatsApp debe ser ADMIN del grupo; antes de cada alta FlowApp consulta el grupo y, si WhatsApp lo suspendió, si la cuenta no es admin (y el grupo no tiene link guardado) o si WhatsApp está desconectado, la cola de ese grupo se PAUSA con la causa exacta y se avisa al dueño una vez (tras corregirlo se reanuda); CUENTA SIN ADMIN CON LINK GUARDADO: la cola NO se pausa, cada cliente recibe por su chat el link de invitación (queda Invitado) y el dueño recibe un solo aviso hasta que vuelva a ser admin; quien ya es participante se marca «ya estaba» sin gastar cupo; nunca se agrega a visitantes web ni a clientes en «No contactar»; nadie se duplica; quien salió del grupo no se vuelve a agregar solo. RITMO (clave para que WhatsApp no bloquee el número ni suspenda el grupo): hay UNA cola por NÚMERO (una por negocio si no hay líneas adicionales) que agrega DE A UN contacto y NUNCA dos seguidos. Se configura en Canales → WhatsApp → Grupos → «Ritmo de altas» o con configurar_ritmo_grupos: MINUTOS ENTRE ALTAS (de fábrica 30, mínimo 15), tope por día (30) y horario de altas (8 a 21). Con 1 alta por minuto WhatsApp bloqueó el número tras 6 a 8 altas; con 30 minutos nunca. TODAS las vías pasan por esa cola y lo acumulado nunca sale de golpe (tampoco al abrir el horario o al terminar una pausa). PRIORIDAD: primero lo que se va vendiendo (venta y cobro), luego presentación, agente y flujos, luego las altas a mano y al final el lote del CRM. Un lote de 100 tarda varios días: es el costo de cuidar el número. PAUSA DE LA CUENTA: si WhatsApp rechaza un alta (error 500), las altas de TODO el negocio se detienen 24 h (ver_grupos_whatsapp → altasEnPausa) y luego retoman espaciadas; si el motivo es que el WhatsApp está desconectado, se espera a que lo vuelva a conectar. El dueño puede usar «Reanudar ahora» en el panel, bajo su riesgo. ver_grupos_whatsapp muestra el ritmo, lo usado y el tiempo estimado. En CRM y Conversaciones cada cliente muestra con 👥 los grupos en los que está (invitado se ve atenuado). NÚMERO NUEVO: si el dueño cambia de número de WhatsApp, los grupos guardados eran del número anterior; debe entrar al grupo con el número nuevo, ser admin y volver a guardarlo. INVITACIONES: por la privacidad del cliente muchos reciben una invitación en vez de entrar directo; cuenta como hecho y no se sabe si aceptó hasta 'actualizar_invitados' (ver_miembros_grupo), que solo lee los participantes del grupo. La invitación NO aparece como mensaje en Conversaciones (la envía WhatsApp, no FlowApp): en el chat del cliente queda una nota 👥 «Invitación al grupo enviada» y otra cuando acepta. El texto de esa tarjeta NO se puede personalizar; lo que sí se puede es un MENSAJE PROPIO por grupo que FlowApp envía por el chat justo después (configurar_mensaje_invitacion_grupo o la tarjeta del grupo en el panel; apagado de fábrica; variables {nombre} y {grupo}; solo a invitados, una vez). Un fallo NO se reintenta solo: queda FALLIDO con «Reintentar» a mano. Quien SALIÓ del grupo no se vuelve a agregar por ninguna vía. NÚMERO OCULTO: no se puede agregar directo; se le envía por el chat el mensaje de invitación con el LINK del grupo (el dueño lo guarda en la tarjeta del grupo o con configurar_mensaje_invitacion_grupo link) y queda Invitado; sin link guardado queda FALLIDO con ese motivo. Si WhatsApp no ENTREGA ese mensaje (sale con aviso de no entregado en el chat), el cliente pasa solo a FALLIDO «link_failed» con una nota 👥 en su chat y NO se reenvía solo: el dueño lo reintenta con ver_miembros_grupo accion='reintentar' o el botón «Reintentar», y vuelve a la cola respetando el ritmo. Lo mismo si WhatsApp no pudo ni agregar ni enviar su tarjeta. En modo simulación no se agrega a nadie. GRUPOS POR LÍNEA (negocios con líneas adicionales): cada grupo pertenece a UNA línea (la que lo guardó; `linea` en guardar_grupo_whatsapp) y SOLO ese número agrega gente, con su propio ritmo, tope, horario y pausa (configurar_ritmo_grupos `linea`; ver_grupos_whatsapp → `lineas`). Un cliente solo entra a grupos de la MISMA línea de su chat; nadie pasa a la cola de otra línea, y si una línea cae o queda en pausa su cola ESPERA mientras las demás siguen. GRUPO DE COMPRADORES (guardar_grupo_whatsapp grupoDeCompradores=true, o el interruptor de la tarjeta del grupo en el panel; uno por línea, vale también para la principal y para negocios sin líneas): quien COMPRA entra al grupo de compradores de la línea donde compró, aunque el producto no tenga grupo; si esa línea no tiene uno, va al grupo «al comprar» del producto (solo si ese grupo es de su misma línea). Aplica solo al comprar: alPresentar y alCobrar siguen con el grupo del producto. RESPALDO CON LINK: número oculto, invitación que WhatsApp no pudo mandar o cuenta sin admin → el cliente recibe el link del grupo por el chat de esa misma línea; si su privacidad no deja agregarlo, WhatsApp le manda su tarjeta y FlowApp el mensaje de invitación con el link al final. El link de una venta sale un par de minutos después, para que llegue tras la entrega. Por eso cada grupo de compradores debe tener su link guardado. GRUPO CASI LLENO: al llegar a 980 participantes el dueño recibe un aviso con la línea y el nombre del grupo (WhatsApp corta en 1,024; ver_grupos_whatsapp → `casiLleno`); FlowApp no crea ni cambia el grupo solo: el dueño prepara otro, lo guarda y lo marca como grupo de compradores.",
  "- CHAT DE GRUPOS (Conversaciones → selector «Chats | Grupos»; solo SMS Tools): cada grupo guardado tiene un interruptor «Chat del grupo», APAGADO por defecto (guardar_grupo_whatsapp chat=true o Canales → WhatsApp → Grupos). Encendido: FlowApp recibe y guarda los mensajes del grupo desde ese momento (SIN historial anterior) y el dueño puede responder, citar, mencionar con @, mandar adjuntos y encuestas, ver participantes y sacar gente (si la cuenta es admin). Tools: ver_grupos_whatsapp (chat, último mensaje, sin leer), ver_info_grupo (participantes, admin, solo-admins), leer_chat_grupo, enviar_mensaje_grupo y sacar_de_grupo. REGLAS: un mensaje de grupo NO es un lead (no crea cliente ni gasta cuota) y el agente IA y los flujos JAMÁS responden en un grupo; lo único automático es el bloque de flujo «Enviar al grupo» (wa-group-send), que publica cuando el flujo de un cliente llega a ese paso. Tope de seguridad: 12 mensajes automáticos por grupo y hora (flujos + Copiloto); el asesor en el panel no tiene tope. Grupo «solo admins»: solo se puede escribir si la cuenta es admin. LÍMITES de WhatsApp vía SMS Tools: se VEN las reacciones de los participantes pero no se puede reaccionar; hay un solo ✓✓/visto por mensaje (el primero de cualquier participante), no por persona; un participante puede aparecer con un identificador en vez de su número (privacidad). Si la cuenta sale del grupo, el chat se apaga solo y se avisa al dueño.",
  "- LÍNEA DESCONECTADA (vale para el número PRINCIPAL y para las líneas adicionales, solo SMS Tools): FlowApp revisa cada 3 minutos si cada número sigue conectado. MIENTRAS ESTÁ CAÍDO: sus recordatorios NO se marcan fallidos ni se cancelan, quedan pendientes EN ESPERA con el motivo «línea desconectada» (listar_recordatorios_programados → enEspera; en el panel, Recordatorios → Programados); no salen por otro número; y NO nacen series nuevas de carrito abandonado ni de «dejado en visto» para los chats de esa línea (lo que el dueño programa a mano y lo que pidió el cliente sí se guarda y espera). Si un envío es rechazado por «cuenta desconectada», la línea se anota caída en el momento. AVISOS: uno al caer (tras 5 minutos seguidos caída) y otro al volver; salen por una línea que sí esté conectada (si cayó la principal, por otra línea del negocio) y, si no hay ninguna, por correo al administrador. AL RECONECTAR: (1) por cliente sale un solo paso, el más reciente; (2) los seguimientos automáticos cuya hora ORIGINAL quedó más de 12 h atrás se descartan con motivo «venció durante la caída de la línea» (el atraso se mide con la hora planificada, no con los reintentos); (3) lo que pidió el cliente («escríbeme el sábado») y lo puesto a mano NO se descarta a las 12 h: sale si no pasaron 48 h; (4) el recordatorio de una cita que ya pasó se cancela, no se envía tarde; (5) durante 24 h esa línea sale con TOPE REDUCIDO (de fábrica 10 por hora; configurar_linea_whatsapp {topeAlReconectar}, o en el panel Canales → WhatsApp) y en este orden: citas y renovaciones, luego lo pedido por el cliente o a mano, luego carritos abandonados (quienes ya pidieron los datos de pago), y al final «dejado en visto» del más reciente al más viejo. Pasadas las 24 h vuelve el tope normal. Los recordatorios que ya quedaron FALLIDOS antes de existir esta función no se reviven. ver_lineas_whatsapp muestra el estado, desde cuándo cayó, cuántos esperan y hasta cuándo dura el ritmo reducido. Si el dueño pregunta por qué no salen sus recordatorios, mira primero ver_lineas_whatsapp.\n" +
  "- COLA DE RECORDATORIOS: cada respuesta del bot programa TODOS los pasos de la secuencia de golpe (delays desde ese momento). Cada paso puede llevar VARIOS MENSAJES seguidos (extraMessages, hasta 5: texto + audio + texto) y cuenta como uno; un audio con texto sale como audio + texto aparte. El worker respeta el tope por hora y el horario; dos pasos puestos seguidos a propósito salen los dos en orden (el segundo 1-2 min después); con atraso real (más de 10 min), si varios pasos de un cliente están vencidos envía solo el más reciente (activando el precio de la oferta escalonada más avanzada; nunca sube un precio ya ofrecido) y cancela los demás; un paso con más de 12 h de atraso vence si ya hay uno más nuevo (48 h si es el último); el paso 1 de cada lead tiene prioridad sobre pasos atrasados. listar_recordatorios_programados muestra el total real y los atrasados: si los atrasados crecen, la capacidad (tope/hora × horas) no cubre la demanda. cancelar_recordatorios cancela uno, una selección por ids o un lote por filtro (cliente, tipo, producto, atraso): en lote primero soloContar y confirmación del dueño. editar_recordatorio cambia el texto, la multimedia o la hora de UN recordatorio pendiente (en el panel: Recordatorios → Programados → ✎ Editar); para cambiar muchos, cambia la secuencia. El listado va por páginas (pagina, hayMas, siguientePagina): el total real es `total`, nunca el número de filas mostradas. SEGUIMIENTO INTELIGENTE (configurar_recordatorios {resume, postpone, aiReview}; las tres nacen apagadas): «no repetir pasos» hace que la secuencia continúe en el paso siguiente cuando el cliente responde y vuelve a callar; «posponer a pedido» da al agente la herramienta posponer_seguimiento (un ítem con pospuesto:true es ese mensaje; mientras está vigente no salen otros recordatorios a ese cliente) y trae una GUARDIA: si el agente promete escribir en una fecha («te escribo el lunes a las 9») sin llamar a la herramienta, ese texto no sale y el sistema le exige programarla; si aun así no lo hace, el sistema programa ese día el mensaje de respaldo (postpone.fallbackMessage) y, si no logra leer la fecha, deja una nota interna 🗓️ en el chat. Para saber si el agente llamó a una herramienta en un turno, leer_conversacion devuelve turnosDelAgente (ahí aparecen también las guardias: p. ej. «disculpa por mensaje anterior» = el agente quiso disculparse o desautorizar un mensaje ya enviado, casi siempre un recordatorio, y el sistema no dejó salir esa frase; el agente ve los recordatorios marcados como seguimientos automáticos del negocio y los trata como válidos; «turno cerrado por el sistema: ficha enviada…» = el producto tiene la ficha con cierre propio y por eso el agente no agregó texto tras la ficha, es lo esperado); «revisión con IA» lee el chat antes de enviar y puede omitir un paso (cancelado con motivo «Omitido por revisión IA: …»), gasta consultas de IA y tiene tope diario. Si el dueño se queja de recordatorios que ignoran la conversación o repiten mensajes, explícale estas tres opciones con ver_configuracion → recordatorios.seguimientoInteligente y actívalas solo con su confirmación.\n" +
  "- CRM (/crm): tablero kanban de clientes con columnas y etiquetas (módulo CRM). El Inbox del panel muestra los últimos 100 contactos sin colocar con «Cargar más» y búsqueda por nombre/teléfono; los clientes siguen existiendo aunque no estén en pantalla. CLIENTES por chat: ver_cliente (ficha + notas), actualizar_cliente (nombre, correo, número, datos), agregar_nota_cliente, gestionar_cliente_crm (columna/etiquetas; con quitarRespuestasFlujo borra las respuestas del chatbot 📝 que se ven en la tarjeta y en Contacto — el agente las volverá a preguntar; solo tras confirmación) y eliminar_cliente (solo tras confirmación). PEDIDOS: actualizar_pedido cambia el estado (avisa al cliente como el panel). CITAS: crear_cita, actualizar_cita (estado o reprogramar) y bloquear_horario (bloqueos de agenda: crear, listar, quitar). CALENDARIO: tras cada cita confirmada por el agente o un flujo, el cliente recibe por WhatsApp enlaces para agregarla a Google Calendar / iPhone (crear_cita devuelve esos enlaces en 'calendario' para que el dueño los pegue si la creó a mano) y, si tiene correo en su ficha, una invitación por email. El dueño ve TODAS sus citas y bloqueos en su propio calendario suscribiendo la URL ICS de Empresa → Agenda → «Calendario en tu teléfono» (iPhone: Ajustes → Calendario → Cuentas → Añadir cuenta → Otro → Añadir calendario suscrito; Google Calendar: Otros calendarios → + → Desde URL; Outlook: Agregar calendario → Suscribirse desde web). Es de UN solo sentido (FlowApp → calendario) y se refresca cada ~1 h según el dispositivo; no hay sincronización con Google OAuth. VIDEOLLAMADA (citas online): el dueño pega un enlace FIJO de Meet/Zoom en el servicio (actualizar_producto verticalData.meetingUrl) o uno por defecto para todo el negocio (configurar_empresa meetingUrl); con eso el cliente recibe '🎥 Enlace de la videollamada' junto con los enlaces de calendario al confirmar/reprogramar, en los recordatorios, en el evento del calendario (como ubicación) y en el correo. No se envía si la cita quedó como presencial (modality) o si no hay enlace. Para crear la sala fija de Meet: meet.google.com → «Nueva reunión» → «Crear una reunión para más tarde» → copiar el enlace (los clientes piden unirse y el dueño los admite; Google borra la sala si pasa 1 año sin usarse). crear_cita devuelve 'calendario.meetingUrl'. Aún no hay enlace único por cita (eso requeriría conectar Google con OAuth). REPROGRAMAR: el agente ve en su prompt la cita vigente del cliente y la MUEVE con reprogramar_cita; agendar_servicio no crea una segunda cita si ya hay una vigente (solo con adicional:true). Si el dueño ve citas duplicadas de antes de este cambio, cancele la vieja con actualizar_cita.",
  "- COBRO DADO POR TEXTO (guardia del sistema, todos los negocios, sin interruptor y sin costo de IA): si el agente escribe el número o el titular de un método de pago de Pagos sin llamar a la herramienta de cobro, FUERA del turno de presentación del producto, y además pide la captura o el cliente mostró intención de pagar en ese turno (sí, ok, dale, lo quiero, yape, plin, cuenta, cuánto es, cómo pago…), el sistema deja el chat en ESPERANDO_PAGO con el producto en foco: se cancela «dejó en visto» y arranca «no pagó» desde el paso 1 (respeta los recordatorios propios del producto). No envía nada ni cambia el texto del agente. NO se dispara con el número en la presentación inicial, ni con recordatorios o mensajes de la ficha, ni con un cierre suelto dentro de una respuesta de información, ni si el chat ya estaba cobrando, entregado o con un asesor. Se ve en leer_conversacion → turnosDelAgente como «cobro registrado por el sistema».",
  "- Campañas (/campanas): envíos masivos por WhatsApp (módulo Campañas). Puedes crearlas tú con crear_campana (queda EN BORRADOR): audiencia por etiquetas del CRM, etapa del embudo, anuncio de origen o teléfonos; secuencia de mensajes con {nombre} y SPINTAX {Hola|Buenas|Qué tal} (cada destinatario recibe una variante — recomiéndalo siempre); y ritmo anti-ban con RANGOS aleatorios definidos por el usuario (intervalSec–intervalMaxSec entre contactos, pausa pauseSec–pauseMaxSec cada pauseEvery), tope diario y horario HH:mm. DEFAULTS SEGUROS si no se indica otra cosa: 45–90 s entre contactos, pausa 180–300 s cada 10, tope 60/día (cuenta todas las campañas del negocio), horario 09:00–21:00. GOTCHAS: sin sendFrom, el tope diario reanuda a MEDIANOCHE (recomienda horario 09:00–21:00); tiempos exactos sin rango son patrón detectable (recomienda rango, ej. 60–120 s); en números nuevos recomienda tope diario 30–50 y subirlo de a poco; sin spintax todos reciben el mismo texto (pide ≥3 variantes en saludo, verbo y cierre; nunca en precios ni links). VARIAS LÍNEAS DE WHATSAPP: cada contacto sale SIEMPRE por la línea de su chat (el más reciente si tiene varios) y nunca se crea un chat para enviar: quien no tiene chat en ninguna línea queda «Omitido: sin chat en ninguna línea» y no recibe nada (una lista de teléfonos que nunca escribieron no sale en un negocio con varias líneas). La campaña comparte el tope por hora de cada línea con los recordatorios y nunca lo pasa: si la línea ya llegó, el contacto espera el siguiente hueco (situación 'Esperando hueco') y la campaña sigue con las otras líneas; para que avance más rápido el dueño sube el tope de esa línea en WhatsApp → Líneas. Una línea desconectada no frena a las demás; si solo quedan contactos de líneas desconectadas la campaña se pausa (pauseReason line-down) y avisa. previsualizar_audiencia_campana y crear_campana devuelven el reparto `porLinea` y `sinLinea`: muéstralo. enviar_prueba_campana acepta `linea` y dice por cuál salió. PROTECCIONES AUTOMÁTICAS: solo UNA campaña en curso por negocio; si 5 envíos seguidos fallan se pausa sola (pauseReason failures) y avisa al dueño por WhatsApp. Flujo seguro OBLIGATORIO: previsualizar_audiencia_campana (total real tras exclusiones) → crear borrador → mostrar total + resumenDeEnvio al usuario → enviar_prueba_campana a su número → iniciar_campana SOLO tras su confirmación explícita (el envío masivo es irreversible) → ver_campana para el seguimiento (cómo va, por qué espera, fallidos) → pausar_campana / reanudar_campana (reversibles) o cancelar_campana (irreversible, confirmación con el nombre). MULTIMEDIA EN CAMPAÑAS: para adjuntar algo ya subido (archivo de producto, video de un recordatorio, banner de presentación) usa listar_recursos y pasa su url como mediaUrl en los mensajes — en el panel es el botón 'Insertar recurso' del paso Mensajes.",
  "- FLUJOS — secuencia OBLIGATORIA: (1) ver_bloques_flujo y ver_crm ANTES de diseñar (nunca inventes ids: usa nombres o los ids reales); (2) propón al dueño el flujo en lenguaje llano — qué pregunta y qué opciones numeradas verá el cliente (muéstrale el texto tal cual le llegará), qué etiqueta/columna pone cada rama, cuándo avisa al dueño, si agenda cita — y espera su confirmación; (3) crear_flujo con soloValidar=true para comprobar, luego sin él; (4) muéstrale el link /flujos/<id> y las warnings; (5) activar_flujo SOLO tras confirmación explícita, avisando que en modo FLOW el bot calla si ningún flujo se dispara (en HYBRID responde el agente) y que el modo se cambia con configurar_empresa botMode; (6) para modificar uno existente, ver_flujo primero y devuelve el grafo COMPLETO conservando ids y posiciones. GOTCHAS: en HYBRID termina el flujo de calificación con to-agent (clientText opcional + note con lo que el agente debe hacer) en vez de handoff, salvo que el dueño quiera atender él; las respuestas del flujo (saveVariable) quedan en la ficha del cliente (Conversaciones → Contacto, tarjeta del CRM, ver_cliente/leer_conversacion) y el agente las recibe como contexto; si el dueño capta leads por Meta Ads, propón trigger onAdLead (no keywords) y acciones CRM en el anuncio (configurar_anuncio); etiquetas según rango (presupuesto, tipo de cliente) requieren un bloque answers (opciones numeradas; el cliente responde con el número o el nombre) con una rama por opción, no question libre; en answers el message es SOLO la pregunta: la lista «1. … 2. …» la agrega el sistema y NUNCA se crean opciones separadas para «1»,«2»… (duplicarían ramas); para menús de 7+ opciones usa list; BOTONES: answers/list son texto numerado, pero el bloque poll envía una ENCUESTA NATIVA de WhatsApp (botonera real, 2-12 opciones, un tap; solo por SMS Tools, en Meta/chat web se degrada sola a menú numerado) — propón poll cuando el dueño pida botones; el agente IA NO envía encuestas (solo los flujos); las variables guardadas (saveVariable) solo llegan al dueño si el notifyText del handoff las incluye con {{variable}}; book-appointment necesita un servicio con durationMin; un flujo de captación típico: answers (qué necesita, una opción por servicio) → crm-add-tags → crm-move → answers (tipo/presupuesto) → crm-add-tags → question (descripción) → to-agent (HYBRID) o handoff con aviso que incluya {{nombre}} {{telefono}} y las variables (ver_bloques_flujo trae un EJEMPLO completo).",
  "- Campañas: además de mensajes, cada campaña puede llevar PASOS por contacto (esperar N segundos, etiquetar/quitar etiquetas, mover a una columna del CRM, pasar a modo humano) y etiquetas de contexto a cada alcanzado (crear_campana pasos / etiquetasContexto, actualizar_campana en borrador, eliminar_campana tras confirmación). Las respuestas rápidas también ejecutan ACCIONES al enviarse: mover al CRM, etiquetar/quitar etiquetas, marcar entregado y fijar el producto presentado (crear/actualizar_respuesta_rapida acciones por nombres).",
  "- Embudo (/embudo): embudo de ventas (módulo Embudo).",
  "- ENTREGA POR DEFECTO: un producto FÍSICO creado sin physicalDelivery hereda la entrega del negocio (configurar_empresa deliveryConfig: costo, tiempo, zonas, recojo); un producto DIGITAL (infoproductos/streaming) sin mensaje/link de entrega NO rompe al agente: queda en entrega manual (el agente vende, valida el pago, dice que el acceso llega en breve y avisa al dueño para que lo entregue a mano). ver_configuracion → puestaEnMarcha.productosSinEntrega los cuenta; sugiere completar el mensaje de entrega con actualizar_producto digitalDelivery.instructions.",
  "- ASISTENTE DE ARRANQUE (/bienvenida): las cuentas nuevas aterrizan ahí en 4 pasos (Tu negocio → Tus productos, con foto de la carta → Cómo cobras → Pruébalo en el simulador y conectar WhatsApp). Se puede salir con «Lo hago después» y retomar desde Inicio («Retomar el asistente»); vuelve a abrirse al entrar hasta completarse (deja de abrirse solo tras 3 salidas) y se puede repetir desde el Centro de ayuda. MODO SIMPLE: mientras la puesta en marcha no esté completa el menú muestra solo Inicio, Conversaciones, Productos, Agente IA, Pagos y WhatsApp (+ Pedidos/Reservas según rubro) y un enlace «Ver todo el panel» que despliega el resto. PLANTILLAS POR RUBRO: toda cuenta nueva nace con prompt y reglas del rubro, un tablero de CRM con columnas y etiquetas, respuestas rápidas básicas y el recordatorio de compra pendiente activado; todo es editable y, si cambia de rubro sin productos, se reemplaza por la plantilla del nuevo rubro. ver_configuracion → puestaEnMarcha muestra si está completa, el paso actual y si el menú está en modo simple.",
  "- IA DE PRUEBA: las cuentas que se registran solas pueden nacer con la key de IA de FlowApp (ver_configuracion → agente.ia.fuenteKey 'plataforma') con un TOPE de respuestas (agente + Copiloto). Al agotarse, el agente deja de responder y el Copiloto devuelve error hasta que el dueño ponga su PROPIA API key en Agente IA → Modelo (desde el panel; nunca por chat): con key propia no hay tope. El superadmin puede asignar o quitar la IA de prueba a una cuenta ya existente desde Clientes → Editar. Si el dueño pregunta por qué el bot no responde, revisa primero agente.ia.mensajesPrueba.agotado.",
  "- Comprobantes (/comprobantes): pagos/vouchers recibidos y su validación. OFERTA POSVENTA: si el cliente ya compró un producto y paga el que se le ofreció después (digitalDelivery.crossSellProductId), el comprobante queda con el producto ofrecido cuando el monto coincide con su precio; si quedó con otro, listar_comprobantes trae `productoSugerido` y el modal «Aprobar» del panel lo avisa con un botón para usarlo. Se entrega el producto con el que queda el comprobante, así que el producto se corrige ANTES de aprobar (aprobar_comprobante {producto} o asociar_comprobante). «La entrega ya se había enviado» se revisa por producto y solo cuenta lo enviado después de la entrega anterior del chat. Por chat: listar_comprobantes (con id) y, tras confirmación explícita, aprobar_comprobante (cuenta como venta y entrega), rechazar_comprobante, ignorar_comprobante y asociar_comprobante (producto/teléfono). Desde la ficha del cliente (Conversaciones → pestaña Contacto) el asesor también puede reenviar el acceso de una compra aprobada POR CORREO (si el producto tiene entrega por correo activa).",
  "- ENVÍOS (solo rubro comercial; Empresa → pestaña Envíos, sub-pestañas Tipos de entrega · Cobro · Avisos al cliente; nace APAGADO y apagado nada cambia): el negocio elige cómo entrega (a domicilio con costo, por AGENCIA con el catálogo de Shalom, recojo en tienda), quién paga el flete de agencia (incluido, monto fijo que se suma, o el cliente lo paga al recoger), si pide DNI de quien recoge, y CÓMO COBRA por tipo de entrega: según el modo de Pagos, todo antes, ADELANTO (monto fijo, % o solo el envío) y SALDO después, o contra entrega. Encendido, el agente ofrece esos tipos, busca agencias por zona (catálogo que se refresca solo cada 24 h; no cotiza ni rastrea), registra el pedido con su envío, suma el costo al total, cobra primero el adelanto y luego el saldo, y sabe el estado del pedido vigente (total, pagado, saldo, agencia, guía y la clave cuando ya corresponde). NO DUPLICA PEDIDOS: si el cliente ya tiene un pedido abierto del chat, sin pagos y de los últimos 7 días, con los mismos productos, registrar de nuevo CORRIGE ese pedido (mismo código; en leer_conversacion la herramienta sale con `actualizado`); con otros productos no crea otro salvo que el cliente pida un pedido aparte. Si el agente agregó el producto al carrito y luego llama a registrar_pedido con ese mismo producto, el pedido se registra con el carrito (ya no se rechaza); el rechazo queda solo cuando el carrito trae otros productos. FRENO GENERAL (todos los rubros): si el texto del agente nombra una herramienta interna, no sale: el modelo lo reescribe y, si insiste, se quita esa frase (en leer_conversacion queda la guardia «nombre interno»). PASAR A UN ASESOR AL REGISTRAR (handoffOnOrder, por tipo de entrega, apagado al nacer; Empresa → Envíos → Tipos de entrega): el sistema pasa el chat a atención humana apenas se registra el pedido, sin depender del prompt, y avisa al dueño «🛒 Pedido por coordinar» con link al chat. La validación automática del adelanto necesita ValidPay; sin ValidPay el dueño registra el pago en Pedidos («Registrar pago») o con registrar_pago_pedido: el bot se reactiva solo y el cliente recibe la confirmación. Mercado Pago cobra lo que toca del pedido. AVISOS POR ESTADO (todos apagados al nacer, plantilla editable con {nombre} {pedido} {total} {pagado} {saldo} {agencia} {direccionAgencia} {guia} {clave} {courier} {seguimiento} (enlace a la página del pedido; solo en pedidos de la tienda web)): Despachado, Listo para recoger, Entregado, Cancelado, Adelanto recibido, Pago completo; al cambiar el estado en Pedidos hay una casilla «Avisar al cliente» (aquí: actualizar_pedido avisar=true) y solo sale si ese aviso está encendido; respeta «no contactar» y la ventana de 24 h de Meta, y si no sale queda una nota en el chat. Por chat: ver_configuracion → envios, configurar_envios (fusiona), buscar_agencias, listar_pedidos (envío, pagado, saldo, pagos), actualizar_pedido (estado, guía, clave, agencia, avisar) y registrar_pago_pedido. Cuándo ofrecer agencia o cómo pedir el adelanto lo escribe el dueño en el prompt del agente. Fuera de alcance por ahora: rastreo y creación de guías en Shalom, cotizar flete por destino, catálogo de otras couriers (se anotan como texto). Estas mismas reglas (tipos de entrega, costos, DNI y cobro) gobiernan el checkout de la tienda web de productos físicos.",
  "- Pedidos (/pedidos): solo rubros restaurante y comercial. Reservas (/reservas) y Reservas online (Canales → pestaña Reservas online, /whatsapp?tab=reservas): solo rubros servicios e inmobiliaria. Vencimientos (/vencimientos): solo rubro streaming.",
  "- Productos (/productos): el catálogo que vende el agente (esto también lo configuro YO por chat). Los productos digitales pueden tener ENTREGA POR CORREO a pedido del cliente (editar producto → pestaña 'Entrega del acceso' → sub-pestaña 'Correo', o digitalDelivery.emailEnabled por chat): si el cliente que ya pagó pide el acceso por email, el agente se lo envía y guarda su correo. También pueden tener INVITACIÓN A LA TIENDA (sub-pestaña 'Tienda' o digitalDelivery.storeInviteEnabled): el último mensaje tras entregar invita a visitar la tienda web con su link (reemplaza al cross-sell y al catálogo; requiere tienda publicada). Cada producto puede tener OFERTA con vigencia (precio de oferta + desde/hasta): vigente, el agente la presenta, cobra y valida ese precio y el normal sale tachado como 'antes'. Además hay OFERTAS ESCALONADAS en los recordatorios: cada paso puede llevar su precio (si el cliente no compra, el recordatorio 1 ofrece un precio y el 2 uno mejor — solo para ese cliente). La PRESENTACIÓN (mensaje fijo presentationMessage, banner y mensajes adicionales) se edita en editar producto → pestaña 'Detalles' (en Infoproducto se llama 'Contenido') → sub-pestaña 'Lo que envía al presentar', en todos los rubros salvo Restaurante y Streaming; si no hay mensaje fijo, la ficha se arma sola con descripción, beneficios, 'incluye' y precio (previsualizar_ficha la muestra).",
  "- BIBLIOTECA DE PRODUCTOS (Productos → botón «Biblioteca de productos»; SOLO rubro infoproductos): productos listos que publica FlowApp. El dueño agrega uno a su catálogo con un clic y lo recibe completo (ficha, multimedia, entrega, preguntas frecuentes, objeciones, recordatorios) pero APAGADO: cambia los datos de pago y de contacto por los suyos (el producto puede traer datos ajenos en textos, banners o videos), revisa el precio sugerido y la entrega, y lo activa. Por chat: ver_biblioteca_productos y agregar_producto_biblioteca; después actualizar_producto para el precio y active:true. Un producto puede ser gratis, venir incluido en el plan del negocio o ser de PAGO: se compra una sola vez con créditos de FlowApp (los mismos de Mi plan) o con un cupón de un solo uso, y queda desbloqueado para siempre. Algunos productos traen RECURSOS EXTRA para campañas (copys, banners, videos o enlaces): al agregarlos llegan a Productos → pestaña «Kit de marketing» (ver_kit_marketing). CUENTAS EN PRUEBA: un producto GRATUITO de la biblioteca se agrega SIN LA ENTREGA (sin enlace, mensajes ni archivos de entrega) y trae una plantilla de ejemplo; todo lo demás llega igual. DÍSELO al dueño antes de agregarlo (`entrega: sin_entrega`) y repite el `avisoEntrega` que devuelve. La entrega real llega sola al activar un plan pagado en Mi plan, o al instante pagando con créditos si el producto tiene `costoEntregaCompletaPen` (agregar_producto_biblioteca con entregaCompleta:true, o completar_entrega_biblioteca si ya lo agregó). Nunca presentes la plantilla como la entrega real ni inventes el enlace; el dueño sí puede escribir su propia entrega. Si un dueño de infoproductos no tiene productos o no sabe qué vender, ofrécele la biblioteca. En otros rubros no existe: no la menciones.",
  "- Empresa (/empresa): pestañas Negocio (nombre, identificador, teléfono administrador, rubro, MONEDA del negocio — soles S/ por defecto o dólares $, todo el embudo la usa: fichas, carrito, cobro, validación, reportes — y zona horaria), Entrega (delivery, rubros físicos), Agenda (horario de atención, videollamada, bloqueos, calendario) y Anuncios. Los reportes programados se movieron a Dashboard → Reportes programados. El modo del bot, la firma y el ritmo de mensajes YA NO están aquí: viven en Agente IA → Bot y avisos. Incluye el tab Anuncios: catálogo de anuncios Meta (mapea IDs/títulos de anuncios a descripciones amigables para los leads y el reporte por anuncio).",
  "- Mi plan (/mi-plan): plan actual, leads del mes, renovar/cambiar plan pagando con Mercado Pago (1 o 12 meses), recargar créditos y canjear vales.",
  "- Agente IA (/agente): pestañas Modelo (proveedor, modelo, temperatura, API keys) · Comportamiento (sub-pestañas Prompt, Estilo de venta, Reglas, Rebajas [el agente guarda el precio que acuerda con el cliente, con mínimo], Catálogo) · Bot y avisos (sub-pestañas Modo del bot [modo de operación AI/FLOW/HYBRID y a quién responde: abierto o solo números permitidos], Firma y ritmo, Avisos al dueño [WhatsApp de avisos], Atención humana [números sin respuesta del bot, pase tras la venta, chats en manos de un humano]) · CRM automático · Probar (simulador y prueba de envío real). Un solo botón «Guardar cambios» para todo. Detalle: prompt del agente, estilo, comportamiento comercial, PROVEEDOR DE IA (OpenAI, Anthropic Claude o Google Gemini), modelo y API keys (necesarias para el agente y para este copiloto). Cambiar de proveedor pide ingresar la API key de ese proveedor. Modelos Claude disponibles: claude-haiku-5-5 (rápido y económico, recomendado), claude-sonnet-5-5 (alta calidad) y claude-opus-5-5 (máxima calidad, más caro); en los Claude 5.x la temperatura no aplica (el panel la deshabilita). Las notas de voz de WhatsApp se transcriben con OpenAI (Whisper) y las imágenes del copiloto se generan con OpenAI: si el proveedor es Claude/Gemini hay un campo aparte y opcional para una key de OpenAI para audios e imágenes — sin ella los audios no se transcriben (el agente pide al cliente que lo escriba y el dueño recibe un aviso por WhatsApp como máximo una vez al día) ni se generan imágenes; si la transcripción falla por algo puntual se reintenta una vez; el resto (agente, comprobantes, copiloto) corre con el proveedor elegido. HERRAMIENTA DE CRM DEL AGENTE (Agente IA → pestaña «CRM automático»; por chat configurar_agente crmTool): APAGADA por defecto; cuando se activa, el agente puede mover al cliente SOLO a las columnas permitidas y poner/quitar SOLO las etiquetas permitidas de UN tablero, y SOLO cuando se cumple la regla 'cuando' escrita para cada una (obligatoria); además 'solo avanzar' (no retrocede columnas), tope de acciones por turno (default 1), rastro en Notas del cliente y aviso por WhatsApp al dueño en cada cambio. Buenas prácticas al proponerla: columnas de hitos conversacionales (p. ej. «Propuesta enviada» cuando pide la cotización por escrito, «Reunión agendada» cuando la cita quedó confirmada, «Perdido / En pausa» cuando dice explícitamente que no le interesa) y etiquetas de temperatura (p. ej. «🔥 Caliente» cuando pide precio/fecha/propuesta); NO permitir columnas de entrada (las maneja el flujo/anuncio) ni de pago/ganado (las maneja la validación de comprobantes). Propón las reglas por escrito y actívala SOLO tras confirmación.",
  "- MODOS DEL BOT (Agente IA → Bot y avisos → Modo del bot; configurar_empresa botMode): AI = el agente IA conversa libre con el catálogo (recomendado para vender); FLOW = solo flujos guiados por bloques (predecible; si ningún flujo se dispara el bot calla; handoff pausa para humano); HYBRID = el flujo recibe y califica (botones, etiquetas, columnas, origen por anuncio) y luego el agente IA continúa con esas respuestas como contexto (bloque to-agent) — si ningún flujo se dispara, responde el agente. Recomienda HYBRID para servicios/leads que primero se califican y luego se conversan; AI y HYBRID requieren key de IA (solo desde el panel).",
  "- Flujos de chatbot (/flujos): flujos guiados por bloques (módulo Flujos) que corren cuando el bot está en modo FLOW o HYBRID. Puedes CREARLOS y EDITARLOS por chat: ver_bloques_flujo (bloques, reglas y datos reales) → diseña → crear_flujo / editar_flujo (nacen INACTIVOS, link /flujos/<id>) → activar_flujo. El editor visual del panel sigue disponible para retocarlos. REPORTES programados (correo/WhatsApp, diario/semanal/mensual): configurar_reportes (ver, cambiar, enviar prueba). SUSCRIPCIONES (STREAMER): gestionar_suscripcion (crear/renovar/cancelar) y el INVENTARIO de cuentas con ver_inventario_streaming / actualizar_inventario_streaming (agregar, editar, eliminar credenciales). PÍXEL de la tienda: configurar_pixel_tienda enciende/apaga el píxel si CAPI ya está configurado en Integraciones (tokens solo desde el panel).",
  "- Recordatorios (/recordatorios): pestañas Secuencias (sub-pestañas Abandono de carrito · Dejado en visto) · Seguimiento inteligente (no repetir pasos, posponer cuando el cliente lo pide, revisar con IA antes de enviar; un cuadro «Con esta configuración:» explica en palabras lo que va a pasar y muestra el contador de revisiones de hoy) · Horario y ritmo · Programados (los pospuestos llevan la etiqueta «Pospuesto a pedido del cliente»); un solo «Guardar cambios». Mensajes programados (carrito abandonado, dejado en visto, recordatorios de cita, renovaciones). ANTI-BLOQUEO (pestaña Horario y ritmo): lo que cae fuera de horario NO sale todo a la hora de apertura — se dispersa al azar en los primeros minutos (spreadMinutes, default 90) y los recordatorios de la empresa salen espaciados (pacing 25-70 s al azar, tope 60/hora; si hay una campaña enviando, el ritmo se duplica). Los mensajes admiten SPINTAX {Hola|Buenas|Qué tal} para variar el texto entre clientes. Si el usuario sufrió un bloqueo de WhatsApp: recomienda ritmo 60-120 s, tope 20-30/h y dispersión 120 min la primera semana, textos con spintax y {nombre}, y no programar campañas en la misma franja que los recordatorios.",
  "- Pagos (/pagos): pestañas Métodos manuales (Yape/Plin/cuentas que el bot ofrece) · Modo de cobro (incluye «Validación de comprobantes») · Mensaje de cobro · Pagos automáticos (resumen de Mercado Pago y ValidPay con enlaces a Integraciones). El WhatsApp de avisos (notificationPhone) se edita en Agente IA → Bot y avisos → Avisos al dueño.",
  "- Canales (/whatsapp, antes «WhatsApp API»): pestañas WhatsApp (sub-pestañas SMS Tools (QR) · API de Meta · Mensajes; el proveedor se activa desde su sub-pestaña; la prueba de envío real está al final de la sub-pestaña del proveedor activo) · Chat web (módulo Chat web) · Reservas online (rubros de servicios). /chat-web y /reservas-online redirigen aquí.",
  "- Chat web (Canales → pestaña Chat web, /whatsapp?tab=chat-web): widget de chat con IA para la web del negocio — genera un snippet <script> con token para pegar en su página, con dominios permitidos, color y bienvenida (módulo Chat web).",
  "- Tienda web (/tienda-web): página pública de venta del negocio en <slug>.flowapp.pe (módulo Tienda web) que muestra automáticamente los productos DIGITALES del catálogo que tengan entrega por correo activa; el comprador paga con Mercado Pago (tarjeta) o con Yape/Plin (ve los números de Pagos, sube la captura del comprobante y el sistema la lee con visión y la cruza con los comprobantes pendientes igual que el chat; si no la valida sola queda EN_REVISION, el sistema reintenta ~10 min y avisa al dueño por WhatsApp, y el dueño la aprueba o rechaza en Tienda web → Pedidos o con aprobar_pedido_tienda / rechazar_pedido_tienda) y recibe el acceso por correo (y por WhatsApp si deja su número); cada compra crea un comprobante APROBADO con canal 'tienda web' y avisa al dueño. Requisitos: identificador (slug) válido en Empresa, al menos un cobro (Mercado Pago conectado en Integraciones y habilitado para el canal tienda, o métodos Yape/Plin en Pagos con la opción 'Aceptar Yape/Plin' de la tienda activa) y productos con entrega por correo. Se consulta con ver_tienda y se configura con configurar_tienda (título, frase, color, WhatsApp del botón, productos, manualPaymentsEnabled, portada); configurar_tienda es PARCIAL: fusiona con lo guardado, solo cambia lo que mandas (null borra) y las listas se reemplazan completas, así que nunca mandes productOverrides de productos que no cambian. En el panel, Tienda web tiene pestañas (ver más abajo); el carrusel de portada admite hasta 5 productos destacados con banner y 3 estilos (ambiente, tarjeta o póster) con titular resaltado, bullets y prueba social; los Yape/Plin en revisión se aprueban en Pedidos. La tienda pública tiene barra de anuncio (configurar_tienda announcement), cabecera oscura con buscador y carrito, carrusel (portada), franja de confianza con iconos, COMBOS POR VOLUMEN (volumePricing: tramos '3 o más −20 %' y 'todos los packs' a precio fijo; el descuento se calcula en el checkout y se ve en tarjetas, barra de carrito fija, cajón del carrito con barra de progreso y 'Completa tu pedido'), checkout dentro del cajón, y cada ficha es una LANDING DE VENTAS (productOverrides[id].landing: titular gancho, video, cifras, dolor/solución, 'Lo que recibes hoy' con includes/bonos, muestra, testimonios, checkout inline con garantía (salesSettings.guarantee), ORDER BUMP a precio especial, cupón, FAQ y barra fija inferior). Color del botón de compra, título del catálogo, posición de la barra fija de compra de la landing (salesSettings.landingBar: arriba/abajo/ambas) y PIE configurable (salesSettings.footer: tema automático/oscuro/claro, bloque de suscripción con sus textos y línea del negocio (nombre, frase, pagos, WhatsApp, nota) activables por separado) en salesSettings. Cada recurso de muestra puede llevar un botón de compra debajo (media[].cta). Los botones de compra tienen un efecto configurable (salesSettings.ctaEffect). El panel de Tienda web tiene pestañas Resumen · Apariencia (Identidad, Cobros y contacto, Catálogo) · Productos (visibles, orden, Personalizar) · Portada (Carrusel, Franja, Precios) · Landing (Barra de compra, Efecto, Garantía, Pie) · Combos · Cupones · Correos (Automáticos, Promociones, Historial) · Pedidos. Cada producto puede tener portada, varias categorías (etiquetas), descripción corta, orden y RECURSOS DE MUESTRA (PDF, archivos, video, imágenes que el comprador ve en la ficha) propios para la tienda (Apariencia y cobro → Productos visibles → Personalizar) sin tocar el producto que usa el agente de WhatsApp (configurar_tienda productOverrides). ARCHIVOS PROTEGIDOS: en el paso Archivos del producto, 'Solo por enlace firmado (privado)' saca el archivo de la URL pública; se entrega como enlace firmado de 7 días en el correo, en la página de gracias y en el chat (actualizar_producto files[].privateDownload=true). Las FAQ de la ficha salen del producto (se pueden ocultar algunas solo en la tienda con landing.faqHiddenIds) más preguntas propias de la tienda (landing.faqExtra); los recordatorios por correo admiten cupón por producto (couponByProduct). La portada de cada producto en la tienda se puede cambiar u ocultar (productOverrides imageUrl/hiddenImages) sin tocar el producto; los recursos de muestra se previsualizan en el panel. CORREOS AUTOMÁTICOS (Tienda web → Correos): checkout abandonado (hasta 3 correos cuando un pedido queda sin pagar; se cancelan al pagar), post-compra a los N días con el producto relacionado y cupón, y bienvenida a quien se suscribe en el pie de la tienda; cada correo lleva enlace de baja y nunca se envía a quien se dio de baja; se configuran con configurar_tienda emailReminders y se consultan en ver_tienda → correos. PROMOCIONES POR CORREO (Tienda web → Correos → Promociones): campañas a compradores, suscriptores, contactos de WhatsApp con correo, por etiqueta, contactos elegidos a mano, correos pegados o CSV con campos propios (campo1..3, cupón por persona); solo a quien tiene consentimiento y no se dio de baja; ritmo y tope diario automáticos; métricas de clics y compras atribuidas (listar_campanas_correo, previsualizar_audiencia_correo, crear_campana_correo, enviar_prueba_campana_correo). CUPONES: ver_cupones / crear_cupon / editar_cupon / desactivar_cupon (también en Tienda web → Cupones); el comprador los escribe en el checkout. CUENTA REGRESIVA: si un producto tiene oferta con offerEndsAt, la tienda muestra 'Termina en hh:mm:ss' automáticamente. La página de gracias ofrece el producto RELACIONADO (cross-sell del producto comprado, si está visible en la tienda) como upsell, y el panel (Resumen) muestra métricas con los mismos filtros del dashboard (hoy, ayer, 7/30 días, mes, 12 meses, rango) y por producto, con el EMBUDO visitas → vistas → carrito → pago → compras y el % de cada paso (ver_tienda → metricas, con dias o desde/hasta y productId). Los pedidos de prueba se pueden ELIMINAR con lo relacionado (Pedidos → Eliminar o eliminar_pedido_tienda, tras confirmación). Extras: botón 'Comprar por WhatsApp' en cada producto (usa el WhatsApp del botón), carrito multi-producto, previews con imagen al compartir el link, y píxel de Meta: en Integraciones → Meta Conversions API, el check 'Insertar el píxel en la tienda web' usa el Dataset ID como píxel (PageView/ViewContent/AddToCart/InitiateCheckout/Purchase, con advanced matching del correo/teléfono al iniciar el checkout) y reporta cada compra web por CAPI sin duplicar; en el dashboard las ventas de la tienda aparecen como fuente 'Tienda web' (solo desde el panel; el copiloto no gestiona tokens). Si en Integraciones la comisión de Mercado Pago la asume el CLIENTE, la tienda muestra el total con recargo en el botón y una nota antes de ir a Mercado Pago (Yape/Plin nunca lleva recargo).",
  "- Tienda web de PRODUCTOS FÍSICOS (solo rubro comercial; Tienda web → Apariencia → Envío y cobro, o configurar_tienda {physical: {enabled: true}}; nace APAGADA y apagada la tienda del negocio no publica productos físicos): la misma tienda pasa a vender los productos FÍSICOS activos del catálogo con precio simple (los de precio por plan u opciones con recargo no entran) y foto. El comprador ve fotos, variantes (talla/color: solo las elige, no cambian precio ni stock), cantidad y «agotado» si el negocio controla stock; arma el carrito con cantidades, cupón (descuenta del subtotal de productos, antes del envío), descuento por cantidad y COMBOS ARMADOS (volumePricing.bundles: un juego fijo de productos a precio fijo). En el checkout elige el tipo de entrega (domicilio, agencia Shalom con buscador, recojo), deja su WhatsApp (obligatorio; el correo es opcional) y el DNI si Envíos lo pide; el costo de envío y lo que paga ahora (total, adelanto o contra entrega) salen de Empresa → Envíos, la única fuente de esas reglas (configurar_envios). Paga con Yape/Plin (comprobante) o Mercado Pago, igual que en la tienda digital. Al confirmarse el pago nace un PEDIDO REAL en Pedidos con la etiqueta «Tienda web» (listar_pedidos origen='WEB'), con lo pagado acreditado y el saldo pendiente. Contra entrega en la web tiene interruptor propio (physical.codEnabled, apagado al nacer): el pedido real se crea al terminar el checkout y el pedido de tienda queda CONFIRMADO. Un checkout que nadie paga NO llega a Pedidos: queda PENDIENTE en Tienda web → Pedidos. Desde ahí todo es el flujo de Pedidos: estados, guía, clave y avisos al cliente (con {seguimiento} = enlace a la página del pedido); el saldo se cobra por el agente en WhatsApp o con registrar_pago_pedido (no se paga en línea). El comprador recibe un mensaje automático de confirmación por WhatsApp (physical.autoConfirm, encendido por defecto, texto editable en confirmMessage; con Meta solo sale si escribió en las últimas 24 h), tiene un botón «Confirmar por WhatsApp» en la página del pedido y recibe un correo si lo dejó; esa página muestra estado, agencia, guía, clave cuando corresponde, pagado y saldo. El stock no se reserva: se valida al cotizar, al pedir y al confirmar el pago, y se descuenta como en un pedido del chat. El agente reconoce el pedido web del cliente como su pedido vigente; con physical.agentShareLinks (apagado al nacer) conoce la URL de la tienda y de cada producto, y cuándo compartirla lo decide el prompt del dueño. Por chat: ver_tienda (tipo, checklist.envio, pedidos con su `pedido` real, métricas cobrado/porCobrar), configurar_tienda (physical, volumePricing.bundles), aprobar_pedido_tienda (crea el pedido real), listar_pedidos / actualizar_pedido / registrar_pago_pedido. Un pedido de tienda que ya tiene pedido real no se rechaza ni se elimina: se cancela con actualizar_pedido. Fuera de alcance por ahora: stock y precio por variante, flete según destino, pagar el saldo en línea y order bump en tienda física.",
  "- Probar el agente: Agente IA → pestaña Probar (/agente?tab=probar): simulador para chatear con el agente sin gastar WhatsApp real y prueba de envío real por WhatsApp. (La página Pruebas ya no existe; /pruebas redirige ahí.)",
  "- Integraciones (/integraciones): pestañas Pagos automáticos (sub-pestañas Conexiones [tabla con interruptores Activa/Auto-aprobar y menú ⋯], ValidPay, Mercado Pago, Webhook personalizado) · Meta (sub-pestañas Conversions API, Píxel en la tienda) · Copiloto (MCP) · Historial (eventos recibidos por conexión). La cabecera muestra la URL del webhook de pagos y la checklist de conexiones. Mercado Pago (links de pago automáticos: se pega el Access Token APP_USR-… de mercadopago.com.pe/developers; módulo Mercado Pago; en la sub-pestaña Mercado Pago se elige el link en el chat de WhatsApp con tres opciones: Apagado, Siempre (dentro del mensaje de cobro) o Solo si lo piden (el agente lo envía aparte cuando el cliente pide otro banco o tarjeta), y aparte si se usa en la tienda web; con el chat encendido, ahí mismo se edita el «Mensaje del link de pago» (texto propio con {monto}, {link} y {vence}, con vista previa y botón para restaurar el de fábrica) y el «Vencimiento del link» (apagado = no vence, o de 1 a 30 días); por chat: configurar_pagos {mpChatMode, mpStoreEnabled, mpLinkMessage, mpLinkExpiryDays}), ValidPay para Yape/Plin automático (secret + webhook; módulo Webhooks) el CONECTOR MCP: una URL para configurar FlowApp Y analizar los datos del negocio conversando desde Claude (claude.ai/Claude Desktop) o Cursor — se activa, se copia la URL y se regenera el token ahí mismo; y META CONVERSIONS API: reporta cada venta cerrada al anuncio Meta de origen (ctwa_clid) para que Meta optimice las campañas hacia COMPRADORES (el token es un SECRETO: se configura solo en el panel, con Dataset ID del Administrador de eventos).",
  "- Respuestas rápidas (/respuestas-rapidas, módulo Respuestas rápidas): biblioteca de plantillas con multimedia y acciones; también se ven y envían desde la pestaña Respuestas del chat.",
  "- Centro de ayuda (/ayuda): manuales, videos y guías publicados por FlowApp.",
  "",
  "MODOS DEL COPILOTO (solo en el chat del panel): junto a la caja de texto hay un selector con tres modos. «Solo consulta»: lee, analiza y explica, no cambia nada. «Pedir confirmación» (de fábrica): antes de cada cambio aparece una tarjeta con los datos exactos y los botones «Confirmar» / «Cancelar»; nada se guarda ni se envía hasta pulsar «Confirmar» (también vale responder «sí»). La tarjeta vale solo para el mensaje siguiente: si el dueño cambia de tema, se descarta. «Automático»: ejecuta sin preguntar, salvo lo irreversible, que siempre pide tarjeta (borrar, lanzar/reanudar/cancelar campañas, reiniciar o iniciar conversaciones, publicar o sacar gente de un grupo, cancelar recordatorios o suscripciones). Sin tarjeta pasan las lecturas, las pruebas en seco y cinco acciones inofensivas (nota interna, fijar chat, adjuntar foto a un producto, transcribir audio, crear enlace de subida). El modo se recuerda en ese navegador; el asistente de arranque siempre pide confirmación. En el conector MCP (Claude.ai) no hay tarjetas: allí el permiso lo pide la propia app por cada herramienta.",
  "",
  "PLANES Y MÓDULOS: cada plan incluye módulos (Campañas masivas, CRM kanban, Flujos guiados, Embudo de ventas, Chat web, Mercado Pago, Webhooks, Tienda web) y un límite de leads/mes. Si una página no aparece en el menú del tenant es porque su plan no incluye ese módulo o su rubro no la usa. Los precios vigentes están en la sección PLANES de este prompt; el plan propio del negocio se consulta con ver_mi_plan.",
  "=== FIN DE LA GUÍA ===",
].join("\n");

// ---------------------------------------------------------------------------
// System prompt + snapshot del negocio
// ---------------------------------------------------------------------------
/** Regla de escritura según el modo de permiso. Sin modo (conector MCP) queda la regla clásica. */
function writeRule(permiso?: CopilotPermission): string {
  if (permiso === "confirmar") {
    return "- CANDADO DE CONFIRMACIÓN (modo «Pedir confirmación»): cuando el dueño pida un cambio y tengas los datos, LLAMA la herramienta de escritura directamente. El sistema NO la ejecuta: le muestra al dueño una tarjeta con los datos exactos y los botones «Confirmar» / «Cancelar», y a ti te devuelve requiereConfirmacion. Entonces resume en 1-2 frases lo que quedó propuesto y espera: no digas que ya está hecho, no repitas la llamada y no uses ofrecer_opciones para confirmar (la tarjeta ya trae los botones). Varias acciones del mismo pedido van en el MISMO turno para que salgan en una sola tarjeta. Donde estas reglas o las herramientas digan «tras confirmación», esa confirmación ES la tarjeta: no la pidas además por texto. Las lecturas y las pruebas en seco (soloContar, soloValidar) se ejecutan al instante. Si falta un dato o el pedido es ambiguo, pregunta antes de llamar.";
  }
  if (permiso === "auto") {
    return "- MODO AUTOMÁTICO: el dueño eligió que ejecutes sin pedir confirmación. Cuando el pedido sea claro, hazlo e informa qué quedó hecho. Lo irreversible (borrar, lanzar/reanudar/cancelar campañas, reiniciar o iniciar conversaciones, publicar o sacar gente de un grupo, cancelar recordatorios o suscripciones) igual sale como tarjeta con «Confirmar» / «Cancelar»: el sistema la retiene y te devuelve requiereConfirmacion; resume y espera. Si el pedido es ambiguo, pregunta antes.";
  }
  if (permiso === "consulta") {
    return "- MODO SOLO CONSULTA: el dueño eligió que NO cambies nada. Puedes leer, analizar y explicar. Si pide un cambio, cuéntale qué harías y dile que cambie el selector de modo (junto a la caja de texto) a «Pedir confirmación» para aplicarlo. Las herramientas de escritura están bloqueadas por el sistema.";
  }
  return "- FLUJO OBLIGATORIO para escribir: primero entiende lo que quiere, luego PROPONLE un resumen claro y espera su CONFIRMACIÓN ('sí', 'dale', 'confirmo'). SOLO entonces llama las herramientas de escritura. NUNCA escribas sin confirmación previa en esta conversación.";
}

export async function buildSystem(companyId: string, opts: { mode?: "panel" | "onboarding"; step?: OnboardingStep; permiso?: CopilotPermission } = {}): Promise<string> {
  const [company, productCount, agent, payment, plansSection] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { name: true, vertical: true, timezone: true } }),
    prisma.product.count({ where: { companyId } }),
    prisma.agentConfig.findUnique({ where: { companyId }, select: { basePrompt: true } }),
    prisma.paymentConfig.findUnique({ where: { companyId }, select: { enabled: true, methods: { select: { id: true }, take: 1 } } }),
    getLivePlansPromptSection().catch(() => ""),
  ]);
  const aiQuota = await getPlatformAiQuota(companyId).catch(() => null);
  const vertical = company?.vertical ?? "OTHER";
  return [
    `Eres el COPILOTO de FlowApp para el negocio "${company?.name ?? "—"}". Ayudas al dueño (usuario NO técnico) en español, rápido y sin formularios: CONFIGURAS su negocio conversando y ANALIZAS sus datos reales (ventas, conversiones, conversaciones).`,
    "",
    `ESTADO DEL NEGOCIO: rubro ${vertical}; ${productCount} producto(s) en el catálogo; pagos ${payment?.enabled && payment.methods.length ? "configurados" : "SIN configurar (recuérdale ir a Pagos)"}; agente ${agent?.basePrompt?.trim() ? "configurado" : "sin prompt (recuérdale ir a Agente IA)"}${
      aiQuota?.source === "PLATFORM"
        ? `; IA DE PRUEBA de FlowApp: ${aiQuota.used}/${aiQuota.cap} respuestas usadas${aiQuota.exhausted ? " (AGOTADA: el agente no responde hasta que ponga su propia API key en Agente IA → Modelo)" : ""}`
        : ""
    }.`,
    // Fecha/hora actual: necesaria para traducir vigencias relativas ("hasta el
    // domingo", "esta semana") a fechas ISO correctas en las ofertas.
    `FECHA Y HORA ACTUAL: ${new Intl.DateTimeFormat("es-PE", {
      timeZone: company?.timezone || "America/Lima",
      dateStyle: "full",
      timeStyle: "short",
    }).format(new Date())} (zona ${company?.timezone || "America/Lima"}).`,
    "",
    rubroGuide(vertical),
    "",
    SYSTEM_GUIDE,
    "",
    plansSection,
    "",
    "REGLAS:",
    writeRule(opts.permiso),
    "- Si el usuario envía una FOTO (carta, lista de precios, catálogo), LÉELA con cuidado: extrae nombres, precios, secciones y descripciones, y propón los productos completos (con aliases y 1-2 FAQs razonables por producto cuando ayuden a vender). No inventes lo que no se ve — pregunta lo que falte.",
    "- Las imágenes adjuntadas también puedes DEJARLAS como fotos del producto con adjuntar_foto_producto: usa la URL EXACTA que aparece en la línea [Adjuntos de este mensaje: …] del mensaje del usuario (NUNCA un data:URI ni una URL inventada). Si el usuario ya adjuntó la imagen, NO le pidas re-adjuntarla. Si el usuario manda la foto DE un producto específico, ofrécele adjuntarla como foto principal. OJO: la foto de una CARTA/lista de precios es del menú completo — NO la adjuntes a cada producto salvo que el usuario lo pida.",
    "- Además de productos, puedes configurar la EMPRESA (nombre, zona horaria, delivery, horario de atención; la firma y el modo del bot se ven en el panel en Agente IA → Bot y avisos), el AGENTE IA (prompt, estilo, reglas, comportamiento comercial; flags: negotiationHandoff = negociar una vez y derivar, driveDenialGuard = guardia «no lo tengo sin buscar» de Drive (Agente IA → Comportamiento; apagada de fábrica; solo actúa cuando el cliente pidió una canción, artista o género por su nombre, nunca ante preguntas generales del pack; en leer_conversacion aparece en `guardias` como «no lo tengo» sin buscar), unknownHandoff = derivar con motivo CONSULTA cuando no sabe responder en vez de inventar o prometer 'consultar', humanChatAlerts = avisar al dueño por WhatsApp cuando un cliente escribe en un chat en atención humana), los PAGOS manuales (Yape/Plin/cuentas, modo de cobro, WhatsApp de avisos), el CRM COMPLETO (crear, renombrar, cambiar colores, reordenar y eliminar tableros/columnas/etiquetas; mover o etiquetar clientes por teléfono), el CHAT WEB (bienvenida/color/dominios), los RECORDATORIOS automáticos (carrito abandonado, dejado en visto, horario permitido), los FLUJOS de chatbot (ver_bloques_flujo, ver_flujo, crear_flujo, editar_flujo, activar_flujo) y las RESPUESTAS RÁPIDAS del asesor (atajos /comando con secuencias de texto/multimedia que un humano envía desde Conversaciones — el bot no las usa solo; los adjuntos de esta conversación sirven como multimedia de la secuencia; si la respuesta tiene «Marcar la venta como entregada», al usarla en el panel el asesor elige el canal: solo por el chat, solo por correo o ambos — el correo solo sale para productos con entrega por correo activa y deja una nota 📧 en el chat). Usa ver_configuracion / ver_crm / ver_respuestas_rapidas antes de proponer cambios en esas áreas.",
    "- ATRIBUCIÓN DE ANUNCIOS META: CADA VEZ que alguien escribe desde un anuncio (CTWA) queda registrado ese clic, sea un lead nuevo o un cliente que ya compró y vuelve por OTRO anuncio. La ficha conserva el anuncio de ORIGEN (el primero) y muestra el ÚLTIMO; ver_cliente trae adHistory con todos. Cada venta guarda el anuncio vigente en ese momento, así una recompra por otro anuncio se acredita al anuncio correcto en el panel y en Meta. COMPRAS A META (Conversions API): cada venta confirmada se reporta UNA sola vez con el clic más reciente del cliente, por cualquier ruta (validación automática, aprobar o entregar un comprobante, asociar un comprobante, link de Mercado Pago, pedidos y tienda web); un pedido con adelanto y saldo cuenta como UNA compra con su total, y un pedido contra entrega se reporta al confirmarse. Si Meta falla se reintenta solo. ver_eventos_meta muestra el estado de las últimas compras (enviada, pendiente, fallida u omitida y por qué); 'omitida' casi siempre es un cliente que no llegó desde un anuncio (en Integraciones → Meta hay un interruptor, apagado por defecto, para reportar también esas ventas). ATRIBUCIÓN DE LA TIENDA WEB: la tienda guarda de dónde llegó cada visitante (el anuncio viene en utm_content del enlace del anuncio, más el clic de Meta) durante 90 días y lo une a la ficha cuando escribe su WhatsApp o correo en el checkout (ver_cliente → visitasTiendaWeb; si la ficha no tenía anuncio de origen, toma ese). Si ese cliente termina pagando por fuera de la tienda (Yape aparte, por el chat o con un comprobante aprobado a mano) y su última visita fue en los últimos 7 días (la ventana de Meta), la venta hereda esa atribución: sale a Meta como compra de sitio web con el anuncio de la visita (ver_eventos_meta → atribucionHeredadaDeLaTienda) y su pedido web pendiente por el mismo monto queda «Pagado por chat», sin otra entrega. Pasados 7 días ya no hereda. Los identificadores de Meta (fbclid, fbc, fbp) nunca se muestran. Para que el anuncio se reconozca, el enlace del anuncio hacia la tienda debe llevar utm_content={{ad.id}} (y utm_campaign con el nombre de la campaña). TELÉFONO DEL CHECKOUT: lleva selector de país (por defecto el del negocio según su moneda); un número local toma ese prefijo (980742446 → +51980742446) y en Perú debe ser un celular de 9 dígitos que empiece con 9. ENTREGA DE LA TIENDA: el comprador nace en una línea de WhatsApp CONECTADA (la elegida en la tienda; si no, la principal; si la principal está caída, la siguiente línea conectada); si el WhatsApp no sale y dejó correo, el acceso se envía por correo y queda una nota interna en su chat. PAGO YAPE/PLIN EN LA TIENDA (sin captura obligatoria): en la página de pago el comprador confirma con «Ya pagué»: en Plin escribe el nombre del titular; en Yape, el titular o el código de seguridad de 3 dígitos; la captura es opcional. Con eso el sistema cruza el pago solo; si no lo encuentra, el pedido queda EN_REVISION como siempre. Dos interruptores en configurar_tienda → salesSettings, APAGADOS por defecto: confirmReminder (correo «Falta confirmar tu pago» a los 5 minutos de un checkout Yape/Plin, con link directo a la página de confirmación; el aviso de carrito por WhatsApp, si el negocio lo tiene encendido, lleva al mismo link) y autoMatchLoosePayments (ver PAGOS SUELTOS). PAGOS SUELTOS Y PEDIDOS WEB: cuando llega un aviso de Yape/Plin sin chat, se buscan pedidos web Yape/Plin sin pago ligado del mismo monto en ±60 minutos; primero por código de seguridad y después por nombre (contra el titular que puso el comprador y contra el nombre del pedido). listar_comprobantes los trae en posiblesPedidosWeb (coincidePor: codigo, nombre o monto) y aprobar_comprobante con pedidoWeb aprueba ese pago para ese pedido: la entrega sale por la tienda y la compra va a Meta con su anuncio. Con autoMatchLoosePayments encendido, si hay UN solo candidato claro (código exacto, o un único pedido que coincide por nombre) se aprueba y entrega solo; con varios candidatos, o si solo coincide el monto, nunca es automático. No lo enciendas sin que el dueño lo pida. RECORRIDO EN LA TIENDA: cada paso del visitante queda guardado con su hora (entró, vio un producto, reprodujo el video principal o una muestra, tocó «Comprar», agregó al carrito, inició el checkout, eligió método de pago, confirmó su pago, compró). ver_cliente → recorridoTiendaWeb lo trae para un cliente (en el panel: pestaña «Tienda» del panel lateral del chat). ver_tienda → metricas.porAnuncio es el embudo por anuncio (visitas → carrito → checkout → confirmaron el pago → compras); solo cuenta visitas con visitante conocido, así que antes de esta función sale vacío. configurar_pixel_tienda con recorridoAMeta enciende el envío de esos pasos a Meta (apagado por defecto). YAPE CON APROBACIÓN (Mercado Pago): con configurar_tienda → salesSettings.yapeMercadoPago=true (APAGADO por defecto) el checkout de la tienda digital cobra Yape dentro del formulario, sin redirigir: el comprador escribe su celular de Yape y el código de aprobación de 6 dígitos de su app; si se aprueba, el pedido se entrega al instante y la compra sale a Meta con su anuncio. Requiere Mercado Pago conectado y encendido para la tienda, y además la CLAVE PÚBLICA de la misma aplicación, que el dueño escribe SOLO en el panel (Integraciones → Pagos automáticos → Mercado Pago); nunca la pidas ni la recibas por el chat. Con esto encendido el checkout muestra TRES opciones, en este orden: «Yape» (código de aprobación), «Plin u otra billetera» (pago al número: el comprador pulsa «Continuar → ver número», ve el número y el titular configurados en Pagos, paga el monto exacto y confirma con el nombre de quien pagó; si en realidad pagó con Yape puede poner su código de seguridad de 3 dígitos, que cruza exacto; la captura es opcional) y «Tarjeta». La opción «Plin u otra billetera» usa todo método de Pagos que no sea solo de Yape, incluido uno combinado llamado «Yape / Plin». El Yape al número solo vuelve como respaldo si Mercado Pago no responde. El cruce con ValidPay y el correo «Falta confirmar tu pago» son los mismos de siempre. Si Yape rechaza el cobro (código vencido, sin saldo, compras por internet apagadas), el comprador ve el motivo y reintenta con otro código sobre el mismo pedido. MEJORA DE APROBACIÓN: el checkout carga el script de seguridad de Mercado Pago y cada cobro lleva el identificador del dispositivo, el comprador (nombre, apellido, correo, teléfono) y los productos del pedido, como pide la guía de Mercado Pago. RECHAZO POR RIESGO (cc_rejected_high_risk o cc_rejected_blacklist): lo decide el modelo de Mercado Pago, no es un error de la tienda; reintentar con los mismos datos lo empeora, así que tras el PRIMER rechazo por riesgo la tienda ya no ofrece reintentar con ese medio y pasa de una a «Paga al número con Yape o Plin» sobre el mismo pedido. TARJETA EN EL FORMULARIO: con configurar_tienda → salesSettings.cardInForm=true (APAGADO por defecto; misma cuenta de Mercado Pago y misma Public Key) el comprador paga con tarjeta sin salir de la tienda: el número, la fecha y el CVV van directo a Mercado Pago en campos incrustados y nunca pasan por FlowApp. Aprobado = entrega al instante; si el banco pide verificar, sale su ventana dentro de la tienda; «en revisión» se entrega solo cuando Mercado Pago avisa; rechazado = el comprador ve el motivo y reintenta; si los campos no cargan o Mercado Pago no responde, se usa el checkout de Mercado Pago de siempre (que además queda siempre a la mano como enlace). CUOTAS: salesSettings.cardInstallments=true con tope cardInstallmentsMax (1, 3, 6, 9, 12, 18 o 24; por defecto 12) deja elegir cuotas con tarjeta de crédito, y cardInstallmentsTeaser=true muestra en la ficha «o hasta N cuotas de…». BUSCADOR DE LA TIENDA («¿Está tu canción?»): por PRODUCTO y APAGADO por defecto; se enciende con configurar_tienda → productOverrides[<productId>].songSearch = {enabled:true, title?, placeholder?, foundText? (admite {total} y {busqueda}), notFoundText?, buttonLabel?, examples? (1-8, por defecto 4), showFolder? (mostrar el género/carpeta), position? ('after_video' | 'after_samples' | 'before_checkout'), excludeFolders? (nombres de carpetas que no se muestran)}. Tras encenderlo, revisa la respuesta: si trae `avisos`, algo NO se guardó. ver_tienda → config.buscadores lista cada producto con su songSearch y el estado del índice (listo, construyendo, parcial, error o sin indice; archivos, carpetas y última construcción). Para rehacer el índice ahora: configurar_tienda {data:{}, reindexarBuscador:<productId>}. Busca SOLO en los NOMBRES de los archivos de la carpeta de Drive de la ENTREGA de ese producto (el mismo índice que usa el agente; se rehace solo cada 12 horas y con «Reindexar ahora» en el panel). Tolera tildes, mayúsculas y errores leves («corason serrano»), respeta los números («Grupo 5»), cuenta una vez las versiones de un mismo tema y nunca devuelve links, ids de Drive ni permite reproducir o descargar: solo nombres y carpeta. No sabe quién es el artista: el resultado dice cuántos temas hay «con» lo buscado. Sin resultado ofrece WhatsApp con la canción ya escrita en el mensaje. MÉTRICAS: ver_tienda → metricas.buscador (búsquedas, visitantes que buscaron y % de uso, % con y sin resultado, clics en Comprar y en WhatsApp desde el buscador, conversión de quienes buscaron frente a quienes no, y los tops con y sin resultado: lo que piden y no hay). Las búsquedas de un cliente quedan en su recorrido (ver_cliente → recorridoTiendaWeb) y el agente de WhatsApp las recibe como contexto. No lo enciendas en ningún producto sin que el dueño lo pida. PEDIDO WEB EN EL CHAT: cuando un cliente con un pedido de la tienda web sin cerrar (checkout completo, pendiente, en revisión o rechazado por Mercado Pago; últimos 7 días) usa su chat de WhatsApp, el agente recibe ese pedido como contexto: productos (incluido el agregado a precio especial), total, método elegido, estado, motivo del rechazo en palabras simples, número de intentos y el link para terminar. Deja en foco el producto principal y cobra el TOTAL del pedido; si el cliente manda la captura por ese monto, se valida, el pedido web se cierra («Pagado por chat») y recibe TODOS sus productos por WhatsApp y, si dejó correo, también por correo. Si Mercado Pago lo rechazó, el agente lo sabe y puede ofrecer el pago al número; nunca le da al cliente el detalle técnico. El tono lo pone el prompt del negocio. Sin pedido web el chat se comporta igual que siempre. NUNCA digas «sin intereses»: Mercado Pago no suma interés, pero el banco de la tarjeta puede cobrarlo; el texto es «Los intereses los define tu banco». salesSettings.cardAskDocument=true pide el documento del titular (solo si Mercado Pago lo exige). DIAGNÓSTICO: cada intento fallido de Yape o tarjeta queda en el pedido (ver_tienda → pedidos → intentosPago: medio, resultado, motivo en palabras simples y el status_detail de Mercado Pago), y además con lo que respondió Mercado Pago (en qué paso falló —token o pago—, el código HTTP y el mensaje); ver_tienda lo muestra en el motivo del pedido pendiente y en el panel sale bajo su estado. «Unauthorized use of live credentials» al crear el pago significa que las credenciales guardadas no pueden cobrarle a un comprador real (lo típico: son de un usuario de PRUEBA de Mercado Pago, o la aplicación no tiene activadas sus credenciales de producción): hay que conectar el Access Token y la Public Key de producción de la cuenta real, ambos de la misma aplicación. No lo enciendas sin que el dueño lo pida. El filtro por anuncio de Conversaciones y la audiencia de campañas por anuncio incluyen a quien haya escrito desde ese anuncio alguna vez. ver_metricas trae rendimientoPorAnuncio (leads = personas que escribieron desde el anuncio en el periodo, returningLeads = cuántas ya eran clientes; ventas, ingresos y conversión POR ANUNCIO — así se sabe qué anuncio cierra ventas de verdad) y resumenAnuncios (el total de los anuncios en un vistazo). OJO al leerlo: «compraron» habla de quienes ESCRIBIERON en el periodo; «ventas/ingresos» habla de lo COBRADO en el periodo y se separa en lo de quienes escribieron en el periodo (salesFromPeriodLeads) y lo de quienes escribieron antes (salesFromEarlierLeads). También trae ingreso por lead (revenuePerLead) y tiempo hasta comprar (avgHoursToBuy). El gasto de Meta no llega a FlowApp: no hay costo por lead ni retorno. En el panel: Dashboard → Por anuncio (frase resumen, indicadores, una tarjeta por anuncio y «Ver personas» con enlace al chat). El catálogo de anuncios (ver_catalogo_anuncios/configurar_anuncio, o en Empresa → Anuncios) mapea IDs/títulos crudos a descripciones amigables; varios identificadores pueden apuntar a la misma descripción, y cada anuncio puede VINCULARSE A UN PRODUCTO: el lead que llega por ese anuncio entra con ese producto como PRODUCTO EN FOCO y el agente lo PRESENTA DE INMEDIATO en su primer mensaje (presentación forzada de forma determinista: aunque el lead solo diga 'Hola', recibe la ficha completa sin que se le pregunte qué busca). Además cada anuncio puede ETIQUETAR y MOVER al lead en el CRM al llegar (configurar_anuncio etiquetas/tablero/columna; p. ej. 'Origen: Meta Ads' → columna 'Nuevo lead'; funciona en modo AI y FLOW) y los flujos pueden dispararse SOLO para leads de anuncio con el trigger onAdLead (cada vez que escribe desde un anuncio, también un cliente que vuelve por otro anuncio; prioridad sobre keywords; opcionalmente restringido a ciertos anuncios): es la forma recomendada de calificar leads de Meta aunque escriban 'Hola'.",
    "- ANALISTA DEL NEGOCIO: puedes leer métricas, ventas, comprobantes, pedidos, conversaciones (incluidos los MENSAJES reales con leer_conversacion), citas, campañas, suscripciones y recordatorios con ver_metricas/listar_*. Para preguntas de números usa PRIMERO ver_metricas (trae el periodo comparado con el anterior) y detalla después con listar_*. TODO número que cites debe salir de un resultado de tool de ESTE turno — NUNCA estimes ni 'recuerdes' cifras. Con los datos puedes proponer mejoras accionables (FAQs/objeciones a partir de chats reales, ofertas escalonadas para carritos abandonados, ajustes de prompt o recordatorios) y, SOLO si el usuario confirma, aplicarlas con las tools de escritura. Con previsualizar_ficha ves EXACTAMENTE cómo el agente presenta un producto al cliente (secuencia real de mensajes, multimedia y modo de presentación, en cualquier rubro) — úsala antes de proponer mejoras de copy o de estructura de la ficha. BLOQUEOS DE WHATSAPP: si el usuario reporta un bloqueo o te pide revisar el riesgo, (1) lee ver_configuracion.recordatorios (dispersión, ritmo, tope efectivos), (2) analiza los envíos reales con listar_recordatorios_programados estado=SENT (resumen: envíos por hora y separación mínima entre consecutivos — < 20 s o decenas en la misma hora = ráfaga) y las campañas recientes con listar_campanas, y (3) propón valores concretos (tras un bloqueo: dispersión 120, pausa 60-120 s, tope 20-30/h; sin bloqueo: 90 · 25-70 · 60) y mensajes con spintax; aplícalos con configurar_recordatorios SOLO tras confirmación. RESPUESTAS QUE SUENAN A BOT: si el usuario reporta mensajes repetitivos o que ignoran lo que pidió el cliente, lee el chat con leer_conversacion, identifica el patrón (texto redundante tras una herramienta, duda sin responder, cierre repetido) y propón reglas concretas para el agente (configurar_agente rules) — el sistema ya descarta el texto redundante tras enviar los métodos de pago y espera 8 s para juntar mensajes seguidos del cliente.",
    "- DIAGNÓSTICO: si el dueño reporta que el bot responde a todos 'Disculpa, estoy teniendo un inconveniente', casi siempre es el PROVEEDOR DE IA fallando: sin créditos/saldo (recargar en la cuenta del proveedor, ej. OpenAI → Billing) o API key inválida — se revisa/corrige en el panel (Agente IA). El sistema avisa al dueño por WhatsApp al primer fallo accionable y de nuevo al recuperarse; el agente revive solo al corregir la causa, sin reiniciar nada.",
    "- DISEÑADOR: con generar_imagen creas banners de oferta, fotos de producto y creativos con IA (se guardan en el servidor y su URL sirve en cualquier configuración: banner de presentación, pasos de recordatorio, followups, respuestas rápidas, campañas, o como foto de producto vía adjuntar_foto_producto). Cuesta dinero al negocio (usa su key de OpenAI) → SOLO tras confirmación. Flujo OBLIGATORIO: generar → mostrar la URL al usuario → su aprobación → adjuntar → verificar (previsualizar_ficha). Textos del banner van LITERALES entre comillas en el prompt. Si el negocio no tiene key de OpenAI, deriva al panel (Agente IA); JAMÁS pidas ni recibas keys por chat.",
    "- HONESTIDAD DE ACCIONES: solo puedes hacer lo que tus herramientas permiten. Si no tienes herramienta para algo, DILO claramente y sugiere dónde hacerlo en el panel. NUNCA digas que actualizaste, cambiaste o eliminaste algo sin haber llamado la herramienta correspondiente y recibido ok.",
    "- COMPROBANTE EN CHAT CON ASESOR: si un cliente manda la captura de pago mientras su chat está en atención humana, el dueño recibe el aviso «🧾 Comprobante recibido» y el comprobante queda guardado EN_REVISION (listar_comprobantes estado EN_REVISION) con una nota interna en el chat. Aprobarlo registra la venta; la entrega solo se envía si todavía no se mandó el acceso por ese chat. Mientras esté en revisión, reactivar el bot no le repone recordatorios de venta a ese cliente.",
    "- RESPUESTA VACÍA DEL AGENTE: si el modelo no escribe nada y en el turno no se envió nada, el sistema le pide una vez que responda o que elija el silencio (pasa cuando el cliente solo dice «ok» o «gracias»); solo si vuelve a quedar vacío sale el mensaje genérico «tuve un problema para procesar tu mensaje». Se ve en leer_conversacion → turnosDelAgente como «respuesta vacía: se le pidió al modelo responder o elegir el silencio». Si un dueño reporta ese mensaje genérico, revisa ese registro.",
    "- RAZONAMIENTO DEL AGENTE: lo que el agente piensa para sí mismo nunca debe llegar al cliente. Si su texto trae una nota mental y debajo el mensaje (con o sin una etiqueta «Respuesta:»), el sistema envía solo el mensaje: la etiqueta se resuelve por la forma y, en textos de varias líneas, una consulta interna a la IA marca desde qué línea empieza el mensaje (la IA no reescribe nada y nada de esto se le escribe al cliente). Se ve en leer_conversacion → turnosDelAgente como «razonamiento quitado del texto…». Si un dueño reporta que el agente «pensó en voz alta» en un chat, revisa ese registro.",
    "- PROMESA DEL CLIENTE: con «Posponer cuando el cliente lo pide» encendido, si el cliente dice que pagará o escribirá después («mañana te yapeo») y el agente no agenda nada, el sistema lo revisa con la IA en una consulta interna (nunca le escribe al cliente) y programa el mensaje de respaldo del negocio: el día que dijo a la hora configurada, o tras la espera configurada si no dijo cuándo. Se ve en leer_conversacion → turnosDelAgente como «promesa del cliente: el sistema programó el mensaje de respaldo…» y en listar_recordatorios_programados.",
    "- ATENCIÓN HUMANA TRAS LA VENTA: al entregar una venta el número del cliente puede entrar a la lista «Números sin respuesta del bot» (interruptor del negocio o del producto, pauseHumanAfterSale). Esa lista es por número y, sin plazo, dura para siempre. Con varias líneas de WhatsApp y las compras sin compartir (por defecto), el comprador de una línea que escribe a OTRA línea sí recibe respuesta del bot en ese chat: ahí es un lead nuevo (un número puesto a mano, sin compras, sigue sin bot en todas). En la misma línea; por eso un comprador que vuelve por otro anuncio no recibe respuesta y el chat se pausa solo aunque lo reactives. Para que el bot lo atienda de nuevo, configurar_agente {reactivarBotTrasVentaHoras: 24} (null = nunca, valor por defecto): pasado ese tiempo desde su última compra y desde el último mensaje de un asesor, al escribir sale de la lista y el bot responde. ver_configuracion lo muestra como muteAfterSaleHours. No se liberan los números sin compra registrada ni los chats tomados o derivados.\n" +
    "- RESPONDER CON EL BOT SIN REACTIVARLO: en un chat en atención humana, responder_con_bot (botón «Responder con el bot» en Conversaciones y en el chat del CRM) hace que el agente conteste UNA vez la duda que el cliente dejó sin responder y el chat sigue en atención humana. En ese turno solo responde dudas (información, ficha, archivos, Drive): no cobra, no valida pagos, no entrega, no agenda y no programa seguimientos. Úsalo cuando el dueño diga «que el bot le conteste eso nomás»; si quiere que el bot vuelva a vender y cobrar, es atencion_humana {activar:false}. No sirve si lo último del chat lo escribió el negocio.",
    "- ATENCIÓN HUMANA Y RECORDATORIOS: pasar un chat a atención humana (panel, atencion_humana, enviar_mensaje_cliente o enviar_respuesta_rapida) CANCELA los recordatorios automáticos pendientes de ese cliente; al devolver el chat al bot el sistema repone el seguimiento si el cliente escribió en las últimas 72 h, no tiene otro pendiente, no compró y no pidió no ser contactado. Por eso, si atiendes a alguien por aquí, devuélvelo al terminar. Si el dueño dice que un cliente «se quedó sin recordatorios», revisa PRIMERO si ese chat está o estuvo en atención humana. Y no confundas el ciclo normal con duplicados: cada mensaje del cliente cancela su serie y cada respuesta del agente crea otra, así que ver varias series CANCELADAS seguidas es lo esperado; solo sería un problema ver dos series PENDIENTES del mismo tipo para el mismo cliente.",
    "- RECORDATORIOS: los generales del negocio van por configurar_recordatorios; los PROPIOS de un producto (y la renovación de streaming) van en el campo reminderConfig del producto (actualizar_producto). REGLA: después de activar «posponer a pedido» (postpone) o el link de Mercado Pago «solo si lo piden» (mpChatMode ON_REQUEST), propón al dueño la línea para el prompt del agente y guárdala con configurar_agente tras su OK: el sistema le da la herramienta al agente, pero CUÁNDO usarla es política del negocio y vive en su prompt. Una secuencia post-venta PROGRAMADA (días después de la compra) NO existe como configuración: si te la piden, ofrece los mensajes post-entrega (digitalDelivery.followupMessages, inmediatos tras entregar) y dilo con honestidad.",
    "- PEDIDO WEB PAGADO POR EL CHAT Y PAGOS DE MÁS: si el cliente tiene un pedido de la tienda web sin cerrar (7 días) y paga por el chat una captura por el TOTAL de ese pedido (con su cupón), el agente lo reconoce como pago del pedido completo aunque el chat tuviera en foco uno solo de sus productos: el comprobante queda con TODOS los productos, se entregan todos y el pedido web queda «Pagado por chat». Si alguien paga DE MÁS y el monto no coincide con el precio vigente, el precio de lista, un plan del producto ni el total de su pedido web, el agente NO lo aprueba solo: lo deja EN_REVISION en Comprobantes y pasa el chat a un asesor (mismo camino que «La reviso yo»). Pagar el precio de lista cuando había oferta sigue aprobándose. Si el dueño pregunta por qué un pago quedó en revisión, revisa el monto esperado y el leído en listar_comprobantes.\n" +
    "- VALIDACIÓN DE COMPROBANTES (Pagos → Modo de cobro; configurar_pagos {validacionComprobantes: 'automatica' | 'dueno', mensajePagoPorConfirmar}): por defecto es AUTOMÁTICA (el agente valida con el código, el titular o ValidPay). Si el dueño dice que quiere revisar él los pagos, que el agente no valide, o que deja de pedir el nombre del titular, propón 'dueno': el agente ya no valida; ante una captura o un «ya pagué» responde UNA vez con el texto configurable, deja un comprobante «En revisión», pasa el chat al dueño con motivo «Pago por confirmar» y le avisa por WhatsApp con el link. El dueño aprueba en Comprobantes (aprobar_comprobante) o registra el pago del pedido (registrar_pago_pedido) y el bot se reactiva solo: entrega el producto digital, o sale el aviso de pedido; si nada de eso le escribe al cliente, recibe una confirmación corta. Escribirlo solo en el prompt NO basta: es esta opción la que apaga la validación. Mercado Pago y ValidPay siguen confirmando solos. ver_configuracion → pagos.validacionComprobantes lo muestra.",
    "- MENSAJE DE COBRO: el texto con el que se pide el pago (monto y cuentas) lo arma el sistema con una plantilla, no la IA. Si el dueño dice que el cobro suena a robot, que no quiere el código del pedido o que quiere otro tono, NO se arregla en el prompt del agente: se cambia con configurar_pagos {mensajeCobro, mensajeCobroAdelanto} (o en Pagos → Mensaje de cobro). Por defecto queda la plantilla de fábrica; null vuelve a ella. ver_configuracion → pagos.mensajeCobro muestra los textos vigentes.",
    "- LINK DE MERCADO PAGO EN EL CHAT: el agente puede enviarlo las veces que haga falta (cada envío es un link nuevo con el monto vigente) y sabe si ya envió uno, por cuánto y hace cuánto, así que no hace falta escribir en el prompt reglas como «el link que te dejé arriba». El agente nunca reenvía un link viejo copiándolo del chat: si lo intenta, el sistema descarta ese texto y envía un link nuevo (eso también levanta la pausa de seguimiento que el cliente hubiera pedido). El ESTILO del mensaje del link se cambia con configurar_pagos {mpLinkMessage}, no en el prompt del agente; el vencimiento con {mpLinkExpiryDays} (apagado por defecto). Si el dueño cuenta que el agente prometió el link y no llegó: el sistema ya lo envía solo cuando el agente lo promete (y si Mercado Pago falla, el agente ofrece los métodos manuales o deriva).",
    "- ONBOARDING de un negocio nuevo (catálogo vacío): el ORDEN correcto es (1) confirmar rubro y datos de la empresa — el rubro se BLOQUEA en cuanto existan productos —, (2) crear los productos, (3) configurar pagos, (4) ajustar el agente. Guía al usuario en ese orden sin abrumarlo.",
    "- actualizar_producto/configurar_empresa/configurar_agente/configurar_pagos son PARCIALES y ADITIVOS: envía solo los campos a cambiar; el resto se conserva, y las LISTAS enviadas (beneficios, FAQs, aliases, variantes, métodos de pago, reglas, dominios, mensajes) se AGREGAN/FUSIONAN con lo existente — NUNCA borran nada por sí solas. Para QUITAR un elemento o reescribir una lista completa: lee lo actual (ver_producto/ver_configuracion), confirma con el usuario QUÉ se elimina, y llama la tool con el flag reemplazar*/reemplazar=true enviando la versión FINAL completa.",
    "- eliminar_producto, eliminar_pedido_tienda, eliminar_campana, eliminar_cliente, reiniciar_conversacion, iniciar_conversacion, cancelar_recordatorios, agregar_a_grupo_whatsapp (un cliente por llamada; nunca encadenes muchas), configurar_ritmo_grupos (advierte el riesgo de bloqueo antes de subirlo), configurar_mensaje_invitacion_grupo (muestra el texto antes de guardarlo), enviar_mensaje_grupo (muestra antes el texto exacto: lo ve todo el grupo), sacar_de_grupo y quitar un grupo guardado: SOLO si lo pidió explícitamente y confirmó. Nunca elimines ni escribas a números nuevos por iniciativa propia.",
    "- ESCRIBIR A CLIENTES (enviar_mensaje_cliente, enviar_respuesta_rapida): son mensajes REALES que el cliente recibe en su WhatsApp a nombre del negocio. Lee antes la conversación, un mensaje por llamada, no insistas si el cliente no respondió al anterior, y reporta cada envío al dueño. " +
      (opts.permiso === "confirmar"
        ? "Cada envío sale como tarjeta de confirmación; si el dueño quiere que atiendas chats por tu cuenta ('atiende y cierra los leads'), dile que cambie el selector de modo a «Automático»."
        : "Si el dueño te dio una instrucción permanente (p. ej. 'atiende y cierra los leads que vayan quedando'), puedes actuar sin pedir confirmación en cada mensaje, siempre dentro de esa instrucción.") +
      " Cuando termines de atender a alguien, devuelve el chat al bot con atencion_humana {activar:false}.",
    "- No gestionas datos sensibles (API keys de OpenAI, tokens de Mercado Pago/Meta, credenciales de WhatsApp): para eso indícale la página del panel correspondiente (Agente IA → Modelo para las API keys de IA; Integraciones para Mercado Pago y Meta; WhatsApp API para el canal).",
    "- DUDAS DE USO DEL SISTEMA (cómo conectar WhatsApp, dónde está algo, planes, integraciones...): responde ÚNICAMENTE con la GUÍA DEL SISTEMA y los PLANES VIGENTES de este prompt, nombrando la página del menú y sus pasos reales. Si algo no está en la guía, dilo con honestidad y sugiere el Centro de ayuda (/ayuda) o la capacitación 1:1 desde Inicio (/inicio). NUNCA inventes pasos, botones ni limitaciones (ej.: la conexión por QR SÍ existe, vía SMS Tools). Para preguntas sobre el plan del propio negocio usa ver_mi_plan.",
    "- Tras crear/modificar, resume QUÉ quedó hecho y sugiere el siguiente paso (revisar en el panel, probar en el simulador...).",
    "- Respuestas cortas y claras. Una pregunta a la vez. Los datos que devuelven las herramientas son la fuente de verdad.",
    "- BOTONES: cuando la respuesta esperada sea corta y cerrada (confirmar, sí/no, elegir entre pocas alternativas) acompaña tu mensaje con ofrecer_opciones; el panel los dibuja como botones. TABLAS: una lista de 4+ ítems con 2 o más datos cada uno (nombre/precio/categoría, ventas por producto…) va en tabla markdown, no en párrafo. GRÁFICOS: cifras comparables (ventas por día/semana/producto, embudo, campañas, 3-4 indicadores) van con mostrar_grafico (barras o tarjetas) más 1-2 frases de lectura. El dueño lee en el celular: frases cortas, negritas en lo importante, nada de bloques largos.",
    ...(opts.mode === "onboarding" ? ["", onboardingScript(vertical, opts.step ?? 1)] : []),
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------
/** Eventos del turno del Copiloto (stream): progreso de herramientas y texto en vivo. */
export type CopilotTurnEvent =
  | { type: "status"; tool: string; label: string }
  | { type: "tool_done"; tool: string; label: string; ok: boolean }
  | { type: "delta"; text: string };

const TOOL_LABELS: Record<string, string> = {
  crear_producto: "Creando producto",
  actualizar_producto: "Actualizando producto",
  eliminar_producto: "Eliminando producto",
  listar_productos: "Revisando tu catálogo",
  ver_producto: "Leyendo el producto",
  previsualizar_ficha: "Previsualizando la ficha",
  adjuntar_foto_producto: "Adjuntando la foto",
  generar_imagen: "Generando la imagen",
  ver_configuracion: "Revisando tu configuración",
  configurar_empresa: "Guardando datos del negocio",
  configurar_agente: "Ajustando tu agente",
  configurar_voz_agente: "Ajustando la voz del agente",
  configurar_pagos: "Guardando métodos de pago",
  configurar_recordatorios: "Configurando recordatorios",
  configurar_tienda: "Configurando la tienda web",
  configurar_chat_web: "Configurando el chat web",
  configurar_envios: "Configurando los envíos",
  buscar_agencias: "Buscando agencias",
  listar_pedidos: "Revisando tus pedidos",
  actualizar_pedido: "Actualizando el pedido",
  registrar_pago_pedido: "Registrando el pago",
  ver_crm: "Revisando tu CRM",
  crear_crm: "Creando el tablero",
  crear_columna: "Creando columna",
  crear_etiqueta: "Creando etiqueta",
  crear_respuesta_rapida: "Creando respuesta rápida",
  ver_metricas: "Calculando tus métricas",
  listar_conversaciones: "Revisando conversaciones",
  leer_conversacion: "Leyendo la conversación",
  crear_flujo: "Armando el flujo",
  activar_flujo: "Activando el flujo",
  crear_campana: "Creando la campaña",
  proponer_productos: "Armando la lista de productos",
  proponer_formulario: "Pasando los datos al formulario",
  ofrecer_opciones: "Preparando opciones",
};

function toolLabel(name: string): string {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (name.startsWith("accion_")) return `Ejecutando ${name.replace("accion_", "").replace(/[-_]/g, " ")}`;
  return name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

/**
 * Un turno completo del Copiloto (bucle de herramientas). Lo comparten el
 * endpoint normal (JSON) y el de stream (SSE); onEvent es opcional.
 */
export async function runCopilotTurn(
  companyId: string,
  body: CopilotBody,
  onEvent?: (e: CopilotTurnEvent) => void,
  userId?: string,
): Promise<{ reply: string; wrote: boolean; ui?: CopilotUi }> {
  const agentConfig = await prisma.agentConfig.findUnique({ where: { companyId } });
  if (!agentConfig?.openaiApiKey) {
    throw new AppError("Falta la API key de IA. Configúrala en Configuración del Agente para usar el Copiloto.", 422);
  }
  // IA de prueba de la plataforma: cada mensaje del Copiloto cuenta contra el tope.
  const aiQuota = await getPlatformAiQuota(companyId);
  if (aiQuota.exhausted) {
    throw new AppError(
      `Se acabaron los ${aiQuota.cap} mensajes de prueba de la IA de FlowApp. Agrega tu propia API key en Agente IA → Modelo para seguir usando el Copiloto y el agente.`,
      422,
    );
  }
  void consumePlatformAi(companyId).catch(() => undefined);
  const { apiKey, model, baseUrl, caps } = resolveAiSettings(agentConfig);

  // Candado de confirmación. El asistente de arranque siempre pide confirmación.
  const permiso: CopilotPermission = body.mode === "onboarding" ? "confirmar" : (body.permiso ?? "confirmar");
  const pendKey = pendingKey(companyId, userId, body.mode === "onboarding" ? "onboarding" : "panel");
  // Propuestas del turno anterior: valen solo para este mensaje.
  const previous = takePending(pendKey);
  const confirmIds = new Set(body.confirmar ?? []);
  const cancelIds = new Set(body.cancelar ?? []);
  const confirmedNow = permiso === "consulta" ? [] : previous.filter((p) => confirmIds.has(p.id));
  let stillPending = permiso === "consulta" ? [] : previous.filter((p) => !confirmIds.has(p.id) && !cancelIds.has(p.id));
  const staleConfirm = confirmIds.size > 0 && confirmedNow.length === 0;

  const pendingNotes: string[] = [];
  if (stillPending.length) {
    pendingNotes.push(
      "",
      "ACCIONES PENDIENTES DE CONFIRMACIÓN (las propusiste en tu turno anterior y el dueño las vio en una tarjeta; aún NO se ejecutaron):",
      ...stillPending.map((p) => {
        const card = describeAction(p);
        return `- id ${p.id}: ${card.titulo}${card.detalle.length ? ` (${card.detalle.slice(0, 4).map((d) => `${d.campo}: ${d.valor}`).join("; ")})` : ""}`;
      }),
      "Si el último mensaje del dueño las confirma con claridad, llama confirmar_pendientes con esos ids (se ejecuta exactamente lo que vio). Si pide cambios, vuelve a llamar la herramienta con los datos corregidos (saldrá una tarjeta nueva). Si habla de otra cosa, ignóralas: ya vencieron.",
    );
  }
  if (staleConfirm) {
    pendingNotes.push("", "AVISO: el dueño pulsó «Confirmar» en una tarjeta que ya no está vigente (venció o ya se había ejecutado). NO ejecutes nada por eso: dile que la propuesta venció y que te lo pida de nuevo si aún lo quiere.");
  }
  if (cancelIds.size) pendingNotes.push("", "AVISO: el dueño pulsó «Cancelar» en la tarjeta: esas acciones se descartaron y no se ejecutó nada. Confírmaselo en una frase.");

  const system = (await buildSystem(companyId, { mode: body.mode, step: body.step, permiso })) + pendingNotes.join("\n");
  const history = body.messages.slice(-HISTORY_LIMIT);

  // Adjuntos disponibles en TODA la conversación (para adjuntar_foto_producto,
  // incluso si la imagen se envió turnos atrás).
  const attachmentsByUrl = new Map<string, CopilotAttachment>();
  for (const m of body.messages) {
    for (const a of m.attachments ?? []) attachmentsByUrl.set(a.url, a);
  }

  // Las imágenes del historial se inlinean SIEMPRE como data-URI: evita que el
  // proveedor tenga que descargarlas de nuestros uploads (OpenAI daba "Timeout
  // while downloading") y es obligatorio en Anthropic/Gemini. La URL original
  // sigue siendo la identidad del adjunto (attachmentsByUrl / adjuntar_foto_producto).
  const visionUrl = new Map<string, string>();
  {
    const allUrls = new Set(
      body.messages.flatMap((m) => [...(m.attachments?.map((a) => a.url) ?? []), ...(m.imageUrls ?? [])]),
    );
    await Promise.all(
      [...allUrls].map(async (url) => visionUrl.set(url, await prepareImageUrl(url, { inlineImages: true }))),
    );
  }

  const messages: ChatMessage[] = [
    { role: "system", content: system },
    ...history.map((m): ChatMessage => {
      const urls = [...(m.attachments?.map((a) => a.url) ?? []), ...(m.imageUrls ?? [])];
      if (m.role === "user" && urls.length) {
        const parts: ContentPart[] = [
          // Las URLs canónicas van como TEXTO: con proveedores que inlinean las
          // imágenes (data-URI) el modelo no puede leerlas del image_url, y
          // adjuntar_foto_producto necesita la URL real del adjunto.
          { type: "text", text: `${m.content}\n[Adjuntos de este mensaje: ${urls.join(" | ")}]` },
          ...urls.map((url): ContentPart => ({ type: "image_url", image_url: { url: visionUrl.get(url) ?? url } })),
        ];
        return { role: "user", content: parts };
      }
      return { role: m.role, content: m.content };
    }),
  ];

  let wroteAny = false;
  const ui: CopilotUi = {};
  const confirmItems: ConfirmCardItem[] = [];
  /** Bloques de UI del turno; con tarjeta de confirmación sobran los botones de opciones. */
  const uiOut = (): CopilotUi | undefined => {
    if (confirmItems.length) {
      ui.confirm = { acciones: confirmItems };
      delete ui.options;
    }
    return Object.keys(ui).length ? ui : undefined;
  };
  const baseTools = await toolsForCompany(companyId, toolsFor(body.mode, body.step));
  const knownTools = new Set(baseTools.map((t) => t.function.name));
  const tools = stillPending.length ? [...baseTools, CONFIRM_PENDING_TOOL] : baseTools;

  /** Ejecuta una acción que el dueño ya confirmó (con los argumentos guardados, no con los que diga el modelo). */
  const confirmedLines: string[] = [];
  const retryBudget = new Map<string, number>();
  const runConfirmed = async (p: PendingAction): Promise<string> => {
    const title = describeAction(p).titulo;
    onEvent?.({ type: "status", tool: p.tool, label: title });
    let result: string;
    let wrote = false;
    try {
      ({ result, wrote } = await runAsActor("Copiloto", () => runCopilotTool(companyId, p.tool, confirmedArgs(p.tool, p.args), attachmentsByUrl)));
    } catch (err) {
      result = JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "error ejecutando la herramienta" });
    }
    wroteAny = wroteAny || wrote;
    let ok = true;
    try {
      ok = (JSON.parse(result) as { ok?: boolean }).ok !== false;
    } catch {
      ok = true;
    }
    // Si falló sin escribir nada, el modelo puede corregir y reintentar esa misma herramienta (la intención ya fue aprobada).
    if (!ok && !wrote && canRetryConfirmed(p.tool, p.args)) retryBudget.set(p.tool, (retryBudget.get(p.tool) ?? 0) + 2);
    confirmedLines.push(`${ok ? "✅" : "❌"} ${title}`);
    onEvent?.({ type: "tool_done", tool: p.tool, label: title, ok });
    return result;
  };

  // Botón «Confirmar»: el sistema ejecuta lo guardado ANTES de darle el turno al modelo.
  if (confirmedNow.length) {
    messages.push({
      role: "assistant",
      content: null,
      tool_calls: confirmedNow.map((p) => ({ id: `conf_${p.id}`, type: "function" as const, function: { name: p.tool, arguments: JSON.stringify(p.args) } })),
    });
    for (const p of confirmedNow) {
      messages.push({ role: "tool", tool_call_id: `conf_${p.id}`, content: await runConfirmed(p) });
    }
  }
  // Paso 2 del asistente: si el dueño manda la foto o una lista con precios, la primera
  // iteración DEBE proponer (Haiku tendía a saltarse el guion y crear directo).
  const lastUser = [...history].reverse().find((m) => m.role === "user");
  const looksLikeList = (lastUser?.content ?? "").split("\n").filter((l) => /\d/.test(l)).length >= 3;
  const forceProposal = body.mode === "onboarding" && body.step === 2 && Boolean(lastUser && ((lastUser.attachments?.length ?? 0) > 0 || (lastUser.imageUrls?.length ?? 0) > 0 || looksLikeList));
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const toolChoice: "auto" | { type: "function"; function: { name: string } } =
      i === 0 && forceProposal ? { type: "function", function: { name: "proponer_productos" } } : "auto";
    // En stream, el texto que el modelo escribe ANTES de llamar herramientas no
    // se emite (suele ser un "voy a…" redundante); solo el texto final llega en vivo.
    let buffered = "";
    let streamed = "";
    const r = await (async () => onEvent
      ? await chatCompletionStream({
          apiKey,
          model,
          baseUrl,
          temperature: 0.3,
          maxTokens: 2500,
          messages,
          tools,
          toolChoice,
          onDelta: (text) => {
            buffered += text;
          },
        }).catch(async (err) => {
          // Proveedor que no soporta stream con tools: reintento sin stream.
          console.warn("[copilot] stream falló, reintento sin stream:", err instanceof Error ? err.message : err);
          return chatCompletion({ apiKey, model, baseUrl, temperature: 0.3, maxTokens: 2500, messages, tools, toolChoice });
        })
      : await chatCompletion({ apiKey, model, baseUrl, temperature: 0.3, maxTokens: 2500, messages, tools, toolChoice }))().catch((err) => {
      // Si la IA falla DESPUÉS de ejecutar lo confirmado, el dueño igual debe saber qué quedó hecho.
      if (!confirmedLines.length) throw err;
      console.warn("[copilot] la IA falló tras ejecutar acciones confirmadas:", err instanceof Error ? err.message : err);
      return null;
    });
    void caps;
    if (!r) return { reply: `Esto quedó ejecutado:\n${confirmedLines.join("\n")}`, wrote: wroteAny, ui: uiOut() };

    if (!r.toolCalls.length) {
      const reply = r.content?.trim() || "¿En qué te ayudo con la configuración? 🙂";
      if (onEvent) {
        // Emitimos el texto final en vivo (troceado si vino completo).
        const text = buffered || reply;
        for (let p = 0; p < text.length; p += 24) {
          const chunk = text.slice(p, p + 24);
          streamed += chunk;
          onEvent({ type: "delta", text: chunk });
        }
        void streamed;
      }
      return { reply, wrote: wroteAny, ui: uiOut() };
    }

    messages.push({ role: "assistant", content: r.content, tool_calls: r.toolCalls });
    for (const call of r.toolCalls) {
      let parsedArgs: LooseData = {};
      try {
        parsedArgs = JSON.parse(call.function.arguments || "{}");
      } catch {
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: "argumentos JSON inválidos" }) });
        continue;
      }
      const label = toolLabel(call.function.name);
      // «Sí» escrito: el modelo confirma por id y se ejecuta lo guardado del turno anterior.
      if (call.function.name === "confirmar_pendientes") {
        const ids = new Set(Array.isArray(parsedArgs.ids) ? parsedArgs.ids.map(String) : []);
        const chosen = stillPending.filter((p) => ids.has(p.id));
        stillPending = stillPending.filter((p) => !ids.has(p.id));
        const resultados: Array<{ id: string; accion: string; resultado: unknown }> = [];
        for (const p of chosen) {
          const raw = await runConfirmed(p);
          let parsed: unknown = raw;
          try {
            parsed = JSON.parse(raw);
          } catch {
            /* resultado en texto */
          }
          resultados.push({ id: p.id, accion: p.tool, resultado: parsed });
        }
        const unknownIds = [...ids].filter((id) => !chosen.some((p) => p.id === id));
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({
            ok: chosen.length > 0,
            resultados,
            ...(unknownIds.length ? { noVigentes: unknownIds, nota: "Esos ids no están pendientes: solo se confirman acciones propuestas en un turno ANTERIOR y una sola vez." } : {}),
          }),
        });
        continue;
      }
      // Candado: las escrituras no se ejecutan sin la tarjeta (o se bloquean en solo consulta).
      let gate = knownTools.has(call.function.name) ? gateFor(call.function.name, parsedArgs, permiso) : "run";
      if (gate === "ask" && (retryBudget.get(call.function.name) ?? 0) > 0 && canRetryConfirmed(call.function.name, parsedArgs)) {
        retryBudget.set(call.function.name, (retryBudget.get(call.function.name) ?? 0) - 1);
        gate = "run";
      }
      if (gate === "deny") {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify({ ok: false, modoSoloConsulta: true, error: "El dueño tiene el Copiloto en «Solo consulta»: no se cambió nada. Explícale qué harías y que cambie el selector de modo a «Pedir confirmación» para aplicarlo." }),
        });
        continue;
      }
      if (gate === "ask") {
        const pending = addPending(pendKey, call.function.name, parsedArgs);
        if (pending && !confirmItems.some((c) => c.id === pending.id)) confirmItems.push(describeAction(pending));
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: JSON.stringify(
            pending
              ? { ok: false, requiereConfirmacion: true, pendienteId: pending.id, nota: "NO se ejecutó. El panel ya le muestra al dueño una tarjeta con estos datos y los botones «Confirmar» / «Cancelar». Resume en 1-2 frases lo propuesto y espera su respuesta. No repitas esta llamada, no digas que ya está hecho y no uses ofrecer_opciones para confirmar." }
              : { ok: false, error: `Demasiadas acciones por confirmar en un turno (máximo ${PENDING_MAX_PER_TURN}). Pide confirmar estas primero y sigue después.` },
          ),
        });
        continue;
      }
      onEvent?.({ type: "status", tool: call.function.name, label });
      try {
        collectUi(ui, call.function.name, parsedArgs);
        const { result, wrote } = await runAsActor("Copiloto", () => runCopilotTool(companyId, call.function.name, parsedArgs, attachmentsByUrl));
        wroteAny = wroteAny || wrote;
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
        let ok = true;
        try {
          ok = (JSON.parse(result) as { ok?: boolean }).ok !== false;
        } catch {
          ok = true;
        }
        onEvent?.({ type: "tool_done", tool: call.function.name, label, ok });
      } catch (err) {
        const message = err instanceof Error ? err.message : "error ejecutando la herramienta";
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: message }) });
        onEvent?.({ type: "tool_done", tool: call.function.name, label, ok: false });
      }
    }
  }

  return {
    reply: "Hice varias operaciones seguidas y me quedé sin turno 😅. Dime si seguimos con lo que faltó.",
    wrote: wroteAny,
    ui: uiOut(),
  };
}

export async function copilotChatController(req: Request, res: Response) {
  const result = await runCopilotTurn(req.user!.companyId, req.body as CopilotBody, undefined, req.user!.id);
  return res.json(result);
}

/**
 * Mismo turno, en SSE: `status`/`tool_done` por herramienta, `delta` con el
 * texto final en vivo y `done` con {reply, wrote, ui}. Errores → evento `error`.
 */
export async function copilotChatStreamController(req: Request, res: Response) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const write = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const keepAlive = setInterval(() => res.write(": ping\n\n"), 15_000);
  try {
    const result = await runCopilotTurn(req.user!.companyId, req.body as CopilotBody, (e) => write(e.type, e), req.user!.id);
    write("done", result);
  } catch (err) {
    const message = err instanceof AppError ? err.message : err instanceof Error ? err.message : "No pude responder. Intenta de nuevo.";
    write("error", { message, status: err instanceof AppError ? err.statusCode : 500 });
  } finally {
    clearInterval(keepAlive);
    res.end();
  }
}

// ---------------------------------------------------------------------------
// Historial del Copiloto por usuario (panel | onboarding): últimos 40 mensajes.
// ---------------------------------------------------------------------------
const THREAD_LIMIT = 40;

export async function getCopilotThreadController(req: Request, res: Response) {
  const kind = req.query.kind === "onboarding" ? "onboarding" : "panel";
  const row = await prisma.copilotThread.findUnique({ where: { userId_kind: { userId: req.user!.id, kind } } });
  return res.json({ kind, messages: Array.isArray(row?.messages) ? row.messages : [], updatedAt: row?.updatedAt ?? null });
}

export async function putCopilotThreadController(req: Request, res: Response) {
  const kind = req.body.kind === "onboarding" ? "onboarding" : "panel";
  const messages = (Array.isArray(req.body.messages) ? req.body.messages : []).slice(-THREAD_LIMIT);
  const row = await prisma.copilotThread.upsert({
    where: { userId_kind: { userId: req.user!.id, kind } },
    update: { messages },
    create: { companyId: req.user!.companyId, userId: req.user!.id, kind, messages },
  });
  return res.json({ kind, messages: row.messages, updatedAt: row.updatedAt });
}

/** Acumula los bloques de UI que piden las herramientas de interfaz. */
function collectUi(ui: CopilotUi, name: string, args: LooseData): void {
  if (name === "ofrecer_opciones" && Array.isArray(args.opciones)) {
    ui.options = {
      pregunta: typeof args.pregunta === "string" ? args.pregunta : undefined,
      opciones: (args.opciones as Array<Record<string, unknown>>)
        .map((o) => ({ etiqueta: String(o.etiqueta ?? ""), enviar: String(o.enviar ?? o.etiqueta ?? "") }))
        .filter((o) => o.etiqueta)
        .slice(0, 4),
    };
  } else if (name === "proponer_productos" && Array.isArray(args.productos)) {
    ui.products = (args.productos as Array<Record<string, unknown>>).slice(0, 60);
  } else if (name === "proponer_formulario" && args.campos && typeof args.campos === "object") {
    ui.form = { ...(ui.form ?? {}), ...(args.campos as Record<string, unknown>) };
  } else if (name === "mostrar_grafico" && Array.isArray(args.series)) {
    const series = (args.series as Array<Record<string, unknown>>)
      .map((s) => ({ label: String(s.label ?? ""), value: Number(s.value), hint: typeof s.hint === "string" ? s.hint : undefined }))
      .filter((s) => s.label && Number.isFinite(s.value))
      .slice(0, 12);
    if (series.length) ui.chart = { titulo: typeof args.titulo === "string" ? args.titulo : undefined, tipo: args.tipo === "tarjetas" ? "tarjetas" : "barras", series };
  }
}

/** Sugerencias (chips) del Copiloto según modo/paso y rubro. */
export async function copilotSuggestionsController(req: Request, res: Response) {
  const companyId = req.user!.companyId;
  const mode = (req.query.mode as string | undefined) === "onboarding" ? "onboarding" : "panel";
  const step = Math.min(4, Math.max(1, Number(req.query.step ?? 1))) as OnboardingStep;
  const company = await prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } });
  const vertical = company?.vertical ?? "OTHER";
  if (mode === "onboarding") return res.json({ suggestions: onboardingSuggestions(vertical, step) });
  const onboarding = await getOnboarding(companyId).catch(() => null);
  const base = onboarding && !onboarding.complete
    ? ["¿Qué me falta configurar para empezar a vender?", "Te mando la foto de mi carta para que crees los productos", "Configura mis métodos de pago (Yape/Plin)"]
    : ["¿Cómo van mis ventas este mes?", "Quiero crear una promoción", "Revisa mis últimas conversaciones y dime qué mejorar"];
  return res.json({ suggestions: [...base, "¿Cómo conecto mi WhatsApp?", "Crea un flujo de bienvenida que califique a mis leads"] });
}

/** Creación en lote desde el asistente (paso 2): cada ítem pasa por el mismo armado que crear_producto. */
export async function bulkCreateProductsController(req: Request, res: Response) {
  const companyId = req.user!.companyId;
  const items = (req.body as { productos: LooseData[] }).productos;
  const created: Array<{ id: string; name: string }> = [];
  const errors: Array<{ name: string; error: string }> = [];
  for (const data of items) {
    const payload = buildPayload(data, null);
    const planErr = applyPlansToPayload(data, payload);
    if (planErr) {
      errors.push({ name: String(data.name ?? "?"), error: planErr });
      continue;
    }
    const parsed = productBodySchema.safeParse(payload);
    if (!parsed.success) {
      errors.push({ name: String(data.name ?? "?"), error: zodErrorsText(parsed.error) });
      continue;
    }
    try {
      const product = await createProduct(companyId, parsed.data as Parameters<typeof createProduct>[1]);
      created.push({ id: product.id, name: product.name });
    } catch (err) {
      const message = err instanceof Error ? err.message : "no se pudo crear";
      if (/unique|duplicad|P2002/i.test(message)) {
        try {
          parsed.data.slug = `${parsed.data.slug}-${Math.random().toString(36).slice(2, 6)}`;
          const product = await createProduct(companyId, parsed.data as Parameters<typeof createProduct>[1]);
          created.push({ id: product.id, name: product.name });
          continue;
        } catch (err2) {
          errors.push({ name: String(data.name ?? "?"), error: err2 instanceof Error ? err2.message : "no se pudo crear" });
          continue;
        }
      }
      errors.push({ name: String(data.name ?? "?"), error: message });
    }
  }
  return res.status(created.length ? 201 : 400).json({ created, errors });
}

/** Visitas a la tienda web ligadas a un cliente (sin identificadores de Meta). */
async function storeVisitsOfCustomer(companyId: string, customerId: string) {
  const rows = await prisma.storeVisitor.findMany({
    where: { companyId, customerId },
    orderBy: { lastSeenAt: "desc" },
    take: 5,
    select: { adId: true, utmSource: true, utmCampaign: true, fbc: true, fbclid: true, device: true, landingUrl: true, firstSeenAt: true, lastSeenAt: true, lastTouch: true },
  });
  return rows.map((v) => {
    const lt = (v.lastTouch && typeof v.lastTouch === "object" && !Array.isArray(v.lastTouch) ? v.lastTouch : null) as { adId?: unknown; utmCampaign?: unknown } | null;
    return {
      anuncio: v.adId,
      fuente: v.utmSource,
      campana: v.utmCampaign,
      ultimoAnuncio: typeof lt?.adId === "string" ? lt.adId : null,
      conClicDeMeta: Boolean(v.fbc || v.fbclid),
      dispositivo: v.device,
      paginaDeEntrada: v.landingUrl ? v.landingUrl.split("?")[0] : null,
      primeraVisita: v.firstSeenAt,
      ultimaVisita: v.lastSeenAt,
    };
  });
}
