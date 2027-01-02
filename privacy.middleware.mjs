// Magpie calls this after native masking, once for each upstream attempt.
// Never store values or try to undo native placeholders.
const hidden = '[已隐藏敏感值]'
// Match Magpie's lowercase base32 suffix, not arbitrary template variables.
const nativeMarker = /\{\{[A-Z][A-Z0-9_]*_[a-z2-7]{8}\}\}/g
// An IP alias is a complete host label. It may be followed by a port or
// punctuation, but a matching substring of a real domain is ordinary text.
const ipAlias = /(^|[^\w.-])public-ip-[a-z]{8}(?![\w-]|\.[\w-])/gi
const variable = /^(?:\$\{[\w.:-]+\}|\$(?:env:)?[A-Z_][A-Z0-9_]*|%\w+%|[*•]+)$/
const assignment = /^([ \t]*(?:[-*+|>][ \t]+)?(?:export[ \t]+|set[ \t]+)?["']?(?:[a-z0-9_.-]+[_.-])?(?:secret|passphrase|passwd|password|pwd|token|api[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?key(?:[_-]?(?:id|secret))?|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|username|url)|ssh[_-]?(?:host|user)|redis[_-]?(?:host|url)|authorization|cookie|x-api-key|x-auth-token|登录口令|登录密码|数据库密码|数据库用户|服务器账号|运维账号|访问密钥|管理后台地址|服务器地址|内网地址|堡垒机地址|生产环境地址|测试环境地址)["']?[ \t]*(?:[:=：]|\|)[ \t]*)([^\r\n]+)/gim
const sshTarget = /(\b(?:ssh|scp|sftp|rsync)[ \t]+[^\r\n|;&]{0,240}?\b)([a-z0-9_.-]+@[a-z0-9_.-]+)(?=[:\s'"]|$)/gi
const remote = /^([ \t]*[\w.-]+[ \t]+)(\S+)([ \t]+\((?:fetch|push)\)[ \t]*\r?$)/gim
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/g
// Vendor keys anywhere in a line, also right after an escaped \n or \t.
const bareKey = /(^|\\[nrt]|[^A-Za-z0-9_-])(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:sk|rk)_live_[0-9A-Za-z]{20,}|xox[abposr]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})(?![A-Za-z0-9_-])/g
// A credential name followed by a literal value in the middle of a line.
const namedValue = /(api[ _-]?key|access[ _-]?key|client[ _-]?secret|secret[ _-]?(?:access[ _-]?)?key|(?:access|refresh|auth|bearer|session)[ _-]?token|passw(?:or)?d|token|secret|pwd|密钥|秘钥|令牌|密码|口令)((?:\\?["'])?[ \t]*(?:[=:：]|是|为|\bis\b)[ \t]*(?:\\?["'\x60])?)([A-Za-z0-9_+\/.-]{16,}={0,2})(?![A-Za-z0-9_+\/.=([-])/gi

// Keep reversible mappings through the normal tool pass. The optional final
// pass can then omit them from the selected provider's copy only.
function maskValue(value) {
  const markers = value.match(nativeMarker)
  return markers ? markers.join(' ') : hidden
}

function maskAssignment(line, prefix, value) {
  // A comparison at the start of a source line also looks like an assignment.
  if (/\bauthorization\s*=$/i.test(prefix) && /^[=>]/.test(value)) return line
  const jsonString = /^\s*"[^"]+"\s*:\s*$/.test(prefix) && /^("(?:[^"\\]|\\.)*")(\s*,?\s*)$/.exec(value)
  const trimmed = jsonString ? jsonString[1] : value.trim()
  const plain = trimmed.replace(/^[\x60"']|[\x60"']$/g, '')
  if (!plain || variable.test(plain) || plain === hidden) return line
  // Keep source references and declarations usable, including common env lookups.
  if (/^(?:(?:process\.env|import\.meta\.env|os\.environ)(?:\.\w+|\[["']\w+["']\])|(?:os\.getenv|System\.getenv)\(["']\w+["']\)|string|boolean|number|null|undefined|true|false)[,;]?$/i.test(plain)) return line
  const masked = maskValue(plain)
  if (masked === plain) return line
  return prefix + (jsonString ? JSON.stringify(masked) + jsonString[2] : masked)
}

function maskMember(line, prefix, value) {
  // The opening of a multi-line object or array is not the value itself.
  if (/^[\[{]{1,2}[\]}]?,?$/.test(value.trim())) return line
  const closed = /^("(?:[^"\\]|\\.)*")(\s*[,}\]].*)$/.exec(value)
  return closed ? maskAssignment(prefix + closed[1], prefix, closed[1]) + closed[2] : maskAssignment(line, prefix, value)
}

// Mask the values inside a structure held by a credential key. Schema wording stays.
function maskLeaves(root) {
  const pending = [root]
  let changed = false
  while (pending.length) {
    const object = pending.pop()
    for (const key of Object.keys(object)) {
      const value = object[key]
      if (value && typeof value === 'object') pending.push(value)
      else if (typeof value === 'string' && value !== hidden && !/^(?:type|title|description|format)$/.test(key) &&
               !/^(?:string|number|integer|boolean|object|array|null)?$/i.test(value)) {
        object[key] = value.startsWith(numberTag) ? hidden : maskValue(value)
        if (object[key] !== value) changed = true
      }
    }
  }
  return changed
}

// Tool text can contain a verbatim copy of a different thread's JSONL.
// These are plain text copies, not the active reasoning.encrypted_content.
// Keep the reference prefix out of the replacement as well.
const copiedReference = /pirten_ref:v[0-9]+:[A-Za-z0-9_-]+={0,2}/g
// Drop the complete header definition. Keeping the key and trying to parse
// just the secret leaves parts of interpolations and multiline expressions.
const headerKey = /^(?:proxy-)?authorization$/i
const headerAssignment = /\b(?:proxy-)?authorization\b(?:\\?["'\x60])?(?:\s*\])?\s*(?:[:：]|=(?![=>]))(?![ \t]*(?:string|boolean|number|true|false|null|undefined)[ \t]*(?:[,;}]|$))/i
const headerSetter = /\b(?:(?:set|add|append)(?:request)?(?:header)?|header)\s*\(\s*(?:\\?["'\x60]|HttpHeaders\.)(?:proxy-)?authorization(?:\\?["'\x60])?\s*,/i

// A command transcript can wrap a pretty-printed object or array in log lines.
// Match standalone delimiters at the same indentation, then validate with JSON.parse.
function maskLogRecords(text) {
  if (!text.includes('\n')) return text
  const lines = /^[ \t]*[\[{][ \t]*\r?$|^[ \t]*[\]}][ \t]*\r?$/gm
  let start, indent, end = 0, result = ''
  for (const hit of text.matchAll(lines)) {
    const space = hit[0].search(/\S/)
    if (/[\[{]/.test(hit[0])) {
      if (start === undefined || space <= indent) {
        start = hit.index + space
        indent = space
      }
    } else if (start !== undefined && space === indent) {
      const stop = hit.index + space + 1
      const record = text.slice(start, stop)
      const masked = maskHeaderJson(record)
      if (masked !== undefined && masked !== record) {
        result += text.slice(end, start) + masked
        end = stop
      }
      start = undefined
    }
  }
  return end ? result + text.slice(end) : text
}

function maskHeaders(text) {
  if (!/authorization/i.test(text)) return text
  const result = maskHeaderJson(text)
  if (result !== undefined) return result
  text = maskLogRecords(text)
  return maskHeaderLines(text, false)
}

// Something that can continue a header value after a blank line.
const valueLike = /^\s*(?:["'\x60+]|(?:Bearer|Basic)\b|[A-Za-z0-9+/_.=-]{16,}\s*$)/i

function maskHeaderLines(text, strict) {
  let continued = false, masked = false, gap = false, last = 0
  return text.replace(/[^\r\n]+/g, (line, offset) => {
    gap = gap || /\n[^\S\n]*\n/.test(text.slice(last, offset))
    last = offset + line.length
    if (!line.trim()) {
      gap = true
      return line
    }
    // Prose after a blank line is not the header's value.
    if (strict && continued && gap && !valueLike.test(line)) continued = false
    gap = false
    if (!continued && line !== text && /authorization/i.test(line)) {
      const row = maskHeaderJson(line)
      if (row !== undefined) return row
    }
    const field = headerAssignment.exec(line) || headerSetter.exec(line)
    // A value can also continue with a leading operator on the next line.
    const trailing = strict && masked && /^\s*\+\s*["'\x60]/.test(line)
    masked = continued || !!field || trailing
    if (!masked) return line
    const value = field ? line.slice(field.index + field[0].length) : line
    continued = !value.trim() || /[+\\(]\s*$/.test(value)
    return maskValue(line)
  })
}

// Blocks between standalone delimiters, including complete ones inside a block
// whose end is missing.
function jsonBlocks(text) {
  const lines = /^[ \t]*[\[{][ \t]*\r?$|^[ \t]*[\]}][ \t]*,?[ \t]*\r?$/gm
  const open = [], blocks = []
  for (const hit of text.matchAll(lines)) {
    const space = hit[0].search(/\S/)
    if (/[\[{]/.test(hit[0])) {
      open.push({start: hit.index + space, space})
      continue
    }
    while (open.length && open[open.length - 1].space > space) open.pop()
    if (open.length && open[open.length - 1].space === space) {
      blocks.push({start: open.pop().start, stop: hit.index + space + 1})
    }
  }
  return blocks.sort((a, b) => a.start - b.start || b.stop - a.stop)
}

// Cheap test before reading anything as JSON.
const sensitiveWord = /secret|passw|passphrase|pwd|token|api[_-]?key|private[_-]?key|access[_-]?key|client[_-]?secret|connection[_-]?string|database[_-]?url|db[_-]?(?:host|user|url)|ssh[_-]?(?:host|user)|redis|cookie|authori[sz]ation|x-auth|密码|密钥|口令|账号|地址/i

// A vendor prefix alone is not enough: class names can start with sk- too.
const keyLike = key => !key.startsWith('sk-') ||
  key.slice(3).split(/[-_]/).some(part => part.length >= 12 && /\d/.test(part))

// Words, identifiers, UUIDs, git object ids and paths are not credentials.
function secretLike(value) {
  if (value.length < 16 || !/[A-Za-z]/.test(value) || (value.match(/\d+/g) || []).length < 2) return false
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return false
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) return false
  // A leading dot or slash, or a file extension after a slash, is a path.
  const slash = value.indexOf('/')
  if (/^[./]/.test(value) || (slash >= 0 && /\.[a-z0-9]{1,8}$/i.test(value.slice(slash)))) return false
  if (/^[A-Za-z_]\w{0,39}(?:\.[A-Za-z_]\w{0,39})+$/.test(value)) return false
  if (/^-?\d+(?:\.\d+)?e[+-]?\d+$/i.test(value)) return false
  return !value.split(/[_.\/-]/).every(part => /^[A-Za-z]*\d{0,4}$/.test(part))
}

// token, secret and pwd glued to a word are some other name (PublicKeyToken).
// An escaped \n or \t before them in serialized text is not a word.
const generic = /^(?:token|secret|pwd)$/i
const glued = (text, at) => /[A-Za-z]/.test(text.charAt(at - 1)) && text.charAt(at - 2) !== '\\'

// Literal markers keep the two passes off text that cannot match them.
const keyMarks = ['sk-', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_', 'glpat-', 'AIza', 'AKIA', 'ASIA', '_live_', 'xox', 'eyJ']
const nameMark = /key|secret|token|passw|pwd|钥|密码|令牌|口令/i

function maskInline(text) {
  if (keyMarks.some(mark => text.includes(mark))) {
    text = text.replace(bareKey, (all, lead, key, at, whole) => {
      if (!keyLike(key)) return all
      // \t, \n or \r inside a Windows path is a separator, not an escape.
      if (lead.length === 2 && /[A-Za-z]:\\[^\s"'<>|]*$/.test(whole.slice(Math.max(0, at - 260), at))) return all
      // Locale chunks such as sk-SK.1a2b.js are file names.
      if (key.startsWith('sk-') && /^(?:\.[\w-]+)*\.(?:js|css|map)\b/.test(whole.slice(at + all.length))) return all
      return lead + hidden
    })
  }
  if (!nameMark.test(text)) return text
  return text
    .replace(namedValue, (all, name, sep, value, at, whole) => {
      if (generic.test(name) && glued(whole, at)) return all
      if (sep === ':' && whole.charAt(at - 1) === ':') return all // an ARN segment
      // An unquoted camel-case name before code punctuation is an identifier.
      if (!/["'`]\s*$/.test(sep) && /^[ \t]*[,;)}\]{=|&<>?]/.test(whole.slice(at + all.length)) &&
          (value.match(/[A-Z][a-z]{2,}|[a-z]{3,}/g) || []).join('').length >= value.length * 0.65) return all
      const core = value.replace(/\.+$/, '') // a sentence's full stop stays
      return secretLike(core) ? name + sep + hidden + value.slice(core.length) : all
    })
}

// A git remote listing needs its own lines, which serialized JSON hides.
const remoteListing = text => text.includes('(fetch)') || text.includes('(push)')

// Tool results of threads started after this release. Structured results are
// read as JSON even without an authentication header in them.
function protectStrict(text, inline) {
  if (!sensitiveWord.test(text) && !(inline && remoteListing(text))) return text
  const clean = value => protect(value, true, true, inline)
  const whole = maskHeaderJson(text, clean, true)
  if (whole !== undefined) return whole
  let result = '', end = 0
  for (const block of jsonBlocks(text)) {
    if (block.start < end) continue
    const record = text.slice(block.start, block.stop)
    const masked = maskHeaderJson(record, clean, true)
    if (masked === undefined) continue
    result += text.slice(end, block.start) + masked
    end = block.stop
  }
  let out = result + text.slice(end)
  out = out.replace(/^.*[\]}][ \t]*,?[ \t]*\r?$/gm, line => {
    if (!sensitiveWord.test(line) && !(inline && remoteListing(line))) return line
    // A log prefix can come before the record on the same line.
    const end = line.replace(/[ \t]*,?[ \t]*\r?$/, '').length
    for (let at = 0, tries = 0; at < end && tries < 4; at++) {
      if (line[at] !== '{' && line[at] !== '[') continue
      tries++
      const body = line.slice(at, end)
      const masked = maskHeaderJson(body, clean, true)
      if (masked !== undefined) return masked === body ? line : line.slice(0, at) + masked + line.slice(end)
    }
    return line
  })
  return /authorization/i.test(out) ? maskHeaderLines(out, true) : out
}

// Remove the header name too. Keep markers on their original record, even
// when the record already has a field named like the redaction label.
function maskHeaderFields(record) {
  const keys = Object.keys(record)
  const sensitive = key => headerKey.test(key) && record[key] !== null && typeof record[key] !== 'boolean'
  if (!keys.some(sensitive)) return record

  const cleaned = Object.create(null)
  let index = 0
  for (const key of keys) {
    const value = record[key]
    if (!sensitive(key)) {
      cleaned[key] = value
      continue
    }
    const masked = maskValue(typeof value === 'string' ? value : JSON.stringify(value))
    if (masked === hidden) continue
    let label
    do {
      index++
      label = hidden + index
    } while (Object.prototype.hasOwnProperty.call(record, label))
    cleaned[label] = masked
  }
  return cleaned
}

// Magpie's engine has neither JSON.rawJSON nor the reviver's source text, so
// number literals cross the round trip as tagged strings. This keeps long IDs
// and decimal amounts verbatim.
const numberTag = '\u0000pirten-number:'
const jsonToken = /"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
const taggedNumber = /"\\u0000pirten-number:([-+.\deE]+)"/g

// Only a complete JSON result can be handled separately from surrounding log lines.
function maskHeaderJson(text, cleanString = maskHeaders, strict = false) {
  if (!/^\s*[\[{"]/.test(text)) return
  let changed = false
  try {
    JSON.parse(text) // Tagging numbers must never turn invalid text into JSON.
    const tagged = text.replace(jsonToken, token => token[0] === '"' ? token : JSON.stringify(numberTag + token))
    const result = JSON.parse(tagged, (key, value) => {
      if (strict && value && typeof value === 'object' && key && (key + '=0').search(assignment) === 0) {
        if (maskLeaves(value)) changed = true
        return value
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const masked = maskHeaderFields(value)
        if (masked !== value) changed = true
        return masked
      }
      // A number under a credential key is a credential too.
      if (strict && typeof value === 'string' && value.startsWith(numberTag) && key &&
          (key + '=0').search(assignment) === 0) {
        changed = true
        return hidden
      }
      if (typeof value !== 'string' || value.startsWith(numberTag) || headerKey.test(key)) return value
      // Compacting JSON must not hide a sibling credential from the assignment rule below.
      if (key && (key + '=' + value).search(assignment) === 0) {
        const masked = maskAssignment(value, '', value)
        if (masked !== value) {
          changed = true
          return masked
        }
      }
      const masked = cleanString(value)
      if (masked !== value) changed = true
      return masked
    })
    return changed ? JSON.stringify(result).replace(taggedNumber, '$1') : text
  } catch (error) {
    // Too deeply nested to walk: leave it for the line rules, do not rescan inside.
    if (strict && error instanceof RangeError) return text
    /* A partial result stays in the multiline header scan. */
  }
}

export function protect(text, maskSecrets, strict, inline) {
  if (typeof text !== 'string' || !text) return text
  if (text.includes('pirten_ref:')) text = text.replace(copiedReference, '[已移除历史引用]')
  if (!maskSecrets) return text
  let out = text.includes('PRIVATE KEY') ? text.replace(privateKey, maskValue) : text
  // Before reading JSON, so an indented document keeps its lines.
  if (inline) out = maskInline(out)
  out = strict ? protectStrict(out, inline) : maskHeaders(out)
  // Keep the closing bracket of a one-line member such as "token": "x"},
  out = out.replace(assignment, strict ? maskMember : maskAssignment)
  if (out.includes('@')) out = out.replace(sshTarget, '$1' + hidden)
  if (out.includes('(fetch)') || out.includes('(push)')) {
    out = out.replace(remote, (_, prefix, url, suffix) => prefix + maskValue(url) + suffix)
  }
  return inline ? maskInline(out) : out
}

// The same literal may appear in a later assertion without the header name.
// Native masking may already have replaced the first copy, so hiding the
// complete script is safer than trying to reconstruct a value from a marker.
function protectCommand(text, inline) {
  if (headerAssignment.test(text) || headerSetter.test(text)) return maskValue(text)
  return protect(text, true, false, inline)
}

// Operate on decoded command strings, not on the serialized argument envelope.
function protectArguments(text, jsonRequired, inline) {
  if (typeof text !== 'string' || !text) return text
  const parsed = maskHeaderJson(text, value => protectCommand(value, inline))
  if (parsed !== undefined) return parsed
  const next = protectCommand(text, inline)
  if (!jsonRequired || next === text) return next
  return JSON.stringify({ redacted: maskValue(text) })
}

const isText = part => part && (part.type === 'input_text' || part.type === 'text' || part.type === 'output_text')

function metadata(value) {
  if (typeof value !== 'string') return value || {}
  try { return JSON.parse(value) || {} } catch { return {} }
}

function childRequest(body, ctx) {
  if (ctx.kind === 'collab_spawn') return true
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[a-f0-9]{4}-[a-f0-9]{12}$/i
  for (const raw of [body.client_metadata, body.metadata]) {
    const client = metadata(raw)
    const turn = metadata(client['x-codex-turn-metadata'])
    const thread = turn.thread_id || client.thread_id
    const session = turn.session_id || client.session_id || ctx.session
    if (uuid.test(thread) && uuid.test(session) && thread !== session) return true
  }
  return false
}

// Codex puts the assignment and the result notification in user-role items.
// Redact the decoded result, keeping the notification envelope and agent ID.
function delegatedText(text, child, secrets, strict, inline) {
  if (typeof text !== 'string') return text
  if (strict && secrets && text.includes('<subagent_notification>')) {
    const open = '<subagent_notification>', close = '</subagent_notification>'
    let result = '', end = 0
    for (let start = text.indexOf(open); start >= 0; start = text.indexOf(open, end)) {
      const stop = text.indexOf(close, start + open.length)
      if (stop < 0) break
      result += protect(text.slice(end, start), true, true, inline) + open +
        protect(text.slice(start + open.length, stop), true, true, inline) + close
      end = stop + close.length
    }
    if (end) return result + protect(text.slice(end), true, true, inline)
  }
  const notice = /^(\s*<subagent_notification>\s*)([\s\S]*?)(\s*<\/subagent_notification>\s*)$/.exec(text)
  if (notice) {
    const clean = value => protect(value, secrets)
    const result = secrets ? maskHeaderJson(notice[2], clean) : undefined
    return notice[1] + (result ?? clean(notice[2])) + notice[3]
  }
  if (!child) return text
  if (strict) return protect(text, secrets, true, inline)
  const structured = secrets ? maskHeaderJson(text, value => protect(value, true)) : undefined
  return structured ?? protect(text, secrets)
}

// Use the latest Codex environment, never a guessed workspace or a directory
// from a tool transcript. Commands may contain JSON-escaped Windows paths.
function workingDirectoryPattern(input) {
  if (!Array.isArray(input)) return
  for (let i = input.length - 1; i >= 0; i--) {
    const item = input[i]
    if (item?.role !== 'user') continue
    const parts = Array.isArray(item.content) ? item.content : [item.content]
    for (const part of parts) {
      const text = typeof part === 'string' ? part : part?.text
      if (typeof text !== 'string' || !text.trimStart().startsWith('<environment_context>')) continue
      const cwd = /<cwd>([^<\r\n]+)<\/cwd>/.exec(text)?.[1]?.trim()
      if (!cwd || cwd.length > 1024 || !cwd.match(nativeMarker)) return
      if (!/^(?:[a-z]:[\\/]|\/|\{\{LOCAL_ROOT_)/i.test(cwd)) return
      const paths = [cwd, JSON.stringify(cwd).slice(1, -1), cwd.replace(/\\/g, '/')]
      const variants = paths.map(p => p.replace(/[.*+?^$()|{}[\]\\]/g, '\\$&'))
      return new RegExp('(^|[\\s"\'=:(>「])(?:' + variants.join('|') +
        ')(?=$|[\\\\/\\s"\'<)」,;])', 'g')
    }
  }
}

// Masking precedes onProvider. Magpie inspects the resulting body again,
// including nested tool definitions. Leave protocol references and sealed
// data intact. No access to original values or changes to the reply stream.
const opaqueField = /^(?:encrypted_content|signature|thoughtSignature|thought_signature|reasoning_opaque|image_url|file_data|audio|id|ids|model|role|type|namespace|server_label|server_name|prompt_cache_key|continuation_token)$|_(?:id|ids)$/

function protectMagpieValues(body) {
  const cwd = workingDirectoryPattern(body.input)
  const pending = [body]
  let changed = 0
  while (pending.length) {
    const object = pending.pop()
    for (const key of Object.keys(object)) {
      const value = object[key]
      if (value && typeof value === 'object') {
        pending.push(value)
        continue
      }
      if (typeof value !== 'string' || opaqueField.test(key)) continue
      let clean = value
      // The existing non-reversible label is safe inside serialized strings.
      // Replacing spans directly preserves JSON escaping and numeric literals.
      if (value.includes('{{')) {
        if (cwd) clean = clean.replace(cwd, '$1.')
        clean = clean.replace(nativeMarker, hidden)
      }
      if (/public-ip-/i.test(clean)) clean = clean.replace(ipAlias, '$1' + hidden)
      if (clean !== value) {
        object[key] = clean
        changed++
      }
    }
  }
  return changed
}

// Threads started before this release keep the earlier rewriting, so history
// already sent for them does not change under the new defaults.
const earlierDefaultsBefore = Date.UTC(2026, 11, 30, 17)
// Inline keys and subagent deliveries are masked in threads started after this.
// Set it to the release time and never move it earlier.
const inlineRulesFrom = Date.UTC(2026, 11, 31, 7, 30)

// Codex thread ids are UUIDv7. A subagent request names its root conversation
// in prompt_cache_key and in the session header, so it follows that thread.
function threadIds(body, ctx) {
  return [body?.prompt_cache_key, ctx.session]
    .filter(id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-/i.test(id))
}

const startedAt = id => parseInt(id.replace(/-/g, '').slice(0, 12), 16)

// Bun's onRequest runs before this sandbox. Strip local annotations before
// routing, keeping them only for the lifetime of this request and its retries.
function visitImages(input, visit) {
  for (const item of input) {
    const parts = item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output'
      ? item.output : item?.content
    if (!Array.isArray(parts)) continue
    for (let i = 0; i < parts.length; i++) {
      if (parts[i]?.type === 'input_image') visit(parts[i], parts, i)
    }
  }
}

export function onRequest(body, ctx) {
  if (ctx.protocol !== 'responses' || ctx.options?.imagesAsPaths !== true || !Array.isArray(body?.input)) return
  let paths
  visitImages(body.input, part => {
    if (typeof part.pirtenLocalImage !== 'string') return
    paths ??= new Map()
    paths.set(part.image_url, part.pirtenLocalImage)
    delete part.pirtenLocalImage
  })
  if (!paths) return
  ctx.state.imagePaths = paths
  return body
}

export function onProvider(body, ctx) {
  const options = ctx.options || {}
  // "pirten_guard" is this plugin's own app-server client (idle review).
  if (ctx.protocol !== 'responses' || (ctx.agent !== 'codex' && ctx.agent !== 'pirten_guard' && !(ctx.agent === 'belay' && options.belay === true))) return
  const known = threadIds(body, ctx)
  const thread = known[0]
  const earlier = !!thread && startedAt(thread) < earlierDefaultsBefore
  // Every known id must be recent: a child never switches before its parent.
  const inline = !!thread && known.every(id => startedAt(id) >= inlineRulesFrom)
  // Tool results originate here and are cleaned before they are first sent, the
  // same way every time. Model output is returned as received unless asked.
  const maskTools = options.protectTools !== false
  // New keys: earlier settings pages stored protectReplies without being asked.
  const maskCalls = earlier ? maskTools : options.rewriteToolCalls === true
  const maskReplies = earlier ? (options.protectReplies ?? maskTools) : options.rewriteReplies === true
  const maskSubagents = options.protectSubagents ?? maskTools
  const magpie = options.protectMagpie === true
  const handoff = options.enabled !== false
  const cleanHistory = maskTools || maskCalls || maskReplies || maskSubagents || handoff
  const paths = options.imagesAsPaths === true && ctx.state?.imagePaths
  if (!cleanHistory && !magpie && !paths) return
  const ids = Array.isArray(options.providers) ? options.providers : [options.provider ?? 'pirten']
  const id = ctx.provider && ctx.provider.id
  if (!id || !ids.includes(id) || !body || typeof body !== 'object') return
  if (Array.isArray(options.xingchiProviders) && options.xingchiProviders.includes(id)) return
  if (/^https?:\/\/(?:api\.)?xingchiapi\.com(?:[:/]|$)/i.test(ctx.provider.origin || '')) return
  const input = Array.isArray(body.input) ? body.input : []
  let converted = false
  if (paths) visitImages(input, (part, parts, index) => {
    const text = paths.get(part.image_url)
    if (text) {
      parts[index] = {type: 'input_text', text}
      converted = true
    }
  })
  const child = (maskSubagents || handoff) && childRequest(body, ctx)
  const changed = { results: 0, calls: 0, replies: 0, delegated: 0 }
  // Handoff still removes copied references from results and delegated text.
  const filters = {
    results: text => protect(text, maskTools, !earlier, inline),
    calls: (text, field) => protectArguments(text, field === 'arguments', inline),
    replies: text => protect(text, true, false, inline),
    delegated: text => delegatedText(text, child, maskSubagents, !earlier, inline),
    // Delegated in both directions, so no child check.
    agent: text => protect(text, maskSubagents, true, inline)
  }
  const clean = (holder, field, kind) => {
    const next = filters[kind](holder[field], field)
    if (next === holder[field]) return
    holder[field] = next
    changed[kind === 'agent' ? 'delegated' : kind]++
  }
  const cleanText = (item, field, kind) => {
    const value = item[field]
    if (typeof value === 'string') clean(item, field, kind)
    else if (Array.isArray(value)) {
      for (const part of value) if (isText(part)) clean(part, 'text', kind)
    }
  }
  for (const item of cleanHistory ? input : []) {
    if (!item) continue
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      if (maskTools || handoff) cleanText(item, 'output', 'results')
    } else if (inline && item.type === 'agent_message') {
      // Codex multi_agent_v2 delivers tasks and results this way. Sealed parts
      // are not text parts and stay as they are.
      if (maskSubagents || handoff) cleanText(item, 'content', 'agent')
    } else if (item.role === 'user') {
      if (maskSubagents || handoff) cleanText(item, 'content', 'delegated')
    } else if (maskCalls && item.type === 'custom_tool_call') {
      clean(item, 'input', 'calls')
    } else if (maskCalls && item.type === 'function_call') {
      clean(item, 'arguments', 'calls')
    } else if (maskReplies && item.role === 'assistant') {
      cleanText(item, 'content', 'replies')
    }
  }
  const { results, calls, replies, delegated } = changed
  const fields = magpie ? protectMagpieValues(body) : 0
  if (!results && !calls && !replies && !delegated && !fields) return converted ? body : undefined
  // Counts only. This is how a live run can be confirmed without test requests.
  const session = thread ? thread.slice(0, 8) : '-'
  const counts = `results=${results} calls=${calls} replies=${replies} delegated=${delegated}`
  console.info?.('[pirten-privacy]', session, magpie ? counts + ' magpie=' + fields : counts)
  return body
}
