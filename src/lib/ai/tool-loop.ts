// The tool loop, shared by the browser and the server: runs the model, carries out the tools it calls (search the
// web, read a page, run code), and feeds the results back until it answers, like Claude and ChatGPT do. Each call is
// reported as a step, so the reply shows what the model did where it did it. Where tools run is passed in.
import { streamChat } from './core';
import { ProviderError, type ChatRequest, type ChatResult, type ToolCall, type ToolDef, type ToolRound } from './transport';
import type { Source, ToolName, Usage } from '../types';

export interface WebResult {
  title: string;
  url: string;
  content: string;
}

export interface PageText {
  url: string;
  title?: string;
  text: string;
  /** Characters of text in the whole page. */
  total: number;
  /** Where `text` starts. */
  start: number;
}

export interface CodeRun {
  output: string;
  result?: string;
  error?: string;
}

/** Runs one search for the model; throws on failure (the error text is handed to the model). */
export type SearchFn = (query: string, signal: AbortSignal) => Promise<WebResult[]>;
/** Reads one web page as text. */
export type FetchPageFn = (url: string, start: number, signal: AbortSignal) => Promise<PageText>;
/** Runs a JavaScript snippet in a sandbox. */
export type RunCodeFn = (code: string, signal: AbortSignal) => Promise<CodeRun>;

/** The tools a reply may use and how each one is carried out here. A tool left out is not offered to the model. */
export interface ToolKit {
  search?: SearchFn;
  fetchPage?: FetchPageFn;
  runCode?: RunCodeFn;
}

export function hasTools(kit: ToolKit | undefined): kit is ToolKit {
  return !!kit && !!(kit.search || kit.fetchPage || kit.runCode);
}

const WEB_SEARCH: ToolDef = {
  name: 'web_search',
  description:
    'Search the web. Use it for recent events, facts you are unsure about, prices, documentation, or anything after your ' +
    'training cutoff. Search in the language most likely to find good sources; call it again with a refined query if the ' +
    'results are not enough, and use fetch_url (when available) to read a promising result in full. Cite the sources you ' +
    'use as markdown links.',
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'The search query' } },
    required: ['query'],
  },
};

const FETCH_URL: ToolDef = {
  name: 'fetch_url',
  description:
    'Read a web page and get its text (links kept as markdown). Use it when the user gives a URL, or to read a search ' +
    'result in full instead of relying on its snippet. Long pages come in parts: call again with `start` set to the ' +
    'offset the previous part ended at. Only public http(s) pages; logins, PDFs and images are not supported.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Full http(s) URL of the page' },
      start: { type: 'integer', description: 'Character offset to continue from (default 0)' },
    },
    required: ['url'],
  },
};

const RUN_JAVASCRIPT: ToolDef = {
  name: 'run_javascript',
  description:
    'Run JavaScript (ES2023) in an isolated sandbox and get what it printed and the value of its last expression. Use ' +
    'it for arithmetic, statistics, unit and date conversions, parsing or transforming text and data, and checking ' +
    'logic, instead of computing in your head. Print results with console.log. There is no network, file system, DOM, ' +
    'timers or modules; for async code end with an async IIFE. Runs are limited to 8 seconds and 64 MB, and nothing is ' +
    'kept between runs.',
  parameters: {
    type: 'object',
    properties: { code: { type: 'string', description: 'The JavaScript source to run' } },
    required: ['code'],
  },
};

const TOOL_DEFS: Record<ToolName, ToolDef> = { web_search: WEB_SEARCH, fetch_url: FETCH_URL, run_javascript: RUN_JAVASCRIPT };

function toolDefs(kit: ToolKit): ToolDef[] {
  return [kit.search && TOOL_DEFS.web_search, kit.fetchPage && TOOL_DEFS.fetch_url, kit.runCode && TOOL_DEFS.run_javascript].filter(
    (x): x is ToolDef => !!x,
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** What a step shows when opened; kept short because it is saved with the message and synced. */
const STEP_OUTPUT_CHARS = 1500;

interface Outcome {
  /** What goes back to the model. */
  content: string;
  /** What the step shows. */
  output: string;
  ok: boolean;
}

async function carryOut(call: ToolCall, req: ChatRequest, kit: ToolKit): Promise<Outcome> {
  const fail = (message: string): Outcome => ({ content: `Error: ${message}`, output: message, ok: false });
  try {
    switch (call.name) {
      case 'web_search': {
        const query = String(call.args.query ?? '').trim();
        if (!kit.search) return fail('web search is not available.');
        if (!query) return fail('the query is empty.');
        const results = await kit.search(query, req.signal);
        if (!results.length) return { content: `No results for "${query}".`, output: '', ok: true };
        req.onDelta({ sources: results.map((r): Source => ({ url: r.url, title: r.title || undefined })) });
        const today = new Date().toISOString().slice(0, 10);
        return {
          content:
            `Search results for "${query}" (today is ${today}):\n\n` +
            results.map((r, i) => `[${i + 1}] ${r.title}\nURL: ${r.url}\n${r.content}`).join('\n\n'),
          output: results.map((r) => `${r.title || r.url}\n${r.url}`).join('\n\n'),
          ok: true,
        };
      }
      case 'fetch_url': {
        const url = String(call.args.url ?? '').trim();
        if (!kit.fetchPage) return fail('reading web pages is not available.');
        if (!/^https?:\/\//i.test(url)) return fail('give a full http(s) URL.');
        const start = Math.max(0, Math.floor(Number(call.args.start) || 0));
        const page = await kit.fetchPage(url, start, req.signal);
        req.onDelta({ sources: [{ url: page.url, title: page.title }] });
        const end = page.start + page.text.length;
        const more = end < page.total ? `\n\n[Showing characters ${page.start}-${end} of ${page.total}. Call fetch_url again with start=${end} to read on.]` : '';
        return {
          content: `${page.title ? `Title: ${page.title}\n` : ''}URL: ${page.url}\n\n${page.text || '(The page has no readable text.)'}${more}`,
          output: `${page.title ? `${page.title}\n` : ''}${clip(page.text, STEP_OUTPUT_CHARS)}`,
          ok: true,
        };
      }
      case 'run_javascript': {
        const code = String(call.args.code ?? '');
        if (!kit.runCode) return fail('running code is not available.');
        if (!code.trim()) return fail('the code is empty.');
        const r = await kit.runCode(code, req.signal);
        const parts = [r.output && `Output:\n${r.output}`, r.result !== undefined && `Result: ${r.result}`, r.error && `Error: ${r.error}`].filter(
          Boolean,
        ) as string[];
        const text = parts.join('\n\n') || 'The code ran and printed nothing.';
        return { content: text, output: clip(text, STEP_OUTPUT_CHARS), ok: !r.error };
      }
      default:
        return fail(`unknown tool "${call.name}".`);
    }
  } catch (err) {
    if (req.signal.aborted) throw err;
    return fail(`${call.name === 'web_search' ? 'the search' : call.name === 'fetch_url' ? 'reading the page' : 'the run'} failed (${(err as Error).message}).`);
  }
}

/** The step's one-line summary of a call. */
function stepInput(call: ToolCall): string {
  if (call.name === 'web_search') return String(call.args.query ?? '');
  if (call.name === 'fetch_url') return String(call.args.url ?? '');
  if (call.name === 'run_javascript') return clip(String(call.args.code ?? ''), 4000);
  return clip(JSON.stringify(call.args), 400);
}

function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return { input: sum(a.input, b.input), output: sum(a.output, b.output), reasoning: sum(a.reasoning, b.reasoning), cached: sum(a.cached, b.cached) };
}

/** Rounds of tool calls before the model is asked to answer with what it has. */
const MAX_ROUNDS = 8;

/** streamChat with tools. If the model or gateway rejects tools, the request is retried once without them. */
export async function streamChatWithTools(req: ChatRequest, kit: ToolKit): Promise<ChatResult> {
  const tools = toolDefs(kit);
  if (!tools.length) return streamChat(req);
  const rounds: ToolRound[] = [];
  let usage: Usage | undefined;
  let stepNo = 0;
  for (let i = 0; ; i++) {
    let r: ChatResult;
    let wrote = false;
    const onDelta: ChatRequest['onDelta'] = (d) => {
      if (d.content) wrote = true;
      req.onDelta(d);
    };
    try {
      r = await streamChat({ ...req, onDelta, tools, toolChoice: i >= MAX_ROUNDS ? 'none' : 'auto', toolRounds: rounds });
    } catch (err) {
      const status = (err as ProviderError).status;
      if (i > 0 || req.signal.aborted || !(err instanceof ProviderError) || !status || status >= 500 || !/tool|function/i.test(err.message)) throw err;
      return streamChat(req);
    }
    usage = addUsage(usage, r.usage);
    if (!r.toolCalls?.length || i >= MAX_ROUNDS) return { ...r, usage, toolCalls: undefined, assistant: undefined };
    // Keep text written before the calls apart from what comes after.
    if (wrote) req.onDelta({ content: '\n\n' });
    // Independent calls of one round run side by side, as the providers intend.
    const results = await Promise.all(
      r.toolCalls.map(async (call) => {
        const id = `${call.id || 'call'}-${++stepNo}`;
        const input = stepInput(call);
        const started = Date.now();
        req.onDelta({ tool: { id, name: call.name, input, status: 'running' } });
        const out = await carryOut(call, req, kit);
        req.onDelta({ tool: { id, name: call.name, input, status: out.ok ? 'done' : 'error', output: out.output, ms: Date.now() - started } });
        return { id: call.id, name: call.name, content: out.content };
      }),
    );
    rounds.push({ assistant: r.assistant, calls: r.toolCalls, results });
  }
}
