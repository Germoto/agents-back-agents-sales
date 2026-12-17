// Narración sobre el cliente: la explicación del modelo no debe salir al chat.
// Caso real (Pack Digital, 17-dic-2026): tras «el cliente escribió mientras respondías»
// el modelo contestó «El cliente no escribió un mensaje nuevo después de mi última
// respuesta, así que no hay nada que responder.» y le llegó al cliente.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const r = require(process.argv[2] + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (got === want) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got)); } };

const real = "El cliente no escribió un mensaje nuevo después de mi última respuesta, así que no hay nada que responder.";

// 1) El patrón de notas internas ahora la reconoce (en cualquier turno).
const notes = [
  real,
  "El cliente no envió nada nuevo.",
  "Como el cliente aún no ha escrito nada más, espero.",
  "El cliente todavía no mandó la captura, no hay nada que contestar.",
  "Ya lo cubrí, no hay nada más que responder.",
  "No llegó nada después de mi última respuesta.",
  "Tras mi último mensaje no hubo novedades.",
];
for (const x of notes) t("nota " + x, r.isInternalNote(x), true);

// 2) Narración: el texto empieza hablando DEL cliente con un verbo de conversación en pasado.
const narr = [
  real,
  "El cliente solo agradeció.",
  "El cliente ya dijo que paga en un momento.",
  "La clienta se despidió.",
  "El usuario no ha respondido todavía.",
  "*El cliente respondió «ok»*, no hace falta agregar nada.",
  "(El cliente solo saludó)",
  "El cliente me escribió «Eventos», que ya cubrí arriba.",
  "el cliente preguntó lo mismo que ya contesté",
];
for (const x of narr) t("narra " + x, r.narratesCustomer(x), true);

// 3) Mensajes legítimos: no son narración ni nota interna, y salen intactos.
const keep = [
  "perfecto para orquestas y dj.. trae carpetas de neon, fuego, luces y laser.. te paso el yape?",
  "no hay nada que pagar extra, el envio va incluido",
  "no hay nada que instalar, lo abres desde el drive",
  "El cliente paga con Yape desde tu panel y el sistema valida solo.",
  "El cliente final recibe su comprobante por WhatsApp.",
  "El usuario administrador crea las cuentas de tu equipo.",
  "la foto del cliente de la boda quedo increible, mira 👇",
  "dale, te escribi el link arriba.. avisame cuando pagues",
  "como te dije en mi ultimo mensaje, son 25 soles",
  "vale.. aqui espero 👍",
];
for (const k of keep) {
  t("keep-narra " + k, r.narratesCustomer(k), false);
  t("keep-nota " + k, r.isInternalNote(k), false);
  t("keep-reply " + k, r.finalReply(k), k);
}
// Vacíos
for (const x of ["", "   ", null, undefined]) t("vacio " + x, r.narratesCustomer(x), false);

console.log(`OK ${ok} FALLAS ${bad}`);
