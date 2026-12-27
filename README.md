![anystick: a radio, a gamepad and a flight stick, all pushed to the right, and a drone that leans to the right](.github/cover.png)

# anystick

[![npm version](https://img.shields.io/npm/v/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://www.npmjs.com/package/anystick)
[![npm downloads](https://img.shields.io/npm/dm/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://www.npmjs.com/package/anystick)
[![minified and gzipped size](https://img.shields.io/bundlejs/size/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A)](https://bundlejs.com/?q=anystick)
[![licence](https://img.shields.io/npm/l/anystick?style=flat&colorA=1D1D1D&colorB=FFC21A&label=licence)](https://github.com/productdevbook/anystick/blob/main/LICENSE)

Any RC transmitter, gamepad or flight stick as throttle, yaw, pitch and roll in the browser. No dependencies.

A radio does not say which stick is on which channel, and its owner can change it. So anystick knows the devices that can be known, and learns every other one with a short wizard.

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

| Device | How it connects | Setup |
|---|---|---|
| Xbox, PlayStation and other gamepads the browser calls "standard" | Gamepad API | None |
| EdgeTX and OpenTX radios in USB Joystick mode | Gamepad API or WebHID | Wizard, once |
| Other radios, simulator dongles and flight sticks that appear as a USB joystick or gamepad | Gamepad API or WebHID | Wizard, once |
| DJI FPV Remote Controller 3 | WebHID, Chrome and Edge | None for the sticks |
| DJI RC-N1 | Web Serial, Chrome and Edge | None for the sticks, it sends no buttons |

Experimental support includes the DJI RC (RM330) and RC 2 over WebUSB, and flight sticks or yokes that expose HID Simulation Controls. RC Pro models are candidates only when they use the same validated packet format. RC-N3 axis data has been replayed through the RC-N serial decoder. RC-N2 remains unverified.

Use these methods in separate button handlers, after calling `start()`:

```js
if (controllers.usb) screenButton.onclick = () => controllers.pairScreen().catch(showError)
if (controllers.hid) flightButton.onclick = () => controllers.pairFlightStick().catch(showError)
```

Screen radios require explicit selection each session. The promise stays pending while connected, like `pairSerial()`. Call `poll()` in your frame loop. The USB input becomes null after 500 ms without fresh data and closes after five seconds. The driver reads sticks and, on RM330, calibration. No button assignments are inferred. To ignore accessories with fewer axes when selecting the active device, pass `{ minimumAxes: 4 }` as the third constructor argument. Diagnostics still list those devices.

**Tested so far:** a Jumper Bumblebee radio with EdgeTX 2.12.6 on macOS, automated tests, and simulated devices in Chromium. The DJI formats come from the projects below and have not been checked on real remotes here.

## Use

```js
import { Controllers, Reader, Wizard } from 'anystick'

const controllers = new Controllers(() => console.log('Now flying with', controllers.active?.name))
controllers.start()

let reader = null

function frame(time) {
  controllers.poll()
  const device = controllers.active
  if (device?.input && reader) {
    const { roll, pitch, yaw, throttle, switches } = reader.read(device.input)
  }
  requestAnimationFrame(frame)
}
requestAnimationFrame(frame)
```

`roll`, `pitch` and `yaw` go from -1 to 1, with right and forward positive. `throttle` goes from 0 to 1. Each switch goes from -1 to 1.

`device.preset` is a ready profile, or `null` when the device has to be learned:

```js
const wizard = new Wizard(['arm', 'mode'], { mode: 3 })

function learn(time) {
  controllers.poll()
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

If `controllers.hid` is available, call `controllers.pairHid()` from a button. One picker offers joysticks, gamepads, EdgeTX radios and the DJI FPV Remote Controller 3. Use `controllers.pairSerial()` for the DJI RC-N1. On later visits `start()` reopens permitted devices. A direct input takes priority over a Gamepad entry with matching vendor and product IDs.

For other joysticks and gamepads, anystick reads the browser’s HID input descriptions. It keeps axes and buttons in report order across report IDs, skips padding, scales signed and unsigned axes to −1…1 and maps each hat to four buttons in up, right, down, left order. EdgeTX and DJI keep their dedicated readers.

For diagnostics, `controllers.devices` lists all sources after polling, including duplicate Gamepad entries and open HID devices with no decoded input yet. Gamepads expose `mapping`, HID devices expose `reports`. Call `const stop = controllers.onReport((device, reportId, data) => …)` to observe incoming HID DataViews and `stop()` to unsubscribe.

## Contributing

Contributions are welcome: issues, ideas and pull requests.

The most useful thing you can do is try your own radio, gamepad or flight stick and [open an issue](https://github.com/productdevbook/anystick/issues) that says what happened. Write the device name, your browser and system, and whether the wizard found the right sticks. Reports about DJI remotes help most, because nobody has tried them on real hardware here.

To change the code:

```sh
pnpm install
pnpm check
```

`pnpm check` checks the format, lint and types, then runs the tests and the build. Please run it before you open a pull request.

## Sources

The code is written from scratch. The formats were learned from [EdgeTX](https://manual.edgetx.org/edgetx-how-to/joystick-mapping-information-for-game-developers), [fpv-web](https://github.com/rachmataditiya/fpv-web) (MIT) for the DJI FPV Remote Controller 3, and [RCSimBridge](https://github.com/reliasdomi/RCSimBridge) (MIT) for the DJI RC-N1.

See [protocol sources and replay instructions](SOURCES.md) and [third-party notices](THIRD_PARTY_NOTICES.txt).

## Licence

MIT
