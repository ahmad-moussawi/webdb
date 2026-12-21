import {
  PAGE_SIZE,
  RESULT_BUFFER_OFFSET,
  RESULT_BUFFER_SIZE,
  DEFAULT_SLOT_COUNT,
  MAX_SLOT_COUNT,
  DEFAULT_MAX_QUERY_MEMORY,
  MAX_INDEXES_PAGE1,
  MAX_TABLES_PAGE1,
  MAX_COLUMNS_PER_CATALOG_PAGE,
  MAX_COLUMNS_PER_TABLE,
  MAX_NAME_LENGTH,
  PAGE_TYPE_FREE,
  PAGE_TYPE_INDEX_INTERIOR,
  PAGE_TYPE_TABLE_INTERIOR,
  PAGE_TYPE_INDEX_LEAF,
  PAGE_TYPE_LEAF_DATA,
  PAGE_TYPE_CATALOG_PAGE,
  PAGE_TYPE_OVERFLOW,
  MAX_INDEX_KEY_SIZE,
  OVERFLOW_HEADER_SIZE,
  OVERFLOW_PAYLOAD_SIZE,
  OVERFLOW_LEN_FLAG,
  ARENA_REF_LEN_FLAG,
  OVERFLOW_DESCRIPTOR_SIZE,
  ROW_FLAG_HAS_OVERFLOW,
  ROW_FLAG_HAS_ARENA_REF,
  HEADER_OFFSET_NEXT_CATALOG_PAGE_ID,
  HEADER_OFFSET_NEXT_INDEX_CATALOG_PAGE_ID,
  HEADER_OFFSET_SCHEMA_VERSION,
  HEADER_OFFSET_CHANGE_COUNTER,
} from "../../constants.ts";
import {
  ColumnDefinition,
  ColumnMeta,
  TableMeta,
  DbRow,
  DbValue,
  CompactOptions,
  CompactResult,
  TableNotFoundError,
  TableAlreadyExistsError,
  TableFlag,
  CreateTableOptions,
  ListTablesOptions,
  ColumnFlag,
  DataType,
  VmStatus,
  QueryTimeoutError,
  InvalidBytecodeError,
  QueryExecutionStalledError,
  RowSizeLimitExceededError,
  IndexKeySizeExceededError,
  QueryArenaExhaustedError,
  TooManyCursorsError,
  TooManyColumnsError,
  TooManyTablesError,
  UniqueConstraintViolationError,
  NotNullConstraintError,
  IndexFlag,
  IndexOptions,
  AlterTableOperation,
  IdentifierTooLongError,
  ColumnAlreadyExistsError,
  CannotDropColumnError,
  ColumnNotFoundError,
  IndexNotFoundError,
  IndexAlreadyExistsError,
  TooManyIndexesError,
  IndexDescriptor,
  InvalidDatabaseError,
  CorruptPageError,
  TransactionOptions,
  DmlOptions,
  UpsertOptions,
  MutationRecord,
  Changeset,
  TableChangeEvent,
  SyncState,
  BeforeCommitHook,
  CommitHook,
  TableSubscriptionCallback,
} from "../../types/index.ts";
import { IVfsAdapter } from "../storage/vfs.ts";
import { ReadOnlyOverlayVfs } from "../storage/read_only_overlay.ts";
import { Io } from "../storage/io.ts";
import { computePageChecksum } from "../storage/crc32.ts";
import {
  BufferPoolDriver,
  createWasmMemory,
  TransactionCoordinator,
  recoverFromWal,
  type ReadAheadOptions,
} from "../driver/index.js";
import {
  catalog_init_page1,
  catalog_read_page1_header,
  catalog_get_total_pages,
  catalog_create_table,
  catalog_load_table_meta,
  catalog_find_table_slot,
  catalog_find_free_table_slot,
  catalog_read_table_descriptor,
  catalog_write_table_descriptor,
  catalog_update_table_tail_page,
  catalog_list_table_descriptors,
  catalog_read_page_header,
  catalog_write_column_meta,
  catalog_map_column_location,
  catalog_list_table_indexes,
  catalog_list_all_indexes,
  catalog_get_index_slot_capacity,
  catalog_append_index_overflow_page,
  catalog_find_index_by_name,
  catalog_find_free_index_slot,
  catalog_write_index_descriptor,
  catalog_update_index_tail_page_by_root,
  catalog_delete_index_descriptor,
  catalog_delete_table_descriptor,
  catalog_read_index_descriptor,
  catalog_increment_schema_version,
  catalog_increment_change_counter,
  catalog_update_page1_checksum,
} from "../../core/js/catalog.c.ts";
import {
  page_get_type,
  page_get_cell_count,
  page_get_cell_offset,
  page_insert_row,
  page_delete_row,
  page_update_row,
  page_get_next_page_id,
  page_set_next_page_id,
  page_serialize_row,
  page_deserialize_row,
  page_init_overflow,
  page_get_overflow_chunk_size,
  page_get_overflow_next_page_id,
  page_set_overflow_next_page_id,
  page_prepare_row_overflow,
  page_extract_overflow_descriptors,
  type OverflowDescriptorInfo,
  type OverflowRef,
  page_init_index_leaf,
  page_insert_index_leaf_cell,
  page_delete_index_leaf_cell,
  page_binary_search_index_leaf,
  serialize_composite_key,
} from "../../core/js/page.c.ts";
import {
  createVmContext,
  resetVmContext,
  VmContext,
  IPageProvider,
} from "../../shared/index.ts";
import {
  VM_CTX_PHYS_ARENA_USED,
  VM_CTX_PHYS_ARENA_FLOOR,
  VM_CTX_SCRATCH_ARENA_USED,
  VM_CTX_SORTERS_OFF,
  VM_SORTER_SIZE,
  VM_SRT_IS_OPEN,
  VM_CTX_AGGS_OFF,
  VM_AGG_SIZE,
  VM_AGG_IS_OPEN,
  type VmStepFn,
  type WebDbCoreEngine,
} from "../../core/js/vm_host.ts";
import { UuidCodec, UlidCodec } from "../../core/js/codecs.c.ts";
import {
  compileQuery,
  QueryFilter,
  SortKey,
  GroupKey,
  AggExpr,
  QueryPlan,
  JoinPlan,
  disassembleBytecode,
  formatDisassembly,
} from "../compiler/compiler.ts";
import {
  ParsedSelectExpr,
  deriveDefaultAlias,
  evalExprNode,
  evalExprNodeBatch,
  evalComparisonOp,
  extractReferencedColumns,
  canonicalExpr,
  VECTOR_BATCH_SIZE,
} from "../compiler/expr_parser.ts";
import { QueryPlanner } from "../compiler/planner/index.ts";
import {
  QueryBuilder,
  type ExplainOutput,
  type IDatabaseQueryExecutor,
  type QueryExecutionOptions,
  type JoinClause,
  type SubquerySelectSpec,
} from "./query_builder.ts";
import {
  liveQuery,
  notifyLiveQueryTableRead,
  getActiveLiveQueryTracker,
  trackLiveQueryPromise,
  type LiveQueryController,
  type LiveQueryOptions,
  type LiveQueryState,
  type LiveQueryFn,
} from "./live_query.ts";

export interface UdfDefinition {
  deterministic?: boolean;
  returnType?: DataType;
  call?: (...args: any[]) => any;
  batchCall?: (argsBatch: any[][]) => any[];
}

export {
  QueryBuilder,
  type ExplainOutput,
  type IDatabaseQueryExecutor,
  type QueryExecutionOptions,
  type ReadAheadOptions,
};

import type { WasmCoreExports } from "../../core/wasm/wasm_runtime.ts";

export interface WebDbOptions {
  /** Execution engine instance (`new WasmEngine(...)` or `new JsEngine()`). */
  engine: WebDbCoreEngine;
  /** Storage backend instance (`new IdbStorage(...)`, `new OpfsStorage(...)`, `new MemoryStorage()`, or a custom `IVfsAdapter`). */
  storage: IVfsAdapter;
  /** Optional cross-tab Web Locks / `BroadcastChannel` identifier override. Defaults to `storage.databaseName`. */
  name?: string;
  slotCount?: number;
  maxQueryMemory?: number;
  planner?: QueryPlanner;
  initialData?: Uint8Array | ArrayBuffer;
  /**
   * Enable cross-tab synchronization via Web Locks and BroadcastChannel.
   * Defaults to `true`. Set to `false` for single-tab apps (e.g. POS kiosks)
   * to avoid per-operation cross-tab sync reads.
   */
  crossTabSync?: boolean;
  /**
   * Sequential page read detection & adaptive read-ahead prefetching.
   * Defaults to enabled (`maxPages: 32`) on persistent storage adapters and disabled on `MemoryStorage`.
   */
  readAhead?: boolean | ReadAheadOptions;
}

export class WebDB implements IDatabaseQueryExecutor {
  readonly vfs: IVfsAdapter;
  readonly io: Io;
  readonly driver: BufferPoolDriver;
  readonly coreMode: "js" | "wasm";
  readonly wasmCore?: WasmCoreExports;
  private readonly initialWasmCore?: WasmCoreExports;
  private readonly engine: WebDbCoreEngine;
  private readonly vmStepFn: VmStepFn;
  private planner?: QueryPlanner;

  /**
   * Alias to driver for callers/tests that inspect the buffer pool.
   */
  get pool(): BufferPoolDriver {
    return this.driver;
  }

  readonly coordinator: TransactionCoordinator;
  currentLeaseId: number | null = null;
  private vmCtx: VmContext;
  private udfs: Map<string, { id: number; def: UdfDefinition }> = new Map();
  private nextUdfId = 1;
  private tableMetaCache: Map<string, TableMeta> = new Map();
  private tableTailPages: Map<number, number> = new Map();
  private indexTailPages: Map<number, number> = new Map();

  // Sync & Reactive state
  private beforeCommitHooks: Set<BeforeCommitHook> = new Set();
  private commitHooks: Set<CommitHook> = new Set();
  private subscriptions: Set<{
    tables: Set<string> | "*";
    callback: TableSubscriptionCallback;
  }> = new Set();
  private activeTxChanges: MutationRecord[] = [];
  private activeTxOrigin: string = "local";
  private activeTxMeta?: Record<string, any>;
  private activeTxId: number = 0;
  private nextAutoTxId: number = 1_000_000;
  private isRunningBeforeCommit: boolean = false;
  private broadcastChannel: BroadcastChannel | null = null;
  private readonly instanceId: string =
    Math.random().toString(36).slice(2) + Date.now().toString(36);

  private constructor(
    vfs: IVfsAdapter,
    io: Io,
    driver: BufferPoolDriver,
    coordinator: TransactionCoordinator,
    coreMode: "js" | "wasm",
    vmStepFn: VmStepFn,
    engine: WebDbCoreEngine,
    wasmCore?: WasmCoreExports,
    planner?: QueryPlanner,
    dbName?: string,
    crossTabSync: boolean = true,
  ) {
    this.vfs = vfs;
    this.io = io;
    this.driver = driver;
    this.coordinator = coordinator;
    this.coreMode = coreMode;
    this.vmStepFn = vmStepFn;
    this.engine = engine;
    this.wasmCore = wasmCore;
    this.initialWasmCore = wasmCore;
    this.planner = planner;
    this.vmCtx = createVmContext();
    this.vmCtx._fastHostMode = true;

    this.coordinator.setOnCrossTabInvalidated(async () => {
      this.tableMetaCache.clear();
      this.tableTailPages.clear();
      this.indexTailPages.clear();

      await WebDB.pinAllCatalogPages(this.driver);
    });

    if (crossTabSync && typeof BroadcastChannel !== "undefined" && dbName) {
      const channelName = `webdb_sync_${vfs.name}_${dbName}`;
      this.broadcastChannel = new BroadcastChannel(channelName);
      this.broadcastChannel.onmessage = (ev: MessageEvent) => {
        const data = ev.data;
        if (!data || data.senderId === this.instanceId) return;
        const { tables, origin, meta, changeCounter, schemaVersion } = data;
        this.coordinator.leaseQueue
          .enqueue(async () => {
            await this.coordinator.syncCrossTabState(true);
            this.notifySubscriptions({
              tables: Array.isArray(tables) ? tables : [],
              origin: origin ?? "remote",
              meta,
              changeCounter:
                typeof changeCounter === "number"
                  ? changeCounter
                  : this.getSyncState().changeCounter,
              schemaVersion:
                typeof schemaVersion === "number"
                  ? schemaVersion
                  : this.getSyncState().schemaVersion,
              crossTab: true,
            });
          })
          .catch(() => {});
      };
    }
  }

  static async open(options: WebDbOptions): Promise<WebDB> {
    if (!options?.storage || typeof options.storage.readPages !== "function") {
      throw new TypeError(
        "WebDB.open requires a 'storage' instance (e.g. new IdbStorage('my_db'), new OpfsStorage('my_db'), or new MemoryStorage())",
      );
    }
    if (!options?.engine || typeof options.engine.init !== "function") {
      throw new TypeError(
        "WebDB.open requires an 'engine' instance (e.g. new WasmEngine() or new JsEngine())",
      );
    }

    const rawVfs = options.storage;
    const readOnlyOverlay =
      rawVfs.readOnly && !(rawVfs instanceof ReadOnlyOverlayVfs)
        ? new ReadOnlyOverlayVfs(rawVfs)
        : rawVfs instanceof ReadOnlyOverlayVfs
          ? rawVfs
          : null;
    const vfs = readOnlyOverlay ?? rawVfs;

    const slotCount = options.slotCount ?? DEFAULT_SLOT_COUNT;
    if (
      !Number.isInteger(slotCount) ||
      slotCount < 2 ||
      slotCount > MAX_SLOT_COUNT
    ) {
      throw new RangeError(
        `Invalid slotCount: ${slotCount}. Must be an integer between 2 and ${MAX_SLOT_COUNT}`,
      );
    }
    const maxQueryMemory = options.maxQueryMemory ?? DEFAULT_MAX_QUERY_MEMORY;
    const memory = createWasmMemory(slotCount, maxQueryMemory);

    const coreMode = options.engine.mode;
    const { vm_step: vmStepFn, wasmCore } = await options.engine.init(memory);

    const io = new Io({ vfs, memory });
    const driver = new BufferPoolDriver({
      io,
      memory,
      slotCount,
      maxQueryMemory,
      readAhead: options.readAhead,
    });

    const dbName = options.name ?? vfs.databaseName;
    // Node.js filesystem adapters lack browser Web Locks (`navigator.locks`), so disable
    // cross-tab BroadcastChannel/Web Locks by default for `node-fs` to avoid keeping the
    // Node event loop alive or giving a false impression of multi-process locking.
    const defaultCrossTabSync =
      vfs.name !== "node-fs" && vfs.name !== "node-fs-ro";
    const crossTabSync = options.crossTabSync ?? defaultCrossTabSync;
    const crossTabLockName =
      crossTabSync && dbName && vfs.name !== "memory"
        ? `webdb_lock_${vfs.name}_${dbName}`
        : undefined;

    const coordinator = new TransactionCoordinator(
      vfs,
      driver,
      io,
      crossTabLockName,
    );

    driver.setTransactionCoordinator(coordinator);

    await coordinator.leaseQueue.enqueue(async () => {
      // Section 6: Crash Recovery Protocol & Startup WAL Replay
      await recoverFromWal(vfs);
      if (readOnlyOverlay) {
        readOnlyOverlay.seal();
      }

      // Check if Page 1 exists in storage
      const [page1Data] = await vfs.readPages([1]);
      if (!page1Data) {
        if (vfs.readOnly) {
          throw new InvalidDatabaseError(
            "Database file is missing a valid 4 KB Page 1 and cannot be initialized in read-only mode",
          );
        }
        // Initialize Page 1 in slot 0
        catalog_init_page1(driver.getSlotDataView(0));
        driver.markDirty(0);
        await driver.flushSlot(0);
      } else {
        // Load Page 1 into slot 0
        driver.getPageBytesInSlot(0).set(page1Data);
        driver.clearDirty(0);
        // Validate Page 1 header & checksum
        catalog_read_page1_header(driver.getSlotDataView(0), true);

        // Section 6.2: Pre-load and permanently pin all overflow & column catalog pages for active tables
        await WebDB.pinAllCatalogPages(driver);
      }
      coordinator.recordDiskPage1State();
    });

    const dbInstance = new WebDB(
      vfs,
      io,
      driver,
      coordinator,
      coreMode,
      vmStepFn,
      options.engine,
      wasmCore,
      options.planner,
      dbName,
      crossTabSync,
    );

    if (options.initialData) {
      try {
        await dbInstance.importBinary(options.initialData);
      } catch (err) {
        await dbInstance.close().catch(() => {});
        throw err;
      }
    }

    return dbInstance;
  }

  private static async pinAllCatalogPages(
    driver: BufferPoolDriver,
  ): Promise<void> {
    const page1View = driver.getSlotDataView(0);
    const totalPages = catalog_get_total_pages(page1View);
    // Reserve at least 1 unpinned buffer pool slot for data/index page I/O
    // (visited includes Page 1 in slot 0, so at most slotCount - 1 total slots may be pinned).
    const maxPinnedCatalogSlots = Math.max(1, driver.slotCount - 1);
    const visited = new Set<number>([1]);

    const pinAndReadHeader = async (pageId: number) => {
      if (pageId < 2 || pageId > totalPages) {
        throw new InvalidDatabaseError(
          `Catalog page ID ${pageId} out of bounds (totalPages=${totalPages})`,
        );
      }
      if (visited.has(pageId)) {
        throw new InvalidDatabaseError(
          `Cycle detected in catalog page chain at page ${pageId}`,
        );
      }
      if (visited.size >= maxPinnedCatalogSlots) {
        throw new InvalidDatabaseError(
          `Catalog pages exceed buffer pool capacity (${driver.slotCount} slots)`,
        );
      }
      visited.add(pageId);
      const slot = await driver.acquireAndPinPage(pageId);
      const view = driver.getSlotDataView(slot);
      const header = catalog_read_page_header(view, 0);
      if (header.pageType !== PAGE_TYPE_CATALOG_PAGE) {
        throw new InvalidDatabaseError(
          `Expected catalog page type (${PAGE_TYPE_CATALOG_PAGE}) at page ${pageId}, found ${header.pageType}`,
        );
      }
      if (header.colCountInPage > MAX_COLUMNS_PER_CATALOG_PAGE) {
        throw new InvalidDatabaseError(
          `Catalog page ${pageId} has invalid column count ${header.colCountInPage}`,
        );
      }
      return header;
    };

    // 1. Pin chained table descriptor overflow catalog pages
    let tableCatPageId = page1View.getUint32(
      HEADER_OFFSET_NEXT_CATALOG_PAGE_ID,
      true,
    );
    while (tableCatPageId !== 0) {
      const header = await pinAndReadHeader(tableCatPageId);
      tableCatPageId = header.nextColCatalogPageId;
    }

    // 2. Pin chained index descriptor overflow catalog pages
    let idxCatPageId = page1View.getUint32(
      HEADER_OFFSET_NEXT_INDEX_CATALOG_PAGE_ID,
      true,
    );
    while (idxCatPageId !== 0) {
      const header = await pinAndReadHeader(idxCatPageId);
      idxCatPageId = header.nextColCatalogPageId;
    }

    // 3. Pin column catalog pages for all active tables (including tables in overflow catalog pages)
    const pager = {
      getPageBytes: (pageId: number) => {
        const slot = driver.getResidentSlot(pageId);
        if (slot !== -1) return driver.getPageBytesInSlot(slot);
        return new Uint8Array(PAGE_SIZE);
      },
    };
    const tableDescriptors = catalog_list_table_descriptors(page1View, pager);
    for (const desc of tableDescriptors) {
      let catPageId = desc.colCatalogPageId;
      while (catPageId !== 0) {
        const header = await pinAndReadHeader(catPageId);
        catPageId = header.nextColCatalogPageId;
      }
    }
  }

  getPlanner(): QueryPlanner | undefined {
    return this.planner;
  }

  setPlanner(planner?: QueryPlanner): this {
    this.planner = planner;
    return this;
  }

  private validateIdentifier(
    identifier: string,
    label: string = "Identifier",
  ): void {
    if (
      !identifier ||
      typeof identifier !== "string" ||
      identifier.length === 0
    ) {
      throw new Error(`${label} cannot be empty`);
    }
    if (identifier.length > MAX_NAME_LENGTH) {
      throw new IdentifierTooLongError(identifier, MAX_NAME_LENGTH);
    }
  }

  private assertWritable(op: string): void {
    if (this.vfs.readOnly) {
      throw new Error(`Cannot ${op}: database is opened in read-only mode`);
    }
  }

  async createTable(
    name: string,
    columns: ColumnDefinition[],
    options?: CreateTableOptions,
  ): Promise<TableMeta> {
    this.assertWritable("createTable");
    return this.coordinator.leaseQueue.enqueue(
      () => this._createTableInternal(name, columns, options),
      this.currentLeaseId ?? undefined,
    );
  }

  async createTableIfNotExists(
    name: string,
    columns: ColumnDefinition[],
    options?: CreateTableOptions,
  ): Promise<TableMeta> {
    return this.coordinator.leaseQueue.enqueue(
      () => this._createTableIfNotExistsInternal(name, columns, options),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _createTableIfNotExistsInternal(
    name: string,
    columns: ColumnDefinition[],
    options?: CreateTableOptions,
  ): Promise<TableMeta> {
    if (await this._hasTableInternal(name)) {
      return this._getTableInternal(name);
    }
    this.assertWritable("createTable");
    return this._createTableInternal(name, columns, options);
  }

  private getResidentCatalogPager(): {
    getPageBytes: (pageId: number) => Uint8Array;
    markPageDirty: (pageId: number) => void;
  } {
    return {
      getPageBytes: (pageId: number) => {
        const slot = this.pool.getResidentSlot(pageId);
        if (slot !== -1) return this.pool.getPageBytesInSlot(slot);
        return new Uint8Array(PAGE_SIZE);
      },
      markPageDirty: (pageId: number) => {
        const slot = this.pool.getResidentSlot(pageId);
        if (slot !== -1) {
          this.pool.markDirty(slot);
        }
      },
    };
  }

  private async _createTableInternal(
    name: string,
    columns: ColumnDefinition[],
    options?: CreateTableOptions,
  ): Promise<TableMeta> {
    this.validateIdentifier(name, "Table name");
    if (columns.length === 0) {
      throw new Error("Table must have at least one column");
    }
    if (columns.length > MAX_COLUMNS_PER_TABLE) {
      throw new TooManyColumnsError(columns.length, MAX_COLUMNS_PER_TABLE);
    }

    const seenColNames = new Set<string>();
    let hasPk = false;
    for (const col of columns) {
      this.validateIdentifier(col.name, "Column name");
      if (seenColNames.has(col.name)) {
        throw new ColumnAlreadyExistsError(col.name, name);
      }
      seenColNames.add(col.name);
      const flagsNum =
        typeof (col as any).flags === "number" ? (col as any).flags : 0;
      if (
        col.primaryKey ||
        col.flags?.primaryKey ||
        (flagsNum & ColumnFlag.PRIMARY_KEY) !== 0
      ) {
        hasPk = true;
      }
    }

    const page1View = this.pool.getSlotDataView(0);
    const residentPager = this.getResidentCatalogPager();
    if (catalog_find_table_slot(page1View, name, residentPager) !== -1) {
      throw new TableAlreadyExistsError(name);
    }

    const needsTableOverflowPage =
      catalog_find_free_table_slot(page1View, 0, residentPager) === -1 ? 1 : 0;
    const numCatPages = Math.ceil(
      columns.length / MAX_COLUMNS_PER_CATALOG_PAGE,
    );
    const needsPkIndexPage = hasPk ? 1 : 0;
    const totalPagesToAllocate =
      1 + numCatPages + needsPkIndexPage + needsTableOverflowPage;

    const preAllocatedPages: number[] = [];
    for (let i = 0; i < totalPagesToAllocate; i++) {
      preAllocatedPages.push(await this.driver.allocateAndPinPage());
    }

    let allocCursor = 0;
    // Dynamic pager provider for table creation backed by pre-allocated pinned buffer pool slots
    const pager: IPageProvider = {
      allocateNewPage: () => {
        if (allocCursor < preAllocatedPages.length) {
          return preAllocatedPages[allocCursor++];
        }
        const currentTotal = page1View.getUint32(12, true);
        const newPageId = currentTotal + 1;
        page1View.setUint32(12, newPageId, true);
        this.pool.markDirty(0);
        return newPageId;
      },
      getPageBytes: (pageId: number) => {
        let slot = this.pool.getResidentSlot(pageId);
        if (slot === -1) {
          slot = pageId <= this.pool.slotCount ? pageId - 1 : 1;
          this.pool.assignSlot(slot, pageId);
        }
        return this.pool.getPageBytesInSlot(slot);
      },
      markPageDirty: (pageId: number) => {
        const slot = this.pool.getResidentSlot(pageId);
        if (slot !== -1) {
          this.pool.markDirty(slot);
        }
      },
    };

    let table: TableMeta;
    try {
      const extraFlags = options?.system ? TableFlag.SYSTEM : 0;
      table = catalog_create_table(page1View, pager, name, columns, extraFlags);
    } catch (err) {
      for (const pId of preAllocatedPages) {
        this.driver.forceUnpinPage(pId);
        await this.driver.freePage(pId, true);
      }
      throw err;
    }

    // Unpin data root page and PK index root page (column catalog pages stay permanently pinned)
    this.driver.unpinPage(table.rootPageId);
    for (const idx of table.indexes ?? []) {
      if (idx.rootPageId > 1) {
        this.driver.unpinPage(idx.rootPageId);
      }
    }

    // Ensure column catalog pages for this new table remain permanently pinned
    let catPageId = table.colCatalogPageId;
    while (catPageId !== 0) {
      const slot = await this.driver.acquirePage(catPageId);
      if (!this.pool.isSlotPinned(slot)) {
        this.pool.pinSlot(slot);
      }
      const header = catalog_read_page_header(
        this.pool.getSlotDataView(slot),
        0,
      );
      catPageId = header.nextColCatalogPageId;
    }

    // Flush modified pages if autocommit (not in transaction)
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }
    this.tableMetaCache.delete(name.toLowerCase());
    this.tableTailPages.set(table.tableId, table.rootPageId);
    if (table.pkRootPageId) {
      this.indexTailPages.set(table.pkRootPageId, table.pkRootPageId);
    }
    return table;
  }

  getTable(tableName: string): Promise<TableMeta> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, tableName);
    const promise = this.coordinator.leaseQueue.enqueue(
      () => this._getTableInternal(tableName),
      this.currentLeaseId ?? undefined,
    );
    return trackLiveQueryPromise(promise, callerTracker);
  }

  private async _getTableInternal(tableName: string): Promise<TableMeta> {
    const key = tableName.toLowerCase();
    const page1View = this.pool.getSlotDataView(0);
    const residentPager = this.getResidentCatalogPager();
    const cached = this.tableMetaCache.get(key);
    if (
      cached &&
      (cached.name === tableName ||
        catalog_find_table_slot(page1View, tableName, residentPager) === -1)
    ) {
      return cached;
    }

    const slotIdx = catalog_find_table_slot(page1View, tableName, residentPager);

    if (slotIdx === -1) {
      throw new TableNotFoundError(tableName);
    }

    const desc = catalog_read_table_descriptor(page1View, slotIdx, residentPager)!;
    let catPageId = desc.colCatalogPageId;

    while (catPageId !== 0) {
      await this.driver.acquirePage(catPageId);
      const slot = this.pool.getResidentSlot(catPageId);
      const header = catalog_read_page_header(
        this.pool.getSlotDataView(slot),
        0,
      );
      catPageId = header.nextColCatalogPageId;
    }

    const meta = catalog_load_table_meta(page1View, residentPager, tableName);
    this.tableMetaCache.set(key, meta);
    return meta;
  }

  listTables(options?: ListTablesOptions): Promise<TableMeta[]> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, "*");
    const includeSystem = options?.includeSystem === true;
    const promise = this.coordinator.leaseQueue.enqueue(async () => {
      const page1View = this.pool.getSlotDataView(0);
      const residentPager = this.getResidentCatalogPager();
      const descriptors = catalog_list_table_descriptors(
        page1View,
        residentPager,
      );
      const tables: TableMeta[] = [];

      for (const desc of descriptors) {
        if (!includeSystem && (desc.flags & TableFlag.SYSTEM) !== 0) {
          continue;
        }
        tables.push(await this._getTableInternal(desc.name));
      }

      return tables;
    }, this.currentLeaseId ?? undefined);
    return trackLiveQueryPromise(promise, callerTracker);
  }

  hasTable(tableName: string): Promise<boolean> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, tableName);
    const promise = this.coordinator.leaseQueue.enqueue(
      () => this._hasTableInternal(tableName),
      this.currentLeaseId ?? undefined,
    );
    return trackLiveQueryPromise(promise, callerTracker);
  }

  private async _hasTableInternal(tableName: string): Promise<boolean> {
    const key = tableName.toLowerCase();
    if (this.tableMetaCache.has(key)) {
      return true;
    }
    const page1View = this.pool.getSlotDataView(0);
    const residentPager = this.getResidentCatalogPager();
    const slotIdx = catalog_find_table_slot(page1View, tableName, residentPager);
    if (slotIdx !== -1) return true;
    const descriptors = catalog_list_table_descriptors(page1View, residentPager);
    return descriptors.some((desc) => desc.name.toLowerCase() === key);
  }

  getTableNames(options?: ListTablesOptions): Promise<string[]> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, "*");
    const includeSystem = options?.includeSystem === true;
    const promise = this.coordinator.leaseQueue.enqueue(async () => {
      const page1View = this.pool.getSlotDataView(0);
      const residentPager = this.getResidentCatalogPager();
      const descriptors = catalog_list_table_descriptors(
        page1View,
        residentPager,
      );
      return descriptors
        .filter((desc) => includeSystem || (desc.flags & TableFlag.SYSTEM) === 0)
        .map((desc) => desc.name);
    }, this.currentLeaseId ?? undefined);
    return trackLiveQueryPromise(promise, callerTracker);
  }

  hasColumn(tableName: string, columnName: string): Promise<boolean> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, tableName);
    const promise = this.coordinator.leaseQueue.enqueue(async () => {
      const has = await this._hasTableInternal(tableName);
      if (!has) return false;
      const table = await this._getTableInternal(tableName);
      return table.hasColumn(columnName);
    }, this.currentLeaseId ?? undefined);
    return trackLiveQueryPromise(promise, callerTracker);
  }

  hasIndex(
    tableName: string,
    indexNameOrColumns: string | string[],
  ): Promise<boolean> {
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this, tableName);
    const promise = this.coordinator.leaseQueue.enqueue(async () => {
      const has = await this._hasTableInternal(tableName);
      if (!has) return false;
      const table = await this._getTableInternal(tableName);
      return table.hasIndex(indexNameOrColumns);
    }, this.currentLeaseId ?? undefined);
    return trackLiveQueryPromise(promise, callerTracker);
  }

  private static readonly _ovTextEncoder = new TextEncoder();
  private static readonly _ovTextDecoder = new TextDecoder();

  private _validateIndexKeySize(
    indexName: string,
    keyType: DataType,
    keyVal: any,
  ): void {
    if (keyVal === null || keyVal === undefined) return;
    let byteLen = 0;
    if (keyType === DataType.TEXT) {
      const str = String(keyVal);
      if (str.length * 3 <= MAX_INDEX_KEY_SIZE) return;
      byteLen = WebDB._ovTextEncoder.encode(str).byteLength;
    } else if (keyType === DataType.BLOB) {
      byteLen =
        keyVal instanceof Uint8Array
          ? keyVal.byteLength
          : new Uint8Array(keyVal as any).byteLength;
    } else {
      return;
    }
    if (byteLen > MAX_INDEX_KEY_SIZE) {
      throw new IndexKeySizeExceededError(
        indexName,
        byteLen,
        MAX_INDEX_KEY_SIZE,
      );
    }
  }

  private async _writeOverflowChain(data: Uint8Array): Promise<number> {
    let remaining = data.byteLength;
    let offset = 0;
    let firstPageId = 0;
    let prevPageId = 0;

    while (remaining > 0) {
      const chunkLen = Math.min(remaining, OVERFLOW_PAYLOAD_SIZE);
      const newPageId = await this.driver.allocateAndPinPage();
      const slot = this.pool.getResidentSlot(newPageId);
      try {
        const view = this.pool.getSlotDataView(slot);
        page_init_overflow(view, 0, chunkLen, 0);
        new Uint8Array(
          view.buffer,
          view.byteOffset + OVERFLOW_HEADER_SIZE,
          chunkLen,
        ).set(data.subarray(offset, offset + chunkLen));
        this.pool.markDirty(slot);
      } finally {
        this.pool.unpinSlot(slot);
      }

      if (prevPageId !== 0) {
        const prevSlot = await this.driver.acquirePage(prevPageId);
        const prevView = this.pool.getSlotDataView(prevSlot);
        page_set_overflow_next_page_id(prevView, 0, newPageId);
        this.pool.markDirty(prevSlot);
      } else {
        firstPageId = newPageId;
      }

      prevPageId = newPageId;
      offset += chunkLen;
      remaining -= chunkLen;
    }

    return firstPageId;
  }

  private async _readOverflowChain(
    firstPageId: number,
    totalLen: number,
    strict: boolean = false,
  ): Promise<Uint8Array> {
    if (totalLen === 0) {
      return new Uint8Array(0);
    }
    if (firstPageId <= 1) {
      if (strict) {
        throw new CorruptPageError(firstPageId, totalLen, 0);
      }
      return new Uint8Array(0);
    }
    const result = new Uint8Array(totalLen);
    let copied = 0;
    let currPageId = firstPageId;
    const visited = new Set<number>();

    while (currPageId > 1 && copied < totalLen) {
      if (visited.has(currPageId)) {
        if (strict) {
          throw new CorruptPageError(currPageId, totalLen, copied);
        }
        break;
      }
      visited.add(currPageId);
      const slot = await this.driver.acquirePage(currPageId);
      const view = this.pool.getSlotDataView(slot);
      if (page_get_type(view, 0) !== PAGE_TYPE_OVERFLOW) {
        if (strict) {
          throw new CorruptPageError(currPageId, PAGE_TYPE_OVERFLOW, page_get_type(view, 0));
        }
        break;
      }
      const chunkLen = Math.min(
        page_get_overflow_chunk_size(view, 0),
        OVERFLOW_PAYLOAD_SIZE,
        totalLen - copied,
      );
      const nextPageId = page_get_overflow_next_page_id(view, 0);
      if (chunkLen > 0) {
        result.set(
          new Uint8Array(
            view.buffer,
            view.byteOffset + OVERFLOW_HEADER_SIZE,
            chunkLen,
          ),
          copied,
        );
        copied += chunkLen;
      } else if (strict) {
        throw new CorruptPageError(currPageId, totalLen, copied);
      }
      currPageId = nextPageId;
    }

    if (copied !== totalLen) {
      if (strict) {
        throw new CorruptPageError(firstPageId, totalLen, copied);
      }
      return result.subarray(0, copied);
    }
    return result;
  }

  private async _freeOverflowChain(firstPageId: number): Promise<void> {
    let currPageId = firstPageId;
    const visited = new Set<number>();
    while (currPageId > 1 && !visited.has(currPageId)) {
      visited.add(currPageId);
      const slot = await this.driver.acquirePage(currPageId);
      const view = this.pool.getSlotDataView(slot);
      if (page_get_type(view, 0) !== PAGE_TYPE_OVERFLOW) {
        break;
      }
      const nextPageId = page_get_overflow_next_page_id(view, 0);
      this.driver.forceUnpinPage(currPageId);
      await this.driver.freePage(currPageId, true);
      currPageId = nextPageId;
    }
  }

  private async _serializeRowWithOverflow(
    columns: ColumnMeta[],
    values: DbRow,
  ): Promise<Uint8Array> {
    const spills = page_prepare_row_overflow(columns, values);
    if (!spills) {
      return page_serialize_row(columns, values);
    }
    const overflowMap = new Map<string, OverflowRef>();
    for (let i = 0; i < spills.length; i++) {
      const s = spills[i];
      const firstPageId = await this._writeOverflowChain(s.bytes);
      overflowMap.set(s.colName, {
        firstPageId,
        totalLen: s.bytes.byteLength,
      });
    }
    return page_serialize_row(columns, values, overflowMap);
  }

  private async _deserializeRowWithOverflow(
    columns: ColumnMeta[],
    view: DataView,
    recordOffset: number,
    selectedCols?: Set<string>,
    strict: boolean = false,
    allowArenaRef: boolean = false,
    arenaBaseOffset: number = 0,
  ): Promise<DbRow> {
    if (
      recordOffset < 0 ||
      recordOffset >= view.byteLength ||
      (view.getUint8(recordOffset) & ROW_FLAG_HAS_OVERFLOW) === 0
    ) {
      return page_deserialize_row(
        columns,
        view,
        recordOffset,
        selectedCols,
        undefined,
        allowArenaRef,
        arenaBaseOffset,
      );
    }
    const descriptors: OverflowDescriptorInfo[] = [];
    const row = page_deserialize_row(
      columns,
      view,
      recordOffset,
      selectedCols,
      descriptors,
      allowArenaRef,
      arenaBaseOffset,
    );
    if (!row || descriptors.length === 0) {
      return row;
    }
    for (let i = 0; i < descriptors.length; i++) {
      const d = descriptors[i];
      const bytes = await this._readOverflowChain(
        d.firstPageId,
        d.totalLen,
        strict,
      );
      row[d.colName] = d.isText ? WebDB._ovTextDecoder.decode(bytes) : bytes;
    }
    return row;
  }

  private async freeTableTreePages(
    rootPageId: number,
    columns?: ColumnMeta[],
  ): Promise<void> {
    if (rootPageId <= 1) return;

    const toFree: number[] = [];
    const visited = new Set<number>();
    const queue = [rootPageId];

    while (queue.length > 0) {
      const pId = queue.shift()!;
      if (pId <= 1 || visited.has(pId)) continue;
      visited.add(pId);

      const slot = await this.driver.acquirePage(pId);
      const view = this.pool.getSlotDataView(slot);
      const pType = page_get_type(view, 0);

      // If page is already free, unpin resident slot if any and do not traverse or re-free
      if (pType === PAGE_TYPE_FREE) {
        this.driver.forceUnpinPage(pId);
        continue;
      }

      // Only free and traverse actual table/index/overflow pages; never free catalog pages or unknown page types
      if (
        pType !== PAGE_TYPE_TABLE_INTERIOR &&
        pType !== PAGE_TYPE_INDEX_INTERIOR &&
        pType !== PAGE_TYPE_LEAF_DATA &&
        pType !== PAGE_TYPE_INDEX_LEAF &&
        pType !== PAGE_TYPE_OVERFLOW
      ) {
        continue;
      }

      toFree.push(pId);

      if (pType === PAGE_TYPE_OVERFLOW) {
        const nextOvId = page_get_overflow_next_page_id(view, 0);
        if (nextOvId > 1 && !visited.has(nextOvId)) {
          queue.push(nextOvId);
        }
      } else if (
        pType === PAGE_TYPE_TABLE_INTERIOR ||
        pType === PAGE_TYPE_INDEX_INTERIOR
      ) {
        const cellCount = page_get_cell_count(view, 0);
        for (let i = 0; i < cellCount; i++) {
          const off = page_get_cell_offset(view, 0, i);
          if (off > 0 && off + 4 <= PAGE_SIZE) {
            const childId = view.getUint32(off, true);
            if (childId > 1 && !visited.has(childId)) {
              queue.push(childId);
            }
          }
        }
        const rightChildId = page_get_next_page_id(view, 0);
        if (rightChildId > 1 && !visited.has(rightChildId)) {
          queue.push(rightChildId);
        }
      } else if (
        pType === PAGE_TYPE_LEAF_DATA ||
        pType === PAGE_TYPE_INDEX_LEAF
      ) {
        if (pType === PAGE_TYPE_LEAF_DATA && columns) {
          const cellCount = page_get_cell_count(view, 0);
          for (let i = 0; i < cellCount; i++) {
            const off = page_get_cell_offset(view, 0, i);
            const ovIds = page_extract_overflow_descriptors(columns, view, off);
            for (let j = 0; j < ovIds.length; j++) {
              if (!visited.has(ovIds[j])) {
                queue.push(ovIds[j]);
              }
            }
          }
        }
        const nextId = page_get_next_page_id(view, 0);
        if (nextId > 1 && !visited.has(nextId)) {
          queue.push(nextId);
        }
      }
    }

    for (const pId of toFree) {
      this.driver.forceUnpinPage(pId);
      await this.driver.freePage(pId, true);
    }
  }

  async dropTable(tableName: string): Promise<void> {
    this.assertWritable("dropTable");
    return this.coordinator.leaseQueue.enqueue(
      () => this._dropTableInternal(tableName),
      this.currentLeaseId ?? undefined,
    );
  }

  async dropTableIfExists(tableName: string): Promise<boolean> {
    return this.coordinator.leaseQueue.enqueue(
      () => this._dropTableIfExistsInternal(tableName),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _dropTableIfExistsInternal(
    tableName: string,
  ): Promise<boolean> {
    const exists = await this._hasTableInternal(tableName);
    if (!exists) {
      return false;
    }
    this.assertWritable("dropTable");
    await this._dropTableInternal(tableName);
    return true;
  }

  private async _dropTableInternal(tableName: string): Promise<void> {
    const page1View = this.pool.getSlotDataView(0);
    const residentPager = this.getResidentCatalogPager();
    const slotIdx = catalog_find_table_slot(page1View, tableName, residentPager);
    if (slotIdx === -1) {
      throw new TableNotFoundError(tableName);
    }

    const desc = catalog_read_table_descriptor(page1View, slotIdx, residentPager)!;
    this.tableMetaCache.delete(tableName.toLowerCase());
    this.tableTailPages.delete(desc.tableId);
    let tableColumns: ColumnMeta[] | undefined;
    try {
      const meta = await this._getTableInternal(tableName);
      tableColumns = meta.columns;
      this.tableMetaCache.delete(tableName.toLowerCase());
    } catch {
      // Ignore if catalog is partially corrupt during forced cleanup
    }

    // 1a. Free embedded primary key index tree if present
    if (desc.pkRootPageId && desc.pkRootPageId > 1) {
      await this.freeTableTreePages(desc.pkRootPageId);
      this.indexTailPages.delete(desc.pkRootPageId);
    }

    // 1b. Cascade drop all secondary indexes belonging to this table (across Page 1 & overflow pages)
    const totalIdxSlots = catalog_get_index_slot_capacity(page1View);
    for (let slot = 0; slot < totalIdxSlots; slot++) {
      const idx = catalog_read_index_descriptor(page1View, slot);
      if (
        idx &&
        (idx.tableId === desc.tableId ||
          (idx.tableId === 0 &&
            (idx.name
              .toLowerCase()
              .startsWith(`idx_${tableName.toLowerCase()}_`) ||
              idx.name.toLowerCase() === `pk_${tableName.toLowerCase()}`)))
      ) {
        if (idx.rootPageId > 1 && idx.rootPageId !== desc.pkRootPageId) {
          await this.freeTableTreePages(idx.rootPageId);
          this.indexTailPages.delete(idx.rootPageId);
        }
        catalog_delete_index_descriptor(page1View, slot);
      }
    }

    // 2. Free all data pages belonging to this table
    if (desc.rootPageId > 1) {
      await this.freeTableTreePages(desc.rootPageId, tableColumns);
    }

    // 3. Free all column catalog pages belonging to this table
    let curCatPageId = desc.colCatalogPageId;
    const visitedCatPages = new Set<number>();
    while (curCatPageId > 1 && !visitedCatPages.has(curCatPageId)) {
      visitedCatPages.add(curCatPageId);
      const slot = await this.driver.acquirePage(curCatPageId);
      const view = this.pool.getSlotDataView(slot);
      const pType = page_get_type(view, 0);
      if (pType === PAGE_TYPE_FREE) {
        this.driver.forceUnpinPage(curCatPageId);
        break;
      }
      if (pType !== PAGE_TYPE_CATALOG_PAGE) {
        break;
      }
      const header = catalog_read_page_header(view, 0);
      const nextId = header.nextColCatalogPageId;
      this.driver.forceUnpinPage(curCatPageId);
      await this.driver.freePage(curCatPageId, true);
      curCatPageId = nextId;
    }

    // 4. Clear table descriptor in Page 1
    catalog_delete_table_descriptor(page1View, slotIdx);
    catalog_increment_schema_version(page1View);
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    if (this.vmCtx.table?.name.toLowerCase() === tableName.toLowerCase()) {
      this.vmCtx.table = null;
    }
  }

  async renameTable(oldName: string, newName: string): Promise<TableMeta> {
    this.assertWritable("renameTable");
    return this.coordinator.leaseQueue.enqueue(
      () => this._renameTableInternal(oldName, newName),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _renameTableInternal(
    oldName: string,
    newName: string,
  ): Promise<TableMeta> {
    this.validateIdentifier(newName, "Table name");
    const page1View = this.pool.getSlotDataView(0);
    const slotIdx = catalog_find_table_slot(page1View, oldName);
    if (slotIdx === -1) {
      throw new TableNotFoundError(oldName);
    }

    if (oldName === newName) {
      return this._getTableInternal(newName);
    }

    if (catalog_find_table_slot(page1View, newName) !== -1) {
      throw new TableAlreadyExistsError(newName);
    }

    const desc = catalog_read_table_descriptor(page1View, slotIdx)!;
    desc.name = newName;
    catalog_write_table_descriptor(page1View, slotIdx, desc);

    // Update auto-generated PK and secondary index names belonging to this table
    const oldPkName = `pk_${oldName}`;
    const oldIdxPrefix = `idx_${oldName}_`;
    const totalIdxSlots = catalog_get_index_slot_capacity(page1View);
    for (let i = 0; i < totalIdxSlots; i++) {
      const idx = catalog_read_index_descriptor(page1View, i);
      if (idx && idx.tableId === desc.tableId) {
        let updatedName: string | null = null;
        if (idx.name === oldPkName) {
          updatedName = `pk_${newName}`;
        } else if (idx.name.startsWith(oldIdxPrefix)) {
          updatedName = `idx_${newName}_${idx.name.slice(oldIdxPrefix.length)}`;
        }
        if (
          updatedName &&
          updatedName.length <= MAX_NAME_LENGTH &&
          !catalog_find_index_by_name(page1View, updatedName)
        ) {
          idx.name = updatedName;
          catalog_write_index_descriptor(page1View, i, idx);
        }
      }
    }

    catalog_increment_schema_version(page1View);
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);

    this.tableMetaCache.delete(oldName.toLowerCase());
    this.tableMetaCache.delete(newName.toLowerCase());
    if (this.vmCtx.table?.name.toLowerCase() === oldName.toLowerCase()) {
      this.vmCtx.table = null;
    }

    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return this._getTableInternal(newName);
  }

  async renameColumn(
    tableName: string,
    oldColumnName: string,
    newColumnName: string,
  ): Promise<TableMeta> {
    this.assertWritable("renameColumn");
    return this.coordinator.leaseQueue.enqueue(
      () => this._renameColumnInternal(tableName, oldColumnName, newColumnName),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _renameColumnInternal(
    tableName: string,
    oldColumnName: string,
    newColumnName: string,
  ): Promise<TableMeta> {
    this.validateIdentifier(newColumnName, "Column name");
    const table = await this._getTableInternal(tableName);
    const colIdx = table.columns.findIndex((c) => c.name === oldColumnName);
    if (colIdx === -1) {
      throw new ColumnNotFoundError(oldColumnName, tableName);
    }

    if (oldColumnName === newColumnName) {
      return table;
    }

    if (
      table.columns.some((c, idx) => idx !== colIdx && c.name === newColumnName)
    ) {
      throw new ColumnAlreadyExistsError(newColumnName, tableName);
    }

    const { pageChainIdx, colIdxInPage } = catalog_map_column_location(colIdx);
    let catPageId = table.colCatalogPageId;
    for (let p = 0; p < pageChainIdx; p++) {
      const slot = await this.driver.acquirePage(catPageId);
      const header = catalog_read_page_header(
        this.pool.getSlotDataView(slot),
        0,
      );
      catPageId = header.nextColCatalogPageId;
    }

    const catSlot = await this.driver.acquirePage(catPageId);
    const catView = this.pool.getSlotDataView(catSlot);
    const updatedCol: ColumnMeta = {
      ...table.columns[colIdx],
      name: newColumnName,
    };
    catalog_write_column_meta(catView, 0, colIdxInPage, updatedCol);
    const chk = computePageChecksum(this.pool.getPageBytesInSlot(catSlot));
    catView.setUint32(12, chk, true);
    this.pool.markDirty(catSlot);

    const page1View = this.pool.getSlotDataView(0);
    catalog_increment_schema_version(page1View);
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);

    this.tableMetaCache.delete(tableName.toLowerCase());
    if (this.vmCtx.table?.name.toLowerCase() === tableName.toLowerCase()) {
      this.vmCtx.table = null;
    }

    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return this._getTableInternal(tableName);
  }

  async addColumn(
    tableName: string,
    column: ColumnDefinition,
    options?: { defaultValue?: DbValue } | DbValue,
  ): Promise<TableMeta> {
    this.assertWritable("addColumn");
    this.validateIdentifier(column.name, "Column name");
    const defaultVal: DbValue =
      options !== undefined &&
      options !== null &&
      typeof options === "object" &&
      !("byteLength" in options) &&
      (options as any).defaultValue !== undefined
        ? (options as { defaultValue?: DbValue }).defaultValue!
        : (column as any).defaultValue !== undefined
          ? (column as any).defaultValue
          : options !== undefined &&
              (typeof options !== "object" ||
                options === null ||
                options instanceof Uint8Array ||
                !("defaultValue" in options))
            ? (options as DbValue)
            : null;

    return this._executeTableRebuildAtomic(tableName, (table) => {
      if (table.columns.some((c) => c.name === column.name)) {
        throw new ColumnAlreadyExistsError(column.name, tableName);
      }
      if (table.columns.length + 1 > MAX_COLUMNS_PER_TABLE) {
        throw new TooManyColumnsError(
          table.columns.length + 1,
          MAX_COLUMNS_PER_TABLE,
        );
      }

      const rawFlags =
        typeof (column as any).flags === "number" ? (column as any).flags : 0;
      const isPk =
        !!column.primaryKey ||
        !!column.flags?.primaryKey ||
        (rawFlags & ColumnFlag.PRIMARY_KEY) !== 0;
      const isAutoInc =
        !!column.autoInc ||
        !!column.flags?.autoInc ||
        (rawFlags & ColumnFlag.AUTO_INC) !== 0;
      const isIndexed =
        !!column.indexed ||
        !!column.flags?.indexed ||
        (rawFlags & ColumnFlag.INDEXED) !== 0;

      if (
        isPk &&
        table.columns.some((c) => (c.flags & ColumnFlag.PRIMARY_KEY) !== 0)
      ) {
        throw new Error(
          `Cannot add a PRIMARY KEY column "${column.name}" to table "${tableName}" because it already has a primary key`,
        );
      }

      const existingColDefs: ColumnDefinition[] = table.columns.map((c) => ({
        name: c.name,
        type: c.type,
        flags: {
          primaryKey: (c.flags & ColumnFlag.PRIMARY_KEY) !== 0,
          notNull: (c.flags & ColumnFlag.NOT_NULL) !== 0,
          indexed: (c.flags & ColumnFlag.INDEXED) !== 0,
          autoInc: (c.flags & ColumnFlag.AUTO_INC) !== 0,
        },
      }));

      return {
        newColumns: [...existingColDefs, column],
        transformRow: (row: DbRow) => {
          const nextRow: DbRow = { ...row };
          if (!isAutoInc || defaultVal !== null) {
            nextRow[column.name] = defaultVal;
          }
          return nextRow;
        },
        keepIndex: () => true,
        newAutoIndexCol: isIndexed && !isPk ? column.name : undefined,
      };
    });
  }

  async addColumnIfNotExists(
    tableName: string,
    column: ColumnDefinition,
    optionsOrDefaultValue?: { defaultValue?: DbValue } | DbValue,
  ): Promise<TableMeta> {
    const table = await this.getTable(tableName);
    if (table.hasColumn(column.name)) {
      return table;
    }
    return this.addColumn(tableName, column, optionsOrDefaultValue);
  }

  async dropColumn(tableName: string, columnName: string): Promise<TableMeta> {
    this.assertWritable("dropColumn");
    this.validateIdentifier(columnName, "Column name");

    return this._executeTableRebuildAtomic(tableName, (table) => {
      const colIdx = table.columns.findIndex((c) => c.name === columnName);
      if (colIdx === -1) {
        throw new ColumnNotFoundError(columnName, tableName);
      }
      if (table.columns.length <= 1) {
        throw new CannotDropColumnError(
          `Cannot drop column "${columnName}" from table "${tableName}": table must have at least one column`,
        );
      }

      const targetCol = table.columns[colIdx];
      if ((targetCol.flags & ColumnFlag.PRIMARY_KEY) !== 0) {
        throw new CannotDropColumnError(
          `Cannot drop PRIMARY KEY column "${columnName}" from table "${tableName}"`,
        );
      }

      const newColumns: ColumnDefinition[] = table.columns
        .filter((c) => c.name !== columnName)
        .map((c) => ({
          name: c.name,
          type: c.type,
          flags: {
            primaryKey: (c.flags & ColumnFlag.PRIMARY_KEY) !== 0,
            notNull: (c.flags & ColumnFlag.NOT_NULL) !== 0,
            indexed: (c.flags & ColumnFlag.INDEXED) !== 0,
            autoInc: (c.flags & ColumnFlag.AUTO_INC) !== 0,
          },
        }));

      return {
        newColumns,
        transformRow: (row: DbRow) => {
          const nextRow: DbRow = { ...row };
          delete nextRow[columnName];
          return nextRow;
        },
        keepIndex: (colNames: string[]) => !colNames.includes(columnName),
      };
    });
  }

  async dropColumnIfExists(
    tableName: string,
    columnName: string,
  ): Promise<TableMeta> {
    const table = await this.getTable(tableName);
    if (!table.hasColumn(columnName)) {
      return table;
    }
    return this.dropColumn(tableName, columnName);
  }

  async alterTable(
    tableName: string,
    operation: AlterTableOperation,
  ): Promise<TableMeta> {
    switch (operation.type) {
      case "renameTable":
        return this.renameTable(tableName, operation.newName);
      case "renameColumn":
        return this.renameColumn(tableName, operation.from, operation.to);
      case "addColumn":
        return this.addColumn(tableName, operation.column, {
          defaultValue: operation.defaultValue,
        });
      case "addColumnIfNotExists":
        return this.addColumnIfNotExists(tableName, operation.column, {
          defaultValue: operation.defaultValue,
        });
      case "dropColumn":
        return this.dropColumn(tableName, operation.column);
      case "dropColumnIfExists":
        return this.dropColumnIfExists(tableName, operation.column);
      default:
        throw new Error(
          `Unsupported alterTable operation: ${(operation as any)?.type}`,
        );
    }
  }

  private async _executeTableRebuildAtomic(
    tableName: string,
    prepare: (table: TableMeta) => {
      newColumns: ColumnDefinition[];
      transformRow: (row: DbRow) => DbRow;
      keepIndex: (colNames: string[]) => boolean;
      newAutoIndexCol?: string;
    },
  ): Promise<TableMeta> {
    if (!this.coordinator.isInTransaction()) {
      return this.transaction((tx) =>
        tx._rebuildTableSchemaInternal(tableName, prepare),
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const savepoint = await this.coordinator.captureSavepoint();
      try {
        return await this._rebuildTableSchemaInternal(tableName, prepare);
      } catch (err) {
        this.tableMetaCache.clear();
        this.tableTailPages.clear();
        this.indexTailPages.clear();
        await this.coordinator.restoreSavepoint(savepoint, true);
        throw err;
      }
    }, this.currentLeaseId ?? undefined);
  }

  private async _rebuildTableSchemaInternal(
    tableName: string,
    prepare: (table: TableMeta) => {
      newColumns: ColumnDefinition[];
      transformRow: (row: DbRow) => DbRow;
      keepIndex: (colNames: string[]) => boolean;
      newAutoIndexCol?: string;
    },
  ): Promise<TableMeta> {
    const table = await this._getTableInternal(tableName);
    const { newColumns, transformRow, keepIndex, newAutoIndexCol } =
      prepare(table);

    // 1. Read all existing rows across the table's data pages
    const migratedRows: DbRow[] = [];
    const visitedPages = new Set<number>();
    let currentPageId = table.rootPageId;
    let prevPageId = 0;
    while (currentPageId > 1 && !visitedPages.has(currentPageId)) {
      visitedPages.add(currentPageId);
      let pageSlot = await this.driver.acquirePage(currentPageId);
      let pageView = this.pool.getSlotDataView(pageSlot);
      if (page_get_type(pageView, 0) !== PAGE_TYPE_LEAF_DATA) {
        if (prevPageId > 1) {
          const prevSlot = await this.driver.acquirePage(prevPageId);
          const prevView = this.pool.getSlotDataView(prevSlot);
          page_set_next_page_id(prevView, 0, 0);
          this.pool.markDirty(prevSlot);
        }
        break;
      }
      const cellCount = page_get_cell_count(pageView, 0);
      const nextPageId = page_get_next_page_id(pageView, 0);

      const pageRows: DbRow[] = [];
      for (let i = 0; i < cellCount; i++) {
        pageSlot = await this.driver.acquirePage(currentPageId);
        pageView = this.pool.getSlotDataView(pageSlot);
        const cellOffset = page_get_cell_offset(pageView, 0, i);
        const row = await this._deserializeRowWithOverflow(
          table.columns,
          pageView,
          cellOffset,
        );
        if (row) {
          pageRows.push(transformRow(row));
        }
      }

      // If a non-empty page yielded zero valid rows for this table's schema, it is a cross-linked foreign page:
      // unlink it from the previous page so `_dropTableInternal` does not free another table's page.
      if (cellCount > 0 && pageRows.length === 0) {
        if (prevPageId > 1) {
          const prevSlot = await this.driver.acquirePage(prevPageId);
          const prevView = this.pool.getSlotDataView(prevSlot);
          page_set_next_page_id(prevView, 0, 0);
          this.pool.markDirty(prevSlot);
        }
        break;
      }

      for (let i = 0; i < pageRows.length; i++) {
        migratedRows.push(pageRows[i]);
      }

      if (nextPageId > 1 && visitedPages.has(nextPageId)) {
        pageSlot = await this.driver.acquirePage(currentPageId);
        pageView = this.pool.getSlotDataView(pageSlot);
        page_set_next_page_id(pageView, 0, 0);
        this.pool.markDirty(pageSlot);
        break;
      }

      prevPageId = currentPageId;
      currentPageId = nextPageId;
    }

    // 2. Capture autoIncNext and surviving secondary indexes
    const savedAutoIncNext = table.autoIncNext;
    const page1View = this.pool.getSlotDataView(0);
    const existingIndexes = catalog_list_table_indexes(
      page1View,
      table.tableId,
    );
    const survivingSecondaryIndexes: Array<{
      name: string;
      colNames: string[];
      unique: boolean;
    }> = [];

    for (const idx of existingIndexes) {
      if ((idx.flags & IndexFlag.PRIMARY) !== 0) continue;
      const colNames = idx.columnIndices
        .slice(0, idx.columnCount)
        .map((cIdx) => table.columns[cIdx]?.name)
        .filter((n): n is string => typeof n === "string");
      if (colNames.length === idx.columnCount && keepIndex(colNames)) {
        survivingSecondaryIndexes.push({
          name: idx.name,
          colNames,
          unique: (idx.flags & IndexFlag.UNIQUE) !== 0,
        });
      }
    }

    // 3. Drop old table and recreate with the new column layout
    await this._dropTableInternal(tableName);
    await this._createTableInternal(tableName, newColumns);

    // 4. Recreate surviving secondary indexes
    for (const idxSpec of survivingSecondaryIndexes) {
      await this._createIndexInternal(tableName, idxSpec.colNames, {
        name: idxSpec.name,
        unique: idxSpec.unique,
      });
    }

    if (
      newAutoIndexCol &&
      !survivingSecondaryIndexes.some(
        (idx) =>
          idx.colNames.length === 1 && idx.colNames[0] === newAutoIndexCol,
      )
    ) {
      await this._createIndexInternal(tableName, newAutoIndexCol);
    }

    // 5. Re-insert migrated rows
    if (migratedRows.length > 0) {
      await this._insertManyInternal(tableName, migratedRows, false);
    }

    // 6. Restore autoIncNext sequence if needed
    const newSlotIdx = catalog_find_table_slot(page1View, tableName);
    if (newSlotIdx !== -1) {
      const newDesc = catalog_read_table_descriptor(page1View, newSlotIdx)!;
      if (savedAutoIncNext > newDesc.autoIncNext) {
        newDesc.autoIncNext = savedAutoIncNext;
        catalog_write_table_descriptor(page1View, newSlotIdx, newDesc);
        catalog_update_page1_checksum(page1View);
        this.pool.markDirty(0);
      }
    }

    this.tableMetaCache.delete(tableName.toLowerCase());
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return this._getTableInternal(tableName);
  }

  async createIndex(
    tableName: string,
    columns: string | string[],
    options?: IndexOptions,
  ): Promise<void> {
    this.assertWritable("createIndex");
    return this.coordinator.leaseQueue.enqueue(
      () => this._createIndexInternal(tableName, columns, options),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _createIndexInternal(
    tableName: string,
    columns: string | string[],
    options?: IndexOptions,
  ): Promise<void> {
    const table = await this._getTableInternal(tableName);
    const colNames = Array.isArray(columns) ? columns : [columns];

    if (colNames.length === 0) {
      throw new Error(
        `At least one column must be specified for createIndex on table "${tableName}"`,
      );
    }
    if (colNames.length > 8) {
      throw new Error(
        `Maximum 8 columns allowed per index (requested ${colNames.length})`,
      );
    }

    const colIndices: number[] = [];
    for (const name of colNames) {
      const idx = table.columns.findIndex((c) => c.name === name);
      if (idx === -1) {
        throw new ColumnNotFoundError(name, tableName);
      }
      colIndices.push(idx);
    }

    const indexName = options?.name ?? `idx_${tableName}_${colNames.join("_")}`;

    const page1View = this.pool.getSlotDataView(0);

    // Prevent two indices with the same name across the catalog
    const existing = catalog_find_index_by_name(page1View, indexName);
    if (existing !== null) {
      throw new IndexAlreadyExistsError(indexName);
    }

    // Prevent creating the same index twice (same columns in the same order on the same table)
    const tableIndexes = catalog_list_table_indexes(page1View, table.tableId);
    const duplicateColIndex = tableIndexes.find((idx) => {
      if (idx.columnCount !== colIndices.length) return false;
      for (let i = 0; i < idx.columnCount; i++) {
        if (idx.columnIndices[i] !== colIndices[i]) return false;
      }
      return true;
    });
    if (duplicateColIndex) {
      throw new IndexAlreadyExistsError(duplicateColIndex.name || indexName);
    }

    // Allocate and initialize index root page
    const indexRootPageId = await this.driver.allocateAndPinPage();
    const indexSlot = this.pool.getResidentSlot(indexRootPageId);
    const indexView = this.pool.getSlotDataView(indexSlot);
    page_init_index_leaf(indexView, 0, 0);
    this.pool.markDirty(indexSlot);
    this.pool.unpinSlot(indexSlot);

    const isUnique = !!options?.unique;
    const seenUniqueKeys = isUnique
      ? new Set<string | number | bigint>()
      : null;

    let freeSlot: number;
    try {
      // Backfill: iterate all data pages and insert existing rows into new index
      let currentPageId = table.rootPageId;
      const visitedPages = new Set<number>();
      while (currentPageId > 1 && !visitedPages.has(currentPageId)) {
        visitedPages.add(currentPageId);
        let pageSlot = this.pool.getResidentSlot(currentPageId);
        if (pageSlot !== -1) {
          this.pool.setRefBit(pageSlot, 1);
        } else {
          pageSlot = await this.driver.acquirePage(currentPageId);
        }
        let pageView = this.pool.getSlotDataView(pageSlot);
        if (page_get_type(pageView, 0) !== PAGE_TYPE_LEAF_DATA) {
          break;
        }
        const cellCount = page_get_cell_count(pageView, 0);
        const nextPageId = page_get_next_page_id(pageView, 0);

        for (let i = 0; i < cellCount; i++) {
          pageSlot = this.pool.getResidentSlot(currentPageId);
          if (pageSlot !== -1) {
            this.pool.setRefBit(pageSlot, 1);
          } else {
            pageSlot = await this.driver.acquirePage(currentPageId);
          }
          pageView = this.pool.getSlotDataView(pageSlot);
          const cellOffset = page_get_cell_offset(pageView, 0, i);
          const row = await this._deserializeRowWithOverflow(
            table.columns,
            pageView,
            cellOffset,
          );
          if (row) {
            const rowid = (BigInt(currentPageId) << 16n) | BigInt(i);
            const { keyVal, keyType } = this.extractIndexKey(
              table.columns,
              { columnCount: colIndices.length, columnIndices: colIndices },
              row,
            );

            if (keyVal !== undefined && keyVal !== null) {
              this._validateIndexKeySize(indexName, keyType, keyVal);
              if (seenUniqueKeys !== null) {
                const setKey =
                  keyVal instanceof Uint8Array
                    ? Array.from(keyVal).join(",")
                    : keyVal;
                if (seenUniqueKeys.has(setKey)) {
                  throw new UniqueConstraintViolationError(
                    `Duplicate key value violates unique constraint "${indexName}" on table "${tableName}"`,
                  );
                }
                seenUniqueKeys.add(setKey);
              }

              await this.insertIntoIndex(
                indexRootPageId,
                keyType,
                keyVal,
                rowid,
                indexRootPageId,
              );
            }
          }
        }

        currentPageId = nextPageId;
      }

      freeSlot = catalog_find_free_index_slot(page1View);
      if (freeSlot === -1) {
        const overflowPageId = await this.driver.allocateAndPinPage();
        freeSlot = catalog_append_index_overflow_page(page1View, overflowPageId);
        if (freeSlot === -1) {
          throw new TooManyIndexesError(MAX_INDEXES_PAGE1 + 1, MAX_INDEXES_PAGE1);
        }
        this.pool.markDirty(0);
      }
    } catch (err) {
      await this.freeTableTreePages(indexRootPageId);
      this.indexTailPages.delete(indexRootPageId);
      throw err;
    }

    const finalIndexTailPageId =
      this.indexTailPages.get(indexRootPageId) ?? indexRootPageId;

    // Write index descriptor into catalog (Page 1 or overflow catalog page)
    const column_indices = [0, 0, 0, 0, 0, 0, 0, 0];
    const col_directions = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let k = 0; k < colIndices.length && k < 8; k++) {
      column_indices[k] = colIndices[k];
    }

    const flags = isUnique ? IndexFlag.UNIQUE : 0;
    catalog_write_index_descriptor(page1View, freeSlot, {
      indexId: freeSlot + 1,
      tableId: table.tableId,
      rootPageId: indexRootPageId,
      columnCount: colIndices.length,
      flags,
      columnIndices: column_indices,
      colDirections: col_directions,
      name: indexName,
      tailPageId: finalIndexTailPageId,
    });

    catalog_increment_schema_version(page1View);
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);
    this.tableMetaCache.delete(tableName.toLowerCase());
    this.indexTailPages.set(indexRootPageId, finalIndexTailPageId);
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }
  }

  async createIndexIfNotExists(
    tableName: string,
    columns: string | string[],
    options?: IndexOptions,
  ): Promise<void> {
    return this.coordinator.leaseQueue.enqueue(
      () => this._createIndexIfNotExistsInternal(tableName, columns, options),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _createIndexIfNotExistsInternal(
    tableName: string,
    columns: string | string[],
    options?: IndexOptions,
  ): Promise<void> {
    const table = await this._getTableInternal(tableName);
    const colNames = Array.isArray(columns) ? columns : [columns];
    const indexName = options?.name ?? `idx_${tableName}_${colNames.join("_")}`;

    const page1View = this.pool.getSlotDataView(0);
    const existingByName = catalog_find_index_by_name(page1View, indexName);
    if (existingByName !== null) {
      return;
    }

    const colIndices: number[] = [];
    for (const name of colNames) {
      const idx = table.columns.findIndex(
        (c) => c.name.toLowerCase() === name.toLowerCase(),
      );
      if (idx === -1) {
        throw new ColumnNotFoundError(name, tableName);
      }
      colIndices.push(idx);
    }

    const tableIndexes = catalog_list_table_indexes(page1View, table.tableId);
    const duplicateColIndex = tableIndexes.find((idx) => {
      if (idx.columnCount !== colIndices.length) return false;
      for (let i = 0; i < idx.columnCount; i++) {
        if (idx.columnIndices[i] !== colIndices[i]) return false;
      }
      return true;
    });
    if (duplicateColIndex) {
      return;
    }

    await this._createIndexInternal(tableName, columns, options);
  }

  async dropIndex(indexName: string): Promise<void> {
    this.assertWritable("dropIndex");
    return this.coordinator.leaseQueue.enqueue(
      () => this._dropIndexInternal(indexName),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _dropIndexInternal(indexName: string): Promise<void> {
    const page1View = this.pool.getSlotDataView(0);
    const found = catalog_find_index_by_name(page1View, indexName);
    if (!found) {
      throw new IndexNotFoundError(indexName);
    }

    // Free all pages in the index tree
    if (found.desc.rootPageId > 1) {
      await this.freeTableTreePages(found.desc.rootPageId);
      this.indexTailPages.delete(found.desc.rootPageId);
    }

    if (found.slotIdx >= 0) {
      catalog_delete_index_descriptor(page1View, found.slotIdx);
    } else {
      const tSlot = -found.slotIdx - 1;
      const tDesc = catalog_read_table_descriptor(page1View, tSlot);
      if (tDesc) {
        tDesc.pkRootPageId = undefined;
        tDesc.pkColumnCount = undefined;
        tDesc.pkFlags = undefined;
        tDesc.pkColumnIndices = undefined;
        tDesc.pkTailPageId = undefined;
        catalog_write_table_descriptor(page1View, tSlot, tDesc);
      }
    }
    catalog_increment_schema_version(page1View);
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);
    this.tableMetaCache.clear();
    this.indexTailPages.clear();
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }
  }

  async dropIndexIfExists(indexName: string): Promise<boolean> {
    return this.coordinator.leaseQueue.enqueue(
      () => this._dropIndexIfExistsInternal(indexName),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _dropIndexIfExistsInternal(
    indexName: string,
  ): Promise<boolean> {
    const page1View = this.pool.getSlotDataView(0);
    const found = catalog_find_index_by_name(page1View, indexName);
    if (!found) {
      return false;
    }
    await this._dropIndexInternal(indexName);
    return true;
  }

  async listIndexes(tableName?: string): Promise<IndexDescriptor[]> {
    return this.coordinator.leaseQueue.enqueue(async () => {
      const page1View = this.pool.getSlotDataView(0);
      if (tableName) {
        const table = await this._getTableInternal(tableName);
        return catalog_list_table_indexes(page1View, table.tableId);
      }
      return catalog_list_all_indexes(page1View);
    }, this.currentLeaseId ?? undefined);
  }

  private extractIndexKey(
    columns: ColumnMeta[],
    idx: { columnCount: number; columnIndices: number[] },
    row: DbRow,
  ): { keyVal: any; keyType: DataType } {
    if (idx.columnCount === 1) {
      const col = columns[idx.columnIndices[0]];
      return { keyVal: row[col.name], keyType: col.type };
    }
    return {
      keyVal: serialize_composite_key(
        columns,
        idx.columnIndices,
        idx.columnCount,
        row,
      ),
      keyType: DataType.BLOB,
    };
  }

  private async probeIndexUnique(
    rootPageId: number,
    keyType: DataType,
    keyVal: any,
    excludedRowids?: Set<bigint>,
  ): Promise<boolean> {
    const searchFn = this.wasmCore
      ? this.wasmCore.page_binary_search_index_leaf
      : page_binary_search_index_leaf;
    const isInt64 = keyType === DataType.INT64;
    const isFloat64 = keyType === DataType.FLOAT64;
    const targetBig = isInt64 ? BigInt(keyVal) : 0n;
    const targetNum = isFloat64 ? Number(keyVal) : 0;
    const targetIsNaN = isFloat64 && Number.isNaN(targetNum);

    let currIdxPageId = rootPageId;
    const visitedIdxPages = new Set<number>();
    while (currIdxPageId > 1 && !visitedIdxPages.has(currIdxPageId)) {
      visitedIdxPages.add(currIdxPageId);
      const slot = await this.acquireOrRefPage(currIdxPageId);
      const view = this.pool.getSlotDataView(slot);
      const cellCount = page_get_cell_count(view, 0);
      if (cellCount > 0) {
        if (targetIsNaN) {
          for (let i = 0; i < cellCount; i++) {
            const cellOff = page_get_cell_offset(view, 0, i);
            const kLen = view.getUint16(cellOff, true);
            if (kLen === 8 && Number.isNaN(view.getFloat64(cellOff + 2, true))) {
              const foundRowid = view.getBigInt64(cellOff + 2 + kLen, true);
              if (!excludedRowids || !excludedRowids.has(foundRowid)) {
                return true;
              }
            }
          }
        } else {
          const search = searchFn(view, 0, keyType, keyVal);
          if (search.found) {
            const cellOff = page_get_cell_offset(view, 0, search.slot_idx);
            const kLen = view.getUint16(cellOff, true);
            if (isInt64 && kLen === 8) {
              // Binary search compares INT64 via f64; verify exact 64-bit equality across neighbors
              let lo = search.slot_idx;
              while (lo > 0) {
                const prevOff = page_get_cell_offset(view, 0, lo - 1);
                if (
                  view.getUint16(prevOff, true) !== 8 ||
                  Number(view.getBigInt64(prevOff + 2, true)) !== Number(targetBig)
                ) {
                  break;
                }
                lo--;
              }
              for (let i = lo; i < cellCount; i++) {
                const cOff = page_get_cell_offset(view, 0, i);
                const cLen = view.getUint16(cOff, true);
                if (cLen !== 8) break;
                const cBig = view.getBigInt64(cOff + 2, true);
                if (Number(cBig) !== Number(targetBig)) break;
                if (cBig === targetBig) {
                  const foundRowid = view.getBigInt64(cOff + 2 + cLen, true);
                  if (!excludedRowids || !excludedRowids.has(foundRowid)) {
                    return true;
                  }
                }
              }
            } else if (
              isFloat64 &&
              kLen === 8 &&
              view.getFloat64(cellOff + 2, true) !== targetNum
            ) {
              // NaN cell disrupted binary search order; scan page linearly for exact FLOAT64 match
              for (let i = 0; i < cellCount; i++) {
                const cOff = page_get_cell_offset(view, 0, i);
                const cLen = view.getUint16(cOff, true);
                if (cLen === 8 && view.getFloat64(cOff + 2, true) === targetNum) {
                  const foundRowid = view.getBigInt64(cOff + 2 + cLen, true);
                  if (!excludedRowids || !excludedRowids.has(foundRowid)) {
                    return true;
                  }
                }
              }
            } else {
              const foundRowid = view.getBigInt64(cellOff + 2 + kLen, true);
              if (!excludedRowids || !excludedRowids.has(foundRowid)) {
                return true;
              }
            }
          } else if (isFloat64) {
            // If a NaN cell disrupted page sort order, binary search may miss an existing non-NaN key.
            for (let i = 0; i < cellCount; i++) {
              const cOff = page_get_cell_offset(view, 0, i);
              const cLen = view.getUint16(cOff, true);
              if (cLen === 8 && view.getFloat64(cOff + 2, true) === targetNum) {
                const foundRowid = view.getBigInt64(cOff + 2 + cLen, true);
                if (!excludedRowids || !excludedRowids.has(foundRowid)) {
                  return true;
                }
              }
            }
          }
        }
      }
      currIdxPageId = page_get_next_page_id(view, 0);
    }
    return false;
  }

  private async deleteFromIndex(
    rootPageId: number,
    keyType: DataType,
    keyVal: any,
    rowid: bigint,
  ): Promise<boolean> {
    const searchFn = this.wasmCore
      ? this.wasmCore.page_binary_search_index_leaf
      : page_binary_search_index_leaf;
    const deleteFn = this.wasmCore
      ? this.wasmCore.page_delete_index_leaf_cell
      : page_delete_index_leaf_cell;
    let currIdxPageId = rootPageId;
    const visitedIdxPages = new Set<number>();
    while (currIdxPageId > 1 && !visitedIdxPages.has(currIdxPageId)) {
      visitedIdxPages.add(currIdxPageId);
      const slot = await this.acquireOrRefPage(currIdxPageId);
      const view = this.pool.getSlotDataView(slot);
      const cellCount = page_get_cell_count(view, 0);
      if (cellCount > 0) {
        const search = searchFn(view, 0, keyType, keyVal, rowid);
        if (search.found) {
          deleteFn(view, 0, search.slot_idx);
          this.pool.markDirty(slot);
          return true;
        }
      }
      currIdxPageId = page_get_next_page_id(view, 0);
    }
    return false;
  }

  private async acquireOrRefPage(pageId: number): Promise<number> {
    const slot = this.pool.getResidentSlot(pageId);
    if (slot !== -1) {
      this.pool.setRefBit(slot, 1);
      return slot;
    }
    return this.driver.acquirePage(pageId);
  }

  /**
   * Resolves the current tail data page for a table using cached/persisted hints,
   * validating bounds and page type and repairing stale/corrupt/cyclic links cleanly.
   */
  private async resolveTableTailPage(table: TableMeta): Promise<{
    pageId: number;
    slot: number;
    view: DataView;
    repaired: boolean;
  }> {
    const totalPages = catalog_get_total_pages(this.pool.getSlotDataView(0));
    const cachedTail = this.tableTailPages.get(table.tableId);
    let currentPageId =
      cachedTail !== undefined && cachedTail >= 2 && cachedTail <= totalPages
        ? cachedTail
        : table.tailPageId !== undefined &&
            table.tailPageId >= 2 &&
            table.tailPageId <= totalPages
          ? table.tailPageId
          : table.rootPageId;

    let slot = await this.acquireOrRefPage(currentPageId);
    let view = this.pool.getSlotDataView(slot);
    if (
      page_get_type(view, 0) !== PAGE_TYPE_LEAF_DATA &&
      currentPageId !== table.rootPageId
    ) {
      currentPageId = table.rootPageId;
      slot = await this.acquireOrRefPage(currentPageId);
      view = this.pool.getSlotDataView(slot);
    }

    const visitedTailPages = new Set<number>([currentPageId]);
    while (true) {
      const nextPageId = page_get_next_page_id(view, 0);
      if (nextPageId === 0) break;
      if (
        nextPageId === 1 ||
        nextPageId > totalPages ||
        visitedTailPages.has(nextPageId)
      ) {
        page_set_next_page_id(view, 0, 0);
        this.pool.markDirty(slot);
        break;
      }
      visitedTailPages.add(nextPageId);
      const nextSlot = await this.acquireOrRefPage(nextPageId);
      const nextView = this.pool.getSlotDataView(nextSlot);
      if (page_get_type(nextView, 0) !== PAGE_TYPE_LEAF_DATA) {
        slot = await this.acquireOrRefPage(currentPageId);
        view = this.pool.getSlotDataView(slot);
        page_set_next_page_id(view, 0, 0);
        this.pool.markDirty(slot);
        break;
      }
      currentPageId = nextPageId;
      slot = nextSlot;
      view = nextView;
    }

    this.tableTailPages.set(table.tableId, currentPageId);
    return {
      pageId: currentPageId,
      slot,
      view,
      repaired: table.tailPageId !== currentPageId,
    };
  }

  private snapshotIndexTails(
    indexes: IndexDescriptor[],
  ): Map<number, number | undefined> {
    const tails = new Map<number, number | undefined>();
    for (const idx of indexes) {
      tails.set(idx.rootPageId, idx.tailPageId);
    }
    return tails;
  }

  private flushChangedIndexTails(
    page1View: DataView,
    indexes: IndexDescriptor[],
    persistedIndexTails: Map<number, number | undefined>,
    cachedMeta?: TableMeta,
    skipPkRootPageId?: number,
  ): void {
    for (const idx of indexes) {
      if (
        skipPkRootPageId &&
        (idx.flags & IndexFlag.PRIMARY) !== 0 &&
        idx.rootPageId === skipPkRootPageId
      ) {
        continue;
      }
      const finalIdxTail = this.indexTailPages.get(idx.rootPageId);
      if (
        finalIdxTail !== undefined &&
        finalIdxTail !== persistedIndexTails.get(idx.rootPageId)
      ) {
        const mutatedPageId = catalog_update_index_tail_page_by_root(
          page1View,
          idx.rootPageId,
          finalIdxTail,
        );
        if (mutatedPageId > 0) {
          idx.tailPageId = finalIdxTail;
        }
      }
    }
    if (cachedMeta) {
      if (cachedMeta.pkRootPageId) {
        const pkTail = this.indexTailPages.get(cachedMeta.pkRootPageId);
        if (pkTail !== undefined) {
          cachedMeta.pkTailPageId = pkTail;
        }
      }
      if (cachedMeta.indexes) {
        for (const cIdx of cachedMeta.indexes) {
          const updatedTail = this.indexTailPages.get(cIdx.rootPageId);
          if (updatedTail !== undefined) {
            cIdx.tailPageId = updatedTail;
          }
        }
      }
    }
  }

  private async insertIntoIndex(
    rootPageId: number,
    keyType: DataType,
    keyVal: any,
    rowid: bigint,
    knownTailPageId?: number,
  ): Promise<number> {
    const insertIdxFn = this.wasmCore
      ? this.wasmCore.page_insert_index_leaf_cell
      : page_insert_index_leaf_cell;
    const totalPages = catalog_get_total_pages(this.pool.getSlotDataView(0));
    const cachedTail = this.indexTailPages.get(rootPageId);
    let idxPageId =
      cachedTail !== undefined && cachedTail >= 2 && cachedTail <= totalPages
        ? cachedTail
        : knownTailPageId !== undefined &&
            knownTailPageId >= 2 &&
            knownTailPageId <= totalPages
          ? knownTailPageId
          : rootPageId;

    let idxSlot = await this.acquireOrRefPage(idxPageId);
    let idxView = this.pool.getSlotDataView(idxSlot);
    if (
      page_get_type(idxView, 0) !== PAGE_TYPE_INDEX_LEAF &&
      idxPageId !== rootPageId
    ) {
      idxPageId = rootPageId;
      idxSlot = await this.acquireOrRefPage(idxPageId);
      idxView = this.pool.getSlotDataView(idxSlot);
    }

    const visitedIdxPages = new Set<number>([idxPageId]);
    while (true) {
      const nextIdxPageId = page_get_next_page_id(idxView, 0);
      if (nextIdxPageId === 0) break;
      if (
        nextIdxPageId === 1 ||
        nextIdxPageId > totalPages ||
        visitedIdxPages.has(nextIdxPageId)
      ) {
        page_set_next_page_id(idxView, 0, 0);
        this.pool.markDirty(idxSlot);
        break;
      }
      visitedIdxPages.add(nextIdxPageId);
      const nextIdxSlot = await this.acquireOrRefPage(nextIdxPageId);
      const nextIdxView = this.pool.getSlotDataView(nextIdxSlot);
      if (page_get_type(nextIdxView, 0) !== PAGE_TYPE_INDEX_LEAF) {
        idxSlot = await this.acquireOrRefPage(idxPageId);
        idxView = this.pool.getSlotDataView(idxSlot);
        page_set_next_page_id(idxView, 0, 0);
        this.pool.markDirty(idxSlot);
        break;
      }
      idxPageId = nextIdxPageId;
      idxSlot = nextIdxSlot;
      idxView = nextIdxView;
    }

    let finalTailPageId = idxPageId;
    this.indexTailPages.set(rootPageId, finalTailPageId);

    let idxInsertRes = insertIdxFn(
      idxView,
      0,
      keyType,
      keyVal,
      rowid,
      this.pool.pageScratchpadOffset,
    );

    if (idxInsertRes === -1) {
      this.pool.pinSlot(idxSlot);
      try {
        const newIdxPageId = await this.driver.allocateAndPinPage();
        const newIdxSlot = this.pool.getResidentSlot(newIdxPageId);
        try {
          page_set_next_page_id(idxView, 0, newIdxPageId);
          this.pool.markDirty(idxSlot);

          const newIdxView = this.pool.getSlotDataView(newIdxSlot);
          page_init_index_leaf(newIdxView, 0, 0);
          idxInsertRes = insertIdxFn(
            newIdxView,
            0,
            keyType,
            keyVal,
            rowid,
            this.pool.pageScratchpadOffset,
          );
          if (idxInsertRes === -1) {
            throw new Error(
              "Unexpected error: index entry does not fit in empty page",
            );
          }
          this.pool.markDirty(newIdxSlot);
          finalTailPageId = newIdxPageId;
          this.indexTailPages.set(rootPageId, finalTailPageId);
        } finally {
          this.pool.unpinSlot(newIdxSlot);
        }
      } finally {
        this.pool.unpinSlot(idxSlot);
      }
    } else {
      this.pool.markDirty(idxSlot);
    }

    return finalTailPageId;
  }

  private cloneRow(row: DbRow): DbRow {
    const out: DbRow = {};
    for (const [k, v] of Object.entries(row)) {
      out[k] = v instanceof Uint8Array ? v.slice() : v;
    }
    return out;
  }

  private valuesEqual(a: any, b: any): boolean {
    if (a === b) return true;
    if ((a === null || a === undefined) && (b === null || b === undefined)) {
      return true;
    }
    if (a instanceof Uint8Array && b instanceof Uint8Array) {
      if (a.byteLength !== b.byteLength) return false;
      for (let i = 0; i < a.byteLength; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }
    if (
      (typeof a === "number" && typeof b === "bigint") ||
      (typeof a === "bigint" && typeof b === "number")
    ) {
      return BigInt(a) === BigInt(b);
    }
    if (
      (typeof a === "boolean" && typeof b === "number") ||
      (typeof a === "number" && typeof b === "boolean")
    ) {
      return Number(a) === Number(b);
    }
    return false;
  }

  private extractPrimaryKey(table: TableMeta, row: DbRow): DbValue | DbValue[] {
    const pkCols = table.columns.filter(
      (c) => (c.flags & ColumnFlag.PRIMARY_KEY) !== 0,
    );
    if (pkCols.length === 1) {
      return (row[pkCols[0].name] ?? null) as DbValue;
    }
    if (pkCols.length > 1) {
      return pkCols.map((c) => (row[c.name] ?? null) as DbValue);
    }
    if (table.columns.length === 1) {
      return (row[table.columns[0].name] ?? null) as DbValue;
    }
    return table.columns.map((c) => (row[c.name] ?? null) as DbValue);
  }

  private serializePkKey(
    pk: DbValue | DbValue[] | Record<string, DbValue>,
  ): string {
    const formatOne = (v: DbValue): string => {
      if (v === null || v === undefined) return "null";
      if (v instanceof Uint8Array) return `b:${Array.from(v).join(",")}`;
      return `${typeof v}:${String(v)}`;
    };
    if (Array.isArray(pk)) {
      return `[${pk.map(formatOne).join("|")}]`;
    }
    if (pk !== null && typeof pk === "object" && !(pk instanceof Uint8Array)) {
      const keys = Object.keys(pk).sort();
      return `{${keys.map((k) => `${k}:${formatOne(pk[k])}`).join("|")}}`;
    }
    return formatOne(pk as DbValue);
  }

  private buildChangeset(
    txId: number,
    origin: string,
    meta: Record<string, any> | undefined,
    changes: MutationRecord[],
  ): Changeset {
    const { changeCounter, schemaVersion } = this.getSyncState();
    const tables = Array.from(new Set(changes.map((c) => c.table)));

    return {
      txId,
      origin,
      meta,
      changeCounter,
      schemaVersion,
      tables,
      changes,
      coalesced: (): MutationRecord[] => {
        const map = new Map<string, MutationRecord>();
        for (const rec of changes) {
          const key = `${rec.table.toLowerCase()}::${this.serializePkKey(rec.pk)}`;
          const prev = map.get(key);
          if (!prev) {
            map.set(key, {
              table: rec.table,
              op: rec.op,
              pk: Array.isArray(rec.pk) ? [...rec.pk] : rec.pk,
              oldRow: rec.oldRow ? this.cloneRow(rec.oldRow) : undefined,
              newRow: rec.newRow ? this.cloneRow(rec.newRow) : undefined,
              changedColumns: rec.changedColumns
                ? [...rec.changedColumns]
                : undefined,
            });
            continue;
          }

          if (prev.op === "insert" && rec.op === "update") {
            map.set(key, {
              table: rec.table,
              op: "insert",
              pk: Array.isArray(rec.pk) ? [...rec.pk] : rec.pk,
              newRow: rec.newRow ? this.cloneRow(rec.newRow) : prev.newRow,
            });
          } else if (prev.op === "insert" && rec.op === "delete") {
            map.delete(key);
          } else if (prev.op === "update" && rec.op === "update") {
            const oldRow = prev.oldRow!;
            const newRow = rec.newRow
              ? this.cloneRow(rec.newRow)
              : prev.newRow!;
            const changedColumns = Object.keys(newRow).filter(
              (col) => !this.valuesEqual(oldRow[col], newRow[col]),
            );
            map.set(key, {
              table: rec.table,
              op: "update",
              pk: Array.isArray(rec.pk) ? [...rec.pk] : rec.pk,
              oldRow,
              newRow,
              changedColumns,
            });
          } else if (prev.op === "update" && rec.op === "delete") {
            map.set(key, {
              table: rec.table,
              op: "delete",
              pk: Array.isArray(prev.pk) ? [...prev.pk] : prev.pk,
              oldRow: prev.oldRow,
            });
          } else if (prev.op === "delete" && rec.op === "insert") {
            const oldRow = prev.oldRow!;
            const newRow = rec.newRow ? this.cloneRow(rec.newRow) : {};
            const changedColumns = Object.keys(newRow).filter(
              (col) => !this.valuesEqual(oldRow[col], newRow[col]),
            );
            map.set(key, {
              table: rec.table,
              op: "update",
              pk: Array.isArray(rec.pk) ? [...rec.pk] : rec.pk,
              oldRow,
              newRow,
              changedColumns,
            });
          } else {
            map.set(key, {
              table: rec.table,
              op: rec.op,
              pk: Array.isArray(rec.pk) ? [...rec.pk] : rec.pk,
              oldRow: rec.oldRow ? this.cloneRow(rec.oldRow) : undefined,
              newRow: rec.newRow ? this.cloneRow(rec.newRow) : undefined,
              changedColumns: rec.changedColumns
                ? [...rec.changedColumns]
                : undefined,
            });
          }
        }
        return Array.from(map.values());
      },
    };
  }

  private notifySubscriptions(event: TableChangeEvent): void {
    if (this.subscriptions.size === 0) return;
    const isWildcardOrImport =
      event.origin === "import" ||
      event.origin === "compact" ||
      event.tables.includes("*");
    if (!isWildcardOrImport && event.tables.length === 0) return;
    const lowerChanged = new Set(event.tables.map((t) => t.toLowerCase()));
    for (const sub of this.subscriptions) {
      if (sub.tables === "*" || isWildcardOrImport) {
        sub.callback(event);
      } else {
        for (const t of lowerChanged) {
          if (sub.tables.has(t)) {
            sub.callback(event);
            break;
          }
        }
      }
    }
  }

  private emitCommitAndSubscriptions(changeset: Changeset): void {
    if (changeset.changes.length === 0) return;

    for (const hook of this.commitHooks) {
      hook(changeset);
    }

    const tables = changeset.tables;
    const { changeCounter, schemaVersion } = changeset;

    this.notifySubscriptions({
      tables,
      origin: changeset.origin,
      meta: changeset.meta,
      changeCounter,
      schemaVersion,
      crossTab: false,
      changeset,
    });

    if (this.broadcastChannel) {
      try {
        this.broadcastChannel.postMessage({
          senderId: this.instanceId,
          tables,
          origin: changeset.origin,
          meta: changeset.meta,
          changeCounter,
          schemaVersion,
        });
      } catch {
        // Ignore broadcast errors
      }
    }
  }

  onBeforeCommit(hook: BeforeCommitHook): () => void {
    this.beforeCommitHooks.add(hook);
    return () => {
      this.beforeCommitHooks.delete(hook);
    };
  }

  onCommit(hook: CommitHook): () => void {
    this.commitHooks.add(hook);
    return () => {
      this.commitHooks.delete(hook);
    };
  }

  subscribe(
    tables: string | string[] | "*",
    callback: TableSubscriptionCallback,
  ): () => void {
    const entry = {
      tables:
        tables === "*"
          ? ("*" as const)
          : new Set(
              (Array.isArray(tables) ? tables : [tables]).map((t) =>
                t.toLowerCase(),
              ),
            ),
      callback,
    };
    this.subscriptions.add(entry);
    return () => {
      this.subscriptions.delete(entry);
    };
  }

  /**
   * Creates a reactive LiveQueryController bound to this WebDB instance.
   * Automatically tracks accessed tables (or uses `options.tables`) and re-runs
   * `queryFn` whenever those tables change locally or across tabs.
   */
  liveQuery<T = DbRow[]>(
    queryFn: LiveQueryFn<T>,
    callbackOrOptions?:
      | ((data: T, state: LiveQueryState<T>) => void)
      | LiveQueryOptions<T>,
    options?: LiveQueryOptions<T>,
  ): LiveQueryController<T> {
    const isCallback = typeof callbackOrOptions === "function";
    const resolvedOptions: LiveQueryOptions<T> = {
      db: this,
      ...(isCallback ? options : callbackOrOptions),
    };
    return isCallback
      ? liveQuery<T>(queryFn, callbackOrOptions, resolvedOptions)
      : liveQuery<T>(queryFn, resolvedOptions);
  }

  getSyncState(): SyncState {
    const page1View = this.pool.getSlotDataView(0);
    const header = catalog_read_page1_header(page1View, false);
    return {
      changeCounter: header.changeCounter,
      schemaVersion: header.schemaVersion,
    };
  }

  private validateFilterColumns(
    table: TableMeta,
    filters: QueryFilter[],
  ): void {
    const validCols = new Set(table.columns.map((c) => c.name));
    const checkExpr = (expr: any) => {
      if (!expr) return;
      if (expr.type === "col" && expr.name !== "*") {
        if (!validCols.has(expr.name)) {
          throw new ColumnNotFoundError(expr.name, table.name);
        }
      } else if (expr.type === "binary") {
        checkExpr(expr.left);
        checkExpr(expr.right);
      } else if (expr.type === "fn" && Array.isArray(expr.args)) {
        for (const a of expr.args) checkExpr(a);
      }
    };
    const checkFilter = (f: QueryFilter) => {
      if (f.colName && !validCols.has(f.colName)) {
        throw new ColumnNotFoundError(f.colName, table.name);
      }
      if (f.expr) checkExpr(f.expr);
      if (f.child) checkFilter(f.child);
      if (f.children) {
        for (const c of f.children) checkFilter(c);
      }
    };
    for (const f of filters) checkFilter(f);
  }

  private matchesFilter(table: TableMeta, row: DbRow, f: QueryFilter): boolean {
    switch (f.type) {
      case "and":
        return (f.children ?? []).every((c) =>
          this.matchesFilter(table, row, c),
        );
      case "or":
        return (f.children ?? []).some((c) =>
          this.matchesFilter(table, row, c),
        );
      case "not":
        return f.child ? !this.matchesFilter(table, row, f.child) : true;
      case "null": {
        const val = f.expr
          ? evalExprNode(f.expr, row, (name) => this.getUdf(name)?.def.call)
          : row[f.colName!];
        const isNull = val === null || val === undefined;
        return f.isNull ? isNull : !isNull;
      }
      case "in": {
        // Handle constant boolean sentinel emitted by uncorrelated EXISTS/NOT EXISTS resolution
        if (!f.colName && !f.expr && (!f.values || f.values.length === 0)) {
          return Boolean(f.notIn);
        }
        const val = f.expr
          ? evalExprNode(f.expr, row, (name) => this.getUdf(name)?.def.call)
          : row[f.colName!];
        if (val === null || val === undefined) return false;
        const list = f.values ?? [];
        const found = list.some((item) => this.valuesEqual(val, item));
        return f.notIn ? !found : found;
      }
      case "expr": {
        if (!f.expr) return true;
        const val = evalExprNode(
          f.expr,
          row,
          (name) => this.getUdf(name)?.def.call,
        );
        return Boolean(val) && val !== 0;
      }
      case "cmp": {
        const left = f.expr
          ? evalExprNode(f.expr, row, (name) => this.getUdf(name)?.def.call)
          : row[f.colName!];
        return evalComparisonOp(
          left,
          f.op,
          f.value,
          (a, b) => this.valuesEqual(a, b),
          true,
        );
      }
      default:
        throw new Error(
          `Unsupported filter type in DML: "${String((f as any).type)}"`,
        );
    }
  }

  private matchesFilters(
    table: TableMeta,
    row: DbRow,
    filters: QueryFilter[],
  ): boolean {
    for (const f of filters) {
      if (!this.matchesFilter(table, row, f)) return false;
    }
    return true;
  }

  /**
   * Deletes a sorted list of cell indices on `pageId` while maintaining exact
   * secondary index `rowid` pointers for both the deleted cells and any surviving
   * cells on `pageId` whose slot index shifts left.
   */
  private async deleteCellsOnDataPageAndShiftIndexes(
    table: TableMeta,
    indexes: IndexDescriptor[],
    pageId: number,
    deletedCellIndicesAsc: number[],
    allCellsOnPage: Array<{ cellIdx: number; row: DbRow }>,
    freeOverflow: boolean = true,
  ): Promise<void> {
    if (deletedCellIndicesAsc.length === 0) return;
    const deletedSet = new Set(deletedCellIndicesAsc);

    if (indexes.length > 0) {
      // 1. Remove index entries for all deleted cells at their original cellIdx
      for (const delIdx of deletedCellIndicesAsc) {
        const entry = allCellsOnPage[delIdx];
        if (!entry || !entry.row) continue;
        const oldRowid = (BigInt(pageId) << 16n) | BigInt(delIdx);
        for (const idx of indexes) {
          const { keyVal, keyType } = this.extractIndexKey(
            table.columns,
            idx,
            entry.row,
          );
          if (keyVal !== undefined && keyVal !== null) {
            await this.deleteFromIndex(
              idx.rootPageId,
              keyType,
              keyVal,
              oldRowid,
            );
          }
        }
      }

      // 2. Shift index entries for surviving cells whose slot index moves left
      let newCellIdx = 0;
      for (let origIdx = 0; origIdx < allCellsOnPage.length; origIdx++) {
        if (deletedSet.has(origIdx)) continue;
        if (newCellIdx !== origIdx) {
          const survivingRow = allCellsOnPage[origIdx]?.row;
          if (!survivingRow) {
            newCellIdx++;
            continue;
          }
          const prevRowid = (BigInt(pageId) << 16n) | BigInt(origIdx);
          const shiftedRowid = (BigInt(pageId) << 16n) | BigInt(newCellIdx);
          for (const idx of indexes) {
            const { keyVal, keyType } = this.extractIndexKey(
              table.columns,
              idx,
              survivingRow,
            );
            if (keyVal !== undefined && keyVal !== null) {
              await this.deleteFromIndex(
                idx.rootPageId,
                keyType,
                keyVal,
                prevRowid,
              );
              idx.tailPageId = await this.insertIntoIndex(
                idx.rootPageId,
                keyType,
                keyVal,
                shiftedRowid,
                idx.tailPageId,
              );
            }
          }
        }
        newCellIdx++;
      }
    }

    // 3. Collect overflow page IDs (if freeing) & delete target cells in descending order of slot index
    const slot = await this.driver.acquirePage(pageId);
    const view = this.pool.getSlotDataView(slot);
    const overflowPageIdsToFree: number[] = [];
    if (freeOverflow) {
      for (let k = 0; k < deletedCellIndicesAsc.length; k++) {
        const cellOff = page_get_cell_offset(view, 0, deletedCellIndicesAsc[k]);
        const ovIds = page_extract_overflow_descriptors(
          table.columns,
          view,
          cellOff,
        );
        for (let j = 0; j < ovIds.length; j++) {
          overflowPageIdsToFree.push(ovIds[j]);
        }
      }
    }
    for (let k = deletedCellIndicesAsc.length - 1; k >= 0; k--) {
      page_delete_row(view, 0, deletedCellIndicesAsc[k]);
    }
    this.pool.markDirty(slot);

    for (let k = 0; k < overflowPageIdsToFree.length; k++) {
      await this._freeOverflowChain(overflowPageIdsToFree[k]);
    }
  }

  private normalizeWhereOrPkFilters(
    table: TableMeta,
    whereOrPk: DbValue | Partial<DbRow>,
  ): QueryFilter[] {
    if (
      whereOrPk !== null &&
      typeof whereOrPk === "object" &&
      !(whereOrPk instanceof Uint8Array)
    ) {
      const filters: QueryFilter[] = [];
      for (const [colName, val] of Object.entries(whereOrPk)) {
        if (val === undefined) continue;
        if (val === null) {
          filters.push({ type: "null", colName, isNull: true });
        } else {
          filters.push({ type: "cmp", colName, op: "=", value: val });
        }
      }
      return filters;
    }

    const pkCol = table.columns.find(
      (c) => (c.flags & ColumnFlag.PRIMARY_KEY) !== 0,
    );
    if (!pkCol) {
      throw new Error(
        `Table "${table.name}" does not have a primary key column for scalar lookup`,
      );
    }
    return [{ type: "cmp", colName: pkCol.name, op: "=", value: whereOrPk }];
  }

  async insert(
    tableName: string,
    row: DbRow,
    options?: TransactionOptions,
  ): Promise<void> {
    await this.insertMany(tableName, [row], options);
  }

  async insertMany(
    tableName: string,
    rows: DbRow[],
    options?: TransactionOptions,
  ): Promise<void> {
    this.assertWritable("insert");
    if (!rows || rows.length === 0) return;
    if (
      !this.coordinator.isInTransaction() &&
      this.beforeCommitHooks.size > 0
    ) {
      await this.transaction(async (tx) => {
        await tx._insertManyInternal(tableName, rows, true);
      }, options);
      return;
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const inTx = this.coordinator.isInTransaction();
      const shouldTrackChanges =
        inTx ||
        this.commitHooks.size > 0 ||
        this.beforeCommitHooks.size > 0 ||
        this.subscriptions.size > 0;
      const recorded = await this._insertManyInternal(
        tableName,
        rows,
        shouldTrackChanges,
      );
      if (!inTx) {
        if (recorded.length > 0) {
          const changeset = this.buildChangeset(
            this.nextAutoTxId++,
            options?.origin ?? "local",
            options?.meta,
            recorded,
          );
          this.emitCommitAndSubscriptions(changeset);
        } else if (this.broadcastChannel) {
          const { changeCounter, schemaVersion } = this.getSyncState();
          try {
            this.broadcastChannel.postMessage({
              senderId: this.instanceId,
              tables: [tableName],
              origin: options?.origin ?? "local",
              meta: options?.meta,
              changeCounter,
              schemaVersion,
            });
          } catch {
            // Ignore closed BroadcastChannel
          }
        }
      }
    }, this.currentLeaseId ?? undefined);
  }

  private async _insertManyInternal(
    tableName: string,
    rows: DbRow[],
    trackChanges: boolean = true,
    skipAutoIncAssign: boolean = false,
  ): Promise<MutationRecord[]> {
    if (!rows || rows.length === 0) return [];
    const table = await this._getTableInternal(tableName);
    const page1View = this.pool.getSlotDataView(0);
    const indexes = catalog_list_table_indexes(page1View, table.tableId);
    const uniqueIndexes = indexes.filter(
      (idx) => (idx.flags & (IndexFlag.UNIQUE | IndexFlag.PRIMARY)) !== 0,
    );

    const autoIncCol = skipAutoIncAssign
      ? undefined
      : table.columns.find((c) => (c.flags & ColumnFlag.AUTO_INC) !== 0);

    const requiredPkCols = table.columns.filter(
      (c) =>
        (c.flags & ColumnFlag.PRIMARY_KEY) !== 0 &&
        (skipAutoIncAssign || (c.flags & ColumnFlag.AUTO_INC) === 0),
    );

    // Check which unique indexes already contain entries prior to this batch
    const nonEmptyUniqueRootIds = new Set<number>();
    for (const idx of uniqueIndexes) {
      let rSlot = this.pool.getResidentSlot(idx.rootPageId);
      if (rSlot !== -1) {
        this.pool.setRefBit(rSlot, 1);
      } else {
        rSlot = await this.driver.acquirePage(idx.rootPageId);
      }
      const rView = this.pool.getSlotDataView(rSlot);
      if (
        page_get_cell_count(rView, 0) > 0 ||
        page_get_next_page_id(rView, 0) !== 0
      ) {
        nonEmptyUniqueRootIds.add(idx.rootPageId);
      }
    }

    // Pass 1: Pre-validate all rows in the batch (NOT NULL, uniqueness, row serialization size)
    // before mutating any data pages, index pages, or auto-increment counters.
    const batchUniqueSets: Map<string, Set<any>> = new Map();
    for (const idx of uniqueIndexes) {
      batchUniqueSets.set(idx.name, new Set());
    }

    let tentativeAutoInc = table.autoIncNext;
    const preparedRows: Array<{
      row: DbRow;
      effectiveRow: DbRow;
      rowBytes: Uint8Array;
      assignedAutoInc?: number;
    }> = new Array(rows.length);

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const origRow = rows[rIdx];

      // 1. Primary Key NOT NULL validation
      for (let p = 0; p < requiredPkCols.length; p++) {
        const cName = requiredPkCols[p].name;
        if (origRow[cName] === undefined || origRow[cName] === null) {
          throw new NotNullConstraintError(cName, tableName);
        }
      }

      // 2. Tentative Auto-Inc calculation
      let assignedAutoInc: number | undefined;
      let effectiveRow: DbRow;
      if (trackChanges) {
        effectiveRow = {};
        for (let cIdx = 0; cIdx < table.columns.length; cIdx++) {
          const cName = table.columns[cIdx].name;
          effectiveRow[cName] =
            origRow[cName] !== undefined ? origRow[cName] : null;
        }
        if (
          autoIncCol &&
          (origRow[autoIncCol.name] === undefined ||
            origRow[autoIncCol.name] === null)
        ) {
          assignedAutoInc = Number(tentativeAutoInc);
          tentativeAutoInc += 1n;
          effectiveRow[autoIncCol.name] = assignedAutoInc;
        }
      } else if (
        autoIncCol &&
        (origRow[autoIncCol.name] === undefined ||
          origRow[autoIncCol.name] === null)
      ) {
        assignedAutoInc = Number(tentativeAutoInc);
        tentativeAutoInc += 1n;
        effectiveRow = { ...origRow, [autoIncCol.name]: assignedAutoInc };
      } else {
        effectiveRow = origRow;
      }

      // 3. Uniqueness constraint probe (intra-batch and existing index pages)
      for (let u = 0; u < uniqueIndexes.length; u++) {
        const idx = uniqueIndexes[u];
        const { keyVal, keyType } = this.extractIndexKey(
          table.columns,
          idx,
          effectiveRow,
        );
        if (keyVal !== undefined && keyVal !== null) {
          const setKey =
            keyVal instanceof Uint8Array
              ? Array.from(keyVal).join(",")
              : keyVal;
          const set = batchUniqueSets.get(idx.name)!;
          if (set.has(setKey)) {
            throw new UniqueConstraintViolationError(
              `Duplicate key value violates unique constraint "${idx.name}" on table "${tableName}"`,
            );
          }
          set.add(setKey);

          if (nonEmptyUniqueRootIds.has(idx.rootPageId)) {
            const duplicate = await this.probeIndexUnique(
              idx.rootPageId,
              keyType,
              keyVal,
            );
            if (duplicate) {
              throw new UniqueConstraintViolationError(
                `Duplicate key value violates unique constraint "${idx.name}" on table "${tableName}"`,
              );
            }
          }
        }
      }

      // 3b. Validate all index key sizes <= MAX_INDEX_KEY_SIZE (1024B) before spilling overflow
      for (let iIdx = 0; iIdx < indexes.length; iIdx++) {
        const idx = indexes[iIdx];
        const { keyVal, keyType } = this.extractIndexKey(
          table.columns,
          idx,
          effectiveRow,
        );
        this._validateIndexKeySize(idx.name, keyType, keyVal);
      }

      // 4. Pre-serialize row (spills large TEXT/BLOB columns to overflow pages if > 2048B)
      const rowBytes = await this._serializeRowWithOverflow(
        table.columns,
        effectiveRow,
      );
      preparedRows[rIdx] = {
        row: origRow,
        effectiveRow,
        rowBytes,
        assignedAutoInc,
      };
    }

    // Commit tentative auto-inc after full batch validation succeeds
    table.autoIncNext = tentativeAutoInc;

    // Fast resolution of tail data page
    const resolvedTail = await this.resolveTableTailPage(table);
    let currentPageId = resolvedTail.pageId;

    const recordedChanges: MutationRecord[] = [];
    const persistedIndexTails = this.snapshotIndexTails(indexes);
    const insertRowFn = this.wasmCore
      ? this.wasmCore.page_insert_row
      : page_insert_row;

    // Pass 2: Apply validated row insertions to data pages and secondary indexes
    for (let rIdx = 0; rIdx < preparedRows.length; rIdx++) {
      const { row, effectiveRow, rowBytes, assignedAutoInc } =
        preparedRows[rIdx];
      if (autoIncCol && assignedAutoInc !== undefined) {
        row[autoIncCol.name] = assignedAutoInc;
      }

      // 4. Data page insertion (re-acquire currentPageId in case index insertion evicted it)
      let slot = await this.acquireOrRefPage(currentPageId);
      let view = this.pool.getSlotDataView(slot);
      let targetPageId = currentPageId;
      let insertSlot = insertRowFn(
        view,
        0,
        rowBytes,
        this.pool.pageScratchpadOffset,
      );

      if (insertSlot === -1) {
        const prevSlot = slot;
        this.pool.pinSlot(prevSlot);
        try {
          const newPageId = await this.driver.allocateAndPinPage();
          const newSlot = this.pool.getResidentSlot(newPageId);
          try {
            page_set_next_page_id(view, 0, newPageId);
            this.pool.markDirty(prevSlot);

            const newView = this.pool.getSlotDataView(newSlot);
            insertSlot = insertRowFn(
              newView,
              0,
              rowBytes,
              this.pool.pageScratchpadOffset,
            );
            if (insertSlot === -1) {
              throw new Error(
                "Unexpected error: row does not fit in empty page",
              );
            }
            this.pool.markDirty(newSlot);
            currentPageId = newPageId;
            targetPageId = newPageId;
            slot = newSlot;
            view = newView;
            this.tableTailPages.set(table.tableId, newPageId);
          } finally {
            this.pool.unpinSlot(newSlot);
          }
        } finally {
          this.pool.unpinSlot(prevSlot);
        }
      } else {
        this.pool.markDirty(slot);
      }

      // 5. Index insertion
      const rowid = (BigInt(targetPageId) << 16n) | BigInt(insertSlot);
      for (let iIdx = 0; iIdx < indexes.length; iIdx++) {
        const idx = indexes[iIdx];
        const { keyVal, keyType } = this.extractIndexKey(
          table.columns,
          idx,
          effectiveRow,
        );
        if (keyVal !== undefined && keyVal !== null) {
          idx.tailPageId = await this.insertIntoIndex(
            idx.rootPageId,
            keyType,
            keyVal,
            rowid,
            idx.tailPageId,
          );
        }
      }

      if (trackChanges) {
        const rec: MutationRecord = {
          table: table.name,
          op: "insert",
          pk: this.extractPrimaryKey(table, effectiveRow),
          newRow: this.cloneRow(effectiveRow),
        };
        recordedChanges.push(rec);
        if (this.coordinator.isInTransaction()) {
          this.activeTxChanges.push(rec);
        }
      }
    }

    // 6. Update Page 1 (or overflow catalog page) descriptors once for the batch
    const slotIdx = catalog_find_table_slot(page1View, table.name);
    if (slotIdx !== -1) {
      const desc = catalog_read_table_descriptor(page1View, slotIdx)!;
      desc.rowCountEstimate += rows.length;
      if (autoIncCol) {
        desc.autoIncNext = table.autoIncNext;
      }
      desc.tailPageId = currentPageId;
      const pkTail = desc.pkRootPageId
        ? this.indexTailPages.get(desc.pkRootPageId)
        : undefined;
      if (pkTail !== undefined) {
        desc.pkTailPageId = pkTail;
      }
      catalog_write_table_descriptor(page1View, slotIdx, desc);
      const cachedMeta = this.tableMetaCache.get(table.name.toLowerCase());
      if (cachedMeta) {
        cachedMeta.rowCountEstimate = desc.rowCountEstimate;
        cachedMeta.tailPageId = desc.tailPageId;
      }
      this.flushChangedIndexTails(
        page1View,
        indexes,
        persistedIndexTails,
        cachedMeta,
        desc.pkRootPageId,
      );
      catalog_increment_change_counter(page1View);
      catalog_update_page1_checksum(page1View);
      this.pool.markDirty(0);
    }

    // 7. Flush once for the whole batch if autocommit (not in transaction)
    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return recordedChanges;
  }

  private normalizeDmlLimit(limit?: number): number | undefined {
    if (limit === undefined) return undefined;
    if (Number.isNaN(limit) || limit <= 0) return 0;
    if (!Number.isFinite(limit)) return undefined;
    return Math.floor(limit);
  }

  async update(
    tableName: string,
    whereOrPk: DbValue | Partial<DbRow>,
    patch: Partial<DbRow>,
    options?: DmlOptions,
  ): Promise<number> {
    this.assertWritable("update");
    if (
      !this.coordinator.isInTransaction() &&
      this.beforeCommitHooks.size > 0
    ) {
      return this.transaction(
        (tx) => tx.update(tableName, whereOrPk, patch, options),
        options,
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const table = await this._getTableInternal(tableName);
      const filters = this.normalizeWhereOrPkFilters(table, whereOrPk);
      const inTx = this.coordinator.isInTransaction();
      const { count, changes } = await this._executeUpdateInternal(
        tableName,
        filters,
        patch,
        options?.limit,
      );
      if (!inTx && changes.length > 0) {
        const changeset = this.buildChangeset(
          this.nextAutoTxId++,
          options?.origin ?? "local",
          options?.meta,
          changes,
        );
        this.emitCommitAndSubscriptions(changeset);
      }
      return count;
    }, this.currentLeaseId ?? undefined);
  }

  async executeUpdate(
    tableName: string,
    filters: QueryFilter[],
    patch: Partial<DbRow>,
    options?: DmlOptions,
  ): Promise<number> {
    this.assertWritable("update");
    if (
      !this.coordinator.isInTransaction() &&
      this.beforeCommitHooks.size > 0
    ) {
      return this.transaction(
        (tx) => tx.executeUpdate(tableName, filters, patch, options),
        options,
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const inTx = this.coordinator.isInTransaction();
      const { count, changes } = await this._executeUpdateInternal(
        tableName,
        filters,
        patch,
        options?.limit,
      );
      if (!inTx && changes.length > 0) {
        const changeset = this.buildChangeset(
          this.nextAutoTxId++,
          options?.origin ?? "local",
          options?.meta,
          changes,
        );
        this.emitCommitAndSubscriptions(changeset);
      }
      return count;
    }, this.currentLeaseId ?? undefined);
  }

  private async _executeUpdateInternal(
    tableName: string,
    filters: QueryFilter[],
    patch: Partial<DbRow>,
    limit?: number,
  ): Promise<{ count: number; changes: MutationRecord[] }> {
    const table = await this._getTableInternal(tableName);
    this.validateFilterColumns(table, filters);

    const validColMap = new Map(table.columns.map((c) => [c.name, c]));
    for (const k of Object.keys(patch)) {
      if (!validColMap.has(k)) {
        throw new ColumnNotFoundError(k, tableName);
      }
    }

    const effectiveLimit = this.normalizeDmlLimit(limit);
    if (effectiveLimit === 0) {
      return { count: 0, changes: [] };
    }

    const page1View = this.pool.getSlotDataView(0);
    const indexes = catalog_list_table_indexes(page1View, table.tableId);
    const uniqueIndexes = indexes.filter(
      (idx) => (idx.flags & (IndexFlag.UNIQUE | IndexFlag.PRIMARY)) !== 0,
    );

    interface PageCellsSnapshot {
      pageId: number;
      allCells: Array<{ cellIdx: number; row: DbRow }>;
      matches: Array<{
        cellIdx: number;
        oldRow: DbRow;
        newRow: DbRow;
        changedColumns: string[];
        oldOverflowPageIds: number[];
        newRowBytes?: Uint8Array;
      }>;
    }

    const pageSnapshots: PageCellsSnapshot[] = [];
    const updatingRowids = new Set<bigint>();
    let totalMatched = 0;

    // Pass 1: Scan pages, identify matching rows, build newRow, validate NOT NULL & row size
    let currPageId = table.rootPageId;
    const visitedPages = new Set<number>();
    while (currPageId > 1 && !visitedPages.has(currPageId)) {
      visitedPages.add(currPageId);
      let slot = await this.driver.acquirePage(currPageId);
      let view = this.pool.getSlotDataView(slot);
      if (page_get_type(view, 0) !== PAGE_TYPE_LEAF_DATA) {
        break;
      }
      const cellCount = page_get_cell_count(view, 0);
      const nextPageId = page_get_next_page_id(view, 0);

      const allCells: Array<{ cellIdx: number; row: DbRow }> = [];
      const matches: PageCellsSnapshot["matches"] = [];

      for (let i = 0; i < cellCount; i++) {
        slot = await this.driver.acquirePage(currPageId);
        view = this.pool.getSlotDataView(slot);
        const off = page_get_cell_offset(view, 0, i);
        const oldOverflowPageIds = page_extract_overflow_descriptors(
          table.columns,
          view,
          off,
        );
        const row = await this._deserializeRowWithOverflow(
          table.columns,
          view,
          off,
        );
        allCells.push({ cellIdx: i, row });

        if (
          (effectiveLimit === undefined || totalMatched < effectiveLimit) &&
          row &&
          this.matchesFilters(table, row, filters)
        ) {
          const newRow: DbRow = { ...row };
          for (const [k, v] of Object.entries(patch)) {
            if (v !== undefined) {
              newRow[k] = v;
            }
          }

          // Primary Key NOT NULL check
          for (const c of table.columns) {
            if ((c.flags & ColumnFlag.PRIMARY_KEY) !== 0) {
              if (newRow[c.name] === null || newRow[c.name] === undefined) {
                throw new NotNullConstraintError(c.name, tableName);
              }
            }
          }

          // Index key size check
          for (const idx of indexes) {
            const { keyVal, keyType } = this.extractIndexKey(
              table.columns,
              idx,
              newRow,
            );
            this._validateIndexKeySize(idx.name, keyType, keyVal);
          }

          // Validate row size & NOT NULL constraints without allocating overflow pages yet
          page_prepare_row_overflow(table.columns, newRow);

          const changedColumns = table.columns
            .map((c) => c.name)
            .filter((col) => !this.valuesEqual(row[col], newRow[col]));

          matches.push({
            cellIdx: i,
            oldRow: row,
            newRow,
            changedColumns,
            oldOverflowPageIds,
          });
          updatingRowids.add((BigInt(currPageId) << 16n) | BigInt(i));
          totalMatched++;
        }
      }

      if (matches.length > 0) {
        pageSnapshots.push({ pageId: currPageId, allCells, matches });
      }
      if (effectiveLimit !== undefined && totalMatched >= effectiveLimit) {
        break;
      }
      currPageId = nextPageId;
    }

    if (totalMatched === 0) {
      return { count: 0, changes: [] };
    }

    // Pass 2: Validate UNIQUE constraints across all matched rows before mutating any page
    for (const idx of uniqueIndexes) {
      const batchSeenKeys = new Set<any>();
      for (const ps of pageSnapshots) {
        for (const m of ps.matches) {
          const { keyVal, keyType } = this.extractIndexKey(
            table.columns,
            idx,
            m.newRow,
          );
          if (keyVal !== undefined && keyVal !== null) {
            const setKey =
              keyVal instanceof Uint8Array
                ? Array.from(keyVal).join(",")
                : keyVal;
            if (batchSeenKeys.has(setKey)) {
              throw new UniqueConstraintViolationError(
                `Duplicate key value violates unique constraint "${idx.name}" on table "${tableName}"`,
              );
            }
            batchSeenKeys.add(setKey);

            const conflict = await this.probeIndexUnique(
              idx.rootPageId,
              keyType,
              keyVal,
              updatingRowids,
            );
            if (conflict) {
              throw new UniqueConstraintViolationError(
                `Duplicate key value violates unique constraint "${idx.name}" on table "${tableName}"`,
              );
            }
          }
        }
      }
    }

    // Pass 3: Apply updates (in-place when fitting on page, or delete + tail-insert on page overflow)
    const persistedIndexTails = this.snapshotIndexTails(indexes);
    const recordedChanges: MutationRecord[] = [];
    const overflowUpdates: Array<{
      oldRow: DbRow;
      newRow: DbRow;
      changedColumns: string[];
      newRowBytes: Uint8Array;
    }> = [];

    for (const ps of pageSnapshots) {
      const overflowIndicesOnPage: number[] = [];

      for (const m of ps.matches) {
        for (let ovIdx = 0; ovIdx < m.oldOverflowPageIds.length; ovIdx++) {
          await this._freeOverflowChain(m.oldOverflowPageIds[ovIdx]);
        }
        const newRowBytes = await this._serializeRowWithOverflow(
          table.columns,
          m.newRow,
        );
        m.newRowBytes = newRowBytes;

        const slot = await this.driver.acquirePage(ps.pageId);
        const view = this.pool.getSlotDataView(slot);
        const res = page_update_row(
          view,
          0,
          m.cellIdx,
          newRowBytes,
          this.pool.pageScratchpadOffset,
        );

        if (res) {
          this.pool.markDirty(slot);
          ps.allCells[m.cellIdx].row = m.newRow;

          const rowid = (BigInt(ps.pageId) << 16n) | BigInt(m.cellIdx);
          for (const idx of indexes) {
            const oldKey = this.extractIndexKey(table.columns, idx, m.oldRow);
            const newKey = this.extractIndexKey(table.columns, idx, m.newRow);
            if (!this.valuesEqual(oldKey.keyVal, newKey.keyVal)) {
              if (oldKey.keyVal !== undefined && oldKey.keyVal !== null) {
                await this.deleteFromIndex(
                  idx.rootPageId,
                  oldKey.keyType,
                  oldKey.keyVal,
                  rowid,
                );
              }
              if (newKey.keyVal !== undefined && newKey.keyVal !== null) {
                idx.tailPageId = await this.insertIntoIndex(
                  idx.rootPageId,
                  newKey.keyType,
                  newKey.keyVal,
                  rowid,
                  idx.tailPageId,
                );
              }
            }
          }

          const rec: MutationRecord = {
            table: table.name,
            op: "update",
            pk: this.extractPrimaryKey(table, m.newRow),
            oldRow: this.cloneRow(m.oldRow),
            newRow: this.cloneRow(m.newRow),
            changedColumns: m.changedColumns,
          };
          recordedChanges.push(rec);
          if (this.coordinator.isInTransaction()) {
            this.activeTxChanges.push(rec);
          }
        } else {
          overflowIndicesOnPage.push(m.cellIdx);
          overflowUpdates.push({
            oldRow: m.oldRow,
            newRow: m.newRow,
            changedColumns: m.changedColumns,
            newRowBytes,
          });
        }
      }

      if (overflowIndicesOnPage.length > 0) {
        await this.deleteCellsOnDataPageAndShiftIndexes(
          table,
          indexes,
          ps.pageId,
          overflowIndicesOnPage,
          ps.allCells,
          false,
        );
      }
    }

    // Re-insert any overflowed rows onto the table's tail page
    if (overflowUpdates.length > 0) {
      const resolvedTail = await this.resolveTableTailPage(table);
      let currentPageId = resolvedTail.pageId;
      let tailChanged = resolvedTail.repaired;

      for (const m of overflowUpdates) {
        const slot = await this.driver.acquirePage(currentPageId);
        const view = this.pool.getSlotDataView(slot);
        let targetPageId = currentPageId;
        let insertSlot = page_insert_row(
          view,
          0,
          m.newRowBytes,
          this.pool.pageScratchpadOffset,
        );

        if (insertSlot === -1) {
          const prevSlot = slot;
          this.pool.pinSlot(prevSlot);
          try {
            const newPageId = await this.driver.allocateAndPinPage();
            const newSlot = this.pool.getResidentSlot(newPageId);
            try {
              page_set_next_page_id(view, 0, newPageId);
              this.pool.markDirty(prevSlot);

              const newView = this.pool.getSlotDataView(newSlot);
              insertSlot = page_insert_row(
                newView,
                0,
                m.newRowBytes,
                this.pool.pageScratchpadOffset,
              );
              this.pool.markDirty(newSlot);
              currentPageId = newPageId;
              targetPageId = newPageId;
              this.tableTailPages.set(table.tableId, newPageId);
              tailChanged = true;
            } finally {
              this.pool.unpinSlot(newSlot);
            }
          } finally {
            this.pool.unpinSlot(prevSlot);
          }
        } else {
          this.pool.markDirty(slot);
        }

        const newRowid = (BigInt(targetPageId) << 16n) | BigInt(insertSlot);
        for (const idx of indexes) {
          const { keyVal, keyType } = this.extractIndexKey(
            table.columns,
            idx,
            m.newRow,
          );
          if (keyVal !== undefined && keyVal !== null) {
            idx.tailPageId = await this.insertIntoIndex(
              idx.rootPageId,
              keyType,
              keyVal,
              newRowid,
              idx.tailPageId,
            );
          }
        }

        const rec: MutationRecord = {
          table: table.name,
          op: "update",
          pk: this.extractPrimaryKey(table, m.newRow),
          oldRow: this.cloneRow(m.oldRow),
          newRow: this.cloneRow(m.newRow),
          changedColumns: m.changedColumns,
        };
        recordedChanges.push(rec);
        if (this.coordinator.isInTransaction()) {
          this.activeTxChanges.push(rec);
        }
      }

      if (tailChanged) {
        const slotIdx = catalog_find_table_slot(page1View, table.name);
        if (slotIdx !== -1) {
          catalog_update_table_tail_page(page1View, slotIdx, currentPageId);
        }
        const cachedMeta = this.tableMetaCache.get(table.name.toLowerCase());
        if (cachedMeta) {
          cachedMeta.tailPageId = currentPageId;
        }
      }
    }

    // Batch-persist any updated index tail pointers and update Page 1 change counter
    this.flushChangedIndexTails(
      page1View,
      indexes,
      persistedIndexTails,
      this.tableMetaCache.get(table.name.toLowerCase()),
    );
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);

    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return { count: totalMatched, changes: recordedChanges };
  }

  async delete(
    tableName: string,
    whereOrPk: DbValue | Partial<DbRow>,
    options?: DmlOptions,
  ): Promise<number> {
    this.assertWritable("delete");
    if (
      !this.coordinator.isInTransaction() &&
      this.beforeCommitHooks.size > 0
    ) {
      return this.transaction(
        (tx) => tx.delete(tableName, whereOrPk, options),
        options,
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const table = await this._getTableInternal(tableName);
      const filters = this.normalizeWhereOrPkFilters(table, whereOrPk);
      const inTx = this.coordinator.isInTransaction();
      const { count, changes } = await this._executeDeleteInternal(
        tableName,
        filters,
        options?.limit,
      );
      if (!inTx && changes.length > 0) {
        const changeset = this.buildChangeset(
          this.nextAutoTxId++,
          options?.origin ?? "local",
          options?.meta,
          changes,
        );
        this.emitCommitAndSubscriptions(changeset);
      }
      return count;
    }, this.currentLeaseId ?? undefined);
  }

  async executeDelete(
    tableName: string,
    filters: QueryFilter[],
    options?: DmlOptions,
  ): Promise<number> {
    this.assertWritable("delete");
    if (
      !this.coordinator.isInTransaction() &&
      this.beforeCommitHooks.size > 0
    ) {
      return this.transaction(
        (tx) => tx.executeDelete(tableName, filters, options),
        options,
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const inTx = this.coordinator.isInTransaction();
      const { count, changes } = await this._executeDeleteInternal(
        tableName,
        filters,
        options?.limit,
      );
      if (!inTx && changes.length > 0) {
        const changeset = this.buildChangeset(
          this.nextAutoTxId++,
          options?.origin ?? "local",
          options?.meta,
          changes,
        );
        this.emitCommitAndSubscriptions(changeset);
      }
      return count;
    }, this.currentLeaseId ?? undefined);
  }

  private async _executeDeleteInternal(
    tableName: string,
    filters: QueryFilter[],
    limit?: number,
  ): Promise<{ count: number; changes: MutationRecord[] }> {
    const table = await this._getTableInternal(tableName);
    this.validateFilterColumns(table, filters);

    const effectiveLimit = this.normalizeDmlLimit(limit);
    if (effectiveLimit === 0) {
      return { count: 0, changes: [] };
    }

    const page1View = this.pool.getSlotDataView(0);
    const indexes = catalog_list_table_indexes(page1View, table.tableId);
    const persistedIndexTails = this.snapshotIndexTails(indexes);

    const recordedChanges: MutationRecord[] = [];
    let totalDeleted = 0;

    let currPageId = table.rootPageId;
    const visitedPages = new Set<number>();
    while (currPageId > 1 && !visitedPages.has(currPageId)) {
      visitedPages.add(currPageId);
      const slot = await this.driver.acquirePage(currPageId);
      const view = this.pool.getSlotDataView(slot);
      if (page_get_type(view, 0) !== PAGE_TYPE_LEAF_DATA) {
        break;
      }
      const cellCount = page_get_cell_count(view, 0);
      const nextPageId = page_get_next_page_id(view, 0);

      if (cellCount > 0) {
        const allCells: Array<{ cellIdx: number; row: DbRow }> = [];
        const deletedIndices: number[] = [];

        for (let i = 0; i < cellCount; i++) {
          const curSlot = await this.driver.acquirePage(currPageId);
          const curView = this.pool.getSlotDataView(curSlot);
          const off = page_get_cell_offset(curView, 0, i);
          const row = await this._deserializeRowWithOverflow(
            table.columns,
            curView,
            off,
          );
          allCells.push({ cellIdx: i, row });

          if (
            (effectiveLimit === undefined ||
              totalDeleted + deletedIndices.length < effectiveLimit) &&
            row &&
            this.matchesFilters(table, row, filters)
          ) {
            deletedIndices.push(i);
            const rec: MutationRecord = {
              table: table.name,
              op: "delete",
              pk: this.extractPrimaryKey(table, row),
              oldRow: this.cloneRow(row),
            };
            recordedChanges.push(rec);
            if (this.coordinator.isInTransaction()) {
              this.activeTxChanges.push(rec);
            }
          }
        }

        if (deletedIndices.length > 0) {
          totalDeleted += deletedIndices.length;
          await this.deleteCellsOnDataPageAndShiftIndexes(
            table,
            indexes,
            currPageId,
            deletedIndices,
            allCells,
          );
        }
      }

      if (effectiveLimit !== undefined && totalDeleted >= effectiveLimit) {
        break;
      }
      currPageId = nextPageId;
    }

    if (totalDeleted === 0) {
      return { count: 0, changes: [] };
    }

    const slotIdx = catalog_find_table_slot(page1View, table.name);
    const cachedMeta = this.tableMetaCache.get(table.name.toLowerCase());
    if (slotIdx !== -1) {
      const desc = catalog_read_table_descriptor(page1View, slotIdx)!;
      desc.rowCountEstimate = Math.max(0, desc.rowCountEstimate - totalDeleted);
      catalog_write_table_descriptor(page1View, slotIdx, desc);
      if (cachedMeta) cachedMeta.rowCountEstimate = desc.rowCountEstimate;
    }
    this.flushChangedIndexTails(
      page1View,
      indexes,
      persistedIndexTails,
      cachedMeta,
    );
    catalog_increment_change_counter(page1View);
    catalog_update_page1_checksum(page1View);
    this.pool.markDirty(0);

    if (!this.coordinator.isInTransaction()) {
      await this.driver.flushAllDirty();
    }

    return { count: totalDeleted, changes: recordedChanges };
  }

  async upsert(
    tableName: string,
    row: DbRow,
    options?: UpsertOptions,
  ): Promise<"inserted" | "updated" | "ignored"> {
    const res = await this.upsertMany(tableName, [row], options);
    if (res.inserted > 0) return "inserted";
    if (res.updated > 0) return "updated";
    return "ignored";
  }

  async upsertMany(
    tableName: string,
    rows: DbRow[],
    options?: UpsertOptions,
  ): Promise<{ inserted: number; updated: number; ignored: number }> {
    this.assertWritable("upsert");
    if (!rows || rows.length === 0) {
      return { inserted: 0, updated: 0, ignored: 0 };
    }

    if (
      !this.coordinator.isInTransaction() &&
      (this.beforeCommitHooks.size > 0 || rows.length > 1)
    ) {
      return this.transaction(
        (tx) => tx._upsertManyInLease(tableName, rows, options),
        options,
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const inTx = this.coordinator.isInTransaction();
      const startChanges: MutationRecord[] = [];
      const res = await this._upsertManyInLease(
        tableName,
        rows,
        options,
        inTx ? undefined : startChanges,
      );
      if (!inTx && startChanges.length > 0) {
        const changeset = this.buildChangeset(
          this.nextAutoTxId++,
          options?.origin ?? "local",
          options?.meta,
          startChanges,
        );
        this.emitCommitAndSubscriptions(changeset);
      }
      return res;
    }, this.currentLeaseId ?? undefined);
  }

  private async _upsertManyInLease(
    tableName: string,
    rows: DbRow[],
    options?: UpsertOptions,
    standaloneCollector?: MutationRecord[],
  ): Promise<{ inserted: number; updated: number; ignored: number }> {
    const table = await this._getTableInternal(tableName);
    const validCols = new Set(table.columns.map((c) => c.name));

    let conflictCols: string[];
    if (options?.conflictTarget) {
      conflictCols = Array.isArray(options.conflictTarget)
        ? options.conflictTarget
        : [options.conflictTarget];
      for (const col of conflictCols) {
        if (!validCols.has(col)) {
          throw new ColumnNotFoundError(col, tableName);
        }
      }
    } else {
      conflictCols = table.columns
        .filter((c) => (c.flags & ColumnFlag.PRIMARY_KEY) !== 0)
        .map((c) => c.name);
      if (conflictCols.length === 0) {
        throw new Error(
          `Cannot upsert on table "${tableName}" without a primary key or explicit conflictTarget`,
        );
      }
    }

    const mode = options?.mode ?? "merge";
    let inserted = 0;
    let updated = 0;
    let ignored = 0;

    for (const row of rows) {
      for (const k of Object.keys(row)) {
        if (!validCols.has(k)) {
          throw new ColumnNotFoundError(k, tableName);
        }
      }

      const hasAllConflictKeys = conflictCols.every(
        (c) => row[c] !== undefined && row[c] !== null,
      );

      let existingRow: DbRow | null = null;
      let conflictFilters: QueryFilter[] = [];

      if (hasAllConflictKeys) {
        conflictFilters = conflictCols.map((colName) => ({
          type: "cmp" as const,
          colName,
          op: "=" as const,
          value: row[colName],
        }));
        existingRow = await this.findFirstMatchingRow(table, conflictFilters);
      }

      if (!existingRow) {
        const insChanges = await this._insertManyInternal(
          tableName,
          [row],
          true,
        );
        if (standaloneCollector) {
          standaloneCollector.push(...insChanges);
        }
        inserted++;
      } else {
        if (mode === "ignore") {
          ignored++;
          continue;
        }
        if (options?.where) {
          const shouldUpdate = options.where(
            this.cloneRow(existingRow),
            this.cloneRow(row),
          );
          if (!shouldUpdate) {
            ignored++;
            continue;
          }
        }

        const patch: Partial<DbRow> = {};
        if (mode === "replace") {
          for (const c of table.columns) {
            if (row[c.name] !== undefined) {
              patch[c.name] = row[c.name];
            } else if ((c.flags & ColumnFlag.PRIMARY_KEY) !== 0) {
              patch[c.name] = existingRow[c.name];
            } else {
              patch[c.name] = null;
            }
          }
        } else {
          for (const [k, v] of Object.entries(row)) {
            if (v !== undefined) {
              patch[k] = v;
            }
          }
        }

        const { changes: updChanges } = await this._executeUpdateInternal(
          tableName,
          conflictFilters,
          patch,
        );
        if (standaloneCollector) {
          standaloneCollector.push(...updChanges);
        }
        updated++;
      }
    }

    return { inserted, updated, ignored };
  }

  private async findFirstMatchingRow(
    table: TableMeta,
    filters: QueryFilter[],
  ): Promise<DbRow | null> {
    let currPageId = table.rootPageId;
    const visitedPages = new Set<number>();
    while (currPageId > 1 && !visitedPages.has(currPageId)) {
      visitedPages.add(currPageId);
      const slot = await this.driver.acquirePage(currPageId);
      const view = this.pool.getSlotDataView(slot);
      if (page_get_type(view, 0) !== PAGE_TYPE_LEAF_DATA) {
        break;
      }
      const cellCount = page_get_cell_count(view, 0);
      const nextPageId = page_get_next_page_id(view, 0);

      for (let i = 0; i < cellCount; i++) {
        const off = page_get_cell_offset(view, 0, i);
        const row = page_deserialize_row(table.columns, view, off);
        if (row && this.matchesFilters(table, row, filters)) {
          return row;
        }
      }
      currPageId = nextPageId;
    }
    return null;
  }

  async transaction<T>(
    callback: (tx: WebDB) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T> {
    this.assertWritable("begin transaction");
    const lease = await this.coordinator.begin();
    const leaseId = lease.leaseId;
    this.activeTxChanges = [];
    this.activeTxOrigin = options?.origin ?? "local";
    this.activeTxMeta = options?.meta;
    this.activeTxId = lease.txId;

    const txProxy: WebDB = new Proxy(this, {
      get: (target, prop, receiver) => {
        if (prop === "currentLeaseId") {
          return leaseId;
        }
        if (prop === "transaction") {
          return async <U>(
            cb: (nestedTx: WebDB) => Promise<U>,
            _nestedOpts?: TransactionOptions,
          ): Promise<U> => {
            const savepoint = await this.coordinator.captureSavepoint();
            const savedChangesLen = this.activeTxChanges.length;
            try {
              return await cb(txProxy);
            } catch (err) {
              this.activeTxChanges.length = savedChangesLen;
              this.tableMetaCache.clear();
              this.tableTailPages.clear();
              this.indexTailPages.clear();
              await this.coordinator.restoreSavepoint(savepoint, true);
              throw err;
            }
          };
        }
        if (prop === "checkpoint") {
          return () => this.checkpoint();
        }
        if (prop === "from") {
          return (tableOrSubquery: string | QueryBuilder | SubquerySelectSpec) => {
            const qb = new QueryBuilder(txProxy, tableOrSubquery);
            if (target.planner) {
              qb.withPlanner(target.planner);
            }
            return qb;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        if (typeof val === "function") {
          return val.bind(txProxy);
        }
        return val;
      },
    });

    try {
      const res = await callback(txProxy);

      if (
        this.activeTxChanges.length > 0 &&
        this.beforeCommitHooks.size > 0 &&
        !this.isRunningBeforeCommit
      ) {
        const preCommitChangeset = this.buildChangeset(
          this.activeTxId,
          this.activeTxOrigin,
          this.activeTxMeta,
          [...this.activeTxChanges],
        );
        this.isRunningBeforeCommit = true;
        try {
          for (const hook of this.beforeCommitHooks) {
            await hook(preCommitChangeset, txProxy);
          }
        } finally {
          this.isRunningBeforeCommit = false;
        }
      }

      const finalChanges = [...this.activeTxChanges];
      const finalOrigin = this.activeTxOrigin;
      const finalMeta = this.activeTxMeta;
      const finalTxId = this.activeTxId;

      this.activeTxChanges = [];
      this.activeTxOrigin = "local";
      this.activeTxMeta = undefined;

      await this.coordinator.commit(leaseId);

      if (finalChanges.length > 0) {
        const committedChangeset = this.buildChangeset(
          finalTxId,
          finalOrigin,
          finalMeta,
          finalChanges,
        );
        this.emitCommitAndSubscriptions(committedChangeset);
      }

      return res;
    } catch (err) {
      this.activeTxChanges = [];
      this.activeTxOrigin = "local";
      this.activeTxMeta = undefined;
      this.isRunningBeforeCommit = false;
      // Clear caches so rollback doesn't leave stale cached table pointers
      this.tableMetaCache.clear();
      this.tableTailPages.clear();
      this.indexTailPages.clear();
      await this.coordinator.rollback(leaseId);
      throw err;
    }
  }

  registerFunction(
    name: string,
    def: UdfDefinition | ((...args: any[]) => any),
  ): this {
    const normName = name.toLowerCase();
    const fnDef: UdfDefinition =
      typeof def === "function" ? { call: def } : { ...def };

    if (!fnDef.call && fnDef.batchCall) {
      const bCall = fnDef.batchCall;
      fnDef.call = (...args: any[]) => bCall([args])[0];
    }

    if (!fnDef.returnType && fnDef.call) {
      try {
        const sample = fnDef.call(1, 1, 1, 1, 1);
        if (typeof sample === "number") {
          fnDef.returnType = Number.isInteger(sample)
            ? DataType.INT32
            : DataType.FLOAT64;
        } else if (typeof sample === "string") {
          fnDef.returnType = DataType.TEXT;
        }
      } catch {
        try {
          const sample = fnDef.call("", "", "", "", "");
          if (typeof sample === "number") {
            fnDef.returnType = Number.isInteger(sample)
              ? DataType.INT32
              : DataType.FLOAT64;
          } else if (typeof sample === "string") {
            fnDef.returnType = DataType.TEXT;
          }
        } catch {
          // Fall back if probing fails
        }
      }
    }

    let entry = this.udfs.get(normName);
    if (!entry) {
      entry = { id: this.nextUdfId++, def: fnDef };
      this.udfs.set(normName, entry);
    } else {
      entry.def = fnDef;
    }
    return this;
  }

  /**
   * Registers a vectorized JavaScript UDF dispatched in fixed 128-row chunks (VECTOR_BATCH_SIZE = 128)
   * to eliminate per-row function call overhead without requiring batchSize configuration.
   */
  registerBatchedFunction(
    name: string,
    batchFn: (argsBatch: any[][]) => any[],
    options?: { deterministic?: boolean; returnType?: DataType },
  ): this {
    return this.registerFunction(name, {
      deterministic: options?.deterministic,
      returnType: options?.returnType,
      batchCall: batchFn,
      call: (...args: any[]) => batchFn([args])[0],
    });
  }

  getUdf(name: string): { id: number; def: UdfDefinition } | undefined {
    return this.udfs.get(name.toLowerCase());
  }

  getUdfMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const [name, entry] of this.udfs.entries()) {
      map.set(name, entry.id);
    }
    return map;
  }

  getUdfDefs(): Map<string, UdfDefinition> {
    const map = new Map<string, UdfDefinition>();
    for (const [name, entry] of this.udfs.entries()) {
      map.set(name, entry.def);
    }
    return map;
  }

  from(tableOrSubquery: string | QueryBuilder | SubquerySelectSpec): QueryBuilder {
    const qb = new QueryBuilder(this, tableOrSubquery);
    notifyLiveQueryTableRead(this, qb.getReferencedTables());
    return qb;
  }

  async explainQuery(
    tableName: string,
    filters: QueryFilter[],
    options?: {
      orderBy?: SortKey[];
      groupBy?: (string | GroupKey)[];
      aggregates?: AggExpr[];
      having?: QueryFilter[];
      select?: any;
      selectExprs?: ParsedSelectExpr[];
      joins?: JoinClause[];
      limit?: number;
      offset?: number;
      planner?: QueryPlanner;
    },
  ): Promise<ExplainOutput> {
    return this.coordinator.leaseQueue.enqueue(
      () => this._explainQueryInternal(tableName, filters, options),
      this.currentLeaseId ?? undefined,
    );
  }

  private async _explainQueryInternal(
    tableName: string,
    filters: QueryFilter[],
    options?: {
      orderBy?: SortKey[];
      groupBy?: (string | GroupKey)[];
      aggregates?: AggExpr[];
      having?: QueryFilter[];
      select?: any;
      selectExprs?: ParsedSelectExpr[];
      joins?: JoinClause[];
      limit?: number;
      offset?: number;
      planner?: QueryPlanner;
    },
  ): Promise<ExplainOutput> {
    const table = await this._getTableInternal(tableName);

    const joinPlans: JoinPlan[] = [];
    if (options?.joins && options.joins.length > 0) {
      if (1 + options.joins.length > 16) {
        throw new TooManyCursorsError(1 + options.joins.length, 16);
      }
      for (let i = 0; i < options.joins.length; i++) {
        const j = options.joins[i];
        const joinedTable = await this._getTableInternal(j.table);
        joinPlans.push({
          type: j.type,
          table: joinedTable,
          cursor: i + 1,
          leftCol: j.leftCol,
          op: j.op,
          rightCol: j.rightCol,
        });
      }
    }

    const bytecode = compileQuery({
      table,
      joinedTables: joinPlans.length > 0 ? joinPlans : undefined,
      filters,
      orderBy: options?.orderBy,
      groupBy: options?.groupBy,
      aggregates: options?.aggregates,
      having: options?.having,
      selectExprs: options?.selectExprs,
      udfNameMap: this.getUdfMap(),
      udfDefs: this.getUdfDefs(),
      limit: options?.limit,
      offset: options?.offset,
      planner: options?.planner ?? this.planner,
    });
    const executionTables: TableMeta[] =
      (bytecode as any).allTables ??
      (joinPlans.length > 0
        ? [table, ...joinPlans.map((j) => j.table)]
        : [table]);
    const drivingTable = executionTables[0];
    const instructions = disassembleBytecode(bytecode, drivingTable);
    const assembly = formatDisassembly(instructions);
    const indexScan =
      (bytecode as any).indexScan ?? (bytecode as any).table0Scan;
    const scanType = indexScan ? "IndexScan" : "TableScan";
    const indexName = indexScan ? indexScan.index.name : undefined;
    const joinedTableScans = (bytecode as any).joinedTableScans as
      | {
          tableIndex: number;
          tableName: string;
          scanType: "IndexScan" | "TableScan";
          indexName?: string;
        }[]
      | undefined;

    const decoratedJoins = options?.joins?.map((j) => {
      const scanInfo = joinedTableScans?.find(
        (s) => s.tableName.toLowerCase() === j.table.toLowerCase(),
      );
      if (scanInfo && scanInfo.scanType === "IndexScan") {
        return {
          ...j,
          scanType: scanInfo.scanType,
          indexName: scanInfo.indexName,
        };
      }
      return j;
    });

    return {
      plan: {
        table: drivingTable.name,
        rootPageId: drivingTable.rootPageId,
        scanType,
        indexName,
        filters,
        orderBy: options?.orderBy,
        groupBy: options?.groupBy,
        aggregates: options?.aggregates,
        having: options?.having,
        select: options?.select,
        joins: decoratedJoins,
        limit: options?.limit,
        offset: options?.offset,
        estimatedCost: (bytecode as any).estimatedCost,
        estimatedRows: (bytecode as any).estimatedRows,
        joinOrder: (bytecode as any).joinOrder,
        isOrderSatisfied:
          (bytecode as any).isOrderSatisfied ??
          (bytecode as any).planMetrics?.isOrderSatisfied ??
          false,
        sortCostAvoided:
          ((bytecode as any).isOrderSatisfied ??
            (bytecode as any).planMetrics?.isOrderSatisfied ??
            false)
            ? ((bytecode as any).planMetrics?.sortCostAvoided ?? undefined)
            : undefined,
      },
      bytecodeSize: bytecode.byteLength,
      instructions,
      assembly,
    };
  }

  executeQuery(
    tableName: string,
    filters: QueryFilter[],
    options: QueryExecutionOptions,
  ): Promise<DbRow[]> {
    const callerTracker = getActiveLiveQueryTracker();
    const referencedTables = [
      tableName,
      ...(options.joins ? options.joins.map((j) => j.table) : []),
    ];
    notifyLiveQueryTableRead(this, referencedTables);
    const promise = this.coordinator.leaseQueue.enqueue(
      () => this._executeQueryInternal(tableName, filters, options),
      this.currentLeaseId ?? undefined,
    );
    return trackLiveQueryPromise(promise, callerTracker);
  }

  private async _extractColumnarBatch(
    outputColumns: ColumnMeta[],
    view: DataView,
    offsets: Int32Array,
    neededCols: Set<string>,
  ): Promise<Record<string, any[]>> {
    const count = offsets.length;
    const col_count = outputColumns.length;
    const null_bitmap_bytes = (col_count + 7) >> 3;

    const result: Record<string, any[]> = Object.create(null);
    for (let i = 0; i < col_count; i++) {
      const c = outputColumns[i];
      if (
        neededCols.has(c.name) ||
        (c.name.includes(".") &&
          neededCols.has(c.name.slice(c.name.lastIndexOf(".") + 1)))
      ) {
        const arr = new Array(count);
        result[c.name] = arr;
        if (c.name.includes(".")) {
          const short = c.name.slice(c.name.lastIndexOf(".") + 1);
          if (result[short] === undefined) {
            result[short] = arr;
          }
        }
      }
    }

    const textDecoder = new TextDecoder();
    const hasVarColsNeeded = outputColumns.some(
      (c) =>
        (c.type === DataType.TEXT || c.type === DataType.BLOB) &&
        (neededCols.has(c.name) ||
          (c.name.includes(".") &&
            neededCols.has(c.name.slice(c.name.lastIndexOf(".") + 1)))),
    );

    let lastNeededColIdx = -1;
    for (let i = 0; i < col_count; i++) {
      const c = outputColumns[i];
      if (
        neededCols.has(c.name) ||
        (c.name.includes(".") &&
          neededCols.has(c.name.slice(c.name.lastIndexOf(".") + 1)))
      ) {
        lastNeededColIdx = i;
      }
    }

    const pendingOverflow: Array<{
      colArr: any[];
      rowIdx: number;
      firstPageId: number;
      totalLen: number;
      isText: boolean;
    }> = [];

    for (let rowIdx = 0; rowIdx < count; rowIdx++) {
      const record_offset = offsets[rowIdx];
      const record_flags = view.getUint8(record_offset);
      if ((record_flags & 0x01) === 0) {
        continue;
      }
      const record_length = view.getUint16(record_offset + 1, true);
      const record_end = record_offset + record_length;
      if (
        record_length < 3 + null_bitmap_bytes ||
        record_end > view.byteLength
      ) {
        continue;
      }

      const bitmap_start = record_offset + 3;
      const fixed_start = bitmap_start + null_bitmap_bytes;

      let var_offset_table_start = 0;
      let min_payload_rel_offset = 0;

      if (hasVarColsNeeded) {
        let current_fixed_offset = fixed_start;
        let total_var_cols = 0;
        let cur_bitmap_byte = col_count > 0 ? view.getUint8(bitmap_start) : 0;
        for (let i = 0; i < col_count; i++) {
          if ((i & 7) === 0 && i > 0) {
            cur_bitmap_byte = view.getUint8(bitmap_start + (i >> 3));
          }
          const c_type = outputColumns[i].type;
          if (c_type === DataType.TEXT || c_type === DataType.BLOB) {
            total_var_cols++;
          }
          if ((cur_bitmap_byte & (1 << (i & 7))) === 0) {
            if (c_type === DataType.INT32) current_fixed_offset += 4;
            else if (c_type === DataType.INT64 || c_type === DataType.FLOAT64)
              current_fixed_offset += 8;
            else if (c_type === DataType.UUID || c_type === DataType.ULID)
              current_fixed_offset += 16;
          }
        }

        var_offset_table_start = current_fixed_offset;
        const var_offset_table_end =
          var_offset_table_start + (total_var_cols << 2);
        if (var_offset_table_end > record_end) {
          continue;
        }
        min_payload_rel_offset = var_offset_table_end - record_offset;
      }

      let current_fixed_offset = fixed_start;
      let var_col_idx = 0;
      let cur_bitmap_byte = col_count > 0 ? view.getUint8(bitmap_start) : 0;
      const endColIdx = hasVarColsNeeded ? col_count : lastNeededColIdx + 1;
      for (let i = 0; i < endColIdx; i++) {
        if ((i & 7) === 0 && i > 0) {
          cur_bitmap_byte = view.getUint8(bitmap_start + (i >> 3));
        }
        const col = outputColumns[i];
        const c_type = col.type;
        const is_null = (cur_bitmap_byte & (1 << (i & 7))) !== 0;
        const colArr = result[col.name];

        if (is_null) {
          if (colArr) {
            colArr[rowIdx] = null;
          }
          if (c_type === DataType.TEXT || c_type === DataType.BLOB) {
            var_col_idx++;
          }
          continue;
        }

        switch (c_type) {
          case DataType.INT32:
            if (colArr) {
              colArr[rowIdx] = view.getInt32(current_fixed_offset, true);
            }
            current_fixed_offset += 4;
            break;
          case DataType.INT64:
            if (colArr) {
              colArr[rowIdx] = view.getBigInt64(current_fixed_offset, true);
            }
            current_fixed_offset += 8;
            break;
          case DataType.FLOAT64:
            if (colArr) {
              colArr[rowIdx] = view.getFloat64(current_fixed_offset, true);
            }
            current_fixed_offset += 8;
            break;
          case DataType.UUID: {
            if (colArr) {
              const slice = new Uint8Array(
                view.buffer,
                view.byteOffset + current_fixed_offset,
                16,
              );
              colArr[rowIdx] = UuidCodec.decode(slice, 0);
            }
            current_fixed_offset += 16;
            break;
          }
          case DataType.ULID: {
            if (colArr) {
              const slice = new Uint8Array(
                view.buffer,
                view.byteOffset + current_fixed_offset,
                16,
              );
              colArr[rowIdx] = UlidCodec.decode(slice, 0);
            }
            current_fixed_offset += 16;
            break;
          }
          case DataType.TEXT: {
            if (colArr) {
              const table_entry_offset =
                var_offset_table_start + (var_col_idx << 2);
              const rel_offset = view.getUint16(table_entry_offset, true);
              const len = view.getUint16(table_entry_offset + 2, true);
              const hasArenaRefFlag =
                (record_flags & ROW_FLAG_HAS_ARENA_REF) !== 0;
              const hasOverflowFlag =
                (record_flags & ROW_FLAG_HAS_OVERFLOW) !== 0;
              if (hasArenaRefFlag && (len & ARENA_REF_LEN_FLAG) !== 0) {
                if (
                  rel_offset >= min_payload_rel_offset &&
                  rel_offset + OVERFLOW_DESCRIPTOR_SIZE <= record_length &&
                  record_offset + rel_offset + OVERFLOW_DESCRIPTOR_SIZE <=
                    view.byteLength
                ) {
                  const dataOff = view.getUint32(
                    record_offset + rel_offset,
                    true,
                  );
                  const dataLen = view.getUint32(
                    record_offset + rel_offset + 4,
                    true,
                  );
                  if (
                    dataOff >= this.pool.transientArenaOffset &&
                    dataOff + dataLen <= view.byteLength
                  ) {
                    colArr[rowIdx] =
                      dataLen === 0
                        ? ""
                        : textDecoder.decode(
                            new Uint8Array(
                              view.buffer,
                              view.byteOffset + dataOff,
                              dataLen,
                            ),
                          );
                  } else {
                    colArr[rowIdx] = null;
                  }
                } else {
                  colArr[rowIdx] = null;
                }
              } else if (hasOverflowFlag && (len & OVERFLOW_LEN_FLAG) !== 0) {
                if (
                  rel_offset >= min_payload_rel_offset &&
                  rel_offset + OVERFLOW_DESCRIPTOR_SIZE <= record_length &&
                  record_offset + rel_offset + OVERFLOW_DESCRIPTOR_SIZE <=
                    view.byteLength
                ) {
                  pendingOverflow.push({
                    colArr,
                    rowIdx,
                    firstPageId: view.getUint32(
                      record_offset + rel_offset,
                      true,
                    ),
                    totalLen: view.getUint32(
                      record_offset + rel_offset + 4,
                      true,
                    ),
                    isText: true,
                  });
                } else {
                  colArr[rowIdx] = null;
                }
              } else if (len === 0) {
                colArr[rowIdx] = "";
              } else if (
                rel_offset >= min_payload_rel_offset &&
                rel_offset + len <= record_length &&
                record_offset + rel_offset + len <= view.byteLength
              ) {
                const payload_offset =
                  view.byteOffset + record_offset + rel_offset;
                const text_bytes = new Uint8Array(
                  view.buffer,
                  payload_offset,
                  len,
                );
                colArr[rowIdx] = textDecoder.decode(text_bytes);
              } else {
                colArr[rowIdx] = null;
              }
            }
            var_col_idx++;
            break;
          }
          case DataType.BLOB: {
            if (colArr) {
              const table_entry_offset =
                var_offset_table_start + (var_col_idx << 2);
              const rel_offset = view.getUint16(table_entry_offset, true);
              const len = view.getUint16(table_entry_offset + 2, true);
              const hasArenaRefFlag =
                (record_flags & ROW_FLAG_HAS_ARENA_REF) !== 0;
              const hasOverflowFlag =
                (record_flags & ROW_FLAG_HAS_OVERFLOW) !== 0;
              if (hasArenaRefFlag && (len & ARENA_REF_LEN_FLAG) !== 0) {
                if (
                  rel_offset >= min_payload_rel_offset &&
                  rel_offset + OVERFLOW_DESCRIPTOR_SIZE <= record_length &&
                  record_offset + rel_offset + OVERFLOW_DESCRIPTOR_SIZE <=
                    view.byteLength
                ) {
                  const dataOff = view.getUint32(
                    record_offset + rel_offset,
                    true,
                  );
                  const dataLen = view.getUint32(
                    record_offset + rel_offset + 4,
                    true,
                  );
                  if (
                    dataOff >= this.pool.transientArenaOffset &&
                    dataOff + dataLen <= view.byteLength
                  ) {
                    colArr[rowIdx] = new Uint8Array(
                      view.buffer.slice(
                        view.byteOffset + dataOff,
                        view.byteOffset + dataOff + dataLen,
                      ),
                    );
                  } else {
                    colArr[rowIdx] = null;
                  }
                } else {
                  colArr[rowIdx] = null;
                }
              } else if (hasOverflowFlag && (len & OVERFLOW_LEN_FLAG) !== 0) {
                if (
                  rel_offset >= min_payload_rel_offset &&
                  rel_offset + OVERFLOW_DESCRIPTOR_SIZE <= record_length &&
                  record_offset + rel_offset + OVERFLOW_DESCRIPTOR_SIZE <=
                    view.byteLength
                ) {
                  pendingOverflow.push({
                    colArr,
                    rowIdx,
                    firstPageId: view.getUint32(
                      record_offset + rel_offset,
                      true,
                    ),
                    totalLen: view.getUint32(
                      record_offset + rel_offset + 4,
                      true,
                    ),
                    isText: false,
                  });
                } else {
                  colArr[rowIdx] = null;
                }
              } else if (len === 0) {
                colArr[rowIdx] = new Uint8Array(0);
              } else if (
                rel_offset >= min_payload_rel_offset &&
                rel_offset + len <= record_length &&
                record_offset + rel_offset + len <= view.byteLength
              ) {
                const payload_offset =
                  view.byteOffset + record_offset + rel_offset;
                colArr[rowIdx] = new Uint8Array(
                  view.buffer.slice(payload_offset, payload_offset + len),
                );
              } else {
                colArr[rowIdx] = null;
              }
            }
            var_col_idx++;
            break;
          }
        }
      }
    }

    for (let p = 0; p < pendingOverflow.length; p++) {
      const item = pendingOverflow[p];
      const bytes = await this._readOverflowChain(
        item.firstPageId,
        item.totalLen,
      );
      item.colArr[item.rowIdx] = item.isText
        ? textDecoder.decode(bytes)
        : bytes;
    }

    return result;
  }

  private async _executeQueryInternal(
    tableName: string,
    filters: QueryFilter[],
    options: QueryExecutionOptions,
  ): Promise<DbRow[]> {
    const table = await this._getTableInternal(tableName);

    const joinedTablesMeta: TableMeta[] = [];
    const joinPlans: JoinPlan[] = [];
    if (options.joins && options.joins.length > 0) {
      if (1 + options.joins.length > 16) {
        throw new TooManyCursorsError(1 + options.joins.length, 16);
      }
      for (let i = 0; i < options.joins.length; i++) {
        const j = options.joins[i];
        const joinedTable = await this._getTableInternal(j.table);
        joinedTablesMeta.push(joinedTable);
        joinPlans.push({
          type: j.type,
          table: joinedTable,
          cursor: i + 1,
          leftCol: j.leftCol,
          op: j.op,
          rightCol: j.rightCol,
        });
      }
    }

    let orderBy = options.orderBy;
    if (!orderBy && options.sortCol) {
      orderBy = [{ colName: options.sortCol, direction: options.sortDir }];
    }

    const hasUdfs = this.udfs.size > 0;
    const hasBatchedWhere = Boolean(
      options.batchedWhereFilters && options.batchedWhereFilters.length > 0,
    );
    const plan: QueryPlan = {
      table,
      joinedTables: joinPlans.length > 0 ? joinPlans : undefined,
      filters,
      orderBy,
      groupBy: options.groupBy,
      aggregates: options.aggregates,
      having: options.having,
      selectExprs: options.selectExprs,
      udfNameMap: hasUdfs ? this.getUdfMap() : undefined,
      udfDefs: hasUdfs ? this.getUdfDefs() : undefined,
      limit: hasBatchedWhere
        ? undefined
        : options.limit !== null
          ? options.limit
          : undefined,
      offset: hasBatchedWhere
        ? undefined
        : options.offset !== null
          ? options.offset
          : undefined,
      planner: options.planner ?? this.planner,
    };

    const bytecode = compileQuery(plan);

    const executionTables: TableMeta[] = (bytecode as any).allTables ?? [
      table,
      ...joinedTablesMeta,
    ];

    resetVmContext(this.vmCtx, executionTables[0], executionTables);
    this.vmCtx.maxQueryMemory = this.pool.maxQueryMemory;
    const initCtxOff = this.pool.offsets.vmContextOffset;
    this.pool.view.setUint32(initCtxOff + VM_CTX_PHYS_ARENA_USED, 0, true);
    this.pool.view.setUint32(initCtxOff + VM_CTX_SCRATCH_ARENA_USED, 0, true);
    this.pool.view.setUint32(initCtxOff + VM_CTX_PHYS_ARENA_FLOOR, 0, true);
    if ((bytecode as any).inSets) {
      this.vmCtx.inSets = (bytecode as any).inSets;
    }
    const keyInfos = (bytecode as any).keyInfos ?? plan.keyInfos;
    if (keyInfos) {
      this.vmCtx.keyInfos = keyInfos;
    }

    if (hasUdfs) {
      const udfsRecord: Record<number, (...args: any[]) => any> = {};
      for (const entry of this.udfs.values()) {
        if (entry.def.call) {
          udfsRecord[entry.id] = entry.def.call;
        }
      }
      this.vmCtx.udfs = udfsRecord;
    } else {
      this.vmCtx.udfs = undefined;
    }

    // Determine output columns for page_deserialize_row
    let outputColumns =
      (bytecode as any).outputColumns ?? plan.outputColumns ?? table.columns;
    if (
      (plan.aggregates && plan.aggregates.length > 0) ||
      (plan.groupBy && plan.groupBy.length > 0)
    ) {
      if ((bytecode as any).outputColumns) {
        outputColumns = (bytecode as any).outputColumns;
      } else {
        outputColumns = [];
        const groupByCols = plan.groupBy ?? [];
        for (const gItem of groupByCols) {
          const gColName =
            typeof gItem === "string"
              ? gItem
              : (gItem.colName ??
                (gItem.expr ? deriveDefaultAlias(gItem.expr) : "group_key"));
          const col = table.columns.find((c) => c.name === gColName);
          if (col) {
            outputColumns.push(col);
          } else {
            outputColumns.push({
              name: gColName,
              type: DataType.TEXT,
              flags: ColumnFlag.NONE,
              colOffset: 0,
            });
          }
        }
        for (let j = 0; j < (plan.aggregates?.length ?? 0); j++) {
          const agg = plan.aggregates![j];
          const aggName =
            agg.alias ??
            (agg.colName ? `${agg.func}_${agg.colName}` : agg.func);
          const aggType =
            agg.func === "count" ? DataType.INT32 : DataType.FLOAT64;
          outputColumns.push({
            name: aggName,
            type: aggType,
            flags: ColumnFlag.NONE,
            colOffset: 0,
          });
        }
      }
    }

    this.vmCtx.outputColumns = outputColumns;

    let filterCols: Set<string> | undefined;
    if (hasBatchedWhere) {
      filterCols = new Set<string>();
      for (const f of options.batchedWhereFilters!) {
        if (f.expr) {
          for (const c of extractReferencedColumns(f.expr)) {
            filterCols.add(c);
            if (c.includes(".")) {
              filterCols.add(c.slice(c.lastIndexOf(".") + 1));
            }
          }
        }
        if (f.colName) {
          filterCols.add(f.colName);
          if (f.colName.includes(".")) {
            filterCols.add(f.colName.slice(f.colName.lastIndexOf(".") + 1));
          }
        }
      }
    }

    const rows: DbRow[] = [];
    const stepFn =
      this.wasmCore && this.wasmCore !== this.initialWasmCore
        ? this.wasmCore.vm_step
        : this.vmStepFn;
    let consecutiveStalls = 0;
    let lastPc = -1;
    let lastStatus = -1;
    let lastFaultPage = -1;

    while (true) {
      const status = stepFn(this.vmCtx, this.pool.view, bytecode);

      // Progress Guard: detect and abort if VM execution stalls without forward progress
      if (
        status === lastStatus &&
        this.vmCtx.pc === lastPc &&
        this.vmCtx.resultCount === 0 &&
        (status !== VmStatus.PAGE_FAULT ||
          this.vmCtx.fault_page_id === lastFaultPage)
      ) {
        consecutiveStalls++;
        if (consecutiveStalls > 3) {
          throw new QueryExecutionStalledError(
            `Bytecode VM execution stalled without forward progress: PC=${this.vmCtx.pc}, status=${status}`,
          );
        }
      } else {
        consecutiveStalls = 0;
        lastPc = this.vmCtx.pc;
        lastStatus = status;
        lastFaultPage =
          status === VmStatus.PAGE_FAULT ? this.vmCtx.fault_page_id : -1;
      }

      if (status === VmStatus.BUFFER_FULL && this.vmCtx.resultCount === 0) {
        throw new RowSizeLimitExceededError(
          `Result buffer full with 0 rows emitted at PC=${this.vmCtx.pc} (row size exceeds buffer capacity).`,
        );
      }

      // Temporarily pin active cursor pages (and fault_page_id) across acquirePage + chunk hydration
      // so loading overflow pages during deserialization cannot evict pages the VM is actively scanning.
      const pinnedCursorSlots: number[] = [];
      const pinActiveCursorPage = (pageId: number) => {
        if (pageId > 1) {
          const s = this.pool.getResidentSlot(pageId);
          if (s > 0 && !pinnedCursorSlots.includes(s)) {
            this.pool.pinSlot(s);
            pinnedCursorSlots.push(s);
          }
        }
      };

      try {
        if (status === VmStatus.PAGE_FAULT || status === VmStatus.BUFFER_FULL) {
          const cursors = this.vmCtx.cursors ?? [this.vmCtx.cursor];
          for (const c of cursors) {
            if (c && c.pageId > 1) {
              pinActiveCursorPage(c.pageId);
            }
          }
        }

        if (status === VmStatus.PAGE_FAULT) {
          await this.driver.acquirePage(this.vmCtx.fault_page_id);
          pinActiveCursorPage(this.vmCtx.fault_page_id);
          this.vmCtx.status = VmStatus.RUNNING;

          if (
            hasBatchedWhere &&
            this.vmCtx.resultOffset + 4096 < RESULT_BUFFER_SIZE
          ) {
            continue;
          }
        }

        // Hydrate rows from Output Result Buffer for current chunk
        if (hasBatchedWhere) {
          const count = this.vmCtx.resultCount;
          if (count > 0) {
            const offsets = new Int32Array(count);
            let curOff = 0;
            for (let i = 0; i < count; i++) {
              const rowLen = this.pool.view.getUint16(
                RESULT_BUFFER_OFFSET + curOff,
                true,
              );
              offsets[i] = RESULT_BUFFER_OFFSET + curOff + 2;
              curOff += 2 + rowLen;
            }

            const colData = await this._extractColumnarBatch(
              outputColumns,
              this.pool.view,
              offsets,
              filterCols!,
            );

            let surviving = new Uint32Array(count);
            for (let i = 0; i < count; i++) surviving[i] = i;
            let survivingCount = count;

            const udfs = (name: string) => this.getUdf(name)?.def;
            const rowCache = options.exprCache
              ? new Array<Map<string, any>>(count)
              : undefined;

            for (const f of options.batchedWhereFilters!) {
              if (survivingCount === 0) break;
              if (f.type === "expr" && f.expr) {
                const batchResults = evalExprNodeBatch(
                  f.expr,
                  colData,
                  udfs,
                  VECTOR_BATCH_SIZE,
                  rowCache,
                );
                let nextCount = 0;
                for (let i = 0; i < survivingCount; i++) {
                  const idx = surviving[i];
                  const val = batchResults[idx];
                  if (val && val !== 0) {
                    surviving[nextCount++] = idx;
                  }
                }
                survivingCount = nextCount;
              }
            }

            for (let i = 0; i < survivingCount; i++) {
              const idx = surviving[i];
              const rowOff = offsets[idx];
              const record =
                (this.pool.view.getUint8(rowOff) & ROW_FLAG_HAS_OVERFLOW) !== 0
                  ? await this._deserializeRowWithOverflow(
                      outputColumns,
                      this.pool.view,
                      rowOff,
                      undefined,
                      false,
                      true,
                      this.pool.transientArenaOffset,
                    )
                  : page_deserialize_row(
                      outputColumns,
                      this.pool.view,
                      rowOff,
                      undefined,
                      undefined,
                      true,
                      this.pool.transientArenaOffset,
                    );
              if (record) {
                if (options.exprCache && rowCache && rowCache[idx]) {
                  options.exprCache.set(record, rowCache[idx]);
                }
                rows.push(record);
              }
            }
          }
        } else {
          let currentOffset = 0;
          for (let i = 0; i < this.vmCtx.resultCount; i++) {
            const rowLen = this.pool.view.getUint16(
              RESULT_BUFFER_OFFSET + currentOffset,
              true,
            );
            const rowRecordOffset = RESULT_BUFFER_OFFSET + currentOffset + 2;

            const record =
              (this.pool.view.getUint8(rowRecordOffset) &
                ROW_FLAG_HAS_OVERFLOW) !==
              0
                ? await this._deserializeRowWithOverflow(
                    outputColumns,
                    this.pool.view,
                    rowRecordOffset,
                    undefined,
                    false,
                    true,
                    this.pool.transientArenaOffset,
                  )
                : page_deserialize_row(
                    outputColumns,
                    this.pool.view,
                    rowRecordOffset,
                    undefined,
                    undefined,
                    true,
                    this.pool.transientArenaOffset,
                  );
            if (record) {
              rows.push(record);
            }

            currentOffset += 2 + rowLen;
          }
        }
      } finally {
        for (const s of pinnedCursorSlots) {
          this.pool.unpinSlot(s);
        }
      }

      const canEarlyExitLimit =
        !options.orderBy &&
        (!options.aggregates || options.aggregates.length === 0) &&
        (!options.groupBy || options.groupBy.length === 0) &&
        options.limit !== null &&
        options.limit !== undefined;

      if (
        canEarlyExitLimit &&
        options.limit != null &&
        rows.length >= (options.offset ?? 0) + options.limit
      ) {
        break;
      }

      if (status === VmStatus.DONE) {
        break;
      } else if (
        status === VmStatus.BUFFER_FULL ||
        status === VmStatus.PAGE_FAULT
      ) {
        this.vmCtx.resultOffset = 0;
        this.vmCtx.resultCount = 0;
        this.vmCtx.status = VmStatus.RUNNING;
        const drainCtxOff = this.pool.offsets.vmContextOffset;
        let hasOpenState = false;
        for (let s = 0; s < 4; s++) {
          if (
            this.pool.view.getUint8(
              drainCtxOff +
                VM_CTX_SORTERS_OFF +
                s * VM_SORTER_SIZE +
                VM_SRT_IS_OPEN,
            ) !== 0
          ) {
            hasOpenState = true;
            break;
          }
        }
        if (!hasOpenState) {
          for (let a = 0; a < 4; a++) {
            if (
              this.pool.view.getUint8(
                drainCtxOff +
                  VM_CTX_AGGS_OFF +
                  a * VM_AGG_SIZE +
                  VM_AGG_IS_OPEN,
              ) !== 0
            ) {
              hasOpenState = true;
              break;
            }
          }
        }
        if (!hasOpenState) {
          const floor = this.pool.view.getUint32(
            drainCtxOff + VM_CTX_PHYS_ARENA_FLOOR,
            true,
          );
          this.pool.view.setUint32(
            drainCtxOff + VM_CTX_PHYS_ARENA_USED,
            floor,
            true,
          );
        }
      } else if (status === VmStatus.ARENA_EXHAUSTED) {
        this.vmCtx.arenaOffset = 0;
        throw new QueryArenaExhaustedError();
      } else if (status === VmStatus.TIMEOUT) {
        throw new QueryTimeoutError();
      } else if (status === VmStatus.INVALID_BYTECODE) {
        throw new InvalidBytecodeError();
      } else {
        throw new Error(`VM execution error: status=${status}`);
      }
    }

    Object.defineProperty(rows, "isOrderSatisfied", {
      value: (bytecode as any).isOrderSatisfied ?? false,
      writable: true,
      enumerable: false,
      configurable: true,
    });

    if (hasBatchedWhere) {
      Object.defineProperty(rows, "batchedWhereFiltered", {
        value: true,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }

    return rows;
  }

  /**
   * Deduplicated Monotonic Checkpointing (Section 4.3):
   * Replays committed WAL frames and resident memory slots to main storage,
   * flushes main storage, and truncates WAL to 0.
   */
  async checkpoint(): Promise<{ pagesWritten: number }> {
    return this.coordinator.checkpoint();
  }

  /**
   * Exports the entire database as a self-contained binary image (totalPages * 4096 bytes)
   * with verified IEEE 802.3 CRC32 checksums on every page.
   */
  async exportBinary(): Promise<Uint8Array> {
    return this.coordinator.leaseQueue.enqueue(async () => {
      if (!this.coordinator.isInTransaction()) {
        await this.coordinator.executeCheckpoint();
        await this.driver.flushAllDirty();
      }

      const page1View = this.pool.getSlotDataView(0);
      const totalPages = catalog_get_total_pages(page1View);
      const out = new Uint8Array(totalPages * PAGE_SIZE);

      // Copy Page 1 from Slot 0 and stamp valid Page 1 CRC32 checksum
      out.set(this.pool.getPageBytesInSlot(0), 0);
      const outPage1View = new DataView(out.buffer, out.byteOffset, PAGE_SIZE);
      catalog_update_page1_checksum(outPage1View, 0);

      // Copy Pages 2..totalPages
      const missingPageIds: number[] = [];
      for (let p = 2; p <= totalPages; p++) {
        if (
          this.pool.getResidentSlot(p) === -1 &&
          !this.coordinator.hasSpilledPage(p)
        ) {
          missingPageIds.push(p);
        }
      }
      const diskPages =
        missingPageIds.length > 0
          ? await this.vfs.readPages(missingPageIds)
          : [];
      const diskPageMap = new Map<number, Uint8Array | null>();
      for (let i = 0; i < missingPageIds.length; i++) {
        diskPageMap.set(missingPageIds[i], diskPages[i] ?? null);
      }

      for (let p = 2; p <= totalPages; p++) {
        const offset = (p - 1) * PAGE_SIZE;
        const slice = out.subarray(offset, offset + PAGE_SIZE);
        const residentSlot = this.pool.getResidentSlot(p);

        if (residentSlot !== -1) {
          slice.set(this.pool.getPageBytesInSlot(residentSlot));
        } else if (this.coordinator.hasSpilledPage(p)) {
          slice.set(this.coordinator.getSpilledPage(p)!);
        } else {
          const diskPage = diskPageMap.get(p);
          if (!diskPage) {
            throw new InvalidDatabaseError(
              `Database page ${p} is missing from storage (expected totalPages=${totalPages})`,
            );
          }
          if (diskPage.byteLength !== PAGE_SIZE) {
            throw new InvalidDatabaseError(
              `Database page ${p} has invalid size ${diskPage.byteLength} (expected ${PAGE_SIZE})`,
            );
          }
          const storedChk = new DataView(
            diskPage.buffer,
            diskPage.byteOffset,
            PAGE_SIZE,
          ).getUint32(12, true);
          if (storedChk !== 0) {
            const computedChk = computePageChecksum(diskPage);
            if (computedChk !== storedChk) {
              throw new CorruptPageError(p, storedChk, computedChk);
            }
          }
          slice.set(diskPage);
        }

        // Stamp CRC32 checksum at page header offset 12..15
        const chk = computePageChecksum(slice);
        new DataView(slice.buffer, slice.byteOffset, PAGE_SIZE).setUint32(
          12,
          chk,
          true,
        );
      }

      return out;
    }, this.currentLeaseId ?? undefined);
  }

  /**
   * Analyzes fragmentation and rebuilds the database into a freshly compacted
   * layout, reclaiming free pages, orphaned/unreferenced pages, and intra-page
   * fragmentation while preserving schemas, rows, indexes, and auto-increment counters.
   */
  async compact(options: CompactOptions = {}): Promise<CompactResult> {
    const dryRun = Boolean(options.dryRun);
    const batchSize = options.batchSize ?? 500;
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new RangeError(
        `Invalid compact batchSize: ${batchSize}. Must be a positive integer`,
      );
    }
    const minReclaimPages = options.minReclaimPages;
    if (
      minReclaimPages !== undefined &&
      (!Number.isInteger(minReclaimPages) || minReclaimPages < 0)
    ) {
      throw new RangeError(
        `Invalid compact minReclaimPages: ${minReclaimPages}. Must be a non-negative integer`,
      );
    }

    if (!dryRun) {
      this.assertWritable("compact");
    }
    if (this.coordinator.isInTransaction()) {
      throw new Error(
        "Cannot compact database while a transaction is active",
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      const page1View = this.pool.getSlotDataView(0);
      const origHeader = catalog_read_page1_header(page1View, false);
      const pagesBefore = origHeader.totalPages;
      const bytesBefore = pagesBefore * PAGE_SIZE;
      const origSchemaVersion = origHeader.schemaVersion;
      const origChangeCounter = origHeader.changeCounter;

      const sourcePager = {
        getPageBytes: (pageId: number) => {
          const slot = this.pool.getResidentSlot(pageId);
          if (slot !== -1) return this.pool.getPageBytesInSlot(slot);
          return new Uint8Array(PAGE_SIZE);
        },
      };

      const tableDescs = catalog_list_table_descriptors(page1View, sourcePager);
      const tableSnapshots: Array<{
        meta: TableMeta;
        secIndexes: IndexDescriptor[];
      }> = [];
      for (const desc of tableDescs) {
        // Ensure column catalog chain pages are loaded into the pool and bypass
        // lowercase `tableMetaCache` so case-variant table names never collide.
        let catPid = desc.colCatalogPageId;
        const visitedColCats = new Set<number>();
        while (
          catPid >= 2 &&
          catPid <= pagesBefore &&
          !visitedColCats.has(catPid)
        ) {
          visitedColCats.add(catPid);
          const cSlot = await this.driver.acquirePage(catPid);
          catPid = catalog_read_page_header(
            this.pool.getSlotDataView(cSlot),
            0,
          ).nextColCatalogPageId;
        }
        const meta = catalog_load_table_meta(page1View, sourcePager, desc.name);
        const secIndexes = catalog_list_table_indexes(
          page1View,
          meta.tableId,
          sourcePager,
        ).filter((idx) => (idx.flags & IndexFlag.PRIMARY) === 0);
        tableSnapshots.push({ meta, secIndexes });
      }

      // Snapshot all pages 2..pagesBefore once to compute pre-compaction fragmentation metrics
      const missingPageIds: number[] = [];
      for (let p = 2; p <= pagesBefore; p++) {
        if (
          this.pool.getResidentSlot(p) === -1 &&
          !this.coordinator.hasSpilledPage(p)
        ) {
          missingPageIds.push(p);
        }
      }
      const fetchedPages =
        missingPageIds.length > 0
          ? await this.vfs.readPages(missingPageIds)
          : [];
      const diskPageMap = new Map<number, Uint8Array | null>();
      for (let i = 0; i < missingPageIds.length; i++) {
        diskPageMap.set(missingPageIds[i], fetchedPages[i] ?? null);
      }
      const getPageSnapshot = (pageId: number): Uint8Array | null => {
        if (pageId < 1 || pageId > pagesBefore) return null;
        if (pageId === 1) return this.pool.getPageBytesInSlot(0);
        const slot = this.pool.getResidentSlot(pageId);
        if (slot !== -1) return this.pool.getPageBytesInSlot(slot);
        if (this.coordinator.hasSpilledPage(pageId)) {
          return this.coordinator.getSpilledPage(pageId) ?? null;
        }
        return diskPageMap.get(pageId) ?? null;
      };

      const reachable = new Set<number>([1]);
      let catalogPagesCount = 1;
      const markCatalogChain = (startPid: number) => {
        let cur = startPid;
        while (cur >= 2 && cur <= pagesBefore && !reachable.has(cur)) {
          reachable.add(cur);
          catalogPagesCount++;
          const bytes = getPageSnapshot(cur);
          if (!bytes) break;
          const view = new DataView(bytes.buffer, bytes.byteOffset, PAGE_SIZE);
          cur = catalog_read_page_header(view, 0).nextColCatalogPageId;
        }
      };
      const markOverflowChain = (startPid: number) => {
        let cur = startPid;
        while (cur >= 2 && cur <= pagesBefore && !reachable.has(cur)) {
          const bytes = getPageSnapshot(cur);
          if (!bytes) break;
          const view = new DataView(bytes.buffer, bytes.byteOffset, PAGE_SIZE);
          if (page_get_type(view, 0) !== PAGE_TYPE_OVERFLOW) break;
          reachable.add(cur);
          cur = page_get_overflow_next_page_id(view, 0);
        }
      };
      const maxSlotsPerPage = Math.floor((PAGE_SIZE - 16) / 2);
      const markBTreeReachable = (
        startPid: number,
        columns?: ColumnMeta[],
      ) => {
        const stack: number[] = [];
        if (startPid >= 2 && startPid <= pagesBefore) stack.push(startPid);
        while (stack.length > 0) {
          const pid = stack.pop()!;
          if (pid < 2 || pid > pagesBefore || reachable.has(pid)) continue;
          const bytes = getPageSnapshot(pid);
          if (!bytes) continue;
          const view = new DataView(bytes.buffer, bytes.byteOffset, PAGE_SIZE);
          const pType = page_get_type(view, 0);
          if (pType === PAGE_TYPE_FREE) continue;
          reachable.add(pid);

          if (
            pType === PAGE_TYPE_LEAF_DATA ||
            pType === PAGE_TYPE_INDEX_LEAF
          ) {
            if (pType === PAGE_TYPE_LEAF_DATA && columns) {
              const cellCount = page_get_cell_count(view, 0);
              if (cellCount > maxSlotsPerPage) {
                throw new CorruptPageError(pid, maxSlotsPerPage, cellCount);
              }
              for (let i = 0; i < cellCount; i++) {
                const off = page_get_cell_offset(view, 0, i);
                if (off < PAGE_SIZE) {
                  const ovIds = page_extract_overflow_descriptors(
                    columns,
                    view,
                    off,
                  );
                  for (let j = 0; j < ovIds.length; j++) {
                    markOverflowChain(ovIds[j]);
                  }
                }
              }
            }
            const nextPid = page_get_next_page_id(view, 0);
            if (nextPid >= 2 && nextPid <= pagesBefore && !reachable.has(nextPid)) {
              stack.push(nextPid);
            }
          } else if (
            pType === PAGE_TYPE_TABLE_INTERIOR ||
            pType === PAGE_TYPE_INDEX_INTERIOR
          ) {
            const cellCount = page_get_cell_count(view, 0);
            if (cellCount > maxSlotsPerPage) {
              throw new CorruptPageError(pid, maxSlotsPerPage, cellCount);
            }
            for (let i = 0; i < cellCount; i++) {
              const off = page_get_cell_offset(view, 0, i);
              if (off > 0 && off + 4 <= PAGE_SIZE) {
                const childId = view.getUint32(off, true);
                if (childId >= 2 && childId <= pagesBefore && !reachable.has(childId)) {
                  stack.push(childId);
                }
              }
            }
            const rightId = page_get_next_page_id(view, 0);
            if (rightId >= 2 && rightId <= pagesBefore && !reachable.has(rightId)) {
              stack.push(rightId);
            }
          }
        }
      };

      markCatalogChain(
        page1View.getUint32(HEADER_OFFSET_NEXT_CATALOG_PAGE_ID, true),
      );
      markCatalogChain(
        page1View.getUint32(HEADER_OFFSET_NEXT_INDEX_CATALOG_PAGE_ID, true),
      );
      for (const { meta, secIndexes } of tableSnapshots) {
        markCatalogChain(meta.colCatalogPageId);
        markBTreeReachable(meta.rootPageId, meta.columns);
        if (meta.pkRootPageId) {
          markBTreeReachable(meta.pkRootPageId);
        }
        for (const idx of secIndexes) {
          markBTreeReachable(idx.rootPageId);
        }
      }

      let freePagesBefore = 0;
      let unreferencedPagesBefore = 0;
      let fragmentedBytesBefore = 0;
      for (let p = 2; p <= pagesBefore; p++) {
        const bytes = getPageSnapshot(p);
        if (!bytes) continue;
        const view = new DataView(bytes.buffer, bytes.byteOffset, PAGE_SIZE);
        const pType = page_get_type(view, 0);
        if (pType === PAGE_TYPE_FREE) {
          freePagesBefore++;
        } else if (!reachable.has(p)) {
          unreferencedPagesBefore++;
        } else if (
          pType === PAGE_TYPE_LEAF_DATA ||
          pType === PAGE_TYPE_INDEX_LEAF
        ) {
          fragmentedBytesBefore += view.getUint16(10, true);
        }
      }
      // Release snapshot memory before allocating the staging database
      diskPageMap.clear();
      fetchedPages.length = 0;

      // Collect table leaf pages in scan order so rows are rebuilt cleanly
      const collectDataLeafPages = async (
        rootPageId: number,
      ): Promise<number[]> => {
        const leaves: number[] = [];
        const visited = new Set<number>();
        const walk = async (pid: number) => {
          let cur = pid;
          while (cur >= 2 && cur <= pagesBefore && !visited.has(cur)) {
            visited.add(cur);
            const slot = await this.driver.acquirePage(cur);
            const view = this.pool.getSlotDataView(slot);
            const pType = page_get_type(view, 0);
            if (pType === PAGE_TYPE_LEAF_DATA) {
              leaves.push(cur);
              cur = page_get_next_page_id(view, 0);
            } else if (pType === PAGE_TYPE_TABLE_INTERIOR) {
              const cellCount = page_get_cell_count(view, 0);
              const children: number[] = [];
              for (let i = 0; i < cellCount; i++) {
                const off = page_get_cell_offset(view, 0, i);
                if (off > 0 && off + 4 <= PAGE_SIZE) {
                  children.push(view.getUint32(off, true));
                }
              }
              const rightChild = page_get_next_page_id(view, 0);
              for (const childId of children) {
                await walk(childId);
              }
              cur = rightChild;
            } else {
              break;
            }
          }
        };
        await walk(rootPageId);
        return leaves;
      };

      // Size staging pool with headroom for catalog pages + simultaneous createTable/page-split pins
      const stagingSlotCount = Math.min(
        MAX_SLOT_COUNT,
        Math.max(this.pool.slotCount, catalogPagesCount + 16),
      );
      const stagingDb = await WebDB.open({
        storage: new TempMemoryVfs(),
        engine: this.engine,
        slotCount: stagingSlotCount,
        crossTabSync: false,
        readAhead: false,
      });

      let rowsCopied = 0;
      let indexesRebuilt = 0;
      let compactedBinary: Uint8Array;

      try {
        const stagingPager = {
          getPageBytes: (pageId: number) => {
            const slot = stagingDb.pool.getResidentSlot(pageId);
            if (slot !== -1) return stagingDb.pool.getPageBytesInSlot(slot);
            return new Uint8Array(PAGE_SIZE);
          },
          markPageDirty: (pageId: number) => {
            const slot = stagingDb.pool.getResidentSlot(pageId);
            if (slot !== -1) stagingDb.pool.markDirty(slot);
          },
        };
        const stagingPage1View = stagingDb.pool.getSlotDataView(0);

        for (const { meta, secIndexes } of tableSnapshots) {
          stagingDb.tableMetaCache.clear();
          const colDefs: ColumnDefinition[] = meta.columns.map((c) => ({
            name: c.name,
            type: c.type,
            primaryKey: (c.flags & ColumnFlag.PRIMARY_KEY) !== 0,
            notNull: (c.flags & ColumnFlag.NOT_NULL) !== 0,
            indexed: (c.flags & ColumnFlag.INDEXED) !== 0,
            autoInc: (c.flags & ColumnFlag.AUTO_INC) !== 0,
          }));
          const createdMeta = await stagingDb.createTable(meta.name, colDefs);
          if (!meta.pkRootPageId && createdMeta.pkRootPageId) {
            // Source table had its PK index dropped; clear embedded PK by exact table slot
            // (never via name lookup, which is case-insensitive and can hit another table).
            await stagingDb.freeTableTreePages(createdMeta.pkRootPageId);
            stagingDb.indexTailPages.delete(createdMeta.pkRootPageId);
            const dropSlotIdx = catalog_find_table_slot(
              stagingPage1View,
              meta.name,
              stagingPager,
            );
            if (dropSlotIdx !== -1) {
              const dropDesc = catalog_read_table_descriptor(
                stagingPage1View,
                dropSlotIdx,
                stagingPager,
              );
              if (dropDesc) {
                catalog_write_table_descriptor(
                  stagingPage1View,
                  dropSlotIdx,
                  {
                    ...dropDesc,
                    pkRootPageId: undefined,
                    pkColumnCount: undefined,
                    pkFlags: undefined,
                    pkColumnIndices: undefined,
                    pkTailPageId: undefined,
                  },
                  stagingPager,
                );
              }
            }
          }
          stagingDb.tableMetaCache.clear();

          const maxSlotsPerPage = Math.floor((PAGE_SIZE - 16) / 2);
          const leafPages = await collectDataLeafPages(meta.rootPageId);
          let batch: DbRow[] = [];
          for (const leafPid of leafPages) {
            let slot = await this.driver.acquirePage(leafPid);
            let view = this.pool.getSlotDataView(slot);
            const cellCount = page_get_cell_count(view, 0);
            if (cellCount > maxSlotsPerPage) {
              throw new CorruptPageError(leafPid, maxSlotsPerPage, cellCount);
            }
            for (let i = 0; i < cellCount; i++) {
              slot = await this.driver.acquirePage(leafPid);
              view = this.pool.getSlotDataView(slot);
              const cellOffset = page_get_cell_offset(view, 0, i);
              const row = await this._deserializeRowWithOverflow(
                meta.columns,
                view,
                cellOffset,
                undefined,
                true,
              );
              if (!row) {
                throw new CorruptPageError(leafPid, 0, 0);
              }
              batch.push(row);
              if (batch.length >= batchSize) {
                const toInsert = batch;
                batch = [];
                await stagingDb.coordinator.leaseQueue.enqueue(() =>
                  stagingDb._insertManyInternal(meta.name, toInsert, false, true),
                );
                rowsCopied += toInsert.length;
              }
            }
          }
          if (batch.length > 0) {
            const toInsert = batch;
            await stagingDb.coordinator.leaseQueue.enqueue(() =>
              stagingDb._insertManyInternal(meta.name, toInsert, false, true),
            );
            rowsCopied += toInsert.length;
          }

          // Preserve autoIncNext (even if high-ID rows were deleted) and original table flags
          const stSlotIdx = catalog_find_table_slot(
            stagingPage1View,
            meta.name,
            stagingPager,
          );
          if (stSlotIdx !== -1) {
            const stDesc = catalog_read_table_descriptor(
              stagingPage1View,
              stSlotIdx,
              stagingPager,
            );
            if (stDesc) {
              catalog_write_table_descriptor(
                stagingPage1View,
                stSlotIdx,
                {
                  ...stDesc,
                  autoIncNext: meta.autoIncNext,
                  flags: meta.flags,
                },
                stagingPager,
              );
            }
          }

          // Rebuild secondary indexes cleanly
          for (const idx of secIndexes) {
            const colNames = idx.columnIndices
              .slice(0, idx.columnCount)
              .map((ci) => meta.columns[ci].name);
            await stagingDb.createIndex(meta.name, colNames, {
              name: idx.name,
              unique: (idx.flags & IndexFlag.UNIQUE) !== 0,
            });
            const hasDirections = idx.colDirections
              .slice(0, idx.columnCount)
              .some((d) => d !== 0);
            if (hasDirections || (idx.flags & ~IndexFlag.UNIQUE) !== 0) {
              // Note: engine B+Tree ordering currently always sorts ASC; preserve descriptor flags/directions metadata.
              const found = catalog_find_index_by_name(
                stagingPage1View,
                idx.name,
                stagingPager,
              );
              if (found && found.slotIdx >= 0) {
                catalog_write_index_descriptor(
                  stagingPage1View,
                  found.slotIdx,
                  {
                    ...found.desc,
                    colDirections: [...idx.colDirections],
                    flags: idx.flags,
                  },
                  stagingPager,
                );
              }
            }
            indexesRebuilt++;
          }
        }

        stagingPage1View.setUint32(
          HEADER_OFFSET_SCHEMA_VERSION,
          origSchemaVersion,
          true,
        );
        stagingPage1View.setUint32(
          HEADER_OFFSET_CHANGE_COUNTER,
          (origChangeCounter + 1) >>> 0,
          true,
        );
        catalog_update_page1_checksum(stagingPage1View, 0);
        stagingDb.pool.markDirty(0);

        compactedBinary = await stagingDb.exportBinary();
      } finally {
        await stagingDb.close().catch(() => {});
      }

      const pagesAfter = compactedBinary.byteLength / PAGE_SIZE;
      const bytesAfter = compactedBinary.byteLength;
      const pagesReclaimed = pagesBefore - pagesAfter;
      const bytesReclaimed = bytesBefore - bytesAfter;

      if (dryRun) {
        return {
          compacted: false,
          dryRun: true,
          pagesBefore,
          pagesAfter,
          bytesBefore,
          bytesAfter,
          pagesReclaimed,
          bytesReclaimed,
          freePagesBefore,
          unreferencedPagesBefore,
          fragmentedBytesBefore,
          tablesCompacted: tableSnapshots.length,
          indexesRebuilt,
          rowsCopied,
        };
      }

      if (minReclaimPages !== undefined && pagesReclaimed < minReclaimPages) {
        return {
          compacted: false,
          dryRun: false,
          pagesBefore,
          pagesAfter,
          bytesBefore,
          bytesAfter,
          pagesReclaimed,
          bytesReclaimed,
          freePagesBefore,
          unreferencedPagesBefore,
          fragmentedBytesBefore,
          tablesCompacted: tableSnapshots.length,
          indexesRebuilt,
          rowsCopied,
        };
      }

      await this._importBinaryUnlocked(compactedBinary, "compact");

      return {
        compacted: true,
        dryRun: false,
        pagesBefore,
        pagesAfter,
        bytesBefore,
        bytesAfter,
        pagesReclaimed,
        bytesReclaimed,
        freePagesBefore,
        unreferencedPagesBefore,
        fragmentedBytesBefore,
        tablesCompacted: tableSnapshots.length,
        indexesRebuilt,
        rowsCopied,
      };
    }, this.currentLeaseId ?? undefined);
  }

  /**
   * Validates and atomically imports a binary WebDB database image (totalPages * 4096 bytes),
   * replacing all pages, resetting the WAL, and pinning the imported schema catalog.
   */
  async importBinary(data: Uint8Array | ArrayBuffer): Promise<void> {
    this.assertWritable("importBinary");
    if (this.coordinator.isInTransaction()) {
      throw new Error(
        "Cannot import binary database while a transaction is active",
      );
    }

    return this.coordinator.leaseQueue.enqueue(async () => {
      await this._importBinaryUnlocked(data, "import");
    }, this.currentLeaseId ?? undefined);
  }

  private async _importBinaryUnlocked(
    data: Uint8Array | ArrayBuffer,
    notifyOrigin: string = "import",
  ): Promise<void> {
    const bytes =
      data instanceof Uint8Array
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);

      // Pass 1: Pre-validate binary image size, Page 1 header, magic bytes, version, and all page CRC32 checksums
      if (bytes.byteLength < PAGE_SIZE || bytes.byteLength % PAGE_SIZE !== 0) {
        throw new InvalidDatabaseError(
          `Invalid database binary size (${bytes.byteLength} bytes): must be a non-zero multiple of ${PAGE_SIZE} bytes`,
        );
      }

      const numPages = bytes.byteLength / PAGE_SIZE;
      const page1Slice = bytes.subarray(0, PAGE_SIZE);
      const page1View = new DataView(
        page1Slice.buffer,
        page1Slice.byteOffset,
        PAGE_SIZE,
      );

      const header = catalog_read_page1_header(page1View, true);
      if (header.pageSize !== PAGE_SIZE) {
        throw new InvalidDatabaseError(
          `Invalid database page size ${header.pageSize} (expected ${PAGE_SIZE})`,
        );
      }
      if (header.totalPages !== numPages) {
        throw new InvalidDatabaseError(
          `Database page count mismatch: header specifies ${header.totalPages} pages, but binary image contains ${numPages} pages`,
        );
      }

      for (let p = 2; p <= numPages; p++) {
        const offset = (p - 1) * PAGE_SIZE;
        const pageSlice = bytes.subarray(offset, offset + PAGE_SIZE);
        const view = new DataView(
          pageSlice.buffer,
          pageSlice.byteOffset,
          PAGE_SIZE,
        );
        const storedChk = view.getUint32(12, true);
        if (storedChk !== 0) {
          const computedChk = computePageChecksum(pageSlice);
          if (computedChk !== storedChk) {
            throw new CorruptPageError(p, storedChk, computedChk);
          }
        }
      }

      // Pass 1b: Pre-validate header pointers, catalog page chains (bounds, page types, cycles, column counts, and pool pin capacity),
      // table root/PK pages, and index root pages BEFORE mutating storage, WAL, or the live buffer pool.
      if (
        header.freePageHead !== 0 &&
        (header.freePageHead < 2 || header.freePageHead > numPages)
      ) {
        throw new InvalidDatabaseError(
          `Imported freePageHead ${header.freePageHead} out of bounds (totalPages=${numPages})`,
        );
      }
      // Reserve at least 1 unpinned buffer pool slot for data/index page I/O
      // (visitedCatalogPages includes Page 1 in slot 0, so at most slotCount - 1 total slots may be pinned).
      const maxPinnedCatalogSlots = Math.max(1, this.pool.slotCount - 1);
      const visitedCatalogPages = new Set<number>([1]);
      const validateCatalogPage = (pageId: number) => {
        if (pageId < 2 || pageId > numPages) {
          throw new InvalidDatabaseError(
            `Imported catalog page ID ${pageId} out of bounds (totalPages=${numPages})`,
          );
        }
        if (visitedCatalogPages.has(pageId)) {
          throw new InvalidDatabaseError(
            `Cycle detected in imported catalog page chain at page ${pageId}`,
          );
        }
        if (visitedCatalogPages.size >= maxPinnedCatalogSlots) {
          throw new InvalidDatabaseError(
            `Imported catalog exceeds buffer pool capacity (${this.pool.slotCount} slots)`,
          );
        }
        visitedCatalogPages.add(pageId);
        const offset = (pageId - 1) * PAGE_SIZE;
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset + offset,
          PAGE_SIZE,
        );
        const catHeader = catalog_read_page_header(view, 0);
        if (catHeader.pageType !== PAGE_TYPE_CATALOG_PAGE) {
          throw new InvalidDatabaseError(
            `Expected catalog page type (${PAGE_TYPE_CATALOG_PAGE}) at imported page ${pageId}, found ${catHeader.pageType}`,
          );
        }
        if (catHeader.colCountInPage > MAX_COLUMNS_PER_CATALOG_PAGE) {
          throw new InvalidDatabaseError(
            `Imported catalog page ${pageId} has invalid column count ${catHeader.colCountInPage}`,
          );
        }
        return catHeader;
      };

      let importTableCatPid = page1View.getUint32(
        HEADER_OFFSET_NEXT_CATALOG_PAGE_ID,
        true,
      );
      while (importTableCatPid !== 0) {
        importTableCatPid =
          validateCatalogPage(importTableCatPid).nextColCatalogPageId;
      }

      let importIdxCatPid = page1View.getUint32(
        HEADER_OFFSET_NEXT_INDEX_CATALOG_PAGE_ID,
        true,
      );
      while (importIdxCatPid !== 0) {
        importIdxCatPid =
          validateCatalogPage(importIdxCatPid).nextColCatalogPageId;
      }

      const rawImportPager = {
        getPageBytes: (pageId: number) => {
          if (pageId >= 1 && pageId <= numPages) {
            const offset = (pageId - 1) * PAGE_SIZE;
            return bytes.subarray(offset, offset + PAGE_SIZE);
          }
          return new Uint8Array(PAGE_SIZE);
        },
      };
      const validateImportedTailPage = (
        label: string,
        tailPageId: number | undefined,
        expectedPageType: number,
      ) => {
        if (tailPageId === undefined || tailPageId === 0) return;
        if (tailPageId < 2 || tailPageId > numPages) {
          throw new InvalidDatabaseError(
            `Imported ${label} has out-of-bounds tailPageId ${tailPageId}`,
          );
        }
        const pageType = rawImportPager.getPageBytes(tailPageId)[0];
        if (pageType !== expectedPageType) {
          throw new InvalidDatabaseError(
            `Imported ${label} tailPageId ${tailPageId} has invalid page type 0x${pageType.toString(16)}`,
          );
        }
      };

      const importedTableDescs = catalog_list_table_descriptors(
        page1View,
        rawImportPager,
      );
      for (const desc of importedTableDescs) {
        if (
          desc.rootPageId !== 0 &&
          (desc.rootPageId < 2 || desc.rootPageId > numPages)
        ) {
          throw new InvalidDatabaseError(
            `Imported table "${desc.name}" has out-of-bounds rootPageId ${desc.rootPageId}`,
          );
        }
        if (
          desc.pkRootPageId &&
          (desc.pkRootPageId < 2 || desc.pkRootPageId > numPages)
        ) {
          throw new InvalidDatabaseError(
            `Imported table "${desc.name}" has out-of-bounds pkRootPageId ${desc.pkRootPageId}`,
          );
        }
        validateImportedTailPage(
          `table "${desc.name}"`,
          desc.tailPageId,
          PAGE_TYPE_LEAF_DATA,
        );
        validateImportedTailPage(
          `table "${desc.name}" primary key`,
          desc.pkTailPageId,
          PAGE_TYPE_INDEX_LEAF,
        );
        let colCatPid = desc.colCatalogPageId;
        while (colCatPid !== 0) {
          colCatPid = validateCatalogPage(colCatPid).nextColCatalogPageId;
        }
      }

      const importedIndexDescs = catalog_list_all_indexes(
        page1View,
        rawImportPager,
      );
      for (const idxDesc of importedIndexDescs) {
        if (
          idxDesc.rootPageId !== 0 &&
          (idxDesc.rootPageId < 2 || idxDesc.rootPageId > numPages)
        ) {
          throw new InvalidDatabaseError(
            `Imported index "${idxDesc.name}" has out-of-bounds rootPageId ${idxDesc.rootPageId}`,
          );
        }
        validateImportedTailPage(
          `index "${idxDesc.name}"`,
          idxDesc.tailPageId,
          PAGE_TYPE_INDEX_LEAF,
        );
      }

      const residentPager = {
        getPageBytes: (pageId: number) => {
          const slot = this.pool.getResidentSlot(pageId);
          if (slot !== -1) return this.pool.getPageBytesInSlot(slot);
          return new Uint8Array(PAGE_SIZE);
        },
      };

      // Capture pre-import table names for change notifications
      const oldPage1View = this.pool.getSlotDataView(0);
      const oldTables = catalog_list_table_descriptors(
        oldPage1View,
        residentPager,
      ).map((d) => d.name);

      // Pass 2: Atomically replace storage, reset buffer pool & WAL, and pin imported catalog pages
      const pagesToWrite: Array<{ pageId: number; data: Uint8Array }> = [];
      for (let p = 1; p <= numPages; p++) {
        const offset = (p - 1) * PAGE_SIZE;
        pagesToWrite.push({
          pageId: p,
          data: bytes.subarray(offset, offset + PAGE_SIZE).slice(),
        });
      }

      // Checkpoint any pending WAL frames before replacing DB & WAL on non-single-tx backends
      // (NodeFs/OPFS replace WAL before DB separately, unlike IdbStorage's single IDB transaction).
      if (!this.vfs.readOnly && this.vfs.name !== "idb") {
        await this.coordinator.executeCheckpoint();
      }

      // Persist replacement to storage BEFORE resetting live buffer pool state,
      // so a failed atomic replacement leaves the existing live pool & WAL intact.
      try {
        await this.coordinator.resetWalAfterImport(pagesToWrite);
      } catch (err) {
        if (!this.vfs.replaceDatabaseAtomic) {
          // Non-atomic VFS may have partially overwritten on-disk pages; drop stale cached state
          for (let slot = 1; slot < this.pool.slotCount; slot++) {
            this.pool.forceUnpinSlot(slot);
            this.pool.unassignSlot(slot);
            this.pool.clearDirty(slot);
            this.pool.getPageBytesInSlot(slot).fill(0);
          }
          this.driver.resetReadAhead();
          this.tableMetaCache.clear();
          this.tableTailPages.clear();
          this.indexTailPages.clear();
          this.vmCtx.table = null;
        }
        throw err;
      }

      for (let slot = 1; slot < this.pool.slotCount; slot++) {
        this.pool.forceUnpinSlot(slot);
        this.pool.unassignSlot(slot);
        this.pool.clearDirty(slot);
        this.pool.getPageBytesInSlot(slot).fill(0);
      }
      this.driver.resetReadAhead();

      this.pool.getPageBytesInSlot(0).set(pagesToWrite[0].data);
      this.pool.clearDirty(0);
      this.coordinator.recordDiskPage1State();

      this.tableMetaCache.clear();
      this.tableTailPages.clear();
      this.indexTailPages.clear();
      this.vmCtx.table = null;

      await WebDB.pinAllCatalogPages(this.driver);

      const newPage1View = this.pool.getSlotDataView(0);
      const newTables = catalog_list_table_descriptors(
        newPage1View,
        residentPager,
      ).map((d) => d.name);
      const affectedTables = Array.from(new Set([...oldTables, ...newTables]));

      this.notifySubscriptions({
        tables: affectedTables,
        origin: notifyOrigin,
        changeCounter: header.changeCounter,
        schemaVersion: header.schemaVersion,
        crossTab: false,
      });

      if (this.broadcastChannel) {
        try {
          this.broadcastChannel.postMessage({
            senderId: this.instanceId,
            tables: affectedTables,
            origin: notifyOrigin,
            changeCounter: header.changeCounter,
            schemaVersion: header.schemaVersion,
          });
        } catch {
          // Ignore broadcast errors
        }
      }
  }

  async close(): Promise<void> {
    if (this.broadcastChannel) {
      this.broadcastChannel.close();
      this.broadcastChannel = null;
    }
    this.beforeCommitHooks.clear();
    this.commitHooks.clear();
    this.subscriptions.clear();
    try {
      await this.coordinator.close();
      if (!this.vfs.readOnly) {
        await this.driver.flushAllDirty();
      }
    } finally {
      await this.vfs.close?.();
    }
  }
}

/**
 * Minimal in-memory IVfsAdapter used internally by `WebDB.compact()` so
 * `@ahmadmoussawi/webdb/slim` remains free of storage adapter imports.
 */
class TempMemoryVfs implements IVfsAdapter {
  readonly name = "memory" as const;
  readonly isSynchronous = true;

  private pages = new Map<number, Uint8Array>();
  private walHeader: Uint8Array | null = null;
  private walFrames: Uint8Array[] = [];

  async readPages(pageIds: number[]): Promise<Array<Uint8Array | null>> {
    return pageIds.map((pageId) => {
      const page = this.pages.get(pageId);
      return page ? new Uint8Array(page) : null;
    });
  }

  async writePages(pages: Array<{ pageId: number; data: Uint8Array }>): Promise<void> {
    for (const { pageId, data } of pages) {
      this.pages.set(pageId, new Uint8Array(data));
    }
  }

  async flush(): Promise<void> {}

  async truncate(pageCount: number): Promise<void> {
    for (const key of Array.from(this.pages.keys())) {
      if (key > pageCount) {
        this.pages.delete(key);
      }
    }
  }

  async readWalHeader(): Promise<Uint8Array | null> {
    return this.walHeader ? new Uint8Array(this.walHeader) : null;
  }

  async writeWalHeader(header: Uint8Array): Promise<void> {
    this.walHeader = new Uint8Array(header);
  }

  async readWalFrames(startFrameIndex: number, maxFrames?: number): Promise<Uint8Array[]> {
    const end = maxFrames !== undefined ? startFrameIndex + maxFrames : this.walFrames.length;
    return this.walFrames.slice(startFrameIndex, end).map((f) => new Uint8Array(f));
  }

  async appendWalFrames(frames: Uint8Array[]): Promise<void> {
    for (const frame of frames) {
      this.walFrames.push(new Uint8Array(frame));
    }
  }

  async flushWal(): Promise<void> {}

  async truncateWal(frameIndex: number): Promise<void> {
    if (frameIndex === 0) {
      this.walFrames = [];
      this.walHeader = null;
    } else {
      this.walFrames.length = Math.min(this.walFrames.length, frameIndex);
    }
  }

  async getWalFrameCount(): Promise<number> {
    return this.walFrames.length;
  }

  async close(): Promise<void> {
    this.pages.clear();
    this.walFrames = [];
    this.walHeader = null;
  }
}
