import { afterEach, describe, expect, it, vi } from 'vitest';

import { getSettlementBalances, getSettlementSnapshot } from '../src/services/http/onlineApi';

const valid = {
  complete: true,
  balanced: false,
  balances: [{ member_id: 'self', due: 8000, paid: 10000, net: 2000 }],
  // Defensive: even an inconsistent server response must not turn this into an instruction.
  transfers: [{ from: 'other', to: 'self', amount: 2000 }],
};

afterEach(() => vi.unstubAllGlobals());

describe('结算快照 API 适配器', () => {
  it('保留全局校验结果与授权余额，并拒绝未对平转账建议', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(valid), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await expect(getSettlementSnapshot('p1')).resolves.toEqual({
      ...valid,
      transfers: [],
    });
    await expect(getSettlementBalances('p1')).rejects.toThrow('账单金额未对平');
  });

  it('旧余额入口仅在完整且对平时返回授权余额', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...valid, balanced: true, transfers: [] })));
    await expect(getSettlementBalances('p1')).resolves.toEqual(valid.balances);
  });

  it('拒绝旧版或结构不完整响应，不能退化成空账本', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      balances: [], transfers: [],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await expect(getSettlementSnapshot('p1')).rejects.toThrow('结算响应不完整');
    await expect(getSettlementBalances('p1')).rejects.toThrow('结算响应不完整');
  });

  it.each([
    { complete: 1, balanced: true, balances: [], transfers: [] },
    { complete: true, balanced: 'true', balances: [], transfers: [] },
    { complete: true, balanced: true, balances: {}, transfers: [] },
    { complete: true, balanced: true, balances: [], transfers: {} },
  ])('拒绝字段类型无效的结算响应：%o', async (response) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(response), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));
    await expect(getSettlementSnapshot('p1')).rejects.toThrow('结算响应不完整');
  });

  it('complete=false 时保留状态、清空转账，旧入口不能把暂计零余额当作确定结果', async () => {
    const incomplete = {
      complete: false,
      balanced: true,
      balances: [{ member_id: 'self', due: 0, paid: 0, net: 0 }],
      transfers: [],
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...incomplete, transfers: valid.transfers }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })));

    await expect(getSettlementSnapshot('p1')).resolves.toEqual(incomplete);
    await expect(getSettlementBalances('p1')).rejects.toThrow('账单数据不完整');
  });
});
