export const compactPrompt = '【星驰 压缩后继续】请根据压缩摘要和当前工作区，继续刚才因会话轮数上限中断的任务。遵守原有要求和授权，先核对进度，避免重复操作。'

// A Magpie supplier ID and the provider stored by Codex are different fields.
// A bare model or Desktop's built-in provider needs a matching Magpie record.
export function xingchiRoute({id, provider, modelProvider, model, ended, usage}) {
  if (!['magpie', 'openai'].includes(modelProvider) || typeof provider !== 'string' ||
      !/^[a-z0-9][\w.-]*$/i.test(provider) || /^(?:auto|group)$/i.test(provider) ||
      typeof model !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(model)) return false
  const prefix = provider + '/'
  const routed = model.startsWith(prefix)
  if (model.includes('/') && !routed) return false
  if (!usage) return modelProvider === 'magpie' && routed
  if (usage.id !== id || usage.provider !== provider || typeof usage.model !== 'string' ||
      !Number.isFinite(usage.startedAt) || !Number.isFinite(usage.ended) || usage.ended < usage.startedAt ||
      usage.startedAt > ended || Math.abs(ended - usage.ended) > 10_000) return false
  // Magpie can log only the upstream model, or add the selected supplier
  // prefix to a bare Desktop model. Never accept a different route prefix.
  const requested = usage.model.includes('/') ? usage.model : prefix + usage.model
  return requested === (routed ? model : prefix + model)
}

// A gateway error may contain the supplier's detail after Codex reduced the
// final error to an HTTP status. Only the matching failure can fill that gap.
export function xingchiLimit(error, {usage}) {
  const reason = xingchiFailure(error)
  if (reason === 'blocked' || usage?.reason === 'blocked') return 'blocked'
  const status = nativeStatus(error)
  if (usage && (![400, 429].includes(usage.status) || (status && status !== usage.status))) return
  if (reason === 'turn') return reason
  if (usage?.reason === 'turn' && status === usage.status) return 'turn'
}

function statusField(value) {
  const code = value?.http_status_code ?? value?.httpStatusCode ?? value?.status_code ?? value?.statusCode ?? value?.status
  if (/^[45]\d\d$/.test(String(code))) return Number(code)
}

// Codex sometimes retains only a serialized error body. Prefer transport
// metadata and require an explicit HTTP status, never infer one from a limit.
export function nativeStatus(error, details = errorDetails(error)) {
  const info = error?.codex_error_info ?? error?.codexErrorInfo
  const values = [error, info, ...Object.values(info && typeof info === 'object' ? info : {})]
  for (const value of values) {
    const code = statusField(value)
    if (code) return code
  }
  const text = typeof error === 'string' ? error : error?.message
  if (details.status && typeof text === 'string' && text.trimStart().startsWith('{')) return details.status
  const match = /\b(?:unexpected status|last status:|http(?: status)?[ :]+)\s*([45]\d\d)\b/i.exec(text || '')
  return match ? Number(match[1]) : details.status
}

function errorDetails(error) {
  const raw = typeof error === 'string' ? error : error?.message
  const text = typeof raw === 'string' ? raw.trim() : ''
  const json = text.indexOf('{')
  if (json >= 0) {
    try {
      const body = JSON.parse(text.slice(json, text.lastIndexOf('}') + 1))
      const item = body.error && typeof body.error === 'object' ? body.error : body
      return {message:item.message ?? body.error, type:item.type, code:item.code ?? body.code,
        status:statusField(body) ?? statusField(item)}
    } catch { /* Codex can append HTTP metadata after the error body. */ }
  }
  const message = text.replace(/^(?:unexpected status|http(?: status)?)\s+(?:400|429)(?: Bad Request| Too Many Requests)?\s*:\s*/i, '')
  return {message, code: error?.code, type: error?.type}
}

// Never match /compact or /new alone. A history-regression rejection also
// recommends /compact, and must pause the guard instead of starting a thread.
export function xingchiFailure(error) {
  const details = errorDetails(error)
  const message = String(details?.message ?? '')
  const code = [details?.code, details?.type, error?.code].filter(Boolean)
  if (/history[- ]rewriting prox|history turn regression|历史(?:消息|轮数)?(?:回退|改写|篡改)|(?:封禁|封号|永久停用)|账号.*(?:停用|风控)/i.test(message) ||
      code.some(value => ['account_disabled', 'account_banned', 'session_history_regression'].includes(value))) return 'blocked'
  const status = nativeStatus(error, details)
  if (status && status !== 400 && status !== 429) return
  if (code.includes('session_turn_limit_exceeded') ||
      /^(?:[\w.-]+\s*[:：]\s*)?当前会话模型已回复\s*\d+\s*轮[，,]\s*达到上限(?:[。.!！,，]|$)/.test(message.trim()) ||
      /\bthis conversation has reached (?:the |its )?(?:limit of )?\d+ (?:assistant |model )?turns?\b/i.test(message)) return 'turn'
}
