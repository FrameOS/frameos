/** The models the cloud's AI chat offers, by provider: the settings select,
 * the admin's default and per-model allowances, and which key a turn runs on
 * read this one list. A model that is not here still runs when an account
 * names it (settings from before the select, the API), on the account's own
 * key alone. Prices are the ledger's (cloud/packages/ledger/src/pricing.ts):
 * a model added here needs its price there and in a migration. */
export type AiProvider = 'openai' | 'anthropic'

export interface AiChatModel {
  id: string
  label: string
  provider: AiProvider
  /** Offered on the operator's shared key, inside the free allowance. The
   * others take the account's own key. */
  shared: boolean
}

export const AI_CHAT_MODELS: readonly AiChatModel[] = [
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'openai', shared: true },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', provider: 'anthropic', shared: true },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', provider: 'anthropic', shared: true },
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: 'openai', shared: false },
]

/** What a chat runs on when nobody picked: the first, and per provider for an
 * account or a deployment that has only that provider's key. */
export const DEFAULT_AI_CHAT_MODELS: Record<AiProvider, string> = {
  openai: 'gpt-6.2-sol',
  anthropic: 'claude-opus-5-6',
}
export const DEFAULT_AI_CHAT_MODEL = DEFAULT_AI_CHAT_MODELS.openai

export const AI_PROVIDER_NAMES: Record<AiProvider, string> = { openai: 'OpenAI', anthropic: 'Anthropic' }

/** Whose API serves a model: Claude's names say so, everything else is OpenAI's. */
export function aiProviderOf(model: string): AiProvider {
  return model.startsWith('claude-') ? 'anthropic' : 'openai'
}

export function aiChatModelLabel(model: string): string {
  return AI_CHAT_MODELS.find(({ id }) => id === model)?.label ?? model
}
