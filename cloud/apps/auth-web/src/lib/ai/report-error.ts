import { logWarn, reportError, errorField, type LogFields } from "../log";
import { isOpenAiKeyRefusal, OpenAiStreamError } from "./openai";

// A failed AI turn: to the error tracker, unless OpenAI refused the account's
// OWN key (expired, no credits left, over its limits). The person is told in
// the answer and only they can fix it, so it is a line in the journal. The
// same refusal of the operator's key is the operator's, and is reported.
export function reportAiError(
  event: string,
  error: unknown,
  {
    credentialSource,
    ...fields
  }: LogFields & { accountId?: string | undefined; credentialSource: string },
) {
  if (credentialSource === "account" && isOpenAiKeyRefusal(error)) {
    logWarn(event, { ...fields, credentialSource, error: errorField(error) });
    return;
  }
  reportError(event, error, {
    ...fields,
    credentialSource,
    ...(error instanceof OpenAiStreamError && error.code ? { openAiCode: error.code } : {}),
  });
}
