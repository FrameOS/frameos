import { asc, eq, sql } from "drizzle-orm";
import { ledgerAccountGroups, ledgerAccounts } from "@frameos-cloud/db";
import { describeAccountCode } from "./chart";
import {
  LedgerError,
  type LedgerAccountType,
  type LedgerExecutor,
  type PostingDirection,
} from "./types";

// Books somebody can actually read. Every function here is a query over the
// same postings the kernel wrote — there is no second store, no derived
// report table, and no nightly rollup, which is what makes a number on the
// admin page debuggable by drilling into it rather than by re-deriving it.
//
// All of it reads from `ledger_postings` rather than from `ledger_balances`,
// with one exception: the two customer totals in `dailySummary` come off the
// cache, because summing every customer's postings nightly is the one query
// here that would not stay cheap. The cache exists to make the spend gate
// fast on one account; a report that trusted it would be a report that
// cannot notice the cache is wrong, and noticing that is invariant 3's whole
// job — which is why the two cached totals sit next to a check that proves
// the cache every night.

export interface TrialBalanceRow {
  accountCode: string;
  balanceMicros: bigint;
  cachedBalanceMicros: bigint;
  creditMicros: bigint;
  currency: string;
  debitMicros: bigint;
  groupCode: string | null;
  groupName: string | null;
  ledgerAccountId: string;
  normalSide: PostingDirection;
  ownerAccountId: string | null;
  type: LedgerAccountType;
}

export interface TrialBalance {
  // The equality that has to hold. Shown rather than asserted: a trial
  // balance whose two totals differ is the single most useful thing an
  // accounting page can tell you, and hiding it behind a passing test would
  // be the wrong place to find out.
  balanced: boolean;
  currency: string;
  rows: TrialBalanceRow[];
  totalCreditMicros: bigint;
  totalDebitMicros: bigint;
}

// Every account with its debit and credit totals, grouped for reporting.
// Accounts that have never been posted to are included at zero: an empty row
// is information ("nothing has ever hit refunds payable"), and a chart with
// holes in it is harder to trust than one full of zeroes.
export async function trialBalance(
  db: LedgerExecutor,
  options: { currency?: string | undefined } = {},
): Promise<TrialBalance> {
  const currency = options.currency ?? "USD";
  const rows = await db.execute<{
    balance: string;
    cached: string;
    code: string;
    credits: string;
    debits: string;
    group_code: string | null;
    group_name: string | null;
    id: string;
    normal_side: string;
    owner_account_id: string | null;
    type: string;
  }>(sql`
    select a.id::text as id,
           a.code,
           a.type,
           a.normal_side,
           a.owner_account_id::text as owner_account_id,
           g.code as group_code,
           g.name as group_name,
           coalesce(b.balance_micros, 0)::text as cached,
           coalesce(sum(case when p.direction = 'debit' then p.amount_micros else 0 end), 0)::text as debits,
           coalesce(sum(case when p.direction = 'credit' then p.amount_micros else 0 end), 0)::text as credits,
           coalesce(sum(case when p.direction = a.normal_side
                             then p.amount_micros else -p.amount_micros end), 0)::text as balance
      from ledger_accounts a
      left join ledger_account_groups g on g.id = a.group_id
      left join ledger_balances b on b.ledger_account_id = a.id
      left join ledger_postings p
             on p.ledger_account_id = a.id and p.currency = ${currency}
     where a.currency = ${currency}
     group by a.id, a.code, a.type, a.normal_side, a.owner_account_id, g.code, g.name, g.sort_order, b.balance_micros
     order by g.sort_order nulls last, a.code
  `);

  const mapped: TrialBalanceRow[] = rows.map((row) => ({
      accountCode: row.code,
      balanceMicros: BigInt(row.balance),
      cachedBalanceMicros: BigInt(row.cached),
      creditMicros: BigInt(row.credits),
      currency,
      debitMicros: BigInt(row.debits),
      groupCode: row.group_code,
      groupName: row.group_name,
      ledgerAccountId: row.id,
      normalSide: row.normal_side as PostingDirection,
    ownerAccountId: row.owner_account_id,
    type: row.type as LedgerAccountType,
  }));

  const totalDebitMicros = mapped.reduce((sum, row) => sum + row.debitMicros, 0n);
  const totalCreditMicros = mapped.reduce((sum, row) => sum + row.creditMicros, 0n);
  return {
    balanced: totalDebitMicros === totalCreditMicros,
    currency,
    rows: mapped,
    totalCreditMicros,
    totalDebitMicros,
  };
}

export interface JournalPosting {
  accountCode: string;
  amountMicros: bigint;
  currency: string;
  direction: PostingDirection;
  ownerAccountId: string | null;
}

export interface JournalEntry {
  description: string;
  entryType: string;
  eventId: string;
  eventIdempotencyKey: string;
  eventSource: string;
  eventType: string;
  externalRef: string | null;
  id: string;
  metadata: Record<string, unknown>;
  occurredAt: Date;
  postedAt: Date;
  postings: JournalPosting[];
  reversedByEntryId: string | null;
  reversesEntryId: string | null;
  ruleVersion: number;
}

export interface JournalFilter {
  accountCode?: string | undefined;
  before?: Date | undefined;
  entryType?: string | undefined;
  eventId?: string | undefined;
  limit?: number | undefined;
  ownerAccountId?: string | undefined;
  since?: Date | undefined;
}

// The journal, newest first, with every leg. One query for the headers and
// one for their postings rather than a join that would multiply the headers
// by their legs and need de-duplicating in TypeScript.
export async function listJournalEntries(
  db: LedgerExecutor,
  filter: JournalFilter = {},
): Promise<JournalEntry[]> {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
  const headers = await db.execute<{
    description: string;
    entry_type: string;
    event_id: string;
    event_source: string;
    event_type: string;
    external_ref: string | null;
    id: string;
    idempotency_key: string;
    metadata: Record<string, unknown> | null;
    occurred_at: string;
    posted_at: string;
    reversed_by: string | null;
    reverses_entry_id: string | null;
    rule_version: number;
  }>(sql`
    select l.id::text as id,
           l.entry_type,
           l.rule_version,
           l.description,
           l.occurred_at,
           l.posted_at,
           l.external_ref,
           l.metadata,
           l.reverses_entry_id::text as reverses_entry_id,
           r.id::text as reversed_by,
           e.id::text as event_id,
           e.event_type,
           e.source as event_source,
           e.idempotency_key
      from ledger_entries l
      join financial_events e on e.id = l.event_id
      left join ledger_entries r on r.reverses_entry_id = l.id
      -- Insertion order. posted_at is transaction time, so the two entries a
      -- metered turn posts share it exactly, and a uuid tiebreak would
      -- shuffle them on every reload. Postings carry the one monotonic
      -- sequence in the ledger.
      left join lateral (
        select min(p2.id) as seq from ledger_postings p2 where p2.entry_id = l.id
      ) s on true
     where true
       ${filter.entryType ? sql`and l.entry_type = ${filter.entryType}` : sql``}
       ${filter.eventId ? sql`and l.event_id = ${filter.eventId}::uuid` : sql``}
       ${filter.since ? sql`and l.occurred_at >= ${filter.since.toISOString()}::timestamptz` : sql``}
       ${filter.before ? sql`and l.occurred_at < ${filter.before.toISOString()}::timestamptz` : sql``}
       ${
         filter.accountCode
           ? sql`and exists (
               select 1 from ledger_postings p
                 join ledger_accounts a on a.id = p.ledger_account_id
                where p.entry_id = l.id and a.code = ${filter.accountCode})`
           : sql``
       }
       ${
         filter.ownerAccountId
           ? sql`and (e.account_id = ${filter.ownerAccountId}::uuid or exists (
               select 1 from ledger_postings p
                 join ledger_accounts a on a.id = p.ledger_account_id
                where p.entry_id = l.id and a.owner_account_id = ${filter.ownerAccountId}::uuid))`
           : sql``
       }
     order by l.occurred_at desc, s.seq desc
     limit ${limit}
  `);
  if (headers.length === 0) {
    return [];
  }

  const entryIds = headers.map((header) => header.id);
  const postings = await db.execute<{
    amount_micros: string;
    code: string;
    currency: string;
    direction: string;
    entry_id: string;
    owner_account_id: string | null;
  }>(sql`
    select p.entry_id::text as entry_id,
           a.code,
           a.owner_account_id::text as owner_account_id,
           p.direction,
           p.amount_micros::text as amount_micros,
           p.currency
      from ledger_postings p
      join ledger_accounts a on a.id = p.ledger_account_id
     where p.entry_id in (${sql.join(
       entryIds.map((id) => sql`${id}::uuid`),
       sql`, `,
     )})
     order by p.id
  `);

  return headers.map((header) => ({
    description: header.description,
    entryType: header.entry_type,
    eventId: header.event_id,
    eventIdempotencyKey: header.idempotency_key,
    eventSource: header.event_source,
    eventType: header.event_type,
    externalRef: header.external_ref,
    id: header.id,
    metadata: header.metadata ?? {},
    occurredAt: new Date(header.occurred_at),
    postedAt: new Date(header.posted_at),
    postings: postings
      .filter((posting) => posting.entry_id === header.id)
      .map((posting) => ({
        accountCode: posting.code,
        amountMicros: BigInt(posting.amount_micros),
        currency: posting.currency,
        direction: posting.direction as PostingDirection,
        ownerAccountId: posting.owner_account_id,
      })),
    reversedByEntryId: header.reversed_by,
    reversesEntryId: header.reverses_entry_id,
    ruleVersion: header.rule_version,
  }));
}

export interface CustomerStatementLine {
  accountCode: string;
  amountMicros: bigint;
  balanceMicros: bigint;
  description: string;
  direction: PostingDirection;
  entryId: string;
  entryType: string;
  occurredAt: Date;
}

export interface CustomerStatement {
  accountCode: string;
  // Running balance after the last line, signed the account's normal way.
  closingBalanceMicros: bigint;
  lines: CustomerStatementLine[];
}

// One customer's credit account, oldest first, with a running balance —
// the view support needs when somebody asks "where did my credit go".
//
// The ledger holds an account uuid and no name (§2.1): whatever renders this
// resolves the label from `accounts` live and shows the bare uuid when the
// lookup fails, because the customer may have been erased and their books
// deliberately have not been.
export async function customerStatement(
  db: LedgerExecutor,
  accountCode: string,
  options: { limit?: number | undefined } = {},
): Promise<CustomerStatement> {
  // Refuse a code the chart does not recognize rather than returning an
  // empty statement that looks like "this customer spent nothing".
  describeAccountCode(accountCode);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const rows = await db.execute<{
    amount_micros: string;
    description: string;
    direction: string;
    entry_id: string;
    entry_type: string;
    normal_side: string;
    occurred_at: string;
  }>(sql`
    select l.id::text as entry_id,
           l.entry_type,
           l.description,
           l.occurred_at,
           p.direction,
           p.amount_micros::text as amount_micros,
           a.normal_side
      from ledger_postings p
      join ledger_accounts a on a.id = p.ledger_account_id
      join ledger_entries l on l.id = p.entry_id
     where a.code = ${accountCode}
     order by l.occurred_at, l.posted_at, p.id
     limit ${limit}
  `);

  let running = 0n;
  const lines = rows.map((row) => {
    const amountMicros = BigInt(row.amount_micros);
    running +=
      row.direction === row.normal_side ? amountMicros : -amountMicros;
    return {
      accountCode,
      amountMicros,
      balanceMicros: running,
      description: row.description,
      direction: row.direction as PostingDirection,
      entryId: row.entry_id,
      entryType: row.entry_type,
      occurredAt: new Date(row.occurred_at),
    };
  });
  return { accountCode, closingBalanceMicros: running, lines };
}

export interface LedgerAccountGroup {
  code: string;
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
}

export async function listAccountGroups(
  db: LedgerExecutor,
): Promise<LedgerAccountGroup[]> {
  const rows = await db
    .select()
    .from(ledgerAccountGroups)
    .orderBy(asc(ledgerAccountGroups.sortOrder), asc(ledgerAccountGroups.code));
  return rows.map((row) => ({
    code: row.code,
    id: row.id,
    name: row.name,
    parentId: row.parentId,
    sortOrder: row.sortOrder,
  }));
}

export async function createAccountGroup(
  db: LedgerExecutor,
  input: { code: string; name: string; parentId?: string | null | undefined; sortOrder?: number | undefined },
): Promise<LedgerAccountGroup> {
  const code = input.code.trim().toLowerCase();
  if (!/^[a-z0-9_]{2,64}$/.test(code)) {
    throw new LedgerError(
      "invalid_draft",
      "A group code is 2-64 lowercase letters, digits or underscores",
    );
  }
  if (!input.name.trim()) {
    throw new LedgerError("invalid_draft", "A group needs a name");
  }
  const [row] = await db
    .insert(ledgerAccountGroups)
    .values({
      code,
      name: input.name.trim(),
      parentId: input.parentId ?? null,
      sortOrder: input.sortOrder ?? 100,
    })
    .returning();
  if (!row) {
    throw new LedgerError("invalid_draft", `Group ${code} already exists`);
  }
  return {
    code: row.code,
    id: row.id,
    name: row.name,
    parentId: row.parentId,
    sortOrder: row.sortOrder,
  };
}

// Mechanism 1 of §1.3: re-bucket an account for reporting. Mutable and free
// of accounting consequence — no posting moves, no balance changes, every
// report simply groups differently from the next render. If an *amount* is
// in the wrong place, that is the reclassification recipe instead.
export async function setAccountGroup(
  db: LedgerExecutor,
  ledgerAccountId: string,
  groupId: string | null,
): Promise<void> {
  await db
    .update(ledgerAccounts)
    .set({ groupId })
    .where(eq(ledgerAccounts.id, ledgerAccountId));
}

export interface DailySummary {
  // Invoices we gave up collecting (expense:bad_debt), in the window.
  badDebtMicros: bigint;
  // Provider cost of the metered usage — the expense:cogs:* accounts only.
  // Fees and write-offs are expenses too and used to be summed in here,
  // which would have made "provider cost" read as fees plus bad debt the
  // day either first posted (§9.2 item 15).
  cogsMicros: bigint;
  // Promo credit granted in the window. Kept apart from revenue rather than
  // folded into it, because the two move at different times: a grant is
  // recognized when it is made, and the revenue it will offset arrives
  // whenever the customer gets round to spending it.
  contraRevenueMicros: bigint;
  // What we owe customers in prepaid credit. Zero under postpay (§0) and
  // kept because the shelved prepaid model (§3.5) would fill it again.
  customerLiabilityMicros: bigint;
  // What customers owe US: the postpay number, and the one the month-end
  // invoice run collects against. Under postpay this is the balance that
  // matters, and a nightly line without it would be a line about a model we
  // no longer sell.
  customerReceivableMicros: bigint;
  // Revenue net of contra, less provider cost: gross margin on the product.
  // Fees and bad debt sit below it, not inside it.
  marginMicros: bigint;
  netRevenueMicros: bigint;
  // Payment-provider fees (expense:psp_fees), in the window.
  pspFeesMicros: bigint;
  revenueMicros: bigint;
  since: Date;
  until: Date;
}

// The one line the nightly job logs: what the books did today. Revenue and
// COGS over the window, the margin between them, and both customer balances:
// what customers owe us (postpay's receivable, the number the month-end
// invoice collects) and what we owe them (prepaid credit, zero under §0 and
// kept because the shelved model would fill it again).
export async function dailySummary(
  db: LedgerExecutor,
  window: { since: Date; until: Date },
): Promise<DailySummary> {
  const [row] = await db.execute<{
    bad_debt: string;
    cogs: string;
    contra: string;
    psp_fees: string;
    revenue: string;
  }>(sql`
    select
      coalesce(sum(case when a.type = 'revenue'
                        then case when p.direction = 'credit' then p.amount_micros else -p.amount_micros end
                        else 0 end), 0)::text as revenue,
      coalesce(sum(case when a.type = 'contra_revenue'
                        then case when p.direction = 'debit' then p.amount_micros else -p.amount_micros end
                        else 0 end), 0)::text as contra,
      coalesce(sum(case when a.type = 'expense' and a.code like 'expense:cogs:%'
                        then case when p.direction = 'debit' then p.amount_micros else -p.amount_micros end
                        else 0 end), 0)::text as cogs,
      coalesce(sum(case when a.code = 'expense:psp_fees'
                        then case when p.direction = 'debit' then p.amount_micros else -p.amount_micros end
                        else 0 end), 0)::text as psp_fees,
      coalesce(sum(case when a.code = 'expense:bad_debt'
                        then case when p.direction = 'debit' then p.amount_micros else -p.amount_micros end
                        else 0 end), 0)::text as bad_debt
      from ledger_postings p
      join ledger_accounts a on a.id = p.ledger_account_id
      join ledger_entries l on l.id = p.entry_id
     where l.occurred_at >= ${window.since.toISOString()}::timestamptz
       and l.occurred_at < ${window.until.toISOString()}::timestamptz
  `);
  const [liability] = await db.execute<{ owed: string }>(sql`
    select coalesce(sum(b.balance_micros), 0)::text as owed
      from ledger_balances b
      join ledger_accounts a on a.id = b.ledger_account_id
     where a.code like 'liability:credits%:customer:%'
  `);
  const [receivable] = await db.execute<{ owed: string }>(sql`
    select coalesce(sum(b.balance_micros), 0)::text as owed
      from ledger_balances b
      join ledger_accounts a on a.id = b.ledger_account_id
     where (a.code like 'asset:receivable:customer:%' or a.code like 'asset:receivable_ai:customer:%')
  `);

  const revenueMicros = BigInt(row?.revenue ?? "0");
  const contraRevenueMicros = BigInt(row?.contra ?? "0");
  const cogsMicros = BigInt(row?.cogs ?? "0");
  const netRevenueMicros = revenueMicros - contraRevenueMicros;
  return {
    badDebtMicros: BigInt(row?.bad_debt ?? "0"),
    cogsMicros,
    contraRevenueMicros,
    customerLiabilityMicros: BigInt(liability?.owed ?? "0"),
    customerReceivableMicros: BigInt(receivable?.owed ?? "0"),
    marginMicros: netRevenueMicros - cogsMicros,
    netRevenueMicros,
    pspFeesMicros: BigInt(row?.psp_fees ?? "0"),
    revenueMicros,
    since: window.since,
    until: window.until,
  };
}

export interface AiUsageSummaryRow {
  cacheWriteTokens: bigint;
  cachedInputTokens: bigint;
  // What we actually paid the provider (zero for turns on the customer's own
  // key) and what customers were priced (zero until Phase 3).
  costMicros: bigint;
  credentialSource: string;
  inputTokens: bigint;
  // What the tokens cost at the snapshot prices, WHOEVER paid the provider.
  // Recomputed from the stored counts and the pricing snapshot rather than
  // read from cost_micros, because cost_micros deliberately says "what it
  // cost us" and is zero for own-key turns — and the whole point of this
  // number is that it is not.
  listCostMicros: bigint;
  meteringMode: string;
  outputTokens: bigint;
  priceMicros: bigint;
  // Which product surface burned the tokens, null for a record written
  // before anything said. Grouped on so the free surfaces (§5's absorbed
  // list — the scene converter today) show up as their own cost line: a
  // giveaway nobody can see the price of stops being a decision.
  surface: string | null;
  turns: bigint;
}

// Metered AI usage over a window, by whose key paid for it. This is the view
// that reconciles the books against the outside world: PostHog's
// $ai_generation sums and the provider's invoice should both match the
// list-cost column, while the trial balance only ever shows the `shared` and
// `platform` share — a turn on the customer's own key is real usage and zero
// platform cost, and a page showing only the latter reads as if metering
// missed the former.
export async function aiUsageSummary(
  db: LedgerExecutor,
  window: { since: Date; until: Date },
): Promise<AiUsageSummaryRow[]> {
  const rows = await db.execute<{
    cache_write_tokens: string;
    cached_input_tokens: string;
    cost_micros: string;
    credential_source: string;
    input_tokens: string;
    list_cost_micros: string;
    metering_mode: string;
    output_tokens: string;
    price_micros: string;
    surface: string | null;
    turns: string;
  }>(sql`
    select credential_source,
           metering_mode,
           surface,
           count(*)::text as turns,
           coalesce(sum(input_tokens), 0)::text as input_tokens,
           coalesce(sum(cached_input_tokens), 0)::text as cached_input_tokens,
           coalesce(sum(cache_write_tokens), 0)::text as cache_write_tokens,
           coalesce(sum(output_tokens), 0)::text as output_tokens,
           coalesce(sum(cost_micros), 0)::text as cost_micros,
           coalesce(sum(price_micros), 0)::text as price_micros,
           coalesce(sum(round(
             (input_tokens::numeric * coalesce(pricing->>'inputMicrosPerMtok', '0')::numeric
              + cached_input_tokens::numeric * coalesce(pricing->>'cachedInputMicrosPerMtok', '0')::numeric
              + cache_write_tokens::numeric * coalesce(pricing->>'cacheWriteMicrosPerMtok', pricing->>'inputMicrosPerMtok', '0')::numeric
              + output_tokens::numeric * coalesce(pricing->>'outputMicrosPerMtok', '0')::numeric)
             / 1000000)), 0)::text as list_cost_micros
      from ai_usage_records
     where occurred_at >= ${window.since.toISOString()}::timestamptz
       and occurred_at < ${window.until.toISOString()}::timestamptz
     group by credential_source, metering_mode, surface
     order by credential_source, metering_mode, surface
  `);
  return rows.map((row) => ({
    cacheWriteTokens: BigInt(row.cache_write_tokens),
    cachedInputTokens: BigInt(row.cached_input_tokens),
    costMicros: BigInt(row.cost_micros),
    credentialSource: row.credential_source,
    inputTokens: BigInt(row.input_tokens),
    listCostMicros: BigInt(row.list_cost_micros),
    meteringMode: row.metering_mode,
    outputTokens: BigInt(row.output_tokens),
    priceMicros: BigInt(row.price_micros),
    surface: row.surface,
    turns: BigInt(row.turns),
  }));
}
