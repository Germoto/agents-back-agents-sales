/**
 * Precio especial de un cliente acordado por una PERSONA del negocio (el dueño o un
 * asesor) en el chat: «te lo dejo en 9 soles». Queda en el mismo lugar que la oferta de
 * los recordatorios (`state.activeOffer`), así el agente lo ofrece, lo cobra y lo valida,
 * y se borra solo al aprobarse el pago.
 *
 * Cómo llega ahí:
 *  - Solo: tras cada mensaje de texto que envía una persona, una consulta corta a la IA
 *    (aparte del envío, que ya salió) dice si ese mensaje le deja un precio al cliente.
 *    La IA solo llama a una herramienta; no redacta nada y no hay listas de frases.
 *  - A mano: desde la pestaña Contacto del chat o el Copiloto.
 *
 * Ante error, demora o duda no se guarda nada: es preferible que falte la rebaja a
 * cobrar un monto mal leído. Siempre queda una nota interna en el chat.
 */

import type { AiUsageTrack } from "../../lib/ai-usage";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { chatCompletion } from "../../lib/openai";
import { symbolFor } from "../../lib/currency";
import { buildBotConfig } from "../bot/bot.service";
import { planOptions, parseAmount } from "../products/product-plans";
import { setCartUnitPrice, summarizeCart } from "./cart.service";
import { recordMessage, type ConversationState } from "./conversation.service";

const PRICE_TOOL = "registrar_precio_acordado";
/** Tope de la consulta: si la IA demora, no se guarda nada. */
const READ_TIMEOUT_MS = 8_000;
/** Mensajes recientes del chat que ve la IA para saber de qué producto se habla. */
const CONTEXT_MESSAGES = 8;

/** Orígenes del precio personal que puso una persona (no un recordatorio). */
export const PERSON_OFFER_SOURCES: ReadonlySet<string> = new Set(["asesor", "manual", "copiloto"]);

export type AdvisorPriceReading = { hasPrice: boolean; amount: number | null; productId: string | null };

export type OfferProduct = { id: string; name: string; listPrice: number; hasPlans: boolean };

export type AdvisorOfferDecision =
  | { ok: true; productId: string; amount: number }
  | { ok: false; reason: "sin_precio" | "no_esta_en_el_mensaje" | "sin_producto" | "no_es_rebaja" | "planes" | "carrito" | "ya_guardado" | "ya_comprado" };

/**
 * ¿El monto está ESCRITO en el mensaje, como número suelto? («te lo dejo en 7», «9 soles»,
 * «S/ 6.80»). Chequeo de forma, no de frases: evita que la IA arrastre un precio de los
 * mensajes anteriores («me confirmas por fa») o calcule uno que nadie escribió (un cupón
 * de 30 %). «71 gb» no cuenta como 7. Un precio dicho en letras no se guarda solo. Puro.
 */
export function amountWrittenIn(text: string | null | undefined, amount: number): boolean {
  if (!(amount > 0)) return false;
  const numbers = (text ?? "").match(/\d+(?:[.,]\d+)?/g) ?? [];
  return numbers.some((raw) => Math.abs(Number(raw.replace(",", ".")) - amount) < 0.005);
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Lee lo que devolvió la consulta. SOLO vale la llamada a la herramienta: el texto que
 * escriba el modelo se ignora. null = respuesta inválida (no se hace nada). Puro.
 */
export function parseAdvisorPrice(
  res: { toolCalls?: Array<{ function: { name: string; arguments: string } }> } | null | undefined,
): AdvisorPriceReading | null {
  const call = (res?.toolCalls ?? []).find((c) => c.function.name === PRICE_TOOL);
  if (!call) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    return null;
  }
  if (typeof args.hay_precio !== "boolean") return null;
  const amount = typeof args.monto === "number" && Number.isFinite(args.monto) ? r2(args.monto) : null;
  const productId = typeof args.productId === "string" && args.productId.trim() ? args.productId.trim() : null;
  return { hasPrice: args.hay_precio, amount, productId };
}

/**
 * ¿Se guarda como precio especial lo que leyó la IA? Reglas en código, no en el modelo:
 * debe ser una rebaja real de un producto identificable. Puro.
 */
export function decideAdvisorOffer(input: {
  reading: AdvisorPriceReading | null;
  products: OfferProduct[];
  /** Producto en foco del chat (state.selectedProductId). */
  focusProductId?: string | null;
  /** Carrito abierto: productos distintos y unidades totales. */
  cartProductIds?: string[];
  cartUnits?: number;
  /** Texto del mensaje del asesor: el monto debe estar escrito ahí. */
  messageText: string;
  /** Precio personal que el chat ya tiene (para no guardar dos veces lo mismo). */
  current?: { productId: string | null; amount: number } | null;
  /** Productos que este cliente ya compró en el chat: ahí ya no hay nada que cobrar. */
  purchasedProductIds?: string[];
}): AdvisorOfferDecision {
  const { reading, products } = input;
  if (!reading?.hasPrice || reading.amount === null || !(reading.amount > 0)) return { ok: false, reason: "sin_precio" };
  if (!amountWrittenIn(input.messageText, reading.amount)) return { ok: false, reason: "no_esta_en_el_mensaje" };
  const cartIds = [...new Set(input.cartProductIds ?? [])];
  // Varios productos o varias unidades: el precio personal es un solo monto y no se sabe a qué aplica.
  if (cartIds.length > 1 || (input.cartUnits ?? 0) > 1) return { ok: false, reason: "carrito" };
  const byId = (id?: string | null) => (id ? products.find((p) => p.id === id) : undefined);
  // El que indicó la IA (si existe de verdad); si no, el del chat; si no, el único del catálogo.
  const product = byId(reading.productId) ?? byId(input.focusProductId) ?? byId(cartIds[0]) ?? (products.length === 1 ? products[0] : undefined);
  if (!product) return { ok: false, reason: "sin_producto" };
  // Mensajes de entrega o de posventa de algo ya pagado traen números que no son un precio nuevo.
  if ((input.purchasedProductIds ?? []).includes(product.id)) return { ok: false, reason: "ya_comprado" };
  if (product.hasPlans) return { ok: false, reason: "planes" };
  if (!(product.listPrice > 0) || reading.amount >= product.listPrice) return { ok: false, reason: "no_es_rebaja" };
  const cur = input.current;
  if (cur && Math.abs(cur.amount - reading.amount) < 0.005 && (!cur.productId || cur.productId === product.id)) return { ok: false, reason: "ya_guardado" };
  return { ok: true, productId: product.id, amount: reading.amount };
}

/** Consulta a la IA: ¿este mensaje del asesor le deja un precio al cliente? Nunca lanza. */
export async function readAdvisorPrice(opts: {
  ai: { apiKey?: string | null; model: string; baseUrl?: string };
  text: string;
  recent: Array<{ who: "cliente" | "negocio"; text: string }>;
  products: OfferProduct[];
  currencySymbol: string;
  focusProductId?: string | null;
  /** Opcional: anota el consumo de la consulta. */
  track?: AiUsageTrack;
}): Promise<AdvisorPriceReading | null> {
  if (!opts.ai.apiKey || !opts.products.length) return null;
  const catalog = opts.products
    .slice(0, 40)
    .map((p) => `- id ${p.id}: ${p.name} (precio de lista ${opts.currencySymbol} ${p.listPrice.toFixed(2)})`)
    .join("\n");
  const context = opts.recent.map((m) => `${m.who === "cliente" ? "Cliente" : "Negocio"}: ${m.text.replace(/\s+/g, " ").slice(0, 240)}`).join("\n");
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = await Promise.race([
      chatCompletion({
        apiKey: opts.ai.apiKey,
        model: opts.ai.model,
        baseUrl: opts.ai.baseUrl,
        temperature: 0,
        maxTokens: 150,
        track: opts.track,
        messages: [
          {
            role: "system",
            content:
              `Lees un mensaje que una persona del negocio (el dueño o un asesor) acaba de enviarle a su cliente por WhatsApp. Tu única tarea es llamar a la herramienta ${PRICE_TOOL}; no escribas texto. ` +
              "Indica si en ESE mensaje la persona le deja al cliente un precio final distinto al de lista para un producto: una rebaja o un precio especial al que se compromete con este cliente. " +
              "El precio tiene que estar ESCRITO en ese mensaje. Los mensajes anteriores del chat solo sirven para saber de qué producto se habla: si el precio rebajado se dijo antes y este mensaje no lo repite, hay_precio = false. No calcules montos (un cupón o un porcentaje de descuento no es un precio acordado). " +
              "hay_precio = false si solo informa el precio normal, si el número no es dinero (cantidades, gigas, fechas, teléfonos, horas), si es una pregunta, si rechaza la rebaja, si es la entrega de algo ya pagado o si tienes duda. " +
              "monto = el precio final total que pagará el cliente por ese producto, tal como está escrito en el mensaje, como número. " +
              "productId = el id del producto de la lista al que se refiere; si el mensaje no lo dice, el que venían conversando; si no se puede saber, déjalo vacío.",
          },
          {
            role: "user",
            content:
              `Productos del negocio:\n${catalog}\n\n` +
              (opts.focusProductId ? `Producto del que venían hablando: id ${opts.focusProductId}\n\n` : "") +
              (context ? `Últimos mensajes del chat:\n${context}\n\n` : "") +
              `Mensaje que acaba de enviar la persona del negocio:\n${opts.text.trim().slice(0, 1200)}`,
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: PRICE_TOOL,
              description: "Registra si el mensaje le deja al cliente un precio final distinto al de lista.",
              parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                  hay_precio: { type: "boolean", description: "true solo si el mensaje compromete un precio final distinto al de lista para este cliente." },
                  monto: { type: "number", description: "Precio final total, en número. 0 si no hay." },
                  productId: { type: "string", description: "id del producto de la lista; vacío si no se puede saber." },
                },
                required: ["hay_precio", "monto", "productId"],
              },
            },
          },
        ],
        toolChoice: { type: "function", function: { name: PRICE_TOOL } },
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), READ_TIMEOUT_MS);
      }),
    ]);
    if (res === null) {
      console.warn("[precio especial] la lectura del mensaje del asesor no respondió a tiempo: no se guarda nada");
      return null;
    }
    return parseAdvisorPrice(res);
  } catch (err) {
    console.warn("[precio especial] la lectura del mensaje del asesor falló:", err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Precio especial vigente del chat, para el panel y el Copiloto. null = no tiene. Puro. */
export function specialPriceView(
  state: ConversationState | null | undefined,
): { productId: string | null; priceText: string; amount: number; source: string; at: string | null } | null {
  const o = state?.activeOffer;
  if (!o?.priceText) return null;
  const amount = parseAmount(o.priceText);
  if (!(amount > 0)) return null;
  return { productId: o.productId ?? null, priceText: o.priceText, amount, source: o.source ?? "reminder", at: o.at ?? null };
}

async function loadChat(companyId: string, conversationId: string) {
  const convo = await prisma.conversation.findFirst({
    where: { id: conversationId, companyId },
    select: { id: true, customerId: true, channel: true, state: true, company: { select: { currency: true } } },
  });
  if (!convo) throw new AppError("Conversación no encontrada", 404);
  return convo;
}

const sourceLabel = (source: string) => (source === "asesor" ? "lo dijiste en el chat" : source === "copiloto" ? "puesto por el Copiloto" : "puesto a mano");

/**
 * Guarda el precio especial del chat y deja la nota interna. `source`: «asesor» (leído
 * del mensaje), «manual» (pestaña Contacto) o «copiloto». A mano no se exige que sea
 * menor al de lista: quien lo pone sabe lo que hace.
 */
export async function setSpecialPrice(
  companyId: string,
  conversationId: string,
  input: { productId: string; amount: number; source: "asesor" | "manual" | "copiloto" },
): Promise<NonNullable<ReturnType<typeof specialPriceView>> & { productName: string }> {
  const amount = r2(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) throw new AppError("El precio especial debe ser un monto mayor que cero.", 400);
  const [convo, product] = await Promise.all([
    loadChat(companyId, conversationId),
    prisma.product.findFirst({ where: { id: input.productId, companyId }, select: { id: true, name: true } }),
  ]);
  if (!product) throw new AppError("Producto no encontrado", 404);
  const priceText = `${symbolFor(convo.company.currency)} ${amount.toFixed(2)}`;
  const state = (convo.state ?? {}) as ConversationState;
  const next: ConversationState = { ...state, activeOffer: { productId: product.id, priceText, at: new Date().toISOString(), source: input.source } };
  await prisma.conversation.update({ where: { id: convo.id }, data: { state: next as unknown as Prisma.InputJsonValue } });
  // Si el producto ya estaba en el carrito, queda con el precio nuevo (igual que la oferta de recordatorio).
  await setCartUnitPrice(companyId, convo.customerId, product.id, priceText).catch(() => undefined);
  await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.id,
    role: "SYSTEM",
    message: `🏷️ Precio especial para este cliente: ${priceText} (${product.name.trim()}), ${sourceLabel(input.source)}. El agente lo cobrará y validará con ese monto. Puedes cambiarlo o quitarlo en la pestaña Contacto.`,
    rawPayload: { source: "precio-especial" },
    silent: true,
  }).catch(() => undefined);
  console.log(`[precio especial] ${priceText} producto=${product.id} origen=${input.source} convo=${convo.id}`);
  return { ...specialPriceView(next)!, productName: product.name.trim() };
}

/** Quita el precio especial del chat (vuelve el precio de lista). Devuelve si había uno. */
export async function clearSpecialPrice(companyId: string, conversationId: string): Promise<boolean> {
  const convo = await loadChat(companyId, conversationId);
  const state = (convo.state ?? {}) as ConversationState;
  const had = specialPriceView(state);
  if (!had) return false;
  await prisma.conversation.update({ where: { id: convo.id }, data: { state: { ...state, activeOffer: null } as unknown as Prisma.InputJsonValue } });
  // El carrito vuelve al precio de lista del producto.
  if (had.productId) {
    const product = await prisma.product.findFirst({ where: { id: had.productId, companyId }, select: { price: true } });
    const list = parseAmount(product?.price);
    if (list > 0) await setCartUnitPrice(companyId, convo.customerId, had.productId, `${symbolFor(convo.company.currency)} ${list.toFixed(2)}`).catch(() => undefined);
  }
  await recordMessage({
    companyId,
    customerId: convo.customerId,
    conversationId: convo.id,
    role: "SYSTEM",
    message: `🏷️ Se quitó el precio especial de este cliente (${had.priceText}). Vuelve el precio normal.`,
    rawPayload: { source: "precio-especial" },
    silent: true,
  }).catch(() => undefined);
  return true;
}

const REASON_NOTE: Partial<Record<Exclude<AdvisorOfferDecision, { ok: true }>["reason"], string>> = {
  sin_producto: "no pude saber a qué producto aplica",
  planes: "ese producto se vende por planes",
  carrito: "el cliente tiene varios productos o unidades en su pedido",
};

/**
 * Tras enviar una persona un mensaje de texto al cliente: revisa si le dejó un precio y,
 * si es una rebaja clara, lo guarda. Va aparte del envío y nunca lanza.
 */
export async function noteAdvisorMessage(companyId: string, conversationId: string, text: string | null | undefined): Promise<void> {
  const message = (text ?? "").trim();
  if (message.length < 4) return;
  try {
    const convo = await prisma.conversation.findFirst({ where: { id: conversationId, companyId }, select: { id: true, customerId: true, channel: true, state: true } });
    if (!convo || convo.channel === "sim") return;
    const config = await buildBotConfig(companyId);
    const products: OfferProduct[] = config.products.map((p) => ({
      id: p.id,
      name: p.name.trim(),
      listPrice: parseAmount(p.price),
      hasPlans: planOptions(p.verticalData, p.priceText ?? p.price).length > 0,
    }));
    const state = (convo.state ?? {}) as ConversationState;
    const rows = await prisma.conversationMessage.findMany({
      where: { conversationId: convo.id, role: { in: ["USER", "ASSISTANT", "ADMIN"] }, message: { not: null } },
      orderBy: { createdAt: "desc" },
      take: CONTEXT_MESSAGES + 1,
      select: { role: true, message: true },
    });
    // El más reciente es el mensaje que se acaba de enviar: va aparte, no en el contexto.
    const recent = rows
      .slice(1)
      .reverse()
      .filter((r) => (r.message ?? "").trim())
      .map((r) => ({ who: r.role === "USER" ? ("cliente" as const) : ("negocio" as const), text: r.message ?? "" }));
    const reading = await readAdvisorPrice({
      ai: config.openai,
      track: { companyId, conversationId: convo.id, purpose: "oferta_asesor" },
      text: message,
      recent,
      products,
      currencySymbol: symbolFor(config.business.currency),
      focusProductId: state.selectedProductId ?? null,
    });
    if (!reading?.hasPrice) return;
    const cart = await summarizeCart(companyId, convo.customerId).catch(() => null);
    const decision = decideAdvisorOffer({
      reading,
      products,
      focusProductId: state.selectedProductId ?? null,
      cartProductIds: (cart?.items ?? []).map((i) => i.productId),
      cartUnits: (cart?.items ?? []).reduce((a, i) => a + (Number(i.quantity) || 0), 0),
      messageText: message,
      current: specialPriceView(state),
      purchasedProductIds: Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [],
    });
    if (decision.ok) {
      await setSpecialPrice(companyId, convo.id, { productId: decision.productId, amount: decision.amount, source: "asesor" });
      return;
    }
    console.log(`[precio especial] precio leído pero no guardado (${decision.reason}) convo=${convo.id}`);
    // Leyó una rebaja y no pudo guardarla sola: se avisa para que la fijen a mano.
    const why = REASON_NOTE[decision.reason];
    if (why) {
      await recordMessage({
        companyId,
        customerId: convo.customerId,
        conversationId: convo.id,
        role: "SYSTEM",
        message: `🏷️ Parece que le dejaste un precio especial a este cliente, pero no se guardó solo: ${why}. Si quieres que el agente lo cobre, ponlo en la pestaña Contacto → Precio especial.`,
        rawPayload: { source: "precio-especial" },
        silent: true,
      }).catch(() => undefined);
    }
  } catch (err) {
    console.warn("[precio especial] no se pudo revisar el mensaje del asesor:", err instanceof Error ? err.message : err);
  }
}
