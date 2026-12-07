/**
 * Mapeo de avisos entrantes: evento → acciones de FlowApp. Todo puro (sin base de datos).
 *
 * Las acciones son las mismas operaciones de la API entrante, más una nota interna.
 * Cualquier texto admite {{aviso.campo}} (el cuerpo del aviso, aplanado).
 */
import crypto from "crypto";
import { z } from "zod";
import { flattenJson, renderVars, type FlatVars } from "../../lib/http-template";

const tpl = (max: number) => z.string().trim().min(1).max(max);
const clienteTpl = z
  .object({ id: tpl(120).optional(), telefono: tpl(120).optional(), referenciaExterna: tpl(200).optional() })
  .refine((v) => Boolean(v.id || v.telefono || v.referenciaExterna), "cliente: indica id, telefono o referenciaExterna");
const ORDER_STATES = ["PEDIDO_REGISTRADO", "EN_COORDINACION", "DESPACHADO", "LISTO_PARA_RECOGER", "CANCELADO", "PENDIENTE_PAGO", "PAGADO", "ENTREGADO"] as const;
const names = z.array(tpl(80)).max(20).optional();

export const hookActionSchema = z.discriminatedUnion("tipo", [
  z.object({
    tipo: z.literal("actualizar_pedido"),
    /** Cómo ubicar el pedido: su referencia externa, su código o su id. Ej. {{aviso.codigo}} */
    pedido: tpl(200),
    estado: z.enum(ORDER_STATES).optional(),
    nota: tpl(500).optional(),
    avisar: z.boolean().optional(),
    guia: tpl(200).optional(),
    clave: tpl(120).optional(),
    courier: tpl(120).optional(),
    costoEnvio: z.union([z.number(), tpl(60)]).optional(),
    /** Total PAGADO hasta ahora según el otro sistema (acumulado). Se registra solo la diferencia. */
    pagado: z.union([z.number().min(0), tpl(120)]).optional(),
    referenciaPago: tpl(200).optional(),
    metodo: tpl(60).optional(),
  }),
  z.object({ tipo: z.literal("enviar_mensaje"), cliente: clienteTpl.optional(), texto: tpl(3500).optional(), mediaUrl: tpl(1000).optional(), pasarAHumano: z.boolean().optional() }),
  z.object({ tipo: z.literal("programar_recordatorio"), cliente: clienteTpl.optional(), mensaje: tpl(3500), enMinutos: z.number().int().min(1).max(60 * 24 * 90).optional(), enviarEn: tpl(120).optional(), mediaUrl: tpl(1000).optional() }),
  z.object({ tipo: z.literal("cancelar_recordatorio"), cliente: clienteTpl.optional(), id: tpl(120).optional(), todos: z.boolean().optional() }),
  z.object({ tipo: z.literal("atencion_humana"), cliente: clienteTpl.optional(), activar: z.boolean(), motivo: tpl(200).optional() }),
  z.object({ tipo: z.literal("crm"), cliente: clienteTpl.optional(), agregarEtiquetas: names, quitarEtiquetas: names, crm: tpl(80).optional(), columna: tpl(80).optional() }),
  /** Nota interna en el chat: no se le envía nada al cliente; el agente la lee después. */
  z.object({ tipo: z.literal("nota_conversacion"), cliente: clienteTpl.optional(), texto: tpl(500) }),
]);
export type HookAction = z.infer<typeof hookActionSchema>;

export const hookRuleSchema = z.object({
  /** Nombre del evento tal como llega, o «*» para cualquier evento sin regla propia. */
  evento: z.string().trim().min(1).max(120),
  acciones: z.array(hookActionSchema).min(1, "Agrega al menos una acción").max(8),
});
export type HookRule = z.infer<typeof hookRuleSchema>;
export const hookRulesSchema = z.array(hookRuleSchema).max(40);

export const ignoreOriginSchema = z.object({ campo: z.string().trim().min(1).max(80), valores: z.array(z.string().trim().min(1).max(80)).min(1).max(10) });
export type IgnoreOrigin = z.infer<typeof ignoreOriginSchema>;

export const ACTION_LABELS: Record<HookAction["tipo"], string> = {
  actualizar_pedido: "Actualizar pedido",
  enviar_mensaje: "Enviar mensaje al cliente",
  programar_recordatorio: "Programar recordatorio",
  cancelar_recordatorio: "Cancelar recordatorio",
  atencion_humana: "Pasar a humano / devolver al bot",
  crm: "Etiquetar o mover en CRM",
  nota_conversacion: "Nota interna en el chat",
};

/** Lee las reglas guardadas tolerando basura (devuelve solo las válidas). */
export function asRules(raw: unknown): HookRule[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const p = hookRuleSchema.safeParse(r);
    return p.success ? [p.data] : [];
  });
}

/** Valida reglas completas y devuelve errores legibles (sin lanzar). */
export function checkRules(raw: unknown): { ok: boolean; reglas: HookRule[]; errores: string[] } {
  const p = hookRulesSchema.safeParse(raw);
  if (!p.success) return { ok: false, reglas: [], errores: p.error.issues.slice(0, 6).map((i) => `${i.path.join(".")}: ${i.message}`) };
  const errores: string[] = [];
  const seen = new Set<string>();
  for (const r of p.data) {
    const k = r.evento.toLowerCase();
    if (seen.has(k)) errores.push(`El evento «${r.evento}» está repetido.`);
    seen.add(k);
    r.acciones.forEach((a, i) => {
      const where = `«${r.evento}» acción ${i + 1} (${a.tipo})`;
      if (a.tipo === "enviar_mensaje" && !a.texto && !a.mediaUrl) errores.push(`${where}: indica texto y/o mediaUrl.`);
      if (a.tipo === "programar_recordatorio" && Boolean(a.enMinutos) === Boolean(a.enviarEn)) errores.push(`${where}: indica enMinutos o enviarEn (solo uno).`);
      if (a.tipo === "cancelar_recordatorio" && Boolean(a.id) === Boolean(a.todos)) errores.push(`${where}: indica id o todos:true (solo uno).`);
      if (a.tipo === "crm" && Boolean(a.crm) !== Boolean(a.columna)) errores.push(`${where}: crm y columna van juntos.`);
      if (a.tipo === "crm" && !a.agregarEtiquetas?.length && !a.quitarEtiquetas?.length && !a.crm) errores.push(`${where}: indica etiquetas y/o crm + columna.`);
      if (a.tipo === "actualizar_pedido" && !a.estado && a.guia === undefined && a.clave === undefined && a.courier === undefined && a.costoEnvio === undefined && a.pagado === undefined) errores.push(`${where}: indica estado, pago y/o datos de envío.`);
    });
  }
  return { ok: !errores.length, reglas: p.data, errores };
}

// ---------------------------------------------------------------------------
// Lectura del aviso
// ---------------------------------------------------------------------------
/** Valor en una ruta simple: «a.b», «a[0].c», «a.0.c». */
export function getPath(obj: unknown, path: string): unknown {
  const parts = String(path ?? "").replace(/\[(\d+)\]/g, ".$1").split(".").map((s) => s.trim()).filter(Boolean);
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

const asText = (v: unknown): string => (v === null || v === undefined || typeof v === "object" ? "" : String(v).trim());

/** Nombre del evento: el de la cabecera manda (si se configuró y llegó); si no, el del cuerpo. */
export function eventNameOf(payload: unknown, eventField: string, headerEvent?: string | null): string {
  return (asText(headerEvent) || asText(getPath(payload, eventField))).slice(0, 120);
}

/**
 * Identificador para no procesar dos veces el mismo aviso: «<evento>:<id del aviso>».
 * Si el aviso no trae id en ese campo, se usa la huella del cuerpo.
 */
export function externalIdOf(payload: unknown, idField: string, event: string, rawBody: Buffer | string, headerId?: string | null): string {
  // El id que viene en una cabecera manda; si no llegó, se busca en el cuerpo.
  const id = asText(headerId) || (idField.trim() ? asText(getPath(payload, idField)) : "");
  if (id) return `${event}:${id}`.slice(0, 190);
  return `sha:${crypto.createHash("sha256").update(rawBody).digest("hex")}`;
}

export function shouldIgnore(ignore: IgnoreOrigin | null | undefined, payload: unknown): boolean {
  if (!ignore) return false;
  const v = asText(getPath(payload, ignore.campo)).toLowerCase();
  return Boolean(v) && ignore.valores.some((x) => x.toLowerCase() === v);
}

/** Regla del evento (sin distinguir mayúsculas); si no hay, la comodín «*». */
export function matchRule(rules: HookRule[], event: string): HookRule | null {
  const e = event.trim().toLowerCase();
  return rules.find((r) => r.evento.toLowerCase() === e) ?? rules.find((r) => r.evento === "*") ?? null;
}

// ---------------------------------------------------------------------------
// Variables {{aviso.*}}
// ---------------------------------------------------------------------------
export function avisoVars(payload: unknown): FlatVars {
  return flattenJson(payload, "aviso");
}

const VAR_RE = /\{\{\s*([\w][\w.-]*)\s*\}\}/g;

/**
 * Reemplaza {{aviso.x}} en todos los textos de la acción. `faltan` lista las variables
 * que el aviso no trae (o trae vacías): con alguna, la acción no debe ejecutarse.
 */
export function renderAction<T>(action: T, vars: FlatVars): { value: T; faltan: string[] } {
  const faltan = new Set<string>();
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      for (const m of v.matchAll(VAR_RE)) if (!(vars[m[1]] ?? "").trim()) faltan.add(m[1]);
      return renderVars(v, vars).trim();
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(action) as T, faltan: [...faltan] };
}

/** Monto de un aviso: número o texto («150», «150.50», «150,50», «S/ 150.00»). Null si no es un monto. */
export function parseAmount(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : null;
  let t = String(v ?? "").replace(/[^\d.,-]/g, "");
  if (!t || t.includes("-")) return null;
  // Coma decimal («150,50») o separador de miles («1,500.00»).
  if (t.includes(",") && t.includes(".")) t = t.replace(/,/g, "");
  else if (/,\d{1,2}$/.test(t)) t = t.replace(",", ".");
  else t = t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

/**
 * Cuánto falta registrar cuando el otro sistema informa lo pagado ACUMULADO: la diferencia
 * contra lo que el pedido ya tiene pagado. 0 si no hay nada nuevo (aviso repetido o menor).
 */
export function paymentDelta(accumulated: number, alreadyPaid: number): number {
  const d = Math.round((accumulated - alreadyPaid) * 100) / 100;
  return d > 0.005 ? d : 0;
}

/** Estado final del aviso según el resultado de sus acciones. */
export function overallStatus(results: Array<{ ok: boolean; omitida?: boolean }>): "PROCESADO" | "PARCIAL" | "ERROR" {
  const ran = results.filter((r) => !r.omitida);
  const ok = ran.filter((r) => r.ok).length;
  if (ok === results.length) return "PROCESADO";
  return ok > 0 ? "PARCIAL" : "ERROR";
}
