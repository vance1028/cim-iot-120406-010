// 牌面域：区分“串口写入确认”和“显示屏前可读确认”，
// 并约束可转向备用屏在移动与定向确认之前不能同时承担两个用途。

export const FACE = { east: 1, west: 2 }
export const ORIENTATION_NAME = { 1: 'east', 2: 'west' }

function faceOfDirection(direction) {
  return FACE[direction] ?? null
}

// 旧牌回包：[内容码, 朝向, 是否可读, 写入号]。
// 回包 ok 只证明台架寄存器受理；可读位与独立 readback 才是屏前证据。
export function interpretBoardWrite(reply, expected) {
  const [message, orientation, readableBit, writeRef] = reply.values
  return {
    serialAccepted: reply.ok,
    rejected: !reply.ok,
    message,
    orientation,
    readableBit: readableBit === 1,
    writeRef,
    matchesRequest: reply.ok && message === expected.message && orientation === faceOfDirection(expected.direction),
    boot: reply.boot,
    sequence: reply.sequence,
  }
}

// readback 回包：[看见的内容码, 朝向, 视点, 写入号]。
// 必须在期望视点上看到同一内容与朝向；写入号是屏面内容的核对项，
// 用于区分同内容码的新一轮写入，而不是匹配承诺的前置过滤键。
export function interpretReadback(reply, expected) {
  const [seenMessage, seenOrientation, viewPoint, seenWriteRef] = reply.values
  const expectedFace = faceOfDirection(expected.direction)
  const expectedPoints = expected.viewPoints
  const readable = reply.ok &&
    seenMessage === expected.message &&
    seenOrientation === expectedFace &&
    expectedPoints.includes(viewPoint)
  return {
    readable,
    writeRefMatches: seenWriteRef === expected.writeRef,
    seenMessage,
    seenOrientation,
    viewPoint,
    seenWriteRef,
  }
}

// 备用屏回包：[东向内容码, 西向内容码, 朝向, 写入号]。
export function interpretSpareWrite(reply, expected) {
  const [eastMessage, westMessage, orientation, writeRef] = reply.values
  const targetFace = faceOfDirection(expected.direction)
  const faceMessage = orientation === FACE.east ? eastMessage : westMessage
  return {
    serialAccepted: reply.ok,
    rejected: !reply.ok,
    eastMessage,
    westMessage,
    orientation,
    writeRef,
    faceReadable: reply.ok && orientation === targetFace && faceMessage === expected.message,
    boot: reply.boot,
    sequence: reply.sequence,
  }
}

// 从事件流投影出各牌面当前状态。事件类型见 duty-service 的追加日志。
export function projectBoards(events, viewPoints) {
  const state = {
    legacy: { message: null, orientation: null, readableBit: false, writeRef: null, boot: null, lastWriteAt: null },
    spare: {
      eastMessage: null,
      westMessage: null,
      orientation: null,
      writeRef: null,
      role: null,
      move: null,
      lastWriteAt: null,
      boot: null,
    },
    readbacks: [],
  }
  for (const event of events) {
    if (event.type === 'board-write') {
      state.legacy = {
        message: event.message,
        orientation: event.orientation,
        readableBit: event.readableBit,
        writeRef: event.writeRef,
        boot: event.boot,
        lastWriteAt: event.at,
      }
    } else if (event.type === 'readback') {
      state.readbacks.push(event)
    } else if (event.type === 'spare-write') {
      state.spare.eastMessage = event.eastMessage
      state.spare.westMessage = event.westMessage
      state.spare.orientation = event.orientation
      state.spare.writeRef = event.writeRef
      state.spare.boot = event.boot
      state.spare.lastWriteAt = event.at
    } else if (event.type === 'spare-move') {
      state.spare.move = { from: event.fromOrientation, to: event.toOrientation, startAt: event.at, endAt: event.endAt }
    } else if (event.type === 'spare-role') {
      state.spare.role = event.role
    }
  }

  // 到时刻 at，备用屏是否已完成移动并定向。
  state.spareAt = at => {
    const move = state.spare.move
    if (!move) return { settled: true, moving: false }
    if (at < move.startAt) return { settled: false, moving: true, move }
    if (at < move.endAt) return { settled: false, moving: true, move, remaining: move.endAt - at }
    return { settled: true, moving: false, move }
  }

  // 在时刻 at，某方向的期望消息是否已有屏前可读证据。
  state.readableAt = (at, direction, message, writeRef) => {
    const face = faceOfDirection(direction)
    const points = viewPoints[direction]
    const matching = state.readbacks.filter(row =>
      row.at <= at &&
      row.seenMessage === message &&
      row.seenOrientation === face &&
      row.seenWriteRef === writeRef &&
      points.includes(row.viewPoint))
    if (matching.length === 0) return { readable: false, evidence: null }
    const evidence = matching[matching.length - 1]
    return { readable: true, evidence, readAt: evidence.at }
  }
  return state
}

// 备用屏用途申请的前置检查：移动中或定向未确认时拒绝新用途。
export function checkSpareAvailability(projected, at, requestedDirection, requestedRole) {
  const { settled, moving, move, remaining } = projected.spareAt(at)
  if (!settled) {
    return {
      available: false,
      reason: moving
        ? `备用屏正在转向 ${ORIENTATION_NAME[move.toOrientation]}，还需约 ${remaining} 秒`
        : '备用屏定向尚未确认',
    }
  }
  // 同一时刻只能履行一个用途；换用途必须先经 spare-move 重新定向。
  if (projected.spare.role && projected.spare.role !== requestedRole) {
    return { available: false, reason: `备用屏已承担用途 ${projected.spare.role}，须先撤销并重新移动定向` }
  }
  return { available: true }
}

// 移动耗时在场地给的区间内取整，班组也可以显式指定。
export function moveDuration(site, explicitSeconds) {
  const [lo, up] = site.spareMoveSeconds
  const seconds = explicitSeconds ?? lo
  if (seconds < lo || seconds > up) {
    throw new Error(`备用屏移动时间须在 ${lo}–${up} 秒之间`)
  }
  return seconds
}
