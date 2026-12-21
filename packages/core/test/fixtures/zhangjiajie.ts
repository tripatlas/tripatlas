import type { TripPromptInput } from '../../src/trip/prompt.js';
import type { Trip } from '../../src/trip/types.js';

/** 黄金样例对应的计划上下文（长沙 → 张家界，4 天 3 晚，1 人，预算 1000–2000 元）。 */
export const ZHANGJIAJIE_PLAN: TripPromptInput['plan'] = {
  title: '长沙到张家界 4 日游',
  origin: '长沙',
  destinations: ['张家界'],
  date_from: '2026-12-24',
  date_to: '2026-12-27',
  days: 4,
  travelers: 1,
  budget_min_yuan: 1000,
  budget_max_yuan: 2000,
  preferences: [],
  member_roles: [],
  accommodation_standard: '',
  must_visit: [],
  avoid: [],
  special_needs: '',
  notes: '',
};

/**
 * 行程黄金样例：12 月淡季，长沙高铁往返张家界，武陵源 2 晚 + 市区 1 晚。
 * 预算 1325–1994 元（落在计划 1000–2000 内）；高铁/索道/环保车语义正确；
 * 无占位酒店（只给片区）、无「示例」、无「现场确认」刷屏；D4 有「天门山→张家界西站→长沙南」完整链条。
 */
export const ZHANGJIAJIE_GOLDEN: Trip = {
  v: 1,
  title: '长沙到张家界 4 日游（武陵源 2 晚 + 市区 1 晚）',
  summary: [
    '12 月淡季走高铁往返：长沙南—张家界西约 2.5 小时，比飞机更省心且不受天气影响。',
    '前两晚住武陵源标志门附近，D2 全天、D3 上午进山都不用在市区与景区间往返；D3 傍晚转市区，D4 上天门山后直接去张家界西站返程。',
    '门票是最大头：张家界国家森林公园 4 日票含环保车，天门山门票含长索道；百龙天梯与天子山索道单独计费。',
    '淡季住宿与餐饮价格低，整体预算约 1325–1994 元，可控制在 1000–2000 元内。',
  ],
  places: {
    'changsha-city': {
      name: '长沙',
      type: 'city',
      city: '长沙',
      tips: { note: '出发与返程城市；返程高铁到长沙南站，可换乘地铁 2/4 号线进城。' },
    },
    'changsha-south': {
      name: '长沙南站',
      type: 'station',
      city: '长沙',
      open_note: '高铁站，建议提前 40 分钟到站',
    },
    'zjj-west': {
      name: '张家界西站',
      type: 'station',
      city: '张家界',
      open_note: '高铁站；出站广场有发往武陵源与市区的线路大巴',
      tips: { getting_there: '去武陵源乘线路大巴约 1 小时；去市区打车约 20 分钟。' },
    },
    'wly-area': {
      name: '武陵源区',
      type: 'area',
      city: '张家界',
      tips: { note: '武陵源城区，餐饮与住宿集中在溪布街、标志门一带，步行可到森林公园标志门。' },
    },
    biaozhimen: {
      name: '武陵源标志门',
      type: 'area',
      city: '张家界',
      open_note: '张家界国家森林公园东门（吴家峪门票站）',
      tips: { getting_there: '从武陵源城区步行约 10–15 分钟；首班环保车随开园时间发车。' },
    },
    senlin: {
      name: '张家界国家森林公园',
      type: 'spot',
      city: '张家界',
      ticket: { low: 150, high: 210, basis: 'per_person', note: '四日票，含园内环保车；首次入园需录指纹' },
      rating: {
        verdict: '必去',
        duration: '1.5 天',
        evidence: '世界自然遗产，石英砂岩峰林的核心景观都集中在园内',
        risk: '12 月山顶可能结冰，索道/天梯遇检修或大风会停运，出发前看景区公告',
      },
      tips: {
        getting_there: '从标志门（吴家峪门票站）进园，乘环保车到百龙天梯下站或天子山索道下站。',
        note: '门票四日有效，D2 与 D3 两天都用同一张票；园内餐饮少且贵，带干粮和热水。',
      },
    },
    yuanjiajie: {
      name: '袁家界',
      type: 'spot',
      city: '张家界',
      rating: {
        verdict: '必去',
        duration: '2–3 小时',
        evidence: '《阿凡达》悬浮山取景灵感地，迷魂台、天下第一桥视野最好',
      },
      tips: { note: '百龙天梯上山后乘环保车到迷魂台入口，上午光线更适合拍照。' },
    },
    yangjiajie: {
      name: '杨家界',
      type: 'spot',
      city: '张家界',
      rating: {
        verdict: '值得去',
        duration: '2 小时',
        evidence: '天然长城峰墙景观，游客比袁家界少',
        risk: '部分步道台阶陡，结冰时量力而行',
      },
    },
    tianzishan: {
      name: '天子山',
      type: 'spot',
      city: '张家界',
      rating: {
        verdict: '值得去',
        duration: '2 小时',
        evidence: '御笔峰、仙女散花与贺龙公园，俯瞰峰林的开阔视角',
      },
      tips: { getting_there: '从标志门乘环保车到天子山索道下站，索道上山后步行游览。' },
    },
    'shili-gallery': {
      name: '十里画廊',
      type: 'spot',
      city: '张家界',
      ticket: { low: 30, high: 45, basis: 'per_person', optional: true, note: '观光小火车单程；体力好可步行' },
      rating: {
        verdict: '值得去',
        duration: '1.5 小时',
        evidence: '峡谷步道平缓，三姐妹峰、采药老人等象形石集中',
      },
    },
    'zjj-city': {
      name: '张家界市区',
      type: 'area',
      city: '张家界',
      tips: { getting_there: '武陵源汽车站乘线路大巴约 1 小时到市区；天门山索道下站就在火车站附近。' },
    },
    'tianmen-cable': {
      name: '天门山索道下站',
      type: 'spot',
      city: '张家界',
      tips: { getting_there: '市区打车或步行可达，索道下站靠近张家界站。' },
    },
    tianmen: {
      name: '天门山',
      type: 'spot',
      city: '张家界',
      ticket: { low: 200, high: 240, basis: 'per_person', note: '门票含上下山长索道；玻璃栈道鞋套现场另付' },
      rating: {
        verdict: '必去',
        duration: '半天',
        evidence: '天门洞、玻璃栈道与 7 公里长索道，冬季云海概率高',
        risk: '大风或结冰可能停运索道；山顶比市区低 5–8℃，注意保暖防滑',
      },
      tips: { getting_there: '从市区索道下站乘长索道上山，约 30 分钟。' },
    },
  },
  days: [
    {
      title: '高铁到张家界，大巴进武陵源',
      steps: [
        {
          id: 'd1-1',
          place: 'zjj-west',
          slot: 'morning',
          do: '高铁抵达张家界西站，出站换乘去武陵源的线路大巴',
          move: {
            mode: 'rail',
            how: '高铁 长沙南→张家界西',
            duration_min: 150,
            cost: { low: 95, high: 145, basis: 'per_person', note: '二等座' },
            line: 'G/D 字头，班次以 12306 为准',
            ticket_channel: '12306',
          },
        },
        {
          id: 'd1-2',
          place: 'wly-area',
          slot: 'afternoon',
          do: '乘线路大巴到武陵源城区，到标志门附近的住处放行李',
          move: {
            mode: 'bus',
            how: '线路大巴 张家界西站→武陵源',
            duration_min: 60,
            cost: { low: 30, high: 50, basis: 'per_person' },
            ticket_channel: '出站口售票或扫码',
          },
        },
        {
          id: 'd1-3',
          place: 'biaozhimen',
          slot: 'afternoon',
          do: '步行到标志门踩点，确认次日开园与环保车时间',
          move: { mode: 'walk', how: '步行', duration_min: 12 },
        },
      ],
      meals: {
        lunch: { text: '武陵源城区嗦一碗米粉', cost: { low: 25, high: 40 } },
        dinner: { text: '三下锅或土家菜', cost: { low: 35, high: 60 } },
      },
      night: {
        area: 'wly-area',
        cost: { low: 90, high: 160, basis: 'per_group' },
        reason: '住标志门附近，D2 一早就进山；淡季客栈与连锁单间价格低，当天再比价即可',
      },
      note: '淡季大巴班次会减少，出站先看末班时间；门票可在官方公众号提前实名预约。',
    },
    {
      title: '张家界国家森林公园：袁家界 + 杨家界',
      steps: [
        {
          id: 'd2-1',
          place: 'senlin',
          slot: 'morning',
          do: '从标志门进园，乘环保车前往百龙天梯下站',
          move: { mode: 'walk', how: '步行至标志门检票口', duration_min: 12 },
        },
        {
          id: 'd2-2',
          place: 'yuanjiajie',
          slot: 'morning',
          do: '百龙天梯上山后游袁家界：迷魂台、天下第一桥',
          move: {
            mode: 'shuttle',
            how: '园内环保车 + 百龙天梯',
            duration_min: 40,
            cost: { low: 65, high: 72, basis: 'per_person', note: '百龙天梯单程' },
          },
        },
        {
          id: 'd2-3',
          place: 'yangjiajie',
          slot: 'afternoon',
          do: '乘环保车到杨家界，走天然长城观景线',
          move: { mode: 'shuttle', how: '园内环保车', duration_min: 20 },
        },
      ],
      meals: {
        breakfast: { text: '住处附近早餐店', cost: { low: 10, high: 15 } },
        lunch: { text: '自带干粮与热水，山上简餐', cost: { low: 25, high: 40 } },
        dinner: { text: '回武陵源城区吃土家菜', cost: { low: 35, high: 60 } },
      },
      night: {
        area: 'wly-area',
        cost: { low: 90, high: 160, basis: 'per_group' },
        reason: '同一片区连住第二晚，不换酒店、不搬行李',
      },
      note: '百龙天梯与园内环保车冬季可能因检修或结冰调整，早上进园先看电子屏公告。',
    },
    {
      title: '天子山、十里画廊，傍晚转市区',
      steps: [
        {
          id: 'd3-1',
          place: 'senlin',
          slot: 'morning',
          do: '再次从标志门进园，乘环保车到天子山索道下站',
          move: { mode: 'walk', how: '步行至标志门，换园内环保车', duration_min: 35 },
        },
        {
          id: 'd3-2',
          place: 'tianzishan',
          slot: 'morning',
          do: '天子山索道上山，游御笔峰、仙女散花与贺龙公园',
          move: {
            mode: 'cableway',
            how: '天子山索道',
            duration_min: 15,
            cost: { low: 65, high: 72, basis: 'per_person' },
          },
        },
        {
          id: 'd3-3',
          place: 'shili-gallery',
          slot: 'afternoon',
          do: '环保车到十里画廊，沿峡谷步道看三姐妹峰（可乘小火车省力）',
          move: { mode: 'shuttle', how: '园内环保车', duration_min: 25 },
        },
        {
          id: 'd3-4',
          place: 'zjj-city',
          slot: 'evening',
          do: '出园取行李，乘线路大巴到张家界市区，入住天门山索道站附近',
          move: {
            mode: 'bus',
            how: '线路大巴 武陵源→张家界市区',
            duration_min: 60,
            cost: { low: 30, high: 50, basis: 'per_person' },
            ticket_channel: '武陵源汽车站购票',
          },
        },
      ],
      meals: {
        breakfast: { text: '住处附近早餐店', cost: { low: 10, high: 15 } },
        lunch: { text: '出园后在武陵源城区简餐', cost: { low: 25, high: 40 } },
        dinner: { text: '市区吃湘菜小炒', cost: { low: 35, high: 60 } },
      },
      night: {
        area: 'zjj-city',
        cost: { low: 90, high: 160, basis: 'per_group' },
        reason: '靠近天门山索道下站与张家界西站方向，D4 上山和返程都顺路',
      },
      note: 'D3 下午从十里画廊回标志门取行李约需 1 小时；武陵源到市区的末班大巴别错过。',
    },
    {
      title: '天门山登顶，高铁返长沙',
      steps: [
        {
          id: 'd4-1',
          place: 'tianmen-cable',
          slot: 'morning',
          do: '退房寄存行李，步行到天门山索道下站换票',
          move: { mode: 'walk', how: '步行至索道下站', duration_min: 12 },
        },
        {
          id: 'd4-2',
          place: 'tianmen',
          slot: 'morning',
          do: '乘长索道上山，走玻璃栈道、看天门洞（东线/西线环线约 3–4 小时）',
          move: { mode: 'cableway', how: '天门山长索道（含在门票内）', duration_min: 30 },
        },
        {
          id: 'd4-3',
          place: 'zjj-west',
          slot: 'afternoon',
          do: '索道下山，回住处取行李后打车到张家界西站',
          move: {
            mode: 'taxi',
            how: '打车 索道下站→住处取行李→张家界西站',
            duration_min: 35,
            cost: { low: 25, high: 40, basis: 'per_group' },
          },
        },
        {
          id: 'd4-4',
          place: 'changsha-city',
          slot: 'evening',
          do: '高铁返回长沙南站，换地铁回市区',
          move: {
            mode: 'rail',
            how: '高铁 张家界西→长沙南',
            duration_min: 150,
            cost: { low: 95, high: 145, basis: 'per_person', note: '二等座' },
            line: 'G/D 字头，班次以 12306 为准',
            ticket_channel: '12306',
          },
        },
      ],
      meals: {
        breakfast: { text: '市区早餐店', cost: { low: 10, high: 15 } },
        lunch: { text: '山顶简餐或自带干粮', cost: { low: 25, high: 40 } },
        dinner: { text: '返抵长沙后简餐', cost: { low: 35, high: 60 } },
      },
      note: '返程高铁建议买 16:30 之后的班次，给天门山留足 4 小时；索道因大风停运时改走天门洞快线索道。',
    },
  ],
  reminders: [
    { category: '订票时机', text: '往返高铁票提前在 12306 购买；张家界国家森林公园与天门山门票在官方公众号提前实名预约。' },
    { category: '避寒', text: '12 月下旬张家界市区约 0–10℃，山顶可低至 -5℃ 并有结冰，带保暖外套、手套和防滑鞋。' },
    { category: '关键节点', text: 'D3 傍晚从武陵源转市区、D4 下午从市区去张家界西站，两段都留足 1 小时以上余量。' },
    { category: '风险', text: '百龙天梯、天子山索道与天门山索道遇大风或结冰可能停运，出发前查看景区公告并准备步行替代方案。' },
  ],
  extras: [],
};
