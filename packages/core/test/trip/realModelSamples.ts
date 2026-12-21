/**
 * 真实模型输出回归夹具（由独立子 agent 作为外部 AI，仅根据当前提示词生成）。
 *
 * 目的：用真实模型回复验证补丁解析 / 宽容处理 / 失败分类的稳定性；
 * 修改提示词或解析器后这些样本必须仍能被正确接受或给出明确失败类型。
 */
export interface RealModelOutputSample {
  id: string;
  /** 场景说明（不是模型名称）。 */
  scenario: string;
  /** 对应提示词文件 / 场景 key。 */
  promptKey: 'patch-casual' | 'patch-rain' | 'patch-question' | 'create-full' | 'full-edit';
  /** 模型原始回复（逐字记录，未手工修正）。 */
  raw: string;
}

export const REAL_MODEL_OUTPUT_SAMPLES: readonly RealModelOutputSample[] = [
  {
    id: 'patch-casual',
    scenario: '修改已有行程：第二天下午袁家界慢走 + 整体轻松 + 穿鞋提醒',
    promptKey: 'patch-casual',
    raw: `{"reply":"第二天改为上午进园上山、下午在袁家界慢慢游，取消杨家界以减轻强度，并新增一条穿鞋提醒。","ops":[{"op":"setDayTitle","day_no":2,"title":"张家界国家森林公园：袁家界慢游"},{"op":"setStepSlot","step_id":"d2-2","slot":"afternoon"},{"op":"setStepDo","step_id":"d2-2","do":"百龙天梯上山后，在袁家界慢慢游览迷魂台、天下第一桥，不赶路，累了就休息"},{"op":"removeStep","step_id":"d2-3"},{"op":"addReminder","reminder":{"category":"穿衣","text":"穿防滑、鞋底较软且合脚的徒步鞋或运动鞋，不要穿新鞋或高跟鞋。"}}]}`,
  },
  {
    id: 'patch-question',
    scenario: '只咨询不改行程：带老人第三天会不会太累',
    promptKey: 'patch-question',
    raw: `{"reply":"（按你的要求不改行程）第三天不算特别赶，但对老人来说是四天里最累的一天：上午要再次进园、换乘环保车和天子山索道并步行游览天子山，下午去十里画廊，傍晚还要出园取行李、坐约1小时大巴转市区，中间换乘和步行较多，且12月下旬山顶可能结冰、气温低至-5℃。如果老人腿脚还可以、平时有散步习惯，放慢节奏是能完成的，建议天子山索道上下、十里画廊直接坐观光小火车省力、每一步之间多留休息时间，并穿保暖防滑的鞋；若老人膝盖不好或体力偏弱，可以把十里画廊整段去掉，甚至考虑从武陵源包车或打车去市区，减少取行李和候车的折腾。","ops":[]}`,
  },
  {
    id: 'patch-rain',
    scenario: '下雨备选：第三天下午安排可避雨地点并补雨天提醒',
    promptKey: 'patch-rain',
    raw: `{"reply":"第三天下午新增雨天备选：下雨时跳过十里画廊，改去水绕四门的张家界世界地质公园博物馆室内避雨（免费，预算不变），并补了一条雨天提醒。","ops":[{"op":"upsertPlace","place_id":"zjj-geopark-museum","place":{"name":"张家界世界地质公园博物馆","type":"spot","city":"张家界","open_note":"9:00–16:00，以景区当日公告为准","ticket":{"low":0,"high":0,"basis":"per_person","note":"免费开放；5D 体验馆等另行收费，可自愿选择"},"rating":{"verdict":"值得去","duration":"1–1.5 小时","evidence":"位于水绕四门，室内展厅介绍张家界地貌与生态，免费开放，下雨时可入馆避雨","risk":"闭馆较早，下午需留足时间；5D 体验馆另行收费"},"tips":{"getting_there":"在园内乘环保车到水绕四门站即到；雨天从天子山下山后前往最顺路","note":"免费入馆，室内可避雨；建议 14:30 前到馆，参观 1–1.5 小时后乘环保车回标志门取行李"}}},{"op":"setDayTitle","day_no":3,"title":"天子山、十里画廊（雨天改地质公园博物馆），傍晚转市区"},{"op":"setStepDo","step_id":"d3-3","do":"若天晴，乘环保车到十里画廊，沿峡谷步道看三姐妹峰（可乘小火车省力）；若下雨，跳过十里画廊，改去下一项地质公园博物馆避雨"},{"op":"addStep","day_no":3,"after_step_id":"d3-3","step":{"place":"zjj-geopark-museum","slot":"afternoon","do":"雨天备选（仅下雨时替换上一项十里画廊）：从天子山下山后乘环保车到水绕四门，参观张家界世界地质公园博物馆（室内展厅，免费）避雨，约 1–1.5 小时后乘环保车回标志门取行李","move":{"mode":"shuttle","how":"雨天备选：天子山下山后乘园内环保车至水绕四门地质公园博物馆（已含在四日票环保车内）","duration_min":30}}},{"op":"setDayNote","day_no":3,"note":"D3 下午从十里画廊回标志门取行李约需 1 小时；武陵源到市区的末班大巴别错过。雨天跳过十里画廊，改去水绕四门地质公园博物馆（约 16:00 闭馆），再乘环保车回标志门取行李。"},{"op":"addReminder","reminder":{"category":"风险","text":"12 月张家界多阴雨，山路和观景台湿滑、云雾大时视野差；第三天下午若下雨，跳过十里画廊改去水绕四门的张家界世界地质公园博物馆（室内免费，约 16:00 闭馆）避雨，带雨衣和防滑鞋，并留足回标志门取行李、赶末班大巴的时间。"}},{"op":"addSummary","items":["第三天下午备好雨天方案：下雨就跳过十里画廊，改去水绕四门的张家界世界地质公园博物馆（室内、免费），傍晚照常转市区。"]}]}`,
  },
  {
    id: 'full-edit',
    scenario: '整份 JSON 修改：放慢节奏、第二天下午杨家界慢线、补防滑鞋提醒',
    promptKey: 'full-edit',
    raw: `{"v":1,"title":"长沙到张家界 4 日游（武陵源 2 晚 + 市区 1 晚）","summary":["12 月淡季走高铁往返：长沙南—张家界西约 2.5 小时，比飞机更省心，也不受天气影响。","前两晚住武陵源标志门附近，D2 全天、D3 上午进山都不用往市区跑；D3 傍晚转到市区，D4 游完天门山后直接去张家界西站返程。","整体节奏放慢：每天只排 1–2 个核心点，D2 下午走杨家界慢线，其余景点也留足歇脚和机动时间。","门票是最大头：张家界国家森林公园 4 日票含环保车，天门山门票含长索道；百龙天梯与天子山索道单独计费。","淡季住宿与餐饮价格低，整体预算约 1325–1994 元，能控制在 1000–2000 元内。"],"places":{"changsha-city":{"name":"长沙","type":"city","city":"长沙","tips":{"note":"出发与返程城市；返程高铁到长沙南站，可换乘地铁 2/4 号线进城。"}},"changsha-south":{"name":"长沙南站","type":"station","city":"长沙","open_note":"高铁站，建议提前 40 分钟到站"},"zjj-west":{"name":"张家界西站","type":"station","city":"张家界","open_note":"高铁站；出站广场有发往武陵源与市区的线路大巴","tips":{"getting_there":"去武陵源乘线路大巴约 1 小时；去市区打车约 20 分钟。"}},"wly-area":{"name":"武陵源区","type":"area","city":"张家界","tips":{"note":"武陵源城区，餐饮与住宿集中在溪布街、标志门一带，步行可到森林公园标志门。"}},"biaozhimen":{"name":"武陵源标志门","type":"area","city":"张家界","open_note":"张家界国家森林公园东门（吴家峪门票站）","tips":{"getting_there":"从武陵源城区步行约 10–15 分钟；首班环保车随开园时间发车。"}},"senlin":{"name":"张家界国家森林公园","type":"spot","city":"张家界","ticket":{"low":150,"high":210,"basis":"per_person","note":"四日票，含园内环保车；首次入园需录指纹"},"rating":{"verdict":"必去","duration":"1.5 天","evidence":"世界自然遗产，石英砂岩峰林的核心景观都集中在园内","risk":"12 月山顶可能结冰，索道/天梯遇检修或大风会停运，出发前看景区公告"},"tips":{"getting_there":"从标志门（吴家峪门票站）进园，乘环保车到百龙天梯下站或天子山索道下站。","note":"门票四日有效，D2 与 D3 两天都用同一张票；园内餐饮少且贵，带干粮和热水。"}},"yuanjiajie":{"name":"袁家界","type":"spot","city":"张家界","rating":{"verdict":"必去","duration":"2–3 小时","evidence":"《阿凡达》悬浮山取景灵感地，迷魂台、天下第一桥视野最好"},"tips":{"note":"百龙天梯上山后乘环保车到迷魂台入口，上午光线更适合拍照。"}},"yangjiajie":{"name":"杨家界","type":"spot","city":"张家界","rating":{"verdict":"值得去","duration":"2 小时","evidence":"天然长城峰墙景观，游客比袁家界少","risk":"部分步道台阶陡，结冰时量力而行"}},"tianzishan":{"name":"天子山","type":"spot","city":"张家界","rating":{"verdict":"值得去","duration":"2 小时","evidence":"御笔峰、仙女散花与贺龙公园，俯瞰峰林的开阔视角"},"tips":{"getting_there":"从标志门乘环保车到天子山索道下站，索道上山后步行游览。"}},"shili-gallery":{"name":"十里画廊","type":"spot","city":"张家界","ticket":{"low":30,"high":45,"basis":"per_person","optional":true,"note":"观光小火车单程；体力好可步行"},"rating":{"verdict":"值得去","duration":"1.5 小时","evidence":"峡谷步道平缓，三姐妹峰、采药老人等象形石集中"}},"zjj-city":{"name":"张家界市区","type":"area","city":"张家界","tips":{"getting_there":"武陵源汽车站乘线路大巴约 1 小时到市区；天门山索道下站就在火车站附近。"}},"tianmen-cable":{"name":"天门山索道下站","type":"spot","city":"张家界","tips":{"getting_there":"市区打车或步行可达，索道下站靠近张家界站。"}},"tianmen":{"name":"天门山","type":"spot","city":"张家界","ticket":{"low":200,"high":240,"basis":"per_person","note":"门票含上下山长索道；玻璃栈道鞋套现场另付"},"rating":{"verdict":"必去","duration":"半天","evidence":"天门洞、玻璃栈道与 7 公里长索道，冬季云海概率高","risk":"大风或结冰可能停运索道；山顶比市区低 5–8℃，注意保暖防滑"},"tips":{"getting_there":"从市区索道下站乘长索道上山，约 30 分钟。"}}},"days":[{"title":"高铁到张家界，大巴进武陵源","steps":[{"id":"d1-1","place":"zjj-west","slot":"morning","do":"高铁抵达张家界西站，出站换乘去武陵源的线路大巴","move":{"mode":"rail","how":"高铁 长沙南→张家界西","duration_min":150,"cost":{"low":95,"high":145,"basis":"per_person","note":"二等座"},"line":"G/D 字头，班次以 12306 为准","ticket_channel":"12306"}},{"id":"d1-2","place":"wly-area","slot":"afternoon","do":"乘线路大巴到武陵源城区，到标志门附近的住处放行李","move":{"mode":"bus","how":"线路大巴 张家界西站→武陵源","duration_min":60,"cost":{"low":30,"high":50,"basis":"per_person"},"ticket_channel":"出站口售票或扫码"}},{"id":"d1-3","place":"biaozhimen","slot":"afternoon","do":"步行到标志门踩点，确认次日开园与环保车时间，之后回住处早点休息","move":{"mode":"walk","how":"步行","duration_min":12}}],"meals":{"lunch":{"text":"武陵源城区嗦一碗米粉","cost":{"low":25,"high":40}},"dinner":{"text":"三下锅或土家菜","cost":{"low":35,"high":60}}},"night":{"area":"wly-area","cost":{"low":90,"high":160,"basis":"per_group"},"reason":"住标志门附近，D2 一早就进山；淡季客栈与连锁单间价格低，当天再比价就行"},"note":"淡季大巴班次会减少，出站先看末班时间；门票可在官方公众号提前实名预约。当天不赶景点，安顿好再出门。"},{"title":"张家界国家森林公园：袁家界 + 杨家界慢线","steps":[{"id":"d2-1","place":"senlin","slot":"morning","do":"从标志门进园，乘环保车前往百龙天梯下站","move":{"mode":"walk","how":"步行至标志门检票口","duration_min":12}},{"id":"d2-2","place":"yuanjiajie","slot":"morning","do":"百龙天梯上山后慢游袁家界：迷魂台、天下第一桥，走走停停不赶时间","move":{"mode":"shuttle","how":"园内环保车 + 百龙天梯","duration_min":40,"cost":{"low":65,"high":72,"basis":"per_person","note":"百龙天梯单程"}}},{"id":"d2-3","place":"yangjiajie","slot":"afternoon","do":"乘环保车到杨家界，走天然长城慢线：只走平缓观景段，不爬乌龙寨、天波府，沿途多歇脚","move":{"mode":"shuttle","how":"园内环保车","duration_min":20}}],"meals":{"breakfast":{"text":"住处附近早餐店","cost":{"low":10,"high":15}},"lunch":{"text":"自带干粮与热水，山上简餐","cost":{"low":25,"high":40}},"dinner":{"text":"回武陵源城区吃土家菜","cost":{"low":35,"high":60}}},"night":{"area":"wly-area","cost":{"low":90,"high":160,"basis":"per_group"},"reason":"同一片区连住第二晚，不换酒店、不搬行李"},"note":"百龙天梯与园内环保车冬季可能因检修或结冰调整，早上进园先看电子屏公告；下午杨家界只走慢线，留足休息和返程时间。"},{"title":"天子山、十里画廊，傍晚转市区","steps":[{"id":"d3-1","place":"senlin","slot":"morning","do":"再次从标志门进园，乘环保车到天子山索道下站（不必赶早，从容出发）","move":{"mode":"walk","how":"步行至标志门，换园内环保车","duration_min":35}},{"id":"d3-2","place":"tianzishan","slot":"morning","do":"天子山索道上山，慢游御笔峰、仙女散花与贺龙公园，多留时间歇脚","move":{"mode":"cableway","how":"天子山索道","duration_min":15,"cost":{"low":65,"high":72,"basis":"per_person"}}},{"id":"d3-3","place":"shili-gallery","slot":"afternoon","do":"环保车到十里画廊，沿峡谷步道慢慢看三姐妹峰；体力一般可乘小火车，走一段即可不赶全程","move":{"mode":"shuttle","how":"园内环保车","duration_min":25}},{"id":"d3-4","place":"zjj-city","slot":"evening","do":"出园取行李，乘线路大巴到张家界市区，入住天门山索道站附近","move":{"mode":"bus","how":"线路大巴 武陵源→张家界市区","duration_min":60,"cost":{"low":30,"high":50,"basis":"per_person"},"ticket_channel":"武陵源汽车站购票"}}],"meals":{"breakfast":{"text":"住处附近早餐店","cost":{"low":10,"high":15}},"lunch":{"text":"出园后在武陵源城区简餐","cost":{"low":25,"high":40}},"dinner":{"text":"市区吃湘菜小炒","cost":{"low":35,"high":60}}},"night":{"area":"zjj-city","cost":{"low":90,"high":160,"basis":"per_group"},"reason":"靠近天门山索道下站与张家界西站方向，D4 上山和返程都顺路"},"note":"D3 下午按慢节奏走，十里画廊不必走完；从十里画廊回标志门取行李约需 1 小时，武陵源到市区的末班大巴别错过。"},{"title":"天门山登顶，高铁返长沙","steps":[{"id":"d4-1","place":"tianmen-cable","slot":"morning","do":"退房寄存行李，步行到天门山索道下站换票","move":{"mode":"walk","how":"步行至索道下站","duration_min":12}},{"id":"d4-2","place":"tianmen","slot":"morning","do":"乘长索道上山，只走东线或西线其一，慢游玻璃栈道与天门洞（约 3–4 小时，不赶环线）","move":{"mode":"cableway","how":"天门山长索道（含在门票内）","duration_min":30}},{"id":"d4-3","place":"zjj-west","slot":"afternoon","do":"索道下山，回住处取行李后打车到张家界西站","move":{"mode":"taxi","how":"打车 索道下站→住处取行李→张家界西站","duration_min":35,"cost":{"low":25,"high":40,"basis":"per_group"}}},{"id":"d4-4","place":"changsha-city","slot":"evening","do":"高铁返回长沙南站，换地铁回市区","move":{"mode":"rail","how":"高铁 张家界西→长沙南","duration_min":150,"cost":{"low":95,"high":145,"basis":"per_person","note":"二等座"},"line":"G/D 字头，班次以 12306 为准","ticket_channel":"12306"}}],"meals":{"breakfast":{"text":"市区早餐店","cost":{"low":10,"high":15}},"lunch":{"text":"山顶简餐或自带干粮","cost":{"low":25,"high":40}},"dinner":{"text":"返抵长沙后简餐","cost":{"low":35,"high":60}}},"note":"返程高铁建议买 16:30 之后的班次，给天门山慢游留足 4 小时；索道因大风停运时改走天门洞快线索道。"}],"reminders":[{"category":"订票时机","text":"往返高铁票提前在 12306 购买；张家界国家森林公园与天门山门票在官方公众号提前实名预约。"},{"category":"避寒","text":"12 月下旬张家界市区约 0–10℃，山顶可低至 -5℃ 并有结冰，带保暖外套、手套和防滑鞋。"},{"category":"防滑鞋","text":"12 月下旬山顶栈道与石阶易结冰湿滑，建议穿鞋底纹路深的防滑鞋或登山鞋；玻璃栈道按现场要求套鞋套，上下台阶扶好栏杆、慢行。"},{"category":"关键节点","text":"D3 傍晚从武陵源转市区、D4 下午从市区去张家界西站，两段都留足 1 小时以上余量。"},{"category":"风险","text":"百龙天梯、天子山索道与天门山索道遇大风或结冰可能停运，出发前查看景区公告并准备步行替代方案。"}],"extras":[]}`,
  },
  {
    id: 'create-full',
    scenario: '从零生成：长沙到张家界 4 日慢游，2 人预算 1000–2000 元',
    promptKey: 'create-full',
    raw: `{
  "v": 1,
  "title": "长沙到张家界 4 日慢游（天门山+国家森林公园）",
  "summary": [
    "三晚连住张家界火车站片区同一家酒店，不换店；火车站、汽车站和天门山索道都在短打车圈内。",
    "先近后远：第2天玩市区的天门山，第3天再坐班车去武陵源国家森林公园，第4天从容返程。",
    "往返选上午8:30后发车的普速列车，避开早班；市内以步行、班车和短途打车为主。",
    "森林公园只走金鞭溪+十里画廊，不叠加百龙天梯和索道，既保持慢节奏又控住花费。",
    "12月按淡季票价和淡季房价估算，天门山受冰雪天气影响，行程留有临时调整空间。"
  ],
  "places": {
    "changsha": {
      "name": "长沙",
      "type": "city",
      "city": "长沙"
    },
    "zjj-station": {
      "name": "张家界站",
      "type": "station",
      "city": "张家界",
      "address": "张家界市永定区官黎坪街道张家界站",
      "open_note": "普速列车停靠；出站打车或步行进城方便",
      "tips": {
        "getting_there": "从火车站片区酒店打车约10分钟；返程提前40分钟到站"
      }
    },
    "zjj-station-area": {
      "name": "张家界火车站片区",
      "type": "area",
      "city": "张家界",
      "tips": {
        "getting_there": "步行可达张家界中心汽车站；去天门山索道下站打车约10分钟"
      }
    },
    "lishui-river": {
      "name": "澧水河风光带（市区段）",
      "type": "spot",
      "city": "张家界",
      "address": "张家界市永定区澧水河沿岸",
      "open_note": "全天开放，免费",
      "ticket": {
        "low": 0,
        "high": 0,
        "basis": "per_person",
        "optional": false,
        "note": "免费开放"
      },
      "rating": {
        "verdict": "值得去",
        "duration": "1 小时",
        "evidence": "免费滨河步道，适合抵达后慢走，不额外花交通费",
        "risk": "冬季河边风大，注意保暖"
      }
    },
    "zjj-food-street": {
      "name": "人民路—十字街美食片区",
      "type": "food",
      "city": "张家界",
      "address": "张家界市永定区人民路—十字街一带",
      "open_note": "傍晚至夜间餐馆集中",
      "rating": {
        "verdict": "值得去",
        "duration": "1–1.5 小时",
        "evidence": "市区餐馆集中，土家菜和米粉选择多，方便控制餐费"
      },
      "tips": {
        "food": "三下锅先问小份价格，两人点一荤一素加米饭即可"
      }
    },
    "tianmen-cableway": {
      "name": "天门山索道下站",
      "type": "station",
      "city": "张家界",
      "address": "张家界市永定区天门山索道下站",
      "open_note": "淡季约08:30–16:00；索道遇冰冻、大风会停运，以当日公告为准",
      "tips": {
        "getting_there": "从火车站片区打车约10分钟"
      }
    },
    "tianmen": {
      "name": "天门山国家森林公园",
      "type": "spot",
      "city": "张家界",
      "address": "张家界市永定区天门山",
      "open_note": "淡季约08:30–16:30；索道和环保车开放线路以景区当日公告为准",
      "ticket": {
        "low": 225,
        "high": 240,
        "basis": "per_person",
        "optional": false,
        "note": "12月淡季票价，含往返索道和环保车；玻璃栈道鞋套等小项目另计"
      },
      "rating": {
        "verdict": "必去",
        "duration": "5–6 小时",
        "evidence": "索道直达山顶，天门洞与悬崖栈道集中，不用长时间徒步",
        "risk": "12月山顶易结冰，玻璃栈道或部分步道可能临时关闭；恐高者可绕行玻璃段"
      },
      "tips": {
        "dress": "山顶风大，比市区低5–8℃，带防风外套、手套、帽子和防滑鞋",
        "food": "带保温杯和少量干粮，山上餐饮选择少",
        "getting_there": "索道下站就在市区，火车站片区打车约10分钟",
        "note": "门票含索道和环保车，玻璃栈道鞋套等小项目自理"
      }
    },
    "zjj-forest-park": {
      "name": "张家界国家森林公园（森林公园门票站）",
      "type": "spot",
      "city": "张家界",
      "address": "张家界市武陵源区森林公园门票站",
      "open_note": "淡季约08:00–17:00；门票4日有效，含景区环保车",
      "ticket": {
        "low": 120,
        "high": 144,
        "basis": "per_person",
        "optional": false,
        "note": "12月淡季票价，4天有效，含景区环保车；索道、百龙天梯和小火车另购"
      },
      "rating": {
        "verdict": "必去",
        "duration": "6–7 小时",
        "evidence": "金鞭溪和十里画廊步道平缓，12月淡季人少，门票含环保车",
        "risk": "冬季步道可能结冰；百龙天梯、索道和小火车另收费，临时加项会明显超预算"
      },
      "tips": {
        "dress": "防滑徒步鞋、薄羽绒或冲锋衣，带手套",
        "food": "自带午餐和热水，山上补给点少且贵",
        "getting_there": "张家界中心汽车站乘班线至森林公园门票站，约55分钟",
        "note": "只走金鞭溪+十里画廊，不坐索道和天梯也够玩一天"
      }
    },
    "ten-mile-gallery": {
      "name": "十里画廊",
      "type": "spot",
      "city": "张家界",
      "address": "张家界市武陵源区十里画廊",
      "open_note": "随张家界国家森林公园开放时间",
      "ticket": {
        "low": 0,
        "high": 0,
        "basis": "per_person",
        "optional": false,
        "note": "含在国家森林公园门票内；观光小火车另购，本次不坐"
      },
      "rating": {
        "verdict": "值得去",
        "duration": "1.5 小时",
        "evidence": "步道平缓、峰林集中，适合慢走，不必额外买小火车票",
        "risk": "步道往返也有一定路程，走到舒服即折返"
      },
      "tips": {
        "note": "从水绕四门乘景区环保车到十里画廊，环保车含在森林公园门票内"
      }
    }
  },
  "days": [
    {
      "title": "抵达张家界，澧水河畔慢走",
      "steps": [
        {
          "id": "d1-1",
          "place": "zjj-station",
          "slot": "morning",
          "do": "上午从长沙站出发，约14:00–15:00到张家界站；午餐在车上解决",
          "move": {
            "mode": "rail",
            "how": "普速列车 长沙站→张家界站，选08:30–09:30发车班次，约5–5.5小时",
            "duration_min": 315,
            "cost": {
              "low": 55,
              "high": 70,
              "basis": "per_person"
            },
            "category": "城际交通",
            "ticket_channel": "铁路12306",
            "alert": "普速车次少，开售即买；优先8:30后发车，避免太早起床"
          }
        },
        {
          "id": "d1-2",
          "place": "zjj-station-area",
          "slot": "afternoon",
          "do": "打车到火车站片区酒店办理入住，放下行李，稍作休整",
          "move": {
            "mode": "taxi",
            "how": "出站打车到火车站片区酒店，约10分钟",
            "duration_min": 10,
            "cost": {
              "low": 8,
              "high": 10,
              "basis": "per_group"
            },
            "category": "当地交通"
          }
        },
        {
          "id": "d1-3",
          "place": "lishui-river",
          "slot": "afternoon",
          "do": "沿澧水河风光带慢走40–60分钟，适应节奏，不安排强度项目",
          "move": {
            "mode": "walk",
            "how": "从酒店步行至澧水河风光带，约20分钟",
            "duration_min": 20,
            "cost": {
              "low": 0,
              "high": 0,
              "basis": "per_person"
            },
            "category": "当地交通"
          }
        },
        {
          "id": "d1-4",
          "place": "zjj-food-street",
          "slot": "evening",
          "do": "人民路—十字街一带吃土家菜，饭后步行回酒店",
          "move": {
            "mode": "walk",
            "how": "沿河步行至人民路—十字街，约12分钟",
            "duration_min": 12,
            "cost": {
              "low": 0,
              "high": 0,
              "basis": "per_person"
            },
            "category": "当地交通"
          }
        }
      ],
      "meals": {
        "lunch": {
          "text": "车上自备面包、水果和鸡蛋",
          "cost": {
            "low": 18,
            "high": 22,
            "basis": "per_person"
          }
        },
        "dinner": {
          "text": "人民路小馆，小份三下锅+时蔬",
          "cost": {
            "low": 24,
            "high": 30,
            "basis": "per_person"
          }
        }
      },
      "night": {
        "area": "zjj-station-area",
        "cost": {
          "low": 120,
          "high": 140,
          "basis": "per_group"
        },
        "reason": "连住3晚不换酒店；近火车站和汽车站，去天门山索道打车约10分钟",
        "note": "不指定具体酒店，选火车站步行圈内可免费取消、有电梯和供暖的舒适型双床房"
      },
      "note": "普速车程约5–5.5小时，午餐在车上解决；当天只安排平路散步。"
    },
    {
      "title": "天门山索道与栈道一日",
      "steps": [
        {
          "id": "d2-1",
          "place": "tianmen-cableway",
          "slot": "morning",
          "do": "09:20左右到索道下站，取票并确认当日开放线路，避开早高峰",
          "move": {
            "mode": "taxi",
            "how": "从火车站片区酒店打车至天门山索道下站，约10分钟",
            "duration_min": 10,
            "cost": {
              "low": 8,
              "high": 12,
              "basis": "per_group"
            },
            "category": "当地交通"
          }
        },
        {
          "id": "d2-2",
          "place": "tianmen",
          "slot": "morning",
          "do": "乘索道上山，游山顶栈道、玻璃栈道和天门洞；全程约5–6小时，环保车/穿山扶梯按现场开放线路",
          "move": {
            "mode": "cableway",
            "how": "乘天门山索道上山（含在门票内）",
            "duration_min": 30,
            "cost": {
              "low": 0,
              "high": 0,
              "basis": "per_person"
            },
            "category": "当地交通",
            "line": "天门山索道"
          }
        },
        {
          "id": "d2-3",
          "place": "zjj-food-street",
          "slot": "evening",
          "do": "下山后回市区吃晚饭，早回酒店休息",
          "move": {
            "mode": "taxi",
            "how": "索道下山后打车至人民路—十字街，约10分钟",
            "duration_min": 10,
            "cost": {
              "low": 8,
              "high": 12,
              "basis": "per_group"
            },
            "category": "当地交通"
          }
        }
      ],
      "meals": {
        "breakfast": {
          "text": "住处附近米粉店",
          "cost": {
            "low": 6,
            "high": 8,
            "basis": "per_person"
          }
        },
        "lunch": {
          "text": "自带干粮，山上买热水",
          "cost": {
            "low": 18,
            "high": 22,
            "basis": "per_person"
          }
        },
        "dinner": {
          "text": "市区小馆，腊肉炒笋或豆腐",
          "cost": {
            "low": 24,
            "high": 30,
            "basis": "per_person"
          }
        }
      },
      "night": {
        "area": "zjj-station-area",
        "cost": {
          "low": 120,
          "high": 140,
          "basis": "per_group"
        },
        "reason": "继续住同一家酒店，免去搬行李；次日去森林公园可在附近汽车站上车",
        "note": "优先选有供暖和24小时前台的舒适型双床房"
      },
      "note": "天门山门票含索道和环保车；山顶餐饮少，带干粮和保温杯。"
    },
    {
      "title": "森林公园：金鞭溪+十里画廊",
      "steps": [
        {
          "id": "d3-1",
          "place": "zjj-forest-park",
          "slot": "morning",
          "do": "约09:45从森林公园门票站入园，沿金鞭溪慢走到水绕四门，约2.5–3小时；冬季注意步道防滑",
          "move": {
            "mode": "bus",
            "how": "步行到张家界中心汽车站，乘张家界—武陵源班线到森林公园门票站，约55分钟",
            "duration_min": 55,
            "cost": {
              "low": 12,
              "high": 15,
              "basis": "per_person"
            },
            "category": "当地交通",
            "line": "张家界—武陵源班线",
            "first_last": "约06:30–18:30（冬季可能提前）",
            "ticket_channel": "汽车站窗口/上车扫码",
            "alert": "住火车站片区步行到汽车站约10分钟，08:40出门即可；上车前问清回程末班"
          }
        },
        {
          "id": "d3-2",
          "place": "ten-mile-gallery",
          "slot": "afternoon",
          "do": "沿十里画廊步道慢走1–1.5小时，原路折返，不坐观光小火车",
          "move": {
            "mode": "shuttle",
            "how": "金鞭溪走到水绕四门后，乘景区环保车至十里画廊（含在门票内）",
            "duration_min": 15,
            "cost": {
              "low": 0,
              "high": 0,
              "basis": "per_person"
            },
            "category": "当地交通",
            "line": "景区环保车",
            "alert": "环保车含在森林公园门票内，按现场站点排队"
          }
        },
        {
          "id": "d3-3",
          "place": "zjj-station-area",
          "slot": "evening",
          "do": "约17:00回到火车站片区，附近吃晚饭，整理行李和次日车票",
          "move": {
            "mode": "bus",
            "how": "从十里画廊乘环保车出武陵源标志门（含在门票内），步行至武陵源汽车站，乘班线回张家界中心汽车站",
            "duration_min": 75,
            "cost": {
              "low": 12,
              "high": 15,
              "basis": "per_person"
            },
            "category": "当地交通",
            "line": "武陵源—张家界市区班线",
            "first_last": "约06:00–18:30（冬季可能提前）",
            "ticket_channel": "汽车站窗口/上车扫码",
            "alert": "尽量17:00前到武陵源汽车站，冬季末班可能提前"
          }
        }
      ],
      "meals": {
        "breakfast": {
          "text": "住处附近米粉或包子",
          "cost": {
            "low": 6,
            "high": 8,
            "basis": "per_person"
          }
        },
        "lunch": {
          "text": "自带面包、卤蛋和水果",
          "cost": {
            "low": 18,
            "high": 22,
            "basis": "per_person"
          }
        },
        "dinner": {
          "text": "火车站片区小馆简餐",
          "cost": {
            "low": 24,
            "high": 30,
            "basis": "per_person"
          }
        }
      },
      "night": {
        "area": "zjj-station-area",
        "cost": {
          "low": 120,
          "high": 140,
          "basis": "per_group"
        },
        "reason": "最后一晚仍住原地，次日步行/打车去张家界站最省心",
        "note": "确认次日普速列车时刻，设好退房闹钟"
      },
      "note": "森林公园门票4日有效，但本次只安排一天；走完金鞭溪和十里画廊即可，不贪多。"
    },
    {
      "title": "普速返程长沙",
      "steps": [
        {
          "id": "d4-1",
          "place": "zjj-station",
          "slot": "morning",
          "do": "09:40退房，打车到张家界站，提前40分钟进站；站内买午饭带上车",
          "move": {
            "mode": "taxi",
            "how": "从火车站片区酒店打车至张家界站，约10分钟",
            "duration_min": 10,
            "cost": {
              "low": 8,
              "high": 10,
              "basis": "per_group"
            },
            "category": "当地交通"
          }
        },
        {
          "id": "d4-2",
          "place": "changsha",
          "slot": "afternoon",
          "do": "约16:00–18:30到长沙站，行程结束；按需换乘地铁或公交回家",
          "move": {
            "mode": "rail",
            "how": "普速列车 张家界站→长沙站，优先选10:30–13:00发车班次，约5–5.5小时",
            "duration_min": 315,
            "cost": {
              "low": 55,
              "high": 70,
              "basis": "per_person"
            },
            "category": "城际交通",
            "ticket_channel": "铁路12306",
            "alert": "返程票与去程同时锁定；若当日无合适普速班次可改签同方向列车，不要临时改高铁以免超预算"
          }
        }
      ],
      "meals": {
        "breakfast": {
          "text": "住处附近早餐",
          "cost": {
            "low": 6,
            "high": 8,
            "basis": "per_person"
          }
        },
        "lunch": {
          "text": "车站或车上简餐",
          "cost": {
            "low": 18,
            "high": 22,
            "basis": "per_person"
          }
        }
      },
      "note": "返程日只到火车站，不再加景点；提前一天确认列车时刻。"
    }
  ],
  "reminders": [
    {
      "category": "订票时机",
      "text": "12/24去程和12/27返程的普速列车车次少，12306开售即锁定；天门山和森林公园提前在景区官方渠道实名预约。"
    },
    {
      "category": "避寒",
      "text": "12月下旬天门山山顶风寒明显，带防风外套、手套、帽子和防滑鞋；栈道结冰时不要硬闯。"
    },
    {
      "category": "风险",
      "text": "天门山索道、玻璃栈道遇大风或冰冻可能临时停运，出发当天先看景区公告；如停运可改到次日，但要与返程票统筹。"
    },
    {
      "category": "关键节点",
      "text": "Day3去森林公园在张家界中心汽车站坐班线，08:40左右出门即可；返程尽量17:00前到武陵源汽车站，冬季末班可能提前。"
    },
    {
      "category": "吃食",
      "text": "山上餐饮贵，Day2和Day3自带面包、鸡蛋、水果和保温杯；市区吃三下锅先问小份价格，避免点菜超支。"
    }
  ],
  "extras": []
}`,
  },
];
