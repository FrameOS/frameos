import { afterEach, describe, expect, it } from "vitest";
import {
  getContactLanguages,
  getLegalEntity,
  getProcessors,
  isLegalEntityConfigured,
  placeholder,
  processors,
} from "./legal";

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FRAMEOS_LEGAL_")) {
      delete process.env[key];
    }
  }
});

describe("legal entity", () => {
  it("renders a visible placeholder rather than blank fields", () => {
    // A privacy policy with a quietly missing controller name is worse than
    // one that says out loud it is incomplete — the missing name is exactly
    // the part art. 13 requires, and the pages render a warning off this.
    const entity = getLegalEntity();
    expect(entity.name).toBe(placeholder);
    expect(entity.companyNumber).toBe(placeholder);
    expect(entity.address).toEqual([placeholder]);
    expect(isLegalEntityConfigured()).toBe(false);
  });

  it("splits a one-line address env var into lines", () => {
    process.env.FRAMEOS_LEGAL_ENTITY_ADDRESS = "Somestraat 1|1000 Brussels";

    expect(getLegalEntity().address).toEqual(["Somestraat 1", "1000 Brussels"]);
  });

  it("defaults the country to Belgium but lets a self-hoster override it", () => {
    expect(getLegalEntity().country).toBe("Belgium");

    process.env.FRAMEOS_LEGAL_ENTITY_COUNTRY = "Netherlands";
    expect(getLegalEntity().country).toBe("Netherlands");
  });

  it("leaves the optional D-U-N-S number out until it is set", () => {
    // Not a legal requirement, so no placeholder: the imprint hides the row.
    expect(getLegalEntity().dunsNumber).toBeUndefined();

    process.env.FRAMEOS_LEGAL_DUNS_NUMBER = " 123456789 ";
    expect(getLegalEntity().dunsNumber).toBe("123456789");
  });

  it("counts as configured once the entity name is set", () => {
    process.env.FRAMEOS_LEGAL_ENTITY_NAME = "Example Frames BV";

    expect(isLegalEntityConfigured()).toBe(true);
    expect(getLegalEntity().name).toBe("Example Frames BV");
  });

  it("says which languages the point of contact answers in", () => {
    // Digital Services Act arts. 11 and 12: printed on the imprint.
    expect(getContactLanguages()).toBe("English");

    process.env.FRAMEOS_LEGAL_CONTACT_LANGUAGES = "English and Dutch";
    expect(getContactLanguages()).toBe("English and Dutch");
  });
});

describe("processor list", () => {
  // This list IS the promise the privacy policy makes. A processor that
  // appears in the code but not here is a straightforward GDPR breach, so
  // keep the shape enforced and re-audit outbound hosts when adding one.
  it("describes every processor completely", () => {
    expect(processors.length).toBeGreaterThan(0);
    for (const processor of processors) {
      expect(processor.name).toBeTruthy();
      expect(processor.purpose).toBeTruthy();
      expect(processor.data).toBeTruthy();
      expect(processor.location).toBeTruthy();
      expect(processor.privacyUrl).toMatch(/^https:\/\//);
    }
  });

  it("names the analytics and email processors the code actually calls", () => {
    const names = processors.map((processor) => processor.name);
    expect(names.some((name) => name.includes("PostHog"))).toBe(true);
    expect(names.some((name) => name.includes("Postmark"))).toBe(true);
    expect(names.some((name) => name.includes("Hetzner"))).toBe(true);
  });

  const row = (name: string) => {
    const found = processors.find((processor) => processor.name.includes(name));
    expect(found, `${name} is not listed`).toBeDefined();
    return found!;
  };

  // The rows the 2026-12 audit found wrong or missing. Each said less than
  // the provider sees, which is the direction that matters.
  it("says Cloudflare carries every request and stores the files", () => {
    // Every hostname is a proxied Cloudflare record and the object store is
    // its R2 (docs/deployment.md): "No account data" was never true.
    const cloudflare = row("Cloudflare");
    expect(cloudflare.data).not.toMatch(/no account data/i);
    expect(cloudflare.data).toMatch(/everything you and your frames send/i);
    expect(cloudflare.data).toMatch(/photos/i);
    expect(cloudflare.purpose).toMatch(/stores the service's files/i);
  });

  it("says OpenAI gets a voice chat's recording", () => {
    // ai/voice.ts posts the PCM to /v1/audio/transcriptions.
    const openai = row("OpenAI");
    expect(openai.data).toMatch(/recording of what you said/i);
    expect(openai.purpose).toMatch(/voice chat/i);
  });

  it("lists Discord, where the notices are read, and what a notice may hold", () => {
    // PostHog workflows post the events of deployment.md "Operational
    // Notifications" there; never a name or an address
    // (signup-notifications.ts, the scene report route).
    const discord = row("Discord");
    expect(discord.data).toMatch(/never your email address/i);
    expect(row("PostHog").data).toMatch(/notices/i);
    // The "New store scenes" workflow announces a scene that goes public in
    // the public #new-scenes channel, with the name its publisher is shown
    // under in the store (activity-notifications.ts): the rows say so.
    expect(discord.purpose).toMatch(/public #new-scenes channel/);
    expect(discord.data).toMatch(/display name you published it under/i);
    expect(row("PostHog").data).toMatch(/display name a scene you made public/i);
  });

  it("lists Microsoft exactly when PhotoDNA scans the uploads", () => {
    // The row follows the switch that turns the scanner on
    // (photos/scan.ts), so setting the key cannot leave the policy behind.
    const names = (env: Record<string, string | undefined>) =>
      getProcessors(env).map((processor) => processor.name);

    expect(names({}).some((name) => name.includes("Microsoft"))).toBe(false);
    expect(names({ PHOTODNA_SUBSCRIPTION_KEY: "  " })).toEqual(names({}));
    const scanning = getProcessors({ PHOTODNA_SUBSCRIPTION_KEY: "key" });
    expect(scanning.map((processor) => processor.name)).toContain(
      "Microsoft (PhotoDNA)",
    );
    expect(scanning).toHaveLength(processors.length + 1);
    for (const processor of scanning) {
      expect(processor.privacyUrl).toMatch(/^https:\/\//);
    }
  });
});
