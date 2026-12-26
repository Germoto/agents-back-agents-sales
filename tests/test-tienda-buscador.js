// Buscador de la tienda «¿Está tu canción?»: solo nombres, tolerante a errores leves, sin falsos parecidos.
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const S = require(root + "/dist/src/modules/storefront/store-song-search.js");
const J = require(root + "/dist/src/modules/storefront/store-journey.service.js");
const P = require(root + "/dist/src/modules/agent/agent-prompt.js");
const G = require(root + "/dist/src/lib/google-drive.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };

(async () => {
  const BASE = "PACK VIDEOS MUSICALES DJ / 01 - REMIXES 2026 (NUEVO) / 01 - CUMBIA / ";
  const f = (name, path) => ({ id: "drive-id-" + name, name, mimeType: "video/mp4", size: 1, isFolder: false, parentId: "carpeta-secreta", path: (path ?? BASE) + name, pathNorm: G.normalizeText((path ?? BASE) + name), words: [], depth: 3, rootRefId: "raiz" });
  const idx = [
    f("088 - Que te Perdone Dios - Corazón Serrano.mp4"),
    f("088 - Que te Perdone Dios IO - Corazón Serrano.mp4"),
    f("090 - Corazon Serrano - Mix La Trampa [DVJ ZOOM].mp4"),
    f("084 - EL SECRETO - Grupo 5.mp4"),
    f("084 - Grupo Niche - Eres [DVJ ZOOM].mp4", "PACK VIDEOS MUSICALES DJ / 01 - REMIXES 2026 (NUEVO) / 03 - SALSA / "),
    f("Maria De Los Angeles - Ojos Azules.mp4"),
    f("Ricky Martin feat Los Angeles Azules & Tini - Vuelve.mp4"),
    f("Yandel feat Pitbull & Chacal - Ay Mi Dios.mp4"),
    f("El Chombo - Chacarron.mp4"),
    f("ALGUIEN QUE TE AMABA - Karol G.mp4"),
    f("James Blunt - You are Beautiful - Dj Karoz.mp4"),
    f("Daddy Yankee - Rompe [Julinho Dj] IO.mp4"),
    f("Soda Stereo - Persiana Americana (Coro).mp4"),
    f("Privado - No mostrar.mp4", "PACK VIDEOS MUSICALES DJ / 99 - INTERNO / "),
    { ...f("01 - CUMBIA"), isFolder: true },
  ];
  const cfg = { examples: 4, showFolder: true, excludeFolders: [] };
  const R = (q, c = cfg) => S.searchSongsInIndex(idx, q, c);

  // ---------- encuentra lo que debe
  t("error leve de tipeo: «corason serrano» encuentra Corazón Serrano", [R("corason serrano").total, R("corazon serrano").total, R("CORAZÓN SERRANO").total], [2, 2, 2]);
  t("las versiones de un mismo tema (IO, coro) cuentan una vez", R("que te perdone dios").total, 1);
  t("los números cuentan: «grupo 5» no trae a Grupo Niche", [R("grupo 5").total, R("grupo 5").ejemplos[0].nombre], [1, "EL SECRETO - Grupo 5"]);
  t("las palabras deben ir seguidas si hay una frase exacta", [R("los angeles azules").total, R("los angeles azules").ejemplos[0].nombre], [1, "Ricky Martin feat Los Angeles Azules & Tini - Vuelve"]);
  t("lo exacto gana a lo parecido: «karol g» no trae a Dj Karoz", R("karol g").ejemplos.map((e) => e.nombre), ["ALGUIEN QUE TE AMABA - Karol G"]);
  t("sin parecidos forzados: «chacalon» no es Chacal ni Chacarron", R("chacalon").total, 0);
  t("otro error leve: «daddy yanke» y «soda estereo»", [R("daddy yanke").total, R("soda estereo").total], [1, 1]);
  t("aún escribiendo: «corazo»", R("corazo").total, 2);
  t("por género (carpeta): «salsa» trae lo de esa carpeta", [R("salsa").total, R("salsa").ejemplos[0].nombre], [1, "Grupo Niche - Eres"]);
  t("lo que no está", [R("xyzqwk").total, R("xyzqwk").ejemplos], [0, []]);

  // ---------- qué se muestra
  const ex = R("corazon serrano").ejemplos[0];
  t("nombre limpio: sin extensión, sin número de orden, sin etiquetas", [ex.nombre, S.songDisplayName("090 - 096 Corazón Serrano - Mix La Trampa [NangaE_] #20.mp4"), S.songDisplayName("mi_tema_final.mp3")], ["Que te Perdone Dios - Corazón Serrano", "Corazón Serrano - Mix La Trampa #20", "mi tema final"]);
  t("carpeta: las dos últimas, sin su número de orden", [ex.carpeta, S.songFolder("A / 02 - B / 21. CUMBIA & TEX-MEX / x.mp4", "x.mp4")], ["REMIXES 2026 (NUEVO) › CUMBIA", "B › 21. CUMBIA & TEX-MEX"]);
  t("sin género si el negocio lo apaga", R("corazon serrano", { ...cfg, showFolder: false }).ejemplos[0].carpeta, null);
  t("número de ejemplos configurable", [R("corazon", { ...cfg, examples: 1 }).ejemplos.length, R("corazon", { ...cfg, examples: 1 }).total], [1, 2]);
  const all = JSON.stringify([R("corazon serrano"), R("privado"), R("salsa")]);
  t("NUNCA sale un id, un link ni un tipo de archivo de Drive", [/drive-id|carpeta-secreta|raiz|http|mimeType|video\/mp4|parentId/.test(all), Object.keys(R("salsa").ejemplos[0])], [false, ["nombre", "carpeta"]]);
  t("las carpetas no son temas", R("cumbia").ejemplos.some((e) => e.nombre === "CUMBIA"), false);
  t("carpetas excluidas no aparecen", [R("privado").total, R("privado", { ...cfg, excludeFolders: ["99 - INTERNO"] }).total], [1, 0]);

  // ---------- búsqueda limpia
  t("mínimo 3 letras", [S.cleanSongQuery("ab"), S.cleanSongQuery("  "), S.cleanSongQuery(null), S.cleanSongQuery("g 5"), S.cleanSongQuery("Corazón  Serrano!!")], [null, null, null, null, "corazon serrano"]);
  t("tope de largo", S.cleanSongQuery("a".repeat(200)).length, 60);
  t("palabras: números sí, letras sueltas no", [S.songTokens("Grupo 5"), S.songTokens("karol g"), S.songTokens("Armonía 10")], [["grupo", "5"], ["karol"], ["armonia", "10"]]);

  // ---------- configuración por producto
  const d = S.songSearchOf(undefined);
  t("apagado por defecto, con textos de fábrica", [d.enabled, d.examples, d.showFolder, d.position, d.title], [false, 4, true, "after_samples", "¿Está tu canción? Búscala aquí"]);
  const c = S.songSearchOf({ enabled: true, title: "  ¿Tienes mi tema?  ", examples: 99, position: "rara", showFolder: false, excludeFolders: ["INTERNO", "", 5] });
  t("valores fuera de rango vuelven a lo de fábrica", [c.enabled, c.title, c.examples, c.position, c.showFolder, c.excludeFolders], [true, "¿Tienes mi tema?", 4, "after_samples", false, ["INTERNO"]]);
  t("posiciones válidas", ["after_video", "after_samples", "before_checkout"].map((p) => S.songSearchOf({ position: p }).position), ["after_video", "after_samples", "before_checkout"]);
  t("no se guarda nada si está apagado y sin cambios", [S.sanitizeSongSearch({}), S.sanitizeSongSearch(null), S.sanitizeSongSearch({ enabled: true }).enabled, S.sanitizeSongSearch({ enabled: false, title: "Otro" }).title], [null, null, true, "Otro"]);

  // ---------- recorrido y contexto del agente
  t("la búsqueda queda en el recorrido, con su resultado", [J.journeyLabel({ type: "SONG_SEARCH", meta: { title: "corazon serrano", index: "30" } }, null), J.journeyLabel({ type: "SONG_SEARCH", meta: { title: "chacalon", index: "0" } }, null), J.journeyLabel({ type: "SEARCH_WA", meta: { title: "chacalon" } }, null), J.journeyLabel({ type: "SEARCH_BUY", meta: {} }, null)], ["Buscó «corazon serrano» (30 resultados)", "Buscó «chacalon» (sin resultado)", "Escribió por WhatsApp desde el buscador: «chacalon»", "Tocó «Comprar» desde el buscador"]);
  t("el navegador no puede inventar búsquedas", J.journeyRows("c1", "s1", [{ type: "SONG_SEARCH" }, { type: "SEARCH_BUY" }, { type: "SEARCH_WA" }], { visitorId: "v1", customerId: null, toMeta: false }).map((r) => r.type), ["SEARCH_BUY", "SEARCH_WA"]);
  t("el agente sabe qué buscó", [P.webSearchLineForTest({ webSearches: ["corazon serrano", "grupo 5"] }), P.webSearchLineForTest({ webSearches: [] }), P.webSearchLineForTest({})], ["BUSCÓ EN LA TIENDA WEB: «corazon serrano», «grupo 5». Es lo que le interesa: tenlo en cuenta si pregunta por contenido o canciones.", null, null]);

  // ---------- guardado: el validador conserva el buscador y la herramienta avisa lo que descarta
  const Z = require(root + "/dist/src/modules/storefront/storefront.schemas.js");
  const C = require(root + "/dist/src/modules/copilot/copilot.controller.js");
  const PID = "28dc8e16-82e1-47d3-9195-fd2fe52a25d1";
  const pz = Z.updateStorefrontConfigSchema.safeParse({ productOverrides: { [PID]: { songSearch: { enabled: true, title: "Busca" }, inventado: 1 } } });
  t("el validador conserva songSearch", [pz.success, pz.data.productOverrides[PID].songSearch], [true, { enabled: true, title: "Busca" }]);
  t("null quita el buscador sin romper", Z.updateStorefrontConfigSchema.safeParse({ productOverrides: { [PID]: { songSearch: null } } }).success, true);
  const sent = { [PID]: { songSearch: { enabled: true, titulo: "x" }, inventado: 1 } };
  const av = C.droppedOverrideFields(sent, pz.data.productOverrides, {});
  t("avisa campo inexistente, ajuste mal escrito y buscador que no quedó encendido", [av.length, /inventado/.test(av[0]), /titulo/.test(av[1]), /NO quedó encendido/.test(av[2])], [3, true, true, true]);
  t("sin avisos cuando todo se guardó", C.droppedOverrideFields({ [PID]: { songSearch: { enabled: true } } }, { [PID]: { songSearch: { enabled: true } } }, { [PID]: { songSearch: { enabled: true } } }), []);
  t("sin productOverrides no hay avisos", C.droppedOverrideFields(undefined, undefined, {}), []);

  console.log(`tienda buscador: ${ok} ok, ${bad} fallas`); process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
