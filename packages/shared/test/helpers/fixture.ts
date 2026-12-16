/**
 * 测试辅助：加载参考行程 fixture。
 */
import { readFileSync } from 'node:fs';

import type { TripData } from '../../src/types/index.js';

/** fixture 文件 URL。 */
export const FIXTURE_URL = new URL(
  '../../src/__fixtures__/reference-sample.json',
  import.meta.url,
);

/** 读取参考行程（每次调用都是全新对象，避免用例之间互相污染）。 */
export function loadReferenceTrip(): TripData {
  return JSON.parse(readFileSync(FIXTURE_URL, 'utf8')) as TripData;
}

/** 深拷贝（结构化克隆，作为「往返无损」比较的基准）。 */
export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
