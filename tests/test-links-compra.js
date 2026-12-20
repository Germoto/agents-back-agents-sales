// Links de compra directa y recuperación de carrito por WhatsApp (funciones puras).
process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64);
const root = process.argv[2];
const L = require(root + "/dist/src/modules/storefront/store-links.service.js");
const R = require(root + "/dist/src/modules/storefront/store-recovery.service.js");
let ok = 0, bad = 0;
const t = (name, got, want) => { if (JSON.stringify(got) === JSON.stringify(want)) ok++; else { bad++; console.log("FALLA", name, JSON.stringify(got), "esperado", JSON.stringify(want)); } };

// 1) Precio con el descuento del link.
t("30%", L.linkPrice(25, "PERCENT", 30), { final: 17.5, discount: 7.5 });
t("monto", L.linkPrice(10, "FIXED", 3), { final: 7, discount: 3 });
t("precio final", L.linkPrice(10, "PRICE", 7), { final: 7, discount: 3 });
t("sin descuento", L.linkPrice(10, "NONE", 5), { final: 10, discount: 0 });
t("valor nulo", L.linkPrice(10, "PERCENT", null), { final: 10, discount: 0 });
// Nunca sube el precio ni lo deja en cero o negativo.
t("precio mayor", L.linkPrice(10, "PRICE", 12), { final: 10, discount: 0 });
t("precio igual", L.linkPrice(10, "PRICE", 10), { final: 10, discount: 0 });
t("monto total", L.linkPrice(10, "FIXED", 10), { final: 10, discount: 0 });
t("monto mayor", L.linkPrice(10, "FIXED", 15), { final: 10, discount: 0 });
t("100%", L.linkPrice(10, "PERCENT", 100), { final: 10, discount: 0 });
t("redondeo", L.linkPrice(9.99, "PERCENT", 33), { final: 6.69, discount: 3.3 });
t("lista 0", L.linkPrice(0, "PERCENT", 30), { final: 0, discount: 0 });

// 2) Vigencia: el link abre siempre; esto decide si descuenta.
const now = new Date("2026-12-18T12:00:00Z");
const base = { active: true, expiresAt: null, maxUses: null, uses: 0 };
t("ok", L.linkState(base, now), "ok");
t("inactivo", L.linkState({ ...base, active: false }, now), "inactive");
t("vencido", L.linkState({ ...base, expiresAt: new Date("2026-12-18T11:59:00Z") }, now), "expired");
t("vigente", L.linkState({ ...base, expiresAt: new Date("2026-12-20T00:00:00Z") }, now), "ok");
t("personal usado", L.linkState({ ...base, maxUses: 1, uses: 1 }, now), "used");
t("general con cupo", L.linkState({ ...base, maxUses: 50, uses: 12 }, now), "ok");
t("general agotado", L.linkState({ ...base, maxUses: 50, uses: 50 }, now), "used");

// 3) Datos del cliente en un link personal: correo enmascarado y solo celulares reales.
t("mask", L.maskEmail("carlos@gmail.com"), "c•••••@gmail.com");
t("mask corto", L.maskEmail("ab@x.pe"), "a••@x.pe");
t("mask invalido", L.maskEmail("sin-arroba"), null);
t("mask vacio", L.maskEmail(null), null);
t("es mask", L.isMaskedEmail("c•••••@gmail.com"), true);
t("no es mask", L.isMaskedEmail("carlos@gmail.com"), false);
t("cel real", L.realPhoneDigits("+51 999 888 777"), "51999888777");
t("solo web", L.realPhoneDigits("web:ab12cd34ef56"), null);
t("numero oculto", L.realPhoneDigits("+204865879933066"), null);
t("muy corto", L.realPhoneDigits("12345"), null);
t("vacio", L.realPhoneDigits(null), null);

// 4) Token y plantilla.
const tok = L.makeLinkToken();
t("token largo", tok.length, 8);
t("token legible", /^[a-km-zA-HJ-NP-Z2-9]+$/.test(tok), true);
t("token distinto", L.makeLinkToken() !== L.makeLinkToken(), true);
t("codigo", L.normalizeTemplateCode(" Visuales 30% "), "visuales30");
t("codigo tildes", L.normalizeTemplateCode("Navideño-2026"), "navideno-2026");
t("origen valido", L.normalizeOrigin("grupo"), "grupo");
t("origen raro", L.normalizeOrigin("lo-que-sea"), "otro");

// 5) Variable {link_oferta} en mensajes.
t("detecta", L.hasLinkVar("mira 👇 {link_oferta}"), true);
t("detecta codigo", L.hasLinkVar("{link_oferta:visuales30}"), true);
t("no detecta", L.hasLinkVar("{tienda} y {nombre}"), false);
t("codigos", L.linkVarCodes("{link_oferta} y {link_oferta:Navidad} y {link_oferta}"), ["", "navidad"]);
t("reemplaza", L.replaceLinkVars("oferta 👇\n{link_oferta}", { "": "https://x.pe/l/abc" }), "oferta 👇\nhttps://x.pe/l/abc");
t("reemplaza codigo", L.replaceLinkVars("aqui {link_oferta:visuales30} ya", { visuales30: "https://x.pe/l/zz" }), "aqui https://x.pe/l/zz ya");
// Sin link (tienda apagada, plantilla inexistente): la línea que era solo la variable se va.
t("sin link linea sola", L.replaceLinkVars("oferta 👇\n{link_oferta}\ngracias", {}), "oferta 👇\ngracias");
t("sin link en medio", L.replaceLinkVars("mira {link_oferta} ya", {}), "mira ya");
t("sin variables", L.replaceLinkVars("hola", {}), "hola");
// Un link general nunca toma el lugar de otro código.
t("otro codigo", L.replaceLinkVars("{link_oferta:a}\n{link_oferta:b}", { a: "A" }), "A");

// 6) Recuperación por WhatsApp: configuración.
const d = R.DEFAULT_WHATSAPP_RECOVERY;
t("apagada por defecto", R.sanitizeWhatsappRecovery(null).enabled, false);
t("segundo apagado", R.sanitizeWhatsappRecovery({}).second.enabled, false);
t("defaults", R.sanitizeWhatsappRecovery(undefined), d);
t("enciende", R.sanitizeWhatsappRecovery({ enabled: true, delayMinutes: 30 }).delayMinutes, 30);
t("minimo", R.sanitizeWhatsappRecovery({ delayMinutes: 1 }).delayMinutes, 5);
t("maximo", R.sanitizeWhatsappRecovery({ delayMinutes: 99999 }).delayMinutes, 1440);
t("texto vacio", R.sanitizeWhatsappRecovery({ message: "   " }).message, d.message);
t("solo true", R.sanitizeWhatsappRecovery({ enabled: "si" }).enabled, false);
t("segundo horas", R.sanitizeWhatsappRecovery({ second: { enabled: true, delayHours: 200 } }).second, { enabled: true, delayHours: 72, message: d.second.message });
t("tope", R.sanitizeWhatsappRecovery({ dailyCap: 0 }).dailyCap, 1);

// 7) Texto del aviso.
const v = { nombre: "Carlos Ramírez", producto: "Pack Visuales DJ 2026", precio: "S/ 17.50", link: "https://x.pe/l/k7" };
t("mensaje", R.renderRecoveryMessage("hola {nombre}.. te quedó pendiente tu {producto} 👇\n{link_oferta}", v), "hola Carlos.. te quedó pendiente tu Pack Visuales DJ 2026 👇\nhttps://x.pe/l/k7");
t("precio", R.renderRecoveryMessage("sigue a {precio}\n{link_oferta}", v), "sigue a S/ 17.50\nhttps://x.pe/l/k7");
// Sin nombre no queda una coma colgando.
t("sin nombre", R.renderRecoveryMessage("Hola {nombre}, te quedó pendiente tu {producto}", { ...v, nombre: "", link: null }), "Hola, te quedó pendiente tu Pack Visuales DJ 2026");
// Plantilla sin la variable: el link va al final.
t("link al final", R.renderRecoveryMessage("te quedó pendiente {producto}", v), "te quedó pendiente Pack Visuales DJ 2026\nhttps://x.pe/l/k7");
// Sin link: se quita la línea de la variable.
t("sin link", R.renderRecoveryMessage("te quedó pendiente\n{link_oferta}", { ...v, link: null }), "te quedó pendiente");

// 8) Contexto del chat: la compra web sigue activa 7 días.
const w = { storeOrderId: "o1", productIds: ["p"], productName: "Pack", price: 17.5, priceText: "S/ 17.50", linkUrl: null, at: "2026-12-18T00:00:00.000Z" };
t("activa", R.webCartOf({ webCart: w }, new Date("2026-12-20T00:00:00Z"))?.storeOrderId, "o1");
t("vencida", R.webCartOf({ webCart: w }, new Date("2026-12-26T00:00:01Z")), null);
t("sin carrito", R.webCartOf({}, now), null);
t("limpio", R.webCartOf({ webCart: null }, now), null);

console.log(`OK ${ok} FALLAS ${bad}`);
