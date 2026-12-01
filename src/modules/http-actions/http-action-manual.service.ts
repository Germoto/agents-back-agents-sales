/**
 * Ejecución de una Acción HTTP pedida por el DUEÑO desde el Copiloto («confirma la
 * reserva R7K2M9», «cancela la de Juan»), sin pasar por el agente del cliente.
 *
 * Mismas reglas que con el agente: validación de datos, límites, registro y alertas.
 * Diferencias:
 *  - No se exige que un dato «salga de otra acción» (lo escribe el dueño, que sabe cuál es).
 *  - Una acción que escribe (no GET) primero devuelve una vista previa de lo que enviará;
 *    solo se ejecuta al repetir la llamada con confirmación.
 *  - Al cliente solo se le escribe si el dueño lo pide, y pasando la compuerta de envíos.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { AppError } from "../../lib/app-error";
import type { FlatVars } from "../../lib/http-template";
import { buildHttpRequest } from "./http-action-runner";
import { asAgentParams, validateAgentParams } from "./http-action-params";
import { asSaveVars, previewAgentOutcome, textAt, varsToSave } from "./http-action-response";
import { baseVars, contextVars, executeAction, loadRunnableAction } from "./http-actions.service";
import { asCreateOrderConfig, createExternalOrder } from "../orders/external-order.service";

export interface OwnerRunInput {
  actionId: string;
  params: Record<string, unknown>;
  customerId?: string | null;
  conversationId?: string | null;
  /** false = solo vista previa en acciones que escriben. */
  confirm: boolean;
  /** true = si la acción devuelve un mensaje listo, enviárselo al cliente. */
  notifyCustomer?: boolean;
}

export async function runActionByOwner(companyId: string, input: OwnerRunInput) {
  const loaded = await loadRunnableAction(companyId, input.actionId);
  if (!loaded) throw new AppError("Acción HTTP no encontrada", 404);
  const { row } = loaded;
  const params = asAgentParams(row.agentParams);
  const check = validateAgentParams(params, input.params, { skipSource: true });
  if (!check.ok) {
    return { ok: false as const, error: `Datos no válidos: ${[...check.errors, ...(check.missing.length ? [`faltan: ${check.missing.join(", ")}`] : [])].join("; ")}`, datosQuePide: params.map((p) => ({ nombre: p.name, descripcion: p.description ?? "", obligatorio: p.required !== false, tipo: p.type ?? "string" })) };
  }

  const [company, customer] = await Promise.all([
    prisma.company.findUnique({ where: { id: companyId }, select: { name: true, timezone: true } }),
    input.customerId ? prisma.customer.findFirst({ where: { id: input.customerId, companyId }, select: { id: true, name: true, phone: true, email: true, metadata: true, optOutAt: true } }) : null,
  ]);
  const md = (customer?.metadata && typeof customer.metadata === "object" && !Array.isArray(customer.metadata) ? customer.metadata : {}) as Record<string, unknown>;
  const stored = (md.flowVars && typeof md.flowVars === "object" ? md.flowVars : {}) as Record<string, unknown>;
  const savedVars = Object.fromEntries(Object.entries(stored).filter(([k, v]) => k.startsWith("var.") && typeof v === "string")) as FlatVars;
  const vars: FlatVars = {
    ...baseVars({ companyName: company?.name ?? "", customer: customer ? { id: customer.id, name: customer.name, phone: customer.phone, email: customer.email } : null, conversationId: input.conversationId ?? null }),
    ...(await contextVars({ companyId, conversationId: input.conversationId ?? null, customerId: customer?.id ?? null, timezone: company?.timezone ?? null })),
    ...savedVars,
  };
  for (const p of params) vars[`param.${p.name}`] = check.values[p.name] ?? "";

  const writes = (row.method || "POST").toUpperCase() !== "GET";
  if (writes && !input.confirm) {
    // Vista previa: qué se enviaría, con la credencial enmascarada. No se llama a nada.
    const built = buildHttpRequest(loaded.request, loaded.connection, vars);
    return {
      ok: true as const,
      ejecutada: false as const,
      vistaPrevia: { metodo: built.masked.method, url: built.masked.url, cuerpo: built.masked.body, entorno: loaded.connection?.isTest ? "PRUEBA" : "producción" },
      nota: "Esta acción ESCRIBE en el sistema del negocio y todavía NO se ejecutó. Muéstrale esto al dueño y, si confirma, repite la llamada con confirmar:true.",
    };
  }

  const { result } = await executeAction({
    companyId,
    actionId: row.id,
    vars,
    source: "COPILOT",
    refs: { customerId: customer?.id ?? null, conversationId: input.conversationId ?? null },
  });
  const outcome = previewAgentOutcome(row, { ok: result.ok, httpStatus: result.httpStatus, json: result.json });
  if (!result.ok) {
    return { ok: false as const, ejecutada: true as const, error: result.error ?? "la acción falló", codigoHttp: result.httpStatus, respuesta: result.body.slice(0, 600), queHariaElAgente: outcome };
  }

  // Efectos de la respuesta (solo con un cliente identificado).
  const efectos: string[] = [];
  let pedido: Record<string, unknown> | null = null;
  if (customer && result.json !== null) {
    const toSave = varsToSave(result.json, asSaveVars(row.saveVars));
    if (Object.keys(toSave).length) {
      await prisma.customer.update({ where: { id: customer.id }, data: { metadata: { ...md, flowVars: { ...stored, ...toSave, _updatedAt: new Date().toISOString() } } as unknown as Prisma.InputJsonValue } });
      efectos.push(`se guardaron ${Object.keys(toSave).length} variable(s) del cliente`);
    }
    const orderCfg = asCreateOrderConfig(row.createOrder);
    if (orderCfg && !result.isTest) {
      const made = await createExternalOrder({ companyId, customerId: customer.id, actionId: row.id, cfg: orderCfg, json: result.json }).catch((err) => ({ ok: false as const, error: err instanceof Error ? err.message : "error" }));
      if (made.ok) {
        pedido = { codigo: made.order.orderCode, total: made.order.total, cobrarAhora: made.order.chargeNow, referencia: made.order.externalRef, yaExistia: made.order.existing };
        efectos.push(made.order.existing ? "el pedido ya existía (no se duplicó)" : "se creó el pedido para cobrar");
      } else efectos.push(`NO se pudo crear el pedido: ${made.error}`);
    }
    const ready = row.replyField ? textAt(result.json, row.replyField).trim() : "";
    if (ready && input.notifyCustomer && input.conversationId && !result.isTest) {
      const convo = await prisma.conversation.findFirst({ where: { id: input.conversationId, companyId }, select: { id: true, channel: true } });
      if (convo) {
        const { checkManualSendGate } = await import("../agent/manual-send-gate");
        const { loadWhatsappSender } = await import("../agent/outbound");
        const { sendHumanReply } = await import("../agent/conversation.service");
        const provider = convo.channel === "web" ? "WEB" : (await loadWhatsappSender(companyId))?.provider ?? null;
        if (!provider) efectos.push("no se envió el mensaje al cliente: no hay un WhatsApp activo");
        else {
          const gate = await checkManualSendGate({ companyId, customerId: customer.id, provider: provider as never, optOutAt: customer.optOutAt });
          if (gate.ok) {
            await sendHumanReply(companyId, convo.id, ready.slice(0, 3500), { source: "copilot" });
            efectos.push("se le envió al cliente el mensaje de la acción");
          } else efectos.push(`no se envió el mensaje al cliente: ${gate.error}`);
        }
      }
    } else if (ready && !input.notifyCustomer) {
      efectos.push("la acción devolvió un mensaje para el cliente, pero NO se le envió (pide avisarCliente:true si quieres enviarlo)");
    }
  }

  return {
    ok: true as const,
    ejecutada: true as const,
    codigoHttp: result.httpStatus,
    duracionMs: result.durationMs,
    ...(result.isTest ? { entorno: "PRUEBA" } : {}),
    resultado: outcome,
    ...(pedido ? { pedido } : {}),
    efectos,
    ejecucionId: result.runId,
  };
}
