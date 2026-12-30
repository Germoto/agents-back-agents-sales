/**
 * Guardia «cobro dado por texto».
 *
 * El agente a veces escribe a mano el número o el titular de pago en vez de llamar a la
 * herramienta de cobro. Sin la herramienta el chat no pasa a «esperando pago» y no nace
 * la serie «no pagó»: el cliente que ya pidió pagar se queda sin seguimiento.
 *
 * Al cerrar el turno, si el texto del agente trae un dato de pago configurado y además
 * pide la captura, o el cliente mostró intención de pagar en ese turno, el sistema deja
 * el chat como lo deja la herramienta de cobro. No envía nada ni cambia el texto.
 *
 * No actúa en el turno de presentación (el número en el primer mensaje no es un cobro)
 * ni mira recordatorios o mensajes de la ficha: solo el texto del agente en su turno.
 * No usa IA: es comparación de texto.
 */

import type { TurnContext } from "./agent-tools";

/** Herramienta de cobro: si el modelo la llamó en el turno, no hay nada que corregir. */
const CHARGE_TOOL = "enviar_metodos_pago";

/** Estados en los que el chat ya está cobrando o ya terminó: la guardia no los toca. */
const SKIP_STATUS = new Set(["ESPERANDO_PAGO", "ESPERANDO_VALIDACION", "PAGADO", "ENTREGADO", "ASESOR_HUMANO"]);

export type TextChargeMethod = { number?: string | null; holder?: string | null };
export type TextCharge = { via: "captura" | "intencion" };

/** Minúsculas, sin tildes y con espacios simples. Puro. */
function plain(text: string | null | undefined): string {
  return String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * ¿El texto trae el número o el titular de algún método de pago configurado? El número
 * se compara sin espacios, puntos ni guiones (mínimo 6 dígitos); el titular, sin tildes
 * ni mayúsculas (mínimo 5 letras, para no chocar con una palabra suelta). Puro.
 */
export function mentionsPaymentData(text: string, methods: TextChargeMethod[]): boolean {
  // Dígitos del texto, tolerando separadores DENTRO de un número (963 337 953, 963-337-953).
  const digitRuns = (text.match(/\d[\d .\-]*\d/g) ?? []).map((run) => run.replace(/\D/g, ""));
  const body = plain(text);
  return methods.some((m) => {
    const number = String(m.number ?? "").replace(/\D/g, "");
    if (number.length >= 6 && digitRuns.some((run) => run.includes(number))) return true;
    const holder = plain(m.holder);
    return holder.length >= 5 && body.includes(holder);
  });
}

/** (a) El agente pide el comprobante en ese mismo texto. Puro. */
export function asksForReceipt(agentText: string): boolean {
  return /\b(captura|capturita|comprobante|voucher|baucher|boucher|constancia|pantallazo|screenshot)\b/.test(plain(agentText));
}

/**
 * (b) El cliente mostró intención de pagar en su mensaje del turno. Las palabras cortas
 * («sí», «ok», «dale», «ya») solo cuentan como palabra completa. Puro.
 */
export function showsPayIntent(customerText: string): boolean {
  const t = plain(customerText);
  if (!t) return false;
  return (
    /\b(si|sip|sii+|ok|oki|okay|okey|dale|listo|ya|claro|va|vale|de acuerdo|perfecto)\b/.test(t) ||
    /\b(lo|la|los|las) (quiero|compro|llevo|pido)\b/.test(t) ||
    /\b(quiero|deseo|voy a|como|para|donde|puedo) (comprar|pagar|pago|yapear|plinear|depositar|transferir)\b/.test(t) ||
    /\b(yape|yapeo|yapear|yapeame|yapeas|plin|plinear|plineo|cuenta|numero|nro|qr|transferencia|deposito)\b/.test(t) ||
    /\bcuanto (es|seria|sale|cuesta|esta|pago)\b/.test(t)
  );
}

/**
 * ¿Este turno fue un cobro dado por texto? Necesita un dato de pago en el texto del
 * agente y, además, que pida la captura (a) o que el cliente haya querido pagar (b).
 * Con las dos gana «captura», que es la señal más directa. Puro.
 */
export function detectTextCharge(input: { agentText: string | null | undefined; customerText: string | null | undefined; methods: TextChargeMethod[] }): TextCharge | null {
  const agentText = String(input.agentText ?? "");
  if (agentText.trim().length < 6 || !input.methods.length) return null;
  if (!mentionsPaymentData(agentText, input.methods)) return null;
  if (asksForReceipt(agentText)) return { via: "captura" };
  if (showsPayIntent(String(input.customerText ?? ""))) return { via: "intencion" };
  return null;
}

type GuardCtx = Pick<TurnContext, "conversationId" | "config" | "state" | "turnLog" | "guardEvents" | "presentedThisTurn" | "simulate" | "postponedThisTurn">;

/**
 * Al cerrar el turno: si el agente dio los datos de pago por texto (fuera de la
 * presentación) deja el chat en «esperando pago», igual que la herramienta de cobro. El
 * cierre normal del turno se encarga de cancelar «dejó en visto» y programar «no pagó».
 * Devuelve true si registró el cobro. Nunca lanza.
 */
export function paymentTextGuard(ctx: GuardCtx, finalText: string | null | undefined, customerText: string | null | undefined): boolean {
  try {
    if (ctx.simulate) return false;
    // El modelo ya llamó a la herramienta en este turno (bien o mal): no se decide dos veces.
    if ((ctx.turnLog ?? []).some((t) => t.tool === CHARGE_TOOL)) return false;
    // Turno de presentación: el número en el primer mensaje no cuenta como cobro.
    if ((ctx.presentedThisTurn ?? []).length) return false;
    if (SKIP_STATUS.has(String(ctx.state.status ?? ""))) return false;
    const productId = ctx.state.selectedProductId;
    if (!productId) return false;
    const product = ctx.config.products.find((p) => p.id === productId);
    if (!product || !String(product.priceText ?? product.price ?? "").trim()) return false;
    const purchased = Array.isArray(ctx.state.purchasedProductIds) ? ctx.state.purchasedProductIds : [];
    if (purchased.includes(productId)) return false;
    const hit = detectTextCharge({ agentText: finalText, customerText, methods: ctx.config.payment?.methods ?? [] });
    if (!hit) return false;

    ctx.state.status = "ESPERANDO_PAGO";
    ctx.state.lastPaymentPromptAt = new Date().toISOString();
    // El cliente retomó la compra: la pausa de seguimiento que pidió antes ya no aplica
    // (salvo que la haya pedido en este mismo turno), igual que en la herramienta de cobro.
    if (!ctx.postponedThisTurn) ctx.state.followupPostponed = null;
    const why = hit.via === "captura" ? "pidió la captura" : "el cliente quiso pagar";
    (ctx.guardEvents ??= []).push(`cobro registrado por el sistema (el agente dio los datos de pago sin llamar a la herramienta; ${why})`);
    console.log(`[agent] cobro registrado por el sistema (${hit.via}) producto=${productId} convo=${ctx.conversationId}`);
    return true;
  } catch (err) {
    console.warn("[agent] guardia de cobro por texto falló:", err instanceof Error ? err.message : err);
    return false;
  }
}
