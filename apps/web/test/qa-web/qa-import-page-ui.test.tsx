/**
 * QA 独立复核 · 导入页端到端 UI（任务 C 的 UI 层收口）。
 * ---------------------------------------------------------------
 * 走完整链路：导入页 → 粘贴 AI 产出的 HTML → 点「解析」
 * → 断言预检面板里**恰好 2 条**待确认，且 8 条 CONTENT_TRANSIT_MISSING
 * **一条都不刷屏**。
 *
 * 【数据层】服务端直读；解析全程在浏览器端完成，本用例只验证「识别 + 预检面板」，
 * 用 `fakeServer` 置为离线让数据请求快速失败即可（不触达采纳）。
 */

import { describe, expect, it, vi, beforeAll, afterEach } from 'vitest';

/** 渲染完整页面 + 真实 fetch 桩，CI 满负载下放宽到 30s（模块级，仅本文件）。 */
vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { parseImport } from '@tripatlas/shared/parser';
import { migrateLegacy } from '@tripatlas/shared/migrate';
import { renderTripHtml } from '@tripatlas/shared/renderer';
import type { LegacyBundle } from '@tripatlas/shared/migrate';
import { SessionProvider } from '../../src/hooks/useSession';
import { ImportPage } from '../../src/pages/ImportPage';
import { fakeServer } from '../support/fakeServer';

/* ── 参考 fixture（路径不写死） ── */

const fixtureModules = import.meta.glob('../../src/data/fixtures/*.json', { eager: true });
const fixturePaths = Object.keys(fixtureModules).sort();
if (fixturePaths.length !== 1) {
  throw new Error(`src/data/fixtures/ 下应恰好 1 个参考样例，实际 ${fixturePaths.length} 个`);
}
const fixtureModule = fixtureModules[fixturePaths[0] as string] as
  | { default?: unknown }
  | undefined;
const legacy = (fixtureModule && 'default' in fixtureModule
  ? fixtureModule.default
  : fixtureModule) as LegacyBundle;

const trip = migrateLegacy(legacy, {
  travelers: 3,
  title: '合成样例',
  year: 2031,
});
const aiHtml = renderTripHtml(trip);

/** 数据请求快速失败即可（本用例只验证识别 + 预检面板，不触达采纳）。 */
beforeAll(() => {
  fakeServer.install();
  fakeServer.reset();
  fakeServer.setOffline(true);
});

afterEach(() => {
  fakeServer.uninstall();
});

describe('QA · 导入页端到端：L1 静默不刷屏', () => {
  it('解析参考行程后，预检面板恰好 2 条待确认，8 条 CONTENT_TRANSIT_MISSING 全部静默', async () => {
    render(
      <MemoryRouter initialEntries={['/plans/plan_qa_import/import']}>
        <SessionProvider>
          <Routes>
            <Route path="/plans/:planId/import" element={<ImportPage />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );

    // 数据层就绪 → 表单出现
    const textarea = await screen.findByTestId('import-textarea', undefined, { timeout: 5000 });

    // 粘贴 AI 产出的完整 HTML 文档
    fireEvent.change(textarea, { target: { value: aiHtml } });
    fireEvent.click(screen.getByTestId('import-parse'));

    // 解析结果出现，检查站只给三档口径：参考样例有 2 条孤儿口碑 → 「要确认」
    await waitFor(() => expect(screen.getByTestId('import-result')).toBeTruthy());
    const tier = screen.getByTestId('inbox-tier').textContent ?? '';
    expect(tier).toBe('要确认');

    // 数量摘要与独立复算一致
    const summary = screen.getByTestId('import-summary').textContent ?? '';
    expect(summary).toContain('9 天');
    expect(summary).toContain('32 个地点');
    expect(summary).toContain('38 段交通');
    expect(summary).toContain('38 条预算');
    expect(summary).toContain('3 个阶段');
    expect(summary).toContain('27 条餐食');
    expect(summary).toContain('24 条口碑');

    // 预检面板：恰好 2 条
    const panel = await screen.findByTestId('import-precheck-panel');
    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(screen.getByTestId('precheck-count').textContent ?? '').toContain('2 处需确认');

    // 两条都是孤儿口碑
    const panelText = panel.textContent ?? '';
    expect(panelText).toContain('XREF_ORPHAN_RATING');
    expect(panelText).toContain('无名渡口');
    expect(panelText).toContain('老槐树');

    // 8 条 CONTENT_TRANSIT_MISSING 一条都不进面板
    const allIssues = parseImport(aiHtml).issues;
    const transitIssues = allIssues.filter((i) => i.code === 'CONTENT_TRANSIT_MISSING');
    expect(transitIssues).toHaveLength(8);
    for (const issue of transitIssues) {
      expect(panelText).not.toContain(issue.location.path);
      expect(panelText).not.toContain('CONTENT_TRANSIT_MISSING');
    }
    // 但只给一行静默汇总
    expect(screen.getByTestId('precheck-silent-note').textContent ?? '').toContain(
      '8 处内容缺失',
    );

    // 面板外也不出现任何 transit 缺失明细
    expect(document.body.textContent ?? '').not.toContain('CONTENT_TRANSIT_MISSING');
  });
});
