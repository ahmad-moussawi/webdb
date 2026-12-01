# Type-Safe ORM & Models (`@ahmadmoussawi/webdb/orm`)

WebDB ships an optional, Laravel Eloquent–inspired ORM via the **`@ahmadmoussawi/webdb/orm`** subpath export. It adds **0 bytes** to your core WebDB bundle unless explicitly imported.

Unlike proxy- or decorator-based ORMs, `@ahmadmoussawi/webdb/orm` is **zero-magic**:
- **Class-first definitions**: Models extend `Model` and declare `static readonly table`, `static readonly columns`, explicit `declare` properties, and explicit relation methods (`hasOne`, `hasMany`, `belongsTo`, `belongsToMany`).
- **Compile-time drift detection**: `createOrm(db, models)` statically verifies that every model's declared TypeScript fields match `static readonly columns` (including nullability).
- **No implicit lazy loading**: Eager-loaded relations live in `instance.relations`, statically narrowed to **only** the relations loaded via `.with(...)` or `instance.load(...)`.
- **No global database singleton**: Every repository, query, and model instance is explicitly bound to a `WebDB` instance or ACID transaction handle.

---

## 1. Defining Models

```typescript
import {
  Model,
  col,
  createOrm,
  type HasOne,
  type HasMany,
  type BelongsTo,
  type BelongsToMany,
  type ModelQueryBuilder,
} from "@ahmadmoussawi/webdb/orm";

export class User extends Model {
  static readonly table = "users";

  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    externalId: col.uuid().column("external_id").autoUuid().readonly(),
    name: col.text().notNull(),
    email: col.text().notNull().unique(),
    passwordHash: col.text().column("password_hash").notNull().hidden(),
    isActive: col.boolean().column("is_active").default(true),
    role: col.enum(["admin", "member"] as const).default("member"),
    meta: col.json<{ bio?: string }>().nullable(),
    createdAt: col.timestamp().column("created_at"),
    updatedAt: col.timestamp().column("updated_at"),
    deletedAt: col.timestamp().column("deleted_at").nullable(),
  };

  static readonly indexes = [
    { columns: ["role", "isActive"], name: "idx_users_role_active" },
  ] as const;

  static readonly timestamps = {
    createdAt: "createdAt",
    updatedAt: "updatedAt",
  } as const;

  static readonly softDeletes = "deletedAt" as const;

  static readonly scopes: {
    active: (q: ModelQueryBuilder<typeof User>) => void;
  } = {
    active: (q) => {
      q.where("isActive", "=", true);
    },
  };

  static readonly hooks = {
    beforeCreate: (user: User) => {
      user.email = user.email.toLowerCase();
    },
  };

  // Explicit typed properties (`declare` avoids ESNext class-field overwrite)
  // Mark `.readonly()` columns with `declare readonly` to enforce immutability on `instance.update()`
  declare id: number;
  declare readonly externalId: string;
  declare name: string;
  declare email: string;
  declare passwordHash: string;
  declare isActive: boolean;
  declare role: "admin" | "member";
  declare meta: { bio?: string } | null;
  declare createdAt: Date;
  declare updatedAt: Date;
  declare deletedAt: Date | null;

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

  public get displayName(): string {
    return `${this.name} <${this.email}>`;
  }
}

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

export class Role extends Model {
  static readonly table = "roles";
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    name: col.text().notNull().unique(),
  };

  declare id: number;
  declare name: string;

  public users(): BelongsToMany<User> {
    return this.belongsToMany(() => User, {
      pivotTable: "role_user",
      foreignPivotKey: "role_id",
      relatedPivotKey: "user_id",
    });
  }
}
```

> [!IMPORTANT]
> Always use `declare` for column properties on `Model` subclasses (not `public name!: string;`). With `target: ESNext`, uninitialized class fields emit `this.name = undefined` after `super()`, which would overwrite hydrated values.

---

## 2. Column Builders & Casts

All 7 WebDB binary column types and higher-level application casts are available via `col`:

| Builder | Storage Type | TS Type | Notes |
| :--- | :--- | :--- | :--- |
| `col.int32()` | `INT32` | `number` | Supports `.primaryKey().autoInc()` |
| `col.int64()` | `INT64` | `bigint` | Supports `.primaryKey().autoInc()` |
| `col.float64()` | `FLOAT64` | `number` | 64-bit IEEE float |
| `col.text()` | `TEXT` | `string` | UTF-8 string |
| `col.blob()` | `BLOB` | `Uint8Array` | Binary bytes |
| `col.uuid()` | `UUID` | `string` | 16-byte packed UUID; `.autoUuid()` generates v4 UUID |
| `col.ulid()` | `ULID` | `string` | 16-byte packed ULID; `.autoUlid()` generates monotonic ULID |
| `col.boolean()` | `INT32` | `boolean` | Stored as `1` / `0` |
| `col.timestamp()` / `col.date()` | `INT64` (or `TEXT`) | `Date` | Epoch ms by default, or ISO-8601 via `.asIsoString()` |
| `col.json<T>()` | `TEXT` | `T` | Automatic `JSON.stringify` / `JSON.parse` |
| `col.enum(values)` | `TEXT` / `INT32` / `FLOAT64` | Union literal | Validated on read & write |
| `col.custom(dbType, codec)` | Any `DataType` | Custom `T` | Custom `toDb` / `fromDb` codec |

### Column Modifiers
- `.primaryKey()` — Marks as primary key (implies `notNull`).
- `.autoInc()` — Auto-increment `INT32` / `INT64` key (optional on `create()`).
- `.notNull()` — Enforces `NOT NULL` constraint.
- `.nullable()` — Allows `null` (`T | null`) and makes the column optional on `create()`.
- `.default(valueOrFn)` — Static value or factory function applied when omitted on `create()`.
- `.unique()` / `.indexed()` — Creates a unique or secondary B+Tree index during `syncSchema()`.
- `.column("db_name")` — Maps a camelCase TS property to a snake_case DB column.
- `.hidden()` — Omits the field from `toObject()` and `toJSON()`.
- `.readonly()` — Excludes the field from `query().update()` and `upsert({ mode: 'merge' })`, rejects post-persist `fill()`, and enforces compile-time immutability on `instance.update()` when paired with `declare readonly`.

---

## 3. Initializing the ORM & Schema Sync

```typescript
import { WebDB, WasmEngine, IdbStorage } from "@ahmadmoussawi/webdb";
import { createOrm, toTableDefinition, toIndexDefinitions } from "@ahmadmoussawi/webdb/orm";

const db = await WebDB.open({
  name: "app_db",
  engine: new WasmEngine(),
  storage: new IdbStorage("app_db"),
});

export const orm = createOrm(db, {
  users: User,
  profiles: Profile,
  posts: Post,
  roles: Role,
});

// Idempotently create tables, indexes, and belongsToMany pivot tables
await orm.syncSchema();
```

If you manage schema changes with `@ahmadmoussawi/webdb/migrations`, pass `toTableDefinition(Model)` and `toIndexDefinitions(Model)` directly inside your migration `up()` handlers.

---

## 4. CRUD, Dirty Tracking, Serialization & Soft Deletes

```typescript
// Create, make, hydrate, batch create
const user = await orm.users.create({
  name: "Alice",
  email: "alice@webdb.dev",
  passwordHash: "...",
});
const unsaved = orm.users.make({ name: "Draft", email: "d@webdb.dev", passwordHash: "..." });
const fromRaw = orm.users.hydrate(rawDbRow);
const many = await orm.users.createMany([...]);

// Dirty tracking & partial updates
user.name = "Alice M.";
user.isDirty("name");       // true
user.getOriginal("name");   // "Alice"
await user.save();          // updates only `name` + `updatedAt`
user.wasChanged("name");    // true
await user.refresh();       // reloads latest state from DB and clears loaded relations

// Serialization (`toObject()` preserves bigint/Date/Uint8Array; `toJSON()` converts bigint to string for JSON.stringify)
const rawObj = user.toObject();
const jsonStr = JSON.stringify(user);

// Lookup helpers, upsert, firstOrCreate, updateOrCreate, deleteById
const batch = await orm.users.findMany([1, 2, 3]);
await orm.users.firstOrCreate({ email: "bob@webdb.dev" }, { name: "Bob", passwordHash: "..." });
await orm.users.updateOrCreate(
  { email: "bob@webdb.dev" },
  { name: "Bob", passwordHash: "...", isActive: false },
);
await orm.users.upsert(
  { name: "Alice Updated", email: "alice@webdb.dev", passwordHash: "..." },
  { conflictTarget: "email", mode: "merge" },
);
await orm.users.deleteById(user.id);

// Soft deletes (when `static readonly softDeletes` is set)
await user.delete();                                    // sets deletedAt
await orm.users.query().withTrashed().get();            // includes deleted
await orm.users.query().onlyTrashed().get();            // only deleted
await user.restore();                                   // clears deletedAt
await user.forceDelete();                               // permanent delete
```

---

## 5. Querying, Scopes, Pagination & Transactions

```typescript
const activeUsers = await orm.users
  .query()
  .scope("active")
  .whereEndsWith("email", "@webdb.dev")
  .orderBy("createdAt", "desc")
  .paginate({ page: 1, perPage: 20 });

// Aggregates & pluck
const count = await orm.users.query().scope("active").count();
const minDate = await orm.users.query().min("createdAt"); // Date | null
const emails = await orm.users.query().pluck("email");

// ACID transaction-bound ORM handle
await orm.transaction(async (tx) => {
  const author = await tx.users.create({ ... });
  await tx.posts.create({ authorId: author.id, title: "Hello WebDB", published: true });
});
```

---

## 6. Relations, Eager Loading & Live Queries

```typescript
// Direct relation queries & mutations on an instance
const published = await user.posts().where("published", "=", true).get();
const post = await orm.users.relation(user, "posts").create({ title: "New Post" });
await user.roles().sync({ [adminRole.id]: { assignedAt: new Date() } });

// Typed eager loading (batched via chunked WHERE IN)
const users = await orm.users
  .query()
  .whereHas("posts", (q) => q.where("published", "=", true))
  .whereDoesntHave("roles", (q) => q.where("name", "=", "banned"))
  .with({
    profile: true,
    roles: true,
    posts: {
      where: (q) => q.where("published", "=", true),
      orderBy: { column: "createdAt", direction: "desc" },
      limit: 5,
      with: { author: true },
    },
  })
  .withCount({ posts: true })
  .get();

// Narrowed return types:
users[0].relations.posts[0].relations.author?.name;
users[0].relations.roles[0].pivot.assignedAt;
users[0].counts.posts;

// On-demand eager loading on an existing instance
const reloaded = await user.load({ posts: true });

// Reactive live queries (auto-updates on parent, child, nested whereHas, or pivot table writes)
const live = orm.users
  .query()
  .with({ posts: true })
  .live((rows) => {
    console.log("Updated:", rows.length);
  });

const liveOne = orm.users.where("id", "=", user.id).liveFirst((row) => {
  console.log("Single user:", row?.name);
});
```

---

## 7. Error Taxonomy

- `OrmError` — Base class for all ORM errors.
- `ModelNotFoundError` — Thrown by `findOrFail()`, `firstOrFail()`, and `refresh()` when no matching row exists.
- `RelationNotFoundError` — Thrown when referencing an undefined relation name.
- `InvalidModelConfigurationError` — Thrown on invalid `table`/`columns`/`timestamps`/`softDeletes`, unbound instance persistence, or mutating `.readonly()` fields on persisted instances.
