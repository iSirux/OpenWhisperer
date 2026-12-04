<script lang="ts">
  import { onMount, onDestroy, tick } from "svelte";
  import {
    sdkSessions,
    parkedTurnsOf,
    primaryParkedTurn,
    findParkedGhostMessage,
    type SdkMessage,
    type SdkSession,
    type SdkImageContent,
    type EffortLevel,
    type PlanningAnswer,
    type RateLimitedState,
  } from "$lib/stores/sdkSessions";
  import {
    recording,
    isRecording,
    isTranscribing,
    type AutoStopRequest,
  } from "$lib/stores/recording";
  import { settings } from "$lib/stores/settings";
  import { repos, isAutoRepoSelected } from "$lib/stores/repos";
  import { overlay } from "$lib/stores/overlay";
  import { invoke } from "@tauri-apps/api/core";
  import { listen, type UnlistenFn } from "@tauri-apps/api/event";
  import { playVoiceCommandSound } from "$lib/utils/sound";
  import SdkUsageBar from "./sdk/SdkUsageBar.svelte";
  import SdkMessageComponent from "./sdk/SdkMessage.svelte";
  import SdkLoadingIndicator from "./sdk/SdkLoadingIndicator.svelte";
  import SdkPromptInput from "./sdk/SdkPromptInput.svelte";
  import SessionRecordingHeader from "./sdk/SessionRecordingHeader.svelte";
  import SdkQuickActions from "./sdk/SdkQuickActions.svelte";
  import SessionDock from "./sdk/SessionDock.svelte";
  import { PaneGroup, Pane, PaneResizer } from "paneforge";
  import { dockOrientation } from "$lib/stores/dockOrientation";
  import { sessionPrs } from "$lib/stores/sessionPrs";
  import { validation, validationRuns, defaultRunOptionsForSession } from "$lib/stores/validation";
  import AskUserQuestionWizard from "./sdk/AskUserQuestionWizard.svelte";
  import PlanApprovalDialog from "./sdk/PlanApprovalDialog.svelte";
  import CodexApprovalDialog from "./sdk/CodexApprovalDialog.svelte";
  import ContextOverflowBanner from "./sdk/ContextOverflowBanner.svelte";
  import RateLimitBanner from "./sdk/RateLimitBanner.svelte";
  import QueuedTurnGhost from "./sdk/QueuedTurnGhost.svelte";
  import { openImage } from "$lib/stores/imageViewer";
  import { type QueueWindow } from "$lib/stores/queueDetection";
  import { schedules, type RecurrenceRule } from "$lib/stores/schedules";
  import { type SendTiming } from "$lib/utils/sendTiming";
  import {
    selectionQuote,
    type QuoteSelection,
  } from "$lib/actions/selectionQuote";
  import SelectionReplyPopover from "./sdk/SelectionReplyPopover.svelte";
  import { blockReply, blockQuoteText, type HoveredBlock } from "$lib/actions/blockReply";
  import BlockReplyButton from "./sdk/BlockReplyButton.svelte";
  import { formatQuote, QUOTE_MESSAGE_MAX_CHARS } from "$lib/utils/quote";
  import { formatScheduleTarget, formatToolRunDuration } from "$lib/utils/duration";
  import SdkToolGrid from "./sdk/SdkToolGrid.svelte";
  import LaunchBar from "./sdk/LaunchBar.svelte";
  import { launchStore, getLaunchRuntime, queuedLaunch } from "$lib/stores/launchProfiles";
  import { findRepoById } from "$lib/stores/repos";
  import SdkTaskBlock from "./sdk/SdkTaskBlock.svelte";
  import ModelSelector from "./ModelSelector.svelte";
  import EffortToggle from "./EffortToggle.svelte";
  import {
    renderItemsEquivalent,
    messageRenderKey,
    type RenderItem,
  } from "./sdk/sdkViewMessageProcessing";
  import {
    createContinuationRouter,
    createSdkMessageProcessor,
    createRenderItemsBuilder,
    createMessageIndexer,
  } from "./sdk/incrementalRenderPipeline";
  import {
    recommendModel,
    recommendRepo,
    isModelRecommendationEnabled,
    isRepoAutoSelectEnabled,
    isTranscriptionCleanupEnabled,
    needsUserConfirmation,
  } from "$lib/utils/llm";
  import {
    processVoiceCommands,
    cleanupTranscript,
    buildSingleRepoContext,
  } from "$lib/composables/useTranscriptionProcessor.svelte";
  import { debugRecordings } from "$lib/stores/debugRecordings";
  import { activeSdkSessionId, previousActiveSessionId } from "$lib/stores/sdkSessions";
  import { focusedPaneSessionId } from "$lib/stores/panes";
  import { get } from "svelte/store";

  let { sessionId }: { sessionId: string } = $props();

  let copiedMessageId = $state<number | null>(null);
  let messagesEl: HTMLDivElement;
  // $state.raw, not $state: the store hands us immutable snapshots and replaces
  // the whole session on every change. A deep $state proxy wrapped each new
  // snapshot in a fresh proxy tree, so every message read through it was a NEW
  // object on every tick — defeating every identity-based cache below (and
  // proxying thousands of messages per event).
  let session = $state.raw<SdkSession | null>(null);
  let unsubscribe: (() => void) | undefined;

  // Persist across SdkView component remounts (session switches can recreate component instances).
  // renderWindow/itemCount let a restore reveal the same older items as when
  // the position was saved, so the absolute scrollTop still lands on the same
  // content (new items only ever append at the bottom).
  type SessionScrollState = {
    scrollTop: number;
    stickToBottom: boolean;
    renderWindow?: number;
    itemCount?: number;
  };
  const SCROLL_STATE_KEY = "__openWhispererSdkViewScrollStates__";
  type GlobalWithSdkScrollStates = typeof globalThis & {
    __openWhispererSdkViewScrollStates__?: Map<string, SessionScrollState>;
  };
  const scrollStates =
    (globalThis as GlobalWithSdkScrollStates)[SCROLL_STATE_KEY] ??
    (((globalThis as GlobalWithSdkScrollStates)[SCROLL_STATE_KEY] =
      new Map<string, SessionScrollState>()));

  let messages = $derived(session?.messages ?? []);
  // A deliberately-parked turn (Smart Queue "send when idle" / "at next reset") is
  // carried in the transcript as a flagged user message but rendered as a pinned
  // "ghost" bubble at the bottom instead — so pull it out of the scrolling flow. It
  // can be buried mid-array when the still-running turn keeps appending, so we find
  // it by flag (findLast, to match the latest parked turn) rather than by position.
  // Several turns can be parked at once; each gets its own ghost, oldest first.
  let ghosts = $derived.by(() => {
    const pairs: { turn: RateLimitedState; message: SdkMessage }[] = [];
    if (!session) return pairs;
    for (const turn of parkedTurnsOf(session)) {
      // Only deliberately-parked turns (not a real mid-run rate-limit rejection) render
      // as a ghost; the latter keeps the top banner.
      if (turn.reason === "rate_limit") continue;
      const message = findParkedGhostMessage(messages, turn);
      // Never pair one bubble with two turns (possible only for legacy unpaired ghosts).
      if (message && !pairs.some((p) => p.message === message)) pairs.push({ turn, message });
    }
    return pairs;
  });
  let ghostMessages = $derived(new Set(ghosts.map((g) => g.message)));
  // A turn rejected mid-run by a rate limit keeps the top banner instead of a ghost.
  let rateLimitTurn = $derived(session ? primaryParkedTurn(session, "rate_limit") : undefined);
  let visibleMessages = $derived(
    ghostMessages.size > 0 ? messages.filter((m) => !ghostMessages.has(m)) : messages,
  );
  // Incremental pipeline: each builder diffs against its previous input and only
  // processes what changed (appends, in-place replacements), falling back to a
  // full rebuild otherwise. Output is identical to processSdkMessages /
  // buildRenderItems (see incrementalRenderPipeline.test.ts).
  // Re-parent a SendMessage-continued subagent's new work onto its continuation block.
  const continuationRouter = createContinuationRouter();
  const messageProcessor = createSdkMessageProcessor();
  const renderItemsBuilder = createRenderItemsBuilder();
  const messageIndexer = createMessageIndexer();
  let routedMessages = $derived(continuationRouter.update(visibleMessages));
  let processedMessages = $derived(messageProcessor.update(routedMessages));
  let renderItems = $derived(
    renderItemsBuilder.update(processedMessages, $settings.tool_display_mode === "grid"),
  );

  // --- Render windowing -----------------------------------------------------
  // Long-running sessions accumulate thousands of messages (observed 2400+).
  // Mounting every message component at once on session switch (this view is
  // rebuilt via {#key sessionId}) runs markdown + syntax highlighting for each
  // synchronously and blocks the WebView main thread long enough to freeze the
  // whole UI. Render only the most recent window; older items are revealed on
  // demand. Reset happens for free because {#key sessionId} recreates this view.
  const RENDER_WINDOW_INITIAL = 200;
  const RENDER_WINDOW_STEP = 300;
  let renderWindow = $state(RENDER_WINDOW_INITIAL);
  let hiddenItemCount = $derived.by(() => {
    let hidden = Math.max(0, renderItems.length - renderWindow);
    // Never hide the plan-approval anchor (lives near the tail, but guard anyway)
    // or its inline dialog would vanish while awaiting approval.
    if (planApprovalAnchorIndex >= 0 && hidden > planApprovalAnchorIndex) {
      hidden = planApprovalAnchorIndex;
    }
    return hidden;
  });
  let visibleRenderItems = $derived(
    hiddenItemCount > 0 ? renderItems.slice(hiddenItemCount) : renderItems,
  );

  // Collision-free keys for the message {#each}. Raw values are NOT unique:
  // message timestamps (ms) can collide within an event burst, and continuing a
  // background agent via SendMessage re-emits task_started with the SAME taskId
  // as the original Agent launch. Duplicate keys hang Svelte's keyed-each
  // reconciliation — observed as a whole-app freeze on any session containing a
  // continued agent. The occurrence counter is deterministic because item order
  // is stable across recomputes. Tool calls are keyed by toolUseId (see
  // messageRenderKey) so a finishing tool updates in place instead of remounting.
  //
  // The wrappers are also memoized across recomputes: `buildRenderItems` runs
  // from scratch on every store tick and hands back brand-new objects even for
  // rows nothing touched, which would invalidate the props of every mounted
  // message component (re-running markdown, tool formatting and DOM work for the
  // whole window) on each streaming delta. Reusing the previous tick's wrapper
  // when the item is equivalent keeps per-tick work proportional to what
  // actually changed — the difference between "scales" and "freezes" on a
  // thousand-message session.
  let prevKeyedItems = new Map<string, { item: RenderItem; key: string }>();
  let keyedVisibleItems = $derived.by(() => {
    const seen = new Map<string, number>();
    const next = new Map<string, { item: RenderItem; key: string }>();
    const result = visibleRenderItems.map((item) => {
      let base: string;
      if (item.type === "message") {
        base = messageRenderKey(item.message);
      } else if (item.type === "task") {
        base = `task-${item.taskStarted.toolUseId || item.taskStarted.taskId || item.taskStarted.timestamp}`;
      } else {
        base = `tool-group-${item.tools[0] ? messageRenderKey(item.tools[0]) : 0}`;
      }
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      const key = n === 0 ? base : `${base}#${n}`;

      const prev = prevKeyedItems.get(key);
      const entry =
        prev && renderItemsEquivalent(prev.item, item) ? prev : { item, key };
      next.set(key, entry);
      return entry;
    });
    prevKeyedItems = next;
    return result;
  });

  // Original-index lookup for the raw messages array, maintained incrementally
  // instead of scanning per rendered row. The template asks for this for every
  // visible message (fork support), so the naive findIndex made each store tick
  // cost O(window x total messages) — ~500k comparisons on a 6000-message
  // session, every single streaming delta.
  //
  // First-match-wins, matching the findIndex semantics it replaces.
  let messageIndexLookup = $derived(messageIndexer.update(messages));

  let status = $derived(session?.status ?? "idle");
  let isQuerying = $derived(status === "querying");
  let isPendingRepo = $derived(status === "pending_repo");
  let isInitializing = $derived(status === "initializing");
  let isPendingTranscription = $derived(status === "pending_transcription");
  // Note: isLoading is suppressed when the session is waiting for user input
  // (plan approval or AskUserQuestion) to avoid showing a spinner alongside the dialog.
  let isWaitingForUserInput = $derived(!!session?.pendingPlanApproval || !!session?.pendingCodexApproval || !!(session?.askUserQuestion?.questions?.length));
  let isLoading = $derived((isQuerying || isInitializing) && !isWaitingForUserInput);

  // Idle with history: gates the outcome banner and the AI-generated contextual
  // quick actions (custom/builtin quick actions show whenever the input does).
  let isIdleWithHistory = $derived(
    status === "idle" &&
      messages.length > 0 &&
      !isPendingRepo &&
      !isPendingTranscription,
  );
  let generatedQuickActions = $derived(session?.aiMetadata?.quickActions);
  let sessionOutcome = $derived(session?.aiMetadata?.outcome);
  let sessionCategory = $derived(session?.aiMetadata?.category);
  let isNewChat = $derived(messages.length === 0 && status === "idle");
  // Semi-stop state: the main agent's turn ended (sdk-done) but background subagents or
  // background commands are still running, so completion was deferred. Server-classified
  // commands can linger past a Done/idle status — surface everything so the UI never reads
  // as fully finished while real work continues. See SdkSession.liveSubagentIds /
  // liveBackgroundTasks.
  let completionDeferred = $derived(session?.completionDeferred ?? false);
  let liveSubagentCount = $derived(session?.liveSubagentIds?.length ?? 0);
  let liveBackgroundTasks = $derived(session?.liveBackgroundTasks ?? []);
  // Background agents are seen through two channels (SubagentStart/Stop hooks and the task
  // system) with uncorrelatable ids — take the max rather than double-counting.
  let liveAgentCount = $derived(
    Math.max(liveSubagentCount, liveBackgroundTasks.filter((t) => t.kind === "agent").length),
  );
  let liveCommandTasks = $derived(liveBackgroundTasks.filter((t) => t.kind === "command"));
  let liveServerTasks = $derived(liveBackgroundTasks.filter((t) => t.kind === "server"));
  let autoModelRequested = $derived(session?.autoModelRequested ?? false);
  let sessionEffortLevel = $derived(session?.effortLevel ?? null);
  let forkSourceLabel = $derived(session?.forkedFromSessionLabel ?? "");
  let isForkSession = $derived(!!session?.forkedFromSessionId);
  let usage = $derived(session?.usage);
  let hasUsageData = $derived(
    !!usage &&
      (usage.totalInputTokens > 0 ||
        usage.totalOutputTokens > 0 ||
        usage.totalCacheReadTokens > 0 ||
        usage.totalCacheCreationTokens > 0 ||
        usage.progressiveInputTokens > 0 ||
        usage.progressiveOutputTokens > 0 ||
        usage.progressiveCacheReadTokens > 0 ||
        usage.progressiveCacheCreationTokens > 0),
  );
  // Determine if user is paying via API key (show cost) vs OAuth/subscription (hide cost)
  let usesApiKey = $state(false);
  $effect(() => {
    const provider = session?.provider;
    // Re-run when provider changes
    (async () => {
      try {
        if (provider === "openai") {
          usesApiKey = await invoke<boolean>("has_openai_api_key");
        } else {
          const auth = await invoke<{
            hasEnvKey: boolean;
            hasOAuth: boolean;
            hasKeyringKey: boolean;
          }>("check_claude_auth");
          usesApiKey = auth.hasEnvKey || auth.hasKeyringKey;
        }
      } catch {
        usesApiKey = false;
      }
    })();
  });

  let pendingRepoSelection = $derived(session?.pendingRepoSelection);
  let pendingTranscription = $derived(session?.pendingTranscription);
  let draftPrompt = $derived(session?.draftPrompt ?? "");
  let draftImages = $derived(session?.draftImages ?? []);

  // AskUserQuestion state
  let askUserQuestion = $derived(session?.askUserQuestion);
  let hasAskUserQuestions = $derived(!!(askUserQuestion?.questions?.length));

  // Plan approval state (ExitPlanMode interception)
  let pendingPlanApprovalRaw = $derived(session?.pendingPlanApproval);
  let hasPlanApproval = $derived(!!pendingPlanApprovalRaw);
  // Enrich pendingPlanApproval with plan content from ExitPlanMode message input
  // (fallback for sessions where plan wasn't extracted into state)
  let pendingPlanApproval = $derived.by(() => {
    if (!pendingPlanApprovalRaw) return undefined;
    if (pendingPlanApprovalRaw.plan) return pendingPlanApprovalRaw;
    // Find the ExitPlanMode message and extract plan from its input
    const messages = session?.messages;
    if (!messages) return pendingPlanApprovalRaw;
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg.type === 'tool_start' && msg.tool === 'ExitPlanMode') {
        const plan = (msg.input as { plan?: string })?.plan;
        if (plan) {
          return { ...pendingPlanApprovalRaw, plan };
        }
        break;
      }
    }
    return pendingPlanApprovalRaw;
  });
  $effect(() => {
    if (hasPlanApproval) {
      console.log(`[SdkView] Plan approval dialog should render (session: ${sessionId}, anchorIndex: ${planApprovalAnchorIndex}, renderItems: ${renderItems.length})`);
    }
  });
  let planApprovalAnchorIndex = $derived.by(() => {
    if (!hasPlanApproval || !pendingPlanApproval) return -1;

    const isPlanApprovalToolMessage = (msg: SdkMessage) =>
      (msg.type === "tool_start" || msg.type === "tool_result") &&
      msg.tool === "ExitPlanMode";

    // Prefer anchoring directly after the plan-approval tool (ExitPlanMode).
    for (let i = renderItems.length - 1; i >= 0; i -= 1) {
      const item = renderItems[i];
      if (
        (item.type === "message" && isPlanApprovalToolMessage(item.message)) ||
        (item.type === "tool_group" &&
          item.tools.some((toolMsg) => isPlanApprovalToolMessage(toolMsg)))
      ) {
        return i;
      }
    }

    return -1;
  });

  // Show completed recording header when we have recording data but session is no longer pending
  let hasCompletedRecordingData = $derived(
    !isPendingTranscription &&
      pendingTranscription &&
      (pendingTranscription.audioVisualizationHistory?.length ||
        pendingTranscription.transcript ||
        pendingTranscription.modelRecommendation ||
        pendingTranscription.repoRecommendation),
  );

  // Reference to prompt input for focus and draft access
  let promptInputRef:
    | {
        focus: () => void;
        clearInput: () => void;
        getCurrentDraft: () => { prompt: string; images: SdkImageContent[] };
        appendToPrompt: (text: string) => void;
        insertQuote: (line: string) => void;
        loadForEdit: (text: string, images?: SdkImageContent[]) => void;
      }
    | undefined;

  // Expose focus function for external use
  export function focusPromptInput() {
    promptInputRef?.focus();
  }

  export async function startInlineRecording() {
    await handleStartInlineRecording();
  }

  export async function stopInlineRecording() {
    await handleStopInlineRecording();
  }

  // Record-and-send variant (the mic-button flow) for the page-level
  // modifier+Space hold: transcribes and sends to the session on stop, with the
  // send timing chosen by the held modifier combo (see utils/sendTiming.ts).
  export async function startSendRecording() {
    await handleStartRecording();
  }

  export async function stopSendRecording(timing: SendTiming = "now") {
    await handleStopRecording(timing);
  }

  // Track previous session ID to save draft and scroll position before switching
  let prevSessionId = $state(sessionId);
  let restoredSessionId = $state<string | null>(null);

  // True while a restore is settling: the clamped scroll events it causes must
  // not overwrite the saved position.
  let restoringScroll = false;
  let restoreStartedFor: string | null = null;

  function persistCurrentScrollState(targetSessionId = sessionId) {
    // A detached or hidden scroller reads scrollHeight 0, which would look like
    // "at the bottom" — e.g. in onDestroy, where the {#key} remount has already
    // removed the DOM. The scroll handler keeps the state current anyway.
    if (
      !messagesEl ||
      restoringScroll ||
      !messagesEl.isConnected ||
      messagesEl.clientHeight === 0
    )
      return;
    const threshold = 100;
    const distanceFromBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    const stickToBottom = distanceFromBottom < threshold;
    scrollStates.set(targetSessionId, {
      scrollTop: messagesEl.scrollTop,
      stickToBottom,
      renderWindow,
      itemCount: renderItems.length,
    });
  }

  async function restoreScrollState(targetSessionId = sessionId) {
    if (!messagesEl) return;
    const savedState = scrollStates.get(targetSessionId);
    if (!savedState || savedState.stickToBottom) {
      await tick();
      if (!messagesEl) return;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      persistCurrentScrollState(targetSessionId);
      checkIfNearBottom();
      return;
    }

    // Keep the same number of older items hidden as when the position was
    // saved, so items above the viewport are unchanged.
    if (savedState.renderWindow !== undefined) {
      const grown = Math.max(
        0,
        renderItems.length - (savedState.itemCount ?? renderItems.length),
      );
      renderWindow = Math.max(
        RENDER_WINDOW_INITIAL,
        savedState.renderWindow + grown,
      );
    }

    restoringScroll = true;
    try {
      await tick();
      // Markdown, highlighting and images can still change heights for a few
      // frames after mount; re-apply so the offset isn't left clamped short.
      for (let frame = 0; frame < 6; frame++) {
        if (!messagesEl || sessionId !== targetSessionId) return;
        messagesEl.scrollTop = savedState.scrollTop;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    } finally {
      restoringScroll = false;
    }
    checkIfNearBottom();
  }

  // Restore scroll position when the session changes without a remount
  // (the old session's position is already saved by the scroll handler; the
  // DOM here already shows the new session, so don't save from it).
  $effect(() => {
    if (sessionId !== prevSessionId) {
      prevSessionId = sessionId;
      restoredSessionId = null;
      restoreStartedFor = sessionId;

      // Restore scroll position for the NEW session after DOM updates
      restoreScrollState(sessionId).then(() => {
        restoredSessionId = sessionId;
      });
    }
  });

  // Initial mount/restoration path for the currently active session.
  $effect(() => {
    // Wait for the session so the transcript is rendered before restoring.
    if (
      !messagesEl ||
      !session ||
      restoredSessionId === sessionId ||
      restoreStartedFor === sessionId
    )
      return;
    restoreStartedFor = sessionId;
    restoreScrollState(sessionId).then(() => {
      restoredSessionId = sessionId;
    });
  });

  // Repo and branch info
  let cwd = $derived(session?.cwd ?? "");
  // Return empty for auto mode (no cwd or cwd is '.')
  let repoName = $derived(
    !cwd || cwd === "." ? "" : cwd.split(/[/\\]/).pop() || cwd,
  );
  let sessionModel = $derived(session?.model ?? "");
  let forkedMessageCount = $derived(session?.forkedMessageCount ?? 0);

  // Launch profiles for the current repo
  let sessionRepoId = $derived(session?.repoId ?? "");
  let sessionRepo = $derived(
    sessionRepoId ? findRepoById($repos.list, sessionRepoId) : null,
  );
  let repoLaunchProfiles = $derived(sessionRepo?.launch_profiles ?? []);
  let repoLaunchCommands = $derived(sessionRepo?.launch_commands ?? []);
  let hasLaunchProfiles = $derived(repoLaunchProfiles.length > 0);

  // --- PR lifecycle (detect / view / merge) ---------------------------------
  let prEntry = $derived($sessionPrs.get(sessionId));
  // Detect the session branch's PR when idle; force-refresh right after a turn
  // ends (the agent may have just pushed/created the PR).
  let wasQuerying = false;
  $effect(() => {
    const s = session;
    const querying = isQuerying;
    const justFinished = wasQuerying && !querying;
    wasQuerying = querying;
    if (!s || querying) return;
    if (!(s.currentBranch || s.createdBranch)) return;
    void sessionPrs.detectIfStale(s, justFinished);
  });

  let branch = $state<string | null>(null);
  let lastFetchedBranchCwd = "";

  // Fetch git branch when cwd actually changes (skip for auto mode)
  $effect(() => {
    // Only fetch if cwd actually changed
    if (cwd !== lastFetchedBranchCwd) {
      lastFetchedBranchCwd = cwd;
      if (cwd && cwd !== ".") {
        invoke<string>("get_git_branch", { repoPath: cwd })
          .then((b) => {
            branch = b;
          })
          .catch(() => {
            branch = null;
          });
      } else {
        branch = null;
      }
    }
  });

  // Get the first user prompt to display as session identifier
  let firstPrompt = $derived(() => {
    const firstUserMessage = messages.find((m) => m.type === "user");
    if (!firstUserMessage?.content) return null;
    return firstUserMessage.content.trim() || null;
  });

  // Scoped voice commands: while THIS view owns the live recording, a spoken
  // command ("send it", "cancel that", ...) stops the recording here — the
  // stop path's transcript processing routes cancel/transcribe/send within
  // this session. The global voice-command handler deliberately ignores
  // view-owned recordings (recording.getOwner() !== 'global'), so without
  // this listener spoken commands would only apply on manual stop.
  let unlistenVoiceCommand: UnlistenFn | null = null;
  let unsubscribeRecordingAborted: (() => void) | null = null;

  // Epoch (recording.startRecording's return) of the recording THIS view
  // started. The local isRecording*ForCurrentSession flags can outlive it (a
  // cancel/discard from elsewhere never runs our stop path), so "is the live
  // recording ours" checks the epoch too.
  let myRecordingEpoch: number | null = null;

  function ownsLiveRecording(): boolean {
    return (
      myRecordingEpoch !== null &&
      myRecordingEpoch === recording.currentEpoch() &&
      get(isRecording)
    );
  }

  // Our live recording was cancelled/discarded out from under us (overlay
  // Discard, a cancel voice command elsewhere, ...): drop the stale flags.
  function handleRecordingAborted(epoch: number) {
    if (epoch !== myRecordingEpoch) return;
    myRecordingEpoch = null;
    isRecordingForCurrentSession = false;
    isInlineRecordingForCurrentSession = false;
    pendingReplyTiming = null;
  }

  // Max-length auto-stop (recording.ts watchdog → recordingFlow) for a
  // view-owned recording: claim it and stop through our normal path, exactly
  // like pressing stop — send to the session, or append to the draft.
  function handleRecordingAutoStop(event: Event) {
    const request = (event as CustomEvent<AutoStopRequest>).detail;
    if (request?.owner !== "view" || !ownsLiveRecording()) return;
    if (isRecordingForCurrentSession) {
      event.preventDefault();
      void handleStopRecording();
    } else if (isInlineRecordingForCurrentSession) {
      event.preventDefault();
      void handleStopInlineRecording();
    }
  }

  function sameElements<T>(a: readonly T[] | undefined, b: readonly T[] | undefined): boolean {
    if (a === b) return true;
    const aa = a ?? [];
    const bb = b ?? [];
    return aa.length === bb.length && aa.every((x, i) => x === bb[i]);
  }

  onMount(() => {
    console.log(`[SdkView] Mount (session: ${sessionId})`);

    if (messagesEl) {
      messagesResizeObserver = new ResizeObserver(repinBottomAfterResize);
      messagesResizeObserver.observe(messagesEl);
    }

    listen("voice-command-triggered", async () => {
      // Only the pane that started the recording reacts (multiple SdkViews
      // can be mounted in split panes).
      if (!isRecordingForCurrentSession || !ownsLiveRecording()) return;
      if (get(settings).audio.play_sound_on_voice_command) {
        playVoiceCommandSound();
      }
      await handleStopRecording();
    }).then((unlisten) => {
      unlistenVoiceCommand = unlisten;
    });

    unsubscribeRecordingAborted = recording.onRecordingAborted(handleRecordingAborted);
    window.addEventListener("recording-auto-stop", handleRecordingAutoStop);

    unsubscribe = sdkSessions.subscribe((sessions) => {
      const found = sessions.find((s) => s.id === sessionId);
      if (!session && found?.pendingPlanApproval) {
        console.log(`[SdkView] Initial mount found pendingPlanApproval (session: ${sessionId})`);
      }
      // Only update if session changed meaningfully (avoid reactive updates from audio visualization)
      if (found !== session) {
        // Check if key fields actually changed
        // Reference comparisons throughout: the store is immutable, so a changed
        // field is always a new object/array. (Comparing `messages` by length
        // missed thinking-end's same-length in-place replacement, leaving the
        // thinking card stuck on "Thinking"; JSON.stringify of draft images
        // serialized base64 on every tick.)
        const statusChanged = found?.status !== session?.status;
        const messagesChanged = found?.messages !== session?.messages;
        const cwdChanged = found?.cwd !== session?.cwd;
        const modelChanged = found?.model !== session?.model;
        const usageChanged =
          found?.usage?.totalInputTokens !== session?.usage?.totalInputTokens ||
          found?.usage?.totalOutputTokens !==
            session?.usage?.totalOutputTokens ||
          found?.usage?.totalCacheReadTokens !==
            session?.usage?.totalCacheReadTokens ||
          found?.usage?.totalCacheCreationTokens !==
            session?.usage?.totalCacheCreationTokens ||
          found?.usage?.contextUsagePercent !==
            session?.usage?.contextUsagePercent ||
          found?.usage?.contextWindow !== session?.usage?.contextWindow ||
          found?.usage?.progressiveInputTokens !==
            session?.usage?.progressiveInputTokens ||
          found?.usage?.progressiveOutputTokens !==
            session?.usage?.progressiveOutputTokens ||
          found?.usage?.progressiveCacheReadTokens !==
            session?.usage?.progressiveCacheReadTokens ||
          found?.usage?.progressiveCacheCreationTokens !==
            session?.usage?.progressiveCacheCreationTokens;
        const pendingChanged =
          found?.pendingTranscription?.status !==
            session?.pendingTranscription?.status ||
          found?.pendingTranscription?.transcript !==
            session?.pendingTranscription?.transcript;
        const aiMetadataChanged =
          found?.aiMetadata?.outcome !== session?.aiMetadata?.outcome ||
          found?.aiMetadata?.category !== session?.aiMetadata?.category ||
          found?.aiMetadata?.name !== session?.aiMetadata?.name ||
          found?.aiMetadata?.quickActions?.length !==
            session?.aiMetadata?.quickActions?.length;
        const askUserQuestionChanged =
          found?.askUserQuestion !== session?.askUserQuestion;
        // updateDraft re-filters the image list on every call, so compare its
        // elements rather than the array itself.
        const draftChanged =
          found?.draftPrompt !== session?.draftPrompt ||
          !sameElements(found?.draftImages, session?.draftImages);
        const planApprovalChanged =
          found?.pendingPlanApproval !== session?.pendingPlanApproval;
        const codexApprovalChanged =
          found?.pendingCodexApproval?.requestId !==
            session?.pendingCodexApproval?.requestId;
        const autocompactChanged =
          found?.autocompactEnabled !== session?.autocompactEnabled;
        const contextOverflowChanged =
          !!found?.contextOverflow !== !!session?.contextOverflow;
        const failedRecordingChanged =
          found?.failedRecording?.audioId !==
            session?.failedRecording?.audioId ||
          found?.failedRecording?.error !== session?.failedRecording?.error;

        if (
          !session ||
          statusChanged ||
          messagesChanged ||
          cwdChanged ||
          modelChanged ||
          usageChanged ||
          pendingChanged ||
          aiMetadataChanged ||
          askUserQuestionChanged ||
          draftChanged ||
          planApprovalChanged ||
          codexApprovalChanged ||
          autocompactChanged ||
          contextOverflowChanged ||
          failedRecordingChanged
        ) {
          if (planApprovalChanged) {
            console.log(`[SdkView] pendingPlanApproval changed (session: ${sessionId}, was: ${!!session?.pendingPlanApproval}, now: ${!!found?.pendingPlanApproval})`);
          }
          session = found || null;
        }
      }
    });
  });

  onDestroy(() => {
    console.log(`[SdkView] Destroy (session: ${sessionId}, hasPlanApproval: ${hasPlanApproval})`);
    messagesResizeObserver?.disconnect();
    messagesResizeObserver = undefined;
    persistCurrentScrollState(sessionId);
    // A follow-up recording started from THIS view is still live when the view is
    // torn down (user switched session/pane/view mid-recording). Don't orphan it —
    // stop, transcribe, and stash the text in the session draft (store-backed, so
    // it survives the unmount and reappears when the session is reopened) instead
    // of leaving the mic running with no UI to stop it. The local flags guarantee
    // this recording is ours, so we never hijack a global/other-view recording.
    if (
      ownsLiveRecording() &&
      (isRecordingForCurrentSession || isInlineRecordingForCurrentSession)
    ) {
      void handleStopInlineRecording();
    }
    unsubscribe?.();
    unlistenVoiceCommand?.();
    unlistenVoiceCommand = null;
    unsubscribeRecordingAborted?.();
    unsubscribeRecordingAborted = null;
    window.removeEventListener("recording-auto-stop", handleRecordingAutoStop);
  });

  // Keep bottom lock behavior when new content arrives.
  let userIsNearBottom = $state(true);
  let showGoToTop = $state(false);
  const GO_TO_TOP_SCROLL_THRESHOLD = 300;

  function checkIfNearBottom() {
    if (!messagesEl) return;
    const threshold = 100;
    const distanceFromBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    userIsNearBottom = distanceFromBottom < threshold;
    showGoToTop = messagesEl.scrollTop > GO_TO_TOP_SCROLL_THRESHOLD;
    persistCurrentScrollState(sessionId);
  }

  function scrollToTop() {
    if (messagesEl) messagesEl.scrollTop = 0;
  }

  // The dock (PR / validation panel) opening takes height away from the
  // transcript pane. A viewport resize never moves scrollTop, so a transcript
  // that was pinned to the bottom suddenly reads as having scrolled up by the
  // dock's height. Re-pin on any resize of the scroller while the user is
  // sticking to the bottom (also covers the usage bar appearing, window
  // resizes, and the horizontal dock reflowing the content).
  let messagesResizeObserver: ResizeObserver | undefined;

  function repinBottomAfterResize() {
    if (!messagesEl) return;
    const state = scrollStates.get(sessionId);
    if (!(state?.stickToBottom ?? userIsNearBottom)) return;
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // Mark session as read when user interacts with the view
  function markAsReadOnInteraction() {
    if (session?.unread) {
      sdkSessions.markAsRead(sessionId);
    }
  }

  $effect(() => {
    // Re-run when messages or rendered content shape changes.
    const _messagesLength = messages.length;
    const _renderItemCount = renderItems.length;
    const _lastMessage = messages.length ? messages[messages.length - 1] : null;
    const _lastContent = _lastMessage?.content ?? _lastMessage?.output ?? "";

    if (!messagesEl) return;
    const state = scrollStates.get(sessionId);
    const shouldStick = state?.stickToBottom ?? userIsNearBottom;
    if (!shouldStick) return;

    tick().then(() => {
      if (!messagesEl) return;
      const latest = scrollStates.get(sessionId);
      if (latest?.stickToBottom ?? true) {
        messagesEl.scrollTop = messagesEl.scrollHeight;
        checkIfNearBottom();
      }
    });
  });

  // Auto-scroll when the session starts waiting for user input (plan approval / AskUserQuestion).
  // These dialogs render below the messages but no new message is added, so the regular
  // auto-scroll doesn't trigger. Without this the dialog may appear just below the fold.
  let prevWaitingForInput = $state(false);
  $effect(() => {
    const waiting = isWaitingForUserInput;
    if (waiting && !prevWaitingForInput && messagesEl) {
      tick().then(() => {
        if (messagesEl) messagesEl.scrollTop = messagesEl.scrollHeight;
      });
    }
    prevWaitingForInput = waiting;
  });

  // Smart status based on recent messages and session state
  function getSmartStatus(): { status: string; detail?: string } {
    const msgs = messages;

    if (status === "error") {
      return { status: "error" };
    }

    if (status === "pending_transcription") {
      return {
        status: "pending_transcription",
        detail: pendingTranscription?.status,
      };
    }

    if (status === "pending_repo") {
      return { status: "pending_repo" };
    }

    if (status === "initializing") {
      return { status: "initializing" };
    }

    if (status === "querying") {
      // Deferred completion: the main turn is done, we're just waiting on background
      // subagents and/or background commands.
      if (completionDeferred && liveAgentCount > 0) {
        return { status: "subagents", detail: String(liveAgentCount) };
      }
      if (completionDeferred && liveCommandTasks.length > 0) {
        return { status: "background_commands", detail: String(liveCommandTasks.length) };
      }

      // Scan back from the newest message. This runs on every store tick, so it
      // skips the old forward `some()` over the whole transcript: the first
      // text/tool_start found from the end already proves there is a response.
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        if (msg.type === "tool_start") {
          let count = 1;
          const currentTool = msg.tool;

          for (let j = i - 1; j >= 0; j--) {
            const prevMsg = msgs[j];
            if (prevMsg.type === "tool_start") {
              if (prevMsg.tool === currentTool) {
                count++;
              } else {
                break;
              }
            }
          }

          const detail = count > 1 ? `${msg.tool} (x${count})` : msg.tool;
          return { status: "tool", detail };
        }
        if (msg.type === "tool_result") {
          // Only a response if a text/tool_start exists somewhere before it.
          for (let j = i - 1; j >= 0; j--) {
            if (msgs[j].type === "text" || msgs[j].type === "tool_start") {
              return { status: "thinking" };
            }
          }
          return { status: "waiting_llm" };
        }
        if (msg.type === "text") {
          return { status: "responding" };
        }
      }
      // No text or tool_start anywhere yet - waiting for LLM
      return { status: "waiting_llm" };
    }

    return { status: "idle" };
  }

  function getStatusMessage(smartStatus: {
    status: string;
    detail?: string;
  }): string {
    switch (smartStatus.status) {
      case "tool":
        return `Running ${smartStatus.detail}...`;
      case "thinking":
        return "Thinking...";
      case "responding":
        return "Responding...";
      case "waiting_llm":
        return "Waiting for response...";
      case "subagents":
        return smartStatus.detail === "1"
          ? "Finishing 1 background agent..."
          : `Finishing ${smartStatus.detail} background agents...`;
      case "background_commands":
        return smartStatus.detail === "1"
          ? "Waiting for 1 background command..."
          : `Waiting for ${smartStatus.detail} background commands...`;
      case "initializing":
        return "Starting session...";
      default:
        return "Working...";
    }
  }

  let smartStatus = $derived(getSmartStatus());
  let statusMessage = $derived(getStatusMessage(smartStatus));

  // Copy functionality
  function formatInput(input: Record<string, unknown> | undefined): string {
    if (!input) return "";
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }

  /** Check if a message is inherited from a parent fork session (displayed as read-only context) */
  function isForkedContextMessage(msg: SdkMessage): boolean {
    if (!forkedMessageCount) return false;
    const idx = getOriginalMessageIndex(msg);
    return idx >= 0 && idx < forkedMessageCount;
  }

  /** Check if a render item (message, tool_group, or task) belongs to the forked context */
  function isForkedContextItem(item: RenderItem): boolean {
    if (!forkedMessageCount) return false;
    if (item.type === "message") return isForkedContextMessage(item.message);
    if (item.type === "tool_group") return item.tools.length > 0 && item.tools.every(t => isForkedContextMessage(t));
    if (item.type === "task") return isForkedContextMessage(item.taskStarted);
    return false;
  }

  /** Track if we've passed the fork boundary for divider rendering */
  let lastWasForkedContext = false;

  /** Find the original index of a processed message in the raw messages array (for fork support) */
  function getOriginalMessageIndex(msg: SdkMessage): number {
    // The processedMessages step merges tool_start into tool_result, so merged
    // messages match by (type, toolUseId) first, then fall back to
    // (type, timestamp) (works for user, text, thinking, etc.)
    return messageIndexLookup.indexOf(msg);
  }

  function getMessageText(msg: SdkMessage): string {
    switch (msg.type) {
      case "user":
        return msg.content ?? "";
      case "text":
        return msg.content ?? "";
      case "error":
        return `Error: ${msg.content ?? ""}`;
      case "tool_start":
        return `[Tool: ${msg.tool}]\nInput: ${formatInput(msg.input)}`;
      case "tool_result":
        return `[Tool: ${msg.tool} completed]\nOutput: ${msg.output ?? ""}`;
      default:
        return "";
    }
  }

  async function copyMessage(msg: SdkMessage) {
    const text =
      msg.type === "user" ? (msg.content ?? "") : getMessageText(msg);
    await navigator.clipboard.writeText(text);
    copiedMessageId = msg.timestamp;
    setTimeout(() => {
      copiedMessageId = null;
    }, 2000);
  }

  /**
   * Take (and clear) the current prompt draft so a voice send or quick-action send
   * can combine with it. Reads the live input when mounted (flushes the debounce so
   * no typing is lost), falling back to the store draft when it isn't.
   */
  function takeDraftForSend(
    targetSessionId = sessionId,
  ): { text: string; images?: SdkImageContent[] } {
    // Only read the live input when it still shows the target session. After a
    // session switch (or view teardown) the mounted input belongs to a different
    // session, so pull the draft straight from the target session's store instead.
    if (targetSessionId === sessionId && promptInputRef) {
      const d = promptInputRef.getCurrentDraft();
      const text = (d?.prompt ?? draftPrompt ?? "").trim();
      const images = d?.images ?? draftImages ?? [];
      promptInputRef.clearInput();
      return { text, images: images.length > 0 ? images : undefined };
    }
    const stored = sdkSessions.getSession(targetSessionId);
    const text = (stored?.draftPrompt ?? "").trim();
    const images = stored?.draftImages ?? [];
    sdkSessions.updateDraft(targetSessionId, "", undefined);
    return { text, images: images.length > 0 ? images : undefined };
  }

  /**
   * Append transcribed follow-up text to the prompt. Uses the live input when the
   * view is mounted; otherwise writes straight to the session's draft store so the
   * transcript survives the view being torn down (switching session/pane/view mid-
   * transcription) and reappears when the session is opened again.
   */
  function appendTranscriptToDraft(text: string, targetSessionId = sessionId) {
    if (!text.trim()) return;
    // Use the live input only when it still shows the target session; otherwise the
    // recording outlived its view (session switched mid-transcription), so write
    // straight to the target session's draft store.
    if (targetSessionId === sessionId && promptInputRef) {
      promptInputRef.appendToPrompt(text);
      return;
    }
    const current = sdkSessions.getSession(targetSessionId);
    const existing = current?.draftPrompt ?? "";
    // Mirrors SdkPromptInput.appendToPrompt: a draft ending on a fresh row (e.g.
    // after a quoted selection) keeps the transcript on that row.
    const combined = !existing.trim()
      ? text.trim()
      : /\n[ \t]*$/.test(existing)
        ? `${existing.replace(/[ \t]+$/, "")}${text.trim()}`
        : `${existing.trim()} ${text.trim()}`;
    sdkSessions.updateDraft(targetSessionId, combined, current?.draftImages);
  }

  /**
   * Edit a queued (not yet sent) turn: take it off the queue and load its text and
   * images into the prompt input, where it can be changed and sent or re-queued
   * with any timing. Anything already typed is kept.
   */
  function handleEditQueuedTurn(turn: RateLimitedState) {
    const targetId = sessionId;
    // The ghost holds the text as shown; the parked prompt can carry a send-time
    // notice (an `ow send` provenance block) that must not land in the user's draft.
    const before = sdkSessions.getSession(targetId);
    const ghost = before ? findParkedGhostMessage(before.messages, turn) : undefined;
    const text = ghost?.sentBy && ghost.content ? ghost.content : turn.prompt;
    sdkSessions.clearRateLimited(targetId, turn.id);
    if (promptInputRef) {
      promptInputRef.loadForEdit(text, turn.images);
      return;
    }
    const current = sdkSessions.getSession(targetId);
    const existing = (current?.draftPrompt ?? "").replace(/\s+$/, "");
    const body = text.trim();
    const images = [...(current?.draftImages ?? []), ...(turn.images ?? [])];
    sdkSessions.updateDraft(
      targetId,
      existing && body ? `${existing}\n\n${body}` : existing || body,
      images.length > 0 ? images : undefined,
    );
  }

  /** Draft + action combined: the typed draft leads, the action text follows. */
  function combineDraftWith(action: string): {
    prompt: string;
    images?: SdkImageContent[];
  } {
    const draft = takeDraftForSend();
    return {
      prompt: draft.text ? `${draft.text}\n\n${action}` : action,
      images: draft.images,
    };
  }

  // --- Reply to a selection ---------------------------------------------------
  // Selecting text anywhere in this view (transcript, PR diff, validation
  // findings — the action is attached to the whole root) offers a one-row bar
  // that quotes it into the prompt draft. The quote is plain draft text, so it
  // rides every existing send path, persists with the draft, and can simply be
  // edited or deleted by the user.
  let quoteSelection = $state<QuoteSelection | null>(null);
  let quoteCopied = $state(false);
  /** Send timing for a record-and-send started from the reply bar's mic. */
  let pendingReplyTiming: SendTiming | null = null;

  let voiceDisabled = $derived($settings.system.voice_mode_disabled);

  function clearQuoteSelection() {
    // Collapsing the DOM selection makes the action report null on its own; the
    // local reset keeps the bar from lingering for a frame.
    window.getSelection()?.removeAllRanges();
    quoteSelection = null;
    quoteCopied = false;
  }

  /** Insert the quote as ONE new row in the draft, caret on the row below. */
  function insertQuoteIntoDraft(sel: QuoteSelection) {
    insertQuoteLine(
      formatQuote(sel.text, {
        isCode: sel.isCode,
        sourceLabel: sel.sourceLabel,
      }),
    );
  }

  function insertQuoteLine(line: string) {
    if (!line) return;
    if (promptInputRef) {
      promptInputRef.insertQuote(line);
      return;
    }
    // No mounted input (pending/setup states) — write straight to the store so
    // the quote isn't lost.
    const current = sdkSessions.getSession(sessionId);
    const existing = (current?.draftPrompt ?? "").replace(/\s+$/, "");
    sdkSessions.updateDraft(
      sessionId,
      existing ? `${existing}\n${line}\n` : `${line}\n`,
      current?.draftImages,
    );
  }

  function handleQuoteReply() {
    const sel = quoteSelection;
    if (!sel) return;
    insertQuoteIntoDraft(sel);
    clearQuoteSelection();
  }

  /**
   * Quote, then start a voice follow-up. `null` timing dictates into the draft
   * (the quote leads, the transcript follows); a timing records-and-sends with
   * the app-wide modifier semantics, combining the quote via `takeDraftForSend`.
   */
  async function handleQuoteReplyVoice(timing: SendTiming | null) {
    const sel = quoteSelection;
    if (!sel) return;
    if ($isRecording || $isTranscribing || isInlineTranscribing) return;
    insertQuoteIntoDraft(sel);
    clearQuoteSelection();
    if (timing === null) {
      await handleStartInlineRecording();
    } else {
      await handleStartRecording(timing);
    }
  }

  // --- Reply without selecting ------------------------------------------------
  // Hovering a block (paragraph, list item, heading, code block, table row) of
  // assistant text shows a gutter button that quotes just that block; the
  // message's own action row quotes the whole message (capped — the agent
  // already has it in context, the quote only points at it).
  let hoveredBlock = $state.raw<HoveredBlock | null>(null);

  function handleBlockReply(el = hoveredBlock?.el) {
    hoveredBlock = null;
    // A streaming re-render may have replaced the block since it was hovered.
    if (!el?.isConnected) return;
    const { text, isCode } = blockQuoteText(el);
    insertQuoteLine(formatQuote(text, { isCode }));
  }

  function handleMessageReply(msg: SdkMessage) {
    insertQuoteLine(
      formatQuote(msg.content ?? "", { maxChars: QUOTE_MESSAGE_MAX_CHARS }),
    );
  }

  async function handleQuoteCopy() {
    const sel = quoteSelection;
    if (!sel) return;
    await navigator.clipboard.writeText(sel.text);
    quoteCopied = true;
    setTimeout(() => {
      quoteCopied = false;
    }, 1500);
  }

  // Quick actions: plain click appends to the draft; modifier clicks send the
  // draft + action combined (Ctrl = now, Shift = after this session,
  // Ctrl+Shift = after the repo/worktree scope).
  function handleQuickAppend(action: string) {
    promptInputRef?.appendToPrompt(action);
  }

  function handleQuickSendNow(action: string) {
    const { prompt, images } = combineDraftWith(action);
    void handleSendPrompt(prompt, images);
  }

  function handleQuickSendSessionIdle(action: string) {
    const { prompt, images } = combineDraftWith(action);
    void handleSendSessionIdle(prompt, images);
  }

  function handleQuickSendRepoIdle(action: string) {
    const { prompt, images } = combineDraftWith(action);
    void handleSendAfterIdle(prompt, images);
  }

  function handleQuickSend5hReset(action: string) {
    const { prompt, images } = combineDraftWith(action);
    void handleScheduleSend("5h", prompt, images);
  }

  // Prompt handling
  async function handleSendPrompt(prompt: string, images?: SdkImageContent[]) {
    // Clear completion metadata immediately so prior outcome/actions don't linger
    // while pre-send recommendation calls are running.
    sdkSessions.clearAiCompletionMetadata(sessionId);

    const isFirstPrompt =
      messages.filter((m) => m.type === "user").length === 0;

    if (isFirstPrompt) {
      // Track recommendations to store for display
      let storedRepoRecommendation:
        | {
            repoIndex: number;
            repoName: string;
            reasoning: string;
            confidence: string;
          }
        | undefined;
      let storedModelRecommendation:
        | {
            modelId: string;
            reasoning: string;
            effortLevel?: string;
            complexity?: number;
          }
        | undefined;

      // Handle auto repo selection for sessions with no cwd
      if (
        $isAutoRepoSelected &&
        isRepoAutoSelectEnabled() &&
        $repos.list.filter((r) => r.active !== false).length > 1 &&
        (!cwd || cwd === "" || cwd === ".")
      ) {
        try {
          // Call LLM to recommend a repo based on the prompt
          const repoRecommendation = await recommendRepo(prompt, false); // false = not transcribed

          if (
            !repoRecommendation ||
            needsUserConfirmation(repoRecommendation.confidence)
          ) {
            // Need user to select - transition to pending_repo state
            // This will show the repo selection UI
            sdkSessions.createPendingRepoFromExisting(sessionId, prompt, {
              transcript: prompt,
              recommendedIndex: repoRecommendation?.repoIndex ?? null,
              reasoning:
                repoRecommendation?.reasoning ??
                "Please select a repository for this task",
              confidence: repoRecommendation?.confidence ?? "low",
            });
            return; // Don't send yet - wait for repo selection
          }

          // High confidence - update cwd and continue
          const selectedRepo = $repos.list[repoRecommendation.repoIndex];
          if (selectedRepo) {
            console.log(
              "[SdkView] Auto selected repo:",
              selectedRepo.name,
              "-",
              repoRecommendation.reasoning,
            );
            // Update session cwd and reinitialize backend with new cwd
            await sdkSessions.updateSessionCwd(sessionId, selectedRepo.path);
            // Store for display
            storedRepoRecommendation = {
              repoIndex: repoRecommendation.repoIndex,
              repoName: selectedRepo.name,
              reasoning: repoRecommendation.reasoning,
              confidence: repoRecommendation.confidence,
            };
          }
        } catch (error) {
          console.error("[SdkView] Repo recommendation failed:", error);
          // On error, transition to pending_repo for manual selection
          sdkSessions.createPendingRepoFromExisting(sessionId, prompt, {
            transcript: prompt,
            recommendedIndex: null,
            reasoning: "Failed to get recommendation - please select manually",
            confidence: "low",
          });
          return;
        }
      }

      // Handle auto model selection (check session's autoModelRequested flag, not current settings)
      if (autoModelRequested && isModelRecommendationEnabled()) {
        try {
          // The session already exists on its provider: keep the ladder there.
          const recommendation = await recommendModel(prompt, {
            provider: session?.provider,
          });
          if (recommendation) {
            // Backend filters by enabled_models, but double-check for safety
            // This also handles edge case where settings changed between recommendation and now
            if ($settings.enabled_models.includes(recommendation.modelId)) {
              await sdkSessions.updateSessionModel(
                sessionId,
                recommendation.modelId,
              );
              console.log(
                "[SdkView] Auto selected model:",
                recommendation.modelId,
                "-",
                recommendation.reasoning,
              );
              // Store for display
              storedModelRecommendation = {
                modelId: recommendation.modelId,
                reasoning: recommendation.reasoning,
                effortLevel: recommendation.effortLevel ?? undefined,
                complexity: recommendation.complexity,
              };
            } else {
              console.warn(
                "[SdkView] Recommended model not in enabled_models (settings may have changed), keeping current:",
                recommendation.modelId,
              );
            }
            // Apply the tier's effort (regardless of model); null = off, matching useTranscriptionProcessor
            await sdkSessions.updateSessionEffort(
              sessionId,
              (recommendation.effortLevel ?? null) as EffortLevel,
            );
            console.log(
              "[SdkView] Using recommended effort level:",
              recommendation.effortLevel ?? "off",
            );
          }
        } catch (error) {
          console.error(
            "[SdkView] Model recommendation failed, using current model:",
            error,
          );
        }
      }

      // Store recommendations for display in SessionRecordingHeader
      if (storedModelRecommendation || storedRepoRecommendation) {
        sdkSessions.setRecommendations(sessionId, {
          transcript: prompt,
          modelRecommendation: storedModelRecommendation,
          repoRecommendation: storedRepoRecommendation,
        });
      }
    }

    await sdkSessions.sendPrompt(sessionId, prompt, images);
  }

  async function handleStopQuery() {
    if (!isQuerying) return;
    await sdkSessions.stopQuery(sessionId);
  }

  // Recording for current session
  let isRecordingForCurrentSession = $state(false);
  // Tracks post-transcription processing (LLM cleanup, sending prompt)
  let isProcessingRecording = $state(false);

  /**
   * `replyTiming` is set only when the reply bar's mic started this recording
   * with a send modifier held; it overrides the timing the stop path is called
   * with (the prompt input's mic button always stops with "now").
   */
  async function handleStartRecording(replyTiming: SendTiming | null = null) {
    if ($isRecording) return;
    pendingReplyTiming = replyTiming;
    isRecordingForCurrentSession = true;

    // No recording overlay for in-session recording — the session view itself
    // already shows the recording state inline (mic button / prompt input).
    myRecordingEpoch = await recording.startRecording($settings.audio.device_id || undefined);
    if (get(recording).state !== "recording") {
      // Start failed — don't leave the flag claiming a recording.
      isRecordingForCurrentSession = false;
      pendingReplyTiming = null;
      myRecordingEpoch = null;
    }
  }

  /** `timing` comes from the hold-Space modifier combo (mic button = "now"). */
  async function handleStopRecording(timing: SendTiming = "now") {
    if (!$isRecording) return;

    // A recording started from the reply bar carries its own send timing; read
    // and reset it here so every exit path below leaves it clean.
    const effectiveTiming = pendingReplyTiming ?? timing;
    pendingReplyTiming = null;

    // Snapshot the target session (and its repo cwd) BEFORE any await. The user can
    // switch sessions while transcription is in flight; without this snapshot the
    // result would route to whatever session is active on completion, since
    // `sessionId`/`cwd` are the live view props.
    const targetSessionId = sessionId;
    const targetCwd = cwd;

    // Capture realtime transcript before stopping (for dual-source cleanup)
    const capturedRealtimeTranscript = get(recording).realtimeTranscript;

    // Own the debug-recordings id so the LLM cleanup stage lands in the log.
    const debugId = recording.newRecordingId();

    let whisperTranscript: string | null;
    try {
      whisperTranscript = await recording.stopRecording(true, debugId);
    } catch (error) {
      // Transcription failed — keep the recording attached to THIS session (it was
      // meant for this conversation, not the pile) as a durable, retriable failed
      // recording rather than throwing and losing the audio.
      isRecordingForCurrentSession = false;
      await salvageInSessionRecording(
        "send",
        capturedRealtimeTranscript,
        error instanceof Error ? error.message : "Transcription failed",
        debugId,
        targetSessionId,
      );
      return;
    }

    const finalizedRealtimeTranscript =
      await recording.getFinalizedRealtimeTranscript(
        debugId,
        capturedRealtimeTranscript,
      );

    debugRecordings.update(debugId, { destination: "session" });

    if (!whisperTranscript || !isRecordingForCurrentSession) {
      isRecordingForCurrentSession = false;
      return;
    }

    isRecordingForCurrentSession = false;
    isProcessingRecording = true;

    try {
      // Process voice commands first
      const processed = processVoiceCommands(
        whisperTranscript,
        finalizedRealtimeTranscript,
      );

      // Handle cancel command
      if (processed.detectedCommand === "cancel") {
        console.log("[SdkView] Cancel command detected, discarding recording");
        recording.clearTranscript();
        return;
      }

      // Handle transcribe command (paste instead of send)
      if (processed.detectedCommand === "transcribe") {
        console.log("[SdkView] Transcribe command detected, pasting to input");
        // Update draft with the transcript instead of sending
        sdkSessions.updateDraft(targetSessionId, processed.transcript, undefined);
        recording.clearTranscript();
        return;
      }

      // Check if transcript is empty after voice command processing
      if (processed.isEmpty) {
        console.log("[SdkView] Transcript empty after voice command processing");
        recording.clearTranscript();
        return;
      }

      // Run LLM transcription cleanup with dual-source support
      let finalTranscript = processed.transcript;

      if (isTranscriptionCleanupEnabled()) {
        // Get repo context for cleanup (from the recorded session's repo, not the
        // now-active one).
        const currentRepo =
          targetCwd && targetCwd !== "."
            ? $repos.list.find((r) => r.path === targetCwd)
            : null;
        const repoContext = currentRepo
          ? buildSingleRepoContext(currentRepo)
          : undefined;

        try {
          const cleanupResult = await cleanupTranscript(
            processed.transcript,
            processed.realtimeTranscript,
            repoContext,
          );
          finalTranscript = cleanupResult.text;
          debugRecordings.update(debugId, {
            cleanedTranscript: finalTranscript,
            wasCleanedUp: cleanupResult.wasCleanedUp,
            cleanupCorrections: cleanupResult.corrections,
            usedDualSource: cleanupResult.usedDualSource,
            cleanupDurationMs: cleanupResult.durationMs,
            cleanupProfile: cleanupResult.profile,
            cleanupProvider: cleanupResult.provider,
            cleanupModel: cleanupResult.model,
            cleanupAttempts: cleanupResult.attempts,
          });

          if (cleanupResult.wasCleanedUp) {
            console.log(
              "[SdkView] Transcription cleaned up:",
              cleanupResult.corrections,
              cleanupResult.usedDualSource ? "(dual-source)" : "",
            );
          }
        } catch (error) {
          console.error(
            "[SdkView] Transcription cleanup failed, using original:",
            error,
          );
        }
      }

      // Combine any typed draft with the voice transcript (draft first) and carry
      // the draft's images along, instead of discarding them. The hold-Space
      // modifier combo picks the send timing.
      const draft = takeDraftForSend(targetSessionId);
      const combined = draft.text
        ? `${draft.text}\n\n${finalTranscript}`
        : finalTranscript;
      if (effectiveTiming === "session_idle") {
        await sdkSessions.queueTurnAfterSessions(targetSessionId, combined, draft.images, "session");
      } else if (effectiveTiming === "repo_idle") {
        await sdkSessions.queueTurnAfterSessions(targetSessionId, combined, draft.images, "worktree");
      } else if (effectiveTiming === "reset_5h") {
        await sdkSessions.queueTurnForWindow(targetSessionId, combined, draft.images, "5h");
      } else {
        await sdkSessions.sendPrompt(targetSessionId, combined, draft.images);
      }
      recording.clearTranscript();
    } finally {
      isProcessingRecording = false;
    }
  }

  // Inline recording (record and append to prompt, does not send)
  let isInlineRecordingForCurrentSession = $state(false);
  let isInlineTranscribing = $state(false);

  async function handleStartInlineRecording() {
    if ($isRecording) return;
    isInlineRecordingForCurrentSession = true;
    myRecordingEpoch = await recording.startRecording($settings.audio.device_id || undefined);
    if (get(recording).state !== "recording") {
      // Start failed — don't leave the flag claiming a recording.
      isInlineRecordingForCurrentSession = false;
      myRecordingEpoch = null;
    }
  }

  /**
   * Stop the inline recording, transcribe it (+ LLM cleanup), and RETURN the
   * final text without inserting it. Returns null when nothing was transcribed
   * or the transcription failed (a failed follow-up is salvaged to this session
   * for retry). Shared by the record button/window hold (which append) and the
   * hold-Space gesture (which inserts at the caret).
   */
  async function transcribeInlineToText(): Promise<string | null> {
    if (!$isRecording) return null;

    // Snapshot the target session (and repo cwd) before awaiting transcription, so a
    // mid-transcription session switch salvages / cleans up against the recorded
    // session rather than the now-active one.
    const targetSessionId = sessionId;
    const targetCwd = cwd;

    // Capture realtime transcript before stopping (for dual-source cleanup)
    const capturedRealtimeTranscript = get(recording).realtimeTranscript;

    // Own the debug-recordings id so the LLM cleanup stage lands in the log.
    const debugId = recording.newRecordingId();

    isInlineRecordingForCurrentSession = false;
    isInlineTranscribing = true;

    try {
      let whisperTranscript: string | null;
      try {
        whisperTranscript = await recording.stopRecording(true, debugId);
      } catch (error) {
        // Transcription failed — keep the recording attached to THIS session as a
        // durable, retriable failed recording (it was meant for this conversation).
        await salvageInSessionRecording(
          "append",
          capturedRealtimeTranscript,
          error instanceof Error ? error.message : "Transcription failed",
          debugId,
          targetSessionId,
        );
        return null;
      }

      const finalizedRealtimeTranscript =
        await recording.getFinalizedRealtimeTranscript(
          debugId,
          capturedRealtimeTranscript,
        );

      if (!whisperTranscript) return null;

      debugRecordings.update(debugId, { destination: "append" });

      // Apply LLM transcription cleanup (same as existing flow, but no voice commands)
      let finalTranscript = whisperTranscript;

      if (isTranscriptionCleanupEnabled()) {
        const currentRepo =
          targetCwd && targetCwd !== "."
            ? $repos.list.find((r) => r.path === targetCwd)
            : null;
        const repoContext = currentRepo
          ? buildSingleRepoContext(currentRepo)
          : undefined;

        try {
          const cleanupResult = await cleanupTranscript(
            whisperTranscript,
            finalizedRealtimeTranscript,
            repoContext,
          );
          finalTranscript = cleanupResult.text;
          debugRecordings.update(debugId, {
            cleanedTranscript: finalTranscript,
            wasCleanedUp: cleanupResult.wasCleanedUp,
            cleanupCorrections: cleanupResult.corrections,
            usedDualSource: cleanupResult.usedDualSource,
            cleanupDurationMs: cleanupResult.durationMs,
            cleanupProfile: cleanupResult.profile,
            cleanupProvider: cleanupResult.provider,
            cleanupModel: cleanupResult.model,
            cleanupAttempts: cleanupResult.attempts,
          });

          if (cleanupResult.wasCleanedUp) {
            console.log(
              "[SdkView] Inline transcription cleaned up:",
              cleanupResult.corrections,
              cleanupResult.usedDualSource ? "(dual-source)" : "",
            );
          }
        } catch (error) {
          console.error(
            "[SdkView] Inline transcription cleanup failed, using original:",
            error,
          );
        }
      }

      return finalTranscript;
    } finally {
      isInlineTranscribing = false;
      recording.clearTranscript();
    }
  }

  async function handleStopInlineRecording() {
    // Snapshot the target before awaiting so the appended draft lands on the
    // recorded session even if the user switches sessions during transcription.
    const targetSessionId = sessionId;
    const text = await transcribeInlineToText();
    if (text) appendTranscriptToDraft(text, targetSessionId);
  }

  // --- Failed follow-up recordings (transcription failed for a live session) ---
  // Kept attached to this session and retriable in place, instead of being sent to
  // the pile — the recording was intended for this conversation.
  let isRetryingFailedRecording = $state(false);

  /**
   * Persist a follow-up recording whose transcription failed to durable storage and
   * attach it to this session so it can be retried in place. Uses the in-memory audio
   * from the recording store; no-op if there is no audio.
   */
  async function salvageInSessionRecording(
    mode: "send" | "append",
    realtimeTranscript: string | undefined,
    error: string,
    debugRecordingId?: string,
    targetSessionId = sessionId,
  ) {
    const audioData = get(recording).audioData;
    if (!audioData) return;
    const audioId = crypto.randomUUID();
    try {
      await invoke("save_pile_audio", {
        id: audioId,
        audioData: Array.from(audioData),
      });
      sdkSessions.setFailedRecording(targetSessionId, {
        audioId,
        mode,
        realtimeTranscript,
        error,
        createdAt: Date.now(),
        debugRecordingId,
      });
    } catch (e) {
      console.error("[SdkView] Failed to store failed-recording audio:", e);
    }
  }

  async function handleRetryFailedRecording() {
    const fr = session?.failedRecording;
    if (!fr || isRetryingFailedRecording) return;
    // Snapshot the target session (and repo cwd) — a retry re-transcribes, and the
    // user may switch sessions before it resolves.
    const targetSessionId = sessionId;
    const targetCwd = cwd;
    isRetryingFailedRecording = true;
    try {
      const audioData = await invoke<number[]>("read_pile_audio", {
        id: fr.audioId,
      });
      const transcript = await invoke<string>("transcribe_audio", { audioData });

      if (!transcript || !transcript.trim()) {
        sdkSessions.setFailedRecording(targetSessionId, {
          ...fr,
          error: "No transcription returned",
        });
        return;
      }

      // Attach the successful retry to the original recording's log entry
      if (fr.debugRecordingId) {
        debugRecordings.update(fr.debugRecordingId, {
          whisperTranscript: transcript,
          error: undefined,
        });
      }

      // Apply LLM transcription cleanup (same as the live recording flow)
      let finalTranscript = transcript;
      if (isTranscriptionCleanupEnabled()) {
        const currentRepo =
          targetCwd && targetCwd !== "."
            ? $repos.list.find((r) => r.path === targetCwd)
            : null;
        const repoContext = currentRepo
          ? buildSingleRepoContext(currentRepo)
          : undefined;
        try {
          const cleanupResult = await cleanupTranscript(
            transcript,
            fr.realtimeTranscript,
            repoContext,
          );
          finalTranscript = cleanupResult.text;
          if (fr.debugRecordingId) {
            debugRecordings.update(fr.debugRecordingId, {
              cleanedTranscript: finalTranscript,
              wasCleanedUp: cleanupResult.wasCleanedUp,
              cleanupCorrections: cleanupResult.corrections,
              usedDualSource: cleanupResult.usedDualSource,
              cleanupDurationMs: cleanupResult.durationMs,
              cleanupProfile: cleanupResult.profile,
              cleanupProvider: cleanupResult.provider,
              cleanupModel: cleanupResult.model,
              cleanupAttempts: cleanupResult.attempts,
            });
          }
        } catch (e) {
          console.error("[SdkView] Retry cleanup failed, using original:", e);
        }
      }

      // Transcription succeeded — dispatch the transcript, THEN clean up the durable
      // audio (only once it has been consumed, so a send failure stays retriable).
      if (fr.mode === "send") {
        const draft = takeDraftForSend(targetSessionId);
        const combined = draft.text
          ? `${draft.text}\n\n${finalTranscript}`
          : finalTranscript;
        await sdkSessions.sendPrompt(targetSessionId, combined, draft.images);
      } else {
        appendTranscriptToDraft(finalTranscript, targetSessionId);
      }
      invoke("delete_pile_audio", { id: fr.audioId }).catch(() => {});
      sdkSessions.clearFailedRecording(targetSessionId);
    } catch (error) {
      // Still failing (service down) — keep it retriable, refresh the error.
      sdkSessions.setFailedRecording(targetSessionId, {
        ...fr,
        error: error instanceof Error ? error.message : "Transcription failed",
      });
    } finally {
      isRetryingFailedRecording = false;
    }
  }

  async function handleDiscardFailedRecording() {
    const fr = session?.failedRecording;
    if (!fr) return;
    invoke("delete_pile_audio", { id: fr.audioId }).catch(() => {});
    sdkSessions.clearFailedRecording(sessionId);
  }

  // Handlers for pending transcription sessions
  function handleRetryTranscription() {
    // Dispatch event to parent to retry transcription
    window.dispatchEvent(
      new CustomEvent("retry-transcription", { detail: { sessionId } }),
    );
  }

  function handleCancelPendingTranscription() {
    // Cancel recording if still recording
    if ($isRecording) {
      recording.cancelRecording();
      // Hide overlay since recording is canceled
      overlay.hide();
      overlay.clearSessionInfo();
    }
    // Remove the pending session
    sdkSessions.cancelPendingTranscription(sessionId);
  }

  // --- Smart Queue: scheduling + queued state ---
  let isQueued = $derived(status === "queued");
  let queueInfo = $derived(session?.queueInfo);
  let sessionProvider = $derived(session?.provider ?? "claude");

  // Live tick for queue/schedule countdowns and background-command run times (only runs while
  // one of them is shown).
  let nowTick = $state(Date.now());
  let hasTimedBackgroundTasks = $derived(liveCommandTasks.length > 0 || liveServerTasks.length > 0);
  $effect(() => {
    if (!isQueued && !hasTimedBackgroundTasks) return;
    nowTick = Date.now();
    const t = setInterval(() => {
      nowTick = Date.now();
    }, 1000);
    return () => clearInterval(t);
  });

  function formatCountdown(ms: number | undefined | null): string {
    if (ms == null) return "";
    const diff = ms - nowTick;
    if (diff <= 0) return "now";
    const days = Math.floor(diff / 86_400_000);
    const hours = Math.floor((diff % 86_400_000) / 3_600_000);
    const minutes = Math.floor((diff % 3_600_000) / 60_000);
    const seconds = Math.floor((diff % 60_000) / 1000);
    if (days > 0) return `${days}d ${hours}h`;
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  }

  // Queued-panel labels.
  let queueWindowLabel = $derived(
    queueInfo?.window === "7d"
      ? "weekly (7d)"
      : queueInfo?.window === "5h"
        ? "5-hour"
        : "",
  );
  let queueCountdown = $derived(formatCountdown(queueInfo?.targetStartAt));
  // Native scheduling: a scheduled launch with a target time but no usage window is a
  // custom wall-clock time ("tomorrow 09:00"), not a window boundary.
  let queuedAtCustomTime = $derived(
    queueInfo?.reason === "scheduled" &&
      !queueInfo?.window &&
      queueInfo?.targetStartAt != null,
  );
  let queuedReasonLabel = $derived(
    queueInfo?.reason === "scheduled"
      ? queuedAtCustomTime && queueInfo?.targetStartAt != null
        ? `Scheduled for ${formatScheduleTarget(queueInfo.targetStartAt, nowTick)}`
        : "Scheduled"
      : queueInfo?.reason === "after_sessions"
        ? "Waiting for worktree to go idle"
        : "Queued — rate limited",
  );

  // Offer the schedule menu for any live session that can take a follow-up turn
  // (has history). A running query is included on purpose: scheduling a turn while
  // the agent is working is the main reason to defer it in the first place.
  let canScheduleSend = $derived(
    (status === "idle" || status === "done" || status === "querying") &&
      messages.length > 0,
  );

  function handleRunQueuedNow() {
    sdkSessions.launchPrepared(sessionId);
  }

  // Revert a queued/scheduled session back to an editable New Session (setup)
  // draft so the user can change the prompt, model, repo, or schedule.
  function handleEditQueued() {
    sdkSessions.unschedule(sessionId);
  }

  // Take the session out of the queue entirely (close/discard).
  function handleRemoveQueued() {
    const prev = previousActiveSessionId(sessionId);
    sdkSessions.closeSession(sessionId);
    activeSdkSessionId.set(prev);
  }

  async function handleScheduleSend(
    window: QueueWindow,
    prompt: string,
    images?: SdkImageContent[],
  ) {
    await sdkSessions.queueTurnForWindow(sessionId, prompt, images, window);
  }

  // "At a time…": park the turn for a custom wall-clock instant. Rides the same
  // Smart Queue rails as the window-boundary sends, just with a custom target.
  async function handleScheduleSendAt(
    at: number,
    prompt: string,
    images?: SdkImageContent[],
  ) {
    await sdkSessions.queueTurnAtTime(sessionId, prompt, images, at);
  }

  /**
   * "Recurring…": turn the draft into a durable Schedule that keeps sending this
   * prompt into THIS session. `fallback` is snapshotted now so the schedule could
   * still run if the user later switches it to "launch a new session"; the default
   * stays `skip` — an unattended repeat shouldn't silently spawn a session.
   */
  function handleScheduleRecurring(
    rule: RecurrenceRule,
    label: string,
    prompt: string,
  ) {
    const current = session;
    schedules.add({
      label,
      prompt,
      when: { kind: "recurring", rule },
      target: {
        kind: "message",
        sessionId,
        ifSessionGone: "skip",
        fallback: current?.repoId
          ? {
              repoId: current.repoId,
              model: current.model,
              effortLevel: current.effortLevel,
              provider: current.provider ?? "claude",
              accountId: current.accountId,
            }
          : undefined,
      },
    });
  }

  // Ctrl+Shift Send / "Send when worktree is idle": park the turn until every session
  // in this repo+worktree (including this one) has finished; sends immediately if
  // the scope is already idle.
  async function handleSendAfterIdle(prompt: string, images?: SdkImageContent[]) {
    await sdkSessions.queueTurnAfterSessions(sessionId, prompt, images, "worktree");
  }

  // Shift Send / "Send when this session is idle": park the turn until this
  // session's own running query finishes (ignoring sibling sessions in the scope).
  async function handleSendSessionIdle(prompt: string, images?: SdkImageContent[]) {
    await sdkSessions.queueTurnAfterSessions(sessionId, prompt, images, "session");
  }

  // Send menu "Validate when this session is idle": queue a validation run with
  // the repo's last-used settings (the header's Validate popover is the full form).
  let canQueueValidation = $derived(!!session?.cwd && session.cwd !== ".");
  function handleQueueValidation() {
    const current = session;
    if (!current?.cwd || current.cwd === ".") return;
    const repoSteps = current.repoId ? findRepoById($repos.list, current.repoId)?.validation_steps : undefined;
    const options = defaultRunOptionsForSession(current, current.repoId, repoSteps);
    validation.queueRun(sessionId, current.cwd, current.repoId, options, "session_idle");
  }

  // Model and effort change handlers
  function handleModelChange(newModel: string) {
    sdkSessions.updateSessionModel(sessionId, newModel);
  }

  function handleEffortChange(newLevel: EffortLevel) {
    sdkSessions.updateSessionEffort(sessionId, newLevel);
  }

  function handleCwdChange(newCwd: string) {
    sdkSessions.updateSessionCwd(sessionId, newCwd);
  }

  function handleDraftChange(
    targetSessionId: string,
    prompt: string,
    images: SdkImageContent[],
  ) {
    sdkSessions.updateDraft(
      targetSessionId,
      prompt,
      images.length > 0 ? images : undefined,
    );
  }

  // AskUserQuestion handlers
  function handleAskUserAnswerChange(answer: PlanningAnswer) {
    sdkSessions.updateAskUserAnswer(sessionId, answer);
  }

  function handleAskUserNavigate(index: number) {
    sdkSessions.setAskUserQuestionIndex(sessionId, index);
  }

  function handleAskUserSubmit() {
    sdkSessions.submitAskUserAnswers(sessionId);
  }

  function handleAskUserDismiss() {
    sdkSessions.clearAskUserQuestion(sessionId);
  }

  // Validation pipeline run for this session, if any.
  let validationRun = $derived(
    [...$validationRuns.values()].find((r) => r.sessionId === sessionId),
  );

  // --- Session dock (PR + validation panels in a resizable pane) -------------
  let dockPrOpen = $derived(!!(session && prEntry?.panelOpen));
  let dockValidationOpen = $derived(!!validationRun?.panelOpen);
  let dockOpen = $derived(!!session && (dockPrOpen || dockValidationOpen));

  // Capture bottom anchoring before the dock changes the pane layout. The
  // resulting resize can emit a scroll event before ResizeObserver runs, which
  // would otherwise overwrite the saved stick-to-bottom state and leave the
  // latest transcript content pushed above the fold.
  let dockOpenInitialized = false;
  let previousDockOpen = false;
  $effect.pre(() => {
    const open = dockOpen;

    if (!dockOpenInitialized) {
      dockOpenInitialized = true;
      previousDockOpen = open;
      return;
    }

    const justOpened = open && !previousDockOpen;
    previousDockOpen = open;
    if (!justOpened || !messagesEl) return;

    const distanceFromBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
    if (distanceFromBottom >= 100) return;

    tick().then(() => {
      if (!messagesEl || !dockOpen) return;
      messagesEl.scrollTop = messagesEl.scrollHeight;
      checkIfNearBottom();
    });
  });

  // Global bottom/right preference; paneforge's direction is reactive, and the
  // shared autoSaveId keeps one split ratio across both orientations.
  let dockRight = $derived($dockOrientation === "right");

  // Compact status line for the collapsed validation strip.
  let validationStripStatus = $derived.by(() => {
    const r = validationRun;
    if (!r) return "";
    // Detached = the backend forgot the run on restart. Unfinished ones can be
    // handed back to it from the panel; finished ones are just history.
    if (r.detached) {
      return r.status === "passed" ||
        r.status === "failed" ||
        r.status === "cancelled"
        ? "Restored (read-only)"
        : "Restored — resume to continue";
    }
    switch (r.status) {
      case "running":
        return r.pendingFix ? "Agent is fixing…" : "Running…";
      case "gate":
        return "Waiting for your decision";
      case "passed":
        return "Passed";
      case "failed":
        return "Failed";
      case "cancelled":
        return "Cancelled";
      default:
        return "";
    }
  });

  // Plan approval handlers
  function handleApprovePlan(feedback?: string) {
    sdkSessions.approvePlan(sessionId, feedback);
  }
  function handleApprovePlanNewSession() {
    sdkSessions.approvePlanNewSession(sessionId);
  }
  function handleDenyPlan(feedback: string) {
    sdkSessions.denyPlan(sessionId, feedback);
  }

  // Codex approval handler (Codex "Auto" permission mode)
  function handleCodexDecision(decision: string) {
    sdkSessions.answerCodexApproval(sessionId, decision);
  }
</script>

<svelte:window onkeydown={(e) => {
  // Only the focused pane's instance reacts, so Escape doesn't stop every visible session.
  const focused = sessionId === $focusedPaneSessionId;

  // Keyboard path for the reply bar (which is otherwise mouse-only). Alt+R is
  // free: every configurable global hotkey is Ctrl/Cmd-based. `e.code` so it
  // survives non-US layouts.
  if (quoteSelection && focused && e.code === 'KeyR' && e.altKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    if (e.shiftKey) void handleQuoteReplyVoice(null);
    else handleQuoteReply();
    return;
  }
  if (!quoteSelection && hoveredBlock && focused && e.code === 'KeyR' && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    e.preventDefault();
    handleBlockReply();
    return;
  }

  if (e.key === 'Escape' && focused) {
    // Escape dismisses the reply bar, but never at the cost of the stop-query
    // shortcut: while a turn is running, stopping wins and the bar closes too.
    if (isQuerying) {
      e.preventDefault();
      if (quoteSelection) clearQuoteSelection();
      handleStopQuery();
    } else if (quoteSelection) {
      e.preventDefault();
      clearQuoteSelection();
    }
  }
}} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="sdk-view"
  onclick={markAsReadOnInteraction}
  use:selectionQuote={{
    exclude: ".input-area, .selection-reply",
    onChange: (sel) => {
      quoteSelection = sel;
      if (!sel) quoteCopied = false;
    },
  }}
  use:blockReply={{
    onChange: (block) => (hoveredBlock = block),
    onCtrlClick: (el) => handleBlockReply(el),
  }}
>
  {#if quoteSelection}
    <SelectionReplyPopover
      selection={quoteSelection}
      showVoice={!voiceDisabled}
      voiceBusy={$isRecording || $isTranscribing || isInlineTranscribing}
      copied={quoteCopied}
      onReply={handleQuoteReply}
      onReplyVoice={handleQuoteReplyVoice}
      onCopy={handleQuoteCopy}
    />
  {:else if hoveredBlock && messagesEl}
    <!-- A live selection owns the reply affordance; the hover button yields to it. -->
    <BlockReplyButton block={hoveredBlock} bounds={messagesEl} onReply={handleBlockReply} />
  {/if}
  {#if session?.contextOverflow}
    <ContextOverflowBanner session={session} />
  {/if}

  <!-- Deliberately-parked turns ("send when idle" / "at next reset") render as a
       ghost bubble pinned at the bottom of the transcript; the top banner is kept
       only for a real turn rejected mid-run by a rate limit. -->
  {#if session && rateLimitTurn}
    <RateLimitBanner session={session} turn={rateLimitTurn} />
  {/if}

  {#if hasUsageData && usage}
    <SdkUsageBar
      {usage}
      {isQuerying}
      autocompactBufferTokens={session?.provider === 'claude' && session?.autocompactEnabled !== false ? 33000 : null}
    />
  {/if}

  <PaneGroup
    direction={dockRight ? "horizontal" : "vertical"}
    autoSaveId="sdk-session-dock"
    class="content-pane-group"
  >
    <Pane defaultSize={65} minSize={25} order={0} class="content-pane">
  <div class="messages-wrapper">
    <div
      class="messages"
      bind:this={messagesEl}
      onscroll={() => {
        checkIfNearBottom();
        markAsReadOnInteraction();
      }}
    >
      <!-- Recording/transcription header for pending sessions -->
      {#if isPendingTranscription && pendingTranscription}
        <SessionRecordingHeader
          {pendingTranscription}
          {sessionId}
          onRetry={handleRetryTranscription}
          onCancel={handleCancelPendingTranscription}
          autoModelEffort={$settings.llm?.features?.auto_model_effort}
        />
      {/if}

      <!-- Queued session UI (rate-limited first launch or a scheduled launch) -->
      {#if isQueued}
        <div class="queued-panel" class:scheduled={queueInfo?.reason !== "rate_limit"}>
          <div class="queued-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
          </div>
          <div class="queued-body">
            <div class="queued-title">{queuedReasonLabel}</div>
            <div class="queued-sub">
              {#if queuedAtCustomTime}
                Will launch automatically at the scheduled time{queueCountdown ? ` — in ${queueCountdown}` : ""}.
              {:else if queueInfo?.reason === "scheduled"}
                Will launch at the next{queueWindowLabel ? ` ${queueWindowLabel}` : ""} reset{queueCountdown ? ` — in ${queueCountdown}` : ""}.
              {:else if queueInfo?.reason === "after_sessions"}
                Will launch once every other session in this worktree has finished.
              {:else}
                Waiting for the{queueWindowLabel ? ` ${queueWindowLabel}` : ""} usage window to reset{queueCountdown ? ` — in ${queueCountdown}` : ""}.
              {/if}
            </div>
            {#if session?.preparedPrompt}
              <div class="queued-prompt">{session.preparedPrompt}</div>
            {/if}
            {#if session?.preparedImages?.length}
              <div class="queued-images">
                {#each session.preparedImages as img}
                  {@const src = `data:${img.mediaType};base64,${img.base64Data}`}
                  <!-- svelte-ignore a11y_click_events_have_key_events -->
                  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
                  <img {src} alt="Attached" class="queued-image" onclick={() => openImage(src, "Attached")} />
                {/each}
              </div>
            {/if}
            <div class="queued-actions">
              <button class="queued-btn primary" onclick={handleRunQueuedNow} title="Launch this session immediately">
                Run now
              </button>
              <button class="queued-btn" onclick={handleEditQueued} title="Move back to New Session to edit the prompt, model, or schedule">
                Edit
              </button>
              <button class="queued-btn" onclick={handleRemoveQueued} title="Take this session out of the queue and discard it">
                Remove from queue
              </button>
            </div>
          </div>
        </div>
      {/if}

      <!-- Completed recording context shown at the top of active sessions -->
      {#if hasCompletedRecordingData && pendingTranscription}
        <SessionRecordingHeader
          {pendingTranscription}
          {sessionId}
          completed={true}
          autoModelEffort={$settings.llm?.features?.auto_model_effort}
        />
      {/if}

      {#if isForkSession}
        <div class="fork-session-banner">
          <svg viewBox="0 0 16 16" fill="currentColor" class="fork-session-banner-icon">
            <path fill-rule="evenodd" d="M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0ZM5 5.372a2.25 2.25 0 1 0-1.5 0v.878A2.25 2.25 0 0 0 5.75 8.5h1.5v2.128a2.251 2.251 0 1 0 1.5 0V8.5h1.5a2.25 2.25 0 0 0 2.25-2.25v-.878a2.25 2.25 0 1 0-1.5 0v.878a.75.75 0 0 1-.75.75h-4.5A.75.75 0 0 1 5 6.25v-.878ZM8.75 12.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0ZM12.25 4a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z" />
          </svg>
          <span>{forkSourceLabel ? `Forked from ${forkSourceLabel}` : "Forked session"}</span>
        </div>
      {/if}

      {#if hiddenItemCount > 0}
        <button
          class="load-earlier-btn"
          onclick={() => (renderWindow += RENDER_WINDOW_STEP)}
          title="Older messages are hidden to keep switching into this session fast"
        >
          Show earlier messages ({hiddenItemCount} hidden)
        </button>
      {/if}

      {#each keyedVisibleItems as keyed, visibleIndex (keyed.key)}
        {@const item = keyed.item}
        {@const index = visibleIndex + hiddenItemCount}
        {@const isForked = isForkedContextItem(item)}
        {@const showForkDivider = !isForked && forkedMessageCount > 0 && index > 0 && (() => { const prevItem = renderItems[index - 1]; return prevItem ? isForkedContextItem(prevItem) : false; })()}
        {#if showForkDivider}
          <div class="fork-divider">
            <span class="fork-divider-line"></span>
            <span class="fork-divider-label">
              <svg viewBox="0 0 16 16" fill="currentColor" class="fork-divider-icon">
                <path fill-rule="evenodd" d="M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0ZM5 5.372a2.25 2.25 0 1 0-1.5 0v.878A2.25 2.25 0 0 0 5.75 8.5h1.5v2.128a2.251 2.251 0 1 0 1.5 0V8.5h1.5a2.25 2.25 0 0 0 2.25-2.25v-.878a2.25 2.25 0 1 0-1.5 0v.878a.75.75 0 0 1-.75.75h-4.5A.75.75 0 0 1 5 6.25v-.878ZM8.75 12.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0ZM12.25 4a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Z" />
              </svg>
              Forked from here
            </span>
            <span class="fork-divider-line"></span>
          </div>
        {/if}
        {#if item.type === "message"}
          {@const isPlanApprovalMsg = (item.message.type === "tool_start" || item.message.type === "tool_result") && item.message.tool === "ExitPlanMode"}
          {#if isPlanApprovalMsg && hasPlanApproval && pendingPlanApproval}
            <!-- Replace ExitPlanMode tool card with plan approval UI -->
            <PlanApprovalDialog
              {pendingPlanApproval}
              onApprove={handleApprovePlan}
              onApproveNewSession={handleApprovePlanNewSession}
              onDeny={handleDenyPlan}
            />
          {:else}
          <div class:forked-context={isForked}>
            <SdkMessageComponent
              message={item.message}
              {copiedMessageId}
              onCopy={copyMessage}
              onReply={handleMessageReply}
              sessionCwd={cwd}
              {sessionModel}
              {sessionEffortLevel}
              {sessionId}
              messageIndex={getOriginalMessageIndex(item.message)}
              sdkSessionId={session?.sdkSessionId}
              provider={session?.provider}
            />
          </div>
          {/if}
        {:else if item.type === "tool_group"}
          <div class:forked-context={isForked}>
            <SdkToolGrid tools={item.tools} />
          </div>
        {:else if item.type === "task"}
          <div class:forked-context={isForked}>
          <SdkTaskBlock
            taskStarted={item.taskStarted}
            children={item.children}
            taskCompleted={item.taskCompleted}
            nestedSummaries={item.nestedSummaries}
            {copiedMessageId}
            onCopy={copyMessage}
            sessionCwd={cwd}
            {sessionModel}
            {sessionEffortLevel}
            taskModel={(item.taskStarted.toolUseId &&
              session?.subagentModels?.[item.taskStarted.toolUseId]) ||
              item.taskModel ||
              ""}
          />
          </div>
        {/if}

        {#if hasPlanApproval && pendingPlanApproval && index === planApprovalAnchorIndex && item.type === "tool_group"}
          <!-- Plan approval after tool_group containing ExitPlanMode (grid mode) -->
          <PlanApprovalDialog
            {pendingPlanApproval}
            onApprove={handleApprovePlan}
            onApproveNewSession={handleApprovePlanNewSession}
            onDeny={handleDenyPlan}
          />
        {/if}
      {/each}

      {#if isLoading}
        <SdkLoadingIndicator {statusMessage} />
      {/if}

      <!-- Background activity chips: agents (subagents running async), commands (backgrounded
           bash expected to finish — defers completion), and servers (pattern-matched bash that
           can run indefinitely and never blocks completion). Grouped tightly so they sit right
           under the loading indicator. Each command/server gets its own row with its run time and
           a Stop button: a hung command (the agent idle, waiting for a notification that never
           comes) is otherwise only recoverable by nudging the agent, and leaves an orphan. -->
      {#if liveAgentCount > 0 || liveCommandTasks.length > 0 || liveServerTasks.length > 0}
        <div class="background-activity">
          {#if liveAgentCount > 0}
            <div class="background-tasks-indicator">
              <span class="background-tasks-dot"></span>
              {liveAgentCount} agent{liveAgentCount === 1 ? "" : "s"} running in background
            </div>
          {/if}
          {#each [...liveCommandTasks, ...liveServerTasks] as task (task.taskId)}
            <div class="background-tasks-indicator" title={task.label}>
              <span class="background-tasks-dot" class:server-dot={task.kind === "server"}></span>
              {task.kind === "server" ? "Server running:" : "Running in background:"}
              <span class="server-command-label">{task.label}</span>
              <span class="background-task-elapsed">{formatToolRunDuration(task.startedAt, nowTick)}</span>
              {#if sessionId}
                <button
                  type="button"
                  class="background-task-stop"
                  disabled={!!task.stopRequestedAt}
                  title="Stop this command — the agent is notified and continues"
                  onclick={() => sdkSessions.stopBackgroundTask(sessionId, task.taskId)}
                >
                  {task.stopRequestedAt ? "Stopping…" : "Stop"}
                </button>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      {#if isIdleWithHistory && sessionOutcome}
        <div class="session-outcome">
          {#if sessionCategory}
            <span class="outcome-category">{sessionCategory}</span>
          {/if}
          <span class="outcome-text">{sessionOutcome}</span>
        </div>
      {/if}

      {#if hasAskUserQuestions && askUserQuestion}
        <AskUserQuestionWizard
          questions={askUserQuestion.questions}
          answers={askUserQuestion.answers}
          currentQuestionIndex={askUserQuestion.currentQuestionIndex}
          stale={askUserQuestion.stale ?? false}
          onAnswerChange={handleAskUserAnswerChange}
          onNavigate={handleAskUserNavigate}
          onSubmit={handleAskUserSubmit}
          onDismiss={handleAskUserDismiss}
        />
      {/if}

      {#if hasPlanApproval && pendingPlanApproval && planApprovalAnchorIndex === -1}
        <PlanApprovalDialog
          {pendingPlanApproval}
          onApprove={handleApprovePlan}
          onApproveNewSession={handleApprovePlanNewSession}
          onDeny={handleDenyPlan}
        />
      {/if}

      <!-- Parked ("send when idle" / "at next reset") turns, pinned at the bottom so
           they don't get buried by the still-running turn's streaming. -->
      {#if session}
        {#each ghosts as ghost (ghost.turn.id)}
          <QueuedTurnGhost
            {session}
            turn={ghost.turn}
            message={ghost.message}
            onEdit={handleEditQueuedTurn}
          />
        {/each}
      {/if}

    </div>

    {#if showGoToTop && !isWaitingForUserInput}
      <button
        class="go-to-top-button"
        onclick={scrollToTop}
        title="Scroll to top"
      >
        <svg viewBox="0 0 16 16" fill="currentColor">
          <path
            fill-rule="evenodd"
            d="M8 15a.5.5 0 0 0 .5-.5V2.707l3.146 3.147a.5.5 0 0 0 .708-.708l-4-4a.5.5 0 0 0-.708 0l-4 4a.5.5 0 1 0 .708.708L7.5 2.707V14.5a.5.5 0 0 0 .5.5z"
          />
        </svg>
        <span>Top</span>
      </button>
    {/if}
  </div>
    </Pane>

    {#if dockOpen && session}
      <PaneResizer class="dock-resizer {dockRight ? 'right' : 'bottom'}" />
      <Pane defaultSize={35} minSize={12} maxSize={75} order={1} class="dock-pane">
        <SessionDock
          {session}
          prEntry={dockPrOpen ? prEntry : undefined}
          validationRun={dockValidationOpen ? validationRun : undefined}
          repo={sessionRepo ?? undefined}
        />
      </Pane>
    {/if}
  </PaneGroup>

  <!-- Collapsed validation strip: the run is alive but its panel is hidden -->
  {#if validationRun && !validationRun.panelOpen}
    {@const stripRun = validationRun}
    <button
      class="validation-strip"
      data-status={stripRun.status}
      onclick={() => validation.openPanel(stripRun.id)}
      title="Show the validation panel"
    >
      <span
        class="strip-dot"
        class:pulsing={!stripRun.detached &&
          (stripRun.status === "running" || stripRun.status === "gate")}
      ></span>
      <span class="strip-label">Validation</span>
      <span class="strip-status">{validationStripStatus}</span>
      <svg class="strip-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m18 15-6-6-6 6" />
      </svg>
    </button>
  {/if}

  {#if hasLaunchProfiles && sessionRepoId}
    <LaunchBar
      repoId={sessionRepoId}
      repoPath={cwd}
      repoBasePath={sessionRepo?.path ?? ''}
      profiles={repoLaunchProfiles}
      commands={repoLaunchCommands}
      runtime={$launchStore.runtimes[sessionRepoId] ?? null}
      queued={$queuedLaunch?.repoId === sessionRepoId ? $queuedLaunch : null}
      isAgentRunning={isQuerying}
      {sessionId}
    />
  {/if}

  {#if !isQueued}
    {#if session?.failedRecording}
      <div
        class="flex items-center gap-2 mx-3 mb-2 px-3 py-2 rounded-lg border border-amber-500/40 bg-amber-500/10"
      >
        <svg
          class="w-4 h-4 text-amber-500 shrink-0"
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden="true"
        >
          <path
            fill-rule="evenodd"
            d="M8.257 3.099c.765-1.36 2.722-1.36 3.486 0l5.58 9.92c.75 1.334-.213 2.98-1.742 2.98H4.42c-1.53 0-2.493-1.646-1.743-2.98l5.58-9.92zM11 13a1 1 0 11-2 0 1 1 0 012 0zm-1-8a1 1 0 00-1 1v3a1 1 0 002 0V6a1 1 0 00-1-1z"
            clip-rule="evenodd"
          />
        </svg>
        <div class="flex flex-col min-w-0 flex-1">
          <span class="text-xs text-text-primary"
            >Transcription failed — recording kept for this session</span
          >
          {#if session.failedRecording.error}
            <span class="text-[10px] text-text-muted truncate"
              >{session.failedRecording.error}</span
            >
          {/if}
        </div>
        <button
          class="text-xs px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          onclick={handleRetryFailedRecording}
          disabled={isRetryingFailedRecording}
          title="Re-transcribe this recording and {session.failedRecording.mode ===
          'send'
            ? 'send it to this session'
            : 'append it to the prompt'}"
        >
          {isRetryingFailedRecording ? "Retrying…" : "Retry"}
        </button>
        <button
          class="text-xs px-2 py-1 rounded bg-surface hover:bg-background text-text-secondary transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
          onclick={handleDiscardFailedRecording}
          disabled={isRetryingFailedRecording}
          title="Discard this recording"
        >
          Discard
        </button>
      </div>
    {/if}
    {#if session?.pendingCodexApproval}
      <CodexApprovalDialog
        pending={session.pendingCodexApproval}
        onDecision={handleCodexDecision}
      />
    {/if}
    <SdkPromptInput
      bind:this={promptInputRef}
      {sessionId}
      {isQuerying}
      isRecording={$isRecording}
      isTranscribing={($isTranscribing && isRecordingForCurrentSession) || isProcessingRecording}
      {isRecordingForCurrentSession}
      isInlineRecording={isInlineRecordingForCurrentSession && $isRecording}
      {isInlineTranscribing}
      {draftPrompt}
      {draftImages}
      provider={sessionProvider}
      accountId={session?.accountId}
      showScheduleSend={canScheduleSend}
      onSendPrompt={handleSendPrompt}
      onScheduleSend={handleScheduleSend}
      onScheduleSendAt={handleScheduleSendAt}
      onScheduleRecurring={handleScheduleRecurring}
      onSendSessionIdle={handleSendSessionIdle}
      onSendAfterIdle={handleSendAfterIdle}
      onQueueValidation={canQueueValidation ? handleQueueValidation : undefined}
      onStopQuery={handleStopQuery}
      onStartRecording={handleStartRecording}
      onStopRecording={handleStopRecording}
      onStartInlineRecording={handleStartInlineRecording}
      onStopInlineRecording={handleStopInlineRecording}
      onInlineTranscribe={transcribeInlineToText}
      onDraftChange={handleDraftChange}
    >
      {#snippet bottomRow()}
        <SdkQuickActions
          onAppend={handleQuickAppend}
          onSendNow={handleQuickSendNow}
          onSendSessionIdle={handleQuickSendSessionIdle}
          onSendRepoIdle={handleQuickSendRepoIdle}
          onSend5hReset={handleQuickSend5hReset}
          generatedActions={generatedQuickActions}
          showContextual={isIdleWithHistory}
        />
      {/snippet}
    </SdkPromptInput>
  {/if}
</div>

<style>
  .sdk-view {
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--color-background);
    color: var(--color-text-primary);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas,
      monospace;
  }

  /* Vertical split between the transcript and the session dock (PR/validation).
     PaneForge renders its own elements, hence the :global selectors. */
  :global(.sdk-view .content-pane-group) {
    flex: 1;
    min-height: 0;
  }

  :global(.sdk-view .content-pane),
  :global(.sdk-view .dock-pane) {
    overflow: hidden;
    display: flex;
    flex-direction: column;
    min-height: 0;
  }

  /* Dock drag handle, matching the session-pane resizer styling. Orientation
     class mirrors the dock preference: bottom = horizontal bar, right = vertical. */
  :global(.sdk-view .dock-resizer) {
    position: relative;
    background: var(--color-border);
    outline: none;
    flex-shrink: 0;
  }

  :global(.sdk-view .dock-resizer.bottom) {
    height: 1px;
    cursor: row-resize;
  }

  :global(.sdk-view .dock-resizer.right) {
    width: 1px;
    cursor: col-resize;
  }

  :global(.sdk-view .dock-resizer::after) {
    content: "";
    position: absolute;
    z-index: 1;
  }

  :global(.sdk-view .dock-resizer.bottom::after) {
    left: 0;
    right: 0;
    top: -3px;
    bottom: -3px;
  }

  :global(.sdk-view .dock-resizer.right::after) {
    top: 0;
    bottom: 0;
    left: -3px;
    right: -3px;
  }

  :global(.sdk-view .dock-resizer:hover),
  :global(.sdk-view .dock-resizer[data-active="pointer"]),
  :global(.sdk-view .dock-resizer[data-active="keyboard"]) {
    background: var(--color-accent);
  }

  .messages-wrapper {
    position: relative;
    flex: 1;
    overflow: hidden;
    min-height: 0;
  }

  /* Collapsed validation strip (run alive, panel hidden) */
  .validation-strip {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin: 0.4rem 0.75rem 0.1rem;
    padding: 0.3rem 0.6rem;
    border: 1px solid var(--color-border);
    border-radius: 8px;
    background: var(--color-surface);
    font-size: 0.74rem;
    color: var(--color-text-secondary);
    cursor: pointer;
    text-align: left;
    transition: border-color 0.15s, background 0.15s;
  }

  .validation-strip:hover {
    border-color: var(--color-accent);
  }

  .strip-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--color-accent);
    flex-shrink: 0;
  }

  .validation-strip[data-status="passed"] .strip-dot {
    background: var(--color-success, #22c55e);
  }

  .validation-strip[data-status="failed"] .strip-dot {
    background: var(--color-error, #ef4444);
  }

  .validation-strip[data-status="cancelled"] .strip-dot {
    background: var(--color-text-muted);
  }

  .strip-dot.pulsing {
    animation: strip-pulse 1.4s ease-in-out infinite;
  }

  @keyframes strip-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.4;
    }
  }

  .strip-label {
    font-weight: 600;
    color: var(--color-text-primary);
  }

  .strip-status {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .strip-chevron {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
    color: var(--color-text-muted);
  }

  .messages {
    height: 100%;
    overflow-y: auto;
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    user-select: text;
  }

  .go-to-top-button {
    position: absolute;
    bottom: 1rem;
    right: 1.25rem;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    background: var(--color-surface-elevated);
    color: var(--color-text-secondary);
    border: 1px solid var(--color-border);
    border-radius: 6px;
    padding: 0.375rem 0.625rem;
    font-size: 0.75rem;
    cursor: pointer;
    transition:
      background 0.2s,
      color 0.2s,
      box-shadow 0.2s;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
    z-index: 10;
    animation: fadeInUp 0.2s ease-out;
  }

  @keyframes fadeInUp {
    from {
      opacity: 0;
      transform: translateY(8px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .go-to-top-button:hover {
    background: var(--color-border);
    color: var(--color-text-primary);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  }

  .go-to-top-button svg {
    width: 14px;
    height: 14px;
  }

  .new-chat-selectors {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    padding: 0.5rem 1rem;
    border-top: 1px solid var(--color-border);
    background: var(--color-surface);
  }

  .session-outcome {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.375rem 0 0;
    border-top: 1px dashed var(--color-border);
    font-size: 0.8rem;
    color: var(--color-text-muted);
  }

  .outcome-category {
    display: inline-flex;
    padding: 0.125rem 0.5rem;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 12px;
    font-size: 0.7rem;
    color: var(--color-text-secondary);
    text-transform: capitalize;
    white-space: nowrap;
  }

  .outcome-text {
    color: var(--color-text-secondary);
  }

  /* Sit tight under the loading indicator: the parent .messages gap is 0.75rem,
     the negative margin halves it for this group. */
  .background-activity {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    margin-top: -0.375rem;
  }

  .background-tasks-indicator {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.375rem 0.625rem;
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 8px;
    font-size: 0.75rem;
    color: var(--color-text-muted);
    width: fit-content;
  }

  .background-tasks-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--color-warning, #f59e0b);
    animation: background-tasks-pulse 1.6s ease-in-out infinite;
    flex-shrink: 0;
  }

  .background-tasks-dot.server-dot {
    background: var(--color-success, #10b981);
  }

  .server-command-label {
    font-family: var(--font-mono, monospace);
    max-width: 24rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .background-task-elapsed {
    font-variant-numeric: tabular-nums;
  }

  .background-task-stop {
    padding: 0.0625rem 0.5rem;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: transparent;
    color: var(--color-text-muted);
    font-size: 0.6875rem;
    cursor: pointer;
  }

  .background-task-stop:hover:not(:disabled) {
    color: var(--color-error, #ef4444);
    border-color: var(--color-error, #ef4444);
  }

  .background-task-stop:disabled {
    cursor: default;
    opacity: 0.6;
  }

  @keyframes background-tasks-pulse {
    0%,
    100% {
      opacity: 0.4;
    }
    50% {
      opacity: 1;
    }
  }

  /* Forked session context - inherited messages shown dimmed */
  .forked-context {
    opacity: 0.5;
    transition: opacity 0.2s;
  }

  .forked-context:hover {
    opacity: 0.75;
  }

  .fork-session-banner {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin: 0 0 0.9rem;
    padding: 0.55rem 0.75rem;
    border: 1px solid rgba(251, 191, 36, 0.28);
    border-radius: 0.7rem;
    background: rgba(251, 191, 36, 0.08);
    color: rgb(251, 191, 36);
    font-size: 0.82rem;
    font-weight: 500;
  }

  .fork-session-banner-icon {
    width: 0.9rem;
    height: 0.9rem;
    flex-shrink: 0;
  }

  /* Fork divider between inherited and new messages */
  .load-earlier-btn {
    display: block;
    margin: 0.5rem auto 0.75rem;
    padding: 0.375rem 0.875rem;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 9999px;
    cursor: pointer;
    transition: background 0.15s, color 0.15s;
  }

  .load-earlier-btn:hover {
    background: var(--color-surface-hover, var(--color-surface));
    color: var(--color-text);
  }

  .fork-divider {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0.75rem 0;
    padding: 0 0.5rem;
  }

  .fork-divider-line {
    flex: 1;
    height: 1px;
    background: var(--color-border);
  }

  .fork-divider-label {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-size: 0.7rem;
    font-weight: 600;
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    white-space: nowrap;
  }

  .fork-divider-icon {
    width: 12px;
    height: 12px;
  }

  /* Queued session panel */
  .queued-panel {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    margin: 0.5rem 0.75rem;
    border: 1px solid color-mix(in srgb, var(--color-warning, #f59e0b) 40%, transparent);
    border-radius: 6px;
    background: color-mix(in srgb, var(--color-warning, #f59e0b) 10%, transparent);
    color: var(--color-text-primary);
  }

  .queued-panel.scheduled {
    border-color: color-mix(in srgb, var(--color-accent) 40%, transparent);
    background: color-mix(in srgb, var(--color-accent) 10%, transparent);
  }

  .queued-icon {
    flex-shrink: 0;
    color: var(--color-warning, #f59e0b);
    margin-top: 0.125rem;
  }

  .queued-panel.scheduled .queued-icon {
    color: var(--color-accent);
  }

  .queued-icon svg {
    width: 20px;
    height: 20px;
  }

  .queued-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
  }

  .queued-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-warning, #f59e0b);
  }

  .queued-panel.scheduled .queued-title {
    color: var(--color-accent);
  }

  .queued-sub {
    font-size: 0.8125rem;
    color: var(--color-text-secondary);
    line-height: 1.4;
  }

  .queued-images {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }

  .queued-image {
    max-width: 96px;
    max-height: 72px;
    object-fit: cover;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    cursor: zoom-in;
  }

  .queued-prompt {
    font-size: 0.8125rem;
    color: var(--color-text-primary);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
    border-radius: 6px;
    padding: 0.5rem 0.625rem;
    max-height: 6rem;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .queued-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.25rem;
    flex-wrap: wrap;
  }

  .queued-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    padding: 0.375rem 0.75rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s;
  }

  .queued-btn:hover {
    background: var(--color-border);
  }

  .queued-btn.primary {
    border-color: color-mix(in srgb, var(--color-accent) 50%, transparent);
    background: color-mix(in srgb, var(--color-accent) 18%, transparent);
  }

  .queued-btn.primary:hover {
    background: color-mix(in srgb, var(--color-accent) 28%, transparent);
  }
</style>
