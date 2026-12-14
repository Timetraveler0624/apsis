import {
  Anchor,
  Bird,
  BookOpen,
  Camera,
  Cat,
  CloudRain,
  Code2,
  Coffee,
  Compass,
  Cpu,
  Droplet,
  Feather,
  Fish,
  Flame,
  Flower2,
  Gem,
  Headphones,
  Hourglass,
  KeyRound,
  Lamp,
  Leaf,
  Moon,
  Mountain,
  Music,
  Orbit,
  Palette,
  PawPrint,
  PenTool,
  Rabbit,
  Shield,
  Snowflake,
  Sparkles,
  Sun,
  Telescope,
  Terminal,
  Wind,
  type LucideIcon,
  type LucideProps,
} from 'lucide-react'
import { createElement, type ReactNode } from 'react'
import { computeAvatarInitial } from '../memory-page/avatar-utils.js'

export const PRESET_AVATAR_ICON_PREFIX = 'icon:'

export interface PresetAvatarIconDef {
  readonly id: string
  readonly value: string
  readonly component: LucideIcon
  readonly labelZh: string
  readonly labelEn: string
}

/**
 * 36 curated minimal linear icons (Lucide, ISC license) aligned with Apsis's calm aesthetic.
 * Stored in the existing `avatar` field as `icon:<id>` with zero backend schema changes.
 */
export const PRESET_AVATAR_ICONS: readonly PresetAvatarIconDef[] = Object.freeze([
  // Celestial & Nature
  { id: 'orbit', value: 'icon:orbit', component: Orbit, labelZh: '星轨', labelEn: 'Orbit' },
  { id: 'sparkles', value: 'icon:sparkles', component: Sparkles, labelZh: '微光', labelEn: 'Sparkles' },
  { id: 'moon', value: 'icon:moon', component: Moon, labelZh: '新月', labelEn: 'Moon' },
  { id: 'sun', value: 'icon:sun', component: Sun, labelZh: '晴日', labelEn: 'Sun' },
  { id: 'cloud-rain', value: 'icon:cloud-rain', component: CloudRain, labelZh: '雨窗', labelEn: 'Rain' },
  { id: 'snowflake', value: 'icon:snowflake', component: Snowflake, labelZh: '雪晶', labelEn: 'Snowflake' },
  { id: 'flame', value: 'icon:flame', component: Flame, labelZh: '暖焰', labelEn: 'Flame' },
  { id: 'droplet', value: 'icon:droplet', component: Droplet, labelZh: '水滴', labelEn: 'Droplet' },
  { id: 'wind', value: 'icon:wind', component: Wind, labelZh: '清风', labelEn: 'Wind' },
  { id: 'mountain', value: 'icon:mountain', component: Mountain, labelZh: '山峦', labelEn: 'Mountain' },
  { id: 'leaf', value: 'icon:leaf', component: Leaf, labelZh: '枝叶', labelEn: 'Leaf' },
  { id: 'flower', value: 'icon:flower', component: Flower2, labelZh: '花朵', labelEn: 'Flower' },
  // Companions & Living
  { id: 'cat', value: 'icon:cat', component: Cat, labelZh: '猫咪', labelEn: 'Cat' },
  { id: 'rabbit', value: 'icon:rabbit', component: Rabbit, labelZh: '小兔', labelEn: 'Rabbit' },
  { id: 'bird', value: 'icon:bird', component: Bird, labelZh: '飞鸟', labelEn: 'Bird' },
  { id: 'fish', value: 'icon:fish', component: Fish, labelZh: '游鱼', labelEn: 'Fish' },
  { id: 'paw-print', value: 'icon:paw-print', component: PawPrint, labelZh: '爪印', labelEn: 'Paw' },
  { id: 'feather', value: 'icon:feather', component: Feather, labelZh: '羽毛', labelEn: 'Feather' },
  // Mind & Craft
  { id: 'compass', value: 'icon:compass', component: Compass, labelZh: '罗盘', labelEn: 'Compass' },
  { id: 'book-open', value: 'icon:book-open', component: BookOpen, labelZh: '书卷', labelEn: 'Book' },
  { id: 'pen-tool', value: 'icon:pen-tool', component: PenTool, labelZh: '钢笔', labelEn: 'Pen' },
  { id: 'palette', value: 'icon:palette', component: Palette, labelZh: '画板', labelEn: 'Palette' },
  { id: 'music', value: 'icon:music', component: Music, labelZh: '音符', labelEn: 'Music' },
  { id: 'headphones', value: 'icon:headphones', component: Headphones, labelZh: '耳机', labelEn: 'Headphones' },
  { id: 'camera', value: 'icon:camera', component: Camera, labelZh: '镜头', labelEn: 'Camera' },
  { id: 'terminal', value: 'icon:terminal', component: Terminal, labelZh: '终端', labelEn: 'Terminal' },
  { id: 'code', value: 'icon:code', component: Code2, labelZh: '代码', labelEn: 'Code' },
  { id: 'cpu', value: 'icon:cpu', component: Cpu, labelZh: '芯片', labelEn: 'CPU' },
  { id: 'telescope', value: 'icon:telescope', component: Telescope, labelZh: '望远镜', labelEn: 'Telescope' },
  { id: 'gem', value: 'icon:gem', component: Gem, labelZh: '晶石', labelEn: 'Gem' },
  // Daily & Objects
  { id: 'coffee', value: 'icon:coffee', component: Coffee, labelZh: '咖啡', labelEn: 'Coffee' },
  { id: 'lamp', value: 'icon:lamp', component: Lamp, labelZh: '台灯', labelEn: 'Lamp' },
  { id: 'hourglass', value: 'icon:hourglass', component: Hourglass, labelZh: '沙漏', labelEn: 'Hourglass' },
  { id: 'key', value: 'icon:key', component: KeyRound, labelZh: '钥匙', labelEn: 'Key' },
  { id: 'anchor', value: 'icon:anchor', component: Anchor, labelZh: '船锚', labelEn: 'Anchor' },
  { id: 'shield', value: 'icon:shield', component: Shield, labelZh: '盾牌', labelEn: 'Shield' },
])

const PRESET_ICON_BY_ID: ReadonlyMap<string, PresetAvatarIconDef> = new Map(
  PRESET_AVATAR_ICONS.map(def => [def.id, def]),
)

export interface PresetAvatarEmojiItem {
  readonly emoji: string
  readonly keywords: string
}

export interface PresetAvatarEmojiGroup {
  readonly id: 'animals' | 'nature' | 'objects' | 'personas'
  readonly items: readonly PresetAvatarEmojiItem[]
}

/**
 * Curated, tasteful emoji presets suited for partner & user avatars
 * (excludes noisy warning signs, utility pictograms, and flags).
 */
export const PRESET_AVATAR_EMOJI_GROUPS: readonly PresetAvatarEmojiGroup[] = Object.freeze([
  {
    id: 'animals',
    items: [
      { emoji: '🐱', keywords: '猫 cat kitten' },
      { emoji: '🐈‍⬛', keywords: '黑猫 black cat' },
      { emoji: '🦊', keywords: '狐狸 fox' },
      { emoji: '🦉', keywords: '猫头鹰 owl' },
      { emoji: '🐰', keywords: '兔子 rabbit bunny' },
      { emoji: '🐻', keywords: '熊 bear' },
      { emoji: '🐼', keywords: '熊猫 panda' },
      { emoji: '🐨', keywords: '考拉 koala' },
      { emoji: '🐶', keywords: '小狗 dog puppy' },
      { emoji: '🐺', keywords: '狼 wolf' },
      { emoji: '🦌', keywords: '鹿 deer' },
      { emoji: '🦋', keywords: '蝴蝶 butterfly' },
      { emoji: '🐳', keywords: '鲸鱼 whale' },
      { emoji: '🦢', keywords: '天鹅 swan' },
      { emoji: '🐧', keywords: '企鹅 penguin' },
      { emoji: '🐸', keywords: '青蛙 frog' },
      { emoji: '🐿️', keywords: '松鼠 squirrel' },
      { emoji: '🦭', keywords: '海豹 seal' },
      { emoji: '🐙', keywords: '章鱼 octopus' },
      { emoji: '🐝', keywords: '蜜蜂 bee' },
      { emoji: '🐢', keywords: '乌龟 turtle' },
      { emoji: '🦄', keywords: '独角兽 unicorn' },
    ],
  },
  {
    id: 'nature',
    items: [
      { emoji: '🌙', keywords: '月亮 新月 moon night' },
      { emoji: '✨', keywords: '星星 微光 sparkles star' },
      { emoji: '🌌', keywords: '银河 星空 galaxy space' },
      { emoji: '☁️', keywords: '云 cloud' },
      { emoji: '🌧️', keywords: '雨 下雨 rain' },
      { emoji: '❄️', keywords: '雪 雪花 snow ice' },
      { emoji: '🌊', keywords: '海浪 水 wave ocean' },
      { emoji: '🌿', keywords: '树叶 植物 leaf herb' },
      { emoji: '🍀', keywords: '四叶草 clover luck' },
      { emoji: '🌸', keywords: '樱花 花 blossom flower' },
      { emoji: '🍁', keywords: '枫叶 秋 maple autumn' },
      { emoji: '🌲', keywords: '松树 森林 pine tree' },
      { emoji: '⛰️', keywords: '山 mountain' },
      { emoji: '🌅', keywords: '日出 晚霞 sunrise sunset' },
      { emoji: '🌠', keywords: '流星 shooting star' },
      { emoji: '🫧', keywords: '泡泡 bubbles' },
      { emoji: '🔥', keywords: '火 火焰 fire' },
      { emoji: '🌈', keywords: '彩虹 rainbow' },
      { emoji: '🍂', keywords: '落叶 fallen leaf' },
      { emoji: '🪷', keywords: '莲花 lotus' },
      { emoji: '🌵', keywords: '仙人掌 cactus' },
      { emoji: '🌻', keywords: '向日葵 sunflower' },
    ],
  },
  {
    id: 'objects',
    items: [
      { emoji: '☕', keywords: '咖啡 coffee' },
      { emoji: '🍵', keywords: '茶 抹茶 tea' },
      { emoji: '📚', keywords: '书 阅读 books read' },
      { emoji: '✒️', keywords: '钢笔 写作 pen write' },
      { emoji: '🎨', keywords: '画画 艺术 palette art' },
      { emoji: '🎧', keywords: '耳机 音乐 headphones audio' },
      { emoji: '🎵', keywords: '音符 音乐 music note' },
      { emoji: '📷', keywords: '相机 摄影 camera photo' },
      { emoji: '🧭', keywords: '指南针 罗盘 compass' },
      { emoji: '⏳', keywords: '沙漏 时间 hourglass time' },
      { emoji: '💡', keywords: '灵感 灯泡 idea bulb' },
      { emoji: '🔮', keywords: '水晶球 crystal orb' },
      { emoji: '🔭', keywords: '望远镜 天文 telescope' },
      { emoji: '💻', keywords: '电脑 编程 laptop code' },
      { emoji: '⌨️', keywords: '键盘 keyboard' },
      { emoji: '🧩', keywords: '拼图 逻辑 puzzle' },
      { emoji: '🎲', keywords: '骰子 游戏 dice game' },
      { emoji: '🕯️', keywords: '蜡烛 深夜 candle' },
      { emoji: '🗝️', keywords: '钥匙 key' },
      { emoji: '🎻', keywords: '提琴 弦乐 violin' },
      { emoji: '🛸', keywords: '飞碟 科幻 ufo' },
      { emoji: '🚀', keywords: '火箭 rocket launch' },
    ],
  },
  {
    id: 'personas',
    items: [
      { emoji: '🤖', keywords: '机器人 robot ai' },
      { emoji: '👾', keywords: '像素 外星人 alien game' },
      { emoji: '🧙', keywords: '法师 魔法 mage wizard' },
      { emoji: '🧚', keywords: '精灵 fairy' },
      { emoji: '🕵️', keywords: '侦探 调查 detective' },
      { emoji: '👩‍💻', keywords: '程序员 开发 developer' },
      { emoji: '👨‍🎨', keywords: '画家 设计师 artist' },
      { emoji: '🧑‍🚀', keywords: '宇航员 astronaut' },
      { emoji: '🎭', keywords: '戏剧 角色 mask theater' },
      { emoji: '🤍', keywords: '白心 heart white' },
      { emoji: '🩵', keywords: '冰蓝心 heart blue' },
      { emoji: '💛', keywords: '暖黄心 heart yellow' },
      { emoji: '🪻', keywords: '薰衣草 紫 lavender' },
      { emoji: '😌', keywords: '平静 放松 calm' },
      { emoji: '🧐', keywords: '思考 严谨 monocle think' },
      { emoji: '🤔', keywords: '沉思 thinking' },
      { emoji: '😴', keywords: '困 睡觉 sleep' },
      { emoji: '🥳', keywords: '开心 庆祝 party' },
      { emoji: '🫡', keywords: '收到 敬礼 salute' },
      { emoji: '👻', keywords: '小幽灵 ghost' },
      { emoji: '⛄', keywords: '雪人 snowman' },
      { emoji: '🎯', keywords: '目标 专注 target focus' },
    ],
  },
])

export function parsePresetAvatarIconId(avatar: string | undefined | null): string | null {
  if (typeof avatar !== 'string') return null
  const trimmed = avatar.trim()
  if (!trimmed.startsWith(PRESET_AVATAR_ICON_PREFIX)) return null
  const id = trimmed.slice(PRESET_AVATAR_ICON_PREFIX.length)
  return PRESET_ICON_BY_ID.has(id) ? id : null
}

export function getPresetAvatarIconDef(avatar: string | undefined | null): PresetAvatarIconDef | null {
  const id = parsePresetAvatarIconId(avatar)
  return id ? (PRESET_ICON_BY_ID.get(id) ?? null) : null
}

export function pickRandomPresetAvatar(
  tab: 'icons' | 'emoji',
  currentValue?: string | null,
): string {
  const pool =
    tab === 'icons'
      ? PRESET_AVATAR_ICONS.map(item => item.value)
      : PRESET_AVATAR_EMOJI_GROUPS.flatMap(g => g.items.map(i => i.emoji))
  if (pool.length === 0) return 'icon:orbit'
  const filtered = currentValue ? pool.filter(v => v !== currentValue) : pool
  const source = filtered.length > 0 ? filtered : pool
  const idx = Math.floor(Math.random() * source.length)
  return source[idx] ?? source[0]!
}

export function renderPresetAvatarIcon(
  avatar: string | undefined | null,
  options?: {
    readonly size?: number | string
    readonly className?: string
    readonly strokeWidth?: number
  },
): ReactNode | null {
  const def = getPresetAvatarIconDef(avatar)
  if (!def) return null
  return createElement(def.component, {
    size: options?.size ?? '56%',
    strokeWidth: options?.strokeWidth ?? 1.65,
    className: options?.className,
    'aria-hidden': true,
    'data-avatar-icon': def.id,
  } as LucideProps & Record<string, unknown>)
}

/**
 * Unified helper to render an avatar's inner content:
 * - Preset Lucide SVG icon (`icon:<id>`)
 * - Custom Emoji or unified single-character initial fallback
 */
export function renderNonImageAvatarGlyph(
  displayName: string | undefined,
  avatar: string | undefined | null,
  options?: {
    readonly fallback?: string
    readonly iconSize?: number | string
    readonly iconClassName?: string
  },
): ReactNode {
  const iconNode = renderPresetAvatarIcon(avatar, {
    size: options?.iconSize ?? '56%',
    className: options?.iconClassName,
  })
  if (iconNode) return iconNode
  return computeAvatarInitial(displayName, options?.fallback, avatar ?? undefined)
}
