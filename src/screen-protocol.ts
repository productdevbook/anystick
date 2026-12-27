import { FrameDecoder, frame as requestFrame } from "./dji.ts"
import type { Input } from "./profile.ts"
type Reply = { type: string; sequence: number; raw?: number[]; calibration?: number[][]; counts?: number[] }
// DJI RC 2, DUML v1. Sources and capture provenance are in SOURCES.md.
export const channels = ["rightX", "rightY", "leftY", "leftX", "leftDial", "rightDial"]
const word = (bytes: Uint8Array, i: number) => bytes[i] | (bytes[i + 1] << 8)

function request(sequence: number, command: 1 | 0x38 | 0xf5) {
  return requestFrame(10, 6, 0x40, 6, command, [], sequence)
}

export const readSticks = (sequence: number) => request(sequence, 1)
export const readCalibration = (sequence: number) => request(sequence, 0x38)
export const readCounts = (sequence: number) => request(sequence, 0xf5)

export class RC2Decoder {
  #decoder = new FrameDecoder()
  get badChecksums() {
    return this.#decoder.badChecksums
  }
  rejected = 0
  seenRC331 = false

  push(chunk: Uint8Array) {
    const frames: Reply[] = []
    for (const f of this.#decoder.push(chunk)) {
      if (f[2] >>> 2 !== 1) continue
      const length = f.length
      const frame: Reply = { type: [length, f[9], f[10]].join("/"), sequence: word(f, 6) }
      frames.push(frame)
      if (
        length === 77 &&
        f[9] === 0 &&
        (f[10] === 129 || f[10] === 130) &&
        String.fromCharCode(...f.subarray(11, 16)) === "rc331"
      )
        this.seenRC331 = true
      if (f[9] !== 6 || f[4] !== 6 || f[5] !== 10 || !(f[8] & 128) || f[11] !== 0) continue
      if (f[10] === 0x38 && length === 50) {
        const triples = channels.map((_, j) => [12, 14, 16].map((k) => word(f, k + j * 6)))
        if (triples.every(([lo, mid, hi]) => lo < mid && mid < hi && hi <= 4095)) frame.calibration = triples
        else this.rejected++
      }
      if (f[10] === 0xf5 && length === 26) {
        const counts = channels.map((_, j) => word(f, 12 + j * 2))
        if (counts.every((v) => v <= 4095)) frame.counts = counts
        else this.rejected++
      }
      if (f[10] !== 1) continue
      if (length !== 32 || channels.some((_, j) => f[14 + 3 * j] !== j + 1)) {
        this.rejected++
        continue
      }
      const raw = channels.map((_, j) => word(f, 12 + 3 * j))
      if (raw.some((v) => v < 364 || v > 1684)) {
        this.rejected++
        continue
      }
      frame.raw = raw
    }
    return frames
  }
}

// Axis order matches the anystick DJI profile. No physical buttons in 06/01.
export function djiInput(raw: number[]): Input {
  return { axes: raw.map((value) => (value - 1024) / 660), buttons: [] }
}
