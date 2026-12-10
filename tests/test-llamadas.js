process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const root = process.argv[2] + "/dist/src";
const c = require(root + "/lib/smstools-client.js");
const cs = require(root + "/modules/agent/call-status.js");
const conv = require(root + "/modules/agent/conversation.service.js");
const perm = require(root + "/modules/copilot/copilot-permissions.js");
let ok = 0, bad = 0;
const eq = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), "≠", JSON.stringify(want)); } };

// Parser del resultado
eq("json plano", c.parseCallWebhook({ type: "whatsapp_call", id: "CALL_AB12", phone: "+51 999 111 222", status: "answered", timestamp: 1 }), { callId: "CALL_AB12", phone: "51999111222", status: "answered", account: null });
eq("data anidado", c.parseCallWebhook({ type: "whatsapp_call", data: { id: "CALL_X", phone: "+51999", status: "MISSED", unique: "u1" } }), { callId: "CALL_X", phone: "51999", status: "missed", account: "u1" });
eq("data[] plano", c.parseCallWebhook({ type: "whatsapp_call", "data[id]": "CALL_Y", "data[phone]": "51999", "data[status]": "declined" }), { callId: "CALL_Y", phone: "51999", status: "declined", account: null });
eq("rejected", c.parseCallWebhook({ type: "WhatsApp_Call", data: { id: "CALL_Z", phone: "1", status: "rejected" } }).status, "rejected");
eq("estado raro", c.parseCallWebhook({ type: "whatsapp_call", data: { id: "CALL_Z", status: "busy" } }), null);
eq("sin estado", c.parseCallWebhook({ type: "whatsapp_call", data: { id: "CALL_Z" } }), null);
eq("id que no es llamada", c.parseCallWebhook({ type: "whatsapp_call", data: { id: "123", status: "missed" } }), null);
eq("otro tipo", c.parseCallWebhook({ type: "whatsapp", data: { id: "CALL_Z", status: "missed" } }), null);
eq("vacío", c.parseCallWebhook(null), null);
// La barrera reconoce el tipo aunque el parser devuelva null
eq("webhookType", c.webhookType({ type: "WHATSAPP_CALL" }), "whatsapp_call");
// El aviso de siempre sigue siendo un mensaje normal con wamid CALL_
const notice = c.parseInboundWebhook({ type: "whatsapp", data: { id: "61027", wamid: "CALL_00608", phone: "+51999111222", message: "📞 Te estoy llamando" } });
eq("aviso: texto", notice.text, "📞 Te estoy llamando");
eq("aviso: es llamada", c.isCallId(notice.wamid), true);
eq("isCallId normal", c.isCallId("3EB0ABC"), false);
eq("isCallId null", c.isCallId(null), false);

// Reglas
eq("inicial rechaza", cs.initialCallStatus(true), "rejected");
eq("inicial no rechaza", cs.initialCallStatus(false), "ringing");
eq("aviso dispara turno si rechaza", cs.callNoticeStartsTurn(true), true);
eq("aviso NO dispara turno si no rechaza", cs.callNoticeStartsTurn(false), false);
for (const [prev, res, want] of [
  ["ringing", "answered", false], ["ringing", "missed", true], ["ringing", "declined", true], ["ringing", "rejected", false],
  ["rejected", "answered", false], ["rejected", "missed", false], ["rejected", "declined", false], ["rejected", "rejected", false],
  ["missed", "missed", false], [null, "missed", false], [undefined, "declined", false],
]) eq(`turno ${prev}→${res}`, cs.callResultStartsTurn(prev, res), want);

// Historial
const h = (callStatus, role = "USER") => conv.historyMessageFor({ role, message: "📞 Te estoy llamando", mediaUrl: null, mediaType: null, fileName: null, quotedPreview: null, callStatus }).content;
eq("historial rejected", h("rejected"), "[el cliente intentó llamar por WhatsApp; la llamada no fue atendida]");
eq("historial missed", h("missed"), "[el cliente intentó llamar por WhatsApp; la llamada no fue atendida]");
eq("historial declined", h("declined"), "[el cliente intentó llamar por WhatsApp; la llamada no fue atendida]");
eq("historial answered", h("answered"), "[el cliente llamó por WhatsApp y una persona del negocio atendió la llamada]");
eq("historial ringing", h("ringing"), "[el cliente está llamando por WhatsApp]");
eq("historial antiguo (sin estado)", h(null), "📞 Te estoy llamando");
eq("historial mensaje normal", conv.historyMessageFor({ role: "USER", message: "hola", mediaUrl: null, mediaType: null, fileName: null, quotedPreview: null }).content, "hola");
eq("historial no USER", h("rejected", "ASSISTANT"), "📞 Te estoy llamando");

// Permisos del Copiloto
eq("lectura sin args", perm.isReadCall("configurar_llamadas_whatsapp", {}), true);
eq("escritura false", perm.isReadCall("configurar_llamadas_whatsapp", { rechazar: false }), false);
eq("escritura true", perm.isReadCall("configurar_llamadas_whatsapp", { rechazar: true }), false);
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);
