import { pathToFileURL } from 'node:url'
import { createDutyServer } from './server.mjs'

// 值守台架 HTTP 入口。端口与五个设备端口通过参数或环境变量给出，缺省只跑离线域服务。
// 用法：node src/main.mjs 8080 --ultra 7320 --float 7321 --board 7322 --readback 7323 --spare 7324
function parseArgs(argv) {
  const [httpPortText, ...rest] = argv
  const flags = { httpPort: httpPortText ? Number(httpPortText) : 8080 }
  const map = { '--ultra': 'ultra', '--float': 'float', '--board': 'board', '--readback': 'readback', '--spare': 'spare-board' }
  for (let index = 0; index < rest.length; index += 1) {
    const key = map[rest[index]]
    if (key) flags[key] = Number(rest[index + 1])
  }
  return flags
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const endpoints = {}
  for (const key of ['ultra', 'float', 'board', 'readback', 'spare-board']) {
    if (flags[key]) endpoints[key] = { port: flags[key] }
  }
  const { server, connect } = await createDutyServer({
    sitePath: new URL('../data/site.json', import.meta.url),
    shiftPath: new URL('../data/shift.json', import.meta.url),
    endpoints,
  })
  if (connect) await connect()
  server.listen(flags.httpPort, '127.0.0.1', () => {
    console.log(JSON.stringify({
      duty: 'http://127.0.0.1:' + flags.httpPort,
      gateway: Object.keys(endpoints).length ? endpoints : 'offline-mode',
    }))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
