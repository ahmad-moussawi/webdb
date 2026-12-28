import React, { useState, useEffect, useRef, useId, useCallback, useMemo } from 'react';
import { useStudio } from '../../context/StudioContext';
import type { MaintenanceToolTab, VfsType } from '../../types/studio';
import {
  verifyDatabaseBuffer,
  verifyActiveDatabase,
  analyzeVacuum,
  runVacuum,
  recoverDatabaseBuffer,
  buildRecoverySchemaTemplate,
  parseRecoverySchemaJson,
  extractSchemaFromHealthyBuffer,
  readRawDbFile,
  readOptionalWalFile,
  formatBytes,
  formatCompactReclaimPct,
  type VerifyBufferReport,
  type VacuumAnalysisResult,
  type CompactResult,
  type RecoveryReport,
  type RecoverySchemaMap,
  type RawLoadedDbFile,
  type LoadedWalFile,
} from '../../utils/maintenance';
import { compressGzip, deriveDbNameFromSource } from '../../utils/binaryLoader';
import { downloadBinaryDbFile } from '../../utils/sqlExporter';
import { getRegisteredDbs, copyTextToClipboard } from '../../utils/storage';
import {
  X,
  ShieldCheck,
  ShieldAlert,
  Minimize2,
  Wrench,
  Upload,
  RefreshCw,
  Copy,
  Check,
  Download,
  FileArchive,
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Zap,
  HardDrive,
  Database,
  Trash2,
} from 'lucide-react';

type VerifySourceMode = 'active' | 'file';
type RecoverSourceMode = 'file' | 'active';

export const MaintenanceModal: React.FC = () => {
  const {
    db,
    activeDbName,
    activeStorage,
    coreMode,
    pendingEditCount,
    discardEdits,
    refreshSchema,
    inspectPage,
    createDb,
    isMaintenanceModalOpen,
    maintenanceInitialTab,
    setIsMaintenanceModalOpen,
    showToast,
  } = useStudio();

  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const verifyFileInputRef = useRef<HTMLInputElement>(null);
  const verifyWalInputRef = useRef<HTMLInputElement>(null);
  const recoverFileInputRef = useRef<HTMLInputElement>(null);
  const recoverWalInputRef = useRef<HTMLInputElement>(null);
  const healthySchemaInputRef = useRef<HTMLInputElement>(null);

  const [activeTab, setActiveTab] = useState<MaintenanceToolTab>(maintenanceInitialTab);
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Verify state
  const [verifySource, setVerifySource] = useState<VerifySourceMode>('active');
  const [verifyFile, setVerifyFile] = useState<RawLoadedDbFile | null>(null);
  const [verifyWal, setVerifyWal] = useState<LoadedWalFile | null>(null);
  const [verifyReport, setVerifyReport] = useState<VerifyBufferReport | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState<boolean>(false);

  // Vacuum state
  const [vacuumAnalysis, setVacuumAnalysis] = useState<VacuumAnalysisResult | null>(null);
  const [vacuumResult, setVacuumResult] = useState<CompactResult | null>(null);
  const [vacuumError, setVacuumError] = useState<string | null>(null);
  const [isAnalyzingVacuum, setIsAnalyzingVacuum] = useState<boolean>(false);
  const [isVacuuming, setIsVacuuming] = useState<boolean>(false);
  const [batchSizeInput, setBatchSizeInput] = useState<string>('500');
  const [minReclaimInput, setMinReclaimInput] = useState<string>('0');

  // Recover state
  const [recoverSource, setRecoverSource] = useState<RecoverSourceMode>('file');
  const [recoverFile, setRecoverFile] = useState<RawLoadedDbFile | null>(null);
  const [recoverWal, setRecoverWal] = useState<LoadedWalFile | null>(null);
  const [replayWal, setReplayWal] = useState<boolean>(true);
  const [schemaAssistOpen, setSchemaAssistOpen] = useState<boolean>(false);
  const [schemaJson, setSchemaJson] = useState<string>('');
  const [schemaJsonError, setSchemaJsonError] = useState<string | null>(null);
  const [recoverReport, setRecoverReport] = useState<RecoveryReport | null>(null);
  const [recoveredBinary, setRecoveredBinary] = useState<Uint8Array | null>(null);
  const [recoveredVerifyReport, setRecoveredVerifyReport] = useState<VerifyBufferReport | null>(null);
  const [recoverError, setRecoverError] = useState<string | null>(null);
  const [isRecovering, setIsRecovering] = useState<boolean>(false);
  const [isExtractingSchema, setIsExtractingSchema] = useState<boolean>(false);

  // Open-recovered-in-Studio state
  const [recoverDbName, setRecoverDbName] = useState<string>('');
  const [recoverDbNameTouched, setRecoverDbNameTouched] = useState<boolean>(false);
  const [recoverVfs, setRecoverVfs] = useState<VfsType>('memory');

  useEffect(() => {
    setIsBusy(isVerifying || isAnalyzingVacuum || isVacuuming || isRecovering || isExtractingSchema);
  }, [isVerifying, isAnalyzingVacuum, isVacuuming, isRecovering, isExtractingSchema]);

  const markCopied = useCallback((key: string, label: string) => {
    setCopiedKey(key);
    showToast(label);
    setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 2200);
  }, [showToast]);

  const existingDbSet = useMemo(() => {
    return new Set([
      ...getRegisteredDbs('memory'),
      ...getRegisteredDbs('idb'),
      activeDbName,
    ]);
  }, [activeDbName, isMaintenanceModalOpen]);

  const suggestUniqueRecoveredName = useCallback(
    (sourceName: string): string => {
      const base = `${deriveDbNameFromSource(sourceName) || 'database'}_recovered`;
      if (!existingDbSet.has(base)) return base;
      let suffix = 2;
      while (existingDbSet.has(`${base}_${suffix}`)) {
        suffix++;
      }
      return `${base}_${suffix}`;
    },
    [existingDbSet],
  );

  // Reset initial tab & trigger initial check when opening
  const runVerifyActive = useCallback(async () => {
    if (!db) {
      setVerifyError('No active database is currently open.');
      return;
    }
    setIsVerifying(true);
    setVerifyError(null);
    try {
      const report = await verifyActiveDatabase(db);
      setVerifyReport(report);
    } catch (err: unknown) {
      setVerifyReport(null);
      setVerifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsVerifying(false);
    }
  }, [db]);

  const runVerifyExternal = useCallback(
    (file: RawLoadedDbFile | null = verifyFile, wal: LoadedWalFile | null = verifyWal) => {
      if (!file) {
        setVerifyError('Please choose a .db, .webdb, or .webdb.gz file to verify.');
        return;
      }
      setIsVerifying(true);
      setVerifyError(null);
      try {
        const report = verifyDatabaseBuffer(file.bytes, { walBytes: wal?.bytes ?? null });
        setVerifyReport(report);
      } catch (err: unknown) {
        setVerifyReport(null);
        setVerifyError(err instanceof Error ? err.message : String(err));
      } finally {
        setIsVerifying(false);
      }
    },
    [verifyFile, verifyWal],
  );

  const parseVacuumOptions = useCallback(() => {
    const parsedBatch = parseInt(batchSizeInput, 10);
    const batchSize = Number.isInteger(parsedBatch) && parsedBatch >= 1 ? parsedBatch : 500;
    const parsedMin = parseInt(minReclaimInput, 10);
    const minReclaimPages =
      Number.isInteger(parsedMin) && parsedMin > 0 ? parsedMin : undefined;
    return { batchSize, minReclaimPages };
  }, [batchSizeInput, minReclaimInput]);

  const runVacuumAnalysis = useCallback(async () => {
    if (!db) {
      setVacuumError('No active database is currently open.');
      return;
    }
    setIsAnalyzingVacuum(true);
    setVacuumError(null);
    try {
      const res = await analyzeVacuum(db, parseVacuumOptions());
      setVacuumAnalysis(res);
    } catch (err: unknown) {
      setVacuumAnalysis(null);
      setVacuumError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsAnalyzingVacuum(false);
    }
  }, [db, parseVacuumOptions]);

  // Sync dialog open/close state with native <dialog>
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isMaintenanceModalOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
      setActiveTab(maintenanceInitialTab);
      setVacuumResult(null);
      setVacuumError(null);
      setVerifyError(null);
      setRecoverError(null);
      if (maintenanceInitialTab === 'verify' && verifySource === 'active' && db) {
        void runVerifyActive();
      } else if (maintenanceInitialTab === 'vacuum' && db) {
        void runVacuumAnalysis();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isMaintenanceModalOpen, maintenanceInitialTab]);

  // Native cancel / close handlers + Safari light-dismiss fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      if (isBusy) {
        e.preventDefault();
      }
    };

    const handleClose = () => {
      dialog.returnValue = '';
      setIsMaintenanceModalOpen(false);
    };

    dialog.addEventListener('cancel', handleCancel);
    dialog.addEventListener('close', handleClose);

    // Fallback for browsers without <dialog closedby> support (e.g. Safari)
    let cleanupFallback: (() => void) | undefined;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const isOutside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return (
          e.clientX < r.left ||
          e.clientX > r.right ||
          e.clientY < r.top ||
          e.clientY > r.bottom
        );
      };
      let pressedOutside = false;
      const onPointerDown = (e: PointerEvent) => {
        pressedOutside = isOutside(e);
      };
      const onPointerUp = (e: PointerEvent) => {
        if (!isBusy && pressedOutside && isOutside(e)) {
          dialog.close();
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('close', handleClose);
      cleanupFallback?.();
    };
  }, [isBusy, setIsMaintenanceModalOpen]);

  const handleClose = useCallback(() => {
    if (isBusy) return;
    dialogRef.current?.close();
  }, [isBusy]);

  const switchTab = useCallback(
    (tab: MaintenanceToolTab) => {
      setActiveTab(tab);
      if (tab === 'verify' && verifySource === 'active' && !verifyReport && db) {
        void runVerifyActive();
      } else if (tab === 'vacuum' && !vacuumAnalysis && db) {
        void runVacuumAnalysis();
      }
    },
    [db, runVacuumAnalysis, runVerifyActive, vacuumAnalysis, verifyReport, verifySource],
  );

  const handleVerifyFileSelect = async (file: File | undefined) => {
    if (!file) return;
    setVerifyError(null);
    try {
      const loaded = await readRawDbFile(file);
      setVerifyFile(loaded);
      setVerifySource('file');
      runVerifyExternal(loaded, verifyWal);
    } catch (err: unknown) {
      setVerifyFile(null);
      setVerifyReport(null);
      setVerifyError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleVerifyWalSelect = async (file: File | undefined) => {
    if (!file) return;
    try {
      const loaded = await readOptionalWalFile(file);
      setVerifyWal(loaded);
      if (verifyFile) {
        runVerifyExternal(verifyFile, loaded);
      }
    } catch (err: unknown) {
      setVerifyError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenInRecover = useCallback(() => {
    if (verifySource === 'file' && verifyFile) {
      setRecoverSource('file');
      setRecoverFile(verifyFile);
      setRecoverWal(verifyWal);
      if (!recoverDbNameTouched) {
        setRecoverDbName(suggestUniqueRecoveredName(verifyFile.fileName));
      }
    } else {
      setRecoverSource('active');
      if (!recoverDbNameTouched) {
        setRecoverDbName(suggestUniqueRecoveredName(activeDbName));
      }
    }
    setRecoverReport(null);
    setRecoveredBinary(null);
    setRecoveredVerifyReport(null);
    setRecoverError(null);
    setActiveTab('recover');
  }, [
    activeDbName,
    recoverDbNameTouched,
    suggestUniqueRecoveredName,
    verifyFile,
    verifySource,
    verifyWal,
  ]);

  const handleExecuteVacuum = async () => {
    if (!db) return;
    setIsVacuuming(true);
    setVacuumError(null);
    try {
      const res = await runVacuum(db, parseVacuumOptions());
      setVacuumResult(res);
      await refreshSchema();
      if (res.compacted) {
        showToast(
          `Vacuum complete: reclaimed ${res.pagesReclaimed} page(s) (${formatBytes(res.bytesReclaimed)}, ${formatCompactReclaimPct(res)}).`,
        );
      } else {
        showToast(
          `Vacuum skipped: reclaimed ${res.pagesReclaimed} page(s), below minimum threshold.`,
        );
      }
      // Refresh dry-run analysis and clear stale verify report for active DB
      setVerifyReport((prev) => (verifySource === 'active' ? null : prev));
      const updated = await analyzeVacuum(db, parseVacuumOptions());
      setVacuumAnalysis(updated);
    } catch (err: unknown) {
      setVacuumError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsVacuuming(false);
    }
  };

  const handleDownloadActiveSnapshot = async () => {
    if (!db) return;
    try {
      const bytes: Uint8Array = await db.exportBinary();
      const fileName = `${activeDbName || 'database'}.compacted.webdb`;
      downloadBinaryDbFile(fileName, bytes);
      showToast(`Downloaded ${fileName} (${formatBytes(bytes.byteLength)})`);
    } catch (err: unknown) {
      showToast(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // Validate schema JSON live
  const handleSchemaJsonChange = (val: string) => {
    setSchemaJson(val);
    if (!val.trim()) {
      setSchemaJsonError(null);
      return;
    }
    try {
      parseRecoverySchemaJson(val);
      setSchemaJsonError(null);
    } catch (err: unknown) {
      setSchemaJsonError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRecoverFileSelect = async (file: File | undefined) => {
    if (!file) return;
    setRecoverError(null);
    setRecoverReport(null);
    setRecoveredBinary(null);
    setRecoveredVerifyReport(null);
    try {
      const loaded = await readRawDbFile(file);
      setRecoverFile(loaded);
      setRecoverSource('file');
      if (!recoverDbNameTouched) {
        setRecoverDbName(suggestUniqueRecoveredName(file.name));
      }
    } catch (err: unknown) {
      setRecoverFile(null);
      setRecoverError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRecoverWalSelect = async (file: File | undefined) => {
    if (!file) return;
    try {
      const loaded = await readOptionalWalFile(file);
      setRecoverWal(loaded);
    } catch (err: unknown) {
      setRecoverError(err instanceof Error ? err.message : String(err));
    }
  };

  const getRecoverSourceBytes = useCallback(async (): Promise<{
    bytes: Uint8Array;
    walBytes: Uint8Array | null;
    sourceLabel: string;
  }> => {
    if (recoverSource === 'file') {
      if (!recoverFile) {
        throw new Error('Please choose a damaged .db, .webdb, or .webdb.gz file first.');
      }
      return {
        bytes: recoverFile.bytes,
        walBytes: replayWal ? recoverWal?.bytes ?? null : null,
        sourceLabel: recoverFile.fileName,
      };
    }
    if (!db) {
      throw new Error('No active database is currently open.');
    }
    const bytes: Uint8Array = await db.exportBinary();
    return {
      bytes,
      walBytes: null,
      sourceLabel: activeDbName || 'database',
    };
  }, [activeDbName, db, recoverFile, recoverSource, recoverWal, replayWal]);

  const handleGenerateSchemaTemplate = async () => {
    setRecoverError(null);
    try {
      const { bytes, walBytes } = await getRecoverSourceBytes();
      const { template, missingTables } = buildRecoverySchemaTemplate(bytes, {
        walBytes,
        replayWal,
      });
      setSchemaAssistOpen(true);
      const formatted = JSON.stringify(template, null, 2);
      setSchemaJson(formatted);
      setSchemaJsonError(null);
      if (missingTables.length === 0) {
        showToast('No damaged table catalog pages detected — schema template is empty.');
      } else {
        showToast(
          `Generated schema template for ${missingTables.length} table(s) with damaged catalogs.`,
        );
      }
    } catch (err: unknown) {
      setRecoverError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExtractSchemaFromHealthy = async (file: File | undefined) => {
    if (!file) return;
    setIsExtractingSchema(true);
    setRecoverError(null);
    try {
      const loaded = await readRawDbFile(file);
      const extracted = await extractSchemaFromHealthyBuffer(loaded.bytes, coreMode);
      setSchemaAssistOpen(true);
      setSchemaJson(JSON.stringify(extracted, null, 2));
      setSchemaJsonError(null);
      showToast(
        `Extracted schema for ${Object.keys(extracted).length} table(s) from ${file.name}.`,
      );
    } catch (err: unknown) {
      setRecoverError(
        `Failed to extract schema from healthy file: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setIsExtractingSchema(false);
    }
  };

  const handleRunRecover = async (dryRun: boolean) => {
    setRecoverError(null);
    let parsedSchema: RecoverySchemaMap | undefined;
    if (schemaJson.trim()) {
      try {
        parsedSchema = parseRecoverySchemaJson(schemaJson);
        setSchemaJsonError(null);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setSchemaJsonError(msg);
        setSchemaAssistOpen(true);
        return;
      }
    }

    setIsRecovering(true);
    try {
      const { bytes, walBytes, sourceLabel } = await getRecoverSourceBytes();
      const { binary, report } = await recoverDatabaseBuffer(bytes, {
        schema: parsedSchema,
        walBytes,
        replayWal,
        core: coreMode,
        dryRun,
      });
      setRecoverReport(report);
      if (report.tablesSkipped > 0) {
        setSchemaAssistOpen(true);
      }
      if (!dryRun && binary) {
        setRecoveredBinary(binary);
        setRecoveredVerifyReport(verifyDatabaseBuffer(binary));
        if (!recoverDbNameTouched) {
          setRecoverDbName(suggestUniqueRecoveredName(sourceLabel));
        }
        showToast(
          `Recovered ${report.tablesRecovered} table(s) and ${report.totalRowsRecovered} row(s).`,
        );
      } else if (dryRun) {
        setRecoveredBinary(null);
        setRecoveredVerifyReport(null);
      }
    } catch (err: unknown) {
      setRecoverReport(null);
      setRecoveredBinary(null);
      setRecoveredVerifyReport(null);
      setRecoverError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRecovering(false);
    }
  };

  const cleanRecoveredDbName = recoverDbName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_');
  const isRecoverNameDuplicate =
    cleanRecoveredDbName.length > 0 && existingDbSet.has(cleanRecoveredDbName);
  const canOpenRecovered =
    recoveredBinary !== null &&
    cleanRecoveredDbName.length > 0 &&
    !isRecoverNameDuplicate;

  const handleOpenRecoveredInStudio = async () => {
    if (!canOpenRecovered || !recoveredBinary) return;
    dialogRef.current?.close();
    await createDb(cleanRecoveredDbName, recoverVfs, 'import_binary', recoveredBinary);
  };

  const handleDownloadRecovered = async (gzip: boolean) => {
    if (!recoveredBinary) return;
    const baseName = cleanRecoveredDbName || 'recovered';
    try {
      if (gzip) {
        const gz = await compressGzip(recoveredBinary);
        downloadBinaryDbFile(`${baseName}.webdb.gz`, gz);
        showToast(`Downloaded ${baseName}.webdb.gz (${formatBytes(gz.byteLength)})`);
      } else {
        downloadBinaryDbFile(`${baseName}.webdb`, recoveredBinary);
        showToast(`Downloaded ${baseName}.webdb (${formatBytes(recoveredBinary.byteLength)})`);
      }
    } catch (err: unknown) {
      showToast(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const copyJson = async (key: string, payload: unknown, label: string) => {
    const ok = await copyTextToClipboard(JSON.stringify(payload, null, 2));
    if (ok) markCopied(key, label);
    else showToast('Could not copy to clipboard.');
  };

  // Compute inspectable issue page IDs for active DB Verify report
  const issuePageIds = useMemo(() => {
    if (!verifyReport || verifySource !== 'active') return [];
    const set = new Set<number>();
    for (const p of verifyReport.corruptPageIds) set.add(p);
    if (verifyReport.structural) {
      for (const p of verifyReport.structural.orphanLeafPages) set.add(p);
      for (const p of verifyReport.structural.brokenCatalogPages) set.add(p);
      for (const p of verifyReport.structural.unlinkedZeroPages) set.add(p);
    }
    return Array.from(set).sort((a, b) => a - b);
  }, [verifyReport, verifySource]);

  const hasReclaimableSpace = useMemo(() => {
    if (!verifyReport) return false;
    const freeEntry = verifyReport.pageTypeBreakdown.find((p) => p.label === 'FREE');
    return (freeEntry?.pages ?? 0) > 0 || (verifyReport.structural?.unlinkedZeroPages.length ?? 0) > 0;
  }, [verifyReport]);

  return (
    <dialog
      ref={dialogRef}
      id="maintenanceModal"
      className="maintenance-dialog"
      aria-labelledby={titleId}
      {...({ closedby: isBusy ? 'none' : 'any' } as any)}
    >
      {/* Header */}
      <div className="modal-header">
        <div className="modal-title-group">
          <Wrench size={18} className="modal-title-icon" />
          <div>
            <h1 id={titleId} className="modal-title-text">
              Database Maintenance Tools
            </h1>
            <div className="modal-subtitle-text">
              Verify integrity, vacuum fragmented pages, and recover damaged .db / .webdb files in-browser
            </div>
          </div>
        </div>
        <button
          type="button"
          id="closeMaintenanceModalBtn"
          className="modal-close-btn"
          aria-label="Close"
          disabled={isBusy}
          onClick={handleClose}
          title="Close (Esc)"
        >
          <X size={16} />
        </button>
      </div>

      {/* Top Tab Bar */}
      <div className="maintenance-tabs" role="tablist" aria-label="Maintenance tools">
        <button
          type="button"
          role="tab"
          id="maintenanceTabVerify"
          aria-selected={activeTab === 'verify'}
          className={`maintenance-tab-btn ${activeTab === 'verify' ? 'active' : ''}`}
          disabled={isBusy}
          onClick={() => switchTab('verify')}
        >
          <ShieldCheck size={14} />
          <span>Verify Integrity</span>
        </button>
        <button
          type="button"
          role="tab"
          id="maintenanceTabVacuum"
          aria-selected={activeTab === 'vacuum'}
          className={`maintenance-tab-btn ${activeTab === 'vacuum' ? 'active' : ''}`}
          disabled={isBusy}
          onClick={() => switchTab('vacuum')}
        >
          <Minimize2 size={14} />
          <span>Vacuum / Compact</span>
        </button>
        <button
          type="button"
          role="tab"
          id="maintenanceTabRecover"
          aria-selected={activeTab === 'recover'}
          className={`maintenance-tab-btn ${activeTab === 'recover' ? 'active' : ''}`}
          disabled={isBusy}
          onClick={() => switchTab('recover')}
        >
          <Wrench size={14} />
          <span>Recover</span>
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="modal-body maintenance-body">
        {/* ================= VERIFY TAB ================= */}
        {activeTab === 'verify' && (
          <div role="tabpanel" aria-labelledby="maintenanceTabVerify" className="maintenance-panel">
            <div className="maintenance-source-toggle">
              <button
                type="button"
                id="verifySourceActiveBtn"
                className={`maintenance-source-btn ${verifySource === 'active' ? 'active' : ''}`}
                disabled={isBusy}
                onClick={() => {
                  setVerifySource('active');
                  setVerifyError(null);
                  void runVerifyActive();
                }}
              >
                <Database size={13} />
                <span>Active DB ({activeDbName})</span>
              </button>
              <button
                type="button"
                id="verifySourceFileBtn"
                className={`maintenance-source-btn ${verifySource === 'file' ? 'active' : ''}`}
                disabled={isBusy}
                onClick={() => {
                  setVerifySource('file');
                  setVerifyError(null);
                  if (verifyFile) {
                    runVerifyExternal(verifyFile, verifyWal);
                  } else {
                    setVerifyReport(null);
                  }
                }}
              >
                <Upload size={13} />
                <span>External File (.db / .webdb)</span>
              </button>
            </div>

            {verifySource === 'file' && (
              <div className="maintenance-file-row">
                <input
                  ref={verifyFileInputRef}
                  type="file"
                  accept=".db,.webdb,.gz,.bin,application/octet-stream,application/gzip"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void handleVerifyFileSelect(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={verifyWalInputRef}
                  type="file"
                  accept=".wal,application/octet-stream"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void handleVerifyWalSelect(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <div
                  className="maintenance-file-picker"
                  onClick={() => verifyFileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && verifyFileInputRef.current?.click()}
                >
                  <div className="maintenance-file-picker-info">
                    <FileArchive size={16} style={{ color: verifyFile ? 'var(--emerald)' : 'var(--accent)' }} />
                    <div>
                      <div className="maintenance-file-name">
                        {verifyFile ? verifyFile.fileName : 'Choose a .db, .webdb, or .webdb.gz file'}
                      </div>
                      <div className="maintenance-file-meta">
                        {verifyFile
                          ? `${formatBytes(verifyFile.bytes.byteLength)}${verifyFile.wasCompressed ? ` (decompressed from ${formatBytes(verifyFile.compressedByteLength)})` : ''}`
                          : 'Damaged or truncated files are accepted for diagnosis'}
                      </div>
                    </div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm">
                    {verifyFile ? 'Change' : 'Browse'}
                  </button>
                </div>

                <div className="maintenance-wal-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => verifyWalInputRef.current?.click()}
                  >
                    <Upload size={12} />
                    <span>{verifyWal ? `WAL: ${verifyWal.fileName}` : 'Attach Optional .wal'}</span>
                  </button>
                  {verifyWal && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setVerifyWal(null);
                        if (verifyFile) runVerifyExternal(verifyFile, null);
                      }}
                    >
                      <Trash2 size={12} />
                      <span>Clear WAL</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="maintenance-action-bar">
              <button
                type="button"
                id="runVerifyBtn"
                className="btn btn-primary btn-sm"
                disabled={isVerifying || (verifySource === 'file' && !verifyFile)}
                onClick={() =>
                  verifySource === 'active'
                    ? void runVerifyActive()
                    : runVerifyExternal()
                }
              >
                <RefreshCw size={13} className={isVerifying ? 'maintenance-spin' : ''} />
                <span>{isVerifying ? 'Verifying...' : verifyReport ? 'Re-run Verify' : 'Run Verify'}</span>
              </button>

              {verifyReport && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    void copyJson('verify', verifyReport, 'Copied verification report JSON.')
                  }
                >
                  {copiedKey === 'verify' ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedKey === 'verify' ? 'Copied' : 'Copy JSON Report'}</span>
                </button>
              )}
            </div>

            {verifyError && (
              <div className="maintenance-banner error">
                <ShieldAlert size={16} />
                <div>{verifyError}</div>
              </div>
            )}

            {verifyReport && (
              <>
                <div className={`maintenance-banner ${verifyReport.ok ? 'healthy' : 'error'}`}>
                  {verifyReport.ok ? <ShieldCheck size={18} /> : <ShieldAlert size={18} />}
                  <div className="maintenance-banner-content">
                    <div className="maintenance-banner-title">
                      {verifyReport.ok
                        ? 'HEALTHY — All checksums & structures verified'
                        : `ISSUES FOUND — ${verifyReport.errors.length} error(s), ${verifyReport.warnings.length} warning(s)`}
                    </div>
                    <div className="maintenance-banner-sub">
                      Checked {verifyReport.pagesChecked} page(s) ({formatBytes(verifyReport.fileSizeBytes)}) in{' '}
                      {verifyReport.durationMs.toFixed(1)} ms
                    </div>
                  </div>
                  {!verifyReport.ok && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={handleOpenInRecover}
                    >
                      Open in Recover Tool →
                    </button>
                  )}
                  {verifyReport.ok && verifySource === 'active' && hasReclaimableSpace && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => switchTab('vacuum')}
                    >
                      Run Vacuum →
                    </button>
                  )}
                </div>

                <div className="maintenance-kpi-grid">
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Pages Checked</div>
                    <div className="maintenance-kpi-value">
                      {verifyReport.pagesChecked}
                      {verifyReport.headerTotalPages > 0 ? ` / ${verifyReport.headerTotalPages}` : ''}
                    </div>
                    <div className="maintenance-kpi-sub">{formatBytes(verifyReport.fileSizeBytes)}</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Valid Checksums</div>
                    <div className="maintenance-kpi-value accent-emerald">
                      {verifyReport.validChecksumPages}
                    </div>
                    <div className="maintenance-kpi-sub">
                      {verifyReport.unstampedChecksumPages} unstamped
                    </div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Corrupt Pages</div>
                    <div
                      className={`maintenance-kpi-value ${verifyReport.corruptPages > 0 ? 'accent-rose' : ''}`}
                    >
                      {verifyReport.corruptPages}
                    </div>
                    <div className="maintenance-kpi-sub">CRC32 mismatches</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Structural Issues</div>
                    <div
                      className={`maintenance-kpi-value ${verifyReport.structuralIssues > 0 ? 'accent-rose' : ''}`}
                    >
                      {verifyReport.structuralIssues}
                    </div>
                    <div className="maintenance-kpi-sub">Catalog &amp; B+Tree checks</div>
                  </div>
                  {verifyReport.wal.present && (
                    <div className="maintenance-kpi">
                      <div className="maintenance-kpi-label">WAL Status</div>
                      <div
                        className={`maintenance-kpi-value ${verifyReport.wal.headerValid && (verifyReport.wal.invalidFrames ?? 0) === 0 ? 'accent-emerald' : 'accent-rose'}`}
                      >
                        {verifyReport.wal.validFrames ?? 0} / {verifyReport.wal.frameCount ?? 0}
                      </div>
                      <div className="maintenance-kpi-sub">
                        {verifyReport.wal.committedTx ?? 0} committed tx
                      </div>
                    </div>
                  )}
                </div>

                {verifyReport.pageTypeBreakdown.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title">Page Type Breakdown</div>
                    <div className="maintenance-table-wrap">
                      <table className="maintenance-table">
                        <thead>
                          <tr>
                            <th>Page Type</th>
                            <th style={{ textAlign: 'right' }}>Pages</th>
                            <th style={{ textAlign: 'right' }}>Size</th>
                          </tr>
                        </thead>
                        <tbody>
                          {verifyReport.pageTypeBreakdown.map((row) => (
                            <tr key={row.label}>
                              <td className="mono">{row.label}</td>
                              <td className="mono" style={{ textAlign: 'right' }}>{row.pages}</td>
                              <td className="mono" style={{ textAlign: 'right' }}>{formatBytes(row.bytes)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {issuePageIds.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title">Inspect Affected Pages</div>
                    <div className="maintenance-chip-row">
                      {issuePageIds.slice(0, 24).map((pid) => (
                        <button
                          key={pid}
                          type="button"
                          className="maintenance-page-chip"
                          onClick={() => {
                            dialogRef.current?.close();
                            inspectPage(pid);
                          }}
                        >
                          Page #{pid}
                        </button>
                      ))}
                      {issuePageIds.length > 24 && (
                        <span className="maintenance-muted">+{issuePageIds.length - 24} more</span>
                      )}
                    </div>
                  </div>
                )}

                {verifyReport.errors.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title accent-rose">
                      Errors ({verifyReport.errors.length})
                    </div>
                    <ul className="maintenance-log-list error">
                      {verifyReport.errors.map((err, i) => (
                        <li key={i}>{err}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {verifyReport.warnings.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title accent-amber">
                      Warnings ({verifyReport.warnings.length})
                    </div>
                    <ul className="maintenance-log-list warning">
                      {verifyReport.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* ================= VACUUM TAB ================= */}
        {activeTab === 'vacuum' && (
          <div role="tabpanel" aria-labelledby="maintenanceTabVacuum" className="maintenance-panel">
            <div className="maintenance-info-line">
              <Database size={13} />
              <span>
                Target: <strong>{activeDbName}</strong> ({activeStorage === 'idb' ? 'IndexedDB' : 'Memory'})
              </span>
            </div>

            {vacuumAnalysis?.blockedByStructuralIssues && (
              <div className="maintenance-banner error">
                <AlertTriangle size={18} />
                <div className="maintenance-banner-content">
                  <div className="maintenance-banner-title">
                    Vacuum blocked: structural issues detected
                  </div>
                  <div className="maintenance-banner-sub">
                    {vacuumAnalysis.preCheck.errors[0] ||
                      `Duplicate index descriptor: ${vacuumAnalysis.preCheck.duplicateIndexes[0]}`}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleOpenInRecover}
                >
                  Open in Recover Tool →
                </button>
              </div>
            )}

            {pendingEditCount > 0 && (
              <div className="maintenance-banner warning">
                <AlertTriangle size={16} />
                <div className="maintenance-banner-content">
                  <div className="maintenance-banner-title">
                    {pendingEditCount} unsaved Result Grid edit(s) pending
                  </div>
                  <div className="maintenance-banner-sub">
                    Apply or discard staged edits before vacuuming this database.
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={discardEdits}
                >
                  Discard Staged Edits
                </button>
              </div>
            )}

            <div className="maintenance-options-row">
              <label className="maintenance-field">
                <span>Batch Size (rows)</span>
                <input
                  type="number"
                  min={1}
                  className="modal-input"
                  value={batchSizeInput}
                  disabled={isBusy}
                  onChange={(e) => setBatchSizeInput(e.target.value)}
                />
              </label>
              <label className="maintenance-field">
                <span>Min Reclaim Pages</span>
                <input
                  type="number"
                  min={0}
                  className="modal-input"
                  value={minReclaimInput}
                  disabled={isBusy}
                  onChange={(e) => setMinReclaimInput(e.target.value)}
                />
              </label>
            </div>

            <div className="maintenance-action-bar">
              <button
                type="button"
                id="analyzeVacuumBtn"
                className="btn btn-secondary btn-sm"
                disabled={isBusy || !db}
                onClick={() => void runVacuumAnalysis()}
              >
                <RefreshCw size={13} className={isAnalyzingVacuum ? 'maintenance-spin' : ''} />
                <span>{isAnalyzingVacuum ? 'Analyzing...' : 'Re-analyze (Dry Run)'}</span>
              </button>

              <button
                type="button"
                id="runVacuumBtn"
                className="btn btn-primary btn-sm"
                disabled={
                  isBusy ||
                  !db ||
                  pendingEditCount > 0 ||
                  Boolean(vacuumAnalysis?.blockedByStructuralIssues)
                }
                onClick={() => void handleExecuteVacuum()}
              >
                <Minimize2 size={13} />
                <span>{isVacuuming ? 'Vacuuming...' : 'Vacuum Database Now'}</span>
              </button>

              {vacuumResult?.compacted && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => void handleDownloadActiveSnapshot()}
                >
                  <Download size={13} />
                  <span>Download Compacted .webdb</span>
                </button>
              )}
            </div>

            {vacuumError && (
              <div className="maintenance-banner error">
                <AlertTriangle size={16} />
                <div>{vacuumError}</div>
              </div>
            )}

            {vacuumResult && (
              <div className={`maintenance-banner ${vacuumResult.compacted ? 'healthy' : 'warning'}`}>
                {vacuumResult.compacted ? <ShieldCheck size={18} /> : <AlertTriangle size={18} />}
                <div className="maintenance-banner-content">
                  <div className="maintenance-banner-title">
                    {vacuumResult.compacted
                      ? `Vacuumed — Reclaimed ${vacuumResult.pagesReclaimed} page(s) (${formatBytes(vacuumResult.bytesReclaimed)}, ${formatCompactReclaimPct(vacuumResult)})`
                      : `Skipped — Reclaimable (${vacuumResult.pagesReclaimed} pages) is below threshold`}
                  </div>
                  <div className="maintenance-banner-sub">
                    {vacuumResult.pagesBefore} pages ({formatBytes(vacuumResult.bytesBefore)}) →{' '}
                    {vacuumResult.pagesAfter} pages ({formatBytes(vacuumResult.bytesAfter)})
                  </div>
                </div>
              </div>
            )}

            {(vacuumResult || vacuumAnalysis?.analysis) && (() => {
              const stats = vacuumResult ?? vacuumAnalysis!.analysis;
              return (
                <div className="maintenance-kpi-grid">
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Pages Before</div>
                    <div className="maintenance-kpi-value">{stats.pagesBefore}</div>
                    <div className="maintenance-kpi-sub">{formatBytes(stats.bytesBefore)}</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Pages After</div>
                    <div className="maintenance-kpi-value">{stats.pagesAfter}</div>
                    <div className="maintenance-kpi-sub">{formatBytes(stats.bytesAfter)}</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">
                      {stats.dryRun ? 'Reclaimable' : 'Reclaimed'}
                    </div>
                    <div
                      className={`maintenance-kpi-value ${stats.pagesReclaimed > 0 ? 'accent-emerald' : ''}`}
                    >
                      {stats.pagesReclaimed} ({formatCompactReclaimPct(stats)})
                    </div>
                    <div className="maintenance-kpi-sub">{formatBytes(stats.bytesReclaimed)}</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Free / Unreferenced</div>
                    <div className="maintenance-kpi-value">
                      {stats.freePagesBefore} / {stats.unreferencedPagesBefore}
                    </div>
                    <div className="maintenance-kpi-sub">
                      Fragmented: {formatBytes(stats.fragmentedBytesBefore)}
                    </div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Tables / Indexes</div>
                    <div className="maintenance-kpi-value">
                      {stats.tablesCompacted} / {stats.indexesRebuilt}
                    </div>
                    <div className="maintenance-kpi-sub">{stats.rowsCopied} rows copied</div>
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* ================= RECOVER TAB ================= */}
        {activeTab === 'recover' && (
          <div role="tabpanel" aria-labelledby="maintenanceTabRecover" className="maintenance-panel">
            <div className="maintenance-source-toggle">
              <button
                type="button"
                id="recoverSourceFileBtn"
                className={`maintenance-source-btn ${recoverSource === 'file' ? 'active' : ''}`}
                disabled={isBusy}
                onClick={() => {
                  setRecoverSource('file');
                  setRecoverError(null);
                }}
              >
                <Upload size={13} />
                <span>Damaged File (.db / .webdb)</span>
              </button>
              <button
                type="button"
                id="recoverSourceActiveBtn"
                className={`maintenance-source-btn ${recoverSource === 'active' ? 'active' : ''}`}
                disabled={isBusy}
                onClick={() => {
                  setRecoverSource('active');
                  setRecoverError(null);
                  if (!recoverDbNameTouched) {
                    setRecoverDbName(suggestUniqueRecoveredName(activeDbName));
                  }
                }}
              >
                <Database size={13} />
                <span>Active DB ({activeDbName})</span>
              </button>
            </div>

            {recoverSource === 'file' && (
              <div className="maintenance-file-row">
                <input
                  ref={recoverFileInputRef}
                  type="file"
                  accept=".db,.webdb,.gz,.bin,application/octet-stream,application/gzip"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void handleRecoverFileSelect(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={recoverWalInputRef}
                  type="file"
                  accept=".wal,application/octet-stream"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    void handleRecoverWalSelect(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <div
                  className="maintenance-file-picker"
                  onClick={() => recoverFileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => e.key === 'Enter' && recoverFileInputRef.current?.click()}
                >
                  <div className="maintenance-file-picker-info">
                    <FileArchive size={16} style={{ color: recoverFile ? 'var(--emerald)' : 'var(--accent)' }} />
                    <div>
                      <div className="maintenance-file-name">
                        {recoverFile ? recoverFile.fileName : 'Choose damaged .db, .webdb, or .webdb.gz file'}
                      </div>
                      <div className="maintenance-file-meta">
                        {recoverFile
                          ? `${formatBytes(recoverFile.bytes.byteLength)}${recoverFile.wasCompressed ? ` (decompressed from ${formatBytes(recoverFile.compressedByteLength)})` : ''}`
                          : 'Original file is never modified'}
                      </div>
                    </div>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm">
                    {recoverFile ? 'Change' : 'Browse'}
                  </button>
                </div>

                <div className="maintenance-wal-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => recoverWalInputRef.current?.click()}
                  >
                    <Upload size={12} />
                    <span>{recoverWal ? `WAL: ${recoverWal.fileName}` : 'Attach Optional .wal'}</span>
                  </button>
                  {recoverWal && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => setRecoverWal(null)}
                    >
                      <Trash2 size={12} />
                      <span>Clear WAL</span>
                    </button>
                  )}
                  <label className="maintenance-checkbox">
                    <input
                      type="checkbox"
                      checked={replayWal}
                      onChange={(e) => setReplayWal(e.target.checked)}
                    />
                    <span>Replay WAL frames</span>
                  </label>
                </div>
              </div>
            )}

            {/* Collapsible Schema Assistance */}
            <div className="maintenance-accordion">
              <button
                type="button"
                className="maintenance-accordion-header"
                onClick={() => setSchemaAssistOpen((v) => !v)}
              >
                {schemaAssistOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>Schema Assistance (Optional — for damaged catalog pages)</span>
                {schemaJson.trim() && (
                  <span className="maintenance-pill-badge">JSON loaded</span>
                )}
              </button>
              {schemaAssistOpen && (
                <div className="maintenance-accordion-body">
                  <input
                    ref={healthySchemaInputRef}
                    type="file"
                    accept=".db,.webdb,.gz,.bin,application/octet-stream,application/gzip"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      void handleExtractSchemaFromHealthy(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  <div className="maintenance-action-bar">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy || (recoverSource === 'file' && !recoverFile)}
                      onClick={() => void handleGenerateSchemaTemplate()}
                    >
                      Generate Schema Template
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={isBusy}
                      onClick={() => healthySchemaInputRef.current?.click()}
                    >
                      <Upload size={12} />
                      <span>{isExtractingSchema ? 'Extracting...' : 'Extract from Healthy .db'}</span>
                    </button>
                    {schemaJson && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setSchemaJson('');
                          setSchemaJsonError(null);
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <textarea
                    className={`maintenance-schema-textarea ${schemaJsonError ? 'input-error' : ''}`}
                    placeholder='Optional JSON schema map: { "users": { "columns": [...] } }'
                    value={schemaJson}
                    spellCheck={false}
                    onChange={(e) => handleSchemaJsonChange(e.target.value)}
                  />
                  {schemaJsonError && (
                    <div className="modal-field-error">{schemaJsonError}</div>
                  )}
                </div>
              )}
            </div>

            <div className="maintenance-action-bar">
              <button
                type="button"
                id="recoverDryRunBtn"
                className="btn btn-secondary btn-sm"
                disabled={isBusy || (recoverSource === 'file' && !recoverFile) || Boolean(schemaJsonError)}
                onClick={() => void handleRunRecover(true)}
              >
                <RefreshCw size={13} className={isRecovering ? 'maintenance-spin' : ''} />
                <span>Preview (Dry Run)</span>
              </button>
              <button
                type="button"
                id="runRecoverBtn"
                className="btn btn-primary btn-sm"
                disabled={isBusy || (recoverSource === 'file' && !recoverFile) || Boolean(schemaJsonError)}
                onClick={() => void handleRunRecover(false)}
              >
                <Wrench size={13} />
                <span>{isRecovering ? 'Recovering...' : 'Recover Database'}</span>
              </button>
              {recoverReport && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() =>
                    void copyJson('recover', recoverReport, 'Copied recovery report JSON.')
                  }
                >
                  {copiedKey === 'recover' ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedKey === 'recover' ? 'Copied' : 'Copy Report JSON'}</span>
                </button>
              )}
            </div>

            {recoverError && (
              <div className="maintenance-banner error">
                <AlertTriangle size={16} />
                <div>{recoverError}</div>
              </div>
            )}

            {recoverReport && (
              <>
                <div className={`maintenance-banner ${recoveredVerifyReport ? (recoveredVerifyReport.ok ? 'healthy' : 'warning') : recoverReport.tablesSkipped > 0 ? 'warning' : 'healthy'}`}>
                  {recoveredVerifyReport?.ok ? (
                    <ShieldCheck size={18} />
                  ) : recoverReport.tablesSkipped > 0 ? (
                    <AlertTriangle size={18} />
                  ) : (
                    <Wrench size={18} />
                  )}
                  <div className="maintenance-banner-content">
                    <div className="maintenance-banner-title">
                      {recoverReport.dryRun
                        ? `Dry-Run Preview: ${recoverReport.tablesRecovered} recoverable, ${recoverReport.tablesSkipped} skipped`
                        : recoveredVerifyReport?.ok
                          ? 'Recovered & Verified — Output passed all checksum & structural checks'
                          : `Recovery Complete (${recoverReport.tablesRecovered} table(s), ${recoverReport.totalRowsRecovered} row(s))`}
                    </div>
                    <div className="maintenance-banner-sub">
                      Input: {recoverReport.inputPages} pages
                      {!recoverReport.dryRun && ` → Output: ${recoverReport.outputPages} pages`}
                      {recoverReport.deduplicatedIndexes > 0 && ` • ${recoverReport.deduplicatedIndexes} duplicate index(es) removed`}
                    </div>
                  </div>
                  {recoverReport.tablesSkipped > 0 && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => void handleGenerateSchemaTemplate()}
                    >
                      Generate Schema Template
                    </button>
                  )}
                </div>

                <div className="maintenance-kpi-grid">
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Tables</div>
                    <div className="maintenance-kpi-value">
                      {recoverReport.tablesRecovered}
                      {recoverReport.tablesSkipped > 0 && (
                        <span className="accent-amber"> / {recoverReport.tablesSkipped} skipped</span>
                      )}
                    </div>
                    <div className="maintenance-kpi-sub">Recovered / skipped</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Rows Recovered</div>
                    <div className="maintenance-kpi-value accent-emerald">
                      {recoverReport.totalRowsRecovered}
                    </div>
                    <div className="maintenance-kpi-sub">
                      {recoverReport.orphanLeafPagesRecovered} orphan leaf page(s)
                    </div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Catalog Repaired</div>
                    <div className="maintenance-kpi-value">
                      {recoverReport.repairedCatalogPages.length}
                    </div>
                    <div className="maintenance-kpi-sub">Overflow catalog page(s)</div>
                  </div>
                  <div className="maintenance-kpi">
                    <div className="maintenance-kpi-label">Pages</div>
                    <div className="maintenance-kpi-value">
                      {recoverReport.inputPages}
                      {recoverReport.outputPages > 0 ? ` → ${recoverReport.outputPages}` : ''}
                    </div>
                    <div className="maintenance-kpi-sub">Input → output</div>
                  </div>
                </div>

                {recoverReport.tables.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title">Per-Table Recovery Summary</div>
                    <div className="maintenance-table-wrap">
                      <table className="maintenance-table">
                        <thead>
                          <tr>
                            <th>Table</th>
                            <th>Status</th>
                            <th style={{ textAlign: 'right' }}>Reachable</th>
                            <th style={{ textAlign: 'right' }}>Orphan</th>
                            <th style={{ textAlign: 'right' }}>Total</th>
                            <th style={{ textAlign: 'right' }}>Lost Index</th>
                          </tr>
                        </thead>
                        <tbody>
                          {recoverReport.tables.map((t) => (
                            <tr key={`${t.tableId}:${t.name}`}>
                              <td className="mono">{t.name}</td>
                              <td>
                                <span className={`maintenance-status-pill ${t.status === 'recovered' ? 'ok' : 'warn'}`}>
                                  {t.status === 'recovered' ? 'Recovered' : 'Skipped (schema)'}
                                </span>
                              </td>
                              <td className="mono" style={{ textAlign: 'right' }}>{t.reachableRows}</td>
                              <td className="mono" style={{ textAlign: 'right' }}>{t.orphanRowsRecovered}</td>
                              <td className="mono" style={{ textAlign: 'right' }}>{t.totalRecoveredRows}</td>
                              <td className="mono" style={{ textAlign: 'right' }}>{t.lostIndexEntries}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {recoverReport.warnings.length > 0 && (
                  <div className="maintenance-section">
                    <div className="maintenance-section-title accent-amber">
                      Warnings ({recoverReport.warnings.length})
                    </div>
                    <ul className="maintenance-log-list warning">
                      {recoverReport.warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}

            {/* Post-recovery open & download actions */}
            {recoveredBinary && (
              <div className="maintenance-post-recover">
                <div className="maintenance-section-title">Open Recovered Database in Studio</div>
                <div className="maintenance-open-grid">
                  <div className="form-group">
                    <input
                      id="recoveredDbNameInput"
                      type="text"
                      className={`modal-input ${isRecoverNameDuplicate ? 'input-error' : ''}`}
                      value={recoverDbName}
                      placeholder="e.g. app_recovered"
                      spellCheck={false}
                      onChange={(e) => {
                        setRecoverDbName(e.target.value);
                        setRecoverDbNameTouched(true);
                      }}
                    />
                    {isRecoverNameDuplicate && (
                      <div className="modal-field-error">
                        Database &ldquo;{cleanRecoveredDbName}&rdquo; already exists.
                      </div>
                    )}
                  </div>
                  <div className="maintenance-vfs-toggle">
                    <button
                      type="button"
                      className={`maintenance-source-btn ${recoverVfs === 'memory' ? 'active' : ''}`}
                      onClick={() => setRecoverVfs('memory')}
                    >
                      <Zap size={12} />
                      <span>Memory</span>
                    </button>
                    <button
                      type="button"
                      className={`maintenance-source-btn ${recoverVfs === 'idb' ? 'active' : ''}`}
                      onClick={() => setRecoverVfs('idb')}
                    >
                      <HardDrive size={12} />
                      <span>IndexedDB</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    id="openRecoveredDbBtn"
                    className="btn btn-primary btn-sm"
                    disabled={!canOpenRecovered}
                    onClick={() => void handleOpenRecoveredInStudio()}
                  >
                    Open in Studio
                  </button>
                </div>

                <div className="maintenance-action-bar">
                  <button
                    type="button"
                    id="downloadRecoveredWebdbBtn"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleDownloadRecovered(false)}
                  >
                    <Download size={13} />
                    <span>Download .webdb ({formatBytes(recoveredBinary.byteLength)})</span>
                  </button>
                  <button
                    type="button"
                    id="downloadRecoveredGzBtn"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleDownloadRecovered(true)}
                  >
                    <FileArchive size={13} />
                    <span>Download .webdb.gz</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="modal-footer">
        <span className="maintenance-footer-hint">
          Core: <strong>{coreMode.toUpperCase()}</strong> • Runs 100% locally in your browser
        </span>
        <button
          type="button"
          className="btn btn-secondary"
          disabled={isBusy}
          onClick={handleClose}
        >
          Close
        </button>
      </div>
    </dialog>
  );
};
