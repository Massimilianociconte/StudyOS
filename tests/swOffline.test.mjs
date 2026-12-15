import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const scope = "https://example.test/StudyOS/";
const builtAt = "2026-12-13T10:00:00.000Z";
const source = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8").replace("__STUDYOS_BUILD__", builtAt);
const asset = "assets/index-Zxcv1234.js";
const current = "studyos-shell-" + builtAt;
const initial = ["studyos-shell-v8", "studyos-push-local-v1", "other-app"];

function worker({ files = [asset], failAsset = false, htmlVersion = builtAt } = {}) {
  const handlers = {};
  const stores = new Map(initial.map((name) => [name, new Map()]));
  const self = {
    registration: { scope },
    location: new URL("sw.js", scope),
    clients: { claim() {} },
    addEventListener(type, handler) { handlers[type] = handler; },
    skipWaiting() { assert.fail("non sostituire la versione in uso"); }
  };
  const url = (key) => new URL(key.url ?? key, scope).href;
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async (name) => stores.delete(name),
    open: async (name) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return {
        match: async (key) => store.get(url(key))?.clone(),
        addAll: async (requests) => {
          for (const request of requests) {
            if (failAsset && url(request).endsWith(asset)) throw Error("offline");
            store.set(url(request), new Response(url(request).endsWith("index.html") ? "<!-- studyos-build:" + htmlVersion + " -->" : "chunk"));
          }
        }
      };
    }
  };
  const fetch = async (request) => {
    if (url(request).endsWith("precache-manifest.json")) return Response.json({ builtAt, files });
    throw Error("offline");
  };
  vm.runInNewContext(source, { self, caches, fetch, Request, Response, URL, setTimeout, clearTimeout });
  const fire = (type, options = {}) => {
    let result;
    handlers[type]({ ...options, waitUntil(p) { result = p; }, respondWith(p) { result = p; } });
    return result;
  };
  return { fire, stores };
}

test("offline: il nuovo worker attende la chiusura delle schede, poi pulisce solo le shell di StudyOS", async () => {
  const { fire, stores } = worker();
  await fire("install");
  assert.deepEqual([...stores.keys()], [...initial, current]);
  await fire("activate");
  assert.deepEqual([...stores.keys()], [...initial.slice(1), current]);
  const html = await fire("fetch", { request: new Request(scope + "?apri=notifiche", { headers: { accept: "text/html" } }) });
  assert.match(await html.text(), /studyos-build:/);
  assert.equal(await (await fire("fetch", { request: new Request(scope + asset) })).text(), "chunk");
});

test("offline: errore di rete, HTML di un’altra build o manifest non valido conservano tutta la cache precedente", async () => {
  for (const options of [{ failAsset: true }, { htmlVersion: "altra" }, { files: [] }, { files: [asset, "../extra.js"] }]) {
    const { fire, stores } = worker(options);
    await assert.rejects(fire("install"));
    assert.deepEqual([...stores.keys()], initial);
  }
});
