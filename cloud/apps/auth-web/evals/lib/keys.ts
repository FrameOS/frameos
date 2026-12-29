import { aiProviderOf } from "../../../../../frontend/src/utils/aiChatModels";

/** The key a model under test runs on: OPENAI_API_KEY, or ANTHROPIC_API_KEY
 * for a Claude one. */
export function evalKeyFor(model: string): string {
  const name = aiProviderOf(model) === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const key = process.env[name]?.trim();
  if (!key) {
    throw new Error(`${name} is required for ${model} (set it or put it in cloud/.env.local)`);
  }
  return key;
}
