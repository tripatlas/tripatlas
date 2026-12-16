/**
 * 测试辅助：加载参考样例 fixture 并提供迁移后的行程数据。
 */
import { readFileSync } from 'node:fs';

import type { TripData } from '../../src/types/index.js';
import { migrateLegacyToTripData, type LegacyBundle } from '../../src/migrate/index.js';

/** fixture 文件 URL。 */
export const FIXTURE_URL = new URL(
  '../../src/__fixtures__/reference-sample.json',
  import.meta.url,
);

/** 读取旧格式数据包（参考样例的 8 个对象）。 */
export function loadLegacyFixture(): LegacyBundle {
  const raw = readFileSync(FIXTURE_URL, 'utf8');
  return JSON.parse(raw) as LegacyBundle;
}

/** 迁移后的行程数据（每次调用都是全新对象，避免用例之间互相污染）。 */
export function loadMigratedTrip(): TripData {
  const legacy = loadLegacyFixture();
  return migrateLegacyToTripData(legacy, { travelers: 3 }).data;
}

/** 迁移结果（含问题列表）。 */
export function loadMigratedTripWithIssues(): {
  data: TripData;
  issues: ReturnType<typeof migrateLegacyToTripData>['issues'];
} {
  return migrateLegacyToTripData(loadLegacyFixture(), { travelers: 3 });
}

/** 深拷贝（结构化克隆，作为「往返无损」比较的基准）。 */
export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
