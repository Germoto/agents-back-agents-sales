/**
 * Manejo de la respuesta de una Acción HTTP (módulo puro, sin base de datos):
 *  - rutas tipo JSONPath sencillo: `a.b`, `a[0].b`, `a[*].b` (sin librería);
 *  - `responseSelect`: qué partes de la respuesta ve el agente, con tope de elementos;
 *  - `errorMap`: qué hacer ante cada error del sistema externo;
 *  - `saveVars`: qué campos se guardan como variables del cliente ({{var.x}}).
 */
import { z } from "zod";

const PATH_RE = /^[\w.[\]*-]+$/;
const pathSchema = z.string().trim().min(1).max(120).regex(PATH_RE, "Ruta no válida (ej. reserva.codigo o disponibles[*].hora)");

export const ERROR_BEHAVIORS = ["reintentar", "consultar_accion", "explicar_motivo", "derivar_humano", "silencioso"] as const;
export type ErrorBehavior = (typeof ERROR_BEHAVIORS)[number];

export interface ErrorRule {
  /** Código HTTP exacto (409, 422…). Sin él, la regla vale para cualquier código. */
  status?: number | null;
  /** Ruta del código de error en la respuesta (ej. error.code). */
  code?: string | null;
  /** Valor que debe tener ese código (ej. SLOT_TAKEN). */
  valor?: string | null;
  conducta: ErrorBehavior;
  /** Para consultar_accion: nombre de la acción a ejecutar después. */
  accion?: string | null;
  /** Para explicar_motivo: ruta del mensaje de error (por defecto busca message / error.message / mensaje). */
  mensajeCampo?: string | null;
}

export const responseSelectSchema = z.array(pathSchema).max(20, "Máximo 20 campos");

export const errorMapSchema = z
  .array(
    z
      .object({
        status: z.number().int().min(100).max(599).optional().nullable(),
        code: pathSchema.optional().nullable(),
        valor: z.string().trim().max(120).optional().nullable(),
        conducta: z.enum(ERROR_BEHAVIORS),
        accion: z.string().trim().max(80).optional().nullable(),
        mensajeCampo: pathSchema.optional().nullable(),
      })
      .superRefine((r, ctx) => {
        if (r.conducta === "consultar_accion" && !r.accion?.trim()) ctx.addIssue({ code: "custom", path: ["accion"], message: "Indica qué acción debe ejecutar el agente (accion)" });
        if (r.code?.trim() && !r.valor?.trim()) ctx.addIssue({ code: "custom", path: ["valor"], message: "Indica el valor que debe tener ese código" });
      }),
  )
  .max(12, "Máximo 12 reglas");

export const saveVarsSchema = z
  .array(
    z.object({
      var: z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/, "Nombre sin espacios ni símbolos (ej. reservaCodigo)"),
      path: pathSchema,
    }),
  )
  .max(12, "Máximo 12 variables");

export interface SaveVar {
  var: string;
  path: string;
}

const tokens = (path: string): string[] =>
  path
    .replace(/\[(\*|\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);

/** Todos los valores que hay en una ruta (con `[*]` puede haber varios). */
export function valuesAt(json: unknown, path: string): unknown[] {
  let cur: unknown[] = [json];
  for (const t of tokens(path)) {
    const next: unknown[] = [];
    for (const node of cur) {
      if (node === null || node === undefined) continue;
      if (t === "*") {
        if (Array.isArray(node)) next.push(...node);
      } else if (Array.isArray(node)) {
        if (/^\d+$/.test(t)) next.push(node[Number(t)]);
      } else if (typeof node === "object") {
        next.push((node as Record<string, unknown>)[t]);
      }
    }
    cur = next;
    if (!cur.length) break;
  }
  return cur.filter((v) => v !== undefined);
}

/** Primer valor de una ruta como texto ("" si no existe). Objetos y listas van como JSON. */
export function textAt(json: unknown, path: string): string {
  const v = valuesAt(json, path)[0];
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

function setDeep(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = target;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    if (!cur[k] || typeof cur[k] !== "object" || Array.isArray(cur[k])) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[path[path.length - 1]] = value;
}

/**
 * Deja de la respuesta solo las rutas pedidas, conservando la forma (las listas siguen
 * siendo listas). `maxItems` recorta cada lista y anota cuántos elementos quedaron fuera
 * en `_recortado`. Sin rutas devuelve la respuesta completa (solo con el tope de listas).
 */
export function selectResponse(json: unknown, paths: string[], maxItems?: number | null): { data: unknown; truncated: Record<string, number> } {
  const truncated: Record<string, number> = {};
  const cap = maxItems && maxItems > 0 ? maxItems : null;

  const pick = (node: unknown, toks: string[], trail: string): unknown => {
    if (!toks.length) return capLists(node, trail);
    const [t, ...rest] = toks;
    if (t === "*") {
      if (!Array.isArray(node)) return undefined;
      const items = cap ? node.slice(0, cap) : node;
      if (cap && node.length > cap) truncated[trail || "(raíz)"] = node.length - cap;
      return items.map((it, i) => pick(it, rest, `${trail}[${i}]`));
    }
    if (Array.isArray(node)) return /^\d+$/.test(t) ? pick(node[Number(t)], rest, `${trail}[${t}]`) : undefined;
    if (node && typeof node === "object") return pick((node as Record<string, unknown>)[t], rest, trail ? `${trail}.${t}` : t);
    return undefined;
  };

  /** Tope de listas en lo que se devuelve entero (una rama elegida sin `[*]`). */
  function capLists(node: unknown, trail: string): unknown {
    if (Array.isArray(node)) {
      const items = cap ? node.slice(0, cap) : node;
      if (cap && node.length > cap) truncated[trail || "(raíz)"] = node.length - cap;
      return items.map((it, i) => capLists(it, `${trail}[${i}]`));
    }
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, capLists(v, trail ? `${trail}.${k}` : k)]));
    }
    return node;
  }

  const clean = paths.map((p) => p.trim()).filter(Boolean);
  if (!clean.length) return { data: capLists(json, ""), truncated };

  // Se arma un objeto con la misma forma que la respuesta: cada ruta aporta su rama.
  const merge = (a: unknown, b: unknown): unknown => {
    if (Array.isArray(a) && Array.isArray(b)) return a.map((x, i) => merge(x, b[i]));
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      const out: Record<string, unknown> = { ...(a as Record<string, unknown>) };
      for (const [k, v] of Object.entries(b as Record<string, unknown>)) out[k] = k in out ? merge(out[k], v) : v;
      return out;
    }
    return b === undefined ? a : b;
  };
  const wrap = (toks: string[], value: unknown): unknown => {
    // Reconstruye la rama: las claves vuelven a ser objetos; `*` ya viene como lista.
    const keys: string[] = [];
    for (const t of toks) {
      if (t === "*") break;
      keys.push(t);
    }
    if (!keys.length) return value;
    const root: Record<string, unknown> = {};
    setDeep(root, keys, value);
    return root;
  };
  const rebuild = (node: unknown, toks: string[], trail: string): unknown => {
    const star = toks.indexOf("*");
    if (star === -1) {
      const v = pick(node, toks, trail);
      return v === undefined ? undefined : wrap(toks, v);
    }
    const head = toks.slice(0, star);
    const tail = toks.slice(star + 1);
    let base: unknown = node;
    let t2 = trail;
    for (const h of head) {
      if (base === null || base === undefined) return undefined;
      base = Array.isArray(base) ? (/^\d+$/.test(h) ? base[Number(h)] : undefined) : typeof base === "object" ? (base as Record<string, unknown>)[h] : undefined;
      t2 = t2 ? `${t2}.${h}` : h;
    }
    if (!Array.isArray(base)) return undefined;
    const items = cap ? base.slice(0, cap) : base;
    if (cap && base.length > cap) truncated[t2 || "(raíz)"] = base.length - cap;
    const list = items.map((it, i) => (tail.length ? rebuild(it, tail, `${t2}[${i}]`) ?? {} : capLists(it, `${t2}[${i}]`)));
    return wrap(head, list);
  };

  let out: unknown = undefined;
  for (const p of clean) {
    const branch = rebuild(json, tokens(p), "");
    if (branch === undefined) continue;
    out = out === undefined ? branch : merge(out, branch);
  }
  return { data: out === undefined ? {} : out, truncated };
}

/** Normaliza lo guardado en la base. */
export function asStringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];
}
export function asErrorRules(raw: unknown): ErrorRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is ErrorRule => !!r && typeof r === "object" && ERROR_BEHAVIORS.includes((r as ErrorRule).conducta));
}
export function asSaveVars(raw: unknown): SaveVar[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((r): r is SaveVar => !!r && typeof r === "object" && typeof (r as SaveVar).var === "string" && typeof (r as SaveVar).path === "string");
}

/** Primera regla que aplica a este error (en el orden en que el dueño las puso). */
export function matchErrorRule(rules: ErrorRule[], httpStatus: number | null, json: unknown): ErrorRule | null {
  for (const r of rules) {
    if (r.status != null && r.status !== httpStatus) continue;
    if (r.code?.trim()) {
      const got = valuesAt(json, r.code).map((v) => String(v ?? "").trim().toLowerCase());
      if (!got.includes(String(r.valor ?? "").trim().toLowerCase())) continue;
    }
    return r;
  }
  return null;
}

/** Mensaje de error legible que mandó el sistema externo (para «explicar el motivo»). */
export function errorMessageOf(json: unknown, mensajeCampo?: string | null): string {
  const candidates = [mensajeCampo, "message", "mensaje", "error.message", "error.mensaje", "error_description", "detail", "error"].filter((c): c is string => !!c && !!c.trim());
  for (const c of candidates) {
    const v = valuesAt(json, c)[0];
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 400);
  }
  return "";
}

/** Variables a guardar en la ficha: {`var.<nombre>`: valor}. Las rutas sin valor no se guardan. */
export function varsToSave(json: unknown, save: SaveVar[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of save) {
    const v = textAt(json, s.path).slice(0, 500);
    if (v) out[`var.${s.var}`] = v;
  }
  return out;
}

/**
 * Vista previa de lo que haría el agente con una respuesta, sin ejecutar nada: lo usan
 * las pruebas (panel y Copiloto) para que el dueño vea el efecto de su configuración.
 */
export function previewAgentOutcome(
  cfg: { responseSelect?: unknown; responseMaxItems?: number | null; replyField?: string | null; errorMap?: unknown; saveVars?: unknown },
  res: { ok: boolean; httpStatus: number | null; json: unknown },
) {
  if (!res.ok) {
    const rule = matchErrorRule(asErrorRules(cfg.errorMap), res.httpStatus, res.json);
    return {
      tipo: "error" as const,
      reglaAplicada: rule,
      conducta: rule?.conducta ?? "mensaje genérico de problema técnico (no hay regla para este error)",
      motivoParaElCliente: rule?.conducta === "explicar_motivo" ? errorMessageOf(res.json, rule.mensajeCampo) || null : null,
    };
  }
  const picks = asStringList(cfg.responseSelect);
  const filtered = res.json !== null && (picks.length > 0 || cfg.responseMaxItems != null);
  const sel = filtered ? selectResponse(res.json, picks, cfg.responseMaxItems) : null;
  const ready = cfg.replyField && res.json !== null ? textAt(res.json, cfg.replyField).trim() : "";
  return {
    tipo: "ok" as const,
    veElAgente: sel ? sel.data : "toda la respuesta (no hay campos elegidos)",
    recortado: sel && Object.keys(sel.truncated).length ? sel.truncated : null,
    mensajeListoParaElCliente: ready || null,
    variablesQueGuardaria: res.json !== null ? varsToSave(res.json, asSaveVars(cfg.saveVars)) : {},
  };
}
