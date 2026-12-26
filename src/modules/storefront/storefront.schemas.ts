import { z } from "zod";

export const storeSlugParamsSchema = z.object({
  slug: z.string().trim().min(1).max(60),
});

// Línea del carrito de la tienda física: producto, cantidad y lo elegido en la ficha (talla, color…).
export const storeCartItemSchema = z.object({
  productId: z.string().uuid(),
  qty: z.coerce.number().int().min(1).max(99),
  variante: z.record(z.string().max(40), z.string().max(60)).optional().nullable(),
});
const hasProducts = (d: { productId?: string; productIds?: string[]; items?: unknown[] }) => Boolean(d.productId || d.productIds?.length || d.items?.length);

// Entrega del pedido (tienda física). Qué campos son obligatorios lo decide la configuración de Envíos.
const storeDeliverySchema = z.object({
  tipo: z.string().trim().max(20).optional().nullable(),
  direccion: z.string().trim().max(300).optional().nullable(),
  referencia: z.string().trim().max(300).optional().nullable(),
  agenciaId: z.string().trim().max(80).optional().nullable(),
  agenciaTexto: z.string().trim().max(200).optional().nullable(),
  courier: z.string().trim().max(40).optional().nullable(),
  documento: z.string().trim().max(20).optional().nullable(),
  telefonoRecibe: z.string().trim().max(30).optional().nullable(),
});

export const storeCheckoutSchema = z.object({
  // Un producto (compra directa), varios (carrito digital) o líneas con cantidad (tienda física).
  productId: z.string().uuid().optional(),
  productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
  items: z.array(storeCartItemSchema).min(1).max(30).optional(),
  name: z.string().trim().min(2).max(120),
  // Tienda digital: obligatorio (ahí llega el acceso). Tienda física: opcional.
  email: z.string().trim().max(160).optional().nullable(),
  // Tienda digital: opcional (si viene, la entrega también sale por WhatsApp). Tienda física: obligatorio.
  phone: z.string().trim().max(30).optional().nullable(),
  // Tienda física: cómo recibe el pedido y, si el negocio deja elegir, cómo paga.
  entrega: storeDeliverySchema.optional().nullable(),
  cobro: z.enum(["adelantado", "contra_entrega"]).optional().nullable(),
  // MERCADOPAGO (default) o MANUAL (Yape/Plin con comprobante).
  method: z.enum(["MERCADOPAGO", "MANUAL", "YAPE_MP", "CARD_MP"]).optional(),
  // Tarjeta en el formulario (method CARD_MP): token de Mercado Pago, nunca los datos de la tarjeta.
  card: z
    .object({
      token: z.string().trim().min(16).max(80),
      paymentMethodId: z.string().trim().min(2).max(30),
      issuerId: z.union([z.string().trim().max(20), z.number()]).optional().nullable(),
      installments: z.coerce.number().int().min(1).max(24).optional(),
      identification: z.object({ type: z.string().trim().max(12), number: z.string().trim().max(20) }).optional().nullable(),
    })
    .optional()
    .nullable(),
  // Identificador del dispositivo (script de seguridad de Mercado Pago). Es un dato de apoyo:
  // nunca bloquea la compra, venga como venga; el servicio lo limpia o lo descarta.
  deviceId: z.unknown().optional(),
  // Yape con aprobación (method YAPE_MP): celular de Yape y código de aprobación de la app.
  yape: z.object({ phone: z.string().trim().min(6).max(20), otp: z.string().trim().min(4).max(8) }).optional().nullable(),
  // Eligió «Plin u otra billetera» (pago al número, con Yape con aprobación encendido).
  wallet: z.boolean().optional(),
  // Atribución Meta (píxel): cookies _fbp/_fbc y URL de la página (opcionales).
  fbp: z.string().trim().max(120).optional().nullable(),
  fbc: z.string().trim().max(300).optional().nullable(),
  pageUrl: z.string().trim().max(500).optional().nullable(),
  // Sesión anónima de la tienda (analítica).
  sessionId: z.string().trim().max(64).optional().nullable(),
  // Visitante de la tienda (cookie propia): une la compra con su anuncio de origen.
  visitorId: z.string().trim().max(64).optional().nullable(),
  // Cupón de descuento (código).
  coupon: z.string().trim().max(30).optional().nullable(),
  // Consentimiento para promociones por correo (casilla del checkout).
  emailMarketing: z.boolean().optional(),
  // Order bump de la landing del producto principal (precio especial validado en el backend).
  bumpProductId: z.string().uuid().optional().nullable(),
  // Link de compra con el que se abrió el checkout (token de <tienda>/l/<token>).
  link: z.string().trim().max(40).optional().nullable(),
  // Pedido pendiente guardado al escribir el celular: se completa ese mismo.
  draftId: z.string().uuid().optional().nullable(),
  draftToken: z.string().trim().max(60).optional().nullable(),
}).refine(hasProducts, { message: "Elige al menos un producto", path: ["productId"] });

// POST /:slug/draft — el comprador escribió su celular (pedido pendiente para recuperar por WhatsApp)
export const storeDraftSchema = z.object({
  phone: z.string().trim().min(8).max(30),
  productId: z.string().uuid().optional(),
  productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
  bumpProductId: z.string().uuid().optional().nullable(),
  coupon: z.string().trim().max(30).optional().nullable(),
  link: z.string().trim().max(40).optional().nullable(),
  sessionId: z.string().trim().max(64).optional().nullable(),
  visitorId: z.string().trim().max(64).optional().nullable(),
  fbp: z.string().trim().max(120).optional().nullable(),
  fbc: z.string().trim().max(300).optional().nullable(),
  pageUrl: z.string().trim().max(500).optional().nullable(),
  draftId: z.string().uuid().optional().nullable(),
  draftToken: z.string().trim().max(60).optional().nullable(),
}).refine((v) => Boolean(v.productId || v.productIds?.length), { message: "Elige al menos un producto", path: ["productId"] });

// GET /:slug/link/:token
export const storeLinkParamsSchema = z.object({ slug: z.string().trim().min(1).max(80), token: z.string().trim().min(4).max(40) });
export const storeLinkQuerySchema = z.object({ s: z.string().trim().max(64).optional() });

// Panel: links de compra
const linkDiscountFields = {
  discountType: z.enum(["NONE", "PERCENT", "FIXED", "PRICE"]).optional().nullable(),
  discountValue: z.coerce.number().positive().max(1_000_000).optional().nullable(),
};
export const createStoreLinkSchema = z.object({
  kind: z.enum(["PERSONAL", "GENERAL"]),
  productId: z.string().uuid(),
  ...linkDiscountFields,
  // Vigencia: horas desde ahora o fecha exacta (ISO). Sin ninguna, no vence.
  hours: z.coerce.number().int().positive().max(24 * 365).optional().nullable(),
  expiresAt: z.string().datetime().optional().nullable(),
  maxUses: z.coerce.number().int().positive().max(1_000_000).optional().nullable(),
  customerId: z.string().uuid().optional().nullable(),
  // Alternativa a customerId en un link personal: el celular del cliente.
  customerPhone: z.string().trim().max(30).optional().nullable(),
  origin: z.string().trim().max(40).optional().nullable(),
  label: z.string().trim().max(80).optional().nullable(),
});
export const storeLinkIdParamsSchema = z.object({ id: z.string().uuid() });
export const updateStoreLinkSchema = z.object({ active: z.boolean() });
export const listStoreLinksQuerySchema = z.object({
  kind: z.enum(["PERSONAL", "GENERAL"]).optional(),
  origin: z.string().trim().max(40).optional(),
  page: z.coerce.number().int().positive().max(1000).optional(),
});
export const storeLinkTemplateSchema = z.object({
  code: z.string().trim().min(1).max(30),
  productId: z.string().uuid(),
  ...linkDiscountFields,
  hours: z.coerce.number().int().positive().max(24 * 90).optional().nullable(),
  origin: z.string().trim().max(40).optional().nullable(),
  active: z.boolean().optional(),
});
export const storeRangeQuerySchema = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  days: z.coerce.number().int().positive().max(365).optional(),
});
// Panel: recuperación de carrito por WhatsApp
export const whatsappRecoverySchema = z.object({
  enabled: z.boolean().optional(),
  delayMinutes: z.coerce.number().int().min(5).max(1440).optional(),
  message: z.string().trim().max(1000).optional(),
  dailyCap: z.coerce.number().int().min(1).max(500).optional(),
  second: z.object({
    enabled: z.boolean().optional(),
    delayHours: z.coerce.number().int().min(1).max(72).optional(),
    message: z.string().trim().max(1000).optional(),
  }).optional(),
});

// POST /order/:id/receipt (multipart: file + payerName)
export const storeReceiptBodySchema = z.object({
  payerName: z.string().trim().max(120).optional().nullable(),
  // Con qué pagó (YAPE | PLIN) y el código de seguridad de 3 dígitos de Yape. La captura es opcional.
  method: z.string().trim().max(12).optional().nullable(),
  securityCode: z.string().trim().max(8).optional().nullable(),
});

// Panel: aprobar / rechazar pedidos Yape/Plin
export const approveStoreOrderSchema = z.object({ note: z.string().trim().max(300).optional().nullable() });
export const rejectStoreOrderSchema = z.object({ reason: z.string().trim().max(300).optional().nullable() });

export const storeOrderParamsSchema = z.object({ id: z.string().uuid() });
export const storeOrderQuerySchema = z.object({ t: z.string().min(8).max(200) });

export const updateStorefrontConfigSchema = z.object({
  // true = config completa (panel); omitido = parcial, se fusiona con lo guardado (copiloto).
  replace: z.boolean().optional(),
  enabled: z.boolean().optional(),
  title: z.string().trim().max(80).nullable().optional(),
  tagline: z.string().trim().max(160).nullable().optional(),
  accentColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, "Color hex inválido")
    .nullable()
    .optional(),
  logoUrl: z.string().trim().max(500).nullable().optional(),
  whatsappNumber: z.string().trim().max(30).nullable().optional(),
  // Línea adicional de WhatsApp por la que la tienda le escribe al comprador. null = principal.
  whatsappLineId: z.string().uuid().nullable().optional(),
  productIds: z.array(z.string().uuid()).max(200).optional(),
  manualPaymentsEnabled: z.boolean().optional(),
  // Portada
  heroSlides: z
    .array(
      z.object({
        productId: z.string().uuid(),
        kicker: z.string().trim().max(40).default(""),
        headline: z.string().trim().max(120).default(""),
        sub: z.string().trim().max(240).default(""),
        imageUrl: z.string().trim().max(500).nullable().optional(),
        bg: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
        style: z.enum(["ambiente", "tarjeta", "poster"]).optional(),
        highlight: z.string().trim().max(60).optional(),
        bullets: z.array(z.string().trim().max(60)).max(3).optional(),
        socialProof: z.string().trim().max(40).optional(),
        accentColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
        ctaColor: z.string().trim().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
        ctaLabel: z.string().trim().max(30).optional(),
      }),
    )
    .max(5)
    .optional(),
  carouselAutoplay: z.boolean().optional(),
  carouselIntervalSec: z.coerce.number().int().min(3).max(12).optional(),
  showOldPrice: z.boolean().optional(),
  trustItems: z.array(z.object({ icon: z.string().trim().max(4).nullable().optional(), title: z.string().trim().max(60), sub: z.string().trim().max(140) })).max(4).nullable().optional(),
  faqs: z.array(z.object({ question: z.string().trim().max(200), answer: z.string().trim().max(1000) })).max(10).optional(),
  footerTagline: z.string().trim().max(160).nullable().optional(),
  // Personalización por producto para la tienda (null = quitar el override).
  emailReminders: z.any().optional(),
  // Modo ventas (se sanitizan en el servicio).
  announcement: z.any().optional(),
  volumePricing: z.any().optional(),
  salesSettings: z.any().optional(),
  physical: z.any().optional(),
  productOverrides: z
    .record(
      z.string().uuid(),
      z
        .object({
          imageUrl: z.string().trim().max(500).nullable().optional(),
          category: z.string().trim().max(40).nullable().optional(),
          categories: z.array(z.string().trim().max(40)).max(6).nullable().optional(),
          shortDescription: z.string().trim().max(160).nullable().optional(),
          sortOrder: z.number().int().nullable().optional(),
          hiddenImages: z.array(z.string().trim().max(500)).max(50).nullable().optional(),
          media: z
            .array(z.object({ url: z.string().trim().max(500), type: z.enum(["IMAGE", "VIDEO", "PDF", "OTHER"]), title: z.string().trim().max(80).nullable().optional(), description: z.string().trim().max(200).nullable().optional(), cta: z.boolean().nullable().optional(), ctaLabel: z.string().trim().max(40).nullable().optional() }))
            .max(12)
            .nullable()
            .optional(),
          landing: z.any().optional(),
          // Buscador «¿Está tu canción?» (se sanitiza en el servicio; null lo quita).
          songSearch: z.any().optional(),
        })
        .nullable(),
    )
    .optional(),
});

export const storeOrdersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(["PENDIENTE", "EN_REVISION", "PAGADO", "ENTREGADO", "FALLIDO", "CONFIRMADO"]).optional(),
});

// POST /:slug/visit — la tienda avisa quién entró y de dónde llegó (anuncio, clic de Meta, utm)
const visitText = (max: number) => z.string().trim().max(max).optional().nullable();
export const storeVisitSchema = z.object({
  visitorId: z.string().trim().regex(/^[A-Za-z0-9_-]{8,64}$/),
  fbclid: visitText(500),
  fbc: visitText(600),
  fbp: visitText(120),
  utmSource: visitText(120),
  utmMedium: visitText(120),
  utmCampaign: visitText(200),
  utmContent: visitText(200),
  utmTerm: visitText(200),
  referrer: visitText(500),
  landingUrl: visitText(1000),
});

// POST /:slug/events (analítica ligera, lote)
export const storeEventsSchema = z.object({
  sessionId: z.string().trim().min(4).max(64),
  // Visitante (cookie propia): une los eventos con su anuncio y, luego, con el cliente.
  visitorId: z.string().trim().max(64).optional().nullable(),
  events: z
    .array(z.object({
      type: z.string().trim().min(2).max(20),
      productId: z.string().uuid().optional().nullable(),
      campaignId: z.string().uuid().optional().nullable(),
      // Mismo id que el píxel usó en el navegador (para no contar doble en Meta).
      eventId: z.string().trim().max(64).optional().nullable(),
      meta: z.record(z.string(), z.union([z.string().max(500), z.number()])).optional().nullable(),
    }))
    .min(1)
    .max(20),
});

// Panel: campañas de correo
export const campaignIdParamsSchema = z.object({ id: z.string().uuid() });
const campaignAudienceSchema = z.object({
  source: z.enum(["all", "buyers", "subscribers", "whatsapp", "manual"]).default("buyers"),
  productId: z.string().uuid().nullable().optional(),
  tagId: z.string().uuid().nullable().optional(),
  customerIds: z.array(z.string().uuid()).max(5000).optional(),
  emails: z.array(z.string().trim().max(160)).max(5000).optional(),
  rows: z
    .array(z.object({ email: z.string().trim().max(160), nombre: z.string().trim().max(120).nullable().optional(), campo1: z.string().trim().max(200).nullable().optional(), campo2: z.string().trim().max(200).nullable().optional(), campo3: z.string().trim().max(200).nullable().optional(), cupon: z.string().trim().max(30).nullable().optional() }))
    .max(5000)
    .optional(),
});
export const createCampaignSchema = z.object({
  name: z.string().trim().min(1).max(120),
  subject: z.string().trim().min(1).max(150),
  body: z.string().trim().min(1).max(6000),
  imageUrl: z.string().trim().max(500).nullable().optional(),
  ctaLabel: z.string().trim().max(40).nullable().optional(),
  ctaUrl: z.string().trim().max(500).nullable().optional(),
  couponCode: z.string().trim().max(30).nullable().optional(),
  audience: campaignAudienceSchema.optional(),
});
export const updateCampaignSchema = createCampaignSchema.partial();
export const campaignAudiencePreviewSchema = z.object({ audience: campaignAudienceSchema });
export const campaignTestSchema = z.object({ to: z.string().trim().min(5).max(160) });
export const campaignStartSchema = z.object({ scheduledAt: z.string().datetime().nullable().optional() });
export const emailContactsQuerySchema = z.object({ q: z.string().trim().max(80).default(""), limit: z.coerce.number().int().min(1).max(100).default(30) });

export const storeMetricsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  productId: z.string().uuid().optional(),
});

// POST /:slug/coupon (previsualizar descuento)
export const storeCouponPreviewSchema = z
  .object({
    code: z.string().trim().min(1).max(30),
    productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
    items: z.array(storeCartItemSchema).min(1).max(30).optional(),
  })
  .refine(hasProducts, { message: "Elige al menos un producto", path: ["productIds"] });

// POST /:slug/quote — cotización del carrito (combo + bump + cupón; en tienda física también envío y cobro)
export const storeQuoteSchema = z
  .object({
    productIds: z.array(z.string().uuid()).min(1).max(10).optional(),
    items: z.array(storeCartItemSchema).min(1).max(30).optional(),
    coupon: z.string().trim().max(30).optional().nullable(),
    link: z.string().trim().max(40).optional().nullable(),
    bumpProductId: z.string().uuid().optional().nullable(),
    entrega: z.string().trim().max(20).optional().nullable(),
    cobro: z.enum(["adelantado", "contra_entrega"]).optional().nullable(),
  })
  .refine(hasProducts, { message: "Elige al menos un producto", path: ["productIds"] });

// GET /:slug/agencies — buscador público de agencias del checkout
export const storeAgenciesQuerySchema = z.object({
  q: z.string().trim().max(80).optional().default(""),
  offset: z.coerce.number().int().min(0).max(500).optional().default(0),
});

// Panel: cupones
export const couponIdParamsSchema = z.object({ id: z.string().uuid() });
export const createCouponSchema = z.object({
  code: z.string().trim().min(3).max(30),
  type: z.enum(["PERCENT", "FIXED"]),
  value: z.coerce.number().positive(),
  productIds: z.array(z.string().uuid()).max(200).optional(),
  maxUses: z.coerce.number().int().positive().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  active: z.boolean().optional(),
});
export const updateCouponSchema = z.object({
  active: z.boolean().optional(),
  maxUses: z.coerce.number().int().positive().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  productIds: z.array(z.string().uuid()).max(200).optional(),
});

// POST /:slug/subscribe (bloque "Recibe ofertas" del pie)
export const storeSubscribeSchema = z.object({
  email: z.string().trim().min(5).max(160),
  name: z.string().trim().max(120).optional().nullable(),
});

// Panel: correos
export const storeEmailsQuerySchema = z.object({
  kind: z.enum(["ABANDONED_CHECKOUT", "POST_PURCHASE", "WELCOME", "CAMPAIGN", "TEST", "ORDER_CONFIRMATION"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export const storeEmailTestSchema = z.object({
  to: z.string().trim().min(5).max(160),
  subject: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(3000),
  couponCode: z.string().trim().max(30).nullable().optional(),
  kind: z.string().trim().max(30).optional(),
});
