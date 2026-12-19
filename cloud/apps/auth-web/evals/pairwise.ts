// Pairwise judging of two eval runs: for every case both rendered, a vision
// judge is shown the two renders side by side, once in each order, and says
// which does what was asked better. Absolute 1-5 scores saturate once the
// models are good (2026-12-18: five models within 0.15 of 4.9); a preference
// between two pictures of the same request still separates them.
//
//   OPENAI_API_KEY=... pnpm --filter @frameos-cloud/auth-web ai:eval:pairwise \
//       evals/results/<run>/<model-a> evals/results/<run>/<model-b> [more model dirs...]
//       [--judge gpt-5.5] [--concurrency 6] [--out <file.md>]
//
// Every pair of the directories given is compared. A verdict counts only when
// both orders agree (the judge picks the same render wherever it stands);
// otherwise it is a tie. Clocks and live data show different values in the
// two renders: the judge is told to compare the design, not the values.
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { DEFAULT_JUDGE_MODEL } from "./lib/judge";

type CaseInfo = { id: string; prompt: string; width: number; height: number; png: string };

function casesOf(dir: string): Map<string, CaseInfo> {
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as {
    results: { id: string; prompt: string; frame?: { width?: number; height?: number } }[];
  };
  const out = new Map<string, CaseInfo>();
  for (const result of report.results) {
    const png = join(dir, "png", `${result.id}.png`);
    if (!existsSync(png)) continue;
    out.set(result.id, {
      height: result.frame?.height ?? 480,
      id: result.id,
      png,
      prompt: result.prompt,
      width: result.frame?.width ?? 800,
    });
  }
  return out;
}

const instructions = `
You compare two renders of the SAME request to a FrameOS scene: single screens on e-ink or LCD smart frames.
Decide which render does what the user asked better, as a person who asked for it would see it: the request
met in full, readability at the panel size, layout and hierarchy, and deliberate, attractive design (reward a
clear visual idea, penalise bland or garish screens, cut-off or overlapping text, error text, empty areas meant
for content). The two were rendered at different moments: clocks, dates and live data may show different
values, and that is not a difference. Answer "tie" only when neither is better in any way you can name.
Return JSON only.
`.trim();

const schema = {
  additionalProperties: false,
  properties: {
    margin: { enum: ["slight", "clear", "large"], type: "string" },
    reason: { type: "string" },
    winner: { enum: ["first", "second", "tie"], type: "string" },
  },
  required: ["winner", "margin", "reason"],
  type: "object",
};

type Verdict = { winner: "first" | "second" | "tie"; margin: string; reason: string };

async function ask(apiKey: string, model: string, info: CaseInfo, first: string, second: string): Promise<Verdict> {
  const image = (path: string) => ({
    image_url: `data:image/png;base64,${readFileSync(path).toString("base64")}`,
    type: "input_image",
  });
  const response = await fetch("https://api.openai.com/v1/responses", {
    body: JSON.stringify({
      input: [
        { content: [{ text: instructions, type: "input_text" }], role: "developer", type: "message" },
        {
          content: [
            { text: `User request: ${info.prompt}\nFrame size: ${info.width}x${info.height}\nThe first render, then the second.`, type: "input_text" },
            image(first),
            image(second),
          ],
          role: "user",
          type: "message",
        },
      ],
      model,
      reasoning: { effort: "medium" },
      store: false,
      text: { format: { name: "pairwise_verdict", schema, strict: true, type: "json_schema" } },
    }),
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    method: "POST",
  });
  const payload = (await response.json()) as {
    error?: { message?: string };
    output?: { content?: { type?: string; text?: string }[] }[];
  };
  if (!response.ok) throw new Error(payload.error?.message ?? `judge answered ${response.status}`);
  const text = payload.output?.flatMap((item) => item.content ?? []).find((part) => part.type === "output_text")?.text ?? "";
  return JSON.parse(text) as Verdict;
}

async function pool<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index] as T);
      }
    }),
  );
  return results;
}

function nameOf(dir: string): string {
  return `${basename(dirname(dir))}/${basename(dir)}`;
}

async function main() {
  const args = process.argv.slice(2);
  const option = (name: string) => {
    const at = args.indexOf(name);
    if (at < 0) return undefined;
    const value = args[at + 1];
    args.splice(at, 2);
    return value;
  };
  const judge = option("--judge") ?? DEFAULT_JUDGE_MODEL;
  const concurrency = Number(option("--concurrency") ?? 6);
  const out = option("--out");
  const dirs = args.map((dir) => resolve(dir));
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  if (dirs.length < 2) throw new Error("give two or more model result directories");

  const lines = [`# Pairwise: judge ${judge}, both orders, a win only when they agree`, ""];
  for (let i = 0; i < dirs.length; i += 1) {
    for (let j = i + 1; j < dirs.length; j += 1) {
      const a = casesOf(dirs[i]!);
      const b = casesOf(dirs[j]!);
      const shared = [...a.keys()].filter((id) => b.has(id));
      const verdicts = await pool(shared, concurrency, async (id) => {
        const left = a.get(id)!;
        const right = b.get(id)!;
        try {
          const [ab, ba] = await Promise.all([ask(apiKey, judge, left, left.png, right.png), ask(apiKey, judge, left, right.png, left.png)]);
          const aWins = ab.winner === "first" && ba.winner === "second";
          const bWins = ab.winner === "second" && ba.winner === "first";
          return { id, outcome: aWins ? "a" : bWins ? "b" : "tie", reason: aWins || bWins ? ab.reason : `${ab.winner}/${ba.winner}` };
        } catch (error) {
          return { id, outcome: "error", reason: error instanceof Error ? error.message : String(error) };
        }
      });
      const count = (outcome: string) => verdicts.filter((verdict) => verdict.outcome === outcome).length;
      lines.push(
        `## ${nameOf(dirs[i]!)} vs ${nameOf(dirs[j]!)}`,
        "",
        `${shared.length} cases: **${count("a")}** won by the first, **${count("b")}** by the second, ${count("tie")} ties, ${count("error")} errors.`,
        "",
        "| case | winner | why |",
        "|---|---|---|",
        ...verdicts.map(
          (verdict) =>
            `| ${verdict.id} | ${verdict.outcome === "a" ? basename(dirs[i]!) : verdict.outcome === "b" ? basename(dirs[j]!) : verdict.outcome} | ${verdict.reason.replace(/\|/g, "/").slice(0, 220)} |`,
        ),
        "",
      );
      console.log(`${nameOf(dirs[i]!)} vs ${nameOf(dirs[j]!)}: ${count("a")}-${count("b")} (${count("tie")} ties, ${count("error")} errors)`);
    }
  }
  const text = `${lines.join("\n")}\n`;
  if (out) {
    await writeFile(out, text);
    console.log(`report: ${resolve(out)}`);
  } else {
    process.stdout.write(text);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
