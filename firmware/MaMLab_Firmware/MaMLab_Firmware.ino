/*
  MaM Lab firmware v2  -  Arduino Uno + MaM Sense (EOG / EMG / ECG)

  Wiring (unchanged):   MaM OUT -> Uno A0      MaM GND -> Uno GND
  MaM power:            9 V at the MaM DC socket.  Do NOT connect MaM Vin to the Uno.

  Why this version exists
  -----------------------
  emg_arm_control.ino asked for 500 samples/s but printed ~27 characters per
  sample at 115200 baud.  The serial link can carry only 11520 characters/s,
  so the Uno fell behind and really delivered 455-466 samples/s with uneven
  spacing.  This version raises the link to 250000 baud and adds a compact
  format, so the sample rate is exactly what is requested.

  Commands (one per line, same style as before)
  ---------------------------------------------
  CMD:PING        -> STATUS:READY  and  INFO:MAMLAB,2
  CMD:START       -> legacy stream, 500 Hz, same lines as the old sketch:
                         DATA,sample_index,arduino_time_us,raw_adc
                     (emg_arm_test.pde keeps working: set baudRate = 250000 there)
  CMD:FAST        -> compact stream, 1000 Hz (used by the MaM Lab app)
  CMD:FAST,500    -> compact stream at another rate (50..2000 Hz)
                         one line per sample:        raw_adc
                         before every 100th sample:  T,sample_index,arduino_time_us
  CMD:STOP        -> STATUS:MEASUREMENT_STOPPED

  Raw 10-bit ADC values (0..1023) are sent.  No offset removal, no filtering.
*/

const uint8_t  EMG_PIN = A0;
const uint32_t BAUD_RATE = 250000;
const uint16_t LEGACY_RATE_HZ = 500;
const uint16_t FAST_DEFAULT_RATE_HZ = 1000;
const uint8_t  SYNC_EVERY = 100;

bool measuring = false;
bool fastMode = false;

uint32_t samplePeriodUs = 2000;
uint32_t sampleIndex = 0;
uint32_t nextSampleUs = 0;
uint8_t  syncCountdown = 0;


void sendStatus(const __FlashStringHelper* message) {
  Serial.print(F("STATUS:"));
  Serial.println(message);
}


void startStream(bool fast, uint16_t rateHz) {
  fastMode = fast;
  samplePeriodUs = 1000000UL / rateHz;
  sampleIndex = 0;
  syncCountdown = 0;
  measuring = true;

  if (fast) {
    Serial.print(F("STATUS:FAST_STARTED,"));
    Serial.println(rateHz);
  } else {
    sendStatus(F("MEASUREMENT_STARTED"));
  }

  nextSampleUs = micros();
}


void handleSerialCommands() {
  while (Serial.available() > 0) {
    String command = Serial.readStringUntil('\n');
    command.trim();

    if (command == "CMD:START") {
      startStream(false, LEGACY_RATE_HZ);
    }
    else if (command.startsWith("CMD:FAST")) {
      uint16_t rate = FAST_DEFAULT_RATE_HZ;
      int comma = command.indexOf(',');
      if (comma > 0) {
        long requested = command.substring(comma + 1).toInt();
        if (requested >= 50 && requested <= 2000) {
          rate = (uint16_t)requested;
        }
      }
      startStream(true, rate);
    }
    else if (command == "CMD:STOP") {
      measuring = false;
      sendStatus(F("MEASUREMENT_STOPPED"));
    }
    else if (command == "CMD:PING") {
      sendStatus(F("READY"));
      Serial.println(F("INFO:MAMLAB,2"));
    }
  }
}


void setup() {
  pinMode(EMG_PIN, INPUT);
  Serial.begin(BAUD_RATE);
  Serial.setTimeout(5);
  delay(300);
  sendStatus(F("READY"));
}


void loop() {
  handleSerialCommands();

  if (!measuring) {
    return;
  }

  uint32_t nowUs = micros();
  if ((int32_t)(nowUs - nextSampleUs) < 0) {
    return;
  }

  // Advance from the planned time, not from "now", so the rate does not drift.
  nextSampleUs += samplePeriodUs;

  int rawAdc = analogRead(EMG_PIN);
  uint32_t acquisitionTimeUs = micros();

  if (fastMode) {
    if (syncCountdown == 0) {
      Serial.print(F("T,"));
      Serial.print(sampleIndex);
      Serial.print(',');
      Serial.print(acquisitionTimeUs);
      Serial.write('\n');
      syncCountdown = SYNC_EVERY;
    }
    syncCountdown--;
    Serial.print(rawAdc);
    Serial.write('\n');
  } else {
    Serial.print(F("DATA,"));
    Serial.print(sampleIndex);
    Serial.print(',');
    Serial.print(acquisitionTimeUs);
    Serial.print(',');
    Serial.println(rawAdc);
  }

  sampleIndex++;

  // If something held the loop up for more than 5 sample periods, restart the
  // schedule instead of sending a burst.  The app sees this as a timing slip.
  if ((int32_t)(micros() - nextSampleUs) > (int32_t)(5UL * samplePeriodUs)) {
    nextSampleUs = micros() + samplePeriodUs;
  }
}
