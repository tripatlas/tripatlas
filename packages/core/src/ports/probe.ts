export interface ProbeRecord {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
}

/** 阶段 0 探针的持久化端口；正式领域模块迁入时由真实仓储取代。 */
export interface ProbeStore {
  insert(record: ProbeRecord): Promise<void>;
  list(): Promise<ProbeRecord[]>;
  count(): Promise<number>;
}
