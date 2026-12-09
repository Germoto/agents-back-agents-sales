/**
 * Envío de correo vía SMTP (nodemailer). ÚNICO transporte de toda la plataforma: todo
 * correo del sistema sale por aquí. Sin SMTP_HOST el canal queda deshabilitado y
 * sendMail devuelve { skipped: true } sin lanzar, para que los flujos que lo usan
 * (reportes) sigan operando por WhatsApp. Transport singleton lazy.
 *
 * Remitente: la DIRECCIÓN del From es siempre la del usuario que se autentica
 * (SMTP_USER). Un From distinto rompe la alineación DMARC del dominio. SMTP_FROM
 * (o MAIL_FROM) solo aporta el nombre visible; `fromName` lo cambia por envío
 * (ej. "Pack Digital vía FlowApp"). Nunca se pone la cabecera Sender. Para que las
 * respuestas vayan a otro buzón se usa replyTo (o SMTP_REPLY_TO), no el From.
 */

import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env";

/** Si el servidor de correo no responde, se corta rápido en vez de colgar el flujo que envía. */
const TIMEOUT_MS = 10_000;

let transport: Transporter | null = null;
let warned = false;

export function mailerEnabled(): boolean {
  return Boolean(env.SMTP_HOST);
}

/** TLS implícito: lo pide SMTP_SECURE="1", y el puerto 465 lo exige siempre. Puro. */
export function isImplicitTls(port: number, secureFlag: string): boolean {
  return port === 465 || secureFlag === "1";
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/**
 * Remitente efectivo. `configured` es SMTP_FROM/MAIL_FROM ("Nombre <correo>" o solo el
 * correo). Si SMTP_USER es un correo, la dirección es SIEMPRE esa; `ignored` trae la
 * dirección configurada que se descartó por no coincidir. Puro.
 */
export function resolveFrom(configured: string, smtpUser: string): { name: string; address: string; ignored: string | null } {
  const raw = configured.trim();
  const m = raw.match(/^(.*)<([^>]+)>\s*$/);
  const name = m ? m[1].trim().replace(/^"(.*)"$/, "$1").trim() : "";
  const wanted = (m ? m[2] : raw).trim();
  const user = smtpUser.trim();
  if (EMAIL_RE.test(user)) {
    const mismatch = wanted && wanted.toLowerCase() !== user.toLowerCase();
    return { name, address: user, ignored: mismatch ? wanted : null };
  }
  return { name, address: wanted || user, ignored: null };
}

function platformFrom(): { name: string; address: string } {
  const from = resolveFrom(env.SMTP_FROM || env.MAIL_FROM, env.SMTP_USER);
  if (from.ignored && !warned) {
    warned = true;
    console.warn(`[mailer] El remitente configurado (${from.ignored}) no coincide con SMTP_USER: se usa ${from.address} para no romper DMARC.`);
  }
  return { name: from.name, address: from.address };
}

function getTransport(): Transporter {
  if (!transport) {
    transport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: isImplicitTls(env.SMTP_PORT, env.SMTP_SECURE),
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      connectionTimeout: TIMEOUT_MS,
      greetingTimeout: TIMEOUT_MS,
      socketTimeout: TIMEOUT_MS * 3,
    });
  }
  return transport;
}

/** Datos no secretos de la configuración, para el comando de prueba y los logs. */
export function mailerInfo() {
  const from = platformFrom();
  return {
    enabled: mailerEnabled(),
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    tlsImplicito: isImplicitTls(env.SMTP_PORT, env.SMTP_SECURE),
    usuario: env.SMTP_USER,
    claveDefinida: Boolean(env.SMTP_PASS),
    remitente: from.name ? `${from.name} <${from.address}>` : from.address,
    replyTo: env.SMTP_REPLY_TO || null,
  };
}

/** Conecta y se autentica sin enviar nada. Lanza con el motivo si falla. */
export async function verifyMailer(): Promise<void> {
  if (!mailerEnabled()) throw new Error("SMTP_HOST no está configurado: el correo está deshabilitado.");
  await getTransport().verify();
}

export async function sendMail(opts: {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Nombre visible del remitente; la dirección sigue siendo la de la plataforma. */
  fromName?: string;
  replyTo?: string;
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>;
  /** Invitación de calendario (nodemailer la envía como text/calendar; method=REQUEST|CANCEL). */
  icalEvent?: { method: "REQUEST" | "CANCEL" | "PUBLISH"; content: string };
}): Promise<{ skipped: boolean }> {
  if (!mailerEnabled()) return { skipped: true };
  const base = platformFrom();
  const name = opts.fromName || base.name;
  await getTransport().sendMail({
    from: name ? { name, address: base.address } : base.address,
    to: opts.to,
    subject: opts.subject,
    html: opts.html,
    text: opts.text,
    replyTo: opts.replyTo || env.SMTP_REPLY_TO || undefined,
    attachments: opts.attachments,
    icalEvent: opts.icalEvent ? { method: opts.icalEvent.method, content: opts.icalEvent.content } : undefined,
  });
  return { skipped: false };
}
