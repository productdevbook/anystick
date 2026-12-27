![anystick: a radio, a gamepad and a flight stick, all pushed to the right, and a drone that leans to the right](.github/cover.png)

# anystick

[![npm version](https://img.shields.io/npm/v/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://www.npmjs.com/package/anystick)
[![npm downloads](https://img.shields.io/npm/dm/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://www.npmjs.com/package/anystick)
[![minified and gzipped size](https://img.shields.io/bundlejs/size/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://bundlejs.com/?q=anystick)
[![licence](https://img.shields.io/npm/l/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A&label=licence)](https://github.com/productdevbook/anystick/blob/main/LICENSE)

Read throttle, yaw, pitch and roll from RC transmitters, gamepads and flight sticks in the browser. No dependencies.

Use a preset or teach the wizard which channel moves each stick.

## Install

```sh
pnpm add anystick
# or
npm install anystick
# or
yarn add anystick
# or
bun add anystick
```

## Devices

For the device pickers, use Chrome or Edge on HTTPS or localhost. We tested a Jumper Bumblebee (EdgeTX 2.12.6, macOS) and simulated devices. The DJI results below come from [other projects and recorded data](SOURCES.md). We haven’t tested these DJI remotes in a browser on real hardware.

| DJI remote | Status | How to connect |
|---|---|---|
| RC 2 (RC331) | Works (in other people's tests) | WebUSB for sticks and both dials |
| RC (RM330) | Works (in other people's tests) | WebUSB for sticks and both dials. Check the left stick direction: [sources disagree](SOURCES.md#screen-remotes) |
| RC-N1 / RC-N3 | Works (in other people's tests) | Web Serial for sticks and camera wheel |
| RC-N2 | May work | Try Web Serial if it appears as `2ca3:1020` |
| FPV Remote Controller 3 | Works (in other people's tests) | WebHID for sticks, dial and buttons |
| FPV Remote Controller 2 | May work | Gamepad or WebHID with the wizard |
| RC Pro / Pro Enterprise / Pro 2 | Not supported | No verified live stick input over WebUSB |
| RC Plus / Plus 2 / Smart Controller (RM500) | Not supported | No verified USB layout or serial ID |
| Motion Controller / RC Motion 2 or 3 / Goggles | Not supported | No direct browser mapping |

Standard gamepads have a preset. For EdgeTX in Classic USB Joystick mode, OpenTX, USB adapters and other joysticks, try Gamepad or WebHID and the wizard. Use `pairFlightStick()` for HID Simulation Controls such as yokes. Axes on separate devices are not combined.

### Connecting a DJI remote

Leave the aircraft off. Power on the remote, connect its bottom USB-C port with a data cable and wait for startup. Close DJI Assistant, other readers and other simulator tabs.

- **RC 2 or RC with a screen** — Choose the screen remote in the USB picker ([local test](SOURCES.md#physical-check)). Screen remotes only get read requests. Buttons and the mode switch are unavailable.
- **RC-N** — Choose **V1 ACM / For Protocol** in the serial picker. Avoid Log. **anystick puts the RC-N in simulator mode while connected**, including on automatic reconnect. When finished, disconnect and power cycle the remote. [RC-N1 reports](SOURCES.md#rc-n-serial) describe a reset on power cycling. Unplugging alone and RC-N3 exit behaviour are unconfirmed. With compatible replies, `axes[5]` is the mode slider and buttons 0–3 are shutter, photo/video, return-to-home and custom.
- **FPV Remote Controller 3** — Choose the joystick in the HID picker.

Check each stick on its own. In Mode 2, right and up are positive and centred throttle reads 0.50. Use the wizard for another layout or local calibration.

See the [system setup guide](setup/README.md) when the browser cannot open the remote.

- **Windows** — Check WinUSB on the screen remote’s BULK interface only, or the DJI VCOM driver for RC-N.
- **Linux** — Check USB device permissions for screen remotes or serial port access for RC-N.
- **macOS** — Allow the accessory when prompted.
- **ChromeOS** — Chrome needs a free USB interface and these remotes are unverified here.
- **Android Chrome** — Use USB host mode and accept the USB prompt, though physical stick access is unverified.

## Use

```js
import { Controllers, Reader, Wizard } from 'anystick'

let reader = null
const controllers = new Controllers(() => {
  const profile = controllers.active?.preset
  reader = profile ? new Reader(profile) : null
}, showError, { minimumAxes: 4 })
controllers.start()

if (controllers.usb) screenButton.onclick = () => controllers.pairScreen().catch(showError)
if (controllers.serial) serialButton.onclick = () => controllers.pairSerial().catch(showError)
if (controllers.hid) {
  joystickButton.onclick = () => controllers.pairHid().catch(showError)
  flightButton.onclick = () => controllers.pairFlightStick().catch(showError)
}

function frame() {
  controllers.poll()
  const input = controllers.active?.input
  if (input && reader) {
    const { roll, pitch, yaw, throttle, switches } = reader.read(input)
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
```

Call a picker from a click and start polling immediately. All pickers return `Promise<void>`. HID resolves on open or an empty selection. `pairScreen()` and `pairSerial()` stay pending for the session. Use `active?.input` to check readiness.

`start()` reopens permitted HID, screen USB and RC-N serial devices after reload or replug. Hiding the tab clears USB and serial input, closes those sessions and settles their promises. Returning to the tab starts fresh sessions automatically without another picker. Unplugging ends the session and reports a disconnect through the second constructor callback. Automatic connection errors go there too.

USB and serial input clears after 500 ms without fresh sticks. Silence ends USB after 5 s and serial after 3 s. A device that another tab still holds is retried for a moment before the error. If the remote has gone to sleep, wake it and reconnect the cable.

Handle exported `ControllerError` by `name` (`ControllerErrorName`). `CancelledError` means the picker closed. For `PermissionError`, check site and OS access. For `BusyError` or `DriverError`, check both other apps and the driver. Browsers can hide the distinction. `NoAnswerError` means no usable response, `DisconnectedError` means connection lost and `UseJoystickError` points to HID. The browser error is available as `cause` when supplied.

`ControllerOptions.minimumAxes` defaults to 0. A matching HID or serial input takes priority over Gamepad. For diagnostics, `controllers.devices` includes duplicate Gamepad entries, devices below the axis minimum and open HID devices awaiting input. Gamepads expose `mapping` and HID devices expose `reports`. Use `controllers.onReport((device, reportId, data) => …)` for HID DataViews. Call its returned function to unsubscribe.

`roll`, `pitch` and `yaw` go from -1 to 1, with right and forward positive. `throttle` goes from 0 to 1. Each switch goes from -1 to 1.

When `device.preset` is `null`, use the wizard to learn the controls.

```js
const wizard = new Wizard(['arm', 'mode'], { mode: 3 })

function learn(time) {
  controllers.poll()
  if (!controllers.active?.input) return
  const state = wizard.feed(controllers.active.input, time)
  if (state.profile) {
    localStorage.setItem(controllers.active.key, JSON.stringify(state.profile))
    reader = new Reader(state.profile, { arm: 2, mode: 3 })
  } else {
    show(state.step, state.release, state.held)
    requestAnimationFrame(learn)
  }
}
```

The steps are `rest`, `throttle-up`, `throttle-down`, `yaw-right`, `pitch-forward`, `roll-right` and one `switch:<name>` for each name you pass. `release` is true while the stick has to go back to the middle. `held` goes from 0 to 1 while a position is held. `skip()` leaves a switch out.

The second argument of `Reader` says how many positions a switch has. A button that springs back then steps through them, one press at a time.

## Contributing

Please [report results](https://github.com/productdevbook/anystick/issues) with your controller, firmware, OS, browser and which controls moved. We haven’t tested a physical DJI remote here.

```sh
pnpm install
pnpm check
```

`pnpm check` checks the format, lint and types, then runs the tests and the build. Please run it before you open a pull request.

## Sources

See [protocol sources and replay instructions](SOURCES.md) and [third-party notices](THIRD_PARTY_NOTICES.txt).

## Licence

MIT
