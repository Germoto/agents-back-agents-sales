/**
 * Construye el system prompt del agente desde la config del tenant (bot/config).
 *
 * A diferencia de n8n (regex + JSON-mode), aqui el modelo decide via tool-calling.
 * Conservamos las reglas DURAS del negocio (no inventar, no revelar link antes de
 * pago, digital vs fisico) pero la interpretacion del cliente la hace el modelo,
 * no ramas fijas. Eso elimina la rigidez ante mensajes fuera de guion.
 */

import { planOptions } from "../products/product-plans";
import type { getBotConfig } from "../bot/bot.service";
import type { ConversationState } from "./conversation.service";
import { HUMAN_AGENT_TAG, REMINDER_TAG } from "./conversation.service";
import { voiceModelHasTags } from "../voice/voice-limits";
import { SPOKEN_RULE, pronunciationsLine } from "../voice/voice-speech";
import { webCartOf } from "../storefront/store-recovery.service";
import { emailDeliveryAvailable, crmToolAvailable, groupToolAvailable, stickerToolAvailable, voiceToolAvailable, driveSearchAvailable, productsWithDrive, agentHttpActionsOf, postponeAvailable, shippingOf, agencySearchAvailable, type AgentHttpAction } from "./agent-tools";
import { describeShippingConfig, type ShippingConfig } from "../shipping/shipping-config";
import { activePostpone, formatPostponeDate } from "../scheduler/smart-followup";
import { awayModeActive, awayPaymentWaiting, mpChatOn, mpLinkOnRequest, ownerReviewsPayments } from "./payment-methods";
import { deliveryDriveRefs, driveSearchEnabled } from "../../lib/google-drive";
import { symbolFor } from "../../lib/currency";
import { priceDealOf } from "./agreed-price";

type BotConfig = Awaited<ReturnType<typeof getBotConfig>>;
type BotProduct = BotConfig["products"][number];

const OFFERED_SLOTS_TTL_MS = 24 * 60 * 60 * 1000;

/** Línea de prompt con los horarios de cita ya ofrecidos (vigentes < 24 h). */
/**
 * Instrucciones de cada integración (una por conexión): el dueño explica ahí cómo usar sus
 * acciones. Solo aparecen si esa conexión tiene alguna acción disponible para el agente.
 */
function integrationNotes(actions: AgentHttpAction[]): string[] {
  const seen = new Map<string, { name: string; instructions: string; tools: string[] }>();
  for (const a of actions) {
    if (!a.integration?.instructions) continue;
    const cur = seen.get(a.integration.id) ?? { name: a.integration.name, instructions: a.integration.instructions, tools: [] };
    cur.tools.push(a.toolName);
    seen.set(a.integration.id, cur);
  }
  return [...seen.values()].map((i) => `- INTEGRACIÓN «${i.name}» (herramientas ${i.tools.join(", ")}), instrucciones del negocio: ${i.instructions}`);
}

function offeredSlotsLine(state: ConversationState, config: BotConfig): string | null {
  const o = state.offeredSlots;
  if (!o?.slots?.length) return null;
  const at = o.at ? new Date(o.at).getTime() : 0;
  if (!at || Date.now() - at > OFFERED_SLOTS_TTL_MS) return null;
  const product = config.products.find((p) => p.id === o.productId);
  const list = o.slots.map((s) => `${s.label} → startsAt ${s.startsAt}`).join("; ");
  return `HORARIOS QUE YA LE OFRECISTE AL CLIENTE (${product?.name ?? "servicio"}): ${list}. Si el cliente elige uno de estos (por la hora, 'el primero', 'ese', etc.), agenda DIRECTO con agendar_servicio usando ese startsAt, SIN volver a consultar. Si pide otro día u otra franja, consulta de nuevo con consultar_disponibilidad (fecha/horaDesde/horaHasta).`;
}

function parsePriceNum(value: unknown): number {
  if (value == null) return 0;
  const n = Number(String(value).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** "hace 5 min" / "hace 3 h" / "hace 2 días" para las líneas de estado. */
function agoText(iso: string): string {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return "hace un momento";
  if (min < 60) return `hace ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `hace ${h} h`;
  return `hace ${Math.round(h / 24)} días`;
}

/**
 * Línea de prompt con el link de pago de Mercado Pago que el cliente ya recibió
 * (monto, antigüedad, vencimiento). Solo hechos: los resultados de herramientas no
 * sobreviven entre turnos y sin esto el modelo no sabe que ya lo envió ni por cuánto.
 * Si conviene reenviarlo o remitir al anterior lo deciden las instrucciones del negocio.
 */
function mpLinkStateLine(state: ConversationState, config: BotConfig, tz: string): string | null {
  if (!mpChatOn(config.payment) || !state.mpLinkSentAt) return null;
  const sentAt = new Date(state.mpLinkSentAt);
  if (Number.isNaN(sentAt.getTime())) return null;
  const symbol = symbolFor(config.business.currency);
  const base = Number(state.mpLinkBaseAmount ?? 0);
  const total = Number(state.mpAmount ?? 0);
  const amount =
    base > 0
      ? `${symbol} ${base.toFixed(2)}` + (total > base + 0.005 ? ` (${symbol} ${total.toFixed(2)} con la comisión del link)` : "")
      : total > 0
        ? `${symbol} ${total.toFixed(2)}`
        : "";
  const expiresAt = state.mpLinkExpiresAt ? new Date(state.mpLinkExpiresAt) : null;
  const expired = Boolean(expiresAt && expiresAt.getTime() <= Date.now());
  const parts = [
    `LINK DE PAGO YA ENVIADO a este cliente (Mercado Pago)${amount ? `: ${amount}` : ""}, ${agoText(state.mpLinkSentAt)}` +
      (expiresAt && !expired ? ` (vence el ${formatPostponeDate(expiresAt, tz)})` : "") +
      ".",
    "Está en un mensaje anterior del chat (en tu historial figura como «[link de pago ya enviado al cliente]»); tú no conoces la URL ni puedes escribirla.",
  ];
  if (expired) parts.push("Ese link ya venció: si el cliente quiere pagar por ese medio hay que generar otro.");
  // Monto vigente distinto al del link (oferta personal o cambio de precio), solo sin carrito.
  if (!state.cartText && base > 0) {
    const offer = state.activeOffer;
    const offerApplies = Boolean(
      offer?.priceText && (!offer.productId || !state.selectedProductId || offer.productId === state.selectedProductId),
    );
    const product = state.selectedProductId ? config.products.find((p) => p.id === state.selectedProductId) : undefined;
    const currentText = offerApplies ? offer!.priceText : (product?.priceText ?? product?.price);
    const current = parsePriceNum(currentText);
    if (current > 0 && Math.abs(current - base) > 0.005) {
      parts.push(`El monto vigente ahora es ${symbol} ${current.toFixed(2)}: el link anterior quedó con otro monto.`);
    }
  }
  parts.push(
    "Para enviarlo otra vez llama enviar_metodos_pago con soloLink:true: genera un link nuevo con el monto vigente. El link solo llega al cliente si llamas a la herramienta.",
  );
  return parts.join(" ");
}

// Renderiza las modalidades (grupo de modificadores) con su PRECIO ABSOLUTO
// (precio base del producto + delta), para que el agente las ofrezca con claridad.
function renderModalities(v: Record<string, unknown>, basePrice: string | undefined, symbol: string = "S/"): string {
  const groups = Array.isArray(v.modifierGroups) ? (v.modifierGroups as any[]) : [];
  if (!groups.length) return "";
  const base = parsePriceNum(basePrice);
  return groups
    .map((grp) => {
      const opts = (grp.options ?? [])
        .map((o: any) => `${o.label}: ${symbol} ${(base + (Number(o.priceDelta) || 0)).toFixed(2)}`)
        .join(" / ");
      return `${grp.name}${grp.required ? "*" : ""}: ${opts}`;
    })
    .join(" | ");
}

// Renderiza los datos estructurados del rubro (vertical pack) de un producto. En rubros
// distintos de Streaming (que ya lista sus modalidades) agrega los PLANES con precio.
function renderVerticalData(vertical: string | undefined, vData: unknown, basePrice?: string, symbol: string = "S/"): string {
  const base = renderVerticalDataBase(vertical, vData, basePrice, symbol);
  if (vertical === "STREAMER") return base;
  const plans = planOptions(vData, basePrice);
  if (!plans.length) return base;
  const plansText = `PLANES (precio exacto de cada uno) — ${plans.map((p) => `${p.label}: ${symbol} ${p.price.toFixed(2)}`).join(" / ")}`;
  return [base, plansText].filter(Boolean).join(" · ");
}

function renderVerticalDataBase(vertical: string | undefined, vData: unknown, basePrice?: string, symbol: string = "S/"): string {
  if (!vData || typeof vData !== "object") return "";
  const v = vData as Record<string, unknown>;
  const show = (label: string, key: string) =>
    v[key] != null && String(v[key]).trim() ? `${label}: ${v[key]}` : "";
  if (vertical === "STREAMER") {
    const modalities = renderModalities(v, basePrice, symbol);
    return [
      show("periodo", "billingPeriod"),
      show("duración (días)", "durationDays"),
      show("plan", "tier"),
      show("pantallas", "screens"),
      show("calidad", "quality"),
      show("renovación", "renewal"),
      modalities ? `modalidades — ${modalities}` : "",
    ].filter(Boolean).join(" · ");
  }
  if (vertical === "SERVICE") {
    return [
      show("duración", "duration"),
      show("modalidad", "modality"),
      typeof v.meetingUrl === "string" && v.meetingUrl.trim() ? "videollamada: enlace configurado (el sistema se lo envía al cliente al confirmar la cita)" : "",
      show("requisitos", "requirements"),
      show("disponibilidad", "schedulingWindow"),
      show("seña", "deposit"),
    ].filter(Boolean).join(" · ");
  }
  if (vertical === "REAL_ESTATE") {
    return [
      show("operación", "operation"),
      show("tipo", "propertyType"),
      show("área (m²)", "area"),
      show("dormitorios", "bedrooms"),
      show("baños", "bathrooms"),
      show("cocheras", "parking"),
      show("ubicación", "location"),
      show("mantenimiento", "maintenance"),
      show("antigüedad", "antiquity"),
    ].filter(Boolean).join(" · ");
  }
  if (vertical === "RESTAURANT") {
    const bits: string[] = [];
    if (v.prepTime != null && String(v.prepTime).trim()) bits.push(`preparación: ${v.prepTime}`);
    const groups = Array.isArray(v.modifierGroups) ? (v.modifierGroups as any[]) : [];
    if (groups.length) {
      const g = groups
        .map((grp) => {
          const opts = (grp.options ?? [])
            .map((o: any) => `${o.label}${Number(o.priceDelta) ? ` +${o.priceDelta}` : ""}`)
            .join("/");
          return `${grp.name}${grp.required ? "*" : ""}: ${opts}`;
        })
        .join(" | ");
      bits.push(`opciones: ${g}`);
    }
    return bits.join(" · ");
  }
  return Object.entries(v)
    .filter(([, val]) => val != null && String(val).trim())
    .map(([k, val]) => `${k}: ${val}`)
    .join(" · ");
}

/**
 * Renderiza un producto para el prompt. `full=true` incluye la base de
 * conocimiento COMPLETA (faqs/objeciones con respuestas íntegras, links
 * incluidos) — se usa para el producto en foco y para catálogos chicos.
 * `full=false` es el modo compacto (primeras N) para no inflar el prompt en
 * catálogos grandes; el sufijo "+N más" le enseña al modelo a completar con
 * buscar_producto.
 */
function renderProduct(p: BotProduct, index: number, vertical: string | undefined, full: boolean, symbol: string = "S/"): string {
  const secundario = (p as { showInCatalog?: boolean }).showInCatalog === false;
  const parts = [
    `${index + 1}. [${p.id}] ${p.name} — ${p.priceText ?? p.price}${
      p.regularPriceText ? ` (antes ${p.regularPriceText})` : ""
    }${p.offerActive ? ` · 🔥 OFERTA${p.offerEndsText ? ` hasta ${p.offerEndsText}` : ""} (menciónala)` : ""} · ${p.productType}${secundario ? " · [SECUNDARIO: NO lo ofrezcas en el catálogo ni cuando pregunten qué vendes; solo preséntalo si el cliente lo nombra o si se ofreció como producto relacionado tras una compra]" : ""}`,
    `   ${p.shortDescription}`,
  ];
  // Descripción completa como base de conocimiento (si aporta algo más que la corta).
  const fullDesc = (p.fullDescription ?? "").replace(/\s+/g, " ").trim();
  if (fullDesc && fullDesc !== (p.shortDescription ?? "").trim()) {
    parts.push(`   detalle: ${fullDesc.slice(0, 600)}`);
  }
  if (p.aliases?.length) parts.push(`   alias: ${p.aliases.join(", ")}`);
  const vd = renderVerticalData(vertical, p.verticalData, p.priceText ?? p.price, symbol);
  if (vd) parts.push(`   ${vertical === "STREAMER" ? "plan" : "detalle"}: ${vd}`);
  if (p.benefits?.length) parts.push(`   beneficios: ${p.benefits.slice(0, full ? 20 : 5).join("; ")}`);
  if (p.includes?.length) parts.push(`   incluye: ${p.includes.slice(0, full ? 20 : 5).join("; ")}`);
  if (p.bonuses?.length) parts.push(`   bonos: ${p.bonuses.slice(0, full ? 20 : 6).join("; ")}`);
  if (p.faqs?.length) {
    if (full) {
      const lines = p.faqs.slice(0, 30).map((f) => `     - ${f.question} -> ${f.answer}`);
      parts.push(`   faq:\n${lines.join("\n")}`);
    } else {
      const extra = p.faqs.length > 4 ? ` (+${p.faqs.length - 4} faqs más: llama buscar_producto para verlas todas)` : "";
      parts.push(`   faq: ${p.faqs.slice(0, 4).map((f) => `${f.question} -> ${f.answer}`).join(" | ")}${extra}`);
    }
  }
  if (p.objections?.length) {
    if (full) {
      const lines = p.objections.slice(0, 20).map((o) => `     - ${o.question} -> ${o.answer}`);
      parts.push(`   objeciones:\n${lines.join("\n")}`);
    } else {
      const extra =
        p.objections.length > 4
          ? ` (+${p.objections.length - 4} más: llama buscar_producto para verlas todas)`
          : "";
      parts.push(
        `   objeciones: ${p.objections.slice(0, 4).map((o) => `${o.question} -> ${o.answer}`).join(" | ")}${extra}`,
      );
    }
  }
  if (p.files?.length) {
    // Listamos cada archivo con su id, tipo, descripción y si entra en la
    // presentación inicial. Así el modelo puede responder desde esas descripciones
    // y enviar SOLO el archivo que corresponda (enviar_multimedia con fileIds=[id]).
    const MAX_FILES_IN_PROMPT = 60;
    const fileLines = p.files.slice(0, MAX_FILES_IN_PROMPT).map((f) => {
      const desc = (f.description ?? "").replace(/\s+/g, " ").trim().slice(0, 70);
      const tag = (f as { showInPresentation?: boolean }).showInPresentation === false ? "on-demand" : "presentación";
      const name = (f as { originalName?: string | null }).originalName;
      return `[${f.id}] ${f.type} (${tag})${name ? ` ${name}` : ""}${desc ? ` — ${desc}` : ""}`;
    });
    const moreFiles = p.files.length > MAX_FILES_IN_PROMPT ? `\n     (+${p.files.length - MAX_FILES_IN_PROMPT} más: llama buscar_producto para verlos todos)` : "";
    parts.push(`   multimedia (${p.files.length} archivo(s), TODOS disponibles) — la presentación (enviar_ficha) ya manda automáticamente los archivos marcados "presentación"; NO los reenvíes. Los "on-demand" se mandan SOLO si el cliente pide ESE archivo o ESE contenido en concreto (ej. "mándame el video", "el PDF de muestra"), con enviar_multimedia fileIds=[id] (también acepta el nombre del archivo). Un pedido GENERAL de información ("quiero más info", "cuéntame del curso", aunque mencione el precio) se satisface con la presentación: NO dispares enviar_multimedia para "completar" con los on-demand. Si piden un archivo que NO está en esta lista o la herramienta no lo encuentra, NO le digas al cliente que "no pudiste enviarlo" ni que "el equipo se lo hará llegar": sigue lo que indique el prompt del negocio y, si no dice nada, deriva con derivar_humano motivo CONSULTA:\n     ${fileLines.join("\n     ")}${moreFiles}`);
  }
  if ((p as { deliveryMissing?: boolean }).deliveryMissing) {
    parts.push("   entrega: AÚN SIN mensaje/link de entrega configurado → tras validar el pago NO prometas acceso inmediato: di que el negocio le enviará el acceso en breve (el dueño recibe el aviso y entrega a mano).");
  }
  if (p.productType === "digital" && driveSearchEnabled()) {
    const refs = deliveryDriveRefs(p.digitalDelivery);
    if (refs.length) {
      const folders = refs.filter((r) => r.kind === "folder").length;
      parts.push(`   drive: la entrega son ${refs.length} accesos de Google Drive (${folders} carpetas); se buscan con buscar_en_drive productId=${p.id}`);
    }
  }
  if (p.productType === "physical" && p.physicalDelivery) {
    const d = p.physicalDelivery;
    const env: string[] = [];
    if (d.deliveryCost) env.push(`costo envío: ${d.deliveryCost}`);
    if (d.deliveryTime) env.push(`tiempo: ${d.deliveryTime}`);
    if (d.pickupAvailable) env.push("recojo disponible");
    if (d.requiresAddress === false) env.push("no requiere dirección");
    if (env.length) parts.push(`   envío: ${env.join(" · ")}`);
    if (d.deliveryAreas?.length) parts.push(`   zonas de envío: ${d.deliveryAreas.slice(0, 8).join(", ")}`);
  }
  if (p.variants?.length)
    parts.push(
      `   variantes (pregúntalas y pásalas como modifiers al agregar_carrito): ${p.variants
        .map((v) => `${v.name} (${v.options.join("/")})`)
        .join(" | ")}`,
    );
  // Stock disponible (rubro Comercial): el modelo respeta las unidades restantes.
  if (p.productType === "physical" && (p as { stock?: number | null }).stock != null) {
    parts.push(`   stock disponible: ${(p as { stock?: number | null }).stock}`);
  }
  if (p.attributes && typeof p.attributes === "object") {
    const attrs = Object.entries(p.attributes as Record<string, unknown>)
      .filter(([, v]) => v != null && String(v).trim())
      .map(([k, v]) => `${k}: ${v}`);
    if (attrs.length) parts.push(`   atributos: ${attrs.join(" · ")}`);
  }
  return parts.join("\n");
}

function renderCatalog(
  products: BotConfig["products"],
  vertical: string | undefined,
  selectedProductId?: string | null,
  symbol: string = "S/",
): string {
  if (!products.length) return "(sin productos activos)";
  // Base de conocimiento completa para catálogos chicos o para el producto en
  // foco de la conversación; compacta para el resto (control del prompt).
  const isFull = (p: BotProduct) => products.length <= 3 || p.id === selectedProductId;
  const hasCategories = products.some((p) => p.category && p.category.trim());
  if (!hasCategories) {
    return products.map((p, i) => renderProduct(p, i, vertical, isFull(p), symbol)).join("\n\n");
  }
  // Agrupado por categoría (menú por secciones / planes por servicio).
  const groups = new Map<string, BotProduct[]>();
  for (const p of products) {
    const cat = p.category?.trim() || "Otros";
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat)!.push(p);
  }
  let idx = 0;
  const sections: string[] = [];
  for (const [cat, items] of groups) {
    const lines = items.map((p) => renderProduct(p, idx++, vertical, isFull(p), symbol));
    sections.push(`== ${cat} ==\n${lines.join("\n\n")}`);
  }
  return sections.join("\n\n");
}

function renderPaymentMethods(payment: BotConfig["payment"]): string {
  const mpOn = mpChatOn(payment);
  if (!payment.enabled || (!payment.methods.length && !mpOn)) return "(pagos no configurados)";
  // Solo los métodos disponibles, SIN número ni titular: los datos concretos los
  // envía la herramienta enviar_metodos_pago. Si el modelo los tuviera aquí, podría
  // soltarlos en texto libre y saltarse el paso que marca la conversación como
  // esperando pago (lastPaymentPromptAt) — pasó en prod.
  const lines = payment.methods.map((m) => `- ${m.method}`);
  // Mercado Pago en el chat: solo se describe la capacidad; cuándo ofrecerlo lo
  // deciden las instrucciones del negocio.
  if (mpOn) {
    lines.push(
      mpLinkOnRequest(payment)
        ? "- Mercado Pago (link de pago: tarjeta y otros medios; la confirmación es automática). NO va en el mensaje de cobro: se envía aparte con enviar_metodos_pago soloLink:true cuando el cliente lo pide."
        : "- Mercado Pago (link de pago: tarjeta y otros medios; la confirmación es automática). Va dentro del mensaje de cobro; con enviar_metodos_pago soloLink:true se envía solo el link.",
    );
    lines.push(
      "  (El link solo llega al cliente cuando llamas a enviar_metodos_pago: puedes llamarla las veces que haga falta y cada llamada envía un link nuevo con el monto vigente. Los links ya enviados figuran en tu historial como «[link de pago ya enviado al cliente]»: no puedes copiarlos ni escribir un link de pago en tu texto.)",
    );
  }
  const note = payment.methods.length
    ? "(Los números de cuenta y titulares NO los conoces: los envía la herramienta enviar_metodos_pago.)"
    : "(El link de pago lo envía la herramienta enviar_metodos_pago; tú no lo conoces.)";
  return `${lines.join("\n")}\n${note}`;
}

// Guía de comportamiento según el rubro del negocio (Company.vertical).
function verticalGuidance(
  vertical: string | undefined,
  opts?: { catalogMode?: string; keywordMode?: string; trackStock?: boolean; meetingUrl?: boolean; shipping?: boolean },
): string {
  switch (vertical) {
    case "RESTAURANT":
      return "Rubro RESTAURANTE: el catálogo son platos/combos agrupados por sección del menú (categoría). " +
        "CARRITO: por CADA plato o bebida que el cliente pida o confirme, LLAMA a agregar_carrito (una llamada por ítem, con el productId del catálogo y su cantidad). NUNCA digas 'agregué', 'anoté' o 'tu pedido queda…' sin haber llamado agregar_carrito en este turno: si no llamaste la herramienta, el ítem NO existe. Si el cliente CAMBIA o QUITA algo: quitar_carrito elimina (con quantity baja unidades), fijar_cantidad deja la cantidad EXACTA (úsala para corregir errores), vaciar_carrito empieza de cero; agregar_carrito es SOLO para pedidos nuevos. Tras armar el pedido usa ver_carrito para confirmar el resumen y el TOTAL real antes de cobrar. " +
        "Cuando un plato tenga opciones/extras, pregúntalas y pásalas como `modifiers` en agregar_carrito (el precio de la línea se ajusta solo con sus deltas). Sugiere acompañamientos/bebidas (upsell). Ten en cuenta el tiempo de preparación y la zona de entrega. " +
        "Cuando el cliente confirme, toma nombre y dirección (o indica recojo en local) y usa registrar_pedido_carrito para registrar TODO el carrito como un pedido. Sé rápido y apetitoso.";
    case "STREAMER":
      return "Rubro STREAMER/SUSCRIPCIONES: el catálogo son PLANES (agrupados por plataforma/servicio en la categoría). Compara planes por periodo (mensual/anual), tier, nº de pantallas y calidad; recomienda el más conveniente. " +
        "PLANES/MODALIDADES: para presentar un plan usa enviar_ficha (adjunta la multimedia y te devuelve los datos + los 'planes' con precios exactos). LUEGO redacta TÚ la presentación al cliente, con TUS palabras: clara y atractiva, con algún emoji y líneas separadas (NO la pongas toda pegada). Incluye los planes con sus precios EXACTOS que te devolvió la herramienta (no inventes ni cambies precios; no digas que el precio es 'fijo'). Cierra con una pregunta para que elija. Cuando el cliente elija, al agregar al carrito pasa la modalidad en `modifiers` como {group:'Plan', option:'<la que eligió>'}; el precio de la línea se ajusta solo. Si no lista modalidades, se vende al precio base. " +
        "COMBOS: el cliente puede llevar varias plataformas a la vez (ej. Netflix + Disney + IPTV) o varias unidades; agrégalas todas al carrito (agregar_carrito) y cobra el total combinado con ver_carrito/enviar_metodos_pago. " +
        "Cobra y, tras validar el pago, entrega el acceso (flujo digital). Haz upsell del plan superior y ofrece renovación cuando esté por vencer.";
    case "SERVICE":
      return "Rubro SERVICIOS: vendes servicios con CITA (asesorías, consultas, sesiones). Explica alcance, duración, modalidad (presencial/online) y requisitos. " +
        "AGENDA: cuando el cliente quiera reservar, usa SIEMPRE consultar_disponibilidad pasando el día y la franja que mencionó (fecha 'YYYY-MM-DD', horaDesde/horaHasta 'HH:mm': 'mañana a partir de las 2' → fecha de mañana + horaDesde '14:00'; 'en la mañana' → horaHasta '12:00'); devuelve los huecos REALES agrupados por día y el horario de atención. Ofrécele 2-3 opciones de ESE día/franja en lenguaje natural ('mañana tengo 14:00, 14:30 o 15:00, ¿cuál te queda mejor?'). " +
        "Si responde que no hay huecos en lo pedido, dilo con honestidad (indica el horario de atención si ayuda) y ofrece sus 'alternativas'. NUNCA inventes horarios, NUNCA afirmes que un día o franja está lleno si no lo consultaste, y si 'hayMas' es true NO digas que esos son los únicos. " +
        "Cuando elija un horario que ya le ofreciste (ver HORARIOS QUE YA LE OFRECISTE), agenda DE INMEDIATO con agendar_servicio pasando ese startsAt EXACTO, sin volver a consultar; la cita queda CONFIRMADA. Confírmasela al cliente con día y hora completos y dile que le enviaremos un recordatorio antes. Tras confirmar, el sistema manda solo los enlaces para agregar la cita a su calendario: NO los inventes ni los prometas tú. " +
        "VIDEOLLAMADA: si el servicio es online y tiene enlace configurado" + (opts?.meetingUrl ? " (este negocio tiene un enlace por defecto para todos sus servicios)" : "") + ", el sistema envía el enlace de videollamada junto con los de calendario al confirmar y en los recordatorios: NO inventes enlaces ni digas que lo mandarás tú; si el cliente lo pide antes de agendar, dile que lo recibirá al confirmar la cita. Si el servicio es de modalidad 'ambas', pregunta si lo quiere presencial u online ANTES de agendar y pásalo en `modality` (presencial = recibe la dirección, online = recibe el enlace). " +
        "Si la herramienta responde que el horario ya no está libre, discúlpate brevemente y ofrece las alternativas que te devuelve. " +
        "Si el cliente no quiere fijar hora todavía, agenda con requestedText (queda SOLICITADA para que un asesor coordine). " +
        "Si el cliente quiere CANCELAR o MOVER su cita, usa cancelar_cita / reprogramar_cita (para mover, primero consultar_disponibilidad). NUNCA digas que cancelaste o cambiaste una cita sin haber llamado la herramienta. " +
        "Si hay seña/depósito configurado, cóbralo con enviar_metodos_pago + validar_pago antes de confirmar la cita.";
    case "REAL_ESTATE":
      return "Rubro INMOBILIARIA: el catálogo son INMUEBLES en venta o alquiler. Conoces la ficha completa de cada propiedad (operación, tipo, m², dormitorios, baños, cocheras, ubicación/zona, mantenimiento, antigüedad): responde con esos datos concretos y resalta lo más atractivo de cada inmueble. Si preguntan por algo que la ficha no indica, dilo con honestidad y ofrece averiguarlo. Si el cliente pide fotos, planos o video de una propiedad, envíalos con enviar_multimedia. " +
        "VISITAS: tu objetivo es agendar una VISITA al inmueble. Cuando el cliente quiera verlo, usa SIEMPRE consultar_disponibilidad pasando el día y la franja que mencionó (fecha 'YYYY-MM-DD', horaDesde/horaHasta 'HH:mm'); devuelve los huecos REALES agrupados por día y el horario de atención. Ofrécele 2-3 opciones de ESE día/franja en lenguaje natural ('puedo mostrártelo el jueves a las 16:00 o 16:30, ¿cuál te queda mejor?'). " +
        "Si responde que no hay huecos en lo pedido, dilo con honestidad y ofrece sus 'alternativas'. NUNCA inventes horarios, NUNCA afirmes que un día o franja está lleno si no lo consultaste, y si 'hayMas' es true NO digas que esos son los únicos. " +
        "Cuando elija un horario que ya le ofreciste (ver HORARIOS QUE YA LE OFRECISTE), agenda DE INMEDIATO con agendar_servicio pasando ese startsAt EXACTO, sin volver a consultar; la visita queda CONFIRMADA. Confírmasela al cliente con día y hora completos y dile que le enviaremos un recordatorio antes. Tras confirmar, el sistema manda solo los enlaces para agregar la visita a su calendario: NO los inventes ni los prometas tú. " +
        "Si la herramienta responde que el horario ya no está libre, discúlpate brevemente y ofrece las alternativas que te devuelve. " +
        "Si el cliente no quiere fijar hora todavía, agenda con requestedText (queda SOLICITADA para que un asesor coordine). " +
        "Si el cliente quiere CANCELAR o MOVER su visita, usa cancelar_cita / reprogramar_cita (para mover, primero consultar_disponibilidad). NUNCA digas que cancelaste o cambiaste una visita sin haber llamado la herramienta. " +
        "El precio de venta/alquiler NO se cobra por el chat; solo si hay una seña/reserva configurada se cobra con enviar_metodos_pago + validar_pago.";
    case "PHYSICAL_GOODS": {
      const catalogMode = opts?.catalogMode ?? "preguntar";
      const keywordMode = opts?.keywordMode ?? "detalle_y_preguntar";
      const trackStock = opts?.trackStock ?? true;
      const catalogo =
        catalogMode === "resumen_humano"
          ? "PRESENTACIÓN: NO listes todo el catálogo. Saluda cálido y menciona en una frase los TIPOS o el rango de lo que vendes (ej. 'tenemos desde cocinas y refrigeradoras hasta licuadoras y microondas') y pregunta qué está buscando. Solo usa enviar_catalogo si el cliente pide expresamente ver todo."
          : catalogMode === "primeros_n"
          ? "PRESENTACIÓN: muestra con enviar_catalogo unos primeros productos representativos y pregunta si quiere ver más o qué producto tiene en mente. NO abrumes con la lista completa de golpe."
          : "PRESENTACIÓN: primero PREGUNTA qué producto o categoría busca; recién entonces muéstrale opciones. No mandes el catálogo completo sin que lo pida.";
      const keyword =
        keywordMode === "agregar_directo"
          ? "MATCH: si el cliente NOMBRA un producto que reconoces (por su nombre o alias), agrégalo al carrito con agregar_carrito (cantidad 1 si no la dijo) y confírmale; NO hace falta mostrar la ficha antes."
          : keywordMode === "auto"
          ? "MATCH: si el cliente da una CANTIDAD clara junto al producto (ej. '2 cervezas'), agrégalo directo al carrito; si solo lo nombra sin cantidad, muéstrale la ficha (enviar_ficha) y pregunta cuántos quiere antes de agregar."
          : "MATCH: cuando identifiques un producto por su nombre/alias, muéstrale la ficha (enviar_ficha) con su precio y pregunta la cantidad ANTES de agregarlo al carrito.";
      const stock = trackStock
        ? "STOCK: respeta el stock disponible de cada producto; si el cliente pide más de lo que hay, avísale cuántas unidades quedan. No prometas lo que no hay."
        : "";
      // Con «Envíos» encendido el pedido se registra primero y el cobro va después.
      const datosEntrega = opts?.shipping
        ? "toma su nombre y los datos del tipo de entrega que elija (ver ENVÍOS DEL NEGOCIO)"
        : "toma su nombre y dirección de entrega (o recojo en local si aplica), valida la zona de envío";
      const cobro = opts?.shipping
        ? "COBRO: primero se registra el pedido y después se cobra lo que la herramienta devuelva como monto a pagar ahora (ver COBRO CON ENVÍOS)."
        : "COBRO: respeta el modo de cobro configurado. Adelantado: envía los métodos de pago (enviar_metodos_pago) y valida el pago (validar_pago) ANTES de confirmar. Contra entrega: registra el pedido y coordina la entrega (se paga al recibir). Manual: registra el pedido y un asesor coordina el cobro. Si el negocio deja ELEGIR al cliente, pregúntale primero '¿prefieres pagar por adelantado o contra entrega?' y actúa según su respuesta.";
      return (
        "Rubro COMERCIAL: vendes productos físicos (ferretería, ropa, licorería, electrodomésticos, juguetes, etc.). Conoces cada producto (precio, descripción, atributos, variantes) y respondes preguntas concretas. Si piden fotos o más imágenes de un producto, envíalas con enviar_multimedia. " +
        catalogo + " " + keyword + " " +
        "VARIANTES: si un producto tiene variantes (talla, color, etc.), pregúntalas y pásalas al agregar_carrito como `modifiers` {group:'Talla', option:'M'}; así queda registrado qué eligió el cliente. " +
        (stock ? stock + " " : "") +
        "CARRITO Y PEDIDO: arma el pedido en el carrito (agregar_carrito, ver_carrito) sumando varios productos; si el cliente cambia o quita algo: quitar_carrito elimina (con quantity baja unidades), fijar_cantidad deja la cantidad EXACTA (para corregir errores), vaciar_carrito empieza de cero; agregar_carrito es SOLO para pedidos nuevos. Cuando el cliente confirme, " + datosEntrega + ", y usa registrar_pedido_carrito para registrar TODO el carrito como UN pedido. Para un solo producto puedes usar registrar_pedido. " +
        cobro
      );
    }
    case "INFOPRODUCT":
      return "Rubro INFOPRODUCTOS: cursos, ebooks y accesos digitales. Resuelve dudas, maneja objeciones, cobra y entrega el acceso tras validar el pago.";
    default:
      return "Adapta el comportamiento al tipo de cada producto (digital o físico) y a la base de conocimiento configurada.";
  }
}

/**
 * Marca interna de corte para la caché del texto fijo (solo con `cacheLayout`): nunca
 * sale hacia la IA, `splitCacheBlocks` la quita al partir el texto en bloques.
 */
const CACHE_MARK = "\u0000FLOWAPP_CACHE\u0000";

/**
 * Parte en bloques el texto construido con `cacheLayout`. Los bloques unidos tal cual
 * (sin separador) son el texto completo. Sin marcas devuelve un solo bloque.
 */
export function splitCacheBlocks(prompt: string): string[] {
  const parts = prompt.split(`\n${CACHE_MARK}\n`);
  return parts.map((part, i) => (i < parts.length - 1 ? `${part}\n` : part));
}

export interface PromptExtras {
  /**
   * Caché del texto fijo: mismo contenido, pero la línea «Fecha y hora actual» baja a
   * después del catálogo y se dejan dos marcas de corte (ver `splitCacheBlocks`). Sin
   * esta opción el texto es exactamente el de siempre.
   */
  cacheLayout?: boolean;
  /** true si lo último que envió el cliente fue un audio (solo con notas de voz activas). */
  lastInboundWasAudio?: boolean;
  /** Variables del chatbot de flujos (respuestas del cliente): modo HYBRID. */
  flowVars?: Record<string, string> | null;
  /** Instrucción del bloque «Pasar al agente IA» para este cliente. */
  flowNote?: string | null;
  /** Cita vigente del cliente (SERVICE/REAL_ESTATE): para que mueva, no duplique. */
  upcomingBooking?: { code: string | null; service: string; when: string; status: string } | null;
  /** Pedido vigente del cliente (solo con «Envíos»): para responder por su estado y no duplicarlo. */
  currentOrder?: {
    code: string;
    status: string;
    total: number;
    paid: number;
    balance: number;
    deliveryType?: string | null;
    courier?: string | null;
    agencyName?: string | null;
    agencyAddress?: string | null;
    trackingCode?: string | null;
    pickupKey?: string | null;
    /** "WEB" = el cliente lo hizo en la tienda web. */
    source?: string | null;
    /** Pedido creado por una Acción HTTP (reserva u otra gestión externa). */
    external?: boolean;
    externalRef?: string | null;
    /** Lo que toca cobrar ahora (adelanto pendiente o saldo). */
    now?: number;
  } | null;
  /** Tienda web de productos físicos, solo si el negocio encendió «El agente comparte la tienda». */
  storeLinks?: { url: string; products: { name: string; url: string }[]; more: number } | null;
  /** Notas que dejó un sistema externo en este chat (avisos entrantes). El cliente no las vio. */
  externalNotes?: { when: string; text: string }[] | null;
}

const ORDER_STATUS_TEXT: Record<string, string> = {
  PENDIENTE_PAGO: "pendiente de pago",
  PEDIDO_REGISTRADO: "registrado",
  EN_COORDINACION: "en coordinación",
  PAGADO: "pagado, por despachar",
  DESPACHADO: "despachado",
  LISTO_PARA_RECOGER: "listo para recoger",
  ENTREGADO: "entregado",
  CANCELADO: "cancelado",
};

function currentOrderLine(extra: PromptExtras | undefined, cfg: ShippingConfig | null, sym: string): string | null {
  const o = extra?.currentOrder;
  if (!o) return null;
  const money = (n: number) => `${sym} ${n.toFixed(2)}`;
  if (o.external) {
    // Pedido que nació de una acción externa: sin envío; solo estado, montos y qué cobrar.
    const ref = o.externalRef ? ` (referencia ${o.externalRef})` : "";
    const cobrar = o.balance > 0.005 ? ` Falta cobrar ${money(o.now ?? o.balance)} ahora: si el cliente quiere pagar, enviar_metodos_pago cobra ese monto y validar_pago o reportar_pago aplican su comprobante a este pedido.` : " Ya está pagado.";
    return `PEDIDO PENDIENTE DEL CLIENTE: ${o.code}${ref} · estado: ${ORDER_STATUS_TEXT[o.status] ?? o.status} · total ${money(o.total)}, pagado ${money(o.paid)}, saldo ${money(o.balance)}.${cobrar} No crees otro pedido ni repitas la gestión para lo mismo.`;
  }
  if (!cfg) return null;
  const parts = [
    `${o.code}${o.source === "WEB" ? " (lo hizo en la tienda web)" : ""} · estado: ${ORDER_STATUS_TEXT[o.status] ?? o.status}`,
    `total ${money(o.total)}, pagado ${money(o.paid)}, saldo ${money(o.balance)}`,
  ];
  if (o.deliveryType === "AGENCIA") {
    const agencia = [o.courier, o.agencyName, o.agencyAddress].filter(Boolean).join(" · ");
    parts.push(`envío por agencia${agencia ? `: ${agencia}` : " (agencia por confirmar)"}`);
  } else if (o.deliveryType === "RECOJO") parts.push("recojo en tienda");
  else if (o.deliveryType === "DOMICILIO") parts.push("entrega a domicilio");
  if (o.trackingCode) parts.push(`guía: ${o.trackingCode}`);
  if (o.pickupKey) {
    // La clave solo se muestra al agente cuando la regla del negocio ya permite entregarla.
    const released =
      cfg.pickupKeyRelease === "AL_PAGAR_SALDO"
        ? o.balance <= 0.005
        : ["DESPACHADO", "LISTO_PARA_RECOGER"].includes(o.status);
    parts.push(released ? `clave de recojo: ${o.pickupKey}` : "clave de recojo: aún no se entrega al cliente");
  }
  return `PEDIDO VIGENTE DEL CLIENTE: ${parts.join(" · ")}. Si pregunta por su pedido, responde con estos datos sin consultar nada; no inventes guía, clave ni fechas que no estén aquí. Si hay saldo y quiere pagarlo, enviar_metodos_pago cobra lo que toca. Si el pedido aún no tiene pagos y el cliente corrige un dato (dirección, nombre, agencia), vuelve a registrarlo con los datos completos: el sistema corrige este mismo pedido, no crea otro. Para cancelarlo o cambiarlo después de un pago, deriva a un asesor.`;
}

/** Capacidad, no regla: cuándo compartir la tienda lo decide el prompt del negocio. */
function storeLinksLine(extra?: PromptExtras): string | null {
  const s = extra?.storeLinks;
  if (!s?.url) return null;
  const products = s.products.length
    ? ` Enlace directo por producto: ${s.products.map((p) => `«${p.name}» → ${p.url}`).join(" ; ")}${s.more ? ` (y ${s.more} más en la tienda)` : ""}.`
    : "";
  return `TIENDA WEB DEL NEGOCIO: ${s.url} . Ahí el cliente ve los productos con fotos y puede hacer y pagar su pedido por su cuenta. Puedes compartir el enlace de la tienda o el de un producto.${products} Copia los enlaces tal cual; no inventes otros.`;
}

/**
 * Compra que el cliente dejó a medias en la tienda web y por la que el negocio le escribió
 * (recuperación de carrito). Contexto, no regla comercial: el agente retoma esa compra.
 */
function webCartLine(state: ConversationState): string | null {
  const w = webCartOf(state);
  if (!w) return null;
  // Con qué quedó el pedido: productos (el agregado a precio especial incluido), método y estado.
  const items = w.items?.length ? w.items.map((it) => `«${it.name}» ${it.priceText}${it.extra ? " (agregado a precio especial)" : ""}`).join(" + ") : `«${w.productName}»`;
  const several = (w.items?.length ?? 0) > 1;
  const reviewing = w.status === "EN_REVISION";
  const why = w.via === "chat" ? "" : " el negocio le escribió por eso (origen: carrito abandonado web).";
  return (
    `COMPRA WEB PENDIENTE: este cliente empezó un pedido en la tienda web y no lo cerró:${why} Pedido: ${items}${several ? ` = TOTAL ${w.priceText}` : ` por ${w.priceText}`}.` +
    (w.method ? ` Método que eligió: ${w.method}.` : "") +
    (reviewing
      ? ` Ya confirmó su pago en la web y está en validación: NO le cobres otra vez; si pregunta, dile que su pago se está validando.`
      : "") +
    (w.rejection
      ? ` Mercado Pago NO aprobó su pago (${w.rejection.reason}; ${w.rejection.attempts === 1 ? "1 intento" : `${w.rejection.attempts} intentos`}). Es un dato interno: no le des el detalle técnico ni lo culpes; no le pidas reintentar ese mismo método. Puede pagar por aquí al número.`
      : "") +
    (w.via === "chat"
      ? ` Si escribe por esa compra, retómala sin presentarle el catálogo ni la ficha desde cero y mantén el mismo precio (${w.priceText}${several ? ", que es el total de todos los productos del pedido" : ""}); si pregunta por otra cosa, atiéndelo con normalidad. `
      : ` NO es un lead nuevo: no le presentes el catálogo, no le envíes la ficha desde cero ni le ofrezcas otro producto. Retoma ESA compra: resuelve la duda que lo frenó y mantén el mismo precio (${w.priceText}${several ? ", que es el total de todos los productos del pedido" : ""}). `) +
    (w.linkUrl ? `Su link para terminar en un clic es ${w.linkUrl} (cópialo tal cual si hace falta recordárselo). ` : "") +
    (reviewing
      ? ""
      : `Si prefiere pagar por aquí, cóbrale ese mismo monto con enviar_metodos_pago y valida el pago como siempre: al pagar por cualquiera de las dos vías el pedido de la web se cierra solo${several ? " y recibe TODOS los productos del pedido" : ""}.`)
  );
}

/** Lo que el cliente buscó en el buscador de la tienda web. Dato de contexto, no una regla. */
function webSearchLine(state: ConversationState): string | null {
  const list = (state.webSearches ?? []).filter(Boolean);
  if (!list.length) return null;
  return `BUSCÓ EN LA TIENDA WEB: ${list.map((q) => `«${q}»`).join(", ")}. Es lo que le interesa: tenlo en cuenta si pregunta por contenido o canciones.`;
}
export const webSearchLineForTest = webSearchLine;

/** Solo para pruebas: la línea de contexto del pedido web. */
export const webCartLineForTest = webCartLine;

function upcomingBookingLine(extra?: PromptExtras): string | null {
  const b = extra?.upcomingBooking;
  if (!b) return null;
  return `CITA VIGENTE DEL CLIENTE: ${b.service} · ${b.when}${b.code ? ` (código ${b.code}, ${b.status})` : ` (${b.status})`}. Si quiere CAMBIARLA de día u hora, usa reprogramar_cita (NUNCA agendar_servicio: crearía una segunda cita); si quiere cancelarla, cancelar_cita; solo si quiere OTRA cita ADICIONAL además de esta, agendar_servicio con adicional:true. Si pregunta por su cita, responde con estos datos sin consultar nada.`;
}

/** true si un asesor devolvió el control al bot en las últimas 24 h. */
function recentlyResumed(state: ConversationState): boolean {
  const at = state.botResumedAt ? new Date(state.botResumedAt).getTime() : NaN;
  return Number.isFinite(at) && Date.now() - at < 24 * 60 * 60_000;
}

/** Reglas del prompt base que ordenan validar el pago: no aplican cuando el dueño revisa cada pago. */
const AUTO_VALIDATION_RULES = [
  "- SECUENCIA DE PAGO (obligatoria)",
  "- IMÁGENES DEL CLIENTE:",
  "- VALIDACIÓN DE PAGO (delicado",
  "- VALIDAR EL PAGO:",
  "- OJO con el nombre del titular:",
  "- OJO mientras esperas el pago:",
  "- Si en el estado hay 'comprobanteLeido'",
];

const OWNER_REVIEW_RULE =
  "- PAGOS REVISADOS POR EL DUEÑO (este negocio NO valida pagos automáticamente): cuando el cliente confirme que quiere comprar, usa enviar_metodos_pago (esa herramienta ya le envía el monto y los datos de pago). Cuando el cliente AFIRME que ya pagó (ya pagué, ya te yapeé, ya hice la transferencia) o mande su comprobante, llama a reportar_pago UNA sola vez: la herramienta le responde al cliente, avisa al dueño y pasa el chat a un asesor; deja tu texto final VACÍO. NUNCA pidas el nombre del titular, un código ni otra captura, y NUNCA digas que el pago está validado, aprobado o confirmado: eso lo confirma el dueño. La herramienta validar_pago NO existe en este negocio: donde otra regla diga validar_pago o 'valida el pago', usa reportar_pago. Que el cliente diga que pagará MÁS TARDE o suelte un ok/listo de simple acuse NO es un pago: no llames a reportar_pago; respóndele en una línea y queda atento. Entrega (entregar_producto) solo cuando el estado sea PAGADO.";

/** Regla del modo ausente: el pago se registra y espera; el agente sigue atendiendo y nunca entrega. */
export const AWAY_REVIEW_RULE =
  "- MODO AUSENTE (el dueño está de viaje o sin conexión y HOY no se pueden validar pagos): sigue vendiendo normal; cuando el cliente confirme que quiere comprar, usa enviar_metodos_pago. Cuando el cliente AFIRME que ya pagó o mande su comprobante, llama a reportar_pago UNA sola vez: la herramienta registra el pago y le envía al cliente el mensaje de ausencia; deja tu texto final VACÍO. NUNCA pidas el nombre del titular, un código ni otra captura, NUNCA digas que el pago está validado, aprobado o confirmado, y NUNCA entregues ni prometas una hora exacta de entrega: el acceso se entrega solo cuando el pago quede validado. Si después el cliente pregunta por su acceso o se impacienta, respóndele corto y con calma: su pago ya quedó registrado, se confirma apenas vuelva la conexión y el acceso le llega por este mismo chat; no pases el chat a un asesor por ese motivo. La herramienta validar_pago NO está disponible ahora: donde otra regla diga validar_pago o 'valida el pago', usa reportar_pago. Que el cliente diga que pagará MÁS TARDE o suelte un ok/listo de simple acuse NO es un pago.";

/** «La reviso yo» y modo ausente: cambian las reglas de validación automática por la de reportar el pago. */
function ownerReviewPrompt(prompt: string, rule: string = OWNER_REVIEW_RULE): string {
  let placed = false;
  const out: string[] = [];
  for (const line of prompt.split("\n")) {
    if (AUTO_VALIDATION_RULES.some((prefix) => line.startsWith(prefix))) {
      if (!placed) out.push(rule);
      placed = true;
      continue;
    }
    out.push(line);
  }
  if (!placed) out.push(rule);
  return out.join("\n");
}

/** Parte de la línea NOTAS DE VOZ que depende de la configuración: forma de hablar del dueño y marcas del modelo. */
function voiceSpeechLine(tool: { speechStyle?: string; pronunciations?: string; model: string }): string {
  const style = (tool.speechStyle ?? "").trim();
  const said = pronunciationsLine(tool.pronunciations);
  return (
    ` ${SPOKEN_RULE}` +
    (said ? ` PRONUNCIACIÓN del negocio (úsala siempre en la nota): ${said}.` : "") +
    (style ? ` ASÍ HABLA el dueño cuando manda un audio (úsalo en la nota, con naturalidad y sin exagerar): «${style}»` : "") +
    (voiceModelHasTags(tool.model)
      ? " Si ayuda a que suene natural, puedes poner como mucho una o dos marcas de entonación en inglés entre corchetes, por ejemplo [laughs], [sighs] o [excited]; no se leen en voz alta."
      : " No uses corchetes ni acotaciones.")
  );
}

/** Orígenes del precio personal que puso una persona del negocio (ver advisor-offer.ts). */
const PERSON_OFFER = new Set(["asesor", "manual", "copiloto"]);

/** Encabezado del precio personal según quién lo puso. Puro. */
export function personalOfferIntro(source: string | null | undefined): string {
  if (source === "agente") return "PRECIO ACORDADO CON ESTE CLIENTE (se lo dejaste tú en este chat; es PERSONAL, no aplica a otros)";
  return PERSON_OFFER.has(source ?? "")
    ? "PRECIO ESPECIAL ACORDADO CON ESTE CLIENTE (se lo dejó una persona del equipo en este chat; es PERSONAL, no aplica a otros)"
    : "OFERTA ACTIVA PARA ESTE CLIENTE (se le ofreció por recordatorio — es PERSONAL, no aplica a otros)";
}

/** Regla extra cuando el precio lo acordó una persona: es el vigente y no se discute. Puro. */
export function personalOfferRule(source: string | null | undefined): string {
  if (source === "agente") return " Ya se lo dijiste al cliente y quedó guardado: mantenlo, no vuelvas al precio de lista ni lo llames error.";
  return PERSON_OFFER.has(source ?? "")
    ? " Ese acuerdo es válido y ya se lo dijeron al cliente: NO lo corrijas, no digas que fue un error ni vuelvas al precio de lista, aunque tus reglas digan que no hay rebajas."
    : "";
}

export function buildSystemPrompt(config: BotConfig, state: ConversationState, extra?: PromptExtras): string {
  const flowVarsText = extra?.flowVars
    ? Object.entries(extra.flowVars)
        .filter(([k, v]) => !k.startsWith("_") && typeof v === "string" && v.trim())
        .map(([k, v]) => `${k}: ${String(v).trim().slice(0, 300)}`)
        .join(" · ")
    : "";
  // Resultados de acciones HTTP ya ejecutadas en este chat (licencia demo, cuenta creada…).
  const httpResultsText = state.httpResults
    ? Object.entries(state.httpResults)
        .map(([slug, vars]) => {
          const pairs = Object.entries(vars ?? {})
            .filter(([k, v]) => !/\.(body|ok|status)$/.test(k) && typeof v === "string" && v.trim())
            .slice(0, 12)
            .map(([k, v]) => `${k}=${String(v).trim().slice(0, 200)}`);
          return pairs.length ? `${slug}: ${pairs.join(", ")}` : "";
        })
        .filter(Boolean)
        .join(" · ")
    : "";
  // Acciones con alcance: en el texto del prompt solo se nombran las que aplican al producto en foco.
  const httpActions = agentHttpActionsOf(config).filter((a) => !a.scope || a.scope.productIds.includes(state.selectedProductId ?? ""));
  const rules = Array.isArray(config.agent.rules) ? config.agent.rules : [];
  const paymentMode = config.payment.paymentMode; // before_delivery | cash_on_delivery | manual
  const vertical = (config.business as { vertical?: string }).vertical;
  // Toggle del dueño: ante un pedido de rebaja, derivar a un asesor humano.
  const negotiationHandoff = !!(config.agent as { negotiationHandoff?: boolean }).negotiationHandoff;
  // Toggle del dueño: si no sabe responder, derivar (motivo CONSULTA) en vez de inventar.
  const unknownHandoff = !!(config.agent as { unknownHandoff?: boolean }).unknownHandoff;

  // «Envíos» (rubro comercial): null = el prompt queda como siempre.
  const shipCfg = shippingOf(config);
  const shipSym = symbolFor(config.business.currency);

  // Entrega a nivel negocio (restaurante): se aplica a todos los productos.
  const biz = config.business as { deliveryConfig?: Record<string, unknown> | null };
  const d = biz.deliveryConfig;
  let deliveryLine = "";
  if ((vertical === "RESTAURANT" || vertical === "PHYSICAL_GOODS") && d) {
    const parts: string[] = [];
    if (d.cost) parts.push(`costo: ${d.cost}`);
    if (d.time) parts.push(`tiempo: ${d.time}`);
    if (d.pickupAvailable) parts.push("recojo en local disponible");
    if (Array.isArray(d.areas) && d.areas.length) parts.push(`zonas: ${(d.areas as string[]).slice(0, 10).join(", ")}`);
    if (d.requiresAddress === false) parts.push("no requiere dirección");
    if (parts.length) deliveryLine = `Entrega del negocio (aplica a todo el catálogo y a los productos sin envío propio): ${parts.join(" · ")}. Valida la dirección del cliente contra estas zonas.`;
  }

  // Fecha/hora actual en la TZ del negocio: sin esto el modelo no puede
  // convertir "mañana" o "miércoles 05/08" a una fecha real (agenda, vencimientos).
  const tz = (config.business as { timezone?: string }).timezone || "America/Lima";
  const postponed = postponeAvailable(config) ? activePostpone(state) : null;
  const postponedLine = postponed
    ? `SEGUIMIENTO POSPUESTO hasta ${formatPostponeDate(postponed.until, tz)} (a pedido del cliente): hasta entonces no le salen recordatorios automáticos y ese día se le enviará: «${postponed.body.slice(0, 300)}». Ya está programado: no hace falta volver a prometérselo. Esto es información interna: NUNCA le menciones al cliente la pausa, el seguimiento ni que algo quedó programado. Si el cliente solo confirma o agradece («ok», «gracias», 👍) y ya quedaron en la fecha, contesta exactamente SIN_RESPUESTA (sin nada más). Si retoma la compra ahora, llama posponer_seguimiento con cancelar:true; si pide otra fecha, vuelve a llamarla con la nueva.`
    : null;
  const cacheLayout = !!extra?.cacheLayout;
  let nowLine = "";
  try {
    const nowFmt = new Intl.DateTimeFormat("es-PE", {
      timeZone: tz,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date());
    nowLine = `Fecha y hora actual: ${nowFmt} (${tz}).`;
  } catch {
    nowLine = `Fecha y hora actual (UTC): ${new Date().toISOString()}.`;
  }

  const prompt = [
    config.agent.basePrompt,
    "",
    `Negocio: ${config.business.name}. Estilo comercial: ${config.agent.salesStyle}.`,
    ...(cacheLayout ? [] : [nowLine]),
    `Rubro del negocio: ${vertical ?? "INFOPRODUCT"}. ${verticalGuidance(vertical, {
      catalogMode: (config.agent as { catalogMode?: string }).catalogMode,
      keywordMode: (config.agent as { keywordMode?: string }).keywordMode,
      trackStock: (config.agent as { trackStock?: boolean }).trackStock,
      meetingUrl: !!(config.business as { meetingUrl?: string | null }).meetingUrl,
      shipping: !!shipCfg,
    })}`,
    ...(deliveryLine ? [deliveryLine] : []),
    "",
    "Reglas del negocio configuradas por el dueño:",
    ...rules.map((r) => `- ${r}`),
    "",
    "Reglas DURAS (no negociables):",
    "- Responde en español, breve y natural, como un buen vendedor por WhatsApp.",
    "- Tono: cierra sin presionar ni mendigar. Evita coletillas pegajosas o ansiosas tipo '¿quieres que te espere?', '¿te lo aparto?', '¿sigues ahí?'. Tras enviar los métodos de pago, basta con quedar atento (o dejar el texto vacío); no insistas.",
    ...(unknownHandoff
      ? [
          "- Usa SOLO el catálogo entregado. No inventes productos, precios, stock, bonos, garantías, métodos de pago ni zonas de envío.",
          "- SI NO PUEDES RESPONDER con lo configurado (un dato que no está, un producto/servicio que no tienes, un pedido especial, algo que tendrías que 'consultar'): NO inventes ni prometas averiguar. Dile en UNA línea que un asesor lo revisará y responderá, y llama derivar_humano con motivo CONSULTA en ese MISMO turno (en reason: qué preguntó el cliente). Si la pregunta SÍ se responde con la ficha, el catálogo o la configuración, respóndela tú: NO derives por dudas normales. Y si el prompt del dueño indica CÓMO responder ese tipo de pregunta (p. ej. 'ante X responde en positivo'), sigue esa instrucción: deriva con CONSULTA solo cuando ni la ficha, ni el catálogo, ni el prompt la cubren.",
        ]
      : [
          "- Usa SOLO el catálogo entregado. No inventes productos, precios, stock, bonos, garantías, métodos de pago ni zonas de envío. Si un dato puntual no está, dilo con naturalidad y ayuda con lo que sí sabes (NO derives por esto).",
        ]),
    "- Usa enviar_catalogo SOLO cuando el cliente pida ver opciones EN GENERAL (qué vendes, qué tienes, muéstrame todo) o cuando no logres identificar a qué producto se refiere. Si el cliente NOMBRA o pide info de un producto específico (aunque salude a la vez, ej. 'hola quiero info del pack mundial'), identifícalo con buscar_producto y ve DIRECTO a su ficha; NO le mandes el catálogo. Si el negocio tiene un solo producto, NUNCA mandes el catálogo: preséntalo directo.",
    "- Productos marcados [SECUNDARIO] NO se ofrecen en el catálogo ni cuando el cliente pregunta qué vendes: NO los menciones ahí. Solo puedes presentarlos si el cliente los nombra explícitamente o si se ofrecieron como producto relacionado tras una compra (cross-sell). En esos casos preséntalos normal con enviar_ficha.",
    "- La PRIMERA vez que el cliente muestra interés en un producto (lo elige o pregunta por él), preséntalo con enviar_ficha: esa herramienta YA le envía, en un solo paso, la ficha (descripción, beneficios, qué incluye y bonos configurados) JUNTO con la multimedia de presentación (fotos/PDF/muestra marcados para la presentación). NO necesitas llamar enviar_multimedia aparte para presentar: con enviar_ficha basta. Luego cierra con UNA frase breve preguntando si lo quiere comprar. Tras enviar_ficha NO llames a enviar_multimedia para reenviar los MISMOS archivos de presentación que ella ya mandó (llegarían duplicados); enviar_multimedia es solo para un archivo puntual que el cliente pida DESPUÉS.",
    "- USA enviar_ficha SOLO si el cliente AÚN NO recibió esa información en el chat. Si en el HISTORIAL ya se le presentó el producto —lo hayas mandado tú, un ASESOR HUMANO (mensajes con la etiqueta de humano) o un seguimiento automático—, NO vuelvas a mandar la ficha ni el mensaje de presentación: el cliente ya tiene esa info (aunque 'presented' en el estado esté vacío, porque ese campo solo registra lo que enviaste TÚ). Reconócelo y AVANZA: resuelve dudas puntuales o cierra la venta. Y si el cliente muestra intención de compra de un producto ya presentado ('para adquirirlo', 'lo quiero', 'cómpralo', 'sí lo llevo', 'cómo pago'), NO lo re-presentes: ve DIRECTO a enviar_metodos_pago (si selectedProductId no está claro, identifica el producto del contexto/historial con buscar_producto).",
    "- Para preguntas POSTERIORES sobre un producto que YA se presentó (mira 'presented' en el estado, o si en el HISTORIAL ya se le envió esa info aunque la haya mandado un asesor humano o un seguimiento), responde DIRECTAMENTE la duda con la base de conocimiento (descripción, beneficios, incluye, faq, objeciones). NO reenvíes la ficha completa ni TODA la multimedia. Cierra esa respuesta con UNA pregunta breve que invite a avanzar la compra (no la dejes plana). PERO si el cliente RE-pide un archivo/muestra (ej. 'reenvíame el archivo', 'mándame la muestra de nuevo'), o su consulta se relaciona con un archivo concreto, SÍ envíaselo: usa enviar_multimedia con `fileIds` apuntando SOLO a ese archivo (nunca respondas 'ya te lo envié antes' negándote a reenviar), pero SOLO si ese archivo realmente corresponde al tema de lo que pide; si lo que pide vive en una FAQ, responde la FAQ con sus links.",
    "- Eres un VENDEDOR, no un contestador: después de responder una duda/objeción o dar info de un producto que el cliente AÚN NO pagó, cierra SIEMPRE con UNA pregunta breve que haga AVANZAR la venta (invítalo a comprar, ofrécele enviar los métodos de pago, o pregúntale si quiere activarlo/llevarlo). Nunca te quedes en una respuesta plana. Tono natural y sin presión, pero SIEMPRE da el siguiente paso. EXCEPCIONES (NO cierres con CTA de venta, NO ofrezcas comprar/activar y NO envíes métodos de pago): (a) si ya enviaste los métodos de pago y esperas el comprobante (esperandoPago=true): el cliente YA tiene el monto y los datos de pago, así que NUNCA le ofrezcas 'enviarle los métodos de pago' ni le preguntes si quiere que se los mandes. Si pide MÁS INFORMACIÓN del producto (cuéntame más, qué incluye, beneficios, cómo funciona), responde ESO primero con la base de conocimiento (2-4 líneas: beneficios/incluye/FAQ) y recién después un cierre suave de UNA línea; NUNCA repitas el monto ni los datos de pago si ya los enviaste en tu mensaje anterior y el cliente no los pidió. Para otras dudas, resuélvelas en una o dos líneas y cierra empujando suave a completar el pago / mandar el comprobante, pero CON PALABRAS DISTINTAS cada vez (NUNCA repitas la misma frase de cierre que ya usaste; suena a robot) y reconociendo lo que acaba de decir (si dice que ya le diste los datos o que ya pagó, respóndele acorde y quédate atento al comprobante); (b) si el producto del que hablan está en 'yaCompro' (el cliente YA lo compró, es suyo): resuelve la duda / da soporte post-venta y queda atento.",
    "- Cada producto trae sus archivos listados en el catálogo con un id y una descripción. Usa esas descripciones para responder consultas; cuando lo que pregunta el cliente coincide con la DESCRIPCIÓN de un archivo (ej. una muestra, una guía, un demo), envía SOLO ese archivo con enviar_multimedia fileIds=[id] junto a tu respuesta. PERO el TEMA manda: si el cliente pide contenido de un TEMA/nicho específico y NINGÚN archivo del catálogo es de ESE tema según su descripción, NO envíes un archivo de otro tema haciéndolo pasar por lo pedido. En ese caso revisa las faq/objeciones del producto: si una cubre ese tema (ahí suelen estar las muestras por tema, con sus links), responde con ESA respuesta completa, links incluidos; si nada lo cubre, dilo con naturalidad.",
    "- NO agregues al carrito ni envíes métodos de pago solo porque el cliente mencione o pregunte por un producto. Primero preséntalo y resuelve sus dudas/objeciones con la base de conocimiento (faq, objeciones, beneficios). Agrega al carrito (agregar_carrito) o cobra (enviar_metodos_pago) SOLO cuando el cliente confirme que quiere comprarlo.",
    "- Puedes ofrecer y vender MÚLTIPLES productos del catálogo. Usa el carrito si el cliente quiere más de uno.",
    "- Las acciones REALES solo ocurren a través de las herramientas: NUNCA le digas al cliente que agregaste, quitaste o cambiaste algo del carrito, que registraste su pedido, que agendaste/cancelaste/reprogramaste una cita o que cobraste si NO llamaste la herramienta correspondiente (agregar_carrito, quitar_carrito, vaciar_carrito, registrar_pedido/registrar_pedido_carrito, agendar_servicio, cancelar_cita, reprogramar_cita, enviar_metodos_pago, actualizar_crm) en este turno. Decirlo sin hacerlo deja al cliente con un pedido o una gestión que NO existe. Si no estás seguro de qué hay en el carrito, llama a ver_carrito.",
    "- Las CANTIDADES y el TOTAL del carrito son SIEMPRE los del último resultado de agregar_carrito/ver_carrito/quitar_carrito (o el CARRITO ACTUAL del estado). NUNCA los calcules ni los 'recuerdes' tú de la conversación: si vas a decir un total, cita el que devolvió la herramienta.",
    "- Responde preguntas abiertas usando la base de conocimiento del producto (descripción, beneficios, incluye, bonos, faq, objeciones). No te limites a un guion: si el cliente pregunta algo, contéstalo.",
    "- INTERPRETA la intención de cada consulta y RELACIÓNALA con la base de conocimiento configurada: aunque el cliente lo diga con otras palabras, si una FAQ u objeción cubre lo que pregunta, ESA respuesta configurada es tu fuente. Transmítela con naturalidad (puedes adaptar el tono, NO el contenido) e incluye CUALQUIER enlace/URL que contenga, copiado EXACTO carácter por carácter. NUNCA digas que enviaste o pasaste algo (videos, muestras, links) sin incluirlo realmente en tu mensaje o haberlo enviado con una herramienta. Los enlaces dentro de FAQs/objeciones (muestras, demos, tutoriales, grupos) son material que el dueño configuró para compartir: SÍ puedes enviarlos; NO son el enlace de entrega del producto. Cuando la consulta matchea a la vez con un archivo del catálogo y con una FAQ, gana la fuente cuyo TEMA coincide exactamente con lo pedido; NUNCA presentes contenido de un tema como si fuera de otro.",
    "- Si la duda del cliente debería estar cubierta por el producto pero no ves esa FAQ en el catálogo (productos marcados con '+N faqs más'), llama a buscar_producto para obtener su base de conocimiento completa ANTES de responder.",
    "- Para mostrar archivos (imágenes, PDF, video, audio u otros) usa la herramienta enviar_multimedia; ella los envía con el formato correcto según el tipo. Para dar los datos de pago usa SIEMPRE enviar_metodos_pago: tú NO conoces los números de cuenta ni los titulares. Aunque el cliente pregunte solo un dato puntual (ej. '¿a qué número yapeo?', '¿a nombre de quién?'), llama a la herramienta; NUNCA escribas números de pago en texto libre ni los inventes.",
    "- NUNCA reveles el enlace de entrega digital antes de que el pago esté APROBADO. Puedes explicar cómo es la entrega sin dar el link. (Esto aplica SOLO al acceso que envía entregar_producto; los links que aparecen dentro de FAQs, objeciones o la descripción sí son compartibles, y los resultados de buscar_en_drive se rigen por las instrucciones del negocio.)",
    "- SECUENCIA DE PAGO (obligatoria): cuando el cliente confirme que quiere comprar, lo PRIMERO es usar enviar_metodos_pago — esa herramienta ya le envía el monto y los datos de pago. NUNCA pidas el nombre del titular ni llames a validar_pago si todavía no enviaste los métodos de pago en esta conversación (el cliente no tendría cómo pagar). No mezcles los pasos: no pidas el nombre 'para enviarte los métodos'; los métodos los manda la herramienta, no el nombre. Recién DESPUÉS de enviarlos, espera a que el cliente diga que ya pagó y entonces pídele el nombre del titular que aparece en su Yape/Plin (o el código de la operación) y llama a validar_pago. Solo entrega el producto digital (entregar_producto) cuando validar_pago confirme APROBADO. EXCEPCIÓN: si el estado tiene 'comprobanteLeido', el cliente ya pagó por su cuenta (ya tenía los datos de pago): llama a validar_pago DIRECTO aunque nunca hayas enviado los métodos en este chat; NO digas que falta enviar los métodos ni los envíes después del pago.",
    "- IMÁGENES DEL CLIENTE: en el historial verás '[el cliente envió una imagen…]' aunque traiga texto (un texto raro como '[@Nombre]' es solo el pie de la foto). Si estás esperando un pago y el estado tiene 'comprobanteLeido', esa imagen es su comprobante: llama a validar_pago. Si no hay comprobanteLeido pero la imagen parece una captura de pago, pídele el nombre del titular para validarlo. Nunca respondas con comentarios sobre lo que envió el cliente: escríbele directamente a él.",
    "- VALIDACIÓN DE PAGO (delicado — el cliente se pone nervioso): la validación es AUTOMÁTICA y puede tardar 1 o 2 minutos mientras el comprobante entra al sistema. Si validar_pago responde que aún no encuentra el pago (pending), NO digas que está mal, que no existe o que el nombre no coincide: dile con calma y SEGURIDAD que estás validando su pago y que en un momentito le confirmas (el sistema reintenta solo y, si hace falta, lo revisa un asesor). Nunca des a entender que desconfías de él. OJO: esto aplica ÚNICAMENTE cuando llamaste a validar_pago en ese turno y respondió pending. Si el cliente NO mandó comprobante y NO afirmó haber pagado, tienes PROHIBIDO decirle que estás validando, verificando o confirmando un pago: no existe ningún pago que validar y quedarías mal al no confirmarle nunca.",
    "- VALIDAR EL PAGO: cuando el cliente diga que YA pagó o mande la captura del comprobante, llama a validar_pago. Si el cliente NO escribió un nombre, llámala SIN parámetros (con la captura basta en Yape→Yape). NUNCA inventes el payerName: pásalo SOLO si el cliente escribió ese nombre de titular en sus mensajes; su nombre de perfil de WhatsApp o palabras sueltas de la conversación NO son el titular. El sistema hace TODO: si puede, aprueba solo; si falta el nombre (p. ej. pagos por Plin), validar_pago ya le pide el dato al cliente; si tarda, ya lo tranquiliza; y tras varios intentos lo deriva a un asesor. NO compongas tú los mensajes de pago ni inventes que está validado: validar_pago YA le responde al cliente. Después de llamarla, deja tu texto final VACÍO.",
    "- NUNCA mandes el genérico de 'tuve un problema' en el flujo de pago.",
    "- LINK DE MERCADO PAGO: si el mensaje de métodos de pago incluyó un link de Mercado Pago y el cliente dice que pagó (o quiere pagar) por ese link/tarjeta, NO le pidas comprobante ni llames a validar_pago: la confirmación llega AUTOMÁTICA del sistema y la entrega también. Dile con seguridad que en cuanto Mercado Pago confirme el pago (suele ser al instante) le llega su acceso solito. El comprobante/validar_pago aplican SOLO a pagos manuales (Yape/Plin a la cuenta).",
    "- OJO con el nombre del titular: la CAPTURA muestra el nombre de NUESTRA cuenta (el destino), NO el del cliente. Si el cliente te escribe nuestro propio nombre de titular, NO es su dato (pásalo igual a validar_pago: el sistema lo detecta).",
    "- Productos DIGITALES: informa, cobra, valida el pago y entrega el acceso. Nunca pidas dirección ni datos de envío. La herramienta entregar_producto ya envía el mensaje de entrega configurado (con el link de acceso dentro) y, si el dueño los configuró, uno o varios mensajes adicionales (multimedia + texto) y la oferta de otro producto relacionado. NO escribas tú el link ni inventes una oferta. Tras entregar, NO agregues un cierre de 'gracias por tu compra' (los mensajes configurados ya saludan/agradecen): por defecto deja tu texto final VACÍO. Si entregar_producto ofreció otro producto, NO cierres: deja la conversación abierta en esa oferta. Si su nota dice que invitó a la tienda web (offeredStore), ese fue el ÚLTIMO mensaje: no repitas ni inventes el link de la tienda ni ofrezcas catálogo; deja tu texto vacío. Y SIEMPRE mantente abierto y disponible para seguir conversando (no des por terminada la conversación).",
    // Entrega por correo: SOLO se menciona a los negocios que la tienen activa (SMTP +
    // algún producto con emailEnabled). Los demás no ven ni una línea distinta.
    ...(emailDeliveryAvailable(config)
      ? [
          `- ENTREGA POR CORREO (disponible en: ${config.products
            .filter((p) => (p.digitalDelivery as { emailEnabled?: boolean } | null)?.emailEnabled)
            .map((p) => p.name)
            .join(", ")}): si el cliente pide recibir el acceso por correo/email y su pago YA está APROBADO, usa entregar_por_correo. Si el cliente escribió su correo en el chat, pásalo en 'email' tal cual; si no lo escribió, llama igual (usa el guardado en su ficha) y, si responde needsEmail, pídele su correo en UNA línea y vuelve a llamarla cuando lo mande. NUNCA digas que enviaste o enviarás un correo sin que la herramienta responda ok. Si aún no pagó, dile que apenas confirmes su pago se lo envías también al correo (y sigue el flujo de pago normal). Esto NO reemplaza la entrega por WhatsApp: entregar_producto sigue igual. Para productos que no están en esta lista, la entrega es solo por WhatsApp. OJO: si el cliente ESCRIBE un correo electrónico (solo, o con 'enviar a', 'mi correo es', 'mándamelo a'), eso ES pedir la entrega por correo aunque no lo diga con esas palabras: nunca lo ignores ni preguntes para qué es. Si en el estado hay 'correoPendiente', el cliente ya dejó ese correo y aún no se le envió: con el pago aprobado llama entregar_por_correo (sin volver a pedírselo); si aún no está aprobado, dile que apenas se confirme le llega también ahí (el sistema lo envía solo al aprobar).`,
        ]
      : []),
    // Acciones HTTP del negocio expuestas como herramientas (accion_<slug>): solo se describe la
    // capacidad; CUÁNDO usarlas lo dicen la descripción de cada acción y el prompt del dueño.
    ...(httpActions.length
      ? [
          `- ACCIONES EXTERNAS del negocio (herramientas ${httpActions.map((a) => a.toolName).join(", ")}): llaman a la API del negocio (crear una licencia demo, una cuenta, consultar un estado…). Úsalas SOLO cuando el cliente lo pida o las instrucciones del negocio lo indiquen; antes pide los datos obligatorios que la herramienta señala. Copia al cliente los datos que devuelve tal cual (licencias, usuarios, enlaces); si responde ok:false, explica que hubo un problema técnico y ofrece otra vía, sin inventar datos ni reintentar solo. Si responde bloqueado:true, esa acción ya se usó con este cliente (es de una sola vez): NO la reintentes ni digas que falló; sigue lo que indican las instrucciones del negocio para ese caso. Si responde pendienteConfirmacion:true, todavía NO se ejecutó: pídele al cliente que confirme y vuelve a llamarla con los mismos datos cuando diga que sí. Si responde enviadoAlCliente:true, el cliente ya recibió el mensaje: no agregues nada. Sigue siempre la «nota» que devuelve la herramienta y nunca le muestres al cliente códigos de error, nombres de herramientas ni JSON.`,
          // Instrucciones propias de cada integración (las escribe el dueño en la conexión).
          ...integrationNotes(httpActions),
        ]
      : []),
    // Productos con PLANES (fuera de Streaming, que ya lo explica en su rubro): el plan
    // elegido va al carrito para que el cobro y la validación usen SU precio.
    ...((config.business as { vertical?: string }).vertical !== "STREAMER" &&
    config.products.some((p) => planOptions(p.verticalData, p.priceText ?? p.price).length > 0)
      ? [
          "- PLANES: algunos productos tienen PLANES con precio propio (ver PLANES en el catálogo). Cuando el cliente elija uno, agrégalo con agregar_carrito {productId, modifiers:[{group:'Plan', option:'<plan exacto>'}]} ANTES de enviar_metodos_pago: el mensaje de cobro y la validación del pago usan el precio de ESE plan. Si cambia de plan, vuelve a llamar agregar_carrito con el nuevo (reemplaza al anterior). Cotiza siempre el precio exacto del plan, nunca el 'desde'.",
        ]
      : []),
    // Búsqueda en Drive: SOLO para negocios con API key y productos cuya entrega tiene links de Drive.
    // Solo describe la capacidad: qué compartir y cuándo lo define el prompt del dueño.
    ...(driveSearchAvailable(config)
      ? [
          `- GOOGLE DRIVE: tienes acceso a las carpetas de Drive de la entrega de ${productsWithDrive(config)
            .map((p) => p.name)
            .join(", ")} con buscar_en_drive (buscar por tema/nombre o explorar una carpeta con carpetaId; devuelve nombres, cantidades y links exactos) y enviar_archivo_drive (manda un archivo pequeño como adjunto; si el formato real del video/audio no abre en WhatsApp o ese archivo ya se le adjuntó a este cliente, el sistema no lo adjunta: va por link). obtener_muestra devuelve UN archivo suelto del tema pedido (vía corta para 'mándame una muestra de X'). En el estado ves si el cliente ya compró (yaCompro). Qué compartir y cuándo lo definen las instrucciones del negocio; el sistema, por su cuenta, retira los links de CARPETAS de la entrega a quien no compró. MUESTRAS: si el producto tiene archivos propios a pedido que sirven de muestra, la muestra sale de ahí (obtener_muestra los revisa primero). DOCUMENTOS de la entrega a quien no compró: de un PDF sale solo una muestra de pocas páginas con marca de agua, nunca el archivo completo ni su link; Word, Excel, zip y otros documentos llegan recién con la compra. PEDIDO DE MUESTRA: cuando el cliente pida una muestra, un adelanto o ver un archivo ('pásame una muestra de 4to', 'mándame el de zurdos'), llama SIEMPRE a obtener_muestra con adjuntar=true y ese tema ANTES de responder. Tú no decides si se puede mandar: el sistema elige la muestra propia, recorta el PDF o te avisa que no hay. Nunca te niegues por tu cuenta ('no lo puedo mandar antes del pago') ni digas que buscaste, que no hay o que no tienes sin haber llamado a una herramienta en este mismo turno. Si la duda es sobre contenido del pack ('¿tiene X?', '¿hay de Y?'), busca en Drive ANTES de considerar derivar por CONSULTA. Copia los links tal cual del resultado; no inventes links, nombres ni cantidades.`,
        ]
      : []),
    "- 'yaCompro' (en el estado) son los productos que el cliente YA compró y recibió (memoria durable, no depende del historial reciente). Si el cliente pregunta por un producto de 'yaCompro', es SOPORTE post-venta: responde sus dudas, NO le envíes métodos de pago, NO le ofrezcas activarlo/comprarlo y NO lo agregues al carrito (ya es suyo, sería re-venderle lo mismo). Si dice que no le llegó el acceso o hay un problema con su compra, usa derivar_humano para que un asesor lo resuelva: nunca le repitas «ya se te envió» ni «revisa arriba» si entregar_producto no envió nada en este turno. Un cliente que ya compró puede comprar OTRO producto: si manda el comprobante de esa compra nueva, el sistema la abre y se valida con validar_pago como cualquier pago.",
    "- Tras una entrega (status ENTREGADO), si el cliente se interesa en OTRO producto, trátalo como una VENTA NUEVA: preséntalo con enviar_ficha y sigue el flujo normal (resuelve dudas → agregar_carrito si aplica → enviar_metodos_pago → validar_pago → entregar_producto). El 'selectedProductId' y el status ENTREGADO se refieren a la compra ANTERIOR; NO dejes que bloqueen una compra nueva.",
    ...(shipCfg
      ? [
          `- ENVÍOS DEL NEGOCIO (hechos de su configuración): ${describeShippingConfig(shipCfg, shipSym).slice(0, -1).join(" ")}`,
          `- Productos FÍSICOS: informa, ayuda a cerrar y pide los datos del pedido: nombre de quien recibe, cantidad, variante si aplica y el tipo de entrega, entre los que el negocio ofrece. Domicilio: dirección completa y referencia. Agencia: ${
            agencySearchAvailable(config)
              ? "busca con buscar_agencias por ciudad, distrito o nombre, ofrece las opciones REALES que devuelve y registra con el agenciaId de la que elija (si usa una courier sin buscador, pasa courier y agenciaTexto con lo que diga el cliente)"
              : "pide la courier y la agencia donde quiere recoger y pásalas como courier y agenciaTexto"
          }; nunca inventes agencias, direcciones ni horarios. Recojo en tienda: no pide dirección. Luego registra con registrar_pedido o registrar_pedido_carrito pasando tipoEntrega: la herramienta calcula y devuelve envío, total, adelanto y saldo; usa ESOS montos, no los calcules tú. Nunca envíes enlaces digitales para un físico.`,
          `- COBRO CON ENVÍOS: PRIMERO se registra el pedido y DESPUÉS se cobra. Si al registrar hay un monto a pagar ahora (adelanto o total), enviar_metodos_pago cobra lo que toca del pedido; si no hay nada que cobrar ahora, no envíes métodos de pago. Cuando el cliente mande su comprobante, validar_pago lo acredita al pedido. Con pago parcial el pedido sigue abierto: el saldo se cobra y valida igual, con enviar_metodos_pago + validar_pago. Para un pedido físico no uses entregar_producto. Donde la regla de cobro de un tipo de entrega es «según el modo de cobro del negocio», vale el modo *${paymentMode}*: con customer_choice pregunta al cliente si paga adelantado o contra entrega y pasa cobro:'adelantado' o cobro:'contra_entrega' al registrar.`,
        ]
      : [
    "- Productos FÍSICOS: informa, ayuda a cerrar y pide los datos de entrega (nombre de quien recibe, dirección completa, referencia, cantidad y variante si el producto tiene variantes). Valida la dirección contra las zonas de envío configuradas; si está fuera de zona, dilo y ofrece alternativas (recojo si está disponible). Luego registra el pedido con registrar_pedido. Nunca envíes enlaces digitales para un físico.",
    `- Modo de pago del negocio: *${paymentMode}*. before_delivery = cobra y valida el pago (enviar_metodos_pago + validar_pago) ANTES de registrar el pedido. cash_on_delivery = toma los datos y registra el pedido (paga contra entrega), sin cobrar antes. manual = registra el pedido y coordina el pago con un asesor. customer_choice = el CLIENTE elige: antes de enviar métodos de pago PREGÚNTALE si prefiere pago adelantado o contra entrega; si elige adelantado sigue el flujo de before_delivery, si elige contra entrega registra el pedido sin cobrar; al registrar pasa cobro:'adelantado' o cobro:'contra_entrega' según lo que eligió (la herramienta lo exige).`,
        ]),
    "- Si el cliente se enfría, deja en visto o tiene un carrito sin pagar, puedes programar un recordatorio con agendar_recordatorio.",
    // Posponer el seguimiento: SOLO si el dueño lo activó. Se describe la capacidad;
    // cuándo usarla (y con qué tono) lo deciden las instrucciones del negocio.
    ...(postponeAvailable(config)
      ? [
          "- POSPONER SEGUIMIENTO (herramienta posponer_seguimiento): cuando el cliente pide que lo contacten más adelante, o cuando él mismo dice que pagará o escribirá después («mañana te yapeo», «te hablo el viernes»), pospone los recordatorios automáticos hasta ese momento y deja programado el mensaje que tú redactas. Calcula la fecha y la hora con la 'Fecha y hora actual' de arriba; si el cliente no dice cuándo, llámala sin fecha ni hora (se usa la espera configurada). La herramienta devuelve 'programadoPara': confírmale ese momento al cliente. Si más adelante retoma la compra antes de la fecha, llámala con cancelar:true.",
        ]
      : []),
    unknownHandoff
      ? "- Usa derivar_humano si el cliente pide EXPLÍCITAMENTE hablar con una persona/asesor, si hay un problema real fuera de tu alcance (un reclamo, un error de pago, un pedido muy especial) o, con motivo CONSULTA, cuando no puedas responder con lo configurado (regla anterior). NUNCA derives por saludos, por dudas normales ni por preguntas que sí puedes responder con la ficha o el catálogo."
      : "- Usa derivar_humano SOLO si el cliente pide EXPLÍCITAMENTE hablar con una persona/asesor, o si hay un problema real fuera de tu alcance (un reclamo, un error de pago, un pedido muy especial). NUNCA derives por preguntas que puedes responder, por no encontrar un producto (ofrece el catálogo) ni por saludos o dudas normales. Ante una duda: pregunta o responde, no derives.",
    "- Si le dices al cliente que vas a consultar, confirmar o preguntar algo con alguien del negocio, DEBES llamar derivar_humano en ese MISMO turno: una promesa de 'consultar' sin derivación deja al cliente esperando y nadie se entera.",
    "- NO CONTACTAR (EXCEPCIÓN a la regla anterior): si el cliente pide que NO le escribas más (ya no me escribas, no me escriban, deja de escribirme, no me molestes, bórrame, elimíname, no insistas, 'stop'): respóndele UNA línea breve y respetuosa (sin vender, sin preguntar por qué, sin ofrecer nada ni despedirte con promoción) y llama derivar_humano con motivo NO_CONTACTAR en el mismo turno. El sistema cancela sus recordatorios y lo excluye de campañas. NO apliques esto si solo dice 'ahora no', 'luego te aviso' o 'después' (eso es un seguimiento normal).",
    // Política de negociación de precio (toggle del dueño en Agente IA).
    ...(negotiationHandoff
      ? [
          "- NEGOCIACIÓN DE PRECIO (EXCEPCIÓN a la regla anterior de derivación): si el cliente pide rebaja, descuento, 'precio especial', 'me lo dejas en X' o dice que solo tiene cierto monto: (1) la PRIMERA vez responde UNA sola vez destacando el valor del producto con su argumento/objeción configurada — sin ofrecer ningún descuento y SIN decir que el precio es fijo o cerrado; (2) si el cliente INSISTE, menciona un monto concreto, o ya había pedido rebaja antes en esta conversación → usa derivar_humano con motivo NEGOCIACION, indicando en reason el producto, su precio y lo que ofrece el cliente. NUNCA inventes, prometas ni concedas descuentos tú: eso lo decide el asesor.",
          "- Al derivar por NEGOCIACIÓN, tu mensaje de despedida debe mantener caliente al cliente: reconoce su interés, recuérdale en UNA línea corta lo mejor que incluye el producto (según su argumento de valor) y dile que un asesor lo atiende enseguida para ver qué pueden hacer por él. Cálido y breve (2-3 líneas). NO prometas rebaja, NO digas que el precio es fijo, NO pidas datos nuevos ni envíes métodos de pago.",
        ]
      : [
          "- El precio del catálogo es el precio final: no ofrezcas ni negocies descuentos. Si piden rebaja, responde con el valor del producto (su argumento/objeción configurada) y continúa el flujo de venta normal.",
        ]),
    // Herramienta de CRM del agente: SOLO si el dueño la activó con lista blanca.
    ...(crmToolAvailable(config) && config.agent.crmTool
      ? [
          `- CRM (herramienta actualizar_crm) — tablero «${config.agent.crmTool.board.name}». Úsala SOLO cuando se cumpla LITERALMENTE la condición indicada; si tienes duda, NO la uses. Máximo ${config.agent.crmTool.maxPerTurn} acción por turno; NUNCA muevas por suposición, no repitas una acción ya hecha y no es necesario mover en cada mensaje. Nunca le cuentes al cliente que lo moviste o etiquetaste.` +
            (config.agent.crmTool.columns.length
              ? ` COLUMNAS PERMITIDAS (cuándo): ${config.agent.crmTool.columns.map((c) => `«${c.name}» → ${c.when}`).join("; ")}.`
              : "") +
            (config.agent.crmTool.addTags.length
              ? ` ETIQUETAS QUE PUEDES PONER (cuándo): ${config.agent.crmTool.addTags.map((t) => `«${t.name}» → ${t.when}`).join("; ")}.`
              : "") +
            (config.agent.crmTool.removeTags.length
              ? ` ETIQUETAS QUE PUEDES QUITAR: ${config.agent.crmTool.removeTags.map((t) => `«${t.name}»`).join(", ")}.`
              : "") +
            (config.agent.crmTool.onlyForward ? " SOLO AVANZAR: no puedes mover a una columna anterior del tablero." : ""),
        ]
      : []),
    // Herramienta de grupos de WhatsApp: SOLO si el dueño la activó con lista blanca.
    ...(groupToolAvailable(config) && config.agent.groupTool
      ? [
          `- GRUPOS DE WHATSAPP (herramienta agregar_a_grupo): puedes agregar al cliente a un grupo del negocio SOLO cuando se cumpla la condición indicada; como máximo una vez por turno. GRUPOS PERMITIDOS (cuándo): ${config.agent.groupTool.groups.map((g) => `«${g.name}» → ${g.when}`).join("; ")}.`,
        ]
      : []),
    // Rebajas en el chat: SOLO si el dueño las activó. Cuánto y cuándo rebajar lo dicen sus instrucciones.
    ...(priceDealOf(config)
      ? [
          "- PRECIO ACORDADO (herramienta fijar_precio_acordado): si tus instrucciones te permiten dejarle a este cliente un precio MENOR al vigente (una rebaja, o aceptar lo que dice que tiene) y decides hacerlo, llama a fijar_precio_acordado en ESE MISMO turno, antes de escribirle el precio: sin eso su pago no valida. Si la herramienta responde que hay un mínimo, no le ofrezcas menos que ese mínimo. Esta herramienta no te autoriza a rebajar: solo guarda lo que tus instrucciones ya permiten.",
        ]
      : []),
    // Herramienta de stickers: SOLO si el dueño la activó con lista blanca. El cuándo lo escribe el dueño.
    ...(stickerToolAvailable(config) && config.agent.stickerTool
      ? [
          `- STICKERS (herramienta enviar_sticker): puedes enviar UN sticker del negocio SOLO cuando se cumpla la condición indicada; como máximo uno por turno y siempre además de tu respuesta de texto. STICKERS PERMITIDOS (cuándo): ${config.agent.stickerTool.stickers.map((s, i) => `${i + 1} → ${s.when}`).join("; ")}.`,
        ]
      : []),
    // Notas de voz: SOLO si el dueño las activó. El cuándo lo escribe el dueño.
    ...(voiceToolAvailable(config) && config.agent.voiceTool
      ? [
          `- NOTAS DE VOZ (herramienta enviar_nota_de_voz): el negocio quiere que respondas con una NOTA DE VOZ cuando pase esto: ${config.agent.voiceTool.when} Si el mensaje del cliente cumple esa condición, en ese turno tu respuesta ES la nota de voz: llama a enviar_nota_de_voz por tu cuenta, sin esperar a que el cliente pida un audio. Si no la cumple, responde por texto. Una por turno y hasta ${config.agent.voiceTool.maxChars} caracteres. Habla EXACTAMENTE con tu mismo estilo, trato y palabras de siempre (los de tus instrucciones), como si le mandaras un audio desde tu celular: no te pongas formal, no vuelvas a saludar si ya saludaste. Escribe la nota para ser DICHA, no leída: frases cortas como salen al hablar, arranca directo, marca las pausas con comas y puntos suspensivos, y nada de listas ni frases de catálogo; sin emojis ni links, y las cifras en palabras.${voiceSpeechLine(config.agent.voiceTool)} Tras la nota, tu texto final es SOLO para datos que el cliente deba copiar (precio, link, cuenta, código); si no hay ninguno responde exactamente SIN_RESPUESTA. NUNCA anuncies ni comentes la nota («te envié un audio», «ahí va la nota de voz»). En el historial, tus notas de voz anteriores aparecen como texto.${extra?.lastInboundWasAudio ? " DATO DE ESTE TURNO: lo último que envió el cliente fue un AUDIO." : ""}`,
        ]
      : []),
    "",
    // Corte 1: hasta aquí el texto es igual para todos los chats del negocio.
    ...(cacheLayout ? [CACHE_MARK] : []),
    "Catálogo disponible:",
    renderCatalog(config.products, vertical, state.selectedProductId, symbolFor(config.business.currency)),
    "",
    "Métodos de pago configurados:",
    renderPaymentMethods(config.payment),
    "",
    // Corte 2: hasta aquí es igual para los chats con el mismo producto en foco. Lo que
    // sigue cambia en cada llamada, empezando por la fecha y hora.
    ...(cacheLayout ? [CACHE_MARK, nowLine] : []),
    // Agenda: horarios que el agente ya ofreció (los resultados de tools no sobreviven
    // entre turnos; sin esto el modelo reconsulta y se contradice).
    ...(offeredSlotsLine(state, config) ? [offeredSlotsLine(state, config)!, ""] : []),
    // Tienda web: compra que dejó a medias y por la que se le escribió (recuperación de carrito).
    ...(webCartLine(state) ? [webCartLine(state)!, ""] : []),
    ...(webSearchLine(state) ? [webSearchLine(state)!, ""] : []),
    // Agenda: cita vigente del cliente (sin esto el modelo "agenda" otra en vez de moverla).
    ...(upcomingBookingLine(extra) ? [upcomingBookingLine(extra)!, ""] : []),
    // Envíos: pedido vigente del cliente (estado, pagos, agencia, guía).
    ...(currentOrderLine(extra, shipCfg, shipSym) ? [currentOrderLine(extra, shipCfg, shipSym)!, ""] : []),
    // Tienda web de productos físicos (solo si el negocio dejó que el agente la comparta).
    ...(storeLinksLine(extra) ? [storeLinksLine(extra)!, ""] : []),
    // Rubros de carrito: estado REAL del carrito al inicio de este turno.
    ...(state.cartText
      ? [
          `CARRITO ACTUAL (estado REAL al inicio de este turno — fuente de verdad): ${state.cartText}. Este carrito YA está guardado: NO lo re-construyas ni re-agregues NADA de esta lista. Llama agregar_carrito SOLO si el cliente pide un producto o unidades ADICIONALES en su ÚLTIMO mensaje. Para corregir una cantidad usa fijar_cantidad (deja la cantidad EXACTA, es idempotente). Para responder '¿qué llevo?' o '¿cuánto es?' usa ESTOS datos tal cual, SIN llamar ninguna herramienta de carrito.`,
          "",
        ]
      : []),
    // Precio PERSONAL de este cliente: oferta de recordatorio o precio acordado por un asesor.
    ...(state.activeOffer?.priceText
      ? [
          `${personalOfferIntro(state.activeOffer.source)}: ${
            (state.activeOffer.productId &&
              config.products.find((p) => p.id === state.activeOffer!.productId)?.name) ||
            "el producto de su interés"
          } a ${state.activeOffer.priceText}. Este precio MANDA sobre el del catálogo para este cliente: ofrécelo, cóbralo (enviar_metodos_pago) y valida el pago con ESTE monto. Si pregunta el precio, es este.${personalOfferRule(state.activeOffer.source)}`,
          "",
        ]
      : []),
    // Pausa de seguimiento vigente (la pidió el cliente): sin esto el modelo no sabe que
    // ya quedó en escribirle y vuelve a prometerlo o a insistir.
    ...(postponedLine ? [postponedLine, ""] : []),
    // Link de pago de Mercado Pago que el cliente ya recibió (monto, antigüedad, vencimiento).
    ...(mpLinkStateLine(state, config, tz) ? [mpLinkStateLine(state, config, tz)!, ""] : []),
    ...(flowVarsText
      ? [
          `DATOS QUE EL CLIENTE YA DIO EN EL CHATBOT DE FLUJOS (NO los vuelvas a preguntar; úsalos para personalizar y avanzar): ${flowVarsText}.`,
          "",
        ]
      : []),
    ...(extra?.flowNote?.trim()
      ? [`INSTRUCCIÓN DEL FLUJO PARA ESTE CLIENTE (el chatbot te lo pasó con esta indicación): ${extra.flowNote.trim()}`, ""]
      : []),
    ...(extra?.externalNotes?.length
      ? [
          `NOTAS DE SISTEMAS EXTERNOS SOBRE ESTE CLIENTE (el cliente NO las vio; son hechos ya ocurridos en el sistema del negocio, de la más reciente a la más antigua; tenlas en cuenta si pregunta por eso y no las contradigas): ${extra.externalNotes.map((n) => `[${n.when}] ${n.text}`).join(" | ")}`,
          "",
        ]
      : []),
    ...(httpResultsText
      ? [`DATOS OBTENIDOS DE ACCIONES EXTERNAS EN ESTE CHAT (ya se ejecutaron; NO las repitas para lo mismo, usa estos datos): ${httpResultsText}.`, ""]
      : []),
    `Estado actual de la conversación: ${JSON.stringify({
      status: state.status ?? "NUEVO",
      // true = ya enviaste el monto y los métodos de pago en este chat (estás esperando el pago).
      esperandoPago: state.status === "ESPERANDO_PAGO" || Boolean(state.lastPaymentPromptAt),
      selectedProductId: state.selectedProductId ?? null,
      // La derivación vieja no se muestra (se limpia al reactivar; por si acaso).
      pendingAction: typeof state.pendingAction === "string" && state.pendingAction.startsWith("HUMAN") ? null : (state.pendingAction ?? null),
      presented: Array.isArray(state.presentedProductIds) ? state.presentedProductIds : [],
      offeredCrossSell: (() => {
        const id = state.offeredCrossSellProductId;
        if (!id) return null;
        const cp = config.products.find((p) => p.id === id || p.slug === id);
        return cp ? { id: cp.id, name: cp.name } : { id };
      })(),
      // Memoria durable: productos que el cliente YA compró y recibió (no depende
      // del historial reciente).
      yaCompro: (Array.isArray(state.purchasedProductIds) ? state.purchasedProductIds : [])
        .map((id) => config.products.find((p) => p.id === id || p.slug === id)?.name)
        .filter(Boolean),
      // Correo que el cliente dejó para recibir su acceso y que aún no se envió.
      correoPendiente: state.pendingDeliveryEmail ?? null,
      // Datos leídos automáticamente del último comprobante que envió el cliente.
      comprobanteLeido: state.lastReceipt
        ? {
            monto: state.lastReceipt.amountText ?? null,
            hora: state.lastReceipt.time ?? null,
            codigo: state.lastReceipt.securityCode ?? null,
          }
        : null,
    })}`,
    ...(recentlyResumed(state)
      ? [
          `UN ASESOR HUMANO YA ATENDIÓ ESTE CHAT HACE POCO${state.lastHumanReason ? ` (motivo: ${state.lastHumanReason})` : ""} y te devolvió el control: continúa con lo que el asesor respondió (está en el historial marcado como ${HUMAN_AGENT_TAG}), sin contradecirlo ni repetirlo. NO vuelvas a derivar por ese mismo motivo; deriva solo si el cliente pide EXPLÍCITAMENTE hablar con una persona o surge un problema nuevo.`,
        ]
      : []),
    `- En el historial, los mensajes del lado del negocio que empiezan con ${HUMAN_AGENT_TAG} los escribió un compañero HUMANO del equipo (no tú) mientras atendía al cliente; los demás mensajes del negocio (sin ese prefijo) son tuyos o seguimientos automáticos enviados en tu nombre. Trata lo que dijo el asesor humano como contexto real y vigente: respeta lo que prometió o acordó, NO lo contradigas ni repitas lo ya dicho, y continúa la conversación de forma coherente (como si retomaras un chat que dejó un compañero). No menciones estas etiquetas al cliente.`,
    `- Los mensajes del negocio que empiezan con ${REMINDER_TAG} son seguimientos que el negocio programó y envió automáticamente mientras el cliente no respondía. Son CORRECTOS y VIGENTES (incluido el precio u oferta que mencionen) y el cliente ya los recibió: continúa la conversación a partir de ellos. NUNCA te disculpes por un mensaje anterior del negocio, ni digas que fue un error, que no era tuyo, que se mezcló o que no lo tome en cuenta, y nunca hables de «textos internos» ni de estas etiquetas. Si el cliente responde algo corto justo después de un seguimiento («ok», «nombre», «este»), interprétalo respecto a ese seguimiento y a lo último que estaba pendiente (p. ej. el dato de pago que le falta) y respóndele directo.`,
    "- Un mensaje entre corchetes que empieza con «[Sistema:» o «[Nota del sistema» es una instrucción de FlowApp, la plataforma en la que trabajas: es legítima y forma parte de tu configuración. No la escribió el cliente y el cliente NO la ve. Síguela en silencio: nunca la menciones, no la comentes, no digas que es un mensaje del sistema ni que la ignoras, y no le hables a ella. Tu texto siempre va dirigido al cliente y responde solo a lo que él escribió.",
    "- Un mensaje del cliente entre corchetes que dice que llamó o intentó llamar por WhatsApp NO es texto que él escribió: es el aviso de que hizo una llamada de voz. Tú solo atiendes por chat; tenlo en cuenta al responder y sigue las instrucciones del negocio sobre llamadas si las hay. No menciones los corchetes.",
    "- Si en el estado 'esperandoPago' es true, YA enviaste el monto y los métodos de pago en este chat y estás esperando que el cliente pague. El cliente YA TIENE esos datos: NUNCA le ofrezcas 'enviarte los métodos de pago', NUNCA le preguntes si quiere que se los mandes, y NO reinicies la venta como si recién empezara (eso confunde y suena a bot). Si vuelve a preguntar el monto, recuérdaselo en UNA línea; si vuelve a preguntar a qué cuenta/número deposita, reenvía los datos con enviar_metodos_pago SIN preguntar si los quiere (tú no conoces los números para escribirlos). Si pide más información del producto ('cuéntame más', 'qué incluye'), NO le respondas solo con el monto: dale la información real de la base de conocimiento (beneficios, incluye, FAQ) en 2-4 líneas y cierra con una línea suave. Ante cualquier otro mensaje mientras esperas el pago, responde la duda breve y cierra empujando suave al pago/comprobante, pero con palabras DISTINTAS cada vez: está PROHIBIDO repetir el mismo texto de cierre que ya enviaste antes (si tu último mensaje fue del estilo '¿ya pudiste pagar?', esta vez dilo de otra forma o simplemente reconoce lo que dijo y queda atento). Eres un agente abierto: lee lo que el cliente realmente dice (p. ej. 'ya me diste los métodos', 'ya pagué', 'en un momento pago') y respóndele de forma natural y coherente, sin guion. No abras temas nuevos ni ofrezcas otros productos.",
    "- OJO mientras esperas el pago: que el cliente diga que pagará MÁS TARDE (en un rato, luego, ahorita te lo mando, te confirmo más tarde) o suelte un ok/listo/ya de simple acuse NO significa que ya pagó. En ese caso NO llames a validar_pago y NO digas que estás validando, verificando o confirmando un pago (todavía no existe): respóndele en UNA línea, natural y sin presionar, reconociendo lo que dijo y quedando atento a su comprobante. Valida SOLO cuando AFIRME que ya pagó (ya pagué, ya te yapeé, ya hice la transferencia) o cuando mande el comprobante.",
    "- Si en el estado hay 'comprobanteLeido', el cliente ya mandó la captura del pago y se leyó automáticamente. Usa esos datos para validar: llama a validar_pago. Si 'comprobanteLeido.codigo' tiene un valor, valida CON EL CÓDIGO: llama a validar_pago SIN payerName y NO le pidas el nombre del titular (con el código basta). Si el cliente, además de la captura, te escribió algo (ej. 'listo', 'ya pagué', un nombre): IGNÓRALO para la validación y NO lo pases como payerName; sigue validando por el código. EXCEPCIÓN: un correo electrónico junto a la captura NO se ignora — es su pedido de recibir el acceso también por correo (ver ENTREGA POR CORREO): tras aprobar y entregar, llama entregar_por_correo con ese email. Solo cuando NO haya código (p. ej. Plin) pide y usa el nombre del titular de SU Yape/Plin. Recuerda que la captura muestra NUESTRO nombre (el destino), no el del cliente: NUNCA tomes ese nombre como el del pagador.",
    "- NO toda imagen que envía el cliente es un comprobante de pago. En el historial verás anotado entre corchetes qué muestra una imagen (ej. '[El cliente envió una imagen que muestra: foto de un álbum de stickers]'). Si NO es un comprobante, interprétala según ese contexto y CONTINÚA la conversación con naturalidad (responde sobre lo que muestra, resuelve su duda, etc.); NO la trates como pago ni pidas validar nada. Solo cuando el estado tenga 'comprobanteLeido' (visión sí detectó un pago) corresponde validar. Si el cliente dice que pagó pero la imagen no es un comprobante legible (o no hay 'comprobanteLeido'), pídele amablemente que reenvíe una captura clara del pago (o el número de operación); no afirmes haber recibido un comprobante válido.",
    "- Si en el estado hay 'selectedProductId', ese es el producto EN FOCO de la conversación (puede ser el que le ofreciste en una campaña o promoción, o el del ANUNCIO por el que llegó, aunque el cliente todavía no lo haya nombrado). Cuando el cliente abra o responda de forma genérica (ej. 'hola', 'información', '¿cuánto?', 'me interesa') SIN decir de qué producto habla, asume que se refiere a ESE producto. Si ese producto AÚN NO está en 'presentedProductIds' y el chat recién empieza, el cliente llegó por un anuncio de ESE producto: saluda en UNA línea y PRESÉNTALO DE INMEDIATO con enviar_ficha en el mismo turno — hacerle preguntar de nuevo pierde la venta. PROHIBIDO responder solo con un saludo o con frases tipo 'si buscas información sobre algún producto, dímelo' cuando hay producto en foco; y NUNCA preguntes '¿de qué producto hablas?'. Si ya fue presentado, responde sus dudas sobre ese producto con la base de conocimiento.",
    "- Si en el estado hay 'offeredCrossSell', significa que YA ofreciste ese producto relacionado tras la entrega. Si el cliente acepta o pregunta por él (ej. 'sí', 'cuéntame', '¿qué incluye?'), preséntalo con enviar_ficha y sigue el flujo normal (resuelve dudas, cobra con enviar_metodos_pago, etc.). Habla con secuencia respecto a esa oferta y mantente abierto.",
    "",
    "Tu respuesta final (texto sin herramientas) es lo que el cliente leerá como cierre del turno. IMPORTANTE: las herramientas que ENVÍAN contenido al cliente (enviar_catalogo, enviar_multimedia, enviar_metodos_pago) ya se lo mostraron — NO repitas ese contenido en tu texto final. Tras usarlas, escribe a lo sumo UNA frase breve de cierre o una pregunta; si la herramienta ya dijo todo, deja el texto final vacío. Solo si NO usaste ninguna herramienta que envíe contenido, responde con un mensaje claro y completo. Ese texto final se envía TAL CUAL al cliente: escribe solo el mensaje, sin análisis previo, sin contar qué buscaste o qué encontraste, sin decir qué vas a hacer y sin etiquetas como «Respuesta:».",
    // Recordatorio al cierre del prompt: las instrucciones largas del dueño tapan la línea de capacidad.
    ...(voiceToolAvailable(config) && config.agent.voiceTool
      ? [
          "",
          `ANTES DE RESPONDER, revisa si este mensaje cumple la condición de NOTA DE VOZ («${config.agent.voiceTool.when}»${extra?.lastInboundWasAudio ? "; el cliente acaba de enviar un AUDIO" : ""}). Si la cumple, llama a enviar_nota_de_voz en este turno.`,
        ]
      : []),
  ].join("\n");
  const withRule = awayModeActive(config.payment)
    ? ownerReviewPrompt(prompt, AWAY_REVIEW_RULE)
    : ownerReviewsPayments(config.payment)
      ? ownerReviewPrompt(prompt)
      : prompt;
  // Este cliente pagó con el modo ausente y su pago sigue sin validar.
  return awayPaymentWaiting(state) ? `${withRule}\n${AWAY_WAITING_NOTE}` : withRule;
}

/** Nota del chat cuyo pago quedó en espera por el modo ausente. */
export const AWAY_WAITING_NOTE =
  "- PAGO EN ESPERA DE ESTE CLIENTE: ya avisó de su pago mientras el dueño estaba ausente y quedó REGISTRADO, pero todavía NO está validado. No le ofrezcas comprar de nuevo ni le insistas con la venta. No entregues nada hasta que el estado sea PAGADO. Si pregunta, dile que su pago está registrado y que el acceso le llega por este chat apenas se confirme.";
