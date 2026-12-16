export interface SerialQueue {
  run<T>(work: () => Promise<T>): Promise<T>;
}

/** 串行队列：SQLite 单连接上的事务与普通语句不能交叉执行。 */
export function createSerialQueue(): SerialQueue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      const next = tail.then(
        () => work(),
        () => work(),
      );
      tail = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}
