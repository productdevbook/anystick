import assert from "node:assert/strict"
import { test } from "node:test"
import { Controllers } from "../src/index.ts"
import { describe, reader } from "../src/hid.ts"

const axes = (reportSize: number, ...ids: number[]) => ({
  reportSize,
  reportCount: ids.length,
  logicalMinimum: 0,
  logicalMaximum: 2 ** reportSize - 1,
  usages: ids.map((id) => 0x10000 + id),
})
const buttons = (count: number) => ({
  reportSize: 1,
  reportCount: count,
  logicalMinimum: 0,
  logicalMaximum: 1,
  usageMinimum: 0x90001,
  usageMaximum: 0x90000 + count,
})
const bytes = (...values: number[]) => new DataView(new Uint8Array(values).buffer)

test("EdgeTX description with 24 buttons before 8 little-endian axes", () => {
  const decode = reader([
    {
      reportId: 0,
      items: [
        buttons(24),
        {
          ...axes(16, 48, 49, 50, 51, 52, 53, 54, 54),
          logicalMaximum: 2048,
        },
      ],
    },
  ])
  const input = decode(bytes(1, 0, 128, 0, 0, 0, 4, 0, 8, 0, 2, 0, 6, 0, 3, 0, 5, 0, 1), 0)!
  assert.deepEqual(input.axes, [-1, 0, 1, -0.5, 0.5, -0.25, 0.25, -0.75])
  assert.deepEqual(input.buttons, [1, ...Array(22).fill(0), 1])
})

test("signed ten-bit axes starting at bit three, padding and a sliced view", () => {
  const decode = reader([
    {
      reportId: 1,
      items: [
        { ...buttons(3), isConstant: true },
        { ...axes(10, 48, 49), logicalMinimum: -512, logicalMaximum: 511 },
        buttons(1),
      ],
    },
  ])
  assert.equal(decode(bytes(1, 2), 1), null)
  assert.deepEqual(decode(new DataView(new Uint8Array([0, 7, 240, 191]).buffer, 1), 1), { axes: [-1, 1], buttons: [1] })
  assert.equal(decode(bytes(248, 31, 0), 1)!.axes[0], (511 / 1023) * 2 - 1)
})

test("gamepad hat supports diagonals and neutral without shifting buttons", () => {
  const decode = reader([
    { reportId: 0, items: [{ ...axes(4, 57), logicalMinimum: 1, logicalMaximum: 8, hasNull: true }, buttons(4)] },
  ])
  assert.deepEqual(decode(bytes(0x82), 0)!.buttons, [1, 1, 0, 0, 0, 0, 0, 1])
  assert.deepEqual(decode(bytes(8), 0)!.buttons, [1, 0, 0, 1, 0, 0, 0, 0])
  assert.deepEqual(decode(bytes(0), 0)!.buttons, Array(8).fill(0))
})

const inputReports = [
  { reportId: 7, items: [axes(8, 48, 49)] },
  { reportId: 2, items: [buttons(2)] },
]
const collections = [{ usagePage: 1, usage: 4, inputReports }]

test("report IDs update their own fields and ignore unrelated reports", () => {
  const decode = reader(describe(collections))
  assert.equal(decode(bytes(255), 3), null)
  const first = decode(bytes(0, 255), 7)
  assert.deepEqual(decode(bytes(2), 2), { axes: [-1, 1], buttons: [0, 1] })
  assert.deepEqual(first, { axes: [-1, 1], buttons: [0, 0] })
  assert.deepEqual(decode(bytes(255, 0), 7), { axes: [1, -1], buttons: [0, 1] })
})

test("permitted joysticks reopen, take priority, release and pair again", async () => {
  const device = Object.assign(new EventTarget(), {
    collections,
    vendorId: 1,
    productId: 2,
    productName: "Flight stick",
    opened: false,
    async open() {
      this.opened = true
    },
  })
  const hid = Object.assign(new EventTarget(), {
    async getDevices() {
      return [device]
    },
    async requestDevice({ filters }) {
      assert.equal(filters.length, 4)
      return [device]
    },
  })
  Object.defineProperties(navigator, {
    hid: { value: hid, configurable: true },
    getGamepads: {
      value: () => [{ index: 0, connected: true, id: "1-2-Flight stick", axes: [0], buttons: [] }],
      configurable: true,
    },
  })
  try {
    const controllers = new Controllers(() => {})
    controllers.start()
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(device.opened)
    let count = 0
    const off = controllers.onReport((_, id) => {
      assert.equal(id, 7)
      count++
    })
    const send = () => device.dispatchEvent(Object.assign(new Event("inputreport"), { reportId: 7, data: bytes(1, 2) }))
    send()
    controllers.poll()
    assert.equal(controllers.devices.length, 2)
    assert.equal(controllers.active?.source, "hid")
    hid.dispatchEvent(Object.assign(new Event("disconnect"), { device }))
    controllers.poll()
    assert.equal(controllers.active?.source, "gamepad")
    await controllers.pairHid()
    send()
    off()
    send()
    assert.equal(count, 2)
  } finally {
    delete navigator.hid
    delete navigator.getGamepads
  }
})

test("unsigned 32-bit ranges and button arrays", () => {
  const decode = reader([
    {
      reportId: 0,
      items: [
        { ...axes(32, 48), logicalMaximum: -1 },
        { ...buttons(2), isArray: true, logicalMinimum: 1, logicalMaximum: 3, usageMaximum: 0x90003, reportSize: 4 },
      ],
    },
  ])
  assert.deepEqual(decode(bytes(255, 255, 255, 255, 0x31), 0), { axes: [1], buttons: [1, 0, 1] })
  assert.deepEqual(decode(bytes(0, 0, 0, 0, 0x02), 0), { axes: [-1], buttons: [0, 1, 0] })
})
