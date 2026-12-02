# Models, Columns & Schema Sync

Every ORM model is a plain TypeScript class backed by `Model`. You can define columns once with `Model.define({ ... })` (or standalone `defineModel({ ... })`) so instance properties, `readonly` modifiers, nullability, and key validation are inferred automatically—or extend `Model` directly with explicit `static readonly` + `declare` fields.

---

## 1. Defining Models (`Model.define()` & `defineModel()`)

Extending `Model.define({ ... })` gives you a single source of truth for columns while keeping relations, scopes, getters, and methods inside the class body:

```typescript
import {
  Model,
  defineModel,
  col,
  type HasOne,
  type HasMany,
  type BelongsTo,
  type BelongsToMany,
  type ModelQueryBuilder,
} from "@ahmadmoussawi/webdb/orm";

export class User extends Model.define({
  table: "users",
  columns: {
    id: col.int32().primaryKey().autoInc(),
    externalId: col.uuid().column("external_id").autoUuid().readonly(),
    name: col.text().notNull(),
    email: col.text().notNull().unique(),
    passwordHash: col.text().column("password_hash").notNull().hidden(),
    isActive: col.boolean().column("is_active").default(true),
    role: col.enum(["admin", "member"] as const).default("member"),
    meta: col.json<{ bio?: string; tags?: string[] }>().nullable(),
    createdAt: col.timestamp().column("created_at"),
    updatedAt: col.timestamp().column("updated_at"),
    deletedAt: col.timestamp().column("deleted_at").nullable(),
  },
  // Secondary & unique composite indexes (column names checked at compile time)
  indexes: [
    { columns: ["role", "isActive"], name: "idx_users_role_active" },
  ],
  // Auto-managed timestamp keys (checked against `columns`)
  timestamps: {
    createdAt: "createdAt",
    updatedAt: "updatedAt",
  },
  // Soft-delete timestamp key (checked against `columns`)
  softDeletes: "deletedAt",
  // Lifecycle hooks (`user` is already fully typed from `columns`)
  hooks: {
    beforeCreate: (user) => {
      user.email = user.email.toLowerCase();
    },
  },
}) {
  // Zero `declare` lines needed:
  // `this.id: number`, `readonly this.externalId: string`, `this.meta: ... | null`
  // are all inferred automatically from `columns`.

  // Optional reusable query scopes
  static readonly scopes: {
    active: (q: ModelQueryBuilder<typeof User>) => void;
    byRole: (q: ModelQueryBuilder<typeof User>, role: "admin" | "member") => void;
  } = {
    active: (q) => q.where("isActive", "=", true),
    byRole: (q, role) => q.where("role", "=", role),
  };

  // Explicit relation methods
  public profile(): HasOne<Profile, "userId"> {
    return this.hasOne(() => Profile, { foreignKey: "userId", localKey: "id" });
  }

  public posts(): HasMany<Post, "authorId"> {
    return this.hasMany(() => Post, { foreignKey: "authorId", localKey: "id" });
  }

  public roles(): BelongsToMany<Role, { assignedAt: Date }> {
    return this.belongsToMany(() => Role, {
      pivotTable: "role_user",
      foreignPivotKey: "user_id",
      relatedPivotKey: "role_id",
      pivotColumns: {
        assignedAt: col.timestamp().column("assigned_at").default(() => new Date()),
      },
    });
  }

  // Computed getters & instance helper methods work naturally
  public get displayName(): string {
    return `${this.name} <${this.email}>`;
  }
}

// For simple lookup/pivot entities with no custom methods or relations,
// `defineModel(...)` works standalone without subclassing:
export const Tag = defineModel({
  table: "tags",
  columns: {
    id: col.int32().primaryKey().autoInc(),
    slug: col.text().notNull().unique(),
  },
});
```

### Explicit Class Syntax (`extends Model` + `declare`) & Drift Checks

Prefer keeping every static property written directly on the class body (or need to attach properties programmatically before `createOrm()`)? Extending `Model` directly is 100% equivalent:

```typescript
export class Profile extends Model {
  static readonly table = "profiles";
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    userId: col.int32().column("user_id").notNull().unique(),
    bio: col.text().notNull(),
  };

  declare id: number;
  declare userId: number;
  declare bio: string;

  public user(): BelongsTo<User> {
    return this.belongsTo(() => User, { foreignKey: "userId", ownerKey: "id" });
  }
}
```

> [!IMPORTANT]
> When extending `Model` directly, always use `declare` for column fields (`declare bio: string;`), **never** definite assignment (`public bio!: string;`). With `target: ESNext` / `useDefineForClassFields: true`, uninitialized class fields emit `this.bio = undefined` after `super()`, overwriting hydrated values at construction time.

When you pass explicit `Model` subclasses to `createOrm(db, { profiles: Profile })`, TypeScript runs a compile-time parity check (`ValidModelConstructor`):
- Every key in `static readonly columns` must exist on the class instance with a matching type (including `| null` for `.nullable()` columns).
- Marking a `.readonly()` column with `declare readonly` prevents both `instance.update({ ... })` and direct TS assignment.

---

## 2. Column Builders (`col.*`)

All 7 native WebDB storage types and higher-level application codecs are built via `col`:

| Builder | Storage Type | TypeScript Type | Notes |
| :--- | :--- | :--- | :--- |
| `col.int32()` | `INT32` | `number` | Supports `.primaryKey().autoInc()` (rejects non-32-bit ints/NaN) |
| `col.int64()` | `INT64` | `bigint` | Supports `.primaryKey().autoInc()` (stores 64-bit signed `bigint`) |
| `col.float64()` | `FLOAT64` | `number` | 64-bit IEEE float (rejects `NaN`) |
| `col.text()` | `TEXT` | `string` | UTF-8 string |
| `col.blob()` | `BLOB` | `Uint8Array` | Raw binary bytes |
| `col.uuid()` | `UUID` | `string` | 16-byte packed binary UUID; `.autoUuid()` generates v4 UUID |
| `col.ulid()` | `ULID` | `string` | 16-byte packed binary ULID; `.autoUlid()` generates monotonic ULID |
| `col.boolean()` | `INT32` | `boolean` | Stored as `1` / `0` |
| `col.timestamp()` / `col.date()` | `INT64` (or `TEXT`) | `Date` | Epoch milliseconds (`INT64`) by default, or ISO-8601 (`TEXT`) via `.asIsoString()` |
| `col.json<T>()` | `TEXT` | `T` | Automatic `JSON.stringify` / `JSON.parse` with structural dirty tracking |
| `col.enum(values)` | `TEXT` / `INT32` / `FLOAT64` | Union literal | Validates allowed values on both read and write |
| `col.custom(dbType, codec)` | Any `DataType` | Custom `TModel` | Custom `toDb(value)` / `fromDb(raw)` bidirectional codec |

### Timestamps: Epoch `INT64` vs ISO-8601 `TEXT`

By default, `col.timestamp()` and `col.date()` store `Date` values as compact 64-bit epoch milliseconds (`INT64`). Chain `.asIsoString()` to store canonical ISO-8601 strings in a `TEXT` column while still reading/writing `Date` objects in TypeScript:

```typescript
static readonly columns = {
  id: col.ulid().primaryKey().autoUlid(),
  publishedAt: col.timestamp().column("published_at").nullable(),
  scheduledIso: col.timestamp().column("scheduled_iso").asIsoString().nullable(),
};
```

Both formats support chronological comparisons (`>`, `<=`, `orderBy`, `latest()`, `oldest()`, `min()`, `max()`) in queries.

### Custom Binary/Text Codecs (`col.custom`)

Use `col.custom(dbType, codec)` to map any domain type onto any WebDB column type:

```typescript
import { DataType } from "@ahmadmoussawi/webdb";
import { Model, col } from "@ahmadmoussawi/webdb/orm";

// Store integer cents in INT64 while exposing decimal USD dollars or a Money object
export class Invoice extends Model {
  static readonly table = "invoices";
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    amount: col
      .custom<{ cents: number; currency: "USD" | "EUR" }, string>(DataType.TEXT, {
        toDb: (v) => `${v.currency}:${v.cents}`,
        fromDb: (raw) => {
          const [currency, cents] = raw.split(":");
          return { currency: currency as "USD" | "EUR", cents: Number(cents) };
        },
      })
      .notNull(),
  };

  declare id: number;
  declare amount: { cents: number; currency: "USD" | "EUR" };
}
```

### Standalone ULID Helper (`generateUlid`)

If you want to pre-generate sortable ULIDs outside of `.autoUlid()`, import `generateUlid`:

```typescript
import { generateUlid } from "@ahmadmoussawi/webdb/orm";

const id = generateUlid(); // 26-char Crockford Base32 string, monotonic within the same ms
```

---

## 3. Column Modifiers

| Modifier | Effect |
| :--- | :--- |
| `.primaryKey()` | Marks the column as primary key (implies `.notNull()`; multiple columns form a composite PK). |
| `.autoInc()` | Marks an `int32()` or `int64()` key as auto-incremented (makes it optional in `create()`). |
| `.autoUuid()` / `.autoUlid()` | Generates a UUID v4 or monotonic ULID automatically on `create()` / `make()` / `upsert()` when omitted. |
| `.notNull()` | Enforces `NOT NULL` at both the schema and TypeScript levels. |
| `.nullable()` | Types the attribute as `T \| null` and makes it optional on `create()` (defaults to `null`). |
| `.default(valueOrFn)` | Supplies a static value or factory function `() => T` when omitted on `create()` / `make()`. |
| `.unique()` | Emits a unique B+Tree index for this column during `syncSchema()` / `toIndexDefinitions()`. |
| `.indexed()` | Emits a non-unique B+Tree index for this column during `syncSchema()` / `toIndexDefinitions()`. |
| `.column("db_name")` | Maps the camelCase TS property name to a different DB column name (e.g. `"password_hash"`). |
| `.hidden()` | Excludes the property from `instance.toObject()` and `JSON.stringify(instance)` (`toJSON()`). |
| `.readonly()` | Excludes the field from `query().update()`, `instance.update()`, and `upsert({ mode: "merge" })`, and throws `InvalidModelConfigurationError` on post-persist `fill()`. |

---

## 4. Composite Keys & Indexes

### Composite Primary Keys

Mark multiple columns with `.primaryKey()` when modeling join entities or multi-tenant keys:

```typescript
export class Membership extends Model {
  static readonly table = "memberships";
  static readonly columns = {
    tenantId: col.uuid().column("tenant_id").primaryKey(),
    userId: col.int32().column("user_id").primaryKey(),
    role: col.enum(["owner", "editor", "viewer"] as const).default("viewer"),
  };

  declare tenantId: string;
  declare userId: number;
  declare role: "owner" | "editor" | "viewer";
}

// Lookups take an object matching all composite PK fields:
const membership = await orm.memberships.find({ tenantId: tId, userId: 42 });
const many = await orm.memberships.findMany([
  { tenantId: tId, userId: 42 },
  { tenantId: tId, userId: 99 },
]);
await orm.memberships.deleteById({ tenantId: tId, userId: 42 });
```

### Composite Indexes (`static readonly indexes`)

Declare single or multi-column indexes (referencing TypeScript property names; `.column(...)` mapping is handled automatically):

```typescript
static readonly indexes = [
  { columns: ["authorId", "published"] },
  { columns: ["authorId", "slug"], unique: true, name: "idx_posts_author_slug" },
] as const;
```

> [!TIP]
> If an index in `static readonly indexes` matches the same column list as a column's `.unique()` modifier, WebDB upgrades it cleanly to unique without emitting duplicate index definitions, and auto-generated index names are capped at 64 characters.

---

## 5. Schema Sync & Migrations

### Automatic Sync (`orm.syncSchema`)

In client-first apps or tests, `orm.syncSchema()` idempotently creates all model tables, secondary/unique indexes, and `belongsToMany` pivot tables:

```typescript
await orm.syncSchema();

// Or disable index / pivot auto-creation if managed elsewhere:
await orm.syncSchema({
  createIndexes: true,
  createPivotTables: true,
});
```

> [!NOTE]
> When two models define the same `belongsToMany` `pivotTable` symmetrically (`User.roles()` and `Role.users()`), `toPivotTableDefinitions()` merges their `pivotColumns` regardless of registration order.

### Integrating with `@ahmadmoussawi/webdb/migrations`

For versioned schema evolution across releases, convert your models using `toTableDefinition()`, `toIndexDefinitions()`, and `toPivotTableDefinitions()`:

```typescript
import { createMigrationRunner } from "@ahmadmoussawi/webdb/migrations";
import {
  toTableDefinition,
  toIndexDefinitions,
  toPivotTableDefinitions,
} from "@ahmadmoussawi/webdb/orm";
import { User, Post, Role } from "./models";

const models = { users: User, posts: Post, roles: Role };

const runner = createMigrationRunner(db, [
  {
    version: 1,
    name: "create_initial_orm_schema",
    async up(ctx) {
      for (const ModelCtor of Object.values(models)) {
        const table = toTableDefinition(ModelCtor);
        await ctx.db.createTableIfNotExists(table.table, table.columns);

        for (const idx of toIndexDefinitions(ModelCtor)) {
          await ctx.db.createIndexIfNotExists(idx.table, idx.columns, idx.options);
        }
      }

      const pivots = toPivotTableDefinitions(models);
      for (const pivotTable of pivots.tables) {
        await ctx.db.createTableIfNotExists(pivotTable.table, pivotTable.columns);
      }
      for (const pivotIdx of pivots.indexes) {
        await ctx.db.createIndexIfNotExists(pivotIdx.table, pivotIdx.columns, pivotIdx.options);
      }
    },
    async down(ctx) {
      await ctx.db.dropTableIfExists("role_user");
      await ctx.db.dropTableIfExists("posts");
      await ctx.db.dropTableIfExists("roles");
      await ctx.db.dropTableIfExists("users");
    },
  },
]);

await runner.migrate();
```

---

## 6. Type Inference Helpers

The ORM exports utility types so DTOs, API payloads, and UI forms stay derived from your model classes:

```typescript
import type {
  InferAttributes,
  InferInsert,
  InferUpdate,
  InferSerialized,
  PrimaryKeyValue,
} from "@ahmadmoussawi/webdb/orm";

type UserCols = typeof User.columns;

type UserRow = InferAttributes<UserCols>;       // All attributes
type NewUserInput = InferInsert<UserCols>;      // Auto-inc/default/nullable optional
type PatchUserInput = InferUpdate<UserCols>;    // All updatable (non-readonly) optional
type PublicUserDto = InferSerialized<UserCols>; // Omits .hidden() fields (e.g. passwordHash)
type UserPk = PrimaryKeyValue<UserCols>;        // number (or { ... } for composite PKs)
```
