/**
 * 软键盘 / 文本输入判定（「软键盘弹出时才临时收起底栏」的唯一口径）。
 * ---------------------------------------------------------------
 * 真实软键盘只由「会拉起键盘的文本输入空间」聚焦触发：
 * - textarea（非只读 / 非禁用）；
 * - 文本类 input（排除 radio / checkbox / button / hidden 等非文本类型，非只读 / 非禁用）；
 * - contentEditable 元素。
 * 页签 radio、复选、按钮、自动聚焦的弹层控件都不会拉起软键盘，不得触发键盘态。
 */

/** 不会拉起软键盘的 input type。 */
export const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  'radio',
  'checkbox',
  'button',
  'submit',
  'reset',
  'hidden',
  'file',
  'image',
  'range',
  'color',
]);

/** 该元素聚焦时是否会拉起真实软键盘（文本输入空间）。 */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly && !target.disabled;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(target.type) && !target.readOnly && !target.disabled;
  }
  return target.isContentEditable === true;
}

/** 可视视口是否真的被软键盘压矮（不能只看焦点，避免页签 / 按钮误判）。 */
export function isViewportShrunkByKeyboard(): boolean {
  const viewport = window.visualViewport;
  if (!viewport) return false;
  return window.innerHeight - viewport.height > 120;
}
