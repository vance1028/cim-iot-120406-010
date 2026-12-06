import { EventEmitter } from 'node:events'
import { connect } from 'node:net'
import {
  FRAME_SIZE,
  decodeLegacyReply,
  encodeLegacyRequest,
} from './framing.mjs'

// 单设备 TCP 客户端：旧款走 20 字节帧，新款走 JSON 行。
// 连接关闭不会让设备侧序号复位，客户端只维护自己的请求流水号与最近一次 boot。
export function createDeviceClient({ wire, port, host = '127.0.0.1', reconnectDelayMs = 20, maxReconnectAttempts = 50 } = {}) {
  if (wire !== 'legacy' && wire !== 'modern') throw new Error('未知接线类型')
  let socket = null
  let nextId = 1
  let stopped = false
  let reconnectAttempts = 0
  let reconnectTimer = null
  let pending = Buffer.alloc(0)
  let lineText = ''
  const waiters = new Map()
  const emitter = new EventEmitter()
  const client = {
    ...emitter,
    wire,
    port,
    connected: false,
    lastBoot: null,
    onState(listener) {
      emitter.on('state', listener)
      return () => emitter.off('state', listener)
    },
    // 等待下一次连接成功；超过重连上限时抛错，避免测试永久挂起。
    waitForConnected() {
      if (client.connected) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          emitter.off('state', onState)
          reject(new Error('等待台架重连超时'))
        }, 5000)
        const onState = state => {
          if (state !== 'connected') return
          clearTimeout(timer)
          emitter.off('state', onState)
          resolve()
        }
        emitter.on('state', onState)
      })
    },
    // 等待客户端进入某个状态（如 closed），用于断线演练。
    waitForState(target, timeoutMs = 3000) {
      const stateNow = () => target === 'connected' ? client.connected
        : target === 'closed' ? !client.connected : false
      if (stateNow()) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          emitter.off('state', onState)
          reject(new Error(`等待状态 ${target} 超时`))
        }, timeoutMs)
        const onState = state => {
          if (state !== target) return
          clearTimeout(timer)
          emitter.off('state', onState)
          resolve()
        }
        emitter.on('state', onState)
      })
    },
    async connect() {
      if (socket && client.connected) return
      socket = connect({ host, port })
      // 常驻 error 监听：首个 error 由 connect 的 once 消费，
      // 后续连接失败（如对端未重启）交给它，避免 unhandled error 与悬挂 promise。
      socket.on('error', () => {})
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })
      client.connected = true
      reconnectAttempts = 0
      emitter.emit('state', 'connected')
      socket.on('close', handleClose)
      socket.on('data', handleData)
    },
    request(operation, payload = {}) {
      const id = nextId++
      const body = { id, operation, ...payload }
      return new Promise((resolve, reject) => {
        waiters.set(id, { resolve, reject, enqueued: body })
        send(body).catch(error => {
          waiters.delete(id)
          reject(error)
        })
      })
    },
    read() {
      return client.request('read')
    },
    write(tick, values) {
      return client.request('write', { tick, values })
    },
    observe(tick, values) {
      return client.request('observe', { tick, values })
    },
    restart() {
      return client.request('restart')
    },
    async close() {
      stopped = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      const old = socket
      socket = null
      client.connected = false
      if (old) old.destroy()
      for (const waiter of waiters.values()) waiter.reject(new Error('连接已关闭'))
      waiters.clear()
    },
  }

  async function send(body) {
    if (!client.connected) await client.connect()
    if (wire === 'legacy') {
      socket.write(encodeLegacyRequest(body))
      return
    }
    socket.write(JSON.stringify(body) + '\n')
  }

  function handleData(chunk) {
    if (wire === 'legacy') {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= FRAME_SIZE) {
        const reply = decodeLegacyReply(pending.subarray(0, FRAME_SIZE))
        pending = pending.subarray(FRAME_SIZE)
        if (reply) settle(reply.id, reply)
      }
      return
    }
    lineText += chunk.toString('utf8')
    let newline
    while ((newline = lineText.indexOf('\n')) !== -1) {
      const line = lineText.slice(0, newline)
      lineText = lineText.slice(newline + 1)
      if (!line.trim()) continue
      try {
        const reply = JSON.parse(line)
        if (typeof reply.boot === 'number') client.lastBoot = reply.boot
        settle(reply.id, reply)
      } catch (error) {
        const waiter = waiters.values().next().value
        if (waiter) waiter.reject(error)
      }
    }
  }

  function settle(id, reply) {
    const waiter = waiters.get(id)
    if (!waiter) return
    waiters.delete(id)
    if (typeof reply.boot === 'number') client.lastBoot = reply.boot
    waiter.resolve(reply)
  }

  function handleClose() {
    client.connected = false
    emitter.emit('state', 'closed')
    for (const waiter of waiters.values()) waiter.reject(new Error('台架连接断开'))
    waiters.clear()
    socket = null
    pending = Buffer.alloc(0)
    lineText = ''
    if (stopped) return
    if (reconnectAttempts >= maxReconnectAttempts) {
      emitter.emit('state', 'reconnect-failed')
      return
    }
    // 台架允许独立重启，按固定节奏重连；设备侧序号与 boot 不因重连复位。
    reconnectAttempts += 1
    reconnectTimer = setTimeout(() => {
      if (stopped) return
      client.connect().catch(() => handleClose())
    }, reconnectDelayMs)
  }

  return client
}
