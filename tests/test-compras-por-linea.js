// Líneas independientes: una compra hecha por una línea no cuenta en otra.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const C = require(root + "/dist/src/modules/agent/chat-receipt.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const d = (s) => new Date(s);
const MEGA = "mega", GUIA = "guia";
// Caso real (Pack Digital): compró el Megapack por la Principal el 17-oct; el 27-dic
// escribe a la Línea 2, cuyo chat nace ese día.
const oct = { id: "oct", validatedAt: d("2026-10-17T00:25:13Z"), createdAt: d("2026-10-17T00:24:53Z"), conversationId: null, productId: MEGA, productIds: [MEGA] };
const linea2 = d("2026-12-27T13:54:34Z");
const principal = d("2026-10-17T00:15:03Z");
const of = (o) => C.receiptsOfChat({ recordedIds: [], otherChatsRecordedIds: [], hasOtherChats: true, chatCreatedAt: linea2, conversationId: "L2", ...o }).map((r) => r.id);

t("compra antigua de la Principal no cuenta en la Línea 2", of({ receipts: [oct] }), []);
t("la misma compra sí cuenta en la Principal", of({ receipts: [oct], chatCreatedAt: principal, conversationId: "P" }), ["oct"]);
t("cliente con un solo chat: sus pagos antiguos son suyos", of({ receipts: [oct], hasOtherChats: false }), ["oct"]);
t("compras compartidas (interruptor encendido): cuentan todas", of({ receipts: [oct], shared: true }), ["oct"]);

// Pagos con el chat guardado: mandan sobre la fecha y sobre lo anotado.
const enL2 = { id: "l2", validatedAt: d("2026-12-27T15:00:00Z"), createdAt: d("2026-12-27T15:00:00Z"), conversationId: "L2", productId: MEGA, productIds: [MEGA] };
const enP = { id: "p", validatedAt: d("2026-12-28T10:00:00Z"), createdAt: d("2026-12-28T10:00:00Z"), conversationId: "P", productId: GUIA, productIds: [GUIA] };
t("pago guardado en este chat: cuenta", of({ receipts: [oct, enL2] }), ["l2"]);
t("pago guardado en otro chat no cuenta aunque sea posterior a este chat", of({ receipts: [enP] }), []);
t("pago guardado en otro chat no cuenta aunque el cliente lo tuviera anotado aquí", of({ receipts: [enP], recordedIds: ["p"] }), []);
t("la Principal ve el suyo y no el de la Línea 2", of({ receipts: [oct, enL2, enP], chatCreatedAt: principal, conversationId: "P" }), ["oct", "p"]);
t("pago sin chat guardado y anotado en otra línea: no cuenta", of({ receipts: [{ ...enL2, conversationId: null }], otherChatsRecordedIds: ["l2"], chatCreatedAt: principal, conversationId: "P" }), []);
t("sin pagos", of({ receipts: [] }), []);
// Pago antiguo sin chat guardado, hecho cuando ya existían los dos chats (7 casos reales):
// es del chat más nuevo, no de los dos.
const dic = { id: "dic", validatedAt: d("2026-12-27T15:11:08Z"), createdAt: d("2026-12-27T15:11:00Z"), conversationId: null, productId: MEGA, productIds: [MEGA] };
t("pago con los dos chats ya creados: cuenta en el más nuevo", of({ receipts: [dic], otherChatsCreatedAt: [principal] }), ["dic"]);
t("y no cuenta en el más antiguo", of({ receipts: [dic], chatCreatedAt: principal, conversationId: "P", otherChatsCreatedAt: [linea2] }), []);
t("anotado en el antiguo: vale ahí aunque exista uno más nuevo", of({ receipts: [dic], chatCreatedAt: principal, conversationId: "P", otherChatsCreatedAt: [linea2], recordedIds: ["dic"] }), ["dic"]);

t("productos de una lista de pagos, sin repetir", C.productIdsOf([oct, enP, { productId: null, productIds: [MEGA, "x"] }]), [MEGA, GUIA, "x"]);

// Reenviar la entrega: ¿dónde compró ese producto?
const ps = (mine, all, split) => ({ mine, all, split });
t("compró aquí: le corresponde", C.productLineStatus(ps([enL2], [oct, enL2], true), MEGA), "here");
t("compró solo por otra línea: se niega", C.productLineStatus(ps([], [oct], true), MEGA), "otherLine");
t("compró otro producto por otra línea: sin compra de este", C.productLineStatus(ps([], [enP], true), MEGA), "none");
t("sin ninguna compra", C.productLineStatus(ps([], [], false), MEGA), "none");
t("un solo chat o compras compartidas: nunca «otra línea»", C.productLineStatus(ps([oct], [oct], false), MEGA), "here");

// Atención humana: ¿el bot atiende en este chat a un número de la lista?
const m = (o) => C.mutedOnlyByOtherLine({ totalPurchases: 1, chatPurchases: 0, split: true, saleMutedHere: false, humanTag: false, advisorRecent: false, ...o });
t("en la lista por una compra en otra línea: el bot lo atiende aquí", m({}), true);
t("número puesto a mano, sin compras: sigue sin bot", m({ totalPurchases: 0 }), false);
t("compró en este chat: sigue en atención humana", m({ chatPurchases: 1 }), false);
t("un solo chat o compras compartidas: como siempre", m({ split: false }), false);
t("este chat quedó en atención humana por su propia venta", m({ saleMutedHere: true }), false);
t("chat derivado a un asesor: no se reactiva", m({ humanTag: true }), false);
t("un asesor escribió hace poco: no se reactiva", m({ advisorRecent: true }), false);
console.log(`${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
