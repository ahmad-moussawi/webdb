import { describe, it, expect, afterEach } from 'vitest';
import {
  CostBasedPlanner,
  CustomOrderPlanner,
  HeuristicPlanner,
  NoOpPlanner,
  WebDB,
  col,
  fn,
} from '@ahmadmoussawi/webdb';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import { testEngine } from './helpers/test_engine.js';

const openDbs: WebDB[] = [];

async function openTestDb(): Promise<WebDB> {
  const db = await WebDB.open({
    name: `join_groupby_${Math.random().toString(36).slice(2)}`,
    engine: testEngine(),
    storage: new MemoryStorage(),
    crossTabSync: false,
  });
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    try {
      await db.close();
    } catch {
      // Ignore already-closed test handles
    }
  }
});

async function seedCatalogDb(): Promise<WebDB> {
  const db = await openTestDb();

  await db.createTable('categories', [
    { name: 'id', type: 'INT32', primaryKey: true },
    { name: 'name', type: 'TEXT', notNull: true },
    { name: 'category_name', type: 'TEXT', notNull: true },
    { name: 'code_i64', type: 'INT64', notNull: true },
    { name: 'weight', type: 'FLOAT64', notNull: true },
    { name: 'active', type: 'INT32', notNull: true },
  ]);

  await db.createTable('orders', [
    { name: 'id', type: 'INT32', primaryKey: true },
    { name: 'cat_id', type: 'INT32', notNull: true },
    { name: 'amount', type: 'FLOAT64', notNull: true },
    { name: 'status', type: 'TEXT', notNull: true },
  ]);

  await db.createTable('order_items', [
    { name: 'id', type: 'INT32', primaryKey: true },
    { name: 'order_id', type: 'INT32', notNull: true },
    { name: 'qty', type: 'INT32', notNull: true },
    { name: 'sku', type: 'TEXT', notNull: true },
  ]);

  await db.insertMany('categories', [
    { id: 1, name: 'Books', category_name: 'books_cat', code_i64: 10000000001n, weight: 1.5, active: 1 },
    { id: 2, name: 'Electronics', category_name: 'elec_cat', code_i64: 20000000002n, weight: 2.25, active: 1 },
    { id: 3, name: 'Toys', category_name: 'toys_cat', code_i64: 30000000003n, weight: 0.75, active: 0 },
    { id: 4, name: 'Empty', category_name: 'empty_cat', code_i64: 40000000004n, weight: 3.0, active: 1 },
  ]);

  await db.insertMany('orders', [
    { id: 10, cat_id: 1, amount: 20, status: 'paid' },
    { id: 11, cat_id: 1, amount: 30, status: 'paid' },
    { id: 12, cat_id: 2, amount: 100, status: 'paid' },
    { id: 13, cat_id: 2, amount: 50, status: 'pending' },
    { id: 14, cat_id: 3, amount: 40, status: 'paid' },
  ]);

  await db.insertMany('order_items', [
    { id: 100, order_id: 10, qty: 2, sku: 'B1' },
    { id: 101, order_id: 10, qty: 1, sku: 'B2' },
    { id: 102, order_id: 11, qty: 3, sku: 'B3' },
    { id: 103, order_id: 12, qty: 1, sku: 'E1' },
    { id: 104, order_id: 13, qty: 4, sku: 'E2' },
    { id: 105, order_id: 14, qty: 5, sku: 'T1' },
  ]);

  return db;
}

describe('JOIN + GROUP BY / aggregates', () => {
  it('supports INNER JOIN + groupBy on qualified joined column (with select, alias, and no select) and all aggregates', async () => {
    const db = await seedCatalogDb();

    // 1. With select('categories.name')
    const bySelect = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'cnt')
      .sum('orders.amount', 'total')
      .avg('orders.amount', 'avg_amt')
      .min('orders.amount', 'min_amt')
      .max('orders.amount', 'max_amt')
      .orderBy('name', 'asc')
      .toArray();

    expect(bySelect).toEqual([
      { name: 'Books', cnt: 2, total: 50, avg_amt: 25, min_amt: 20, max_amt: 30 },
      { name: 'Electronics', cnt: 2, total: 150, avg_amt: 75, min_amt: 50, max_amt: 100 },
      { name: 'Toys', cnt: 1, total: 40, avg_amt: 40, min_amt: 40, max_amt: 40 },
    ]);

    // 2. With select alias ('categories.name as cat_name')
    const byAliasSelect = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name as cat_name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('cat_name', 'asc')
      .toArray();

    expect(byAliasSelect).toEqual([
      { cat_name: 'Books', total: 50 },
      { cat_name: 'Electronics', total: 150 },
      { cat_name: 'Toys', total: 40 },
    ]);

    // 3. Without explicit .select()
    const noSelect = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .groupBy('categories.name')
      .count('*', 'cnt')
      .sum('categories.weight', 'total_weight')
      .toArray();

    const sortedNoSelect = [...noSelect].sort((a, b) =>
      String(a['categories.name']).localeCompare(String(b['categories.name'])),
    );
    expect(sortedNoSelect).toEqual([
      { 'categories.name': 'Books', cnt: 2, total_weight: 3 },
      { 'categories.name': 'Electronics', cnt: 2, total_weight: 4.5 },
      { 'categories.name': 'Toys', cnt: 1, total_weight: 0.75 },
    ]);
  });

  it('supports unqualified unique joined column, SELECT alias, col(), and expressions in groupBy', async () => {
    const db = await seedCatalogDb();

    // Unqualified column unique to joined table
    const unqual = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('category_name')
      .groupBy('category_name')
      .sum('orders.amount', 'total')
      .orderBy('category_name', 'asc')
      .toArray();
    expect(unqual).toEqual([
      { category_name: 'books_cat', total: 50 },
      { category_name: 'elec_cat', total: 150 },
      { category_name: 'toys_cat', total: 40 },
    ]);

    // groupBy SELECT alias
    const byAlias = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name as cat_name')
      .groupBy('cat_name')
      .count('*', 'cnt')
      .orderBy('cat_name', 'asc')
      .toArray();
    expect(byAlias).toEqual([
      { cat_name: 'Books', cnt: 2 },
      { cat_name: 'Electronics', cnt: 2 },
      { cat_name: 'Toys', cnt: 1 },
    ]);

    // groupBy col('categories.name')
    const byColExpr = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy(col('categories.name'))
      .count('*', 'cnt')
      .orderBy('name', 'asc')
      .toArray();
    expect(byColExpr).toEqual([
      { name: 'Books', cnt: 2 },
      { name: 'Electronics', cnt: 2 },
      { name: 'Toys', cnt: 1 },
    ]);

    // groupBy string expression and fn() expression
    const byStrExpr = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('upper(categories.name) as upper_name')
      .groupBy('upper(categories.name)')
      .sum('orders.amount', 'total')
      .orderBy('upper_name', 'asc')
      .toArray();
    expect(byStrExpr).toEqual([
      { upper_name: 'BOOKS', total: 50 },
      { upper_name: 'ELECTRONICS', total: 150 },
      { upper_name: 'TOYS', total: 40 },
    ]);

    const byFnExpr = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select(fn('upper', col('categories.name')).as('upper_name'))
      .groupBy(fn('upper', col('categories.name')))
      .sum('orders.amount', 'total')
      .orderBy('upper_name', 'asc')
      .toArray();
    expect(byFnExpr).toEqual([
      { upper_name: 'BOOKS', total: 50 },
      { upper_name: 'ELECTRONICS', total: 150 },
      { upper_name: 'TOYS', total: 40 },
    ]);
  });

  it('preserves exact non-TEXT column types when grouping on joined INT32, INT64, and FLOAT64 columns', async () => {
    const db = await seedCatalogDb();

    const byInt32 = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.id as cat_id')
      .groupBy('categories.id')
      .sum('orders.amount', 'total')
      .orderBy('cat_id', 'asc')
      .toArray();
    expect(byInt32).toEqual([
      { cat_id: 1, total: 50 },
      { cat_id: 2, total: 150 },
      { cat_id: 3, total: 40 },
    ]);
    expect(typeof byInt32[0].cat_id).toBe('number');

    const byInt64 = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.code_i64 as code')
      .groupBy('categories.code_i64')
      .count('*', 'cnt')
      .orderBy('code', 'asc')
      .toArray();
    expect(byInt64).toEqual([
      { code: 10000000001n, cnt: 2 },
      { code: 20000000002n, cnt: 2 },
      { code: 30000000003n, cnt: 1 },
    ]);
    expect(typeof byInt64[0].code).toBe('bigint');

    const byFloat64 = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.weight as w')
      .groupBy('categories.weight')
      .count('*', 'cnt')
      .orderBy('w', 'asc')
      .toArray();
    expect(byFloat64).toEqual([
      { w: 0.75, cnt: 1 },
      { w: 1.5, cnt: 2 },
      { w: 2.25, cnt: 2 },
    ]);
    expect(typeof byFloat64[0].w).toBe('number');
  });

  it('produces identical results for ambiguous unqualified groupBy across all planners even when join order swaps', async () => {
    const db = await seedCatalogDb();

    // Add a selective filter on categories so CostBasedPlanner prefers driving from categories
    const planners = [
      new CostBasedPlanner(),
      new HeuristicPlanner(),
      new NoOpPlanner(),
    ];

    const expected = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .where('categories.name', '=', 'Books')
      .groupBy('id')
      .sum('orders.amount', 'total')
      .orderBy('id', 'asc')
      .withPlanner(new NoOpPlanner())
      .toArray();

    expect(expected).toEqual([
      { id: 10, total: 20 },
      { id: 11, total: 30 },
    ]);

    for (const planner of planners) {
      const rows = await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.name', '=', 'Books')
        .groupBy('id')
        .sum('orders.amount', 'total')
        .orderBy('id', 'asc')
        .withPlanner(planner)
        .toArray();
      expect(rows).toEqual(expected);

      // No .select() with qualified joined column also matches across planners
      const noSelectRows = await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.active', '=', 1)
        .groupBy('categories.name')
        .sum('orders.amount', 'total')
        .withPlanner(planner)
        .toArray();
      const sorted = [...noSelectRows].sort((a, b) =>
        String(a['categories.name']).localeCompare(String(b['categories.name'])),
      );
      expect(sorted).toEqual([
        { 'categories.name': 'Books', total: 50 },
        { 'categories.name': 'Electronics', total: 150 },
      ]);
    }
  });

  it('handles LEFT JOIN null-row groups and prevents stale cursor values in count(col) / sum(col)', async () => {
    const db = await seedCatalogDb();

    // 1. LEFT JOIN from categories -> orders, grouping by base column
    const byCat = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'row_cnt')
      .count('orders.id', 'order_cnt')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .toArray();

    expect(byCat).toEqual([
      { name: 'Books', row_cnt: 2, order_cnt: 2, total: 50 },
      { name: 'Electronics', row_cnt: 2, order_cnt: 2, total: 150 },
      { name: 'Empty', row_cnt: 1, order_cnt: 0, total: null },
      { name: 'Toys', row_cnt: 1, order_cnt: 1, total: 40 },
    ]);

    // 2. Insert an orphan order referencing a missing category and LEFT JOIN groupBy joined column
    await db.insert('orders', { id: 15, cat_id: 999, amount: 77, status: 'paid' });
    const byJoined = await db
      .from('orders')
      .leftJoin('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc', 'nulls_last')
      .toArray();

    expect(byJoined).toEqual([
      { name: 'Books', total: 50 },
      { name: 'Electronics', total: 150 },
      { name: 'Toys', total: 40 },
      { name: null, total: 77 },
    ]);
  });

  it('supports global aggregates over JOINs without groupBy and returns empty array for 0-row matches', async () => {
    const db = await seedCatalogDb();

    const globalAgg = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .where('categories.active', '=', 1)
      .count('*', 'cnt')
      .sum('orders.amount', 'total')
      .toArray();

    expect(globalAgg).toEqual([{ cnt: 4, total: 200 }]);

    const empty = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .where('categories.name', '=', 'NoSuchCategory')
      .groupBy('categories.name')
      .count('*', 'cnt')
      .toArray();
    expect(empty).toEqual([]);
  });

  it('supports 3-table JOIN + WHERE on all tables + GROUP BY + HAVING (alias, raw agg, grouped col) + ORDER BY + LIMIT/OFFSET', async () => {
    const db = await seedCatalogDb();

    const q = db
      .from('order_items')
      .join('orders', 'order_items.order_id', '=', 'orders.id')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .where('order_items.qty', '>=', 1)
      .where('orders.status', '=', 'paid')
      .where('categories.active', '=', 1)
      .select('categories.name as cat_name')
      .groupBy('categories.name')
      .sum('order_items.qty', 'total_qty')
      .count('*', 'item_rows')
      .having('total_qty', '>=', 1)
      .having('sum(order_items.qty)', '>=', 1)
      .having('cat_name', '!=', 'Toys')
      .orderBy('total_qty', 'desc')
      .offset(0)
      .limit(1);

    const top1 = await q.toArray();
    expect(top1).toEqual([{ cat_name: 'Books', total_qty: 6, item_rows: 3 }]);

    const page2 = await db
      .from('order_items')
      .join('orders', 'order_items.order_id', '=', 'orders.id')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .where('orders.status', '=', 'paid')
      .where('categories.active', '=', 1)
      .select('categories.name as cat_name')
      .groupBy('categories.name')
      .sum('order_items.qty', 'total_qty')
      .orderBy('total_qty', 'desc')
      .offset(1)
      .limit(1)
      .toArray();
    expect(page2).toEqual([{ cat_name: 'Electronics', total_qty: 1 }]);

    // HAVING on grouped column when groupBy uses col()
    const havingCol = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy(col('categories.name'))
      .sum('orders.amount', 'total')
      .having('categories.name', '=', 'Books')
      .toArray();
    expect(havingCol).toEqual([{ name: 'Books', total: 50 }]);
  });

  it('supports index-accelerated JOIN + GROUP BY (unique PK and non-unique secondary index) and explain()', async () => {
    const db = await seedCatalogDb();
    await db.createIndex('orders', 'cat_id');

    const q = db
      .from('categories')
      .join('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner());

    const explanation = await q.explain();
    expect(explanation.plan.joinOrder).toEqual(['categories', 'orders']);
    expect(explanation.plan.joins?.[0].scanType).toBe('IndexScan');
    expect(explanation.assembly).toContain('OP_AGG_INIT');
    expect(explanation.assembly).toContain('OP_INDEX_SEEK_GE');

    const rows = await q.toArray();
    expect(rows).toEqual([
      { name: 'Books', total: 50 },
      { name: 'Electronics', total: 150 },
      { name: 'Toys', total: 40 },
    ]);

    // Reverse direction hits PK unique index on categories.id
    const rev = db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner());

    const revExplain = await rev.explain();
    expect(revExplain.plan.joins?.[0].scanType).toBe('IndexScan');
    expect(revExplain.assembly).toContain('OP_INDEX_SEEK_EQ');
    expect(await rev.toArray()).toEqual([
      { name: 'Books', total: 50 },
      { name: 'Electronics', total: 150 },
      { name: 'Toys', total: 40 },
    ]);
  });

  it('throws clear errors for nonexistent grouping or aggregate columns in joined queries', async () => {
    const db = await seedCatalogDb();

    await expect(
      db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .groupBy('categories.does_not_exist')
        .count('*', 'cnt')
        .toArray(),
    ).rejects.toThrow(/not found/i);

    await expect(
      db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .groupBy('categories.name')
        .sum('categories.no_such_col', 'total')
        .toArray(),
    ).rejects.toThrow(/not found/i);

    // > 32 aggregates throws a clear compile-time error instead of wrapping slot byte
    let tooMany = db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .groupBy('categories.name');
    for (let i = 0; i < 33; i++) {
      tooMany = tooMany.count('*', `c_${i}`);
    }
    await expect(tooMany.toArray()).rejects.toThrow(/aggregate|32/i);
  });

  it('handles 3-table join with non-unique index on the middle table without clobbering outer key or scanning past mismatch', async () => {
    const db = await seedCatalogDb();
    await db.createIndex('orders', 'cat_id');

    // Add extra categories & order items to stress duplicate-key stopping & inner-level clobber
    await db.insert('categories', { id: 5, name: 'Music', category_name: 'music_cat', code_i64: 50000000005n, weight: 1.0, active: 1 });
    await db.insert('orders', { id: 16, cat_id: 5, amount: 25, status: 'paid' });
    await db.insert('order_items', { id: 106, order_id: 16, qty: 7, sku: 'M1' });

    const q = db
      .from('categories')
      .join('orders', 'categories.id', '=', 'orders.cat_id')
      .join('order_items', 'orders.id', '=', 'order_items.order_id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('order_items.qty', 'total_qty')
      .count('*', 'item_cnt')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner());

    const ex = await q.explain();
    expect(ex.plan.joins?.[0].scanType).toBe('IndexScan');
    expect(ex.assembly).toContain('OP_INDEX_SEEK_GE');

    expect(await q.toArray()).toEqual([
      { name: 'Books', total_qty: 6, item_cnt: 3 },
      { name: 'Electronics', total_qty: 5, item_cnt: 2 },
      { name: 'Music', total_qty: 7, item_cnt: 1 },
      { name: 'Toys', total_qty: 5, item_cnt: 1 },
    ]);
  });

  it('handles multi-way LEFT JOIN chains and index-accelerated LEFT JOIN + GROUP BY', async () => {
    const db = await seedCatalogDb();
    await db.createIndex('orders', 'cat_id');
    await db.createIndex('order_items', 'order_id');

    // Order with no items
    await db.insert('orders', { id: 15, cat_id: 4, amount: 10, status: 'paid' });

    // LEFT + LEFT chain (categories -> orders -> order_items), indexed on both levels
    const chain = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .leftJoin('order_items', 'orders.id', '=', 'order_items.order_id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'row_cnt')
      .count('orders.id', 'order_cnt')
      .count('order_items.id', 'item_cnt')
      .sum('order_items.qty', 'qty_sum')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner())
      .toArray();

    expect(chain).toEqual([
      { name: 'Books', row_cnt: 3, order_cnt: 3, item_cnt: 3, qty_sum: 6 },
      { name: 'Electronics', row_cnt: 2, order_cnt: 2, item_cnt: 2, qty_sum: 5 },
      { name: 'Empty', row_cnt: 1, order_cnt: 1, item_cnt: 0, qty_sum: null },
      { name: 'Toys', row_cnt: 1, order_cnt: 1, item_cnt: 1, qty_sum: 5 },
    ]);

    // Add category with no orders at all (cascading NULL across LEFT + LEFT)
    await db.insert('categories', { id: 6, name: 'Zero', category_name: 'zero_cat', code_i64: 60000000006n, weight: 0.5, active: 1 });
    const withZero = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .leftJoin('order_items', 'orders.id', '=', 'order_items.order_id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'row_cnt')
      .count('orders.id', 'order_cnt')
      .count('order_items.id', 'item_cnt')
      .orderBy('name', 'asc')
      .toArray();
    expect(withZero.find((r) => r.name === 'Zero')).toEqual({
      name: 'Zero',
      row_cnt: 1,
      order_cnt: 0,
      item_cnt: 0,
    });

    // LEFT + INNER chain (inner join drops synthetic null rows where orders.id is null)
    const leftInner = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .join('order_items', 'orders.id', '=', 'order_items.order_id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('order_items.qty', 'qty_sum')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner())
      .toArray();
    expect(leftInner).toEqual([
      { name: 'Books', qty_sum: 6 },
      { name: 'Electronics', qty_sum: 5 },
      { name: 'Toys', qty_sum: 5 },
    ]);
  });

  it('supports multiple GROUP BY columns across base+joined tables, GROUP BY without aggregates, and select-declared aggregate expressions', async () => {
    const db = await seedCatalogDb();

    // Multi-column GROUP BY across joined + base tables
    const multi = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name as cat_name', 'orders.status')
      .groupBy('categories.name', 'orders.status')
      .sum('orders.amount', 'total')
      .orderBy('cat_name', 'asc')
      .orderBy('status', 'asc')
      .toArray();
    expect(multi).toEqual([
      { cat_name: 'Books', status: 'paid', total: 50 },
      { cat_name: 'Electronics', status: 'paid', total: 100 },
      { cat_name: 'Electronics', status: 'pending', total: 50 },
      { cat_name: 'Toys', status: 'paid', total: 40 },
    ]);

    // GROUP BY without any aggregates (A === 0)
    const distinctPairs = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name', 'orders.status')
      .groupBy('categories.name', 'orders.status')
      .orderBy('name', 'asc')
      .orderBy('status', 'asc')
      .toArray();
    expect(distinctPairs).toEqual([
      { name: 'Books', status: 'paid' },
      { name: 'Electronics', status: 'paid' },
      { name: 'Electronics', status: 'pending' },
      { name: 'Toys', status: 'paid' },
    ]);

    // Aggregates declared directly in .select(), including arithmetic expression inside sum()
    const selectAggs = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name', 'sum(orders.amount) as total', 'sum(orders.amount * 2) as doubled')
      .groupBy('categories.name')
      .orderBy('name', 'asc')
      .toArray();
    expect(selectAggs).toEqual([
      { name: 'Books', total: 50, doubled: 100 },
      { name: 'Electronics', total: 150, doubled: 300 },
      { name: 'Toys', total: 40, doubled: 80 },
    ]);
  });

  it('resolves ambiguous unqualified columns inside expressions consistently across all planners', async () => {
    const db = await seedCatalogDb();
    const planners = [
      new CostBasedPlanner(),
      new HeuristicPlanner(),
      new NoOpPlanner(),
      new CustomOrderPlanner(['categories', 'orders']),
    ];

    for (const planner of planners) {
      // Unqualified `id` must always mean orders.id (originalTables[0]), never categories.id
      const rows = await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.name', '=', 'Books')
        .select('id + 0 as oid')
        .groupBy('id + 0')
        .sum('id * 1', 'id_sum')
        .orderBy('oid', 'asc')
        .withPlanner(planner)
        .toArray();
      expect(rows).toEqual([
        { oid: 10, id_sum: 10 },
        { oid: 11, id_sum: 11 },
      ]);

      const byFn = await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.name', '=', 'Books')
        .select(fn('abs', col('id')).as('oid'))
        .groupBy(fn('abs', col('id')))
        .count('*', 'cnt')
        .orderBy('oid', 'asc')
        .withPlanner(planner)
        .toArray();
      expect(byFn).toEqual([
        { oid: 10, cnt: 1 },
        { oid: 11, cnt: 1 },
      ]);
    }
  });

  it('handles HAVING count(col) vs count(*), null/or/not HAVING, non-leaking fromHaving, and qualified/unqualified/case mismatches', async () => {
    const db = await seedCatalogDb();

    // count(*) AND count(orders.id) together: HAVING count(orders.id) > 0 MUST drop 'Empty'
    const havingCountCol = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'row_cnt')
      .count('orders.id', 'order_cnt')
      .having('count(orders.id)', '>', 0)
      .orderBy('name', 'asc')
      .toArray();
    expect(havingCountCol.map((r) => r.name)).toEqual(['Books', 'Electronics', 'Toys']);

    const havingFnCountCol = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'row_cnt')
      .count('orders.id', 'order_cnt')
      .having(fn('count', col('orders.id')), '>', 0)
      .orderBy('name', 'asc')
      .toArray();
    expect(havingFnCountCol.map((r) => r.name)).toEqual(['Books', 'Electronics', 'Toys']);

    // havingNull / havingNotNull on LEFT JOIN sum()
    const onlyNullSum = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .havingNull('total')
      .toArray();
    expect(onlyNullSum).toEqual([{ name: 'Empty', total: null }]);

    const nonNullSum = await db
      .from('categories')
      .leftJoin('orders', 'categories.id', '=', 'orders.cat_id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .havingNotNull('total')
      .orderBy('name', 'asc')
      .toArray();
    expect(nonNullSum.map((r) => r.name)).toEqual(['Books', 'Electronics', 'Toys']);

    // orHaving / havingNot + aggregate only in HAVING does not leak into projected rows
    const orNotHaving = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .having('sum(orders.amount)', '>=', 100)
      .orHaving('categories.name', '=', 'Toys')
      .orderBy('name', 'asc')
      .toArray();
    expect(orNotHaving).toEqual([{ name: 'Electronics' }, { name: 'Toys' }]);

    const notHaving = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .havingNot('sum(orders.amount)', '>=', 100)
      .orderBy('name', 'asc')
      .toArray();
    expect(notHaving).toEqual([{ name: 'Books' }, { name: 'Toys' }]);

    // Qualified vs unqualified + case-insensitive mismatch across SELECT / GROUP BY / HAVING / ORDER BY
    const mismatch1 = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('category_name as cname')
      .groupBy('categories.category_name')
      .sum('orders.amount', 'total')
      .having('CNAME', '!=', 'toys_cat')
      .orderBy('cname', 'asc')
      .toArray();
    expect(mismatch1).toEqual([
      { cname: 'books_cat', total: 50 },
      { cname: 'elec_cat', total: 150 },
    ]);

    const mismatch2 = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('orders.status as st')
      .groupBy('status')
      .sum('orders.amount', 'total')
      .having('st', '=', 'paid')
      .orderBy('st', 'asc')
      .toArray();
    expect(mismatch2).toEqual([{ st: 'paid', total: 190 }]);

    const caseExpr = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('UPPER(Categories.Name) as uname')
      .groupBy('upper(categories.name)')
      .sum('orders.amount', 'total')
      .orderBy('uname', 'asc')
      .toArray();
    expect(caseExpr).toEqual([
      { uname: 'BOOKS', total: 50 },
      { uname: 'ELECTRONICS', total: 150 },
      { uname: 'TOYS', total: 40 },
    ]);
  });

  it('supports UUID, ULID, BLOB, overflow TEXT groupBy, and numeric INT64 / unsigned BLOB / default nullOrder ORDER BY', async () => {
    const db = await openTestDb();
    await db.createTable('parents', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'uid', type: 'UUID', notNull: true },
      { name: 'ulid', type: 'ULID', notNull: true },
      { name: 'bin', type: 'BLOB', notNull: true },
      { name: 'big_text', type: 'TEXT', notNull: true },
      { name: 'n64', type: 'INT64', notNull: true },
    ]);
    await db.createTable('children', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'parent_id', type: 'INT32', notNull: true },
      { name: 'val', type: 'INT32', notNull: true },
    ]);

    const u1 = '00000000-0000-4000-8000-000000000001';
    const u2 = '00000000-0000-4000-8000-000000000002';
    const l1 = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
    const l2 = '01ARZ3NDEKTSV4RRFFQ69G5FA2';
    const b1 = new Uint8Array([2, 0]);
    const b2 = new Uint8Array([10, 0]);
    const t1 = 'A'.repeat(5000);
    const t2 = 'B'.repeat(5000);

    await db.insertMany('parents', [
      { id: 1, uid: u1, ulid: l1, bin: b2, big_text: t1, n64: 10n },
      { id: 2, uid: u2, ulid: l2, bin: b1, big_text: t2, n64: 2n },
      { id: 3, uid: u1, ulid: l1, bin: b2, big_text: t1, n64: -2n },
      { id: 4, uid: u2, ulid: l2, bin: b1, big_text: t2, n64: -10n },
    ]);
    await db.insertMany('children', [
      { id: 1, parent_id: 1, val: 1 },
      { id: 2, parent_id: 2, val: 2 },
      { id: 3, parent_id: 3, val: 3 },
      { id: 4, parent_id: 4, val: 4 },
    ]);

    const byUuid = await db
      .from('children')
      .join('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.uid')
      .groupBy('parents.uid')
      .sum('children.val', 's')
      .orderBy('uid', 'asc')
      .toArray();
    expect(byUuid).toEqual([
      { uid: u1, s: 4 },
      { uid: u2, s: 6 },
    ]);

    const byUlid = await db
      .from('children')
      .join('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.ulid')
      .groupBy('parents.ulid')
      .sum('children.val', 's')
      .orderBy('ulid', 'asc')
      .toArray();
    expect(byUlid).toEqual([
      { ulid: l1, s: 4 },
      { ulid: l2, s: 6 },
    ]);

    // BLOB ordering: [2, 0] < [10, 0] (NOT string "10,0" < "2,0")
    const byBlob = await db
      .from('children')
      .join('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.bin')
      .groupBy('parents.bin')
      .sum('children.val', 's')
      .orderBy('bin', 'asc')
      .toArray();
    expect(byBlob.map((r) => [Array.from(r.bin as Uint8Array), r.s])).toEqual([
      [[2, 0], 6],
      [[10, 0], 4],
    ]);

    // Overflow TEXT (> 4 KB)
    const byOverflow = await db
      .from('children')
      .join('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.big_text')
      .groupBy('parents.big_text')
      .sum('children.val', 's')
      .orderBy('big_text', 'asc')
      .toArray();
    expect(byOverflow.map((r) => [(r.big_text as string).length, r.s])).toEqual([
      [5000, 4],
      [5000, 6],
    ]);

    // INT64 numeric ordering: -10n < -2n < 2n < 10n (NOT lexicographic)
    const byI64 = await db
      .from('children')
      .join('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.n64')
      .groupBy('parents.n64')
      .sum('children.val', 's')
      .orderBy('n64', 'asc')
      .toArray();
    expect(byI64.map((r) => r.n64)).toEqual([-10n, -2n, 2n, 10n]);

    // Default nullOrder matches VDBE: ASC -> nulls first, DESC -> nulls last
    await db.insert('children', { id: 5, parent_id: 999, val: 9 });
    const nullAsc = await db
      .from('children')
      .leftJoin('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.n64')
      .groupBy('parents.n64')
      .sum('children.val', 's')
      .orderBy('n64', 'asc')
      .toArray();
    expect(nullAsc.map((r) => r.n64)).toEqual([null, -10n, -2n, 2n, 10n]);

    const nullDesc = await db
      .from('children')
      .leftJoin('parents', 'children.parent_id', '=', 'parents.id')
      .select('parents.n64')
      .groupBy('parents.n64')
      .sum('children.val', 's')
      .orderBy('n64', 'desc')
      .toArray();
    expect(nullDesc.map((r) => r.n64)).toEqual([10n, 2n, -2n, -10n, null]);
  });

  it('returns 1 row for global aggregates on empty matches, contradictory WHERE, and empty IN ()', async () => {
    const db = await seedCatalogDb();

    // Normal 0-row join match
    expect(
      await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.name', '=', 'NoSuchCategory')
        .count('*', 'cnt')
        .sum('orders.amount', 'total')
        .toArray(),
    ).toEqual([{ cnt: 0, total: null }]);

    // Contradictory WHERE (CostBasedPlanner isAlwaysFalse)
    expect(
      await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .where('categories.id', '=', 1)
        .where('categories.id', '=', 2)
        .count('*', 'cnt')
        .sum('orders.amount', 'total')
        .toArray(),
    ).toEqual([{ cnt: 0, total: null }]);

    // Empty IN () conjunction
    expect(
      await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .whereIn('categories.id', [])
        .count('*', 'cnt')
        .sum('orders.amount', 'total')
        .toArray(),
    ).toEqual([{ cnt: 0, total: null }]);

    // LIMIT 0 still returns []
    expect(
      await db
        .from('orders')
        .join('categories', 'orders.cat_id', '=', 'categories.id')
        .count('*', 'cnt')
        .limit(0)
        .toArray(),
    ).toEqual([]);
  });

  it('supports table0Scan (point, range, whereIn), non-equijoin, explain() parity, first(), live(), UDFs, and derived tables', async () => {
    const db = await seedCatalogDb();
    db.registerFunction('tag_cat', (name: string) => `[${name}]`);

    // 1. Driving-table point, range, and whereIn fallback scans + GROUP BY
    const pt = await db
      .from('categories')
      .join('orders', 'categories.id', '=', 'orders.cat_id')
      .where('categories.id', '=', 1)
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .withPlanner(new NoOpPlanner())
      .toArray();
    expect(pt).toEqual([{ name: 'Books', total: 50 }]);

    const rng = await db
      .from('categories')
      .join('orders', 'categories.id', '=', 'orders.cat_id')
      .where('categories.id', '>=', 2)
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner())
      .toArray();
    expect(rng).toEqual([
      { name: 'Electronics', total: 150 },
      { name: 'Toys', total: 40 },
    ]);

    const inFallback = await db
      .from('categories')
      .join('orders', 'categories.id', '=', 'orders.cat_id')
      .whereIn('categories.id', [1, 3])
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .withPlanner(new NoOpPlanner())
      .toArray();
    expect(inFallback).toEqual([
      { name: 'Books', total: 50 },
      { name: 'Toys', total: 40 },
    ]);

    // 2. Non-equijoin (>) + GROUP BY
    const nonEq = await db
      .from('orders')
      .join('categories', 'orders.amount', '>', 'categories.id')
      .where('categories.id', '=', 1)
      .select('categories.name')
      .groupBy('categories.name')
      .count('*', 'cnt')
      .toArray();
    expect(nonEq).toEqual([{ name: 'Books', cnt: 5 }]);

    // 3. explain() parity with ORDER BY + LIMIT/OFFSET: no OP_OFFSET/OP_LIMIT before sort, no sortCostAvoided
    const ordAgg = db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'desc')
      .offset(1)
      .limit(1);
    const ex = await ordAgg.explain();
    expect(ex.plan.isOrderSatisfied).toBe(false);
    expect(ex.plan.sortCostAvoided).toBeUndefined();
    expect(ex.assembly).not.toContain('OP_OFFSET');
    expect(ex.assembly).not.toContain('OP_LIMIT');
    expect(await ordAgg.toArray()).toEqual([{ name: 'Electronics', total: 150 }]);
    expect(await ordAgg.first()).toEqual({ name: 'Electronics', total: 150 });

    // 4. Scalar UDF in GROUP BY + HAVING
    const udfRows = await db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('tag_cat(categories.name) as label')
      .groupBy('tag_cat(categories.name)')
      .sum('orders.amount', 'total')
      .having('tag_cat(categories.name)', '!=', '[Toys]')
      .orderBy('label', 'asc')
      .toArray();
    expect(udfRows).toEqual([
      { label: '[Books]', total: 50 },
      { label: '[Electronics]', total: 150 },
    ]);

    // 5. Derived table + JOIN + GROUP BY
    const sub = db.from('orders').where('status', '=', 'paid');
    const derived = await db
      .from(sub)
      .join('categories', 'cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('amount', 'total')
      .orderBy('name', 'asc')
      .toArray();
    expect(derived).toEqual([
      { name: 'Books', total: 50 },
      { name: 'Electronics', total: 100 },
      { name: 'Toys', total: 40 },
    ]);

    // 6. live() reacts to mutations on the joined table
    const liveCtrl = db
      .from('orders')
      .join('categories', 'orders.cat_id', '=', 'categories.id')
      .select('categories.name')
      .groupBy('categories.name')
      .sum('orders.amount', 'total')
      .orderBy('name', 'asc')
      .live();
    const firstSnap = await new Promise<any[]>((resolve) => {
      const unsub = liveCtrl.onData((data) => {
        unsub();
        resolve(data);
      });
    });
    expect(firstSnap.find((r) => r.name === 'Books')?.total).toBe(50);

    const updatedSnap = new Promise<any[]>((resolve) => {
      const unsub = liveCtrl.onData((data) => {
        if (data.find((r) => r.name === 'Library')) {
          unsub();
          resolve(data);
        }
      });
    });
    await db.update('categories', 1, { name: 'Library' });
    const afterUpdate = await updatedSnap;
    expect(afterUpdate.find((r) => r.name === 'Library')?.total).toBe(50);
    liveCtrl.destroy();
  });
});
