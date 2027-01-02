export const compactPrompt = '【星驰 压缩后继续】请根据压缩摘要和当前工作区，继续刚才因会话轮数上限中断的任务。遵守原有要求和授权，先核对进度，避免重复操作。'

// The gateway provider list and Codex's direct providers are separate namespaces.
export function xingchiAlias(id) {
  return typeof id === 'string' && /^(?:xc|xingchi|xingchiapi)$/i.test(id)
}

export function directXingchi(config, id) {
  if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || /^(?:magpie|openai)$/i.test(id)) return false
  const provider = config?.model_providers?.[id]
  if (!provider || (provider.wire_api != null && provider.wire_api !== 'responses')) return false
  return typeof provider.base_url === 'string' && /^https:\/\/(?:api\.)?xingchiapi\.com(?::443)?\/v1\/?$/i.test(provider.base_url)
}

// Codex stores some HTTP failures as a JSON string, others as a message and
// a tagged codex_error_info. A generic 429 loses the supplier's original body.
export function nativeStatus(error) {
  const info = error?.codex_error_info ?? error?.codexErrorInfo
  const values = [error, info, ...Object.values(info && typeof info === 'object' ? info : {})]
  for (const value of values) {
    const code = value?.http_status_code ?? value?.httpStatusCode ?? value?.status
    if (/^[45]\d\d$/.test(String(code))) return Number(code)
  }
  const text = typeof error === 'string' ? error : error?.message
  const match = /\b(?:unexpected status|last status:|http(?: status)?[ :]+)\s*([45]\d\d)\b/i.exec(text || '')
  return match ? Number(match[1]) : undefined
}

function errorDetails(error) {
  const raw = typeof error === 'string' ? error : error?.message
  const text = typeof raw === 'string' ? raw.trim() : ''
  const json = text.indexOf('{')
  if (json >= 0) {
    try {
      const body = JSON.parse(text.slice(json, text.lastIndexOf('}') + 1))
      return body?.error ?? body
    } catch { /* Codex can append HTTP metadata after the error body. */ }
  }
  return {message: text, code: error?.code, type: error?.type}
}

// Never match /compact or /new alone. A history-regression rejection also
// recommends /compact, and must pause the guard instead of starting a thread.
export function xingchiFailure(error) {
  const details = errorDetails(error)
  const message = String(details?.message ?? '')
  const code = [details?.code, details?.type, error?.code].filter(Boolean)
  if (/history[- ]rewriting prox|history turn regression|历史(?:消息|轮数)?(?:回退|改写|篡改)|(?:封禁|封号|永久停用)|账号.*(?:停用|风控)/i.test(message) ||
      code.some(value => ['account_disabled', 'account_banned', 'session_history_regression'].includes(value))) return 'blocked'
  const status = nativeStatus(error) ?? nativeStatus(details)
  if (status && status !== 400 && status !== 429) return
  if (code.includes('session_turn_limit_exceeded') ||
      /^(?:[\w.-]+\s*[:：]\s*)?当前会话模型已回复\s*\d+\s*轮[，,]\s*达到上限(?:[。.!！,，]|$)/.test(message.trim()) ||
      /\bthis conversation has reached (?:the |its )?(?:limit of )?\d+ (?:assistant |model )?turns?\b/i.test(message)) return 'turn'
}
