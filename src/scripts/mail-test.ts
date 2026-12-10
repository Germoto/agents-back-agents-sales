/**
 * Correo de prueba: comprueba la configuración SMTP de la plataforma.
 *   npm run mail:test -- destino@correo.com
 * (dentro del contenedor: docker exec sales-backend npm run mail:test -- destino@correo.com)
 * Primero conecta y se autentica; luego envía un correo. Nunca imprime la contraseña.
 */
import { mailerInfo, sendMail, verifyMailer } from "../lib/mailer";
import { flushSentCopies, sentCopyInfo } from "../lib/mail-sent-copy";

async function main() {
  const to = (process.argv[2] ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    console.error("Uso: npm run mail:test -- destino@correo.com");
    process.exit(2);
  }
  const info = mailerInfo();
  console.log("Configuración:");
  console.log(`  servidor   ${info.host || "(vacío)"}:${info.port} (${info.tlsImplicito ? "TLS implícito" : "STARTTLS"})`);
  console.log(`  usuario    ${info.usuario || "(sin autenticación)"}`);
  console.log(`  contraseña ${info.claveDefinida ? "definida" : "NO definida"}`);
  console.log(`  remitente  ${info.remitente || "(vacío)"}`);
  console.log(`  replyTo    ${info.replyTo ?? "(ninguno)"}`);
  const copy = sentCopyInfo();
  console.log(`  enviados   ${copy.enabled ? `copia por IMAP en ${copy.host}:${copy.port}, carpeta ${copy.carpeta}` : "sin copia (MAIL_SAVE_SENT apagado)"}`);

  console.log("\n1/2 Conexión y autenticación…");
  await verifyMailer();
  console.log("    OK");

  console.log(`2/2 Enviando a ${to}…`);
  const when = new Date().toISOString();
  await sendMail({
    to,
    subject: "FlowApp: correo de prueba",
    html: `<p>Este es un correo de prueba de FlowApp.</p><p>Si lo recibiste, el envío por <b>${info.host}</b> funciona.</p><p style="color:#777;font-size:12px">Enviado ${when}</p>`,
    text: `Este es un correo de prueba de FlowApp. Si lo recibiste, el envío por ${info.host} funciona. Enviado ${when}`,
  });
  console.log("    OK: el servidor aceptó el correo. Revisa la bandeja (y spam) del destino.");
  if (copy.enabled) {
    // La copia va aparte del envío: aquí se espera para no cortar el proceso antes.
    await flushSentCopies();
    console.log(`    Copia en enviados: carpeta ${sentCopyInfo().carpeta}. Si falló, el motivo sale arriba como aviso de [mailer].`);
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    const e = err as { message?: string; code?: string; responseCode?: number };
    console.error(`\nFALLÓ: ${e.message ?? err}${e.code ? ` [${e.code}]` : ""}${e.responseCode ? ` (respuesta ${e.responseCode})` : ""}`);
    process.exit(1);
  },
);
