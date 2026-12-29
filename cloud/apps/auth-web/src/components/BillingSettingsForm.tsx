"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { adminRefusalText, adminRequest } from "../lib/admin-request";
import { previewMicrosInput } from "../lib/format";
import { AI_CHAT_MODELS } from "../../../../../frontend/src/utils/aiChatModels";

export type ModelCapValues = Record<string, { daily_micros: string; monthly_micros: string }>;

export type BillingSettingsValues = {
  // "": the code's own default (aiChatModels.ts).
  aiDefaultChatModel: string;
  aiMarginPercent: string;
  dailyCapMicros: string;
  meteringMode: "live" | "shadow";
  monthlyCapMicros: string;
  overdraftMicros: string;
  sharedKeyDailyCapMicros: string;
  sharedKeyModelCaps: ModelCapValues;
  sharedKeyMonthlyCapMicros: string;
  sharedKeyOverdraftMicros: string;
};

const noModelCap = { daily_micros: "0", monthly_micros: "0" };

// The knobs, and the one warning worth putting in front of a human:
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
  const [monthlyCap, setMonthlyCap] = useState(values.monthlyCapMicros);
  const [sharedCap, setSharedCap] = useState(values.sharedKeyDailyCapMicros);
  const [sharedMonthlyCap, setSharedMonthlyCap] = useState(values.sharedKeyMonthlyCapMicros);
  const [sharedOverdraft, setSharedOverdraft] = useState(values.sharedKeyOverdraftMicros);
  const [modelCaps, setModelCaps] = useState(values.sharedKeyModelCaps);
  const [chatModel, setChatModel] = useState(values.aiDefaultChatModel);
  // The models on offer, and any other a limit is already kept for.
  const cappedModels = [
    ...new Set([
      ...AI_CHAT_MODELS.filter((model) => model.shared).map((model) => model.id),
      ...Object.keys(values.sharedKeyModelCaps),
    ]),
  ];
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
          ...(chatModel ? { ai_default_chat_model: chatModel } : {}),
          ai_margin_percent: margin,
          ai_metering_mode: mode,
          payg_daily_cap_micros: dailyCap,
          payg_monthly_cap_micros: monthlyCap,
          payg_overdraft_micros: overdraft,
          shared_key_daily_cap_micros: sharedCap,
          shared_key_model_caps: modelCaps,
          shared_key_monthly_cap_micros: sharedMonthlyCap,
          shared_key_overdraft_micros: sharedOverdraft,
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
        <label htmlFor="billing-margin">AI margin over provider cost (%)</label>
        <input
          className="input"
          id="billing-margin"
          inputMode="decimal"
          onChange={(event) => setMargin(event.target.value)}
          value={margin}
        />
        <p className="copy">
          One margin for every account and plan. The free allowance is counted
          at it too. Snapshotted into every record it prices, so
          changing it never re-prices the past.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-daily-cap">AI credit per account and day (micro-dollars)</label>
        <input
          className="input"
          id="billing-daily-cap"
          inputMode="numeric"
          onChange={(event) => setDailyCap(event.target.value)}
          value={dailyCap}
        />
        <MicrosPreview value={dailyCap} />
        <p className="copy">
          What a paying account that turned credit on may use past the free
          allowance and its balance in a UTC day. 10,000,000 is ten dollars; 0
          gives no credit.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-monthly-cap">AI credit per account, unpaid (micro-dollars)</label>
        <input
          className="input"
          id="billing-monthly-cap"
          inputMode="numeric"
          onChange={(event) => setMonthlyCap(event.target.value)}
          value={monthlyCap}
        />
        <MicrosPreview value={monthlyCap} />
        <p className="copy">
          The most one account may owe for AI before it is charged with the
          plan&apos;s renewal. 0 gives no credit.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-shared-cap">Free allowance per account and day (micro-dollars)</label>
        <input
          className="input"
          id="billing-shared-cap"
          inputMode="numeric"
          onChange={(event) => setSharedCap(event.target.value)}
          value={sharedCap}
        />
        <MicrosPreview value={sharedCap} zeroMeansOff />
        <p className="copy">
          What one account may use of our shared chat keys in a UTC day, all
          models together. Counted with the margin on top: at 50%, one
          dollar of allowance costs us about 67 cents.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-shared-monthly-cap">Free allowance per account and month (micro-dollars)</label>
        <input
          className="input"
          id="billing-shared-monthly-cap"
          inputMode="numeric"
          onChange={(event) => setSharedMonthlyCap(event.target.value)}
          value={sharedMonthlyCap}
        />
        <MicrosPreview value={sharedMonthlyCap} zeroMeansOff />
        <p className="copy">The same for a calendar month, UTC. Whichever is reached first holds.</p>
      </div>

      <div className="field">
        <label htmlFor="billing-shared-overdraft">Overshoot on the free allowance (micro-dollars)</label>
        <input
          className="input"
          id="billing-shared-overdraft"
          inputMode="numeric"
          onChange={(event) => setSharedOverdraft(event.target.value)}
          value={sharedOverdraft}
        />
        <MicrosPreview value={sharedOverdraft} />
        <p className="copy">
          How far past the free allowance a reply already being written may
          run before it is stopped.
        </p>
      </div>

      <div className="field">
        <label htmlFor="billing-chat-model">Default chat model</label>
        <select
          className="input"
          id="billing-chat-model"
          onChange={(event) => setChatModel(event.target.value)}
          value={chatModel}
        >
          {values.aiDefaultChatModel ? null : <option value="">The code&apos;s default</option>}
          {[
            ...AI_CHAT_MODELS,
            ...(chatModel && !AI_CHAT_MODELS.some((model) => model.id === chatModel)
              ? [{ id: chatModel, label: chatModel }]
              : []),
          ].map((model) => (
            <option key={model.id} value={model.id}>
              {model.label}
            </option>
          ))}
        </select>
        <p className="copy">
          What an account that picked no model chats with. The default is
          offered on our shared keys whatever it is, so an expensive one eats
          the free allowance faster.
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
          How much overshoot past the credit limits the nightly check
          tolerates.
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

      <div className="field" style={{ gridColumn: "1 / -1" }}>
        <span>Limits of one model, inside the free allowance (micro-dollars)</span>
        <table>
          <thead>
            <tr>
              <th scope="col">Model</th>
              <th scope="col">A day</th>
              <th scope="col">A month</th>
            </tr>
          </thead>
          <tbody>
            {cappedModels.map((model) => (
              <tr key={model}>
                <th scope="row">
                  <code>{model}</code>
                </th>
                {(["daily_micros", "monthly_micros"] as const).map((window) => (
                  <td key={window}>
                    <input
                      aria-label={`${model}, ${window === "daily_micros" ? "a day" : "a month"}`}
                      className="input"
                      inputMode="numeric"
                      onChange={(event) =>
                        setModelCaps((current) => ({
                          ...current,
                          [model]: { ...(current[model] ?? noModelCap), [window]: event.target.value },
                        }))
                      }
                      value={modelCaps[model]?.[window] ?? "0"}
                    />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="copy">
          0 is no limit of its own: the account&apos;s day and month above
          still hold.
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
