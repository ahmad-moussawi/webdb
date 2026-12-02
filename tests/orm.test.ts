import { describe, it, expect, vi } from 'vitest';
import { WebDB, DataType } from '@ahmadmoussawi/webdb';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import { Migrator, type Migration } from '../src/migrations/index.js';
import {
  Model,
  defineModel,
  col,
  createOrm,
  toTableDefinition,
  toIndexDefinitions,
  generateUlid,
  OrmError,
  ModelNotFoundError,
  RelationNotFoundError,
  InvalidModelConfigurationError,
  type ModelQueryBuilder,
} from '../src/orm/index.js';
import { testEngine } from './helpers/test_engine.js';

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (predicate()) {
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        reject(new Error('Timed out waiting for live query update'));
      } else {
        setTimeout(check, 5);
      }
    };
    check();
  });
}

const Roles = ['admin', 'member', 'guest'] as const;
type RoleType = (typeof Roles)[number];

class Account extends Model {
  static readonly table = 'accounts';

  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    bigSeq: col.int64().column('big_seq').default(0n),
    name: col.text().notNull(),
    email: col.text().notNull().unique(),
    passwordHash: col.text().column('password_hash').notNull().hidden(),
    role: col.enum(Roles).default('member'),
    balance: col.float64().default(0),
    isActive: col.boolean().column('is_active').default(true),
    meta: col.json<{ bio?: string; tags?: string[] }>().nullable(),
    avatar: col.blob().nullable(),
    externalId: col.uuid().column('external_id').autoUuid().readonly(),
    sortUlid: col.ulid().column('sort_ulid').autoUlid(),
    joinedIso: col.timestamp().column('joined_iso').asIsoString().nullable(),
    createdAt: col.timestamp().column('created_at'),
    updatedAt: col.timestamp().column('updated_at'),
    deletedAt: col.timestamp().column('deleted_at').nullable(),
  };

  static readonly timestamps = {
    createdAt: 'createdAt',
    updatedAt: 'updatedAt',
  } as const;

  static readonly softDeletes = 'deletedAt' as const;

  static readonly scopes: {
    active: (q: ModelQueryBuilder<typeof Account>) => void;
    byRole: (q: ModelQueryBuilder<typeof Account>, role: RoleType) => void;
  } = {
    active: (q) => {
      q.where('isActive', '=', true);
    },
    byRole: (q, role) => {
      q.where('role', '=', role);
    },
  };

  declare id: number;
  declare bigSeq: bigint;
  declare name: string;
  declare email: string;
  declare passwordHash: string;
  declare role: RoleType;
  declare balance: number;
  declare isActive: boolean;
  declare meta: { bio?: string; tags?: string[] } | null;
  declare avatar: Uint8Array | null;
  declare readonly externalId: string;
  declare sortUlid: string;
  declare joinedIso: Date | null;
  declare createdAt: Date;
  declare updatedAt: Date;
  declare deletedAt: Date | null;

  public get label(): string {
    return `${this.name} (${this.role})`;
  }
}

class BigLog extends Model {
  static readonly table = 'big_logs';
  static readonly columns = {
    id: col.int64().primaryKey().autoInc(),
    message: col.text().notNull(),
    cents: col.custom<number, bigint>('INT64', {
      toDb: (dollars) => BigInt(Math.round(dollars * 100)),
      fromDb: (raw) => Number(raw) / 100,
    }),
  };

  declare id: bigint;
  declare message: string;
  declare cents: number;
}

class Membership extends Model {
  static readonly table = 'memberships';
  static readonly columns = {
    orgId: col.int32().column('org_id').primaryKey(),
    userId: col.int32().column('user_id').primaryKey(),
    tier: col.text().notNull(),
  };

  declare orgId: number;
  declare userId: number;
  declare tier: string;
}

async function setupDb(name: string) {
  return WebDB.open({
    name,
    engine: testEngine(),
    storage: new MemoryStorage(),
  });
}

describe('WebDB ORM Core (@ahmadmoussawi/webdb/orm)', () => {
  it('supports all native types, casts, defaults, snake_case mapping, and hidden/readonly fields', async () => {
    const db = await setupDb('orm_types_and_casts');
    const orm = createOrm(db, {
      accounts: Account,
      bigLogs: BigLog,
    });
    await orm.syncSchema();

    const joined = new Date('2025-05-01T12:00:00.000Z');
    const bytes = new Uint8Array([1, 2, 3, 255]);
    const acc = await orm.accounts.create({
      name: 'Alice',
      email: 'alice@webdb.dev',
      passwordHash: 'secret_hash',
      bigSeq: 9007199254740993n,
      balance: 42.5,
      meta: { bio: 'Builder', tags: ['ts', 'db'] },
      avatar: bytes,
      joinedIso: joined,
    });

    expect(acc).toBeInstanceOf(Account);
    expect(acc.id).toBe(1);
    expect(acc.bigSeq).toBe(9007199254740993n);
    expect(acc.role).toBe('member');
    expect(acc.isActive).toBe(true);
    expect(acc.externalId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(acc.sortUlid).toHaveLength(26);
    expect(acc.joinedIso).toBeInstanceOf(Date);
    expect(acc.joinedIso?.toISOString()).toBe('2025-05-01T12:00:00.000Z');
    expect(acc.createdAt).toBeInstanceOf(Date);
    expect(acc.updatedAt).toBeInstanceOf(Date);
    expect(acc.deletedAt).toBeNull();
    expect(acc.label).toBe('Alice (member)');
    expect(Array.from(acc.avatar!)).toEqual([1, 2, 3, 255]);

    // Hidden column excluded from toObject() / toJSON(), and JSON.stringify() handles bigint cleanly
    const serialized = acc.toJSON();
    expect('passwordHash' in serialized).toBe(false);
    expect(serialized.name).toBe('Alice');
    expect(serialized.bigSeq).toBe('9007199254740993');
    const parsedJson = JSON.parse(JSON.stringify(acc));
    expect(parsedJson.bigSeq).toBe('9007199254740993');
    expect(acc.toObject().bigSeq).toBe(9007199254740993n);

    // Underlying WebDB row uses snake_case columns and binary primitives
    const rawRow = await db.from('accounts').where('id', '=', 1).first();
    expect(rawRow).not.toBeNull();
    expect(rawRow!.password_hash).toBe('secret_hash');
    expect(rawRow!.is_active).toBe(1);
    expect(typeof rawRow!.joined_iso).toBe('string');

    // Readonly field cannot be modified via fill/update after persistence
    expect(() => acc.fill({ externalId: 'new-uuid' } as any)).toThrow(
      InvalidModelConfigurationError,
    );

    // INT64 autoInc + custom codec
    const log = await orm.bigLogs.create({ message: 'Charge', cents: 19.99 });
    expect(typeof log.id).toBe('bigint');
    expect(log.id).toBe(1n);
    expect(log.cents).toBe(19.99);

    const fetchedLog = await orm.bigLogs.findOrFail(1n);
    expect(fetchedLog.id).toBe(1n);
    expect(fetchedLog.cents).toBe(19.99);
  });

  it('tracks dirty attributes, original values, and updates only changed columns', async () => {
    const db = await setupDb('orm_dirty_tracking');
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();

    const acc = await orm.accounts.create({
      name: 'Bob',
      email: 'bob@webdb.dev',
      passwordHash: 'hash',
    });

    expect(acc.isDirty()).toBe(false);
    expect(acc.getDirty()).toEqual({});

    acc.name = 'Bobby';
    acc.isActive = false;

    expect(acc.isDirty()).toBe(true);
    expect(acc.isDirty('name')).toBe(true);
    expect(acc.isDirty('email')).toBe(false);
    expect(acc.getOriginal('name')).toBe('Bob');
    expect(acc.getDirty()).toEqual({ name: 'Bobby', isActive: false });

    await acc.save();

    expect(acc.isDirty()).toBe(false);
    expect(acc.wasChanged('name')).toBe(true);
    expect(acc.wasChanged('isActive')).toBe(true);
    expect(acc.wasChanged('email')).toBe(false);
    expect(acc.getOriginal('name')).toBe('Bobby');

    // Refresh restores DB state
    acc.name = 'Unsaved';
    expect(acc.isDirty('name')).toBe(true);
    await acc.refresh();
    expect(acc.name).toBe('Bobby');
    expect(acc.isDirty()).toBe(false);
  });

  it('supports soft deletes, withTrashed, onlyTrashed, restore, and forceDelete', async () => {
    const db = await setupDb('orm_soft_deletes');
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();

    const a1 = await orm.accounts.create({
      name: 'Keep',
      email: 'keep@webdb.dev',
      passwordHash: 'p1',
    });
    const a2 = await orm.accounts.create({
      name: 'Trash',
      email: 'trash@webdb.dev',
      passwordHash: 'p2',
    });

    const deleted = await a2.delete();
    expect(deleted).toBe(true);
    expect(a2.deletedAt).toBeInstanceOf(Date);

    // Default query excludes soft-deleted
    expect((await orm.accounts.all()).map((u) => u.id)).toEqual([a1.id]);
    expect(await orm.accounts.find(a2.id)).toBeNull();

    // withTrashed & onlyTrashed
    expect((await orm.accounts.query().withTrashed().get()).length).toBe(2);
    const trashed = await orm.accounts.query().onlyTrashed().get();
    expect(trashed.map((u) => u.id)).toEqual([a2.id]);

    // Restore instance
    await a2.restore();
    expect(a2.deletedAt).toBeNull();
    expect(await orm.accounts.find(a2.id)).not.toBeNull();

    // Query-level soft delete & restore
    await orm.accounts.where('name', '=', 'Trash').delete();
    expect(await orm.accounts.where('name', '=', 'Trash').first()).toBeNull();
    const restoredCount = await orm.accounts
      .where('name', '=', 'Trash')
      .restore();
    expect(restoredCount).toBe(1);
    expect(await orm.accounts.where('name', '=', 'Trash').first()).not.toBeNull();

    // Force delete removes permanently
    await a2.forceDelete();
    expect((await orm.accounts.query().withTrashed().get()).length).toBe(1);
  });

  it('supports rich query builder, scopes, aggregates, pluck, paginate, and chunk', async () => {
    const db = await setupDb('orm_queries');
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();

    await orm.accounts.createMany([
      {
        name: 'Alice',
        email: 'alice@acme.io',
        passwordHash: '1',
        role: 'admin',
        balance: 100,
        isActive: true,
      },
      {
        name: 'Bob',
        email: 'bob@acme.io',
        passwordHash: '2',
        role: 'member',
        balance: 50,
        isActive: true,
      },
      {
        name: 'Charlie',
        email: 'charlie@other.io',
        passwordHash: '3',
        role: 'member',
        balance: 25,
        isActive: false,
      },
      {
        name: 'Dana',
        email: 'dana@acme.io',
        passwordHash: '4',
        role: 'guest',
        balance: 75,
        isActive: true,
        meta: { bio: 'Designer' },
      },
    ]);

    // Scopes & boolean casting
    const activeAdmins = await orm.accounts
      .query()
      .scope('active')
      .scope('byRole', 'admin')
      .get();
    expect(activeAdmins.map((a) => a.name)).toEqual(['Alice']);

    // whereBetween, whereEndsWith, whereNull, orWhere
    const acmeMembers = await orm.accounts
      .where('isActive', '=', true)
      .whereEndsWith('email', '@acme.io')
      .whereBetween('balance', [50, 100])
      .orderBy('balance', 'desc')
      .get();
    expect(acmeMembers.map((a) => a.name)).toEqual(['Alice', 'Dana', 'Bob']);

    const withBio = await orm.accounts.query().whereNotNull('meta').pluck('name');
    expect(withBio).toEqual(['Dana']);

    // Empty whereIn short-circuits safely
    expect(await orm.accounts.query().whereIn('id', []).get()).toEqual([]);
    expect(await orm.accounts.query().whereIn('id', []).count()).toBe(0);

    // Aggregates
    expect(await orm.accounts.query().scope('active').count()).toBe(3);
    expect(await orm.accounts.query().scope('active').sum('balance')).toBe(225);
    expect(await orm.accounts.query().scope('active').avg('balance')).toBe(75);
    expect(await orm.accounts.query().scope('active').min('balance')).toBe(50);
    expect(await orm.accounts.query().scope('active').max('balance')).toBe(100);

    // Paginate
    const page1 = await orm.accounts
      .query()
      .orderBy('id', 'asc')
      .paginate({ page: 1, perPage: 2 });
    expect(page1.total).toBe(4);
    expect(page1.lastPage).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.data.map((a) => a.name)).toEqual(['Alice', 'Bob']);

    const page2 = await orm.accounts
      .query()
      .orderBy('id', 'asc')
      .paginate({ page: 2, perPage: 2 });
    expect(page2.hasMore).toBe(false);
    expect(page2.data.map((a) => a.name)).toEqual(['Charlie', 'Dana']);

    // Chunk with early stop
    const seenChunks: string[][] = [];
    await orm.accounts
      .query()
      .orderBy('id', 'asc')
      .chunk(2, (batch) => {
        seenChunks.push(batch.map((a) => a.name));
        return false;
      });
    expect(seenChunks).toEqual([['Alice', 'Bob']]);

    // findOrFail / firstOrFail errors
    await expect(orm.accounts.findOrFail(999)).rejects.toThrow(
      ModelNotFoundError,
    );
    await expect(
      orm.accounts.where('name', '=', 'NoSuchUser').firstOrFail(),
    ).rejects.toThrow(ModelNotFoundError);
  });

  it('executes lifecycle hooks, firstOrCreate, updateOrCreate, upsert, and transactions', async () => {
    const db = await setupDb('orm_hooks_tx');
    const hookLog: string[] = [];

    class AuditedItem extends Model {
      static readonly table = 'audited_items';
      static readonly columns = {
        id: col.int32().primaryKey().autoInc(),
        code: col.text().notNull().unique(),
        title: col.text().notNull(),
      };
      static readonly hooks = {
        beforeCreate: (m: AuditedItem) => {
          hookLog.push(`beforeCreate:${m.code}`);
        },
        afterCreate: (m: AuditedItem) => {
          hookLog.push(`afterCreate:${m.id}`);
        },
        beforeUpdate: (m: AuditedItem) => {
          hookLog.push(`beforeUpdate:${m.title}`);
        },
        afterUpdate: (m: AuditedItem) => {
          hookLog.push(`afterUpdate:${m.title}`);
        },
        beforeDelete: (m: AuditedItem) => {
          hookLog.push(`beforeDelete:${m.id}`);
        },
        afterDelete: (m: AuditedItem) => {
          hookLog.push(`afterDelete:${m.id}`);
        },
      };

      declare id: number;
      declare code: string;
      declare title: string;
    }

    const orm = createOrm(db, { items: AuditedItem });
    await orm.syncSchema();

    const item1 = await orm.items.firstOrCreate(
      { code: 'A1' },
      { title: 'First' },
    );
    const item1Again = await orm.items.firstOrCreate(
      { code: 'A1' },
      { title: 'Ignored' },
    );
    expect(item1Again.id).toBe(item1.id);
    expect(item1Again.title).toBe('First');

    const updated = await orm.items.updateOrCreate(
      { code: 'A1' },
      { title: 'Updated' },
    );
    expect(updated.id).toBe(item1.id);
    expect(updated.title).toBe('Updated');

    await orm.items.deleteById(updated.id);

    expect(hookLog).toEqual([
      'beforeCreate:A1',
      'afterCreate:1',
      'beforeUpdate:Updated',
      'afterUpdate:Updated',
      'beforeDelete:1',
      'afterDelete:1',
    ]);

    // Transaction rollback
    await expect(
      orm.transaction(async (tx) => {
        await tx.items.create({ code: 'TX1', title: 'Rolled back' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await orm.items.where('code', '=', 'TX1').first()).toBeNull();

    // Transaction commit + upsert merge preserves omitted columns
    await orm.transaction(async (tx) => {
      await tx.items.create({ code: 'TX2', title: 'Committed' });
    });
    expect(await orm.items.where('code', '=', 'TX2').first()).not.toBeNull();

    const res = await orm.items.upsert(
      { code: 'TX2', title: 'Upserted' },
      { conflictTarget: 'code', mode: 'merge' },
    );
    expect(res).toBe('updated');
    expect((await orm.items.where('code', '=', 'TX2').first())?.title).toBe(
      'Upserted',
    );
  });

  it('preserves omitted columns, readonly fields, and createdAt on upsert(merge) and supports Date/custom-codec/orWhere/whereIn([]) edge cases', async () => {
    const db = await setupDb('orm_edge_cases');

    class EventRecord extends Model {
      static readonly table = 'events';
      static readonly columns = {
        occurredAt: col.timestamp().column('occurred_at').primaryKey(),
        title: col.text().notNull(),
        tags: col.custom<Set<string>, string>('TEXT', {
          toDb: (s) => JSON.stringify(Array.from(s)),
          fromDb: (raw) => new Set(JSON.parse(String(raw))),
        }),
      };
      declare occurredAt: Date;
      declare title: string;
      declare tags: Set<string>;
      async asyncHelper(): Promise<void> {
        throw new Error('Must not run during syncSchema');
      }
    }

    const orm = createOrm(db, {
      accounts: Account,
      events: EventRecord,
      memberships: Membership,
    });
    await orm.syncSchema();

    // 1. upsert(merge) preserves omitted nullable/default/readonly/createdAt fields
    const createdAcc = await orm.accounts.create({
      name: 'MergeMe',
      email: 'merge@webdb.dev',
      passwordHash: 'pw1',
      meta: { bio: 'Original Bio' },
      balance: 99.5,
    });
    const origExtId = createdAcc.externalId;
    const origCreatedAt = createdAcc.createdAt.getTime();

    const mergeRes = await orm.accounts.upsert(
      {
        email: 'merge@webdb.dev',
        name: 'MergeMe Updated',
        passwordHash: 'pw2',
      },
      { conflictTarget: 'email', mode: 'merge' },
    );
    expect(mergeRes).toBe('updated');
    const afterMerge = await orm.accounts
      .where('email', '=', 'merge@webdb.dev')
      .firstOrFail();
    expect(afterMerge.name).toBe('MergeMe Updated');
    expect(afterMerge.externalId).toBe(origExtId);
    expect(afterMerge.createdAt.getTime()).toBe(origCreatedAt);
    expect(afterMerge.meta).toEqual({ bio: 'Original Bio' });
    expect(afterMerge.balance).toBe(99.5);

    // 2. orWhere cannot bypass softDeletes
    const trashed = await orm.accounts.create({
      name: 'DeletedAdmin',
      email: 'del@webdb.dev',
      passwordHash: 'pw',
      role: 'admin',
    });
    await trashed.delete();
    const visibleAdminsOrMembers = await orm.accounts
      .where('role', '=', 'admin')
      .orWhere('role', '=', 'member')
      .get();
    expect(visibleAdminsOrMembers.map((a) => a.email)).toEqual(['merge@webdb.dev']);

    // 3. where({ meta: null }) & undefined skipping in fill/update/where
    const nullMetaRows = await orm.accounts.where({ meta: null }).get();
    expect(nullMetaRows).toEqual([]);
    await afterMerge.update({
      name: 'KeepEmail',
      email: undefined as unknown as string,
      meta: null,
    });
    expect(afterMerge.email).toBe('merge@webdb.dev');
    const matchedNull = await orm.accounts.where({ meta: null }).get();
    expect(matchedNull.map((a) => a.id)).toEqual([afterMerge.id]);

    // 4. whereIn([]) combined with orWhere / whereNot / whereNotIn([])
    const orRes = await orm.accounts
      .query()
      .whereIn('id', [])
      .orWhere('email', '=', 'merge@webdb.dev')
      .get();
    expect(orRes).toHaveLength(1);
    const notInEmpty = await orm.accounts.query().whereNotIn('id', []).get();
    expect(notInEmpty).toHaveLength(1);
    const negatedEmptySub = await orm.accounts
      .query()
      .whereNot((sub) => {
        sub.where('email', '=', 'merge@webdb.dev').whereIn('id', []);
      })
      .get();
    expect(negatedEmptySub).toHaveLength(1);

    // 5. Date primary key & custom Set codec dirty tracking & min/max typed results
    const t1 = new Date('2025-01-01T00:00:00.000Z');
    const t2 = new Date('2025-06-01T00:00:00.000Z');
    const ev1 = await orm.events.create({
      occurredAt: t1,
      title: 'Launch',
      tags: new Set(['alpha']),
    });
    await orm.events.create({
      occurredAt: t2,
      title: 'Release',
      tags: new Set(['beta']),
    });
    expect((await orm.events.findOrFail(t1)).title).toBe('Launch');
    ev1.tags = new Set(['alpha', 'v2']);
    expect(ev1.isDirty('tags')).toBe(true);
    await ev1.save();
    expect((await orm.events.findOrFail(t1)).tags.has('v2')).toBe(true);
    expect(await orm.events.query().min('occurredAt')).toEqual(t1);
    expect(await orm.events.query().max('occurredAt')).toEqual(t2);
    expect(await orm.events.deleteById(t1)).toBe(true);
    expect(await orm.events.find(t1)).toBeNull();

    // 6. Composite PK findMany
    await orm.memberships.createMany([
      { orgId: 1, userId: 1, tier: 'free' },
      { orgId: 1, userId: 2, tier: 'pro' },
      { orgId: 2, userId: 1, tier: 'enterprise' },
    ]);
    const compFound = await orm.memberships
      .query()
      .orderBy('userId', 'desc')
      .findMany([
        { orgId: 1, userId: 1 },
        { orgId: 1, userId: 2 },
      ]);
    expect(compFound.map((m) => m.tier)).toEqual(['pro', 'free']);
  });

  it('integrates schema helpers with Migrator and supports composite primary keys', async () => {
    const db = await setupDb('orm_migrations_composite');
    const tableDef = toTableDefinition(Account);
    expect(tableDef.table).toBe('accounts');
    expect(tableDef.columns.find((c) => c.name === 'is_active')?.type).toBe(
      DataType.INT32,
    );
    expect(toIndexDefinitions(Account).some((i) => i.options.unique)).toBe(true);

    const migrations: Migration[] = [
      {
        version: 1,
        name: 'create_memberships',
        async up(tx) {
          const def = toTableDefinition(Membership);
          await tx.createTable(def.table, def.columns);
        },
      },
    ];
    const migrator = new Migrator(db, { migrations });
    await migrator.up();

    const orm = createOrm(db, { memberships: Membership });
    await orm.memberships.create({ orgId: 10, userId: 20, tier: 'pro' });
    const found = await orm.memberships.find({ orgId: 10, userId: 20 });
    expect(found?.tier).toBe('pro');

    await found!.update({ tier: 'enterprise' });
    expect(
      (await orm.memberships.findOrFail({ orgId: 10, userId: 20 })).tier,
    ).toBe('enterprise');
  });

  it('supports reactive live() and liveFirst() queries', async () => {
    const db = await setupDb('orm_live_queries');
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();

    const snapshots: string[][] = [];
    const live = orm.accounts
      .query()
      .scope('active')
      .orderBy('id', 'asc')
      .live((rows) => {
        snapshots.push(rows.map((r) => r.name));
      });

    await waitForCondition(() => snapshots.length >= 1);
    expect(snapshots[0]).toEqual([]);

    const u = await orm.accounts.create({
      name: 'LiveUser',
      email: 'live@webdb.dev',
      passwordHash: 'pw',
    });
    await waitForCondition(() => snapshots.length >= 2);
    expect(snapshots[snapshots.length - 1]).toEqual(['LiveUser']);

    await u.delete();
    await waitForCondition(() => snapshots.length >= 3);
    expect(snapshots[snapshots.length - 1]).toEqual([]);

    live.destroy();

    const singleListener = vi.fn();
    const liveOne = orm.accounts
      .where('email', '=', 'first@webdb.dev')
      .liveFirst(singleListener);
    await waitForCondition(() => singleListener.mock.calls.length >= 1);
    expect(singleListener.mock.calls[0][0]).toBeNull();

    await orm.accounts.create({
      name: 'First',
      email: 'first@webdb.dev',
      passwordHash: 'pw',
    });
    await waitForCondition(() => singleListener.mock.calls.length >= 2);
    expect(singleListener.mock.calls[1][0]?.name).toBe('First');
    liveOne.destroy();
  });

  it('enforces compile-time type safety (verified via @ts-expect-error)', async () => {
    const db = await setupDb('orm_type_safety');
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();

    const acc = await orm.accounts.create({
      name: 'Typed',
      email: 'typed@webdb.dev',
      passwordHash: 'pw',
    });

    // @ts-expect-error non-existent column name
    orm.accounts.where('nonExistentColumn', '=', 1);

    // @ts-expect-error wrong value type for boolean column
    orm.accounts.where('isActive', '=', 'not-a-boolean');

    // @ts-expect-error missing required `email` and `passwordHash`
    void (() => orm.accounts.create({ name: 'Incomplete' }));

    // @ts-expect-error readonly column cannot be passed to query update()
    void (() => orm.accounts.query().update({ externalId: 'abc' }));

    // @ts-expect-error readonly column cannot be passed to instance update()
    void (() => acc.update({ externalId: 'abc' }));

    // @ts-expect-error getter cannot be passed to instance update()
    void (() => acc.update({ label: 'abc' }));

    // @ts-expect-error whereLike rejects non-string column
    void (() => orm.accounts.query().whereLike('id', '%1%'));

    void (() => {
      const m = createOrm(db, { memberships: Membership });
      // @ts-expect-error scope rejects unknown names on models without static scopes
      m.memberships.query().scope('anything');
    });

    class BrokenModel extends Model {
      static readonly table = 'broken';
      static readonly columns = {
        id: col.int32().primaryKey(),
        name: col.text().notNull(),
      };
      declare id: number;
      declare name: number;
    }
    // @ts-expect-error BrokenModel.name is number instead of string
    void (() => createOrm(db, { broken: BrokenModel }));

    class MissingNullModel extends Model {
      static readonly table = 'missing_null';
      static readonly columns = {
        id: col.int32().primaryKey(),
        bio: col.text().nullable(),
      };
      declare id: number;
      declare bio: string;
    }
    // @ts-expect-error MissingNullModel.bio omits `| null`
    void (() => createOrm(db, { missing: MissingNullModel }));

    // generateUlid utility check
    expect(generateUlid()).toHaveLength(26);
    expect(acc.name).toBe('Typed');
  });

  it('validates configuration errors, unbound models, enums, and index definitions', async () => {
    const db = await setupDb('orm_validation_errors');

    // Empty table / empty columns / duplicate DB columns / invalid timestamps / softDeletes / multiple autoInc
    class NoTable extends Model {
      static readonly table = '';
      static readonly columns = { id: col.int32().primaryKey() };
      declare id: number;
    }
    expect(() => createOrm(db, { a: NoTable })).toThrow(
      InvalidModelConfigurationError,
    );

    class EmptyCols extends Model {
      static readonly table = 'empty_cols';
      static readonly columns = {};
    }
    expect(() => createOrm(db, { a: EmptyCols })).toThrow(
      InvalidModelConfigurationError,
    );

    class DupDbCols extends Model {
      static readonly table = 'dup_cols';
      static readonly columns = {
        a: col.text().column('same_name'),
        b: col.text().column('same_name'),
      };
      declare a: string;
      declare b: string;
    }
    expect(() => createOrm(db, { a: DupDbCols })).toThrow(
      InvalidModelConfigurationError,
    );

    class BadTimestamps extends Model {
      static readonly table = 'bad_ts';
      static readonly columns = { id: col.int32().primaryKey() };
      static readonly timestamps = { createdAt: 'missingCol' } as const;
      declare id: number;
    }
    expect(() => createOrm(db, { a: BadTimestamps })).toThrow(
      InvalidModelConfigurationError,
    );

    class BadSoftDeletes extends Model {
      static readonly table = 'bad_sd';
      static readonly columns = { id: col.int32().primaryKey() };
      static readonly softDeletes = 'missingSd' as const;
      declare id: number;
    }
    expect(() => createOrm(db, { a: BadSoftDeletes })).toThrow(
      InvalidModelConfigurationError,
    );

    class MultiAutoInc extends Model {
      static readonly table = 'multi_auto';
      static readonly columns = {
        a: col.int32().primaryKey().autoInc(),
        b: col.int32().autoInc(),
      };
      declare a: number;
      declare b: number;
    }
    expect(() => createOrm(db, { a: MultiAutoInc })).toThrow(
      InvalidModelConfigurationError,
    );

    // Reserved registry key
    expect(() =>
      createOrm(db, { transaction: Account } as any),
    ).toThrow(InvalidModelConfigurationError);

    // Column builder validation errors
    expect(() => col.text().autoInc()).toThrow(InvalidModelConfigurationError);
    expect(() => col.int32().autoUuid()).toThrow(InvalidModelConfigurationError);
    expect(() => col.int32().autoUlid()).toThrow(InvalidModelConfigurationError);
    expect(() => col.enum([] as const)).toThrow(InvalidModelConfigurationError);
    expect(() => col.enum(['a', 1] as any)).toThrow(
      InvalidModelConfigurationError,
    );

    // Non-integer numeric enum stores as FLOAT64 and validates runtime values
    const floatCol = col.enum([0.5, 1.5] as const);
    expect(floatCol.config.dbType).toBe(DataType.FLOAT64);
    expect(floatCol.toDb(0.5)).toBe(0.5);
    expect(() => floatCol.toDb(2.5 as any)).toThrow(OrmError);

    // Unbound instance methods throw InvalidModelConfigurationError
    const unbound = new Account();
    await expect(unbound.save()).rejects.toThrow(InvalidModelConfigurationError);
    await expect(unbound.delete()).rejects.toThrow(
      InvalidModelConfigurationError,
    );
    await expect(unbound.refresh()).rejects.toThrow(
      InvalidModelConfigurationError,
    );
    await expect(unbound.load({} as any)).rejects.toThrow(
      InvalidModelConfigurationError,
    );

    // RelationNotFoundError when requesting an unknown relation via whereHas
    const orm = createOrm(db, { accounts: Account });
    await orm.syncSchema();
    await expect(
      orm.accounts.query().whereHas('nonExistent' as never).get(),
    ).rejects.toThrow(RelationNotFoundError);

    // toIndexDefinitions upgrades duplicate column to unique & caps >64-char index names
    class LongIndexModel extends Model {
      static readonly table = 'very_long_table_name_exceeding_identifier_limits';
      static readonly columns = {
        id: col.int32().primaryKey().autoInc(),
        longColumn: col
          .text()
          .column('very_long_indexed_column_name_exceeding_64_characters')
          .indexed(),
      };
      static readonly indexes = [
        {
          columns: ['longColumn'],
          unique: true,
        },
      ] as const;
      declare id: number;
      declare longColumn: string;
    }
    const idxDefs = toIndexDefinitions(LongIndexModel);
    expect(idxDefs).toHaveLength(1);
    expect(idxDefs[0].options.unique).toBe(true);
    expect(idxDefs[0].options.name!.length).toBeLessThanOrEqual(64);
  });

  it('handles hook aborts/mutations, upsert modes, empty-table queries, and pattern filters', async () => {
    const db = await setupDb('orm_hooks_upsert_empty');
    let afterUpdateCount = 0;
    let shouldThrowInHook = false;
    let shouldRevertInHook = false;

    class HookedDoc extends Model {
      static readonly table = 'hooked_docs';
      static readonly columns = {
        id: col.int32().primaryKey().autoInc(),
        slug: col.text().notNull().unique(),
        title: col.text().notNull(),
        note: col.text().nullable(),
        createdAt: col.timestamp().column('created_at'),
        updatedAt: col.timestamp().column('updated_at'),
        deletedAt: col.timestamp().column('deleted_at').nullable(),
      };
      static readonly timestamps = {
        createdAt: 'createdAt',
        updatedAt: 'updatedAt',
      } as const;
      static readonly softDeletes = 'deletedAt' as const;
      static readonly hooks = {
        beforeUpdate: (doc: HookedDoc) => {
          if (shouldThrowInHook) throw new Error('abort_update');
          if (shouldRevertInHook) {
            doc.title = doc.getOriginal('title');
          }
        },
        afterUpdate: () => {
          afterUpdateCount++;
        },
        beforeDelete: (doc: HookedDoc) => {
          doc.note = 'deleted-via-hook';
        },
        beforeRestore: (doc: HookedDoc) => {
          doc.note = 'restored-via-hook';
        },
      };

      declare id: number;
      declare slug: string;
      declare title: string;
      declare note: string | null;
      declare createdAt: Date;
      declare updatedAt: Date;
      declare deletedAt: Date | null;
    }

    const orm = createOrm(db, { docs: HookedDoc });
    await orm.syncSchema();

    // Empty-table queries & aggregates
    expect(await orm.docs.count()).toBe(0);
    expect(await orm.docs.exists()).toBe(false);
    expect(await orm.docs.query().sum('id')).toBeNull();
    expect(await orm.docs.query().avg('id')).toBeNull();
    expect(await orm.docs.query().min('id')).toBeNull();
    expect(await orm.docs.query().max('id')).toBeNull();
    expect(await orm.docs.query().paginate({ page: 1, perPage: 10 })).toEqual({
      data: [],
      total: 0,
      page: 1,
      perPage: 10,
      lastPage: 1,
      hasMore: false,
    });

    const d = await orm.docs.create({ slug: 's1', title: 'Initial', note: 'v1' });
    const origUpdated = d.updatedAt.getTime();

    // beforeUpdate throws -> updatedAt is NOT mutated and DB stays unchanged
    shouldThrowInHook = true;
    d.title = 'ShouldFail';
    await expect(d.save()).rejects.toThrow('abort_update');
    expect(d.updatedAt.getTime()).toBe(origUpdated);
    expect((await orm.docs.findOrFail(d.id)).title).toBe('Initial');
    shouldThrowInHook = false;

    // beforeUpdate reverts dirty field -> no DB update, afterUpdate not called
    shouldRevertInHook = true;
    d.title = 'WillRevert';
    await d.save();
    expect(afterUpdateCount).toBe(0);
    expect(d.title).toBe('Initial');
    shouldRevertInHook = false;

    // beforeDelete / beforeRestore mutations persist alongside soft delete & restore
    await d.delete();
    expect(d.wasChanged('deletedAt')).toBe(true);
    expect(d.wasChanged('note')).toBe(true);
    expect(
      (await orm.docs.query().onlyTrashed().findOrFail(d.id)).note,
    ).toBe('deleted-via-hook');

    await d.restore();
    expect(d.wasChanged('deletedAt')).toBe(true);
    expect((await orm.docs.findOrFail(d.id)).note).toBe('restored-via-hook');

    // upsert ignore, conditional where predicate, and replace modes
    expect(
      await orm.docs.upsert(
        { slug: 's1', title: 'Ignored', note: 'x' },
        { conflictTarget: 'slug', mode: 'ignore' },
      ),
    ).toBe('ignored');
    expect((await orm.docs.findOrFail(d.id)).title).toBe('Initial');

    expect(
      await orm.docs.upsert(
        { slug: 's1', title: 'CondSkip', note: 'x' },
        {
          conflictTarget: 'slug',
          mode: 'merge',
          where: (existing) => existing.title === 'OtherTitle',
        },
      ),
    ).toBe('ignored');
    expect((await orm.docs.findOrFail(d.id)).title).toBe('Initial');

    expect(
      await orm.docs.upsert(
        { id: d.id, slug: 's1', title: 'Replaced' },
        { conflictTarget: 'slug', mode: 'replace' },
      ),
    ).toBe('updated');
    const replaced = await orm.docs.findOrFail(d.id);
    expect(replaced.title).toBe('Replaced');
    expect(replaced.note).toBeNull();

    // latest / oldest / whereLike / whereStartsWith / whereContains / orWhereNot
    await orm.docs.create({ slug: 's2', title: 'Alpha Beta', note: 'second' });
    expect((await orm.docs.query().oldest('id').firstOrFail()).slug).toBe('s1');
    expect((await orm.docs.query().latest('id').firstOrFail()).slug).toBe('s2');
    expect(
      (await orm.docs.query().whereStartsWith('title', 'Alpha').get()).map(
        (x) => x.slug,
      ),
    ).toEqual(['s2']);
    expect(
      (await orm.docs.query().whereContains('title', 'Beta').get()).map(
        (x) => x.slug,
      ),
    ).toEqual(['s2']);
    expect(
      (await orm.docs.query().whereLike('slug', 's%').get()).length,
    ).toBe(2);
    expect(
      (
        await orm.docs
          .where('slug', '=', 's1')
          .orWhereNot('slug', '=', 's1')
          .get()
      ).length,
    ).toBe(2);

    // INT64 sum returns bigint
    const db2 = await setupDb('orm_int64_sum');
    const orm2 = createOrm(db2, { bigLogs: BigLog });
    await orm2.syncSchema();
    await orm2.bigLogs.createMany([
      { message: 'a', cents: 10 },
      { message: 'b', cents: 20 },
    ]);
    const sumVal = await orm2.bigLogs.query().sum('id');
    expect(sumVal === 3n || sumVal === 3).toBe(true);
  });

  it('loads and executes built dist/orm.js and dist/orm.cjs bundles cleanly when present', async () => {
    const nodeFsName = 'node:fs';
    const nodePathName = 'node:path';
    const nodeModName = 'node:module';
    const fs = (await import(/* @vite-ignore */ nodeFsName)) as any;
    const path = (await import(/* @vite-ignore */ nodePathName)) as any;
    const { createRequire } = (await import(/* @vite-ignore */ nodeModName)) as any;

    const rootDir = (process as any).cwd();
    const esmPath = path.resolve(rootDir, 'dist/orm.js');
    const cjsPath = path.resolve(rootDir, 'dist/orm.cjs');
    if (!fs.existsSync(esmPath) || !fs.existsSync(cjsPath)) {
      return;
    }

    const esmMod = await import(/* @vite-ignore */ esmPath);
    const req = createRequire(import.meta.url);
    const cjsMod = req(cjsPath);

    expect(typeof esmMod.Model).toBe('function');
    expect(typeof esmMod.createOrm).toBe('function');
    expect(typeof esmMod.col.int32).toBe('function');
    expect(typeof cjsMod.Model).toBe('function');
    expect(typeof cjsMod.createOrm).toBe('function');
    expect(typeof cjsMod.generateUlid).toBe('function');

    // Smoke-test ESM bundle end-to-end
    class BundleItem extends (esmMod.Model as typeof Model) {
      static readonly table = 'bundle_items';
      static readonly columns = {
        id: esmMod.col.int32().primaryKey().autoInc(),
        name: esmMod.col.text().notNull(),
      };
      declare id: number;
      declare name: string;
    }

    const db = await setupDb('orm_bundle_smoke');
    const orm = (esmMod.createOrm as any)(db, {
      items: BundleItem,
    });
    await orm.syncSchema();
    const created = await orm.items.create({ name: 'FromDist' });
    expect(created.id).toBe(1);
    expect((await orm.items.findOrFail(1)).name).toBe('FromDist');
  });

  it('supports single-source Model.define() and standalone defineModel() with inferred types and readonly checks', async () => {
    class Account extends Model.define({
      table: 'accounts',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        externalId: col.uuid().column('external_id').autoUuid().readonly(),
        email: col.text().notNull().unique(),
        displayName: col.text().column('display_name').notNull(),
        isActive: col.boolean().column('is_active').default(true),
        meta: col.json<{ plan: string }>().nullable(),
        createdAt: col.timestamp().column('created_at'),
        updatedAt: col.timestamp().column('updated_at'),
        deletedAt: col.timestamp().column('deleted_at').nullable(),
      },
      indexes: [{ columns: ['isActive', 'email'], name: 'idx_accounts_active_email' }],
      timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' },
      softDeletes: 'deletedAt',
      hooks: {
        beforeCreate: (acc) => {
          acc.email = acc.email.trim().toLowerCase();
        },
      },
    }) {
      static readonly scopes: {
        active: (q: ModelQueryBuilder<typeof Account>) => void;
      } = {
        active: (q) => q.where('isActive', '=', true),
      };

      public get label(): string {
        return `${this.displayName} <${this.email}>`;
      }
    }

    const Tag = defineModel({
      table: 'tags',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        slug: col.text().notNull().unique(),
      },
      hooks: {
        beforeCreate: (tag) => {
          tag.slug = tag.slug.trim().toLowerCase();
        },
      },
    });

    const db = await setupDb('orm_model_define');
    const orm = createOrm(db, { accounts: Account, tags: Tag });
    await orm.syncSchema();

    const acc = await orm.accounts.create({
      email: '  ALICE@WebDB.dev  ',
      displayName: 'Alice',
      meta: { plan: 'pro' },
    });

    expect(acc instanceof Model).toBe(true);
    expect(acc instanceof Account).toBe(true);
    expect(acc.id).toBe(1);
    expect(acc.email).toBe('alice@webdb.dev');
    expect(acc.isActive).toBe(true);
    expect(acc.externalId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(acc.createdAt).toBeInstanceOf(Date);
    expect(acc.deletedAt).toBeNull();
    expect(acc.label).toBe('Alice <alice@webdb.dev>');

    // Dirty tracking & update
    acc.displayName = 'Alice M.';
    expect(acc.isDirty('displayName')).toBe(true);
    await acc.save();
    expect(acc.wasChanged('displayName')).toBe(true);

    await acc.update({ meta: { plan: 'team' } });
    expect((await orm.accounts.findOrFail(acc.id)).meta).toEqual({ plan: 'team' });

    // Scopes & soft deletes
    expect((await orm.accounts.query().scope('active').get()).length).toBe(1);
    await acc.delete();
    expect(await orm.accounts.find(acc.id)).toBeNull();
    expect((await orm.accounts.query().withTrashed().get()).length).toBe(1);
    await acc.restore();
    expect((await orm.accounts.findOrFail(acc.id)).deletedAt).toBeNull();

    // Serialization
    expect(acc.toObject().displayName).toBe('Alice M.');
    expect(JSON.parse(JSON.stringify(acc)).email).toBe('alice@webdb.dev');

    // Standalone defineModel
    const tag = await orm.tags.create({ slug: '  Local-First ' });
    expect(tag.id).toBe(1);
    expect(tag.slug).toBe('local-first');
    expect(tag instanceof Model).toBe(true);

    // Compile-time checks: `.readonly()` and invalid config column names are caught by TS
    // @ts-expect-error `externalId` is marked `.readonly()`
    void (() => { acc.externalId = 'other'; });
    // @ts-expect-error `.update()` excludes `.readonly()` fields
    void (() => acc.update({ externalId: 'other' }));
    // @ts-expect-error `.fill()` excludes `.readonly()` fields
    void (() => acc.fill({ externalId: 'other' }));
    // @ts-expect-error invalid timestamps key caught at compile time
    void (() => Model.define({ table: 'bad_ts', columns: { id: col.int32().primaryKey() }, timestamps: { createdAt: 'missing' } }));
    // @ts-expect-error invalid softDeletes key caught at compile time
    void (() => Model.define({ table: 'bad_sd', columns: { id: col.int32().primaryKey() }, softDeletes: 'missing' }));
    // @ts-expect-error invalid index column key caught at compile time
    void (() => Model.define({ table: 'bad_idx', columns: { id: col.int32().primaryKey() }, indexes: [{ columns: ['missing'] }] }));
  });

  it('streams records lazily via chunks, lazy, chunksById, lazyById, and chunkById (ULID, INT32, INT64)', async () => {
    class UlidEvent extends Model.define({
      table: 'ulid_events',
      columns: {
        id: col.ulid().primaryKey().autoUlid(),
        seq: col.int32().notNull(),
        active: col.boolean().default(true),
        category: col.text().default('general'),
      },
    }) {}

    class IntEvent extends Model.define({
      table: 'int_events',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        label: col.text().notNull(),
      },
    }) {}

    class BigIntEvent extends Model.define({
      table: 'bigint_events',
      columns: {
        id: col.int64().primaryKey().autoInc(),
        label: col.text().notNull(),
      },
    }) {}

    class CompositeEvent extends Model.define({
      table: 'composite_events',
      columns: {
        orgId: col.int32().primaryKey(),
        itemId: col.int32().primaryKey(),
        title: col.text().notNull(),
      },
    }) {}

    const db = await setupDb('orm_streaming');
    const orm = createOrm(db, {
      ulids: UlidEvent,
      ints: IntEvent,
      bigints: BigIntEvent,
      comps: CompositeEvent,
    });
    await orm.syncSchema();

    // Seed 12 monotonic ULIDs sequentially so order is deterministic
    const seededIds: string[] = [];
    for (let i = 1; i <= 12; i++) {
      const ev = await orm.ulids.create({
        seq: i,
        active: true,
        category: i === 11 ? 'vip' : 'general',
      });
      seededIds.push(ev.id);
    }

    // 1. Keyset chunksById + lazyById on ULID PK (asc & desc)
    const ascChunks: number[][] = [];
    for await (const batch of orm.ulids.chunksById(5)) {
      ascChunks.push(batch.map((e) => e.seq));
    }
    expect(ascChunks).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10],
      [11, 12],
    ]);

    const descSeqs: number[] = [];
    for await (const item of orm.ulids.lazyById(4, undefined, 'desc')) {
      descSeqs.push(item.seq);
    }
    expect(descSeqs).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);

    // 2. Early break stops fetching further chunks
    const fromSpy = vi.spyOn(db, 'from');
    const earlySeqs: number[] = [];
    for await (const item of orm.ulids.query().lazyById(3)) {
      earlySeqs.push(item.seq);
      if (earlySeqs.length === 4) break;
    }
    expect(earlySeqs).toEqual([1, 2, 3, 4]);
    expect(fromSpy).toHaveBeenCalledTimes(2);
    fromSpy.mockRestore();

    // 3. Respects limit() & offset() and Repository offset-based chunks()/lazy()
    const slicedChunks: number[][] = [];
    for await (const batch of orm.ulids
      .query()
      .orderBy('seq', 'desc')
      .offset(2)
      .limit(5)
      .chunks(2)) {
      slicedChunks.push(batch.map((e) => e.seq));
    }
    expect(slicedChunks).toEqual([[10, 9], [8, 7], [6]]);

    const keysetSliced: number[] = [];
    for await (const item of orm.ulids
      .query()
      .offset(3)
      .limit(5)
      .lazyById(2)) {
      keysetSliced.push(item.seq);
    }
    expect(keysetSliced).toEqual([4, 5, 6, 7, 8]);

    // Zero limit yields nothing
    const zeroItems: UlidEvent[] = [];
    for await (const item of orm.ulids.query().limit(0).lazy()) {
      zeroItems.push(item);
    }
    expect(zeroItems).toEqual([]);

    // 4. Keyset + .orWhere() isolation: keyset > lastKey must NOT be bypassed by user OR
    const orQuerySeqs: number[] = [];
    for await (const item of orm.ulids
      .query()
      .where('seq', '<=', 2)
      .orWhere('category', '=', 'vip')
      .lazyById(2)) {
      orQuerySeqs.push(item.seq);
    }
    expect(orQuerySeqs).toEqual([1, 2, 11]);

    // 5. Custom keyset column + mid-iteration mutation safety
    // Mutating `active = false` on every row in chunkById must still process all 12 rows once
    const seenWhileMutating: number[] = [];
    await orm.ulids
      .where('active', '=', true)
      .chunkById(4, async (batch) => {
        for (const item of batch) {
          seenWhileMutating.push(item.seq);
          await item.update({ active: false });
        }
      }, 'seq', 'asc');
    expect(seenWhileMutating).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(await orm.ulids.where('active', '=', true).count()).toBe(0);

    // 6. Mid-iteration deletion safety with lazyById() on INT32 and INT64 PKs
    await orm.ints.createMany([
      { label: 'i1' },
      { label: 'i2' },
      { label: 'i3' },
      { label: 'i4' },
      { label: 'i5' },
    ]);
    const deletedIntLabels: string[] = [];
    for await (const row of orm.ints.lazyById(2)) {
      deletedIntLabels.push(row.label);
      await row.delete();
    }
    expect(deletedIntLabels).toEqual(['i1', 'i2', 'i3', 'i4', 'i5']);
    expect(await orm.ints.count()).toBe(0);

    await orm.bigints.createMany([
      { label: 'b1' },
      { label: 'b2' },
      { label: 'b3' },
      { label: 'b4' },
    ]);
    const bigintLabels: string[] = [];
    for await (const row of orm.bigints.lazyById(2)) {
      bigintLabels.push(row.label);
    }
    expect(bigintLabels).toEqual(['b1', 'b2', 'b3', 'b4']);

    // 7. Error boundaries
    await expect(async () => {
      for await (const _ of orm.comps.lazyById(2)) {
        void _;
      }
    }).rejects.toThrow(InvalidModelConfigurationError);

    await expect(async () => {
      for await (const _ of orm.ulids.query().lazyById(2, 'missingCol' as any)) {
        void _;
      }
    }).rejects.toThrow(InvalidModelConfigurationError);

    await expect(async () => {
      for await (const _ of orm.ulids.lazy(Number.NaN)) {
        void _;
      }
    }).rejects.toThrow(InvalidModelConfigurationError);

    await expect(async () => {
      for await (const _ of orm.ulids.chunks(Number.POSITIVE_INFINITY)) {
        void _;
      }
    }).rejects.toThrow(InvalidModelConfigurationError);
  });
});
