import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { AiProbeResult, AppServices, ContractReport, ProbeRecord } from '@tripatlas/core';

type DiagResult = ContractReport | AiProbeResult;

function isContractReport(value: DiagResult): value is ContractReport {
  return 'driver' in value;
}

export interface AppRootProps {
  readonly services: AppServices;
  readonly title?: string;
  readonly autoRunDiagnostics?: boolean;
  readonly onDiagnosticsLog?: (line: string) => void;
}

import { WorkspaceApp } from './local/WorkspaceApp.js';

export function AppRoot(props: AppRootProps) {
  if (props.services.app) {
    return <WorkspaceApp services={props.services} title={props.title ?? 'TriAtlas'} />;
  }
  return <ProbeRoot {...props} />;
}

function ProbeRoot({
  services,
  title = 'TriAtlas 阶段 0 探针',
  autoRunDiagnostics = false,
  onDiagnosticsLog,
}: AppRootProps) {
  const [records, setRecords] = useState<readonly ProbeRecord[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<Readonly<Record<string, DiagResult | string>>>({});
  const diagnostics = services.diagnostics;

  const log = useCallback(
    (line: string) => {
      onDiagnosticsLog?.(line);
    },
    [onDiagnosticsLog],
  );

  const refresh = useCallback(async () => {
    try {
      setRecords(await services.probe.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [services]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const runDriver = useCallback(
    async (id: string) => {
      const driver = diagnostics?.drivers.find((item) => item.id === id);
      if (!driver) return;
      setResults((prev) => ({ ...prev, [id]: '运行中…' }));
      try {
        const report = await driver.run();
        const passed = report.checks.filter((check) => check.passed).length;
        log(`contract driver=${id} passed=${passed}/${report.checks.length} totalMs=${report.totalMs}`);
        for (const check of report.checks) {
          log(
            `check driver=${id} name=${check.name} passed=${check.passed} skipped=${check.skipped === true} ms=${check.durationMs} detail=${check.detail}`,
          );
        }
        setResults((prev) => ({ ...prev, [id]: report }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log(`contract driver=${id} ERROR ${message}`);
        setResults((prev) => ({ ...prev, [id]: `失败：${message}` }));
      }
    },
    [diagnostics, log],
  );

  const runAi = useCallback(async () => {
    if (!diagnostics) return;
    setResults((prev) => ({ ...prev, ai: '运行中…' }));
    try {
      const result = await diagnostics.runAiProbe();
      log(
        `ai ok=${result.ok} status=${result.status ?? 'none'} latencyMs=${result.latencyMs} detail=${result.detail}`,
      );
      setResults((prev) => ({ ...prev, ai: result }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`ai ERROR ${message}`);
      setResults((prev) => ({ ...prev, ai: `失败：${message}` }));
    }
  }, [diagnostics, log]);

  const autoRan = useRef(false);
  useEffect(() => {
    if (!autoRunDiagnostics || !diagnostics || autoRan.current) return;
    autoRan.current = true;
    log('diagnostics auto-run start');
    void (async () => {
      for (const driver of diagnostics.drivers) {
        await runDriver(driver.id);
      }
      await runAi();
      log('diagnostics auto-run done');
    })();
  }, [autoRunDiagnostics, diagnostics, log, runAi, runDriver]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await services.probe.append(draft);
      setDraft('');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 760, margin: '0 auto', padding: 16 }}>
      <h1 style={{ fontSize: 20 }}>{title}</h1>
      <p style={{ fontSize: 12, color: '#475569' }}>
        模式：{services.capabilities.mode} · 能力：{[...services.capabilities.features].join(', ')}
      </p>

      <section>
        <h2 style={{ fontSize: 16 }}>本地探针记录（{records.length}）</h2>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="输入探针内容"
            aria-label="探针内容"
            style={{ padding: 6, marginRight: 8 }}
          />
          <button type="submit" disabled={busy}>
            {busy ? '写入中…' : '写入 SQLite'}
          </button>
        </form>
        {error && (
          <p role="alert" style={{ color: '#b91c1c' }}>
            {error}
          </p>
        )}
        <ul>
          {records.slice(-20).map((record) => (
            <li key={record.id}>
              {record.createdAt} · {record.text}
            </li>
          ))}
        </ul>
      </section>

      {diagnostics && (
        <section>
          <h2 style={{ fontSize: 16 }}>驱动与联网诊断</h2>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {diagnostics.drivers.map((driver) => (
              <button key={driver.id} type="button" onClick={() => void runDriver(driver.id)}>
                运行 {driver.label}
              </button>
            ))}
            <button type="button" onClick={() => void runAi()}>
              运行 AI 直连探针
            </button>
          </div>
          {Object.entries(results).map(([key, value]) => (
            <div key={key} style={{ marginTop: 12 }}>
              <strong>{key}</strong>
              {typeof value === 'string' ? (
                <p>{value}</p>
              ) : isContractReport(value) ? (
                <div>
                  <p>
                    {value.driver} · 总耗时 {value.totalMs} ms
                  </p>
                  <ul>
                    {value.checks.map((check) => (
                      <li key={check.name}>
                        {check.skipped ? '跳过' : check.passed ? '通过' : '失败'} · {check.name} ·{' '}
                        {check.durationMs} ms · {check.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p>
                  ok={String(value.ok)} · status={value.status ?? '无'} · {value.latencyMs} ms · {value.detail}
                </p>
              )}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
