import { calibratedInput, RC2Decoder, readSticks, djiInput, readCalibration, readCounts } from "./screen-protocol.ts"
import { ControllerError, failure, noAnswer } from "./errors.ts"
import { pollRemote, whenFree, type Sample } from "./poll.ts"

type Endpoint = { endpointNumber: number; type: string; direction: string }
type Interface = {
  interfaceNumber: number
  alternate: {
    interfaceClass: number
    interfaceSubclass: number
    endpoints: readonly Endpoint[]
  }
}
export type ScreenDevice = {
  vendorId: number
  productId: number
  productName?: string
  opened: boolean
  configuration: { interfaces: readonly Interface[] } | null
  configurations: readonly { configurationValue: number; interfaces: readonly Interface[] }[]
  open(): Promise<void>
  close(): Promise<void>
  selectConfiguration(value: number): Promise<void>
  clearHalt(direction: "in" | "out", endpoint: number): Promise<void>
  claimInterface(id: number): Promise<void>
  transferOut(id: number, data: BufferSource): Promise<{ status: string; bytesWritten: number }>
  transferIn(id: number, length: number): Promise<{ status: string; data?: DataView | null }>
}

// No capture shows the interface protocol number, so it is not checked.
const ports = [
  { productId: 0x1021, number: 0, output: 1, input: 1 },
  { productId: 0x1023, number: 1, output: 2, input: 3 },
]
export const screenFilters = ports.map(({ productId }) => ({
  vendorId: 0x2ca3,
  productId,
  classCode: 0xff,
  subclassCode: 0x43,
}))

function screenPort(device: ScreenDevice) {
  if (/virtual joystick/i.test(device.productName ?? "")) return
  return ports.find((port) => device.vendorId === 0x2ca3 && port.productId === device.productId)
}

function matches(interfaces: readonly Interface[], port: (typeof ports)[number]) {
  const alt = interfaces.find((p) => p.interfaceNumber === port.number)?.alternate
  if (alt?.interfaceClass !== 255 || alt.interfaceSubclass !== 67) return false
  const bulk = (direction: string, id: number) =>
    alt.endpoints.some((e) => e.direction === direction && e.type === "bulk" && e.endpointNumber === id)
  return bulk("in", port.input) && bulk("out", port.output)
}

export async function connectScreen(
  device: ScreenDevice,
  signal: AbortSignal,
  sample: Sample,
  stale: () => void = () => {}
) {
  const port = screenPort(device)
  if (!port) throw noAnswer()
  if (device.opened) throw new ControllerError("BusyError", "The USB device is already open")
  const original = device.productId === 0x1023
  const decoder = new RC2Decoder()
  let calibration: number[][] | undefined
  let opened = false
  let stage: "open" | "claim" = "open"
  try {
    if (signal.aborted) return
    await whenFree(() => device.open(), signal)
    opened = true
    if (signal.aborted) return
    if (!device.configuration) {
      if (!isScreen(device)) throw noAnswer()
      await device.selectConfiguration(device.configurations[0].configurationValue)
    }
    if (signal.aborted) return
    if (!device.configuration || !matches(device.configuration.interfaces, port)) throw noAnswer()
    stage = "claim"
    await whenFree(() => device.claimInterface(port.number), signal)
    if (signal.aborted) return
    let stalled = false
    const started = performance.now()
    await pollRemote(
      {
        device,
        retry: original ? 50 : 250,
        echo: !original,
        async write(bytes) {
          let sent = await device.transferOut(port.output, bytes)
          if (sent.status === "stall") {
            await device.clearHalt("out", port.output)
            if (signal.aborted || !device.opened) return
            sent = await device.transferOut(port.output, bytes)
          }
          if (sent.status !== "ok" || sent.bytesWritten !== bytes.length) throw noAnswer()
        },
        async read() {
          const { status, data } = await device.transferIn(port.input, 512)
          if (status === "stall" && !stalled) {
            stalled = true
            await device.clearHalt("in", port.input)
            return
          }
          if (status !== "ok") throw noAnswer()
          stalled = false
          if (data) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        },
        request(next) {
          if (!original) return [readSticks(next())]
          const calibrated = calibration || performance.now() - started >= 500
          return [calibrated ? readCounts(next()) : readCalibration(next())]
        },
        accept(chunk) {
          return decoder.push(chunk).flatMap(({ sequence, raw, counts, calibration: found }) => {
            if (!original) return raw ? { sequence, input: djiInput(raw) } : []
            if (found) {
              calibration = found
              return { sequence }
            }
            return counts ? { sequence, input: calibratedInput(counts, calibration) } : []
          })
        },
      },
      signal,
      sample,
      stale,
      5000
    )
  } catch (error) {
    if (!signal.aborted) throw failure(error, stage)
  } finally {
    if (opened) await device.close().catch(() => {})
  }
}

export function isScreen(device: ScreenDevice) {
  const port = screenPort(device)
  if (!port) return false
  const config = device.configuration ?? (device.configurations?.length === 1 ? device.configurations[0] : null)
  return !!config?.interfaces && matches(config.interfaces, port)
}
