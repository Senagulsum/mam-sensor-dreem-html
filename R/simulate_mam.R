# Synthetic MaM Sense board (Arduino, 10-bit ADC) EMG recording with task
# markers, mains interference, baseline drift and a short clipped segment.
# Nothing comes from a real recording.

suppressPackageStartupMessages({
  library(dplyr)
  library(readr)
})

simulate_mam_emg <- function(fs = 500, seconds = 60, seed = 7) {
  set.seed(seed)
  n <- fs * seconds
  t <- (seq_len(n) - 1) / fs
  # Protocol: alternating rest / clench blocks of 10 s
  block <- ifelse((t %/% 10) %% 2 == 0, "rest", "clench")
  amp <- ifelse(block == "clench", 120, 8)
  emg <- rnorm(n, 0, 1) * amp * (1 + 0.3 * sin(2 * pi * 0.5 * t))
  mains <- 25 * sin(2 * pi * 50 * t)
  drift <- 30 * sin(2 * pi * 0.1 * t)
  raw <- round(512 + emg + mains + drift)
  # Short clipped segment (electrode knocked)
  clip <- which(t > 33 & t < 33.4)
  raw[clip] <- 1023
  raw <- pmin(1023, pmax(0, raw))

  # PC clock time with small USB serial jitter
  pc_time <- as.POSIXct("2025-03-12 14:00:00", tz = "UTC") + t + cumsum(rnorm(n, 0, 2e-5))
  marker <- ifelse(c(TRUE, diff(t %/% 10) != 0), paste0(block, "_start"), "")

  tibble(sample_index = seq_len(n) - 1,
         pc_time = format(pc_time, "%Y-%m-%d %H:%M:%OS3"),
         raw = as.integer(raw), marker = marker)
}

if (sys.nframe() == 0) {
  dir.create("data", showWarnings = FALSE)
  write_csv(simulate_mam_emg(), "data/simulated_sample.csv")
  message("Wrote data/simulated_sample.csv")
}
