process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const base = process.argv[2] + "/dist/src/";
const D = require(base + "modules/agent/delivery-optional.js");
let ok = 0, bad = 0; const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), JSON.stringify(want)); } };

(async () => {
  // --- regla del párrafo
  const msg = "✅ ¡Gracias por tu compra!\n\n📁 Tus packs en Drive:\nhttps://drive.google.com/x\n\n🎧 Tu app Drive Player:\nActívala aquí: {api.link}\n\nCualquier duda me escribes 🙌";
  t("quita el párrafo del medio con su título", D.stripActionParts(msg, "api"), { text: "✅ ¡Gracias por tu compra!\n\n📁 Tus packs en Drive:\nhttps://drive.google.com/x\n\nCualquier duda me escribes 🙌", removed: true });
  t("variable al inicio", D.stripActionParts("App: {api.link}\n\nDrive: https://d", "api"), { text: "Drive: https://d", removed: true });
  t("variable al final", D.stripActionParts("Drive: https://d\n\nApp: {api.link}", "api"), { text: "Drive: https://d", removed: true });
  t("varios párrafos con variable", D.stripActionParts("A {api.a}\n\nB\n\nC {api.data.c}\n\nD", "api"), { text: "B\n\nD", removed: true });
  t("línea en blanco con espacios también separa", D.stripActionParts("A\n  \nB {api.x}\n\t\nC", "api"), { text: "A\n\nC", removed: true });
  t("todo dependía de la acción: queda vacío", D.stripActionParts("Tu licencia: {api.license}", "api"), { text: "", removed: true });
  t("un solo párrafo con título y variable se va entero", D.stripActionParts("Gracias\nTu app: {api.link}", "api"), { text: "", removed: true });
  const plain = "Hola {nombre} 👋\n\n\n{Gracias|Mil gracias}\nhttps://drive.google.com/x  ";
  t("sin variables de la acción no cambia nada", D.stripActionParts(plain, "api"), { text: plain, removed: false });
  t("prefijo propio de la acción", D.stripActionParts("Drive\n\nLicencia {demo.license}", "demo"), { text: "Drive", removed: true });
  t("prefijo con punto", D.stripActionParts("Drive\n\nLicencia {demo.lic.key}\n\n{demo.lic}", "demo.lic"), { text: "Drive", removed: true });
  t("otro prefijo no se toca", D.stripActionParts("Drive\n\nLicencia {demo.license}", "api"), { text: "Drive\n\nLicencia {demo.license}", removed: false });
  t("no confunde {apicultor} ni {api_x}", D.stripActionParts("A {apicultor}\n\nB {api_x}", "api"), { text: "A {apicultor}\n\nB {api_x}", removed: false });
  t("doble llave también cuenta", D.stripActionParts("A\n\nB {{api.link}}", "api"), { text: "A", removed: true });
  t("variable suelta {api}", D.stripActionParts("A\n\nB {api}", "api"), { text: "A", removed: true });
  t("prefijo inválido cae en api", D.stripActionParts("A\n\nB {api.x}", "x y("), { text: "A", removed: true });
  t("texto vacío o nulo", [D.stripActionParts("", "api"), D.stripActionParts(null, "api")], [{ text: "", removed: false }, { text: "", removed: false }]);
  t("detecta la variable", [D.hasActionVar("x {api.link}", "api"), D.hasActionVar("x {nombre}", "api"), D.hasActionVar(null, "api")], [true, false, false]);

  // --- mensajes adicionales
  const fus = [
    { message: "Bonus: https://b", mediaUrl: "", mediaType: "" },
    { message: "Tu app: {api.link}", mediaUrl: "https://img/app.png", mediaType: "image" },
    { message: "Tutorial\n\nActiva: {api.link}", mediaUrl: "https://v/t.mp4", mediaType: "video" },
    { message: "", mediaUrl: "https://img/solo.png", mediaType: "image" },
  ];
  const fail = D.renderOptionalFollowups(fus, {}, "api");
  t("sin respuesta: el que dependía entero no sale (ni su imagen)", fail.items.map((f) => f.message), ["Bonus: https://b", "Tutorial", ""]);
  t("sin respuesta: el mixto conserva su video", fail.items[1].mediaUrl, "https://v/t.mp4");
  t("sin respuesta: avisa que quitó algo", fail.removed, true);
  const good = D.renderOptionalFollowups(fus, { "api.link": "https://app/act" }, "api");
  t("con respuesta: resuelve la variable", good.items.map((f) => f.message), ["Bonus: https://b", "Tu app: https://app/act", "Tutorial\n\nActiva: https://app/act", ""]);
  t("con respuesta: nada quitado", good.removed, false);
  const partial = D.renderOptionalFollowups([{ message: "A {api.link}\n\nB {api.otro}" }], { "api.link": "L" }, "api");
  t("respuesta sin un campo: sale lo resuelto y cae lo demás", [partial.items.map((f) => f.message), partial.removed], [["A L"], true]);
  t("lista vacía o nula", [D.renderOptionalFollowups(null, {}, "api").items, D.renderOptionalFollowups([], {}, "api").items], [[], []]);
  t("no muta el original", fus[1].message, "Tu app: {api.link}");

  // --- espera máxima
  t("tope de espera", D.OPTIONAL_ACTION_WAIT_MS, 8000);
  const fast = await D.withDeadline(new Promise((r) => setTimeout(() => r("listo"), 10)), 200);
  t("responde antes del tope", fast, { timedOut: false, value: "listo" });
  const t0 = Date.now();
  const slow = await D.withDeadline(new Promise((r) => setTimeout(() => r("tarde"), 400)), 60);
  t("se pasa del tope: no espera", [slow, Date.now() - t0 < 300], [{ timedOut: true }, true]);
  const slowFail = await D.withDeadline(new Promise((_, rej) => setTimeout(() => rej(new Error("x")), 120)), 30);
  t("fallo tardío no rompe", slowFail, { timedOut: true });
  await new Promise((r) => setTimeout(r, 150));
  let threw = false;
  try { await D.withDeadline(Promise.reject(new Error("boom")), 100); } catch { threw = true; }
  t("fallo antes del tope se propaga", threw, true);

  // --- reenvío: respuesta guardada de la venta exacta
  const receipts = [
    { id: "r-ana-1", companyId: "c1", customerId: "ana", status: "APROBADO", productId: "dj", productIds: [], createdAt: 1 },
    { id: "r-ana-2", companyId: "c1", customerId: "ana", status: "APROBADO", productId: null, productIds: ["otro", "dj"], createdAt: 5 },
    { id: "r-ana-pend", companyId: "c1", customerId: "ana", status: "PENDIENTE", productId: "dj", productIds: [], createdAt: 9 },
    { id: "r-beto-1", companyId: "c1", customerId: "beto", status: "APROBADO", productId: "dj", productIds: [], createdAt: 7 },
    { id: "r-caro-1", companyId: "c1", customerId: "caro", status: "APROBADO", productId: "dj", productIds: [], createdAt: 3 },
    { id: "r-ana-otra-empresa", companyId: "c2", customerId: "ana", status: "APROBADO", productId: "dj", productIds: [], createdAt: 8 },
  ];
  const run = (o) => ({ companyId: "c1", source: "DELIVERY", status: "OK", productId: "dj", ...o });
  const runs = [
    run({ customerId: "ana", receiptId: "r-ana-1", createdAt: 1, response: { vars: { "api.link": "ANA-VIEJA" } } }),
    run({ customerId: "beto", receiptId: "r-beto-1", createdAt: 7, response: { vars: { "api.link": "BETO" } } }),
    run({ customerId: "caro", receiptId: "r-caro-1", createdAt: 3, status: "ERROR", response: null }),
    run({ customerId: "caro", receiptId: "r-caro-1", createdAt: 4, source: "TEST", response: { vars: { "api.link": "PRUEBA" } } }),
    run({ customerId: "ana", receiptId: "r-ana-2", createdAt: 6, productId: "otro", response: { vars: { "api.link": "OTRO-PRODUCTO" } } }),
  ];
  const calls = [];
  const match = (row, where) => Object.entries(where).every(([k, v]) => {
    if (k === "OR") return v.some((w) => match(row, w));
    if (v && typeof v === "object" && "has" in v) return (row[k] ?? []).includes(v.has);
    return row[k] === v;
  });
  const pick = (rows) => async (args) => { calls.push(args); return rows.filter((r) => match(r, args.where)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null; };
  const db = { paymentReceipt: { findFirst: pick(receipts) }, httpActionRun: { findFirst: pick(runs) } };

  t("beto recibe la suya", await D.savedDeliveryVars({ companyId: "c1", customerId: "beto", productId: "dj" }, db), { "api.link": "BETO" });
  t("ana: su venta más reciente no tiene respuesta → nada (no la de su venta anterior ni la de beto)", await D.savedDeliveryVars({ companyId: "c1", customerId: "ana", productId: "dj" }, db), null);
  t("caro: su acción falló y la prueba no cuenta → nada", await D.savedDeliveryVars({ companyId: "c1", customerId: "caro", productId: "dj" }, db), null);
  t("cliente sin venta aprobada → nada", await D.savedDeliveryVars({ companyId: "c1", customerId: "dani", productId: "dj" }, db), null);
  t("otro negocio no ve nada", await D.savedDeliveryVars({ companyId: "c2", customerId: "beto", productId: "dj" }, db), null);
  t("otro producto del mismo cliente no se mezcla", await D.savedDeliveryVars({ companyId: "c1", customerId: "beto", productId: "otro" }, db), null);
  t("datos incompletos → nada, sin consultar", [await D.savedDeliveryVars({ companyId: "c1", customerId: "", productId: "dj" }, db), await D.savedDeliveryVars({ companyId: "c1", customerId: "beto", productId: "" }, db)], [null, null]);
  // Si la venta más reciente de ana sí tuviera respuesta, se usa ESA (no la vieja).
  runs.push(run({ customerId: "ana", receiptId: "r-ana-2", createdAt: 6, response: { vars: { "api.link": "ANA-NUEVA" } } }));
  t("ana con respuesta en su venta más reciente", await D.savedDeliveryVars({ companyId: "c1", customerId: "ana", productId: "dj" }, db), { "api.link": "ANA-NUEVA" });
  // Toda consulta de ejecuciones lleva los cuatro datos a la vez.
  const runQueries = calls.filter((c) => c.where && "receiptId" in c.where);
  t("la búsqueda siempre filtra por negocio, cliente, producto y comprobante", runQueries.length > 0 && runQueries.every((c) => c.where.companyId && c.where.customerId && c.where.productId && c.where.receiptId && c.where.source === "DELIVERY" && c.where.status === "OK"), true);
  const receiptQueries = calls.filter((c) => c.where && "OR" in c.where);
  t("el comprobante siempre se busca por negocio y cliente, aprobado", receiptQueries.every((c) => c.where.companyId && c.where.customerId && c.where.status === "APROBADO"), true);
  t("respuesta vacía no cuenta", await D.savedVarsForReceipt({ companyId: "c1", customerId: "z", productId: "dj", receiptId: "rz" }, { paymentReceipt: db.paymentReceipt, httpActionRun: { findFirst: async () => ({ response: { vars: {} } }) } }), null);

  console.log(`entrega con acción opcional: ${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.log("FALLA", e); process.exit(1); });
