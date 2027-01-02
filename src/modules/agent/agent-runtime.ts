/**
 * Loop del agente: arma system prompt + historial, llama a OpenAI con
 * tool-calling y ejecuta herramientas hasta que el modelo produce el texto
 * final para el cliente. Reemplaza el mega-nodo de n8n.
 */

import { chatCompletion, type ChatMessage } from "../../lib/openai";
import { buildSystemPrompt, splitCacheBlocks } from "./agent-prompt";
import { nativeCacheEligible } from "../../lib/anthropic-native";
import { loadExternalNotes } from "./external-notes";
import { HUMAN_AGENT_TAG, REMINDER_TAG, type ConversationState } from "./conversation.service";
import { buildKnowledgeHint, trailingUserText } from "./faq-match";
import { toolDefinitionsFor, executeTool, emailDeliveryAvailable, shippingOf, postponeAvailable, reportPaymentForReview, externalOrdersEnabled, agentHttpActionsOf, chatScopeOf, type TurnContext } from "./agent-tools";
import { currentOrderFor } from "../orders/order-money";
import { agentStoreLinks } from "../storefront/storefront-public-url";
import type { PromptExtras } from "./agent-prompt";
import { summarizeCart } from "./cart.service";
import { mpChatOn, ownerReviewsPayments } from "./payment-methods";
import { promisesPaymentLink, pastesMpLink, maskMpLinks } from "./mp-link-guard";
import { promisesFollowupDate, parsePromisedDate } from "./postpone-guard";
import { normalizeSmartFollowup, activePostpone, formatPostponeDate } from "../scheduler/smart-followup";
import { zonedParts } from "../scheduler/quiet-hours";
import { findUpcomingBookingForCustomer } from "../bookings/bookings.service";
import { formatSlotLabel } from "../bookings/availability.service";
import { extractEmail } from "../../lib/email";
import { prisma } from "../../lib/prisma";
import { voiceRuleApplies, VOICE_DUE_NOTE, voiceRetryNote } from "./voice-guard";
import { voiceToolAvailable } from "./agent-tools";
import { claimsEmailSent, emailPendingRetryNote } from "./chat-receipt";
import {
  deniesHavingIt,
  sampleGuardDecision,
  stripSearchClaims,
  sampleRetryNote,
  sampleAlreadySent,
  driveDenialRetryNote,
  DRIVE_REQUEST_PARAMS,
  DRIVE_REQUEST_SYSTEM,
  DRIVE_REQUEST_TOOL,
  DRIVE_SEARCH_TOOLS,
  parseDriveRequest,
  stripSendPlaceholders,
  promisesAttachment,
  pickPromisedFile,
} from "../drive/drive-link-guard";
import { deliveryDriveRefs } from "../../lib/google-drive";

const MAX_ITERATIONS = 6;

/**
 * Nota del turno «Responder con el bot»: el asesor lleva el chat y pidió que el agente
 * conteste lo que el cliente dejó sin respuesta. Genérica para todos los negocios.
 */
export const ANSWER_ONLY_NOTE =
  "TURNO A PEDIDO DEL ASESOR: este chat lo atiende un asesor humano y te pidió responder SOLO lo que el cliente dejó sin contestar en sus últimos mensajes. " +
  "Responde esa duda de forma breve y útil con la información que tienes (producto, archivos, lo que ya compró). " +
  "En este turno NO cobras, NO envías métodos ni links de pago, NO validas pagos, NO entregas productos, NO registras pedidos ni citas y NO prometes escribirle después. " +
  "Si el cliente pide algo de eso, dile en una línea que el asesor lo atiende enseguida. No ofrezcas otros productos ni cierres con una pregunta de venta. " +
  "Si de verdad no hay nada pendiente que responder, no escribas nada.";
/** Frases típicas de "no me escribas más" (sin acentos obligatorios). */
const OPT_OUT_RE =
  /\b((ya )?no (me |nos |m)?(escrib|molest|insist|mand|envi)|dej(a|e|en|ar) de (escribir|molestar|insistir|mandar|enviar)|no (me )?(vuelv|vuelva|vuelvan|volver) a escribir|b[oó]rr(a|e|en)(me|nos)|elim[ií]n(a|e|en)(me|nos)|no (me )?interesa[,.! ]+(no|ya no|deja|dejen)|no quiero (que (me )?escrib|recibir|m[aá]s mensajes)|s[aá](c|q)(a|ame|anos|uenme|enme|uennos) de (la|su|tu) lista|^\s*stop\s*$)/i;
const FALLBACK_TEXT =
  "Disculpa, tuve un problema para procesar tu mensaje. ¿Me lo repites o me dices qué producto te interesa?";

const TURN_LOG_MAX_TURNS = 10;
const TURN_LOG_MAX_TOOLS = 12;

/** Anota en el registro del turno una herramienta ejecutada y si devolvió error. */
/** Producto cuya entrega de Drive se consulta: el que está en foco o el único que tiene Drive. */
function driveProductInFocus(ctx: TurnContext): { id: string } | null {
  const withDrive = (ctx.config.products ?? []).filter((p) => deliveryDriveRefs(p.digitalDelivery as Parameters<typeof deliveryDriveRefs>[0]).length > 0);
  const focus = withDrive.find((p) => p.id === ctx.state.selectedProductId);
  return focus ?? (withDrive.length === 1 ? withDrive[0] : null);
}

/** Total de coincidencias que devolvió buscar_en_drive (0 si falló o no trajo nada). */
function driveTotalOf(result: string): number {
  try {
    const r = JSON.parse(result) as { ok?: boolean; total?: number; totalEnCarpeta?: number };
    return r.ok === false ? 0 : Number(r.total ?? r.totalEnCarpeta ?? 0) || 0;
  } catch {
    return 0;
  }
}

function logTool(ctx: TurnContext, name: string, result: string, sistema = false): void {
  let ok = true;
  let error: string | undefined;
  try {
    const r = JSON.parse(result) as { ok?: unknown; error?: unknown } | null;
    if (r && typeof r === "object" && (r.ok === false || (r.error && r.ok !== true))) {
      ok = false;
      error = typeof r.error === "string" ? r.error.slice(0, 160) : undefined;
    }
  } catch {
    // Resultado que no es JSON: se cuenta como ejecutada sin error.
  }
  (ctx.turnLog ??= []).push({ tool: name, ok, ...(error ? { error } : {}), ...(sistema ? { sistema: true } : {}) });
}

/**
 * Pasa el registro del turno al estado de la conversación (últimos turnos, con tope).
 * Se llama al cerrar el turno, antes de guardar el estado. Un turno sin herramientas
 * ni guardias no se anota.
 */
export function recordTurnLog(ctx: TurnContext, now = new Date()): void {
  const tools = (ctx.turnLog ?? []).slice(0, TURN_LOG_MAX_TOOLS);
  const guards = ctx.guardEvents ?? [];
  if (!tools.length && !guards.length) return;
  const prev = Array.isArray(ctx.state.turnLog) ? ctx.state.turnLog : [];
  ctx.state.turnLog = [...prev, { at: now.toISOString(), tools, ...(guards.length ? { guards } : {}) }].slice(-TURN_LOG_MAX_TURNS);
}

const POSTPONE_GUARD_NOTE =
  "[Nota del sistema, no la escribió el cliente] Tu mensaje anterior NO se envió: promete escribirle al cliente en una fecha, pero no llamaste a posponer_seguimiento, así que ese día no saldría ningún mensaje y los recordatorios automáticos le llegarían antes. Llama AHORA a posponer_seguimiento con `fecha` (AAAA-MM-DD), `hora` (HH:mm) y `mensaje` (el texto que recibirá ese día) y después confírmale el momento en una línea. Si en realidad no corresponde escribirle ese día, responde sin prometer una fecha.";

/** Herramientas que ya dejan programado un contacto: con ellas la promesa de fecha está cubierta. */
const SCHEDULING_TOOLS = new Set(["agendar_recordatorio", "agendar_servicio", "reprogramar_cita"]);

const tzOf = (ctx: TurnContext) => (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";

/** ¿La guardia de la fecha prometida tiene algo que revisar en este turno? */
function postponeGuardApplies(ctx: TurnContext): boolean {
  if (ctx.postponedThisTurn || ctx.handoffThisTurn) return false;
  return !(ctx.toolsCalled ?? []).some((t) => SCHEDULING_TOOLS.has(t));
}

/** El texto solo repite una pausa que ya está programada para ese mismo día. */
function restatesActivePostpone(ctx: TurnContext, text: string, customerText: string): boolean {
  const active = activePostpone(ctx.state);
  if (!active) return false;
  const tz = tzOf(ctx);
  const parsed = parsePromisedDate(text, { now: new Date(), tz, customerText });
  if (!parsed?.fecha) return true;
  const p = zonedParts(active.until, tz);
  return parsed.fecha === `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * Red de seguridad de la fecha prometida: el modelo prometió escribir en una fecha y no
 * llamó a posponer_seguimiento ni después de la nota. El sistema lee el día y la hora
 * del texto y programa el mensaje de respaldo del negocio con la misma herramienta. Si
 * no logra leer la fecha, no programa nada y deja una nota interna en el chat.
 */
async function systemPostpone(ctx: TurnContext, promise: string, customerText: string): Promise<void> {
  const smart = normalizeSmartFollowup(ctx.config.agent.followupConfig);
  const parsed = parsePromisedDate(promise, { now: new Date(), tz: tzOf(ctx), customerText });
  if (parsed) {
    const result = await executeTool("posponer_seguimiento", { ...parsed, mensaje: smart.postpone.fallbackMessage }, ctx).catch((err) =>
      JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "tool error" }),
    );
    logTool(ctx, "posponer_seguimiento", result, true);
    const active = ctx.postponedThisTurn ? activePostpone(ctx.state) : null;
    if (active) {
      (ctx.toolsCalled ??= []).push("posponer_seguimiento");
      const when = formatPostponeDate(active.until, tzOf(ctx));
      (ctx.guardEvents ??= []).push(`fecha prometida sin posponer: el sistema programó el mensaje de respaldo para el ${when}`);
      console.warn(`[agent] fecha prometida sin herramienta (guardia: programado por el sistema para ${when}) convo=${ctx.conversationId}: ${promise.slice(0, 160)}`);
      return;
    }
  }
  (ctx.guardEvents ??= []).push("fecha prometida sin posponer: el sistema no pudo leer la fecha y no programó nada");
  (ctx.systemNotes ??= []).push(
    `🗓️ El agente le prometió al cliente escribirle en una fecha («${promise.slice(0, 140)}») y no la programó. El sistema no pudo leer esa fecha, así que no quedó ningún mensaje programado: revisa este chat.`,
  );
  console.warn(`[agent] fecha prometida sin herramienta (guardia: fecha ilegible, sin programar) convo=${ctx.conversationId}: ${promise.slice(0, 160)}`);
}

/** Respuesta literal del modelo cuando no queda nada por contestar (ver TRAILING_ASSISTANT_NOTE). */
export const NO_REPLY_TOKEN = "SIN_RESPUESTA";
/**
 * Nota en rol usuario que cierra un historial que termina en mensaje del bot. Pasa
 * cuando el cliente escribe MIENTRAS el bot responde: la respuesta se graba después
 * del mensaje nuevo y el siguiente turno ve el historial terminando en el bot. Claude
 * 5.x rechaza esa petición ("does not support assistant message prefill… must end
 * with a user message"); OpenAI la toleraba. La nota deja claro qué responder.
 */
const TRAILING_ASSISTANT_NOTE =
  "[Sistema: el cliente escribió sus últimos mensajes MIENTRAS respondías, así que tu última respuesta no los tuvo en cuenta. " +
  `Responde ahora lo que haya quedado sin atender. Si tu última respuesta ya lo cubre todo, contesta exactamente ${NO_REPLY_TOKEN} (sin nada más).]`;

/** Textos reales que el bot envió (sin los marcadores "[se envió una imagen…]"), del más reciente al más antiguo. */
function recentBotTexts(history: ChatMessage[], max: number): string[] {
  const out: string[] = [];
  for (let i = history.length - 1; i >= 0 && out.length < max; i--) {
    const m = history[i];
    if (m.role !== "assistant" || typeof m.content !== "string") continue;
    const t = m.content.trim();
    if (!t || /^\[se envió [^\]]*\]$/i.test(t)) continue;
    out.push(t);
  }
  return out;
}

/** Texto comparable: minúsculas, sin tildes, sin emojis ni signos, espacios colapsados. */
function comparableText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * ¿El texto es igual a uno de los últimos mensajes que el bot ya envió? Solo se usa en
 * el turno que corre porque el cliente escribió MIENTRAS el bot respondía (pasó en prod:
 * tras la ficha, el segundo turno repitió el mismo cierre «¿Deseas para Lima o para
 * provincia?»). Igualdad del texto completo: una respuesta que agrega algo nuevo sí sale.
 */
export function repeatsRecentBotText(text: string, history: ChatMessage[]): boolean {
  const mine = comparableText(text);
  if (!mine) return false;
  return recentBotTexts(history, 6).some((t) => comparableText(t) === mine);
}

/** ¿El seguimiento se acordó hace menos de 3 minutos? (el turno anterior, no una promesa vieja). */
export function justPostponed(state: { followupPostponed?: { setAt?: string } | null } | null | undefined, now: number = Date.now()): boolean {
  const at = state?.followupPostponed?.setAt ? new Date(state.followupPostponed.setAt).getTime() : NaN;
  return Number.isFinite(at) && now - at >= 0 && now - at < 3 * 60_000;
}

/**
 * Nota del turno que corre porque el cliente escribió mientras el bot respondía. Cita el
 * último texto del bot para que el modelo no lo repita; sin texto (solo multimedia) queda
 * la nota de siempre.
 */
export function trailingAssistantNote(history: ChatMessage[], opts: { justPostponed?: boolean } = {}): string {
  const last = recentBotTexts(history, 1)[0];
  if (!last) return TRAILING_ASSISTANT_NOTE;
  const quoted = last.length > 300 ? `${last.slice(0, 300)}…` : last;
  // El turno anterior acaba de acordar cuándo se le escribe: repetirlo suena a robot
  // (pasó en prod: dos mensajes seguidos con «te escribo el jueves a mediodía»).
  const postponed = opts.justPostponed
    ? " Hace un momento ya le confirmaste cuándo le vas a escribir: NO repitas esa confirmación ni vuelvas a posponer el seguimiento, salvo que el cliente haya pedido OTRO momento en sus últimos mensajes."
    : "";
  return (
    "[Sistema: el cliente escribió sus últimos mensajes MIENTRAS respondías, así que tu última respuesta no los tuvo en cuenta. " +
    `Tu último mensaje fue: «${quoted}». NO lo repitas ni lo digas con otras palabras.${postponed} ` +
    `Si el cliente hizo una PREGUNTA, respóndela siempre en un mensaje corto, aunque creas que tus mensajes anteriores ya lo dicen. ` +
    `Solo si NO preguntó nada y ya está todo cubierto, contesta exactamente ${NO_REPLY_TOKEN} (sin nada más).]`
  );
}

const QUESTION_START_RE =
  /^(que|cual|cuales|cuanto|cuanta|cuantos|cuantas|como|donde|adonde|cuando|quien|quienes|por que|para que|tienes|tienen|tiene|tendras|hay|habra|viene|vienen|trae|traen|incluye|incluyen|puedo|puedes|se puede|sirve|sirven|funciona|funcionan|aceptas|aceptan|envias|envian|haces|hacen|es para|son para)\b/;
/** Arranques que parecen pregunta y no lo son («que bueno», «cuando cobre te pago»). */
const NOT_QUESTION_RE =
  /^(que (bueno|bien|tal|chevere|bacan|pena|lastima|rico|lindo|genial|pase|tengas|te vaya)|como (no|quieras|digas|gustes|tu digas)|cuando (pueda|cobre|tenga|me paguen|llegue|salga|termine)|hay (te|nos|ahi)|tiene razon)\b/;

/**
 * ¿El texto del cliente es una pregunta? Con signo de interrogación, o empieza con una
 * palabra de pregunta y trae al menos tres palabras. «ok», «gracias», un emoji o
 * «mañana te yapeo» no lo son. Puro.
 */
export function looksLikeQuestion(text: string | null | undefined): boolean {
  const t = comparableTextKeepQ((text ?? "").trim());
  if (!/[a-zñ]{2}/.test(t)) return false;
  if (/[?¿]/.test(t)) return true;
  const plain = t.replace(/^(y|pero|oye|disculpa|amigo|bro|hola|buenas)\s+/, "");
  if (plain.split(" ").length < 3) return false;
  return QUESTION_START_RE.test(plain) && !NOT_QUESTION_RE.test(plain);
}

function comparableTextKeepQ(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9ñ?¿\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pregunta del cliente que quedó sin atender en el turno que corre porque escribió
 * mientras el bot respondía: se mira la última ráfaga de mensajes suyos. Devuelve el
 * texto de la pregunta o null. Puro.
 */
export function pendingCustomerQuestion(history: ChatMessage[]): string | null {
  let i = history.length - 1;
  while (i >= 0 && history[i].role !== "user") i--;
  let found: string | null = null;
  for (; i >= 0 && history[i].role === "user"; i--) {
    const c = history[i].content;
    if (typeof c === "string" && looksLikeQuestion(c)) found = c.trim();
  }
  return found ? found.slice(0, 240) : null;
}

const questionRetryNote = (question: string) =>
  `[Sistema: el cliente preguntó «${question}» y todavía no tiene respuesta. Contéstale esa pregunta ahora, en un mensaje corto y con lo que sabes del producto. ` +
  `No repitas tu mensaje anterior y no contestes ${NO_REPLY_TOKEN}.]`;

const UNANSWERED_QUESTION_EVENT = "pregunta sin respuesta: el cliente preguntó durante la respuesta y el modelo no contestó ni tras el reintento";

/**
 * El sistema le pidió al cliente un dato para validar su pago (el nombre del titular) y
 * el cliente acaba de responder con texto: validar no puede depender de que el modelo
 * se acuerde. `trailingUser` = lo que escribió el cliente después del pedido. Una vez
 * por pedido (`validationAskForcedAt`). Puro.
 */
export function answeredValidationAsk(
  state: Pick<ConversationState, "lastValidationAsk" | "validationAskForcedAt" | "status">,
  trailingUser: string,
  now = Date.now(),
): boolean {
  const ask = state.lastValidationAsk;
  if (!ask?.at || (ask.kind !== "needs_info" && ask.kind !== "confusion")) return false;
  if (state.validationAskForcedAt === ask.at) return false;
  const age = now - new Date(ask.at).getTime();
  if (!(age >= 0 && age <= 30 * 60 * 1000)) return false;
  if (CLOSED_SALE_STATUSES.has(state.status ?? "")) return false;
  return /\p{L}{2,}/u.test(trailingUser);
}

/** Venta cerrada o chat en manos de un asesor: ahí el sistema ya no fuerza validaciones ni reportes. */
const CLOSED_SALE_STATUSES: ReadonlySet<string> = new Set(["PAGADO", "ENTREGADO", "ASESOR_HUMANO"]);

const NARRATION_EVENT = "narración sobre el cliente descartada: el modelo explicó el turno en vez de callar";
const REPEATED_CLOSING_EVENT = "cierre repetido descartado: el cliente escribió durante la respuesta";

/**
 * ¿El texto es un comentario INTERNO del modelo y no un mensaje para el cliente?
 * (notas entre corchetes, auto-correcciones, narración del tipo "el cliente envió…").
 * Nunca deben llegar al cliente.
 */
const INTERNAL_NOTE_RE =
  /(respuesta vac[ií]a|mi respuesta anterior|respuesta anterior (tuvo|ten[ií]a|fue)|el cliente (solo |s[oó]lo |no |a[uú]n no |todav[ií]a no )?(ha )?(envi[oó]|escribi[oó]|mand[oó]|escrito|enviado|mandado)|nota interna|texto (final )?vac[ií]o|dej(o|ar[eé]|é) (el |mi )?(texto|mensaje|respuesta)( final)? (vac[ií]|en blanco)|el sistema ya (se )?le (respond|ped|pid|envi|avis|mand)|ya (le (respond[ií]|ped[ií]|envi[eé]|avis[eé]|mand[eé])|se le (respondi[oó]|pidi[oó]|envi[oó]|avis[oó]|mand[oó])) (el [a-záéíóú ]{0,25})?al cliente|no hay nada nuevo que|no hay nada (m[aá]s )?que (responder|contestar)|(despu[eé]s de|tras) mi [uú]ltim[oa] (respuesta|mensaje)|lo [uú]ltimo que me dijiste fue|pausa (ya )?(programada|activa)|(dejo|dejar[eé]|dej[eé]|mantengo|queda|qued[oó]) el seguimiento (para|pospuesto|programado|en pausa|pausado)|seguimiento (est[aá] |qued[oó] |queda )?(pospuesto|pausado)|el seguimiento (ya )?(est[aá]|qued[oó]|queda) programado|\(sin respuesta\)|SIN_RESPUESTA|turno en silencio|mi respuesta debe (ser|ir)|mientras (yo )?respond[ií]a|(mensaje|aviso|nota|instrucci[oó]n) (de|del) sistema|no (lo|la) escribi[oó] el cliente|reviso tu [uú]ltimo mensaje)/i;
/**
 * ¿El texto NARRA lo que hizo el cliente en vez de hablarle? («El cliente no escribió un
 * mensaje nuevo…», «El usuario solo agradeció»). Se usa en el turno que se abre cuando el
 * cliente escribió mientras el bot respondía: ahí el bot ya contestó segundos antes y lo
 * único válido es un mensaje PARA el cliente o el silencio (pasó en prod: la explicación
 * del modelo salió al chat). Solo verbos de conversación en pasado, para no callar una
 * respuesta legítima del tipo «El cliente paga con Yape desde tu panel». Puro.
 */
const NARRATES_CUSTOMER_RE =
  /^(el|la) (cliente|clienta|usuario|usuaria) (ya |solo |s[oó]lo |a[uú]n |todav[ií]a |tampoco |simplemente )*(no )?((ha|hab[ií]a) )?(me |nos |le |se )?(escribi[oó]|envi[oó]|mand[oó]|dijo|respondi[oó]|contest[oó]|pregunt[oó]|agradeci[oó]|salud[oó]|despidi[oó]|escrito|enviado|mandado|dicho|respondido|contestado|preguntado|agradecido)(?![a-záéíóúñ])/i;
export function narratesCustomer(text: string | null | undefined): boolean {
  const t = (text ?? "").trim().replace(/^[*_`"'(\[\s]+/, "");
  return NARRATES_CUSTOMER_RE.test(t);
}

export function isInternalNote(text: string | null | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  // Todo el mensaje es UNA sola nota entre paréntesis o corchetes, o una frase de "no digo nada".
  if (isBareNote(t) || isEmptyPhrase(t)) return true;
  return INTERNAL_NOTE_RE.test(t);
}

/**
 * ¿El texto ENTERO es una sola nota entre paréntesis o corchetes? «(sin texto adicional)»,
 * «[VACÍO]», «(Los datos de pago ya te llegaron arriba.)». Regla de forma, no de frases:
 * un vendedor no manda un mensaje que sea solo un paréntesis, así que cualquier variante
 * que invente el modelo cae aquí. Un mensaje normal con un paréntesis ADENTRO no coincide.
 */
export function isBareNote(text: string | null | undefined): boolean {
  const t = (text ?? "").trim().replace(/^[*_`"'\s]+|[*_`"'\s]+$/g, "");
  return /^[(\[][^()\[\]]*[)\]]\.?$/.test(t) && /[a-záéíóúñ]{3}/i.test(t);
}

/** Vocabulario de "no digo nada" que el modelo escribe en vez de la palabra clave. */
const EMPTY_PHRASE_RE =
  /^(sin|ning[uú]n|no hay) (m[aá]s )?(texto|mensaje|respuesta|comentario|contenido)s?( final)?( adicional(es)?| extra| m[aá]s| que (enviar|agregar|a[nñ]adir))?$|^((mensaje|texto|respuesta) )?vac[ií][oa]$|^nada (m[aá]s )?que (agregar|a[nñ]adir|enviar)$|^n\/?a$/i;

/** ¿El texto ENTERO es una frase de "no digo nada" sin paréntesis? («Sin texto adicional.») */
export function isEmptyPhrase(text: string | null | undefined): boolean {
  const t = (text ?? "").trim().replace(/^[*_`"'\s]+|[*_`"'.\s]+$/g, "");
  return !!t && t.length <= 60 && EMPTY_PHRASE_RE.test(t);
}

const NOTE_LINE_WORDS_RE =
  /sin (m[aá]s )?(texto|mensaje|respuesta|comentario)|vac[ií][oa]|el sistema|herramienta|nota interna|al cliente|el cliente|\bSIN_RESPUESTA\b/i;

/**
 * Quita de un mensaje normal las LÍNEAS que son solo una nota interna entre paréntesis o
 * corchetes («dale, te espero\n(sin texto adicional)»). Solo cuando la línea habla del
 * propio mensaje o del sistema: un paréntesis de venta («(pago único)») se conserva.
 */
export function stripNoteLines(text: string): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => {
    const l = line.trim();
    return !(l && (isEmptyPhrase(l) || (isBareNote(l) && NOTE_LINE_WORDS_RE.test(l))));
  });
  return kept.length === lines.length ? text : kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const TOOL_WORD_RE = /[a-z][a-z0-9]*(?:_[a-z0-9]+)+/gi;

/**
 * Nombres internos de herramientas que aparecen en un texto para el cliente (pasó en
 * prod: «debo registrar todo junto con registrar_pedido_carrito»). Solo cuentan las
 * palabras con guion bajo que son EXACTAMENTE una herramienta del agente.
 */
export function leakedToolNames(text: string | null | undefined, toolNames: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const word of (text ?? "").match(TOOL_WORD_RE) ?? []) {
    const name = word.toLowerCase();
    if (toolNames.has(name)) found.add(name);
  }
  return [...found];
}

/** Quita las frases que cumplen `drop`; el resto del mensaje se conserva. */
function stripSentences(text: string, drop: (sentence: string) => boolean): string {
  // Con captura, split devuelve frase, separador, frase, separador…
  const parts = text.split(/((?<=[.!?…])\s+|\n+)/);
  let out = "";
  for (let i = 0; i < parts.length; i += 2) {
    if (drop(parts[i])) continue;
    out += parts[i] + (parts[i + 1] ?? "");
  }
  return out.trim();
}

/** Quita las frases que nombran una herramienta; el resto del mensaje se conserva. */
export function stripToolNameSentences(text: string, toolNames: ReadonlySet<string>): string {
  return stripSentences(text, (s) => leakedToolNames(s, toolNames).length > 0);
}

const PREV_MSG = "(?:mi|mis|ese|el|tu|este|esa|la)s? (?:[uú]ltim[oa]s? )?(?:mensaje|respuesta|texto|acci[oó]n|llamado)s?(?: anterior(?:es)?| de antes| previ[oa]s?)?";
/**
 * Frases con las que el modelo DESAUTORIZA lo que el negocio ya envió: «mi mensaje anterior
 * se mezcló con textos internos», «ese mensaje anterior no es mío, no lo tomes en cuenta»,
 * «no debí pasar el chat a un asesor». Pasó en prod tras varios recordatorios seguidos: el
 * modelo no los reconoce como suyos y se disculpa por un error que no existe. No coincide
 * con usos normales («revisa el mensaje anterior», «mi mensaje anterior ya tenía los datos»).
 */
const DISOWN_RE = new RegExp(
  [
    `${PREV_MSG}[^.!?\\n]{0,30}?(?:se mezcl|se cruz|no (?:es|era|fue|son|eran) (?:m[ií][oa]s?|correct|v[aá]lid)|(?:tuvo|tuve|ten[ií]a|tra[ií]a) (?:un |una |varios |varias |algunos |algunas )?(?:error|fall|equivocaci)|sali[oó] (?:con|mal)|se fue con|estuvo mal|fue(?:ron)? (?:un |una )?(?:error|equivocaci)|me equivoqu|me confund)`,
    `(?:error|equivocaci[oó]n|me equivoqu[eé]|me confund[ií])[^.!?\\n]{0,20}? (?:en |con )${PREV_MSG}`,
    "(?:textos?|mensajes?|notas?|datos|instrucciones) intern[oa]s?",
    "no deb[ií] (?:derivar|pasar|enviar|mandar)",
    "mis (?:respuestas|mensajes) se (?:cruzaron|mezclaron)",
    "no (?:lo|los|la|las) tomes en cuenta",
    "lo que te dije antes no (?:estuvo|era|es|fue)",
  ].join("|"),
  "i",
);

/** ¿El texto desautoriza o se disculpa por un mensaje anterior del negocio? */
export function disownsPreviousMessage(text: string | null | undefined): boolean {
  return DISOWN_RE.test((text ?? "").trim());
}

/** Quita las frases que desautorizan un mensaje anterior; el resto se conserva. */
export function stripDisownSentences(text: string): string {
  return stripSentences(text, disownsPreviousMessage);
}

const DISOWN_RETRY_NOTE =
  "Tu respuesta anterior NO se envió al cliente: se disculpaba por un mensaje anterior o lo desautorizaba. " +
  "Los mensajes anteriores del negocio que ves en el historial (incluidos los seguimientos automáticos) son correctos y el cliente ya los recibió: no hay nada que corregir ni aclarar sobre ellos. " +
  `Escribe SOLO la respuesta a lo último que dijo el cliente, sin disculpas ni menciones a errores o a mensajes anteriores, o exactamente ${NO_REPLY_TOKEN} si no corresponde decir nada.]`;

/** Las etiquetas del historial son solo contexto del modelo: si las copia, se quitan. */
function stripHistoryTags(text: string): string {
  return text.includes(HUMAN_AGENT_TAG) || text.includes(REMINDER_TAG)
    ? text.split(HUMAN_AGENT_TAG).join("").split(REMINDER_TAG).join("").trim()
    : text;
}

function toolNameRetryNote(names: string[]): string {
  return (
    `Tu respuesta anterior NO se envió al cliente: nombraba una herramienta interna (${names.join(", ")}). ` +
    "El cliente no sabe de herramientas ni de errores internos, y no hay que pedirle que confirme por ellos. " +
    `Si corresponde usar una herramienta, llámala ahora; si no, escribe SOLO el mensaje que verá el cliente, sin nombres internos, o exactamente ${NO_REPLY_TOKEN} si no corresponde decir nada.`
  );
}

const EMPTY_REPLY_RETRY =
  "[Sistema: no escribiste ninguna respuesta para el cliente. Si su último mensaje necesita respuesta, escríbela ahora en un mensaje corto. " +
  `Si solo agradeció, confirmó o se despidió y no hay nada que agregar, contesta exactamente ${NO_REPLY_TOKEN} (sin nada más).]`;

/**
 * Qué hacer con el texto final cuando ya pasó todas las guardias. Con texto, se envía.
 * Vacío y con algo ya enviado en el turno (o un comprobante en trámite): silencio. Vacío
 * sin nada enviado: un reintento y, si vuelve a quedar vacío, el genérico de siempre. Puro.
 */
export function emptyReplyAction(input: { final: string; retried: boolean; suppressed: boolean }): "send" | "silence" | "retry" | "fallback" {
  if (input.final) return "send";
  if (input.suppressed) return "silence";
  return input.retried ? "fallback" : "retry";
}

const INTERNAL_NOTE_RETRY =
  `[Sistema: Tu respuesta anterior era un comentario interno y NO se envió al cliente. Escribe SOLO el mensaje que verá el cliente (natural, sin corchetes ni comentarios sobre la conversación), o exactamente ${NO_REPLY_TOKEN} si no corresponde decir nada.`;

/**
 * Nota en rol usuario tras la guardia del link de pago (ver el bucle de runAgentTurn):
 * el texto que prometía el link, o que lo traía escrito a mano, no se envió y el
 * modelo reescribe su cierre sabiendo si el link salió o no.
 */
function mpLinkGuardNote(sent: boolean, toolResult: string, kind: "promise" | "pasted" = "promise"): string {
  const pasted = kind === "pasted";
  const head = pasted
    ? "[Nota del sistema, no la escribió el cliente] Tu respuesta anterior traía un link de pago escrito por ti (copiado de un mensaje anterior o inventado), así que ese texto NO se envió al cliente: un link de pago solo vale cuando lo envía la herramienta enviar_metodos_pago. "
    : "[Nota del sistema, no la escribió el cliente] Tu respuesta anterior anunciaba el link de pago pero no llamaste a la herramienta, así que ese texto NO se envió al cliente. ";
  if (sent) {
    return (
      head +
      (pasted
        ? "El cliente ya tiene en este turno el mensaje del sistema con el monto y un link de pago NUEVO de Mercado Pago. "
        : "El sistema acaba de enviarle el mensaje con el monto y el link de pago de Mercado Pago. ") +
      `Escribe SOLO lo que falte decirle (sin repetir el monto ni el link${pasted ? ", sin ninguna URL de pago" : ""} y sin anunciar que se lo vas a pasar), o exactamente ${NO_REPLY_TOKEN} si no hace falta agregar nada.`
    );
  }
  let reason = toolResult;
  try {
    const parsed = JSON.parse(toolResult) as { error?: string };
    if (parsed?.error) reason = parsed.error;
  } catch {
    // resultado no JSON: se pasa tal cual
  }
  return (
    head +
    `El sistema intentó enviar el link y NO se pudo: ${reason.slice(0, 700)} ` +
    (pasted
      ? "Escribe de nuevo tu mensaje al cliente SIN ningún link de pago y sin prometerlo."
      : "Escribe de nuevo tu mensaje al cliente SIN prometer ni anunciar el link.")
  );
}

/** ¿La última línea con texto es solo el token (con o sin formato alrededor)? */
export function endsWithNoReplyToken(text: string | null | undefined): boolean {
  const lines = (text ?? "").split("\n").map((l) => l.replace(/^[*_`"'.\[\]()\s]+|[*_`"'.\[\]()\s]+$/g, "")).filter(Boolean);
  return lines.length > 1 && isNoReplyToken(lines[lines.length - 1]);
}

/**
 * ¿El texto es la palabra clave de silencio o una variante suya? El modelo a veces la
 * escribe distinto (pasó en prod: al cliente le llegó «NO_RESPUESTA»). Solo vale cuando
 * el texto es ÚNICAMENTE esa palabra, con o sin formato alrededor. Puro.
 */
export function isNoReplyToken(text: string | null | undefined): boolean {
  const t = (text ?? "").replace(/[*`"'.\[\]()]/g, "").trim();
  return t === NO_REPLY_TOKEN || /^(SIN|NO)[_ ]RESPUESTA$/.test(t);
}

/**
 * ¿El modelo ELIGIÓ no decir nada? Escribió algo (la palabra clave o una de sus variantes)
 * y eso equivale a silencio. Distinto de una respuesta vacía, que es un fallo: el silencio
 * elegido nunca se reemplaza por el genérico «tuve un problema» (pasaba en prod cuando el
 * cliente contestaba «ok» tras quedar en una fecha).
 */
export function choseSilence(text: string | null | undefined): boolean {
  return Boolean((text ?? "").trim()) && finalReply(text) === "";
}

/** Texto final del modelo → lo que se envía ("" si contestó NO_REPLY_TOKEN). */
export function finalReply(text: string | null | undefined): string {
  const raw = (text ?? "").trim();
  // Tolera formato alrededor del token (*SIN_RESPUESTA*, "SIN_RESPUESTA.", etc.).
  if (isNoReplyToken(raw)) return "";
  // El modelo razonó en voz alta y cerró con el token en su propia línea (pasó en prod:
  // «…lo correcto es dejar el turno en silencio.\n\nSIN_RESPUESTA»). Su decisión es el
  // silencio: lo de arriba es razonamiento, no un mensaje para el cliente.
  if (endsWithNoReplyToken(raw)) {
    console.warn(`[agent] razonamiento con ${NO_REPLY_TOKEN} al final tratado como sin respuesta: ${raw.slice(0, 160)}`);
    return "";
  }
  // Variantes propias del modelo para "no digo nada": equivalen al token (sin reintento,
  // que solo provocaría un cierre repetido). Las líneas-nota sueltas se quitan del mensaje.
  // Nota para sí mismo + etiqueta «Respuesta:» + mensaje: solo sale lo que va tras la etiqueta.
  const unlabeled = stripAnswerLabel(stripHistoryTags(raw));
  if (unlabeled !== stripHistoryTags(raw)) console.warn(`[agent] etiqueta de respuesta: se quitó lo de arriba y sale solo el mensaje: ${raw.slice(0, 160)}`);
  const t = stripNoteLines(unlabeled);
  if (t !== unlabeled) console.warn(`[agent] nota interna quitada del texto: ${raw.slice(0, 160)}`);
  if (isBareNote(t) || isEmptyPhrase(t)) {
    console.warn(`[agent] respuesta-nota tratada como sin respuesta: ${t.slice(0, 160)}`);
    return "";
  }
  return t;
}

const ANSWER_LABEL_NOUN = "(?:respuesta|mensaje)(?: final)?(?: (?:al|para el|para la|del) (?:cliente|clienta|usuario))?";
/** Línea que es SOLO una etiqueta de respuesta: «Respuesta:», «**Mensaje al cliente:**». */
const ANSWER_LABEL_LINE_RE = new RegExp(`^[\\s*_#>\\-]*${ANSWER_LABEL_NOUN}[\\s*_]*:[\\s*_]*$`, "i");
/** Etiqueta y mensaje en la misma línea: «Respuesta: no como tal…». Un «Mensaje:» a secas no cuenta. */
const ANSWER_LABEL_INLINE_RE = new RegExp(
  "^[\\s*_#>\\-]*(?:respuesta(?: final)?(?: (?:al|para el|para la) (?:cliente|clienta|usuario))?|mensaje (?:final|(?:al|para el|para la) (?:cliente|clienta|usuario)))[*_]*:[*_]*\\s+(\\S.*)$",
  "i",
);

/**
 * El modelo a veces escribe su nota mental, luego una etiqueta («Respuesta:») y debajo el
 * mensaje real (pasó en prod: «Ninguna búsqueda encontró… Lo honesto: no está en el pack.
 * \n\nRespuesta:\n\nno como tal no trae…»). Regla de forma: un vendedor no le escribe a su
 * cliente una línea que sea solo «Respuesta:», así que lo que va debajo es el mensaje y lo
 * de arriba no sale. Si debajo no hay nada, el texto no se toca. Puro.
 */
export function stripAnswerLabel(text: string): string {
  const lines = text.split("\n");
  let textBefore = false;
  for (let i = 0; i < lines.length; i++) {
    if (ANSWER_LABEL_LINE_RE.test(lines[i])) {
      const rest = lines.slice(i + 1).join("\n").trim();
      return rest ? rest : text;
    }
    if (textBefore) {
      const inline = lines[i].match(ANSWER_LABEL_INLINE_RE);
      if (inline) return [inline[1], ...lines.slice(i + 1)].join("\n").trim();
    }
    if (/\p{L}{2,}/u.test(lines[i])) textBefore = true;
  }
  return text;
}

const START_TOOL = "marcar_inicio";
/** Tope de líneas que se revisan; un texto más largo no se consulta. */
const REASONING_MAX_LINES = 40;
/** Tope de las consultas internas que se esperan antes de responder: pasado esto, el turno sigue sin ellas. */
const AUX_CHECK_TIMEOUT_MS = 8_000;
/** Si la revisión demora más que esto, el texto sale como está. */
const REASONING_TIMEOUT_MS = AUX_CHECK_TIMEOUT_MS;
/** Revisiones como máximo por turno (el turno puede reescribir su texto varias veces). */
const REASONING_MAX_CHECKS = 3;

/** Líneas con contenido del texto, en orden. Puro. */
export function contentLines(text: string | null | undefined): string[] {
  return (text ?? "").split("\n").filter((l) => /\S/.test(l));
}

/**
 * ¿Vale la pena preguntarle a la IA dónde empieza el mensaje? Filtro por la forma, nunca
 * por frases: solo los textos de dos o más líneas pueden traer una nota arriba y el
 * mensaje abajo. Uno de una sola línea no se consulta. Puro.
 */
export function reasoningCheckApplies(text: string | null | undefined): boolean {
  const n = contentLines(text).length;
  return n >= 2 && n <= REASONING_MAX_LINES;
}

/**
 * Lee lo que devolvió la revisión. SOLO vale la llamada a la herramienta: el texto que el
 * modelo escriba se ignora por completo. Devuelve la primera línea que es para el cliente
 * (2…total), 0 si ninguna lo es, o null si no hay nada que cambiar (1, dato inválido). Puro.
 */
export function parseMessageStart(
  res: { content?: unknown; toolCalls?: Array<{ function: { name: string; arguments: string } }> } | null | undefined,
  total: number,
): number | null {
  const call = (res?.toolCalls ?? []).find((c) => c.function.name === START_TOOL);
  if (!call) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    return null;
  }
  const n = args.primera_linea_para_el_cliente;
  if (typeof n !== "number" || !Number.isInteger(n)) return null;
  if (n === 0) return 0;
  if (n < 2 || n > total) return null;
  return n;
}

/** El texto desde su línea con contenido número `start` (1 = todo). Puro. */
export function cutFromLine(text: string, start: number): string {
  const lines = text.split("\n");
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/\S/.test(lines[i])) continue;
    seen++;
    if (seen === start) return lines.slice(i).join("\n").trim();
  }
  return text;
}

type ReasoningCut = { kind: "same" } | { kind: "cut"; text: string; removed: string } | { kind: "all" };

/**
 * Nota mental arriba y mensaje abajo, sin etiqueta (pasó en prod: «Hay una pregunta
 * pendiente: el cliente pregunta… Respondo brevemente.\n\nEso lo ves después de pagar…»).
 * Consulta APARTE del turno (no comparte mensajes ni outbox con él): la IA solo señala
 * desde qué línea empieza el mensaje para el cliente y el sistema corta lo de arriba. La
 * IA nunca reescribe el mensaje. Ante error, demora o duda, el texto sale como está.
 */
export async function reasoningCut(ctx: TurnContext, text: string, customerText: string, budget: { used: number }): Promise<ReasoningCut> {
  const apiKey = ctx.config.openai.apiKey;
  if (!apiKey || !reasoningCheckApplies(text) || budget.used >= REASONING_MAX_CHECKS) return { kind: "same" };
  budget.used++;
  const lines = contentLines(text);
  const numbered = lines.map((l, i) => `${i + 1}. ${l.trim().slice(0, 300)}`).join("\n");
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = await Promise.race([
      chatCompletion({
        apiKey,
        model: ctx.config.openai.model,
        baseUrl: ctx.config.openai.baseUrl,
        temperature: 0,
        maxTokens: 100,
        track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "revision" },
        messages: [
          {
            role: "system",
            content:
              `Revisas el texto que un vendedor está por enviarle a su cliente por WhatsApp, numerado por líneas. Tu única tarea es llamar a la herramienta ${START_TOOL}; no escribas texto. ` +
              "A veces las primeras líneas NO son para el cliente: son notas del vendedor para sí mismo (resume lo que pidió el cliente o habla de él en tercera persona, cuenta qué buscó o qué no encontró, decide qué va a hacer o cómo va a responder). " +
              "Tampoco es para el cliente una línea que comenta, corrige o desautoriza un mensaje anterior del negocio, o que habla del «asistente», del «sistema» o de «un mensaje previo» como de otra persona: es una nota interna aunque mencione un precio o un dato del producto. " +
              "Indica el número de la PRIMERA línea que sí es parte del mensaje para el cliente. " +
              "Si todo el texto es para el cliente, responde 1. Si ninguna línea es para el cliente, responde 0. Si tienes duda, responde 1. " +
              "Un saludo, una explicación del producto, un precio, una lista o una pregunta al cliente SÍ son para el cliente.",
          },
          {
            role: "user",
            content: `Último mensaje del cliente: ${customerText.trim().slice(0, 400) || "(sin texto)"}\n\nTexto a enviar:\n${numbered}`,
          },
        ],
        tools: [
          {
            type: "function",
            function: {
              name: START_TOOL,
              description: "Marca desde qué línea empieza el mensaje para el cliente.",
              parameters: {
                type: "object",
                additionalProperties: false,
                properties: {
                  primera_linea_para_el_cliente: { type: "integer", description: `Entre 0 y ${lines.length}. 1 = todo es para el cliente; 0 = nada lo es.` },
                },
                required: ["primera_linea_para_el_cliente"],
              },
            },
          },
        ],
        toolChoice: { type: "function", function: { name: START_TOOL } },
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REASONING_TIMEOUT_MS);
      }),
    ]);
    if (res === null) console.warn(`[agent] revisión del texto final: no respondió a tiempo (el texto sale como está) convo=${ctx.conversationId}`);
    const start = parseMessageStart(res, lines.length);
    if (start === null) return { kind: "same" };
    if (start === 0) return { kind: "all" };
    const kept = cutFromLine(text, start);
    if (!/\p{L}{2,}/u.test(kept) || kept === text) return { kind: "same" };
    return { kind: "cut", text: kept, removed: lines.slice(0, start - 1).join(" ").slice(0, 160) };
  } catch (err) {
    console.warn("[agent] revisión del texto final: falló (el texto sale como está):", err instanceof Error ? err.message : err);
    return { kind: "same" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Guardia de Drive «no lo tengo sin buscar»: qué tema, artista o género concreto pidió el
 * cliente en su último mensaje, según una revisión corta con IA. null = no pidió nada
 * concreto (pregunta general del pack), o la revisión falló, tardó o devolvió un nombre que
 * el cliente no escribió. Con null la guardia no actúa y el texto del agente sale como está.
 */
export async function driveRequestOf(ctx: TurnContext, customerText: string): Promise<string | null> {
  const apiKey = ctx.config.openai.apiKey;
  const text = customerText.trim();
  if (!apiKey || !text) return null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = await Promise.race([
      chatCompletion({
        apiKey,
        model: ctx.config.openai.model,
        baseUrl: ctx.config.openai.baseUrl,
        temperature: 0,
        maxTokens: 100,
        track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "revision" },
        messages: [
          { role: "system", content: DRIVE_REQUEST_SYSTEM },
          { role: "user", content: `Último mensaje del cliente: ${text.slice(0, 400)}` },
        ],
        tools: [{ type: "function", function: { name: DRIVE_REQUEST_TOOL, description: "Indica si el cliente pidió algo concreto y qué.", parameters: DRIVE_REQUEST_PARAMS } }],
        toolChoice: { type: "function", function: { name: DRIVE_REQUEST_TOOL } },
      }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), AUX_CHECK_TIMEOUT_MS);
      }),
    ]);
    if (res === null) {
      console.warn(`[agent] guardia de Drive: la revisión del pedido no respondió a tiempo (la guardia no actúa) convo=${ctx.conversationId}`);
      return null;
    }
    return parseDriveRequest(res, text);
  } catch (err) {
    console.warn("[agent] guardia de Drive: la revisión del pedido falló (la guardia no actúa):", err instanceof Error ? err.message : err);
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ejecuta un turno completo. `history` debe incluir ya el último mensaje del
 * cliente (se lee de la BD después de persistirlo). Devuelve el texto final;
 * los adjuntos y acciones quedan acumulados en ctx.outbox / ctx.reminders.
 */
export async function runAgentTurn(ctx: TurnContext, history: ChatMessage[]): Promise<string> {
  const final = await runAgentTurnCore(ctx, history);
  // «Responder con el bot» no programa nada (el seguimiento sigue con el asesor) y nunca
  // manda el genérico «tuve un problema»: si no hay respuesta, el panel lo avisa.
  if (ctx.answerOnly) return final === FALLBACK_TEXT ? "" : final;
  // Respaldo aparte del turno: nunca cambia lo que se le responde al cliente.
  await customerPromiseBackup(ctx, history, final).catch((err) =>
    console.warn("[agent] promesa del cliente: la revisión falló (sin efecto):", err instanceof Error ? err.message : err),
  );
  return final;
}

/** Estados en los que ya no tiene sentido posponer una venta. */
const NO_PROMISE_STATUSES = new Set([...CLOSED_SALE_STATUSES, "ESPERANDO_VALIDACION"]);

/**
 * ¿Vale la pena preguntarle a la IA si el CLIENTE prometió pagar o escribir después? El
 * filtro es por la forma del turno, nunca por frases: el agente solo respondió texto (no
 * usó herramientas), no quedó nada agendado y el cliente escribió algo que no es una
 * pregunta. Pasó en prod: «mañana te yapeo» → «quedo atento» y nada programado. Puro.
 */
export function customerPromiseCheckApplies(input: {
  postponeOn: boolean;
  toolsCalled: string[];
  postponedThisTurn: boolean;
  handoffThisTurn: boolean;
  turnClosed: boolean;
  activePostpone: boolean;
  status: string | null | undefined;
  customerText: string | null | undefined;
}): boolean {
  if (!input.postponeOn || input.postponedThisTurn || input.handoffThisTurn || input.turnClosed || input.activePostpone) return false;
  if (input.toolsCalled.length) return false;
  if (NO_PROMISE_STATUSES.has(input.status ?? "")) return false;
  const text = (input.customerText ?? "").trim();
  // Solo texto escrito por el cliente: las anotaciones de imagen/sticker/archivo van entre corchetes.
  if (!/[a-zñáéíóú]{2}/i.test(text) || text.startsWith("[")) return false;
  return !looksLikeQuestion(text);
}

const PROMISE_TOOL = "registrar_promesa";
const WEEKDAYS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];

/**
 * Lee lo que devolvió la consulta de promesa. SOLO vale la llamada a la herramienta: el
 * texto que el modelo escriba se ignora por completo (jamás llega al cliente). Puro.
 */
export function parseCustomerPromise(res: { content?: unknown; toolCalls?: Array<{ function: { name: string; arguments: string } }> }): { fecha?: string; hora?: string } | null {
  const call = (res.toolCalls ?? []).find((c) => c.function.name === PROMISE_TOOL);
  if (!call) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    return null;
  }
  if (args.prometio !== true) return null;
  const fecha = typeof args.fecha === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.fecha.trim()) ? args.fecha.trim() : undefined;
  const hora = typeof args.hora === "string" && /^\d{1,2}:\d{2}$/.test(args.hora.trim()) ? args.hora.trim() : undefined;
  return { ...(fecha ? { fecha } : {}), ...(hora ? { hora } : {}) };
}

/** Últimos mensajes del chat como texto plano para la consulta de promesa. Puro. */
export function promiseTranscript(history: ChatMessage[], final: string, max = 6): string {
  const lines: string[] = [];
  for (const m of history) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = typeof m.content === "string" ? m.content.trim() : "";
    if (!text) continue;
    lines.push(`${m.role === "user" ? "Cliente" : "Negocio"}: ${text.slice(0, 400)}`);
  }
  const tail = lines.slice(-max);
  if (final.trim()) tail.push(`Negocio: ${final.trim().slice(0, 400)}`);
  return tail.join("\n");
}

/**
 * Promesa del cliente sin seguimiento: consulta APARTE del turno (no comparte mensajes
 * ni outbox con él) en la que la IA solo puede marcar si el cliente dijo que paga o
 * escribe después y cuándo. Si es así, el sistema programa el mensaje de respaldo del
 * negocio con posponer_seguimiento. No escribe nada al cliente: lo único visible es el
 * evento en el registro del turno.
 */
async function customerPromiseBackup(ctx: TurnContext, history: ChatMessage[], final: string): Promise<void> {
  const apiKey = ctx.config.openai.apiKey;
  const customerText = trailingUserText(history);
  if (
    !apiKey ||
    !customerPromiseCheckApplies({
      postponeOn: postponeAvailable(ctx.config),
      toolsCalled: ctx.toolsCalled ?? [],
      postponedThisTurn: !!ctx.postponedThisTurn,
      handoffThisTurn: !!ctx.handoffThisTurn,
      turnClosed: !!ctx.turnClosed,
      activePostpone: !!activePostpone(ctx.state),
      status: ctx.state.status,
      customerText,
    })
  ) {
    return;
  }
  const tz = tzOf(ctx);
  const now = zonedParts(new Date(), tz);
  const today = `${now.year}-${String(now.month).padStart(2, "0")}-${String(now.day).padStart(2, "0")}`;
  const weekday = WEEKDAYS[new Date(Date.UTC(now.year, now.month - 1, now.day)).getUTCDay()];
  // Con tope de tiempo: esta consulta se espera antes de enviar la respuesta del turno y
  // no puede retrasarla. Si se pasa, no se programa nada (igual que cuando falla).
  let promiseTimer: NodeJS.Timeout | undefined;
  const promiseCall = chatCompletion({
    apiKey,
    model: ctx.config.openai.model,
    baseUrl: ctx.config.openai.baseUrl,
    temperature: 0,
    maxTokens: 200,
    track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "revision" },
    messages: [
      {
        role: "system",
        content:
          `Revisas el final de un chat de ventas. Tu única tarea es llamar a la herramienta ${PROMISE_TOOL}; no escribas texto. ` +
          `Marca prometio:true SOLO si en su ÚLTIMO mensaje el cliente dice que va a pagar, comprar o volver a escribir MÁS ADELANTE (otro día u otra hora), con o sin fecha. ` +
          `Marca prometio:false si paga ahora, si solo agradece o confirma, si pregunta, si rechaza, o si hay duda. ` +
          `Hoy es ${weekday} ${today}, ${String(now.hour).padStart(2, "0")}:${String(now.minute).padStart(2, "0")} (hora del negocio). ` +
          `fecha: el día que dijo, en AAAA-MM-DD; omítela si no dijo cuándo. hora: solo si dijo una hora exacta, en HH:mm.`,
      },
      { role: "user", content: promiseTranscript(history, final) },
    ],
    tools: [
      {
        type: "function",
        function: {
          name: PROMISE_TOOL,
          description: "Registra si el cliente prometió pagar o escribir más adelante.",
          parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
              prometio: { type: "boolean" },
              fecha: { type: "string", description: "AAAA-MM-DD, solo si el cliente dijo el día" },
              hora: { type: "string", description: "HH:mm, solo si el cliente dijo una hora exacta" },
            },
            required: ["prometio"],
          },
        },
      },
    ],
    toolChoice: { type: "function", function: { name: PROMISE_TOOL } },
  });
  // Si la consulta termina después del tope, su resultado (o su error) se ignora.
  promiseCall.catch(() => undefined);
  const res = await Promise.race([
    promiseCall,
    new Promise<null>((resolve) => {
      promiseTimer = setTimeout(() => resolve(null), AUX_CHECK_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (promiseTimer) clearTimeout(promiseTimer);
  });
  if (!res) {
    console.warn(`[agent] promesa del cliente: la revisión tardó más de ${AUX_CHECK_TIMEOUT_MS / 1000} s y se omitió convo=${ctx.conversationId}`);
    return;
  }
  const promise = parseCustomerPromise(res);
  if (!promise) return;
  const smart = normalizeSmartFollowup(ctx.config.agent.followupConfig);
  const result = await executeTool("posponer_seguimiento", { ...promise, mensaje: smart.postpone.fallbackMessage }, ctx).catch((err) =>
    JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "tool error" }),
  );
  const active = ctx.postponedThisTurn ? activePostpone(ctx.state) : null;
  if (!active) {
    console.warn(`[agent] promesa del cliente: no se pudo programar el respaldo convo=${ctx.conversationId}: ${String(result).slice(0, 160)}`);
    return;
  }
  (ctx.toolsCalled ??= []).push("posponer_seguimiento");
  const when = formatPostponeDate(active.until, tz);
  (ctx.guardEvents ??= []).push(`promesa del cliente: el sistema programó el mensaje de respaldo para el ${when}`);
  console.log(`[agent] promesa del cliente (respaldo programado para ${when}) convo=${ctx.conversationId}: ${customerText.slice(0, 120)}`);
}

/** Solo para pruebas. */
export const __promiseBackupForTests = customerPromiseBackup;

async function runAgentTurnCore(ctx: TurnContext, history: ChatMessage[]): Promise<string> {
  // En modo FLOW buildBotConfig no exige apiKey; el agente IA sí la necesita.
  const apiKey = ctx.config.openai.apiKey;
  if (!apiKey) throw new Error("Falta openaiApiKey para esta empresa");

  // Rubros de CARRITO: inyectar el estado REAL del carrito en el prompt de CADA
  // turno. El historial no incluye los tool_calls de turnos anteriores, así que
  // sin esto el modelo "recuerda" su propia narración (re-agrega ítems, inventa
  // totales) en vez del carrito verdadero.
  const vertical = (ctx.config.business as { vertical?: string }).vertical;
  if (vertical === "RESTAURANT" || vertical === "PHYSICAL_GOODS") {
    try {
      const cart = await summarizeCart(ctx.companyId, ctx.customerId);
      ctx.state.cartText = cart.items.length
        ? cart.items
            .map(
              (it) =>
                `${it.quantity}x ${it.name}${it.modifiers.length ? ` (${it.modifiers.map((m) => m.option).join(", ")})` : ""} — ${cart.symbol} ${(it.unitPrice * it.quantity).toFixed(2)}`,
            )
            .join(" | ") + ` | TOTAL ${cart.totalText}`
        : "vacío";
    } catch {
      ctx.state.cartText = null;
    }
  }

  // Rubros con AGENDA: la cita vigente del cliente en el prompt de CADA turno.
  // Sin esto el modelo no sabe que ya tiene cita y "agenda" otra en vez de moverla.
  let upcomingBooking: { code: string | null; service: string; when: string; status: string } | null = null;
  if (vertical === "SERVICE" || vertical === "REAL_ESTATE") {
    try {
      const b = await findUpcomingBookingForCustomer(ctx.companyId, ctx.customerId);
      if (b) {
        const tz = (ctx.config.business as { timezone?: string }).timezone ?? "America/Lima";
        upcomingBooking = {
          code: b.bookingCode ?? null,
          service: b.product?.name ?? "cita",
          when: b.startsAt ? formatSlotLabel(b.startsAt, tz) : b.requestedText ? `"${b.requestedText}" (sin hora fijada aún)` : "sin hora fijada aún",
          status: b.status,
        };
      }
    } catch {
      upcomingBooking = null;
    }
  }

  // «Envíos»: el pedido vigente del cliente en el prompt de CADA turno, para que el
  // agente responda por su estado y cobre el saldo sin registrar otro pedido.
  let currentOrder: PromptExtras["currentOrder"] = null;
  if (shippingOf(ctx.config)) {
    const sim = ctx.state.simOrder;
    if (ctx.simulate) {
      if (sim) {
        currentOrder = {
          code: sim.orderCode,
          status: sim.status,
          total: sim.total,
          paid: sim.paid,
          balance: Math.max(0, sim.total - sim.paid),
          deliveryType: sim.deliveryType,
          courier: sim.courier,
          agencyName: sim.agencyName,
          agencyAddress: sim.agencyAddress,
        };
      }
    } else {
      try {
        const o = await currentOrderFor(ctx.companyId, ctx.customerId);
        if (o) {
          currentOrder = {
            code: o.orderCode,
            status: o.status,
            total: o.money.total,
            paid: o.money.paid,
            balance: o.money.balance,
            deliveryType: o.deliveryType,
            courier: o.courier,
            agencyName: o.agencyName,
            agencyAddress: o.agencyAddress,
            trackingCode: o.trackingCode,
            pickupKey: o.pickupKey,
            source: o.source,
          };
        }
      } catch {
        currentOrder = null;
      }
    }
  } else if (externalOrdersEnabled(ctx.config) && !ctx.simulate) {
    // Negocio sin «Envíos» con pedidos creados por una Acción HTTP (reservas, etc.): el
    // agente ve el pedido pendiente para cobrarlo y no crear otro.
    try {
      const o = await currentOrderFor(ctx.companyId, ctx.customerId, { externalOnly: true });
      if (o) currentOrder = { code: o.orderCode, status: o.status, total: o.money.total, paid: o.money.paid, balance: o.money.balance, source: o.source, external: true, externalRef: o.externalRef, now: o.money.now };
    } catch {
      currentOrder = null;
    }
  }

  // Tienda web de productos físicos: sus enlaces viajan al prompt solo si el negocio
  // encendió «El agente comparte la tienda» (apagado por defecto).
  let storeLinks: PromptExtras["storeLinks"] = null;
  if (vertical === "PHYSICAL_GOODS") {
    storeLinks = await agentStoreLinks(ctx.companyId).catch(() => null);
  }

  // Notas internas que dejó un sistema externo (avisos entrantes) en este chat: el agente
  // las conoce aunque el cliente no las haya visto. Sin notas el prompt no cambia.
  const externalNotes = ctx.simulate ? null : await loadExternalNotes(ctx.conversationId, tzOf(ctx)).catch(() => null);

  // Caché del texto fijo: solo si el negocio la encendió y usa el modelo verificado.
  // Apagada, el texto y la llamada son exactamente los de siempre.
  const cacheOn =
    !!(ctx.config.agent as { promptCache?: boolean }).promptCache &&
    nativeCacheEligible(ctx.config.openai.baseUrl, ctx.config.openai.model);
  const builtPrompt = buildSystemPrompt(ctx.config, ctx.state, {
    cacheLayout: cacheOn,
    flowVars: ctx.customerFlowVars ?? ((ctx.state.flow as { variables?: Record<string, string> } | undefined)?.variables ?? null),
    flowNote: (ctx.state.flow as { aiTakeover?: { note?: string } } | undefined)?.aiTakeover?.note ?? null,
    upcomingBooking,
    currentOrder,
    storeLinks,
    lastInboundWasAudio: ctx.lastInboundWasAudio,
    externalNotes,
  });
  const cacheBlocks = cacheOn ? splitCacheBlocks(builtPrompt) : null;
  const systemPrompt = cacheBlocks ? cacheBlocks.join("") : builtPrompt;
  const cache = cacheBlocks && cacheBlocks.length > 1 ? { systemBlocks: cacheBlocks } : null;
  // Con Mercado Pago en el chat, el modelo no ve la URL de los links de pago ya
  // enviados (queda un marcador): así no puede copiar un link viejo en vez de llamar a
  // la herramienta de cobro. El cliente y el panel siguen viendo el mensaje completo.
  const mpGuardOn = mpChatOn(ctx.config.payment);
  const shownHistory = mpGuardOn
    ? history.map((m) => (typeof m.content === "string" ? { ...m, content: maskMpLinks(m.content, systemPrompt) } : m))
    : history;
  const messages: ChatMessage[] = [{ role: "system", content: systemPrompt }, ...shownHistory];

  // FAQ determinística: si la consulta coincide claramente con una FAQ/objeción
  // configurada, se inyecta la respuesta al FINAL (recency) con instrucción de
  // usarla. No puede depender solo del modelo (las reglas de herramientas le
  // ganaban a la FAQ y enviaba archivos de otro tema como si fueran lo pedido).
  const inboundText = trailingUserText(history);
  if (inboundText && !inboundText.includes("[el cliente envió una imagen")) {
    const hint = buildKnowledgeHint(ctx.config.products, ctx.state.selectedProductId, inboundText);
    if (hint) {
      messages.push({ role: "system", content: hint });
      console.log(`[agent] FAQ determinística inyectada convo=${ctx.conversationId}`);
    }
  }

  // Opt-out determinista (red de seguridad): si el texto parece pedir que no le
  // escriban más, se recuerda al modelo la regla NO_CONTACTAR. El modelo decide
  // (evita falsos positivos tipo "no me escribas por ahora, te aviso").
  const answerOnly = !!ctx.answerOnly;
  // «Responder con el bot»: turno único a pedido del asesor. La nota va al final para que
  // pese más que las reglas de venta del prompt.
  if (answerOnly) messages.push({ role: "system", content: ANSWER_ONLY_NOTE });

  if (!answerOnly && inboundText && OPT_OUT_RE.test(inboundText)) {
    messages.push({
      role: "system",
      content:
        "El cliente parece pedir que NO le escriban más. Si es así, respóndele UNA línea breve y respetuosa (sin vender ni preguntar) y llama derivar_humano con motivo NO_CONTACTAR en este mismo turno. Si en realidad solo pospone ('ahora no', 'luego te aviso'), sigue normal.",
    });
    console.log(`[agent] posible opt-out detectado convo=${ctx.conversationId}`);
  }

  // Validación determinista: si la visión ya leyó un CÓDIGO de seguridad, la
  // validación no puede depender de que el modelo decida llamar la herramienta
  // (pasó en prod: comprobante perfecto en el estado y el modelo respondió un
  // genérico sin validar). Se fuerza validar_pago en la primera iteración; el
  // resto del turno sigue normal con el resultado del tool.
  // «La reviso yo»: la captura no se valida ni pasa por el modelo. Se responde al
  // cliente, se avisa al dueño y el turno termina aquí (el cierre del turno pausa el bot).
  if (!answerOnly && shouldReportReceipt(ctx)) {
    console.log(`[agent] pago reportado al dueño (revisión manual) convo=${ctx.conversationId}`);
    await reportPaymentForReview(ctx);
    return "";
  }
  const forceByReceipt = !answerOnly && shouldForceValidation(ctx);
  if (forceByReceipt) {
    ctx.state.receiptAutoHandledAt = ctx.state.lastReceipt?.at ?? new Date().toISOString();
    console.log(
      `[agent] forzando validar_pago (comprobante leído cód=${ctx.state.lastReceipt?.securityCode}) convo=${ctx.conversationId}`,
    );
  }
  // El sistema pidió el nombre del titular y el cliente respondió: se valida sí o sí
  // (pasó en prod: dio el nombre, el modelo calló y el pago quedó sin validar).
  const forceByAsk =
    !answerOnly && !forceByReceipt && !ownerReviewsPayments(ctx.config.payment) && answeredValidationAsk(ctx.state, trailingUserText(history));
  if (forceByAsk) {
    ctx.state.validationAskForcedAt = ctx.state.lastValidationAsk?.at ?? null;
    (ctx.guardEvents ??= []).push("validación forzada: el cliente respondió el dato que se le pidió para validar el pago");
    console.log(`[agent] forzando validar_pago (dato pedido) convo=${ctx.conversationId}`);
  }
  const forceValidation = forceByReceipt || forceByAsk;

  // Presentación determinista: lead que llega por un anuncio vinculado a un
  // producto (state.selectedProductId sembrado) y abre el chat por primera vez.
  // No puede depender del modelo (pasó en prod: producto en foco perfecto y el
  // modelo saludó genérico sin presentar). Solo primer contacto real: campañas
  // y recordatorios ya tienen mensajes del negocio en el historial y se excluyen.
  const forcePresentation = !answerOnly && !forceValidation && shouldForcePresentation(ctx, history);
  if (forcePresentation) {
    console.log(
      `[agent] forzando enviar_ficha (producto en foco ${ctx.state.selectedProductId} sin presentar, primer contacto) convo=${ctx.conversationId}`,
    );
  }

  // Entrega por correo determinista: si el cliente escribió un correo (solo o
  // junto al comprobante: "Enviar a: juan@gmail.com"), eso ES pedir el acceso
  // por email. No puede depender del modelo (pasó en prod: el correo llegó con
  // la captura, el pago se aprobó en 2º plano y el correo nunca salió). Se
  // guarda en el estado (pendingDeliveryEmail) y en la ficha del cliente; si el
  // pago YA está aprobado se fuerza entregar_por_correo en la 1ª iteración; si
  // el comprobante viene en el mismo lote, el pendiente lo cumple la aprobación.
  let forceEmailDelivery = false;
  const inboundEmail = !answerOnly && inboundText && emailDeliveryAvailable(ctx.config) ? extractEmail(inboundText) : null;
  // El historial "trailing" puede seguir incluyendo el mensaje del correo si el
  // bot cerró el turno sin texto: si ya se entregó a ese correo y no hay un
  // comprobante nuevo desde entonces, no es un pedido nuevo.
  const emailAlreadyServed =
    !!inboundEmail &&
    ctx.state.lastEmailDeliveredTo === inboundEmail &&
    !!ctx.state.lastEmailDeliveryAt &&
    !(ctx.state.lastReceipt?.at && ctx.state.lastReceipt.at > ctx.state.lastEmailDeliveryAt);
  if (inboundEmail && !emailAlreadyServed) {
    ctx.state.pendingDeliveryEmail = inboundEmail;
    if (!ctx.simulate) {
      await prisma.customer
        .updateMany({ where: { id: ctx.customerId, companyId: ctx.companyId }, data: { email: inboundEmail } })
        .catch(() => null);
    }
    const paid =
      ctx.state.status === "PAGADO" ||
      ctx.state.status === "ENTREGADO" ||
      (Array.isArray(ctx.state.purchasedProductIds) && ctx.state.purchasedProductIds.length > 0);
    if (paid && !forceValidation && !forcePresentation) {
      forceEmailDelivery = true;
      console.log(`[agent] forzando entregar_por_correo (correo ${inboundEmail} con pago aprobado) convo=${ctx.conversationId}`);
    } else {
      messages.push({
        role: "system",
        content:
          `El cliente escribió su correo (${inboundEmail}) para recibir el acceso: el sistema lo guardó como correo pendiente. ` +
          (forceValidation
            ? `Tras validar y entregar en este turno, llama entregar_por_correo con email "${inboundEmail}". Si el pago queda en validación, dile en UNA línea que apenas se confirme le llega también a ese correo (el sistema lo envía solo).`
            : `Si su pago ya está aprobado, llama entregar_por_correo con email "${inboundEmail}". Si aún no pagó, NO envíes nada: dile que apenas confirmes su pago se lo envías también a ese correo y sigue el flujo de pago normal.`),
      });
    }
  }

  // Notas de voz: un revisor decide si este mensaje cumple la regla «cuándo» del dueño.
  // Si cumple, se le indica al modelo y más abajo se exige la nota (no queda a su criterio).
  const voiceDue =
    voiceToolAvailable(ctx.config) && !forceValidation && !forcePresentation && !forceEmailDelivery && (await voiceRuleApplies(ctx, history));
  if (voiceDue) {
    messages.push({ role: "user", content: VOICE_DUE_NOTE });
    (ctx.guardEvents ??= []).push("nota de voz: el mensaje cumple la regla del dueño");
  }
  let voiceRetried = false;
  let forceVoiceNext = false;
  let driveDenialRetried = false;
  let emailClaimRetried = false;
  let sampleGuardRetried = false;
  let forceSampleNext = false;

  // El historial debe terminar en el cliente (ver TRAILING_ASSISTANT_NOTE). Va al final,
  // después de las notas de sistema, para que sea el último mensaje de la petición.
  const trailingAssistant = history.length > 0 && history[history.length - 1].role === "assistant";
  if (trailingAssistant) {
    messages.push({ role: "user", content: trailingAssistantNote(history, { justPostponed: justPostponed(ctx.state) }) });
    console.log(`[agent] historial termina en el bot (cliente escribió durante la respuesta): nota de cierre convo=${ctx.conversationId}`);
  }

  if (forceByAsk) {
    messages.push({
      role: "system",
      content:
        "El cliente acaba de responder el dato que le pediste para validar su pago. Llama a validar_pago AHORA: en payerName va el nombre del titular TAL COMO lo escribió el cliente en su último mensaje (no lo inventes ni uses el nombre de su perfil).",
    });
  }
  // Pregunta del cliente que llegó mientras el bot respondía: el silencio no se acepta.
  const pendingQuestion = trailingAssistant ? pendingCustomerQuestion(history) : null;
  let questionRetried = false;
  let internalNoteRetried = false;
  let emptyRetried = false;
  const reasoningBudget = { used: 0 };
  // Un texto que es solo comentario interno no sale: la primera vez se le pide al modelo
  // reescribirlo; si insiste, se descarta y el turno queda en silencio.
  const rejectInternalText = (text: string, what: string): "retry" | "drop" => {
    if (!internalNoteRetried) {
      internalNoteRetried = true;
      (ctx.guardEvents ??= []).push(`comentario interno en el texto: no se envió y se le pidió al modelo reescribir («${text.slice(0, 160)}»)`);
      console.warn(`[agent] ${what} (reintento) convo=${ctx.conversationId}: ${text.slice(0, 160)}`);
      messages.push({ role: "user", content: INTERNAL_NOTE_RETRY });
      return "retry";
    }
    console.warn(`[agent] ${what} descartado tras reintento convo=${ctx.conversationId}: ${text.slice(0, 160)}`);
    return "drop";
  };
  let toolNameRetried = false;
  let disownRetried = false;
  // Alcance de acciones externas por anuncio: el anuncio de origen del cliente se carga
  // solo si alguna acción lo usa (para los demás negocios no hay consulta extra).
  if (agentHttpActionsOf(ctx.config).some((a) => a.scope?.adSourceIds.length)) {
    const c = await prisma.customer.findUnique({ where: { id: ctx.customerId }, select: { adSourceId: true, lastAdSourceId: true } }).catch(() => null);
    ctx.adSourceIds = [c?.adSourceId, c?.lastAdSourceId].filter((x): x is string => !!x);
  }
  const toolNames = new Set(toolDefinitionsFor(ctx.config, undefined, { answerOnly }).map((t) => t.function.name.toLowerCase()));
  let mpLinkGuardTried = false;
  const postponeGuardOn = !answerOnly && postponeAvailable(ctx.config);
  let postponeGuardTried = false;
  let postponePromise = "";
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const res = await chatCompletion({
      apiKey,
      model: ctx.config.openai.model,
      baseUrl: ctx.config.openai.baseUrl,
      temperature: ctx.config.openai.temperature,
      track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "agente" },
      cache,
      messages,
      // El producto en foco puede cambiar dentro del turno: el alcance se recalcula en cada vuelta.
      tools: toolDefinitionsFor(ctx.config, chatScopeOf(ctx), { answerOnly }),
      toolChoice:
        i === 0 && forceValidation
          ? { type: "function", function: { name: "validar_pago" } }
          : i === 0 && forcePresentation
            ? { type: "function", function: { name: "enviar_ficha" } }
            : i === 0 && forceEmailDelivery
              ? { type: "function", function: { name: "entregar_por_correo" } }
              : forceVoiceNext
                ? { type: "function", function: { name: "enviar_nota_de_voz" } }
                : forceSampleNext
                  ? { type: "function", function: { name: "obtener_muestra" } }
                  : "auto",
    });
    forceVoiceNext = false;
    forceSampleNext = false;

    if (res.toolCalls.length) {
      messages.push({ role: "assistant", content: res.content, tool_calls: res.toolCalls });
      for (const call of res.toolCalls) {
        let parsed: Record<string, any> = {};
        try {
          parsed = JSON.parse(call.function.arguments || "{}");
        } catch {
          parsed = {};
        }
        (ctx.toolsCalled ??= []).push(call.function.name);
        const result = await executeTool(call.function.name, parsed, ctx).catch((err) =>
          JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "tool error" }),
        );
        logTool(ctx, call.function.name, result);
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
      // Turno cerrado por el sistema: una herramienta ya dejó la respuesta para el cliente
      // (pidió el dato del pago, avisó que está validando, derivó a un asesor…). No se
      // vuelve a consultar al modelo: callar no puede depender de que obedezca.
      if (ctx.turnClosed) {
        (ctx.guardEvents ??= []).push(`turno cerrado por el sistema: ${ctx.turnClosed}`);
        console.log(`[agent] turno cerrado por el sistema (${ctx.turnClosed}) convo=${ctx.conversationId}`);
        return "";
      }
      continue;
    }

    // Sin tool_calls => texto final para el cliente. Si el modelo no agrega texto
    // pero alguna herramienta ya envió contenido al cliente (outbox), devolvemos
    // "" para NO mandar un segundo mensaje redundante. El FALLBACK solo aplica
    // cuando no se envió nada en todo el turno — y NUNCA si el comprobante del
    // cliente ya se gestionó por fuera (auto-validación), para no tapar ese
    // mensaje con el genérico "tuve un problema".
    let final = finalReply(res.content);
    const silent = choseSilence(res.content);
    // Nota mental pegada al mensaje: primero la etiqueta «Respuesta:» (ya resuelta en
    // finalReply) y luego la revisión aparte que marca dónde empieza el mensaje. Va antes
    // de las demás guardias para que todas trabajen sobre el texto que de verdad saldría.
    if (final && typeof res.content === "string" && stripAnswerLabel(res.content.trim()) !== res.content.trim()) {
      (ctx.guardEvents ??= []).push("razonamiento quitado del texto: traía una etiqueta de respuesta y salió solo el mensaje");
    }
    if (final) {
      const cut = await reasoningCut(ctx, final, inboundText, reasoningBudget);
      if (cut.kind === "cut") {
        (ctx.guardEvents ??= []).push(`razonamiento quitado del texto: «${cut.removed}»`);
        console.warn(`[agent] razonamiento quitado del texto final convo=${ctx.conversationId}: ${cut.removed}`);
        final = cut.text;
      } else if (cut.kind === "all") {
        // Nada del texto era para el cliente: mismo camino que un comentario interno.
        if (rejectInternalText(final, "texto final sin mensaje para el cliente") === "retry") continue;
        return "";
      }
    }
    // Freno del cierre repetido: en el turno que corre porque el cliente escribió durante
    // la respuesta, un texto igual a uno que el bot ya envió no sale otra vez.
    if (trailingAssistant && final && repeatsRecentBotText(final, history)) {
      // Repitió el cierre en vez de contestar la pregunta pendiente: un reintento.
      if (pendingQuestion && !questionRetried && !ctx.outbox.length) {
        questionRetried = true;
        (ctx.guardEvents ??= []).push("pregunta pendiente: el modelo repitió su cierre, se le exigió contestar");
        console.warn(`[agent] pregunta sin respuesta (cierre repetido, reintento) convo=${ctx.conversationId}: ${pendingQuestion.slice(0, 120)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: questionRetryNote(pendingQuestion) });
        continue;
      }
      (ctx.guardEvents ??= []).push(REPEATED_CLOSING_EVENT);
      console.warn(`[agent] cierre repetido descartado (cliente escribió durante la respuesta) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
      return "";
    }
    // Guardia de Drive (interruptor del negocio, apagado por defecto): el modelo le dice al
    // cliente que no lo tiene. Solo actúa si el cliente pidió algo concreto (una revisión
    // corta con IA dice qué): si el modelo no buscó en este turno, el sistema busca ESE
    // nombre; si hubo resultados (suyos o del sistema), ese texto no sale y responde de
    // nuevo con los resultados a la vista. Un intento por turno. Ante una pregunta general
    // del pack («¿son actuales?») no hay búsqueda ni reintento: el texto sale como está.
    const driveGuardOn = (ctx.config.agent as { driveDenialGuard?: boolean }).driveDenialGuard === true;
    const driveAsked =
      driveGuardOn && final && !driveDenialRetried && toolNames.has("buscar_en_drive") && deniesHavingIt(final)
        ? await driveRequestOf(ctx, trailingUserText(history))
        : null;
    if (final && driveAsked) {
      driveDenialRetried = true;
      const searched = (ctx.turnLog ?? []).some((t) => DRIVE_SEARCH_TOOLS.includes(t.tool));
      const query = driveAsked;
      const product = driveProductInFocus(ctx);
      let result: string | null = null;
      if (!searched && product && query) {
        result = await executeTool("buscar_en_drive", { productId: product.id, busqueda: query }, ctx).catch(() => null);
        if (result) logTool(ctx, "buscar_en_drive", result, true);
      }
      const systemHits = result ? driveTotalOf(result) : 0;
      if (systemHits > 0 || (searched && (ctx.driveHitsThisTurn ?? 0) > 0)) {
        (ctx.guardEvents ??= []).push(
          systemHits > 0
            ? `«no lo tengo» sin buscar: el sistema buscó «${query}» (${systemHits} resultado(s)) y pidió responder de nuevo`
            : "«no lo tengo» con resultados en la búsqueda: el sistema pidió revisar y responder de nuevo",
        );
        console.warn(`[agent] negó tener algo con resultados en Drive (reintento) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: driveDenialRetryNote(query, result ?? "(revisa los resultados de tu búsqueda de este turno)", systemHits > 0) });
        continue;
      }
    }
    // Guardia de muestras (siempre activa, sin IA): el modelo dice que buscó, o se niega a
    // mandar una muestra, sin haber llamado a ninguna herramienta en el turno. Ese texto no
    // sale: si el cliente pidió una muestra se le obliga a llamar obtener_muestra (el sistema
    // decide si sale la muestra propia, el PDF recortado o nada) y responde de nuevo. Si
    // tras el reintento sigue diciendo que buscó sin haber buscado, esa frase se quita.
    // Solo se fuerza si en el chat aún no salió ninguna muestra: con muestras ya enviadas la
    // negativa puede ser el tope que el negocio puso en su prompt y se respeta.
    {
      const decision = sampleGuardDecision({
        final,
        usedTool: (ctx.turnLog ?? []).some((t) => !t.sistema),
        toolAvailable: toolNames.has("obtener_muestra"),
        sampled: sampleAlreadySent(
          ctx.state,
          history.filter((m) => m.role === "assistant").map((m) => (typeof m.content === "string" ? m.content : "")),
        ),
        customerText: trailingUserText(history),
      });
      if (decision.discard) {
        if (!sampleGuardRetried) {
          sampleGuardRetried = true;
          forceSampleNext = decision.force;
          (ctx.guardEvents ??= []).push(
            decision.motivo === "negativa"
              ? "negó una muestra sin pedirla al sistema: la respuesta no salió y se le exigió llamar a obtener_muestra"
              : "dijo que buscó sin usar ninguna herramienta: la respuesta no salió y se le exigió buscar",
          );
          console.warn(`[agent] «busqué»/negativa de muestra sin herramienta (reintento) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
          messages.push({ role: "assistant", content: final });
          messages.push({ role: "user", content: sampleRetryNote(forceSampleNext) });
          continue;
        }
        const cleaned = stripSearchClaims(final);
        if (cleaned.removed) {
          (ctx.guardEvents ??= []).push("insistió en que buscó sin usar ninguna herramienta: se quitó esa frase");
          console.warn(`[agent] «busqué» sin herramienta tras el reintento: frase retirada convo=${ctx.conversationId}`);
          final = cleaned.text;
        }
      }
    }
    // Guardia del correo: entregar_por_correo respondió «pendiente de pago» (no salió ningún
    // correo) y el modelo afirma que ya lo envió. Ese texto no sale: responde de nuevo. Si
    // insiste, va un texto fijo y verdadero.
    if (final && ctx.emailPendingThisTurn && claimsEmailSent(final)) {
      if (!emailClaimRetried) {
        emailClaimRetried = true;
        (ctx.guardEvents ??= []).push("correo pendiente de pago: el modelo dijo que ya lo envió, se le pidió corregir");
        console.warn(`[agent] afirmó un correo que no salió (reintento) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: emailPendingRetryNote() });
        continue;
      }
      (ctx.guardEvents ??= []).push("correo pendiente de pago: el modelo insistió, salió el texto del sistema");
      final = "Listo, anoté tu correo 🙌 Apenas se confirme tu pago te llega el acceso ahí.";
    }
    // Guardia de Drive: el modelo promete una muestra (o escribe «[ENVIAR MUESTRA]») y no
    // adjunta nada, habiendo encontrado archivos en este turno. El sistema envía el que
    // mejor calza con lo que dijo, por el mismo camino que enviar_archivo_drive. La etiqueta
    // entre corchetes nunca sale. Sin llamada extra a la IA.
    if (final) {
      const stripped = stripSendPlaceholders(final);
      const hits = ctx.driveTurnFiles ?? [];
      const attached =
        ctx.outbox.some((m) => m.kind === "media") ||
        (ctx.turnLog ?? []).some((t) => ["enviar_archivo_drive", "obtener_muestra", "enviar_multimedia", "enviar_ficha"].includes(t.tool));
      if ((stripped.removed > 0 || promisesAttachment(final)) && hits.length && !attached && toolNames.has("enviar_archivo_drive")) {
        const pick = pickPromisedFile(hits, `${final} ${trailingUserText(history)}`);
        const result = pick ? await executeTool("enviar_archivo_drive", { productId: pick.productId, fileId: pick.id }, ctx).catch(() => null) : null;
        if (result) logTool(ctx, "enviar_archivo_drive", result, true);
        (ctx.guardEvents ??= []).push(`muestra prometida sin adjunto: el sistema envió «${(pick?.name ?? "").slice(0, 80)}» de la búsqueda del turno`);
        console.warn(`[agent] prometió muestra sin adjuntar; el sistema envía un resultado de la búsqueda convo=${ctx.conversationId} file=${pick?.id}`);
      }
      if (stripped.removed > 0) {
        (ctx.guardEvents ??= []).push("etiqueta de envío escrita como texto: se quitó del mensaje");
        final = stripped.text;
      }
    }
    // Guardia de la nota de voz: la regla del dueño se cumplía y el modelo contestó por
    // texto. Ese texto no sale: se le obliga a decirlo en una nota de voz (un intento).
    // No aplica si la voz falló por la cuenta o el tope del día (ahí sí va el texto).
    if (final && voiceDue && !voiceRetried && !ctx.voiceSentThisTurn && !ctx.voiceUnavailableThisTurn) {
      voiceRetried = true;
      forceVoiceNext = true;
      (ctx.guardEvents ??= []).push("nota de voz: el modelo respondió por texto, el sistema exigió la nota");
      console.warn(`[agent] regla de voz cumplida y respuesta por texto (se exige la nota) convo=${ctx.conversationId}`);
      messages.push({ role: "assistant", content: final });
      messages.push({ role: "user", content: voiceRetryNote(ctx.config.agent.voiceTool?.maxChars ?? 400) });
      continue;
    }
    // Turno abierto porque el cliente escribió durante la respuesta: un texto que narra lo
    // que hizo el cliente es la explicación del modelo, no un mensaje. Equivale al silencio
    // (sigue por la regla de pregunta pendiente, que reintenta si el cliente preguntó algo).
    if (trailingAssistant && final && narratesCustomer(final)) {
      (ctx.guardEvents ??= []).push(NARRATION_EVENT);
      console.warn(`[agent] narración sobre el cliente tratada como sin respuesta convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
      final = "";
    }
    if (final && isInternalNote(final)) {
      if (rejectInternalText(final, "nota interna del modelo") === "retry") continue;
      return "";
    }
    // Freno de nombres internos: un texto que nombra una herramienta no sale. Primero se
    // le pide al modelo que lo reescriba (o que llame a la herramienta); si insiste, se
    // quitan las frases que la nombran y el resto sigue por las demás guardias.
    const leaked = final ? leakedToolNames(final, toolNames) : [];
    if (leaked.length) {
      if (!toolNameRetried) {
        toolNameRetried = true;
        (ctx.guardEvents ??= []).push(`nombre interno en el texto (${leaked.join(", ")}): se le pidió al modelo reescribirlo`);
        console.warn(`[agent] nombre interno de herramienta en el texto (reintento) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: toolNameRetryNote(leaked) });
        continue;
      }
      (ctx.guardEvents ??= []).push(`nombre interno descartado (${leaked.join(", ")}): se quitó la frase`);
      console.warn(`[agent] nombre interno de herramienta descartado tras reintento convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
      final = stripToolNameSentences(final, toolNames);
    }
    // Freno de la disculpa por un mensaje anterior: el modelo desautoriza lo que el negocio
    // ya envió (casi siempre recordatorios que no reconoce como suyos). Primero se le pide
    // reescribir; si insiste, se quitan esas frases y el resto sigue por las demás guardias.
    if (final && disownsPreviousMessage(final)) {
      if (!disownRetried) {
        disownRetried = true;
        (ctx.guardEvents ??= []).push(`disculpa por mensaje anterior: se le pidió al modelo reescribir («${final.slice(0, 160)}»)`);
        console.warn(`[agent] disculpa por mensaje anterior (reintento) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: DISOWN_RETRY_NOTE });
        continue;
      }
      (ctx.guardEvents ??= []).push(`disculpa por mensaje anterior descartada: se quitó la frase («${final.slice(0, 160)}»)`);
      console.warn(`[agent] disculpa por mensaje anterior descartada tras reintento convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
      final = stripDisownSentences(final);
    }
    // Guardia del link pegado a mano: el texto trae un link de pago de Mercado Pago que
    // escribió el modelo (pasó en prod: copió el link viejo del chat en vez de llamar a
    // la herramienta, así que no se generó uno nuevo ni se levantó la pausa de
    // seguimiento). Ese texto no sale: si en el turno aún no se envió un link, se envía
    // uno nuevo con enviar_metodos_pago y el modelo reescribe su cierre sin la URL.
    // Comparte el intento único por turno con la guardia de la promesa.
    if (final && mpGuardOn && !answerOnly && pastesMpLink(final, systemPrompt)) {
      if (!mpLinkGuardTried) {
        mpLinkGuardTried = true;
        let result = "";
        if (!ctx.mpLinkSentThisTurn) {
          result = await executeTool("enviar_metodos_pago", { soloLink: true }, ctx).catch((err) =>
            JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "tool error" }),
          );
          logTool(ctx, "enviar_metodos_pago", result, true);
          if (ctx.mpLinkSentThisTurn) (ctx.toolsCalled ??= []).push("enviar_metodos_pago");
        }
        const sent = Boolean(ctx.mpLinkSentThisTurn);
        console.warn(
          `[agent] link de pago escrito a mano (guardia: ${sent ? "enviado por la herramienta" : "no se pudo enviar"}) convo=${ctx.conversationId}: ${final.slice(0, 160)}`,
        );
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: mpLinkGuardNote(sent, result, "pasted") });
        continue;
      }
      console.warn(`[agent] link de pago escrito a mano descartado tras la guardia convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
      return ctx.outbox.length ? "" : FALLBACK_TEXT;
    }
    // Guardia del link de pago: el texto promete el link de Mercado Pago («te paso el
    // link 👇») pero en este turno no salió ninguno, porque el modelo no llamó a la
    // herramienta (pasó en prod: el cliente se quedó esperando el link). Se envía de
    // verdad con los controles de siempre de enviar_metodos_pago y el modelo reescribe
    // su cierre sabiendo el resultado. Una sola vez por turno.
    if (final && mpGuardOn && !answerOnly && promisesPaymentLink(final, ctx.state)) {
      if (!mpLinkGuardTried && !ctx.mpLinkSentThisTurn) {
        mpLinkGuardTried = true;
        const result = await executeTool("enviar_metodos_pago", { soloLink: true }, ctx).catch((err) =>
          JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "tool error" }),
        );
        logTool(ctx, "enviar_metodos_pago", result, true);
        const sent = Boolean(ctx.mpLinkSentThisTurn);
        // Con el link ya enviado aplica la misma guarda de texto redundante que tras un cobro normal.
        if (sent) (ctx.toolsCalled ??= []).push("enviar_metodos_pago");
        console.warn(
          `[agent] link de pago prometido sin herramienta (guardia: ${sent ? "enviado" : "no se pudo enviar"}) convo=${ctx.conversationId}: ${final.slice(0, 160)}`,
        );
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: mpLinkGuardNote(sent, result) });
        continue;
      }
      // Tras la guardia, un cierre que vuelve a prometer el link no sale: el link ya está
      // en el chat o no se pudo generar.
      if (mpLinkGuardTried) {
        console.warn(`[agent] promesa de link descartada tras la guardia convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        return ctx.outbox.length ? "" : FALLBACK_TEXT;
      }
    }
    // Guardia de la fecha prometida: el texto promete escribirle al cliente en un día u
    // hora («te escribo el lunes a las 9») pero en el turno no se llamó a
    // posponer_seguimiento (pasó en prod: no quedó nada programado y esa noche salió el
    // recordatorio del carrito). Primero se le exige al modelo que la programe; si
    // vuelve a prometer sin programar, el sistema la programa con el mensaje de respaldo.
    if (postponeGuardOn && postponeGuardApplies(ctx)) {
      if (final && !postponeGuardTried && promisesFollowupDate(final) && !restatesActivePostpone(ctx, final, inboundText)) {
        postponeGuardTried = true;
        postponePromise = final;
        (ctx.guardEvents ??= []).push("fecha prometida sin posponer: se le exigió al modelo programarla");
        console.warn(`[agent] fecha prometida sin herramienta (guardia: nota al modelo) convo=${ctx.conversationId}: ${final.slice(0, 160)}`);
        messages.push({ role: "assistant", content: final });
        messages.push({ role: "user", content: POSTPONE_GUARD_NOTE });
        continue;
      }
      if (postponeGuardTried && (!final || promisesFollowupDate(final))) {
        const promise = final || postponePromise;
        await systemPostpone(ctx, promise, inboundText);
        return promise;
      }
    }
    // Tras descartar una nota interna, el silencio es la respuesta correcta (sin el genérico).
    if (internalNoteRetried && !final) return "";
    // Tras la guardia del link, sin nada más que decir, el link enviado es la respuesta.
    if (mpLinkGuardTried && !final && ctx.mpLinkSentThisTurn) return "";
    if (trailingAssistant && !final) {
      // El cliente preguntó algo y el modelo calló: un reintento; si insiste, queda una
      // nota interna para el dueño (no se inventa una respuesta).
      if (pendingQuestion && !ctx.outbox.length) {
        if (!questionRetried) {
          questionRetried = true;
          (ctx.guardEvents ??= []).push("pregunta pendiente: el modelo calló, se le exigió contestar");
          console.warn(`[agent] pregunta sin respuesta (silencio, reintento) convo=${ctx.conversationId}: ${pendingQuestion.slice(0, 120)}`);
          messages.push({ role: "assistant", content: (res.content ?? "").trim() || NO_REPLY_TOKEN });
          messages.push({ role: "user", content: questionRetryNote(pendingQuestion) });
          continue;
        }
        (ctx.guardEvents ??= []).push(UNANSWERED_QUESTION_EVENT);
        (ctx.systemNotes ??= []).push(`❓ El cliente preguntó «${pendingQuestion.slice(0, 160)}» mientras el agente le respondía, y el agente no le contestó. Conviene responderle a mano.`);
        console.warn(`[agent] pregunta sin respuesta tras el reintento convo=${ctx.conversationId}: ${pendingQuestion.slice(0, 120)}`);
      }
      return "";
    }
    // El modelo eligió el silencio (palabra clave): se respeta, sin el genérico.
    if (silent && !final) {
      console.log(`[agent] turno en silencio por decisión del modelo convo=${ctx.conversationId}`);
      return "";
    }
    // Respuesta vacía: antes de mandar el genérico de error se le pide al modelo, una sola
    // vez, que conteste o que elija el silencio (pasó en prod: el cliente decía «Ok» o
    // «Gracias» y recibía «tuve un problema para procesar tu mensaje»).
    const emptyAction = emptyReplyAction({ final, retried: emptyRetried, suppressed: suppressFallback(ctx, history) });
    if (emptyAction === "retry") {
      emptyRetried = true;
      (ctx.guardEvents ??= []).push("respuesta vacía: se le pidió al modelo responder o elegir el silencio");
      console.warn(`[agent] respuesta vacía del modelo (reintento) convo=${ctx.conversationId} iter=${i} corte=${res.finishReason ?? "-"} tools=${(ctx.toolsCalled ?? []).join(",") || "ninguna"}`);
      messages.push({ role: "user", content: EMPTY_REPLY_RETRY });
      continue;
    }
    if (emptyAction === "fallback") {
      console.warn(`[agent] respuesta vacía del modelo: sale el genérico convo=${ctx.conversationId} iter=${i} corte=${res.finishReason ?? "-"} tools=${(ctx.toolsCalled ?? []).join(",") || "ninguna"}`);
      return FALLBACK_TEXT;
    }
    return final;
  }

  // Si agotó iteraciones, fuerza un cierre en texto sin herramientas
  const closing = await chatCompletion({
    apiKey,
    model: ctx.config.openai.model,
    baseUrl: ctx.config.openai.baseUrl,
    temperature: ctx.config.openai.temperature,
    track: { companyId: ctx.companyId, conversationId: ctx.conversationId, purpose: "cierre" },
    cache,
    messages: [
      ...messages,
      { role: "user", content: "Cierra el turno con un mensaje breve y claro para el cliente." },
    ],
  }).catch(() => null);

  let closingText = finalReply(closing?.content);
  if (closingText) {
    const cut = await reasoningCut(ctx, closingText, inboundText, reasoningBudget);
    if (cut.kind === "cut") {
      (ctx.guardEvents ??= []).push(`razonamiento quitado del texto: «${cut.removed}»`);
      console.warn(`[agent] razonamiento quitado del texto final (cierre) convo=${ctx.conversationId}: ${cut.removed}`);
      closingText = cut.text;
    } else if (cut.kind === "all") {
      console.warn(`[agent] texto final sin mensaje para el cliente descartado en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
      return "";
    }
  }
  const closingLeak = closingText ? leakedToolNames(closingText, toolNames) : [];
  if (closingLeak.length) {
    (ctx.guardEvents ??= []).push(`nombre interno descartado (${closingLeak.join(", ")}): se quitó la frase`);
    console.warn(`[agent] nombre interno de herramienta descartado en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    closingText = stripToolNameSentences(closingText, toolNames);
  }
  if (closingText && disownsPreviousMessage(closingText)) {
    (ctx.guardEvents ??= []).push(`disculpa por mensaje anterior descartada: se quitó la frase («${closingText.slice(0, 160)}»)`);
    console.warn(`[agent] disculpa por mensaje anterior descartada en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    closingText = stripDisownSentences(closingText);
  }
  if (trailingAssistant && closingText && repeatsRecentBotText(closingText, history)) {
    (ctx.guardEvents ??= []).push(REPEATED_CLOSING_EVENT);
    console.warn(`[agent] cierre repetido descartado en el cierre (cliente escribió durante la respuesta) convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    return "";
  }
  if (trailingAssistant && closingText && narratesCustomer(closingText)) {
    (ctx.guardEvents ??= []).push(NARRATION_EVENT);
    console.warn(`[agent] narración sobre el cliente descartada en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    return "";
  }
  if (closingText && isInternalNote(closingText)) {
    console.warn(`[agent] nota interna descartada en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    return "";
  }
  if (closingText && mpGuardOn && pastesMpLink(closingText, systemPrompt)) {
    console.warn(`[agent] link de pago escrito a mano descartado en el cierre convo=${ctx.conversationId}: ${closingText.slice(0, 160)}`);
    return ctx.outbox.length ? "" : FALLBACK_TEXT;
  }
  if (
    closingText &&
    postponeGuardOn &&
    postponeGuardApplies(ctx) &&
    promisesFollowupDate(closingText) &&
    !restatesActivePostpone(ctx, closingText, inboundText)
  ) {
    await systemPostpone(ctx, closingText, inboundText);
  }
  if (trailingAssistant && !closingText) return "";
  if (!closingText && choseSilence(closing?.content)) return "";
  return closingText || (suppressFallback(ctx, history) ? "" : FALLBACK_TEXT);
}

/**
 * ¿Corresponde forzar validar_pago en este turno? Solo el caso Yape con CÓDIGO
 * de seguridad leído por visión (con código la validación no necesita nada del
 * modelo; Plin/sin código sigue el flujo conversacional). Condiciones:
 * comprobante fresco (<10 min), aún no forzado para ESTE comprobante
 * (receiptAutoHandledAt marca el `at` ya gestionado) y venta no cerrada/derivada.
 */
/**
 * ¿Forzar la presentación del producto en foco? Solo el caso "lead de anuncio
 * recién llegado": hay selectedProductId sembrado (catálogo de anuncios), ese
 * producto NUNCA se presentó, y es el primer contacto real del chat (sin
 * mensajes previos del negocio — campañas/recordatorios quedan fuera).
 */
function shouldForcePresentation(ctx: TurnContext, history: ChatMessage[]): boolean {
  const productId = ctx.state.selectedProductId;
  if (!productId) return false;
  if ((ctx.state.presentedProductIds ?? []).includes(productId)) return false;
  // Cliente que vuelve por OTRO anuncio: ese producto se presenta aunque el chat ya
  // tenga historial (la marca la deja el turno al atender el clic y vive un solo turno).
  const fromNewAdClick = ctx.adFocusProductId === productId;
  if (!fromNewAdClick && history.some((m) => m.role === "assistant")) return false;
  // El producto debe existir en el catálogo activo del bot (si fue desactivado,
  // dejar que el modelo maneje el turno con normalidad).
  if (!ctx.config.products.some((p) => p.id === productId)) return false;
  return true;
}

/**
 * «La reviso yo»: ¿hay una captura de pago fresca (<10 min) que aún no se reportó
 * al dueño? No exige código: cualquier comprobante leído se deriva.
 */
function shouldReportReceipt(ctx: TurnContext): boolean {
  if (!ownerReviewsPayments(ctx.config.payment)) return false;
  const r = ctx.state.lastReceipt;
  if (!r?.at) return false;
  if (Date.now() - new Date(r.at).getTime() > 10 * 60 * 1000) return false;
  if (ctx.state.receiptAutoHandledAt === r.at) return false;
  return !CLOSED_SALE_STATUSES.has(ctx.state.status ?? "");
}

function shouldForceValidation(ctx: TurnContext): boolean {
  if (ownerReviewsPayments(ctx.config.payment)) return false;
  const r = ctx.state.lastReceipt;
  if (!r?.securityCode || !r.at) return false;
  if (Date.now() - new Date(r.at).getTime() > 10 * 60 * 1000) return false;
  if (ctx.state.receiptAutoHandledAt === r.at) return false;
  return !CLOSED_SALE_STATUSES.has(ctx.state.status ?? "");
}

/**
 * NUNCA mandar el genérico "tuve un problema" cuando el último mensaje del cliente
 * fue una IMAGEN (el modelo no la ve; el comprobante se gestiona aparte) o cuando
 * se acaba de leer/auto-gestionar un comprobante: taparía la validación del pago.
 */
function suppressFallback(ctx: TurnContext, history: ChatMessage[]): boolean {
  if (ctx.outbox.length) return true;
  // Un sticker solo ya es una respuesta (p. ej. al «gracias» del cliente).
  if (ctx.stickerSentThisTurn) return true;
  const recent =(iso?: string | null) => (iso ? Date.now() - new Date(iso).getTime() < 90 * 1000 : false);
  if (recent(ctx.state.receiptAutoHandledAt) || recent(ctx.state.lastReceipt?.at)) return true;
  const lastUser = [...history].reverse().find((m) => m.role === "user");
  return typeof lastUser?.content === "string" && lastUser.content.includes("[el cliente envió una imagen");
}
