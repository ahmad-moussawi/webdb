/**
 * @c_include "vm_helpers.h"
 */

import { MAX_TOPK_HEAP_LIMIT } from "../../constants.ts";
import { VmStatus } from "../../types/index.ts";
import { u8, u32, i32 } from "../types.ts";
import {
  memcpy,
  read_u8,
  write_u8,
  read_u16,
  read_u32,
  write_u32,
  write_i32,
} from "../../shared/c_runtime.ts";
import {
  VM_CTX_PC,
  VM_CTX_STATUS,
  VM_CTX_ARENA_OFFSET,
  VM_CTX_MAX_QUERY_MEMORY,
  VM_REG_IS_NULL,
  VM_CUR_ROW_OFFSET,
  VM_CTX_KEY_INFOS_OFF,
  VM_KEY_INFO_SIZE,
  VM_KI_NUM_KEYS,
  VM_KI_HAS_LIMIT,
  VM_KI_LIMIT,
  VM_KI_OFFSET,
  VM_KI_DIRECTIONS,
  VM_KI_NULL_ORDERS,
  VM_CTX_SORTERS_OFF,
  VM_SORTER_SIZE,
  VM_SRT_IS_OPEN,
  VM_SRT_IS_SORTED,
  VM_SRT_KEY_INFO_IDX,
  VM_SRT_ENTRY_COUNT,
  VM_SRT_CAPACITY,
  VM_SRT_READ_IDX,
  VM_SRT_MAX_K,
  VM_SRT_PTRS_OFF,
  VM_SRT_SCRATCH_OFF,
  vm_reg_off,
  vm_cursor_off,
  vm_phys_alloc,
  vm_reg_clone_to_arena,
  vm_compare_reg_3vl,
  vm_emit_raw_row,
} from "./vm.helpers.c.ts";

// ============================================================================
// Internal Sorter Helpers (@internal_c)
// ============================================================================

/**
 * @internal_c
 */
function vm_compare_sorter_key_slots(
  view: DataView,
  keys_a_base: u32,
  keys_b_base: u32,
  ki_off: u32,
): i32 {
  const num_keys: u32 = read_u8(view, ki_off + VM_KI_NUM_KEYS);
  for (let k: u32 = 0; k < num_keys; k++) {
    const ka_off: u32 = keys_a_base + (k << 5);
    const kb_off: u32 = keys_b_base + (k << 5);
    const direction: u8 = read_u8(view, ki_off + VM_KI_DIRECTIONS + k);
    const null_order: u8 = read_u8(view, ki_off + VM_KI_NULL_ORDERS + k);

    const a_null: u8 = read_u8(view, ka_off + VM_REG_IS_NULL);
    const b_null: u8 = read_u8(view, kb_off + VM_REG_IS_NULL);

    if (a_null !== 0 && b_null !== 0) {
      continue;
    }
    if (a_null !== 0 || b_null !== 0) {
      if (null_order === 0) {
        return a_null !== 0 ? -1 : 1;
      }
      return a_null !== 0 ? 1 : -1;
    }

    const cmp: i32 = vm_compare_reg_3vl(view, ka_off, kb_off);
    if (cmp !== 0) {
      return direction === 1 ? -cmp : cmp;
    }
  }
  return 0;
}

/**
 * @internal_c
 */
function vm_sorter_heap_sift_down(
  view: DataView,
  ptrs_off: u32,
  index: u32,
  length: u32,
  ki_off: u32,
): void {
  let curr: u32 = index;
  while (true) {
    let largest: u32 = curr;
    const left: u32 = 2 * curr + 1;
    const right: u32 = 2 * curr + 2;

    if (left < length) {
      const left_entry: u32 = read_u32(view, ptrs_off + (left << 2));
      const largest_entry: u32 = read_u32(view, ptrs_off + (largest << 2));
      if (
        vm_compare_sorter_key_slots(
          view,
          left_entry + 16,
          largest_entry + 16,
          ki_off,
        ) > 0
      ) {
        largest = left;
      }
    }

    if (right < length) {
      const right_entry: u32 = read_u32(view, ptrs_off + (right << 2));
      const largest_entry: u32 = read_u32(view, ptrs_off + (largest << 2));
      if (
        vm_compare_sorter_key_slots(
          view,
          right_entry + 16,
          largest_entry + 16,
          ki_off,
        ) > 0
      ) {
        largest = right;
      }
    }

    if (largest !== curr) {
      const tmp: u32 = read_u32(view, ptrs_off + (curr << 2));
      write_u32(
        view,
        ptrs_off + (curr << 2),
        read_u32(view, ptrs_off + (largest << 2)),
      );
      write_u32(view, ptrs_off + (largest << 2), tmp);
      curr = largest;
    } else {
      break;
    }
  }
}

// ============================================================================
// Flat Arena Sorter Operations (@export_c)
// ============================================================================

/**
 * @export_c
 */
export function vm_sorter_open_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  sorter_id: u32,
  key_info_idx: u32,
): i32 {
  const srt_off: u32 =
    ctx_off + VM_CTX_SORTERS_OFF + sorter_id * VM_SORTER_SIZE;
  const ki_off: u32 =
    ctx_off + VM_CTX_KEY_INFOS_OFF + key_info_idx * VM_KEY_INFO_SIZE;

  const has_limit: u8 = read_u8(view, ki_off + VM_KI_HAS_LIMIT);
  const limit: u32 = read_u32(view, ki_off + VM_KI_LIMIT);
  const offset: u32 = read_u32(view, ki_off + VM_KI_OFFSET);

  let requested_k: u32 = 0;
  if (has_limit !== 0 && limit > 0) {
    requested_k = offset + limit;
  }
  const max_k: u32 =
    requested_k > 0 && requested_k <= MAX_TOPK_HEAP_LIMIT ? requested_k : 0;

  const init_cap: u32 = max_k > 0 ? max_k : 256;
  const ptrs_off: u32 = vm_phys_alloc(view, ctx_off, arena_base, init_cap * 4);
  if (ptrs_off === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
    return VmStatus.ARENA_EXHAUSTED;
  }

  write_u8(view, srt_off + VM_SRT_IS_OPEN, 1);
  write_u8(view, srt_off + VM_SRT_IS_SORTED, 0);
  write_u8(view, srt_off + VM_SRT_KEY_INFO_IDX, key_info_idx as u8);
  write_u32(view, srt_off + VM_SRT_ENTRY_COUNT, 0);
  write_u32(view, srt_off + VM_SRT_CAPACITY, init_cap);
  write_u32(view, srt_off + VM_SRT_READ_IDX, 0);
  write_u32(view, srt_off + VM_SRT_MAX_K, max_k);
  write_u32(view, srt_off + VM_SRT_PTRS_OFF, ptrs_off);
  write_u32(view, srt_off + VM_SRT_SCRATCH_OFF, 0);
  return VmStatus.RUNNING;
}

/**
 * @export_c
 */
export function vm_sorter_insert_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  sorter_id: u32,
  start_reg: u32,
  num_keys: u32,
  cursor_idx: u32,
): i32 {
  const srt_off: u32 =
    ctx_off + VM_CTX_SORTERS_OFF + sorter_id * VM_SORTER_SIZE;
  if (read_u8(view, srt_off + VM_SRT_IS_OPEN) === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
    return VmStatus.INVALID_BYTECODE;
  }

  const key_info_idx: u32 = read_u8(view, srt_off + VM_SRT_KEY_INFO_IDX);
  const ki_off: u32 =
    ctx_off + VM_CTX_KEY_INFOS_OFF + key_info_idx * VM_KEY_INFO_SIZE;
  const entry_count: u32 = read_u32(view, srt_off + VM_SRT_ENTRY_COUNT);
  const max_k: u32 = read_u32(view, srt_off + VM_SRT_MAX_K);
  let ptrs_off: u32 = read_u32(view, srt_off + VM_SRT_PTRS_OFF);

  const cand_keys_base: u32 = vm_reg_off(ctx_off, start_reg);

  // Fast-path Top-K heap rejection
  if (max_k > 0 && entry_count >= max_k) {
    const root_entry: u32 = read_u32(view, ptrs_off);
    const cmp: i32 = vm_compare_sorter_key_slots(
      view,
      cand_keys_base,
      root_entry + 16,
      ki_off,
    );
    if (cmp >= 0) {
      return VmStatus.RUNNING;
    }

    const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
    const row_offset: u32 = read_u32(view, cur_off + VM_CUR_ROW_OFFSET);
    const row_len: u32 = read_u16(view, row_offset + 1);
    const old_row_len: u32 = read_u32(view, root_entry + 4);

    const arena_off: u32 = read_u32(view, ctx_off + VM_CTX_ARENA_OFFSET);
    const max_mem: u32 = read_u32(view, ctx_off + VM_CTX_MAX_QUERY_MEMORY);
    if (row_len > old_row_len) {
      const diff: u32 = row_len - old_row_len;
      if (arena_off + diff > max_mem) {
        write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
        return VmStatus.ARENA_EXHAUSTED;
      }
      write_u32(view, ctx_off + VM_CTX_ARENA_OFFSET, arena_off + diff);
    } else {
      const diff: u32 = old_row_len - row_len;
      write_u32(
        view,
        ctx_off + VM_CTX_ARENA_OFFSET,
        arena_off >= diff ? arena_off - diff : 0,
      );
    }

    const new_entry_bytes: u32 = 16 + (num_keys << 5) + row_len;
    const new_entry_off: u32 = vm_phys_alloc(
      view,
      ctx_off,
      arena_base,
      new_entry_bytes,
    );
    if (new_entry_off === 0) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }

    const row_dst_off: u32 = new_entry_off + 16 + (num_keys << 5);
    write_u32(view, new_entry_off + 0, num_keys);
    write_u32(view, new_entry_off + 4, row_len);
    write_u32(view, new_entry_off + 8, row_dst_off);
    write_u32(view, new_entry_off + 12, 0);

    for (let k: u32 = 0; k < num_keys; k++) {
      if (
        vm_reg_clone_to_arena(
          view,
          ctx_off,
          arena_base,
          new_entry_off + 16 + (k << 5),
          vm_reg_off(ctx_off, start_reg + k),
        ) < 0
      ) {
        write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
        return VmStatus.ARENA_EXHAUSTED;
      }
    }
    memcpy(view, row_dst_off, view, row_offset, row_len);

    write_u32(view, ptrs_off, new_entry_off);
    vm_sorter_heap_sift_down(view, ptrs_off, 0, max_k, ki_off);
    return VmStatus.RUNNING;
  }

  // Regular insertion
  const cur_off: u32 = vm_cursor_off(ctx_off, cursor_idx);
  const row_offset: u32 = read_u32(view, cur_off + VM_CUR_ROW_OFFSET);
  const row_len: u32 = read_u16(view, row_offset + 1);

  const logical_entry_size: u32 = 16 + 16 * num_keys + row_len;
  const arena_off: u32 = read_u32(view, ctx_off + VM_CTX_ARENA_OFFSET);
  const max_mem: u32 = read_u32(view, ctx_off + VM_CTX_MAX_QUERY_MEMORY);
  if (arena_off + logical_entry_size > max_mem) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
    return VmStatus.ARENA_EXHAUSTED;
  }
  write_u32(
    view,
    ctx_off + VM_CTX_ARENA_OFFSET,
    arena_off + logical_entry_size,
  );

  let capacity: u32 = read_u32(view, srt_off + VM_SRT_CAPACITY);
  if (entry_count >= capacity) {
    const new_cap: u32 = capacity * 2;
    const new_ptrs: u32 = vm_phys_alloc(view, ctx_off, arena_base, new_cap * 4);
    if (new_ptrs === 0) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }
    memcpy(view, new_ptrs, view, ptrs_off, entry_count * 4);
    ptrs_off = new_ptrs;
    capacity = new_cap;
    write_u32(view, srt_off + VM_SRT_CAPACITY, capacity);
    write_u32(view, srt_off + VM_SRT_PTRS_OFF, ptrs_off);
  }

  const phys_entry_bytes: u32 = 16 + (num_keys << 5) + row_len;
  const entry_off: u32 = vm_phys_alloc(
    view,
    ctx_off,
    arena_base,
    phys_entry_bytes,
  );
  if (entry_off === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
    return VmStatus.ARENA_EXHAUSTED;
  }

  const row_dst_off: u32 = entry_off + 16 + (num_keys << 5);
  write_u32(view, entry_off + 0, num_keys);
  write_u32(view, entry_off + 4, row_len);
  write_u32(view, entry_off + 8, row_dst_off);
  write_u32(view, entry_off + 12, 0);

  for (let k: u32 = 0; k < num_keys; k++) {
    if (
      vm_reg_clone_to_arena(
        view,
        ctx_off,
        arena_base,
        entry_off + 16 + (k << 5),
        vm_reg_off(ctx_off, start_reg + k),
      ) < 0
    ) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }
  }
  memcpy(view, row_dst_off, view, row_offset, row_len);

  write_u32(view, ptrs_off + (entry_count << 2), entry_off);
  const new_count: u32 = entry_count + 1;
  write_u32(view, srt_off + VM_SRT_ENTRY_COUNT, new_count);

  if (max_k > 0 && new_count === max_k) {
    for (let h: i32 = ((max_k >> 1) as i32) - 1; h >= 0; h--) {
      vm_sorter_heap_sift_down(view, ptrs_off, h as u32, max_k, ki_off);
    }
  }

  return VmStatus.RUNNING;
}

/**
 * @export_c
 * Bottom-up stable merge sort over the u32 entry pointer array in the arena.
 */
export function vm_sorter_sort_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  sorter_id: u32,
): i32 {
  const srt_off: u32 =
    ctx_off + VM_CTX_SORTERS_OFF + sorter_id * VM_SORTER_SIZE;
  if (read_u8(view, srt_off + VM_SRT_IS_OPEN) === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
    return VmStatus.INVALID_BYTECODE;
  }

  const n: u32 = read_u32(view, srt_off + VM_SRT_ENTRY_COUNT);
  const key_info_idx: u32 = read_u8(view, srt_off + VM_SRT_KEY_INFO_IDX);
  const ki_off: u32 =
    ctx_off + VM_CTX_KEY_INFOS_OFF + key_info_idx * VM_KEY_INFO_SIZE;
  const offset: u32 = read_u32(view, ki_off + VM_KI_OFFSET);

  if (n > 1) {
    const ptrs_off: u32 = read_u32(view, srt_off + VM_SRT_PTRS_OFF);
    const scratch_off: u32 = vm_phys_alloc(view, ctx_off, arena_base, n * 4);
    if (scratch_off === 0) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }

    for (let width: u32 = 1; width < n; width = width << 1) {
      for (let i: u32 = 0; i < n; i += width << 1) {
        const left: u32 = i;
        const mid: u32 = i + width < n ? i + width : n;
        const right: u32 = i + (width << 1) < n ? i + (width << 1) : n;

        let l: u32 = left;
        let r: u32 = mid;
        for (let k: u32 = left; k < right; k++) {
          if (l < mid && r < right) {
            const entry_l: u32 = read_u32(view, ptrs_off + (l << 2));
            const entry_r: u32 = read_u32(view, ptrs_off + (r << 2));
            const cmp: i32 = vm_compare_sorter_key_slots(
              view,
              entry_l + 16,
              entry_r + 16,
              ki_off,
            );
            if (cmp <= 0) {
              write_u32(view, scratch_off + (k << 2), entry_l);
              l++;
            } else {
              write_u32(view, scratch_off + (k << 2), entry_r);
              r++;
            }
          } else if (l < mid) {
            write_u32(
              view,
              scratch_off + (k << 2),
              read_u32(view, ptrs_off + (l << 2)),
            );
            l++;
          } else {
            write_u32(
              view,
              scratch_off + (k << 2),
              read_u32(view, ptrs_off + (r << 2)),
            );
            r++;
          }
        }
      }
      memcpy(view, ptrs_off, view, scratch_off, n * 4);
    }
  }

  write_u32(view, srt_off + VM_SRT_READ_IDX, offset);
  write_u8(view, srt_off + VM_SRT_IS_SORTED, 1);
  return VmStatus.RUNNING;
}

/**
 * @export_c
 */
export function vm_sorter_next_raw(
  view: DataView,
  ctx_off: u32,
  sorter_id: u32,
  jump_target: u32,
  instr_pc: u32,
): i32 {
  const srt_off: u32 =
    ctx_off + VM_CTX_SORTERS_OFF + sorter_id * VM_SORTER_SIZE;
  if (read_u8(view, srt_off + VM_SRT_IS_OPEN) === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
    return VmStatus.INVALID_BYTECODE;
  }

  const entry_count: u32 = read_u32(view, srt_off + VM_SRT_ENTRY_COUNT);
  const read_idx: u32 = read_u32(view, srt_off + VM_SRT_READ_IDX);
  const key_info_idx: u32 = read_u8(view, srt_off + VM_SRT_KEY_INFO_IDX);
  const ki_off: u32 =
    ctx_off + VM_CTX_KEY_INFOS_OFF + key_info_idx * VM_KEY_INFO_SIZE;

  const has_limit: u8 = read_u8(view, ki_off + VM_KI_HAS_LIMIT);
  const limit: u32 = read_u32(view, ki_off + VM_KI_LIMIT);
  const offset: u32 = read_u32(view, ki_off + VM_KI_OFFSET);

  let max_read: u32 = entry_count;
  if (has_limit !== 0) {
    const bound: u32 = offset + limit;
    if (bound < max_read) {
      max_read = bound;
    }
  }

  if (read_idx >= max_read) {
    return VmStatus.RUNNING;
  }

  const ptrs_off: u32 = read_u32(view, srt_off + VM_SRT_PTRS_OFF);
  const entry_off: u32 = read_u32(view, ptrs_off + (read_idx << 2));
  const row_len: u32 = read_u32(view, entry_off + 4);
  const row_data_off: u32 = read_u32(view, entry_off + 8);

  const emit_status: i32 = vm_emit_raw_row(
    view,
    ctx_off,
    row_data_off,
    row_len,
    instr_pc,
  );
  if (emit_status !== VmStatus.RUNNING) {
    return emit_status;
  }

  write_u32(view, srt_off + VM_SRT_READ_IDX, read_idx + 1);
  write_u32(view, ctx_off + VM_CTX_PC, jump_target);
  return VmStatus.RUNNING;
}
