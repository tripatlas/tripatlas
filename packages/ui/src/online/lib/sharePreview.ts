import { buildPublicPlanDTO } from '@tripatlas/core';
import type { OnlineServices } from '../services.js';
import type { OnlinePublicPlanDTO } from '../types/share.js';
import { daysBetween } from './date.js';

/** 只读取正式行程。分享页读取的是服务端版本，待同步时不能拿本机内容冒充。 */
export async function loadShareSource(services: OnlineServices, planId: string) {
  if (services.sync) {
    const status = await services.sync.readStatus();
    if (status.pendingCount || status.openConflictCount) return null;
  }
  const [plan, active] = await Promise.all([
    services.plans.getPlan(planId),
    services.itinerary.getActiveItinerary(planId),
  ]);
  if (!plan) throw new Error('无法读取计划');
  return {
    version: !active ? '暂无生效行程' : active.kind === 'snapshot' ? '未编号快照' : `版本 v${active.version_no}`,
    project(includeBudget: boolean, roster: string[] | null): OnlinePublicPlanDTO {
      return buildPublicPlanDTO({
        shareId: '',
        generatedAt: new Date().toISOString(),
        includeBudget,
        showMembers: roster !== null,
        includeNotes: true,
        showMap: true,
        plan: {
          name: plan.title,
          subtitle: null,
          origin: plan.origin,
          destinations: plan.destinations,
          headcount: plan.travelers,
          start_date: plan.date_from ?? null,
          end_date: plan.date_to ?? null,
          days: daysBetween(plan.date_from ?? '', plan.date_to ?? ''),
          publicRoster: roster ?? [],
        },
        itinerary: active ? {
          data: { ...active.data },
          phases: active.phases,
          contractVersion: active.data.contract_version,
          rendererVersion: active.data.renderer_version,
        } : null,
      });
    },
  };
}
