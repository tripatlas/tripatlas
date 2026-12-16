/** 用例不直接读系统时间或随机数，便于测试与跨端一致。 */
export interface Clock {
  nowIso(): string;
}

export interface IdGenerator {
  newId(): string;
}
