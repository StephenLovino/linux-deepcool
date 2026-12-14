# DeepCool Linux

The official DeepCool app, running natively on Linux. It serves the app's own
desktop UI from a small zero-dependency Node backend and drives your
AK500S-DIGITAL cooler's LCD — no Windows, no Wine.

![Dashboard](screenshots/dashboard.png)

## Features

- **The real UI** — the DeepCool app's own Vue interface, served at
  `http://127.0.0.1:8422` with its Electron IPC layer shimmed onto a Node
  backend (settings pages, device cards, monitor graphs all work)
- **Live stats** — CPU temperature and usage (k10temp + `/proc/stat`), GPU via
  `nvidia-smi` or amdgpu sysfs, memory, disk and network throughput, real disk
  list from `df`
- **The physical display works** — CPU temperature, CPU usage or alternating
  readouts on the AK500S-DIGITAL's LCD, fed from your own sensors; switching
  modes in the UI hits the cooler immediately
- **Fan control & Computer Configuration pages** — the app's own pages, wired
  to real system data wherever Linux exposes it
- **Launchable** — `.deb` package with desktop entry, icon and AppData
  metadata; optional systemd user service keeps the display daemon running at
  login
- **No sudo at runtime** — a udev rule gives your desktop user access to the
  `3633:*` HID devices; everything else is plain userspace
- **No telemetry, no Windows, no Wine** — plain Node + hidraw on your machine

### The app's pages

| Device | Smart Global Fan Control | Computer Configuration |
|---|---|---|
| ![](screenshots/devices.png) | ![](screenshots/fan-control.png) | ![](screenshots/spec.png) |

## Install

### 1. Build and install the package

```bash
git clone https://github.com/StephenLovino/linux-deepcool.git
cd linux-deepcool
./packaging/build-deb.sh        # add --renderer <dir> if your assets live elsewhere
sudo apt install ./dist/deepcool-linux_*_all.deb
```

The package pulls in `nodejs` (>= 18) if you don't have one. On Fedora or other
non-Debian systems, unpack the `.deb` manually (`dpkg-deb -x`) and follow the
file layout in `packaging/build-deb.sh`.

### 2. Install the UI assets (once)

The desktop interface is DeepCool's proprietary renderer, so it is **not**
shipped with this project. Extract it once from the official DeepCool app you
own (the Windows app, via Wine, or its installer):

```bash
deepcool-get-renderer
```

It auto-detects a Wine-installed DeepCool app or a `DeepCool-*-setup.exe` in
`~/Downloads`. You can also point it anywhere:

```bash
deepcool-get-renderer /path/to/app.asar
deepcool-get-renderer /path/to/DeepCool-install-dir
deepcool-get-renderer /path/to/DeepCool-setup.exe
```

### 3. Launch

(Re)plug the cooler, then start **DeepCool Linux** from your app menu — or run
`deepcool-linux`. The dashboard opens at `http://127.0.0.1:8422`.

### Optional: display daemon at login

```bash
systemctl --user enable --now deepcool-linux.service
```

## Usage

Everything happens in the UI: pick the device, switch the LCD between
temperature / usage / alternating, change language and °C/°F. Settings persist
in `~/.config/deepcool-linux/ui-state.json`.

Run the daemon directly with flags:

```bash
node /opt/deepcool-linux/src/deepcool-ui.js \
  --port 8422 --interval 3 --device /dev/hidraw2
node /opt/deepcool-linux/src/deepcool-ui.js --no-device   # UI only
node /opt/deepcool-linux/src/deepcool-ui.js --verbose     # log every IPC call
```

Only one process should drive the display at a time — stop the systemd service
before running the daemon manually.

## Requirements

- Linux with `hidraw` (any modern distro), Node.js >= 18, a browser
- A **DeepCool AK500S-DIGITAL** (USB `3633:0004`). Other `3633:*` devices may
  speak a different protocol — the AK500S-DIGITAL is the verified one
- The official DeepCool app (v1.2.17 verified) for the UI asset extraction

## How it works

The Windows app (Electron + Vue 3) was reverse-engineered: the device speaks a
simple vendor HID protocol on report ID `0x10`, and the app's own renderer is
fully readable JavaScript inside its `app.asar`. This project serves that
renderer from Node and answers the IPC channels the AK500S-DIGITAL flow uses
with real Linux sensor data. Full details and the verified packet literals are
in [docs/reverse-engineering.md](docs/reverse-engineering.md).

## Not affiliated / assets

This project is **not affiliated with or endorsed by DeepCool**. The desktop UI
assets are DeepCool's proprietary files: they are not distributed here — you
extract them yourself from the official app you own. "DeepCool", "AK500S" and
related product names are trademarks of their respective owner. The application
icon is original artwork. See [NOTICE.md](NOTICE.md).

## License

GPL-3.0-or-later. See [COPYING](COPYING).
