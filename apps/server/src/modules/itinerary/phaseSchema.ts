/**
 * 阶段（Phase）严格 schema，与 `@tripatlas/core` 的 `Phase` 契约对齐，
 * 供行程阶段覆盖与同步命令层共用。
 */
import { z } from 'zod';

export const phaseSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    city: z.string().optional(),
    start_day_no: z.number().int().min(1),
    end_day_no: z.number().int().min(1),
    nights: z.number().int().min(0).optional(),
    source: z.enum(['auto_derived', 'manual']),
    budget_total_low: z.number().optional(),
    budget_total_high: z.number().optional(),
  })
  .strict();
