/**
 * 地理编码持久缓存存储：把成功解析的候选写入 `geocode_cache` 表，
 * 服务端重启后仍可命中，减少高德额度消耗。
 */
import type { GeocodeCandidate } from '@tripatlas/core';

import type { Database } from '../../db/driver/types.js';
import type { GeocodeCacheStore } from './geocoder.js';

export interface DbGeocodeCacheStoreOptions {
  now?: () => number;
}

/** 基于通用 Database 抽象的缓存存储（SQLite / PostgreSQL 共用同一套 SQL）。 */
export function createDbGeocodeCacheStore(
  db: Database,
  options: DbGeocodeCacheStoreOptions = {},
): GeocodeCacheStore {
  const now = options.now ?? (() => Date.now());
  return {
    async get(key) {
      const result = await db.query<{ payload_json: string; expires_at: string }>(
        'SELECT payload_json, expires_at FROM geocode_cache WHERE key = ?',
        [key],
      );
      const row = result.rows[0];
      if (!row) return null;
      const expiresAt = Date.parse(String(row.expires_at));
      if (!Number.isFinite(expiresAt)) {
        await db.exec('DELETE FROM geocode_cache WHERE key = ?', [key]);
        return null;
      }
      if (expiresAt <= now()) {
        await db.exec('DELETE FROM geocode_cache WHERE key = ?', [key]);
        return null;
      }
      try {
        const parsed = JSON.parse(String(row.payload_json)) as unknown;
        if (!Array.isArray(parsed)) return null;
        return { value: parsed as GeocodeCandidate[], expiresAt };
      } catch {
        return null;
      }
    },
    async set(entry) {
      await db.exec(
        `INSERT INTO geocode_cache (key, provider, payload_json, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           provider = excluded.provider,
           payload_json = excluded.payload_json,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
        [
          entry.key,
          entry.provider,
          JSON.stringify(entry.value),
          new Date(entry.expiresAt).toISOString(),
          new Date(entry.updatedAt).toISOString(),
        ],
      );
    },
    async delete(key) {
      await db.exec('DELETE FROM geocode_cache WHERE key = ?', [key]);
    },
    async purgeExpired(at) {
      await db.exec('DELETE FROM geocode_cache WHERE expires_at <= ?', [new Date(at).toISOString()]);
    },
  };
}
