import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { DutyService } from './core/duty-service.mjs'
import { DeviceGateway } from './runtime/gateway.mjs'

// 班组 HTTP 台架：所有写入都是本地事件，不向道路设备发送任何内容。
export async function createDutyServer({ sitePath, shiftPath = null, endpoints = {} } = {}) {
  const site = JSON.parse(await readFile(sitePath, 'utf8'))
  const service = new DutyService(site)
  if (shiftPath) {
    const shift = JSON.parse(await readFile(shiftPath, 'utf8'))
    service.loadShift(shift)
  }
  const gateway = Object.keys(endpoints).length
    ? new DeviceGateway({ site, service, endpoints })
    : null

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(body, null, 2))
  }

  const readBody = req => new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (error) { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const segments = url.pathname.split('/').filter(Boolean)
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { ok: true, gateway: gateway ? gateway.connectionState() : 'offline-mode' })
      }
      if (req.method !== 'POST') return json(res, 405, { error: '只接受 POST 命令，GET 请用 /health' })
      const body = await readBody(req)
      const resource = segments[0]
      switch (resource) {
        case 'observations':
          return json(res, 200, service.recordObservation(body))
        case 'surveys':
          return json(res, 200, service.recordSurvey(body))
        case 'forecasts':
          return json(res, 200, service.recordForecast(body))
        case 'pump':
          return json(res, 200, service.recordPumpAction(body))
        case 'barriers':
          return json(res, 200, service.recordBarrier(body))
        case 'sensor-flags':
          return json(res, 200, service.setSensorFlag(body))
        case 'routes':
          return json(res, 200, service.registerRoute(body))
        case 'advisory-requests':
          return json(res, 200, service.recordAdvisoryRequest(body))
        case 'evaluate': {
          const { routeId, mode, at } = body
          return json(res, 200, service.evaluate(routeId, mode, at))
        }
        case 'recheck': {
          const { routeId, mode, at } = body
          return json(res, 200, service.recheck(routeId, mode, at))
        }
        case 'legacy-write': {
          if (gateway) return json(res, 200, await gateway.writeLegacy(body))
          return json(res, 200, service.recordLegacyWrite(body))
        }
        case 'spare-write': {
          if (gateway) return json(res, 200, await gateway.writeSpare(body))
          return json(res, 200, service.recordSpareWrite(body))
        }
        case 'readback': {
          if (gateway) return json(res, 200, await gateway.fetchReadback(body))
          return json(res, 200, service.recordReadback(body))
        }
        case 'spare-move':
          return json(res, 200, service.moveSpare(body))
        case 'spare-orient':
          return json(res, 200, service.confirmSpareOrientation(body))
        case 'spare-role':
          return json(res, 200, service.assignSpareRole(body))
        case 'downgrade':
          return json(res, 200, service.downgrade(body))
        case 'commitments':
          return json(res, 200, service.commitmentStatus(body.at))
        case 'basis':
          return json(res, 200, service.basisOf(body.requestId))
        case 'actions':
          return json(res, 200, service.openActions(body.at))
        case 'events':
          return json(res, 200, service.store.list())
        case 'devices': {
          if (!gateway) return json(res, 409, { error: '未连接台架网关' })
          const { action, device } = body
          if (action === 'poll') return json(res, 200, await gateway.pollProbe(device, body))
          if (action === 'inject') return json(res, 200, await gateway.injectObservation(device, body))
          if (action === 'restart') return json(res, 200, await gateway.restart(device))
          return json(res, 400, { error: '未知设备动作' })
        }
        default:
          return json(res, 404, { error: `没有 ${resource} 这类命令` })
      }
    } catch (error) {
      return json(res, 400, { error: error.message })
    }
  })
  return { server, service, gateway, connect: async () => gateway && gateway.connect() }
}
