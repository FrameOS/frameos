# AI scene evals

End-to-end evaluation of the scene chat (`/api/ai/chat`'s agent loop) against
real OpenAI, the real app catalog and the local store database. Each case is
one user request; the harness records what the agent did, lints the delivered
scene against the app catalog, renders it in the real FrameOS runtime
(frameos-wasm in a headless Chromium via the dev server), feeds runtime
errors back to the agent the way the editor's panel does, and finally grades
the result with deterministic checks plus a vision judge.

## Prerequisites

- The cloud dev server on `http://localhost:3000` (`pnpm dev` in `cloud/`) —
  it serves the wasm runtime and the same-origin HTTP proxy scenes fetch
  through. Override with `CLOUD_URL`.
- The local database holding the store scenes:
  `DATABASE_URL=… node scripts/import-store-scenes.mjs` mirrors every public
  scene of scenes.frameos.net (27 as of Aug 2026) into the dev database under
  the dev account, which the evals use (`EVAL_ACCOUNT_EMAIL`).
- `OPENAI_API_KEY` (read from `cloud/.env.local` when unset), for the judge
  and OpenAI's models; `ANTHROPIC_API_KEY` as well to run a Claude one
  (`--model claude-opus-5-6`).

## Running

`evals/local.sh` does all of it on this machine: a dev server of the checkout
on its own port (3107), the suite, `--compare` against the newest earlier
report, the server stopped. `--smoke` checks the server, the store and one
render without a key.

```
OPENAI_API_KEY=... cloud/apps/auth-web/evals/local.sh
cloud/apps/auth-web/evals/local.sh --smoke
```

```
pnpm --filter @frameos-cloud/auth-web ai:eval                 # everything
pnpm --filter @frameos-cloud/auth-web ai:eval --filter modify # by tag
pnpm --filter @frameos-cloud/auth-web ai:eval --only create-word-clock --no-judge
pnpm --filter @frameos-cloud/auth-web ai:eval --compare evals/results/<older>/report.json
pnpm --filter @frameos-cloud/auth-web ai:eval:models             # QUICK_SET × default models
pnpm --filter @frameos-cloud/auth-web ai:eval:models --models gpt-6.1-terra,gpt-6.3-astra --all
pnpm --filter @frameos-cloud/auth-web ai:render weather --out /tmp/weather.png
pnpm --filter @frameos-cloud/auth-web ai:build-scenes --filter S --limit 5
```

Results land in `evals/results/<runId>/` (gitignored): `report.md`,
`report.json` and `png/` with every render. `--compare` prints a case-by-case
diff against an earlier run — the way to see what a prompt or linter change
moved.

## Anatomy

- `cases/scenes.ts` — the suite. `create` cases start from an empty editor;
  `modify` cases open a store scene by slug exactly as the store editor does
  (context block + `storeSceneId`); `ask` cases must NOT deliver a scene.
- `lib/checks.ts` — deterministic checks: delivered/not, apps used, scene
  fields, refresh interval, node-id preservation for edits, lint clean,
  render ok / not blank, judge score.
- `lib/judge.ts` — vision judge (`gpt-5.5`, structured output, 1–5).
- `lib/runner.ts` — one case through `runAgentLoop`, with the automatic
  `[Automatic render check]` follow-up (max 2) mirroring the editor.
- `../src/lib/ai/eval/render-check.ts` — the headless renderer.
- `build-todo-scenes.ts` — builds the scenes in `docs/scenes-todo.md`: prompt
  → render → judge → design-review turns until the score clears `--min-score`
  (default 4) or attempts run out, then publishes each as a private store
  scene with the render as preview.

`ai:eval:models` runs the same cases against several models (default:
gpt-6.3-astra, the gpt-6.1-terra it replaced, gpt-6.2-sol and gpt-6-astra)
with the judge pinned to one model, and writes `evals/results/models-<runId>/compare.md` — a metric × model table
with estimated cost — plus a full per-model report each. It defaults to
`QUICK_SET` (9 cases, one per capability) to keep a 4-model run affordable;
`--all` runs the whole suite.

Cost estimates price the plain input, the cached reads and the cache writes
apart, at the ledger's own table (`packages/ledger/src/pricing.ts`
`fallbackModelPrices`), so an estimate and what a turn is metered at agree.

The `hard` cases (`--filter hard`) are open-ended and ambitious: a game, a
generative poster, a habit grid, a departures board, a full redesign. The
other cases leave every capable model at the ceiling (2026-12-18: five models
within 0.15 of a judge mean of 4.9), so a model decision reads these.

Two more harnesses compare models for the other AI surfaces:

```
pnpm --filter @frameos-cloud/auth-web ai:eval:convert --models gpt-5.5,gpt-6.3-astra
pnpm --filter @frameos-cloud/auth-web ai:eval:classify --models gpt-6-luna,gpt-6.1-terra
```

- `convert-models.ts` — the Nim → JS converter (`@frameos-cloud/scene-convert`)
  on every retired built-in app (`docs/retired-apps.json`), from its Nim as it
  stood before it was deleted, held to its hand port: whether the model
  ported it at all, how many of the hand port's own `app.test.ts` tests the
  model's port passes (run in the release wasm runtime, a helper only the hand
  port exports counted as n/a) and a judge's fidelity score (`--judge`, by
  default gpt-6.1-sol, no candidate).
- `classify-models.ts` — the store classifier (`src/lib/store-classify.ts`) on
  every repo sample that is a scene, held to the category its author named.

## Reading a report

`bounces` = delivery tool calls the linter refused before one validated —
the direct measure of how well the model knows the scene structure. `rounds`
= model round-trips per turn. A case fails when any check fails; the judge's
prose says why the render fell short.
