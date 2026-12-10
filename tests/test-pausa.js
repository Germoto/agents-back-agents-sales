process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const r = require(process.argv[2] + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (s, want) => { if (r.isInternalNote(s) === want) ok++; else { bad++; console.log("FALLA", want, s); } };
[
 "Hay una pausa programada, así que dejo el seguimiento para las 6 de la tarde.",
 "Ya hay una pausa activa, no hace falta nada más.",
 "El seguimiento ya está programado para mañana.",
 "El seguimiento quedó pospuesto hasta el sábado.",
 "Dejo el seguimiento pospuesto.",
].forEach((s) => t(s, true));
[
 "dale.. te escribo a las 6 de la tarde entonces 👍",
 "vale amigo.. te escribo el sabado entonces",
 "te paso el codigo de seguimiento de tu pedido apenas salga",
 "puedes hacer el seguimiento de tu envio en la web de shalom",
 "el sistema trae recordatorios automaticos y seguimiento de clientes",
 "hacemos una pausa al mediodia, atendemos de 9 a 1 y de 3 a 7",
 "dale.. cuando quieras me avisas y te paso los datos para el pago",
 "ok, quedamos asi.. cualquier cosa me escribes",
].forEach((s) => t(s, false));
console.log(`${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);
