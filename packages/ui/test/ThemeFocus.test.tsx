// @vitest-environment jsdom
import { Button, Tab, Tabs } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { appTheme } from '../src/online/theme';

afterEach(cleanup);

it('键盘焦点移入未选标签时使用内轮廓，不切换选择或改变普通按钮的外轮廓', () => {
  render(
    <ThemeProvider theme={appTheme}>
      <Button>返回</Button>
      <Tabs value={0}>
        <Tab label="团队账单" />
        <Tab label="个人账单" />
      </Tabs>
    </ThemeProvider>,
  );
  const button = screen.getByRole('button');
  const tab = screen.getByRole('tab', { name: '个人账单' });
  fireEvent.keyDown(document, { key: 'Tab' });
  act(() => button.focus());
  expect(getComputedStyle(button).outlineOffset).toBe('2px');
  const selected = screen.getByRole('tab', { selected: true });
  act(() => selected.focus());
  fireEvent.keyDown(selected, { key: 'ArrowRight' });
  expect(document.activeElement).toBe(tab);
  expect(getComputedStyle(tab).outline).toContain('2px solid');
  expect(Number.parseFloat(getComputedStyle(tab).outlineOffset)).toBeLessThanOrEqual(-4);
  expect(screen.getByRole('tab', { selected: true }).textContent).toBe('团队账单');
});
