/**
 * Tienda web pública por tenant (<slug>.<STORE_DOMAIN> o /tienda/<slug>).
 *
 * MVP infoproductos: catálogo del tenant (solo digitales con entrega por correo),
 * checkout de UN producto con Mercado Pago o con Yape/Plin (el comprador sube el
 * comprobante: visión + matching contra los comprobantes PENDIENTES, igual que el
 * chat; sin match queda EN_REVISION y el dueño lo aprueba desde el panel) y
 * entrega automática por correo (+ WhatsApp si dejó su número). Reutiliza:
 * mpCreatePreference, webhook MP (rama storeOrderId), readReceiptImage,
 * matchPayments/claimPayment/updatePaymentStatus, sendDigitalDeliveryEmail,
 * handleExternalPaymentApproved, gateNewLead/getEntitlements.
 *
 * Nada de esto toca el flujo del agente: módulo aparte, tablas nuevas.
 */

import crypto from "crypto";
import { Prisma, type OrderStatus, type StoreOrderStatus } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { env } from "../../config/env";
import { decryptCredential } from "../../lib/credentials-crypto";
import { cardRejectionText, isRiskRejection, mpCategoryFor, mpCreateCardPayment, mpCreatePreference, mpCreateYapePayment, mpCreateYapeToken, mpGetPaymentStatus, mpLinkAmount, MpYapeError, rejectionReasonText, yapeRejectionText, type MpPayment, type MpYapePayment } from "../../lib/mercadopago-client";
import { mapBotProduct, productRelations } from "../../lib/product";
import { symbolFor } from "../../lib/currency";
import { normalizeEmail } from "../../lib/email";
import { isValidStoreSlug, storeSlugProblem } from "../../lib/slug";
import { getEntitlements } from "../billing/entitlements";
import { zonedDayBoundary } from "../dashboard/dashboard.service";
import { gateNewLead } from "../billing/billing.service";
import { socketService, SOCKET_EVENTS } from "../../lib/socket";
import { normalizePhone, loadOrCreateConversation, notifyOwner, recordMessage, sendHumanReply, getConversationRuntime, saveState, type ConversationState } from "../agent/conversation.service";
import { checkManualSendGate } from "../agent/manual-send-gate";
import { sendDigitalDeliveryEmail, EmailDeliveryError } from "../agent/email-delivery";
import { runDeliveryActionsForReceipt, storeDeliveryModeOk } from "../agent/delivery-action";
import { closeWebCart, scheduleWebCartRecovery } from "./store-recovery.service";
import { consumeStoreLink, isMaskedEmail, linkPrice, linkState, maskEmail, realPhoneDigits, resolveCheckoutLink, type LinkDiscount } from "./store-links.service";
import { handleExternalPaymentApproved } from "../agent/agent.service";
import { loadWhatsappSender, sendMedia } from "../agent/outbound";
import { companyHasLines, getLine, lineCanSend, listLines } from "../whatsapp-lines/lines.core";
import { isConnectedStatus } from "../whatsapp-lines/lines.service";
import { smsTools } from "../../lib/smstools-client";
import { buildBotConfig } from "../bot/bot.service";
import { readReceiptImage } from "../agent/receipt-vision";
import { claimPayment, matchPayments, updatePaymentStatus } from "../public-payments/public-payments.service";
import type { AiSettings } from "../../lib/ai-providers";
import { reportStorePurchase, storePixelId, type StoreWebClient } from "../meta-capi/meta-capi.service";
import { linkVisitorToCustomer } from "./store-visitor.service";
import { rebuildSongIndex, cleanSongQuery, sanitizeSongSearch, searchStoreSongs, songIndexStatus, songSearchMetrics, songSearchOf, type SongSearchConfig } from "./store-song-search";
import { journeyRows, journeyToMeta, recordServerEvent, storeAdFunnel, visitorContext, type JourneyEventInput } from "./store-journey.service";
import { signDownloadToken } from "../../lib/jwt";
import {
  cancelOrderEmails,
  emailRemindersOf,
  queueOrderConfirmationEmail,
  sanitizeEmailReminders,
  scheduleAbandonedCheckout,
  schedulePostPurchase,
  type EmailReminders,
} from "./storefront-email.service";
import {
  announcementOf,
  computeCombo,
  computePhysicalCombo,
  deepMergeJson,
  DEFAULT_GUARANTEE,
  DEFAULT_SAMPLE,
  distributeTotal,
  fillPrice,
  guaranteeOf,
  salesSettingsOf,
  sanitizeAnnouncement,
  sanitizeLanding,
  sanitizeSalesSettings,
  sanitizeVolumePricing,
  videoEmbedUrl,
  volumePricingOf,
  type LandingOverride,
  type PhysicalComboResult,
  type PricedItem,
  type VolumePricing,
} from "./storefront-sales";
import {
  buyerPhoneDigits,
  CONFIRM_VARIABLES,
  DEFAULT_CONFIRM_MESSAGE,
  defaultDialPrefix,
  deliveryBlockedReason,
  DELIVERY_LABELS,
  isSimplePhysicalProduct,
  physicalSettingsOf,
  publicDeliveryOptions,
  resolveVariantChoice,
  sanitizePhysicalSettings,
  storeKindOf,
  storeVariantsOf,
  webOrderAmounts,
  type StoreKind,
  type VariantChoice,
  type WebChargeContext,
} from "./storefront-physical";
import { loadShippingConfig } from "../shipping/shipping.service";
import { enabledDeliveryTypes, normalizeShippingConfig, parseDeliveryType, shippingOn, type ShippingConfig } from "../shipping/shipping-config";
import { courierLabel, searchAgencies } from "../shipping/agency-search";
import { resolveOrderShipping, type OrderShippingErrorCode } from "../shipping/order-shipping-resolver";
import { PURCHASED_STORE_ORDER, createOrderForStoreOrder, shippingSnapshotOf, storeOrderLinesOf, type StoreShippingSnapshot } from "./storefront-order.service";
import { companyTracksStock } from "../orders/orders.service";
import { autoGroupAddForProducts } from "../whatsapp-groups/whatsapp-groups.service";
import { applyOrderPayment, moneyOf } from "../orders/order-money";
import { releasedPickupKey, renderNoticeTemplate } from "../orders/order-notify.service";

// ---------------------------------------------------------------------------
// Portada: tipos de la configuración (JSON) y valores por defecto
// ---------------------------------------------------------------------------

export type HeroSlideStyle = "ambiente" | "tarjeta" | "poster";
export const HERO_STYLES: HeroSlideStyle[] = ["ambiente", "tarjeta", "poster"];
export type HeroSlide = {
  productId: string;
  kicker: string;
  headline: string;
  sub: string;
  imageUrl: string | null;
  bg: string | null;
  /** Estilo del slide (ambiente | tarjeta | poster). */
  style?: HeroSlideStyle;
  /** Parte del titular que va en color de acento (debe aparecer dentro del titular). */
  highlight?: string;
  /** Hasta 3 frases cortas (chips en "ambiente", lista ✓ en "tarjeta"). */
  bullets?: string[];
  /** Prueba social, ej. "+2,300 compras". */
  socialProof?: string;
  /** Color de acento del banner (resaltado, badges) y color del botón. */
  accentColor?: string | null;
  ctaColor?: string | null;
  ctaLabel?: string;
};
export type TrustItem = { title: string; sub: string; icon?: string | null };
export type StoreFaq = { question: string; answer: string };

export type StoreMediaType = "IMAGE" | "VIDEO" | "PDF" | "OTHER";
export type StoreMediaItem = { url: string; type: StoreMediaType; title?: string | null; description?: string | null; cta?: boolean | null; ctaLabel?: string | null };

/** Resuelve spintax de forma fija (primera opción de cada {a|b|c}) y colapsa espacios: texto estable para la tienda. */
export function firstSpintax(text: string | null | undefined): string {
  let t = String(text ?? "");
  for (let i = 0; i < 5 && /\{[^{}]*\|[^{}]*\}/.test(t); i++) t = t.replace(/\{([^{}]*)\}/g, (_m, body: string) => body.split("|")[0] ?? "");
  return t.replace(/\s+/g, " ").trim();
}
export type ProductOverride = {
  imageUrl?: string | null;
  /** Compatibilidad: una sola categoría (se lee como [category]). */
  category?: string | null;
  /** Varias categorías tipo etiquetas (hasta 6). */
  categories?: string[] | null;
  shortDescription?: string | null;
  sortOrder?: number | null;
  /** Recursos de muestra en la ficha (PDF, video, imágenes); opt-in. */
  media?: StoreMediaItem[] | null;
  /** Imágenes del producto que la tienda NO muestra (solo tienda; el producto no cambia). */
  hiddenImages?: string[] | null;
  /** Landing de ventas de la ficha (hero, cifras, dolor, muestra, testimonios, order bump, garantía). */
  landing?: LandingOverride | null;
  /** Buscador «¿Está tu canción?» sobre la carpeta de Drive de la entrega (apagado por defecto). */
  songSearch?: SongSearchConfig | null;
};
export type ProductOverrides = Record<string, ProductOverride>;

const MEDIA_TYPES: StoreMediaType[] = ["IMAGE", "VIDEO", "PDF", "OTHER"];

/** Categorías efectivas de un producto en la tienda: override (lista o única) o la del producto. */
function categoriesOf(ov: ProductOverride | undefined, productCategory: string | null | undefined): string[] {
  const raw = ov?.categories?.length ? ov.categories : ov?.category ? [ov.category] : productCategory ? [productCategory] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of raw) {
    const t = String(c ?? "").trim();
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, 6);
}

function mediaOf(ov: ProductOverride | undefined): StoreMediaItem[] {
  return (ov?.media ?? []).filter((m) => m && typeof m.url === "string" && MEDIA_TYPES.includes(m.type)).slice(0, 12);
}

function overridesOf(cfg: { productOverrides?: unknown }): ProductOverrides {
  const v = cfg.productOverrides;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as ProductOverrides) : {};
}

/** Imagen de portada efectiva en la tienda: override o primera imagen de presentación. */
function hiddenOf(ov?: ProductOverride): Set<string> {
  return new Set((ov?.hiddenImages ?? []).filter((u) => typeof u === "string"));
}

/** Imágenes de presentación visibles en la tienda (sin las ocultas). */
function visibleImagesOf(p: { files: { type: string; showInPresentation: boolean; url: string }[] }, ov?: ProductOverride): string[] {
  const hidden = hiddenOf(ov);
  return p.files.filter((f) => f.type === "IMAGE" && f.showInPresentation && !hidden.has(f.url)).map((f) => f.url);
}

function storeImageOf(p: { files: { type: string; showInPresentation: boolean; url: string }[] }, ov?: ProductOverride): string | null {
  const hidden = hiddenOf(ov);
  if (ov?.imageUrl && !hidden.has(ov.imageUrl)) return ov.imageUrl;
  return visibleImagesOf(p, ov)[0] ?? null;
}

export const DEFAULT_TRUST_ITEMS: TrustItem[] = [
  { icon: "⚡", title: "Entrega inmediata", sub: "El acceso llega a tu correo al confirmar el pago" },
  { icon: "◎", title: "Yape, Plin o tarjeta", sub: "Pago seguro y validación automática" },
  { icon: "✆", title: "Soporte por WhatsApp", sub: "Te ayudamos antes y después de comprar" },
];

/** Textos de confianza por defecto de una tienda física (según lo que el negocio ofrece hoy). */
function physicalTrustItems(entregas: { label: string }[], canPayOnline: boolean): TrustItem[] {
  const formas = entregas.map((e) => e.label.toLowerCase());
  return [
    { icon: "🚚", title: "Recibe tu pedido", sub: formas.length ? `${formas.join(", ").replace(/^./, (c) => c.toUpperCase())}` : "Coordinamos la entrega contigo" },
    canPayOnline
      ? { icon: "◎", title: "Yape, Plin o tarjeta", sub: "Pago seguro y validación automática" }
      : { icon: "◎", title: "Pago contra entrega", sub: "Pagas cuando recibes tu pedido" },
    { icon: "✆", title: "Soporte por WhatsApp", sub: "Te ayudamos antes y después de comprar" },
  ];
}
const PHYSICAL_GUARANTEE_TEXT = "Si el producto no es lo que prometimos, te devolvemos tu dinero.";

function jsonArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** -% entre precio de lista (regular) y precio efectivo; null si no hay descuento real. */
function discountPct(price: string | null | undefined, regular: string | null | undefined): number | null {
  const p = parsePrice(price);
  const r = parsePrice(regular);
  if (p <= 0 || r <= p) return null;
  return Math.round((1 - p / r) * 100);
}

// ---------------------------------------------------------------------------
// URL y resolución
// ---------------------------------------------------------------------------

export { storeUrl } from "./storefront-url";
import { storeOrderUrl, storeUrl } from "./storefront-url";

type StoreCompany = {
  id: string;
  name: string;
  slug: string;
  currency: string;
  timezone: string;
  isActive: boolean;
  vertical: string;
};

/** Empresa + config de tienda por slug. Lanza 404 si no existe o no está activa. */
async function resolveStore(slug: string) {
  const s = slug.trim().toLowerCase();
  if (!isValidStoreSlug(s)) throw new AppError("Tienda no encontrada", 404);
  const company = await prisma.company.findUnique({
    where: { slug: s },
    select: { id: true, name: true, slug: true, currency: true, timezone: true, isActive: true, vertical: true },
  });
  if (!company || !company.isActive) throw new AppError("Tienda no encontrada", 404);
  const cfg = await prisma.storefrontConfig.findUnique({ where: { companyId: company.id } });
  if (!cfg || !cfg.enabled) throw new AppError("Tienda no encontrada", 404);
  const ent = await getEntitlements(company.id);
  if (ent.blocked || !(ent.legacy || ent.modules.includes("STOREFRONT"))) {
    throw new AppError("Tienda no disponible", 404);
  }
  // El tipo de tienda lo decide el servidor: física solo en el rubro comercial y con la opción activada.
  const kind: StoreKind = storeKindOf(company.vertical, cfg.physical);
  return { company: company as StoreCompany, cfg, ent, kind };
}

/**
 * Hosts fijos de la plataforma bajo el dominio base. Con un site `*.<dominio>`
 * en on_demand, Caddy agrupa bajo esa política a los subdominios sin opciones
 * `tls` propias (api, www) y consulta el `ask` también para ellos: si se
 * rechazan, su TLS se cae. Siempre se aprueban.
 */
const PLATFORM_HOSTS = new Set(["api", "www", "app"]);

/** Caddy on_demand_tls `ask`: 200 si el host es una tienda activa o un host fijo de la plataforma. Cache 60 s. */
const tlsAskCache = new Map<string, { ok: boolean; ts: number }>();
export async function tlsAsk(domain: string): Promise<boolean> {
  const host = domain.trim().toLowerCase();
  if (!env.STORE_DOMAIN) return false;
  if (host === env.STORE_DOMAIN) return true;
  if (!host.endsWith(`.${env.STORE_DOMAIN}`)) return false;
  const slug = host.slice(0, -(env.STORE_DOMAIN.length + 1));
  if (PLATFORM_HOSTS.has(slug)) return true;
  if (!isValidStoreSlug(slug)) return false;
  const hit = tlsAskCache.get(host);
  if (hit && Date.now() - hit.ts < 60_000) return hit.ok;
  let ok = false;
  try {
    await resolveStore(slug);
    ok = true;
  } catch {
    ok = false;
  }
  tlsAskCache.set(host, { ok, ts: Date.now() });
  return ok;
}

// ---------------------------------------------------------------------------
// Catálogo público
// ---------------------------------------------------------------------------

/**
 * Productos elegibles. Tienda digital: digitales, activos, en catálogo, entrega fija y
 * con correo. Tienda física: físicos, activos, en catálogo y con precio simple (los de
 * precio por plan o con opciones que cambian el precio quedan fuera).
 */
export async function eligibleProducts(companyId: string, productIds: string[], kind: StoreKind = "DIGITAL") {
  if (kind === "PHYSICAL") {
    const physical = await prisma.product.findMany({
      where: { companyId, active: true, showInCatalog: true, productType: "PHYSICAL", ...(productIds.length ? { id: { in: productIds } } : {}) },
      include: productRelations,
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
    return physical.filter(isSimplePhysicalProduct);
  }
  const rows = await prisma.product.findMany({
    where: {
      companyId,
      active: true,
      showInCatalog: true,
      productType: "DIGITAL",
      ...(productIds.length ? { id: { in: productIds } } : {}),
      digitalDelivery: { is: { emailEnabled: true } },
    },
    include: productRelations,
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  // Entrega que la tienda puede cumplir por correo: mensaje fijo o «Generar por API».
  return rows.filter((p) => storeDeliveryModeOk(p.digitalDelivery));
}

/** Métodos de pago disponibles en la tienda (MP y/o Yape-Plin manual). */
async function storePaymentOptions(companyId: string, cfg: { manualPaymentsEnabled: boolean; salesSettings?: unknown }, ent: { legacy: boolean; modules: string[] }) {
  const pc = await prisma.paymentConfig.findUnique({
    where: { companyId },
    include: { methods: { orderBy: { sortOrder: "asc" } } },
  });
  const mpModule = ent.legacy || ent.modules.includes("MERCADOPAGO");
  const mercadoPago = Boolean(mpModule && pc?.mpEnabled && pc.mpAccessToken && pc.mpStoreEnabled);
  const manual =
    pc?.enabled && cfg.manualPaymentsEnabled
      ? pc.methods.map((m) => ({ method: m.method, number: m.number, holder: m.holder }))
      : [];
  // Recargo de Mercado Pago que paga el COMPRADOR (solo si el negocio lo traslada): la tienda
  // lo muestra antes de redirigir para que el monto del link no sorprenda.
  const mpRecargo =
    mercadoPago && pc && pc.mpFeeMode === "CUSTOMER"
      ? { percent: Number(pc.mpFeePercent), fixed: Number(pc.mpFeeFixed), igv: pc.mpFeeIgv }
      : null;
  // Yape con aprobación: usa la misma cuenta de Mercado Pago y además su clave pública.
  const sales = salesSettingsOf(cfg.salesSettings);
  const yapeMp = Boolean(mercadoPago && pc?.mpPublicKey && sales.yapeMercadoPago);
  // Tarjeta dentro del formulario: misma cuenta y misma clave pública.
  const cardMp = Boolean(mercadoPago && pc?.mpPublicKey && sales.cardInForm);
  const cuotasMax = cardMp && sales.cardInstallments ? sales.cardInstallmentsMax : 1;
  return { mercadoPago, manual, mpRecargo, pc, yapeMp, cardMp, cuotasMax, cuotasEnFicha: cardMp && sales.cardInstallments && sales.cardInstallmentsTeaser, pedirDocumento: cardMp && sales.cardAskDocument };
}

const isYapeMethod = (m: { method: string }) => /yape/i.test(m.method);
/** Solo Yape: un método combinado («Yape / Plin») también recibe Plin y otras billeteras. */
const isYapeOnly = (m: { method: string }) => isYapeMethod(m) && !/plin/i.test(m.method);

/**
 * Métodos de pago que ve el comprador. Con «Yape con aprobación» encendido quedan tres
 * opciones: Yape (código de aprobación), «Plin u otra billetera» (al número) y tarjeta.
 * En `manual` va todo número que reciba Plin u otra billetera, incluido un método
 * combinado «Yape / Plin»; un número que es solo de Yape sale de la lista. Todo lo que
 * recibe Yape queda además en `manualRespaldo`, por si Mercado Pago no responde. Puro.
 */
export function publicPaymentMethods(pay: { mercadoPago: boolean; manual: { method: string; number: string; holder: string }[]; yapeMp: boolean }) {
  if (!pay.yapeMp) return { mercadoPago: pay.mercadoPago, manual: pay.manual, yapeMp: false, manualRespaldo: [] as typeof pay.manual };
  return { mercadoPago: pay.mercadoPago, manual: pay.manual.filter((m) => !isYapeOnly(m)), yapeMp: true, manualRespaldo: pay.manual.filter(isYapeOnly) };
}

export async function getPublicStore(slug: string) {
  const { company, cfg, ent, kind } = await resolveStore(slug);
  const symbol = symbolFor(company.currency);
  const isPhysical = kind === "PHYSICAL";
  const physical = physicalSettingsOf(cfg.physical);
  const products = await eligibleProducts(company.id, cfg.productIds, kind);
  const [pay, metaPixelId, shipCfg, tracksStock] = await Promise.all([
    storePaymentOptions(company.id, cfg, ent),
    storePixelId(company.id),
    isPhysical ? loadShippingConfig(company.id) : null,
    isPhysical ? companyTracksStock(company.id) : false,
  ]);
  const canPayOnline = pay.mercadoPago || pay.manual.length > 0;
  // Entrega y cobro que ofrece la web: salen de Empresa → Envíos, la tienda no tiene reglas propias.
  const entregas = isPhysical
    ? publicDeliveryOptions(shipCfg, { paymentMode: pay.pc?.paymentMode, codEnabled: physical.codEnabled, canPayOnline, symbol })
    : [];
  const overrides = overridesOf(cfg);
  const mapped = products
    .map((p, idx) => {
      const ov = overrides[p.id];
      const b = mapBotProduct(p, { currencySymbol: symbol, timezone: company.timezone });
      const cover = storeImageOf(p, ov);
      const images = [
        ...(cover ? [{ url: cover, description: "" }] : []),
        ...visibleImagesOf(p, ov).filter((u) => u !== cover).map((u) => ({ url: u, description: "" })),
      ];
      const categories = categoriesOf(ov, b.category);
      return {
        p,
        b,
        ov,
        images,
        categories,
        category: categories[0] ?? null,
        // Título/descripción solo si el dueño los puso (sin ellos, la tienda muestra solo el archivo).
        recursos: mediaOf(ov).map((m) => ({
          type: m.type,
          url: m.url,
          title: (m.title ?? "").trim() || null,
          description: (m.description ?? "").trim() || null,
          cta: m.cta === true,
          ctaLabel: (m.ctaLabel ?? "").trim() || null,
        })),
        shortDescription: (ov?.shortDescription ?? "").trim() || b.shortDescription,
        order: typeof ov?.sortOrder === "number" ? ov.sortOrder : 1000 + idx,
      };
    })
    .sort((a, b2) => a.order - b2.order);
  const byId = new Map(mapped.map((x) => [x.p.id, x]));
  const slides = jsonArray<HeroSlide>(cfg.heroSlides)
    .filter((sl) => sl && typeof sl.productId === "string" && byId.has(sl.productId))
    .slice(0, 5)
    .map((sl) => {
      const { p, b, images, shortDescription } = byId.get(sl.productId)!;
      return {
        productId: p.id,
        productSlug: b.slug,
        kicker: (sl.kicker ?? "").trim(),
        headline: (sl.headline ?? "").trim() || p.name,
        sub: (sl.sub ?? "").trim() || shortDescription,
        imageUrl: sl.imageUrl || images[0]?.url || null,
        bg: sl.bg || null,
        style: HERO_STYLES.includes(sl.style as HeroSlideStyle) ? (sl.style as HeroSlideStyle) : "ambiente",
        highlight: (sl.highlight ?? "").trim(),
        bullets: (sl.bullets ?? []).map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 3),
        socialProof: (sl.socialProof ?? "").trim(),
        accentColor: sl.accentColor || null,
        ctaColor: sl.ctaColor || null,
        ctaLabel: (sl.ctaLabel ?? "").trim() || "Comprar ahora",
        priceText: b.priceText ?? b.price,
        regularPriceText: b.regularPriceText,
        discountPct: discountPct(b.price, b.regularPrice),
        // Urgencia real: solo si el producto tiene oferta con fecha de fin.
        offerEndsAt: b.offerEndsAt ? b.offerEndsAt.toISOString() : null,
      };
    });
  const categorias = Array.from(new Set(mapped.flatMap((x) => x.categories)));
  const ventas = salesSettingsOf(cfg.salesSettings);
  const combos = volumePricingOf(cfg.volumePricing);
  const anuncio = announcementOf(cfg.announcement);
  // Countdown de la barra: "offer" = la oferta con fin más próxima entre los productos visibles.
  const nearestOffer = mapped
    .map((x) => x.b.offerEndsAt)
    .filter((d): d is Date => Boolean(d && d.getTime() > Date.now()))
    .sort((a, b2) => a.getTime() - b2.getTime())[0];
  const anuncioEndsAt = anuncio.countdown === "offer" ? (nearestOffer ? nearestOffer.toISOString() : null) : anuncio.countdown === "none" ? null : new Date(anuncio.countdown).toISOString();
  const bundlePriceText = combos.allBundle.price !== null ? `${symbol} ${combos.allBundle.price.toFixed(2)}` : "";
  const trust = jsonArray<TrustItem>(cfg.trustItems).length
    ? jsonArray<TrustItem>(cfg.trustItems).slice(0, 4)
    : isPhysical
      ? physicalTrustItems(entregas, canPayOnline)
      : DEFAULT_TRUST_ITEMS;
  // El combo «todos los productos» es solo de la tienda digital.
  const allBundleOn = combos.allBundle.enabled && !isPhysical;
  // Combos armados (solo tienda física): se publican los que tienen todos sus productos visibles
  // y de verdad bajan la suma de los precios vigentes; el carrito aplica la misma regla.
  const money = (n: number) => `${symbol} ${n.toFixed(2)}`;
  const combosArmados =
    isPhysical && combos.enabled
      ? combos.bundles
          .filter((bd) => bd.enabled && bd.productIds.every((id) => byId.has(id)))
          .map((bd) => {
            const parts = bd.productIds.map((id) => byId.get(id)!);
            const regular = Number(parts.reduce((acc, x) => acc + parsePrice(x.b.price), 0).toFixed(2));
            return { bd, parts, regular, saving: Number((regular - bd.price).toFixed(2)) };
          })
          .filter((x) => x.saving > 0)
          .map(({ bd, parts, regular, saving }) => ({
            id: bd.id,
            name: bd.name,
            price: bd.price,
            priceText: money(bd.price),
            regularPrice: regular,
            regularPriceText: money(regular),
            ahorro: saving,
            ahorroText: money(saving),
            agotado: tracksStock && parts.some((x) => typeof x.p.stock === "number" && x.p.stock <= 0),
            productos: parts.map((x) => ({ id: x.p.id, slug: x.b.slug, name: x.p.name, imageUrl: x.images[0]?.url ?? null })),
          }))
      : [];
  const guaranteeText = (text: string) => (isPhysical && text === DEFAULT_GUARANTEE.text ? PHYSICAL_GUARANTEE_TEXT : text);
  return {
    kind,
    // Prefijo del país de la tienda para el campo de WhatsApp (null = el comprador elige).
    prefijoTelefono: defaultDialPrefix(company.currency),
    envio: isPhysical ? { tipos: entregas, maxPorProducto: physical.maxQtyPerItem, prefijoTelefono: defaultDialPrefix(company.currency) } : null,
    // Yape con aprobación solo existe en el checkout digital: la tienda física conserva su Yape al número.
    pagos: {
      ...publicPaymentMethods({ ...pay, yapeMp: pay.yapeMp && !isPhysical }),
      mpRecargo: pay.mpRecargo,
      // Tarjeta dentro del formulario (solo tienda digital). La clave pública no es secreta:
      // el navegador la necesita para cambiar la tarjeta por un token en Mercado Pago.
      ...(pay.cardMp && !isPhysical
        ? { tarjeta: { publicKey: pay.pc!.mpPublicKey!, cuotasMax: pay.cuotasMax, cuotasEnFicha: pay.cuotasEnFicha, pedirDocumento: pay.pedirDocumento } }
        : {}),
      // Script de seguridad de Mercado Pago (identificador del dispositivo) en el checkout.
      dispositivo: !isPhysical && (pay.yapeMp || pay.cardMp),
    },
    portada: { slides, autoplay: cfg.carouselAutoplay, intervalSec: cfg.carouselIntervalSec },
    anuncio: anuncio.enabled && anuncio.text ? { text: anuncio.text, endsAt: anuncioEndsAt && new Date(anuncioEndsAt).getTime() > Date.now() ? anuncioEndsAt : null } : null,
    combos: combos.enabled && (combos.tiers.length || allBundleOn || combosArmados.length)
      ? {
          ...(isPhysical ? { bundles: combosArmados } : {}),
          tiers: combos.tiers,
          allBundle: allBundleOn ? { price: combos.allBundle.price as number, priceText: bundlePriceText, label: combos.allBundle.label, total: mapped.length } : null,
          seccion: allBundleOn
            ? {
                kicker: ventas.comboSection.kicker,
                headline: fillPrice(ventas.comboSection.headline, bundlePriceText),
                sub: fillPrice(ventas.comboSection.sub, bundlePriceText),
                ctaLabel: fillPrice(ventas.comboSection.ctaLabel, bundlePriceText),
              }
            : null,
        }
      : null,
    ventas: {
      ctaColor: ventas.ctaColor,
      catalogTitle: ventas.catalogTitle || null,
      guarantee: ventas.guarantee.enabled ? { days: ventas.guarantee.days, title: ventas.guarantee.title.replace(/\{dias\}/g, String(ventas.guarantee.days)), text: guaranteeText(ventas.guarantee.text) } : null,
      cartRecommendations: ventas.cartRecommendations,
      landingBar: ventas.landingBar,
      footer: ventas.footer,
      ctaEffect: ventas.ctaEffect,
    },
    confianza: trust.map((t) => ({ icon: (t.icon ?? "").trim() || null, title: t.title, sub: t.sub })),
    faqs: jsonArray<StoreFaq>(cfg.faqs).slice(0, 10),
    mostrarPrecioAnterior: cfg.showOldPrice,
    footerTagline: cfg.footerTagline || cfg.tagline || null,
    categorias,
    negocio: {
      metaPixelId,
      slug: company.slug,
      name: company.name,
      title: cfg.title || company.name,
      tagline: cfg.tagline || null,
      accentColor: cfg.accentColor || null,
      logoUrl: cfg.logoUrl || null,
      currency: company.currency,
      whatsappNumber: cfg.whatsappNumber ? cfg.whatsappNumber.replace(/\D/g, "") || null : null,
    },
    productos: mapped.map(({ p, b, ov, images, category, categories, recursos, shortDescription }) => {
      // Buscador de la ficha: solo textos y posición; las carpetas excluidas no salen de aquí.
      const ss = !isPhysical && ov?.songSearch?.enabled ? songSearchOf(ov.songSearch) : null;
      const ld = ov?.landing ?? {};
      const priceText = b.priceText ?? b.price;
      // El order bump es solo de la tienda digital.
      const bump = !isPhysical && ld.orderBump && byId.has(ld.orderBump.productId) ? byId.get(ld.orderBump.productId)! : null;
      const tracked = isPhysical && tracksStock && typeof p.stock === "number";
      const video = videoEmbedUrl(ld.videoUrl ?? null);
      const guarantee = ld.guarantee ? guaranteeOf(ld.guarantee, ventas.guarantee) : ventas.guarantee;
      const landing = {
        kicker: (ld.kicker ?? "").trim() || category || "",
        headline: (ld.headline ?? "").trim() || b.name,
        ctaLabel: (ld.ctaLabel ?? "").trim() || "Comprar ahora →",
        video: video ? { kind: video.kind, url: ld.videoUrl as string, embedUrl: video.embedUrl } : null,
        stats: ld.stats ?? [],
        pain: ld.pain && (ld.pain.headline || ld.pain.items.length) ? ld.pain : null,
        includesHeadline: (ld.includesHeadline ?? "").trim() || `Todo esto por ${priceText}`,
        // Cabecera de "Muestra" solo si el dueño escribió algo (sin textos inventados); los recursos se ven igual.
        sample: ld.sample && Object.values(ld.sample).some((v) => typeof v === "string" && v.trim())
          ? { ...DEFAULT_SAMPLE, kicker: "", headline: "", text: "", ...ld.sample }
          : null,
        testimonialsHeadline: (ld.testimonialsHeadline ?? "").trim() || "Lo que dicen otros clientes",
        testimonials: ld.testimonials ?? [],
        orderBump: bump && ld.orderBump
          ? {
              productId: bump.p.id,
              name: bump.p.name,
              price: ld.orderBump.price,
              priceText: `${symbol} ${ld.orderBump.price.toFixed(2)}`,
              regularPriceText: bump.b.priceText ?? bump.b.price,
              title: ld.orderBump.title || `Sí, agrega ${bump.p.name} por solo ${symbol} ${ld.orderBump.price.toFixed(2)}`,
              note: ld.orderBump.note || "Oferta válida solo en este checkout.",
              imageUrl: bump.images[0]?.url ?? null,
            }
          : null,
        guarantee: guarantee.enabled ? { days: guarantee.days, title: guarantee.title.replace(/\{dias\}/g, String(guarantee.days)), text: guaranteeText(guarantee.text) } : null,
      };
      return {
        id: b.id,
        // Tienda física: lo que el comprador elige (talla, color…), stock si el negocio lo controla y tiempo de entrega.
        variantes: isPhysical ? storeVariantsOf(p) : [],
        stock: tracked ? Math.max(0, p.stock as number) : null,
        agotado: tracked && (p.stock as number) <= 0,
        tiempoEntrega: isPhysical ? (p.physicalDelivery?.deliveryTime ?? "").trim() || null : null,
        landing,
        slug: b.slug,
        name: b.name,
        price: b.price,
        priceText: b.priceText,
        regularPrice: b.regularPrice ?? null,
        regularPriceText: b.regularPriceText,
        discountPct: discountPct(b.price, b.regularPrice),
        offerActive: b.offerActive,
        offerEndsText: b.offerEndsText,
        // Para la cuenta regresiva en la tienda (null si no hay oferta vigente con fin).
        offerEndsAt: b.offerEndsAt ? b.offerEndsAt.toISOString() : null,
        shortDescription,
        fullDescription: b.fullDescription,
        category,
        categories,
        recursos,
        buscador: ss ? { titulo: ss.title, placeholder: ss.placeholder, textoConResultado: ss.foundText, textoSinResultado: ss.notFoundText, boton: ss.buttonLabel, posicion: ss.position } : null,
        benefits: b.benefits,
        includes: b.includes,
        bonuses: b.bonuses,
        // FAQ de la ficha: las del producto (menos las ocultas para la tienda) + las propias de la tienda.
        faqs: [
          ...p.faqs.filter((f) => !(ld.faqHiddenIds ?? []).includes(f.id)).map((f) => ({ question: f.question, answer: f.answer })),
          ...(ld.faqExtra ?? []),
        ],
        // Solo imágenes de presentación (nunca los archivos de entrega); la portada de la tienda primero.
        images,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Previews al compartir (Open Graph) — HTML mínimo para los bots de WhatsApp/Meta
// ---------------------------------------------------------------------------

function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

/** Slug de tienda a partir del host (subdominio) o del path (/tienda/<slug>/...). */
export function storeSlugFromHostOrPath(host: string, path: string): { slug: string; rest: string } | null {
  const h = host.trim().toLowerCase().split(":")[0];
  if (env.STORE_DOMAIN && h.endsWith(`.${env.STORE_DOMAIN}`)) {
    const slug = h.slice(0, -(env.STORE_DOMAIN.length + 1));
    if (!PLATFORM_HOSTS.has(slug) && isValidStoreSlug(slug)) return { slug, rest: path };
  }
  const m = /^\/tienda\/([a-z0-9-]+)(\/.*)?$/i.exec(path);
  if (m) return { slug: m[1].toLowerCase(), rest: m[2] ?? "/" };
  return null;
}

/**
 * HTML con etiquetas Open Graph para la tienda o un producto (`/p/<slug>`), con
 * redirección inmediata a la misma URL para humanos. Caddy enruta aquí solo a los
 * bots (User-Agent de WhatsApp, Facebook, Telegram, etc.); sin esa regla la tienda
 * funciona igual, solo no hay preview al compartir el link.
 */
export async function getStoreOgHtml(host: string, path: string): Promise<string | null> {
  const target = storeSlugFromHostOrPath(host, path);
  if (!target) return null;
  let resolved;
  try {
    resolved = await resolveStore(target.slug);
  } catch {
    return null;
  }
  const { company, cfg, kind } = resolved;
  const base = storeUrl(company.slug);
  const symbol = symbolFor(company.currency);
  const title0 = cfg.title || company.name;

  let title = title0;
  let description = cfg.tagline || `Tienda online de ${company.name}`;
  const firstSlide = jsonArray<HeroSlide>(cfg.heroSlides)[0];
  let image = firstSlide?.imageUrl || cfg.logoUrl || "";
  let url = base;

  const pm = /^\/p\/([^/?#]+)/.exec(target.rest || "/");
  if (pm) {
    const key = decodeURIComponent(pm[1]);
    const products = await eligibleProducts(company.id, cfg.productIds, kind);
    const product = products.find((p) => p.slug === key || p.id === key);
    if (product) {
      const b = mapBotProduct(product, { currencySymbol: symbol, timezone: company.timezone });
      title = `${product.name} · ${title0}`;
      const price = b.priceText ?? b.price;
      description = [price ? `${price}` : null, b.shortDescription || b.fullDescription?.slice(0, 160) || null].filter(Boolean).join(" — ");
      const img = storeImageOf(product, overridesOf(cfg)[product.id]);
      if (img) image = img;
      url = `${base}/p/${encodeURIComponent(product.slug)}`;
    }
  }

  const t = escapeHtml(title);
  const d = escapeHtml(description.slice(0, 300));
  const u = escapeHtml(url);
  const img = image ? `<meta property="og:image" content="${escapeHtml(image)}"><meta name="twitter:image" content="${escapeHtml(image)}">` : "";
  return (
    `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${t}</title>` +
    `<meta name="description" content="${d}">` +
    `<meta property="og:type" content="${pm ? "product" : "website"}"><meta property="og:site_name" content="${escapeHtml(title0)}">` +
    `<meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${u}">${img}` +
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}"><meta name="twitter:title" content="${t}"><meta name="twitter:description" content="${d}">` +
    `<meta http-equiv="refresh" content="0;url=${u}"><link rel="canonical" href="${u}"></head>` +
    `<body><a href="${u}">${t}</a></body></html>`
  );
}

// ---------------------------------------------------------------------------
// Checkout (Mercado Pago)
// ---------------------------------------------------------------------------

function parsePrice(v: string | null | undefined): number {
  const n = parseFloat(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** Teléfono sintético estable por comprador sin WhatsApp (ignorado por scheduler/campañas). */
function syntheticPhone(email: string): string {
  return `web:${crypto.createHash("sha256").update(email).digest("hex").slice(0, 12)}`;
}

export type StoreCheckoutMethod = "MERCADOPAGO" | "MANUAL" | "YAPE_MP" | "CARD_MP";

/** Ítem guardado en el pedido. Tienda física: suma lo elegido en la ficha (texto y pares grupo/opción). */
export type StoreOrderItem = { productId: string; name: string; unitPrice: number; qty: number; variant?: string | null; options?: VariantChoice[] };

/** Entrega tal como llega del checkout de la tienda física (sin validar). */
export type StoreDeliveryInput = {
  tipo?: string | null;
  direccion?: string | null;
  referencia?: string | null;
  agenciaId?: string | null;
  agenciaTexto?: string | null;
  courier?: string | null;
  documento?: string | null;
  telefonoRecibe?: string | null;
};

export type StoreCheckoutInput = {
  productId?: string;
  productIds?: string[];
  items?: StoreCartItemInput[] | null;
  name: string;
  email?: string | null;
  phone?: string | null;
  method?: StoreCheckoutMethod;
  /** Yape con aprobación: celular de Yape y código de aprobación de la app. */
  yape?: { phone: string; otp: string } | null;
  /** Eligió «Plin u otra billetera» (al número) en una tienda con Yape con aprobación. */
  wallet?: boolean;
  /** Tarjeta en el formulario: token de Mercado Pago (nunca los datos de la tarjeta), medio, emisor y cuotas. */
  card?: unknown;
  /** Identificador del dispositivo del comprador (script de seguridad de Mercado Pago). */
  deviceId?: unknown;
  coupon?: string | null;
  emailMarketing?: boolean;
  bumpProductId?: string | null;
  entrega?: StoreDeliveryInput | null;
  cobro?: string | null;
  /** Token del link de compra con el que se abrió el checkout. */
  link?: string | null;
  /** Pedido pendiente guardado al escribir el celular (se completa, no se duplica). */
  draftId?: string | null;
  draftToken?: string | null;
  /** Visitante de la tienda (cookie propia): une la compra con su anuncio de origen. */
  visitorId?: string | null;
};

/** Ids de producto de un pedido (carrito o pedido antiguo de un solo producto). */
export function orderProductIds(order: { productId: string; productIds: string[] }): string[] {
  return order.productIds.length ? order.productIds : [order.productId];
}

type EligibleRow = Awaited<ReturnType<typeof eligibleProducts>>[number];

export type CartPricing = {
  items: PricedItem[];
  /** Subtotal de lista del carrito (sin bump). */
  subtotal: number;
  combo: { discount: number; label: string | null; kind: "tier" | "bundle" | null; bundle: boolean; next: { missing: number; discountPct: number } | null; nextBundle: { missing: number; price: number } | null };
  bump: { productId: string; name: string; price: number; regularPrice: number } | null;
  coupon: { couponId: string; code: string; type: string; value: number; discount: number } | null;
  /** Descuento de un link de compra (reemplaza al cupón: no se suman). */
  link: { linkId: string; kind: string; origin: string; productId: string; discount: number } | null;
  /** Total a cobrar (Yape/Plin exacto; MP le suma el recargo aparte). */
  total: number;
};

/**
 * Precio del carrito con todo aplicado, en este orden: tramos por volumen / bundle total
 * (solo sobre los productos del carrito) → order bump (precio especial de la landing del
 * producto principal) → cupón sobre el resultado. Los ítems salen ya repartidos para MP.
 */
async function priceCart(
  company: StoreCompany,
  cfg: { productIds: string[]; productOverrides: unknown; volumePricing: unknown; physical?: unknown },
  input: { productIds: string[]; bumpProductId?: string | null; coupon?: string | null; link?: LinkDiscount | null },
): Promise<CartPricing> {
  const wantedIds = Array.from(new Set(input.productIds));
  if (!wantedIds.length) throw new AppError("Elige al menos un producto", 400);
  const eligible = await eligibleProducts(company.id, cfg.productIds, storeKindOf(company.vertical, cfg.physical));
  const chosen = wantedIds.map((id) => eligible.find((p) => p.id === id)).filter((p): p is EligibleRow => Boolean(p));
  if (chosen.length !== wantedIds.length) throw new AppError(chosen.length ? "Algún producto del carrito ya no está disponible" : "Producto no disponible", 404);
  const symbol = symbolFor(company.currency);
  const listPrice = (p: EligibleRow) => parsePrice(mapBotProduct(p, { currencySymbol: symbol, timezone: company.timezone }).price);
  const items: PricedItem[] = chosen.map((p) => {
    const unitPrice = listPrice(p);
    if (unitPrice <= 0) throw new AppError(`«${p.name}» no tiene un precio válido para compra online`, 409);
    return { productId: p.id, name: p.name, unitPrice, qty: 1 };
  });
  const subtotal = Number(items.reduce((acc, it) => acc + it.unitPrice * it.qty, 0).toFixed(2));
  const combo = computeCombo(items, volumePricingOf(cfg.volumePricing), eligible.map((p) => p.id));
  // Order bump: solo el que declara la landing del producto principal, y si no está ya en el carrito.
  let bump: CartPricing["bump"] = null;
  if (input.bumpProductId && !wantedIds.includes(input.bumpProductId)) {
    const ov = overridesOf(cfg)[chosen[0].id];
    const ob = ov?.landing?.orderBump;
    const bp = ob && ob.productId === input.bumpProductId ? eligible.find((p) => p.id === ob.productId) : null;
    if (!bp || !ob) throw new AppError("Esa oferta adicional ya no está disponible", 404);
    bump = { productId: bp.id, name: bp.name, price: ob.price, regularPrice: listPrice(bp) };
    items.push({ productId: bp.id, name: bp.name, unitPrice: ob.price, qty: 1, bump: true });
  }
  const afterCombo = Number((subtotal - combo.discount + (bump?.price ?? 0)).toFixed(2));
  // Link de compra: descuenta sobre SU producto (precio de lista) y reemplaza al cupón.
  let link: CartPricing["link"] = null;
  const linkItem = input.link ? items.find((it) => it.productId === input.link!.productId && !it.bump) : null;
  if (input.link && linkItem) {
    const d = Math.min(linkPrice(linkItem.unitPrice, input.link.type, input.link.value).discount, Number((afterCombo - 0.01).toFixed(2)));
    if (d > 0) link = { linkId: input.link.linkId, kind: input.link.kind, origin: input.link.origin, productId: input.link.productId, discount: Number(d.toFixed(2)) };
  }
  const coupon = !link && input.coupon?.trim() ? await validateCoupon(company.id, input.coupon, items.map((it) => it.productId), afterCombo) : null;
  const total = Number((afterCombo - (coupon?.discount ?? 0) - (link?.discount ?? 0)).toFixed(2));
  if (total <= 0) throw new AppError("El total del pedido debe ser mayor a 0", 409);
  distributeTotal(items, total);
  return { items, subtotal, combo: { discount: combo.discount, label: combo.label, kind: combo.kind, bundle: combo.bundle, next: combo.next, nextBundle: combo.nextBundle }, bump, coupon, link, total };
}

// ---------------------------------------------------------------------------
// Tienda física: carrito con cantidades y variantes
// ---------------------------------------------------------------------------

/** Línea del carrito tal como llega del navegador. */
export type StoreCartItemInput = { productId: string; qty: number; variante?: Record<string, string> | null };

export type PhysicalCartLine = {
  productId: string;
  name: string;
  qty: number;
  /** Precio de lista por unidad (los descuentos van aparte, no se reparten en las líneas). */
  unitPrice: number;
  variant: VariantChoice[];
  variantLabel: string | null;
};

export type PhysicalCartPricing = {
  lines: PhysicalCartLine[];
  /** Suma de lista de los productos. */
  subtotal: number;
  combo: PhysicalComboResult;
  coupon: CartPricing["coupon"];
  /** Productos con combos, descuento por cantidad y cupón aplicados (sin envío). */
  productsTotal: number;
};

const MAX_CART_LINES = 30;

/**
 * Precio del carrito físico. Valida cada línea contra el catálogo (elegible, variantes,
 * tope por producto y stock si el negocio lo controla), aplica el descuento por cantidad
 * y el cupón sobre los productos; el envío se suma después (webOrderAmounts).
 * `checkVariants: false` solo para previsualizar un cupón desde el carrito.
 */
async function pricePhysicalCart(
  company: StoreCompany,
  cfg: { productIds: string[]; volumePricing: unknown; physical?: unknown },
  input: { items: StoreCartItemInput[]; coupon?: string | null },
  opts: { checkVariants?: boolean } = {},
): Promise<PhysicalCartPricing> {
  if (!input.items.length) throw new AppError("Elige al menos un producto", 400);
  const settings = physicalSettingsOf(cfg.physical);
  const [eligible, tracksStock] = await Promise.all([eligibleProducts(company.id, cfg.productIds, "PHYSICAL"), companyTracksStock(company.id)]);
  const symbol = symbolFor(company.currency);
  const lines: PhysicalCartLine[] = [];
  const qtyByProduct = new Map<string, number>();
  for (const raw of input.items) {
    const p = eligible.find((x) => x.id === raw.productId);
    if (!p) throw new AppError(input.items.length > 1 ? "Algún producto del carrito ya no está disponible" : "Producto no disponible", 404);
    const qty = Math.round(Number(raw.qty));
    if (!Number.isFinite(qty) || qty < 1) throw new AppError(`La cantidad de «${p.name}» no es válida`, 400);
    const unitPrice = parsePrice(mapBotProduct(p, { currencySymbol: symbol, timezone: company.timezone }).price);
    if (unitPrice <= 0) throw new AppError(`«${p.name}» no tiene un precio válido para compra online`, 409);
    let variant: VariantChoice[] = [];
    let variantLabel: string | null = null;
    if (opts.checkVariants !== false) {
      const v = resolveVariantChoice(storeVariantsOf(p), raw.variante);
      if (!v.ok) throw new AppError(`Elige ${v.missing.toLowerCase()} para «${p.name}»`, 400);
      variant = v.choice;
      variantLabel = v.label;
    }
    qtyByProduct.set(p.id, (qtyByProduct.get(p.id) ?? 0) + qty);
    // La misma variante repetida se junta en una sola línea; variantes distintas van aparte.
    const same = lines.find((l) => l.productId === p.id && l.variantLabel === variantLabel);
    if (same) same.qty += qty;
    else lines.push({ productId: p.id, name: p.name, qty, unitPrice, variant, variantLabel });
  }
  if (lines.length > MAX_CART_LINES) throw new AppError("El carrito tiene demasiados productos distintos", 400);
  // Tope y stock se miran por producto (sumando sus variantes): el stock es del producto.
  for (const [productId, qty] of qtyByProduct) {
    const p = eligible.find((x) => x.id === productId) as EligibleRow;
    if (qty > settings.maxQtyPerItem) throw new AppError(`Puedes pedir hasta ${settings.maxQtyPerItem} unidades de «${p.name}»`, 400);
    if (tracksStock && typeof p.stock === "number" && qty > p.stock) {
      throw new AppError(p.stock <= 0 ? `«${p.name}» está agotado` : `Solo quedan ${p.stock} de «${p.name}»`, 409);
    }
  }
  const subtotal = Number(lines.reduce((acc, l) => acc + l.unitPrice * l.qty, 0).toFixed(2));
  // Combos armados y descuento por cantidad. «Todos los productos» es solo de la tienda digital.
  const catalog = new Map(
    eligible.map((p) => [p.id, { name: p.name, unitPrice: parsePrice(mapBotProduct(p, { currencySymbol: symbol, timezone: company.timezone }).price) }]),
  );
  const combo = computePhysicalCombo(
    lines.map((l) => ({ productId: l.productId, name: l.name, unitPrice: l.unitPrice, qty: l.qty })),
    volumePricingOf(cfg.volumePricing),
    catalog,
  );
  const afterCombo = Number((subtotal - combo.discount).toFixed(2));
  // El cupón descuenta sobre los productos, nunca sobre el envío.
  const coupon = input.coupon?.trim() ? await validateCoupon(company.id, input.coupon, Array.from(qtyByProduct.keys()), afterCombo) : null;
  const productsTotal = Number((afterCombo - (coupon?.discount ?? 0)).toFixed(2));
  if (productsTotal <= 0) throw new AppError("El total del pedido debe ser mayor a 0", 409);
  return {
    lines,
    subtotal,
    combo,
    coupon,
    productsTotal,
  };
}

/** Líneas del carrito físico: `items`, o `productIds` como cantidad 1 (carritos y enlaces viejos). */
function cartItemsOf(input: { items?: StoreCartItemInput[] | null; productIds?: string[] | null }): StoreCartItemInput[] {
  if (input.items?.length) return input.items;
  return Array.from(new Set(input.productIds ?? [])).map((productId) => ({ productId, qty: 1 }));
}

/** Entrega y cobro de la web para una tienda física: config de Envíos + lo que la tienda permite. */
async function physicalChargeContext(
  company: StoreCompany,
  cfg: { manualPaymentsEnabled: boolean; physical?: unknown },
  ent: { legacy: boolean; modules: string[] },
): Promise<{ shipCfg: ShippingConfig | null; ctx: WebChargeContext; pay: Awaited<ReturnType<typeof storePaymentOptions>> }> {
  const [pay, shipCfg] = await Promise.all([storePaymentOptions(company.id, cfg, ent), loadShippingConfig(company.id)]);
  const ctx: WebChargeContext = {
    paymentMode: pay.pc?.paymentMode,
    codEnabled: physicalSettingsOf(cfg.physical).codEnabled,
    canPayOnline: pay.mercadoPago || pay.manual.length > 0,
    symbol: symbolFor(company.currency),
  };
  return { shipCfg, ctx, pay };
}

type StoreQuoteInput = {
  productIds?: string[] | null;
  items?: StoreCartItemInput[] | null;
  bumpProductId?: string | null;
  coupon?: string | null;
  /** Token del link de compra (su descuento reemplaza al cupón). */
  link?: string | null;
  /** Tipo de entrega elegido (tienda física). Sin él la cotización llega hasta los productos. */
  entrega?: string | null;
  /** Cómo paga, cuando el negocio deja elegir: 'adelantado' | 'contra_entrega'. */
  cobro?: string | null;
};

/** Cotización de la tienda física: productos, descuentos, envío, total, «pagas ahora» y saldo. */
async function quotePhysicalCart(company: StoreCompany, cfg: Parameters<typeof physicalChargeContext>[1] & Parameters<typeof pricePhysicalCart>[1], ent: { legacy: boolean; modules: string[] }, input: StoreQuoteInput) {
  const [pricing, charge] = await Promise.all([
    pricePhysicalCart(company, cfg, { items: cartItemsOf(input), coupon: input.coupon ?? null }),
    physicalChargeContext(company, cfg, ent),
  ]);
  const { shipCfg, ctx, pay } = charge;
  const money = (n: number) => `${ctx.symbol} ${n.toFixed(2)}`;
  const tipos = publicDeliveryOptions(shipCfg, ctx);
  if (!tipos.length || !shipCfg) throw new AppError("Esta tienda aún no tiene formas de entrega disponibles", 409);
  // Con un solo tipo de entrega no hay nada que elegir; con varios, hasta que el comprador elija
  // la cotización muestra solo los productos.
  const pedido = input.entrega?.trim() ? parseDeliveryType(input.entrega) : null;
  if (input.entrega?.trim() && (!pedido || !tipos.some((t) => t.tipo === pedido))) {
    throw new AppError("Ese tipo de entrega no está disponible en esta tienda", 409);
  }
  const tipo = pedido ?? (tipos.length === 1 ? tipos[0].tipo : null);
  const entrega = tipo ? tipos.find((t) => t.tipo === tipo) ?? null : null;
  const web = tipo ? webOrderAmounts(shipCfg, tipo, input.cobro, ctx, pricing.productsTotal) : null;
  if (web && !web.ok) throw new AppError("Ese tipo de entrega no está disponible en esta tienda", 409);
  const total = web?.ok ? web.amounts.total : pricing.productsTotal;
  const payNow = web?.ok ? web.payNow : null;
  const pc = pay.pc;
  // El recargo de Mercado Pago se calcula sobre lo que se paga ahora (total o adelanto).
  const totalMp =
    payNow && pay.mercadoPago && pc
      ? mpLinkAmount(payNow, { feeMode: pc.mpFeeMode, feePercent: Number(pc.mpFeePercent), feeFixed: Number(pc.mpFeeFixed), feeIgv: pc.mpFeeIgv })
      : payNow;
  return {
    kind: "PHYSICAL" as const,
    lineas: pricing.lines.map((l) => ({
      productId: l.productId,
      name: l.name,
      qty: l.qty,
      variante: l.variantLabel,
      unitPrice: l.unitPrice,
      unitPriceText: money(l.unitPrice),
      lineTotal: Number((l.unitPrice * l.qty).toFixed(2)),
      lineTotalText: money(l.unitPrice * l.qty),
    })),
    subtotal: pricing.subtotal,
    subtotalText: money(pricing.subtotal),
    combo:
      pricing.combo.discount > 0
        ? {
            discount: pricing.combo.discount,
            discountText: money(pricing.combo.discount),
            label: pricing.combo.label,
            kind: pricing.combo.kind,
            bundle: false,
            // Combos armados que entraron (juegos completos) y lo que ahorra cada uno.
            combos: pricing.combo.bundles.map((h) => ({ id: h.id, name: h.name, sets: h.sets, ahorro: h.saving, ahorroText: money(h.saving) })),
          }
        : null,
    siguienteTramo: pricing.combo.next,
    siguienteBundle: null,
    // «Agrega X y llévate el combo»: el combo armado más cercano a completarse.
    siguienteCombo: pricing.combo.nextBundle
      ? {
          id: pricing.combo.nextBundle.id,
          name: pricing.combo.nextBundle.name,
          price: pricing.combo.nextBundle.price,
          priceText: money(pricing.combo.nextBundle.price),
          ahorro: pricing.combo.nextBundle.saving,
          ahorroText: money(pricing.combo.nextBundle.saving),
          faltan: pricing.combo.nextBundle.missing,
        }
      : null,
    bump: null,
    cupon: pricing.coupon ? { code: pricing.coupon.code, discount: pricing.coupon.discount, discountText: money(pricing.coupon.discount) } : null,
    productos: pricing.productsTotal,
    productosText: money(pricing.productsTotal),
    entrega:
      entrega && web?.ok
        ? { tipo: entrega.tipo, label: entrega.label, costo: web.amounts.shipping, costoTexto: entrega.costoTexto, fleteEnDestino: web.amounts.shippingPaidAtDestination }
        : null,
    cobro: web?.ok ? { modo: web.option.modo, cobro: web.option.cobro, texto: web.option.texto } : null,
    total,
    totalText: money(total),
    pagasAhora: payNow,
    pagasAhoraText: payNow === null ? null : money(payNow),
    saldo: web?.ok ? web.balance : null,
    saldoText: web?.ok ? money(web.balance) : null,
    totalMp: totalMp === null ? null : Number(totalMp.toFixed(2)),
    totalMpText: totalMp === null ? null : money(totalMp),
  };
}

/** Público: buscador de agencias del checkout, limitado a las couriers con catálogo que usa el negocio. */
export async function searchStoreAgencies(slug: string, query: string, offset = 0) {
  const { company, kind } = await resolveStore(slug);
  if (kind !== "PHYSICAL") throw new AppError("Tienda no encontrada", 404);
  const shipCfg = await loadShippingConfig(company.id);
  const vacio = { total: 0, results: [], hayMas: false, siguienteOffset: null };
  if (!shippingOn(shipCfg) || !enabledDeliveryTypes(shipCfg).includes("AGENCIA")) return vacio;
  const couriers = shipCfg.types.agencia.couriers as string[];
  if (!couriers.length) return vacio;
  return searchAgencies({ query, couriers, offset, limit: 8 });
}

/** Público: cotización del carrito (combo, bump, cupón, total y total con recargo de MP). */
export async function quoteStoreCart(slug: string, input: StoreQuoteInput) {
  const { company, cfg, ent, kind } = await resolveStore(slug);
  if (kind === "PHYSICAL") return quotePhysicalCart(company, cfg, ent, input);
  // Digital: cantidad 1 por producto; las líneas nuevas se leen como ids.
  const productIds = input.productIds?.length ? input.productIds : (input.items ?? []).map((it) => it.productId);
  const linkRef = await resolveCheckoutLink(company.id, input.link);
  const [pricing, pay] = await Promise.all([priceCart(company, cfg, { productIds, bumpProductId: input.bumpProductId, coupon: input.coupon, link: linkRef?.discount ?? null }), storePaymentOptions(company.id, cfg, ent)]);
  const symbol = symbolFor(company.currency);
  const money = (n: number) => `${symbol} ${n.toFixed(2)}`;
  const pc = pay.pc;
  const totalMp = pay.mercadoPago && pc ? mpLinkAmount(pricing.total, { feeMode: pc.mpFeeMode, feePercent: Number(pc.mpFeePercent), feeFixed: Number(pc.mpFeeFixed), feeIgv: pc.mpFeeIgv }) : pricing.total;
  return {
    subtotal: pricing.subtotal,
    subtotalText: money(pricing.subtotal),
    combo: pricing.combo.discount > 0 ? { discount: pricing.combo.discount, discountText: money(pricing.combo.discount), label: pricing.combo.label, kind: pricing.combo.kind, bundle: pricing.combo.bundle } : null,
    siguienteTramo: pricing.combo.next,
    siguienteBundle: pricing.combo.nextBundle ? { missing: pricing.combo.nextBundle.missing, price: pricing.combo.nextBundle.price, priceText: money(pricing.combo.nextBundle.price) } : null,
    bump: pricing.bump ? { productId: pricing.bump.productId, name: pricing.bump.name, price: pricing.bump.price, priceText: money(pricing.bump.price) } : null,
    cupon: pricing.coupon ? { code: pricing.coupon.code, discount: pricing.coupon.discount, discountText: money(pricing.coupon.discount) } : null,
    link: pricing.link ? { discount: pricing.link.discount, discountText: money(pricing.link.discount) } : null,
    total: pricing.total,
    totalText: money(pricing.total),
    totalMp: Number(totalMp.toFixed(2)),
    totalMpText: money(totalMp),
  };
}

/**
 * Cliente del pedido web: lo crea (pasando por el tope de leads del plan) o actualiza sus
 * datos de contacto. El correo solo se escribe cuando el comprador lo dio.
 */
async function upsertStoreCustomer(
  companyId: string,
  legacy: boolean,
  input: { phone: string; name: string; email: string | null; emailMarketing?: boolean },
) {
  const { phone, name, email } = input;
  const existing = await prisma.customer.findUnique({
    where: { companyId_phone: { companyId, phone } },
    select: { id: true, name: true, email: true },
  });
  if (!legacy && !existing) {
    const allowed = await gateNewLead(companyId, phone);
    if (!allowed) throw new AppError("La tienda no puede recibir compras por el momento", 503);
  }
  const customer = await prisma.customer.upsert({
    where: { companyId_phone: { companyId, phone } },
    update: {
      lastInteractionAt: new Date(),
      ...(email ? { email } : {}),
      ...(existing?.name ? {} : { name }),
    },
    create: {
      companyId,
      phone,
      name,
      ...(email ? { email } : {}),
      status: "activo",
      lastInteractionAt: new Date(),
      metadata: { origin: "storefront", emailMarketing: input.emailMarketing !== false },
    },
    select: { id: true, metadata: true },
  });
  // Consentimiento para promociones por correo (la casilla del checkout). No toca la baja total.
  if (existing && input.emailMarketing !== undefined) {
    const md = (customer.metadata ?? {}) as Record<string, unknown>;
    if (md.emailMarketing !== input.emailMarketing && !md.emailOptOut) {
      await prisma.customer.update({ where: { id: customer.id }, data: { metadata: { ...md, emailMarketing: input.emailMarketing } } }).catch(() => undefined);
    }
  }
  return customer;
}

/** Pedidos contra entrega sin cerrar que un mismo número puede tener abiertos desde la web. */
const MAX_OPEN_COD_ORDERS = 2;

/** Lo que el validador de entrega le dice al comprador (el agente tiene sus propios textos). */
const DELIVERY_ERROR_TEXT: Record<OrderShippingErrorCode, string> = {
  MISSING_TYPE: "Elige cómo quieres recibir tu pedido",
  TYPE_DISABLED: "Ese tipo de entrega no está disponible en esta tienda",
  MISSING_ADDRESS: "Escribe la dirección de entrega",
  MISSING_AGENCY: "Elige la agencia donde recogerás tu pedido",
  AGENCY_INVALID: "Esa agencia ya no está disponible. Elige otra.",
  MISSING_DOCUMENT: "Escribe el DNI de quien recibe el pedido",
  MISSING_PAYMENT_CHOICE: "Elige cómo quieres pagar",
};

/**
 * Checkout de la tienda física. Valida carrito, entrega y cobro contra la configuración
 * de Envíos y guarda en el StoreOrder la foto de lo elegido y de los montos.
 * - Con algo que pagar ahora (total o adelanto): queda PENDIENTE por ese monto y sigue el
 *   cobro de siempre (Mercado Pago o Yape/Plin); el pedido real nace al confirmarse el pago.
 * - Sin nada que pagar ahora (contra entrega): queda CONFIRMADO y el pedido real nace aquí.
 */
async function createPhysicalCheckout(store: Awaited<ReturnType<typeof resolveStore>>, input: StoreCheckoutInput, client?: StoreWebClient | null) {
  const { company, cfg, ent } = store;
  const companyId = company.id;
  const symbol = symbolFor(company.currency);
  const money = (n: number) => `${symbol} ${n.toFixed(2)}`;

  const name = input.name.trim();
  // El WhatsApp es el contacto del pedido: obligatorio, real y con código de país.
  const phoneDigits = buyerPhoneDigits(input.phone, defaultDialPrefix(company.currency));
  if (!phoneDigits) throw new AppError("Escribe tu número de WhatsApp con el código de país", 400);
  const phone = normalizePhone(phoneDigits);
  const rawEmail = (input.email ?? "").trim();
  const email = rawEmail ? normalizeEmail(rawEmail) : null;
  if (rawEmail && !email) throw new AppError("El correo no es válido", 400);

  const wanted = cartItemsOf({ items: input.items, productIds: [...(input.productId ? [input.productId] : []), ...(input.productIds ?? [])] });
  const [pricing, charge] = await Promise.all([
    pricePhysicalCart(company, cfg, { items: wanted, coupon: input.coupon ?? null }),
    physicalChargeContext(company, cfg, ent),
  ]);
  const { shipCfg, ctx, pay } = charge;
  const tipos = publicDeliveryOptions(shipCfg, ctx);
  if (!tipos.length || !shipCfg) throw new AppError("Esta tienda aún no tiene formas de entrega disponibles", 409);

  // Entrega y cobro: los mismos montos que mostró la cotización (webOrderAmounts).
  const e = input.entrega ?? {};
  const tipo = parseDeliveryType(e.tipo) ?? (tipos.length === 1 ? tipos[0].tipo : null);
  if (!tipo) throw new AppError(DELIVERY_ERROR_TEXT.MISSING_TYPE, 400);
  if (!tipos.some((t) => t.tipo === tipo)) throw new AppError(DELIVERY_ERROR_TEXT.TYPE_DISABLED, 409);
  const web = webOrderAmounts(shipCfg, tipo, input.cobro, ctx, pricing.productsTotal, { requireChoice: true });
  if (!web.ok) {
    if (web.code === "MISSING_PAYMENT_CHOICE") throw new AppError(DELIVERY_ERROR_TEXT.MISSING_PAYMENT_CHOICE, 400);
    throw new AppError(DELIVERY_ERROR_TEXT.TYPE_DISABLED, 409);
  }
  const ship = await resolveOrderShipping(
    shipCfg,
    {
      deliveryType: tipo,
      address: e.direccion,
      agencyId: e.agenciaId,
      agencyText: e.agenciaTexto,
      courier: e.courier,
      document: e.documento,
      recipientPhone: e.telefonoRecibe,
      cobro: web.option.cobro,
    },
    { subtotal: pricing.productsTotal, configuredPaymentMode: ctx.paymentMode },
  );
  if (!ship.ok) throw new AppError(DELIVERY_ERROR_TEXT[ship.code], ship.code === "TYPE_DISABLED" ? 409 : 400);

  const amounts = web.amounts;
  const payNow = web.payNow;
  const cod = payNow <= 0;
  const pc = pay.pc;
  const method: StoreCheckoutMethod = input.method ?? (pay.mercadoPago ? "MERCADOPAGO" : "MANUAL");
  if (!cod) {
    if (method === "MERCADOPAGO" && (!pay.mercadoPago || !pc?.mpAccessToken)) {
      throw new AppError("Esta tienda aún no tiene pagos con Mercado Pago habilitados", 409);
    }
    if (method === "MANUAL" && !pay.manual.length) {
      throw new AppError("Esta tienda no acepta pago con Yape/Plin por el momento", 409);
    }
  }
  // Yape/Plin: monto exacto. Mercado Pago: se le suma la comisión según la configuración.
  const linkAmount =
    cod || method === "MANUAL" || !pc
      ? payNow
      : mpLinkAmount(payNow, { feeMode: pc.mpFeeMode, feePercent: Number(pc.mpFeePercent), feeFixed: Number(pc.mpFeeFixed), feeIgv: pc.mpFeeIgv });

  const customer = await upsertStoreCustomer(companyId, ent.legacy, { phone, name, email, emailMarketing: input.emailMarketing });
  // Une al visitante con su ficha: el pedido guarda de qué anuncio llegó.
  client = await linkVisitorToCustomer(companyId, input.visitorId, customer.id, client);

  if (cod) {
    // Freno a pedidos falsos: un mismo número no acumula pedidos contra entrega sin cerrar.
    const open = await prisma.storeOrder.count({
      where: { companyId, customerId: customer.id, status: "CONFIRMADO", order: { is: { status: { notIn: ["ENTREGADO", "CANCELADO"] } } } },
    });
    if (open >= MAX_OPEN_COD_ORDERS) {
      throw new AppError("Ya tienes pedidos pendientes de entrega. Escríbenos por WhatsApp para coordinar uno nuevo.", 409);
    }
  }

  const items: StoreOrderItem[] = pricing.lines.map((l) => ({
    productId: l.productId,
    name: l.name,
    unitPrice: l.unitPrice,
    qty: l.qty,
    ...(l.variantLabel ? { variant: l.variantLabel, options: l.variant } : {}),
  }));
  const productIds = Array.from(new Set(items.map((it) => it.productId)));
  const productName = items.length > 1 ? `${items[0].name} +${items.length - 1} más` : items[0].name;
  const coupon = pricing.coupon;
  const shipping: StoreShippingSnapshot = {
    deliveryType: tipo,
    address: (e.direccion ?? "").trim(),
    reference: (e.referencia ?? "").trim(),
    courier: ship.shipping.courier ?? null,
    agencyId: ship.shipping.agencyId ?? null,
    agencyName: ship.shipping.agencyName ?? null,
    agencyAddress: ship.shipping.agencyAddress ?? null,
    document: ship.shipping.recipientDocument ?? null,
    recipientPhone: ship.shipping.recipientPhone ?? null,
    cobro: web.option.cobro,
    paymentMode: web.paymentMode ?? null,
    amounts,
  };

  const accessToken = crypto.randomBytes(18).toString("base64url");
  const order = await prisma.storeOrder.create({
    data: {
      companyId,
      customerId: customer.id,
      productId: items[0].productId,
      productName,
      items,
      productIds,
      email,
      name,
      phone,
      amount: new Prisma.Decimal(linkAmount.toFixed(2)),
      orderTotal: new Prisma.Decimal(amounts.total.toFixed(2)),
      shipping: shipping as unknown as Prisma.InputJsonValue,
      currency: company.currency,
      status: cod ? "CONFIRMADO" : "PENDIENTE",
      paymentMethod: cod ? "CONTRA_ENTREGA" : method,
      accessToken,
      metadata: {
        kind: "PHYSICAL",
        listPrice: pricing.subtotal,
        feeMode: cod ? null : pc?.mpFeeMode ?? null,
        ...(coupon ? { coupon: { couponId: coupon.couponId, code: coupon.code, discount: coupon.discount } } : {}),
        // Desglose para la página del pedido, el panel y los correos.
        pricing: {
          subtotal: pricing.subtotal,
          combo: pricing.combo.discount > 0 ? { discount: pricing.combo.discount, label: pricing.combo.label, bundle: false } : null,
          bump: null,
          coupon: coupon ? { code: coupon.code, discount: coupon.discount } : null,
          productsTotal: pricing.productsTotal,
          shipping: amounts.shipping,
          total: amounts.total,
          payNow,
          balance: web.balance,
        },
        ...(client ? { web: client } : {}),
      },
    },
  });

  const base = storeUrl(company.slug);
  const thanks = storeOrderUrl(company.slug, order.id, accessToken);
  const common = {
    kind: "PHYSICAL" as const,
    orderId: order.id,
    token: accessToken,
    items,
    descuento: coupon ? { code: coupon.code, amount: coupon.discount } : null,
    total: amounts.total,
    totalText: money(amounts.total),
    saldo: web.balance,
    saldoText: money(web.balance),
  };

  if (cod) {
    let real;
    try {
      real = await createOrderForStoreOrder(order.id);
    } catch (err) {
      await prisma.storeOrder
        .update({ where: { id: order.id }, data: { status: "FALLIDO", failureReason: `Pedido: ${err instanceof Error ? err.message : "error"}` } })
        .catch(() => undefined);
      console.error(`[storefront] pedido contra entrega falló company=${companyId}:`, err instanceof Error ? err.message : err);
      throw new AppError("No se pudo registrar tu pedido. Intenta de nuevo en un momento.", 502);
    }
    void recordPurchaseEvent(order);
    void consumeCoupon(order);
    void announcePhysicalOrder(order.id);
    // Meta CAPI: el pedido contra entrega cuenta como compra al confirmarse (sin
    // comprobante). El pedido real (source WEB) no vuelve a reportarse al cobrarse.
    void reportStorePurchase({
      companyId,
      orderId: order.id,
      email: order.email,
      phone: order.phone && !order.phone.startsWith("web:") ? order.phone : null,
      customerId: order.customerId,
      productIds: orderProductIds(order),
      client: ((order.metadata ?? {}) as { web?: StoreWebClient }).web ?? null,
      value: Number(order.orderTotal ?? 0),
      currency: order.currency,
    }).catch(() => undefined);
    console.log(`[storefront] pedido ${order.id} CONFIRMADO (contra entrega) pedido=${real.orderCode}`);
    return {
      ...common,
      method: "CONTRA_ENTREGA" as const,
      confirmado: true,
      pedido: real.orderCode,
      initPoint: null,
      amount: 0,
      amountText: money(0),
      feeIncluded: false,
      metodos: [] as { method: string; number: string; holder: string }[],
    };
  }

  // Recordatorios por correo si el pago queda a medias (solo si dejó correo; se cancelan al pagar).
  void scheduleAbandonedCheckout(order);
  const pending = { ...common, method, confirmado: false, pedido: null, amount: linkAmount, amountText: money(linkAmount) };

  if (method === "MANUAL") {
    return { ...pending, initPoint: null, feeIncluded: false, metodos: pay.manual };
  }

  let pref;
  try {
    // Un solo ítem por lo que se paga ahora (total o adelanto, con la comisión si aplica):
    // con adelanto no hay forma de repartir el monto entre los productos sin restos.
    pref = await mpCreatePreference(decryptCredential(pc!.mpAccessToken!), {
      title: `${payNow < amounts.total ? "Adelanto de tu pedido" : "Pedido"} en ${company.name}`,
      amount: linkAmount,
      currency: company.currency.toUpperCase(),
      externalReference: JSON.stringify({ storeOrderId: order.id }),
      notificationUrl: `${env.PUBLIC_BASE_URL}/api/webhooks/mercadopago/${companyId}`,
      backUrls: { success: thanks, failure: `${thanks}&r=failure`, pending: `${thanks}&r=pending` },
      autoReturn: base.startsWith("https://"),
    });
  } catch (err) {
    await prisma.storeOrder.update({
      where: { id: order.id },
      data: { status: "FALLIDO", failureReason: `Mercado Pago: ${err instanceof Error ? err.message : "error"}` },
    });
    console.error(`[storefront] MP preference falló company=${companyId}:`, err instanceof Error ? err.message : err);
    throw new AppError("No se pudo iniciar el pago. Intenta de nuevo en un momento.", 502);
  }
  await prisma.storeOrder.update({ where: { id: order.id }, data: { mpPreferenceId: pref.id } });
  return { ...pending, initPoint: pref.init_point, feeIncluded: linkAmount > payNow, metodos: [] as { method: string; number: string; holder: string }[] };
}

export async function createStoreCheckout(slug: string, input: StoreCheckoutInput, client?: StoreWebClient | null) {
  const store = await resolveStore(slug);
  // La tienda física tiene su propio checkout (entrega, cobro y pedido real): nunca pasa
  // por el flujo de entrega digital.
  if (store.kind === "PHYSICAL") return createPhysicalCheckout(store, input, client);
  const { company, cfg, ent } = store;
  const companyId = company.id;
  const method: StoreCheckoutMethod = input.method === "MANUAL" ? "MANUAL" : input.method === "YAPE_MP" ? "YAPE_MP" : input.method === "CARD_MP" ? "CARD_MP" : "MERCADOPAGO";

  const name = input.name.trim();
  // Un número local toma el prefijo del país de la tienda (980742446 → 51980742446).
  const rawDigits = (input.phone ?? "").replace(/\D/g, "");
  const digits = rawDigits ? buyerPhoneDigits(input.phone, defaultDialPrefix(company.currency)) ?? "" : "";
  if (rawDigits && !digits) throw new AppError("El número de WhatsApp no es válido. Escríbelo con el código de país.", 400);
  // Link de compra: atribuye la venta y, si sigue vigente, trae su descuento.
  const linkRef = await resolveCheckoutLink(companyId, input.link);
  // El correo es opcional cuando hay WhatsApp (el acceso llega por ahí). En un link
  // personal el correo se muestra enmascarado: si vuelve así, vale el de la ficha.
  let emailRaw = (input.email ?? "").trim();
  if (isMaskedEmail(emailRaw)) {
    const owner = linkRef?.link.kind === "PERSONAL" && linkRef.link.customerId
      ? await prisma.customer.findFirst({ where: { id: linkRef.link.customerId, companyId }, select: { email: true } })
      : null;
    emailRaw = owner?.email ?? "";
  }
  const email = emailRaw ? normalizeEmail(emailRaw) : null;
  if (emailRaw && !email) throw new AppError("El correo no es válido", 400);
  if (!email && !digits) throw new AppError("Escribe tu WhatsApp o tu correo para enviarte el acceso", 400);

  const pay = await storePaymentOptions(companyId, cfg, ent);
  const pc = pay.pc;
  if (method === "MERCADOPAGO" && (!pay.mercadoPago || !pc?.mpAccessToken)) {
    throw new AppError("Esta tienda aún no tiene pagos con Mercado Pago habilitados", 409);
  }
  const card = method === "CARD_MP" ? cardInput(input.card, pay.cuotasMax) : null;
  if (method === "CARD_MP") {
    if (!pay.cardMp || !pc?.mpAccessToken) throw new AppError("Esta tienda no tiene el pago con tarjeta en el formulario habilitado", 409);
    if (!card) throw new AppError("No pudimos leer los datos de la tarjeta. Revísalos e inténtalo otra vez.", 400);
  }
  const yape = method === "YAPE_MP" ? yapeInput(input.yape) : null;
  if (method === "YAPE_MP") {
    if (!pay.yapeMp || !pc?.mpAccessToken || !pc.mpPublicKey) throw new AppError("Esta tienda no tiene Yape con aprobación habilitado", 409);
    if (!yape) throw new AppError("Escribe tu celular de Yape y el código de aprobación de 6 dígitos.", 400);
  }
  if (method === "MANUAL" && !pay.manual.length) {
    throw new AppError("Esta tienda no acepta pago con Yape/Plin por el momento", 409);
  }

  // Carrito: ids únicos, todos elegibles (digitales: qty 1); combo + order bump + cupón
  // se calculan en priceCart y los ítems salen repartidos (MP no acepta ítems negativos).
  const wantedIds = Array.from(new Set([...(input.productId ? [input.productId] : []), ...(input.productIds ?? [])]));
  const pricing = await priceCart(company, cfg, { productIds: wantedIds, bumpProductId: input.bumpProductId ?? null, coupon: input.coupon ?? null, link: linkRef?.discount ?? null });
  const items: StoreOrderItem[] = pricing.items.map((it) => ({ productId: it.productId, name: it.name, unitPrice: it.unitPrice, qty: it.qty }));
  const product = { id: pricing.items[0].productId, name: pricing.items[0].name };
  const subtotal = pricing.subtotal;
  const coupon = pricing.coupon;
  const productName = items.length > 1 ? `${product.name} +${items.length - 1} más` : product.name;
  const priceNum = pricing.total;
  // Yape/Plin: precio de lista exacto (sin recargo). MP: link con la comisión según config.
  const linkAmount =
    method === "MANUAL" || !pc
      ? priceNum
      : mpLinkAmount(priceNum, {
          feeMode: pc.mpFeeMode,
          feePercent: Number(pc.mpFeePercent),
          feeFixed: Number(pc.mpFeeFixed),
          feeIgv: pc.mpFeeIgv,
        });

  // Cliente: WhatsApp real si lo dio; si no, teléfono sintético estable por email.
  const phone = digits ? normalizePhone(digits) : syntheticPhone(email as string);
  const customer = await upsertStoreCustomer(companyId, ent.legacy, { phone, name, email, emailMarketing: input.emailMarketing });
  // Une al visitante con su ficha: el pedido guarda de qué anuncio llegó.
  client = await linkVisitorToCustomer(companyId, input.visitorId, customer.id, client);

  // Pedido pendiente guardado al escribir el celular: se completa ese mismo (no se duplica).
  const draft = await findCheckoutDraft(companyId, input.draftId, input.draftToken);
  const accessToken = draft?.accessToken ?? crypto.randomBytes(18).toString("base64url");
  const draftMd = (draft?.metadata ?? {}) as Record<string, unknown>;
  const orderData = {
      companyId,
      customerId: customer.id,
      productId: product.id,
      productName,
      items,
      productIds: items.map((it) => it.productId),
      email,
      name,
      phone: digits ? phone : null,
      amount: new Prisma.Decimal(linkAmount.toFixed(2)),
      currency: company.currency,
      // Yape con aprobación se cobra por Mercado Pago: el pedido es de ese medio.
      paymentMethod: method === "YAPE_MP" || method === "CARD_MP" ? "MERCADOPAGO" : method,
      accessToken,
      metadata: {
        ...(method === "YAPE_MP" ? { yapeMp: true } : {}),
        ...(method === "CARD_MP" ? { cardMp: true } : {}),
        // «Plin u otra billetera»: la página de confirmación abre en ese modo (nombre o código de Yape).
        ...(method === "MANUAL" && input.wallet ? { payChoice: "WALLET" } : {}),
        listPrice: subtotal,
        feeMode: pc?.mpFeeMode ?? null,
        ...(coupon ? { coupon: { couponId: coupon.couponId, code: coupon.code, discount: coupon.discount } } : {}),
        ...(linkRef ? { link: { linkId: linkRef.link.id, kind: linkRef.link.kind, origin: linkRef.link.origin, discount: pricing.link?.discount ?? 0 } } : {}),
        // Desglose para la página de gracias, el panel y los correos.
        pricing: {
          subtotal,
          combo: pricing.combo.discount > 0 ? { discount: pricing.combo.discount, label: pricing.combo.label, bundle: pricing.combo.bundle } : null,
          bump: pricing.bump ? { productId: pricing.bump.productId, name: pricing.bump.name, price: pricing.bump.price } : null,
          coupon: coupon ? { code: coupon.code, discount: coupon.discount } : null,
          link: pricing.link ? { discount: pricing.link.discount } : null,
          total: pricing.total,
        },
        ...(client ? { web: client } : {}),
        // Recuperación por WhatsApp: se conserva lo ya enviado al completar el borrador.
        ...(draftMd.recovery ? { recovery: draftMd.recovery } : {}),
        // Intentos fallidos de Yape con aprobación: se conservan al reintentar o pasar al respaldo.
        ...(draftMd.yapeAttempts ? { yapeAttempts: draftMd.yapeAttempts } : {}),
        ...(draftMd.payAttempts ? { payAttempts: draftMd.payAttempts } : {}),
      } as Prisma.InputJsonValue,
      linkId: linkRef?.link.id ?? null,
  };
  const order = draft
    ? await prisma.storeOrder.update({ where: { id: draft.id }, data: orderData })
    : await prisma.storeOrder.create({ data: orderData });

  const base = storeUrl(company.slug);
  const thanks = `${base}/gracias?o=${order.id}&t=${accessToken}`;
  const amountText = `${symbolFor(company.currency)} ${linkAmount.toFixed(2)}`;
  // Recordatorios por correo si el pago queda a medias (se cancelan solos al pagar).
  void scheduleAbandonedCheckout(order);

  if (method === "MANUAL") {
    return {
      orderId: order.id,
      token: accessToken,
      method,
      initPoint: null,
      amount: linkAmount,
      amountText,
      feeIncluded: false,
      metodos: pay.manual,
      items,
      descuento: coupon ? { code: coupon.code, amount: coupon.discount } : pricing.link ? { code: "Oferta del link", amount: pricing.link.discount } : null,
    };
  }

  const deviceId = cleanDeviceId(input.deviceId);
  const chargeOpts: ChargeOpts = {
    accessToken: pc?.mpAccessToken ? decryptCredential(pc.mpAccessToken) : "",
    amount: linkAmount,
    email: email ?? `comprador-${order.id.slice(0, 8)}@${env.STORE_DOMAIN || "flowapp.pe"}`,
    description: productName,
    category: mpCategoryFor(company.vertical),
    deviceId,
    canFallBack: pay.manual.length > 0,
  };

  if (method === "CARD_MP" && card) {
    // Tarjeta dentro del formulario: el navegador ya cambió la tarjeta por un token en Mercado Pago.
    const r = await chargeOrderWithCard(order, card, chargeOpts);
    return {
      orderId: order.id,
      token: accessToken,
      method,
      initPoint: null,
      amount: linkAmount,
      amountText,
      feeIncluded: linkAmount > priceNum,
      metodos: [] as { method: string; number: string; holder: string }[],
      items,
      descuento: coupon ? { code: coupon.code, amount: coupon.discount } : null,
      // El banco pide verificar la compra: la tienda abre su ventana y luego consulta el pago.
      ...(r.estado === "verificar" ? { verificar: { url: r.url, creq: r.creq } } : {}),
    };
  }

  if (method === "YAPE_MP" && yape) {
    // Cobra dentro del formulario. Aprobado: el pedido se entrega aquí mismo. Rechazado o
    // caído: el pedido queda pendiente y el comprador reintenta sobre ese mismo pedido.
    await chargeOrderWithYape(order, yape, { ...chargeOpts, publicKey: pc!.mpPublicKey! });
    return {
      orderId: order.id,
      token: accessToken,
      method,
      initPoint: null,
      amount: linkAmount,
      amountText,
      feeIncluded: linkAmount > priceNum,
      metodos: [] as { method: string; number: string; holder: string }[],
      items,
      descuento: coupon ? { code: coupon.code, amount: coupon.discount } : null,
    };
  }

  const https = base.startsWith("https://");
  let pref;
  try {
    // Varios ítems: cada producto a su precio de lista y, si el negocio traslada la
    // comisión, un ítem extra con el recargo (así el total del link = linkAmount).
    const fee = Number((linkAmount - priceNum).toFixed(2));
    const mpItems = [
      ...items.map((it) => ({ title: it.name, amount: it.unitPrice, quantity: it.qty })),
      ...(fee > 0 ? [{ title: "Comisión de pago", amount: fee, quantity: 1 }] : []),
    ];
    pref = await mpCreatePreference(decryptCredential(pc!.mpAccessToken!), {
      title: productName,
      amount: linkAmount,
      items: mpItems,
      currency: company.currency.toUpperCase(),
      externalReference: JSON.stringify({ storeOrderId: order.id }),
      notificationUrl: `${env.PUBLIC_BASE_URL}/api/webhooks/mercadopago/${companyId}`,
      backUrls: { success: thanks, failure: `${thanks}&r=failure`, pending: `${thanks}&r=pending` },
      autoReturn: https,
    });
  } catch (err) {
    await prisma.storeOrder.update({
      where: { id: order.id },
      data: { status: "FALLIDO", failureReason: `Mercado Pago: ${err instanceof Error ? err.message : "error"}` },
    });
    console.error(`[storefront] MP preference falló company=${companyId}:`, err instanceof Error ? err.message : err);
    throw new AppError("No se pudo iniciar el pago. Intenta de nuevo en un momento.", 502);
  }
  await prisma.storeOrder.update({ where: { id: order.id }, data: { mpPreferenceId: pref.id } });

  return {
    orderId: order.id,
    token: accessToken,
    method,
    initPoint: pref.init_point,
    amount: linkAmount,
    amountText,
    feeIncluded: linkAmount > priceNum,
    metodos: [] as { method: string; number: string; holder: string }[],
    items,
    descuento: coupon ? { code: coupon.code, amount: coupon.discount } : null,
  };
}

/**
 * Público: «¿Está tu canción?». Busca en los nombres de los archivos de Drive del producto.
 * Solo responde si ese producto está en la tienda y tiene el buscador encendido.
 */
export async function searchStoreProductSongs(slug: string, productId: string, input: { q?: unknown; sessionId?: unknown; visitorId?: unknown }) {
  const { company, cfg } = await resolveStore(slug);
  if (!cfg.productIds.includes(productId)) throw new AppError("Producto no encontrado", 404);
  const ov = overridesOf(cfg)[productId];
  if (!ov?.songSearch?.enabled) throw new AppError("Este producto no tiene buscador", 404);
  const query = cleanSongQuery(input.q);
  if (!query) throw new AppError("Escribe al menos 3 letras del artista o del tema.", 400);
  const who = await visitorContext(company.id, typeof input.visitorId === "string" ? input.visitorId : null);
  const sessionId = (typeof input.sessionId === "string" ? input.sessionId.trim().slice(0, 64) : "") || "anon";
  return searchStoreSongs({ companyId: company.id, productId, config: songSearchOf(ov.songSearch), query, sessionId, ...who });
}

/** Panel: estado del índice del buscador de un producto, y «Reindexar ahora». */
export async function songIndexOfProduct(companyId: string, productId: string, rebuild = false) {
  const product = await prisma.product.findFirst({ where: { id: productId, companyId }, select: { id: true } });
  if (!product) throw new AppError("Producto no encontrado", 404);
  return rebuild ? rebuildSongIndex(companyId, productId) : songIndexStatus(productId);
}

/** Celular (9 dígitos, sin código de país) y código de aprobación (6 dígitos) de Yape, ya limpios. Puro. */
export function yapeInput(raw: { phone?: string | null; otp?: string | null } | null | undefined): { phone: string; otp: string } | null {
  let phone = String(raw?.phone ?? "").replace(/\D/g, "");
  if (phone.length === 11 && phone.startsWith("51")) phone = phone.slice(2);
  const otp = String(raw?.otp ?? "").replace(/\D/g, "");
  return /^9\d{8}$/.test(phone) && /^\d{6}$/.test(otp) ? { phone, otp } : null;
}

export type PayAttempt = {
  at: string;
  medio: "yape" | "tarjeta";
  resultado: "datos" | "no_disponible" | "rechazado" | "riesgo";
  paso: "token" | "pago";
  http: number;
  mensaje: string;
  /** `status_detail` de Mercado Pago cuando el pago se creó y fue rechazado. */
  detalle?: string | null;
  pagoId?: string;
  /** ¿El cobro llevó el identificador del dispositivo del comprador? */
  conDispositivo?: boolean;
};

/** Intentos de pago guardados en el pedido (incluye los de antes, cuando solo había Yape). Puro. */
export function payAttemptsOf(metadata: unknown): PayAttempt[] {
  const md = (metadata ?? {}) as { payAttempts?: unknown; yapeAttempts?: unknown };
  const old = Array.isArray(md.yapeAttempts) ? (md.yapeAttempts as PayAttempt[]).map((x) => ({ ...x, medio: "yape" as const })) : [];
  const cur = Array.isArray(md.payAttempts) ? (md.payAttempts as PayAttempt[]) : [];
  return [...old, ...cur].filter((x) => x && typeof x === "object");
}

function attemptReason(x: PayAttempt): string {
  if (x.resultado === "rechazado" || x.resultado === "riesgo") return rejectionReasonText(x.detalle ?? (x.mensaje.split(": ")[1] || null));
  if (x.resultado === "datos") return "Mercado Pago rechazó los datos escritos";
  return x.http === 401 || x.http === 403 ? "las credenciales de Mercado Pago no fueron aceptadas" : "Mercado Pago no respondió";
}

/** Texto del último intento fallido, para el panel y el Copiloto. Puro. */
export function yapeAttemptText(metadata: unknown): string | null {
  const list = payAttemptsOf(metadata);
  const last = list[list.length - 1];
  if (!last) return null;
  const who = last.medio === "tarjeta" ? "Tarjeta" : "Yape";
  return `${who}: ${attemptReason(last)} (${last.paso === "token" ? "al crear el token" : "al crear el pago"}${last.http ? `, HTTP ${last.http}` : ", sin respuesta"}): ${last.mensaje}`;
}

/** Intentos de pago en palabras simples (panel, Copiloto y contexto del agente). Puro. */
export function payAttemptsView(metadata: unknown): { fecha: string; medio: string; resultado: string; motivo: string; detalle: string | null }[] {
  return payAttemptsOf(metadata).map((x) => ({
    fecha: x.at,
    medio: x.medio === "tarjeta" ? "Tarjeta" : "Yape",
    resultado: x.resultado === "riesgo" ? "rechazado por riesgo" : x.resultado === "rechazado" ? "rechazado" : x.resultado === "datos" ? "datos incorrectos" : "sin respuesta",
    motivo: attemptReason(x),
    detalle: x.detalle ?? null,
  }));
}

/** Guarda en el pedido lo que respondió Mercado Pago (últimos 5 intentos). Nunca lanza. */
async function savePayAttempt(orderId: string, attempt: Omit<PayAttempt, "at">): Promise<void> {
  try {
    const row = await prisma.storeOrder.findUnique({ where: { id: orderId }, select: { metadata: true } });
    const md = (row?.metadata ?? {}) as Record<string, unknown>;
    const prev = Array.isArray(md.payAttempts) ? (md.payAttempts as PayAttempt[]) : [];
    const next = [...prev, { at: new Date().toISOString(), ...attempt, mensaje: attempt.mensaje.slice(0, 300) }].slice(-5);
    await prisma.storeOrder.update({ where: { id: orderId }, data: { metadata: { ...md, payAttempts: next } as unknown as Prisma.InputJsonValue } });
  } catch (err) {
    console.warn("[storefront] no se guardó el intento de pago:", err instanceof Error ? err.message : err);
  }
}

/** Códigos que lee la tienda para decidir: reintentar, pasar al pago al número o al checkout de Mercado Pago. */
export const YAPE_REJECTED = "YAPE_REJECTED";
export const YAPE_UNAVAILABLE = "YAPE_UNAVAILABLE";
/** Rechazo por riesgo: no se ofrece reintentar con el mismo medio (reintentar empeora el resultado). */
export const YAPE_RISK = "YAPE_RISK";
export const CARD_REJECTED = "CARD_REJECTED";
export const CARD_UNAVAILABLE = "CARD_UNAVAILABLE";
export const CARD_RISK = "CARD_RISK";

type ChargeOpts = { accessToken: string; amount: number; email: string; description: string; category: string; deviceId?: string | null; canFallBack: boolean };

/** Lo que acompaña a todo cobro: comprador, productos, referencia y dispositivo. */
function chargeCommon(order: StoreOrderRow, opts: ChargeOpts, attemptKey: string) {
  const items = (Array.isArray(order.items) ? (order.items as unknown as StoreOrderItem[]) : []).map((it) => ({ id: it.productId, title: it.name, quantity: it.qty, unitPrice: it.unitPrice }));
  return {
    amount: opts.amount,
    description: opts.description,
    buyer: { name: order.name, email: opts.email, phone: order.phone && !order.phone.startsWith("web:") ? order.phone : null },
    items: items.length ? items : [{ id: order.productId, title: order.productName, quantity: 1, unitPrice: opts.amount }],
    category: opts.category,
    externalReference: JSON.stringify({ storeOrderId: order.id }),
    notificationUrl: `${env.PUBLIC_BASE_URL}/api/webhooks/mercadopago/${order.companyId}`,
    // Un intento = una llave: un doble clic no cobra dos veces; otro código o token es otro intento.
    idempotencyKey: `${order.id}:${attemptKey}`.slice(0, 64),
    deviceId: opts.deviceId ?? null,
  };
}

/**
 * Cobra un pedido con Yape (celular + código de aprobación) por Mercado Pago y, si se
 * aprueba, lo entrega. Rechazo normal: YAPE_REJECTED con el motivo, y el comprador
 * reintenta. Rechazo por riesgo: YAPE_RISK, y la tienda pasa de una al pago al número.
 * Mercado Pago no responde: YAPE_UNAVAILABLE, mismo respaldo. Siempre devuelve el pedido
 * para seguir sobre él.
 */
async function chargeOrderWithYape(order: StoreOrderRow, yape: { phone: string; otp: string }, opts: ChargeOpts & { publicKey: string }): Promise<void> {
  const retry = { orderId: order.id, token: order.accessToken };
  const conDispositivo = Boolean(opts.deviceId);
  let payment: MpYapePayment;
  try {
    const token = await mpCreateYapeToken(opts.publicKey, { phone: yape.phone, otp: yape.otp, requestId: crypto.randomUUID() });
    payment = await mpCreateYapePayment(opts.accessToken, { ...chargeCommon(order, opts, yape.otp), token });
  } catch (err) {
    const kind = err instanceof MpYapeError ? err.kind : "unavailable";
    const step = err instanceof MpYapeError ? err.step : "token";
    const http = err instanceof MpYapeError ? err.httpStatus : 0;
    const detail = err instanceof Error ? err.message : "error";
    console.warn(`[storefront] Yape con aprobación ${kind === "input" ? "rechazó los datos" : "no disponible"} order=${order.id} paso=${step} http=${http}: ${detail}`);
    await savePayAttempt(order.id, { medio: "yape", resultado: kind === "input" ? "datos" : "no_disponible", paso: step, http, mensaje: detail, conDispositivo });
    if (kind === "input") throw new AppError("Revisa tu celular de Yape y el código de aprobación. Genera un código nuevo en tu app e inténtalo otra vez.", 400, { code: YAPE_REJECTED, details: retry });
    throw new AppError(opts.canFallBack ? "Yape no está respondiendo en este momento. Puedes pagar al número y confirmarlo aquí." : "Yape no está respondiendo en este momento. Inténtalo en unos minutos o paga con tarjeta.", 503, { code: YAPE_UNAVAILABLE, details: { ...retry, respaldo: opts.canFallBack } });
  }
  if (payment.status !== "approved") {
    const risk = isRiskRejection(payment.status_detail);
    console.warn(`[storefront] Yape con aprobación rechazado order=${order.id} pago=${payment.id} estado=${payment.status} detalle=${payment.status_detail ?? ""} dispositivo=${conDispositivo}`);
    await savePayAttempt(order.id, { medio: "yape", resultado: risk ? "riesgo" : "rechazado", paso: "pago", http: 201, mensaje: `${payment.status}${payment.status_detail ? `: ${payment.status_detail}` : ""}`, detalle: payment.status_detail ?? null, pagoId: String(payment.id ?? ""), conDispositivo });
    if (risk) {
      throw new AppError(opts.canFallBack ? "Yape no pudo aprobar este pago. Paga al número y confírmalo aquí." : "Yape no pudo aprobar este pago. Paga con otro método.", 402, { code: YAPE_RISK, details: { ...retry, respaldo: opts.canFallBack } });
    }
    throw new AppError(yapeRejectionText(payment.status_detail), 402, { code: YAPE_REJECTED, details: retry });
  }
  await fulfillStoreOrderFromMp(order.companyId, order.id, payment);
}

/**
 * Identificador del dispositivo que genera el script de seguridad de Mercado Pago
 * («armor.» + cientos de caracteres). Si no tiene esa forma se descarta: el cobro sale
 * igual, sin él. Puro.
 */
export function cleanDeviceId(raw: unknown): string | null {
  const v = typeof raw === "string" ? raw.trim() : "";
  return /^[\x21-\x7E]{8,1000}$/.test(v) ? v : null;
}

export type CardInput = { token: string; paymentMethodId: string; issuerId?: string | null; installments: number; identification?: { type: string; number: string } | null };

/** Datos de la tarjeta que manda el navegador (solo el token de Mercado Pago, nunca la tarjeta), ya limpios. Puro. */
export function cardInput(raw: unknown, maxInstallments: number): CardInput | null {
  const o = (raw ?? {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === "string" || typeof v === "number" ? String(v).trim().slice(0, max) : "");
  const token = str(o.token, 80);
  const paymentMethodId = str(o.paymentMethodId, 30).toLowerCase();
  if (!/^[A-Za-z0-9]{16,80}$/.test(token) || !/^[a-z0-9_]{2,30}$/.test(paymentMethodId)) return null;
  const wanted = Math.round(Number(o.installments) || 1);
  const id = (o.identification ?? {}) as Record<string, unknown>;
  const idType = str(id.type, 12).toUpperCase();
  const idNumber = str(id.number, 20).replace(/[^0-9A-Za-z]/g, "");
  return {
    token,
    paymentMethodId,
    issuerId: str(o.issuerId, 20) || null,
    // Nunca más cuotas que el tope del negocio (1 si las cuotas están apagadas).
    installments: Math.min(Math.max(1, wanted), Math.max(1, maxInstallments)),
    identification: idType && idNumber.length >= 6 ? { type: idType, number: idNumber } : null,
  };
}

export type CardChargeResult =
  | { estado: "aprobado" }
  | { estado: "revision" }
  | { estado: "verificar"; paymentId: string; url: string; creq: string };

/**
 * Cobra un pedido con tarjeta por Mercado Pago, dentro del checkout. Aprobado: entrega.
 * El banco pide verificar: devuelve los datos de su ventana. En revisión: el pedido queda
 * pendiente y lo entrega el aviso de Mercado Pago. Rechazado: CARD_REJECTED (o CARD_RISK,
 * sin reintento con tarjeta). Mercado Pago no responde: CARD_UNAVAILABLE, y la tienda usa
 * el checkout de Mercado Pago de siempre.
 */
async function chargeOrderWithCard(order: StoreOrderRow, card: CardInput, opts: ChargeOpts): Promise<CardChargeResult> {
  const retry = { orderId: order.id, token: order.accessToken };
  const conDispositivo = Boolean(opts.deviceId);
  let payment: MpYapePayment;
  try {
    payment = await mpCreateCardPayment(opts.accessToken, {
      ...chargeCommon(order, opts, card.token.slice(0, 24)),
      token: card.token,
      paymentMethodId: card.paymentMethodId,
      issuerId: card.issuerId,
      installments: card.installments,
      identification: card.identification,
    });
  } catch (err) {
    const http = err instanceof MpYapeError ? err.httpStatus : 0;
    const detail = err instanceof Error ? err.message : "error";
    const input = err instanceof MpYapeError && err.kind === "input";
    console.warn(`[storefront] tarjeta en el formulario ${input ? "rechazó los datos" : "no disponible"} order=${order.id} http=${http}: ${detail}`);
    await savePayAttempt(order.id, { medio: "tarjeta", resultado: input ? "datos" : "no_disponible", paso: "pago", http, mensaje: detail, conDispositivo });
    throw new AppError("No pudimos procesar la tarjeta aquí. Puedes pagar en la página de Mercado Pago.", 503, { code: CARD_UNAVAILABLE, details: retry });
  }
  const paymentId = String(payment.id ?? "");
  if (paymentId) await prisma.storeOrder.update({ where: { id: order.id }, data: { mpPaymentId: paymentId } }).catch(() => undefined);
  return settleCardPayment(order, payment, { conDispositivo, canFallBack: opts.canFallBack });
}

/** Qué hacer con la respuesta de Mercado Pago a un cobro con tarjeta (también tras la verificación del banco). */
async function settleCardPayment(order: StoreOrderRow, payment: MpYapePayment, ctx: { conDispositivo: boolean; canFallBack: boolean; afterChallenge?: boolean }): Promise<CardChargeResult> {
  const retry = { orderId: order.id, token: order.accessToken };
  const paymentId = String(payment.id ?? "");
  if (payment.status === "approved") {
    await fulfillStoreOrderFromMp(order.companyId, order.id, payment);
    return { estado: "aprobado" };
  }
  if (payment.status === "pending" && payment.status_detail === "pending_challenge") {
    const info = payment.three_ds_info;
    if (!ctx.afterChallenge && info?.external_resource_url && info.creq) return { estado: "verificar", paymentId, url: info.external_resource_url, creq: info.creq };
    return { estado: "revision" };
  }
  if (payment.status === "in_process" || payment.status === "pending" || payment.status === "authorized") return { estado: "revision" };
  const risk = isRiskRejection(payment.status_detail);
  console.warn(`[storefront] tarjeta rechazada order=${order.id} pago=${paymentId} estado=${payment.status} detalle=${payment.status_detail ?? ""} dispositivo=${ctx.conDispositivo}`);
  await savePayAttempt(order.id, { medio: "tarjeta", resultado: risk ? "riesgo" : "rechazado", paso: "pago", http: 201, mensaje: `${payment.status}${payment.status_detail ? `: ${payment.status_detail}` : ""}`, detalle: payment.status_detail ?? null, pagoId: paymentId, conDispositivo: ctx.conDispositivo });
  if (risk) throw new AppError("No pudimos aprobar el pago con esta tarjeta. Paga con otro método.", 402, { code: CARD_RISK, details: { ...retry, respaldo: ctx.canFallBack } });
  throw new AppError(cardRejectionText(payment.status_detail), 402, { code: CARD_REJECTED, details: retry });
}

/**
 * Público: el comprador terminó (o dejó) la verificación de su banco. Consulta el pago en
 * Mercado Pago y cierra el pedido si ya se aprobó.
 */
export async function checkCardPayment(orderId: string): Promise<{ estado: "aprobado" | "revision" }> {
  const order = await prisma.storeOrder.findUnique({ where: { id: orderId } });
  if (!order) throw new AppError("Pedido no encontrado", 404);
  if (order.status === "PAGADO" || order.status === "ENTREGADO") return { estado: "aprobado" };
  if (!order.mpPaymentId || !((order.metadata ?? {}) as { cardMp?: unknown }).cardMp) throw new AppError("Este pedido no tiene un pago con tarjeta en curso", 409);
  const pc = await prisma.paymentConfig.findUnique({ where: { companyId: order.companyId }, select: { mpAccessToken: true } });
  if (!pc?.mpAccessToken) throw new AppError("Esta tienda no tiene Mercado Pago conectado", 409);
  let payment: MpYapePayment;
  try {
    payment = await mpGetPaymentStatus(decryptCredential(pc.mpAccessToken), order.mpPaymentId);
  } catch {
    return { estado: "revision" };
  }
  const r = await settleCardPayment(order, payment, { conDispositivo: false, canFallBack: true, afterChallenge: true });
  return { estado: r.estado === "aprobado" ? "aprobado" : "revision" };
}

// ---------------------------------------------------------------------------
// Estado del pedido (página de gracias)
// ---------------------------------------------------------------------------

export async function getPublicOrder(id: string, token: string) {
  const order = await prisma.storeOrder.findUnique({ where: { id } });
  if (!order || order.accessToken !== token) throw new AppError("Pedido no encontrado", 404);
  if (isPhysicalOrder(order)) return publicPhysicalOrder(order);
  const manual = order.paymentMethod === "MANUAL";
  const mensaje: Record<StoreOrderStatus, string> = {
    PENDIENTE: manual
      ? order.receiptMediaUrl
        ? "Estamos validando tu pago…"
        : "Realiza el pago y sube la captura del comprobante para validarlo."
      : "Esperando la confirmación del pago…",
    EN_REVISION: "Recibimos tu comprobante. Un asesor lo revisa en breve y te enviamos el acceso a tu correo.",
    PAGADO: "Pago confirmado. Preparando tu acceso…",
    ENTREGADO: `Listo: te enviamos el acceso a ${order.email ?? "tu correo"}. Si no lo ves, revisa spam o promociones.`,
    FALLIDO: "Hubo un inconveniente con tu pedido. Escríbenos y lo resolvemos.",
    CONFIRMADO: "Recibimos tu pedido. Te escribimos por WhatsApp para coordinar la entrega.",
    PAGADO_CHAT: "Tu pago se confirmó por WhatsApp. Ahí tienes tu acceso.",
  };
  const pagoManual = manual ? await manualPaymentBlock(order) : null;
  const items = (Array.isArray(order.items) ? (order.items as unknown as StoreOrderItem[]) : null) ?? [];
  const paidOk = order.status === "PAGADO" || order.status === "ENTREGADO";
  const archivos = order.status === "ENTREGADO" ? await deliveryFileLinks(order.companyId, orderProductIds(order), `order:${order.id}`) : [];
  const upsell = paidOk
    ? await prisma.storefrontConfig
        .findUnique({ where: { companyId: order.companyId }, select: { productIds: true } })
        .then((c) => upsellFor(order.companyId, orderProductIds(order), c?.productIds ?? []))
        .catch(() => null)
    : null;
  const pricing = ((order.metadata ?? {}) as Record<string, unknown>).pricing ?? null;
  return {
    kind: "DIGITAL" as const,
    id: order.id,
    status: order.status,
    paymentMethod: order.paymentMethod,
    productName: order.productName,
    pricing,
    upsell,
    archivos,
    productos: items.length ? items.map((it) => it.name) : [order.productName],
    productIds: orderProductIds(order),
    amount: Number(order.amount),
    currency: order.currency,
    email: order.email,
    deliveredAt: order.deliveredAt,
    mensaje: mensaje[order.status],
    pagoManual,
  };
}

// ---------------------------------------------------------------------------
// Entrega de un pedido pagado (común a Mercado Pago, Yape/Plin y aprobación manual)
// ---------------------------------------------------------------------------

type StoreOrderRow = Prisma.StoreOrderGetPayload<Record<string, never>>;

/** Datos para pagar con Yape/Plin desde la página del pedido (monto, cuentas y si ya subió la captura). */
async function manualPaymentBlock(order: Pick<StoreOrderRow, "companyId" | "currency" | "amount" | "receiptMediaUrl" | "metadata">) {
  const [cfg, ent] = await Promise.all([
    prisma.storefrontConfig.findUnique({ where: { companyId: order.companyId }, select: { manualPaymentsEnabled: true } }),
    getEntitlements(order.companyId),
  ]);
  const pay = await storePaymentOptions(order.companyId, { manualPaymentsEnabled: cfg?.manualPaymentsEnabled ?? true }, ent);
  return {
    amountText: `${symbolFor(order.currency)} ${Number(order.amount).toFixed(2)}`,
    metodos: pay.manual,
    // Confirmado por el comprador: con captura o solo con el titular / código de seguridad.
    comprobanteSubido: Boolean(order.receiptMediaUrl) || Boolean(((order.metadata ?? {}) as { receiptUploadedAt?: unknown }).receiptUploadedAt),
    conCaptura: Boolean(order.receiptMediaUrl),
    // «Plin u otra billetera»: confirma con el nombre de quien pagó (o el código, si usó Yape).
    billetera: ((order.metadata ?? {}) as { payChoice?: unknown }).payChoice === "WALLET",
  };
}

/**
 * Marca el pedido PAGADO con su comprobante y lo cumple. Tienda digital: entrega por
 * correo (+ WhatsApp si dejó número real), deja ENTREGADO/FALLIDO y avisa al dueño.
 * Tienda física: crea el pedido real con lo pagado acreditado (settlePhysicalOrder).
 * Idempotente: el cambio a PAGADO es un reclamo atómico, así que si webhook, revisión
 * automática y aprobación del dueño coinciden, solo uno cumple el pedido.
 */
export async function fulfillStoreOrder(
  order: StoreOrderRow,
  receiptId: string,
  opts: { paid: number; payerName: string; providerLabel: string; extraData?: Prisma.StoreOrderUpdateManyMutationInput },
) {
  const companyId = order.companyId;
  const physical = isPhysicalOrder(order);
  if (order.status === "PAGADO" || order.status === "ENTREGADO" || order.status === "CONFIRMADO") {
    return { ok: true, duplicate: true as const, receiptId };
  }

  const claim = await prisma.storeOrder.updateMany({
    where: { id: order.id, status: { notIn: ["PAGADO", "ENTREGADO", "CONFIRMADO"] } },
    data: { status: "PAGADO", receiptId, ...(physical ? { recheckAttempts: 0 } : {}), ...(opts.extraData ?? {}) },
  });
  if (claim.count === 0) return { ok: true, duplicate: true as const, receiptId };
  void cancelOrderEmails(order.id, "Pedido pagado");
  // En físico el post-compra se programa cuando el pedido real llega a ENTREGADO.
  if (!physical) void schedulePostPurchase(order);
  // Grupo de WhatsApp «al comprar» (digital; en físico lo dispara el pago del pedido real).
  if (!physical) {
    void autoGroupAddForProducts(companyId, [order.productId, ...(order.productIds ?? [])], order.customerId, "onSale");
  }

  const amountText = `${symbolFor(order.currency)} ${opts.paid.toFixed(2)}`;

  void recordPurchaseEvent(order);
  void consumeCoupon(order);
  void consumeStoreLink(order);

  // Meta CAPI (Purchase de la tienda web). Best-effort, dedupe con el píxel por event_id.
  void reportStorePurchase({
    companyId,
    receiptId,
    orderId: order.id,
    email: order.email,
    phone: order.phone && !order.phone.startsWith("web:") ? order.phone : null,
    customerId: order.customerId,
    productIds: orderProductIds(order),
    client: ((order.metadata ?? {}) as { web?: StoreWebClient }).web ?? null,
    // Tienda física: una sola compra por pedido con su TOTAL (no solo el adelanto).
    value: Number(order.orderTotal ?? 0) || opts.paid,
    currency: order.currency,
  }).catch(() => undefined);

  // Tienda física: no hay entrega digital. Nace el pedido real con lo pagado acreditado y
  // desde ahí sigue el flujo de Pedidos; el pedido web queda PAGADO como registro del cobro.
  if (physical) {
    await settlePhysicalOrder(order.id);
    return { ok: true, receiptId };
  }

  // Entrega por correo (requisito del MVP) + WhatsApp si dejó número real.
  let emailOk = false;
  let failure: string | null = null;
  try {
    // Sin correo (compra solo con WhatsApp) no es un fallo: la entrega sale por el chat.
    if (order.email) {
      // «Generar por API»: la acción corre antes del correo para que lleve lo que devuelve
      // (la entrega por WhatsApp de abajo reutiliza esa respuesta, no llama otra vez).
      await runDeliveryActionsForReceipt({ companyId, customerId: order.customerId, receiptId, productIds: orderProductIds(order) });
      await sendDigitalDeliveryEmail({ companyId, customerId: order.customerId, receiptId, email: order.email, trigger: "web" });
      emailOk = true;
    }
  } catch (err) {
    failure = err instanceof EmailDeliveryError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : "error";
    console.error(`[storefront] entrega por correo falló order=${order.id}: ${failure}`);
  }

  let waDelivered = false;
  if (order.phone && !order.phone.startsWith("web:")) {
    try {
      // La tienda le escribe al comprador por su línea (la principal si no se eligió otra).
      const storeLine = await storeLineId(companyId);
      const sender = await loadWhatsappSender(companyId, storeLine ? { lineId: storeLine } : undefined);
      if (sender) {
        const convo = await loadOrCreateConversation(companyId, order.phone, null, storeLine);
        await handleExternalPaymentApproved({
          // Con el comprobante, la acción de la entrega se reutiliza por su llave.
          receiptId,
          companyId,
          conversationId: convo.conversationId,
          productIds: orderProductIds(order),
          amountText,
          payerName: opts.payerName,
          provider: opts.providerLabel,
          newSale: true,
        });
        waDelivered = true;
        // Compra recuperada por la web: se limpia el contexto del chat y los avisos pendientes.
        const rt = await getConversationRuntime(convo.conversationId).catch(() => null);
        if (rt) {
          const st = (rt.state ?? {}) as ConversationState;
          await closeWebCart(companyId, order.customerId, st, "web", order.id);
          await saveState(convo.conversationId, st);
        }
      }
    } catch (err) {
      console.warn(`[storefront] entrega por WhatsApp falló order=${order.id}:`, err instanceof Error ? err.message : err);
    }
  }

  const delivered = emailOk || waDelivered;
  // WhatsApp no salió pero el correo sí: queda una nota interna en el chat (no le llega al cliente).
  if (emailOk && !waDelivered && order.phone && !order.phone.startsWith("web:")) {
    void noteDeliveryByEmail(companyId, order.phone, order.email).catch(() => undefined);
  }
  await prisma.storeOrder.update({
    where: { id: order.id },
    data: delivered
      ? { status: "ENTREGADO", deliveredAt: new Date(), failureReason: failure, metadata: { ...((order.metadata as object) ?? {}), emailOk, waDelivered } }
      : { status: "FALLIDO", failureReason: failure ?? "sin canal de entrega" },
  });

  // Aviso al dueño (handleExternalPaymentApproved ya avisa cuando hubo WhatsApp).
  if (!waDelivered) {
    void notifyOwner(
      companyId,
      delivered
        ? `🛒 Venta en tu tienda web (${opts.providerLabel}): *${order.productName}* · ${amountText} · ${order.email}. Acceso enviado por correo ✅`
        : `⚠️ Venta en tu tienda web (${order.productName} · ${amountText} · ${order.email}) PAGADA pero no se pudo entregar: ${failure}. Reenvía el acceso desde la ficha del cliente.`,
    ).catch(() => undefined);
  }
  console.log(`[storefront] pedido ${order.id} ${delivered ? "ENTREGADO" : "FALLIDO"} email=${emailOk} wa=${waDelivered}`);
  return { ok: true, receiptId };
}

/** Nota interna en el chat del comprador: la entrega no salió por WhatsApp y se fue por correo. */
async function noteDeliveryByEmail(companyId: string, phone: string, email: string | null): Promise<void> {
  const convo = await loadOrCreateConversation(companyId, phone, null, await storeLineId(companyId));
  await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.conversationId,
    role: "SYSTEM",
    message: `📧 La entrega de la tienda web no salió por WhatsApp; se envió al correo${email ? ` ${email}` : ""}.`,
    rawPayload: { source: STORE_ORDER_SOURCE },
    silent: true,
  });
}

// ---------------------------------------------------------------------------
// Tienda física: pedido real, confirmación al comprador y aviso al dueño
// ---------------------------------------------------------------------------

/** `rawPayload.source` de los mensajes y notas que deja un pedido de la tienda web en el chat. */
export const STORE_ORDER_SOURCE = "store-order";

/** Marca en `failureReason` de un pedido web pagado cuyo pedido real no se pudo registrar (el worker reintenta). */
const SETTLE_FAILURE_PREFIX = "Pagado, pero no se pudo registrar el pedido";

function isPhysicalOrder(order: { metadata: unknown }): boolean {
  return ((order.metadata ?? {}) as { kind?: unknown }).kind === "PHYSICAL";
}

/** Contacto del comprador para los avisos al dueño: su correo o, si no dejó, su WhatsApp. */
function buyerContact(order: { email: string | null; phone: string | null }): string {
  if (order.email) return order.email;
  if (order.phone && !order.phone.startsWith("web:")) return `+${order.phone.replace(/\D/g, "")}`;
  return "sin contacto";
}

/** A dónde va el pedido, en una línea (agencia o dirección; vacío en recojo). */
function deliveryDestination(snap: StoreShippingSnapshot): string {
  if (snap.deliveryType === "AGENCIA") return [snap.agencyName, snap.agencyAddress].filter(Boolean).join(", ");
  if (snap.deliveryType === "DOMICILIO") return [snap.address, snap.reference].filter(Boolean).join(" · ");
  return "";
}

/**
 * Productos con menos stock que lo pedido (solo si el negocio controla stock). No hay
 * reserva: el pedido se registra igual y el dueño recibe el aviso para resolverlo.
 */
async function stockShortfall(companyId: string, rawItems: unknown): Promise<string[]> {
  if (!(await companyTracksStock(companyId))) return [];
  const wanted = new Map<string, { name: string; qty: number }>();
  for (const l of storeOrderLinesOf(rawItems)) {
    const cur = wanted.get(l.productId);
    wanted.set(l.productId, { name: cur?.name ?? l.name, qty: (cur?.qty ?? 0) + l.qty });
  }
  if (!wanted.size) return [];
  const rows = await prisma.product.findMany({
    where: { companyId, id: { in: [...wanted.keys()] } },
    select: { id: true, stock: true },
  });
  const out: string[] = [];
  for (const p of rows) {
    const w = wanted.get(p.id);
    if (w && typeof p.stock === "number" && p.stock < w.qty) out.push(`${w.name} (pidió ${w.qty}, quedan ${Math.max(0, p.stock)})`);
  }
  return out;
}

/**
 * Pedido web físico ya PAGADO: crea el pedido real, le acredita lo pagado y avisa.
 * Idempotente (pedido enlazado por `orderId`, pago por `receiptId`). Si falla, el pedido
 * web queda PAGADO con el motivo, el dueño recibe un aviso y el worker lo reintenta.
 */
export async function settlePhysicalOrder(storeOrderId: string): Promise<boolean> {
  const so = await prisma.storeOrder.findUnique({ where: { id: storeOrderId } });
  if (!so || so.status !== "PAGADO" || !so.receiptId || !isPhysicalOrder(so)) return false;
  try {
    // Antes de acreditar: un pago completo ya descuenta el stock.
    const stockWarnings = await stockShortfall(so.companyId, so.items).catch(() => [] as string[]);
    const real = await createOrderForStoreOrder(so.id);
    const base = Number(((so.metadata ?? {}) as { pricing?: { payNow?: unknown } }).pricing?.payNow);
    const pay = await applyOrderPayment({
      companyId: so.companyId,
      orderId: real.id,
      // Monto base del pedido: la comisión de Mercado Pago que paga el comprador no abona al pedido.
      amount: base > 0 ? base : Number(so.amount),
      source: "WEB",
      method: so.paymentMethod === "MANUAL" ? "Yape/Plin" : "Mercado Pago",
      receiptId: so.receiptId,
      note: "Pago en la tienda web",
      createdBy: "tienda web",
    });
    if (!pay) throw new Error("el pedido no maneja montos");
    if (so.failureReason) {
      await prisma.storeOrder.update({ where: { id: so.id }, data: { failureReason: null } }).catch(() => undefined);
    }
    if (real.created || !pay.already) void announcePhysicalOrder(so.id, { stockWarnings });
    console.log(`[storefront] pedido ${so.id} PAGADO pedido=${real.orderCode} abonado=${pay.amount} estado=${pay.status}`);
    return true;
  } catch (err) {
    const reason = (err instanceof Error ? err.message : "error").slice(0, 300);
    const first = !so.failureReason?.startsWith(SETTLE_FAILURE_PREFIX);
    console.error(`[storefront] pedido real no registrado order=${so.id}: ${reason}`);
    await prisma.storeOrder
      .update({
        where: { id: so.id },
        data: { failureReason: `${SETTLE_FAILURE_PREFIX}: ${reason}`, ...(first ? { recheckAttempts: 0 } : {}) },
      })
      .catch(() => undefined);
    if (first) {
      const amountText = `${symbolFor(so.currency)} ${Number(so.amount).toFixed(2)}`;
      void notifyOwner(
        so.companyId,
        `⚠️ Pago recibido en tu tienda web (${amountText} · ${so.name} · ${buyerContact(so)}), pero el pedido no se pudo registrar: ${reason}. ` +
          `Lo reintento solo unos minutos; si no aparece en Pedidos, regístralo a mano. Productos: ${so.productName}.`,
      ).catch(() => undefined);
    }
    return false;
  }
}

/**
 * Pedido real recién creado desde la tienda (pagado o contra entrega): aviso al dueño y
 * confirmación al comprador por WhatsApp. La confirmación pasa por la compuerta de envíos
 * manuales (no contactar, ventana de 24 h de Meta) y lleva la firma; si no puede salir,
 * queda una nota interna en el chat. Nunca lanza.
 */
async function announcePhysicalOrder(storeOrderId: string, opts: { stockWarnings?: string[] } = {}): Promise<void> {
  try {
    const so = await prisma.storeOrder.findUnique({
      where: { id: storeOrderId },
      include: {
        company: { select: { slug: true } },
        order: { select: { orderCode: true, totalAmount: true, advanceAmount: true, paidAmount: true } },
      },
    });
    if (!so?.order) return;
    const companyId = so.companyId;
    const symbol = symbolFor(so.currency);
    const fmt = (n: number) => `${symbol} ${n.toFixed(2)}`;
    const money = moneyOf(so.order);
    const total = money?.total ?? Number(so.orderTotal ?? so.amount);
    const paid = money?.paid ?? 0;
    const balance = money?.balance ?? 0;
    const code = so.order.orderCode;
    const cod = so.paymentMethod === "CONTRA_ENTREGA";
    const phone = so.phone && !so.phone.startsWith("web:") ? so.phone : null;

    // 1) Dueño.
    const snap = shippingSnapshotOf(so.shipping);
    const stockWarnings = opts.stockWarnings ?? (await stockShortfall(companyId, so.items).catch(() => [] as string[]));
    const lineas = storeOrderLinesOf(so.items).map((l) => `${l.qty} x ${l.name}${l.variant ? ` (${l.variant})` : ""}`);
    const productos = lineas.join(", ") || so.productName;
    const contacto = [phone ? `+${phone.replace(/\D/g, "")}` : "", so.email ?? ""].filter(Boolean).join(" · ");
    const destino = snap ? [DELIVERY_LABELS[snap.deliveryType], deliveryDestination(snap)].filter(Boolean).join(" · ") : "";
    const panel = (env.FRONTEND_URL || "").replace(/\/$/, "");
    const ownerText = [
      `🛒 Pedido *${code}* en tu tienda web`,
      `Cliente: ${so.name}${contacto ? ` · ${contacto}` : ""}`,
      `Productos: ${productos}`,
      `Total: ${fmt(total)}`,
      cod ? "Pago: contra entrega" : `Pagado: ${fmt(paid)} (${so.paymentMethod === "MANUAL" ? "Yape/Plin" : "Mercado Pago"})`,
      !cod && balance > 0.005 ? `Saldo: ${fmt(balance)}` : "",
      destino ? `Entrega: ${destino}` : "",
      stockWarnings.length ? `⚠️ Stock: ${stockWarnings.join("; ")}` : "",
      `Míralo en Pedidos: ${panel}/pedidos`,
    ]
      .filter(Boolean)
      .join("\n");
    void notifyOwner(companyId, ownerText).catch(() => undefined);

    // 2) Comprador: correo de «pedido recibido» si dejó correo, y confirmación por WhatsApp.
    const trackingUrl = storeOrderUrl(so.company.slug, so.id, so.accessToken);
    void queueOrderConfirmationEmail({
      storeOrderId: so.id,
      companyId,
      customerId: so.customerId,
      email: so.email,
      name: so.name,
      code,
      lines: lineas.length ? lineas : [so.productName],
      total: fmt(total),
      paid: paid > 0.005 ? fmt(paid) : "",
      balance: balance > 0.005 ? fmt(balance) : "",
      cod,
      delivery: destino,
      trackingUrl,
    });
    if (!phone) return;
    const [cfg, convo] = await Promise.all([
      prisma.storefrontConfig.findUnique({ where: { companyId }, select: { physical: true } }),
      loadOrCreateConversation(companyId, phone, null, await storeLineId(companyId)),
    ]);
    const settings = physicalSettingsOf(cfg?.physical);
    const note = (message: string) =>
      recordMessage({
        companyId,
        customerId: convo.customerId,
        conversationId: convo.conversationId,
        role: "SYSTEM",
        message,
        rawPayload: { source: STORE_ORDER_SOURCE },
      }).catch(() => undefined);
    if (!settings.autoConfirm) {
      await note(`🛒 Pedido ${code} registrado desde la tienda web.`);
      return;
    }
    const notSent = (reason: string) => note(`🛒 Pedido ${code} de la tienda web: confirmación no enviada (${reason}).`);
    const text = renderNoticeTemplate(settings.confirmMessage || DEFAULT_CONFIRM_MESSAGE, {
      nombre: so.name.trim().split(/\s+/)[0] ?? "",
      pedido: code,
      total: fmt(total),
      pagado: paid > 0.005 ? fmt(paid) : "",
      saldo: balance > 0.005 ? fmt(balance) : "",
      seguimiento: trackingUrl,
    });
    if (!text) {
      await notSent("el mensaje de confirmación quedó vacío");
      return;
    }
    const provider = (await loadWhatsappSender(companyId))?.provider ?? null;
    if (!provider) {
      await notSent("no hay una cuenta de WhatsApp activa");
      return;
    }
    const customer = await prisma.customer.findUnique({ where: { id: convo.customerId }, select: { optOutAt: true } });
    const gate = await checkManualSendGate({
      companyId,
      customerId: convo.customerId,
      provider,
      optOutAt: customer?.optOutAt ?? null,
      skipPacing: true,
    });
    if (!gate.ok) {
      await notSent(gate.error);
      return;
    }
    try {
      await sendHumanReply(companyId, convo.conversationId, text, { source: STORE_ORDER_SOURCE });
    } catch (err) {
      await notSent(err instanceof Error ? err.message : "falló el envío");
    }
  } catch (err) {
    console.warn(`[storefront] aviso del pedido ${storeOrderId} no enviado:`, err instanceof Error ? err.message : err);
  }
}

/** Estado del pedido real, como lo lee el comprador en la página de seguimiento. */
const ORDER_STATUS_TEXT: Record<OrderStatus, string> = {
  PEDIDO_REGISTRADO: "Pedido registrado",
  EN_COORDINACION: "En coordinación",
  PENDIENTE_PAGO: "Pendiente de pago",
  PAGADO: "Pagado",
  DESPACHADO: "Despachado",
  LISTO_PARA_RECOGER: "Listo para recoger",
  ENTREGADO: "Entregado",
  CANCELADO: "Cancelado",
};

/** Página del pedido de una tienda física: pago, entrega y seguimiento del pedido real. */
async function publicPhysicalOrder(order: StoreOrderRow) {
  const [real, company, store] = await Promise.all([
    order.orderId
      ? prisma.order.findUnique({
          where: { id: order.orderId },
          select: {
            orderCode: true,
            status: true,
            totalAmount: true,
            advanceAmount: true,
            paidAmount: true,
            deliveryType: true,
            address: true,
            reference: true,
            courier: true,
            agencyName: true,
            agencyAddress: true,
            trackingCode: true,
            pickupKey: true,
          },
        })
      : null,
    prisma.company.findUnique({ where: { id: order.companyId }, select: { shippingConfig: true } }),
    prisma.storefrontConfig.findUnique({ where: { companyId: order.companyId }, select: { whatsappNumber: true } }),
  ]);
  const symbol = symbolFor(order.currency);
  const fmt = (n: number) => `${symbol} ${n.toFixed(2)}`;
  const manual = order.paymentMethod === "MANUAL";
  const cod = order.paymentMethod === "CONTRA_ENTREGA";
  const money = real ? moneyOf(real) : null;
  const total = money?.total ?? Number(order.orderTotal ?? order.amount);
  const paid = money?.paid ?? 0;
  const balance = money?.balance ?? total;

  let mensaje: string;
  if (real) {
    const code = real.orderCode;
    if (real.status === "DESPACHADO") mensaje = "Tu pedido ya fue despachado.";
    else if (real.status === "LISTO_PARA_RECOGER") mensaje = "Tu pedido está listo para recoger.";
    else if (real.status === "ENTREGADO") mensaje = "Tu pedido fue entregado. ¡Gracias por tu compra!";
    else if (real.status === "CANCELADO") mensaje = "Este pedido fue cancelado. Escríbenos si necesitas ayuda.";
    else if (balance <= 0.005) mensaje = `Pago confirmado. Estamos preparando tu pedido ${code}.`;
    else if (cod && paid <= 0.005) mensaje = `Recibimos tu pedido ${code}. Pagas al recibirlo.`;
    else mensaje = `Pago recibido. Tu pedido ${code} está registrado. Saldo pendiente: ${fmt(balance)}.`;
  } else {
    const byStatus: Record<StoreOrderStatus, string> = {
      PENDIENTE: manual
        ? order.receiptMediaUrl
          ? "Estamos validando tu pago…"
          : "Realiza el pago y sube la captura del comprobante para confirmar tu pedido."
        : "Esperando la confirmación del pago…",
      EN_REVISION: "Recibimos tu comprobante. Lo revisamos en breve y te confirmamos tu pedido por WhatsApp.",
      PAGADO: "Pago confirmado. Estamos registrando tu pedido…",
      ENTREGADO: "Tu pedido fue entregado. ¡Gracias por tu compra!",
      FALLIDO: "Hubo un inconveniente con tu pedido. Escríbenos y lo resolvemos.",
      CONFIRMADO: "Recibimos tu pedido. Te escribimos por WhatsApp para coordinar la entrega.",
      PAGADO_CHAT: "Tu pago se confirmó por WhatsApp. Ahí tienes tu acceso.",
    };
    mensaje = byStatus[order.status];
  }

  // Entrega: manda el pedido real (el dueño pudo corregirla); antes de que exista, la foto del checkout.
  const snap = shippingSnapshotOf(order.shipping);
  const tipo = parseDeliveryType(real?.deliveryType) ?? snap?.deliveryType ?? null;
  const courier = real ? real.courier : (snap?.courier ?? null);
  const entrega = tipo
    ? {
        tipo,
        etiqueta: DELIVERY_LABELS[tipo],
        direccion: (real ? real.address : snap?.address) || null,
        referencia: (real ? real.reference : snap?.reference) || null,
        agencia: (real ? real.agencyName : snap?.agencyName) || null,
        direccionAgencia: (real ? real.agencyAddress : snap?.agencyAddress) || null,
        courier: courier ? courierLabel(courier) : null,
      }
    : null;

  const shipCfg = normalizeShippingConfig(company?.shippingConfig);
  const seguimiento = real
    ? {
        codigo: real.orderCode,
        estado: real.status,
        estadoTexto: ORDER_STATUS_TEXT[real.status],
        guia: real.trackingCode || null,
        // La clave de recojo solo aparece cuando la regla de Envíos ya permite entregarla.
        clave: (shipCfg && releasedPickupKey(real, shipCfg, money ? money.balance : null)) || null,
        pagado: paid,
        pagadoText: fmt(paid),
        saldo: balance,
        saldoText: fmt(balance),
      }
    : null;

  const wa = (store?.whatsappNumber ?? "").replace(/\D/g, "");
  const waText = real
    ? `Hola, quiero confirmar mi pedido ${real.orderCode} de la tienda web.`
    : `Hola, soy ${order.name}. Hice un pedido en la tienda web y quiero confirmarlo.`;
  const lines = storeOrderLinesOf(order.items);

  return {
    kind: "PHYSICAL" as const,
    id: order.id,
    status: order.status,
    paymentMethod: order.paymentMethod,
    productName: order.productName,
    pricing: ((order.metadata ?? {}) as Record<string, unknown>).pricing ?? null,
    upsell: null,
    archivos: [] as Awaited<ReturnType<typeof deliveryFileLinks>>,
    productos: lines.length ? lines.map((l) => `${l.qty} x ${l.name}${l.variant ? ` (${l.variant})` : ""}`) : [order.productName],
    items: lines.map((l) => ({ productId: l.productId, name: l.name, qty: l.qty, variant: l.variant, unitPrice: l.unitPrice })),
    productIds: orderProductIds(order),
    amount: Number(order.amount),
    amountText: fmt(Number(order.amount)),
    total,
    totalText: fmt(total),
    currency: order.currency,
    email: order.email,
    deliveredAt: order.deliveredAt,
    mensaje,
    pagoManual: manual ? await manualPaymentBlock(order) : null,
    entrega,
    seguimiento,
    whatsappUrl: wa ? `https://wa.me/${wa}?text=${encodeURIComponent(waText)}` : null,
  };
}

// ---------------------------------------------------------------------------
// Webhook de Mercado Pago → pedido web pagado → entrega
// ---------------------------------------------------------------------------

/**
 * Rama "pedido web" del webhook MP. Idempotente: si el pedido ya está PAGADO/
 * ENTREGADO o el receipt (source, externalId) ya existe, no hace nada.
 */
export async function fulfillStoreOrderFromMp(companyId: string, storeOrderId: string, payment: MpPayment) {
  const order = await prisma.storeOrder.findFirst({ where: { id: storeOrderId, companyId } });
  if (!order) return { ok: true, ignored: true as const };
  if (order.status === "PAGADO" || order.status === "ENTREGADO" || order.status === "CONFIRMADO") {
    return { ok: true, duplicate: true as const };
  }

  const paid = Number(payment.transaction_amount ?? 0);
  const expected = Number(order.amount);
  const externalId = String(payment.id);
  const payerName =
    [payment.payer?.first_name, payment.payer?.last_name].filter(Boolean).join(" ").trim() || order.name;

  if (paid + 0.01 < expected) {
    await prisma.storeOrder.update({
      where: { id: order.id },
      data: { status: "FALLIDO", mpPaymentId: externalId, failureReason: `Monto pagado ${paid} menor al pedido ${expected}` },
    });
    void notifyOwner(
      companyId,
      `⚠️ Pago de tu tienda web por un monto menor al pedido (${paid} vs ${expected}) — ${order.productName} · ${buyerContact(order)}. No se entregó.`,
    ).catch(() => undefined);
    return { ok: true, ignored: true as const };
  }

  let receiptId: string;
  try {
    const receipt = await prisma.paymentReceipt.create({
      data: {
        companyId,
        customerId: order.customerId,
        productId: order.productId,
        productIds: orderProductIds(order),
        amountExpected: String(paid),
        amountPaid: String(paid),
        currency: payment.currency_id ?? order.currency,
        status: "APROBADO",
        source: "mercadopago",
        externalId,
        payerName,
        paymentSource: "mercadopago",
        occurredAt: payment.date_approved ? new Date(payment.date_approved) : new Date(),
        validatedAt: new Date(),
        validationMode: "AUTO",
        validationNote: "Compra en la tienda web confirmada por Mercado Pago (webhook + verificación API)",
        metadata: { channel: "storefront", storeOrderId: order.id, mpPaymentId: externalId, email: order.email },
      },
    });
    receiptId = receipt.id;
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") return { ok: true, duplicate: true as const };
    throw err;
  }
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_NEW, { receiptId, source: "mercadopago" });

  return fulfillStoreOrder(order, receiptId, {
    paid,
    payerName,
    providerLabel: "Mercado Pago (tienda web)",
    extraData: { mpPaymentId: externalId },
  });
}

// ---------------------------------------------------------------------------
// Pago con Yape/Plin: comprobante subido → visión → matching → entrega
// ---------------------------------------------------------------------------

/** Reintentos del matching (worker, 1/min) antes de avisar al dueño: ValidPay puede llegar tarde. */
export const STORE_RECHECK_MAX = 10;

type StoreReceiptMeta = {
  amountText: string | null;
  operationNumber: string | null;
  securityCode: string | null;
  isReceipt: boolean | null;
  description: string | null;
};

function receiptMetaOf(order: StoreOrderRow): StoreReceiptMeta | null {
  const md = (order.metadata ?? {}) as Record<string, unknown>;
  const r = md.receipt as StoreReceiptMeta | undefined;
  return r && typeof r === "object" ? r : null;
}

/**
 * Intenta aprobar el pedido manual con las señales disponibles (misma regla
 * estricta que el chat: el mejor candidato debe coincidir por código exacto o
 * por nombre del pagador). Devuelve true si entregó. No lanza.
 */
export async function tryMatchStoreOrder(orderId: string): Promise<boolean> {
  const order = await prisma.storeOrder.findUnique({ where: { id: orderId } });
  if (!order || order.paymentMethod !== "MANUAL") return false;
  if (order.status !== "PENDIENTE" && order.status !== "EN_REVISION") return false;
  const companyId = order.companyId;
  const meta = receiptMetaOf(order);
  const codes = [meta?.securityCode, meta?.operationNumber]
    .map((c) => String(c ?? "").replace(/\D/g, ""))
    .filter((c) => c.length >= 3);
  const payerName = (order.payerName ?? "").trim();

  let top: { id: string; matchScore: number; matchReasons: string[] } | undefined;
  try {
    const candidates = (await matchPayments(companyId, {
      payerName: payerName || undefined,
      amountPaid: Number(order.amount),
      operationCodes: codes,
      limit: 5,
    } as Parameters<typeof matchPayments>[1])) as unknown as { id: string; matchScore: number; matchReasons: string[] }[];
    top = candidates[0];
  } catch (err) {
    console.warn(`[storefront] matching falló order=${order.id}:`, err instanceof Error ? err.message : err);
    return false;
  }
  const reasons = top?.matchReasons ?? [];
  const codeMatched = reasons.includes("operation_code_exact");
  const nameMatched = reasons.includes("payer_name_exact") || reasons.includes("payer_name_similar");
  if (!top || !(codeMatched || nameMatched)) return false;
  return settleStoreOrderWithReceipt(order, top.id, {
    mode: "AUTO",
    score: top.matchScore,
    strategy: reasons.join("+") || "storefront_auto",
    matchedInput: payerName || codes[0] || "",
    note: "Pago Yape/Plin validado automáticamente desde la tienda web",
  });
}

/**
 * Aprueba ESTE comprobante para ESTE pedido web y lo cumple (entrega + compra a Meta por
 * la tienda, con los datos de su visita). Lo usan el cruce automático y el «Aprobar con
 * este pedido» de Comprobantes. Devuelve false si otro proceso ya tomó el comprobante.
 */
export async function settleStoreOrderWithReceipt(
  order: StoreOrderRow,
  receiptId: string,
  opts: { mode: "AUTO" | "MANUAL"; score?: number; strategy: string; matchedInput?: string; note: string; approvedVia?: "AUTO" | "MANUAL" | "MCP" },
): Promise<boolean> {
  const companyId = order.companyId;
  const payerName = (order.payerName ?? "").trim();
  try {
    await claimPayment(companyId, receiptId, { claimedBy: "storefront", claimTtlSeconds: 120 });
    // Sin customerPhone: el comprador web tiene teléfono sintético `web:` y el
    // normalizador crearía otro cliente. El vínculo se fija abajo.
    await updatePaymentStatus(companyId, receiptId, {
      status: "APROBADO",
      validationMode: opts.mode,
      matchScore: Math.min(100, Math.max(0, Math.round(opts.score ?? 0))),
      matchStrategy: opts.strategy,
      matchedPayerNameInput: opts.matchedInput ?? payerName,
      productIds: orderProductIds(order),
      note: opts.note,
      metadata: { channel: "storefront", storeOrderId: order.id, email: order.email },
      // La compra de la tienda se reporta como evento de sitio web (fulfillStoreOrder),
      // nunca además como venta del chat.
      reportToMeta: false,
    });
    const receipt = await prisma.paymentReceipt.update({
      where: { id: receiptId },
      data: { customerId: order.customerId, ...(order.receiptMediaUrl ? { mediaUrl: order.receiptMediaUrl } : {}), ...(opts.approvedVia ? { approvedVia: opts.approvedVia } : {}) },
      select: { payerName: true },
    });
    await fulfillStoreOrder(order, receiptId, {
      paid: Number(order.amount),
      payerName: payerName || receipt.payerName || order.name,
      providerLabel: "Yape/Plin (tienda web)",
    });
    return true;
  } catch (err) {
    // Otro proceso (el agente del chat, el dueño) lo tomó o aprobó: no es nuestro.
    console.warn(`[storefront] no se pudo aprobar receipt=${receiptId} order=${order.id}:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/**
 * Qué le falta al comprador para confirmar su pago manual, o null si alcanza. La captura
 * es opcional: Plin pide el nombre del titular (su aviso no trae código) y Yape acepta
 * el titular o el código de seguridad de 3 dígitos. Puro.
 */
export function confirmPaymentProblem(input: { method?: string | null; payerName?: string | null; securityCode?: string | null; hasFile: boolean }): string | null {
  if (input.hasFile) return null;
  const name = (input.payerName ?? "").trim();
  const code = String(input.securityCode ?? "").replace(/\D/g, "");
  if (String(input.method ?? "").toUpperCase() === "PLIN") {
    return name.length >= 3 ? null : "Escribe el nombre del titular de la cuenta con la que pagaste por Plin.";
  }
  if (name.length >= 3 || code.length === 3) return null;
  return "Escribe el nombre del titular o el código de seguridad de 3 dígitos de tu Yape.";
}

/**
 * El comprador confirma su pago manual: con el titular, el código de seguridad y/o la
 * captura (opcional; si viene, se lee con visión cuando el tenant tiene IA). Intenta el
 * matching y, si no aprueba, deja el pedido EN_REVISION (el worker reintenta y luego
 * avisa al dueño).
 */
export async function submitStoreReceipt(
  orderId: string,
  input: { mediaUrl?: string | null; payerName?: string | null; method?: string | null; securityCode?: string | null },
) {
  const order = await prisma.storeOrder.findUnique({ where: { id: orderId } });
  if (!order) throw new AppError("Pedido no encontrado", 404);
  if (order.paymentMethod === "CONTRA_ENTREGA") throw new AppError("Este pedido se paga al recibirlo", 409);
  if (order.paymentMethod !== "MANUAL") throw new AppError("Este pedido se paga con Mercado Pago", 409);
  if (order.status === "PAGADO" || order.status === "ENTREGADO") {
    return { status: order.status, mensaje: "Tu pago ya está confirmado ✅" };
  }
  const physical = isPhysicalOrder(order);
  if (order.status === "FALLIDO") throw new AppError("Este pedido ya fue cerrado. Escríbenos por WhatsApp.", 409);
  const companyId = order.companyId;

  const problem = confirmPaymentProblem({ method: input.method, payerName: input.payerName, securityCode: input.securityCode, hasFile: Boolean(input.mediaUrl) });
  if (problem) throw new AppError(problem, 400);
  const typedCode = String(input.securityCode ?? "").replace(/\D/g, "").slice(0, 3);

  // 1) Visión, solo si subió la captura (best-effort; requiere la key de IA del tenant).
  let meta: StoreReceiptMeta = { amountText: null, operationNumber: null, securityCode: null, isReceipt: null, description: null };
  try {
    const config = input.mediaUrl ? ((await buildBotConfig(companyId)) as { openai?: AiSettings }) : null;
    const ai = config?.openai;
    if (ai?.apiKey && input.mediaUrl) {
      const r = await readReceiptImage(ai, input.mediaUrl, { companyId, purpose: "comprobante" });
      if (r) meta = { amountText: r.amountText, operationNumber: r.operationNumber, securityCode: r.securityCode, isReceipt: r.isReceipt, description: r.description };
    }
  } catch (err) {
    console.warn(`[storefront] visión falló order=${order.id}:`, err instanceof Error ? err.message : err);
  }
  if (meta.isReceipt === false && !meta.amountText && !meta.securityCode && !meta.operationNumber) {
    throw new AppError("La imagen no parece un comprobante de pago. Sube la captura de la constancia de Yape/Plin.", 400);
  }

  // El código que escribió el comprador manda sobre el que lea la visión.
  if (typedCode.length === 3) meta = { ...meta, securityCode: typedCode };
  const payMethod = ["YAPE", "PLIN"].includes(String(input.method ?? "").toUpperCase()) ? String(input.method).toUpperCase() : null;
  const payerName = (input.payerName ?? "").trim().slice(0, 120) || order.payerName || null;
  await prisma.storeOrder.update({
    where: { id: order.id },
    data: {
      ...(input.mediaUrl ? { receiptMediaUrl: input.mediaUrl } : {}),
      payerName,
      recheckAttempts: 0,
      status: "PENDIENTE",
      metadata: { ...((order.metadata as object) ?? {}), receipt: meta, receiptUploadedAt: new Date().toISOString(), ...(payMethod ? { payMethod } : {}) },
    },
  });

  void cancelOrderEmails(order.id, "El comprador confirmó su pago");
  // Recorrido: este paso separa a quien solo llenó el formulario de quien dijo «ya pagué».
  void recordServerEvent({ companyId, type: "RECEIPT_SENT", order, meta: { method: payMethod ?? "YAPE", ...(input.mediaUrl ? { title: "con captura" } : {}) } });

  // 2) Matching inmediato.
  const approved = await tryMatchStoreOrder(order.id);
  if (approved) {
    const fresh = await prisma.storeOrder.findUnique({ where: { id: order.id }, select: { status: true } });
    return {
      status: fresh?.status ?? "PAGADO",
      mensaje: physical
        ? "¡Pago confirmado! ✅ Tu pedido quedó registrado. Te escribimos por WhatsApp."
        : "¡Pago confirmado! ✅ Te enviamos el acceso a tu correo.",
    };
  }

  // 3) Sin match: EN_REVISION; el worker reintenta y luego avisa al dueño.
  await prisma.storeOrder.update({ where: { id: order.id }, data: { status: "EN_REVISION" } });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_NEW, { storeOrderId: order.id, source: "storefront" });
  return {
    status: "EN_REVISION" as StoreOrderStatus,
    mensaje: physical
      ? "Recibimos tu confirmación. Validamos tu pago en unos minutos y te confirmamos tu pedido por WhatsApp."
      : "Recibimos tu confirmación. Validamos tu pago en unos minutos y te enviamos tu acceso.",
  };
}

/** Worker: reintenta el matching de pedidos EN_REVISION y avisa al dueño al agotar los intentos. */
export async function recheckStoreOrdersInReview(): Promise<void> {
  const cutoff = new Date(Date.now() - 55_000);
  const rows = await prisma.storeOrder.findMany({
    where: { status: "EN_REVISION", paymentMethod: "MANUAL", recheckAttempts: { lt: STORE_RECHECK_MAX }, updatedAt: { lte: cutoff } },
    select: { id: true, companyId: true },
    orderBy: { updatedAt: "asc" },
    take: 50,
  });
  for (const row of rows) {
    const approved = await tryMatchStoreOrder(row.id).catch(() => false);
    if (approved) continue;
    const updated = await prisma.storeOrder.update({
      where: { id: row.id },
      data: { recheckAttempts: { increment: 1 } },
    });
    if (updated.recheckAttempts >= STORE_RECHECK_MAX) await notifyOwnerOrderInReview(updated).catch(() => undefined);
  }

  // Tienda física: pedidos ya pagados cuyo pedido real no quedó registrado (falló o el
  // proceso se cortó a medias). Se reintenta con el mismo tope; el dueño ya fue avisado.
  const unsettled = await prisma.storeOrder.findMany({
    where: {
      status: "PAGADO",
      receiptId: { not: null },
      metadata: { path: ["kind"], equals: "PHYSICAL" },
      OR: [{ orderId: null }, { failureReason: { startsWith: SETTLE_FAILURE_PREFIX } }],
      recheckAttempts: { lt: STORE_RECHECK_MAX },
      updatedAt: { lte: cutoff },
    },
    select: { id: true },
    orderBy: { updatedAt: "asc" },
    take: 20,
  });
  for (const row of unsettled) {
    await prisma.storeOrder.update({ where: { id: row.id }, data: { recheckAttempts: { increment: 1 } } }).catch(() => undefined);
    await settlePhysicalOrder(row.id).catch(() => false);
  }
}

async function notifyOwnerOrderInReview(order: StoreOrderRow) {
  const companyId = order.companyId;
  const amountText = `${symbolFor(order.currency)} ${Number(order.amount).toFixed(2)}`;
  const panel = `${(env.FRONTEND_URL || "").replace(/\/$/, "")}/tienda-web?tab=pedidos`;
  const text =
    `🧾 Pedido de tu tienda web pendiente de revisión: *${order.productName}* · ${amountText} · ${order.name} (${buyerContact(order)})` +
    (order.payerName ? ` · pagó: ${order.payerName}` : "") +
    `. No encontré el pago automáticamente. Revisa el comprobante y apruébalo en el panel: ${panel}`;
  await notifyOwner(companyId, text);
  if (order.receiptMediaUrl) {
    const pay = await prisma.paymentConfig.findUnique({ where: { companyId }, select: { notificationPhone: true } });
    const to = (pay?.notificationPhone ?? "").replace(/\D/g, "");
    const sender = to ? await loadWhatsappSender(companyId) : null;
    if (sender && to) await sendMedia(sender, to, "image", order.receiptMediaUrl, "Comprobante subido por el comprador").catch(() => undefined);
  }
  await prisma.storeOrder.update({
    where: { id: order.id },
    data: { metadata: { ...((order.metadata as object) ?? {}), ownerNotifiedAt: new Date().toISOString() } },
  });
}

/** Panel: el dueño aprueba un pedido Yape/Plin (crea el comprobante APROBADO manual y entrega). */
export async function approveStoreOrder(companyId: string, orderId: string, input: { note?: string | null }) {
  const order = await prisma.storeOrder.findFirst({ where: { id: orderId, companyId } });
  if (!order) throw new AppError("Pedido no encontrado", 404);
  if (order.paymentMethod === "CONTRA_ENTREGA" || order.status === "CONFIRMADO") {
    throw new AppError("Este pedido es contra entrega: ya está registrado en Pedidos y se cobra desde ahí", 409);
  }
  if (order.paymentMethod !== "MANUAL") throw new AppError("Este pedido se cobra por Mercado Pago; se confirma solo", 409);
  if (order.status === "PAGADO" || order.status === "ENTREGADO") throw new AppError("El pedido ya está pagado", 409);
  if (order.status === "FALLIDO") throw new AppError("El pedido está cerrado como fallido", 409);
  const paid = Number(order.amount);
  const receipt = await prisma.paymentReceipt.create({
    data: {
      companyId,
      customerId: order.customerId,
      productId: order.productId,
      productIds: orderProductIds(order),
      amountExpected: String(paid),
      amountPaid: String(paid),
      currency: order.currency,
      status: "APROBADO",
      source: "manual",
      payerName: order.payerName || order.name,
      paymentSource: "yape_plin",
      mediaUrl: order.receiptMediaUrl,
      occurredAt: new Date(),
      validatedAt: new Date(),
      validationMode: "MANUAL",
      validationNote: input.note?.trim() || "Pago Yape/Plin de la tienda web aprobado por el negocio",
      metadata: { channel: "storefront", storeOrderId: order.id, email: order.email },
    },
  });
  socketService.emitToCompany(companyId, SOCKET_EVENTS.RECEIPT_NEW, { receiptId: receipt.id, source: "manual" });
  const result = await fulfillStoreOrder(order, receipt.id, { paid, payerName: order.payerName || order.name, providerLabel: "Yape/Plin (tienda web, aprobado por ti)" });
  // Otro camino lo confirmó al mismo tiempo (validación automática): el comprobante manual sobra.
  if ("duplicate" in result) await prisma.paymentReceipt.delete({ where: { id: receipt.id } }).catch(() => undefined);
  const fresh = await prisma.storeOrder.findUnique({ where: { id: order.id }, select: ORDER_ROW_SELECT });
  return serializeOrderRow(fresh!);
}

/** Panel: el dueño rechaza un pedido Yape/Plin (FALLIDO con motivo). */
export async function rejectStoreOrder(companyId: string, orderId: string, input: { reason?: string | null }) {
  const order = await prisma.storeOrder.findFirst({ where: { id: orderId, companyId } });
  if (!order) throw new AppError("Pedido no encontrado", 404);
  if (order.status === "PAGADO" || order.status === "ENTREGADO") throw new AppError("El pedido ya está pagado; no se puede rechazar", 409);
  if (order.orderId) throw new AppError("Este pedido ya está registrado en Pedidos; cancélalo desde ahí", 409);
  const fresh = await prisma.storeOrder.update({
    where: { id: order.id },
    data: { status: "FALLIDO", failureReason: `Rechazado: ${input.reason?.trim() || "comprobante no válido"}` },
    select: ORDER_ROW_SELECT,
  });
  void cancelOrderEmails(order.id, "Pedido rechazado");
  return serializeOrderRow(fresh);
}

// ---------------------------------------------------------------------------
// Archivos de entrega (enlaces firmados para los privados)
// ---------------------------------------------------------------------------

/** URL de descarga de un archivo: firmada (7 días) si es privado; pública si no. */
export function fileDownloadUrl(file: { id: string; url: string; privateDownload: boolean }, companyId: string, ref: string): string {
  if (!file.privateDownload) return file.url;
  return `${file.url}?t=${encodeURIComponent(signDownloadToken({ companyId, fileId: file.id, ref }))}`;
}

/** Archivos de entrega de los productos comprados (privados + marcados para correo), con enlace listo. */
export async function deliveryFileLinks(companyId: string, productIds: string[], ref: string) {
  const products = await prisma.product.findMany({
    where: { companyId, id: { in: productIds } },
    select: { id: true, name: true, files: { where: { OR: [{ privateDownload: true }, { sendByEmail: true }] }, orderBy: { sortOrder: "asc" } } },
  });
  return products.flatMap((p) =>
    p.files.map((f) => ({
      productName: p.name,
      name: f.originalName || f.description || `archivo.${f.extension || "bin"}`,
      url: fileDownloadUrl(f, companyId, ref),
      privado: f.privateDownload,
    })),
  );
}

// ---------------------------------------------------------------------------
// Analítica ligera (StoreEvent) y upsell post-compra
// ---------------------------------------------------------------------------

export const STORE_EVENT_TYPES = ["VIEW", "PRODUCT_VIEW", "ADD_TO_CART", "CHECKOUT", "WA_CLICK", "PURCHASE", "DOWNLOAD", "RESOURCE_VIEW", "EMAIL_CLICK"] as const;
// Los pasos nuevos del recorrido (videos, clic en «Comprar», método de pago, pago confirmado)
// se guardan igual, pero no entran en los contadores de arriba: los lee el recorrido.
export type StoreEventType = (typeof STORE_EVENT_TYPES)[number];
const STORE_EVENT_RETENTION_DAYS = 180;

/** Eventos enviados por el navegador (lote). Ignora tipos desconocidos; PURCHASE solo lo escribe el backend. */
export async function recordStoreEvents(slug: string, sessionId: string, events: JourneyEventInput[], visitorKey?: string | null) {
  const { company } = await resolveStore(slug);
  const sid = sessionId.trim().slice(0, 64);
  if (!sid) return { ok: true, saved: 0 };
  // Con visitante conocido, cada evento queda ligado a su anuncio y, si ya compró o dejó su número, a su ficha.
  const [who, toMeta] = await Promise.all([visitorContext(company.id, visitorKey), journeyToMeta(company.id)]);
  const rows = journeyRows(company.id, sid, events, { ...who, toMeta });
  if (rows.length) await prisma.storeEvent.createMany({ data: rows });
  return { ok: true, saved: rows.length };
}

async function recordPurchaseEvent(order: StoreOrderRow) {
  await recordServerEvent({ companyId: order.companyId, type: "PURCHASE", order, productIds: orderProductIds(order) });
}

/** Purga eventos antiguos (worker, una vez al día). */
export async function purgeOldStoreEvents(): Promise<number> {
  const r = await prisma.storeEvent.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - STORE_EVENT_RETENTION_DAYS * 86_400_000) } } });
  return r.count;
}

/** KPIs de la tienda en los últimos N días (panel + copiloto). */
export type StoreMetricsOpts = { days?: number; from?: string; to?: string; productId?: string | null };

/**
 * Métricas de la tienda por rango de días (YYYY-MM-DD en la zona horaria del negocio) o
 * por `days` hacia atrás, con filtro opcional por producto y el embudo ya armado.
 */
export async function storeMetrics(companyId: string, opts: StoreMetricsOpts | number = 30) {
  const o: StoreMetricsOpts = typeof opts === "number" ? { days: opts } : opts;
  const [company, storeCfg] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { timezone: true, currency: true, vertical: true } }),
    prisma.storefrontConfig.findUnique({ where: { companyId }, select: { physical: true } }),
  ]);
  const isPhysical = storeKindOf(company?.vertical, storeCfg?.physical) === "PHYSICAL";
  const tz = company?.timezone ?? "America/Lima";
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  const days = Math.min(365, Math.max(1, Math.round(o.days ?? 30)));
  const since = o.from && ymd.test(o.from) ? zonedDayBoundary(o.from, tz, false) : new Date(Date.now() - days * 86_400_000);
  const until = o.to && ymd.test(o.to) ? zonedDayBoundary(o.to, tz, true) : new Date();
  const productId = o.productId || null;
  const events = await prisma.storeEvent.findMany({
    where: { companyId, createdAt: { gte: since, lte: until } },
    select: { type: true, productId: true, sessionId: true },
  });
  const sessions = new Set<string>();
  const count: Record<StoreEventType, number> = { VIEW: 0, PRODUCT_VIEW: 0, ADD_TO_CART: 0, CHECKOUT: 0, WA_CLICK: 0, PURCHASE: 0, DOWNLOAD: 0, RESOURCE_VIEW: 0, EMAIL_CLICK: 0 };
  const buyers = new Set<string>();
  const byProduct = new Map<string, { vistas: number; carrito: number; checkouts: number; compras: number; whatsapp: number; muestras: number }>();
  for (const e of events) {
    // Con filtro de producto solo cuentan los eventos de ese producto (las visitas = sesiones que lo vieron).
    if (productId && e.productId !== productId) continue;
    sessions.add(e.sessionId);
    // Reproducir un video (principal o muestra) cuenta como muestra vista, igual que antes.
    const t = (e.type === "VIDEO_PLAY" || e.type === "SAMPLE_PLAY" ? "RESOURCE_VIEW" : e.type) as StoreEventType;
    if (t in count) count[t] += 1;
    if (t === "PURCHASE") buyers.add(e.sessionId);
    if (e.productId) {
      let p = byProduct.get(e.productId);
      if (!p) {
        p = { vistas: 0, carrito: 0, checkouts: 0, compras: 0, whatsapp: 0, muestras: 0 };
        byProduct.set(e.productId, p);
      }
      if (t === "PRODUCT_VIEW") p.vistas += 1;
      else if (t === "ADD_TO_CART") p.carrito += 1;
      else if (t === "CHECKOUT") p.checkouts += 1;
      else if (t === "PURCHASE") p.compras += 1;
      else if (t === "WA_CLICK") p.whatsapp += 1;
      else if (t === "RESOURCE_VIEW") p.muestras += 1;
    }
  }
  const orderWhere = { companyId, createdAt: { gte: since, lte: until }, ...(productId ? { productIds: { has: productId } } : {}) };
  const [orders, pending, names] = await Promise.all([
    // Compras: digital entregado, o físico pagado o confirmado con su pedido real vigente.
    prisma.storeOrder.findMany({
      where: { ...orderWhere, ...PURCHASED_STORE_ORDER },
      select: { amount: true, orderTotal: true, currency: true, order: { select: { totalAmount: true, advanceAmount: true, paidAmount: true } } },
    }),
    prisma.storeOrder.findMany({ where: { ...orderWhere, status: { in: ["PENDIENTE", "EN_REVISION"] } }, select: { amount: true, orderTotal: true, currency: true } }),
    byProduct.size
      ? prisma.product.findMany({ where: { companyId, id: { in: [...byProduct.keys()] } }, select: { id: true, name: true } })
      : Promise.resolve([] as { id: string; name: string }[]),
  ]);
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  // En físico el valor de la venta es el total del pedido (`amount` es solo lo pagado en la
  // web: el adelanto, o 0 en contra entrega). En digital `orderTotal` no existe.
  const valueOf = (o2: { amount: unknown; orderTotal: unknown }) => Number(o2.orderTotal ?? o2.amount);
  const ingresos = orders.reduce((acc, o2) => acc + valueOf(o2), 0);
  const currency = orders[0]?.currency ?? pending[0]?.currency ?? company?.currency ?? "PEN";
  const pendMonto = pending.reduce((acc, o2) => acc + valueOf(o2), 0);
  // Físico: cuánto de esas ventas ya entró y cuánto falta cobrar (saldos y contra entrega).
  const cobrado = orders.reduce((acc, o2) => acc + (o2.order ? (moneyOf(o2.order)?.paid ?? 0) : valueOf(o2)), 0);
  const porCobrar = Math.max(0, ingresos - cobrado);
  const visitas = sessions.size;
  const money = (n: number) => `${symbolFor(currency)} ${n.toFixed(2)}`;
  // Embudo: cada paso con % del paso anterior y % de las visitas (para que se note dónde se cae).
  const steps = [
    { id: "visitas", label: "Visitas", value: visitas, fuente: "Sesiones únicas que abrieron la tienda" },
    { id: "vistas", label: "Vistas de producto", value: count.PRODUCT_VIEW, fuente: "Aperturas de una ficha (PRODUCT_VIEW)" },
    { id: "carrito", label: "Agregaron al carrito", value: count.ADD_TO_CART, fuente: "Clics en «Agregar» (ADD_TO_CART)" },
    { id: "checkout", label: "Iniciaron el pago", value: count.CHECKOUT, fuente: "Pulsaron «Pagar» (CHECKOUT)" },
    { id: "compras", label: "Compras", value: orders.length, fuente: isPhysical ? "Pedidos pagados o confirmados" : "Pedidos entregados" },
  ];
  const embudo = steps.map((st, i) => ({
    ...st,
    pctPrev: i === 0 ? null : steps[i - 1].value > 0 ? Number(((st.value / steps[i - 1].value) * 100).toFixed(1)) : null,
    pctVisitas: i === 0 ? null : visitas > 0 ? Number(((st.value / visitas) * 100).toFixed(1)) : null,
  }));
  return {
    dias: days,
    rango: { from: since.toISOString(), to: until.toISOString() },
    productId,
    tipo: isPhysical ? ("PHYSICAL" as const) : ("DIGITAL" as const),
    visitas,
    vistasProducto: count.PRODUCT_VIEW,
    agregadosAlCarrito: count.ADD_TO_CART,
    checkouts: count.CHECKOUT,
    clicsWhatsApp: count.WA_CLICK,
    compras: orders.length,
    descargas: count.DOWNLOAD,
    clicsCorreo: count.EMAIL_CLICK,
    ingresos: Number(ingresos.toFixed(2)),
    ingresosText: money(ingresos),
    ticketPromedio: orders.length ? Number((ingresos / orders.length).toFixed(2)) : 0,
    ticketPromedioText: money(orders.length ? ingresos / orders.length : 0),
    // Solo tienda física: `ingresos` es el valor de los pedidos; aquí va lo ya cobrado y lo que falta.
    ...(isPhysical
      ? { cobrado: Number(cobrado.toFixed(2)), cobradoText: money(cobrado), porCobrar: Number(porCobrar.toFixed(2)), porCobrarText: money(porCobrar) }
      : {}),
    pendientes: { pedidos: pending.length, monto: Number(pendMonto.toFixed(2)), montoText: money(pendMonto) },
    conversion: visitas > 0 ? Number(((buyers.size / visitas) * 100).toFixed(1)) : null,
    embudo,
    // Buscador «¿Está tu canción?»: uso, resultados, clics, conversión y lo más buscado.
    buscador: await songSearchMetrics(companyId, since, until, productId).catch(() => null),
    // Por anuncio (solo visitas con visitante conocido): visitas → carrito → checkout → confirmó → compra.
    porAnuncio: productId ? [] : await storeAdFunnel(companyId, since, until).catch(() => []),
    porProducto: [...byProduct.entries()]
      .map(([pid, m]) => ({ productId: pid, name: nameOf.get(pid) ?? "(producto eliminado)", ...m }))
      .sort((a, b) => b.compras - a.compras || b.vistas - a.vistas)
      .slice(0, 20),
  };
}

/**
 * Borra un pedido (pruebas) con lo relacionado: sus correos programados/enviados, sus eventos
 * de analítica y el comprobante que creó, si nada más lo referencia. No toca cliente ni chat.
 */
export async function deleteStoreOrder(companyId: string, orderId: string) {
  const order = await prisma.storeOrder.findFirst({
    where: { id: orderId, companyId },
    select: { id: true, receiptId: true, productName: true, orderId: true },
  });
  if (!order) throw new AppError("Pedido no encontrado", 404);
  // Con pedido real, el dinero y el stock viven en Pedidos: se gestiona desde ahí.
  if (order.orderId) throw new AppError("Este pedido ya está registrado en Pedidos. Elimínalo o cancélalo desde Pedidos.", 409);
  const [emails, events] = await Promise.all([
    prisma.storeEmail.deleteMany({ where: { companyId, orderId } }),
    prisma.storeEvent.deleteMany({ where: { companyId, orderId } }),
  ]);
  await prisma.storeOrder.delete({ where: { id: orderId } });
  let comprobante: "borrado" | "conservado" | "ninguno" = "ninguno";
  if (order.receiptId) {
    try {
      await prisma.paymentReceipt.delete({ where: { id: order.receiptId } });
      comprobante = "borrado";
    } catch {
      comprobante = "conservado";
    }
  }
  return { ok: true, pedido: order.productName, correos: emails.count, eventos: events.count, comprobante };
}

/** Producto relacionado (cross-sell del producto comprado) si está visible en la tienda. */
async function upsellFor(companyId: string, productIds: string[], cfgProductIds: string[]) {
  const [company, bought] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { currency: true, timezone: true } }),
    prisma.product.findMany({ where: { companyId, id: { in: productIds } }, select: { id: true, digitalDelivery: { select: { crossSellProductId: true, crossSellPitch: true, crossSellPitchMediaUrl: true, crossSellPitchMediaType: true } } } }),
  ]);
  if (!company) return null;
  for (const b of bought) {
    const crossId = b.digitalDelivery?.crossSellProductId;
    if (!crossId || productIds.includes(crossId)) continue;
    const [cross] = await eligibleProducts(companyId, cfgProductIds).then((rows) => rows.filter((p) => p.id === crossId));
    if (!cross) continue;
    const bot = mapBotProduct(cross, { currencySymbol: symbolFor(company.currency), timezone: company.timezone });
    const ovCfg = await prisma.storefrontConfig.findUnique({ where: { companyId }, select: { productOverrides: true } });
    const img = storeImageOf(cross, overridesOf(ovCfg ?? {})[cross.id]);
    const pitchMedia = (b.digitalDelivery?.crossSellPitchMediaUrl ?? "").trim();
    const pitchIsImage = pitchMedia && (b.digitalDelivery?.crossSellPitchMediaType ?? "").toLowerCase().includes("image");
    return {
      id: cross.id,
      slug: cross.slug,
      name: cross.name,
      priceText: bot.priceText ?? bot.price,
      regularPriceText: bot.regularPriceText,
      shortDescription: bot.shortDescription,
      image: pitchIsImage ? pitchMedia : img,
      pitch: (b.digitalDelivery?.crossSellPitch ?? "").trim() || null,
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Cupones de descuento
// ---------------------------------------------------------------------------

export function normalizeCouponCode(code: string): string {
  return code.trim().toUpperCase().replace(/\s+/g, "").slice(0, 30);
}

type CouponResult = { couponId: string; code: string; type: string; value: number; discount: number };

/** Valida un cupón para unos productos y un subtotal. Lanza 400 con el motivo si no aplica. */
export async function validateCoupon(companyId: string, codeRaw: string, productIds: string[], subtotal: number): Promise<CouponResult> {
  const code = normalizeCouponCode(codeRaw);
  if (!code) throw new AppError("Escribe el código del cupón", 400);
  const c = await prisma.coupon.findUnique({ where: { companyId_code: { companyId, code } } });
  if (!c || !c.active) throw new AppError("Ese cupón no existe o ya no está activo", 400);
  if (c.expiresAt && c.expiresAt.getTime() < Date.now()) throw new AppError("Ese cupón ya venció", 400);
  if (c.maxUses !== null && c.uses >= c.maxUses) throw new AppError("Ese cupón ya alcanzó su límite de usos", 400);
  if (c.productIds.length && !productIds.some((id) => c.productIds.includes(id))) {
    throw new AppError("Ese cupón no aplica a los productos elegidos", 400);
  }
  const value = Number(c.value);
  const discount = c.type === "FIXED" ? Math.min(value, subtotal) : Math.min(subtotal, (subtotal * value) / 100);
  return { couponId: c.id, code: c.code, type: c.type, value, discount: Number(discount.toFixed(2)) };
}

/** Público: previsualiza el descuento de un cupón para el carrito actual. */
export async function previewCoupon(slug: string, code: string, productIds: string[], items?: StoreCartItemInput[] | null) {
  const { company, cfg, kind } = await resolveStore(slug);
  if (kind === "PHYSICAL") {
    // Físico: el cupón descuenta sobre los productos con cantidades (después del descuento por cantidad, antes del envío).
    if (!code.trim()) throw new AppError("Escribe el código del cupón", 400);
    const pricing = await pricePhysicalCart(company, cfg, { items: cartItemsOf({ items, productIds }), coupon: code }, { checkVariants: false });
    const r = pricing.coupon as NonNullable<PhysicalCartPricing["coupon"]>;
    const sym = symbolFor(company.currency);
    return {
      valid: true,
      code: r.code,
      discount: r.discount,
      discountText: `${sym} ${r.discount.toFixed(2)}`,
      total: pricing.productsTotal,
      totalText: `${sym} ${pricing.productsTotal.toFixed(2)}`,
      descripcion: r.type === "PERCENT" ? `${r.value}% de descuento` : `${sym} ${r.value.toFixed(2)} de descuento`,
    };
  }
  const eligible = await eligibleProducts(company.id, cfg.productIds, kind);
  const chosen = eligible.filter((p) => productIds.includes(p.id));
  if (!chosen.length) throw new AppError("Producto no disponible", 404);
  const symbol = symbolFor(company.currency);
  const subtotal = chosen.reduce((acc, p) => acc + parsePrice(mapBotProduct(p, { currencySymbol: symbol, timezone: company.timezone }).price), 0);
  const r = await validateCoupon(company.id, code, chosen.map((p) => p.id), subtotal);
  const total = Number((subtotal - r.discount).toFixed(2));
  return {
    valid: true,
    code: r.code,
    discount: r.discount,
    discountText: `${symbol} ${r.discount.toFixed(2)}`,
    total,
    totalText: `${symbol} ${total.toFixed(2)}`,
    descripcion: r.type === "PERCENT" ? `${r.value}% de descuento` : `${symbol} ${r.value.toFixed(2)} de descuento`,
  };
}

/** Al pagar: cuenta el uso del cupón una sola vez por pedido. */
async function consumeCoupon(order: StoreOrderRow) {
  const md = (order.metadata ?? {}) as { coupon?: { couponId?: string }; couponCounted?: boolean };
  if (!md.coupon?.couponId || md.couponCounted) return;
  await prisma.coupon.update({ where: { id: md.coupon.couponId }, data: { uses: { increment: 1 } } }).catch(() => undefined);
  await prisma.storeOrder.update({ where: { id: order.id }, data: { metadata: { ...(md as object), couponCounted: true } } }).catch(() => undefined);
}

// Panel: CRUD
function serializeCoupon(c: { id: string; code: string; type: string; value: unknown; productIds: string[]; maxUses: number | null; uses: number; expiresAt: Date | null; active: boolean; createdAt: Date }) {
  return { id: c.id, code: c.code, type: c.type, value: Number(c.value), productIds: c.productIds, maxUses: c.maxUses, uses: c.uses, expiresAt: c.expiresAt, active: c.active, createdAt: c.createdAt };
}

export async function listCoupons(companyId: string) {
  const rows = await prisma.coupon.findMany({ where: { companyId }, orderBy: { createdAt: "desc" } });
  return rows.map(serializeCoupon);
}

export async function createCoupon(
  companyId: string,
  data: { code: string; type: "PERCENT" | "FIXED"; value: number; productIds?: string[]; maxUses?: number | null; expiresAt?: string | null; active?: boolean },
) {
  const code = normalizeCouponCode(data.code);
  if (code.length < 3) throw new AppError("El código debe tener al menos 3 caracteres", 400);
  if (data.type === "PERCENT" && (data.value <= 0 || data.value > 100)) throw new AppError("El porcentaje debe estar entre 1 y 100", 400);
  if (data.type === "FIXED" && data.value <= 0) throw new AppError("El monto debe ser mayor a 0", 400);
  try {
    const c = await prisma.coupon.create({
      data: {
        companyId,
        code,
        type: data.type,
        value: new Prisma.Decimal(data.value.toFixed(2)),
        productIds: data.productIds ?? [],
        maxUses: data.maxUses ?? null,
        expiresAt: data.expiresAt ? new Date(data.expiresAt) : null,
        active: data.active ?? true,
      },
    });
    return serializeCoupon(c);
  } catch (err) {
    if ((err as { code?: string })?.code === "P2002") throw new AppError("Ya existe un cupón con ese código", 409);
    throw err;
  }
}

export async function updateCoupon(
  companyId: string,
  id: string,
  data: { active?: boolean; maxUses?: number | null; expiresAt?: string | null; productIds?: string[] },
) {
  const c = await prisma.coupon.findFirst({ where: { id, companyId } });
  if (!c) throw new AppError("Cupón no encontrado", 404);
  const u = await prisma.coupon.update({
    where: { id },
    data: {
      ...(data.active !== undefined ? { active: data.active } : {}),
      ...(data.maxUses !== undefined ? { maxUses: data.maxUses } : {}),
      ...(data.expiresAt !== undefined ? { expiresAt: data.expiresAt ? new Date(data.expiresAt) : null } : {}),
      ...(data.productIds !== undefined ? { productIds: data.productIds } : {}),
    },
  });
  return serializeCoupon(u);
}

export async function deleteCoupon(companyId: string, id: string) {
  const c = await prisma.coupon.findFirst({ where: { id, companyId } });
  if (!c) throw new AppError("Cupón no encontrado", 404);
  await prisma.coupon.delete({ where: { id } });
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Panel del tenant
// ---------------------------------------------------------------------------

/** Campos JSON de venta resueltos con defaults (para el panel y el copiloto). */
function resolvedSales(cfg: { emailReminders: unknown; announcement: unknown; volumePricing: unknown; salesSettings: unknown }, kind: StoreKind) {
  const emailReminders: EmailReminders = emailRemindersOf(cfg.emailReminders, kind);
  return { emailReminders, announcement: announcementOf(cfg.announcement), volumePricing: volumePricingOf(cfg.volumePricing) as VolumePricing, salesSettings: salesSettingsOf(cfg.salesSettings) };
}

export async function getStorefrontConfig(companyId: string) {
  const cfg =
    (await prisma.storefrontConfig.findUnique({ where: { companyId } })) ??
    (await prisma.storefrontConfig.create({ data: { companyId } }));
  const kind = await companyStoreKind(companyId, cfg.physical ?? null);
  return { ...cfg, ...resolvedSales(cfg, kind), physical: physicalSettingsOf(cfg.physical), status: await storefrontStatus(companyId, cfg.enabled) };
}

/**
 * Línea de WhatsApp por la que la tienda le escribe al comprador (confirmación del
 * pedido y entrega). null = la principal: lo de siempre, y también cuando la línea
 * elegida ya no existe o está apagada.
 */
export async function storeLineId(companyId: string): Promise<string | null> {
  if (!(await companyHasLines(companyId))) return null;
  const [cfg, lines, mainConnected] = await Promise.all([
    prisma.storefrontConfig.findUnique({ where: { companyId }, select: { whatsappLineId: true } }),
    listLines(companyId),
    mainLineConnected(companyId),
  ]);
  return pickStoreLine({ preferredId: cfg?.whatsappLineId ?? null, mainConnected, lines });
}

/**
 * Por qué número escribe la tienda (null = la línea principal). Siempre una línea
 * CONECTADA: la elegida en la tienda si está conectada; si no, la principal; y si la
 * principal está caída, la siguiente línea conectada. Así el cliente que nace en la tienda
 * no queda en un número que no puede enviar. `mainConnected` null = no se pudo saber
 * (se trata como conectada, igual que antes). Puro.
 */
export function pickStoreLine(input: {
  preferredId: string | null;
  mainConnected: boolean | null;
  lines: Array<{ id: string; isActive: boolean; account: string | null; archivedAt: Date | null; connected: boolean }>;
}): string | null {
  const usable = input.lines.filter((l) => l.isActive && !!l.account && !l.archivedAt && l.connected);
  const preferred = input.preferredId ? usable.find((l) => l.id === input.preferredId) : undefined;
  if (preferred) return preferred.id;
  if (input.mainConnected !== false) return null;
  return usable[0]?.id ?? null;
}

const MAIN_STATUS_TTL_MS = 60_000;
const mainStatus = new Map<string, { at: number; connected: boolean | null }>();

/** ¿El número principal está conectado? null si no se pudo saber. Se recuerda un minuto. */
async function mainLineConnected(companyId: string): Promise<boolean | null> {
  const hit = mainStatus.get(companyId);
  if (hit && Date.now() - hit.at < MAIN_STATUS_TTL_MS) return hit.connected;
  let connected: boolean | null = null;
  try {
    const config = await prisma.whatsappConfig.findUnique({ where: { companyId }, select: { provider: true, apiUrl: true, secret: true, account: true, isActive: true } });
    if (!config || !config.isActive) connected = false;
    else if (config.provider !== "SMSTOOLS") connected = true;
    else if (config.apiUrl && config.secret && config.account) {
      const accounts = await smsTools.getAccounts({ apiUrl: config.apiUrl, secret: config.secret }, 1, 100);
      connected = isConnectedStatus(accounts.find((a) => a.unique === config.account)?.status);
    }
  } catch {
    connected = null; // el proveedor no respondió: no se concluye nada
  }
  mainStatus.set(companyId, { at: Date.now(), connected });
  return connected;
}

export async function updateStorefrontConfig(
  companyId: string,
  data: {
    enabled?: boolean;
    title?: string | null;
    tagline?: string | null;
    accentColor?: string | null;
    logoUrl?: string | null;
    whatsappNumber?: string | null;
    /** Línea adicional por la que la tienda escribe al comprador. null = principal. */
    whatsappLineId?: string | null;
    productIds?: string[];
    manualPaymentsEnabled?: boolean;
    heroSlides?: {
      productId: string;
      kicker?: string;
      headline?: string;
      sub?: string;
      imageUrl?: string | null;
      bg?: string | null;
      style?: string;
      highlight?: string;
      bullets?: string[];
      socialProof?: string;
      accentColor?: string | null;
      ctaColor?: string | null;
      ctaLabel?: string;
    }[];
    carouselAutoplay?: boolean;
    carouselIntervalSec?: number;
    showOldPrice?: boolean;
    trustItems?: TrustItem[] | null;
    faqs?: StoreFaq[];
    footerTagline?: string | null;
    productOverrides?: Record<string, ProductOverride | null>;
    emailReminders?: unknown;
    announcement?: unknown;
    volumePricing?: unknown;
    salesSettings?: unknown;
    /** Tienda de productos físicos (solo rubro comercial): { enabled, codEnabled, maxQtyPerItem, autoConfirm, confirmMessage, agentShareLinks }. */
    physical?: unknown;
    /** true = el panel manda la config completa (reemplaza); false/omitido = parcial, se fusiona con lo guardado (copiloto). */
    replace?: boolean;
  },
) {
  // Modo fusión (copiloto): lo que no venga se conserva; null borra; listas reemplazan.
  const mergeable = data.productOverrides !== undefined || data.salesSettings !== undefined || data.announcement !== undefined || data.volumePricing !== undefined || data.emailReminders !== undefined || data.physical !== undefined;
  if (!data.replace && mergeable) {
    const cur = await prisma.storefrontConfig.findUnique({ where: { companyId }, select: { productOverrides: true, salesSettings: true, announcement: true, volumePricing: true, emailReminders: true, physical: true } });
    const merged = { ...data };
    if (data.productOverrides !== undefined) {
      const current = overridesOf(cur ?? {});
      const next: Record<string, ProductOverride | null> = { ...current };
      for (const [pid, ov] of Object.entries(data.productOverrides)) {
        if (ov === null) delete next[pid];
        else next[pid] = deepMergeJson(current[pid] ?? {}, ov) as ProductOverride;
      }
      merged.productOverrides = next;
    }
    if (data.salesSettings !== undefined) merged.salesSettings = deepMergeJson(cur?.salesSettings ?? {}, data.salesSettings);
    if (data.announcement !== undefined) merged.announcement = deepMergeJson(cur?.announcement ?? {}, data.announcement);
    if (data.volumePricing !== undefined) merged.volumePricing = deepMergeJson(cur?.volumePricing ?? {}, data.volumePricing);
    if (data.physical !== undefined) merged.physical = deepMergeJson(cur?.physical ?? {}, data.physical);
    if (data.emailReminders !== undefined) {
      // Lo que el negocio no personalizó parte de los textos de su tipo de tienda.
      const kind = await companyStoreKind(companyId, merged.physical ?? cur?.physical ?? null);
      merged.emailReminders = deepMergeJson(emailRemindersOf(cur?.emailReminders, kind), data.emailReminders);
    }
    data = merged;
  }
  const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
  const isOwnUpload = (u: string) => u.startsWith(`${base}/uploads/`);
  if (data.logoUrl && !isOwnUpload(data.logoUrl)) throw new AppError("El logo debe ser un archivo subido a FlowApp", 400);
  // Tipo de tienda con el que quedará la config tras este guardado (decide qué productos son válidos).
  const nextKind = data.heroSlides !== undefined || data.productOverrides !== undefined ? await companyStoreKind(companyId, data.physical) : "DIGITAL";
  const eligibleRows = data.heroSlides !== undefined || data.productOverrides !== undefined ? await eligibleProducts(companyId, [], nextKind) : [];
  const emailKind: StoreKind = data.emailReminders !== undefined ? await companyStoreKind(companyId, data.physical) : "DIGITAL";
  let productOverrides: ProductOverrides | undefined;
  if (data.productOverrides !== undefined) {
    productOverrides = {};
    for (const [pid, ov] of Object.entries(data.productOverrides)) {
      const prod = eligibleRows.find((p) => p.id === pid);
      if (!prod || !ov) continue;
      const own = prod.files.some((f) => f.url === ov.imageUrl);
      if (ov.imageUrl && !own && !isOwnUpload(ov.imageUrl)) throw new AppError("La portada debe ser un archivo subido a FlowApp", 400);
      const categories = categoriesOf({ categories: ov.categories ?? null, category: ov.category ?? null }, null).map((c) => c.slice(0, 40));
      const media: StoreMediaItem[] = [];
      for (const m of (ov.media ?? []).slice(0, 12)) {
        if (!m || typeof m.url !== "string") continue;
        const url = m.url.trim();
        if (!url) continue;
        if (!isOwnUpload(url) || url.includes("/api/public/dl/")) throw new AppError("Los recursos deben ser archivos públicos subidos a FlowApp", 400);
        media.push({
          url,
          type: MEDIA_TYPES.includes(m.type) ? m.type : "OTHER",
          title: (m.title ?? "").trim().slice(0, 80) || null,
          description: (m.description ?? "").trim().slice(0, 200) || null,
          ...(m.cta === true ? { cta: true, ctaLabel: (m.ctaLabel ?? "").trim().slice(0, 40) || null } : {}),
        });
      }
      const productImages = new Set(prod.files.filter((f) => f.type === "IMAGE").map((f) => f.url));
      const hiddenImages = Array.from(new Set((ov.hiddenImages ?? []).filter((u) => typeof u === "string" && productImages.has(u))));
      const imageUrl = ov.imageUrl && !hiddenImages.includes(ov.imageUrl) ? ov.imageUrl : null;
      const landing = sanitizeLanding(ov.landing, { isOwnUpload, productFileUrls: new Set(prod.files.map((f) => f.url)), productId: pid, eligibleIds: new Set(eligibleRows.map((p) => p.id)) });
      const songSearch = sanitizeSongSearch(ov.songSearch);
      const clean: ProductOverride = {
        ...(landing ? { landing } : {}),
        ...(songSearch ? { songSearch } : {}),
        ...(imageUrl ? { imageUrl } : {}),
        ...(hiddenImages.length ? { hiddenImages } : {}),
        ...(categories.length ? { categories } : {}),
        ...(ov.shortDescription?.trim() ? { shortDescription: ov.shortDescription.trim().slice(0, 160) } : {}),
        ...(typeof ov.sortOrder === "number" && Number.isFinite(ov.sortOrder) ? { sortOrder: Math.round(ov.sortOrder) } : {}),
        ...(media.length ? { media } : {}),
      };
      if (Object.keys(clean).length) productOverrides[pid] = clean;
    }
    // Modo fusión: conserva tal cual los overrides de productos que hoy no son elegibles (no se pierden si vuelven).
    if (!data.replace) {
      for (const [pid, ov] of Object.entries(data.productOverrides)) {
        if (ov && !productOverrides[pid] && !eligibleRows.some((p) => p.id === pid)) productOverrides[pid] = ov;
      }
    }
  }
  let heroSlides: HeroSlide[] | undefined;
  if (data.heroSlides !== undefined) {
    const eligible = new Set(eligibleRows.map((p) => p.id));
    heroSlides = data.heroSlides.slice(0, 5).map((sl) => {
      if (!eligible.has(sl.productId)) throw new AppError("Un slide apunta a un producto que no está listo para la tienda", 400);
      if (sl.imageUrl && !isOwnUpload(sl.imageUrl)) throw new AppError("La imagen del banner debe ser un archivo subido a FlowApp", 400);
      const hex = (v: string | null | undefined) => (v && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null);
      return {
        productId: sl.productId,
        kicker: (sl.kicker ?? "").trim().slice(0, 40),
        headline: (sl.headline ?? "").trim().slice(0, 120),
        sub: (sl.sub ?? "").trim().slice(0, 240),
        imageUrl: sl.imageUrl || null,
        bg: hex(sl.bg),
        style: HERO_STYLES.includes(sl.style as HeroSlideStyle) ? (sl.style as HeroSlideStyle) : "ambiente",
        highlight: (sl.highlight ?? "").trim().slice(0, 60),
        bullets: (sl.bullets ?? []).map((x) => String(x ?? "").trim().slice(0, 60)).filter(Boolean).slice(0, 3),
        socialProof: (sl.socialProof ?? "").trim().slice(0, 40),
        accentColor: hex(sl.accentColor),
        ctaColor: hex(sl.ctaColor),
        ctaLabel: (sl.ctaLabel ?? "").trim().slice(0, 30),
      };
    });
  }
  const trustItems =
    data.trustItems === undefined
      ? undefined
      : data.trustItems === null
        ? null
        : data.trustItems.slice(0, 4).map((t) => ({ icon: (t.icon ?? "").trim().slice(0, 4) || null, title: (t.title ?? "").trim().slice(0, 60), sub: (t.sub ?? "").trim().slice(0, 140) }));
  const faqs = data.faqs === undefined ? undefined : data.faqs.slice(0, 10).map((f) => ({ question: (f.question ?? "").trim().slice(0, 200), answer: (f.answer ?? "").trim().slice(0, 1000) })).filter((f) => f.question && f.answer);
  const extra = {
    ...(heroSlides !== undefined ? { heroSlides: heroSlides as unknown as Prisma.InputJsonValue } : {}),
    ...(data.carouselAutoplay !== undefined ? { carouselAutoplay: data.carouselAutoplay } : {}),
    ...(data.carouselIntervalSec !== undefined ? { carouselIntervalSec: Math.min(12, Math.max(3, Math.round(data.carouselIntervalSec))) } : {}),
    ...(data.showOldPrice !== undefined ? { showOldPrice: data.showOldPrice } : {}),
    ...(trustItems !== undefined ? { trustItems: trustItems === null ? Prisma.DbNull : (trustItems as unknown as Prisma.InputJsonValue) } : {}),
    ...(faqs !== undefined ? { faqs: faqs as unknown as Prisma.InputJsonValue } : {}),
    ...(data.footerTagline !== undefined ? { footerTagline: data.footerTagline?.trim().slice(0, 160) || null } : {}),
    ...(productOverrides !== undefined ? { productOverrides: productOverrides as unknown as Prisma.InputJsonValue } : {}),
    ...(data.emailReminders !== undefined ? { emailReminders: sanitizeEmailReminders(data.emailReminders, emailKind) as unknown as Prisma.InputJsonValue } : {}),
    ...(data.announcement !== undefined ? { announcement: sanitizeAnnouncement(data.announcement) as unknown as Prisma.InputJsonValue } : {}),
    ...(data.volumePricing !== undefined ? { volumePricing: sanitizeVolumePricing(data.volumePricing) as unknown as Prisma.InputJsonValue } : {}),
    ...(data.salesSettings !== undefined ? { salesSettings: sanitizeSalesSettings(data.salesSettings) as unknown as Prisma.InputJsonValue } : {}),
    ...(data.physical !== undefined ? { physical: sanitizePhysicalSettings(data.physical) as unknown as Prisma.InputJsonValue } : {}),
  };
  if (data.enabled === true) {
    const st = await storefrontStatus(companyId, true);
    if (!st.slugValido) throw new AppError(`No se puede activar: ${st.slugProblema}`, 409);
  }
  if (data.whatsappLineId) {
    const line = await getLine(companyId, data.whatsappLineId);
    if (!line || line.archivedAt) throw new AppError("Esa línea de WhatsApp no existe.", 400);
  }
  const cfg = await prisma.storefrontConfig.upsert({
    where: { companyId },
    update: {
      ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
      ...(data.title !== undefined ? { title: data.title?.trim() || null } : {}),
      ...(data.tagline !== undefined ? { tagline: data.tagline?.trim() || null } : {}),
      ...(data.accentColor !== undefined ? { accentColor: data.accentColor || null } : {}),
      ...(data.logoUrl !== undefined ? { logoUrl: data.logoUrl || null } : {}),
      ...(data.whatsappNumber !== undefined ? { whatsappNumber: data.whatsappNumber?.replace(/\D/g, "") || null } : {}),
      ...(data.whatsappLineId !== undefined ? { whatsappLineId: data.whatsappLineId || null } : {}),
      ...(data.productIds !== undefined ? { productIds: data.productIds } : {}),
      ...(data.manualPaymentsEnabled !== undefined ? { manualPaymentsEnabled: data.manualPaymentsEnabled } : {}),
      ...extra,
    },
    create: {
      companyId,
      enabled: data.enabled ?? false,
      title: data.title?.trim() || null,
      tagline: data.tagline?.trim() || null,
      accentColor: data.accentColor || null,
      logoUrl: data.logoUrl || null,
      whatsappNumber: data.whatsappNumber?.replace(/\D/g, "") || null,
      whatsappLineId: data.whatsappLineId || null,
      productIds: data.productIds ?? [],
      manualPaymentsEnabled: data.manualPaymentsEnabled ?? true,
      ...extra,
    },
  });
  tlsAskCache.clear();
  const kind = await companyStoreKind(companyId, cfg.physical ?? null);
  return { ...cfg, ...resolvedSales(cfg, kind), physical: physicalSettingsOf(cfg.physical), status: await storefrontStatus(companyId, cfg.enabled) };
}

/**
 * Tipo de tienda de una empresa (panel, Copiloto, agente). `physicalOverride` permite
 * evaluar el tipo con unos ajustes que todavía no se guardaron.
 */
export async function companyStoreKind(companyId: string, physicalOverride?: unknown): Promise<StoreKind> {
  const [company, cfg] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { vertical: true } }),
    physicalOverride === undefined ? prisma.storefrontConfig.findUnique({ where: { companyId }, select: { physical: true } }) : null,
  ]);
  return storeKindOf(company?.vertical, physicalOverride === undefined ? cfg?.physical : physicalOverride);
}

/** Checklist de requisitos de la tienda (para el panel y el copiloto). */
export async function storefrontStatus(companyId: string, enabled: boolean) {
  const [company, pc, ent, cfg] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { slug: true, currency: true, timezone: true, vertical: true } }),
    prisma.paymentConfig.findUnique({
      where: { companyId },
      select: { enabled: true, paymentMode: true, mpEnabled: true, mpAccessToken: true, mpStoreEnabled: true, methods: { select: { method: true } } },
    }),
    getEntitlements(companyId),
    prisma.storefrontConfig.findUnique({ where: { companyId }, select: { productIds: true, manualPaymentsEnabled: true, productOverrides: true, physical: true } }),
  ]);
  const physical = physicalSettingsOf(cfg?.physical);
  const kind = storeKindOf(company?.vertical, cfg?.physical);
  const isPhysical = kind === "PHYSICAL";
  const symbol = symbolFor(company?.currency ?? "PEN");
  const overrides = overridesOf(cfg ?? {});
  const slug = company?.slug ?? "";
  const slugProblema = storeSlugProblem(slug);
  // TODOS los elegibles (no filtrados por la selección): la lista del panel debe mostrar
  // también los ocultos para poder volver a activarlos; la visibilidad la decide productIds.
  const eligible = await eligibleProducts(companyId, [], kind);
  // Digital: productos que no entran por no tener entrega por correo. Físico: los que no
  // entran por no tener un precio simple (texto libre, planes u opciones con recargo).
  const sinCorreo = isPhysical
    ? []
    : await prisma.product.findMany({
        where: {
          companyId,
          active: true,
          showInCatalog: true,
          productType: "DIGITAL",
          id: { notIn: eligible.map((p) => p.id) },
        },
        select: { id: true, name: true },
      });
  const sinPrecioSimple = isPhysical
    ? (
        await prisma.product.findMany({
          where: { companyId, active: true, showInCatalog: true, productType: "PHYSICAL", id: { notIn: eligible.map((p) => p.id) } },
          select: { id: true, name: true },
        })
      )
    : [];
  const shipCfg = isPhysical ? await loadShippingConfig(companyId) : null;
  const moduloTienda = ent.legacy || ent.modules.includes("STOREFRONT");
  const moduloMp = ent.legacy || ent.modules.includes("MERCADOPAGO");
  const mpConectado = Boolean(pc?.mpEnabled && pc.mpAccessToken);
  const mpTiendaHabilitado = Boolean(pc?.mpStoreEnabled ?? true);
  const mpConfigurado = moduloMp && mpConectado && mpTiendaHabilitado;
  // Yape/Plin: métodos manuales de Pagos + opción de la tienda (default activa).
  const metodosManuales = pc?.enabled ? (pc.methods ?? []).map((m) => m.method) : [];
  const manualHabilitado = cfg?.manualPaymentsEnabled ?? true;
  const pagosManuales = manualHabilitado && metodosManuales.length > 0;
  const pagosListos = mpConfigurado || pagosManuales;
  // Tienda física: Envíos manda. Un tipo de entrega encendido puede no salir en la web
  // (contra entrega sin la opción de la tienda, o cobro con pago sin medios de pago).
  const chargeCtx = { paymentMode: pc?.paymentMode, codEnabled: physical.codEnabled, canPayOnline: pagosListos, symbol };
  const entregas = isPhysical ? publicDeliveryOptions(shipCfg, chargeCtx) : [];
  const tiposEntrega =
    isPhysical && shippingOn(shipCfg)
      ? enabledDeliveryTypes(shipCfg).map((tipo) => {
          const motivo = deliveryBlockedReason(shipCfg, tipo, chargeCtx);
          return { tipo, label: DELIVERY_LABELS[tipo], enWeb: !motivo, motivo };
        })
      : [];
  const conFoto = eligible.filter((p) => storeImageOf(p, overrides[p.id]));
  // En físico los pagos dejan de ser requisito si todo lo que ofrece la web es contra entrega.
  const soloContraEntrega = entregas.length > 0 && entregas.every((e) => e.cobros.every((c) => c.modo === "CONTRA_ENTREGA"));
  const lista = isPhysical
    ? enabled && !slugProblema && moduloTienda && entregas.length > 0 && conFoto.length > 0 && (pagosListos || soloContraEntrega)
    : enabled && !slugProblema && moduloTienda && pagosListos && eligible.length > 0;
  return {
    kind,
    // El modo físico solo existe en el rubro comercial; el panel muestra el interruptor según esto.
    fisicaDisponible: company?.vertical === "PHYSICAL_GOODS",
    envio: isPhysical
      ? {
          enviosEncendido: shippingOn(shipCfg),
          tiposEntrega,
          entregasEnWeb: entregas.map((e) => ({ tipo: e.tipo, label: e.label, costoTexto: e.costoTexto, cobros: e.cobros.map((c) => c.texto) })),
          contraEntregaWeb: physical.codEnabled,
          controlaStock: await companyTracksStock(companyId),
        }
      : null,
    // Mensaje de confirmación por WhatsApp: variables (chips del panel) y texto por defecto.
    confirmacion:
      company?.vertical === "PHYSICAL_GOODS" ? { variables: CONFIRM_VARIABLES, predeterminado: DEFAULT_CONFIRM_MESSAGE } : null,
    productosSinFoto: isPhysical ? eligible.filter((p) => !storeImageOf(p, overrides[p.id])).map((p) => ({ id: p.id, name: p.name })) : [],
    productosSinPrecioSimple: sinPrecioSimple,
    url: slugProblema ? null : storeUrl(slug),
    slug,
    slugValido: !slugProblema,
    slugProblema,
    subdominios: Boolean(env.STORE_DOMAIN),
    moduloTienda,
    moduloMp,
    mpConfigurado,
    mpConectado,
    mpTiendaHabilitado,
    pagosManuales,
    manualHabilitado,
    metodosManuales,
    pagosListos,
    productosElegibles: eligible
      .map((p, idx) => {
        const b = mapBotProduct(p, { currencySymbol: symbol, timezone: company?.timezone ?? "America/Lima" });
        const ov = overrides[p.id];
        return {
          id: p.id,
          name: p.name,
          slug: b.slug,
          stock: isPhysical ? p.stock ?? null : null,
          variantes: isPhysical ? storeVariantsOf(p) : [],
          // Valores del PRODUCTO (base) + override de la tienda por separado, para el modal.
          category: b.category ?? null,
          categories: categoriesOf(ov, b.category),
          shortDescription: b.shortDescription,
          faqs: p.faqs.map((f) => ({ id: f.id, question: f.question, answer: f.answer })),
          priceText: b.priceText ?? b.price,
          regularPriceText: b.regularPriceText,
          imageUrl: storeImageOf(p, ov),
          images: p.files.filter((f) => f.type === "IMAGE" && f.showInPresentation).map((f) => f.url),
          hiddenImages: Array.from(hiddenOf(ov)),
          // Archivos públicos del producto (para elegir recursos de muestra); los privados no tienen URL pública.
          files: p.files
            .filter((f) => !f.privateDownload)
            .map((f) => ({ id: f.id, url: f.url, type: f.type, name: f.originalName || f.url.split("/").pop() || "archivo", description: firstSpintax(f.description).slice(0, 200), showInPresentation: f.showInPresentation })),
          override: ov ?? null,
          order: typeof ov?.sortOrder === "number" ? ov.sortOrder : 1000 + idx,
        };
      })
      .sort((a, b2) => a.order - b2.order)
      .map(({ order: _o, ...rest }) => rest),
    productosSinCorreo: sinCorreo,
    lista,
  };
}

const ORDER_ROW_SELECT = {
  id: true,
  productId: true,
  productName: true,
  items: true,
  productIds: true,
  name: true,
  email: true,
  phone: true,
  amount: true,
  currency: true,
  status: true,
  paymentMethod: true,
  receiptMediaUrl: true,
  payerName: true,
  recheckAttempts: true,
  receiptId: true,
  deliveredAt: true,
  failureReason: true,
  createdAt: true,
  customerId: true,
  metadata: true,
  orderId: true,
  orderTotal: true,
  shipping: true,
  order: { select: { id: true, orderCode: true, status: true, totalAmount: true, advanceAmount: true, paidAmount: true } },
} satisfies Prisma.StoreOrderSelect;

type OrderRowSel = Prisma.StoreOrderGetPayload<{ select: typeof ORDER_ROW_SELECT }>;

function serializeOrderRow(o: OrderRowSel) {
  const md = (o.metadata ?? {}) as Record<string, unknown>;
  const r = (md.receipt ?? null) as StoreReceiptMeta | null;
  const physical = md.kind === "PHYSICAL";
  const snap = physical ? shippingSnapshotOf(o.shipping) : null;
  const real = o.order ? { ...o.order, money: moneyOf(o.order) } : null;
  return {
    id: o.id,
    kind: physical ? ("PHYSICAL" as const) : ("DIGITAL" as const),
    productId: o.productId,
    productName: o.productName,
    items: (Array.isArray(o.items) ? (o.items as unknown as StoreOrderItem[]) : null) ?? [],
    productIds: orderProductIds(o),
    name: o.name,
    email: o.email,
    phone: o.phone,
    amount: Number(o.amount),
    amountText: `${symbolFor(o.currency)} ${Number(o.amount).toFixed(2)}`,
    currency: o.currency,
    status: o.status,
    paymentMethod: o.paymentMethod,
    receiptMediaUrl: o.receiptMediaUrl,
    payerName: o.payerName,
    recheckAttempts: o.recheckAttempts,
    receiptId: o.receiptId,
    deliveredAt: o.deliveredAt,
    // Un pedido pendiente cuyo Yape con aprobación falló muestra lo que respondió Mercado Pago.
    failureReason: o.failureReason ?? yapeAttemptText(md),
    // Intentos de pago con Yape o tarjeta dentro del checkout, con su motivo en palabras simples.
    intentosPago: payAttemptsView(md),
    createdAt: o.createdAt,
    customerId: o.customerId,
    cupon: (md.coupon as { code?: string; discount?: number } | undefined)?.code ?? null,
    // Desglose de combo / order bump (si lo hubo).
    descuentoCombo: (md.pricing as { combo?: { discount?: number; label?: string | null } } | undefined)?.combo?.discount ?? null,
    bump: (md.pricing as { bump?: { name?: string; price?: number } } | undefined)?.bump?.name ?? null,
    // Lo que la visión leyó del comprobante (ayuda al dueño a revisar).
    comprobante: r ? { montoLeido: r.amountText, operacion: r.operationNumber, codigo: r.securityCode } : null,
    // Tienda física: total del pedido (amount es solo lo que se paga ahora), entrega y pedido real.
    total: o.orderTotal != null ? Number(o.orderTotal) : null,
    totalText: o.orderTotal != null ? `${symbolFor(o.currency)} ${Number(o.orderTotal).toFixed(2)}` : null,
    entrega: snap
      ? { tipo: snap.deliveryType, etiqueta: DELIVERY_LABELS[snap.deliveryType], destino: deliveryDestination(snap) || null }
      : null,
    pedido: real
      ? { id: real.id, codigo: real.orderCode, estado: real.status, pagado: real.money?.paid ?? null, saldo: real.money?.balance ?? null }
      : null,
  };
}

export async function listStoreOrders(companyId: string, page = 1, limit = 25, status?: StoreOrderStatus) {
  const where: Prisma.StoreOrderWhereInput = { companyId, ...(status ? { status } : {}) };
  const [items, total, enRevision] = await Promise.all([
    prisma.storeOrder.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
      select: ORDER_ROW_SELECT,
    }),
    prisma.storeOrder.count({ where }),
    prisma.storeOrder.count({ where: { companyId, status: "EN_REVISION" } }),
  ]);
  return { items: items.map(serializeOrderRow), total, page, limit, enRevision };
}


// ---------------------------------------------------------------------------
// Links de compra y pedido pendiente por celular (tienda digital)
// ---------------------------------------------------------------------------

/** Pedido pendiente guardado al escribir el celular, si sigue siendo un borrador del mismo negocio. */
async function findCheckoutDraft(companyId: string, id: string | null | undefined, token: string | null | undefined) {
  if (!id || !token) return null;
  const row = await prisma.storeOrder.findFirst({ where: { id, companyId, accessToken: token, status: "PENDIENTE" } });
  // Se completa un borrador, o se reintenta un pedido cuyo Yape con aprobación no pasó.
  const md = (row?.metadata ?? {}) as { draft?: boolean; yapeMp?: boolean; cardMp?: boolean };
  if (!row || !(md.draft || md.yapeMp || md.cardMp)) return null;
  return row;
}

export type StoreDraftInput = {
  phone: string;
  productId?: string;
  productIds?: string[];
  bumpProductId?: string | null;
  coupon?: string | null;
  link?: string | null;
  sessionId?: string | null;
  visitorId?: string | null;
  draftId?: string | null;
  draftToken?: string | null;
};

/**
 * Público: el comprador escribió su celular en el checkout. Queda guardado como pedido
 * PENDIENTE (borrador) aunque no termine el formulario, para poder recuperarlo por
 * WhatsApp. Si luego paga, ese mismo pedido se completa. Solo tienda digital.
 */
export async function saveCheckoutDraft(slug: string, input: StoreDraftInput, client?: StoreWebClient | null) {
  const store = await resolveStore(slug);
  if (store.kind === "PHYSICAL") return { draftId: null, token: null };
  const { company, cfg, ent } = store;
  const companyId = company.id;
  const digits = buyerPhoneDigits(input.phone, defaultDialPrefix(company.currency));
  if (!digits) throw new AppError("El número de WhatsApp no es válido", 400);
  const wantedIds = Array.from(new Set([...(input.productId ? [input.productId] : []), ...(input.productIds ?? [])]));
  const linkRef = await resolveCheckoutLink(companyId, input.link);
  const pricing = await priceCart(company, cfg, { productIds: wantedIds, bumpProductId: input.bumpProductId ?? null, coupon: input.coupon ?? null, link: linkRef?.discount ?? null })
    // Un cupón inválido no impide guardar el carrito: se guarda sin él.
    .catch(() => priceCart(company, cfg, { productIds: wantedIds, bumpProductId: input.bumpProductId ?? null, link: linkRef?.discount ?? null }));
  const items: StoreOrderItem[] = pricing.items.map((it) => ({ productId: it.productId, name: it.name, unitPrice: it.unitPrice, qty: it.qty }));
  const productName = items.length > 1 ? `${items[0].name} +${items.length - 1} más` : items[0].name;
  const phone = normalizePhone(digits);
  const customer = await upsertStoreCustomer(companyId, ent.legacy, { phone, name: "", email: null });
  client = await linkVisitorToCustomer(companyId, input.visitorId, customer.id, client);
  const existing = await findCheckoutDraft(companyId, input.draftId, input.draftToken);
  const accessToken = existing?.accessToken ?? crypto.randomBytes(18).toString("base64url");
  const prevMd = (existing?.metadata ?? {}) as Record<string, unknown>;
  const data = {
    companyId,
    customerId: customer.id,
    productId: items[0].productId,
    productName,
    items,
    productIds: items.map((it) => it.productId),
    name: existing?.name ?? "",
    phone,
    amount: new Prisma.Decimal(pricing.total.toFixed(2)),
    currency: company.currency,
    paymentMethod: "MANUAL",
    accessToken,
    linkId: linkRef?.link.id ?? null,
    metadata: {
      ...prevMd,
      draft: true,
      listPrice: pricing.subtotal,
      ...(pricing.coupon ? { coupon: { couponId: pricing.coupon.couponId, code: pricing.coupon.code, discount: pricing.coupon.discount } } : {}),
      ...(linkRef ? { link: { linkId: linkRef.link.id, kind: linkRef.link.kind, origin: linkRef.link.origin, discount: pricing.link?.discount ?? 0 } } : {}),
      pricing: { subtotal: pricing.subtotal, combo: null, bump: null, coupon: pricing.coupon ? { code: pricing.coupon.code, discount: pricing.coupon.discount } : null, link: pricing.link ? { discount: pricing.link.discount } : null, total: pricing.total },
      ...(client ? { web: client } : {}),
    } as Prisma.InputJsonValue,
  };
  const order = existing
    ? await prisma.storeOrder.update({ where: { id: existing.id }, data })
    : await prisma.storeOrder.create({ data });
  // Recuperación por WhatsApp (si el negocio la encendió): programa el aviso.
  void scheduleWebCartRecovery(order.id).catch((err) => console.warn("[storefront] no se programó la recuperación del carrito:", err instanceof Error ? err.message : err));
  return { draftId: order.id, token: accessToken };
}

/**
 * Público: datos de un link de compra para abrir la tienda con el producto en el carrito.
 * El link abre SIEMPRE (vencido o agotado muestra el precio normal). Solo un link
 * PERSONAL vigente trae datos de contacto, y el correo va enmascarado.
 */
export async function getPublicStoreLink(slug: string, token: string, sessionId?: string | null) {
  const { company, cfg } = await resolveStore(slug);
  const link = await prisma.storeLink.findFirst({ where: { companyId: company.id, token: token.trim() } });
  if (!link) throw new AppError("Este enlace no existe", 404);
  const eligible = await eligibleProducts(company.id, cfg.productIds, storeKindOf(company.vertical, cfg.physical));
  const product = eligible.find((p) => p.id === link.productId);
  if (!product) throw new AppError("Este producto ya no está disponible", 404);
  const symbol = symbolFor(company.currency);
  const listPrice = parsePrice(mapBotProduct(product, { currencySymbol: symbol, timezone: company.timezone }).price);
  const state = linkState(link);
  const priced = state === "ok" ? linkPrice(listPrice, link.discountType, link.discountValue === null ? null : Number(link.discountValue)) : { final: listPrice, discount: 0 };
  const money = (n: number) => `${symbol} ${n.toFixed(2)}`;
  // Datos del cliente: solo en un link personal que sigue vigente y sin usar.
  let prefill: { phone: string | null; email: string | null; name: string | null } | null = null;
  if (link.kind === "PERSONAL" && state === "ok" && link.customerId) {
    const c = await prisma.customer.findFirst({ where: { id: link.customerId, companyId: company.id }, select: { phone: true, email: true, name: true } });
    const digits = realPhoneDigits(c?.phone);
    if (c) prefill = { phone: digits ? `+${digits}` : null, email: maskEmail(c.email), name: c.name ?? null };
  }
  // Link de un carrito abandonado: el checkout completa ESE pedido pendiente (no crea otro).
  let draft: { draftId: string; token: string } | null = null;
  const pendingId = ((link.metadata ?? {}) as { storeOrderId?: string }).storeOrderId;
  if (prefill && pendingId) {
    const row = await prisma.storeOrder.findFirst({ where: { id: pendingId, companyId: company.id, status: "PENDIENTE" }, select: { id: true, accessToken: true, metadata: true } });
    if (row && ((row.metadata ?? {}) as { draft?: boolean }).draft) draft = { draftId: row.id, token: row.accessToken };
  }
  await prisma.storeLink.update({ where: { id: link.id }, data: { opens: { increment: 1 } } }).catch(() => undefined);
  const sid = (sessionId ?? "").trim().slice(0, 64) || `link:${link.id}`;
  await prisma.storeEvent.create({ data: { companyId: company.id, type: "LINK_OPEN", productId: product.id, linkId: link.id, sessionId: sid } }).catch(() => undefined);
  return {
    token: link.token,
    kind: link.kind,
    productId: product.id,
    productSlug: product.slug,
    productName: product.name,
    vigente: state === "ok",
    estado: state,
    listPrice,
    listPriceText: money(listPrice),
    price: priced.final,
    priceText: money(priced.final),
    discount: priced.discount,
    discountText: priced.discount > 0 ? money(priced.discount) : null,
    expiresAt: state === "ok" ? link.expiresAt : null,
    quedan: state === "ok" && link.kind === "GENERAL" && link.maxUses !== null ? Math.max(0, link.maxUses - link.uses) : null,
    prefill,
    draft,
  };
}
