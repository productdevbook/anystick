import assert from "node:assert/strict"
import { test } from "node:test"
import { askForSticks, frame, FrameDecoder, hidInput, serialInput } from "../src/dji.ts"
import { identify, type Input, Reader, standardGamepad, Wizard } from "../src/index.ts"

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")
const near = (value: number, wanted: number) => assert.ok(Math.abs(value - wanted) < 0.03, value + " is not " + wanted)

function pilot(wizard: Wizard, input: Input) {
  let time = 0
  return {
    hold(change: (input: Input) => void, milliseconds = 1000) {
      change(input)
      for (const end = time + milliseconds; time < end; time += 16) wizard.feed(input, time)
    },
  }
}

function learn(order: Record<string, number>, sign: number, springThrottle: boolean) {
  const wizard = new Wizard(["arm", "mode", "reset"], { mode: 3 })
  const input = { axes: [0, 0, 0, 0, -1, -1, 3.28, NaN], buttons: [0, 1, 0] }
  const bottom = springThrottle ? 0 : -sign
  const { hold } = pilot(wizard, input)
  hold((now) => {
    now.axes[order.throttle] = bottom
  })
  hold((now) => {
    now.axes[order.throttle] = sign
  })
  if (springThrottle) {
    hold((now) => {
      now.axes[order.throttle] = 0
    }, 2000)
    assert.equal(wizard.state.step, "throttle-down")
  }
  hold((now) => {
    now.axes[order.throttle] = -sign
  })
  hold((now) => {
    now.axes[order.throttle] = bottom
  })
  for (const name of ["yaw", "pitch", "roll"]) {
    hold((now) => {
      now.axes[order[name]] = 0.95 * sign
    })
    hold((now) => {
      now.axes[order[name]] = 0.01
    })
  }
  hold((now) => {
    now.axes[4] = 1
  })
  hold((now) => {
    now.axes[5] = 0
  })
  hold((now) => {
    now.buttons[2] = 1
  }, 200)
  hold((now) => {
    now.buttons[2] = 0
  })
  return { wizard, input }
}

for (const [name, order] of Object.entries({
  AETR: { roll: 0, pitch: 1, throttle: 2, yaw: 3 },
  TAER: { throttle: 0, roll: 1, pitch: 2, yaw: 3 },
  RETA: { yaw: 0, pitch: 1, throttle: 2, roll: 3 },
})) {
  for (const sign of [1, -1])
    for (const spring of [false, true])
      test(`learns ${name}, direction ${sign}, throttle spring ${spring}`, () => {
        const { profile } = learn(order, sign, spring).wizard.state
        assert.ok(profile)
        for (const [use, axis] of Object.entries(order))
          assert.equal(profile.sticks[use as keyof typeof order].axis, axis)
        const reader = new Reader(profile, { arm: 2, mode: 3 })
        const input: Input = { axes: [0, 0, 0, 0, -1, -1], buttons: [0, 1, 0] }
        input.axes[order.throttle] = -sign
        input.axes[order.pitch] = -0.95 * sign
        let reading = reader.read(input)
        near(reading.throttle, 0)
        near(reading.pitch, -1)
        near(reading.roll, 0)
        assert.deepEqual(reading.switches, { arm: -1, mode: -1, reset: -1 })
        input.axes[order.throttle] = 0
        input.axes[4] = 1
        input.axes[5] = 0
        input.buttons[2] = 1
        reading = reader.read(input)
        near(reading.throttle, 0.5)
        assert.deepEqual(reading.switches, { arm: 1, mode: 0, reset: 1 })
      })
}

test("skips switches but never sticks", () => {
  const wizard = new Wizard(["arm"])
  wizard.skip()
  assert.equal(wizard.state.step, "rest")
})

test("a momentary button toggles and cycles", () => {
  const reader = new Reader(standardGamepad, { arm: 2, mode: 3 })
  const press = (button: number) => {
    const buttons = Array(17).fill(0)
    buttons[button] = 1
    reader.read({ axes: [0, 0, 0, 0], buttons })
    return reader.read({ axes: [0, 0, 0, 0], buttons: Array(17).fill(0) }).switches
  }
  assert.equal(press(0).arm, 1)
  assert.equal(press(0).arm, -1)
  assert.deepEqual([press(2).mode, press(2).mode, press(2).mode], [0, 1, -1])
  press(0)
  reader.release("arm")
  assert.equal(reader.read({ axes: [0, 0, 0, 0], buttons: Array(17).fill(0) }).switches.arm, -1)
})

test("standard gamepad: stick up is positive", () => {
  const reading = new Reader(standardGamepad).read({ axes: [1, -1, -1, -1], buttons: [] })
  assert.deepEqual([reading.yaw, reading.throttle, reading.roll, reading.pitch], [1, 1, -1, 1])
})

test("DJI serial frames", () => {
  assert.equal(hex(askForSticks), "55 0d 04 33 0a 06 eb 34 40 06 01 74 24")
  const payload = Array(25).fill(0)
  ;[364, 1024, 1684, 1354, 1024].forEach((value, index) => {
    payload[2 + index * 3] = value & 0xff
    payload[3 + index * 3] = value >> 8
  })
  const reply = frame(0x06, 0x0a, 0x80, 0x06, 0x01, payload)
  assert.equal(reply.length, 38)
  const broken = reply.slice()
  broken[20] ^= 1
  const stream = [0x55, 0x01, ...broken, ...askForSticks, ...reply]
  const decoder = new FrameDecoder()
  const frames = stream.flatMap((byte) => decoder.push([byte]))
  assert.deepEqual(frames.map(serialInput), [null, { axes: [-1, 0, 1, 0.5, 0], buttons: [] }])
})

test("DJI FPV report", () => {
  const data = new DataView(new ArrayBuffer(13))
  data.setUint8(0, 0x12)
  ;[660, -660, 330, 0, 0].forEach((value, index) => data.setInt16(3 + index * 2, value, true))
  const input = hidInput(data)!
  assert.deepEqual(input.axes, [1, -1, 0.5, 0, 0])
  assert.deepEqual(input.buttons.slice(0, 6), [0, 1, 0, 0, 1, 0])
})

test("reads the ids of Chrome and Firefox", () => {
  assert.deepEqual(identify("EdgeTX Boxer Joystick (Vendor: 1209 Product: 4f54)"), {
    name: "EdgeTX Boxer Joystick",
    vendor: 0x1209,
    product: 0x4f54,
  })
  assert.deepEqual(identify("Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)"), {
    name: "Xbox Wireless Controller",
    vendor: 0x045e,
    product: 0x0b13,
  })
  assert.deepEqual(identify("1209-4f54-EdgeTX Boxer Joystick"), {
    name: "EdgeTX Boxer Joystick",
    vendor: 0x1209,
    product: 0x4f54,
  })
})
