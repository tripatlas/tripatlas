/**
 * 极简 DOM 桩：用于在 Node 里**真实执行**导出 HTML 内联的运行时脚本，
 * 验证「导出的 HTML 自包含、能独立渲染」（上传 HTML 与 App 数据的双向同步（谁是真源） / 同源渲染原则 同源原则）。
 *
 * 只实现运行时脚本真正用到的那几个 API，不追求通用：
 * `getElementById` / `querySelectorAll` / `innerHTML` / `textContent` /
 * `classList` / `addEventListener` / `dispatchEvent`。
 */

/** 桩元素。 */
export interface StubElement {
  id: string;
  innerHTML: string;
  textContent: string;
  classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
    toggle(name: string, force?: boolean): boolean;
  };
  attributes: Record<string, string>;
  listeners: Record<string, Array<(event: unknown) => void>>;
  addEventListener(type: string, handler: (event: unknown) => void): void;
  dispatchEvent(type: string, event?: unknown): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  querySelectorAll(selector: string): StubElement[];
  appendChild(child: StubElement): void;
  children: StubElement[];
}

/** 创建一个桩元素。 */
export function createElement(id = ''): StubElement {
  const classes = new Set<string>();
  const element: StubElement = {
    id,
    innerHTML: '',
    textContent: '',
    attributes: {},
    listeners: {},
    children: [],
    classList: {
      add(name) {
        classes.add(name);
      },
      remove(name) {
        classes.delete(name);
      },
      contains(name) {
        return classes.has(name);
      },
      toggle(name, force) {
        const next = force ?? !classes.has(name);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
    },
    addEventListener(type, handler) {
      const list = element.listeners[type] ?? [];
      list.push(handler);
      element.listeners[type] = list;
    },
    dispatchEvent(type, event) {
      for (const handler of element.listeners[type] ?? []) handler(event ?? { type });
    },
    getAttribute(name) {
      return element.attributes[name] ?? null;
    },
    setAttribute(name, value) {
      element.attributes[name] = value;
    },
    querySelectorAll() {
      return [];
    },
    appendChild(child) {
      element.children.push(child);
    },
  };
  return element;
}

/** 极简 document / window。 */
export interface MiniDom {
  document: {
    getElementById(id: string): StubElement | null;
    querySelectorAll(selector: string): StubElement[];
    dispatchEvent(type: string, event?: unknown): void;
  };
  window: {
    dispatchEvent(type: string, event?: unknown): void;
    __TRIP_MAP_DATA__?: unknown;
  };
  CustomEvent: new (type: string, init?: { detail?: unknown }) => unknown;
  Event: new (type: string) => unknown;
  /** 已注册的元素（按 id 索引）。 */
  elements: Map<string, StubElement>;
}

/**
 * 创建极简 DOM。
 *
 * @param elementIds 需要预先创建的��素 id（其余 id 返回 null）
 * @param scriptContents id → 脚本文本内容（用于 `textContent`）
 */
export function createMiniDom(
  elementIds: readonly string[] = [],
  scriptContents: Record<string, string> = {},
): MiniDom {
  const elements = new Map<string, StubElement>();
  for (const id of elementIds) {
    const element = createElement(id);
    element.textContent = scriptContents[id] ?? '';
    elements.set(id, element);
  }

  const documentStub = {
    getElementById(id: string): StubElement | null {
      return elements.get(id) ?? null;
    },
    querySelectorAll(): StubElement[] {
      return [];
    },
    dispatchEvent(): void {
      /* 桩环境无需派发 */
    },
  };

  const windowStub = {
    dispatchEvent(): void {
      /* 桩环境无需派发 */
    },
    __TRIP_MAP_DATA__: undefined as unknown,
  };

  return {
    document: documentStub,
    window: windowStub,
    CustomEvent: class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    Event: class {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    },
    elements,
  };
}

/**
 * 在极简 DOM 里执行一段脚本源码。
 *
 * @param script 脚本文本
 * @param dom 极简 DOM
 */
export function runScript(script: string, dom: MiniDom): void {
  const factory = new Function('document', 'window', 'CustomEvent', 'Event', script);
  factory(dom.document, dom.window, dom.CustomEvent, dom.Event);
}

/**
 * 从 HTML 中取出某个 `<script type="application/json" id="...">` 的内容。
 */
export function extractScriptContent(html: string, id: string): string {
  const re = new RegExp(
    `<script[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    'i',
  );
  return re.exec(html)?.[1] ?? '';
}

/**
 * 从 HTML 中取出某个 `<script id="...">` 的内容（运行时脚本）。
 */
export function extractInlineScript(html: string, id: string): string {
  return extractScriptContent(html, id);
}
