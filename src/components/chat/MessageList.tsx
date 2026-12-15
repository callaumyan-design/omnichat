import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import type { Message } from '@/lib/types';
import { cn } from '@/lib/utils';
import { MessageItem } from './MessageItem';

export function MessageList({ messages, streamingId, conversationId }: { messages: Message[]; streamingId?: string; conversationId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const toBottom = useCallback((smooth = false) => {
    const el = ref.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  // Jump to the end when switching conversations.
  useLayoutEffect(() => {
    stick.current = true;
    toBottom();
  }, [conversationId, toBottom]);

  // Follow new content only while the user is at the bottom.
  useLayoutEffect(() => {
    if (stick.current) toBottom();
  }, [messages, toBottom]);

  // Where the reader is: the message at the top of the view and how far into it. Lets a fold, an unfold or the
  // keyboard change the size of the view without losing their place.
  const anchor = useRef<{ i: number; offset: number } | null>(null);
  const resizedAt = useRef(0);
  const lastSize = useRef({ w: 0, h: 0 });

  const remember = () => {
    const el = ref.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    const top = el.scrollTop;
    const items = inner.children;
    for (let i = 0; i < items.length; i++) {
      const it = items[i] as HTMLElement;
      if (it.offsetTop + it.offsetHeight > top) {
        anchor.current = { i, offset: top - it.offsetTop };
        return;
      }
    }
    anchor.current = null;
  };

  // Content can grow after render (images, KaTeX, diagrams), and the view itself changes size when the phone
  // folds or unfolds, rotates, or opens the keyboard.
  useEffect(() => {
    const el = ref.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    lastSize.current = { w: el.clientWidth, h: el.clientHeight };
    const ro = new ResizeObserver(() => {
      const size = { w: el.clientWidth, h: el.clientHeight };
      const viewChanged = size.w !== lastSize.current.w || size.h !== lastSize.current.h;
      lastSize.current = size;
      if (viewChanged) resizedAt.current = Date.now();
      if (stick.current) toBottom();
      else if (viewChanged && anchor.current) {
        const it = inner.children[anchor.current.i] as HTMLElement | undefined;
        if (it) el.scrollTop = it.offsetTop + anchor.current.offset;
      }
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [toBottom]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    // Scrolls caused by a resize aren't the reader's: keep following (or keep their place) as before.
    if (Date.now() - resizedAt.current > 300) {
      stick.current = dist < 80;
      remember();
    }
    setShowJump(dist > 400);
  };

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={ref} onScroll={onScroll} className="relative h-full overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-3xl space-y-6 px-4 pt-4 pb-8 sm:px-6">
          {messages.map((m, i) => (
            // Off-screen older messages skip layout/paint, keeping long chats fast.
            <div key={m.id} style={i < messages.length - 6 ? { contentVisibility: 'auto', containIntrinsicSize: 'auto 240px' } : undefined}>
              <MessageItem m={m} streaming={m.id === streamingId} isLast={i === messages.length - 1} />
            </div>
          ))}
        </div>
      </div>
      <button
        type="button"
        aria-label="Scroll to bottom"
        onClick={() => {
          stick.current = true;
          toBottom(true);
        }}
        className={cn(
          'absolute bottom-3 left-1/2 flex size-9 -translate-x-1/2 items-center justify-center rounded-full border border-line bg-elevated text-fg-muted shadow-pop transition-all hover:text-fg',
          showJump ? 'opacity-100' : 'pointer-events-none translate-y-2 opacity-0',
        )}
      >
        <ArrowDown className="size-4" />
      </button>
    </div>
  );
}
