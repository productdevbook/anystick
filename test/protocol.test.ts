import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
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
    const { serialInput } = await import("../src/dji.ts")
    const rows = readFileSync(process.env.RCN3_CAPTURE, "utf8").trim().split(/\r?\n/).slice(1)
    assert.equal(rows.length, 20627)
    const extrema = Array.from({ length: 5 }, () => [Infinity, -Infinity])
    for (const row of rows) {
      const bytes = Buffer.alloc(38)
      bytes[9] = 6
      bytes[10] = 1
      const values = row.split(",").slice(1).map(Number)
      values.forEach((v, i) => bytes.writeUInt16LE(v, 13 + i * 3))
      const { axes } = serialInput(bytes)
      axes.forEach((axis, i) => {
        assert.equal(axis, (values[i] - 1024) / 660)
        extrema[i] = [Math.min(axis, extrema[i][0]), Math.max(axis, extrema[i][1])]
      })
    }
    assert.deepEqual(extrema, Array(5).fill([-1, 1]))
  })
