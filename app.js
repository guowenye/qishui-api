#!/usr/bin/env node
const { serveQishuiApi } = require('./server')

let server
let closing = false

serveQishuiApi().then((value) => {
  server = value
}).catch((error) => {
  console.error(error)
  process.exit(1)
})

async function shutdown(signal) {
  if (closing) return
  closing = true
  if (!server) return process.exit(0)
  server.close((error) => {
    if (error) {
      console.error(`${signal} shutdown failed`, error)
      process.exitCode = 1
    }
    process.exit()
  })
}

process.once('SIGINT', () => shutdown('SIGINT'))
process.once('SIGTERM', () => shutdown('SIGTERM'))
