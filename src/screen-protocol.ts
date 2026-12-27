import { FrameDecoder, frame as requestFrame, plausible, reply, scaledInput } from "./dji.ts"

type Reply = { type: string; sequence: number; raw?: number[]; calibration?: number[][]; counts?: number[] }
// DJI RC 2, DUML v1. Sources and capture provenance are in SOURCES.md.
export const channels = ["rightX", "rightY", "leftY", "leftX", "leftDial", "rightDial"]
const uncalibrated = [410, 2048, 3686]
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
      if (!reply(f)) continue
      if (f[10] === 0x38 && length >= 50) {
        const triples = channels.map((_, j) => [12, 14, 16].map((k) => word(f, k + j * 6)))
        const valid = triples.map(([lo, mid, hi]) => lo < mid && mid < hi && hi <= 4095)
        if (valid.includes(true)) frame.calibration = triples.map((triple, j) => (valid[j] ? triple : uncalibrated))
        else this.rejected++
      }
      if (f[10] === 0xf5 && length >= 26) {
        const counts = channels.map((_, j) => word(f, 12 + j * 2))
        if (counts.every((v) => v <= 4095)) frame.counts = counts
        else this.rejected++
      }
      if (f[10] !== 1) continue
      if (length < 32 || channels.some((_, j) => f[14 + 3 * j] !== j + 1)) {
        this.rejected++
        continue
      }
      const raw = channels.map((_, j) => word(f, 12 + 3 * j))
      if (!plausible(raw)) {
        this.rejected++
        continue
      }
      frame.raw = raw
    }
    return frames
  }
}

export { scaledInput as djiInput }

export function calibratedInput(counts: number[], calibration: number[][] = []) {
  const axes = counts.map((v, i) => {
    const [low, center, high] = calibration[i] ?? uncalibrated
    const position = (v - center) / (v < center ? center - low : high - center)
    return Math.max(-1, Math.min(1, position)) * (i === 2 || i === 3 ? -1 : 1)
  })
  return { axes, buttons: [] }
}
