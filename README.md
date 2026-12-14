# Polar H10 desktop and web dashboard

A Python port of the [Polar BLE SDK](https://github.com/polarofficial/polar-ble-sdk)
for the **Polar H10** chest strap, using [`bleak`](https://github.com/hbldh/bleak)
for Bluetooth. It runs on **macOS, Windows 10/11 and Linux (BlueZ)** and comes with
a command-line tool and a live browser dashboard for ECG, heart rate, HRV and motion.

The project lives in [`desktop/`](desktop/): the `polarh10` Python package and
its tests.

![Live dashboard: vitals and ECG monitor](desktop/docs/screenshots/dashboard-top.png)

<sub>Most screenshots use the built-in demo mode (`polar-h10 dashboard --demo`), which simulates a strap. [Two more below](#from-a-real-strap) come from a real Polar H10.</sub>

| Stream | Source | Rate | Units |
|---|---|---|---|
| Heart rate + RR intervals | Standard BLE Heart Rate service | ~1 Hz | bpm, ms |
| ECG | Polar PMD service | 130 Hz | µV |
| Accelerometer | Polar PMD service | 25/50/100/200 Hz, ±2/4/8 G | milli-G |
| Battery, device info | Standard BLE services | on request | %, strings |

## Install

Python 3.9 or newer.

```bash
git clone https://github.com/kr4ckhe4d/polar-ble-dashboard.git
cd polar-ble-dashboard/desktop
python3 -m venv .venv && source .venv/bin/activate
pip install -e .
```

(or `uv venv && uv pip install -e .`)

This repository is a fork of the Polar BLE SDK, which is large. To download only
this folder:

```bash
git clone --filter=blob:none --sparse https://github.com/kr4ckhe4d/polar-ble-dashboard.git
cd polar-ble-dashboard && git sparse-checkout add desktop && cd desktop
```

## Before you start

* **Wear the strap and wet the electrodes.** The H10 only advertises when it
  senses skin contact.
* **Disconnect it from other apps** (Polar Flow, Polar Beat, Strava, your watch).
  An H10 accepts two connections at most, and the PMD (ECG/ACC) service works
  with only one client at a time.
* **macOS:** the first run asks for Bluetooth permission for your terminal app
  (System Settings → Privacy & Security → Bluetooth). Addresses on macOS look
  like UUIDs, not MAC addresses: that is normal.
* **Linux:** needs BlueZ 5.55+; your user must be allowed to use Bluetooth (often
  the `bluetooth` group).
* There's no need to pair the H10 in your OS Bluetooth settings.

## Command line

```bash
polar-h10 scan                       # list nearby Polar devices
polar-h10 info                       # model, firmware, battery, supported ECG/ACC settings
polar-h10 stream                     # live heart rate + RR intervals
polar-h10 stream --hr --ecg --acc    # everything at once
polar-h10 stream --ecg --csv recordings --duration 300   # 5 min of ECG to CSV
polar-h10 stream -d A1B2C3D4 --acc --acc-rate 100 --acc-range 4
```

`-d/--device` takes either the BLE address or the 8-character device ID printed
on the sensor (it is also the end of the advertised name `Polar H10 A1B2C3D4`).
Without it, the first H10 found is used. Add `-v` for debug logging.
`python -m polarh10 ...` works too.

CSV files (`--csv DIR`):

* `hr-*.csv`: `host_time, bpm, rr_ms (space separated), contact`
* `ecg-*.csv`: `host_time, sensor_ns, microvolts`
* `acc-*.csv`: `host_time, sensor_ns, x_mg, y_mg, z_mg`

`host_time` is your computer's Unix time when the packet arrived. `sensor_ns` is
the H10's own per-sample clock in nanoseconds. It is precise for intervals
between samples, but its origin isn't wall-clock time.

## Live dashboard

```bash
polar-h10 dashboard              # opens http://localhost:8765 in your browser
polar-h10 dashboard --demo       # simulated strap, to try it without one
```

A local web server talks to the H10 over Bluetooth and streams every sample to
the page over a WebSocket. It reconnects by itself if the strap drops out.
Several browser tabs can watch at once. Use `--host 0.0.0.0` to watch from a
phone or tablet on the same network.

![Heart rate trend, time in zone, RR tachogram, Poincaré plot and RR histogram](desktop/docs/screenshots/dashboard-trends.png)

![HRV analysis table and Lomb–Scargle frequency spectrum](desktop/docs/screenshots/dashboard-hrv.png)

![Accelerometer in motion view, posture, stream diagnostics, device details and event log](desktop/docs/screenshots/dashboard-motion.png)

<details>
<summary>Full page</summary>

![The whole dashboard](desktop/docs/screenshots/dashboard-full.png)

</details>

### From a real strap

A 13-minute session with a real Polar H10:

![RR tachogram, Poincaré plot, RR histogram, HRV analysis and frequency spectrum from a real Polar H10](desktop/docs/screenshots/live-rr-hrv.webp)

The accelerometer in Raw view while keeping still. Gravity shows up as about
−1000 mG on X, which the posture panel reads as upright:

![Raw accelerometer and posture panel from a real Polar H10](desktop/docs/screenshots/live-accelerometer.webp)

What the page shows:

* **Vitals:** heart rate with zone, skin contact, session min/avg/max; last RR
  and instantaneous HR; RMSSD/SDNN; DFA α1; breathing rate; movement and posture.
* **ECG monitor:** sweeping trace on ECG paper (12.5/25/50 mm/s, auto or fixed
  gain, 1 mV calibration pulse), optional baseline filter, R-peak markers from a
  Pan–Tompkins-style detector, and a Freeze control (Space).
* **Heart rate trend** with zone bands, plus **time in zone** (set age or max HR in ⚙).
* **RR tachogram** with artifact and ectopic beats flagged, a **Poincaré plot**
  with SD1/SD2 ellipse, and an **RR histogram**.
* **HRV analysis** over a 1, 2 or 5 minute window:
  * time domain: mean/median RR, SDNN, RMSSD, ln RMSSD, SDSD, pNN50/20, CV,
    HR stats, triangular index, Baevsky stress index;
  * frequency domain: Lomb–Scargle VLF/LF/HF power, n.u., LF/HF, peak frequencies;
  * nonlinear: SD1, SD2, SD1/SD2, ellipse area, DFA α1.
* **Accelerometer:** X/Y/Z and |a|, raw or "Motion" (gravity removed). A
  **posture** bubble level shows tilt, lean and side angles, activity level and
  step cadence.
* **Diagnostics:** measured ECG/ACC sample rates, frame counters, parse errors,
  latency, and how well the sensor's beats match beats found in the raw ECG.
  Also device details (firmware, serial, RSSI, battery) and an event log.
* **Record** (R) saves `hr.csv`, `rr.csv`, `ecg.csv`, `acc.csv` and `markers.csv`
  into `recordings/session-…/`. **Marker** (M, Shift-click to name it)
  annotates the charts and the recording.

Beats that differ from the recent median by more than 20% are treated as
artifacts or ectopic beats and left out of HRV. The breathing, posture and
cadence values are estimates. This is not a medical device.

## Python API

```python
import asyncio
from polarh10 import PolarH10, find_device

async def main():
    device = await find_device()          # or find_device("A1B2C3D4")
    async with PolarH10(device) as h10:
        print(await h10.device_info(), await h10.battery_level())

        await h10.start_heart_rate(lambda hr: print(hr.bpm, hr.rr_ms))
        await h10.start_ecg(lambda samples: print(len(samples), "ECG samples"))
        await h10.start_acc(lambda s: print(s[-1]), sample_rate=50, range_g=2)

        await asyncio.sleep(30)           # streams stop on exit

asyncio.run(main())
```

Callbacks run on the asyncio loop: keep them fast, or hand data to a queue.
Lower-level control is available via `h10.available_settings(MeasurementType.ACC)`,
`h10.start(type, settings)` and `h10.stop(type)`.

## How it maps to the Polar SDK

| Polar BLE SDK | Here |
|---|---|
| `BlePMDClient` control point / data UUIDs, command flow | `device.PolarH10._command`, `start`, `stop` |
| `PmdControlPointResponse`, `PmdSetting` | `protocol.parse_control_point_response`, `parse_settings`, `serialize_settings` |
| `PmdDataFrame` | `protocol.parse_data_frame` |
| `EcgData` (type 0), `AccData` (raw 0/1/2, compressed 0/1) | `protocol.decode_ecg`, `decode_acc` |
| `parseDeltaFramesAll` | `protocol.parse_delta_frames` |
| `PmdTimeStampUtils.getTimeStamps` | `protocol.sample_timestamps` |

Not ported, because the H10 doesn't support it or it needs Polar's PSFTP file
protocol: offline recordings, exercise/HR recording stored on the strap, firmware
update, PPG/PPI/gyro/magnetometer (Verity Sense / OH1 / watches).

## Tests

From the `desktop/` folder:

```bash
pip install -e '.[dev]' && pytest     # protocol parsing + dashboard server (demo mode)
node --test tests/js                  # HRV, breathing, posture and cadence maths
```

None of the tests need a sensor.

## Troubleshooting

* **`Could not find any Polar H10`**: wet the electrodes, put the strap on, and
  close apps or devices that might hold the connection. Battery low? Replace the CR2025.
* **ECG/ACC start fails with `INVALID_STATE` / `ALREADY_IN_STATE`**: another app
  is streaming from the strap. Disconnect it, or take the strap off for ~30 s so it resets.
* **Fewer ECG samples than 130/s on Linux**: your adapter may be negotiating a
  small MTU. A newer BlueZ, or a different adapter, usually fixes it.

## License

This repository is a fork of the [Polar BLE SDK](https://github.com/polarofficial/polar-ble-sdk),
and the upstream SDK files are still in it. They are covered by the
[Polar SDK License](Polar_SDK_License.txt); third-party notices are in
[ThirdPartySoftwareListing.txt](ThirdPartySoftwareListing.txt).
