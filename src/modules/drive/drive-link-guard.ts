/**
 * Piezas puras de dos guardias de Drive.
 *
 * 1. Link de video pegado en el texto. Con «Enviar los videos pesados como video» encendido,
 *    el agente a veces pega el link del archivo en vez de adjuntarlo (pasó en prod, Pack
 *    Digital, 27-dic-2026: tres links de videos de cientos de MB que no abren en el celular).
 *    El sistema quita el link y manda el video preparado.
 * 2. «No lo tengo» sin haber buscado. El agente negó un tema que sí existía en la entrega
 *    sin consultar Drive en ese turno. El sistema busca y le pide responder con lo que hay.
 *
 * Sin base de datos ni reglas por negocio.
 */

import { normalizeText } from "../../lib/google-drive";

const FILE_URL_RE = /https?:\/\/(?:drive|docs)\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[\w=&]*?&)?id=)([A-Za-z0-9_-]{10,})[^\s)>\]]*/g;

/** Ids de ARCHIVOS de Drive enlazados en el texto (no carpetas), sin repetir. */
export function driveFileIdsIn(text: string | null | undefined): string[] {
  if (!text || !text.includes("google.com")) return [];
  const ids: string[] = [];
  for (const m of text.matchAll(FILE_URL_RE)) if (!ids.includes(m[1])) ids.push(m[1]);
  return ids;
}

/** Quita del texto los links de esos archivos. Una línea que queda vacía se elimina. */
export function stripDriveFileLinks(text: string, ids: Set<string>): { text: string; removed: number } {
  if (!text || !ids.size || !text.includes("google.com")) return { text, removed: 0 };
  let removed = 0;
  const lines = text.split("\n").map((line) => {
    const cleaned = line.replace(FILE_URL_RE, (m, id: string) => {
      if (!ids.has(id)) return m;
      removed++;
      return "";
    });
    if (cleaned === line) return line;
    return /^[\s•·\-*👉👇⬇️:.,;()\[\]]*$/u.test(cleaned) ? null : cleaned.replace(/[ \t]+$/g, "");
  });
  const out = lines
    .filter((l): l is string => l !== null)
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: out, removed };
}

/**
 * Archivo que ya se adjuntó a este cliente: se elige OTRO de la misma carpeta que aún no
 * se le haya mandado (mismo artista o género). null = no hay otro.
 */
export function pickSiblingVideo<T extends { id: string; name: string }>(siblings: T[], currentId: string, alreadySent: string[], isCandidate: (e: T) => boolean): T | null {
  const sent = new Set(alreadySent);
  const options = siblings.filter((e) => e.id !== currentId && !sent.has(e.id) && isCandidate(e));
  if (!options.length) return null;
  // El siguiente en el orden de la carpeta, para no mandar siempre el primero.
  const at = siblings.findIndex((e) => e.id === currentId);
  return options.find((e) => siblings.indexOf(e) > at) ?? options[0];
}

// Palabras que el cliente usa para pedir, no para nombrar lo que busca. Se quitan de la
// búsqueda para que cuenten el artista y el título. Las palabras de contenido (mix, remix,
// video...) se conservan: forman parte de nombres de archivos y carpetas.
const FILLER = new Set(
  (
    "a ver al algo algun alguna amigo aqui busca buscame busco con cual dame de del el en ensename enseñame envia enviame " +
    "es esa ese esta este favor hay hola la las lo los mandame manda me mi mostrame muestrame mira necesito o para pasa pasame " +
    "podrias por porfa porfavor puedes que quiero quisiera si su te tendras tiene tienen tienes tu un una unas unos y ya"
  ).split(" "),
);

/** Consulta sin palabras de relleno. Si todo era relleno, devuelve la consulta normalizada. */
export function cleanDriveQuery(query: string | null | undefined): string {
  const tokens = normalizeText(query ?? "").split(" ").filter(Boolean);
  const kept = tokens.filter((t) => !FILLER.has(t));
  return (kept.length ? kept : tokens).join(" ");
}

// «no hay problema», «no hay apuro»… son frases hechas, no una negativa sobre el contenido.
const DENIAL_RE =
  /\bno\s+(?:(?:lo|la|los|las|te|me|le)\s+)*(?:tengo|tenemos|encontr[eé]|encuentro|encontramos|hay|contamos\s+con|aparece|veo|viene|vienen|trae|figura)(?![a-záéíóúñ])(?!\s+(?:problemas?|apuro|drama|l[ií]o|forma|manera|necesidad|de\s+qu[eé]|l[ií]mites?|mensualidad(?:es)?|costos?|pagos?|fecha|vencimiento|nada\s+que))/i;

/** ¿El texto le dice al cliente que algo no está o no se encontró? */
export function deniesHavingIt(text: string | null | undefined): boolean {
  return !!text && DENIAL_RE.test(text);
}

// Etiqueta de envío que el modelo escribe como texto en vez de adjuntar («[ENVIAR MUESTRA]»,
// pasó en prod el 27-dic-2026). Solo en MAYÚSCULAS y sola en su línea: no es texto para el cliente.
const PLACEHOLDER_LINE_RE = /^[ \t]*\[(?:ENVIAR|ENV[IÍ]O|ADJUNT[A-ZÁÉÍÓÚ]*|MANDAR|MUESTRA|VIDEO|AUDIO|IMAGEN|FOTO|ARCHIVO)[^\]\n]{0,60}\][ \t]*$/gm;

/** Quita las etiquetas de envío escritas como texto. */
export function stripSendPlaceholders(text: string | null | undefined): { text: string; removed: number } {
  if (!text || !text.includes("[")) return { text: text ?? "", removed: 0 };
  let removed = 0;
  const out = text
    .replace(PLACEHOLDER_LINE_RE, () => {
      removed++;
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return removed ? { text: out, removed } : { text, removed: 0 };
}

const PROMISE_RE =
  /\b(?:te|les?)\s+(?:paso|mando|env[ií]o|dejo|comparto|muestro)\b[^.\n]{0,80}\b(?:muestras?|videos?|demos?|ejemplos?|pistas?|karaokes?|temas?|canci[oó]n(?:es)?|archivos?|audios?|remix(?:es)?)(?![a-záéíóúñ])/i;

/** ¿El texto le promete al cliente un archivo en este mismo mensaje? */
export function promisesAttachment(text: string | null | undefined): boolean {
  return !!text && PROMISE_RE.test(text);
}

/**
 * De los archivos que devolvió la búsqueda del turno, el que mejor calza con lo que el
 * agente dijo que iba a mandar (palabras del nombre presentes en el texto). Con empate,
 * el primero de la búsqueda. null = no hay archivos.
 */
export function pickPromisedFile<T extends { id: string; name: string }>(hits: T[], text: string): T | null {
  if (!hits.length) return null;
  const said = new Set(normalizeText(text).split(" ").filter((w) => w.length >= 3));
  let best = hits[0];
  let bestScore = -1;
  for (const h of hits) {
    const words = [...new Set(normalizeText(h.name.replace(/\.[a-z0-9]{2,4}$/i, "")).split(" ").filter((w) => w.length >= 3))];
    const score = words.filter((w) => said.has(w)).length;
    if (score > bestScore) {
      best = h;
      bestScore = score;
    }
  }
  return best;
}

export const DRIVE_SEARCH_TOOLS = ["buscar_en_drive", "obtener_muestra", "enviar_archivo_drive"];

// ---------------------------------------------------------------------------
// «Busqué» sin buscar y negativa de muestra por cuenta propia (2-ene-2027)
// ---------------------------------------------------------------------------

// Primera persona: «busqué», «ya busque», «he buscado», «revisé en el pack». No cuenta
// «dime cuál quieres que te busque».
const SEARCH_CLAIM_RE =
  /(?<!\bque\s)(?<!\bque\s(?:te|lo|la|le|se|les)\s)\b(?:busqu[eé]|he\s+buscado|hemos\s+buscado|estuve\s+buscando|acabo\s+de\s+buscar|revis[eé]\s+(?:en\s+)?(?:el|la|los|las|tu|mi)\s+(?:pack|carpetas?|drive|archivos?|contenido|entrega))(?![a-záéíóúñ])/i;

/** ¿El texto le dice al cliente que el agente buscó? */
export function claimsSearched(text: string | null | undefined): boolean {
  return !!text && SEARCH_CLAIM_RE.test(text);
}

const SAMPLE_REFUSAL_RE =
  /\bno\s+(?:(?:te|se|lo|la|los|las|le)\s+)*(?:puedo|podemos|podr[ií]a|se\s+puede)\s+(?:mandar|enviar|pasar|compartir|adjuntar|mostrar)[^.\n]{0,80}(?:antes\s+del?\s+(?:pago|pagar|la\s+compra|comprar|yapear)|sin\s+(?:el\s+|tu\s+)?pag|hasta\s+que\s+pag|hasta\s+(?:el|tu)\s+pago)|\bno\s+(?:tengo|hay|tenemos|cuento\s+con|contamos\s+con)\s+(?:una?\s+|ninguna\s+|m[aá]s\s+)?muestras?(?![a-záéíóúñ])/i;

/** ¿El texto se niega a mandar una muestra o dice que no hay muestra? */
export function refusesSample(text: string | null | undefined): boolean {
  return !!text && SAMPLE_REFUSAL_RE.test(text);
}

const SAMPLE_ASK_RE = /\b(?:muestras?|muestrita|demos?|ejemplos?|adelanto|preview)(?![a-záéíóúñ])/i;

/** ¿El cliente pidió una muestra en su mensaje? */
export function asksForSample(text: string | null | undefined): boolean {
  return !!text && SAMPLE_ASK_RE.test(text);
}

/**
 * ¿En este chat ya salió alguna muestra? Cuenta las que registró el sistema, los adjuntos
 * de Drive y los links de archivo que el agente pegó en mensajes anteriores. Con una
 * muestra ya enviada, una negativa puede ser un tope del negocio escrito en su prompt
 * («máximo 2 muestras por chat»): el sistema no conoce ese número y no la fuerza. Puro.
 */
export function sampleAlreadySent(state: { samplesSent?: number; driveAttachedIds?: string[] } | null | undefined, botTexts: Array<string | null | undefined>): boolean {
  if ((state?.samplesSent ?? 0) > 0) return true;
  if (Array.isArray(state?.driveAttachedIds) && state.driveAttachedIds.length > 0) return true;
  return botTexts.some((t) => driveFileIdsIn(t).length > 0);
}

export type SampleGuardDecision = { discard: false } | { discard: true; force: boolean; motivo: "negativa" | "busque" };

/**
 * Qué hace la guardia con una respuesta en la que el modelo no usó herramientas:
 * - dice que buscó: no sale (siempre);
 * - niega una muestra y en el chat aún no salió ninguna: no sale y se fuerza obtener_muestra;
 * - niega una muestra y ya salieron muestras: se respeta (tope del negocio).
 * Solo se fuerza la herramienta si está disponible, no salió ninguna muestra y el cliente
 * la pidió o el texto era una negativa. Puro.
 */
export function sampleGuardDecision(input: { final: string; usedTool: boolean; toolAvailable: boolean; sampled: boolean; customerText: string }): SampleGuardDecision {
  if (!input.final || input.usedTool) return { discard: false };
  const canForce = input.toolAvailable && !input.sampled;
  const refused = canForce && refusesSample(input.final);
  const claimed = claimsSearched(input.final);
  if (!refused && !claimed) return { discard: false };
  return { discard: true, force: canForce && (refused || asksForSample(input.customerText)), motivo: refused ? "negativa" : "busque" };
}

/** Quita las oraciones donde el agente dice que buscó. Puede devolver texto vacío. */
export function stripSearchClaims(text: string): { text: string; removed: number } {
  if (!claimsSearched(text)) return { text, removed: 0 };
  let removed = 0;
  const out = text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?…])\s+/)
        .filter((sentence) => {
          if (!claimsSearched(sentence)) return true;
          removed++;
          return false;
        })
        .join(" "),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text: out, removed };
}

/** Nota para el reintento: dijo que buscó o negó una muestra sin usar ninguna herramienta. */
export function sampleRetryNote(forced: boolean): string {
  return (
    "[SISTEMA · no visible para el cliente] Tu respuesta anterior NO se envió: decías que buscaste, o te negabas a mandar una muestra, " +
    "sin haber llamado a ninguna herramienta en este turno. Tú no decides si una muestra se puede mandar: lo decide el sistema. " +
    (forced
      ? "Llama ahora a obtener_muestra con adjuntar=true y el tema exacto que pidió el cliente (p. ej. el grado, el nivel o el nombre). "
      : "Si el cliente pide una muestra o un archivo y las reglas del negocio lo permiten, llama a obtener_muestra con adjuntar=true; si pregunta por contenido, a buscar_en_drive. Si una regla del negocio limita las muestras y en este chat ya se llegó a ese tope, aplícala sin decir que buscaste. ") +
    "Luego responde según lo que devuelva la herramienta. Nunca digas que buscaste, que no hay o que no se puede sin haberla llamado."
  );
}

/** Nota para el reintento: el modelo negó tener algo y la búsqueda del sistema sí trajo resultados. */
export function driveDenialRetryNote(query: string, toolResult: string, searchedBySystem: boolean): string {
  return (
    `[SISTEMA · no visible para el cliente] Tu respuesta anterior NO se envió: le decías al cliente que no lo tienes` +
    (searchedBySystem ? ` sin haber buscado en este turno. El cliente pidió «${query}»; el sistema lo buscó en la entrega y esto devolvió:` : ` aunque la búsqueda de este turno devolvió resultados para «${query}»:`) +
    `\n${toolResult.slice(0, 3500)}\n` +
    `Responde de nuevo mirando esos resultados y contesta lo que el cliente preguntó. Si «${query}» está ahí (aunque el nombre no sea idéntico), dile que sí lo tienes; ` +
    `envía un archivo o una muestra SOLO si el cliente la pidió, y solo de «${query}», nunca otra cosa por tu cuenta. ` +
    `Solo si de verdad no aparece, dilo con naturalidad y ofrece lo más cercano. No pegues links de videos en el texto.`
  );
}

// ---------------------------------------------------------------------------
// ¿El cliente pidió algo concreto? (revisión corta con IA antes de la guardia)
// ---------------------------------------------------------------------------

/** Herramienta de la revisión: qué tema, artista, género o muestra concreta pidió el cliente. */
export const DRIVE_REQUEST_TOOL = "pedido_del_cliente";

export const DRIVE_REQUEST_SYSTEM =
  `Lees el último mensaje que un cliente le escribió a un negocio que vende packs de archivos. Tu única tarea es llamar a la herramienta ${DRIVE_REQUEST_TOOL}; no escribas texto. ` +
  "Indica si el cliente está pidiendo o preguntando por algo CONCRETO del contenido que se pueda buscar por nombre: una canción, un artista, un género, un título o una muestra de algo en particular. " +
  "Una pregunta GENERAL sobre el pack NO es un pedido concreto: si es actual, cuánto dura, cuánto pesa, si sirve, cómo llega, cuánto cuesta, qué incluye en general, si es confiable. " +
  "Si pide algo concreto, copia en `termino` SOLO el nombre que escribió el cliente (artista, canción o género), sin las demás palabras de su mensaje. Si tienes duda, responde que no.";

export const DRIVE_REQUEST_PARAMS = {
  type: "object",
  additionalProperties: false,
  properties: {
    pide_algo_concreto: { type: "boolean", description: "true solo si nombra una canción, artista, género, título o muestra concreta" },
    termino: { type: "string", description: "el nombre tal como lo escribió el cliente; vacío si no pide nada concreto" },
  },
  required: ["pide_algo_concreto", "termino"],
} as const;

/**
 * Término que el cliente pidió, según la revisión. null = no pidió nada concreto, la
 * revisión no respondió, o devolvió un nombre que el cliente no escribió (no se confía:
 * al menos la mitad de sus palabras debe estar en el mensaje). Puro.
 */
export function parseDriveRequest(
  res: { toolCalls?: Array<{ function: { name: string; arguments: string } }> } | null | undefined,
  customerText: string,
): string | null {
  const call = (res?.toolCalls ?? []).find((c) => c.function.name === DRIVE_REQUEST_TOOL);
  if (!call) return null;
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(call.function.arguments || "{}");
  } catch {
    return null;
  }
  if (args.pide_algo_concreto !== true || typeof args.termino !== "string") return null;
  const term = cleanDriveQuery(args.termino).slice(0, 80).trim();
  const words = term.split(" ").filter((w) => w.length >= 3);
  if (!words.length) return null;
  const said = new Set(normalizeText(customerText).split(" ").filter(Boolean));
  const present = words.filter((w) => said.has(w)).length;
  return present * 2 >= words.length ? term : null;
}
