# mam-sensor-dreem-html

**MaM Lab** is a single-file browser app for recording and checking **EMG, EOG and ECG** from a **MaM Sense** board connected through an Arduino Uno. It also has a **Dreem** tab that reads a Dreem headband over Web Bluetooth and a **Dreem sync** tab that puts MaM and Dreem recordings on one clock.

**[Open the app](https://senagulsum.github.io/mam-sensor-dreem-html/)** (Chrome or Edge on a computer) · [source](app/)

The **Demo signal** button runs the whole interface without any hardware.

> **Research and teaching tool, unofficial.** Not a medical device. The Dreem features are not affiliated with or endorsed by the maker of the Dreem headband; use them only with a headband you own. Developed with AI coding assistance.

## Tabs

| Tab | What it does |
|---|---|
| **Live** | Connect the Arduino over Web Serial (MaM Lab firmware at 250000 baud, 1000 samples/s, or the older sketch at 115200 baud), open a saved recording, or start the demo signal. EMG / EOG / ECG modes with mode-specific filters (IIR band-pass and 50 Hz notches). The **Signal check** card grades amplifier bias, clipping, 50 Hz hum and sample rate in plain language. Live metrics: EMG envelope, % of maximum, contractions and median frequency; EOG blinks and gaze direction; ECG heart rate, RR, RMSSD and SDNN. Guided tests: Muscle check, Arm protocol, Eye check, a full-screen Eye protocol and Heart check. Recording with markers (Space bar) and CSV export of untouched raw samples with PC-clock timestamps. |
| **Dreem** | Web Bluetooth link to the headband using a private connection profile from the Dreem Local phone app, which stays in the page and is never uploaded. Headband status, live EEG preview with CSV export, download of the latest sleep report and medical recording metadata as ZIP, and a viewer for saved reports (hypnogram, stage durations) and preview-EEG files. A **Sleep report analysis** card links to the companion [Dreem sleep report](https://senagulsum.github.io/dreem-sleep-html-report/) ([code](https://github.com/Senagulsum/dreem-sleep-html-report)). |
| **Dreem sync** | Optional read-only live link from the Dreem Local phone app over USB (`adb forward tcp:8765 tcp:8765`), plus offline alignment of a MaM recording and a Dreem preview CSV. You perform a shared event on both devices (five hard blinks or three jaw clenches), and cross-correlation of activity tracks finds the clock offset. |
| **Setup guide** | Electrical safety (laptop on battery, 9 V supply, two-wire connection), electrode placement for each mode, signal-quality tips and firmware notes. |

The navigation bar also links to the Dreem sleep report. Links open in a new tab so a running session is not interrupted.

## Privacy

Everything runs in your browser. The page has no server, account or analytics, and nothing is uploaded. Recordings are saved only when you press Save. The Dreem connection profile is held in memory for the session only.

## Repository layout

```
app/                     app source: shell.html (layout, styles), core.js (filters, signal checks,
                         EMG/EOG/ECG analysers, serial parser, clock alignment), dreem.js (report decoding,
                         ZIP), ui.js (page logic); build.py inlines them into one file
docs/index.html          the built app, served by GitHub Pages
docs/emg-report.html     R Markdown EMG processing report on simulated data (see below)
firmware/                MaMLab_Firmware.ino for the Arduino Uno (compact 1000 samples/s stream)
R/, data-raw/, data/,    companion R pipeline: signal checks, IIR filtering and task-block RMS for an
analysis/, run_all.R     Arduino EMG stream, run on simulated data
```

## Build

```bash
python app/build.py
```

This writes `docs/index.html` from the four files in `app/`. No dependencies are needed; the result is one self-contained HTML file that also works when opened from disk.

The companion R report is built with `Rscript run_all.R`, which writes `docs/emg-report.html` ([view](https://senagulsum.github.io/mam-sensor-dreem-html/emg-report.html)).

## Hardware

- MaM Sense board, powered from a 9 V battery at its DC socket
- Arduino Uno: MaM OUT to A0, MaM GND to GND, nothing else
- Upload `firmware/MaMLab_Firmware/MaMLab_Firmware.ino` for an exact 1000 samples/s; the older sketch also works at about 466 samples/s

## Limits

- EOG and ECG detection thresholds were tuned on synthetic signals. Microvolt values are approximate because they rely on the board's printed gain.
- Dreem live preview values are device units; their sample rate, electrode assignment and physical scale are unverified.
- Browser tests from development are not included because they use personal recordings.

## License

MIT, see [LICENSE](LICENSE).
