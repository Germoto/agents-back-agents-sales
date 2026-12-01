/**
 * «Probar integración»: corre de una vez todas las acciones de una conexión y dice cuáles
 * responden bien.
 *
 *  - Con entorno de prueba (URL de prueba en la conexión): TODO se ejecuta ahí, también
 *    las acciones que escriben, sin tocar el interruptor de la conexión.
 *  - Sin entorno de prueba: solo se ejecutan las consultas (GET). Las que escriben se
 *    SIMULAN: se arma la petición y se muestra, pero no se llama a nada.
 *
 * Nunca crea pedidos, ni guarda variables, ni le escribe a un cliente: usa al cliente
 * ficticio de las pruebas y queda registrado como «Prueba».
 */
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import type { FlatVars } from "../../lib/http-template";
import { buildHttpRequest, runHttpAction, toRunnableConnection, toRunnableRequest } from "./http-action-runner";
import { asAgentParams, type AgentParam } from "./http-action-params";
import { previewAgentOutcome } from "./http-action-response";
import { autoIdempotencyFor, testVars } from "./http-actions.service";

/** Valor de muestra para un dato que la acción pide, según su tipo y sus reglas. */
export function sampleParamValue(p: AgentParam, today: string): string {
  if (p.default !== undefined && p.default !== null && String(p.default) !== "") return String(p.default);
  if (Array.isArray(p.enum) && p.enum.length) return String(p.enum[0]);
  switch (p.type) {
    case "integer":
    case "number":
      return String(typeof p.min === "number" ? p.min : 1);
    case "boolean":
      return "true";
    case "date":
      return today;
    case "datetime":
      return `${today}T10:00:00`;
    default:
      return "prueba";
  }
}

export interface IntegrationTestInput {
  /** Valores propios por acción: { "<nombre de la acción>": { dato: valor } }. */
  datos?: Record<string, Record<string, unknown>>;
}

export async function testIntegration(companyId: string, connectionId: string, input: IntegrationTestInput = {}) {
  const conn = await prisma.httpConnection.findFirst({ where: { id: connectionId, companyId } });
  if (!conn) throw new AppError("Conexión no encontrada", 404);
  const actions = await prisma.httpAction.findMany({ where: { companyId, connectionId }, orderBy: { createdAt: "asc" } });
  if (!actions.length) throw new AppError("Esa conexión no tiene acciones para probar", 422);

  const hasTest = Boolean(conn.testBaseUrl?.trim());
  const connection = toRunnableConnection(conn, { forceTest: hasTest });
  const base = await testVars(companyId);
  const today = String(base.fechaHoy ?? new Date().toISOString().slice(0, 10));
  const custom = new Map(Object.entries(input.datos ?? {}).map(([k, v]) => [k.trim().toLowerCase(), v]));

  const resultados: Array<Record<string, unknown>> = [];
  // Primero las consultas: suelen ser las que alimentan a las demás.
  const ordered = [...actions].sort((a, b) => Number(a.method.toUpperCase() !== "GET") - Number(b.method.toUpperCase() !== "GET"));
  for (const a of ordered) {
    const method = (a.method || "POST").toUpperCase();
    const params = asAgentParams(a.agentParams);
    const own = custom.get(a.name.trim().toLowerCase()) ?? {};
    const vars: FlatVars = { ...base };
    const usados: Record<string, string> = {};
    for (const p of params) {
      const given = own[p.name];
      const value = given !== undefined && given !== null ? String(given) : sampleParamValue(p, today);
      vars[`param.${p.name}`] = value;
      usados[p.name] = value;
    }
    const request = toRunnableRequest(a);
    const head = { accion: a.name, metodo: method, ...(Object.keys(usados).length ? { datosUsados: usados } : {}) };

    if (method !== "GET" && !hasTest) {
      // Escribe y no hay entorno de prueba: solo se arma la petición.
      try {
        const built = buildHttpRequest(request, connection, vars);
        resultados.push({ ...head, resultado: "SIMULADA", enviaria: { url: built.masked.url, cuerpo: built.masked.body } });
      } catch (err) {
        resultados.push({ ...head, resultado: "ERROR", error: err instanceof Error ? err.message : "no se pudo armar la petición" });
      }
      continue;
    }
    const result = await runHttpAction({ companyId, actionId: a.id, request, connection, vars, source: "TEST", autoIdempotency: autoIdempotencyFor(a, vars) });
    const outcome = previewAgentOutcome(a, { ok: result.ok, httpStatus: result.httpStatus, json: result.json });
    resultados.push({
      ...head,
      resultado: result.ok ? "OK" : result.status === "TIMEOUT" ? "SIN_RESPUESTA" : "ERROR",
      codigoHttp: result.httpStatus,
      duracionMs: result.durationMs,
      ...(result.ok ? {} : { error: result.error, respuesta: result.body.slice(0, 300) }),
      conElAgente: outcome,
      ejecucionId: result.runId,
    });
  }

  const count = (r: string) => resultados.filter((x) => x.resultado === r).length;
  const fallas = count("ERROR") + count("SIN_RESPUESTA");
  return {
    conexion: conn.name,
    entorno: hasTest ? "PRUEBA" : "producción (solo consultas; lo que escribe se simuló)",
    resumen: { total: resultados.length, ok: count("OK"), fallas, simuladas: count("SIMULADA") },
    resultados,
    nota: fallas
      ? "Hay acciones que fallan. Revisa la credencial de la conexión, la dirección y los datos de muestra (puedes dar los tuyos en `datos`)."
      : hasTest
        ? "Todo respondió bien en el entorno de prueba."
        : "Las consultas respondieron bien. Las acciones que escriben no se ejecutaron: para probarlas de verdad, pon una URL de prueba en la conexión.",
  };
}
