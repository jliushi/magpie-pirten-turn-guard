// The official app-server proxy relays bytes to Codex's local control socket.
// Its transport is WebSocket, unlike the JSON lines of app-server --stdio.
// Magpie's bundled Bun has no WebSocket client for a pair of process pipes.
import { createHash, randomBytes } from 'node:crypto'

const maxBytes = 32 * 1024 * 1024

function clientFrame(opcode, data) {
  // Control messages and the local RPC requests we send fit in 16 bits.
  if (data.length > 65535) throw new Error('app-server-frame')
  const start = data.length < 126 ? 2 : 4
  const buffer = Buffer.alloc(start + 4 + data.length)
  buffer[0] = 0x80 | opcode
  buffer[1] = 0x80 | (start === 2 ? data.length : 126)
  if (start === 4) buffer.writeUInt16BE(data.length, 2)
  const mask = randomBytes(4)
  mask.copy(buffer, start)
  for (let i = 0; i < data.length; i++) buffer[start + 4 + i] = data[i] ^ mask[i % 4]
  return buffer
}

export function controlChannel(child, receive, fail) {
  const key = randomBytes(16).toString('base64')
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  const pending = [], parts = []
  let opened = false, bytes = Buffer.alloc(0), size = 0
  function invalid() { throw new Error('app-server-frame') }
  function upgrade() {
    const end = bytes.indexOf('\r\n\r\n')
    if (end < 0 && bytes.length < 8192) return false
    if (end < 0 || end > 8192) invalid()
    const header = bytes.subarray(0, end).toString('ascii')
    if (!/^HTTP\/1\.1 101\b/.test(header) || !/^upgrade:\s*websocket\s*$/im.test(header) ||
        /^sec-websocket-accept:\s*(\S+)/im.exec(header)?.[1] !== accept) invalid()
    bytes = bytes.subarray(end + 4)
    opened = true
    for (const frame of pending.splice(0)) child.stdin.write(frame)
    return true
  }
  function frame() {
    const opcode = bytes[0] & 15, final = Boolean(bytes[0] & 128)
    if (bytes[0] & 112 || bytes[1] & 128) invalid()
    let length = bytes[1]
    const start = length < 126 ? 2 : length === 126 ? 4 : 10
    if (bytes.length < start) return false
    if (start === 4) length = bytes.readUInt16BE(2)
    if (start === 10) length = Number(bytes.readBigUInt64BE(2))
    if (length > maxBytes || (opcode >= 8 && (!final || length > 125))) invalid()
    if (bytes.length < start + length) return false
    const data = bytes.subarray(start, start + length)
    bytes = bytes.subarray(start + length)
    if (opcode === 9) child.stdin.write(clientFrame(10, data))
    else if (opcode === 8) throw new Error('app-server-closed')
    else if (opcode !== 10) {
      if (opcode !== (parts.length ? 0 : 1) || size + length > maxBytes) invalid()
      parts.push(data)
      size += length
      if (final) {
        receive(Buffer.concat(parts, size).toString('utf8'))
        size = 0
        parts.length = 0
      }
    }
    return true
  }
  child.stdout.on('data', data => {
    try {
      bytes = bytes.length ? Buffer.concat([bytes, data]) : data
      if (!opened && !upgrade()) return
      while (bytes.length >= 2 && frame()) { /* drain complete frames */ }
    } catch (error) {
      fail(error)
      child.stdin.end()
    }
  })
  child.stdin.write('GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + key + '\r\n\r\n')
  return {
    send(message) {
      const frame = clientFrame(1, Buffer.from(JSON.stringify(message)))
      if (!opened) pending.push(frame)
      else child.stdin.write(frame)
    },
    close() {
      if (!child.stdin.writableEnded) child.stdin.end(opened ? clientFrame(8, Buffer.alloc(0)) : undefined)
    }
  }
}
