<script lang="ts">
  import { onDestroy } from "svelte";
  import { sdkSessions, type SdkSession, type SdkImageContent, type SdkMessage, type RateLimitedState } from "$lib/stores/sdkSessions";
  import { sendTimingLabel, type SendTiming } from "$lib/utils/sendTiming";
  import { formatScheduleTarget } from "$lib/utils/duration";
  import SendTimingIcon from "./SendTimingIcon.svelte";
  import { validationRuns } from "$lib/stores/validation";
  import { openImage } from "$lib/stores/imageViewer";

  // `turn` is the parked (not-yet-sent) turn — the source of truth for what will be
  // sent and when; `message` is its flagged ghost bubble, pulled out of the scrolling
  // transcript. A session can hold several parked turns, so both are passed in.
  let {
    session,
    turn,
    message,
    onEdit,
  }: {
    session: SdkSession;
    turn: RateLimitedState;
    message: SdkMessage;
    /** Take the turn off the queue and load it into the prompt input. */
    onEdit?: (turn: RateLimitedState) => void;
  } = $props();

  // Only plain prompt turns carry editable text; compaction and validation runs don't.
  let editable = $derived(!!onEdit && !turn.action);

  // Prefer the flag the turn was parked with; fall back to the turn's reason for
  // turns parked before the `queued` flag existed. 'at_time' (native scheduling) has no
  // SendTiming equivalent — it's a custom wall-clock target, handled alongside them here.
  let timing = $derived.by<SendTiming | "at_time">(() => {
    if (message.queued) return message.queued;
    if (turn.reason === "scheduled") return "reset_5h";
    if (turn.reason === "after_sessions") return turn.scope === "session" ? "session_idle" : "repo_idle";
    return "session_idle";
  });

  // Live countdown for a time-targeted turn (window reset or custom time).
  let now = $state(Date.now());
  const timer = setInterval(() => (now = Date.now()), 1000);
  onDestroy(() => clearInterval(timer));

  let targetMs = $derived(turn.targetStartAt);
  // A queued validation run rides the same rails; only the wording differs.
  let isValidation = $derived(turn.action === "validate");
  let timingLabel = $derived(
    timing === "at_time"
      ? targetMs != null
        ? `Sends ${formatScheduleTarget(targetMs, now)}`
        : "Sends at the scheduled time"
      : sendTimingLabel(timing),
  );
  let label = $derived(
    turn.restartResume
      ? "Resuming the turn the app closed on"
      : isValidation
        ? `Validation · ${timingLabel.replace(/^Sends/, "Runs")}`
        : timingLabel,
  );
  // A queued validation also waits for any active run on this session to end.
  let waitingOnRun = $derived(
    isValidation && [...$validationRuns.values()].some(
      (r) => r.sessionId === session.id && (r.status === "running" || r.status === "gate"),
    ),
  );
  // A text turn can be sent into a running turn (stream-injected); a compaction only once
  // the agent's own turn is over — mid-turn it has to wait. Mirrors continueRateLimited.
  let compactMidTurn = $derived(
    turn.action === "compact" &&
      (session.status === "initializing" || (session.status === "querying" && !session.completionDeferred)),
  );
  // The clock glyph doubles as the custom-time marker (there is no 'at_time' timing icon).
  let iconTiming: SendTiming = $derived(timing === "at_time" ? "repo_idle" : timing);
  let countdown = $derived.by(() => {
    if ((timing !== "reset_5h" && timing !== "at_time") || targetMs == null) return "";
    const diff = targetMs - now;
    if (diff <= 0) return "now";
    const hours = Math.floor(diff / 3_600_000);
    const minutes = Math.floor((diff % 3_600_000) / 60_000);
    const seconds = Math.floor((diff % 60_000) / 1000);
    if (hours > 0) return `${hours}h ${minutes}m`;
    if (minutes > 0) return `${minutes}m ${seconds}s`;
    return `${seconds}s`;
  });

  // The turn carries what will actually be sent; the bubble is only its display copy.
  let images = $derived(message.images?.length ? message.images : turn.images);

  let busy = $state(false);

  function createImagePreviewUrl(img: SdkImageContent): string {
    return `data:${img.mediaType};base64,${img.base64Data}`;
  }

  async function handleSendNow() {
    if (busy) return;
    busy = true;
    try {
      await sdkSessions.continueRateLimited(session.id, turn.id);
    } catch (err) {
      console.error("[QueuedTurnGhost] Send now failed:", err);
    } finally {
      busy = false;
    }
  }

  function handleCancel() {
    sdkSessions.clearRateLimited(session.id, turn.id);
  }
</script>

<div class="ghost-turn">
  <div class="ghost-chip" title={label}>
    <SendTimingIcon timing={iconTiming} />
    <span class="ghost-chip-label">{label}{countdown ? ` · ${countdown}` : ""}</span>
  </div>
  {#if message.sentBy}
    <div class="ghost-sender" title="Not typed by you: sent with `ow send`">
      {message.sentBy.sessionId
        ? `From agent · ${message.sentBy.sessionName ?? message.sentBy.sessionId.slice(0, 8)}`
        : "Sent via ow CLI"}
    </div>
  {/if}

  <div class="ghost-body">
    {#if images && images.length > 0}
      <div class="ghost-images">
        {#each images as img}
          <!-- svelte-ignore a11y_click_events_have_key_events -->
          <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
          <img
            src={createImagePreviewUrl(img)}
            alt="Attached"
            class="ghost-image"
            onclick={() => openImage(createImagePreviewUrl(img), "Attached")}
          />
        {/each}
      </div>
    {/if}
    {#if message.content}
      <pre class="ghost-content">{message.content}</pre>
    {/if}
  </div>

  <div class="ghost-actions">
    <button
      class="ghost-btn primary"
      onclick={handleSendNow}
      disabled={busy || waitingOnRun || compactMidTurn || (isValidation && (session.status === "querying" || session.status === "initializing"))}
      title={isValidation
        ? waitingOnRun
          ? "Waiting for the current validation run to finish"
          : session.status === "querying" || session.status === "initializing"
            ? "Waiting for the agent to finish its turn"
          : "Start this validation run now"
        : compactMidTurn
          ? "Waiting for the agent to finish its turn"
          : "Send this turn now"}
    >
      {isValidation ? "Run now" : "Send now"}
    </button>
    {#if editable}
      <button
        class="ghost-btn"
        onclick={() => onEdit?.(turn)}
        disabled={busy}
        title="Move this message back into the prompt input to edit it, then send or re-schedule it"
      >
        Edit
      </button>
    {/if}
    <button class="ghost-btn" onclick={handleCancel} disabled={busy} title={isValidation ? "Cancel this queued validation" : "Cancel this deferred send"}>
      Cancel
    </button>
  </div>
</div>

<style>
  .ghost-turn {
    position: relative;
    padding: 0.75rem 1rem;
    border: 1px dashed color-mix(in srgb, var(--color-accent) 45%, transparent);
    border-radius: 8px;
    background: color-mix(in srgb, var(--color-accent) 6%, transparent);
    opacity: 0.85;
    animation: ghostIn 0.2s ease-out;
  }

  @keyframes ghostIn {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
    to {
      opacity: 0.85;
      transform: translateY(0);
    }
  }

  .ghost-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    margin-bottom: 0.5rem;
    padding: 0.125rem 0.5rem 0.125rem 0.375rem;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--color-accent) 15%, transparent);
    color: var(--color-accent);
    font-size: 0.7rem;
    font-weight: 600;
    line-height: 1.4;
  }

  .ghost-chip-label {
    white-space: nowrap;
  }

  .ghost-sender {
    font-size: 0.65rem;
    font-weight: 600;
    color: var(--color-text-secondary);
    margin-bottom: 0.25rem;
  }

  .ghost-body {
    max-height: 16rem;
    overflow-y: auto;
    overflow-x: hidden;
  }

  .ghost-content {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 0.9rem;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  .ghost-images {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.5rem;
  }

  .ghost-image {
    max-width: 220px;
    max-height: 160px;
    border-radius: 4px;
    cursor: zoom-in;
  }

  .ghost-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 0.625rem;
  }

  .ghost-btn {
    display: inline-flex;
    align-items: center;
    padding: 0.3rem 0.7rem;
    font-size: 0.8125rem;
    font-weight: 500;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background 0.15s, border-color 0.15s;
  }

  .ghost-btn:hover:not(:disabled) {
    background: var(--color-border);
  }

  .ghost-btn.primary {
    border-color: color-mix(in srgb, var(--color-accent) 50%, transparent);
    background: color-mix(in srgb, var(--color-accent) 18%, transparent);
  }

  .ghost-btn.primary:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-accent) 28%, transparent);
  }

  .ghost-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style>
