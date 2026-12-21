#ifndef WEBDB_VM_AGG_H
#define WEBDB_VM_AGG_H

#include "webdb_types.h"

WEBDB_EXPORT int32_t vm_agg_init_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t agg_id, uint32_t start_key_reg, uint32_t num_keys, uint32_t mode);
WEBDB_EXPORT int32_t vm_agg_step_raw(uint32_t ctx_off, uint32_t arena_base, uint32_t agg_id, uint32_t start_key_reg, uint32_t num_keys, uint32_t val_reg, uint32_t raw_func_id);
WEBDB_EXPORT int32_t vm_agg_next_raw(uint32_t ctx_off, uint32_t agg_id, uint32_t out_key_reg, uint32_t out_acc_reg, uint32_t jump_target);
WEBDB_EXPORT int32_t vm_agg_final_raw(uint32_t ctx_off, uint32_t sum_reg, uint32_t count_reg, uint32_t out_reg, uint32_t raw_func_id);

#endif // WEBDB_VM_AGG_H
