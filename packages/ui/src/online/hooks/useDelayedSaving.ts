import { useEffect, useState } from 'react';

const SAVE_PROGRESS_DELAY_MS = 400;

/** 只延迟进度提示；快速保存直接显示结果，不改变保存请求本身。 */
export function useDelayedSaving(saving: boolean) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!saving) {
      setVisible(false);
      return undefined;
    }
    const timer = setTimeout(() => setVisible(true), SAVE_PROGRESS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [saving]);

  return { showSaving: saving && visible, dismissSaving: () => setVisible(false) };
}
