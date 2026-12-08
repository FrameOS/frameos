import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyNewCloudUser } from "./signup-notifications";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  delete process.env.NEXT_PUBLIC_POSTHOG_HOST;
  delete process.env.FRAMEOS_CLOUD_APP_URL;
});

describe("notifyNewCloudUser", () => {
  const input = { accountId: "acc-1", provider: "password" };

  it("does nothing when PostHog is not configured", async () => {
    await notifyNewCloudUser(input);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The whole event, so that a name or an address cannot come back as one
  // more property: the notice reaches a Discord channel, and the privacy
  // page says it names nobody. The admin link is how an operator sees who.
  it("captures a signup event keyed on the account id, naming nobody", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://ph.example";
    process.env.FRAMEOS_CLOUD_APP_URL = "https://cloud.example";
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));

    await notifyNewCloudUser(input);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://ph.example/capture/");
    expect(JSON.parse(String(init?.body))).toEqual({
      api_key: "phc_test",
      distinct_id: "acc-1",
      event: "cloud user signed up",
      properties: {
        $lib: "frameos-cloud-auth-web",
        admin_url: "https://cloud.example/admin/billing/customers?account=acc-1",
        provider: "password",
      },
    });
  });

  it("never throws", async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    fetchMock.mockRejectedValue(new Error("network down"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(notifyNewCloudUser(input)).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});
