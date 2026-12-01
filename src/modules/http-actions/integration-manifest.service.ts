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
      }),
    )
    .max(20)
    .default([]),
  acciones: z
    .array(z.object({ conexion: z.string().trim().max(80).optional().nullable(), crearPedido: z.record(z.string(), z.unknown()).optional().nullable() }).passthrough())
    .max(60)
    .default([]),
});

export type IntegrationManifest = z.infer<typeof manifestSchema>;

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
      return { name: c.name, baseUrl: c.baseUrl, authType: c.authType, authName: c.authName, headers, timeoutMs: c.timeoutMs, agentInstructions: c.agentInstructions, testBaseUrl: c.testBaseUrl, allowedHosts: Array.isArray(c.allowedHosts) ? c.allowedHosts : [], oauthTokenUrl: c.oauthTokenUrl, oauthScope: c.oauthScope, signRequests: c.signRequests };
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

  const manifiesto = {
    formato: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    nombre: conexiones.length === 1 ? conexiones[0].name : "Integraciones",
    exportado: new Date().toISOString(),
    conexiones,
    acciones,
  };
  return { manifiesto, resumen: { conexiones: conexiones.length, acciones: acciones.length }, avisos };
}

type PlanItem = { tipo: "conexion" | "accion"; nombre: string; operacion: "crear" | "actualizar"; detalle?: string };

/**
 * Importa un manifiesto. Con `apply:false` (por defecto) solo devuelve el plan.
 * Las acciones y conexiones se emparejan por nombre: si existe se actualiza, si no se crea.
 */
export async function importIntegration(companyId: string, raw: unknown, opts: { apply?: boolean } = {}) {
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

  const [connections, actions, products] = await Promise.all([
    prisma.httpConnection.findMany({ where: { companyId }, select: { id: true, name: true, authSecret: true } }),
    prisma.httpAction.findMany({ where: { companyId }, select: { id: true, name: true } }),
    prisma.product.findMany({ where: { companyId }, select: { id: true, name: true } }),
  ]);
  const low = (v: string) => v.trim().toLowerCase();
  const connByName = new Map(connections.map((c) => [low(c.name), c]));
  const actionByName = new Map(actions.map((a) => [low(a.name), a]));
  const productByName = new Map(products.map((p) => [low(p.name), p]));

  const plan: PlanItem[] = [];
  const avisos: string[] = [];
  const errores: string[] = [];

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
    plan.push({ tipo: "accion", nombre: dto.data.name, operacion: existing ? "actualizar" : "crear", detalle: existing ? "Reemplaza la configuración actual (queda en el historial y se puede restaurar)." : undefined });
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
    return { aplicado: false, plan, avisos, errores, nota: errores.length ? "Hay errores: corrige el manifiesto. No se cambió nada." : "Vista previa: no se cambió nada. Para aplicar, repite con aplicar." };
  }

  await runAsActor(`${currentActor()} · importación`, async () => {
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
      }
    }
    for (const p of prepared) {
      const connectionId = p.conexion ? connByName.get(low(p.conexion))?.id ?? null : null;
      if (p.existingId) await updateAction(companyId, p.existingId, { ...p.dto, connectionId }, { change: "RESTORE" });
      else await createAction(companyId, { ...p.dto, connectionId });
    }
  });
  return { aplicado: true, plan, avisos, errores: [] as string[], nota: "Importación aplicada. Revisa las credenciales de las conexiones nuevas y prueba cada acción antes de usarla." };
}
