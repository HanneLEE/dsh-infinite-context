// Unit tests for dsh-infinite-context. No host is started: the plugin is exercised through its
// exported pure functions and a fake `agent/pre-step` context.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULTS,
  adoptMessage,
  apply,
  bandOf,
  batonFresh,
  chainForSession,
  clampBrief,
  consumeBaton,
  effectivePreset,
  inspectBrief,
  isPaused,
  isScheduledFirstStep,
  isUserMessage,
  isValidConfig,
  messageFor,
  readBaton,
  readRegistry,
  registerChain,
  statePaths,
  writeBaton,
  workspaceKey,
} from '../index.js'

const CHAIN = 'default'

function workspace() {
  return mkdtempSync(join(tmpdir(), 'infinite-context-'))
}

function configFor(root, extra = {}) {
  return { ...DEFAULTS, stateDir: join(root, 'state'), ...extra }
}

function realShapeFactory(input) {
  return Object.freeze({
    id: 'id-' + Math.random().toString(36).slice(2),
    role: 'user',
    content: Object.freeze([...input.content]),
    source: Object.freeze({ ...input.source }),
  })
}

function fakePermission(preset = 'danger-full-access', known = ['danger-full-access', 'workspace-write']) {
  const calls = []
  return {
    calls,
    current: () => preset,
    set: (session, name) => calls.push([session.id, name]),
    resolve: (value) => {
      if (!known.includes(value)) throw new Error('unknown preset ' + value)
      return { sandbox: value }
    },
  }
}

function makeCtx({ ratio = 0.05, permission = null, config = {}, factory = realShapeFactory } = {}) {
  const log = []
  const tools = new Map()
  const handlers = []
  const ctx = {
    log,
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => {} } },
    on(_name, handler) { handlers.push(handler); return () => {} },
    effect(fn) { fn() },
    logger: { info: (message) => log.push(['info', message]), warn: (message) => log.push(['warn', message]) },
    tokenMeter: { contextPressure: () => ({ pressureTokens: ratio * 100000, contextWindow: 100000 }) },
    get(name) { return name === 'permissionPresets' ? permission : undefined },
  }
  apply(ctx, config, { loadFactory: async () => factory })
  return { ctx, tools, handlers, log }
}

function sessionFor(root, id = 's-new') {
  return { id, header: { cwd: root } }
}

function scheduledPayload() {
  return { turn: 1, step: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'schedule' } }] }
}

function manualPayload() {
  return { turn: 1, step: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }] }
}

async function step(handlers, session, injected, payload = scheduledPayload()) {
  const agent = { session, inject: (message) => injected.push(message) }
  let calls = 0
  const next = async () => { calls += 1; return { kind: 'enter' } }
  await handlers[0]({ agent, ...payload }, next)
  assert.equal(calls, 1, 'next() must be called')
}

function seedChain(root, cfg, { owner = 's-old', chain = CHAIN } = {}) {
  const paths = statePaths(root, cfg)
  registerChain(paths.registry, chain, owner)
  return paths
}

// 1. state paths: stable, per-workspace, under stateDir
{
  const a = workspace()
  const b = workspace()
  const cfg = configFor(a)
  const pa = statePaths(a, cfg)
  const pb = statePaths(b, cfg)
  assert.ok(pa.registry.endsWith(join('state', workspaceKey(a), 'registry.json')))
  assert.notEqual(workspaceKey(a), workspaceKey(b), 'different workspaces must not share a state dir')
  assert.equal(statePaths(a, cfg).dir, pa.dir, 'same workspace must be stable')
  assert.equal(statePaths(null, cfg), null)
  assert.match(pa.pause, /PAUSE$/)
}

// 2. registry: explicit registration only
{
  const root = workspace()
  const paths = statePaths(root, configFor(root))
  assert.deepEqual(readRegistry(paths.registry), { chains: {} })
  const chain = registerChain(paths.registry, 'alpha', 's-1', 'note')
  assert.equal(chain.owner, 's-1')
  assert.equal(chain.active, true)
  assert.equal(chainForSession(readRegistry(paths.registry), 's-1').id, 'alpha')
  assert.equal(chainForSession(readRegistry(paths.registry), 's-2'), null)
  assert.equal(existsSync(paths.registry), true)
}

// 3. baton: round trip, TTL, future timestamps, consume
{
  const root = workspace()
  const paths = statePaths(root, configFor(root))
  assert.equal(readBaton(paths.baton), null)
  const saved = writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
  assert.equal(saved.preset, 'danger-full-access')
  const back = readBaton(paths.baton)
  assert.equal(back.from, 's-old')
  assert.equal(batonFresh(back, Date.now(), 12), true)
  assert.equal(batonFresh(back, Date.now() + 13 * 3600 * 1000, 12), false)
  assert.equal(batonFresh({ at: new Date(Date.now() + 3600 * 1000).toISOString() }, Date.now(), 12), false, 'future is stale')
  assert.equal(consumeBaton(paths.baton, 's-new'), 'renamed')
  assert.equal(existsSync(paths.baton), false)
  assert.equal(existsSync(`${paths.baton}.used-s-new`), true)
  writeFileSync(paths.baton, '{broken', 'utf8')
  assert.equal(readBaton(paths.baton), null)
  assert.throws(() => writeBaton(paths.baton, { chain: '', from: 's' }))
}

// 4. adoption predicate: only the first step of a freshly scheduled session
{
  assert.equal(isScheduledFirstStep(scheduledPayload()), true)
  assert.equal(isScheduledFirstStep(manualPayload()), false)
  assert.equal(isScheduledFirstStep({ ...scheduledPayload(), turn: 2 }), false)
  assert.equal(isScheduledFirstStep({ ...scheduledPayload(), step: 2 }), false)
  assert.equal(isScheduledFirstStep({ turn: 1, step: 1, messages: [] }), false)
  assert.equal(isScheduledFirstStep(null), false)
}

// 5. onboarding brief: unset / missing / empty / bad encoding / truncation
{
  const root = workspace()
  const cfg = configFor(root, { obligationsFile: 'BRIEF.md' })
  assert.equal(inspectBrief(root, cfg).cause, 'missing')
  assert.equal(inspectBrief(root, { ...cfg, obligationsFile: '' }).cause, 'unset')
  writeFileSync(join(root, 'BRIEF.md'), '   \n ', 'utf8')
  assert.equal(inspectBrief(root, cfg).cause, 'empty')
  writeFileSync(join(root, 'BRIEF.md'), Buffer.from([0xd1, 0xb5, 0xc1, 0xb7]))
  assert.equal(inspectBrief(root, cfg).cause, 'bad-encoding')
  assert.equal(inspectBrief(root, cfg).text, '')
  writeFileSync(join(root, 'BRIEF.md'), 'line one\r\nline two\r', 'utf8')
  assert.equal(inspectBrief(root, cfg).text, 'line one\nline two')
  writeFileSync(join(root, 'BRIEF.md'), 'A'.repeat(2000), 'utf8')
  const cut = inspectBrief(root, { ...cfg, briefMaxChars: 100 })
  assert.equal(cut.truncated, true)
  assert.ok(cut.text.length <= 100)
  assert.match(cut.text, /truncated/)
}

// 6. messages: nudge wording, adoption brief, clamp
{
  const soft = messageFor(1, 0.38, { id: 'alpha' }, 3)
  assert.match(soft, /only a nudge/)
  assert.match(soft, /38%/)
  const hard = messageFor(2, 0.45, { id: 'alpha' }, 3)
  assert.match(hard, /handoff_stage/)
  assert.match(hard, /schedule_create/)
  assert.match(hard, /Ignore this/)

  const adopted = adoptMessage('alpha', 'workspace-write', 's-old', 'Read the plan.')
  assert.match(adopted, /adopted chain `alpha`/)
  assert.match(adopted, /inherited "workspace-write"/)
  assert.match(adopted, /Read the plan\./)
  assert.match(adoptMessage('alpha', '', 's-old'), /Permission: unchanged/)
  assert.match(adoptMessage('alpha', '', 's-old'), /Read the handoff document/) // built-in brief
  assert.ok(adoptMessage('alpha', '', 's-old', 'B'.repeat(5000)).length < 2000)
  assert.ok(clampBrief('C'.repeat(5000)).truncated)
}

// 7. nudges: soft once, hard suggests a handoff, unregistered sessions stay silent
{
  const root = workspace()
  const cfg = configFor(root)
  const softCtx = makeCtx({ ratio: 0.38, config: cfg })
  seedChain(root, cfg, { owner: 's-1' })
  const injected = []
  const session = sessionFor(root, 's-1')
  await step(softCtx.handlers, session, injected, manualPayload())
  await step(softCtx.handlers, session, injected, manualPayload())
  assert.equal(injected.length, 1, 'soft nudge only once per band')
  assert.ok(isUserMessage(injected[0]))

  const hardCtx = makeCtx({ ratio: 0.45, config: cfg })
  const hardInjected = []
  await step(hardCtx.handlers, sessionFor(root, 's-1'), hardInjected, manualPayload())
  assert.equal(hardInjected.length, 1)
  assert.match(hardInjected[0].content[0].text, /handoff_stage/)

  const silent = []
  await step(makeCtx({ ratio: 0.9, config: cfg }).handlers, sessionFor(root, 's-other'), silent, manualPayload())
  assert.equal(silent.length, 0, 'unregistered session must be silent')
}

// 8. adoption with inheritance enabled: preset, registration, baton, brief
{
  const root = workspace()
  const cfg = configFor(root, { inheritPreset: true, allowedPresets: ['danger-full-access'], obligationsFile: 'BRIEF.md' })
  writeFileSync(join(root, 'BRIEF.md'), 'Read the plan.\nCheck the spec.', 'utf8')
  const paths = seedChain(root, cfg, { owner: 's-old' })
  writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
  const permission = fakePermission()
  const { handlers } = makeCtx({ permission, config: cfg })
  const injected = []
  await step(handlers, sessionFor(root, 's-new'), injected)
  assert.deepEqual(permission.calls, [['s-new', 'danger-full-access']])
  assert.equal(readRegistry(paths.registry).chains[CHAIN].owner, 's-new')
  assert.equal(existsSync(paths.baton), false)
  assert.equal(injected.length, 1)
  assert.match(injected[0].content[0].text, /Read the plan\./)
  assert.match(injected[0].content[0].text, /inherited "danger-full-access"/)
  const log = readFileSync(paths.log, 'utf8')
  assert.match(log, /adopt session=s-new chain=default preset=danger-full-access brief=custom cause=ok/)
}

// 9. adoption with inheritance off: registers and briefs, never changes permissions
{
  const root = workspace()
  const cfg = configFor(root) // inheritPreset false
  const paths = seedChain(root, cfg, { owner: 's-old' })
  writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
  const permission = fakePermission()
  const { handlers } = makeCtx({ permission, config: cfg })
  const injected = []
  await step(handlers, sessionFor(root, 's-new'), injected)
  assert.equal(permission.calls.length, 0, 'must not set a preset when inheritance is off')
  assert.equal(readRegistry(paths.registry).chains[CHAIN].owner, 's-new')
  assert.match(injected[0].content[0].text, /Permission: unchanged/)
  assert.match(readFileSync(paths.log, 'utf8'), /preset=unchanged/)
}

// 10. adoption gates: no baton, stale, wrong owner, manual session, disallowed preset
{
  const cases = [
    ['manual session', (root, cfg, paths) => ({ payload: manualPayload() })],
    ['no baton', (root, cfg) => ({ payload: scheduledPayload() })],
    ['stale baton', (root, cfg, paths) => {
      writeBaton(paths.baton, { chain: CHAIN, from: 's-old', at: new Date(Date.now() - 13 * 3600 * 1000).toISOString() })
      return { payload: scheduledPayload() }
    }],
    ['owner mismatch', (root, cfg, paths) => {
      writeBaton(paths.baton, { chain: CHAIN, from: 's-someone-else' })
      return { payload: scheduledPayload() }
    }],
    ['preset not allowed', (root, cfg, paths) => {
      writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
      return { payload: scheduledPayload(), cfg: { ...cfg, inheritPreset: true, allowedPresets: ['workspace-write'] } }
    }],
    ['no allowlist', (root, cfg, paths) => {
      writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
      return { payload: scheduledPayload(), cfg: { ...cfg, inheritPreset: true, allowedPresets: [] } }
    }],
  ]
  for (const [label, prepare] of cases) {
    const root = workspace()
    let cfg = configFor(root)
    const paths = seedChain(root, cfg, { owner: 's-old' })
    const prepared = prepare(root, cfg, paths)
    cfg = prepared.cfg ?? cfg
    const permission = fakePermission()
    const { handlers } = makeCtx({ permission, config: cfg })
    const injected = []
    await step(handlers, sessionFor(root, 's-new'), injected, prepared.payload)
    assert.equal(injected.length, 0, label + ': must not inject')
    assert.equal(permission.calls.length, 0, label + ': must not set a preset')
    assert.equal(readRegistry(paths.registry).chains[CHAIN].owner, 's-old', label + ': must not register')
  }
}

// 11. PAUSE stops reminders, adoption, and both tools
{
  const root = workspace()
  const cfg = configFor(root, { inheritPreset: true, allowedPresets: ['danger-full-access'] })
  const paths = seedChain(root, cfg, { owner: 's-old' })
  writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.pause, '', 'utf8')
  const permission = fakePermission()
  const { handlers, tools } = makeCtx({ permission, config: cfg })
  const injected = []
  await step(handlers, sessionFor(root, 's-new'), injected)
  assert.equal(injected.length, 0)
  assert.equal(permission.calls.length, 0)
  assert.equal(existsSync(paths.baton), true)
  for (const name of ['handoff_register', 'handoff_stage']) {
    await assert.rejects(
      () => tools.get(name).execute({ chain: CHAIN }, { agent: { session: sessionFor(root, 's-1') } }),
      /paused/,
    )
  }
  assert.equal(isPaused(paths.pause), true)
}

// 12. dryRun: no injection, no permission, no consumption, but evidence
{
  const root = workspace()
  const cfg = configFor(root, { inheritPreset: true, allowedPresets: ['danger-full-access'], dryRun: true })
  const paths = seedChain(root, cfg, { owner: 's-old' })
  writeBaton(paths.baton, { chain: CHAIN, preset: 'danger-full-access', from: 's-old' })
  const permission = fakePermission()
  const { handlers } = makeCtx({ permission, config: cfg })
  const injected = []
  await step(handlers, sessionFor(root, 's-new'), injected)
  assert.equal(injected.length, 0)
  assert.equal(permission.calls.length, 0)
  assert.equal(existsSync(paths.baton), true)
  const log = readFileSync(paths.log, 'utf8')
  assert.match(log, /why=dry-run/)
  assert.match(log, /brief\[dry-run\]/)
}

// 13. tools: registration, staging, owner guard, allowlist guard
{
  const root = workspace()
  const cfg = configFor(root, { inheritPreset: true, allowedPresets: ['danger-full-access'] })
  const paths = statePaths(root, cfg)
  const permission = fakePermission()
  const { tools } = makeCtx({ permission, config: cfg })
  const session = sessionFor(root, 's-1')
  const registered = await tools.get('handoff_register').execute({ chain: 'alpha', note: 'n' }, { agent: { session } })
  assert.equal(registered.chain, 'alpha')
  assert.equal(readRegistry(paths.registry).chains.alpha.owner, 's-1')
  const staged = await tools.get('handoff_stage').execute({ chain: 'alpha' }, { agent: { session } })
  assert.equal(staged.preset, 'danger-full-access')
  assert.equal(readBaton(paths.baton).preset, 'danger-full-access')

  await assert.rejects(
    () => tools.get('handoff_stage').execute({ chain: 'alpha' }, { agent: { session: sessionFor(root, 's-2') } }),
    /not the owner/,
  )
  const narrow = makeCtx({ permission, config: { ...cfg, allowedPresets: ['workspace-write'] } })
  await narrow.tools.get('handoff_register').execute({ chain: 'beta' }, { agent: { session } })
  await assert.rejects(
    () => narrow.tools.get('handoff_stage').execute({ chain: 'beta' }, { agent: { session } }),
    /not in allowedPresets/,
  )
  const custom = makeCtx({ permission: fakePermission('custom'), config: cfg })
  await custom.tools.get('handoff_register').execute({ chain: 'gamma' }, { agent: { session } })
  await assert.rejects(
    () => custom.tools.get('handoff_stage').execute({ chain: 'gamma' }, { agent: { session } }),
    /custom or unavailable/,
  )
}

// 14. missing official factory disables the plugin instead of hand-building a message
{
  const root = workspace()
  const cfg = configFor(root)
  seedChain(root, cfg, { owner: 's-1' })
  const { handlers, log } = makeCtx({ ratio: 0.45, config: cfg, factory: null })
  const injected = []
  await step(handlers, sessionFor(root, 's-1'), injected, manualPayload())
  assert.equal(injected.length, 0)
  assert.ok(log.some(([level, message]) => level === 'warn' && message.includes('createUserMessage')))
}

// 15. circuit breaker: repeated exceptions disable the plugin
{
  const root = workspace()
  const cfg = configFor(root)
  seedChain(root, cfg, { owner: 's-1' })
  const { handlers, log } = makeCtx({ ratio: 0.45, config: cfg })
  const broken = { id: 's-1', header: { cwd: root } }
  for (let index = 0; index < 3; index += 1) {
    const agent = { session: broken, inject() { throw new Error('boom') } }
    await handlers[0]({ agent, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))
  }
  assert.ok(log.some(([level, message]) => level === 'warn' && message.includes('disabled after repeated exceptions')))
  const before = log.length
  const agent = { session: broken, inject() {} }
  await handlers[0]({ agent, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter' }))
  assert.equal(log.length, before, 'disabled plugin must stay quiet')
}

// 16. pure helpers
{
  assert.equal(bandOf(0.1, DEFAULTS), 0)
  assert.equal(bandOf(0.37, DEFAULTS), 1)
  assert.equal(bandOf(0.4, DEFAULTS), 2)
  assert.equal(bandOf(Number.NaN, DEFAULTS), 0)
  assert.equal(isValidConfig({ softRatio: 0.37, hardRatio: 0.4 }), true)
  assert.equal(isValidConfig({ softRatio: 0.4, hardRatio: 0.4 }), false)
  assert.equal(isValidConfig({ softRatio: '0.3', hardRatio: 0.4 }), false)
  assert.equal(effectivePreset(fakePermission('custom'), {}), '')
  assert.equal(effectivePreset(null, {}), '')
  assert.equal(isUserMessage({ content: [] }), false)
  assert.equal(isUserMessage({ id: 'a', role: 'user', content: [{ type: 'text', text: 't' }], source: { kind: 'k' } }), true)
}

console.log('dsh-infinite-context: 16 groups passed')
