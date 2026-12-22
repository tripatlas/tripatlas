// @vitest-environment jsdom
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  AiConfigFields,
  DEFAULT_AI_FORM_GENERATION,
  type AiFormValue,
} from '../src/online/components/AiConfigFields.js';

afterEach(cleanup);

function Harness({ initial }: { initial: AiFormValue }): JSX.Element {
  const [value, setValue] = useState(initial);
  return (
    <AiConfigFields
      value={value}
      onChange={(patch) => setValue((prev) => ({ ...prev, ...patch }))}
      hasSavedKey={false}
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

describe('AI 配置字段 · 思考强度随服务商与模型动态变化', () => {
  it('未知服务商仅允许跟随默认，选择已知网关后开放对应档位', () => {
    render(<Harness initial={baseForm({ base_url: 'https://custom.example.com/v1', model: 'gpt-5' })} />);
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    expect(selectedLabel('t-reasoning-effort')).toBe('跟随模型供应商（默认）');
    expect(screen.getByText(/未声明统一的思考强度选项/)).toBeTruthy();

    fireEvent.change(screen.getByTestId('t-base-url'), {
      target: { value: 'https://opencode.ai/inference/go/openai/v1' },
    });
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'deepseek-v4.1-flash' } });
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'high']);

    fireEvent.change(screen.getByTestId('t-reasoning-effort'), { target: { value: 'none' } });
    expect(select.value).toBe('none');

    // 同网关其他模型支持全部档位时保留已选 none。
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'other-model' } });
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'medium', 'high']);
    expect(select.value).toBe('none');

    // OpenCode 按量入口同样开放思考强度。
    fireEvent.change(screen.getByTestId('t-base-url'), {
      target: { value: 'https://opencode.ai/inference/openai/v1' },
    });
    fireEvent.change(screen.getByTestId('t-model'), { target: { value: 'deepseek-v4.1-flash' } });
    expect(select.disabled).toBe(false);
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'high']);
    expect(select.value).toBe('none');
  });

  it('切换协议到不支持统一参数的协议时回退供应商默认并禁用选择', () => {
    render(
      <Harness
        initial={baseForm({
          protocol: 'openai_chat',
          base_url: 'https://opencode.ai/inference/go/openai/v1',
          model: 'deepseek-v4.1-flash',
          reasoning_effort: 'high',
        })}
      />,
    );
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.value).toBe('high');

    // 手动把地址改到不支持统一思考强度的服务商时同样回退。
    fireEvent.change(screen.getByTestId('t-base-url'), { target: { value: 'https://custom.example.com/v1' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
    expect(selectedLabel('t-reasoning-effort')).toBe('跟随模型供应商（默认）');
  });

  it('保存过的当前模型不支持档位会归一化显示为默认', () => {
    render(
      <Harness
        initial={baseForm({
          base_url: 'https://opencode.ai/inference/go/openai/v1',
          model: 'deepseek-v4.1-flash',
          reasoning_effort: 'medium',
        })}
      />,
    );
    const select = screen.getByTestId('t-reasoning-effort') as HTMLInputElement;
    expect(select.value).toBe('provider_default');
    expect(optionValues('t-reasoning-effort')).toEqual(['provider_default', 'none', 'low', 'high']);

    fireEvent.change(screen.getByTestId('t-protocol'), { target: { value: 'anthropic_messages' } });
    expect(select.disabled).toBe(true);
    expect(select.value).toBe('provider_default');
  });

  it('自动最大输出说明与当前预算常量保持一致', () => {
    render(<Harness initial={baseForm()} />);
    expect(screen.getByText(/1–7 天 24576 \/ 8–15 天 32768 \/ 16 天以上 49152/)).toBeTruthy();
    expect(screen.getByText(/low \+8192、medium \+12288、high 或供应商默认 \+16384/)).toBeTruthy();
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
