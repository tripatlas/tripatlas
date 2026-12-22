import { describe, expect, it } from 'vitest';
import { flattenAiPrompt } from '../../src/services/aiProtocol.js';
import {
  buildTripGenerationLayeredPrompt,
  buildTripGenerationPrompt,
  buildTripPatchLayeredPrompt,
  buildTripPatchPrompt,
  buildTripValidationRepairPrompt,
  type Trip,
  type TripPromptInput,
} from '../../src/trip/index.js';
import { ZHANGJIAJIE_GOLDEN, ZHANGJIAJIE_PLAN } from '../fixtures/zhangjiajie.js';

function golden(): Trip {
  return JSON.parse(JSON.stringify(ZHANGJIAJIE_GOLDEN)) as Trip;
}

describe('提示词分层与前缀缓存', () => {
  it('生成提示词：稳定指令在 system，跨计划完全相同；计划资料与补充要求只在 user', () => {
    const first = buildTripGenerationLayeredPrompt({
      plan: ZHANGJIAJIE_PLAN,
      extra_requirements: '节奏慢一点',
    });
    const otherPlan: TripPromptInput['plan'] = {
      ...ZHANGJIAJIE_PLAN,
      title: '另一个完全不同的计划',
      origin: '上海',
      destinations: ['大理'],
      notes: '想住洱海边',
    };
    const second = buildTripGenerationLayeredPrompt({
      plan: otherPlan,
      extra_requirements: '多安排当地美食',
    });

    expect(first.system).toBe(second.system);
    expect(first.system).toContain('【输出结构】');
    expect(first.system).toContain('【硬规则】');
    expect(first.system).not.toContain(ZHANGJIAJIE_PLAN.title);
    expect(first.system).not.toContain('节奏慢一点');
    expect(first.system).not.toContain('另一个完全不同的计划');
    expect(first.system).not.toContain('上海');

    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.role).toBe('user');
    expect(first.messages[0]?.content).toContain('【旅行需求】');
    expect(first.messages[0]?.content).toContain(`标题：${ZHANGJIAJIE_PLAN.title}`);
    expect(first.messages[0]?.content).toContain('补充要求：节奏慢一点');
    expect(first.messages[0]?.content).not.toContain('【硬规则】');
    expect(second.messages[0]?.content).toContain('标题：另一个完全不同的计划');
    expect(second.messages[0]?.content).toContain('补充要求：多安排当地美食');
  });

  it('生成提示词：字符串形态由分层形态扁平化得到，稳定内容排在计划资料之前', () => {
    const input = { plan: ZHANGJIAJIE_PLAN, extra_requirements: '节奏慢一点' };
    const layered = buildTripGenerationLayeredPrompt(input);
    const prompt = buildTripGenerationPrompt(input);
    expect(prompt).toBe(flattenAiPrompt(layered));
    expect(prompt.indexOf('【输出结构】')).toBeLessThan(prompt.indexOf('【硬规则】'));
    expect(prompt.indexOf('【硬规则】')).toBeLessThan(prompt.indexOf('【旅行需求】'));
    expect(prompt.indexOf('【旅行需求】')).toBeLessThan(prompt.indexOf('补充要求：节奏慢一点'));
    expect(prompt).toContain('night');
    expect(prompt).toContain('rail');
  });

  it('编辑提示词：补丁规则在 system，计划资料、相关切片与修改要求在 user', () => {
    const input = {
      plan: ZHANGJIAJIE_PLAN,
      version_no: 2,
      current_trip: golden(),
      extra_requirements: '把第二天下午的袁家界改成慢慢走',
    };
    const layered = buildTripPatchLayeredPrompt(input);
    expect(layered.system).toContain('addReminder');
    expect(layered.system).toContain('不要用 setReminders 覆盖已有提醒');
    expect(layered.system).toContain('【输出示例（内容仅示意格式）】');
    expect(layered.system).not.toContain(ZHANGJIAJIE_PLAN.title);
    expect(layered.system).not.toContain('把第二天下午的袁家界改成慢慢走');
    expect(layered.system).not.toContain('"version_no"');
    expect(layered.system).not.toContain('"related_days"');
    expect(layered.system).not.toContain(golden().title);

    expect(layered.messages).toHaveLength(1);
    const user = layered.messages[0]?.content ?? '';
    expect(user).toContain('【旅行需求】');
    expect(user).toContain(`标题：${ZHANGJIAJIE_PLAN.title}`);
    expect(user).toContain('【相关切片');
    expect(user).toContain('"version_no":2');
    expect(user).toContain('d2-1');
    expect(user).toContain('【修改要求】');
    expect(user).toContain('把第二天下午的袁家界改成慢慢走');
    expect(user).not.toContain('addReminder');

    const prompt = buildTripPatchPrompt(input);
    expect(prompt).toBe(flattenAiPrompt(layered));
    expect(prompt).toContain('相关切片');
    expect(prompt).toContain('"ops"');
  });

  it('校验修复消息只包含问题清单与目标格式，不含原始需求', () => {
    const create = buildTripValidationRepairPrompt({
      mode: 'create',
      problems: ['- days：需要 2 天，实际 3 天'],
    });
    expect(create).toContain('【校验未通过的问题（逐条修正）】');
    expect(create).toContain('- days：需要 2 天，实际 3 天');
    expect(create).toContain('完整的行程 JSON 对象');

    const edit = buildTripValidationRepairPrompt({
      mode: 'edit',
      problems: ['- ops：补丁无法应用'],
    });
    expect(edit).toContain('- ops：补丁无法应用');
    expect(edit).toContain('完整的补丁 JSON 对象');
    expect(edit).not.toContain('行程 JSON 对象');
  });
});
