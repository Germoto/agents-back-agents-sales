process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const r = require(process.argv[2] + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (got === want) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got)); } };
const real1 = 'Los mensajes que te llegaron mientras respondía, con el contexto: el cliente pidió "nombres" de las canciones y yo ya le mandé ejemplos, así que no hace falta repetirlo.\n\nSin embargo, mi respuesta debe ser solo para el cliente, y no tiene una pregunta nueva que contestar. Por eso lo correcto es dejar el turno en silencio.\n\nSIN_RESPUESTA';
const real2 = "Mensaje recibido. Como el cliente no ha escrito nada nuevo después de mi último mensaje, no hay nada que responder.\n\nSIN_RESPUESTA";
// Texto que termina en el token = silencio
for (const [n, x] of [["real1", real1], ["real2", real2], ["negrita", "ya está cubierto\n\n**SIN_RESPUESTA**"], ["punto", "nada nuevo\nSIN_RESPUESTA."], ["cursiva", "nada nuevo\n_SIN_RESPUESTA_"], ["espacios", "nada nuevo\n\n  SIN_RESPUESTA  \n\n"]]) {
  t("fin " + n, r.endsWithNoReplyToken(x), true);
  t("reply " + n, r.finalReply(x), "");
  t("nota " + n, r.isInternalNote(x), true);
}
// Token solo: igual que siempre
for (const x of ["SIN_RESPUESTA", "*SIN_RESPUESTA*", "SIN_RESPUESTA.", " SIN_RESPUESTA\n"]) { t("solo " + x, r.finalReply(x), ""); t("solo-fin " + x, r.endsWithNoReplyToken(x), false); }
// Token en otra parte (no al final): no es silencio directo, pero sí comentario interno (no sale)
const mid = ["SIN_RESPUESTA\n\ndale, te espero", "Respondo SIN_RESPUESTA porque ya lo cubrí", "dale\nSIN_RESPUESTA porque ya está\nlisto"];
for (const x of mid) { t("mid-fin " + x, r.endsWithNoReplyToken(x), false); t("mid-nota " + x, r.isInternalNote(x), true); t("mid-reply " + x, r.finalReply(x) !== "", true); }
// Narración del turno sin el token
for (const x of ["Lo correcto es dejar el turno en silencio.", "Mi respuesta debe ser solo para el cliente.", "Los mensajes llegaron mientras respondía, ya está cubierto."]) t("narr " + x, r.isInternalNote(x), true);
// Mensajes normales: salen intactos
const keep = ["dale.. te dejo un mix de orquesta\ncon nombre real: Mix Adolescents Orquesta 2014 https://drive.google.com/file/d/abc/view\n\nhay +2 mil archivos de salsa.. te animas a llevarlo? 🎧", "dale, aqui espero", "son S/ 10 (pago único)", "Listo 👍", "sin respuesta del banco todavía, te aviso", "mientras tanto te dejo la muestra", "te respondo en un momento", "mi respuesta es sí, sí hay stock", "en silencio no funciona, necesita internet"];
for (const k of keep) { t("keep-nota " + k, r.isInternalNote(k), false); t("keep-reply " + k, r.finalReply(k), k); t("keep-fin " + k, r.endsWithNoReplyToken(k), false); }
console.log(`OK ${ok} FALLAS ${bad}`);
{
  let ok2 = 0, bad2 = 0; const t2 = (n, g, w) => { if (g === w) ok2++; else { bad2++; console.log("FALLA", n, JSON.stringify(g)); } };
  for (const x of ["SIN_RESPUESTA", "*SIN_RESPUESTA*", "SIN_RESPUESTA.", "ya quedamos\n\nSIN_RESPUESTA", "(sin texto adicional)", "Sin respuesta"]) t2("silencio " + x, r.choseSilence(x), true);
  for (const x of ["", "   ", null, undefined, "dale, aqui espero", "Ok", "SIN_RESPUESTA\n\ndale, te espero"]) t2("no-silencio " + x, r.choseSilence(x), false);
  console.log(`choseSilence OK ${ok2} FALLAS ${bad2}`);
}
