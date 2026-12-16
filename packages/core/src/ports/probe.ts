export interface ProbeRecord {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
}

/** 启动诊断探针的持久化端口（记录读写与追加）；业务数据走各领域仓储。 */
export interface ProbeStore {
  insert(record: ProbeRecord): Promise<void>;
  list(): Promise<ProbeRecord[]>;
  count(): Promise<number>;
}
