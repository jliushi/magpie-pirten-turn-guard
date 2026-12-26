// Magpie calls this after native masking, once for each upstream attempt.
// Never store values or try to undo native placeholders.
const hidden = '[已隐藏敏感值]'
const nativeValue = /^\{\{[A-Z][A-Z0-9_]*_[A-Za-z0-9]{8}\}\}$/
const variable = /^(?:\$\{[\w.:-]+\}|\$(?:env:)?[A-Z_][A-Z0-9_]*|%\w+%|[*•]+)$/
const assignment = /^([ \t]*(?:[-*+|>][ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?:[a-z0-9_.-]+[_.-])?(?:secret|passphrase|passwd|password|pwd|token|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key(?:[_-]?(?:id|secret))?|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|username|url)|ssh[_-]?(?:host|user)|redis[_-]?(?:host|url)|authorization|cookie|x-api-key|x-auth-token|登录口令|登录密码|数据库密码|数据库用户|服务器账号|运维账号|访问密钥|管理后台地址|服务器地址|内网地址|堡垒机地址|生产环境地址|测试环境地址)["']?[ \t]*(?:[:=：]|\|)[ \t]*)([^\r\n]+)/gim
const sshTarget = /(\b(?:ssh|scp|sftp|rsync)[ \t]+[^\r\n|;&]{0,240}?\b)([a-z0-9_.-]+@[a-z0-9_.-]+)(?=[:\s'"]|$)/gi
const remote = /^([ \t]*[\w.-]+[ \t]+)(\S+)([ \t]+\((?:fetch|push)\)[ \t]*\r?$)/gim
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g

function maskAssignment(line, prefix, value) {
  const trimmed = value.trim()
  const plain = trimmed.replace(/^[\x60"']|[\x60"']$/g, '')
  if (!plain || nativeValue.test(plain) || variable.test(plain) || plain === hidden) return line
  // Keep source references and declarations usable, including common env lookups.
  if (/^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.\w+|\[["']\w+["']\])|(?:os\.getenv|System\.getenv)\(["']\w+["']\)|string|boolean|number|null|undefined|true|false)[,;]?$/i.test(plain)) return line
  return prefix + hidden
}

function protect(text) {
  if (typeof text !== 'string' || !text) return text
  let out = text.includes('PRIVATE KEY') ? text.replace(privateKey, hidden) : text
  out = out.replace(assignment, maskAssignment)
  if (out.includes('@')) out = out.replace(sshTarget, '$1' + hidden)
  if (out.includes('(fetch)') || out.includes('(push)')) out = out.replace(remote, '$1' + hidden + '$3')
  return out
}

export function onProvider(body, ctx) {
  const options = ctx.options || {}
  if (options.protectTools === false || ctx.protocol !== 'responses' || ctx.agent !== 'codex') return
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider]
  const id = ctx.provider && ctx.provider.id
  if (!id || !ids.includes(id) || !body || !Array.isArray(body.input)) return
  let changed = false
  for (const item of body.input) {
    if (!item || (item.type !== 'function_call_output' && item.type !== 'custom_tool_call_output')) continue
    if (typeof item.output === 'string') {
      const next = protect(item.output)
      if (next !== item.output) {
        item.output = next
        changed = true
      }
    } else if (Array.isArray(item.output)) {
      for (const part of item.output) {
        if (!part || (part.type !== 'input_text' && part.type !== 'text')) continue
        const next = protect(part.text)
        if (next !== part.text) {
          part.text = next
          changed = true
        }
      }
    }
  }
  if (changed) return body
}
