// Guardia de Drive «no lo tengo sin buscar»: solo actúa si el cliente pidió algo concreto.
// Caso real (Pack Digital, 28-dic-2026): «una consulta los mixds son actuales?» disparó una
// búsqueda de la frase entera y el bot mandó una muestra que nadie pidió.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const G = require(root + "/dist/src/modules/drive/drive-link-guard.js");
const O = require(root + "/dist/src/lib/openai.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const call = (args) => ({ toolCalls: [{ function: { name: G.DRIVE_REQUEST_TOOL, arguments: typeof args === "string" ? args : JSON.stringify(args) } }] });

// ---- Lectura de la respuesta de la revisión (pura)
const general = "Una consulta los mixds son actuales\n?";
t("pregunta general: no pidió nada", G.parseDriveRequest(call({ pide_algo_concreto: false, termino: "" }), general), null);
t("la IA dice que sí pero inventa el nombre: se descarta", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "Grupo 5" }), general), null);
t("la IA devuelve la frase entera de relleno: sin palabras útiles no se confía", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "" }), general), null);
t("pidió un artista", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "La Bella Luz" }), "tienes algo de la bella luz?"), "bella luz");
t("pidió un género", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "salsa" }), "hay salsa actual?"), "salsa");
t("nombre corregido por la IA, mitad de palabras presentes", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "Grupo Cinco" }), "tienes del grupo 5?"), "grupo cinco");
t("sin llamada a la herramienta", G.parseDriveRequest({ toolCalls: [] }, general), null);
t("respuesta nula (demora)", G.parseDriveRequest(null, general), null);
t("argumentos rotos", G.parseDriveRequest(call("{no es json"), general), null);
t("sin el sí explícito", G.parseDriveRequest(call({ termino: "salsa" }), "hay salsa?"), null);
t("término largo se recorta", G.parseDriveRequest(call({ pide_algo_concreto: true, termino: "salsa " + "x".repeat(200) }), "salsa")?.length <= 80, true);

// ---- La nota del reintento pide contestar y no mandar muestras por su cuenta
const note = G.driveDenialRetryNote("bella luz", '{"total":3}', true);
t("la nota nombra lo que pidió el cliente", /«bella luz»/.test(note), true);
t("la nota pide contestar la pregunta", /contesta lo que el cliente preguntó/.test(note), true);
t("la nota limita el envío a lo pedido", /SOLO si el cliente la pidió/.test(note), true);
t("la nota ya no ordena enviar siempre", /envíaselo con enviar_archivo_drive/.test(note), false);

// ---- La revisión con IA: fallo, demora o respuesta rara = la guardia no actúa
(async () => {
  const R = require(root + "/dist/src/modules/agent/agent-runtime.js");
  const ctx = { companyId: "c1", conversationId: "v1", config: { openai: { apiKey: "k", model: "m", baseUrl: undefined } } };
  let sentMessages = null, forced = null;
  O.chatCompletion = async (a) => { sentMessages = a.messages; forced = a.toolChoice?.function?.name; return call({ pide_algo_concreto: false, termino: "" }); };
  t("caso real: pregunta general, la guardia no actúa", await R.driveRequestOf(ctx, general), null);
  t("la revisión recibe el mensaje del cliente", /mixds son actuales/.test(sentMessages?.[1]?.content ?? ""), true);
  t("la revisión obliga a usar la herramienta", forced, G.DRIVE_REQUEST_TOOL);
  O.chatCompletion = async () => call({ pide_algo_concreto: true, termino: "Bella Luz" });
  t("pedido concreto: devuelve solo el nombre", await R.driveRequestOf(ctx, "amigo tienes de la bella luz"), "bella luz");
  O.chatCompletion = async () => { throw new Error("caída"); };
  t("la IA falla: la guardia no actúa", await R.driveRequestOf(ctx, "tienes de la bella luz"), null);
  O.chatCompletion = async () => ({ content: "sí pide", toolCalls: [] });
  t("la IA responde texto: la guardia no actúa", await R.driveRequestOf(ctx, "tienes de la bella luz"), null);
  let called = 0; O.chatCompletion = async () => { called++; return call({ pide_algo_concreto: true, termino: "x" }); };
  t("sin texto del cliente no se consulta", await R.driveRequestOf(ctx, "  "), null);
  t("sin clave de IA no se consulta", await R.driveRequestOf({ ...ctx, config: { openai: { apiKey: "" } } }, "salsa"), null);
  t("ninguna de las dos llamó a la IA", called, 0);
  console.log(`guardia-drive-pedido: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
