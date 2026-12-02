# Database Migrations

In a local-first web application, each user's browser stores its own persistent copy of the database in IndexedDB or OPFS. While one user might open your app every day (upgrading incrementally from `v1` ➔ `v2` ➔ `v3`), another user might return after three months and jump directly from `v1` ➔ `v8`.

WebDB makes browser-side schema and data migrations safe and deterministic because **DDL operations (`createTable`, `addColumn`, `renameColumn`, `dropColumn`, `createIndex`) and DML operations (`insert`, `update`, `delete`) can run together inside a single ACID `db.transaction()`**. If any step in a migration fails, WebDB rolls back the entire transaction—including allocated catalog pages and B+Tree indexes—leaving the user's database untouched.

---

## 1. Using the Built-in Migration Runner (`@ahmadmoussawi/webdb/migrations`)

WebDB provides an official, zero-overhead migration package exported via the subpath **`@ahmadmoussawi/webdb/migrations`**. Because it is a separate subpath export, it adds **0 bytes** to your core bundle unless explicitly imported.

### Defining Migrations

A migration defines a `version` (integer or string timestamp/semver), a descriptive `name`, an `up` forward migration handler, and an optional `down` rollback handler:

```typescript
import { WebDB } from "@ahmadmoussawi/webdb";
import { Migrator, type Migration } from "@ahmadmoussawi/webdb/migrations";

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "001_create_catalog_tables",
    async up(tx) {
      await tx.createTable("categories", [
        { name: "id", type: "UUID", primaryKey: true },
        { name: "name", type: "TEXT", notNull: true },
      ]);

      await tx.createTable("items", [
        { name: "id", type: "UUID", primaryKey: true },
        { name: "category_id", type: "UUID", notNull: true },
        { name: "sku", type: "TEXT", notNull: true },
        { name: "name", type: "TEXT", notNull: true },
        { name: "price_cents", type: "INT32", notNull: true },
      ]);

      await tx.createIndex("items", ["category_id"], {
        name: "idx_items_category_id",
      });
      await tx.createIndex("items", ["sku"], {
        name: "idx_items_sku",
        unique: true,
      });
    },
    async down(tx) {
      await tx.dropTable("items");
      await tx.dropTable("categories");
    },
  },
  {
    version: 2,
    name: "002_add_item_barcode_and_active_flag",
    async up(tx) {
      await tx.addColumn("items", { name: "barcode", type: "TEXT" });
      await tx.addColumn(
        "items",
        { name: "is_active", type: "INT32", notNull: true },
        1, // Default value populated for all existing rows
      );

      await tx.createIndex("items", ["barcode"], {
        name: "idx_items_barcode",
      });
    },
    async down(tx) {
      await tx.dropColumn("items", "barcode");
      await tx.dropColumn("items", "is_active");
    },
  },
  {
    version: 3,
    name: "003_create_orders_and_payments",
    async up(tx) {
      await tx.createTable("orders", [
        { name: "id", type: "UUID", primaryKey: true },
        { name: "status", type: "TEXT", notNull: true },
        { name: "total_cents", type: "INT32", notNull: true },
        { name: "created_at", type: "INT64", notNull: true },
      ]);

      await tx.createIndex("orders", ["status", "created_at"], {
        name: "idx_orders_status_created",
      });
    },
    async down(tx) {
      await tx.dropTable("orders");
    },
  },
];
```

### Running Pending Migrations on Startup

Use the `Migrator` class or the convenient `runMigrations()` helper function during your application's bootstrap phase:

```typescript
import { WebDB, WasmEngine, IdbStorage } from "@ahmadmoussawi/webdb";
import { Migrator, runMigrations } from "@ahmadmoussawi/webdb/migrations";

const db = await WebDB.open({
  engine: new WasmEngine(),
  storage: new IdbStorage("my_app_db"),
});

// Option A: Quick one-liner
const result = await runMigrations(db, MIGRATIONS);
console.log(`Executed ${result.executed.length} migrations in batch ${result.batch}`);

// Option B: Using the Migrator instance
const migrator = new Migrator(db, {
  tableName: "_migrations", // default tracking table
  migrations: MIGRATIONS,
  mode: "atomic", // 'atomic' (default) or 'per-migration'
  onMigrationStart: (m, dir) => console.log(`Starting migration ${m.name} (${dir})...`),
  onMigrationSuccess: (m, dir, ms) => console.log(`Finished ${m.name} in ${ms}ms`),
  onMigrationError: (m, dir, err) => console.error(`Migration ${m.name} failed!`, err),
});

// Run all pending migrations:
await migrator.up();

// Check status:
const status = await migrator.status();
console.log(`Applied: ${status.applied.length}, Pending: ${status.pending.length}`);

// Roll back the latest batch:
await migrator.down();

// Roll back exactly 1 migration:
await migrator.down({ step: 1 });

// Reset entire database schema back to step 0:
await migrator.reset();
```

---

## 2. Built-in Idempotent DDL & Schema Inspection

WebDB provides first-class idempotent DDL methods and schema inspection APIs directly on `db` (and inside transactions via `tx`), removing the need for custom userland wrapper helpers:

```typescript
// --- Idempotent Tables ---
// Creates table if missing; returns existing TableMeta without error if it already exists
await tx.createTableIfNotExists("users", [
  { name: "id", type: "UUID", primaryKey: true },
  { name: "email", type: "TEXT", notNull: true },
]);

// Drops table if present; returns false without throwing if table doesn't exist
const dropped = await tx.dropTableIfExists("deprecated_table");

// --- Idempotent Columns ---
// Safely adds column if missing; no-op if column already exists
await tx.addColumnIfNotExists(
  "users",
  { name: "is_active", type: "INT32", notNull: true },
  1, // defaultValue applied to all existing rows
);

// Safely drops column if present; no-op if already dropped
await tx.dropColumnIfExists("users", "legacy_status");

// --- Idempotent Indexes ---
// Safely creates index if missing; no-op if index with same name or columns exists
await tx.createIndexIfNotExists("users", ["email"], {
  name: "idx_users_email",
  unique: true,
});

// Safely drops index; returns false without throwing if index is not found
await tx.dropIndexIfExists("idx_users_old_index");
```

### Inspecting Schemas Before Running DDL

You can also inspect database schema and table metadata directly:

```typescript
// Fast table & column checks on db / tx:
if (!(await tx.hasTable("orders"))) {
  // table does not exist
}

if (!(await tx.hasColumn("users", "phone"))) {
  await tx.addColumn("users", { name: "phone", type: "TEXT" });
}

if (!(await tx.hasIndex("users", "idx_users_phone"))) {
  await tx.createIndex("users", "phone", { name: "idx_users_phone" });
}

// Inspect table metadata and columns:
const meta = await tx.getTable("users");
if (meta.hasColumn("phone")) {
  const col = meta.getColumn("phone");
  console.log(`Column ${col?.name} has type ${col?.type}`);
}

if (meta.hasIndex("idx_users_phone") || meta.hasIndex(["phone"])) {
  console.log("Index is active on users(phone)");
}
```

---

## 3. Data Backfills & Column Transformations

Sometimes a schema migration requires computing values from existing columns (for example, splitting a `full_name` column or computing `normalized_email` before adding a unique index).

Because `tx` inside `db.transaction()` supports both DDL and DML, you can add a nullable column, backfill rows, and then index the column atomically:

```typescript
const backfillCustomerEmailsMigration: Migration = {
  version: 4,
  name: "004_backfill_normalized_customer_email",
  async up(tx) {
    // 1. Add the new column
    await tx.addColumn("customers", {
      name: "email_normalized",
      type: "TEXT",
    });

    // 2. Read existing rows and backfill computed values inside the same transaction
    const customers = await tx
      .from("customers")
      .select("id", "email")
      .toArray();

    for (const c of customers) {
      const normalized = String(c.email ?? "")
        .trim()
        .toLowerCase();
      await tx.update("customers", c.id as string, {
        email_normalized: normalized,
      });
    }

    // 3. Build a unique B+Tree index on the newly populated column
    await tx.createIndex("customers", ["email_normalized"], {
      name: "idx_customers_email_norm",
      unique: true,
    });
  },
};
```

> [!TIP]
> **Automatic Index Backfill:** Whenever you call `tx.createIndex(tableName, columns)` on a table that already contains rows, WebDB automatically scans all existing rows and populates the new B+Tree index—and verifies uniqueness if `unique: true` is set.

---

## 4. Multi-Tab Safety During Migrations

Users frequently open multiple browser tabs of the same web application simultaneously. WebDB handles concurrent startup migrations automatically:

1. **Cross-Tab Write Serialization (`navigator.locks`):** Only one tab can execute a write `db.transaction()` at a time. If Tab A and Tab B both boot simultaneously, Tab A acquires the exclusive transaction lock, runs the pending migrations, and updates `_migrations`.
2. **Automatic Catalog Reload (`BroadcastChannel`):** When Tab A commits the migration transaction, WebDB increments the database's schema epoch and broadcasts a commit notification. Before Tab B executes its next query or transaction, it automatically reloads Page 1, pins any newly allocated catalog or overflow pages, and sees that `_migrations` is already up to date.

> [!IMPORTANT]
> **Re-check `_migrations` Inside the Transaction When Multi-Tab Races Are Possible:**
> If two tabs boot at the exact same millisecond, checking `_migrations` *inside* `db.transaction()` guarantees the second tab sees the version committed by the first tab:
>
> ```typescript
> await db.transaction(async (tx) => {
>   const applied = await tx.from("_migrations").select("version").toArray();
>   const appliedSet = new Set(applied.map((r) => Number(r.version)));
>
>   for (const m of MIGRATIONS) {
>     if (!appliedSet.has(m.version)) {
>       await m.up(tx);
>       await tx.insert("_migrations", {
>         version: m.version,
>         name: m.name,
>         applied_at: Date.now(),
>       });
>     }
>   }
> });
> ```

---

## 5. Using Migrations with the ORM (`@ahmadmoussawi/webdb/orm`)

If you use WebDB's optional [Type-Safe ORM](/orm/), you don't have to duplicate column and index definitions inside your initial migrations. Import `toTableDefinition()`, `toIndexDefinitions()`, and `toPivotTableDefinitions()` from `@ahmadmoussawi/webdb/orm` and pass their output directly to `tx`:

```typescript
import type { Migration } from "@ahmadmoussawi/webdb/migrations";
import {
  toTableDefinition,
  toIndexDefinitions,
  toPivotTableDefinitions,
} from "@ahmadmoussawi/webdb/orm";
import { User, Post, Role } from "./models";

const models = { users: User, posts: Post, roles: Role };

export const initialOrmMigration: Migration = {
  version: 1,
  name: "001_initial_orm_schema",
  async up(tx) {
    for (const ModelCtor of Object.values(models)) {
      const { table, columns } = toTableDefinition(ModelCtor);
      await tx.createTableIfNotExists(table, columns);

      for (const idx of toIndexDefinitions(ModelCtor)) {
        await tx.createIndexIfNotExists(idx.table, idx.columns, idx.options);
      }
    }

    const pivots = toPivotTableDefinitions(models);
    for (const pivot of pivots.tables) {
      await tx.createTableIfNotExists(pivot.table, pivot.columns);
    }
    for (const idx of pivots.indexes) {
      await tx.createIndexIfNotExists(idx.table, idx.columns, idx.options);
    }
  },
};
```

You can also run ORM queries directly against `tx` inside migration backfills via `createOrm(tx, models)`. See the dedicated **[ORM Schema Sync & Migrations](/orm/migrations)** guide for full examples covering `v1` setup, `ALTER TABLE` upgrades, and data backfills.

---

## Related Guides

- **[ALTER TABLE (`rename`, `addColumn`, `dropColumn`)](./migrations-and-alter-table.md):** Detailed reference for individual table and column modification APIs.
- **[Transactions & Savepoints](./transactions.md):** Learn how nested `tx.transaction()` savepoints and WAL crash recovery work.

