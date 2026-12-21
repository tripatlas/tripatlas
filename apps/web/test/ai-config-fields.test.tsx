/**
 * AI 配置字段：服务商分类与排序、从供应商拉取模型并下拉选择。
 */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { AI_PRESETS, AiConfigFields, DEFAULT_AI_FORM_GENERATION, type AiFormValue } from '@tripatlas/ui/online';
import type { AiModelOption } from '../src/services/http/ai';

function Harness({
  initial,
  onListModels,
}: {
  initial?: Partial<AiFormValue>;
  onListModels: (input: { protocol: AiFormValue['protocol']; base_url: string; api_key?: string }) => Promise<AiModelOption[]>;
}): JSX.Element {
  const [value, setValue] = useState<AiFormValue>({
    protocol: 'openai_chat',
    base_url: 'https://opencode.ai/inference/openai/v1',
    model: '',
    api_key: 'sk-test',
    ...DEFAULT_AI_FORM_GENERATION,
    ...initial,
  });
  return (
    <AiConfigFields
      value={value}
      onChange={(patch) => setValue((prev) => ({ ...prev, ...patch }))}
      hasSavedKey={false}
      keyHint={null}
      testIdPrefix="test-ai"
      onListModels={onListModels}
    />
  );
}

describe('AI 配置字段', () => {
  it('服务商按 模型厂商 → 聚合与托管平台 → 自定义 分组，组内按名称排序', () => {
    const order = ['vendor', 'aggregator', 'custom'];
    const categories = AI_PRESETS.map((preset) => preset.category);
    expect(categories).toEqual([...categories].sort((a, b) => order.indexOf(a) - order.indexOf(b)));

    for (const category of order) {
      const labels = AI_PRESETS.filter((preset) => preset.category === category).map((preset) => preset.label);
      expect(labels, category).toEqual([...labels].sort((a, b) => a.localeCompare(b, 'zh-CN')));
    }
    const openCode = AI_PRESETS.find((preset) => preset.id === 'opencode');
    expect(openCode).toMatchObject({
      category: 'aggregator',
      protocol: 'openai_chat',
      base_url: 'https://opencode.ai/inference/openai/v1',
    });
    expect(openCode?.base_urls).toEqual(
      expect.arrayContaining([
        'https://opencode.ai/inference/anthropic/v1',
        'https://opencode.ai/inference/google/v1beta',
      ]),
    );
    expect(
      AI_PRESETS.some(
        (preset) =>
          preset.id === 'opencode-go' &&
          preset.category === 'aggregator' &&
          preset.protocol === 'openai_chat' &&
          preset.base_url === 'https://opencode.ai/inference/go/openai/v1',
      ),
    ).toBe(true);
    expect(AI_PRESETS.some((preset) => preset.id === 'xai' && preset.category === 'vendor')).toBe(true);
    expect(AI_PRESETS.some((preset) => preset.id === 'groq' && preset.category === 'aggregator')).toBe(true);
  });

  it('获取模型后显示下拉，选择带协议与入口地址的模型会同步切换', async () => {
    const onListModels = vi.fn(async () => [
      {
        id: 'claude-sonnet-5',
        label: 'Claude Sonnet 5',
        protocol: 'anthropic_messages' as const,
        base_url: 'https://opencode.ai/inference/anthropic/v1',
      },
      {
        id: 'deepseek-v4.1-flash',
        label: 'DeepSeek V4.1 Flash',
        protocol: 'openai_chat' as const,
        base_url: 'https://opencode.ai/inference/openai/v1',
      },
    ]);
    render(<Harness onListModels={onListModels} />);

    fireEvent.click(screen.getByTestId('test-ai-fetch-models'));
    await waitFor(() => expect(screen.getByTestId('test-ai-models-status')).toBeTruthy());
    expect(onListModels).toHaveBeenCalledWith({
      protocol: 'openai_chat',
      base_url: 'https://opencode.ai/inference/openai/v1',
      api_key: 'sk-test',
    });

    const select = screen.getByRole('combobox', { name: '从列表选择模型' });
    fireEvent.mouseDown(select);
    const listbox = await screen.findByRole('listbox');
    fireEvent.click(within(listbox).getByText('Claude Sonnet 5（claude-sonnet-5）'));

    expect((screen.getByTestId('test-ai-model') as HTMLInputElement).value).toBe('claude-sonnet-5');
    expect((screen.getByTestId('test-ai-protocol') as HTMLInputElement).value).toBe('anthropic_messages');
    expect((screen.getByTestId('test-ai-base-url') as HTMLInputElement).value).toBe(
      'https://opencode.ai/inference/anthropic/v1',
    );
    expect((screen.getByTestId('test-ai-preset') as HTMLInputElement).value).toBe('opencode');
    expect(screen.getByTestId('test-ai-models-status')).toBeTruthy();

    fireEvent.mouseDown(select);
    const reopened = await screen.findByRole('listbox');
    fireEvent.click(within(reopened).getByText('DeepSeek V4.1 Flash（deepseek-v4.1-flash）'));
    expect((screen.getByTestId('test-ai-model') as HTMLInputElement).value).toBe('deepseek-v4.1-flash');
    expect((screen.getByTestId('test-ai-protocol') as HTMLInputElement).value).toBe('openai_chat');
    expect((screen.getByTestId('test-ai-base-url') as HTMLInputElement).value).toBe(
      'https://opencode.ai/inference/openai/v1',
    );
  });

  it('获取失败显示错误且保留手填模型输入', async () => {
    const onListModels = vi.fn(async () => {
      throw new Error('AI 服务鉴权失败，请检查 API Key');
    });
    render(<Harness initial={{ model: 'manual-model' }} onListModels={onListModels} />);

    fireEvent.click(screen.getByTestId('test-ai-fetch-models'));
    await waitFor(() => expect(screen.getByTestId('test-ai-models-error').textContent).toContain('鉴权失败'));
    expect((screen.getByTestId('test-ai-model') as HTMLInputElement).value).toBe('manual-model');
    expect(screen.queryByRole('combobox', { name: '从列表选择模型' })).toBeNull();
  });
});
