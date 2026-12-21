/**
 * @c_include "vm_helpers.h"
 */

import { VmStatus, DataType } from "../../types/index.ts";
import { u8, u32, i32, f64 } from "../types.ts";
import {
  memset,
  read_u8,
  write_u8,
  read_u32,
  write_u32,
  read_i32,
  write_i32,
  read_f64,
  write_f64,
} from "../../shared/c_runtime.ts";
import {
  VM_CTX_PC,
  VM_CTX_STATUS,
  VM_CTX_ARENA_OFFSET,
  VM_CTX_MAX_QUERY_MEMORY,
  VM_CTX_CURRENT_BUCKET_OFF,
  VM_REG_IS_NULL,
  VM_REG_TYPE,
  VM_REG_I32,
  VM_REG_F64,
  VM_REG_DATA_OFF,
  VM_REG_DATA_LEN,
  VM_CTX_AGGS_OFF,
  VM_AGG_SIZE,
  VM_AGG_IS_OPEN,
  VM_AGG_MODE,
  VM_AGG_START_KEY_REG,
  VM_AGG_NUM_KEYS,
  VM_AGG_CAPACITY,
  VM_AGG_OCCUPIED,
  VM_AGG_READ_IDX,
  VM_AGG_BUCKETS_OFF,
  VM_AGG_CURR_BUCKET_OFF,
  vm_reg_off,
  vm_phys_alloc,
  vm_reg_set_null,
  vm_reg_set_i32,
  vm_reg_set_f64,
  vm_reg_copy,
  vm_reg_clone_to_arena,
  vm_compare_reg_3vl,
} from "./vm.helpers.c.ts";

// ============================================================================
// Internal Hash Aggregator Helpers (@internal_c)
// ============================================================================

/**
 * @internal_c
 */
function vm_hash_group_keys(
  view: DataView,
  keys_base_off: u32,
  num_keys: u32,
): u32 {
  let hash: u32 = 0x811c9dc5;
  for (let k: u32 = 0; k < num_keys; k++) {
    const r_off: u32 = keys_base_off + (k << 5);
    const is_null: u8 = read_u8(view, r_off + VM_REG_IS_NULL);
    if (is_null !== 0) {
      hash ^= 0xff;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    } else {
      const r_type: u8 = read_u8(view, r_off + VM_REG_TYPE);
      if (
        r_type === DataType.INT32 ||
        r_type === DataType.INT64 ||
        r_type === DataType.FLOAT64
      ) {
        for (let b: u32 = 0; b < 8; b++) {
          hash ^= read_u8(view, r_off + VM_REG_F64 + b);
          hash = Math.imul(hash, 0x01000193) >>> 0;
        }
      } else {
        const d_off: u32 = read_u32(view, r_off + VM_REG_DATA_OFF);
        const d_len: u32 = read_u32(view, r_off + VM_REG_DATA_LEN);
        for (let b: u32 = 0; b < d_len; b++) {
          hash ^= read_u8(view, d_off + b);
          hash = Math.imul(hash, 0x01000193) >>> 0;
        }
      }
    }
  }
  hash = hash >>> 0;
  return hash === 0 ? 1 : hash;
}

/**
 * @internal_c
 */
function vm_group_key_slots_match(
  view: DataView,
  keys_a_base: u32,
  keys_b_base: u32,
  num_keys: u32,
): i32 {
  for (let k: u32 = 0; k < num_keys; k++) {
    const ka_off: u32 = keys_a_base + (k << 5);
    const kb_off: u32 = keys_b_base + (k << 5);
    const a_null: u8 = read_u8(view, ka_off + VM_REG_IS_NULL);
    const b_null: u8 = read_u8(view, kb_off + VM_REG_IS_NULL);
    if (a_null !== 0 && b_null !== 0) {
      continue;
    }
    if (a_null !== 0 || b_null !== 0) {
      return 0;
    }
    if (vm_compare_reg_3vl(view, ka_off, kb_off) !== 0) {
      return 0;
    }
  }
  return 1;
}

/**
 * @internal_c
 * Allocates a 1320-byte group bucket in the physical arena:
 * +0: hash (u32), +4: num_keys (u32), +8: count (u32), +12: has_val (u32),
 * +16: sum (f64), +24: min_val (f64), +32: max_val (f64),
 * +40..295: keys[8] (8 * 32B),
 * +296..1319: slots[32] (32 * 32B).
 */
function vm_alloc_agg_bucket(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  hash: u32,
  num_keys: u32,
  src_keys_base: u32,
): u32 {
  if (num_keys > 8) return 0;
  const bucket_off: u32 = vm_phys_alloc(view, ctx_off, arena_base, 1320);
  if (bucket_off === 0) return 0;

  memset(view, bucket_off, 0, 1320);
  write_u32(view, bucket_off + 0, hash);
  write_u32(view, bucket_off + 4, num_keys);

  for (let k: u32 = 0; k < num_keys; k++) {
    if (
      vm_reg_clone_to_arena(
        view,
        ctx_off,
        arena_base,
        bucket_off + 40 + (k << 5),
        src_keys_base + (k << 5),
      ) < 0
    ) {
      return 0;
    }
  }
  return bucket_off;
}

// ============================================================================
// Flat Arena Hash Aggregator Operations (@export_c)
// ============================================================================

/**
 * @export_c
 */
export function vm_agg_init_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  agg_id: u32,
  start_key_reg: u32,
  num_keys: u32,
  mode: u32,
): i32 {
  const agg_off: u32 = ctx_off + VM_CTX_AGGS_OFF + agg_id * VM_AGG_SIZE;
  write_u32(view, ctx_off + VM_CTX_CURRENT_BUCKET_OFF, 0);

  if (mode === 0) {
    const initial_capacity: u32 = 1024;
    const alloc_size: u32 = initial_capacity * 40;
    const arena_off: u32 = read_u32(view, ctx_off + VM_CTX_ARENA_OFFSET);
    const max_mem: u32 = read_u32(view, ctx_off + VM_CTX_MAX_QUERY_MEMORY);
    if (arena_off + alloc_size > max_mem) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }
    write_u32(view, ctx_off + VM_CTX_ARENA_OFFSET, arena_off + alloc_size);

    const buckets_off: u32 = vm_phys_alloc(
      view,
      ctx_off,
      arena_base,
      initial_capacity * 4,
    );
    if (buckets_off === 0) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }
    memset(view, buckets_off, 0, initial_capacity * 4);

    let occupied: u32 = 0;
    if (num_keys === 0) {
      const h: u32 = 0x811c9dc5;
      const slot: u32 = h % initial_capacity;
      const b_off: u32 = vm_alloc_agg_bucket(
        view,
        ctx_off,
        arena_base,
        h,
        0,
        0,
      );
      if (b_off === 0) {
        write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
        return VmStatus.ARENA_EXHAUSTED;
      }
      write_u32(view, buckets_off + (slot << 2), b_off);
      occupied = 1;
    }

    write_u8(view, agg_off + VM_AGG_IS_OPEN, 1);
    write_u8(view, agg_off + VM_AGG_MODE, 0);
    write_u8(view, agg_off + VM_AGG_START_KEY_REG, start_key_reg as u8);
    write_u8(view, agg_off + VM_AGG_NUM_KEYS, num_keys as u8);
    write_u32(view, agg_off + VM_AGG_CAPACITY, initial_capacity);
    write_u32(view, agg_off + VM_AGG_OCCUPIED, occupied);
    write_u32(view, agg_off + VM_AGG_READ_IDX, 0);
    write_u32(view, agg_off + VM_AGG_BUCKETS_OFF, buckets_off);
    write_u32(view, agg_off + VM_AGG_CURR_BUCKET_OFF, 0);
  } else {
    write_u8(view, agg_off + VM_AGG_IS_OPEN, 1);
    write_u8(view, agg_off + VM_AGG_MODE, 1);
    write_u8(view, agg_off + VM_AGG_START_KEY_REG, start_key_reg as u8);
    write_u8(view, agg_off + VM_AGG_NUM_KEYS, num_keys as u8);
    write_u32(view, agg_off + VM_AGG_CAPACITY, 1);
    write_u32(view, agg_off + VM_AGG_OCCUPIED, 0);
    write_u32(view, agg_off + VM_AGG_READ_IDX, 0);
    write_u32(view, agg_off + VM_AGG_BUCKETS_OFF, 0);
    write_u32(view, agg_off + VM_AGG_CURR_BUCKET_OFF, 0);
  }
  return VmStatus.RUNNING;
}

/**
 * @export_c
 */
export function vm_agg_step_raw(
  view: DataView,
  ctx_off: u32,
  arena_base: u32,
  agg_id: u32,
  start_key_reg: u32,
  num_keys: u32,
  val_reg: u32,
  raw_func_id: u32,
): i32 {
  const agg_off: u32 = ctx_off + VM_CTX_AGGS_OFF + agg_id * VM_AGG_SIZE;
  if (read_u8(view, agg_off + VM_AGG_IS_OPEN) === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
    return VmStatus.INVALID_BYTECODE;
  }

  const func_id: u32 = raw_func_id & 0x07;
  const slot_idx: u32 = raw_func_id >> 3;
  const mode: u8 = read_u8(view, agg_off + VM_AGG_MODE);

  if (mode === 0) {
    const capacity: u32 = read_u32(view, agg_off + VM_AGG_CAPACITY);
    let occupied: u32 = read_u32(view, agg_off + VM_AGG_OCCUPIED);
    const buckets_off: u32 = read_u32(view, agg_off + VM_AGG_BUCKETS_OFF);

    const keys_base: u32 = vm_reg_off(ctx_off, start_key_reg);
    const hash: u32 = vm_hash_group_keys(view, keys_base, num_keys);
    const start_slot: u32 = hash % capacity;
    let target_bucket: u32 = 0;

    for (let probe: u32 = 0; probe < capacity; probe++) {
      const idx: u32 = (start_slot + probe) % capacity;
      const b_off: u32 = read_u32(view, buckets_off + (idx << 2));
      if (b_off === 0) {
        const new_b: u32 = vm_alloc_agg_bucket(
          view,
          ctx_off,
          arena_base,
          hash,
          num_keys,
          keys_base,
        );
        if (new_b === 0) {
          write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
          return VmStatus.ARENA_EXHAUSTED;
        }
        write_u32(view, buckets_off + (idx << 2), new_b);
        occupied++;
        write_u32(view, agg_off + VM_AGG_OCCUPIED, occupied);
        target_bucket = new_b;
        break;
      } else if (
        read_u32(view, b_off + 0) === hash &&
        vm_group_key_slots_match(view, b_off + 40, keys_base, num_keys) !== 0
      ) {
        target_bucket = b_off;
        break;
      }
    }

    if (target_bucket === 0) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
      return VmStatus.ARENA_EXHAUSTED;
    }

    if (slot_idx >= 32) {
      write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
      return VmStatus.INVALID_BYTECODE;
    }
    const agg_slot_off: u32 = target_bucket + 296 + (slot_idx << 5);
    const val_is_non_null: i32 =
      val_reg !== 255 &&
      read_u8(view, vm_reg_off(ctx_off, val_reg) + VM_REG_IS_NULL) === 0
        ? 1
        : 0;

    if (func_id === 0) {
      if (val_reg === 255 || val_is_non_null !== 0) {
        write_u32(view, agg_slot_off + 0, read_u32(view, agg_slot_off + 0) + 1);
        write_u32(
          view,
          target_bucket + 8,
          read_u32(view, target_bucket + 8) + 1,
        );
      }
    } else if (func_id === 1 || func_id === 2) {
      if (val_is_non_null !== 0) {
        const num: f64 = read_f64(
          view,
          vm_reg_off(ctx_off, val_reg) + VM_REG_F64,
        );
        write_f64(
          view,
          agg_slot_off + 8,
          read_f64(view, agg_slot_off + 8) + num,
        );
        write_u32(view, agg_slot_off + 0, read_u32(view, agg_slot_off + 0) + 1);
        write_u32(view, agg_slot_off + 4, 1);

        write_f64(
          view,
          target_bucket + 16,
          read_f64(view, target_bucket + 16) + num,
        );
        write_u32(view, target_bucket + 12, 1);
      }
    } else if (func_id === 3) {
      if (val_is_non_null !== 0) {
        const num: f64 = read_f64(
          view,
          vm_reg_off(ctx_off, val_reg) + VM_REG_F64,
        );
        if (
          read_u32(view, agg_slot_off + 4) === 0 ||
          num < read_f64(view, agg_slot_off + 16)
        ) {
          write_f64(view, agg_slot_off + 16, num);
        }
        write_u32(view, agg_slot_off + 0, read_u32(view, agg_slot_off + 0) + 1);
        write_u32(view, agg_slot_off + 4, 1);

        if (
          read_u32(view, target_bucket + 12) === 0 ||
          num < read_f64(view, target_bucket + 24)
        ) {
          write_f64(view, target_bucket + 24, num);
        }
        write_u32(view, target_bucket + 12, 1);
      }
    } else if (func_id === 4) {
      if (val_is_non_null !== 0) {
        const num: f64 = read_f64(
          view,
          vm_reg_off(ctx_off, val_reg) + VM_REG_F64,
        );
        if (
          read_u32(view, agg_slot_off + 4) === 0 ||
          num > read_f64(view, agg_slot_off + 24)
        ) {
          write_f64(view, agg_slot_off + 24, num);
        }
        write_u32(view, agg_slot_off + 0, read_u32(view, agg_slot_off + 0) + 1);
        write_u32(view, agg_slot_off + 4, 1);

        if (
          read_u32(view, target_bucket + 12) === 0 ||
          num > read_f64(view, target_bucket + 32)
        ) {
          write_f64(view, target_bucket + 32, num);
        }
        write_u32(view, target_bucket + 12, 1);
      }
    }

    // Dynamic Doubling at 70% Load Factor (occupied * 10 > capacity * 7)
    if (occupied * 10 > capacity * 7) {
      const new_capacity: u32 = capacity * 2;
      const add_size: u32 = new_capacity * 40;
      const arena_off: u32 = read_u32(view, ctx_off + VM_CTX_ARENA_OFFSET);
      const max_mem: u32 = read_u32(view, ctx_off + VM_CTX_MAX_QUERY_MEMORY);
      if (arena_off + add_size > max_mem) {
        write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
        return VmStatus.ARENA_EXHAUSTED;
      }
      write_u32(view, ctx_off + VM_CTX_ARENA_OFFSET, arena_off + add_size);

      const new_buckets_off: u32 = vm_phys_alloc(
        view,
        ctx_off,
        arena_base,
        new_capacity * 4,
      );
      if (new_buckets_off === 0) {
        write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.ARENA_EXHAUSTED);
        return VmStatus.ARENA_EXHAUSTED;
      }
      memset(view, new_buckets_off, 0, new_capacity * 4);

      for (let b_idx: u32 = 0; b_idx < capacity; b_idx++) {
        const old_b: u32 = read_u32(view, buckets_off + (b_idx << 2));
        if (old_b !== 0) {
          const bh: u32 = read_u32(view, old_b + 0);
          const s: u32 = bh % new_capacity;
          for (let p: u32 = 0; p < new_capacity; p++) {
            const pos: u32 = (s + p) % new_capacity;
            if (read_u32(view, new_buckets_off + (pos << 2)) === 0) {
              write_u32(view, new_buckets_off + (pos << 2), old_b);
              break;
            }
          }
        }
      }

      write_u32(view, agg_off + VM_AGG_CAPACITY, new_capacity);
      write_u32(view, agg_off + VM_AGG_BUCKETS_OFF, new_buckets_off);
    }
  }

  return VmStatus.RUNNING;
}

/**
 * @export_c
 */
export function vm_agg_next_raw(
  view: DataView,
  ctx_off: u32,
  agg_id: u32,
  out_key_reg: u32,
  out_acc_reg: u32,
  jump_target: u32,
): i32 {
  const agg_off: u32 = ctx_off + VM_CTX_AGGS_OFF + agg_id * VM_AGG_SIZE;
  if (read_u8(view, agg_off + VM_AGG_IS_OPEN) === 0) {
    write_i32(view, ctx_off + VM_CTX_STATUS, VmStatus.INVALID_BYTECODE);
    return VmStatus.INVALID_BYTECODE;
  }

  const capacity: u32 = read_u32(view, agg_off + VM_AGG_CAPACITY);
  const buckets_off: u32 = read_u32(view, agg_off + VM_AGG_BUCKETS_OFF);
  let read_idx: u32 = read_u32(view, agg_off + VM_AGG_READ_IDX);

  while (
    read_idx < capacity &&
    read_u32(view, buckets_off + (read_idx << 2)) === 0
  ) {
    read_idx++;
  }

  if (read_idx >= capacity) {
    write_u32(view, agg_off + VM_AGG_READ_IDX, read_idx);
    write_u32(view, agg_off + VM_AGG_CURR_BUCKET_OFF, 0);
    write_u32(view, ctx_off + VM_CTX_CURRENT_BUCKET_OFF, 0);
    return VmStatus.RUNNING;
  }

  const bucket_off: u32 = read_u32(view, buckets_off + (read_idx << 2));
  read_idx++;
  write_u32(view, agg_off + VM_AGG_READ_IDX, read_idx);
  write_u32(view, agg_off + VM_AGG_CURR_BUCKET_OFF, bucket_off);
  write_u32(view, ctx_off + VM_CTX_CURRENT_BUCKET_OFF, bucket_off);

  const num_keys: u32 = read_u32(view, bucket_off + 4);
  for (let k: u32 = 0; k < num_keys; k++) {
    vm_reg_copy(
      view,
      vm_reg_off(ctx_off, out_key_reg + k),
      bucket_off + 40 + (k << 5),
    );
  }

  const b_count: i32 = read_u32(view, bucket_off + 8) as i32;
  const b_has_val: u32 = read_u32(view, bucket_off + 12);
  const b_sum: f64 = read_f64(view, bucket_off + 16);
  const b_min: f64 = read_f64(view, bucket_off + 24);
  const b_max: f64 = read_f64(view, bucket_off + 32);

  vm_reg_set_f64(view, vm_reg_off(ctx_off, out_acc_reg), b_sum);
  vm_reg_set_i32(view, vm_reg_off(ctx_off, out_acc_reg + 1), b_count);
  if (b_has_val !== 0) {
    vm_reg_set_f64(view, vm_reg_off(ctx_off, out_acc_reg + 2), b_min);
    vm_reg_set_f64(view, vm_reg_off(ctx_off, out_acc_reg + 3), b_max);
  } else {
    vm_reg_set_null(view, vm_reg_off(ctx_off, out_acc_reg + 2));
    vm_reg_set_null(view, vm_reg_off(ctx_off, out_acc_reg + 3));
  }

  write_u32(view, ctx_off + VM_CTX_PC, jump_target);
  return VmStatus.RUNNING;
}

/**
 * @export_c
 */
export function vm_agg_final_raw(
  view: DataView,
  ctx_off: u32,
  sum_reg: u32,
  count_reg: u32,
  out_reg: u32,
  raw_func_id: u32,
): i32 {
  const func_id: u32 = raw_func_id & 0x07;
  const slot_idx: u32 = raw_func_id >> 3;
  const out_reg_off: u32 = vm_reg_off(ctx_off, out_reg);

  const curr_bucket: u32 = read_u32(view, ctx_off + VM_CTX_CURRENT_BUCKET_OFF);
  if (curr_bucket !== 0) {
    const slot_off: u32 = curr_bucket + 296 + (slot_idx << 5);
    const s_count: i32 = read_u32(view, slot_off + 0) as i32;
    const s_has_val: u32 = read_u32(view, slot_off + 4);
    const s_sum: f64 = read_f64(view, slot_off + 8);
    const s_min: f64 = read_f64(view, slot_off + 16);
    const s_max: f64 = read_f64(view, slot_off + 24);

    if (func_id === 0) {
      vm_reg_set_i32(view, out_reg_off, s_count);
    } else if (func_id === 1) {
      if (s_has_val !== 0) vm_reg_set_f64(view, out_reg_off, s_sum);
      else vm_reg_set_null(view, out_reg_off);
    } else if (func_id === 2) {
      if (s_count > 0) vm_reg_set_f64(view, out_reg_off, s_sum / s_count);
      else vm_reg_set_null(view, out_reg_off);
    } else if (func_id === 3) {
      if (s_has_val !== 0) vm_reg_set_f64(view, out_reg_off, s_min);
      else vm_reg_set_null(view, out_reg_off);
    } else if (func_id === 4) {
      if (s_has_val !== 0) vm_reg_set_f64(view, out_reg_off, s_max);
      else vm_reg_set_null(view, out_reg_off);
    }
    return VmStatus.RUNNING;
  }

  const sum_reg_off: u32 = vm_reg_off(ctx_off, sum_reg);
  const count_reg_off: u32 = vm_reg_off(ctx_off, count_reg);
  const count_val: i32 =
    read_u8(view, count_reg_off + VM_REG_IS_NULL) !== 0
      ? 0
      : read_i32(view, count_reg_off + VM_REG_I32);

  if (func_id === 0) {
    vm_reg_set_i32(view, out_reg_off, count_val);
  } else if (func_id === 1) {
    if (count_val > 0) {
      vm_reg_set_f64(
        view,
        out_reg_off,
        read_f64(view, sum_reg_off + VM_REG_F64),
      );
    } else {
      vm_reg_set_null(view, out_reg_off);
    }
  } else if (func_id === 2) {
    if (count_val > 0) {
      vm_reg_set_f64(
        view,
        out_reg_off,
        read_f64(view, sum_reg_off + VM_REG_F64) / count_val,
      );
    } else {
      vm_reg_set_null(view, out_reg_off);
    }
  } else if (func_id === 3 || func_id === 4) {
    vm_reg_copy(view, out_reg_off, sum_reg_off);
  }

  return VmStatus.RUNNING;
}
