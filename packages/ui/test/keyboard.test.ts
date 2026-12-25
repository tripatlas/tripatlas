// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isTextEntry, NON_TEXT_INPUT_TYPES } from '../src/online/lib/keyboard.js';

describe('isTextEntry：软键盘态只认真实文本输入', () => {
  it('页签 / 单选 / 复选 / 按钮 / 隐藏域等非文本 input 不触发键盘态', () => {
    for (const type of ['radio', 'checkbox', 'button', 'submit', 'reset', 'hidden', 'file', 'image', 'range', 'color']) {
      const input = document.createElement('input');
      input.type = type;
      expect(isTextEntry(input), `input[type=${type}]`).toBe(false);
    }
    // 行程页签（每日行程 / 预算 / 总览与提醒）就是 radio：切换页签不得被当成软键盘弹出。
    expect(NON_TEXT_INPUT_TYPES.has('radio')).toBe(true);
  });

  it('文本类 input / textarea / contentEditable 才触发；只读或禁用不算', () => {
    const text = document.createElement('input');
    text.type = 'text';
    expect(isTextEntry(text)).toBe(true);
    text.disabled = true;
    expect(isTextEntry(text)).toBe(false);

    const search = document.createElement('input');
    search.type = 'search';
    expect(isTextEntry(search)).toBe(true);

    const area = document.createElement('textarea');
    expect(isTextEntry(area)).toBe(true);
    area.readOnly = true;
    expect(isTextEntry(area)).toBe(false);

    const editable = document.createElement('div');
    Object.defineProperty(editable, 'isContentEditable', { configurable: true, value: true });
    expect(isTextEntry(editable)).toBe(true);

    expect(isTextEntry(null)).toBe(false);
    expect(isTextEntry(document.createElement('button'))).toBe(false);
  });
});
