// Web search as a tool: lets any model that supports function calling search the web through the server.
import { create } from 'zustand';
import { api } from '../api';
import { searchMode } from './search';
import { isMediaModel } from './media';
import type { FetchPageFn, PageText, RunCodeFn, SearchFn, WebResult } from './tool-loop';
import type { Provider } from '../types';

export interface WebSearchStatus {
  kind: string | null;
  url?: string;
  hasKey?: boolean;
  keyHint?: string;
  /** DeepSeek search without its own key: the name of the DeepSeek provider whose key it uses. */
  keyFrom?: string;
  /** Whether searches can run as configured. */
  ready?: boolean;
}

/** The account's search service (configured in Settings; the key stays on the server). */
export const useWebSearch = create<WebSearchStatus & { loaded: boolean }>(() => ({ kind: null, loaded: false }));

let loading: Promise<void> | null = null;
export function loadWebSearch(force = false): Promise<void> {
  if (!loading || force) {
    loading = api<WebSearchStatus>('/api/websearch/config').then(
      (s) => useWebSearch.setState({ ...s, loaded: true }),
      () => {
        loading = null;
      },
    );
  }
  return loading;
}

export function webSearchReady(s: WebSearchStatus = useWebSearch.getState()): boolean {
  return !!s.kind && !!s.ready;
}

/** How web search could run for a model: the provider's own search, the search tool, or not at all. */
export function effectiveSearchMode(p: Provider, model: string): ReturnType<typeof searchMode> | 'tool' {
  if (isMediaModel(p, model)) return null;
  return searchMode(p, model) ?? (webSearchReady() ? 'tool' : null);
}

/** Built-in searches where the model itself decides whether to search, so leaving them on costs nothing extra. */
const MODEL_DECIDES = new Set(['anthropic', 'gemini', 'openai-responses', 'qwen', 'openai-search-model', 'builtin']);

/** Web search is on unless the chat turned it off (like ChatGPT and Claude, the model decides when to search). */
export function searchOn(params: { webSearch?: boolean } | undefined): boolean {
  return params?.webSearch !== false;
}

/**
 * How web search runs for this reply. By default the model decides: through the provider's own search where the
 * model chooses when to use it, otherwise through the search tool. Built-in searches that run on every message
 * (OpenRouter, Zhipu, Baidu, Hunyuan) are used only when the chat turned search on explicitly.
 */
export function searchPlan(p: Provider, model: string, params: { webSearch?: boolean } | undefined): 'native' | 'tool' | null {
  if (isMediaModel(p, model) || !searchOn(params)) return null;
  const mode = searchMode(p, model);
  if (mode && (params?.webSearch === true || MODEL_DECIDES.has(mode))) return 'native';
  return webSearchReady() ? 'tool' : null;
}

/** The parameters sent to the provider: webSearch says whether to turn on the provider's own search. */
export function requestParams<T extends { webSearch?: boolean }>(p: Provider, model: string, params: T | undefined): T {
  const native = searchPlan(p, model, params) === 'native';
  return { ...(params as T), webSearch: native || undefined };
}

/** Searches through the account's search service on the server (for the web search tool). */
export const searchViaServer: SearchFn = async (query, signal) =>
  (await api<{ results: WebResult[] }>('/api/websearch', { body: { query }, signal })).results;

/** Reads a web page through the server (browsers can't read other sites). */
export const fetchViaServer: FetchPageFn = (url, start, signal) => api<PageText>('/api/tools/fetch', { body: { url, start }, signal });

/** Runs model-written code in a sandbox in this page (the engine loads on first use). */
export const runCodeHere: RunCodeFn = async (code, signal) => (await import('./sandbox')).runJavaScript(code, signal);

/**
 * Whether a model gets the reading and coding tools. Image and video models don't, and neither does Gemini while
 * its own Google Search is on: Gemini rejects function tools next to it.
 */
export function usesTools(p: Provider, model: string, params: { tools?: boolean; webSearch?: boolean } | undefined): boolean {
  if (params?.tools === false || isMediaModel(p, model)) return false;
  // Gemini can't combine its own search with function tools.
  if (searchPlan(p, model, params) === 'native' && searchMode(p, model) === 'gemini') return false;
  // Perplexity answers from its own search and has no function calling.
  if (searchMode(p, model) === 'builtin') return false;
  return true;
}
