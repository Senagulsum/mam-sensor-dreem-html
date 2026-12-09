# Processing for MaM Sense board (Arduino, 10-bit ADC) EMG recordings.
# Base R filters only, so the pipeline runs without signal-processing packages.

suppressPackageStartupMessages({
  library(dplyr)
  library(readr)
})

moving_average <- function(x, k) {
  as.numeric(stats::filter(x, rep(1 / k, k), sides = 2))
}

read_mam <- function(path) {
  read_csv(path, show_col_types = FALSE, col_types = cols(marker = col_character())) |>
    mutate(pc_time = as.POSIXct(pc_time, format = "%Y-%m-%d %H:%M:%OS", tz = "UTC"),
           marker = coalesce(marker, ""))
}

# Effective sampling rate from the PC clock, not the nominal rate
estimate_fs <- function(rec) {
  dt <- diff(as.numeric(rec$pc_time))
  c(fs_hz = 1 / median(dt), jitter_ms = 1000 * sd(dt))
}

# Signal checks run before any filtering
signal_check <- function(rec, fs, mains_hz = 50) {
  x <- rec$raw - mean(rec$raw)
  spec <- Mod(fft(x))^2
  freq <- (seq_along(spec) - 1) * fs / length(spec)
  half <- freq > 1 & freq < fs / 2
  mains <- half & abs(freq - mains_hz) < 1
  runs <- rle(rec$raw)
  flat <- runs$lengths > 20 & !(runs$values %in% c(0, 1023))   # stuck, not clipped
  tibble(
    clipped_pct = round(100 * mean(rec$raw %in% c(0, 1023)), 2),
    flatline_pct = round(100 * sum(runs$lengths[flat]) / nrow(rec), 2),
    mains_power_pct = round(100 * sum(spec[mains]) / sum(spec[half]), 1)
  )
}

# Second-order IIR section (RBJ audio-EQ cookbook), applied with stats::filter
biquad <- function(x, b, a) {
  b <- b / a[1]; a <- a / a[1]
  y <- stats::filter(x, b, sides = 1)
  y[is.na(y)] <- 0
  as.numeric(stats::filter(y, -a[2:3], method = "recursive"))
}

highpass <- function(x, fs, fc, q = 1 / sqrt(2)) {
  w0 <- 2 * pi * fc / fs; alpha <- sin(w0) / (2 * q); cw <- cos(w0)
  biquad(x, c((1 + cw) / 2, -(1 + cw), (1 + cw) / 2), c(1 + alpha, -2 * cw, 1 - alpha))
}

notch <- function(x, fs, f0, q = 10) {
  w0 <- 2 * pi * f0 / fs; alpha <- sin(w0) / (2 * q); cw <- cos(w0)
  biquad(x, c(1, -2 * cw, 1), c(1 + alpha, -2 * cw, 1 - alpha))
}

# High-pass (remove drift), mains notch, rectification and RMS envelope
process_emg <- function(rec, fs, hp_hz = 20, env_window_s = 0.1, mains_hz = 50) {
  x <- rec$raw - mean(rec$raw)
  clipped <- rec$raw %in% c(0, 1023)
  x_notch <- notch(highpass(x, fs, hp_hz), fs, mains_hz)
  x_notch[clipped] <- NA
  env <- sqrt(moving_average(x_notch^2, round(env_window_s * fs)))
  rec |>
    mutate(t_s = (sample_index) / fs,
           block = sub("_start$", "", marker),
           block = na_if(block, ""),
           filtered = x_notch,
           envelope = env) |>
    tidyr::fill(block)
}

# Per-block RMS and a contraction-to-rest ratio
block_summary <- function(proc) {
  proc |>
    mutate(block_id = cumsum(marker != "")) |>
    group_by(block_id, block) |>
    summarise(start_s = min(t_s), end_s = max(t_s),
              rms = sqrt(mean(filtered^2, na.rm = TRUE)),
              clipped_samples = sum(is.na(filtered)),
              .groups = "drop") |>
    mutate(ratio_to_rest = rms / mean(rms[block == "rest"]))
}
