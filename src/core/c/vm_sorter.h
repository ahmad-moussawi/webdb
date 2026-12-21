#ifndef WEBDB_VM_SORTER_H
#define WEBDB_VM_SORTER_H

#include "webdb_types.h"

WEBDB_EXPORT int32_t vm_sorter_open_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t sorter_id, uint32_t key_info_idx);
WEBDB_EXPORT int32_t vm_sorter_insert_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t sorter_id, uint32_t start_reg, uint32_t num_keys, uint32_t cursor_idx);
WEBDB_EXPORT int32_t vm_sorter_sort_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t sorter_id);
WEBDB_EXPORT int32_t vm_sorter_next_raw(uint32_t ctx_off, uint32_t sorter_id, uint32_t jump_target, uint32_t instr_pc);

#endif // WEBDB_VM_SORTER_H
