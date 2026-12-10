// Prueba de la ficha con cierre propio contra el dist del back (sin BD: ctx simulado).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x";
process.env.JWT_SECRET ||= "x".repeat(40);
process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const path = require("path");
const dist = process.argv[2];
const tools = require(path.join(dist, "src/modules/agent/agent-tools.js"));

let ok = 0, bad = 0;
const check = (name, cond) => { cond ? ok++ : bad++; console.log(`${cond ? "OK " : "FALLA"} ${name}`); };

const product = (over = {}) => ({
  id: "p1", slug: "pack", name: "Pack Mundial", price: "10", priceText: "10",
  shortDescription: "Pack de música", fullDescription: "", benefits: [], includes: [], bonuses: [], files: [],
  presentationMessage: "Hola 👋 Este es el Pack Mundial.\nCuesta S/ 10.",
  presentationFollowups: [{ message: "¿Te lo separo?", mediaUrl: "", mediaType: "" }],
  presentationClosesTurn: false,
  ...over,
});
const ctxFor = (p, vertical = "INFOPRODUCT", state = {}) => ({
  simulate: true, companyId: "c", customerId: "u", conversationId: "v",
  outbox: [], state: { ...state },
  config: { business: { vertical, currency: "PEN" }, products: [p] },
});

(async () => {
  // 1. Apagado: igual que hoy.
  let ctx = ctxFor(product());
  let r = JSON.parse(await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx));
  check("apagado: turno NO cerrado", ctx.turnClosed === undefined);
  check("apagado: nota de siempre", /NO la repitas en tu texto final/.test(r.nota));
  check("apagado: outbox con ficha + adicional", ctx.outbox.length === 2);

  // 2. Prendido: turno cerrado, mismo outbox.
  ctx = ctxFor(product({ presentationClosesTurn: true }));
  r = JSON.parse(await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx));
  check("prendido: turno cerrado", ctx.turnClosed === tools.FICHA_CLOSES_TURN_REASON);
  check("prendido: outbox con ficha + adicional", ctx.outbox.length === 2 && ctx.outbox[1].text === "¿Te lo separo?");
  check("prendido: producto marcado como presentado", ctx.state.presentedProductIds.includes("p1"));
  check("prendido: nota pide vacío", /VACÍO/.test(r.nota));

  // 3. Prendido pero ficha ya enviada: no cierra.
  ctx = ctxFor(product({ presentationClosesTurn: true }), "INFOPRODUCT", { presentedProductIds: ["p1"] });
  r = JSON.parse(await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx));
  check("ya enviada: no cierra y no reenvía", r.alreadySent === true && ctx.turnClosed === undefined && ctx.outbox.length === 0);

  // 4. Streaming sin mensaje fijo: redacta el agente, no cierra.
  ctx = ctxFor(product({ presentationClosesTurn: true, presentationMessage: "" }), "STREAMER");
  r = JSON.parse(await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx));
  check("streaming sin mensaje fijo: no cierra", r.present === true && ctx.turnClosed === undefined);

  // 5. Streaming CON mensaje fijo: sí cierra.
  ctx = ctxFor(product({ presentationClosesTurn: true }), "STREAMER");
  await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx);
  check("streaming con mensaje fijo: cierra", ctx.turnClosed === tools.FICHA_CLOSES_TURN_REASON);

  // 6. Ficha automática (sin mensaje fijo) prendida: cierra.
  ctx = ctxFor(product({ presentationClosesTurn: true, presentationMessage: "", presentationFollowups: [] }));
  await tools.executeTool("enviar_ficha", { productId: "p1" }, ctx);
  check("ficha automática prendida: cierra", ctx.turnClosed === tools.FICHA_CLOSES_TURN_REASON && ctx.outbox.length === 1);

  // Vista previa del Copiloto.
  let pv = tools.buildFichaPreview(product());
  check("preview apagado: cierraTurno false, sin nota", pv.cierraTurno === false && !pv.notas.some((n) => /CIERRE PROPIO/.test(n)));
  pv = tools.buildFichaPreview(product({ presentationClosesTurn: true }));
  check("preview prendido con cierre: sin aviso", pv.cierraTurno === true && pv.notas.some((n) => /CIERRE PROPIO/.test(n)) && !pv.notas.some((n) => /^OJO/.test(n)));
  pv = tools.buildFichaPreview(product({ presentationClosesTurn: true, presentationFollowups: [] }));
  check("preview prendido sin pregunta: aviso", pv.notas.some((n) => /^OJO/.test(n)));
  pv = tools.buildFichaPreview(product({ presentationClosesTurn: true, presentationMessage: "" }), "STREAMER");
  check("preview streaming sin mensaje fijo: no aplica", pv.cierraTurno === false && pv.notas.some((n) => /NO aplica/.test(n)));

  console.log(`\n${ok} OK, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
