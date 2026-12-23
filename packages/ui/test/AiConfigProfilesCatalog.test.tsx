// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createAiCatalog } from '@tripatlas/core/ai';
import type { AiCatalogPayload, AiCatalogView } from '@tripatlas/core/contracts/ai';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  type AiFormValue,
} from '../src/online/components/AiConfigFields.js';
import {
  AiConfigProfiles,
  type AiConfigProfilesAdapter,
} from '../src/online/components/AiConfigProfiles.js';

afterEach(cleanup);

const SOURCE = 'https://models.dev/api.json';
const FETCHED_AT = '2026-12-23T08:44:00.000Z';

function payload(fetchedAt = FETCHED_AT, extraModel = false): AiCatalogPayload {
  return {
    v: 1,
    source: SOURCE,
    fetchedAt,
    signatures: ['toggle+effort:low,high,max'],
    providers: [
      {
        id: 'demo',
        api: 'https://api.demo.test/v1',
        models: extraModel
          ? { 'demo-model': [0, 64000], 'demo-model-2': [0, 32000] }
          : { 'demo-model': [0, 64000] },
      },
    ],
  };
}

function view(overrides: Partial<AiCatalogView['meta']> = {}, extraModel = false): AiCatalogView {
  const fetchedAt = overrides.fetchedAt ?? FETCHED_AT;
  return {
    catalog: payload(fetchedAt, extraModel),
    meta: {
      origin: 'cache',
      source: SOURCE,
      fetchedAt,
      providers: 1,
      models: extraModel ? 2 : 1,
      lastAttemptAt: null,
      lastError: null,
      refreshing: false,
      autoRefresh: { enabled: true, intervalHours: 24 },
      nextRefreshAt: '2026-12-24T08:44:00.000Z',
      ...overrides,
    },
  };
}

function makeAdapter(overrides: Partial<AiConfigProfilesAdapter> = {}): AiConfigProfilesAdapter {
  return {
    list: vi.fn(async () => []),
    create: vi.fn(async () => {
      throw new Error('unused');
    }),
    update: vi.fn(async () => {
      throw new Error('unused');
    }),
    remove: vi.fn(async () => undefined),
    enable: vi.fn(async () => undefined),
    disable: vi.fn(async () => undefined),
    test: vi.fn(async () => {
      throw new Error('unused');
    }),
    listModels: vi.fn(async () => []),
    ...overrides,
  };
}

describe('AI 配置 · 使用传入的模型目录解析思考强度', () => {
  it('自定义目录的档位与输出上限生效，并展示目录来源与更新时间', () => {
    const catalogView = view();
    const catalog = createAiCatalog(catalogView.catalog);
    function Harness(): JSX.Element {
      const [value, setValue] = useState<AiFormValue>({
        protocol: 'openai_chat',
        base_url: 'https://api.demo.test/v1',
        model: 'demo-model',
        api_key: '',
        ...DEFAULT_AI_FORM_GENERATION,
      });
      return (
        <AiConfigFields
          value={value}
          onChange={(patch) => setValue((prev) => ({ ...prev, ...patch }))}
          hasSavedKey={false}
          keyHint={null}
          testIdPrefix="field"
          catalog={catalog}
          catalogMeta={catalogView.meta}
        />
      );
    }
    render(<Harness />);
    expect(screen.getByTestId('field-catalog-info').textContent).toContain('本地缓存');
    expect(screen.getByTestId('field-catalog-info').textContent).toContain('2026-12-23');
    const combobox = screen
      .getByTestId('field-reasoning-effort')
      .closest('.MuiInputBase-root')
      ?.querySelector<HTMLElement>('[role="combobox"]');
    expect(combobox).toBeTruthy();
    fireEvent.mouseDown(combobox!);
    const lists = document.querySelectorAll<HTMLElement>('.MuiMenu-list');
    const list = lists[lists.length - 1];
    const values = Array.from(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).map(
      (option) => option.getAttribute('data-value'),
    );
    expect(values).toEqual(['provider_default', 'none', 'low', 'high', 'max']);
    const backdrops = document.querySelectorAll<HTMLElement>('.MuiModal-backdrop');
    if (backdrops[backdrops.length - 1]) fireEvent.click(backdrops[backdrops.length - 1]!);
  });
});

describe('AI 配置 · 模型目录维护', () => {
  it('展示目录来源、更新时间、规模与自动更新状态；立即更新后刷新状态并提示结果', async () => {
    const refreshed = view(
      {
        origin: 'remote',
        fetchedAt: '2026-12-23T12:00:00.000Z',
        models: 2,
        nextRefreshAt: '2026-12-24T12:00:00.000Z',
      },
      true,
    );
    const refreshCatalog = vi.fn(async () => refreshed);
    const adapter = makeAdapter({ getCatalog: vi.fn(async () => view({ lastError: '最近一次失败原因' })), refreshCatalog });
    render(<AiConfigProfiles adapter={adapter} scope="platform" testIdPrefix="catalog" />);

    await waitFor(() => expect(screen.getByTestId('catalog-catalog')).toBeTruthy());
    expect(screen.getByText('模型目录维护')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('catalog-catalog-origin').textContent).toContain('本地缓存'));
    expect(screen.getByTestId('catalog-catalog-updated').textContent).toContain('2026-12-23');
    expect(screen.getByTestId('catalog-catalog-counts').textContent).toContain('1 个服务商');
    expect(screen.getByTestId('catalog-catalog-counts').textContent).toContain('1 个模型');
    expect(screen.getByTestId('catalog-catalog-auto-status').textContent).toContain('已开启（每 24 小时）');
    expect(screen.getByTestId('catalog-catalog-next-refresh').textContent).toContain('2026-12-24');
    expect(screen.getByTestId('catalog-catalog-last-error').textContent).toContain('最近一次失败原因');
    // 平台管理员未提供自动更新维护接口时不显示编辑控件。
    expect(screen.queryByTestId('catalog-catalog-save-auto')).toBeNull();

    const refreshButton = screen.getByTestId('catalog-catalog-refresh') as HTMLButtonElement;
    expect(refreshButton.disabled).toBe(false);
    fireEvent.click(refreshButton);
    await waitFor(() => expect(refreshCatalog).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('catalog-catalog-origin').textContent).toContain('在线更新'));
    expect(screen.getByTestId('catalog-catalog-counts').textContent).toContain('2 个模型');
    expect(screen.getByTestId('catalog-catalog-notice').textContent).toContain('1 个服务商、2 个模型');
    expect(screen.queryByTestId('catalog-catalog-last-error')).toBeNull();
  });

  it('平台管理员可配置自动更新开关与间隔，非法间隔在本地拦截', async () => {
    const savedView = view({
      autoRefresh: { enabled: true, intervalHours: 12 },
      nextRefreshAt: '2026-12-24T00:44:00.000Z',
    });
    const saveCatalogAutoRefresh = vi.fn(async () => savedView);
    const adapter = makeAdapter({
      getCatalog: vi.fn(async () => view()),
      refreshCatalog: vi.fn(async () => view()),
      saveCatalogAutoRefresh,
    });
    render(<AiConfigProfiles adapter={adapter} scope="platform" testIdPrefix="catalog" />);

    await waitFor(() => expect(screen.getByTestId('catalog-catalog')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('catalog-catalog-origin').textContent).toContain('本地缓存'));

    // 平台范围区块顺序：生成设置 → 配额限制 → 模型目录维护 → 模型配置，操作按钮归属模型配置。
    const ids = ['catalog-generation-settings', 'catalog-quota-settings', 'catalog-catalog', 'catalog-model-settings'];
    const nodes = ids.map((id) => screen.getByTestId(id));
    for (let index = 0; index < nodes.length - 1; index += 1) {
      expect(nodes[index]!.compareDocumentPosition(nodes[index + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByTestId('catalog-model-settings').contains(screen.getByTestId('catalog-save'))).toBe(true);
    expect(screen.getByTestId('catalog-model-settings').contains(screen.getByTestId('catalog-test'))).toBe(true);
    expect(screen.getByTestId('catalog-catalog').contains(screen.getByTestId('catalog-catalog-refresh'))).toBe(true);

    const autoSwitch = screen.getByTestId('catalog-catalog-auto-enabled') as HTMLInputElement;
    expect(autoSwitch.checked).toBe(true);
    const interval = screen.getByTestId('catalog-catalog-auto-interval') as HTMLInputElement;
    expect(interval.value).toBe('24');

    // 非法间隔：不调用保存接口并提示范围。
    fireEvent.change(interval, { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('catalog-catalog-save-auto'));
    await waitFor(() =>
      expect(screen.getByTestId('catalog-catalog-error').textContent).toContain('1–168 之间的整数小时'),
    );
    expect(saveCatalogAutoRefresh).not.toHaveBeenCalled();

    // 合法修改并保存成功。
    fireEvent.change(interval, { target: { value: '12' } });
    fireEvent.click(screen.getByTestId('catalog-catalog-save-auto'));
    await waitFor(() =>
      expect(saveCatalogAutoRefresh).toHaveBeenCalledWith({ enabled: true, intervalHours: 12 }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('catalog-catalog-auto-status').textContent).toContain('已开启（每 12 小时）'),
    );
    expect(screen.getByTestId('catalog-catalog-notice').textContent).toContain('每 12 小时更新一次');

    // 关闭自动更新并保存。
    fireEvent.click(autoSwitch);
    expect(autoSwitch.checked).toBe(false);
    expect((screen.getByTestId('catalog-catalog-auto-interval') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('catalog-catalog-save-auto'));
    await waitFor(() =>
      expect(saveCatalogAutoRefresh).toHaveBeenLastCalledWith({ enabled: false, intervalHours: 12 }),
    );
  });

  it('更新失败时保留当前目录并展示错误', async () => {
    const refreshCatalog = vi.fn(async () => {
      throw new Error('模型目录源返回 HTTP 503，当前继续使用已有目录。');
    });
    const adapter = makeAdapter({
      getCatalog: vi.fn(async () => view()),
      refreshCatalog,
    });
    render(<AiConfigProfiles adapter={adapter} scope="platform" testIdPrefix="catalog" />);
    await waitFor(() => expect(screen.getByTestId('catalog-catalog-origin').textContent).toContain('本地缓存'));
    fireEvent.click(screen.getByTestId('catalog-catalog-refresh'));
    await waitFor(() =>
      expect(screen.getByTestId('catalog-catalog-error').textContent).toContain('HTTP 503'),
    );
    expect(screen.getByTestId('catalog-catalog-origin').textContent).toContain('本地缓存');
    expect(screen.getByTestId('catalog-catalog-counts').textContent).toContain('1 个模型');
    expect((screen.getByTestId('catalog-catalog-refresh') as HTMLButtonElement).disabled).toBe(false);
  });

  it('个人范围只读取目录用于表单选项，不渲染管理员维护入口', async () => {
    const getCatalog = vi.fn(async () => view());
    const adapter = makeAdapter({
      getCatalog,
      refreshCatalog: vi.fn(async () => view()),
      saveCatalogAutoRefresh: vi.fn(async () => view()),
    });
    render(<AiConfigProfiles adapter={adapter} scope="personal" testIdPrefix="catalog" />);
    await waitFor(() => expect(getCatalog).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('catalog-model-settings')).toBeTruthy();
    expect(screen.queryByTestId('catalog-catalog')).toBeNull();
    expect(screen.queryByTestId('catalog-catalog-refresh')).toBeNull();
    expect(screen.queryByTestId('catalog-catalog-save-auto')).toBeNull();
    expect(screen.getByTestId('catalog-model-settings').contains(screen.getByTestId('catalog-save'))).toBe(true);
  });
});
