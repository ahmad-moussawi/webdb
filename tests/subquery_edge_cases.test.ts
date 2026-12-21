import { describe, it, expect, beforeEach } from "vitest";
import {
  WebDB,
  DataType,
  col,
  NoOpPlanner,
  CustomOrderPlanner,
} from "../src/index.js";
import { testEngine } from "./helpers/test_engine.js";
import { MemoryStorage } from "@ahmadmoussawi/webdb/storage/memory";

describe("Subquery Edge Cases & Planner-Driven Hybrid Joins", () => {
  let db: WebDB;

  beforeEach(async () => {
    db = await WebDB.open({
      name: `test_subquery_edge_${Math.random().toString(36).slice(2)}`,
      engine: testEngine(),
      storage: new MemoryStorage(),
    });

    await db.createTable("employees", [
      { name: "id", type: DataType.INT32, primaryKey: true },
      { name: "name", type: DataType.TEXT },
      { name: "dept", type: DataType.TEXT },
      { name: "salary", type: DataType.FLOAT64 },
      { name: "active", type: DataType.INT32 },
      { name: "org_id", type: DataType.INT64 },
    ]);

    await db.createTable("orders", [
      { name: "id", type: DataType.INT32, primaryKey: true },
      { name: "emp_id", type: DataType.INT32 },
      { name: "dept", type: DataType.TEXT },
      { name: "amount", type: DataType.FLOAT64 },
      { name: "paid", type: DataType.FLOAT64 },
      { name: "status", type: DataType.TEXT },
      { name: "note", type: DataType.TEXT, nullable: true },
    ]);

    await db.createTable("orgs", [
      { name: "id", type: DataType.INT32, primaryKey: true },
      { name: "org_name", type: DataType.TEXT },
    ]);

    await db.createIndex("orders", ["emp_id"]);

    await db.insertMany("orgs", [
      { id: 1, org_name: "Core" },
      { id: 2, org_name: "Growth" },
    ]);

    await db.insertMany("employees", [
      { id: 1, name: "Alice", dept: "Eng", salary: 120000, active: 1, org_id: 1n },
      { id: 2, name: "Bob", dept: "Eng", salary: 90000, active: 1, org_id: 1n },
      { id: 3, name: "Charlie", dept: "Sales", salary: 80000, active: 1, org_id: 2n },
      { id: 4, name: "Diana", dept: "Sales", salary: 60000, active: 1, org_id: 2n },
      { id: 5, name: "Evan", dept: "HR", salary: 70000, active: 0, org_id: 2n },
    ]);

    await db.insertMany("orders", [
      { id: 101, emp_id: 2, dept: "Eng", amount: 500, paid: 500, status: "completed", note: "ok" },
      { id: 102, emp_id: 2, dept: "Eng", amount: 1500, paid: 1000, status: "completed", note: null },
      { id: 103, emp_id: 3, dept: "Sales", amount: 2000, paid: 2000, status: "completed", note: "vip" },
      { id: 104, emp_id: 3, dept: "Sales", amount: 300, paid: 0, status: "pending", note: null },
      { id: 105, emp_id: 4, dept: "Sales", amount: 700, paid: 700, status: "completed", note: null },
    ]);
  });

  describe("1. Right-hand JOIN with subqueries & planner integration", () => {
    it("supports INNER JOIN with a derived table on the right-hand side", async () => {
      const deptStats = db
        .from("employees")
        .where("active", "=", 1)
        .groupBy("dept")
        .select(["dept", "avg(salary) as avg_sal"]);

      const rows = await db
        .from("orders")
        .join(deptStats.as("ds"), "orders.dept", "=", "ds.dept")
        .where("orders.status", "=", "completed")
        .where("ds.avg_sal", ">", 80000)
        .orderBy("orders.id", "asc")
        .select(["orders.id", "orders.amount", "ds.avg_sal"])
        .toArray();

      expect(rows).toEqual([
        { id: 101, amount: 500, avg_sal: 105000 },
        { id: 102, amount: 1500, avg_sal: 105000 },
      ]);
    });

    it("supports reversed JOIN ON operands on hybrid joins", async () => {
      const deptStats = db
        .from("employees")
        .groupBy("dept")
        .select(["dept", "count(*) as headcount"]);

      const rows = await db
        .from("orders")
        .join(deptStats.as("ds"), "ds.dept", "=", "orders.dept")
        .where("orders.status", "=", "pending")
        .select(["orders.id", "ds.headcount"])
        .toArray();

      expect(rows).toEqual([{ id: 104, headcount: 2 }]);
    });

    it("preserves matched right-side columns on LEFT JOIN even when row 0 is unmatched", async () => {
      // Alice (id=1) has NO orders -> row 0 is unmatched!
      const orderTotals = db
        .from("orders")
        .where("status", "=", "completed")
        .groupBy("emp_id")
        .select(["emp_id", "sum(amount) as total"]);

      const rows = await db
        .from("employees")
        .leftJoin(orderTotals.as("ot"), "employees.id", "=", "ot.emp_id")
        .orderBy("employees.id", "asc")
        .select(["employees.id", "employees.name", "ot.total"])
        .toArray();

      expect(rows).toEqual([
        { id: 1, name: "Alice", total: null },
        { id: 2, name: "Bob", total: 2000 },
        { id: 3, name: "Charlie", total: 2000 },
        { id: 4, name: "Diana", total: 700 },
        { id: 5, name: "Evan", total: null },
      ]);
    });

    it("supports LEFT JOIN anti-join (WHERE right.col IS NULL) without pushing nullable filters pre-join", async () => {
      const orderTotals = db
        .from("orders")
        .where("status", "=", "completed")
        .groupBy("emp_id")
        .select(["emp_id", "sum(amount) as total"]);

      const rows = await db
        .from("employees")
        .leftJoin(orderTotals.as("ot"), "employees.id", "=", "ot.emp_id")
        .whereNull("ot.total")
        .orderBy("employees.id", "asc")
        .select(["employees.id", "employees.name"])
        .toArray();

      expect(rows).toEqual([
        { id: 1, name: "Alice" },
        { id: 5, name: "Evan" },
      ]);
    });

    it("exposes joinOrder and decorated joins in explain() for hybrid plans", async () => {
      const deptStats = db
        .from("employees")
        .groupBy("dept")
        .select(["dept", "avg(salary) as avg_sal"]);

      const explain = await db
        .from("orders")
        .join(deptStats.as("ds"), "orders.dept", "=", "ds.dept")
        .where("orders.status", "=", "completed")
        .explain();

      expect(explain.plan.joinOrder).toBeDefined();
      expect(explain.plan.joinOrder!.length).toBe(2);
      expect(explain.plan.joinOrder).toContain("orders");
      expect(explain.plan.joinOrder).toContain("ds");
      expect(explain.plan.joins).toBeDefined();
      expect(explain.plan.joins!.length).toBe(1);
    });
  });

  describe("2. Derived tables with JOIN, GROUP BY, aggregates, INT64, and flattening", () => {
    it("handles GROUP BY with qualified aggregates, multiple count(), expression-wrapped aggregates, and HAVING", async () => {
      const activeEmps = db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "dept", "salary"]);

      const rows = await db
        .from(activeEmps.as("s"))
        .join("orders", "orders.emp_id", "=", "s.id")
        .groupBy("s.dept")
        .having("sum(orders.amount * 2)", ">", 2000)
        .select([
          "s.dept as dept",
          "sum(orders.amount) as total",
          "round(avg(orders.amount)) as avg_amt",
          "count(*) as all_cnt",
          "count(orders.note) as note_cnt",
          "sum(orders.amount * 2) as doubled",
        ])
        .orderBy("dept", "asc")
        .toArray();

      expect(rows).toEqual([
        {
          dept: "Eng",
          total: 2000,
          avg_amt: 1000,
          all_cnt: 2,
          note_cnt: 1,
          doubled: 4000,
        },
        {
          dept: "Sales",
          total: 3000,
          avg_amt: 1000,
          all_cnt: 3,
          note_cnt: 1,
          doubled: 6000,
        },
      ]);
    });

    it("supports GROUP BY on INT64 (bigint) columns in derived tables without crashing", async () => {
      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .orderBy("id", "asc")
        .limit(10)
        .select(["id", "org_id", "salary"]);

      const rows = await db
        .from(sub.as("s"))
        .groupBy("s.org_id")
        .select(["s.org_id as org_id", "count(*) as cnt", "sum(s.salary) as total_sal"])
        .orderBy("org_id", "asc")
        .toArray();

      expect(rows).toEqual([
        { org_id: 1n, cnt: 2, total_sal: 210000 },
        { org_id: 2n, cnt: 2, total_sal: 140000 },
      ]);
    });

    it("supports INT64 <-> INT32 equi-join on derived tables", async () => {
      const empSub = db
        .from("employees")
        .where("active", "=", 1)
        .orderBy("id", "asc")
        .limit(10)
        .select(["id", "name", "org_id"]);

      const rows = await db
        .from(empSub.as("e"))
        .join("orgs", "e.org_id", "=", "orgs.id")
        .orderBy("e.id", "asc")
        .select(["e.name as name", "orgs.org_name as org_name"])
        .toArray();

      expect(rows).toEqual([
        { name: "Alice", org_name: "Core" },
        { name: "Bob", org_name: "Core" },
        { name: "Charlie", org_name: "Growth" },
        { name: "Diana", org_name: "Growth" },
      ]);
    });

    it("bails out of tryFlatten() when outer agg.expr references a computed inner alias", async () => {
      const inner = db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "dept", "floor(salary / 1000) as sal_k"]);

      const outer = db
        .from(inner)
        .select(["sum(sal_k * 2) as doubled_k"]);

      expect(outer.tryFlatten()).toBeNull();
      const rows = await outer.toArray();
      expect(rows).toEqual([{ doubled_k: (120 + 90 + 80 + 60) * 2 }]);
    });

    it("returns global aggregate row when derived table is empty", async () => {
      const empty = db
        .from("employees")
        .where("salary", ">", 999999)
        .limit(5)
        .select(["id", "salary"]);

      const rows = await db
        .from(empty)
        .select(["count(*) as cnt", "sum(salary) as total"])
        .toArray();

      expect(rows).toEqual([{ cnt: 0, total: null }]);
    });
  });

  describe("3. Correlated subquery edge cases & ORDER BY subquery alias", () => {
    it("does not misclassify same-table column comparisons inside uncorrelated subqueries as correlated", async () => {
      const unpaidOrders = db
        .from("orders")
        .where("paid", "<", col("amount"))
        .select("emp_id");

      const rows = await db
        .from("employees")
        .whereIn("id", unpaidOrders)
        .orderBy("id", "asc")
        .select(["id", "name"])
        .toArray();

      // Orders 102 (emp 2: 1000 < 1500) and 104 (emp 3: 0 < 300)
      expect(rows).toEqual([
        { id: 2, name: "Bob" },
        { id: 3, name: "Charlie" },
      ]);
    });

    it("supports correlated reference on the LEFT side of where()", async () => {
      const hasOrder = db
        .from("orders")
        .where("employees.id", "=", col("orders.emp_id"))
        .where("status", "=", "completed");

      const rows = await db
        .from("employees")
        .whereExists(hasOrder)
        .orderBy("id", "asc")
        .select(["id", "name"])
        .toArray();

      expect(rows).toEqual([
        { id: 2, name: "Bob" },
        { id: 3, name: "Charlie" },
        { id: 4, name: "Diana" },
      ]);
    });

    it("supports ORDER BY on a SELECT scalar subquery alias on a regular base table", async () => {
      const orderSum = db
        .from("orders")
        .where("emp_id", "=", col("employees.id"))
        .select("sum(amount)")
        .as("order_sum");

      const rows = await db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "name", orderSum])
        .orderBy("order_sum", "desc")
        .limit(2)
        .toArray();

      expect(rows).toEqual([
        { id: 3, name: "Charlie", order_sum: 2300 },
        { id: 2, name: "Bob", order_sum: 2000 },
      ]);
    });

    it("supports 2-level nested correlated subqueries without clobbering intermediate scope", async () => {
      // Find orgs that have at least one employee who has a completed order >= 1500
      const bigOrderForEmp = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("status", "=", "completed")
        .where("amount", ">=", 1500);

      const empInOrgWithBigOrder = db
        .from("employees")
        .where("employees.org_id", "=", col("orgs.id"))
        .whereExists(bigOrderForEmp);

      const rows = await db
        .from("orgs")
        .whereExists(empInOrgWithBigOrder)
        .orderBy("id", "asc")
        .select(["id", "org_name"])
        .toArray();

      // Bob (org 1) has order 102 (1500); Charlie (org 2) has order 103 (2000)
      expect(rows).toEqual([
        { id: 1, org_name: "Core" },
        { id: 2, org_name: "Growth" },
      ]);
    });

    it("supports correlated whereIn comparing INT32 against INT64", async () => {
      const orgIds = db
        .from("employees")
        .where("employees.dept", "=", col("orders.dept"))
        .select("org_id");

      const rows = await db
        .from("orders")
        .whereIn({ type: "literal", value: 1 }, orgIds)
        .orderBy("id", "asc")
        .select(["id", "dept"])
        .toArray();

      // Eng employees have org_id = 1n, Sales employees have org_id = 2n
      expect(rows).toEqual([
        { id: 101, dept: "Eng" },
        { id: 102, dept: "Eng" },
      ]);
    });

    it("throws a clear error on UPDATE/DELETE against derived tables", async () => {
      const sub = db.from("employees").where("active", "=", 1);
      await expect(db.from(sub).update({ salary: 1 })).rejects.toThrow(
        /UPDATE is not supported on derived table subqueries/,
      );
      await expect(db.from(sub).delete()).rejects.toThrow(
        /DELETE is not supported on derived table subqueries/,
      );
    });
  });

  describe("4. Projection, aliasing, and ORDER BY edge cases", () => {
    it("supports alias swap (a as b, b as a) on derived tables, hybrid joins, and correlated queries", async () => {
      const sub = db
        .from("employees")
        .where("id", "=", 1)
        .limit(1)
        .select(["name", "dept"]);

      const derivedRows = await db
        .from(sub)
        .select(["name as dept", "dept as name"])
        .toArray();
      expect(derivedRows).toEqual([{ dept: "Alice", name: "Eng" }]);

      const hybridRows = await db
        .from(sub.as("s"))
        .join("orgs", "orgs.org_name", "=", "orgs.org_name")
        .where("orgs.id", "=", 1)
        .select(["s.name as dept", "s.dept as name"])
        .toArray();
      expect(hybridRows).toEqual([{ dept: "Alice", name: "Eng" }]);

      const hasCompleted = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("status", "=", "completed");
      const corrRows = await db
        .from("employees")
        .where("id", "=", 2)
        .whereExists(hasCompleted)
        .select(["name as dept", "dept as name"])
        .toArray();
      expect(corrRows).toEqual([{ dept: "Bob", name: "Eng" }]);
    });

    it("evaluates column-overwriting expressions on derived tables, hybrid joins, and correlated queries", async () => {
      const sub = db
        .from("employees")
        .where("id", "<=", 2)
        .orderBy("id", "asc")
        .limit(2)
        .select(["id", "name", "salary"]);

      const derivedRows = await db
        .from(sub)
        .select(["id", "upper(name) as name", "salary * 2 as salary"])
        .orderBy("id", "asc")
        .toArray();
      expect(derivedRows).toEqual([
        { id: 1, name: "ALICE", salary: 240000 },
        { id: 2, name: "BOB", salary: 180000 },
      ]);

      const hybridRows = await db
        .from(sub.as("s"))
        .join("orders", "orders.emp_id", "=", "s.id")
        .orderBy("orders.id", "asc")
        .select(["orders.id as id", "upper(s.name) as name", "s.salary * 2 as salary"])
        .toArray();
      expect(hybridRows).toEqual([
        { id: 101, name: "BOB", salary: 180000 },
        { id: 102, name: "BOB", salary: 180000 },
      ]);

      const hasOrder = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("status", "=", "completed");
      const corrRows = await db
        .from("employees")
        .whereExists(hasOrder)
        .where("id", "=", 2)
        .select(["id", "upper(name) as name", "salary * 2 as salary"])
        .toArray();
      expect(corrRows).toEqual([{ id: 2, name: "BOB", salary: 180000 }]);
    });

    it("supports ORDER BY on renamed column alias, raw aggregate, and ignores unqualified alias hijack for qualified ORDER BY", async () => {
      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .orderBy("id", "asc")
        .limit(10)
        .select(["id", "name", "salary"]);

      const renamedRows = await db
        .from(sub.as("s"))
        .select(["s.name as emp_name", "s.salary as comp"])
        .orderBy("comp", "desc")
        .limit(2)
        .toArray();
      expect(renamedRows).toEqual([
        { emp_name: "Alice", comp: 120000 },
        { emp_name: "Bob", comp: 90000 },
      ]);

      const rawAggRows = await db
        .from(sub.as("s"))
        .join("orders", "orders.emp_id", "=", "s.id")
        .groupBy("s.name")
        .select(["s.name as name", "sum(orders.amount) as total"])
        .orderBy("sum(orders.amount)", "desc")
        .toArray();
      expect(rawAggRows).toEqual([
        { name: "Charlie", total: 2300 },
        { name: "Bob", total: 2000 },
        { name: "Diana", total: 700 },
      ]);

      // Qualified ORDER BY orders.id must sort by orders.id, not by e.id + 100 AS id!
      const noHijackRows = await db
        .from(sub.as("e"))
        .join("orders", "orders.emp_id", "=", "e.id")
        .where("orders.status", "=", "completed")
        .select(["e.id + 100 as id", "orders.id as order_id"])
        .orderBy("orders.id", "desc")
        .toArray();
      expect(noHijackRows.map((r) => r.order_id)).toEqual([105, 103, 102, 101]);
    });

    it("supports correlated SELECT alongside ORDER BY on a computed non-subquery alias", async () => {
      const orderCount = db
        .from("orders")
        .where("emp_id", "=", col("employees.id"))
        .select("count(*)")
        .as("order_cnt");

      const rows = await db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "salary * 2 as double_sal", orderCount])
        .orderBy("double_sal", "desc")
        .limit(2)
        .toArray();

      expect(rows).toEqual([
        { id: 1, double_sal: 240000, order_cnt: 0 },
        { id: 2, double_sal: 180000, order_cnt: 2 },
      ]);
    });
  });

  describe("5. tryFlatten() with aliased derived tables", () => {
    it("flattens wildcard inner query with qualified groupBy and sum", async () => {
      const inner = db.from("employees").where("active", "=", 1);
      const outer = db
        .from(inner.as("s"))
        .groupBy("s.dept")
        .select(["s.dept as d", "sum(s.salary) as total_sal"])
        .orderBy("d", "asc");

      expect(outer.tryFlatten()).not.toBeNull();
      const rows = await outer.toArray();
      expect(rows).toEqual([
        { d: "Eng", total_sal: 210000 },
        { d: "Sales", total_sal: 140000 },
      ]);
    });

    it("flattens aliased derived table with RHS column expression filter", async () => {
      const inner = db.from("orders").where("status", "=", "completed");
      const outer = db
        .from(inner.as("s"))
        .where("s.paid", "<", col("s.amount"))
        .select(["s.id as id", "s.paid as paid", "s.amount as amount"]);

      expect(outer.tryFlatten()).not.toBeNull();
      const rows = await outer.toArray();
      expect(rows).toEqual([{ id: 102, paid: 1000, amount: 1500 }]);
    });

    it("bails out of tryFlatten() when outer correlated whereExists references derived alias", async () => {
      const inner = db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "name", "dept"]);

      const hasOrder = db
        .from("orders")
        .where("orders.emp_id", "=", col("s.id"))
        .where("orders.status", "=", "completed");

      const outer = db
        .from(inner.as("s"))
        .whereExists(hasOrder)
        .orderBy("s.id", "asc")
        .select(["s.id as id", "s.name as name"]);

      expect(outer.tryFlatten()).toBeNull();
      const rows = await outer.toArray();
      expect(rows).toEqual([
        { id: 2, name: "Bob" },
        { id: 3, name: "Charlie" },
        { id: 4, name: "Diana" },
      ]);
    });
  });

  describe("6. Wildcard hybrid joins & implicit aggregation (no .select())", () => {
    it("supports wildcard hybrid join without leaking internal __subquery__ prefix when unique", async () => {
      const sub = db
        .from("employees")
        .where("id", "=", 2)
        .limit(1)
        .select(["id", "name"]);

      const rows = await db
        .from(sub)
        .join("orders", "orders.emp_id", "=", "id")
        .where("orders.status", "=", "completed")
        .orderBy("orders.id", "asc")
        .toArray();

      expect(rows).toHaveLength(2);
      expect(rows[0].name).toBe("Bob");
      expect(rows[0].amount).toBe(500);
      expect(rows[1].amount).toBe(1500);
      for (const r of rows) {
        for (const k of Object.keys(r)) {
          expect(k.startsWith("__agg_")).toBe(false);
          expect(k.startsWith("__grp_")).toBe(false);
          expect(k.startsWith("__sort_")).toBe(false);
        }
      }
    });

    it("supports groupBy().count().sum() without .select() on derived table and hybrid join", async () => {
      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .limit(10)
        .select(["id", "dept", "salary"]);

      const singleRows = await db
        .from(sub)
        .groupBy("dept")
        .count("*", "cnt")
        .sum("salary", "total_sal")
        .orderBy("dept", "asc")
        .toArray();
      expect(singleRows).toEqual([
        { dept: "Eng", cnt: 2, total_sal: 210000 },
        { dept: "Sales", cnt: 2, total_sal: 140000 },
      ]);

      const hybridRows = await db
        .from(sub.as("s"))
        .join("orders", "orders.emp_id", "=", "s.id")
        .groupBy("s.dept")
        .count("*", "cnt")
        .sum("orders.amount", "total_amt")
        .orderBy("s.dept", "asc")
        .toArray();
      expect(hybridRows).toEqual([
        { "s.dept": "Eng", cnt: 2, total_amt: 2000 },
        { "s.dept": "Sales", cnt: 3, total_amt: 3000 },
      ]);
      for (const r of hybridRows) {
        for (const k of Object.keys(r)) {
          expect(k.startsWith("__agg_")).toBe(false);
          expect(k.startsWith("__grp_")).toBe(false);
        }
      }
    });

    it("returns empty array for empty derived table with groupBy().count() and no .select()", async () => {
      const empty = db
        .from("employees")
        .where("salary", ">", 999999)
        .limit(5)
        .select(["id", "dept"]);

      const rows = await db
        .from(empty)
        .groupBy("dept")
        .count("*", "cnt")
        .toArray();
      expect(rows).toEqual([]);
    });
  });

  describe("7. Multi-way hybrid joins, planners, non-equi, self-join, and semi-join", () => {
    it("supports 3-way hybrid join dim1 JOIN large derived fact JOIN dim2", async () => {
      await db.createTable("big_facts", [
        { name: "id", type: DataType.INT32, primaryKey: true },
        { name: "emp_id", type: DataType.INT32 },
        { name: "org_id", type: DataType.INT32 },
        { name: "val", type: DataType.INT32 },
      ]);
      const facts = Array.from({ length: 120 }, (_, i) => ({
        id: i + 1,
        emp_id: (i % 4) + 1,
        org_id: (i % 2) + 1,
        val: 10,
      }));
      await db.insertMany("big_facts", facts);

      const factSub = db
        .from("big_facts")
        .where("val", "=", 10)
        .select(["id", "emp_id", "org_id", "val"]);

      const rows = await db
        .from("employees")
        .join(factSub.as("f"), "employees.id", "=", "f.emp_id")
        .join("orgs", "f.org_id", "=", "orgs.id")
        .where("employees.dept", "=", "Eng")
        .where("orgs.org_name", "=", "Core")
        .select(["employees.name as emp_name", "orgs.org_name as org_name", "count(*) as cnt"])
        .groupBy("employees.name")
        .groupBy("orgs.org_name")
        .orderBy("emp_name", "asc")
        .toArray();

      expect(rows).toEqual([{ emp_name: "Alice", org_name: "Core", cnt: 30 }]);
    });

    it("supports A LEFT JOIN sub1 LEFT JOIN B preserving unmatched rows", async () => {
      const orderSub = db
        .from("orders")
        .where("status", "=", "completed")
        .groupBy("emp_id")
        .select(["emp_id", "sum(amount) as total"]);

      const rows = await db
        .from("employees")
        .leftJoin(orderSub.as("ot"), "employees.id", "=", "ot.emp_id")
        .leftJoin("orgs", "employees.org_id", "=", "orgs.id")
        .orderBy("employees.id", "asc")
        .select(["employees.id as id", "ot.total as total", "orgs.org_name as org_name"])
        .toArray();

      expect(rows).toEqual([
        { id: 1, total: null, org_name: "Core" },
        { id: 2, total: 2000, org_name: "Core" },
        { id: 3, total: 2000, org_name: "Growth" },
        { id: 4, total: 700, org_name: "Growth" },
        { id: 5, total: null, org_name: "Growth" },
      ]);
    });

    it("preserves A LEFT JOIN B INNER JOIN C semantics without breaking dependency order", async () => {
      const deptSub = db
        .from("employees")
        .where("active", "=", 1)
        .groupBy("dept")
        .select(["dept", "count(*) as headcount"]);

      const rows = await db
        .from("orgs")
        .leftJoin(deptSub.as("ds"), "orgs.id", "=", "ds.headcount")
        .join("employees", "ds.dept", "=", "employees.dept")
        .where("employees.active", "=", 1)
        .orderBy("employees.id", "asc")
        .select(["orgs.id as org_id", "ds.dept as dept", "employees.name as name"])
        .toArray();

      // Only org_id=2 matches headcount=2 (both Eng and Sales have 2 active employees)
      expect(rows).toEqual([
        { org_id: 2, dept: "Eng", name: "Alice" },
        { org_id: 2, dept: "Eng", name: "Bob" },
        { org_id: 2, dept: "Sales", name: "Charlie" },
        { org_id: 2, dept: "Sales", name: "Diana" },
      ]);
    });

    it("supports non-equi hybrid join (< / >) and NoOpPlanner / CustomOrderPlanner", async () => {
      const thresholds = db
        .from("orgs")
        .select(["id", "org_name"]);

      const nonEquiRows = await db
        .from(thresholds.as("t"))
        .join("employees", "employees.org_id", ">", "t.id")
        .where("employees.active", "=", 1)
        .orderBy("employees.id", "asc")
        .select(["t.id as t_id", "employees.name as name"])
        .toArray();
      expect(nonEquiRows).toEqual([
        { t_id: 1, name: "Charlie" },
        { t_id: 1, name: "Diana" },
      ]);

      const deptSub = db
        .from("employees")
        .groupBy("dept")
        .select(["dept", "count(*) as cnt"]);

      const noopRows = await db
        .from("orders")
        .join(deptSub.as("ds"), "orders.dept", "=", "ds.dept")
        .withPlanner(new NoOpPlanner())
        .where("orders.status", "=", "pending")
        .select(["orders.id as id", "ds.cnt as cnt"])
        .toArray();
      expect(noopRows).toEqual([{ id: 104, cnt: 2 }]);

      const customRows = await db
        .from("orders")
        .join(deptSub.as("ds"), "orders.dept", "=", "ds.dept")
        .withPlanner(new CustomOrderPlanner(["ds", "orders"]))
        .where("orders.status", "=", "pending")
        .select(["orders.id as id", "ds.cnt as cnt"])
        .toArray();
      expect(customRows).toEqual([{ id: 104, cnt: 2 }]);
    });

    it("handles LEFT JOIN semi-join safely when all left join keys are NULL", async () => {
      await db.createTable("nullable_left", [
        { name: "id", type: DataType.INT32, primaryKey: true },
        { name: "emp_id", type: DataType.INT32, nullable: true },
      ]);
      await db.insertMany("nullable_left", [
        { id: 1, emp_id: null },
        { id: 2, emp_id: null },
      ]);

      const sub = db
        .from("nullable_left")
        .limit(10)
        .select(["id", "emp_id"]);

      // orders.emp_id is indexed -> triggers semi-join index probe optimization path
      const rows = await db
        .from(sub.as("nl"))
        .leftJoin("orders", "nl.emp_id", "=", "orders.emp_id")
        .orderBy("nl.id", "asc")
        .select(["nl.id as id", "orders.amount as amount"])
        .toArray();

      expect(rows).toEqual([
        { id: 1, amount: null },
        { id: 2, amount: null },
      ]);
    });

    it("supports self-join and duplicate alias with derived table", async () => {
      const sub1 = db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "name", "dept"]);
      const sub2 = db
        .from("employees")
        .where("active", "=", 1)
        .select(["id", "name", "dept"]);

      const rows = await db
        .from(sub1.as("a"))
        .join(sub2.as("b"), "a.dept", "=", "b.dept")
        .where("a.id", "<", col("b.id"))
        .orderBy("a.id", "asc")
        .select(["a.name as name_a", "b.name as name_b"])
        .toArray();

      expect(rows).toEqual([
        { name_a: "Alice", name_b: "Bob" },
        { name_a: "Charlie", name_b: "Diana" },
      ]);
    });

    it("supports unaliased from(sub).join('orders', ...) with multiple connecting predicates", async () => {
      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .limit(10)
        .select(["id", "name", "dept"]);

      const rows = await db
        .from(sub)
        .join("orders", "id", "=", "orders.emp_id")
        .where("orders.dept", "=", col("dept"))
        .where("orders.status", "=", "completed")
        .orderBy("orders.id", "asc")
        .select(["name", "orders.id as order_id"])
        .toArray();

      expect(rows).toEqual([
        { name: "Bob", order_id: 101 },
        { name: "Bob", order_id: 102 },
        { name: "Charlie", order_id: 103 },
        { name: "Diana", order_id: 105 },
      ]);
    });

    it("preserves orWhere and whereNot filters on hybrid joins (lossless partitioning)", async () => {
      const deptStats = db
        .from("employees")
        .where("active", "=", 1)
        .groupBy("dept")
        .select(["dept", "count(*) as cnt"]);

      const orRows = await db
        .from("orders")
        .join(deptStats.as("ds"), "orders.dept", "=", "ds.dept")
        .where((q) => {
          q.where("orders.amount", "=", 500).orWhere("orders.amount", "=", 2000);
        })
        .orderBy("orders.id", "asc")
        .select(["orders.id as id", "orders.amount as amount", "ds.cnt as cnt"])
        .toArray();
      expect(orRows).toEqual([
        { id: 101, amount: 500, cnt: 2 },
        { id: 103, amount: 2000, cnt: 2 },
      ]);

      const notRows = await db
        .from("orders")
        .join(deptStats.as("ds"), "orders.dept", "=", "ds.dept")
        .whereNot("orders.status", "=", "completed")
        .select(["orders.id as id", "orders.status as status", "ds.cnt as cnt"])
        .toArray();
      expect(notRows).toEqual([{ id: 104, status: "pending", cnt: 2 }]);
    });
  });

  describe("8. Streaming aggregation, BigInt, Uint8Array, and batched UDFs", () => {
    it("supports wrapped global aggregate, GROUP BY expression, HAVING on SELECT aliases, and aggregate RHS", async () => {
      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .limit(10)
        .select(["id", "dept", "salary"]);

      const wrappedGlobal = await db
        .from(sub)
        .select(["round(avg(salary)) as avg_sal"])
        .toArray();
      expect(wrappedGlobal).toEqual([{ avg_sal: 87500 }]);

      const exprGroupAndHaving = await db
        .from(sub.as("s"))
        .groupBy("lower(s.dept)")
        .select(["lower(s.dept) as d", "avg(s.salary) as avg_sal", "max(s.salary) as max_sal", "min(s.salary) as min_sal"])
        .having("avg_sal", ">", 80000)
        .having("d", "=", "eng")
        .having("max_sal", ">", col("min_sal"))
        .toArray();
      expect(exprGroupAndHaving).toEqual([
        { d: "eng", avg_sal: 105000, max_sal: 120000, min_sal: 90000 },
      ]);
    });

    it("preserves exact BigInt (> 2^53) precision for SUM/MIN/MAX and Uint8Array ordering", async () => {
      await db.createTable("big_vals", [
        { name: "id", type: DataType.INT32, primaryKey: true },
        { name: "grp", type: DataType.TEXT },
        { name: "val", type: DataType.INT64 },
        { name: "raw", type: DataType.BLOB },
      ]);
      const base = 9007199254740993n; // 2^53 + 1
      await db.insertMany("big_vals", [
        { id: 1, grp: "a", val: base, raw: new Uint8Array([1, 2, 10]) },
        { id: 2, grp: "a", val: base + 2n, raw: new Uint8Array([1, 2, 2]) },
        { id: 3, grp: "a", val: base + 1n, raw: new Uint8Array([1, 3, 0]) },
      ]);

      const sub = db
        .from("big_vals")
        .limit(10)
        .select(["id", "grp", "val", "raw"]);

      const aggRows = await db
        .from(sub)
        .groupBy("grp")
        .select(["grp", "sum(val) as total", "min(val) as mn", "max(val) as mx"])
        .toArray();
      expect(aggRows).toEqual([
        { grp: "a", total: base * 3n + 3n, mn: base, mx: base + 2n },
      ]);

      const blobRows = await db
        .from(sub)
        .orderBy("raw", "asc")
        .select(["id"])
        .toArray();
      expect(blobRows.map((r) => r.id)).toEqual([2, 1, 3]);
    });

    it("handles global aggregate on empty input with HAVING, LIMIT 0, and OFFSET 1", async () => {
      const empty = db
        .from("employees")
        .where("salary", ">", 999999)
        .limit(5)
        .select(["id", "salary"]);

      expect(
        await db.from(empty).select(["count(*) as cnt"]).having("count(*)", ">", 0).toArray(),
      ).toEqual([]);
      expect(
        await db.from(empty).select(["count(*) as cnt"]).limit(0).toArray(),
      ).toEqual([]);
      expect(
        await db.from(empty).select(["count(*) as cnt"]).offset(1).toArray(),
      ).toEqual([]);
    });

    it("supports batched-only UDF inside streaming aggregation", async () => {
      db.registerBatchedFunction(
        "bonus_calc",
        (argsBatch) => argsBatch.map(([s]) => Number(s) * 0.1),
        { returnType: DataType.FLOAT64 },
      );

      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .limit(10)
        .select(["id", "dept", "salary"]);

      const rows = await db
        .from(sub)
        .groupBy("dept")
        .select(["dept", "sum(bonus_calc(salary)) as total_bonus"])
        .orderBy("dept", "asc")
        .toArray();
      expect(rows).toEqual([
        { dept: "Eng", total_bonus: 21000 },
        { dept: "Sales", total_bonus: 14000 },
      ]);
    });
  });

  describe("9. Top-K heap, limit/offset edges, and batched WHERE + ORDER BY", () => {
    it("handles Top-K heap (50+ rows) with tie-breaking stability, limit(0), and offset >= length", async () => {
      await db.createTable("many_items", [
        { name: "id", type: DataType.INT32, primaryKey: true },
        { name: "score", type: DataType.INT32 },
      ]);
      const items = Array.from({ length: 60 }, (_, i) => ({
        id: i + 1,
        score: Math.floor(i / 5), // 5 ties per score bucket
      }));
      await db.insertMany("many_items", items);

      const sub = db
        .from("many_items")
        .orderBy("id", "asc")
        .limit(60)
        .select(["id", "score"]);

      const topK = await db
        .from(sub)
        .orderBy("score", "desc")
        .orderBy("id", "asc")
        .offset(2)
        .limit(4)
        .toArray();
      // Top score bucket is 11 (ids 56..60); offset 2 -> 58, 59, 60, then bucket 10 starts at 51
      expect(topK).toEqual([
        { id: 58, score: 11 },
        { id: 59, score: 11 },
        { id: 60, score: 11 },
        { id: 51, score: 10 },
      ]);

      expect(await db.from(sub).orderBy("score", "desc").limit(0).toArray()).toEqual([]);
      expect(await db.from(sub).orderBy("score", "desc").offset(100).limit(5).toArray()).toEqual([]);
    });

    it("supports batched WHERE UDF + ORDER BY + LIMIT/OFFSET on derived tables", async () => {
      db.registerBatchedFunction(
        "is_high",
        (argsBatch) => argsBatch.map(([s]) => (Number(s) >= 80000 ? 1 : 0)),
        { returnType: DataType.INT32 },
      );

      const sub = db
        .from("employees")
        .where("active", "=", 1)
        .limit(10)
        .select(["id", "name", "salary"]);

      const rows = await db
        .from(sub)
        .where("is_high(salary)", "=", 1)
        .orderBy("salary", "desc")
        .offset(1)
        .limit(2)
        .select(["name", "salary"])
        .toArray();

      expect(rows).toEqual([
        { name: "Bob", salary: 90000 },
        { name: "Charlie", salary: 80000 },
      ]);
    });
  });

  describe("10. Advanced correlated subqueries & live() reactivity", () => {
    it("does not falsely correlate outer table when 2-level nested inner correlates only with middle", async () => {
      const innerCorrelatedWithMiddle = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("orders.status", "=", "completed");

      const middleWithInner = db
        .from("employees")
        .whereExists(innerCorrelatedWithMiddle)
        .select("id");

      // outer table is orgs; middle correlates only with inner, NOT orgs!
      const rows = await db
        .from("orgs")
        .whereExists(middleWithInner)
        .orderBy("id", "asc")
        .select(["id", "org_name"])
        .toArray();

      expect(rows).toEqual([
        { id: 1, org_name: "Core" },
        { id: 2, org_name: "Growth" },
      ]);
    });

    it("supports mixed inner+outer RHS expression inside correlated subquery", async () => {
      const matched = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("orders.amount", "=", col("orders.paid").add(col("employees.id")));

      const rows = await db
        .from("employees")
        .whereExists(matched)
        .select(["id", "name"])
        .toArray();

      // Order 102 (emp 2): amount 1500, paid 1000, 1000+2 != 1500 -> insert a matching row
      expect(rows).toEqual([]);
      await db.insert("orders", {
        id: 106,
        emp_id: 2,
        dept: "Eng",
        amount: 502,
        paid: 500,
        status: "completed",
        note: "exact",
      });
      const rowsAfter = await db
        .from("employees")
        .whereExists(matched)
        .select(["id", "name"])
        .toArray();
      expect(rowsAfter).toEqual([{ id: 2, name: "Bob" }]);
    });

    it("supports correlated LHS in whereIn and correlated scalar subquery RHS", async () => {
      const deptOrders = db
        .from("orders")
        .where("orders.dept", "=", col("employees.dept"))
        .select("emp_id");

      const inRows = await db
        .from("employees")
        .where("active", "=", 1)
        .whereIn("employees.id", deptOrders)
        .orderBy("id", "asc")
        .select(["id", "name"])
        .toArray();
      expect(inRows.map((r) => r.id)).toEqual([2, 3, 4]);

      const maxOrderForDept = db
        .from("orders")
        .where("orders.dept", "=", col("employees.dept"))
        .select("max(amount)");

      const cmpRows = await db
        .from("employees")
        .where("active", "=", 1)
        .where("employees.salary", ">", maxOrderForDept)
        .orderBy("id", "asc")
        .select(["id"])
        .toArray();
      expect(cmpRows.map((r) => r.id)).toEqual([1, 2, 3, 4]);
    });

    it("preserves SQL 3VL for whereNot on correlated predicates with NULL values", async () => {
      const hasNotEqualNote = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .whereNot("employees.dept", "=", "Sales");

      const rows = await db
        .from("employees")
        .whereExists(hasNotEqualNote)
        .orderBy("id", "asc")
        .select(["id", "dept"])
        .toArray();
      expect(rows).toEqual([{ id: 2, dept: "Eng" }]);

      // When note is NULL, NOT(note = 'ok') is UNKNOWN (not TRUE)
      const nullSafeNot = db
        .from("employees")
        .where("employees.id", "=", col("orders.emp_id"))
        .whereNot("orders.note", "=", "ok");

      const orderRows = await db
        .from("orders")
        .whereExists(nullSafeNot)
        .orderBy("id", "asc")
        .select(["id", "note"])
        .toArray();
      // Only order 103 has note = 'vip' (NOT 'ok' -> TRUE); NULL notes evaluate to UNKNOWN -> excluded
      expect(orderRows).toEqual([{ id: 103, note: "vip" }]);
    });

    it("does not misclassify self-correlation with expression LHS as correlated", async () => {
      const sub = db
        .from("orders")
        .where(col("paid").mul(2), ">=", col("amount"))
        .select("emp_id");

      const rows = await db
        .from("employees")
        .whereIn("id", sub)
        .orderBy("id", "asc")
        .select(["id", "name"])
        .toArray();
      // 101: 1000>=500 (emp 2), 102: 2000>=1500 (emp 2), 103: 4000>=2000 (emp 3), 105: 1400>=700 (emp 4)
      expect(rows.map((r) => r.id)).toEqual([2, 3, 4]);
    });

    it("supports correlated SELECT expression referencing outer column and correlated WHERE + JOIN", async () => {
      const diffExpr = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .select("sum(orders.amount) - employees.salary")
        .as("diff");

      const rows = await db
        .from("employees")
        .where("id", "=", 2)
        .select(["id", diffExpr])
        .toArray();
      expect(rows).toEqual([{ id: 2, diff: 2000 - 90000 }]);

      await db.createTable("dept_info", [
        { name: "dept", type: DataType.TEXT, primaryKey: true },
        { name: "location", type: DataType.TEXT },
      ]);
      await db.insertMany("dept_info", [
        { dept: "Eng", location: "HQ" },
        { dept: "Sales", location: "West" },
      ]);

      const bigOrder = db
        .from("orders")
        .where("orders.emp_id", "=", col("employees.id"))
        .where("orders.amount * 2", ">=", 3000);

      const joinRows = await db
        .from("employees")
        .join("dept_info", "employees.dept", "=", "dept_info.dept")
        .whereExists(bigOrder)
        .orderBy("employees.id", "asc")
        .select(["employees.name as name", "dept_info.location as location"])
        .toArray();
      expect(joinRows).toEqual([
        { name: "Bob", location: "HQ" },
        { name: "Charlie", location: "West" },
      ]);
    });

    it("updates live() subscribers when underlying table changes in a hybrid join", async () => {
      const deptStats = db
        .from("employees")
        .groupBy("dept")
        .select(["dept", "count(*) as cnt"]);

      const query = db
        .from("orders")
        .join(deptStats.as("ds"), "orders.dept", "=", "ds.dept")
        .where("orders.status", "=", "completed")
        .orderBy("orders.id", "asc")
        .select(["orders.id as id", "ds.cnt as cnt"]);

      const snapshots: Array<Array<{ id: number; cnt: number }>> = [];
      const sub = query.live((rows) => {
        snapshots.push(rows as Array<{ id: number; cnt: number }>);
      });

      await new Promise((r) => setTimeout(r, 30));
      const before = snapshots[snapshots.length - 1];
      expect(before.some((r) => r.id === 101 && r.cnt === 2)).toBe(true);

      await db.insert("employees", {
        id: 6,
        name: "Frank",
        dept: "Eng",
        salary: 100000,
        active: 1,
        org_id: 1n,
      });

      await new Promise((r) => setTimeout(r, 50));
      const after = snapshots[snapshots.length - 1];
      expect(after.some((r) => r.id === 101 && r.cnt === 3)).toBe(true);

      sub.destroy();
    });
  });
});
