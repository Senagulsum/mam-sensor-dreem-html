# mam-sensor-dreem-html

R / R Markdown pipeline for **MaM Sense** board EMG recordings streamed from an Arduino (10-bit ADC, PC-clock timestamps, task markers), rendered as a tabbed HTML report. A **Dreem sleep report** tab links to the separate [dreem-sleep-html-report](https://github.com/Senagulsum/dreem-sleep-html-report) repository.

**[View the rendered HTML report](https://Senagulsum.github.io/mam-sensor-dreem-html/)** · [source](analysis/report.Rmd)

> **Data notice:** `data/simulated_sample.csv` is **simulated** by [`R/simulate_mam.R`](R/simulate_mam.R). No real recordings are included.

## What it does (`R/mam_processing.R`)

| Tab | Methods |
|---|---|
| Signal check | Effective sampling rate and USB timing jitter from the PC clock; % clipped samples; stuck/flatline runs; 50 Hz mains power share (FFT) |
| Filtering | 20 Hz high-pass and 50 Hz notch as second-order IIR (RBJ biquad) filters in base R; clipped samples masked; 100 ms RMS envelope; raw vs filtered spectrum |
| Task blocks | Per-block RMS from task markers and contraction-to-rest ratio |
| Dreem sleep report | Link to the separate Dreem-style hypnogram report and repository |

## Input format

```
sample_index, pc_time (YYYY-mm-dd HH:MM:SS.mmm), raw (0-1023), marker
```

## Reproduce

```r
install.packages(c("dplyr", "tidyr", "readr", "ggplot2", "rmarkdown", "knitr"))
```

```bash
Rscript run_all.R
```

Tested with R 4.6.1. The Dreem links in the report are `params` in `analysis/report.Rmd`.

## Notes

- Base R only for the signal processing, so the pipeline runs without extra DSP packages.
- Not a medical device pipeline. It is not affiliated with the makers of the MaM Sense board or the Dreem headband.

## License

MIT, see [LICENSE](LICENSE).
