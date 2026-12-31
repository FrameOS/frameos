# The AI chat

One assistant, on both control planes, everywhere the workspace offers AI:
the AI box on the frames home, the AI box at the top of a frame's page, the chat
drawer in the scene and app editors, and "Generate scene" in Add scene. It can
answer from live data ("what's on the kitchen frame right now?"), change frames
and their settings, build and edit scenes (split scenes included), and explain
FrameOS — with the same tools on the self-hosted backend and on FrameOS Cloud.

## One protocol

The browser posts a turn and reads NDJSON back, one event per line:

| Plane | Endpoint |
|---|---|
| Cloud | `POST /api/ai/chat` (`app/api/ai/chat/route.ts`) |
| Backend | `POST /api/projects/{id}/ai/chat` (`backend/app/api/ai_chat.py`) |

Request: `{prompt, chatId, frameId?, sceneId?, scene?, selectedNodes?,
selectedEdges?, history, renderSize?, timeZone?, editor?}`. `frameId` is
absent for a chat about no frame in particular (the frames home's AI box);
`editor: false` says there is no scene editor to deliver into.

Events (`ChatStreamEvent` in `cloud/apps/auth-web/src/lib/ai/loop.ts`, the
backend's `run_agent_loop`, `CloudAiChatEvent` in
`frontend/src/utils/cloudAiChat.ts`):

- `chat {chatId, turnId?}` — first. `chatId` is the id the chat is stored
  under; the browser re-keys the chat it named to it (the backend derives a
  per-project id, `project_chat_id`). Only the cloud sends `turnId`: its turns
  run detached and a dropped stream is resumed at
  `GET /api/ai/chat/turns/{turnId}?after=N`. A backend turn also outlives its
  stream (its reply lands on the chat) but cannot be re-attached to.
- `delta {text}` — reply text as it streams.
- `tool {name, label, status: progress|start|done|error, detail?}` — the
  activity log under the reply.
- `scenes {tool: build_scene|modify_scene, title?, scenes}` — a scene for the
  editor, applied unsaved (the user presses Save).
- `proposal {...}` — cloud only: an Install card for `add_scene_to_frame`.
- `done {tool, reply, messageId?}` / `error {detail}` — last. `messageId` is
  the stored reply's id, as the history (`GET /api/ai/chats/{id}`) has it;
  absent when the chat was deleted under the turn.
- `ping` — keepalive, ignored.

`frontend/src/scenes/frame/panels/Chat/chatLogic.ts` reads it on both planes.
After a `scenes` event the browser renders the scene once in the wasm preview
and sends runtime errors back as an automatic follow-up (`[Automatic render
check]`), at most twice per message; a preview runtime that never started is
skipped, not reported.

## Renders run in the frame's memory

A scene that renders in the browser can still abort on an ESP32, which
renders in a few megabytes of PSRAM (the E1004's clock scene, 2026-10-20).
So on a chat about an ESP32 that renders on the device, both the browser's
render check and `render_scene` run the scene under that frame's ceiling
and as an ESP32. The ceiling is the canvas rule's, one C file the firmware
decides by and the wasm runtime has compiled in (docs/esp32-memory.md "The
canvas rule"): a backend's render tells the runtime the board
(`frameos_wasm_set_board`) and makes no number of it; the browser and the
cloud still work it out in `esp32DeviceLimits(width, height, psramBytes)`
(`frameos/wasm/src/devices.ts`, the one copy left)
until the cloud's runtime, a release's, has the rule. Both are held to
`docs/device-limits-fixtures.json`. The PSRAM is what the backend derives
for the board (`embedded.layout.ram`) or what a cloud frame reports
(`hardware.memory.psramBytes`), 8 MB when it reports nothing. An unturned
sixteen-grey panel (the reTerminal E1003) draws in its panel buffer and is not
charged a second one, given the frame's rotation (the row's on a backend, the
reported `hardware.rotate` on the cloud) and firmware that does that
(the rule's `fos_canvas_rotation`, `esp32CanvasRotation` in the copies: the
version the frame last said it runs, from 2026.11.6). A Pi, a thin
client (the control plane renders it) and a chat about no frame render
without a device's ceiling: on the cloud's server that is still not
unlimited, every render there is held to `maxRenderMemoryBytes` (512 MiB,
`scene-render.ts`; past it the render fails, as `render_failed`). Which
device: `frameRenderDevice` in the SPA and the cloud
(`frontend/src/utils/frameRenderDevice.ts`, `src/lib/ai/render-device.ts`),
`frame_render_device` on the backend.

What counts against the ceiling is what comes out of the same PSRAM on a
board: every picture and tree, and the heap of every scene's JavaScript (the
runtime's QuickJS allocator is the counting one, `burrito.nim`). What does not
is what a board keeps elsewhere: the scenes as they were sent, which stand in
for its flash (`frameos/preview_scenes.nim`: an app that starts is handed its
own scene's text, not the set's), and the frame's own screens, whose
JavaScript has an arena set aside at boot, 256 KB that `esp32DeviceHeapBytes`
takes off the ceiling instead. Until 2026-12-17 it was the other way round on
all three: a set of 45 scenes was charged whole, up to three times at an
app's start, and an app holding 6 MB of JavaScript fitted a board with 3.

Running out is its own answer, not a generic failure: the check's follow-up
and `render_scene`'s result (`render_out_of_memory` on the cloud, an
`Out of memory: …` error with a `note` on the backend) say what was refused
in the device's own bytes and how to need less. The frame's context line
`- Memory: ESP32 with 8 MB PSRAM.` tells the model before it writes anything.

Installs are checked too, because a chat with no editor (the frames home's)
writes a scene with `scene_create` and puts it on a frame with
`frame_scene_install`, and nothing on that path rendered it. Before
`frame_scene_install` or `frame_scene_update` reaches a frame that renders in
a few megabytes, the chat renders the scene being installed (the call's
`scenes` / `scene`, the saved template or store version it names) at that
frame's size in its memory, and refuses the call with `installed: false` and
the reason when it runs out (`check_install` in `app/api/ai_chat.py`,
`install-memory-check.ts`). Only memory refuses: a scene from a URL or a
catalog, a source the tool will reject, or a render that fails another way
goes through to the tool as before. The MCP tools themselves are unchanged.

## One agent loop, two implementations

Both planes run the same loop: a streaming model call, the tool
calls it makes, their results (text, and images for anything that looks at a
frame) fed back, until the model answers without calling a tool. The cloud's is
TypeScript (`src/lib/ai/loop.ts`, `openai.ts`), the backend's a port of it
(`backend/app/utils/ai_chat_agent.py`). Photos share links are swapped for
placeholders before anything reaches the model on both
(`share-links-in-scenes.ts`, `photo_share_links.py`).

A reply may take 40 rounds (`MAX_TOOL_ROUNDS` on both; on the cloud the
account's allowance, checked after every round, is what stops a runaway).
A reply that uses them all gets one more round with `tool_choice: "none"`
and a note asking the model what it did and what is left, so it ends on its
own summary and the user can say "continue" (`outOfStepsNote` /
`out_of_steps_note`).

## The tools: the MCP server's, plus the editor's

The chat has every tool its plane's MCP server has (`docs/mcp.md`,
`cloud/packages/mcp`), run in-process for the signed-in user — a tool added to
the MCP server is a tool the chat has. The calls go to the plane's own routes
with the chat request's own credential (backend: `build_server` over ASGI with
the request's cookie or bearer; cloud: `connectInProcessMcp` with the session
cookie and the Origin the request passed the CSRF check with, or its API
token), so permissions, limits and validation are the routes' as for any MCP
client. Tools that change a frame keep their `confirm: true` gate: the prompt
tells the model to pass it only when the user asked for that change.

Left out on both (`EXCLUDED_MCP_TOOLS` in `ai_chat_tools.py` and
`mcp-tools.ts`): the AI tools (a chat inside the chat), API tokens, and
deleting frames; on the cloud also revoking frames and minting claim tokens.

Next to them, the editor tools: `create_scenes`, `update_scene`,
`patch_scene`, `edit_app_source` (deliver to the editor, after validation) and
`render_scene` (look at a scene: the cloud's headless wasm renderer,
`scene-render.ts`; the backend's `embedded_render.py`, when Node and the wasm
build are present). It draws at the request's `renderSize`, the size the
user's preview draws at (the store editor's Preview panel after a Resize or a
rotate, a frame's rotated resolution), and the turn's context names that size
(`renderSizeContext` / `render_size_context`, the same sentence on both);
`width` and `height` render at any other size, one call per size when a scene
must work at several. With `editor: false`, `create_scenes` points the model at
`scene_create` / `frame_scene_install` instead. The cloud keeps its own extra
tools too (catalog and doc search, store, `save_scene`, `add_scene_to_frame`).

`patch_scene` and `edit_app_source` must merge identically on both planes:
`docs/ai-scene-patch-fixtures.json` is replayed by
`cloud/apps/auth-web/src/lib/ai/scene-patch-fixtures.test.ts` and
`backend/app/api/tests/test_ai_chat.py`. Change one implementation, change the
other and the fixtures.

Every tool result that carries text somebody else wrote is wrapped in
`<untrusted_data source="…">` with the same notice on both planes. So is the
scene open in the editor when it may be somebody else's: a backend wraps it
on every turn; the cloud wraps it (whole, with the other open scenes' names
and the selection) when the user is on a store scene they do not own, or on
a frame that holds a scene somebody else published, and leaves the user's
own scene as it is. A scene's id rides the sentence in front of the frame
only when it reads as an id.

## The prompt

`cloud/apps/auth-web/src/lib/ai/prompts.ts` and
`backend/app/utils/ai_chat_prompt.py`: the same shape and rules, each naming
its own plane's tools. Both end with the scene guide (`docs/scene-guide.md`).
Byte-stable across requests (prompt caching); per-request context — the
frame, the open scene, the selection — goes in the input. A rule that matters
to both goes in both.

## The UI

`AiPromptBox` (`frontend/src/scenes/workspace/AiPromptBox.tsx`): the frames
home's top bar (where the search was) and, in the same place, at the top of
a frame's overview, above its header. Example questions cycle in its placeholder (Tab takes one), and
Enter calls `workspaceLogic.startAiChat(frameId | null, prompt)`, which opens
the chat drawer with the question already sent. The drawer for `frameId: null`
(`?drawer=chat` on any page) is the frames home's chat: it lists the chats that
are about no frame.

The drawer opens on the latest chat for what is open. **History** lists the
earlier ones, newest first, each under its first question: both planes'
`GET …/ai/chats` return a `title` (the first user message cut to one line,
`deriveChatTitle` / `derive_chat_title`) and a `messageCount`, and take
`frameId=` for one frame's chats or `frameless=1` for the frames home's.
**New chat** starts an empty one.

The drawer's URL names the chat it shows: `?drawer=chat&chatId=<id>`, written
by `workspaceChatDrawerLogic` (replaced in place, so Back skips the chats in
between) once the chat has messages, dropped on the History list and on a new
chat. A reload or the Back button opens that chat again, also one older than
the history's first page: `GET …/ai/chats/{id}` returns its summary with the
messages (`chatLogic.openChat`).

A reply that delivers a scene to a frame's editor is followed by the render
check (`renderSceneCheck`, in the browser's wasm runtime, in the frame's memory
on an ESP32): the frame it drew is shown under the reply, errors or not, and
when the check passes it becomes the scene's image (`assignSceneImages`, the
scene tile) until the frame renders the scene itself. The picture is the
session's own (an object URL); a chat reopened from history has none.

## Reporting a reply

On FrameOS Cloud every reply of the AI has a **Report** under it: the chat
drawer, the scene workspace's AI panel and both phone apps. Google Play asks
for one of every app with a chat. It posts `{reason}` to
`POST /api/ai/chats/{chatId}/messages/{messageId}/report` (1000 characters;
20 reports an account a day; `reported`, or `already_reported` for a reply
reported before, both a thank-you). Only a reply of the AI in a chat of the
account's own can be reported: 404 for anything else, a failure's text and a
voice turn's log included. The client never sends what the AI wrote: the
report (`ai_reply_reports`) is the server's copy of the message, so it
outlives the chat, and it goes with the account and after 90 days
(`scripts/db-cleanup.sh`; the privacy page says so). Operators read them in
`/admin/reports` (`cloud/docs/operational-runbooks.md` "Reported AI
Replies").

One-sided on purpose: a self-hosted backend's AI runs on its owner's own key,
so there is nobody but the owner to report to. A backend sends `messageId`
too, and its clients draw no Report. The words and the rule of what can be
reported are `frontend/src/utils/aiReplyReport.ts`; the apps' are the same.

## Links

The assistant links the frames and scenes it names, with the ids its tools
returned: `[Kitchen](frameos://frame/<frame id>)` and
`[Clock](frameos://frame/<frame id>/scene/<scene id>)` (a scene on a frame,
by the id `frame_scenes_list` shows). Both prompts carry the rule. The model
cannot know where the pages are, so the chat resolves them:
`frontend/src/utils/chatLinks.ts` turns one into the frame's page, or the
frame's page with that scene's drawer open, on this plane (`urls.frame`), and
`Markdown`'s `inAppRoute` opens it in the same tab; the store's AI panel
(`SceneAiPanel`) opens it in the frames workspace in a new tab. An id is only
encoded into the path, and anything else that is not a safe URL renders as
text.

## Settings

Backend: Settings → OpenAI, `backendApiKey`, `chatModel` (else `model`, else
the default) and `chatReasoningEffort`. Cloud: the account's own keys
(`backendApiKey` for OpenAI, `anthropicBackendApiKey` for Claude), or the
operator's shared keys inside the free allowance (below).

## Models and providers (the cloud)

The cloud's chat runs on OpenAI's models or on Claude; a self-hosted backend's
on OpenAI's alone, with its owner's own key (one-sided for now: its loop,
`ai_chat_agent.py`, speaks the Responses API and nobody has asked).

- **The models on offer are one list**, `frontend/src/utils/aiChatModels.ts`:
  the settings select, the admin's default and per-model limits, and what a
  shared key may run. The model's name says whose it is (`claude-…` is
  Anthropic's). A new one is a row there and a price in the ledger
  (`pricing.ts` and a migration).
- **One door**, `provider.ts` `streamModel`. Everything inside the loop speaks
  the Responses API's items (`openai.ts`); `anthropic.ts` translates at the
  edge, over Anthropic's SDK. Claude's answer goes back to it exactly as it
  came, thinking blocks included, as one opaque item: the API refuses a
  history that was edited, so the input of a turn only ever grows. Errors of
  both are `errors.ts`'s; what a person reads of one is `aiErrorForPerson`
  (a refused shared key is never told in the provider's words).
- **Whose key** (`api-key.ts`): the account's own for the model it picked,
  then the shared key of that provider if the model is on offer there, else a
  default the keys at hand can run. `FRAMEOS_AI_CHAT_OPENAI_API_KEY` and
  `FRAMEOS_AI_CHAT_ANTHROPIC_API_KEY` are the shared ones, for the accounts
  `FRAMEOS_AI_SHARED_KEY_ACCESS` names. Neither falls back to the other or to
  `OPENAI_API_KEY`, which is moderation's, classification's and the
  converter's: one budget running out stops nothing else.
- **The free allowance** on the shared keys is per account, $1 a UTC day and
  $5 a calendar month, with a limit per model where an operator sets one
  (`/admin/billing`). It counts the turn at its price with the margin. A new
  turn is refused at the line (402 `daily_cap_reached` or
  `monthly_cap_reached`, `model` set when it is one model's), and a chat reply
  under way is stopped 25 cents past it. The app chat, a voice turn and the
  code editor's `ask` are not stopped midway. Past it an account on a paid
  plan can go on, from a balance or on credit (`allowance: "credit"` in a
  refusal is a limit of that; `cloud/docs/billing.md` "AI credit").
