import { describe, it, expect } from 'vitest';
import {
  WebDB,
  PAGE_SIZE,
  WAL_FRAME_TYPE_TX_COMMIT,
  encodeWalFileHeader,
  encodeWalFrame,
} from '../src/index.ts';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import {
  verifyDatabaseBuffer,
  verifyActiveDatabase,
  analyzeVacuum,
  runVacuum,
  recoverDatabaseBuffer,
  buildRecoverySchemaTemplate,
  extractSchemaFromHealthyBuffer,
  formatCompactReclaimPct,
} from '../playground/src/utils/maintenance.ts';
import { testEngine } from './helpers/test_engine.js';

describe('WebDB Studio Maintenance Tools', () => {
  const activeCore = process.env.WEBDB_CORE === 'wasm' ? 'wasm' : 'js';

  async function createSampleDb(name = 'maint_test') {
    const db = await WebDB.open({
      name,
      engine: testEngine(),
      storage: new MemoryStorage(),
    });
    await db.createTable('items', [
      { name: 'id', type: 'INT32', flags: { primaryKey: true } },
      { name: 'title', type: 'TEXT', flags: { notNull: true } },
      { name: 'payload', type: 'TEXT' },
    ]);
    await db.createIndex('items', 'title');
    return db;
  }

  it('verifyDatabaseBuffer reports healthy database accurately', async () => {
    const db = await createSampleDb('verify_healthy');
    try {
      await db.insertMany('items', [
        { id: 1, title: 'Alpha', payload: 'hello world' },
        { id: 2, title: 'Beta', payload: 'second row' },
      ]);
      const report = await verifyActiveDatabase(db);
      expect(report.ok).toBe(true);
      expect(report.corruptPages).toBe(0);
      expect(report.corruptPageIds).toEqual([]);
      expect(report.structuralIssues).toBe(0);
      expect(report.errors).toEqual([]);
      expect(report.pagesChecked).toBeGreaterThanOrEqual(2);
      expect(report.pageTypeBreakdown.some((p) => p.label === 'HEADER_CATALOG')).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('verifyDatabaseBuffer detects corrupt page checksums and misaligned buffers', async () => {
    const db = await createSampleDb('verify_corrupt');
    try {
      await db.insert('items', { id: 1, title: 'One', payload: 'data' });
      const bytes = await db.exportBinary();

      // Flip a byte inside page 2 body
      const damaged = new Uint8Array(bytes);
      damaged[PAGE_SIZE + 80] ^= 0xff;

      const report = verifyDatabaseBuffer(damaged);
      expect(report.ok).toBe(false);
      expect(report.corruptPages).toBe(1);
      expect(report.corruptPageIds).toEqual([2]);
      expect(report.errors.some((e) => e.includes('Page 2 checksum mismatch'))).toBe(true);

      // Truncated / misaligned buffer
      const truncated = bytes.subarray(0, 100);
      const truncReport = verifyDatabaseBuffer(truncated);
      expect(truncReport.ok).toBe(false);
      expect(truncReport.errors.some((e) => e.includes('multiple of 4096'))).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('verifyDatabaseBuffer validates companion WAL header and frames', async () => {
    const db = await createSampleDb('verify_wal');
    try {
      await db.insert('items', { id: 1, title: 'WalRow', payload: 'x' });
      const bytes = await db.exportBinary();
      const page1 = bytes.subarray(0, PAGE_SIZE);

      const header = encodeWalFileHeader({ pageSize: PAGE_SIZE, checkpointSeq: 1 });
      const frame = encodeWalFrame(
        {
          frameType: WAL_FRAME_TYPE_TX_COMMIT,
          txId: 1,
          pageId: 1,
          frameSeq: 1,
          dbSizePages: bytes.byteLength / PAGE_SIZE,
        },
        page1,
      );
      const validWal = new Uint8Array(header.byteLength + frame.byteLength);
      validWal.set(header, 0);
      validWal.set(frame, header.byteLength);

      const okReport = verifyDatabaseBuffer(bytes, { walBytes: validWal });
      expect(okReport.ok).toBe(true);
      expect(okReport.wal.present).toBe(true);
      expect(okReport.wal.headerValid).toBe(true);
      expect(okReport.wal.validFrames).toBe(1);
      expect(okReport.wal.committedTx).toBe(1);

      // Corrupt WAL header
      const badWal = new Uint8Array(validWal);
      badWal[0] ^= 0xff;
      const badReport = verifyDatabaseBuffer(bytes, { walBytes: badWal });
      expect(badReport.ok).toBe(false);
      expect(badReport.wal.present).toBe(true);
      expect(badReport.wal.headerValid).toBe(false);
      expect(badReport.errors.some((e) => e.includes('WAL header corrupt'))).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('analyzeVacuum and runVacuum reclaim freed pages without losing data', async () => {
    const db = await createSampleDb('vacuum_test');
    try {
      const bulk = Array.from({ length: 180 }, (_, i) => ({
        id: i + 1,
        title: `item_${i + 1}`,
        payload: 'x'.repeat(240),
      }));
      await db.insertMany('items', bulk);
      await db.from('items').where('id', '>', 10).delete();

      const pre = await analyzeVacuum(db);
      expect(pre.blockedByStructuralIssues).toBe(false);
      expect(pre.analysis.dryRun).toBe(true);
      expect(pre.analysis.pagesReclaimed).toBeGreaterThan(0);

      const res = await runVacuum(db);
      expect(res.compacted).toBe(true);
      expect(res.pagesAfter).toBeLessThan(res.pagesBefore);
      expect(formatCompactReclaimPct(res)).not.toBe('0.0%');

      const remaining = await db.from('items').orderBy('id', 'asc').toArray();
      expect(remaining).toHaveLength(10);
      expect(remaining[0].id).toBe(1);
      expect(remaining[9].id).toBe(10);

      const verifyAfter = await verifyActiveDatabase(db);
      expect(verifyAfter.ok).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('recoverDatabaseBuffer repairs damaged catalog pages and verifies cleanly', async () => {
    const db = await createSampleDb('recover_test');
    try {
      await db.insertMany('items', [
        { id: 1, title: 'KeepOne', payload: 'alpha' },
        { id: 2, title: 'KeepTwo', payload: 'beta' },
      ]);
      const healthyBytes = await db.exportBinary();

      // Extract schema from healthy buffer
      const extractedSchema = await extractSchemaFromHealthyBuffer(healthyBytes, activeCore);
      expect(extractedSchema.items).toBeDefined();
      expect(extractedSchema.items.columns.map((c) => c.name)).toEqual(['id', 'title', 'payload']);

      // Locate column catalog page for `items` and zero it out to simulate damage
      const [meta] = await db.listTables();
      const damaged = new Uint8Array(healthyBytes);
      damaged.fill(0, (meta.colCatalogPageId - 1) * PAGE_SIZE, meta.colCatalogPageId * PAGE_SIZE);

      const verifyDamaged = verifyDatabaseBuffer(damaged);
      expect(verifyDamaged.ok).toBe(false);

      // Build schema template should report the missing table catalog
      const { missingTables, template } = buildRecoverySchemaTemplate(damaged);
      expect(missingTables.some((t) => t.name === 'items')).toBe(true);
      expect(template.items).toBeDefined();

      // Dry run without schema skips the damaged table
      const dryRun = await recoverDatabaseBuffer(damaged, { dryRun: true, core: activeCore });
      expect(dryRun.binary).toBeNull();
      expect(dryRun.report.tablesSkipped).toBe(1);

      // Full recovery with schema from healthy snapshot restores everything cleanly
      const recovered = await recoverDatabaseBuffer(damaged, {
        schema: extractedSchema,
        core: activeCore,
      });
      expect(recovered.binary).not.toBeNull();
      expect(recovered.report.tablesRecovered).toBe(1);
      expect(recovered.report.totalRowsRecovered).toBe(2);

      const verifyRecovered = verifyDatabaseBuffer(recovered.binary!);
      expect(verifyRecovered.ok).toBe(true);

      const reopened = await WebDB.open({
        name: 'recover_reopened',
        engine: testEngine(),
        storage: new MemoryStorage(),
        initialData: recovered.binary!,
      });
      try {
        const rows = await reopened.from('items').orderBy('id', 'asc').toArray();
        expect(rows).toEqual([
          { id: 1, title: 'KeepOne', payload: 'alpha' },
          { id: 2, title: 'KeepTwo', payload: 'beta' },
        ]);
      } finally {
        await reopened.close();
      }
    } finally {
      await db.close();
    }
  });
});
