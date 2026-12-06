import { EventStore } from './event-store.mjs'
import { evaluateRoute, limitedOption } from '../domain/clearance.mjs'
import {
  FACE,
  ORIENTATION_NAME,
  checkSpareAvailability,
  interpretBoardWrite,
  interpretReadback,
  interpretSpareWrite,
  moveDuration,
  projectBoards,
} from '../domain/boards.mjs'

// 值守服务：证据入库、路线判定、提示发布与查询都经过这里。
// 不直接接触 TCP；台架适配层把回包翻译成 record* 命令。
export class DutyService {
  constructor(site, store = new EventStore()) {
    this.site = site
    this.store = store
    this.routes = new Map() // 班组录入的新路线与高程误差
  }

  // ---------- 证据仓库接口（供 clearance.mjs 调用） ----------
  listObservations(device) { return this.store.listObservations(device) }
  bootAt(device, at) { return this.store.bootAt(device, at) }
  listSurveys() { return this.store.list('survey') }
  listForecasts() { return this.store.list('forecast') }
  listBarriers() { return this.store.list('barrier') }

  effectiveSite() {
    if (this.routes.size === 0) return this.site
    const site = {
      ...this.site,
      routes: { ...this.site.routes },
      surface: { ...this.site.surface },
    }
    for (const route of this.routes.values()) {
      site.routes[route.id] = route.segments
      for (const area of route.areas) {
        const [lo, up] = this.site.surface[area]
        site.surface[area] = [lo - route.elevationError, up + route.elevationError]
      }
    }
    return site
  }

  flagsAt(at) {
    const sludge = new Set()
    const swing = new Set()
    for (const event of this.store.list('sensor-flag')) {
      if (event.at > at) continue
      const target = event.kind === 'sludge' ? sludge : swing
      if (event.on) target.add(event.device)
      else target.delete(event.device)
    }
    return { sludge, swing }
  }

  // ---------- 证据录入 ----------
  recordObservation(row) {
    return this.store.ingestObservation(row)
  }

  recordSurvey({ at, walked, maxDepthCm, note = null }) {
    return this.store.append('survey', { at, walked, maxDepthCm, note })
  }

  recordForecast(forecast) {
    return this.store.append('forecast', { ...forecast })
  }

  recordPumpAction({ at, state }) {
    // 泵回报只证明动作，不进入水位证据。
    return this.store.append('pump-action', { at, state })
  }

  recordBarrier({ at, until = null, segments, reason }) {
    return this.store.append('barrier', { at, until, segments, reason })
  }

  setSensorFlag({ at, device, kind, on }) {
    if (!['sludge', 'swing'].includes(kind)) throw new Error('标记只能是 sludge 或 swing')
    return this.store.append('sensor-flag', { at, device, kind, on })
  }

  // 新路线录入：高程误差、允许车型、分段通行秒数与掉头点。
  registerRoute({ id, segments, elevationError = 0, allowedModes = ['car', 'walker'], turnPoint = null }) {
    if (this.site.routes[id] || this.routes.has(id)) throw new Error(`路线 ${id} 已存在`)
    const areas = new Set(segments.flatMap(([from, to]) => [from, to]))
    for (const area of areas) {
      if (!this.site.surface[area]) throw new Error(`格 ${area} 没有路面高程资料`)
    }
    const route = { id, segments, elevationError, allowedModes, areas: [...areas], turnPoint }
    this.routes.set(id, route)
    this.store.append('route-registered', { at: 0, ...route })
    return route
  }

  loadShift(shift) {
    const outcomes = { observations: [], requests: [] }
    for (const row of shift.observations ?? []) {
      outcomes.observations.push(this.recordObservation(row))
    }
    for (const survey of this.site.manualSpans ?? []) this.recordSurvey(survey)
    for (const forecast of this.site.shiftForecasts ?? []) this.recordForecast(forecast)
    for (const action of this.site.pump ?? []) this.recordPumpAction(action)
    for (const request of shift.requests ?? []) {
      outcomes.requests.push(this.recordAdvisoryRequest({
        id: request.id,
        at: request.at,
        routeId: request.route,
        expiry: request.expiry,
        message: request.message,
      }))
    }
    return outcomes
  }

  // ---------- 路线判定 ----------
  evaluate(routeId, mode, at, flags = this.flagsAt(at)) {
    const custom = this.routes.get(routeId)
    if (custom && !custom.allowedModes.includes(mode)) {
      const err = new Error(`路线 ${routeId} 不允许车型 ${mode}`)
      err.code = 'MODE_NOT_ALLOWED'
      throw err
    }
    return evaluateRoute(this.effectiveSite(), this, routeId, mode, at, flags)
  }

  recheck(routeId, mode, at) {
    const current = this.evaluate(routeId, mode, at)
    const prior = this.latestBasis(routeId)
    const changedSegments = []
    if (prior) {
      for (const segment of current.segments) {
        const old = prior.evaluation.segments.find(item => item.from === segment.from && item.to === segment.to)
        if (old && (old.band[0] !== segment.band[0] || old.band[1] !== segment.band[1] ||
          old.blocked !== segment.blocked)) {
          changedSegments.push({ from: segment.from, to: segment.to, before: old.band, after: segment.band })
        }
      }
    }
    let option = null
    if (current.decision === 'closed') {
      option = limitedOption(this.effectiveSite(), this, routeId, at, this.flagsAt(at), current, prior?.evaluation ?? null)
    }
    return { current, priorBasisAt: prior?.at ?? null, changedSegments, limitedOption: option }
  }

  latestBasis(routeId) {
    const found = this.store.list('advisory-issued')
      .filter(event => event.routeId === routeId)
      .sort((a, b) => b.at - a.at)
    return found[0]?.basis ?? null
  }

  // ---------- 提示请求与发布 ----------
  recordAdvisoryRequest({ id, at, routeId, expiry, message, mode = null }) {
    if (this.store.list('advisory-request').some(event => event.id === id)) {
      throw new Error(`提示请求 ${id} 编号重复`)
    }
    const route = this.effectiveSite().routes[routeId]
    if (!route) throw new Error(`路线 ${routeId} 不在场地表中`)
    const inferredMode = mode ?? (routeId.includes('walk') ? 'walker' : 'car')
    return this.store.append('advisory-request', { id, at, routeId, expiry, message, mode: inferredMode })
  }

  // 旧牌写入后的登记：回包只构成串口确认。
  recordLegacyWrite({ at, requestId, reply }) {
    const request = this.requireRequest(requestId)
    const direction = this.directionOf(request.routeId)
    const interpretation = interpretBoardWrite(reply, { direction, message: request.message })
    if (!interpretation.serialAccepted) {
      return { outcome: 'rejected', event: this.store.append('advisory-rejected', { at, requestId, board: 'legacy', reason: '台架拒绝写入' }) }
    }
    const event = this.store.append('board-write', {
      at,
      requestId,
      device: 'board',
      message: interpretation.message,
      orientation: interpretation.orientation,
      readableBit: interpretation.readableBit,
      writeRef: interpretation.writeRef,
      boot: interpretation.boot,
      sequence: interpretation.sequence,
    })
    return { outcome: 'accepted', interpretation, event, ...this.openCommitment({
      at, requestId, request, direction, board: 'legacy',
      writeRef: interpretation.writeRef, boot: interpretation.boot,
    }) }
  }

  recordSpareWrite({ at, requestId, reply }) {
    const request = this.requireRequest(requestId)
    const direction = this.directionOf(request.routeId)
    const interpretation = interpretSpareWrite(reply, { direction, message: request.message })
    if (!interpretation.serialAccepted) {
      return { outcome: 'rejected', event: this.store.append('advisory-rejected', { at, requestId, board: 'spare-board', reason: '台架拒绝写入' }) }
    }
    const event = this.store.append('spare-write', {
      at,
      requestId,
      device: 'spare-board',
      eastMessage: interpretation.eastMessage,
      westMessage: interpretation.westMessage,
      orientation: interpretation.orientation,
      writeRef: interpretation.writeRef,
      boot: interpretation.boot,
      sequence: interpretation.sequence,
      faceReadable: interpretation.faceReadable,
    })
    return { outcome: 'accepted', interpretation, event, ...this.openCommitment({
      at, requestId, request, direction, board: 'spare-board',
      writeRef: interpretation.writeRef, boot: interpretation.boot,
    }) }
  }

  openCommitment({ at, requestId, request, direction, board, writeRef, boot }) {
    const evaluation = this.evaluate(request.routeId, request.mode, at)
    if (evaluation.decision !== 'open') {
      const option = limitedOption(this.effectiveSite(), this, request.routeId, at, this.flagsAt(at), evaluation)
      const event = this.store.append('advisory-withheld', {
        at, requestId, board, reasons: evaluation.reasons, limitedOption: option,
      })
      return { outcome: 'withheld', event, evaluation, limitedOption: option }
    }
    const requiredThrough = Math.max(request.expiry, at + evaluation.travelSeconds)
    const event = this.store.append('advisory-issued', {
      at,
      requestId,
      routeId: request.routeId,
      mode: request.mode,
      direction,
      board,
      message: request.message,
      writeRef,
      boot,
      requiredThrough,
      requestedExpiry: request.expiry,
      obligationGap: request.expiry < at + evaluation.travelSeconds,
      basis: { at, evaluation: this.stripTable(evaluation) },
    })
    return { outcome: 'issued', event, evaluation }
  }

  // readback 是独立视点设备：只有它确认了写入号，提示才算屏前可读。
  recordReadback({ at, reply }) {
    const [seenMessage, seenOrientation, viewPoint, seenWriteRef] = reply.values
    const event = this.store.append('readback', {
      at,
      device: 'readback',
      seenMessage,
      seenOrientation,
      viewPoint,
      seenWriteRef,
      boot: reply.boot,
      sequence: reply.sequence,
    })
    const direction = seenOrientation === FACE.east ? 'east' : 'west'
    const superseded = new Set(
      this.store.list('advisory-superseded').map(item => item.requestId))
    // 找同方向、同内容、尚未被取代的最新承诺；写入号只在内容核对中比对。
    const commitment = this.store.list('advisory-issued')
      .filter(item => item.direction === direction &&
        item.message === seenMessage &&
        !superseded.has(item.requestId))
      .at(-1)
    if (!commitment) return { event, matched: false }
    const check = interpretReadback(reply, {
      direction,
      message: commitment.message,
      writeRef: commitment.writeRef,
      viewPoints: this.site.viewPoints[direction],
    })
    if (!check.readable) return { event, matched: false, reason: '视点或内容不匹配' }
    const alreadyRead = this.store.list('advisory-readable')
      .some(item => item.requestId === commitment.requestId)
    this.store.append('advisory-readable', {
      at,
      requestId: commitment.requestId,
      writeRef: seenWriteRef,
      committedWriteRef: commitment.writeRef,
      writeRefMatches: check.writeRefMatches,
      viewPoint,
      firstReadAt: alreadyRead ? this.store.list('advisory-readable')
        .filter(item => item.requestId === commitment.requestId).at(-1).firstReadAt : at,
    })
    this.supersedeOlder(at, commitment)
    return { event, matched: true, requestId: commitment.requestId }
  }

  supersedeOlder(at, active) {
    const superseded = new Set(
      this.store.list('advisory-superseded').map(item => item.requestId))
    for (const commitment of this.store.list('advisory-issued')) {
      if (commitment.requestId === active.requestId || commitment.direction !== active.direction) continue
      if (superseded.has(commitment.requestId)) continue
      const recheck = this.recheck(commitment.routeId, commitment.mode, at)
      this.store.append('advisory-superseded', {
        at,
        requestId: commitment.requestId,
        byRequest: active.requestId,
        changedSegments: recheck.changedSegments,
        driverReach: commitment.requiredThrough,
      })
    }
  }

  // 备用屏移动与用途：移动完成并定向确认前不能承担任何用途。
  moveSpare({ at, toOrientation, durationSeconds = null }) {
    const projected = projectBoards(this.store.list(), this.site.viewPoints)
    const seconds = moveDuration(this.site, durationSeconds)
    const fromOrientation = projected.spare.orientation
    const endAt = at + seconds
    return this.store.append('spare-move', {
      at, fromOrientation, toOrientation: FACE[toOrientation] ?? toOrientation, endAt,
    })
  }

  assignSpareRole({ at, role, direction }) {
    const projected = projectBoards(this.store.list(), this.site.viewPoints)
    const check = checkSpareAvailability(projected, at, direction, role)
    if (!check.available) {
      return this.store.append('spare-role-rejected', { at, role, direction, reason: check.reason })
    }
    // 移动结束后还需一次屏前定向确认；未确认时只挂起用途，不视为已承担。
    const orientationConfirmed = this.store.list('spare-oriented')
      .some(event => event.at <= at && event.orientation === (direction === 'west' ? FACE.west : FACE.east))
    if (!orientationConfirmed) {
      return this.store.append('spare-role-rejected', {
        at, role, direction, reason: '备用屏移动已结束但朝向未经屏前确认',
      })
    }
    return this.store.append('spare-role', { at, role, direction })
  }

  // 班组在屏前确认备用屏实际朝向；这是用途生效前的最后一道证据。
  confirmSpareOrientation({ at, orientation }) {
    const code = orientation === 'west' ? FACE.west : FACE.east
    const projected = projectBoards(this.store.list(), this.site.viewPoints)
    const { settled, move } = projected.spareAt(at)
    if (!settled) {
      return { accepted: false, reason: '备用屏仍在移动，不能确认定向' }
    }
    if (move && move.to !== code) {
      return { accepted: false, reason: '确认朝向与最近一次移动目标不一致' }
    }
    if (!move) {
      return { accepted: false, reason: '没有进行中的备用屏移动记录' }
    }
    this.store.append('spare-oriented', { at, orientation: code })
    return { accepted: true, orientation: code }
  }

  // 降为有限通行：必须说明降成什么、哪一段仍不能保证。
  downgrade({ at, requestId, newMessage }) {
    const superseded = new Set(
      this.store.list('advisory-superseded').map(item => item.requestId))
    const commitment = this.store.list('advisory-issued')
      .filter(item => item.requestId === requestId && !superseded.has(item.requestId)).at(-1)
    if (!commitment) throw new Error(`请求 ${requestId} 没有生效中的承诺`)
    const recheck = this.recheck(commitment.routeId, commitment.mode, at)
    return this.store.append('advisory-downgraded', {
      at,
      requestId,
      newMessage,
      limitedOption: recheck.limitedOption,
      changedSegments: recheck.changedSegments,
      reasons: recheck.current.reasons,
    })
  }

  // ---------- 查询 ----------
  commitmentStatus(at) {
    const projected = projectBoards(this.store.list(), this.site.viewPoints)
    const superseded = new Set(
      this.store.list('advisory-superseded').map(item => item.requestId))
    return this.store.list('advisory-issued').map(commitment => {
      const readable = projected.readableAt(at, commitment.direction, commitment.message, commitment.writeRef)
      const expired = at > commitment.requiredThrough
      return {
        requestId: commitment.requestId,
        routeId: commitment.routeId,
        direction: commitment.direction,
        board: commitment.board,
        message: commitment.message,
        state: superseded.has(commitment.requestId) ? 'superseded'
          : expired ? 'expired'
            : readable.readable ? 'readable' : 'serial-only',
        issuedAt: commitment.at,
        firstReadAt: readable.readAt ?? null,
        requiredThrough: commitment.requiredThrough,
        driverReach: commitment.requiredThrough,
        basisAt: commitment.basis.at,
      }
    })
  }

  basisOf(requestId) {
    const issued = this.store.list('advisory-issued').find(event => event.requestId === requestId)
    if (!issued) return null
    const readableEvents = this.store.list('advisory-readable').filter(event => event.requestId === requestId)
    const withheld = this.store.list('advisory-withheld').filter(event => event.requestId === requestId)
    return {
      requestId,
      basis: issued.basis,
      requiredThrough: issued.requiredThrough,
      obligationGap: issued.obligationGap,
      readEvidence: readableEvents,
      withheld,
    }
  }

  openActions(at) {
    const actions = []
    for (const barrier of this.listBarriers()) {
      if (barrier.at <= at && (barrier.until === null || barrier.until > at)) {
        actions.push({ kind: 'barrier-active', until: barrier.until, segments: barrier.segments, reason: barrier.reason })
      }
    }
    const projected = projectBoards(this.store.list(), this.site.viewPoints)
    const spare = projected.spareAt(at)
    if (!spare.settled) actions.push({ kind: 'spare-moving', move: spare.move, remaining: spare.remaining ?? null })
    for (const commitment of this.commitmentStatus(at)) {
      if (commitment.state === 'serial-only') {
        actions.push({ kind: 'awaiting-readback', requestId: commitment.requestId, direction: commitment.direction })
      }
    }
    for (const request of this.store.list('advisory-request')) {
      const issued = this.store.list('advisory-issued').some(event => event.requestId === request.id)
      const rejected = this.store.list('advisory-rejected').some(event => event.requestId === request.id)
      const withheld = this.store.list('advisory-withheld').some(event => event.requestId === request.id)
      if (!issued && !rejected && !withheld && request.at <= at) {
        actions.push({ kind: 'request-not-served', requestId: request.id, routeId: request.routeId })
      }
    }
    return actions
  }

  directionOf(routeId) {
    if (routeId.includes('east')) return 'east'
    if (routeId.includes('west')) return 'west'
    return 'both'
  }

  requireRequest(requestId) {
    const request = this.store.list('advisory-request').find(event => event.id === requestId)
    if (!request) throw new Error(`提示请求 ${requestId} 未登记`)
    return request
  }

  stripTable(evaluation) {
    return {
      ...evaluation,
      areaTable: undefined,
      evidence: evaluation.evidence.map(item => ({ ...item })),
    }
  }
}
