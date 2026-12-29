import { logWarn, reportError, errorField, type LogFields } from "../log";
import { AiRequestError, AiStreamError, isAiKeyRefusal } from "./errors";

// A failed AI turn: to the error tracker, unless the provider refused the
// account's OWN key (expired, no credits left, over its limits). The person is
// told in the answer and only they can fix it, so it is a line in the journal.
// The same refusal of the operator's key is the operator's, and is reported.
export function reportAiError(
  event: string,
  error: unknown,
  {
    credentialSource,
    ...fields
  }: LogFields & { accountId?: string | undefined; credentialSource: string },
) {
  if (credentialSource === "account" && isAiKeyRefusal(error)) {
    logWarn(event, { ...fields, credentialSource, error: errorField(error) });
    return;
  }
  const known = error instanceof AiStreamError || error instanceof AiRequestError;
  reportError(event, error, {
    ...fields,
    credentialSource,
    ...(known ? { aiProvider: error.provider } : {}),
    ...(known && error.code ? { aiErrorCode: error.code } : {}),
  });
}
