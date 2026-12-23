/**
 * 行程提示词（整份生成；局部编辑见 patch.ts）。
 * 只描述行程一份结构：价格挂在所属对象上、步骤链式衔接、住宿按天给 night。
 * 不写「不确定就标注需现场确认」这种会污染全文的兜底。
 */
import { flattenAiPrompt, type AiLayeredPrompt } from '../services/aiProtocol.js';
import type { TripPlanContext } from './validate.js';

export interface TripPromptInput {
  plan: TripPlanContext & {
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
  /** 两阶段生成时由平台地理编码核实的坐标参考（仅追加到 user 消息，不破坏 system 缓存前缀）。 */
  coordinate_reference?: string;
}

/** 地点清单提取结果（两阶段生成第一阶段，不含坐标）。 */
export interface TripPlaceListEntry {
  key: string;
  name: string;
  type: 'spot' | 'food' | 'city' | 'area' | 'station' | 'airport' | 'hotel';
  city: string;
  address: string;
  search_query: string;
}

/** 两阶段生成：第一阶段只提取紧凑地点清单，交给平台做地理编码核实。 */
export function buildTripPlaceListLayeredPrompt(input: TripPromptInput): AiLayeredPrompt {
  const lines = planLines(input.plan);
  const extra = input.extra_requirements?.trim();
  const system = [
    '你是旅行规划助手，负责在正式规划行程前先提取本次行程涉及的地点清单，供平台用地图服务核实坐标。',
    '',
    '【输出结构】只输出一个 JSON 对象（以 {"places":[ 开头，不要任何解释或 Markdown 代码围栏）：',
    '{"places":[{"key":"home-city","name":"长沙","type":"city","city":"长沙","address":"","search_query":"长沙"}]}',
    '',
    '【规则】',
    '1. 覆盖出发地、返程出发地城市、每天的关键景点/街区/餐饮片区/住宿片区与到达离开的交通枢纽；数量控制在 8–40 个，重点完整而不是堆砌。',
    '2. type 只能是 spot|food|city|area|station|airport|hotel；name 用地图上可搜索的真实官方或常用名称，不要造占位名或聚合名。',
    '3. city 填真实城市名；address 尽量填真实道路/门牌/景区入口位置，没有就留空字符串；search_query 填最适合地图检索的名称（通常同 name，可加城市前缀）。',
    '4. key 用英文/拼音小写 + 连字符，全局唯一；正式生成行程时必须沿用这些 key。',
    '5. 不要输出坐标（lat/lng/crs），坐标由平台核实；不确定真实存在的地点不要列入。',
  ].join('\n');
  return {
    system,
    messages: [
      {
        role: 'user',
        content: ['【旅行需求】', ...lines, ...(extra ? ['', `补充要求：${extra}`] : [])].join('\n'),
      },
    ],
  };
}

const FIELD_GUIDE = `行程 JSON 结构（顶层 "v" 固定为 1；只输出一个 JSON 对象，不要代码围栏、不要解释）：
{
  "v": 1,
  "title": "行程标题（含目的地与天数）",
  "summary": ["2–5 条决策要点：为什么这样分区/排顺序/选交通"],
  "places": {
    "<id>": {
      "name": "地点名（真实存在、地图可搜索的官方或常用名称）", "type": "spot|food|city|area|station|airport|hotel", "city": "所属城市（真实城市名）",
      "coords": { "lat": 25.6789, "lng": 113.2345, "crs": "gcj02" }, // 可选：真实坐标，优先 gcj02；只有 wgs84/bd09 时如实填 crs；不确定就省略，不要编造
      "address": "尽量填写：真实街道门牌、所在道路或景区入口位置", "open_note": "可选：开放说明",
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
          "id": "步骤 id（全局唯一，如 d1-1；跨修改保持不变）", "place": "地点 id", "slot": "morning|afternoon|evening", "start_time": "可选：HH:MM（如 09:30）", "do": "在这里做什么（简短，可含时间/看点）",
          "move": {
            "mode": "air|rail|bus|drive|cableway|shuttle|boat|taxi|transit|walk",
            "from": "可选：本段出发地点 id（places 中已有；如出发车站、机场或城市）",
            "how": "怎么走（如 高铁 长沙南→张家界西）", "duration_min": 150,
            "cost": { "low": 0, "high": 0, "basis": "per_person", "note": "可选" },
            "category": "可选：城际交通|当地交通", "line": "可选：车次/线路", "first_last": "可选：首末班",
            "ticket_channel": "可选：购票渠道", "alert": "可选提醒"
          }
        }
      ],
      "meals": {
        "breakfast": { "text": "吃什么（简短）", "start_time": "可选：HH:MM", "cost": { "low": 0, "high": 0, "basis": "per_person" } },
        "lunch": { "text": "…", "start_time": "可选：HH:MM", "cost": { "low": 0, "high": 0 } },
        "dinner": { "text": "…", "start_time": "可选：HH:MM", "cost": { "low": 0, "high": 0 } }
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
4. 每天 steps 按时间顺序排列，slot 必须单调 morning → afternoon → evening（不能 evening 后再出现 morning/afternoon 步骤）；已知时刻时写 start_time（24 小时制 HH:MM，如 09:30），step 与餐食时间不得倒退，餐食按早餐→午餐→晚餐顺序。每一个 step.move 表示「从上一个 step（第 1 天首步从出发地；其余每天首步从前一晚住处）到这里」的交通，所以：
   - 第 1 天第 1 个 step 必须带 move（从出发地出发的城际交通，终点是到达站/机场/城市）；若 places 中有实际出发站/机场/城市地点，务必用 move.from 指向该地点 id（如长沙南站），让出发站作为普通地点拥有真实名称与坐标；缺省时才回退到计划的出发地；
   - 其他交通段默认从上一节点出发；只有实际出发地与上一节点不同（如从酒店/景点直接去车站）时才写 move.from，且必须引用 places 中已有地点；
   - 到达后游览、换乘、返程车站都要作为 step 写出来；
   - 最后一天的末尾必须有一个带 move（mode=air 或 rail）的 step，其终点是出发地城市（例如长沙），表示返程；
   - 一天结束时不需要额外写「回酒店」的 step（程序会自动补接驳），但若你把酒店作为 step 写明，必须使用真实的 hotel 地点 id。
5. 交通方式枚举按语义选：飞机 air；高铁/动车/火车 rail；跨城线路大巴/景区大巴 bus（市内公交不要用 bus）；包车/自驾 drive；索道 cableway；景区环保车/摆渡车 shuttle；游船 boat；打车 taxi；市内地铁/公交 transit；步行 walk。高铁绝不能写 air；景区环保车绝不是 city/rail；一个 move 只选一种主要方式（如「公交或打车」按主要方式写并在 how 说明）。
6. 住宿：night.area 指向片区地点（type=area 或 city，如「武陵源区」「张家界市区」），name 用真实行政区 / 乡镇 / 街道 / 景区名（如「清溪镇」「汤泉街道」），不要造「XX住宿片区」「XX住宿区」这类虚构名称。hotel 字段只在确定真实酒店名时才给（places 中 type=hotel）；没有把握就省略 hotel，只保留片区与价格区间，禁止编造或写「XX附近酒店」「示例酒店」。
7. places 的 id 用英文/拼音小写加连字符（如 zjj-west、wly-area、tianmen），全程引用一致；每个 step 的 place 必须存在。每个 step 还必须有全局唯一的 id（1–24 位小写字母、数字或短横线，如 d1-1、d2-3），不要与任何已有步骤 id 重复。
8. 地点必须真实可定位：每个 place 的 name 用地图上能搜到的真实全称（官方景区 / 场馆 / 车站 / 街道 / 餐馆 / 酒店名），并填写 city 与尽量填写 address；禁止编造「XX风味餐馆聚集区」「XX镇本地餐馆」「XX住宿片区」「XX周边美食」「XX市区」这类聚合或占位名称。餐饮没有具体店名时，用真实存在的街道 / 美食街 / 商圈名（type=food，如「坡子街」「太平老街」）；城区 / 片区用真实行政区 / 乡镇 / 街道 / 景区名（type=area 或 city）。同一个真实地点只建一个 place。
9. 每个地点尽量输出真实坐标（coords: {lat, lng, crs}），优先 gcj02（高德/腾讯）；若只掌握 wgs84（GPS）或 bd09（百度）也照实填写 crs（系统会转换）；不确定就省略 coords，不要编造。不要编造评分、平台、攻略链接。rating 只写 verdict/duration/evidence/risk。
10. 正文（do、slots、tips、reminders）直接写有用信息，不要逐字段复读套话；不确定的票价给合理区间即可，把真正重要的不确定性集中放进 3–6 条 reminders 或对应 move.alert。
11. 预算：每个 move/ticket/meal/night 都要给出真实量级的估算价格，不要漏掉城际交通和住宿；必须让程序汇总后的 low–high 合计落在给定预算区间内——如果常规方案超上限，优先换成更经济的住宿/餐饮、少选可选项目，把合计压回预算内。
12. 行前检查：最后一天要预留从景区/住处回到车站或机场并搭上返程交通的时间；索道/天梯等单独收费的项目把费用写在对应 step.move.cost，已含在门票里的在 how 里注明「含在门票内」。`;
const EXAMPLE = `输出骨架示例（只示意格式，内容为虚构）：
{"v":1,"title":"某地 3 日行程","summary":["住老城 2 晚，步行覆盖核心景点","高铁往返，市内以公交和步行为主"],"places":{"home":{"name":"甲城","type":"city","city":"甲城"},"station":{"name":"甲城南站","type":"station","city":"甲城"},"dest-station":{"name":"乙城站","type":"station","city":"乙城","coords":{"lat":30.123,"lng":120.321,"crs":"gcj02"}},"oldtown":{"name":"乙城老城","type":"area","city":"乙城","coords":{"lat":30.131,"lng":120.334,"crs":"gcj02"}},"museum":{"name":"乙城博物馆","type":"spot","city":"乙城","coords":{"lat":30.135,"lng":120.338,"crs":"wgs84"},"address":"人民路 1 号","ticket":{"low":0,"high":0,"note":"免费预约"},"rating":{"verdict":"值得去","duration":"2 小时","evidence":"核心展陈集中"},"tips":{"note":"周一闭馆"}},"lake":{"name":"乙城湖","type":"spot","city":"乙城","rating":{"verdict":"必去","duration":"2–3 小时","evidence":"环湖步道"}},"food-street":{"name":"人民路","type":"food","city":"乙城","address":"人民路"}},"days":[{"title":"抵达老城，湖边散步","steps":[{"id":"d1-1","place":"dest-station","slot":"morning","do":"出站换乘地铁进城","move":{"mode":"rail","from":"station","how":"高铁 甲城南→乙城","duration_min":90,"cost":{"low":80,"high":120,"basis":"per_person"},"line":"G1234","ticket_channel":"12306"}},{"id":"d1-2","place":"oldtown","slot":"afternoon","do":"入住后逛老城","move":{"mode":"transit","how":"地铁 2 号线","duration_min":20,"cost":{"low":2,"high":4}}},{"id":"d1-3","place":"lake","slot":"afternoon","do":"环湖散步看日落","move":{"mode":"walk","how":"步行 10 分钟"}},{"id":"d1-4","place":"food-street","slot":"evening","do":"吃当地小吃","move":{"mode":"walk","how":"步行 5 分钟"}}],"meals":{"lunch":{"text":"老城面馆","cost":{"low":20,"high":35}},"dinner":{"text":"小吃街","cost":{"low":40,"high":70}}},"night":{"area":"oldtown","cost":{"low":150,"high":260,"basis":"per_group"},"reason":"步行可达湖边与老城"}}],"reminders":[{"category":"订票时机","text":"高铁票提前 3 天在 12306 购买；博物馆周一闭馆"}],"extras":[]}`;

function listLine(label: string, values: readonly string[] | undefined): string | null {
  const clean = (values ?? []).map((item) => item.trim()).filter(Boolean);
  return clean.length > 0 ? `${label}：${clean.join('、')}` : null;
}

export function planLines(plan: TripPromptInput['plan']): string[] {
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

/**
 * 分层生成提示词（从零规划）：稳定指令全部在 system，跨计划复用供应商前缀缓存；
 * 计划资料与本次补充要求只出现在 user 消息中。
 */
export function buildTripGenerationLayeredPrompt(input: TripPromptInput): AiLayeredPrompt {
  const lines = planLines(input.plan);
  const extra = input.extra_requirements?.trim();
  return {
    system: [
      '你是一位熟悉中国交通与景区实操的旅行规划师兼预算会计。请根据用户给出的旅行需求直接产出一份完整的行程 JSON（顶层版本字段 v 固定为 1）。',
      '',
      '【输出结构】',
      FIELD_GUIDE,
      '',
      '【硬规则】',
      HARD_RULES,
      '',
      EXAMPLE,
      '',
      '现在只输出符合上述结构的完整行程 JSON 对象（以 {"v":1 开头，不要任何解释或 Markdown 代码围栏）。',
    ].join('\n'),
    messages: [
      {
        role: 'user',
        content: [
          '【旅行需求】',
          ...lines,
          ...(extra ? ['', `补充要求：${extra}`] : []),
          ...(input.coordinate_reference ? ['', input.coordinate_reference] : []),
        ].join('\n'),
      },
    ],
  };
}

/** 生成提示词（从零规划）。 */
export function buildTripGenerationPrompt(input: TripPromptInput): string {
  return flattenAiPrompt(buildTripGenerationLayeredPrompt(input));
}

export interface TripValidationRepairInput {
  /** create=整份行程；edit=局部补丁。 */
  mode: 'create' | 'edit';
  /** 逐条校验问题（如 `- 路径：原因`）。 */
  problems: readonly string[];
}

/** 校验重试时追加给模型的 user 消息；只追加在对话末尾，不改写之前的缓存前缀。 */
export function buildTripValidationRepairPrompt(input: TripValidationRepairInput): string {
  const target =
    input.mode === 'edit'
      ? '请只修正上述问题并重新输出完整的补丁 JSON 对象（{"reply":"…","ops":[…]}，不要解释、不要代码围栏）。'
      : '请只修正上述问题并重新输出完整的行程 JSON 对象（以 {"v":1 开头，不要解释、不要代码围栏）。';
  return [
    '你上一次的输出未通过校验，请逐条修正以下问题后重新输出。',
    '',
    '【校验未通过的问题（逐条修正）】',
    ...input.problems,
    '',
    target,
  ].join('\n');
}

