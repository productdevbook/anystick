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

export const simulatorMode = frame(0x0a, 0x06, 0x40, 0x06, 0x24, [1])
export const askForSticks = frame(0x0a, 0x06, 0x40, 0x06, 0x01)

export class FrameDecoder {
  #buffer: number[] = []
  badChecksums = 0

  push(bytes: Iterable<number>): Uint8Array[] {
    this.#buffer.push(...bytes)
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

export function serialInput(bytes: Uint8Array): Input | null {
  if (bytes.length < 27 + 2 || bytes[9] !== 0x06 || bytes[10] !== 0x01) return null
  return {
    axes: [13, 16, 19, 22, 25].map((offset) =>
      Math.min(1, Math.max(-1, ((bytes[offset] | (bytes[offset + 1] << 8)) - 1024) / 660))
    ),
    buttons: [],
  }
}

export function hidInput(data: DataView): Input | null {
  if (data.byteLength !== 13) return null
  return {
    axes: [3, 5, 7, 9, 11].map((offset) => Math.min(1, Math.max(-1, data.getInt16(offset, true) / 660))),
    buttons: Array.from({ length: 24 }, (_, index) => (data.getUint8(index >> 3) >> (index & 7)) & 1),
  }
}
