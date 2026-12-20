import { describe, expect, it, vi } from 'vitest';
import { parseAppHandoffLink, createMobileAppHandoffService } from '../src/appHandoff.js';
import { resolveMobileUpdateSources } from '../src/adapters/appUpdate.js';

describe('移动端深链登录移交', () => {
  it('只接受 tripatlas://open 且校验 HTTPS 服务端地址与 code 格式', () => {
    expect(parseAppHandoffLink('tripatlas://open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com')).toEqual({
      code: 'tth_abcdefgh1234',
      serverUrl: 'https://tri.example.com',
    });
    expect(parseAppHandoffLink('tripatlas://open?server=https%3A%2F%2Ftri.example.com')?.code).toBeNull();
    expect(parseAppHandoffLink('tripatlas://open?code=tth_abcdefgh1234&server=http%3A%2F%2Ftri.example.com')).toBeNull();
    expect(
      parseAppHandoffLink('tripatlas://open?code=tth_abcdefgh1234&server=http%3A%2F%2Flocalhost%3A8080', {
        allowInsecureLocalhost: true,
      })?.serverUrl,
    ).toBe('http://localhost:8080');
    expect(parseAppHandoffLink('tripatlas://open?code=bad&server=https%3A%2F%2Ftri.example.com')?.code).toBeNull();
    expect(parseAppHandoffLink('https://evil.example.com/open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com')).toBeNull();
  });

  it('用户确认后才兑换 code 并把设备凭证交给同步端口', async () => {
    const send = vi.fn(async () => ({
      status: 200,
      json: {
        token: 'ttd_device_token',
        credential: { id: 'devcred_1', label: 'Android 客户端（网页登录移交）' },
        user: { id: 'user_1', display_name: '小明', email: 'm@example.com' },
      },
    }));
    const setBaseUrl = vi.fn();
    const adoptDeviceCredential = vi.fn(async () => ({}));
    const service = createMobileAppHandoffService({
      sync: { adoptDeviceCredential: adoptDeviceCredential as never },
      transport: { send: send as never, setBaseUrl },
    });
    await service.receive('tripatlas://open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com');
    expect(service.getView().pending).toBe(true);
    expect(send).not.toHaveBeenCalled();

    await service.confirm();
    expect(setBaseUrl).toHaveBeenCalledWith('https://tri.example.com');
    expect(send).toHaveBeenCalledWith({
      method: 'POST',
      path: '/api/auth/handoff-codes/exchange',
      auth: 'none',
      json: { code: 'tth_abcdefgh1234' },
    });
    expect(adoptDeviceCredential).toHaveBeenCalledWith(
      expect.objectContaining({
        serverUrl: 'https://tri.example.com',
        deviceId: 'devcred_1',
        token: 'ttd_device_token',
        account: { accountId: 'user_1', displayName: '小明', email: 'm@example.com' },
      }),
    );
    expect(service.getView().pending).toBe(false);
    expect(service.getView().phase).toBe('done');
  });

  it('已绑定其他账号时返回冲突提示并保留弹窗不自动切换', async () => {
    const send = vi.fn(async () => ({
      status: 200,
      json: {
        token: 'ttd_device_token',
        credential: { id: 'devcred_1' },
        user: { id: 'user_2', display_name: '小红', email: 'h@example.com' },
      },
    }));
    const adopt = vi.fn(async () => {
      throw Object.assign(new Error('blocked'), { code: 'ACCOUNT_SWITCH_BLOCKED' });
    });
    const service = createMobileAppHandoffService({
      sync: { adoptDeviceCredential: adopt as never },
      transport: { send: send as never, setBaseUrl: vi.fn() },
    });
    await service.receive('tripatlas://open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com');
    await service.confirm();
    expect(service.getView().phase).toBe('error');
    expect(service.getView().boundConflict).toBe(true);
    expect(service.getView().pending).toBe(true);
  });

  it('取消后不再保留待确认信息', async () => {
    const service = createMobileAppHandoffService({
      sync: { adoptDeviceCredential: vi.fn() as never },
      transport: { send: vi.fn() as never },
    });
    await service.receive('tripatlas://open?code=tth_abcdefgh1234&server=https%3A%2F%2Ftri.example.com');
    service.dismiss();
    expect(service.getView().pending).toBe(false);
  });
});

describe('移动端更新镜像配置', () => {
  it('未配置时使用核心默认线路，配置显式值时保留 GitHub 直连并丢弃非法前缀', () => {
    expect(resolveMobileUpdateSources(undefined)).toBeUndefined();
    const sources = resolveMobileUpdateSources('https://mirror.example.com, not-a-url');
    expect(sources?.map((source) => source.prefix)).toEqual(['', 'https://mirror.example.com/']);
  });
});
