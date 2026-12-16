import { AppError } from '../errors.js';
import type { Clock, IdGenerator } from '../ports/clock.js';
import type { ProbeRecord, ProbeStore } from '../ports/probe.js';

export interface ProbeService {
  append(text: string): Promise<ProbeRecord>;
  list(): Promise<ProbeRecord[]>;
  count(): Promise<number>;
}

export interface ProbeServiceDeps {
  readonly store: ProbeStore;
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

export function createProbeService(deps: ProbeServiceDeps): ProbeService {
  return {
    async append(text: string): Promise<ProbeRecord> {
      const normalized = text.trim();
      if (normalized.length === 0) {
        throw new AppError('VALIDATION', '探针内容不能为空');
      }
      const record: ProbeRecord = {
        id: deps.ids.newId(),
        text: normalized,
        createdAt: deps.clock.nowIso(),
      };
      await deps.store.insert(record);
      return record;
    },
    list(): Promise<ProbeRecord[]> {
      return deps.store.list();
    },
    count(): Promise<number> {
      return deps.store.count();
    },
  };
}
