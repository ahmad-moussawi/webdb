# Type-Safe ORM (`@ahmadmoussawi/webdb/orm`)

WebDB includes an optional, class-first ORM via the **`@ahmadmoussawi/webdb/orm`** subpath export. Because it lives in its own tree-shakeable entry point, it adds **0 bytes** to your core `@ahmadmoussawi/webdb` bundle unless you import it.

Unlike runtime proxy or decorator ORMs, WebDB's ORM is **zero-magic**:

- **Class-first definitions**: Models extend `Model` and declare `static readonly table`, `static readonly columns`, explicit `declare` TypeScript properties, and explicit relation methods (`hasOne`, `hasMany`, `belongsTo`, `belongsToMany`).
- **Compile-time drift detection**: `createOrm(db, models)` statically rejects models whose declared properties disagree with `static readonly columns` (missing keys, extra columns, wrong types, or mismatched nullability).
- **No implicit lazy loading**: Eager-loaded relations live in `instance.relations`, statically narrowed to **only** the relations you requested via `.with(...)` or `instance.load(...)`.
- **No global database singleton**: Every repository, query, transaction, and model instance is explicitly bound to a `WebDB` instance (or transaction handle).
- **Zero hidden naming guesses**: Table names, foreign keys, camelCase-to-snake_case column mappings, and pivot keys are all explicit—no pluralizer or runtime `Proxy` magic.

---

## Documentation Guide Map

| Guide | What You'll Learn |
| :--- | :--- |
| **[Models, Columns & Schema](./models-and-columns)** | Class definitions, `col.*` builders & casts, modifiers, composite keys, indexes, `syncSchema()`, and migration helpers |
| **[CRUD, Hooks & Soft Deletes](./crud-and-lifecycle)** | `create`, `createMany`, `make`, `hydrate`, `upsert`, `firstOrCreate`, `updateOrCreate`, dirty tracking, hooks, soft deletes & `toJSON()` |
| **[Querying, Scopes & Pagination](./querying-and-scopes)** | `ModelQueryBuilder`, filtering, string predicates, scopes, `.paginate()`, `.chunk()`, typed aggregates, and bulk mutations |
| **[Relations & Eager Loading](./relations)** | `HasOne`, `HasMany`, `BelongsTo`, `BelongsToMany` with pivot columns, batched `.with()`, `.withCount()`, and `.whereHas()` |
| **[Transactions & Live Queries](./transactions-and-reactivity)** | ACID `orm.transaction()`, nested savepoints, reactive `.live()` & `.liveFirst()`, React/Vue/Angular usage, and search interop |

---

## End-to-End Quick Start

Here is a complete, runnable example covering model definition, schema sync, inserts, eager loading, dirty-tracked updates, and live subscriptions:

```typescript
import { WebDB, WasmEngine, IdbStorage } from "@ahmadmoussawi/webdb";
import {
  Model,
  col,
  createOrm,
  type HasMany,
  type BelongsTo,
} from "@ahmadmoussawi/webdb/orm";

// 1. Define models with explicit columns, TS properties & relations
export class User extends Model {
  static readonly table = "users";
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    name: col.text().notNull(),
    email: col.text().notNull().unique(),
    isActive: col.boolean().column("is_active").default(true),
    createdAt: col.timestamp().column("created_at"),
    updatedAt: col.timestamp().column("updated_at"),
  };

  static readonly timestamps = {
    createdAt: "createdAt",
    updatedAt: "updatedAt",
  } as const;

  declare id: number;
  declare name: string;
  declare email: string;
  declare isActive: boolean;
  declare createdAt: Date;
  declare updatedAt: Date;

  public posts(): HasMany<Post, "authorId"> {
    return this.hasMany(() => Post, { foreignKey: "authorId", localKey: "id" });
  }
}

export class Post extends Model {
  static readonly table = "posts";
  static readonly columns = {
    id: col.uuid().primaryKey().autoUuid(),
    authorId: col.int32().column("author_id").notNull().indexed(),
    title: col.text().notNull(),
    published: col.boolean().default(false),
    createdAt: col.timestamp().column("created_at"),
  };

  static readonly timestamps = { createdAt: "createdAt" } as const;

  declare id: string;
  declare authorId: number;
  declare title: string;
  declare published: boolean;
  declare createdAt: Date;

  public author(): BelongsTo<User> {
    return this.belongsTo(() => User, { foreignKey: "authorId", ownerKey: "id" });
  }
}

// 2. Open WebDB & create the typed ORM instance
const db = await WebDB.open({
  name: "blog_app",
  engine: new WasmEngine(),
  storage: new IdbStorage("blog_app"),
});

export const orm = createOrm(db, { users: User, posts: Post });
await orm.syncSchema();

// 3. Create & relate records
const alice = await orm.users.create({
  name: "Alice",
  email: "alice@webdb.dev",
});

await alice.posts().createMany([
  { title: "Local-First Architecture", published: true },
  { title: "Draft Notes", published: false },
]);

// 4. Query with compile-time narrowed eager loading & counts
const authors = await orm.users
  .query()
  .where("isActive", "=", true)
  .with({
    posts: {
      where: (q) => q.where("published", "=", true),
      orderBy: { column: "createdAt", direction: "desc" },
    },
  })
  .withCount({ posts: true })
  .get();

console.log(authors[0].relations.posts[0].title); // "Local-First Architecture"
console.log(authors[0].counts.posts);             // 2

// 5. Dirty-tracked save (updates only changed columns + updatedAt)
alice.name = "Alice M.";
await alice.save();

// 6. Subscribe to reactive updates (parent or child table writes trigger refresh)
const sub = orm.users
  .query()
  .with({ posts: true })
  .live((users) => {
    console.log("Users refreshed:", users.length);
  });

// Later, clean up the subscription:
sub.destroy();
```

---

## Modular Tree-Shakeable Imports

You can combine `@ahmadmoussawi/webdb/orm` with `/slim`, `/core/*`, and `/storage/*` subpath exports to keep your bundle minimal:

```typescript
import { WebDB } from "@ahmadmoussawi/webdb/slim";
import { WasmEngine } from "@ahmadmoussawi/webdb/core/wasm"; // or @ahmadmoussawi/webdb/core/js
import { IdbStorage } from "@ahmadmoussawi/webdb/storage/idb"; // or OpfsStorage / MemoryStorage
import { Model, col, createOrm } from "@ahmadmoussawi/webdb/orm";
```

> [!TIP]
> The ORM works identically across both `WasmEngine` and `JsEngine`, as well as `IdbStorage`, `OpfsStorage`, `MemoryStorage`, and `NodeFsStorage`. See [Storage Backends & Config](/guides/storage-and-configuration) for runtime details.
