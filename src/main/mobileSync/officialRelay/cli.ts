import { OfficialMobileRelayServer } from './server'

const host = process.env.HOST?.trim() || '127.0.0.1'
const port = Number(process.env.PORT || 19490)
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error('Invalid PORT; expected 0-65535')
  process.exit(2)
}

const server = new OfficialMobileRelayServer({ host, port })
await server.start()
console.log(`[mobile-relay] listening on ${host}:${server.port}`)

let stopping = false
const shutdown = async () => {
  if (stopping) return
  stopping = true
  await server.stop()
  process.exit(0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())

