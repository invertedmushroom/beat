import { MAX_CHAT_TEXT_LENGTH } from '../../../spacetimedb/src/textModeration';
import { escapeHtml } from '../workbench/inspector';
import { isQuickChatPresetId, QUICK_CHAT_PRESETS, quickChatLabel, type ChatMessage, type QuickChatPresetId } from './presets';

export { quickChatLabel, type ChatMessage, type QuickChatPresetId };

const MAX_HISTORY_MESSAGES = 50;
const MAX_AMBIENT_MESSAGES = 4;
const AMBIENT_TTL_MS = 7_000;

export type ChatSessionTransport = {
  roomId: string;
  peerId: string;
  displayName: string;
  canSendText: boolean;
  sendText?: (text: string) => void | Promise<void>;
  sendQuickChat: (presetId: QuickChatPresetId) => { ok: true } | { ok: false; error: string };
};

export type ChatFeatureOptions = {
  root: HTMLElement;
  arenaView: HTMLElement;
  canvas: HTMLCanvasElement;
  isMobileLayout: () => boolean;
  canOpenHotkey: () => boolean;
  onComposerOpenChange: (open: boolean) => void;
};

export function chatTriggerHtml(): string {
  return `<button id="chat-toggle" class="button arena-action-button chat-toggle" type="button" aria-expanded="false" aria-controls="chat-panel" hidden>Chat<span class="chat-toggle__badge" aria-hidden="true"></span></button>`;
}

export function chatOverlayHtml(): string {
  const chips = QUICK_CHAT_PRESETS.map(
    (preset) => `<button class="chat-quick-chip" type="button" data-quick-chat="${preset.id}">${escapeHtml(preset.label)}</button>`,
  ).join('');
  return `
    <div id="chat-ambient" class="chat-ambient" aria-live="polite" aria-atomic="false" hidden></div>
    <section id="chat-panel" class="chat-panel" aria-label="Room chat" hidden>
      <div class="chat-panel__header">
        <strong>Room chat</strong>
        <button id="chat-close" class="chat-panel__close" type="button" aria-label="Close chat">×</button>
      </div>
      <form id="chat-form" class="chat-form" autocomplete="off">
        <input
          id="chat-input"
          class="chat-input"
          type="text"
          maxlength="${MAX_CHAT_TEXT_LENGTH}"
          enterkeyhint="send"
          autocomplete="off"
          spellcheck="true"
          placeholder="Type message…"
          aria-label="Chat message"
        />
        <button id="chat-send" class="button button--primary chat-send" type="submit">Send</button>
      </form>
      <div id="chat-status" class="chat-status" role="status" aria-live="polite"></div>
      <div class="chat-quick-bar" role="group" aria-label="Quick chat">${chips}</div>
      <div id="chat-history" class="chat-history" role="log" aria-live="off"></div>
    </section>
  `;
}

export class ChatFeature {
  private readonly toggleButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly ambientEl: HTMLDivElement;
  private readonly panelEl: HTMLElement;
  private readonly formEl: HTMLFormElement;
  private readonly inputEl: HTMLInputElement;
  private readonly sendButton: HTMLButtonElement;
  private readonly statusEl: HTMLDivElement;
  private readonly historyEl: HTMLDivElement;
  private readonly abortController = new AbortController();
  private readonly seenIds = new Set<string>();
  private readonly messages: ChatMessage[] = [];
  private readonly ambientTimers = new Map<string, number>();
  private transport?: ChatSessionTransport;
  private openState = false;
  private pendingSend?: symbol;
  private viewportListening = false;

  constructor(private readonly options: ChatFeatureOptions) {
    this.toggleButton = requireIn<HTMLButtonElement>(options.root, '#chat-toggle');
    this.closeButton = requireIn<HTMLButtonElement>(options.root, '#chat-close');
    this.ambientEl = requireIn<HTMLDivElement>(options.root, '#chat-ambient');
    this.panelEl = requireIn<HTMLElement>(options.root, '#chat-panel');
    this.formEl = requireIn<HTMLFormElement>(options.root, '#chat-form');
    this.inputEl = requireIn<HTMLInputElement>(options.root, '#chat-input');
    this.sendButton = requireIn<HTMLButtonElement>(options.root, '#chat-send');
    this.statusEl = requireIn<HTMLDivElement>(options.root, '#chat-status');
    this.historyEl = requireIn<HTMLDivElement>(options.root, '#chat-history');
    this.bindEvents();
  }

  isOpen(): boolean {
    return this.openState;
  }

  attachRoom(transport: ChatSessionTransport): void {
    const sameRoom = this.transport?.roomId === transport.roomId;
    this.transport = transport;
    if (!sameRoom) {
      this.clearRoomState();
    }
    this.toggleButton.hidden = false;
    this.ambientEl.hidden = false;
    this.syncInputAvailability();
  }

  detachRoom(): void {
    if (this.openState) {
      this.close(false);
    }
    this.transport = undefined;
    this.clearRoomState();
    this.toggleButton.hidden = true;
    this.ambientEl.hidden = true;
    this.panelEl.hidden = true;
  }

  pushMessage(message: ChatMessage): void {
    if (!this.transport || message.roomId !== this.transport.roomId) return;
    if (this.seenIds.has(message.messageId)) return;
    this.seenIds.add(message.messageId);
    if (this.seenIds.size > 400) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }

    this.messages.push(message);
    if (this.messages.length > MAX_HISTORY_MESSAGES) {
      this.messages.shift();
      this.historyEl.firstElementChild?.remove();
    }

    const row = this.createMessageElement(message, 'chat-line');
    this.historyEl.append(row);
    this.historyEl.scrollTop = this.historyEl.scrollHeight;

    this.appendAmbientMessage(message);

    if (!this.openState && message.fromPeerId !== this.transport.peerId) {
      this.toggleButton.dataset.unread = 'true';
    }
  }

  /**
   * Append a local-only NPC / Boss narrative line into the chat log
   * without touching SpacetimeDB or spawning redundant corner toasts (since the
   * line is already shown as an in-world speech bubble over the speaker).
   */
  pushNarrativeMessage(entry: { id: string; speakerName: string; text: string; tone: 'npc' | 'boss' }): void {
    if (!this.transport) return;
    if (this.seenIds.has(entry.id)) return;
    this.seenIds.add(entry.id);
    if (this.seenIds.size > 400) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }

    const message: ChatMessage = {
      messageId: entry.id,
      roomId: this.transport.roomId,
      fromPeerId: `narrative:${entry.tone}`,
      displayName: entry.speakerName,
      text: entry.text,
      sentAtMs: Date.now(),
      kind: entry.tone,
    };
    this.messages.push(message);
    if (this.messages.length > MAX_HISTORY_MESSAGES) {
      this.messages.shift();
      this.historyEl.firstElementChild?.remove();
    }
    const row = this.createMessageElement(message, 'chat-line');
    this.historyEl.append(row);
    this.historyEl.scrollTop = this.historyEl.scrollHeight;
  }

  open(focusInput?: boolean): void {
    if (!this.transport || this.openState) return;
    this.openState = true;
    delete this.toggleButton.dataset.unread;
    this.panelEl.hidden = false;
    this.toggleButton.setAttribute('aria-expanded', 'true');
    this.options.arenaView.classList.add('is-chat-open');
    this.setStatus('');
    this.syncInputAvailability();
    this.attachVisualViewport();
    this.options.onComposerOpenChange(true);
    this.historyEl.scrollTop = this.historyEl.scrollHeight;

    const shouldFocus = focusInput ?? !this.options.isMobileLayout();
    if (shouldFocus && this.transport.canSendText) {
      this.inputEl.focus({ preventScroll: true });
    }
  }

  close(returnFocusToCanvas = true): void {
    if (!this.openState) return;
    this.openState = false;
    this.panelEl.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    this.options.arenaView.classList.remove('is-chat-open');
    this.detachVisualViewport();
    this.setStatus('');

    if (document.activeElement instanceof HTMLElement && this.panelEl.contains(document.activeElement)) {
      document.activeElement.blur();
    }
    if (this.options.isMobileLayout()) {
      window.scrollTo(0, 0);
    }
    this.options.onComposerOpenChange(false);
    if (returnFocusToCanvas && !this.options.isMobileLayout()) {
      this.options.canvas.focus({ preventScroll: true });
    }
  }

  destroy(): void {
    this.detachRoom();
    this.abortController.abort();
  }

  private bindEvents(): void {
    const { signal } = this.abortController;

    this.toggleButton.addEventListener('click', () => {
      if (this.openState) this.close();
      else this.open();
    }, { signal });

    this.closeButton.addEventListener('click', () => this.close(), { signal });

    this.formEl.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.handleSubmit();
    }, { signal });

    this.panelEl.addEventListener('click', (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('[data-quick-chat]') : null;
      if (!target) return;
      const presetId = target.dataset.quickChat;
      if (!isQuickChatPresetId(presetId)) return;
      this.handleQuickChat(presetId);
    }, { signal });

    // Capture-phase canvas tap/click closes the composer without firing a click-to-cast or tap-move.
    this.options.arenaView.addEventListener('pointerdown', (event) => {
      if (!this.openState) return;
      const target = event.target instanceof Node ? event.target : null;
      if (!target) return;
      if (this.panelEl.contains(target) || this.toggleButton.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      this.close();
    }, { capture: true, signal });

    window.addEventListener('keydown', (event) => {
      if (!this.transport) return;
      if (this.openState) {
        if (event.key === 'Escape') {
          event.preventDefault();
          this.close();
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== 'Enter' && event.code !== 'KeyT') return;
      if (!this.options.canOpenHotkey() || isInteractiveFocus(event.target)) return;
      event.preventDefault();
      this.open(true);
    }, { signal });
  }

  private async handleSubmit(): Promise<void> {
    if (!this.transport || this.pendingSend) return;
    const raw = this.inputEl.value.trim();
    if (!raw) {
      this.close();
      return;
    }
    if (!this.transport.canSendText || !this.transport.sendText) {
      this.setStatus('Free text is unavailable right now — use quick chat.');
      return;
    }
    const submission = Symbol();
    this.pendingSend = submission;
    this.sendButton.disabled = true;
    this.setStatus('');
    let failure: string | undefined;
    try {
      await this.transport.sendText(raw);
    } catch (error: unknown) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (this.pendingSend !== submission) return;
    this.pendingSend = undefined;
    this.syncInputAvailability();
    if (failure !== undefined) {
      this.setStatus(failure);
    } else if (this.inputEl.value.trim() === raw) {
      this.inputEl.value = '';
      this.close();
    }
  }

  private handleQuickChat(presetId: QuickChatPresetId): void {
    if (!this.transport) return;
    const result = this.transport.sendQuickChat(presetId);
    if (!result.ok) {
      this.setStatus(result.error);
      return;
    }
    this.close();
  }

  private appendAmbientMessage(message: ChatMessage): void {
    const row = this.createMessageElement(message, 'chat-ambient__line');
    row.dataset.messageId = message.messageId;
    this.ambientEl.append(row);
    while (this.ambientEl.children.length > MAX_AMBIENT_MESSAGES) {
      const first = this.ambientEl.firstElementChild as HTMLElement | null;
      if (!first) break;
      this.clearAmbientTimer(first.dataset.messageId);
      first.remove();
    }
    const timer = window.setTimeout(() => {
      this.ambientTimers.delete(message.messageId);
      row.remove();
    }, AMBIENT_TTL_MS);
    this.ambientTimers.set(message.messageId, timer);
  }

  private createMessageElement(message: ChatMessage, className: string): HTMLDivElement {
    const row = document.createElement('div');
    const mod = message.kind === 'quick' || message.kind === 'npc' || message.kind === 'boss'
      ? ` ${className}--${message.kind}`
      : '';
    row.className = `${className}${mod}`;
    const sender = document.createElement('strong');
    sender.textContent = `${message.displayName}: `;
    const body = document.createElement('span');
    body.textContent = message.text;
    row.append(sender, body);
    return row;
  }

  private clearRoomState(): void {
    this.pendingSend = undefined;
    this.inputEl.value = '';
    delete this.toggleButton.dataset.unread;
    this.setStatus('');
    this.messages.length = 0;
    this.seenIds.clear();
    for (const timer of this.ambientTimers.values()) {
      window.clearTimeout(timer);
    }
    this.ambientTimers.clear();
    this.historyEl.innerHTML = '';
    this.ambientEl.innerHTML = '';
  }

  private clearAmbientTimer(messageId: string | undefined): void {
    if (!messageId) return;
    const timer = this.ambientTimers.get(messageId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.ambientTimers.delete(messageId);
    }
  }

  private syncInputAvailability(): void {
    const enabled = Boolean(this.transport?.canSendText) && !this.pendingSend;
    this.inputEl.disabled = !this.transport?.canSendText;
    this.sendButton.disabled = !enabled;
    this.inputEl.placeholder = this.transport?.canSendText
      ? 'Type message…'
      : 'Free text unavailable — use quick chat';
  }

  private setStatus(text: string): void {
    this.statusEl.textContent = text;
    this.statusEl.hidden = text.length === 0;
  }

  private readonly syncVisualViewport = (): void => {
    const vv = window.visualViewport;
    if (!vv) return;
    this.panelEl.style.setProperty('--chat-vv-top', `${Math.max(0, Math.round(vv.offsetTop))}px`);
    this.panelEl.style.setProperty('--chat-vv-height', `${Math.max(160, Math.round(vv.height))}px`);
  };

  private attachVisualViewport(): void {
    const vv = window.visualViewport;
    if (!vv || this.viewportListening) return;
    this.viewportListening = true;
    this.syncVisualViewport();
    vv.addEventListener('resize', this.syncVisualViewport);
    vv.addEventListener('scroll', this.syncVisualViewport);
  }

  private detachVisualViewport(): void {
    const vv = window.visualViewport;
    if (!vv || !this.viewportListening) return;
    this.viewportListening = false;
    vv.removeEventListener('resize', this.syncVisualViewport);
    vv.removeEventListener('scroll', this.syncVisualViewport);
    this.panelEl.style.removeProperty('--chat-vv-top');
    this.panelEl.style.removeProperty('--chat-vv-height');
  }
}

function isInteractiveFocus(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.isContentEditable || target.closest('input, textarea, select, button, summary, dialog[open]'));
}

function requireIn<T extends Element>(root: HTMLElement, selector: string): T {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return node;
}
