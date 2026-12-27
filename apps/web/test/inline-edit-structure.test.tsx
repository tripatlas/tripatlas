import { withTestServices } from './support/webHarness';
/**
 * 结构级就地编辑（拖拽重排 / 跨天移动 / 交通方式 / 添加地点 / 属性面板）。
 * ---------------------------------------------------------------
 * 验收口径（规格 结构级 + 属性级）：
 * - 地点 chip 拖拽 → 当天 `place_keys` 顺序变化；
 * - 拖到另一天卡片 → 跨天移动；
 * - 点交通段的「方式」标签 → 按行程语义方式循环切换（air → rail → bus → drive → cableway → shuttle → boat → taxi → transit → walk → air），视图标签同步变化；
 * - 「添加地点」按钮带可见文字标签 → 弹层默认时段「未定」（不再默认下午）、名称必填；
 * - 每个地点行 / 交通行在定位图标旁出现编辑图标，点开对应详情面板；
 * - 点地点 chip → 右侧详情栏，改名称后行程上的 chip 立刻变；
 * - 手机窄屏：添加地点与详情面板为底部抽屉。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../src/services/http/onlineApi', () => {
  let seq = 0;
  return {
    listExpenses: vi.fn(async () => []),
    listExpensesAll: vi.fn(async () => []),
    listDrafts: vi.fn(async () => []),
    computeShares: vi.fn(() => []),
    createExpense: vi.fn(async () => undefined),
    sharesToRecord: vi.fn(() => ({})),
    listVersions: vi.fn(async () => []),
    listMembers: vi.fn(async () => []),
    saveItineraryVersion: vi.fn(
      async (input: {
        planId: string;
        trip?: unknown;
        source: string;
        note?: string;
        mode?: 'version' | 'snapshot';
      }) => {
        seq += 1;
        const { mockSaveResult } = await import('./support/editHarness');
        return mockSaveResult(input as Parameters<typeof mockSaveResult>[0], seq);
      },
    ),
    restoreItineraryVersion: vi.fn(async () => {
      throw new Error('本用例不涉及撤销');
    }),
  };
});

const { ItineraryTab: SharedItineraryTab } = await import('@tripatlas/ui/online');
const ItineraryTab = withTestServices(SharedItineraryTab);
const {
  ADD_PLACE_CONFIRM_TESTID,
  ADD_PLACE_INPUT_TESTID,
  ADD_PLACE_SLOT_TESTID,
  ADD_PLACE_TESTID,
  ADD_SEGMENT_TESTID,
  EDIT_ROW_TESTID,
} = await import('@tripatlas/ui/online');
const { SEGMENT_MODES } = await import('@tripatlas/core/constants');
const { buildEditTrip, editTextByEid, makePermissions, makePlan, makeShell, makeVersion, spotTexts } =
  await import('./support/editHarness');

/** 渲染行程 Tab 并进入编辑模式。 */
function renderTab(): { container: HTMLElement } {
  const shell = makeShell(makeVersion(buildEditTrip()));
  const utils = render(
    <ItineraryTab planId="plan_edit" plan={makePlan()} permissions={makePermissions(true)} shell={shell} />,
  );
  fireEvent.click(screen.getByTestId('itinerary-edit-toggle'));
  return utils;
}

/** 取某天卡片里第 index 个看点 chip。 */
function spotAt(container: HTMLElement, dayNo: number, index: number): HTMLElement {
  const card = container.querySelector(`article.daycard[data-d="${dayNo}"]`);
  if (!card) throw new Error(`找不到第 ${dayNo} 天`);
  const spots = card.querySelectorAll<HTMLElement>('.spot[data-key]');
  const spot = spots[index];
  if (!spot) throw new Error(`第 ${dayNo} 天没有第 ${index} 个看点`);
  return spot;
}

/** 点某天第 index 个地点行的编辑图标，打开详情面板。 */
function editSpotAt(container: HTMLElement, dayNo: number, index: number): HTMLElement {
  const node = spotAt(container, dayNo, index).closest('.livenode[data-kind="spot"]');
  const button = node?.querySelector<HTMLElement>(`[data-testid="${EDIT_ROW_TESTID}"]`);
  if (!button) throw new Error(`第 ${dayNo} 天第 ${index} 个地点没有编辑按钮`);
  return button;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 模拟手机窄屏视口（≤768px）。 */
function stubNarrowViewport(): void {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 768px'),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
}

describe('结构级就地编辑', () => {
  it('拖拽 chip 在当天内重排 → 渲染顺序变化', () => {
    const { container } = renderTab();
    // 同一地点 p2 在当天出现两次（下午入住 + 晚上夜游），每次到访都有独立节点。
    expect(spotTexts(container, 1)).toEqual(['长水机场', '听松客栈', '听松客栈']);

    // 拖第 1 个（长水机场）到第 2 个（听松客栈）的位置上。
    fireEvent.dragStart(spotAt(container, 1, 0));
    fireEvent.drop(spotAt(container, 1, 1));
    fireEvent.dragEnd(spotAt(container, 1, 1));

    expect(spotTexts(container, 1)).toEqual(['听松客栈', '长水机场', '听松客栈']);
  });

  it('拖到另一天卡片 → 该地点从 D1 消失、出现在 D2 末尾', () => {
    const { container } = renderTab();

    fireEvent.dragStart(spotAt(container, 1, 0));
    const card2 = container.querySelector('article.daycard[data-d="2"]')!;
    fireEvent.drop(card2.querySelector('.spots') ?? card2);
    fireEvent.dragEnd(card2);

    expect(spotTexts(container, 1)).toEqual(['听松客栈', '听松客栈']);
    expect(spotTexts(container, 2)).toEqual(['洱海生态廊道', '长水机场']);
  });

  it('点交通段「方式」标签 → 按 v1 语义方式循环切换，视图配色与标签同步', () => {
    const { container } = renderTab();

    /** 当前 D1 交通段的展示信息（视图 mode + 中文标签）。 */
    const current = (): { mode: string; label: string } => {
      const seg = container.querySelector('.mini[data-segment-id="s1"]');
      return {
        mode: seg?.getAttribute('data-mode') ?? '',
        label: seg?.querySelector('.mini-mode')?.textContent?.trim() ?? '',
      };
    };

    const expected: Array<{ mode: string; label: string }> = [
      { mode: 'road', label: '火车' },
      { mode: 'road', label: '大巴' },
      { mode: 'road', label: '自驾' },
      { mode: 'within', label: '索道' },
      { mode: 'within', label: '景区车' },
      { mode: 'within', label: '游船' },
      { mode: 'city', label: '打车' },
      { mode: 'city', label: '公共交通' },
      { mode: 'walk', label: '步行' },
      { mode: 'air', label: '飞机' },
    ];
    for (const want of expected) {
      const label = container.querySelector('.mini[data-segment-id="s1"] .mini-mode');
      expect(label).not.toBeNull();
      fireEvent.click(label!);
      expect(current()).toEqual(want);
      expect(SEGMENT_MODES).toContain(want.mode);
    }
  });

  it('「添加地点」按钮可见文字标签 → 默认时段未定 + 输入名称 → 回车 → 新地点排在当天末尾', async () => {
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="2"]')!;
    const addButton = within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID);
    expect(addButton.textContent).toBe('添加地点');
    expect(addButton.classList.contains('ti-edit-add')).toBe(true);
    expect(addButton.getAttribute('aria-label')).toBe('给第 2 天添加地点');
    expect(addButton.getAttribute('title')).toBe('添加地点');
    fireEvent.click(addButton);

    const slot = screen.getByTestId(ADD_PLACE_SLOT_TESTID) as HTMLInputElement;
    expect(slot.value).toBe('unspecified');
    const input = screen.getByTestId(ADD_PLACE_INPUT_TESTID) as HTMLInputElement;
    // 名称必填：为空时确认按钮禁用，回车也不提交。
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('add-place-panel')).toBeTruthy();

    fireEvent.change(input, { target: { value: '喜洲古镇' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(spotTexts(container, 2)).toEqual(['洱海生态廊道', '喜洲古镇']);
    const freshCard = container.querySelector('article.daycard[data-d="2"]')!;
    // 默认「未定」不再强行归入下午（时段由核心按步骤位置兜底）。
    expect(freshCard.querySelector('[data-live-group="afternoon"]')?.textContent ?? '').not.toContain('喜洲古镇');
    expect(freshCard.querySelector('.slots')?.textContent).toContain('喜洲古镇');
    // 表单已经收起。
    await waitFor(() => expect(screen.queryByTestId(ADD_PLACE_INPUT_TESTID)).toBeNull());
  });

  it('「添加地点」可切换时段，点「添加地点」后落在所选上午', async () => {
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="2"]')!;
    fireEvent.click(within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID));
    fireEvent.change(screen.getByTestId(ADD_PLACE_SLOT_TESTID), { target: { value: 'morning' } });
    fireEvent.change(screen.getByTestId(ADD_PLACE_INPUT_TESTID), {
      target: { value: '崇圣寺三塔' },
    });
    fireEvent.click(screen.getByTestId(ADD_PLACE_CONFIRM_TESTID));

    const freshCard = container.querySelector('article.daycard[data-d="2"]')!;
    expect(freshCard.querySelector('[data-live-group="morning"]')?.textContent).toContain('崇圣寺三塔');
    expect(freshCard.querySelector('[data-live-group="evening"]')?.textContent ?? '').not.toContain('崇圣寺三塔');
  });

  it('添加地点（未定）落在当天最后一家住宿之前，且不自动生成交通段', async () => {
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="1"]')!;
    const segmentsBefore = card.querySelectorAll('.livenode[data-kind="segment"]').length;
    fireEvent.click(within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID));
    fireEvent.change(screen.getByTestId(ADD_PLACE_INPUT_TESTID), { target: { value: '喜洲古镇' } });
    fireEvent.click(screen.getByTestId(ADD_PLACE_CONFIRM_TESTID));

    // 第 1 天：长水机场(上午) → 听松客栈(下午入住) → 喜洲古镇(未定，插在晚间回客栈之前) → 听松客栈(晚上)。
    expect(spotTexts(container, 1)).toEqual(['长水机场', '听松客栈', '喜洲古镇', '听松客栈']);
    const freshCard = container.querySelector('article.daycard[data-d="1"]')!;
    expect(freshCard.querySelectorAll('.livenode[data-kind="segment"]').length).toBe(segmentsBefore);
  });

  it('只有相邻地点之间没有交通时才出现「添加交通」操作槽图标；提交只进编辑草稿，不自动落库', async () => {
    const { saveItineraryVersion } = await import('../src/services/http/onlineApi');
    const saveCallsBefore = vi.mocked(saveItineraryVersion).mock.calls.length;
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="1"]')!;
    const segmentsBefore = card.querySelectorAll('.livenode[data-kind="segment"]').length;
    const pills = card.querySelectorAll(`[data-testid="${ADD_SEGMENT_TESTID}"]`);
    // 长水机场 → 听松客栈 之间没有交通段；同一客栈的两次到访之间不出现入口。
    expect(pills.length).toBe(1);
    expect(pills[0]!.getAttribute('aria-label')).toBe('添加交通：从长水机场到听松客栈');
    // 与「编辑地点 / 编辑交通」的铅笔图标同槽同尺寸，不再在卡片之间插胶囊。
    expect(pills[0]!.classList.contains('ta-row-action')).toBe(true);
    expect(pills[0]!.parentElement?.classList.contains('ta-row-actions')).toBe(true);
    fireEvent.click(pills[0]!);

    const panel = await screen.findByTestId('add-segment-panel');
    expect(panel.textContent).toContain('长水机场 → 听松客栈');
    // 与「交通详情」同一套面板与字段顺序：交通方式 → 怎么坐 → 耗时 → 费用 → 特别提醒 → 线路 → 首末班 → 购票。
    expect(screen.getByTestId('add-segment-mode')).toBeTruthy();
    expect(screen.getByTestId('add-segment-how').getAttribute('aria-label')).toBe('怎么坐');
    const fieldIds = [
      'add-segment-how',
      'add-segment-duration',
      'add-segment-cost',
      'add-segment-alert',
      'add-segment-line',
      'add-segment-first-last',
      'add-segment-ticket-channel',
    ];
    const fieldsInOrder = fieldIds.map((id) => screen.getByTestId(id));
    for (let i = 1; i < fieldsInOrder.length; i += 1) {
      const relation = fieldsInOrder[i - 1]!.compareDocumentPosition(fieldsInOrder[i]!);
      expect(relation & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    // 非法费用就地提示，不提交；改对后连同可选字段一起写入草稿。
    fireEvent.change(screen.getByTestId('add-segment-cost'), { target: { value: '120-80' } });
    fireEvent.click(screen.getByTestId('add-segment-submit'));
    expect(screen.getByTestId('add-segment-panel')).toBeTruthy();
    expect(screen.getByTestId('add-segment-cost-error').textContent).toContain('费用区间上限不能小于下限');
    fireEvent.change(screen.getByTestId('add-segment-cost'), { target: { value: '45/组' } });
    fireEvent.change(screen.getByTestId('add-segment-duration'), { target: { value: '40' } });
    fireEvent.change(screen.getByTestId('add-segment-alert'), { target: { value: '走地面层' } });
    fireEvent.click(screen.getByTestId('add-segment-submit'));
    await waitFor(() => expect(screen.queryByTestId('add-segment-panel')).toBeNull());

    const fresh = container.querySelector('article.daycard[data-d="1"]')!;
    expect(fresh.textContent).toContain('45/组');
    expect(fresh.textContent).toContain('走地面层');
    expect(fresh.querySelectorAll('.livenode[data-kind="segment"]').length).toBe(segmentsBefore + 1);
    expect(fresh.textContent).toContain('打车');
    // 已有交通后该处不再显示「＋交通」胶囊。
    expect(
      container.querySelector('article.daycard[data-d="1"]')!.querySelectorAll(`[data-testid="${ADD_SEGMENT_TESTID}"]`).length,
    ).toBe(0);
    expect(vi.mocked(saveItineraryVersion).mock.calls.length).toBe(saveCallsBefore);
  });

  it('添加交通后可在交通详情里移除，移除后恢复「添加交通」入口', async () => {
    const { container } = renderTab();
    const card = (): HTMLElement => container.querySelector('article.daycard[data-d="1"]')!;
    const segmentsBefore = card().querySelectorAll('.livenode[data-kind="segment"]').length;

    fireEvent.click(card().querySelector(`[data-testid="${ADD_SEGMENT_TESTID}"]`) as HTMLElement);
    const addPanel = await screen.findByTestId('add-segment-panel');
    fireEvent.click(within(addPanel).getByTestId('add-segment-submit'));
    await waitFor(() => expect(screen.queryByTestId('add-segment-panel')).toBeNull());

    // 新交通挂在后一个地点所在步骤（s2）上，该处的添加入口随之消失。
    expect(card().querySelectorAll('.livenode[data-kind="segment"]').length).toBe(segmentsBefore + 1);
    expect(card().querySelector('.mini[data-segment-id="s2"]')).not.toBeNull();
    expect(card().querySelectorAll(`[data-testid="${ADD_SEGMENT_TESTID}"]`).length).toBe(0);

    const editButton = card().querySelector(
      `.mini[data-segment-id="s2"] [data-testid="${EDIT_ROW_TESTID}"]`,
    ) as HTMLElement;
    fireEvent.click(editButton);
    const detail = screen.getByTestId('segment-detail-panel');
    fireEvent.click(within(detail).getByTestId('segment-remove'));

    await waitFor(() => expect(screen.queryByTestId('segment-detail-panel')).toBeNull());
    expect(card().querySelector('.mini[data-segment-id="s2"]')).toBeNull();
    expect(card().querySelectorAll('.livenode[data-kind="segment"]').length).toBe(segmentsBefore);
    await waitFor(() => {
      const restored = card().querySelector(`[data-testid="${ADD_SEGMENT_TESTID}"]`);
      expect(restored?.getAttribute('aria-label')).toBe('添加交通：从长水机场到听松客栈');
    });
  });

  it('添加地点后的提示条带「加交通」快捷动作，点开即可给新地点补交通', async () => {
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="2"]')!;
    const segmentsBefore = card.querySelectorAll('.livenode[data-kind="segment"]').length;
    fireEvent.click(within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID));
    fireEvent.change(screen.getByTestId(ADD_PLACE_INPUT_TESTID), { target: { value: '喜洲古镇' } });
    fireEvent.click(screen.getByTestId(ADD_PLACE_CONFIRM_TESTID));

    const notice = await screen.findByTestId('itinerary-added-place-notice');
    expect(notice.textContent).toContain('已添加「喜洲古镇」到第 2 天');
    fireEvent.click(screen.getByTestId('itinerary-add-segment-quick'));

    const panel = await screen.findByTestId('add-segment-panel');
    expect(panel.textContent).toContain('洱海生态廊道 → 喜洲古镇');
    fireEvent.click(screen.getByTestId('add-segment-submit'));
    await waitFor(() => expect(screen.queryByTestId('add-segment-panel')).toBeNull());

    const freshCard = container.querySelector('article.daycard[data-d="2"]')!;
    expect(freshCard.querySelectorAll('.livenode[data-kind="segment"]').length).toBe(segmentsBefore + 1);
    expect(freshCard.textContent).toContain('打车');
  });

  it('点地点编辑图标 → 右侧详情栏；改名称 → 行程上的 chip 立刻跟着变', async () => {
    const { container } = renderTab();

    // 点地点本身只查看，不会弹出编辑面板。
    fireEvent.click(spotAt(container, 1, 1));
    expect(screen.queryByTestId('place-detail-panel')).toBeNull();

    fireEvent.click(editSpotAt(container, 1, 1));
    const panel = screen.getByTestId('place-detail-panel');
    expect(panel).toBeTruthy();
    expect(panel.textContent).toContain('第 1 天');

    // 编辑只增量重画行程正文：外壳 / 侧栏 / 地图容器保持同一节点（地图不重载）。
    const hostBefore = container.querySelector('.trip-render-host');
    const sideBefore = container.querySelector('.trip-render-host #side');
    const mapBefore = container.querySelector('.trip-render-host #map');

    const nameInput = screen.getByTestId('place-attr-name') as HTMLInputElement;
    expect(nameInput.value).toBe('听松客栈');
    fireEvent.change(nameInput, { target: { value: '听松客栈（新馆）' } });
    fireEvent.blur(nameInput);

    expect(spotTexts(container, 1)).toEqual(['长水机场', '听松客栈（新馆）', '听松客栈（新馆）']);
    expect(container.querySelector('.trip-render-host')).toBe(hostBefore);
    expect(container.querySelector('.trip-render-host #side')).toBe(sideBefore);
    expect(container.querySelector('.trip-render-host #map')).toBe(mapBefore);
    // 数据区随增量更新刷新，运行时的后续重画（如切日期）用的是新数据。
    expect(hostBefore?.querySelector('#trip-data')?.textContent).toContain('听松客栈（新馆）');

    // 详情栏是模态面板：关闭后重新从行内编辑图标打开机场（p1），验证「从这天移除」。
    fireEvent.click(screen.getByTestId('place-detail-close'));
    await waitFor(() => {
      fireEvent.click(editSpotAt(container, 1, 0));
      expect((screen.getByTestId('place-attr-name') as HTMLInputElement).value).toBe('长水机场');
    });
    fireEvent.click(screen.getByTestId('place-remove-from-day'));
    expect(spotTexts(container, 1)).toEqual(['听松客栈（新馆）', '听松客栈（新馆）']);
  });

  it('详情栏改口碑取舍 → 全国三值枚举，落到地点 chip 的「可跳过」样式上', () => {
    const { container } = renderTab();

    fireEvent.click(editSpotAt(container, 2, 0));
    const select = screen.getByTestId('place-rating-verdict') as HTMLSelectElement;
    expect(select.value).toBe('值得去');
    fireEvent.change(select, { target: { value: '可跳过' } });

    const chip = container.querySelector('.spot[data-key="p3"]');
    expect(chip?.className).toContain('skip');
    expect(chip?.textContent).toContain('可跳过');
  });

  it('地点详情栏：分组与字段顺序与行程地点卡片一致，分组按「怎么坐 / 提醒」样式折叠', () => {
    const { container } = renderTab();

    // 景点展示完整字段集（含看点 / 吃什么 / 着装 / 票务说明）。
    fireEvent.click(editSpotAt(container, 2, 0));
    const panel = screen.getByTestId('place-detail-panel');
    const groups = Array.from(panel.querySelectorAll<HTMLElement>('[data-place-group]'));
    expect(groups.map((group) => group.getAttribute('data-place-group'))).toEqual([
      'overview',
      'info',
      'tips',
      'rating',
    ]);
    expect(
      groups.map((group) => group.querySelector('.ta-pe-group__title, .ta-pe-group__summary')?.textContent),
    ).toEqual(['概览', '实用信息', '看点与贴士', '口碑依据']);
    // 概览常显；其余三组与「地点详情 / 怎么坐 / 提醒」一样是可折叠分组，默认展开。
    expect(groups[0]!.tagName).toBe('DIV');
    for (const group of groups.slice(1)) {
      expect(group.tagName).toBe('SECTION');
      expect(group.getAttribute('data-open')).toBe('true');
      const summary = group.querySelector<HTMLButtonElement>('.ta-pe-group__summary');
      expect(summary?.tagName).toBe('BUTTON');
      expect(summary?.getAttribute('aria-expanded')).toBe('true');
    }
    // 点分组标题折叠 / 展开：data-open 与 aria-expanded 同步切换（配合平滑折叠缩放动效）。
    const tipsGroup = groups[2]!;
    const tipsSummary = tipsGroup.querySelector<HTMLButtonElement>('.ta-pe-group__summary')!;
    fireEvent.click(tipsSummary);
    expect(tipsGroup.getAttribute('data-open')).toBe('false');
    expect(tipsSummary.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(tipsSummary);
    expect(tipsGroup.getAttribute('data-open')).toBe('true');
    expect(tipsSummary.getAttribute('aria-expanded')).toBe('true');

    // 字段控件与交通详情栏一致，使用公共 MUI TextField / Select（不是自绘原生控件）。
    const nameInput = screen.getByTestId('place-attr-name');
    expect(nameInput.classList.contains('MuiInputBase-input')).toBe(true);
    expect(nameInput.closest('.MuiFormControl-root')).not.toBeNull();
    expect(screen.getByTestId('place-rating-verdict').closest('.MuiInputBase-root')).not.toBeNull();

    const ids = Array.from(
      panel.querySelectorAll<HTMLElement>('.ta-place-panel__body [data-testid]'),
    )
      .map((el) => el.getAttribute('data-testid'))
      .filter((id): id is string => id !== null && id.startsWith('place-'));
    expect(ids).toEqual([
      'place-attr-name',
      'place-rating-verdict',
      'place-attr-type',
      'place-rating-duration',
      'place-attr-address',
      'place-attr-open-note',
      'place-tips-note',
      'place-tips-getting-there',
      'place-tips-food',
      'place-tips-dress',
      'place-ticket-note',
      'place-rating-risk',
      'place-rating-evidence',
    ]);
    expect(screen.getByTestId('place-rating-risk').closest('.ta-pe-field')?.classList.contains('ta-pe-field--warn')).toBe(
      true,
    );
  });

  it('地点详情栏按地点类型精简空字段：已有内容的字段始终保留，换类型即时生效', async () => {
    const { container } = renderTab();

    // 住宿：只留核心字段 + 开放说明；空白的看点 / 吃什么 / 着装 / 票务说明不出现。
    fireEvent.click(editSpotAt(container, 1, 1));
    expect(screen.getByTestId('place-attr-open-note')).toBeTruthy();
    expect(screen.getByTestId('place-tips-getting-there')).toBeTruthy();
    expect(screen.queryByTestId('place-tips-note')).toBeNull();
    expect(screen.queryByTestId('place-tips-food')).toBeNull();
    expect(screen.queryByTestId('place-tips-dress')).toBeNull();
    expect(screen.queryByTestId('place-ticket-note')).toBeNull();
    fireEvent.click(screen.getByTestId('place-detail-close'));
    await waitFor(() => expect(screen.queryByTestId('place-detail-panel')).toBeNull());

    // 机场：保留开放说明 / 票务说明；空白看点 / 吃什么 / 着装收起。
    fireEvent.click(editSpotAt(container, 1, 0));
    expect(screen.getByTestId('place-attr-open-note')).toBeTruthy();
    expect(screen.getByTestId('place-ticket-note')).toBeTruthy();
    expect(screen.queryByTestId('place-tips-note')).toBeNull();
    expect(screen.queryByTestId('place-tips-food')).toBeNull();
    expect(screen.queryByTestId('place-tips-dress')).toBeNull();

    // 改成餐厅：空白票务说明收起，空白的「吃什么」补出来。
    fireEvent.change(screen.getByTestId('place-attr-type'), { target: { value: 'food' } });
    expect(screen.getByTestId('place-tips-food')).toBeTruthy();
    expect(screen.queryByTestId('place-ticket-note')).toBeNull();
    expect(screen.getByTestId('place-attr-open-note')).toBeTruthy();
  });

  it('宿主整体重渲染之后，「添加地点」与拖动感知会被重新装回来', async () => {
    const { container } = renderTab();

    // 改一处正文 → data 变化 → 渲染器运行时重画 #daylist（新节点）。
    editTextByEid(container, 'day:1:slot:morning', '清早飞大理');
    // 重装走 MutationObserver（微任务），刷一次。
    await act(async () => {
      await Promise.resolve();
    });

    const card2 = container.querySelector('article.daycard[data-d="2"]') as HTMLElement;
    expect(within(card2).queryByTestId(ADD_PLACE_TESTID)).not.toBeNull();
    expect(container.querySelector('.spot[data-key]')?.getAttribute('data-ti-edit-draggable')).toBe('spot');
    expect(container.querySelector('[data-testid="ti-edit-drag-handle"]')).not.toBeNull();
  });

  it('地点行与交通行都有编辑图标，点交通图标打开详情且不切换交通方式', async () => {
    const { container } = renderTab();

    const spotEdit = container.querySelector(
      `.livenode[data-kind="spot"] .nodebody[data-place-key] [data-testid="${EDIT_ROW_TESTID}"]`,
    );
    expect(spotEdit?.getAttribute('aria-label')).toBe('编辑地点');
    expect(spotEdit?.querySelector('svg')).not.toBeNull();
    expect(spotEdit?.textContent).toBe('');

    const segmentEdit = container.querySelector(
      `.mini[data-segment-id="s1"] [data-testid="${EDIT_ROW_TESTID}"]`,
    );
    expect(segmentEdit?.getAttribute('aria-label')).toBe('编辑交通');
    expect(segmentEdit?.querySelector('svg')).not.toBeNull();
    expect(segmentEdit?.textContent).toBe('');

    // 点编辑图标打开交通详情，不应顺带触发整卡的方式循环。
    fireEvent.click(segmentEdit as HTMLElement);
    const mini = container.querySelector('.mini[data-segment-id="s1"]');
    expect(mini?.getAttribute('data-mode')).toBe('air');
    const panel = screen.getByTestId('segment-detail-panel');
    expect(panel.textContent).toContain('交通详情');
    expect(panel.textContent).toContain('长水机场');

    const how = within(panel).getByTestId('segment-edit-how') as HTMLInputElement;
    const before = how.value;
    fireEvent.change(how, { target: { value: '打车去机场再飞' } });
    fireEvent.blur(how);
    await act(async () => {
      await Promise.resolve();
    });
    const updated = within(screen.getByTestId('segment-detail-panel')).getByTestId(
      'segment-edit-how',
    ) as HTMLInputElement;
    expect(updated.value).toBe('打车去机场再飞');
    expect(updated.value).not.toBe(before);

    // 行程重渲染后旧节点会失效，重新查询地点行的编辑图标并点击。
    const freshSpotEdit = container.querySelector(
      `.livenode[data-kind="spot"] .nodebody[data-place-key] [data-testid="${EDIT_ROW_TESTID}"]`,
    );
    expect(freshSpotEdit).not.toBeNull();
    fireEvent.click(freshSpotEdit as HTMLElement);
    expect(screen.getByTestId('place-detail-panel')).toBeTruthy();
  });

  it('交通详情：字段顺序与外部一致；方式下拉保留自定义说明；耗时/费用可就地编辑，非法输入回滚并提示', async () => {
    const { container } = renderTab();
    const segmentEdit = container.querySelector(
      `.mini[data-segment-id="s1"] [data-testid="${EDIT_ROW_TESTID}"]`,
    ) as HTMLElement;
    fireEvent.click(segmentEdit);
    const panel = (): HTMLElement => screen.getByTestId('segment-detail-panel');
    const flush = async (): Promise<void> => {
      await act(async () => {
        await Promise.resolve();
      });
    };

    // 行程正文与编辑面板统一用「怎么坐」：正文折叠标题、字段卡片与编辑字段名三处一致。
    expect(
      container.querySelector('.mini[data-segment-id="s1"] details[data-segment-details] summary')?.textContent,
    ).toBe('怎么坐 / 提醒');
    expect(container.querySelector('.mini[data-segment-id="s1"] .how2 b')?.textContent).toBe('怎么坐');
    expect(within(panel()).getByTestId('segment-edit-how').getAttribute('aria-label')).toBe('怎么坐');

    // 字段顺序：方式 → 怎么坐 → 耗时 → 费用 → 特别提醒 → 线路。
    const orderedIds = Array.from(panel().querySelectorAll<HTMLElement>('[data-testid^="segment-edit-"]'))
      .map((el) => el.getAttribute('data-testid'))
      .filter((id): id is string => id !== null && id !== 'segment-edit-mode' && !id.endsWith('-error'));
    expect(orderedIds.slice(0, 4)).toEqual([
      'segment-edit-how',
      'segment-edit-duration',
      'segment-edit-cost',
      'segment-edit-alert',
    ]);

    // 自定义「怎么走」后切换方式：自定义说明保留。
    const how = within(panel()).getByTestId('segment-edit-how') as HTMLInputElement;
    fireEvent.change(how, { target: { value: '打车去机场再飞' } });
    fireEvent.blur(how);
    await flush();
    const modeSelect = within(panel()).getByTestId('segment-edit-mode');
    fireEvent.change(modeSelect, { target: { value: 'rail' } });
    await flush();
    expect((within(panel()).getByTestId('segment-edit-how') as HTMLInputElement).value).toBe('打车去机场再飞');
    expect(modeSelect).toHaveProperty('value', 'rail');
    expect(container.querySelector('.mini[data-segment-id="s1"]')?.textContent).toContain('火车');

    // 耗时：正整数分钟生效，视图出现「约 1 小时 30 分钟」。
    const duration = within(panel()).getByTestId('segment-edit-duration') as HTMLInputElement;
    fireEvent.change(duration, { target: { value: '90' } });
    fireEvent.keyDown(duration, { key: 'Enter' });
    await flush();
    expect(container.querySelector('.mini[data-segment-id="s1"]')?.textContent).toContain('1 小时 30 分钟');

    // 耗时非法 → 回滚并就近提示。
    const durationInput = within(panel()).getByTestId('segment-edit-duration') as HTMLInputElement;
    fireEvent.change(durationInput, { target: { value: '1.5' } });
    fireEvent.blur(durationInput);
    await flush();
    expect((within(panel()).getByTestId('segment-edit-duration') as HTMLInputElement).value).toBe('90');
    expect(panel().textContent).toContain('耗时请填正整数分钟');

    // 费用：80-120/组 生效且带 /组；非法输入回滚。
    const cost = within(panel()).getByTestId('segment-edit-cost') as HTMLInputElement;
    fireEvent.change(cost, { target: { value: '80-120/组' } });
    fireEvent.keyDown(cost, { key: 'Enter' });
    await flush();
    expect(container.querySelector('.mini[data-segment-id="s1"]')?.textContent).toContain('/组');
    expect((within(panel()).getByTestId('segment-edit-cost') as HTMLInputElement).value).toBe('80-120/组');
    const costAgain = within(panel()).getByTestId('segment-edit-cost') as HTMLInputElement;
    fireEvent.change(costAgain, { target: { value: '120-80' } });
    fireEvent.blur(costAgain);
    await flush();
    expect((within(panel()).getByTestId('segment-edit-cost') as HTMLInputElement).value).toBe('80-120/组');
    expect(panel().textContent).toContain('费用区间上限不能小于下限');
  });

  it('交通详情字段按 Esc 只撤销当前字段输入，不冒泡关闭整个抽屉', async () => {
    const { container } = renderTab();
    const segmentEdit = container.querySelector(
      `.mini[data-segment-id="s1"] [data-testid="${EDIT_ROW_TESTID}"]`,
    ) as HTMLElement;
    fireEvent.click(segmentEdit);
    const how = screen.getByTestId('segment-edit-how') as HTMLInputElement;
    const original = how.value;
    fireEvent.change(how, { target: { value: '未提交的临时输入' } });
    expect(how.value).toBe('未提交的临时输入');

    fireEvent.keyDown(how, { key: 'Escape' });
    expect((screen.getByTestId('segment-edit-how') as HTMLInputElement).value).toBe(original);
    // 抽屉仍在；Esc 事件不会继续到 MUI Drawer 的关闭处理。
    expect(screen.getByTestId('segment-detail-panel')).toBeTruthy();
  });

  it('手机窄屏：添加地点与详情面板都改为底部抽屉并显示拖拽条', async () => {
    stubNarrowViewport();
    const { container } = renderTab();

    const card = container.querySelector('article.daycard[data-d="2"]')!;
    fireEvent.click(within(card as HTMLElement).getByTestId(ADD_PLACE_TESTID));
    const addPanel = screen.getByTestId('add-place-panel');
    const addPaper = addPanel.closest('.MuiDrawer-paper');
    expect(addPaper?.className).toContain('ta-place-drawer--bottom');
    expect(addPanel.querySelector('.ta-sheet-handle')).not.toBeNull();
    // 时段默认未定，可切换时段并提交。
    const slot = screen.getByTestId(ADD_PLACE_SLOT_TESTID) as HTMLInputElement;
    expect(slot.value).toBe('unspecified');
    fireEvent.change(slot, { target: { value: 'evening' } });
    fireEvent.change(screen.getByTestId(ADD_PLACE_INPUT_TESTID), {
      target: { value: '古城夜市' },
    });
    fireEvent.click(screen.getByTestId(ADD_PLACE_CONFIRM_TESTID));
    await waitFor(() => expect(screen.queryByTestId(ADD_PLACE_INPUT_TESTID)).toBeNull());
    const freshCard = container.querySelector('article.daycard[data-d="2"]')!;
    expect(freshCard.querySelector('[data-live-group="evening"]')?.textContent).toContain('古城夜市');

    fireEvent.click(editSpotAt(container, 1, 1));
    const placePanel = screen.getByTestId('place-detail-panel');
    expect(placePanel.closest('.MuiDrawer-paper')?.className).toContain('ta-place-drawer--bottom');
    expect(placePanel.querySelector('.ta-sheet-handle')).not.toBeNull();
  });

  it('只读用户不注入行编辑图标与添加地点入口；写用户默认仅查看，进入编辑后才注入', () => {
    const shell = makeShell(makeVersion(buildEditTrip()));
    const { container, unmount } = render(
      <ItineraryTab
        planId="plan_edit"
        plan={makePlan()}
        permissions={makePermissions(false, 'participant')}
        shell={shell}
      />,
    );
    expect(container.querySelectorAll(`[data-testid="${EDIT_ROW_TESTID}"]`)).toHaveLength(0);
    expect(container.querySelectorAll(`[data-testid="${ADD_PLACE_TESTID}"]`)).toHaveLength(0);
    unmount();

    const writer = renderTab();
    expect(writer.container.querySelectorAll(`[data-testid="${EDIT_ROW_TESTID}"]`).length).toBeGreaterThan(0);
    expect(writer.container.querySelectorAll(`[data-testid="${ADD_PLACE_TESTID}"]`).length).toBeGreaterThan(0);
    // 编辑态工具栏显示取消 / 保存，不再显示「编辑」开关。
    expect(screen.getByTestId('itinerary-edit-save')).toBeTruthy();
    expect(screen.queryByTestId('itinerary-edit-toggle')).toBeNull();
  });
});
