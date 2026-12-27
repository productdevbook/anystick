# Connect a DJI RC 2 or DJI RC (RM330)

**Try the browser first.** Keep the aircraft off. Never change USB settings during an update.
Turn on the remote, wait for the home screen and connect its bottom USB-C port with a data cable.
Unplug other DJI devices. Quit DJI Assistant 2 and other apps using the remote.

In Chrome or desktop Edge, open a site you trust that supports AnyStick.
Choose the option for a remote with a screen, select your remote and allow USB access.
Move each stick up, down, left and right. If the site follows both sticks, you're done.

Setup is experimental. It changes your computer only. We haven't tested it with a physical remote.

## Windows 10 or 11 on an x64 PC

1. Close the browser. Download **anystick-usb-setup.exe** from the [experimental setup release](https://github.com/productdevbook/anystick/releases) marked `setup-v`. Keep it for undo.
2. Double-click the file. It's unsigned. If SmartScreen warns you, choose **More info → Run anyway** only if you trust the download. Approve the administrator prompt.
3. Check that the remote shown is yours. Press **C** to connect or **Q** to close. Setup can change the Windows driver for the sticks. DJI Assistant may stop seeing the remote.
4. Read the result and press **Q**. Unplug the cable and plug it back in. If asked, restart Windows and open setup again. Try the browser.

**Undo** before using Assistant if it lost access. Close the browser, connect the same remote to the same port, open setup and press **U**. Reconnect afterward. If setup failed, try undo once and see [recovery](TECHNICAL.md#recovery).

**Blocked at work?** Ask IT. Leave security settings on. IT can use Device Manager → Properties → Details → Hardware Ids to find only the matching entry below.

| Remote | Hardware ID |
| --- | --- |
| RC 2 | `USB\VID_2CA3&PID_1021&MI_00` |
| RC (RM330) | `USB\VID_2CA3&PID_1023&MI_01` |

On that entry, note the current driver. Choose **Update driver → Browse my computer → Let me pick → Universal Serial Bus devices → WinUsb Device** if offered.
This manual route can leave out the USB address Chrome needs. The helper can't undo a manual switch. IT can try **Driver → Roll Back Driver** if available.

## Linux

Only try this for a USB permission error on a desktop with systemd. The permission covers the **whole remote**, including file transfer, for the active desktop user.

1. Download **access** from the same [experimental setup release](https://github.com/productdevbook/anystick/releases). Open a terminal in the download folder.
2. Run `sh access preview`. Check the device details and keep the serial number private. If they match, run `sudo sh access install` and type `YES`.
3. Reconnect the remote and try Chrome as your usual user. To undo, run `sudo sh access remove` and reconnect.

- **macOS** — Allow the accessory if asked. Quit Android File Transfer or Image Capture if the remote is busy.
- **Android** — Use Chrome, a phone with USB host support and a data cable or OTG adapter. Accept both permission prompts.
- **ChromeOS** — Use Chrome and disconnect the remote from any Linux virtual machine.

[Build, verification and field tests](TECHNICAL.md) · [Evidence and limitations](SOURCES.md)
