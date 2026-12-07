import { test, expect, type BrowserContext } from "@playwright/test";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const baseUrl = "http://localhost/overflow-harness.html";

async function attachVirtualOriginServer(
  context: BrowserContext,
): Promise<void> {
  await context.route("http://localhost/**", async (route) => {
    const url = new URL(route.request().url());
    const reqPath = url.pathname;

    if (reqPath === "/" || reqPath === "/overflow-harness.html") {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>WebDB Overflow Projection & Search E2E</title>
  <script type="importmap">
    {
      "imports": {
        "@ahmadmoussawi/webdb": "/dist/webdb.js",
        "@ahmadmoussawi/webdb/slim": "/dist/slim.js"
      }
    }
  </script>
</head>
<body>
  <script type="module">
    import { WebDB, WasmEngine, JsEngine, IdbStorage, MemoryStorage } from '/dist/webdb.js';
    import { createSearchIndex } from '/dist/search.js';
    window.WebDB = WebDB;
    window.WasmEngine = WasmEngine;
    window.JsEngine = JsEngine;
    window.IdbStorage = IdbStorage;
    window.MemoryStorage = MemoryStorage;
    window.createSearchIndex = createSearchIndex;
    window.__harnessReady = true;
  </script>
</body>
</html>`,
      });
      return;
    }

    const filePath = path.join(rootDir, reqPath);
    if (
      !filePath.startsWith(rootDir) ||
      !fs.existsSync(filePath) ||
      !fs.statSync(filePath).isFile()
    ) {
      await route.fulfill({
        status: 404,
        contentType: "text/plain",
        body: `Not Found: ${reqPath}`,
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      ".js": "application/javascript",
      ".mjs": "application/javascript",
      ".wasm": "application/wasm",
      ".json": "application/json",
      ".html": "text/html",
    };

    await route.fulfill({
      status: 200,
      contentType: mimeMap[ext] || "application/octet-stream",
      body: fs.readFileSync(filePath),
    });
  });
}

test.describe("E2E: Overflowed TEXT/BLOB Projections, SearchIndex & Snapshot Hydration", () => {
  for (const engineName of ["WasmEngine", "JsEngine"] as const) {
    test(`${engineName}: select(), SearchIndex.search(), UPPER(body), and snapshot hydration on 4KB/45KB/100KB rows (IDB + Memory)`, async ({
      browser,
    }) => {
      const context = await browser.newContext();
      await attachVirtualOriginServer(context);
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => (window as any).__harnessReady === true);

      const result = await page.evaluate(async (engName) => {
        const {
          WebDB,
          WasmEngine,
          JsEngine,
          IdbStorage,
          MemoryStorage,
          createSearchIndex,
        } = window as any;

        const makeEngine = () =>
          engName === "WasmEngine" ? new WasmEngine() : new JsEngine();
        const makeText = (seed: string, len: number) =>
          seed.repeat(Math.ceil(len / seed.length)).slice(0, len);

        const dbName = `e2e_ov_${engName}_${Date.now()}`;
        const db = await WebDB.open({
          engine: makeEngine(),
          storage: new IdbStorage(dbName),
          crossTabSync: false,
        });

        await db.createTable("docs", [
          { name: "id", type: "INT32", primaryKey: true },
          { name: "title", type: "TEXT" },
          { name: "body", type: "TEXT" },
          { name: "attachment", type: "BLOB" },
        ]);

        const body4k = makeText("hello world ", 4000);
        const body45k = makeText("arabic السلام عليكم ", 45_000);
        const body100k = "needlealpha " + makeText("large document text ", 100_000 - 12);
        const blob120k = new Uint8Array(120_000);
        for (let i = 0; i < blob120k.length; i++) {
          blob120k[i] = (i * 17 + 3) & 0xff;
        }

        await db.insertMany("docs", [
          { id: 1, title: "short title", body: body4k, attachment: null },
          { id: 2, title: "multilingual entry", body: body45k, attachment: new Uint8Array([1, 2, 3]) },
          { id: 3, title: "giant document", body: body100k, attachment: blob120k },
        ]);

        const snapshot = await db.exportBinary();
        await db.close();

        // Hydrate cold from snapshot in MemoryStorage
        const hydrated = await WebDB.open({
          engine: makeEngine(),
          storage: new MemoryStorage(),
          initialData: snapshot,
          crossTabSync: false,
        });

        const projected = await hydrated
          .from("docs")
          .select(["id", "title", "body", "attachment"])
          .orderBy("id", "asc")
          .toArray();

        const idx = createSearchIndex(hydrated, {
          table: "docs",
          fields: [
            { name: "title", weight: 10, highlight: true },
            { name: "body", weight: 1, snippet: { size: 80 } },
          ],
        });

        const searchShort = await idx.search("short");
        const searchNeedle = await idx.search("needlealpha");

        const upperRows = await hydrated
          .from("docs")
          .select(["id", "body", "upper(body) as ubody"])
          .where("id", "=", 3)
          .toArray();

        const blobOut = projected[2].attachment as Uint8Array;
        const blobMatch =
          blobOut instanceof Uint8Array &&
          blobOut.byteLength === blob120k.byteLength &&
          blobOut[0] === blob120k[0] &&
          blobOut[119_999] === blob120k[119_999];

        await hydrated.close();

        return {
          projectedCount: projected.length,
          lengths: projected.map((r: any) => r.body.length),
          body4kExact: projected[0].body === body4k,
          body45kExact: projected[1].body === body45k,
          body100kExact: projected[2].body === body100k,
          blobMatch,
          searchShortTotal: searchShort.total,
          searchShortId: searchShort.hits[0]?.id,
          searchShortHl: searchShort.hits[0]?.highlights?.title,
          searchNeedleTotal: searchNeedle.total,
          searchNeedleId: searchNeedle.hits[0]?.id,
          searchNeedleSnip: searchNeedle.hits[0]?.snippets?.body,
          upperCount: upperRows.length,
          upperLen: upperRows[0]?.ubody?.length,
          upperPrefixOk:
            typeof upperRows[0]?.ubody === "string" &&
            upperRows[0].ubody.startsWith("NEEDLEALPHA ") &&
            upperRows[0].body === body100k,
        };
      }, engineName);

      expect(result.projectedCount).toBe(3);
      expect(result.lengths).toEqual([4000, 45000, 100000]);
      expect(result.body4kExact).toBe(true);
      expect(result.body45kExact).toBe(true);
      expect(result.body100kExact).toBe(true);
      expect(result.blobMatch).toBe(true);
      expect(result.searchShortTotal).toBe(1);
      expect(result.searchShortId).toBe(1);
      expect(result.searchShortHl).toContain("<mark>short</mark>");
      expect(result.searchNeedleTotal).toBe(1);
      expect(result.searchNeedleId).toBe(3);
      expect(result.searchNeedleSnip).toContain("<mark>needlealpha</mark>");
      expect(result.upperCount).toBe(1);
      expect(result.upperLen).toBe(100_000);
      expect(result.upperPrefixOk).toBe(true);

      await context.close();
    });

    test(`${engineName}: tight maxQueryMemory (1 MB) + slotCount=16 BUFFER_FULL drain & UDF ARENA_REF stress`, async ({
      browser,
    }) => {
      const context = await browser.newContext();
      await attachVirtualOriginServer(context);
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => (window as any).__harnessReady === true);

      const res = await page.evaluate(async (engName) => {
        const { WebDB, WasmEngine, JsEngine, MemoryStorage } = window as any;
        const makeEngine = () =>
          engName === "WasmEngine" ? new WasmEngine() : new JsEngine();
        const makeText = (seed: string, len: number) =>
          seed.repeat(Math.ceil(len / seed.length)).slice(0, len);

        const db = await WebDB.open({
          engine: makeEngine(),
          storage: new MemoryStorage(),
          slotCount: 16,
          maxQueryMemory: 1024 * 1024,
          crossTabSync: false,
        });

        await db.createTable("docs", [
          { name: "id", type: "INT32", primaryKey: true },
          { name: "title", type: "TEXT" },
          { name: "body", type: "TEXT" },
        ]);

        const rows = [];
        for (let i = 1; i <= 35; i++) {
          rows.push({
            id: i,
            title: `doc_${i}`,
            body: makeText(`entry_${i}_payload_`, 40_000),
          });
        }
        await db.insertMany("docs", rows);

        // 35 * 40KB = 1.4 MB > 1 MB arena, > 300 overflow pages > 16 buffer pool slots
        const projected = await db
          .from("docs")
          .select(["id", "title", "body", "upper(body) as ubody"])
          .orderBy("id", "asc")
          .toArray();

        db.registerFunction("mk_big", {
          call: (t: string) => makeText(t + "_", 40_000),
          returnType: 4, // DataType.TEXT
        });
        const udfRows = await db
          .from("docs")
          .select(["id", "mk_big(title) as big_udf"])
          .orderBy("id", "asc")
          .toArray();

        await db.close();

        return {
          count: projected.length,
          allBodyOk: projected.every(
            (r: any, idx: number) =>
              r.id === idx + 1 &&
              r.title === `doc_${idx + 1}` &&
              r.body === makeText(`entry_${idx + 1}_payload_`, 40_000) &&
              r.ubody === makeText(`entry_${idx + 1}_payload_`, 40_000).toUpperCase(),
          ),
          udfCount: udfRows.length,
          allUdfOk: udfRows.every(
            (r: any, idx: number) =>
              r.id === idx + 1 &&
              r.big_udf === makeText(`doc_${idx + 1}_`, 40_000),
          ),
        };
      }, engineName);

      expect(res.count).toBe(35);
      expect(res.allBodyOk).toBe(true);
      expect(res.udfCount).toBe(35);
      expect(res.allUdfOk).toBe(true);

      await context.close();
    });
  }
});
