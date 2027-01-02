// Only explicit supplier restrictions can pause unrelated conversations.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { agentKinds, isLocalCodexUsage } from './handoff.mjs'

// Rate limits, timeouts and client cancellations say nothing about the request.
const transient = new Set([408, 409, 425, 429, 499])
const file = (home, direct) => path.join(home, 'pirten-handoff', direct ? 'xingchi-stopped.json' : 'stopped.json')
const policyCodes = new Set([
  'content_policy_violation', 'content_filter', 'safety_violation', 'safety_policy_violation',
  'security_violation', 'security_policy_violation', 'cybersecurity_violation', 'malicious_activity_detected',
  'credential_leak_detected'
])

function category(row) {
  // A warning in the suggested remedy (e.g. "切勿提交真实密钥") is not the cause.
  const text = String(row.err || '').trim().replace(/^[\w.-]+\s*[:：]\s*/, '')
  if (/^(?:该|此|当前)?账[号户]已永久停用\s*API\s*调用/i.test(text)) return 'account-disabled'
  const cause = text.replace(/^(?:本会话|当前会话|当前请求|该请求|平台)已?/, '')
  if (/^(?:检测到|禁止使用)[^。；\n]{0,80}脱敏代理[^。；\n]{0,60}本会话已(?:停止|中止)/.test(cause)) return 'masking-placeholder'
  const finding = cause.match(/^(?:检测到(?:请求包含)?|包含|涉及|存在)(?:疑似)?(.*)/)?.[1] || ''
  if (/^(?:真实密钥|密钥泄露|凭据泄露|敏感违规内容)/.test(finding)) return 'sensitive-content'
  if (/^(?:网络安全|恶意攻击|网络攻击|黑客攻击|违规攻击|攻击行为|安全违规)/.test(finding) ||
      /^(?:网络安全违规|触发(?:平台)?安全风控|违反(?:平台)?安全(?:策略|政策|规则))/.test(cause) ||
      policyCodes.has(row.err_type) || policyCodes.has(row.err_code)) return 'safety-violation'
}

const rejected = status => Number.isInteger(status) && status >= 400 && status < 500 && !transient.has(status)

// Use the actual upstream response, regardless of who started the thread or
// wrote the latest message. A local error has no upstream status.
export function supplierStop(row, providers, resumedAt = 0, mac) {
  const target=mac?.belay && row?.agent==='belay' ? 'belay' : {includeGuard:true}
  const endpoint=typeof row?.ep==='string' ? row.ep.split(' → ')[0] : ''
  if (!providers.has(row?.provider) || (row.kind && !agentKinds.has(row.kind)) ||
      !isLocalCodexUsage(row,target) ||
      (endpoint!=='/v1/responses' && !(mac && endpoint==='/backend-api/codex/responses')) ||
      row.err_type === 'agent_canceled' || !rejected(row.status) || !rejected(row.upstream_status)) return
  const ended = Date.parse(row.t) + Number(row.ms)
  if (!Number.isFinite(ended) || ended <= (Number(resumedAt) || 0)) return
  const reason = category(row)
  if (reason) return {session: row.session, category: reason}
}

export async function recordStop(home, rejection, now = Date.now(), direct = false) {
  const saved = file(home, direct)
  await mkdir(path.dirname(saved), {recursive: true, mode: 0o700})
  const tmp = saved + '.' + process.pid + '.' + now + '.tmp'
  try {
    await writeFile(tmp, JSON.stringify({...rejection, at: now}), {mode: 0o600})
    await rename(tmp, saved)
  } finally {
    await rm(tmp, {force: true})
  }
}

const reasons = new Set(['masking-placeholder', 'sensitive-content', 'safety-violation', 'account-disabled',
  'invalid-reference', 'early-limit', 'rejected'])

// Only a fixed reason and time may leave the local stop file.
export async function readStop(home, direct = false) {
  try {
    const record = JSON.parse(await readFile(file(home, direct), 'utf8'))
    if (!Number.isSafeInteger(record?.at) || record.at <= 0) return null
    return {at: record.at, category: reasons.has(record.category) ? record.category : 'rejected'}
  } catch (error) {
    if (error.code === 'ENOENT') return
    if (error instanceof SyntaxError) return null
    throw error
  }
}

// The settings page resumes by saving a later timestamp.
export async function isStopped(home, resumedAt, direct = false) {
  const stop = await readStop(home, direct)
  // An absent file is normal. A corrupt direct stop must be explicitly reset.
  if (stop === null) return direct
  return (stop?.at ?? 0) > (Number(resumedAt) || 0)
}
