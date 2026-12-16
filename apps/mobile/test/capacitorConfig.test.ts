import { describe, expect, it } from 'vitest';
import config from '../capacitor.config';

describe('Capacitor 运行配置', () => {
  it('关闭桥接日志，避免安全存储密钥进入 logcat', () => {
    expect(config.loggingBehavior).toBe('none');
  });
});
