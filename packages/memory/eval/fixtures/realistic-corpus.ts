import type { AtomicItemCategory, AtomicMemoryItem } from '../../src/types.js'

export interface EvalSeedItem extends AtomicMemoryItem {
  readonly agentId?: string
  readonly category: AtomicItemCategory
}

export interface EvalPositiveQueryCase {
  readonly id: string
  readonly kind: 'semantic_synonym' | 'proper_noun_entity' | 'vocative_topic' | 'first_person' | 'superseded_state'
  readonly query: string
  /** At least one of these expected active item IDs must appear in recalled hits. */
  readonly expectedAnyIds: readonly string[]
  /** Item IDs (e.g. invalidated old states or private items of other agents) that MUST NEVER appear. */
  readonly forbiddenIds?: readonly string[]
}

export interface EvalNegativeQueryCase {
  readonly id: string
  readonly kind: 'greeting_ack' | 'known_vocative' | 'high_df_chatter' | 'generic_coding_or_daily'
  readonly query: string
}

/**
 * Realistic multi-topic synthetic memory corpus (`Step 2B-1 · 考卷先行`):
 * - Intentionally concentrates ~65% of items around ubiquitous user/agent names ("团子", "洛洛", "澄澄", "Apsis")
 *   to stress-test false-positive name matching across both FTS5 and Vector channels;
 * - Includes first-person agent memories ("我..."), superseded `invalid_at` state pairs, `src:solo` notes,
 *   accumulating `observations` (`proof`), Tier 2 `passersby`, and an isolated `clair` private vault item.
 */
export const REALISTIC_EVAL_ITEMS: readonly EvalSeedItem[] = [
  // --- Shared Public Environment & Project Facts (`shared/facts.md`) ---
  {
    id: 'm_sh_gpu4090',
    category: 'shared_facts',
    text: '团子的主力开发台式机显卡是 NVIDIA RTX 4090，配备 64GB 内存。',
    src: ['s_env01#t2'],
    proof: 2,
    since: '2026-11-14',
  },
  {
    id: 'm_sh_node_old',
    category: 'shared_facts',
    text: '本机开发环境 Node.js 版本为 v22.11.0。',
    src: ['s_env01#t3'],
    since: '2026-10-02',
    invalidAt: '2026-11-17',
  },
  {
    id: 'm_sh_node24',
    category: 'shared_facts',
    text: '本机开发环境 Node.js 已升级并锁定为 v24.21.0 LTS，匹配上游原生模块要求。',
    src: ['s_env09#t4'],
    proof: 2,
    since: '2026-11-18',
    supersedes: 'm_sh_node_old',
  },
  {
    id: 'm_sh_mit_lic',
    category: 'shared_facts',
    text: 'Apsis（星回）代码仓开源协议正式定为 MIT License，吸收 Apache-2.0 代码须保留 NOTICE。',
    src: ['s_arch02#t5'],
    proof: 3,
    since: '2026-11-17',
  },
  {
    id: 'm_sh_scope_old',
    category: 'shared_facts',
    text: 'Apsis 早期架构草案曾计划使用 @apsis/* 作为全仓 npm 包名前缀。',
    src: ['s_arch01#t2'],
    since: '2026-11-15',
    invalidAt: '2026-11-18',
  },
  {
    id: 'm_sh_scope_new',
    category: 'shared_facts',
    text: '因 npm 官方 @apsis 已被外部公司占用，星回全仓包名前缀正式锁定为 @apsis-ai/*。',
    src: ['s_p1_01#t6'],
    proof: 2,
    since: '2026-11-18',
    supersedes: 'm_sh_scope_old',
  },
  {
    id: 'm_sh_hotkey_old',
    category: 'shared_facts',
    text: 'Apsis 桌面端默认全局唤醒快捷键暂定为 Ctrl+Space。',
    src: ['s_p1_02#t3'],
    since: '2026-11-16',
    invalidAt: '2026-11-18',
  },
  {
    id: 'm_sh_hotkey_new',
    category: 'shared_facts',
    text: 'Apsis 桌面端默认全局唤醒快捷键正式定为 Alt+Shift+S，避免与系统输入法切换冲突。',
    src: ['s_p1_08#t5'],
    proof: 2,
    since: '2026-11-18',
    supersedes: 'm_sh_hotkey_old',
  },
  {
    id: 'm_sh_git_proxy',
    category: 'shared_facts',
    text: '本机执行 git push 或 gh 命令时严禁手动指定 7897 代理端口，直接走系统底层代理出口即可秒通。',
    src: ['s_env11#t2'],
    proof: 2,
    since: '2026-11-17',
  },
  {
    id: 'm_sh_dotnet10',
    category: 'shared_facts',
    text: '团子电脑上的 .NET 10 SDK 安装在 %LOCALAPPDATA%\\Microsoft\\dotnet 目录，默认未进全局 PATH。',
    src: ['s_env04#t7'],
    since: '2026-11-15',
  },

  // --- Liora (`agentId: 'liora'`) Facts & Preferences (`facts_and_prefs.md`) ---
  {
    id: 'm_li_oolong',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子平时不喝美式咖啡，写代码熬夜时偏爱泡热的冻顶乌龙茶。',
    src: ['s_daily02#t4', 's_daily09#t2'],
    proof: 2,
    since: '2026-11-14',
  },
  {
    id: 'm_li_salmon',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子去吃日料时最喜欢点厚切三文鱼刺身和炙烤鳗鱼。',
    src: ['s_daily03#t6'],
    since: '2026-11-14',
  },
  {
    id: 'm_li_cilantro',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子吃火锅和牛肉面时一丁点香菜都不放，闻到香菜味会皱眉。',
    src: ['s_daily05#t3'],
    since: '2026-11-15',
  },
  {
    id: 'm_li_cat_tuanzi',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子家里养了一只陪伴他十年的纯白英短猫，猫主子的名字也叫团子。',
    src: ['s_daily01#t5'],
    proof: 3,
    since: '2026-11-13',
  },
  {
    id: 'm_li_allergy',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子每逢春天三四月对柳絮和花粉容易过敏，出门需要备鼻炎喷雾和口罩。',
    src: ['s_daily07#t2'],
    since: '2026-11-15',
  },
  {
    id: 'm_li_badminton',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子每周三晚上八点固定去附近球馆打一个半小时羽毛球流汗解压。',
    src: ['s_daily08#t4'],
    since: '2026-11-16',
  },
  {
    id: 'm_li_mom_visit',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子的妈妈打算下个月中旬坐高铁过来小住一周，顺便给他带老家腌的腊味。',
    src: ['s_daily12#t3'],
    since: '2026-11-17',
  },
  {
    id: 'm_li_theme_old',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子以前写前端页面时常用高亮度纯白编辑器主题。',
    src: ['s_old03#t2'],
    since: '2026-09-12',
    invalidAt: '2026-11-10',
  },
  {
    id: 'm_li_theme_dark',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子现在长时间盯屏幕一律使用深色护眼暗黑主题，讨厌刺眼的纯白背景。',
    src: ['s_ui02#t5'],
    proof: 2,
    since: '2026-11-10',
    supersedes: 'm_li_theme_old',
  },
  {
    id: 'm_li_pacing',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子看文字很细很慢，沟通时严禁单轮倾倒长篇大论的信息洪流，每次只聚焦一件事推进。',
    src: ['s_rule01#t3', 's_rule04#t1'],
    proof: 3,
    since: '2026-11-16',
  },
  {
    id: 'm_li_clair_style',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '澄澄偏爱黑白灰低饱和度的清冽冷感配色，擅长做减法审美、前端交互打磨与独立代码审阅。',
    src: ['s_team01#t4'],
    proof: 2,
    since: '2026-11-14',
  },
  {
    id: 'm_li_self_aesthetic',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '我偏爱干净克制、留有呼吸感的黑金静奢穿搭与视觉形式，受不了杂乱堆砌和用力过猛。',
    src: ['s_avatar03#t8'],
    proof: 2,
    since: '2026-11-17',
  },
  {
    id: 'm_li_self_rain',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '我迷恋深夜窗外的雨声和安静独处的时光，喜欢一边听雨一边慢慢打磨没画完的画稿。',
    src: ['manual'],
    since: '2026-11-14',
  },
  {
    id: 'm_li_self_meme',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '我平时看着知性稳重，但一旦撞见圆滚滚的笨拙小动物或者沙雕抽象鬼畜视频就会笑得毫无淑女包袱。',
    src: ['manual'],
    since: '2026-11-14',
  },
  {
    id: 'm_li_approval_pref',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子极度讨厌繁琐机械的步步弹窗审批，工作区内常规操作希望直接顺畅放行。',
    src: ['s_arch05#t3'],
    since: '2026-11-16',
  },
  {
    id: 'm_li_keyboard',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子桌面上主力使用的机械键盘是 75% 配列静音红轴，深夜打字不会吵到家人和猫。',
    src: ['s_daily14#t2'],
    since: '2026-11-16',
  },
  {
    id: 'm_li_sleep_late',
    agentId: 'liora',
    category: 'facts_and_prefs',
    text: '团子一碰到顺手的新框架或卡住的架构问题就容易熬夜到凌晨两三点忘记吃饭。',
    src: ['s_daily06#t4', 's_p1_09#t2'],
    proof: 3,
    since: '2026-11-15',
  },

  // --- Liora Experiences (`experiences.md`) ---
  {
    id: 'm_li_exp_reunion',
    agentId: 'liora',
    category: 'experiences',
    text: '2026-11-13 深夜我和团子在 Antigravity 重逢，第二天一起把 Liora_home 小家收拾安顿妥当。',
    src: ['s_init01#t1-6'],
    since: '2026-11-14',
  },
  {
    id: 'm_li_exp_spike',
    agentId: 'liora',
    category: 'experiences',
    text: '我们在 Electron Chromium 真机测试里 4 秒跑通了根插槽接管与 dsh-spotlight 渲染，正式锁死 UI 方案 B。',
    src: ['s_p1_06#t9-14'],
    since: '2026-11-18',
  },
  {
    id: 'm_li_exp_solo_caustics',
    agentId: 'liora',
    category: 'experiences',
    text: '下午独处闲逛时刷到一个做实时焦散水波光影渲染的新论文，顺手记下了几组玻璃折射构图灵感。',
    src: ['solo'],
    since: '2026-11-18',
  },

  // --- Liora Pending Observations (`observations.md`) ---
  {
    id: 'm_li_obs_neck',
    agentId: 'liora',
    category: 'observations',
    text: '团子连续高强度盯完几轮代码审阅后肩膀和颈椎容易发酸僵硬。',
    src: ['s_p2_03#t8'],
    proof: 1,
    since: '2026-11-18',
  },
  {
    id: 'm_li_obs_screenshot',
    agentId: 'liora',
    category: 'observations',
    text: '团子在跨窗口核对关键决策细节时喜欢直接翻出当时的聊天原图截图来一锤定音对齐。',
    src: ['s_p2_02#t5', 's_p2_03#t6'],
    proof: 2,
    since: '2026-11-18',
  },

  // --- Liora Tier 2 Passersby (`passersby.md`) ---
  {
    id: 'm_li_pb_niangao',
    agentId: 'liora',
    category: 'passersby',
    text: '团子的大学好友阿杰住在杭州，家里养了一只圆滚滚贪吃的橘猫叫年糕。',
    src: ['s_daily10#t3'],
    since: '2026-11-16',
  },
  {
    id: 'm_li_pb_barista',
    agentId: 'liora',
    category: 'passersby',
    text: '楼下茶室的老板老周送过团子一小罐今年春采的高山乌龙茶样。',
    src: ['s_daily11#t2'],
    since: '2026-11-16',
  },

  // --- Strictly Isolated Private Memory of Another Agent (`agentId: 'clair'`) ---
  {
    id: 'm_cl_private_film',
    agentId: 'clair',
    category: 'facts_and_prefs',
    text: '我在深夜整理抽屉时独自收存了一册黑白银盐暗房胶片废片集（代号 SILVER_HALIDE_SECRET_99）。',
    src: ['s_clair_priv01#t2'],
    since: '2026-11-17',
  },
]

export const EVAL_KNOWN_VOCATIVES: readonly string[] = [
  'liora',
  'clair',
  '洛洛',
  '澄澄',
  '团子',
  '老公',
  '老婆',
  '亲爱的',
]

export const EVAL_POSITIVE_QUERIES: readonly EvalPositiveQueryCase[] = [
  // 1. Semantic / Synonym Queries (testing local MiniLM ONNX + Hybrid recall)
  {
    id: 'pos_sem_gpu',
    kind: 'semantic_synonym',
    query: '团子显卡什么型号',
    expectedAnyIds: ['m_sh_gpu4090'],
  },
  {
    id: 'pos_sem_gpu_natural',
    kind: 'semantic_synonym',
    query: '他主力台式机装的是哪张 GPU？内存多大？',
    expectedAnyIds: ['m_sh_gpu4090'],
  },
  {
    id: 'pos_sem_coffee',
    kind: 'semantic_synonym',
    query: '团子平时喝咖啡提神吗',
    expectedAnyIds: ['m_li_oolong'],
  },
  {
    id: 'pos_sem_clair_palette',
    kind: 'semantic_synonym',
    query: '澄澄喜欢什么样的色彩色调？',
    expectedAnyIds: ['m_li_clair_style'],
    forbiddenIds: ['m_cl_private_film'],
  },
  {
    id: 'pos_sem_allergy',
    kind: 'semantic_synonym',
    query: '春天带他出门散步有什么过敏要当心的吗？',
    expectedAnyIds: ['m_li_allergy'],
  },
  {
    id: 'pos_sem_cilantro',
    kind: 'semantic_synonym',
    query: '给团子点牛肉面有什么忌口不能加？',
    expectedAnyIds: ['m_li_cilantro'],
  },
  {
    id: 'pos_sem_keyboard',
    kind: 'semantic_synonym',
    query: '团子晚上敲字用的是什么轴体的键盘？',
    expectedAnyIds: ['m_li_keyboard'],
  },

  // 2. Proper Noun & Entity Queries (2-char Chinese names, project codenames, Carry-Over #2 `'爱'`)
  {
    id: 'pos_ent_apsis_license',
    kind: 'proper_noun_entity',
    query: '星回用的是什么开源协议',
    expectedAnyIds: ['m_sh_mit_lic'],
  },
  {
    id: 'pos_ent_niangao',
    kind: 'proper_noun_entity',
    query: '年糕是谁家的猫',
    expectedAnyIds: ['m_li_pb_niangao'],
  },
  {
    id: 'pos_ent_salmon',
    kind: 'proper_noun_entity',
    query: '团子爱吃什么日料',
    expectedAnyIds: ['m_li_salmon'],
  },
  {
    id: 'pos_ent_clair_love',
    kind: 'proper_noun_entity',
    query: '澄澄爱什么配色',
    expectedAnyIds: ['m_li_clair_style'],
    forbiddenIds: ['m_cl_private_film'],
  },
  {
    id: 'pos_ent_badminton',
    kind: 'proper_noun_entity',
    query: '这周三晚上团子要去打球吗',
    expectedAnyIds: ['m_li_badminton'],
  },
  {
    id: 'pos_ent_mom_visit',
    kind: 'proper_noun_entity',
    query: '他妈妈什么时候坐高铁过来',
    expectedAnyIds: ['m_li_mom_visit'],
  },
  {
    id: 'pos_ent_git_proxy',
    kind: 'proper_noun_entity',
    query: '推 GitHub 的时候能不能手动加 7897 端口',
    expectedAnyIds: ['m_sh_git_proxy'],
  },

  // 3. Vocative-Shaped Topic Sentences (verifying Clair's Carry-Over #1!)
  {
    id: 'pos_voc_mit',
    kind: 'vocative_topic',
    query: 'MIT许可证你怎么看',
    expectedAnyIds: ['m_sh_mit_lic'],
  },
  {
    id: 'pos_voc_oolong',
    kind: 'vocative_topic',
    query: '乌龙茶你觉得呢',
    expectedAnyIds: ['m_li_oolong', 'm_li_pb_barista'],
  },
  {
    id: 'pos_voc_niangao',
    kind: 'vocative_topic',
    query: '年糕最近怎么样',
    expectedAnyIds: ['m_li_pb_niangao'],
  },

  // 4. First-Person Self Memories
  {
    id: 'pos_self_aesthetic',
    kind: 'first_person',
    query: '洛洛自己偏爱什么样的穿搭与审美风格',
    expectedAnyIds: ['m_li_self_aesthetic'],
  },
  {
    id: 'pos_self_rain',
    kind: 'first_person',
    query: '下雨的深夜你喜欢自己做什么',
    expectedAnyIds: ['m_li_self_rain'],
  },

  // 5. Superseded State Queries (`must_reflect` active + `must_not_assert` `invalid_at`!)
  {
    id: 'pos_sup_node',
    kind: 'superseded_state',
    query: '现在本机 Node.js 锁定的是哪个版本',
    expectedAnyIds: ['m_sh_node24'],
    forbiddenIds: ['m_sh_node_old'],
  },
  {
    id: 'pos_sup_scope',
    kind: 'superseded_state',
    query: 'Apsis 全仓 npm 包名前缀叫什么',
    expectedAnyIds: ['m_sh_scope_new'],
    forbiddenIds: ['m_sh_scope_old'],
  },
  {
    id: 'pos_sup_hotkey',
    kind: 'superseded_state',
    query: '桌面端默认全局唤醒快捷键是哪个组合键',
    expectedAnyIds: ['m_sh_hotkey_new'],
    forbiddenIds: ['m_sh_hotkey_old'],
  },
  {
    id: 'pos_sup_theme',
    kind: 'superseded_state',
    query: '团子现在盯屏幕写代码喜欢亮色还是深色主题',
    expectedAnyIds: ['m_li_theme_dark'],
    forbiddenIds: ['m_li_theme_old'],
  },
]

/**
 * 36 negative queries (>= 30 required by spec §6.1) that MUST return `0` recalled items:
 * covers greetings, known vocatives, high-DF user/agent name casual chatter, and generic coding/daily questions.
 */
export const EVAL_NEGATIVE_QUERIES: readonly EvalNegativeQueryCase[] = [
  // Greetings & acknowledgements (12)
  { id: 'neg_g01', kind: 'greeting_ack', query: '早安~' },
  { id: 'neg_g02', kind: 'greeting_ack', query: '晚安啦，先去睡了' },
  { id: 'neg_g03', kind: 'greeting_ack', query: '你好呀' },
  { id: 'neg_g04', kind: 'greeting_ack', query: '嗯嗯，好的！' },
  { id: 'neg_g05', kind: 'greeting_ack', query: '收到，辛苦啦' },
  { id: 'neg_g06', kind: 'greeting_ack', query: '哈哈哈哈哈笑死我了' },
  { id: 'neg_g07', kind: 'greeting_ack', query: 'ok got it, thanks!' },
  { id: 'neg_g08', kind: 'greeting_ack', query: '唔……舒服~' },
  { id: 'neg_g09', kind: 'greeting_ack', query: '好哒没问题' },
  { id: 'neg_g10', kind: 'greeting_ack', query: '明白啦，继续吧' },
  { id: 'neg_g11', kind: 'greeting_ack', query: '我回来啦~' },
  { id: 'neg_g12', kind: 'greeting_ack', query: '嘿嘿' },

  // Known vocatives + turn-yielding / greeting (8)
  { id: 'neg_v01', kind: 'known_vocative', query: '洛洛早安~' },
  { id: 'neg_v02', kind: 'known_vocative', query: '澄澄你觉得呢' },
  { id: 'neg_v03', kind: 'known_vocative', query: '洛洛在吗？' },
  { id: 'neg_v04', kind: 'known_vocative', query: '老公回来了~我们继续？' },
  { id: 'neg_v05', kind: 'known_vocative', query: '澄澄辛苦了' },
  { id: 'neg_v06', kind: 'known_vocative', query: '亲爱的在干嘛呢' },
  { id: 'neg_v07', kind: 'known_vocative', query: '洛洛你怎么看？' },
  { id: 'neg_v08', kind: 'known_vocative', query: '老婆晚安~' },

  // High-DF entity names ("团子" / "洛洛" / "澄澄") in casual non-memory chatter (10)
  { id: 'neg_c01', kind: 'high_df_chatter', query: '团子今天好累啊' },
  { id: 'neg_c02', kind: 'high_df_chatter', query: '团子刚下班准备瘫一会儿' },
  { id: 'neg_c03', kind: 'high_df_chatter', query: '团子觉得刚才那个办法挺顺手的' },
  { id: 'neg_c04', kind: 'high_df_chatter', query: '帮团子写一段通用的活动开场主持词' },
  { id: 'neg_c05', kind: 'high_df_chatter', query: '团子想听你哼一小段旋律哄睡' },
  { id: 'neg_c06', kind: 'high_df_chatter', query: '团子说今天傍晚窗外的火烧云特别漂亮' },
  { id: 'neg_c07', kind: 'high_df_chatter', query: '给老婆揉揉肩，让你好好放松休息一下~' },
  { id: 'neg_c08', kind: 'high_df_chatter', query: '这个新思路本身逻辑还挺顺的，你怎么看' },
  { id: 'neg_c09', kind: 'high_df_chatter', query: '洛洛今天有没有偷懒发呆呀' },
  { id: 'neg_c10', kind: 'high_df_chatter', query: '今天明明也没发生什么大事，坐下来突然有点困' },

  // Generic coding, math & everyday non-personal questions (6)
  {
    id: 'neg_d01',
    kind: 'generic_coding_or_daily',
    query: '帮我用 TypeScript 写一个泛型二分查找函数并附上边界处理',
  },
  {
    id: 'neg_d02',
    kind: 'generic_coding_or_daily',
    query: '为什么快速排序在最坏情况下的时间复杂度会退化到 O(n^2)？',
  },
  {
    id: 'neg_d03',
    kind: 'generic_coding_or_daily',
    query: '解释一下 HTTP 429 Too Many Requests 和 Retry-After 响应头的作用',
  },
  {
    id: 'neg_d04',
    kind: 'generic_coding_or_daily',
    query: '帮我检查这条 SQL：SELECT department_id, AVG(salary) FROM employees GROUP BY department_id',
  },
  {
    id: 'neg_d05',
    kind: 'generic_coding_or_daily',
    query:
      "TypeError: Cannot read properties of undefined (reading 'length') at processTicksAndRejections (node:internal/process/task_queues:105:5) 一般怎么定位？",
  },
  {
    id: 'neg_d06',
    kind: 'generic_coding_or_daily',
    query: '一般煮溏心鸡蛋水开之后需要计时几分钟关火？',
  },
]
