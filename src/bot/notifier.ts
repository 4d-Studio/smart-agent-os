import type { Notifier, StatusHandle } from '../notify/types.js';
import { formatDuration } from '../reports/format.js';
import { mdToTelegramHtml } from './format.js';

// SPEC §12 — the grammY-backed Notifier. Telegram delivery is best-effort by
// design: a Telegram outage must never break Record (the DB rows are the
// source of truth), so every API call is caught and logged, never thrown.
//
// Live status (SPEC §9 Arm): "▶ running…" messages are edited in place with
// elapsed time while the run is live. Live COST is not available mid-run in
// M1 — the headless CLI only reports cost in its final result line — so the
// ticker shows elapsed time only.

const TELEGRAM_MESSAGE_LIMIT = 4096;

// Structurally compatible with grammY's bot.api.
export interface TelegramApi {
  sendMessage(
    chatId: number,
    text: string,
    other?: { message_thread_id?: number; parse_mode?: 'HTML' },
  ): Promise<{ message_id: number }>;
  editMessageText(chatId: number, messageId: number, text: string): Promise<unknown>;
  createForumTopic(chatId: number, name: string): Promise<{ message_thread_id: number }>;
}

export function chunkMessage(text: string, limit = TELEGRAM_MESSAGE_LIMIT): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    // prefer breaking on a newline inside the window
    const window = rest.slice(0, limit);
    const cut = window.lastIndexOf('\n') > limit / 2 ? window.lastIndexOf('\n') : limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}

interface LiveStatus {
  handle: StatusHandle;
  baseText: string;
  startedAtMs: number;
}

export class TelegramNotifier implements Notifier {
  private readonly live = new Map<number, LiveStatus>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly api: TelegramApi,
    private readonly getGroupId: () => Promise<number | null>,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async createAgentTopic(agentId: string): Promise<number> {
    const groupId = await this.getGroupId();
    // Deploy genuinely needs a topic id — this is the one call that throws.
    if (groupId === null) {
      throw new Error('no Telegram forum group adopted yet — message the bot in one first');
    }
    const topic = await this.api.createForumTopic(groupId, agentId);
    return topic.message_thread_id;
  }

  async postRunStatus(topicId: number | null, text: string): Promise<StatusHandle> {
    const groupId = await this.getGroupId();
    if (groupId === null) {
      console.warn(`[telegram] no group adopted; dropping status: ${text}`);
      return { topicId, messageId: 0 };
    }
    try {
      const msg = await this.api.sendMessage(groupId, text, {
        ...(topicId !== null && { message_thread_id: topicId }),
      });
      const handle = { topicId, messageId: msg.message_id };
      this.live.set(msg.message_id, { handle, baseText: text, startedAtMs: this.now() });
      return handle;
    } catch (err) {
      console.error('[telegram] postRunStatus failed:', err);
      return { topicId, messageId: 0 };
    }
  }

  async editRunStatus(handle: StatusHandle, text: string): Promise<void> {
    this.live.delete(handle.messageId); // final edit — stop the ticker for it
    if (handle.messageId === 0) return; // status was never posted
    const groupId = await this.getGroupId();
    if (groupId === null) return;
    try {
      await this.api.editMessageText(groupId, handle.messageId, text);
    } catch (err) {
      console.error('[telegram] editRunStatus failed:', err);
    }
  }

  async postReport(topicId: number | null, text: string): Promise<void> {
    const groupId = await this.getGroupId();
    if (groupId === null) {
      console.warn(`[telegram] no group adopted; dropping report:\n${text}`);
      return;
    }
    try {
      for (const chunk of chunkMessage(text)) {
        const thread = topicId !== null ? { message_thread_id: topicId } : {};
        try {
          await this.api.sendMessage(groupId, mdToTelegramHtml(chunk), {
            ...thread,
            parse_mode: 'HTML',
          });
        } catch {
          // bad entities — plain text always delivers
          await this.api.sendMessage(groupId, chunk, thread);
        }
      }
    } catch (err) {
      console.error('[telegram] postReport failed:', err);
    }
  }

  async pingGeneral(text: string): Promise<void> {
    const groupId = await this.getGroupId();
    if (groupId === null) {
      console.warn(`[telegram] no group adopted; dropping ping: ${text}`);
      return;
    }
    try {
      // #General is the forum's General topic: messages with no thread id.
      await this.api.sendMessage(groupId, text);
    } catch (err) {
      console.error('[telegram] pingGeneral failed:', err);
    }
  }

  // One ticker pass: append elapsed time to every live status message.
  async tickLiveStatuses(): Promise<void> {
    const groupId = await this.getGroupId();
    if (groupId === null) return;
    for (const status of this.live.values()) {
      const elapsed = formatDuration(this.now() - status.startedAtMs);
      try {
        await this.api.editMessageText(
          groupId,
          status.handle.messageId,
          `${status.baseText} (${elapsed} elapsed)`,
        );
      } catch (err) {
        console.error('[telegram] live status tick failed:', err);
      }
    }
  }

  startTicker(intervalMs = 30_000): void {
    this.timer = setInterval(() => {
      void this.tickLiveStatuses();
    }, intervalMs);
    this.timer.unref();
  }

  stopTicker(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
