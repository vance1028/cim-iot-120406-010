import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { evaluateRoute, levelToDepth, intersectBands } from '../src/domain/clearance.mjs'

const site = JSON.parse(await readFile(new URL('../data/site.json', import.meta.url), 'utf8'))

function repository(overrides = {}) {
  return {
    observationsByDevice: new Map(),
    surveys: overrides.surveys ?? [],
    forecasts: overrides.forecasts ?? [],
    barriers: overrides.barriers ?? [],
    boots: overrides.boots ?? new Map(),
    listObservations(device) { return this.observationsByDevice.get(device) ?? [] },
    listSurveys() { return this.surveys },
    listForecasts() { return this.forecasts },
    listBarriers() { return this.barriers },
    bootAt(device) { return this.boots.get(device) ?? 1 },
  }
}

function probe(device, values, referenceAt, boot = 1, sequence = 1) {
  return { device, values, referenceAt, receivedAt: referenceAt + 1, boot, sequence, channel: 'water' }
}

test('液位区间经标定后再与路面高程交叉相减', () => {
  // 标定 1 的偏移为 [-2, 2]，液位 42–48 折算为 40–50；
  // low 格高程 30–35，水深 = 40-35 至 50-30 = 5–20。
  const level = [42 + -2, 48 + 2]
  assert.deepEqual(levelToDepth(level, site.surface.low), [5, 20])
  assert.deepEqual(intersectBands([0, 10], [5, 20]), [5, 10])
  assert.equal(intersectBands([0, 4], [5, 20]), null)
})

test('车行路线取整段包络并叠加水脊，超限时关闭', () => {
  const repo = repository()
  // ultra 覆盖 e、low，标定 1：液位 32–35 → 30–37
  repo.observationsByDevice.set('ultra', [probe('ultra', [32, 35, 1, 1], 29)])
  // float 覆盖 w、low、turn，标定 2：液位 46–51 → 42–52
  repo.observationsByDevice.set('float', [probe('float', [46, 51, 2, 2], 39)])
  const result = evaluateRoute(site, repo, 'car-west', 'car', 40)
  assert.equal(result.decision, 'closed')
  // low 水深交集上界 5、turn 上界 -1，段包络取 5 后加水脊 2，另受 turn 侧
  // 路面区间交叉相减影响，最终段上界 9；关键超限段在 w→low。
  const lowTurn = result.segments.find(segment => segment.from === 'low' && segment.to === 'turn')
  assert.equal(lowTurn.band[1], 9)
  // w 格仅由浮尺覆盖，水深上界 7；w→low 段 = max(14,5)+水脊7 = 14，超限值 12。
  const westLow = result.segments.find(segment => segment.from === 'w' && segment.to === 'low')
  assert.equal(westLow.band[1], 14)
  assert.ok(result.reasons.some(reason => reason.includes('超过')))
})

test('污泥覆盖的低位探头只给下界，上界开放导致无法担保通行', () => {
  const repo = repository()
  repo.observationsByDevice.set('ultra', [probe('ultra', [39, 47, 1, 1], 29)])
  repo.observationsByDevice.set('float', [probe('float', [32, 34, 2, 2], 74)])
  const clean = evaluateRoute(site, repo, 'car-east', 'car', 80)
  assert.equal(clean.decision, 'open')
  const muddy = evaluateRoute(site, repo, 'car-east', 'car', 80, { sludge: new Set(['ultra']), swing: new Set() })
  assert.equal(muddy.decision, 'closed')
  assert.ok(muddy.reasons.some(reason => reason.includes('上界开放')))
})

test('强流中的浮尺不能归因到单格，失去它后证据不足', () => {
  const repo = repository()
  repo.observationsByDevice.set('ultra', [probe('ultra', [32, 35, 1, 1], 29)])
  repo.observationsByDevice.set('float', [probe('float', [32, 34, 2, 2], 74)])
  const result = evaluateRoute(site, repo, 'car-east', 'car', 80, { sludge: new Set(), swing: new Set(['float']) })
  assert.equal(result.decision, 'closed')
  assert.ok(result.segments.some(segment => segment.reasons.some(reason => reason.includes('没有可归因'))))
})

test('人工测线只证明走过的格子，且超过保鲜期后不再收紧上界', () => {
  const repo = repository({
    surveys: [
      { at: 26, walked: ['e', 'ledge'], maxDepthCm: 2 },
      { at: 77, walked: ['ledge', 'w'], maxDepthCm: 3 },
    ],
  })
  // 30 秒时 e→ledge 有人工上界 2cm；无探头的步行格不按车型证据规则关闭。
  const partial = evaluateRoute(site, repo, 'walk', 'walker', 30)
  assert.equal(partial.decision, 'open')
  assert.equal(partial.segments[0].band[1], 2)
  // 80 秒时两份测线都在保鲜期内，整段侧道开放且上界被人工测线收紧。
  const fresh = evaluateRoute(site, repo, 'walk', 'walker', 80)
  assert.equal(fresh.decision, 'open')
  assert.ok(fresh.segments.every(segment => Number.isFinite(segment.band[1])))
  // 87 秒时第一份测线过期（61 秒差），对应分段重新失去担保。
  const stale = evaluateRoute(site, repo, 'walk', 'walker', 87)
  assert.equal(stale.decision, 'closed')
  assert.ok(stale.segments.some(segment => segment.reasons.some(reason => reason.includes('保鲜期'))))
})

test('临时隔离直接关闭对应分段', () => {
  const repo = repository({
    barriers: [{ at: 10, until: null, segments: [['low', 'turn']], reason: '排水作业' }],
  })
  repo.observationsByDevice.set('ultra', [probe('ultra', [32, 35, 1, 1], 29)])
  repo.observationsByDevice.set('float', [probe('float', [32, 34, 2, 2], 74)])
  const result = evaluateRoute(site, repo, 'car-east', 'car', 80)
  assert.ok(result.segments.some(segment => segment.reasons.includes('该段处于临时隔离期')))
  assert.equal(result.decision, 'closed')
})

test('重启后的新 boot 才有效，旧 boot 样本不能担保当前水位', () => {
  const repo = repository({ boots: new Map([['ultra', 2]]) })
  repo.observationsByDevice.set('ultra', [
    probe('ultra', [32, 35, 1, 1], 29, 1, 1),
    probe('ultra', [32, 36, 1, 2], 70, 2, 2),
  ])
  const result = evaluateRoute(site, repo, 'car-east', 'car', 80)
  const used = result.evidence.filter(item => item.device === 'ultra')
  assert.equal(used.length, 1)
  assert.equal(used[0].boot ?? null, null) // 证据快照不冗余 boot；样本来自 boot 2 的唯一入选记录
  assert.equal(used[0].at, 70)
})
