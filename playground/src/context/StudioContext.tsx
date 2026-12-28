import React, { createContext, useContext, useEffect, useRef, useState, useCallback } from 'react';
import { WebDB, WasmEngine, JsEngine, IdbStorage, MemoryStorage } from '@ahmadmoussawi/webdb';
import type {
  EditorTab,
  TableMeta,
  ExplainOutput,
  ThemeMode,
  VfsType,
  CoreEngineMode,
  ResultTabType,
  RowInspectorMode,
  MaintenanceToolTab,
  SeedingProgress,
} from '../types/studio';
import {
  loadTabsState,
  saveTabsState,
  getRegisteredDbs,
  addRegisteredDb,
  getStoredThemePreference,
  setStoredThemePreference,
  getStoredRowInspectorMode,
  setStoredRowInspectorMode,
} from '../utils/storage';
import { seedDatabaseTemplate } from '../utils/seeder';
import { SNIPPETS } from '../constants/snippets';
import { useResultEditing, type PendingEdit } from '../hooks/useResultEditing';
import { useQueryHistory, type QueryHistory } from '../hooks/useQueryHistory';
import { dbKeyFor } from '../utils/history';
import { resolveEditability, type EditabilityResult } from '../utils/resultEditing';
import {
  fetchRemoteWebDb,
  isRemoteDbParam,
  deriveDbNameFromSource,
  buildShareablePlaygroundUrl,
} from '../utils/binaryLoader';

function createStudioEngine(mode: CoreEngineMode) {
  return mode === 'wasm' ? new WasmEngine() : new JsEngine();
}

function createStudioStorage(type: VfsType, name: string) {
  return type === 'idb' ? new IdbStorage(name) : new MemoryStorage();
}

export type ImportModalSourceMode = 'file' | 'url';

interface StudioContextValue {
  db: any;
  activeDbName: string;
  activeStorage: VfsType;
  activeRemoteUrl: string | null;
  coreMode: CoreEngineMode;
  setCoreMode: (mode: CoreEngineMode) => Promise<void>;
  tables: TableMeta[];
  tabs: EditorTab[];
  activeTabId: string;
  activeTab: EditorTab | undefined;
  themeMode: ThemeMode;
  activeTheme: 'dark' | 'light';
  resultTab: ResultTabType;
  resultRows: any[];
  resultColumns: string[];
  selectedRowIndex: number;
  selectedRow: any;
  /** Result-grid editing: which cells are editable, staged edits, and actions. */
  resultEditability: EditabilityResult;
  pendingEdits: Record<string, PendingEdit>;
  pendingEditCount: number;
  isApplyingEdits: boolean;
  stageEdit: (row: number, col: string, value: PendingEdit['value']) => void;
  applyEdits: () => Promise<void>;
  discardEdits: () => void;
  /** Query history of the open database. */
  history: QueryHistory;
  rowInspectorMode: RowInspectorMode;
  timingMs: string;
  statusText: string;
  statusColor: string;
  executionError: { name: string; message: string; stack?: string } | null;
  logs: string[];
  explainOutput: ExplainOutput | null;
  selectedTableForStructure: TableMeta | null;
  selectedPageId: number;
  setSelectedPageId: (id: number) => void;
  inspectPage: (pageId: number) => void;
  isNewDbModalOpen: boolean;
  newDbModalInitialTemplate: string;
  openNewDbModal: (initialTemplate?: string) => void;
  isImportDbModalOpen: boolean;
  importModalInitialMode: ImportModalSourceMode;
  setIsImportDbModalOpen: (open: boolean) => void;
  openImportDbModal: (initialMode?: ImportModalSourceMode) => void;
  isExportDbModalOpen: boolean;
  setIsExportDbModalOpen: (open: boolean) => void;
  openExportDbModal: () => void;
  isMaintenanceModalOpen: boolean;
  maintenanceInitialTab: MaintenanceToolTab;
  setIsMaintenanceModalOpen: (open: boolean) => void;
  openMaintenanceModal: (tab?: MaintenanceToolTab) => void;
  isAboutModalOpen: boolean;
  setIsAboutModalOpen: (open: boolean) => void;
  seedingProgress: SeedingProgress;
  toastMessage: string | null;

  // Layout Panels
  isExplorerOpen: boolean;
  isDetailsOpen: boolean;
  isResultsOpen: boolean;
  explorerWidth: number;
  detailsWidth: number;
  editorHeightPct: number;
  toggleExplorer: () => void;
  toggleDetails: () => void;
  toggleResults: () => void;
  setExplorerWidth: (w: number) => void;
  setDetailsWidth: (w: number) => void;
  setEditorHeightPct: (pct: number) => void;

  // Actions
  openDb: (name: string, storage: VfsType) => Promise<void>;
  createDb: (
    name: string,
    storage: VfsType,
    templateKey: string,
    initialData?: Uint8Array,
    remoteUrl?: string,
  ) => Promise<void>;
  openRemoteDb: (
    url: string,
    storage: VfsType,
    customName?: string,
    coreModeOverride?: CoreEngineMode,
  ) => Promise<void>;
  refreshSchema: () => Promise<void>;
  executeCode: (codeOverride?: string) => Promise<void>;
  updateActiveCode: (code: string) => void;
  openNewTab: (initialCode?: string, title?: string) => void;
  closeTab: (tabId: string) => void;
  setActiveTabId: (tabId: string) => void;
  selectRow: (idx: number) => void;
  setRowInspectorMode: (mode: RowInspectorMode) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setResultTab: (tab: ResultTabType) => void;
  viewTableStructure: (tableName: string) => void;
  queryTable: (tableName: string) => void;
  loadSnippet: (key: string, label: string) => void;
  clearActiveTabCode: () => void;
  setIsNewDbModalOpen: (open: boolean) => void;
  showToast: (msg: string) => void;
}

const StudioContext = createContext<StudioContextValue | null>(null);

function getInitialCoreMode(): CoreEngineMode {
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const param = params.get('core')?.toLowerCase();
    if (param === 'wasm' || param === 'js') {
      return param;
    }
    try {
      const stored = localStorage.getItem('webdb_active_core');
      if (stored === 'wasm' || stored === 'js') return stored;
    } catch {}
  }
  return 'js';
}

function getInitialStorageMode(): VfsType {
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const storageParam = params.get('storage')?.toLowerCase();
    if (storageParam === 'memory' || storageParam === 'idb') {
      return storageParam;
    }
    const dbParam = params.get('db');
    if (dbParam && isRemoteDbParam(dbParam)) {
      return 'memory';
    }
    try {
      const stored = localStorage.getItem('webdb_active_storage');
      if (stored === 'memory' || stored === 'idb') return stored;
    } catch {}
  }
  return 'memory';
}

function updateBrowserUrlParams(options: {
  core: CoreEngineMode;
  remoteUrl?: string | null;
  storage?: VfsType;
}) {
  if (typeof window === 'undefined') return;
  try {
    if (options.remoteUrl) {
      const nextUrl = buildShareablePlaygroundUrl({
        remoteUrl: options.remoteUrl,
        core: options.core,
        storage: options.storage || 'memory',
      });
      window.history.replaceState({}, '', nextUrl);
    } else {
      const url = new URL(window.location.href);
      url.searchParams.set('core', options.core);
      url.searchParams.delete('db');
      url.searchParams.delete('storage');
      url.searchParams.delete('name');
      window.history.replaceState({}, '', url.toString());
    }
  } catch {}
}

export const StudioProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [db, setDb] = useState<any>(null);
  const [activeDbName, setActiveDbName] = useState<string>(() => {
    try {
      return localStorage.getItem('webdb_active_db') || 'ecommerce_db';
    } catch {
      return 'ecommerce_db';
    }
  });
  const [activeStorage, setActiveStorage] = useState<VfsType>(() => getInitialStorageMode());
  const [activeRemoteUrl, setActiveRemoteUrl] = useState<string | null>(null);
  const [coreMode, setCoreModeState] = useState<CoreEngineMode>(() => getInitialCoreMode());

  const [tables, setTables] = useState<TableMeta[]>([]);
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('tab-1');
  const tabCounterRef = useRef<number>(1);
  const activeTabIdRef = useRef<string>('tab-1');
  activeTabIdRef.current = activeTabId;
  const tabsRef = useRef<EditorTab[]>([]);
  tabsRef.current = tabs;

  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => getStoredThemePreference());
  const [activeTheme, setActiveTheme] = useState<'dark' | 'light'>('light');

  const [resultTab, setResultTab] = useState<ResultTabType>('results');
  const [resultRows, setResultRows] = useState<any[]>([]);
  const [resultColumns, setResultColumns] = useState<string[]>([]);
  const [selectedRowIndex, setSelectedRowIndex] = useState<number>(-1);
  const [rowInspectorMode, setRowInspectorModeState] = useState<RowInspectorMode>(() => getStoredRowInspectorMode());

  const [timingMs, setTimingMs] = useState<string>('0.00 ms');
  const [statusText, setStatusText] = useState<string>('READY');
  const [statusColor, setStatusColor] = useState<string>('var(--emerald)');
  const [executionError, setExecutionError] = useState<{ name: string; message: string; stack?: string } | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [explainOutput, setExplainOutput] = useState<ExplainOutput | null>(null);
  const [selectedTableForStructure, setSelectedTableForStructure] = useState<TableMeta | null>(null);
  const [selectedPageId, setSelectedPageId] = useState<number>(1);

  const [isNewDbModalOpen, setIsNewDbModalOpen] = useState<boolean>(false);
  const [newDbModalInitialTemplate, setNewDbModalInitialTemplate] =
    useState<string>('store_standard');
  const [isImportDbModalOpen, setIsImportDbModalOpen] = useState<boolean>(false);
  const [importModalInitialMode, setImportModalInitialMode] =
    useState<ImportModalSourceMode>('file');

  const openNewDbModal = useCallback((initialTemplate: string = 'store_standard') => {
    setNewDbModalInitialTemplate(initialTemplate);
    setIsNewDbModalOpen(true);
  }, []);

  const openImportDbModal = useCallback((initialMode: ImportModalSourceMode = 'file') => {
    setImportModalInitialMode(initialMode);
    setIsImportDbModalOpen(true);
  }, []);

  const [isExportDbModalOpen, setIsExportDbModalOpen] = useState<boolean>(false);
  const openExportDbModal = useCallback(() => {
    setIsExportDbModalOpen(true);
  }, []);

  const [isMaintenanceModalOpen, setIsMaintenanceModalOpen] = useState<boolean>(false);
  const [maintenanceInitialTab, setMaintenanceInitialTab] = useState<MaintenanceToolTab>('verify');
  const openMaintenanceModal = useCallback((tab: MaintenanceToolTab = 'verify') => {
    setMaintenanceInitialTab(tab);
    setIsMaintenanceModalOpen(true);
  }, []);

  const [isAboutModalOpen, setIsAboutModalOpen] = useState<boolean>(false);
  const [seedingProgress, setSeedingProgress] = useState<SeedingProgress>({
    visible: false,
    title: '',
    step: '',
    current: 0,
    total: 0,
  });
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<any>(null);

  // Layout Panels State with LocalStorage Persistence
  const [isExplorerOpen, setIsExplorerOpen] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_explorer_open');
      return v !== null ? v === 'true' : true;
    } catch {
      return true;
    }
  });

  const [isDetailsOpen, setIsDetailsOpen] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_details_open');
      return v !== null ? v === 'true' : true;
    } catch {
      return true;
    }
  });

  const [isResultsOpen, setIsResultsOpen] = useState<boolean>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_results_open');
      return v !== null ? v === 'true' : true;
    } catch {
      return true;
    }
  });

  const [explorerWidth, setExplorerWidthState] = useState<number>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_explorer_width');
      return v ? parseInt(v, 10) : 230;
    } catch {
      return 230;
    }
  });

  const [detailsWidth, setDetailsWidthState] = useState<number>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_details_width');
      return v ? parseInt(v, 10) : 280;
    } catch {
      return 280;
    }
  });

  const [editorHeightPct, setEditorHeightPctState] = useState<number>(() => {
    try {
      const v = localStorage.getItem('webdb_layout_editor_height_pct');
      return v ? parseFloat(v) : 48;
    } catch {
      return 48;
    }
  });

  const toggleExplorer = useCallback(() => {
    setIsExplorerOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem('webdb_layout_explorer_open', String(next)); } catch {}
      return next;
    });
  }, []);

  const toggleDetails = useCallback(() => {
    setIsDetailsOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem('webdb_layout_details_open', String(next)); } catch {}
      return next;
    });
  }, []);

  const toggleResults = useCallback(() => {
    setIsResultsOpen((prev) => {
      const next = !prev;
      try { localStorage.setItem('webdb_layout_results_open', String(next)); } catch {}
      return next;
    });
  }, []);

  const setExplorerWidth = useCallback((w: number) => {
    const clamped = Math.max(160, Math.min(500, Math.round(w)));
    setExplorerWidthState(clamped);
    try { localStorage.setItem('webdb_layout_explorer_width', String(clamped)); } catch {}
  }, []);

  const setDetailsWidth = useCallback((w: number) => {
    const clamped = Math.max(200, Math.min(600, Math.round(w)));
    setDetailsWidthState(clamped);
    try { localStorage.setItem('webdb_layout_details_width', String(clamped)); } catch {}
  }, []);

  const setEditorHeightPct = useCallback((pct: number) => {
    const clamped = Math.max(15, Math.min(85, Math.round(pct)));
    setEditorHeightPctState(clamped);
    try { localStorage.setItem('webdb_layout_editor_height_pct', String(clamped)); } catch {}
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId);
  const selectedRow = selectedRowIndex >= 0 ? resultRows[selectedRowIndex] : null;

  // Resolve system theme and apply to html data-theme
  useEffect(() => {
    const updateTheme = () => {
      let resolved: 'dark' | 'light' = 'light';
      if (themeMode === 'auto') {
        const isDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        resolved = isDark ? 'dark' : 'light';
      } else {
        resolved = themeMode;
      }
      setActiveTheme(resolved);
      document.documentElement.setAttribute('data-theme', resolved);
    };

    updateTheme();

    if (window.matchMedia) {
      const matcher = window.matchMedia('(prefers-color-scheme: dark)');
      const listener = () => {
        if (themeMode === 'auto') updateTheme();
      };
      matcher.addEventListener('change', listener);
      return () => matcher.removeEventListener('change', listener);
    }
  }, [themeMode]);

  const setThemeMode = useCallback((mode: ThemeMode) => {
    setThemeModeState(mode);
    setStoredThemePreference(mode);
  }, []);

  const setRowInspectorMode = useCallback((mode: RowInspectorMode) => {
    setRowInspectorModeState(mode);
    setStoredRowInspectorMode(mode);
  }, []);

  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToastMessage(msg);
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 3500);
  }, []);

  const {
    editability: resultEditability,
    setEditability: setResultEditability,
    pendingEdits,
    pendingCount: pendingEditCount,
    isApplyingEdits,
    stageEdit,
    discardEdits,
    applyEdits,
    confirmDiscardEdits,
  } = useResultEditing({ db, resultRows, setResultRows, showToast });

  const history = useQueryHistory(dbKeyFor(activeStorage, activeDbName), showToast);

  // Save tabs debounce
  const saveTimerRef = useRef<any>(null);
  const persistTabs = useCallback((currentTabs: EditorTab[], curActiveId: string, counter: number) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTabsState({
        tabs: currentTabs,
        activeTabId: curActiveId,
        tabCounter: counter,
      });
    }, 300);
  }, []);

  // Load Initial Tabs
  useEffect(() => {
    async function initTabs() {
      const saved = await loadTabsState();
      if (saved && Array.isArray(saved.tabs) && saved.tabs.length > 0) {
        setTabs(saved.tabs);
        setActiveTabId(saved.activeTabId || saved.tabs[0].id);
        tabCounterRef.current = saved.tabCounter || saved.tabs.length;
      } else {
        const initialTabs: EditorTab[] = [
          {
            id: 'tab-1',
            title: 'Query 1',
            code: `// Welcome to WebDB Studio!\n// Query top 10 products with rating >= 4.5 sorted by rating\nreturn db.from("products")\n  .where("rating", ">=", 4.5)\n  .orderBy("rating", "desc")\n  .limit(10);`,
          },
        ];
        setTabs(initialTabs);
        setActiveTabId('tab-1');
        tabCounterRef.current = 1;
      }
    }
    initTabs();
  }, []);

  const updateActiveCode = useCallback((newCode: string) => {
    setTabs((prev) => {
      const targetId = activeTabIdRef.current;
      const updated = prev.map((t) => (t.id === targetId ? { ...t, code: newCode } : t));
      tabsRef.current = updated;
      persistTabs(updated, targetId, tabCounterRef.current);
      return updated;
    });
  }, [persistTabs]);

  const openNewTab = useCallback((initialCode?: string, customTitle?: string) => {
    tabCounterRef.current++;
    const newId = `tab-${tabCounterRef.current}`;
    const title = customTitle || `Query ${tabCounterRef.current}`;
    const code = initialCode !== undefined
      ? initialCode
      : `// ${title}\nreturn db.from("products")\n  .limit(25);`;

    const newTabObj: EditorTab = { id: newId, title, code };
    activeTabIdRef.current = newId;
    setActiveTabId(newId);
    setTabs((prev) => {
      const updated = [...prev, newTabObj];
      tabsRef.current = updated;
      persistTabs(updated, newId, tabCounterRef.current);
      return updated;
    });
  }, [persistTabs]);

  const closeTab = useCallback((tabId: string) => {
    setTabs((prev) => {
      if (prev.length <= 1) return prev;
      const idx = prev.findIndex((t) => t.id === tabId);
      if (idx === -1) return prev;

      const updated = prev.filter((t) => t.id !== tabId);
      let nextActive = activeTabIdRef.current;
      if (activeTabIdRef.current === tabId) {
        const nextTab = updated[Math.max(0, idx - 1)];
        nextActive = nextTab.id;
        activeTabIdRef.current = nextActive;
        setActiveTabId(nextActive);
      }
      tabsRef.current = updated;
      persistTabs(updated, nextActive, tabCounterRef.current);
      return updated;
    });
  }, [persistTabs]);

  const clearActiveTabCode = useCallback(() => {
    updateActiveCode('');
  }, [updateActiveCode]);

  // Schema Refresh
  const refreshSchema = useCallback(async () => {
    if (!db) return;
    try {
      const meta = await db.listTables();
      setTables(meta);
    } catch (err: any) {
      console.error('Schema refresh error:', err);
    }
  }, [db]);

  // Open Database with fallback
  const openDb = useCallback(async (
    name: string,
    storage: VfsType,
    coreModeOverride?: CoreEngineMode,
    initialData?: Uint8Array,
    preserveRemoteUrl?: string | null,
  ) => {
    if (!confirmDiscardEdits()) return;
    discardEdits();
    setResultEditability(null);
    const activeCore = coreModeOverride ?? coreMode;
    setStatusText(`OPENING DB (${activeCore.toUpperCase()})...`);
    setStatusColor('#f59e0b');

    let currentInstance = db;
    if (currentInstance) {
      try {
        await currentInstance.close();
      } catch {}
    }

    try {
      const instance = await WebDB.open({
        name,
        storage: createStudioStorage(storage, name),
        engine: createStudioEngine(activeCore),
        initialData,
      });
      (window as any).db = instance;
      setDb(instance);
      setActiveDbName(name);
      setActiveStorage(storage);
      const nextRemoteUrl = preserveRemoteUrl !== undefined ? preserveRemoteUrl : null;
      setActiveRemoteUrl(nextRemoteUrl);
      updateBrowserUrlParams({
        core: activeCore,
        remoteUrl: nextRemoteUrl,
        storage,
      });

      try {
        localStorage.setItem('webdb_active_storage', storage);
        localStorage.setItem('webdb_active_db', name);
        localStorage.setItem('webdb_active_core', activeCore);
      } catch {}

      const meta = await instance.listTables();
      setTables(meta);
      setStatusText(`READY (${activeCore.toUpperCase()})`);
      setStatusColor('var(--emerald)');

      // If standard ecommerce db is completely empty, seed standard template
      if (meta.length === 0 && name === 'ecommerce_db' && !initialData) {
        await seedDatabaseTemplate(instance, name, 'store_standard', (prog) => {
          setSeedingProgress(prog);
        });
        const reloaded = await instance.listTables();
        setTables(reloaded);
      }
    } catch (err) {
      console.warn(`Could not open DB ${name} on ${storage} (${activeCore}), falling back to memory/ecommerce_db:`, err);
      showToast(`Fallback: Opened ecommerce_db on Memory (${activeCore})`);
      setActiveStorage('memory');
      setActiveDbName('ecommerce_db');
      setActiveRemoteUrl(null);
      updateBrowserUrlParams({ core: activeCore, remoteUrl: null });

      const fallbackInstance = await WebDB.open({
        name: 'ecommerce_db',
        storage: new MemoryStorage(),
        engine: createStudioEngine(activeCore),
      });
      (window as any).db = fallbackInstance;
      setDb(fallbackInstance);
      const meta = await fallbackInstance.listTables();
      setTables(meta);

      if (meta.length === 0) {
        await seedDatabaseTemplate(fallbackInstance, 'ecommerce_db', 'store_standard', (prog) => {
          setSeedingProgress(prog);
        });
        const reloaded = await fallbackInstance.listTables();
        setTables(reloaded);
      }
      setStatusText(`READY (${activeCore.toUpperCase()})`);
      setStatusColor('var(--emerald)');
    }
  }, [coreMode, db, showToast, confirmDiscardEdits, discardEdits, setResultEditability]);

  const setCoreMode = useCallback(async (mode: CoreEngineMode) => {
    setCoreModeState(mode);
    try {
      localStorage.setItem('webdb_active_core', mode);
    } catch {}
    showToast(`Switched engine core to ${mode === 'wasm' ? 'WebAssembly (C)' : 'JavaScript'}`);

    // Preserve in-memory database image across JS <-> WASM engine switches
    let memorySnapshot: Uint8Array | undefined;
    if (activeStorage === 'memory' && db && typeof db.exportBinary === 'function') {
      try {
        memorySnapshot = await db.exportBinary();
      } catch {}
    }

    await openDb(activeDbName, activeStorage, mode, memorySnapshot, activeRemoteUrl);
  }, [activeDbName, activeRemoteUrl, activeStorage, db, openDb, showToast]);

  // Open a remote .webdb or .webdb.gz database from a URL
  const openRemoteDb = useCallback(
    async (
      url: string,
      storage: VfsType,
      customName?: string,
      coreModeOverride?: CoreEngineMode,
    ) => {
      const activeCore = coreModeOverride ?? coreMode;
      const trimmedUrl = url.trim();
      setStatusText('FETCHING REMOTE DB...');
      setStatusColor('#3b82f6');
      setSeedingProgress({
        visible: true,
        title: 'Loading Remote Database',
        step: `Downloading ${trimmedUrl}...`,
        current: 0,
        total: 100,
      });

      try {
        const isUrlGz = /\.gz($|\?)/i.test(trimmedUrl);
        const loaded = await fetchRemoteWebDb(trimmedUrl, (loadedBytes, totalBytes) => {
          const kb = Math.round(loadedBytes / 1024);
          const totalKb = Math.max(kb, Math.round(totalBytes / 1024));
          setSeedingProgress({
            visible: true,
            title: 'Loading Remote Database',
            step: isUrlGz
              ? `Downloading & decompressing (${kb} KB)...`
              : `Downloading (${kb} KB)...`,
            current: kb || 1,
            total: totalKb || 100,
          });
        });

        const cleanName =
          (customName || loaded.suggestedName)
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9_]/g, '_') || 'remote_db';

        setSeedingProgress({
          visible: true,
          title: 'Loading Remote Database',
          step: `Importing ${loaded.pageCount.toLocaleString()} pages into ${storage === 'memory' ? 'Memory' : 'IndexedDB'}...`,
          current: loaded.pageCount,
          total: loaded.pageCount,
        });

        if (db) {
          try {
            await db.close();
          } catch {}
        }

        const newInst = await WebDB.open({
          name: cleanName,
          storage: createStudioStorage(storage, cleanName),
          engine: createStudioEngine(activeCore),
          initialData: loaded.bytes,
        });

        addRegisteredDb(storage, cleanName);
        (window as any).db = newInst;
        setDb(newInst);
        setActiveDbName(cleanName);
        setActiveStorage(storage);
        setActiveRemoteUrl(trimmedUrl);
        updateBrowserUrlParams({
          core: activeCore,
          remoteUrl: trimmedUrl,
          storage,
        });

        try {
          localStorage.setItem('webdb_active_storage', storage);
          localStorage.setItem('webdb_active_db', cleanName);
          localStorage.setItem('webdb_active_core', activeCore);
        } catch {}

        const meta = await newInst.listTables();
        setTables(meta);
        setSeedingProgress((prev) => ({ ...prev, visible: false }));
        setStatusText(`READY (${activeCore.toUpperCase()})`);
        setStatusColor('var(--emerald)');

        // If the remote database doesn't have a "products" table and the first tab still has the default welcome query,
        // update tab-1 to query the first table of the remote database so the user can run it right away.
        if (meta.length > 0 && !meta.some((t: TableMeta) => t.name === 'products')) {
          const firstTable = meta[0].name;
          const sampleQuery = `// Remote Database: ${cleanName}\n// Query rows from "${firstTable}"\nreturn db.from("${firstTable}")\n  .limit(25);`;
          setTabs((prev) => {
            if (
              prev.length === 1 &&
              prev[0].id === 'tab-1' &&
              prev[0].code.includes('db.from("products")')
            ) {
              const updated = [{ ...prev[0], code: sampleQuery }];
              tabsRef.current = updated;
              return updated;
            }
            return prev;
          });
        }

        const sizeKb = (loaded.bytes.byteLength / 1024).toFixed(1);
        const gzNote = loaded.wasCompressed
          ? ` (decompressed from ${(loaded.compressedByteLength / 1024).toFixed(1)} KB .gz)`
          : '';
        showToast(
          `Opened remote database "${cleanName}" (${meta.length} tables, ${loaded.pageCount} pages, ${sizeKb} KB${gzNote}) in ${storage === 'memory' ? 'Memory' : 'IndexedDB'}`,
        );
      } catch (err: any) {
        setSeedingProgress((prev) => ({ ...prev, visible: false }));
        console.error('Failed to open remote database:', err);
        showToast(`Remote DB Error: ${err?.message || err}`);
        // Fall back to default database so the Studio remains usable
        await openDb(activeDbName, activeStorage, activeCore);
      }
    },
    [activeDbName, activeStorage, coreMode, db, openDb, showToast],
  );

  // Initialize DB on mount (supports ?core=wasm&db=https://...&storage=memory)
  useEffect(() => {
    const initialCore = getInitialCoreMode();
    const initialStorage = getInitialStorageMode();

    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const dbParam = params.get('db')?.trim();
      const customNameParam = params.get('name')?.trim();

      if (dbParam && isRemoteDbParam(dbParam)) {
        void openRemoteDb(dbParam, initialStorage, customNameParam, initialCore);
        return;
      }

      if (dbParam) {
        const cleanLocalName =
          deriveDbNameFromSource(dbParam) || activeDbName;
        addRegisteredDb(initialStorage, cleanLocalName);
        void openDb(cleanLocalName, initialStorage, initialCore);
        return;
      }

      const url = new URL(window.location.href);
      if (!url.searchParams.has('core')) {
        url.searchParams.set('core', initialCore);
        window.history.replaceState({}, '', url.toString());
      }
    }
    void openDb(activeDbName, initialStorage, initialCore);
  }, []);

  const createDb = useCallback(
    async (
      name: string,
      storage: VfsType,
      templateKey: string,
      initialData?: Uint8Array,
      remoteUrl?: string,
    ) => {
      try {
        const allExisting = new Set([
          ...getRegisteredDbs('memory'),
          ...getRegisteredDbs('idb'),
          activeDbName,
        ]);
        if (allExisting.has(name)) {
          throw new Error(
            `Database "${name}" already exists. Cannot overwrite or import into an existing database.`,
          );
        }

        if (templateKey === 'import_binary' && initialData) {
          if (db) {
            try {
              await db.close();
            } catch {}
          }
          const newInst = await WebDB.open({
            name,
            storage: createStudioStorage(storage, name),
            engine: createStudioEngine(coreMode),
            initialData,
          });
          addRegisteredDb(storage, name);
          (window as any).db = newInst;
          setDb(newInst);
          setActiveDbName(name);
          setActiveStorage(storage);
          const nextRemote = remoteUrl ? remoteUrl.trim() : null;
          setActiveRemoteUrl(nextRemote);
          updateBrowserUrlParams({
            core: coreMode,
            remoteUrl: nextRemote,
            storage,
          });
          try {
            localStorage.setItem('webdb_active_storage', storage);
            localStorage.setItem('webdb_active_db', name);
          } catch {}
          const meta = await newInst.listTables();
          setTables(meta);
          setStatusText(`READY (${coreMode.toUpperCase()})`);
          setStatusColor('var(--emerald)');
          showToast(
            `${nextRemote ? 'Opened remote' : 'Imported'} database "${name}" (${meta.length} tables, ${initialData.byteLength / 4096} pages) into ${storage === 'memory' ? 'Memory' : 'IndexedDB'}`,
          );
          return;
        }

        addRegisteredDb(storage, name);
        await openDb(name, storage);

        if (templateKey !== 'empty') {
          // openDb sets db asynchronously, so let's open explicitly
          const newInst = await WebDB.open({
            name,
            storage: createStudioStorage(storage, name),
            engine: createStudioEngine(coreMode),
          });
          (window as any).db = newInst;
          setDb(newInst);
          await seedDatabaseTemplate(newInst, name, templateKey, (p) => {
            setSeedingProgress(p);
          });
          const meta = await newInst.listTables();
          setTables(meta);
          showToast(
            `Database "${name}" created with ${meta.length} tables (${storage === 'memory' ? 'Memory' : 'IndexedDB'})`,
          );
        } else {
          showToast(
            `Created empty database "${name}" (${storage === 'memory' ? 'Memory' : 'IndexedDB'})`,
          );
        }
      } catch (err: any) {
        console.error('Error creating database:', err);
        showToast(`Error creating database: ${err?.message || err}`);
      }
    },
    [activeDbName, coreMode, db, openDb, showToast],
  );

  // Execute User Code
  const executeCode = useCallback(async (codeOverride?: string) => {
    const pendingTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    const pendingCode = typeof codeOverride === 'string' ? codeOverride : (pendingTab?.code || '');
    if (pendingCode && typeof pendingCode === 'string' && pendingCode.trim()) {
      if (!confirmDiscardEdits()) return;
    }

    let currentDb = db;
    if (!currentDb) {
      currentDb = await WebDB.open({
        name: activeDbName,
        storage: createStudioStorage(activeStorage, activeDbName),
        engine: createStudioEngine(coreMode),
      });
      setDb(currentDb);
      (window as any).db = currentDb;
    }

    const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    const rawCode = typeof codeOverride === 'string' ? codeOverride : (currentTab?.code || '');
    if (!rawCode || typeof rawCode !== 'string' || !rawCode.trim()) return;

    const t0 = performance.now();
    setStatusText('RUNNING...');
    setStatusColor('#3b82f6');
    setExecutionError(null);

    const captured: string[] = [];
    const customConsole = {
      log: (...args: any[]) => {
        const line = args
          .map((a) => (typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)))
          .join(' ');
        captured.push(line);
      },
      warn: (...args: any[]) => {
        captured.push('[WARN] ' + args.join(' '));
      },
      error: (...args: any[]) => {
        captured.push('[ERR] ' + args.join(' '));
      },
    };

    let canonical: string | null = null;
    try {
      const trimmed = rawCode.trim();
      let codeToRun = rawCode;
      if (
        !trimmed.includes('return') &&
        !trimmed.startsWith('let ') &&
        !trimmed.startsWith('const ') &&
        !trimmed.startsWith('var ') &&
        !trimmed.startsWith('//')
      ) {
        codeToRun = `return (${rawCode});`;
      }

      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      let fn: any;
      try {
        fn = new AsyncFunction('db', 'WebDB', 'console', codeToRun);
      } catch {
        fn = new AsyncFunction('db', 'WebDB', 'console', rawCode);
      }

      const studioDbProxy = new Proxy(currentDb, {
        get(target, prop, receiver) {
          if (prop === 'importBinary') {
            return async () => {
              throw new Error(
                'Cannot import a database into an existing database. Use the "Import DB" button to create a new database from a .webdb file.',
              );
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      let result = await fn(studioDbProxy, WebDB, customConsole);

      let queryShape: any = null;
      if (result && typeof result.toArray === 'function') {
        if (typeof result.getQueryShape === 'function') {
          try {
            queryShape = result.getQueryShape();
          } catch {
            queryShape = null;
          }
        }
        if (typeof result.toCanonicalString === 'function') {
          try {
            canonical = result.toCanonicalString();
          } catch {
            canonical = null;
          }
        }
        try {
          const exp = await result.explain();
          setExplainOutput(exp);
        } catch (explainErr) {
          console.warn('Explain error:', explainErr);
        }
        result = await result.toArray();
      } else {
        setExplainOutput(null);
      }

      const totalMs = (performance.now() - t0).toFixed(2);
      setTimingMs(`${totalMs} ms`);
      setStatusText('SUCCESS');
      setStatusColor('var(--emerald)');
      setLogs(captured);

      if (Array.isArray(result)) {
        setResultRows(result);
        const colSet = new Set<string>();
        for (const r of result) {
          if (r && typeof r === 'object') {
            Object.keys(r).forEach((k) => colSet.add(k));
          }
        }
        const cols = Array.from(colSet);
        if (cols.length === 0) cols.push('value');
        setResultColumns(cols);
        setSelectedRowIndex(result.length > 0 ? 0 : -1);
      } else if (result !== undefined) {
        setResultRows([result]);
        setResultColumns(typeof result === 'object' && result !== null ? Object.keys(result) : ['value']);
        setSelectedRowIndex(0);
      } else {
        setResultRows([]);
        setResultColumns([]);
        setSelectedRowIndex(-1);
      }

      setResultTab('results');
      const meta = await currentDb.listTables();
      setTables(meta);

      void history.record({
        code: rawCode,
        canonical,
        status: 'success',
        durationMs: Number(totalMs),
        rowCount: Array.isArray(result) ? result.length : result !== undefined ? 1 : 0,
      });

      discardEdits();
      if (queryShape && Array.isArray(result)) {
        const cols: string[] = [];
        const seen = new Set<string>();
        for (const r of result) {
          if (r && typeof r === 'object') {
            for (const k of Object.keys(r)) {
              if (!seen.has(k)) {
                seen.add(k);
                cols.push(k);
              }
            }
          }
        }
        setResultEditability(resolveEditability(queryShape, cols, meta as any));
      } else {
        setResultEditability(null);
      }
    } catch (err: any) {
      const totalMs = (performance.now() - t0).toFixed(2);
      setTimingMs(`${totalMs} ms`);
      setStatusText('ERROR');
      setStatusColor('var(--rose)');
      setExecutionError({
        name: err.name || 'Error',
        message: err.message || String(err),
        stack: err.stack,
      });
      captured.push(`[Execution Error] ${err.stack || err.message}`);
      setLogs(captured);
      void history.record({
        code: rawCode,
        canonical,
        status: 'error',
        error: err.message || String(err),
        durationMs: Number(totalMs),
        rowCount: 0,
      });
      setResultRows([]);
      setResultColumns([]);
      setSelectedRowIndex(-1);
      discardEdits();
      setResultEditability(null);
    }
  }, [db, activeDbName, activeStorage, confirmDiscardEdits, discardEdits, setResultEditability, history.record]);

  const selectRow = useCallback((idx: number) => {
    setSelectedRowIndex(idx);
  }, []);

  const viewTableStructure = useCallback((tableName: string) => {
    const tbl = tables.find((t) => t.name === tableName);
    if (tbl) {
      setSelectedTableForStructure(tbl);
      setResultTab('structure');
    }
  }, [tables]);

  const inspectPage = useCallback((pageId: number) => {
    setSelectedPageId(pageId);
    setResultTab('pages');
    setIsResultsOpen(true);
    try {
      localStorage.setItem('webdb_layout_results_open', 'true');
    } catch {}
  }, []);

  const queryTable = useCallback((tableName: string) => {
    const queryCode = `// Query all rows from "${tableName}"\nreturn db.from("${tableName}")\n  .limit(25);`;

    let firstTab = tabsRef.current.find((t) => t.id === 'tab-1');
    if (!firstTab) {
      openNewTab(queryCode, `Query ${tableName}`);
    } else {
      activeTabIdRef.current = 'tab-1';
      setActiveTabId('tab-1');
      setTabs((prev) => {
        const updated = prev.map((t) => (t.id === 'tab-1' ? { ...t, code: queryCode } : t));
        tabsRef.current = updated;
        persistTabs(updated, 'tab-1', tabCounterRef.current);
        return updated;
      });
    }

    // Auto-execute query immediately with fresh queryCode
    executeCode(queryCode);
  }, [openNewTab, persistTabs, executeCode]);

  const loadSnippet = useCallback((key: string, label: string) => {
    const snippetCode = SNIPPETS[key];
    if (!snippetCode) return;

    const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    const currentCode = currentTab?.code.trim() || '';
    const snippetName = label.split('(')[0].trim();

    if (currentCode === '') {
      updateActiveCode(snippetCode);
      executeCode(snippetCode);
    } else {
      openNewTab(snippetCode, snippetName);
      executeCode(snippetCode);
    }
  }, [updateActiveCode, openNewTab, executeCode]);

  // Global Cmd+Enter / Ctrl+Enter execution shortcut listener
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        executeCode();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [executeCode]);

  return (
    <StudioContext.Provider
      value={{
        db,
        activeDbName,
        activeStorage,
        activeRemoteUrl,
        coreMode,
        setCoreMode,
        tables,
        tabs,
        activeTabId,
        activeTab,
        themeMode,
        activeTheme,
        resultTab,
        resultRows,
        resultColumns,
        selectedRowIndex,
        selectedRow,
        resultEditability,
        pendingEdits,
        pendingEditCount,
        isApplyingEdits,
        stageEdit,
        applyEdits,
        discardEdits,
        history,
        rowInspectorMode,
        timingMs,
        statusText,
        statusColor,
        executionError,
        logs,
        explainOutput,
        selectedTableForStructure,
        selectedPageId,
        setSelectedPageId,
        inspectPage,
        isNewDbModalOpen,
        newDbModalInitialTemplate,
        openNewDbModal,
        isImportDbModalOpen,
        importModalInitialMode,
        setIsImportDbModalOpen,
        openImportDbModal,
        isExportDbModalOpen,
        setIsExportDbModalOpen,
        openExportDbModal,
        isMaintenanceModalOpen,
        maintenanceInitialTab,
        setIsMaintenanceModalOpen,
        openMaintenanceModal,
        isAboutModalOpen,
        setIsAboutModalOpen,
        seedingProgress,
        toastMessage,

        isExplorerOpen,
        isDetailsOpen,
        isResultsOpen,
        explorerWidth,
        detailsWidth,
        editorHeightPct,
        toggleExplorer,
        toggleDetails,
        toggleResults,
        setExplorerWidth,
        setDetailsWidth,
        setEditorHeightPct,

        openDb,
        createDb,
        openRemoteDb,
        refreshSchema,
        executeCode,
        updateActiveCode,
        openNewTab,
        closeTab,
        setActiveTabId,
        selectRow,
        setRowInspectorMode,
        setThemeMode,
        setResultTab,
        viewTableStructure,
        queryTable,
        loadSnippet,
        clearActiveTabCode,
        setIsNewDbModalOpen,
        showToast,
      }}
    >
      {children}
    </StudioContext.Provider>
  );
};

export const useStudio = () => {
  const ctx = useContext(StudioContext);
  if (!ctx) throw new Error('useStudio must be used within a StudioProvider');
  return ctx;
};
