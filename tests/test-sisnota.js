process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const R = require(process.argv[2] + "/dist/src/modules/agent/agent-runtime.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (g === w) ok++; else { bad++; console.log("FALLA", n, g, w); } };
// Los 3 casos reales
t("caso 7-dic 11:06", R.isInternalNote('Ese mensaje de sistema no lo escribió el cliente, así que no lo tomo en cuenta. Pero reviso tu último mensaje del chat: "Y por evento tendrías de acuerdo a ellos" es la pregunta pendiente.\n\n¿Lo llevas ya?'), true);
t("caso 7-dic 02:16", R.isInternalNote("Y no, el mensaje de sistema que llegó no es del cliente.. aca solo tengo lo que escribiste.\n\nTu pregunta ya la contestamos: trae criolla y festejo"), true);
t("caso 24-nov", R.isInternalNote("Hola, esta mensaje es un aviso del sistema y no lo escribió el cliente, así que no tengo nada nuevo que responder."), true);
t("nota del sistema", R.isInternalNote("Entendido, sigo la nota del sistema."), true);
// Mensajes normales que NO deben frenarse
for (const m of [
  "dale.. son S/ 10.. pagas por Yape / Plin 963337953 (Irving Molano)\nme mandas la captura por fa y te paso el acceso al instante",
  "Sobre eventos: el pack trae carpetas para quinceañero, boda, despedida y hora loca. ¿Lo llevas ya?",
  "Nuestro sistema de sonido incluye 2 parlantes y consola.",
  "El pack sirve para cualquier sistema operativo, Windows o Mac.",
  "Sí, el acceso es del cliente que compra, no se comparte.",
  "Apenas me mandes la captura del pago te entrego el acceso.",
  "Te envío la nota de venta por correo.",
]) t("normal: " + m.slice(0, 30), R.isInternalNote(m), false);
console.log(`test-sisnota: ${ok} OK, ${bad} fallas`); process.exit(bad ? 1 : 0);
