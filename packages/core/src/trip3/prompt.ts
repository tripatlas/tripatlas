/**
 * Trip v3 提示词（生成 / 编辑）。
 * 只描述 Trip v3 一份结构：价格挂在所属对象上、步骤链式衔接、住宿按天给 night。
 * 不写「不确定就标注需现场确认」这种会污染全文的兜底。
 */
import type { TripV3PlanContext } from './validate.js';

export interface TripV3PromptInput {
  plan: TripV3PlanContext & {
    preferences?: string[];
    member_roles?: string[];
    accommodation_standard?: string;
    must_visit?: string[];
    avoid?: string[];
    special_needs?: string;
    notes?: string;
    budget_min_yuan?: number | null;
    budget_max_yuan?: number | null;
  };
  extra_requirements?: string;
}

export interface TripV3EditPromptInput {
  plan: TripV3PlanContext & {
    preferences?: string[];
    member_roles?: string[];
    accommodation_standard?: string;
    must_visit?: string[];
    avoid?: string[];
    special_needs?: string;
    notes?: string;
  };
  version_no: number;
  current_trip: unknown;
  extra_requirements?: string;
}

const FIELD_GUIDE = `Trip v3 结构（只输出一个 JSON 对象，不要代码围栏、不要解释）：
{
  "v": 3,
  "title": "行程标题（含目的地与天数）",
  "summary": ["2–5 条决策要点：为什么这样分区/排顺序/选交通"],
  "places": {
    "<id>": {
      "name": "地点名", "type": "spot|food|city|area|station|airport|hotel", "city": "所属城市",
      "address": "可选：真实地址", "open_note": "可选：开放说明",
      "ticket": { "low": 0, "high": 0, "basis": "per_person", "optional": false, "note": "可选说明" },
      "rating": { "verdict": "必去|值得去|可跳过", "duration": "建议时长", "evidence": "依据", "risk": "风险（可选）" },
      "tips": { "dress": "可选", "food": "可选", "getting_there": "可选", "note": "可选" }
    }
  },
  "days": [
    {
      "title": "当天主题",
      "steps": [
        {
          "place": "地点 id", "slot": "morning|afternoon|evening", "do": "在这里做什么（简短，可含时间/看点）",
          "move": {
            "mode": "air|rail|bus|drive|cableway|shuttle|boat|taxi|transit|walk",
            "how": "怎么走（如 高铁 长沙南→张家界西）", "duration_min": 150,
            "cost": { "low": 0, "high": 0, "basis": "per_person", "note": "可选" },
            "category": "可选：城际交通|当地交通", "line": "可选：车次/线路", "first_last": "可选：首末班",
            "ticket_channel": "可选：购票渠道", "alert": "可选提醒"
          }
        }
      ],
      "meals": {
        "breakfast": { "text": "吃什么（简短）", "cost": { "low": 0, "high": 0, "basis": "per_person" } },
        "lunch": { "text": "…", "cost": { "low": 0, "high": 0 } },
        "dinner": { "text": "…", "cost": { "low": 0, "high": 0 } }
      },
      "night": { "area": "住地片区地点 id（area/city/hotel）", "hotel": "仅真实酒店 id（可选）", "cost": { "low": 0, "high": 0, "basis": "per_group" }, "reason": "住这里的原因", "note": "可选" },
      "note": "可选：当天关键提示"
    }
  ],
  "reminders": [{ "category": "订票时机|避寒|穿衣|关键节点|风险|吃食", "text": "一条真正重要的提醒" }],
  "extras": [{ "day": 1, "label": "可选消费名", "low": 0, "high": 0, "category": "当地交通", "note": "可选" }]
}`;

const HARD_RULES = `硬规则（必须全部满足）：
1. 单一事实源：价格只写在产生它的对象里——交通写 move.cost，门票写 place.ticket，餐食写 meals.<slot>.cost，住宿写 night.cost，其他可选消费写 extras。不要另写预算表，不要写 meta/stays/segments/budget_items/overview。
2. 金额单位是人民币元整数，low ≤ high。move / ticket / meal 默认 per_person（程序会乘出行人数），night 默认 per_group（一间房/一晚的总价）；如果 night.cost 是每人价，必须写 "basis": "per_person"。
3. 天数为 days 天就要输出 days 个 day，顺序即第 1..N 天。除了最后一天，每天必须有 night；最后一天不要 night。
4. 每天 steps 按时间顺序排列；每一个 step.move 表示「从上一个 step（第 1 天首步从出发地；其余每天首步从前一晚住处）到这里」的交通，所以：
   - 第 1 天第 1 个 step 必须带 move（从出发地出发的城际交通，终点是到达站/机场/城市）；
   - 到达后游览、换乘、返程车站都要作为 step 写出来；
   - 最后一天的末尾必须有一个带 move（mode=air 或 rail）的 step，其终点是出发地城市（例如长沙），表示返程；
   - 一天结束时不需要额外写「回酒店」的 step（程序会自动补接驳），但若你把酒店作为 step 写明，必须使用真实的 hotel 地点 id。
5. 交通方式枚举按语义选：飞机 air；高铁/动车/火车 rail；跨城线路大巴/景区大巴 bus（市内公交不要用 bus）；包车/自驾 drive；索道 cableway；景区环保车/摆渡车 shuttle；游船 boat；打车 taxi；市内地铁/公交 transit；步行 walk。高铁绝不能写 air；景区环保车绝不是 city/rail；一个 move 只选一种主要方式（如「公交或打车」按主要方式写并在 how 说明）。
6. 住宿：night.area 指向片区地点（type=area 或 city，如「武陵源区」「张家界市区」）。hotel 字段只在确定真实酒店名时才给（places 中 type=hotel）；没有把握就省略 hotel，只保留片区与价格区间，禁止编造或写「XX附近酒店」「示例酒店」。
7. places 的 id 用英文/拼音小写加连字符（如 zjj-west、wly-area、tianmen），全程引用一致；每个 step 的 place 必须存在。
8. 不要输出经纬度（程序会用本地地名库回填坐标）；不要编造评分、平台、攻略链接。rating 只写 verdict/duration/evidence/risk。
9. 正文（do、slots、tips、reminders）直接写有用信息，不要逐字段复读套话；不确定的票价给合理区间即可，把真正重要的不确定性集中放进 3–6 条 reminders 或对应 move.alert。
10. 预算：每个 move/ticket/meal/night 都要给出真实量级的估算价格，不要漏掉城际交通和住宿；必须让程序汇总后的 low–high 合计落在给定预算区间内——如果常规方案超上限，优先换成更经济的住宿/餐饮、少选可选项目，把合计压回预算内。
11. 行前检查：最后一天要预留从景区/住处回到车站或机场并搭上返程交通的时间；索道/天梯等单独收费的项目把费用写在对应 step.move.cost，已含在门票里的在 how 里注明「含在门票内」。`;
const EXAMPLE = `输出骨架示例（只示意格式，内容为虚构）：
{"v":3,"title":"某地 3 日行程","summary":["住老城 2 晚，步行覆盖核心景点","高铁往返，市内以公交和步行为主"],"places":{"home":{"name":"甲城","type":"city","city":"甲城"},"station":{"name":"甲城南站","type":"station","city":"甲城"},"dest-station":{"name":"乙城站","type":"station","city":"乙城"},"oldtown":{"name":"乙城老城","type":"area","city":"乙城"},"museum":{"name":"乙城博物馆","type":"spot","city":"乙城","ticket":{"low":0,"high":0,"note":"免费预约"},"rating":{"verdict":"值得去","duration":"2 小时","evidence":"核心展陈集中"},"tips":{"note":"周一闭馆"}},"lake":{"name":"乙城湖","type":"spot","city":"乙城","rating":{"verdict":"必去","duration":"2–3 小时","evidence":"环湖步道"}},"food-street":{"name":"老城小吃街","type":"food","city":"乙城"}},"days":[{"title":"抵达老城，湖边散步","steps":[{"place":"dest-station","slot":"morning","do":"出站换乘地铁进城","move":{"mode":"rail","how":"高铁 甲城南→乙城","duration_min":90,"cost":{"low":80,"high":120,"basis":"per_person"},"line":"G1234","ticket_channel":"12306"}},{"place":"oldtown","slot":"afternoon","do":"入住后逛老城","move":{"mode":"transit","how":"地铁 2 号线","duration_min":20,"cost":{"low":2,"high":4}}},{"place":"lake","slot":"afternoon","do":"环湖散步看日落","move":{"mode":"walk","how":"步行 10 分钟"}},{"place":"food-street","slot":"evening","do":"吃当地小吃","move":{"mode":"walk","how":"步行 5 分钟"}}],"meals":{"lunch":{"text":"老城面馆","cost":{"low":20,"high":35}},"dinner":{"text":"小吃街","cost":{"low":40,"high":70}}},"night":{"area":"oldtown","cost":{"low":150,"high":260,"basis":"per_group"},"reason":"步行可达湖边与老城"}}],"reminders":[{"category":"订票时机","text":"高铁票提前 3 天在 12306 购买；博物馆周一闭馆"}],"extras":[]}`;

function listLine(label: string, values: readonly string[] | undefined): string | null {
  const clean = (values ?? []).map((item) => item.trim()).filter(Boolean);
  return clean.length > 0 ? `${label}：${clean.join('、')}` : null;
}

function planLines(plan: TripV3PromptInput['plan']): string[] {
  const lines: string[] = [];
  lines.push(`标题：${plan.title}`);
  lines.push(`出发地：${plan.origin}`);
  lines.push(`目的地：${plan.destinations.join('、') || '（未指定）'}`);
  lines.push(`日期：${plan.date_from ?? '（未定）'} 至 ${plan.date_to ?? '（未定）'}，共 ${plan.days} 天 ${Math.max(0, plan.days - 1)} 晚`);
  lines.push(`出行人数：${plan.travelers} 人`);
  const min = plan.budget_min_yuan ?? null;
  const max = plan.budget_max_yuan ?? null;
  if (min !== null || max !== null) {
    const low = min !== null ? `¥${min}` : '不限';
    const high = max !== null ? `¥${max}` : '不限';
    lines.push(`预算（${plan.travelers} 人全程合计）：${low}–${high}`);
  } else {
    lines.push('预算：未设置（仍要给出合理估算）');
  }
  for (const line of [
    plan.accommodation_standard ? `住宿标准：${plan.accommodation_standard}` : null,
    listLine('偏好', plan.preferences),
    listLine('同行角色', plan.member_roles),
    listLine('必去', plan.must_visit),
    listLine('避开', plan.avoid),
    plan.special_needs ? `特殊需求：${plan.special_needs}` : null,
    plan.notes ? `备注：${plan.notes}` : null,
  ]) {
    if (line) lines.push(line);
  }
  return lines;
}

/** 生成提示词（从零规划）。 */
export function buildTripV3GenerationPrompt(input: TripV3PromptInput): string {
  const lines = planLines(input.plan);
  const extra = input.extra_requirements?.trim();
  return [
    '你是一位熟悉中国交通与景区实操的旅行规划师兼预算会计。请根据下面的需求直接产出 Trip v3 行程 JSON。',
    '',
    '【旅行需求】',
    ...lines,
    ...(extra ? [`补充要求：${extra}`] : []),
    '',
    '【输出结构】',
    FIELD_GUIDE,
    '',
    '【硬规则】',
    HARD_RULES,
    '',
    EXAMPLE,
    '',
    '现在只输出符合 Trip v3 的 JSON 对象（以 {"v":3 开头，不要任何解释或 Markdown 代码围栏）。',
  ].join('\n');
}

/** 编辑提示词：对当前 Trip v3 做修改，回吐完整 Trip v3。 */
export function buildTripV3EditPrompt(input: TripV3EditPromptInput): string {
  const lines = planLines(input.plan);
  const extra = input.extra_requirements?.trim() || '（未提供具体修改要求）';
  return [
    '你是一位旅行规划师。请基于当前 Trip v3 行程按修改要求产出修订后的完整 Trip v3 JSON。',
    '',
    '【旅行需求】',
    ...lines,
    '',
    '【当前行程（Trip v3，版本 v' + String(input.version_no) + '）】',
    JSON.stringify(input.current_trip),
    '',
    '【修改要求】',
    extra,
    '',
    '要求：未涉及的部分保持不变；修改后仍必须满足全部硬规则（住宿晚数、步骤链、返程、预算自洽、不编造酒店/坐标）；只输出一个完整的 Trip v3 JSON 对象，不要解释。',
    '',
    '【输出结构】',
    FIELD_GUIDE,
    '',
    '【硬规则】',
    HARD_RULES,
  ].join('\n');
}
