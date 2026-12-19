import { useMemo } from 'react';
import { buildTripPreviewView } from '@tripatlas/core/renderer';
import type { ItineraryVersionDetail } from '@tripatlas/core';

export type TripPreviewProps = Pick<ItineraryVersionDetail, 'data' | 'phases'>;

/**
 * 本地壳的只读行程预览。
 *
 * 正文只由 `@tripatlas/core/renderer` 的静态产物产出（不执行运行时脚本、不挂地图），
 * 阶段信息来自共享预览视图模型；地图由本机 `TripMap` 单独负责。
 */
export function TripPreview({ data, phases }: TripPreviewProps) {
  const view = useMemo(() => {
    try {
      return buildTripPreviewView({ data, phases });
    } catch {
      return null;
    }
  }, [data, phases]);

  if (!view) {
    return (
      <div className="ta-trip-preview" data-testid="local-trip-preview">
        <p role="alert" className="ta-error">行程预览生成失败：行程数据格式不完整，请检查该版本或重新导入。</p>
      </div>
    );
  }

  return (
    <div className="ta-trip-preview" data-testid="local-trip-preview">
      <style
        data-testid="local-trip-preview-css"
        dangerouslySetInnerHTML={{ __html: view.artifacts.scopedCss }}
      />
      <div
        className="trip-render-host trip-render-host--static"
        data-testid="trip-render-host"
        dangerouslySetInnerHTML={{ __html: view.artifacts.fragment }}
      />
      {view.phases.length > 0 && (
        <div className="ta-chips" data-testid="local-trip-phases">
          {view.phases.map((phase) => (
            <span key={phase.id} className="ta-chip">{phase.label}</span>
          ))}
        </div>
      )}
    </div>
  );
}
