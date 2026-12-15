// Turns one model's stream of deltas into a message version, with timing. Shared by the browser (replies it streams
// itself, and live updates of replies the server generates) and the server (background generation).
import { mergeSources } from './search';
import { streamChat } from './core';
import { hasTools, streamChatWithTools, type ToolKit } from './tool-loop';
import type { ChatRequest, Delta } from './transport';
import type { GeneratedMedia, GenProgress, MessageVersion, Provider, Source, ToolStep } from '../types';

/** Accumulates deltas; `snapshot()` is the version as it stands. */
export function replyAccumulator(head: Pick<MessageVersion, 'model' | 'providerId' | 'providerName'>) {
  const started = performance.now();
  let content = '';
  let reasoning = '';
  let firstAt = 0;
  let reasoningStart = 0;
  let reasoningEnd = 0;
  const sources: Source[] = [];
  const media: GeneratedMedia[] = [];
  const tools: ToolStep[] = [];
  let searching: string | undefined;
  let progress: GenProgress | undefined;
  let final: Partial<MessageVersion> | null = null;

  const snapshot = (): MessageVersion => ({
    ...head,
    content,
    reasoning: reasoning || undefined,
    sources: sources.length ? [...sources] : undefined,
    media: media.length ? [...media] : undefined,
    tools: tools.length ? tools.map((x) => ({ ...x })) : undefined,
    status: 'streaming',
    searching,
    progress,
    ...final,
  });

  return {
    apply(d: Delta) {
      const now = performance.now();
      if (d.sources) mergeSources(sources, d.sources);
      if (d.searching) searching = d.searching;
      if (d.progress) progress = d.progress;
      if (d.media) media.push(...d.media);
      if (d.tool) {
        const i = tools.findIndex((x) => x.id === d.tool!.id);
        if (i >= 0) tools[i] = { ...tools[i], ...d.tool };
        else tools.push({ ...d.tool, pos: content.length });
      }
      if (!firstAt && (d.content || d.reasoning)) firstAt = now;
      if (d.reasoning) {
        if (!reasoningStart) reasoningStart = now;
        reasoning += d.reasoning;
      }
      if (d.content) {
        if (reasoningStart && !reasoningEnd) reasoningEnd = now;
        content += d.content;
      }
    },
    snapshot,
    /** Ends the reply: `done` with a result, `aborted`, or `error`. Empty output counts as an error. */
    finish(end: Pick<MessageVersion, 'status' | 'error' | 'usage' | 'finishReason'>, emptyText: string): MessageVersion {
      const t = performance.now();
      // Steps cut off by a stop or an error end as failed rather than spinning forever.
      for (const x of tools) if (x.status === 'running') x.status = 'error';
      final = {
        ...end,
        searching: undefined,
        progress: undefined,
        durationMs: Math.round(t - started),
        firstTokenMs: firstAt ? Math.round(firstAt - started) : undefined,
        reasoningMs: reasoningStart ? Math.round((reasoningEnd || t) - reasoningStart) : undefined,
      };
      if (end.status === 'done' && !content.trim() && !reasoning.trim() && !media.length) final = { ...final, status: 'error', error: emptyText };
      return snapshot();
    },
  };
}

export interface ReplyTarget {
  provider: Provider;
  model: string;
}

export interface RunReplyOptions {
  target: ReplyTarget;
  request: Omit<ChatRequest, 'provider' | 'model' | 'onDelta' | 'signal'>;
  signal: AbortSignal;
  /** Tools the model may call, and where each runs (web search, reading pages, running code). */
  tools?: ToolKit;
  /** Error shown when the model returns nothing. */
  emptyText: string;
  onDelta?(d: Delta, v: MessageVersion): void;
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}

/** Streams one model's reply; never throws. */
export async function runReply(o: RunReplyOptions): Promise<MessageVersion> {
  const { provider, model } = o.target;
  const acc = replyAccumulator({ model, providerId: provider.id, providerName: provider.name });
  const req: ChatRequest = {
    ...o.request,
    provider,
    model,
    signal: o.signal,
    onDelta: (d) => {
      acc.apply(d);
      o.onDelta?.(d, acc.snapshot());
    },
  };
  try {
    const result = await (hasTools(o.tools) ? streamChatWithTools(req, o.tools) : streamChat(req));
    return acc.finish({ status: 'done', usage: result.usage, finishReason: result.finishReason }, o.emptyText);
  } catch (err) {
    return acc.finish(o.signal.aborted ? { status: 'aborted' } : { status: 'error', error: errorText(err) }, o.emptyText);
  }
}
