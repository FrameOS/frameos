import { useActions, useValues } from 'kea'
import { chatLogic, type ChatInstallProposal, type ChatMessage } from './chatLogic'
import { cloudSettingsGroupLabels } from '../../../../utils/cloudAiChat'
import { settingsLogic } from '../../../settings/settingsLogic'
import { Button } from '../../../../components/Button'
import { Markdown } from '../../../../components/Markdown'
import { TextArea } from '../../../../components/TextArea'
import { Spinner } from '../../../../components/Spinner'
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import clsx from 'clsx'
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso'
import { ChatBubbleLeftRightIcon, ClockIcon, FlagIcon, PlusIcon } from '@heroicons/react/24/outline'
import { urls } from '../../../../urls'
import { isCloudMode } from '../../../../utils/cloudMode'
import {
  AI_REPORT_HINT,
  AI_REPORT_PLACEHOLDER,
  AI_REPORT_REASON_MAX,
  AI_REPORT_THANKS,
  AI_REPORT_TITLE,
  isReportableReply,
} from '../../../../utils/aiReplyReport'
import { chatLinkRoute } from '../../../../utils/chatLinks'
import type { FrameId } from '../../../../types'

/** The AI chat (docs/ai-chat.md): about one frame, or — frameId null, from
 * the frames home — about no frame in particular. */
export function Chat({ frameId, sceneId = null }: { frameId: FrameId | null; sceneId?: string | null }) {
  const { savedSettings } = useValues(settingsLogic)
  const {
    scenes,
    messages,
    input,
    isSubmitting,
    error,
    chatSceneName,
    chatSceneId,
    chatContextType,
    chatAppContext,
    contextItemsExpanded,
    chatView,
    visibleChats,
    activeChatId,
    hasMoreChats,
    isLoadingChats,
    isLoadingMoreChats,
    chatMessagesLoading,
    contextSelectionSummary,
    logExpanded,
    chatLabelForChat,
    chatTitleForChat,
    reportDraft,
  } = useValues(chatLogic({ frameId, sceneId }))
  const {
    setInput,
    submitMessage,
    createChat,
    toggleContextItemsExpanded,
    toggleLogExpanded,
    selectChat,
    backToList,
    loadMoreChats,
    approveInstallProposal,
    dismissInstallProposal,
    openChatScene,
    openChatApp,
    startReport,
    setReportReason,
    cancelReport,
    sendReport,
  } = useActions(chatLogic({ frameId, sceneId }))
  const [atBottom, setAtBottom] = useState(true)
  const virtuosoRef = useRef<VirtuosoHandle>(null)
  const scrollerElementRef = useRef<HTMLElement | null>(null)
  const shouldStickToBottomRef = useRef(true)
  const lastMessage = messages[messages.length - 1]
  const isChatView = chatView === 'chat' && activeChatId
  const hasBackendApiKey = Boolean(savedSettings?.openAI?.backendApiKey?.trim())
  // The cloud has a shared key; a backend chats only with its own.
  const missingBackendApiKey = !isCloudMode() && !hasBackendApiKey

  const appLabel =
    chatAppContext?.nodeData?.name || chatAppContext?.nodeData?.keyword || chatAppContext?.nodeId || 'this app'

  useEffect(() => {
    if (!shouldStickToBottomRef.current) {
      return
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        virtuosoRef.current?.scrollToIndex({
          index: messages.length - 1,
          align: 'end',
          behavior: 'auto',
        })
      })
    })
  }, [messages.length, lastMessage?.content, lastMessage?.isStreaming, lastMessage?.tool, lastMessage?.id])

  useEffect(() => {
    const scroller = scrollerElementRef.current
    if (!scroller) {
      return
    }

    const disableFollowIfNeeded = () => {
      if (!shouldStickToBottomRef.current) {
        return
      }
      shouldStickToBottomRef.current = false
      setAtBottom(false)
    }

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) {
        disableFollowIfNeeded()
      }
    }

    const handleTouchMove = () => {
      disableFollowIfNeeded()
    }

    scroller.addEventListener('wheel', handleWheel, { passive: true })
    scroller.addEventListener('touchmove', handleTouchMove, { passive: true })

    return () => {
      scroller.removeEventListener('wheel', handleWheel)
      scroller.removeEventListener('touchmove', handleTouchMove)
    }
  }, [isChatView])

  const handleSubmit = () => {
    submitMessage(input)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends; Shift+Enter starts a new line. Not mid-composition (an
    // IME's Enter picks a candidate).
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (!isSubmitting && input.trim()) {
        handleSubmit()
      }
    }
  }

  const sendButtonColor = input.trim() ? 'primary' : 'secondary'
  const activeChatLoading = activeChatId ? chatMessagesLoading[activeChatId] : false

  const handleSceneLinkClick = (event: React.MouseEvent<HTMLAnchorElement>, sceneId?: string | null) => {
    if (!sceneId) {
      return
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return
    }
    event.preventDefault()
    openChatScene(sceneId)
  }

  const handleOpenScene = (event: React.MouseEvent<HTMLAnchorElement>) => {
    handleSceneLinkClick(event, chatSceneId)
  }

  const handleOpenApp = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault()
    openChatApp()
  }

  const formatTimestamp = (timestamp?: string | null) => {
    if (!timestamp) {
      return 'Just now'
    }
    // The backend writes UTC without a zone (datetime.utcnow); read as local
    // time it was off by the browser's offset.
    const date = new Date(/(Z|[+-]\d\d:?\d\d)$/i.test(timestamp) ? timestamp : `${timestamp}Z`)
    if (Number.isNaN(date.getTime())) {
      return 'Just now'
    }
    return date.toLocaleString()
  }

  const normalizeGeneratedSceneName = (sceneName: string) =>
    sceneName
      .replace(/\.$/, '')
      .replace(/^["']|["']$/g, '')
      .trim()

  const extractGeneratedSceneName = (message: string) => {
    const match = message.match(/(?:Scene generated|Generated a new scene):\s*(.+)$/)
    if (!match) {
      return null
    }
    return normalizeGeneratedSceneName(match[1])
  }

  const renderGeneratedSceneMessage = (sceneName: string) => {
    const targetScene = scenes?.find((scene) => scene.name === sceneName)
    const label = sceneName || 'Untitled scene'
    return (
      <>
        <span>Scene generated: </span>
        {targetScene && frameId !== null ? (
          <a
            href={urls.scenes(frameId, targetScene.id)}
            onClick={(event) => handleSceneLinkClick(event, targetScene.id)}
            className="text-sky-300 hover:text-sky-200 underline underline-offset-2 decoration-sky-300/70"
          >
            {label}
          </a>
        ) : (
          <span>{label}</span>
        )}
      </>
    )
  }

  const stripBracketSegments = (value: string) =>
    value
      .replace(/\s*\[[^\]]+\]\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const stripReviewIssues = (value: string) => {
    const match = value.match(/^(WARNING: Scene review issues:)\s*(\[.*\])$/)
    return match ? match[1] : value
  }

  const renderLogLine = (
    line: string,
    options: { showStage?: boolean; showDetails?: boolean } = { showStage: true, showDetails: true }
  ) => {
    const { showStage = true, showDetails = true } = options
    const lineWithReview = showDetails ? line : stripReviewIssues(line)

    const contextMatch = line.match(/^(.*Selected \d+ context items: )(.+)$/)
    if (contextMatch) {
      const [, label, items] = contextMatch
      if (!showDetails) {
        return <span>{label.trim()}</span>
      }
      const tokens = items
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
      const contextKey = `context-items:${line}`
      const isExpanded = contextItemsExpanded[contextKey] ?? false
      return (
        <div className="space-y-2">
          <button
            type="button"
            className="frameos-link text-left transition"
            onClick={() => activeChatId && toggleContextItemsExpanded(activeChatId, contextKey)}
          >
            {label.trim()}
            <span className="frame-tool-muted ml-2 text-xs">{isExpanded ? 'Hide' : 'Show'}</span>
          </button>
          {isExpanded ? (
            <div className="flex flex-wrap gap-2">
              {tokens.map((token) => {
                const typeMatch = token.match(/^\[([^\]]+)\]\s*(.*)$/)
                const typeLabel = typeMatch?.[1]
                const name = typeMatch?.[2] ?? token
                return (
                  <span
                    key={token}
                    className="frameos-tag inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs"
                  >
                    {typeLabel ? <span className="frame-tool-muted">[{typeLabel}]</span> : null}
                    <span className="break-all">{name}</span>
                  </span>
                )
              })}
            </div>
          ) : null}
        </div>
      )
    }

    const structuredMatch = line.match(/^(\d+(?:\.\d+)?s)\s+(\[[^\]]+\])\s+(.*)$/)
    if (structuredMatch) {
      const [, time, stage, message] = structuredMatch
      const statusMatch = message.match(/^(SUCCESS|ERROR):\s+(.*)$/)
      const statusMessage = statusMatch ? statusMatch[2] : message
      const filteredStatusMessage = showDetails ? statusMessage : stripReviewIssues(statusMessage)
      const generatedSceneName = extractGeneratedSceneName(statusMessage)
      return (
        <div className="flex flex-wrap gap-x-2 gap-y-1">
          <span className="frame-tool-muted">{time}</span>
          {showStage ? <span className="frameos-link">{stage}</span> : null}
          {statusMatch ? (
            <span className={clsx('font-semibold', statusMatch[1] === 'ERROR' ? 'text-red-400' : 'text-emerald-300')}>
              {statusMatch[1]}:
            </span>
          ) : null}
          {generatedSceneName ? (
            <span>{renderGeneratedSceneMessage(generatedSceneName)}</span>
          ) : statusMatch ? (
            <span>{filteredStatusMessage}</span>
          ) : (
            <span>
              {showStage
                ? filteredStatusMessage
                : stripBracketSegments(showDetails ? message : stripReviewIssues(message))}
            </span>
          )}
        </div>
      )
    }

    const sanitizedLine = showStage ? lineWithReview : stripBracketSegments(lineWithReview)
    const generatedSceneName = extractGeneratedSceneName(lineWithReview)
    if (generatedSceneName) {
      return <span>{renderGeneratedSceneMessage(generatedSceneName)}</span>
    }

    return <span>{sanitizedLine}</span>
  }

  const renderLogMessage = (messageContent: string, messageId: string, isStreaming?: boolean) => {
    const lines = messageContent ? messageContent.split('\n') : []
    const displayLines = lines.length > 0 ? lines : ['Thinking…']
    const lastLine = displayLines[displayLines.length - 1] ?? ''
    const isExpanded = logExpanded[messageId] ?? false
    const canExpand = displayLines.length > 1

    if (!isExpanded) {
      return (
        <button
          type="button"
          className={clsx('flex w-full items-start text-left', canExpand ? 'cursor-pointer' : 'cursor-default')}
          onClick={() => activeChatId && canExpand && toggleLogExpanded(activeChatId, messageId)}
          disabled={!canExpand}
        >
          {isStreaming ? <Spinner className="h-4 w-4 mr-2" /> : <span className="h-4 w-4" />}
          <span className={clsx('flex-1 text-sm', isStreaming ? 'opacity-70' : '')}>
            {renderLogLine(lastLine, { showStage: false, showDetails: false })}
          </span>
          {isStreaming ? (
            <div className="w-2">
              <span className="ai-scene-ellipsis frame-tool-muted" />
            </div>
          ) : null}
        </button>
      )
    }

    return (
      <div className="space-y-2 text-sm">
        {displayLines.map((line, index) => (
          <div key={`${line}-${index}`} className="whitespace-pre-wrap break-words">
            {renderLogLine(line)}
          </div>
        ))}
        <button
          type="button"
          className="frameos-link text-xs transition"
          onClick={() => activeChatId && toggleLogExpanded(activeChatId, messageId)}
        >
          Hide log steps
        </button>
      </div>
    )
  }

  // The Install card behind a cloud-agent add_scene_to_frame proposal: the
  // agent never deploys on its own, so this button is the only path from
  // "the assistant suggested it" to "it is on the frame".
  const renderInstallProposal = (messageId: string, card: ChatInstallProposal) => {
    const { proposal, status } = card
    const groups = proposal.declared_settings_groups
    const groupNames = groups.map((group) => cloudSettingsGroupLabels[group] ?? group).join(', ')
    const busyCard = status.state === 'approving'
    return (
      <div
        key={proposal.proposal_id}
        className="mt-3 rounded-xl border frameos-chat-proposal px-3 py-2 text-sm space-y-2"
        role="group"
        aria-label="Proposed frame install"
      >
        <div className="font-semibold">
          {proposal.already_assigned ? 'Reinstall' : 'Install'} &quot;{proposal.scene.name}&quot;
          {proposal.scene.version ? ` (version ${proposal.scene.version})` : ''} on {proposal.frame.name}
        </div>
        <div className="frame-tool-muted text-xs">
          {groups.length > 0
            ? `The scene declares that it uses your ${groupNames}; approving hands ${
                groups.length === 1 ? 'that key' : 'those keys'
              } to this frame.`
            : 'The scene declares no service keys.'}
          {proposal.frame.connected
            ? ' The frame is online, so it applies within seconds.'
            : ' The frame is offline, so the deploy is queued until it reconnects.'}
        </div>
        {status.state === 'pending' || status.state === 'approving' ? (
          <div className="flex gap-2">
            <Button
              color="primary"
              size="small"
              disabled={busyCard}
              onClick={() => activeChatId && approveInstallProposal(activeChatId, messageId, proposal.proposal_id)}
            >
              {busyCard ? 'Installing…' : 'Approve and install'}
            </Button>
            <Button
              color="secondary"
              size="small"
              disabled={busyCard}
              onClick={() => activeChatId && dismissInstallProposal(activeChatId, messageId, proposal.proposal_id)}
            >
              Dismiss
            </Button>
          </div>
        ) : null}
        {status.state === 'installed' ? (
          <div className="text-xs text-green-600">
            {status.queued ? 'Installed; the push lands when the frame reconnects.' : 'Installed and pushed.'}
          </div>
        ) : null}
        {status.state === 'dismissed' ? <div className="frame-tool-muted text-xs">Not installed.</div> : null}
        {status.state === 'failed' ? <div className="text-xs text-red-400">{status.error}</div> : null}
      </div>
    )
  }

  // Reporting what the AI wrote goes to the FrameOS team: the cloud's alone
  // (a backend's AI runs on its owner's key).
  const renderReplyReport = (message: ChatMessage) => {
    if (!isCloudMode() || !isReportableReply({ ...message, streaming: message.isStreaming })) {
      return null
    }
    if (reportDraft?.messageId === message.id) {
      return (
        <div className="mt-3 space-y-2" role="group" aria-label={AI_REPORT_TITLE}>
          <div className="font-semibold">{AI_REPORT_TITLE}</div>
          <div className="frame-tool-muted text-xs">{AI_REPORT_HINT}</div>
          <TextArea
            value={reportDraft.reason}
            placeholder={AI_REPORT_PLACEHOLDER}
            aria-label={AI_REPORT_PLACEHOLDER}
            onChange={(value) => setReportReason(value.slice(0, AI_REPORT_REASON_MAX))}
            rows={2}
            autoFocus
          />
          <div className="flex gap-2">
            <Button color="primary" size="small" disabled={!reportDraft.reason.trim()} onClick={sendReport}>
              Report
            </Button>
            <Button color="secondary" size="small" onClick={cancelReport}>
              Cancel
            </Button>
          </div>
        </div>
      )
    }
    const { report } = message
    if (report?.state === 'sent') {
      return <div className="frame-tool-muted mt-2 text-xs">{AI_REPORT_THANKS}</div>
    }
    return (
      <div className="mt-2 text-xs">
        {report?.state === 'failed' ? <div className="text-red-400">{report.error}</div> : null}
        <button
          type="button"
          className="frame-tool-muted inline-flex items-center gap-1 transition hover:underline"
          disabled={report?.state === 'sending'}
          onClick={() => startReport(message.id)}
          title={AI_REPORT_TITLE}
        >
          <FlagIcon className="h-3 w-3" />
          {report?.state === 'sending' ? 'Reporting…' : 'Report'}
        </button>
      </div>
    )
  }

  // Assistant replies are markdown (the cloud agent answers in it); user
  // messages stay plain text so typed characters are never re-interpreted.
  // The frames and scenes it names are frameos:// links to their pages.
  const renderMessageContent = (messageContent: string, isUser: boolean) =>
    isUser ? (
      <div className="whitespace-pre-wrap break-words">{messageContent}</div>
    ) : (
      <div className="chat-markdown break-words">
        <Markdown value={messageContent} inAppRoute={chatLinkRoute} />
      </div>
    )

  const renderMessageBody = (
    messageContent: string,
    isLog: boolean,
    messageId: string,
    isStreaming?: boolean,
    logContent?: string,
    isUser?: boolean
  ) => {
    if (isLog) {
      return renderLogMessage(messageContent, messageId, isStreaming)
    }

    if (logContent && (!messageContent || isStreaming)) {
      return (
        <div className="space-y-3">
          <div>{renderLogMessage(logContent, messageId, isStreaming)}</div>
          {messageContent ? renderMessageContent(messageContent, Boolean(isUser)) : null}
        </div>
      )
    }

    if (!messageContent) {
      if (isStreaming) {
        return (
          <div className="frame-tool-muted flex items-center gap-2">
            <Spinner className="h-4 w-4" />
            <span className="text-sm">Thinking…</span>
          </div>
        )
      }
      return null
    }

    const generatedSceneName = extractGeneratedSceneName(messageContent.trim())
    if (generatedSceneName) {
      return <div className="whitespace-pre-wrap break-words">{renderGeneratedSceneMessage(generatedSceneName)}</div>
    }

    return renderMessageContent(messageContent, Boolean(isUser))
  }

  return (
    <div className="flex h-full flex-col gap-3 @container">
      {missingBackendApiKey ? (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-700">
          <div className="font-semibold">OpenAI backend API key not configured.</div>
          <div className="mt-1 opacity-80">
            Add the backend API key in{' '}
            <a href={urls.settings()} className="underline underline-offset-2">
              Settings
            </a>{' '}
            to enable chat responses.
          </div>
        </div>
      ) : null}
      <div className="flex items-center justify-between">
        <div className="frame-tool-muted text-sm flex items-center gap-2">
          {isChatView ? (
            chatSceneName ? (
              <span>
                Chat about{' '}
                <a
                  href={chatSceneId && frameId !== null ? urls.scenes(frameId, chatSceneId) : '#'}
                  onClick={handleOpenScene}
                  className="frameos-link underline underline-offset-2 inline"
                >
                  &quot;{chatSceneName}&quot;
                </a>
              </span>
            ) : chatContextType === 'app' ? (
              <span>
                Chat about{' '}
                {chatAppContext?.nodeData ? (
                  <a href="#" onClick={handleOpenApp} className="frameos-link underline underline-offset-2 inline">
                    &quot;{appLabel}&quot;
                  </a>
                ) : (
                  `"${appLabel}"`
                )}
              </span>
            ) : frameId === null ? (
              'Chat about your frames'
            ) : (
              'Chat about this frame'
            )
          ) : (
            'Chats'
          )}
        </div>
        <div className="flex items-center gap-2">
          {isChatView ? (
            <Button
              color="secondary"
              size="small"
              onClick={() => backToList()}
              title="Earlier chats"
              className="flex items-center gap-1"
            >
              <ClockIcon className="h-4 w-4" aria-hidden />
              History
            </Button>
          ) : activeChatId ? (
            <Button
              color="secondary"
              size="small"
              onClick={() => selectChat(activeChatId)}
              title="Back to the open chat"
              className="flex items-center gap-1"
            >
              <ChatBubbleLeftRightIcon className="h-4 w-4" aria-hidden />
              Back to chat
            </Button>
          ) : null}
          <Button
            color="secondary"
            size="small"
            onClick={() => createChat()}
            disabled={isSubmitting}
            title="Start a new chat"
            className="flex items-center gap-1"
          >
            <PlusIcon className="h-4 w-4" aria-hidden />
            New chat
          </Button>
        </div>
      </div>
      {isChatView ? (
        <>
          <div className="flex-1 relative rounded-2xl overflow-hidden">
            {activeChatLoading ? (
              <div className="frame-tool-muted flex h-full items-center justify-center">
                <Spinner />
              </div>
            ) : messages.length === 0 ? (
              <div className="frame-tool-muted flex h-full items-center justify-center px-6 text-center text-sm">
                <div className="space-y-2">
                  <div className="frameos-strong font-medium">Start the conversation</div>
                  <div>
                    {chatContextType === 'app'
                      ? 'Ask for edits to this app, or ask questions about how it works.'
                      : chatSceneName
                        ? 'Ask for a new scene, request edits to the current scene, or ask questions about FrameOS.'
                        : frameId === null
                          ? 'Ask what is on a frame, change a frame or its scenes, or build something new.'
                          : 'Ask what is on this frame, change its settings or scenes, or build something new.'}
                  </div>
                </div>
              </div>
            ) : (
              <Virtuoso
                className="h-full overflow-y-auto"
                ref={virtuosoRef}
                scrollerRef={(node) => {
                  if (node && node instanceof HTMLElement) {
                    scrollerElementRef.current = node
                  }
                }}
                data={messages}
                followOutput={(isBottom) => (isBottom ? 'auto' : false)}
                atBottomStateChange={(bottom) => {
                  shouldStickToBottomRef.current = bottom
                  setAtBottom(bottom)
                }}
                atBottomThreshold={200}
                increaseViewportBy={{ top: 0, bottom: 300 }}
                initialTopMostItemIndex={messages.length - 1}
                itemContent={(index, message) => {
                  const isLog = message.tool === 'log'
                  const isUser = message.role === 'user'
                  if (message.isPlaceholder && !message.content && !message.logContent && !message.tool) {
                    if (!message.isStreaming) {
                      return null
                    }
                    return (
                      <div key={message.id} className={clsx('flex', isUser ? 'justify-end' : 'justify-start')}>
                        <div
                          className={clsx(
                            'mb-3 max-w-[90%] rounded-2xl border px-4 py-3 text-sm shadow-sm @md:max-w-[75%]',
                            isUser ? 'frameos-chat-bubble-user' : 'frameos-chat-bubble'
                          )}
                        >
                          <div className="frame-tool-muted flex items-center justify-between text-[11px] mb-2">
                            <span className="uppercase tracking-wide">{message.role}</span>
                          </div>
                          <div className="frame-tool-muted flex items-center gap-2 text-sm">
                            <Spinner className="h-4 w-4" />
                            <span>Thinking…</span>
                          </div>
                        </div>
                      </div>
                    )
                  }
                  return (
                    <div key={message.id} className={clsx('flex', isUser ? 'justify-end' : 'justify-start')}>
                      <div
                        className={clsx(
                          'mb-3 max-w-[90%] rounded-2xl border px-4 py-3 text-sm shadow-sm @md:max-w-[75%]',
                          isUser
                            ? 'frameos-chat-bubble-user'
                            : isLog
                              ? 'frameos-chat-bubble-log'
                              : 'frameos-chat-bubble'
                        )}
                      >
                        <div className="frame-tool-muted flex items-center justify-between text-[11px] mb-2">
                          <span className="uppercase tracking-wide">{message.role}</span>
                          {message.tool ? <span>tool: {message.tool}</span> : null}
                        </div>
                        <div>
                          {renderMessageBody(
                            message.content,
                            isLog,
                            message.id,
                            message.isStreaming,
                            message.logContent,
                            isUser
                          )}
                          {message.preview ? (
                            <a
                              href={message.preview.url}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-3 block"
                              title="Open the rendered preview"
                            >
                              <img
                                src={message.preview.url}
                                width={message.preview.width}
                                height={message.preview.height}
                                alt="Rendered preview of the scene"
                                className="h-auto max-h-96 w-auto max-w-full rounded-lg border border-slate-500/30"
                              />
                            </a>
                          ) : null}
                          {(message.proposals ?? []).map((card) => renderInstallProposal(message.id, card))}
                          {renderReplyReport(message)}
                        </div>
                      </div>
                    </div>
                  )
                }}
              />
            )}
            {!atBottom && messages.length > 0 ? (
              <Button
                onClick={() => virtuosoRef.current?.scrollToIndex({ index: messages.length - 1, behavior: 'smooth' })}
                color="secondary"
                size="small"
                className="absolute right-4 bottom-4"
              >
                Scroll to latest
              </Button>
            ) : null}
          </div>
          {error ? <div className="text-xs text-red-400 pt-2">{error}</div> : null}
          <TextArea
            value={input}
            placeholder={
              chatContextType === 'app'
                ? 'Describe a change to this app, or ask about it...'
                : 'Describe a new scene, request a change, or ask a question...'
            }
            onChange={(value) => setInput(value)}
            onKeyDown={handleKeyDown}
            rows={3}
            className="min-h-24"
          />
          <div className="frame-tool-muted flex items-center justify-between text-xs">
            <span>{contextSelectionSummary ?? 'Enter to send, Shift + Enter for a new line'}</span>
            <Button
              color={sendButtonColor}
              size="tiny"
              onClick={handleSubmit}
              disabled={isSubmitting || !input.trim() || missingBackendApiKey}
            >
              {isSubmitting ? 'Sending…' : 'Send'}
            </Button>
          </div>
        </>
      ) : (
        <div className="frameos-inset flex-1 rounded-2xl border p-4 space-y-4 overflow-y-auto">
          {isLoadingChats ? (
            <div className="frame-tool-muted flex h-full items-center justify-center">
              <Spinner />
            </div>
          ) : visibleChats.length === 0 ? (
            <div className="frame-tool-muted text-sm">No earlier chats yet.</div>
          ) : (
            <div className="space-y-2">
              {visibleChats.map((chat) => {
                const isActive = chat.id === activeChatId
                const title = chatTitleForChat(chat)
                return (
                  <button
                    key={chat.id}
                    type="button"
                    className={clsx(
                      'w-full text-left rounded-xl border px-4 py-3 transition',
                      isActive
                        ? 'frameos-primary-soft-active frameos-primary-border-strong'
                        : 'frameos-chat-bubble hover:bg-white/70'
                    )}
                    onClick={() => selectChat(chat.id)}
                  >
                    <div className="truncate text-sm font-medium">{title ?? chatLabelForChat(chat)}</div>
                    <div className="frame-tool-muted mt-1 flex items-center justify-between gap-2 text-xs">
                      <span className="truncate">{title ? chatLabelForChat(chat) : null}</span>
                      <span className="shrink-0">{formatTimestamp(chat.updatedAt)}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
          {hasMoreChats ? (
            <div className="flex justify-center pt-2">
              <Button color="secondary" size="small" onClick={() => loadMoreChats()} disabled={isLoadingMoreChats}>
                {isLoadingMoreChats ? 'Loading…' : 'Load more'}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
