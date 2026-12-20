import { test, expect, type BrowserContext } from "@playwright/test";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");

const baseUrl = "http://localhost/fts-harness.html";

async function attachVirtualOriginServer(
  context: BrowserContext,
): Promise<void> {
  await context.route("http://localhost/**", async (route) => {
    const url = new URL(route.request().url());
    const reqPath = url.pathname;

    if (reqPath === "/" || reqPath === "/fts-harness.html") {
      await route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>WebDB Persisted FTS E2E</title>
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
    import { WebDB, WasmEngine, JsEngine, MemoryStorage, IdbStorage } from '/dist/webdb.js';
    import { createFtsIndex, openFtsIndex, createSearchIndex } from '/dist/search.js';
    window.WebDB = WebDB;
    window.WasmEngine = WasmEngine;
    window.JsEngine = JsEngine;
    window.MemoryStorage = MemoryStorage;
    window.IdbStorage = IdbStorage;
    window.createFtsIndex = createFtsIndex;
    window.openFtsIndex = openFtsIndex;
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

test.describe("E2E: Persisted FTS Snapshot Hydration & Lazy Block Loading", () => {
  for (const engineName of ["WasmEngine", "JsEngine"] as const) {
    test(`${engineName}: builds FTS with overflowed rows, exports snapshot, hydrates readOnly DB, verifies exact/prefix/fuzzy & lazy blocks`, async ({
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
          MemoryStorage,
          createFtsIndex,
          openFtsIndex,
          createSearchIndex,
        } = window as any;

        const makeEngine = () =>
          engName === "WasmEngine" ? new WasmEngine() : new JsEngine();

        const buildDb = await WebDB.open({
          name: `fts_build_${engName}`,
          engine: makeEngine(),
          storage: new MemoryStorage(),
          crossTabSync: false,
        });

        await buildDb.createTable("docs", [
          { name: "id", type: "INT32", primaryKey: true },
          { name: "title", type: "TEXT" },
          { name: "body", type: "TEXT" },
        ]);

        const rows = [];
        for (let i = 1; i <= 180; i++) {
          const tok = `entry${String(i).padStart(4, "0")}key`;
          const body =
            i === 150
              ? `Long overflow document for ${tok}. ` + "filler ".repeat(6500) + "tailmarker150"
              : i % 15 === 0
                ? `Overflow note for ${tok}. ` + "detail ".repeat(700)
                : `Compact note for ${tok} covering topic${i % 10}.`;
          rows.push({ id: i, title: `Doc ${i} ${tok}`, body });
        }
        await buildDb.insertMany("docs", rows);

        const buildFts = await createFtsIndex(buildDb, {
          name: "docs_fts",
          table: "docs",
          fields: [
            { name: "title", weight: 5, highlight: true },
            { name: "body", weight: 1, snippet: true },
          ],
          blockTargetBytes: 2048,
        });
        const buildStats = await buildFts.stats();
        const visibleTables = await buildDb.getTableNames();
        const allTables = await buildDb.getTableNames({ includeSystem: true });

        const snapshot = await buildDb.exportBinary();
        buildFts.close();
        await buildDb.close();

        const roStorage = new MemoryStorage();
        const loaderDb = await WebDB.open({
          name: `fts_ro_${engName}`,
          engine: makeEngine(),
          storage: roStorage,
          initialData: snapshot,
          crossTabSync: false,
        });
        await loaderDb.close();
        roStorage.readOnly = true;
        const roDb = await WebDB.open({
          name: `fts_ro_${engName}`,
          engine: makeEngine(),
          storage: roStorage,
          crossTabSync: false,
        });

        const roFts = await openFtsIndex(roDb, "docs_fts");
        const exact = await roFts.search("entry0150key");
        const afterExactStats = await roFts.stats();
        const prefix = await roFts.search("entry009", { prefix: true });
        const fuzzy = await roFts.search("entry0150kye", { fuzzy: true });

        const roSearchIdx = createSearchIndex(roDb, {
          table: "docs",
          fields: [{ name: "title", weight: 5, highlight: true }],
          algorithm: "bm25",
          persisted: { name: "docs_fts" },
        });
        const viaSearchIndex = await roSearchIdx.search("entry0150key");

        roSearchIdx.destroy();
        roFts.close();
        await roDb.close();

        return {
          visibleTables,
          allTables,
          blockCount: buildStats.blockCount,
          cachedBlocksAfterExact: afterExactStats.cachedBlocks,
          exactTotal: exact.total,
          exactId: exact.hits[0]?.id,
          exactHasTailMarker: exact.hits[0]?.row?.body?.includes("tailmarker150"),
          exactHighlight: exact.hits[0]?.highlights?.title,
          exactSnippet: exact.hits[0]?.snippets?.body,
          prefixTotal: prefix.total,
          fuzzyIds: fuzzy.hits.map((h: any) => h.id),
          viaSearchIndexIds: viaSearchIndex.hits.map((h: any) => h.id),
        };
      }, engineName);

      expect(result.visibleTables).toEqual(["docs"]);
      expect(result.allTables).toContain("_webdb_fts_docs_fts");
      expect(result.blockCount).toBeGreaterThanOrEqual(3);
      expect(result.cachedBlocksAfterExact).toBeLessThan(result.blockCount);
      expect(result.exactTotal).toBe(1);
      expect(result.exactId).toBe(150);
      expect(result.exactHasTailMarker).toBe(true);
      expect(result.exactHighlight).toContain("<mark>entry0150key</mark>");
      expect(result.exactSnippet).toContain("<mark>entry0150key</mark>");
      expect(result.prefixTotal).toBe(10);
      expect(result.fuzzyIds).toContain(150);
      expect(result.viaSearchIndexIds).toEqual([150]);

      await context.close();
    });

    test(`${engineName}: IdbStorage persistence across reopen with ACID insert/update/delete, rollback, and autoOptimize`, async ({
      browser,
    }) => {
      const context = await browser.newContext();
      await attachVirtualOriginServer(context);
      const page = await context.newPage();
      await page.goto(baseUrl);
      await page.waitForFunction(() => (window as any).__harnessReady === true);

      const res = await page.evaluate(async (engName) => {
        const {
          WebDB,
          WasmEngine,
          JsEngine,
          IdbStorage,
          createFtsIndex,
          openFtsIndex,
        } = window as any;

        const makeEngine = () =>
          engName === "WasmEngine" ? new WasmEngine() : new JsEngine();
        const dbName = `fts_idb_e2e_${engName}_${Date.now()}`;

        const db1 = await WebDB.open({
          name: dbName,
          engine: makeEngine(),
          storage: new IdbStorage(dbName),
          crossTabSync: false,
        });

        await db1.createTable("notes", [
          { name: "id", type: "INT32", primaryKey: true },
          { name: "title", type: "TEXT" },
          { name: "body", type: "TEXT" },
        ]);
        await db1.insertMany("notes", [
          { id: 1, title: "Alpha Note", body: "Initial indexed content" },
          { id: 2, title: "Beta Note", body: "Browser IndexedDB persistence" },
        ]);

        const fts1 = await createFtsIndex(db1, {
          name: "notes_fts",
          table: "notes",
          fields: [
            { name: "title", weight: 4, highlight: true },
            { name: "body", weight: 1, snippet: true },
          ],
          autoOptimizeThreshold: 3,
        });

        // Delta 1: insert
        await db1.insert("notes", { id: 3, title: "Gamma Note", body: "Incremental update test" });
        // Rolled-back tx must NOT persist
        try {
          await db1.transaction(async (tx: any) => {
            await tx.insert("notes", { id: 99, title: "Ghost", body: "Should vanish on rollback" });
            throw new Error("rollback");
          });
        } catch {}
        // Delta 2: update
        await db1.update("notes", 1, { title: "Alpha Updated" });
        // Delta 3: delete -> triggers autoOptimizeThreshold=3!
        await db1.delete("notes", 2);

        const statsBeforeClose = await fts1.stats();
        fts1.close();
        await db1.close();

        // Reopen from real browser IndexedDB
        const db2 = await WebDB.open({
          name: dbName,
          engine: makeEngine(),
          storage: new IdbStorage(dbName),
          crossTabSync: false,
        });
        const fts2 = await openFtsIndex(db2, "notes_fts");
        const alphaRes = await fts2.search("updated");
        const betaRes = await fts2.search("indexeddb");
        const ghostRes = await fts2.search("ghost");
        const gammaRes = await fts2.search("incremental");
        const visibleTables = await db2.getTableNames();
        const statsAfterReopen = await fts2.stats();

        fts2.close();
        await db2.close();

        return {
          visibleTables,
          deltaBeforeClose: statsBeforeClose.deltaCount,
          docsAfterReopen: statsAfterReopen.totalDocuments,
          alphaIds: alphaRes.hits.map((h: any) => h.id),
          betaTotal: betaRes.total,
          ghostTotal: ghostRes.total,
          gammaIds: gammaRes.hits.map((h: any) => h.id),
        };
      }, engineName);

      expect(res.visibleTables).toEqual(["notes"]);
      expect(res.deltaBeforeClose).toBe(0);
      expect(res.docsAfterReopen).toBe(2);
      expect(res.alphaIds).toEqual([1]);
      expect(res.betaTotal).toBe(0);
      expect(res.ghostTotal).toBe(0);
      expect(res.gammaIds).toEqual([3]);

      await context.close();
    });
  }
});
