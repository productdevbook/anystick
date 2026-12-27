import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { frame, FrameDecoder, serialControls, serialInput } from "../src/dji.ts"
import { djiSticks, Reader } from "../src/index.ts"
import captures from "./captures.json" with { type: "json" }
import { RC2Decoder, readSticks, djiInput } from "../src/screen-protocol.ts"

test("only 06/01 queries, with rolling sequence and checksum", () => {
  assert.equal(Buffer.from(readSticks(0x34eb)).toString("hex"), "550d04330a06eb344006017424")
  assert.equal(Buffer.from(readSticks(0x34ec)).toString("hex"), "550d04330a06ec34400601a814")
})

test("identify RC331 broadcasts without interpreting them as axes", () => {
  const d = new RC2Decoder()
  const heartbeat = Buffer.from("554d04a80d2a01004000817263333331" + "00".repeat(59) + "7e41", "hex")
  assert.equal(d.push(heartbeat)[0].raw, undefined)
  assert.equal(d.seenRC331, true)
})

test("reject invalid channel IDs even with correct CRC", () => {
  const d = new RC2Decoder()
  const frame = Buffer.from("5520047b060a0100800601000004010004020004030004040004050004075374", "hex")
  assert.equal(d.push(frame)[0].raw, undefined)
  assert.equal(d.rejected, 1)
})

test("map DJI neutral and full deflection without inventing buttons", () => {
  assert.deepEqual(djiInput([364, 1024, 1684, 1024, 1024, 364]), { axes: [-1, 0, 1, 0, 0, -1], buttons: [] })
})

if (process.env.RC2_CAPTURE)
  test("replay all 1331 captured payloads in fragmented USB reads", () => {
    const stream = readFileSync(process.env.RC2_CAPTURE)
    const d = new RC2Decoder()
    const frames = []
    for (let i = 0; i < stream.length; i += 71) frames.push(...d.push(stream.subarray(i, i + 71)))
    assert.equal(frames.length, 1331)
    assert.equal(d.rejected + d.badChecksums, 0)
    for (const [i, f] of frames.entries()) {
      assert.equal(f.sequence, 0x34eb + i)
      assert.deepEqual(
        f.raw,
        Array.from({ length: 6 }, (_, j) => stream.readUInt16LE(i * 32 + 12 + 3 * j))
      )
    }
    for (let j = 0; j < 6; j++) {
      const values = frames.map((f) => f.raw[j])
      assert.equal(Math.min(...values), 364)
      assert.equal(Math.max(...values), 1684)
    }
  })

if (process.env.RCN3_CAPTURE)
  test("Mac RC-N3 measured channel values through the serial decoder", async () => {
    const rows = readFileSync(process.env.RCN3_CAPTURE, "utf8").trim().split(/\r?\n/).slice(1)
    assert.equal(rows.length, 20627)
    const extrema = Array.from({ length: 5 }, () => [Infinity, -Infinity])
    for (const row of rows) {
      const values = row.split(",").slice(1).map(Number)
      const { axes } = serialInput(serialReply(values))
      axes.forEach((axis, i) => {
        assert.equal(axis, (values[i] - 1024) / 660)
        extrema[i] = [Math.min(axis, extrema[i][0]), Math.max(axis, extrema[i][1])]
      })
    }
    assert.deepEqual(extrema, Array(5).fill([-1, 1]))
  })

function serialReply(values: number[]) {
  const payload = Buffer.alloc(25)
  values.forEach((v, i) => payload.writeUInt16LE(v, 2 + i * 3))
  return frame(6, 10, 128, 6, 1, [...payload])
}

test("measured RC 2 and RC-N3 sweeps through the DJI profile", () => {
  const decoder = new RC2Decoder()
  const stream = Buffer.concat(
    Object.values(captures.rc2).map((hex, i) => frame(6, 10, 128, 6, 1, [...Buffer.from(hex, "hex")], i))
  )
  const frames = []
  for (let i = 0; i < stream.length; i += 71) frames.push(...decoder.push(stream.subarray(i, i + 71)))
  assert.equal(frames.length, 13)
  assert.equal(decoder.rejected + decoder.badChecksums, 0)
  const screen = frames.map((f) => djiInput(f.raw))
  const serial = Object.values(captures.rcn3).map((values) => serialInput(serialReply(values)))
  const reader = new Reader(djiSticks)
  for (const inputs of [screen, serial]) {
    const readings = inputs.map((input) => reader.read(input))
    assert.deepEqual(readings[0], { roll: 0, pitch: 0, throttle: 0.5, yaw: 0, switches: {} })
    for (const i of inputs[0].axes.keys()) {
      const values = inputs.map((input) => input.axes[i])
      assert.equal(Math.max(...values), 1)
      assert.equal(Math.min(...values), -1)
    }
    assert.equal(Math.min(...readings.map((r) => r.throttle)), 0)
    assert.equal(Math.max(...readings.map((r) => r.throttle)), 1)
    assert.equal(readings[1].throttle, 1)
    assert.equal(readings[3].yaw, 1)
    assert.equal(readings[5].pitch, 1)
  }
  assert.equal(reader.read(screen[8]).roll, 1)
  assert.equal(reader.read(serial[7]).roll, 1)
})

test("complete RC-N3 button frames including both RTH states and each slider position", () => {
  const decoder = new FrameDecoder()
  const stream = Buffer.from([...Object.values(captures.labelled), ...Object.values(captures.slider)].join(""), "hex")
  const controls = decoder.push(stream).map(serialControls)
  assert.equal(decoder.badChecksums, 0)
  assert.deepEqual(
    controls.map((c) => c.mode),
    [0, 0, 0, 0, 0, 0, 0, -1, 1, 1]
  )
  assert.deepEqual(
    controls.map((c) => c.buttons.join("")),
    ["0000", "1000", "0100", "0010", "0010", "0010", "0001", "1000", "0000", "0001"]
  )
})

test("small overshoots clamp, implausible readings and unrelated replies never become input", () => {
  const payload = Buffer.from(captures.rc2[3], "hex")
  payload.writeUInt16LE(357, 1)
  payload.writeUInt16LE(1685, 4)
  const d = new RC2Decoder()
  const packet = (src = 6, dst = 10, type = 128) => frame(src, dst, type, 6, 1, [...payload])
  assert.deepEqual(djiInput(d.push(packet())[0].raw).axes, [-1, 1, 0, 0, 0, 0])
  assert.equal(d.push(packet(6, 10, 64))[0].raw, undefined)
  assert.equal(d.push(frame(6, 10, 128, 0, 1, [...payload]))[0].raw, undefined)
  assert.equal(
    serialInput(frame(6, 10, 128, 6, 0x26, Array.from(serialReply([1024, 1024, 1024, 1024, 1024]).slice(11, -2)))),
    null
  )
  assert.equal(serialInput(frame(10, 6, 64, 6, 1)), null)
  payload.writeUInt16LE(65535, 1)
  assert.equal(d.push(packet())[0].raw, undefined)
  assert.equal(serialInput(packet()), null)
  assert.equal(serialInput(serialReply([0, 1024, 1024, 1024, 1024])), null)
})

test("RM330 rejects malformed calibration and ADC counts", () => {
  const d = new RC2Decoder()
  for (const [command, length] of [
    [0x38, 37],
    [0xf5, 13],
  ]) {
    const payload = Array(length).fill(255)
    payload[0] = 0
    const [f] = d.push(frame(6, 10, 128, 6, command, payload))
    assert.equal(f.calibration, undefined)
    assert.equal(f.counts, undefined)
  }
  assert.equal(d.rejected, 2)
})

test("header bytes no capture proves for every remote do not reject sticks", () => {
  const sticks = serialReply(captures.rcn3[4171]).slice(11, -2)
  const payload = [...Buffer.from(captures.rc2[412], "hex")]
  for (const [source, target, type, status] of [
    [7, 10, 128, 0],
    [6, 2, 128, 0],
    [6, 10, 192, 0],
    [6, 10, 128, 1],
  ]) {
    const bytes = frame(source, target, type, 6, 1, [status, ...sticks.slice(1), 0, 0])
    assert.deepEqual(serialInput(bytes)?.axes, [0, 0, 1, 0, 0])
    const [found] = new RC2Decoder().push(frame(source, target, type, 6, 1, [status, ...payload.slice(1), 0]))
    assert.equal(found.raw[2], 1684)
  }
  assert.deepEqual(serialInput(frame(6, 10, 0, 6, 1, [...sticks]))?.axes, [0, 0, 1, 0, 0])
  assert.deepEqual(serialInput(frame(6, 10, 128, 6, 1, payload))?.axes, [0, 0, 1, -19 / 660, 0])
  assert.deepEqual(serialInput(serialReply([200, 1900, 1024, 1024, 1024]))?.axes, [-1, 1, 0, 0, 0])
})

test("RC-N buttons held together keep the slider and each other", () => {
  const bytes = Buffer.from(captures.labelled[22713], "hex").subarray(11, -2)
  bytes[18] = 0x64
  assert.deepEqual(serialControls(frame(6, 10, 128, 6, 0x27, [...bytes])), { mode: 0, buttons: [1, 1, 0, 0] })
})

test("one bad RM330 calibration triple does not lose the other channels", () => {
  const payload = Buffer.from("00eb01f707720e8e01d4071f0edf010908560ebe01c007340efd01c7081c0edd018b08250e", "hex")
  payload.writeUInt16LE(65535, 3)
  const [{ calibration }] = new RC2Decoder().push(frame(6, 10, 128, 6, 0x38, [...payload]))
  assert.deepEqual(calibration.slice(0, 2), [
    [410, 2048, 3686],
    [398, 2004, 3615],
  ])
})
