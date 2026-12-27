# Flight controller sources

## Evidence

- [Linux RC 2 hardware test](https://github.com/rusty407/dji-rc2-linux-joystick/tree/20e1f522847a21174b847a517d8bbfb0e1fe3583) reports USB 2ca3:1021, interface 0, bulk endpoints 01 and 81. Its [link implementation](https://github.com/rusty407/dji-rc2-linux-joystick/blob/20e1f522847a21174b847a517d8bbfb0e1fe3583/rc2link.py) increments the request sequence from 34eb. Its [polling loop](https://github.com/rusty407/dji-rc2-linux-joystick/blob/20e1f522847a21174b847a517d8bbfb0e1fe3583/rc2_joystick.py) checks for matching responses. The status payload prefix rc331 is evidence of model identity. Its absence is inconclusive.
- [Windows RC 2 hardware test](https://github.com/v1kr4m-ai/DJI_RC2_bridge/tree/f347d972e364249a3e176587f7c9d080abb7ee0d) confirms 1021 and interface 0. Its [USB transport](https://github.com/v1kr4m-ai/DJI_RC2_bridge/blob/f347d972e364249a3e176587f7c9d080abb7ee0d/src/usb_transport.py) lists 0047 as another candidate. Neither product ID alone proves the model. We require interface 0, class ff, subclass 43 and bulk endpoints in both directions. The descriptor check still needs Mac testing. We use its [512-byte read size](https://github.com/v1kr4m-ai/DJI_RC2_bridge/blob/f347d972e364249a3e176587f7c9d080abb7ee0d/src/rc_connection.py). We counted the upstream emulator and this fork as one implementation family.
- [DUML framing](https://github.com/rusty407/dji-rc2-linux-joystick/blob/20e1f522847a21174b847a517d8bbfb0e1fe3583/duml.py) and [Windows parser](https://github.com/v1kr4m-ai/DJI_RC2_bridge/blob/f347d972e364249a3e176587f7c9d080abb7ee0d/src/duml.py) document CRCs and the 32-byte response. Frame type keys are length/set/command. RC 2 stick data comes from 06/01 responses.
- [Captured stick sweep](https://github.com/rusty407/dji-rc2-linux-joystick/blob/20e1f522847a21174b847a517d8bbfb0e1fe3583/capture_nosim.log) contains 1331 payloads with status 0 and channel tags 1–6. Little-endian right X/Y, left Y/X and left/right dials start at packet offsets 12, 15, 18, 21, 24 and 27. All six span 364–1684 and start at 1024. This yields a half-span of 660. Other formats are counted as rejected. No physical button mapping is assumed.
- [Game profile](https://github.com/productdevbook/anystick/blob/801bed9c337c2cb3a238a91c5993ca3d98c0ffa9/src/profile.ts) consumes the first four axes as roll, pitch, throttle and yaw. A replay through Reader gave throttle 0.5 at center and 0–1 end to end. The other three axes span −1 to 1.
- [WebUSB on macOS](https://developer.chrome.com/docs/capabilities/build-for-webusb) requires an available interface.

## Verification

Run `pnpm test`.

To reproduce the optional replay, use the Linux project's pinned revision above. From its directory, run the following Python with the reference duml.py. The stick payloads are measured. Headers, sequence numbers and checksums are reconstructed.

```python
import duml
with open('replay.bin', 'wb') as out, open('capture_nosim.log') as log:
    for i, line in enumerate(row for row in log if row[0].isdigit()):
        payload = bytes.fromhex(line.split()[1])
        out.write(duml.build(6, 10, 0x34eb + i, 128, 6, 1, payload))
```

Set RC2_CAPTURE to the absolute path of replay.bin and rerun the Node protocol tests.

## Game integration and limits

The WebUSB session supports both RC 2 and RM330. A controller must expose all four stick axes to fly. The transport table describes connection options, not a certification of individual radios.

| Family | Input path | Evidence and limits |
| --- | --- | --- |
| Standard gamepads, including Xbox and PlayStation layouts | Gamepad API | The standard browser mapping selects the existing [anystick profile](https://github.com/productdevbook/anystick/blob/801bed9c337c2cb3a238a91c5993ca3d98c0ffa9/src/profile.ts). Other layouts use the learning wizard. |
| EdgeTX, OpenTX, USB simulator adapters | Gamepad API or WebHID joystick | Use [EdgeTX USB joystick mode](https://manual.edgetx.org/color-radios/model-settings/model-setup/usb-joystick). [Spektrum WS2000](https://www.spektrumrc.com/product/spektrum-ws2000-wireless-simulator-usb-dongle/SPMWS2000.html) exposes a USB game controller. [Liftoff](https://www.liftoff-game.com/support?category=1&post=44&topic=3) lists FrSky and Spektrum adapters. Compatibility here depends on the browser exposing the axes. |
| Flight sticks, helicopter controls and yokes | WebHID Simulation Controls | [USB-IF HID Usage Tables §5](https://usb.org/sites/default/files/hut1_2.pdf#page=55) page 02 application usages 01, 04, 09, 0A, 20, 21, 24. Decode the selected reports through anystick. [Chrome WebHID](https://developer.chrome.com/docs/capabilities/hid) requires user permission. No separate pedal or throttle merging. |
| DJI FPV 3 | WebHID | Existing anystick report decoder, [reference](https://github.com/v3rm0n/dji-fpv3). The FPV Remote Controller 2 is a separate model. Try normal joystick pairing if the OS exposes it. |
| DJI RC-N1, N2, N3 | Web Serial | Existing anystick 38-byte response. [Mac RC-N3 measurements](https://github.com/andreapianidev/djirc-mac/blob/6abe0d730f5551eee0c7447f5afc2b1a1dd9b6ae/docs/PROTOCOL.md) confirm the RC-N1 axis offsets. A second serial port may be silent. Select the other port if needed. RC-N2 is a candidate via [Overfly](https://getoverfly.com/guides/dji-controller/). No RC-N button commands added. |
| DJI RC (RM330) | WebUSB, product 1023 | [Measured calibration and channel directions](https://github.com/deviverr/DJI-RC-Emulator/blob/6ca0c5abb25c1a0222ab6a3eb22bfe944f88f0b1/src/duml.py) and [fixture](https://github.com/deviverr/DJI-RC-Emulator/blob/6ca0c5abb25c1a0222ab6a3eb22bfe944f88f0b1/tests/test_duml.py). Read 06/38 once successfully before 06/F5. Six 12-bit channels, separate spans below and above center. Reverse left vertical and horizontal. Reject missing or unordered calibration. Never write calibration. |
| DJI RC 2, RC Pro family | WebUSB | RC 2 capture above. [Product candidates](https://github.com/deviverr/DJI-RC-Emulator/blob/6ca0c5abb25c1a0222ab6a3eb22bfe944f88f0b1/src/usb_transport.py) include 004B and 0064. [Overfly](https://getoverfly.com/guides/dji-controller/) lists RC 2 and Pro 2 experimentally. Pro variants only work here if they return the same validated six-channel format. No confirmation on physical hardware. |

The driver requests at most one sample every 10 ms, based on the [Linux reader's 100 Hz default](https://github.com/rusty407/dji-rc2-linux-joystick/blob/20e1f522847a21174b847a517d8bbfb0e1fe3583/rc2_joystick.py). Retry at 250 ms, pause after 500 ms without a fresh sample and close after 5 s of silence. These are engineering timeouts. HID devices may emit only on movement, so they use a 10 s initial detection window and disconnect events thereafter. No automatic button assignments.

Run `pnpm test` from the root. Set RCN3_CAPTURE to [rc-n3-axis-isolation-90s.csv](https://github.com/andreapianidev/djirc-mac/blob/6abe0d730f5551eee0c7447f5afc2b1a1dd9b6ae/captures/rc-n3-axis-isolation-90s.csv) for the optional 20627-row axis replay. It reconstructs channel fields for serialInput, not the USB session.
