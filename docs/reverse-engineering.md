# Reverse engineering notes

Everything below documents how the Windows-only DeepCool app (v1.2.17)
was reversed to get the AK500S-DIGITAL running natively on Linux:
the packet protocol, the report IDs, the Electron/ASAR internals and the
live verification sessions. The tooling used for the investigation
(probe.py, panel.js) stayed in the original dev workspace.

---

# DeepCool AK500S-DIGITAL on Linux

Reverse-engineering the Windows-only DeepCool app (v1.2.17) to drive your
`AK500S-DIGITAL` cooler/display (USB `3633:0004`) natively on Linux.

**Verdict: yes, this is very doable.** The app is Electron + Vue 3, the device
speaks a simple vendor HID protocol, and the app's own test suite (shipped
inside `app.asar`) contains the exact packet literals. A dependency-free
daemon here already reads your CPU sensors and assembles verified packets.

## What the reverse engineering found

| Fact | Evidence |
|---|---|
| App is Electron; installed via Wine but **never actually ran** (no userData/logs) | `~/.wine/drive_c/DeepCool/`, missing `AppData/Roaming/DeepCool` |
| Full source tree (tests, docs) ships inside `app.asar` | `deepcool-re/extracted/` (extracted with @electron/asar) |
| Main process is V8 bytecode; strings expose service classes: `Ak500sUsbService`, `Ak400UsbService`, `Ak500proController`, ... | `strings extracted/out/main/index.jsc` |
| Device: HID 1.10, vendor usage page `0xFF00`, interrupt IN/OUT 64-byte endpoints | `lsusb -v -d 3633:0004`, HID report descriptor in sysfs |
| Report IDs: `0x02/0x03/0x04` (63-byte feature+output pairs), `0x05` (small control fields), `0x10` (63-byte in + out) | decoded report descriptor (126 bytes) |
| `hidraw2` is the device (`MODALIAS=hid:...v00003633p00000004`) | `/sys/class/hidraw/*/device/uevent` |
| UI shows a **2-digit** readout; AK500S-DIGITAL = CPU temp + CPU usage only (no fan control — that's for `-PRO`/AIO models) | `extracted/out/renderer/assets/index-4055e588.js` |

### Verified wire protocol (report ID `0x10`)

From `extracted/tests/ak400-003b.test.cjs` (the AK400-DIGITAL family).
Live-confirmed 2026-12-14: a real AK500S-DIGITAL accepted these packets from
Linux (see "Live verification" below).

| Action | Packet |
|---|---|
| Init | `10 aa 00 00 00 00 00 00 00 00 00` |
| Show CPU temp (95 °C) | `10 13 04 00 09 05 01` |
| Show CPU usage (37 %) | `10 4c 04 00 03 07 01` |
| Alternating mode | app sends 12 updates per cycle (exact sequence unverified) |
| Fan control (LQ/-PRO series, not AK500S) | `10 68 01 08 0c 01 ...` |

Digits are plain decimal (`95` → `09 05`); the trailing `01` is the °C/% flag
(`C` in the tests; the `F` variant's byte value is unverified).

### Windows-only parts (all bypassable on Linux)

- `FanControlService.exe` (hidapi + **PawnIO** kernel driver) — AIO fan control only.
- `SensorBridge`/`HWiNFO64.dll` named-pipe sensors — replaced here by sysfs (`k10temp` etc.).
- `winreg`, auto-updater (`152.136.33.187:888`) — irrelevant.

## Files

- `ak500s.js` — zero-dependency daemon (pure `/dev/hidraw` I/O + sysfs sensors).
- `panel.js` — zero-dependency web UI (start/stop, mode, interval, live readouts, log).
- `deepcool-ui.js` — **the official DeepCool app UI, running natively on Linux**
  (see below). Serves the real Vue renderer extracted from the ASAR behind an
  IPC shim; drives the physical display from the app's own controls.
- `probe.py` — live diagnostics (IN-report listening, feature-report ioctls, packet sender).
- `udev/99-deepcool-ak500s.rules` — one-time setup for non-root access.

## Usage

```bash
# 1. Sanity check (no root needed): should find /dev/hidraw2 and print packets
node ak500s.js --dry-run
node ak500s.js --selftest        # asserts packets match the verified literals

# 2. One-time: grant your user access to 3633:* hidraw devices
sudo cp udev/99-deepcool-ak500s.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=hidraw
# trigger alone is enough (no replug needed); replug only as a fallback

# 3. Live probe — watch the physical display during this:
sudo python3 probe.py seq        # init -> temp -> usage -> alternating
sudo python3 probe.py listen 10  # what does the device send back?
sudo python3 probe.py features   # read feature reports 02/03/04/05/10

# 4. Run the display daemon (after step 2, no sudo needed):
node ak500s.js --mode temp       # or: usage | alt | off
node ak500s.js --mode alt --interval 3000

# 5. Web UI (replaces the CLI daemon while it runs — one writer at a time):
node panel.js                     # then open http://127.0.0.1:8421
node panel.js --port 9000         # optional port
node panel.js --run               # auto-start the display loop on boot
```

# 6. The real DeepCool app UI (replaces panel.js while it runs):
node deepcool-ui.js               # then open http://127.0.0.1:8422
node deepcool-ui.js --interval 5  # display refresh seconds (default 3)
node deepcool-ui.js --no-device   # UI only, no hardware writes
node deepcool-ui.js --verbose     # log every IPC call + display packet
```

### The official UI clone (`deepcool-ui.js`)

This runs the **actual DeepCool app interface** on Linux — not a recreation.
The renderer is the app's own Vue 3 bundle (readable JS from `app.asar`);
the Windows main process is V8 bytecode, so instead of Electron we serve the
renderer from Node and shim its IPC layer:

- `window.ipcRenderer.invoke(...)` → `POST /__ipc` → Node handler map
- `window.ipcRenderer.on(...)` / `window.electron.ipcRenderer.on(...)` → SSE `/__events`
- `window.api`, `window.electron` stubs for anything else the bundle touches

Channels the AK500S-DIGITAL flow needs (all implemented, real data):

| Channel | Source |
|---|---|
| `app/get-setting` / `app/set-setting` | `ui-state.json` (language, °C/°F, launch) |
| `app/get-device-list` | sysfs probe for `3633:0004` → AK500S-DIGITAL card |
| `app/get-sensors-data` | k10temp + `/proc/stat` + `/proc/meminfo` + `nvidia-smi` + RAPL + `/proc/net/dev` + `/sys/block/*/stat` + nvme hwmon (1 s sampler) |
| `app/get-disk-list` | `df` — real filesystems only, `/` first then by size (GB + used %) |
| `app/get-systeminfo` | includes `gpu[]` with PCIe bus string (`addr speedGT/s xlanes`) for the UI's PCIe readout |
| `ak/get-device-info` / `ak/update-device-info` | persisted mode + display loop restart |
| `ak/update-change-flag` | raw 1/0 flag telling the UI which value the LCD shows |
| `sys/*`, `app/check-*-update` | no-ops (window buttons, "no updates") |

Display loop (one writer, same as panel.js — stop it first): mode 1 = temp
only, mode 2 = usage only, mode 3 = alternate every `--interval` seconds,
mode 0 = idle. Mode changes in the app UI hit the physical cooler immediately.

**Verified live 2026-12-14** (in-app browser): home monitor screen, device
list card (real product image, live temp/usage), device page with 7-segment
preview, temp-only ↔ usage-only switching on the physical LCD, dynamic
alternating mode (UI preview follows the flag), and °C/°F settings toggle
all work. Two caveats found and handled: `ak/update-change-flag` must return
the raw flag (the renderer compares it directly — wrapping it in `{code,data}`
crashes the Vue render); and the °F setting only affects the **UI** — the
wire protocol's °C flag byte is what we send, so the LCD stays °C until an
°F packet variant is verified.

**Full system stats (2026-12-15):** every home-screen card now shows live data —

- **GPU** — `nvidia-smi` (name, temp, load, power draw, VRAM in GB, core + memory
  clocks), polled every 2 s and cached. Falls back to amdgpu hwmon +
  `gpu_busy_percent` if `nvidia-smi` is missing. The UI's GPU dropdown lists
  both GPUs (NVIDIA default, AMD iGPU) from `get-systeminfo`.
- **CPU power** — RAPL `energy_uj` deltas (W). Works on this box even with
  `intel-rapl:0/enabled = 0`; if it ever reads 0, enable it with
  `echo 1 | sudo tee /sys/class/powercap/intel-rapl:0/enabled`.
- **Network** — `/proc/net/dev` deltas in KB/s (lo/tailscale/docker/veth skipped).
- **Disk** — read/write MB/s from `/sys/block/*/stat` sector deltas (loop/dm/sr
  skipped) + SSD temperature from nvme hwmon (hottest drive).
- **Storage list** — `df`-based; the Disk card renders the first entry
  (`/` here, 98% full — progress bar goes red) plus the other mounts.
- **Connectivity** — ethernet `active` / wifi `connected` / bluetooth `on`
  (operstate + rfkill), so the sidebar status icons light up.

## Live verification (2026-12-14, this machine)

**Confirmed:**
- The real AK500S-DIGITAL accepted the AK400-family packets over
  `/dev/hidraw2` — init, temp, usage, and alternating writes all succeeded.
- Digit encoding live: 49 °C → `10 13 04 00 04 09 01`, 48 % → `10 4c 04 00
  04 08 01` (bytes 4/5 = tens/ones; bytes 2–3 stay `04 00`).
- The device is silent on IN (no spontaneous reports in a 10 s listen) — it's
  a write-only display; nothing to poll.
- Feature-report ioctls are unavailable on this kernel — irrelevant here since
  the display is driven purely by OUT writes.
- The udev rule took effect with just `udevadm trigger` (no replug); the daemon
  runs as the user, no sudo.
- CPU sensing via `k10temp` + `/proc/stat` works (Ryzen 9700X).
- Sustained run: daemon ran 10+ minutes at the 3-second interval (200+ writes,
  temps 56–76 °C) with zero errors.
- **Display rendering confirmed** (2026-12-14): the LCD showed live CPU temps
  tracking the daemon's writes.
- Web UI (`panel.js`) verified end-to-end: start/stop, temp/usage/alt modes,
  interval changes, live sensor readouts, activity log — all driving the real
  display over `/dev/hidraw2`.

**Still unknown:** the display-off packet (`off` mode / the panel's Off button
are marked guesses); the °F flag byte; the app's exact 12-update alternating
sequence (the panel's Alternate mode emulates it by re-sending temp/usage on
a timer).

## Next phases (if you want more)

1. ~~**Full UI**~~ **DONE** — `deepcool-ui.js` runs the official renderer on
   Linux via the IPC shim above (browser-based; no Electron download needed).
   Remaining: verify the °F wire flag byte, the display-off packet, and the
   Windows app's exact 12-packet alternating sequence.
2. **Fan control** for `-PRO`/AIO models via the `0x68` packets (see
   `extracted/tests/lq-device-routing.test.cjs`) or plain hwmon/PWM.
3. Evidence lives in `../deepcool-re/` (`extracted/` full tree, `app-only/`
   pruned tree used for the REA analysis).
