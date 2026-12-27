import { connectScreen, screenFilters, type ScreenDevice } from "./screen.ts"
import { askForSticks, FrameDecoder, hidInput, serialInput, simulatorMode } from "./dji.ts"
import { describe, joystick, reader, type Collection, type HidReport } from "./hid.ts"
import { djiSticks, type Input, type Profile, standardGamepad } from "./profile.ts"

export type Controller = {
  key: string
  name: string
  source: "gamepad" | "hid" | "serial" | "usb"
  vendor: number
  product: number
  input: Input | null
  preset: Profile | null
  mapping?: string
  reports?: HidReport[]
}

type HidDevice = EventTarget & {
  vendorId: number
  productId: number
  productName: string
  collections?: Collection[]
  opened: boolean
  open(): Promise<void>
}
type Hid = EventTarget & {
  getDevices(): Promise<HidDevice[]>
  requestDevice(options: { filters: object[] }): Promise<HidDevice[]>
}
type Port = {
  open(options: { baudRate: number }): Promise<void>
  close(): Promise<void>
  getInfo(): { usbVendorId?: number; usbProductId?: number }
  readable: ReadableStream<Uint8Array> | null
  writable: WritableStream<Uint8Array> | null
}
type Serial = EventTarget & { getPorts(): Promise<Port[]>; requestPort(options: { filters: object[] }): Promise<Port> }

type USB = EventTarget & { requestDevice(options: { filters: object[] }): Promise<ScreenDevice> }
const FLIGHT = [1, 4, 9, 10, 0x20, 0x21, 0x24].map((usage) => ({ usagePage: 2, usage }))
const EDGETX = { vendorId: 0x1209, productId: 0x4f54 }
const DJI = 0x2ca3
const DJI_FPV_3 = { vendorId: DJI, productId: 0x1021 }
const FILTERS = [{ usagePage: 1, usage: 4 }, { usagePage: 1, usage: 5 }, EDGETX, DJI_FPV_3]
const MOVED = 0.4

const matches = (device: { vendorId: number; productId: number }, wanted: typeof EDGETX) =>
  device.vendorId === wanted.vendorId && device.productId === wanted.productId

function edgetxInput(data: DataView): Input | null {
  if (data.byteLength < 19 || data.byteLength > 20) return null
  return {
    axes: Array.from({ length: 8 }, (_, index) => (data.getUint16(3 + index * 2, true) - 1024) / 1024),
    buttons: Array.from({ length: 24 }, (_, index) => (data.getUint8(index >> 3) >> (index & 7)) & 1),
  }
}

export function identify(id: string) {
  const chrome = id.match(/^(.*?)\s*\((?:STANDARD GAMEPAD\s*)?Vendor: ([0-9a-f]{4}) Product: ([0-9a-f]{4})\)/i)
  const firefox = id.match(/^([0-9a-f]{1,4})-([0-9a-f]{1,4})-(.*)$/i)
  if (chrome) return { name: chrome[1] || id, vendor: parseInt(chrome[2], 16), product: parseInt(chrome[3], 16) }
  if (firefox) return { name: firefox[3] || id, vendor: parseInt(firefox[1], 16), product: parseInt(firefox[2], 16) }
  return { name: id, vendor: 0, product: 0 }
}

type Listener = (device: Controller, id: number, data: DataView) => void

export class Controllers {
  #listeners = new Set<Listener>()
  #detach = new Map<object, () => void>()
  active: Controller | null = null
  #changed: () => void
  #failed: (error: Error) => void
  #opened = new Map<object, Controller>()
  #gamepads = new Map<number, Controller>()
  #seen = new Map<Controller, number[]>()

  #minimumAxes: number
  constructor(changed: () => void, failed: (error: Error) => void = () => {}, options: { minimumAxes?: number } = {}) {
    this.#minimumAxes = options.minimumAxes ?? 0
    this.#changed = changed
    this.#failed = failed
  }

  get hid() {
    return (navigator as Navigator & { hid?: Hid }).hid
  }

  get usb() {
    return (navigator as Navigator & { usb?: USB }).usb
  }

  get serial() {
    return (navigator as Navigator & { serial?: Serial }).serial
  }

  get devices() {
    return [...this.#opened.values(), ...this.#gamepads.values()].filter(
      (device) => device.source !== "hid" || device.reports
    )
  }

  onReport(listener: Listener) {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  start() {
    this.hid?.addEventListener("connect", (event) =>
      this.#try(this.#openHid((event as Event & { device: HidDevice }).device))
    )
    this.hid?.addEventListener("disconnect", (event) => this.#close((event as Event & { device: HidDevice }).device))
    this.serial?.addEventListener("connect", (event) => this.#try(this.#openSerial(event.target as unknown as Port)))
    this.#try(this.hid?.getDevices().then((devices) => Promise.all(devices.map((device) => this.#openHid(device)))))
    this.#try(this.serial?.getPorts().then((ports) => Promise.all(ports.map((port) => this.#openSerial(port)))))
  }

  async pairHid() {
    const devices = await this.hid!.requestDevice({ filters: FILTERS })
    await Promise.all(devices.map((device) => this.#openHid(device)))
  }

  async pairFlightStick() {
    const devices = await this.hid!.requestDevice({ filters: FLIGHT })
    await Promise.all(devices.map((device) => this.#openHid(device)))
  }

  async pairScreen() {
    const usb = this.usb!
    const device = await usb.requestDevice({ filters: screenFilters })
    if (this.#opened.has(device)) return
    const name = device.productName || "DJI RC"
    const controller = this.#make(
      "usb",
      [device.vendorId, device.productId, name].join(":"),
      name,
      device.vendorId,
      device.productId,
      djiSticks
    )
    const abort = new AbortController()
    const close = () => this.#close(device)
    const unplug = (event: Event) => {
      if ((event as Event & { device: ScreenDevice }).device === device) close()
    }
    this.#opened.set(device, controller)
    usb.addEventListener("disconnect", unplug)
    globalThis.addEventListener?.("pagehide", close)
    this.#detach.set(device, () => {
      controller.input = null
      abort.abort()
      usb.removeEventListener("disconnect", unplug)
      globalThis.removeEventListener?.("pagehide", close)
    })
    try {
      await connectScreen(
        device,
        abort.signal,
        (input) => {
          controller.input = input
        },
        () => {
          controller.input = null
          this.#forget(controller)
        }
      )
    } catch (error) {
      if (!abort.signal.aborted) throw error
    } finally {
      if (this.#opened.get(device) === controller) close()
    }
  }

  async pairSerial() {
    await this.#openSerial(await this.serial!.requestPort({ filters: [{ usbVendorId: DJI }] }))
  }

  poll() {
    const pads = navigator.getGamepads?.() ?? []
    for (const [index, controller] of this.#gamepads) {
      if (pads[index]?.connected && pads[index].id === controller.key.split("|")[1]) continue
      this.#gamepads.delete(index)
      this.#forget(controller)
    }
    for (const pad of pads) {
      if (!pad?.connected) continue
      let controller = this.#gamepads.get(pad.index)
      if (!controller) {
        controller = this.#gamepad(pad)
        this.#gamepads.set(pad.index, controller)
      }
      controller.input = { axes: [...pad.axes], buttons: pad.buttons.map((button) => button.value) }
    }
    const usable = (c: Controller) => !!c.input && c.input.axes.length >= this.#minimumAxes
    const direct = [...this.#opened.values()].filter(usable)
    const others = [...this.#gamepads.values()].filter(
      (pad) =>
        usable(pad) &&
        !direct.some((controller) => controller.vendor === pad.vendor && controller.product === pad.product)
    )
    for (const controller of [...direct, ...others]) if (this.#moved(controller)) this.#activate(controller)
    if (this.active && ![...direct, ...others].includes(this.active)) this.#activate(direct[0] ?? others[0] ?? null)
    if (!this.active && direct.length + others.length) this.#activate(direct[0] ?? others[0])
  }

  #try(work?: Promise<unknown>) {
    work?.catch(this.#failed)
  }

  #activate(controller: Controller | null) {
    if (controller === this.active) return
    this.active = controller
    this.#changed()
  }

  #forget(controller: Controller) {
    this.#seen.delete(controller)
    if (this.active === controller) this.#activate(null)
  }

  #moved(controller: Controller) {
    const now = [...controller.input!.axes, ...controller.input!.buttons]
    const before = this.#seen.get(controller)
    if (before && !now.some((value, index) => Math.abs(value - before[index]) > MOVED)) return false
    this.#seen.set(controller, now)
    return before !== undefined
  }

  #make(
    source: Controller["source"],
    id: string,
    name: string,
    vendor: number,
    product: number,
    preset: Profile | null
  ): Controller {
    return { key: [source, id, navigator.platform].join("|"), name, source, vendor, product, input: null, preset }
  }

  #gamepad(pad: Gamepad) {
    const { name, vendor, product } = identify(pad.id)
    const device = this.#make(
      "gamepad",
      pad.id,
      name,
      vendor,
      product,
      pad.mapping === "standard" ? standardGamepad : null
    )
    device.mapping = pad.mapping
    return device
  }

  async #openHid(device: HidDevice) {
    const known = matches(device, EDGETX) ? edgetxInput : matches(device, DJI_FPV_3) ? hidInput : null
    const collections = device.collections ?? []
    const sticks = collections.filter(
      (c) => joystick(c) || FLIGHT.some((f) => c.usagePage === f.usagePage && c.usage === f.usage)
    )
    if ((!known && !sticks.length) || this.#opened.has(device)) return
    const reports = describe(sticks.length ? sticks : collections)
    const composite = sticks.length > 0 && sticks.length < collections.length
    const decode = known ?? reader(reports)
    const controller = this.#make(
      "hid",
      known ? device.productName : [device.vendorId, device.productId, device.productName].join(":"),
      device.productName,
      device.vendorId,
      device.productId,
      decode === hidInput ? djiSticks : null
    )
    this.#opened.set(device, controller)
    try {
      if (!device.opened) await device.open()
    } catch (error) {
      this.#opened.delete(device)
      throw error
    }
    if (this.#opened.get(device) !== controller) return
    controller.reports = reports
    const receive = (event: Event) => {
      const { data, reportId = 0 } = event as Event & { data: DataView; reportId: number }
      if (composite && !reports.some((report) => report.reportId === reportId)) return
      controller.input = decode(data, reportId) ?? controller.input
      this.#listeners.forEach((listener) => listener(controller, reportId, data))
    }
    const timer =
      this.#minimumAxes && !known && !collections.some(joystick)
        ? setTimeout(() => {
            if ((controller.input?.axes.length ?? 0) < this.#minimumAxes) {
              this.#close(device)
              this.#failed(Object.assign(new Error("Not enough axes"), { name: "UseJoystickError" }))
            }
          }, 10000)
        : undefined
    this.#detach.set(device, () => {
      clearTimeout(timer)
      device.removeEventListener("inputreport", receive)
    })
    device.addEventListener("inputreport", receive)
  }

  #close(device: object) {
    this.#detach.get(device)?.()
    this.#detach.delete(device)
    const controller = this.#opened.get(device)
    this.#opened.delete(device)
    if (controller) this.#forget(controller)
  }

  async #openSerial(port: Port) {
    const { usbVendorId, usbProductId } = port.getInfo()
    if (usbVendorId !== DJI || this.#opened.has(port)) return
    const controller = this.#make("serial", "DJI RC-N", "DJI RC-N", DJI, usbProductId ?? 0, djiSticks)
    this.#opened.set(port, controller)
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    try {
      await port.open({ baudRate: 115200 })
      writer = port.writable!.getWriter()
      reader = port.readable!.getReader()
      const send = (bytes: Uint8Array) => {
        writer!.write(bytes).catch(() => {})
      }
      const decoder = new FrameDecoder()
      let answered = performance.now()
      send(simulatorMode)
      send(askForSticks)
      timer = setInterval(() => {
        if (performance.now() - answered > 3000) reader!.cancel().catch(() => {})
        else send(askForSticks)
      }, 50)
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        for (const bytes of decoder.push(value)) {
          const input = serialInput(bytes)
          if (!input) continue
          controller.input = input
          answered = performance.now()
          send(askForSticks)
        }
      }
      if (!controller.input) throw Object.assign(new Error("The remote did not answer"), { name: "NoAnswerError" })
    } finally {
      clearInterval(timer)
      this.#close(port)
      reader?.releaseLock()
      writer?.releaseLock()
      await port.close().catch(() => {})
    }
  }
}
