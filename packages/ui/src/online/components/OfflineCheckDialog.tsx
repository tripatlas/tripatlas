import { useEffect, useState } from 'react';
import { Button, DialogActions, DialogContent, DialogTitle, Stack, Typography } from '@mui/material';
import type { OnlineServices } from '@tripatlas/core/contracts/services';
import { BackDialog } from './BackOverlays.js';

type Check = NonNullable<OnlineServices['offlineCheck']>;
type Result = Awaited<ReturnType<Check['checkPlan']>>;

export function OfflineCheckDialog({ planId, check, sync, onClose, onViewRoute, onViewSync }: {
  planId: string;
  check: Check;
  sync: OnlineServices['sync'];
  onClose: () => void;
  onViewRoute: () => void;
  onViewSync: () => void;
}): JSX.Element {
  const [result, setResult] = useState<Result | null>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setResult(null);
    setFailed(false);
    setPending(null);
    void check.checkPlan(planId).then(
      data => { if (current) setResult(data); },
      () => { if (current) setFailed(true); },
    );
    void sync?.readStatus().then(
      data => {
        if (current && (data.binding === 'bound' || data.sharedPlanIds?.includes(planId))) {
          setPending(data.pendingCount);
        }
      },
      () => {},
    );
    return () => { current = false; };
  }, [planId, check, sync, attempt]);
  const missing = result?.attachments.filter(file => !file.readable) ?? [];
  return (
    <BackDialog open onClose={onClose} aria-labelledby="offline-check-title" fullWidth maxWidth="xs">
      <DialogTitle id="offline-check-title">检查离线可用性</DialogTitle>
      <DialogContent dividers>
        <Stack spacing={2.5} aria-live="polite" sx={{ overflowWrap: 'anywhere' }}>
          {failed ? <div role="alert">无法读取本机数据。<Button onClick={() => setAttempt(n => n + 1)}>重新检查</Button></div>
            : !result ? <Typography>正在核对本机行程和附件…</Typography> : <>
              <section>
                <Typography variant="subtitle2">当前行程</Typography>
                <Typography>{result.version ? `本机可查看，${result.version}` : '尚未确认本机可读'}</Typography>
              </section>
              <section>
                <Typography variant="subtitle2">附件</Typography>
                <Typography>清单 {result.attachments.length} 项，本机可读 {result.attachments.length - missing.length} 项</Typography>
                {missing.length > 0 && <>
                  <Typography>以下 {missing.length} 项待核对，检查时不会下载文件：</Typography>
                  <ul>{missing.map((file, index) => <li key={index}>{file.name}</li>)}</ul>
                  <Typography variant="body2">请在出发前打开对应账单核对附件。若无法打开，请向提供者索取原文件。</Typography>
                  <Button variant="outlined" onClick={() => setAttempt(n => n + 1)}>重新检查</Button>
                </>}
              </section>
              <section>
                <Typography variant="subtitle2">地图</Typography>
                <Typography>在线底图需要网络。</Typography>
                {result.version && <Button onClick={onViewRoute}>查看本机文字路线</Button>}
              </section>
            </>}
          {sync && pending !== null && <section>
            <Typography variant="subtitle2">空间同步</Typography>
            <Typography>{`此空间有 ${pending} 项待发送，可能包含其他计划。`}</Typography>
            <Button onClick={onViewSync}>查看同步详情</Button>
          </section>}
        </Stack>
      </DialogContent>
      <DialogActions><Button onClick={onClose}>关闭</Button></DialogActions>
    </BackDialog>
  );
}
