// Runs JavaScript a model wrote, for the run_javascript tool. The code runs in QuickJS compiled to WebAssembly: a
// separate engine with no access to the page, the network, files or the host's globals, and with limits on time,
// memory and stack. Shared by the browser and the server (background generation); loaded only when first used.
import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten-core';

export interface CodeResult {
  /** What console.log and friends printed. */
  output: string;
  /** The value of the last expression (or what a returned promise resolved to), as text. */
  result?: string;
  error?: string;
  ms: number;
}

const TIME_LIMIT_MS = 8000;
const MEMORY_LIMIT = 64 * 1024 * 1024;
const MAX_OUTPUT = 20_000;

let modulePromise: Promise<QuickJSWASMModule> | null = null;
function loadQuickJS(): Promise<QuickJSWASMModule> {
  modulePromise ??= Promise.all([import('quickjs-emscripten-core'), import('@jitl/quickjs-singlefile-mjs-release-sync')]).then(
    ([core, variant]) => core.newQuickJSWASMModuleFromVariant(variant.default),
  );
  modulePromise.catch(() => {
    modulePromise = null;
  });
  return modulePromise;
}

function show(ctx: QuickJSContext, h: QuickJSHandle): string {
  const type = ctx.typeof(h);
  if (type === 'undefined') return 'undefined';
  if (type === 'function') return '[Function]';
  if (type === 'string') return ctx.getString(h);
  if (type === 'number' || type === 'boolean' || type === 'symbol') return String(ctx.dump(h));
  if (type === 'bigint') return `${String(ctx.dump(h))}n`;
  // Objects and arrays print as JSON, like a REPL would show them; values JSON can't hold fall back to String().
  const json = ctx.evalCode(
    `(v) => { try { const s = JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() + 'n' : x, 2); return s === undefined ? String(v) : s; } catch { return String(v); } }`,
  );
  if (json.error) {
    json.error.dispose();
    return String(ctx.dump(h));
  }
  const r = ctx.callFunction(json.value, ctx.undefined, h);
  json.value.dispose();
  if (r.error) {
    r.error.dispose();
    return String(ctx.dump(h));
  }
  const s = ctx.getString(r.value);
  r.value.dispose();
  return s;
}

function errorText(ctx: QuickJSContext, h: QuickJSHandle): string {
  const e = ctx.dump(h);
  h.dispose();
  if (e && typeof e === 'object') {
    const o = e as { name?: string; message?: string; stack?: string };
    return [o.name && o.message ? `${o.name}: ${o.message}` : (o.message ?? JSON.stringify(e)), o.stack?.trim()].filter(Boolean).join('\n');
  }
  return String(e);
}

const clip = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (${s.length - MAX_OUTPUT} more characters cut)` : s);

/** Runs a script and reports what it printed and returned; never throws for errors in the script itself. */
export async function runJavaScript(code: string, signal?: AbortSignal): Promise<CodeResult> {
  const started = Date.now();
  const QuickJS = await loadQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT);
  runtime.setMaxStackSize(1024 * 1024);
  const deadline = started + TIME_LIMIT_MS;
  let timedOut = false;
  runtime.setInterruptHandler(() => {
    if (Date.now() > deadline || signal?.aborted) timedOut = true;
    return timedOut;
  });
  const ctx = runtime.newContext();
  const lines: string[] = [];
  let printed = 0;
  try {
    // console.* collects text; there is no fetch, timers, DOM or require.
    const console = ctx.newObject();
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const fn = ctx.newFunction(level, (...args) => {
        const text = args.map((a) => show(ctx, a)).join(' ');
        printed += text.length;
        if (printed <= MAX_OUTPUT * 2) lines.push(level === 'log' || level === 'info' || level === 'debug' ? text : `[${level}] ${text}`);
      });
      ctx.setProp(console, level, fn);
      fn.dispose();
    }
    ctx.setProp(ctx.global, 'console', console);
    console.dispose();

    const evaluated = ctx.evalCode(code, 'main.js');
    let result: string | undefined;
    let error: string | undefined;
    if (evaluated.error) {
      error = errorText(ctx, evaluated.error);
    } else {
      let value = evaluated.value;
      // An async script (or one ending in a promise): run its jobs until it settles. Every state read hands back
      // handles of its own, so each is freed as soon as it has been looked at.
      const settle = () => {
        const st = ctx.getPromiseState(value);
        if (st.type === 'fulfilled' && st.notAPromise) return { kind: 'value' as const };
        if (st.type === 'pending') return { kind: 'pending' as const };
        if (st.type === 'fulfilled') return { kind: 'fulfilled' as const, handle: st.value };
        return { kind: 'rejected' as const, handle: st.error };
      };
      let st = settle();
      for (let i = 0; st.kind === 'pending' && i < 10_000 && !timedOut; i++) {
        const jobs = runtime.executePendingJobs();
        if (jobs.error) {
          error = errorText(ctx, jobs.error);
          break;
        }
        st = settle();
        if (st.kind === 'pending' && jobs.value === 0) break;
      }
      if (st.kind === 'fulfilled') {
        value.dispose();
        value = st.handle;
      } else if (st.kind === 'rejected') {
        error ??= errorText(ctx, st.handle);
      } else if (st.kind === 'pending') {
        error ??= 'The promise never settled (there are no timers or network access here).';
      }
      if (!error) {
        const shown = show(ctx, value);
        if (shown !== 'undefined') result = clip(shown);
      }
      value.dispose();
    }
    if (timedOut) error = signal?.aborted ? 'Stopped.' : `Timed out after ${TIME_LIMIT_MS / 1000} s.`;
    return { output: clip(lines.join('\n')), result, error, ms: Date.now() - started };
  } catch (err) {
    // Out of memory and similar failures of the engine itself.
    return { output: clip(lines.join('\n')), error: timedOut ? `Timed out after ${TIME_LIMIT_MS / 1000} s.` : (err as Error).message, ms: Date.now() - started };
  } finally {
    try {
      ctx.dispose();
      runtime.dispose();
    } catch {
      /* a context that ran out of memory can fail to free; it is dropped with the runtime */
    }
  }
}
