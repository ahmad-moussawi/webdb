import type { DbRow, DbValue, WebDB } from '@ahmadmoussawi/webdb';
import { InvalidModelConfigurationError } from './errors.js';
import {
  cloneAttributeValue,
  getInternalState,
  getModelMetadata,
  getRelationDescriptor,
  hydrateModelInstance,
  toComparableKey,
  toDbFilterValue,
} from './metadata.js';
import type {
  AnyRelationDescriptor,
  BelongsToManyDescriptor,
} from './relations.js';
import type { ModelConstructor, ModelLike, ModelsRegistry } from './types.js';

export const ORM_IN_CHUNK_SIZE = 5000;

export function chunkArray<T>(
  items: readonly T[],
  chunkSize: number = ORM_IN_CHUNK_SIZE,
): T[][] {
  if (items.length === 0) return [];
  if (items.length <= chunkSize) return [items.slice()];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export type EagerQueryFactory = (
  db: WebDB,
  ctor: ModelConstructor,
  models: ModelsRegistry | null,
) => any;

export function mergeWithSpec(
  target: Record<string, any>,
  incoming: Record<string, any>,
): Record<string, any> {
  const out: Record<string, any> = { ...target };
  for (const [k, v] of Object.entries(incoming)) {
    if (!v) continue;
    const prev = out[k];
    if (!prev || prev === true) {
      out[k] = v === true ? true : { ...v };
    } else if (v === true) {
      // Preserve richer existing spec (e.g. nested `with` / `where`)
      out[k] = prev;
    } else {
      out[k] = {
        ...prev,
        ...v,
        with:
          prev.with && v.with
            ? mergeWithSpec(prev.with, v.with)
            : (v.with ?? prev.with),
      };
    }
  }
  return out;
}

function applyRelationOptionToQuery(qb: any, option: any): any {
  if (!option || option === true) return qb;
  let current = qb;
  if (typeof option.where === 'function') {
    const res = option.where(current);
    if (res && typeof res.get === 'function') {
      current = res;
    }
  }
  if (option.orderBy && option.orderBy.column) {
    current.orderBy(option.orderBy.column, option.orderBy.direction ?? 'asc');
  }
  if (option.with) {
    current.with(option.with);
  }
  return current;
}

function compareSortValues(
  a: unknown,
  b: unknown,
  direction: 'asc' | 'desc',
): number {
  const dir = direction === 'desc' ? -1 : 1;
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  const va = a instanceof Date ? a.getTime() : a;
  const vb = b instanceof Date ? b.getTime() : b;
  if (va < vb) return -1 * dir;
  if (va > vb) return 1 * dir;
  return 0;
}

function cloneTargetWithPivot(
  targetCtor: ModelConstructor,
  source: ModelLike,
  pivotData: Record<string, any>,
): ModelLike {
  const meta = getModelMetadata(targetCtor);
  const srcState = getInternalState(source);
  const copy = hydrateModelInstance(
    targetCtor,
    {},
    srcState.db,
    srcState.models,
    srcState.exists,
    srcState.runtime,
  );
  for (const prop of meta.propNames) {
    (copy as any)[prop] = cloneAttributeValue((source as any)[prop]);
  }
  const copyState = getInternalState(copy);
  copyState.original = cloneAttributeValue(srcState.original);
  copyState.relations = cloneAttributeValue(srcState.relations);
  copyState.counts = { ...srcState.counts };
  Object.defineProperty(copy, 'pivot', {
    value: cloneAttributeValue(pivotData),
    writable: false,
    enumerable: true,
    configurable: true,
  });
  return copy;
}

function decodePivotRow(
  desc: BelongsToManyDescriptor<any, any>,
  pivotRow: DbRow,
): Record<string, any> {
  const out: Record<string, any> = {};
  if (!desc.pivotColumns) return out;
  for (const [prop, builder] of Object.entries(
    desc.pivotColumns as Record<string, any>,
  )) {
    const dbCol = builder.config.columnName ?? prop;
    out[prop] = builder.fromDb(pivotRow[dbCol]);
  }
  return out;
}

export async function eagerLoadRelations(
  db: WebDB,
  models: ModelsRegistry | null,
  parentCtor: ModelConstructor,
  parents: ModelLike[],
  withSpec: Record<string, any>,
  createQuery: EagerQueryFactory,
): Promise<void> {
  if (parents.length === 0) return;
  const entries = Object.entries(withSpec);
  if (entries.length === 0) return;

  const parentMeta = getModelMetadata(parentCtor);

  for (const [relName, option] of entries) {
    if (!option) continue;
    const desc = getRelationDescriptor<AnyRelationDescriptor>(parentCtor, relName);
    const targetCtor = desc.target();
    const targetMeta = getModelMetadata(targetCtor);

    if (desc.kind === 'hasOne' || desc.kind === 'hasMany') {
      const localKey = desc.localKey;
      const distinctRawKeys: any[] = [];
      const seenKeys = new Set<string>();
      for (const p of parents) {
        const val = (p as any)[localKey];
        if (val === null || val === undefined) continue;
        const k = toComparableKey(toDbFilterValue(parentMeta, localKey, val));
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          distinctRawKeys.push(val);
        }
      }

      if (distinctRawKeys.length === 0) {
        for (const p of parents) {
          getInternalState(p).relations[relName] =
            desc.kind === 'hasOne' ? null : [];
        }
        continue;
      }

      const allChildren: ModelLike[] = [];
      const chunks = chunkArray(distinctRawKeys);
      for (const chunk of chunks) {
        const baseQb = createQuery(db, targetCtor, models).whereIn(
          desc.foreignKey,
          chunk,
        );
        const configuredQb = applyRelationOptionToQuery(baseQb, option);
        const batch = await configuredQb.get();
        allChildren.push(...batch);
      }

      const grouped = new Map<string, ModelLike[]>();
      for (const child of allChildren) {
        const fkVal = (child as any)[desc.foreignKey];
        if (fkVal === null || fkVal === undefined) continue;
        const k = toComparableKey(
          toDbFilterValue(targetMeta, desc.foreignKey, fkVal),
        );
        let list = grouped.get(k);
        if (!list) {
          list = [];
          grouped.set(k, list);
        }
        list.push(child);
      }

      const orderCol =
        typeof option === 'object' ? option.orderBy?.column : undefined;
      const orderDir =
        (typeof option === 'object' ? option.orderBy?.direction : undefined) ??
        'asc';
      const perParentLimit =
        typeof option === 'object' && typeof option.limit === 'number'
          ? Math.max(0, Math.floor(option.limit))
          : undefined;

      for (const p of parents) {
        const localVal = (p as any)[localKey];
        const state = getInternalState(p);
        if (localVal === null || localVal === undefined) {
          state.relations[relName] = desc.kind === 'hasOne' ? null : [];
          continue;
        }
        const pKey = toComparableKey(
          toDbFilterValue(parentMeta, localKey, localVal),
        );
        const list = grouped.get(pKey) ?? [];
        if (orderCol && chunks.length > 1 && list.length > 1) {
          list.sort((a, b) =>
            compareSortValues((a as any)[orderCol], (b as any)[orderCol], orderDir),
          );
        }
        if (desc.kind === 'hasOne') {
          state.relations[relName] = list[0] ?? null;
        } else {
          state.relations[relName] =
            perParentLimit !== undefined ? list.slice(0, perParentLimit) : list;
        }
      }
      continue;
    }

    if (desc.kind === 'belongsTo') {
      const fkProp = desc.foreignKey;
      const distinctFks: any[] = [];
      const seenKeys = new Set<string>();
      for (const p of parents) {
        const val = (p as any)[fkProp];
        if (val === null || val === undefined) continue;
        const k = toComparableKey(toDbFilterValue(parentMeta, fkProp, val));
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          distinctFks.push(val);
        }
      }

      if (distinctFks.length === 0) {
        for (const p of parents) {
          getInternalState(p).relations[relName] = null;
        }
        continue;
      }

      const ownersByKey = new Map<string, ModelLike>();
      for (const chunk of chunkArray(distinctFks)) {
        const baseQb = createQuery(db, targetCtor, models).whereIn(
          desc.ownerKey,
          chunk,
        );
        const configuredQb = applyRelationOptionToQuery(baseQb, option);
        const batch = await configuredQb.get();
        for (const owner of batch) {
          const ownerVal = (owner as any)[desc.ownerKey];
          if (ownerVal !== null && ownerVal !== undefined) {
            ownersByKey.set(
              toComparableKey(toDbFilterValue(targetMeta, desc.ownerKey, ownerVal)),
              owner,
            );
          }
        }
      }

      for (const p of parents) {
        const fkVal = (p as any)[fkProp];
        const state = getInternalState(p);
        if (fkVal === null || fkVal === undefined) {
          state.relations[relName] = null;
        } else {
          const fkKey = toComparableKey(toDbFilterValue(parentMeta, fkProp, fkVal));
          state.relations[relName] = ownersByKey.get(fkKey) ?? null;
        }
      }
      continue;
    }

    if (desc.kind === 'belongsToMany') {
      const localKeyCol = parentMeta.columns[desc.localKey];
      const distinctParentDbIds: DbValue[] = [];
      const seenParentKeys = new Set<string>();
      for (const p of parents) {
        const raw = (p as any)[desc.localKey];
        if (raw === null || raw === undefined) continue;
        const dbVal = localKeyCol ? localKeyCol.toDb(raw) : (raw as DbValue);
        const k = toComparableKey(dbVal);
        if (!seenParentKeys.has(k)) {
          seenParentKeys.add(k);
          distinctParentDbIds.push(dbVal);
        }
      }

      if (distinctParentDbIds.length === 0) {
        for (const p of parents) {
          getInternalState(p).relations[relName] = [];
        }
        continue;
      }

      const pivotLinksByParent = new Map<
        string,
        Array<{ relatedKey: string; pivotRow: DbRow }>
      >();
      const relatedRawIds: any[] = [];
      const seenRelatedKeys = new Set<string>();
      const relatedColBuilder = targetMeta.columns[desc.relatedKey];

      for (const chunk of chunkArray(distinctParentDbIds)) {
        const pivotRows = await db
          .from(desc.pivotTable)
          .whereIn(desc.foreignPivotKey, chunk)
          .toArray();
        for (const pr of pivotRows) {
          const pId = pr[desc.foreignPivotKey];
          const rId = pr[desc.relatedPivotKey];
          if (
            pId === null ||
            pId === undefined ||
            rId === null ||
            rId === undefined
          ) {
            continue;
          }
          const pKey = toComparableKey(pId);
          const rKey = toComparableKey(rId);
          let arr = pivotLinksByParent.get(pKey);
          if (!arr) {
            arr = [];
            pivotLinksByParent.set(pKey, arr);
          }
          arr.push({ relatedKey: rKey, pivotRow: pr });

          if (!seenRelatedKeys.has(rKey)) {
            seenRelatedKeys.add(rKey);
            relatedRawIds.push(
              relatedColBuilder ? relatedColBuilder.fromDb(rId) : rId,
            );
          }
        }
      }

      if (relatedRawIds.length === 0) {
        for (const p of parents) {
          getInternalState(p).relations[relName] = [];
        }
        continue;
      }

      const targetsByKey = new Map<string, ModelLike>();
      const orderedTargetKeys: string[] = [];
      const targetChunks = chunkArray(relatedRawIds);
      for (const chunk of targetChunks) {
        const baseQb = createQuery(db, targetCtor, models).whereIn(
          desc.relatedKey,
          chunk,
        );
        const configuredQb = applyRelationOptionToQuery(baseQb, option);
        const batch = await configuredQb.get();
        for (const t of batch) {
          const rVal = (t as any)[desc.relatedKey];
          const rKey = toComparableKey(
            toDbFilterValue(targetMeta, desc.relatedKey, rVal),
          );
          targetsByKey.set(rKey, t);
          orderedTargetKeys.push(rKey);
        }
      }

      const orderCol =
        typeof option === 'object' ? option.orderBy?.column : undefined;
      const orderDir =
        (typeof option === 'object' ? option.orderBy?.direction : undefined) ??
        'asc';
      const hasOrder =
        typeof option === 'object' &&
        (orderCol !== undefined || typeof option.where === 'function');
      const hasPivotCols =
        desc.pivotColumns !== undefined &&
        Object.keys(desc.pivotColumns).length > 0;
      const perParentLimit =
        typeof option === 'object' && typeof option.limit === 'number'
          ? Math.max(0, Math.floor(option.limit))
          : undefined;

      for (const p of parents) {
        const raw = (p as any)[desc.localKey];
        const state = getInternalState(p);
        if (raw === null || raw === undefined) {
          state.relations[relName] = [];
          continue;
        }
        const pDbVal = localKeyCol ? localKeyCol.toDb(raw) : (raw as DbValue);
        const links = pivotLinksByParent.get(toComparableKey(pDbVal)) ?? [];
        if (links.length === 0) {
          state.relations[relName] = [];
          continue;
        }

        const linkByRelated = new Map<string, DbRow>();
        for (const l of links) {
          linkByRelated.set(l.relatedKey, l.pivotRow);
        }

        const matched: ModelLike[] = [];
        if (hasOrder) {
          for (const rk of orderedTargetKeys) {
            const pivotRow = linkByRelated.get(rk);
            if (!pivotRow) continue;
            const target = targetsByKey.get(rk);
            if (!target) continue;
            matched.push(
              hasPivotCols
                ? cloneTargetWithPivot(
                    targetCtor,
                    target,
                    decodePivotRow(desc, pivotRow),
                  )
                : target,
            );
          }
          if (orderCol && targetChunks.length > 1 && matched.length > 1) {
            matched.sort((a, b) =>
              compareSortValues(
                (a as any)[orderCol],
                (b as any)[orderCol],
                orderDir,
              ),
            );
          }
        } else {
          for (const l of links) {
            const target = targetsByKey.get(l.relatedKey);
            if (!target) continue;
            matched.push(
              hasPivotCols
                ? cloneTargetWithPivot(
                    targetCtor,
                    target,
                    decodePivotRow(desc, l.pivotRow),
                  )
                : target,
            );
          }
        }

        state.relations[relName] =
          perParentLimit !== undefined
            ? matched.slice(0, perParentLimit)
            : matched;
      }
    }
  }
}

export async function eagerLoadCounts(
  db: WebDB,
  models: ModelsRegistry | null,
  parentCtor: ModelConstructor,
  parents: ModelLike[],
  countSpec: Record<string, any>,
  createQuery: EagerQueryFactory,
): Promise<void> {
  if (parents.length === 0) return;
  const entries = Object.entries(countSpec);
  if (entries.length === 0) return;

  const parentMeta = getModelMetadata(parentCtor);

  for (const [relName, option] of entries) {
    if (!option) continue;
    const desc = getRelationDescriptor<AnyRelationDescriptor>(parentCtor, relName);
    const targetCtor = desc.target();
    const targetMeta = getModelMetadata(targetCtor);

    if (desc.kind === 'hasOne' || desc.kind === 'hasMany') {
      const distinctRawKeys: any[] = [];
      const seen = new Set<string>();
      for (const p of parents) {
        const val = (p as any)[desc.localKey];
        if (val === null || val === undefined) continue;
        const k = toComparableKey(toDbFilterValue(parentMeta, desc.localKey, val));
        if (!seen.has(k)) {
          seen.add(k);
          distinctRawKeys.push(val);
        }
      }

      if (distinctRawKeys.length === 0) {
        for (const p of parents) {
          getInternalState(p).counts[relName] = 0;
        }
        continue;
      }

      const countsByKey = new Map<string, number>();
      for (const chunk of chunkArray(distinctRawKeys)) {
        let qb = createQuery(db, targetCtor, models).whereIn(
          desc.foreignKey,
          chunk,
        );
        if (typeof option === 'function') {
          const res = option(qb);
          if (res && typeof res.get === 'function') qb = res;
        }
        const rows = await qb.get();
        for (const r of rows) {
          const k = toComparableKey(
            toDbFilterValue(targetMeta, desc.foreignKey, (r as any)[desc.foreignKey]),
          );
          countsByKey.set(k, (countsByKey.get(k) ?? 0) + 1);
        }
      }

      for (const p of parents) {
        const val = (p as any)[desc.localKey];
        getInternalState(p).counts[relName] =
          val === null || val === undefined
            ? 0
            : (countsByKey.get(
                toComparableKey(toDbFilterValue(parentMeta, desc.localKey, val)),
              ) ?? 0);
      }
      continue;
    }

    if (desc.kind === 'belongsTo') {
      const distinctFks: any[] = [];
      const seen = new Set<string>();
      for (const p of parents) {
        const val = (p as any)[desc.foreignKey];
        if (val === null || val === undefined) continue;
        const k = toComparableKey(toDbFilterValue(parentMeta, desc.foreignKey, val));
        if (!seen.has(k)) {
          seen.add(k);
          distinctFks.push(val);
        }
      }

      const existingKeys = new Set<string>();
      for (const chunk of chunkArray(distinctFks)) {
        let qb = createQuery(db, targetCtor, models).whereIn(
          desc.ownerKey,
          chunk,
        );
        if (typeof option === 'function') {
          const res = option(qb);
          if (res && typeof res.get === 'function') qb = res;
        }
        const rows = await qb.get();
        for (const r of rows) {
          existingKeys.add(
            toComparableKey(
              toDbFilterValue(targetMeta, desc.ownerKey, (r as any)[desc.ownerKey]),
            ),
          );
        }
      }

      for (const p of parents) {
        const val = (p as any)[desc.foreignKey];
        getInternalState(p).counts[relName] =
          val !== null &&
          val !== undefined &&
          existingKeys.has(
            toComparableKey(toDbFilterValue(parentMeta, desc.foreignKey, val)),
          )
            ? 1
            : 0;
      }
      continue;
    }

    if (desc.kind === 'belongsToMany') {
      const localKeyCol = parentMeta.columns[desc.localKey];
      const distinctParentDbIds: DbValue[] = [];
      const seen = new Set<string>();
      for (const p of parents) {
        const raw = (p as any)[desc.localKey];
        if (raw === null || raw === undefined) continue;
        const dbVal = localKeyCol ? localKeyCol.toDb(raw) : (raw as DbValue);
        const k = toComparableKey(dbVal);
        if (!seen.has(k)) {
          seen.add(k);
          distinctParentDbIds.push(dbVal);
        }
      }

      if (distinctParentDbIds.length === 0) {
        for (const p of parents) {
          getInternalState(p).counts[relName] = 0;
        }
        continue;
      }

      const pivotLinks: Array<{ parentKey: string; relatedKey: string }> = [];
      const relatedRawIds: any[] = [];
      const seenRelated = new Set<string>();
      const relatedCol = targetMeta.columns[desc.relatedKey];

      for (const chunk of chunkArray(distinctParentDbIds)) {
        const pivotRows = await db
          .from(desc.pivotTable)
          .whereIn(desc.foreignPivotKey, chunk)
          .toArray();
        for (const pr of pivotRows) {
          const pId = pr[desc.foreignPivotKey];
          const rId = pr[desc.relatedPivotKey];
          if (
            pId === null ||
            pId === undefined ||
            rId === null ||
            rId === undefined
          ) {
            continue;
          }
          const rk = toComparableKey(rId);
          pivotLinks.push({
            parentKey: toComparableKey(pId),
            relatedKey: rk,
          });
          if (!seenRelated.has(rk)) {
            seenRelated.add(rk);
            relatedRawIds.push(relatedCol ? relatedCol.fromDb(rId) : rId);
          }
        }
      }

      const allowedRelated = new Set<string>();
      const needsTargetCheck =
        typeof option === 'function' || targetMeta.softDeletes !== undefined;
      if (needsTargetCheck && relatedRawIds.length > 0) {
        for (const chunk of chunkArray(relatedRawIds)) {
          let qb = createQuery(db, targetCtor, models).whereIn(
            desc.relatedKey,
            chunk,
          );
          if (typeof option === 'function') {
            const res = option(qb);
            if (res && typeof res.get === 'function') qb = res;
          }
          const matched = await qb.get();
          for (const m of matched) {
            allowedRelated.add(
              toComparableKey(
                toDbFilterValue(targetMeta, desc.relatedKey, (m as any)[desc.relatedKey]),
              ),
            );
          }
        }
      }

      const countsByParent = new Map<string, number>();
      for (const link of pivotLinks) {
        if (needsTargetCheck && !allowedRelated.has(link.relatedKey)) {
          continue;
        }
        countsByParent.set(
          link.parentKey,
          (countsByParent.get(link.parentKey) ?? 0) + 1,
        );
      }

      for (const p of parents) {
        const raw = (p as any)[desc.localKey];
        if (raw === null || raw === undefined) {
          getInternalState(p).counts[relName] = 0;
        } else {
          const dbVal = localKeyCol ? localKeyCol.toDb(raw) : (raw as DbValue);
          getInternalState(p).counts[relName] =
            countsByParent.get(toComparableKey(dbVal)) ?? 0;
        }
      }
    }
  }
}

export interface WhereHasClause {
  readonly relationName: string;
  readonly callback?: (q: any) => any;
  readonly negate: boolean;
}

export interface ResolvedWhereHasConstraint {
  readonly alwaysEmpty: boolean;
  readonly parentProp: string;
  readonly mode: 'in' | 'notIn';
  readonly includeNullInNotIn: boolean;
  readonly values: any[];
}

export async function resolveWhereHasConstraint(
  db: WebDB,
  models: ModelsRegistry | null,
  parentCtor: ModelConstructor,
  clause: WhereHasClause,
  createQuery: EagerQueryFactory,
): Promise<ResolvedWhereHasConstraint | null> {
  const desc = getRelationDescriptor<AnyRelationDescriptor>(
    parentCtor,
    clause.relationName,
  );
  const targetCtor = desc.target();
  const targetMeta = getModelMetadata(targetCtor);

  if (desc.kind === 'hasOne' || desc.kind === 'hasMany') {
    let qb = createQuery(db, targetCtor, models);
    if (clause.callback) {
      const res = clause.callback(qb);
      if (res && typeof res.get === 'function') qb = res;
    }
    const matched = await qb.get();
    const fkValues: any[] = [];
    const seen = new Set<string>();
    for (const child of matched) {
      const v = (child as any)[desc.foreignKey];
      if (v === null || v === undefined) continue;
      const k = toComparableKey(toDbFilterValue(targetMeta, desc.foreignKey, v));
      if (!seen.has(k)) {
        seen.add(k);
        fkValues.push(v);
      }
    }

    if (!clause.negate) {
      return {
        alwaysEmpty: fkValues.length === 0,
        parentProp: desc.localKey,
        mode: 'in',
        includeNullInNotIn: false,
        values: fkValues,
      };
    }
    if (fkValues.length === 0) return null;
    return {
      alwaysEmpty: false,
      parentProp: desc.localKey,
      mode: 'notIn',
      includeNullInNotIn: true,
      values: fkValues,
    };
  }

  if (desc.kind === 'belongsTo') {
    let qb = createQuery(db, targetCtor, models);
    if (clause.callback) {
      const res = clause.callback(qb);
      if (res && typeof res.get === 'function') qb = res;
    }
    const matched = await qb.get();
    const ownerValues: any[] = [];
    const seen = new Set<string>();
    for (const owner of matched) {
      const v = (owner as any)[desc.ownerKey];
      if (v === null || v === undefined) continue;
      const k = toComparableKey(toDbFilterValue(targetMeta, desc.ownerKey, v));
      if (!seen.has(k)) {
        seen.add(k);
        ownerValues.push(v);
      }
    }

    if (!clause.negate) {
      return {
        alwaysEmpty: ownerValues.length === 0,
        parentProp: desc.foreignKey,
        mode: 'in',
        includeNullInNotIn: false,
        values: ownerValues,
      };
    }
    if (ownerValues.length === 0) return null;
    return {
      alwaysEmpty: false,
      parentProp: desc.foreignKey,
      mode: 'notIn',
      includeNullInNotIn: true,
      values: ownerValues,
    };
  }

  if (desc.kind === 'belongsToMany') {
    let pivotRows: DbRow[] = [];
    if (clause.callback || targetMeta.softDeletes !== undefined) {
      let qb = createQuery(db, targetCtor, models);
      if (clause.callback) {
        const res = clause.callback(qb);
        if (res && typeof res.get === 'function') qb = res;
      }
      const matched = await qb.get();
      const relCol = targetMeta.columns[desc.relatedKey];
      const relDbIds: DbValue[] = [];
      const seenRel = new Set<string>();
      for (const m of matched) {
        const raw = (m as any)[desc.relatedKey];
        if (raw === null || raw === undefined) continue;
        const dbVal = relCol ? relCol.toDb(raw) : (raw as DbValue);
        const k = toComparableKey(dbVal);
        if (!seenRel.has(k)) {
          seenRel.add(k);
          relDbIds.push(dbVal);
        }
      }
      for (const chunk of chunkArray(relDbIds)) {
        const batch = await db
          .from(desc.pivotTable)
          .whereIn(desc.relatedPivotKey, chunk)
          .toArray();
        pivotRows.push(...batch);
      }
    } else {
      pivotRows = await db.from(desc.pivotTable).toArray();
    }

    const parentMeta = getModelMetadata(parentCtor);
    const localCol = parentMeta.columns[desc.localKey];
    const parentValues: any[] = [];
    const seenParents = new Set<string>();
    for (const pr of pivotRows) {
      const pId = pr[desc.foreignPivotKey];
      if (pId === null || pId === undefined) continue;
      const k = toComparableKey(pId);
      if (!seenParents.has(k)) {
        seenParents.add(k);
        parentValues.push(localCol ? localCol.fromDb(pId) : pId);
      }
    }

    if (!clause.negate) {
      return {
        alwaysEmpty: parentValues.length === 0,
        parentProp: desc.localKey,
        mode: 'in',
        includeNullInNotIn: false,
        values: parentValues,
      };
    }
    if (parentValues.length === 0) return null;
    return {
      alwaysEmpty: false,
      parentProp: desc.localKey,
      mode: 'notIn',
      includeNullInNotIn: true,
      values: parentValues,
    };
  }

  throw new InvalidModelConfigurationError(
    `Unsupported relation kind on "${parentCtor.name}.${clause.relationName}"`,
  );
}

/**
 * Collects all table names referenced across the root query, eager-loaded relations,
 * count specs, whereHas clauses (including nested callbacks inside `where` / `whereHas` / `with`),
 * and pivot tables so `live()` / `liveFirst()` react to mutations anywhere in the graph.
 */
export function collectReferencedTables(
  db: WebDB,
  models: ModelsRegistry | null,
  parentCtor: ModelConstructor,
  withSpec: Record<string, any>,
  withCountSpec: Record<string, any>,
  whereHasClauses: readonly WhereHasClause[],
  filterOps: readonly any[],
  createQuery: EagerQueryFactory,
): string[] {
  const tables = new Set<string>();

  const inspectOps = (
    ctor: ModelConstructor,
    ops: readonly any[],
    ancestors: Set<string>,
  ) => {
    for (const op of ops) {
      if (op.kind === 'group') {
        inspectOps(ctor, op.ops, ancestors);
      } else if (op.kind === 'whereHas') {
        inspectWhereHas(ctor, op, ancestors);
      }
    }
  };

  const inspectWhereHas = (
    ctor: ModelConstructor,
    clause: WhereHasClause,
    ancestors: Set<string>,
  ) => {
    const desc = getRelationDescriptor<AnyRelationDescriptor>(
      ctor,
      clause.relationName,
    );
    const targetCtor = desc.target();
    const targetMeta = getModelMetadata(targetCtor);
    tables.add(targetMeta.table);
    if (desc.kind === 'belongsToMany') {
      tables.add(desc.pivotTable);
    }
    if (clause.callback) {
      const branchKey = `wh:${targetMeta.name}:${clause.relationName}`;
      if (ancestors.has(branchKey)) return;
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(branchKey);
      let dryQb = createQuery(db, targetCtor, models);
      const res = clause.callback(dryQb);
      if (res && typeof res.get === 'function') dryQb = res;
      for (const t of dryQb.collectTablesInternal(nextAncestors)) {
        tables.add(t);
      }
    }
  };

  const inspectWith = (
    ctor: ModelConstructor,
    spec: Record<string, any>,
    ancestors: Set<string>,
  ) => {
    const meta = getModelMetadata(ctor);
    tables.add(meta.table);
    for (const [relName, option] of Object.entries(spec)) {
      if (!option) continue;
      const desc = getRelationDescriptor<AnyRelationDescriptor>(ctor, relName);
      const targetCtor = desc.target();
      const targetMeta = getModelMetadata(targetCtor);
      tables.add(targetMeta.table);
      if (desc.kind === 'belongsToMany') {
        tables.add(desc.pivotTable);
      }

      const branchKey = `w:${meta.name}.${relName}`;
      if (ancestors.has(branchKey)) continue;
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(branchKey);

      if (typeof option === 'object') {
        if (typeof option.where === 'function') {
          let dryQb = createQuery(db, targetCtor, models);
          const res = option.where(dryQb);
          if (res && typeof res.get === 'function') dryQb = res;
          for (const t of dryQb.collectTablesInternal(nextAncestors)) {
            tables.add(t);
          }
        }
        if (option.with) {
          inspectWith(targetCtor, option.with, nextAncestors);
        }
      }
    }
  };

  const rootMeta = getModelMetadata(parentCtor);
  tables.add(rootMeta.table);
  const rootAncestors = new Set<string>();
  inspectWith(parentCtor, withSpec, rootAncestors);

  for (const [relName, option] of Object.entries(withCountSpec)) {
    if (!option) continue;
    const desc = getRelationDescriptor<AnyRelationDescriptor>(parentCtor, relName);
    const targetCtor = desc.target();
    const targetMeta = getModelMetadata(targetCtor);
    tables.add(targetMeta.table);
    if (desc.kind === 'belongsToMany') {
      tables.add(desc.pivotTable);
    }
    if (typeof option === 'function') {
      let dryQb = createQuery(db, targetCtor, models);
      const res = option(dryQb);
      if (res && typeof res.get === 'function') dryQb = res;
      for (const t of dryQb.collectTablesInternal(new Set())) {
        tables.add(t);
      }
    }
  }

  for (const clause of whereHasClauses) {
    inspectWhereHas(parentCtor, clause, rootAncestors);
  }
  inspectOps(parentCtor, filterOps, rootAncestors);

  return Array.from(tables);
}
