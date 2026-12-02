import { describe, it, expect } from 'vitest';
import { WebDB } from '@ahmadmoussawi/webdb';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import {
  Model,
  col,
  createOrm,
  type HasOne,
  type HasMany,
  type BelongsTo,
  type BelongsToMany,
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

class User extends Model {
  static readonly table = 'users';
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    name: col.text().notNull(),
  };

  declare id: number;
  declare name: string;

  public profile(): HasOne<Profile, 'userId'> {
    return this.hasOne(() => Profile, { foreignKey: 'userId', localKey: 'id' });
  }

  public posts(): HasMany<Post, 'authorId'> {
    return this.hasMany(() => Post, { foreignKey: 'authorId', localKey: 'id' });
  }

  public roles(): BelongsToMany<Role, { assignedBy: string; level: number }> {
    return this.belongsToMany(() => Role, {
      pivotTable: 'role_user',
      foreignPivotKey: 'user_id',
      relatedPivotKey: 'role_id',
      localKey: 'id',
      relatedKey: 'id',
      pivotColumns: {
        assignedBy: col.text().column('assigned_by').default('system'),
        level: col.int32().default(1),
      },
    });
  }
}

class Profile extends Model {
  static readonly table = 'profiles';
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    userId: col.int32().column('user_id').notNull().unique(),
    bio: col.text().notNull(),
  };

  declare id: number;
  declare userId: number;
  declare bio: string;

  public user(): BelongsTo<User> {
    return this.belongsTo(() => User, { foreignKey: 'userId', ownerKey: 'id' });
  }
}

class Post extends Model {
  static readonly table = 'posts';
  static readonly columns = {
    id: col.uuid().primaryKey().autoUuid(),
    authorId: col.int32().column('author_id').notNull().indexed(),
    title: col.text().notNull(),
    published: col.boolean().default(false),
    deletedAt: col.timestamp().column('deleted_at').nullable(),
  };

  static readonly softDeletes = 'deletedAt' as const;

  declare id: string;
  declare authorId: number;
  declare title: string;
  declare published: boolean;
  declare deletedAt: Date | null;

  public author(): BelongsTo<User> {
    return this.belongsTo(() => User, {
      foreignKey: 'authorId',
      ownerKey: 'id',
    });
  }

  public comments(): HasMany<Comment> {
    return this.hasMany(() => Comment, {
      foreignKey: 'postId',
      localKey: 'id',
    });
  }
}

class Comment extends Model {
  static readonly table = 'comments';
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    postId: col.uuid().column('post_id').notNull().indexed(),
    body: col.text().notNull(),
  };

  declare id: number;
  declare postId: string;
  declare body: string;

  public post(): BelongsTo<Post> {
    return this.belongsTo(() => Post, { foreignKey: 'postId', ownerKey: 'id' });
  }
}

class Role extends Model {
  static readonly table = 'roles';
  static readonly columns = {
    id: col.int32().primaryKey().autoInc(),
    name: col.text().notNull().unique(),
  };

  declare id: number;
  declare name: string;

  public users(): BelongsToMany<User> {
    return this.belongsToMany(() => User, {
      pivotTable: 'role_user',
      foreignPivotKey: 'role_id',
      relatedPivotKey: 'user_id',
      localKey: 'id',
      relatedKey: 'id',
    });
  }
}

async function createTestOrm(name: string) {
  const db = await WebDB.open({
    name,
    engine: testEngine(),
    storage: new MemoryStorage(),
  });
  const orm = createOrm(db, {
    users: User,
    profiles: Profile,
    posts: Post,
    comments: Comment,
    roles: Role,
  });
  await orm.syncSchema();
  return { db, orm };
}

describe('WebDB ORM Relations & Eager Loading (@ahmadmoussawi/webdb/orm)', () => {
  it('supports hasOne, hasMany, belongsTo direct instance queries & mutations', async () => {
    const { orm } = await createTestOrm('orm_rel_basic');

    const alice = await orm.users.create({ name: 'Alice' });
    const bob = await orm.users.create({ name: 'Bob' });

    // hasOne create & get
    const profile = await orm.users
      .relation(alice, 'profile')
      .create({ bio: 'Database author' });
    expect(profile.userId).toBe(alice.id);
    expect((await alice.profile().get())?.bio).toBe('Database author');
    expect(await bob.profile().get()).toBeNull();

    // belongsTo get, dissociate & associate
    const owner = await profile.user().get();
    expect(owner?.id).toBe(alice.id);

    // hasMany create & createMany
    const p1 = await orm.users
      .relation(alice, 'posts')
      .create({ title: 'Draft', published: false });
    const p2 = await orm.users
      .relation(alice, 'posts')
      .create({ title: 'Published 1', published: true });
    await alice.posts().createMany([
      { title: 'Published 2', published: true },
      { title: 'Soft Deleted', published: true },
    ]);

    // Soft-delete one post
    const toTrash = await orm.posts
      .where('title', '=', 'Soft Deleted')
      .firstOrFail();
    await toTrash.delete();

    // Relation query respects child soft deletes
    const publishedPosts = await alice
      .posts()
      .where('published', '=', true)
      .orderBy('title', 'asc')
      .get();
    expect(publishedPosts.map((p) => p.title)).toEqual([
      'Published 1',
      'Published 2',
    ]);
    expect(await alice.posts().count()).toBe(3);

    // Re-associate p1 to Bob via belongsTo().associate()
    p1.author().associate(bob);
    await p1.save();
    expect(await bob.posts().count()).toBe(1);
    expect(await alice.posts().count()).toBe(2);

    // Add comment to p2
    const c1 = await p2.comments().create({ body: 'Great post!' });
    expect(c1.postId).toBe(p2.id);
    expect((await c1.post().get())?.id).toBe(p2.id);
  });

  it('supports belongsToMany with pivot columns, attach, detach, sync, toggle, and updateExistingPivot', async () => {
    const { orm } = await createTestOrm('orm_rel_btm');

    const alice = await orm.users.create({ name: 'Alice' });
    const bob = await orm.users.create({ name: 'Bob' });
    const admin = await orm.roles.create({ name: 'admin' });
    const editor = await orm.roles.create({ name: 'editor' });
    const viewer = await orm.roles.create({ name: 'viewer' });

    // Attach with pivot attributes
    await alice.roles().attach({
      [admin.id]: { assignedBy: 'root', level: 10 },
      [editor.id]: { level: 5 },
    });

    // Attach Bob to the SAME admin role with different pivot attributes (verifies no shared-instance clobbering)
    await bob.roles().attach({
      [admin.id]: { assignedBy: 'alice', level: 2 },
    });

    const aliceRoles = await alice.roles().orderBy('name', 'asc').get();
    expect(aliceRoles.map((r) => r.name)).toEqual(['admin', 'editor']);
    expect(aliceRoles[0].pivot).toEqual({ assignedBy: 'root', level: 10 });
    expect(aliceRoles[1].pivot).toEqual({ assignedBy: 'system', level: 5 });

    const bobRoles = await bob.roles().get();
    expect(bobRoles[0].pivot).toEqual({ assignedBy: 'alice', level: 2 });

    // updateExistingPivot
    await alice.roles().updateExistingPivot(editor.id, { level: 7 });
    const updatedEditor = await alice.roles().where('name', '=', 'editor').first();
    expect(updatedEditor?.pivot.level).toBe(7);

    // sync (detaches editor, updates admin, attaches viewer)
    const syncRes = await alice.roles().sync({
      [admin.id]: { level: 99 },
      [viewer.id]: { assignedBy: 'sync', level: 1 },
    });
    expect(syncRes.attached).toEqual([viewer.id]);
    expect(syncRes.detached).toEqual([editor.id]);
    expect(syncRes.updated).toEqual([admin.id]);

    // toggle
    const toggleRes = await alice.roles().toggle([admin.id, editor.id]);
    expect(toggleRes.detached).toEqual([admin.id]);
    expect(toggleRes.attached).toEqual([editor.id]);
    expect((await alice.roles().orderBy('name', 'asc').get()).map((r) => r.name)).toEqual([
      'editor',
      'viewer',
    ]);

    // detach specific & detach all
    await alice.roles().detach([editor.id]);
    expect(await alice.roles().count()).toBe(1);
    await alice.roles().detach();
    expect(await alice.roles().count()).toBe(0);
  });

  it('supports deep nested eager loading (.with), .withCount, .whereHas, .whereDoesntHave, and instance.load', async () => {
    const { orm } = await createTestOrm('orm_eager_loading');

    const alice = await orm.users.create({ name: 'Alice' });
    const bob = await orm.users.create({ name: 'Bob' });
    await orm.users.create({ name: 'Carol' });

    await alice.profile().create({ bio: 'Alice bio' });
    const roleAdmin = await orm.roles.create({ name: 'admin' });
    await alice.roles().attach({ [roleAdmin.id]: { assignedBy: 'seed', level: 5 } });
    await bob.roles().attach({ [roleAdmin.id]: { assignedBy: 'seed', level: 1 } });

    const aPost1 = await alice.posts().create({ title: 'A1', published: true });
    const aPost2 = await alice.posts().create({ title: 'A2', published: true });
    await alice.posts().create({ title: 'A3 Draft', published: false });
    await bob.posts().create({ title: 'B1 Draft', published: false });

    await aPost1.comments().createMany([
      { body: 'Nice A1' },
      { body: 'Second comment' },
    ]);
    await aPost2.comments().create({ body: 'Nice A2' });

    // Nested eager loading + constrained with + withCount
    const users = await orm.users
      .query()
      .orderBy('id', 'asc')
      .with({
        profile: true,
        roles: true,
        posts: {
          where: (q) => q.where('published', '=', true),
          orderBy: { column: 'title', direction: 'desc' },
          limit: 1,
          with: { comments: true },
        },
      })
      .withCount({
        posts: (q) => q.where('published', '=', true),
        roles: true,
      })
      .get();

    expect(users).toHaveLength(3);
    expect(users[0].relations.profile?.bio).toBe('Alice bio');
    expect(users[0].relations.roles[0].pivot.level).toBe(5);
    expect(users[1].relations.roles[0].pivot.level).toBe(1);
    expect(users[0].relations.posts).toHaveLength(1);
    expect(users[0].relations.posts[0].title).toBe('A2');
    expect(users[0].relations.posts[0].relations.comments).toHaveLength(1);
    expect(users[0].counts.posts).toBe(2);
    expect(users[0].counts.roles).toBe(1);
    expect(users[1].counts.posts).toBe(0);
    expect(users[2].relations.profile).toBeNull();
    expect(users[2].relations.posts).toEqual([]);

    // whereHas & whereDoesntHave
    const authorsWithPublished = await orm.users
      .whereHas('posts', (q) => q.where('published', '=', true))
      .get();
    expect(authorsWithPublished.map((u) => u.name)).toEqual(['Alice']);

    const usersWithoutPublished = await orm.users
      .whereDoesntHave('posts', (q) => q.where('published', '=', true))
      .orderBy('name', 'asc')
      .get();
    expect(usersWithoutPublished.map((u) => u.name)).toEqual(['Bob', 'Carol']);

    const admins = await orm.users
      .whereHas('roles', (q) => q.where('name', '=', 'admin'))
      .orderBy('name', 'asc')
      .get();
    expect(admins.map((u) => u.name)).toEqual(['Alice', 'Bob']);

    // Instance load()
    const freshAlice = await orm.users.findOrFail(alice.id);
    const loadedAlice = await freshAlice.load({
      posts: { where: (q) => q.where('published', '=', false) },
    });
    expect(loadedAlice.relations.posts.map((p) => p.title)).toEqual(['A3 Draft']);
  });

  it('reacts to mutations on both parent and eager-loaded child tables in live()', async () => {
    const { orm } = await createTestOrm('orm_rel_live');

    const alice = await orm.users.create({ name: 'Alice' });
    const snapshots: Array<{ user: string; posts: string[] }[]> = [];

    const live = orm.users
      .query()
      .with({
        posts: {
          orderBy: { column: 'title', direction: 'asc' },
        },
      })
      .live((rows) => {
        snapshots.push(
          rows.map((u) => ({
            user: u.name,
            posts: u.relations.posts.map((p) => p.title),
          })),
        );
      });

    await waitForCondition(() => snapshots.length >= 1);
    expect(snapshots[0]).toEqual([{ user: 'Alice', posts: [] }]);

    // Child table mutation triggers parent live query re-execution
    await alice.posts().create({ title: 'First Post', published: true });
    await waitForCondition(() => snapshots.length >= 2);
    expect(snapshots[snapshots.length - 1]).toEqual([
      { user: 'Alice', posts: ['First Post'] },
    ]);

    live.destroy();
  });

  it('prevents orWhere from bypassing relation FK / softDeletes / whereHas, supports nested whereHas, and preserves chained with specs', async () => {
    const { orm } = await createTestOrm('orm_rel_scoping_and_nested');

    const [alice, bob] = await orm.users.createMany([
      { name: 'Alice' },
      { name: 'Bob' },
    ]);
    const roleAdmin = await orm.roles.create({ name: 'admin' });
    const roleEditor = await orm.roles.create({ name: 'editor' });

    // Instances returned from createMany() are NOT stuck on expired txProxy
    const syncAfterCreateMany = await alice.roles().sync([roleAdmin.id]);
    expect(syncAfterCreateMany.attached).toEqual([roleAdmin.id]);

    const alicePosts = await alice.posts().createMany([
      { title: 'Alice Pub', published: true },
      { title: 'Alice Draft', published: false },
      { title: 'Alice Trashed', published: true },
    ]);
    await alicePosts[2].delete();
    await bob.posts().create({ title: 'Bob Pub', published: true });

    // 1. orWhere on alice.posts() cannot leak Bob's post or Alice's trashed post
    const scopedAlicePosts = await alice
      .posts()
      .where('published', '=', true)
      .orWhere('title', '=', 'Bob Pub')
      .orWhere('title', '=', 'Alice Trashed')
      .get();
    expect(scopedAlicePosts.map((p) => p.title)).toEqual(['Alice Pub']);

    // 2. orWhere cannot bypass top-level whereHas
    const onlyAuthorsWithPubOrBob = await orm.users
      .whereHas('posts', (q) => q.where('title', '=', 'Alice Pub'))
      .where('name', '=', 'Alice')
      .orWhere('name', '=', 'Nobody')
      .get();
    expect(onlyAuthorsWithPubOrBob.map((u) => u.name)).toEqual(['Alice']);

    // 3. whereHas inside grouped .where(cb) / .orWhere(cb)
    const groupedAuthors = await orm.users
      .where((q) => {
        q.whereHas('posts', (pq) => pq.where('title', '=', 'Alice Pub')).orWhere(
          'name',
          '=',
          'Bob',
        );
      })
      .orderBy('name', 'asc')
      .get();
    expect(groupedAuthors.map((u) => u.name)).toEqual(['Alice', 'Bob']);

    // 4. Nested whereHas inside live() reacts to deepest table (comments)
    const liveUsers = await orm.users
      .whereHas('posts', (pq) => pq.whereHas('comments'))
      .get();
    expect(liveUsers).toEqual([]);

    const nestedLiveSnapshots: string[][] = [];
    const nestedLive = orm.users
      .whereHas('posts', (pq) => pq.whereHas('comments'))
      .live((rows) => {
        nestedLiveSnapshots.push(rows.map((u) => u.name));
      });
    await waitForCondition(() => nestedLiveSnapshots.length >= 1);
    expect(nestedLiveSnapshots[0]).toEqual([]);

    await alicePosts[0].comments().create({ body: 'Triggers live!' });
    await waitForCondition(() => nestedLiveSnapshots.length >= 2);
    expect(nestedLiveSnapshots[nestedLiveSnapshots.length - 1]).toEqual(['Alice']);
    nestedLive.destroy();

    // 5. Chained .with({ posts: { with: { comments: true } } }).with({ posts: true }) preserves comments
    const chainedWith = await orm.users
      .query()
      .where('id', '=', alice.id)
      .with({ posts: { with: { comments: true } } })
      .with({ posts: true })
      .get();
    expect(
      chainedWith[0].relations.posts.find((p) => p.id === alicePosts[0].id)
        ?.relations.comments,
    ).toHaveLength(1);

    // 6. refresh() clears stale relations & counts
    const withCounts = await orm.users
      .query()
      .with({ posts: true })
      .withCount({ posts: true })
      .findOrFail(alice.id);
    expect(withCounts.relations.posts).toHaveLength(2);
    expect(withCounts.counts.posts).toBe(2);
    await withCounts.refresh();
    expect(Object.keys(withCounts.relations)).toEqual([]);
    expect(Object.keys(withCounts.counts)).toEqual([]);

    // 7. toggle() deduplicates repeated IDs & sync() handles snake_case/empty patches cleanly
    const toggleDedup = await alice.roles().toggle([roleEditor.id, roleEditor.id]);
    expect(toggleDedup.attached).toEqual([roleEditor.id]);
    expect(toggleDedup.detached).toEqual([]);

    const syncEmptyAttr = await alice.roles().sync({
      [roleEditor.id]: { level: undefined },
    });
    expect(syncEmptyAttr.updated).toEqual([]);
  });

  it('supports reversed model registration order for pivotColumns, soft-deleted BelongsToMany targets, and INT64 >53-bit pivot keys', async () => {
    class BigTag extends Model {
      static readonly table = 'big_tags';
      static readonly columns = {
        id: col.int64().primaryKey(),
        name: col.text().notNull(),
        deletedAt: col.timestamp().column('deleted_at').nullable(),
      };
      static readonly softDeletes = 'deletedAt' as const;
      declare id: bigint;
      declare name: string;
      declare deletedAt: Date | null;

      public notes(): BelongsToMany<BigNote> {
        return this.belongsToMany(() => BigNote, {
          pivotTable: 'big_note_tag',
          foreignPivotKey: 'tag_id',
          relatedPivotKey: 'note_id',
        });
      }
    }

    class BigNote extends Model {
      static readonly table = 'big_notes';
      static readonly columns = {
        id: col.int64().primaryKey(),
        title: col.text().notNull(),
      };
      declare id: bigint;
      declare title: string;

      public tags(): BelongsToMany<BigTag, { weight: number }> {
        return this.belongsToMany(() => BigTag, {
          pivotTable: 'big_note_tag',
          foreignPivotKey: 'note_id',
          relatedPivotKey: 'tag_id',
          pivotColumns: {
            weight: col.int32().default(1),
          },
        });
      }
    }

    const db = await WebDB.open({
      name: 'orm_rel_reversed_int64',
      engine: testEngine(),
      storage: new MemoryStorage(),
    });
    // Register BigTag (no pivotColumns) BEFORE BigNote (defines pivotColumns)
    const orm = createOrm(db, { bigTags: BigTag, bigNotes: BigNote });
    await orm.syncSchema();

    const bigTagId = 9007199254740995n;
    const bigTag2Id = 9007199254740997n;
    const bigNoteId = 9007199254740999n;

    const tag1 = await orm.bigTags.create({ id: bigTagId, name: 'KeepTag' });
    const tag2 = await orm.bigTags.create({ id: bigTag2Id, name: 'TrashTag' });
    const note = await orm.bigNotes.create({ id: bigNoteId, title: 'BigNote' });

    await note.tags().attach({
      [tag1.id.toString()]: { weight: 42 },
      [tag2.id.toString()]: { weight: 9 },
    });

    const loadedTags = await note.tags().orderBy('name', 'asc').get();
    expect(loadedTags.map((t) => t.id)).toEqual([bigTagId, bigTag2Id]);
    expect(loadedTags[0].pivot.weight).toBe(42);

    // Soft-delete tag2 -> BelongsToMany.count() excludes it and ignores .limit()
    await tag2.delete();
    expect(await note.tags().count()).toBe(1);
    expect(await note.tags().limit(0).count()).toBe(1);
  });

  it('handles large parent batches cleanly via chunked whereIn eager loading', async () => {
    const { orm } = await createTestOrm('orm_rel_chunking');

    const users = await orm.users.createMany(
      Array.from({ length: 60 }, (_, i) => ({ name: `User ${i + 1}` })),
    );
    await orm.posts.createMany(
      users.slice(0, 30).map((u) => ({
        authorId: u.id,
        title: `Post by ${u.name}`,
        published: true,
      })),
    );

    const loaded = await orm.users
      .query()
      .with({ posts: true })
      .withCount({ posts: true })
      .orderBy('id', 'asc')
      .get();

    expect(loaded).toHaveLength(60);
    expect(loaded[0].relations.posts).toHaveLength(1);
    expect(loaded[0].counts.posts).toBe(1);
    expect(loaded[59].relations.posts).toEqual([]);
    expect(loaded[59].counts.posts).toBe(0);
  });

  it('exercises true multi-chunk (>5000) WHERE IN eager loading, counts, and sorting', async () => {
    const { orm } = await createTestOrm('orm_rel_true_multichunk');

    const batch1 = await orm.users.createMany(
      Array.from({ length: 2505 }, (_, i) => ({ name: `U${i + 1}` })),
    );
    const batch2 = await orm.users.createMany(
      Array.from({ length: 2505 }, (_, i) => ({ name: `U${2506 + i}` })),
    );
    const allUsers = [...batch1, ...batch2];
    const allIds = allUsers.map((u) => u.id);
    expect(allIds).toHaveLength(5010);

    await orm.posts.createMany([
      { authorId: allIds[0], title: 'A-First', published: true },
      { authorId: allIds[0], title: 'Z-Second', published: true },
      { authorId: allIds[5000], title: 'Chunk2-User5001', published: true },
      { authorId: allIds[5009], title: 'Chunk2-Last', published: true },
    ]);

    expect(await orm.users.query().whereIn('id', allIds).count()).toBe(5010);

    const loaded = await orm.users
      .query()
      .with({
        posts: {
          orderBy: { column: 'title', direction: 'desc' },
        },
      })
      .withCount({ posts: true })
      .orderBy('id', 'asc')
      .get();

    expect(loaded).toHaveLength(5010);
    expect(loaded[0].relations.posts.map((p) => p.title)).toEqual([
      'Z-Second',
      'A-First',
    ]);
    expect(loaded[0].counts.posts).toBe(2);
    expect(loaded[5000].relations.posts.map((p) => p.title)).toEqual([
      'Chunk2-User5001',
    ]);
    expect(loaded[5000].counts.posts).toBe(1);
    expect(loaded[5009].relations.posts.map((p) => p.title)).toEqual([
      'Chunk2-Last',
    ]);
    expect(loaded[5009].counts.posts).toBe(1);
    expect(loaded[100].relations.posts).toEqual([]);
    expect(loaded[100].counts.posts).toBe(0);
  });

  it('covers dissociate, HasOne/HasMany save & delete, sync detaching:false, Map pivot input, shared-target deep clone isolation, and orWhereHas', async () => {
    class Author extends Model {
      static readonly table = 'authors_ext';
      static readonly columns = {
        id: col.int32().primaryKey().autoInc(),
        name: col.text().notNull(),
      };
      declare id: number;
      declare name: string;

      public badges(): BelongsToMany<Badge, { awardedAt: Date }> {
        return this.belongsToMany(() => Badge, {
          pivotTable: 'author_badge',
          foreignPivotKey: 'author_id',
          relatedPivotKey: 'badge_id',
          pivotColumns: {
            awardedAt: col.timestamp().column('awarded_at').default(() => new Date()),
          },
        });
      }
    }

    class Badge extends Model {
      static readonly table = 'badges_ext';
      static readonly columns = {
        id: col.int64().primaryKey(),
        title: col.text().notNull(),
        meta: col.json<{ tag: string }>().notNull(),
      };
      declare id: bigint;
      declare title: string;
      declare meta: { tag: string };
    }

    class Article extends Model {
      static readonly table = 'articles_ext';
      static readonly columns = {
        id: col.int32().primaryKey().autoInc(),
        authorId: col.int32().column('author_id').nullable(),
        title: col.text().notNull(),
      };
      declare id: number;
      declare authorId: number | null;
      declare title: string;

      public author(): BelongsTo<Author> {
        return this.belongsTo(() => Author, {
          foreignKey: 'authorId',
          ownerKey: 'id',
        });
      }
    }

    const db = await WebDB.open({
      name: 'orm_rel_deep_edges',
      engine: testEngine(),
      storage: new MemoryStorage(),
    });
    const extOrm = createOrm(db, {
      authors: Author,
      badges: Badge,
      articles: Article,
    });
    await extOrm.syncSchema();

    // firstOrCreate & updateOrCreate returned instances work for subsequent pivot & child writes
    const a1 = await extOrm.authors.firstOrCreate({ name: 'AuthorOne' });
    const a2 = await extOrm.authors.updateOrCreate(
      { name: 'AuthorTwo' },
      { name: 'AuthorTwo' },
    );
    const b1 = await extOrm.badges.create({
      id: 9007199254741001n,
      title: 'Gold',
      meta: { tag: 'original' },
    });
    const b2 = await extOrm.badges.create({
      id: 9007199254741002n,
      title: 'Silver',
      meta: { tag: 'silver' },
    });

    // Map pivot input with bigint keys + sync({ detaching: false })
    const mapInput = new Map<bigint, { awardedAt: Date }>([
      [b1.id, { awardedAt: new Date('2025-02-01T00:00:00Z') }],
    ]);
    await a1.badges().sync(mapInput);
    await a1.badges().sync([b2.id], { detaching: false });
    expect((await a1.badges().orderBy('title', 'asc').get()).map((b) => b.title)).toEqual([
      'Gold',
      'Silver',
    ]);

    // Deep-clone isolation across shared belongsToMany targets
    await a2.badges().attach(b1.id);
    const loadedAuthors = await extOrm.authors
      .query()
      .with({ badges: { orderBy: { column: 'title', direction: 'asc' } } })
      .orderBy('id', 'asc')
      .get();
    loadedAuthors[0].relations.badges[0].meta.tag = 'mutated-on-a1';
    expect(loadedAuthors[1].relations.badges[0].meta.tag).toBe('original');

    // BelongsTo.dissociate() & null FK eager loading
    const art = await extOrm.articles.create({
      authorId: a1.id,
      title: 'Orphanable',
    });
    art.author().dissociate();
    await art.save();
    expect(art.authorId).toBeNull();
    expect(await art.author().get()).toBeNull();

    const loadedArticles = await extOrm.articles
      .query()
      .with({ author: true })
      .get();
    expect(loadedArticles[0].relations.author).toBeNull();

    // HasOne / HasMany save() & delete(), plus orWhereHas / orWhereDoesntHave
    const { orm } = await createTestOrm('orm_rel_save_delete_orwherehas');
    const u1 = await orm.users.create({ name: 'U1' });
    const u2 = await orm.users.create({ name: 'U2' });

    const prof = orm.profiles.make({ bio: 'Via save' });
    await u1.profile().save(prof);
    expect(prof.userId).toBe(u1.id);
    expect(await u1.profile().delete()).toBe(1);
    expect(await u1.profile().get()).toBeNull();

    const post = orm.posts.make({ title: 'Saved Post', published: true });
    await u1.posts().save(post);
    expect(post.authorId).toBe(u1.id);

    const orHas = await orm.users
      .where('name', '=', 'U2')
      .orWhereHas('posts')
      .orderBy('name', 'asc')
      .get();
    expect(orHas.map((u) => u.name)).toEqual(['U1', 'U2']);

    const orDoesnt = await orm.users
      .where('name', '=', 'U1')
      .orWhereDoesntHave('posts')
      .orderBy('name', 'asc')
      .get();
    expect(orDoesnt.map((u) => u.name)).toEqual(['U1', 'U2']);

    expect(await u1.posts().delete()).toBe(1);
    expect(await u1.posts().count()).toBe(0);
    void u2;
  });

  it('enforces compile-time safety on relations and eager-loaded .relations namespace', async () => {
    const { orm } = await createTestOrm('orm_rel_types');
    const alice = await orm.users.create({ name: 'Alice' });

    const loaded = await orm.users.with({ posts: true }).get();
    expect(Array.isArray(loaded)).toBe(true);

    if (loaded[0]) {
      const _posts: Post[] = loaded[0].relations.posts;
      void _posts;

      // @ts-expect-error `profile` was not eager-loaded in .with({ posts: true })
      void loaded[0].relations.profile;

      // @ts-expect-error `roles` count was not requested with .withCount()
      void loaded[0].counts.roles;
    }

    // @ts-expect-error strict relation handle enforces required `title`
    void (() => orm.users.relation(alice, 'posts').create({ published: true }));

    // @ts-expect-error non-existent relation name in whereHas
    void (() => orm.users.whereHas('nonExistentRel'));

    // @ts-expect-error relation query builder rejects non-existent columns after .where()
    void (() => alice.posts().where('published', '=', true).where('fakeCol', '=', 1));

    // @ts-expect-error relation query builder checks column value types
    void (() => alice.posts().where('published', '=', 'not-boolean'));
  });

  it('supports relations, eager loading, pivot columns, and live() on Model.define() classes', async () => {
    class DefUser extends Model.define({
      table: 'def_users',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        name: col.text().notNull(),
      },
    }) {
      public profile(): HasOne<DefProfile, 'userId'> {
        return this.hasOne(() => DefProfile, { foreignKey: 'userId', localKey: 'id' });
      }
      public posts(): HasMany<DefPost, 'authorId'> {
        return this.hasMany(() => DefPost, { foreignKey: 'authorId', localKey: 'id' });
      }
      public roles(): BelongsToMany<DefRole, { grantedAt: Date }> {
        return this.belongsToMany(() => DefRole, {
          pivotTable: 'def_role_user',
          foreignPivotKey: 'user_id',
          relatedPivotKey: 'role_id',
          pivotColumns: {
            grantedAt: col.timestamp().column('granted_at').default(() => new Date()),
          },
        });
      }
    }

    class DefProfile extends Model.define({
      table: 'def_profiles',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        userId: col.int32().column('user_id').notNull().unique(),
        bio: col.text().notNull(),
      },
    }) {
      public user(): BelongsTo<DefUser> {
        return this.belongsTo(() => DefUser, { foreignKey: 'userId', ownerKey: 'id' });
      }
    }

    class DefPost extends Model.define({
      table: 'def_posts',
      columns: {
        id: col.uuid().primaryKey().autoUuid(),
        authorId: col.int32().column('author_id').notNull().indexed(),
        title: col.text().notNull(),
        published: col.boolean().default(false),
      },
    }) {
      public author(): BelongsTo<DefUser> {
        return this.belongsTo(() => DefUser, { foreignKey: 'authorId', ownerKey: 'id' });
      }
    }

    class DefRole extends Model.define({
      table: 'def_roles',
      columns: {
        id: col.int32().primaryKey().autoInc(),
        name: col.text().notNull().unique(),
      },
    }) {}

    const db = await WebDB.open({
      name: `orm_def_rel_${Math.random().toString(36).slice(2)}`,
      engine: testEngine(),
      storage: new MemoryStorage(),
    });
    const orm = createOrm(db, {
      users: DefUser,
      profiles: DefProfile,
      posts: DefPost,
      roles: DefRole,
    });
    await orm.syncSchema();

    const user = await orm.users.create({ name: 'Maya' });
    const admin = await orm.roles.create({ name: 'admin' });
    await user.profile().create({ bio: 'Defined once' });
    await user.posts().createMany([
      { title: 'First', published: true },
      { title: 'Draft', published: false },
    ]);
    await user.roles().attach({ [admin.id]: { grantedAt: new Date(1700000000000) } });

    const snapshots: number[] = [];
    const liveCtrl = orm.users
      .query()
      .whereHas('posts', (q) => q.where('published', '=', true))
      .with({
        profile: true,
        posts: { where: (q) => q.where('published', '=', true) },
        roles: true,
      })
      .withCount({ posts: true })
      .live((rows) => {
        snapshots.push(rows.reduce((acc, r) => acc + r.relations.posts.length, 0));
      });

    await waitForCondition(() => snapshots.length >= 1);
    expect(snapshots[snapshots.length - 1]).toBe(1);

    const results = await orm.users
      .query()
      .whereHas('posts', (q) => q.where('published', '=', true))
      .with({
        profile: true,
        posts: { where: (q) => q.where('published', '=', true) },
        roles: true,
      })
      .withCount({ posts: true })
      .get();

    expect(results).toHaveLength(1);
    expect(results[0].relations.profile?.bio).toBe('Defined once');
    expect(results[0].relations.posts).toHaveLength(1);
    expect(results[0].relations.roles[0].pivot.grantedAt.getTime()).toBe(1700000000000);
    expect(results[0].counts.posts).toBe(2);

    // @ts-expect-error `author` is on DefPost, not DefUser; unloaded/unknown relation denied
    void results[0].relations.nonexistent;

    await user.posts().create({ title: 'Second', published: true });
    await waitForCondition(() => snapshots[snapshots.length - 1] === 2);
    liveCtrl.destroy();
  });

  it('streams eager-loaded relations and counts cleanly across lazyById() and chunksById()', async () => {
    const { orm } = await createTestOrm('orm_rel_streaming');
    const alice = await orm.users.create({ name: 'Alice' });
    const bob = await orm.users.create({ name: 'Bob' });
    const carol = await orm.users.create({ name: 'Carol' });
    const dave = await orm.users.create({ name: 'Dave' });

    await alice.posts().createMany([
      { title: 'A1', published: true },
      { title: 'A2', published: false },
    ]);
    await bob.posts().create({ title: 'B1', published: true });
    await dave.posts().create({ title: 'D1', published: true });
    void carol;

    const streamed: Array<{ name: string; pubCount: number; totalPosts: number }> =
      [];
    for await (const user of orm.users
      .query()
      .with({ posts: { where: (q) => q.where('published', '=', true) } })
      .withCount({ posts: true })
      .lazyById(2)) {
      streamed.push({
        name: user.name,
        pubCount: user.relations.posts.length,
        totalPosts: user.counts.posts,
      });
    }

    expect(streamed).toEqual([
      { name: 'Alice', pubCount: 1, totalPosts: 2 },
      { name: 'Bob', pubCount: 1, totalPosts: 1 },
      { name: 'Carol', pubCount: 0, totalPosts: 0 },
      { name: 'Dave', pubCount: 1, totalPosts: 1 },
    ]);

    const chunkNames: string[][] = [];
    for await (const batch of orm.users
      .query()
      .with({ posts: true })
      .chunksById(3, 'id', 'desc')) {
      chunkNames.push(batch.map((u) => `${u.name}:${u.relations.posts.length}`));
    }
    expect(chunkNames).toEqual([['Dave:1', 'Carol:0', 'Bob:1'], ['Alice:2']]);
  });
});
