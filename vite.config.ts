import { readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

// Nei browser supportati KaTeX usa sempre .woff2: rimuovere .woff/.ttf dal CSS e dalla build
// evita ~800 kB inutili nel precache e in ogni aggiornamento della PWA.
const KATEX_FALLBACK_FONT = /,url\([^)]*\.(?:woff|ttf)\)\s*format\("[^"]+"\)/gi;
const KATEX_LEGACY_ASSET = /^KaTeX_.*\.(?:woff|ttf)$/i;

const katexWoff2Only = (): Plugin => ({
  name: "studyos-katex-woff2-only",
  apply: "build",
  transform(code, id) {
    if (!/katex[^/\\]*\.css(\?|$)/i.test(id)) return null;
    if (!code.includes(".woff2")) return null;
    const stripped = code.replace(KATEX_FALLBACK_FONT, "");
    return stripped === code ? null : { code: stripped, map: null };
  }
});

// Il bundle intermedio può contenere chunk CSS senza un corrispondente JS su disco.
// Solo dopo la scrittura conosciamo gli asset effettivi della versione offline.
const precacheManifest = (): Plugin => ({
  name: "studyos-precache-manifest",
  apply: "build",
  async writeBundle({ dir }) {
    if (!dir) throw new Error("Directory di build mancante");
    const assetsDir = join(dir, "assets");
    const initialAssets = await readdir(assetsDir, { recursive: true });
    await Promise.all(
      initialAssets
        .filter((name) => KATEX_LEGACY_ASSET.test(name.split(/[/\\]/).pop() ?? ""))
        .map((name) => unlink(join(assetsDir, name)))
    );
    const cssFiles = initialAssets.filter((name) => /\.css$/i.test(name));
    await Promise.all(
      cssFiles.map(async (name) => {
        const cssPath = join(assetsDir, name);
        const css = await readFile(cssPath, "utf8");
        if (!css.includes("KaTeX_") || !css.includes(".woff2")) return;
        const stripped = css.replace(KATEX_FALLBACK_FONT, "");
        if (stripped !== css) await writeFile(cssPath, stripped);
      })
    );
    const builtAt = new Date().toISOString();
    const files = (await readdir(assetsDir, { recursive: true }))
      .filter((name) => /\.(js|css|woff2?|ttf|svg|png|jpe?g|webp)$/i.test(name))
      .map((name) => "assets/" + name.replaceAll("\\", "/"))
      .sort();
    const html = join(dir, "index.html");
    const worker = join(dir, "sw.js");
    const source = await readFile(worker, "utf8");
    await Promise.all([
      writeFile(join(dir, "precache-manifest.json"), JSON.stringify({ builtAt, files }, null, 2)),
      writeFile(html, (await readFile(html, "utf8")) + `<!-- studyos-build:${builtAt} -->\n`),
      writeFile(worker, source.replaceAll("__STUDYOS_BUILD__", builtAt))
    ]);
  }
});

// Content Security Policy solo in build (in dev Vite inietta script inline per l'HMR).
// Script solo dal proprio origin: un eventuale XSS non può caricare codice esterno;
// le connessioni di rete sono limitate al progetto Supabase configurato.
const contentSecurityPolicy = (
  supabaseUrl: string | undefined,
  hubOrigin: string | undefined,
  allowTrycloudflare: string | undefined
): Plugin => {
  let supabase = "https://*.supabase.co wss://*.supabase.co";
  try {
    if (supabaseUrl) {
      const url = new URL(supabaseUrl);
      supabase = `${url.origin} ${url.protocol === "https:" ? "wss" : "ws"}://${url.host}`;
    }
  } catch {
    // URL non valido: resta il fallback generico
  }
  let hub = "";
  try {
    if (hubOrigin) hub = ` ${new URL(hubOrigin).origin}`;
  } catch {
    // origine hub assente o non valida: la build locale non parla con l'hub pubblico
  }
  const tunnel = allowTrycloudflare === "1" ? " https://*.trycloudflare.com" : "";
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    `connect-src 'self' ${supabase} http://127.0.0.1:47321 http://localhost:47321${tunnel} https://www.googleapis.com https://tasks.googleapis.com${hub}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
  ].join("; ");
  return {
    name: "studyos-csp",
    apply: "build",
    transformIndexHtml(html) {
      return html.replace(
        "<meta charset=\"UTF-8\" />",
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />\n    <meta name="referrer" content="strict-origin-when-cross-origin" />`
      );
    }
  };
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");
  return {
    base: "./",
    // Runtime stabile riutilizzabile dalla cache anche quando cambia il codice di StudyOS.
    build: {
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: "react-runtime", test: /node_modules\/(react|react-dom|scheduler)\// },
              { name: "dexie", test: /node_modules\/dexie\// }
            ]
          }
        }
      }
    },
    plugins: [
      react(),
      katexWoff2Only(),
      precacheManifest(),
      contentSecurityPolicy(
        env.VITE_SUPABASE_URL ?? process.env.VITE_SUPABASE_URL,
        env.VITE_AGENT_HUB_ORIGIN ?? process.env.VITE_AGENT_HUB_ORIGIN,
        env.VITE_ALLOW_TRYCLOUDFLARE ?? process.env.VITE_ALLOW_TRYCLOUDFLARE
      )
    ]
  };
});
