// The store classifier's model eval: every repo sample that is a scene (no
// layout: its shelf is its kind; no System app: that shelf is stated) through
// classifyStoreScene, held to the category its author named in
// settings.category.
//
//   OPENAI_API_KEY=... pnpm --filter @frameos-cloud/auth-web ai:eval:classify \
//       [--models gpt-6-luna,gpt-6.1-terra] [--concurrency 8] [--out <dir>]
//
// Two scores per model: over every sample, and over those ruleCategory does
// not decide (what the model really gets at publish: the rules go first).
// The prompt, schema and API are the classifier's own: OPENAI_CLASSIFY_MODEL
// picks the model, as it does in production.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fallbackModelPrices, splitProviderUsage } from "@frameos-cloud/ledger";
import { sceneCategories } from "../src/lib/categories";
import { classifyStoreScene, ruleCategory } from "../src/lib/store-classify";
import { extractAppKeywords } from "../src/lib/store";

const here = dirname(fileURLToPath(import.meta.url));
const samplesDir = resolve(here, "../../../../repo/scenes/samples");

type Sample = { name: string; description: string; appKeywords: string[]; truth: string; rule: string | undefined };

function samples(): Sample[] {
  const bySlugTitle = new Map(sceneCategories.filter((category) => !category.statedOnly).map((category) => [category.title, category.slug]));
  const out: Sample[] = [];
  for (const dir of readdirSync(samplesDir)) {
    const scenesPath = join(samplesDir, dir, "scenes.json");
    const templatePath = join(samplesDir, dir, "template.json");
    if (!existsSync(scenesPath) || !existsSync(templatePath)) continue;
    const template = JSON.parse(readFileSync(templatePath, "utf8")) as { name?: string; description?: string };
    const parsed = JSON.parse(readFileSync(scenesPath, "utf8")) as unknown;
    const scenes = (Array.isArray(parsed) ? parsed : ((parsed as { scenes?: unknown[] }).scenes ?? [])) as {
      settings?: { category?: string; isLayout?: boolean };
    }[];
    const first = scenes[0];
    if (!first || first.settings?.isLayout) continue;
    const truth = bySlugTitle.get(first.settings?.category ?? "");
    if (!truth) continue;
    const name = template.name ?? dir;
    const description = template.description ?? "";
    const appKeywords = extractAppKeywords(scenes);
    out.push({ appKeywords, description, name, rule: ruleCategory({ appKeywords, description, name }), truth });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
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

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const models = (flag("--models") ?? "gpt-6-luna").split(",").map((model) => model.trim()).filter(Boolean);
  const concurrency = Number(flag("--concurrency") ?? 8);
  const out = resolve(flag("--out") ?? join(here, "results", `classify-${new Date().toISOString().replace(/[:.]/g, "-")}`));
  if (!process.env.OPENAI_API_KEY?.trim()) throw new Error("OPENAI_API_KEY is not set");
  await mkdir(out, { recursive: true });
  const all = samples();
  console.log(`classifier eval: ${all.length} samples (${all.filter((s) => !s.rule).length} the rules leave to the model) × ${models.join(", ")}`);

  const report: Record<string, unknown>[] = [];
  const lines = ["| model | right (all) | right (left to the model) | no answer | cost | seconds |", "|---|---|---|---|---|---|"];
  for (const model of models) {
    process.env.OPENAI_CLASSIFY_MODEL = model;
    const started = Date.now();
    const answers = await pool(all, concurrency, async (sample) => {
      const result = await classifyStoreScene({ appKeywords: sample.appKeywords, description: sample.description, name: sample.name });
      return { result, sample };
    });
    const seconds = Math.round((Date.now() - started) / 1000);
    const price = fallbackModelPrices[model];
    let cost = 0;
    for (const { result } of answers) {
      if (!result || !price) continue;
      const usage = splitProviderUsage(result.usage);
      cost +=
        (usage.inputTokens * price.input +
          usage.cachedInputTokens * price.cached +
          usage.cacheWriteTokens * (price.cacheWrite ?? price.input) +
          usage.outputTokens * price.output) /
        1_000_000;
    }
    const right = answers.filter(({ result, sample }) => result?.category === sample.truth).length;
    const left = answers.filter(({ sample }) => !sample.rule);
    const rightLeft = left.filter(({ result, sample }) => result?.category === sample.truth).length;
    const none = answers.filter(({ result }) => !result).length;
    lines.push(
      `| ${model} | ${right}/${all.length} | ${rightLeft}/${left.length} | ${none} | $${cost.toFixed(3)} | ${seconds} |`,
    );
    console.log(lines.at(-1));
    report.push({
      answers: answers.map(({ result, sample }) => ({
        got: result?.category ?? null,
        name: sample.name,
        rule: sample.rule ?? null,
        tags: result?.tags ?? null,
        truth: sample.truth,
      })),
      cost,
      model,
      seconds,
    });
  }
  await writeFile(join(out, "report.json"), JSON.stringify(report, null, 2));
  await writeFile(join(out, "report.md"), `# Store classifier eval\n\n${lines.join("\n")}\n`);
  console.log(`report: ${join(out, "report.md")}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exit(1);
});
