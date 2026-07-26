import type { Notifier, StatusHandle } from './types.js';

// Default notifier until the grammY bot lands in Pass B: logs everything.
export class NoopNotifier implements Notifier {
  private nextTopicId = 1;
  private nextMessageId = 1;

  createAgentTopic(agentId: string): Promise<number> {
    const topicId = this.nextTopicId++;
    console.log(`[notify] createAgentTopic ${agentId} → topic ${topicId}`);
    return Promise.resolve(topicId);
  }

  postRunStatus(topicId: number | null, text: string): Promise<StatusHandle> {
    const messageId = this.nextMessageId++;
    console.log(`[notify] topic=${topicId ?? '-'} status: ${text}`);
    return Promise.resolve({ topicId, messageId });
  }

  editRunStatus(handle: StatusHandle, text: string): Promise<void> {
    console.log(`[notify] topic=${handle.topicId ?? '-'} edit#${handle.messageId}: ${text}`);
    return Promise.resolve();
  }

  postReport(topicId: number | null, text: string): Promise<void> {
    console.log(`[notify] topic=${topicId ?? '-'} report:\n${text}`);
    return Promise.resolve();
  }

  pingGeneral(text: string): Promise<void> {
    console.log(`[notify] #General: ${text}`);
    return Promise.resolve();
  }
}
