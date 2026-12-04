# Deploy E2E Test

The real SSH deploy integration test is opt-in because it starts an SSH target
and writes the same system paths as a deploy (`/srv/frameos` and
`/etc/systemd/system/frameos.service`).

Run it against the bundled disposable Docker SSH target:

```bash
cd backend
TEST=1 FRAMEOS_E2E_DEPLOY=1 pytest app/tasks/tests/test_real_ssh_deploy_e2e.py -s
```

To run against a disposable VM or server instead of Docker, provide the SSH
target explicitly:

```bash
cd backend
TEST=1 FRAMEOS_E2E_DEPLOY=1 \
FRAMEOS_E2E_DEPLOY_HOST=192.0.2.10 \
FRAMEOS_E2E_DEPLOY_PORT=22 \
FRAMEOS_E2E_DEPLOY_USER=frame \
FRAMEOS_E2E_DEPLOY_PASSWORD=framepass \
pytest app/tasks/tests/test_real_ssh_deploy_e2e.py -s
```

The target must be a throwaway Debian/Ubuntu-like host with non-interactive
sudo. The test deploys over real SSH/SCP and covers:

- a full deploy refused for a distro no release is built for (bullseye)
- a full deploy of a release built from this checkout
- a fast deploy

It builds a release from the local checkout with `backend/bin/cross`'s release
build (Docker), narrowed to the runtime and the drivers its frame uses (no
FrameOS Remote, which a deploy never installs), packages and signs it as a local release archive, serves it
through the precompiled release code path, and deploys it over SSH. A deploy
compiles nothing: per-frame source builds were removed in 2026.12.0.

The runtime log E2E is separate because it starts a real backend HTTP server
and launches a locally compiled `frameos` binary until the backend stores a
`render:done` webhook log:

```bash
cd backend
TEST=1 FRAMEOS_E2E_RUNTIME=1 pytest app/tasks/tests/test_real_frameos_runtime_e2e.py -s
```

Build the local runtime first with `cd frameos && nimble build`, or set
`FRAMEOS_RUNTIME_BIN` to the binary to execute.

The Buildroot SD image E2E uses precompiled FrameOS and Remote releases for the
Raspberry Pi Zero 2 W target, composes a real SD image from the Buildroot base
image, and verifies the resulting `.img.gz` metadata and deploy logs:

```bash
cd backend
TEST=1 FRAMEOS_E2E_BUILDROOT=1 pytest app/tasks/tests/test_real_buildroot_sd_image_e2e.py -s
```
