// 领域层：把探头读数、人工测线、路面高程、水脊和临时隔离折算成
// 一整段路线“可以见证的水深范围”，再给出通行判定。
// 全部为纯函数：时间统一用班始后的秒数，长度单位厘米。

export function minOf(values) {
  return values.reduce((best, value) => (best === null || value < best ? value : best), null)
}

export function maxOf(values) {
  return values.reduce((best, value) => (best === null || value > best ? value : best), null)
}

// 区间取交集；上界允许 Infinity。无交集返回 null。
export function intersectBands(a, b) {
  const lo = Math.max(a[0], b[0])
  const up = Math.min(a[1], b[1])
  if (lo > up) return null
  return [lo, up]
}

// 把若干区间合成最宽包络（证据只能各自缩窄区间时用交集，这里用于汇总异源线索）。
export function envelope(bands) {
  const finite = bands.flat().filter(Number.isFinite)
  return [minOf(finite) ?? 0, bands.some(band => !Number.isFinite(band[1])) ? Infinity : maxOf(finite)]
}

function calibratedLevel(observation, calibrations) {
  const [rawLo, rawHi, point, calId] = observation.values
  const calibration = calibrations[String(calId)]
  const [offLo, offHi] = calibration?.offset ?? [0, 0]
  return { level: [rawLo + offLo, rawHi + offHi], point, calId }
}

// 液位区间（相对固定基准）换算成某一格的水深区间。
// 水深 = 液位 - 路面高程；高程本身也是区间，因此上下界交叉相减。
export function levelToDepth(levelBand, surfaceBand) {
  return [levelBand[0] - surfaceBand[1], levelBand[1] - surfaceBand[0]]
}

// 构造某一时刻的证据仓库视图。repository 由值守服务提供：
// listObservations(device)、listSurveys()、listForecasts()、listBarriers()、
// bootAt(device, at)，以及现场标记的污泥探头集合和强流浮尺集合。
export function areaDepthTable(site, repository, at, { sludge = new Set(), swing = new Set() } = {}) {
  const table = new Map()
  const evidence = []

  const ensure = area => {
    if (!table.has(area)) table.set(area, { bands: [], lowerOnly: [], sources: [], notes: [] })
    return table.get(area)
  }

  for (const [pointId, point] of Object.entries(site.points)) {
    const device = point.device
    const currentBoot = repository.bootAt(device, at)
    for (const observation of repository.listObservations(device)) {
      if (observation.referenceAt > at) continue
      // 重启前的样本不能担保当前水位；仓库未登记 boot 时按观测自带 boot 处理。
      if (currentBoot !== null && observation.boot !== currentBoot) continue
      const { level, calId } = calibratedLevel(observation, site.calibrations)
      const covered = point.area
      const base = { point: Number(pointId), device, calId, at: observation.referenceAt, relay: observation.relay ?? null }
      if (sludge.has(device)) {
        // 污泥覆盖低位探头：读数可能偏低，只能给出下界，上界不再可信。
        for (const area of covered) {
          const cell = ensure(area)
          const lower = levelToDepth(level, site.surface[area])[0]
          cell.lowerOnly.push(lower)
          cell.sources.push({ ...base, area, kind: 'sludge-lower-bound', bound: lower })
        }
        evidence.push({ ...base, kind: 'sludge', level, covered })
        continue
      }
      if (swing.has(device)) {
        // 强流中浮尺晃到邻近两格：只能证明覆盖格并集的水位，不能归因到单格。
        evidence.push({ ...base, kind: 'swing-unattributable', level, covered })
        for (const area of covered) ensure(area).notes.push(`浮尺强流摆动，${device} 读数不能归因于本格`)
        continue
      }
      for (const area of covered) {
        const band = levelToDepth(level, site.surface[area])
        const cell = ensure(area)
        cell.bands.push(band)
        cell.sources.push({ ...base, area, kind: 'probe', band })
      }
      evidence.push({ ...base, kind: 'probe', level, covered })
    }
  }

  // 人工测线：只证明走过的格子在该时刻的上界，且有保鲜期。
  const ttl = site.surveyTtlSeconds ?? 60
  for (const survey of repository.listSurveys()) {
    if (survey.at > at) continue
    const stale = at - survey.at > ttl
    if (stale) {
      // 超过保鲜期的人工测线只留背景，不再收紧任何格子的上界。
      evidence.push({ kind: 'manual', at: survey.at, walked: survey.walked, maxDepthCm: survey.maxDepthCm, stale: true })
      for (const area of survey.walked) ensure(area).notes.push(`人工测线已超过保鲜期 ${ttl} 秒，仅作背景`)
      continue
    }
    for (const area of survey.walked) {
      const cell = ensure(area)
      cell.bands.push([-Infinity, survey.maxDepthCm])
      cell.sources.push({ kind: 'manual', area, at: survey.at, maxDepthCm: survey.maxDepthCm, stale: false })
    }
    evidence.push({ kind: 'manual', at: survey.at, walked: survey.walked, maxDepthCm: survey.maxDepthCm, stale: false })
  }

  // 汇总成每格的水深区间。证据来自不同采样时刻：区间重叠时取交集收紧，
  // 不重叠说明水位随时间变化，取保守包络并标注证据时间跨度，而不是误报矛盾。
  const areas = new Map()
  for (const [area, cell] of table.entries()) {
    let lo = -Infinity
    let up = Infinity
    let spread = false
    const evidenceTimes = cell.sources.map(source => source.at).filter(Number.isFinite)
    for (const band of cell.bands) {
      const merged = intersectBands([lo, up], band)
      if (merged === null) {
        // 仅当两条证据标称同一采样时刻却不相交，才是真正的硬矛盾。
        spread = true
        lo = Math.min(lo, band[0])
        up = Math.max(up, band[1])
      } else {
        [lo, up] = merged
      }
    }
    if (spread) {
      const span = evidenceTimes.length ? `${minOf(evidenceTimes)}–${maxOf(evidenceTimes)}` : '未知'
      cell.notes.push(`证据跨采样时刻（${span} 秒），区间不重叠，按保守包络处理`)
    }
    if (cell.lowerOnly.length) lo = Math.max(lo, maxOf(cell.lowerOnly))
    const unproven = cell.bands.length === 0 && cell.lowerOnly.length === 0
    areas.set(area, {
      depth: unproven ? [-Infinity, Infinity] : [lo, up],
      sources: cell.sources,
      notes: cell.notes,
      unproven,
      evidenceSpan: evidenceTimes.length ? [minOf(evidenceTimes), maxOf(evidenceTimes)] : null,
    })
  }
  return { areas, evidence }
}

function activeBarrier(repository, at, from, to) {
  return repository.listBarriers().some(barrier =>
    barrier.at <= at &&
    (barrier.until === null || barrier.until > at) &&
    barrier.segments.some(([a, b]) => (a === from && b === to) || (a === to && b === from)))
}

export function evaluateRoute(site, repository, routeId, mode, at, flags = {}) {
  const segments = site.routes[routeId]
  if (!segments) throw new Error(`路线 ${routeId} 不在场地表中`)
  const { areas: areaTable, evidence } = areaDepthTable(site, repository, at, flags)
  const ridgeMap = new Map(site.waterRidges.map(([a, b, cm]) => [`${a}|${b}`, cm]))
  const limit = site.maximumDepth[mode]
  const resultSegments = []
  let routeLo = Infinity
  let routeUp = -Infinity
  let travelSeconds = 0
  const reasons = []

  for (const [from, to, seconds] of segments) {
    travelSeconds += seconds
    const a = areaTable.get(from)
    const b = areaTable.get(to)
    const segReasons = []
    const notes = []
    // 车型通行必须有可归因的当前水位证据；步行格可由人工测线单独担保。
    if (mode === 'car') {
      if (!a || a.unproven) segReasons.push(`格 ${from} 没有可归因的当前水位证据`)
      if (!b || b.unproven) segReasons.push(`格 ${to} 没有可归因的当前水位证据`)
    }
    for (const cell of [a, b]) {
      if (cell) for (const note of cell.notes) notes.push(note)
    }
    const lo = Math.min(a?.depth[0] ?? Infinity, b?.depth[0] ?? Infinity)
    let up = Math.max(a?.depth[1] ?? -Infinity, b?.depth[1] ?? -Infinity)
    const ridge = ridgeMap.get(`${from}|${to}`) ?? ridgeMap.get(`${to}|${from}`) ?? 0
    if (Number.isFinite(up)) up += ridge
    const band = [
      Number.isFinite(lo) ? lo : -Infinity,
      Number.isFinite(up) ? up : Infinity,
    ]
    routeLo = Math.min(routeLo, band[0])
    routeUp = Math.max(routeUp, band[1])
    if (activeBarrier(repository, at, from, to)) segReasons.push('该段处于临时隔离期')
    if (!Number.isFinite(band[1])) {
      segReasons.push(a && a.notes.some(note => note.includes('保鲜期')) ||
        b && b.notes.some(note => note.includes('保鲜期'))
        ? '人工测线已过保鲜期，当前没有有效水深证据'
        : '水深上界开放（污泥或证据不足），无法保证不超限')
    }
    else if (band[1] > limit) segReasons.push(`水深上界 ${band[1]}cm 超过 ${mode} 限值 ${limit}cm`)
    resultSegments.push({ from, to, seconds, band, ridge, blocked: segReasons.length > 0, reasons: segReasons, notes })
    reasons.push(...segReasons.map(reason => `${from}→${to}：${reason}`))
  }

  // 承诺窗口内的降雨预报只用于提示“未来可能涨水”，不缩窄当前判定。
  const forecasts = repository.listForecasts().filter(forecast =>
    forecast.issuedAt <= at && forecast.through >= at &&
    forecast.areas.some(area => segments.some(([from, to]) => from === area || to === area)))

  const blocked = resultSegments.some(segment => segment.blocked)
  return {
    routeId,
    mode,
    at,
    travelSeconds,
    limit,
    segments: resultSegments,
    band: [routeLo === Infinity ? -Infinity : routeLo, routeUp],
    decision: blocked ? 'closed' : 'open',
    reasons,
    areaTable,
    evidence,
    forecasts,
  }
}

// 试查后仍无法保证完整通行时，给出更合适的有限通行选项，并说明依据。
// current 是本轮车行判定，priorEvaluation 是上一轮同路线判定，可缺省。
export function limitedOption(site, repository, routeId, at, flags, current, priorEvaluation = null) {
  const walk = evaluateRoute(site, repository, site.walkRouteId ?? 'walk', 'walker', at, flags)
  const carAreas = new Set((site.routes[routeId] ?? []).flatMap(([from, to]) => [from, to]))
  const walkCovers = walk.segments.filter(segment =>
    carAreas.has(segment.from) || carAreas.has(segment.to))
  const narrowedThisRound = Boolean(priorEvaluation) &&
    current.band[1] < priorEvaluation.band[1] &&
    current.decision === 'closed'
  const option = {
    kind: walk.decision === 'open' && walkCovers.length > 0 ? 'pedestrian-only' : 'turn-to-platform',
    walkRouteOpen: walk.decision === 'open',
    walkBand: walk.band,
    coveringWalkSegments: walkCovers.map(segment => `${segment.from}→${segment.to}`),
    narrowedThisRound,
    explanation: walk.decision === 'open'
      ? '车行证据不足或超限，但抬高侧道在当前证据下开放，降为仅人行并保留车辆掉头指引。'
      : '人行侧道也未取得完整证据，有限通行只允许车辆行至掉头台安全停靠。',
  }
  return option
}
