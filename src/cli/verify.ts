import {
  PAGE_SIZE,
  PAGE_TYPE_FREE,
  PAGE_TYPE_INDEX_INTERIOR,
  PAGE_TYPE_TABLE_INTERIOR,
  PAGE_TYPE_INDEX_LEAF,
  PAGE_TYPE_CATALOG_PAGE,
  PAGE_TYPE_LEAF_DATA,
  PAGE_TYPE_OVERFLOW,
  WAL_FRAME_TYPE_TX_COMMIT,
  WAL_FRAME_TYPE_PAGE_DATA,
  WAL_FRAME_TYPE_TX_UNCOMMITTED,
} from "../constants.js";
import { WAL_FILE_HEADER_SIZE, WAL_FRAME_SIZE } from "../layouts/wal_format.js";
import {
  computePageChecksum,
  computePage1Checksum,
} from "../host/storage/crc32.js";
import {
  decodeWalFileHeader,
  validateWalFrame,
} from "../host/storage/wal_codec.js";
import { catalog_read_page1_header } from "../core/js/catalog.c.js";
import { page_get_type, page_get_checksum } from "../core/js/page.c.js";
import { formatHex32, formatPageType } from "./format.js";
import {
  inspectDatabaseStructure,
  type StructuralCheckResult,
} from "./recover.js";

const VALID_PAGE_TYPES = new Set<number>([
  PAGE_TYPE_FREE,
  PAGE_TYPE_INDEX_INTERIOR,
  PAGE_TYPE_TABLE_INTERIOR,
  PAGE_TYPE_INDEX_LEAF,
  PAGE_TYPE_CATALOG_PAGE,
  PAGE_TYPE_LEAF_DATA,
  PAGE_TYPE_OVERFLOW,
]);

export interface VerifyBufferOptions {
  walBytes?: Uint8Array | null;
}

export interface VerifyWalSummary {
  present: boolean;
  sizeBytes?: number;
  headerValid?: boolean;
  frameCount?: number;
  validFrames?: number;
  invalidFrames?: number;
  committedTx?: number;
  uncommittedTx?: number;
}

export interface VerifyPageTypeCount {
  pageType: number;
  label: string;
  pages: number;
  bytes: number;
}

export interface VerifyBufferReport {
  ok: boolean;
  fileSizeBytes: number;
  physicalPages: number;
  headerTotalPages: number;
  pagesChecked: number;
  validChecksumPages: number;
  unstampedChecksumPages: number;
  corruptPages: number;
  corruptPageIds: number[];
  structuralIssues: number;
  structural: StructuralCheckResult | null;
  pageTypeBreakdown: VerifyPageTypeCount[];
  wal: VerifyWalSummary;
  warnings: string[];
  errors: string[];
  durationMs: number;
}

function nowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Browser-safe integrity verification for a WebDB binary buffer and optional companion WAL.
 * Mirrors `cmdVerify` without relying on `node:*` filesystem modules.
 */
export function verifyDatabaseBuffer(
  rawBytes: Uint8Array,
  options: VerifyBufferOptions = {},
): VerifyBufferReport {
  const startedAt = nowMs();
  const fileSizeBytes = rawBytes.byteLength;
  const physicalPages = Math.floor(fileSizeBytes / PAGE_SIZE);

  const errors: string[] = [];
  const warnings: string[] = [];
  const corruptPageIds: number[] = [];
  const typeCounts = new Map<number, { label: string; pages: number }>();

  const recordType = (pageType: number, pageId?: number) => {
    const key = pageId === 1 ? -1 : pageType;
    const existing = typeCounts.get(key);
    if (existing) {
      existing.pages++;
    } else {
      typeCounts.set(key, {
        label: formatPageType(pageType, pageId),
        pages: 1,
      });
    }
  };

  let pagesChecked = 0;
  let validChecksumPages = 0;
  let unstampedChecksumPages = 0;
  let corruptPages = 0;
  let headerTotalPages = 0;
  let wal: VerifyWalSummary = { present: false };

  if (fileSizeBytes < PAGE_SIZE || fileSizeBytes % PAGE_SIZE !== 0) {
    errors.push(
      `File size (${fileSizeBytes} bytes) is not a non-zero multiple of ${PAGE_SIZE} bytes`,
    );
  }

  if (physicalPages < 1) {
    errors.push("Could not read Page 1 (file is smaller than 4096 bytes)");
  } else {
    const page1 = rawBytes.subarray(0, PAGE_SIZE);
    pagesChecked = 1;
    recordType(PAGE_TYPE_CATALOG_PAGE, 1);
    const p1View = new DataView(page1.buffer, page1.byteOffset, PAGE_SIZE);
    try {
      const hdr = catalog_read_page1_header(p1View, false);
      headerTotalPages = hdr.totalPages;
      const computed = computePage1Checksum(page1);
      if (hdr.storedChecksum === 0) {
        unstampedChecksumPages++;
      } else if (hdr.storedChecksum === computed) {
        validChecksumPages++;
      } else {
        corruptPages++;
        corruptPageIds.push(1);
        errors.push(
          `Page 1 checksum mismatch: stored ${formatHex32(hdr.storedChecksum)}, computed ${formatHex32(computed)}`,
        );
      }

      if (hdr.totalPages < 1) {
        errors.push(
          `Page 1 declares invalid totalPages=${hdr.totalPages} (must be >= 1)`,
        );
      } else if (hdr.totalPages > physicalPages) {
        errors.push(
          `Page 1 declares totalPages=${hdr.totalPages}, but file only holds ${physicalPages} page(s)`,
        );
      } else if (hdr.totalPages < physicalPages) {
        warnings.push(
          `File has ${physicalPages} physical page(s), while Page 1 declares totalPages=${hdr.totalPages}`,
        );
      }
    } catch (err: unknown) {
      corruptPages++;
      corruptPageIds.push(1);
      errors.push(
        `Page 1 header invalid: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const pagesToCheck =
    headerTotalPages >= 1
      ? Math.min(headerTotalPages, physicalPages)
      : physicalPages;

  for (let pid = 2; pid <= pagesToCheck; pid++) {
    const offset = (pid - 1) * PAGE_SIZE;
    const bytes = rawBytes.subarray(offset, offset + PAGE_SIZE);
    pagesChecked++;
    const view = new DataView(bytes.buffer, bytes.byteOffset, PAGE_SIZE);
    const ptype = page_get_type(view, 0);
    recordType(ptype, pid);
    if (!VALID_PAGE_TYPES.has(ptype)) {
      warnings.push(
        `Page ${pid}: unrecognized page type 0x${ptype.toString(16).padStart(2, "0")}`,
      );
    }
    const stored = page_get_checksum(view, 0);
    const computed = computePageChecksum(bytes);
    if (stored === 0) {
      unstampedChecksumPages++;
    } else if (stored === computed) {
      validChecksumPages++;
    } else {
      corruptPages++;
      corruptPageIds.push(pid);
      errors.push(
        `Page ${pid} checksum mismatch: stored ${formatHex32(stored)}, computed ${formatHex32(computed)}`,
      );
    }
  }

  // Check optional WAL buffer if provided
  const walBytes = options.walBytes;
  if (walBytes && walBytes.byteLength > 0) {
    const walSize = walBytes.byteLength;
    const walFrameCount =
      walSize >= WAL_FILE_HEADER_SIZE
        ? Math.floor((walSize - WAL_FILE_HEADER_SIZE) / WAL_FRAME_SIZE)
        : 0;
    let walHeaderValid = false;
    let validFrames = 0;
    let committedTx = 0;
    let uncommittedTx = 0;
    let invalidFrames = 0;

    if (walSize < WAL_FILE_HEADER_SIZE) {
      errors.push(
        `WAL file exists (${walSize} bytes) but is smaller than ${WAL_FILE_HEADER_SIZE}-byte header`,
      );
    } else {
      try {
        const headerSlice = walBytes.subarray(0, WAL_FILE_HEADER_SIZE);
        const decodedWal = decodeWalFileHeader(headerSlice, true);
        if (decodedWal.pageSize !== PAGE_SIZE) {
          errors.push(
            `WAL header pageSize mismatch: expected ${PAGE_SIZE}, got ${decodedWal.pageSize}`,
          );
        } else {
          walHeaderValid = true;
        }
      } catch (err: unknown) {
        errors.push(
          `WAL header corrupt: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      if (walHeaderValid && walFrameCount > 0) {
        const seenTxs = new Set<number>();
        const committedTxs = new Set<number>();

        for (let frameIdx = 0; frameIdx < walFrameCount; frameIdx++) {
          const start = WAL_FILE_HEADER_SIZE + frameIdx * WAL_FRAME_SIZE;
          const frameBytes = walBytes.subarray(start, start + WAL_FRAME_SIZE);
          const res = validateWalFrame(frameBytes);
          if (!res.valid || !res.header) {
            invalidFrames++;
            errors.push(`WAL frame ${frameIdx}: ${res.reason ?? "invalid"}`);
            break;
          }
          if (res.header.frameSeq !== validFrames + 1) {
            invalidFrames++;
            errors.push(
              `WAL frame ${frameIdx}: sequence gap (expected ${validFrames + 1}, got ${res.header.frameSeq})`,
            );
            break;
          }
          validFrames++;
          seenTxs.add(res.header.txId);
          if (res.header.frameType === WAL_FRAME_TYPE_TX_COMMIT) {
            committedTxs.add(res.header.txId);
          } else if (
            res.header.frameType !== WAL_FRAME_TYPE_PAGE_DATA &&
            res.header.frameType !== WAL_FRAME_TYPE_TX_UNCOMMITTED
          ) {
            warnings.push(
              `WAL frame ${frameIdx}: unknown frameType ${res.header.frameType}`,
            );
          }
        }
        committedTx = committedTxs.size;
        uncommittedTx = seenTxs.size - committedTxs.size;
      }
    }

    wal = {
      present: true,
      sizeBytes: walSize,
      headerValid: walHeaderValid,
      frameCount: walFrameCount,
      validFrames,
      invalidFrames,
      committedTx,
      uncommittedTx,
    };
  }

  let structural: StructuralCheckResult | null = null;
  let structuralIssues = 0;
  if (headerTotalPages >= 1 && pagesToCheck >= 1) {
    const checkedBytes = rawBytes.subarray(0, pagesToCheck * PAGE_SIZE);
    structural = inspectDatabaseStructure(checkedBytes, pagesToCheck);
    structuralIssues = structural.errors.length;
    errors.push(...structural.errors);
    warnings.push(...structural.warnings);
  }

  const pageTypeBreakdown: VerifyPageTypeCount[] = Array.from(
    typeCounts.entries(),
  )
    .sort((a, b) => a[0] - b[0])
    .map(([key, entry]) => ({
      pageType: key === -1 ? PAGE_TYPE_CATALOG_PAGE : key,
      label: entry.label,
      pages: entry.pages,
      bytes: entry.pages * PAGE_SIZE,
    }));

  const durationMs = Math.max(0, nowMs() - startedAt);
  return {
    ok: errors.length === 0,
    fileSizeBytes,
    physicalPages,
    headerTotalPages,
    pagesChecked,
    validChecksumPages,
    unstampedChecksumPages,
    corruptPages,
    corruptPageIds,
    structuralIssues,
    structural,
    pageTypeBreakdown,
    wal,
    warnings,
    errors,
    durationMs,
  };
}
