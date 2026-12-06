import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { startDevice } from '../bench/device.mjs'
import { DutyService } from '../src/core/duty-service.mjs'
import { DeviceGateway } from '../src/runtime/gateway.mjs'
import { FACE } from '../src/domain/boards.mjs'
import { shiftToTick } from '../src/core/clock.mjs'

const site = JSON.parse(await readFile(new URL('../data/site.json', import.meta.url), 'utf8'))

async function startAll() {
  const servers = new Map()
  const endpoints = {}
  for (const device of site.devices) {
    const server = await startDevice(device, 0)
    servers.set(device.id, server)
    endpoints[device.id] = { port: server.address().port }
  }
  return { servers, endpoints }
}

async function stopAll(servers) {
  for (const server of servers.values()) {
    server.close()
    await once(server, 'close')
  }
}

test('网关对真实台架完成“注入涨水→判定关闭→退水→写入→读回确认”整轮', async () => {
  const { servers, endpoints } = await startAll()
  const gateway = new DeviceGateway({ site, service: new DutyService(site), endpoints })
  try {
    await gateway.connect()
    const service = gateway.service

    // 模拟降雨：向两个探头注入涨水读数（标定号各自保留）。
    await gateway.injectObservation('ultra', { at: 30, tick: shiftToTick(30, 65523), values: [39, 47, 1, 1] })
    await gateway.injectObservation('float', { at: 40, tick: shiftToTick(40, 65528), values: [46, 51, 2, 2] })
    const flooded = service.evaluate('car-west', 'car', 42)
    assert.equal(flooded.decision, 'closed')

    // 泵动作只登记，不改变判定。
    service.recordPumpAction({ at: 43, state: 'on' })
    assert.equal(service.evaluate('car-west', 'car', 44).decision, 'closed')

    // 模拟退水：float 先降，ultra 经一次重启后以新 boot 回报。
    await gateway.injectObservation('float', { at: 74, tick: 66, values: [32, 34, 2, 2] })
    await gateway.restart('ultra')
    await gateway.injectObservation('ultra', { at: 76, tick: 12, values: [32, 36, 1, 2] })
    const drained = service.evaluate('car-east', 'car', 80)
    assert.equal(drained.decision, 'open')

    // 发布东口提示并取得屏前可读确认。
    service.recordAdvisoryRequest({ id: 'east-car', at: 80, routeId: 'car-east', expiry: 100, message: 17 })
    const written = await gateway.writeLegacy({ at: 80, requestId: 'east-car' })
    assert.equal(written.outcome, 'issued')
    assert.equal(service.commitmentStatus(80)[0].state, 'serial-only')
    // 让 readback 台架显示对应写入号（现场视点设备独立回报）。
    const issuedRef = written.event.writeRef
    await gateway.client('readback').observe(shiftToTick(82, 2), [17, FACE.east, 2, issuedRef])
    const confirmed = await gateway.fetchReadback({ at: 82 })
    assert.equal(confirmed.matched, true)
    assert.equal(service.commitmentStatus(82)[0].state, 'readable')
  } finally {
    await gateway.close()
    await stopAll(servers)
  }
})

test('局部断线期间旧屏不可写，备用屏可在定向后维持另一侧提示', async () => {
  const { servers, endpoints } = await startAll()
  const gateway = new DeviceGateway({ site, service: new DutyService(site), endpoints })
  try {
    await gateway.connect()
    const service = gateway.service
    // 注入退水证据让西口开放。
    await gateway.injectObservation('ultra', { at: 70, tick: shiftToTick(70, 65523), values: [32, 36, 1, 2] })
    await gateway.injectObservation('float', { at: 74, tick: 66, values: [32, 34, 2, 2] })
    service.recordAdvisoryRequest({ id: 'west-car', at: 78, routeId: 'car-west', expiry: 110, message: 21 })

    // 断开旧牌：服务端先停服再销毁既有连接，写入应失败而不是假装成功。
    const boardServer = servers.get('board')
    boardServer.dropConnections()
    boardServer.close()
    await gateway.client('board').waitForState('closed')
    await assert.rejects(() => gateway.writeLegacy({ at: 79, requestId: 'west-car' }), /台架连接断开|连接已关闭|ECONNREFUSED/)

    // 备用屏先移动定向（西向），移动期间不能承担用途。
    const move = service.moveSpare({ at: 79, toOrientation: 'west', durationSeconds: 15 })
    assert.equal(service.assignSpareRole({ at: 82, role: 'hold-advisory', direction: 'west' }).type, 'spare-role-rejected')
    assert.equal(service.confirmSpareOrientation({ at: 94, orientation: 'west' }).accepted, true)
    const role = service.assignSpareRole({ at: 95, role: 'hold-advisory', direction: 'west' })
    assert.equal(role.type, 'spare-role')
    const spare = await gateway.writeSpare({ at: 96, requestId: 'west-car', orientation: 'west' })
    assert.equal(spare.outcome, 'issued')

    // 旧牌在同端口重启：客户端自动重连，boot 由台架重新计数。
    const rebooted = await startDevice(site.devices.find(d => d.id === 'board'), endpoints.board.port)
    servers.set('board', rebooted)
    await gateway.client('board').waitForConnected()
    const state = gateway.connectionState().find(item => item.device === 'board')
    assert.equal(state.connected, true)
    assert.equal(move.endAt, 94)
  } finally {
    await gateway.close()
    await stopAll(servers)
  }
})

test('同设备重连不复位序号，重启才推进 boot', async () => {
  const { servers, endpoints } = await startAll()
  const gateway = new DeviceGateway({ site, service: new DutyService(site), endpoints })
  try {
    await gateway.connect()
    const first = await gateway.pollProbe('float', { at: 10 })
    assert.equal(first.accepted, true)
    // 只关台架进程并断开既有连接，客户端按退避自动重连；设备重开后序号不复位。
    const floatServer = servers.get('float')
    floatServer.dropConnections()
    floatServer.close()
    await gateway.client('float').waitForState('closed')
    const restarted = await startDevice(site.devices.find(d => d.id === 'float'), endpoints.float.port)
    servers.set('float', restarted)
    await gateway.client('float').waitForConnected()
    const before = gateway.client('float').lastBoot
    const reply = await gateway.restart('float')
    assert.equal(reply.boot, (before ?? 1) + 1)
    assert.equal(reply.sequence, 0)
  } finally {
    await gateway.close()
    await stopAll(servers)
  }
})
