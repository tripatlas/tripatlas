/**
 * 导入页端到端 UI（真实页面 + 真实解析）。
 * ---------------------------------------------------------------
 * 走完整链路：粘贴 AI 产出的行程 HTML → 自动识别
 * → 2 条孤儿口碑默认按推荐修复，提示项只给一行汇总（不刷屏）
 * → 改选「先保留」会实时回到要确认，再改回推荐修复又恢复能采纳。
 */

import { buildReferenceTrip } from '../../src/data/referenceTrip';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

vi.mock('../../src/services/http/onlineApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/http/onlineApi')>();
  return {
    ...actual,
    getPlan: vi.fn(async () => ({
      id: 'plan_qa_import',
      title: '样例计划',
      origin: '',
      destinations: [],
      travelers: 0,
      preferences: [],
      accommodation_standard: '',
      member_roles: [],
      notes: '',
      owner_user_id: 'u1',
      created_at: '2031-01-01T00:00:00.000Z',
      updated_at: '2031-01-01T00:00:00.000Z',
    })),
    listVersions: vi.fn(async () => []),
    getActiveItinerary: vi.fn(async () => null),
  };
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { parseImport } from '@tripatlas/core/parser';
import { exportContractPackage } from '@tripatlas/core/export';
import { SessionProvider } from '../../src/hooks/useSession';
import { ImportPage } from '../../src/pages/ImportPage';
import { fakeServer } from '../support/fakeServer';

const trip = buildReferenceTrip();
const aiHtml = exportContractPackage(trip);

/** 数据请求快速失败即可（本用例只验证识别 + 预检面板，不触达采纳）。 */
beforeEach(() => {
  fakeServer.install();
  fakeServer.reset();
  fakeServer.setOffline(true);
});

afterEach(() => {
  fakeServer.uninstall();
});

describe('导入页端到端：自动识别 + 逐条确认', () => {
  it('参考行程自动识别：2 条孤儿口碑按推荐处理，4 条提示不刷屏，界面不出现错误码', async () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/plans/plan_qa_import/import']}>
        <SessionProvider>
          <Routes>
            <Route path="/plans/:planId/import" element={<ImportPage />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );

    const textarea = await screen.findByTestId('import-textarea', undefined, { timeout: 5000 });
    fireEvent.change(textarea, { target: { value: aiHtml } });

    await waitFor(() => expect(screen.getByTestId('import-result')).toBeTruthy());
    expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳');

    // 数量摘要与独立复算一致
    const summary = screen.getByTestId('import-summary').textContent ?? '';
    // 默认补上 2 个占位地点：32 → 34
    expect(summary).toContain('9 天');
    expect(summary).toContain('34 个地点');
    expect(summary).toContain('38 段交通');
    expect(summary).toContain('38 条预算');
    expect(summary).toContain('3 个阶段');
    expect(summary).toContain('27 条餐食');
    expect(summary).toContain('24 条口碑');

    // 预检面板：2 条阻塞项，默认全部已处理
    const panel = screen.getByTestId('import-precheck-panel');
    const items = screen.getAllByTestId('precheck-item');
    expect(items).toHaveLength(2);
    expect(items.every((item) => item.getAttribute('data-resolved') === 'true')).toBe(true);
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');

    const panelText = panel.textContent ?? '';
    expect(panelText).toContain('无名渡口');
    expect(panelText).toContain('老槐树');
    expect(panelText).not.toContain('XREF_ORPHAN_RATING');
    expect(screen.getByTestId('precheck-silent-note').textContent).toContain('4');

    // 4 条公交明细缺失一条都不进面板
    const allIssues = parseImport(aiHtml).issues;
    const transitIssues = allIssues.filter((issue) => issue.code === 'CONTENT_TRANSIT_MISSING');
    expect(transitIssues).toHaveLength(4);
    for (const issue of transitIssues) {
      expect(panelText).not.toContain(issue.location.path);
      expect(panelText).not.toContain('CONTENT_TRANSIT_MISSING');
    }

    // 旧按钮已移除，主按钮为「确认导入」
    expect(screen.queryByTestId('import-parse')).toBeNull();
    expect(screen.queryByTestId('inbox-download')).toBeNull();
    expect(screen.queryByTestId('inbox-review')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('inbox-adopt')).toBeTruthy());
    expect(screen.getByTestId('inbox-save-draft')).toBeTruthy();
    expect(screen.getByTestId('import-action-bar')).toBeTruthy();

    const body = container.textContent ?? '';
    for (const word of ['P1', 'P2', 'P3', 'L0', 'L1', 'L2', 'L3', '指纹', '降级通道', '契约包', 'XREF_ORPHAN_RATING']) {
      expect(body).not.toContain(word);
    }
  });

  it('改选「先保留」实时变为要确认并切到保存草稿；改回推荐修复恢复能采纳', async () => {
    render(
      <MemoryRouter initialEntries={['/plans/plan_qa_import/import']}>
        <SessionProvider>
          <Routes>
            <Route path="/plans/:planId/import" element={<ImportPage />} />
          </Routes>
        </SessionProvider>
      </MemoryRouter>,
    );

    const textarea = await screen.findByTestId('import-textarea', undefined, { timeout: 5000 });
    fireEvent.change(textarea, { target: { value: aiHtml } });
    await waitFor(() => expect(screen.getByTestId('import-result')).toBeTruthy());
    expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳');
    await waitFor(() => expect(screen.getByTestId('inbox-adopt')).toBeTruthy());

    const items = screen.getAllByTestId('precheck-item');
    const keep = items[0]!.querySelector<HTMLInputElement>('[data-testid="precheck-action-keep_as_is"]');
    expect(keep).not.toBeNull();
    fireEvent.click(keep!);

    await waitFor(() => expect(screen.getAllByTestId('precheck-status')[0]!.textContent).toBe('已保留'));
    expect(screen.getByTestId('inbox-tier').textContent).toBe('能采纳');
    expect(screen.getByTestId('precheck-count').textContent).toContain('已全部处理');
    expect(screen.getByTestId('inbox-adopt').textContent).toContain('保留 1 项');
    expect(screen.getByTestId('inbox-save-draft')).toBeTruthy();

    const create = screen
      .getAllByTestId('precheck-item')[0]!
      .querySelector<HTMLInputElement>('[data-testid="precheck-action-create_placeholder_place"]');
    fireEvent.click(create!);
    await waitFor(() => expect(screen.getByTestId('inbox-adopt').textContent).not.toContain('保留'));
    expect(screen.getByTestId('inbox-adopt').textContent).toContain('确认导入');
    expect(screen.getAllByTestId('precheck-status')[0]!.textContent).toBe('已处理');
  });
});
