/**
 * 插件数据目录的唯一真源：$DSH_HOME/whalechan-herself。
 *
 * 表情包索引、skill 自进化账本、config.json 都收在这一层；目录固定，不接受
 * 设置或环境变量改位置。WHALECHAN_MEM_HOME 只在 node --test 子进程
 * （NODE_TEST_CONTEXT）里作为测试隔离入口。
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

export const MEM_HOME_ENV = 'WHALECHAN_MEM_HOME'

/** DSH 家目录（测试用 DSH_HOME 隔离）；配置和用户数据都挂在它下面。 */
export function dshHome() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

/** 插件数据目录：和 config.json 同一层，所有东西收在一处。 */
export function defaultMemHome() {
  return join(dshHome(), 'whalechan-herself')
}

/** 展开 `~` 并要求绝对路径；相对路径/空值一律返回空串。 */
export function normalizeMemHome(value) {
  if (typeof value !== 'string') return ''
  let raw = value.trim()
  if (raw.length === 0) return ''
  if (raw === '~') raw = homedir()
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(homedir(), raw.slice(2))
  if (!isAbsolute(raw)) return ''
  return raw
}

export function resolveMemHome(_configured, env = process.env[MEM_HOME_ENV]) {
  // 只在测试子进程里认隔离变量；正常运行时固定落在 defaultMemHome()。
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    const normalized = normalizeMemHome(env)
    if (normalized) return normalized
  }
  return defaultMemHome()
}
