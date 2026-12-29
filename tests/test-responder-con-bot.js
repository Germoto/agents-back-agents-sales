process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

(async () => {
  const T = require(base + "modules/agent/agent-tools.js");
  const S = require(base + "modules/agent/agent.service.js");
  const R = require(base + "modules/agent/agent-runtime.js");

  // --- «Responder con el bot»: solo quedan las herramientas de consulta
  const config = { business: {}, payment: {}, products: [], httpActions: [], agent: { followupConfig: null } };
  const normal = T.toolDefinitionsFor(config).map((d) => d.function.name);
  const only = T.toolDefinitionsFor(config, undefined, { answerOnly: true }).map((d) => d.function.name);
  t("el turno normal sí cobra y deriva", ["enviar_metodos_pago", "derivar_humano", "entregar_producto"].every((n) => normal.includes(n)), true);
  t("solo dudas: todo lo que queda es de consulta", only.every((n) => T.allowedInAnswerOnly(n)), true);
  t("solo dudas: quedan buscar y mostrar", ["buscar_producto", "enviar_ficha", "enviar_multimedia"].every((n) => only.includes(n)), true);
  const banned = ["enviar_metodos_pago", "validar_pago", "reportar_pago", "entregar_producto", "entregar_por_correo", "registrar_pedido", "registrar_pedido_carrito", "agregar_carrito", "agendar_servicio", "agendar_recordatorio", "posponer_seguimiento", "derivar_humano", "actualizar_crm", "agregar_a_grupo", "fijar_precio_acordado"];
  t("solo dudas: no cobra, no entrega, no agenda, no deriva", banned.filter((n) => only.includes(n)), []);
  t("solo dudas: sin acciones externas", only.some((n) => n.startsWith("accion_")), false);
  t("las opciones apagadas siguen ocultas", [only.includes("enviar_sticker"), only.includes("buscar_en_drive")], [normal.includes("enviar_sticker"), normal.includes("buscar_en_drive")]);

  // --- segunda red: una herramienta prohibida no corre aunque el modelo la nombre
  const ctx = { companyId: "c1", customerId: "u1", conversationId: "v1", customerPhone: "51900000000", config, state: { status: "ASESOR_HUMANO" }, outbox: [], reminders: [], adminNotices: [], answerOnly: true };
  for (const name of ["enviar_metodos_pago", "validar_pago", "derivar_humano", "accion_crear_ticket"]) {
    const r = JSON.parse(await T.executeTool(name, {}, ctx));
    t(`rechaza ${name}`, [r.ok, r.error], [false, "No disponible en este turno."]);
  }
  t("nada salió ni cambió el estado", [ctx.outbox.length, ctx.adminNotices.length, ctx.reminders.length, ctx.state.status, !!ctx.handoffThisTurn], [0, 0, 0, "ASESOR_HUMANO", false]);

  // --- cuándo se puede presionar el botón
  const base0 = { found: true, botPaused: true, lastRole: "USER", optedOut: false, botMode: "AI", running: false };
  t("chat en atención humana con duda pendiente", S.answerOnceBlock(base0), null);
  t("modo híbrido también puede", S.answerOnceBlock({ ...base0, botMode: "HYBRID" }), null);
  t("chat que no existe", S.answerOnceBlock({ ...base0, found: false }), "No se encontró la conversación.");
  t("bot activo", S.answerOnceBlock({ ...base0, botPaused: false }), "El bot ya está activo en este chat: responde solo.");
  t("no contactar", S.answerOnceBlock({ ...base0, optedOut: true }), "Este cliente pidió no ser contactado.");
  t("solo flujos", S.answerOnceBlock({ ...base0, botMode: "FLOW" }), "Este negocio trabaja solo con flujos: no hay agente IA que responda.");
  t("lo último es del negocio", [S.answerOnceBlock({ ...base0, lastRole: "ASSISTANT" }), S.answerOnceBlock({ ...base0, lastRole: "ADMIN" }), S.answerOnceBlock({ ...base0, lastRole: null })].every((m) => m && m.startsWith("No hay nada pendiente")), true);
  t("ya está respondiendo", S.answerOnceBlock({ ...base0, running: true }), "El bot ya está respondiendo en este chat.");

  // --- la nota del turno es genérica: no nombra negocios ni precios
  t("nota del turno", [typeof R.ANSWER_ONLY_NOTE, /S\/|\d{2,}/.test(R.ANSWER_ONLY_NOTE), R.ANSWER_ONLY_NOTE.includes("asesor")], ["string", false, true]);

  console.log(`responder con bot: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FALLA", e && e.stack || e); console.log("responder con bot: 0 ok, 1 fallas"); process.exit(1); });
