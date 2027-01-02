import os from 'node:os'
import path from 'node:path'

export function magpieConfigDir(home = os.homedir(), env = process.env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'magpie')
}

export function providerIds(ids) {
  return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && /^[a-z0-9][\w.-]*$/i.test(id)) : [])
}

export function xingchiProviders(options) {
  return providerIds(options?.xingchiProviders)
}

export const defaultPrompt = '请用 UTF-8 读取「{brief}」。按 user 的要求和最新修正继续，用工作区文件及 Git 状态核对进度。不要为接续读取或输出旧会话原始日志。保留已有修改，遵守原授权，避免重复提交、发送或部署。已完成则直接报告。'
export const defaultChildPrompt = '这些子代理被供应商拒绝后中断：{children}。仍需要的任务请派新的子代理完成，让它用 UTF-8 读取对应文件了解任务和进度；文件里没有任务原文时，按你掌握的原任务交代。已经另派、已经做完或不再需要的直接说明，不要重做。保留已有修改，遵守原授权，避免重复提交、发送或部署。'
export const defaultHandoffRetentionHours = 24

export function handoffRetentionHours(options = {}) {
  const value = options.handoffRetentionHours
  return Number.isInteger(value)
    ? Math.max(0, Math.min(value, 720)) : defaultHandoffRetentionHours
}

// Numeric zero and explicitly emptied selections are intentional. Missing
// values on older installations keep the previous summary size.
export function continuation(options = {}) {
  const select = (key, all) => Array.isArray(options[key]) ? all.filter(id => options[key].includes(id)) : all
  const count = (key, fallback, min, max) => Number.isInteger(options[key])
    ? Math.max(min, Math.min(options[key], max)) : fallback
  const template = (key, fallback) => {
    const value = options[key]
    if (typeof value !== 'string' || value.length > 4000 || value.includes('\0')) return fallback
    return value.trim() || fallback
  }
  return {
    targets: select('targets', ['cli', 'shared', 'desktop', 'subagent', 'exec', 'codexhost', 'belay', 'orca']),
    triggers: select('triggers', ['turn', 'context', 'other']),
    compact: options.includeCompaction !== false,
    prompt: template('handoffPrompt', defaultPrompt),
    childPrompt: template('subagentPrompt', defaultChildPrompt),
    users: count('userMessages', 24, 1, 100),
    childUsers: count('childMessages', 6, 1, 100),
    progress: count('progressMessages', 12, 0, 100),
    files: count('fileCount', 80, 0, 500),
    images: count('imageCount', 6, 0, 6),
    imagesAsPaths: options.imagesAsPaths === true,
    tools: options.includeTools !== false
  }
}

export function inScope(settings, request) {
  // A v1.15 host may still have a delayed job from a successful turn.
  if (request?.preemptive) return false
  if (!settings || !request) return true
  if (!settings.targets.length || !settings.triggers.length) return false
  const target = request.child ? 'subagent' : request.surface || request.waiting?.surface || request.run?.surface
  if (target && !settings.targets.includes(target)) return false
  if (request.compact && !settings.compact) return false
  if (!request.trigger && request.limit && settings.triggers.length === 1 && settings.triggers[0] === 'other') return false
  return !request.trigger || settings.triggers.includes(request.trigger)
}

// Single-pass substitution. Values can include dollar signs, braces and
// newlines. A user may supply plain prose and omit the file placeholder.
export function renderTemplate(text, values) {
  return text.replace(/\{([a-z]+)\}/g, (token, name) =>
    Object.hasOwn(values, name) ? String(values[name] ?? '') : token)
}

export function installedPlugin(plugins, folder) {
  const github = 'github:jliushi/magpie-pirten-turn-guard'
  const resolved = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value)
  // Prefer this exact local install when the GitHub copy is also listed.
  const local = plugins?.find(item => typeof item?.spec === 'string' && path.isAbsolute(item.spec) &&
    resolved(item.spec) === resolved(folder))
  return local || plugins?.find(item => typeof item?.spec === 'string' &&
    (item.spec.toLowerCase() === github || item.spec.toLowerCase().startsWith(github + '#')))
}
