/**
 * @c_include "vm_helpers.h"
 * @c_include "page.h"
 */

import {
  PAGE_TYPE_LEAF_DATA,
  MAX_ROW_SIZE,
  OVERFLOW_LEN_FLAG,
  OVERFLOW_DESCRIPTOR_SIZE,
} from "../../constants.ts";
import { VmStatus, DataType } from "../../types/index.ts";
import { u8, u16, u32, i32, i64 } from "../types.ts";
import {
  page_get_type,
  page_get_cell_count,
  page_get_cell_offset,
  page_get_next_page_id,
} from "./page.c.ts";
import {
  read_u8,
  read_u16,
  read_u32,
  write_u32,
  read_i32,
  write_i32,
  read_i64,
  read_f64,
} from "../../shared/c_runtime.ts";
import {
  VM_CTX_PC,
  VM_CTX_SCRATCH_ARENA_USED,
  VM_REG_IS_NULL,
  VM_CUR_PAGE_ID,
  VM_CUR_ROOT_PAGE_ID,
  VM_CUR_CELL_IDX,
  VM_CUR_ROW_OFFSET,
  VM_CUR_SCRATCH_MARK,
  vm_reg_off,
  vm_cursor_off,
  vm_set_status,
  vm_ensure_resident,
  vm_position_data_cursor,
  vm_resolve_table_off,
  vm_scratch_alloc,
  vm_oom_status,
  vm_reg_set_null,
  vm_reg_set_i32,
  vm_reg_set_i64,
  vm_reg_set_f64,
  vm_reg_set_slice,
  vm_reg_set_overflow,
  vm_ensure_reg_materialized,
  vm_uuid_decode_view,
  vm_ulid_decode_view,
  vm_resolve_page_offset,
  vm_row_is_null,
  vm_compute_fixed_col_offset,
  vm_compute_var_col_idx,
  vm_index_seek_leaf,
} from "./vm.helpers.c.ts";

// ============================================================================
// Internal Cursor & Index Micro-Helpers
// ============================================================================

/**
 * @internal_c
 * Saves the scratch arena watermark for a cursor (resets arena for cursor 0).
 */
function vm_cursor_save_scratch_mark(
  view: DataView,
  ctx_off: u32,
  cur_off: u32,
  cursor_idx: u32,
): void {
  if (cursor_idx === 0) {
    write_u32(view, ctx_off + VM_CTX_SCRATCH_ARENA_USED, 0);
    write_u32(view, cur_off + VM_CUR_SCRATCH_MARK, 0);
  } else {
    write_u32(
      view,
      cur_off + VM_CUR_SCRATCH_MARK,
      read_u32(view, ctx_off + VM_CTX_SCRATCH_ARENA_USED),
    );
  }
}

/**
 * @internal_c
 * Positions a cursor on `cell_idx` inside the page mapped at `page_offset`.
 */
function vm_cursor_set_cell(
  view: DataView,
  cur_off: u32,
  page_offset: u32,
  cell_idx: i32,
): void {
  write_i32(view, cur_off + VM_CUR_CELL_IDX, cell_idx);
  const rel_cell_offset: u16 = page_get_cell_offset(
    view,
    page_offset,
    cell_idx as u16,
  );
  write_u32(view, cur_off + VM_CUR_ROW_OFFSET, page_offset + rel_cell_offset);
}

/**
 * @internal_c
 * Reads the trailing i64 rowid from an index leaf cell at `cell_idx`.
 */
function vm_index_read_rowid(
  view: DataView,
  page_offset: u32,
  cell_idx: i32,
): i64 {
  const cell_offset: u16 = page_get_cell_offset(
    view,
    page_offset,
    cell_idx as u16,
  );
  const k_len: u16 = read_u16(view, page_offset + cell_offset);
  return read_i64(view, page_offset + cell_offset + 2 + k_len);
}

// ============================================================================
// Cursor Navigation Handlers (@export_c)
// ============================================================================

/**
 * @export_c
 * Implements OP_REWIND. Caller stores fallthrough PC in VM_CTX_PC before calling
 * and reloads it on VmStatus.RUNNING.
 */
export function vm_cursor_rewind_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  page_to_slot_off: u32,
  page_to_slot_buckets: u32,
  cursor_idx: u32,
  jump_target: u32,
  instr_pc: u32,
): i32 {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  const page_id: u32 = read_u32(view, cur_off + VM_CUR_PAGE_ID);
  if (
    vm_ensure_resident(
      view,
      ctx_off,
      has_buffer_pool,
      page_to_slot_off,
      page_to_slot_buckets,
      cur_off,
      page_id,
      instr_pc,
    ) !== VmStatus.RUNNING
  ) {
    return VmStatus.PAGE_FAULT;
  }

  const page_offset: u32 = vm_resolve_page_offset(
    view,
    ctx_off,
    has_buffer_pool,
    page_id,
  );
  if (page_get_type(view, page_offset) !== PAGE_TYPE_LEAF_DATA) {
    vm_cursor_save_scratch_mark(view, ctx_off, cur_off, cursor_idx);
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
    return VmStatus.RUNNING;
  }

  const cell_count: u16 = page_get_cell_count(view, page_offset);
  if (cell_count === 0) {
    // The first page can be empty (e.g. every row was deleted) while later pages of the
    // chain hold rows: keep walking the chain instead of treating it as an empty table.
    const chain_next: u32 = page_get_next_page_id(view, page_offset);
    if (chain_next !== 0 && chain_next !== page_id) {
      write_u32(view, cur_off + VM_CUR_PAGE_ID, chain_next);
      write_u32(view, ctx_off + VM_CTX_PC, instr_pc);
    } else {
      vm_cursor_save_scratch_mark(view, ctx_off, cur_off, cursor_idx);
      write_u32(view, ctx_off + VM_CTX_PC, jump_target);
    }
  } else {
    vm_cursor_save_scratch_mark(view, ctx_off, cur_off, cursor_idx);
    vm_cursor_set_cell(view, cur_off, page_offset, 0);
  }
  return VmStatus.RUNNING;
}

/**
 * @export_c
 * Implements OP_NEXT_ROW. Caller stores fallthrough PC in VM_CTX_PC before calling
 * and reloads it on VmStatus.RUNNING.
 */
export function vm_cursor_next_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  page_to_slot_off: u32,
  page_to_slot_buckets: u32,
  cursor_idx: u32,
  jump_target: u32,
  instr_pc: u32,
): i32 {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  write_u32(
    view,
    ctx_off + VM_CTX_SCRATCH_ARENA_USED,
    read_u32(view, cur_off + VM_CUR_SCRATCH_MARK),
  );
  const page_id: u32 = read_u32(view, cur_off + VM_CUR_PAGE_ID);
  const page_offset: u32 = vm_resolve_page_offset(
    view,
    ctx_off,
    has_buffer_pool,
    page_id,
  );
  if (page_get_type(view, page_offset) !== PAGE_TYPE_LEAF_DATA) {
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
    return VmStatus.RUNNING;
  }

  const cell_count: i32 = page_get_cell_count(view, page_offset);
  const next_cell_idx: i32 = read_i32(view, cur_off + VM_CUR_CELL_IDX) + 1;
  if (next_cell_idx < cell_count) {
    vm_cursor_set_cell(view, cur_off, page_offset, next_cell_idx);
    return VmStatus.RUNNING;
  }

  // Follow leaf page chain (`next_page_id`) when current page is exhausted
  const next_page_id: u32 = page_get_next_page_id(view, page_offset);
  if (next_page_id !== 0 && next_page_id !== page_id) {
    if (
      vm_ensure_resident(
        view,
        ctx_off,
        has_buffer_pool,
        page_to_slot_off,
        page_to_slot_buckets,
        cur_off,
        next_page_id,
        instr_pc,
      ) !== VmStatus.RUNNING
    ) {
      return VmStatus.PAGE_FAULT;
    }

    const next_offset: u32 = vm_resolve_page_offset(
      view,
      ctx_off,
      has_buffer_pool,
      next_page_id,
    );
    if (page_get_type(view, next_offset) !== PAGE_TYPE_LEAF_DATA) {
      write_u32(view, ctx_off + VM_CTX_PC, jump_target);
      return VmStatus.RUNNING;
    }

    write_u32(view, cur_off + VM_CUR_PAGE_ID, next_page_id);
    if (page_get_cell_count(view, next_offset) > 0) {
      vm_cursor_set_cell(view, cur_off, next_offset, 0);
    } else {
      write_i32(view, cur_off + VM_CUR_CELL_IDX, -1);
      write_u32(view, ctx_off + VM_CTX_PC, instr_pc);
    }
  } else {
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
  }
  return VmStatus.RUNNING;
}

/**
 * @export_c
 * Implements OP_LAST (single-page cursor positioning). Caller stores fallthrough PC
 * in VM_CTX_PC before calling and reloads it on VmStatus.RUNNING.
 */
export function vm_cursor_last_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  cursor_idx: u32,
  jump_target: u32,
): i32 {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  vm_cursor_save_scratch_mark(view, ctx_off, cur_off, cursor_idx);
  const page_id: u32 = read_u32(view, cur_off + VM_CUR_PAGE_ID);
  const page_offset: u32 = vm_resolve_page_offset(
    view,
    ctx_off,
    has_buffer_pool,
    page_id,
  );
  if (page_get_type(view, page_offset) !== PAGE_TYPE_LEAF_DATA) {
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
    return VmStatus.RUNNING;
  }

  const cell_count: i32 = page_get_cell_count(view, page_offset);
  if (cell_count === 0) {
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
  } else {
    vm_cursor_set_cell(view, cur_off, page_offset, cell_count - 1);
  }
  return VmStatus.RUNNING;
}

/**
 * @export_c
 * Implements OP_PREV_ROW (single-page reverse step). Caller stores fallthrough PC
 * in VM_CTX_PC before calling and reloads it on VmStatus.RUNNING.
 */
export function vm_cursor_prev_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  cursor_idx: u32,
  jump_target: u32,
): i32 {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  write_u32(
    view,
    ctx_off + VM_CTX_SCRATCH_ARENA_USED,
    read_u32(view, cur_off + VM_CUR_SCRATCH_MARK),
  );
  const page_id: u32 = read_u32(view, cur_off + VM_CUR_PAGE_ID);
  const page_offset: u32 = vm_resolve_page_offset(
    view,
    ctx_off,
    has_buffer_pool,
    page_id,
  );
  const cell_idx: i32 = read_i32(view, cur_off + VM_CUR_CELL_IDX);
  if (cell_idx > 0) {
    vm_cursor_set_cell(view, cur_off, page_offset, cell_idx - 1);
  } else {
    write_u32(view, ctx_off + VM_CTX_PC, jump_target);
  }
  return VmStatus.RUNNING;
}

// ============================================================================
// Column Decoding Handlers (@export_c)
// ============================================================================

/**
 * @export_c
 * Implements OP_COLUMN_INT and OP_COLUMN_FLOAT.
 */
export function vm_column_fixed_raw(
  view: DataView,
  ctx_off: u32,
  cursor_idx: u32,
  col_idx: u32,
  reg_idx: u32,
  is_float: i32,
): void {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  const row_offset: u32 = read_u32(view, cur_off + VM_CUR_ROW_OFFSET);
  const tbl_off: u32 = vm_resolve_table_off(view, ctx_off, cursor_idx);
  const null_bitmap_bytes: u32 = read_u16(view, tbl_off + 2);
  const null_bitmap_offset: u32 = row_offset + 3;
  const reg_off: u32 = vm_reg_off(ctx_off, reg_idx);

  if (vm_row_is_null(view, null_bitmap_offset, col_idx) !== 0) {
    vm_reg_set_null(view, reg_off);
    return;
  }

  const col_offset: u32 = vm_compute_fixed_col_offset(
    view,
    null_bitmap_offset,
    null_bitmap_bytes,
    tbl_off,
    col_idx,
  );
  if (is_float !== 0) {
    vm_reg_set_f64(view, reg_off, read_f64(view, col_offset));
  } else {
    const col_type: u8 = read_u8(view, tbl_off + 4 + col_idx);
    if (col_type === DataType.INT32) {
      vm_reg_set_i32(view, reg_off, read_i32(view, col_offset));
    } else if (col_type === DataType.INT64) {
      vm_reg_set_i64(view, reg_off, read_i64(view, col_offset));
    }
  }
}

/**
 * @export_c
 * Implements OP_COLUMN_UUID, OP_COLUMN_ULID, OP_COLUMN_TEXT, and OP_COLUMN_BLOB.
 */
export function vm_column_var_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  cursor_idx: u32,
  col_idx: u32,
  reg_idx: u32,
  is_blob: i32,
  instr_pc: u32,
): i32 {
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  const row_offset: u32 = read_u32(view, cur_off + VM_CUR_ROW_OFFSET);
  const tbl_off: u32 = vm_resolve_table_off(view, ctx_off, cursor_idx);
  const num_cols: u32 = read_u16(view, tbl_off + 0);
  const null_bitmap_bytes: u32 = read_u16(view, tbl_off + 2);
  const null_bitmap_offset: u32 = row_offset + 3;
  const reg_off: u32 = vm_reg_off(ctx_off, reg_idx);

  if (vm_row_is_null(view, null_bitmap_offset, col_idx) !== 0) {
    vm_reg_set_null(view, reg_off);
    return VmStatus.RUNNING;
  }

  if (is_blob === 0) {
    const col_type: u8 = read_u8(view, tbl_off + 4 + col_idx);
    if (col_type === DataType.UUID || col_type === DataType.ULID) {
      const col_offset: u32 = vm_compute_fixed_col_offset(
        view,
        null_bitmap_offset,
        null_bitmap_bytes,
        tbl_off,
        col_idx,
      );
      const out_len: u32 = col_type === DataType.UUID ? 36 : 26;
      const out_off: u32 = vm_scratch_alloc(view, ctx_off, arena_base, out_len);
      if (out_off === 0) {
        return vm_oom_status(view, ctx_off, instr_pc);
      }
      if (col_type === DataType.UUID) {
        vm_uuid_decode_view(view, col_offset, out_off);
      } else {
        vm_ulid_decode_view(view, col_offset, out_off);
      }
      vm_reg_set_slice(view, reg_off, col_type, out_off, out_len);
      return VmStatus.RUNNING;
    }
  }

  const target_type: u8 = is_blob !== 0 ? DataType.BLOB : DataType.TEXT;
  const row_len: u16 = read_u16(view, row_offset + 1);
  const var_table_offset: u32 = vm_compute_fixed_col_offset(
    view,
    null_bitmap_offset,
    null_bitmap_bytes,
    tbl_off,
    num_cols,
  );
  const var_idx: u32 = vm_compute_var_col_idx(view, tbl_off, col_idx);
  const entry_offset: u32 = var_table_offset + (var_idx << 2);
  if (row_len > MAX_ROW_SIZE || entry_offset + 4 > row_offset + row_len) {
    vm_reg_set_null(view, reg_off);
    return VmStatus.RUNNING;
  }

  const rel_offset: u16 = read_u16(view, entry_offset);
  const len: u16 = read_u16(view, entry_offset + 2);
  if ((len & OVERFLOW_LEN_FLAG) !== 0) {
    if (
      rel_offset + OVERFLOW_DESCRIPTOR_SIZE > row_len ||
      row_offset + rel_offset < entry_offset + 4
    ) {
      vm_reg_set_null(view, reg_off);
      return VmStatus.RUNNING;
    }
    const first_pid: u32 = read_u32(view, row_offset + rel_offset);
    const total_len: u32 = read_u32(view, row_offset + rel_offset + 4);
    if (total_len === 0 || first_pid <= 1) {
      vm_reg_set_slice(view, reg_off, target_type, 0, 0);
    } else {
      vm_reg_set_overflow(view, reg_off, target_type, first_pid, total_len);
    }
    return VmStatus.RUNNING;
  }

  if (
    rel_offset + len > row_len ||
    (len > 0 && row_offset + rel_offset < entry_offset + 4)
  ) {
    vm_reg_set_null(view, reg_off);
    return VmStatus.RUNNING;
  }

  vm_reg_set_slice(view, reg_off, target_type, row_offset + rel_offset, len);
  return VmStatus.RUNNING;
}

// ============================================================================
// Index Seek & Scan Handlers (@export_c)
// ============================================================================

/**
 * @export_c
 * Implements OP_INDEX_SEEK_EQ and OP_INDEX_SEEK_GE. Caller stores fallthrough PC
 * in VM_CTX_PC before calling and reloads it on VmStatus.RUNNING.
 */
export function vm_index_seek_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  page_to_slot_off: u32,
  page_to_slot_buckets: u32,
  index_cursor_idx: u32,
  data_cursor_idx: u32,
  reg_key: u32,
  key_type: u8,
  jump_miss: u32,
  is_eq: i32,
  instr_pc: u32,
): i32 {
  const key_reg_off: u32 = vm_reg_off(ctx_off, reg_key);
  const data_cur_off: u32 = vm_cursor_off(ctx_off, data_cursor_idx);
  if (read_u8(view, key_reg_off + VM_REG_IS_NULL) !== 0) {
    vm_cursor_save_scratch_mark(view, ctx_off, data_cur_off, data_cursor_idx);
    write_u32(view, ctx_off + VM_CTX_PC, jump_miss);
    return VmStatus.RUNNING;
  }

  const key_mat_status: i32 = vm_ensure_reg_materialized(
    view,
    ctx_off,
    key_reg_off,
    instr_pc,
  );
  if (key_mat_status !== VmStatus.RUNNING) {
    return key_mat_status;
  }

  const idx_cur_off: u32 = vm_cursor_off(ctx_off, index_cursor_idx);
  const root_pid: u32 = read_u32(view, idx_cur_off + VM_CUR_ROOT_PAGE_ID);
  let curr_page_id: u32 =
    root_pid !== 0 ? root_pid : read_u32(view, idx_cur_off + VM_CUR_PAGE_ID);
  let found: i32 = 0;
  let matched_rowid: i64 = 0n;
  let hops: u32 = 0;

  while (curr_page_id !== 0) {
    hops++;
    if (hops > 100000) {
      return vm_set_status(view, ctx_off, instr_pc, VmStatus.ERROR);
    }
    if (
      vm_ensure_resident(
        view,
        ctx_off,
        has_buffer_pool,
        page_to_slot_off,
        page_to_slot_buckets,
        idx_cur_off,
        curr_page_id,
        instr_pc,
      ) !== VmStatus.RUNNING
    ) {
      return VmStatus.PAGE_FAULT;
    }

    const page_offset: u32 = vm_resolve_page_offset(
      view,
      ctx_off,
      has_buffer_pool,
      curr_page_id,
    );
    const matched_slot: i32 = vm_index_seek_leaf(
      view,
      ctx_off,
      page_offset,
      key_type,
      key_reg_off,
      is_eq,
    );

    if (matched_slot >= 0) {
      found = 1;
      write_u32(view, idx_cur_off + VM_CUR_PAGE_ID, curr_page_id);
      write_i32(view, idx_cur_off + VM_CUR_CELL_IDX, matched_slot);
      matched_rowid = vm_index_read_rowid(view, page_offset, matched_slot);
      break;
    }

    curr_page_id = page_get_next_page_id(view, page_offset);
  }

  if (found === 0) {
    vm_cursor_save_scratch_mark(view, ctx_off, data_cur_off, data_cursor_idx);
    write_u32(view, ctx_off + VM_CTX_PC, jump_miss);
    return VmStatus.RUNNING;
  }

  if (
    vm_position_data_cursor(
      view,
      ctx_off,
      has_buffer_pool,
      page_to_slot_off,
      page_to_slot_buckets,
      data_cursor_idx,
      matched_rowid,
      instr_pc,
    ) !== VmStatus.RUNNING
  ) {
    return VmStatus.PAGE_FAULT;
  }

  vm_cursor_save_scratch_mark(view, ctx_off, data_cur_off, data_cursor_idx);
  return VmStatus.RUNNING;
}

/**
 * @export_c
 * Implements OP_INDEX_NEXT. Skips empty index leaf pages cleanly across page chains.
 * Caller stores fallthrough PC in VM_CTX_PC before calling and reloads it on VmStatus.RUNNING.
 */
export function vm_index_next_raw(
  view: DataView,
  ctx_off: u32,
  has_buffer_pool: u32,
  page_to_slot_off: u32,
  page_to_slot_buckets: u32,
  index_cursor_idx: u32,
  data_cursor_idx: u32,
  jump_eof: u32,
  instr_pc: u32,
): i32 {
  const data_cur_off: u32 = vm_cursor_off(ctx_off, data_cursor_idx);
  write_u32(
    view,
    ctx_off + VM_CTX_SCRATCH_ARENA_USED,
    read_u32(view, data_cur_off + VM_CUR_SCRATCH_MARK),
  );

  const idx_cur_off: u32 = vm_cursor_off(ctx_off, index_cursor_idx);
  let curr_page_id: u32 = read_u32(view, idx_cur_off + VM_CUR_PAGE_ID);
  let page_offset: u32 = vm_resolve_page_offset(
    view,
    ctx_off,
    has_buffer_pool,
    curr_page_id,
  );
  const cell_count: i32 = page_get_cell_count(view, page_offset);

  let next_cell_idx: i32 = read_i32(view, idx_cur_off + VM_CUR_CELL_IDX) + 1;
  if (next_cell_idx >= cell_count) {
    const prev_page_id: u32 = curr_page_id;
    curr_page_id = page_get_next_page_id(view, page_offset);
    if (curr_page_id === 0 || curr_page_id === prev_page_id) {
      write_u32(view, ctx_off + VM_CTX_PC, jump_eof);
      return VmStatus.RUNNING;
    }
    if (
      vm_ensure_resident(
        view,
        ctx_off,
        has_buffer_pool,
        page_to_slot_off,
        page_to_slot_buckets,
        idx_cur_off,
        curr_page_id,
        instr_pc,
      ) !== VmStatus.RUNNING
    ) {
      return VmStatus.PAGE_FAULT;
    }
    page_offset = vm_resolve_page_offset(
      view,
      ctx_off,
      has_buffer_pool,
      curr_page_id,
    );
    write_u32(view, idx_cur_off + VM_CUR_PAGE_ID, curr_page_id);
    write_i32(view, idx_cur_off + VM_CUR_CELL_IDX, -1);
    if (page_get_cell_count(view, page_offset) === 0) {
      write_u32(view, ctx_off + VM_CTX_PC, instr_pc);
      return VmStatus.RUNNING;
    }
    next_cell_idx = 0;
  }

  const matched_rowid: i64 = vm_index_read_rowid(
    view,
    page_offset,
    next_cell_idx,
  );
  if (
    vm_position_data_cursor(
      view,
      ctx_off,
      has_buffer_pool,
      page_to_slot_off,
      page_to_slot_buckets,
      data_cursor_idx,
      matched_rowid,
      instr_pc,
    ) !== VmStatus.RUNNING
  ) {
    return VmStatus.PAGE_FAULT;
  }

  write_u32(view, idx_cur_off + VM_CUR_PAGE_ID, curr_page_id);
  write_i32(view, idx_cur_off + VM_CUR_CELL_IDX, next_cell_idx);
  return VmStatus.RUNNING;
}
