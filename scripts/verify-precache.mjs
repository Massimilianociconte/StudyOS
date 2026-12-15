// Verifica l'artefatto che verrà pubblicato, non l'elenco intermedio di Vite.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import assert from "node:assert/strict";

const root = process.argv[2] ?? "dist";
const read = (file) => readFileSync(join(root, file), "utf8");
const { builtAt, files } = JSON.parse(read("precache-manifest.json"));
const assets = readdirSync(join(root, "assets"), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.name.endsWith(".map"))
  .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
  .sort();
assert.ok(assets.some((file) => file.endsWith(".js")), "Build priva di JavaScript");
assert.ok(assets.every((path) => /^assets\/[A-Za-z0-9_.-]+\.[a-z0-9]+$/i.test(path)), "Percorso incompatibile con il service worker");
assert.deepEqual(files, assets, "Precache e file pubblicati non corrispondono");
assert.equal(new Date(builtAt).toISOString(), builtAt);
assert.ok(read("index.html").includes(`<!-- studyos-build:${builtAt} -->`), "Versione HTML errata");
assert.ok(read("sw.js").includes(builtAt), "Versione del service worker errata");
console.log(`Precache verificato: ${files.length} file, build ${builtAt}`);
