// Reporting something the AI chat wrote (docs/ai-chat.md "Reporting a reply"):
// POST {reason} to the stored message. FrameOS Cloud's alone: on a
// self-hosted backend the AI runs on the owner's own key, and there is nobody
// but the owner to report to. The phone apps call the same route with the
// same words.

/** As much of a reason as the route keeps. */
export const AI_REPORT_REASON_MAX = 1000

export const AI_REPORT_TITLE = 'Report this reply'
export const AI_REPORT_HINT = 'The FrameOS team gets this reply and your reason.'
export const AI_REPORT_PLACEHOLDER = 'What is wrong with it?'
export const AI_REPORT_THANKS = 'Reported. Thank you.'

/** Where a reply's report stands; none for one nobody reported. */
export type AiReplyReportStatus = { state: 'sending' } | { state: 'sent' } | { state: 'failed'; error: string }

/** Whether a message is something the AI wrote that the server can find: its
 * stored id is known, and it is neither a failure's text nor a log of steps. */
export function isReportableReply(message: {
  role: string
  serverId?: string | null | undefined
  tool?: string | null | undefined
  streaming?: boolean | undefined
}): boolean {
  return (
    message.role === 'assistant' &&
    Boolean(message.serverId) &&
    !message.streaming &&
    message.tool !== 'error' &&
    message.tool !== 'log'
  )
}

/** Throws with words for the person when the report was not taken. */
export async function reportAiReply(
  fetcher: (path: string, init?: RequestInit) => Promise<Response>,
  chatsUrl: string,
  report: { chatId: string; messageId: string; reason: string }
): Promise<void> {
  const response = await fetcher(
    `${chatsUrl}/${encodeURIComponent(report.chatId)}/messages/${encodeURIComponent(report.messageId)}/report`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: report.reason.trim().slice(0, AI_REPORT_REASON_MAX) }),
    }
  )
  if (response.ok) {
    return
  }
  throw new Error(
    response.status === 429
      ? 'Too many reports today. Try again tomorrow.'
      : response.status === 404
        ? 'This reply is no longer in the chat.'
        : 'The report did not go through. Try again.'
  )
}
