import type { Notifier, StatusHandle } from './types.js';

export type NotifierRecord =
  | { kind: 'createAgentTopic'; agentId: string; topicId: number }
  | { kind: 'postRunStatus'; topicId: number | null; text: string; messageId: number }
  | { kind: 'editRunStatus'; handle: StatusHandle; text: string }
  | { kind: 'postReport'; topicId: number | null; text: string }
  | { kind: 'pingGeneral'; text: string };

// Test double: records every call for assertions.
export class RecordingNotifier implements Notifier {
  readonly records: NotifierRecord[] = [];
  private nextTopicId = 1;
  private nextMessageId = 1;

  of<K extends NotifierRecord['kind']>(kind: K): Extract<NotifierRecord, { kind: K }>[] {
    return this.records.filter((r): r is Extract<NotifierRecord, { kind: K }> => r.kind === kind);
  }

  createAgentTopic(agentId: string): Promise<number> {
    const topicId = this.nextTopicId++;
    this.records.push({ kind: 'createAgentTopic', agentId, topicId });
    return Promise.resolve(topicId);
  }

  postRunStatus(topicId: number | null, text: string): Promise<StatusHandle> {
    const messageId = this.nextMessageId++;
    this.records.push({ kind: 'postRunStatus', topicId, text, messageId });
    return Promise.resolve({ topicId, messageId });
  }

  editRunStatus(handle: StatusHandle, text: string): Promise<void> {
    this.records.push({ kind: 'editRunStatus', handle, text });
    return Promise.resolve();
  }

  postReport(topicId: number | null, text: string): Promise<void> {
    this.records.push({ kind: 'postReport', topicId, text });
    return Promise.resolve();
  }

  pingGeneral(text: string): Promise<void> {
    this.records.push({ kind: 'pingGeneral', text });
    return Promise.resolve();
  }
}
