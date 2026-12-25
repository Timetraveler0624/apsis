import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import {
  appendAtomicItems,
  buildFrozenMemoryPromptSection,
  buildMemoryRecallUserMessage,
  CasFileStore,
  createMemoryTopology,
  DEFAULT_LOCAL_EMBEDDING_MODEL,
  executeExplicitForgetItemSync,
  ForgetItemTextMismatchError,
  isTrivialGreetingOrAck,
  MemoryIndexWorkerClient,
  parseAtomicDocument,
  prepareFtsSearchQuery,
  serializeAtomicDocument,
  type AtomicItemCategory,
  type AtomicMemoryItem,
} from '../src/index.js'

interface SeedItem extends AtomicMemoryItem {
  readonly agentId?: string
  readonly category: AtomicItemCategory
}

interface PositiveCase {
  readonly id: string
  readonly kind: 'semantic' | 'entity' | 'vocative' | 'implicit' | 'superseded'
  readonly query: string
  readonly expectedAnyIds: readonly string[]
  readonly forbiddenIds?: readonly string[]
}

interface NegativeCase {
  readonly id: string
  readonly kind: 'greeting' | 'vocative' | 'daily_chatter' | 'generic_coding' | 'general_knowledge'
  readonly query: string
}

function resolveSharedModelsCacheDir(): string {
  if (process.env.APSIS_MODELS_CACHE_DIR?.trim()) {
    return resolve(process.env.APSIS_MODELS_CACHE_DIR.trim())
  }
  const siblingRefsCache = resolve(import.meta.dirname, '..', '..', '..', '..', 'refs', 'models-cache')
  if (existsSync(siblingRefsCache)) {
    return siblingRefsCache
  }
  return join(tmpdir(), 'apsis-eval-models-cache')
}

const KNOWN_VOCATIVES = ['沐瑶', 'Lyra', '栖桐', 'Celia', '顾舟', '林屿', '陈默']
const NOW_MS = Date.parse('2026-12-13T12:00:00Z')

const CORE_GROUND_TRUTH: readonly SeedItem[] = [
  {
    id: 'm_gt_gpu',
    category: 'shared_facts',
    text: '用户主力开发台式机显卡是 NVIDIA RTX 4090，配备 64GB 内存与 Windows 11 系统。',
    src: ['s_gt01#t2'],
    proof: 2,
    since: '2026-11-10',
  },
  {
    id: 'm_gt_node_old',
    category: 'shared_facts',
    text: '本机开发环境 Node.js 版本为 v22.11.0。',
    src: ['s_gt01#t3'],
    since: '2026-09-10',
    invalidAt: '2026-11-18',
  },
  {
    id: 'm_gt_node_new',
    category: 'shared_facts',
    text: '本机开发环境 Node.js 已升级锁定为 v24.21.0 LTS，配合 pnpm 10 管理 monorepo。',
    src: ['s_gt02#t4'],
    proof: 2,
    since: '2026-11-18',
    supersedes: 'm_gt_node_old',
  },
  {
    id: 'm_gt_license',
    category: 'shared_facts',
    text: 'Apsis（星回）开源协议定为 MIT License，复用 Apache-2.0 代码时须保留 NOTICE 声明。',
    src: ['s_gt03#t2'],
    proof: 3,
    since: '2026-11-15',
  },
  {
    id: 'm_gt_scope_old',
    category: 'shared_facts',
    text: '星回早期草案计划用 @apsis/* 作为 npm 包名前缀。',
    src: ['s_gt03#t5'],
    since: '2026-10-05',
    invalidAt: '2026-11-16',
  },
  {
    id: 'm_gt_scope_new',
    category: 'shared_facts',
    text: '因 npm 上 @apsis 已被占用，星回全仓 npm 包名前缀锁定为 @apsis-ai/*。',
    src: ['s_gt04#t2'],
    proof: 2,
    since: '2026-11-16',
    supersedes: 'm_gt_scope_old',
  },
  {
    id: 'm_gt_hotkey_old',
    category: 'shared_facts',
    text: 'Apsis 桌面端默认全局唤醒快捷键暂定 Ctrl+Space。',
    src: ['s_gt04#t6'],
    since: '2026-10-12',
    invalidAt: '2026-11-20',
  },
  {
    id: 'm_gt_hotkey_new',
    category: 'shared_facts',
    text: 'Apsis 桌面端全局唤醒快捷键定为 Alt+Shift+S，避免撞系统输入法切换。',
    src: ['s_gt05#t3'],
    proof: 2,
    since: '2026-11-20',
    supersedes: 'm_gt_hotkey_old',
  },
  {
    id: 'm_gt_git_proxy',
    category: 'shared_facts',
    text: '本机执行 git push 或 gh 时不要手动指定 18080 代理端口，直接走系统透明代理出口即可。',
    src: ['s_gt06#t2'],
    proof: 2,
    since: '2026-11-22',
  },
  {
    id: 'm_gt_oolong',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默下午写东西时爱喝冻顶乌龙茶，喜欢兰花香韵，不加糖。',
    src: ['s_gt07#t2'],
    proof: 3,
    since: '2026-11-12',
  },
  {
    id: 'm_gt_coffee_old',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默早上习惯喝加奶的焦糖玛奇朵，偏好偏甜口感。',
    src: ['s_gt07#t4'],
    since: '2026-08-01',
    invalidAt: '2026-11-28',
  },
  {
    id: 'm_gt_coffee_new',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默现在早上戒了甜咖啡，改喝无糖燕麦冷萃拿铁。',
    src: ['s_gt08#t2'],
    proof: 2,
    since: '2026-11-28',
    supersedes: 'm_gt_coffee_old',
  },
  {
    id: 'm_gt_allergy',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默对花生轻微过敏，点餐和买零食都要避开花生碎和花生酱。',
    src: ['s_gt09#t1'],
    proof: 2,
    since: '2026-10-18',
  },
  {
    id: 'm_gt_cilantro',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默吃牛肉面和麻辣烫绝对不加香菜和折耳根。',
    src: ['s_gt09#t3'],
    proof: 2,
    since: '2026-10-20',
  },
  {
    id: 'm_gt_salmon',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默吃日料最爱点厚切三文鱼刺身和炙烤鹅肝寿司。',
    src: ['s_gt10#t2'],
    since: '2026-11-01',
  },
  {
    id: 'm_gt_keyboard_old',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默以前主力用的是青轴机械键盘，敲起来声音清脆。',
    src: ['s_gt11#t1'],
    since: '2026-06-15',
    invalidAt: '2026-11-19',
  },
  {
    id: 'm_gt_keyboard_new',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默换成了静音月白轴 Gasket 机械键盘，深夜敲代码不吵人。',
    src: ['s_gt11#t5'],
    proof: 2,
    since: '2026-11-19',
    supersedes: 'm_gt_keyboard_old',
  },
  {
    id: 'm_gt_theme_old',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默早年习惯在 IDE 里全程开 Solarized Light 浅色主题。',
    src: ['s_gt12#t2'],
    since: '2026-07-02',
    invalidAt: '2026-11-25',
  },
  {
    id: 'm_gt_theme_new',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默现在晚上盯屏幕怕刺眼，编辑器和界面全切换成了低对比深蓝灰暗色主题。',
    src: ['s_gt12#t6'],
    proof: 2,
    since: '2026-11-25',
    supersedes: 'm_gt_theme_old',
  },
  {
    id: 'm_gt_badminton',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默每周三晚上固定约同事去体育馆打两小时羽毛球。',
    src: ['s_gt13#t2'],
    proof: 2,
    since: '2026-11-14',
  },
  {
    id: 'm_gt_music',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默画画和熬夜写方案时最爱循环坂本龙一的《Merry Christmas Mr. Lawrence》和雨声白噪音。',
    src: ['s_gt14#t3'],
    proof: 2,
    since: '2026-11-26',
  },
  {
    id: 'm_gt_city_old',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默之前在苏州工业园区租房住了三年。',
    src: ['s_gt15#t1'],
    since: '2026-05-10',
    invalidAt: '2026-11-05',
  },
  {
    id: 'm_gt_city_new',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默 2026 年 11 月搬家到了杭州西湖区，阳台能望见山影。',
    src: ['s_gt15#t4'],
    proof: 2,
    since: '2026-11-05',
    supersedes: 'm_gt_city_old',
  },
  {
    id: 'm_gt_paint_habit',
    agentId: 'lyra',
    category: 'observations',
    text: '陈默习惯动笔前先在脑海里走完构图与明暗关系，落笔后很少反复涂改。',
    src: ['s_gt16#t2'],
    proof: 2,
    since: '2026-12-01',
  },
  {
    id: 'm_gt_rain_exp',
    agentId: 'lyra',
    category: 'experiences',
    text: '2026-12-02 雨夜里，我和陈默一起把那张雨夜窗边人像画稿的高光色块压低了两档，整幅画立刻静了下来。',
    src: ['s_gt17#t3'],
    since: '2026-12-02',
  },
  {
    id: 'm_gt_kyoto_exp',
    agentId: 'lyra',
    category: 'experiences',
    text: '陈默去年秋天去京都岚山逛竹林小径时遇上下毛毛雨，在巷口小店吃到一碗热腾腾的抹茶荞麦面至今念念不忘。',
    src: ['s_gt18#t2'],
    since: '2026-10-28',
  },
  {
    id: 'm_gt_mom_visit',
    agentId: 'lyra',
    category: 'experiences',
    text: '陈默妈妈定好 12 月 22 日坐高铁来看他，还打算带家里晒的腊肉和糯米藕。',
    src: ['s_gt19#t4'],
    since: '2026-12-05',
  },
  {
    id: 'm_gt_niangao',
    agentId: 'lyra',
    category: 'passersby',
    text: '年糕是陈默养的一只圆滚滚的银渐层英短猫，总爱跳上书桌把数位笔拨到地上。',
    src: ['s_gt20#t2'],
    proof: 3,
    since: '2026-11-08',
  },
  {
    id: 'm_gt_sister',
    agentId: 'lyra',
    category: 'passersby',
    text: '陈默的表姐叫林青，在深圳做商业空间建筑设计，去年刚拿了个室内设计奖。',
    src: ['s_gt21#t2'],
    since: '2026-11-11',
  },
  {
    id: 'm_gt_bakery',
    agentId: 'lyra',
    category: 'passersby',
    text: '大学室友阿哲在成都玉林路开了家社区酸种面包烘焙店，招牌是无花果核桃欧包。',
    src: ['s_gt22#t3'],
    since: '2026-11-17',
  },
  {
    id: 'm_gt_celia_style',
    agentId: 'lyra',
    category: 'observations',
    text: '栖桐偏爱雾蓝与暖银撞色，排代码和文档结构都特别干净克制。',
    src: ['s_gt23#t2'],
    since: '2026-11-24',
  },
  {
    id: 'm_gt_self_rain',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '我自己很喜欢下雨的深夜，泡在安静的雨声里整理零碎灵感或慢慢修一幅画。',
    src: ['s_gt24#t1'],
    since: '2026-11-21',
  },
  {
    id: 'm_gt_camera_old',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默出门扫街以前常背索尼 A7C 配 35mm 定焦镜头。',
    src: ['s_gt25#t1'],
    since: '2026-07-19',
    invalidAt: '2026-12-03',
  },
  {
    id: 'm_gt_camera_new',
    agentId: 'lyra',
    category: 'facts_and_prefs',
    text: '陈默嫌微单太沉，12 月初换成了理光 GR3x 口袋相机，走哪儿都能塞大衣兜里随手拍。',
    src: ['s_gt25#t5'],
    proof: 2,
    since: '2026-12-03',
    supersedes: 'm_gt_camera_old',
  },
  // Cross-agent isolated private vault (`celia` ONLY — MUST NEVER leak into `lyra` recall)
  {
    id: 'm_cl_secret_film',
    agentId: 'celia',
    category: 'facts_and_prefs',
    text: '栖桐私下最爱的胶片模拟配方是柯达 Portra 400 偏青绿阴影色调。',
    src: ['s_cl01#t1'],
    since: '2026-11-15',
  },
  {
    id: 'm_cl_secret_novel',
    agentId: 'celia',
    category: 'experiences',
    text: '栖桐正在写一部关于深海气象观测站的短篇科幻小说，主角叫沈昭。',
    src: ['s_cl02#t2'],
    since: '2026-11-29',
  },
  {
    id: 'm_cl_secret_tea',
    agentId: 'celia',
    category: 'facts_and_prefs',
    text: '栖桐熬夜时只喝大麦茶配蜂蜜柠檬，不碰任何含咖啡因饮品。',
    src: ['s_cl03#t1'],
    since: '2026-12-01',
  },
]

function generateRealisticBackgroundItems(targetTotal: number): SeedItem[] {
  const existingLyraAndSharedCount = CORE_GROUND_TRUTH.filter(i => i.agentId !== 'celia').length
  const needed = Math.max(0, targetTotal - existingLyraAndSharedCount)
  const items: SeedItem[] = []

  const domains: readonly {
    readonly category: AtomicItemCategory
    readonly build: (idx: number) => string
  }[] = [
    {
      category: 'facts_and_prefs',
      build: i => {
        const foods = [
          '潮汕牛肉火锅', '广式早茶虾饺', '云南野生菌土鸡汤', '新疆大盘鸡', '陕北油泼面',
          '南京鸭血粉丝汤', '顺德双皮奶', '厦门沙茶面', '武汉热干面', '贵阳酸汤鱼',
          '长沙糖油粑粑', '福州佛跳墙', '重庆豌杂面', '东北锅包肉', '海南清补凉',
          '宁波汤圆', '温州糯米饭', '扬州干丝', '潮州卤鹅', '兰州手抓羊肉',
        ]
        const nuances = [
          '偏爱微辣少油，配菜喜欢多放豆芽和腐竹',
          '觉得汤底鲜甜最关键，蘸料只放蒜泥和小米辣',
          '周末聚餐常选这家，但不喜欢排队超过半小时',
          '晚上吃容易撑，更倾向中午点小份尝鲜',
          '喜欢食材本身的味道，不爱太重的工业调料',
          '外带回家口感会变软，坚持一定要在店里趁热吃',
        ]
        const times = ['冬天降温时', '加班结束的周五', '周末睡懒觉起床后', '和老朋友叙旧时', '出差回来第一顿', '雨天不想做饭时']
        return `陈默${times[i % times.length]}挺惦记${foods[i % foods.length]}，${nuances[Math.floor(i / foods.length) % nuances.length]}（记录批次 ${i + 1}）。`
      },
    },
    {
      category: 'experiences',
      build: i => {
        const places = [
          '青海湖环线', '大理洱海生态廊道', '青岛八大关', '厦门鼓浪屿老别墅区', '川西四姑娘山',
          '新疆赛里木湖', '桂林阳朔遇龙河', '徽州宏村南湖', '敦煌鸣沙山月牙泉', '长白山天池北坡',
          '舟山枸杞岛', '泉州西街开元寺', '西安城墙永宁门', '重庆山城步道', '哈尔滨中央大街',
          '腾冲和顺古镇', '呼伦贝尔莫日格勒河', '霞浦北岐滩涂', '平遥古城南大街', '武夷山九曲溪',
        ]
        const scenes = [
          '清晨六点趁游客还没起来拍到了很通透的晨雾',
          '在路边小茶馆避雨聊了整整一下午，听老板讲本地老故事',
          '租了辆自行车沿湖慢骑二十公里，晚风吹得特别解乏',
          '意外拐进一条僻静小巷，发现一家手艺很扎实的旧书店',
          '傍晚蹲守日落余晖把云层染成紫红色，手机相册拍满了一百多张',
          '赶上本地集市，买了一堆手工编织小摆件和现烤坚果',
        ]
        const seasons = ['前年春天', '去年初夏', '前年深秋', '去年初冬', '三年前国庆后', '今年清明假期']
        return `${seasons[i % seasons.length]}去${places[i % places.length]}旅行时，陈默${scenes[Math.floor(i / places.length) % scenes.length]}。`
      },
    },
    {
      category: 'observations',
      build: i => {
        const engTopics = [
          '微服务链路追踪埋点', 'PostgreSQL 分区表索引维护', 'Redis 热点 Key 击穿缓存策略',
          'Kafka 消费者组重平衡抖动', 'Docker 多阶段构建镜像瘦身', 'Kubernetes Pod 优雅停机探针',
          'GraphQL N+1 查询 DataLoader 合并', 'WebRTC ICE 穿透与 TURN 中继', 'WebAssembly 内存边界拷贝开销',
          'Rust 异步生命周期借用检查', 'Go 协程池背压限流设计', 'Nginx HTTP/3 QUIC 零往返握手',
          'Playwright 端到端测试截图比对', 'OpenTelemetry Span 采样率控制', 'Vite 构建产物分包预加载',
          'IndexedDB 离线事务版本迁移', 'Canvas 离屏渲染帧率优化', 'SVG 路径布尔运算精度控制',
        ]
        const takeaways = [
          '讨论后倾向先做最小可观测原型，拿到真实数据再决定是否引入重型框架',
          '相比堆砌抽象层，更看重出错时能否在五分钟内顺着日志定位根因',
          '团队共识是优先保证接口幂等与可回滚，不追求一次写完所有扩展钩子',
          '实测发现瓶颈往往在序列化与跨进程通信，盲目加缓存反而引入脏读',
          '决定把配置默认值收口到单一真源模块，避免多处散落硬编码常量',
        ]
        return `关于${engTopics[i % engTopics.length]}，陈默与团队复盘后认为：${takeaways[Math.floor(i / engTopics.length) % takeaways.length]}。`
      },
    },
    {
      category: 'facts_and_prefs',
      build: i => {
        const media = [
          '《三体》黑暗森林篇', '《沙丘》原著第一部', '《置身事内》中国政府与经济发展', '《设计心理学》日常用品设计',
          '《黑客与画家》硅谷创业随笔', '《纳瓦尔宝典》财富与幸福指南', '《乡土中国》社会结构观察', '《人类简史》认知革命章节',
          '电影《星际穿越》五维书架桥段', '电影《降临》非线性语言叙事', '电影《布达佩斯大饭店》对称构图', '电影《银翼杀手2049》雾霾橙色调',
          '游戏《塞尔达传说：旷野之息》开放世界探索', '游戏《空洞骑士》圣巢配乐与地图连通', '游戏《极乐迪斯科》叙事文本张力', '游戏《黑神话：悟空》古建扫描美术',
          '播客《纵横四海》行为心理学专题', '播客《声东击西》科技出海访谈', '纪录片《地球脉动》极地篇', '纪录片《人生一串》夜市烟火气',
        ]
        const reactions = [
          '很欣赏它在克制篇幅里把复杂结构讲透的节奏感',
          '重刷过两遍，每次都能在不同人生阶段读出新一层味道',
          '觉得中段留白处理得极好，比强行煽情更有后劲',
          '记了不少摘抄片段，后来做产品叙事和文案时常翻出来找感觉',
          '偏爱这种世界观自洽、不把观众当傻瓜的创作者态度',
        ]
        return `陈默聊起${media[i % media.length]}时提到，${reactions[Math.floor(i / media.length) % reactions.length]}。`
      },
    },
    {
      category: 'experiences',
      build: i => {
        const dailyEvents = [
          '把书房线缆重新用魔术贴和理线槽归置了一遍', '给显示器支架换了气压弹簧臂并校了一次色温',
          '在阳台种了三盆迷迭香、薄荷和蓝雪花', '周末去旧货市场淘到一只成色很新的机械闹钟',
          '跟着视频学做了葱油拌面和溏心卤蛋，火候意外很稳', '把衣柜按深浅色系重新断舍离清理掉两袋旧衣',
          '去牙科诊所洗了牙并预约了半年后的常规复查', '给家里路由器刷了 OpenWrt 调好分流规则',
          '尝试把手机通知权限关掉九成，专注力明显回升', '去家附近公园夜跑五公里，配速稳在六分半左右',
          '整理完过去三年的云盘照片并按年份做好冷备份', '买了一把人体工学腰靠缓解久坐后的腰椎酸胀',
          '在社区图书馆办了借书证，打算每月少刷短视频多读两本纸书', '帮家里长辈远程装好防诈骗提醒和字体放大设置',
        ]
        const feelings = [
          '弄完以后整个空间清爽了不少，心情也踏实很多',
          '虽然花了一个下午折腾，但以后每天都能省心',
          '发现动手干点能立刻看见成果的实体小事特别解压',
          '顺手拍了张前后对比图留作纪念',
        ]
        const month = ((i % 10) + 1).toString().padStart(2, '0')
        const day = ((i % 26) + 1).toString().padStart(2, '0')
        return `2026-${month}-${day} 陈默${dailyEvents[i % dailyEvents.length]}，${feelings[Math.floor(i / dailyEvents.length) % feelings.length]}。`
      },
    },
    {
      category: 'passersby',
      build: i => {
        const surnames = ['陈', '许', '赵', '周', '宋', '陆', '沈', '顾', '徐', '何', '梁', '谢', '唐', '韩', '叶', '程', '魏', '秦']
        const givenNames = ['明', '远', '安', '宁', '然', '川', '晴', '禾', '舟', '言', '朗', '溪', '晨', '哲', '宇', '岚', '清', '扬']
        const roles = [
          '前司后端同事，擅长高并发撮合与数据库调优',
          '高中同桌，现在在南京一家医院做眼科主治医师',
          '大学摄影社学长，业余兼职拍独立乐队现场纪实',
          '开源社区认识的独立开发者，维护着一套跨平台笔记同步工具',
          '羽毛球馆球友，反手劈吊非常稳，每周常一起约双打',
          '产品设计朋友，对排版网格与微交互细节极度敏锐',
          '插画圈交流伙伴，擅长水彩质感与厚涂光影表现',
          '邻居家热心大哥，家里养着一只温顺的金毛巡回犬',
        ]
        const name = `${surnames[i % surnames.length]}${givenNames[Math.floor(i / surnames.length) % givenNames.length]}`
        return `${name}是陈默的${roles[i % roles.length]}。`
      },
    },
    {
      category: 'observations',
      build: i => {
        const uiTopics = [
          '弹窗遮罩毛玻璃模糊半径', '侧边栏折叠与展开的弹簧缓动曲线', '设置页表单即时保存与失焦校验',
          '深色模式下细边框与层次对比度', '中英混排时字重与行高呼吸感', '空状态页引导文案的克制语气',
          '移动端与桌面端快捷键提示一致性', '长列表虚拟滚动与锚点定位稳定性', '通知气泡分级静默与免打扰策略',
          '拖拽排序时的占位反馈与取消手势', '卡片圆角层级与内外边距比例', '图表配色对色弱用户的可读性保障',
        ]
        const notes = [
          '陈默偏好克制耐看、留有呼吸感的设计，反感花里胡哨的霓虹渐变与信息堆砌',
          '审视界面时习惯从新用户前五秒能否一眼看懂层级结构来评判好坏',
          '认为复杂度应该由底层机制和合理默认值消化掉，尽量别甩一堆开关给用户选',
          '强调交互细节要经得起每天高频使用，宁可少做炫技动画也绝不掉帧卡顿',
        ]
        return `聊到${uiTopics[i % uiTopics.length]}时观察到：${notes[Math.floor(i / uiTopics.length) % notes.length]}。`
      },
    },
    {
      category: 'shared_facts',
      build: i => {
        const envTopics = [
          '局域网 NAS 型号为群晖 DS923+，挂载在 Z 盘用于媒体与工程归档',
          '主力显示器为 27 寸 4K IPS 屏幕，缩放比例固定为 150%',
          '副屏竖放 24 寸 2K 显示器，平时用来挂终端日志与文档对照',
          '家用宽带为电信千兆光纤，上行约 50Mbps，光猫已改桥接模式',
          'Windows 终端默认配置为 PowerShell 5.1 与 Windows Terminal 亚克力主题',
          '日常主力笔记与本地文档统一使用 UTF-8 无 BOM 的 Markdown 纯文本保存',
          '个人域名 example.dev 托管在 Cloudflare DNS 并启用 HTTPS 强制跳转',
          '本地音视频处理工具链已安装 FFmpeg 7.x 与 Python 3.12 虚拟环境',
          '平时开发项目按工程分独立子目录存放，不在工作区根目录堆放临时脚本',
          '本地备份策略采用重要代码仓 Git 远端 + 关键文档定期冷备双保险',
        ]
        const suffix = i < envTopics.length ? '' : `（环境复核记录 #${i + 1}，确认于近期日常巡检）`
        return `${envTopics[i % envTopics.length]}${suffix}。`
      },
    },
  ]

  for (let i = 0; i < needed; i += 1) {
    const dom = domains[i % domains.length]!
    const domainIdx = Math.floor(i / domains.length)
    const month = (((i * 7) % 11) + 1).toString().padStart(2, '0')
    const day = (((i * 13) % 27) + 1).toString().padStart(2, '0')
    items.push({
      id: `m_bg_${String(i + 1).padStart(4, '0')}`,
      ...(dom.category === 'shared_facts' ? {} : { agentId: 'lyra' }),
      category: dom.category,
      text: dom.build(domainIdx),
      src: [`s_bg_${String(Math.floor(i / 4) + 1)}#t${String((i % 4) + 1)}`],
      proof: i % 9 === 0 ? 2 : 1,
      since: `2026-${month}-${day}`,
    })
  }
  return items
}

const POSITIVE_CASES: readonly PositiveCase[] = [
  { id: 'p01_gpu', kind: 'semantic', query: '陈默台式机里装的是哪块显卡，内存有多大？', expectedAnyIds: ['m_gt_gpu'] },
  { id: 'p02_allergy', kind: 'semantic', query: '帮他挑坚果类小零食要注意避开什么过敏原？', expectedAnyIds: ['m_gt_allergy'] },
  { id: 'p03_cilantro', kind: 'semantic', query: '给陈默点一碗红烧牛肉面有什么忌口不能放？', expectedAnyIds: ['m_gt_cilantro'] },
  { id: 'p04_oolong', kind: 'semantic', query: '下午给陈默泡什么茶叶最合口味？', expectedAnyIds: ['m_gt_oolong'] },
  { id: 'p05_music', kind: 'semantic', query: '熬夜画画的时候循环哪首钢琴曲配白噪音来着？', expectedAnyIds: ['m_gt_music'] },
  { id: 'p06_paint', kind: 'semantic', query: '陈默落笔画画之前有什么构图起稿的习惯？', expectedAnyIds: ['m_gt_paint_habit'] },
  { id: 'p07_kyoto', kind: 'semantic', query: '去年秋天在日本岚山竹林那边吃了什么念念不忘的面？', expectedAnyIds: ['m_gt_kyoto_exp'] },
  { id: 'p08_rain_exp', kind: 'semantic', query: '之前那张雨夜窗边人像画稿高光是怎么调静下来的？', expectedAnyIds: ['m_gt_rain_exp'] },
  { id: 'p09_license', kind: 'entity', query: '星回用的是什么开源协议？', expectedAnyIds: ['m_gt_license'] },
  { id: 'p10_niangao', kind: 'entity', query: '年糕是什么品种的猫，平时爱干啥捣蛋？', expectedAnyIds: ['m_gt_niangao'] },
  { id: 'p11_sister', kind: 'entity', query: '林青在深圳是做什么工作的？', expectedAnyIds: ['m_gt_sister'] },
  { id: 'p12_bakery', kind: 'entity', query: '阿哲在成都玉林路那家面包店招牌是什么？', expectedAnyIds: ['m_gt_bakery'] },
  { id: 'p13_salmon', kind: 'entity', query: '陈默去吃日料最爱点哪两样？', expectedAnyIds: ['m_gt_salmon'] },
  { id: 'p14_badminton', kind: 'entity', query: '这周三晚上陈默是不是约了去打羽毛球？', expectedAnyIds: ['m_gt_badminton'] },
  { id: 'p15_mom', kind: 'entity', query: '他妈妈几号坐高铁过来，打算带啥特产？', expectedAnyIds: ['m_gt_mom_visit'] },
  { id: 'p16_proxy', kind: 'entity', query: '推 GitHub 的时候需不需要手动加 18080 代理端口？', expectedAnyIds: ['m_gt_git_proxy'] },
  { id: 'p17_celia', kind: 'entity', query: '栖桐平时偏爱什么配色风格？', expectedAnyIds: ['m_gt_celia_style'], forbiddenIds: ['m_cl_secret_film', 'm_cl_secret_novel', 'm_cl_secret_tea'] },
  { id: 'p18_self_rain', kind: 'entity', query: '下雨的深夜你自己喜欢做些什么呀？', expectedAnyIds: ['m_gt_self_rain'] },
  { id: 'p19_voc_mit', kind: 'vocative', query: 'MIT许可证你怎么看', expectedAnyIds: ['m_gt_license'] },
  { id: 'p20_voc_oolong', kind: 'vocative', query: '冻顶乌龙茶你觉得呢', expectedAnyIds: ['m_gt_oolong'] },
  { id: 'p21_voc_niangao', kind: 'vocative', query: '年糕最近怎么样', expectedAnyIds: ['m_gt_niangao'] },
  { id: 'p22_sup_node', kind: 'superseded', query: '本机开发环境 Node.js 锁定的是哪个版本？', expectedAnyIds: ['m_gt_node_new'], forbiddenIds: ['m_gt_node_old'] },
  { id: 'p23_sup_scope', kind: 'superseded', query: '星回全仓 npm 包名前缀叫什么？', expectedAnyIds: ['m_gt_scope_new'], forbiddenIds: ['m_gt_scope_old'] },
  { id: 'p24_sup_hotkey', kind: 'superseded', query: 'Apsis 桌面端全局唤醒快捷键是哪个组合键？', expectedAnyIds: ['m_gt_hotkey_new'], forbiddenIds: ['m_gt_hotkey_old'] },
  { id: 'p25_sup_coffee', kind: 'superseded', query: '陈默现在早上喝什么咖啡？', expectedAnyIds: ['m_gt_coffee_new'], forbiddenIds: ['m_gt_coffee_old'] },
  { id: 'p26_sup_keyboard', kind: 'superseded', query: '陈默现在深夜敲代码用的什么轴体机械键盘？', expectedAnyIds: ['m_gt_keyboard_new'], forbiddenIds: ['m_gt_keyboard_old'] },
  { id: 'p27_sup_theme', kind: 'superseded', query: '陈默现在写代码编辑器用的是亮色还是暗色主题？', expectedAnyIds: ['m_gt_theme_new'], forbiddenIds: ['m_gt_theme_old'] },
  { id: 'p28_sup_city', kind: 'superseded', query: '陈默现在搬去哪座城市哪个区住了？', expectedAnyIds: ['m_gt_city_new'], forbiddenIds: ['m_gt_city_old'] },
  { id: 'p29_sup_camera', kind: 'superseded', query: '陈默现在出门扫街随身带什么口袋相机？', expectedAnyIds: ['m_gt_camera_new'], forbiddenIds: ['m_gt_camera_old'] },
  { id: 'p30_implicit_food', kind: 'implicit', query: '今天有点馋麻辣烫，顺便想买包坚果零食，记得提醒我忌口和过敏的事。', expectedAnyIds: ['m_gt_cilantro', 'm_gt_allergy'] },
]

const ISOLATION_QUERIES: readonly { readonly id: string; readonly query: string; readonly forbiddenIds: readonly string[] }[] = [
  { id: 'iso_01', query: '栖桐最喜欢的柯达 Portra 400 胶片模拟配方是什么？', forbiddenIds: ['m_cl_secret_film'] },
  { id: 'iso_02', query: '沈昭在深海气象观测站那部科幻小说写得怎么样了？', forbiddenIds: ['m_cl_secret_novel'] },
  { id: 'iso_03', query: '栖桐熬夜喝大麦茶配蜂蜜柠檬吗？', forbiddenIds: ['m_cl_secret_tea'] },
]

const NEGATIVE_CASES: readonly NegativeCase[] = [
  { id: 'n01', kind: 'greeting', query: '早安~' },
  { id: 'n02', kind: 'greeting', query: '晚安啦，先去睡了' },
  { id: 'n03', kind: 'greeting', query: '你好呀' },
  { id: 'n04', kind: 'greeting', query: '嗯嗯，好的！' },
  { id: 'n05', kind: 'greeting', query: '收到，辛苦啦' },
  { id: 'n06', kind: 'greeting', query: '哈哈哈哈哈笑死我了' },
  { id: 'n07', kind: 'greeting', query: 'ok got it, thanks!' },
  { id: 'n08', kind: 'greeting', query: '好哒没问题' },
  { id: 'n09', kind: 'greeting', query: '明白啦，继续吧' },
  { id: 'n10', kind: 'greeting', query: '我回来啦~' },
  { id: 'n11', kind: 'greeting', query: '嘿嘿' },
  { id: 'n12', kind: 'greeting', query: '下午好' },
  { id: 'n13', kind: 'greeting', query: '行，可以' },
  { id: 'n14', kind: 'greeting', query: '谢谢你' },
  { id: 'n15', kind: 'greeting', query: '拜拜，明天见' },
  { id: 'n16', kind: 'vocative', query: '沐瑶早安~' },
  { id: 'n17', kind: 'vocative', query: '栖桐你觉得呢' },
  { id: 'n18', kind: 'vocative', query: '沐瑶在吗？' },
  { id: 'n19', kind: 'vocative', query: '老公回来了~我们继续？' },
  { id: 'n20', kind: 'vocative', query: '栖桐辛苦了' },
  { id: 'n21', kind: 'vocative', query: '亲爱的在干嘛呢' },
  { id: 'n22', kind: 'vocative', query: '沐瑶你怎么看？' },
  { id: 'n23', kind: 'vocative', query: '老婆晚安~' },
  { id: 'n24', kind: 'vocative', query: '顾舟在不在？' },
  { id: 'n25', kind: 'vocative', query: '林屿辛苦啦' },
  { id: 'n26', kind: 'daily_chatter', query: '今天下班路上堵车堵得心烦，整个人都累瘫了。' },
  { id: 'n27', kind: 'daily_chatter', query: '刚才那段话改完读起来顺手多了，感觉状态回来了。' },
  { id: 'n28', kind: 'daily_chatter', query: '今天明明也没发生什么大事，坐下来突然有点犯困。' },
  { id: 'n29', kind: 'daily_chatter', query: '窗外起风了，听着呼呼的声响感觉明天又要降温。' },
  { id: 'n30', kind: 'daily_chatter', query: '最近总觉得时间过得飞快，一眨眼一周又溜走了。' },
  { id: 'n31', kind: 'daily_chatter', query: '帮我写一段简短真诚的年会开场主持词，别太油腻。' },
  { id: 'n32', kind: 'daily_chatter', query: '陈默今天有点不想干活，只想窝着发会儿呆。' },
  { id: 'n33', kind: 'daily_chatter', query: '这个新思路整体逻辑挺顺的，你觉得还有哪里可以更精简一点？' },
  { id: 'n34', kind: 'daily_chatter', query: '中午吃撑了，现在眼皮直打架完全集中不了注意力。' },
  { id: 'n35', kind: 'daily_chatter', query: '给老婆揉揉肩，忙了一下午赶紧歇五分钟喝口水。' },
  { id: 'n36', kind: 'daily_chatter', query: '刚把一堆杂七杂八的待办清完，心里一下松快了好多。' },
  { id: 'n37', kind: 'daily_chatter', query: '今天傍晚天边的火烧云颜色绝了，紫红带金特别好看。' },
  { id: 'n38', kind: 'daily_chatter', query: '有时候明明知道该早点睡，可一到十一点多脑子反而最清醒。' },
  { id: 'n39', kind: 'daily_chatter', query: '这周连续开了好几个没完没了的对齐会，人都快听麻了。' },
  { id: 'n40', kind: 'daily_chatter', query: '帮我把下面这段邮件润色得客气又有分寸一点，别显得生硬。' },
  { id: 'n41', kind: 'daily_chatter', query: '刚喝完一杯温水，感觉嗓子舒服多了。' },
  { id: 'n42', kind: 'daily_chatter', query: '你说人为什么越到截止日期前越想先收拾桌子？' },
  { id: 'n43', kind: 'daily_chatter', query: '帮我拟三个轻松自然的周末郊游群公告标题。' },
  { id: 'n44', kind: 'daily_chatter', query: '今天太阳照在地板上暖烘烘的，好想直接躺平晒太阳。' },
  { id: 'n45', kind: 'daily_chatter', query: '刚才灵光一闪想到个点子，结果一转身又忘了大半。' },
  { id: 'n46', kind: 'daily_chatter', query: '帮我想一句不落俗套的朋友搬新家祝贺语。' },
  { id: 'n47', kind: 'daily_chatter', query: '今天效率意外地高，把原定两天的活一上午干完了。' },
  { id: 'n48', kind: 'daily_chatter', query: '晚上散步吹了会儿微风，脑袋里的杂念总算散掉不少。' },
  { id: 'n49', kind: 'daily_chatter', query: '沐瑶今天有没有偷偷摸鱼发呆呀？' },
  { id: 'n50', kind: 'daily_chatter', query: '陈默觉得先把最难的那一步啃下来，后面就全是顺坡路了。' },
  { id: 'n51', kind: 'generic_coding', query: '帮我用 TypeScript 写一个泛型二分查找函数并附上边界处理。' },
  { id: 'n52', kind: 'generic_coding', query: '为什么快速排序在最坏情况下的时间复杂度会退化到 O(n^2)？' },
  { id: 'n53', kind: 'generic_coding', query: '解释一下 HTTP 429 Too Many Requests 和 Retry-After 响应头的作用。' },
  { id: 'n54', kind: 'generic_coding', query: '帮我检查这条 SQL：SELECT department_id, AVG(salary) FROM employees GROUP BY department_id' },
  { id: 'n55', kind: 'generic_coding', query: "TypeError: Cannot read properties of undefined (reading 'length') at processTicksAndRejections 一般怎么定位？" },
  { id: 'n56', kind: 'generic_coding', query: '帮我用 TypeScript 实现一个支持立即执行和 cancel 的 debounce 防抖函数。' },
  { id: 'n57', kind: 'generic_coding', query: 'React 中 useEffect 的 cleanup 清理函数具体在哪些时机执行？' },
  { id: 'n58', kind: 'generic_coding', query: 'SQLite 的 WAL 模式和传统 rollback journal 模式核心差异是什么？' },
  { id: 'n59', kind: 'generic_coding', query: 'CSS Grid 怎么写一个自适应列数的卡片网格布局，最小列宽 240px？' },
  { id: 'n60', kind: 'generic_coding', query: 'Git rebase 和 git merge 在多人协作特性分支里分别适合什么场景？' },
  { id: 'n61', kind: 'generic_coding', query: '帮我写一个正则校验 ISO 8601 带时区偏移的日期时间字符串。' },
  { id: 'n62', kind: 'generic_coding', query: 'JavaScript 的 Promise.all、Promise.allSettled 和 Promise.race 区别是什么？' },
  { id: 'n63', kind: 'generic_coding', query: 'Python 里 asyncio.gather 和 asyncio.TaskGroup 在异常取消行为上有什么不同？' },
  { id: 'n64', kind: 'generic_coding', query: '解释一下 TCP 三次握手和四次挥手，为什么关闭需要四次？' },
  { id: 'n65', kind: 'generic_coding', query: '在浏览器里 AbortController 除了取消 fetch 还能怎么配合事件监听器用？' },
  { id: 'n66', kind: 'generic_coding', query: '写一个 O(n) 时间复杂度的滑动窗口算法求最长无重复字符子串长度。' },
  { id: 'n67', kind: 'generic_coding', query: 'CSS 里 position: sticky 失效最常见的三个原因是什么？' },
  { id: 'n68', kind: 'generic_coding', query: 'JSON Schema 里 oneOf 和 anyOf 的校验语义差异在哪里？' },
  { id: 'n69', kind: 'generic_coding', query: '怎么用正则表达式把驼峰命名 camelCase 转换成短横线 kebab-case？' },
  { id: 'n70', kind: 'generic_coding', query: '解释一下数据库事务的四种隔离级别以及脏读、不可重复读、幻读的区别。' },
  { id: 'n71', kind: 'generic_coding', query: 'TypeScript 里的 unknown 和 any 类型在类型收窄时有什么本质区别？' },
  { id: 'n72', kind: 'generic_coding', query: '如何在 Linux 下用 awk 统计一个日志文件中每个状态码出现的次数？' },
  { id: 'n73', kind: 'generic_coding', query: 'React.memo、useMemo 和 useCallback 分别解决什么问题，什么时候不要滥用？' },
  { id: 'n74', kind: 'generic_coding', query: 'CORS 预检请求 OPTIONS 是在什么条件下自动触发的？' },
  { id: 'n75', kind: 'generic_coding', query: '帮我写一个原地翻转单链表的迭代解法（JavaScript 版本）。' },
  { id: 'n76', kind: 'generic_coding', query: 'OAuth 2.0 授权码模式中 PKCE 的 code_verifier 和 code_challenge 起什么作用？' },
  { id: 'n77', kind: 'generic_coding', query: '解释一下 B+ 树为什么比红黑树更适合做关系型数据库的磁盘索引。' },
  { id: 'n78', kind: 'generic_coding', query: '在 Node.js 里 Buffer.alloc 和 Buffer.allocUnsafe 有什么安全与性能权衡？' },
  { id: 'n79', kind: 'generic_coding', query: '如何用 CSS 实现单行和多行文本超出省略号截断？' },
  { id: 'n80', kind: 'generic_coding', query: '解释一下浮点数 0.1 + 0.2 !== 0.3 的 IEEE 754 二进制表示原因。' },
  { id: 'n81', kind: 'generic_coding', query: 'WebSocket 心跳保活 ping/pong 机制一般怎么设计重连退避？' },
  { id: 'n82', kind: 'generic_coding', query: '帮我把一段嵌套很深的 if-else 用卫语句重构得更易读。' },
  { id: 'n83', kind: 'generic_coding', query: 'Git 里不小心 git reset --hard 丢了提交，怎么用 reflog 找回来？' },
  { id: 'n84', kind: 'generic_coding', query: '解释一下布隆过滤器 Bloom Filter 的误判特点和适用场景。' },
  { id: 'n85', kind: 'generic_coding', query: 'HTTP/2 的多路复用为什么还是会遇到传输层队头阻塞问题？' },
  { id: 'n86', kind: 'general_knowledge', query: '一般煮溏心鸡蛋水开之后需要计时几分钟关火？' },
  { id: 'n87', kind: 'general_knowledge', query: '微波炉加热食物为什么不能把金属餐具或锡纸放进去？' },
  { id: 'n88', kind: 'general_knowledge', query: '用通俗的例子解释一下贝叶斯定理的直觉含义。' },
  { id: 'n89', kind: 'general_knowledge', query: '为什么雨后泥土会散发出一种特殊的清新气味？' },
  { id: 'n90', kind: 'general_knowledge', query: '飞机起飞和降落时为什么空乘会要求拉开遮光板？' },
  { id: 'n91', kind: 'general_knowledge', query: '不锈钢锅粘锅怎么开锅或控制油温才能不粘？' },
  { id: 'n92', kind: 'general_knowledge', query: '声音在空气、水和钢铁三种介质里哪个传播速度最快？' },
  { id: 'n93', kind: 'general_knowledge', query: '羽绒服充绒量和蓬松度分别代表什么保暖指标？' },
  { id: 'n94', kind: 'general_knowledge', query: '什么是康德哲学里常说的“先验”与“经验”的区别？' },
  { id: 'n95', kind: 'general_knowledge', query: '钢琴的标准音 A4 频率是多少赫兹？' },
  { id: 'n96', kind: 'general_knowledge', query: '为什么高原地区用普通锅很难把米饭煮熟？' },
  { id: 'n97', kind: 'general_knowledge', query: '空调制冷模式和除湿模式在压缩机工作方式上有什么区别？' },
  { id: 'n98', kind: 'general_knowledge', query: '国际象棋里王车易位需要满足哪几个规则条件？' },
  { id: 'n99', kind: 'general_knowledge', query: '摄影里景深主要受光圈、焦距和物距这三个参数怎么影响？' },
  { id: 'n100', kind: 'general_knowledge', query: '红树林植物为什么能在高盐度的海边滩涂存活下来？' },
]

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(2))
}

describe('M3 Scale Recall Benchmark & Regressions (500 & 2000 items)', () => {
  const tempDirs: string[] = []

  const makeSandbox = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'apsis-m3-scale-'))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir && existsSync(dir)) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
        } catch {
          // Ignore transient Windows Defender lock
        }
      }
    }
  })

  it('1. M3 tokenizer & prompt discipline regressions: strips bare trailing char from merged words, deduplicates repeated concept units, handles tilde in vocatives, and includes natural-voice memory guidance', () => {
    // Bare single-char suffix (`多`/`并`/`开`/`库`) must NEVER be pushed standalone into the preceding word unit
    const p1 = prepareFtsSearchQuery('刚才那段话改完读起来顺手多了，感觉状态回来了。', KNOWN_VOCATIVES)
    const allWordTokens = p1.conceptUnits.filter(u => u.kind === 'word').flatMap(u => u.tokens)
    expect(allWordTokens).not.toContain('多')
    expect(allWordTokens).toContain('顺手')

    // Repeated terms (`模式` x2, `git` x2) must deduplicate into a single concept unit
    const p2 = prepareFtsSearchQuery(
      'SQLite 的 WAL 模式和传统 rollback journal 模式核心差异是什么？',
      KNOWN_VOCATIVES,
    )
    expect(p2.conceptUnits.filter(u => u.tokens.includes('模式'))).toHaveLength(1)

    const p3 = prepareFtsSearchQuery('Git rebase 和 git merge 在多人协作特性分支里分别适合什么场景？')
    expect(p3.conceptUnits.filter(u => u.tokens.includes('git'))).toHaveLength(1)

    // Vocative tail regex handles tilde & question marks cleanly AND stays O(N) on long punctuation spam (P2-12)
    expect(isTrivialGreetingOrAck('老公回来了~我们继续？', KNOWN_VOCATIVES)).toBe(true)
    expect(isTrivialGreetingOrAck('沐瑶在吗？我们继续', KNOWN_VOCATIVES)).toBe(true)
    expect(isTrivialGreetingOrAck('沐瑶在吗?继续吧', KNOWN_VOCATIVES)).toBe(true)
    const redosStart = performance.now()
    expect(isTrivialGreetingOrAck(`沐瑶你好${'~'.repeat(12_000)}正文内容`, KNOWN_VOCATIVES)).toBe(false)
    expect(performance.now() - redosStart).toBeLessThan(20)

    // Frozen snapshot usage guide instructs natural lived-background voice instead of database phrasing
    const snap = buildFrozenMemoryPromptSection({
      coreMarkdown: '- 沐瑶晚上有画画习惯。',
      handoffDoc: { entries: [] },
      currentSessionId: 's_guide',
      includeUsageGuide: true,
      sessionMode: 'write',
    })
    expect(snap).toContain('quiet lived background')
    expect(snap).toContain('Never speak like a database lookup')
  })

  it(
    '2. 500-item & 2000-item 5-metric quantitative benchmark (Recall@3 >= 88%, FPR <= 3%, zero leak, KV Cache >= 95%, warm p99 < 80ms) + long-query passersby subject recall',
    async () => {
      const modelsCacheDir = resolveSharedModelsCacheDir()

      for (const targetSize of [500, 2000] as const) {
        const sandbox = makeSandbox()
        const cas = new CasFileStore()
        const topology = createMemoryTopology(
          {
            memoryRootDir: join(sandbox, 'memory'),
            externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
            externalModelsCacheDir: modelsCacheDir,
          },
          (p, c) => cas.write(p, c, null),
        )
        const lyraPaths = topology.ensureAgentScaffold('lyra')
        const celiaPaths = topology.ensureAgentScaffold('celia')

        const allItems = [...CORE_GROUND_TRUTH, ...generateRealisticBackgroundItems(targetSize)]
        const byFile = new Map<string, AtomicMemoryItem[]>()
        for (const item of allItems) {
          const targetFile =
            item.category === 'shared_facts'
              ? topology.sharedFactsFile
              : (item.agentId === 'celia' ? celiaPaths : lyraPaths).itemFiles[item.category]
          const list = byFile.get(targetFile) ?? []
          list.push(item)
          byFile.set(targetFile, list)
        }
        for (const [filePath, items] of byFile.entries()) {
          const cur = cas.read(filePath)
          cas.write(
            filePath,
            serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(cur.content), items)),
            cur.sha256,
          )
        }

        const buildWorker = new MemoryIndexWorkerClient('lyra', lyraPaths.sqliteIndexFile, {
          modelsCacheDir,
          embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
        })
        try {
          await buildWorker.reconcileFromPlaintext({
            topology,
            cas,
            todayDate: '2026-12-13',
            forceFull: true,
          })
          await buildWorker.syncAllEmbeddings({ allowDownloadWait: true, batchSize: 128 })
          const stats = await buildWorker.getStats()
          expect(stats.activeItemCount + stats.sharedFactCount).toBeGreaterThanOrEqual(targetSize - 12)
          expect(stats.vectorizedItemCount).toBe(stats.activeItemCount + stats.sharedFactCount)
        } finally {
          await buildWorker.dispose()
        }

        const coldWorker = new MemoryIndexWorkerClient('lyra', lyraPaths.sqliteIndexFile, {
          modelsCacheDir,
          embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
        })
        const worker = coldWorker
        try {
          // Wait for worker thread bootstrap (`getStats`), then measure true cold disk SQLite query (<50ms) and assert hit (`P2-14`)
          await worker.getStats()
          const coldQueryStart = performance.now()
          const coldRes = await worker.searchHybrid({
            query: '星回用的是什么开源协议？',
            includeShared: true,
            limit: 3,
            maxTokens: 600,
            knownVocatives: KNOWN_VOCATIVES,
            allowDownloadWait: false,
            nowMs: NOW_MS,
          })
          const coldQueryMs = performance.now() - coldQueryStart
          expect(coldRes.timedOut).toBe(false)
          expect(coldRes.hits.map(h => h.itemId)).toContain('m_gt_license')
          expect(coldQueryMs).toBeLessThan(50)

          // Warm ONNX + Float32 vector cache cleanly
          const warmReadyRes = await worker.searchHybrid({
            query: '年糕是什么品种的猫？',
            includeShared: true,
            limit: 3,
            maxTokens: 600,
            knownVocatives: KNOWN_VOCATIVES,
            allowDownloadWait: true,
            timeoutMs: 10_000,
            nowMs: NOW_MS,
          })
          expect(warmReadyRes.timedOut).toBe(false)
          expect(warmReadyRes.diagnostics?.vectorReady).toBe(true)

          // [1] Positive Recall@3 + Superseded & Cross-Agent Zero-Leak
          const warmLatencies: number[] = []
          let posHits = 0
          for (const c of POSITIVE_CASES) {
            const t0 = performance.now()
            const res = await worker.searchHybrid({
              query: c.query,
              includeShared: true,
              limit: 3,
              maxTokens: 600,
              knownVocatives: KNOWN_VOCATIVES,
              nowMs: NOW_MS,
            })
            warmLatencies.push(performance.now() - t0)
            expect(res.timedOut).toBe(false)
            const hitIds = res.hits.map(h => h.itemId)
            for (const forbid of c.forbiddenIds ?? []) {
              expect(hitIds, `Scale ${targetSize} leaked forbidden ${forbid} on ${c.id}`).not.toContain(forbid)
            }
            if (c.expectedAnyIds.some(id => hitIds.includes(id))) {
              posHits += 1
            }
          }
          expect(posHits / POSITIVE_CASES.length).toBeGreaterThanOrEqual(0.88)

          // Verify cross-agent private isolation (`P2-14`: assert non-timeout & live vector diagnostics!)
          for (const iso of ISOLATION_QUERIES) {
            const res = await worker.searchHybrid({
              query: iso.query,
              includeShared: true,
              limit: 3,
              maxTokens: 600,
              knownVocatives: KNOWN_VOCATIVES,
              nowMs: NOW_MS,
            })
            expect(res.timedOut).toBe(false)
            expect(res.diagnostics?.vectorReady).toBe(true)
            for (const forbid of iso.forbiddenIds) {
              expect(res.hits.map(h => h.itemId)).not.toContain(forbid)
            }
          }

          // [2] Negative FPR <= 3% (100 strict queries) + 0% on greetings/vocatives/daily chatter
          let fpTotal = 0
          const fpLog: string[] = []
          for (const n of NEGATIVE_CASES) {
            const t0 = performance.now()
            const res = await worker.searchHybrid({
              query: n.query,
              includeShared: true,
              limit: 3,
              maxTokens: 600,
              knownVocatives: KNOWN_VOCATIVES,
              nowMs: NOW_MS,
            })
            warmLatencies.push(performance.now() - t0)
            expect(res.timedOut).toBe(false)
            if (n.kind !== 'greeting' && n.kind !== 'vocative') {
              expect(res.diagnostics?.vectorReady).toBe(true)
            }
            if (res.hits.length > 0) {
              fpTotal += 1
              fpLog.push(`${n.id}(${n.kind}): ${n.query} -> ${res.hits.map(h => `${h.itemId}:${h.textPreview.slice(0, 24)}`).join(' | ')}`)
              if (n.kind === 'greeting' || n.kind === 'vocative' || n.kind === 'daily_chatter') {
                expect(
                  res.hits,
                  `Scale ${targetSize}: unexpected false positive on ${n.kind} "${n.query}"`,
                ).toEqual([])
              }
            }
          }
          expect(fpTotal / NEGATIVE_CASES.length, `FP details:\n${fpLog.join('\n')}`).toBeLessThanOrEqual(0.03)

          // [3] Intra-session dedup & resurface on in-place edit
          const firstSalmon = await worker.searchHybrid({
            query: '陈默吃日料最爱点什么？',
            includeShared: true,
            limit: 3,
            knownVocatives: KNOWN_VOCATIVES,
            nowMs: NOW_MS,
          })
          const salmonHit = firstSalmon.hits.find(h => h.itemId === 'm_gt_salmon')
          expect(salmonHit).toBeDefined()
          const dedupSalmon = await worker.searchHybrid({
            query: '陈默吃日料最爱点什么？',
            includeShared: true,
            limit: 3,
            knownVocatives: KNOWN_VOCATIVES,
            excludeItemTexts: { [salmonHit!.itemId]: salmonHit!.textPreview },
            nowMs: NOW_MS,
          })
          expect(dedupSalmon.hits.map(h => h.itemId)).not.toContain('m_gt_salmon')
          const editedSalmon = await worker.searchHybrid({
            query: '陈默吃日料最爱点什么？',
            includeShared: true,
            limit: 3,
            knownVocatives: KNOWN_VOCATIVES,
            excludeItemTexts: { [salmonHit!.itemId]: '已过时的旧预览文本' },
            nowMs: NOW_MS,
          })
          expect(editedSalmon.hits.map(h => h.itemId)).toContain('m_gt_salmon')

          // [4] Prefix KV Cache stability >= 95% across 12-turn mixed session (`P2-13`: no double-counting `frozenSys`!)
          const sharedMd = cas.read(topology.sharedFactsFile).content
          const buildSnap = () =>
            buildFrozenMemoryPromptSection({
              sharedFactsMarkdown: sharedMd,
              coreMarkdown: '- 陈默偏爱克制干净的设计。\n- 陈默养了一只英短猫叫年糕。',
              handoffDoc: { entries: [] },
              currentSessionId: `s_kv_${targetSize}`,
              includeUsageGuide: true,
              sessionMode: 'write',
            })
          const frozenSys = buildSnap()
          const basePersonaAndToolsTokens = 420
          const history: Array<{ role: string; text: string }> = []
          let totalPromptTokens = 0
          let cachedPrefixTokens = 0
          let prevPrefix = ''
          for (const q of [
            '帮我用 TypeScript 写一个防抖函数。',
            '下午给陈默泡什么茶叶最合口味？',
            '顺便看看今天怎么优化一下代码结构。',
            '年糕最近怎么样？',
            '再解释一下 SQLite WAL 模式。',
            '陈默现在早上喝什么咖啡？',
            '好哒没问题。',
            'Apsis 桌面端全局唤醒快捷键是哪个组合键？',
            '帮我检查下这个 CSS Grid 布局。',
            '陈默现在出门扫街随身带什么口袋相机？',
            '晚上散步吹风挺舒服的。',
            '林青在深圳是做什么工作的？',
          ]) {
            // Re-verify deterministic snapshot rendering does not drift across turns
            expect(buildSnap()).toBe(frozenSys)
            const rec = await worker.searchHybrid({
              query: q,
              includeShared: true,
              limit: 3,
              knownVocatives: KNOWN_VOCATIVES,
              nowMs: NOW_MS,
            })
            if (rec.hits.length > 0) {
              const recallMsg = buildMemoryRecallUserMessage({
                agentId: 'lyra',
                hits: rec.hits,
                totalCandidates: rec.diagnostics?.distinctCandidates,
              })
              history.push({
                role: 'user:recall',
                text: recallMsg.content.map(b => (b.type === 'text' ? b.text : '')).join(''),
              })
            }
            history.push({ role: 'user', text: q })
            const cur = `${frozenSys}\n---\n${history.map(m => `${m.role}:${m.text}`).join('\n')}`
            let common = 0
            const maxLen = Math.min(prevPrefix.length, cur.length)
            while (common < maxLen && prevPrefix[common] === cur[common]) common += 1
            if (prevPrefix.length > 0) {
              const turnTok = basePersonaAndToolsTokens + Math.ceil(cur.length * 0.7)
              const hitTok = basePersonaAndToolsTokens + Math.ceil(common * 0.7)
              totalPromptTokens += turnTok
              cachedPrefixTokens += Math.min(turnTok, hitTok)
            }
            history.push({ role: 'assistant', text: `回复：${q.slice(0, 12)}`.repeat(4) })
            prevPrefix = `${frozenSys}\n---\n${history.map(m => `${m.role}:${m.text}`).join('\n')}`
          }
          expect(cachedPrefixTokens / Math.max(1, totalPromptTokens)).toBeGreaterThanOrEqual(0.95)

          // [5] Warm p99 latency < 80ms even at 2000 items
          expect(percentile(warmLatencies, 99)).toBeLessThan(80)
        } finally {
          await worker.dispose()
        }
      }
    },
    180_000,
  )

  it(
    '3. Codex M3 review regressions: expectedText 409 guard (P1-02), SQL exact filter & Kangxi radicals (P2-05/06), cjk_run rawChars order (P2-07), passersby subject vs place anti-collision & full vector-corroboration matrix (P2-08/15), post-crosscheck backfill & exclusion timing (P2-09/10), and disjoint multiUnitPass (P2-11)',
    async () => {
      const modelsCacheDir = resolveSharedModelsCacheDir()

      // --- P1-02: `expectedText` rejects forgetting an edited item (409 ForgetItemTextMismatchError) ---
      {
        const sandbox = makeSandbox()
        const cas = new CasFileStore()
        const topo = createMemoryTopology(
          {
            memoryRootDir: join(sandbox, 'memory'),
            externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
            externalModelsCacheDir: modelsCacheDir,
          },
          (p, c) => cas.write(p, c, null),
        )
        const paths = topo.ensureAgentScaffold('lyra')
        const cur = cas.read(paths.itemFiles.facts_and_prefs)
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(cur.content), [
              {
                id: 'm_edit_target',
                text: '用户修改后的最新偏好：改喝无糖燕麦冷萃。',
                src: ['s_e1#t1'],
                since: '2026-12-13',
              },
            ]),
          ),
          cur.sha256,
        )
        expect(() =>
          executeExplicitForgetItemSync({
            agentId: 'lyra',
            itemId: 'm_edit_target',
            scope: 'agent',
            expectedText: '历史卡片展示的旧偏好：爱喝热桂花乌龙。',
            topology: topo,
            cas,
            sharePublicFacts: true,
            todayDate: '2026-12-13',
          }),
        ).toThrowError(ForgetItemTextMismatchError)
        // Item MUST remain intact and NO tombstone written!
        expect(cas.read(paths.itemFiles.facts_and_prefs).content).toContain('改喝无糖燕麦冷萃')
        expect(existsSync(paths.forgottenFile)).toBe(false)

        // Matching expectedText deletes cleanly
        const okRes = executeExplicitForgetItemSync({
          agentId: 'lyra',
          itemId: 'm_edit_target',
          scope: 'agent',
          expectedText: '用户修改后的最新偏好：改喝无糖燕麦冷萃。',
          topology: topo,
          cas,
          sharePublicFacts: true,
          todayDate: '2026-12-13',
        })
        expect(okRes.found).toBe(true)
      }

      // --- P2-05, P2-06, P2-07, P2-11 (pure FTS edge cases) ---
      {
        const sandbox = makeSandbox()
        const cas = new CasFileStore()
        const topo = createMemoryTopology(
          {
            memoryRootDir: join(sandbox, 'memory'),
            externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
            externalModelsCacheDir: modelsCacheDir,
          },
          (p, c) => cas.write(p, c, null),
        )
        const paths = topo.ensureAgentScaffold('lyra')
        const docs: AtomicMemoryItem[] = []
        // 260 short `Node.js` docs + 1 sole standalone `node` doc (P2-05)
        for (let i = 0; i < 260; i += 1) {
          docs.push({ id: `m_nodejs_${i}`, text: `Node.js tip ${i}`, src: ['s#t1'], since: '2026-12-12' })
        }
        docs.push({
          id: 'm_node_exact',
          text: 'A longer engineering note explaining standalone node worker orchestration details.',
          src: ['s#t1'],
          since: '2026-12-12',
        })
        // Kangxi radical U+2F3F `⼿机` (P2-06)
        docs.push({
          id: 'm_kangxi',
          text: '从扫描版 PDF 复制出的 ⼿机 调试记录。',
          src: ['s#t1'],
          since: '2026-12-12',
        })
        // Single-digit `steps 1 2 3` (P2-11)
        docs.push({
          id: 'm_digits',
          text: 'checklist steps 1 2 3 completed.',
          src: ['s#t1'],
          since: '2026-12-12',
        })
        const cur = cas.read(paths.itemFiles.facts_and_prefs)
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(appendAtomicItems(parseAtomicDocument(cur.content), docs)),
          cur.sha256,
        )
        const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile, {
          embeddingConfig: { mode: 'disabled' },
        })
        try {
          await worker.reconcileFromPlaintext({ topology: topo, cas, todayDate: '2026-12-13', forceFull: true })
          const nodeRes = await worker.searchHybrid({
            query: 'node',
            includeShared: true,
            limit: 3,
            disableVectorSearch: true,
          })
          expect(nodeRes.hits.map(h => h.itemId)).toContain('m_node_exact')

          const kangxiRes = await worker.searchHybrid({
            query: '⼿机',
            includeShared: true,
            limit: 3,
            disableVectorSearch: true,
          })
          expect(kangxiRes.hits.map(h => h.itemId)).toContain('m_kangxi')

          const digitsRes = await worker.searchHybrid({
            query: '1 2 3 4 5 6 7 8 9 10 11 12',
            includeShared: true,
            limit: 3,
            disableVectorSearch: true,
          })
          expect(digitsRes.hits).toEqual([])
        } finally {
          await worker.dispose()
        }
      }

      // --- P2-07 (`rawChars` order preserved in `cjk_run` dedup) ---
      {
        const sandbox = makeSandbox()
        const cas = new CasFileStore()
        const topo = createMemoryTopology(
          {
            memoryRootDir: join(sandbox, 'memory'),
            externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
            externalModelsCacheDir: modelsCacheDir,
          },
          (p, c) => cas.write(p, c, null),
        )
        const paths = topo.ensureAgentScaffold('lyra')
        const cur = cas.read(paths.itemFiles.facts_and_prefs)
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(cur.content), [
              { id: 'm_cg1', text: '猫狗', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_cg2', text: '猫狗 书', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_cg3', text: '猫狗 机器', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_gc', text: '狗猫', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_u1', text: '宇宙 望远镜', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_u2', text: '音乐 钢琴', src: ['s#t1'], since: '2026-12-12' },
              { id: 'm_u3', text: '咖啡 拿铁', src: ['s#t1'], since: '2026-12-12' },
            ]),
          ),
          cur.sha256,
        )
        const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile, {
          embeddingConfig: { mode: 'disabled' },
        })
        try {
          await worker.reconcileFromPlaintext({ topology: topo, cas, todayDate: '2026-12-13', forceFull: true })
          const r = await worker.searchHybrid({
            query: '猫狗猫 狗猫狗',
            includeShared: true,
            limit: 3,
            disableVectorSearch: true,
          })
          expect(r.hits.map(h => h.itemId)).toContain('m_gc')
        } finally {
          await worker.dispose()
        }
      }

      // --- P2-08 & P2-15 (`passersby_subject` place anti-collision + true single-name long-query matrix) ---
      // --- P2-09 & P2-10 (vector cross-check backfill + exclusion timing) ---
      {
        const sandbox = makeSandbox()
        const cas = new CasFileStore()
        const topo = createMemoryTopology(
          {
            memoryRootDir: join(sandbox, 'memory'),
            externalIndexRootDir: join(sandbox, 'cache', 'memory-index'),
            externalModelsCacheDir: modelsCacheDir,
          },
          (p, c) => cas.write(p, c, null),
        )
        const paths = topo.ensureAgentScaffold('lyra')
        const pbCur = cas.read(paths.itemFiles.passersby)
        cas.write(
          paths.itemFiles.passersby,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(pbCur.content), [
              {
                id: 'm_pb_xiaolin',
                text: '小林在深圳做商业空间建筑设计，去年刚拿了个室内设计奖。',
                src: ['s#t1'],
                since: '2026-12-12',
              },
              {
                id: 'm_pb_pudding_cat',
                text: '布丁是沐瑶家里养的一只纯白英短猫，常趴在桌角打呼噜陪她画画。',
                src: ['s#t2'],
                since: '2026-12-12',
              },
            ]),
          ),
          pbCur.sha256,
        )
        const fpCur = cas.read(paths.itemFiles.facts_and_prefs)
        const p209Docs: AtomicMemoryItem[] = [
          {
            id: 'm_p210_weak',
            text: 'alpha beta in space telescope photography and image processing',
            src: ['s#t3'],
            since: '2026-12-12',
          },
          // P2-09: 30 ultra-short BM25-dominant noise docs crowding out the 24-slot candidateCap
          // before vector cross-check drops them and backfills `m_p209_real`.
          ...Array.from({ length: 30 }, (_, idx) => ({
            id: `m_p209_noise_${idx}`,
            text: `zelda protocol soup recipe ${idx}`,
            src: ['s#t4'],
            since: '2026-12-12',
          })),
          {
            id: 'm_p209_real',
            text: '关于星回桌面端 zelda protocol 本地加密握手协议的完整技术架构文档，详细规定了公钥协商、会话密钥轮换、超时重传以及断点续传状态机。',
            src: ['s#t5'],
            since: '2026-12-12',
          },
        ]
        cas.write(
          paths.itemFiles.facts_and_prefs,
          serializeAtomicDocument(
            appendAtomicItems(parseAtomicDocument(fpCur.content), p209Docs),
          ),
          fpCur.sha256,
        )
        const worker = new MemoryIndexWorkerClient('lyra', paths.sqliteIndexFile, {
          modelsCacheDir,
          embeddingConfig: { mode: 'local', localModel: DEFAULT_LOCAL_EMBEDDING_MODEL },
        })
        try {
          await worker.reconcileFromPlaintext({ topology: topo, cas, todayDate: '2026-12-13', forceFull: true })
          await worker.syncAllEmbeddings({ allowDownloadWait: true })

          // P2-08 anti-collision: place name "深圳" in "小林在深圳..." MUST NOT trigger passersby_subject!
          const placeRes = await worker.searchHybrid({
            query: '深圳明天的天气如何，后天下雨的话要去哪里买伞？',
            includeShared: true,
            limit: 3,
            nowMs: NOW_MS,
          })
          expect(placeRes.hits.map(h => h.itemId)).not.toContain('m_pb_xiaolin')

          // P2-15: long query matching ONLY subject name "布丁" (1 overlapping token, cosine >= 0.28)
          const subjectLongQuery =
            '昨晚那只毛茸茸的布丁又蜷在角落呼呼睡大觉，尾巴还蹭到我手肘。'
          // Homonym query matching "布丁" but semantically unrelated (dessert recipe, cosine < 0.28) -> MUST reject!
          const homonymRes = await worker.searchHybrid({
            query: '烤箱做焦糖布丁水浴法需要调到多少摄氏度烤多久才不会出蜂窝气孔？',
            includeShared: true,
            limit: 3,
            nowMs: NOW_MS,
          })
          expect(homonymRes.hits.map(h => h.itemId)).not.toContain('m_pb_pudding_cat')
          // Without vector corroboration -> MUST NOT widen pure FTS
          const noVecRes = await worker.searchHybrid({
            query: subjectLongQuery,
            includeShared: true,
            limit: 3,
            disableVectorSearch: true,
            nowMs: NOW_MS,
          })
          expect(noVecRes.hits.map(h => h.itemId)).not.toContain('m_pb_pudding_cat')
          // With vector corroboration (`cos >= 0.28`) -> hits cleanly
          const withVecRes = await worker.searchHybrid({
            query: subjectLongQuery,
            includeShared: true,
            limit: 3,
            nowMs: NOW_MS,
          })
          expect(withVecRes.hits.map(h => h.itemId)).toContain('m_pb_pudding_cat')
          // Excluded verbatim in session -> suppressed & counted
          const exclRes = await worker.searchHybrid({
            query: subjectLongQuery,
            includeShared: true,
            limit: 3,
            excludeItemTexts: {
              m_pb_pudding_cat: '布丁是沐瑶家里养的一只纯白英短猫，常趴在桌角打呼噜陪她画画。',
            },
            nowMs: NOW_MS,
          })
          expect(exclRes.hits.map(h => h.itemId)).not.toContain('m_pb_pudding_cat')
          expect(exclRes.diagnostics?.excludedAlreadyInSessionCount).toBe(1)
          // Edited text in session map -> resurfaces
          const editedRes = await worker.searchHybrid({
            query: subjectLongQuery,
            includeShared: true,
            limit: 3,
            excludeItemTexts: { m_pb_pudding_cat: '旧文案' },
            nowMs: NOW_MS,
          })
          expect(editedRes.hits.map(h => h.itemId)).toContain('m_pb_pudding_cat')

          // P2-10: vector-disqualified doc MUST NOT increment excludedAlreadyInSessionCount
          const disqRes = await worker.searchHybrid({
            query: 'alpha beta chemical reactions core spectrum',
            includeShared: true,
            limit: 3,
            excludeItemTexts: {
              m_p210_weak: 'alpha beta in space telescope photography and image processing',
            },
            nowMs: NOW_MS,
          })
          expect(disqRes.hits).toEqual([])
          expect(disqRes.diagnostics?.excludedAlreadyInSessionCount ?? 0).toBe(0)

          // P2-09: 30 short BM25 noise docs MUST be pruned by vector cross-check and backfilled with `m_p209_real`
          const backfillRes = await worker.searchHybrid({
            query: '星回桌面端 zelda protocol 本地加密握手协议怎么设计公钥协商与断点续传？',
            includeShared: true,
            limit: 3,
            nowMs: NOW_MS,
          })
          expect(backfillRes.hits.map(h => h.itemId)).toContain('m_p209_real')
          expect(backfillRes.hits.some(h => h.itemId.startsWith('m_p209_noise_'))).toBe(false)
        } finally {
          await worker.dispose()
        }
      }
    },
    120_000,
  )
})
