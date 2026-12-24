export type Input = { axes: number[]; buttons: number[] }
export type Stick = "roll" | "pitch" | "yaw" | "throttle"
export type StickRule = { axis: number; low: number; center: number; high: number }
export type SwitchRule =
  | { axis: number; off: number; on: number; momentary?: boolean }
  | { button: number; rest: 0 | 1; momentary?: boolean }
export type Profile = { sticks: Record<Stick, StickRule>; switches: Record<string, SwitchRule>; deadzone?: number }
export type Reading = Record<Stick, number> & { switches: Record<string, number> }

export const STICKS: Stick[] = ["roll", "pitch", "yaw", "throttle"]

const stick = (axis: number, direction = 1): StickRule => ({ axis, low: -direction, center: 0, high: direction })
const press = (button: number): SwitchRule => ({ button, rest: 0, momentary: true })

export const standardGamepad: Profile = {
  sticks: { roll: stick(2), pitch: stick(3, -1), yaw: stick(0), throttle: stick(1, -1) },
  switches: { arm: press(0), reset: press(1), mode: press(2), camera: press(3) },
  deadzone: 0.1,
}

export const djiSticks: Profile = {
  sticks: { roll: stick(0), pitch: stick(1), throttle: stick(2), yaw: stick(3) },
  switches: {},
  deadzone: 0.02,
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const known = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && Math.abs(value) <= 1.05

function position(rule: StickRule, input: Input) {
  const value = input.axes[rule.axis]
  if (!known(value)) return null
  const up = (value - rule.center) / (rule.high - rule.center)
  return clamp(up >= 0 ? up : (rule.center - value) / (rule.low - rule.center), -1, 1)
}

function soften(value: number, deadzone: number) {
  return (Math.sign(value) * Math.max(0, Math.abs(value) - deadzone)) / (1 - deadzone)
}

function place(rule: SwitchRule, input: Input) {
  if ("button" in rule) return (input.buttons[rule.button] ?? 0) > 0.5 === (rule.rest === 0) ? 1 : -1
  const value = input.axes[rule.axis]
  return known(value) ? clamp(((value - rule.off) / (rule.on - rule.off)) * 2 - 1, -1, 1) : -1
}

export class Reader {
  profile: Profile
  steps: Record<string, number>
  #levels: Record<string, number> = {}
  #held: Record<string, boolean> = {}

  constructor(profile: Profile, steps: Record<string, number> = {}) {
    this.profile = profile
    this.steps = steps
  }

  read(input: Input): Reading {
    const { sticks, switches, deadzone = 0.02 } = this.profile
    const value = (name: Stick) => soften(position(sticks[name], input) ?? 0, deadzone)
    return {
      roll: value("roll"),
      pitch: value("pitch"),
      yaw: value("yaw"),
      throttle: ((position(sticks.throttle, input) ?? -1) + 1) / 2,
      switches: Object.fromEntries(
        Object.entries(switches).map(([name, rule]) => [name, this.#switch(name, rule, input)])
      ),
    }
  }

  release(name: string) {
    this.#levels[name] = 0
  }

  #switch(name: string, rule: SwitchRule, input: Input) {
    const now = place(rule, input)
    const steps = this.steps[name]
    if (!rule.momentary || !steps) return now
    const held = now > 0
    if (held && !this.#held[name]) this.#levels[name] = ((this.#levels[name] ?? 0) + 1) % steps
    this.#held[name] = held
    return ((this.#levels[name] ?? 0) / (steps - 1)) * 2 - 1
  }
}
