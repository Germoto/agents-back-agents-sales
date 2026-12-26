/**
 * Recorrido del cliente en la tienda web: qué vio, qué reprodujo, hasta dónde llegó en el
 * checkout y si compró. Sirve a la línea de tiempo de la ficha, al reporte por anuncio y al
 * envío del recorrido a Meta (Conversions API, con el mismo event_id del píxel).
 *
 * Los identificadores de Meta (`fbc`, `fbp`) solo se usan para armar el envío: nunca se
 * devuelven al panel ni al Copiloto.
 */
import crypto from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { decryptCredential } from "../../lib/credentials-crypto";
import { adInfoFor, resolveAdDescriptions } from "../ad-catalog/ad-catalog.service";

/** Eventos que manda el navegador (los de compra y captura los escribe el backend). */
export const BROWSER_EVENT_TYPES = ["VIEW", "PRODUCT_VIEW", "ADD_TO_CART", "CHECKOUT", "WA_CLICK", "RESOURCE_VIEW", "EMAIL_CLICK", "VIDEO_PLAY", "SAMPLE_PLAY", "BUY_CLICK", "PAY_METHOD", "PAY_ERROR", "SEARCH_BUY", "SEARCH_WA"] as const;

/** Nombre del evento en Meta. Los que no están aquí no se envían. */
export const META_EVENT_NAME: Record<string, string> = {
  VIEW: "PageView",
  PRODUCT_VIEW: "ViewContent",
  ADD_TO_CART: "AddToCart",
  CHECKOUT: "InitiateCheckout",
  PAY_METHOD: "AddPaymentInfo",
  VIDEO_PLAY: "VideoPlay",
  SAMPLE_PLAY: "SamplePlay",
  BUY_CLICK: "BuyClick",
};

const LABELS: Record<string, string> = {
  VIEW: "Entró a la tienda",
  PRODUCT_VIEW: "Vio",
  ADD_TO_CART: "Agregó al carrito",
  BUY_CLICK: "Tocó «Comprar»",
  CHECKOUT: "Inició el checkout",
  PAY_METHOD: "Eligió pagar con",
  VIDEO_PLAY: "Reprodujo el video principal",
  SAMPLE_PLAY: "Reprodujo una muestra",
  RESOURCE_VIEW: "Abrió una muestra",
  WA_CLICK: "Tocó «Escríbenos por WhatsApp»",
  EMAIL_CLICK: "Llegó desde un correo",
  PAY_ERROR: "Tuvo un problema al pagar",
  SONG_SEARCH: "Buscó",
  SEARCH_BUY: "Tocó «Comprar» desde el buscador",
  SEARCH_WA: "Escribió por WhatsApp desde el buscador",
  RECEIPT_SENT: "Confirmó su pago",
  PURCHASE: "Compró",
  DOWNLOAD: "Descargó su archivo",
};

export type JourneyEventInput = { type: string; productId?: string | null; campaignId?: string | null; eventId?: string | null; meta?: unknown };

const str = (v: unknown, max: number): string | null => {
  const s = typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
  return s ? s.slice(0, max) : null;
};

/** Detalle del evento que se guarda: solo campos conocidos y cortos. Puro. */
export function cleanEventMeta(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, max] of [["url", 500], ["method", 20], ["title", 120], ["index", 4]] as const) {
    const v = str(o[key], max);
    if (v) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

/** Texto de un paso del recorrido para la ficha. Puro. */
export function journeyLabel(e: { type: string; meta?: unknown }, productName: string | null): string {
  const base = LABELS[e.type] ?? e.type;
  const m = (e.meta && typeof e.meta === "object" && !Array.isArray(e.meta) ? e.meta : {}) as Record<string, string>;
  if (e.type === "PRODUCT_VIEW" || e.type === "ADD_TO_CART" || e.type === "PURCHASE") return productName ? `${base} ${e.type === "PRODUCT_VIEW" ? "" : "· "}${productName}`.replace("  ", " ") : base;
  if (e.type === "PAY_METHOD") return m.method ? `${base} ${m.method === "MANUAL" ? "Yape/Plin" : m.method === "MERCADOPAGO" ? "tarjeta" : m.method}` : "Eligió el método de pago";
  if (e.type === "SAMPLE_PLAY" || e.type === "RESOURCE_VIEW") return m.title ? `${base}: ${m.title}` : m.index ? `${base} (${m.index})` : base;
  if (e.type === "SONG_SEARCH") return m.title ? `${base} «${m.title}» (${Number(m.index) > 0 ? `${m.index} resultados` : "sin resultado"})` : base;
  if (e.type === "SEARCH_WA" && m.title) return `${base}: «${m.title}»`;
  if (e.type === "PAY_ERROR") return `${base}${m.method ? ` con ${m.method === "CARD_MP" ? "tarjeta" : m.method === "YAPE_MP" ? "Yape" : m.method === "MANUAL" ? "Yape/Plin" : m.method}` : ""}${m.title ? `: ${m.title}` : ""}`;
  if (e.type === "CHECKOUT" && productName) return `${base} · ${productName}`;
  return base;
}

/** Filas listas para guardar de un lote del navegador. Puro. */
export function journeyRows(
  companyId: string,
  sessionId: string,
  events: JourneyEventInput[],
  ctx: { visitorId: string | null; customerId: string | null; toMeta: boolean },
): Prisma.StoreEventCreateManyInput[] {
  return events
    .filter((e) => (BROWSER_EVENT_TYPES as readonly string[]).includes(e.type))
    .slice(0, 20)
    .map((e) => {
      const eventId = str(e.eventId, 64);
      return {
        companyId,
        type: e.type,
        productId: e.productId || null,
        campaignId: e.campaignId || null,
        sessionId,
        visitorId: ctx.visitorId,
        customerId: ctx.customerId,
        eventId,
        meta: (cleanEventMeta(e.meta) ?? undefined) as Prisma.InputJsonValue | undefined,
        // A Meta solo va lo que el píxel también mandó (mismo event_id) y de un visitante conocido.
        capiStatus: ctx.toMeta && eventId && ctx.visitorId && META_EVENT_NAME[e.type] ? "PENDING" : null,
      };
    });
}

/** Visitante y cliente de la cookie que manda el navegador. */
export async function visitorContext(companyId: string, visitorKey: string | null | undefined): Promise<{ visitorId: string | null; customerId: string | null }> {
  if (!visitorKey || !/^[A-Za-z0-9_-]{8,64}$/.test(visitorKey)) return { visitorId: null, customerId: null };
  const v = await prisma.storeVisitor.findUnique({ where: { companyId_visitorKey: { companyId, visitorKey } }, select: { id: true, customerId: true } }).catch(() => null);
  return { visitorId: v?.id ?? null, customerId: v?.customerId ?? null };
}

/** ¿El negocio envía el recorrido a Meta? */
export async function journeyToMeta(companyId: string): Promise<boolean> {
  const c = await prisma.metaCapiConfig.findUnique({ where: { companyId }, select: { enabled: true, storeJourney: true, datasetId: true } }).catch(() => null);
  return Boolean(c?.enabled && c.storeJourney && c.datasetId);
}

/** El visitante ya tiene cliente: sus eventos anteriores pasan a la ficha. */
export async function attachJourneyToCustomer(companyId: string, visitorId: string, customerId: string): Promise<void> {
  await prisma.storeEvent.updateMany({ where: { companyId, visitorId, customerId: null }, data: { customerId } }).catch(() => undefined);
}

/** Paso escrito por el backend (confirmó su pago, compró). */
export async function recordServerEvent(input: { companyId: string; type: "RECEIPT_SENT" | "PURCHASE"; order: { id: string; customerId: string; productId: string; metadata: unknown }; productIds?: string[]; meta?: Record<string, string> }): Promise<void> {
  const web = ((input.order.metadata ?? {}) as { web?: { sessionId?: string | null; visitorId?: string | null } }).web;
  const base = {
    companyId: input.companyId,
    type: input.type,
    orderId: input.order.id,
    sessionId: web?.sessionId || `order:${input.order.id}`,
    visitorId: web?.visitorId ?? null,
    customerId: input.order.customerId,
    meta: (input.meta ?? undefined) as Prisma.InputJsonValue | undefined,
  };
  const ids = input.productIds?.length ? input.productIds : [input.order.productId];
  await prisma.storeEvent.createMany({ data: ids.map((productId) => ({ ...base, productId })) }).catch(() => undefined);
}

/** Línea de tiempo de un cliente en la tienda (lo más reciente primero). */
export async function customerStoreJourney(companyId: string, customerId: string, limit = 60) {
  const [events, visitor] = await Promise.all([
    prisma.storeEvent.findMany({
      where: { companyId, customerId },
      orderBy: { createdAt: "desc" },
      take: Math.min(Math.max(limit, 1), 200),
      select: { id: true, type: true, productId: true, orderId: true, meta: true, createdAt: true },
    }),
    prisma.storeVisitor.findFirst({
      where: { companyId, customerId },
      orderBy: { lastSeenAt: "desc" },
      select: { adId: true, utmSource: true, utmCampaign: true, device: true, firstSeenAt: true, lastSeenAt: true, fbc: true, fbclid: true },
    }),
  ]);
  const productIds = [...new Set(events.map((e) => e.productId).filter((id): id is string => !!id))];
  const products = productIds.length ? await prisma.product.findMany({ where: { companyId, id: { in: productIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(products.map((p) => [p.id, p.name]));
  const ads = visitor?.adId ? await resolveAdDescriptions(companyId).catch(() => new Map<string, string>()) : new Map<string, string>();
  return {
    origen: visitor
      ? {
          anuncio: visitor.adId ? adInfoFor(ads, visitor.adId, null)?.description ?? visitor.utmCampaign ?? visitor.adId : null,
          anuncioId: visitor.adId,
          fuente: visitor.utmSource,
          conClicDeMeta: Boolean(visitor.fbc || visitor.fbclid),
          dispositivo: visitor.device,
          primeraVisita: visitor.firstSeenAt,
          ultimaVisita: visitor.lastSeenAt,
        }
      : null,
    eventos: events.map((e) => ({ id: e.id, fecha: e.createdAt, tipo: e.type, texto: journeyLabel(e, e.productId ? nameOf.get(e.productId) ?? null : null) })),
  };
}

export type AdFunnelRow = { anuncioId: string | null; anuncio: string; visitas: number; carrito: number; checkout: number; confirmaron: number; compras: number };

/** Embudo de la tienda por anuncio: visitas → carrito → checkout → confirmó el pago → compra. */
export async function storeAdFunnel(companyId: string, since: Date, until: Date): Promise<AdFunnelRow[]> {
  const rows = await prisma.$queryRaw<Array<{ ad: string | null; campaign: string | null; visits: bigint; cart: bigint; checkout: bigint; confirmed: bigint; purchases: bigint }>>(Prisma.sql`
    SELECT v."adId" AS ad, MAX(v."utmCampaign") AS campaign,
      COUNT(DISTINCT e."visitorId") FILTER (WHERE e.type = 'VIEW') AS visits,
      COUNT(DISTINCT e."visitorId") FILTER (WHERE e.type = 'ADD_TO_CART') AS cart,
      COUNT(DISTINCT e."visitorId") FILTER (WHERE e.type = 'CHECKOUT') AS checkout,
      COUNT(DISTINCT e."orderId") FILTER (WHERE e.type = 'RECEIPT_SENT') AS confirmed,
      COUNT(DISTINCT e."orderId") FILTER (WHERE e.type = 'PURCHASE') AS purchases
    FROM "StoreEvent" e
    JOIN "StoreVisitor" v ON v.id::text = e."visitorId"
    WHERE e."companyId" = ${companyId}::uuid AND e."createdAt" >= ${since} AND e."createdAt" <= ${until}
    GROUP BY v."adId"
    ORDER BY visits DESC
    LIMIT 50`);
  const ads = await resolveAdDescriptions(companyId).catch(() => new Map<string, string>());
  return rows.map((r) => ({
    anuncioId: r.ad,
    anuncio: r.ad ? adInfoFor(ads, r.ad, null)?.description ?? r.campaign ?? r.ad : "Sin anuncio",
    visitas: Number(r.visits),
    carrito: Number(r.cart),
    checkout: Number(r.checkout),
    confirmaron: Number(r.confirmed),
    compras: Number(r.purchases),
  }));
}

// ---------------------------------------------------------------------------
// Envío del recorrido a Meta (Conversions API)
// ---------------------------------------------------------------------------

const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
/** Meta no acepta eventos de sitio web con más de 7 días; aquí se descarta mucho antes. */
const JOURNEY_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const BATCH = 200;

type PendingEvent = { id: string; companyId: string; type: string; productId: string | null; eventId: string | null; visitorId: string | null; meta: Prisma.JsonValue | null; createdAt: Date };
type VisitorData = { id: string; fbc: string | null; fbp: string | null; ip: string | null; userAgent: string | null; landingUrl: string | null; lastTouch: Prisma.JsonValue | null };

/** Evento del recorrido en el formato de Meta. null si no se puede enviar (sin navegador conocido). Puro. */
export function journeyPayload(e: PendingEvent, v: VisitorData | null): Record<string, unknown> | null {
  const name = META_EVENT_NAME[e.type];
  if (!name || !e.eventId || !v?.userAgent) return null;
  const lt = (v.lastTouch && typeof v.lastTouch === "object" && !Array.isArray(v.lastTouch) ? v.lastTouch : {}) as { fbc?: unknown };
  const fbc = (typeof lt.fbc === "string" && lt.fbc) || v.fbc;
  const m = (e.meta && typeof e.meta === "object" && !Array.isArray(e.meta) ? e.meta : {}) as { url?: string; title?: string };
  const url = m.url || v.landingUrl;
  return {
    event_name: name,
    event_time: Math.floor(e.createdAt.getTime() / 1000),
    event_id: e.eventId,
    action_source: "website",
    ...(url ? { event_source_url: url } : {}),
    user_data: {
      external_id: [sha256(v.id)],
      client_user_agent: v.userAgent,
      ...(v.ip ? { client_ip_address: v.ip } : {}),
      ...(v.fbp ? { fbp: v.fbp } : {}),
      ...(fbc ? { fbc } : {}),
    },
    custom_data: {
      ...(e.productId ? { content_type: "product", content_ids: [e.productId] } : {}),
      ...(m.title ? { content_name: m.title } : {}),
    },
  };
}

let sending = false;

/** Una pasada del envío del recorrido (worker de la tienda, cada minuto). Nunca lanza. */
export async function sendJourneyToMeta(): Promise<number> {
  if (sending) return 0;
  sending = true;
  let sent = 0;
  try {
    const pending = await prisma.storeEvent.findMany({
      where: { capiStatus: "PENDING" },
      orderBy: { createdAt: "asc" },
      take: BATCH,
      select: { id: true, companyId: true, type: true, productId: true, eventId: true, visitorId: true, meta: true, createdAt: true },
    });
    if (!pending.length) return 0;
    const mark = (ids: string[], capiStatus: string) => (ids.length ? prisma.storeEvent.updateMany({ where: { id: { in: ids } }, data: { capiStatus } }) : Promise.resolve());
    const cutoff = Date.now() - JOURNEY_MAX_AGE_MS;
    await mark(pending.filter((e) => e.createdAt.getTime() < cutoff).map((e) => e.id), "SKIPPED");
    const fresh = pending.filter((e) => e.createdAt.getTime() >= cutoff);

    const byCompany = new Map<string, PendingEvent[]>();
    for (const e of fresh) byCompany.set(e.companyId, [...(byCompany.get(e.companyId) ?? []), e]);
    for (const [companyId, events] of byCompany) {
      const config = await prisma.metaCapiConfig.findUnique({ where: { companyId } });
      if (!config?.enabled || !config.storeJourney || !config.datasetId || !config.accessToken) {
        await mark(events.map((e) => e.id), "SKIPPED");
        continue;
      }
      const visitorIds = [...new Set(events.map((e) => e.visitorId).filter((id): id is string => !!id && /^[0-9a-f-]{36}$/i.test(id)))];
      const visitors = visitorIds.length
        ? await prisma.storeVisitor.findMany({ where: { companyId, id: { in: visitorIds } }, select: { id: true, fbc: true, fbp: true, ip: true, userAgent: true, landingUrl: true, lastTouch: true } })
        : [];
      const byId = new Map(visitors.map((v) => [v.id, v]));
      const ready: { id: string; payload: Record<string, unknown> }[] = [];
      const skipped: string[] = [];
      for (const e of events) {
        const payload = journeyPayload(e, e.visitorId ? byId.get(e.visitorId) ?? null : null);
        if (payload) ready.push({ id: e.id, payload });
        else skipped.push(e.id);
      }
      await mark(skipped, "SKIPPED");
      if (!ready.length) continue;
      try {
        const token = decryptCredential(config.accessToken);
        const url = `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${config.datasetId}/events?access_token=${encodeURIComponent(token)}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: ready.map((r) => r.payload), ...(config.testEventCode ? { test_event_code: config.testEventCode } : {}) }),
        });
        if (res.ok) {
          await mark(ready.map((r) => r.id), "SENT");
          sent += ready.length;
        } else if (res.status >= 500 || res.status === 429) {
          // Meta está ocupado: se reintenta en la siguiente pasada (hasta que el evento envejezca).
          console.warn(`[meta-capi] recorrido: Meta respondió ${res.status}; se reintenta`);
        } else {
          const detail = await res.text().catch(() => "");
          console.warn(`[meta-capi] recorrido rechazado (${res.status}): ${detail.slice(0, 200)}`);
          await mark(ready.map((r) => r.id), "FAILED");
        }
      } catch (err) {
        console.warn("[meta-capi] recorrido: error de red:", err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    console.warn("[meta-capi] recorrido falló:", err instanceof Error ? err.message : err);
  } finally {
    sending = false;
  }
  return sent;
}
