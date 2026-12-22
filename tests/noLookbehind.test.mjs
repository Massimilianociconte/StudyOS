// Regressione Safari < 16.4: nessuna regex lookbehind ((?<= o (?<!) in src/.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const walk = (dir) => {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};

test("nessuna regex lookbehind (?<= o (?<! nei sorgenti src/", () => {
  const root = new URL("../src", import.meta.url).pathname;
  const hits = [];
  for (const file of walk(root)) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, index) => {
      if (line.includes("(?<=") || line.includes("(?<!")) {
        hits.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(hits, [], `Trovate lookbehind non supportate da Safari < 16.4:\n${hits.join("\n")}`);
});
