<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { isRecording, isTranscribing, recording } from '$lib/stores/recording';
  import { DEFAULT_HOLD_THRESHOLD_MS, DEFAULT_MIN_HOLD_MS } from '$lib/actions/holdSpaceRecord';
  import SessionPanes from '$lib/components/SessionPanes.svelte';
  import SessionList from '$lib/components/SessionList.svelte';
  import Start from '$lib/components/Start.svelte';
  import SessionPendingView from '$lib/components/SessionPendingView.svelte';
  import ArchiveView from '$lib/components/ArchiveView.svelte';
  import BrainantBoard from '$lib/components/BrainantBoard.svelte';
  import PileList from '$lib/components/PileList.svelte';
  import PileDetailView from '$lib/components/PileDetailView.svelte';
  import ScheduleList from '$lib/components/schedule/ScheduleList.svelte';
  import ScheduleDetailView from '$lib/components/schedule/ScheduleDetailView.svelte';
  import SpareTokensView from '$lib/components/SpareTokensView.svelte';
  import MeetingView from '$lib/components/meeting/MeetingView.svelte';
  import JournalList from '$lib/components/journal/JournalList.svelte';
  import JournalDetailView from '$lib/components/journal/JournalDetailView.svelte';
  import { journalOpenCount, selectedJournalItem, selectedJournalItemId } from '$lib/stores/journal';
  import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
  import { shouldWarnForLaunchOnSessionClose } from '$lib/stores/launchProfiles';

  // Refactored components
  import SdkSessionHeader from '$lib/components/SdkSessionHeader.svelte';
  import SessionSidebarHeader from '$lib/components/SessionSidebarHeader.svelte';
  import SessionSetupView from '$lib/components/SessionSetupView.svelte';
  import RepositoryRail from '$lib/components/RepositoryRail.svelte';
  import RepositoryView from '$lib/components/RepositoryView.svelte';
  import RepoIssuesView from '$lib/components/RepoIssuesView.svelte';

  // Composables (page-specific only)
  import { useSidebarResize } from '$lib/composables/useSidebarResize.svelte';

  // Stores
  import {
    sdkSessions,
    activeSdkSessionId,
    activeSdkSession,
    previousActiveSessionId,
    type EffortLevel,
    type SdkImageContent,
  } from '$lib/stores/sdkSessions';
  import { settings } from '$lib/stores/settings';
  import { repos, activeRepo, findRepoById } from '$lib/stores/repos';
  import { navigation } from '$lib/stores/navigation';
  import { paneLayout, visibleSessionIds } from '$lib/stores/panes';
  import { pile, sidebarTab, pileCount, selectedPileItem, selectedPileItemId } from '$lib/stores/pile';
  import {
    scheduleCount,
    selectedSchedule,
    selectedScheduleId,
  } from '$lib/stores/schedules';
  import {
    activeExecution,
    activeExecutionId,
  } from '$lib/stores/sequenceExecutions';
  import { sequences } from '$lib/stores/sequences';
  import SequenceSessionView from '$lib/components/sequences/SequenceSessionView.svelte';

  // Global stores/services
  import { recordingFlow, isRecordingForSetup } from '$lib/stores/recordingFlow';
  import {
    handleRepoSelectionForSession,
    handleSetupSessionStart,
  } from '$lib/stores/transcriptProcessor';
  import { isEditableElement } from '$lib/utils/hotkeys';
  import { spaceSendTimingFromEvent, type SendTiming } from '$lib/utils/sendTiming';

  // Initialize composables (page-specific)
  const sidebar = useSidebarResize();

  // Current view from navigation store
  let currentView = $derived($navigation.mainView);

  // No Voice Mode: the pile is a voice-recording inbox, so hide it entirely.
  const noVoice = $derived($settings.system.voice_mode_disabled);

  // Selecting a session clears the pile/schedule selection (they share the main pane)
  $effect(() => {
    if ($activeSdkSessionId) {
      selectedPileItemId.set(null);
      selectedScheduleId.set(null);
      selectedJournalItemId.set(null);
    }
  });

  // Opening a pile item or schedule closes an open journal item (they share the main pane)
  $effect(() => {
    if ($selectedPileItemId || $selectedScheduleId) selectedJournalItemId.set(null);
  });

  // When No Voice Mode is on, drop the pile tab (it's a voice-recording inbox) and
  // any stale pile selection so it can't occupy the main pane. The Scheduled tab
  // is voice-independent and stays available.
  $effect(() => {
    if (noVoice) {
      if ($sidebarTab === 'pile' || $sidebarTab === 'journal') sidebarTab.set('sessions');
      selectedPileItemId.set(null);
      selectedJournalItemId.set(null);
    }
  });
  let currentRepoId = $derived($navigation.selectedRepoId);
  let repositoryAddMode = $derived($navigation.repositoryAddMode);

  // Reference to the multi-pane container; the focused pane's SdkView is resolved
  // on demand via getFocusedSdkViewRef() for focus + hold-to-record routing.
  let sessionPanesRef:
    | {
        getFocusedSdkViewRef: () => {
          focusPromptInput: () => void;
          startInlineRecording: () => Promise<void>;
          stopInlineRecording: () => Promise<void>;
          startSendRecording: () => Promise<void>;
          stopSendRecording: (timing?: SendTiming) => Promise<void>;
        } | null;
      }
    | undefined;
  /**
   * Page-level hold-Space gesture state, mirroring the focused-textarea action
   * (actions/holdSpaceRecord.ts): a warmup window before a held Space becomes a
   * recording, plus a minimum TOTAL hold below which the recording is discarded.
   * Without both, a stray tap — or a burst of rapid taps — starts a recording and
   * transcribes (or, with a send modifier, sends) it on release.
   */
  const HOLD_SPACE_WARMUP_MS = DEFAULT_HOLD_THRESHOLD_MS;
  let holdSpacePhase: 'idle' | 'warmup' | 'recording' = 'idle';
  let holdSpaceWarmupTimer: ReturnType<typeof setTimeout> | null = null;
  let holdSpacePressedAt = 0;
  /** Resolves once start() settled, so a fast release can't stop before start. */
  let holdSpaceStartSettled: Promise<void> = Promise.resolve();
  /**
   * True while a finished hold is still stopping/discarding. A settling gesture
   * owns the recorder until it resolves, so a rapid re-press must not arm a new
   * hold that this one would then stop or cancel out from under.
   */
  let holdSpaceSettling = false;
  /**
   * The send timing of the current page-level hold, or null when it's the plain
   * (dictate) variant. Set from the held modifier combo on the initial press so
   * every send-timing combo works from anywhere in the session — not just when
   * the prompt textarea is focused (see utils/sendTiming.ts).
   */
  let holdSpaceSendTiming: SendTiming | null = null;

  // Show the multi-pane conversation area when any pane holds a session, or when
  // the user has split into multiple panes (even if the focused one is empty).
  let showSessionPanes = $derived($visibleSessionIds.size > 0 || $paneLayout.panes.length > 1);
  // Focused-session setup / pending states still take over the whole main pane.
  let activeSetupState = $derived($activeSdkSession?.status === 'setup');
  let activePendingState = $derived(
    $activeSdkSession?.status === 'pending_repo' || $activeSdkSession?.status === 'initializing'
  );

  // Computed values for the active SDK session header
  let activeSdkRepoName = $derived.by(() => {
    const session = $activeSdkSession;
    if (!session) return '';
    // Resolve from stable repoId first (handles worktrees correctly)
    if (session.repoId) {
      const repo = findRepoById($repos.list, session.repoId);
      if (repo) return repo.name;
    }
    // Fallback: derive from cwd path
    if (!session.cwd || session.cwd === '.') return '';
    return session.cwd.split(/[/\\]/).pop() || session.cwd;
  });

  let activeSdkFirstPrompt = $derived(() => {
    const firstUserMessage = $activeSdkSession?.messages.find((m) => m.type === 'user');
    if (!firstUserMessage?.content) return null;
    return firstUserMessage.content.trim() || null;
  });

  // Refresh current branch metadata when active SDK session changes.
  let lastRefreshedBranchSessionKey = '';
  $effect(() => {
    const session = $activeSdkSession;
    if (!session) {
      lastRefreshedBranchSessionKey = '';
      return;
    }

    const key = `${session.id}:${session.cwd}`;
    if (key !== lastRefreshedBranchSessionKey) {
      lastRefreshedBranchSessionKey = key;
      void sdkSessions.refreshSessionBranch(session.id);
    }
  });

  // Listen for focus-sdk-prompt events from the layout
  function onFocusSdkPrompt() {
    tick().then(() => sessionPanesRef?.getFocusedSdkViewRef()?.focusPromptInput());
  }

  function isInteractiveTarget(target: EventTarget | null): boolean {
    if (isEditableElement(target)) return true;
    const element = target as HTMLElement | null;
    if (!element) return false;
    return Boolean(
      element.closest(
        'button, a, summary, [role="button"], [role="link"], [data-disable-space-inline-recording]'
      )
    );
  }

  /**
   * Which gesture a page-level Space press maps to: 'dictate' for a plain hold, a
   * SendTiming for a modifier+Space record-and-send hold (Ctrl = now, Shift =
   * session idle, Ctrl+Shift = worktree idle, Ctrl+Shift+Alt = next 5h reset),
   * or null when the Space should be left alone (feature off, not in a live
   * session, focus is on an interactive element, or Alt-only typing). This is the
   * window-level counterpart to the focused-textarea holdSpaceRecord action, so the
   * full send-timing combo set works from anywhere in the session, not only when
   * the prompt input has focus.
   */
  function holdSpaceGestureFor(event: KeyboardEvent): 'dictate' | SendTiming | null {
    if (!$settings.audio.hold_space_to_record_inline) return null;
    if (event.code !== 'Space') return null;
    const timing = spaceSendTimingFromEvent(event);
    // No send modifiers: a plain hold dictates; Alt-only Space is deliberate typing.
    if (timing === null && event.altKey) return null;
    if (isInteractiveTarget(event.target)) return null;
    if (!$activeSdkSession) return null;
    if (currentView !== 'sessions') return null;
    if ($activeSdkSession.status === 'pending_repo' || $activeSdkSession.status === 'initializing' || $activeSdkSession.status === 'setup') {
      return null;
    }
    if (!sessionPanesRef?.getFocusedSdkViewRef()) return null;
    return timing === null ? 'dictate' : timing;
  }

  function holdSpaceClearWarmup() {
    if (holdSpaceWarmupTimer !== null) {
      clearTimeout(holdSpaceWarmupTimer);
      holdSpaceWarmupTimer = null;
    }
  }

  /** The warmup elapsed (or the OS key-repeat confirmed the hold) — start recording. */
  async function holdSpaceActivate() {
    if (holdSpacePhase !== 'warmup') return;
    holdSpaceClearWarmup();
    // Never stack a second recording on top of a live one.
    if ($isRecording) {
      holdSpacePhase = 'idle';
      return;
    }

    holdSpacePhase = 'recording';
    const timing = holdSpaceSendTiming;
    const view = sessionPanesRef?.getFocusedSdkViewRef();
    holdSpaceStartSettled = Promise.resolve()
      .then(() => (timing !== null ? view?.startSendRecording() : view?.startInlineRecording()))
      .then(() => undefined)
      .catch((error) => {
        console.error('[sessions-page] Failed to start inline hold-to-record:', error);
        holdSpacePhase = 'idle';
      });
    await holdSpaceStartSettled;
  }

  async function stopInlineRecordingFromSpaceHold() {
    if (holdSpacePhase === 'warmup') {
      // Released before the warmup elapsed — a tap. Nothing was ever started.
      holdSpaceClearWarmup();
      holdSpacePhase = 'idle';
      return;
    }
    if (holdSpacePhase !== 'recording') return;

    const timing = holdSpaceSendTiming;
    const tooShort = Date.now() - holdSpacePressedAt < DEFAULT_MIN_HOLD_MS;
    // Leave 'recording' and claim the settling flag *before* awaiting, so a rapid
    // re-press can neither re-enter this stop nor arm a new gesture that this one
    // would stop/cancel out from under.
    holdSpacePhase = 'idle';
    holdSpaceSettling = true;

    try {
      // Ensure the recorder actually started before we stop it (fast release).
      await holdSpaceStartSettled;
      if (tooShort) {
        // Over the warmup but short in total time: a fumbled tap, not a prompt.
        // Discard it — never transcribed, never sent.
        await recording.cancelRecording();
        return;
      }
      const view = sessionPanesRef?.getFocusedSdkViewRef();
      if (timing !== null) await view?.stopSendRecording(timing);
      else await view?.stopInlineRecording();
    } catch (error) {
      console.error('[sessions-page] Failed to stop inline hold-to-record:', error);
    } finally {
      holdSpaceSettling = false;
    }
  }

  function handleInlineRecordingSpaceDown(event: KeyboardEvent) {
    if (event.code !== 'Space') return;

    // While a gesture is live, swallow the OS key-repeat so Space doesn't scroll.
    // The repeat is deliberately NOT treated as a "held" signal: the OS repeat
    // delay is user-configurable and often shorter than the warmup, which would
    // let a short hold start a recording early.
    if (holdSpacePhase !== 'idle') {
      event.preventDefault();
      return;
    }
    const gesture = holdSpaceGestureFor(event);
    if (gesture === null) return;
    // Only the initial press arms a gesture; swallow the repeats so a hold that
    // never engaged doesn't scroll the page instead.
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    // Don't stack onto a live recording, an in-flight transcription, or a stop
    // that's still settling — rapid presses would otherwise overlap recordings.
    if (holdSpaceSettling || $isRecording || $isTranscribing) {
      event.preventDefault();
      return;
    }

    event.preventDefault();
    holdSpaceSendTiming = gesture === 'dictate' ? null : gesture;
    holdSpacePressedAt = Date.now();
    holdSpacePhase = 'warmup';
    holdSpaceClearWarmup();
    holdSpaceWarmupTimer = setTimeout(() => void holdSpaceActivate(), HOLD_SPACE_WARMUP_MS);
  }

  async function handleInlineRecordingSpaceUp(event: KeyboardEvent) {
    if (event.code !== 'Space') return;
    if (holdSpacePhase === 'idle') return;

    event.preventDefault();
    await stopInlineRecordingFromSpaceHold();
  }

  onMount(() => {
    // Listen for focus prompt events dispatched by the layout
    window.addEventListener('app:focus-sdk-prompt', onFocusSdkPrompt);
  });

  onDestroy(() => {
    sidebar.cleanup();
    window.removeEventListener('app:focus-sdk-prompt', onFocusSdkPrompt);
  });

  // ==================== Page-specific event handlers ====================

  function handlePendingRepoSelection(index: number, editedPrompt?: string) {
    const session = $activeSdkSession;
    if (!session || session.status !== 'pending_repo') return;
    handleRepoSelectionForSession(session.id, index, editedPrompt);
  }

  async function handlePendingSessionCancel() {
    if (!$activeSdkSessionId) return;
    console.log('[session] User cancelled pending session');
    const prev = previousActiveSessionId($activeSdkSessionId);
    await sdkSessions.closeSession($activeSdkSessionId);
    activeSdkSessionId.set(prev);
  }

  // Confirm before closing the last session in a worktree with launch work active.
  let launchCloseConfirm = $state<{ show: boolean; sessionId: string }>({ show: false, sessionId: '' });

  function performSessionClose(sessionId: string) {
    // Fall back to the session viewed just before this one (MRU), not an
    // empty view. Compute before closing while the history entry still exists.
    const prev = previousActiveSessionId(sessionId);
    sdkSessions.closeSession(sessionId);
    activeSdkSessionId.set(prev);
  }

  function handleSessionClose() {
    if (!$activeSdkSessionId) return;
    const session = $activeSdkSession;
    if (session && shouldWarnForLaunchOnSessionClose(session.id, session.cwd, $sdkSessions)) {
      launchCloseConfirm = { show: true, sessionId: session.id };
      return;
    }
    performSessionClose($activeSdkSessionId);
  }

  function showSessionsView() {
    navigation.setView('sessions');
  }

  function handleSetupSessionCancel(sessionId: string) {
    const prev = previousActiveSessionId(sessionId);
    sdkSessions.cancelSetupSession(sessionId);
    activeSdkSessionId.set(prev);
  }

  /**
   * Demote a New Session draft into the pile: save the assembled prompt (plus any
   * captured screenshot, model/effort/repo) as an unprocessed pile item, then tear
   * down the setup session and switch to the pile tab.
   */
  function handleSetupToPile(
    sessionId: string,
    config: {
      prompt: string;
      images?: SdkImageContent[];
      model: string;
      effortLevel: EffortLevel;
      cwd: string;
    }
  ) {
    const prompt = config.prompt?.trim();
    if (!prompt) return;

    const repo = config.cwd && config.cwd !== '.'
      ? $repos.list.find((r) => r.path === config.cwd)
      : undefined;

    pile.addRecording({
      transcript: prompt,
      process: false,
      // Pile items carry a single screenshot; only forward a genuine screenshot capture.
      screenshot: config.images?.find((img) => img.source === 'screenshot'),
      repoId: repo?.id,
      model: config.model,
      effortLevel: config.effortLevel ?? undefined,
    });

    sdkSessions.cancelSetupSession(sessionId);
    activeSdkSessionId.set(null);
    sidebarTab.set('pile');
  }
</script>

<svelte:window
  onkeydown={handleInlineRecordingSpaceDown}
  onkeyup={handleInlineRecordingSpaceUp}
  onblur={stopInlineRecordingFromSpaceHold}
/>

<div class="main-content flex-1 flex overflow-hidden">
  {#if currentView === 'board'}
    <div class="border-r border-border bg-surface flex shrink-0 overflow-hidden">
      <RepositoryRail
        currentRepoId={null}
        {currentView}
      />
    </div>
    <main class="flex-1 flex flex-col overflow-hidden">
      <BrainantBoard />
    </main>
  {:else if currentView === 'sparetokens'}
    <div class="border-r border-border bg-surface flex shrink-0 overflow-hidden">
      <RepositoryRail
        currentRepoId={null}
        {currentView}
      />
    </div>
    <main class="flex-1 flex flex-col overflow-hidden">
      <SpareTokensView />
    </main>
  {:else}
    <aside
      class="sidebar border-r border-border bg-surface flex relative overflow-hidden"
      style="width: {sidebar.width}px; min-width: {sidebar.minWidth}px; max-width: {sidebar.maxWidth}px;"
    >
      <RepositoryRail
        currentRepoId={currentView === 'repository' || currentView === 'issues' ? currentRepoId : null}
        showAddMode={currentView === 'repository' && repositoryAddMode}
        {currentView}
      />
      <div class="sidebar-main flex-1 min-w-0 flex flex-col overflow-hidden">
        <SessionSidebarHeader
          sdkSessions={$sdkSessions}
          {currentView}
          markSessionsUnread={$settings.mark_sessions_unread}
          onShowSessions={showSessionsView}
        />
        <div class="flex border-b border-border px-1.5 pt-1 gap-1 shrink-0">
          <button
            class="flex-1 px-2 py-1 text-xs font-medium rounded-t transition-colors {$sidebarTab === 'sessions'
              ? 'bg-surface-elevated text-text-primary border border-b-0 border-border'
              : 'text-text-muted hover:text-text-secondary'}"
            onclick={() => sidebarTab.set('sessions')}
          >
            Sessions{$sdkSessions.length > 0 ? ` (${$sdkSessions.length})` : ''}
          </button>
          {#if !noVoice}
            <button
              class="flex-1 px-2 py-1 text-xs font-medium rounded-t transition-colors {$sidebarTab === 'pile'
                ? 'bg-surface-elevated text-text-primary border border-b-0 border-border'
                : 'text-text-muted hover:text-text-secondary'}"
              onclick={() => sidebarTab.set('pile')}
            >
              Pile{$pileCount > 0 ? ` (${$pileCount})` : ''}
            </button>
          {/if}
          <button
            class="flex-1 px-2 py-1 text-xs font-medium rounded-t transition-colors {$sidebarTab === 'scheduled'
              ? 'bg-surface-elevated text-text-primary border border-b-0 border-border'
              : 'text-text-muted hover:text-text-secondary'}"
            onclick={() => sidebarTab.set('scheduled')}
          >
            Scheduled{$scheduleCount > 0 ? ` (${$scheduleCount})` : ''}
          </button>
          {#if !noVoice}
            <button
              class="flex-1 px-2 py-1 text-xs font-medium rounded-t transition-colors {$sidebarTab === 'journal'
                ? 'bg-surface-elevated text-text-primary border border-b-0 border-border'
                : 'text-text-muted hover:text-text-secondary'}"
              onclick={() => sidebarTab.set('journal')}
              title="Feedback, ideas, decisions and notes collected from meetings"
            >
              Journal{$journalOpenCount > 0 ? ` (${$journalOpenCount})` : ''}
            </button>
          {/if}
        </div>
        <div class="flex-1 overflow-hidden">
          {#if $sidebarTab === 'pile' && !noVoice}
            <PileList />
          {:else if $sidebarTab === 'scheduled'}
            <ScheduleList />
          {:else if $sidebarTab === 'journal' && !noVoice}
            <JournalList />
          {:else}
            <SessionList {currentView} />
          {/if}
        </div>
      </div>
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="resize-handle absolute top-0 right-0 w-1 h-full cursor-col-resize hover:bg-accent/50 transition-colors"
        class:bg-accent={sidebar.isResizing}
        onmousedown={sidebar.startResize}
      ></div>
    </aside>

    <main class="flex-1 flex flex-col overflow-hidden">
      {#if currentView === 'archive'}
        <ArchiveView onBack={() => navigation.showSessions()} />
      {:else if currentView === 'start'}
        <Start />
      {:else if currentView === 'sequences' && $activeExecution}
        <SequenceSessionView
          execution={$activeExecution}
          nodes={$sequences.find(s => s.id === $activeExecution.sequence_id)?.nodes ?? []}
        />
      {:else if currentView === 'repository'}
        <RepositoryView repoId={currentRepoId} showAddForm={repositoryAddMode} />
      {:else if currentView === 'issues'}
        <RepoIssuesView repoId={currentRepoId} />
      {:else if currentView === 'meeting'}
        <MeetingView />
      {:else if $selectedPileItem}
        <PileDetailView item={$selectedPileItem} />
      {:else if $selectedSchedule}
        <ScheduleDetailView schedule={$selectedSchedule} />
      {:else if $selectedJournalItem}
        <JournalDetailView item={$selectedJournalItem} />
      {:else if $activeSdkSession && activeSetupState}
      {@const activeSession = $activeSdkSession}
      {@const sessionId = activeSession.id}
        <SessionSetupView
          sessionId={sessionId}
          initialModel={activeSession.model}
          initialProvider={activeSession.provider}
          initialEffortLevel={activeSession.effortLevel}
          initialCwd={activeSession.setupRepoPath || activeSession.cwd || $activeRepo?.path || ''}
          initialWorktreeMode={activeSession.setupWorktreeMode || 'main'}
          initialWorktreePath={activeSession.setupWorktreePath || ''}
          initialDraftPrompt={activeSession.draftPrompt || ''}
          initialDraftImages={activeSession.draftImages || []}
          initialAccountId={activeSession.accountId}
          providerLocked={!!activeSession.forkedFromSessionId}
          forkedFromLabel={activeSession.forkedFromSessionLabel || ''}
          isRecordingForSetup={$isRecordingForSetup}
          onStart={(config, ownerId) => handleSetupSessionStart(ownerId, config)}
          onSchedule={(config, window, ownerId) =>
            handleSetupSessionStart(ownerId, { ...config, schedule: window })}
          onToPile={(config) => handleSetupToPile(sessionId, config)}
          onDraftChange={(targetSessionId, prompt, images) =>
            sdkSessions.updateDraft(
              targetSessionId,
              prompt,
              images.length > 0 ? images : undefined
            )}
          onStartRecording={recordingFlow.startRecordingForSetup}
          onStopRecording={recordingFlow.stopRecordingForSetup}
          onCancel={() => handleSetupSessionCancel(sessionId)}
        />
      {:else if $activeSdkSession && activePendingState}
      {@const activeSession = $activeSdkSession}
        <SdkSessionHeader
          sessionId={activeSession.id}
          sdkSessionId={activeSession.sdkSessionId}
          isQuerying={activeSession.status === 'querying' || activeSession.status === 'initializing'}
          createdAt={activeSession.createdAt}
          messages={activeSession.messages}
          isPending={true}
          repoName={activeSdkRepoName}
          repoId={activeSession.repoId}
          repoPath={activeSession.cwd}
          model={activeSession.model}
          effortLevel={activeSession.effortLevel}
          provider={activeSession.provider}
          accountId={activeSession.accountId}
          createdBranch={activeSession.createdBranch}
          currentBranch={activeSession.currentBranch}
          changedFileCount={activeSession.changedFileCount}
          pr={activeSession.pr}
          firstPrompt={activeSdkFirstPrompt()}
          nickname={activeSession.aiMetadata?.nickname}
          onClose={handleSessionClose}
          onCancel={handlePendingSessionCancel}
        />
        <div class="terminal-wrapper flex-1 overflow-hidden">
          <SessionPendingView
            status={activeSession.status as 'pending_repo' | 'initializing'}
            repos={$repos.list}
            pendingSelection={activeSession.pendingRepoSelection}
            pendingPrompt={activeSession.pendingPrompt}
            onSelectRepo={handlePendingRepoSelection}
            onCancel={handlePendingSessionCancel}
          />
        </div>
      {:else if showSessionPanes}
        {#if $activeSdkSession}
        {@const activeSession = $activeSdkSession}
          <SdkSessionHeader
            sessionId={activeSession.id}
            sdkSessionId={activeSession.sdkSessionId}
            isQuerying={activeSession.status === 'querying' || activeSession.status === 'initializing'}
            awaitingBackground={activeSession.status === 'querying' && !!activeSession.completionDeferred}
            createdAt={activeSession.createdAt}
            messages={activeSession.messages}
            isPending={false}
            repoName={activeSdkRepoName}
            repoId={activeSession.repoId}
            repoPath={activeSession.cwd}
            model={activeSession.model}
            effortLevel={activeSession.effortLevel}
            provider={activeSession.provider}
            accountId={activeSession.accountId}
            createdBranch={activeSession.createdBranch}
            currentBranch={activeSession.currentBranch}
            changedFileCount={activeSession.changedFileCount}
            pr={activeSession.pr}
            firstPrompt={activeSdkFirstPrompt()}
            nickname={activeSession.aiMetadata?.nickname}
            onClose={handleSessionClose}
            onCancel={handlePendingSessionCancel}
          />
        {/if}
        <SessionPanes bind:this={sessionPanesRef} />
      {/if}
    </main>
  {/if}
</div>

<ConfirmDialog
  show={launchCloseConfirm.show}
  title="Launch profile still active"
  message="This session has a launch profile running or queued. Closing it won’t stop the processes. Close anyway?"
  confirmLabel="Close session"
  onconfirm={() => {
    performSessionClose(launchCloseConfirm.sessionId);
    launchCloseConfirm = { show: false, sessionId: '' };
  }}
  oncancel={() => (launchCloseConfirm = { show: false, sessionId: '' })}
/>

<style>
  .terminal-wrapper {
    min-height: 0;
  }

  .resize-handle {
    padding-left: 3px;
    padding-right: 3px;
    margin-right: -3px;
    background-clip: content-box;
  }

  .resize-handle:hover,
  .resize-handle.bg-accent {
    background-color: var(--color-accent);
    opacity: 0.5;
  }

  .resize-handle.bg-accent {
    opacity: 1;
  }

  .sidebar {
    flex-shrink: 0;
  }
</style>
