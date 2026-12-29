// The operator's legal identity, and the list of processors that see user
// data. Both are facts about the deployment, not about the code, so they come
// from the environment — a self-hoster running this AGPL codebase must not
// end up publishing FrameOS's company details as their own imprint.
//
// Anything unset renders as a visible "[TO BE COMPLETED]" marker rather than
// silently disappearing. A privacy policy with a quietly missing controller
// name is worse than one that says out loud it is incomplete: the missing
// name is exactly the part the law requires.

import { activePhotoScanners } from "./photos/scan";

export const placeholder = "[TO BE COMPLETED]";

function entityValue(name: string) {
  return process.env[name]?.trim() || placeholder;
}

function optionalEntityValue(name: string) {
  return process.env[name]?.trim() || undefined;
}

export type LegalEntity = {
  /** Free-form postal address, one array entry per line. */
  address: string[];
  /** Belgian KBO/BCE enterprise number. */
  companyNumber: string;
  country: string;
  /** Where data-protection and legal notices should be sent. */
  contactEmail: string;
  /**
   * Dun & Bradstreet D-U-N-S number. Optional: no law asks for it, so an
   * unset one is left off the imprint rather than shown as a placeholder.
   */
  dunsNumber?: string | undefined;
  /** Legal form + name, e.g. "Example Frames BV". */
  name: string;
  /** Natural person(s) representing the company. */
  representative: string;
  vatNumber: string;
};

export function getLegalEntity(): LegalEntity {
  const address = process.env.FRAMEOS_LEGAL_ENTITY_ADDRESS?.trim();
  return {
    // Newline or "|" separated so a single env var can hold a postal address.
    address: address
      ? address
          .split(/\r?\n|\|/)
          .map((line) => line.trim())
          .filter(Boolean)
      : [placeholder],
    companyNumber: entityValue("FRAMEOS_LEGAL_COMPANY_NUMBER"),
    contactEmail: entityValue("FRAMEOS_LEGAL_CONTACT_EMAIL"),
    country: process.env.FRAMEOS_LEGAL_ENTITY_COUNTRY?.trim() || "Belgium",
    dunsNumber: optionalEntityValue("FRAMEOS_LEGAL_DUNS_NUMBER"),
    name: entityValue("FRAMEOS_LEGAL_ENTITY_NAME"),
    representative: entityValue("FRAMEOS_LEGAL_REPRESENTATIVE"),
    vatNumber: entityValue("FRAMEOS_LEGAL_VAT_NUMBER"),
  };
}

// Where a person writes to ask for more quota or help. FRAMEOS_SUPPORT_EMAIL
// when set; otherwise contact@ on the legal contact's domain, because the
// legal address is for notices, not for "can I have more frames".
export function getSupportEmail(): string {
  const configured = process.env.FRAMEOS_SUPPORT_EMAIL?.trim();
  if (configured) {
    return configured;
  }
  const legal = process.env.FRAMEOS_LEGAL_CONTACT_EMAIL?.trim() ?? "";
  const at = legal.indexOf("@");
  return at > 0 ? `contact@${legal.slice(at + 1)}` : "";
}

export function isLegalEntityConfigured() {
  return Boolean(process.env.FRAMEOS_LEGAL_ENTITY_NAME?.trim());
}

// Where a data subject complains. Belgium by default, matching the default
// establishment; a deployment in another member state overrides it.
export function getSupervisoryAuthority() {
  return {
    name:
      optionalEntityValue("FRAMEOS_LEGAL_SUPERVISORY_AUTHORITY") ??
      "Belgian Data Protection Authority (Gegevensbeschermingsautoriteit / Autorité de protection des données)",
    url:
      optionalEntityValue("FRAMEOS_LEGAL_SUPERVISORY_AUTHORITY_URL") ??
      "https://www.dataprotectionauthority.be/",
  };
}

// The languages the contact address is answered in. The Digital Services
// Act (arts. 11 and 12) has a hosting service name them beside its point of
// contact, and one must be an official language of the country it is
// established in: set this to what the operator can really answer in.
export function getContactLanguages(): string {
  return optionalEntityValue("FRAMEOS_LEGAL_CONTACT_LANGUAGES") ?? "English";
}

export type Processor = {
  /** What it does for us, in plain language. */
  purpose: string;
  data: string;
  location: string;
  name: string;
  /** True when the processor only runs if an optional feature is enabled. */
  optional?: boolean;
  privacyUrl: string;
};

// Every third party that can see personal data, audited against the code:
// grep for outbound hosts in apps/auth-web and apps/frame-hub, and read what
// stands between a visitor and the origin (docs/deployment.md, "DNS and
// Reverse Proxy" and "Object Storage"). Keep this list in step with both — it
// is the promise the privacy policy makes, and a processor added in code but
// not here is a straightforward GDPR breach. So is new data sent to one that
// is listed: the 2026-12 audit found Cloudflare described as seeing "no
// account data" while every request went through its proxy and every stored
// file sat in its R2, and OpenAI's row without the voice chat's recordings.
// The record of processing (cloud/docs/records-of-processing.md) repeats
// this list with what each contract is; change the two together.
//
// Stripe takes the payments for paid plans (docs/billing.md). It is listed
// as optional: it only ever hears of someone who buys a plan, which the
// privacy page's "Paying for a plan" says, with Stripe's own controller role.
//
// Discord is where the operator reads the notices of
// docs/deployment.md "Operational Notifications": PostHog workflows post
// them, auth-web never talks to Discord. A notice holds what its event holds,
// so no event names a person: no name, no email address
// (signup-notifications.ts is the rule; the scene report follows it). One
// workflow posts in public: a scene that goes public is announced in the
// FrameOS Discord's #new-scenes by its name, its store link and the display
// name it is published under, which its store page shows anyway
// (activity-notifications.ts).
export const processors: Processor[] = [
  {
    data: "Everything you store: account, frames, scenes, uploaded files, backups. In the server's memory alone: files on their way to a frame through upload.frameos.net.",
    location: "Germany (EU)",
    name: "Hetzner Online GmbH",
    privacyUrl: "https://www.hetzner.com/legal/privacy-policy/",
    purpose: "Hosting of the servers and the encrypted off-site backups.",
  },
  {
    data: "In transit: your IP address and everything you and your frames send to the service and get back, files sent to a frame through upload.frameos.net included. At rest: scene files and pictures, snapshots of what your frames show, and your photos.",
    location: "Global network",
    name: "Cloudflare",
    privacyUrl: "https://www.cloudflare.com/privacypolicy/",
    purpose:
      "The network in front of the service: every request reaches our servers through it, which keeps attacks off them. It also stores the service's files, delivers the public ones, and runs the anti-abuse check on the signup and password-reset forms.",
  },
  {
    data: "If you accepted analytics: pages visited, clicks, and error reports from your browser. Never page URLs that contain a token, and never element attributes. Whatever you answered: error reports from our servers and the notices described under “Notices to us”, under an identifier for your account and without your name or email address, but for the display name a scene you made public is announced under.",
    location: "EU region (eu.i.posthog.com)",
    name: "PostHog",
    privacyUrl: "https://posthog.com/privacy",
    purpose:
      "Product analytics and error tracking (how the service is used and what breaks), and passing on the notices we get about events in the service.",
  },
  {
    data: "What a notice holds: an identifier for your account, the name of a frame or a scene, a plan and what was paid for it. Never your email address, and your name only where the store shows it already: a scene you made public is announced in a public channel by its name, the link to its store page and the display name you published it under.",
    location: "United States",
    name: "Discord",
    privacyUrl: "https://discord.com/privacy",
    purpose:
      "The private channel where we read the notices described under “Notices to us”, and the public #new-scenes channel where a scene that goes public is announced.",
  },
  {
    data: "Your email address and the message body.",
    location: "United States",
    name: "Postmark (ActiveCampaign)",
    privacyUrl: "https://postmarkapp.com/eu-privacy",
    purpose:
      "Sending account email: address verification, password resets, security notices, and the confirmation of a withdrawal from a paid plan.",
  },
  {
    data: "Your email address, name, billing address, VAT number and card, the plan you buy, the amounts you pay for AI and an identifier for your account.",
    location: "Ireland (EU) and the United States",
    name: "Stripe Payments Europe, Limited",
    optional: true,
    privacyUrl: "https://stripe.com/privacy",
    purpose: "Taking payments for paid plans and for AI use, the invoices and receipts, and working out the VAT. Only if you buy a plan.",
  },
  {
    data: "The text and images you submit for publication. In an AI chat: what you type, the scene you are working on, pictures of how it renders, and the name, panel and scene list of the frame it is for. In a voice chat: the recording of what you said, and the words and buttons on the frame's screen as you said it.",
    location: "United States",
    name: "OpenAI",
    optional: true,
    privacyUrl: "https://openai.com/policies/privacy-policy",
    purpose:
      "Moderating and categorising scenes published to the Scene Store, answering AI chat requests you start, turning what you say to a frame's voice chat into text, and working out what you meant by it.",
  },
  {
    data: "In an AI chat that runs on a Claude model: what you type, the scene you are working on, pictures of how it renders, and the name, panel and scene list of the frame it is for. In a voice chat: the same, with what you said as text. Never the recording.",
    location: "United States",
    name: "Anthropic",
    optional: true,
    privacyUrl: "https://www.anthropic.com/legal/privacy",
    purpose: "Answering AI chat requests you start, when the chat model is one of Anthropic's (Claude).",
  },
  {
    data: "Your Google account identifier and email address.",
    location: "United States",
    name: "Google",
    optional: true,
    privacyUrl: "https://policies.google.com/privacy",
    purpose:
      "Sign-in with Google — only if you choose that button instead of a password.",
  },
  {
    data: "Your Apple ID's identifier for FrameOS, your email address (or the private relay address Apple makes for you), and your name the first time.",
    location: "United States",
    name: "Apple",
    optional: true,
    privacyUrl: "https://www.apple.com/legal/privacy/",
    purpose:
      "Sign in with Apple, only if you choose that button instead of a password.",
  },
];

// Microsoft sees a copy of every uploaded photo, but only on a deployment
// that scans with PhotoDNA (photos/scan.ts). Listed by the same switch that
// turns the scanner on, so setting the key cannot leave the policy behind.
export const photoDnaProcessor: Processor = {
  data: "A small copy of each photo you upload.",
  location: "United States",
  name: "Microsoft (PhotoDNA)",
  optional: true,
  privacyUrl: "https://privacy.microsoft.com/privacystatement",
  purpose:
    "Checking every uploaded photo against known child sexual abuse material before it is stored.",
};

/** The processors of this deployment: the list above, plus the ones a
 * setting switches on. What the privacy policy prints. */
export function getProcessors(
  env: Record<string, string | undefined> = process.env,
): Processor[] {
  return activePhotoScanners(env).includes("photodna")
    ? [...processors, photoDnaProcessor]
    : processors;
}
