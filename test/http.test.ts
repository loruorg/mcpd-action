import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { request } from '../src/http.ts'

test('a server that comes back is asked again, and an error is short', async (t) => {
  const answers = [502, 503, 200]
  let asked = 0
  const server = createServer((_, response) => {
    asked++
    response.writeHead(answers.shift() ?? 404).end('<!DOCTYPE html><p>unicorn</p>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  assert.equal((await request(url, { attempts: 4 })).status, 200)
  assert.equal(asked, 3)
  // 404 is an answer, so there is no second attempt.
  await assert.rejects(request(url), { message: `${new URL(url).host} answered 404`, status: 404 })
  assert.equal(asked, 4)
})
