import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createDutyServer } from '../src/server.mjs'
import { FACE } from '../src/domain/boards.mjs'

const sitePath = new URL('../data/site.json', import.meta.url)
const shiftPath = new URL('../data/shift.json', import.meta.url)

async function start() {
  const { server } = await createDutyServer({ sitePath, shiftPath })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const call = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(async response => [response.status, await response.json()])
  return { server, call, health: () => fetch(`http://127.0.0.1:${port}/health`).then(r => r.json()) }
}

test('HTTP 台架提供健康检查、判定、写牌、读回与查询', async () => {
  const { server, call, health } = await start()
  try {
    const healthBody = await health()
    assert.equal(healthBody.ok, true)
    const [, evalBody] = await call('/evaluate', { routeId: 'car-west', mode: 'car', at: 42 })
    assert.equal(evalBody.decision, 'closed')
    await call('/advisory-requests', {
      id: 'http-east', at: 80, routeId: 'car-east', expiry: 100, message: 17,
    })
    const [, written] = await call('/legacy-write', {
      at: 80, requestId: 'http-east',
      reply: { ok: true, boot: 2, sequence: 1, values: [17, FACE.east, 0, 800] },
    })
    assert.equal(written.outcome, 'issued')
    const [, readback] = await call('/readback', {
      at: 82, reply: { ok: true, boot: 1, sequence: 1, values: [17, FACE.east, 2, 800] },
    })
    assert.equal(readback.matched, true)
    const [, statuses] = await call('/commitments', { at: 82 })
    assert.equal(statuses.find(item => item.requestId === 'http-east').state, 'readable')
    const [, basis] = await call('/basis', { requestId: 'http-east' })
    assert.ok(basis.basis.evaluation.routeId === 'car-east')
    const [, recheck] = await call('/recheck', { routeId: 'car-east', mode: 'car', at: 83 })
    assert.ok(Array.isArray(recheck.changedSegments))
  } finally {
    server.close()
    await once(server, 'close')
  }
})

test('非法命令与重复请求编号被拒绝', async () => {
  const { server, call } = await start()
  try {
    const [missingStatus] = await call('/no-such-thing', {})
    assert.equal(missingStatus, 404)
    await call('/advisory-requests', {
      id: 'dup', at: 80, routeId: 'car-east', expiry: 100, message: 17,
    })
    const [dupStatus, dupBody] = await call('/advisory-requests', {
      id: 'dup', at: 81, routeId: 'car-east', expiry: 100, message: 17,
    })
    assert.equal(dupStatus, 400)
    assert.match(dupBody.error, /重复/)
  } finally {
    server.close()
    await once(server, 'close')
  }
})
