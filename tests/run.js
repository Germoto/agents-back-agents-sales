/**
 * Pruebas del agente y de la plataforma (funciones puras y modelos simulados; sin base
 * de datos ni servicios externos). Corren sobre el build:
 *   npm run build && npm run test:agent
 * Cada archivo test-*.js recibe la raíz del repo y termina con «N ok, M fallas».
 * No forman parte de la imagen de producción ni del CI.
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
if (!fs.existsSync(path.join(root, "dist/src/modules/agent/agent-runtime.js"))) {
  console.error("Falta el build: corre primero `npm run build`.");
  process.exit(2);
}
// Pruebas que piden la carpeta dist en vez de la raíz.
const WANTS_DIST = new Set(["test-ficha-cierre.js"]);
const only = process.argv[2];
const files = fs.readdirSync(__dirname).filter((f) => /^test-.*\.js$/.test(f) && (!only || f.includes(only))).sort();

let failed = 0;
let cases = 0;
for (const f of files) {
  const arg = WANTS_DIST.has(f) ? path.join(root, "dist") : root;
  const r = spawnSync(process.execPath, [path.join(__dirname, f), arg], { cwd: root, encoding: "utf8", timeout: 120_000 });
  const lines = `${r.stdout ?? ""}`.split("\n").filter((l) => l.trim() && !l.includes("injected env"));
  const last = lines[lines.length - 1] ?? "";
  // Dos formatos en uso: «30 OK, 0 fallas» y «OK 30 FALLAS 0».
  const fails = last.match(/fallas\s+(\d+)/i) ?? last.match(/(\d+)\s*fallas/i);
  const oks = last.match(/ok\s+(\d+)/i) ?? last.match(/(\d+)\s*ok/i);
  const bad = r.status !== 0 || !fails || Number(fails[1]) > 0;
  if (oks) cases += Number(oks[1]);
  if (bad) {
    failed++;
    console.log(`FALLA  ${f}\n${lines.slice(-15).join("\n")}\n${(r.stderr ?? "").split("\n").slice(-8).join("\n")}`);
  } else {
    console.log(`ok     ${f.padEnd(34)} ${last.trim().slice(0, 70)}`);
  }
}
console.log(`\n${files.length - failed} de ${files.length} archivos en verde, ${cases} casos${failed ? `, ${failed} con fallas` : ""}`);
process.exit(failed ? 1 : 0);
