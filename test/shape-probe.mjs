// Shape probe: confirms that this installation still exposes the official `createUserMessage`
// and that the message it builds passes the plugin's shape gate.
//
// Run with the host's Electron Node (plain Node cannot read app.asar):
//   $env:ELECTRON_RUN_AS_NODE='1'
//   & '<DSH install>\DeepSeek Harness.exe' test/shape-probe.mjs
//
// Exit codes: 0 = compatible, 1 = shape rejected, 2 = factory not found.
import { loadCreateUserMessage, isUserMessage } from '../index.js'

const factory = await loadCreateUserMessage()
if (typeof factory !== 'function') {
  console.error('FAIL: official createUserMessage not found; the plugin would disable itself')
  process.exit(2)
}

const message = factory({ content: [{ type: 'text', text: '[infinite-context] shape probe' }], source: { kind: 'infinite-context' } })
console.log('factory :', typeof factory)
console.log('keys    :', Object.keys(message).sort().join(','))
console.log('role    :', message.role, '| id:', typeof message.id, '| frozen:', Object.isFrozen(message))
console.log('shipped :', isUserMessage(message))

if (!isUserMessage(message)) {
  console.error('FAIL: official factory output does not pass isUserMessage')
  process.exit(1)
}
console.log('OK: official factory available and the message passes the gate')
