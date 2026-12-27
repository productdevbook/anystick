import { RC2Decoder, readSticks, djiInput, readCalibration, readCounts } from "./screen-protocol.ts"
import type { Input } from "./profile.ts"
type Endpoint = { endpointNumber: number; type: string; direction: string }
type Interface = {
  interfaceNumber: number
  alternate: {
    interfaceClass: number
    interfaceSubclass: number
    interfaceProtocol: number
    endpoints: readonly Endpoint[]
  }
}
export type ScreenDevice = {
  vendorId: number
  productId: number
  productName?: string
  opened: boolean
  configuration: { interfaces: readonly Interface[] } | null
  configurations: readonly { configurationValue: number }[]
  open(): Promise<void>
  close(): Promise<void>
  selectConfiguration(value: number): Promise<void>
  claimInterface(id: number): Promise<void>
  transferOut(id: number, data: Uint8Array<ArrayBuffer>): Promise<{ status: string; bytesWritten: number }>
  transferIn(id: number, length: number): Promise<{ status: string; data?: DataView | null }>
}

// Shared IDs are only a discovery filter. Check the USB interface and every response too.
export const screenFilters = [0x1021, 0x0047, 0x1023, 0x0064, 0x004b].map((productId) => ({
  vendorId: 0x2ca3,
  productId,
}))

function bulkPort(device: ScreenDevice) {
  const port = device.configuration?.interfaces.find(
    (p) => p.interfaceNumber === 0 && p.alternate.interfaceClass === 255 && p.alternate.interfaceSubclass === 67
  )
  const endpoint = (direction: string) =>
    port?.alternate.endpoints.find((e) => e.direction === direction && e.type === "bulk")
  const input = endpoint("in"),
    output = endpoint("out")
  if (port && input && output)
    return { number: port.interfaceNumber, input: input.endpointNumber, output: output.endpointNumber }
}

const noAnswer = () => Object.assign(new Error("No stick response"), { name: "NoAnswerError" })

// One outstanding read at a time. On a stalled USB transfer closing the device
// cancels the pending promise. Never keep flying on the previous sample.
export async function connectScreen(
  device: ScreenDevice,
  signal: AbortSignal,
  sample: (input: Input) => void,
  stale: () => void = () => {}
) {
  if (!screenFilters.some((f) => f.vendorId === device.vendorId && f.productId === device.productId)) throw noAnswer()
  const original = device.productId === 0x1023
  const decoder = new RC2Decoder()
  let sequence = 0x34eb
  let calibration: number[][] | undefined,
    pending: number | undefined,
    timeout: number | undefined,
    stopped = false
  let next = 0,
    wake!: () => void,
    silence: number | undefined
  const cancelled = new Promise<void>((resolve) => {
    wake = resolve
  })
  const stop = () => {
    stopped = true
    clearTimeout(timeout)
    clearTimeout(silence)
    wake()
  }
  signal.addEventListener("abort", stop, { once: true })
  try {
    signal.throwIfAborted()
    await device.open()
    signal.throwIfAborted()
    if (!device.configuration) await device.selectConfiguration(device.configurations[0].configurationValue)
    signal.throwIfAborted()
    const port = bulkPort(device)
    if (!port) throw noAnswer()
    await device.claimInterface(port.number)
    if (stopped) return
    const poll = async () => {
      while (!stopped) {
        const now = performance.now()
        if (pending === undefined || now >= next) {
          pending = sequence
          sequence = (sequence + 1) & 65535
          next = now + 250
          const request = original ? (calibration ? readCounts : readCalibration) : readSticks
          const bytes = request(pending)
          const sent = await device.transferOut(port.output, bytes)
          if (sent.status !== "ok" || sent.bytesWritten !== bytes.length) throw noAnswer()
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    const receive = async () => {
      while (!stopped) {
        const { status, data } = await device.transferIn(port.input, 512)
        if (stopped) return
        if (status !== "ok" || !data) throw noAnswer()
        for (const frame of decoder.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))) {
          if (frame.sequence !== pending || performance.now() >= next) continue
          if (original && !calibration && frame.calibration) {
            calibration = frame.calibration
            pending = undefined
            continue
          }
          let input
          if (original && calibration && frame.counts) {
            const ranges = calibration
            const axes = frame.counts.map((v, i) => {
              const [low, center, high] = ranges[i]
              const position = (v - center) / (v < center ? center - low : high - center)
              return Math.max(-1, Math.min(1, position)) * (i === 2 || i === 3 ? -1 : 1)
            })
            input = { axes, buttons: [] }
          } else if (!original && frame.raw) input = djiInput(frame.raw)
          if (!input) continue
          pending = undefined
          clearTimeout(silence)
          clearTimeout(timeout)
          // Pause immediately on stale input, but keep polling across brief main-thread stalls.
          silence = setTimeout(stale, 500)
          timeout = setTimeout(stop, 5000)
          sample(input)
        }
      }
    }
    // A watchdog also covers an output pipe that never resolves.
    timeout = setTimeout(stop, 5000)
    await Promise.race([poll(), receive(), cancelled])
    if (!signal.aborted) throw noAnswer()
  } finally {
    signal.removeEventListener("abort", stop)
    stopped = true
    clearTimeout(timeout)
    clearTimeout(silence)
    if (device.opened) await device.close().catch(() => {})
  }
}
