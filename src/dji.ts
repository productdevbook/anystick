import type { Input } from "./profile.ts"

const START = 0x55
const SMALLEST = 13

function table(polynomial: number) {
  return Array.from({ length: 256 }, (_, index) => {
    let value = index
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >> 1) ^ polynomial : value >> 1
    return value
  })
}

const CRC8 = table(0x8c)
const CRC16 = table(0x8408)
const crc8 = (bytes: ArrayLike<number>, length: number) => {
  let crc = 0x77
  for (let index = 0; index < length; index++) crc = CRC8[crc ^ bytes[index]]
  return crc
}
const crc16 = (bytes: ArrayLike<number>, length: number) => {
  let crc = 0x3692
  for (let index = 0; index < length; index++) crc = (crc >> 8) ^ CRC16[(crc ^ bytes[index]) & 0xff]
  return crc
}

export function frame(
  sender: number,
  receiver: number,
  type: number,
  set: number,
  command: number,
  payload: number[] = [],
  sequence = 0x34eb
) {
  const length = SMALLEST + payload.length
  const bytes = [START, length & 0xff, (length >> 8) | 0x04]
  bytes.push(crc8(bytes, 3), sender, receiver, sequence & 255, (sequence >>> 8) & 255, type, set, command, ...payload)
  const crc = crc16(bytes, bytes.length)
  return new Uint8Array([...bytes, crc & 0xff, crc >> 8])
}

export const askForSticks = frame(0x0a, 0x06, 0x40, 0x06, 0x01)

export class FrameDecoder {
  #buffer: number[] = []
  badChecksums = 0

  push(bytes: Iterable<number>): Uint8Array[] {
    for (const byte of bytes) this.#buffer.push(byte)
    const frames: Uint8Array[] = []
    for (;;) {
      const start = this.#buffer.indexOf(START)
      if (start < 0) {
        this.#buffer = []
        return frames
      }
      this.#buffer.splice(0, start)
      if (this.#buffer.length < 4) return frames
      const length = (this.#buffer[1] | (this.#buffer[2] << 8)) & 0x3ff
      if (crc8(this.#buffer, 3) !== this.#buffer[3] || length < SMALLEST) {
        this.#buffer.shift()
        continue
      }
      if (this.#buffer.length < length) return frames
      if (crc16(this.#buffer, length - 2) === (this.#buffer[length - 2] | (this.#buffer[length - 1] << 8)))
        frames.push(new Uint8Array(this.#buffer.splice(0, length)))
      else {
        this.badChecksums++
        this.#buffer.shift()
      }
    }
  }
}

export const reply = (bytes: Uint8Array) => bytes[8] >= 0x80 && bytes[9] === 6

export function scaledInput(raw: number[]): Input {
  return { axes: raw.map((v) => Math.min(1, Math.max(-1, (v - 1024) / 660))), buttons: [] }
}

export function plausible(raw: number[]) {
  return raw.every((v) => v > 0 && v < 2048)
}

export function serialInput(bytes: Uint8Array): Input | null {
  if (bytes.length < 29 || bytes[9] !== 6 || bytes[10] !== 1) return null
  const first = bytes.length === 32 ? 12 : 13
  const raw = [0, 3, 6, 9, 12].map((offset) => bytes[first + offset] | (bytes[first + offset + 1] << 8))
  return plausible(raw) ? scaledInput(raw) : null
}

export function serialControls(bytes: Uint8Array) {
  if (bytes.length !== 58 || bytes[9] !== 6 || bytes[10] !== 0x27) return null
  const mode = (bytes[28] >> 4) & 3,
    code = bytes[29]
  if (mode === 3) return null
  return {
    mode: mode - 1,
    buttons: [(code & 0x60) === 0x60, code & 4, code & 0x81, code & 2].map((pressed) => (pressed ? 1 : 0)),
  }
}

export function hidInput(data: DataView): Input | null {
  if (data.byteLength !== 13) return null
  return {
    axes: [3, 5, 7, 9, 11].map((offset) => Math.min(1, Math.max(-1, data.getInt16(offset, true) / 660))),
    buttons: Array.from({ length: 24 }, (_, index) => (data.getUint8(index >> 3) >> (index & 7)) & 1),
  }
}
