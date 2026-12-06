"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { adminRefusalText, adminRequest } from "../lib/admin-request";
import { previewMicrosInput } from "../lib/format";

export type BillingSettingsValues = {
  aiMarginPercent: string;
  dailyCapMicros: string;
  meteringMode: "live" | "shadow";
  overdraftMicros: string;
  sharedKeyDailyCapMicros: string;
};

// The three knobs, and the one warning worth putting in front of a human:
// flipping metering to live is the moment measurement becomes money.
// Everything it changes is forward-looking — the margin is snapshotted into
// each record it prices and the mode is stamped on the record itself — so
// the shadow period stays shadow forever, whatever this is set to later.
export function BillingSettingsForm({
  values,
}: {
  values: BillingSettingsValues;
}) {
  const router = useRouter();
  const [margin, setMargin] = useState(values.aiMarginPercent);
  const [overdraft, setOverdraft] = useState(values.overdraftMicros);
  const [dailyCap, setDailyCap] = useState(values.dailyCapMicros);
  const [sharedCap, setSharedCap] = useState(values.sharedKeyDailyCapMicros);
  const [mode, setMode] = useState<"live" | "shadow">(values.meteringMode);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (
      mode === "live" &&
      values.meteringMode !== "live" &&
      !window.confirm(
        "Switch metering to live? Every turn from now on posts real entries to the ledger. Records already written in shadow mode stay unposted.",
      )
    ) {
      return;
    }
    setBusy(true);
    setMessage(null);
    const answer = await adminRequest({
      body: {
        settings: {
          ai_margin_percent: margin,
          ai_metering_mode: mode,
          payg_daily_cap_micros: dailyCap,
          payg_overdraft_micros: overdraft,
          shared_key_daily_cap_micros: sharedCap,
        },
      },
      label: "Save the billing settings",
      method: "POST",
      url: "/api/admin/billing/settings",
    });
    if (!answer) {
      return;
    }
    setBusy(false);
    if (answer.response.ok) {
      setMessage("Saved.");
      router.refresh();
    } else {
      setMessage(adminRefusalText(answer));
    }
  }

  return (
    <form className="grid" onSubmit={(event) => void save(event)}>
      <div className="field">
        <label htmlFor="billing-margin">Fallback margin over provider cost (%)</label>
        <input
          className="input"
          id="billing-margin"
          inputMode="decimal"
          onChange={(event) => setMargin(event.target.value)}
          value={margin}
        />
        <p className="copy">
          Accounts price at their plan&apos;s margin — an account on no plan
          is on the Free plan and uses that row&apos;s rate. This number only
          applies on a deployment with no plan rows, or to a turn with no
          account behind it. Snapshotted into every record it prices, so
          changing it never re-prices the past.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-daily-cap">Daily AI cap per account (micro-dollars)</label>
        <input
          className="input"
          id="billing-daily-cap"
          inputMode="numeric"
          onChange={(event) => setDailyCap(event.target.value)}
          value={dailyCap}
        />
        <MicrosPreview value={dailyCap} zeroMeansOff />
        <p className="copy">
          Postpay&apos;s credit limit: a turn is refused once an account&apos;s
          chargeable AI usage for the UTC day reaches this. 10,000,000 is ten
          dollars; 0 switches the cap off.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-shared-cap">Daily allowance on the shared key (micro-dollars)</label>
        <input
          className="input"
          id="billing-shared-cap"
          inputMode="numeric"
          onChange={(event) => setSharedCap(event.target.value)}
          value={sharedCap}
        />
        <MicrosPreview value={sharedCap} zeroMeansOff />
        <p className="copy">
          The cap for accounts running on the deployment&apos;s shared OpenAI
          key — the free tier. That usage is our money, not theirs, so it
          gets its own, usually smaller, number; the refusal tells them it is
          the operator&apos;s allowance rather than their limit. Falls back
          to the daily cap above until it is set.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-overdraft">Overdraft allowance (micro-dollars)</label>
        <input
          className="input"
          id="billing-overdraft"
          inputMode="numeric"
          onChange={(event) => setOverdraft(event.target.value)}
          value={overdraft}
        />
        <MicrosPreview value={overdraft} />
        <p className="copy">
          How far past the daily cap a turn already in flight may run before
          it is stopped, and how much overshoot the nightly check tolerates.
          A turn&apos;s cost is unknown until it ends, so this is the
          overshoot we accept — 1,000,000 is one dollar.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-mode">Metering mode</label>
        <select
          className="input"
          id="billing-mode"
          onChange={(event) => setMode(event.target.value === "live" ? "live" : "shadow")}
          value={mode}
        >
          <option value="shadow">shadow — measure and price, post nothing</option>
          <option value="live">live — post entries to the ledger</option>
        </select>
        <p className="copy">
          Shadow is the measurement phase: every turn is priced and recorded,
          and no entry reaches the journal. Records keep the mode they were
          written under, so flipping this cannot retroactively bill the shadow
          period.
        </p>
      </div>

      <div className="inline-actions">
        <button className="button button-primary" disabled={busy} type="submit">
          {busy ? "Saving…" : "Save settings"}
        </button>
        {message ? <span className="pill">{message}</span> : null}
      </div>
    </form>
  );
}

// The typed amount in dollars, under the input it belongs to.
function MicrosPreview({ value, zeroMeansOff = false }: { value: string; zeroMeansOff?: boolean }) {
  const dollars = previewMicrosInput(value);
  if (dollars === null) {
    return <p className="copy">Not a whole number of micro-dollars.</p>;
  }
  return (
    <p className="copy">
      <strong>{zeroMeansOff && dollars === "$0.00" ? "Off" : dollars}</strong>
    </p>
  );
}
