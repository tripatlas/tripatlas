/**
 * 分享响应 DTO 白名单构造器由核心包统一维护，服务端与 Web 测试桩共用同一实现。
 * 物理隔离红线见 @tripatlas/core 的 publicPlanDto 模块。
 */
import {
  buildPublicPlanDTO as buildSharedPublicPlanDTO,
  type BuildPublicPlanDTOInput,
  type PublicPlanDTO as SharedPublicPlanDTO,
  type PublicStay,
} from '@tripatlas/core';

export type { BuildPublicPlanDTOInput, PublicStay };

/** 服务端生成的白名单 DTO 始终带上 show_map，收窄共享类型中的可选字段。 */
export type PublicPlanDTO = Omit<SharedPublicPlanDTO, 'public_meta'> & {
  public_meta: Omit<SharedPublicPlanDTO['public_meta'], 'show_map'> & { show_map: boolean };
};

export function buildPublicPlanDTO(input: BuildPublicPlanDTOInput): PublicPlanDTO {
  return buildSharedPublicPlanDTO(input) as PublicPlanDTO;
}
