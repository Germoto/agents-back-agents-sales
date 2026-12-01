/**
 * Parámetros del agente de una Acción HTTP: tipos, restricciones y validación ANTES de
 * llamar a la API. Módulo puro (sin base de datos) para poder probarlo aislado.
 *
 * Un parámetro viejo ({name, description, required}) sigue siendo válido: es texto libre.
 * `source` obliga a que el valor salga TAL CUAL de la respuesta de otra acción ya
 * ejecutada en la conversación (el agente no puede inventarlo ni reformatearlo).
 */
import { z } from "zod";
import type { FlatVars } from "../../lib/http-template";

export const AGENT_PARAM_TYPES = ["string", "number", "integer", "boolean", "date", "datetime", "enum"] as const;
export type AgentParamType = (typeof AGENT_PARAM_TYPES)[number];

export interface AgentParam {
  name: string;
  description?: string;
  required?: boolean;
  type?: AgentParamType;
  /** Valores permitidos (type enum). */
  enum?: string[];
  /** Expresión regular que debe cumplir el texto (type string). */
  pattern?: string | null;
  /** Mínimo y máximo: del número (number/integer) o del largo del texto (string). */
  min?: number | null;
  max?: number | null;
  /** Valor si el agente no manda nada. */
  default?: string | null;
  /** El valor debe copiarse de la respuesta de otra acción: {accion: nombre, campo: ruta}. */
  source?: { accion: string; campo: string } | null;
}

const safePattern = (v: string): boolean => {
  try {
    new RegExp(v);
    return true;
  } catch {
    return false;
  }
};

export const agentParamSchema = z
  .object({
    name: z.string().trim().regex(/^[a-z][a-z0-9_]{0,30}$/, "Nombre en minúsculas sin espacios (ej. correo)"),
    description: z.string().trim().max(200).default(""),
    required: z.boolean().default(true),
    type: z.enum(AGENT_PARAM_TYPES).optional(),
    enum: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
    pattern: z.string().trim().max(200).refine(safePattern, "Expresión regular no válida").optional().nullable(),
    min: z.number().finite().optional().nullable(),
    max: z.number().finite().optional().nullable(),
    default: z.string().trim().max(200).optional().nullable(),
    source: z
      .object({
        accion: z.string().trim().min(1, "Indica la acción de origen").max(80),
        campo: z.string().trim().min(1, "Indica el campo de la respuesta").max(120).regex(/^[\w.[\]*-]+$/, "Ruta no válida (ej. disponibles[*].canchaId)"),
      })
      .optional()
      .nullable(),
  })
  .superRefine((p, ctx) => {
    if (p.type === "enum" && !(p.enum && p.enum.length)) ctx.addIssue({ code: "custom", path: ["enum"], message: "Un parámetro de tipo lista necesita al menos un valor permitido" });
    if (p.min != null && p.max != null && p.min > p.max) ctx.addIssue({ code: "custom", path: ["min"], message: "El mínimo no puede ser mayor que el máximo" });
  });

export const agentParamsSchema = z.array(agentParamSchema).max(8, "Máximo 8 parámetros");

/** Normaliza lo guardado en la base (formato viejo o nuevo) a AgentParam[]. */
export function asAgentParams(raw: unknown): AgentParam[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is AgentParam => !!p && typeof p === "object" && typeof (p as AgentParam).name === "string" && !!(p as AgentParam).name);
}

const typeOf = (p: AgentParam): AgentParamType => (p.type && AGENT_PARAM_TYPES.includes(p.type) ? p.type : "string");

/** ¿El agente está obligado a mandarlo? Con valor por defecto deja de ser obligatorio. */
export const isRequiredParam = (p: AgentParam): boolean => p.required !== false && !(p.default ?? "").trim();

/**
 * Propiedad del esquema de la herramienta. Solo `type` y `enum` van al esquema (lo que
 * todos los proveedores de IA aceptan); el resto de reglas va en la descripción y se
 * valida en el servidor.
 */
export function paramToolProperty(p: AgentParam): Record<string, unknown> {
  const t = typeOf(p);
  const hints: string[] = [];
  if (t === "date") hints.push("fecha en formato AAAA-MM-DD");
  if (t === "datetime") hints.push("fecha y hora en formato ISO 8601 (ej. 2026-12-05T20:00:00-05:00)");
  if (t === "string" && p.pattern) hints.push(`debe cumplir el formato ${p.pattern}`);
  if ((t === "number" || t === "integer") && p.min != null) hints.push(`mínimo ${p.min}`);
  if ((t === "number" || t === "integer") && p.max != null) hints.push(`máximo ${p.max}`);
  if (t === "string" && p.max != null) hints.push(`máximo ${p.max} caracteres`);
  if ((p.default ?? "").trim()) hints.push(`si no lo sabes, omítelo (por defecto ${p.default})`);
  if (p.source) hints.push(`cópialo TAL CUAL del campo «${p.source.campo}» que devolvió la acción «${p.source.accion}»; no lo inventes ni le cambies el formato`);
  const description = [p.description || p.name, hints.length ? `(${hints.join("; ")})` : ""].filter(Boolean).join(" ");
  if (t === "enum") return { type: "string", enum: p.enum ?? [], description };
  if (t === "number") return { type: "number", description };
  if (t === "integer") return { type: "integer", description };
  if (t === "boolean") return { type: "boolean", description };
  return { type: "string", description };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function validDate(v: string): boolean {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Valores que la respuesta de una acción trae en una ruta. La respuesta está aplanada
 * (`api.disponibles.0.canchaId`): la ruta admite `a.b`, `a[0].b` y `a[*].b`.
 */
export function valuesAtPath(flat: FlatVars, campo: string): string[] {
  const parts = campo
    .replace(/\[(\*|\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean)
    .map((seg) => (seg === "*" ? "\\d+" : seg.replace(/[^\w-]/g, "_").replace(/[-]/g, "\\-")));
  if (!parts.length) return [];
  // El primer tramo es el prefijo de la respuesta (api, lic…): no lo conoce quien configura.
  const re = new RegExp(`^[^.]+\\.${parts.join("\\.")}$`);
  return Object.entries(flat)
    .filter(([k]) => re.test(k))
    .map(([, v]) => v);
}

export type ParamCheck = { ok: true; values: Record<string, string> } | { ok: false; errors: string[]; missing: string[] };

/**
 * Valida y normaliza los datos que mandó el agente. `sourceResults` son las respuestas
 * aplanadas de las acciones ya ejecutadas en la conversación, por slug de la acción;
 * `slugOf` convierte el nombre de una acción en ese slug. Con `skipSource` (el dueño la
 * ejecuta a mano) la regla de origen no se aplica.
 */
export function validateAgentParams(
  params: AgentParam[],
  args: Record<string, unknown>,
  opts: { sourceResults?: Record<string, FlatVars> | null; slugOf?: (name: string) => string; skipSource?: boolean } = {},
): ParamCheck {
  const values: Record<string, string> = {};
  const errors: string[] = [];
  const missing: string[] = [];
  for (const p of params) {
    const t = typeOf(p);
    const raw = args[p.name];
    let v = raw === null || raw === undefined ? "" : String(raw).trim().slice(0, 2000);
    if (!v && (p.default ?? "").trim()) v = String(p.default).trim();
    if (!v) {
      if (p.required !== false) missing.push(p.name);
      values[p.name] = "";
      continue;
    }
    if (t === "number" || t === "integer") {
      const n = Number(v.replace(",", "."));
      if (!Number.isFinite(n) || (t === "integer" && !Number.isInteger(n))) {
        errors.push(`${p.name}: debe ser un número${t === "integer" ? " entero" : ""}`);
        continue;
      }
      if (p.min != null && n < p.min) errors.push(`${p.name}: el mínimo es ${p.min}`);
      if (p.max != null && n > p.max) errors.push(`${p.name}: el máximo es ${p.max}`);
      v = String(n);
    } else if (t === "boolean") {
      const low = v.toLowerCase();
      if (["true", "si", "sí", "1", "yes"].includes(low)) v = "true";
      else if (["false", "no", "0"].includes(low)) v = "false";
      else errors.push(`${p.name}: debe ser true o false`);
    } else if (t === "date") {
      if (!validDate(v)) errors.push(`${p.name}: debe ser una fecha real en formato AAAA-MM-DD`);
    } else if (t === "datetime") {
      if (!DATETIME_RE.test(v) || Number.isNaN(Date.parse(v))) errors.push(`${p.name}: debe ser fecha y hora en formato ISO 8601 (ej. 2026-12-05T20:00:00-05:00)`);
    } else if (t === "enum") {
      const allowed = p.enum ?? [];
      const hit = allowed.find((o) => o === v) ?? allowed.find((o) => o.toLowerCase() === v.toLowerCase());
      if (hit === undefined) errors.push(`${p.name}: solo puede ser uno de: ${allowed.join(", ")}`);
      else v = hit;
    } else {
      if (p.min != null && v.length < p.min) errors.push(`${p.name}: mínimo ${p.min} caracteres`);
      if (p.max != null && v.length > p.max) errors.push(`${p.name}: máximo ${p.max} caracteres`);
      if (p.pattern) {
        let re: RegExp | null = null;
        try {
          re = new RegExp(p.pattern);
        } catch {
          re = null;
        }
        if (re && !re.test(v.slice(0, 500))) errors.push(`${p.name}: no cumple el formato esperado (${p.pattern})`);
      }
    }
    if (p.source && !opts.skipSource) {
      const slug = opts.slugOf ? opts.slugOf(p.source.accion) : p.source.accion;
      const flat = opts.sourceResults?.[slug];
      if (!flat) {
        errors.push(`${p.name}: primero ejecuta la acción «${p.source.accion}» y copia el valor de su respuesta`);
      } else {
        const allowed = valuesAtPath(flat, p.source.campo);
        if (!allowed.includes(String(raw ?? "").trim())) {
          const sample = [...new Set(allowed)].slice(0, 8);
          errors.push(
            `${p.name}: «${v}» no viene de la respuesta de «${p.source.accion}». Copia TAL CUAL uno de estos valores del campo ${p.source.campo}: ${sample.length ? sample.join(" | ") : "(la respuesta no trae ese campo: vuelve a ejecutar esa acción)"}`,
          );
        } else {
          // Tal cual: sin normalizar (ni mayúsculas, ni formato de fecha).
          v = String(raw ?? "").trim();
        }
      }
    }
    values[p.name] = v;
  }
  if (errors.length || missing.length) return { ok: false, errors, missing };
  return { ok: true, values };
}
