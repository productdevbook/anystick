import type { Input, Profile, Stick, StickRule, SwitchRule } from "./profile.ts"

export type WizardStep =
  | "rest"
  | "throttle-up"
  | "throttle-down"
  | "yaw-right"
  | "pitch-forward"
  | "roll-right"
  | `switch:${string}`
export type WizardState = {
  step: WizardStep
  number: number
  count: number
  release: boolean
  held: number
  profile: Profile | null
}

const STILL = 0.06
const REST_TIME = 700
const HOLD_TIME = 450
const SWITCH_TIME = 700
const usable = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && Math.abs(value) <= 1.05

type Candidate = { kind: "axis" | "button"; index: number; change: number }

export class Wizard {
  #steps: WizardStep[]
  #levels: Record<string, number>
  #at = 0
  #base: Input | null = null
  #steady: { value: number[]; since: number } | null = null
  #candidate: (Candidate & { since: number }) | null = null
  #release: { axis: number; center: number } | null = null
  #sticks: Partial<Record<Stick, StickRule>> = {}
  #switches: Record<string, SwitchRule> = {}
  #held = 0

  constructor(switches: string[] = [], levels: Record<string, number> = {}) {
    this.#levels = levels
    this.#steps = [
      "rest",
      "throttle-up",
      "throttle-down",
      "yaw-right",
      "pitch-forward",
      "roll-right",
      ...switches.map((name) => `switch:${name}` as const),
    ]
  }

  get state(): WizardState {
    const done = this.#at >= this.#steps.length
    return {
      step: this.#steps[Math.min(this.#at, this.#steps.length - 1)],
      number: Math.min(this.#at + 1, this.#steps.length),
      count: this.#steps.length,
      release: this.#release !== null,
      held: this.#held,
      profile: done ? { sticks: this.#sticks as Record<Stick, StickRule>, switches: this.#switches } : null,
    }
  }

  skip() {
    if (this.#at < this.#steps.length && this.state.step.startsWith("switch:")) this.#next()
  }

  feed(input: Input, time: number): WizardState {
    if (this.#at >= this.#steps.length) return this.state
    this.#held = 0
    const step = this.state.step
    if (this.#release) {
      const { axis, center } = this.#release
      if (Math.abs(input.axes[axis] - center) < 0.2) this.#release = null
      return this.state
    }
    if (step === "rest") this.#rest(input, time)
    else if (step === "throttle-up") this.#push("throttle", input, time)
    else if (step === "throttle-down") this.#throttleDown(input, time)
    else if (step === "yaw-right") this.#push("yaw", input, time)
    else if (step === "pitch-forward") this.#push("pitch", input, time)
    else if (step === "roll-right") this.#push("roll", input, time)
    else this.#switch(step.slice("switch:".length), input, time)
    return this.state
  }

  #next() {
    this.#at += 1
    this.#steady = null
    this.#candidate = null
    this.#held = 0
    if (this.#at < this.#steps.length && this.state.step.startsWith("switch:")) this.#base = null
  }

  #still(value: number[], time: number, duration: number) {
    const moved =
      !this.#steady ||
      value.length !== this.#steady.value.length ||
      value.some((entry, index) => Math.abs(entry - this.#steady!.value[index]) > STILL)
    if (moved) this.#steady = { value, since: time }
    this.#held = Math.min(1, (time - this.#steady!.since) / duration)
    return this.#held === 1
  }

  #rest(input: Input, time: number) {
    if (
      !this.#still(
        input.axes.map((value) => (usable(value) ? value : 0)),
        time,
        REST_TIME
      )
    )
      return
    this.#base = { axes: [...input.axes], buttons: [...input.buttons] }
    this.#next()
  }

  #usedAxes() {
    return new Set([
      ...Object.values(this.#sticks).map((rule) => rule.axis),
      ...Object.values(this.#switches).flatMap((rule) => ("axis" in rule ? [rule.axis] : [])),
    ])
  }

  #furthest(input: Input): Candidate | null {
    const used = this.#usedAxes()
    let best: Candidate | null = null
    input.axes.forEach((value, index) => {
      const base = this.#base!.axes[index]
      if (used.has(index) || !usable(value) || !usable(base)) return
      if (!best || Math.abs(value - base) > Math.abs(best.change)) best = { kind: "axis", index, change: value - base }
    })
    return best
  }

  #push(name: Stick, input: Input, time: number) {
    const moved = this.#furthest(input)
    if (!moved || Math.abs(moved.change) < 0.5) {
      this.#steady = null
      return
    }
    const value = input.axes[moved.index]
    if (!this.#still([moved.index, value], time, HOLD_TIME)) return
    const center = this.#base!.axes[moved.index]
    this.#sticks[name] = { axis: moved.index, low: 2 * center - value, center, high: value }
    this.#next()
    if (name !== "throttle") this.#release = { axis: moved.index, center }
  }

  #throttleDown(input: Input, time: number) {
    const { axis, center: base, high } = this.#sticks.throttle!
    const value = input.axes[axis]
    const travel = high - base
    const down = Math.abs(travel) > 1.3 ? Math.abs(value - base) < 0.2 : (base - value) * Math.sign(travel) > 0.5
    if (!down) {
      this.#steady = null
      return
    }
    if (!this.#still([value], time, HOLD_TIME)) return
    this.#sticks.throttle = { axis, low: value, center: (value + high) / 2, high }
    this.#next()
    if (Math.abs(travel) <= 1.3) this.#release = { axis, center: base }
  }

  #switch(name: string, input: Input, time: number) {
    if (!this.#base) {
      this.#base = { axes: [...input.axes], buttons: [...input.buttons] }
      return
    }
    if (!this.#candidate) {
      const axis = this.#furthest(input)
      const taken = new Set(Object.values(this.#switches).flatMap((rule) => ("button" in rule ? [rule.button] : [])))
      const button = input.buttons.findIndex(
        (value, index) => !taken.has(index) && value > 0.5 !== (this.#base!.buttons[index] ?? 0) > 0.5
      )
      if (button >= 0) this.#candidate = { kind: "button", index: button, change: 1, since: time }
      else if (axis && Math.abs(axis.change) > 0.4) this.#candidate = { ...axis, since: time }
      return
    }
    const { kind, index, since } = this.#candidate
    if (kind === "axis" && Math.abs(input.axes[index] - this.#base.axes[index]) > Math.abs(this.#candidate.change))
      this.#candidate.change = input.axes[index] - this.#base.axes[index]
    this.#held = Math.min(1, (time - since) / SWITCH_TIME)
    if (this.#held < 1) return
    if (kind === "button") {
      const rest = this.#base.buttons[index] > 0.5 ? 1 : 0
      this.#switches[name] = { button: index, rest, momentary: (input.buttons[index] > 0.5 ? 1 : 0) === rest }
    } else {
      const off = this.#base.axes[index]
      const momentary = Math.abs(input.axes[index] - off) < 0.2
      const side = off > 0 ? 1 : -1
      this.#switches[name] =
        !momentary && this.#levels[name] > 2
          ? { axis: index, off: side, on: -side }
          : { axis: index, off, on: off + this.#candidate.change, momentary }
    }
    this.#next()
  }
}
