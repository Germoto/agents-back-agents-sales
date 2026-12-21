process.env.DATABASE_URL ||= "postgresql://x:x@localhost:5432/x"; process.env.JWT_SECRET ||= "x".repeat(40); process.env.CREDENTIALS_ENC_KEY ||= "a".repeat(64); process.env.PUBLIC_BASE_URL ||= "https://api.example.test";
const root = process.argv[2];
const { prisma } = require(root + "/dist/src/lib/prisma.js");
const openai = require(root + "/dist/src/lib/openai.js");
const U = require(root + "/dist/src/lib/ai-usage.js");
const P = require(root + "/dist/src/lib/ai-providers.js");
let ok = 0, bad = 0; const t = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) ok++; else { bad++; console.log("FALLA", n, "got:", JSON.stringify(g), "want:", JSON.stringify(w)); } };
const tick = () => new Promise((r) => setTimeout(r, 20));
(async () => {
  // La tabla se simula: se guarda lo que se habría escrito.
  let rows = [], failDb = false;
  prisma.aiUsage.create = (a) => (failDb ? Promise.reject(new Error("sin base")) : (rows.push(a.data), Promise.resolve(a.data)));
  // El proveedor se simula: se guarda el cuerpo enviado y se responde lo que toque.
  let sent = [], reply = null;
  global.fetch = async (_url, init) => { sent.push(init.body); return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }); };
  const base = { apiKey: "k", model: "claude-haiku-5-5", baseUrl: "https://api.anthropic.com/v1", messages: [{ role: "user", content: "hola" }] };
  const track = { companyId: "c1", conversationId: "v1", purpose: "agente" };
  const answer = { choices: [{ message: { role: "assistant", content: "hola!" }, finish_reason: "stop" }] };

  // 1) Con usage y con track: se anota la fila y el resultado es el mismo de siempre.
  reply = { ...answer, usage: { prompt_tokens: 70123, completion_tokens: 45, total_tokens: 70168 } };
  const plain = await openai.chatCompletion(base);
  await tick();
  t("sin track no se anota", rows.length, 0);
  const tracked = await openai.chatCompletion({ ...base, track });
  await tick();
  t("resultado igual con y sin track", tracked, plain);
  t("la petición es idéntica con y sin track", sent[1], sent[0]);
  t("fila anotada", rows, [{ companyId: "c1", conversationId: "v1", purpose: "agente", provider: "ANTHROPIC", model: "claude-haiku-5-5", inputTokens: 70123, outputTokens: 45, cacheReadTokens: 0, cacheWriteTokens: 0 }]);

  // 2) Sin usage en la respuesta: no se anota y la llamada responde igual.
  rows = []; reply = answer;
  t("sin usage responde igual", await openai.chatCompletion({ ...base, track }), plain);
  await tick();
  t("sin usage no se anota", rows.length, 0);

  // 3) Falla la base: la llamada responde igual y nada se rompe.
  failDb = true; reply = { ...answer, usage: { prompt_tokens: 10, completion_tokens: 2 } };
  const w = console.warn; let warned = 0; console.warn = () => { warned++; };
  const withDbDown = await openai.chatCompletion({ ...base, track });
  await tick();
  console.warn = w;
  t("con la base caída responde igual", withDbDown, plain);
  t("la falla solo deja un aviso", warned, 1);
  failDb = false;

  // 4) Llamada directa (comprobantes, stickers): quien llama recibe la respuesta completa.
  rows = []; reply = { ...answer, usage: { prompt_tokens: 900, completion_tokens: 30 } };
  const res = await openai.postChatCompletions(base.baseUrl, "k", { model: "gpt-4o-mini", messages: [] }, { companyId: "c2", purpose: "comprobante" });
  t("el cuerpo sigue legible para quien llama", (await res.json()).usage.prompt_tokens, 900);
  await tick();
  t("llamada directa anotada", rows.map((r) => [r.companyId, r.purpose, r.inputTokens, r.conversationId]), [["c2", "comprobante", 900, null]]);
  // En stream no se toca el cuerpo.
  rows = [];
  await openai.postChatCompletions(base.baseUrl, "k", { model: "m", messages: [], stream: true }, track);
  await tick();
  t("en stream no se anota", rows.length, 0);

  // 5) Lectura de usage en los dos formatos.
  t("formato OpenAI", U.parseAiUsage({ prompt_tokens: 5, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 } }), { inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 });
  t("formato nativo de Anthropic", U.parseAiUsage({ input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 60000, cache_creation_input_tokens: 9 }), { inputTokens: 7, outputTokens: 4, cacheReadTokens: 60000, cacheWriteTokens: 9 });
  t("usage vacío", U.parseAiUsage({}), null);
  t("usage nulo", U.parseAiUsage(null), null);
  t("valores raros", U.parseAiUsage({ prompt_tokens: "abc", completion_tokens: -4 }), null);
  t("proveedor OpenAI por defecto", U.aiProviderOfBaseUrl(undefined), "OPENAI");
  t("proveedor Google", U.aiProviderOfBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai"), "GOOGLE");

  // 6) Costo estimado.
  const tok = (i, o, r = 0, c = 0) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: r, cacheWriteTokens: c });
  t("haiku 5.5: un millón de entrada", P.estimateAiCostUsd("claude-haiku-5-5", tok(1e6, 0), false), 0.1);
  t("haiku 5.5: un millón de salida", P.estimateAiCostUsd("claude-haiku-5-5", tok(0, 1e6), false), 0.5);
  t("haiku 5.5: tramo sobre 100 mil", P.estimateAiCostUsd("claude-haiku-5-5", tok(1e6, 0), true), 0.5);
  t("haiku 5.5: leído de caché al 10 %", Number(P.estimateAiCostUsd("claude-haiku-5-5", tok(0, 0, 1e6), false).toFixed(6)), 0.01);
  t("modelo sin precio verificado", P.estimateAiCostUsd("gpt-4o-mini", tok(1e6, 0), false), null);

  console.log(`${ok} ok, ${bad} fallas`);
  process.exit(bad ? 1 : 0);
})();
