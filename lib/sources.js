// 表情包来源清单：左侧栏「🐟鲸鱼娘 → 设置」的多选项与配置存储共用这一份定义。
// 新增来源时在这里加 id/label/description，并到 stickers.js 里实现对应的索引加载。
export const STICKER_SOURCES = [
  {
    id: 'bluefish',
    label: '蓝色大肥鱼',
    description: '原站 OpenAPI（xn--pssy23gqgbz2d718b.com），2700+ 张，含多个角色',
  },
  {
    id: 'gengjing',
    label: '梗鲸',
    description: 'aigengtu.com，3500+ 张，带台词和梗说明',
  },
]

export const DEFAULT_STICKER_SOURCES = ['bluefish']
export const STICKER_SOURCE_IDS = STICKER_SOURCES.map((source) => source.id)

/**
 * 多选值规范化：只保留已知来源、去重、保留顺序；非数组返回 null（让调用方保留旧值）。
 * 空数组是合法值——表示一个来源都不启用。
 */
export function normalizeStickerSources(value) {
  if (!Array.isArray(value)) return null
  const out = []
  for (const item of value) {
    if (typeof item === 'string' && STICKER_SOURCE_IDS.includes(item) && !out.includes(item)) out.push(item)
  }
  // 非空但一个合法项都没有：当坏值处理，让调用方保留旧值/默认值；空数组才是「全关」。
  if (out.length === 0 && value.length > 0) return null
  return out
}

export function stickerSourceLabel(id) {
  return STICKER_SOURCES.find((source) => source.id === id)?.label ?? id
}
