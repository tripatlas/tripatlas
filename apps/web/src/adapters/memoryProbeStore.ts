import type { ProbeRecord, ProbeStore } from '@tripatlas/core';

/** 骨架阶段 Web 入口的内存探针存储；接入在线服务端后由 HTTP 适配器替换。 */
export function createMemoryProbeStore(): ProbeStore {
  const rows: ProbeRecord[] = [];
  return {
    async insert(record) {
      rows.push(record);
    },
    async list() {
      return [...rows];
    },
    async count() {
      return rows.length;
    },
  };
}
