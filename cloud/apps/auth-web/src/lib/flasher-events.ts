// What a browser flash counts (cloud/docs/flasher.md "What is counted"):
// anonymous events flash.frameos.net, and the cloud workspace's own flashers,
// send to /api/flasher/events, passed on to PostHog. They store nothing on
// the device, so an event names no person, even from a signed-in page: a
// visit id that lives only in the page's memory, and facts about the board
// and the run. Anything else is dropped here: an
// event the page does not send, a property not on these lists, a value that
// is not one of its kind.

export const flasherEventNames = [
  "flasher opened",
  "flasher flash started",
  "flasher flash finished",
  "flasher tool used",
] as const;

export type FlasherEventName = (typeof flasherEventNames)[number];

// Properties that are one of a few words.
const choices: Record<string, readonly string[]> = {
  // How the page was reached: on its own, opened by a backend's USB card, or
  // as the cloud's own copy (cloud/docs/flasher.md "Inside FrameOS Cloud").
  entry: ["page", "bridge", "cloud"],
  // What it was doing: a standalone frame, a backend's job, a setup file;
  // or on FrameOS Cloud, a board added (Add frame), a frame's board flashed
  // again ("Redeploy to this board"), a frame's USB card's update.
  mode: ["standalone", "bridge", "file", "enroll", "relink", "workspace"],
  kind: ["setup", "update", "provision"],
  outcome: ["done", "written", "failed", "cancelled"],
  usb: ["yes", "blocked", "no"],
  // `link`: a board that already runs FrameOS added to an account, no flash.
  tool: ["connect", "wifi", "restart", "link"],
  // The set of scenes picked: a preset, or "hand" for one picked by hand.
  preset: ["best", "apps", "starter", "interactive", "paper", "everything", "store", "hand"],
};

// Catalog keys and chip names (a board preset, a panel, esp32-s3, 16MB).
const keys = ["board", "panel", "platform", "flash_size"] as const;
const keyPattern = /^[A-Za-z0-9._-]{1,64}$/;

// Counts and durations.
const numbers = ["scenes", "scene_bytes", "seconds"] as const;
const maxNumber = 1_000_000_000;

// `cloud`: the flasher's page added the frame to a FrameOS Cloud account
// (cloud/docs/flasher.md "Inside FrameOS Cloud"). Whether, never whose: the
// event still names no person.
const flags = ["board_from_link", "cloud"] as const;

const visitPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface FlasherEvent {
  event: FlasherEventName;
  visit: string;
  properties: Record<string, string | number | boolean>;
}

/** The event in `body` as the page sent it, or null when it is not one. */
export function parseFlasherEvent(body: unknown): FlasherEvent | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return null;
  }
  const { event, visit, properties } = body as Record<string, unknown>;
  if (typeof event !== "string" || !(flasherEventNames as readonly string[]).includes(event)) {
    return null;
  }
  if (typeof visit !== "string" || !visitPattern.test(visit)) {
    return null;
  }
  const given =
    properties && typeof properties === "object" && !Array.isArray(properties)
      ? (properties as Record<string, unknown>)
      : {};
  const kept: FlasherEvent["properties"] = {};
  for (const [name, allowed] of Object.entries(choices)) {
    const value = given[name];
    if (typeof value === "string" && allowed.includes(value)) {
      kept[name] = value;
    }
  }
  for (const name of keys) {
    const value = given[name];
    if (typeof value === "string" && keyPattern.test(value)) {
      kept[name] = value;
    }
  }
  for (const name of numbers) {
    const value = given[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= maxNumber) {
      kept[name] = Math.round(value);
    }
  }
  for (const name of flags) {
    const value = given[name];
    if (typeof value === "boolean") {
      kept[name] = value;
    }
  }
  return { event: event as FlasherEventName, visit, properties: kept };
}
