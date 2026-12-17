# Required upgrade stops

A required upgrade stop is a release nothing may be upgraded past without
having run it first. It is how a migration ships and the code behind it
leaves again:

1. Release **S** migrates something (it reformats the ESP32's state
   partition, moves a Pi's state folder, rewrites rows in the backend's
   database) and still reads the old form.
2. S is declared a stop for the components it migrates.
3. A later release drops the old reader. Everything older than S that
   updates goes to S first, runs it, and then on to the latest.

The rule is GitLab's "required upgrade stops": to go from A to B, every stop
strictly between them runs, oldest first. The next release is always a safe
step and needs no stop; stops exist so a frame or backend a year behind can
still update in two or three steps instead of one per release.

The table is **`docs/upgrade-stops.json`**. The conformance corpus is
`docs/upgrade-stops-fixtures.json`, replayed by the backend
(`app/utils/tests/test_upgrade_stops.py`), the Linux runtime
(`frameos/src/frameos/tests/test_upgrade_stops.nim`), the SPA/cloud
(`cloud/apps/auth-web/src/test/shared-spa/upgrade-stops-fixtures.test.ts`),
the iOS app (`ios/FrameOSKit/Tests/FrameOSKitTests/UpgradeStopsFixtureTests.swift`,
its port `Contracts/UpgradeStops.swift`) and the Android app (`android/kit`'s
`UpgradeStopsTest.kt`, its port `contracts/UpgradeStops.kt`). Its `notice`
cases pin the sentence the SPA and the apps show before an update, word for
word.

## Declaring a stop

```json
{
  "version": "2026.12.1",
  "components": ["esp32"],
  "reason": "Moves the state partition to its new layout."
}
```

- `version` is the release that migrates. Declare the stop in that release,
  or any release up to the one that drops the old reader, never later: a
  release past a stop must know it (see "Who reads it").
- `components` is what has to stop there. A stop holds back nothing else.
  - `backend`: a self-hosted backend's database (the Docker image, the Home
    Assistant add-on).
  - `linux`: the runtime on a Linux frame (Raspberry Pi OS, Buildroot, any
    other distro).
  - `esp32`: an ESP32 frame's firmware.
- `reason` says what the release migrates, in one plain sentence. Owners read
  it before they press Update ("This update installs FrameOS 2026.12.1 first:
  it has to run before anything newer. Moves the state partition to its new
  layout.") and a refused backend prints it.
- Stops are listed oldest first and are never removed: a frame that has been
  off for two years still needs them.

Then run `python3 frameos/tools/generate_upgrade_stops.py`. It validates the
table and writes the copies each program is built with:
`frameos/src/frameos/upgrade_stops_gen.nim`,
`backend/app/utils/upgrade_stops_gen.py` and
`frontend/src/generated/upgradeStops.gen.ts` (the SPA, and the cloud's server,
which imports `frontend/src/utils/upgradeStops.ts`). The backend suite runs
its `--check`.

The release that drops the old reader should still refuse what it cannot
read, and say so, rather than misread it: a stop holds for every program from
the release that introduced stops onward (see "What older software does").

## Who reads it

Every place that picks a release reads the table. The release it picks is
the oldest stop between the version running and the target, else the target
itself. A version that is not a release number (a developer's build,
"unknown", nothing reported yet) is not steered.

| What updates | Who picks the release | Table read |
| --- | --- | --- |
| A Linux frame updating itself (its admin page, a cloud `notify_update_available`, a backend's shell-less "Update FrameOS") | the frame, `frameos/upgrade.nim` `frameOSUpgradePath` | its own, merged with the latest release's `upgrade-stops.json` |
| An Android frame installed from a release's APK (its app's Updates, `docs/android-frame.md` "Updating itself") | the frame: the app asks its runtime, `frameos upgrade --check`, the same `frameOSUpgradePath`; a `linux` stop is its stop too | its own, merged with the latest release's `upgrade-stops.json` |
| A backend's full deploy to a Linux frame | the backend: always its own release | its own |
| An ESP32's OTA, from a backend | `GET /api/frames/{id}/embedded/ota/manifest`, `app/api/firmware_release.py` `ota_release_for_device` | its own, merged with the latest release's `upgrade-stops.json` |
| An ESP32's OTA, from the cloud | `GET /api/frames/{id}/firmware/manifest`, `src/lib/firmware-release.ts` `otaReleaseForDevice` | its own (the cloud deploys from main, so it already holds every stop a release declares) |
| An ESP32 no plane holds, from its own Updates page | the cloud it would link to, on the version the frame says it runs: `GET /api/frames/firmware/manifest`, the same `otaReleaseForDevice` | the cloud's own |
| An ESP32 updated over USB keeping its settings (the workspace's USB card) | the plane's latest release; the update refuses past a stop (`usbUpdateUpgradeStopProblem`) | the plane's listing (`upgrade_stops`) |
| A self-hosted backend's image | the person running it; the backend checks its database at start | its own |

Every release publishes the whole table as its `upgrade-stops.json` asset
(the "Add the required upgrade stops" step of `docker-publish-multi.yml`).
Whatever picks a release newer than itself reads the latest release's copy
and merges it into the one it was built with, so a stop declared after it was
built still holds. A latest release that lists the file but cannot be read
holds the update back ("Could not read the required upgrade stops of FrameOS
…"); a release from before the file existed lists none, and the built-in table
alone applies. The file is not signed: it only chooses between signed
releases, and a merge can add a stop but never take one away.

**One update is one step.** An update below a stop installs the stop and
stops there; the next update goes on. An ESP32 checks once a day, so it
climbs by itself; a person pressing Update presses again once the stop runs,
and the UI says so before the first press: the deploy drawer, the frame's
own admin card, the cloud's "Update N active frames" ("all to FrameOS S
first"), the iOS app's frame page (under "Newest release"), and
`frame_firmware_info` on both planes' MCP servers (`next_version`, what
`frame_firmware_update` installs now, and `upgrade_stops`).

### A Linux frame updating itself

`performFrameOSUpgrade` installs `path.next`, fetched by its tag
(`/releases/tags/v<version>`, with the same checks as the latest: stable, an
asset for this target, on GitHub's download path, the number asked for). The
messages name the stop and the latest release.

### What a frame reports

`upgrade-status.json` and `GET /api/upgrade/status` keep `latest_version` /
`latest_release` as the release an update installs, because the planes read a
`cloud:upgrade` line's `latest_version` as the version being installed (the
backend's firmware row and deploy progress, the hub). With a stop ahead,
`newest_version` / `newest_release` name the latest release and
`upgrade_stops` lists every stop still ahead as `[{version, reason}]`. The
admin card shows the newest release as "Latest release" and the stop's
sentence under the status (`upgradeStopNoticeForDeviceStatus`).

### An ESP32

Both planes answer the manifest for the release `ota_release_for_device` /
`otaReleaseForDevice` picks, from the version the board last reported (the
backend's bootup record, the cloud's `frames.frameos_version`). The
`downloadUrl` carries `&version=` and the download route serves that release,
so the image is always the one the manifest's signature names, even when a
release ships between the two requests. Nothing changes on the board: the
firmware already follows whatever manifest it is given, so every ESP32 in
the field is steered, whatever release it runs.

### A backend's full deploy to a Linux frame

A full deploy installs the backend's own release and no other. When a
`linux` stop lies between the release the frame last reported (the deploy
baseline's `frameos_version`) and the backend's, the plan carries
`full_deploy.upgrade_stop` (`{version, reason, message}`), the drawer
suggests updating the frame first, and `_execute_full` refuses before it
touches the frame. The frame's own update stops at the right release.

### An ESP32 over USB

"Update over USB" keeps the board's partitions (its settings, its `/state`),
so it would skip a stop as surely as an OTA. It writes the plane's latest
image only, so with an `esp32` stop between the release the plane last heard
from the board and the latest, it refuses before anything is written and
says to update over Wi-Fi (which installs the stop) or to flash the board
fresh (which erases what the stop migrates). The standalone flasher at
flash.frameos.net does not know the board's release and does not check.

### The backend's database

The backend records every release that migrates its database in
`version_history` (one row per release, `migrations/env.py` after `alembic
upgrade`). Before it migrates anything it checks the newest row against the
`backend` stops (`app/utils/backend_version_history.py`): with a stop between
that release and this one, it migrates nothing and exits, and the container
log says which release to run first:

```
FrameOS cannot start on this database yet. This database was last used by
FrameOS 2026.11.16. FrameOS 2026.12.1 has to run on it before FrameOS 2027.2.1
can. <reason> Start FrameOS 2026.12.1 once (the Docker image
frameos/frameos:2026.12.1, or that version of the Home Assistant add-on), wait
until it has started, then start FrameOS 2027.2.1 again. Nothing was changed.
```

A database with tables and no row comes from before the table and counts as
older than every stop (`0.0.0`); an empty database has no past.
`FRAMEOS_SKIP_UPGRADE_STOPS=1` starts anyway, for someone restoring a backup
who knows better.

The Docker tags `frameos/frameos:2026`, `:2026.11` and `:latest` move by
themselves (Watchtower, the add-on's updates), so this check is what stands
between a stop and a backend that skipped it.

## What older software does

Releases before this one know nothing of stops:

- **ESP32 boards** are steered whatever they run: the planes pick the release
  in the manifest.
- **Self-hosted backends** from before keep no `version_history`; their
  database counts as `0.0.0`, so the first release past a `backend` stop
  refuses it until the stop has run.
- **Linux frames** from before update to GitHub's latest release on their own
  (their admin page, a cloud nudge). Nothing can steer that, which is why the
  release that drops an old reader refuses what it cannot read instead of
  misreading it. A backend's deploy of such a frame does check.

## Not yet

- A backend's deploy could install the stop's release itself (the precompiled
  archive of that version) instead of refusing; today the frame updates
  itself to the stop first.
- A Linux frame could go on to the latest release by itself once its stop has
  run; today that is the next update.
