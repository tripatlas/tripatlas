/**
 * 行程版本编号的跨端确定性派生。
 *
 * 编号不写入同步寄存器，而是由物化器按投影中的创建操作来源统一生成：
 * - 只给 `kind === 'version'` 的版本编号，快照不占号；
 * - 同一投影在所有端得到相同顺序（来源操作时间、副本 ID、副本序号、opId、实体 ID）；
 * - 墓碑仍保留在投影中参与排序，因此编号不会被复用。
 */
import { compareUtf8 } from './canonical';
import type { PlanProjection } from './merge';
import { isValidUuidV7 } from './ids';
import { parseRegisterPath } from './registers';

export interface ItineraryVersionNumbering {
  versionId: string;
  kind: 'version' | 'snapshot';
  versionNo: number | null;
  displayOrder: number;
}

interface VersionOrderEntry {
  versionId: string;
  timeHex: string;
  replicaId: string;
  replicaSeq: number;
  opId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** UUIDv7 的 48 位毫秒时间前缀；非 UUIDv7 返回空串，保证比较关系是全序。 */
function uuidV7TimeHex(opId: string): string {
  return isValidUuidV7(opId) ? `${opId.slice(0, 8)}${opId.slice(9, 13)}` : '';
}

function compareVersionEntries(left: VersionOrderEntry, right: VersionOrderEntry): number {
  return (
    compareUtf8(left.timeHex, right.timeHex) ||
    compareUtf8(left.replicaId, right.replicaId) ||
    left.replicaSeq - right.replicaSeq ||
    compareUtf8(left.opId, right.opId) ||
    compareUtf8(left.versionId, right.versionId)
  );
}

/**
 * 从计划投影派生全部已解析行程版本的确定性编号与展示顺序。
 *
 * 返回值只包含 content 寄存器已解析为对象的版本；冲突/缺失版本继续由既有行保留或跳过。
 */
export function deriveItineraryVersionNumbering(
  projection: PlanProjection,
): Map<string, ItineraryVersionNumbering> {
  const result = new Map<string, ItineraryVersionNumbering>();
  const entries: VersionOrderEntry[] = [];

  for (const path of Object.keys(projection.registers)) {
    let descriptor: ReturnType<typeof parseRegisterPath>;
    try {
      descriptor = parseRegisterPath(path);
    } catch {
      continue;
    }
    if (descriptor.kind !== 'itineraryVersion' || descriptor.field !== 'content') continue;
    const entry = projection.registers[path];
    if (!entry || entry.status !== 'resolved' || !isRecord(entry.value)) continue;
    const versionId = descriptor.entityId;
    if (entry.value['kind'] === 'snapshot') {
      result.set(versionId, { versionId, kind: 'snapshot', versionNo: null, displayOrder: 0 });
      continue;
    }
    const source = entry.candidates[0];
    if (!source) continue;
    entries.push({
      versionId,
      timeHex: uuidV7TimeHex(source.opId),
      replicaId: source.origin.replicaId,
      replicaSeq: source.origin.replicaSeq,
      opId: source.opId,
    });
  }

  entries.sort(compareVersionEntries);
  entries.forEach((entry, index) => {
    const versionNo = index + 1;
    result.set(entry.versionId, {
      versionId: entry.versionId,
      kind: 'version',
      versionNo,
      displayOrder: versionNo,
    });
  });
  return result;
}
