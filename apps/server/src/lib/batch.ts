/** 批量查询每批的最大参数数量，避免 SQLite / PostgreSQL 占位符上限。 */
export const QUERY_BATCH_SIZE = 400;

/** 将数组按固定大小切块。 */
export function chunkValues<T>(values: readonly T[], size = QUERY_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

/** 先去重（保留首次出现顺序）再按固定大小切块。 */
export function chunkUnique<T>(values: readonly T[], size = QUERY_BATCH_SIZE): T[][] {
  return chunkValues([...new Set(values)], size);
}
