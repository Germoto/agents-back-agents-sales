/**
 * Precio que el AGENTE acuerda con el cliente en el chat («quedó en 5», «te acepto los 9»).
 * Queda en el mismo lugar que la oferta de los recordatorios y el precio que deja un
 * asesor (`state.activeOffer`, origen «agente»): así el cobro, el link de pago y la
 * validación del comprobante usan ese monto y se borra solo al aprobarse el pago.
 *
 * Tres caminos, todos con el mismo piso:
 *  - la herramienta `fijar_precio_acordado`, que el modelo llama en el turno en que rebaja;
 *  - una guardia al cerrar el turno, por si el modelo dijo el precio sin llamarla;
 *  - un respaldo al validar: el comprobante llega por un monto menor que el agente sí le
 *    ofreció a ese cliente en sus últimos mensajes.
 *
 * Aquí no hay política comercial: cuánto y cuándo rebajar lo decide el prompt del dueño.
 * El código solo guarda lo acordado y pone el piso. Apagado por defecto (Agente → Rebajas).
 */

import { prisma } from "../../lib/prisma";
import { symbolFor } from "../../lib/currency";
import type { getBotConfig } from "../bot/bot.service";
import { planOptions, parseAmount } from "../products/product-plans";
import { amountWrittenIn, decideAdvisorOffer, readAdvisorPrice, specialPriceView, type OfferProduct } from "./advisor-offer";
import { setCartUnitPrice, summarizeCart } from "./cart.service";
import { recordMessage, type ConversationState } from "./conversation.service";
import { resolveReminderSequence } from "./reminder-templates";

/** Origen del precio personal que dejó el propio agente. */
export const AGENT_OFFER_SOURCE = "agente";
export const AGREED_PRICE_TOOL = "fijar_precio_acordado";
/** Rebaja máxima cuando el producto no tiene ofertas en sus recordatorios. */
export const DEFAULT_MAX_DISCOUNT_PCT = 10;
/** Mensajes del negocio que se revisan al validar un comprobante por un monto menor. */
const RECEIPT_LOOKBACK_MESSAGES = 12;
const RECEIPT_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
/** Lecturas de la IA como máximo al validar (una por mensaje candidato). */
const RECEIPT_MAX_READS = 2;
/** Mensajes recientes que ve la lectura para saber de qué producto se habla. */
const CONTEXT_MESSAGES = 8;

const r2 = (n: number) => Math.round(n * 100) / 100;

export type PriceDeal = { enabled: true; maxDiscountPct: number };

/** Configuración guardada → vista del agente. null = apagado. Puro. */
export function resolvePriceDeal(raw: unknown): PriceDeal | null {
  const cfg = raw && typeof raw === "object" ? (raw as { enabled?: unknown; maxDiscountPct?: unknown }) : null;
  if (!cfg || cfg.enabled !== true) return null;
  const pct = Number(cfg.maxDiscountPct);
  return { enabled: true, maxDiscountPct: Number.isFinite(pct) && pct >= 1 && pct <= 90 ? pct : DEFAULT_MAX_DISCOUNT_PCT };
}

/** ¿El negocio dejó que el agente guarde precios acordados? */
export function priceDealOf(config: BotConfig): PriceDeal | null {
  return (config.agent as { priceDeal?: PriceDeal | null }).priceDeal ?? null;
}

/**
 * Precios de oferta de los recordatorios que aplican a un producto (los suyos o, si no
 * tiene, los del negocio), solo de las secuencias encendidas. Puro.
 */
export function reminderOfferPrices(followupConfig: unknown, productReminderConfig: unknown): number[] {
  const out: number[] = [];
  for (const type of ["abandonedCart", "leftOnRead"] as const) {
    const seq = resolveReminderSequence(followupConfig, type, productReminderConfig);
    if (!seq.enabled) continue;
    for (const step of seq.steps) {
      const n = parseAmount(step.offerPrice);
      if (n > 0) out.push(r2(n));
    }
  }
  return out;
}

/**
 * Piso de un producto: la oferta más baja de sus recordatorios; si no tiene, el precio
 * vigente menos la rebaja máxima. Puro.
 */
export function priceFloor(input: { price: number; offers: number[]; maxDiscountPct: number }): { floor: number; basis: "oferta" | "porcentaje" } {
  const offers = input.offers.filter((o) => o > 0);
  if (offers.length) return { floor: r2(Math.min(...offers)), basis: "oferta" };
  return { floor: r2(input.price * (1 - input.maxDiscountPct / 100)), basis: "porcentaje" };
}

export type AgreedPriceDecision =
  | { ok: true; amount: number }
  | { ok: false; reason: "monto" | "planes" | "ya_comprado" | "carrito" | "no_es_rebaja" | "bajo_piso"; floor?: number; current?: number };

/**
 * ¿Se guarda ese precio para ese producto? Reglas en código. `current` es lo que el
 * cliente paga hoy por el producto (su precio personal si ya tiene uno; si no, el vigente).
 * Puro.
 */
export function decideAgreedPrice(input: {
  amount: number;
  current: number;
  floor: number;
  hasPlans: boolean;
  purchased: boolean;
  /** Productos distintos y unidades totales del carrito abierto. */
  cartProductIds?: string[];
  cartUnits?: number;
  productId: string;
}): AgreedPriceDecision {
  const amount = r2(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "monto" };
  if (input.purchased) return { ok: false, reason: "ya_comprado" };
  if (input.hasPlans) return { ok: false, reason: "planes" };
  const cartIds = [...new Set(input.cartProductIds ?? [])];
  if (cartIds.length > 1 || (input.cartUnits ?? 0) > 1 || (cartIds.length === 1 && cartIds[0] !== input.productId)) return { ok: false, reason: "carrito" };
  if (!(input.current > 0) || amount >= input.current - 0.005) return { ok: false, reason: "no_es_rebaja", current: input.current };
  if (amount < input.floor - 0.005) return { ok: false, reason: "bajo_piso", floor: input.floor };
  return { ok: true, amount };
}

type BotConfig = Awaited<ReturnType<typeof getBotConfig>>;
type BotProduct = BotConfig["products"][number];

/** Lo que el turno necesita para guardar un precio (el contexto del agente lo cumple). */
export type AgreedPriceCtx = {
  companyId: string;
  customerId: string;
  conversationId: string;
  config: BotConfig;
  state: ConversationState;
  adminNotices?: string[];
  guardEvents?: string[];
  systemNotes?: string[];
  turnLog?: Array<{ tool: string; ok: boolean }>;
};

const money = (config: BotConfig, n: number) => `${symbolFor(config.business.currency)} ${n.toFixed(2)}`;

/** Precio vigente del catálogo para ese producto (ya incluye la oferta con vigencia). */
function catalogPrice(p: BotProduct): number {
  return parseAmount(p.priceText ?? p.price);
}

/** Lo que paga hoy este cliente por ese producto: su precio personal o el vigente. */
export function currentPriceFor(state: ConversationState, p: BotProduct): number {
  const personal = specialPriceView(state);
  if (personal && (!personal.productId || personal.productId === p.id)) return personal.amount;
  return catalogPrice(p);
}

export function floorFor(config: BotConfig, p: BotProduct, deal: PriceDeal): { floor: number; basis: "oferta" | "porcentaje" } {
  return priceFloor({
    price: catalogPrice(p),
    offers: reminderOfferPrices(config.agent.followupConfig, (p as { reminderConfig?: unknown }).reminderConfig),
    maxDiscountPct: deal.maxDiscountPct,
  });
}

const hasPlansOf = (p: BotProduct) => planOptions(p.verticalData, p.priceText ?? p.price).length > 0;

/** Guarda el precio en el estado del turno y reprecia el carrito. No lanza. */
async function storeAgreedPrice(ctx: Pick<AgreedPriceCtx, "companyId" | "customerId" | "config" | "state">, p: BotProduct, amount: number): Promise<string> {
  const priceText = money(ctx.config, amount);
  ctx.state.activeOffer = { productId: p.id, priceText, at: new Date().toISOString(), source: AGENT_OFFER_SOURCE };
  ctx.state.agreedPriceAlert = null;
  await setCartUnitPrice(ctx.companyId, ctx.customerId, p.id, priceText).catch(() => undefined);
  return priceText;
}

/** Precio bajo el piso: nota interna y aviso al dueño, una sola vez por monto en ese chat. */
function noteBelowFloor(ctx: AgreedPriceCtx, p: BotProduct, amount: number, floor: number, said: boolean): void {
  const key = `${p.id}:${amount.toFixed(2)}`;
  (ctx.guardEvents ??= []).push(`precio ${money(ctx.config, amount)} no guardado: bajo el mínimo ${money(ctx.config, floor)}`);
  if (ctx.state.agreedPriceAlert === key) return;
  ctx.state.agreedPriceAlert = key;
  const what = said
    ? `El agente le dijo ${money(ctx.config, amount)} a este cliente por «${p.name.trim()}»`
    : `El agente quiso dejar «${p.name.trim()}» en ${money(ctx.config, amount)}`;
  (ctx.systemNotes ??= []).push(
    `🏷️ ${what}, pero el mínimo es ${money(ctx.config, floor)}: ese precio NO quedó guardado.${said ? " Si el cliente paga ese monto, el pago pasará a revisión. Si quieres aceptarlo, ponlo en Contacto → Precio especial." : ""}`,
  );
  ctx.adminNotices?.push(
    `🏷️ Rebaja bajo el mínimo\n${what}, pero el mínimo es ${money(ctx.config, floor)}. Ese precio no quedó guardado.${said ? "\nSi quieres aceptarlo, ponlo en el chat: Contacto → Precio especial." : ""}`,
  );
}

async function cartOf(ctx: Pick<AgreedPriceCtx, "companyId" | "customerId">): Promise<{ ids: string[]; units: number }> {
  const cart = await summarizeCart(ctx.companyId, ctx.customerId).catch(() => null);
  return {
    ids: (cart?.items ?? []).map((i) => i.productId),
    units: (cart?.items ?? []).reduce((a, i) => a + (Number(i.quantity) || 0), 0),
  };
}

const purchasedIn = (state: ConversationState, productId: string) => Array.isArray(state.purchasedProductIds) && state.purchasedProductIds.includes(productId);

/**
 * Herramienta `fijar_precio_acordado`. Devuelve el JSON para el modelo. Bajo el piso no
 * guarda y le dice el mínimo, para que corrija antes de escribirle al cliente.
 */
export async function runAgreedPriceTool(ctx: AgreedPriceCtx, args: { productId?: unknown; precio?: unknown }): Promise<string> {
  const deal = priceDealOf(ctx.config);
  if (!deal) return JSON.stringify({ ok: false, error: "Esta herramienta no está activa en este negocio." });
  const wanted = typeof args.productId === "string" && args.productId.trim() ? args.productId.trim() : ctx.state.selectedProductId ?? "";
  const p = ctx.config.products.find((x) => x.id === wanted || x.slug === wanted) ?? (ctx.config.products.length === 1 ? ctx.config.products[0] : undefined);
  if (!p) return JSON.stringify({ ok: false, error: "Indica el productId del producto al que aplica el precio (el del catálogo)." });
  const amount = r2(Number(args.precio));
  const cart = await cartOf(ctx);
  const current = currentPriceFor(ctx.state, p);
  const { floor } = floorFor(ctx.config, p, deal);
  const decision = decideAgreedPrice({
    amount,
    current,
    floor,
    hasPlans: hasPlansOf(p),
    purchased: purchasedIn(ctx.state, p.id),
    cartProductIds: cart.ids,
    cartUnits: cart.units,
    productId: p.id,
  });
  if (decision.ok) {
    const priceText = await storeAgreedPrice(ctx, p, decision.amount);
    (ctx.guardEvents ??= []).push(`precio acordado ${priceText} ✓ (${p.name.trim()})`);
    (ctx.systemNotes ??= []).push(`🏷️ Precio acordado por el agente: ${priceText} (${p.name.trim()}). Lo cobrará y validará con ese monto. Puedes cambiarlo o quitarlo en la pestaña Contacto.`);
    console.log(`[precio acordado] ${priceText} producto=${p.id} origen=herramienta convo=${ctx.conversationId}`);
    return JSON.stringify({ ok: true, producto: p.name.trim(), precioAcordado: priceText, nota: "Guardado: el cobro y la validación del pago usarán este monto. Ya puedes decírselo al cliente." });
  }
  switch (decision.reason) {
    case "bajo_piso":
      noteBelowFloor(ctx, p, amount, floor, false);
      return JSON.stringify({
        ok: false,
        error: `No puedes dejar «${p.name.trim()}» en ${money(ctx.config, amount)}: el mínimo es ${money(ctx.config, floor)}. No le digas un precio menor a ese mínimo.`,
        minimo: money(ctx.config, floor),
      });
    case "no_es_rebaja":
      return JSON.stringify({ ok: true, sinCambios: true, nota: `Este cliente ya paga ${money(ctx.config, current)} por «${p.name.trim()}»: no hay nada que guardar.` });
    case "planes":
      return JSON.stringify({ ok: false, error: `«${p.name.trim()}» se vende por planes: el precio es el del plan que elija el cliente.` });
    case "ya_comprado":
      return JSON.stringify({ ok: false, error: `El cliente ya compró «${p.name.trim()}»: no hay nada que cobrarle.` });
    case "carrito":
      return JSON.stringify({ ok: false, error: "El cliente tiene varios productos o unidades en su pedido: el precio acordado aplica a un solo producto. Deriva a un asesor si hace falta una rebaja del pedido." });
    default:
      return JSON.stringify({ ok: false, error: "Indica `precio` como número mayor que cero (ej. 7 o 12.50)." });
  }
}

/** Productos con el precio que hoy paga ESTE cliente, para la lectura de la IA. */
function offerProducts(config: BotConfig, state: ConversationState): OfferProduct[] {
  return config.products.map((p) => ({ id: p.id, name: p.name.trim(), listPrice: currentPriceFor(state, p), hasPlans: hasPlansOf(p) }));
}

/** ¿El texto trae escrito algún número menor que `below`? Chequeo barato antes de consultar a la IA. Puro. */
export function mentionsLowerAmount(text: string | null | undefined, below: number): boolean {
  if (!(below > 0)) return false;
  return ((text ?? "").match(/\d+(?:[.,]\d+)?/g) ?? []).some((raw) => {
    const n = Number(raw.replace(",", "."));
    return n > 0 && n < below - 0.005;
  });
}

async function recentChat(conversationId: string, skipLatest: boolean): Promise<Array<{ who: "cliente" | "negocio"; text: string }>> {
  const rows = await prisma.conversationMessage.findMany({
    where: { conversationId, role: { in: ["USER", "ASSISTANT", "ADMIN"] }, message: { not: null } },
    orderBy: { createdAt: "desc" },
    take: CONTEXT_MESSAGES + 1,
    select: { role: true, message: true },
  });
  return (skipLatest ? rows.slice(1) : rows.slice(0, CONTEXT_MESSAGES))
    .reverse()
    .filter((r) => (r.message ?? "").trim())
    .map((r) => ({ who: r.role === "USER" ? ("cliente" as const) : ("negocio" as const), text: r.message ?? "" }));
}

/**
 * Guardia al cerrar el turno: el agente le escribió al cliente un precio menor y no llamó
 * a la herramienta. Se lee el mensaje (misma lectura que para el asesor) y, si es una
 * rebaja de un producto y respeta el piso, queda guardado. Nunca lanza.
 */
export async function agreedPriceGuard(ctx: AgreedPriceCtx, finalText: string | null | undefined): Promise<void> {
  try {
    const deal = priceDealOf(ctx.config);
    const text = (finalText ?? "").trim();
    if (!deal || text.length < 2) return;
    // El modelo ya la llamó en este turno (bien o mal): no se decide dos veces.
    if ((ctx.turnLog ?? []).some((t) => t.tool === AGREED_PRICE_TOOL)) return;
    const products = offerProducts(ctx.config, ctx.state);
    const focus = ctx.state.selectedProductId ?? (products.length === 1 ? products[0].id : null);
    const focusProduct = focus ? products.find((p) => p.id === focus) : undefined;
    if (!focusProduct || !mentionsLowerAmount(text, focusProduct.listPrice)) return;
    const reading = await readAdvisorPrice({
      ai: ctx.config.openai,
      track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "oferta_asesor" },
      text,
      // El texto final ya quedó registrado como el mensaje más reciente del chat.
      recent: await recentChat(ctx.conversationId, true),
      products,
      currencySymbol: symbolFor(ctx.config.business.currency),
      focusProductId: focusProduct.id,
    });
    if (!reading?.hasPrice) return;
    const cart = await cartOf(ctx);
    const read = decideAdvisorOffer({
      reading,
      products,
      focusProductId: focusProduct.id,
      cartProductIds: cart.ids,
      cartUnits: cart.units,
      messageText: text,
      current: specialPriceView(ctx.state),
      purchasedProductIds: Array.isArray(ctx.state.purchasedProductIds) ? ctx.state.purchasedProductIds : [],
    });
    if (!read.ok) return;
    const p = ctx.config.products.find((x) => x.id === read.productId);
    if (!p) return;
    const { floor } = floorFor(ctx.config, p, deal);
    if (read.amount < floor - 0.005) {
      noteBelowFloor(ctx, p, read.amount, floor, true);
      console.log(`[precio acordado] ${read.amount} bajo el piso ${floor} producto=${p.id} origen=guardia convo=${ctx.conversationId}`);
      return;
    }
    const priceText = await storeAgreedPrice(ctx, p, read.amount);
    (ctx.guardEvents ??= []).push(`precio acordado ${priceText} ✓ guardado por el sistema (el agente lo dijo sin llamar a la herramienta)`);
    (ctx.systemNotes ??= []).push(`🏷️ Precio acordado por el agente: ${priceText} (${p.name.trim()}). Lo cobrará y validará con ese monto. Puedes cambiarlo o quitarlo en la pestaña Contacto.`);
    console.log(`[precio acordado] ${priceText} producto=${p.id} origen=guardia convo=${ctx.conversationId}`);
  } catch (err) {
    console.warn("[precio acordado] la guardia falló:", err instanceof Error ? err.message : err);
  }
}

/**
 * Respaldo al validar: el comprobante es por MENOS de lo esperado. Si ese monto exacto
 * se lo ofreció el negocio a este cliente en sus últimos mensajes (leído con la IA, no
 * por coincidencia de números) y respeta el piso, queda como precio acordado y se
 * devuelve para validar con él. null = no aplica. Nunca lanza.
 */
export async function agreedPriceFromReceipt(opts: {
  companyId: string;
  customerId: string;
  conversationId: string;
  config: BotConfig;
  state: ConversationState;
  expected: number | undefined;
  paid: number | undefined;
}): Promise<number | null> {
  try {
    const deal = priceDealOf(opts.config);
    const paid = r2(Number(opts.paid));
    if (!deal || !(paid > 0) || !opts.expected || paid >= opts.expected - 0.005) return null;
    const p = opts.state.selectedProductId ? opts.config.products.find((x) => x.id === opts.state.selectedProductId) : undefined;
    if (!p || hasPlansOf(p) || purchasedIn(opts.state, p.id)) return null;
    const { floor } = floorFor(opts.config, p, deal);
    if (paid < floor - 0.005) return null;
    const rows = await prisma.conversationMessage.findMany({
      where: {
        conversationId: opts.conversationId,
        role: { in: ["USER", "ASSISTANT", "ADMIN"] },
        message: { not: null },
        createdAt: { gte: new Date(Date.now() - RECEIPT_LOOKBACK_MS) },
      },
      orderBy: { createdAt: "desc" },
      take: RECEIPT_LOOKBACK_MESSAGES * 2,
      select: { role: true, message: true },
    });
    const chrono = rows.reverse();
    const business = chrono.map((r, i) => ({ r, i })).filter((x) => x.r.role !== "USER").slice(-RECEIPT_LOOKBACK_MESSAGES);
    // Del más reciente al más antiguo: solo mensajes que traen ese monto escrito.
    const candidates = business.reverse().filter((x) => amountWrittenIn(x.r.message, paid)).slice(0, RECEIPT_MAX_READS);
    if (!candidates.length) return null;
    const products = offerProducts(opts.config, opts.state);
    for (const c of candidates) {
      const text = (c.r.message ?? "").trim();
      const reading = await readAdvisorPrice({
        ai: opts.config.openai,
        track: { companyId: opts.companyId, conversationId: opts.conversationId, purpose: "oferta_asesor" },
        text,
        recent: chrono
          .slice(Math.max(0, c.i - CONTEXT_MESSAGES), c.i)
          .filter((r) => (r.message ?? "").trim())
          .map((r) => ({ who: r.role === "USER" ? ("cliente" as const) : ("negocio" as const), text: r.message ?? "" })),
        products,
        currencySymbol: symbolFor(opts.config.business.currency),
        focusProductId: p.id,
      });
      if (!reading?.hasPrice || reading.amount === null || Math.abs(reading.amount - paid) > 0.005) continue;
      const read = decideAdvisorOffer({ reading, products, focusProductId: p.id, messageText: text, current: null });
      if (!read.ok || read.productId !== p.id) continue;
      const priceText = await storeAgreedPrice(opts, p, paid);
      await recordMessage({
        companyId: opts.companyId,
        customerId: opts.customerId,
        conversationId: opts.conversationId,
        role: "SYSTEM",
        message: `🏷️ El comprobante llegó por ${priceText}, el precio que se le ofreció a este cliente en el chat por «${p.name.trim()}». Se validó con ese monto.`,
        rawPayload: { source: "precio-acordado" },
        silent: true,
      }).catch(() => undefined);
      console.log(`[precio acordado] ${priceText} producto=${p.id} origen=comprobante convo=${opts.conversationId}`);
      return paid;
    }
    return null;
  } catch (err) {
    console.warn("[precio acordado] el respaldo al validar falló:", err instanceof Error ? err.message : err);
    return null;
  }
}
