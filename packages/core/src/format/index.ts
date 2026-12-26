/**
 * 格式化与日期工具（**纯函数，唯一实现**）。
 * ---------------------------------------------------------------
 * 【边界】这里只做「展示格式化」与「字符串/日期解析」：
 * - **不做任何业务计算**（分摊、结算、预算一律走 `../money` / `../split` / `../budget`）；
 * - **不碰平台 API**（没有 `document` / `localStorage` / 原生调用），
 * 因此 Node、浏览器、WebView 都能跑，可直接单测。
 *
 * 【为什么收进共享包】这些函数在 Web 与 App 里被各抄过一份：
 * `todayIso` / `daysBetween` / `parseYuanToCents` 至少各有 2–3 个副本，
 * 口径一旦漂移就是「同一笔账两端显示不同金额」这类最难查的 bug。
 * 判据很简单：**纯函数 + 两端都要用 → 进共享包**；
 * 依赖平台能力的（下载文件、原生分享）留在各自 app。
 */

/** 分 → 展示文本（¥1,234.56）。 */
export { formatCents as money } from '../money/index.js';

/** 元 → 展示文本（¥1,234）。 */
export { formatYuan as yuan } from '../money/index.js';

/**
 * 归一外部超链接：只接受绝对 `http:` / `https:` 地址，其余一律丢弃。
 *
 * 仅靠 HTML 转义挡不住 `javascript:` / `data:` / `vbscript:` 等伪协议，
 * 因此链接在进入 `href` 前必须经过这里的协议白名单（含相对地址与含控制字符的
 * 混淆写法一律拒绝）。返回去首尾空白后的原地址，非法输入返回 `undefined`。
 *
 * ⚠️ 本函数会被**内联**进渲染器运行时脚本，因此必须自包含：
 * 正则写成函数内字面量，不得引用模块级标识符。
 *
 * @param value 原始链接
 * @returns 可安全写入 `href` 的 http/https 地址，或 `undefined`
 */
export function sanitizeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // 浏览器解析 URL 前会剥离制表符/换行等控制字符，`java\nscript:` 这类写法必须先拒绝。
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return undefined;
  }
  const trimmed = value.trim();
  if (!/^https?:\/\/[^/\s?#]+(?:[/?#][^\s]*)?$/i.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * 生成一个本地唯一 id。
 *
 * 不依赖 `crypto.randomUUID`（非安全上下文/旧 WebView 上不存在）。
 *
 * @param prefix 前缀（如 `exp` / `mem`）
 */
export function newId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

/**
 * 截断长文本（超出时补省略号）。
 *
 * @param text 原文
 * @param max 最大长度（含省略号）
 */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * 把用户输入的「元」解析成「分」。
 *
 * 【为什么不用 `Number(text) * 100`】`0.29 * 100 = 28.999999999999996`；
 * 这里直接做**字符串级**拆分：整数部分 × 100 + 小数部分补零，全程整数运算。
 *
 * @param text 用户输入（`"12"` / `"12.5"` / `"12.50"`）
 * @returns 分（安全整数）；格式非法或越界时返回 null
 */
export function parseYuanToCents(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [yuanPart, centPart = ''] = trimmed.split('.');
  const yuanValue = Number(yuanPart);
  const centValue = Number(centPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(yuanValue) || !Number.isSafeInteger(centValue)) return null;
  const total = yuanValue * 100 + centValue;
  return Number.isSafeInteger(total) ? total : null;
}

/** `Date` → `YYYY-MM-DD`（本地时区）。 */
export function toIsoDate(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 今天的 `YYYY-MM-DD`（本地时区）。 */
export function todayIso(): string {
  return toIsoDate(new Date());
}

/**
 * 解析 `YYYY-MM-DD` 为本地日期；非法（含 2027-02-30 这类）返回 null。
 *
 * @param value 日期字符串
 */
export function parseIsoDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1] ?? '', 10);
  const month = Number.parseInt(match[2] ?? '', 10);
  const day = Number.parseInt(match[3] ?? '', 10);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return null;
  }
  return date;
}

/**
 * 两个日期相差的天数（**含首尾**：2/5 → 2/13 = 9 天）。
 *
 * @param startIso 起始日
 * @param endIso 结束日
 * @returns 天数；任一日期非法或倒序时返回 null
 */
export function daysBetween(startIso: string, endIso: string): number | null {
  const start = parseIsoDate(startIso);
  const end = parseIsoDate(endIso);
  if (!start || !end) return null;
  const diff = Math.round((end.getTime() - start.getTime()) / 86400000);
  if (diff < 0) return null;
  return diff + 1;
}

/** `YYYY-MM-DD` → `M/D`。 */
export function formatMonthDay(value: string): string {
  const date = parseIsoDate(value);
  if (!date) return value;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

/** ISO 时间戳 → `YYYY-MM-DD HH:mm`。 */
export function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${toIsoDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 相对时间（`刚刚` / `N 分钟前` / `N 小时前` / `N 天前`，超过 30 天回落到绝对时间）。
 *
 * @param value ISO 时间戳
 * @param now 参照时间（默认当前，便于测试注入）
 */
export function formatRelative(value: string, now: number = Date.now()): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return value;
  const diff = now - time;
  const minute = 60_000;
  if (diff < minute) return '刚刚';
  if (diff < 60 * minute) return `${Math.round(diff / minute)} 分钟前`;
  if (diff < 24 * 60 * minute) return `${Math.round(diff / (60 * minute))} 小时前`;
  const days = Math.round(diff / (24 * 60 * minute));
  if (days < 30) return `${days} 天前`;
  return formatDateTime(value);
}

/**
 * 距离某个未来时间还剩多久（`N 天` / `N 小时` / `N 分钟` / `不到 1 分钟`；已过期返回 `已过期`）。
 *
 * 与 {@link formatRelative} 方向相反：那个算「过去了多久」，这个算「还剩多久」，
 * 过期时间、有效期这类未来时间戳用它，避免把未来的时间说成「刚刚」。
 *
 * @param value ISO 时间戳
 * @param now 参照时间（默认当前，便于测试注入）
 */
export function formatRemaining(value: string, now: number = Date.now()): string {
  const time = new Date(value).getTime();
  if (Number.isNaN(time)) return value;
  const diff = time - now;
  if (diff <= 0) return '已过期';
  const minute = 60_000;
  if (diff < minute) return '不到 1 分钟';
  if (diff < 60 * minute) return `${Math.floor(diff / minute)} 分钟`;
  if (diff < 24 * 60 * minute) return `${Math.floor(diff / (60 * minute))} 小时`;
  return `${Math.floor(diff / (24 * 60 * minute))} 天`;
}

/** 百分比展示（0.931 → 93.1%）。 */
export function percentText(ratio: number): string {
  if (!Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(1)}%`;
}
