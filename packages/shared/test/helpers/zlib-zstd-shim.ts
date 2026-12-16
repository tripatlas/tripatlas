/**
 * 兼容 Node 22.14 及更早版本：jsdom 31 的 undici 8 在模块初始化时无条件
 * `createZstdDecompress.bind(...)`，而 `node:zlib` 的 zstd 导出到 Node 22.15 才有。
 * 测试里不会走 zstd 响应解码分支；这里只在缺失时补一个加载期占位，避免整份
 * 测试文件在收集阶段就因依赖初始化失败。
 */
import zlib from 'node:zlib';

const target = zlib as unknown as Record<string, unknown>;

if (typeof target['createZstdDecompress'] !== 'function') {
  target['createZstdDecompress'] = () => {
    throw new Error('当前 Node 版本不支持 zstd');
  };
}
