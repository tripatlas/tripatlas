import '../helpers/zlib-zstd-shim.js';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { bindChipRail, chipRailDesktop, renderTripHtml } from '../../src/renderer/index.js';
import { loadReferenceTrip } from '../helpers/fixture.js';

/** 模拟布局和输入能力，原生滚动与真实尺寸由双端视觉验收覆盖。 */
function mount(desktop = true, width = 120) {
  const { window } = new JSDOM('<section><div><button>全部</button><button>第一天</button></div></section>');
  const media = Object.assign(new window.EventTarget(), { matches: desktop });
  Object.defineProperty(window, 'matchMedia', { value: () => media });
  const frame = window.document.querySelector('section')!;
  const bar = frame.querySelector('div')!;
  const chip = bar.querySelector('button')!;
  // jsdom 合成事件没有浏览器的活动指针表。
  bar.setPointerCapture = vi.fn();
  Object.defineProperty(frame, 'clientWidth', { value: width });
  Object.defineProperties(bar, { clientWidth: { value: width }, scrollWidth: { value: 300 } });
  const dispose = bindChipRail(bar, chipRailDesktop);
  const wheel = (deltaY: number, ctrlKey = false) => chip.dispatchEvent(
    new window.WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ctrlKey }),
  );
  const drag = (pointerType: string, distance: number) => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      chip.dispatchEvent(new window.PointerEvent(type, {
        bubbles: true, buttons: type === 'pointerup' ? 0 : 1, pointerType,
        clientX: type === 'pointerdown' ? 100 : 100 - distance,
      }));
    }
    chip.dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 }));
  };
  return { frame, bar, chip, wheel, drag, dispose, toMobile() {
    media.matches = false;
    media.dispatchEvent(new window.Event('change'));
  } };
}

describe('横向选项栏', () => {
  it('导出的预算日期和类型都支持键盘切换，焦点与选中项一致', () => {
    const { window } = new JSDOM(renderTripHtml(loadReferenceTrip()), { runScripts: 'outside-only' });
    const doc = window.document;
    window.eval(doc.getElementById('trip-renderer')!.textContent!);
    doc.getElementById('tab-cost')!.click();
    for (const id of ['costdaybar', 'costtypebar']) {
      const bar = doc.getElementById(id)!;
      const first = bar.querySelector('button')!;
      first.focus();
      first.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
      expect(doc.activeElement).toBe(bar.lastElementChild);
      expect(bar.querySelector('[aria-pressed="true"]')).toBe(bar.lastElementChild);
      expect(first.getAttribute('aria-pressed')).toBe('false');
    }
    window.close();
  });

  it('溢出才显示箭头，按页移动不改选中；滚轮只在可移动方向拦截，保留缩放', () => {
    expect(mount(true, 300).frame.querySelectorAll('button')).toHaveLength(2);
    const { frame, bar, wheel, dispose } = mount();
    const back = frame.querySelector<HTMLButtonElement>('[aria-label="向左滚动"]')!;
    const forward = frame.querySelector<HTMLButtonElement>('[aria-label="向右滚动"]')!;
    const select = vi.fn();
    bar.addEventListener('click', select);
    expect(back.disabled).toBe(true);
    expect(wheel(-20)).toBe(true);
    expect(wheel(20, true)).toBe(true);
    expect(bar.scrollLeft).toBe(0);
    forward.click();
    expect(bar.scrollLeft).toBeGreaterThan(0);
    expect(back.disabled).toBe(false);
    expect(select).not.toHaveBeenCalled();
    expect(wheel(200)).toBe(false);
    expect(bar.scrollLeft).toBe(180);
    expect(forward.disabled).toBe(true);
    expect(wheel(20)).toBe(true);
    expect(wheel(-10)).toBe(false);
    expect(bar.scrollLeft).toBe(170);
    dispose();
    expect(wheel(-10)).toBe(true);
    expect(frame.querySelectorAll('button')).toHaveLength(2);
  });

  it('鼠标拖动不触发选择，小幅抖动和后续点击正常；触摸不由脚本接管', () => {
    const { chip, bar, drag } = mount();
    const select = vi.fn();
    chip.addEventListener('click', select);
    drag('mouse', 60);
    expect(bar.scrollLeft).toBe(60);
    expect(select).not.toHaveBeenCalled();
    drag('mouse', 2);
    expect(select).toHaveBeenCalledOnce();
    drag('touch', 60);
    expect(bar.scrollLeft).toBe(60);
  });

  it('手机初次打开和从桌面切换均不显示箭头，也不拦截滚轮', () => {
    expect(mount(false).frame.querySelectorAll('button')).toHaveLength(2);
    const { frame, wheel, toMobile } = mount();
    toMobile();
    expect(frame.querySelectorAll('button')).toHaveLength(2);
    expect(wheel(50)).toBe(true);
  });
});
