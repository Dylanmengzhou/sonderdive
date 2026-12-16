// npm run build:mac
// swiftc -swift-version 5 mac/ComputerFixture.swift -o mac/bin/computer-fixture
// node mac/verify-computer-native.js [--precision] [--pace=1.5]
// Precision mode requires all vertices of a 12 x 12 point closed path in order.
// Use an idle Mac. A foreground test window receives a drag, one letter and
// a left-arrow key. Esc or physical input aborts. No mic, network or planner.
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { Bridge, root } from './bridge.js'

const {
  values: { precision, pace },
} = parseArgs({
  options: { precision: { type: 'boolean', default: false }, pace: { type: 'string', default: '1' } },
})
const inputPace = Number(pace)
if (!Number.isFinite(inputPace) || inputPace < 1) throw Error('Expected --pace >= 1')

process.umask(0o077)
const directory = await mkdtemp(join(tmpdir(), 'terra-input-'))
const native = new Bridge(true)
const cancel = new AbortController()
const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(30000)])
const abort = () => cancel.abort(Error('interrupted'))
const assert = (value) => {
  if (!value) throw Error('fixture check failed')
}
let fixture,
  pending,
  geometry,
  sceneToken,
  screenToken,
  recording = false,
  cleaning = false
let stage = 'permissions'
const interrupted = new Promise((_, reject) => {
  signal.addEventListener(
    'abort',
    () => {
      native.send({ op: 'cancelComputer' })
      reject(signal.reason)
    },
    { once: true },
  )
})
process.once('SIGINT', abort)
process.once('SIGTERM', abort)
native.on('event', ({ event }) => {
  if (['recordError', 'stop', 'takeover', 'quit', 'toggle'].includes(event)) abort()
})
native.once('closed', () => {
  if (!cleaning) abort()
})

function receive(event) {
  signal.throwIfAborted()
  assert(!pending)
  const { promise, resolve } = Promise.withResolvers()
  pending = { event, resolve }
  return promise
}

function launch() {
  const ready = receive('ready')
  fixture = spawn('mac/bin/computer-fixture', precision ? ['--precision'] : [], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  fixture.once('error', abort)
  fixture.stdin.on('error', () => {
    if (!cleaning) abort()
  })
  fixture.once('exit', () => {
    if (!cleaning) abort()
  })
  createInterface({ input: fixture.stdout }).on('line', (line) => {
    if (cleaning) return
    try {
      const data = JSON.parse(line)
      if (data.event !== pending?.event) return abort()
      const expected = pending
      pending = undefined
      expected.resolve(data)
    } catch {
      abort()
    }
  })
  return ready
}

async function pin() {
  const proof = receive('geometry')
  fixture.stdin.write('check\n')
  const board = await proof
  geometry ??= board
  assert(isDeepStrictEqual(board, geometry) && board.width > 0 && board.height > 0)
  assert(Number.isSafeInteger(board.window) && board.window > 0)
  assert(Array.isArray(board.path) && board.path.length === (precision ? 5 : 3))
  const scene = await native.ask('scene')
  sceneToken ??= scene.token
  assert(
    scene.pid === fixture.pid &&
      scene.token === sceneToken &&
      scene.token.startsWith(fixture.pid + ':' + board.window + ':'),
  )
  signal.throwIfAborted()
}

function checkJpeg(frame) {
  const b = Buffer.from(frame.jpeg, 'base64')
  assert(b.readUInt16BE(0) === 0xffd8 && b.readUInt16BE(b.length - 2) === 0xffd9)
  for (let i = 2; i + 9 < b.length;) {
    assert(b[i++] === 255)
    const marker = b[i++],
      size = b.readUInt16BE(i)
    assert(size >= 2 && i + size <= b.length && marker !== 0xda)
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      assert(b.readUInt16BE(i + 3) === frame.height && b.readUInt16BE(i + 5) === frame.width)
      return
    }
    i += size
  }
  throw Error('missing frame dimensions')
}

let sequence = 0
async function capture(preview = false) {
  signal.throwIfAborted()
  const frame = await native.ask('computerFrame', { preview })
  screenToken ??= frame.token
  assert(frame.pid === fixture.pid && frame.displayID === geometry.displayID)
  assert(frame.token === screenToken && frame.token.endsWith(':' + fixture.pid + ':' + geometry.window))
  assert(Number.isSafeInteger(frame.seq) && frame.seq >= sequence && frame.seq > 0)
  sequence = frame.seq
  assert(frame.width > 0 && frame.height > 0)
  checkJpeg(frame)
  return frame
}

async function dispatch(action, frame) {
  await pin()
  const { pid, displayID, width, height } = frame
  assert(fixture.exitCode === null && !fixture.signalCode && (await native.ask('front')).pid === pid)
  signal.throwIfAborted()
  const received = receive(action.op)
  const result = await native.ask('computer', { pid, displayID, width, height, action, inputPace })
  assert(result.ok && result.posted && result.events >= 2)
  return received
}

async function run() {
  const permissions = await native.ask('permissions')
  assert(permissions.ax && permissions.screen)
  signal.throwIfAborted()
  stage = 'fixture'
  await launch()
  await pin()
  stage = 'recordStart'
  recording = true
  await native.ask('recordStart', { directory })
  stage = 'computerFrame'
  const full = await capture()
  const small = await capture(true)
  assert(Math.max(full.width, full.height) <= 1440)
  assert(small.width <= 640 && small.height <= 480 && small.width < full.width)
  const scale = Math.min(1, 640 / full.width, 480 / full.height)
  assert(small.width === Math.round(full.width * scale) && small.height === Math.round(full.height * scale))
  const points = geometry.path.map(([x, y]) => {
    assert(x > 0 && y > 0 && x < geometry.width && y < geometry.height)
    return [Math.round((x * full.width) / geometry.width), Math.round((y * full.height) / geometry.height)]
  })
  stage = 'drag'
  const drag = await dispatch({ op: 'drag', points }, full)
  assert(drag.samples >= 2)
  if (precision) {
    stage = 'closed path'
    assert(isDeepStrictEqual(points[0], points.at(-1)) && drag.waypoints === points.length)
  }
  stage = 'type'
  await dispatch({ op: 'type', text: 'v' }, await capture())
  stage = 'key'
  await dispatch({ op: 'key', key: 'left' }, await capture())
  stage = 'updated frame'
  let next
  for (let i = 0; i < 24; i++) {
    await sleep(70, undefined, { signal })
    next = await capture()
    if (next.seq > small.seq && next.jpeg !== full.jpeg) break
  }
  assert(next.seq > small.seq && next.jpeg !== full.jpeg)
  await pin()
  stage = 'recordStop'
  const summary = await native.ask('recordStop')
  recording = false
  assert(summary.displays.length > 0)
  for (const display of summary.displays) {
    stage = 'recorded display'
    assert(Number.isInteger(display.id))
    const video = join(directory, 'display-' + display.id + '.mp4')
    const file = await stat(video)
    assert(file.isFile() && file.size > 0)
    stage = 'recorded frames'
    const info = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=duration,nb_frames',
          '-of',
          'json',
          video,
        ],
        { encoding: 'utf8' },
      ),
    )
    console.log(JSON.stringify({ reportedMs: display.durationMs, ...info.streams[0] }))
    assert(+info.streams[0].duration > 0 && +info.streams[0].nb_frames > 1)
    assert(display.durationMs > 0 && Math.abs(display.durationMs - 1000 * +info.streams[0].duration) < 100)
  }
  return {
    frame: [full.width, full.height],
    preview: [small.width, small.height],
    sequenceAdvanced: true,
    intermediatePoints: drag.samples,
    inputPace,
    ...(precision ? { closedPathWaypoints: drag.waypoints } : {}),
    typed: true,
    key: true,
    recorded: true,
  }
}

async function close(child, stop) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit').catch(() => {})
  stop()
  const timeout = setTimeout(() => child.kill(), 1500)
  try {
    await exited
  } finally {
    clearTimeout(timeout)
  }
}

let result
try {
  result = await Promise.race([run(), interrupted])
} catch {
  process.exitCode = 1
} finally {
  cleaning = true
  native.send({ op: 'cancelComputer' })
  if (recording && native.child.exitCode === null && !native.child.signalCode)
    await native.ask('recordStop').catch(() => {})
  await close(native.child, () => native.close())
  await close(fixture, () => fixture.stdin.end('quit\n'))
  await rm(directory, { recursive: true, force: true })
  process.off('SIGINT', abort)
  process.off('SIGTERM', abort)
}
console.log(
  JSON.stringify(result ? { pass: true, ...result } : { pass: false, stage, interrupted: signal.aborted }),
)
