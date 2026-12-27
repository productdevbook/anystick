import { test } from "node:test"
import assert from "node:assert/strict"
import { Controllers } from "../src/index.ts"
import { frame } from "../src/dji.ts"
import captures from "./captures.json" with { type: "json" }

function port(write) {
  const sent = []
  let input
  return {
    sent,
    opens: 0,
    getInfo: () => ({ usbVendorId: 0x2ca3, usbProductId: 0x1020 }),
    async open(options) {
      this.opens++
      this.closed = false
      assert.deepEqual(options, { baudRate: 115200 })
      this.readable = new ReadableStream({
        start(controller) {
          input = controller
        },
      })
      this.writable = new WritableStream({
        write(bytes) {
          sent.push(bytes[10])
          write?.(bytes, input)
        },
      })
    },
    async close() {
      this.closed = true
    },
  }
}
function setup(t, device) {
  const serial = Object.assign(new EventTarget(), {
    async getPorts() {
      return [device]
    },
    async requestPort({ filters }) {
      assert.deepEqual(filters, [{ usbVendorId: 0x2ca3, usbProductId: 0x1020 }])
      return device
    },
  })
  Object.defineProperty(navigator, "serial", { value: serial, configurable: true })
  t.after(() => {
    delete navigator.serial
  })
  return serial
}
const turn = () => new Promise((resolve) => setImmediate(resolve))

function clock(t) {
  let now = 0
  t.mock.method(performance, "now", () => now)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  return async (ms) => {
    for (; ms > 0; ms--) {
      now++
      t.mock.timers.tick(1)
      await turn()
    }
  }
}

function visibility(t) {
  const doc = Object.assign(new EventTarget(), { hidden: false })
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true })
  t.after(() => {
    delete globalThis.document
  })
  return (visible) => {
    doc.hidden = !visible
    doc.dispatchEvent(new Event("visibilitychange"))
  }
}

function sticks(request, line = 4171) {
  const payload = Buffer.alloc(25)
  captures.rcn3[line].forEach((value, i) => payload.writeUInt16LE(value, 2 + i * 3))
  return frame(6, 10, 128, 6, 1, [...payload], request[6] | (request[7] << 8))
}

function respond(bytes, input) {
  setTimeout(() => {
    if (!input.desiredSize) return
    if (bytes[10] === 1) input.enqueue(sticks(bytes))
    if (bytes[10] === 0x27) {
      const sample = Buffer.from(captures.slider[16747], "hex")
      input.enqueue(frame(6, 10, 128, 6, 0x27, [...sample.subarray(11, -2)], bytes[6] | (bytes[7] << 8)))
    }
  }, 4)
}
const count = (device, command) => device.sent.filter((sent) => sent === command).length

test("RC-N gets simulator mode first, then polls live sticks and buttons without an ACK", async (t) => {
  const tick = clock(t)
  const writes = []
  let finish
  const device = port((bytes, input) => {
    writes.push(bytes)
    if (writes.length === 1) {
      const push = frame(6, 10, 0, 6, 0x26, [1, 2, 3])
      return input.enqueue(push.slice(0, 5))
    }
    if (writes.length > 2) return respond(bytes, input)
    const good = sticks(bytes, 2)
    const bad = good.slice()
    bad[21] ^= 1
    input.enqueue(frame(6, 10, 0, 6, 0x26, [1, 2, 3]).slice(5))
    input.enqueue(bad)
    input.enqueue(good.slice(0, -1))
    finish = () => input.enqueue(good.slice(-1))
  })
  const serial = setup(t, device)
  const failures = []
  const c = new Controllers(
    () => {},
    (e) => failures.push(e.name)
  )
  const session = c.pairSerial()
  await turn()
  assert.deepEqual(device.sent, [0x24, 1])
  assert.deepEqual(writes[0], frame(10, 6, 0x40, 6, 0x24, [1], 0x34eb))
  await tick(20)
  c.poll()
  assert.equal(c.active, null)
  finish()
  await turn()
  c.poll()
  assert.deepEqual(c.active?.input, { axes: [0, 0, 0, 0, 0], buttons: [] })
  assert.deepEqual(device.sent, [0x24, 1, 0x27, 1])
  await tick(10)
  assert.deepEqual(c.active?.input, { axes: [0, 0, 1, 0, 0, -1], buttons: [1, 0, 0, 0] })
  serial.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
  await session
  assert.equal(device.closed, true)
  assert.equal(c.active, null)
  assert.deepEqual(failures, ["DisconnectedError"])
})

test("RC-N that only answers in simulator mode resumes after hiding without another picker", async (t) => {
  const tick = clock(t)
  const show = visibility(t)
  let enabled = false
  let picks = 0
  const device = port((bytes, input) => {
    if (bytes[10] === 0x24) enabled = true
    if (enabled) respond(bytes, input)
  })
  const serial = setup(t, device)
  serial.requestPort = async () => {
    picks++
    return device
  }
  const c = new Controllers(() => {})
  const session = c.pairSerial()
  await turn()
  await tick(5)
  c.poll()
  assert.equal(c.active?.source, "serial")
  show(false)
  await session
  assert.equal(c.active, null)
  assert.equal(device.closed, true)
  enabled = false
  show(true)
  await turn()
  await tick(5)
  c.poll()
  assert.equal(c.active.input.axes[2], 1)
  assert.equal(picks, 1)
  assert.equal(device.opens, 2)
  assert.equal(count(device, 0x24), 2)
  show(false)
  await turn()
})

test("RC-N that drops out of simulator mode while connected is enabled again", async (t) => {
  const tick = clock(t)
  let enabled = false
  const device = port((bytes, input) => {
    if (bytes[10] === 0x24) enabled = true
    if (enabled) respond(bytes, input)
  })
  const serial = setup(t, device)
  const c = new Controllers(() => {})
  const session = c.pairSerial()
  await turn()
  await tick(1500)
  assert.equal(count(device, 0x24), 1)
  enabled = false
  await tick(1400)
  c.poll()
  assert.equal(count(device, 0x24), 2)
  assert.equal(c.active?.source, "serial")
  serial.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
  await session
})

for (const [name, sequence] of [
  ["echoed", (bytes) => bytes[6] | (bytes[7] << 8)],
  ["constant", () => 0x34eb],
  ["unrelated", () => 9],
])
  test(`RC-N with ${name} sequence numbers streams as fast as it answers, late replies included`, async (t) => {
    const tick = clock(t)
    let latency = 4
    let queued = 0
    let deepest = 0
    let busy = Promise.resolve()
    const device = port((bytes, input) => {
      if (bytes[10] !== 1) return
      deepest = Math.max(deepest, ++queued)
      busy = busy.then(async () => {
        await new Promise((resolve) => setTimeout(resolve, latency))
        queued--
        input.enqueue(frame(6, 10, 128, 6, 1, Array.from(sticks(bytes).slice(11, -2)), sequence(bytes)))
      })
    })
    const serial = setup(t, device)
    const c = new Controllers(() => {})
    const session = c.pairSerial()
    await turn()
    await tick(1000)
    c.poll()
    assert.equal(c.active?.source, "serial")
    assert.ok(count(device, 1) >= 190, String(count(device, 1)))
    assert.equal(deepest, 1)
    latency = 120
    await tick(3000)
    c.poll()
    assert.equal(c.active?.source, "serial")
    assert.ok(deepest <= 4, String(deepest))
    serial.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
    await session
  })

test("RC-N that never answers the button request keeps its stick rate", async (t) => {
  const tick = clock(t)
  const device = port((bytes, input) => bytes[10] === 1 && respond(bytes, input))
  const serial = setup(t, device)
  const session = new Controllers(() => {}).pairSerial()
  await turn()
  await tick(2000)
  assert.ok(count(device, 1) >= 380, String(count(device, 1)))
  assert.ok(count(device, 0x27) <= 3)
  serial.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
  await session
})

test("a page that freezes for longer than the timeout keeps its remote", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const device = port()
  const serial = setup(t, device)
  let ended = false
  const session = new Controllers(() => {}).pairSerial().then(() => {
    ended = true
  })
  await turn()
  now = 9000
  t.mock.timers.tick(3000)
  await turn()
  assert.equal(ended, false)
  assert.equal(device.closed, false)
  serial.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
  await session
})

test("a lost serial port reports a disconnect", async (t) => {
  const device = port((bytes, input) => {
    if (bytes[10] === 1) input.error(new DOMException("The device has been lost.", "NetworkError"))
  })
  setup(t, device)
  await assert.rejects(new Controllers(() => {}).pairSerial(), { name: "DisconnectedError" })
  assert.equal(device.closed, true)
})

test("start reopens permitted RC-N on reload and visibility, independent of a silent Log port", async (t) => {
  const tick = clock(t)
  const show = visibility(t)
  const log = port()
  const device = port(respond)
  const unknown = port()
  unknown.getInfo = () => ({ usbVendorId: 0x2ca3, usbProductId: 0x1021 })
  const wrongVendor = port()
  wrongVendor.getInfo = () => ({ usbVendorId: 1, usbProductId: 0x1020 })
  const serial = setup(t, device)
  serial.getPorts = async () => [log, unknown, wrongVendor, device]
  serial.requestPort = assert.fail
  const pad = { index: 0, connected: true, id: "2ca3-1020-duplicate", axes: [0], buttons: [] }
  Object.defineProperty(navigator, "getGamepads", { value: () => [pad], configurable: true })
  t.after(() => {
    delete navigator.getGamepads
  })
  const errors = []
  const c = new Controllers(
    () => {},
    (e) => errors.push(e.name)
  )
  c.start()
  await turn()
  await tick(10)
  c.poll()
  assert.equal(c.active?.source, "serial")
  assert.equal(c.active.key, "serial|DJI RC-N|" + navigator.platform)
  pad.axes[0] = 1
  await tick(250)
  c.poll()
  assert.equal(c.active.source, "serial")
  assert.equal(log.closed, true)
  assert.equal(log.readable.locked || log.writable.locked, false)
  assert.deepEqual(
    c.devices.map((d) => d.source),
    ["serial", "gamepad"]
  )
  show(false)
  assert.equal(c.active, null)
  show(true)
  await turn()
  await tick(10)
  c.poll()
  assert.equal(c.active?.source, "serial")
  assert.equal(c.active.input.axes[2], 1)
  assert.equal(device.opens, 2)
  assert.equal(count(device, 0x24), 2)
  assert.equal(unknown.opens + wrongVendor.opens, 0)
  assert.equal(log.opens, 1)
  assert.equal(count(log, 0x24), 1)
  assert.deepEqual(errors, [])
  show(false)
  await turn()
})

test("echoed requests are not sticks", async (t) => {
  const tick = clock(t)
  const device = port((bytes, input) => input.enqueue(bytes))
  setup(t, device)
  const session = new Controllers(() => {}).pairSerial()
  await turn()
  await tick(250)
  const ended = assert.rejects(session, { name: "NoAnswerError" })
  await tick(3000)
  await ended
  assert.equal(count(device, 0x27), 0)
})

test("silent port times out and releases locks, unrelated products are never opened", async (t) => {
  const tick = clock(t)
  const device = port()
  setup(t, device)
  const c = new Controllers(() => {})
  const session = c.pairSerial()
  await turn()
  const ended = assert.rejects(session, { name: "NoAnswerError" })
  for (let i = 0; i < 12; i++) await tick(250)
  await ended
  assert.deepEqual(device.sent.slice(0, 3), [0x24, 1, 1])
  assert.equal(count(device, 0x24), 3)
  assert.equal(count(device, 0x24) + count(device, 1), device.sent.length)
  const writes = device.sent.length
  await tick(3000)
  assert.equal(device.sent.length, writes)
  assert.equal(device.opens, 1)
  assert.equal(device.readable.locked, false)
  assert.equal(device.writable.locked, false)
  assert.equal(device.closed, true)
  device.getInfo = () => ({ usbVendorId: 0x2ca3, usbProductId: 0x1021 })
  device.open = assert.fail
  await assert.rejects(c.pairSerial(), { name: "NoAnswerError" })
})

test("a blocked serial write cannot keep the session or stream locks alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const device = port()
  const open = device.open.bind(device)
  device.open = async (options) => {
    await open(options)
    device.writable = new WritableStream({ write: () => new Promise(() => {}) })
  }
  setup(t, device)
  const session = new Controllers(() => {}).pairSerial()
  await turn()
  t.mock.timers.tick(3000)
  await assert.rejects(session, { name: "NoAnswerError" })
  assert.equal(device.readable.locked, false)
  assert.equal(device.writable.locked, false)
  assert.equal(device.closed, true)
})
