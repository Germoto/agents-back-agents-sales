/**
 * Copia de integraciones: exporta conexiones y acciones a un manifiesto JSON y lo vuelve
 * a importar (en el mismo negocio o en otro). Sirve de respaldo y para llevar una
 * integración probada en un negocio de prueba al negocio real.
 *
 * Reglas:
 *  - El manifiesto NUNCA lleva credenciales. Al importar, una conexión nueva nace sin
 *    credencial y el dueño la escribe en el panel.
 *  - Todo se enlaza por NOMBRE (conexión, acción, producto), porque los ids cambian
 *    entre negocios.
 *  - Importar sobre una conexión que ya existe NO cambia su dirección ni su tipo de
 *    credencial: así una importación no puede desviar una credencial a otro servidor.
 *  - `previsualizar` dice qué se crearía o cambiaría sin tocar nada.
 */
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import { currentActor, runAsActor } from "../../lib/actor-context";
import { createActionSchema, HTTP_AUTH_TYPES } from "./http-actions.schemas";
import { createAction, createConnection, updateAction, updateConnection } from "./http-actions.service";
import { asCreateOrderConfig } from "../orders/external-order.service";
import { WEBHOOK_EVENTS, createWebhook, updateWebhook } from "../outgoing-webhooks/outgoing-webhooks.service";
import { SIGN_MODES, asSignOptions, signOptionsSchema } from "../inbound-hooks/inbound-hook-signature";
import { asRules, checkRules, ignoreOriginSchema } from "../inbound-hooks/inbound-hook-mapping";
import { createHook, getHook, updateHook } from "../inbound-hooks/inbound-hooks.service";

export const MANIFEST_FORMAT = "flowapp-integracion";
export const MANIFEST_VERSION = 1;

/** Cabeceras fijas cuyo valor parece una credencial: se exportan vacías. */
const SECRET_HEADER_RE = /auth|token|secret|key|password|credential/i;

const ACTION_FIELDS = [
  "name",
  "description",
  "method",
  "url",
  "query",
  "headers",
  "bodyType",
  "body",
  "responseVar",
  "retries",
  "agentEnabled",
  "agentDescription",
  "agentParams",
  "oncePerCustomer",
  "agentResultHint",
  "idempotencyAuto",
  "idempotencyHeader",
  "responseSelect",
  "responseMaxItems",
  "replyField",
  "errorMap",
  "saveVars",
  "requireConfirmation",
  "maxPerMinute",
  "maxPerCustomerDay",
] as const;

const manifestSchema = z.object({
  formato: z.literal(MANIFEST_FORMAT),
  version: z.number().int().min(1).max(MANIFEST_VERSION),
  nombre: z.string().max(120).optional(),
  conexiones: z
    .array(
      z.object({
        name: z.string().trim().min(2).max(80),
        baseUrl: z.string().trim().max(500).default(""),
        authType: z.enum(HTTP_AUTH_TYPES).default("NONE"),
        authName: z.string().trim().max(100).optional().nullable(),
        headers: z.record(z.string(), z.string()).optional().default({}),
        timeoutMs: z.number().int().min(1000).max(30000).optional().default(15000),
        agentInstructions: z.string().max(1500).optional().nullable(),
        testBaseUrl: z.string().trim().max(500).optional().nullable(),
        allowedHosts: z.array(z.string().max(120)).max(10).optional().default([]),
        oauthTokenUrl: z.string().trim().max(500).optional().nullable(),
        oauthScope: z.string().trim().max(300).optional().nullable(),
        signRequests: z.boolean().optional(),
        // URL de avisos entrantes: viaja la configuración y el mapeo, NUNCA la dirección ni el secreto.
        avisos: z
          .object({
            campoEvento: z.string().trim().min(1).max(80).default("evento"),
            campoId: z.string().trim().max(80).default("id"),
            firma: z.object({ modo: z.enum(SIGN_MODES).default("HMAC_HEX"), cabecera: z.string().trim().max(60).default("X-Signature"), opciones: signOptionsSchema.partial().nullable().optional() }).default({ modo: "HMAC_HEX", cabecera: "X-Signature" }),
            cabeceraId: z.string().trim().max(60).nullable().optional(),
            cabeceraEvento: z.string().trim().max(60).nullable().optional(),
            secretoExterno: z.boolean().optional(),
            ignorarOrigen: ignoreOriginSchema.nullable().optional(),
            reglas: z.array(z.unknown()).max(40).default([]),
          })
          .optional()
          .nullable(),
      }),
    )
    .max(20)
    .default([]),
  acciones: z
    .array(z.object({ conexion: z.string().trim().max(80).optional().nullable(), crearPedido: z.record(z.string(), z.unknown()).optional().nullable() }).passthrough())
    .max(60)
    .default([]),
  // Webhooks salientes cuyo destino es una ACCIÓN del paquete (por nombre). Los de URL
  // no viajan: mandarían los datos del negocio a un servidor que el dueño no eligió.
  webhooks: z
    .array(z.object({ name: z.string().trim().min(2).max(80), eventos: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length), accion: z.string().trim().min(2).max(80) }))
    .max(20)
    .optional()
    .default([]),
});

export type IntegrationManifest = z.infer<typeof manifestSchema>;

/** Parte «avisos» de una conexión para el manifiesto (sin dirección ni secreto). */
function hookManifest(h: { eventField: string; idField: string; idHeader: string | null; eventHeader: string | null; signMode: string; signHeader: string; signOptions: unknown; secretSource: string; ignoreOrigin: unknown; rules: unknown } | undefined, connName: string, avisos: string[]) {
  if (!h) return null;
  // Sin firma no viaja: quien importe debe decidirlo a mano en el panel.
  const modo = (SIGN_MODES as readonly string[]).includes(h.signMode) && h.signMode !== "NONE" ? (h.signMode as (typeof SIGN_MODES)[number]) : "HMAC_HEX";
  const ignore = ignoreOriginSchema.safeParse(h.ignoreOrigin);
  avisos.push(`La URL de avisos de «${connName}» no viaja: al importar nace una dirección nueva, apagada y con secreto nuevo.`);
  return { avisos: { campoEvento: h.eventField, campoId: h.idField, firma: { modo, cabecera: h.signHeader, ...(modo === "HMAC_TIMESTAMP_CABECERA" ? { opciones: asSignOptions(h.signOptions) } : {}) }, cabeceraId: h.idHeader ?? null, cabeceraEvento: h.eventHeader ?? null, secretoExterno: h.secretSource === "EXTERNO", ignorarOrigen: ignore.success ? ignore.data : null, reglas: asRules(h.rules) as unknown[] } };
}

export async function exportIntegration(companyId: string, scope: { connectionId?: string | null; actionIds?: string[] | null } = {}) {
  const [connections, actions, products] = await Promise.all([
    prisma.httpConnection.findMany({ where: { companyId }, orderBy: { createdAt: "asc" } }),
    prisma.httpAction.findMany({ where: { companyId }, orderBy: { createdAt: "asc" } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } }),
  ]);
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const connName = new Map(connections.map((c) => [c.id, c.name]));

  let chosen = actions;
  if (scope.connectionId) {
    if (!connName.has(scope.connectionId)) throw new AppError("Conexión no encontrada", 404);
    chosen = chosen.filter((a) => a.connectionId === scope.connectionId);
  }
  if (scope.actionIds?.length) chosen = actions.filter((a) => scope.actionIds!.includes(a.id) || (scope.connectionId ? a.connectionId === scope.connectionId : false));
  const usedConnIds = new Set(chosen.map((a) => a.connectionId).filter((x): x is string => !!x));
  if (scope.connectionId) usedConnIds.add(scope.connectionId);

  const avisos: string[] = [];
  const inHooks = new Map((await prisma.inboundHook.findMany({ where: { companyId, connectionId: { in: [...usedConnIds] } } })).map((h) => [h.connectionId, h]));
  const conexiones = connections
    .filter((c) => usedConnIds.has(c.id))
    .map((c) => {
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries((c.headers ?? {}) as Record<string, unknown>)) {
        if (SECRET_HEADER_RE.test(k)) {
          headers[k] = "";
          avisos.push(`La cabecera fija «${k}» de la conexión «${c.name}» parece una credencial: se exportó vacía.`);
        } else headers[k] = String(v ?? "");
      }
      if (c.authType !== "NONE") avisos.push(`La credencial de «${c.name}» no viaja en el manifiesto: al importar hay que escribirla en el panel.`);
      return { name: c.name, baseUrl: c.baseUrl, authType: c.authType, authName: c.authName, headers, timeoutMs: c.timeoutMs, agentInstructions: c.agentInstructions, testBaseUrl: c.testBaseUrl, allowedHosts: Array.isArray(c.allowedHosts) ? c.allowedHosts : [], oauthTokenUrl: c.oauthTokenUrl, oauthScope: c.oauthScope, signRequests: c.signRequests, ...(hookManifest(inHooks.get(c.id), c.name, avisos) ?? {}) };
    });

  const acciones = chosen.map((a) => {
    const row = a as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of ACTION_FIELDS) out[f] = row[f] ?? null;
    out.conexion = a.connectionId ? connName.get(a.connectionId) ?? null : null;
    const order = asCreateOrderConfig(a.createOrder);
    if (order) {
      const { productId, ...rest } = order;
      out.crearPedido = { ...rest, producto: productName.get(productId) ?? null };
    }
    return out;
  });

  // Webhooks salientes que ejecutan una de las acciones exportadas.
  const chosenIds = new Map(chosen.map((a) => [a.id, a.name]));
  const hooks = chosenIds.size ? await prisma.outgoingWebhook.findMany({ where: { companyId, actionId: { in: [...chosenIds.keys()] } }, orderBy: { createdAt: "asc" } }) : [];
  const webhooks = hooks.map((h) => ({ name: h.name, eventos: h.events, accion: chosenIds.get(h.actionId!)! }));

  const manifiesto = {
    formato: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    nombre: conexiones.length === 1 ? conexiones[0].name : "Integraciones",
    exportado: new Date().toISOString(),
    conexiones,
    acciones,
    webhooks,
  };
  return { manifiesto, resumen: { conexiones: conexiones.length, acciones: acciones.length, webhooks: webhooks.length }, avisos };
}

type PlanItem = { tipo: "conexion" | "accion" | "webhook"; nombre: string; operacion: "crear" | "actualizar"; detalle?: string };

/** Lo que una importación creó (no lo que ya existía y solo actualizó). */
export type ImportCreated = { connectionIds: string[]; actionIds: string[]; webhookIds: string[] };

export interface ImportOptions {
  apply?: boolean;
  /**
   * Instalación desde el catálogo: las acciones NUEVAS nacen sin acceso del agente y los
   * webhooks NUEVOS apagados, hasta que el dueño los pruebe y los active.
   */
  safeDefaults?: boolean;
}

/** Valida un manifiesto sin tocar nada (para guardarlo en el catálogo). Devuelve sus errores. */
export function checkManifest(raw: unknown): { ok: boolean; errores: string[]; resumen: { conexiones: number; acciones: number; webhooks: number } } {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, errores: parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".")}: ${i.message}`), resumen: { conexiones: 0, acciones: 0, webhooks: 0 } };
  const m = parsed.data;
  const errores: string[] = [];
  const low = (v: string) => v.trim().toLowerCase();
  const connNames = new Set(m.conexiones.map((c) => low(c.name)));
  const actionNames = new Set<string>();
  for (const a of m.acciones) {
    const rawAction = a as Record<string, unknown>;
    const candidate: Record<string, unknown> = {};
    for (const f of ACTION_FIELDS) if (rawAction[f] !== null && rawAction[f] !== undefined) candidate[f] = rawAction[f];
    const dto = createActionSchema.safeParse(candidate);
    const name = String(rawAction.name ?? "(sin nombre)");
    if (!dto.success) errores.push(`Acción «${name}»: ${dto.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    else if (actionNames.has(low(dto.data.name))) errores.push(`Hay dos acciones llamadas «${dto.data.name}».`);
    else actionNames.add(low(dto.data.name));
    if (typeof a.conexion === "string" && a.conexion.trim() && !connNames.has(low(a.conexion))) errores.push(`La acción «${name}» usa la conexión «${a.conexion}», que no está en el paquete.`);
  }
  for (const w of m.webhooks) if (!actionNames.has(low(w.accion))) errores.push(`El webhook «${w.name}» ejecuta la acción «${w.accion}», que no está en el paquete.`);
  for (const c of m.conexiones) {
    if (!c.avisos) continue;
    if (c.avisos.firma.modo === "NONE") errores.push(`Avisos de «${c.name}»: un paquete no puede traer avisos sin firma.`);
    const r = checkRules(c.avisos.reglas);
    if (!r.ok) errores.push(`Avisos de «${c.name}»: ${r.errores.join(" ")}`);
  }
  if (!m.conexiones.length && !m.acciones.length) errores.push("El paquete está vacío: necesita al menos una conexión o una acción.");
  return { ok: !errores.length, errores, resumen: { conexiones: m.conexiones.length, acciones: m.acciones.length, webhooks: m.webhooks.length } };
}

/**
 * Importa un manifiesto. Con `apply:false` (por defecto) solo devuelve el plan.
 * Las acciones y conexiones se emparejan por nombre: si existe se actualiza, si no se crea.
 */
export async function importIntegration(companyId: string, raw: unknown, opts: ImportOptions = {}) {
  let input: unknown = raw;
  if (typeof raw === "string") {
    try {
      input = JSON.parse(raw);
    } catch {
      throw new AppError("El manifiesto no es un JSON válido", 422);
    }
  }
  const parsed = manifestSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError(`Manifiesto no válido: ${parsed.error.issues.slice(0, 4).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`, 422);
  }
  const manifest = parsed.data;

  const [connections, actions, products, hooks] = await Promise.all([
    prisma.httpConnection.findMany({ where: { companyId }, select: { id: true, name: true, authSecret: true } }),
    prisma.httpAction.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.outgoingWebhook.findMany({ where: { companyId }, select: { id: true, name: true } }),
  ]);
  const low = (v: string) => v.trim().toLowerCase();
  const connByName = new Map(connections.map((c) => [low(c.name), c]));
  const actionByName = new Map(actions.map((a) => [low(a.name), a]));
  const productByName = new Map(products.map((p) => [low(p.name), p]));
  const hookByName = new Map(hooks.map((h) => [low(h.name), h]));
  const safe = opts.safeDefaults === true;

  const plan: PlanItem[] = [];
  const avisos: string[] = [];
  const errores: string[] = [];
  for (const c of manifest.conexiones) {
    if (c.avisos) avisos.push(`«${c.name}» trae avisos entrantes (${c.avisos.reglas.length} evento(s)): si la conexión no tiene URL de avisos se crea una nueva, APAGADA y ${c.avisos.secretoExterno ? "esperando el secreto del otro sistema" : "con secreto nuevo"}; si ya la tiene, solo cambian el mapeo y los campos.`);
  }

  for (const c of manifest.conexiones) {
    const existing = connByName.get(low(c.name));
    plan.push({
      tipo: "conexion",
      nombre: c.name,
      operacion: existing ? "actualizar" : "crear",
      detalle: existing
        ? "Se actualizan cabeceras fijas, tiempo de espera, instrucciones y URL de prueba. La dirección y la credencial NO se tocan."
        : c.authType !== "NONE"
          ? "Nace SIN credencial: escríbela en el panel antes de usarla."
          : undefined,
    });
  }

  // Acciones: se validan con el mismo esquema que el alta desde el panel.
  const manifestActionNames = new Set<string>();
  const prepared: Array<{ dto: z.infer<typeof createActionSchema>; conexion: string | null; existingId: string | null }> = [];
  for (const a of manifest.acciones) {
    const rawAction = a as Record<string, unknown>;
    const name = String(rawAction.name ?? "").trim();
    const conexion = typeof a.conexion === "string" && a.conexion.trim() ? a.conexion.trim() : null;
    if (conexion && !connByName.has(low(conexion)) && !manifest.conexiones.some((c) => low(c.name) === low(conexion))) {
      errores.push(`La acción «${name}» usa la conexión «${conexion}», que no está en el manifiesto ni existe en este negocio.`);
      continue;
    }
    // «Crear pedido»: el producto se busca por nombre en ESTE negocio.
    let createOrder: unknown = null;
    if (a.crearPedido && typeof a.crearPedido === "object") {
      const { producto, ...rest } = a.crearPedido as Record<string, unknown>;
      const product = typeof producto === "string" ? productByName.get(low(producto)) : undefined;
      if (product) createOrder = { ...rest, productId: product.id };
      else avisos.push(`La acción «${name}» crea un pedido con el producto «${String(producto ?? "(sin nombre)")}», que no existe aquí: se importa SIN «crear pedido». Crea el producto y actívalo en la pestaña «Pedido».`);
    }
    const candidate: Record<string, unknown> = { createOrder };
    for (const f of ACTION_FIELDS) if (rawAction[f] !== null && rawAction[f] !== undefined) candidate[f] = rawAction[f];
    const dto = createActionSchema.safeParse(candidate);
    if (!dto.success) {
      errores.push(`La acción «${name || "(sin nombre)"}» no es válida: ${dto.error.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      continue;
    }
    if (manifestActionNames.has(low(dto.data.name))) {
      errores.push(`El manifiesto trae dos acciones llamadas «${dto.data.name}».`);
      continue;
    }
    manifestActionNames.add(low(dto.data.name));
    const existing = actionByName.get(low(dto.data.name));
    prepared.push({ dto: dto.data, conexion, existingId: existing?.id ?? null });
    plan.push({
      tipo: "accion",
      nombre: dto.data.name,
      operacion: existing ? "actualizar" : "crear",
      detalle: existing
        ? `Reemplaza la configuración actual (queda en el historial y se puede restaurar).${safe ? " El acceso del agente queda como está." : ""}`
        : safe && dto.data.agentEnabled
          ? "Nace SIN acceso del agente: pruébala y actívala en su pestaña «Agente»."
          : undefined,
    });
  }

  // Webhooks salientes: su acción debe venir en el paquete o existir ya.
  const preparedHooks: Array<{ name: string; eventos: string[]; accion: string; existingId: string | null }> = [];
  for (const w of manifest.webhooks) {
    if (!manifestActionNames.has(low(w.accion)) && !actionByName.has(low(w.accion))) {
      errores.push(`El webhook «${w.name}» ejecuta la acción «${w.accion}», que no está en el manifiesto ni existe en este negocio.`);
      continue;
    }
    const existing = hookByName.get(low(w.name));
    preparedHooks.push({ name: w.name, eventos: w.eventos, accion: w.accion, existingId: existing?.id ?? null });
    plan.push({ tipo: "webhook", nombre: w.name, operacion: existing ? "actualizar" : "crear", detalle: existing ? "Se actualizan sus eventos y su acción. No se enciende ni se apaga." : safe ? "Nace APAGADO: enciéndelo en Webhooks cuando la integración esté probada." : undefined });
  }

  // Referencias a otras acciones (origen de un dato, regla de error) que no existirán.
  const willExist = new Set([...actionByName.keys(), ...manifestActionNames]);
  for (const p of prepared) {
    for (const prm of p.dto.agentParams ?? []) {
      if (prm.source && !willExist.has(low(prm.source.accion))) avisos.push(`En «${p.dto.name}», el dato «${prm.name}» debe salir de la acción «${prm.source.accion}», que no existe: el agente no podrá usar ese dato.`);
    }
    for (const r of p.dto.errorMap ?? []) {
      if (r.conducta === "consultar_accion" && r.accion && !willExist.has(low(r.accion))) avisos.push(`En «${p.dto.name}», una regla de error manda a ejecutar «${r.accion}», que no existe.`);
    }
  }

  const apply = opts.apply === true;
  if (!apply || errores.length) {
    return { aplicado: false, plan, avisos, errores, creados: null as ImportCreated | null, nota: errores.length ? "Hay errores: corrige el manifiesto. No se cambió nada." : "Vista previa: no se cambió nada. Para aplicar, repite con aplicar." };
  }

  const creados: ImportCreated = { connectionIds: [], actionIds: [], webhookIds: [] };
  await runAsActor(`${currentActor()} · ${safe ? "catálogo" : "importación"}`, async () => {
    for (const c of manifest.conexiones) {
      const existing = connByName.get(low(c.name));
      if (existing) {
        await updateConnection(companyId, existing.id, { headers: c.headers, timeoutMs: c.timeoutMs, agentInstructions: c.agentInstructions ?? null, testBaseUrl: c.testBaseUrl ?? null });
      } else {
        const created = await createConnection(companyId, {
          name: c.name,
          baseUrl: c.baseUrl,
          authType: c.authType,
          authName: c.authName ?? null,
          headers: c.headers,
          timeoutMs: c.timeoutMs,
          agentInstructions: c.agentInstructions ?? null,
          testBaseUrl: c.testBaseUrl ?? null,
          // Solo en una conexión NUEVA: en una existente los dominios permitidos no se tocan.
          allowedHosts: c.allowedHosts,
          oauthTokenUrl: c.oauthTokenUrl ?? null,
          oauthScope: c.oauthScope ?? null,
          signRequests: c.signRequests ?? false,
        });
        connByName.set(low(c.name), { id: created.id, name: created.name, authSecret: null });
        creados.connectionIds.push(created.id);
      }
    }
    // Avisos entrantes: la URL nueva nace apagada; en una que ya existe solo cambia el
    // mapeo y los campos (su dirección, su secreto y su interruptor no se tocan).
    for (const c of manifest.conexiones) {
      const connId = connByName.get(low(c.name))?.id;
      if (!c.avisos || !connId) continue;
      if (!(await getHook(companyId, connId))) await createHook(companyId, connId, { externalSecret: c.avisos.secretoExterno === true });
      await updateHook(companyId, connId, { eventField: c.avisos.campoEvento, idField: c.avisos.campoId, signMode: c.avisos.firma.modo, signHeader: c.avisos.firma.cabecera, ...(c.avisos.firma.modo === "HMAC_TIMESTAMP_CABECERA" ? { signOptions: c.avisos.firma.opciones ?? {} } : {}), idHeader: c.avisos.cabeceraId ?? null, eventHeader: c.avisos.cabeceraEvento ?? null, ignoreOrigin: c.avisos.ignorarOrigen ?? null, rules: c.avisos.reglas });
    }
    for (const p of prepared) {
      const connectionId = p.conexion ? connByName.get(low(p.conexion))?.id ?? null : null;
      if (p.existingId) {
        // Con valores seguros, actualizar un paquete no le da ni le quita el acceso al agente.
        const { agentEnabled: _keep, ...rest } = p.dto;
        await updateAction(companyId, p.existingId, safe ? { ...rest, connectionId } : { ...p.dto, connectionId }, { change: "RESTORE" });
        actionByName.set(low(p.dto.name), { id: p.existingId, name: p.dto.name });
      } else {
        const created = await createAction(companyId, { ...p.dto, connectionId, ...(safe ? { agentEnabled: false } : {}) });
        actionByName.set(low(p.dto.name), { id: created.id, name: created.name });
        creados.actionIds.push(created.id);
      }
    }
    for (const w of preparedHooks) {
      const actionId = actionByName.get(low(w.accion))?.id;
      if (!actionId) continue;
      if (w.existingId) await updateWebhook(companyId, w.existingId, { events: w.eventos, actionId });
      else {
        const created = await createWebhook(companyId, { name: w.name, events: w.eventos, actionId, active: !safe });
        creados.webhookIds.push(created.id);
      }
    }
  });
  return { aplicado: true, plan, avisos, errores: [] as string[], creados, nota: "Importación aplicada. Revisa las credenciales de las conexiones nuevas y prueba cada acción antes de usarla." };
}
