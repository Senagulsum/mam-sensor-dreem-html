# Regenerate the simulated MaM recording and render the HTML report.
# Run from the repository root: Rscript run_all.R

source("data-raw/simulate_mam.R")
dir.create("data", showWarnings = FALSE)
readr::write_csv(simulate_mam_emg(), "data/simulated_sample.csv")

rmarkdown::render("analysis/report.Rmd", output_file = "emg-report.html",
                  output_dir = "docs", knit_root_dir = getwd(), quiet = TRUE)
message("Report written to docs/emg-report.html (docs/index.html is the web app, built by app/build.py)")
