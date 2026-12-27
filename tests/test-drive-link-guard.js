process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const base = process.argv[2] + "/dist/src/";
const G = require(base + "modules/drive/drive-link-guard.js");
const D = require(base + "lib/google-drive.js");
let ok = 0, bad = 0; const t = (n, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", n, JSON.stringify(got), JSON.stringify(want)); } };

// --- 1. Links de archivos en el texto (chat real de Pack Digital, 27-dic-2026)
const A = "1tAo6l1S87x20Ts2dVkLl8E5QwKfYT8Qi", B = "1vVLBfJtctGghNjIJOeRNAIyMx-awz-aI";
const real = `te paso una muestra de los yennys:\n\nhttps://drive.google.com/file/d/${B}/view\n\nal pagar te llega el pack completo`;
t("detecta el link del archivo", G.driveFileIdsIn(real), [B]);
t("dos links, sin repetir", G.driveFileIdsIn(`a https://drive.google.com/file/d/${A}/view b https://drive.google.com/file/d/${B}/view?usp=sharing c https://drive.google.com/file/d/${A}/view`), [A, B]);
t("formato open?id=", G.driveFileIdsIn(`https://drive.google.com/open?id=${A}`), [A]);
t("formato uc?export=download&id=", G.driveFileIdsIn(`https://drive.google.com/uc?export=download&id=${A}`), [A]);
t("una carpeta no es un archivo", G.driveFileIdsIn("https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv"), []);
t("texto sin links", G.driveFileIdsIn("hola amigo"), []);
t("texto vacío", G.driveFileIdsIn(null), []);
t("quita el link y la línea vacía", G.stripDriveFileLinks(real, new Set([B])), { text: "te paso una muestra de los yennys:\n\nal pagar te llega el pack completo", removed: 1 });
t("solo quita los pedidos", G.stripDriveFileLinks(`uno https://drive.google.com/file/d/${A}/view\ndos https://drive.google.com/file/d/${B}/view`, new Set([A])), { text: `uno\ndos https://drive.google.com/file/d/${B}/view`, removed: 1 });
t("nada que quitar", G.stripDriveFileLinks(real, new Set([A])), { text: real, removed: 0 });
t("texto que era solo el link queda vacío", G.stripDriveFileLinks(`👉 https://drive.google.com/file/d/${A}/view`, new Set([A])).text, "");

// --- 2. Ya se le adjuntó: otro de la misma carpeta
const sib = [{ id: "a", name: "1" }, { id: "b", name: "2" }, { id: "c", name: "3" }, { id: "d", name: "doc" }];
const vid = (e) => e.id !== "d";
t("el siguiente de la carpeta", G.pickSiblingVideo(sib, "a", ["a"], vid)?.id, "b");
t("salta los ya enviados", G.pickSiblingVideo(sib, "a", ["a", "b"], vid)?.id, "c");
t("si era el último, vuelve al primero libre", G.pickSiblingVideo(sib, "c", ["c"], vid)?.id, "a");
t("no elige lo que no es video", G.pickSiblingVideo(sib, "c", ["a", "b", "c"], vid), null);
t("carpeta sin otros", G.pickSiblingVideo([{ id: "a", name: "1" }], "a", ["a"], vid), null);

// --- 3. Búsqueda sin relleno
t("caso real", G.cleanDriveQuery("A ver enséñame mix recuerdos de la bella luz en video remix"), "mix recuerdos bella luz video remix");
t("conserva artista y título", G.cleanDriveQuery("recuerdos bella luz"), "recuerdos bella luz");
t("pedido con verbo", G.cleanDriveQuery("¿Tienes algo de Corazón Serrano?"), "corazon serrano");
t("todo relleno: no queda vacío", G.cleanDriveQuery("a ver que hay"), "a ver que hay");
t("vacío", G.cleanDriveQuery(""), "");
// El archivo real debe quedar por encima de otro tema del mismo artista.
const q = G.cleanDriveQuery("A ver enséñame mix recuerdos de la bella luz en video remix");
const path = "Remixes 2026 / Cumbia / ";
const target = D.fuzzyScore(q, "130 - La Bella Luz - Mix Recuerdos [R.C.S EDITS].mp4", path + "130 - La Bella Luz - Mix Recuerdos [R.C.S EDITS].mp4");
const other = D.fuzzyScore(q, "095 - La Bella Luz - Amor Prohibido.mp4", path + "095 - La Bella Luz - Amor Prohibido.mp4");
t("el Mix Recuerdos puntúa más que otro tema del artista", target > other, true);

// --- 4. «No lo tengo»
t("caso real", G.deniesHavingIt("Vamos por partes: no tengo ese remix de La Bella Luz en la muestra"), true);
t("no encontré", G.deniesHavingIt("no encontré una carpeta de membresía mexicana como tal"), true);
t("no veo", G.deniesHavingIt("No veo una carpeta de membresía mexicana 2026"), true);
t("no lo tenemos", G.deniesHavingIt("ese tema no lo tenemos amigo"), true);
t("no viene", G.deniesHavingIt("ese artista no viene en el pack"), true);
t("no hay problema: no es negativa", G.deniesHavingIt("no hay problema amigo, te espero"), false);
t("no hay apuro", G.deniesHavingIt("tranquilo, no hay apuro"), false);
t("no hay mensualidad", G.deniesHavingIt("es un solo pago, no hay mensualidades"), false);
t("no tiene fecha de vencimiento", G.deniesHavingIt("No tiene fecha de vencimiento, es de por vida"), false);
t("respuesta normal", G.deniesHavingIt("claro, aquí tienes una muestra"), false);
t("vacío", G.deniesHavingIt(""), false);
t("la nota lleva la búsqueda y el resultado", /bella luz/.test(G.driveDenialRetryNote("bella luz", '{"total":3}', true)) && /"total":3/.test(G.driveDenialRetryNote("bella luz", '{"total":3}', true)), true);

// --- 5. Muestra prometida sin adjunto y etiqueta escrita como texto
const real5 = 'si, las tiene amigo..\n\nte paso una muestra de andas en mi cabeza 👇\n\n[ENVIAR MUESTRA]\n\nlo quieres ya? te llega el pack completo';
const sp = G.stripSendPlaceholders(real5);
t("caso real: quita la etiqueta", sp.removed, 1);
t("caso real: no queda el corchete", /\[/.test(sp.text), false);
t("caso real: conserva el resto", /te paso una muestra/.test(sp.text) && /lo quieres ya/.test(sp.text), true);
t("[ADJUNTAR VIDEO]", G.stripSendPlaceholders("mira\n[ADJUNTAR VIDEO]").removed, 1);
t("corchete normal en minúsculas se queda", G.stripSendPlaceholders("130 - Mix [edit]").removed, 0);
t("corchete dentro de una frase se queda", G.stripSendPlaceholders("el tema [VIDEO REMIX] viene en el pack").removed, 0);
t("sin corchetes", G.stripSendPlaceholders("hola amigo").text, "hola amigo");
t("promesa: te paso una muestra", G.promisesAttachment(real5), true);
t("promesa: te mando el video", G.promisesAttachment("te mando el video ahorita"), true);
t("promesa: te dejo otro karaoke", G.promisesAttachment("te dejo otro karaoke 👇"), true);
t("no es promesa: te paso el numero", G.promisesAttachment("lo quieres ya? te paso el numero y te llega al toque"), false);
t("no es promesa: respuesta normal", G.promisesAttachment("si, viene en el pack"), false);
const hits5 = [
  { id: "a", name: "100 - Chino y Nacho - Mi Niña Bonita.mp4" },
  { id: "b", name: "098 - Chino y Nacho ft Daddy Yankee - Andas En Mi Cabeza.mp4" },
];
t("elige el que nombró el agente", G.pickPromisedFile(hits5, real5).id, "b");
t("empate: el primero", G.pickPromisedFile(hits5, "te paso una muestra").id, "a");
t("sin archivos", G.pickPromisedFile([], real5), null);
console.log(`${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
