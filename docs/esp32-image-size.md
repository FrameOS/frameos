# ESP32 firmware image size analysis

*Snapshot: 2026-08-06, `build/frameos_esp32.bin` = 3,170,784 bytes (3.02 MiB).
ESP32-S3, ESP-IDF 5.5.4, dev 32MB sdkconfig, `-Os`, log level WARN, assertions on.*

> **Update (same day):** levers 1 and 2 below are now applied — the asset
> generator emits raw gzip bytes instead of base64
> (`tools/generate_compressed_asset_nim.py`), and the CA bundle is the common
> subset (`CONFIG_MBEDTLS_CERTIFICATE_BUNDLE_DEFAULT_CMN` in
> `sdkconfig.defaults`). Measured result: font 195,060 → 146,350 bytes,
> x509 bundle 68,987 → 17,928 bytes, **bin 3,170,784 → 3,073,632 bytes
> (−97,152)**. The 8 MB layout is now ~85% full (~519 KB free). Pi builds
> shrink too: web/frame_web/repo_scenes assets lose the same 33% base64
> overhead. The table below still shows pre-fix numbers.

The image is 2.27 MB of code (`.text`) plus 0.77 MB of read-only data, all
executed/read in place from memory-mapped flash. Roughly a third is the
Nim/QuickJS application layer, a third is ESP-IDF + networking, and a third is
data blobs (font, certs, string literals, unicode tables).

## Automated tracking (CI)

Every PR build (`.github/workflows/e2e-docker.yml`, job `esp32_firmware_image`)
runs `embedded/esp32/tools/firmware_size.py measure` from `ci_build_image.sh`,
which writes `firmware-size.json` next to the binaries: totals, OTA-slot
headroom, the per-subsystem breakdown below (with the nimcache names
demangled) and a one-level drill-down *inside* each subsystem — the Nim core by
directory, the apps by app, the Nim packages by package, pixie and the stdlib
by module, the ESP-IDF halves by archive. The drill-down is computed over every
object in the map, not just the largest ones, so each table adds up to its
subsystem total; the comment renders it under "Inside each subsystem". The
subsystems our own changes move — the Nim core, the apps, pixie, the Nim
stdlib, "ESP-IDF misc" and the `fos_*` shell — are listed **in full**, every
row; the rest (Wi-Fi blobs, TLS, libc, the 80-odd panel drivers) are cut at
`render --detail-top N` (default 12) with the remainder folded into one row so
the table still adds up. Edit `DETAIL_FULL_GROUPS` in `firmware_size.py` to
move a subsystem between the two.
The `esp32_firmware_size_report` job then posts ONE sticky
"ESP32 firmware size" comment on the PR — edited in place on every push, never
a commit — comparing the build with the latest GitHub release. Releases publish
their own document as `frameos-<version>-esp32-{s3,c3,s31}-generic-size.json`, so
the comparison is per subsystem and per object once the baseline release
carries one, and totals-only (from the release asset byte counts) before that.

The ESP32-S31's image (the ESP-Mosaico's, `esp32-s31-generic`) is built on
ESP-IDF 6.1.1 in the 16 MB OTA layout, so its budget is a 4032 KB slot, not
the S3's 3520 KB: the first build was 3,849,344 bytes, 93.2 % of it, 279,424
free (2026-12-03). IDF 6.1's `esp_idf_size` dropped `--format json` (only
`json2` is left: by memory type, then section, keyed by the archive's path),
so `firmware_size.py measure` asks for `json` first and reads `json2` into
the same shape where that is refused: the S31's document and its comment
have the per-subsystem, per-archive and per-object tables the S3's have
(2026-12-26; a release from before that has an S31 document of totals, so
the first comparison against one is totals-only). The comment breaks down
one image a chip, the S3's and then the S31's (the S3's 32 MB image is the
same code as the first, and is in the totals alone), and drops the S31's
tables before the S3's when a comment's 65,536 characters would not hold
both. Two names are 6.1's: the
merged string pool is attributed to `libesp_stdio.a` there ("String pool
(attributed to esp_stdio)", 174 KB), and Mbed TLS 4's crypto is
`libtfpsacrypto.a`, counted with "mbedTLS + certificates". Every cut in
this doc is the S3's: the S31 compiles RISC-V, where a call is 4 bytes (2
compressed) and the `CALL8` reach, `link_order.txt` and
`-mno-target-align` do not apply.

```bash
# The same report locally, against the latest release:
cd embedded/esp32 && source ~/esp/esp-idf/export.sh
python tools/firmware_size.py measure --build-dir build --platform esp32-s3 \
  --app-slot-bytes $((3520*1024)) --flash-bytes $((8*1024*1024)) --out build/firmware-size.json
gh release download --repo FrameOS/frameos --pattern '*-esp32-s3-generic-size.json' --dir /tmp/base
python tools/firmware_size.py render --current build/firmware-size.json --baseline /tmp/base/*.json
```

## How to reproduce this breakdown

```bash
cd embedded/esp32
source ~/esp/esp-idf/export.sh
python -m esp_idf_size --archives build/frameos_esp32.map   # per static library
python -m esp_idf_size --files    build/frameos_esp32.map   # per object file
python -m esp_idf_size --format json --files build/frameos_esp32.map  # full names
```

Two gotchas when reading the output:

1. **Nimcache object names are mangled, and sometimes ROT13'd on top.** Nim
   flattens a module path into one filename as `@m` + path with `@s` for the
   separator (`compiler/modulepaths.nim`), so `frameos/interpreter.nim` becomes
   `@m..@sframeos@sinterpreter.nim.c.obj`. Whether that name is *also*
   ROT13-scrambled (`@z..@fsenzrbf@fvagrecergre.nim.c.obj`) depends on the Nim
   build: the official 2.2.4 tarball in the Docker/CI image emits the plain
   form, nixpkgs' Nim (the flox dev shell) applies `mangleModuleName`'s ROT13.
   ROT13 is its own inverse, so decode *only* names that start with `@z` —
   decoding unconditionally re-scrambles the CI names, and then every
   `pixie`/`nim/lib`/`apps/` bucket rule misses and the whole Nim archive lands
   in one "FrameOS core (Nim)" row. `firmware_size.py` handles both forms.
2. **The linker misattributes the merged string pool.** See the "efuse" row
   below.

## Breakdown by subsystem

Flash totals (`.text` + `.rodata`) grouped from the per-object JSON output.
Sum ≈ 3.15 MB; the bin adds headers/padding.

| Subsystem | Flash | Notes |
|---|---:|---|
| FrameOS apps (Nim) | 377 KB | calendar+ical alone = 85 KB (ical 42K, app 23K, loader 21K); chart 18K, immich 16K, wikicommons 15K, openaiImage 12K, unsplash 10K, beRecycle 9K, weather 9K |
| QuickJS engine | 350 KB | quickjs.c 277K + libunicode tables 50K + regexp 14K |
| FrameOS core (Nim) | 349 KB | interpreter 80K; js_runtime ~155K (app_runtime 51K, transpiler 51K, runtime 27K, tokens 16K, parser 6K, source_map 5K); utils/image 20K; exif 9K |
| Wi-Fi stack (Espressif blobs) | 293 KB | net80211, pp, phy, wpa_supplicant |
| pixie | 241 KB | opentype 55K, webp 37K, paths 27K, svg 22K, jpeg 20K, png 18K, fonts 11K |
| Nim stdlib | 233 KB | biggest single objects 61K + 42K (system/strutils graph) |
| ESP-IDF misc | 214 KB | FreeRTOS, SPI/I2C/GPIO drivers, heap, HAL, VFS |
| Embedded font | 195 KB | one font, base64-inflated — see below |
| mbedTLS + CA bundle | 176 KB | full x509 cert bundle is 69 KB of that |
| String pool (shown as "efuse") | 161 KB | see below |
| lwIP / HTTP / WebSocket | 156 KB | |
| libc/libm/newlib | 129 KB | vfprintf family ~40 KB (float printf, two variants) |
| SPIFFS/FatFS/SD/NVS | 69 KB | |
| Display drivers (C) | 58 KB | all 81 panels; each EPD driver is only ~1–2 KB, panel table 6 KB |
| fos_* firmware shell (C) | 57 KB | fos_http 15K (includes HTML setup page), fos_cloud 11K |
| QRgen / chrono / zippy / chroma / monocypher / crunchy | 89 KB | |

## Two things that are not what they appear

**"efuse" is fake.** `esp_idf_size` shows ~160 KB of rodata in
`libefuse.a:esp_efuse_utility.c.obj`. That section is
`.rodata.write_reg.str1.1` — the linker's *merged string-literal pool for the
entire firmware*, attributed to the first object that contributes to it.
Extracting the region shows ~5,200 deduplicated C strings: mostly ESP-IDF
`E (%lu) %s: ...` log/assert messages (many with full source paths), TLS
cipher-suite names, error tables, and the fos_http setup-page HTML. Real efuse
code is ~2 KB.

**One font costs 195 KB, a third of it wasted.** `src/assets/fonts.nim`
(generated by `tools/generate_compressed_asset_nim.py`) embeds a single font —
`Ubuntu-Regular.ttf`, 300 KB raw — as gzip **then base64** (~146 KB gzip →
195 KB base64). The base64 step inflates the payload by 33% for no benefit at
runtime.

## Headroom

| Layout | OTA slot | Usage |
|---|---:|---|
| 8 MB (CI default, reference hardware) | 3520 K | **~88% full, ~430 KB free** |
| 16 MB / 32 MB | 0x3F0000 (4032 K) | ~950 KB free |

## Size levers, cheapest first

1. ~~**De-base64 the font** (−49 KB)~~ — **done**, generator now emits raw
   gzip bytes as escaped Nim string literals.
2. ~~**CA bundle → common roots** (−51 KB)~~ — **done**, common bundle covers
   ISRG/Let's Encrypt, DigiCert, Amazon, Google, GlobalSign, Sectigo, GoDaddy,
   IdenTrust etc.; private CAs were never in the full bundle either.
   Not SSL.com, which `www.gutenberg.org` moved to in October 2026: its two
   RSA roots are in `embedded/esp32/extra_ca_roots.pem` since (+1.3 KB).
3. ~~**Silent assertions + checks + no esp_err name table**~~ — **done**
   (`CONFIG_COMPILER_OPTIMIZATION_ASSERTIONS_SILENT`,
   `CONFIG_COMPILER_OPTIMIZATION_CHECKS_SILENT`, `ESP_ERR_TO_NAME_LOOKUP=n`).
   Measured −89.6 KB, far more than the string pool alone: 51.9 KB of it is
   pool text, the rest is the assert *branches* the compiler can now drop
   (HAL −7.2 K, lwIP −9.2 K, FreeRTOS −3.3 K, QuickJS −3.4 K, SPI −3.5 K, ...).
4. ~~**Drop pixie's PPM codec**~~ — **done**, `-d:pixieNoPpm` (FrameOS/pixie#6),
   −5.7 KB. WebP (38 K), GIF (5.9 K) and BMP (8.2 K) are still in; they at
   least correspond to formats a URL might serve. Until 2026-10-27
   `utils/image.nim` imported the PPM module for its streaming path anyway,
   which linked the streaming decoder back in (3.5 KB); it honours the flag now.
5. ~~**Strip the embedded font**~~ — **done** (2026-10-27),
   `tools/generate_embedded_font.py` makes `assets/compiled/fonts/Ubuntu-Regular.ttf`
   from the original in `assets/copied/fonts` without the TrueType hinting,
   `hdmx`, `VDMX`, `GSUB` and glyph names, none of which pixie reads:
   146,125 → 57,645 B gzipped, −88.5 KB of image, every glyph, advance and
   kerning pair unchanged (its `--check`, run by the backend suite). A Latin
   subset would take about 25 KB more, at the cost of blank glyphs for scenes
   that render Greek or Cyrillic.
   **Then read in place** (2026-11-19, against the glyph cache's build): the
   image holds the indexed font (`tools/generate_indexed_font.py`), 74,500 B
   as it is, instead of the 57,645 B gzipped TTF, because the TTF was
   inflated whole and parsed into 162 KB of RAM for good. +16.9 KB of font
   bytes (the kerning pre-resolved and uncompressed, 21 KB, is most of it;
   ASCII's blocks stored raw 1.7 KB) and ~5.4 KB of reader (pixie's
   `indexedfont` ~4 KB, opentype's composite reader made generic 1.0 KB):
   **+22,416 B** over the glyph cache (esp32-s3 app 3,200,624 B, 394 KB free in the slot), for a face that holds under 1 KB of RAM
   (`docs/esp32-memory.md` "The built-in face is read where it lies", which
   has the options weighed). Its first cut was +35.2 KB: the glyf records
   kept their own boxes and each class subtable its own right-class ranges.
6. **Move the font to SPIFFS** (−88 KB per OTA slot since it is read in
   place, which would read it by `pread` there): the `state` partition
   has room on every profile except 4 MB. Bigger job than 5 (provisioning +
   boot-time load) but takes the weight out of *both* slots.
7. **Config-gate heavy optional apps** (~100–200 KB): calendar+ical is 97 KB;
   wikicommons/openai/unsplash/chart add up. Breaks "any scene runs on any
   frame", so this is a firmware-variant decision, not a flag.
8. ~~**Wi-Fi and TLS a frame does not use**~~ — **done** (2026-10-27),
   `sdkconfig.defaults`: no WPA3 on the setup hotspot, no SAE-PK, no OWE
   (−11.6 KB); no curves beyond P-256/P-384/P-521/X25519, no static ECDH, no
   renegotiation, no CRL/CSR/PKCS#7 parsing, no server session tickets
   (−6.8 KB).

Checked and rejected: `CONFIG_NEWLIB_NANO_FORMAT` (~26 KB in `vfprintf` +
`svfprintf`) — nano formatting has no 64-bit integer conversions and the
firmware uses `%lld`/`%llu`/`%llx` 29 times, including cloud JSON timestamps.
newlib's float-capable scanf stayed linked after FrameOS code stopped calling
`sscanf`: cJSON's `print_number` reads its own `%1.15g` back with
`sscanf(buf, "%lg", ...)`. (linenoise's call never survives the section GC.)
Since 2026-10-27 the linker routes `sscanf` to `main/fos_sscanf.c`, which
answers `%lg` with `strtod` and hands every other format to the integer-only
`vsiscanf` that `tzset` links anyway (−9.6 KB). mbedTLS' ARIA cipher (3.4 KB) has no Kconfig switch in IDF 5.5.
IPv6 (≈14 KB in `nd6`/`ip6`/`mld6`) is deliberately kept.

---

# The generated-Nim pass (2026-09-01)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2` default panel. Nine full
`ci_build_image.sh` builds; every number is a measured delta between two of
them, not an estimate.*

**3,286,224 → 3,210,560 bytes (−75,664, −2.30%). OTA slot 91.2% → 89.1% full,
393 KB free.** Nim is 45% of the image (1,474,196 B of the 3,264,613 the map
attributes); hand-written C for the whole firmware is 110,687.

## Where it came from

| change | delta |
|---|---:|
| App loaders describe their config fields in data instead of code | −60,896 |
| One CRC-32 table instead of two (crunchy → zippy) | −8,445 |
| App registry: a sorted proc table instead of four `case keyword:` chains | −4,618 |
| ASCII case folding where the input is ASCII | −1,632 |

**App loaders.** `backend/app/codegen/app_loader_nim.py` used to inline a full
JSON-coercion `block:` per config field, per app: 38 loaders, ~700 fields,
131,295 B — 4.0% of the whole firmware — and the calendar loader alone was 508
lines and 20,799 B. Each loader now emits a `const` table of field descriptors
(name, kind, byte offset inside its own `AppConfig`) and hands it to the two
shared procs in `frameos/app_config.nim`. Loaders: 131,295 → 68,550. Calendar:
20,799 → 7,084 B, 508 → 171 lines. The descriptor templates check the field's
Nim type at compile time, so a mismatch between `config.json` and the app's
`AppConfig` is still a compile error, as it was when every field carried its
own typed assignment.

Doing only the cheap half of this — replacing the inlined blocks with calls to
shared `cfgInt`/`cfgBool`/… procs — was worth just −28,864. The inlined blocks
were only ~60–90 B each; the weight was in having per-field *code* at all.

**Two CRC-32 tables.** crunchy (pixie's checksum dependency) and zippy ship the
same slicing-by-8 CRC-32, each with its own 8,192-byte compile-time table, and
both are linked. `config.nims` now `patchFile`s crunchy's `crc32` to forward to
zippy's on embedded builds only (`src/embedded/patched_crc32.nim`).

**ASCII case folding.** `std/unicode`'s `toLower`/`toUpper` were reached from
places whose input is ASCII by definition — RFC 5545 weekday tokens in
`ical.nim`, file-extension matching in `localImage` — and those are now
`toLowerAscii`/`toUpperAscii`. The filename *search* in `localImage`
deliberately still folds Unicode, so "Ä" keeps matching "ä"; that costs 1,568 B
and is worth it. The 9,872 B of `toUpperSinglets`/`toLowerSinglets` were never
going anywhere regardless: `--gc-sections` drops the procs but keeps the
tables.

## Compiler flags: measured, and mostly not levers

| variant | bin bytes | Δ |
|---|---:|---:|
| baseline | 3,286,224 | — |
| `--opt:speed` | 3,286,224 | 0 |
| `-flto` on the nimcache component | 3,281,504 | −4,720 |
| `--mm:arc` | 3,272,624 | −13,600 |
| `--panics:on` | 3,138,304 | **−147,920** |
| `-d:danger` | 3,123,760 | −162,464 |
| `-d:danger --panics:on` | 2,980,640 | −305,584 |

`--opt:speed` and `--opt:size` produce images differing in exactly 65 bytes —
the build timestamp and the appended SHA256. Under `--compileOnly` ESP-IDF
picks the optimization level and Nim's `--opt` flag never reaches a compiler.
The `--opt:size` in `build_nim.sh` is decorative.

LTO on the generated C works (the component's `-fno-lto` can simply be
dropped) and buys 4,720 B for ~75 s of build time. It notably does *not* fold
the 693 near-identical `=destroy` hooks: their addresses live in type
descriptors. Not worth it. `--mm:arc` buys 13,600 B — the whole cycle
collector — on a device where a leaked pixie `Image.root` cycle is worse than
0.4% of flash.

### Why `-d:danger` and `--panics:on` stack

Pattern counts over the generated `nimcache/*.c`:

| generated with | `if (*nimErr_) goto` | `raiseIndexError2` | `nimAddInt` | C bytes |
|---|---:|---:|---:|---:|
| baseline | 21,705 | 3,644 | 3,314 | 19,977,108 |
| `--panics:on` | 6,071 | 3,644 | 3,314 | 18,723,490 |
| `-d:danger` | 21,098 | 0 | 0 | 17,806,251 |
| `-d:danger --panics:on` | 6,072 | 0 | 0 | 16,582,020 |
| `--exceptions:quirky` | 0 | 3,644 | 3,315 | 18,138,999 |

They cut different things. `-d:danger` deletes the *checks* and still leaves
21,098 propagation sites standing — turning checks off does not make a proc
non-raising. `--panics:on` keeps every bounds, overflow and range check and
removes 72% of the propagation, at ~9.5 B per site. If only one of the two is
ever taken, it should be `--panics:on`: it is the one that keeps the checks.

**`--panics:on` is a product decision, not a safety one.** Every check stays.
What it costs is `except Defect`: `embedded_main.nim` and
`embedded_runtime.nim` wrap every C-API entry point in one — log,
`GC_fullCollect()`, re-arm the 1 MB emergency reserve, return a failure code —
and under panics those handlers go dead, so an out-of-memory render reboots the
frame instead of degrading. That containment design now has a price tag:
**148 KB**. To keep both, the escape hatch is the one already used for
`malloc`: `patchFile` `system/fatal.nim` and longjmp to a barrier at the render
entry (the shape of the wasm simulator's setjmp guard), accepting that ARC
destructors are skipped on that path and one render's allocations leak.

**`--exceptions:quirky` is a trap.** It removes all propagation and produces
the smallest C of any variant, and on the C backend a raise does not unwind at
all: `raiseExceptionAux` calls `pushCurrentException` and *returns*. Verified
on the host — execution continues past the `raise`, the proc returns garbage,
and the handler fires only after everything downstream has run on corrupt
state.

## The 52 hash tables

Nim emits a full copy of the hash-table implementation per `Table[K, V]` pair.
The image has 52 of them, `tables.nim.c.obj` is 70,601 B — about 1,358 B each.
They are genuinely different pairs, not accidents: `NI -> AppRoot*`,
`NI -> DiagramNode*`, `NI -> FrameScene*`, `NI -> ExportedScene*`,
`NI -> JsonNodeObj*`, `NI -> ImageFusionPlan*`, `NI -> ImageBoundsPlan*`,
`NimStringV2 -> ExportedInterpretedScene*`, `ptr JSContext -> JsAppRuntime*` …

Consolidating the pointer-valued ones behind a single `Table[K, RootRef]` with
typed accessors is the only real lever, and the ceiling is about **16 KB** —
0.5% of the image — for a type-erasure layer through the interpreter, the
planner, the JS runtime and the font cache. Not a good trade. Two pairs
(`NI -> NimStringV2`, `NI -> NI`) are accidental duplicates that generate
byte-identical C because a `distinct int` key makes a distinct table type;
merging those is worth ~1.4 KB each and needs the two declarations found first.

**Update (2026-11-08): the copies are shared now, without touching a call
site.** See "One probe loop for all the tables" at the end.

## Constant data

- **String literals cost about twice their text.** 4,709 payloads and 6,443
  `NimStringV2` headers — 51.5 KB of pure 8-byte header — carrying ~77 KB of
  actual text in ~159 KB of rodata. Log event names and JSON keys dominate.
  No lever short of patching the compiler.
- Dragonbox's `pow10` is 9,904 B of float printing (≈13 KB with
  `writeFloatToBufferRoundtrip`). `-d:nimLegacySprintf` routes `$float` back
  through newlib's `%.16g`, which changes how some floats stringify on the
  device: `0.1` stays `0.1`, but `0.1 + 0.2` becomes `0.3` (no longer the same
  double), `1.5e-7` prints as `1.5e-07` instead of `0.00000015`, and 17-digit
  values lose their last digit. Those strings reach scene state, text a scene
  draws and the cloud, so it needs a decision, not just a flag.

---

# The October audit and the inline-helper fold (2026-10-18)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`. Full `ci_build_image.sh` builds in
the `esp32-ci` image; the v2026.10.15 tree rebuilt locally came out byte for
byte at the release's 3,138,272.*

**v2026.10.15 3,138,272 → main 3,154,224 (+15,952) → 3,119,504 (−34,720
against main, −18,768 against the release). OTA slot 87.5% → 86.5% full,
474 KB free.**

## What the two weeks after 2026.10.15 added

| object | Δ | PRs |
|---|---:|---|
| `frameos/utils/redacted_url.nim` (new) | +3,154 | #564 |
| `fos_panel_draw.c` (new) / `fos_status_screen.c` | +2,229 / −1,156 | #560 |
| `frameos/js_runtime/app_runtime.nim` (of it the prelude literal +1,274) | +2,216 | #553 #556 #563 #564 |
| `frameos/utils/http_client.nim` | +1,815 | #564 #565 |
| `fos_netguard.c` (DNS pinning, `fos_netguard_url_origin`) | +1,353 | #560 #564 #566 |
| `frameos/input_state.nim` | +1,313 | #554 #557 #562 |
| `fos_lan_access.c` (new) | +841 | #560 |
| `frameos_nim_glue.c` (connect reasons, retry, pins) | +820 | #564 #565 |
| `fos_client.c` (the code overlay, the button settle) | +691 | #557 #560 #565 |
| `frameos/js_runtime/burrito.nim` (the deadline message) | +603 | #565 |
| the C string pool | +595 | |
| `fos_button_timing.c` (new), `fos_buzzer.c`, `fos_buttons.c` | +434, +261, +244 | #554 #557 #562 |
| `fos_cloud.c`, `fos_ota.c`, `fos_settings.c` | +393, +172, +104 | #556 #560 #566 |
| `interpreter.nim`, `cloud/scene_guard.nim` | −284, −255 | #556 |

The C side is feature code with little to take out. Five things on the Nim
side were redundant, each changed without changing behaviour (−4,960):

- **`redactedUrl` existed twice** — in Nim (1,570 B) and as
  `fos_netguard_url_origin` in C (634 B), which the firmware needs anyway. On
  `frameosEmbedded` the Nim proc now calls the C one; the Nim test cases pass
  against it. −1,962 with the next item.
- **A string slice `s[a .. b]` is a generic, instantiated anew (~350 B) in
  every module that uses one.** `redactedUrlsIn` and `httpHostOf` use
  `substr`, system's single copy; `httpHostOf` is `redactedUrl` minus the
  scheme, so it no longer falls back to the whole URL. −788 in http_client.
- **The JS preludes shipped their indentation and comments.**
  `compactJs` (burrito.nim, compile time) trims every line and drops blank
  and `//` lines; it refuses a template literal or a trailing backslash, the
  two ways a string could run across a line. The asset and stream calls of
  `frameos` share three helpers, `console` points at `frameos.log`. −1,516.
- The status screen's SVG opened with a 330-byte comment for its readers. Cut
  at compile time.
- `input_state.button` looked up `atMs`, `durationMs` and `level` twice each
  (`isInt`, then `[]`). −347.

## The inline-helper fold: −29,760

Nim emits every `{.inline.}` proc a module needs as `static N_INLINE(...)`
into that module's C file. Wherever GCC does not inline a call, the file
keeps a private copy, so the image held 70 `appendString`s, 44
`nimDecRefIsLastCyclicDyn`s, 31 `eqStrings`, 55 `nimZeroMem`s and a dozen
copies of each string-slice `[]` — about 21.6 KB of identical code (103
same-named local-function groups, 43 KB counting genuinely different
instances).

`embedded/esp32/tools/fold_nim_inlines.py`, run by `build_nim.sh`, uses C99
inline semantics: a helper whose definition is identical in every file
becomes a plain `inline` definition (still inlined where GCC wants, no
private copy) in all files but one, which has `extern inline`, the single
external definition. 199 helpers fold; 23 whose bodies name module data stay
private. Measured −29,760, more than the copies themselves, since GCC also
inlines a little less once a helper is not file-local.

- **`__attribute__((weak))` is the wrong tool** — it folds the copies too
  (−21,610) but GCC never inlines a weak function, and losing that cost more:
  +1,392 net.
- Bodies are compared as text after renaming the temporaries a body declares
  (`TM__<module hash>_<n>`); a `TM__` the body only *reads* is module data and
  keeps the bodies apart. No folded body has a static local (an inline
  definition may not).
- Checked on the host by building seven Nim suites (interpreter, dispatcher
  fixtures, the single-scene host, the JS app runtime and all 19 repo apps'
  tests) through the same fold at `-O0`, where every call goes to the one
  copy: all pass. `test_esp32_fold_nim_inlines.py` pins the rewrite and links
  and runs a folded sample at `-O0` and `-O2`. The QEMU smoke boots it as far
  as it boots main.
- The other two ways to fold reach less or nothing: LTO on the component
  measured −4,720 in all (above), and `ld.bfd` has no identical-code folding.

The remaining same-named groups are genuinely different instances (a
`rawGet` per table type, `parseObjectInner` per jsony type): see "The 52 hash
tables".

# QRgen out (2026-10-18)

*`esp32-s3`, 8 MB layout, both images built in `frameos-esp32-ci-check`
from the same tree, main at 49948ff vs the branch.*

**3,102,656 → 3,081,712 bytes (−20,944).** The QR code app and the
runtime's own screens (the control code, the link code, the hotspot, the
index screen) drew with the QRgen package, which was 21,846 B and the only
user of pixie's `Context` (2,986 B). `frameos/utils/qr.nim` replaces both
with 6,073 B: level L only (no caller asked for another), two 40-entry
tables where QRgen carried ten 160-entry ones, and one reserved-area test
where QRgen's templates expanded one per mask.

- **The codes follow the standard**: the smallest version that fits, the
  mask with the lowest penalty. Each test vector decodes back to its text
  with zxing-cpp. The layout and the styles (`alRad`, `moRad`, `moSep`) are
  QRgen's. QRgen's numeric mode wrote a group with a leading zero in 7 or 4
  bits, where the standard says 10. Digit-only text like `0123456789`
  scanned as `0987173088`, and `007` did not scan at all.
- **Unchecked on the ESP32: −3,289** of the module's 9,362. Every index is in
  range by construction, and `qrImage` clamps the two numbers a scene can
  pass. Hosts and the tests keep every check, so the tests run the same
  code checked.
- **Not ported to JavaScript.** The app's default code is the frame control
  URL, which carries the access key, and JS apps (store scenes included)
  must not be handed that key. The Linux runtime's screens need a Nim
  encoder anyway, and every scene would have carried the encoder's source.

---

# Before the release after 2026.10.20 (2026-10-27)

*`esp32-s3`, 8 MB layout, every image a fresh `ci_build_image.sh` build in
`frameos-esp32-ci-check`. v2026.10.20 rebuilt from its tag this way comes out
at its published 3,146,976 bytes exactly.*

**Main at ea305a4f7 was 3,209,424 bytes, +62,448 over the release; the five
cuts below take it to 3,166,480 (−42,944, 87.8% of the slot).** The C3 thin
client goes 1,392,704 → 1,367,696 (−25,008, Monocypher and sscanf).

The e2e-docker job reported 3,224,688 for the same commit, and 3,224,672 for
22d8fd6e3, which builds locally at 3,209,408: its builds of current main run
about 15 KB over a fresh one of the same tree. Not explained yet; the release
job's number is the one that counts.

## Where the 62 KB came from

Per merge, from each push's `esp32-firmware-size` artifact (CI terms, so the
sum carries the 15 KB above):

| PR | Δ app bytes | What |
|---|---:|---|
| #621 reTerminal Sticky | +24,416 | `input_state` pointer half, `fos_touch`, `fos_codec` |
| #623 outline, gradient | +6,464 | `blendCoverage` at -O2 |
| #624 reTerminal E1003 | +18,832 | pixie's Gray8 surface, `it8951.c` |
| #622 SenseCAP Indicator | +17,504 | IDF RGB LCD driver, ST7701S |
| #626 real-time rendering | +38,272 | pixie SVG damage + fast parser, `resample`, `fos_animation` |
| #633 LCD splash | +11,488 | the mark and the status lines as runs, 10 KB of tables |
| #628 JSX layout | +36,960 | `ui/layout` 25.8 KB, `ui/tailwind` 10.2 KB |
| #629 JSX events | +10,448 | `ui/events`, handler calls |
| #631 JSX reconciliation | +10,960 | `ui/layout`, `svg_frames` |
| #634 SenseCAP touch, canvases | +25,328 | `jsCanvas` 3.1 KB, `jsCanvasDraw` 2.6 KB, kept images |
| #636 + #637 font, Kconfig | −123,520 | |

Almost all of it is feature code; the Nim traps above (seq hooks per type,
`%*` sites) account for a few KB at most, in `system.nim` (+9.5 KB of
`delete`/`==`/`add` instantiations for the new types).

## The cuts: −42,944

| Cut | Saves | Behaviour |
|---|---:|---|
| Monocypher `BLAKE2_NO_UNROLLING` | −15,508 | same hash; blake2b only hashes the OTA image |
| `sscanf` through `fos_sscanf.c` | −9,476 | cJSON's `%lg` read-back is `strtod`; other formats `vsiscanf` |
| zippy's CRC-32 → `esp_rom_crc32_le` | −8,447 | same checksum (zlib's), no 8 KB table |
| chroma's color names packed | −6,207 | same 148 names and colors |
| Splash lines as byte runs | −3,502 | pixel-identical |

- **Monocypher** (`components/monocypher/CMakeLists.txt`): its own switch
  rolls the twelve BLAKE2b rounds into a loop. `blake2b_compress` is 17,845 B
  of Xtensa unrolled and 2,137 rolled; on a laptop the rolled one is as fast.
- **sscanf** (`main/fos_sscanf.c`, `--wrap=sscanf` in `main/CMakeLists.txt`):
  the map's cross-reference table names cJSON's `print_number` as the one
  live caller. `test_fos_sscanf.c` checks the `%lg` path against the C
  library's on what cJSON prints and on inputs it never prints.
- **CRC-32** (`src/embedded/patched_zippy_crc.nim`, `patchFile` in
  `config.nims`): the ROM's `crc32_le` is `~crc`, the 0xEDB88320 table,
  `~crc` (IDF's Linux reference implementation), so `esp_rom_crc32_le(0, …)`
  is zippy's `crc32`. crunchy's patch already forwards to zippy's, so PNG
  chunks and gzip trailers both use the ROM.
- **Color names** (`src/embedded/patched_chroma_names.nim`): chroma's
  compile-time `Table[string, string]` is 256 slots of hash, name and hex.
  The patch is one `name=RRGGBB;` string read in order;
  `tests/test_patched_chroma_names.nim` compares every entry with chroma's.
- **Splash** (`tools/gen_splash_mark.nim`): a status line's run is a byte,
  ((length − 1) << 5) | alpha, and a row stops at its last inked pixel:
  7,656 → 4,160 B. The mark keeps its 16-bit runs (four layers).

## Not done, needs a decision

- `-d:nimLegacySprintf`, ≈ −13 KB: see "Constant data" above.
- QuickJS without `CONFIG_ALL_UNICODE` / `CONFIG_ATOMICS`, ≈ −51 KB: the
  2026-10-26 audit, skipped then.
- pixie's QOI (2.4 KB), GIF (5.7 KB) and BMP (7.7 KB) decoders: formats a URL
  might still serve.

---

# One probe loop for all the tables (2026-11-08)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, fresh `ci_build_image.sh` builds of
main at 34349f181 and the branch.*

**3,257,360 → 3,235,408 bytes (−21,952). OTA slot 90.4% → 89.8% full.**

`patchFile` swaps two of std/tables' include files on `frameosEmbedded` builds
(`src/embedded/patched_hashcommon.nim`, `patched_tableimpl.nim`). What differs
per `Table[K, V]` pair turned out to be only a slot's size and where its key
sits, so those are arguments of `src/embedded/fos_table_probe.nim`:

| Change | Saves |
|---|---:|
| `enlarge`: one `fosTableRehash` loop, 45 thin `fosEnlarge` wrappers | −12,320 (first build, with the next row) |
| `rawGet`: one probe per key shape (string, machine word) | |
| One init block in `[]=` at a constant size, `mustRehash` shared, no bounds/overflow checks on masked indices, `raises: []` on the lookups | −9,632 |

- The rehash moves slots with `copyMem` and zeroes the old ones, what `move`
  did slot by slot; a zeroed slot is `wasMoved`'s state, so the old seq's
  destructor frees its block and nothing else. OrderedTable keeps its `enlarge`
  (it walks `next`), and so do `SharedTable` and `CountTable`.
- Keys that stay generic: anything not a string, a machine word or a pointer
  (`uint16` glyph ids, tuples). A distinct key must compare like its base.
- `fosEnlarge` still propagates a failed `newSeq`, before any slot has moved.
  `rawInsert` too: copying a string key can allocate.
- Compile-time tables (`when nimvm`) run the stock code. Both files refuse a
  Nim other than 2.2, to be re-derived from its `lib/pure/collections`.
- Checked: `tests/test_patched_tables.nim` (a `.nims` beside it patches the
  same two files; it refuses to build against the stock ones) churns five key
  types against a model, on the host and under AddressSanitizer. The event
  loop, dispatcher fixtures, interpreter and calendar JS app suites also pass
  built through the patch.
- Looked at and left: `nuctoUpper` / `nuctoLower` (9.9 KB of case tables) are
  live for pixie's text case. `setLen` ×144 (14.7 KB), `add` ×114 (9.6 KB) and
  `shrink` ×96 (5.9 KB) are the same shape of problem in `system/seqs_v2`; a
  third of `shrink`'s instances are plain data, the place to start, but that
  patches `system` and was not a quick change.

---

# After the ical retirement (2026-11-10)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, fresh `ci_build_image.sh` builds in
`frameos-esp32-ci-local`. Main at 98b3e0000 builds at 3,292,720 bytes, the
same as #719's CI comment (91.4% of the slot, 304 KB free).*

**3,292,720 → 3,225,328 bytes (−67,392; 89.5% of the slot) with the first
four cuts, and about −71.5 KB with the setup page too, no behaviour change.** Two more measured cuts need
a decision (below): QuickJS's unicode tables would take it to about
3,176,000, and `--panics:on` on top to about 3,027,000 (84%).

## Kept: the -O2 hot modules, +38.5 KB

#719 put pixie's raster modules and `resample` at -O2 in the official-Nim
builds too (until then only the ROT13 names were listed, so CI and every
release compiled them at -Os). Measured against the same tree at -Os:
+38,512 B (`images` +14,036, `paths` +12,665, `blends` +6,819, `common`
+2,924, the rest under 1 KB). **The speedups are worth it**: DVD Logo Bounce
on the SenseCAP ran ~5 ms a frame slower without them, and these loops are
every frame of an animation and most of a render. Find the bytes elsewhere
before taking a module off the list.

`pixie/paints` joined the list on 2026-11-18 with the gradient rows it holds
(`docs/perf-todo.md` "The hardware bench's slow renders"): the change as a
whole, its row job, tables and probe lines included, was about 10 KB of flash (3,140,048 to 3,149,808 B on the generic image).

## The cuts

Per-cut numbers are from the linker map of builds that also carried the
QuickJS change, so they add up to a little more than the bin's −67,392.

| Cut | Saves | Behaviour |
|---|---:|---|
| ESP-IDF Log V2 (`CONFIG_LOG_VERSION_2`) | −28,471 | same lines; a little more stack per log call |
| App loaders share `loaderParams` / `initAppRoot` / `raiseUnknownField` | −17,200 | none |
| `printf` & co through `fos_printf.c` (no `_vfprintf_r`) | −13,944 | none |
| `$float` through QuickJS's `js_dtoa` (`patched_dragonbox.nim`) | −12,882 | byte-identical |
| The setup page as one gzipped file (`main/setup_page.html`) | −4,060 | same form; values from `GET /api/setup` |

- **Log V2**: V1 bakes `"W (%lu) %s: "` into each of the 911 W/E format
  strings; V2 prints the prefix in `esp_log_format`, holding `flockfile(stdout)`
  across prefix, message and newline, so lines still come out whole. −12,955
  of the C string pool, the rest at the call sites. Check the task stack
  high-water marks on a bench before a release.
- **App loaders**: each of the 25 generated loaders carried its own config
  check, its own "Invalid config format" / "Unknown field: " literals and
  exception code, and the four AppRoot field writes: ~760 B per app.
  `backend/app/codegen/app_loader_nim.py` now calls the shared procs in
  `frameos/app_config.nim`. Loaders went from 39 KB to 22 KB.
- **printf**: newlib links two copies of its float-capable formatter, one for
  strings (`_svfprintf_r`) and one for `FILE`s (`_vfprintf_r`, what ESP-IDF's
  log `vprintf` uses). `--wrap` sends printf/fprintf/vprintf/vfprintf to
  `vsnprintf` into a 128-byte stack buffer (a longer line is formatted again
  into a heap block, or cut at 127 bytes with no heap).
- **dtoa**: Dragonbox's 9.9 KB power-of-ten table goes; `js_dtoa` (free
  format, what `Number#toString` uses) gives the shortest round-trip digits
  and the patch lays them out exactly as Dragonbox's `formatDigits`.
  `src/embedded/tests/test_patched_dragonbox.nim` compares the two (specials,
  subnormals, every power of ten ±1 ulp, random bit patterns); a 9-million
  double run found no difference.

- **Setup page**: `fos_http.c` wrote the page with 7.3 KB of C strings and a
  `send_input` per field. It is now `main/setup_page.html`, stripped and
  gzipped at build time (`tools/gzip_setup_page.py`, 3.5 KB) and sent with
  `Content-Encoding: gzip`; the current values come from `GET /api/setup`
  (same access check, no secrets: it says only whether a Wi-Fi password is
  saved). The form stays disabled until they are in, so a failed fetch never
  posts blank fields. Measured −3,680 before the stripping, which took
  another 381 off the blob. Written again around the Wi-Fi alone
  (2026-12-12: everything else under a fold, the board's figures left to
  `/status`), it is 2.4 KB.

## Measured, needs a decision

| Lever | Saves | Cost |
|---|---:|---|
| `--panics:on` | −149,168 | see below |
| QuickJS without `CONFIG_ALL_UNICODE` / `CONFIG_ATOMICS` | −49,054 | no `String#normalize`, no `\p{…}` on the ESP32; needs a quickts release |

**`--panics:on`, re-measured.** Spread over all Nim code (app_runtime −19.9 K,
interpreter −19.0 K, svg −6.3 K, sceneSettings −6.1 K, …): it is the
error-propagation branch after every call that can raise a Defect. The
longjmp barrier the doc of 2026-09-01 asked for exists now: every render
entry in `frameos_nim_glue.c` arms `s_nim_oom_jmp`, and
`fos_nim_recover_oom_abort_impl` puts back what the skipped `finally`s owned.
Under panics a Defect goes `raiseExceptionAux` → `reportUnhandledError`,
which calls `unhandledExceptionHook` first, so a hook that longjmps to the
armed guard (and returns, to the reboot, when none is armed) needs no
patched system file. What changes:

- A Defect in a node fails the whole render (and leaks what that render held,
  as an OOM abort does) instead of failing the node: the interpreter's
  per-node `except Exception` no longer sees Defects. Four in a row restart
  the frame (`FOS_OOM_RESTART_STREAK`, `fos_oom_policy.h`).
- A Defect in a Nim bridge function called from JS no longer becomes a JS
  `RangeError` / `Error` (`burrito.nim`'s `except RangeDefect`); it aborts the
  render. The bridge's number conversions would want clamping first.
- Entry points that are not guarded today (scene load, catalog, events, the
  tick, settings) reboot on a Defect unless the guard is armed in every
  glue entry, which is mechanical.

**QuickJS unicode/atomics, re-measured**: libunicode −43,958, quickjs −3,808,
libregexp −736, `pthread_cond_var` −552. The quickts change is three guards
(`CONFIG_NO_ALL_UNICODE` around the define in `libunicode.h` and around the
emoji-sequence code at the end of `libunicode.c`, `CONFIG_NO_ATOMICS` in
`quickjs.c`); then the two defines go into
`components/frameos_quickjs/CMakeLists.txt` and a line into the scene guide's
small-devices section.

## Looked at, not done

- **Apps in one file, or as JS.** After the loader change the 24 Nim apps are
  22 KB of loaders (4.3 KB of it `split`'s seq fields) and 49 KB of app code,
  most of it in the renderers (localImage 9.2 K, zoomPan 6.2 K, split 5.3 K,
  xmlToJson 4.1 K, text 3.6 K, svg 3.4 K). One file would only merge a few
  hundred bytes of module literals. A JS port moves no bytes worth having:
  the small ones (ifElse, clock, parseJson, log) are 0.5–1.5 KB each, and as
  JS apps every scene using them would start an interpreter.
- jsony for scenes and the seq hooks: done, see "Four cuts after 2026.11.7"
  below.
- **The font to the state partition**: −57.9 KB per slot, but it must be there
  before provisioning (the merged image's SPIFFS image) and survive OTA.
- `appCapabilities` built at run time (~3 KB), the float-32 libm copies
  (~4 KB; double is soft-float on the S3, so slower), QuickJS's TS/JSX syntax
  (~7 KB).

---

# Four cuts after 2026.11.7 (2026-11-14)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, native `ci_build_image.sh` builds of
`git archive` snapshots. Main at 3b9e14ad0 builds at 3,263,488 bytes, within
0.5 KB of its CI artifact (3,263,984 for cf429a155). The release was
3,239,408; main had gained 24.6 KB since (#744's QuickJS at -O2 +8.2 KB,
#666 +7.3 KB, #745 and what landed with it +8.0 KB).*

**3,263,488 → 3,223,680 bytes (−39,808). OTA slot 90.5% → 89.4% full.** No
behaviour change.

| Cut | Saves |
|---|---:|
| The scene loader reads with jsony's untyped pieces, a loop per type | −13,984 |
| `add` / `setLen` / `shrink` grow through one proc (`patched_seqs_v2.nim`) | −15,744 |
| runNode's eight input-failure lines and two graph stops, one builder each; the five options parsers in `app_runtime`, one | −5,900 |
| An ESP32 runtime's bytes kept in its own account, no `JS_ComputeMemoryUsage` | −3,957 |

- **Scene loader** (`interpreter.nim`, "Reading scenes.json"): jsony's generic
  typed parse of `seq[FrameSceneInput]` was 27 KB, all for this one call
  (the config's jsony path is not linked on the ESP32). Now each type is a loop
  over its keys with a `case`, built on jsony's string, number, `JsonNode` and
  `skipValue` (7.9 KB of jsony remains, the loops are 7.6 KB). It reads as
  jsony did: snake_case keys, `type` renamed, the last repeated key wins, node
  ids numbered in document order, `__frameosSourceNodeId` stamped. Where jsony
  refused a value of the wrong type the loop takes the default. A tree from
  `std/json` walked afterwards would have dropped jsony altogether (about 8 KB
  more, not built) but was three times slower to parse on the host (121 ms
  against 41 ms for the corpus ×10), which a deep sleeper pays on every wake;
  jsony's own tree, walked, was 1.6× slower. The loops run at jsony's speed
  (45 ms against 44). `tests/test_scene_reader.nim`
  keeps the old hooks and reads all 46 repo and 83 e2e scenes both ways,
  field by field. (jsony's pieces went too, 2026-12-17: "The scene reader's
  own strings and numbers" below.)
- **Seqs** (`src/embedded/patched_seqs_v2.nim`, `patchFile` in `config.nims`):
  Nim copies the three into the image per element type, each with its own
  capacity check, call to grow the block and overflow checks (29.2 KB in 338
  copies). `fosSeqGrow` / `fosSeqSlot` do the growing for every type; `add`
  is left with the move into its slot, `setLen` zeroes the new slots when zero
  bytes are the type's default (references, strings, seqs, numbers, enums: never
  an object or tuple, which can have field defaults or a type header) and
  stores `default(T)` per slot otherwise, and `shrink` keeps its reset loop,
  without index checks. 15.6 KB left. `tests/test_patched_seqs.nim` (with its
  `.nims`, under AddressSanitizer too) checks defaults, growth at odd sizes and
  alignments, literal seqs, destructor counts and a churn against an array; the
  scene reader, event loop, event fixtures and interpreter suites also pass
  built through the patch. Tuples (57 of the `setLen` copies) could take the
  zero path too, but `fields` is not visible yet where `system` includes this
  file. (Tried 2026-12-26 and 416 bytes bigger: "A seq's delete, del, insert
  and add of a seq move bytes in one place" below, which is also where
  `setLen` and `shrink` changed again.)
- **Log builders**: `runNode` 29.1 KB → 22.9 KB, `logInputError` and
  `logGraphStop` 1.1 KB; every line has the keys it had, in the same order.
  The other `%*` sites in `app_runtime` are one shape each: folding them would
  move code, not remove it.
- **heapBytes**: it read `malloc_size` by walking the whole heap. The glue's
  malloc opaque is now a per-runtime `fos_js_runtime_account_t` (the scene
  budget pointer and the runtime's bytes, kept with `malloc_size`), freed after
  `JS_FreeRuntime`. Host and wasm builds still ask QuickJS.

---

# Scenes as compiled programs (2026-11-14)

*Same recipe, same paths. Main at 17bc7fbc6 builds at 3,223,680 bytes.*

**3,223,680 → 3,216,560 bytes (−7,120).** A scene's graph runs as one
JavaScript program written by `scene_compiler.nim` (gone since, "The graph's old runtime" below)
instead of being walked by `runNode`.

| | Bytes |
|---|---:|
| `interpreter.nim` gone: `runNode` (−22,905), the wiring in `init`, the listener loop, `withCache`, `eventNodeMatchesPayload`, the lazy inline compile | −38,827 |
| `js_runtime/runtime.nim` gone: the code-node envelope (`callCompiledFn`, `buildEnvelopeFunctionWithMap`, `compileCodeFn`, `envelopeToValue`, the per-scene eviction) | −21,462 |
| `scene_compiler.nim`: the compiler, its analysis and its generics | +22,586 |
| `interpreter.nim` added: the natives (`programOp` 6,574), and out of `runNode` as they were: the image hints, the cache lookup and store, the debug profile, the dispatch node; `compileFailure`, `ensureProgram`, the program's entries | +27,257 |
| string literals (the program's head and glue, 2.4 KB of them) | +1,552 |
| the rest | +135 |
| where a scene's program runs: a runtime of its own with room, a realm in one shared runtime on an 8 MB board (`newContextIn`, `closeContext`, `applyLimits`, `fos_psram_total_bytes`) | +744 |

Moving the walk into JavaScript saves little flash by itself: what `runNode`
did per node (the image hints, the cache tiers, an error painted into an
image field) is still Nim, as natives, and the compiler costs about what the
walk did. What made the difference: the program writes its own log lines
(the 2 KB of JavaScript around them costs the program's memory, not a
`%*{…}` per line in flash), and the nested edge tables became one list.
The compiler itself in JavaScript, shipped as bytecode like the preludes,
would be the next 8–12 KB (estimated, not built).

---

# After the desktops, async JS and the books (2026-11-17)

*Same recipe. 17bc7fbc6 builds at 3,224,448 bytes, main at 4bba999d6 at
3,304,752 (+80.3 KB in three days, 91.7% of the slot). Nothing in it was an
accident: the compiled scenes, async JavaScript (#747), the desktops' JSX UI
(selection, links, themes), the EPUB reader's zip members and the storages
are each a few KB. One function was not: `jsAssets` grew 9.3 KB to 14.8 KB.*

**3,304,752 → 3,285,312 bytes (−19,440).** QuickJS's Unicode tables stay
(the owner's call, 2026-11-17: frames will show Chinese text, and
`normalize` / `\p{Script=Han}` are what handling it in a scene may want).

| Cut | Saves | Behaviour |
|---|---:|---|
| Nim's `toUpper` / `toLower` (Rune) answered from QuickJS's case tables (`fos_unicode_case.c`, `--wrap`) | −11,300 | the same rune wherever std/unicode maps one; 281 more code points map (newer Unicode: Roman numerals, circled letters), as in the frame's JS |
| `jsAssets` and `jsStreams`: one proc per op, `jsAssets`' options read once into plain values | −7,900 | none |

- **Where the bytes in `jsAssets` were**: 371 `=destroy` and 254 `dealloc`
  calls. Each `options{"x"}` is a JsonNode alive to the end of the proc, and
  under `--exceptions:goto` every `return` (about twenty) destroys everything
  alive. A proc per op keeps each exit's list short. Others with the same
  shape, smaller (cleanup calls / bytes): `jsStreams` before this 225 / 4.6 K,
  `imageFromSpec` 168 / 3.4 K, `downloadImageStreamingInto` 132 / 3.7 K,
  `jsCanvas` 101 / 3.4 K, `get` of `data/localImage` 98 / 4.2 K, the scene
  settings' `row` 95 / 4.0 K. `jsStreams` gave a quarter back, so the rest
  are worth about 0.5–1 KB each.
- **The case wrap**: the callers are pixie's text-transform (the JSX
  `uppercase` / `lowercase` / `capitalize` classes) and `data/localImage`'s
  search, which now lowercases a rune at a time (a string's `toLower` calls
  `nuctoLower` inside std/unicode, where no wrap reaches). Where QuickJS's
  full mapping is several letters the wrap gives std/unicode's simple one
  (ß stays ß, İ → i, ᾀ → ᾈ). `src/embedded/tests/test_unicode_case_wrap.nim`
  compares every code point with std/unicode.
- Still on the table: `--panics:on` (−149 KB, "Measured, needs a decision"
  above).

---

# Program apps (2026-11-17)

*Same recipe; main at 6a1aec4b9 builds at 3,285,312 bytes.*

**3,285,312 → 3,280,448 bytes (−4,864).** Seven small built-in apps
(`logic/ifElse`, `breakIfRendering`, `nextSleepDuration`, `setAsState`,
`data/log`, `parseJson`, `prettyJson`) are run by the scene's program as
JavaScript and left out of the registry.

| | Bytes |
|---|---:|
| the seven apps: loaders, code, destroy hooks, literals, registry rows, `toPretty` | −8,650 |
| the kit's `AP` (all seven apps' JavaScript, bytecode) | +1,760 |
| the compiler: a config constant, an input as a key, one call per node | +1,690 |
| three natives (`sw`, `ns`, `ir`) | +340 |

- **The first version cost bytes** (+720 net): the compiler resolved each
  app's config, converted its inputs and wrote its lines from Nim, 7.4 KB of
  emitter for 6.7 KB of apps. Written once in the kit, the same work is
  1.8 KB of bytecode. A program app is worth it only when its work is a few
  lines of JavaScript.
- `data/clock` stayed here: its `HH:mm` patterns would have needed a
  translator in the kit. It is retired to JavaScript apps instead (below).

---

# The clock retired to JavaScript (2026-11-17)

*Same recipe, on top of the program apps (3,280,448 bytes).*

**3,280,448 → 3,264,288 bytes (−16,160).** `data/clock` is retired
(docs/retired-apps.json) to `repo/apps/text/clockStdTimes`, a JavaScript port
of std/times' `format` that keeps the scenes' `HH:mm` patterns; a new scene
uses `repo/apps/text/clock`, whose format is chrono's. Both are scene data, no
flash. The Nim clock was the last ESP32 user of std/times' calendar and
formatter, so most of that module goes with it: `formatPattern` (−3,841),
`stringToPattern`, `initTimeFormat`, the epoch-day and local-zone helpers,
the locale table and their literals.

- What it costs instead is memory, not flash: a JS app node runs in a QuickJS
  runtime of its own on an ESP32 (one QuickJS a scene since), so a scene
  whose only JS app is its clock now starts one.
- A first take kept the clock in the program (a kit case) and had both
  planes add each clock's pattern translated to chrono's on delivery
  (−15,520): three translators and a delivery rule for one app. Retiring it
  is what the other Nim apps with a JS replacement did.

---

# Calls, alignment and strings: how the image is laid out (2026-11-18)

*Same recipe (`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, `ci_build_image.sh` in
`frameos-esp32-ci-local`). Main at 93522727d builds at 3,264,288 bytes, 90.6%
of the slot. Link-only variants are relinks of that build: its link line with
one more flag, `esptool elf2image` after it, which gives back the build's own
image byte for byte when nothing is added.*

**3,264,288 → 3,125,904 bytes (−138,384, −4.2%). OTA slot 90.6% → 86.7%
full, 467 KB free.** No source of the runtime changed for the first three
rows: the same objects, placed and assembled differently, and on a board the
image is a little faster, not slower.

| Cut | Saves | Behaviour |
|---|---:|---|
| Objects in an order that keeps callers near what they call (`link_order.txt`) | −54,256 | none; a call is one instruction shorter |
| No branch-target alignment outside the -O2 modules (`-mno-target-align`) | −15,856 | none; see "On a board" |
| The linker does not keep it either (`--size-opt`) | −31,248 | none; see "On a board" |
| String literals that several Nim modules hold, one copy (`fold_nim_strings.py`) | −28,437 | none |
| The console's `help` and command table our own, not `esp_console`'s | −8,587 | `help` lists a line per command; `help -v` is gone |

## A third of the calls were six bytes long

ESP-IDF compiles everything with `-mlongcalls`: a call is written as an
`L32R` of the target's address out of a literal pool and a `CALLX8` through
it, six bytes and a four-byte literal, and the linker shrinks it to a
three-byte `CALL8` when the target is in reach. `CALL8` reaches 512 KB either
way. The image's code is 2.6 MB and the Nim runtime's alone 1.24 MB in one
block, and the linker places objects in the order it meets them: by name, so
Nim's `system`, `tables` and `json`, which everything calls, stood at the
start of that block and half of it could not reach them.

| | calls between functions in flash | of them long |
|---|---:|---:|
| main | 76,200 | 24,402 |
| this change | 76,578 | 7,275 |

The callees say what happened: 1,957 long calls to `JsonNode`'s destructor,
1,863 to `dealloc`, 1,673 to `nimZeroMem`, 973 to `appendString`. Another
15,009 calls go to ROM (`memcpy`, `memset`, the soft-float `__muldf3` and
friends) or IRAM (`free`, `esp_log`, FreeRTOS): out of reach from flash
whatever the order.

`embedded/esp32/link_order.txt` names the 367 objects of FrameOS's own
archives (libmain, the display drivers, the Nim runtime, QuickJS, Monocypher)
in the order they should stand: `system` and `tables` in the middle of the
Nim modules that call them most, and what calls them least at the ends
(QuickJS, the JPEG and WebP decoders, pixie's raster loops, the firmware's C).
CMake turns it into a script for the linker's `--section-ordering-file`
(binutils 2.43; `tools/link_order.py emit`), which puts the named sections
first in `.flash.text`, after `_text_start`, so the MMU's symbols stay where
ESP-IDF expects them.

- **The order is written by a tool, from a finished build**:
  `tools/link_order.py optimize --build-dir <build> --out link_order.txt`
  reads the map and the ELF, finds every call (instructions walked by length,
  the literal pools skipped by their sections in the map) and searches an
  order by simulated annealing, seeded, 250,000 steps in half a minute with
  numpy. It measures distances in the sizes *before* relaxing, which is what
  the linker does, and leaves 32 KB of reach unused so the image can grow
  before a call near the limit goes long again. A second pass from the
  ordered build changed nothing (3,210,032 → 3,210,384).
- **It goes stale gracefully.** A module the file does not name stands where
  the file's `*` line is (beside `system`); a name with no object matches
  nothing; a call that drifts out of reach costs three bytes. Every
  `ci_build_image.sh` prints the count (`link_order: … calls between
  functions in flash, … of them long`) and what the file no longer matches:
  run `optimize` again when that climbs, or before a release.
- **Written again after 2026.11.14** (2026-11-22): the file named eight
  objects #959 had removed (zippy, qoi, flatty's encoder) and missed three
  new ones (`file_slice`, pixie's `filefont` and `indexedfont`). From that
  release's build: 7,624 → 7,297 long calls, 3,176,736 → 3,175,568 bytes
  (−1,168). Speed, main and this order flashed in turn on the same board,
  the benchmark suite twice each: the SVG raster 0.3 % slower on the
  SenseCAP and 0.6 % on the E1002, JSON 0.5 % and 4.6 % faster. (Against
  the morning's release run the raster read 2 % slower: the same build
  reads 1-2 % apart in two sessions, so compare builds in one, in turn.)
  The raster's share is where its hot functions land mod 16: the pixie
  modules built with `-mtarget-align` have 4-byte sections, and a call that
  is relaxed or not shifts every function after it. `-falign-functions=16`
  on those modules takes the raster back to main's speed and costs 3.5 KB;
  padding before each hot object does not (the relaxation inside moves
  them anyway). A second pass from the ordered build came out worse
  (7,341, +512 bytes) and was not kept.
- **Written again after the graph interpreter** (2026-12-17): since the
  last writing the Nim behind a graph went (#1373, #1379), jsony left the
  scene reader (#1377) and the e-paper waveforms and the system apps came.
  The build said so: one entry matched no object (`frameos/scene_app.nim`,
  which has no code of its own any more) and seven objects were not named
  (`EPD_Waveform.c`, `frameos/epaper_waveforms.nim` and its generated
  table, `frameos/scene_listing.nim`, `frameos/utils/json_text.nim`,
  `system/apps.nim`, `system/builtInUi.nim`). The order was written from a
  build of #1382 (the graph interpreter's bytecode deflated) and built
  both ways: on main (cb606cfcc) 7,167 → 6,372 long calls, 3,396,592 →
  3,393,536 bytes (−3,056); on #1382 7,168 → 6,370, 3,376,384 →
  3,373,328, the same −3,056. Speed, on a CrowPanel
  Advance 7.0" (240 MHz), the old order and the new flashed one after the
  other, the median first render of a scene of nodes (`render:done`, six
  to twelve starts each): Analog clock face 2,636 → 2,597 ms, Render
  counter 1,142 → 1,166, a scene of one node 915 → 938. One faster and two
  slower, all inside the 1 to 3 % two builds of one source stand apart.
  The benchmark suite was not run on it and no second pass was tried.
- A Nim object is named by its source path (`frameos/interpreter.nim`,
  `nim/lib/system.nim`, `pkgs/flatty/flatty/binny.nim`), not by the file Nim
  writes, so the Docker image's Nim, a choosenim one and nixpkgs' ROT13 names
  read the same file.
- The centre-out order a greedy pass gives (most-called first, alternating
  sides) left 10,380 long calls in the model where the search leaves 5,239:
  the search is worth its half minute.
- Listing every object of the image, ESP-IDF's included, was 3.9 KB better
  still and is not done: an ESP-IDF archive can hold functions its linker
  fragments move to IRAM, and its objects are not ours to name.

## Alignment

The Xtensa assembler widens two-byte instructions to three so that branch
targets land on a word boundary (a taken branch to an instruction that
straddles one costs a cycle), and the linker keeps those targets aligned when
it shrinks a call, by widening something else. Two switches, measured alone
on main and together:

| | bytes | Δ |
|---|---:|---:|
| main | 3,264,288 | |
| `-mno-target-align` on everything compiled | 3,243,600 | −20,688 |
| `-Wl,--size-opt` (the linker stops preserving it) | 3,229,520 | −34,768 |
| both | 3,219,168 | −45,120 |

Both are on. `-mno-target-align` is for the image, with `-mtarget-align` back
on the files that are at -O2 because their loops are the frame rate
(`FRAMEOS_NIM_HOT_MODULES`, and `quickjs_hot.c` whole, since a flag cannot
follow six functions): what the assembler aligned there stays aligned unless
the linker shrinks a call in the same function before it. `--size-opt` is one
flag for the whole link; it is most of what the prebuilt libraries (Wi-Fi,
libc) give, which no compiler flag of ours reaches.

## On a board

The SenseCAP Indicator (480×480 RGB LCD, 8 MB), twelve scenes, the bench's
`scenes` suite, each image written to the slot the board was not running:
main; the order with `-mno-target-align` (A); A with `--size-opt` (B); and
the image of this change, everything above. A warm render is the median of
five, in ms; an animation is frames per second over ten seconds.

| scene | main | A | B | all of it |
|---|---:|---:|---:|---:|
| DVD Logo Bounce, warm | 273 | 271 | 272 | 266 |
| DVD Logo Bounce, fps | 18.9 | 19.2 | 20.9 | 21.4 |
| Slideshow with motion, warm | 347 | 338 | 336 | 340 |
| Kitchen sink, warm | 296 | 289 | 279 | 286 |
| Chart, warm | 283 | 273 | 272 | 271 |
| Pixel toys, warm | 50 | 47 | 47 | 51 |
| Pixel toys, fps | 21.1 | 22.1 | 23.6 | 20.5 |
| Color cycling, warm | 48 | 47 | 52 | 47 |
| Color cycling, fps | 19.0 | 19.1 | 20.3 | 20.3 |
| Low Poly Animals, warm | 4,702 | 4,775 | 4,784 | 4,691 |
| Home / Calculator / Form showcase, warm | 32 / 31 / 32 | 32 / 31 / 31 | 32 / 32 / 32 | 33 / 32 / 32 |

One run each, and the spread of a run shows in the rows that go both ways
(Pixel toys 20.5 to 23.6 fps, Color cycling's render 47 to 52 ms): nothing
under 5% is a finding. What holds in every image is that nothing got slower
and the scenes that draw the most got 2–4% faster (DVD Logo Bounce, Kitchen
sink, Chart; a direct call is one instruction where a long one was two and a
load, and denser code misses the instruction cache less). The switcher, the
settings, a drag, a switch storm and a restart ran clean on the last image.
Not benched: an e-paper board, where a render is a small part of a refresh.

## String literals

Nim writes a string literal into every C file that uses it as a private
constant (the text behind its capacity, and an eight-byte header where the
string is used as a value). The linker cannot merge them: they are structs in
sections of their own. In the image: 3,841 texts, 168.6 KB (the font and the
preludes' bytecode are two of them, 72 KB), of which 19.2 KB said what
another module's constant already said: "event" 14 times, "name" 13, the
empty string 89, and the message of a failed variant-field check
(`field 'fields' is not accessible for type 'JsonNodeObj' using 'kind = `)
30 times.

`tools/fold_nim_strings.py`, run by `build_nim.sh` after the inline fold:
a text more than one file holds becomes one external constant named after
its text, defined in the first of those files and declared in the rest, and
each file's own name for it is a `#define` onto that one, so nothing else in
the file changes. Headers fold the same way once their text has. 467 texts
and 403 headers; −26,720 of rodata and −1,700 of literal pools.
`test_esp32_fold_nim_strings.py` folds a small nimcache and links it before
and after.

`-fmerge-all-constants` would do a part of this in the compiler (constants of
8, 16 and 32 bytes without a pointer in them); not tried once the fold was in.

## The console

`esp_console_register_help_command` parses `help`'s two options with
argtable3 and `getopt_long`; `esp_console_cmd_register` draws argtable3 in
again for the hints no FrameOS command has. The table of commands is
`fos_console.c`'s own now, `help [command]` prints a line per command, and a
line is still split by `esp_console_split_argv` (quotes and backslashes as
before). `libconsole.a` 6,613 → 166 bytes, `getopt` 1,757 → 0.

## Measured, needs a decision

| Lever | Saves | Cost |
|---|---:|---|
| QuickJS without `Atomics` | −6,976 | the `Atomics` object is gone on the ESP32; one thread, no shared buffer to use it on. `#define CONFIG_ATOMICS` is unconditional in quickts: a guard there, or one more line in the copy `components/frameos_quickjs` already makes. |
| QuickJS without `Proxy` | −5,968 | `JS_NewContextRaw` and the intrinsics by hand; a scene that uses `Proxy` fails on the ESP32 alone |
| QuickJS without `WeakRef` / `FinalizationRegistry` | −2,176 | the same |
| (QuickJS without `String#normalize`) | (−19,872) | kept: the Unicode tables stay (2026-11-17) |

Still open from before: `--panics:on` (−149 KB) stays off the table. A
Defect must fail a node or a window, not the frame, and with the desktops
that is one scene of several.

## Rethinking the fundamentals: what each would buy

**No compiler on the device.** Three steps, each a different amount of
"final":

| Step | Saves | How it was counted |
|---|---:|---|
| The plane compiles the scene's graph and sends the program's text | −27 KB | `scene_compiler.nim` is 26,937 B in the image; its natives stay |
| ...and strips TypeScript and JSX to plain JavaScript | −7 KB | quickts' syntax, the 2026-11-10 estimate, not built |
| ...and sends bytecode: no parser in the image at all | −69,392 | built: a QuickJS whose contexts are given no `eval` (`JS_AddIntrinsicEval` left out, the linker drops the parser and the bytecode emitter). Includes the row above. |

About 96 KB for all of it. What it costs:

- **Bytecode is not checked.** `JS_ReadObject` trusts what it reads; crafted
  bytecode is memory corruption. Today the only native code a frame runs is
  the signed image: a plane, or whoever answers for a backend over plain
  HTTP on a LAN, can hand it a scene but not a way out of the interpreter.
  Bytecode from the plane moves that line to the plane. A verifier would
  give some of the bytes back and is not a small thing to get right.
- A frame with no plane installs scenes by itself, the Code editor scene
  changes a scene's files on the frame, and `eval` / `new Function` exist:
  each needs a plane to compile for it, or goes.
- Bytecode belongs to one build of quickts, so a plane needs a compiler for
  every firmware version in the field (the program's text has the same
  problem in a milder form: the natives and the kit it calls).
- What speaks for it besides flash: a deep sleeper parses its scene at every
  wake. That part can be had without the plane and without the risk: bytecode
  the device compiled itself, kept beside the scene on `/state`.

**Rewriting the runtime in C.** Nim is 1.49 MB of the image (46%): the
runtime 813 KB, pixie 372 KB, the stdlib 158 KB, the apps 65 KB, packages
26 KB, the font 58 KB. What of that is Nim's way of doing things rather than
the work itself can be counted:

| | Bytes |
|---|---:|
| Error propagation after every call that can raise a Defect (`--panics:on` is this number) | 148 KB |
| String literals: capacity words, headers and padding around about 72 KB of text | ~50 KB |
| Hooks and generics that are byte for byte another type's (the identical-code count below) | 22 KB |
| One hash-table and one seq implementation per type, after the sharing patches | ~58 KB |

A careful C version would keep the checks in some form and most of the
tables, so perhaps 150–250 KB less, for a rewrite of everything three hosts
share (the Pi, the ESP32 and the browser preview run the same Nim), or a fork
of the ESP32's half of it. Not recommended. What has paid, per byte of
effort, is the opposite direction: cold code as JavaScript bytecode in the
kit, which is about five times denser than what Nim compiles to (the program
apps: 8,650 B of Nim, 1,760 B of bytecode). The candidates by size are the
scene settings (37 KB), the scene switcher (15.6 KB) and the status screen
(12.7 KB): they are UI trees built in Nim so that they work with no
interpreter to hand, which is the thing to decide.

**Modular drivers.** Every panel is in every image so that one signed image
flashes any board and the panel is a setting. What a board never uses:

| | Bytes |
|---|---:|
| The 80 e-paper panel drivers and their table | ~62 KB |
| The LCD path in C (ST7701S, the splash, ESP-IDF's RGB panel driver) | ~21 KB |
| IT8951 (the E1003 alone) | 4.6 KB |
| Touch, codec, microphone, voice | ~14 KB |
| The SD card (FatFS, sdmmc, sdspi, the probe) | ~41 KB |

An image per board would be 70–120 KB smaller and an image per family
(e-paper, LCD) 25–65 KB, at the price of the one-image model: release assets
per family, an OTA manifest that knows the family, a reflash to change a
panel across families. Drivers loaded from `/state` keep one image but need
an ELF loader, position-independent drivers and signatures on them: not less
than 10 KB of loader for about 60 KB of drivers, and a new way to brick a
frame. The part that needs neither is below: 67 of the panel drivers carry
the same `SendCommand`, 62 the same `SendData`.

**The slot, not the image.** The limit is the 8 MB layout's two 3520 KB OTA
slots. The image compresses to 60% (xz 1,958,544 B, gzip 2,202,668): one
app slot of about 5 MB and a 2.5 MB slot for a compressed update would end
the problem, with a bootloader that unpacks, no previous version to roll back
to, and no way to move the frames already in the field (a partition table is
not changed over the air). A layout for new boards only does not lift the
limit while the old layout gets the same image.

## Bluetooth keyboards and mice: +184,848 (2026-11-29)

`main/fos_bt.c` and what came with it, S3 8 MB image, local builds against
935173339 (3,213,856 B): 3,398,704 B, 94.3% of the slot, 201 KB free. It was
+197,328 on that base before the trims below (+194,096 against 656315f84 on
2026-11-28, +191,648 against 1f37c5d6d as #898). The split below is the
2026-11-28 build's.

| What | Flash |
|---|---|
| The controller (`libbtdm_app`, `libbtbb`) | 71.4 KB |
| NimBLE (`libbt`) | 65.6 KB |
| Its strings (the pool, attributed to efuse) | 8.0 KB |
| Wi-Fi and Bluetooth coexistence | 5.9 KB |
| `fos_bt.c`, `fos_hid_report.c`, the glue | ~10 KB |
| The input state's keyboard half, the relative mouse, the JSX UI's keys, wheel and `cursor-*` | ~13 KB |
| The cursor sprite (`cursor_sprite.nim`) and the LCD overlay | 5.1 KB |
| The frame page's Bluetooth card | 6.3 KB |
| The keyboard tables (`keyboard_tables.nim`, `us` alone) | 5.2 KB |

- **The stack is trimmed already**: a central and an observer, no peripheral
  role, no GATT server, no BLE 5, errors-only logging, and a HID client of
  our own instead of IDF's `esp_hid` (which needs the HID *service*, and
  with it the peripheral role and the GATT server: 181.8 KB measured).
  Bluedroid was 314 KB.
- **The keyboard tables: −29,360.** The generator wrote one `case` branch per
  key per layout, nine layouts: `keyboard_gen.nim` was 34.3 KB of code. It
  writes packed text now (a line a key, a layout only its own keys over the
  one it inherits, a letter that is its own letter not at all), read line by
  line by `keyboard_tables.nim`, and the firmware ships `us` alone; a frame's
  own layout is a `keyboard.json` in its storage. Linux and the preview keep
  all nine.
- **The stack's own options: −9,168** (2026-11-29). Pairing's crypto (AES-CMAC,
  P-256 ECDH) through the mbedTLS the image has for TLS instead of TinyCrypt's
  copy (`CONFIG_BT_NIMBLE_CRYPTO_STACK_MBEDTLS`): −5.8 KB, `ecc.c`,
  `aes_encrypt.c`, `cmac_mode.c` gone. The controller without advertising
  (`CONFIG_BT_CTRL_BLE_ADV`: the frame never advertises; scanning and
  connecting are their own) and without the direct test mode: −2.6 KB, less
  than `llm_adv.o` + `lld_adv.o` (7.2 KB) promised, as the controller's HCI
  command table still names the advertising handlers. No HCI error names
  (`CONFIG_BT_NIMBLE_PRINT_ERR_NAME`): a few bytes. What the controller keeps
  is ROM patches in a closed library: `rw_em_show`'s printout of its memory
  map (1.5 KB with its strings) is called from inside the same object, out
  of `--wrap`'s reach. Legacy pairing stays (keyboards that know nothing
  newer), and so does Secure Connections: Just Works under SC is what keeps
  a sniffed pairing from giving away every key typed after it.
- **Tables as text again: −3,312.** The cursor's eight shapes were a byte a
  pixel ('.', 'X', 'o', 2 KB): two bits a pixel in one array now
  (`cursor_sprite.nim` `packed`). The contract's event names were a `case` of
  43 string literals (`contractEventIndex`, 1.2 KB): one text read in place
  (`generate_events_contract.py`). The Bluetooth card's paired and found rows
  are one function.
- **The next table, built (greenfield step 5.3, 2026-12-07): −5,312.** The
  firmware's settings were code per key in six places (`fos_config_init` /
  `fos_config_save`, `cmd_set`, `fos_settings_apply`, `fos_http_status_json`,
  `fos_settings_describe_changes`; and the cloud's `ws_handle_set_settings`
  and hello report beside them). Now one generated table of 74 rows
  (`settings-store.json` → `fos_settings_store_gen.h`, 28 B a row: 2,072 B,
  and 3,073 B of names) read by one loop per place in `fos_settings_table.c`
  (1.9 KB of code). Per function against greenfield-step1: `fos_config_save`
  −2,355, `fos_settings_apply` −2,133 (and −184 of strings), `cmd_set`
  −1,723 and −1,446 of strings, `fos_config_init` −1,464 and −612,
  `fos_settings_describe_changes` −1,106 and −492, `ws_handle_set_settings`
  −956 and −452, `load_defaults` −386, `add_hardware_json` −309 and −143,
  three parsers no caller needs any more −245; the table +7,583. The
  `.bin` is −5,312: about −11.0 KB of code, −1.9 KB of strings net (the
  map counts a merged string twice, in its object and in the pool it went
  to, here the −1,447 "attributed to efuse"), +7.6 KB for the table. Left: `fos_http_status_json`
  (a status document whose key order is read by the planes and the bench)
  and the frame page's apply. The row could be 24 B (an enum's names by
  index): −300 B, not done.
- Static internal RAM: +19 KB, almost all of it controller code that runs
  from IRAM and is there whether Bluetooth is on or not. The controller's own
  `.data` / `.bss` is 1.1 KB (`_bt_*` / `_bt_controller_*` symbols), all that
  `esp_bt_controller_mem_release` would give back, and releasing it would
  make turning Bluetooth on a restart: it stays reserved, and the switch
  works live. What the stack takes while on is heap, given back when it is
  turned off.

## Counted, not built

- **Identical code.** `ld.bfd` folds none. Hashing every function that
  survives into the image (its bytes and what its relocations name): 294
  groups, 36,089 B to win: 22.4 KB in Nim (`=destroy` / `=wasMoved` /
  `=trace` hooks of types that happen to have the same shape, `[]` and `add`
  instantiated again per module), 10.5 KB in the panel drivers, 1.3 KB in
  `main`. For the Nim ones the route is `objcopy`: every copy renamed to one
  name and weakened, and the linker's garbage collection drops the rest. The
  drivers' copies are `static`, so theirs is a change to the vendored files
  or a fold like the inline one.
- **Calls into ROM and IRAM.** About 15,000 of them, 8,100 from FrameOS's own
  code, six bytes each for ever. A veneer in flash (`l32r a9, target; jx a9`: `a9`
  is free between a `CALL8` and the callee's `ENTRY`, ten bytes a target)
  within reach of the callers would make each a `CALL8`: up to 23 KB, less
  what the veneers cost and the hot modules left alone. The plain-C half of
  it is `memcpy` and `memset` in the generated Nim (1,758 calls, 5 KB).
- **newlib.** `tzset` parses `TZ` with `siscanf`, which is the only thing
  keeping the scanf engine (8,270 B); a TZ parser of our own would be about
  1 KB. `_svfprintf_r`, `_dtoa_r` and the bignum behind them are 19.9 KB for
  formatting, where QuickJS's `dtoa.c` already prints doubles; `strtod` is
  5.6 KB beside `js_atod`; `strerror`'s table 3.1 KB.

## A scene set as big as `/state`: +6,672, and what came back

A set bounded by the partition, not by a 512 KB constant (#891: scenes
written to slot files as they arrive and the index switched once, 128
scenes in 256 slots, one listing of the directory for a lookup a slot, a
collector that walks the partition once) took the 8 MB S3 image from
3,163,408 to 3,170,080. By object, before the linker:

| object | bytes | what |
|---|---:|---|
| `fos_scene_store.c` | +3,631 | the staging (`stage_begin` / `_write` / `_end` / `_open` / `_drop`, 1.9 KB), `make_entry` and `pick_slot` out of line now that two callers have them, the listing, a set written at once |
| `fos_scenes.c` | +3,444 | the fetch's three ways to read an answer and their retry (1.6 KB), the sink (0.6 KB), the commit in the take |
| `fos_scene_meta.c` | +1,029 | new: the index's fields read off a scene's bytes |
| `fos_spiffs_gc.c` | +252 | the one-walk eraser |
| `fos_scene_pieces.c`, `fos_backend_http.c` | +309 | scenes to a sink, an answer skipped by its ETag |

What came back without taking any of it away, a commit each:

| cut | image |
|---|---:|
| `scenes:toStore` is a `log_scene_event` line; no timer around every open, write and close of the sink | −576 |
| the commit of a staged set shares the patch's tail in the take; the staging's counters are the host test's | −176 |
| the fetch names a refusal in the store's words (`fos_scene_store_err_str`), no `ESP_LOGE` beside the event line, `/state` asked once | −256 |
| the store's three slot bitmaps set by one `slot_is(slot, what)` | −128 |
| one `big_alloc`, one staging check, "stored already" by the hash alone | −96 |
| one hand-off to the store task for a split and a sweep, one block for a set's scene starts | −84 of its own code |
| the scene reader tells `"settings"` and its commas off the text it kept | −80 |
| one call into the pieces reader from the HTTP body | −48 |

Together 3,170,080 → 3,168,784 (−1,296). Then the link order, written
again from that build (`link_order.py optimize`: the new object had no line,
and the file was 485 long calls staler than when it was written, 7,760 of
77,620 against 7,275): 7,394 left long and 3,168,784 → 3,167,232 (−1,552).
The change stands at +3,824 over main, and main gets the order's part of
that for nothing the next time the file is written from its own build.

The tool wants numpy, and `uv run --with numpy` picks an interpreter whose
numpy cannot load `libstdc++` on the dev box (the tool says so and runs a
quarter of an hour in plain Python): `uv run --python /usr/bin/python3
--with numpy python3 embedded/esp32/tools/link_order.py optimize ...` is
half a minute.

- **A cut's image number is its own bytes give or take 150.** The hand-off
  helper took 84 bytes out of `fos_scenes.c` in the linked image
  (`firmware-size.json`'s `files`) and the image grew 64: the functions
  behind it moved, and calls to them from other objects went long. Read a
  small cut off the object (`readelf -S`, a section a function) or the
  per-file number, and the image at the end.
- **A diagnostic line with its own format is 400 bytes.** A JSON line of
  nine fields, its `snprintf`, and a pair of `esp_timer_get_time()` calls
  around three call sites. Through the helper every scene line uses it is 100.
- Not done: the store's "a kept scene must still be that scene" check at
  commit (the hash of each scene found stored, kept until the index
  switches). Ending the staging on any other change would do without it,
  about 150 bytes, and changes what a tested guard does.
- Not done: the put path through the staging (one way to write a scene to
  a new slot). A put is parsed whole before it is stored; a staged scene is
  read for its index fields only.
- Not done: the tables in PSRAM as statics (`EXT_RAM_BSS_ATTR`) for the
  `fos_big_malloc`-else-`malloc` blocks: `CONFIG_SPIRAM_ALLOW_BSS_SEG_EXTERNAL_MEMORY`
  is off, and a board without PSRAM would hold 17 KB of slot rows in DRAM.
- Counted, not built: the combined scenes file. A producer's whole payload
  (the cloud, HTTP, USB) is still written as one file and split by the
  store task, beside a per-scene store that takes a set as changes or as it
  arrives: `split_puts_locked`, `ensure_split_locked`, `store_split_stored`,
  the split's no-room record and `fos_scene_store_write_set` are 1.3 KB by
  name, with more inside `fos_scenes_set_json_from`, `store_backend_payload`
  and the apply's whole-file load. A frame in the field may hold a combined
  file, so the reader stays whatever the writers do.

## Fonts on the card read in place: −32,704, and emoji +3.3 KB back

Every font on the SD card is read where it lies (pixie's
`fontformats/filefont.nim`, docs/esp32-fonts.md) instead of one at a time
parsed whole, so nothing on an ESP32 calls pixie's OpenType parser any more
and it leaves the image: 3,207,904 → 3,175,200 on the S3 (EPD_7in5_V2,
against main at f257c8244 built the same way, 2026-11-20). Colour emoji from
the card's CBDT font came after, about +3.3 KB by symbol (CBLC searched in
place 1.4 KB, the colour glyph cache and its draw 1.4 KB, the fallback
0.4 KB; pixie's PNG decoder and image draw were in the image): the branch
then stood at 3,209,584 → 3,181,504 against main at 9afaa9ac8 (−28,080). By
symbol (`nm -S`, before the linker's alignment), the fonts:

| | bytes | what |
|---|---:|---|
| `opentype.nim` | −35,365 | the whole parse: CFF charstrings, cmap, hmtx, name, OS/2, GPOS pair tables built in RAM, COLR/CPAL, CBLC/CBDT, sbix |
| its constants | −6,354 | CFF's standard strings (4 KB) and the parse's literals |
| `filefont.nim` | +7,648 | the open 1.4 KB, its own `parseCompositeGlyph` 1.0 KB, kerning and the subtable index 1.7 KB, the page cache and its three tables 1.4 KB |
| `utils/font.nim` | +2,197 | the family resolver and the folder's listing, on the ESP32 now, and `fileTypeface` |
| `fonts.nim` | +496 | a `file` branch in each accessor |

The first cut was 2.6 KB bigger: the faces by name in an `OrderedTable` and
the refused names in a `Table` (a list each now: there are few, and each
table instance is about a kilobyte), the table tags computed at every
comparison (compile-time constants now).

- Not done: `parseCompositeGlyph` is generic, an instance per font kind
  (on the ESP32 now the indexed font's and this one, opentype's gone): one
  over a "read this glyph" proc would save about 1 KB.

## Emoji in JSX and SVG text, and the bus lent: +1,920

Against main at 78332f32c built the same way (2026-11-21): 3,191,664 →
3,193,584. By symbol: the JSX layer's emoji `<image>` (`emitColorGlyph`,
0.5 KB, and 0.2 KB in `emitText` / `emitGlyphs`), the SVG reader's
(`addColorGlyphs` 0.7 KB, 0.1 KB in `parseSvgText`), the colour glyph cache
taking a whole-parsed face's bitmap too (+0.1 KB net) and `colorGlyphImage`
(0.1 KB); the shared bus lent during the panel's waits, 0.15 KB
(`DEV_Delay_ms`, `DEV_Digital_Write`).

## What the dependencies still carried: −47,232 (2026-11-21)

Against main at 2032552e5 built the same way (`ci_build_image.sh`,
`EPD_7in5_V2`, 8 MB layout): **3,214,144 → 3,166,912 bytes**, the OTA slot
89.2% → 87.9% full. The way in: host `readelf -rW` reads the xtensa objects
of the build's nimcache, each `.rela.text.<fn>` lists what `<fn>` calls, and
with the map's sizes that is a call graph: cut the edges of a branch that
cannot run on a frame and see what nothing reaches any more. By module, from
the two maps:

| Cut | Saves | How |
|---|---:|---|
| The rest of pixie's OpenType reader | ≈ −14,100 | #943 took `parseOpenType` out, but `fonts.nim` asked every typeface for its `opentype` in fifteen accessors, which kept the CFF charstring parse, the sbix/CBDT/COLR glyph paths, `glyphBox`, kerning and an instance of `parseCompositeGlyph` (opentype −13,343 with the fold below, fonts −1,659). `-d:pixieNoOpenType` takes the field and its branches out; `readTypeface` / `parseTtf` do not exist on the ESP32 now, and a Context opens its font file in place. |
| `fillPath` / `strokePath` made for `string` | −8,697 | `SomePath = Path \| string`, and the SVG reader handed its late path data (`lateData`, solid paint only) straight in: a second `fillPath` (3.8 KB), `strokePath` (4.0 KB), `fillGradientBox` (1.7 KB). `fillPathText` / `strokePathText` draw one colour from the commands' flattening (anything else through a Path), and the stroke's batch loop is one non-generic `strokeSolidShapes`. |
| One inflater | −5,315 | zippy's inflate, gzip, adler32 and their helpers (−5,992) beside pixie's `inflatestream`: PNG's interlaced decode, the built-in face's blocks and the time zone aliases go through `uncompressZlib` / `uncompressDeflate` (+677). An output of known size under the window is inflated in a buffer its own size, so a font block is no 64 KB allocation; the IDAT chunks are read where they lie, not joined first. zippy's `crc32` stays (PNG). |
| Strings hashed with murmur (`-d:nimStringHash2`) | −3,220 | `hash(string)` inlined FarmHash, 64-bit arithmetic on a 32-bit core. No string hash leaves the runtime; a string-keyed `Table` iterates in another order. Part of the tables' −2,413 below is this too. |
| chrono's time zones without `json.to` | −3,282 | `loadTzData`'s `to(seq[TimeZone])` / `to(seq[DstChange])` was the only user of std/json's typed reader (json −4,086, chrono −397); `tz.nim` reads the two shapes itself (+1,201). |
| QOI (`-d:pixieNoQoi`) | −2,542 | as PPM: no web fetch, scene asset or upload produces one. The extension lists follow: `localImage` and the Files scene leave QOI and PPM out on an ESP32, the SPA's path picker too (`utils/pathExtensions.ts`), and WebP, which every runtime decodes, is on the lists now. |
| `parsePngStructure` once | −1,903 | the contiguous parser is the segmented one over one segment (4,098 → 2,195 by symbol). |
| std/uri for one host | −2,106 | `embeddedSizedRemoteImageUrl` cut the Unsplash URL at `?` and `#` with `parseUri` and `$` (uri −2,314, parseutils −521, image +729). |
| `parseCompositeGlyph` once | ≈ −900 | the generic is a reader proc and one non-generic body (`parseCompositeGlyphWith`), for the indexed face and the card's fonts (3,082 → 1,148 by symbol, opentype's copy included). |

The rest is what went with them: table and seq instances, hooks, strings
(tables −2,413, system −1,347, about −1.5 KB scattered). Behaviour is
unchanged except where the table says (a QOI on an ESP32, a Table's order).

Looked at and kept: blend modes (a field of render/image and render/svg),
chrono's `format` / `parseTs` (the JS chrono bindings), `zip_entry` (the JS
assets API), GIF and BMP (decision 2026-11-21). std/xml (`parsexml`,
`xmlparser`, `xmltree`, `strtabs`, about 10 KB) was kept here for its two
users; both went on 2026-12-07 ("std/xml leaves" below).

## The web, slimmed by the runtime: +15,520 (2026-11-24)

What it took for the Browser sample to open Wikipedia in a few seconds on
an 8 MB board, where it took ten to read it and the page before left it no
memory (`docs/esp32-memory.md`, `docs/html-slim.md`). Against main built at
the same paths (3,111,664 → 3,127,184):

| | bytes |
|---|---:|
| `utils/html_slim.nim`: a page's markup made small as it comes | +4,141 |
| a response in pieces (`fetch`'s `onChunk`, its `slim` lists): `js_async.nim`, the prelude's bytecode (+1,226 for 2 KB of JavaScript), `js_io.nim`, `piece_text.nim` (a character two pieces share, Windows-1252) | +5,802 |
| the glue and mbedTLS: the streamed open with its head and final URL, gzip through the ROM's tinfl, a TLS session resumed (`fos_tls_sessions.h`, +1,440 of it) | +3,289 |
| `fos_js_io.c`: the stream's read loop, its pieces and their back-pressure | +889 |
| pixie: a scrolled viewport as one box of damage | +705 |
| what moved around them | +694 |

A last pass took 1,136 off: the slimmer set up in place and a list at a
time (no move hook for its kilobyte, no four lists written out; −439),
whether a body is HTML read with one lowercase and one search instead of
splitting the head into lines and trying ten marks (−524 with its strings),
and 45 calls fewer left long.
A link order searched eight times longer (2,000,000 steps, three seeds)
measured worse in the build than the one made from the build before it (70
more long calls, +176 bytes) although its model counted 124 fewer: the
model's count is not the image's, so build and measure an order before
keeping it. What is left is features, each with its number: the slimmer
(without it reading a page in JavaScript is five times slower), TLS
resumption (a site's second page 1 to 2 s slower without), pixie's scrolled
box (a scrolled frame up to 390 ms without), the Windows-1252 reading
(`piece_text`, an old Latin-1 page in U+FFFD without).

**Built first, and taken out: the page read whole in the runtime, 26,044
bytes** (28.5 KB with the colours a page's markup states). `html_digest.nim`
turned HTML into a record a block (a paragraph, a link, a form's field, what
is navigation), so the app's JavaScript only pushed lines into arrays: 0.03
to 0.4 s a page. The rules were the size (`open`, a start tag, 4.2 KB; the
entities and element names 1.5 KB) and nothing was left to squeeze but
features. The slimmer is a sixth of it and knows no rule about pages: it
drops what the app did not list and writes the rest one way, and the same
rules, now the app's JavaScript, read that in 0.2 to 1.1 s on an e-paper
board and twice that beside an RGB LCD's refresh. One second of a page for
22 KB of every image was the owner's call. What makes the slimmer worth its
4 KB: the same reader on markup as sent took 5.5 s for GitHub's front page
and ten for a Wikipedia article.

Measured and left out: `CONFIG_MBEDTLS_ECP_FIXED_POINT_OPTIM` takes 10 to
25 % off a full ECDSA handshake (Hacker News 3.0 → 2.7 s, Wikipedia 2.1 →
1.6 s to the first byte) for +10,800 bytes; a resumed session is 0.2 to 1.1 s
for 1,440, and that is what a second page of a site gets.

## std/xml leaves: −10,320 (2026-12-07)

std/xml had two users on a frame: the Nim `data/xmlToJson` app and pixie's
SVG reader, which read markup an app writes with a fast parser of its own and
anything else (text, entities, CDATA, a declaration, an error to report)
through std/xmlparser. Both went in one change, measured against
greenfield-step1 built at the same paths (3,459,488 → 3,449,168):

| | bytes |
|---|---:|
| std/xml: `parsexml` 5,414, `xmlparser` 2,573, `strtabs` 1,212, `xmltree` 936, `hashes` and `lexbase` 261 | −10,396 |
| `data/xmlToJson` and its loader, retired to `repo/apps/json/xmlToJson` (docs/retired-apps.md) | −2,664 |
| pixie's `parseSvgNodes`: one reader of all of XML, in place of the fast parser and the way to std | +1,806 |
| what moved around them (identical-code folding's representatives, `sceneSettings` +1,518 of it) | +934 |

The reader is std/parsexml's tokenizer and std/xmlparser's tree builder
ported to read the markup in place: a token's text is cut out of it a run at
a time, where std adds it a character at a time. It reads what std reads,
node for node, and fails where std fails with std's first error at the same
line and column (`pixie/tests/test_svg_xml.nim` compares the two on pixie's
SVG corpus and 30,000 fuzzed documents; 330,000 were compared while it was
written). It is faster than both of the old paths on the host: Ghostscript's
tiger 238 → 141 µs (it went the fast way), 2,000 rectangles an app wrote
1,020 → 930 µs, 300 lines of `<text>` with entities 600 → 250 µs (it went
through std). The XML to JSON app is the same tokenizer in TypeScript
(60,000 fuzzed documents compared with the Nim app's output, errors and
their positions included); its error text says `line 1, column 6:` where
std said `unknown_xml_doc(1, 6) Error:`.

## One scene host, a Pi's too: 0 (2026-12-30)

Greenfield step 5.1. A Pi's runner holds the `SingleSceneHost` an ESP32 and
the preview hold (docs/scene-layouts.md "One host"), and the module took what
a Pi asks of it: four callbacks and five procs. The ESP32-S3 image is
3,261,232 bytes before and after (main 3bd850bf4). A Pi's fields and branches
are under `when not defined(frameosEmbedded)`, and no ESP32 code calls its
procs, so Nim writes no C for them. The one lookup the hosts share (how a
scene id runs, `definition`) is a template that is the ESP32's two calls and
nothing else when compiled for it. Written first as an inline proc with a
branch for the Pi's registry, it was 12 bytes in three functions
(`ensureScene`, `windowScene`, `takeWindow`), 16 in the image.

## The scene switcher as a system app: −3,120 (2026-12-04)

The switcher left Nim for a JSX app in the system runtime (docs/system-apps.md),
shipped as deflated QuickJS bytecode. The first of four steps; the 80 KB the
Nim UIs cost go as the scene settings and the status screen follow. Against
main built at the same paths (3,419,472 → 3,416,352):

| | bytes |
|---|---:|
| `system/sceneSwitcher/scene.nim`, gone | −21,102 |
| `system/apps.nim`: the app's bytecode (37.9 KB of TSX → 19.0 KB → 10.0 KB deflated) and the scene's JSON | +11,870 |
| `system/builtInUi.nim`: what the switcher and the settings shared, kept for the settings | +2,473 |
| `frameos/js_runtime` (the system context, a module read from bytecode, `app.frame`'s new keys) | +1,463 |
| `frameos/scene_listing.nim`: the host's scene list, out of the switcher | +900 |
| `fos_qjs_glue.c`: the arena and its spill-over | +797 |
| `frameos/interpreter.nim` (a system app's own keys, its away, its layout) | +584 |
| QuickJS: reading a module, not only a script, from bytecode | +551 |
| what moved around them | −656 |

The bytecode deflates to 0.53 and is inflated by the ROM's tinfl at the
scene's first run; as source it would have been 37.9 KB in the image and a
parse on the board. The arena is 256 KB of PSRAM reserved at boot
(`FOS_SYSTEM_HEAP_BYTES`), which is RAM, not flash: an E1002 with its own
four scenes leaves 35 KB of it free with the list open, and 256 scenes spill
141 KB past it while the list shows.

## The settings and the status screen as system apps, the event rules in C: −70,096 (2026-12-17)

Four changes in one pull request: the scene settings with the frame page,
and an ESP32's status screen with its setup hotspot's screen, left Nim for
JSX apps in the system runtime (docs/system-apps.md), which is the rest of
the 80 KB the section above says the Nim UIs cost; and the rules of two
modules went to C, one file each for every host (docs/greenfield.md step
5.5, "The third" and "The fourth"). Each was built by itself against main
at a8dcb27de (3,375,216 B), then together:

| | image | against main |
|---|---:|---:|
| The scene settings and the frame page as a system app | 3,335,072 | −40,144 |
| The status screen and the hotspot's screen as a system app | 3,360,160 | −15,056 |
| The dispatcher's rules in C (`dispatch/fos_dispatch.c`) | 3,369,024 | −6,192 |
| What an event does to a UI in C (`ui/fos_ui_events.c`) | 3,369,072 | −6,144 |
| The four together | 3,307,328 | −67,888 |
| with the link order written again | 3,304,784 | −70,432 |
| with a status screen that did not draw failing its render | 3,305,168 | −70,048 |

Main then gained the lock that sleeps (#1385, +5,936: 3,381,152), whose new
dispatcher rules went into the C at the merge. Against that main the pull
request was 3,310,896, and is **3,381,152 → 3,311,056, −70,096**, 91.9 % of
the slot, with a button's own box in the press map of a scene that hears
every press (+160, below). By object:

| | bytes |
|---|---:|
| `system/sceneSettings/scene.nim`, gone | −62,233 |
| `system/apps.nim`: the two apps' bytecode (settings 42.0 KB → 21.3 KB deflated, status screen 10.7 → 5.7) and their scenes' JSON | +28,835 |
| `ui/events.nim`: what is left reads and makes JSON | −19,786 |
| `ui/fos_ui_events.c` | +13,463 |
| `utils/status_screen.nim`, out of the ESP32 image (a Pi keeps it) | −15,729 |
| `event_loop.nim` | −7,828 |
| `dispatch/fos_dispatch.c` | +1,782 |
| `frame_page.nim`: what the settings ask of the runtime besides the host's facts | +5,161 |
| `embedded_scene.nim`: the two drawings, now one call of the app | −4,832 |
| `epaper_waveforms_gen.nim`: the table is the app's (`generate_epaper_waveforms.py` writes it into app.tsx) | −2,830 |
| `system/builtInUi.nim`: what the Nim settings used of it | −1,984 |
| std `tables`, `deques`, `algorithm`, `system`: instances nothing else used | −2,933 |
| `ui/layout.nim`, `utils/asset_colors.nim`, `utils/image.nim`, pixie's PNG and inflate: the same | −2,527 |
| `interpreter.nim`, `app_runtime.nim`, `single_scene_host.nim`, `embedded_main.nim` | +1,676 |
| every other object | −331 |

The link order's own −2,544 (5,809 calls left long → 5,400, written from
the build of the four together) is in those rows: a call that got short is
three bytes off the object it is in.

The two apps' bytecode is 27.0 KB of the image for 78 KB of Nim; the first
estimate for all three screens (greenfield step 3, "−15 to −45 KB") was the
low end of what they gave, −58 KB with the switcher. The C is smaller than
its Nim by a fifth to a third where the Nim was rules, and not at all where
it read JSON, as the two pilots before it said.

The 160 bytes are what the port had lost and a board showed
(docs/realtime-rendering.md "A press shows at once"): the settings hear
every press, to know somebody is there, so a board's press map said one
rectangle for the whole of them and the touch task had no button to shade
under the finger, where the Nim form's map had each. On the CrowPanel
Advance 7.0" the console's `touch tap` says when a press was lit: at the
touch on main for a select, Save, Render again, a row of the frame page and
Back; never, seven taps of seven, on this pull request's first image; at the
touch again with the elements in the map.

What it costs in PSRAM and time is in docs/system-apps.md "What it costs":
the settings fill the 256 KB arena and reach 47 to 57 KB past it while they
show, and a form opens about 0.1 s later than the Nim one did on the E1002.

## Sound on the codec boards: +64,368 (2026-12-19)

MP3 and WAV through a codec's speaker and recording on every microphone
(docs/audio.md "ESP32"), against the same tree without them (frame-sound at
a737097e7, both built here with `ci_build_image.sh`): 3,261,120 to 3,325,488
bytes, 92.3% of the slot.

| What | Bytes |
| --- | ---: |
| minimp3 (`components/minimp3`, CC0, -Os) | 19,105 |
| the player (`fos_audio_player.c`) | 8,864 |
| the Nim bridge (`frameos/sound_embedded.nim`) | 8,413 |
| the mixer core (`audio/fos_mix.c`) | 5,411 |
| the stream reader (ICY, playlists: `fos_audio_stream.c`) | 4,354 |
| libm: `powf`, `expf`, `logf`, `log10f` | 3,435 |
| string literals | 2,641 |
| the recorder (`fos_record.c`) | 2,415 |
| ID3, the WAV reader and writer, the connection, PCM, the ring | 5,282 |
| `fos_codec.c`'s stream, the console, the report, the rest | about 4,400 |

Two found on the way: newlib's `strftime` for a recording's name brought
newlib's own formatter with it (13,889 bytes: `sniprintf`, `svfiprintf`),
so the name is written with the wrapped `snprintf`; and the bridge's
answers built as a JsonNode tree only to become text were 12.2 KB, written
as text from the C's values 8.4 KB. Not done: `link_order.txt` has none of
the new objects (539 more long calls, about 1.6 KB at 3 bytes each: run
`tools/link_order.py optimize` before the release), and PV AAC (about 98 KB
with SBR and PS): the owner said no (2026-12-19), MP3 only.

Then the frame page's Sounds section (each source's bar, mute and Stop, the
microphone's switch and gain), a sound's stop time and the recording mark on
the panel, with frame-sound's later commits merged: 3,331,920, +6,240. Of
it the frame page's settings 997, the player 752, the mark's drawing 726
(`fos_panel_draw.c`), the recorder's source 367, the overlay 363, the
runtime's splice of the sources 211, and the system apps' bytecode 1,472
(the settings app's Sounds section, frame-sound's).

Then a recording's cap of half the free flash (+128), and the mark for the
voice chat's listening as for a recording, put on and taken off the glass by
one rule (`fos_record_mark_step`: the last image again with or without it on
an LCD or a partial e-paper, a render to take it off a glass that refreshes
whole): 3,332,720, +800 in all, 92.5% of the slot (271,760 bytes free).

Then the sound made smaller, against the same tree with #1424 merged
(3,334,688): 3,327,920, −6,768, 92.3% of the slot.

| What | Bytes |
| --- | ---: |
| minimp3: Layer III alone and `-fno-inline-functions-called-once` (its object alone: −1,470 and −2,057) | −3,423 |
| the mixer's `powf`, `expf`, `logf`, `log10f` and their kernels (3,085 of code, the rest their literal pools) | −3,439 |
| the mixer's own code for it (`fos_mix.c`) | +94 |

- **minimp3 is the smallest MP3 decoder there is to take.** Helix (fixed
  point, ESP8266Audio's) and libmad are bigger, and their licences are
  RealNetworks' and the GPL; PDMP3 is smaller but computes in doubles, which
  the S3 does in software; Espressif's codecs are a closed binary; dr_mp3 is
  minimp3; the ROM has none. What it can lose is what it was built with:
  in the image 19,109 bytes, now 15,686.
- **Layer III alone.** Not one of Radio Browser's 69,686 stations sends MP1
  or MP2 (its codec counts, 2026-12-19), and the docs said Layer III already.
  The player refuses such a stream at its first frame, by the layer the
  header gives (`an MP2 stream: this frame plays MP3 and WAV`), and a `.mp2`
  is not taken for an MP3 by its name.
- **Not inlining what is called once** is no slower: under QEMU (the
  instructions counted, `rsr.ccount` × 25 with `-icount shift=0`) 1.5 s of
  128 kbps stereo decodes to the same samples, bit for bit, in 27.36 million
  instructions against 28.01 with both changes, 2.4% fewer. Inlined, the one
  function that decodes a frame was 8.5 KB; GCC copied its helpers into it
  and spilled more around them.
- **The mixer's float libm was a second copy**: QuickJS links libm's double
  `pow`, `exp`, `log` and `log10` for `Math`, and nothing but `fos_mix.c`
  wanted the float ones. A gain from decibels (an equalizer band, the
  preamp, the microphone's gain) is set, not run per sample, so it is the
  double `pow`. A visualizer's bars run at every picture: their edges are
  one ratio multiplied along, and a bar's decibels a log10 from the float's
  exponent and a quadratic on its mantissa, 0.03 dB at worst. 32 bars are
  1,675 instructions under QEMU where `expf` and `log10f` were 16,300 (the
  doubles would have been 67,100).


## The sound, audited: −2,864 (2026-12-20)

What sound costs the S3 image in all, the six pull requests that brought it
(#1424, #1434, #1439, #1431, #1432, #1447) built at both ends here
(cff114e91 and 9648cf666, nothing else merged between): 3,258,464 to
3,329,104, **+70,640**. By object (each object's strings counted before the
linker merges them, so the parts come to 74,698):

| What | Bytes |
| --- | ---: |
| minimp3 | 15,686 |
| the player, its readers and parsers (`fos_audio_player`, `_stream`, `_net`, `_pcm`, `_ring`, `fos_id3`, `fos_wav_read`) | 20,175 |
| the Nim bridge (`sound_embedded.nim`) | 9,188 |
| the mixer core (`fos_mix.c`) | 5,617 |
| the recorder (`fos_record.c`, `fos_wav.c`) | 4,263 |
| strings merged across objects (the pool) | 3,571 |
| the runtime's side (`app_runtime.nim`: `jsVideo`'s sound calls, `app.frame.sound`, Mixtape's `pixelated`) | 2,592 |
| the frame page's Sounds section (the system apps' bytecode) | 2,284 |
| the client (the sleep held, the recording mark) 1,470, the frame page's host 1,335, `fos_sound` 1,303, the codec's stream 1,131, the mark's drawing 822, the volume keys 1,369, `fos_volume` 712, the rest | 11,322 |

Against main at 4a6221fdf (3,369,328, 93.5 % of the slot), each step built:

| Step | Image | |
| --- | ---: | ---: |
| main | 3,369,328 | |
| the bridge writes its answers from tables of the structs' fields (`sound_embedded.nim` 9,176 to 7,065) | 3,367,008 | −2,320 |
| the audit's fixes (below; `fos_mp3_take` beside minimp3) | 3,367,584 | +576 |
| `jsVideo`'s five sound calls one call into the bridge, `noVideoHere`'s answers no host reached | 3,366,464 | −1,120 |

- **The bridge**: its answers were written a call a field, about 40 bytes
  each (the name as a Nim string, the call, its error check, a temporary's
  destructor). Each struct's fields are rows (a name, an offset, how it is
  written), 8 bytes each, written by one loop, as `readNums` reads options.
  The old and the new module wrote the same bytes for 20,000 sets of random
  firmware values and options. `jsVideo` took each call apart itself and
  caught what nothing raises, building a JsonNode for that answer; the
  compiler now holds `embeddedSound` to `raises: []`.
- **The fixes** (docs/audio.md "ESP32"): an MP3 decoded as its bytes come
  had lost the frames minimp3 was handed short (27 % of a stream in pieces
  of up to 2 KB, all of it in pieces of 300 bytes; a file on the card filled
  the window and hid it), the player task read NVS from its PSRAM stack (an
  abort once the frame's signals' level was saved), a resampled sound and a
  WAV with a chunk after its data never ended, a sound with `background:
  false` and a paused recording held the frame awake, a frame held awake by
  a sound rendered every second, and a sound a render started was cut by
  that pass's sleep.

Measured, not done:

- **minimp3's compile options.** Its object (code, literals and tables) is
  16,321 bytes at `-Os` with `-fno-inline-functions-called-once`; with
  `FOS_COLD_OPTIONS` 16,399, `-fno-inline-small-functions` 16,386,
  `-fno-gcse` 16,373, `-fno-tree-loop-optimize` 16,381, `-fno-ipa-cp`
  16,341, without scheduling 16,321, at `-O2` 17,750. Nothing is smaller.
  4,328 bytes of it are its Huffman table.
- **No float becomes a double** in the sound's C (`-Wdouble-promotion` over
  every file): minimp3's clip compares against constants a float holds
  exactly, which GCC folds, and the mixer's `pow` is the double on purpose.
- **The link order**: #1432 wrote it with the sound's objects in it. Since,
  other changes left 4,963 calls long; `link_order.py optimize` models 4,556
  (about −1.2 KB). It is no sound's: written again before the release.
- **What is left in the bridge** is reading a call's options
  (`embeddedAudio` 1,212 bytes, `embeddedRecord` 950): each a reader call
  with a name and three doubles. Some hundreds more as a table; not done.
- **Small things in the C**: the codecs' tables as pointer pairs (416
  bytes, packed text would save about 250), the reader's eight error exits
  (about 120), the stream's URL parser beside the network guard's (they do
  different work): not worth the churn.

## Dead ends

- **Jump tables** (`-fjump-tables -ftree-switch-conversion` on the Nim
  runtime and QuickJS; ESP-IDF turns them off for code that may run with the
  cache off, which neither does): text −8.3 KB, rodata +11.3 KB, the image
  +2,992 bytes.
- Literal pools are not the problem they look like: 79 KB of them, of which
  16 KB repeat a value another pool in reach already holds. The linker merges
  what it can.

---

# A sweep of everything before the release after 2026.11.14 (2026-11-24)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, fresh `ci_build_image.sh` builds in
`frameos-esp32-ci-local`. Main at eae3bfe32 builds at 3,211,392 bytes, the
same as its CI artifact; v2026.11.14 was 3,176,736. Six areas looked at side
by side (newlib, link-level duplicates, the C shell and ESP-IDF, the Nim
runtime, pixie with the apps and the font, QuickJS), each cut measured
against that build, then all of them together rebased on main at 0e152c3dc
(3,222,384 bytes built the same way).*

**Main at 0e152c3dc 3,222,384 → 3,094,640 bytes (−127,744, −4.0%). OTA slot
89.4% → 85.9% full, 382 KB → 510 KB free.** No behaviour change: the same
output on the panel, in the logs and on the wire, every check and assertion
still there. What changes something is in "Measured, needs a decision" with its number.

By subsystem, main at 0e152c3dc against the branch (`firmware-size.json`
of both builds; the link order written again from the branch's build: 6,740
long calls → 6,576, −688 bytes of it):

| Subsystem | Main | Branch | Δ |
|---|---:|---:|---:|
| FrameOS core (Nim) | 1,180,609 | 1,143,592 | −37,017 |
| libc / libm / newlib | 91,245 | 62,331 | −28,914 |
| Display drivers (C) | 91,391 | 76,568 | −14,823 |
| Embedded font | 74,527 | 61,135 | −13,392 |
| Nim stdlib | 131,953 | 118,619 | −13,334 |
| ESP-IDF misc | 185,408 | 179,252 | −6,156 |
| fos_* firmware shell (C) | 237,484 | 234,401 | −3,083 |
| QuickJS | 360,845 | 358,486 | −2,359 |
| FrameOS apps (Nim) | 56,271 | 54,366 | −1,905 |
| mbedTLS + certificates | 122,324 | 120,506 | −1,818 |
| String pool | 135,762 | 134,247 | −1,515 |
| Storage | 90,004 | 88,547 | −1,457 |
| the rest (Wi-Fi, lwIP, Monocypher, Nim packages) | 441,038 | 440,473 | −565 |

## What the release's +34.7 KB was

Feature code, per merge from main's CI artifacts:

| PR | Δ app bytes | What |
|---|---:|---|
| #990 Waveshare AMOLED 1.75 | +12,368 | `lcd_qspi_amoled.c` 3.6 KB, the round chrome in the built-in scenes and the UI (settings +1.6, `ui` +1.1, switcher +1.0), its touch and IMU |
| #983 Add scene drawer, installs on an unflashed ESP32 | +5,504 | switcher +1.6, settings +1.1, `fos_client` +0.7, `main` +0.5 |
| #984 + #986 the scene showing keeps its interpreters | +4,128 | |
| #987 touch clicks from the touch task | +3,792 | `fos_touch` +2.3 |
| #988 a sleeping frame shows it sleeps | +3,280 | |
| #985 the triple press | +2,592 | `input_state`, `event_loop` |
| #989 a deploy's set downloads on the link task | +624 | |
| the other 20 merges, #971's link order (−1,168) among them | +2,368 | |

## The cuts

Against eae3bfe32, alone or as one step of its area's series (full builds,
or a relink of the same objects where the cut is a link step). Together they
come to less than the sum: the
vendor `Debug()` shim and the panel helper fold reach some of the same driver
bytes, and the check pass leaves the identical-code fold a little less to do.

| Cut | Saves |
|---|---:|
| **Link level** | |
| One copy of each function the Nim archive holds more than once (`tools/fold_identical_code.py`) | −20,416 |
| The e-paper drivers' identical static helpers, once (`components/frameos_display/fold_panel_helpers.py`) | −9,808 |
| One panel-table wrapper per body; `fos_big_malloc` one copy | −736 |
| **Nim runtime** | |
| No error check after a call that cannot raise (`tools/drop_nim_dead_checks.py`) | ≈ −23,500 |
| One exit out of `jsGetAppFrame`, `planImageEdge`, `trySpillCachedImage` | ≈ −2,100 |
| One back-shift delete for every `Table` pair (`fosTableBackShift`) | −983 |
| **newlib** | |
| The `printf` family through `fos_printf.c`: no `_svfprintf_r`, `_dtoa_r` | −15,824 |
| `tzset`'s `siscanf` through `fos_sscanf.c`: no scanf engine | −7,984 |
| NVS's `new[] (std::nothrow)` without libstdc++'s exception runtime | −1,504 |
| **The C shell and ESP-IDF** | |
| No termios in the VFS, no Digital Signature peripheral in esp-tls (Kconfig) | −7,897 |
| The shell's, the display layer's and the Nim glue's calls to ROM and IRAM through veneers (`main/fos_veneers.h`) | −6,864 |
| The panel table holds the drivers' own functions, 28-byte rows | −3,506 |
| A failed assert calls `__assert_func` with no arguments, image-wide (`main/fos_assert.h`) | −2,432 |
| The vendor drivers' `Debug()`: only the busy-timeout message, which is the one acted on | −2,023 |
| The console's line states in `.bss`, not 1 KB of stored zeros | −1,047 |
| **pixie, the font** | |
| The built-in face: kerning as one class table, 7-byte glyph rows, ASCII as the other blocks' deflate dictionary | −13,392 |
| pixie's SVG presentation attributes read from one table | −2,083 |
| No `/etc/localtime` symlink lookup on the ESP32 (`readlink` always fails there) | −887 |
| WebP's lossless tables as bytes | −772 |
| chroma's color names three bytes a color | −475 |
| The status mark's SVG compacted at compile time | −325 |
| **QuickJS** | |
| `JS_ReadObject` takes only the tags the image's own bytecode holds | −1,824 |
| Its asserts through a call with no arguments (`fos_qjs_assert.h`) | −624 |

### No check after a call that cannot raise

Under `--exceptions:goto` without `--panics:on` Nim writes `if
(NIM_UNLIKELY(*nimErr_)) goto L;` after every call to a proc it does not know
to be non-raising, and it knows that for few: a lifted hook only when nothing
it calls may raise, which no type that contains itself passes. JsonNode's
`=destroy` had 2,606 call sites, 2,308 of them checked; pixie's Image's 404.
`drop_nim_dead_checks.py` (run by `build_nim.sh` before the two folds) asks
the question again over the whole nimcache: a function is clean when nothing
it reaches sets the flag (`raiseExceptionAux` is the one place that does),
makes an indirect call (closure, proc variable or field, RTTI), or calls C
outside a short allowlist (memory, string and math functions, quickjs.h's
value inlines). Four ORC primitives whose `raiseOverflow` branch cannot be
taken count as clean. A check goes when the flag cannot be set
where it stands (since 2026-12-29 followed through the whole function, "The
error flag, followed through each proc" below; before that by walking back
to the previous check). 5,621 checks in the build of that day; every bounds, overflow and range check
still runs and raises where it did. Pinned by
`test_esp32_drop_nim_dead_checks.py` (what is clean, what goes, a program
that prints the same at -O0 and -O2); 24 Nim suites built through the pass
on the host pass.

### Identical functions

`ld.bfd` has no ICF. `fold_identical_code.py` runs on `libframeos_nim.a` as it
is made (POST_BUILD) and decides on the compiled objects: same bytes, same
literal pools, same relocations, refined to a fixed point as lld does. Each
group is renamed to one name in every object (objcopy) and made weak, and
`--gc-sections` drops the rest: 201 groups, 833 functions. Only a global alone
in its section that nothing outside the archive names folds, and only when
every use is a call or a Nim type descriptor's (whose `destructor` and
`traceImpl` the runtime only calls or tests against nil): an app table, a
native, a closure keeps its own. The hot modules are passed with `--keep`.
13 Nim suites run from a folded archive on the host print what they printed.

The panel drivers' copies are `static`, so they fold in the source: the copy
step writes the vendor files with each helper that is token for token
another driver's (`SendCommand`, `SendData`, `ReadBusy` shapes…) as a
`static inline` forwarder to one definition, 264 helpers to 25, and GCC
inlines the forwarders, so the same bytes go on the bus in the same order
(`test_esp32_fold_panel_helpers.py` records every pin write, byte and wait of
three drivers before and after). The vendored files stay as they are for the
Pi.

### newlib's formatter and scanner

`fos_printf.c` formats for `snprintf`, `vsnprintf`, `sprintf`, `asprintf`,
`vasprintf` (`--wrap`; the FILE wraps were already there): integers through
QuickJS's `u64toa_radix`, doubles through `js_dtoa` with C's ties-to-even
read off the double's bits, and newlib's quirks kept (`%g` of an integer
below 1e15, `%05s`, `%p` of NULL). `fos_sscanf.c` answers `tzset`'s
`siscanf` with a copy of newlib's integer and string engine, quirks
included. The oracle was newlib itself: the toolchain's `sys.qemu.specs` and
`qemu-system-xtensa -machine esp32s3 -semihosting -kernel x.elf`, both in
`frameos-esp32-ci-local`, run a bare test program against the image's exact
newlib. 1,846,176 format/value pairs and 400,099 TZ strings (every shape
`posixTzRule` writes, J/D/M rules, `<+0330>-3:30`, broken ones) came out the
same. `test_fos_printf.c` and `test_fos_sscanf.c` run in the firmware job
against the C library, newlib's differences pinned.

### Veneers for the shell

The shell's calls to ROM (`strcmp`, `memset`…) and IRAM (`esp_log`, `free`,
`esp_timer`, FreeRTOS) were all six-byte long calls. `main/fos_veneers.h`,
forced into the shell's, the display layer's and the Nim glue's C, sends 43
functions to `l32r a9, <target>; jx a9` in flash beside them (in
`fos_printf.c`), and each call is a three-byte `CALL8`. A `CALL8` leaves a9
free until the callee's `ENTRY` and `JX` keeps `PS.CALLINC`, so the callee
runs as if called directly. Files with IRAM code (`fos_led`, `fos_mic`,
`fos_touch`) are left out (`test_esp32_veneers.py` holds every `IRAM_ATTR`
file to the list); the RGB panel's frame-done callback in
`lcd_st7701s_rgb.c` is flash code in an interrupt that is masked while the
flash is busy, so it may. A veneer costs a taken jump, about 10 ns; none of
these callers is a pixel loop.

## On a board

Main at 0e152c3dc (A) and the branch (B) flashed in turn on the same board in
one session (A B A B), the bench's benchmark suite each time (medians of the
warm renders, ms):

| | SenseCAP B | SenseCAP A | E1002 B | E1002 A |
|---|---:|---:|---:|---:|
| raster | 2163 / 2153 | 2216 / 2220 | 2318 / 2319 | 2410 / 2423 |
| image | 1552 / 1566 | 1612 / 1617 | 1845 / 1850 | 1900 / 1900 |
| JSON (cpu) | 640 / 643 | 607 / 611 | 537 / 533 | 492 / 494 |
| float (cpu) | 1199 / 1194 | 1196 / 1194 | 1107 / 1108 | 1123 / 1115 |
| int, str, base, UI | the same within 1.5% | | | |

The raster and image benchmarks are 2.5–4% faster on both boards, and the
JSON one 5% (SenseCAP) to 8.5% (E1002) slower: one binary on both boards, so
a property of this image, and nothing in the change touches QuickJS's JSON
path. It is where its functions land (the 2026-11-22 link order alone moved
the same benchmark 0.5–4.6%); worth a look with the next `link_order.py`
pass. Pixel toys and Slideshow with motion on the SenseCAP, in turn: 20.2 /
20.1 fps (B) against 16.9 / 20.1 (A), 11.6 / 11.4 against 10.1 / 11.9.
Status, reboot, builtin, input, storm and the scenes suite ran clean on the
SenseCAP; on the E1002 the full sequence (status, reboot, benchmark,
builtin, storm) passed twice on each image, and builtin alone three times
each. One earlier B run there stalled 186 s after a scene settings render
until the next console line arrived: the E1002 did the same on 2026-11-20
(a scene switcher close), before any of this, so it is the E1002's own
(worth its own look), not this change's.

## QuickJS's hot functions together

Between 2026.11.17 and main 4ca8102ad the frame bench's CPU score fell from
1228 to 1201 on the Elecrow 2.8" and from 1224 to 1196 on the watch, all of
it the JSON loop (`JSON.stringify` and `JSON.parse` of 200 rows, ten times):
512 to 558 ms, with int, float and str the same within 1 ms. Bisected on the
2.8" in turn (the CPU scene, median of five warm renders, ms):

| build | JSON |
|---|---:|
| 2026.11.17 | 512 |
| dfea80152 (before #1210) | 519 |
| #1210 (the veneer islands) | 480 |
| #1215 (link order written again) | 537 |
| #1216 | 533 |
| main 4ca8102ad | 557 / 558 / 558 / 560 / 563 |
| main, `dtoa.c`, `cutils.c` and the glue's calls direct again | 561 |
| main relinked with 12 / 16 / 1,024 / 2,048 bytes of padding before QuickJS | 559 / 548 / 534 / 544 |

No commit touched QuickJS, and the veneers are not it (direct calls again
change nothing; #1210 was the fastest build of all). A few bytes of padding
in front of QuickJS move it up to 25 ms. Each build is steady to ±5 ms over its five
renders: what moves it is where the code lands. The S3's instruction cache
is 32 KB, eight ways of 128 sets of 32-byte lines, so code 4 KB apart shares
a set. QuickJS is 330 KB of the image, and the ~100 functions the JSON loop
runs (the tokenizer, the property and atom code, the string buffers,
`js_dtoa`, the allocator) were spread over all of it: which of them evicted
which was chance, dealt again by every change anywhere before or inside it.

`quickjs_hot.txt` lists QuickJS's hot functions and `link_order.py emit
--hot` places them together, before the rest of `quickjs_hot.c.obj`
(each function's literal pool and code, and its GCC clones). The list is
`tools/quickjs_hot.py`'s: the CPU benchmark's four loops run in a QuickJS
built on the host from the same sources with gprof, and every function that
ran 500 times a pass or 0.5 % of the time, hottest first: 97 functions,
about 35 KB on the image. The interpreter's loop (`JS_CallInternal`, 28 KB)
is left where it is. Nothing is copied or aligned: the image is 240 bytes
smaller (3,409,392 -> 3,409,152, a1ddbe967; one veneer island lands inside
the group, which costs nothing).

On the 2.8", relinks of main 4ca8102ad: the group 452, the group behind the
same 12 / 16 / 1,024 bytes of padding 450 / 451 / 451. The branch against its
base, built and flashed in turn (full benchmark suite):

| 2.8", ms | base A | branch B | base A | branch B |
|---|---:|---:|---:|---:|
| JSON (cpu) | 549 | 451 | 548 | 452 |
| int / float / str (cpu) | 663 / 1113 / 360 | 664 / 1117 / 359 | 665 / 1116 / 361 | 664 / 1116 / 360 |
| raster | 1073 | 1079 | 1082 | 1074 |
| UI / image | 115 / 892 | 116 / 898 | 116 / 895 | 117 / 895 |
| animation, fps | 11.6 | 11.7 | 11.65 | 11.7 |

JSON 18 % faster, and faster than any build before it (2026.11.17: 512): the
CPU score 1206 -> 1266 on the 2.8".

The other three loops, raster, the UI, the image and the animation stay
within 1 % (the run-to-run spread). Rerun the tool when QuickJS is updated
or the benchmark's loops change, then bench the CPU scene against main.

## Measured, needs a decision

| Lever | Saves | Cost |
|---|---:|---|
| Raise sites without proc name, file and line | −12,496 (before relaxation) | `getStackTrace(e)` is empty: the `stacktrace` of the interpreter's and event loop's error lines, and JS's `nimStack`, go |
| Veneers for the Nim runtime's calls too | ≈ −6,000 (−12,768 measured for every non-hot caller, soft-float helpers included, −7,920 without them; the shell's −6,864 of that is in) | a taken jump per call: bench `asset_colors` (337 soft-float calls), `status_screen`, `ui/events`, `ui/layout`, pixie's `svg` first |
| The preludes' bytecode deflated | −9,899 | an inflate at each interpreter, program and scene context start (72 / 14 / 13 µs on x86, est. 1.5–2 ms on the S3, not measured); up to 14.6 KB held for it |
| `strtod` through QuickJS's `js_atod` | −8,688 | not correctly rounded past 38 significant digits (a number written within 1e-38 of a halfway point parses to the other neighbour); "1e", inf/nan and hex need a wrapper. Not recommended then; done on 2026-12-24 with the wrapper and a test, at −8,352 ("A failure is one call, and strtod is QuickJS's") |
| `ESP_SYSTEM_MEMPROT_FEATURE` off | ≈ −7,400 | the S3's IRAM/DRAM permission hardening, an exploit mitigation. Not recommended |
| Allocation as unable to raise (counted) | ≈ −4,000 | an OverflowDefect from a size computation seen one check later |
| `MBEDTLS_GCM_SUPPORT_NON_AES_CIPHER`, `CCM_C`, `ECDSA_DETERMINISTIC`, `KEY_EXCHANGE_RSA` off | ≈ −3,200 / −1,700 / −900 / −700 | suites a server might still pick (ARIA-GCM, CCM, static RSA); random-k ECDSA on the HTTPS server |
| `strerror` for the ~30 errnos the stacks raise | ≈ −2,000 | other errnos' log text |
| QuickJS asserts compiled out (`NDEBUG`) | −1,424 | a broken invariant runs on instead of rebooting |
| `LWIP_IP4_FRAG` / `IP6_FRAG` off | −650 | no datagram larger than the MTU (TCP unaffected) |

## Kept: QuickJS's built-ins (owner, 2026-11-24)

Measured as relinks of main with `quickjs_hot.c` patched, each alone: Atomics
−6,560, Proxy −5,280, the ES2025 Set methods −4,096, `Uint8Array`
base64/hex −3,904, Iterator helpers −3,248, dynamic `import()` −2,560,
WeakRef/FinalizationRegistry −1,504, `Math.sumPrecise` −1,440, Reflect −992,
`groupBy` −928, `RegExp.escape` −512, the SharedArrayBuffer constructor
−320; all but Proxy and Reflect together −23,792. No repo app or scene uses
them, and the owner keeps them: "they seem useful". Proxy is no longer only a
scene's either: the programs' kit (`__S`, `__C`) uses it (the app prelude's
`__frameosProxy` went in greenfield step 2.1). Do not propose these again.

## The Nim apps, by what would leave

What nothing else reaches once the app leaves the registry (call graph of
the nimcache objects); `data/localImage` is retired by #979.

| App | Bytes | A JavaScript replacement |
|---|---:|---|
| `render/text` | 17,907 (`utils/text` 12.2 KB is its alone) | hard: JSX or SVG text lays out and strokes otherwise, the pixels change |
| `render/zoomPan` | 10,400 (`utils/resample` 4.5 KB, an -O2 module) | a per-frame resample in JS is too slow |
| `render/split` | 8,468 | core layout |
| `render/image` | 4,229 | core |
| `data/downloadUrl` | 3,882 | easy (`fetchText`) |
| `render/svg` | 3,383 | easy (`frameos.svg`) |
| `data/xmlToJson` | 2,764 | retired 2026-12-07 with std/xml ("std/xml leaves", above) |
| `render/gradient` | 2,763 | easy, pixels differ |
| `data/qr` | 2,275 | kept on purpose (the access key) |
| `data/rotateImage`, `resizeImage`, `newImage`, `downloadImage`, `render/color`, `opacity` | 1,878 / 1,179 / 1,101 / 1,740 / 1,053 / 1,037 | the image apps also feed the planner's zero-copy target fusions, which a JS app would lose |

All fifteen: 64,557. The small image apps together: 10,861.

## Rethinking: what is left in the architecture

Estimated from the program apps' ratio (8,650 B of Nim became 1,760 B of
bytecode), not built:

- The scene settings (35.7 KB) and switcher (17.6 KB) as kit bytecode: −35 to
  −42 KB. They would need a QuickJS context (a realm of the shared runtime on
  an 8 MB board) and open slower the first time, and they are the way out of
  a scene that exhausted the JS heap: that is why they are Nim.
- The scene compiler as kit bytecode: −14 to −18 KB (more than the 8–12 KB
  estimated on 2026-11-14), the graph compiled at each scene start by an
  interpreter, which a deep sleeper pays at every wake.
- The status screen as bytecode: −12 to −15 KB, but it is drawn at boot and
  after failures and must not need QuickJS. Not recommended.

## Counted, not built

- The check pass with exact control flow instead of a walk back: ≤ 1,018 more
  checks, about 4 KB. Single exits for the next 20 procs with the most
  cleanup before an early return: 2–4 KB.
- system's per-type instances: `setLen` 142 / 7.1 KB, `delete` 20 / 5.9 KB
  (each builds its IndexDefect message: a shared raiser ≈ −1.8 KB, a system
  patch), `add` 120 / 5.5 KB; `options.get`'s 19 UnpackDefect sites ≈ 1 KB.
- What the fold leaves: 123 groups, 7.9 KB (GCC's local `$isra`/`$constprop`
  clones, which a rename cannot reach; the registry's `initScene` ×52, whose
  addresses the app table takes; IDF's own).
- (Built 2026-12-30, −3,520: "The boot splash, deflated" below.) The LCD
  splash's tables deflated and inflated by the ROM's tinfl: −3.2 KB net, ~6 KB of PSRAM and the decoder while it shows.
- `fos_config.c`'s load and save as a field table: −1.5 to −2 KB.
- FreeRTOS's `port_IntStack`: 3 KB of stored zeros in `.data` (IDF puts
  `DRAM_ATTR` on an uninitialised array); an IDF patch.
- The status mark's path in relative coordinates: −0.7 KB, if float32
  accumulation stays pixel-identical.
- About 3.1 KB of `__atomic_*` helpers in IRAM serve QuickJS's Atomics alone
  (kept with it).

## Looked at, not worth it

- `-Oz` (on QuickJS, on main): the same code as `-Os`. `-fmerge-all-constants`
  on QuickJS: nothing. `-mno-target-align` on `quickjs_hot.c`: −192.
- QuickJS's six -O2 functions back to -Os: −8,336, of which `JS_CallInternal`
  is 7,885; the parser, emitter and reader are -Os already.
- A nil guard before ref and seq destroys so GCC drops those of still-nil
  locals: +10,887.
- Minifying the preludes' locals: −119. Their `__frameos*` globals renamed:
  ≈ −300, but a scene can see them. Their JS source is not in the image.
- libm (31.5 KB): QuickJS's `Math` and pixie's float32 loops; nothing to fold.
- The string pool (133.9 KB, 5,254 strings): FrameOS's own 55.4 KB (the
  console's help 13.6 KB, user-facing), IDF 18.9, QuickJS 15.9, HTTP and
  WebSocket 10.6, mbedTLS 10.4, Nim's C 9.2, display 5.6, lwIP and Wi-Fi
  2.7; near-duplicates in ours under 1 KB.
- `ESP_WIFI_NVS_ENABLED` off: the code is inside the blob, nothing moves.
  ALPN off: `esp_http_client` always calls its setter. Loopback,
  `SPIFFS_USE_MTIME`, dynamic log levels, CMAC, PEM, PKCS5: in use.
- Padding between flash text sections: 21.3 KB, the 4-byte alignment that
  `CALL8` targets and `L32R` literals need.
- Time-zone data: there is none in the image (an ESP32 runs UTC until its
  zone's slice arrives); regrouping the 2.5 KB of aliases ≈ −200.

## Tools for the next pass

- **newlib as an oracle**: `xtensa-esp32s3-elf-gcc -specs=sys.qemu.specs` and
  `qemu-system-xtensa -machine esp32s3 -semihosting -kernel x.elf` run a
  bare program against the image's own newlib.
- A relink's line from `ninja -t commands` starts with `: && `: strip it
  before adding objects. Keep the archive name `libframeos_quickjs.a`, or the
  link order misses QuickJS's objects and the image grows ~6 KB.
- `drop_nim_dead_checks.py`, `fold_identical_code.py --report` and the
  map's cross-reference table answer "who calls this" without a disassembler.
- `embedded/esp32/tools/cut_reach.py --build <build> --cut <regex>` says
  what deleting the code behind a cut would save, before anyone deletes it:
  the flash sections reachable from the C shell, ESP-IDF and the libraries
  without the cut and not with it (the map's input sections, the objects'
  relocations), by object. A table of function addresses counts as reached,
  so the number is a lower bound. Measured 2026-12-04 on main 835feeb2b
  (S3 generic): the scene compiler and what only it reaches, cut at
  `compileScene`, 24,694 B; the graph's whole runtime (the compiler, the
  interpreter's graph half 18.6 KB, the fifteen Nim apps and what only they
  reach 76.6 KB, the planner 7.8 KB) 159,401 B, inside the −120 to −165 KB of
  `docs/perf-todo.md`.

---

# What came after 2026.11.15, and what came back (2026-11-28)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, fresh `ci_build_image.sh` builds in
`frameos-esp32-ci-local`. v2026.11.15 builds at 3,161,088 bytes and main at
f268860bc at 3,196,288, both the same as CI's. Per function from the two
maps' input sections; a function that nothing here touched moves ±8–60 bytes
between two builds as calls change length, so read small numbers as noise.*

**Main at f268860bc 3,196,288 → 3,191,168 bytes (−5,120).** No behaviour
change: the same maps, roles, pictures and log lines, every check kept.

## Where the +35.2 KB went

By subsystem (CI's comment): FrameOS core (Nim) +19.1 KB, the C shell
+7.2, display drivers +4.1, the string pool +2.9, Nim apps +1.6.

| Since the release (Nim) | Δ | Where |
|---|---:|---|
| The frame page's About card and brightness (#1078, #1081) | ≈ +3.9 KB | `addAbout` 955, `brightnessRow` 963, `aboutCard` 372, `addBytes` 279, `setBrightness` 227, their words ≈ 880 |
| The button standard (#1085, #1089) | ≈ +2.6 KB | `input_state` `button` +833, `tickButtons` +387, `facing` 364, `frame_keys` 387, `bound` (was `tripleWanted`) +145, `backFrom` +195 |
| A dark screen woken by a key or a swipe (#1134, #1142, #1147) | ≈ +2.1 KB | `processInput` +1,122, `keyOf` 567, `wakesFor` 374 |
| The scene list (#1115, #1117, #1149, its gear) | ≈ +1.9 KB | `tile` +873 (a name's words fitted), `reveal` +254, `choose` +201, `switcherGrid` +175 |
| render/text on a round panel, whole words, the render scale (#1097, #1131, #1088, #1144) | ≈ +2.4 KB | `roundBox` 599, `typesetIntoBounds` +445, `breaksWord` 204, `panelInches` 485, `autoRenderScale` +347 |
| A layout's picture fitted around its scenes (#1137) | ≈ +1.6 KB | `applyAutoFitAround` 626, `rectsAround` 569, render/image +260 |
| `frameos.canvas` asks for its room (#1111) | +701 | `jsCanvas` |
| The rest: a scene that fails to start, keys paging a list, … | | `buildForInput` 388, `enterBox` 432, `selectScene` +333 |

| Since the release (C) | Δ | Where |
|---|---:|---|
| The shell and the drivers | ≈ +14.3 KB | `fos_board.c` +3.0 (1.9 of it the generated maps' rule text, #1089), `lcd_qspi_amoled.c` +2.0 (the CrowPanels' round panels, brightness), the console +1.9 and touch +1.0 (the benches' `lcd`, `set`, `touch` and touch injection), `fos_buttons` +1.1 (the knob, holds), `fos_frame_settings` +0.9 (the About facts, brightness), `EPD_5in79` +0.7, `it8951` +0.6 (drawing on e-paper), `EPD_4in2` +0.45, their strings in the pool +2.9 |

Feature code, written with this doc's rules in mind: no `%*{…}` log
builders, cstring tables, classes appended in place. What was left came
from the usual places, below.

## The cuts

| Cut | Saves |
|---|---:|
| The board maps' 27 rules with what they share (`{"event":"button","match":{"label":"`, `","action":"longPress"},"emit":"`, …) as one byte each (`k_rule_words`), put back by `fos_board.c` `put_rule` / `rule_follows`; every board's map and its default check byte for byte as before | ≈ −1,600 |
| `buttonRoleForLabel` (generated): one ` LABEL=role` text read in place, not a `case` of 28 strings | −798 |
| `jsCanvas`: one way out for "no room" and a failure, `imageBytes` shared with the windows' check (`renderEmbeddedScene`) | ≈ −290 |
| The colour fit: one `fitRects` for both hooks, `autoEndPoints` left to the tests | −534 |
| The dark screen's wake: one `wake` for a key, a swipe and a touch (`setDisplay` had an unused policy argument, computed at each call), `wakesFor` with `startsWith`/`endsWith` instead of two slices, `keyOf` one lookup less | −481 |
| `panelInches`: the Linux panels' names off the ESP32, the size as one integer over a power of ten (`10in3` is 103 / 10, `Number("10.3")` in the SPA, where the digit sum could be an ulp off) | −347 |
| `bound`: one map at a time, by index (the two maps' array and `items` copied the rule list, a reference a rule, every call) | −312 |
| The scene list's name fit: the classes appended in place, not three `&` | −229 |
| `selectScene`: the host's `showing` asked once | ≈ −160 |
| `typesetIntoBounds`: the options copied once | −131 |
| `deliverInput`: next/prev heard as forward/back without an early return (every return is every live local's cleanup again) | −118 |
| `turnPage` and `enterBox` end in one `ringBox` | ≈ 0 (one copy of the code) |

## Measured, not worth it

- The link order written again from main's build: the model counted 7,657
  long calls going to 6,701; the relinked image has 7,615 (from 7,753) and
  is 80 bytes smaller. Not committed; run it again before the release.
- The brightness pill's three handler attributes in a loop: +85 (an array of
  literals and its loop cost more than three `add`s of a constant).

## The accelerometer (2026-11-28)

`tilt`, `flick`, `shake`, `orientation`, `frameos.accelerometer()` and
auto-rotate (docs/accelerometer.md), measured against main (656315f84) by
two local builds: **+7,936 app bytes**. `fos_motion.c` (the gestures,
integer milli-g, no float formatting) 2,188; `fos_imu.c` +874 (the
LSM6DS3TR-C, the task, the axis map); `fos_rotation.c` 264; the console's
`imu` / `auto_rotate` / `imu_axes` +292; the cloud's and the frame page's
`auto_rotate` +303 / +260; the Nim side (the native, `setRuntimeRotation`,
the frame page's switch, four contract events) +2.6 KB; strings +0.7 KB.
The thresholds are integers from the contract (`fos_events_gen.h`), so
nothing of the gesture rules is a float in the image.

## The screen lock (2026-11-29)

UP and DOWN held on the reTerminal Sticky (docs/buttons.md "The screen
lock"), measured against main (46e1220f4) by two local builds of the generic
S3 image: **+2,176 app bytes** for the lock and its look as first merged
here: `screenLockSvg` 912 and its `box` 249 (the fade and the tabs as an SVG
node tree), `unlocks` 140, `drawScreenLock` 130, `process` +98,
`processInput` +51, the Sticky's rule in `fos_board_keys_gen.h` ≈ 60. The
first version built the SVG as text and drew the tabs ringed and rounded:
+3,296 (`screenLockSvg` 1,797 alone, and the markup overload of
`renderSvgIntoTarget` it pulled in). The pill beside the tabs (a lock and
"Hold both to unlock", laid out by the UI layer) is **+2.3 KB** more on the
32 MB image: `drawScreenLock` +1,156 (the pill's nodes and classes),
`screenLockSvg` +500 (where the pill goes), its strings +468. A lock alone,
one more path in the SVG, would be a few hundred bytes. The words on the
home screen are the Sticky layout's JavaScript: none of the image's.

## 256 scenes (2026-11-30)

A set of 256 scenes in 512 slot files, and the scene list built only near
the screen (embedded/esp32/README.md "How big a set may be",
docs/scene-switcher.md), measured against main (c597b26f0) by two local
builds of the 32 MB image: **+304 app bytes**, and **664 bytes less
internal RAM** (`used_diram`: the store's work arrays of one change left
`.bss` for a PSRAM block). The list's pieces +366 (`system/sceneSwitcher`),
the store's kept block +86, the scene store's origins +52 (a constant), and
`grouped` moving its entries instead of copying them -156 in `system.nim`.

## The XTEINK X4 Pro (2026-12-03)

The preset (#1218): a probe for which of three controllers a batch of its
glass has, the UC8179 and UC8279 drivers, the CW2017 gauge, the GT911's
Home pad and the frontlight, measured against main (33beb5f7e) by two local
builds of the generic S3 image: **+5,856 app bytes**. The probe and the two
UltraChip drivers 2,119; `fos_gauge.c` +669; the frame page's Light and
Light color +578; strings +554; `fos_frontlight.c` 516; the panel table and
`EPD_4in26.c` +310; `fos_board.c` +211 (the 80-byte cell profile, the
rails); the rest (frame settings, keys, console, touch, config) +0.8 KB.
The first version was +16,464: its TF slot moved to a pull request of its
own (8.7 KB, below), and what took the rest down was the UltraChip command
sequences as byte tables walked by one loop where each command was a call,
with the probe's read and write as one clocking loop (−276); the gauge read
in one I2C burst and its profile checked with one read (−218); the frame
page's Light, Light color and stay-awake rows built by one function (−321);
the light's two settings read as integers (−112 in the frame settings) and
its mix as one function a string (−54); and one `fos_board_extras()` lookup
for what only that board has, where each was a function (−83). The warmth
(Light color) is 736 of the total: one level for both strings was +5,120.

## The X4 Pro's TF slot (2026-12-03)

The slot has no chip select and FreeInk found it silent in SPI mode, so it
is a 1-bit SD bus on the S3's SDMMC host (#1222), measured against #1218 by
two local builds: **+8,432 app bytes**, 7.2 KB of them ESP-IDF's host,
never linked before (`sdmmc_host.c` 5,406, `sdmmc_transaction.c` 1,188,
`vfs_fat_sdmmc.c` 302, `sdmmc_periph.c` 200, `gpio.c` +123), then
`fos_assets_sd.c` +399 and strings +532. `SDMMC_HOST_DEFAULT()` links every
callback the host has; a struct naming only those a 1-bit, 3.3 V card
without DDR is asked for is 603 bytes less of `sdmmc_host.c`. The SD bus
going through the SPI mount's own retry loop, probe and log lines
(`mount_once`), not a copy of them, is 498 less of `fos_assets_sd.c`. A
host driver of our own would be the next cut; not done.

## The Sticky's SSD2677 (2026-12-05)

The Stickies from November 2026 have an SSD2677 for glass (Seeed's
PCN20261111-001), which `EPD_3in97` asks about at boot and drives as
`EPD_3in97_SSD2677`, measured against main (12dba4287) by two local builds
of the 32 MB S3 image: **+1,504 app bytes**. The driver's object is 1,571
bytes and the stream's packing 200; the probe's clocking moved out of
`xteink_x4pro.c` into `epd_probe.c` (665), which both boards share, so the
Sticky's probe is its 0x70 read alone. Its init is one byte table walked by
one loop, as the X4 Pro's UltraChip drivers are; the bus at 10 MHz was +32.

---

# Back under 90 %? Bluetooth's +157 KB, and everything else (2026-12-02)

*`esp32-s3`, 8 MB layout, `EPD_7in5_V2`, fresh `ci_build_image.sh` builds in
`frameos-esp32-ci-local`. Main at 5d8249556 builds at **3,401,008 bytes,
94.4 % of the 3520K slot**; the line the owner keeps is 90 %, 3,244,032
bytes: **156,976 over**, almost exactly what Bluetooth added (147,664
after #1210 and the day's other merges). The 16 and
32 MB images (4032K slots) are at 82 % and not the problem. Four areas were
looked at side by side (ESP-IDF and the vendor libraries, the C shell and
the drivers, the Nim runtime, rodata compressed into PSRAM) plus the Nim
checks one kind at a time.*

## The Waveshare ESP32-S3-RLCD-4.2 (2026-12-05)

The preset: its ST7305 reflective LCD drawn as a 1-bit panel through the
shared EPD SPI module (`rlcd_st7305.c`), and a row in the board tables and
the console's `set hardware`. The driver alone, compiled at -Os with
`xtensa-esp32s3-elf-gcc` 14.2: 533 bytes of code, 144 of literals and 113 of
command tables (790). Its bring-up and window are byte tables walked by one
loop, as the UltraChip drivers' are, and the picture goes out converted 300
bytes at a time from the stack, so it holds no buffer of its own. Its codec,
clock, bus and TF slot are rows in `fos_board.c`'s tables and its keys a row
in the generated maps: no new code. That it is fast, an LCD, is
`fos_display_fast` (a name compare) and one more flag the runtime reads at
init (`boardPanelFast`). The whole change on the S3 image, against
v2026.12.0 (#1244's firmware-size comment): +1,104 bytes, of which the
display drivers +700, the string pool +234, the firmware shell +90 and the
Nim core +87; the S31 image +1,024.

## The USB disk (2026-12-06)

The `USB_DISK` panel (docs/usb-disk.md): the S3 as a USB stick for a display
that shows one, on TinyUSB's mass storage device (`espressif/tinyusb` 0.18,
the S3's alone: `components/frameos_display/idf_component.yml`). Measured by
`esp_idf_size --files` on a local 8 MB S3 build: TinyUSB's device stack
10,857 bytes of code and 48 of rodata (`usbd.c` 3,227, `dcd_dwc2.c` 3,182,
`msc_device.c` 2,152, `tusb_fifo.c` 1,013 and the rest), the volume
(`usb_disk_volume.c`, a FAT16 stick computed sector by sector, nothing of it
kept) 3,169, the panel (`usb_disk_panel.c`) 2,428: about 16.5 KB, and the
settings, console keys and the thin client's PNG pull in `fos_client.c` a few
hundred bytes more. Internal RAM: 2.8 KB of TinyUSB's `.bss` (the 2 KB
endpoint buffer most of it) and 0.7 KB of the panel's; the overlay that keeps
what a host writes (128 KB) and the seen map are PSRAM, allocated only when a
USB disk starts. Nothing was cut to make room: the S3 image has no other way
to be a stick, and the S31 (whose USB is its console's) and the C3 (no OTG
port) build none of it.

The same day, a display of Spectra 6's inks (the EMDX) got FrameOS's own
dither, written in the inks' pure colors (docs/usb-disk.md "Colors": the
canvas dithered in place, `inkUsbDiskCanvas`, one more instantiation of
`forEachPaletteDithered`), the file numbers kept in NVS (the display caches
by name), the picture turned into the display's shape and the `usb_inks`
setting: 4,256 bytes more on the S3 image, between the build before them
and the one after (0x34b910 to 0x34c9b0, 4% of the slot still free).

## The cuts that change nothing, and the ones declined

Built side by side against main, each measured alone, each green on CI:

| PR | Cut | Saves | |
|---|---|---:|---|
| #1210 | The Nim runtime's and QuickJS's calls to ROM and IRAM (memcpy, the soft-float and 64-bit helpers, the heap) through three veneer islands in flash 640 KB apart (`tools/veneer_calls.py`): 3,422 calls in 134 objects, long ones 3,956 → 41. The -O2 modules, `quickjs_hot.c` and `fos_rows.c` keep their direct calls | −9,408 | merged |
| #1215 | `link_order.txt` written again by `link_order.py optimize` from a build of main with #1210 in it (long calls 9,394 → 8,620) | −3,632 | merged |
| #1216 | The events contract's C table in a generated `fos_events_gen.c` instead of a `static` copy in every file that includes the header; one JSON string escape for `fos_client.c` and `fos_scenes.c` (#1209's two source changes, done at the source) | −1,472 | open |
| #1211 | A raise in the generated C: no repeated `name` store and nil `parent` store (734 / 703 sites), `new(T)` as `fosNewOf(&NTI)` (816), a literal message as one `fosRaiseLit` call (525); `tools/fold_nim_raises.py` | −13,856 | declined |
| #1209 | Runs of five or more constant sends, delays and busy waits in the e-paper drivers turned into byte tables read by `fos_epd_seq` at the copy step (257 runs in 76 drivers, every bus trace the same); the events contract's table once instead of three `static` copies; one JSON escaper | −6,560 | declined |
| #1207 | Two all-zero `DRAM_ATTR` arrays (FreeRTOS's `port_IntStack`, the IPC buffers) renamed into `.bss` in the archives before the link (`tools/zero_data_to_bss.py`) | −3,408 | declined |

**Why three were declined** (the owner, 2026-12-02): a pass that rewrites
Nim's generated C into something the Nim source does not show is "too
magic" (#1211). The rewrite of IDF's objects before the link (#1207's
`.bss` half) was declined with it. A driver that should send its commands as a table is changed at
its source, not patched after it is copied ("too hacky", #1209). What the
image's tooling may do is lay out and connect what the source says (the
link order, the veneers), not rewrite it. Don't propose any of the three
again in that form. #1209's events table and JSON escaper were ordinary
source changes, and came back on their own as #1216.

Main with #1210 builds at **3,391,696 bytes, 94.1 %**, and at
3,388,064 (94.0 %) with the new link order: **144,032 over the line.**
Nothing that keeps every behaviour is near that size. What closes the gap is a decision.

## What closes the gap, and what each costs

| Lever | Saves | Cost |
|---|---:|---|
| **Bluetooth off on the 8 MB image only** (`CONFIG_BT_ENABLED=n` in that layout's defaults; 16 and 32 MB keep it) | −157,088 (+ the Nim side's Bluetooth pieces, not counted) | No Bluetooth keyboards and mice on the 8 MB boards: SenseCAP Indicator D1, the TRMNL DIY kits, CrowPanel 5.79" and 4.2" e-paper, a generic S3. The reTerminals, the Sticky, the CrowPanel LCDs and the Waveshare boards are 16 or 32 MB. The image per flash layout already exists. |
| ~~Rodata in PSRAM~~ (#1208, **declined**: "PSRAM is precious", the owner, 2026-12-02; don't propose spending PSRAM to save flash again): FrameOS's own read-only data (Nim's literals and tables, the C shell's, QuickJS's atoms and bytecode, the drivers' tables) deflated in the image, PSRAM mapped at its link address and filled by the ROM's `tinfl` early in boot | −155,936 (≈ −162,900 with zopfli) | 279,232 B of PSRAM held for good on 8 MB boards (what scenes, windows and the E1004 budget get); an S3 without PSRAM no longer boots the 8 MB image; ~50–70 ms of boot and wake (estimated); not yet run on a board |
| `--overflowChecks:off` | −39,424 | Integer overflow wraps instead of raising (bounds checks still catch an index) |
| Setup hotspot off (`ESP_WIFI_SOFTAP_SUPPORT=n`) | −40,400 | No Wi-Fi setup portal: USB or the frame page only |
| Log level ERROR everywhere / IDF's components only | −34,576 / −8,016 | Every INFO and WARN line / IDF's own |
| IPv6 off | −23,648 | IPv6 |
| `--boundChecks:off` | −19,248 | An out-of-range index reads or writes memory |
| `--objChecks:off --fieldChecks:off` | −15,888 | A wrong conversion or variant field is not caught |
| memprot, lwIP asserts, GMAC, SAE-H2E off | −15,696 | memprot (−7.2 KB) is an exploit mitigation |
| `--assertions:off` | −14,448 | `assert` (not `doAssert`) compiled out |
| WPA3 SAE off | −14,208 | WPA3-only networks |
| `--rangeChecks:off` | −11,952 | A value out of its range type is not caught |
| The preludes' bytecode deflated | −9,899 | An inflate at each context start; up to 14.6 KB held |
| `SPI_FLASH_ROM_IMPL` | −8,656 | The ROM's flash driver, without IDF's newer chip fixes |
| TLS: P-521, non-AES GCM, CCM, deterministic ECDSA, RSA key exchange | −8,192 | Servers that offer only those |
| `blends.nim` at -Os | −6,976 | Hue, saturation, color, luminosity, soft light, burn and dodge blending about half as fast; normal blending is in images/paints and stays -O2 |
| `paths.nim`'s per-path setup at -Os (estimate) | ≈ −5,000 | Needs a bench of an animated SVG |
| ~~The LCD splash's tables deflated~~ (built 2026-12-30, −3,520) | ≈ −3,200 | 17 KB of PSRAM as it opens, 6.3 KB while it shows |
| `-d:danger` (every Nim check and assertion) | −108,624 | All of the above at once (−162,464 in September, before the check pass and the folds) |

Each Nim flag was a whole build with it added to `FRAMEOS_EXTRA_NIM_FLAGS`.
`--mm:arc` cannot be measured that way (`build_nim.sh`'s own `--mm:orc`
comes later); it was −13,600 in September.

## The -O2 modules, per module

All ten at -Os would be −52,475 of objects: `paths` +18,666, `images`
+14,364, `blends` +8,116, `paints` +3,855, `common` +2,869, `typed_ops`
+2,694, `resample` +957, `internal` +614, `pixel_ops` +228, `rgb565` +201.
In `images`, `blendLineAny` (+5,074) and `blendSampleLineAny` (+3,634) are
every image draw, OverwriteBlend included: hot. `blends` is the modes above.
`typed_ops` is `frameos.ops`, which exists to be fast.

## Looked at, not worth it

- Nim string headers as compound literals (no address is ever taken):
  +8,240; only where not passed to `appendString`/`eqStrings` +6,032; a
  statement expression +11,152. GCC sees the length and expands the copies
  inline. A header in rodata behind one literal-pool word is the cheapest
  form Xtensa has.
- Inlining knobs on the Nim C, hot modules left alone:
  `max-inline-insns-single` 0 / 10 / 20 −2,656 / −2,448 / −1,568,
  `-fno-ipa-cp -fno-ipa-sra -fno-partial-inlining` −1,424,
  `-mauto-litpools` +24,496. Cold Nim is not over-inlined.
- libmain: LTO +12,800; `-fno-ipa-cp` +480, `-fno-thread-jumps` +528;
  `-fno-inline-small-functions` −304 and `-finline-limit=4` −240, slower.
- `link_order.py optimize` a second time on its own output: +256.
- Zero-filled data left: ~800 B, inside the Wi-Fi and Bluetooth blobs.
- gdbstub, coredump and app_trace are not linked; the IDF Kconfig holds
  nothing big that is not a feature.
- In PSRAM: the built-in font (deflates to 0.89) and libunicode's tables
  (0.78) are not worth their RAM; code deflates to 0.67–0.72 and would need
  to be mapped executable.
- The drivers' sequence pass in other shapes: five arguments a call, runs of
  three or four, an ops pointer per table: 0.4–1.6 KB less than the kept one.

## Counted, not built

- Veneers for ESP-IDF's own code: ~4,800 long calls to ROM and IRAM, ≈ −10 KB,
  once every object `sections.ld` places in IRAM is excluded. (Built
  2026-12-18, −10,400: "ESP-IDF's calls through island d" below.)
- (Declined with #1208, for the same reason.) Rodata in PSRAM including IDF libraries that first run after `app_main`:
  −197,360 for 348,800 B of PSRAM; the Bluetooth stack inflated only when it
  is turned on: ≈ −42,500 for ≈ 122 KB while on. Both can fail at boot if a
  startup hook reads the data early.
- Generic instances: `=destroy` 131 / 24.7 KB, `get` 53 / 13.4 KB, `=copy`
  8.9 KB, `=sink` 8.4 KB, `[]=` 7.9 KB, `[]` 7.1 KB, `delete` 6.0 KB,
  `setLen` 5.3 KB; a shared raiser for `delete`'s IndexDefect message 1–2 KB.
- (Built in greenfield step 5.3, −5,312.) The settings as one field table:
  estimated here at −1.5 to −2 KB, a rewrite of six places.

## Without the graph's runtime (2026-12-08)

Not a cut that is taken: a measure (`docs/greenfield.md` step 1.7). A scene
that is one app no longer stands on its graph (`docs/scene-apps.md`), so the
runtime builds with `-d:frameosNoGraph`
(`FRAMEOS_EXTRA_NIM_FLAGS=-d:frameosNoGraph`), in which a scene is an app or
does not start. Against main 6d2a6aab9 (3,451,728 B) on the ESP32-S3 generic
image:

- the default build: **+768** (the one-app scene's own start +417;
  `runSceneApp` +233, which no longer borrows the graph's helpers;
  `placeImage` +461 against −454 in `render/image`). Not kept: painting
  "Error rendering image" when the picture cannot be placed, 520 B for a
  draw that fails only when memory does (it is the listener's error line);
- the apps-only build: **−175,632** (3,276,096 B, 90.9 % of the slot).

By the linker map, the branch's default build against its apps-only build
(176,797 listed, 176,400 by the image):

| What leaves | Bytes |
|---|---:|
| the Nim apps and their loaders (`localImage` 9.1 KB, `split` 7.9, `zoomPan` 5.3, `text` 5.1, `svg` 3.2, `image` 2.6, `gradient` 2.4, …) | 47,355 |
| `interpreter.nim`: the program, its natives, the node cache, the hints | 26,444 |
| `scene_compiler.nim` | 24,267 |
| `utils/text.nim` (render/text's alone) | 12,407 |
| `app_config`, `cache_key`, `app_capabilities`, `node_config`, `utils/url` | 10,954 |
| `Table` and set instances | 8,436 |
| `planner.nim` | 7,743 |
| `js_runtime/runtime.nim`: the kit's bytecode and its loader | 7,165 |
| spool, `Value`'s readers, types | 6,062 |
| `apps/apps.nim` (the registry) | 5,420 |
| `utils/resample.nim` (render/zoomPan's alone, an -O2 module) | 4,299 |
| the rest (stdlib 5.0 KB, strings, small pieces of twenty modules) | 16,245 |

It is the ceiling of step 1.7, not its result: what a lowered graph still
calls (a picture placed, text, a view of the canvas, another app of the
scene) comes back out of it.

## The drivers' sequences in their own source: −4,064 (2026-12-11)

What #1209 did at the copy step (declined: "I'd rather update the drivers
than hack them after"), done in the drivers (`docs/greenfield.md` step 6.1).
In the 73 vendored drivers the firmware links, each run of five or more
constant `SendCommand` / `SendData`, `DEV_Delay_ms` and busy waits is a
`static const UBYTE` table in the driver's source, written with the
`SEQ_*` macros both `DEV_Config.h` files declare, and one
`DEV_Sequence(seq, &ops)` call (`DEV_Sequence.c`); a driver's ops table
names its own `SendCommand`, `SendData` and busy wait. 218 tables,
written by `frameos/tools/epd_sequences.py`. The fold
(`fold_panel_helpers.py`) points an ops table at the shared definitions of
the helpers it folds (an address taken names the shared function, so no
forwarder is made out of line).

Against main 1b32003af on the S3 generic image: 3,482,848 → 3,478,784 B.
The drivers −4,162 B, `DEV_Sequence.c` +107, the fold's shared helpers −62;
everything else moved by call lengths, ±0 in all. About 2,070 calls fewer in
flash. #1209 measured −5,120 for its form on the image of 2026-12-02; it
also shared one ops table between drivers whose helpers all fold, not done
here (at most about 18 tables of 12 bytes).

`test_epd_bus_traces.py` holds every one of those drivers to the trace in
`epd_bus_traces.json`, written from main's drivers before the change (90
traces: init, clear, display and sleep, and the partial waveforms), as
written and as the ESP32 build copies them. Breaking the delay's high byte,
sending commands as data and dropping the busy wait each fail it.

## The cloud link's rules, one file with the Linux runtime: −16 (2026-12-30)

Greenfield step 5.4's first cut (`cloud/docs/cloud-frames.md` "One set of
rules for both clients"): what the protocol says of a link (the redial
window, what a rejection is and the three that demote, a nonce's bounds, the
`id` of a message that does not parse, what a status of the enroll and poll
routes means) left `main/fos_cloud.c` for `frameos/src/frameos/cloud/
fos_cloud_link.h`, and `fos_url_guard.c` moved there beside it, so the Linux
runtime's client compiles the same two. The step is for the runtime's Nim and
for one copy of each rule; the firmware's job was to not pay for it. Against
main 3bd850bf4 on the S3 generic image: 3,261,232 → 3,261,216 B.

| | Image | Δ |
|---|---:|---:|
| main | 3,261,232 | |
| the rules as a C file of their own, the guard reading a host strictly | 3,261,552 | +320 |
| the guard's host read in one pass (`host_span`), the reader's two id loops as one | 3,261,376 | +144 |
| a host's characters as a bitmap, the redial delay in the header | 3,261,312 | +80 |
| the local networks as a table of six, `::1` and `fe80:` by `strcmp` | 3,261,280 | +48 |
| the rules as a header and nothing else, as shipped | 3,261,216 | −16 |

By object, as shipped: `fos_cloud.c` −213 (28,258 → 28,045), `fos_url_guard.c`
+159 (1,656 → 1,815). The sections are 53 bytes smaller and the image 16: the
rest is where the segments' alignment fell.

| | bytes |
|---|---:|
| an id read off the bytes: `fos_cloud_message_id` and its `skip_space` (550) for `ws_raw_message_id` and `raw_skip_value` (625) | −75 |
| the provider's host and port for the net guard: `fos_url_host_port` (180) for what `netguard_exempt_provider_url` did itself (137) | +43 |
| `host_span`, new: a host is its characters, a literal's `]`, then the end or a colon and digits | +124 |
| `k_written_in`: which characters a name and a literal are written in | +24 |
| `fos_url_host_is_local` (480 → 366) and its table of networks (24) | −90 |
| `fos_url_host_only` (76 → 46) without `copy_bounded` (33) | −63 |
| `fos_ws_url_matches_provider` (102 → 27) over `names_loopback` (55) | −20 |
| `fos_url_split_scheme` and `fos_url_transport_ok` | +5 |
| the redial state as one struct, and the handlers that ask the rules | +12 |
| strings | −14 |

What the +159 in the guard buys is a host read one way: `http://[::1]@evil.com`
counted as a local host there (the bracket read first, then the name dialed),
and the runtime's own Nim rule took `http://010.0.0.1` and
`http://fd.example.com::/` for local. A host is now a fixed set of characters
with nothing after it but a port of digits, and what is checked is what
`fos_url_host_port` hands the net guard and the dial.

Two things to keep for the next shared file:

- **A file of rules this small costs more as an object than its code.** The
  same rules as `fos_cloud_link.c` were 64 bytes more than as a header whose
  functions are `static inline`: each call from `fos_cloud.c` became a
  `CALL8` through a literal, and the object stood by itself (not in
  `link_order.txt`, which a step may not edit). In the header, the compiler
  keeps the reader as one function beside its two callers and folds the
  one-line rules into theirs. `schedule/fos_schedule_due.h` is the same shape.
- **A chain of range compares is bigger than a table of them on Xtensa.**
  Six `v[0] == a && (v[1] & mask) == b` were 69 bytes of code more than a loop
  over six pairs of 16-bit numbers, which are 24 bytes. A `strcasecmp` call
  for each of three names was smaller than one call over a joined name (16
  bytes: the join is code), so a rewrite of this kind is compiled alone and
  read with `nm` before it is believed.

## TLS 1.3, for a client alone: +27,776 (2026-12-15)

Garmin's Personal API speaks nothing else (`embedded/esp32/README.md`, "A host
that speaks TLS 1.3 alone"). Against main 01fb57912 on the S3 generic image:

| | Image | Δ |
|---|---:|---:|
| main | 3,481,008 | |
| `CONFIG_MBEDTLS_SSL_PROTO_TLS1_3` and what it needs, nothing else | 3,522,416 | +41,408 |
| as shipped | 3,508,784 | +27,776 |

What is left out: mbedTLS's server half of 1.3 (a `--wrap` of its one entry;
the frame's own HTTPS server stays on 1.2), the pre-shared key modes, mbedTLS's
file functions and with them PSA's key storage (`MBEDTLS_FS_IO`), and all of
PSA that a client's handshake does not ask for (`fos_mbedtls_config.h`: RSA
key generation and export, the TLS 1.2 PRF, AEADs and ciphers). What stays,
by the linker map: PSA 11.6 KB, the client's handshake, keys and messages
11.6 KB, 2.7 KB in the shared TLS files, 0.5 KB of
glue. Internal RAM: +704 bytes of statics.

Not done: a key schedule of our own on `mbedtls_md` instead of PSA would save
most of PSA's 11.6 KB, at the price of keeping a copy of mbedTLS's
`ssl_tls13_keys.c`.

The ESP32-S31 (2026-12-16): +19,072, to 3,935,376 bytes, 95.3 % of its
4032 KB slot and 193,392 free. mbedTLS 4 does all of TLS through PSA, so that
part was in its image already; the server half is there too (ESP-IDF 6.1 has
its own wrap of that entry), and 0.8 KB is two SSL.com roots (in
`extra_ca_roots.pem` since, every chip's).

---

# The graph's old runtime: −99,488 (2026-12-16)

A scene of nodes runs on an interpreter in JavaScript, shipped as bytecode
([graph-interpreter.md](graph-interpreter.md)); the compiler, its program's
natives, the planner, the node cache and the Nim apps only a graph ran are out
of the tree. The S3 generic image, against main 9ae1f585b (2026.12.5):

| | Image | Δ |
|---|---:|---:|
| main | 3,513,952 | |
| main with no way to run a graph (`-d:frameosNoGraph`), the floor | 3,367,504 | −146,448 |
| the interpreter instead, the old runtime still in the tree | 3,434,960 | −78,992 |
| `const` and `let` inside its functions written `var`; its Nim side leaner; the JavaScript source maps gone | 3,424,240 | −89,712 |
| the old runtime deleted: what the build with no graph still linked | 3,416,704 | −97,248 |
| fields the planner handed values over in; `var` in the preludes | 3,415,360 | −98,592 |
| the link order made again | 3,412,752 | −101,200 |
| a scene node drawn after the render's JavaScript (the stack), a code node's log, the node cache's disk tier gone | 3,414,464 | −99,488 |

By module: the interpreter's bytecode with its parts +27 KB (the preludes' own
15 KB were in the image before, in another module), `app_runtime` +11.7 (its
one native and the scene made an app); `interpreter.nim` −25.2,
`scene_compiler` −24.3, the Nim apps with their loaders and registry −38,
`tables` −9.7, `runtime.nim` −8.3 (snippets in an envelope), the planner −7.9,
`app_config` / `cache_key` / `node_config` / `app_capabilities` −10.2.

- **`const` and `let` cost bytecode.** QuickJS checks at each use of one that
  it has been given a value (`get_loc_check`, `get_var_ref_check`, three bytes
  and an atom), and a `var` has no such check: 4.8 KB of 34 here. It stays
  `const` where a loop's closures each need their own, and at the top level of
  the preludes, where a `var` would be a property of the global object.
- **Afterwards, +1,856** (2026-12-17): a cached photo with no room in memory
  stays the same photo (`bring`, `replay` in `core.js`, the address a redirect
  led to). Keeping it on the SD card as well was 3.4 KB more, and slower for
  most ([graph-interpreter.md](graph-interpreter.md)): not done.
- **Not done: the bytecode stored deflated**, inflated when an interpreter
  starts. It deflates from 60,417 to 32,965 B and the image was 28.7 KB
  smaller, for 65 to 110 ms more at a scene's start on a SenseCAP (a Counter
  158 → 230 ms, the typographic clock 2.16 → 2.27 s; medians of two, the same
  session), and up to 28 KB of PSRAM held while it is read. (Done since for
  the interpreter's own files, and measured by itself at 13 ms: "The graph
  interpreter's bytecode, deflated" below.)

---

# The code nodes' time helpers in JavaScript: −6,736 (2026-12-17)

`format(ts, pattern)`, `parseTs(pattern, text)` and `now()`, what a scene's
own code tells the time with, were three natives over the chrono package. They
are JavaScript in the graph interpreter now
([graph-interpreter.md](graph-interpreter.md)): `now()` in the core, the other
two a part of their own (`graph/time.js`), read for a scene whose code names
one (6 of the 60 sample diagrams). The S3 generic image, against the input
rules and the class reader in C (#1322, #1324):

| | Image | Δ |
|---|---:|---:|
| before | 3,402,432 | |
| the three natives gone, their part as bytecode | 3,395,696 | −6,736 |

By the linker map: chrono −9,724, of 12,053 (`parseCalendar` 2,801, `format`
2,348, their token names and messages 1,432, `normalize` 853, `getNumber`,
`applyTimezone`, `ts`, `add`, `nextMatch`, `putNumber`; what stays is the
zones' tables with their two finders and the calendar local time is read
with), `runtime.nim` −1,027 (the natives and their three registrations),
the bytecode +4,084 (the part 3,955 B, `now()` and the look for the two names
in the core 114), `zoneAt` +428: the one thing the JavaScript asks of the
runtime, where the frame's zone stands at a time (`jsGraph(15, …)`), from the
tables the image keeps for `frameos.timeZone` anyway.

- **Held to chrono itself**, which stays a dependency of the tests:
  `test_js_runtime_helpers.nim` asks both for every token, the patterns the
  samples' code holds and random times in nine zones around every change of
  their clocks (some 45,000 formats), and for 11,000 texts read back, whole and
  damaged, to the same number to the bit or the same error in the same words.
  That includes what chrono does that nobody would write again (a parsed
  fraction scaled by its own size, an offset whose sign turns at every step
  after a "-"): a scene may lean on it. Where it differs is where chrono had
  no answer: a time before 1970 is its date (chrono's came out in the year
  0), a fraction under a ten-millionth is its digits, and a brace never
  closed is an error in words.
- **What it costs is time, in the scenes that tell it.** On the host, from
  bytecode as the firmware loads it: the start of a scene whose code calls
  `format` 0.64 → 0.67 ms (the part read), of one whose code does not
  nothing; `parseTs` of a date and time 3.1 → 6.7 µs; `now()` 0.25 → 0.05 µs;
  `format(ts, "{hour/2}:{minute/2}")` 6.9 → 5.4 µs, because most of either is
  the walk through the zone's changes, and the JavaScript asks for the offset
  alone where chrono copied each change it passed, name and all. Not measured
  on a board: a call's JavaScript is 2.5 µs of that on the host, and
  JavaScript is 100 to 500 times slower on the S3 where native code is about
  50, so a `format` there is of the order of a millisecond.
- **`now()` is the clock to the millisecond** (`Date.now()`), where it was to
  the microsecond, and follows a pinned clock as an app's `Date` does.
- **Not done: `format`'s tokens as a table of values made at each call.**
  222 B less bytecode, and every call works out all 26 values: +1.6 µs on the
  host, a third of the call.

---

# A decoder's refusal is one call, a chunk's name a number: −9,216 (2026-12-26)

The picture decoders (pixie's `jpeg`, `webp`, `png`, `bmp`, `gif`, its two
font readers) and FrameOS's `utils/image.nim` decode what they did and say
what they said, word for word. What was bigger than what it does:

- **A refusal that names sizes.** "PNG decode of 4000x3000 needs 46875K of
  decode buffers, over the 2048K memory budget" was five `$` and their joins
  where it was raised, 150 to 480 bytes a site, at 21 sites.
  `failPixie(msg, numbers, name)` (pixie's `common.nim`) writes each `#` of
  the message as the next number and each `@` as the name, so a site is the
  message's address and its numbers. The budget's sentence, the same for
  four formats, is one proc (`failOverDecodeBudget`, `decodebudget.nim`).
- **`failInvalid` is a proc.** In the five decoders and the two font readers
  it was a template, `failPixie("Invalid JPEG, " & reason)` at every use,
  which the compiler made a literal of with the prefix in it each time. As
  a `noinline, noreturn` proc the prefix stands once and a use is a call.
  ("A failure is one call" made `failPixie` that call; this is the layer
  above it.)
- **A PNG chunk's type is a number.** Both PNG parsers (the whole file and
  the stream) made a string of the four letters for every chunk and had a
  `case` of strings over it. The four bytes are a `uint32` compared with
  five constants, and the check of a `tRNS` chunk's length, written out in
  both, is one proc.
- **A WebP chunk's kind is found once**, by one walk of the nine signatures
  end to end, where `chunkKind` and then `decodeWebpInfo` each had a `case`
  of nine strings.
- **A placement is found once** (`utils/image.nim`): `scaleAndDrawImage`,
  `drawnImageRect`, the board's `drawScaledNearest` and `scalingModeToFit`
  each had a `case` over the twelve placement words with a branch for each
  of the nine 1:1 anchors. `placementFit` gives the placement as a number,
  off `scaledFitPlacement` (the words' one list), and the nine anchors are
  one branch (`placementOffset`, by `oneToOneAnchor`).

| | in the image |
|---|---:|
| `utils/image.nim` (on its object: the refusals −1,971, the placements −1,791) | −2,649 |
| `jpeg.nim` | −1,758 |
| `webp.nim` (on its object: the refusals −1,263, the chunk kinds −732) | −1,737 |
| `png.nim` | −1,080 |
| `bmp.nim` | −629 |
| `utils/app_images.nim` | −525 |
| `filefont.nim`, `indexedfont.nim` | −519 |
| `gif.nim` | −169 |
| `common.nim` and `decodebudget.nim`: the two new procs, less the two messages `common` joined | +69 |
| helpers folded to one copy that changed home, alignment | −219 |

| | bytes | of the slot |
|---|---:|---:|
| main (04a716636) | 3,411,808 | 94.65 % |
| this | 3,402,592 | 94.40 % |

**Speed**: a picture drawn finds its placement by comparing its word with up
to twelve, where a hash and one comparison did: once a picture, never a
pixel. A refusal is no path a render waits on, and a chunk's type compared
as a number is less work than its hash was.

**Held by**: `tests/test_refusals.nim` (new: the call's numbers and name,
what each of the PNG reader's four ways in takes a known, an unknown
ancillary and an unknown critical chunk for, `tRNS` lengths, WebP chunk
kinds, each format's refusal for lack of memory), which passes on main's
decoders too; and before the change went in, 41,489 decodes by main's
decoders and these: every BMP, GIF, JPEG, PNG, PPM and WebP of pixie's tests,
whole and changed nine ways (a byte anywhere or in the head, a run cut out,
the end cut off, a big number, a chunk's letters in the other case, a
marker doubled, zeroes, two bytes swapped), each through every way in (its size, whole, a GIF's frames, scaled, into a
target under five fits, from segments, from a stream) with room and with
40 K: the same pixels or the same refusal, word for word, for every one.
The placements: 10,149 calls over 93 words by main's `utils/image.nim` and
this one in one process, none differs.

**Looked at, not built:**

- What is left of the refusals is their words: the reasons' literals are
  2.4 KB in `webp.nim`, 2.0 KB in `jpeg.nim` and 0.8 KB each in `png.nim`
  and `filefont.nim`, and a person reads them in a log.
- PNG's 16-bit twins (`decodeImageData16` 654, `writePixels16` 562): one
  routine for both depths would put a test of the depth in the 8-bit loop.
- The decoders' `=destroy` hooks (webp 848, jpeg 540, png 287): what a type
  of seqs costs.
- `embeddedImageFormat`'s and `streamDecodeInto`'s format names as strings
  (about 150 bytes as an enum; `streamDecodeInto(format: string)` is what
  its tests call).
- `fonts.nim`'s `typeset` (3.3 KB), `exifSummary` (1.6 KB) and the JPEG
  frame header's planning: each is what it does.
- No writer is in the image (`encodePng`, `encodeBmp`: the link drops them).

---

# The scene host without nodes: −9,840 (2026-12-17)

Every scene is one app since the graph's old runtime went: its own, or the
graph interpreter. The host in Nim still modelled what the interpreter runs:
a `Value` of twelve kinds for what an app returns, a table of a scene's nodes
and one of its apps by node, three nodes read out of a text for a scene that
is one app. It asks a scene's app for a picture and nothing else, so that is
what it keeps. The S3 generic image, against main 51bd05fb1 (the input state
and the class names in C: built at 488799f20, the same sources before the
squash):

| | Image | Δ |
|---|---:|---:|
| main | 3,402,432 | |
| the host without nodes | 3,392,592 | −9,840 |

One build; what each part saved is read off the two linker maps.

| What went | Bytes |
|---|---:|
| **No `Value` in a device build.** `toValue` / `get` / `run` (5,054) are `gotten` / `gets` / `onEvent` (3,259), generic over what is asked: a picture on a frame, a `Value` of any kind in a test (`get`, under `-d:testing`). With them `valueFromJsonByType`, `valueToJson`, `approxByteSize` (2,373, for `typedJson` and the field readers it shares with `valueFromJsonByType`, 1,302), the spool's `materialize` and what it alone reached (963), the kinds' names and `$` (376), `asImage` / `asInt` / the constructors (480), `runSceneApp` (−519) | −6,200 |
| **No node of a scene that is one app, no table per node.** `sceneAppGraph` and the two texts it read (635, for `sceneAppNames` 194: five names numbered); `InterpretedFrameScene.nodes`, `appsByNodeId` and `eventApps` are `app` (the two `Table` instances −1,067; `initScene`, `profileStart`, `forgetSceneGraph`, `appOf`, `runEventApps`, `dropLayout` −966, strings and the rest of `interpreter.nim` −550) | −2,930 |
| An edge's `type` and `data`, which nothing read (`readEdge`) | −170 |
| the rest: 245 fewer long calls, alignment | −540 |

- **`Value` stays in the tree, in no image.** Some 35 test files ask an app for
  what it returns whatever its kind (`runtime.get`, `getDataNode`,
  `execNode`), and a Pi's built-in scenes written in Nim (`system/index`,
  `system/wifiHotspot`) hand `Value`s between the Nim apps they are made of.
  The image's map has no symbol of it and the binary none of its kinds'
  names. One implementation serves both: `gotten[T]` and `gets[T]` in
  `app_runtime.nim` with `T` an `Image` or a `Value`, the branches that make
  another kind compiled for `Value` alone. An app that returns no picture
  raises "This app's get() returned no picture" where `asImage` raised
  "Value is fkString, expected fkImage": the same error painted, the same
  log line, better words.
- **What a field of a type holds of a JSON value is `typedJson`**, JSON to
  JSON (a scene's state seeded, an app's config given its defaults), where it
  was a `Value` made and turned back. `test_values.nim` holds it to
  `valueToJson(valueFromJsonByType())` for every type and kind of value.
- **The node ids in log lines are the ones they were.** The editor numbers a
  scene's nodes, then its edges (`frameRuntimeErrors.ts`), and takes the
  number in an error line for that node: the reader numbers a one-app
  scene's five names in that order and makes nothing of them
  (`test_scene_app.nim`). `initInterpretedDone` says `nodes: 0` of such a
  scene (it said 3).
- **The debug profile stays** (`interpreter:node:profile`, `profileStart`
  175 and `profileEnd` 1,183 B): the bench reads past it and a person reads
  it. Its `valueKind` is `fkImage` for every app now; an app that returned
  something else gets its error line, and no profile line naming the kind.
- A scene's start: the reader takes 1.25 µs over a one-app scene on a host
  where the same scene with its three nodes and two edges read takes 3.6
  (not measured on a board), and a scene of nodes keeps no string and no
  object per edge.
- **Not done: the nodes and edges handed to JavaScript as the text that
  arrived.** A graph's pieces per node on the Nim side are `initGraph` 1,776,
  `graphSources` 1,129, `graphToJs` 781, `readEdge` 474, `readNode` 467.
  Without `readNode`, `readEdge` and `graphToJs` 2.8 KB is unreachable
  (`cut_reach.py`: 1,450 in `interpreter.nim`, 836 in `app_runtime.nim`, 482
  in `tables`), before what would stand in their place: Nim still needs each
  node's id (numbered for the editor), its type and keyword, an inline app's
  files and a scene node's config, so a reader of nodes stays; the text is
  held in PSRAM or read off flash at every interpreter start; and it is new
  JSON text across the boundary, which the freeze forbids. Under 1.5 KB at
  best: not built.

---

# An int's `clamp` where the compiler sees it: −480 (2026-12-26)

Nim's `clamp` is generic and not inline: one proc for the whole program
(`clamp__pureZstreams_u845`, 15 bytes), and every use a call with three
arguments. The image had 170 of them for an int, pixie's paths (31) and
images (10) and the display list (12) among them. pixie's `common.nim` now
has an inline `clamp(x, a, b: int)` with system's own statements, which
every module that imports pixie takes before the generic one: 158 uses are
written out where they stand (a MIN and a MAX where the bounds are numbers,
two branches where they are not), and 16 in modules without pixie stay
calls.

| | Image | |
|---|---:|---:|
| Before (main `04a716636`) | 3,411,808 | |
| `clamp` of an int inline | 3,411,328 | −480 |

Three bytes a use: a call with two constants was not much longer than the
two instructions. What it buys beside the bytes is the call itself, in loops
that ran it per segment and per pixel; no board was timed.

Held to system's on five million random triples and the edges (`a > b`
included): the same. The float ones (`vmath`'s, 34 uses, and a double's, 32)
stay calls: written out, a float's compares are longer than its call.

---

# The scene reader's own strings and numbers: −4,064 (2026-12-17)

The scene reader (`interpreter.nim`, "Reading scenes.json") has been a loop
per type over the keys since "Four cuts after 2026.11.7", written on jsony's
string, float, bool and `JsonNode` readers: the one use of that package in the
image, a second reader of strings and numbers beside std/json's parser. The
pieces are `utils/json_text.nim` now. The S3 generic image, measured on the
class reader in C (#1324), before the two sections above:

| | Image | Δ |
|---|---:|---:|
| base | 3,402,432 | |
| the reader's pieces its own, jsony out of the image | 3,398,368 | −4,064 |

By module: `interpreter.nim` −6,369 (jsony's `parseHook` 4,303,
`parseUnicodeEscape` 530 and `parseSymbol` 124 were instantiated there, with
0.8 KB of their literals and what `readFlag` and `readNumber` had inlined),
`json_text.nim` +2,667 (`readString` 851, `readScalar` 444, the rest under
220 each).

- **The same values.** `utils/tests/test_json_text.nim` reads 43,000
  generated strings, numbers and documents with jsony's hooks and with these,
  to the same value and the same place in the text, with what JSON does not
  write and jsony took: a control character inside a string, an unknown
  escape, half a surrogate pair, `1_000`, a whole number past an `int` (a
  float, which on an ESP32 is anything past 32 bits). `test_scene_reader.nim`
  still reads every repo and e2e scene against jsony's typed parse.
- **Inside the text.** jsony is compiled with its checks off in a release
  build (`{.push checks: off.}`), and its string reader looked at the
  character after a backslash and the four after `\u` without asking where the
  text ends: a scene cut short inside an escape was read a few bytes past its
  end. These keep every index in the text and refuse what ends early, and the
  test reads every prefix of 300 documents with a test build's checks on.
- **Time**, on the host, all 248 repo and e2e scene files (8.6 MB) read once:
  10.5 → 11.1 ms with the apps' files passed over, as a frame reads them, and
  15.0 → 13.4 ms with them kept (a run between two escapes is one copy).
- jsony stays the Linux runtime's reader of `frame.json` (`config.nim`), which
  the ESP32 never linked. The three `dumpHook`s `interpreter.nim` had for it
  wrote scenes for nobody and are gone.

## Where a UI's boxes go, in C: −1,888 (2026-12-26)

`ui/layout.nim` is 62.5 KB of the image at 04a716636 and
`ui/display_list.nim` 34.8 KB. What a port to C makes smaller is arithmetic
and rules over plain values (the four ports of greenfield 5.5: 21 to 37 %),
so the two were read for where that is. By function, linked:

| `ui/layout.nim` | bytes | works on |
|---|---:|---|
| a node into the display list's items and regions: `emit` 7,872, `emitField`, `selectionChrome`, `emitText`, `emitSvg`, `emitPaint`, `emitGlyphs` and their helpers | 18,416 | refs and seqs: items made, or taken back from the last list |
| **where the boxes go**: `layoutFlex` 5,400, `answer` 1,233, `takesLastAnswers` 697, `layoutAbsolute` 619, `minContentW` 584, `intrinsic` 299, eight under 160 | 9,465 | floats in the node's own fields |
| the tree from elements: `layoutUi` 2,982, `build` 2,566, `buildField`, `readClasses` | 9,001 | strings, refs |
| the keyboard on the screen and the popups | 4,451 | items |
| text set in type: `ensureSpans`, `wrapMoved`, `arrangeUncached`, `measureText` | 5,378 | pixie's typesetting |
| holes, spots, the link card, the keys' ring, a page turning | 6,296 | regions, items |
| motion: `motionValues`, `startMotion`, `bezier`, `mixed` | 2,056 | floats and a seq of moves |
| the node type's own `=sink`, `=destroy`, `=wasMoved`, `=copy` | 2,581 | |
| string literals | 1,498 | |
| 48 more, each under 280 | 3,328 | |

| `ui/display_list.nim` | bytes | works on |
|---|---:|---|
| what changed and what only moved: `diffLists` 4,218, `groupMove` 3,903, `scrollMove` 3,261, `boundsUnder` 2,176, `movable` 1,486 and fifteen they call | 21,979 | the items (a variant object holding refs and seqs), rectangles |
| drawing: `drawLeaf` 2,753, `renderPlaced` 1,130 | 6,254 | pixie |
| bounds: `coversOpaque`, `glyphBounds`, `pixelBoxes` | 3,177 | |
| the rest | 3,359 | |

Three candidates, estimated before anything was written (the generated C's
object sizes, the ports' 21 to 37 %, less the glue):

- **Where the boxes go.** 10,109 B of object code (text 9,361, literals
  748). The node's fields it reads and writes are plain already, so the C
  can read the node where it lies; six things it has to ask the Nim (a text
  set in type, its longest word, its width as last set, a picture's size,
  two boxes compared, a ref let go). Written first for the Xtensa alone, to have a number and
  not a ratio: 7,222 B, and about 520 B of glue. **−2.3 KB.**
- **`emit`** makes items, takes the last list's back and fills regions:
  refs and seqs in every line. It stays Nim. **0.**
- **The display list's diff** (the three big ones and what only they call,
  14.7 KB): −3.1 to −5.4 KB at the ports' ratio, before a glue that is the
  heaviest of any port so far. An item is a variant object of nine kinds (a
  path, a glyph run with its seq, a picture's ref, an `<svg>`'s parse, a
  group), so the C
  needs a mirror of every arm or a callback an item, and the rules call
  back for a text's damage, an item's bounds and an `<svg>`'s damage. A
  wrong rule there is a stale pixel on an LCD, which no host test of today
  would see. **−2.3 to −4.6 KB, the riskiest of the three.**

The first was built, and came out under its estimate; the third was not
started (below).

| | image | |
|---|---:|---:|
| main at 04a716636 | 3,411,808 | 94.65 % of the slot |
| where the boxes go in C (`ui/fos_layout.c`) | 3,409,920 | **−1,888**, 94.60 % |

By object: `ui/layout.nim` −8,742 (62,494 → 53,752), `fos_layout.c` +6,841,
pixie's `paths.nim` +80 (calls that got long; 4,925 calls left long → 4,914
in all, `link_order.txt` not touched). The Nim that went was 9,405 B and its
C is 6,841, 27 % smaller, as the ports before; 663 B came back as the six
things the C asks (`fos_layout_host_least_text` 257 and
`fos_layout_host_intrinsic` 256 are the Nim they were, now with a name of
their own). The estimate counted 748 B of the Nim's literals, of which the
linker had already dropped most (a call's address, once the call is short),
and 520 B of glue for 663. The wasm runtime is 2,359 B smaller
(5,563,180 → 5,560,821).

**What moved.** `ui/fos_layout.c`, one file for every host: a block's, a
flex container's and a grid's three passes (lines, CSS's flexible lengths,
the cross axis), `absolute` children, the min-content width, the five
answers a node keeps, the relayout boundary. It reads `UiNodeObj` where it
lies: the fields a layout reads and writes stand first in the type, in the
order of `fos_layout.h`'s `fos_ui_node_t`, and `layout.nim`'s `sameInC`
refuses a build where an offset or a size differs (as `ui/events.nim` does
for its three). `layout.nim` keeps its API (`layoutUi`, `layout`, `placed`),
the tree's build, the typesetting and the display list.

**No allocation.** The Nim made two seqs a flex container (its lines, and
each line's cross size). The C marks a line's first item with a bit of the
item's `autos` and keeps the line's cross size in that item's `base`, which
nothing reads after the main axis is done. A nesting level of flex takes
272 B of the render task's stack where it took 528 (`layout` 48, `answer`
144, `layoutFlex` 336).

**The same boxes, to the bit.** A size stays a `float` where the Nim worked
in `float32`, and the two comparisons the Nim made in a double (a wrapping
line's hundredth of a pixel, the flexible lengths' loop) are doubles. Nim's
`min` and `max` are written out (the first where the second is no number).
Held to main's `layout.nim` by a harness that is not in the tree: random
trees of elements and Tailwind classes (every display, direction, wrap,
gap, grow, shrink, basis, min and max, percentages, `absolute`, auto
margins, scrollers, texts, pictures, fields, selects; panels from 1 px
wide), each laid out seven times (changed, hovered and pressed, a field
focused with the keyboard up, another size, changed again) so the kept
answers and the boundary run, every node's every layout field compared as
bits (x, y, size, overflow, margins, the flex values, the five answers and
their stamps), with the regions and the list's length:

| | layouts | nodes | differing |
|---|---:|---:|---:|
| x86-64, `-d:release` | 623,000 | 25,201,995 | 0 |
| of them with the list drawn and the picture compared (panels up to 400,000 pixels) | 30,411 | 1,225,468 | 0 |
| wasm32 (emcc, as the wasm runtime is built), under node | 56,000 | 2,221,030 | 0 |

and both sides worked out the same number of layouts (not answered from a
kept answer) in every run. Over 1,500 of those trees gcov has every branch
of the C executed and 97.4 % of the outcomes taken. Not taken: `force`,
which no caller sets; a number that is no number in `min` and `max`; the
flexible lengths' loop ending by its count, where its own rule ends it
first; a node asked before any pass; a text never set in type asked for its
width; and reasons of the boundary to stop that these trees do not make (a
kind or a key that changed under a parent that was kept).

To see that the harness would say so, fourteen changes were made to the C,
one at a time, and run against main (with nothing changed, no layout
differs). Eight show in the first 2,100 layouts: a centred line's half made
a third (468 of them), a minimum not held at zero (1,845), the count of a
node's questions off by one (587), an answer's stamp (158), a line's share
of a set height (125), an answer not carried across the boundary (103), a
border left out of what scrolls (103), three floats subtracted in another
order (21). A wrapping line's hundredth of a pixel made two shows in 18 of
140,000. Five show nowhere: two change nothing a tree can reach (`max`
without its arm for no number, a scroller's clamp of a height that is set
anyway), two are the doubles written as floats (no comparison of 140,000
layouts falls between the two), and a line's `used + (gap + size)` added
in the other order moved no line break in 140,000.

**One thing differs on a board, by design.** GCC fuses a multiply and an add
into one rounding where the chip can (`-ffp-contract=fast` is its default;
no build of FrameOS says otherwise), so the firmware's `layoutFlex` had
three `madd.s` and `minContentW` one (a shrink's weight, a line's gaps, a
grid item's width over the columns it spans) where the host tests and the
wasm preview round twice. The C turns that off for itself (`#pragma STDC
FP_CONTRACT OFF`, GCC's `optimize("fp-contract=off")`): no `madd.s` or
`msub.s` in the object, and a board, a 64-bit Pi, the host and the browser
now lay a UI out to the same bits. On the ESP32 that is a last-bit change
in those four expressions, toward what the tests hold. The other 42 fused
operations of `layout.nim` (`emit`, motion, the popups) are as they were.

**Speed.** On the host (x86-64, `-d:release`, CPU time, the best of 15,
three runs each, on a busy machine), a tree asked again for a size it was not
asked before, so what depends on the size is worked out again and neither
the build nor the display list runs:

| | worked out a layout | main | the C |
|---|---:|---:|---:|
| 9,332 boxes: rows, columns, grids, wrapping rows, `absolute` | 5,292 | 1,260 to 1,333 µs | 720 to 792 µs |
| 342 boxes | 193 | 24.4 to 30.5 µs | 12.5 to 13.0 µs |
| 2,852 boxes and texts (setting the texts in type is the time, and is the Nim it was) | 2,001 | 3,203 to 3,364 µs | 3,132 to 3,400 µs |

The whole of `layoutUi` (build, layout, list) over the differential run's
trees took the same on both sides within what the machine's load moved it
(four runs of 140,000 layouts and one of 42,000, main / the C: 69.1 / 70.6 s,
143.5 / 138.8, 316.8 / 309.6, 349.2 / 336.4, 86.4 / 99.0). Not measured on
a board: there the C has no allocation where the Nim had two a container,
one stack frame a level for three, no copy of the tree, and the same float
instructions but the four multiply-adds.

**Tests.** The repo's tests pass as they are: the layout's own 77
(`ui/tests/test_ui_layout.nim`), the keys', the JSX layer's, the scenes'
layouts and the windowed desktops, the frame's keyboard, the system apps':
34 test files. Under AddressSanitizer and UBSan the harness's 10,500
layouts of 1,500 trees (752,184 layout calls worked out, the same output as
main's release build) run without a report, and eleven of those test files
(the layout's own, the keys', the JSX layer's, the scenes' layouts, the
frame's keyboard, the two system apps') pass with none from the C.

The UX bench (`tools/ux-bench`: every sample, every step) in the wasm
runtime before and after, twice each, on the SenseCAP Indicator's 480×480
LCD, the reTerminal E1002's 800×480 colour e-paper and the reTerminal
Sticky's e-paper upright, 480×800. Of 4,040 pictures, 2,973 are the same in all four runs; 857 are
not the same twice with one runtime (clocks, games, the network); 204 only
some runs have (a tap's picture is kept when the tap changed something, and
a game's board is random: Sudoku's 4 key did something in four runs of five
with the C and in none with main, each time exactly where the cell picked
before it was empty); 6 differed by runtime in both runs (Internet
radio's stations, Brick breaker's ball), and four more runs of those two
scenes with each runtime gave both pictures with both. The first render's
press map (every element there is to press, and its box) is the same in all
four runs for 509 of the 513 scenes on a panel, and differs by runtime for
none.

**Not built: the display list's diff.** Measured against the first
candidate (27 % off the code, a quarter of that back as glue), 14.7 KB would
give 2 to 3 KB at best, for mirrors of nine kinds of item and a dozen
callbacks. Cheaper there, and not done here: `diffLists` copies items by
value (64 `=destroy` and 8 `=copy` calls, 19 block zeroings and copies in
1,661 instructions); reading them through `lent` or a pointer is a change to
the Nim alone, worth perhaps 1 to 2 KB. Motion's arithmetic (2.1 KB) and a
page turn's (1.3 KB) are the same story at a smaller size: under 0.5 KB
each.

## The display list reads its items where they lie: −1,248 (2026-12-30)

The paragraph above left the display list's compare as the next port to C
and guessed 2 to 3 KB. Greenfield 5.5 took it up: first a test that sees a
stale pixel (`frameos/tools/damage_fuzz.sh`, docs/jsx-ui.md "A repaint is
held to the whole render"; it found twenty rules wrong on main, fixed
before this), then the port measured before it was made.

**The port in C: 115 bytes, not made.** `diffLists`' walk was written in C
the way the layout's was (one file, the item's plain head read where it
lies, a callback for what holds a ref: two items draw the same, a text's
glyphs compared, an `<svg>`'s elements compared, a box added), compiled with
`fos_layout.c`'s flags. The C is 1,303 bytes, and the module is 1,418
smaller with the walk out of it (`diffLists` 3,526 → 1,149, its setup, and
1,040 bytes of what it did kept as the four callbacks): net −115 bytes in
objects (the draft was never linked), for a second copy of the item's
layout to keep in step. The walk is not
arithmetic over plain values: nearly every step of it asks something of a
ref (a group's placement, a picture's version, a text's run), and those
questions stay Nim on either side. The moves (`groupMove` 3.8 KB,
`scrollMove` 2.9 KB) are the same shape, calls into procs over seqs, and
were not drafted.

**What the guess was made of is the Nim's own.** The bytes a port would
have saved were copies, and they go without one:

- A loop's `let item = list.items[i]` kept a count of the item: a `=copy`
  at the top, a `=destroy` at every way out of the body, and the body
  wrapped so a raise lets it go. The list holds the item for as long as the
  loop runs, so the loops read it through `{.cursor.}` (18 of them; the
  `pictures` iterator, whose item goes out to a caller's loop, keeps its
  count).
- `diffLists`' `keyed` was a closure over the list and the mask: an object
  made on the heap at every compare, and its type's table in the image. It
  is a proc of its own.
- `for g in item.glyphs` walks a copy: Nim copies a seq that is a ref's
  field before it walks it. Every draw of a text, every question whether it
  moves and every box asked of it made a block of its run, with a count on
  each glyph's path, and let it go. The same for a layer's pictures. They
  are walked where they lie (`lying`), in the five procs whose loop cannot
  change the item.

**The image: 3,262,080 → 3,260,832, −1,248 bytes** (CI's builds of the
change before and of this; the map has `display_list.nim` at 32,298 →
31,052), and −1,040 on the S31 (3,649,312 → 3,648,272).
`display_list.nim`'s object alone, compiled with the firmware's own command
line before the build's passes and the link, is 39,601 → 37,701, −1,900: the
image keeps two thirds of an object's bytes here, and the draft in C above
was measured in objects. By function, in the object: `diffLists` −390,
`scrollMove` −162, `groupMove` −154, `drawLeaf` −129, `renderPlaced` −113,
`paintedBounds` −104, `movable` −90, `boundsUnder` −65, the item's
`=destroy` −56, `under` −53, `hiddenUnder` −52, `strays` −46, `place` −40,
type tables −28.

**Time and the heap, on a host** (x86-64, `--opt:speed`; a 480×480 dithered
RGB565 panel with two buffers, as a SenseCAP Indicator's; µs a frame, the
least of six rounds of 600 frames; the heap calls are `renderListFrame`'s,
counted by wrapping `malloc`, `calloc` and `realloc`):

| | compare, before | after | heap calls, before | after |
|---|---:|---:|---:|---:|
| a list of 40 rows scrolled, its box a layer | 6.1 | 3.9 | 92.6 | 88.7 |
| the same with no layer, text that does not move exactly | 45.4 | 39.7 | 747.4 | 663.2 |
| a window dragged over a desktop of icons | 5.6 | 4.8 | 97.7 | 91.4 |
| a clock ticking over a page of cards | 3.6 | 3.0 | 54.6 | 51.4 |
| a tap on one of twelve buttons | 2.2 | 1.7 | 35.3 | 33.0 |

The raster, the copy and the layout are as they were. `display_list.nim` is
not one of `FRAMEOS_NIM_HOT_MODULES`: it is built for size with the five
passes off like every cold module, and so was the C draft, as `fos_layout.c`
is. Not measured on a board.

**What holds it.** A cursor is a pointer the compiler no longer counts, so a
loop that let its list go would read freed memory, and nothing in a type
says so. `frameos/tools/damage_fuzz.sh` with `DAMAGE_FUZZ_ASAN=1` runs the
module's every path under AddressSanitizer: run it after a change to one of
these loops. A new loop in the module reads its item the same way, unless
its body can change the list.

## Looked at with it, not built

- **The bytecode's names shortened** by a minifier before
  `tools/prelude_bytecode.nim` compiles: −544 B of 60,809 with esbuild's
  `--minify-identifiers`. QuickJS's debug strip (`JS_STRIP_DEBUG`) already
  leaves out the name of every local, argument and captured variable. What
  the atom tables still hold (10.6 KB) is property names, the names of
  globals, strings, and each function's own name, which is all an error
  inside the interpreter has to say where it was (stripped bytecode has no
  lines). `--minify-syntax` gives 34 B on the app prelude and drops a file
  whose value is a function.
- **Which compressor, were the bytecode stored deflated** ("Not done" above).
  The seven blobs there were before `graph/time.js`, each alone, as the
  parts read one by one need:

  | | Bytes | Saves |
  |---|---:|---:|
  | as it is | 60,809 | |
  | LZ4 (HC) | 41,406 | −19,403 |
  | deflate, zlib -9 | 33,182 | −27,627 |
  | zstd -19 | 31,959 | −28,850 |
  | deflate, zopfli | 31,318 | −29,491 |
  | brotli -q 11 | 29,825 | −30,984 |
  | LZMA, the best `lc`/`lp`/`pb` a blob | 29,624 | −31,185 |

  Deflate's reader is in the image twice already (the ROM's tinfl, pixie's
  for PNG). LZMA's best is 1.7 KB under zopfli's deflate before a decoder
  the image does not have (not built: a few KB of code, and LZMA decodes
  several times slower than inflate); brotli's decoder brings a 120 KB
  dictionary and zstd's is tens of KB. So deflate, from zopfli: the same
  format, 1.9 KB smaller than zlib's for nothing on the frame. One stream for
  all seven would be 2 KB less again (29,361) and inflate all of it for any
  part.
- **What a deflated blob holds in RAM**: nothing after it is read. QuickJS
  copies a function's bytecode into its own heap as it reads it
  (`JS_ReadFunctionBytecode`; only `JS_READ_OBJ_ROM_DATA`, which FrameOS does
  not pass, runs it from the buffer it was given), and makes its strings and
  atoms anew. A context holds its own copy of what it loaded today, whatever
  the image stores. Deflated, the read needs the blob inflated for its
  duration, 28 KB for the core, and the deflated bytes are read from flash
  where they lie. In the prototype the inflate itself (pixie's, a SenseCAP)
  was 10.2 ms for the app prelude, 17.8 ms for the core and 1.7 ms for the
  scene prelude (medians of 33 starts or more); the ROM's tinfl was not timed
  (it is in the next section).

---

# The link order names newlib's and cJSON's objects too: −5,504 (2026-12-26)

The order had FrameOS's own five archives and left everything else where the
linker puts it, after them. Its own code calls a few of those others from
everywhere: newlib's `__errno` was 256 long calls in main's image, libm's
`roundf` 186, then `memchr`, `strstr`, `gpio_set_level`, cJSON's builders,
`heap_caps_get_free_size`, `pthread_mutex_lock`. Such a function stands at
one end of 1.5 MB of callers, and each call past 512 KB is six bytes.

- **`NEAR_ARCHIVES`** (`tools/link_order.py`): `optimize` may move the
  objects of newlib (`libc.a`, `libm.a`), cJSON, the GPIO driver, the heap,
  pthread and the VFS like FrameOS's own, and the order names where they
  stand: 164 of them in the file now (libm 83, libc 68, the rest 13).
- **Never an object ESP-IDF's linker script places itself.** `sections.ld`
  names the objects whose code it sends to IRAM or keeps out of flash's rule
  (`*libheap.a:multi_heap.*(...)`), and a line of the order ahead of that
  rule would take the code for flash. `optimize` leaves those objects where
  they are, and `link_order.py verify` (new, run by `ci_build_image.sh` after
  the build and before the image is taken) fails a build whose order names
  one. The IRAM, DRAM and RTC sections of the image are byte for byte the
  size they were.
- **Their own calls out of flash go through the islands around them.**
  `veneer_calls.py` counted every ESP-IDF object as part of the block after
  FrameOS's own and sent its calls to ROM and IRAM through island d, in the
  middle of that block. One the order names stands among FrameOS's code now,
  up to a megabyte from d: it is counted where the order puts it and calls
  through the nearest of islands a to c, like its neighbours (−256 of the
  total).

The S3 generic image, against main 04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| main's order computed again, the five archives as before | 3,411,872 | +64 |
| the order with the seven more archives | 3,406,560 | −5,248 |
| and their calls through the islands around them | 3,406,304 | −5,504 |

Calls between functions in flash that are still long: 4,925 → 3,278. The
file is the second order `optimize` wrote, from the build of its first: the
first was −5,264, the same within what the model sees. With the two changes of the same day that make
more calls shrinkable (the shell's calls through the islands, −3,216, and
the Wi-Fi libraries' and newlib's code free to shrink, −13,984) the three
together are −22,960, 256 more than their sum: libm's calls, which this
order brings near, could not shrink before.

Measured and not done: an order computed again from that combined build was
480 bytes worse than this one carried over, so the file is the one from
main. lwIP, mbedTLS and the drivers call into FrameOS's code from too few
places to move (their long calls are 620 of the 3,278). And the libraries
that come built (the Wi-Fi libraries, the rest of newlib) calling ROM and
IRAM through island d, for their objects that are all flash's, tried on
that combined build: 129 calls made short and the image 336 bytes bigger,
because the veneers they alone use are kept for them.

# The scene host and the event loop, said shorter: −2,256 (2026-12-26)

`single_scene_host.nim`, `event_loop.nim`, `ui/events.nim` and
`frame_page.nim`: the same kind of change as "The embedded entry points,
said once", in the modules the ESP32 shares with the browser's preview. They
stay Nim. The S3 generic image, against main 04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| the host and the loop | 3,409,552 | −2,256 |

| What changed (the linker maps, by symbol) | Bytes |
|---|---:|
| **The host asks for one scene.** `getInterpretedScenes()` hands out a copy of the interpreter's whole table, and the host called it in nine places to look one scene up: `interpreter.loadedScene(id)` reads the table where it is. `windowScene` −179, `drawLockScene` −175, `takeWindow` −68, `buildForInput` −41, `loadedSceneListing` −31, and part of `ensureScene` below | −494 |
| `loadedScene` | +103 |
| **`ensureScene` has one way on**: its three endings (the scene that was covered, the one in a window, the one started) each applied the switch's state, put the layout on and built the payload of "open". One block and one tail, no proc of its own (it would be a frame under the app's `open`): 1,204 → 888 | −316 |
| **`put(key, "text")` and `put(key, true)`** for `put(key, newJString(...))` and `put(key, newJBool(...))`, 27 places in `event_loop.nim` (the built-in scenes' state, a scene's fields for its settings, the log lines): a node made and let go at each. `builtInScene` −228, `settingsWindows` −160, `settingsOf` −140, `process` −57, `layoutAround` −38 | −623 |
| `event_loop.put` | +44 |
| The same in `frame_page.nim`, 12 places: `pageFacts` −220, `framePage` −35 | −255 |
| `frame_page.put` | +89 |
| **`uiAction` has one way out**, and reading its target is `actionTarget`: it let the target's text, its two slices and the event go at each of five returns. 1,351 → 561 + 365 | −425 |
| **`carryPoints` and `walkedTo` have no closure** (`addPoints`, `sooner` are procs that take what they captured): the environments' type information and destructors | −113 |

- **Nothing a scene or a log reader sees changes.** `loadedScene` gives the
  scene `getInterpretedScenes()[id]` gave, nil where `hasKey` was false. The
  typed `put`s make the node the call made before.
- **The stack under a render**: nothing is added between a render and an
  app's code. `ensureScene` is on the way to an app's `open`, which is why
  its tail is a block and not a proc; `loadedScene` and `actionTarget`
  return before any scene runs.
- Two of the rows are under the 300 bytes this pass asks of a change
  (`frame_page.nim` −166, the closures −113). They are in because they are
  the idiom of the rows above them, and the closure in `carryPoints` was a
  block off the heap at every pointer move that replaced a queued one.

Looked at, not built:

- **One way out for `windowScene`** (49 destructor calls for 11 values) **and
  the loop's `selectScene`** (47 for 16), `settingsWindows` (35 for 17),
  `process` (34 for 13), `deliverInput` (32 for 14): about 12 bytes a call,
  200 to 450 bytes each, for nesting the procs that decide what an event
  does. `windowScene`'s early returns stand before `makeRoom` and
  `startScene`, which run an app's `close` and its start: a proc for the
  part before them would be a frame on that path.
- **`host.sceneId == some(sceneId)`**: an `Option` made to be compared, the
  id copied into it and let go. Five places, about 60 bytes each.
- **The closures of `newEventLoop`, `start` and `setWindowed`**: the
  callbacks the loop and the layouts keep.
- **`ui/events.nim`'s kept UI state** (`entry["focus"] = newJInt(...)`, the
  module's one run of JSON built key by key) is the plane's, between pulls:
  not in the firmware.
- **`input_state.nim`** reads an input's fields by a table already
  (`readFields`), and **`scene_rhythm.nim`** builds its two log lines once
  each.

# The graph interpreter's bytecode, deflated: −20,208 (2026-12-17)

The graph interpreter is six files of QuickJS bytecode, the core and five
parts: 46,348 B, the largest thing in the image that is neither code nor a
font. `tools/prelude_bytecode.nim` writes each deflated by itself now, as it
wrote the system apps' ("The scene switcher as a system app"), and an
interpreter's start inflates the files it reads with the ROM's tinfl
(`runtime.nim` `imageInflated` over `fos_inflate_image`: one door for both).
The S3 generic image, against main cb606cfcc:

| | Image | Δ |
|---|---:|---:|
| main | 3,396,592 | |
| the interpreter's files deflated | 3,376,384 | −20,208 |

| By module (the linker maps) | Bytes |
|---|---:|
| `assets/prelude_bytecode.nim`: the core 28,513 → 15,343, the parts 3,735 → 2,237, 3,336 → 2,053, 4,082 → 2,585, 2,727 → 1,800 and 3,955 → 2,446 | −19,856 |
| `system/apps.nim`: the switcher's bytecode 9,979 → 9,480 by the encoder below, and its own inflate proc gone | −607 |
| `js_runtime/runtime.nim`: `imageInflated`, and the refusal of a file that did not inflate | +216 |

- **The encoder is the host's zlib where there is one.** zippy's best is
  27,922 B for the six files and zlib's level 9 is 26,464, the same format
  5 % smaller. The tool loads libz when it runs (`std/dynlib`: no header and
  no package, it is in the build image and on a developer's machine), takes
  the smaller of the two and has zippy read the result back before it goes
  into the image. zlib's other memory levels and strategies are worth 146 B
  more and were left. zopfli would be about 5 % under zlib again (31,318
  against 33,182 on the seven blobs of the section above: some 1.5 KB here)
  for a package in the build image, which is not added.
- **What a start pays, measured by itself.** An Elecrow CrowPanel Advance
  7.0" (S3 at 240 MHz, 8 MB of PSRAM, an 800x480 LCD), two images that log
  the time around each file as it is read, main's and this one's, four
  sample diagrams switched to and from; medians of 33 reads of the core and
  24 of a part:

  | | Inflate | Read and run, main → this |
  |---|---:|---:|
  | the core (15,343 → 28,513 B) | 13.3 ms (11.9 to 21.0) | 22.1 → 22.4 ms |
  | a part (`draw.js`, 2,237 → 3,735 B) | 2.6 ms (1.6 to 3.5) | 4.7 → 5.1 ms |

  So a graph's interpreter starts 13 ms later with the core alone (about
  half the sample diagrams), 16 with one part, and by the parts' sizes 26
  with all five. The inflated bytes read and run as the ones in flash did.
  It is paid where an interpreter starts: a scene switched to on a frame
  that stays awake, and every render of a graph on a deep sleeper or a board
  that lets its interpreter go between renders. A scene that is one app
  reads none of these files.
- **A whole render does not show it.** The same scenes on the three images
  without the logging (main, this, this with the link order written again),
  medians of five or six: the Analog clock face's start 2,644 / 2,630 /
  2,590 ms and its next render 1,566 / 1,564 / 1,522, the Render Counter's
  render 1,153 / 1,133 / 1,158. Two builds of the same code stand 1 to 3 %
  apart by where their functions land (the two logging images were 1.3 %
  apart on renders that read no file), which is more than the inflate.
- **RAM**: the file being read, inflated, as one block in PSRAM (28.5 KB for
  the core, then a part at a time) and tinfl's state (11 KB) for the call.
  Nothing after: QuickJS copies what it reads into its own heap ("What a
  deflated blob holds in RAM" above).
- **Not done: the two preludes** (the app's 16,955 → 8,192 B and the scene
  context's 1,575 → 1,027: −9.3 KB). Every interpreter of every scene reads
  them, so every start would be about 9 ms longer by the rate measured here
  (0.47 ms a KB inflated; the 1.5 to 2 ms of "Measured, needs a decision"
  was a guess from x86). The same door, and a decision of its own.
- A host run from the bytecode (`-d:frameosPreludeBytecode`) needs no
  `fos_inflate_image` of its own any more: off the ESP32 `imageInflated` is
  zippy's.

---

## What the bytecode said and nothing read: −2,288 (2026-12-30)

QuickJS compiled with no debug info leaves out a local's name. Two things it
still writes are read by nothing on a frame: for each local, the next one of
its scope, which the compiler and a direct `eval` follow, and the names of a
module's own variables, which are found by their index. `prelude_bytecode.nim`
walks every script's bytecode already (the check of what the firmware reads),
and writes the two as none (`withoutUnread`). A name nothing else in the
script names is written empty in its table, so the names after it keep their
numbers and the code is not touched.

| | Deflated before | After |
|---|---:|---:|
| scene settings | 26,745 | 25,681 |
| scene switcher | 13,067 | 12,651 |
| the graph interpreter's six files | 28,113 | 27,507 |
| status screen | 5,742 | 5,590 |
| the two preludes (not deflated) | 18,362 | 18,318 |
| **the image**, against main 6c96ac5d4 | 3,272,576 | 3,270,288 |

- What it costs: a system app that read one of its module's variables before
  it was set would say "lexical variable is not initialized", without the
  variable's name. The names of functions stay (−734 more): an error's stack
  and a component are known by them.
- A script with a direct `eval` in it stops the tool: such a function keeps
  its locals' names, and reads the scopes.

# The embedded entry points, said once: −6,256 (2026-12-26)

`embedded_main.nim` and `embedded_runtime.nim` are the Nim behind the
firmware's C: fifty-five `fos_nim_*_impl` procs that each catch what the
runtime raised, two renders that differ in where the picture goes, six
packers that check the buffer they were handed. What they said twice they
say once now, and the modules stay Nim. The S3 generic image, against main
04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| the entry points | 3,405,552 | −6,256 |

| What changed (the linker maps, by symbol) | Bytes |
|---|---:|
| **One handler where a boundary had two.** Fifteen `try`s ended in `except Defect as e: log("X failed (defect): " & e.msg)` and `except Exception as e: log("X failed: " & e.msg)` with the same lines after; they end in one `except Exception: failed("X")` now (`embedded_runtime.failed`, which says "(defect)" when it is one and answers whether it was, for the four that collect only then). Ten entry points −146 to −178 each, `fos_nim_tick_impl`, which has two, −301, and `fos_nim_load_tz_data_impl` −156; the two renders' are in their row | −2,037 |
| `failed` | +155 |
| **The two renders share their start and their end** (`beginRender`: the stale request, the decode budget, the palette, the probe; `renderDone`: the count, the render line, the reserve; `handBack` for the buffer of one that failed, where the three ways the second one fails are one now): `fos_nim_render_impl` 1,990 → 609, `fos_nim_render_alloc_impl` 2,509 → 1,202 | −2,688 |
| `renderDone` 981, `beginRender` 122 | +1,103 |
| **A packer's size check is one call** (`sized`, not inlined: the six packers are -O2, where a `&"..."` line written out was 120 to 190 bytes each) | −994 |
| `sized` | +142 |
| The strings of the lines that are gone | −728 |
| `loadScene`: the desktop's branch is a proc (`loadBesideWindows`), so the common path stops repeating its cleanup at every way out: 1,702 → 784 + 776 | −142 |
| `setSceneCatalog`: the index is parsed in `readIndex`, the loop has no `continue` and the proc one way out: 2,312 → 1,804 + 215 | −293 |
| `sceneInfoJson`: one `addScene` for its two loops: 1,606 → 1,124 + 235 | −247 |
| `selectScene` and the desktop's check ask for one scene (`interpreter.loadedScene`) where `getInterpretedScenes()` handed them a copy of the whole table | −98 |

Symbols that moved 90 bytes or more. The rest of the 6,256 is the objects
around them: what moved leaves 103 fewer calls long.

- **Nothing a log reader sees changes**: every line says what it said, a
  Defect's with "(defect)", and what ran after each handler runs after it
  (`GC_fullCollect` on a Defect alone, where it was). No bench tool, firmware
  C or doc reads the lines.
- **`copyPacked` is gone**: nothing called it, and the linker had dropped it.
- **The stack under a render**: `beginRender` returns before the scene runs
  and `renderDone` starts after it, so nothing stands between a render and an
  app's code that did not, and the two entry points' frames hold fewer
  locals.

Looked at, not built:

- **The four handlers with no twin** (`set rotation failed`, `repack failed`,
  `idle work failed`, `open home failed`): 45 bytes each through `failed`,
  which would add "(defect)" to their line in a Defect's case. Left as
  written.
- **The three `... ignored, does not parse` handlers** (colors, the event
  map, the palette): a helper for them measured 50 bytes.
- **One wrapper proc for every entry point**, taking the body as a closure:
  not built. A handler is 40 bytes now (a call and the answer), and a
  closure is an environment and an indirect call at each site.
- **`mergePersistedSceneState`'s loop over a state's keys**: such a loop is
  250 to 300 bytes where it is written (std/json's `pairs`, inlined), and
  there is one here. A proc for it would be one for one site.

---

# The interpreter, said shorter: −2,784 (2026-12-26)

`interpreter.nim` is the scene host's largest module (47,885 B in the
image). Four things it wrote out wherever it needed them are procs now, and
it stays Nim. The S3 generic image, against main 04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| the interpreter | 3,409,024 | −2,784 |

| What changed (the linker maps, by symbol) | Bytes |
|---|---:|
| **A state that takes another's keys is one loop** (`setAll`). `for key, value in a.pairs: b[key] = value` stood in five places, and each was std/json's `pairs` written out with its check that the table kept its length: `startLayout` −697 (with the line below), `renderEmbeddedScene` −290, `unwornLayout` −273, `wornState` −265, `runGraphScene` −240 | −1,765 |
| `setAll` | +288 |
| **`wornState` is a proc, not a closure of `startLayout`**: a closure made that proc keep its arguments in an environment off the heap, at every layout started | in the 697 |
| **A pointer's route reads the event where it is.** `routePointer` and `keysTake` began with `let event = context.event` and `let payload = context.payload`, a copy of a string and a count on a ref, let go again at each of their ways out; they read `context` now. The press a UI over a scene takes (`uiPresses`) is `uiTakes`, called before any scene hears of the event: `routePointer` 1,604 → 1,070, `keysTake` 1,435 → 1,248 | −721 |
| `uiTakes` | +310 |
| **A scene asks for a render in one call** (`askRender(due)`): `rhythmMarkDue(x)` and `sendEvent("render", %*{}, eoScene)` stood in eleven places. `runEvent` −158, `runEventInner` −58, `runEventApps` −58, `keysTo` −48 | −322 |
| `askRender` | +56 |
| **The scene reader sets a text field in one call** (`text(into, s, i)` for `into = readText(s, i)`: nineteen branches of its `case`s, each a temporary, a check and a sink): `readField` −204, `readSettings` −79, `readOption` −52, `readEdge` −32, `readScene` −31 | −398 |
| `text` | +34 |

- **Nothing a scene sees changes**: the same statements run in the same
  order. `context.event` and `context.payload` are set when an
  `ExecutionContext` is made and by nothing after, so reading them later in
  a proc reads what the copy held.
- **The stack under a render**: `setAll`, `askRender`, `uiTakes` and `text`
  are called and return before any app's code runs (`uiTakes` asks the UI's
  C where a press is, and runs no handler), and `routePointer`'s and
  `keysTake`'s frames hold two locals fewer. The test of that name counts
  what it counted.

Looked at, not built:

- **One way out for the procs that repeat the most cleanup**:
  `renderEmbeddedScene` writes 49 destructor calls for 19 values and
  `runEvent` 35 for 16, about 12 bytes a call. 300 bytes each at best, for
  nesting the two procs of the module that most need reading.
- **`startLayout`'s other loop** (the carried state, only the keys the new
  state has not): one site, so a proc for it saves nothing.
- **The comparisons of `context.event` with a name** (ten in the module):
  about 20 bytes each as written; an event's `EventId` read once would be a
  field on every context for 200 bytes.
- **The closures of `initGraph` and `initInterpretedApp`**: they are the
  callbacks an app keeps (`reload`, `getDataNode`, `execNode`), and their
  environments are what they are for.

---

# The error flag a word, and zeroes the compiler can see: −48,336 (2026-12-17)

Two things Nim writes thousands of times in its C, each a few bytes longer
on the S3 than it has to be, and neither visible in any one module's size.
Both are taken care of in `components/frameos_nim/fos_nimbase.h`, which
`build_nim.sh` puts at the end of Nim's own `nimbase.h`: the generated C is
as Nim wrote it, and the image reads it through two macros.

- **The check after every call that can raise**, `if
  (NIM_UNLIKELY(*nimErr_)) goto`, loads a `bool`: `l8ui`, three bytes, where
  a word is `l32i.n`, two (on RISC-V, the S31, four and two). 22,057 checks
  in the C, 17,199 of them left after `drop_nim_dead_checks.py`. The
  flag is a `uint32` now (`src/embedded/patched_excpt.nim`, Nim 2.2's
  `system/excpt` with that one change, `patchFile`d like the others) and
  `NIM_UNLIKELY`, which the generated C uses for this check and nothing else
  (`build_nim.sh` stops the build if that changes, or if the flag is not a
  word), reads all four bytes. The compiler still writes `NIM_BOOL*
  nimErr_` and `*nimErr_ = NIM_FALSE`: that clears the low byte, the only
  one a raise ever sets (`nimInErrorMode = 1` where Nim had `inc`).
- **A zeroing of a size known when compiling**, `nimZeroMem((void*)(&T1_),
  sizeof(T))`: Nim writes one before a variable it cannot prove is written
  first (2,291 calls in the image, 431 of them for a 4-byte `ColorRGBX`, 281
  for a `JSValue`). `nimZeroMem` is an inline proc over memset, but GCC at -Os
  left the calls, ten bytes or so each, and could not see that what was
  zeroed was overwritten on the next line. The macro gives a constant size
  to memset itself, four bytes at a time up to 16 (GCC turns a memset of
  more than a few words into a call at -Os), so a dead zeroing is gone and a
  live one is stores. A size known only at run time still calls Nim's.

The S3 generic image, against main 9c6fe741e:

| | Image | Δ |
|---|---:|---:|
| main | 3,314,208 | |
| the two macros | 3,265,872 | −48,336 |

Each by itself, measured on main 5b62e1dd2 by editing the generated C (the
same code the macros give): the flag a word −12,192; then the zeroing, up to
16 bytes as stores −29,888 and every larger constant size to memset −4,800
more. By module (the linker maps): pixie's `images` −8,742 and `paths`
−6,583 (both -O2: a raster loop that zeroed a colour each pixel), the bridge
`app_runtime.nim` −5,537, pixie's `blends` −2,668, `utils/text` −1,997,
`utils/image` −1,818, pixie's `svg` −1,762, `ui/layout` −1,690,
`interpreter.nim` −1,581, every other Nim module a little.

- **Stack**: the frames of the image's functions add up to 5.4 KB less (243
  of 14,000 changed, 55 of them grew, by 16 bytes mostly; `jpeg.buildImage`
  656 → 128, `images.drawSmooth` 496 → 240). Of the render's path,
  `runEvent`, `imageFromJsx`, `fillPath`, `strokePath`, `renderSvgFrame`
  shrank and `renderSvg` and `ui/layout`'s `emit` grew by 16.
- **Checked on the host**: 117 Nim suites (`utils`, `ui`, `js_runtime`,
  `system/apps`, the interpreter's, the graph interpreter's corpus) built
  with the patched `excpt`, `--exceptions:goto` and the header appended to
  `nimbase.h` pass. Two of them (the TLS client and the local network
  policy) import std/deques, whose `unlikely` is a `NIM_UNLIKELY` of a
  comparison: they pass with the zeroing alone, and would stop a firmware
  build (`build_nim.sh` checks that the flag is the macro's only use).
  `test_esp32_nimbase.py` holds the two macros to C shaped like Nim's at
  -O0, -Os and -O2, every size of zeroing with guard bytes around it.
- Not done: the `=wasMoved` hooks of simple types (a nil store, called out of
  line 321 times) inlined the same way were −2,848, but only by rewriting
  the calls in the generated C.

---

# libm's names are the functions, not their errno wrappers: −1,856 (2026-12-26)

newlib's `pow`, `sqrt`, `log` and their like are two functions each: the
arithmetic (`__ieee754_pow`) and, under the public name, a wrapper that calls
it and then looks at the argument and the result again to set errno. On the
S3 that looking is soft-float: after every `sqrt` an `__unorddf2` and an
`__ltdf2`, around `pow` twelve calls (three compares with zero, six
`finite`). Eighteen of them were in the image, 1,805 bytes with the
`finite` and `nan` they alone used.

Who calls them is in the map's cross-reference table: QuickJS's `Math`,
pixie's paths and paints, the color and layout modules, `math.nim`, chrono,
the mixer, the piezo and the input rules. No ESP-IDF object does. None of
them reads errno after (QuickJS's one `errno` is an include; the Nim modules
that read it are the file ones), so the wrapper's work was for nobody.

The link gives the names to the functions (`FOS_LIBM_NAMES` in the project's
CMakeLists.txt, one `--defsym` each), and the wrappers are not linked.
A newlib without one of the functions fails that link by name.

| | Image | |
|---|---:|---:|
| Before (main `04a716636`) | 3,411,808 | |
| The eighteen names linked to their functions | 3,409,952 | −1,856 |

22 objects of libm are gone from the map (the wrappers, `finite`, `nan` and
their float twins), 1,805 bytes, and nothing else changed by more than 20.
Beside the newlib whose calls the linker shortens (the section on the Wi-Fi
libraries' and newlib's calls) the wrappers are 1,509 bytes, and a relink of
that tree with the link order as it was written measured −848: the order
names the wrappers' objects, and 56 calls became long where the code after
them moved, until the order is written again.

**Is it the same number?** newlib itself is asked, as for the formatter:
`main/tests/libm_names.c`, built with the firmware's compiler against the
toolchain's newlib and run under ESP-IDF's QEMU, calls every name and the
function under it on the values where a wrapper has a branch (zeros, ones,
infinities, NaN, the ends of each domain, where `exp` overflows and
underflows, odd and even integers, subnormals; for two arguments every pair
of them) and on random ones. 40,029,865 pairs in the long run: all the same
bits, but for three where both are NaN of opposite sign (`log`, `log10`,
`sqrt` of minus infinity), which no caller can tell: QuickJS keeps one NaN
and the formatter writes no sign for one. The firmware job's QEMU leg runs
the short form (429,868 pairs, two seconds) on every build, so a toolchain
whose wrappers do more refuses the image. With one name pointed at the wrong
function on purpose (`sinh` at `__ieee754_cosh`) the program counts 13,073
different.

Left as they are: `sqrtf` (the toolchain's libm has no function under its
wrapper to name), and every chip but the S3 (their newlib was not asked).

---

# Five passes off: −11,392 (2026-12-18)

GCC's -Os still runs passes that are about speed, and on the S3 five of them
cost bytes in code no loop waits on. Measured one at a time over the Nim
runtime's 167 modules that are not -O2 (each module compiled alone, its code
and literals counted with every call as three bytes, against −Os as built):

| Flag | Bytes |
|---|---:|
| `-fno-tree-tail-merge` | −2,879 |
| `-fno-forward-propagate` | −2,345 |
| `-fno-move-loop-invariants` | −1,678 |
| `-fno-tree-dominator-opts` | −1,356 |
| `-fno-caller-saves` | −1,162 |
| the five together | −8,403 |
| `-fno-tree-sra` (not taken: 220 more calls, slower) | −3,600 |
| `-fno-guess-branch-probability` (not taken: the five with it are −7,861) | −1,115 |

Every other pass tried costs bytes when turned off (`-fno-gcse` +12.2 KB,
`-fno-tree-vrp` +14.2 KB, `-fno-split-wide-types` +17.6 KB,
`-fno-reorder-blocks` +7.4 KB, `-fno-if-conversion` +2.4 KB, `-fno-ivopts`,
`-fno-tree-coalesce-vars`, `-fno-trapping-math`, `-fno-ipa-modref` +1 to
2 KB) or nothing (`-fira-region=one`, `-fno-shrink-wrap`, `-fno-ipa-ra`,
`-fconserve-stack`, `-fno-math-errno`, `-fno-schedule-insns2`).

They are `FOS_COLD_OPTIONS` in the project's CMakeLists.txt, given to the
Nim modules that are not in `FRAMEOS_NIM_HOT_MODULES` and to `main`, on the
S3 alone. The -O2 modules, QuickJS, the display drivers (it8951.c has an
-O2 function) and ESP-IDF keep every pass. The S3 generic image, against
main 930adbe62 (the error flag a word and the zeroing, above):

| | Image | Δ |
|---|---:|---:|
| main | 3,265,984 | |
| the five passes off | 3,254,592 | −11,392 |

Before that change (main 9c6fe741e) they were −12,624. By module then (the
linker maps): `app_runtime.nim` −1,894, `interpreter.nim`
−666, `utils/image` −653, `ui/layout` −532, `utils/text` −509, pixie's `svg`
−460, system −445, `embedded_runtime` −408, pixie's `webp` −389,
`embedded_main` −367, `fos_cloud.c` −312, `event_loop` −301, `fos_client.c`
−219, every other module a little; pixie's `paths` +216 (an -O2 module whose
calls moved). On ESP-IDF's lwIP, mbedTLS, wpa_supplicant and NimBLE the same
five were −3,072 more; not taken, as their code is IDF's to tune.

**The loops marked hot keep the five (2026-12-18, +320).** A proc marked
`{.hotLoop.}` (the panel packers in `embedded_main.nim` and
`utils/palette_pack.nim`, the colour fit in `utils/asset_colors.nim`,
`utils/panel_damage.nim`) is compiled at -O2 by GCC's optimize attribute in a
module built for size, and an explicit `-fno-` on the command line holds
inside such a function: with the five off, those loops lost loop-invariant
motion and the dominator optimizations. On the reTerminal E1002, the probe on,
two passes each in turn: the colour fit of a picture 75 → 82 ms, its dither
and pack 516 → 538 ms, the base benchmark 126–128 → 133 ms. The attribute
names the five again now (`frameos/hot_loop.nim`, one constant for the four
modules; `test_esp32_hot_loops.py` holds it to `FOS_COLD_OPTIONS`): 3,241,296
→ 3,241,616 bytes, the fit 75 ms and the pack 516 ms again.

---

## The calls the compiler writes in the shell, through the islands: −3,216 (2026-12-26)

The shell's and the display component's calls to ROM and IRAM go through
veneers by a header that renames them (`main/fos_veneers.h`). A header
renames what the source names. A `= {0}` is a `memset` the compiler writes, a
64-bit division `__divdi3`, a `double` a soft-float helper, and none of them
has a name in the source: 1,100 calls from `libmain.a` and 440 from
`libframeos_display.a` were still six bytes each, 186 + 75 of them `memset`,
106 + 23 `__divdi3` (a microsecond clock divided by 1,000), 63 + 48 `memcpy`,
the rest mostly `__floatunsidf`, `__floatsidf`, `__divdf3`, `__divsf3`.

`tools/veneer_calls.py` renames such calls in the objects of the Nim runtime
and QuickJS, to the nearest of islands a, b and c. Now it is given the shell,
the display component and monocypher too (one line of the project's
CMakeLists.txt): 5,307 calls in 224 objects go through the islands, where
4,157 in 118 did, and the calls out of flash that stay long are 4,931 of
6,021. An object with IRAM code keeps its direct calls, as before: in the
shell `fos_touch.c`, `fos_codec.c`, `fos_mic.c`, `fos_buzzer_pcm.c` and
`fos_restart.c` (checked in the archive after the build: no island's name in
them); the display component has none.

| | bytes | of the slot |
|---|---:|---:|
| main (04a716636) | 3,411,808 | 94.65 % |
| this | 3,408,592 | 94.56 % |

A veneer is a jump more per call (`l32r a9; jx a9`). None of these files is
a frame rate's loop (those are the -O2 Nim modules, `quickjs_hot.c` and
`fos_rows.c`, which keep their direct calls by `FOS_VENEER_KEEP`); the
callers with the most are `fos_client.c`, `fos_cloud.c`, `fos_console.c` and
the AMOLED driver's setup. The one per-sample caller is the buzzer's level
filter (`fos_piezo.c`, a float division at 24 kHz at most): 24,000 jumps a
second. Not run on a board.

What is left out of flash's reach: the -O2 modules and `quickjs_hot.c` (kept
direct on purpose, 1,300), the Wi-Fi and Bluetooth blobs (`libnet80211.a` 519,
`libpp.a` 246, `libbtdm_app.a` 238, `libphy.a`: prebuilt archives outside the
build's components, with IRAM code by linker fragment), lwIP's 354 and
newlib's own 173.

**Measured and not done: lwIP through island d.** `liblwip.a` holds two
members named `sntp.c.obj` (lwIP's and ESP-IDF's), and the tool leaves an
archive alone when two of its members share a name, because neither the order
nor `ar` can tell them apart; `libefuse.a`, `libhal.a` and `liblog.a` are the
same. Skipping only the two members and renaming the other 91 sent 401 more
calls through island d, and the image grew by 400 bytes (3,408,992): the
order then names lwIP's objects in the block after FrameOS's own, the block
grows from 571 to 650 KB, and 403 calls across it go long.

# The SVG reader's keywords are lists, its shapes one way in: −7,696 (2026-12-26)

pixie's `fileformats/svg.nim` was the biggest reader in the image, 58,240
bytes of it. It reads and draws what it did. Five places where the code was
bigger than what it does are written shorter, in Nim with its checks on:

| | svg.nim's object |
|---|---:|
| A keyword is a word of a list: font sizes and their units, font weights, line caps and joins, font styles, text anchors, baselines, the named entities, a `<text>`'s children | −2,735 |
| The shapes share one read of their properties and one place that adds the element, and an element's name is read once | −3,887 |
| A `<text>`'s glyphs are added where they go, not handed back in a seq | −1,749 |
| A `transform`'s name and numbers are read once for its four functions | −756 |
| A product of two matrices takes them by address | −1,203 |

Each as it was made, on the module's object as the firmware compiles it:
74,167 → 63,816 in all, its code −7,687, its constants −852 and its literal
pools −1,812. A pool names an address once a function and the link keeps one
of each, so the image's number is the smaller one:

| | bytes | of the slot |
|---|---:|---:|
| main (04a716636) | 3,411,808 | 94.65 % |
| this | 3,404,112 | 94.44 % |

- **Keywords.** A `case` of strings is a hash of the value, a jump on it and
  a comparison with each literal, and a literal is a header, its text and
  the address of both: about 40 bytes a keyword. `wordIndex("butt round
  square inherit", value)` is one list and one loop for all of them, and
  where the words stand in an enum's order (`LineCap`, `LineJoin`,
  `SvgTextAnchor`, the element names in `SvgTag`) the index is the value. An
  element's name was compared again for the shapes that can move, for a
  `<defs>`' children and inside the shapes; `svgTag` reads it once.
- **Shapes.** `<line>`, `<polyline>`, `<polygon>`, `<rect>`, `<circle>`,
  `<ellipse>`, `<path>` and `<image>` each read their properties and added
  their element in a branch of their own, a `<rect>` with a second copy of
  its properties. `parseSvgNode` reads the properties, `parseSvgShape` gives
  the path, one line adds it.
- **Text.** `parseSvgText` handed back a seq of paths with their properties
  for its one caller to make elements of. It adds them itself.
- **Transforms.** `matrix(`, `translate(`, `rotate(` and `scale(` each cut
  their own numbers out of the text and had their own refusal. The name is
  found in a list and the numbers are split once.
- **Matrices.** vmath takes a `Mat3` by value: 36 bytes copied for each side
  of a product, 40 products in the module. Two procs of the module take them
  by address and make the same product.

**The parse is as fast as it was**, which the first version was not: a list
is walked where a hash jumped. Main's reader and this one parsing pixie's
fifteen test drawings turn by turn in one process on the host (built -Os,
the least of 60 runs each): 7 to 19 % more time a drawing as first written,
and from 2.4 % less (the tiger) to 5 % more, 0.9 % less over the fifteen,
with an empty value answered before any walk (most attributes of most
nodes) and the names of a drawing's many elements first in their list. Not
timed on a board.

**Held by**: `tests/test_svg_words.nim` (new: the keywords and what is
refused, transforms by where a square lands, every shape, an `<image>`),
which passes on main's reader too; and before the change went in, 9,330
drawings (pixie's fifteen test SVGs and ten written for the purpose, each
with a byte, an attribute's value, an element's name or a piece of it
changed) read and drawn by both readers, again over the parse before and
again with late paths: the same pixels or the same refusal, word for word,
for every one.

**Looked at, not built:**

- `SvgProperties`' hooks (`=copy` 703, `=destroy` 788, `=sink` 664, `=dup`
  443 in the image, a field at a time): its plain values as one object inside
  it would be copied as a block, about −1.1 KB, for thirty accessors over a
  type the UI's rasterizer reads too.
- The five entities the markup reader names (`readEntity`): −130 as a list.
- A `<rect>`'s arithmetic in single precision: it would move a corner by a
  rounding.

# ESP-IDF's calls through island d: −10,400 (2026-12-18)

What #1210 did for the Nim runtime and QuickJS, done for ESP-IDF's own
archives and the toolchain's libm: their calls to ROM and IRAM (`esp_log`,
`memcpy`, `free`, the soft-float helpers, FreeRTOS's critical sections) were
six-byte L32R + CALLX8 pairs, 11,497 of them in the image counting
FrameOS's, and each one an object makes to a function in island d's list
is a three-byte CALL8 to a veneer now. `tools/veneer_calls.py` does it in
the same step before the link, with three more rules:

- **What runs from IRAM keeps its calls.** An object is left as it is when
  it has IRAM code of its own (`.iram1`) or when `sections.ld`, the linker
  script ESP-IDF generates for the build, puts any code of it anywhere but
  flash: a whole archive (`*libfreertos.a:`), an object or one function of
  it (`*libheap.a:tlsf.*(.literal.tlsf_malloc ...)`). That is how ESP-IDF
  moves code into IRAM, so the list is the build's own. In the image, the
  IRAM, RTC and DRAM sections are byte for byte the size they were and no
  word of them names a veneer.
- **One island in the middle.** The link order gets the objects whose calls
  are renamed after FrameOS's own, in the order of the build's components,
  with island d in the middle of them (estimated from their code, 57 % of
  which survives `--gc-sections`): ESP-IDF's code that is renamed spans
  about 480 KB, so one island reaches all of it. Objects left alone stand
  where the linker puts them, after it.
- **libm in a copy.** The toolchain's `libm.a` (the multilib the link takes)
  is copied into the build as `fos_veneered/libm.a`, renamed there, and the
  link is given `-L` to that folder, which ld searches before the
  toolchain's for every `-l`: the link's own `-lm` takes the copy.
- Island d's targets are FOS_VENEER_IDF_TARGETS (`fos_veneer_island.h`): the
  227 functions outside flash that ESP-IDF's objects call four times or
  more, but for `setjmp`, `longjmp` and the assembly entries of FreeRTOS and
  the interrupt levels. A name nothing calls is dropped by `--gc-sections`.

The S3 generic image, against main 930adbe62:

| | Image | Δ |
|---|---:|---:|
| main | 3,265,984 | |
| ESP-IDF's and libm's calls through island d | 3,255,584 | −10,400 |

Against main 9c6fe741e (before the error flag a word) it was −10,432, and
from that build: 12,461 calls in 681 objects renamed before the link; the image's calls out
of flash 11,497 → 6,753. By subsystem: ESP-IDF misc −5,336, storage −3,038,
lwIP and HTTP −2,148, mbedTLS −1,779, Wi-Fi (`esp_wifi`, wpa_supplicant)
−875; FrameOS's own code +2,334, because ESP-IDF's objects now stand between
it and some of what it calls (its long calls 4,282 → 4,586), which the next
`link_order.py optimize` takes back in part. Placing the libm copy first,
beside QuickJS, was +496 more: not done. Every call through a veneer is one
taken jump longer, as #1210's are; nothing that ESP-IDF runs from IRAM, its
interrupt handlers and what they call, has one.
## The Wi-Fi libraries' and newlib's calls, shortened like everybody's: −13,984 (2026-12-26)

Found by counting what the linker left behind. A call is assembled as six
bytes (an L32R of the target's address and a CALLX8), and the linker makes
it a three-byte CALL8 where the target is within 512 KB and takes the L32R
and its literal out. In main's S3 image 4,111 direct calls still had a NOP
(`or a1, a1, a1`) in front of them where the L32R had been: the call made
short, and nothing taken out. 3,920 of them were in six libraries, and in
those every one of their calls: libnet80211 2,140, libm 1,119, libpp 498,
libc 135, libcoexist 24, libcore 4. In the map libm's and libc's code was
byte for byte the size of their objects': `__ieee754_pow` had 121 calls made
short and not one byte less.

**Why.** The linker moves code only where the assembler said it may: each
object has a table of its blocks (`.xt.prop`), and a block marked
NO_TRANSFORM keeps every byte. The Xtensa assembler marks the code between
two labels when their distance is written somewhere as a LEB128 number: a
`.long .L2-.L1` gets a relocation the linker follows when code moves
(`R_XTENSA_PDIFF32`), a `.uleb128 .L2-.L1` has none. What a C compiler
writes that way are the location and range lists of DWARF 5 debug info, and
`gcc -g` is DWARF 5 since GCC 11, so every function with a local variable is
marked. With the build's own compiler: `-g` and `-ggdb` mark the code,
`-gdwarf-4 -ggdb` (what ESP-IDF compiles its sources with), `-g1` and
`-gdwarf-2` do not. Two sets of libraries reach the link built elsewhere:
the toolchain's newlib (GCC 14, DWARF 5) and ESP-IDF's Wi-Fi libraries
(GCC 11, built with `-g` and stripped: the marks are all that is left of
their debug info). libphy and the Bluetooth controller were built by older
compilers and have no marks.

**What the build does.** `tools/relax_prebuilt.py` writes a copy of such a
library in which the marks are gone, and the link takes the copies: the
Wi-Fi libraries' through ESP-IDF's own `add_prebuilt_library`, defined again
at the end of CMake's `project()` (`tools/relax_prebuilt_libs.cmake`,
`fos_relaxed/`), newlib's from the directory libm's
veneered copy stands in, which the linker searches first. The copy is the
library with the flag words written over, the same size, member for member.
An object is changed only where all of this holds, and left as it is
otherwise:

- a compiler wrote it (its `.comment` says GCC). Hand-written assembly marks
  code for reasons of its own, as newlib's `strcmp.S` does: 5 objects of
  libc stay marked;
- it has no exception tables (`.gcc_except_table`), the one other place a
  compiler writes distances as LEB128, and one that stays in the image;
- every instruction in it that holds a distance (a branch, a jump, a call, a
  loop, an L32R) has a relocation, read instruction by instruction. No
  object of the six libraries failed this.

The debug sections of a changed object are left out of the link
(`SHF_EXCLUDE`): their lists would be wrong for code that moved. The symbols
stay, so a backtrace names the function as before. The S3 images only: the
mark is the Xtensa assembler's (the S31 is RISC-V), and the classic ESP32's
image was not built with it.

The S3 generic image, against main 04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| the six libraries unmarked | 3,397,824 | −13,984 |

By library, their code in the map: libnet80211 −7,754, libm −3,710, libpp
−1,761, libc −436, libcoexist −92, libcore −15. The NOPs are 11,757 of it,
the rest literals nothing reads any more and instructions the linker could
now write in their narrow form. 1,039 objects unmarked (libc 628, libm 347,
libnet80211 34, libpp 21, libcoexist 8, libcore 1). NOP and CALL8 pairs in
the image: 4,111 → 192, one of them in the six libraries (the others are in
code that is built from source, where the linker kept an alignment). 292 of
the bytes are IRAM, which is internal RAM (`.iram0.text` 114,071 → 113,779);
the data sections are byte for byte what they were.

**Is an unmarked object what the assembler would have written?** Held to the
assembler itself: every C file of this build, 1,524 translation units
(ESP-IDF, lwIP, mbedTLS, QuickJS, the Nim runtime's C, the shell), compiled
twice with the build's compiler and the assembler's own alignment, as the
libraries were, once with DWARF 5 and once with DWARF 4. The DWARF 5 object,
unmarked by the tool, is the DWARF 4 one in every section that is loaded,
byte for byte, in their relocations and in the property table, entry for
entry: 1,320 of the 1,320 that had a mark (the other 204 had no function
with a local, and no mark). So what the linker reads of an unmarked library
is what it reads of the same code built the way ESP-IDF builds its own.

In the linked images, 757 of the libraries' 1,198 functions disassemble to
the same instructions in the same order as before, their NOPs and the narrow
forms set aside and every address named by what it points at. The other 441
were not compared: objdump loses its place at the fill after a jump, which
these libraries have and the unmarked build has less of.

Left for later: libgcc and libstdc++ are marked too (42 and 76 objects the
tool would change) and have no call left long in the image. The classic
ESP32's image links the same two sets of libraries for its chip. And the
libraries built with `-gdwarf-4` upstream would make this step print
`0 objects unmarked` and cost nothing.

## The POSIX time zone rule in C: −2,384 (2026-12-30)

An ESP32 is sent its zone's changes (a slice of tzdata, `lib/tz.nim`) and
hands newlib the POSIX rule they give ("CET-1CEST,M3.5.0,M10.5.0/3"), so
that QuickJS's `Date` and the schedule agree with them. Making that rule was
2,817 bytes of Nim strings joined with `&`, `$` and `align`, and it was the
only caller of chrono's `calendar`, `weekday` and `daysInMonth` in the
image, 1,267 more. The rule is C now, `lib/fos_tz_rule.c`: the names, the
offsets, the two dates and which of the changes is standard time, written
into a buffer of 64 bytes. `posixTzRule` keeps its name and its tests and is
the Nim side: it finds the change in force and the two after it and hands
them over as values. Only an ESP32 asks for a rule, so the proc and the C
are in its build and the tests' (`hasPosixRule`): a Pi's binary, which had
none of the Nim, links none of the C.

Local builds of the 8 MB S3 image, against main f3035eb00:

| | Bytes | |
|---|---:|---:|
| main | 3,261,232 | 90.48 % |
| The rule in C | 3,258,848 | **−2,384**, 90.41 % |

CI's S3 image is the same to the byte. Its ESP32-S31 image: 3,648,720 on
main, 3,646,320 with the rule in C, −2,400.

By object: `lib/tz.nim` −2,463 (8,222 → 5,759), chrono −1,267 (2,167 →
900), `strutils.nim` −183 (`align`, which nothing else called),
`fos_tz_rule.c.obj` +1,534. Where the bytes were:

| | Before | After |
|---|---:|---:|
| `posixTzRule`: the changes kept in a seq, then the rule | 1,744 | 380 (the changes found) |
| `posixRuleDate`, `tzAbbreviation`, `posixOffset` | 1,073 | 1,534 (the C, all of the rule) |
| chrono's `calendar`, `weekday`, `daysInMonth`, `leapYear`, its `div` | 1,267 | 0 |
| `strutils.align` | 183 | 0 |

The draft compiled for the Xtensa before anything was wired in was 1,754 B
of object code against 4,069 B of Nim it would replace, less a glue put at
500: an estimate of −1.8 KB. The linker's relaxation took the C to 1,534.

**The same rule.** Before the Nim went, a differential test ran main's
`posixTzRule` (its Nim, verbatim) and the new one on the same tables (the
oracle is a copy of main's module, so the test is not in the tree):
57,492,290 comparisons, none different, 14,746,145 of them under
AddressSanitizer and UBSan, and 20,638,168 more with a board's 32-bit `int`
(the same test built for wasm32 with emscripten and run under node), none
different. Every day from 1970 to 2241 and every third day
from before the year 0 to 1970 as a change's wall clock, both ways round;
every minute of a day; the seconds about a midnight with fractions down to
1e-12; names of letters, digits, other bytes, none, and up to 78 long; offsets
at a quarter of an hour, at random and at both ends of 32 bits; times at
both ends of a 32-bit and a 64-bit `int`, NaN and the infinities; tables of
one zone, of three, and in no order. chrono's date for a time is kept with
its oddities: its first steps are on doubles (a time 1e-9 s under a midnight
is the next day's 23:59 there), a time before 1970 is counted from the year
0 as if that were 1970, and one before the year 0 is the month 0.

**A fuzzer that stays.** That test went with its oracle, and the names and
numbers of a zone are what a plane sent, so `lib/tests/fuzz_fos_tz_rule.c`
holds the C from here on, with no second rule beside it: changes of any
names, offsets and times, the rule and every name each in an allocation of
exactly its size under AddressSanitizer and UBSan (with the check of a
float's cast, which a day number past 32 bits would be). What is held: the
rule ends inside its 64 bytes, is made of the characters a POSIX rule has
and, where it was not cut at 63, has POSIX's form (the names, the offsets,
a month, a week of 1 to 5, a weekday of 0 to 6, a time of day); no change
gives no rule; and the same changes among other bytes give the same rule.
The backend suite builds and runs it on every pull request
(`test_fos_tz_rule_fuzz.py`: a million sets of changes plain and a million
under the sanitizers, 6 s), and where CI has no sanitizer it fails, it does
not skip. By hand before this went up: 30,000,000 sets under the sanitizers
and 200,000,000 plain, none failing (124 million rules of one name, 48
million with daylight time, 19 million cut at 63, 39 million none).

Eleven faults were put into the C one at a time to see what it finds. The
sanitizer build caught ten: a write with no end, the NUL at the 65th byte,
a name read one byte past, changes read that are not there, a refused rule
left half written, a weekday past 6, minutes past 59, a name with a mark in
it or of two letters, and the days with no end (the float's cast). The
plain build caught nine of those, all but the last. Neither catches the
smallest offset given a magnitude: its rule has POSIX's form, and what it
should be is `test_tz_slice.nim`'s to say, which it does.

**What it caps that the Nim let grow.** Four things, each where the two
were not held to be the same:

- A rule ends at 63 characters. The Nim's had no end (a name is as long as
  the slice says), and the firmware's glue cut it at 63 on its way to
  `setenv`.
- A change whose wall clock is 100,000,000 days or more after 1970 (where a
  JavaScript `Date` ends), or no number, gives no rule. The Nim went on for
  as long as its `int` held the day number (to the year 5,874,689 with a
  board's, further on a 64-bit host), then raised an `OverflowDefect`, and
  converted a NaN to an `int`, which C leaves undefined.
- Two offsets further apart than 32 bits hold give no rule. The Nim raised
  an `OverflowDefect` for them on a board, which the firmware took for no
  rule.
- An offset of −2,147,483,648 s gives no rule. On a 64-bit host the Nim
  wrote "<-59652314>" for it. On a board it raised an `OverflowDefect`:
  where the zone's name is not three letters, one the firmware took for no
  rule, and where it is, what the next paragraph says.

**A free of what nobody allocated, gone.** Found by the run with a 32-bit
`int`, where emscripten's `free` aborted. `posixOffset` began with `abs()`
of the offset, and for −2,147,483,648 that raises an `OverflowDefect` on a
board. Nim writes no first value into a proc's `result` where it sees the
proc write it before reading it, and it does not count a failed overflow
check as a way out: the generated C is `NimStringV2 result;`, the check,
`raiseOverflow(); goto BeforeRet_;` and `return result;`. In the S3 image
that is the two words of the proc's stack frame as they lay
(`call8 raiseOverflow`, `l32i a2, a7, 0`, `l32i a3, a7, 4`, `retw`). Its
caller, on its own way out of the error, let go of every string it held,
that one among them (`fosNimFree(colontmpD__9.p)`): a read of that address,
and a free of it unless the word there had a literal's bit. The `try` /
`except Exception` around the rule (`fos_nim_load_tz_data_impl`) was there
to make such a slice "no rule". It needs a zone whose name is three letters
or more and whose offset is that number: no tzdata has one, so a plane
would have to send it.

The firmware's generated C was read for the same shape. 1,239 functions
return a string, a seq, a ref or a place in one through a local with no
first value, and in 28 a failed check can leave before the first write. 24
are `s[^i]`, which hands back a place and owns nothing. Four return what
the caller lets go of: this one, `strutils.strip` and two of `pop`, and in
those three the check is `len - 1`, which cannot fail. So this was the one.
The 107,977 inputs of the 32-bit run that had that offset were run on the C
alone.

**Faster, where nothing waits for it.** The rule is made when a slice is
loaded: at boot, and when a plane sends a zone. On x86-64 (GCC -O3, the best
of three runs of 2,000,000): 657 ns a rule before, 145 after. The Nim copied
every change of the zone into a seq and made about twenty strings; its Nim
side now copies three changes and makes one string. No board was timed.

**Looked at for the same step** (greenfield 5.5: the next modules whose
port makes the image smaller). Each was read by function in the map for
what works on plain values, and where that came to enough, the C was
written for the Xtensa alone and compiled with the firmware's flags before
anything was wired in. A port that does not come out about 1.5 KB smaller,
net of its glue, was not made:

| Module | In the image | On plain values | The C, drafted | Net | |
|---|---:|---:|---:|---:|---|
| the POSIX rule (`lib/tz.nim`, chrono's calendar) | 10,389 | 4,267 | 1,754 | −2,384 measured | this section |
| the EXIF reader (`utils/exif.nim`) | 7,096 | 4,081 | 1,917 | −1,936 measured | a port of its own, "A photo's EXIF read in C" |
| the Split app's cells (`utils/split_cells.nim`) | 2,685 | 2,685 | 1,629 | about −0.75 KB | left |
| the render probe's line (`render_probe.nim`) | 3,526 | 2,274 | 1,685 | about −0.3 KB | left: the phases' names are a third of it and stay |
| the HTML slimmer (`utils/html_slim.nim`) | 3,908 | 3,400 | not written | about −0.5 KB | left: its checks are off already and it finds its way with `memchr`, its output is a string, and its bytes come off the network |
| a file's raw pixels (`utils/file_slice.nim` `emitRow`, `sample`) | 5,314 | 1,694 | not written | about −0.5 KB | left |
| the QR code (`utils/qr.nim`) | 5,161 | 3,100 | not written | about −0.5 KB | left: its loops are unchecked already, and five seqs |
| the keyboard tables' lookups (`keyboard_tables.nim`) | 4,479 | 1,456 | not written | about −0.6 KB | left: every lookup returns a string |
| a UI's motion (`ui/layout.nim` `motionValues`, `startMotion`, `bezier`, `mixed`) | 51,392 | 1,956 | not written | about −0.4 KB | left |
| the zip directory (`utils/zip_entry.nim`) | 4,488 | 1,900 | not written | about −0.5 KB | left: members are strings and a seq |
| the events' tables (`events_gen.nim`) | 3,382 | 2,364 of tables | not written | −0.5 to −0.8 KB | left: a change to the generator, and the names are read as Nim strings |
| `cursor_sprite.nim`, `panel_shape.nim`, `loading_mark.nim`, `refresh_interval.nim`, `render_scale.nim` | 7,339 | most | | | left: 1.2 to 2.0 KB each, none can gain 1.5 KB |
| chroma's color texts (`parseHtmlColor` and the rest of the package's parsers) | 4,353 | 3,300 | not written | about −1.2 KB | left: a package's, and pixie's SVG reader calls it |
| the panel packers (`embedded_main.nim`), `utils/text.nim`'s coverage loops, `utils/ink_light.nim`, `typed_ops.nim` | about 23,800 | all | | 0 | unchecked or -O2 loops: the dithers' finding |
| `utils/resample.nim`, `utils/dither_rows.nim`, `utils/panel_damage.nim`, `utils/palette_pack.nim` | 11,834 | all | | 0 | the same: every loop of theirs is unchecked, a `hotLoop` or -O2 |
| `scene_rhythm.nim`, `ui/keyboard.nim`, `ui/theme.nim`, `sound_embedded.nim`, `screen_lock.nim`, `event_log.nim`, `frame_page.nim`, `tones.nim`, `json_text.nim` | 39,265 | about 0 | | 0 | refs, seqs, strings and JSON in every proc |

What is left of the engine's Nim after these is what the ports before
found does not shrink: payloads as `JsonNode`s (`event_loop.nim` 19.4 KB,
the rest of `input_state.nim` 6.5 KB, `ui/events.nim` 9.7 KB,
`embedded_runtime.nim` 20.2 KB), the natives of `app_runtime.nim` (147.8 KB)
and the interpreter's scene tree (39.3 KB). Those move when an event's
payload is values and a native's arguments are read by a typed bridge, not
by a port of the module as it is. Nothing else in the map was found that a
port makes 1.5 KB smaller.

## A photo's EXIF read in C: −1,936 (2026-12-30)

`frameos.fetchImage(url, {exif: true})`, `loadAssetImage`'s `exif` and
Local Image read what a JPEG says of its photo with `utils/exif.nim`: the
APP1 segment found, three TIFF directories walked, thirteen fields into
JSON. The reading was 4,081 bytes of Nim: a reader object that held the
bytes as a string, every byte asked of a `byteAt` that answered −1 past the
end, each two or four of them put together by callers that tested for that
−1, and offsets worked out in 64 bits. The reading is C now,
`utils/fos_exif.c`, one file for every host: one function (`number`) reads
one, two or four bytes of a block and refuses what is not all inside it, and
every byte of the photo is read through it first, the segments before the
block too. It hands back which fields it found, in the order they were
first found, a text where it lies in the bytes. `parseExif` keeps its name
and its tests and makes the JSON of them; the summary and the merge into an
app's metadata are the Nim they were.

Local builds of the 8 MB S3 image, against main f3035eb00:

| | Bytes | |
|---|---:|---:|
| main | 3,261,232 | 90.48 % |
| The reading in C | 3,259,296 | **−1,936**, 90.42 % |

CI's S3 image is the same to the byte. Its ESP32-S31 image: 3,648,720 on
main, 3,646,368 with the reading in C, −2,352.

By object: `utils/exif.nim` −3,738 (7,096 → 3,358), `fos_exif.c.obj`
+1,800. Where the bytes were:

| | Before | After |
|---|---:|---:|
| the three directories (`parseIfd0`, `parseExifIfd`, `parseGpsIfd`) | 1,373 | 826 (`ifd`) |
| the segment found, the TIFF header (`parseExif`, `parseTiff`, `hasExifHeader`, `byteAtRaw`) | 751 | 373 (`fos_exif_read`) |
| an entry's value (`entryValueOffset`, `asciiValue`, `uintValue`, `rationalValue`, `dmsValue`, `pointerValue`, `setAscii`, `setRationalFloat`, `typeSize`, the entry's type and count) | 1,492 | 538 |
| bytes into numbers (`byteAt`, `readU16`, `readU32`) | 465 | 63 (`number`) |
| the fields into JSON | in the above | 342 (`parseExif`, the keys' names as a table) |

The draft compiled for the Xtensa before anything was wired in was 1,917 B
of object code, and its glue was put at 450: an estimate of −1.7 KB. That
draft checked the segments' bytes where it read them. With every read
through the one function it is 99 B more as an object and 47 more linked,
and the image with the first form was 3,259,248.

**The same fields.** Before the Nim went, a differential test ran main's
`parseExif` (its Nim, verbatim) and the new one on the same bytes and
compared the JSON as text, the order of the keys with it (the oracle is a
copy of main's module, so the test is not in the tree): 24,493,514 inputs,
none different, 4,246,757 of them under AddressSanitizer and UBSan, and
6,061,740 read a second time from a block of exactly their size with
nothing after it, where a read one byte past the end is the sanitizer's to
find. 11,042,790 of the inputs gave fields, 42 million fields in all, each
of the thirteen between 1.2 and 4.6 million times. (As many again, from
other seeds, on the form that checked the segments' bytes where it read
them.) What was fed: whole
blocks of both byte orders with up to twelve entries a directory, every tag
that is read and any other, values of the type a field is read as and of
any of the fourteen, in an entry's own four bytes and behind an offset;
counts, offsets and numbers at both ends of 16, 31 and 32 bits, and at the
counts whose size times count wraps 32 bits; texts of any bytes, with and
without a NUL, up to and past the 1024 that are read; a field twice;
directories that point at one another, at themselves, and past the block;
entry counts past the 512 that are walked; segments that say more or less
than they hold; other segments, fill bytes and markers before the EXIF; a
block that straddles the 256 KiB that are scanned; every prefix and every
byte of forty blocks set to seven values; and blocks cut and changed at
random. Nothing here turns on the width of an `int` (the Nim worked its
offsets in `int64`, the C in 32 bits behind a count held to the block's
size), and the test was run with a board's all the same, built for wasm32
with emscripten: 12,246,757 inputs more, none different.

**A fuzzer that stays.** That test went with its oracle, so what holds the
reader from here on is `utils/tests/fuzz_fos_exif.c`: the same blocks (the
generator above, written in C) and no second reader. Each block is read
from an allocation of exactly its size under AddressSanitizer and UBSan,
and what comes back is held to it: every text inside the block, 1 to 1024
bytes, with no NUL in it and no white space at its ends; every number one
the format can say; no field twice; and the same answer for the same bytes
among other bytes, which finds a read outside the block in a build without
the sanitizer too. The backend suite builds and runs it on every pull
request (`test_fos_exif_fuzz.py`: 381,104 blocks plain and 231,104 under
the sanitizers, 8 s), and where CI has no sanitizer it fails, it does not
skip. By hand before this went up: 6,618,995 blocks under the sanitizers
and 22,021,458 plain, 13.8 million of them with fields, none failing.

Whether it finds anything was asked with sixteen faults put into the reader
one at a time. Both builds caught thirteen: a read one byte past the block,
a TIFF block past the end of the file, a text scanned without `number`, the
header not checked to be all there, the scan with no end, a field counted
twice, and seven that hand back what the format cannot say (a text past
1024 or with white space left on, an ISO or an exposure of 0, any
orientation, degrees over 0). The three it let through are no faults of
memory: with `value_at`'s own bounds, the cap on entries or the block's
least size taken out, `number` still refuses every read outside the block,
which is what one door is for. What the fields say stays `test_exif.nim`'s.

**A copy of the photo, gone.** The Nim's reader was an object with the
bytes in it (`TiffReader(data: data, ...)`), and Nim made that a copy of the
string: every JPEG with an EXIF block was copied whole to read a few
hundred bytes of it. From a file that is the first 256 KiB, on a board
too (`loadAssetImage`'s `exif`). From `fetchImage` it is the download
(`mergeParsedExif(metadata, downloaded.data)`), megabytes of it, where the
download is kept: on a Pi. A board decodes the picture off the socket and
keeps none of its bytes, so `fetchImage` answers no `exif` there and nothing
was copied, on main as with this. The C reads the bytes where they lie.

**What it caps.** Nothing new: the three bounds are the Nim's (the first
256 KiB of a file, 512 entries a directory, 1024 bytes a text), and no
input was found on which the two differ.

**Faster, where a render may wait for it.** On x86-64 (GCC -O3, the best of
three runs), a photo with all thirteen fields:

| | main | C |
|---|---:|---:|
| the EXIF block alone (408 bytes) | 2.0 µs | 1.1 µs |
| with 256 KiB of photo after it | 6.2 µs | 1.1 µs |
| with 2 MiB of photo after it | 80 µs | 1.1 µs |

What is left of the 1.1 µs is the JSON of thirteen fields. No board was
timed.

**On the bench** (2026-12-31, main's image and this one in turn). A SenseCAP
Indicator read eight photos from its storage with `loadAssetImage(path,
{exif: true})`, seven cameras' and one with all thirteen fields: the same
`exif` and `exifSummary` on both images, and what a host reads. The files
that fit its storage are 33 KB at most, a copy too small to see in PSRAM's
low-water mark (2,663,204 bytes free at the least on main, 2,679,236 with
this). On that board and a 4.2" CrowPanel, `fetchImage(url, {exif: true})`
of eleven photos, one of 2.7 MB, drew each and answered no `exif` on either
image, the low-water marks within a few KB of main's. A Pi Zero W read the
eleven as files and ten of them as downloads, the same 21 answers on release
2026.12.10 and with this.

## A color profile's arithmetic in C: −3,104 (2026-12-26)

What a photo's sidecar and the frame's own fit do to a pixel is arithmetic on
doubles, and an ESP32-S3 has no instruction for one: each sum, product and
comparison is a call into the ROM, 342 of them in
`frameos/utils/asset_colors.nim`, 20,440 bytes of the image. The arithmetic
is C now, `fos_asset_colors.c` beside the module, one file for every host (a
Pi, the wasm runtime and the tests through the module's `{.compile.}`, the
firmware through the component's CMake): the sliders on one pixel, the table
a linear profile is, the histogram and its ties, the end points of a fit,
and a fitted photo's rows (read, blur, sum, sharpen). The Nim module is its
thin side and keeps the rest as it was: the sidecar's JSON, the palette,
which rectangle is fitted, the tables pixie's packers fill, the calls into
`ink_light.nim`. The C reads a profile's 41 numbers where the Nim object
lies (the build compares the two layouts), a row is a pointer and a width,
and nothing else crosses.

Local builds of the 8 MB S3 image, against main 04a716636:

| | Bytes | |
|---|---:|---:|
| main | 3,411,808 | 94.65 % |
| The arithmetic in C | 3,408,704 | −3,104 |
| With the new object in the link order (not in this change) | 3,408,048 | −656 |

`asset_colors.nim` 20,440 → 11,629 and `fos_asset_colors.c.obj` 5,626; the
module's calls for a double 342 → 176. Where the bytes were:

| | Before | After |
|---|---:|---:|
| The sliders on one pixel, the linear table | 4,179 | 3,269 |
| A picture's pixels through the sliders | 2,133 | 907 |
| Whether a profile does anything, and whether it is linear | 466 | 94 |
| The end points | 1,656 | 1,349 |
| The histogram and the table's rows | 3,351 | 3,066 |
| A fitted photo's rows | 1,849 | 1,842 |
| The rest of the module | 6,806 | 6,728 |

- `max`, `min`, a clamp and `!= 0` on a double were a call each. The C reads
  them off the bits (`clamp01`, `nonzero`, `level_of`), with the answer the
  comparison gives for every double there is, a NaN, an infinity and −0.0
  among them. Whether a profile does anything was 41 such calls.
- A picture's pixels went to doubles and back where pixie reads and writes a
  pixel of any format, written out there; it is one function of 78 bytes.

**The same numbers.** The C does the Nim's operations in the Nim's order and
width, and before the Nim went a differential test held the one to the other
(the oracle a copy of main's module, so the test is not in the tree):
184,922,021 comparisons, none different. The sliders on a pixel bit for bit,
through 12,000 profiles (in range, at their ends, linear only, one tonal or
hue range alone, and any double at all: NaNs, infinities, −0.0, denormals; a
NaN was held to be a NaN, not to its sign and payload) and each of the 41
numbers alone, 1.5 million pixels; the histogram bin of every one of the
16,777,216 colors; the end points of 60,000 histograms and palettes; each
row loop on the same bytes at widths 0 to 39 and on to 700; and 16,200
pictures through a profile and through both fits, in RGBX, RGB565 with and
without the dither, 8-bit and 4-bit grey. The same test at a third of the
length ran under AddressSanitizer and UBSan, and `test_asset_colors.nim`
(the parity vectors the editor's port shares) passes as it was.

**No multiply-add is fused**, in the file itself (`#pragma STDC FP_CONTRACT
OFF` for clang, `optimize("fp-contract=off")` for GCC), because no build
says so on a command line: there is no `-ffp-contract` and no `-ffast-math`
in the tree. On x86-64, in the firmware (soft doubles) and in wasm nothing
could be fused before either. On aarch64 the Nim could: GCC 16 at -O3 fused
56 multiply-adds in the old module's C, 32 of them in `adjustPixel`, so a
Pi or an Android frame could differ from the editor's port in a double's
last bit. The C fuses none anywhere. How much that was, estimated on x86-64
with FMA turned on (no ARM run): of 8,000,000 pixels through 4,000 profiles
no byte differs, of 256,000 linear table entries none, and of the 167,806
colors whose luminance ends in .50, 15,720 fall in the neighbouring
histogram bin when the sum is fused.

**Not slower, as far as a host and the generated code say; no board was
timed.** Instructions per pixel in each loop's body on the S3, the Nim's
`{.hotLoop.}` against the C under the same `optimize("O2")`: the histogram
35 → 32 (RGB565) and 27 → 25 (RGBX), the table 25 → 23 and 16 → 13, a
photo's row read 23 and 18 as before, the blur 35 as before, the sum byte
for byte the same, the sharpening 27 where there is nothing to add (with no
taken jump now) and about 49 → 45 where there is. No loop body calls for a
double, before or after. On x86-64 (GCC -O3 both, CPU time, the best of 40,
four runs on a busy machine) the C takes 74 to 104 % of the Nim's time over
21 cases, 48 to 61 % for the sharpening, and 95 to 112 % for a photo's row
read in RGBX, whose loop is the same instructions on both sides there, as it
is on the S3.

Two things GCC does that the file is written around:

- Its `optimize("fp-contract=off")` pragma is an `optimize` of its own for
  every function after it, and a loop's `optimize("O2")` did not win against
  it where the loop had an array parameter (`const uint8_t lut[256]`): that
  loop was compiled for size. The loops stand before the pragma, the
  floating point after it. `test_esp32_hot_loops.py` holds each row loop to
  the attribute.
- At -O2 it worked a sharpened pixel's three channels out before asking
  whether there is anything to add (17 instructions a pixel more than the
  Nim's): the test is said to be likely, and so is a histogram bin that is
  no tie.

**Owed to the link order.** `link_order.txt`'s `*` stands for Nim modules,
so the new object stands where the linker puts it, 2.2 MB from its caller:
its 167 calls for a double go to the ROM the long way and the calls into it
are long. Named after `asset_colors.nim` it is −656 more (measured, the
table's last row); the next `link_order.py optimize` writes that line.

**Looked at, left alone:** the 565 tables a linear profile is applied
through (`applyLut`, 870) and a photo's row store (`storePhotoRow`, 413) are
pixie's packers called per entry, whose rule is pixie's; `lightFitLut` (504)
is the Warm dither's and reads `ink_light.nim`; the sidecar's JSON (about
4 KB) is JSON, which does not shrink in C. The image's cold options
(`FOS_COLD_OPTIONS`) on this file would be 67 bytes.

## The Waveshare ESP32-S3-Touch-AMOLED-2.06 (2026-12-21)

The preset (#1475), a watch: its CO5300 AMOLED is the AMOLED 1.75's QSPI
driver with a size, a column gap and the glass's 114 px corners
(`lcd_qspi_amoled.c` +115), its PWR key reads high when pressed
(`fos_buttons.c` +129), its vibration motor plays the buzzer's clicks
(`fos_board.c`'s extras: the motor pin), and the console's `set hardware`
knows it (`fos_console.c` +107). Against main (CI's firmware-size artifacts
of the two runs): **+1,312 app bytes** on the generic S3 image, of which the
firmware shell +756, the string pool +308, the display drivers +143 and the
Nim core +121; the S3 32 MB image +1,296 and the S31 image +1,456. Its keys,
touch, IMU, microphones, codec and battery gauge are rows in the generated
and board tables: no new driver.

## The panel dithers measured for C, and their row without its branches: −1,552 (2026-12-26)

The code that turns a canvas into a panel's inks (`ink_light.nim`,
`dither_rows.nim`, `dither.nim`, `palette_pack.nim`, `panel_damage.nim`:
19,918 B of the image's symbols) was to go to C, as the style reader, the
input rules, the dispatcher and the motion rules went, each a fifth to a
third smaller. **Measured first, and not ported: the set in C is at most
0.8 KB smaller**, where a port was to be worth making from 2.5.

Those four dropped what Nim puts around a rule: checks, error paths, strings,
seqs. These modules have next to none. Their loops have the checks pushed
off, read `ptr UncheckedArray`, raise nothing and allocate nothing, and what
Nim writes for them is the C one would write. Objects, the firmware's flags:

| | Nim | the same in C | |
|---|---:|---:|---:|
| `ink_light.nim`, statement for statement | 10,212, of which about 330 stay as the Nim side | 9,908 as the component's C is built, 9,387 without the five passes Nim's modules are built without | +26 to −495 |
| the row loop (`ditherRowOf` and `loadPaletteRow`, each twice), against the Nim below | 2,950 | 2,909 | −41 |
| `palette_pack.nim`, `panel_damage.nim`, `dither.nim`'s packers | 6,242 | not written: shifts and adds at -O2, their twenty checks in helpers that size a buffer from the caller's numbers | about 0 |

With `ink_light`'s float `min` and `max` kept out of line as well the C is
9,203, which Nim could do too.

**And `ink_light` in C would not give the same numbers on a board.** Most
of it is floating point, and its numbers were judged on glass. Nothing in
the tree sets `-ffp-contract`, so each compiler's default stands: the
firmware's object has 61 fused multiply-adds today (`madd.s`, `msub.s`), a
Pi's has them too (111 from an aarch64 gcc at -O3), and an x86-64 host and
the wasm runtime, which have no such instruction, have none. The same source
is not the same arithmetic on every host as it is, and the corpus is held
with a level of slack. The same statements as C fuse 42 on the firmware: gcc
takes a product by the shape the C happens to have, and Nim's has
`linear(level) * LightTop` written out twice (`nearest`'s argument) where C
keeps the value. A port has to copy those shapes product by product, or it
moves the tables on the boards.

What the measuring found instead is in Nim, two things a port would have
taken with it.

**A clamp.** The row loop's C prototype was 2,909 B for Nim's 4,070, and not
for being C. Nim writes `max(lo, min(hi, v))` as

```c
((lo >= ((hi <= v) ? hi : v)) ? lo : ((hi <= v) ? hi : v))
```

the inner `min` named twice, and gcc 14 for Xtensa makes no MIN or MAX
instruction of that, at -Os or at -O2 (a loop of one clamp: 56 B for 50, and
67 for 56), nor of `if v < 0: 0 elif v > 255: 255 else: v`. At -O2, with
fifteen clamps a pixel and more, it also threads the paths between them
apart: the row in light had 111 conditional branches, 88 jumps and no MIN or
MAX. `clamped` (`dither_rows.nim`) is the same clamp as two `let`s, one `min`
and one `max`; `clip8`, the error pushed to a neighbour and the lookup of a
light's number go through it. The values are the same by construction.

**Overflow checks in the turned sixteen-grey pack** (`packGray4Canvas`): 50
of them, three at each pixel of a 10.3" panel's 2.6 million, on sums that are
a pixel's place in a buffer that exists. Pushed off for that proc, the
source saying why. And `start` asks the image for its buffer once, not three
times (a `case` of the format each).

| | bytes | instructions | conditional branches, jumps |
|---|---:|---:|---:|
| `ditherRowOf`, in light (FrameOS Warm) | 2,261 → 1,293 | 866 → 500 | 111, 88 → 36, 22 |
| `ditherRowOf`, in sRGB numbers (FrameOS Neutral) | 1,260 → 1,108 | 486 → 431 | 56, 29 → 25, 23 |
| `packGray4Canvas` | 810 → 468 | 302 → 190 | 52, 27 → 16, 10 |
| `start` | 403 → 345 | 169 → 148 | |

| | bytes | of the slot |
|---|---:|---:|
| main 04a716636 | 3,411,808 | 94.65 % |
| this | 3,410,256 | 94.61 % |

Checked: main's row loop beside the tree's on 90,000 random pictures
(palettes known, measured and random, with and without a hole; four canvas
formats; widths 1 to 127; both dithers; packed and not): 360,114 rows, every
packed byte, index and carried error the same, and 6,086 more rows under
ASan and UBSan. Main's turned pack beside the tree's on 20,000 pictures, the
same. The four tests of these modules, plain and under ASan and UBSan. On an
x86-64 host a 1600x1200 pack to a Spectra 6 is 45.3 → 41.8 ms in FrameOS
Neutral and 107.9 → 101.1 ms in FrameOS Warm, and a 1404x1872 turned pack
5.0 → 4.0 ms; an aarch64 gcc's row in light is 1,344 → 773 instructions. No
board was timed.

Left, with the numbers:

- `photoRow`'s shares as `clamped`: −122 B (534 → 493 instructions), and 5 to
  7 % slower on the x86-64 host. With no board to say which way an S3 goes,
  not taken. The clamps of its four lookups are MIN and MAX already.
- The same clamp is written 96 times as nested `min` and `max` and 270 times
  as `clamp()` in the runtime and pixie, 50 of them in pixie's -O2 `paths`
  and `images`, 16 in `asset_colors.nim`: 6 to 11 B each where they are
  integers, more where gcc threads a loop apart. Not counted further.
- `packGray4Canvas` still calls `gray4Level` once a pixel (pixie's inline
  helpers are folded to one copy): speed, not bytes.

## The link order written again after the three: −2,896 (2026-12-18)

The error flag, the five passes and island d moved most of the image's code,
ESP-IDF's included, and left 4,798 calls between functions in flash long
(3,982 of them FrameOS's). `link_order.py optimize` on a build of main
fb6bd765b, then the image built again: 4,018 long (3,246), and the S3
generic image 3,244,192 → 3,241,296, 89.9 % of the 3520 KB slot.

## A seq's delete, del, insert and add of a seq move bytes in one place: −8,512 (2026-12-26)

`patched_seqs_v2.nim` shared how a seq grows ("Seqs" above). What a seq does
with the elements it holds was still written per element type, most of it in
system.nim itself, which no `patchFile` reaches. On main 04a716636 (the S3
map, after the fold):

| per element type | bytes | copies |
| --- | ---: | ---: |
| `delete(x, i)`: its IndexDefect's message built in place, the elements moved one at a time through the type's hooks | 4,553 | 18 |
| `setLen`: `default(T)` stored per new slot for every object and tuple | 4,637 | 87 |
| `add`, the one that takes an openArray among them, an element at a time | 2,364 | 47 |
| `reset`, which `shrink` called per element | 1,301 | 69 |
| `del(x, i)` | 943 | 8 |
| `insert(x, item, i)` | 594 | 3 |

- **`delete`, `del`, `insert`, `add` of a seq** are four overloads at the end
  of the patched file. system.nim's take the index as a `Natural` and the
  added elements as an `openArray`, so a call that hands an `int` or a seq
  matches the new ones exactly and those by a conversion: nothing is taken
  out of system.nim, and a call with an index that is a `Natural` already, or
  an `insert` that names none, still gets its copy (it compiles as before,
  and shares nothing). What a new one keeps per type is the element it lets
  go; the moving is `fosSeqCloseGap`, `fosSeqTakeLast`, `fosSeqOpenGap` and
  `fosSeqAppend`, in bytes, which is how the block a seq's elements are in
  is grown already. An index out of range raises what it raised: the
  RangeDefect of the conversion, `delete`'s own message
  (`fosSeqDeleteFail`), and for `del` and `insert` the compiler's own bound
  check, made against a seq that has a length and nothing else
  (`fosSeqIndexFail`); a failed `insert` leaves the seq one longer and never
  lets its item go, as system.nim's does. At compile time they call
  system.nim's.
- **`setLen`** of a type that is plain memory (no hook, at most 128 bytes) is
  one call for every such type: `fosSeqSetLen` gets `default(T)` as a value
  and stores it per new slot, or zeroes them in one go when the value is all
  zero bytes, which it looks at. Two element types in the image are bigger
  (360 and 1,072 bytes) and keep the loop.
- **`shrink`** destroys and marks each element it drops, which is what
  `reset` did, without a `reset` per type.

| S3 generic image | bytes | of the 3520 KB slot |
| --- | ---: | ---: |
| main 04a716636 | 3,411,808 | 94.65 % |
| this | 3,403,296 | 94.42 % |
| | **−8,512** | |

In system.nim's object (32,766 → 25,210): `delete` 4,553 → 841 (18 copies of
41 to 162 bytes: the check, the element's destroy, the call), `setLen` 4,637
→ 2,748, `reset` 1,301 → 144, `add` 2,364 → 1,473, `del` 943 → 361
(`fosSeqDel`), `insert` 594 → 300 (one of system.nim's own, and
`fosSeqInsert`); `shrink` 1,931 → 2,413 (it holds what `reset` held); the
seven shared procs are 569 bytes together. One `initTable` and one
`fosEnlarge` lost their twin in the fold (+178). The rest is at the calls: a
`delete` no longer converts its index there, and 89 calls came within a
short call's reach in the new layout (4,925 long ones on main, 4,836 here),
which the next change of layout may take or give.

**When a caller sees a Defect is part of what a proc is.** With panics off a
caller checks the error flag only after a call the compiler takes to raise,
and a Defect is not in a proc's effects: `delete` is marked for it in
system.nim (`systemRaisesDefect`), `del` and `insert` are not, so a caller
of those raises the RangeDefect of an index below 0 itself, before the call,
and notices their IndexDefect only at its next check. The first version of
this had the three alike, none marked and the conversion inside: a caller
ran on past a failed `delete` to its next check, and past an index below 0
that it used to stop at, and what it made on the way was lost. The same
output, and 247,856 bytes leaked under AddressSanitizer where system.nim's
leak 152,830 (the random run below). So `delete` is marked as system.nim's
is, and `del` and `insert` are templates over procs that are not, with the
conversion at the call. A patched stdlib proc keeps the mark the stock one
has, and its conversions where they were.

**Tuples stay off the zero path.** The note under "Seqs" says a tuple's
`setLen` could zero its new slots without asking. It can, and the image was
416 bytes bigger for it: `fold_identical_code.py` had been folding those
`setLen`s, and the `initTable`s and `fosEnlarge`s that call them, with their
neighbours, and a tuple's own shape of code matched fewer. The look at the
value at run time costs nothing per type and keeps them alike.

Checked: `tests/test_patched_seqs.nim` (thirteen tests: a churn of every
operation against a fixed-array model for seven element types, destroy
counts, every message, where a failure stops its caller, a seq added to
itself, the compile-time path), under AddressSanitizer too; and a random run
of 30,000 operations for each of twelve element types built twice, with this
file and with Nim's own seqs_v2, whose output (every length, every element,
every exception's type and message, every destroy count) is the same text
on x86-64, as a 32-bit program (i386 under qemu: the board's word size) and
under AddressSanitizer, where the two leak the same 152,830 bytes in 11,142
allocations (what a Defect caught with panics off leaves behind, in both).
That run is what found the failed `insert`'s item, which a first version
destroyed, and the leaks above. (`--skipProjCfg` does not skip a program's
own `.nims`: the stock build of such a pair has to be a copy of the program
with no `.nims` beside it.) Eight host suites built through the patched
file by a `.nims` of their own pass as they do without it (`test_ui_layout`,
`test_ui_keys`, `test_jsx_events`, `test_event_loop`,
`test_graph_interpreter`, `test_async_js`, `test_scroll_layers`,
`test_runner_windows`). Not run on a board.

**Speed.** Every proc changed here was a generic instance in system.nim's
object already, called out of line and built at -Os; the ten -O2 modules
call what they called (pixie's paths.nim has two `del`s, of its coverage
cache's oldest entry, and `add`s of one seq of numbers to another while a
path is put together) and their code moved by the few bytes a new layout
moves it. A `delete` or an `insert` is now one `memmove` where it was a loop
of moves; a `setLen` that grows looks at up to 128 bytes of the default
before one `memset`. None of them is called per pixel or per glyph.

**Left**: what a `delete` or `del` keeps per type (41 bytes where the
element owns nothing: a shared check would save under 0.4 KB); `shrink`'s
loop per type (a destroy passed as a pointer needs a thunk per type, which
is the loop's size); `==` of an object (4,144 bytes in 44 copies: a `memcmp`
is wrong for floats and for padding); the compiler's hooks.

## A table's put finds its slot in one place: −4,528 (2026-12-26)

The probe loop and the rehash of std/tables are shared since 2026-11-08
("One probe loop for all the tables" above: `fos_table_probe.nim`). What was
still written per `Table[K, V]` pair was everything around them. On main 04a716636 (the S3
map, after the fold; bytes and copies):

| per pair | bytes | copies |
| --- | ---: | ---: |
| `[]=`: the first slots made in place, the probe, the load factor asked, the grow and the probe again, `rawInsert` | 3,332 | 16 |
| `getOrDefault` | 1,268 | 14 |
| `del` | 1,223 | 6 |
| `rawGet`, where it was not inlined | 1,153 | 13 |
| `[]` | 1,042 | 13 |
| `fosEnlarge` | 968 | 11 |
| `rawInsert`, where it was not inlined | 709 | 12 |
| `initTable` | 630 | 7 |
| `hasKey` | 617 | 13 |
| `clear` | 411 | 5 |

- **A put is one call.** `[]=`, `mgetOrPut` and `hasKeyOrPut` of a plain
  Table keyed by a string or a machine word ask `fosTablePutString` /
  `fosTablePutWord` where the key's value goes: the slot that has the key,
  an empty one for the caller to fill, or nil when the table has to grow
  first (it has no slots yet, or one more key is past std/tables' load
  factor), and then the caller grows it and asks again. That is the order
  std/tables goes in (a key the table has never grows it, and a new key
  grows it before it is stored), with one probe for a new key where there
  were two. What stays per pair is what depends on the pair: the hash (a
  module's own `hash(string)` is the one a table of that module uses, so it
  cannot be asked inside a shared proc), the stores of the key and the
  value, the count. The value handed to `mgetOrPut` and `hasKeyOrPut` is
  copied before the key is stored, as the one handed to `rawInsert` was: a
  copy that raises leaves the slot empty of both.
- **The probes take the slot count and the key's own hash.** That a table
  has no slots, and that a hash of 0 is kept under another value (0 marks an
  empty slot), were a test each at every lookup of every pair; they are in
  `fosTableProbeString` / `fosTableProbeWord` now (15 bytes each).
- **Where the key is in a slot is a constant** (`offsetOf`). It was one
  address taken from another, a checked subtraction at every probe, whose
  overflow branch also made every `rawGet` a proc that can raise, with an
  error check after each call of it.
- **`fosEnlarge` makes a table's first slots too**, so a put has no second
  way to allocate, and `fosTableRehash` returns at once from no slots.
- **No bound check on an index the probe answered with, or a loop over the
  slots made**: `getOrDefault`, `mgetOrPut`'s result, `del`, `clear`; and no
  overflow check on `del`'s count of a slot it found filled. Each says so
  where it is.
- **`initTable`'s two range checks** (of the size asked for, of the seq's
  length) are in one proc, `fosSlotsFor`, for every table type.
- At compile time `del` runs std/tables' own code as the rest does: the
  patched one cast an address there, which the VM refuses (no table in the
  firmware is deleted from at compile time, so nothing showed it).

| S3 generic image | bytes | of the 3520 KB slot |
| --- | ---: | ---: |
| main 04a716636 | 3,411,808 | 94.65 % |
| this | 3,407,280 | 94.53 % |
| | **−4,528** | |

std/tables' object 15,495 → 11,201, `fos_table_probe.nim` 355 → 532: `[]=`
3,332 → 1,903, `rawGet` 1,153 → 356, `rawInsert` 709 → 324, `initTable` 630
→ 308, `[]` 1,042 → 748, `fosEnlarge` 968 → 693, `getOrDefault` 1,268 →
1,016, `hasKey` 617 → 397, `clear` 411 → 268, `del` 1,223 → 1,097. The other
0.4 KB of the image is mostly calls that came within a short call's reach
(4,925 long ones on main, 4,826 here), which the next change of layout may
take or give.

Checked: `tests/test_patched_tables.nim`, on x86-64, as a 32-bit program
(i386 under qemu) and under AddressSanitizer: tables never set up, moved
from and cleared, word keys, a key written over at every count around the
load factor (the table's order of keys must not change: it would have
grown), destroy counts, a value whose copy raises before a rehash (the
key of a failed put left in its slot is lost by the rehash, which
AddressSanitizer reports: an earlier order of the stores did that), keys
whose hash is 0, `initTable(-1)`, the compile-time path. And a random run
built twice, with these files and with Nim's own: 23 pairs of key and value
types (strings, ints, pointers, distinct keys with a hash of their own,
tuples and objects as keys, values with destructors, defaults, 328 bytes),
a raising copy on every path that copies one, sizes that are no size, a
table of tables, OrderedTable, TableRef, CountTable and HashSet, a table
made at compile time; the same 8,899 lines of output on x86-64, on i386
and under AddressSanitizer, with no leak in either. Eight host suites built
through the patched files pass (`test_ui_layout`, `test_ui_keys`,
`test_jsx_events`, `test_event_loop`, `test_graph_interpreter`,
`test_async_js`, `test_scroll_layers`, `test_runner_windows`). Not run on a
board.

**Speed.** A lookup is what it was, a hash and one call of the probe, with
its two tests moved into the probe. A put of a new key probes once where it
probed twice. None of the ten -O2 modules uses a Table (their C names none
of these procs).

**Left**: `[]`'s KeyError (`raiseKeyError`, 422 bytes in 4 copies) and an
OrderedTable's own insert, grow and `del` are in tables.nim itself, which
is not patched: a patched copy of its 2,900 lines for under 1 KB. A grow
that does not know the pair's type (about 1 KB of `fosEnlarge`) needs the
seq's block allocated and freed by size, which is the seqs' patch's to
offer. A proc that takes the hash too: std's string hash is not one
`drop_nim_dead_checks.py` can call clean, so a check stays after it either
way.

## The display list (greenfield 4.4), and its cost cut: +41,488 → +26,976 (2026-12-20)

The display list (#1458, `ui/display_list.nim`) took the UI's SVG emit and
pixie's kept parses and scroll compare out (pixie's SVG reader −8.9 KB) and
added 31.6 KB of its own: the image +41,488 over main (3,369,328 →
3,410,816), built with binary size set aside. Then, each built and read off
the map against main 4a6221fdf:

| What (each a build, read off the map) | Bytes |
|---|---:|
| no check of each variant field read on a list's items, on the device only (`{.push fieldChecks: off.}` in display_list, svg_frames, layout and the three procs of app_runtime that walk items: 295 sites and their 58 message strings; host tests and wasm keep them), and the keyed pairing's `Table[int32, int32]` as one array with open addressing (−436 of tables.nim) | −7,232 |
| a drawing's kept frame a list of one item (`drawingList`, compared by pixie's `damageRects` as before: `renderKept` built once, the drawing's raster, record and damage overloads gone), and one degrade ladder for a list and a drawing (`degradeRungs`, `stretchedInto`) | −2,864 |
| one canvas-change body for both, and `link_order.txt` written again from the branch's build (the display list had no line: 4,982 of FrameOS's calls long against main's 4,137; after, 4,110) | −4,416 |

3,410,816 → 3,396,304, +26,976 over main (94.2 % of the slot). What is left
is the list's own code (29.2 KB): its compare, scroll move, occlusion, glyph
compare and keyed pairing, each of which buys speed a frame (`docs/jsx-ui.md`
"The display list"). Not done: index checks (2,191 sites in the image, about
the size of the list again) and the field checks outside the list (255): both
are what keeps a reader of bytes the frame did not make safe, the owner's
call (`docs/greenfield.md` decision 0.1).

## The contract's rules and the settings' names, each written once: −4,416 (2026-12-26)

Two of the tables `generate_cloud_contract.py` writes for the firmware said
the same thing many times. Each is read by one walker and nothing else, and
both walkers are pure C whose host tests replay the contract's corpus. The S3
generic image, against main 04a716636:
## The firmware's shell, written shorter: −5,584 (2026-12-26)

The C in `main/` is 426.5 KB of the image by the map (code 320 KB, read-only
data 105 KB). Four shapes in it that were written out many times are written
once. Nothing a plane, a test or a tool reads changed: every log line is the
bytes it was, and so is what the console prints. The S3 generic image,
against main 04a716636:

| | Image | Δ |
|---|---:|---:|
| main | 3,411,808 | |
| both tables | 3,407,392 | −4,416 |

- **A `set_settings` rule written many times is one row**
  (`fos_cloud_contract_gen.h`, walked by `fos_cloud_contract.c`): −2,968. The
  table had a row for every place the contract writes a rule, 101 of 36
  bytes: 18 of them "a number from −100 to 100", 10 "a boolean", 7 "a pin".
  A rule is read only by its index (a setting's, an object's key, an array's
  items), so a rule written again is the row it was first given: 57 rows, and
  28 object keys of 36. A row is 16 bytes: each field as wide as what it
  holds, and the two bounds, a float each in every row, one byte that names a
  row of the 17 pairs that differ. The generator refuses a contract that
  outgrows a field and names the field (`C_RULE_FIELD_RANGES`): widen the
  struct there. A setting's companion is its row's index and a verb's scope
  one of the three there are, where each was a pointer.
- **A setting's name is written once in its row**
  (`fos_settings_store_gen.h`, read by `fos_setting_name` alone): −1,448. A
  row names its setting five ways in one packed text (console, NVS, contract,
  frame.json, log line), and 148 of the 430 names were a word the row had
  already ("sleep_mark" four times): 1,759 of the text's 3,772 bytes. Such a
  name is one byte that says which of the row's names it is.

Each number is its object's, linked alone, and the two are the image's delta
to the byte. Looked at and not done: a settings row of 20 bytes for its 28
(the bounds and the enum's names by index, as the rules' now are: about −400
after the reader's cost, over 22 places that read a row), and the contract's
54 setting keys, which the settings rows' contract names repeat (about 700
bytes of text, in two modules that do not know each other).
## Ed25519 hashes with the SHA-512 the image has: −2,703 (2026-12-26)

The image held SHA-512 twice: Mbed TLS's for TLS (on an S3 the chip's SHA
engine, `esp_sha512.c`) and Monocypher's own under its Ed25519, for the
release's signature, a minisign comment and the cloud identity
(`sha512_compress` 1,279 bytes, its 80 constants 640, the streaming around
them 919). In `components/monocypher/monocypher-ed25519.c` the three
`crypto_sha512_*` functions are Mbed TLS's hash under
`MONOCYPHER_SHA512_MBEDTLS` (ESP-IDF 5) and PSA's under
`MONOCYPHER_SHA512_PSA` (ESP-IDF 6, the S31: Mbed TLS 4 has no other way to a
hash); the component's CMakeLists.txt sets one of the two. It is the vendored
file's one change, marked there, and with neither define the file is
upstream's. `monocypher-ed25519.c.obj` 3,210 → 507 bytes on the S3, and
nothing of Mbed TLS came into the image for it; by the map of a local build
that held this cut and the two beside it, base64 and pixie's inflater
(3,411,808 → 3,404,352 together).

Upstream's functions cannot fail and Mbed TLS's return an error. A digest
that is not the message's must never be taken for it (a signature checked
over a hash that left the signature out is forged with no key), so a hash
that fails is `abort()`, never an answer. On ESP-IDF 5 nothing in it can
fail: `update` is handed 128 bytes at a time, which the SHA engine hashes in
place, where a longer run goes by DMA and asks for memory. ESP-IDF locks the
engine per call, so the OTA task, the boot's check and the cloud link may
hash at once.

`main/tests/test_monocypher_sha512.c` asks the same known answers of all
three builds on a host (FIPS 180's, the lengths around a block's edges, ten
kilobytes in pieces of every awkward size, RFC 4231's HMACs, RFC 8032's
signatures and each one changed), and under the PSA build fails each PSA call
of a signature check in turn: the program stops every time.
`test_fos_minisig.c`, a real release's signature, runs over both hashes. The
same file ran as an ESP-IDF app under QEMU, from one task and from three at
once on both cores: on an emulated ESP32-S3 and classic ESP32 with ESP-IDF
5.5.4 (the SHA engines' drivers), and on an emulated S3 and C3 with ESP-IDF
6.1.1 (PSA itself). No board ran it, and there is no emulator of the S31.
| the four | 3,406,224 | −5,584 |

| What (each read off its objects, linked alone) | Bytes |
|---|---:|
| **a log line's frame is one function**: `fos_log_event(event, fields, ...)` (`fos_json_guard.c`) writes `{"event":"x","source":"esp32"` and the closing brace, which 79 places in 15 files each had in a format of their own beside a buffer and a `snprintf` (28 bytes of text a line, and the code around it) | −3,385 |
| `set hardware`: a preset's EPD pins are the eight values of `fos_pins_t`, where each of the 34 rows had them as text the command parsed back (20 different lines of it); the row is 28 bytes as before | −1,144 |
| the HTTP server's 32 routes are rows of a table registered by one loop, in the order they were, where each was an `httpd_uri_t` built on the stack and a call | −684 |
| the EPD, TF and microphone pin specs are tables for `parse_pin_slots`, which read the touch panel's and the codec's already; each was a `strcmp` chain | −392 |

A log line is formatted twice now (its length, then the line: no line is on a
path that runs per frame), and one that a caller's buffer of 96 to 1024 bytes
used to cut short, without its closing brace, is whole up to 1024 bytes of
fields. The lines made in several pieces (the metrics, the render line,
`power`, `settings:frame`), the ones whose event is a prefix (`ota:%s`) and
`event:mapped`, which drops a line that does not fit, are as they were.

What did not pay, each sized on its object before or after it was written. A
call on this chip is 3 bytes and an argument 2 or 3 more, so a helper that
only gathers calls saves little:

- a typed reader of a cJSON string field (`GetObjectItem`, `IsString`,
  `valuestring`): 7 to 9 bytes a place over 77 places, about 0.6 KB for 77
  edits by hand in code only a board runs;
- an integer `cJSON_AddNumberToObject` (no double made at the caller): 7
  bytes a place;
- one function for the frame page's `snprintf` and `put` pairs: 50 bytes over
  14 places, built and taken back;
- a wrapper for `ESP_LOGW`: about 5 bytes a place, log V2 being on already;
- name tables for the cloud's verbs and the asset verbs: about 100 bytes
  each.

What is big in the shell and is text: 13.8 KB of formats in its 315
`ESP_LOGW` / `ESP_LOGE` places and 12.9 KB of what the console prints (10.7
of it `fos_console.c`'s). They go only by saying less.

Seen, and a decision each, none built:

- **The nine settings with code of their own are applied twice**, once for a
  backend under their frame.json names (`apply_frame_settings`, 1,630 bytes)
  and once for the cloud under their contract names
  (`ws_handle_set_settings`, 1,357): rotate, scaling mode, render scale,
  colors, palette, event map, time zone, render mode, GPIO buttons. One
  function given the name set would be about 0.9 KB, and changes how both
  planes' pushes are applied on a board.
- **cJSON is 5,291 bytes** (its parser 1.7 KB, its printer 1.6, the tree
  2.0), called from about 1,250 places in 20 of the shell's files. A
  narrower reader takes none of it out while one user of the tree is left,
  and the scene store, the cloud link and the HTTP API each build and walk
  trees. What costs is the places, not the library.
- **A route of the HTTP server is 12 bytes of table and its path**; the
  server under the routes is 13.4 KB (`esp_http_server` 11.8, the HTTPS
  server 1.6) and `http_parser`, which the HTTP client uses too, 12.0. The
  weight is what the routes answer: `/status` 3.0 KB of code and 2.0 of
  format, the frame API's POST 2.5 and GET 1.3, its frame document 1.1.

## LittleFS beside SPIFFS: +25,296 (2026-12-22)

The state partition is LittleFS on a board flashed new and stays SPIFFS on
the ones in the field (`embedded/esp32/README.md`, "The state partition's
file system"), so the image has both: `esp_littlefs` 19,721 bytes beside
SPIFFS's 19,206, and `fos_state_fs.c` with `fos_state_usage.c` 1,008. The
generic S3 image, a local build of the branch against the 2026.12.7 release
asset (two commits apart): 3,422,496 → 3,447,792, 95.7 % of the 3520 KB slot.
LittleFS's asserts are out (`CONFIG_LITTLEFS_ASSERTS`). SPIFFS and
`fos_spiffs_gc.c` go when there is a migration.

## app_runtime, written shorter: −15,872 (2026-12-26)

`js_runtime/app_runtime.nim` is the largest module in the image: 170 KB of
the 3,411,808 bytes of `04a716636`, 136 KB of it code. Read beside the C Nim
makes of it, a few shapes were written out hundreds of times. Each is one
proc now, or one way out of a proc. What an app calls, gets and is told is
the same, the words of an error included. The generic S3 image, local builds
of `04a716636`:

| | bytes | of the slot |
|---|---:|---:|
| main | 3,411,808 | 94.65 % |
| this | 3,395,936 | 94.21 % |

In the image `app_runtime` is 169,878 → 156,688 and the scene host
(`interpreter.nim`) 47,885 → 45,027; the new `utils/json_fields` is 388.

By pattern, each built on the one before: the code (`.text`) of those three
objects before the link, on main as it stands now (`a52a8dc8e`, with "No
error check after making an object", which took some of the same checks
first). There `app_runtime` is 154,715 → 139,036 and `interpreter` 48,535 →
45,558; `json_fields`, 532, is counted in the first row.

| | bytes |
|---|---:|
| A JSON field is read and written in one call | −8,010 |
| A native borrows the app it runs for, and an app is entered by one proc | −2,481 |
| One proc draws an app's picture into its target | −1,149 |
| One way out of a proc, and a failure's log line is one call | −6,484 |

**A JSON field is one call** (`frameos/utils/json_fields.nim`).
`options{"fit"}.getStr()` written where it is used is two calls, an error
check after each, and a node of its own that the proc lets go at every one
of its exits: 60 to 80 bytes a read, about a hundred of them in the module.
`strAt`, `intAt`, `flagAt` and `numAt` are that line behind one call. `%*{"a": x,
"b": y}` is a `%` a field with its check, the pair stored in an array, both
let go again, and a last `%` that walks the array: about 55 bytes a field,
136 `%` calls in the module (14 now). `objectOf({"a": x, "b": y})` is a macro
that writes `put(node, "a", x)` a field, in the order written, and
`node.put("k", v)` is `node["k"] = %v`. What reads and what makes are
std/json's own calls, so a missing key, a value of another kind and the
order of an object's fields are what they were. The scene host reads and
writes its fields the same way.

**A native borrows the app it runs for.** `env(ctx)` handed every native a
reference: counted up at the call, let go at each of the native's exits (154
of them, each with its check). The env is held by `currentEnv`, or by the
`previousEnv` of the entry that took its place, for as long as a native of it
can run, so a native takes a pointer. An app is entered and left by two
procs (`enterApp`, `leaveApp`): `withAppEnv` was a template that built the
env, and the `finally` that puts the last one back, at each of its six uses.

**One proc draws an app's picture into its target.** `svgIntoOfferedTarget`
was generic over an `<svg>` and a UI's display list, and so in the image
twice, 1.5 KB each. It takes both, and two small procs tell them apart
(`drawOnto`, `drawIntoWithDegrade`). Its two draws in place (into a target of
the size asked for, and stretched onto an offer of another size) were the
same steps written twice.

**One way out.** Nim lets go of a proc's strings, seqs and refs at its end,
and a `return` is that end written out again where it stands: every one of
them, those not made yet too. The module's C had 1,246 such frees ahead of
an early return and has 391. A native that was a `case` of returns
(`jsAssets`, `jsStreams`, the paint calls, `imageFromSpec`, `jsCanvas`,
`jsRemember`, `jsOpenLines`) sets `result` in each branch. `readAsset`'s
bytes are read by a proc of their own (`assetSlice`), because each of its
nine exits let go of the options, the path and the bytes. An `except
CatchableError as err:` around `"... failed: " & err.msg` is `logFailed`,
which reads the error being handled itself, so no handler takes a reference
to it. The scene host asks for a render in one call (`askRender`: twelve
times `sendEvent("render", %*{}, eoScene)`).

**Nothing waits longer for it.** A field read or put is the same lookup or
the same node behind one more call, and `objectOf` makes no array of pairs.
A native counts no reference up and down. Entering an app is two calls where
it was the same code inline. `defaultImageWidth` / `Height` take no spec for
"none" where they took an empty object: two allocations fewer a JSX render
and a `frameos.pixels` frame. A proc with one way out runs the statements it
ran, and `logFailed` is on a failure's path alone.

Checked: the host tests of `js_runtime/tests`, the scene host's, the
windowed desktops' and layouts', and the system apps'. Not on a board.

**Looked at, not done:**

- Each native's own `try` / `except CatchableError`: 82 tests of the error's
  type, about 25 bytes each. One caller that holds the `try` for every native
  would be 2 to 3 KB, and changes how each of them is called.
- The module has 280 overflow, 220 index and 48 range checks. `writeCells`
  (the 8-bit palette mode off an LCD) has 43 of them, about 0.5 KB, all
  bounded by its one caller; a check goes only with its reason written where
  it stood.
- `routePointer`, `keysTake` and `renderEmbeddedScene` in the scene host: 74
  frees ahead of early returns, about 0.5 KB, on the path of every pointer
  event.
- The same two JSON shapes in the rest of the firmware's Nim:
  `utils/image.nim` (42 `%` calls), `embedded_runtime.nim` (25),
  `utils/decode_progress.nim` (20), `single_scene_host.nim` (17),
  `utils/exif.nim` (11), and the 28 reads of `event_loop.nim`. About 4 to
  6 KB with `json_fields`.
- The app prelude's bytecode (17.4 KB of the module) stays a literal:
  deflating the preludes was a decision not taken.

## Sound on the reTerminal Sticky's buzzer: +4,080 (2026-12-23)

The sound player's second output (docs/audio.md "Playing on a buzzer"): the
shaping (`fos_piezo.c`), the interrupt and its buffers (`fos_buzzer_pcm.c`)
and the player's choice between the two. The 32 MB S3 image, one tree built
with and without it: 3,466,288 → 3,470,368. The sample timer is set on its
registers: ESP-IDF's gptimer driver alone was 2.7 KB more, on the bench build
before it.

## JSON is parsed from the string it is in: −2,128 (2026-12-26)

std/json's `parseJson(text)` copied the text into a StringStream and handed
that to std/parsejson, whose lexer (std/lexbase) pulled it back out through
the stream's procs into a buffer of its own, 8 KB at first and doubled until
it held a whole line. The image carried all of it for that one call:
`cut_reach.py` on the stock `parseJson` left 6,553 bytes unreachable
(parsejson 2,685, lexbase 1,249, json's three `parseJson` 1,050, 103 of
streams, and 1,466 of strutils: its `%` formatter, which only parsejson's
error message called).

The embedded build's std/json is now `src/embedded/patched/json.nim`
(`config.nims` `patchFile`): Nim's file with one proc changed.
`parseJson(buffer: string)` runs a lexer over the string itself, 2.8 KB
(`parseValue` 760, `lexString` 442, `nextToken` 411, `textError` 382,
`lexNumber` 333, `skipBlanks` 153 and five small ones). It is parsejson's
lexer token for token and the stock tree builder after it, so it gives the
same `JsonNode` for every text and the same `JsonParsingError` with the same
words where there is none. No quirk of the stock lexer was dropped: comments,
a comma before a closing bracket, `.5` and `5.`, a `-` alone kept as text, a
line break or a control character inside a string (a CR LF there as its CR),
`\v` and `\'`, an escape that is none kept with its backslash, a `\u` cut
short ending its string as a string, the second half of a pair alone, a byte
order mark, whatever follows a NUL, a depth of 1000. The stock lexer counted
lines as it went, for an error's words; here they are counted when an error
wants them. Every read is inside the string (`at`, which gives a NUL past the
end, as the stock buffer held one), with Nim's checks on. The Stream
overloads and `parseFile` are the stock ones: nothing in the firmware calls
them and the link drops them. `std/streams` stays, for the stream API of
JavaScript apps and the spool.

| | Bytes |
|---|---:|
| std/parsejson (75 left) | −2,839 |
| std/lexbase | −1,268 |
| strutils' `%` formatter | −1,421 |
| std/json → `patched/json.nim` (the three `parseJson` out, the lexer in) | +1,236 |
| the four together | −4,292 |
| the rest of the image | +2,164 |

The generic S3 image against main 04a716636: 3,411,808 → 3,409,680. The rest
of the image grew because the object has a new name: `link_order.txt` has a
line for `nim/lib/pure/json.nim` among its callers and none for
`patched/json.nim`, so the object stands with the unnamed modules and 491 of
the calls to it became long (5,416 long calls, from 4,925). The file was left
alone here. A build with that one line renamed had 5,010 long calls and came
to about −3.4 KB: the order written again brings that back.

What holds it: `src/embedded/tests/test_patched_json.nim` parses every text
with both parsers in one binary (the patched module imported by its path
beside std/json) and compares the trees node by node (kind, key order, a
whole number or a float and its bits, a string's bytes, a number kept as
text) or the error's type and words: a list of what the stock lexer takes and
refuses, nesting to 1,500, 6,000 generated documents whole and 6,000 damaged,
12,000 runs of tokens in no order, every prefix of 40 documents, texts whose
ends and line breaks fall at lexbase's 8,192-byte buffer and its doublings,
and the repository's own JSON (twelve samples as a frame gets them, the 83
e2e scenes, six fixture files: 2.5 MB) whole, damaged and cut short. Each of
sixteen deliberate changes to the lexer (a CR LF in a string, an error's
column, the depth, a comment's end, `nulls` read as `null`, …) fails it. A
hundred times the generated cases agree, and ten times under AddressSanitizer
is clean. `test_patched_json_readers.nim` runs the readers' own tests
(json_depth, json_text, the tz slices) with the patched module in std/json's
place, as the firmware compiles them.

Besides the bytes, a text is not held twice more while it is parsed (the
stream's copy, and lexbase's buffer, which for a document on one line grows
to hold all of it): on the host one string of 4 MB on one line peaked 4.2 MB
lower (22.7 → 18.5 MB resident).

It is not built on `frameos/utils/json_text.nim`: those are jsony's readings
(what the scene reader's typed fields took), another set of leniencies than
parsejson's, and std/json's callers are held to parsejson's.

Looked at and left, the writer and the accessors (main's map): `toUgly` 714,
`copy` 536, `escapeJsonUnquoted` 458, `==` 391, `hash` 346, `%` 297, `{}`
216, `$` 182, `delete` 181, `escapeJson` 156, the rest under 90 each. Each
has callers that run on a frame (`hash`: the event loop's and the rhythm's
state keys; `delete`: a persisted state and a layout's props; `escapeJson`:
four writers of text for a plane); `pretty` is not in the image, and the
inline ones are one copy already (`fold_nim_inlines.py`).

## Back at 97 % after 2026.12.8: the cuts that change nothing (2026-12-24)

The generic S3 image by release: 2026.12.6 3,242,160 (89.9 %), 2026.12.7
3,422,496, 2026.12.8 **3,487,136 (96.7 % of the 3520 KB slot)**, 243,104 over
the 90 % line (3,244,032). Most of the +245 KB: Nim +127.5 KB
(`display_list.nim` 39.9, `svg_frames` 17.1, `layout` 11.1, the system apps'
bytecode 9.2, `ink_light` 9.1), the C shell +57 KB (sound and the EMDX most of
it), LittleFS 19.7, minimp3 15.8, the string pool 10, display drivers 6.7.

On a local build of 2026.12.8 (3,489,616):

| Cut | Saved |
|---|---:|
| `link_order.txt` written again (`link_order.py optimize`): long calls 6,831 → 5,335 | 4,800 in the image |
| what no pixel loop waits on in the -O2 modules marked `{.rarely.}` (GCC's `cold`, compiled for size: `common.nim` `rarelyDecl`): the seven slow blend modes, strokes, rounded rectangles, turning a picture, a gradient's setup | 9,252 in the objects |
| settings with nothing behind them (below) | 6.6 KB by archive |

**3,489,616 → 3,469,904 (−19,712), 96.3 %.** The blend modes run slower for it
(hue, saturation, color, luminosity, soft light, burn, dodge): not benched on
a board.

### Settings with nothing behind them

Each is a feature no path of the firmware reaches (`sdkconfig.defaults` says
why, by name): `select()` on a UART (2.8 KB: the VFS, the UART's and the USB
console's), reads and writes of an encrypted partition (0.7 KB), AES-GCM's
fallback for other ciphers and writing PEM (2.8 KB), and five of NimBLE's
(0.2 KB).

Looked at and left on, because something could notice:

- `MBEDTLS_ECDSA_DETERMINISTIC`: without it the frame's own HTTPS signs with a
  random nonce, and a weak one gives the key away.
- `BT_NIMBLE_HS_PVCY`: keyboards with a private address pair through it.
  `EXTRA_ADV_FIELDS`: a device that advertises one of those fields would no
  longer read as before.
- `LOG_DYNAMIC_LEVEL_CONTROL`: the cloud link silences ESP-IDF's websocket
  lines with it.
- ESP-IDF's logs at ERROR, the flash driver in ROM, no CCM / RSA key exchange /
  P-521: each loses something (a log line, newer flash chips, a server).

## pixie inflates with the ROM's tinfl: −3,165 (2026-12-26)

The image inflated two ways: the ROM's tinfl (miniz 1.15's, 4.4 KB that cost
no flash) for a gzip'd HTTP body, the scenes over USB and the bytecode the
image holds deflated, and pixie's own `inflatestream.nim` for a PNG's rows,
the built-in face's glyph blocks, a file's deflated slice (a zip's entry, a
PDF's stream) and the time zone aliases. Under `frameosEmbedded` every stream
of that module now goes through `tinfl_decompress` (`romInflateStream`), and
its own machinery (the Huffman tables, the block loop, the bit reader) is not
linked: `inflatestream.nim` 4,633 → 1,708 bytes, std's `reverseBits` 136 and
104 bytes of words nothing says any more; by the map of a local build that
held this cut and the two beside it (3,411,808 → 3,404,352 together). The
module's calls, and what they hand to whom, are as they were, and a host, the
wasm runtime and a Pi run its own code as before.

**Memory.** A stream (a PNG) takes one block of 43,768 bytes from Nim's heap
(PSRAM first): tinfl's state, 10,992, and the 32 KB window. It took a
65,824-byte buffer and 5.6 KB of the render task's stack for the tables
(`inflateBlockStream`'s frame); the stack under a PNG or a glyph is now 400
bytes of the inflater's own, tinfl's 288 among them. A block of a known size
up to the window (a glyph block of the built-in face, 2 KB against a 7.8 KB
dictionary) is inflated in room of its own size as before, but tinfl's state
and a copy of the dictionary stand before it: 21 KB for the call where it
was 2.3.

**Speed.** Not measured on a board. Under QEMU's instruction count (an
emulated S3, the module at -Os as the firmware builds it, the ROM's own
tinfl): a photo's stream (474 KB to 787 KB) runs 3.4 times fewer instructions
through tinfl, the built-in face's 26 blocks 1.45 times fewer, the state
zeroed and the dictionary copied for each. QEMU has no cache and no PSRAM:
tinfl's tables are in the block in PSRAM where pixie's were on the stack.

**The ROM's tinfl cannot be mended**, and three things it does with a stream
no deflater writes are handled where it is called (the comment over
`romInflateStream`, a stream of each in `pixie/tests/test_inflate_rom.nim`):

- a length code of 286 or 287 is a match of no bytes whose copy loop writes
  three before it looks, up to three past the room it was given: the room has
  eight bytes more than tinfl is told, and an output that says it went past
  is refused;
- a tree of one code makes every other bit pattern "a zero, of no bits", so
  such a stream writes zeros for ever and reads nothing: a call that filled
  half a window and took no input is refused;
- told no more input follows it reads zeros past the end: it is always told
  more follows, and a stream cut short is refused when there is none.

What it inflates differently from pixie's own code is on such streams alone.
A reference back past the first byte of a stream of unknown length reads
zeros where pixie's code refuses the stream; a 286 or 287 with room is a
match of three bytes; and a refusal's words can be the other of the two
("Cannot read further, at end of buffer", "Invalid buffer, unable to
uncompress"), which nothing matches on. A block of a known size that comes
out up to 288 bytes longer than it said is handed over in a few cases
pixie's code refused. A PNG's rows are still checked against its header, and
a glyph block against its length.

**How it is tested without a board.** `-d:pixieRomInflater` builds the same
path on a host over miniz 1.15's own `tinfl_decompress`
(`pixie/tests/tinfl`, cut out of miniz.c with the ROM's build options), and
`make test-pixie` runs the inflater's tests, the PNG suite and the indexed
font's a second time that way (`<test>@rom`); `make fuzz-pixie` runs
`fuzz_inflate`, `fuzz_png` and `fuzz_indexed_font` a second time under
AddressSanitizer. That the ROM is that source was checked once: 3,230 broken
variants of 14 streams, each through a wrapping window in pieces and through
a sized buffer, gave the same statuses, counts, bytes and overruns from the
miniz source on a host and from the ROMs QEMU has (ESP32-S3, classic ESP32,
ESP32-C3). **The fuzzers do not run on the ESP32's path itself**: no fuzzer
runs on a board or against a ROM, and the S31's ROM was not compared (there
is no emulator of it).

`link_order.txt` names `nim/lib/pure/bitops.nim`, which the image no longer
has (`link_order: 1 entries ... match no object now`): the next
`link_order.py optimize` drops the line.

## An attribute is trimmed with one rune reader: −1,872 (2026-12-26)

The biggest function of Nim's library in the image was std/unicode's `strip`,
2,108 bytes: it reads a rune in three places, and each is `fastRuneAt`
written out whole, the six lengths a UTF-8 rune can have with a bounds check
a byte. It is what `s.strip()` means in a module that imports strutils and
unicode both, so the SVG reader trimmed every attribute with it (21 calls)
and the layout a text it cuts short.

`stripped` in pixie's `common.nim` is the same loops with the reader called
(`runeAfter`: one loop over a lead's length where std's has a case a length,
250 bytes), and it asks `isWhiteSpace` where std's goes by a list of its own
of the same 25 runes. 421 and 250 bytes for the 2,108, the list's 100 and
the 52 of a wrapper, and a caller passes one argument where it passed five:
3,411,808 → 3,409,936, built alone. With `fastRuneAt` itself in `runeAfter`
it was −1,520: that reader is 594 bytes a copy.

It gives what std's gives, its oddities included: a space of several bytes at
the end of a text is not taken off (read backwards, its last byte is a rune
by itself). `pixie/tests/test_stripped.nim` holds the reader to `fastRuneAt`
for every first byte with every count of bytes after it, and `stripped` to
std's `strip` on 7.8 million texts: every text of up to five bytes out of the
ones white space is written with and the ones that break a rune, every rune
by itself, and long random ones. One kind of text differs. Bytes that are no
UTF-8, read as spaces to the end going forward and as something else going
back, leave std's with −1 bytes to keep, which is a RangeDefect there (1,855
of the test's texts); `stripped` leaves nothing.

A trim is three or four calls where it was inline, once an attribute of a
parse. `strutils.strip` would be smaller still (it is in the image, 154
bytes), but it knows six spaces: a no-break space before a number would stay.

## The new code of 2026.12.7 and .8, written shorter: −13,648 (2026-12-24)

The same pictures, sounds and answers, less code. On a local build of
2026.12.8, 3,489,616 → **3,475,968 (96.4 %)**; by object, before the link:

| Where | Saved |
|---|---:|
| `ui/display_list.nim`: one `repaint` for what a move, a scroll and a dragged group each wrote out, one reader of where an item's groups put it, the glyphs' bounds worked out in one place | 6,963 |
| `utils/svg_frames.nim`: a held frame is a ref and no `Option` of a large value (whose copies and destroys were most of it), one search for the newest, one mover of rows | 3,757 |
| `render_probe.nim`: its line through two helpers | 1,610 |
| std's `options`, no longer made for a held frame | 565 |
| `ui/layout.nim`: one maker of a region | 159 |
| `fos_emdx.c`, `fos_audio_player.c`: one way out of a failure, one skip over a sound's bytes | not split out |
| `-fno-inline-functions-called-once` for seven files of `main` | about 1,700 |

The flag is a file's own: measured one at a time, most of `main` is smaller
without it (−564 for all of them together, −2,929 for the best of each).
`fos_mix.c` and `fos_piezo.c` would win 510 more and were left alone, because
their loops run for every sample.

## base64 as one loop each way: −1,369 (2026-12-26)

Nim's `std/base64` as the firmware has it (`src/embedded/patched/base64.nim`:
a data URL's picture, a request's or an answer's body and an asset's bytes to
and from a scene's JavaScript) wrote its encoder out four times and its
decoder three: the loop over whole groups and each tail, the encoder once for
the usual alphabet and once for the URL-safe one. One loop each way now takes
a group of any size, the alphabet picked when it runs: `encode` 1,073 → 181
bytes, `decode` 959 → 482, by the map of a local build that held this cut and
the two around it (3,411,808 → 3,404,352 together).

Every answer is the stock module's, its errors too (the invalid character's
message, and the `IndexDefect` of a text that white space leaves ending inside
a group): `tests/test_patched_base64_stock.nim` has both modules in one
program and holds the patched one to `std/base64` on every length to 300 both
ways, every text to four characters over fifteen that decode tells apart, to
seven over six of them, and 200,000 random ones (16 million texts with
`-d:base64Long`, a character longer each). It is not slower: on a host at
`-Os`, 3 MB are encoded in 6.7 ms where the stock code takes 23.2, and decoded
in 13.0 where it takes 17.1.

The image's other base64s stay, because each reads its own texts: Mbed TLS's
(819 bytes: certificates and the WebSocket key, in constant time, no white
space but a line's end), QuickJS's (2.1 KB: `Uint8Array`'s `toBase64` and
`fromBase64`, with their own alphabets, options and errors) and
`fos_minisig.c`'s (175 bytes, a signature's two lines). None could stand in
for Nim's without changing which texts a scene's `decode` takes.

## The climate sensor for scenes: +1,088 (2026-12-25)

`frameos.climate()` and `app.frame.climate` (docs/climate.md), the console's
`climate` and the reading kept between them; the SHT4x driver was in the image
for the e-paper waveforms. `esp32-s3-32mb`: 3,458,464 → 3,459,552.

## The rasterizer's setup is built for size: −3,792 (2026-12-26)

`pixie/paths.nim` is the largest of the ten modules compiled at -O2 for their
loops (73,386 bytes of object), and half of it is no loop: a fill's and a
stroke's setup, the parse of a path's text, the coverage and glyph caches, a
path's own commands, each larger at -O2 for nothing. The cuts of 2026-12-24
marked four of its procs `{.rarely.}` (GCC's `cold`: that function compiled
for size, `common.nim` `rarelyDecl`): a stroke's shapes, a rounded
rectangle. Now the mark is the rule in that module and no mark the
exception: 56 more of the procs the firmware links, and nine it does not
link today.

| | main 04a716636 | with the marks | |
|---|---:|---:|---:|
| generic S3 image | 3,411,808 (94.65 %) | 3,408,016 (94.55 %) | −3,792 |
| `paths.nim` in the map | 65,930 | 62,197 | −3,733 |
| its 62 functions built for size, linked | 30,160 | 26,398 | −3,762 |
| its 75 others, linked | 34,735 | 34,760 | +25 |
| its object by the S31's compiler (RISC-V), one file | 73,102 | 65,648 | −7,454 |

**Which procs stay at -O2 is a profile's answer.** A host benchmark
(`-d:release`, no SIMD, under callgrind) drew every repo sample that renders
offline and the frame bench's benchmark scenes through the interpreter, 199
scenes into an 800x480 canvas of each format the firmware draws in (RGB565,
four bits of grey, eight of luma, RGBX), with the glyph and coverage caches
as an 8 MB board sets them: 106.3 G instructions, 25.8 % of them in
`paths.nim` (QuickJS and the other C 34.6 %, the JPEG decoder 28.4 %,
`paints` 1.9 %, `common` 1.9 %, `internal` 0.6 %, `blends` 0.5 %,
`resample` 0.4 %, `images` 0.3 %). A proc with a tenth of a percent or more
is left as it was:

| proc | of the profile | bytes |
|---|---:|---:|
| `fillShapes` (a scanline's coverage is compiled into it) | 9.09 % | 6,022 |
| `fillCoverageGrey` | 4.04 % | 1,779 |
| `gradientFillRows` | 2.98 % | 1,848 |
| `fillCoverage565` | 1.36 % | 1,465 |
| `blendLineCoverageNormal` | 1.20 % | 271 |
| `partitionSegments` | 1.16 % | 2,200 |
| `blitGlyph` | 0.80 % | 412 |
| `shapesToSegments` | 0.57 % | 551 |
| `storeGreyLine` | 0.53 % | 942 |
| `fillHits565` | 0.50 % | 1,781 |
| `transform` (a path's, a shape's) | 0.32 % | 969 |
| `blendSpanGrey` | 0.31 % | 1,660 |
| `addCubic` | 0.26 % | 1,082 |
| `computeBounds` (of segments) | 0.25 % | 687 |
| `fillHitsGrey` | 0.25 % | 819 |
| `blendLineNormal` | 0.25 % | 185 |
| `addJoin` | 0.21 % | 1,247 |
| `fillCoverage` | 0.19 % | 523 |
| `fillHits` | 0.18 % | 1,315 |
| `rasterizeMask` | 0.10 % | 1,282 |
| `blitMask` | 0.10 % | 438 |
| `addSegment` | 0.10 % | 258 |

With them, unmarked: what they call on the way to their loops and in them
(`parameterCount`, `initPartitionEntry`, `requiresAntiAliasing`,
`maxEntryCount`, `addQuadratic`, `addRoundJoin`, `makeCircle`, `makeRect`),
the rest of their families that these scenes did not reach (a row blended as
a mask or overwritten, `storeColor`, `spanFill`, `clearUnsafe`), and
`fillWholePixels` with `onWholePixels` before it (0.09 %): every box and
bevel of a desktop is its rows, a dragged window's frame is mostly that, and
the benchmark drags nothing. That is 25.1 of the 25.8 %.

The other 0.65 % is in procs now built for size: `commandsToShapes` 0.08
(a path's commands one by one; the flattening it calls is in the table),
`strokeShapes` 0.08 (marked on 2026-12-24), the parse of a path's text 0.08,
`rasterizeGlyph` 0.07 (a glyph not in the cache), `fillPath` 0.04,
`findCoverage` 0.04, and **a glyph's way from the cache to its blit**:
`fillGlyph` 0.08, `fromGlyphCache` 0.03, `findGlyph` 0.02, 0.13 % together
beside `blitGlyph`'s 0.80. At -O2 `fillGlyph` held two copies of `blitGlyph`
and now calls it, a call a glyph more. Not measured on a board.

| built for size now | S3 object | by the S31's compiler |
|---|---:|---:|
| `fillPath` | −229 | −2,118 |
| `fillFromCoverageCache` | −401 | −922 |
| `fillGradientBox` | −376 | −760 |
| `rasterizeGlyph` | −556 | −578 |
| `fillGlyph` | −516 | −590 |
| `closedShapes` | −181 | −250 |
| `parsePath` with its number and command readers | −184 | −398 |
| `fillPathText`, `strokePathText`, `strokeSolidShapes` | −432 | −510 |
| `commandsToShapes`, `addArc`, `endpointToCenterArcParams` | −464 | −180 |
| `shapeBounds`, `computeBounds` (of a path), `localBounds` | −280 | −282 |
| the two caches' own (find, keep, evict, rehash, clear; 15 procs) | −259 | −576 |
| the other 23 | −157 | −258 |
| | −4,035 | −7,422 |

**A call of a cold function is taken for one that seldom happens**, in the
proc that makes it: the branch that leads to the call is laid out as the
unlikely one, and where the call is on every way through, what follows it is
compiled for size too. `fillWholePixels` asks `onWholePixels` first; with
that marked, its rows went from 640 instructions to 619, few of them the
same. So what a loop's proc calls before its loop or in it is not marked, and
`test_esp32_nim_hot_modules.py` holds the list of the module's unmarked
procs: one added there is marked, or named in the test. The same reaches the
modules that call into `paths`: twelve functions of `svg`, `opentype`,
`fonts`, `layout`, `qr` and `memory` now stand in `.text.unlikely`, the code
they were (+13 bytes together; those modules are built for size anyway).
An `{.inline.}` proc that only marked procs call is compiled as they are.

**The loops are the code they were.** Function by function, main's object
against the new one (objdump, addresses and the assembler's alignment
padding aside): of the 88 not marked, on the S3 75 are the same to the
instruction and 11 but for an instruction the assembler widened to align
another; by the S31's compiler 87 are the same. `addQuadratic` has two float
registers exchanged and two literals in the other order, the same 204
instructions (S3 alone). `makeCircle`, a round join's circle, has the setup
of a stroke's first circle laid out for size (it calls three marked procs
there; 307 → 248 bytes linked); its copy loop is the same. No board has run
it.

**The other way round was built first, and is not what merged**: `paths` off
the -O2 list, built for size like the rest of the image, its loops marked
`{.hotLoop.}`. It measured 3,405,904 (−5,904), 2.1 KB more than the marks:
a stroke's joins and a mask's rasterizing were built for size in it too, and
the hooks the compiler writes (2.3 KB at -O2 here), which no mark reaches.
What it taught:

- A function with `optimize("O2")` in a file compiled -Os is not the function
  an -O2 file gives. Three things are decided once a file and hold inside
  the attribute: register allocation by region (`-fira-region=one` under
  -Os; `"ira-region=mixed"` in the attribute restores it), how short a
  common tail two branches are joined for (`--param=min-crossjump-insns`, 1
  under -Os and 5 at -O2: only the file's command line can say it, and
  without it a loop lost its zero-overhead `loop` instruction), and the
  assembler's `-mtarget-align`. With all three, 28 of 33 marked procs were
  the instructions the -O2 module has.
- A marked proc and an unmarked one have different options to the inliner.
  An unmarked `{.inline.}` helper is still compiled into a marked proc, but
  decides about its own callees for size: a helper two inline procs down
  came back as a call (vmath's `fractional`, system's `zeroMem`, chroma's
  `asRgbx`). A marked proc is never compiled into an unmarked caller. A hook
  the compiler writes (`=destroy`) cannot be marked.
- **On RISC-V the attribute does not bring -O2's code at all.** GCC's RISC-V
  backend picks its cost table from the command line when it starts: in a
  file compiled -Os a division by a constant is a `divu` in every function,
  marked or not, where the -O2 file has a multiply and a shift
  (`blendLineMask`: four `divu` a pixel for four `mulhu`; `fillCoverageGrey`
  19 for 1). So on the S31 the module would have had to stay on the -O2
  list, and gain nothing. The same holds today for the `{.hotLoop.}` procs
  of FrameOS's own packers, dithers and color fits on the S31, which stand
  in files compiled -Os: not measured on a board.

The marks need no option of their own, take 7 KB off the S31's object, and
leave a proc nobody classified at -O2, where the mistake costs bytes and not
frames.

**The checks in a `{.hotLoop.}` proc.** `drop_nim_dead_checks.py` did not
take a definition that starts with `__attribute__((optimize("O2", ...)))`
for a definition (the strings in it), so the 33 procs marked `{.hotLoop.}`
kept every error check, and each caller kept the check after calling one.
It reads them now: 5,580 → 5,628 checks dropped, 760 → 772 procs that
cannot raise; `asset_colors` −86 in the map.

All of the above is measured on 04a716636. On a52a8dc8e, after "No error
check after making an object" below: the object 73,625 → 69,302 (−4,323) on
the S3 and 73,076 → 65,618 by the S31's compiler, the same 86 and 87
functions the same; 6,084 → 6,134 checks dropped after 825 → 838 procs.

**The other -O2 modules have no such remainder.** Compiled for size whole,
`images` is −8,084, and it is `blendLineAny`, `blendSampleLineAny`,
`getRgbaSmooth` and the draws: loops. `common` −1,981 (its row copies and
grey fills about 1,050, the hooks the compiler writes 540, constructors and
conversions about 400), `paints` −2,522 (`row` and `greyRow` 1,664, hooks
210; a gradient's setup was marked on 2026-12-24). Half a KB each at most
that a mark could take on the S3: left as they are. `blends` is the modes
("The -O2 modules, per module").
By the S31's compiler -O2 costs more in each (`images` −10,082 for size,
`common` −3,204, `paints` −3,014, `blends` −1,180), most of it in the same
loops.

Looked at, not taken: `cold` with `optimize("Os")` beside it in `rarelyDecl`
(−385 on `paths`, with the inliner's rules above between every marked proc
and what calls it); the five passes of `FOS_COLD_OPTIONS` named off for the
marked procs (+309: they pay in this module).

## Nim's library where the image did not need it: −8,272 (2026-12-26)

Three things the firmware carried from Nim's library for work it does not
do, or does with a subtraction. The generic S3 image against main 04a716636:
3,411,808 → 3,403,536.

| | Bytes |
|---|---:|
| The interpreter's checkpoints compile to nothing | −3,315 |
| Time taken is a difference of the clock's ticks | −4,188 |
| `&"{text}"` adds the string as it is | −769 |

**The checkpoints.** The interpreter marks where a render is (`node:start`,
`node:done`, `event:start`) for a Pi's metrics, which say after a crash what
was running (`runtime_diagnostics.nim`). An ESP32 starts no such record
(`markRuntimeStart` is the Linux runner's) and has no reader of it, so each
mark returned at its first line, behind a lock. But the module made a boot
id at start with std/random, and with it came `reboot_reason.nim`, which
reads systemd's note of the service's last exit under `/srv/frameos`. Under
`frameosEmbedded` the mark is a template that compiles to nothing:
`reboot_reason.nim` 1,722, `runtime_diagnostics.nim` 668, std/random 523,
`hal/entropy.nim` 37, and 365 at the interpreter's three marks, whose
arguments are no longer made.

**The clock.** `getMonoTime() - start` is a std/times `Duration`: the
difference split into seconds and nanoseconds and normalized, and
`inMilliseconds` puts the two back together through `convert`. That was
2,085 bytes of std/times and std/monotimes for a subtraction and a division
(`initDuration` 596, `convert` 521, `normalize` 273, `inMilliseconds` 232,
`inNanoseconds` 126, `inSeconds` 63, a table 64, monotimes' `-`, `+` and
`<=` 210), called from every place that times something, with two or three
calls and their checks at each. Now
`hal/clock.nim` has `nanosSince`, `millisSince` and `millisBetween`, one call
where one is asked (189 bytes for the three; std/monotimes' `ticks` is a call
too, so the arithmetic written out at each place was no smaller than the
Duration), a timed phase ends with one call (`probeEnd`, pixie's
`pathProbeEnd`, `readTook`), and the JavaScript budget's deadline and a
`frameos.sleep`'s end are kept as ticks. The places that timed something are
2.5 KB smaller for it (`app_runtime.nim` 634, `svg_frames.nim` 469,
`single_scene_host.nim` 237, pixie's `paths.nim` 218, `embedded_main.nim`
203, …). Milliseconds are cut off toward zero, as `inMilliseconds` cut them:
`hal/tests/test_clock.nim` holds the helpers to the Duration for 20,000
differences either way round. With the probe off a render runs what it ran;
with it on, and at every native call a script makes, the clock costs less
than it did.

**`&"{text}"`.** strformat's `formatValue` for a string with no format of
its own handed it to `alignString` with a width of 0, which returns a copy:
`alignString` 382, the `validateUtf8` it counts runes with 249 and its
`runeLen` 38, `repeat` 67, and `formatValue` itself 102 → 73. The embedded
build's strformat is `src/embedded/patched/strformat.nim`: Nim's file, where
an empty format, known when compiling, adds the string. A `{name:>8}` is
formatted as before (`test_patched_strformat.nim`).

Measured and left, with what `cut_reach.py` and the map say of main:

- **std/streams** 2,496. A stream's procs nobody calls are kept by their
  addresses in `newFileStream` and `newStringStream` (`fsReadLine` with
  syncio's `readLine` 416, `fsPeekData`, `ssPeekData`, `fsReadDataStr`,
  `ssReadDataStr`: 1,000 together). A patched module could leave them nil,
  but `readLine`'s fallback then reads a lone CR another way than a file's
  own does; without that one it is 546.
- **syncio** 2,285, **ospaths2** 1,668, **pathnorm** 1,072, **osdirs** 489,
  **oserrors** 448: the assets API of JavaScript apps, `resolveAssetPath`'s
  `normalizedPath` and `isAbsolute`, the fonts, the spool. In use.
  `changeFileExt` and `extractFilename` with what only they call are 636,
  for one or two callers each: local helpers would take back about 0.4 KB.
- **envvars** 250: none of it is the module's own code. Nim puts the hooks of
  a few generic types there, and `app_runtime.nim`, `jsx.nim`, `layout.nim`
  and others call them.
- **uri** 609 with `decode_helpers` 185: `encodeUrl` for a picture's query
  and `decodeUrl` for a `data:` URL.
- **algorithm** 844: `sort` for a `seq[string]`, the font list and the asset
  list. A smaller sort is a quadratic one, slow on a card with many files.
- **std/unicode**: `strip` is 2,108 (three copies of the UTF-8 decoder
  inline), called from pixie's SVG reader and the UI's spans, and `toUTF8`
  706 for three callers, where `json_text.nim` does the same in 207. A
  patched std/unicode with one decoder would be about 1.7 KB less, by
  estimate: not built.

## A failure is one call, and strtod is QuickJS's: −22,704 (2026-12-24)

Measured on top of that day's two cuts above and the Defect guard of #1525
(not on main then), together 3,347,680 bytes; local builds of the 8 MB S3
image:

| | Bytes | |
|---|---:|---:|
| Before | 3,347,680 | 92.9 % |
| pixie's failures through `failPixie` | 3,335,760 | −11,920 |
| FrameOS's through `failValue`, `failIo`, `failJs` | 3,333,328 | −2,432 |
| `strtod` on `js_atod` | 3,324,976 | −8,352 |

**A failure is one call.** `raise newException(PixieError, "...")` written
where it happens is the error object made there: an allocation, its type,
its name and its message stored, the raise. The generated C had 703 of them,
439 from pixie, most through a `failInvalid` template that put a copy at
every use. A proc that is `noinline, noreturn` and raises is a call with the
message's address, about 30 bytes less a site: `failPixie` (pixie's
`common.nim`), `failValue` and `failIo` (`frameos/utils/failing.nim`),
`failJs` (burrito.nim). 264 raises are left, the standard library's and the
packages' among them (`Option.get`, `seq.delete`, zippy), and those that
name the error they came from. `test_esp32_fail_calls.py` keeps a new one of
the four kinds out of the firmware's modules. (#1211 did this to the
generated C and was declined; this is the source saying it.)

**strtod.** newlib's is 7.8 KB with what stands behind it (`_strtod_l`
3.3 KB, `__gethex`, the mprec big numbers), for Nim's `parseFloat`, cJSON's
numbers, the settings and the console. `main/fos_strtod.c` is the `--wrap`
for it over QuickJS's `js_atod`, which is in the image anyway, as
`fos_printf.c` prints a double through `js_dtoa`. It reads what the C
library reads (`tests/test_fos_strtod.c`: 520,000 numbers, the value bit for
bit and the end at the same character), but for a decimal number written
with more than 38 significant digits that lies within its 38th of the
midpoint of two doubles, and a hexadecimal one with no digit before its
point.

**Looked at, not done:**

- A string or seq let go is written out where it happens too
  (`if (s.p && !(s.p->cap & NIM_STRLIT_FLAG)) dealloc(s.p)`, 12 bytes, about
  3,500 times); as a call it would be 5, ≈ −24 KB. The compiler writes it,
  no source does, so only a pass over the generated C could change it: the
  kind declined with #1211. (The owner asked for this one on 2026-12-25:
  "A string or a seq let go is one call" below, −12.3 KB by itself.)
- The merged C strings (159 KB, 6,203 of them): 62 KB are format strings
  (17 KB of them the JSON of log lines), 47 KB words a person reads on the
  console or in an error. Nothing in it repeats.
- Nothing over 8 KB hides outside Nim and QuickJS: `client_task` 7.8 KB,
  `http_parser_execute` 7.6 KB, `render_once` 7.6 KB.

## No error check after making an object: −2,608 (2026-12-26)

`drop_nim_dead_checks.py` takes out the error check after a call that cannot
raise, and until now nothing that allocates was such a call: `nimNewObj`
names `raiseOverflow` (its header added to the size), `nimIncRef` too (16
added to the count), and the allocator under them ends in `raiseOutOfMem`.
None of the three can leave a flag for the check to find:

- The allocator (`patched_malloc.nim`) calls C of the firmware that calls no
  Nim, and where memory is gone for good `raiseOutOfMem` exits: it never
  returns. The pass reads its body and stops the build if its last statement
  is not `exit`.
- A ref count that overflows is 2^27 references to one object, 512 MB of
  pointers.
- All 395 calls of `nimNewObj` and `nimNewObjUninit` pass `sizeof(T)`, so the
  sum cannot overflow; the pass stops the build on a call that passes
  anything else.

5,580 checks dropped after 760 procs became 6,078 after 825. The seq and
string makers stay as they were: their sizes are a caller's numbers, and a
`newSeq` of 2^30 elements does raise. Counting them clean as well would be
1,150 checks more (measured on the generated C, not built): not true, so not
done.

| | bytes | of the slot |
|---|---:|---:|
| main (04a716636) | 3,411,808 | 94.65 % |
| this | 3,409,200 | 94.58 % |

What is left: 16,700 checks, of which 4,700 follow a clean call and stay
because the flag may be pending from a call before it with no check of its
own (2,300 of those at a label, where they are needed), and the rest follow
calls that do raise: `failedAssertAt` 490, `failPixie` 464, std/json's `{}`
233, a cyclic ref's destructor.

## The shell reads a cJSON field in one call: −1,360 (2026-12-26)

The C in `main/` reads and builds JSON with cJSON, and a field was read in
three steps written out where it happened: `cJSON_GetObjectItem`, a
`cJSON_IsString` (or `IsNumber`, `IsObject`, `IsArray`, `IsBool`, `IsTrue`),
then the value. Its 20 files that use cJSON found an item in 249 places and
asked its kind in 279. `main/fos_json.h` has those steps once for each kind,
made of cJSON's own calls, so an answer is what the written-out code gave: a
missing key, a NULL object and a value of another kind are all "not there".

| | |
|---|---|
| `fos_json_str` | a string field's text, or NULL |
| `fos_json_number`, `fos_json_object`, `fos_json_array` | the item when it is one, or NULL |
| `fos_json_int(object, key, fallback)` | a number's `valueint`, or the fallback |
| `fos_json_bool` | 1 or 0, and -1 for what is neither |
| `fos_json_true` | `cJSON_IsTrue` of the field |
| `fos_json_number_in(object, key, lo, hi, &out)` | a number within the two, compared as the doubles they are |
| `fos_json_add_number(object, key, value)` | `cJSON_AddNumberToObject` for a whole number |

The last one is the writing side. `cJSON_AddNumberToObject` takes a double
and the S3 has no double FPU, so each place that added an `int`, a
`uint32_t`, a `size_t` or an `int64_t` first called libgcc for the double
(`__floatsidf`, `__floatunsidf`, `__floatdidf`: 114 such calls in the
shell). `fos_json_add_number` picks by the value's own type (`_Generic`) one
of three functions that take the integer and make the double once; a
`double`, a `float` and a `uint64_t` go to cJSON as they did, so what is
written is what `cJSON_AddNumberToObject(object, key, value)` writes.

Three more shapes went with them: a message of the cloud link sent and let go
(`ws_send_json`, `cJSON_Delete`: 16 places, now `ws_send_and_free`), the
head of an asset verb's answer (its id where it has one, its type: 7 places,
`asset_message`), and in the frame document of the HTTP API an object made
and added with the one call cJSON has for it (`cJSON_AddObjectToObject`,
`cJSON_AddArrayToObject`: 15 places that wrote `cJSON_CreateObject` and
`cJSON_AddItemToObject`).

The S3 generic image, against main 04a716636. The first and the last row are
whole builds; the steps between are the build's own link run again with the
objects changed so far, which gave a whole build's size to the byte both
times the two were compared. The last column is the same objects linked with
the helpers' object beside `fos_cloud.c.obj` (below):

| | Image | Δ | helpers in reach |
|---|---:|---:|---:|
| main | 3,411,808 (94.65 %) | | |
| a field read in one call (184 places in 14 files) | 3,411,232 | −576 | −1,136 |
| a whole number added without a double at the place (73) | 3,410,688 | −544 | −736 |
| a message sent and let go, an asset answer's head (23) | 3,410,592 | −96 | |
| the frame document's objects added as they are made (15) | 3,410,448 (94.62 %) | −144 | −256 for the two |
| | | **−1,360** | −2,128 |

Still written out where they are: 77 `cJSON_GetObjectItem` (of 249), 90
questions of a kind (of 279), 8 `cJSON_AddNumberToObject` (of 81) and 49
calls for a double (of 114).

By file, the code and literals of each object as the build compiles it:
`fos_cloud` −1,215, `fos_http` −694, `fos_frame_settings` −624,
`fos_settings` −492, `fos_scene_store` −295, `fos_scenes` −236, `fos_voice`
−168, `fos_commands` −111, `fos_voice_binding` −90, `fos_schedule` −79,
`fos_store` −76, `fos_console` −49, `fos_emdx` −30, `fos_assets` −25,
`fos_ota` −9, `fos_sound` +1, and the helpers themselves +496: −3,696. An
object is assembled with every call long (6 bytes and a 4-byte literal for
each function called), and the linker makes the ones in reach 3 bytes, so
the image moves by about a third of what the objects do.

**A new object stands out of reach of half its callers.**
`link_order.txt` does not name `fos_json.c.obj`, so it stands where the
file's `*` puts it, after everything ordered: 470 to 630 KB from `fos_http`,
`fos_scenes`, `fos_frame_settings`, `fos_store`, `fos_voice`,
`fos_voice_binding`, `fos_schedule` and `fos_console`, whose calls to it
stay 6 bytes and a literal, and in reach of `fos_cloud`, `fos_settings`,
`fos_scene_store`, `fos_commands` and the rest. Linked with it beside
`fos_cloud.c.obj` the same objects are 3,409,680 bytes, 768 fewer: what the
file gives once it is written again from a finished build. The build's own
count says the same: 200 calls between functions in flash fewer (87,875 →
87,675) and 149 more of them long (4,925 → 5,074). The file is not touched
here (stale costs bytes, never correctness), and the bodies were not put in
one of the callers to get there: where an object stands is the link order's
to say.

**What a place is worth**, with the helpers in reach and their own 496
bytes paid: a field read 6 bytes (3 as built), a whole number added 10 (7).
The reads were estimated at 2 to 3 KB by counting a call as the 10 bytes it
is in an object.

Off the firmware the helpers are the header's own (`static inline` without
`ESP_PLATFORM`): the host tests of `fos_scene_store.c`,
`fos_voice_binding.c` and `fos_sound.c` are built from fixed lists of files,
and need no new one.

Two things are not what they were, neither one a document's bytes. Where an
empty object was made inside the call that added it, the written-out code
leaked it when the add found no memory, and cJSON's own call lets it go. And
a string item whose text is NULL, which no parse makes, is no string to any
reader now: some places asked that already (`&& item->valuestring`), the
others would have read through it.

Left as written:

- a place that needs the item for more than one answer: a `payload`, a
  `schedule` or its `events` that is an object, a null or absent, a
  `renderScale` that is null or a number, a store `version` that is a string
  or a number, `show` (anything but false), the frame API's bools that may
  be numbers (`json_bool_item`);
- `ws_handle_set_settings`' own items and `fos_settings_table.c`,
  `fos_cloud_contract.c` and `fos_config_parse.c` (the settings table's
  walks, with tests that read them), `fos_client.c`'s one read;
- lines a test reads as text (`cJSON_GetObjectItem(root, "scopes")`, the
  pushed scene's `scene_id` and `state`, a patch's `checksum`);
- a number that is a double already (`renderScale`, `refreshInterval`), a
  `uint64_t` (`capacityBytes`) and an asset's `size` chosen from two widths;
- `ws_ack(id, false, "...")` and `ws_ack(id, true, NULL)` as two functions
  of fewer arguments: 72 places, about 0.15 KB, and no JSON.

Checked: `tests/test_fos_json.c` holds each reader to the calls it stands
for over a field of every kind (and no field, and no object), and each
width's add to `cJSON_AddNumberToObject` of the same value, the text printed
and both numbers kept, at the ends of every integer type the shell adds
(945 checks; `test_esp32_json.py` builds it where there is an ESP-IDF
checkout, as `test_esp32_sound.py` does its own). The scene store's host
test prints what it printed on main to the byte, and the voice binding's and
the sound's pass, each built with its own command line. Not run on a board.

## A string or a seq let go is one call: −21,888 with the link order (2026-12-25)

Where a string or a seq of plain values goes out of scope Nim writes

```c
if (s.p && !(s.p->cap & NIM_STRLIT_FLAG)) {
 dealloc(s.p);
}
```

3,743 times in the firmware. `tools/call_nim_frees.py` (run by
`build_nim.sh` after `drop_nim_dead_checks.py`) writes each as
`fosNimFree(s.p);`, and `components/frameos_nim/fos_nim_free.c` makes the
two tests once; a seq let go with `alignedDealloc` becomes
`fosNimFreeAligned`. 3,711 are calls now, and 32 stay as Nim wrote them, in
the modules compiled at -O2 for their loops. A block that does anything
else (a seq whose elements are destroyed first) is not touched.

This is a pass over the generated C, the kind declined with #1211; the
owner asked for this one by name. It changes where the tests run, not what
they decide: a nil or a literal payload costs a call that returns, where it
cost two branches.

| | bytes | of the slot |
|---|---:|---:|
| main (after #1526) | 3,431,984 | 95.2 % |
| the pass (long calls 5,352 → 7,965) | 3,419,664 | 94.9 % |
| `link_order.txt` written again from that build (long calls → 4,899) | 3,410,096 | 94.6 % |

The first two are local builds, the second the same to the byte in CI; the
last is CI's, with #1540 in it.

**The estimate was twice the result.** "12 bytes as written, 5 as a call"
counted a short call. The helper is one function and its 3,711 callers are
spread over 2 MB of text, so before the link order was written again most of
them were out of a `CALL8`'s reach and 6 bytes long. The link order's 9.6 KB
is not all this pass's: the file was behind main (three objects it did not
know).

Checked: the tool's own cases (`test_esp32_call_nim_frees.py`), the helper
against Nim's two tests, and eleven of the runtime's Nim tests built from C
that went through the pass and run under AddressSanitizer on a Mac (the
interpreter, the JSX tree and events, the event loop, the canvas natives,
JSON text, the HTML slimmer, asset colors): none reports a wrong free.

On a board (the CrowPanel Advance 7.0", main and this in turn, twice each,
2026-12-26): no crash, the same free PSRAM, and the fixed benchmark scenes
0 to 1 % slower: JavaScript 3,793 → 3,817 ms, raster 2,776 → 2,789, the JSX
UI 192 → 192, a JPEG 2,754 → 2,784. The Kitchen sink 361 → 356.

The image is 166,064 bytes over 90 % of the slot (3,244,032).

# The ESP32-S31, by itself (2026-12-26)

Every cut above is the S3's. The ESP-Mosaico's image is RISC-V on ESP-IDF
6.1.1, in a 4032 KB slot (4,128,768 bytes): on main `04a716636` it was
3,852,800 bytes, 93.3 % of it, where the S3's was 3,411,808. No S31 is on
the bench: what follows was measured in builds and read off the linked
image, and none of it has run on a board.

## Where its bytes are

By the size document's subsystems, the two images of one commit:

| Subsystem | S31 | S3 | S31 − S3 |
|---|---:|---:|---:|
| FrameOS core (Nim) | 1,223,486 | 1,180,992 | +42,494 |
| ESP-IDF misc | 554,146 | 332,324 | +221,822 |
| QuickJS | 368,314 | 360,728 | +7,586 |
| fos_* firmware shell (C) | 367,303 | 344,194 | +23,109 |
| Wi-Fi stack | 363,997 | 291,989 | +72,008 |
| mbedTLS + certificates | 190,632 | 145,243 | +45,389 |
| String pool | 174,299 | 161,250 | +13,049 |
| lwIP / HTTP / WebSocket | 127,996 | 118,196 | +9,800 |
| Storage | 124,114 | 110,100 | +14,014 |
| Display drivers (C) | 111,080 | 110,155 | +925 |
| Nim stdlib | 101,617 | 87,765 | +13,852 |
| libc / libm | 53,374 | 54,512 | −1,138 |

More than half of the 441 KB between them is not FrameOS's: the chip's
Bluetooth LE controller is `libble_app.a` and `libbtdm_common.a`, 245,836
bytes where the S3's `libbtdm_app.a` is 64,867 (a blob, with no option that
takes linked code out of it); its Wi-Fi libraries are 72 KB more
(`libnet80211.a` +59,544); Mbed TLS 4's crypto is `libtfpsacrypto.a`,
113,583 where `libmbedcrypto.a` was 73,247. Nothing of 802.15.4, Thread,
Ethernet or Wi-Fi over a second chip is linked.

FrameOS's own code is 1 to 7 % bigger than the same code on the S3, which
has had this document's cuts: the Nim archive's code 1,149,402 against
1,094,360, the shell's 344,000 against 320,072, QuickJS's 308,600 against
301,002, the display drivers' 89,574 against 88,500.

What the compiler is told (`compile_commands.json`): `-march=rv32imafcb_zicsr_zifencei_zaamo_zalrsc_zcb_zcmp_zcmt_xesploop_xespv
-mabi=ilp32f -mno-cm-popret -Os -fno-jump-tables -fno-tree-switch-conversion`.

- **Floats in registers, doubles in ROM.** `ilp32f` is a single-precision
  FPU; a `double` is soft, and its helpers are the ROM's (`esp32s31.rom.rvfp.ld`):
  they cost the image calls, not code (`__muldf3` 616 calls, `__adddf3`
  457, `__subdf3` 392).
- **Zcb and Zcmp are ESP-IDF's own choice for this chip**, not ours to add
  or to prove: `components/soc/project_include.cmake` appends
  `_zcb_zcmp_zcmt` where `soc_caps.h` has `SOC_CPU_HAS_ZC_EXTENSIONS` and no
  Zcmp workaround, as the S31's does. So a function saves and restores its
  registers with one 2-byte `cm.push` and one `cm.pop` already (10,951 and
  13,177 of them in flash), which is what `-msave-restore` does elsewhere
  with a call. `-mno-cm-popret` is ESP-IDF's as well (its TODO names a
  compiler bug): 8,343 times a `cm.pop` is followed by a `ret` that
  `cm.popret` would have held, 16.7 KB that comes back when ESP-IDF lets it.
  Nothing uses Zcmt's table jumps (the linker has no relaxation that makes
  them). The toolchain's own libraries (libgcc, libc, libm) are built
  without any of the three.
- **A call is 2, 4 or 8 bytes.** `jal` reaches 1 MiB either way and is 4
  bytes (72,912 in flash; 850 are the 2-byte `c.jal`, which reaches 2 KiB);
  past that a call stays the `auipc` + `jalr` the compiler wrote, 8 bytes.
  25,384 calls and 919 tail calls in flash are that long: 12,887 to ROM,
  8,064 to IRAM, 4,433 to flash more than 1 MiB away (the code is 3.05 MiB
  from end to end, in the order the link takes its archives).
- **No padding.** `.flash.text` holds 16 bytes of fill in 3,118,574 (the
  S3's holds 24,354): `-falign-*` has nothing to give.

`embedded/esp32/tools/fold_identical_code.py` and the cold options below are
the first two of the S3's steps the S31 gets. What it still goes without:
`link_order.txt` and the veneers (`fos_veneers.h`, the four islands), which
are Xtensa in their assembly and in what they read of an object.

**The veneers, measured by a relink and not built.** 21,583 calls leave
flash for ROM and IRAM. A veneer here is `lui t1` + `jr`, 8 bytes, and a
call that reaches one is 4 bytes less than it was. A finished build (the
fold and the cold options in it) was linked again with the calls of its own
archives renamed as the S3's `veneer_calls.py` renames them (an object with
IRAM code, one `sections.ld` sends out of flash and the -O2 ones left
alone; a function whose address the object takes left alone; ESP-IDF's
Wi-Fi and Bluetooth blobs and the toolchain's libraries not touched) and
two islands put on the link line, one after the Nim archive and one after
QuickJS:

| | two islands | and a third, at the start of flash |
|---|---:|---:|
| calls renamed in the objects | 12,886 | 14,471 |
| veneers the link kept | 241 (1,928 bytes) | 364 (2,912 bytes) |
| calls the linker made short | 11,413 | 12,630 |
| calls to a veneer left long | 0 | 0 |
| `.flash.text`, of 3,095,440 | −43,980 | −47,792 |

Every veneer of the first image jumps to the address its target has (read
off its disassembly, all 241). Left where they were: 3,607 calls in objects
with IRAM code and 1,219 in -O2 objects. An order that keeps flash's own
callers near what they call would also get some of the 17.7 KB the 4,433
are. That is the S31's biggest step left. It sends 12,630 calls through new
code, `memcpy`, `memset`, `free` and the critical sections among them, and
where the islands stand has to be a link order of the S31's own: it wants a
board before it is a build step.

## ESP32-S31: one copy of each identical function, as RISC-V writes a call (−13.4 KB)

`fold_identical_code.py` ran on the S31's archive since its first build and
found almost nothing: 109 functions in 28 groups, 694 bytes, where the S3's
run of the same commit folds 723 in 171 groups, 22,135 bytes. Two things it
read as the Xtensa writes them:

- **Every call was an address taken.** On the Xtensa a call is an `L32R`
  with a note naming its target, or a `CALL8`. On RISC-V it is a relocation
  on the `auipc` (`R_RISCV_CALL_PLT`, with an `R_RISCV_RELAX` beside it), a
  `jal` or a compressed jump, and the tool took any relocation in code it
  did not know for the function's address being used: 4,647 of the 5,027
  functions that might fold were held back for it. Now a call, a tail call
  and a branch are calls; anything else in code that names a function (the
  `lui` + `addi` or `auipc` + `addi` of its address) still holds it back,
  and so does a table's entry. 201 are held back.
- **A branch names a label.** The Xtensa's branches inside a function carry
  no relocation; RISC-V's do, to a local label (`.L5`), so that the link can
  shorten code between the two. The tool took a local name for something
  of its object's own, different in every object. A label in the function's
  own section is now where it points, an offset, and the notes the linker
  reads to relax (`R_RISCV_RELAX`, `R_RISCV_ALIGN`) name nothing.

713 functions in 165 groups fold, 17,934 bytes before linking:

| | bytes | of the slot |
|---|---:|---:|
| main (`04a716636`) | 3,852,800 | 93.32 % |
| this | 3,839,104 | 92.98 % |

The S3's and the C3's builds read their objects as before: the new cases
are behind the object's machine being RISC-V, and the C3's image has no Nim
archive to fold.

Checked without the tool's own reading: the image linked *without* the fold
has every copy at an address of its own, so its disassembly says what each
is once the linker is done. Of the 878 functions in the 165 groups, 687
are in that image by name (the rest nothing called), and each of the 538
copies is, instruction for instruction, its group's first: the same
operations on the same registers, calls and addresses to the same targets
(a target that is itself a copy counting as its group), branches to the
same instruction. `test_esp32_fold_identical_code.py` has a RISC-V object
written by hand for the cases: a hook that calls, tail-calls and branches
folds; a callback in a table, a function whose address a `lui` takes, one
that takes a label's address and one whose branch goes elsewhere do not.
The -O2 modules, QuickJS and the display drivers are byte for byte what
they were before linking.

## ESP32-S31: cold code without three passes (−9.2 KB)

The S3's cold Nim modules and its shell are compiled without five -Os
passes ("Five passes off", above), and `FOS_COLD_OPTIONS` was the S3's
alone. Each pass off by itself, on the S31's own objects (the 173 Nim
modules that are not -O2 and the shell's 107 files, compiled again from the
build's own commands; code before linking):

| off | Nim, of 1,108,482 | the shell, of 372,642 |
|---|---:|---:|
| `-fno-forward-propagate` | +128 | +4 |
| `-fno-tree-tail-merge` | −1,444 | −190 |
| `-fno-move-loop-invariants` | −3,804 | −1,036 |
| `-fno-caller-saves` | −2,204 | −1,412 |
| `-fno-tree-dominator-opts` | +726 | −160 |
| the five | −6,624 | −2,334 |

Two of the five cost RISC-V bytes in the Nim modules, so the S31's set is
the other three (the shell's 66 bytes more with all five are not worth a
second list). The project's CMakeLists.txt sets `FOS_COLD_OPTIONS` again for
the S31, and the two places that use it take it on either chip:

| | bytes | of the slot |
|---|---:|---:|
| the fold | 3,839,104 | 92.98 % |
| and the three passes off | 3,829,664 | 92.76 % |

7,090 of the 9,440 are the Nim archive's and 2,350 the shell's. The -O2
modules get none of them (the build stops on a hot module's command that
has `-fno-move-loop-invariants`, on the S31 now as on the S3), a
`{.hotLoop.}` proc names all five again, and QuickJS, the display drivers
and ESP-IDF are compiled as they were: their objects are byte for byte the
same in both builds. What it costs in speed nobody has measured on this
chip. On the S3 the same passes have been off the same files since
2026-12-18, and what slowed there was the loops marked `{.hotLoop.}`, which
is why they name the passes again.

## ESP32-S31: looked at and left

Each on the S31's own objects as above, the Nim figures over 85 of the 173
modules (428,474 bytes of code) unless it says otherwise:

- **`-msave-restore`** (`CONFIG_COMPILER_SAVE_RESTORE_LIBCALLS`): +2,032
  over the 173 modules and +638 in the shell. It replaces a prologue's
  stores with a call to libgcc's `__riscv_save_N`, and Zcmp's `cm.push` is
  one 2-byte instruction already. It is for a chip without Zcmp.
- **`-mcm-popret`**: −7,198 over the 173 modules and −2,324 in the shell at
  the compiler, and ESP-IDF turns it off for every component. Left to
  ESP-IDF.
- **Jump tables** (`-fjump-tables -ftree-switch-conversion`): code −1,350,
  tables +1,880. A dead end here as on the S3.
- **`-fno-shrink-wrap`**: −566, and −698 in the shell. Every early return
  would save the registers the long way first. Not taken: nobody can time
  it.
- **`-fno-inline-functions-called-once`** for the whole shell: +1,442. The
  S3 has it on seven files for their veneers, not for its own sake.
- **`-msmall-data-limit`** 0 or 64, `-mtune=size`, `-mno-inline-strcmp`
  and its kin, `-fno-ipa-ra`: 0 bytes.
- **Every other pass tried costs bytes when off**: `-fno-tree-vrp` +7,691,
  `-fno-gcse` +7,490, `-fno-split-wide-types` +5,502, `-fno-tree-dse`
  +4,644, `-fno-thread-jumps` +4,206, `-fno-reorder-blocks` +3,768,
  `-fno-peephole2` +3,472, `-fno-tree-ter` +3,146,
  `-fno-optimize-sibling-calls` +1,780, `-fno-ivopts` +1,096.
- **The link**: `--gc-sections` and the linker's relaxation are on, and
  866 accesses go through `gp`. Nothing to turn on.
## ESP32-S31: what ESP-IDF 6.1 turns on and a frame does not use (−10.5 KB)

`sdkconfig.defaults` is written in ESP-IDF 5.5's keys, and the S31 builds on
6.1. Read in the S31's generated `sdkconfig`: no key the two share has
another value there, and the base config's keys that 6.1 no longer has are
gone with what they named (the P-192 and P-224 curves, static ECDH, PKCS#7:
none of them is in the image) or name nothing in the S31's Bluetooth
controller, which is another one. What 6.1 adds and turns on, and a frame
does not use, is three things, set in `sdkconfig.defaults.esp32s31`:

| | by object, from the maps |
|---|---:|
| `CONFIG_MBEDTLS_AES_FEWER_TABLES=y` | −6,144 |
| `CONFIG_MBEDTLS_CIPHER_MODE_CFB`, `_OFB`, `_XTS` off | −1,804 |
| `CONFIG_ESP_WIFI_ENABLE_WPA3_OWE_SOFTAP` off | −2,612 |

| CI's builds | bytes | of the slot |
|---|---:|---:|
| main (`a52a8dc8e`) | 3,849,568 | 93.24 % |
| this | 3,838,784 | 92.98 % |

The three were measured together; the split is by the objects that changed
between the two maps (`aes.c.obj`'s tables are the first row's, its code,
−604, the net of the first two).

- **The software AES.** Mbed TLS 4 links one beside the chip's AES
  peripheral (the S3's image, on 5.5, has none): 13,174 bytes, 8,744 of
  them its tables. In the linked image TLS records go `psa_aead_encrypt` →
  `esp_crypto_aes_gcm_encrypt`, CBC and wpa_supplicant's AES `psa_cipher_*`
  → `esp_aes_cipher_*`, CMAC `esp_cmac_*`: all the peripheral. The software
  one is called from the cipher layer's tables alone, where PSA lands when a
  driver declines (CCM, an encrypted PEM key, a PBES2 key file). With fewer
  tables it keeps one each way and rotates for the other three, on a path
  nothing waits on: 8,744 → 2,600.
- **CFB, OFB, XTS.** No TLS suite, Wi-Fi handshake or key file uses one,
  nothing of FrameOS names one, and NVS and flash encryption, XTS's users
  in ESP-IDF, are off.
- **OWE on the setup hotspot.** The base config already turns off SAE on
  the hotspot (it is WPA2-PSK), SAE-PK and OWE as a station; 6.1 has OWE on
  the hotspot as well. All 2,612 bytes are wpa_supplicant's.

Looked at and left:

- **`CONFIG_SD_ENABLE_SDIO_SUPPORT` off: −1,148** (`sdmmc_io.c.obj` whole).
  A memory card is then not asked whether it is an SDIO card (CMD52, CMD5)
  when it is mounted. It is the one candidate that changes what goes over a
  wire, and no S31 with a card is on the bench: not taken.
- The Bluetooth LE controller (245,836 bytes against the S3's 64,867) is a
  blob; the host over it is already a central that scans and reads, with
  the 5.0 features off. Its remaining switches are behaviours (the
  duplicate filter, vendor events), not code.
- `psa_crypto_ffdh.c.obj` (3,813, its groups' primes) is linked though
  `MBEDTLS_DHM_C` is off; no switch for it was found.
- P-521, CCM, deterministic ECDSA and the RSA key exchange stay, as the
  S3's notes above say of each.
## A failed check says what failed, not the values: −12,912 (2026-12-26)

Nim's index, range and field checks call a raiser with the values that
failed, so the Defect can say `index 7 not in 0 .. 2`: `raiseIndexError2(i,
n)` at 2,141 places of the generated C, `raiseRangeErrorI(i, a, b)` at 660
(three 64-bit numbers, six registers on Xtensa) and `raiseFieldErrorStr(f,
reprDiscriminant(...))` at 229, where the discriminant's name is made into a
string first. Loading the arguments is code at every check, and two checks
of one proc that differ only in them cannot share their raise.

In the firmware the calls go to three procs that take nothing
(`fosIndexDefect`, `fosRangeDefect`, `fosFieldDefect`, at the end of
`src/embedded/patched_excpt.nim`): a macro per raiser in `fos_nimbase.h`,
which has to put `N_NOINLINE`'s name in parentheses, as it does
`N_INLINE`'s, or Nim's own definition of a raiser is taken for a use of the
macro. The Defect is the same kind, raised at the same place and caught the
same way. What goes is the message's detail:

| | as Nim writes it | in the firmware |
|---|---|---|
| `s[7]` of three | `index 7 not in 0 .. 2` | `index out of bounds` |
| 700 into `range[0 .. 9]` | `value out of range: 700 notin 0 .. 9` | `value out of range` |
| `.a` of a `kB` | `field 'a' is not accessible for type 'Thing' using 'kind = kB'` | `field not accessible for the object's kind` |

The same trade as the assertions' (a failed `assert` says where, not what it
checked: −20.2 KB, 2026-11-15), and only on the ESP32: a Pi, the browser
preview and every host test keep Nim's messages.

| | bytes | of the slot |
|---|---:|---:|
| main (04a716636) | 3,411,808 | 94.65 % |
| index and range checks | 3,402,080 | 94.38 % |
| field checks too | 3,398,896 | 94.30 % |

The field check's 3,184 is the part with the most to lose (the field's
name): it is one `#define` in the header if it is wanted back.

Smaller than it looks from the count: a first guess of 30 KB took every
check for ten bytes of arguments. Most index checks pass two values that are
in registers already, and ten modules compiled both ways gave 3,852 of
507 KB of objects before the build did. Where it went: Nim's `system` −1.7 KB
(the raisers' own formatting, which nothing calls now), `app_runtime` −0.9,
pixie's SVG reader −0.8, std/json −0.8, std/tables −0.6.

Checked: `test_esp32_nimbase.py` compiles Nim's declarations, definitions
and calls with the header, and builds a Nim program as the firmware's Nim is
built (ORC, goto exceptions, the patched module) whose three checks fail:
each raises its Defect, is caught by its kind and as a `Defect`, and the
program goes on. `build_nim.sh` stops when the generated C no longer defines
the raisers under these names, which would leave the macros matching
nothing. Not run on a board.

## The error flag, followed through each proc: −45,008 (2026-12-29)

`drop_nim_dead_checks.py` decided which procs cannot raise over the whole
program, but where a check could go it asked the lines before it: walk back
to the last check, and stop at a label. Two things it could not see:

- Nim runs the destructors at the end of a scope with the flag put aside
  (`old = *nimErr_; *nimErr_ = NIM_FALSE; ...; *nimErr_ = old;`), 907 times
  in the firmware. The clear says the flag is clear, and the walk went past
  it, so the check after each `=destroy` there stayed.
- Every `if` of Nim's C is a `goto` to a label, so most places had one on
  the way back.

It now reads each function's statements and works out what the flag may be
at each (clear, set, or either) over its blocks, loops, switches and gotos.
What follows from that:

| | bytes | of the slot |
|---|---:|---:|
| main (980e17c02) | 3,283,584 | 91.10 % |
| the flag followed, the finallys, the promises below | 3,256,304 | 90.34 % |
| a check after what always raises is its jump, no raise hooks | 3,248,896 | 90.14 % |
| `link_order.txt` written again | 3,246,448 | 90.07 % |
| JSON's readers and four procs of the library raise nothing | 3,238,576 | 89.85 % |

- **10,231 checks go** (5,376 before) of the 22,778 Nim writes.
- **A `finally` loses the save, the clear and the restore** where they do
  nothing: the flag is clear before and after, or everything between is a
  clean call that itself never looks at the flag, with no way out. 696 of
  the 907.
- **A check after a call that always raises is a jump**: 1,379, after
  `failedAssertAt`, pixie's `failPixie` and `failInvalid` and the like. Which
  they are is found from the C, starting at the statement that sets the
  flag. That needed the raise itself to be certain, so the patched
  `excpt.nim` no longer asks `localRaiseHook` and `globalRaiseHook`, which
  nothing sets.
- **Joining strings is clean** where the size is a sum of strings' lengths,
  as the compiler writes `&`; `newStringOfCap(n)` and `setLen` are not.
- **Destroying by type, and the cycle collector, are clean while every
  destructor in the type tables is.** One was not: a `Spool`'s removes its
  file, with `removeFile` in a `try`. It is `tryRemoveFile` now, which raises
  nothing. A destructor that may raise is named in the build log
  (`... types' destructors may raise`) and costs about 6 KB until it does
  not: the promise is off for that build, never assumed.
- **The library's procs that are called everywhere**, −7,872. `getStr`,
  `getInt`, `getFloat`, `getBool`, `len` and `getOrDefault` of the patched
  json read a node's field in the branch of its own kind, so that check of
  the kind is off there (`fieldChecks`, in the source) and they raise
  nothing (`getInt` keeps its range check). `hash(string)`, `$` of a number,
  `getMonoTime` and `newJObject` are promises of the pass, each with its
  reason in the tool. `tools/drop_nim_dead_checks.py` cannot prove them: it
  asks what a proc calls, not what its numbers are.

**A bug of the old pass, found on the way:** a call was told from a cast by
its name, and every name that starts with `ty` was taken for a Nim type. So
calls of `typeset`, `typedJson`, `typefaceFor` and five more were not seen,
their callers could count as clean, and live error checks after those were
dropped in the firmware from 2026-11-24 to 2026.12.10. Found when
`test_values` crashed after the pass. A name is a macro now only when it is
written like one, and `test_no_name_hides_a_call` holds that.

Every index, range and overflow check still runs and raises where it did, and
so does every field check but those of the JSON readers above; what catches
one is the same. A function the reader cannot follow is
left as Nim wrote it and counted in the log; there is none now.

Checked: `test_esp32_drop_nim_dead_checks.py` (the rules, and programs that
print the same before and after at -O0 and -O2, with a destructor that raises
and one that does not); the 239 Nim suites that need no server, video or
Bluetooth, built on the host with a trap at each dropped check (the flag set
where it was found clear) and each jump (the flag clear): the same results as
without the pass, and no trap reached. The promises about the library joined
that run after its first 92 suites, and the finallys are not in it; all 239
again through the pass as it ships, both included: the same results. On a
SenseCAP Indicator the bench's scenes, layouts, input, desktop, storm, soak,
offline and reboot suites ran without a crash, and nothing was slower than
2026.12.9 by the bench's own comparison.

## The boot splash, deflated: −3,520 (2026-12-30)

The mark an LCD shows while it boots and the three lines under it were 6,676
bytes of tables, read for a few seconds of a boot and by the "Updating"
screen. They are one raw deflate stream of 2,953 now, which the ROM's tinfl
inflates (`fos_inflate_image`, the bytecode's inflater, in a file of its own
since the thin-client build links the splash too).

| | Image | Δ |
|---|---:|---:|
| main 6c96ac5d4 (ESP-IDF 5.5.7) | 3,272,576 | |
| the splash deflated | 3,269,056 | −3,520 |

- Like bytes stand together in what is deflated (the mark's lengths, its
  shades, the lines' counts, their runs): 2,953 bytes, where the tables as
  they stood came to about 3,260. The rows' starts are gone: a row of the
  mark ends at its side, and a line's row says how many runs it has.
- Who draws opens the splash and closes it (`fos_lcd_splash_open`): the
  panel's start and the splash's task share one, the "Updating" screen opens
  its own. It is 6.3 KB of PSRAM while the splash shows and 11 KB more for
  the inflater's state during the opening. With no room it draws nothing: a
  black panel until the first picture.
- What is drawn is the same to the pixel: 1,400 pictures (five panel sizes,
  four rotations, each status, the animation's frames) by the code before
  and after.

Looked at with it:

- `FOS_COLD_OPTIONS` for ESP-IDF's protocol code, estimated at −3.1 KB on
  5.5.4, is −1,072 on 5.5.7 over 23 components and about −1,400 over the
  five that gain (mbedTLS −688, NVS −246, wpa_supplicant −195, lwIP −140,
  `esp_http_client` −93); `http_parser` is +274. Not taken for that.
- What ESP-IDF 5.5.7 added (+33 KB, #1650) is its prebuilt Wi-Fi and
  Bluetooth code and safer re-pairing: no option of it that a frame could do
  without.
- **The console's text stays as it is** (owner, 2026-12-30): stored deflated
  it was about −11 KB, for 241 `printf`s rewritten and no `-Wformat` on them.

## What mbedTLS kept and nothing read: −5,520 (2026-12-30)

ESP-IDF's `esp_config.h` turns some of mbedTLS on with no option for it.
`embedded/esp32/fos_mbedtls_config.h`, which every mbedTLS file reads after
it, turns off what nothing in the firmware can reach:

| | |
|---|---|
| `MBEDTLS_X509_REMOVE_INFO` | the name and the description of every OID (2.9 KB of text), for the functions that print a certificate; ESP-IDF calls one at a debug log level alone, and none was in the image |
| `MBEDTLS_PKCS12_C` | a private key locked with a password in PKCS#12's way: no caller hands a parser a password |
| CFB, OFB, and three of the four paddings | modes TLS, WPA and Bluetooth have no use for |

The image: 3,272,576 → 3,267,056, on main 6c96ac5d4. No cipher suite, curve,
key exchange or certificate is lost: ARIA, CCM and static RSA stay, as decided
above. XTS stays too: ESP-IDF's NVS compiles against it.

Checked on a SenseCAP Indicator and an AMOLED 1.75: a scene that asks ten
hosts, one of TLS 1.3 alone, others of 1.2 with ECDSA and RSA certificates,
and three with a bad certificate, refused as before. mbedTLS built on the host with
and without the switches reads the same keys (SEC1, PKCS#1, PKCS#8) and
certificates, and answers "password required" to the same locked ones. The
frame's own HTTPS server was not run: no bench board has the memory for it.

`link_order.txt` written again for this and the two cuts before it: −304,
where the tool's model said 575 fewer long calls. Left as it is.
