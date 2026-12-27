import { connectScreen, screenFilters, isScreen, type ScreenDevice } from "./screen.ts"
import { hidInput } from "./dji.ts"
import { connectSerial, serialFilter, serialPort, type Port } from "./serial.ts"
import { ControllerError, disconnected, failure, noAnswer, pick } from "./errors.ts"
import { staleAfter, type Sample } from "./poll.ts"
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
type Serial = EventTarget & { getPorts(): Promise<Port[]>; requestPort(options: { filters: object[] }): Promise<Port> }

type USB = EventTarget & {
  getDevices(): Promise<ScreenDevice[]>
  requestDevice(options: { filters: object[] }): Promise<ScreenDevice>
}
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

export type ControllerOptions = { minimumAxes?: number }

export class Controllers {
  #started = false
  #silent = new WeakSet<Port>()
  #sessions = new Map<object, Promise<void>>()
  #fresh = new Map<Controller, number>()
  #listeners = new Set<Listener>()
  #detach = new Map<object, () => void>()
  active: Controller | null = null
  #changed: () => void
  #failed: (error: ControllerError) => void
  #opened = new Map<object, Controller>()
  #gamepads = new Map<number, Controller>()
  #seen = new Map<Controller, number[]>()

  #minimumAxes: number
  constructor(
    changed: () => void,
    failed: (error: ControllerError) => void = () => {},
    options: ControllerOptions = {}
  ) {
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

  get serial(): Serial | undefined {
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
    if (this.#started) return
    this.#started = true
    this.hid?.addEventListener("connect", (event) =>
      this.#try(this.#openHid((event as Event & { device: HidDevice }).device))
    )
    this.hid?.addEventListener("disconnect", (event) => this.#close((event as Event & { device: HidDevice }).device))
    this.#try(this.hid?.getDevices().then((devices) => devices.forEach((device) => this.#try(this.#openHid(device)))))
    const screen = (device: ScreenDevice) => {
      if (!globalThis.document?.hidden && isScreen(device) && !this.#opened.has(device))
        this.#try(this.#openScreen(device))
    }
    const serial = (port: Port) => {
      if (globalThis.document?.hidden || this.#opened.has(port) || this.#silent.has(port) || !serialPort(port)) return
      this.#try(this.#openSerial(port, true))
    }
    this.usb?.addEventListener("connect", (event) => screen((event as Event & { device: ScreenDevice }).device))
    this.serial?.addEventListener("connect", (event) => {
      const port = event.target as unknown as Port
      this.#silent.delete(port)
      serial(port)
    })
    const resume = () => {
      if (globalThis.document?.hidden) return
      this.#try(this.usb?.getDevices?.().then((devices) => devices.forEach(screen)))
      this.#try(this.serial?.getPorts?.().then((ports) => ports.forEach(serial)))
    }
    globalThis.document?.addEventListener("visibilitychange", resume)
    globalThis.addEventListener?.("pageshow", (event) => {
      if (event.persisted) resume()
    })
    resume()
  }

  async pairHid() {
    await this.#pairHid(FILTERS)
  }

  async pairFlightStick() {
    await this.#pairHid(FLIGHT)
  }

  async #pairHid(filters: object[]) {
    const devices = await pick(() => this.hid!.requestDevice({ filters }))
    await Promise.all(devices.map((device) => this.#openHid(device)))
  }

  async pairScreen() {
    const device = await pick(() => this.usb!.requestDevice({ filters: screenFilters }))
    if (!isScreen(device)) {
      if (/virtual joystick/i.test(device.productName ?? ""))
        throw new ControllerError("UseJoystickError", "Select the virtual joystick with pairHid()")
      throw noAnswer()
    }
    await this.#openScreen(device)
  }

  async pairSerial() {
    const port = await pick(() => this.serial!.requestPort({ filters: [serialFilter] }))
    if (!serialPort(port)) throw noAnswer()
    this.#silent.delete(port)
    await this.#openSerial(port)
  }

  #openScreen(device: ScreenDevice) {
    const name = device.productName || (device.productId === 0x1021 ? "DJI RC 2" : "DJI RC")
    const id = [device.vendorId, device.productId, name].join(":")
    return this.#stream(
      device,
      this.usb!,
      this.#make("usb", id, name, DJI, device.productId, djiSticks),
      (signal, sample, stale) => connectScreen(device, signal, sample, stale)
    )
  }

  async #openSerial(port: Port, automatic = false) {
    const controller = this.#make("serial", "DJI RC-N", "DJI RC-N", DJI, serialFilter.usbProductId, djiSticks)
    // The Log and Protocol ports share an ID. Don't keep probing a silent sibling.
    let answered = false
    const silentSibling = () =>
      automatic &&
      !answered &&
      [...this.#opened.values()].some((c) => c !== controller && c.source === "serial" && c.input)
    try {
      await this.#stream(port, this.serial!, controller, (signal, sample, stale) =>
        connectSerial(
          port,
          signal,
          (input) => {
            answered = true
            sample(input)
          },
          stale,
          silentSibling
        )
      )
    } catch (error) {
      if (!(error instanceof ControllerError) || error.name !== "NoAnswerError" || !silentSibling()) throw error
      this.#silent.add(port)
    }
  }

  async #stream(
    device: object,
    bus: EventTarget,
    controller: Controller,
    connect: (signal: AbortSignal, sample: Sample, stale: () => void) => Promise<void>
  ): Promise<void> {
    const previous = this.#sessions.get(device)
    if (previous) {
      if (this.#opened.has(device)) return previous
      await previous.catch(() => {})
      return this.#stream(device, bus, controller, connect)
    }
    // Pairing also works without start(). In that case resume just this device.
    const resume = () => {
      if (document.hidden) return
      document.removeEventListener("visibilitychange", resume)
      if (!this.#started) this.#try(this.#stream(device, bus, controller, connect))
    }
    const hide = () => {
      if (!document.hidden) return
      this.#close(device)
      if (!this.#started) document.addEventListener("visibilitychange", resume)
    }
    if (globalThis.document?.hidden) return hide()
    const abort = new AbortController()
    const close = () => this.#close(device)
    const unplug = (event: Event) => {
      if (((event as Event & { device?: object }).device ?? event.target) !== device) return
      close()
      this.#failed(disconnected())
    }
    this.#opened.set(device, controller)
    bus.addEventListener("disconnect", unplug)
    globalThis.addEventListener?.("pagehide", close)
    globalThis.document?.addEventListener("visibilitychange", hide)
    this.#detach.set(device, () => {
      abort.abort()
      this.#fresh.delete(controller)
      controller.input = null
      bus.removeEventListener("disconnect", unplug)
      globalThis.removeEventListener?.("pagehide", close)
      globalThis.document?.removeEventListener("visibilitychange", hide)
    })
    const session = connect(
      abort.signal,
      (input) => {
        this.#fresh.set(controller, performance.now())
        controller.input = input
      },
      () => this.#stale(controller)
    )
      .catch((error) => {
        if (!abort.signal.aborted) throw failure(error, "transfer")
      })
      .finally(() => {
        this.#sessions.delete(device)
        close()
      })
    this.#sessions.set(device, session)
    return session
  }

  #stale(controller: Controller) {
    this.#fresh.delete(controller)
    controller.input = null
    this.#forget(controller)
  }

  poll() {
    for (const [controller, time] of this.#fresh) if (performance.now() - time >= staleAfter) this.#stale(controller)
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
        !direct.some(
          (controller) =>
            controller.vendor === pad.vendor && controller.product === pad.product && controller.source !== "usb"
        )
    )
    const candidates = [...direct, ...others]
    for (const controller of candidates) if (this.#moved(controller)) this.#activate(controller)
    if (!this.active || !candidates.includes(this.active)) this.#activate(candidates[0] ?? null)
  }

  #try(work?: Promise<unknown>) {
    work?.catch((error) => this.#failed(failure(error, "open")))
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
    const collections = device.collections ?? []
    const known = matches(device, EDGETX) ? edgetxInput : matches(device, DJI_FPV_3) ? hidInput : null
    const generic = collections.some(joystick)
    const sticks =
      generic || known
        ? collections.filter(joystick)
        : collections.filter((c) => FLIGHT.some((f) => c.usagePage === f.usagePage && c.usage === f.usage))
    if ((!known && !sticks.length) || this.#opened.has(device)) return
    const reports = describe(sticks.length ? sticks : collections)
    const composite = sticks.length > 0 && sticks.length < collections.length
    const decode = known ?? reader(reports, !generic)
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
      throw failure(error, "open")
    }
    if (this.#opened.get(device) !== controller) return
    controller.reports = reports
    const receive = (event: Event) => {
      const { data, reportId = 0 } = event as Event & { data: DataView; reportId: number }
      if (composite && !reports.some((report) => report.reportId === reportId)) return
      controller.input = decode(data, reportId) ?? controller.input
      this.#listeners.forEach((listener) => listener(controller, reportId, data))
    }
    this.#detach.set(device, () => {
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
}
