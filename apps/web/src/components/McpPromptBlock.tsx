/**
 * 使用提示词预览与复制块。
 *
 * 提示词只包含端点与任务说明，不包含令牌；生成逻辑在 `lib/aiAccess.ts`。
 */
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';

/** 提示词块属性。 */
export interface McpPromptBlockProps {
  prompt: string;
  onCopy: () => void;
  /** testid 前缀，例如 `ai-mcp` / `template-mcp`。 */
  prefix: string;
  /** 无法复制时的说明（例如先完成连接配置）。 */
  disabledHint?: string | null;
  /** 复制后按钮文案（由宿主传入最近一次复制成功的 key 判断）。 */
  copied?: boolean;
}

/** 使用提示词预览与复制块。 */
export function McpPromptBlock({
  prompt,
  onCopy,
  prefix,
  disabledHint,
  copied = false,
}: McpPromptBlockProps): JSX.Element {
  return (
    <div className="ta-mcp-prompt" data-testid={`${prefix}-prompt-block`}>
      <div className="ta-mcp-prompt__head">
        <Typography sx={{ fontSize: 12.5, fontWeight: 700 }}>② 复制使用提示词</Typography>
        <Button
          size="small"
          variant="contained"
          onClick={onCopy}
          disabled={Boolean(disabledHint)}
          data-testid={`${prefix}-copy-prompt`}
        >
          {copied ? '已复制 ✓' : '复制使用提示词'}
        </Button>
      </div>
      {disabledHint ? (
        <Typography sx={{ fontSize: 12, color: 'text.secondary', lineHeight: 1.6 }}>
          {disabledHint}
        </Typography>
      ) : null}
      <pre className="ta-mcp-prompt__pre" data-testid={`${prefix}-prompt-preview`}>
        {prompt}
      </pre>
    </div>
  );
}

export default McpPromptBlock;
