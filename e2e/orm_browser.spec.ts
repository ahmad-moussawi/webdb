import { test, expect, type BrowserContext } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const baseUrl = 'http://localhost/orm_harness.html';

async function attachVirtualOriginServer(
  context: BrowserContext,
): Promise<void> {
  await context.route('http://localhost/**', async (route) => {
    const url = new URL(route.request().url());
    const reqPath = url.pathname;

    if (reqPath === '/' || reqPath === '/orm_harness.html') {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>WebDB ORM E2E Harness</title>
  <script type="importmap">
    {
      "imports": {
        "@ahmadmoussawi/webdb": "/dist/webdb.js",
        "@ahmadmoussawi/webdb/slim": "/dist/slim.js",
        "@ahmadmoussawi/webdb/orm": "/dist/orm.js"
      }
    }
  </script>
</head>
<body>
  <script type="module">
    import { WebDB, WasmEngine, JsEngine, IdbStorage, MemoryStorage } from '@ahmadmoussawi/webdb';
    import { Model, col, createOrm } from '@ahmadmoussawi/webdb/orm';

    class Role extends Model {
      static table = 'roles';
      static columns = {
        id: col.int32().primaryKey().autoInc(),
        name: col.text().notNull().unique(),
      };
    }

    class Post extends Model {
      static table = 'posts';
      static columns = {
        id: col.uuid().primaryKey().autoUuid(),
        authorId: col.int32().column('author_id').notNull().indexed(),
        title: col.text().notNull(),
        published: col.boolean().default(false),
        deletedAt: col.timestamp().column('deleted_at').nullable(),
      };
      static softDeletes = 'deletedAt';
      author() {
        return this.belongsTo(() => User, { foreignKey: 'authorId', ownerKey: 'id' });
      }
    }

    class User extends Model {
      static table = 'users';
      static columns = {
        id: col.int32().primaryKey().autoInc(),
        externalUlid: col.ulid().column('external_ulid').autoUlid(),
        bigCounter: col.int64().column('big_counter').default(0n),
        name: col.text().notNull(),
        isActive: col.boolean().column('is_active').default(true),
        meta: col.json().nullable(),
        avatar: col.blob().nullable(),
        createdAt: col.timestamp().column('created_at'),
        updatedAt: col.timestamp().column('updated_at'),
      };
      static timestamps = { createdAt: 'createdAt', updatedAt: 'updatedAt' };
      posts() {
        return this.hasMany(() => Post, { foreignKey: 'authorId', localKey: 'id' });
      }
      roles() {
        return this.belongsToMany(() => Role, {
          pivotTable: 'role_user',
          foreignPivotKey: 'user_id',
          relatedPivotKey: 'role_id',
          pivotColumns: {
            assignedAt: col.timestamp().column('assigned_at').default(() => new Date()),
            level: col.int32().default(1),
          },
        });
      }
    }

    window.WebDB = WebDB;
    window.WasmEngine = WasmEngine;
    window.JsEngine = JsEngine;
    window.IdbStorage = IdbStorage;
    window.MemoryStorage = MemoryStorage;
    window.createOrm = createOrm;
    window.OrmModels = { users: User, posts: Post, roles: Role };
    window.__ormHarnessReady = true;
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
        contentType: 'text/plain',
        body: `Not Found: ${reqPath}`,
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.js': 'application/javascript',
      '.mjs': 'application/javascript',
      '.wasm': 'application/wasm',
      '.json': 'application/json',
      '.html': 'text/html',
    };

    await route.fulfill({
      status: 200,
      contentType: mimeMap[ext] || 'application/octet-stream',
      body: fs.readFileSync(filePath),
    });
  });
}

test.describe('Real Browser E2E: @ahmadmoussawi/webdb/orm', () => {
  test('1. Loads built /dist/orm.js + /dist/slim.js ESM bundles with WasmEngine, native UUID/ULID, relations, and JSON serialization', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await attachVirtualOriginServer(context);
    const page = await context.newPage();
    await page.goto(baseUrl);
    await page.waitForFunction(() => (window as any).__ormHarnessReady === true);

    const result = await page.evaluate(async () => {
      const { WebDB, WasmEngine, MemoryStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name: 'browser_orm_mem',
        engine: new WasmEngine(),
        storage: new MemoryStorage(),
      });
      const orm = createOrm(db, OrmModels);
      await orm.syncSchema();

      const admin = await orm.roles.create({ name: 'admin' });
      const user = await orm.users.create({
        name: 'BrowserUser',
        bigCounter: 9007199254740993n,
        meta: { theme: 'dark' },
        avatar: new Uint8Array([10, 20, 30]),
      });
      await user.posts().create({ title: 'Hello Chromium', published: true });
      await user.roles().attach({ [admin.id]: { level: 9 } });

      const fetched = await orm.users
        .query()
        .with({ posts: true, roles: true })
        .withCount({ posts: true })
        .findOrFail(user.id);

      const jsonRoundtrip = JSON.parse(JSON.stringify(fetched));
      await db.close();

      return {
        id: fetched.id,
        ulidLen: fetched.externalUlid.length,
        uuidValid: /^[0-9a-f-]{36}$/i.test(fetched.relations.posts[0].id),
        bigCounter: fetched.bigCounter.toString(),
        jsonBigCounter: jsonRoundtrip.bigCounter,
        avatar: Array.from(fetched.avatar),
        postTitle: fetched.relations.posts[0].title,
        postsCount: fetched.counts.posts,
        roleLevel: fetched.relations.roles[0].pivot.level,
        isDate: fetched.createdAt instanceof Date,
      };
    });

    expect(result.id).toBe(1);
    expect(result.ulidLen).toBe(26);
    expect(result.uuidValid).toBe(true);
    expect(result.bigCounter).toBe('9007199254740993');
    expect(result.jsonBigCounter).toBe('9007199254740993');
    expect(result.avatar).toEqual([10, 20, 30]);
    expect(result.postTitle).toBe('Hello Chromium');
    expect(result.postsCount).toBe(1);
    expect(result.roleLevel).toBe(9);
    expect(result.isDate).toBe(true);
    await context.close();
  });

  test('2. IndexedDB + WasmEngine: persists ORM models, casts, pivot columns, and autoInc across full page reload', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await attachVirtualOriginServer(context);
    const dbName = `e2e_orm_idb_reload_${Date.now()}`;

    const page = await context.newPage();
    await page.goto(baseUrl);
    await page.waitForFunction(() => (window as any).__ormHarnessReady === true);

    await page.evaluate(async (name) => {
      const { WebDB, WasmEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new WasmEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      await orm.syncSchema();

      const role = await orm.roles.create({ name: 'editor' });
      const u1 = await orm.users.create({
        name: 'PersistedAlice',
        bigCounter: 123456789012345678n,
        meta: { bio: 'Saved in IDB' },
        avatar: new Uint8Array([7, 8, 9]),
      });
      await u1.posts().create({ title: 'Reloaded Post', published: true });
      await u1.roles().sync({ [role.id]: { level: 77 } });
      await db.close();
    }, dbName);

    // Full browser reload
    await page.reload();
    await page.waitForFunction(() => (window as any).__ormHarnessReady === true);

    const afterReload = await page.evaluate(async (name) => {
      const { WebDB, WasmEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new WasmEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      // Idempotent syncSchema after reopen
      await orm.syncSchema();

      const u1 = await orm.users
        .query()
        .with({ posts: true, roles: true })
        .findOrFail(1);

      const u2 = await orm.users.create({ name: 'SecondAfterReload' });
      await db.close();

      return {
        name: u1.name,
        bigCounter: u1.bigCounter.toString(),
        meta: u1.meta,
        avatar: Array.from(u1.avatar),
        isDate: u1.createdAt instanceof Date,
        postTitle: u1.relations.posts[0].title,
        roleLevel: u1.relations.roles[0].pivot.level,
        roleAssignedIsDate: u1.relations.roles[0].pivot.assignedAt instanceof Date,
        nextAutoIncId: u2.id,
      };
    }, dbName);

    expect(afterReload.name).toBe('PersistedAlice');
    expect(afterReload.bigCounter).toBe('123456789012345678');
    expect(afterReload.meta).toEqual({ bio: 'Saved in IDB' });
    expect(afterReload.avatar).toEqual([7, 8, 9]);
    expect(afterReload.isDate).toBe(true);
    expect(afterReload.postTitle).toBe('Reloaded Post');
    expect(afterReload.roleLevel).toBe(77);
    expect(afterReload.roleAssignedIsDate).toBe(true);
    expect(afterReload.nextAutoIncId).toBe(2);
    await context.close();
  });

  test('3. Cross-tab reactive ORM live() query updates automatically when another tab creates or soft-deletes child posts', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await attachVirtualOriginServer(context);
    const dbName = `e2e_orm_crosstab_live_${Date.now()}`;

    const tab1 = await context.newPage();
    await tab1.goto(baseUrl);
    await tab1.waitForFunction(() => (window as any).__ormHarnessReady === true);

    await tab1.evaluate(async (name) => {
      const { WebDB, JsEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new JsEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      await orm.syncSchema();
      await orm.users.create({ name: 'Alice' });

      const snapshots: any[] = [];
      const live = orm.users
        .query()
        .with({
          posts: {
            orderBy: { column: 'title', direction: 'asc' },
          },
        })
        .live((rows: any[]) => {
          snapshots.push(
            rows.map((u) => ({
              name: u.name,
              posts: u.relations.posts.map((p: any) => p.title),
            })),
          );
        });

      (window as any).__tab1Db = db;
      (window as any).__tab1Live = live;
      (window as any).__liveSnapshots = snapshots;
    }, dbName);

    await tab1.waitForFunction(
      () => ((window as any).__liveSnapshots?.length ?? 0) >= 1,
    );
    const snap0 = await tab1.evaluate(() => (window as any).__liveSnapshots);
    expect(snap0[0]).toEqual([{ name: 'Alice', posts: [] }]);

    // Tab 2 opens same IDB and inserts + soft-deletes a Post
    const tab2 = await context.newPage();
    await tab2.goto(baseUrl);
    await tab2.waitForFunction(() => (window as any).__ormHarnessReady === true);

    const createdPostId = await tab2.evaluate(async (name) => {
      const { WebDB, JsEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new JsEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      const alice = await orm.users.findOrFail(1);
      const post = await alice.posts().create({
        title: 'CrossTab Post',
        published: true,
      });
      await db.close();
      return post.id;
    }, dbName);

    await tab1.waitForFunction(() => {
      const snaps = (window as any).__liveSnapshots || [];
      const last = snaps[snaps.length - 1];
      return last?.[0]?.posts?.includes('CrossTab Post');
    });

    // Tab 2 soft-deletes that post -> Tab 1 updates again
    await tab2.evaluate(
      async ({ name, postId }) => {
        const { WebDB, JsEngine, IdbStorage, createOrm, OrmModels } =
          window as any;
        const db = await WebDB.open({
          name,
          engine: new JsEngine(),
          storage: new IdbStorage(name),
        });
        const orm = createOrm(db, OrmModels);
        const post = await orm.posts.findOrFail(postId);
        await post.delete();
        await db.close();
      },
      { name: dbName, postId: createdPostId },
    );

    await tab1.waitForFunction(() => {
      const snaps = (window as any).__liveSnapshots || [];
      return snaps.length >= 3 && snaps[snaps.length - 1]?.[0]?.posts?.length === 0;
    });

    await tab1.evaluate(async () => {
      (window as any).__tab1Live.destroy();
      await (window as any).__tab1Db.close();
    });
    await context.close();
  });

  test('4. IndexedDB ORM transaction rollback durability across page reload', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    await attachVirtualOriginServer(context);
    const dbName = `e2e_orm_tx_rollback_${Date.now()}`;

    const page = await context.newPage();
    await page.goto(baseUrl);
    await page.waitForFunction(() => (window as any).__ormHarnessReady === true);

    const txResult = await page.evaluate(async (name) => {
      const { WebDB, WasmEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new WasmEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      await orm.syncSchema();

      await orm.transaction(async (tx: any) => {
        const u = await tx.users.create({ name: 'CommittedUser' });
        await tx.posts.create({ authorId: u.id, title: 'CommittedPost' });
      });

      let rolledBack = false;
      try {
        await orm.transaction(async (tx: any) => {
          const u = await tx.users.create({ name: 'RolledBackUser' });
          await tx.posts.create({ authorId: u.id, title: 'RolledBackPost' });
          throw new Error('force_orm_rollback');
        });
      } catch {
        rolledBack = true;
      }

      await db.close();
      return { rolledBack };
    }, dbName);

    expect(txResult.rolledBack).toBe(true);

    await page.reload();
    await page.waitForFunction(() => (window as any).__ormHarnessReady === true);

    const verified = await page.evaluate(async (name) => {
      const { WebDB, WasmEngine, IdbStorage, createOrm, OrmModels } =
        window as any;
      const db = await WebDB.open({
        name,
        engine: new WasmEngine(),
        storage: new IdbStorage(name),
      });
      const orm = createOrm(db, OrmModels);
      const users = await orm.users.all();
      const posts = await orm.posts.all();
      await db.close();
      return {
        users: users.map((u: any) => u.name),
        posts: posts.map((p: any) => p.title),
      };
    }, dbName);

    expect(verified.users).toEqual(['CommittedUser']);
    expect(verified.posts).toEqual(['CommittedPost']);
    await context.close();
  });
});
