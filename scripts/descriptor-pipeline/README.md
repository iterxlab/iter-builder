# descriptor-pipeline

Repeatable way to add an I2C / SPI register sensor to iterb as a **data descriptor** (`src/sim/devices/described/`), with evidence that the
most common Arduino library reads back what the scenario injects. A chip is **done** only when step 3 passes on UNO.

Files:

| File | Role |
| --- | --- |
| `ledger.json` | One entry per descriptor (`status: done \| wip`, `library`, `libraryChoice`, `firmware.uno / firmware.c3`) or per rejected chip (`chip`, `reason`, `goesTo`). |
| `check.mjs` | Audit: every done/wip descriptor compiles, declares `chips`, cites datasheet name + revision + URL + sections, has unit tests and a firmware case and sketch; `done` needs UNO pass; no chip claimed twice. `--desktop out.json` writes the desktop chip rows. Runs inside `npm test` (`test/sim/descriptor-pipeline.test.mjs`). |
| `firmware.mjs` | `node scripts/descriptor-pipeline/firmware.mjs <type,…> --boards uno,c3`: runs step 3 one simulation at a time (cross-process lock) and only when free RAM ≥ 3 GB and no other node process is > 1 GB. Prints one JSON line per chip × board. |
| `test/sim/described-harness.mjs` | Offline world (manual clock) for step 4: `write / read / readReg` on I2C, `txn` on SPI. |
| `test/sim/described-firmware.mjs` | Step 3 driver: `runSketch(board, name, {devices, lockedLibraries, script})`, `numbers(lines, tag)`. |
| `test/sim/db-<family>.test.mjs` / `db-<family>.firmware.test.mjs` | Unit tests / firmware cases, one family per file; unit test names start with `'<type>: '`, firmware cases use `skip('<type>')`. |
| `test/sim/sketches/db_<type>/` | The step-3 sketch. |

## Checklist per chip

0. **Triage.** Not already modelled (`describeDevices()` `chips` / `chipsBy`, and hand-written devices in `src/sim/devices/input/`). Behaviour must be
   register-map shaped (pointer or command → wait → read bytes; physical quantity → raw code by a closed-form datasheet formula). Otherwise record it as
   `rejected` with the reason and where it goes (`hand-written model`, `engine capability: …`, `not modelled`). Typical rejections: CRC-16 or SMBus PEC
   over the address header, wake-up NACK, SPI command/answer frames or DOUT/RDY on MISO, FIFO/DMP engines, vendor firmware blobs (ULD), calibration math
   that has no closed-form inverse.
1. **Datasheet.** Vendor PDF. Record name, revision and URL in the descriptor's `datasheet` entry; every fact cites a section/table in `sections` or the file header.
2. **Descriptor.** `src/sim/devices/described/<chip>.mjs`, registered in `described/index.mjs` `DESCRIPTORS` (and in `described/AGENTS.md`):
   - `chips`: the exact part numbers this datasheet covers (drives the catalog `chips`, HOST_CONTRACT §19): base part numbers plus the orderable codes in the ordering table.
     When the order code fixes the I2C address (SHT4x `-A/-B/-C`, MCP4725 `A0..A3`), also `chipsBy: {param: 'address', values: {'0x44': [...]}}` with one key per allowed address.
   - `address.allowed` from the address table; ID / WHO_AM_I and every reset value from the register map.
   - every register the common library writes, with its writable bits; data registers with the datasheet conversion (quantity → raw code) written as an
     expression pipeline in the datasheet's order; measurement timing (typical values; maximum only when that is all the datasheet gives) and
     status / data-ready bits.
   - What the library touches but the model does not implement → an `{unmodeled: reason}` effect or an unmapped address (counted `unmodeled`). Never a guessed value.
   - Gaps the datasheet leaves open are written as "least assumption" in the file header.
3. **Firmware.** Pick the library (rule below), pin its version (and its dependencies) in the firmware case, write a minimal sketch that `begin()`s (also at a
   wrong address when the library allows it), reads values, and prints `"<tag> <numbers…>"` lines ending with `DP done`; `ready<N>` lines let the case inject
   new quantities. Assert `begin()` succeeds and every value read equals the datasheet conversion of the injected quantity within one LSB (computed
   independently in the test file), and `state.unmodeled` is what you expect (normally 0). Run UNO first; ESP32-C3 for a sample.
4. **Unit test.** In `db-<family>.test.mjs`: catalog `chips`, compile with no problems, reset values and IDs, conversion round-trip (expected codes from the
   datasheet formula/examples, not from the model), timing edges, writable bits, unmodeled accounting.
5. `node scripts/descriptor-pipeline/check.mjs` clean; update `ledger.json`; commit in small batches (≈ 5 chips).

## Library choice rule

Arduino Library Manager publishes no download counts, so the rule is ordered by who ships the hardware hobbyists buy:
1. the breakout vendor's own library (Adafruit, SparkFun, DFRobot, Seeed, Pololu, Blue Robotics) when that vendor sells a board with the chip;
2. otherwise the library the chip vendor points to;
3. otherwise the most-starred maintained Library Manager entry.
The choice and its reason go in `ledger.json` `libraryChoice`.

## Host chip table

The device catalog (`describeDevices()`) carries each descriptor's `chips`. For host applications that maintain a
separate chip-binding table (type, bus, addresses, source), `check.mjs --desktop` emits those rows directly from
the descriptors so hosts can consume or derive the table from catalog facts.
