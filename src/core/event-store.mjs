// 追加式事件日志：所有判定依据、牌面动作、人工录入都只追加不改写。
// 同一设备同一 boot 同一序号的观测（含 relay 回放）只收一次。
export class EventStore {
  constructor() {
    this.events = []
    this.seenObservationKeys = new Set()
  }

  append(type, payload) {
    const event = { seq: this.events.length + 1, type, ...payload }
    this.events.push(event)
    return event
  }

  list(typeFilter = null) {
    return typeFilter ? this.events.filter(event => event.type === typeFilter) : [...this.events]
  }

  listByDevice(device, typeFilter = null) {
    return this.events.filter(event =>
      event.device === device && (typeFilter === null || event.type === typeFilter))
  }

  ingestObservation(row) {
    const key = [row.device, row.boot, row.sequence].join('/')
    const duplicate = this.seenObservationKeys.has(key)
    if (duplicate) {
      return { accepted: false, duplicate: true, key }
    }
    this.seenObservationKeys.add(key)
    this.append('observation', { ...row, receivedAt: row.receivedAt ?? row.referenceAt })
    return { accepted: true, duplicate: false, key }
  }

  // 某设备在时刻 at 已登记的最新 boot；重启前的观测因此自动过期。
  bootAt(device, at) {
    let boot = null
    for (const event of this.events) {
      if (event.type !== 'observation' || event.device !== device || event.referenceAt > at) continue
      boot = event.boot
    }
    return boot
  }

  listObservations(device) {
    return this.listByDevice(device, 'observation')
  }

  listSurveys() {
    return this.list('survey')
  }

  listForecasts() {
    return this.list('forecast')
  }

  listBarriers() {
    return this.list('barrier')
  }

  snapshot() {
    return this.events.map(event => ({ ...event }))
  }

  load(events) {
    this.events = []
    this.seenObservationKeys = new Set()
    for (const event of events) {
      const { seq, ...payload } = event
      if (event.type === 'observation') {
        this.seenObservationKeys.add([event.device, event.boot, event.sequence].join('/'))
      }
      this.events.push(event)
    }
  }
}
