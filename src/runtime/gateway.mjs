import { createDeviceClient } from '../protocol/device-client.mjs'
import { shiftToTick } from '../core/clock.mjs'

// 台架网关：把值守服务的命令翻译成真实 TCP 读写，并把回包登记回事件流。
// 只连接本地回环台架，不接任何道路设备。
export class DeviceGateway {
  constructor({ site, service, endpoints }) {
    this.site = site
    this.service = service
    this.endpoints = endpoints // { ultra: {port}, float: {...}, board, readback, 'spare-board' }
    this.clients = new Map()
    this.deviceIndex = new Map(site.devices.map(device => [device.id, device]))
  }

  async connect() {
    for (const [id, endpoint] of Object.entries(this.endpoints)) {
      const device = this.deviceIndex.get(id)
      if (!device) throw new Error(`设备表中没有 ${id}`)
      const client = createDeviceClient({ wire: device.wire, port: endpoint.port })
      await client.connect()
      this.clients.set(id, client)
    }
  }

  client(id) {
    const client = this.clients.get(id)
    if (!client) throw new Error(`设备 ${id} 未连接`)
    return client
  }

  // 从探头台架拉取当前寄存器并按观测入库；tick 结合设备时钟误差保留原值。
  async pollProbe(id, { at, referenceAt = at } = {}) {
    const client = this.client(id)
    const device = this.deviceIndex.get(id)
    const reply = await client.read()
    if (!reply.ok) throw new Error(`${id} 读取被拒`)
    return this.service.recordObservation({
      device: id,
      sequence: reply.sequence,
      boot: reply.boot,
      tick: reply.tick,
      referenceAt,
      receivedAt: at,
      channel: device.channel,
      values: reply.values,
    })
  }

  async injectObservation(id, { at, tick, values }) {
    const client = this.client(id)
    const reply = await client.observe(tick, values)
    if (!reply.ok) throw new Error(`${id} 注入被拒`)
    return this.service.recordObservation({
      device: id,
      sequence: reply.sequence,
      boot: reply.boot,
      tick: reply.tick,
      referenceAt: at,
      receivedAt: at,
      channel: this.deviceIndex.get(id).channel,
      values: reply.values,
    })
  }

  // 旧牌写入：回包只是串口确认，随后必须用 readback 取得屏前可读确认。
  async writeLegacy({ at, requestId }) {
    const request = this.service.requireRequest(requestId)
    const device = this.deviceIndex.get('board')
    const tick = shiftToTick(at, device.clockOffset)
    const orientation = request.routeId.includes('west') ? 2 : 1
    const reply = await this.client('board').write(tick, [request.message, orientation, 0, 0])
    return this.service.recordLegacyWrite({ at, requestId, reply })
  }

  async writeSpare({ at, requestId, orientation }) {
    const request = this.service.requireRequest(requestId)
    const device = this.deviceIndex.get('spare-board')
    const tick = shiftToTick(at, device.clockOffset)
    const face = orientation === 'west' ? 2 : 1
    // 备用屏寄存器双面内容：非朝向面保留现有内容，朝向面写新消息。
    const current = await this.client('spare-board').read()
    const [east, west] = current.values
    const values = face === 1
      ? [request.message, west, face, 0]
      : [east, request.message, face, 0]
    const reply = await this.client('spare-board').write(tick, values)
    return this.service.recordSpareWrite({ at, requestId, reply })
  }

  async fetchReadback({ at }) {
    const reply = await this.client('readback').read()
    if (!reply.ok) throw new Error('readback 读取被拒')
    return this.service.recordReadback({ at, reply })
  }

  async restart(id) {
    const reply = await this.client(id).restart()
    return { device: id, boot: reply.boot, sequence: reply.sequence, values: reply.values }
  }

  connectionState() {
    return [...this.clients.entries()].map(([id, client]) => ({
      device: id,
      connected: client.connected,
      lastBoot: client.lastBoot,
    }))
  }

  async close() {
    await Promise.all([...this.clients.values()].map(client => client.close()))
  }
}
