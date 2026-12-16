/**
 * 应用根组件。
 * ---------------------------------------------------------------
 * 装配顺序：MUI 主题 → 会话上下文 → 路由。
 * 主题的色值全部取自 `@tripatlas/shared/styles`（见 `src/theme.ts`），
 * 与同源渲染器共用同一张令牌表。
 */

import CssBaseline from '@mui/material/CssBaseline';
import { ThemeProvider } from '@mui/material/styles';
import { appTheme } from './theme';
import { SessionProvider } from './hooks/useSession';
import { AppRouter } from './router';

/** 应用根组件。 */
export function App(): JSX.Element {
  return (
    <ThemeProvider theme={appTheme}>
      {/* CssBaseline 只作用于 App 外壳；同源渲染器的内容自带完整样式，不受影响。 */}
      <CssBaseline />
      <SessionProvider>
        <AppRouter />
      </SessionProvider>
    </ThemeProvider>
  );
}

export default App;
