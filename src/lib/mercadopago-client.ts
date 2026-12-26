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
}

/** Cobra con el token de Yape. La respuesta trae `status` approved o rejected. */
export function mpCreateYapePayment(
  accessToken: string,
  opts: { token: string; amount: number; description: string; email: string; externalReference: string; notificationUrl?: string; idempotencyKey: string },
): Promise<MpYapePayment> {
  return yapeFetch<MpYapePayment>("pago", `${MP_API}/v1/payments`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "X-Idempotency-Key": opts.idempotencyKey },
    body: JSON.stringify({
      token: opts.token,
      transaction_amount: Number(opts.amount.toFixed(2)),
      description: opts.description.slice(0, 200),
      installments: 1,
      payment_method_id: "yape",
      payer: { email: opts.email },
      external_reference: opts.externalReference,
      ...(opts.notificationUrl ? { notification_url: opts.notificationUrl } : {}),
    }),
  });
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
