import { frame, FrameDecoder, serialControls, serialInput } from "./dji.ts"
import { disconnected, failure, noAnswer } from "./errors.ts"
import { pollRemote, sequenceOf, whenFree, type Reply, type Sample } from "./poll.ts"

export type Port = {
  open(options: { baudRate: number }): Promise<void>
  close(): Promise<void>
  getInfo(): { usbVendorId?: number; usbProductId?: number }
  readable: ReadableStream<Uint8Array> | null
  writable: WritableStream<Uint8Array> | null
}

export const serialFilter = { usbVendorId: 0x2ca3, usbProductId: 0x1020 }

export function serialPort(port: Port) {
  const { usbVendorId, usbProductId } = port.getInfo()
  return usbVendorId === serialFilter.usbVendorId && usbProductId === serialFilter.usbProductId
}

export async function connectSerial(
  port: Port,
  signal: AbortSignal,
  sample: Sample,
  stale: () => void,
  silentSibling = () => false
) {
  if (!serialPort(port)) throw noAnswer()
  if (signal.aborted) return
  try {
    await whenFree(() => port.open({ baudRate: 115200 }), signal)
  } catch (error) {
    throw failure(error, "open")
  }
  let writer: WritableStreamDefaultWriter<Uint8Array> | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    if (signal.aborted) return
    if (!port.writable || !port.readable) throw disconnected()
    writer = port.writable.getWriter()
    reader = port.readable.getReader()
    const decoder = new FrameDecoder()
    const started = performance.now()
    let controls: ReturnType<typeof serialControls> = null
    let buttonsAt = -Infinity
    let nextButtons = 0
    let enabled = -Infinity
    let heard: number | undefined
    await pollRemote(
      {
        device: port,
        retry: 50,
        write: (bytes) => writer!.write(bytes),
        async read() {
          const { value, done } = await reader!.read()
          if (done) throw disconnected()
          return value
        },
        request(next) {
          const now = performance.now()
          if (heard === undefined && now - started >= 250 && silentSibling()) throw noAnswer()
          const frames = []
          // Repeated after silence: an RC-N1 leaves simulator mode when power cycled (see SOURCES.md).
          if (now - Math.max(enabled, heard ?? enabled) >= 1000) {
            enabled = now
            frames.push(frame(10, 6, 0x40, 6, 0x24, [1], next()))
          }
          if (heard !== undefined && now >= nextButtons) {
            nextButtons = now + 1000
            frames.push(frame(10, 6, 0x40, 6, 0x27, [], next()))
          }
          frames.push(frame(10, 6, 0x40, 6, 1, [], next()))
          return frames
        },
        accept(chunk) {
          const replies: Reply[] = []
          for (const bytes of decoder.push(chunk)) {
            const now = performance.now()
            const found = serialControls(bytes)
            if (found) {
              controls = found
              buttonsAt = now
              nextButtons = now + 40
            }
            const input = serialInput(bytes)
            if (!input) continue
            heard = now
            if (controls && now - buttonsAt < 150) {
              input.axes.push(controls.mode)
              input.buttons = controls.buttons
            }
            replies.push({ sequence: sequenceOf(bytes), input })
          }
          return replies
        },
      },
      signal,
      sample,
      stale,
      3000
    )
  } finally {
    reader?.cancel().catch(() => {})
    writer?.abort().catch(() => {})
    reader?.releaseLock()
    writer?.releaseLock()
    await port.close().catch(() => {})
  }
}
