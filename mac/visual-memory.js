import { isDeepStrictEqual } from 'node:util'
import { analyzeFrame, compareFrames, cropFrame, pathEvidence } from './vision.js'

const ratio = (n) => Math.round(n * 1000) / 1000
const viewOf = ({ pid, displayID, width, height, token }) =>
  JSON.stringify([pid, displayID, width, height, token])
const full = ({ width, height }) => ({ x: 0, y: 0, width, height })
const area = (b) => b.width * b.height
function surround(box, size) {
  const pad = Math.max(24, Math.ceil(Math.max(box.width, box.height) * 0.18))
  const left = Math.max(0, box.x - pad),
    top = Math.max(0, box.y - pad)
  const right = Math.min(size.width, box.x + box.width + pad),
    bottom = Math.min(size.height, box.y + box.height + pad)
  return { x: left, y: top, width: right - left, height: bottom - top }
}
function footprint(paths, frame) {
  let x = Infinity,
    y = Infinity,
    right = 0,
    bottom = 0
  for (const path of paths)
    for (const [u, v] of path) {
      x = Math.min(x, u)
      y = Math.min(y, v)
      right = Math.max(right, u)
      bottom = Math.max(bottom, v)
    }
  return surround({ x, y, width: right - x + 1, height: bottom - y + 1 }, frame)
}

function extract(item, box) {
  if (!item) return
  if (area(box) > 0.6 * area(item.desc)) return { box: full(item.desc), jpeg: item.jpeg }
  const jpeg = cropFrame(item.desc, box)
  return jpeg ? { box, jpeg } : undefined
}

// A bounded set of observations per spoken goal, plus the most useful result
// selected by the model. Only actual screen frames qualify as checkpoints.
export class VisualMemory {
  pace = 1
  recent = []
  returns = 0
  fresh = 0
  // A cursor move may be useful but never proves an effect. Keep a record
  // of each failed return so relabelling a retry cannot bypass recovery.
  repeatsInput(action) {
    if (!this.feedback?.needsChange || this.returns < 2) return false
    const attempts = this.current.attempts ?? []
    return attempts.filter((a) => isDeepStrictEqual(a, action)).length >= 2
  }
  observe(frame, inputs, turn) {
    const view = viewOf(frame)
    const before = this.current
    const next = {
      turn,
      view,
      jpeg: frame.jpeg,
      desc: before?.jpeg === frame.jpeg ? before.desc : analyzeFrame(frame),
    }
    const fallback = { changed: !before || before.view !== view || before.jpeg !== frame.jpeg }
    if (!before || before.view !== view || !before.desc || !next.desc) {
      this.current = next
      this.recent = []
      this.best = next
      this.region = this.feedback = this.alternative = undefined
      this.returns = this.fresh = 0
      this.pace = 1
      return fallback
    }
    if (!inputs.length) {
      // A fresh sample without new input (e.g. loading) cannot erase the
      // evidence that a preceding batch undid a previously observed change.
      if (before.jpeg !== next.jpeg) {
        const delta = compareFrames(before.desc, next.desc, this.region)
        if (this.feedback && !delta.same) {
          // A delayed UI response can arrive after an earlier no-op sample.
          this.feedback = {
            ...this.feedback,
            currentTurn: turn,
            changed: true,
            changedPixels: delta.changedPixels,
            needsChange: false,
            returnedTo: undefined,
          }
          this.current = next
        } else this.current = { ...before, ...next }
      }
      return fallback
    }
    const paths = inputs.filter((a) => a.op === 'drag').map((a) => a.points)
    const delta = compareFrames(before.desc, next.desc)
    let box = full(frame)
    if (paths.length) box = footprint(paths, frame)
    else if (this.region && inputs.every((a) => a.op === 'key')) {
      // Keep tracking the same work area across keyboard operations. If only
      // another area changed, preserve evidence for navigation and focus.
      const local = compareFrames(before.desc, next.desc, this.region)
      if (!local.same || delta.changedPixels < frame.width * frame.height * 0.001) box = this.region
    } else if (delta.box) box = surround(delta.box, frame)
    const diff = compareFrames(before.desc, next.desc, box)
    const trail = pathEvidence(before.desc, next.desc, paths)
    const localMatch = (item) => {
      const cmp = compareFrames(item.desc, next.desc, box)
      return cmp.same || (cmp.difference < 0.0004 && cmp.changedPixels < diff.changedPixels * 0.1)
    }
    const prior = diff.same ? before : this.recent.find(localMatch)
    const repeated = !!prior
    const attempt = inputs[0]
    before.departure = attempt
    if (prior) next.attempts = [...(prior.attempts ?? []), prior.departure].slice(-6)
    if (repeated) {
      this.returns++
      this.fresh = 0
      if (!diff.same) this.alternative = before
    } else if (++this.fresh >= 3) {
      this.returns = 0
      this.alternative = undefined
    }
    if (trail) {
      // Coverage is only an input quality signal. Motion can also legitimately
      // change just the destination, so it must never force a replay.
      const hit = trail.coverage
      this.pace = ratio(
        Math.max(1, Math.min(2.2, hit < 0.7 ? this.pace + 0.45 : hit > 0.88 ? this.pace - 0.2 : this.pace)),
      )
    }
    this.current = next
    this.region = box
    this.recent.unshift(before)
    this.recent.length = Math.min(8, this.recent.length)
    const changed = !diff.same
    this.feedback = {
      region: box,
      changed,
      changedPixels: diff.changedPixels,
      previousTurn: before.turn,
      referenceTurn: this.best.turn,
      currentTurn: turn,
      returnedTo: prior?.turn,
      repeats: this.returns,
      needsChange: repeated,
      retained: this.best.reason,
      ...(trail && {
        pathCoverage: ratio(trail.coverage),
        pathCount: trail.paths.length,
        weakestPath: ratio(Math.min(...trail.paths.map((p) => p.coverage))),
        inputPace: this.pace,
      }),
    }
    return { changed, progress: changed && !repeated && !this.returns, feedback: this.feedback }
  }
  evidence() {
    if (!this.feedback) return
    const b = this.region
    const ref = this.best
    const alternative = this.alternative !== ref ? this.alternative : undefined
    return {
      feedback: { ...this.feedback, referenceTurn: ref.turn, retained: ref.reason },
      reference: extract(ref, b),
      alternative: extract(alternative, b),
      detail: area(b) < area(this.current.desc) * 0.25 ? extract(this.current, b) : undefined,
    }
  }
  assess(report) {
    if (report.better === 'current') {
      this.best = this.current
      this.best.reason = report.evidence
    }
    return this.best.turn
  }
}
