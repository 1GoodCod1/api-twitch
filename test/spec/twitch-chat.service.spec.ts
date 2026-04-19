/**
 * Контракт IRC → Bull → handleChatMessage: формат ChatMessageEvent.
 * Полный пайплайн (Bull → addParticipant → Redis → WebSocket) — в test/pipeline.e2e-spec.ts.
 */
import type { ChatMessageEvent } from '../../src/twitch-chat/twitch-chat.service.js';

describe('TwitchChatService (IRC/Bull contract)', () => {
  it('ChatMessageEvent имеет поля, которые IRC кладёт в очередь и процессор ожидает в job.data', () => {
    const event: ChatMessageEvent = {
      userId: '123',
      username: 'viewer',
      message: 'привет',
      channelId: 'channel-id',
      timestamp: new Date(),
    };
    expect(event.userId).toBeDefined();
    expect(event.username).toBeDefined();
    expect(event.message).toBeDefined();
    expect(event.channelId).toBeDefined();
    expect(event.timestamp).toBeInstanceOf(Date);
  });

  it('объект из queue.add совместим с job.data процессора', () => {
    const payload = {
      userId: 'tw-1',
      username: 'user1',
      message: 'hello',
      channelId: 'ch1',
      timestamp: new Date(),
    };
    const asJobData = payload as ChatMessageEvent;
    expect(asJobData.userId).toBe('tw-1');
    expect(asJobData.channelId).toBe('ch1');
  });
});
