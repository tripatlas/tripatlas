/**
 * 共享 Esc 层级栈。
 *
 * 所有自定义弹层/地图拾取都通过本栈注册：document 只挂一个 capture 阶段监听，
 * Escape 只触发最后注册（最上层）的处理器，并阻止事件继续传播到其他监听或
 * MUI Modal 等组件。这样嵌套弹层/地图拾取时一次 Esc 不会同时关闭多个界面。
 */
import { useEffect, useRef } from 'react';

interface EscapeLayer {
  token: symbol;
  handler: () => void;
}

const layers: EscapeLayer[] = [];
let listening = false;

function onDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.repeat) return;
  const top = layers[layers.length - 1];
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  top.handler();
}

/** 压入一个 Esc 处理层；返回幂等的移除函数。 */
export function pushEscapeLayer(handler: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  const layer: EscapeLayer = { token: Symbol('escape-layer'), handler };
  layers.push(layer);
  if (!listening) {
    document.addEventListener('keydown', onDocumentKeyDown, true);
    listening = true;
  }
  return () => {
    const index = layers.findIndex((entry) => entry.token === layer.token);
    if (index >= 0) layers.splice(index, 1);
    if (layers.length === 0 && listening) {
      document.removeEventListener('keydown', onDocumentKeyDown, true);
      listening = false;
    }
  };
}

/** 当 `active` 为真时把 `handler` 注册为 Esc 栈的顶层；回调变化不会重新入栈。 */
export function useEscapeLayer(active: boolean, handler: () => void, id?: string): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (!active) return undefined;
    return pushEscapeLayer(() => handlerRef.current());
  }, [active, id]);
}
