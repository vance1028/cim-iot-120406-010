import assert from 'node:assert/strict'
import { test } from 'node:test'
import { shiftToTick, tickMatchesShift, tickToShift } from '../src/core/clock.mjs'
import { EventStore } from '../src/core/event-store.mjs'

const ultraClock = { clockOffset: 65523, clockErrorSeconds: 2 }

test('班始秒与 16 位回绕 tick 双向换算', () => {
  assert.equal(shiftToTick(0, 65523), 65523)
  assert.equal(shiftToTick(16, 65523), 3)
  assert.equal(tickToShift(3, 16, 65523), 16)
  // 设备重启后 tick 归零重计：boot 2 中班始 70 秒采到 tick 11，
  // 同一 boot 内以 70 为锚点只能还原到该 boot 的相对秒 24；跨 boot 的绝对班始秒
  // 不能仅凭 tick 反推，必须结合 boot 号与 referenceAt 分别登记（协议已要求分开保存）。
  assert.equal(tickToShift(11, 70, 65523), 24)
  assert.equal(tickToShift(shiftToTick(70000, 65523), 70000, 65523), 70000)
})

test('时钟误差容忍按设备表秒数判断', () => {
  assert.equal(tickMatchesShift(ultraClock, shiftToTick(29, 65523), 29), true)
  assert.equal(tickMatchesShift(ultraClock, shiftToTick(29, 65523) + 2, 29), true)
  assert.equal(tickMatchesShift(ultraClock, shiftToTick(29, 65523) + 3, 29), false)
})

test('同一设备 boot 序号的 relay 回放只入库一次', () => {
  const store = new EventStore()
  const row = { device: 'board', boot: 1, sequence: 1, referenceAt: 8, values: [17, 1, 0, 624] }
  assert.equal(store.ingestObservation(row).accepted, true)
  const replay = store.ingestObservation({ ...row, referenceAt: 8, receivedAt: 88, relay: 'standby' })
  assert.equal(replay.duplicate, true)
  assert.equal(store.list('observation').length, 1)
  // 不同设备相同序号互不影响。
  assert.equal(store.ingestObservation({ ...row, device: 'readback', sequence: 1 }).accepted, true)
})

test('bootAt 取该时刻已登记的最新 boot', () => {
  const store = new EventStore()
  store.ingestObservation({ device: 'ultra', boot: 1, sequence: 1, referenceAt: 29, values: [1] })
  store.ingestObservation({ device: 'ultra', boot: 2, sequence: 1, referenceAt: 70, values: [1] })
  assert.equal(store.bootAt('ultra', 60), 1)
  assert.equal(store.bootAt('ultra', 70), 2)
  assert.equal(store.bootAt('float', 70), null)
})
