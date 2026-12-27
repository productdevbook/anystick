#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
usb=$tmp/1-1
mkdir "$usb"
echo 2ca3 > "$usb/idVendor"
echo RC-test > "$usb/serial"
echo 1 > "$usb/bConfigurationValue"
reject() {
    if ./access preview "$tmp" >/dev/null 2>&1; then
        echo "Unexpected match for $1" >&2
        exit 1
    fi
}
for pid in 1021 1023; do
    case "$pid" in
        1021) num=0 out=01 in=81 wrong=1023 ;;
        1023) num=1 out=02 in=83 wrong=1021 ;;
    esac
    port=$usb/1-1:1.$num
    mkdir "$port"
    echo "0$num" > "$port/bInterfaceNumber"
    echo ff > "$port/bInterfaceClass"
    echo 43 > "$port/bInterfaceSubClass"
    echo 01 > "$port/bInterfaceProtocol"
    for addr in "$in" "$out"; do
        mkdir "$port/ep_$addr"
        echo Bulk > "$port/ep_$addr/type"
        echo "$addr" > "$port/ep_$addr/bEndpointAddress"
    done
    echo "$wrong" > "$usb/idProduct"
    reject swapped
    echo "$pid" > "$usb/idProduct"
    ./access preview "$tmp" > "$tmp/71-anystick.rules"
    grep -Fq "ATTR{idProduct}==\"$pid\", ATTR{serial}==\"RC-test\"" "$tmp/71-anystick.rules"
    if udevadm verify --help 2>/dev/null | grep -q 'udevadm verify'; then
        udevadm verify "$tmp/71-anystick.rules"
    fi
    echo 82 > "$port/ep_$in/bEndpointAddress"
    reject input
    echo "$in" > "$port/ep_$in/bEndpointAddress"
    echo Interrupt > "$port/ep_$out/type"
    reject output
    echo Bulk > "$port/ep_$out/type"
    echo 00 > "$port/bInterfaceProtocol"
    reject protocol
    echo 01 > "$port/bInterfaceProtocol"
    echo 42 > "$port/bInterfaceSubClass"
    reject adb
    echo 43 > "$port/bInterfaceSubClass"
    echo 02 > "$port/bInterfaceNumber"
    reject number
    echo "0$num" > "$port/bInterfaceNumber"
    if [ "$pid" = 1021 ]; then mv "$port" "$tmp/saved"; fi
done
mkdir "$tmp/1-2"
echo 2ca3 > "$tmp/1-2/idVendor"
reject multiple
echo 05c6 > "$tmp/1-2/idVendor"
./access preview "$tmp" >/dev/null
for pid in 004b 0064 0047 1022; do
    echo "$pid" > "$usb/idProduct"
    reject pid
done
echo 1023 > "$usb/idProduct"
echo 'bad*' > "$usb/serial"
reject wildcard
echo RC-test > "$usb/serial"
echo 'DJI Virtual Joystick' > "$usb/product"
reject joystick
echo RC > "$usb/product"

# Redirect privileged operations into the fixture.
sed -e "s|/etc/udev/rules.d|$tmp|g; s|/sys/bus/usb/devices|$tmp|; s|/run/systemd/seats|$tmp|" \
    -e "s/\$(id -u)/0/; s/^udevadm control --reload-rules/true/" access > "$tmp/access"
file=$tmp/71-anystick.rules
mv "$file" "$tmp/expected"
printf 'YES\n' | sh "$tmp/access" install
cmp "$file" "$tmp/expected"
if printf 'YES\n' | sh "$tmp/access" install 2>/dev/null; then exit 1; fi
echo '# changed' >> "$file"
if sh "$tmp/access" remove 2>/dev/null; then exit 1; fi
mv "$tmp/expected" "$file"
sh "$tmp/access" remove
test ! -e "$file"
echo "Linux simulated devices passed."
