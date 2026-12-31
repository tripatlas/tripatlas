// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createAiCatalog } from '@tripatlas/core';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  type AiConfigFieldsProps,
  type AiFormValue,
} from '../src/online/components/AiConfigFields.js';

afterEach(cleanup);

function Harness({
  initial,
  onValue,
  onListModels,
  catalog,
}: {
  initial: AiFormValue;
  onValue?: (value: AiFormValue) => void;
  onListModels?: AiConfigFieldsProps['onListModels'];
  catalog?: AiConfigFieldsProps['catalog'];
}): JSX.Element {
  const [value, setValue] = useState(initial);
  onValue?.(value);
  return (
    <AiConfigFields
      value={value}
      onChange={(patch) => setValue((prev) => ({ ...prev, ...patch }))}
      hasSavedKey={Boolean(onListModels)}
      onListModels={onListModels}
      catalog={catalog}
      keyHint={null}
      testIdPrefix="t"
    />
  );
}

function baseForm(overrides: Partial<AiFormValue> = {}): AiFormValue {
  return {
    protocol: 'openai_chat',
    base_url: '',
    model: '',
    api_key: '',
    ...DEFAULT_AI_FORM_GENERATION,
    ...overrides,
  };
}

function optionValues(testId: string): string[] {
  const combobox = screen.getByTestId(testId).closest('.MuiInputBase-root')?.querySelector<HTMLElement>('[role="combobox"]');
  if (!combobox) throw new Error(`未找到下拉控件：${testId}`);
  fireEvent.mouseDown(combobox);
  const lists = document.querySelectorAll<HTMLElement>('.MuiMenu-list');
  const list = lists[lists.length - 1];
  if (!list) throw new Error(`未打开下拉菜单：${testId}`);
  const values = Array.from(list.querySelectorAll<HTMLElement>('[role="option"]')).map(
    (option) => option.getAttribute('data-value') ?? '',
  );
  const backdrops = document.querySelectorAll<HTMLElement>('.MuiModal-backdrop');
  const backdrop = backdrops[backdrops.length - 1];
  if (backdrop) fireEvent.click(backdrop);
  return values;
}

function selectedLabel(testId: string): string {
  return (
    screen
      .getByTestId(testId)
      .closest('.MuiInputBase-root')
      ?.querySelector('.MuiSelect-select')?.textContent ?? ''
  );
}

const GO_DEEPSEEK_URL = 'https://opencode.ai/inference/go/openai/v1';
const ZEN_DEEPSEEK_URL = 'https://opencode.ai/inference/openai/v1';
const CUSTOM_URL = 'https://custom.example.com/v1';

function expectDefault(label: string): void {
  expect(screen.getByText(`思考强度：${label}`).closest('summary')).toBeTruthy();
  expect(selectedLabel('t-reasoning-effort')).toBe(label);
  expect(screen.getByTestId<HTMLInputElement>('t-reasoning-effort').value).toBe('provider_default');
}

describe('AI 配置字段 · 思考强度默认值', () => {
  it('目录加载后摘要和下拉使用同一别名，站点声明优先于推测', async () => {
    const initial = baseForm({ base_url: CUSTOM_URL, model: 'route-1' });
    const catalog = createAiCatalog({
      v: 1, source: 'https://catalog.test', fetchedAt: '2026-12-29T00:00:00.000Z',
      signatures: ['effort:medium,high'],
      providers: [{ id: 'relay', api: CUSTOM_URL, models: { 'route-1': [0, 4096, 'openai/gpt-8.1-sol'] } }],
    });
    const props = { initial, onListModels: async () => [{ id: 'route-1', default_reasoning_effort: 'high' }] };
    const view = render(<Harness {...props} />);
    expectDefault('默认（由服务商决定）');
    view.rerender(<Harness {...props} catalog={catalog} />);
    expectDefault('默认（推测：中）');
    fireEvent.click(screen.getByTestId('t-fetch-models'));
    await screen.findByTestId('t-models-status');
    expectDefault('默认（高）');
  });
  it('摘要和选项随模型与地址更新，手动选档仍可查看默认值', () => {
    render(<Harness initial={baseForm({ base_url: 'https://api.openai.com/v1' })} />);
    expectDefault('默认');
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'gpt-5' } });
    expectDefault('默认（中）');
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'gpt-5.2' } });
    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: CUSTOM_URL } });
    expectDefault('默认（原厂参考：关闭）');
    const select = screen.getByTestId('t-reasoning-effort');
    fireEvent.click(select.closest('details')!.querySelector('summary')!);
    fireEvent.change(select, { target: { value: 'high' } });
    expect(screen.getByText(/思考强度：高（high） · 输出 自动/)).toBeTruthy();
    fireEvent.mouseDown(select.parentElement!.querySelector('[role="combobox"]')!);
    fireEvent.click(screen.getByRole('option', { name: '默认（原厂参考：关闭）' }));
    expectDefault('默认（原厂参考：关闭）');
  });

  it('站点声明仅匹配当前模型和入口，旧地址的迟到响应不覆盖新列表，更换凭据即清空', async () => {
    const initial = baseForm({ base_url: CUSTOM_URL, model: 'private' });
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    render(<Harness initial={initial} onListModels={async ({ base_url }) => {
      if (base_url === CUSTOM_URL) {
        await pending;
        return [{ id: 'private', default_reasoning_effort: 'low' }];
      }
      return [
        { id: 'private', default_reasoning_effort: 'high' },
        { id: 'other', base_url: CUSTOM_URL, default_reasoning_effort: 'medium' },
      ];
    }} />);
    const fetch = screen.getByTestId('t-fetch-models');
    fireEvent.click(fetch);
    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: 'https://new.example.com/v1' } });
    fireEvent.click(fetch);
    await screen.findByTestId('t-models-status');
    await act(async () => { finish(); });
    expectDefault('默认（高）');
    for (const model of ['Private', 'prefix/private', 'other']) {
      fireEvent.change(screen.getByTestId('t-model'), { target: { value: model } });
      expectDefault('默认（由服务商决定）');
    }
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'private' } });
    expectDefault('默认（高）');
    fireEvent.change(screen.getByTestId('t-api-key'), { target: { value: 'replacement' } });
    expectDefault('默认（由服务商决定）');
    expect(screen.queryByTestId('t-models-status')).toBeNull();
  });
});

describe('AI 配置字段 · 思考强度随模型目录动态变化', () => {
  it.each(['gpt-5.2', 'openai/gpt-5.2'])('自定义地址的 %s 参考 OpenAI 原厂档位', (model) => {
    render(<Harness initial={baseForm({ base_url: CUSTOM_URL, model })} />);
    expect(screen.getByText(/参考 OpenAI/)).toBeTruthy();
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'medium', 'high', 'xhigh']);
  });

  it('自定义地址的未知模型允许手动选择，切到已收录地址后仅提供目录档位', () => {
    render(<Harness initial={baseForm({ base_url: CUSTOM_URL, model: 'custom-unlisted-model' })} />);
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.disabled).toBe(false);
    expect(select.value).toBe('provider_default');
    expectDefault('默认（由服务商决定）');
    expect(screen.getByText(/手动/)).toBeTruthy();
    expect(optionValues('t-reasoning-effort')).toEqual([
      'provider_default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max',
    ]);
    fireEvent.change(select, { target: { value: 'minimal' } });
    expect(select.value).toBe('minimal');

    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: GO_DEEPSEEK_URL } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'deepseek-v4.1-flash' } });
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'low', 'high', 'max']);
    expect(screen.getByText(/档位来自模型目录/)).toBeTruthy();

    fireEvent.change(screen.getByTestId('t-reasoning-effort'), { target: { value: 'max' } });
    expect(select.value).toBe('max');
    expect(selectedLabel('t-reasoning-effort')).toBe('最高（max）');

    // 切到仅声明 toggle 的模型：已选 max 失效，回退默认并提示。
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'minimax-m3' } });
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none']);
    expect(select.value).toBe('provider_default');
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('最高（max）');
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('已回退为跟随模型供应商默认');

    fireEvent.change(screen.getByTestId('t-reasoning-effort'), { target: { value: 'none' } });
    expect(select.value).toBe('none');
    expect(screen.queryByTestId('t-reasoning-reset')).toBeNull();

    // 切到目录未收录的模型：none 失效并回退，不再套用同网关其他模型的档位。
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'other-model' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    expect(screen.getByText(/模型目录未收录当前模型/)).toBeTruthy();
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('关闭思考（none）');

    // OpenCode 按量入口的同一模型带 toggle，额外提供 none。
    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: ZEN_DEEPSEEK_URL } });
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'deepseek-v4.1-flash' } });
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'high', 'max']);
    expect(screen.queryByTestId('t-reasoning-reset')).toBeNull();
  });

  it.each([
    {
      preset: 'gemini', protocol: 'gemini_generate', model: 'gemini-3-flash-preview',
      options: ['provider_default', 'minimal', 'low', 'medium', 'high'],
    },
    {
      preset: 'anthropic', protocol: 'anthropic_messages', model: 'claude-opus-4-6',
      options: ['provider_default', 'none', 'low', 'medium', 'high', 'max'],
    },
  ])('$model 原生协议可按目录选档、切回默认，换到未收录模型时自动回退', ({ preset, protocol, model, options }) => {
    let latest = baseForm();
    render(<Harness initial={latest} onValue={(value) => { latest = value; }} />);
    fireEvent.change(screen.getByTestId('t-preset'), { target: { value: preset } });
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: model } });
    expect(latest.protocol).toBe(protocol);
    const select = screen.getByTestId<HTMLInputElement>('t-reasoning-effort');
    fireEvent.click(select.closest('details')!.querySelector('summary')!);
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(options);
    fireEvent.change(select, { target: { value: 'high' } });
    expect(latest.reasoning_effort).toBe('high');
    expect(selectedLabel('t-reasoning-effort')).toBe('高（high）');
    const effortHint = '调整响应投入，不会主动开启扩展思考。';
    if (protocol === 'anthropic_messages') {
      expect(screen.getByText(effortHint)).toBeTruthy();
      fireEvent.change(select, { target: { value: 'none' } });
      expect(selectedLabel('t-reasoning-effort')).toBe('关闭思考（none）');
      expect(latest.reasoning_effort).toBe('none');
    }
    expect(screen.queryByText(effortHint)).toBeNull();
    fireEvent.change(select, { target: { value: 'provider_default' } });
    expect(screen.queryByText(effortHint)).toBeNull();
    expect(latest.reasoning_effort).toBe('provider_default');
    expect(screen.queryByTestId('t-reasoning-reset')).toBeNull();

    fireEvent.change(select, { target: { value: 'high' } });
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'unlisted-model' } });
    expect(select.disabled).toBe(true);
    expect(latest.reasoning_effort).toBe('provider_default');
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('高（high）');
  });

  it.each([
    {
      protocol: 'anthropic_messages', effort: 'max',
      options: ['provider_default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      protocol: 'gemini_generate', effort: 'minimal',
      options: ['provider_default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    },
  ])('自定义网关的私有模型切到 $protocol 后可选档，重新挂载保留 $effort', ({ protocol, effort, options }) => {
    let latest = baseForm({ base_url: CUSTOM_URL, model: 'private-unlisted-model' });
    const { unmount } = render(<Harness initial={latest} onValue={(value) => { latest = value; }} />);
    fireEvent.change(screen.getByTestId('t-protocol'), { target: { value: protocol } });
    expect(latest.protocol).toBe(protocol);
    const select = screen.getByTestId<HTMLInputElement>('t-reasoning-effort');
    fireEvent.click(select.closest('details')!.querySelector('summary')!);
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(options);
    fireEvent.change(select, { target: { value: effort } });
    expect(latest).toMatchObject({ base_url: CUSTOM_URL, model: 'private-unlisted-model', reasoning_effort: effort });

    unmount();
    render(<Harness initial={latest} />);
    expect(screen.getByTestId<HTMLInputElement>('t-reasoning-effort').value).toBe(effort);
    expect(screen.queryByTestId('t-reasoning-reset')).toBeNull();
  });

  it('切换服务地址或预设后模型未收录时回退默认、禁用选择并提示', () => {
    render(
      <Harness
        initial={baseForm({
          protocol: 'openai_chat',
          base_url: GO_DEEPSEEK_URL,
          model: 'deepseek-v4.1-flash',
          reasoning_effort: 'high',
        })}
      />,
    );
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.value).toBe('high');
    expect(screen.queryByTestId('t-reasoning-reset')).toBeNull();

    // 已收录的 OpenAI 地址不提供该 DeepSeek 模型，不应套用自定义地址的手动档位。
    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: 'https://api.openai.com/v1' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    expectDefault('默认（由服务商决定）');
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('高（high）');

    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: GO_DEEPSEEK_URL } });
    fireEvent.change(screen.getByTestId('t-reasoning-effort'), { target: { value: 'max' } });
    fireEvent.change(screen.getByTestId('t-preset'), { target: { value: 'anthropic' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('最高（max）');
  });

  it('已保存但当前模型不支持的档位会回退默认、同步表单值并提示', () => {
    let latest = baseForm({
      base_url: GO_DEEPSEEK_URL,
      model: 'deepseek-v4.1-flash',
      reasoning_effort: 'medium',
    });
    render(<Harness initial={latest} onValue={(value) => { latest = value; }} />);
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.value).toBe('provider_default');
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'low', 'high', 'max']);
    expect(screen.getByTestId('t-reasoning-reset').textContent).toContain('中（medium）');
    expect(latest.reasoning_effort).toBe('provider_default');

    fireEvent.change(screen.getByTestId('t-preset'), { target: { value: 'gemini' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
  });

  it('自动最大输出说明与目录预留表、模型输出上限保持一致', () => {
    render(
      <Harness
        initial={baseForm({
          base_url: GO_DEEPSEEK_URL,
          model: 'deepseek-v4.1-flash',
        })}
      />,
    );
    expect(screen.getByText(/1–7 天 24576 \/ 8–15 天 32768 \/ 16 天以上 49152/)).toBeTruthy();
    expect(
      screen.getByText(/none \+0、minimal \+4096、low \+8192、medium \+12288、high \+16384、xhigh \+24576、max \+32768/),
    ).toBeTruthy();
    expect(screen.getByText(/供应商默认或未知档位 \+16384/)).toBeTruthy();
    expect(screen.getByText(/当前模型目录输出上限 384000 tokens/)).toBeTruthy();
  });

  it('高级生成参数折叠入口带明确的展开/收起按钮与箭头', () => {
    const { container } = render(<Harness initial={baseForm()} />);
    const summary = container.querySelector('.ta-config-advanced > summary');
    expect(summary?.querySelector('.ta-config-advanced__title')?.textContent).toBe('生成参数（高级）');
    const toggle = summary?.querySelector('.ta-config-advanced__toggle');
    expect(toggle?.textContent).toContain('展开');
    expect(toggle?.textContent).toContain('收起');
    expect(toggle?.querySelector('svg')).toBeTruthy();
  });

  it('高级生成参数统一使用平台 MUI 下拉与菜单', () => {
    const { container } = render(<Harness initial={baseForm()} />);
    expect(container.querySelector('select')).toBeNull();
    for (const testId of ['t-reasoning-effort', 't-max-tokens-mode', 't-timeout-mode']) {
      const root = screen.getByTestId(testId).closest('.MuiInputBase-root');
      expect(root?.querySelector('.MuiSelect-select')).toBeTruthy();
      expect(root?.querySelector('.MuiSelect-icon')).toBeTruthy();
    }
    expect(optionValues('t-max-tokens-mode')).toEqual(['auto', 'unlimited', 'custom']);
    expect(optionValues('t-timeout-mode')).toEqual(['auto', 'unlimited', 'custom']);
  });
});
