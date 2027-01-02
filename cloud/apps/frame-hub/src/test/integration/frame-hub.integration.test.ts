// Full-stack hub tests: a real HTTP+WebSocket server, a real Postgres, real
// ws clients playing the device and the browser. Wire contract:
// docs/cloud-frames.md at the repo root.
import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { zipSync } from "fflate";
import { SignJWT } from "jose";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  accounts,
  auditEvents,
  createDb,
  frameAssetFiles,
  frameAssets,
  frameCommands,
  frameDeviceScenes,
  frameLogs,
  frameMetrics,
  frames,
  frameSceneAssignments,
  frameShares,
  linkedClients,
  sessions,
  storeScenes,
  storeSceneVersions,
} from "@frameos-cloud/db";
import {
  enqueueFrameCommand,
  frameManagedScope,
  frameTelemetryLogsScope,
  frameTelemetryMetricsScope,
  maxLogBatch,
  revokeFrame,
  revokeLinkedClient,
} from "../../../../auth-web/src/lib/frames";
import { derivedSigningKey } from "../../../../auth-web/src/lib/keys";
import { hashSecret } from "../../../../auth-web/src/lib/secrets";
import { cachedAssetFile } from "../../../../auth-web/src/lib/frame-asset-cache";
import { frameOwningBackend } from "../../../../auth-web/src/lib/frame-backend-owner";
import { serverRenderedBoardScene } from "../../../../auth-web/src/lib/cloud-rendered";
import {
  esp32MaxMessageBytes,
  esp32SceneStoreScenes,
  esp32SceneStoreScenesFor,
  esp32SceneStoreSlotsVersion,
} from "../../../../auth-web/src/lib/scenes-patch";
import {
  maxAssetStreamsPerSession,
  maxPayloadBytes,
  maxScenesPartAccepts,
  startFrameHub,
  type FrameHub,
  type FrameHubOptions,
} from "../../hub";
import { maxHardwareBytes, maxMetricsBytes, maxStateBytes } from "../../protocol";

const db = createDb();
let hub: FrameHub;
// Hubs a single test starts with non-default options; closed in afterEach.
const extraHubs: FrameHub[] = [];

beforeEach(async () => {
  await truncateAllTables();
  hub = await startFrameHub({ port: 0 });
});

afterEach(async () => {
  await hub.close();
  while (extraHubs.length > 0) {
    await extraHubs.pop()?.close();
  }
});

async function startExtraHub(options: Partial<FrameHubOptions> = {}) {
  const extra = await startFrameHub({ port: 0, ...options });
  extraHubs.push(extra);
  return extra;
}

afterAll(async () => {
  await db.$client.end({ timeout: 5 });
});

async function truncateAllTables() {
  const tables = await db.execute<{ tablename: string }>(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  const names = tables
    .map((row) => row.tablename)
    .filter((name) => name !== "schema_migrations")
    .map((name) => `"${name}"`);
  if (names.length === 0) {
    return;
  }
  // The hub finishes device messages with an unawaited-by-the-test
  // broadcastFrameUpdate (SELECTs on frames/linked_clients); a test that
  // observed its DB effect and returned can still have that tail in flight
  // when the next test's TRUNCATE wants AccessExclusiveLock — Postgres then
  // picks a deadlock victim (40P01). The reads retry themselves; when the
  // TRUNCATE is the victim, retry it too instead of failing the suite.
  for (let attempt = 1; ; attempt++) {
    try {
      await db.execute(sql.raw(`TRUNCATE TABLE ${names.join(", ")} CASCADE`));
      return;
    } catch (error) {
      // Drizzle wraps the PostgresError (sometimes more than one level
      // deep), so walk the cause chain instead of trusting one shape.
      let isDeadlock = false;
      for (
        let cursor: unknown = error;
        cursor && typeof cursor === "object";
        cursor = (cursor as { cause?: unknown }).cause
      ) {
        const { code, message } = cursor as { code?: string; message?: string };
        if (code === "40P01" || message?.includes("deadlock detected")) {
          isDeadlock = true;
          break;
        }
      }
      if (!isDeadlock || attempt >= 3) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

async function waitFor<T>(
  probe: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// --- fixtures -------------------------------------------------------------

function rawPublicKeyBase64(publicKey: KeyObject) {
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.from(String(jwk.x), "base64url").toString("base64");
}

const allScopes = [
  frameManagedScope,
  frameTelemetryLogsScope,
  frameTelemetryMetricsScope,
];

async function createFrameFixture(scopes: string[] = allScopes) {
  const [account] = await db
    .insert(accounts)
    .values({ displayName: "Hub Tester" })
    .returning();
  if (!account) {
    throw new Error("account insert failed");
  }
  return { account, ...(await createFrameForAccount(account.id, scopes)) };
}

async function createFrameForAccount(
  accountId: string,
  scopes: string[] = allScopes,
) {
  const token = `fc_link_${randomBytes(24).toString("base64url")}`;
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const [linkedClient] = await db
    .insert(linkedClients)
    .values({
      accountId,
      clientKind: "frame",
      providerClientMetadata: { requestedScopes: scopes },
      publicDisplayName: "Hub test frame",
      tokenReference: hashSecret(token),
    })
    .returning();
  if (!linkedClient) {
    throw new Error("linked client insert failed");
  }
  const [frame] = await db
    .insert(frames)
    .values({
      accountId,
      linkedClientId: linkedClient.id,
      name: "Hub test frame",
      publicKey: rawPublicKeyBase64(publicKey),
      status: "active",
    })
    .returning();
  if (!frame) {
    throw new Error("frame insert failed");
  }
  return { frame, linkedClient, privateKey, token };
}

// A store scene with one version whose zip is exactly what the payload
// builder expects (scene/scenes.json + scene/template.json), so a resync test
// can assign it and receive a real set_scenes push.
async function createAssignedStoreScene(
  accountId: string,
  frameId: string,
  scenes: unknown[] = [{ edges: [], id: "resync-runtime", name: "Resync scene", nodes: [] }],
) {
  const [scene] = await db
    .insert(storeScenes)
    .values({
      accountId,
      latestVersion: 1,
      name: "Resync scene",
      riskFlags: [],
      slug: `resync-scene-${randomUUID().slice(0, 8)}`,
      status: "active",
      visibility: "private",
    })
    .returning();
  if (!scene) {
    throw new Error("scene insert failed");
  }
  await db.insert(storeSceneVersions).values({
    content: Buffer.from(
      zipSync({
        "scene/scenes.json": new TextEncoder().encode(JSON.stringify(scenes)),
        "scene/template.json": new TextEncoder().encode(JSON.stringify({ name: "Resync scene" })),
      }),
    ),
    contentType: "application/zip",
    riskFlags: [],
    sceneId: scene.id,
    sha256: "test",
    sizeBytes: 1000,
    version: 1,
  });
  await db
    .insert(frameSceneAssignments)
    .values({ frameId, position: 0, sceneId: scene.id });
  await db
    .update(frames)
    .set({ assignedChecksum: "sum-assigned" })
    .where(eq(frames.id, frameId));
  return scene;
}

// Mirrors auth-web's createSession: a token minted for the absolute ceiling,
// with the row carrying the sliding idle deadline. Overrides let a test age a
// session past either deadline.
async function createBrowserSession(
  accountId: string,
  overrides: { absoluteExpiresAt?: Date; expiresAt?: Date } = {},
) {
  const token = await new SignJWT({ profile: { accountId } })
    .setProtectedHeader({ alg: "HS256" })
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime("90d")
    .sign(derivedSigningKey("session"));
  const now = Date.now();
  await db.insert(sessions).values({
    absoluteExpiresAt:
      overrides.absoluteExpiresAt ?? new Date(now + 90 * 24 * 60 * 60 * 1000),
    accountId,
    expiresAt: overrides.expiresAt ?? new Date(now + 30 * 24 * 60 * 60 * 1000),
    tokenHash: hashSecret(token),
  });
  return token;
}

// --- ws client harness ----------------------------------------------------

interface TestSocket {
  ws: WebSocket;
  send(message: Record<string, unknown>): void;
  sendRaw(message: string): void;
  next(
    match: (msg: Record<string, unknown>) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>;
  closed: Promise<number>;
}

function openSocket(
  path: string,
  headers: Record<string, string>,
  port = hub.port,
): Promise<TestSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    const buffered: Record<string, unknown>[] = [];
    const waiters: {
      match: (msg: Record<string, unknown>) => boolean;
      resolve: (msg: Record<string, unknown>) => void;
    }[] = [];
    let closeCode = 0;
    const closed = new Promise<number>((resolveClosed) => {
      ws.on("close", (code) => {
        closeCode = code;
        resolveClosed(code);
      });
    });

    ws.on("message", (data) => {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object") {
        return;
      }
      const msg = parsed as Record<string, unknown>;
      const index = waiters.findIndex((waiter) => waiter.match(msg));
      if (index >= 0) {
        const [waiter] = waiters.splice(index, 1);
        waiter?.resolve(msg);
      } else {
        buffered.push(msg);
      }
    });

    ws.once("error", reject);
    ws.once("open", () => {
      ws.removeListener("error", reject);
      resolve({
        closed,
        next(match, label, timeoutMs = 10_000) {
          const index = buffered.findIndex(match);
          if (index >= 0) {
            const [msg] = buffered.splice(index, 1);
            return Promise.resolve(msg as Record<string, unknown>);
          }
          return new Promise((resolveNext, rejectNext) => {
            const timer = setTimeout(
              () =>
                rejectNext(
                  new Error(
                    `Timed out waiting for ${label} (close code ${closeCode})`,
                  ),
                ),
              timeoutMs,
            );
            waiters.push({
              match,
              resolve: (msg) => {
                clearTimeout(timer);
                resolveNext(msg);
              },
            });
          });
        },
        send: (message) => ws.send(JSON.stringify(message)),
        sendRaw: (message) => ws.send(message),
        ws,
      });
    });
  });
}

function expectUpgradeRejected(
  path: string,
  headers: Record<string, string>,
  port = hub.port,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.on("open", () => reject(new Error("upgrade unexpectedly succeeded")));
    ws.on("error", () => undefined);
  });
}

function openDevice(token: string, port = hub.port) {
  return openSocket(
    "/api/frames/ws",
    { authorization: `Bearer ${token}` },
    port,
  );
}

function openBrowser(frameId: string, sessionToken: string, port = hub.port) {
  return openSocket(
    `/api/frames/${frameId}/updates`,
    { cookie: `frameos_cloud_session=${sessionToken}` },
    port,
  );
}

function openFleetBrowser(sessionToken: string, port = hub.port) {
  return openSocket(
    "/api/frames/updates",
    { cookie: `frameos_cloud_session=${sessionToken}` },
    port,
  );
}

async function handshake(
  socket: TestSocket,
  privateKey: KeyObject,
  hello: Record<string, unknown> = {},
) {
  const challenge = await socket.next(
    (msg) => msg.type === "challenge",
    "challenge",
  );
  const nonce = Buffer.from(String(challenge.nonce), "base64");
  expect(nonce.length).toBeGreaterThanOrEqual(32);
  socket.send({
    frameos_version: "2026.8.1",
    hardware: { platform: "pi-zero2w" },
    id: randomUUID(),
    scenes_checksum: "sum-hello",
    states: { active_scene: "boot" },
    type: "hello",
    ...hello,
  });
  socket.send({
    id: randomUUID(),
    signature: sign(null, nonce, privateKey).toString("base64"),
    type: "auth",
  });
  return socket.next((msg) => msg.type === "ready", "ready");
}

// --- tests ----------------------------------------------------------------

describe("device socket", () => {
  it("authenticates, reports state, and drains the command queue in order", async () => {
    const { frame, privateKey, token } = await createFrameFixture();

    // Two pending commands queued before connect (oldest first), plus one
    // whose TTL already passed and must never be delivered.
    await db.insert(frameCommands).values([
      {
        createdAt: new Date(Date.now() - 3000),
        frameId: frame.id,
        payload: { scene_id: "scene-a" },
        type: "set_current_scene",
      },
      {
        createdAt: new Date(Date.now() - 2000),
        frameId: frame.id,
        payload: null,
        type: "render",
      },
      {
        createdAt: new Date(Date.now() - 1000),
        expiresAt: new Date(Date.now() - 500),
        frameId: frame.id,
        payload: null,
        type: "reboot",
      },
    ]);

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey);
    expect(ready.pending_commands).toBe(2);

    const first = await device.next(
      (msg) => msg.type === "set_current_scene",
      "first command",
    );
    expect(first.scene_id).toBe("scene-a");
    const second = await device.next(
      (msg) => msg.type === "render",
      "second command",
    );

    // hello updated the frames row.
    const connected = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row?.connected ? row : undefined;
    }, "frame marked connected");
    expect(connected.frameosVersion).toBe("2026.8.1");
    expect(connected.scenesChecksum).toBe("sum-hello");
    expect(connected.lastState).toEqual({ active_scene: "boot" });
    expect(connected.hubSessionId).toBeTruthy();
    expect(connected.lastSeenAt).toBeTruthy();

    // The expired command was marked, not sent.
    const [expired] = await db
      .select()
      .from(frameCommands)
      .where(
        and(eq(frameCommands.frameId, frame.id), eq(frameCommands.type, "reboot")),
      );
    expect(expired?.status).toBe("expired");

    // Acks: ok=true → acked, ok=false → failed with the error retained.
    device.send({ id: first.id, ok: true, type: "ack" });
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(first.id)));
      return row?.status === "acked" ? row : undefined;
    }, "first command acked");
    device.send({ error: "display busy", id: second.id, ok: false, type: "ack" });
    const failed = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(second.id)));
      return row?.status === "failed" ? row : undefined;
    }, "second command failed");
    expect(failed.error).toBe("display busy");

    // A command enqueued while connected arrives via LISTEN/NOTIFY without
    // any reconnect or sweep.
    const enqueued = await enqueueFrameCommand(db, {
      frameId: frame.id,
      type: "render",
      ttlMs: 60_000,
    });
    const live = await device.next(
      (msg) => msg.type === "render" && msg.id === enqueued?.id,
      "notified command",
    );
    expect(live.id).toBe(enqueued?.id);
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(enqueued?.id)));
      return row?.status === "sent" ? row : undefined;
    }, "notified command marked sent");

    // Health endpoint counts the live device socket.
    const health = await fetch(`http://127.0.0.1:${hub.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ connected_frames: 1 });

    // Disconnect flips connected back off.
    device.ws.close();
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row && !row.connected ? row : undefined;
    }, "frame marked disconnected");
  });

  it("keeps the scene a hello reports beside its states", async () => {
    // The Linux runtime and the ESP32 both send active_scene at the top of
    // hello, next to scene-keyed states; the pre-auth copy of the hello
    // must carry it into last_state.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, {
      active_scene: "clock",
      states: { clock: { zone: "UTC" } },
    });
    const row = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r?.connected ? r : undefined;
    }, "frame marked connected");
    expect(row.lastState).toEqual({ active_scene: "clock", clock: { zone: "UTC" } });
    device.ws.close();
  });

  it("rejects missing, invalid, and revoked credentials with 401", async () => {
    const { frame, token } = await createFrameFixture();
    expect(await expectUpgradeRejected("/api/frames/ws", {})).toBe(401);
    expect(
      await expectUpgradeRejected("/api/frames/ws", {
        authorization: "Bearer fc_link_wrong",
      }),
    ).toBe(401);
    await db
      .update(frames)
      .set({ status: "revoked" })
      .where(eq(frames.id, frame.id));
    expect(
      await expectUpgradeRejected("/api/frames/ws", {
        authorization: `Bearer ${token}`,
      }),
    ).toBe(401);
  });

  it("closes the socket with 4401 on a bad challenge signature", async () => {
    const { token } = await createFrameFixture();
    const wrongKey = generateKeyPairSync("ed25519").privateKey;
    const device = await openDevice(token);
    const challenge = await device.next(
      (msg) => msg.type === "challenge",
      "challenge",
    );
    const nonce = Buffer.from(String(challenge.nonce), "base64");
    device.send({ id: randomUUID(), states: {}, type: "hello" });
    device.send({
      id: randomUUID(),
      signature: sign(null, nonce, wrongKey).toString("base64"),
      type: "auth",
    });
    expect(await device.closed).toBe(4401);
    const [row] = await db.select().from(frames);
    expect(row?.connected).toBe(false);
  });

  it("kicks a live device socket with 4401 when its frame is revoked", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    // The real revocation path: revokeFrame marks the linked client and the
    // frames row revoked in SQL, expires pending commands, and NOTIFYs the
    // command channel — the hub's wake-up handler must kick, not drain.
    await revokeFrame(db, {
      id: frame.id,
      linkedClientId: frame.linkedClientId,
    });

    expect(await device.closed).toBe(4401);
    const [row] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame.id));
    expect(row?.connected).toBe(false);
    expect(row?.status).toBe("revoked");

    // Reconnecting with the same token is now rejected at the upgrade.
    expect(
      await expectUpgradeRejected("/api/frames/ws", {
        authorization: `Bearer ${token}`,
      }),
    ).toBe(401);
  });

  it("kicks a device whose frame is revoked while its hello is still being handled", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    let notified: () => void = () => undefined;
    const notify = new Promise<void>((resolve) => {
      notified = resolve;
    });
    const extra = await startExtraHub({
      onCommandNotify: (frameId) => {
        if (frameId === frame.id) notified();
      },
      // The row already says connected and `ready` has not gone out: the
      // revocation lands here, and its NOTIFY reaches the hub before `ready`.
      beforeReady: async (frameId) => {
        if (frameId !== frame.id) return;
        await revokeFrame(db, { id: frame.id, linkedClientId: frame.linkedClientId });
        await notify;
      },
    });
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey);

    // Not the 30 s sweep: the hello runs the wake it held back.
    const kicked = await Promise.race([
      device.closed,
      new Promise<string>((resolve) => setTimeout(() => resolve("still open after 10 s"), 10_000)),
    ]);
    expect(kicked).toBe(4401);
    expect(extra.connectedFrames()).toBe(0);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.connected).toBe(false);
    expect(row?.status).toBe("revoked");
  });

  it("supersedes an older socket for the same frame with 4409", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const first = await openDevice(token);
    await handshake(first, privateKey);
    const second = await openDevice(token);
    await handshake(second, privateKey);
    expect(await first.closed).toBe(4409);

    // The old socket's close must not clobber the new connection.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const [row] = await db
      .select()
      .from(frames)
      .where(eq(frames.id, frame.id));
    expect(row?.connected).toBe(true);
    expect(hub.connectedFrames()).toBe(1);

    second.ws.close();
    await waitFor(async () => {
      const [updated] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return updated && !updated.connected ? updated : undefined;
    }, "frame disconnected after second socket closed");
  });
});

describe("scenes_patch", () => {
  const esp32 = { frameos_version: "2026.11.6", hardware: { platform: "esp32-s3" } };
  const sceneA = { id: "a", name: "A", nodes: [] };
  const sceneB = { id: "b", name: "B", nodes: [] };

  // Settled means both messages were handled. The hub handles a session's
  // messages in order, so the command row reads `acked` while the scene_ack
  // behind it may not have written the frame's checksum yet: wait for that.
  async function settle(
    device: TestSocket,
    frameId: string,
    commandId: string | undefined,
    checksum: string,
  ) {
    device.send({ id: commandId, ok: true, type: "ack" });
    device.send({ checksum, type: "scene_ack" });
    await waitFor(async () => {
      const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(commandId)));
      return row?.status === "acked" ? row : undefined;
    }, "command acked");
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frameId));
      return row?.scenesChecksum === checksum ? row : undefined;
    }, `the frame holds ${checksum}`);
  }

  async function pushOne(frameId: string, device: TestSocket) {
    const first = await enqueueFrameCommand(db, {
      frameId,
      payload: { checksum: "set-1", scenes: [sceneA, sceneB] },
      type: "set_scenes",
    });
    const full = await device.next((msg) => msg.id === first?.id, "the first push, whole");
    expect(full.type).toBe("set_scenes");
    expect(full.scene_hashes).toBeUndefined();
    await settle(device, frameId, first?.id, "set-1");
  }

  it("sends a board the cloud renders for the empty scene, and its scenes whole once it renders itself", async () => {
    // docs/server-rendering.md "Nothing to keep on the board".
    const { frame, privateKey, token } = await createFrameFixture();
    await db.update(frames).set({ settings: { render_mode: "remote" } }).where(eq(frames.id, frame.id));
    const device = await openDevice(token);
    await handshake(device, privateKey, esp32);

    const secret = { ...sceneA, fields: [{ access: "public", name: "token", type: "string", value: "field-secret" }] };
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scene_id: "a", scenes: [secret, sceneB], state: { token: "state-secret" } },
      type: "set_scenes",
    });
    const sent = await device.next((msg) => msg.id === push?.id, "the push");
    expect(sent).toEqual({
      checksum: "set-1",
      id: push?.id,
      scene_id: "a",
      scenes: [serverRenderedBoardScene],
      type: "set_scenes",
    });
    await settle(device, frame.id, push?.id, "set-1");
    const switched = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { scene_id: "b", state: { token: "state-secret" } },
      type: "set_current_scene",
    });
    const switchSent = await device.next((msg) => msg.id === switched?.id, "the switch");
    expect(switchSent).toEqual({ id: switched?.id, scene_id: "b", type: "set_current_scene" });

    // Rendering itself again: the board holds the empty scene under set-1,
    // so the next push of set-1 is the whole list, never a patch against it.
    await db.update(frames).set({ settings: { render_mode: "local" } }).where(eq(frames.id, frame.id));
    const back = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scenes: [secret, sceneB] },
      type: "set_scenes",
    });
    const whole = await device.next((msg) => msg.id === back?.id, "the scenes, whole");
    expect(whole.type).toBe("set_scenes");
    expect(whole.scenes).toEqual([secret, sceneB]);
    device.ws.close();
  });

  it("takes a board the cloud renders for at its ack: the set is live, and its hello's stale checksum is not", async () => {
    // The board runs no scene work in remote mode, so it never loads a set
    // and never sends a scene_ack: a Samsung EM32DX stick sat on "loading
    // scenes" and "waiting to sync" after every push (2026-12-06).
    const { frame, privateKey, token } = await createFrameFixture();
    await db
      .update(frames)
      .set({ assignedChecksum: "set-1", settings: { render_mode: "remote" } })
      .where(eq(frames.id, frame.id));
    const device = await openDevice(token);
    await handshake(device, privateKey, { ...esp32, scenes_checksum: "loaded-long-ago" });
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scene_id: "a", scenes: [sceneA, sceneB] },
      type: "set_scenes",
    });
    await device.next((msg) => msg.id === push?.id, "the push");
    device.send({ id: push?.id, ok: true, type: "ack" });
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return row?.scenesChecksum === "set-1" ? row : undefined;
    }, "the set live at the ack");
    device.ws.close();

    // Back again, the board says the checksum of the last set it loaded: the
    // one it took last stands.
    const again = await openDevice(token);
    await handshake(again, privateKey, { ...esp32, scenes_checksum: "loaded-long-ago" });
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.scenesChecksum).toBe("set-1");
    again.ws.close();
  });

  it("sends a push that changes one scene as only that scene", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, esp32);
    await pushOne(frame.id, device);

    const changedB = { ...sceneB, name: "B2" };
    const second = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [sceneA, changedB], scene_id: "b" },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === second?.id, "the patch");
    expect(patch.type).toBe("scenes_patch");
    expect(patch.base_checksum).toBe("set-1");
    expect(patch.checksum).toBe("set-2");
    expect(patch.order).toEqual(["a", "b"]);
    expect(patch.put).toEqual([changedB]);
    expect(patch.scene_id).toBe("b");
    expect(patch.scenes).toBeUndefined();
    expect(patch.scene_hashes).toBeUndefined();

    await settle(device, frame.id, second?.id, "set-2");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.scenesChecksum).toBe("set-2");

    // A removal is a patch too, with nothing to put.
    const third = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-3", scenes: [changedB] },
      type: "set_scenes",
    });
    const removal = await device.next((msg) => msg.id === third?.id, "the removal");
    expect(removal.type).toBe("scenes_patch");
    expect(removal.base_checksum).toBe("set-2");
    expect(removal.order).toEqual(["b"]);
    expect(removal.put).toEqual([]);
    device.ws.close();
  });

  it("adds an AI preview beside a set it does not know, never as its own list", async () => {
    // docs/scene-previews.md "A preview never takes a scene away": the frame
    // came from a backend with scenes the cloud never assigned. The preview
    // row's list (nothing assigned, plus the quiz) sent whole replaced them.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { ...esp32, frameos_version: "2026.11.17", scenes_checksum: "backend-etag" });
    const quiz = { id: "quiz", name: "Quiz", nodes: [] };
    const preview = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: {
        add: ["quiz"],
        checksum: "preview-1",
        preview: { name: "Quiz", scene: quiz, scene_id: "quiz", source: "voice" },
        scene_id: "quiz",
        scenes: [quiz],
      },
      type: "set_scenes",
    });
    const kept = await device.next((msg) => msg.id === preview?.id, "the preview, kept beside the frame's set");
    expect(kept).toEqual({ checksum: "preview-1", id: preview?.id, keep: true, put: [quiz], scene_id: "quiz", type: "scenes_patch" });
    await settle(device, frame.id, preview?.id, "preview-1");
    // The frame holds the quiz beside scenes the cloud never saw: the row is
    // no base for a patch, so a push that adds nothing goes whole.
    const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(preview?.id)));
    expect((row?.payload as Record<string, unknown>).scene_hashes).toBeUndefined();
    const next = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [sceneA, quiz] },
      type: "set_scenes",
    });
    const whole = await device.next((msg) => msg.id === next?.id, "the next push, whole");
    expect(whole.type).toBe("set_scenes");
    expect(whole.add).toBeUndefined();
    device.ws.close();
  });

  it("never sends a push that would take the frame's own scenes away", async () => {
    // A Sticky with 133 scenes of its own joined the cloud: the first push
    // from there would have left it with the one scene it carried.
    const { frame, privateKey, token } = await createFrameFixture();
    const storage = { sceneBytes: { mine: 512, other: 512 }, sceneCount: 2 };
    const device = await openDevice(token);
    await handshake(device, privateKey, {
      ...esp32,
      frameos_version: "2026.11.17",
      hardware: { ...esp32.hardware, storage },
      scenes_checksum: "local",
    });
    const quiz = { id: "quiz", name: "Quiz", nodes: [] };
    const outcomeOf = (id: string | undefined) =>
      waitFor(async () => {
        const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(id)));
        return row?.status === "failed" ? row.error : undefined;
      }, "the push refused");
    const push = (payload: Record<string, unknown>) =>
      enqueueFrameCommand(db, { frameId: frame.id, payload, type: "set_scenes" });

    const first = await push({ checksum: "set-1", scenes: [quiz] });
    expect(await outcomeOf(first?.id)).toBe("frame_has_own_scenes");

    // A preview goes beside them, and they are still the frame's own after it.
    const preview = await push({ add: ["quiz"], checksum: "preview-1", scenes: [quiz] });
    const kept = await device.next((msg) => msg.id === preview?.id, "the preview");
    expect(kept.keep).toBe(true);
    await settle(device, frame.id, preview?.id, "preview-1");
    const second = await push({ checksum: "set-2", scenes: [quiz] });
    expect(await outcomeOf(second?.id)).toBe("frame_has_own_scenes");

    // The owner said to replace them; from there the set is the cloud's.
    const third = await push({ checksum: "set-3", replace_own: true, scenes: [quiz] });
    const whole = await device.next((msg) => msg.id === third?.id, "the replacement");
    expect(whole.type).toBe("set_scenes");
    expect(whole.replace_own).toBeUndefined();
    await settle(device, frame.id, third?.id, "set-3");
    const fourth = await push({ checksum: "set-4", scenes: [{ ...quiz, name: "Quiz again" }] });
    await device.next((msg) => msg.id === fourth?.id, "an ordinary push");
    device.ws.close();
  });

  it("sends a change asked on the frame beside its own scenes, and takes off only the cloud's", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, {
      ...esp32,
      frameos_version: "2026.12.8",
      hardware: { ...esp32.hardware, storage: { sceneBytes: { mine: 512, other: 512 }, sceneCount: 2 } },
      scenes_checksum: "local",
    });
    const quiz = { name: "Quiz", id: "quiz", nodes: [] };
    const radar = { name: "Radar", id: "radar", nodes: [] };
    const send = async (payload: Record<string, unknown>) => {
      const row = await enqueueFrameCommand(db, { frameId: frame.id, payload: { beside: true, ...payload }, type: "set_scenes" });
      const message = await device.next((msg) => msg.id === row?.id, String(payload.checksum));
      await settle(device, frame.id, row?.id, String(payload.checksum));
      expect(message).toMatchObject({ checksum: payload.checksum, keep: true, type: "scenes_patch" });
      expect(message.beside ?? message.beside_hashes ?? message.scenes ?? message.order).toBeUndefined();
      return { put: message.put, remove: message.remove, scene_id: message.scene_id };
    };
    expect(await send({ checksum: "b1", scene_id: "quiz", scenes: [quiz] })).toEqual({ put: [quiz], scene_id: "quiz" });
    // Only what changed goes, whatever else the cloud has there.
    expect(await send({ checksum: "b2", scenes: [quiz, radar] })).toEqual({ put: [radar] });
    expect(await send({ checksum: "b3", scenes: [radar] })).toEqual({ remove: ["quiz"] });
    expect(await send({ checksum: "b4", scenes: [] })).toEqual({ remove: ["radar"] });
    device.ws.close();
  });

  it("refuses an AI preview to firmware that cannot keep the set it does not know", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { ...esp32, scenes_checksum: "backend-etag" });
    const quiz = { id: "quiz", name: "Quiz", nodes: [] };
    const preview = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { add: ["quiz"], checksum: "preview-1", scene_id: "quiz", scenes: [quiz] },
      type: "set_scenes",
    });
    const failed = await waitFor(async () => {
      const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(preview?.id)));
      return row?.status === "failed" ? row : undefined;
    }, "the preview refused");
    expect(failed.error).toBe("frame_scenes_unknown");
    device.ws.close();
  });

  it("knows a scene by the digest it was queued with, whatever order its keys come back in", async () => {
    // The queue's jsonb column gives keys back by length, then bytes: a
    // digest of the scene read from it made every scene whose keys were in
    // another order look changed, and the push went out whole.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, esp32);
    const one = { name: "One", id: "one", nodes: [], edges: [], settings: { refreshInterval: 60, backgroundColor: "#000" } };
    const two = { name: "Two", id: "two", nodes: [], edges: [] };
    const first = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scenes: [one, two] },
      type: "set_scenes",
    });
    await device.next((msg) => msg.id === first?.id, "the first push, whole");
    await settle(device, frame.id, first?.id, "set-1");

    const second = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [one, { ...two, name: "Two again" }] },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === second?.id, "the patch");
    expect(patch.type).toBe("scenes_patch");
    expect(patch.put).toEqual([{ ...two, name: "Two again" }]);
    device.ws.close();
  });

  it("sends the whole list when the frame refuses the patch", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, esp32);
    await pushOne(frame.id, device);

    const changedA = { ...sceneA, name: "A2" };
    const second = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [changedA, sceneB] },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === second?.id, "the patch");
    expect(patch.type).toBe("scenes_patch");
    device.send({ error: "base_mismatch", id: second?.id, ok: false, type: "ack" });

    const full = await device.next(
      (msg) => msg.id === second?.id && msg.type === "set_scenes",
      "the same row, as the whole list",
    );
    expect(full.scenes).toEqual([changedA, sceneB]);
    expect(full.no_patch).toBeUndefined();
    await settle(device, frame.id, second?.id, "set-2");
    device.ws.close();
  });

  it("sends the whole list when the refusal lands before the patch is written sent", async () => {
    // A loaded runner (main CI, 2026-11-14) handled the refusal before the
    // drain wrote the patch `sent`; that write then stranded the row.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const extra = await startExtraHub({
      beforeMarkSent: async (_id, messageType) => {
        if (messageType !== "scenes_patch" || held) return;
        held = true;
        await gate;
      },
    });
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey, esp32);
    await pushOne(frame.id, device);

    const changedA = { ...sceneA, name: "A2" };
    const second = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [changedA, sceneB] },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === second?.id, "the patch");
    expect(patch.type).toBe("scenes_patch");
    device.send({ error: "base_mismatch", id: second?.id, ok: false, type: "ack" });
    await waitFor(async () => {
      const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(second?.id)));
      const payload = row?.payload as Record<string, unknown> | undefined;
      return row?.status === "pending" && payload?.no_patch === true ? row : undefined;
    }, "the refusal put the row back");
    release();

    const full = await device.next(
      (msg) => msg.id === second?.id && msg.type === "set_scenes",
      "the same row, as the whole list",
    );
    expect(full.scenes).toEqual([changedA, sceneB]);
    await settle(device, frame.id, second?.id, "set-2");
    device.ws.close();
  });

  it("keeps a Linux frame and firmware before the verb on set_scenes", async () => {
    for (const hello of [
      { frameos_version: "2026.11.6", hardware: { platform: "pi-zero2w" } },
      // 2026.11.5 shipped without the verb (the floor said otherwise until
      // the first push to one went out twice).
      { frameos_version: "2026.11.5", hardware: { platform: "esp32-s3" } },
    ]) {
      const { frame, privateKey, token } = await createFrameFixture();
      const device = await openDevice(token);
      await handshake(device, privateKey, hello);
      await pushOne(frame.id, device);
      const second = await enqueueFrameCommand(db, {
        frameId: frame.id,
        payload: { checksum: "set-2", scenes: [sceneA, { ...sceneB, name: "B2" }] },
        type: "set_scenes",
      });
      const message = await device.next((msg) => msg.id === second?.id, "the second push");
      expect(message.type).toBe("set_scenes");
      device.ws.close();
    }
  });
});

// docs/cloud-frames.md "A set in parts": a set_scenes row whose one message
// would be over an ESP32's cap on a message (512 KiB) goes out as several.
describe("a set in parts", () => {
  const esp32 = { frameos_version: esp32SceneStoreSlotsVersion, hardware: { platform: "esp32-s3" } };
  // What a set holds on that firmware's store: fewer than on the newest.
  const heldMost = esp32SceneStoreScenesFor(esp32.frameos_version);
  type Scene = { id: string; name: string; nodes: never[]; pad?: string; v?: number };
  const scene = (id: string, kb: number, v?: number): Scene => ({
    id,
    name: id,
    nodes: [],
    pad: "x".repeat(kb * 1024),
    ...(v === undefined ? {} : { v }),
  });
  const bytesOf = (message: Record<string, unknown>) => Buffer.byteLength(JSON.stringify(message), "utf8");
  const isSceneMessage = (msg: Record<string, unknown>) => msg.type === "set_scenes" || msg.type === "scenes_patch";

  // The firmware's side of a scene message (embedded/esp32/main/fos_cloud.c):
  // a message over the cap is refused, a patch is taken only against the
  // checksum last applied (one whose own checksum is held is acked and
  // changes nothing), `order` names scenes held or put, at most `heldMost`. Taken,
  // it is acked, and `scene_ack`ed once live: only then does the checksum the
  // next patch must name move.
  class Board {
    scenes: Scene[] = [];
    applied = "";
    sizes: number[] = [];
    constructor(readonly device: TestSocket) {}

    async take(label: string, answer: { live?: boolean; refuse?: string; silent?: boolean } = {}) {
      const message = await this.device.next(isSceneMessage, label);
      this.sizes.push(bytesOf(message));
      if (answer.silent) {
        return message;
      }
      const refused = answer.refuse ?? this.refusal(message);
      if (refused) {
        this.device.send({ error: refused, id: message.id, ok: false, type: "ack" });
        return message;
      }
      this.device.send({ id: message.id, ok: true, type: "ack" });
      // A patch whose checksum the board holds is one it applied already.
      if (answer.live === false || (message.type === "scenes_patch" && message.checksum === this.applied)) {
        return message;
      }
      this.apply(message);
      this.device.send({ checksum: this.applied, type: "scene_ack" });
      return message;
    }

    refusal(message: Record<string, unknown>): string | undefined {
      if (bytesOf(message) > esp32MaxMessageBytes) {
        return "message_too_large";
      }
      if (message.type === "set_scenes") {
        return (message.scenes as Scene[]).length > heldMost ? "scene_store_failed" : undefined;
      }
      if (message.checksum === this.applied) {
        return undefined;
      }
      if (message.base_checksum !== this.applied) {
        return "base_mismatch";
      }
      const put = message.put as Scene[];
      const order = message.order as string[];
      const known = new Set([...this.scenes, ...put].map((entry) => entry.id));
      if (order.length === 0 || !order.every((id) => known.has(id))) {
        return "patch_refused";
      }
      return order.length > heldMost ? "no_room" : undefined;
    }

    apply(message: Record<string, unknown>) {
      if (message.type === "set_scenes") {
        this.scenes = message.scenes as Scene[];
      } else {
        const put = message.put as Scene[];
        this.scenes = (message.order as string[]).map(
          (id) => put.find((entry) => entry.id === id) ?? (this.scenes.find((entry) => entry.id === id) as Scene),
        );
      }
      this.applied = String(message.checksum);
    }
  }

  async function commandRow(id: string | undefined) {
    const [row] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(id)));
    return row;
  }

  async function frameRow(frameId: string) {
    const [row] = await db.select().from(frames).where(eq(frames.id, frameId));
    return row;
  }

  // A row the hub fails, then its deploy progress: two writes
  // (failUnsentCommand, moveDeployProgress), so a read made the moment the
  // row shows failed can still find the bar running. Waits for the bar
  // itself, and says what it last was if it never gets there.
  async function progressFailed(frameId: string, commandId: string | undefined, error: string) {
    let last: unknown;
    await waitFor(async () => {
      last = (await frameRow(frameId))?.deployProgress;
      const record = last as { error?: unknown; id?: unknown; status?: unknown } | null | undefined;
      return record?.status === "error" && record.error === error && (!commandId || record.id === commandId)
        ? true
        : undefined;
    }, `the deploy progress failed with ${error}`).catch((cause: unknown) => {
      throw new Error(`${String(cause)}; it was ${JSON.stringify(last)}`);
    });
  }

  async function settled(frameId: string, commandId: string | undefined, checksum: string) {
    await waitFor(async () => ((await commandRow(commandId))?.status === "acked" ? true : undefined), "the row acked");
    await waitFor(
      async () => ((await frameRow(frameId))?.scenesChecksum === checksum ? true : undefined),
      `the frame holds ${checksum}`,
    );
  }

  // A board holding set-1 (two small scenes, `a` on the panel), all known to the hub.
  async function boardWithSetOne(port?: number) {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, port);
    await handshake(device, privateKey, { ...esp32, states: { active_scene: "a" } });
    const board = new Board(device);
    const first = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scenes: [scene("a", 1), scene("b", 1)] },
      type: "set_scenes",
    });
    const whole = await board.take("the first push, whole");
    expect(whole.type).toBe("set_scenes");
    await settled(frame.id, first?.id, "set-1");
    return { board, device, frame, privateKey, token };
  }

  // 900 KB of scenes beside set-1's: `a` changed, `b` kept, five new.
  const big = [scene("a", 150, 2), scene("b", 1), ...["n1", "n2", "n3", "n4", "n5"].map((id) => scene(id, 150))];

  it("sends a set over the board's cap as patches, and acks the row once, at the last", async () => {
    const { board, device, frame } = await boardWithSetOne();
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scene_id: "n1", scenes: big, state: { city: "Brussels" } },
      type: "set_scenes",
    });

    const parts: Record<string, unknown>[] = [];
    for (;;) {
      const message = await board.take(`part ${parts.length + 1}`, { silent: true });
      parts.push(message);
      // Until the last part is answered the row is not: it waits, and so does its bar.
      const row = await commandRow(push?.id);
      expect(row?.status).not.toBe("acked");
      expect(row?.ackedAt).toBeNull();
      expect((await frameRow(frame.id))?.deployProgress).toMatchObject({ id: push?.id, status: "running" });
      if (message.id === push?.id) {
        break;
      }
      expect((row?.payload as Record<string, unknown>).part).toMatchObject({ checksum: message.checksum });
      expect(board.refusal(message)).toBeUndefined();
      device.send({ id: message.id, ok: true, type: "ack" });
      board.apply(message);
      device.send({ checksum: board.applied, type: "scene_ack" });
    }
    expect(parts.length).toBeGreaterThan(2);
    for (const size of board.sizes) {
      expect(size).toBeLessThanOrEqual(esp32MaxMessageBytes);
    }
    // Each part against the checksum the one before left; the row's own
    // id, checksum, scene to show and values with the last alone.
    expect(parts[0]?.base_checksum).toBe("set-1");
    parts.forEach((message, index) => {
      expect(message.type).toBe("scenes_patch");
      if (index > 0) {
        expect(message.base_checksum).toBe(parts[index - 1]?.checksum);
      }
      if (index < parts.length - 1) {
        expect(message.id).not.toBe(push?.id);
        expect(message.checksum).not.toBe("set-2");
        expect(message.scene_id).toBeUndefined();
        expect(message.state).toBeUndefined();
        // The scene on the panel changes with the last part.
        expect((message.put as Scene[]).map((entry) => entry.id)).not.toContain("a");
      }
      // The scene the frame holds as it is pushed is never sent.
      expect((message.put as Scene[]).map((entry) => entry.id)).not.toContain("b");
      expect(message.part).toBeUndefined();
      expect(message.scene_hashes).toBeUndefined();
    });
    const last = parts.at(-1) as Record<string, unknown>;
    expect(last).toMatchObject({ checksum: "set-2", scene_id: "n1", state: { city: "Brussels" } });
    expect(last.order).toEqual(big.map((entry) => entry.id));

    expect(board.refusal(last)).toBeUndefined();
    device.send({ id: last.id, ok: true, type: "ack" });
    board.apply(last);
    device.send({ checksum: "set-2", type: "scene_ack" });
    await settled(frame.id, push?.id, "set-2");
    expect(board.scenes).toEqual(big);
    const done = await commandRow(push?.id);
    const kept = done?.payload as Record<string, unknown>;
    expect(kept.part).toBeUndefined();
    expect(kept.scenes).toBeUndefined();
    expect(Object.keys(kept.scene_hashes as object).sort()).toEqual(big.map((entry) => entry.id).sort());
    // It named a scene to show: the bar waits for that render.
    await waitFor(
      async () =>
        ((await frameRow(frame.id))?.deployProgress as Record<string, unknown> | null)?.stage === "rendering"
          ? true
          : undefined,
      "the bar at the first render",
    );

    // The set is the base of the next push, as any acked set is.
    const edit = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-3", scenes: [...big.slice(0, -1), scene("n5", 1, 2)] },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === edit?.id, "the next push, one patch");
    expect(patch).toMatchObject({ base_checksum: "set-2", type: "scenes_patch" });
    expect((patch.put as Scene[]).map((entry) => entry.id)).toEqual(["n5"]);
    device.ws.close();
  });

  it("starts with a set_scenes of the scenes that fit when it does not know what the frame holds", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    // Showing n3, holding scenes the hub never sent.
    await handshake(device, privateKey, { ...esp32, scenes_checksum: "local", states: { active_scene: "n3" } });
    const board = new Board(device);
    const scenes = ["n1", "n2", "n3", "n4", "n5", "n6"].map((id) => scene(id, 150));
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scenes },
      type: "set_scenes",
    });

    const first = await board.take("the scenes that fit");
    expect(first.type).toBe("set_scenes");
    expect(first.id).not.toBe(push?.id);
    expect(first.checksum).not.toBe("set-1");
    const firstIds = (first.scenes as Scene[]).map((entry) => entry.id);
    expect(firstIds).toContain("n3");
    expect(firstIds.length).toBeLessThan(scenes.length);
    const parts = [first];
    while (parts.at(-1)?.id !== push?.id) {
      const message = await board.take(`part ${parts.length + 1}`);
      expect(message).toMatchObject({ base_checksum: parts.at(-1)?.checksum, type: "scenes_patch" });
      parts.push(message);
    }
    expect(parts.length).toBeGreaterThan(2);
    for (const size of board.sizes) {
      expect(size).toBeLessThanOrEqual(esp32MaxMessageBytes);
    }
    await settled(frame.id, push?.id, "set-1");
    expect(board.scenes).toEqual(scenes);
    // The last part left the scene on the panel as it was: nothing renders
    // for it, so the frame holding the set is the end of the bar.
    await waitFor(
      async () =>
        ((await frameRow(frame.id))?.deployProgress as Record<string, unknown> | null)?.status === "done"
          ? true
          : undefined,
      "the bar done",
    );
    device.ws.close();
  });

  it("goes on from the part the frame holds after a reconnect", async () => {
    const { board, device, frame, privateKey, token } = await boardWithSetOne();
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: big },
      type: "set_scenes",
    });
    const one = await board.take("part 1");
    // Part 2 goes out and the socket dies: the frame never took it.
    const two = await board.take("part 2", { silent: true });
    expect(two.base_checksum).toBe(one.checksum);
    device.ws.terminate();
    await waitFor(async () => ((await frameRow(frame.id))?.connected === false ? true : undefined), "disconnected");

    const again = await openDevice(token);
    const back = new Board(again);
    back.scenes = board.scenes;
    back.applied = board.applied;
    await handshake(again, privateKey, { ...esp32, scenes_checksum: back.applied, states: { active_scene: "a" } });
    // The same part again, not the set from its start.
    const twoAgain = await back.take("part 2 again", { silent: true });
    expect(twoAgain).toMatchObject({ base_checksum: one.checksum, checksum: two.checksum, type: "scenes_patch" });
    expect(twoAgain.put).toEqual(two.put);
    expect(twoAgain.id).not.toBe(two.id);
    // This time it is stored, and the socket dies before the frame says so.
    back.apply(twoAgain);
    again.ws.terminate();
    await waitFor(async () => ((await frameRow(frame.id))?.connected === false ? true : undefined), "disconnected");

    const third = await openDevice(token);
    const last = new Board(third);
    last.scenes = back.scenes;
    last.applied = back.applied;
    await handshake(third, privateKey, { ...esp32, scenes_checksum: last.applied, states: { active_scene: "a" } });
    // The hello carried the part's checksum: the next part is against it.
    let message = await last.take("part 3");
    expect(message.base_checksum).toBe(two.checksum);
    while (message.id !== push?.id) {
      message = await last.take("the next part");
    }
    await settled(frame.id, push?.id, "set-2");
    expect(last.scenes).toEqual(big);
    third.ws.close();
  });

  it("starts a refused part again from nothing, once, then fails the row with the frame's reason", async () => {
    const { board, device, frame } = await boardWithSetOne();
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: big },
      type: "set_scenes",
    });
    await board.take("part 1");
    // No room beside the set it holds: the row again, without a base.
    await board.take("part 2", { refuse: "no_room" });
    const scratch = await board.take("the scenes that fit");
    expect(scratch.type).toBe("set_scenes");
    expect(scratch.id).not.toBe(push?.id);
    // The scene on the panel is among them.
    expect((scratch.scenes as Scene[]).map((entry) => entry.id)).toContain("a");
    const row = await commandRow(push?.id);
    expect((row?.payload as Record<string, unknown>).no_patch).toBe(true);
    const next = await board.take("the patch after it", { refuse: "no_room" });
    expect(next).toMatchObject({ base_checksum: scratch.checksum, type: "scenes_patch" });

    const failed = await waitFor(async () => {
      const current = await commandRow(push?.id);
      return current?.status === "failed" ? current : undefined;
    }, "the row failed");
    expect(failed.error).toBe("no_room");
    expect((failed.payload as Record<string, unknown>).part).toBeUndefined();
    expect((failed.payload as Record<string, unknown>).scenes).toBeUndefined();
    // The frame holds a smaller set, each scene whole, under that part's
    // checksum: out of sync with the push, which is the truth.
    const frameNow = await frameRow(frame.id);
    expect(frameNow?.scenesChecksum).toBe(scratch.checksum);
    await progressFailed(frame.id, push?.id, "no_room");
    expect(board.scenes).toEqual(scratch.scenes);
    expect(board.scenes.every((entry) => big.some((wanted) => wanted.id === entry.id))).toBe(true);

    // The next push does not know that set: it starts from the scenes that
    // fit. (And nothing more went out for the failed row: this is the next
    // scene message the board sees.)
    const retry = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-3", scenes: big },
      type: "set_scenes",
    });
    let message = await board.take("the next push");
    expect(message.type).toBe("set_scenes");
    while (message.id !== retry?.id) {
      message = await board.take("the next part");
    }
    await settled(frame.id, retry?.id, "set-3");
    expect(board.scenes).toEqual(big);
    device.ws.close();
  });

  it("sends the next part when the frame reports one live before the drain is done with it", async () => {
    // The drain writes a command `sent` after the socket write. A quick
    // frame's scene_ack is handled first: written `sent` after it, the row
    // would wait out the three minutes of a redelivery. A part is written
    // `sent` before it goes, and the drain leaves it as the scene_ack put it.
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    const extra = await startExtraHub({
      beforeMarkSent: async (_id, messageType) => {
        if (messageType !== "scenes_patch" || held) return;
        held = true;
        await gate;
      },
    });
    const { board, device, frame } = await boardWithSetOne(extra.port);
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: big },
      type: "set_scenes",
    });
    const one = await board.take("part 1");
    await waitFor(
      async () => ((await frameRow(frame.id))?.scenesChecksum === one.checksum ? true : undefined),
      "the part reported live",
    );
    // The scene_ack put the row back for its next part while the drain's
    // pass was still on this one.
    await waitFor(
      async () => ((await commandRow(push?.id))?.status === "pending" ? true : undefined),
      "the row due again",
    );
    release();
    let message = await board.take("part 2");
    expect(message.base_checksum).toBe(one.checksum);
    while (message.id !== push?.id) {
      message = await board.take("the next part");
    }
    await settled(frame.id, push?.id, "set-2");
    expect(board.scenes).toEqual(big);
    device.ws.close();
  });

  it("goes on when a state names the part's checksum and its scene_ack never came", async () => {
    // The firmware acks a patch it holds already without a scene_ack, and a
    // scene_ack over the frame's rate is dropped; its `state` names the set too.
    const { board, device, frame } = await boardWithSetOne();
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: big },
      type: "set_scenes",
    });
    const one = await board.take("part 1", { live: false });
    board.apply(one);
    device.send({ active_scene: "a", id: randomUUID(), scenes_checksum: board.applied, states: {}, type: "state" });
    let message = await board.take("part 2");
    expect(message.base_checksum).toBe(one.checksum);
    while (message.id !== push?.id) {
      message = await board.take("the next part");
    }
    await settled(frame.id, push?.id, "set-2");
    expect(board.scenes).toEqual(big);
    device.ws.close();
  });

  it("fails the row when the frame takes a part and never reports it live", async () => {
    const { board, device, frame } = await boardWithSetOne();
    const push = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: big },
      type: "set_scenes",
    });
    // Acked, never scene_acked: the row is due again, and the same part goes.
    const ids = new Set<unknown>();
    for (let attempt = 1; attempt <= maxScenesPartAccepts; attempt += 1) {
      const part = await board.take(`part 1, time ${attempt}`, { live: false });
      expect(part).toMatchObject({ base_checksum: "set-1", type: "scenes_patch" });
      ids.add(part.id);
      await waitFor(async () => {
        const row = await commandRow(push?.id);
        const kept = (row?.payload as Record<string, unknown>).part as Record<string, unknown> | undefined;
        return row?.status === "sent" && kept?.accepted === attempt ? true : undefined;
      }, `taken ${attempt} times`);
      // Three minutes on (commandRedeliverAfterMs), the sweep finds it due.
      await db
        .update(frameCommands)
        .set({ sentAt: new Date(Date.now() - 3_600_000) })
        .where(eq(frameCommands.id, String(push?.id)));
      await hub.sweep();
    }
    expect(ids.size).toBe(maxScenesPartAccepts);
    const failed = await waitFor(async () => {
      const row = await commandRow(push?.id);
      return row?.status === "failed" ? row : undefined;
    }, "the row failed");
    expect(failed.error).toBe("scenes_not_applied");
    await progressFailed(frame.id, undefined, "scenes_not_applied");
    await expect(device.next(isSceneMessage, "another part", 300)).rejects.toThrow();
    device.ws.close();
  });

  it("fails a set the board can never be sent, before a byte goes out", async () => {
    expect(heldMost).toBeLessThan(esp32SceneStoreScenes);
    const { device, frame } = await boardWithSetOne();
    for (const [scenes, error] of [
      // More scenes than this board's set holds: fewer than the newest
      // firmware's, which the hub must not send it.
      [Array.from({ length: heldMost + 1 }, (_, i) => scene(`s-${i}`, 5)), "too_many_scenes"],
      // One scene no message holds.
      [[scene("a", 1), scene("huge", 520)], "payload_too_large"],
    ] as const) {
      const push = await enqueueFrameCommand(db, {
        frameId: frame.id,
        payload: { checksum: `set-${error}`, scenes },
        type: "set_scenes",
      });
      const failed = await waitFor(async () => {
        const row = await commandRow(push?.id);
        return row?.status === "failed" ? row : undefined;
      }, `the row failed: ${error}`);
      expect(failed.error).toBe(error);
      await progressFailed(frame.id, push?.id, error);
    }
    await expect(device.next(isSceneMessage, "a scene message", 300)).rejects.toThrow();
    expect((await frameRow(frame.id))?.scenesChecksum).toBe("set-1");
    device.ws.close();
  });

  it("leaves a Linux frame and firmware before the bigger store on one message", async () => {
    for (const hello of [
      { frameos_version: esp32SceneStoreSlotsVersion, hardware: { platform: "pi-zero2w" } },
      // Its store holds 512 KB: the set would not fit however it came.
      { frameos_version: "2026.11.11", hardware: { platform: "esp32-s3" } },
    ]) {
      const { frame, privateKey, token } = await createFrameFixture();
      const device = await openDevice(token);
      await handshake(device, privateKey, hello);
      const push = await enqueueFrameCommand(db, {
        frameId: frame.id,
        payload: { checksum: "set-1", scenes: big },
        type: "set_scenes",
      });
      const message = await device.next(isSceneMessage, "the push");
      expect(message).toMatchObject({ checksum: "set-1", id: push?.id, type: "set_scenes" });
      expect(message.scenes).toEqual(big);
      expect(bytesOf(message)).toBeGreaterThan(esp32MaxMessageBytes);
      device.ws.close();
    }
  });
});

describe("command redelivery", () => {
  it("redelivers a command whose socket died before the ack", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const first = await openDevice(token);
    await handshake(first, privateKey);

    const command = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { scenes: [] },
      type: "set_scenes",
    });
    await first.next(
      (msg) => msg.id === command?.id,
      "command on the first socket",
    );
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(command?.id)));
      return row?.status === "sent" ? row : undefined;
    }, "command marked sent");

    // Kill the TCP connection without a close frame and without acking: the
    // command is now in "sent" with nobody to ack it.
    first.ws.terminate();
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row && !row.connected ? row : undefined;
    }, "frame marked disconnected");

    const second = await openDevice(token);
    const ready = await handshake(second, privateKey);
    // The requeued command is counted in `ready` and delivered again.
    expect(ready.pending_commands).toBe(1);
    const redelivered = await second.next(
      (msg) => msg.id === command?.id,
      "redelivered command",
    );
    expect(redelivered.type).toBe("set_scenes");

    // Acking on the new socket settles it for good.
    second.send({ id: command?.id, ok: true, type: "ack" });
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(command?.id)));
      return row?.status === "acked" ? row : undefined;
    }, "redelivered command acked");
    second.ws.close();
  });

  it.each(["reboot", "notify_update_available", "scene_event"])(
    "does not redeliver a %s after the socket it was sent on died",
    async (type) => {
      // scene_event for its own reason: a button press or a `nextPage`
      // delivered twice is two presses.
      // The disconnect is the command's expected effect: redelivering a reboot on
      // the reconnect rebooted a frame in a loop until the command's TTL ran out,
      // and redelivering an update nudge spent a second release check on a frame
      // that had just finished upgrading.
      const { frame, privateKey, token } = await createFrameFixture();
      const first = await openDevice(token);
      await handshake(first, privateKey);

      const command = await enqueueFrameCommand(db, {
        frameId: frame.id,
        payload: {},
        type,
      });
      await first.next(
        (msg) => msg.id === command?.id,
        `${type} on the first socket`,
      );
      await waitFor(async () => {
        const [row] = await db
          .select()
          .from(frameCommands)
          .where(eq(frameCommands.id, String(command?.id)));
        return row?.status === "sent" ? row : undefined;
      }, `${type} marked sent`);

      first.ws.terminate();
      await waitFor(async () => {
        const [row] = await db
          .select()
          .from(frames)
          .where(eq(frames.id, frame.id));
        return row && !row.connected ? row : undefined;
      }, "frame marked disconnected");

      const second = await openDevice(token);
      const ready = await handshake(second, privateKey);
      expect(ready.pending_commands).toBe(0);
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(command?.id)));
      expect(row?.status).toBe("expired");
      expect(row?.error).toBe("delivered_once");
      second.ws.close();
    },
  );

  it("does not redeliver a sent command superseded by a newer one", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const first = await openDevice(token);
    await handshake(first, privateKey);

    const stale = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "old" },
      type: "set_scenes",
    });
    await first.next((msg) => msg.id === stale?.id, "stale command");
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(stale?.id)));
      return row?.status === "sent" ? row : undefined;
    }, "stale command marked sent");
    first.ws.terminate();

    // A newer set_scenes is queued while the frame is offline. supersede in
    // auth-web only rewrites "pending" rows, so the hub must not resurrect the
    // older one on reconnect.
    const fresh = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "new" },
      type: "set_scenes",
    });

    const second = await openDevice(token);
    await handshake(second, privateKey);
    const delivered = await second.next(
      (msg) => msg.type === "set_scenes",
      "newest set_scenes",
    );
    expect(delivered.id).toBe(fresh?.id);
    expect(delivered.checksum).toBe("new");
    const [staleRow] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, String(stale?.id)));
    expect(staleRow?.status).toBe("expired");
    expect(staleRow?.error).toBe("superseded");
    second.ws.close();
  });

  it("re-pushes the assigned scenes when a hello reports an empty scene store", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id);

    // An empty checksum is the device saying "I hold no scene store at all"
    // (a wiped /state): the one mismatch the hub resolves by itself, before
    // the drain, so the push rides this very connection.
    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, { scenes_checksum: "" });
    expect(ready.pending_commands).toBe(1);
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes push");
    expect(Array.isArray(push.scenes)).toBe(true);
    expect((push.scenes as unknown[]).length).toBe(1);
    expect(push.scene_id).toBeUndefined();
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.assignedChecksum).toBe(push.checksum);
    const audit = await waitFor(async () => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.target}->>'frameId' = ${frame.id}`);
      return rows.find((row) => row.eventType === "frame.scenes_resynced");
    }, "audit row frame.scenes_resynced");
    expect(audit.metadata).toMatchObject({ checksum: push.checksum, reason: "empty_store" });
    device.ws.close();
  });

  // docs/cloud-frames.md "While managed": an ESP32 with a self-hosted backend
  // set on it refuses every content verb `backend_managed` and says so in
  // hardware.backend.
  const benchBackend = "http://10.4.0.47:8991";

  it("queues nothing for a frame a self-hosted backend holds, empty store or not", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id);

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      hardware: { backend: benchBackend, platform: "esp32-s3" },
      scenes_checksum: "",
    });
    expect(ready.pending_commands).toBe(0);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(frameOwningBackend(row?.hardware)).toBe(benchBackend);
    const audit = await waitFor(async () => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.target}->>'frameId' = ${frame.id}`);
      return rows.find((entry) => entry.eventType === "frame.backend_attached");
    }, "audit row frame.backend_attached");
    expect(audit.metadata).toMatchObject({ backend: benchBackend });
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.id));
    const contentTypes = new Set(["set_scenes", "set_schedule", "set_settings"]);
    expect(commands.filter((command) => contentTypes.has(command.type)).map((command) => command.type)).toEqual([]);
    device.ws.close();
  });

  it("sends back the settings, schedule and scenes once the backend is gone", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const scene = await createAssignedStoreScene(account.id, frame.id);
    await db
      .update(frames)
      .set({
        hardware: { backend: benchBackend, platform: "esp32-s3" },
        name: "E1002",
        schedule: {
          events: [{ event: "setCurrentScene", hour: 7, id: "morning", minute: 0, payload: { sceneId: scene.id }, weekday: 0 }],
        },
        settings: { interval: 600, rotate: 90 },
      })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      frameos_version: "2026.10.22",
      hardware: { platform: "esp32-s3" },
      scenes_checksum: "local",
    });
    expect(ready.pending_commands).toBe(3);
    const settings = await device.next((msg) => msg.type === "set_settings", "set_settings");
    // The row's `interval` (from before frames lost theirs) is not sent: a
    // device would refuse the whole push on it.
    expect(settings.settings).toEqual({ name: "E1002", rotate: 90 });
    const schedule = await device.next((msg) => msg.type === "set_schedule", "set_schedule");
    const [event] = (schedule.schedule as { events: Array<{ payload: { sceneId: string } }> }).events;
    // The device's own id for the scene, not the store's.
    expect(event?.payload.sceneId).toBe("resync-runtime");
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes");
    expect((push.scenes as unknown[]).length).toBe(1);
    const audit = await waitFor(async () => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.target}->>'frameId' = ${frame.id}`);
      return rows.find((entry) => entry.eventType === "frame.backend_released");
    }, "audit row frame.backend_released");
    expect(audit.metadata).toMatchObject({
      backend: benchBackend,
      checksum: push.checksum,
      schedule: true,
      settings: true,
    });
    device.ws.close();
  });

  // docs/retired-apps.md: a store version saved before the Nim Immich app
  // was retired names `data/immich`. Firmware older than 2026.10.11 is sent
  // that keyword; once the device reports a firmware that runs the
  // JavaScript replacement, the hub pushes the same assignments again in the
  // new form, before `ready`, on the scene the device is showing.
  const immichScenes = [
    {
      edges: [],
      id: "photos",
      name: "Photos",
      nodes: [{ data: { config: { mode: "favorites" }, keyword: "data/immich" }, id: "n1", type: "app" }],
    },
  ];

  it("re-pushes a retired Nim app in its JavaScript form when the firmware moves past it", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id, immichScenes);
    await db
      .update(frames)
      .set({ frameosVersion: "2026.10.10" })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      frameos_version: "2026.10.11",
      states: { active_scene: "photos" },
    });
    expect(ready.pending_commands).toBe(1);
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes push");
    const [pushed] = push.scenes as Array<{
      apps?: Record<string, { origin?: string }>;
      nodes: Array<{ data: { config: unknown; keyword: string } }>;
    }>;
    expect(pushed?.nodes[0]?.data).toEqual({ config: { mode: "favorites" }, keyword: "immich" });
    expect(pushed?.apps?.immich?.origin).toBe("repo/apps/image/immich");
    expect(push.scene_id).toBe("photos");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.assignedChecksum).toBe(push.checksum);
    const audit = await waitFor(async () => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.target}->>'frameId' = ${frame.id}`);
      return rows.find((r) => r.eventType === "frame.scenes_resynced");
    }, "audit row frame.scenes_resynced");
    expect(audit.metadata).toMatchObject({ checksum: push.checksum, reason: "firmware_changed" });
    device.ws.close();
  });

  // From 2026.10.16 a frame gives a JavaScript app exactly its config.json
  // `permissions` and an app with none nothing. A store version published
  // before the lists has none, so the push gains them (scene-origin.ts) for
  // that firmware and the update across it re-pushes, like a retired app.
  it("re-pushes apps with their permissions when the firmware starts reading them", async () => {
    const readerScenes = [
      {
        apps: {
          reader: {
            sources: {
              "app.ts": "export function get() { return frameos.readAsset('notes.txt') }",
              "config.json": '{\n  "name": "Reader"\n}\n',
            },
          },
        },
        edges: [],
        id: "notes",
        name: "Notes",
        nodes: [{ data: { keyword: "reader" }, id: "n1", type: "app" }],
      },
    ];
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id, readerScenes);
    await db
      .update(frames)
      .set({ frameosVersion: "2026.10.15" })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      frameos_version: "2026.10.16",
      states: { active_scene: "notes" },
    });
    expect(ready.pending_commands).toBe(1);
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes push");
    const [pushed] = push.scenes as Array<{ apps: Record<string, { sources: Record<string, string> }> }>;
    expect(JSON.parse(pushed?.apps.reader?.sources["config.json"] ?? "{}")).toEqual({
      name: "Reader",
      permissions: ["assets"],
    });
    expect(push.scene_id).toBe("notes");
    device.ws.close();
  });

  // From 2026.12.8 a scene is held to the service keys its own install was
  // granted: the update across it brings the lists to the frame.
  it("re-pushes a frame's scenes with the keys each was granted when the firmware starts holding them to it", async () => {
    const asks = (id: string) => [
      {
        apps: { main: { sources: { "app.ts": "export function get() {}", "config.json": '{"permissions":[],"settings":["openAI"]}' } } },
        edges: [],
        id,
        name: id,
        nodes: [{ data: { keyword: "main" }, id: "n1", type: "app" }],
      },
    ];
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id, asks("refused"));
    await db
      .update(frameSceneAssignments)
      .set({ declaredSettingsGroups: ["openAI"], grantedSettingsGroups: [] })
      .where(eq(frameSceneAssignments.frameId, frame.id));
    await db.update(frames).set({ frameosVersion: "2026.12.7" }).where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    await handshake(device, privateKey, { frameos_version: "2026.12.8", states: { active_scene: "refused" } });
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes push");
    const [pushed] = push.scenes as Array<{ origin: { settings?: string[] } }>;
    expect(pushed?.origin.settings).toEqual([]);
    device.ws.close();
  });

  // From 2026.11.15 `frameos.storeAction` is for an app whose list asks for
  // "store". A Scene store published without a list gets one from the push,
  // and that list names "store" for a firmware that asks for it only: so the
  // update across it re-pushes, and the store on the frame keeps installing.
  it("re-pushes an app that calls the store with its permission when the firmware starts asking for it", async () => {
    const storeScenes = [
      {
        apps: {
          shop: {
            sources: {
              "app.tsx": "export function get() { frameos.storeAction('install', { store: 'x' }); return <div /> }",
              "config.json": '{\n  "name": "Shop"\n}\n',
            },
          },
        },
        edges: [],
        id: "shop",
        name: "Shop",
        nodes: [{ data: { keyword: "shop" }, id: "n1", type: "app" }],
      },
    ];
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id, storeScenes);
    await db
      .update(frames)
      .set({ frameosVersion: "2026.11.14" })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      frameos_version: "2026.11.15",
      states: { active_scene: "shop" },
    });
    expect(ready.pending_commands).toBe(1);
    const push = await device.next((msg) => msg.type === "set_scenes", "set_scenes push");
    const [pushed] = push.scenes as Array<{ apps: Record<string, { sources: Record<string, string> }> }>;
    expect(JSON.parse(pushed?.apps.shop?.sources["config.json"] ?? "{}")).toEqual({
      name: "Shop",
      permissions: ["store"],
    });
    expect(push.scene_id).toBe("shop");
    device.ws.close();
  });

  it("leaves a firmware update that crosses no retired app to the owner", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id, immichScenes);
    await db
      .update(frames)
      .set({ frameosVersion: "2026.10.11" })
      .where(eq(frames.id, frame.id));

    // The assigned checksum ("sum-assigned") does not match a fresh build
    // either, but nothing about the retired app changed: no push.
    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, { frameos_version: "2026.10.12" });
    expect(ready.pending_commands).toBe(0);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.assignedChecksum).toBe("sum-assigned");
    device.ws.close();
  });

  it("asks a frame that arrives with scenes of its own for them, and keeps the answer", async () => {
    const { frame, privateKey, token } = await createFrameFixture();

    // A frame that ran standalone before it joined: no cloud checksum, and a
    // hello that says it holds scenes. The cloud has assigned it nothing, so
    // the hub asks before the drain and the question rides this connection.
    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, { scene_count: 2, scenes_checksum: "" });
    expect(ready.pending_commands).toBe(1);
    const ask = await device.next((msg) => msg.type === "scenes_get", "scenes_get");
    device.send({ id: ask.id, ok: true, type: "ack" });
    const document = JSON.stringify({
      active_scene: "clock",
      scenes: [
        { id: "clock", name: "Clock", nodes: [], edges: [] },
        { id: "photos", name: "Photos", nodes: [], edges: [] },
        { id: "legacy", name: "Legacy", settings: { execution: "compiled" } },
        { name: "no id" },
      ],
      skipped_compiled: 1,
    });
    // Two chunks, to prove the reply is reassembled like any asset stream.
    const half = Math.floor(document.length / 2);
    device.send({
      content_type: "application/json",
      data: Buffer.from(document.slice(0, half)).toString("base64"),
      done: false,
      id: ask.id,
      seq: 0,
      type: "asset_chunk",
    });
    device.send({
      data: Buffer.from(document.slice(half)).toString("base64"),
      done: true,
      id: ask.id,
      seq: 1,
      type: "asset_chunk",
    });

    const row = await waitFor(async () => {
      const [stored] = await db
        .select()
        .from(frameDeviceScenes)
        .where(eq(frameDeviceScenes.frameId, frame.id));
      return stored;
    }, "frame_device_scenes row");
    expect(row.status).toBe("ready");
    expect(row.sceneCount).toBe(2);
    expect(row.scenes).toEqual([
      { id: "clock", name: "Clock" },
      { id: "photos", name: "Photos" },
    ]);
    // The device's own count plus the compiled scene it sent anyway.
    expect(row.skippedCompiled).toBe(2);
    expect(row.activeScene).toBe("clock");
    // Never the asset cache: that is served from the app origin.
    const cached = await db
      .select()
      .from(frameAssetFiles)
      .where(eq(frameAssetFiles.frameId, frame.id));
    expect(cached).toHaveLength(0);
    device.ws.close();
    await device.closed;

    // Still undecided: the next connection asks again (a fresh snapshot)…
    const again = await openDevice(token);
    const readyAgain = await handshake(again, privateKey, { scene_count: 2, scenes_checksum: "" });
    expect(readyAgain.pending_commands).toBe(1);
    again.ws.close();
    await again.closed;

    // …and a verdict ends it.
    await db
      .update(frameDeviceScenes)
      .set({ payload: null, status: "dismissed" })
      .where(eq(frameDeviceScenes.frameId, frame.id));
    const decided = await openDevice(token);
    const readyDecided = await handshake(decided, privateKey, { scene_count: 2, scenes_checksum: "" });
    expect(readyDecided.pending_commands).toBe(0);
    decided.ws.close();
  });

  it("does not ask a frame the cloud already assigned scenes to, or one that reports none", async () => {
    const assigned = await createFrameFixture();
    await createAssignedStoreScene(assigned.account.id, assigned.frame.id);
    const device = await openDevice(assigned.token);
    // A non-empty checksum: no empty-store resync, so any pending command
    // here could only be the question.
    const ready = await handshake(device, assigned.privateKey, { scene_count: 3 });
    expect(ready.pending_commands).toBe(0);
    device.ws.close();

    // Firmware from before the verb (and the ESP32 profile) sends no count.
    const silent = await createFrameFixture();
    const old = await openDevice(silent.token);
    const readyOld = await handshake(old, silent.privateKey, { scenes_checksum: "" });
    expect(readyOld.pending_commands).toBe(0);
    const asked = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.type, "scenes_get"));
    expect(asked).toHaveLength(0);
    old.ws.close();
  });

  it("leaves any other checksum mismatch to the owner", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    await createAssignedStoreScene(account.id, frame.id);

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, { scenes_checksum: "sum-preview" });
    expect(ready.pending_commands).toBe(0);
    const pushes = await db
      .select()
      .from(frameCommands)
      .where(and(eq(frameCommands.frameId, frame.id), eq(frameCommands.type, "set_scenes")));
    expect(pushes).toHaveLength(0);
    device.ws.close();
  });

  it("promotes the per-scene ledger only on an ack of the assigned checksum", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const ledger = {
      "store-a": { checksum: "aaa", version: 3 },
      "store-b": { checksum: "bbb", version: 1 },
    };
    await db
      .update(frames)
      .set({ assignedChecksum: "sum-assigned", assignedSceneState: ledger })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    await handshake(device, privateKey);

    // An ack for some other payload (an ad-hoc preview push, a stale set)
    // must not claim the assigned scenes were delivered.
    device.send({ checksum: "sum-preview", id: randomUUID(), type: "scene_ack" });
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row?.scenesChecksum === "sum-preview" ? row : undefined;
    }, "preview checksum stored");
    let [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.deployedSceneState).toBeNull();

    // The matching ack copies the assigned ledger to deployed in the same
    // UPDATE that stores the checksum.
    device.send({ checksum: "sum-assigned", id: randomUUID(), type: "scene_ack" });
    await waitFor(async () => {
      const [updated] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return updated?.scenesChecksum === "sum-assigned" ? updated : undefined;
    }, "assigned checksum stored");
    [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.deployedSceneState).toEqual(ledger);
    device.ws.close();
  });

  it("expires a sent command whose TTL passed instead of redelivering it", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    // Straight into the table as "sent": a five-minute-old reboot the device
    // never acked must not fire on the next connect.
    const [command] = await db
      .insert(frameCommands)
      .values({
        expiresAt: new Date(Date.now() - 1000),
        frameId: frame.id,
        payload: null,
        sentAt: new Date(Date.now() - 60_000),
        status: "sent",
        type: "reboot",
      })
      .returning();

    const device = await openDevice(token);
    const ready = await handshake(device, privateKey);
    expect(ready.pending_commands).toBe(0);
    await expect(
      device.next((msg) => msg.type === "reboot", "unexpected reboot", 500),
    ).rejects.toThrow(/Timed out/);
    const [row] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, String(command?.id)));
    expect(row?.status).toBe("expired");
    device.ws.close();
  });

  it("redelivers on a live socket once the unacked grace period passes", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const extra = await startExtraHub({ commandRedeliverAfterMs: 0 });
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey);

    const command = await enqueueFrameCommand(db, {
      frameId: frame.id,
      type: "render",
      ttlMs: 60_000,
    });
    await device.next((msg) => msg.id === command?.id, "first delivery");
    // The write happens before the row is marked sent, so wait for the mark
    // (and for the clock to move past it — the grace period here is 0).
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(command?.id)));
      return row?.status === "sent" ? row : undefined;
    }, "command marked sent");
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The device stays silent (no ack). One sweep past the grace period
    // requeues and sends it again on the same socket.
    await extra.sweep();
    await device.next(
      (msg) => msg.id === command?.id,
      "second delivery after the sweep",
    );
    device.ws.close();
  });
});

// The frame-level local network access switch: the device reports it as
// hardware.lanAccess (hello and state), and the code the owner types rides
// lan_access_set to the device and is dropped from the row once answered.
describe("What a frame reports of itself", () => {
  it("the settings mirror follows its rotation from hello and its scale from state", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, {
      hardware: { platform: "esp32s3", renderScale: 0, rotate: 90 },
    });
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return (r?.settings as Record<string, unknown> | null)?.rotate === 90 ? r : undefined;
    }, "the rotation from hello");
    // Changed on its screen, live: the `state` that follows says so.
    device.send({
      hardware: { platform: "esp32s3", renderScale: 1.5, rotate: 90 },
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    const row = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return (r?.settings as Record<string, unknown> | null)?.render_scale === 1.5 ? r : undefined;
    }, "the scale from state");
    expect(row.settings).toMatchObject({ render_scale: 1.5, rotate: 90 });
    device.ws.close();
  });

  it("leaves the mirror alone while a settings push is on its way", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    await db.update(frames).set({ settings: { rotate: 180 } }).where(eq(frames.id, frame.id));
    await db.insert(frameCommands).values({
      expiresAt: new Date(Date.now() + 60_000),
      frameId: frame.id,
      payload: { settings: { rotate: 180 } },
      type: "set_settings",
    });
    const device = await openDevice(token);
    await handshake(device, privateKey, { hardware: { platform: "esp32s3", rotate: 0 } });
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return (r?.hardware as Record<string, unknown> | null)?.rotate === 0 ? r : undefined;
    }, "the hello");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect((row?.settings as Record<string, unknown>).rotate).toBe(180);
    device.ws.close();
  });
});

describe("Local network access", () => {
  it("stores the reported switch from hello and from state", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { hardware: { lanAccess: false, platform: "esp32s3" } });
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return (row?.hardware as Record<string, unknown> | null)?.lanAccess === false ? row : undefined;
    }, "lanAccess from hello");
    device.send({
      hardware: { lanAccess: true, platform: "esp32s3" },
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    const row = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return (r?.hardware as Record<string, unknown> | null)?.lanAccess === true ? r : undefined;
    }, "lanAccess from state");
    expect(row.hardware).toEqual({ lanAccess: true, platform: "esp32s3" });
    device.ws.close();
  });

  it("delivers the code and drops it from the row once the device answers", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { hardware: { lanAccess: false, platform: "buildroot" } });

    const refused = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { code: "000000", enabled: true },
      ttlMs: 60_000,
      type: "lan_access_set",
    });
    const first = await device.next((msg) => msg.id === refused?.id, "first lan_access_set");
    expect(first).toMatchObject({ code: "000000", enabled: true, type: "lan_access_set" });
    device.send({ error: "invalid_code", id: first.id, ok: false, type: "ack" });
    const failed = await waitFor(async () => {
      const [r] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(first.id)));
      return r?.status === "failed" ? r : undefined;
    }, "refused lan_access_set");
    expect(failed.error).toBe("invalid_code");
    expect(failed.payload).toEqual({ enabled: true });

    const accepted = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { code: "482913", enabled: true },
      ttlMs: 60_000,
      type: "lan_access_set",
    });
    const second = await device.next((msg) => msg.id === accepted?.id, "second lan_access_set");
    device.send({ id: second.id, lan_access: true, ok: true, type: "ack" });
    const acked = await waitFor(async () => {
      const [r] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(second.id)));
      return r?.status === "acked" ? r : undefined;
    }, "accepted lan_access_set");
    expect(acked.payload).toEqual({ enabled: true });

    // Any other verb's payload is left as it was.
    const other = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { code: "kept", scene_id: "scene-a" },
      ttlMs: 60_000,
      type: "set_current_scene",
    });
    const third = await device.next((msg) => msg.id === other?.id, "set_current_scene");
    device.send({ id: third.id, ok: true, type: "ack" });
    const untouched = await waitFor(async () => {
      const [r] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(third.id)));
      return r?.status === "acked" ? r : undefined;
    }, "set_current_scene acked");
    expect(untouched.payload).toEqual({ code: "kept", scene_id: "scene-a" });
    device.ws.close();
  });
});

// An asset write carries the file inline as base64 (asset_put) or a piece of
// it (asset_put_chunk). The device needs the bytes once; the row that stays
// behind for the queue view keeps where they went, not the bytes.
describe("finished asset writes", () => {
  it("drop the body once the device answers, ok or not", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { hardware: { platform: "esp32s3" } });

    const put = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { data: Buffer.from("hello").toString("base64"), path: "a.txt" },
      ttlMs: 60_000,
      type: "asset_put",
    });
    const putMsg = await device.next((msg) => msg.id === put?.id, "asset_put");
    expect(putMsg).toMatchObject({ data: "aGVsbG8=", path: "a.txt", type: "asset_put" });
    device.send({ id: putMsg.id, ok: true, type: "ack" });
    const acked = await waitFor(async () => {
      const [r] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(putMsg.id)));
      return r?.status === "acked" ? r : undefined;
    }, "asset_put acked");
    expect(acked.payload).toEqual({ path: "a.txt" });

    const chunk = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { data: Buffer.from("world").toString("base64"), offset: 4096, upload_id: "u1" },
      ttlMs: 60_000,
      type: "asset_put_chunk",
    });
    const chunkMsg = await device.next((msg) => msg.id === chunk?.id, "asset_put_chunk");
    device.send({ error: "chunk_gap", id: chunkMsg.id, ok: false, type: "ack" });
    const failed = await waitFor(async () => {
      const [r] = await db.select().from(frameCommands).where(eq(frameCommands.id, String(chunkMsg.id)));
      return r?.status === "failed" ? r : undefined;
    }, "asset_put_chunk refused");
    expect(failed.error).toBe("chunk_gap");
    expect(failed.payload).toEqual({ offset: 4096, upload_id: "u1" });
    device.ws.close();
  });
});

// The hub writes the device side of the per-frame audit trail itself
// (cloud/docs/cloud-frames.md "Account hardening"): account-scoped rows with
// actor.kind = "device" and target.frameId, which auth-web's
// /api/frames/{id}/activity serves and the workspace's Activity panel shows.
describe("device audit trail", () => {
  async function frameAuditRows(frameId: string) {
    const rows = await db
      .select()
      .from(auditEvents)
      .where(sql`${auditEvents.target}->>'frameId' = ${frameId}`)
      .orderBy(auditEvents.createdAt, auditEvents.id);
    return rows;
  }

  async function waitForAuditRow(frameId: string, eventType: string) {
    return waitFor(async () => {
      const rows = await frameAuditRows(frameId);
      return rows.find((row) => row.eventType === eventType);
    }, `audit row ${eventType}`);
  }

  it("records connected (with the version), scenes applied, and a disconnect with its reason", async () => {
    // Debounce off: this test wants every lifecycle row.
    const audited = await startExtraHub({ lifecycleAuditDebounceMs: 0 });
    const { account, frame, privateKey, token } = await createFrameFixture();
    // The frame reported 2026.8.1 last time; this session says 2026.8.31.
    await db
      .update(frames)
      .set({ assignedChecksum: "sum-assigned", frameosVersion: "2026.8.1" })
      .where(eq(frames.id, frame.id));
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken, audited.port);

    const device = await openDevice(token, audited.port);
    await handshake(device, privateKey, { frameos_version: "2026.8.31" });

    const connected = await waitForAuditRow(frame.id, "frame.connected");
    expect(connected.accountId).toBe(account.id);
    expect(connected.actor).toEqual({ frameId: frame.id, kind: "device" });
    expect(connected.metadata).toMatchObject({ frameosVersion: "2026.8.31" });
    const versionChanged = await waitForAuditRow(
      frame.id,
      "frame.firmware_version_changed",
    );
    expect(versionChanged.metadata).toEqual({ from: "2026.8.1", to: "2026.8.31" });

    // The panel learns about the row without polling.
    const live = await browser.next(
      (msg) =>
        msg.event === "frame_activity" &&
        (msg.data as Record<string, unknown>).event_type === "frame.connected",
      "frame_activity broadcast",
    );
    expect((live.data as Record<string, unknown>).frame_id).toBe(frame.id);

    // A preview ack is not a deploy; the assigned checksum's ack is.
    device.send({ checksum: "sum-preview", id: randomUUID(), type: "scene_ack" });
    device.send({ checksum: "sum-assigned", id: randomUUID(), type: "scene_ack" });
    const applied = await waitForAuditRow(frame.id, "frame.scenes_applied");
    expect(applied.metadata).toEqual({ checksum: "sum-assigned" });
    expect(
      (await frameAuditRows(frame.id)).filter(
        (row) => row.eventType === "frame.scenes_applied",
      ),
    ).toHaveLength(1);

    // The device says goodbye (1000 = closed_by_device).
    device.ws.close(1000);
    const disconnected = await waitForAuditRow(frame.id, "frame.disconnected");
    expect(disconnected.metadata).toEqual({ reason: "closed_by_device" });
    browser.ws.close();
  });

  it("debounces a connect/disconnect flap and never double-records a superseded socket", async () => {
    // Default hub: 60 s debounce. One connect, one drop, one reconnect —
    // all within a second — leaves exactly one lifecycle row.
    const { frame, privateKey, token } = await createFrameFixture();
    const first = await openDevice(token);
    await handshake(first, privateKey);
    await waitForAuditRow(frame.id, "frame.connected");
    first.ws.close();
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return row?.connected === false ? row : undefined;
    }, "frame marked offline");
    const second = await openDevice(token);
    await handshake(second, privateKey);
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return row?.connected === true ? row : undefined;
    }, "frame back online");
    const lifecycle = (await frameAuditRows(frame.id)).filter(
      (row) =>
        row.eventType === "frame.connected" ||
        row.eventType === "frame.disconnected",
    );
    expect(lifecycle.map((row) => row.eventType)).toEqual(["frame.connected"]);
    second.ws.close();
  });

  it("records a kicked session when the frame is revoked, instead of a plain disconnect", async () => {
    const audited = await startExtraHub({ lifecycleAuditDebounceMs: 0 });
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, audited.port);
    await handshake(device, privateKey);
    await waitForAuditRow(frame.id, "frame.connected");

    await revokeFrame(db, { id: frame.id, linkedClientId: frame.linkedClientId });
    expect(await device.closed).toBe(4401);

    const kicked = await waitForAuditRow(frame.id, "frame.session_kicked");
    expect(kicked.metadata).toEqual({ reason: "frame_revoked" });
    expect(kicked.actor).toEqual({ frameId: frame.id, kind: "device" });
    expect(
      (await frameAuditRows(frame.id)).filter(
        (row) => row.eventType === "frame.disconnected",
      ),
    ).toHaveLength(0);
  });
});

describe("preview push", () => {
  // The fleet-preview doctrine: a device announces that it wrote a fresh
  // snapshot, and the hub fetches it only while someone has the frame open.
  // Nothing is rendered in the cloud and no device is asked to screenshot.
  async function snapshotFetches(frameId: string) {
    return await db
      .select({ payload: frameCommands.payload })
      .from(frameCommands)
      .where(
        and(
          eq(frameCommands.frameId, frameId),
          eq(frameCommands.type, "asset_get"),
        ),
      );
  }

  it("ignores a render announcement for a frame nobody is watching", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    device.send({ active_scene: "scene-a", type: "render" });
    // Nothing to wait *for*, so wait out a window in which the fetch would
    // have been queued and assert it was not.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await snapshotFetches(frame.id)).toHaveLength(0);
    device.ws.close();
  });

  it("fetches the scene thumbnail when a viewer is present", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    await db
      .update(frames)
      .set({ previewWatchedAt: new Date() })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.send({ active_scene: "scene-a", type: "render" });

    const queued = await waitFor(async () => {
      const rows = await snapshotFetches(frame.id);
      return rows.length > 0 ? rows : undefined;
    }, "snapshot fetch queued");
    // Only the thumbnail: the full-size copy is fetched on a later render,
    // once something has actually asked for one.
    expect(queued).toHaveLength(1);
    const payload = queued[0]!.payload as Record<string, unknown>;
    expect(payload.thumb).toBe(true);
    expect(String(payload.path)).toMatch(
      /^\.frameos\/scene_images\/scene-a-[0-9a-f]{32}\.png$/,
    );

    // The device is told to send it, over the same asset_get verb the tile
    // route uses on demand.
    const command = await device.next(
      (msg) => msg.type === "asset_get",
      "asset_get delivered",
    );
    expect(command.thumb).toBe(true);
    device.ws.close();
  });

  it("stops asking once the viewer has been gone for the watch window", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    await db
      .update(frames)
      .set({ previewWatchedAt: new Date(Date.now() - 10 * 60 * 1000) })
      .where(eq(frames.id, frame.id));

    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.send({ active_scene: "scene-a", type: "render" });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(await snapshotFetches(frame.id)).toHaveLength(0);
    device.ws.close();
  });
});

describe("telemetry", () => {
  it("stores log batches, caps them, and pushes new_log to browsers", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);

    device.send({
      id: randomUUID(),
      logs: [
        {
          payload: { event: "render:start", line: "starting" },
          timestamp: Date.now() / 1000,
        },
        {
          payload: { event: "render:done", line: "done in 1.2s" },
          timestamp: new Date().toISOString(),
        },
      ],
      type: "log_batch",
    });

    // Structured payloads ship as backend-style "webhook" lines: the whole
    // object JSON-encoded, so the SPA renders event + key=value instead of
    // raw JSON.
    const logEvent = await browser.next(
      (msg) =>
        msg.event === "new_log" &&
        String((msg.data as Record<string, unknown>).line).includes("render:done"),
      "new_log event",
    );
    const logData = logEvent.data as Record<string, unknown>;
    expect(logData.type).toBe("webhook");
    expect(JSON.parse(String(logData.line))).toEqual({
      event: "render:done",
      line: "done in 1.2s",
    });
    expect(logData.frame_id).toBe(frame.id);
    expect(typeof logData.id).toBe("number");

    const stored = await db
      .select()
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frame.id));
    expect(stored).toHaveLength(2);

    // Oversized batches are truncated to maxLogBatch by storeFrameLogs.
    device.send({
      id: randomUUID(),
      logs: Array.from({ length: maxLogBatch + 50 }, (_, i) => ({
        payload: { event: "spam", line: `line ${i}` },
        timestamp: Date.now() / 1000,
      })),
      type: "log_batch",
    });
    await waitFor(async () => {
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(frameLogs)
        .where(eq(frameLogs.frameId, frame.id));
      return rows[0]?.count === 2 + maxLogBatch ? rows[0] : undefined;
    }, "capped log batch stored");

    device.ws.close();
    browser.ws.close();
  });

  it("drops telemetry and asset streams from a frame its owner has not confirmed", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    await db
      .update(frames)
      .set({ status: "pending" })
      .where(eq(frames.id, frame.id));
    const device = await openDevice(token);
    await handshake(device, privateKey);

    const logMsgId = randomUUID();
    device.send({
      id: logMsgId,
      logs: [{ payload: { event: "x", line: "y" }, timestamp: Date.now() / 1000 }],
      type: "log_batch",
    });
    const logAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === logMsgId,
      "log_batch unconfirmed ack",
    );
    expect(logAck.ok).toBe(false);
    expect(logAck.error).toBe("frame_not_confirmed");

    const metricsMsgId = randomUUID();
    device.send({ id: metricsMsgId, metrics: { cpu: 1 }, type: "metrics" });
    const metricsAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === metricsMsgId,
      "metrics unconfirmed ack",
    );
    expect(metricsAck.error).toBe("frame_not_confirmed");
    expect(
      await db.select().from(frameLogs).where(eq(frameLogs.frameId, frame.id)),
    ).toHaveLength(0);

    // The owner confirms: the same socket is a full device from then on.
    await db
      .update(frames)
      .set({ status: "active" })
      .where(eq(frames.id, frame.id));
    const afterId = randomUUID();
    device.send({
      id: afterId,
      logs: [{ payload: { event: "x", line: "z" }, timestamp: Date.now() / 1000 }],
      type: "log_batch",
    });
    await waitFor(async () => {
      const rows = await db
        .select()
        .from(frameLogs)
        .where(eq(frameLogs.frameId, frame.id));
      return rows.length === 1 ? rows : undefined;
    }, "log stored once confirmed");
    device.ws.close();
  });

  it("fills a linked client's missing local_origin from hello, and only when missing", async () => {
    const { frame, linkedClient, privateKey, token } = await createFrameFixture();
    expect(linkedClient.localOrigin).toBeNull();

    // A public host is not a local origin: dropped, the link stays empty.
    const first = await openDevice(token);
    await handshake(first, privateKey, {
      local_origin: "https://frameos.example.com",
    });
    first.ws.close();
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r && !r.connected ? r : undefined;
    }, "first session closed");
    let [link] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, linkedClient.id));
    expect(link?.localOrigin).toBeNull();

    const second = await openDevice(token);
    await handshake(second, privateKey, {
      local_origin: "http://frame.local:8787/",
    });
    link = (
      await waitFor(async () => {
        const [r] = await db
          .select()
          .from(linkedClients)
          .where(eq(linkedClients.id, linkedClient.id));
        return r?.localOrigin ? r : undefined;
      }, "local_origin filled from hello")
    );
    expect(link.localOrigin).toBe("http://frame.local:8787");
    second.ws.close();
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r && !r.connected ? r : undefined;
    }, "second session closed");

    // Fill-only: a recorded origin (the browser's, at enrollment) wins.
    const third = await openDevice(token);
    await handshake(third, privateKey, {
      local_origin: "http://192.168.1.50:8787",
    });
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r?.connected ? r : undefined;
    }, "third session connected");
    [link] = await db
      .select()
      .from(linkedClients)
      .where(eq(linkedClients.id, linkedClient.id));
    expect(link?.localOrigin).toBe("http://frame.local:8787");
    third.ws.close();
  });

  it("keeps an unconfirmed frame's state, scene ack, sleep and render out of the row", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    await db
      .update(frames)
      .set({ previewWatchedAt: new Date(), status: "pending" })
      .where(eq(frames.id, frame.id));
    const device = await openDevice(token);
    const ready = await handshake(device, privateKey, {
      hardware: { platform: "esp32-s3" },
      scenes_checksum: "sum-pending",
      states: { active_scene: "boot", boot: { secret: 1 } },
    });
    expect(ready.scopes).toEqual(allScopes);

    // Hello: online, with its own hardware facts (the confirm page shows
    // both) — and nothing the device claims about scenes or state.
    const row = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r?.connected ? r : undefined;
    }, "pending frame connected");
    expect(row.hardware).toEqual({ platform: "esp32-s3" });
    expect(row.lastState).toBeNull();
    expect(row.scenesChecksum).toBeNull();

    const stateId = randomUUID();
    device.send({ id: stateId, states: { boot: { x: 1 } }, type: "state" });
    const stateAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === stateId,
      "state unconfirmed ack",
    );
    expect(stateAck.error).toBe("frame_not_confirmed");

    const sceneAckId = randomUUID();
    device.send({ checksum: "sum-x", id: sceneAckId, type: "scene_ack" });
    const sceneAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === sceneAckId,
      "scene_ack unconfirmed ack",
    );
    expect(sceneAck.error).toBe("frame_not_confirmed");

    device.send({ active_scene: "scene-a", type: "render" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(
      await db
        .select()
        .from(frameCommands)
        .where(and(eq(frameCommands.frameId, frame.id), inArray(frameCommands.type, ["asset_get", "image_get"]))),
    ).toHaveLength(0);

    const [after] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(after?.lastState).toBeNull();
    expect(after?.scenesChecksum).toBeNull();

    // A pending chip that halts is still dropped (nobody answers a close
    // handshake), but its forecast is not recorded.
    device.send({ type: "sleep", wake_in_seconds: 300 });
    expect(await device.closed).toBe(1006);
    const asleep = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      return r?.connected === false ? r : undefined;
    }, "pending frame disconnected");
    expect(asleep.nextWakeAt).toBeNull();
  });

  it("closes a live socket with 4410 when the link's scopes change; the redial hears the new grant", async () => {
    const { linkedClient, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    const ready = await handshake(device, privateKey);
    expect(ready.scopes).toEqual(allScopes);

    // The owner turns telemetry off: the routes rewrite requestedScopes on
    // the linked client and nothing else — the hub must notice by itself.
    await db
      .update(linkedClients)
      .set({ providerClientMetadata: { requestedScopes: [frameManagedScope] } })
      .where(eq(linkedClients.id, linkedClient.id));
    await hub.sweep();
    expect(await device.closed).toBe(4410);

    const again = await openDevice(token);
    const readyAgain = await handshake(again, privateKey);
    expect(readyAgain.scopes).toEqual([frameManagedScope]);
    // Steady state: the sweep leaves a session whose scopes match alone.
    await hub.sweep();
    const msgId = randomUUID();
    again.send({ id: msgId, logs: [{ payload: { line: "y" }, timestamp: Date.now() / 1000 }], type: "log_batch" });
    const ack = await again.next((msg) => msg.type === "ack" && msg.id === msgId, "log ack");
    expect(ack.error).toBe("insufficient_scope");
    expect(
      await db.select().from(auditEvents).where(eq(auditEvents.eventType, "frame.session_kicked")),
    ).toHaveLength(1);
    again.ws.close();
  });

  it("stores the log ring a Linux runtime returns inside its get_logs ack", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    const command = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { limit: 50 },
      type: "get_logs",
    });
    const delivered = await device.next(
      (msg) => msg.type === "get_logs" && msg.id === command?.id,
      "get_logs delivered",
    );
    expect(delivered.limit).toBe(50);
    // hub_client.nim handleGetLogs: the ring rides in the ack itself.
    device.send({
      id: command?.id,
      logs: [
        { payload: { event: "ring", line: "one" }, timestamp: Date.now() / 1000 - 60 },
        { payload: { event: "ring", line: "two" }, timestamp: Date.now() / 1000 },
      ],
      ok: true,
      type: "ack",
    });
    const rows = await waitFor(async () => {
      const stored = await db.select().from(frameLogs).where(eq(frameLogs.frameId, frame.id));
      return stored.length === 2 ? stored : undefined;
    }, "ring stored");
    expect(rows.map((row) => (row.payload as { line: string }).line).sort()).toEqual(["one", "two"]);
    const [acked] = await db.select().from(frameCommands).where(eq(frameCommands.id, command!.id));
    expect(acked?.status).toBe("acked");
    device.ws.close();
  });

  it("revoking a frame's linked client directly kicks the socket and marks the frame revoked", async () => {
    const { frame, linkedClient, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    await enqueueFrameCommand(db, { frameId: frame.id, type: "render" });

    // /api/device/revoke and /api/backends/unlink go through this: the
    // frame row follows the link, exactly as revokeFrame does.
    const revoked = await revokeLinkedClient(db, linkedClient.id);
    expect(revoked?.id).toBe(frame.id);
    expect(await device.closed).toBe(4401);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.status).toBe("revoked");
    const commands = await db.select().from(frameCommands).where(eq(frameCommands.frameId, frame.id));
    expect(commands.every((command) => command.status === "expired")).toBe(true);
  });

  it("refuses telemetry without the matching scopes", async () => {
    const { frame, privateKey, token } = await createFrameFixture([
      frameManagedScope,
    ]);
    const device = await openDevice(token);
    await handshake(device, privateKey);

    const logMsgId = randomUUID();
    device.send({
      id: logMsgId,
      logs: [{ payload: { event: "x", line: "y" }, timestamp: Date.now() / 1000 }],
      type: "log_batch",
    });
    const logAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === logMsgId,
      "log_batch scope error ack",
    );
    expect(logAck.ok).toBe(false);
    expect(logAck.error).toBe("insufficient_scope");

    const metricsMsgId = randomUUID();
    device.send({ id: metricsMsgId, metrics: { cpu: 1 }, type: "metrics" });
    const metricsAck = await device.next(
      (msg) => msg.type === "ack" && msg.id === metricsMsgId,
      "metrics scope error ack",
    );
    expect(metricsAck.error).toBe("insufficient_scope");

    const logs = await db
      .select()
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frame.id));
    expect(logs).toHaveLength(0);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.lastMetrics).toBeNull();
    device.ws.close();
  });
});

describe("inbound size limits", () => {
  it("closes a socket that sends a frame over maxPayload", async () => {
    const { privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.sendRaw(
      JSON.stringify({
        id: randomUUID(),
        states: { blob: "x".repeat(maxPayloadBytes) },
        type: "state",
      }),
    );
    // 1009 = message too big; ws refuses it without buffering the payload.
    expect(await device.closed).toBe(1009);
  });

  it("fails a queued command the device could never assemble, and keeps draining", async () => {
    // The device drops the socket on any frame over maxPayloadBytes, so an
    // oversized command used to loop: send → close → reconnect → redeliver.
    // It is now failed in place; the small command queued behind it still
    // goes out on the same socket.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    const oversized = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { scenes: [{ blob: "x".repeat(maxPayloadBytes) }] },
      type: "set_scenes",
    });
    const small = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { scene_id: "scene-a" },
      type: "set_current_scene",
    });

    const delivered = await device.next(
      (msg) => msg.id === small?.id,
      "the small command behind the oversized one",
    );
    expect(delivered.type).toBe("set_current_scene");

    const [row] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, String(oversized?.id)));
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("payload_too_large");
    expect(row?.sentAt).toBeNull();
    expect(device.ws.readyState).toBe(WebSocket.OPEN);

    // Nothing to redeliver on the next connect: failed is terminal (the
    // small one is acked so at-least-once redelivery has nothing to requeue).
    device.send({ id: small?.id, ok: true, type: "ack" });
    await waitFor(async () => {
      const [acked] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(small?.id)));
      return acked?.status === "acked" ? acked : undefined;
    }, "small command acked");
    device.ws.close();
    const second = await openDevice(token);
    const ready = await handshake(second, privateKey);
    expect(ready.pending_commands).toBe(0);
    second.ws.close();
  });

  it("rejects an oversized state and keeps the last good one", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    device.send({
      id: randomUUID(),
      states: { blob: "x".repeat(maxStateBytes) },
      type: "state",
    });
    // Followed by a well-formed state: once that lands, the oversized one has
    // certainly been processed (messages are handled in order).
    device.send({
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      const state = row?.lastState as Record<string, unknown> | null;
      return state?.active_scene === "clock" ? row : undefined;
    }, "recovered state");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.lastState).toEqual({ active_scene: "clock" });
    device.ws.close();
  });

  it("refreshes the hardware report from a state message", async () => {
    // A framebuffer frame learns its panel size after hello (Pi 5 late KMS)
    // and re-sends hello-shaped state; the workspace must stop showing the
    // image default. Same byte gate as hello: an oversized report is dropped
    // while the rest of the state still lands.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, {
      hardware: { device: "framebuffer", height: 480, platform: "buildroot", width: 800 },
    });
    device.send({
      hardware: { device: "framebuffer", height: 1080, platform: "buildroot", width: 1920 },
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    const row = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      const hardware = r?.hardware as Record<string, unknown> | null;
      return hardware?.width === 1920 ? r : undefined;
    }, "hardware refreshed from state");
    expect(row?.hardware).toEqual({
      device: "framebuffer",
      height: 1080,
      platform: "buildroot",
      width: 1920,
    });

    device.send({
      hardware: { blob: "x".repeat(maxHardwareBytes) },
      id: randomUUID(),
      states: { active_scene: "weather" },
      type: "state",
    });
    await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      const state = r?.lastState as Record<string, unknown> | null;
      return state?.active_scene === "weather" ? r : undefined;
    }, "state after oversized hardware");
    const [after] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect((after?.hardware as Record<string, unknown>).width).toBe(1920);

    // Over the cap by each scene's size on an ESP32's /state alone (256
    // scenes, from 2026.11.17): kept without those sizes, never dropped whole.
    const sceneBytes = Object.fromEntries(Array.from({ length: 256 }, () => [randomUUID(), 12_544]));
    device.send({
      hardware: { platform: "esp32-s3", width: 800, storage: { sceneCount: 256, sceneBytes } },
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    const esp32 = await waitFor(async () => {
      const [r] = await db.select().from(frames).where(eq(frames.id, frame.id));
      const hardware = r?.hardware as Record<string, unknown> | null;
      return hardware?.platform === "esp32-s3" ? hardware : undefined;
    }, "hardware kept without the scenes' sizes");
    expect(esp32).toEqual({ platform: "esp32-s3", width: 800, storage: { sceneCount: 256 } });
    device.ws.close();
  });

  it("rejects oversized metrics with an ack error", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    const msgId = randomUUID();
    device.send({
      id: msgId,
      metrics: { blob: "x".repeat(maxMetricsBytes) },
      type: "metrics",
    });
    const ack = await device.next(
      (msg) => msg.type === "ack" && msg.id === msgId,
      "metrics size error ack",
    );
    expect(ack.error).toBe("payload_too_large");
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.lastMetrics).toBeNull();
    device.ws.close();
  });

  it("drops log lines over the 8 KB per-line cap and keeps the rest", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.send({
      id: randomUUID(),
      logs: [
        { payload: { line: "x".repeat(9 * 1024) }, timestamp: Date.now() / 1000 },
        { payload: { line: "kept" }, timestamp: Date.now() / 1000 },
      ],
      type: "log_batch",
    });
    await waitFor(async () => {
      const rows = await db
        .select()
        .from(frameLogs)
        .where(eq(frameLogs.frameId, frame.id));
      return rows.length > 0 ? rows : undefined;
    }, "log stored");
    const rows = await db
      .select()
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frame.id));
    expect(rows).toHaveLength(1);
    expect((rows[0]?.payload as { line: string }).line).toBe("kept");
    device.ws.close();
  });

  it("rate limits a device that floods log batches", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    // The limit is 120 batches per minute per frame; message handling is
    // serialized, so the 121st is answered after the first 120 landed.
    let limitedAck: Record<string, unknown> | undefined;
    for (let i = 0; i < 121; i += 1) {
      const msgId = randomUUID();
      device.send({
        id: msgId,
        logs: [{ payload: { line: `line ${i}` }, timestamp: Date.now() / 1000 }],
        type: "log_batch",
      });
      if (i === 120) {
        limitedAck = await device.next(
          (msg) => msg.type === "ack" && msg.id === msgId,
          "rate limited ack",
        );
      }
    }
    expect(limitedAck?.error).toBe("rate_limited");
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(frameLogs)
      .where(eq(frameLogs.frameId, frame.id));
    expect(rows[0]?.count).toBe(120);
    device.ws.close();
  });

  // Every arrival is chained behind the one before, and several kinds cost a
  // database round trip: without a bound, a socket that sends faster than it
  // is handled queued without end, each waiting message held in memory.
  it("closes a device that sends faster than the hub will listen", async () => {
    const limited = await startExtraHub({
      inboundLimits: {
        backlogBytes: 32 * 1024 * 1024,
        backlogMessages: 1024,
        burst: 20,
        perSecond: 1,
      },
    });
    const { privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, limited.port);
    await handshake(device, privateKey);

    // Cheap messages (a chunk of a stream nobody asked for), far past the
    // burst: the bucket runs dry and the socket is closed.
    for (let i = 0; i < 60; i += 1) {
      device.send({ data: "", id: randomUUID(), seq: 1, type: "asset_chunk" });
    }
    expect(await device.closed).toBe(1008);
  });

  it("closes a device whose messages pile up unhandled", async () => {
    const limited = await startExtraHub({
      inboundLimits: {
        backlogBytes: 32 * 1024 * 1024,
        backlogMessages: 8,
        burst: 100_000,
        perSecond: 100_000,
      },
    });
    const { privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, limited.port);
    await handshake(device, privateKey);

    // Each batch is a database write; 400 of them arrive long before the
    // first few are stored.
    for (let i = 0; i < 400; i += 1) {
      device.send({
        id: randomUUID(),
        logs: [{ payload: { line: `line ${i}` }, timestamp: Date.now() / 1000 }],
        type: "log_batch",
      });
    }
    expect(await device.closed).toBe(1008);
  });

  it("keeps a device that streams a file back as fast as it can", async () => {
    const { privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    // 342 chunks of 24 KiB: an 8 MiB file the way an ESP32 sends it, all at
    // once. Nobody asked for it, so nothing is stored; the socket must live.
    const id = randomUUID();
    const data = Buffer.alloc(24 * 1024, 7).toString("base64");
    for (let seq = 0; seq < 342; seq += 1) {
      device.send({ data, id, seq, type: "asset_chunk", ...(seq === 341 ? { done: true } : {}) });
    }
    const pingId = randomUUID();
    device.send({ id: pingId, metrics: { sample: 1 }, type: "metrics" });
    await waitFor(async () => {
      const rows = await db.select().from(frameMetrics);
      return rows.length > 0 ? rows : undefined;
    }, "the metrics sent after the stream were stored");
    expect(device.ws.readyState).toBe(WebSocket.OPEN);
    device.ws.close();
  });

  it("rate limits a device that floods metrics, keeping the samples that got through", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    // 30 samples a minute per frame (deviceWriteRateLimits) — three times
    // the ESP32's fastest metrics interval. Handling is serialized, so the
    // 31st is answered after the first 30 were stored.
    let limitedAck: Record<string, unknown> | undefined;
    for (let i = 0; i < 31; i += 1) {
      const msgId = randomUUID();
      device.send({ id: msgId, metrics: { sample: i }, type: "metrics" });
      if (i === 30) {
        limitedAck = await device.next(
          (msg) => msg.type === "ack" && msg.id === msgId,
          "metrics rate limited ack",
        );
      }
    }
    expect(limitedAck?.error).toBe("rate_limited");
    const rows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(frameMetrics)
      .where(eq(frameMetrics.frameId, frame.id));
    expect(rows[0]?.count).toBe(30);
    // The dropped sample never became "latest": the row keeps the 30th.
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.lastMetrics).toEqual({ sample: 29 });
    device.ws.close();
  });

  it("drops an asset stream that goes quiet and frees its slot", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    // Idle streams are swept on the heartbeat tick, so both timers are short.
    const extra = await startExtraHub({
      assetStreamIdleMs: 200,
      heartbeatIntervalMs: 100,
    });
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey);
    // A real request, so a finished stream lands in the asset cache.
    const command = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { path: "notes.txt" },
      type: "asset_get",
    });
    await device.next((msg) => msg.type === "asset_get", "asset_get delivered");

    // Every slot taken by a stream that sends its first chunk and nothing
    // more — the shape of a device whose verb task died mid-file.
    for (let i = 0; i < maxAssetStreamsPerSession; i += 1) {
      device.send({
        data: Buffer.from("partial").toString("base64"),
        id: randomUUID(),
        seq: 0,
        type: "asset_chunk",
      });
    }
    const reply = {
      data: Buffer.from("hello").toString("base64"),
      done: true,
      id: command!.id,
      seq: 0,
      type: "asset_chunk",
    };
    device.send(reply);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Refused: the slots are still held by the silent streams.
    expect(await cachedAssetFile(db, frame.id, "notes.txt", false)).toBeUndefined();

    // Once they have been idle past the ceiling the sweep drops them, and
    // the same reply goes through.
    await new Promise((resolve) => setTimeout(resolve, 500));
    device.send(reply);
    const stored = await waitFor(
      async () => await cachedAssetFile(db, frame.id, "notes.txt", false),
      "asset stored after the sweep",
    );
    expect(stored.sizeBytes).toBe(5);
    device.ws.close();
  });

  // docs/cloud-frames.md "Asset storages": the command is the authority on
  // which storage a reply belongs to; the field rides the wire only when it
  // is not the default.
  it("files listings and fetched bytes under the storage the command asked of", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    const storages = [
      { id: "assets", name: "TF card" },
      { id: "internal", name: "Internal storage" },
    ];

    const internalList = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { storage: "internal" },
      type: "assets_list",
    });
    const asked = await device.next((msg) => msg.type === "assets_list", "internal assets_list");
    expect(asked).toMatchObject({ id: internalList!.id, storage: "internal" });
    device.send({ id: asked.id, ok: true, type: "ack" });
    device.send({
      assets: [{ mtime: 1, path: "flash.txt", size: 4 }],
      id: asked.id,
      storage: "internal",
      storages: [...storages, { id: "Not An Id", name: "x" }],
      type: "assets",
    });
    const internalRow = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameAssets)
        .where(and(eq(frameAssets.frameId, frame.id), eq(frameAssets.storage, "internal")));
      return row;
    }, "the internal listing");
    expect(internalRow.payload).toEqual([{ mtime: 1, path: "flash.txt", size: 4 }]);
    expect(internalRow.storages).toEqual(storages);

    // The default goes out without the field, and an older device's reply
    // (no storage, no storages) is the assets folder's.
    const defaultList = await enqueueFrameCommand(db, { frameId: frame.id, type: "assets_list" });
    const plain = await device.next(
      (msg) => msg.type === "assets_list" && msg.id === defaultList!.id,
      "default assets_list",
    );
    expect("storage" in plain).toBe(false);
    device.send({ id: plain.id, ok: true, type: "ack" });
    device.send({ assets: [{ mtime: 2, path: "card.png", size: 3 }], id: plain.id, type: "assets" });
    const assetsRow = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameAssets)
        .where(and(eq(frameAssets.frameId, frame.id), eq(frameAssets.storage, "assets")));
      return row;
    }, "the assets listing");
    expect(assetsRow.storages).toBeNull();
    // Two rows, one per storage, not one overwritten.
    expect(
      await db.select({ storage: frameAssets.storage }).from(frameAssets).where(eq(frameAssets.frameId, frame.id)),
    ).toHaveLength(2);

    // A file's bytes land under the asked storage, whatever the reply says.
    const get = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { path: "same.txt", storage: "internal" },
      type: "asset_get",
    });
    const fetch = await device.next((msg) => msg.type === "asset_get", "internal asset_get");
    expect(fetch).toMatchObject({ path: "same.txt", storage: "internal" });
    device.send({
      data: Buffer.from("flash").toString("base64"),
      done: true,
      id: get!.id,
      seq: 0,
      storage: "assets",
      type: "asset_chunk",
    });
    const stored = await waitFor(
      async () => await cachedAssetFile(db, frame.id, "same.txt", false, "internal"),
      "the internal file in the cache",
    );
    expect(stored.sizeBytes).toBe(5);
    expect(await cachedAssetFile(db, frame.id, "same.txt", false)).toBeUndefined();
    device.ws.close();
  });

  // The scene from the wire contract's {"timestamp","scene","payload"} entry
  // has no column of its own, so it must survive inside the stored payload.
  it("keeps the optional per-entry scene", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.send({
      id: randomUUID(),
      logs: [
        {
          payload: { line: "rendered" },
          scene: "kitchen-clock",
          timestamp: Date.now() / 1000,
        },
      ],
      type: "log_batch",
    });
    const stored = await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameLogs)
        .where(eq(frameLogs.frameId, frame.id));
      return row;
    }, "log with scene stored");
    expect(stored.payload).toEqual({ line: "rendered", scene: "kitchen-clock" });
    device.ws.close();
  });
});

describe("connection guards", () => {
  it("refuses a browser upgrade from a foreign Origin", async () => {
    const { account, frame } = await createFrameFixture();
    const sessionToken = await createBrowserSession(account.id);
    const cookie = `frameos_cloud_session=${sessionToken}`;
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie,
        origin: "https://evil.example",
      }),
    ).toBe(403);
    expect(
      await expectUpgradeRejected("/api/frames/updates", {
        cookie,
        origin: "https://evil.example",
      }),
    ).toBe(403);

    // The configured app origin (localhost:3000 by default) is accepted, and
    // so is a request with no Origin at all — those are never browsers.
    const browser = await openSocket(`/api/frames/${frame.id}/updates`, {
      cookie,
      origin: "http://localhost:3000",
    });
    browser.ws.close();
  });

  it("closes a browser socket whose session was revoked after the upgrade", async () => {
    const { account, frame } = await createFrameFixture();
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);
    const fleet = await openFleetBrowser(sessionToken);

    await db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(eq(sessions.tokenHash, hashSecret(sessionToken)));
    await hub.sweep();

    expect(await browser.closed).toBe(4401);
    expect(await fleet.closed).toBe(4401);
  });

  it("refuses upgrades past the connection cap", async () => {
    const { account, frame } = await createFrameFixture();
    const sessionToken = await createBrowserSession(account.id);
    const previous = process.env.FRAME_HUB_MAX_CONNECTIONS;
    process.env.FRAME_HUB_MAX_CONNECTIONS = "1";
    try {
      const extra = await startExtraHub();
      const browser = await openBrowser(frame.id, sessionToken, extra.port);
      expect(
        await expectUpgradeRejected(
          "/api/frames/updates",
          { cookie: `frameos_cloud_session=${sessionToken}` },
          extra.port,
        ),
      ).toBe(503);
      browser.ws.close();
    } finally {
      if (previous === undefined) {
        delete process.env.FRAME_HUB_MAX_CONNECTIONS;
      } else {
        process.env.FRAME_HUB_MAX_CONNECTIONS = previous;
      }
    }
  });

  it("rate limits upgrade attempts per client IP", async () => {
    // 120 attempts per minute; the 121st from the same forwarded IP is 429
    // even though it never reaches authentication.
    const headers = { "x-forwarded-for": "203.0.113.9" };
    let last = 0;
    for (let i = 0; i < 121; i += 1) {
      last = await expectUpgradeRejected("/api/frames/ws", headers);
    }
    expect(last).toBe(429);
    // A different client IP still gets through to the normal 401.
    expect(
      await expectUpgradeRejected("/api/frames/ws", {
        "x-forwarded-for": "203.0.113.10",
      }),
    ).toBe(401);
  });
});

describe("lifecycle", () => {
  it("closes a device socket that never completes the challenge", async () => {
    const { token } = await createFrameFixture();
    const extra = await startExtraHub({ authTimeoutMs: 200 });
    const device = await openDevice(token, extra.port);
    await device.next((msg) => msg.type === "challenge", "challenge");
    // 4408, NOT 4401: devices demote themselves to standalone after three
    // 4401s, and a device that is merely slow (an e-paper refresh can stall
    // the handshake past the window) must not eat auth strikes for it.
    expect(await device.closed).toBe(4408);
  });

  it("terminates a device socket that stops answering pings", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const extra = await startExtraHub({ heartbeatIntervalMs: 150 });
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey);
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row?.connected ? row : undefined;
    }, "frame connected");

    // Pausing the client socket stops ws from answering the protocol ping,
    // which is exactly what a wedged device looks like.
    device.ws.pause();
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frames)
        .where(eq(frames.id, frame.id));
      return row && !row.connected ? row : undefined;
    }, "frame terminated by the heartbeat");
  });

  it("clears stale connectivity rows at boot", async () => {
    const { frame } = await createFrameFixture();
    await db
      .update(frames)
      .set({ connected: true, hubSessionId: "hub-from-a-previous-life" })
      .where(eq(frames.id, frame.id));
    await startExtraHub();
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.connected).toBe(false);
    expect(row?.hubSessionId).toBeNull();
  });

  it("closes every socket with 1001 on graceful shutdown", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const extra = await startExtraHub();
    const sessionToken = await createBrowserSession(account.id);
    const device = await openDevice(token, extra.port);
    await handshake(device, privateKey);
    const browser = await openBrowser(frame.id, sessionToken, extra.port);
    const fleet = await openFleetBrowser(sessionToken, extra.port);

    await extra.close();
    expect(await device.closed).toBe(1001);
    expect(await browser.closed).toBe(1001);
    expect(await fleet.closed).toBe(1001);
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.connected).toBe(false);
  });
});

describe("browser socket", () => {
  it("authenticates via the session cookie and scopes access to the owner", async () => {
    const { account, frame } = await createFrameFixture();
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {}),
    ).toBe(401);
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: "frameos_cloud_session=not-a-jwt",
      }),
    ).toBe(401);

    // A different account's valid session is forbidden.
    const [otherAccount] = await db
      .insert(accounts)
      .values({ displayName: "Other" })
      .returning();
    const otherToken = await createBrowserSession(String(otherAccount?.id));
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: `frameos_cloud_session=${otherToken}`,
      }),
    ).toBe(403);

    // A revoked session stops working even though the JWT is still valid.
    const revokedToken = await createBrowserSession(account.id);
    await db
      .update(sessions)
      .set({ revokedAt: new Date() })
      .where(eq(sessions.tokenHash, hashSecret(revokedToken)));
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: `frameos_cloud_session=${revokedToken}`,
      }),
    ).toBe(401);

    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);
    browser.send({ event: "ping" });
    await browser.next((msg) => msg.event === "pong", "pong for json ping");
    browser.sendRaw("ping");
    await browser.next((msg) => msg.event === "pong", "pong for raw ping");
    browser.ws.close();
  });

  // Sessions slide, so the hub must honour both deadlines auth-web keeps: the
  // idle one it pushes forward, and the ceiling it never pushes past.
  it("rejects sessions past either deadline, however fresh the JWT", async () => {
    const { account, frame } = await createFrameFixture();

    const idled = await createBrowserSession(account.id, {
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: `frameos_cloud_session=${idled}`,
      }),
    ).toBe(401);

    // Used seconds ago — the idle deadline is wide open — but the session has
    // simply existed for too long.
    const capped = await createBrowserSession(account.id, {
      absoluteExpiresAt: new Date(Date.now() - 1000),
    });
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: `frameos_cloud_session=${capped}`,
      }),
    ).toBe(401);
  });

  it("closes a browser socket whose session hits its absolute ceiling", async () => {
    const { account, frame } = await createFrameFixture();
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);
    const fleet = await openFleetBrowser(sessionToken);

    await db
      .update(sessions)
      .set({ absoluteExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessions.tokenHash, hashSecret(sessionToken)));
    await hub.sweep();

    expect(await browser.closed).toBe(4401);
    expect(await fleet.closed).toBe(4401);
  });

  it("streams all the account's frames over the account-wide fleet socket", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    expect(await expectUpgradeRejected("/api/frames/updates", {})).toBe(401);

    const sessionToken = await createBrowserSession(account.id);
    const fleet = await openFleetBrowser(sessionToken);

    // Events for the first frame reach the fleet socket.
    const device = await openDevice(token);
    await handshake(device, privateKey);
    await fleet.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const data = msg.data as Record<string, unknown>;
      return data.id === frame.id && data.connected === true;
    }, "fleet update_frame for first frame");

    device.send({ id: randomUUID(), metrics: { cpu: 5 }, type: "metrics" });
    const metricsEvent = await fleet.next(
      (msg) => msg.event === "new_metrics",
      "fleet new_metrics",
    );
    expect((metricsEvent.data as Record<string, unknown>).frame_id).toBe(
      frame.id,
    );
    device.send({
      id: randomUUID(),
      logs: [{ payload: { event: "e", line: "l" }, timestamp: Date.now() / 1000 }],
      type: "log_batch",
    });
    const logEvent = await fleet.next(
      (msg) => msg.event === "new_log",
      "fleet new_log",
    );
    expect((logEvent.data as Record<string, unknown>).frame_id).toBe(frame.id);

    // A frame enrolled AFTER the fleet socket opened is covered too:
    // membership is resolved per event from the frame row's account_id.
    const late = await createFrameForAccount(account.id);
    const lateDevice = await openDevice(late.token);
    await handshake(lateDevice, late.privateKey);
    await fleet.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const data = msg.data as Record<string, unknown>;
      return data.id === late.frame.id && data.connected === true;
    }, "fleet update_frame for late-enrolled frame");

    // Another account's frames must never leak onto this fleet socket.
    const other = await createFrameFixture();
    const otherDevice = await openDevice(other.token);
    await handshake(otherDevice, other.privateKey);
    await expect(
      fleet.next(
        (msg) =>
          (msg.data as Record<string, unknown> | undefined)?.id ===
          other.frame.id,
        "cross-account leak",
        500,
      ),
    ).rejects.toThrow(/Timed out/);

    device.ws.close();
    lateDevice.ws.close();
    otherDevice.ws.close();
    fleet.ws.close();
  });

  // cloud/docs/cloud-frames.md "Projects and sharing": a guest's page hears
  // the frame like its owner's, and stops when the share is taken away.
  it("streams a shared frame to a guest's sockets, until the share ends", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const kept = await createFrameForAccount(frame.accountId);
    const [guest] = await db.insert(accounts).values({ displayName: "Guest" }).returning();
    const guestSession = await createBrowserSession(guest!.id);
    const frameUpdate = (id: string) => (msg: Record<string, unknown>) =>
      msg.event === "update_frame" && (msg.data as Record<string, unknown>).id === id;

    // Not shared yet: no socket on the frame for a stranger.
    expect(
      await expectUpgradeRejected(`/api/frames/${frame.id}/updates`, {
        cookie: `frameos_cloud_session=${guestSession}`,
      }),
    ).toBe(403);

    await db.insert(frameShares).values({ accountId: guest!.id, frameId: frame.id });
    // The fleet socket opens after the share: the hub reads who uses what
    // as it attaches.
    const fleet = await openFleetBrowser(guestSession);
    const browser = await openBrowser(frame.id, guestSession);
    await hub.sweep();

    const device = await openDevice(token);
    await handshake(device, privateKey);
    await fleet.next(frameUpdate(frame.id), "the guest's fleet socket hears the shared frame");
    await browser.next(frameUpdate(frame.id), "the guest's frame socket hears it");

    // The owner's other frame is none of the guest's business.
    const keptDevice = await openDevice(kept.token);
    await handshake(keptDevice, kept.privateKey);
    await expect(
      fleet.next(frameUpdate(kept.frame.id), "a frame that was not shared", 500),
    ).rejects.toThrow(/Timed out/);

    // The share ends: the frame socket is closed at the next sweep and the
    // fleet socket hears no more of the frame.
    await db.delete(frameShares).where(eq(frameShares.frameId, frame.id));
    await hub.sweep();
    expect(await browser.closed).toBe(4401);
    device.send({ id: randomUUID(), metrics: { cpu: 5 }, type: "metrics" });
    await expect(
      fleet.next((msg) => msg.event === "new_metrics", "metrics after the share ended", 500),
    ).rejects.toThrow(/Timed out/);

    device.ws.close();
    keptDevice.ws.close();
    fleet.ws.close();
  });

  it("receives update_frame, scene sync, and new_metrics events live", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);

    const device = await openDevice(token);
    await handshake(device, privateKey);

    // Connecting broadcast an update_frame with connected: true.
    const connectedEvent = await browser.next(
      (msg) =>
        msg.event === "update_frame" &&
        (msg.data as Record<string, unknown>).connected === true,
      "update_frame on connect",
    );
    expect((connectedEvent.data as Record<string, unknown>).id).toBe(frame.id);

    // state → update_frame with the new last_state.
    device.send({
      id: randomUUID(),
      states: { active_scene: "clock" },
      type: "state",
    });
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const data = msg.data as Record<string, unknown>;
      const lastState = data.last_state as Record<string, unknown> | null;
      return lastState?.active_scene === "clock";
    }, "update_frame after state");

    // scene_ack → checksum sync + active scene merged into last_state.
    device.send({
      active_scene: "weather",
      checksum: "sum-2",
      id: randomUUID(),
      type: "scene_ack",
    });
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const data = msg.data as Record<string, unknown>;
      const lastState = data.last_state as Record<string, unknown> | null;
      return (
        data.scenes_checksum === "sum-2" &&
        lastState?.active_scene === "weather"
      );
    }, "update_frame after scene_ack");

    // metrics → new_metrics with the frame's uuid.
    device.send({
      id: randomUUID(),
      metrics: { cpu_percent: 12.5 },
      type: "metrics",
    });
    const metricsEvent = await browser.next(
      (msg) => msg.event === "new_metrics",
      "new_metrics",
    );
    const metricsData = metricsEvent.data as Record<string, unknown>;
    expect(metricsData.frame_id).toBe(frame.id);
    expect(metricsData.metrics).toEqual({ cpu_percent: 12.5 });
    expect(typeof metricsData.timestamp).toBe("string");

    // The sample is also retained for the Metrics panel's history, and the
    // broadcast carries the stored row's id/timestamp so live samples and
    // /metrics refetches dedupe cleanly in the SPA.
    const storedMetrics = await db
      .select()
      .from(frameMetrics)
      .where(eq(frameMetrics.frameId, frame.id));
    expect(storedMetrics).toHaveLength(1);
    expect(storedMetrics[0]!.payload).toEqual({ cpu_percent: 12.5 });
    expect(metricsData.id).toBe(String(storedMetrics[0]!.id));
    expect(metricsData.timestamp).toBe(
      storedMetrics[0]!.timestamp.toISOString(),
    );

    // Device disconnect → update_frame with connected: false.
    device.ws.close();
    await browser.next(
      (msg) =>
        msg.event === "update_frame" &&
        (msg.data as Record<string, unknown>).connected === false,
      "update_frame on disconnect",
    );
    browser.ws.close();
  });
});

// A deep-sleeping battery frame says when it is back right before the CPU
// halts (embedded/esp32/main/fos_client.c → `sleep`). The hub keeps the
// forecast on the row, drops the socket itself (a halted chip never closes
// it) and records the disconnect as "asleep" rather than "connection_lost".
describe("deep-sleep forecast", () => {
  async function frameRow(frameId: string) {
    const [row] = await db.select().from(frames).where(eq(frames.id, frameId));
    return row;
  }

  it("stores the forecast, drops the socket and audits the disconnect as asleep", async () => {
    const audited = await startExtraHub({ lifecycleAuditDebounceMs: 0 });
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token, audited.port);
    await handshake(device, privateKey);
    await waitFor(async () => {
      const row = await frameRow(frame.id);
      return row?.connected === true ? row : undefined;
    }, "frame connected");

    const before = Date.now();
    const nextRenderAt = Math.floor(before / 1000) + 3600;
    device.send({
      next_render_at: nextRenderAt,
      reason: "battery",
      type: "sleep",
      wake_check: true,
      wake_in_seconds: 300,
    });
    // The hub terminates: no close handshake, the client sees 1006.
    expect(await device.closed).toBe(1006);

    const asleep = await waitFor(async () => {
      const row = await frameRow(frame.id);
      return row?.connected === false && row.nextWakeAt ? row : undefined;
    }, "frame asleep");
    const wakeInMs = asleep.nextWakeAt!.getTime() - before;
    expect(wakeInMs).toBeGreaterThan(290_000);
    expect(wakeInMs).toBeLessThanOrEqual(300_000 + 5_000);
    expect(asleep.nextRenderAt?.getTime()).toBe(nextRenderAt * 1000);
    expect(asleep.sleepReason).toBe("battery");

    const disconnected = await waitFor(async () => {
      const rows = await db
        .select()
        .from(auditEvents)
        .where(sql`${auditEvents.target}->>'frameId' = ${frame.id}`);
      return rows.find((row) => row.eventType === "frame.disconnected");
    }, "asleep audit row");
    expect(disconnected.metadata).toEqual({ reason: "asleep" });

    // The wake clears the forecast; the render due date it carried is still
    // right (a wake-check session goes back to sleep in seconds).
    const again = await openDevice(token, audited.port);
    await handshake(again, privateKey);
    const awake = await waitFor(async () => {
      const row = await frameRow(frame.id);
      return row?.connected === true ? row : undefined;
    }, "frame awake again");
    expect(awake.nextWakeAt).toBeNull();
    expect(awake.sleepReason).toBeNull();
    expect(awake.nextRenderAt?.getTime()).toBe(nextRenderAt * 1000);
    again.ws.close();
  });

  it("ignores a sleep with an impossible duration and keeps the session", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    device.send({ type: "sleep", wake_in_seconds: 0 });
    device.send({ type: "sleep", wake_in_seconds: 30 * 86_400 });
    // A well-formed state afterwards proves both were processed (in order)
    // without dropping the socket.
    device.send({ id: randomUUID(), states: { active_scene: "clock" }, type: "state" });
    const row = await waitFor(async () => {
      const row = await frameRow(frame.id);
      const state = row?.lastState as Record<string, unknown> | null;
      return state?.active_scene === "clock" ? row : undefined;
    }, "state after bad sleeps");
    expect(row.connected).toBe(true);
    expect(row.nextWakeAt).toBeNull();
    device.ws.close();
  });
});

// The periodic sweep is the fallback for a missed NOTIFY and the only wake
// for a command that was written but never acked. It does its per-device
// reads for the whole connected set at once (hub.ts runSweep), so its cost
// must not grow with the number of connected devices.
describe("sweep", () => {
  // A row written without pg_notify: only the sweep can find it.
  async function insertPendingCommand(frameId: string) {
    const [row] = await db
      .insert(frameCommands)
      .values({
        expiresAt: new Date(Date.now() + 60_000),
        frameId,
        type: "render",
      })
      .returning();
    if (!row) {
      throw new Error("command insert failed");
    }
    return row;
  }

  async function connectDevice(
    fixture: { privateKey: KeyObject; token: string },
    port: number,
  ) {
    const device = await openDevice(fixture.token, port);
    await handshake(device, fixture.privateKey);
    return device;
  }

  it("delivers, redelivers and kicks across every connected device in one pass", async () => {
    const { account, ...first } = await createFrameFixture();
    const second = await createFrameForAccount(account.id);
    const third = await createFrameForAccount(account.id);
    const extra = await startExtraHub({ commandRedeliverAfterMs: 0 });
    const firstDevice = await connectDevice(first, extra.port);
    const secondDevice = await connectDevice(second, extra.port);
    const thirdDevice = await connectDevice(third, extra.port);

    // first: a command nobody NOTIFYed about.
    const pendingFirst = await insertPendingCommand(first.frame.id);
    // second: written to the socket, never acked.
    const sentSecond = await enqueueFrameCommand(db, {
      frameId: second.frame.id,
      ttlMs: 60_000,
      type: "render",
    });
    await secondDevice.next((msg) => msg.id === sentSecond?.id, "first delivery");
    await waitFor(async () => {
      const [row] = await db
        .select()
        .from(frameCommands)
        .where(eq(frameCommands.id, String(sentSecond?.id)));
      return row?.status === "sent" ? row : undefined;
    }, "command marked sent");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // third: revoked since it connected, without the NOTIFY revokeFrame sends
    // — the sweep's own re-read has to catch it — and holding a command that
    // must not go out.
    await db
      .update(frames)
      .set({ status: "revoked" })
      .where(eq(frames.id, third.frame.id));
    const pendingThird = await insertPendingCommand(third.frame.id);

    await extra.sweep();

    await firstDevice.next((msg) => msg.id === pendingFirst.id, "sweep delivery");
    await secondDevice.next(
      (msg) => msg.id === sentSecond?.id,
      "redelivery after the sweep",
    );
    expect(await thirdDevice.closed).toBe(4401);
    const [thirdRow] = await db
      .select()
      .from(frameCommands)
      .where(eq(frameCommands.id, pendingThird.id));
    expect(thirdRow?.status).toBe("pending");
    firstDevice.ws.close();
    secondDevice.ws.close();
  });

  it("costs the same number of statements however many devices are connected", async () => {
    const { account, ...first } = await createFrameFixture();
    const statements: string[] = [];
    const extra = await startExtraHub({
      onQuery: (query) => statements.push(query),
      // The pass over the virtual frames has its own timer and statement;
      // it must not land in the window this test counts.
      virtualTickIntervalMs: 3_600_000,
    });
    const devices = [await connectDevice(first, extra.port)];
    // Let the connect-time tail (update_frame broadcast, audit rows) finish
    // before counting, then count one full sweep on an idle fleet.
    async function countIdleSweep() {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await extra.sweep();
      statements.length = 0;
      await extra.sweep();
      return statements.length;
    }
    const withOne = await countIdleSweep();

    for (let i = 0; i < 4; i += 1) {
      devices.push(
        await connectDevice(await createFrameForAccount(account.id), extra.port),
      );
    }
    expect(extra.connectedFrames()).toBe(5);
    const withFive = await countIdleSweep();

    expect(withFive).toBe(withOne);
    // Expiry, the staleness re-read, the three redelivery updates and the
    // pending check — one statement each for the whole connected set.
    expect(withOne).toBe(6);
    expect(extra.skippedSweeps()).toBe(0);
    for (const device of devices) {
      device.ws.close();
    }
  });
});

describe("firmware update progress", () => {
  // The device narrates its update as log lines; the hub folds the newest one
  // into frames.firmware_update and broadcasts the row, so the frames list can
  // say "updating firmware 42%" instead of "waiting to sync" while it runs.
  it("folds the ESP32's ota lines into the row and clears them on the hello after the reboot", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { frameos_version: "2026.10.4" });
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);

    device.send({
      id: randomUUID(),
      logs: [
        { payload: { event: "ota:cloud", status: "downloading", detail: "2026.10.5", source: "esp32" } },
        { payload: { event: "render:skipped", reason: "ota", status: "skipped" } },
        { payload: { event: "ota:cloud", status: "progress", detail: "524288/3232080", source: "esp32" } },
      ],
      type: "log_batch",
    });
    const progress = await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const update = (msg.data as Record<string, unknown>).firmware_update;
      return typeof update === "object" && update !== null && (update as { status?: string }).status === "progress";
    }, "update_frame with the download's progress");
    expect((progress.data as Record<string, unknown>).firmware_update).toMatchObject({
      detail: "524288/3232080",
      plane: "cloud",
      status: "progress",
      version: "2026.10.5",
    });
    const [midway] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(midway?.firmwareUpdate).toMatchObject({ status: "progress", version: "2026.10.5" });

    device.send({
      id: randomUUID(),
      logs: [{ payload: { event: "ota:cloud", status: "verified", detail: "rebooting", source: "esp32" } }],
      type: "log_batch",
    });
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const update = (msg.data as Record<string, unknown>).firmware_update as { status?: string } | null;
      return update?.status === "verified";
    }, "update_frame after verification");
    device.ws.close();

    // The hello after the reboot ends the narrative: the row says the
    // update is done, with the version the frame now runs, and the browser
    // learns that too (the deploy drawer says "updated to 2026.10.5").
    const rebooted = await openDevice(token);
    await handshake(rebooted, privateKey, { frameos_version: "2026.10.5" });
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const data = msg.data as Record<string, unknown>;
      const update = data.firmware_update as { status?: string; version?: string } | null;
      return data.frameos_version === "2026.10.5" && update?.status === "done" && update.version === "2026.10.5";
    }, "update_frame with the narrative done");
    const [after] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(after?.firmwareUpdate).toMatchObject({ status: "done", version: "2026.10.5" });
    rebooted.ws.close();
  });

  it("reads the Pi's cloud:upgrade lines in the same vocabulary", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { frameos_version: "2026.10.4" });
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);

    device.send({
      id: randomUUID(),
      logs: [
        { payload: { event: "cloud:upgrade", status: "scheduled", current_version: "2026.10.4" } },
        {
          payload: {
            event: "cloud:upgrade",
            status: "running",
            message: "FrameOS upgrade is running.",
            current_version: "2026.10.4",
            latest_version: "2026.10.5",
          },
        },
      ],
      type: "log_batch",
    });
    const running = await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const update = (msg.data as Record<string, unknown>).firmware_update as { status?: string } | null;
      return update?.status === "downloading";
    }, "update_frame while the Pi downloads");
    expect((running.data as Record<string, unknown>).firmware_update).toMatchObject({
      detail: "FrameOS upgrade is running.",
      status: "downloading",
      version: "2026.10.5",
    });

    device.send({
      id: randomUUID(),
      logs: [
        {
          payload: {
            event: "cloud:upgrade",
            status: "failed",
            message: "signature verification failed",
            latest_version: "2026.10.5",
          },
        },
      ],
      type: "log_batch",
    });
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const update = (msg.data as Record<string, unknown>).firmware_update as { status?: string } | null;
      return update?.status === "error";
    }, "update_frame with the failure");
    device.ws.close();

    // A failure stays on the row across a reconnect on the SAME version, so
    // the frames list can still say "update failed".
    const again = await openDevice(token);
    await handshake(again, privateKey, { frameos_version: "2026.10.4" });
    await browser.next(
      (msg) => msg.event === "update_frame" && (msg.data as Record<string, unknown>).connected === true,
      "update_frame for the reconnect",
    );
    const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
    expect(row?.firmwareUpdate).toMatchObject({ detail: "signature verification failed", status: "error" });
    again.ws.close();
  });
});

describe("deploy progress", () => {
  // The frame row's deploy_progress (docs/deploy-progress-contract.json):
  // enqueueFrameCommand starts it, the hub moves it on what it sees — the
  // verb going out, the device's ack, its scene_ack, its hello after a
  // restart, its render announce and its log lines — and the browser gets
  // every move as an update_frame, so the frames list draws a bar.
  async function deployProgressOf(frameId: string) {
    const [row] = await db
      .select({ deployProgress: frames.deployProgress })
      .from(frames)
      .where(eq(frames.id, frameId));
    return row?.deployProgress as { kind?: string; stage?: string; status?: string; progress?: unknown } | null;
  }

  async function waitForStage(frameId: string, stage: string, status = "running") {
    return waitFor(async () => {
      const record = await deployProgressOf(frameId);
      return record?.stage === stage && record.status === status ? record : undefined;
    }, `deploy_progress at ${stage} (${status})`);
  }

  it("follows a scene push from the queue to the frame's first render, and ignores another set's ack", async () => {
    const { account, frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);
    const sessionToken = await createBrowserSession(account.id);
    const browser = await openBrowser(frame.id, sessionToken);

    const command = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "sum-push", scenes: [] },
      type: "set_scenes",
    });
    const queued = await deployProgressOf(frame.id);
    expect(queued).toMatchObject({ id: command?.id, kind: "cloud_scenes" });

    const pushed = await device.next((msg) => msg.type === "set_scenes", "set_scenes");
    await waitForStage(frame.id, "sending");
    device.send({ id: pushed.id, ok: true, type: "ack" });
    await waitForStage(frame.id, "loading");

    // A scene_ack for a set this push did not carry (a preview, an older
    // push) says nothing about this one.
    device.send({ checksum: "sum-other", id: randomUUID(), type: "scene_ack" });
    device.send({ checksum: "sum-push", id: randomUUID(), type: "scene_ack" });
    await waitForStage(frame.id, "rendering");

    device.send({ active_scene: "clock", id: randomUUID(), type: "render" });
    await waitForStage(frame.id, "done", "done");
    await browser.next((msg) => {
      if (msg.event !== "update_frame") {
        return false;
      }
      const record = (msg.data as Record<string, unknown>).deploy_progress as { status?: string } | null;
      return record?.status === "done";
    }, "update_frame with the finished bar");
    device.ws.close();
  });

  it("ends an ESP32 install that leaves the panel as it was at its scene_ack, and waits for a render otherwise", async () => {
    // The firmware renders a scenes_patch only when it touches the scene
    // showing: an install without activate rendered nothing, and the bar
    // waited at "rendering" until it went stale.
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { frameos_version: "2026.11.6", hardware: { platform: "esp32-s3" } });
    const a = { id: "a", name: "A", nodes: [] };
    const b = { id: "b", name: "B", nodes: [] };
    const first = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-1", scenes: [a] },
      type: "set_scenes",
    });
    const whole = await device.next((msg) => msg.id === first?.id, "the first push, whole");
    device.send({ id: whole.id, ok: true, type: "ack" });
    device.send({ active_scene: "a", checksum: "set-1", type: "scene_ack" });
    await waitFor(async () => {
      const [row] = await db.select().from(frames).where(eq(frames.id, frame.id));
      const showing = (row?.lastState as Record<string, unknown> | null)?.active_scene;
      return row?.scenesChecksum === "set-1" && showing === "a" ? row : undefined;
    }, "the frame holds set-1, showing a");

    // Install b: a patch that puts b and leaves a on the panel.
    const install = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-2", scenes: [a, b] },
      type: "set_scenes",
    });
    const patch = await device.next((msg) => msg.id === install?.id, "the install's patch");
    expect(patch.type).toBe("scenes_patch");
    expect(patch.put).toEqual([b]);
    device.send({ id: patch.id, ok: true, type: "ack" });
    await waitForStage(frame.id, "loading");
    device.send({ active_scene: "a", checksum: "set-2", type: "scene_ack" });
    await waitForStage(frame.id, "done", "done");

    // Install & activate c: shown now, so the bar waits for its render.
    const c = { id: "c", name: "C", nodes: [] };
    const shown = await enqueueFrameCommand(db, {
      frameId: frame.id,
      payload: { checksum: "set-3", scene_id: "c", scenes: [a, b, c] },
      type: "set_scenes",
    });
    const activate = await device.next((msg) => msg.id === shown?.id, "the activating patch");
    expect(activate.type).toBe("scenes_patch");
    device.send({ id: activate.id, ok: true, type: "ack" });
    device.send({ active_scene: "c", checksum: "set-3", type: "scene_ack" });
    await waitForStage(frame.id, "rendering");
    device.ws.close();
  });

  it("waits for the hello after a restart before it waits for the render", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey);

    await enqueueFrameCommand(db, { frameId: frame.id, ttlMs: 60_000, type: "restart_runtime" });
    const restart = await device.next((msg) => msg.type === "restart_runtime", "restart_runtime");
    device.send({ id: restart.id, ok: true, type: "ack" });
    await waitForStage(frame.id, "restarting");
    // A render from the runtime on its way out moves nothing.
    device.send({ active_scene: "clock", id: randomUUID(), type: "render" });
    device.ws.close();
    expect((await deployProgressOf(frame.id))?.stage).toBe("restarting");

    const back = await openDevice(token);
    await handshake(back, privateKey);
    await waitForStage(frame.id, "rendering");
    back.send({
      id: randomUUID(),
      logs: [{ payload: { event: "render:done", sceneId: "clock" } }],
      type: "log_batch",
    });
    await waitForStage(frame.id, "done", "done");
    back.ws.close();
  });

  it("reads an ESP32's ota lines into the bar's download", async () => {
    const { frame, privateKey, token } = await createFrameFixture();
    const device = await openDevice(token);
    await handshake(device, privateKey, { frameos_version: "2026.10.4", hardware: { platform: "esp32-s3" } });

    await enqueueFrameCommand(db, { frameId: frame.id, ttlMs: 60_000, type: "notify_update_available" });
    expect((await deployProgressOf(frame.id))?.kind).toBe("firmware");
    const notify = await device.next((msg) => msg.type === "notify_update_available", "notify");
    device.send({ id: notify.id, ok: true, type: "ack" });
    await waitForStage(frame.id, "downloading");

    device.send({
      id: randomUUID(),
      logs: [{ payload: { event: "ota:cloud", status: "progress", detail: "1048576/3233648", source: "esp32" } }],
      type: "log_batch",
    });
    const midway = await waitFor(async () => {
      const record = await deployProgressOf(frame.id);
      return record?.progress ? record : undefined;
    }, "download bytes on the bar");
    expect(midway.progress).toEqual({ current: 1048576, total: 3233648 });

    device.send({
      id: randomUUID(),
      logs: [{ payload: { event: "ota:cloud", status: "verified", detail: "rebooting", source: "esp32" } }],
      type: "log_batch",
    });
    await waitForStage(frame.id, "verified");
    device.ws.close();

    const rebooted = await openDevice(token);
    await handshake(rebooted, privateKey, { frameos_version: "2026.10.5", hardware: { platform: "esp32-s3" } });
    await waitForStage(frame.id, "rendering");
    rebooted.send({ active_scene: "clock", id: randomUUID(), type: "render" });
    await waitForStage(frame.id, "done", "done");
    rebooted.ws.close();
  });
});
