import { describe, expect, it } from 'vitest';

import {
  AppError,
  cleanApiKey,
  isAiProtocol,
  keyHintOf,
  parseModel,
  parseProtocol,
} from '../src/index.js';

function expectValidation(work: () => unknown, messagePart: string, detailsPart?: string): void {
  try {
    work();
    throw new Error('expected validation error');
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe('VALIDATION');
    expect(appError.message).toContain(messagePart);
    if (detailsPart) expect(JSON.stringify(appError.details)).toContain(detailsPart);
  }
}

describe('共享核心 AI 配置规则', () => {
  it('协议收窄并去除空白', () => {
    expect(isAiProtocol('openai_chat')).toBe(true);
    expect(isAiProtocol('unknown')).toBe(false);
    expect(parseProtocol('  anthropic_messages  ')).toBe('anthropic_messages');
    expectValidation(() => parseProtocol('unknown'), '不支持的 AI 协议', '可选值');
  });

  it('模型名拒绝空值、超长与空白/控制字符', () => {
    expect(parseModel('  gpt-4o-mini ')).toBe('gpt-4o-mini');
    expectValidation(() => parseModel('   '), '模型名称不合法', '长度 1–200');
    expectValidation(() => parseModel('a'.repeat(201)), '模型名称不合法', '长度 1–200');
    expectValidation(() => parseModel('gpt 4'), '模型名称不合法', '不能包含空白或控制字符');
    expectValidation(() => parseModel('gpt\u00074'), '模型名称不合法', '不能包含空白或控制字符');
  });

  it('API Key 空白视为未填写，超长或控制字符报错', () => {
    expect(cleanApiKey(undefined)).toBeUndefined();
    expect(cleanApiKey('   ')).toBeUndefined();
    expect(cleanApiKey('  sk-test-key  ')).toBe('sk-test-key');
    expectValidation(() => cleanApiKey('x'.repeat(4097)), 'API Key 格式不合法', 'api_key');
    expectValidation(() => cleanApiKey('sk\nkey'), 'API Key 格式不合法', 'api_key');
  });

  it('Key 提示只在长度足够时暴露末四位', () => {
    expect(keyHintOf('sk-12345678')).toBe('••••5678');
    expect(keyHintOf('short')).toBe('••••');
  });
});
