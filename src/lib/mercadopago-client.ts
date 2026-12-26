/**
 * Cliente mínimo de la API de Mercado Pago (sin SDK, fetch directo).
 *
 * Se usa con el Access Token de la aplicación MP de CADA tenant (cifrado en
 * PaymentConfig.mpAccessToken). Tres operaciones:
 *  - users/me: validar el token ("probar conexión").
 *  - checkout/preferences: crear el link de pago (Checkout Pro, init_point).
 *  - v1/payments/:id: verificar un pago notificado por webhook (fuente de
 *    verdad — el webhook de MP solo trae el id; nunca confiamos en el payload).
 */

const MP_API = "https://api.mercadopago.com";

async function mpFetch<T>(accessToken: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${MP_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const message =
      (body as { message?: string } | null)?.message ?? `Mercado Pago respondió HTTP ${res.status}`;
    throw new Error(message);
  }
  return body as T;
}

export interface MpAccount {
  id: number;
  nickname: string;
  email?: string;
  site_id?: string;
}

/** Valida el token y devuelve la cuenta (probar conexión). */
export function mpGetMe(accessToken: string): Promise<MpAccount> {
  return mpFetch<MpAccount>(accessToken, "/users/me");
}

export interface MpPreference {
  id: string;
  init_point: string;
  sandbox_init_point?: string;
}

/** Crea una preference de Checkout Pro y devuelve el link de pago (init_point). */
export function mpCreatePreference(
  accessToken: string,
  opts: {
    title: string;
    amount: number;
    /** Varios ítems (tienda web con carrito). Si viene, reemplaza al ítem único title/amount. */
    items?: { title: string; amount: number; quantity?: number }[];
    currency?: string;
    externalReference: string;
    notificationUrl?: string;
    /** URLs de retorno tras el checkout (success/failure/pending). */
    backUrls?: { success: string; failure: string; pending: string };
    /** Con backUrls: volver automáticamente al aprobar. */
    autoReturn?: boolean;
    /** Vigencia del link: pasada esa fecha Mercado Pago lo muestra como no disponible. Sin valor = no vence. */
    expiresAt?: Date;
  },
): Promise<MpPreference> {
  return mpFetch<MpPreference>(accessToken, "/checkout/preferences", {
    method: "POST",
    body: JSON.stringify({
      items: (opts.items?.length ? opts.items : [{ title: opts.title, amount: opts.amount, quantity: 1 }]).map((it) => ({
        title: it.title.slice(0, 250),
        quantity: it.quantity ?? 1,
        unit_price: Number(it.amount.toFixed(2)),
        currency_id: opts.currency ?? "PEN",
      })),
      external_reference: opts.externalReference,
      ...(opts.notificationUrl ? { notification_url: opts.notificationUrl } : {}),
      ...(opts.backUrls ? { back_urls: opts.backUrls } : {}),
      ...(opts.backUrls && opts.autoReturn ? { auto_return: "approved" } : {}),
      ...(opts.expiresAt
        ? {
            expires: true,
            expiration_date_from: mpDate(new Date()),
            expiration_date_to: mpDate(opts.expiresAt),
          }
        : {}),
    }),
  });
}

/** Fecha en el formato que documenta Mercado Pago: ISO 8601 con milisegundos y desfase ("2017-02-28T12:00:00.000-04:00"). */
function mpDate(date: Date): string {
  return date.toISOString().replace("Z", "+00:00");
}

export interface MpPayment {
  id: number;
  status: string; // approved | pending | rejected | ...
  transaction_amount: number;
  currency_id?: string;
  external_reference?: string | null;
  date_approved?: string | null;
  payer?: { email?: string; first_name?: string; last_name?: string };
}

/** Verifica un pago contra la API (fuente de verdad del webhook). */
export function mpGetPayment(accessToken: string, paymentId: string): Promise<MpPayment> {
  return mpFetch<MpPayment>(accessToken, `/v1/payments/${encodeURIComponent(paymentId)}`);
}

export interface MpFeeConfig {
  feeMode: string; // "TENANT" | "CUSTOMER"
  feePercent: number;
  feeFixed: number;
  feeIgv: boolean;
}

/**
 * Monto del link según quién asume la comisión. En modo CUSTOMER se hace
 * gross-up: MP cobra su % sobre el TOTAL cobrado, así que para que el tenant
 * reciba `price` neto: total = (price + fijo·igv) / (1 − %·igv).
 */
export function mpLinkAmount(price: number, cfg: MpFeeConfig): number {
  if (cfg.feeMode !== "CUSTOMER") return round2(price);
  const igv = cfg.feeIgv ? 1.18 : 1;
  const rate = (cfg.feePercent / 100) * igv;
  if (rate >= 0.9) return round2(price); // config absurda: no aplicar
  const total = (price + cfg.feeFixed * igv) / (1 - rate);
  return Math.ceil(total * 100) / 100;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// Yape con código de aprobación (Checkout API): token con la clave pública + pago
// ---------------------------------------------------------------------------

/**
 * Error de un cobro con Yape. `kind` dice qué hacer:
 *  - "input": Mercado Pago rechazó el celular o el código (el comprador corrige y reintenta);
 *  - "unavailable": Mercado Pago no respondió o falló (se ofrece el pago al número).
 */
export class MpYapeError extends Error {
  constructor(
    public kind: "input" | "unavailable",
    message: string,
    /** En qué llamada falló y qué respondió Mercado Pago (para el diagnóstico; no se le muestra al comprador). */
    public step: "token" | "pago" = "token",
    public httpStatus: number = 0,
  ) {
    super(message);
  }
}

async function yapeFetch<T>(step: "token" | "pago", url: string, init: RequestInit): Promise<T> {
  let res: Response;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20_000);
  try {
    res = await fetch(url, { ...init, signal: ctrl.signal });
  } catch (err) {
    throw new MpYapeError("unavailable", err instanceof Error ? err.message : "sin respuesta", step, 0);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text().catch(() => "");
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!res.ok) {
    const b = body as { message?: string; error?: string; cause?: Array<{ code?: unknown; description?: string }> } | null;
    const cause = Array.isArray(b?.cause) && b.cause.length ? ` [${b.cause.map((c) => `${c.code ?? ""} ${c.description ?? ""}`.trim()).join("; ")}]` : "";
    const message = `${b?.message ?? b?.error ?? `HTTP ${res.status}`}${cause}`.slice(0, 300);
    // 401/403 es un problema de credenciales del negocio, no del comprador.
    const kind = res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 403 ? "unavailable" : "input";
    throw new MpYapeError(kind, message, step, res.status);
  }
  return body as T;
}

/** Token de un solo uso para cobrar con Yape: celular + código de aprobación de la app. */
export async function mpCreateYapeToken(publicKey: string, input: { phone: string; otp: string; requestId: string }): Promise<string> {
  const out = await yapeFetch<{ id?: string }>("token", `${MP_API}/platforms/pci/yape/v1/payment?public_key=${encodeURIComponent(publicKey)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phoneNumber: input.phone, otp: input.otp, requestId: input.requestId }),
  });
  if (!out?.id) throw new MpYapeError("unavailable", "Mercado Pago no devolvió el token de Yape", "token", 200);
  return out.id;
}

export interface MpYapePayment extends MpPayment {
  status_detail?: string;
  three_ds_info?: { external_resource_url?: string; creq?: string } | null;
}

/** Comprador y productos del pedido: Mercado Pago aprueba más cuando conoce a quién y qué se cobra. */
export type MpBuyer = { name?: string | null; email: string; phone?: string | null };
export type MpItem = { id: string; title: string; quantity: number; unitPrice: number };

/** Categorías de Mercado Pago (api.mercadopago.com/item_categories) según el rubro del negocio. Puro. */
export function mpCategoryFor(vertical: string | null | undefined): string {
  switch (String(vertical ?? "").toUpperCase()) {
    case "INFOPRODUCT":
    case "STREAMER":
      return "virtual_goods";
    case "SERVICE":
      return "services";
    default:
      return "others";
  }
}

/** Nombre y apellido a partir del nombre completo del checkout. Puro. */
export function splitBuyerName(name: string | null | undefined): { first: string; last: string } {
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: "", last: "" };
  if (parts.length === 1) return { first: parts[0], last: "" };
  // Dos apellidos es lo usual: «Juan Carlos Pérez García» → nombres «Juan Carlos».
  const cut = parts.length >= 4 ? parts.length - 2 : 1;
  return { first: parts.slice(0, cut).join(" "), last: parts.slice(cut).join(" ") };
}

/** Teléfono partido en código de país y número, como lo pide Mercado Pago. Puro. */
export function splitBuyerPhone(phone: string | null | undefined): { area_code: string; number: string } | null {
  const d = String(phone ?? "").replace(/\D/g, "");
  if (d.length < 8) return null;
  if (d.startsWith("51") && d.length === 11) return { area_code: "51", number: d.slice(2) };
  return d.length > 10 ? { area_code: d.slice(0, d.length - 10), number: d.slice(-10) } : { area_code: "", number: d };
}

/**
 * Datos del comprador y del pedido que acompañan al cobro (guía de Mercado Pago para
 * mejorar la aprobación): payer completo y `additional_info` con los productos. Puro.
 */
export function mpPaymentContext(buyer: MpBuyer, items: MpItem[], category: string): { payer: Record<string, unknown>; additional_info: Record<string, unknown> } {
  const n = splitBuyerName(buyer.name);
  const phone = splitBuyerPhone(buyer.phone);
  const person = { ...(n.first ? { first_name: n.first } : {}), ...(n.last ? { last_name: n.last } : {}), ...(phone ? { phone } : {}) };
  return {
    payer: { email: buyer.email, ...person },
    additional_info: {
      items: items.slice(0, 20).map((it) => ({
        id: it.id,
        title: it.title.slice(0, 120),
        description: it.title.slice(0, 200),
        category_id: category,
        quantity: Math.max(1, Math.round(it.quantity)),
        unit_price: Number(it.unitPrice.toFixed(2)),
      })),
      ...(Object.keys(person).length ? { payer: person } : {}),
    },
  };
}

/** ¿Mercado Pago lo rechazó por su modelo de riesgo? Reintentar con los mismos datos empeora el resultado. Puro. */
export function isRiskRejection(detail: string | null | undefined): boolean {
  return detail === "cc_rejected_high_risk" || detail === "cc_rejected_blacklist";
}

type MpChargeCommon = {
  amount: number;
  description: string;
  buyer: MpBuyer;
  items: MpItem[];
  category: string;
  externalReference: string;
  notificationUrl?: string;
  idempotencyKey: string;
  /** Identificador del dispositivo del comprador (script de seguridad de Mercado Pago). */
  deviceId?: string | null;
};

function chargeHeaders(accessToken: string, opts: MpChargeCommon): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "X-Idempotency-Key": opts.idempotencyKey,
    ...(opts.deviceId ? { "X-meli-session-id": opts.deviceId } : {}),
  };
}

function chargeBody(opts: MpChargeCommon): Record<string, unknown> {
  const ctx = mpPaymentContext(opts.buyer, opts.items, opts.category);
  return {
    transaction_amount: Number(opts.amount.toFixed(2)),
    description: opts.description.slice(0, 200),
    payer: ctx.payer,
    additional_info: ctx.additional_info,
    external_reference: opts.externalReference,
    ...(opts.notificationUrl ? { notification_url: opts.notificationUrl } : {}),
  };
}

/** Cobra con el token de Yape. La respuesta trae `status` approved o rejected. */
export function mpCreateYapePayment(accessToken: string, opts: MpChargeCommon & { token: string }): Promise<MpYapePayment> {
  return yapeFetch<MpYapePayment>("pago", `${MP_API}/v1/payments`, {
    method: "POST",
    headers: chargeHeaders(accessToken, opts),
    body: JSON.stringify({ ...chargeBody(opts), token: opts.token, installments: 1, payment_method_id: "yape" }),
  });
}

/**
 * Cobra con el token de una tarjeta (los datos de la tarjeta nunca pasan por aquí: el
 * navegador se los da a Mercado Pago y devuelve el token). Pide la verificación del banco
 * solo cuando el banco la exige (`three_d_secure_mode: optional`).
 */
export function mpCreateCardPayment(
  accessToken: string,
  opts: MpChargeCommon & { token: string; paymentMethodId: string; issuerId?: string | null; installments: number; identification?: { type: string; number: string } | null },
): Promise<MpYapePayment> {
  const body = chargeBody(opts);
  return yapeFetch<MpYapePayment>("pago", `${MP_API}/v1/payments`, {
    method: "POST",
    headers: chargeHeaders(accessToken, opts),
    body: JSON.stringify({
      ...body,
      payer: { ...(body.payer as object), ...(opts.identification ? { identification: opts.identification } : {}) },
      token: opts.token,
      installments: Math.max(1, Math.round(opts.installments)),
      payment_method_id: opts.paymentMethodId,
      ...(opts.issuerId ? { issuer_id: opts.issuerId } : {}),
      three_d_secure_mode: "optional",
      capture: true,
      binary_mode: false,
    }),
  });
}

/** Estado de un pago ya creado (tras la verificación del banco). */
export function mpGetPaymentStatus(accessToken: string, paymentId: string): Promise<MpYapePayment> {
  return yapeFetch<MpYapePayment>("pago", `${MP_API}/v1/payments/${encodeURIComponent(paymentId)}`, { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } });
}

/** Qué decirle al comprador cuando su tarjeta no pasa. Puro. */
export function cardRejectionText(detail: string | null | undefined): string {
  switch (detail) {
    case "cc_rejected_insufficient_amount":
      return "Tu tarjeta no tiene saldo suficiente. Prueba con otra tarjeta u otro método.";
    case "cc_rejected_bad_filled_security_code":
      return "El código de seguridad (CVV) no es correcto.";
    case "cc_rejected_bad_filled_date":
      return "La fecha de vencimiento no es correcta.";
    case "cc_rejected_bad_filled_card_number":
      return "El número de tarjeta no es correcto.";
    case "cc_rejected_bad_filled_other":
      return "Revisa los datos de tu tarjeta.";
    case "cc_rejected_call_for_authorize":
      return "Tu banco pide que autorices este pago. Llámalo o hazlo desde su app e inténtalo otra vez.";
    case "cc_rejected_card_disabled":
      return "Tu tarjeta no está habilitada para compras por internet. Actívala con tu banco o usa otra.";
    case "cc_rejected_max_attempts":
      return "Superaste el número de intentos con esta tarjeta. Usa otra tarjeta u otro método.";
    case "cc_rejected_duplicated_payment":
      return "Ya hiciste un pago por este monto hace un momento. Revisa antes de intentar otra vez.";
    case "cc_rejected_invalid_installments":
      return "Tu tarjeta no acepta ese número de cuotas. Elige otra cantidad.";
    case "cc_rejected_3ds_mandatory":
    case "cc_rejected_3ds_challenge":
      return "Tu banco no pudo verificar la compra. Inténtalo otra vez o usa otro método.";
    default:
      return "Tu banco no aprobó el pago. Prueba con otra tarjeta u otro método.";
  }
}

/** Motivo de un rechazo en palabras simples, para el dueño (panel, Copiloto y contexto del agente). Puro. */
export function rejectionReasonText(detail: string | null | undefined): string {
  switch (detail) {
    case "cc_rejected_high_risk":
      return "Mercado Pago lo marcó como riesgo";
    case "cc_rejected_blacklist":
      return "Mercado Pago bloqueó este medio de pago";
    case "cc_rejected_insufficient_amount":
      return "sin saldo o límite suficiente";
    case "cc_rejected_bad_filled_security_code":
      return "código incorrecto o vencido";
    case "cc_rejected_max_attempts":
      return "demasiados intentos";
    case "cc_rejected_call_for_authorize":
      return "el banco pide autorizar el pago";
    case "cc_rejected_card_type_not_allowed":
    case "cc_rejected_card_disabled":
      return "sin compras por internet habilitadas";
    case "cc_rejected_duplicated_payment":
      return "pago duplicado";
    case "cc_rejected_form_error":
    case "cc_rejected_bad_filled_other":
    case "cc_rejected_bad_filled_card_number":
    case "cc_rejected_bad_filled_date":
      return "datos mal escritos";
    case "cc_rejected_3ds_mandatory":
    case "cc_rejected_3ds_challenge":
      return "no completó la verificación del banco";
    case "cc_rejected_other_reason":
      return "el banco no lo aprobó";
    default:
      return detail ? `rechazado (${detail})` : "rechazado";
  }
}

/** Qué decirle al comprador cuando Yape rechaza el cobro. Puro. */
export function yapeRejectionText(detail: string | null | undefined): string {
  switch (detail) {
    case "cc_rejected_bad_filled_security_code":
      return "El código de aprobación no es correcto o ya venció. Genera uno nuevo en tu app Yape e inténtalo otra vez.";
    case "cc_rejected_insufficient_amount":
      return "Tu Yape no tiene saldo suficiente o el monto supera tu límite diario.";
    case "cc_rejected_max_attempts":
      return "Superaste el número de intentos. Espera unos minutos o paga con otro método.";
    case "cc_rejected_call_for_authorize":
      return "Tu Yape pide que autorices este pago. Revísalo en tu app e inténtalo otra vez.";
    case "cc_rejected_card_type_not_allowed":
      return "Tu Yape no tiene habilitadas las compras por internet. Actívalas en tu app o paga con otro método.";
    case "cc_rejected_form_error":
      return "Revisa tu celular de Yape y el código de aprobación.";
    default:
      return "Yape no aprobó el pago. Inténtalo otra vez o paga con otro método.";
  }
}
