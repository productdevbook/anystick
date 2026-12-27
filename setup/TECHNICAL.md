# USB setup technical notes

## Scope

The setup files run offline. They send no stick commands, modify no firmware, install no certificates or services and ship no driver package. No kernel changes, ADB, test signing or Secure Boot changes are needed. See [evidence](SOURCES.md).

| Device | USB ID | Interface | Class / subclass / protocol | Bulk OUT / IN (hex) |
| --- | --- | --- | --- | --- |
| RC 2 | `2ca3:1021` | 0 | `ff/43/01` | `01 / 81` |
| RC (RM330) | `2ca3:1023` | 1 | `ff/43/01` | `02 / 83` |

These are the two supported layouts in the updated screen reader. A shared ID can't prove which product is attached. Check the physical remote. Both helpers reject a reported “Virtual Joystick”. The other candidate IDs and RC Pro family are excluded.

## Windows

The release targets native x64 Windows 10 (version 1709 or later) and 11. A 32-bit OS can't load an x64 executable. The helper checks the native architecture with IsWow64Process2 and refuses emulation on ARM64. Don't use an emulated build to install drivers. The manifest requests elevation at launch. GitHub-hosted Windows runners already run as administrators. Only Connect and Undo write settings.

The no-argument console uses the Windows display language (Turkish or English fallback). Command-line modes run without the closing prompt. Run from an administrator PowerShell in the download directory.

| Command after `.\anystick-usb-setup.exe` | Effect |
| --- | --- |
| `simulate` | Test device lists, descriptors and recovery decisions using fake data. |
| `probe` | Find the local Microsoft WinUSB model without attaching hardware. |
| `check` | Inspect the live instance and preview without changes. No remote is a successful dry run. |
| `apply` / `undo` | Review the plan and type `YES` to proceed. |

Exit 2 means reconnect or restart as instructed and check again. Exit 1 indicates refusal, cancellation or failure. Keep the output private. It can identify your device.

The helper counts present DJI parents and candidate children. The Android ID `18d1:4ee7` can indicate startup or another device. It never qualifies for setup. The helper checks the child hardware and compatible IDs, the composite parent service, and the parent driver key on the upstream hub port. It reads the single active configuration and checks alternate setting zero and both bulk addresses before any change. An interface association grouping this function with other interfaces is rejected.

Only an unbound child or a recognized DJI libusb driver with an exact local INF model can be switched. An existing WinUSB binding needs only a missing device interface GUID. The helper uses a single-INF SetupAPI list and DiInstallDevice on one instance. A machine-wide mutex serializes changes. It rechecks the instance, parent arrival time, driver, GUID state and saved record after confirmation. It checks again after installation before writing a GUID and verifies the live WinUSB path and pipes when available. Hotplug and Windows driver installation cannot form one atomic operation. Leave the cable in place until the result appears.

## Recovery

Before a change, setup saves and flushes the original INF name, model ID, install section, version and service under `HKLM\SOFTWARE\AnyStick\UsbUndo1` by child instance. Keep the original package installed. Reconnect to the same port, close USB apps and run `check`. If Windows requested a restart, restart first. Repeat Connect to finish a missing address, or Undo to restore the previous state.

- Undo preflights the saved INF and restores it before removing the helper's sole GUID. An interrupted install that leaves the child unbound can also be restored. If there was no driver originally, the null driver clears that child's settings and can leave a warning icon. Windows can pick a driver later.
- If Assistant has already rebound the child to a recognized DJI driver, Undo keeps that binding. It removes only the helper's own address if present and clears the record after verification. An unfamiliar driver, conflicting GUID or missing saved package stops automatic recovery. There's no automatic downgrade.
- If recovery stops, keep the record. In Device Manager check the [exact child ID](README.md#windows-10-or-11-on-an-x64-pc). Try **Driver → Roll Back Driver** or select the original local driver under **Update driver → Browse my computer → Let me pick**. Consult IT if uncertain. Never remove a shared package or change the composite parent, ADB or media function. Run Undo again after the original binding returns.
- If WinUSB was already bound, undo removes only the helper's address. Reconnect after undo. A GUID becomes active when the driver starts.

## Linux

Check `lsusb` and `getfacl /dev/bus/usb/BBB/DDD` using the listed bus and device numbers. A media rule may already grant access. Check `snap connections chromium` for raw-usb or `flatpak info --show-permissions org.chromium.Chromium`. Try a native browser package if sandbox permissions interfere. Close media importers and USB apps. Leave ModemManager running.

The standalone script checks the active sysfs interface and endpoint addresses before preview and again after confirmation. It requires a usable serial, one DJI device and a local systemd seat for installation. It creates `/etc/udev/rules.d/71-anystick.rules` without overwriting an existing file. Removal compares the exact rule first. On subsequent connections udev can match vendor, product, serial and the interface triple. The packed triples lack interface numbers and endpoints. Devices sharing all those values also share the permission. USB device ACLs cover every function. Skip the rule if this is unacceptable.

## Build and verification

In an x64 Visual Studio Developer Command Prompt with the Windows SDK, from `setup\windows` run

```bat
cl /std:c17 /utf-8 /W4 /O2 /MT /Fe:anystick-usb-setup.exe rc-usb.c setupapi.lib cfgmgr32.lib advapi32.lib ole32.lib winusb.lib /link /dependentloadflag:0x800 /MANIFEST:EMBED /MANIFESTUAC:"level='requireAdministrator' uiAccess='false'"
anystick-usb-setup.exe simulate
anystick-usb-setup.exe probe
anystick-usb-setup.exe check
```

For a diagnostic build without the elevation prompt, substitute `asInvoker` for `requireAdministrator`. Live hub queries can require administrator access. The change commands independently require elevation.

On Linux from `setup/windows`, use a temporary directory for the portable tests and a compile-only Windows check. The MinGW command omits the release manifest.

```sh
tmp=$(mktemp -d)
cc -Wall -Wextra -Werror -fsanitize=address,undefined rc-usb.c -o "$tmp/sim" && "$tmp/sim" simulate
x86_64-w64-mingw32-gcc-posix -Wall -Wextra -Werror -Os -static -o "$tmp/anystick-usb-setup.exe" rc-usb.c -lsetupapi -lcfgmgr32 -ladvapi32 -lole32 -lwinusb
shellcheck ../linux/access ../linux/test.sh
../linux/test.sh
actionlint ../../.github/workflows/windows.yml
```

The [workflow](../.github/workflows/windows.yml) packages the tested unsigned EXE and the Linux script from the source commit. Only pushes of `setup-v*` tags publish an experimental prerelease. The npm workflow matches `v*` separately. Compare `Get-FileHash .\anystick-usb-setup.exe` with SHA256SUMS or use `sha256sum -c SHA256SUMS` with both files downloaded. A matching hash checks file integrity. To verify build provenance for each file, use GitHub CLI, for example

```sh
gh attestation verify anystick-usb-setup.exe --repo productdevbook/anystick --signer-workflow productdevbook/anystick/.github/workflows/windows.yml
```

GitHub's attestation links the file to the build. Windows still sees an unsigned executable.

## Field test for each remote

Use a test PC and leave the aircraft off. Record OS, browser and firmware versions and whether Assistant was installed. Redact serial numbers and instance suffixes.

1. Start with the [browser procedure](README.md). Check the table above against Device Manager or `lsusb -v -d 2ca3:1021` / `lsusb -v -d 2ca3:1023` and `lsusb -t`. On Windows save `check` output and the parent and sibling drivers. Compare clean and Assistant-equipped PCs if available.
2. Check the no-device, startup and two-device screens. With one remote, press Q and confirm nothing changed. Reopen, unplug before pressing C and verify refusal. Reconnect. Avoid unplugging during installation.
3. If needed, use Connect or install the Linux rule. Reconnect, restart if requested, repeat `check` on Windows and confirm only the intended child changed. Check MTP and ADB bindings. On Linux check the active user's ACL.
4. Pair on a trusted AnyStick site. Verify all four axes, direction, centering, responsiveness and reconnection. Unplug during browser use and check input stops. Inspect `chrome://device-log` for USB errors.
5. Close the site. Undo, reconnect, compare against the original state and verify Assistant detection and file transfer without starting an update. A driver check alone cannot prove stick data works.
