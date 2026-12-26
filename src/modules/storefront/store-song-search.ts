/**
 * Buscador de la tienda («¿Está tu canción?»): busca en los NOMBRES de los archivos de la
 * carpeta de Drive de la entrega de un producto, sobre el índice que ya usa el agente.
 *
 * Solo devuelve nombres y la carpeta (género). Nunca links ni identificadores de Drive,
 * y no permite reproducir ni descargar nada. Es por producto y nace apagado.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { levenshtein, normalizeText } from "../../lib/google-drive";
import { ensureIndex, ensureIndexNow, indexSummary, type DriveProductLike, type IndexEntry } from "../drive/drive-index.service";

export type SongSearchPosition = "after_video" | "after_samples" | "before_checkout";

export type SongSearchConfig = {
  enabled: boolean;
  title: string;
  placeholder: string;
  /** Admite {total} y {busqueda}. */
  foundText: string;
  notFoundText: string;
  buttonLabel: string;
  examples: number;
  showFolder: boolean;
  position: SongSearchPosition;
  /** Carpetas que no se muestran en el buscador (por nombre). */
  excludeFolders: string[];
};

export const DEFAULT_SONG_SEARCH: SongSearchConfig = {
  enabled: false,
  title: "¿Está tu canción? Búscala aquí",
  placeholder: "Artista o tema",
  foundText: "Sí viene: {total} con «{busqueda}»",
  notFoundText: "No la encontramos con ese nombre. Escríbenos y te confirmamos.",
  buttonLabel: "Lo quiero",
  examples: 4,
  showFolder: true,
  position: "after_samples",
  excludeFolders: [],
};

const POSITIONS: SongSearchPosition[] = ["after_video", "after_samples", "before_checkout"];
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Configuración del buscador de un producto, con sus valores por defecto. Puro. */
export function songSearchOf(raw: unknown): SongSearchConfig {
  const o = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SONG_SEARCH;
  const n = Math.round(Number(o.examples));
  return {
    enabled: o.enabled === true,
    title: str(o.title, 80) || d.title,
    placeholder: str(o.placeholder, 60) || d.placeholder,
    foundText: str(o.foundText, 160) || d.foundText,
    notFoundText: str(o.notFoundText, 200) || d.notFoundText,
    buttonLabel: str(o.buttonLabel, 40) || d.buttonLabel,
    examples: Number.isFinite(n) && n >= 1 && n <= 8 ? n : d.examples,
    showFolder: o.showFolder !== false,
    position: POSITIONS.includes(o.position as SongSearchPosition) ? (o.position as SongSearchPosition) : d.position,
    excludeFolders: (Array.isArray(o.excludeFolders) ? o.excludeFolders : []).map((x) => str(x, 80)).filter(Boolean).slice(0, 20),
  };
}

/** Lo que se guarda al editar: solo si está encendido o trae algo distinto a lo de fábrica. Puro. */
export function sanitizeSongSearch(raw: unknown): SongSearchConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const c = songSearchOf(raw);
  return c.enabled || JSON.stringify({ ...c, enabled: false }) !== JSON.stringify(DEFAULT_SONG_SEARCH) ? c : null;
}

/** Búsqueda limpia: sin tildes ni símbolos, entre 3 y 60 letras. null = muy corta. Puro. */
export function cleanSongQuery(q: unknown): string | null {
  const t = normalizeText(typeof q === "string" ? q.slice(0, 80) : "").slice(0, 60).trim();
  return t.replace(/\s/g, "").length >= 3 && songTokens(t).length ? t : null;
}

/** Palabras de una búsqueda o de un nombre: sin tildes ni símbolos; los números cuentan («Grupo 5», «Armonía 10»). Puro. */
export function songWords(text: string): string[] {
  return normalizeText(text).split(" ").filter(Boolean);
}

/** Palabras que se buscan: de 2 letras o más, o un número. Puro. */
export function songTokens(query: string): string[] {
  return songWords(query).filter((t) => t.length >= 2 || /^\d+$/.test(t));
}

/** ¿Es la palabra buscada? 2 = exacta, 1 = con un error leve de tipeo (nunca en números ni palabras cortas), 0 = no. Puro. */
function sameWord(token: string, word: string): 0 | 1 | 2 {
  if (word === token) return 2;
  if (token.length < 4 || /^\d+$/.test(token) || word.length < 4) return 0;
  // Aún la está escribiendo: «corazo» → «corazon».
  if (word.startsWith(token)) return 1;
  const max = token.length >= 9 ? 2 : 1;
  return Math.abs(word.length - token.length) <= max && levenshtein(word, token, max) <= max ? 1 : 0;
}

/** ¿Las palabras buscadas aparecen seguidas, en ese orden? 2 = todas exactas, 1 = alguna aproximada, 0 = no. Puro. */
function phraseLevel(words: string[], tokens: string[]): 0 | 1 | 2 {
  let best: 0 | 1 | 2 = 0;
  for (let i = 0; i + tokens.length <= words.length; i++) {
    let level: 0 | 1 | 2 = 2;
    for (let k = 0; k < tokens.length; k++) {
      const m = sameWord(tokens[k], words[i + k]);
      if (!m) { level = 0; break; }
      if (m === 1) level = 1;
    }
    if (level === 2) return 2;
    if (level > best) best = level;
  }
  return best;
}

/** ¿Están todas las palabras, en cualquier orden? 2 = exactas, 1 = alguna aproximada, 0 = falta alguna. Puro. */
function allLevel(words: string[], tokens: string[]): 0 | 1 | 2 {
  let level: 0 | 1 | 2 = 2;
  for (const t of tokens) {
    let m: 0 | 1 | 2 = 0;
    for (const w of words) {
      const x = sameWord(t, w);
      if (x > m) m = x;
      if (m === 2) break;
    }
    if (!m) return 0;
    if (m === 1) level = 1;
  }
  return level;
}

/**
 * Qué tan bien calza un archivo con la búsqueda. Todas las palabras deben estar, y lo
 * exacto gana a lo parecido («karol» no trae «Karoz» si hay «Karol»):
 *  6/5 = seguidas en el nombre, exactas / con un error leve («los angeles azules» no calza
 *        con «María de los Ángeles - Ojos Azules»);
 *  4/3 = todas en el nombre, en cualquier orden;
 *  2/1 = todas entre el nombre y su carpeta (el género);
 *  -1  = no calza. Puro.
 */
export function songScore(tokens: string[], nameWs: string[], pathWs: string[]): number {
  if (!tokens.length) return -1;
  const phrase = phraseLevel(nameWs, tokens);
  if (phrase) return 4 + phrase;
  const inName = allLevel(nameWs, tokens);
  if (inName) return 2 + inName;
  const anywhere = allLevel([...nameWs, ...pathWs], tokens);
  return anywhere ? anywhere : -1;
}

/** Marcas de versión de un mismo tema (solo instrumental, coro, intro…): no cuentan como otro tema. */
const VERSION_WORDS = new Set(["io", "iorg", "vo", "voz", "org", "cl", "coro", "intro", "outro", "acapella", "clean", "dirty", "bpm", "uso", "edit", "extended", "ext", "cut", "out", "aca", "transition"]);

/** Nombre para mostrar: sin extensión, sin el número de orden del inicio y sin etiquetas entre corchetes. Puro. */
export function songDisplayName(name: string): string {
  return name
    .replace(/\.[A-Za-z0-9]{2,5}$/, "")
    .replace(/\[[^\]]*\]?/g, " ")
    .replace(/^\s*(?:\d{1,3}\s*-\s*)+(?:\d{2,3}\s+(?=\D))?/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+-\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Llave de un tema: dos versiones del mismo archivo (IO, coro, intro) son el mismo tema. Puro. */
export function songKey(name: string): string {
  return songWords(songDisplayName(name)).filter((w) => !VERSION_WORDS.has(w) && !/^\d{1,3}$/.test(w)).join(" ");
}

/** Carpeta para mostrar («REMIXES 2026 › CUMBIA»): las dos últimas carpetas, sin su número de orden. Puro. */
export function songFolder(path: string, name: string): string | null {
  const parts = String(path ?? "").split(/\s+\/\s+/).map((p) => p.trim()).filter(Boolean);
  if (parts.length && normalizeText(parts[parts.length - 1]) === normalizeText(name)) parts.pop();
  const shown = parts.slice(-2).map((p) => p.replace(/^\d{1,3}\s*-\s*/, "").trim()).filter(Boolean);
  return shown.length ? shown.join(" › ") : null;
}

export type SongSearchResult = {
  estado: "ok" | "indexando";
  busqueda: string;
  /** Temas distintos que calzan (las versiones de un mismo tema cuentan una vez). */
  total: number;
  ejemplos: { nombre: string; carpeta: string | null }[];
};

// Palabras de cada archivo, calculadas una vez por índice (se libera sola cuando el índice se rehace).
const wordsCache = new WeakMap<IndexEntry, { name: string[]; path: string[] }>();
function wordsOf(e: IndexEntry): { name: string[]; path: string[] } {
  let w = wordsCache.get(e);
  if (!w) {
    const name = songWords(e.name.replace(/\.[A-Za-z0-9]{2,5}$/, ""));
    const folders = String(e.path ?? "").split(/\s+\/\s+/).slice(0, -1).join(" ");
    w = { name, path: songWords(folders) };
    wordsCache.set(e, w);
  }
  return w;
}

/**
 * Busca en un índice ya construido. Solo nombres y carpetas. Se queda con la mejor forma de
 * calzar que exista (frase seguida, luego todas las palabras, luego con la carpeta), para
 * no inflar el resultado con parecidos. Puro.
 */
export function searchSongsInIndex(entries: IndexEntry[], query: string, cfg: Pick<SongSearchConfig, "examples" | "showFolder" | "excludeFolders">): { total: number; ejemplos: SongSearchResult["ejemplos"] } {
  const tokens = songTokens(query);
  const excluded = cfg.excludeFolders.map((f) => normalizeText(f)).filter(Boolean);
  const hits: { e: IndexEntry; s: number }[] = [];
  let best = -1;
  for (const e of entries) {
    if (e.isFolder) continue;
    if (excluded.length && excluded.some((x) => e.pathNorm.includes(x))) continue;
    const w = wordsOf(e);
    const s = songScore(tokens, w.name, w.path);
    if (s < 0) continue;
    if (s > best) best = s;
    hits.push({ e, s });
  }
  const top = hits.filter((h) => h.s === best).sort((a, b) => a.e.name.localeCompare(b.e.name));
  const seen = new Set<string>();
  const ejemplos: SongSearchResult["ejemplos"] = [];
  for (const h of top) {
    const key = songKey(h.e.name) || normalizeText(h.e.name);
    if (seen.has(key)) continue;
    seen.add(key);
    if (ejemplos.length < cfg.examples) ejemplos.push({ nombre: songDisplayName(h.e.name) || h.e.name, carpeta: cfg.showFolder ? songFolder(h.e.path, h.e.name) : null });
  }
  return { total: seen.size, ejemplos };
}

async function driveProduct(companyId: string, productId: string): Promise<DriveProductLike | null> {
  const p = await prisma.product.findFirst({
    where: { id: productId, companyId },
    select: { id: true, companyId: true, digitalDelivery: { select: { instructions: true, followupMessages: true } } },
  });
  if (!p) return null;
  const fu = p.digitalDelivery?.followupMessages;
  return { id: p.id, companyId: p.companyId, digitalDelivery: { instructions: p.digitalDelivery?.instructions ?? "", followupMessages: Array.isArray(fu) ? (fu as Array<{ message?: string }>) : [] } };
}

/**
 * Búsqueda pública de la tienda. Devuelve null si el producto no tiene el buscador
 * encendido. Guarda la búsqueda en el recorrido (con cuántos resultados tuvo) para las
 * métricas y para que el agente sepa qué buscaba el cliente.
 */
export async function searchStoreSongs(input: { companyId: string; productId: string; config: SongSearchConfig; query: string; sessionId: string; visitorId: string | null; customerId: string | null }): Promise<SongSearchResult> {
  const product = await driveProduct(input.companyId, input.productId);
  const idx = product ? ensureIndex(product) : undefined;
  if (!idx || !idx.entries.length) return { estado: "indexando", busqueda: input.query, total: 0, ejemplos: [] };
  const r = searchSongsInIndex(idx.entries, input.query, input.config);
  await prisma.storeEvent
    .create({
      data: {
        companyId: input.companyId,
        type: "SONG_SEARCH",
        productId: input.productId,
        sessionId: input.sessionId,
        visitorId: input.visitorId,
        customerId: input.customerId,
        meta: { title: input.query, index: String(r.total) } as Prisma.InputJsonValue,
      },
    })
    .catch(() => undefined);
  return { estado: "ok", busqueda: input.query, total: r.total, ejemplos: r.ejemplos };
}

/** Estado del índice de un producto, para el panel. */
export function songIndexStatus(productId: string) {
  return indexSummary(productId);
}

/** «Reindexar ahora»: rehace el índice en segundo plano y devuelve el estado. */
export async function rebuildSongIndex(companyId: string, productId: string) {
  const product = await driveProduct(companyId, productId);
  if (!product) return indexSummary(productId);
  void ensureIndexNow(product, { force: true }).catch((err) => console.warn("[storefront] no se pudo reindexar el buscador:", err instanceof Error ? err.message : err));
  return indexSummary(productId);
}

export type SongSearchMetrics = {
  busquedas: number;
  visitantesQueBuscaron: number;
  porcentajeDeUso: number | null;
  conResultado: number;
  sinResultado: number;
  porcentajeConResultado: number | null;
  clicsComprar: number;
  clicsWhatsapp: number;
  conversionBuscaron: number | null;
  conversionNoBuscaron: number | null;
  topConResultado: { busqueda: string; veces: number }[];
  topSinResultado: { busqueda: string; veces: number }[];
};

const pct = (a: number, b: number): number | null => (b > 0 ? Number(((a / b) * 100).toFixed(1)) : null);

/** Métricas del buscador en un rango, de toda la tienda o de un producto. */
export async function songSearchMetrics(companyId: string, since: Date, until: Date, productId?: string | null): Promise<SongSearchMetrics> {
  const byProduct = productId ? Prisma.sql`AND e."productId" = ${productId}::uuid` : Prisma.empty;
  const [tot] = await prisma.$queryRaw<Array<{ searches: bigint; searchers: bigint; found: bigint; buy: bigint; wa: bigint; visitors: bigint; buyers_s: bigint; buyers_all: bigint }>>(Prisma.sql`
    WITH ev AS (
      SELECT e.type, COALESCE(e."visitorId", e."sessionId") AS who, e.meta
      FROM "StoreEvent" e
      WHERE e."companyId" = ${companyId}::uuid AND e."createdAt" >= ${since} AND e."createdAt" <= ${until} ${byProduct}
    ), s AS (SELECT DISTINCT who FROM ev WHERE type = 'SONG_SEARCH'),
       b AS (SELECT DISTINCT who FROM ev WHERE type = 'PURCHASE')
    SELECT
      COUNT(*) FILTER (WHERE type = 'SONG_SEARCH') AS searches,
      (SELECT COUNT(*) FROM s) AS searchers,
      COUNT(*) FILTER (WHERE type = 'SONG_SEARCH' AND COALESCE((meta->>'index')::int, 0) > 0) AS found,
      COUNT(*) FILTER (WHERE type = 'SEARCH_BUY') AS buy,
      COUNT(*) FILTER (WHERE type = 'SEARCH_WA') AS wa,
      COUNT(DISTINCT who) FILTER (WHERE type IN ('VIEW', 'PRODUCT_VIEW')) AS visitors,
      (SELECT COUNT(*) FROM b JOIN s USING (who)) AS buyers_s,
      (SELECT COUNT(*) FROM b) AS buyers_all
    FROM ev`);
  const top = async (found: boolean) =>
    (
      await prisma.$queryRaw<Array<{ q: string; n: bigint }>>(Prisma.sql`
        SELECT e.meta->>'title' AS q, COUNT(*) AS n
        FROM "StoreEvent" e
        WHERE e."companyId" = ${companyId}::uuid AND e.type = 'SONG_SEARCH' AND e."createdAt" >= ${since} AND e."createdAt" <= ${until} ${byProduct}
          AND (COALESCE((e.meta->>'index')::int, 0) > 0) = ${found} AND e.meta->>'title' IS NOT NULL
        GROUP BY 1 ORDER BY n DESC, q ASC LIMIT 15`)
    ).map((r) => ({ busqueda: r.q, veces: Number(r.n) }));
  const searches = Number(tot?.searches ?? 0);
  const searchers = Number(tot?.searchers ?? 0);
  const found = Number(tot?.found ?? 0);
  const visitors = Number(tot?.visitors ?? 0);
  const buyersS = Number(tot?.buyers_s ?? 0);
  const buyersAll = Number(tot?.buyers_all ?? 0);
  const [topConResultado, topSinResultado] = searches ? await Promise.all([top(true), top(false)]) : [[], []];
  return {
    busquedas: searches,
    visitantesQueBuscaron: searchers,
    porcentajeDeUso: pct(searchers, visitors),
    conResultado: found,
    sinResultado: searches - found,
    porcentajeConResultado: pct(found, searches),
    clicsComprar: Number(tot?.buy ?? 0),
    clicsWhatsapp: Number(tot?.wa ?? 0),
    conversionBuscaron: pct(buyersS, searchers),
    conversionNoBuscaron: pct(Math.max(0, buyersAll - buyersS), Math.max(0, visitors - searchers)),
    topConResultado,
    topSinResultado,
  };
}

/** Lo último que este cliente buscó en la tienda (para el agente de WhatsApp). */
export async function recentSongSearches(companyId: string, customerId: string, days = 7): Promise<string[]> {
  const rows = await prisma.storeEvent.findMany({
    where: { companyId, customerId, type: "SONG_SEARCH", createdAt: { gte: new Date(Date.now() - days * 86_400_000) } },
    orderBy: { createdAt: "desc" },
    take: 12,
    select: { meta: true },
  });
  const out: string[] = [];
  for (const r of rows) {
    const q = String(((r.meta ?? {}) as { title?: unknown }).title ?? "").trim();
    if (q && !out.includes(q)) out.push(q);
    if (out.length >= 5) break;
  }
  return out;
}
