// What went wrong with a model call, whichever provider it went to. The
// message is the provider's own; who may read it depends on whose key it was
// (aiErrorForPerson).
import {
  AI_PROVIDER_NAMES,
  type AiProvider,
} from "../../../../../../frontend/src/utils/aiChatModels";
import { formatAiException } from "./scene-utils";

/** The provider answered the request with an error status: nothing ran. */
export class AiRequestError extends Error {
  readonly code: string | undefined;
  readonly provider: AiProvider;
  readonly status: number;

  constructor(message: string, provider: AiProvider, status: number, code?: string | undefined) {
    super(message);
    this.name = "AiRequestError";
    this.code = code;
    this.provider = provider;
    this.status = status;
  }
}

/** The provider took the request and then failed in the stream. */
export class AiStreamError extends Error {
  readonly code: string | undefined;
  readonly provider: AiProvider;

  constructor(message: string, provider: AiProvider, code: string | undefined) {
    super(message);
    this.name = "AiStreamError";
    this.code = code;
    this.provider = provider;
  }
}

const refusedStatuses = new Set([401, 402, 403, 429]);
const refusedCodes = new Set([
  "authentication_error",
  "billing_error",
  "insufficient_quota",
  "invalid_api_key",
  "permission_error",
  "rate_limit_error",
  "rate_limit_exceeded",
]);

/** The provider refused the KEY: expired, out of credits, over its limits.
 * On an account's own key that is the account's to fix, and it is told so. */
export function isAiKeyRefusal(error: unknown): error is AiRequestError | AiStreamError {
  return (
    (error instanceof AiRequestError && refusedStatuses.has(error.status)) ||
    ((error instanceof AiRequestError || error instanceof AiStreamError) &&
      error.code !== undefined &&
      refusedCodes.has(error.code))
  );
}

/** A failed call in words for whoever asked. A shared key that is refused or
 * out of budget is the operator's business: the person hears what they can
 * do, never the provider's words about somebody else's bill. */
export function aiErrorForPerson(error: unknown, credentialSource: string): string {
  if (credentialSource !== "account" && isAiKeyRefusal(error)) {
    return (
      `FrameOS Cloud's shared ${AI_PROVIDER_NAMES[error.provider]} key is not taking requests right now. ` +
      "Pick another chat model or add your own key under Service keys, or try again later."
    );
  }
  return formatAiException(error);
}
