import { describe, expect, it } from 'vitest';

import { parseAppHandoffLink } from '../src/appHandoff.js';

describe('HTTPS App Links 绑定链接解析', () => {
  it('接受 /app/open 的 HTTPS App Link（含尾斜杠）并沿用服务器校验', () => {
    expect(
      parseAppHandoffLink(
        'https://trip.example.com/app/open?code=tth_abcdefgh1234&server=https%3A%2F%2Fapi.example.com',
      ),
    ).toEqual({ code: 'tth_abcdefgh1234', serverUrl: 'https://api.example.com' });
    expect(
      parseAppHandoffLink(
        'https://trip.example.com/app/open/?code=tth_abcdefgh1234&server=https%3A%2F%2Fapi.example.com',
      ),
    ).toEqual({ code: 'tth_abcdefgh1234', serverUrl: 'https://api.example.com' });
  });

  it('拒绝非 HTTPS、非 /app/open 路径与带凭据的链接', () => {
    expect(
      parseAppHandoffLink(
        'http://trip.example.com/app/open?code=tth_abcdefgh1234&server=https%3A%2F%2Fapi.example.com',
      ),
    ).toBeNull();
    expect(
      parseAppHandoffLink(
        'https://trip.example.com/open?code=tth_abcdefgh1234&server=https%3A%2F%2Fapi.example.com',
      ),
    ).toBeNull();
    expect(
      parseAppHandoffLink(
        'https://user:pass@trip.example.com/app/open?code=tth_abcdefgh1234&server=https%3A%2F%2Fapi.example.com',
      ),
    ).toBeNull();
  });
});
