import { describe, it, expect } from "vitest";
import {
  WebDB,
  DataType,
  ColumnFlag,
  OpCode,
  col,
  fn,
  QueryArenaExhaustedError,
} from "../src/index.js";
import { MemoryStorage } from "../src/host/storage/memory.js";
import { createSearchIndex } from "../src/search/index.js";
import {
  page_deserialize_row,
  page_get_type,
  page_get_cell_count,
  page_get_cell_offset,
  page_extract_overflow_descriptors,
  vm_step,
} from "../src/core/index.js";
import { createVmContext, resetVmContext } from "../src/shared/index.js";
import {
  PAGE_SIZE,
  PAGE_TYPE_LEAF_DATA,
  PAGE_TYPE_OVERFLOW,
  PAGE_HEADER_OFFSET_CHECKSUM,
  PAGE_HEADER_OFFSET_NEXT_PAGE_ID,
  VM_CONTEXT_OFFSET,
  ARENA_REF_LEN_FLAG,
  ROW_FLAG_ACTIVE,
  ROW_FLAG_HAS_ARENA_REF,
} from "../src/constants.js";
import { computePageChecksum } from "../src/host/storage/crc32.js";
import { testEngine } from "./helpers/test_engine.js";

function makeText(seed: string, length: number): string {
  return seed.repeat(Math.ceil(length / seed.length)).slice(0, length);
}

function makeBlob(length: number, salt = 0): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (i * 31 + salt) & 0xff;
  }
  return out;
}

describe("P0 Overflowed TEXT/BLOB in Projected Queries & SearchIndex", () => {
  it("1. Report repro matrix: select(...) and SearchIndex.search() succeed across all size thresholds (500 B .. 120 KB)", async () => {
    const sizes = [500, 3700, 3800, 4000, 6000, 32768, 45000, 65536, 70000, 120000];

    for (const bodyLen of sizes) {
      const db = await WebDB.open({
        name: `repro_${bodyLen}`,
        engine: testEngine(),
        storage: new MemoryStorage(),
        crossTabSync: false,
      });

      await db.createTable("docs", [
        { name: "id", type: "INT32", primaryKey: true },
        { name: "title", type: "TEXT" },
        { name: "body", type: "TEXT" },
      ]);

      const body = makeText("hello world ", bodyLen);
      await db.insert("docs", {
        id: 1,
        title: "short title",
        body,
      });

      const projected = await db
        .from("docs")
        .select(["id", "title", "body"])
        .toArray();
      expect(projected, `select() for bodyLen=${bodyLen}`).toHaveLength(1);
      expect(projected[0].id).toBe(1);
      expect(projected[0].title).toBe("short title");
      expect(projected[0].body).toBe(body);

      const idx = createSearchIndex(db, {
        table: "docs",
        fields: [
          { name: "title", weight: 10, highlight: true },
          { name: "body", weight: 1, snippet: { size: 60 } },
        ],
      });

      const resTitle = await idx.search("short");
      expect(resTitle.total, `search('short') for bodyLen=${bodyLen}`).toBe(1);
      expect(resTitle.hits[0].row.body).toBe(body);
      expect(resTitle.hits[0].highlights.title).toContain("<mark>short</mark>");

      const resBody = await idx.search("hello");
      expect(resBody.total, `search('hello') for bodyLen=${bodyLen}`).toBe(1);
      expect(resBody.hits[0].row.id).toBe(1);
      expect(resBody.hits[0].snippets.body).toContain("<mark>hello</mark>");

      await db.close();
    }
  });

  it("2. Multi-column overflow (TEXT + Arabic UTF-8 TEXT + BLOB) preserves byte-for-byte integrity and isolates BLOB copies", async () => {
    const db = await WebDB.open({
      name: "multi_overflow_row",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });

    await db.createTable("entries", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
      { name: "body_clean", type: "TEXT" },
      { name: "attachment", type: "BLOB" },
    ]);

    const body = makeText("Multilingual entry body content with data. ", 50_000);
    const arabicBody = makeText("السلام عليكم ورحمة الله وبركاته ", 58_500);
    const blob = makeBlob(120_000, 7);

    await db.insertMany("entries", [
      { id: 1, title: "Entry 1", body, body_clean: arabicBody, attachment: blob },
      { id: 2, title: "Entry 2", body: makeText("Second row ", 40_000), body_clean: "plain", attachment: makeBlob(45_000, 19) },
    ]);

    const rows = await db
      .from("entries")
      .select(["id", "title", "body", "body_clean", "attachment"])
      .orderBy("id", "asc")
      .toArray();

    expect(rows).toHaveLength(2);
    expect(rows[0].body).toBe(body);
    expect(rows[0].body_clean).toBe(arabicBody);
    expect(rows[0].attachment).toEqual(blob);

    // Mutate returned BLOB and confirm subsequent query isn't aliased to arena/buffer memory
    const returnedBlob = rows[0].attachment as Uint8Array;
    returnedBlob[0] ^= 0xff;
    const rows2 = await db
      .from("entries")
      .select(["id", "attachment"])
      .where("id", "=", 1)
      .toArray();
    expect((rows2[0].attachment as Uint8Array)[0]).toBe(blob[0]);

    // Also verify computed BLOB/TEXT via scalar UDF returning large BLOB (> MAX_ROW_SIZE -> ARENA_REF)
    db.registerFunction("echo_blob", {
      call: (b: Uint8Array) => b,
      returnType: DataType.BLOB,
    });
    const udfBlobRows = await db
      .from("entries")
      .select(["id", fn("echo_blob", col("attachment")).as("copied_blob")])
      .orderBy("id", "asc")
      .toArray();
    expect(udfBlobRows).toHaveLength(2);
    expect(udfBlobRows[0].copied_blob).toEqual(blob);
    (udfBlobRows[0].copied_blob as Uint8Array)[0] ^= 0xff;
    expect(blob[0]).toBe(7); // original unchanged

    await db.close();
  });

  it("3. Cold snapshot exportBinary() -> initialData with >1,024 pages and 99 KB row works with select() and SearchIndex", async () => {
    const db = await WebDB.open({
      name: "snapshot_build",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    const rowsToInsert = [];
    for (let i = 1; i <= 260; i++) {
      const len = i === 130 ? 99_000 : 16_500;
      const needle = i === 130 ? "UNIQUE_GIANT_NEEDLE " : `doc_token_${i} `;
      rowsToInsert.push({
        id: i,
        title: `Title ${i}`,
        body: needle + makeText(`payload_${i}_data `, len - needle.length),
      });
    }
    await db.insertMany("docs", rowsToInsert);

    const snapshot = await db.exportBinary();
    // 260 * 16.5KB ~= 4.3MB -> well over 1,024 x 4KB pages
    expect(snapshot.byteLength).toBeGreaterThan(1024 * 4096);
    await db.close();

    const dbCold = await WebDB.open({
      name: "snapshot_cold",
      engine: testEngine(),
      storage: new MemoryStorage(),
      initialData: snapshot,
      crossTabSync: false,
    });

    const giant = await dbCold
      .from("docs")
      .select(["id", "title", "body"])
      .where("id", "=", 130)
      .toArray();
    expect(giant).toHaveLength(1);
    expect((giant[0].body as string).length).toBe(99_000);
    expect((giant[0].body as string).startsWith("UNIQUE_GIANT_NEEDLE")).toBe(true);

    const idx = createSearchIndex(dbCold, {
      table: "docs",
      fields: [
        { name: "title", weight: 10 },
        { name: "body", weight: 1 },
      ],
    });
    const res = await idx.search("UNIQUE_GIANT_NEEDLE");
    expect(res.total).toBe(1);
    expect(res.hits[0].id).toBe(130);
    expect((res.hits[0].row.body as string).length).toBe(99_000);

    await dbCold.close();
  });

  it("4. Single overflow chain longer than buffer pool slots streams cleanly across evictions", async () => {
    // 16 slots = 64 KB buffer pool; 200 KB body = ~50 overflow pages (> 3x pool slots)
    const db = await WebDB.open({
      name: "tiny_pool_long_chain",
      engine: testEngine(),
      storage: new MemoryStorage(),
      slotCount: 16,
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "body", type: "TEXT" },
    ]);

    const prefix = makeText("alpha ", 100_000);
    const suffix = makeText("omega ", 100_000);
    const longBody = `${prefix}MIDDLE_NEEDLE_HERE${suffix}`;
    await db.insertMany("docs", [
      { id: 1, body: makeText("other ", 180_000) },
      { id: 2, body: longBody },
    ]);

    const matched = await db
      .from("docs")
      .select(["id", "body"])
      .where("body", "LIKE", "%MIDDLE_NEEDLE_HERE%")
      .toArray();
    expect(matched).toHaveLength(1);
    expect(matched[0].id).toBe(2);
    expect(matched[0].body).toBe(longBody);

    const upperRows = await db
      .from("docs")
      .select(["id", "upper(body) as ubody"])
      .where("id", "=", 2)
      .toArray();
    expect(upperRows).toHaveLength(1);
    expect((upperRows[0].ubody as string).length).toBe(longBody.length);
    expect((upperRows[0].ubody as string).includes("MIDDLE_NEEDLE_HERE")).toBe(true);
    expect((upperRows[0].ubody as string).startsWith("ALPHA ")).toBe(true);

    await db.close();
  });

  it("5. Computed large projections (UPPER, LOWER, CONCAT, scalar UDF) and mixed OVERFLOW + ARENA_REF in same SELECT", async () => {
    const db = await WebDB.open({
      name: "computed_and_mixed",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    db.registerFunction("repeat_tag", {
      call: (tag: string, count: number) => tag.repeat(count),
      returnType: DataType.TEXT,
    });

    const body1 = makeText("Mixed Case Text ", 48_000);
    await db.insert("docs", { id: 1, title: "DocOne", body: body1 });

    // Mixed: unmodified overflow `body` (OVERFLOW flag) + computed `upper(body)` (ARENA_REF flag)
    // + `concat` + scalar UDF returning 10KB & 80KB strings
    const rows = await db
      .from("docs")
      .select([
        "id",
        "body",
        "upper(body) as u_body",
        "lower(body) as l_body",
        "concat(title, ': ', body) as prefixed",
        fn("repeat_tag", col("title"), 1700).as("udf_10k"),
        fn("repeat_tag", col("title"), 13500).as("udf_80k"),
      ])
      .toArray();

    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe(body1);
    expect(rows[0].u_body).toBe(body1.toUpperCase());
    expect(rows[0].l_body).toBe(body1.toLowerCase());
    expect(rows[0].prefixed).toBe(`DocOne: ${body1}`);
    expect(rows[0].udf_10k).toBe("DocOne".repeat(1700));
    expect(rows[0].udf_80k).toBe("DocOne".repeat(13500));

    await db.close();
  });

  it("6. Arena reclamation under tight maxQueryMemory (2 MB) across >6 MB scan, BUFFER_FULL drains, IN-lists, ORDER BY, and GROUP BY", async () => {
    const db = await WebDB.open({
      name: "arena_reclaim_2mb",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 2 * 1024 * 1024,
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "category", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    // 140 rows * 50 KB = 7.0 MB > 2 MB maxQueryMemory
    const batch = [];
    for (let i = 1; i <= 140; i++) {
      const cat = i % 2 === 0 ? "even" : "odd";
      const marker = i % 20 === 0 ? "TARGET_MATCH " : "FILLER_DATA ";
      batch.push({
        id: i,
        category: cat,
        body: marker + makeText(`row_${i}_`, 50_000 - marker.length),
      });
    }
    await db.insertMany("docs", batch);

    // 6a. Scan > 6 MB with WHERE LIKE (tests per-row scratch reset)
    const liked = await db
      .from("docs")
      .select(["id", "body"])
      .where("body", "LIKE", "TARGET_MATCH%")
      .orderBy("id", "asc")
      .toArray();
    expect(liked.map((r) => r.id)).toEqual([20, 40, 60, 80, 100, 120, 140]);
    expect((liked[0].body as string).length).toBe(50_000);

    // 6b. Compute UPPER(body) across > 6 MB (tests BUFFER_FULL drain + persistent arena floor reset)
    // Pick 60 rows = 3.0 MB > 2 MB arena
    const upperBatch = await db
      .from("docs")
      .select(["id", "upper(body) as ubody"])
      .where("id", "<=", 60)
      .toArray();
    expect(upperBatch).toHaveLength(60);
    expect((upperBatch[0].ubody as string).length).toBe(50_000);

    // 6c. multi_point IN-list preserving inSets floor
    const inIds = Array.from({ length: 50 }, (_, idx) => idx * 2 + 2);
    const inRows = await db
      .from("docs")
      .select(["id", "upper(body) as ubody"])
      .whereIn("id", inIds)
      .toArray();
    expect(inRows).toHaveLength(50);

    // 6d. WHERE LIKE + ORDER BY id DESC (scratch reset while sorter is open)
    const ordered = await db
      .from("docs")
      .select(["id", "category", "body"])
      .where("body", "LIKE", "TARGET_MATCH%")
      .orderBy("id", "desc")
      .toArray();
    expect(ordered.map((r) => r.id)).toEqual([140, 120, 100, 80, 60, 40, 20]);

    // 6e. GROUP BY category + COUNT(body) (verifies VM_CTX_CURRENT_BUCKET_OFF intact & COUNT doesn't crash)
    const grouped = await db
      .from("docs")
      .select(["category", "count(body) as cnt"])
      .groupBy("category")
      .orderBy("category", "asc")
      .toArray();
    expect(grouped).toEqual([
      { category: "even", cnt: 70 },
      { category: "odd", cnt: 70 },
    ]);

    await db.close();
  });

  it("7. JOINs (including non-unique indexed join), COALESCE, IS NULL, ORDER BY overflow col, and 3VL NULL guard", async () => {
    const db = await WebDB.open({
      name: "join_coalesce_3vl",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 2 * 1024 * 1024,
      crossTabSync: false,
    });

    await db.createTable("authors", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "ext_id", type: "UUID", notNull: true },
      { name: "bio", type: "TEXT" },
    ]);
    await db.createTable("posts", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "author_id", type: "INT32", notNull: true },
      { name: "author_ext", type: "UUID", notNull: true },
      { name: "content", type: "TEXT" },
    ]);
    await db.createIndex("posts", "author_ext", { name: "idx_posts_author_ext" });

    const uuid1 = "11111111-1111-4111-8111-111111111111";
    const uuid2 = "22222222-2222-4222-8222-222222222222";
    const longBio = makeText("Author bio text ", 25_000);

    await db.insertMany("authors", [
      { id: 1, ext_id: uuid1, bio: longBio },
      { id: 2, ext_id: uuid2, bio: null },
    ]);

    // 100 posts * 25 KB = 2.5 MB (> 2 MB arena) for author 1 -> tests non-unique indexed join scratch retention of regJoinLeft (UUID)
    const postsBatch = [];
    for (let i = 1; i <= 100; i++) {
      postsBatch.push({
        id: i,
        author_id: 1,
        author_ext: uuid1,
        content: i === 50 ? makeText("MATCH_POST ", 25_000) : makeText("normal_post ", 25_000),
      });
    }
    postsBatch.push({
      id: 101,
      author_id: 2,
      author_ext: uuid2,
      content: null,
    });
    await db.insertMany("posts", postsBatch);

    // Non-unique indexed join over UUID with overflowed WHERE + overflowed projected columns
    const joinRows = await db
      .from("authors")
      .innerJoin("posts", "authors.ext_id", "=", "posts.author_ext")
      .select([
        "authors.id as aid",
        "authors.bio as bio",
        "posts.id as pid",
        "posts.content as content",
      ])
      .where("posts.content", "LIKE", "MATCH_POST%")
      .toArray();
    expect(joinRows).toHaveLength(1);
    expect(joinRows[0].aid).toBe(1);
    expect(joinRows[0].pid).toBe(50);
    expect(joinRows[0].bio).toBe(longBio);
    expect((joinRows[0].content as string).startsWith("MATCH_POST")).toBe(true);

    // COALESCE, IS NULL / IS NOT NULL on overflow column
    const coalRows = await db
      .from("authors")
      .select(["id", "coalesce(bio, 'fallback') as bio_or_fb"])
      .orderBy("id", "asc")
      .toArray();
    expect(coalRows).toEqual([
      { id: 1, bio_or_fb: longBio },
      { id: 2, bio_or_fb: "fallback" },
    ]);

    const nullBios = await db
      .from("authors")
      .select(["id"])
      .whereNull("bio")
      .toArray();
    expect(nullBios.map((r) => r.id)).toEqual([2]);

    const nonNullBios = await db
      .from("authors")
      .select(["id", "bio"])
      .whereNotNull("bio")
      .toArray();
    expect(nonNullBios).toHaveLength(1);
    expect(nonNullBios[0].bio).toBe(longBio);

    // 3VL NULL comparison guard (= NULL returns 0 rows cleanly)
    const eqNull = await db
      .from("authors")
      .select(["id", "bio"])
      .where("bio", "=", null)
      .toArray();
    expect(eqNull).toHaveLength(0);

    // ORDER BY overflowed TEXT column
    await db.insert("authors", { id: 3, ext_id: "33333333-3333-4333-8333-333333333333", bio: makeText("AAA ", 15_000) });
    const sortedByBio = await db
      .from("authors")
      .select(["id", "bio"])
      .whereNotNull("bio")
      .orderBy("bio", "asc")
      .toArray();
    expect(sortedByBio.map((r) => r.id)).toEqual([3, 1]);

    await db.close();
  });

  it("8. Security guard: page_deserialize_row rejects ARENA_REF descriptors unless allowArenaRef=true", () => {
    const columns = [
      { name: "id", type: DataType.INT32, flags: ColumnFlag.PRIMARY_KEY, colOffset: 0 },
      { name: "body", type: DataType.TEXT, flags: ColumnFlag.NONE, colOffset: 0 },
    ];
    // Craft a synthetic 24-byte row with ROW_FLAG_ACTIVE | ROW_FLAG_HAS_ARENA_REF
    // and an ARENA_REF_LEN_FLAG | 8 descriptor pointing to bogus offset 9999
    const buf = new ArrayBuffer(64);
    const view = new DataView(buf);
    const nullBitmapBytes = 1;
    const headerAndTables = 3 + nullBitmapBytes + 4 + 4; // 12
    const rowLen = headerAndTables + 8; // 20
    view.setUint8(0, ROW_FLAG_ACTIVE | ROW_FLAG_HAS_ARENA_REF);
    view.setUint16(1, rowLen, true);
    view.setUint8(3, 0); // null bitmap
    view.setInt32(4, 42, true); // id = 42
    view.setUint16(8, headerAndTables, true); // rel_offset = 12
    view.setUint16(10, ARENA_REF_LEN_FLAG | 8, true);
    view.setUint32(12, 9999, true); // out-of-bounds fake dataOff
    view.setUint32(16, 100, true); // dataLen

    // Default allowArenaRef=false treats ARENA_REF_LEN_FLAG as an invalid inline length (16392 > rowLen) -> null
    const rejected = page_deserialize_row(columns, view, 0);
    expect(rejected).toBeNull();
  });

  it("9. Security guard: tampered snapshot with ROW_FLAG_HAS_ARENA_REF on-disk cannot read linear memory via SELECT * or ORDER BY", async () => {
    const db = await WebDB.open({
      name: "tampered_arena_ref_snap",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });
    await db.createTable("secrets", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "secret", type: "TEXT" },
    ]);
    await db.insert("secrets", { id: 1, secret: "0123456789ABCDEF" });
    const snap = await db.exportBinary();
    await db.close();

    // Locate the leaf data page holding row id=1 and rewrite it to carry ROW_FLAG_HAS_ARENA_REF
    // pointing to VM_CONTEXT_OFFSET (below transientArenaOffset).
    const totalPages = snap.byteLength / PAGE_SIZE;
    let patched = false;
    for (let p = 2; p <= totalPages; p++) {
      const pageOff = (p - 1) * PAGE_SIZE;
      const pv = new DataView(snap.buffer, snap.byteOffset + pageOff, PAGE_SIZE);
      if (page_get_type(pv, 0) === PAGE_TYPE_LEAF_DATA && page_get_cell_count(pv, 0) > 0) {
        const cellOff = page_get_cell_offset(pv, 0, 0);
        // Layout: [flags(1), rowLen(2), nullBitmap(1), id(4), varEntry(4), payload...]
        const varEntryOff = cellOff + 8;
        const relOff = pv.getUint16(varEntryOff, true);
        pv.setUint8(cellOff, ROW_FLAG_ACTIVE | ROW_FLAG_HAS_ARENA_REF);
        pv.setUint16(varEntryOff + 2, ARENA_REF_LEN_FLAG | 8, true);
        pv.setUint32(cellOff + relOff, VM_CONTEXT_OFFSET, true);
        pv.setUint32(cellOff + relOff + 4, 16, true);
        const pageSlice = new Uint8Array(snap.buffer, snap.byteOffset + pageOff, PAGE_SIZE);
        pv.setUint32(PAGE_HEADER_OFFSET_CHECKSUM, computePageChecksum(pageSlice), true);
        patched = true;
        break;
      }
    }
    expect(patched).toBe(true);

    const dbTampered = await WebDB.open({
      name: "tampered_arena_ref_open",
      engine: testEngine(),
      storage: new MemoryStorage(),
      initialData: snap,
      crossTabSync: false,
    });

    // Neither OP_EMIT_ROW (SELECT *) nor OP_SORTER_NEXT (ORDER BY) may honor on-disk ROW_FLAG_HAS_ARENA_REF
    const rowsSelectStar = await dbTampered.from("secrets").toArray();
    expect(rowsSelectStar).toHaveLength(0);

    const rowsOrderBy = await dbTampered.from("secrets").orderBy("id", "desc").toArray();
    expect(rowsOrderBy).toHaveLength(0);

    await dbTampered.close();
  });

  it("10. BUFFER_FULL drain under tiny buffer pool (slotCount=16) preserves active cursor pages and inline+overflow data", async () => {
    const db = await WebDB.open({
      name: "tiny_pool_buffer_full",
      engine: testEngine(),
      storage: new MemoryStorage(),
      slotCount: 16,
      maxQueryMemory: 512 * 1024,
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    const batch = [];
    for (let i = 1; i <= 40; i++) {
      batch.push({
        id: i,
        title: `title_${i}`,
        body: makeText(`row_${i}_content_`, 20_000),
      });
    }
    await db.insertMany("docs", batch);

    const rows = await db
      .from("docs")
      .select(["id", "title", "body", "upper(body) as ubody"])
      .orderBy("id", "asc")
      .toArray();

    expect(rows).toHaveLength(40);
    for (let i = 0; i < 40; i++) {
      const id = i + 1;
      const expectedBody = makeText(`row_${id}_content_`, 20_000);
      expect(rows[i].id).toBe(id);
      expect(rows[i].title).toBe(`title_${id}`);
      expect(rows[i].body).toBe(expectedBody);
      expect(rows[i].ubody).toBe(expectedBody.toUpperCase());
    }

    await db.close();
  });

  it("11. OP_CALL_UDF OOM triggers BUFFER_FULL drain/retry, and genuine single-row OOM throws QueryArenaExhaustedError cleanly", async () => {
    const db = await WebDB.open({
      name: "udf_oom_and_genuine_exhaust",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 1024 * 1024,
      crossTabSync: false,
    });

    await db.createTable("items", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "tag", type: "TEXT" },
    ]);

    const items = [];
    for (let i = 1; i <= 40; i++) {
      items.push({ id: i, tag: `T${i}_` });
    }
    await db.insertMany("items", items);

    db.registerFunction("expand_40k", {
      call: (t: string) => makeText(t, 40_000),
      returnType: DataType.TEXT,
    });

    // 40 * 40KB = 1.6 MB > 1 MB maxQueryMemory -> forces UDF return scratch / ARENA_REF BUFFER_FULL drain + rewind + retry
    const expanded = await db
      .from("items")
      .select(["id", fn("expand_40k", col("tag")).as("big")])
      .orderBy("id", "asc")
      .toArray();
    expect(expanded).toHaveLength(40);
    for (let i = 0; i < 40; i++) {
      expect(expanded[i].id).toBe(i + 1);
      expect(expanded[i].big).toBe(makeText(`T${i + 1}_`, 40_000));
    }

    await db.close();

    // Genuine single-row OOM with resultCount === 0 must throw QueryArenaExhaustedError and allow recovery
    const tightDb = await WebDB.open({
      name: "genuine_single_row_oom",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 256 * 1024,
      crossTabSync: false,
    });
    await tightDb.createTable("big", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "body", type: "TEXT" },
    ]);
    await tightDb.insert("big", { id: 1, body: makeText("abc ", 200_000) });

    // upper(body) needs ~200KB scratch (overflow) + ~200KB scratch (upper) > 256KB
    await expect(
      tightDb.from("big").select(["id", "upper(body) as u"]).toArray(),
    ).rejects.toThrow(QueryArenaExhaustedError);

    // Subsequent valid query recovers cleanly
    const ok = await tightDb.from("big").select(["id", "body"]).toArray();
    expect(ok).toHaveLength(1);
    expect((ok[0].body as string).length).toBe(200_000);

    await tightDb.close();
  });

  it("12. Multi-column ARENA_REF partial-allocation rollback on BUFFER_FULL and greedy inline boundary", async () => {
    const db = await WebDB.open({
      name: "multi_arena_ref_rollback",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 1024 * 1024,
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    const batch = [];
    for (let i = 1; i <= 25; i++) {
      batch.push({
        id: i,
        title: `t${i}`,
        body: makeText(`Data_${i}_`, 30_000),
      });
    }
    await db.insertMany("docs", batch);

    // 3 computed ARENA_REF columns (~90KB/row -> ~2.25 MB > 1 MB arena) forces mid-row vm_phys_alloc rollback + drain + retry
    const rows = await db
      .from("docs")
      .select([
        "id",
        "upper(body) as u",
        "lower(body) as l",
        "concat(title, ':', body) as c",
      ])
      .orderBy("id", "asc")
      .toArray();
    expect(rows).toHaveLength(25);
    for (let i = 0; i < 25; i++) {
      const id = i + 1;
      const b = makeText(`Data_${id}_`, 30_000);
      expect(rows[i].u).toBe(b.toUpperCase());
      expect(rows[i].l).toBe(b.toLowerCase());
      expect(rows[i].c).toBe(`t${id}:${b}`);
    }

    // Greedy inline boundary: two ~2,200 B computed columns in one row (each < 3800, combined > 3800)
    await db.createTable("pair", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "a", type: "TEXT" },
      { name: "b", type: "TEXT" },
    ]);
    const a2200 = makeText("a_", 2200);
    const b2200 = makeText("b_", 2200);
    await db.insert("pair", { id: 1, a: a2200, b: b2200 });
    const pairRows = await db
      .from("pair")
      .select(["id", "upper(a) as ua", "upper(b) as ub"])
      .toArray();
    expect(pairRows).toHaveLength(1);
    expect(pairRows[0].ua).toBe(a2200.toUpperCase());
    expect(pairRows[0].ub).toBe(b2200.toUpperCase());

    await db.close();
  });

  it("13. GROUP BY on an overflowed TEXT column with HAVING", async () => {
    const db = await WebDB.open({
      name: "group_by_overflow",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });
    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "body", type: "TEXT" },
    ]);

    const grpA = makeText("GROUP_ALPHA_", 15_000);
    const grpB = makeText("GROUP_BETA_", 15_000);
    const grpC = makeText("GROUP_SINGLE_", 20_000);

    await db.insertMany("docs", [
      { id: 1, body: grpA },
      { id: 2, body: grpB },
      { id: 3, body: grpA },
      { id: 4, body: grpC },
      { id: 5, body: grpA },
      { id: 6, body: grpB },
    ]);

    const grouped = await db
      .from("docs")
      .select(["body", "count(*) as cnt"])
      .groupBy("body")
      .having("cnt", ">", 1)
      .orderBy("cnt", "desc")
      .toArray();

    expect(grouped).toHaveLength(2);
    expect(grouped[0].body).toBe(grpA);
    expect(grouped[0].cnt).toBe(3);
    expect(grouped[1].body).toBe(grpB);
    expect(grouped[1].cnt).toBe(2);

    await db.close();
  });

  it("14. batchedWhere UDF + ARENA_REF + OVERFLOW + PAGE_FAULT across tight pool", async () => {
    const db = await WebDB.open({
      name: "batched_where_setup",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });
    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "body", type: "TEXT" },
      { name: "raw", type: "BLOB" },
    ]);

    const rows = [];
    for (let i = 1; i <= 30; i++) {
      rows.push({
        id: i,
        body: (i % 5 === 0 ? "MATCH_BATCH " : "OTHER_BATCH ") + makeText(`b${i}_`, 12_000),
        raw: makeBlob(10_000, i),
      });
    }
    await db.insertMany("docs", rows);
    const snap = await db.exportBinary();
    await db.close();

    const cold = await WebDB.open({
      name: "batched_where_cold",
      engine: testEngine(),
      storage: new MemoryStorage(),
      initialData: snap,
      slotCount: 16,
      crossTabSync: false,
    });

    cold.registerFunction("has_prefix", {
      batchCall: (argsBatch: any[][]) =>
        argsBatch.map(([txt]) => (typeof txt === "string" && txt.startsWith("MATCH_BATCH") ? 1 : 0)),
      returnType: DataType.INT32,
    });

    const res = await cold
      .from("docs")
      .select(["id", "body", "upper(body) as ubody", "raw"])
      .where(fn("has_prefix", col("body")).eq(1))
      .orderBy("id", "asc")
      .toArray();

    expect(res.map((r) => r.id)).toEqual([5, 10, 15, 20, 25, 30]);
    for (const r of res) {
      expect((r.body as string).startsWith("MATCH_BATCH")).toBe(true);
      expect(r.ubody).toBe((r.body as string).toUpperCase());
      expect(r.raw).toEqual(makeBlob(10_000, r.id as number));
    }

    await cold.close();
  });

  it("15. SUBSTR, TRIM, LENGTH, LEVENSHTEIN, equality (=), and IN on lazy overflow columns", async () => {
    const db = await WebDB.open({
      name: "string_ops_overflow",
      engine: testEngine(),
      storage: new MemoryStorage(),
      maxQueryMemory: 2 * 1024 * 1024,
      crossTabSync: false,
    });
    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "body", type: "TEXT" },
    ]);

    const arabic12 = "مرحبا بالعالم"; // 13 chars, multibyte UTF-8
    const paddedOverflow = "   " + arabic12 + makeText(" أبجد ", 10_000) + "   ";
    const exact10k = makeText("EXACT_KEY_10K_", 10_000);
    const other10k = makeText("OTHER_KEY_10K_", 10_000);

    await db.insertMany("docs", [
      { id: 1, body: paddedOverflow },
      { id: 2, body: exact10k },
      { id: 3, body: other10k },
    ]);

    const strOps = await db
      .from("docs")
      .select([
        "id",
        "substr(body, 4, 13) as sub",
        "trim(body) as trimmed",
        "length(body) as char_len",
      ])
      .where("id", "=", 1)
      .toArray();
    expect(strOps).toHaveLength(1);
    expect(strOps[0].sub).toBe(arabic12);
    expect(strOps[0].trimmed).toBe(paddedOverflow.trim());
    expect(strOps[0].char_len).toBe([...paddedOverflow].length);

    // Exact equality on 10 KB overflow column (fits within 32 KB bytecode buffer)
    const eqRes = await db
      .from("docs")
      .select(["id", "body"])
      .where("body", "=", exact10k)
      .toArray();
    expect(eqRes).toHaveLength(1);
    expect(eqRes[0].id).toBe(2);

    // IN-list on 10 KB overflow column
    const inRes = await db
      .from("docs")
      .select(["id"])
      .whereIn("body", [exact10k, other10k])
      .orderBy("id", "asc")
      .toArray();
    expect(inRes.map((r) => r.id)).toEqual([2, 3]);

    // LEVENSHTEIN on overflow column (comparing against prefix/small needle)
    const levRes = await db
      .from("docs")
      .select(["id", "levenshtein(body, 'hello') as dist"])
      .where("id", "=", 2)
      .toArray();
    expect(levRes).toHaveLength(1);
    expect(typeof levRes[0].dist).toBe("number");

    await db.close();
  });

  it("16. LEFT JOIN with NULL overflow right rows and COALESCE(uuid_col, overflow_text_col)", async () => {
    const db = await WebDB.open({
      name: "left_join_uuid_coalesce",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });

    await db.createTable("authors", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "uid", type: "UUID" },
      { name: "bio", type: "TEXT" },
    ]);
    await db.createTable("posts", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "author_id", type: "INT32" },
      { name: "content", type: "TEXT" },
    ]);

    const bio1 = makeText("Bio_1_", 12_000);
    const bio2 = makeText("Bio_2_", 12_000);
    const post1 = makeText("Post_1_", 15_000);
    const uuid1 = "11111111-1111-4111-8111-111111111111";

    await db.insertMany("authors", [
      { id: 1, uid: uuid1, bio: bio1 },
      { id: 2, uid: null, bio: bio2 },
    ]);
    await db.insert("posts", { id: 10, author_id: 1, content: post1 });

    // LEFT JOIN: author 2 has NULL right post -> COALESCE(posts.content, authors.bio) falls back to bio2
    const leftJoined = await db
      .from("authors")
      .leftJoin("posts", "authors.id", "=", "posts.author_id")
      .select([
        "authors.id as aid",
        "posts.content as pcontent",
        "coalesce(posts.content, authors.bio) as eff_text",
      ])
      .orderBy("aid", "asc")
      .toArray();
    expect(leftJoined).toHaveLength(2);
    expect(leftJoined[0].pcontent).toBe(post1);
    expect(leftJoined[0].eff_text).toBe(post1);
    expect(leftJoined[1].pcontent).toBeNull();
    expect(leftJoined[1].eff_text).toBe(bio2);

    // COALESCE(uid, bio): passes through overflow TEXT register cleanly
    const uuidCoalesce = await db
      .from("authors")
      .select(["id", "coalesce(uid, bio) as u_out"])
      .orderBy("id", "asc")
      .toArray();
    expect(uuidCoalesce).toHaveLength(2);
    expect(uuidCoalesce[0].u_out).toBe(uuid1);
    expect(uuidCoalesce[1].u_out).toBe(bio2);

    await db.close();

    // Direct VM check for Bug 3: if OP_RESULT_ROW outputs a lazy VM_REG_FLAG_OVERFLOW
    // register into a DataType.UUID column, it materializes (or zero-fills on invalid UUID) without reading first_page_id as memory
    const snapDb = await WebDB.open({
      name: "uuid_ov_guard_setup",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });
    await snapDb.createTable("ov_src", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "txt", type: "TEXT" },
    ]);
    await snapDb.insert("ov_src", { id: 1, txt: makeText("not_a_uuid_", 10_000) });
    const meta = await snapDb.getTable("ov_src");
    const snap = await snapDb.exportBinary();
    await snapDb.close();

    // Locate the leaf page of ov_src and run OP_COLUMN_TEXT(0, 1, r0) -> OP_RESULT_ROW(r0, 1) with outputColumns=[UUID]
    let leafPid = 0;
    for (let p = 2; p <= snap.byteLength / PAGE_SIZE; p++) {
      const pv = new DataView(snap.buffer, snap.byteOffset + (p - 1) * PAGE_SIZE, PAGE_SIZE);
      if (page_get_type(pv, 0) === PAGE_TYPE_LEAF_DATA && page_get_cell_count(pv, 0) > 0) {
        leafPid = p;
        break;
      }
    }
    expect(leafPid).toBeGreaterThan(1);

    const vmDb = await WebDB.open({
      name: "uuid_ov_guard_run",
      engine: testEngine(),
      storage: new MemoryStorage(),
      initialData: snap,
      crossTabSync: false,
    });
    const pool = (vmDb as any).pool;
    // Pre-acquire all pages so single vm_step completes synchronously
    for (let p = 2; p <= snap.byteLength / PAGE_SIZE; p++) {
      await (vmDb as any).driver.acquirePage(p);
    }
    const vmCtx = createVmContext();
    resetVmContext(vmCtx, meta, [meta]);
    vmCtx.outputColumns = [{ name: "u", type: DataType.UUID, flags: ColumnFlag.NONE, colOffset: 0 }];
    const bc = new Uint8Array([
      OpCode.OP_OPEN_CURSOR, 0, leafPid & 0xff, (leafPid >> 8) & 0xff, (leafPid >> 16) & 0xff, (leafPid >> 24) & 0xff,
      OpCode.OP_REWIND, 0, 17, 0,
      OpCode.OP_COLUMN_TEXT, 0, 1, 0,
      OpCode.OP_RESULT_ROW, 0, 1,
      OpCode.OP_HALT,
    ]);
    const st = vm_step(vmCtx, pool.view, bc);
    expect(st).toBe(1); // VmStatus.DONE
    expect(vmCtx.resultCount).toBe(1);
    const outRow = page_deserialize_row(
      vmCtx.outputColumns,
      pool.view,
      pool.offsets.resultBufferOffset + 2,
    );
    expect(outRow.u).toBe("00000000-0000-0000-0000-000000000000");
    await vmDb.close();
  });

  it("17. UPDATE/DELETE overflow transitions and corrupt cyclic overflow isolation", async () => {
    const db = await WebDB.open({
      name: "update_delete_and_corrupt_cycle",
      engine: testEngine(),
      storage: new MemoryStorage(),
      crossTabSync: false,
    });

    await db.createTable("docs", [
      { name: "id", type: "INT32", primaryKey: true },
      { name: "title", type: "TEXT" },
      { name: "body", type: "TEXT" },
    ]);

    await db.insertMany("docs", [
      { id: 1, title: "r1", body: "inline_initial" },
      { id: 2, title: "r2", body: makeText("ov_initial_", 20_000) },
      { id: 3, title: "r3", body: makeText("to_delete_", 20_000) },
    ]);

    // inline -> overflow (> 65,536 bytes so 1-byte cycle test exceeds 65,536 hops), overflow -> overflow, overflow -> inline, delete
    await db.update("docs", { id: 1 }, { body: makeText("now_overflow_", 70_000) });
    await db.update("docs", { id: 2 }, { body: makeText("still_overflow_", 35_000) });
    await db.update("docs", { id: 3 }, { body: "now_inline" });
    await db.delete("docs", { id: 3 });

    const proj = await db
      .from("docs")
      .select(["id", "title", "body"])
      .orderBy("id", "asc")
      .toArray();
    expect(proj).toHaveLength(2);
    expect(proj[0].body).toBe(makeText("now_overflow_", 70_000));
    expect(proj[1].body).toBe(makeText("still_overflow_", 35_000));

    const idx = createSearchIndex(db, {
      table: "docs",
      fields: [{ name: "title", weight: 5 }, { name: "body", weight: 1 }],
    });
    expect((await idx.search("now_overflow_")).total).toBe(1);
    expect((await idx.search("to_delete_")).total).toBe(0);

    // Corrupt row 1's overflow chain into a 2-page cycle (pageA -> pageB -> pageA) with valid CRC32
    const snap = await db.exportBinary();
    await db.close();

    const cols = [
      { name: "id", type: DataType.INT32, flags: ColumnFlag.PRIMARY_KEY, colOffset: 0 },
      { name: "title", type: DataType.TEXT, flags: ColumnFlag.NONE, colOffset: 0 },
      { name: "body", type: DataType.TEXT, flags: ColumnFlag.NONE, colOffset: 0 },
    ];
    let firstPidRow1 = 0;
    const totalPages = snap.byteLength / PAGE_SIZE;
    for (let p = 2; p <= totalPages; p++) {
      const pageOff = (p - 1) * PAGE_SIZE;
      const pv = new DataView(snap.buffer, snap.byteOffset + pageOff, PAGE_SIZE);
      if (page_get_type(pv, 0) === PAGE_TYPE_LEAF_DATA) {
        const cnt = page_get_cell_count(pv, 0);
        for (let c = 0; c < cnt; c++) {
          const cellOff = page_get_cell_offset(pv, 0, c);
          const descs = page_extract_overflow_descriptors(cols, pv, cellOff);
          if (descs.length > 0 && pv.getInt32(cellOff + 4, true) === 1) {
            firstPidRow1 = descs[0];
            break;
          }
        }
      }
      if (firstPidRow1 > 0) break;
    }
    expect(firstPidRow1).toBeGreaterThan(1);

    const pageAOff = (firstPidRow1 - 1) * PAGE_SIZE;
    const pvA = new DataView(snap.buffer, snap.byteOffset + pageAOff, PAGE_SIZE);
    expect(page_get_type(pvA, 0)).toBe(PAGE_TYPE_OVERFLOW);
    const secondPid = pvA.getUint32(pageAOff ? PAGE_HEADER_OFFSET_NEXT_PAGE_ID : 0, true);
    expect(secondPid).toBeGreaterThan(1);
    const pageBOff = (secondPid - 1) * PAGE_SIZE;
    const pvB = new DataView(snap.buffer, snap.byteOffset + pageBOff, PAGE_SIZE);
    // Shrink chunk_len on A & B to 1 and point B -> A so total_len (70,000) triggers >65536 hops without exhausting total_len first
    pvA.setUint16(2, 1, true);
    pvB.setUint16(2, 1, true);
    pvB.setUint32(PAGE_HEADER_OFFSET_NEXT_PAGE_ID, firstPidRow1, true);
    pvA.setUint32(
      PAGE_HEADER_OFFSET_CHECKSUM,
      computePageChecksum(new Uint8Array(snap.buffer, snap.byteOffset + pageAOff, PAGE_SIZE)),
      true,
    );
    pvB.setUint32(
      PAGE_HEADER_OFFSET_CHECKSUM,
      computePageChecksum(new Uint8Array(snap.buffer, snap.byteOffset + pageBOff, PAGE_SIZE)),
      true,
    );

    const dbCorrupt = await WebDB.open({
      name: "corrupt_cycle_isolation",
      engine: testEngine(),
      storage: new MemoryStorage(),
      initialData: snap,
      crossTabSync: false,
    });

    // Query hitting the cyclic overflow chain must fail cleanly (not hang)
    await expect(
      dbCorrupt.from("docs").select(["id", "upper(body) as u"]).where("id", "=", 1).toArray(),
    ).rejects.toThrow();

    // Next healthy query on the same DB instance must succeed cleanly (no stale VM_CTX_OV_* state)
    const healthy = await dbCorrupt
      .from("docs")
      .select(["id", "upper(body) as u"])
      .where("id", "=", 2)
      .toArray();
    expect(healthy).toHaveLength(1);
    expect(healthy[0].u).toBe(makeText("still_overflow_", 35_000).toUpperCase());

    await dbCorrupt.close();
  });
});
