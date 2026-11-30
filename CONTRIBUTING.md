# Contributing to iter-builder

Thanks for helping! iter-builder is licensed under **Apache-2.0**. By contributing you agree that your contribution is
licensed under the same terms (Apache-2.0 §5, "inbound = outbound").

## Developer Certificate of Origin (DCO)

Every commit must be signed off, certifying the [Developer Certificate of Origin 1.1](https://developercertificate.org/):
you wrote the change, or have the right to submit it under Apache-2.0. The same rule applies to
[iterx-cli](https://github.com/iterxlab/iterx-cli).

```bash
git commit -s -m "your message"     # adds: Signed-off-by: Your Name <you@example.com>
```

**Do not submit code copied or translated from GPL/LGPL/AGPL or proprietary projects** (e.g. arduino-cli, esptool,
avrdude, aily-builder). Matching another tool's *behaviour or output* is welcome; copying its *code* is not. If you
implement a format or protocol, cite the public spec you followed in the file header.

## Before opening a pull request

```bash
npm test                 # unit tests, offline
npm run test:e2e         # optional: network, UNO byte-identical to arduino-cli + simulation
npm run verify:boards    # optional: build the common boards locally
```

Follow the house style: pure ESM `.mjs`, no runtime dependencies, an `[INPUT]/[OUTPUT]/[POS]/[PROTOCOL]` header on every
source file, short functions, no chip-specific branches in the engine (chip differences come from platform data).
