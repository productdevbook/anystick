import { test } from "node:test"
import assert from "node:assert/strict"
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
          interfaceNumber: 0,
          alternate: {
            interfaceClass: 255,
            interfaceSubclass: 67,
            interfaceProtocol: 1,
            endpoints: ["in", "out"].map((direction) => ({ direction, type: "bulk", endpointNumber: 1 })),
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
      assert.equal(id, 0)
    },
    async transferOut(id, bytes) {
      sent.push(Buffer.from(bytes).toString("hex"))
      return { status: "ok", bytesWritten: bytes.length }
    },
    async transferIn() {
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
    (u) => (u.configuration.interfaces[0].interfaceNumber = 1),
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
