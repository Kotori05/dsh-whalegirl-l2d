import test from 'node:test'
import assert from 'node:assert/strict'
import { redact } from '../src/logging.js'

test('redact handles circular and deeply nested values without overflowing', () => {
  const value = { token: 'secret', name: 'deepfish' }
  value.self = value
  let nested = {}
  const root = nested
  for (let i = 0; i < 40; i += 1) nested.next = (nested = {})
  root.circular = value

  const result = redact(value)
  assert.equal(result.token, '***')
  assert.equal(result.name, 'deepfish')
  assert.equal(result.self, '[Circular]')
})
