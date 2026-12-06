import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import {
  FACE,
  checkSpareAvailability,
  interpretBoardWrite,
  interpretReadback,
  interpretSpareWrite,
  moveDuration,
  projectBoards,
} from '../src/domain/boards.mjs'

const site = JSON.parse(await readFile(new URL('../data/site.json', import.meta.url), 'utf8'))

test('旧牌写入回包只构成串口确认，可读位不等于视点可读', () => {
  const reply = { ok: true, boot: 1, sequence: 2, values: [21, FACE.west, 0, 625] }
  const interpreted = interpretBoardWrite(reply, { direction: 'west', message: 21 })
  assert.equal(interpreted.serialAccepted, true)
  assert.equal(interpreted.readableBit, false)
  assert.equal(interpreted.writeRef, 625)
})

test('readback 必须在期望视点看到同一写入号才算可读', () => {
  const expected = { direction: 'east', message: 17, writeRef: 624, viewPoints: site.viewPoints.east }
  const good = interpretReadback(
    { ok: true, values: [17, FACE.east, 2, 624] }, expected)
  assert.equal(good.readable, true)
  const wrongView = interpretReadback(
    { ok: true, values: [17, FACE.east, 3, 624] }, expected)
  assert.equal(wrongView.readable, false)
  const staleWrite = interpretReadback(
    { ok: true, values: [17, FACE.east, 2, 600] }, expected)
  assert.equal(staleWrite.readable, true)
  assert.equal(staleWrite.writeRefMatches, false)
})

test('备用屏移动期间拒绝新用途，定向完成后才受理', () => {
  const events = [
    { type: 'spare-move', at: 50, fromOrientation: FACE.west, toOrientation: FACE.east, endAt: 65 },
  ]
  const moving = projectBoards(events, site.viewPoints)
  assert.equal(checkSpareAvailability(moving, 55, 'east', 'verify-path').available, false)
  assert.equal(checkSpareAvailability(moving, 70, 'east', 'verify-path').available, true)
  const occupied = projectBoards([
    ...events,
    { type: 'spare-role', at: 66, role: 'verify-path', direction: 'east' },
  ], site.viewPoints)
  const rejection = checkSpareAvailability(occupied, 80, 'west', 'hold-advisory')
  assert.equal(rejection.available, false)
})

test('备用屏移动时间只能落在场地给定区间', () => {
  assert.equal(moveDuration(site), 11)
  assert.equal(moveDuration(site, 21), 21)
  assert.throws(() => moveDuration(site, 30), /11–21/)
})

test('备用屏朝向面的消息与请求一致时才确认面可读', () => {
  const reply = { ok: true, boot: 1, sequence: 1, values: [22, 21, FACE.west, 626] }
  const west = interpretSpareWrite(reply, { direction: 'west', message: 21 })
  assert.equal(west.faceReadable, true)
  const east = interpretSpareWrite(reply, { direction: 'east', message: 22 })
  // 屏体朝向西时，东面消息即使寄存器里存在也不在可视面。
  assert.equal(east.faceReadable, false)
})
