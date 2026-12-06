import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { DutyService } from '../src/core/duty-service.mjs'
import { FACE } from '../src/domain/boards.mjs'

const site = JSON.parse(await readFile(new URL('../data/site.json', import.meta.url), 'utf8'))
const shift = JSON.parse(await readFile(new URL('../data/shift.json', import.meta.url), 'utf8'))

function freshService() {
  const service = new DutyService(site)
  service.loadShift(shift)
  return service
}

const reply = (values, extra = {}) => ({ ok: true, boot: 1, sequence: 1, values, ...extra })

test('交班观测全部入库，relay 回放按设备 boot 序号去重', () => {
  const service = freshService()
  const observations = service.store.list('observation')
  assert.equal(observations.length, shift.observations.length - 1)
  assert.ok(observations.every(row => !row.relay))
  // 泵动作与预报都单独留痕，且泵事件不进入水位证据仓库方法。
  assert.equal(service.store.list('pump-action').length, site.pump.length)
  assert.equal(service.store.list('forecast').length, site.shiftForecasts.length)
})

test('同一组观测下：涨水期西口关闭、退水并重启后东口重新开放', () => {
  const service = freshService()
  const flooded = service.evaluate('car-west', 'car', 40)
  assert.equal(flooded.decision, 'closed')
  assert.ok(flooded.reasons.some(reason => reason.includes('超过')))
  // t70 ultra 重启（boot 2）、t74 float 退水后，car-east 全段在限值内。
  const drained = service.evaluate('car-east', 'car', 80)
  assert.equal(drained.decision, 'open')
  assert.ok(drained.band[1] <= site.maximumDepth.car)
})

test('串口确认与屏前可读确认分开，readback 匹配写入号后才生效', () => {
  const service = freshService()
  const written = service.recordLegacyWrite({
    at: 80,
    requestId: 'new-direction',
    reply: reply([23, FACE.east, 0, 627], { boot: 2, sequence: 1 }),
  })
  assert.equal(written.outcome, 'issued')
  let status = service.commitmentStatus(80).find(item => item.requestId === 'new-direction')
  assert.equal(status.state, 'serial-only')
  // 视点不对的 readback 不能确认可读。
  const wrong = service.recordReadback({ at: 82, reply: reply([23, FACE.east, 3, 627]) })
  assert.equal(wrong.matched, false)
  const confirmed = service.recordReadback({ at: 83, reply: reply([23, FACE.east, 2, 627]) })
  assert.equal(confirmed.matched, true)
  status = service.commitmentStatus(83).find(item => item.requestId === 'new-direction')
  assert.equal(status.state, 'readable')
  assert.equal(status.firstReadAt, 83)
})

test('提示有效期必须覆盖车辆走到掉头台的时间，不足时自动延长并留痕', () => {
  const service = freshService()
  // west-car 请求 expiry=83；t40 时西口涨水关闭，先 withhold 并给出有限通行选项。
  const blocked = service.recordLegacyWrite({
    at: 40, requestId: 'west-car', reply: reply([21, FACE.west, 0, 625]),
  })
  assert.equal(blocked.outcome, 'withheld')
  assert.ok(blocked.limitedOption)
  // 退水后在 t80 重新发布；car-east travelSeconds=48，要求覆盖到 128。
  const issued = service.recordLegacyWrite({
    at: 80, requestId: 'east-car', reply: reply([17, FACE.east, 0, 628], { boot: 2, sequence: 2 }),
  })
  assert.equal(issued.event.requiredThrough, 128)
  assert.equal(issued.event.obligationGap, true)
})

test('新提示可读后旧提示按方向标记 superseded，并保留司机可达位置', () => {
  const service = freshService()
  service.recordLegacyWrite({ at: 80, requestId: 'east-car', reply: reply([17, FACE.east, 0, 628], { boot: 2, sequence: 2 }) })
  service.recordReadback({ at: 82, reply: reply([17, FACE.east, 2, 628]) })
  service.recordLegacyWrite({ at: 84, requestId: 'new-direction', reply: reply([23, FACE.east, 0, 629], { boot: 2, sequence: 3 }) })
  service.recordReadback({ at: 85, reply: reply([23, FACE.east, 2, 629]) })
  const old = service.commitmentStatus(90).find(item => item.requestId === 'east-car')
  assert.equal(old.state, 'superseded')
  const supersede = service.store.list('advisory-superseded').at(-1)
  assert.equal(supersede.requestId, 'east-car')
  assert.ok(typeof supersede.driverReach === 'number')
})

test('备用屏移动期间拒绝用途，定向确认后可承担，换用途必须重新移动', () => {
  const service = freshService()
  service.moveSpare({ at: 50, toOrientation: 'east', durationSeconds: 15 })
  assert.equal(service.assignSpareRole({ at: 55, role: 'verify-path', direction: 'east' }).type, 'spare-role-rejected')
  // 移动结束但未做屏前定向确认，用途仍被拒绝。
  assert.equal(service.assignSpareRole({ at: 66, role: 'verify-path', direction: 'east' }).type, 'spare-role-rejected')
  const confirmation = service.confirmSpareOrientation({ at: 67, orientation: 'east' })
  assert.equal(confirmation.accepted, true)
  const accepted = service.assignSpareRole({ at: 68, role: 'verify-path', direction: 'east' })
  assert.equal(accepted.type, 'spare-role')
  const switched = service.assignSpareRole({ at: 70, role: 'hold-advisory', direction: 'west' })
  assert.equal(switched.type, 'spare-role-rejected')
})

test('与进路无关的独立人行段可在车行关闭时先行发布', () => {
  const service = freshService()
  assert.equal(service.evaluate('car-west', 'car', 40).decision, 'closed')
  const walkIssued = service.recordSpareWrite({
    at: 40,
    requestId: 'walk',
    reply: reply([22, 22, FACE.east, 700], { boot: 1, sequence: 1 }),
  })
  assert.equal(walkIssued.outcome, 'issued')
  const basis = service.basisOf('walk')
  assert.ok(basis.basis.evaluation.segments.every(segment => !segment.blocked))
})

test('试查只缩窄一处水深仍不能通行时，给出有限通行选项并记录降级', () => {
  const service = freshService()
  // t40 涨水期先发布失败。
  const first = service.recordLegacyWrite({
    at: 40, requestId: 'west-car', reply: reply([21, FACE.west, 0, 625]),
  })
  assert.equal(first.outcome, 'withheld')
  const recheck = service.recheck('car-west', 'car', 60)
  assert.equal(recheck.current.decision, 'closed')
  assert.ok(recheck.limitedOption.kind === 'pedestrian-only' || recheck.limitedOption.kind === 'turn-to-platform')
})

test('新路线可录入高程误差与允许车型，并参与判定', () => {
  const service = freshService()
  service.registerRoute({
    id: 'ledge-emergency',
    segments: [['e', 'ledge', 12], ['ledge', 'turn', 20]],
    elevationError: 2,
    allowedModes: ['walker'],
    turnPoint: 'turn',
  })
  const result = service.evaluate('ledge-emergency', 'walker', 80)
  assert.ok(result.segments.length === 2)
  // 高程误差被放宽：surface 区间两侧各外扩 2cm，证据上界相应变化。
  assert.throws(() => service.evaluate('ledge-emergency', 'car', 80), /不允许车型/)
  assert.throws(() => service.registerRoute({
    id: 'bad', segments: [['e', 'ghost', 1]], elevationError: 1,
  }), /路面高程/)
})

test('查询保留依据、复核变化分段和未完成现场动作', () => {
  const service = freshService()
  // 无隔离时发布后处于 serial-only，openActions 必须提示等待屏前读回。
  service.recordLegacyWrite({
    at: 80, requestId: 'new-direction',
    reply: reply([23, FACE.east, 0, 627], { boot: 2 }),
  })
  let actions = service.openActions(82)
  assert.ok(actions.some(action => action.kind === 'awaiting-readback' && action.requestId === 'new-direction'))
  const basis = service.basisOf('new-direction')
  assert.ok(basis.basis.evaluation.band)
  const recheck = service.recheck('car-east', 'car', 82)
  assert.ok(Array.isArray(recheck.changedSegments))
  // 再加临时隔离：现场动作里要能查到仍在生效的隔离段。
  service.recordBarrier({ at: 83, until: 95, segments: [['low', 'turn']], reason: '排水作业' })
  actions = service.openActions(84)
  assert.ok(actions.some(action => action.kind === 'barrier-active' && action.reason === '排水作业'))
})
