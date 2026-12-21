#ifndef WEBDB_VM_CURSOR_H
#define WEBDB_VM_CURSOR_H

#include "webdb_types.h"

WEBDB_EXPORT int32_t vm_cursor_rewind_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t page_to_slot_off, uint32_t page_to_slot_buckets, uint32_t cursor_idx, uint32_t jump_target, uint32_t instr_pc);
WEBDB_EXPORT int32_t vm_cursor_next_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t page_to_slot_off, uint32_t page_to_slot_buckets, uint32_t cursor_idx, uint32_t jump_target, uint32_t instr_pc);
WEBDB_EXPORT int32_t vm_cursor_last_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t cursor_idx, uint32_t jump_target);
WEBDB_EXPORT int32_t vm_cursor_prev_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t cursor_idx, uint32_t jump_target);
WEBDB_EXPORT void vm_column_fixed_raw(uint32_t ctx_off, uint32_t cursor_idx, uint32_t col_idx, uint32_t reg_idx, int32_t is_float);
WEBDB_EXPORT int32_t vm_column_var_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t cursor_idx, uint32_t col_idx, uint32_t reg_idx, int32_t is_blob, uint32_t instr_pc);
WEBDB_EXPORT int32_t vm_index_seek_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t page_to_slot_off, uint32_t page_to_slot_buckets, uint32_t index_cursor_idx, uint32_t data_cursor_idx, uint32_t reg_key, uint8_t key_type, uint32_t jump_miss, int32_t is_eq, uint32_t instr_pc);
WEBDB_EXPORT int32_t vm_index_next_raw(uint32_t ctx_off, uint32_t has_buffer_pool, uint32_t page_to_slot_off, uint32_t page_to_slot_buckets, uint32_t index_cursor_idx, uint32_t data_cursor_idx, uint32_t jump_eof, uint32_t instr_pc);

#endif // WEBDB_VM_CURSOR_H
