/**
 * [INPUT]: RF24 1.6.2 and the UNO hardware SPI bus with CE D7, CSN D10, IRQ D2.
 * [OUTPUT]: Serial results for acknowledged TX, received data and retry failure.
 * [POS]: Firmware fixture for w2m-nrf24l01.test.mjs.
 * [PROTOCOL]: Nordic Semiconductor nRF24L01+ Product Specification v1.0, §§7–9.
 */
#include <RF24.h>
#ifdef W2M_RF24_UNO_BUILD
// The simulator's legacy library scanner also descends into non-Arduino backends.
// Compile the pinned release's Arduino translation unit directly for this build.
#include <RF24.cpp>
#endif

RF24 radio(7, 10);
volatile uint8_t irqFalls = 0;
void onIrq() { ++irqFalls; }

void setup() {
  Serial.begin(115200);
  pinMode(2, INPUT);
  if (!radio.begin() || !radio.isChipConnected()) {
    Serial.println("radio missing");
    return;
  }
  Serial.println("connected");
  radio.setChannel(76);
  radio.setStatusFlags(RF24_IRQ_ALL);
  radio.setPayloadSize(8);
  Serial.print("channel ");
  Serial.println(radio.getChannel());
  radio.openWritingPipe((const uint8_t*)"1Node");
  radio.openReadingPipe(1, (const uint8_t*)"2Node");
  radio.stopListening();
  attachInterrupt(digitalPinToInterrupt(2), onIrq, FALLING);
  bool ok = radio.write("PING1234", 8);
  Serial.print("TX ");
  Serial.print(ok);
  Serial.print(' ');
  Serial.print(irqFalls);
  Serial.print(' ');
  Serial.println(digitalRead(2));

  radio.startListening();
  Serial.println("ready_rx");
  while (digitalRead(2) != LOW) {}
  uint8_t pipe;
  if (!radio.available(&pipe)) return;
  char buf[9] = {};
  radio.read(buf, 8);
  Serial.print("RX ");
  Serial.print(pipe);
  Serial.print(' ');
  Serial.print(buf);
  Serial.print(' ');
  Serial.print(irqFalls);
  Serial.print(' ');
  Serial.println(digitalRead(2));

  radio.stopListening();
  radio.setStatusFlags(RF24_TX_DF);
  Serial.println("ready_nack");
  Serial.flush();
  delay(5);
  ok = radio.write("NACK1234", 8);
  Serial.print("NACK ");
  Serial.print(ok);
  Serial.print(' ');
  Serial.print(irqFalls);
  Serial.print(' ');
  Serial.println(digitalRead(2));
  Serial.println("W2M done");
}
void loop() {}
