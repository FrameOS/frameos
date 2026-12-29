import { and, asc, eq, isNull, lt, sql } from "drizzle-orm";
import { aiUsageRecords, ledgerEntries } from "@frameos-cloud/db";
import { settleAiCredit } from "./ai-credit";
import { postEvent, type PostEventOptions } from "./kernel";
import {
  priceUsage,
  resolveModelPrice,
  splitProviderUsage,
  type TokenUsage,
} from "./pricing";
import { aiUsageEventType } from "./rules/ai-usage";
import { readBillingSettings, type MeteringMode } from "./settings";
import { withSubscriptionLock } from "./subscriptions";
import type { LedgerExecutor, PostedEntry } from "./types";

// Metering: the bridge between "a chat turn finished" and the ledger.
//
// The order of operations here is the whole design, and it is deliberately
// not the obvious one. The usage record is written and committed FIRST, on
// its own; only then is the ledger event posted. If the post fails — the
// database blipped, a rule threw, the process died between the two — the
// record survives with `event_id` NULL and the nightly sweep re-posts it.
// Posting is keyed on the turn id, so the sweep is a replay rather than a
// second charge: at-least-once delivery, exactly-once effect.
//
// The tempting alternative, one transaction around both, has the failure
// mode that matters: a ledger hiccup would roll back the measurement too,
// and the turn would then be invisible — unbilled AND uncounted, with
// nothing left anywhere to notice it by.

export type CredentialSource = "account" | "platform" | "shared";

export interface AiUsageInput {
  // The customer, when there is one. Anonymous surfaces (the public scene
  // converter on the platform key) legitimately have none.
  accountId?: string | null | undefined;
  chatId?: string | null | undefined;
  credentialSource: CredentialSource;
  model: string;
  // When the tokens were burned, not when this ran. Drives which price row
  // applies and which period the revenue lands in.
  occurredAt?: Date | undefined;
  rounds?: number | undefined;
  // Where in the product the client says the turn came from ("editor",
  // "frame", "store"). Display only — nothing may price on it, because the
  // client chooses it. The gate's surface is what decides billing.
  context?: string | null | undefined;
  // Which product surface spent the tokens: "scene_chat", "app_chat",
  // "scene_convert", "store_classify", ... The SERVER's name for the route,
  // never a value a client sent: an absorbed surface is free and uncapped,
  // so a client-chosen surface was free AI (§9.2 item 1).
  surface?: string | null | undefined;
  // The turn's id, and the idempotency handle. One row per turn, forever.
  turnId: string;
  // As the provider reported it: `inputTokens` still INCLUDING the cached
  // reads and the cache writes. splitProviderUsage does the separating.
  usage: {
    cacheWriteTokens?: number | undefined;
    cachedInputTokens?: number | undefined;
    inputTokens?: number | undefined;
    outputTokens?: number | undefined;
    reasoningTokens?: number | undefined;
  };
}

export interface AiUsageRecord {
  accountId: string | null;
  costMicros: bigint;
  currency: string;
  eventId: string | null;
  id: string;
  meteringMode: MeteringMode;
  model: string;
  priceMicros: bigint;
  turnId: string;
  usage: TokenUsage;
}

export interface RecordAiUsageResult {
  // The entries the post produced, empty when nothing was posted.
  entries: PostedEntry[];
  // Set when the post failed; the record still exists and the sweep owns it.
  postError?: unknown;
  posted: boolean;
  record: AiUsageRecord;
  // True when this turn had already been metered and nothing was written.
  replayed: boolean;
}

export interface RecordAiUsageOptions extends PostEventOptions {
  env?: Record<string, string | undefined> | undefined;
  // Post inline (the default). The nightly sweep passes false when it only
  // wants the record written.
  post?: boolean | undefined;
}

// Surfaces whose cost the platform absorbs on purpose, whichever of OUR keys
// paid for it: they book as COGS and are billed to nobody, ever. Scene
// conversion is here because it is our own migration off the legacy compiled
// path — we asked people to convert, so we pay for the conversion. Store
// classification (at publish and at recategorize) is our moderation and
// curation cost: the publisher did not ask for a model call, so it neither
// bills them nor eats their daily cap. Phase 3 turns platform-key turns into
// revenue; an absorbed surface stays a pure cost line through that change,
// which is the point of naming it here rather than relying on nobody wiring
// the billable key into those routes.
//
// THE list. The cap invariant and the account page both read it from here;
// there used to be three copies and they disagreed (§9.2 item 7).
export const absorbedSurfaces: readonly string[] = [
  "scene_convert",
  "store_classify",
  "store_recategorize",
];

export function surfaceIsAbsorbed(surface: string | null | undefined): boolean {
  return typeof surface === "string" && absorbedSurfaces.includes(surface);
}

// Who pays the provider decides both numbers. The customer's own key costs
// us nothing and is charged nothing — we still keep the record, because
// "how much AI is this account using" is a question worth answering whoever
// paid for it. "shared" is the free allowance on the operator's keys: a real
// cost we absorb, booked as COGS, billed to nobody. "platform" is the same
// keys past the allowance, paid for by the customer (ai-credit.ts) — except
// on an absorbed surface, which is a cost and never a charge.
function billing(
  source: CredentialSource,
  surface: string | null | undefined,
): { billable: boolean; ours: boolean } {
  return {
    billable: source === "platform" && !surfaceIsAbsorbed(surface),
    ours: source === "platform" || source === "shared",
  };
}

export async function recordAiUsage(
  db: LedgerExecutor,
  input: AiUsageInput,
  options: RecordAiUsageOptions = {},
): Promise<RecordAiUsageResult> {
  const occurredAt = input.occurredAt ?? new Date();
  const settings = await readBillingSettings(db, options.env);
  const { billable, ours } = billing(input.credentialSource, input.surface);
  const usage = splitProviderUsage(input.usage);
  const price = await resolveModelPrice(db, input.model, occurredAt);
  // One margin for everybody, the free allowance included (settings.ts). It is
  // snapshotted into the record, so changing it is never retroactive.
  const { marginBasisPoints } = settings;
  const priced = priceUsage({
    billable,
    marginBasisPoints,
    price,
    usage,
  });
  // A turn on someone else's key costs us nothing, whatever it burned.
  const costMicros = ours ? priced.costMicros : 0n;
  const priceMicros = billable ? priced.priceMicros : 0n;

  const [inserted] = await db
    .insert(aiUsageRecords)
    .values({
      accountId: input.accountId ?? null,
      cacheWriteTokens: usage.cacheWriteTokens,
      cachedInputTokens: usage.cachedInputTokens,
      chatId: input.chatId ?? null,
      context: input.context ?? null,
      costMicros,
      credentialSource: input.credentialSource,
      currency: priced.currency,
      inputTokens: usage.inputTokens,
      meteringMode: settings.meteringMode,
      model: input.model,
      occurredAt,
      outputTokens: usage.outputTokens,
      priceMicros,
      pricing: priced.snapshot,
      reasoningTokens: usage.reasoningTokens,
      rounds: input.rounds ?? 0,
      surface: input.surface ?? null,
      turnId: input.turnId,
    })
    .onConflictDoNothing({ target: aiUsageRecords.turnId })
    .returning();

  if (!inserted) {
    // The turn was already metered: a retried onFinish, a resumed turn that
    // finished twice. Return what is on record rather than a second row.
    const existing = await loadRecordByTurn(db, input.turnId);
    return {
      entries: [],
      // Boolean(), not `!== null`: an existing row this call could not read
      // back has no event id to report either.
      posted: Boolean(existing?.eventId),
      record: existing ?? emptyRecord(input.turnId, priced.currency),
      replayed: true,
    };
  }

  const record = toRecord(inserted);
  if (options.post === false || !shouldPost(record)) {
    return { entries: [], posted: false, record, replayed: false };
  }

  try {
    const { entries, eventId } = await postUsageRecord(db, inserted, options);
    return { entries, posted: true, record: { ...record, eventId }, replayed: false };
  } catch (error) {
    // The measurement stands; the books catch up on the next sweep.
    return { entries: [], postError: error, posted: false, record, replayed: false };
  }
}

// Whether this record belongs in the journal at all: live mode, and money
// actually moved. Shadow rows and own-key turns are measurement, not
// accounting, and the sweep must leave both alone forever.
function shouldPost(record: {
  costMicros: bigint;
  meteringMode: string;
  priceMicros: bigint;
}): boolean {
  return (
    record.meteringMode === "live" &&
    (record.costMicros > 0n || record.priceMicros > 0n)
  );
}

type UsageRow = typeof aiUsageRecords.$inferSelect;

// Post one record's entries and stamp the event back onto it. Idempotent
// twice over: the kernel replays on the turn key, and the stamp is a plain
// update that a second run repeats harmlessly.
export async function postUsageRecord(
  db: LedgerExecutor,
  row: UsageRow,
  options: PostEventOptions = {},
): Promise<{ entries: PostedEntry[]; eventId: string }> {
  const { accountId } = row;
  if (!accountId || row.priceMicros === 0n) {
    return postUsageEvent(db, row, options);
  }
  // A charge draws on the customer's prepaid balance in the same breath, so
  // what is owed is never more than what is unpaid.
  return withSubscriptionLock(db, accountId, async (tx) => {
    const posted = await postUsageEvent(tx, row, options);
    await settleAiCredit(tx, accountId, { occurredAt: row.occurredAt });
    return posted;
  });
}

async function postUsageEvent(
  db: LedgerExecutor,
  row: UsageRow,
  options: PostEventOptions,
): Promise<{ entries: PostedEntry[]; eventId: string }> {
  const result = await postEvent(
    db,
    {
      accountId: row.accountId,
      eventType: aiUsageEventType,
      idempotencyKey: `turn:${row.turnId}`,
      occurredAt: row.occurredAt,
      payload: {
        // Amounts travel as decimal strings: jsonb has one number type and
        // it loses integers above 2^53 (money.ts says why).
        costMicros: row.costMicros.toString(),
        credentialSource: row.credentialSource,
        model: row.model,
        priceMicros: row.priceMicros.toString(),
        pricing: row.pricing,
        rounds: row.rounds,
        surface: row.surface,
        tokens: {
          cacheWrite: row.cacheWriteTokens,
          cachedInput: row.cachedInputTokens,
          input: row.inputTokens,
          output: row.outputTokens,
          reasoning: row.reasoningTokens,
        },
        usageRecordId: row.id,
      },
      source: "metering",
      sourceRef: row.turnId,
    },
    options,
  );

  await db
    .update(aiUsageRecords)
    .set({ eventId: result.event.id })
    .where(eq(aiUsageRecords.id, row.id));

  return { entries: result.entries, eventId: result.event.id };
}

export interface SweepResult {
  failures: { error: unknown; turnId: string }[];
  posted: number;
  scanned: number;
}

// The nightly catch-up: every live billable record whose entries never
// landed. Oldest first, in batches, until the queue is empty — a backlog
// bigger than one batch used to be left for tomorrow, and tomorrow's batch
// was the same size, so it never drained (§9.2 item 18).
//
// Each batch starts after the last row the one before it read, so a record
// is tried at most once a night. Restarting from the head of the queue
// (which a failed row never leaves) re-tried and re-reported the same
// failures every batch, and a head of `limit` rows that fail every time
// stopped the sweep before it reached anything behind them (the 2026-09-09
// review). A row that keeps failing is tried again tomorrow and reported
// again: the nightly reports, it does not decide a record is beyond saving.
// `maxBatches` bounds a night's work.
export async function sweepUnpostedUsage(
  db: LedgerExecutor,
  options: PostEventOptions & {
    limit?: number | undefined;
    maxBatches?: number | undefined;
    // Grace period: a record written seconds ago may still be mid-post in
    // the request that made it.
    olderThan?: Date | undefined;
  } = {},
): Promise<SweepResult> {
  const olderThan = options.olderThan ?? new Date(Date.now() - 5 * 60 * 1000);
  const limit = options.limit ?? 500;
  const result: SweepResult = { failures: [], posted: 0, scanned: 0 };
  // The cursor is the last row's id, compared through the row itself:
  // created_at has microseconds and a JS Date does not, so a timestamp
  // carried out of the database and back would land before the row it came
  // from and read it again.
  let after: string | null = null;
  for (let batch = 0; batch < (options.maxBatches ?? 50); batch += 1) {
    const rows: UsageRow[] = await db
      .select()
      .from(aiUsageRecords)
      .where(
        and(
          isNull(aiUsageRecords.eventId),
          eq(aiUsageRecords.meteringMode, "live"),
          lt(aiUsageRecords.createdAt, olderThan),
          sql`(${aiUsageRecords.costMicros} > 0 or ${aiUsageRecords.priceMicros} > 0)`,
          after === null
            ? undefined
            : sql`(${aiUsageRecords.createdAt}, ${aiUsageRecords.id}) > (select created_at, id from ai_usage_records where id = ${after})`,
        ),
      )
      .orderBy(asc(aiUsageRecords.createdAt), asc(aiUsageRecords.id))
      .limit(limit);
    result.scanned += rows.length;

    for (const row of rows) {
      try {
        await postUsageRecord(db, row, options);
        result.posted += 1;
      } catch (error) {
        // One poisonous record must not stop the rest of the night's work.
        result.failures.push({ error, turnId: row.turnId });
      }
    }
    const last = rows.at(-1);
    if (rows.length < limit || !last) {
      break;
    }
    after = last.id;
  }
  return result;
}

// A reversed charge is a turn the customer no longer owes for. The journal
// says so (the reversal entry mirrors the charge); this makes the metering
// subledger say so too, so the account page and the daily cap — which read
// `ai_usage_records`, not postings, because they must work in shadow mode —
// stop counting it. Called after the reversal posts; idempotent, and a
// no-op for any entry that is not an ai_usage_charge.
export async function markUsageRecordsCredited(
  db: LedgerExecutor,
  reversedEntryId: string,
  at: Date = new Date(),
): Promise<number> {
  const [entry] = await db
    .select({ entryType: ledgerEntries.entryType, eventId: ledgerEntries.eventId })
    .from(ledgerEntries)
    .where(eq(ledgerEntries.id, reversedEntryId))
    .limit(1);
  if (!entry || entry.entryType !== "ai_usage_charge") {
    return 0;
  }
  const updated = await db
    .update(aiUsageRecords)
    .set({ creditedAt: at })
    .where(
      and(eq(aiUsageRecords.eventId, entry.eventId), isNull(aiUsageRecords.creditedAt)),
    )
    .returning({ accountId: aiUsageRecords.accountId, id: aiUsageRecords.id });
  for (const { accountId } of updated) {
    if (accountId) {
      // What had been paid for it goes back to the balance.
      await settleAiCredit(db, accountId);
    }
  }
  return updated.length;
}

async function loadRecordByTurn(
  db: LedgerExecutor,
  turnId: string,
): Promise<AiUsageRecord | undefined> {
  const [row] = await db
    .select()
    .from(aiUsageRecords)
    .where(eq(aiUsageRecords.turnId, turnId))
    .limit(1);
  return row ? toRecord(row) : undefined;
}

function toRecord(row: UsageRow): AiUsageRecord {
  return {
    accountId: row.accountId,
    costMicros: row.costMicros,
    currency: row.currency,
    eventId: row.eventId,
    id: row.id,
    meteringMode: row.meteringMode === "live" ? "live" : "shadow",
    model: row.model,
    priceMicros: row.priceMicros,
    turnId: row.turnId,
    usage: {
      cacheWriteTokens: row.cacheWriteTokens,
      cachedInputTokens: row.cachedInputTokens,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
    },
  };
}

// A replay that could not read the row back — the record exists, this call
// just lost the race to see it. Shaped so callers never branch on undefined.
function emptyRecord(turnId: string, currency: string): AiUsageRecord {
  return {
    accountId: null,
    costMicros: 0n,
    currency,
    eventId: null,
    id: "",
    meteringMode: "shadow",
    model: "",
    priceMicros: 0n,
    turnId,
    usage: {
      cacheWriteTokens: 0,
      cachedInputTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
  };
}
