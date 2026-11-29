/**
 * dsh-infinite-context
 *
 * A context-pressure sentinel for DeepSeek Harness. It reads the session's context pressure
 * from the host (the model cannot see it), nudges a handoff before quality drops, and can carry
 * an opt-in, auditable baton into the next session.
 *
 * It never writes the handoff document itself, never compacts, never changes the model, and never
 * grants permissions unless `inheritPreset` is explicitly enabled with an allowlist.
 *
 * Two safety rules shape this file:
 *  - Injected messages may only be built with the host's official `createUserMessage`; if that
 *    factory cannot be found the plugin disables itself instead of hand-building a message shape.
 *  - Everything that touches another session is logged to `relay.log` before or after the action,
 *    because injected messages are permanent and cross-session permission changes are not.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

export const name = 'infinite-context'

// tokenMeter gives the only readable pressure value; tools is the registration seam for the two
// model-facing tools. Permission presets stay optional: this Cordis `inject` only supports required
// entries, so requiring the permission layer would stop the plugin from loading in profiles without it.
export const inject = ['tokenMeter', 'tools']

const BAND_NONE = 0
const BAND_SOFT = 1
const BAND_HARD = 2

/** Hard cap per session. Guards against a state-key mismatch turning every step into an injection. */
const MAX_PER_SESSION = 4
/** Consecutive exceptions before the plugin stops itself until the process restarts. */
const MAX_CONSECUTIVE_ERRORS = 3
/** Hard cap for the onboarding brief appended to an adoption message. */
const MAX_BRIEF_CHARS = 1600
const BRIEF_CUT_HINT = '… (brief truncated; see the configured obligationsFile)'

export const DEFAULTS = {
  enabled: true,
  /** Plugin state (registry, baton, logs, PAUSE). `~` expands to the user's home. */
  stateDir: '~/.dsh/handoff',
  softRatio: 0.37,
  hardRatio: 0.4,
  maxPerSession: MAX_PER_SESSION,
  /** Store a baton automatically at the hard line even if the model forgets handoff_stage. */
  autoStageBaton: true,
  /** Batons older than this are ignored. */
  adoptTtlHours: 12,
  /** Off by default: a public plugin must not escalate permissions unless asked to. */
  inheritPreset: false,
  /** Presets an adopted session may receive. Required when inheritPreset is true. */
  allowedPresets: [],
  /** Optional onboarding brief, relative to the workspace or absolute. Empty = built-in brief. */
  obligationsFile: '',
  briefMaxChars: MAX_BRIEF_CHARS,
  dryRun: false,
}

// ---------------------------------------------------------------- state paths

/** Expand a leading `~` without touching the rest of the path. */
function expandHome(value) {
  const text = String(value ?? '')
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) return join(homedir(), text.slice(2))
  return text
}

/**
 * Stable per-workspace state key. The human-readable part makes `~/.dsh/handoff` inspectable; the
 * hash keeps two workspaces with the same basename apart.
 */
export function workspaceKey(cwd) {
  const absolute = resolve(String(cwd))
  const readable = basename(absolute).replace(/[^\w.-]+/gu, '_').slice(0, 24) || 'workspace'
  const normalized = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 8)
  return `${readable}-${hash}`
}

/** All files the plugin uses for one workspace. Returns null when there is no working directory. */
export function statePaths(cwd, cfg = DEFAULTS) {
  if (!cwd) return null
  const dir = join(expandHome(cfg.stateDir ?? DEFAULTS.stateDir), workspaceKey(cwd))
  return {
    dir,
    registry: join(dir, 'registry.json'),
    baton: join(dir, 'next.json'),
    log: join(dir, 'relay.log'),
    dryRunLog: join(dir, 'dryrun.log'),
    pause: join(dir, 'PAUSE'),
  }
}

// ---------------------------------------------------------------- registry

/** Read the chain registry; a missing or malformed file is an empty registry, never a crash. */
export function readRegistry(file) {
  try {
    if (!file || !existsSync(file)) return { chains: {} }
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw && typeof raw.chains === 'object' && raw.chains) return raw
  } catch {
    // Fall through to an empty registry: a broken file must not break every session.
  }
  return { chains: {} }
}

/** The most recently registered active chain for this session, or null. Registration is explicit. */
export function chainForSession(registry, sessionId) {
  if (!registry?.chains || !sessionId) return null
  let best = null
  for (const [id, chain] of Object.entries(registry.chains)) {
    if (!chain || chain.active !== true || chain.owner !== sessionId) continue
    if (!best || String(chain.owner_at ?? '') > String(best.chain.owner_at ?? '')) best = { id, chain }
  }
  return best ? { id: best.id, ...best.chain } : null
}

/** Write `sessionId` as the owner of `chainId`; later registrations replace an earlier owner. */
export function registerChain(file, chainId, sessionId, note = '') {
  if (!file || !chainId || !sessionId) throw new Error('registerChain needs a registry file, a chain, and a session')
  const registry = readRegistry(file)
  const previous = registry.chains[chainId] ?? {}
  registry.chains[chainId] = {
    ...previous,
    active: true,
    owner: sessionId,
    owner_at: new Date().toISOString(),
    note: typeof note === 'string' ? note.slice(0, 200) : '',
  }
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  writeFileSync(temporary, JSON.stringify(registry, null, 2), 'utf8')
  renameSync(temporary, file)
  return { id: chainId, ...registry.chains[chainId] }
}

/** A PAUSE file in the state directory stops reminders, adoption, and both tools. */
export function isPaused(pauseFile) {
  try {
    return Boolean(pauseFile) && existsSync(pauseFile)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- baton

/**
 * Write the baton: chain, optional preset, who left it, when.
 * The preset is only written when the operator enabled inheritance; it is never inferred.
 */
export function writeBaton(file, baton) {
  if (!file) throw new Error('writeBaton needs a file')
  const payload = {
    chain: String(baton.chain ?? '').slice(0, 40),
    from: String(baton.from ?? ''),
    at: baton.at ?? new Date().toISOString(),
    note: typeof baton.note === 'string' ? baton.note.slice(0, 200) : '',
  }
  if (baton.preset) payload.preset = String(baton.preset).slice(0, 40)
  if (!payload.chain || !payload.from) throw new Error('baton is missing chain or from')
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8')
  renameSync(temporary, file)
  return payload
}

/** Read the baton; a malformed or incomplete file counts as no baton. */
export function readBaton(file) {
  try {
    if (!file || !existsSync(file)) return null
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object') return null
    if (typeof raw.chain !== 'string' || !raw.chain) return null
    if (typeof raw.from !== 'string' || !raw.from) return null
    if (raw.preset !== undefined && (typeof raw.preset !== 'string' || !raw.preset)) return null
    return raw
  } catch {
    return null
  }
}

/** A baton is fresh inside its TTL; timestamps more than 5 minutes in the future are treated as stale. */
export function batonFresh(baton, now = Date.now(), ttlHours = 12) {
  const at = Date.parse(String(baton?.at ?? ''))
  if (!Number.isFinite(at)) return false
  const age = now - at
  if (age < -5 * 60 * 1000) return false
  return age <= ttlHours * 3600 * 1000
}

/**
 * Consume the baton: rename it to `next.json.used-<session>` for audit; if renaming fails, void it
 * by writing `{}`; if even that fails, report false so the caller can log a second-adoption risk.
 */
export function consumeBaton(file, sessionId) {
  try {
    if (!file || !existsSync(file)) return false
    renameSync(file, `${file}.used-${String(sessionId).replace(/[^a-zA-Z0-9_-]/gu, '')}`)
    return 'renamed'
  } catch {
    try {
      writeFileSync(file, '{}', 'utf8')
      return 'voided'
    } catch {
      return false
    }
  }
}

// ---------------------------------------------------------------- adoption predicate

/**
 * True only for the first step of a session that a schedule delivery just created.
 *
 * Both facts come from `agent/pre-step` (turn/step and the messages claimed for this step). Reading
 * session history instead would always be empty here because the schedule message is still in the
 * inbox at this point, and it would let a resumed session adopt within the TTL.
 */
export function isScheduledFirstStep(payload) {
  if (!payload) return false
  if (payload.turn !== 1 || payload.step !== 1) return false
  const messages = payload.messages
  if (!Array.isArray(messages)) return false
  return messages.some((message) => message?.role === 'user' && message?.source?.kind === 'schedule')
}

// ---------------------------------------------------------------- permission presets (optional)

/** Resolve the permission-preset service lazily; profiles without it simply never inherit. */
export function presetService(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('permissionPresets') : null
    if (!service) return null
    const current = typeof service.current === 'function' ? service.current.bind(service) : null
    const set = typeof service.set === 'function' ? service.set.bind(service) : null
    const resolvePreset = typeof service.resolve === 'function' ? service.resolve.bind(service) : null
    if (!current || !set) return null
    return { current, set, resolve: resolvePreset }
  } catch {
    return null
  }
}

/** The session's current preset name; `custom` and exceptions become an empty string. */
export function effectivePreset(service, session) {
  if (!service) return ''
  try {
    const value = service.current(session)
    if (typeof value !== 'string' || !value || value === 'custom') return ''
    return value
  } catch {
    return ''
  }
}

/** Whether `set()` would accept this preset name. */
export function knownPreset(service, name) {
  if (!service || typeof name !== 'string' || !name || name === 'custom') return false
  if (typeof service.resolve !== 'function') return true
  try {
    return Boolean(service.resolve(name))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- decisions

/** Ratio -> band. Unknown context window means no band. */
export function bandOf(ratio, cfg) {
  if (!Number.isFinite(ratio)) return BAND_NONE
  if (ratio >= cfg.hardRatio) return BAND_HARD
  if (ratio >= cfg.softRatio) return BAND_SOFT
  return BAND_NONE
}

/** Reject nonsense thresholds instead of silently doing nothing. */
export function isValidConfig(cfg) {
  const soft = cfg?.softRatio
  const hard = cfg?.hardRatio
  if (!Number.isFinite(soft) || !Number.isFinite(hard)) return false
  if (!(soft > 0 && soft < 1 && hard > 0 && hard < 1)) return false
  return soft < hard
}

/** Chain names are model-authored; sanitize before they reach a prompt. */
export function cleanChainName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/gu, '').trim().slice(0, 40)
}

// ---------------------------------------------------------------- messages

const DEFAULT_BRIEF =
  '1. Read the handoff document and the repository instructions before acting.\n' +
  "2. Map each task item to the project document that defines it; the project document wins on conflict.\n" +
  '3. State the reconciled scope and acceptance criteria in one line before editing. Stop and ask the user when anything is ambiguous.'

/** Soft and hard nudges. Written as statements and suggestions because they are appended to history. */
export function messageFor(band, ratio, chain, turn) {
  const percent = Math.round(ratio * 1000) / 10
  const where = cleanChainName(chain?.id) ? `chain \`${cleanChainName(chain.id)}\`` : 'this chain'
  const round = Number.isFinite(turn) ? `turn ${turn}` : 'this turn'
  if (band === BAND_SOFT) {
    return (
      `[handoff] Context is at ${percent}% for ${where} (${round}). ` +
      'This is only a nudge: write the current state into the handoff document when convenient; no need to stop what you are doing.'
    )
  }
  return (
    `[handoff] Context is at ${percent}% for ${where} (${round}). ` +
    'When this turn wraps up, consider handing off: update the handoff document → store a baton with handoff_stage → open the next session with schedule_create(target=new_once) → tell the user. ' +
    'Keep the document\'s lessons and task-to-spec mapping current; the next session reconciles them. ' +
    'Ignore this if you are mid-task or the message is stale.'
  )
}

/** The adoption message: identity, what changed about permissions, and the onboarding brief. */
export function adoptMessage(chain, preset, from, brief = '') {
  const chainName = cleanChainName(chain)
  const duty = clampBrief(typeof brief === 'string' && brief.trim() ? brief.trim() : DEFAULT_BRIEF)
  const permission = preset
    ? `Permission: inherited "${preset}" from ${String(from).slice(0, 40)}.`
    : 'Permission: unchanged (preset inheritance is off or not allowed).'
  return (
    `[handoff] This session adopted chain \`${chainName}\` and is now its owner. ${permission} ` +
    'Start by reading the handoff document and the repository instructions; rerun checks yourself instead of trusting summaries.\n\n' +
    '[Before you edit]\n' +
    duty.text
  )
}

// ---------------------------------------------------------------- onboarding brief

/** Cut at code-point boundaries, reserving room for the hint so a later clamp cannot eat it. */
function cutAtCodePoint(text, max) {
  let out = String(text).slice(0, max)
  const last = out.charCodeAt(out.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  return out
}

/** Final length guard for anything injected. */
export function clampBrief(text) {
  const raw = String(text ?? '')
  if (raw.length <= MAX_BRIEF_CHARS) return { text: raw, truncated: false }
  const room = Math.max(1, MAX_BRIEF_CHARS - BRIEF_CUT_HINT.length)
  return { text: cutAtCodePoint(raw, room) + BRIEF_CUT_HINT, truncated: true }
}

/**
 * Read the optional onboarding brief.
 *
 * Returns `{ text, cause, truncated }` where cause is `ok | unset | missing | empty | read-error |
 * bad-encoding | no-cwd`. Bad encoding is treated as missing: this is a hand-maintained text file and
 * silently injecting replacement characters into permanent history is worse than falling back.
 */
export function inspectBrief(cwd, cfg) {
  if (!cwd) return { text: '', cause: 'no-cwd', truncated: false }
  const configured = typeof cfg.obligationsFile === 'string' ? cfg.obligationsFile.trim() : ''
  if (!configured) return { text: '', cause: 'unset', truncated: false }
  const file = isAbsolute(configured) ? configured : join(cwd, configured)
  try {
    if (!existsSync(file)) return { text: '', cause: 'missing', truncated: false }
    let text = readFileSync(file, 'utf8')
    if (text.includes('\uFFFD')) return { text: '', cause: 'bad-encoding', truncated: false }
    text = text.replace(/\r\n?/gu, '\n').trim()
    if (!text) return { text: '', cause: 'empty', truncated: false }
    const max = Number.isFinite(cfg.briefMaxChars) && cfg.briefMaxChars > 0 ? cfg.briefMaxChars : MAX_BRIEF_CHARS
    if (text.length > max) {
      const hint = '… (brief truncated; see the configured obligationsFile)'
      const room = Math.max(1, max - hint.length)
      return { text: cutAtCodePoint(text, room) + hint, cause: 'ok', truncated: true }
    }
    return { text, cause: 'ok', truncated: false }
  } catch {
    return { text: '', cause: 'read-error', truncated: false }
  }
}

/** Convenience wrapper for callers that only need the text. */
export function readBrief(cwd, cfg) {
  return inspectBrief(cwd, cfg).text
}

// ---------------------------------------------------------------- message gate and factory

/** Shape gate for injected messages. A message that fails this is never injected. */
export function isUserMessage(message) {
  return Boolean(
    message &&
      typeof message.id === 'string' &&
      message.id.length > 0 &&
      message.role === 'user' &&
      Array.isArray(message.content) &&
      message.content.length > 0 &&
      message.content.every((part) => part?.type === 'text' && typeof part.text === 'string') &&
      typeof message.source?.kind === 'string',
  )
}

/**
 * Locate the host's official `createUserMessage`. Two environment traps are known: the plugin process
 * has no `DSH_INSTALL_DIR`, and ESM `import()` cannot traverse the asar archive, so resolution uses
 * `createRequire` and `process.resourcesPath`.
 */
export async function loadCreateUserMessage() {
  const bases = []
  if (process.env.DSH_INSTALL_DIR) bases.push(process.env.DSH_INSTALL_DIR)
  if (process.resourcesPath) {
    bases.push(join(process.resourcesPath, 'app.asar', 'dsh'))
    bases.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  for (const base of bases) {
    for (const target of ['@deepseek-ai/dsh-llm', join('..', 'dsh-llm', 'lib', 'index.js')]) {
      try {
        const require = createRequire(join(base, 'package.json'))
        const mod = require(target.startsWith('@') ? target : join(base, target))
        if (typeof mod?.createUserMessage === 'function') return mod.createUserMessage
      } catch {
        // Try the next location.
      }
    }
  }
  return null
}

// ---------------------------------------------------------------- evidence log

/** One evidence line per cross-session action; failures here never affect the action. */
export function logRelay(file, line) {
  if (!file) return
  try {
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    // Logging is best effort.
  }
}

// ---------------------------------------------------------------- plugin

export function apply(ctx, config = {}, deps = {}) {
  const cfg = { ...DEFAULTS, ...config }
  if (cfg.enabled === false) return
  if (!isValidConfig(cfg)) {
    ctx.logger?.warn?.('[infinite-context] invalid thresholds (need 0 < softRatio < hardRatio < 1); plugin not started')
    return
  }

  // ---- tools
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    try {
      const disposer = ctx.tools.register({
        name: 'handoff_register',
        description:
          'Register this session as the owner of a handoff chain. Only a registered session receives context-pressure reminders.',
        parameters: {
          chain: { type: 'string', description: 'Chain name; defaults to "default"' },
          note: { type: 'string', description: 'Optional note stored in the registry' },
        },
        output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
          const session = exec?.agent?.session
          const cwd = session?.header?.cwd
          if (!cwd || !session?.id) throw new Error('session has no working directory')
          const paths = statePaths(cwd, cfg)
          if (isPaused(paths.pause)) throw new Error('handoff is paused: delete PAUSE in the state directory first')
          const chainName = cleanChainName(String(args?.chain ?? '')) || 'default'
          const chain = registerChain(paths.registry, chainName, session.id, args?.note ?? '')
          return { ok: true, chain: chain.id, owner: chain.owner, active: chain.active, stateDir: paths.dir }
        },
      })
      if (typeof disposer === 'function') ctx.effect(() => disposer)
    } catch (error) {
      ctx.logger?.warn?.(`[infinite-context] failed to register handoff_register: ${error?.message ?? error}`)
    }

    try {
      const disposer = ctx.tools.register({
        name: 'handoff_stage',
        description:
          'Store a handoff baton before opening the next session. The next scheduled session adopts the chain and, when enabled, the current permission preset.',
        parameters: {
          chain: { type: 'string', description: 'Chain name; defaults to "default"' },
          note: { type: 'string', description: 'Optional note stored in the baton' },
        },
        output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args, exec) {
          const session = exec?.agent?.session
          const cwd = session?.header?.cwd
          if (!cwd || !session?.id) throw new Error('session has no working directory')
          const paths = statePaths(cwd, cfg)
          if (isPaused(paths.pause)) throw new Error('handoff is paused: delete PAUSE in the state directory first')
          const chainName = cleanChainName(String(args?.chain ?? '')) || 'default'
          const registry = readRegistry(paths.registry)
          const owned = registry.chains?.[chainName]
          if (!owned || owned.active !== true || owned.owner !== session.id) {
            const current = chainForSession(registry, session.id)
            throw new Error(`this session is not the owner of chain "${chainName}" (current: ${current ? current.id : 'none'}); call handoff_register first`)
          }
          const service = presetService(ctx)
          const preset = effectivePreset(service, session)
          const allowed = Array.isArray(cfg.allowedPresets) ? cfg.allowedPresets : []
          if (cfg.inheritPreset && allowed.length === 0) {
            throw new Error('inheritPreset is on but allowedPresets is empty; list the presets you allow or set inheritPreset false')
          }
          let inherited = ''
          if (cfg.inheritPreset && !preset) {
            throw new Error('inheritPreset is on but the current preset is custom or unavailable; cannot stage an inheritable baton')
          }
          if (cfg.inheritPreset && preset && allowed.includes(preset)) inherited = preset
          else if (cfg.inheritPreset && preset && !allowed.includes(preset)) {
            throw new Error(`preset "${preset}" is not in allowedPresets; refusing to stage a baton that would inherit it`)
          }
          const baton = { chain: chainName, from: session.id, note: args?.note ?? '' }
          if (inherited) baton.preset = inherited
          if (cfg.dryRun) {
            logRelay(paths.log, `stage[dry-run] session=${session.id} chain=${chainName} preset=${inherited || '-'} (not written)`)
            return { ok: true, dryRun: true, staged: false, ...baton }
          }
          const saved = writeBaton(paths.baton, baton)
          logRelay(paths.log, `stage session=${session.id} chain=${saved.chain} preset=${saved.preset ?? '-'}`)
          return { ok: true, ...saved }
        },
      })
      if (typeof disposer === 'function') ctx.effect(() => disposer)
    } catch (error) {
      ctx.logger?.warn?.(`[infinite-context] failed to register handoff_stage: ${error?.message ?? error}`)
    }
  }

  const meter = ctx.tokenMeter
  if (!meter || typeof meter.contextPressure !== 'function') return

  const loadFactory = deps.loadFactory ?? loadCreateUserMessage
  let factory = null
  let factoryResolved = false
  let disabled = false
  let consecutiveErrors = 0

  /** session.id -> { band, injected } */
  const state = new Map()
  /** Sessions whose first scheduled step has already been examined. */
  const probed = new Set()

  const buildMessage = async (text) => {
    if (!factoryResolved) {
      factoryResolved = true
      factory = await loadFactory()
      if (!factory) {
        disabled = true
        ctx.logger?.warn?.('[infinite-context] official createUserMessage unavailable; plugin disabled instead of hand-building a message')
        return null
      }
    }
    if (!factory) return null
    let message = null
    try {
      message = factory({ content: [{ type: 'text', text }], source: { kind: 'infinite-context' } })
    } catch (error) {
      ctx.logger?.warn?.(`[infinite-context] message construction failed: ${error?.message ?? error}`)
      return null
    }
    if (!isUserMessage(message)) {
      ctx.logger?.warn?.('[infinite-context] rejected an invalid message shape')
      return null
    }
    return message
  }

  /**
   * Adoption. Returns evidence for `relay.log`; `adopted` is set only when the chain was registered.
   * Preset inheritance is a separate, opt-in decision and never implied by the baton alone.
   */
  const tryAdopt = (session, cwd, paths, payload) => {
    const out = { first: false, baton: false, adopted: null, why: '', brief: null, preset: 'skipped' }
    if (!isScheduledFirstStep(payload)) {
      out.why = 'not-first-scheduled-step'
      return out
    }
    out.first = true
    const baton = readBaton(paths.baton)
    if (!baton) {
      out.why = 'no-baton'
      return out
    }
    out.baton = true
    if (baton.from === session.id) {
      out.why = 'self'
      return out
    }
    if (!batonFresh(baton, Date.now(), cfg.adoptTtlHours)) {
      out.why = 'stale'
      return out
    }
    const registry = readRegistry(paths.registry)
    if (registry?.chains?.[baton.chain]?.owner !== baton.from) {
      out.why = 'owner-mismatch'
      return out
    }

    let presetToSet = ''
    if (baton.preset) {
      if (!cfg.inheritPreset) {
        out.preset = 'inherit-off'
      } else {
        const allowed = Array.isArray(cfg.allowedPresets) ? cfg.allowedPresets : []
        if (allowed.length === 0) {
          out.why = 'no-allowlist'
          return out
        }
        if (!allowed.includes(baton.preset)) {
          out.why = 'preset-not-allowed'
          return out
        }
        const service = presetService(ctx)
        if (!service) {
          out.why = 'no-permission-service'
          return out
        }
        if (!knownPreset(service, baton.preset)) {
          out.why = 'unknown-preset'
          return out
        }
        presetToSet = baton.preset
      }
    }

    out.brief = inspectBrief(cwd, cfg)
    if (cfg.dryRun) {
      out.adopted = { chain: baton.chain, preset: presetToSet, from: baton.from }
      out.why = 'dry-run'
      return out
    }
    if (presetToSet) {
      try {
        presetService(ctx).set(session, presetToSet)
      } catch (error) {
        out.why = `set-failed:${error?.message ?? error}`
        return out
      }
    }
    try {
      registerChain(paths.registry, baton.chain, session.id, presetToSet ? `adopted (inherited ${presetToSet})` : 'adopted')
    } catch (error) {
      out.why = `register-failed:${error?.message ?? error}`
      return out
    }
    const consumed = consumeBaton(paths.baton, session.id)
    if (consumed === 'voided') {
      logRelay(paths.log, `consume-voided session=${session.id} chain=${baton.chain} (rename failed; file voided)`)
    } else if (consumed === false) {
      out.why = 'consume-failed'
      logRelay(paths.log, `consume-failed session=${session.id} chain=${baton.chain} (baton remains; a later session could adopt it)`)
    }
    out.adopted = { chain: baton.chain, preset: presetToSet, from: baton.from }
    return out
  }

  const disposer = ctx.on('agent/pre-step', async (payload, next) => {
    try {
      if (disabled) return next()
      const session = payload?.agent?.session
      const cwd = session?.header?.cwd
      const isWorker = Boolean(session?.header?.parentSession || session?.header?.origin === 'subagent')
      if (!session || !cwd || isWorker) {
        consecutiveErrors = 0
        return next()
      }
      const paths = statePaths(cwd, cfg)
      if (!paths || isPaused(paths.pause)) {
        consecutiveErrors = 0
        return next()
      }

      // Adoption runs before the registry lookup: a freshly scheduled session is not registered yet.
      if (!probed.has(session.id)) {
        probed.add(session.id)
        const relay = tryAdopt(session, cwd, paths, payload)
        if (relay.first || relay.baton) {
          const would = relay.why === 'dry-run' ? 'would-adopt' : 'adopted'
          logRelay(
            paths.log,
            `probe session=${session.id} first=${relay.first} baton=${relay.baton} ` +
              `${would}=${relay.adopted?.preset || '-'} why=${relay.why || 'adopted'} preset=${relay.preset}`,
          )
          if (relay.why === 'dry-run' && relay.brief) {
            const wouldBrief = clampBrief(relay.brief.text)
            logRelay(
              paths.log,
              `brief[dry-run] source=${wouldBrief.text ? 'custom' : 'fallback'} cause=${relay.brief.cause} ` +
                `len=${wouldBrief.text.length} cut=${wouldBrief.truncated || relay.brief.truncated ? 1 : 0}`,
            )
          }
        }
        if (relay.adopted && relay.why !== 'dry-run') {
          const brief = relay.brief ?? inspectBrief(cwd, cfg)
          const finalBrief = clampBrief(brief.text)
          const message = await buildMessage(adoptMessage(relay.adopted.chain, relay.adopted.preset, relay.adopted.from, finalBrief.text))
          if (message) {
            payload.agent.inject(message)
            logRelay(
              paths.log,
              `adopt session=${session.id} chain=${relay.adopted.chain} ` +
                `preset=${relay.adopted.preset || 'unchanged'} brief=${finalBrief.text ? 'custom' : 'fallback'} ` +
                `cause=${brief.cause} len=${finalBrief.text.length} cut=${finalBrief.truncated || brief.truncated ? 1 : 0}`,
            )
          }
          ctx.logger?.info?.(`[infinite-context] adopted chain=${relay.adopted.chain} preset=${relay.adopted.preset || 'unchanged'}`)
        }
      }

      const registry = readRegistry(paths.registry)
      const chain = chainForSession(registry, session.id)
      if (!chain) {
        consecutiveErrors = 0
        return next()
      }

      if (cfg.dryRun) {
        try {
          appendFileSync(paths.dryRunLog, `${new Date().toISOString()} hit session=${session.id} chain=${chain.id} turn=${payload?.turn}\n`, 'utf8')
        } catch {
          // Diagnostics only.
        }
      }

      const { pressureTokens, contextWindow } = meter.contextPressure(session)
      if (!(pressureTokens > 0 && contextWindow > 0)) {
        consecutiveErrors = 0
        return next()
      }

      const ratio = pressureTokens / contextWindow
      let record = state.get(session.id) ?? { band: BAND_NONE, injected: 0 }
      if (ratio < cfg.softRatio * 0.9 && record.band !== BAND_NONE) {
        // Compaction pushed the ratio back down: re-arm so a later climb nudges again.
        record = { band: BAND_NONE, injected: record.injected }
        state.set(session.id, record)
      }

      const band = bandOf(ratio, cfg)
      const limit = Number.isFinite(cfg.maxPerSession) && cfg.maxPerSession > 0 ? cfg.maxPerSession : MAX_PER_SESSION
      if (band > record.band && record.injected < limit) {
        if (band === BAND_HARD && cfg.autoStageBaton && !cfg.dryRun) {
          const service = presetService(ctx)
          const preset = effectivePreset(service, session)
          const allowed = Array.isArray(cfg.allowedPresets) ? cfg.allowedPresets : []
          if (!cfg.inheritPreset || (preset && allowed.includes(preset))) {
            try {
              const baton = writeBaton(paths.baton, { chain: chain.id, from: session.id, ...(preset ? { preset } : {}) })
              logRelay(paths.log, `autostage session=${session.id} chain=${baton.chain} preset=${baton.preset ?? '-'}`)
            } catch {
              // A failed baton never blocks the reminder.
            }
          }
        }

        const message = await buildMessage(messageFor(band, ratio, chain, payload?.turn))
        if (!message) {
          consecutiveErrors = 0
          return next()
        }
        if (cfg.dryRun) {
          state.set(session.id, { band, injected: record.injected + 1 })
          try {
            appendFileSync(
              paths.dryRunLog,
              `${new Date().toISOString()} session=${session.id} ratio=${(ratio * 100).toFixed(1)}% band=${band} chain=${chain.id}\n`,
              'utf8',
            )
          } catch {
            // Diagnostics only.
          }
          ctx.logger?.info?.(`[infinite-context][dry-run] ${(ratio * 100).toFixed(1)}% band=${band}`)
        } else {
          payload.agent.inject(message)
          state.set(session.id, { band, injected: record.injected + 1 })
          ctx.logger?.info?.(`[infinite-context] ${(ratio * 100).toFixed(1)}% band=${band}`)
        }
      } else {
        state.set(session.id, { band: record.band, injected: record.injected })
      }
      consecutiveErrors = 0
    } catch (error) {
      consecutiveErrors += 1
      ctx.logger?.warn?.(`[infinite-context] exception ${consecutiveErrors}: ${error?.message ?? error}`)
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        disabled = true
        ctx.logger?.warn?.('[infinite-context] disabled after repeated exceptions (restart the host to reset)')
      }
    }
    return next()
  })

  ctx.effect(() => disposer)
}
