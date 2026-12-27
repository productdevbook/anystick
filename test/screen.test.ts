import { test } from "node:test"
import assert from "node:assert/strict"
import { Controllers } from "../src/index.ts"
import { frame } from "../src/dji.ts"
import captures from "./captures.json" with { type: "json" }
import { connectScreen } from "../src/screen.ts"

const calibration =
  "55320406060aeb3480063800eb01f707720e8e01d4071f0edf010908560ebe01c007340efd01c7081c0edd018b08250ed38f"
const counts = "551a04b1060aec348006f500720e8e01df01340ec7088b0863e6"
function device() {
  const sent = []
  const frames = [calibration, counts]
  return {
    vendorId: 0x2ca3,
    productId: 0x1023,
    sent,
    configuration: {
      interfaces: [
        {
          interfaceNumber: 1,
          alternate: {
            interfaceClass: 255,
            interfaceSubclass: 67,
            interfaceProtocol: 1,
            endpoints: ["in", "out"].map((direction) => ({
              direction,
              type: "bulk",
              endpointNumber: direction === "in" ? 3 : 2,
            })),
          },
        },
      ],
    },
    async open() {
      this.opened = true
    },
    async close() {
      this.opened = false
    },
    async claimInterface(id) {
      assert.equal(id, 1)
    },
    async transferOut(id, bytes) {
      assert.equal(id, 2)
      sent.push(Buffer.from(bytes).toString("hex"))
      return { status: "ok", bytesWritten: bytes.length }
    },
    async transferIn(id, size) {
      assert.equal(id, 3)
      assert.equal(size, 512)
      while (this.opened && frames.length + sent.length <= 2) await new Promise((resolve) => setTimeout(resolve, 2))
      const packet = Uint8Array.from(Buffer.from(frames.shift(), "hex"))
      return { status: "ok", data: new DataView(packet.buffer) }
    },
  }
}

test("RM330 uses its own calibration and reverses the two left axes", async () => {
  const usb = device()
  const abort = new AbortController()
  let result
  await connectScreen(usb, abort.signal, (input) => {
    result = input
    abort.abort()
  })
  assert.deepEqual(result.axes.slice(0, 4), [1, -1, 1, -1])
  assert.equal(usb.opened, false)
  assert.equal(usb.sent[0], "550d04330a06eb344006383688")
  assert.equal(usb.sent.length, 2)
  assert.equal(usb.sent[1].slice(18, 22), "06f5")
})

test("unknown identities and MTP or ADB interfaces receive no commands", async () => {
  for (const edit of [
    (u) => (u.vendorId = 0),
    (u) => (u.productId = 0),
    (u) => (u.configuration.interfaces[0].interfaceNumber = 0),
    (u) => (u.configuration.interfaces[0].alternate.interfaceClass = 6),
    (u) => (u.configuration.interfaces[0].alternate.endpoints[0].endpointNumber = 1),
    (u) => (u.configuration.interfaces[0].alternate.endpoints[1].type = "interrupt"),
    (u) => (u.productId = 0x1021),
    (u) => (u.productId = 0x0047),
    (u) => (u.productId = 0x0064),
    (u) => (u.productId = 0x004b),
    (u) => (u.configuration.interfaces[0].alternate.interfaceSubclass = 66),
  ]) {
    const usb = device()
    edit(usb)
    await assert.rejects(connectScreen(usb, new AbortController().signal, assert.fail), { name: "NoAnswerError" })
    assert.deepEqual(usb.sent, [])
    assert.ok(!usb.opened)
  }
})

test("abort closes blocked input and output pipes without waiting for a response", async () => {
  const usb = device()
  const abort = new AbortController()
  usb.transferIn = usb.transferOut = () => new Promise(() => {})
  const pending = connectScreen(usb, abort.signal, assert.fail)
  await new Promise((resolve) => setTimeout(resolve, 10))
  abort.abort()
  await pending
  assert.equal(usb.opened, false)
})

test("Controllers exposes screen input through the public API and drops it on unplug", async () => {
  const { Controllers, djiSticks } = await import("../src/index.ts")
  const remote = device()
  const usb = Object.assign(new EventTarget(), {
    async requestDevice({ filters }) {
      assert.ok(filters.some((f) => f.productId === remote.productId && f.vendorId === remote.vendorId))
      return remote
    },
  })
  Object.defineProperty(navigator, "usb", { value: usb, configurable: true })
  const controllers = new Controllers(() => {})
  const pending = controllers.pairScreen()
  try {
    for (let i = 0; i < 100 && !controllers.active; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2))
      controllers.poll()
    }
    assert.equal(controllers.active?.source, "usb")
    assert.equal(controllers.active?.preset, djiSticks)
    assert.deepEqual(controllers.active?.input?.axes.slice(0, 4), [1, -1, 1, -1])
  } finally {
    usb.dispatchEvent(Object.assign(new Event("disconnect"), { device: remote }))
    delete navigator.usb
    await pending
  }
  assert.equal(controllers.active, null)
  assert.deepEqual(controllers.devices, [])
})

function rc2() {
  const usb = device()
  usb.productId = 0x1021
  const port = usb.configuration.interfaces[0]
  port.interfaceNumber = 0
  for (const e of port.alternate.endpoints) e.endpointNumber = 1
  usb.claimInterface = async (id) => assert.equal(id, 0)
  usb.transferOut = async (id, bytes) => {
    assert.equal(id, 1)
    usb.sent.push(Buffer.from(bytes).toString("hex"))
    return { status: "ok", bytesWritten: bytes.length }
  }
  usb.transferIn = () => new Promise(() => {})
  return usb
}

function packet(sequence = 0x34eb, line = 3) {
  return frame(6, 10, 128, 6, 1, [...Buffer.from(captures.rc2[line], "hex")], sequence)
}

function transfer(bytes) {
  return { status: "ok", data: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) }
}

test("RC 2 recovers both stalled pipes and handles ZLP, split and coalesced replies", async () => {
  const usb = rc2()
  const abort = new AbortController()
  const halts = []
  usb.clearHalt = async (...args) => halts.push(args)
  const write = usb.transferOut
  usb.transferOut = async () => {
    usb.transferOut = write
    return { status: "stall", bytesWritten: 0 }
  }
  const bytes = Buffer.concat([packet(2, 412), packet(), packet(0x34eb, 412)])
  const chunks = [
    { status: "stall" },
    { status: "ok" },
    transfer(bytes.subarray(0, 0)),
    transfer(bytes.subarray(0, 5)),
    transfer(bytes.subarray(5)),
  ]
  usb.transferIn = async (id, size) => {
    assert.equal(id, 1)
    assert.equal(size, 512)
    return chunks.shift()
  }
  const inputs = []
  await connectScreen(usb, abort.signal, (input) => {
    inputs.push(input)
    abort.abort()
  })
  assert.deepEqual(inputs, [{ axes: [0, 0, 0, 0, 0, 0], buttons: [] }])
  assert.deepEqual(usb.sent, ["550d04330a06eb344006017424"])
  assert.deepEqual(halts.sort(), [
    ["in", 1],
    ["out", 1],
  ])
})

test("an expired request is replaced and delayed replies cannot refresh sticks", async (t) => {
  let now = 0
  t.mock.method(performance, "now", () => now)
  const usb = rc2()
  const abort = new AbortController()
  usb.transferIn = async () => {
    if (now === 0) {
      now = 260
      return transfer(packet(0x34eb, 412))
    }
    while (usb.sent.length < 2) await new Promise((resolve) => setTimeout(resolve, 2))
    return transfer(Buffer.concat([packet(0x34eb, 412), packet(0x34ec)]))
  }
  const inputs = []
  await connectScreen(usb, abort.signal, (input) => {
    inputs.push(input.axes)
    abort.abort()
  })
  assert.deepEqual(inputs, [[0, 0, 0, 0, 0, 0]])
  assert.equal(usb.sent.length, 2)
})

test("typed picker, open and claim errors preserve the original cause and device ownership", async () => {
  const cause = new DOMException("cancelled", "NotFoundError")
  Object.defineProperty(navigator, "usb", {
    configurable: true,
    value: {
      requestDevice: async () => {
        throw cause
      },
    },
  })
  try {
    await assert.rejects(new Controllers(() => {}).pairScreen(), { name: "CancelledError", cause })
  } finally {
    delete navigator.usb
  }
  for (const [stage, reason, name] of [
    ["open", "NetworkError", "DriverError"],
    ["open", "SecurityError", "PermissionError"],
    ["claimInterface", "NetworkError", "BusyError"],
    ["claimInterface", "NotFoundError", "DisconnectedError"],
  ]) {
    const usb = rc2()
    const error = new DOMException("failed", reason)
    usb[stage] = async () => {
      throw error
    }
    await assert.rejects(connectScreen(usb, new AbortController().signal, assert.fail), { name, cause: error })
    assert.deepEqual(usb.sent, [])
    assert.ok(!usb.opened)
  }
  const busy = rc2()
  busy.opened = true
  await assert.rejects(connectScreen(busy, new AbortController().signal, assert.fail), { name: "BusyError" })
  assert.ok(busy.opened)
})

test("watchdog releases blocked USB transfers and repeated stalls fail", async (t) => {
  const usb = rc2()
  usb.transferIn = async () => ({ status: "stall" })
  usb.clearHalt = async () => {}
  await assert.rejects(connectScreen(usb, new AbortController().signal, assert.fail), { name: "NoAnswerError" })
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const blocked = rc2()
  blocked.transferOut = () => new Promise(() => {})
  const session = connectScreen(blocked, new AbortController().signal, assert.fail)
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(5000)
  await assert.rejects(session, { name: "NoAnswerError" })
  assert.equal(blocked.opened, false)
})

test("permitted USB sessions resume after hiding and replug, ignoring HID siblings", async (t) => {
  const turn = () => new Promise((resolve) => setImmediate(resolve))
  let now = 0
  t.mock.method(performance, "now", () => now)
  const remote = rc2()
  const fpv = Object.assign(new EventTarget(), {
    vendorId: 0x2ca3,
    productId: 0x1021,
    productName: "DJI Virtual Joystick",
    collections: [{ usagePage: 0xff00 }],
    async open() {
      this.opened = true
    },
  })
  const usb = Object.assign(new EventTarget(), {
    async getDevices() {
      return [remote, { ...remote, productName: fpv.productName, open: assert.fail }]
    },
    async requestDevice() {
      return remote
    },
  })
  const hid = Object.assign(new EventTarget(), {
    async getDevices() {
      return [fpv]
    },
  })
  const doc = Object.assign(new EventTarget(), { hidden: false })
  const pads = []
  Object.defineProperties(navigator, {
    usb: { value: usb, configurable: true },
    hid: { value: hid, configurable: true },
    getGamepads: { value: () => pads, configurable: true },
  })
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true })
  const errors = []
  const c = new Controllers(
    () => {},
    (e) => errors.push(e.name)
  )
  const event = (name) => usb.dispatchEvent(Object.assign(new Event(name), { device: remote }))
  const show = (visible) => {
    doc.hidden = !visible
    doc.dispatchEvent(new Event("visibilitychange"))
  }
  let answered = 0
  remote.transferIn = async () => {
    if (answered === remote.opens) return new Promise(() => {})
    answered = remote.opens
    const sequence = Buffer.from(remote.sent.at(-1), "hex").readUInt16LE(6)
    return transfer(packet(sequence, answered === 2 ? 412 : 3))
  }
  remote.opens = 0
  remote.open = async () => {
    remote.opens++
    remote.opened = true
  }
  try {
    c.start()
    c.start()
    await turn()
    c.poll()
    assert.equal(c.active?.source, "usb")
    assert.equal(remote.sent.length, 2)
    let ended = false
    const session = c.pairScreen().then(() => {
      ended = true
    })
    await turn()
    assert.equal(ended, false)
    now = 501
    c.poll()
    assert.equal(c.active, null)
    show(false)
    await session
    assert.equal(remote.opened, false)
    usb.requestDevice = assert.fail
    show(true)
    await turn()
    c.poll()
    assert.equal(c.active?.source, "usb")
    assert.equal(c.active.input.axes[2], 1)
    assert.equal(remote.sent.length, 4)
    event("disconnect")
    event("connect")
    await turn()
    assert.equal(remote.sent.length, 6)
    assert.deepEqual(
      remote.sent.map((s) => s.slice(12, 16)),
      ["eb34", "ec34", "ed34", "ee34", "ef34", "f034"]
    )
    assert.deepEqual(errors, ["DisconnectedError"])
    event("disconnect")
    const report = (reportId) =>
      fpv.dispatchEvent(Object.assign(new Event("inputreport"), { reportId, data: new DataView(new ArrayBuffer(13)) }))
    report(0)
    pads.push({ connected: true, index: 0, id: "2ca3-1021-DJI Virtual Joystick", axes: [1, 1, 1, 1], buttons: [] })
    c.poll()
    assert.equal(c.active?.source, "hid")
    assert.deepEqual(
      c.devices.map((d) => d.source),
      ["hid", "gamepad"]
    )
  } finally {
    show(false)
    delete globalThis.document
    delete navigator.usb
    delete navigator.hid
    delete navigator.getGamepads
  }
})

test("only select a known unconfigured USB layout and recheck it before sending", async () => {
  for (const known of [true, false]) {
    const remote = rc2()
    const layout = remote.configuration
    remote.configuration = null
    remote.configurations = [{ configurationValue: 1, interfaces: known ? layout.interfaces : [] }]
    let selected = false
    remote.selectConfiguration = async () => {
      selected = true
      remote.configuration = { interfaces: [] }
    }
    await assert.rejects(connectScreen(remote, new AbortController().signal, assert.fail), { name: "NoAnswerError" })
    assert.equal(selected, known)
    assert.deepEqual(remote.sent, [])
    assert.equal(remote.opened, false)
  }
})

test("RM330 works with foreign sequence numbers, another interface protocol and no calibration", async () => {
  const usb = device()
  usb.configuration.interfaces[0].alternate.interfaceProtocol = 0
  const values = Buffer.from(counts, "hex")
  const inputs = []
  const abort = new AbortController()
  usb.transferIn = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    if (usb.sent.at(-1).slice(18, 22) !== "06f5") return { status: "ok" }
    return transfer(frame(6, 10, 128, 6, 0xf5, [...values.subarray(11, -2)], 7))
  }
  await connectScreen(usb, abort.signal, (input) => {
    if (inputs.push(input.axes) === 20) abort.abort()
  })
  assert.deepEqual(
    inputs[19].slice(0, 4).map((v) => Math.sign(v)),
    [1, -1, 1, -1]
  )
  const asked = usb.sent.filter((s) => s.slice(18, 22) === "06f5").length
  assert.ok(asked >= 20 && asked <= 22)
})

test("a screen that another tab is letting go of is claimed on a later try", async () => {
  const usb = rc2()
  const abort = new AbortController()
  let tries = 0
  usb.claimInterface = async () => {
    if (++tries < 3) throw new DOMException("busy", "NetworkError")
  }
  usb.transferIn = async () => transfer(packet())
  let result
  await connectScreen(usb, abort.signal, (input) => {
    result = input
    abort.abort()
  })
  assert.equal(tries, 3)
  assert.deepEqual(result.axes, [0, 0, 0, 0, 0, 0])
})
