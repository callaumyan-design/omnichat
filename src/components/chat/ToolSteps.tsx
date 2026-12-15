// The tools a reply used, shown where they happened (like Claude's and ChatGPT's tool steps): a compact line per
// call that opens to show what went in and what came back.
import { useState } from 'react';
import { AlertTriangle, Check, ChevronDown, Code2, FileText, Globe, Loader2, Wrench } from 'lucide-react';
import type { ToolStep } from '@/lib/types';
import { cn, formatDuration } from '@/lib/utils';
import { useT } from '@/i18n';
import { Markdown } from './LazyMarkdown';

function host(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function Icon({ name, className }: { name: string; className?: string }) {
  const C = name === 'web_search' ? Globe : name === 'fetch_url' ? FileText : name === 'run_javascript' ? Code2 : Wrench;
  return <C className={className} />;
}

function useLabel() {
  const t = useT();
  return (s: ToolStep) => {
    const running = s.status === 'running';
    switch (s.name) {
      case 'web_search':
        return t(running ? 'tools.step.searching' : 'tools.step.searched', { query: s.input });
      case 'fetch_url':
        return t(running ? 'tools.step.reading' : 'tools.step.read', { site: host(s.input) });
      case 'run_javascript':
        return t(running ? 'tools.step.running' : 'tools.step.ran');
      default:
        return t('tools.step.other', { name: s.name });
    }
  };
}

function Detail({ step }: { step: ToolStep }) {
  const t = useT();
  if (step.name === 'run_javascript') {
    return (
      <div className="space-y-2">
        <Markdown content={`\`\`\`javascript\n${step.input}\n\`\`\``} />
        {step.output && (
          <pre className="max-h-64 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-fg-muted">
            {step.output}
          </pre>
        )}
      </div>
    );
  }
  if (step.name === 'web_search' && step.output) {
    // Output is "title\nurl" pairs separated by blank lines.
    const results = step.output.split('\n\n').map((b) => {
      const [title, url] = b.split('\n');
      return { title, url: url ?? title };
    });
    return (
      <ul className="space-y-1">
        {results.map((r, i) => (
          <li key={i} className="min-w-0">
            <a href={r.url} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-baseline gap-2 text-[12.5px] hover:underline">
              <span className="truncate text-fg">{r.title}</span>
              <span className="shrink-0 text-fg-subtle">{host(r.url)}</span>
            </a>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div className="space-y-1.5 text-[12.5px]">
      {step.name === 'fetch_url' && (
        <a href={step.input} target="_blank" rel="noopener noreferrer" className="block truncate text-accent hover:underline">
          {step.input}
        </a>
      )}
      {step.output ? (
        <pre className="max-h-64 overflow-auto rounded-lg bg-muted px-3 py-2 font-sans text-[12px] leading-relaxed whitespace-pre-wrap text-fg-muted">
          {step.output}
        </pre>
      ) : (
        <div className="text-fg-subtle">{t('tools.step.noOutput')}</div>
      )}
    </div>
  );
}

function Step({ step }: { step: ToolStep }) {
  const label = useLabel();
  const [open, setOpen] = useState(false);
  const running = step.status === 'running';
  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        disabled={running}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-fg-muted transition-colors hover:bg-muted hover:text-fg disabled:cursor-default"
      >
        <Icon name={step.name} className={cn('size-4 shrink-0', running && 'animate-pulse text-accent')} />
        <span className="min-w-0 flex-1 truncate">{label(step)}</span>
        {running ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-fg-subtle" />
        ) : step.status === 'error' ? (
          <AlertTriangle className="size-3.5 shrink-0 text-warning" />
        ) : (
          <Check className="size-3.5 shrink-0 text-success" />
        )}
        {!running && step.ms !== undefined && <span className="shrink-0 text-[11px] tabular-nums text-fg-subtle">{formatDuration(step.ms)}</span>}
        {!running && <ChevronDown className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-180')} />}
      </button>
      {open && !running && (
        <div className="mt-1 mb-1 ml-[1.375rem] border-l-2 border-line pl-3">
          <Detail step={step} />
        </div>
      )}
    </div>
  );
}

/** One group of tool calls made between two stretches of text. */
export function ToolSteps({ steps }: { steps: ToolStep[] }) {
  return (
    <div className="my-2 -ml-2 rounded-xl" data-tool-steps="">
      {steps.map((s) => (
        <Step key={s.id} step={s} />
      ))}
    </div>
  );
}

/** Splits a reply into stretches of text and the groups of tool calls between them. */
export function splitByTools(content: string, steps: ToolStep[] | undefined): ({ kind: 'text'; text: string } | { kind: 'tools'; steps: ToolStep[] })[] {
  if (!steps?.length) return [{ kind: 'text', text: content }];
  const out: ({ kind: 'text'; text: string } | { kind: 'tools'; steps: ToolStep[] })[] = [];
  const sorted = [...steps].sort((a, b) => a.pos - b.pos);
  let at = 0;
  for (const s of sorted) {
    const pos = Math.min(Math.max(s.pos, at), content.length);
    if (pos > at) out.push({ kind: 'text', text: content.slice(at, pos) });
    at = pos;
    const last = out[out.length - 1];
    if (last?.kind === 'tools') last.steps.push(s);
    else out.push({ kind: 'tools', steps: [s] });
  }
  if (at < content.length) out.push({ kind: 'text', text: content.slice(at) });
  return out;
}
