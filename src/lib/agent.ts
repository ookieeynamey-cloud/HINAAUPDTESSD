import type { Attachment, Depth, Message, RunEvent } from '@/lib/types';
import { getBackendUrl, readSse } from '@/lib/backend';

const URL_BASE = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/hina-agent`;
const headers = {
  Authorization: `Bearer ${import.meta.env.VITE_SUPABASE_ANON_KEY}`,
  'Content-Type': 'application/json',
};

export interface ModelInfo {
  id: string;
  name: string;
  vendor: string;
  tier: string;
  context: number | null;
  maxOutput: number | null;
  price: { input: number | null; output: number | null };
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  usable: boolean;
  lite?: boolean;
  reason?: string | null;
}

export interface ProviderStatus {
  state: 'checking' | 'connected' | 'key_rejected' | 'not_configured' | 'unreachable';
  provider?: string;
  models: ModelInfo[];
  defaultModel?: string | null;
  plan?: string | null;
  balance?: number | null;
  freeTokens?: { used: number; limit: number; remaining: number } | null;
  error?: string | null;
}

const isModel = (m: unknown): m is ModelInfo => typeof (m as ModelInfo)?.id === 'string' && typeof (m as ModelInfo)?.name === 'string';

export async function fetchProviderStatus(): Promise<ProviderStatus> {
  try {
    const res = await fetch(URL_BASE, { headers, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { state: 'unreachable', models: [] };
    const j = await res.json();
    if (typeof j?.configured !== 'boolean' || !Array.isArray(j?.models)) return { state: 'unreachable', models: [] };
    const models = (j.models as unknown[]).filter(isModel);
    const base = {
      provider: typeof j.provider === 'string' ? j.provider : undefined,
      models,
      defaultModel: typeof j.default === 'string' ? j.default : null,
      plan: typeof j.plan === 'string' ? j.plan : null,
      balance: typeof j.balance === 'number' ? j.balance : null,
      freeTokens: j.freeTokens && typeof j.freeTokens.remaining === 'number' ? j.freeTokens : null,
      error: typeof j.error === 'string' ? j.error : (j.catalogError ?? null),
    };
    if (!j.configured) return { ...base, state: 'not_configured' };
    if (!j.verified) return { ...base, state: 'key_rejected' };
    return { ...base, state: models.length ? 'connected' : 'unreachable' };
  } catch {
    return { state: 'unreachable', models: [] };
  }
}

/** The saved choice if the live catalog still offers it, otherwise the provider's recommended model. */
export function chooseModel(p: ProviderStatus, saved: string): string {
  if (p.models.some((m) => m.id === saved)) return saved;
  return p.defaultModel ?? p.models[0]?.id ?? saved;
}

/** The model HINA uses when she has to look at images: the chosen one if it can see, otherwise the strongest seeing model. */
export function pickVisionModel(p: ProviderStatus, model: string): string | null {
  if (p.state !== 'connected') return null;
  const seeing = p.models.filter((m) => m.usable && m.vision);
  return (seeing.find((m) => m.id === (model || p.defaultModel) && !m.lite) ?? seeing.find((m) => m.id === 'openai/gpt-6.2-sol') ?? seeing.find((m) => !m.lite) ?? seeing[0])?.id ?? null;
}

interface Handlers {
  onDelta: (text: string) => void;
  onThink?: (text: string) => void;
  onEvent: (e: RunEvent) => void;
  onModel?: (id: string, lite: boolean) => void;
}

const stripAttachment = (a: Attachment) => ({ name: a.name, type: a.type, size: a.size, dataUrl: a.dataUrl, text: a.text, role: a.role, error: a.error, stored: !!a.assetId, duration: a.media?.duration });

const LITE_ID = /(:free\b|\b(flash|mini|lite|tiny|nano|small|haiku|luna)\b)/i;

export async function streamAgent(
  messages: Message[],
  opts: { model: string; depth: Depth; signal: AbortSignal },
  h: Handlers,
): Promise<void> {
  const backend = getBackendUrl();
  const res = await fetch(backend ? `${backend}/api/v1/chat` : URL_BASE, {
    method: 'POST',
    headers: backend ? { 'Content-Type': 'application/json', Accept: 'text/event-stream' } : headers,
    signal: opts.signal,
    body: JSON.stringify({
      model: backend ? undefined : opts.model,
      depth: opts.depth,
      messages: messages.map((m) => ({ role: m.role, content: m.content, attachments: m.attachments?.map(stripAttachment) })),
    }),
  });

  if (!res.ok || !res.body) {
    let message = backend ? `HINA backend error ${res.status}` : `Request failed (${res.status})`;
    try {
      const j = await res.json();
      if (typeof j?.message === 'string') message = j.message;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(message);
  }

  await readSse(res.body, (e) => {
    const at = typeof e.at === 'number' ? e.at : Date.now();
    switch (e.type) {
      case 'model': {
        const id = typeof e.id === 'string' ? e.id : typeof e.model === 'string' ? e.model : '';
        if (id) h.onModel?.(id, e.lite === true || /^(free|lite)$/i.test(String(e.tier ?? '')) || LITE_ID.test(id.replace(/[-_.]/g, ' ')));
        break;
      }
      case 'delta':
        if (typeof e.text === 'string') h.onDelta(e.text);
        break;
      case 'think':
        if (typeof e.text === 'string') h.onThink?.(e.text);
        break;
      case 'stage':
        h.onEvent({ kind: 'stage', stage: e.stage as RunEvent['stage'], detail: e.detail as string | undefined, at });
        break;
      case 'plan':
        h.onEvent({ kind: 'plan', steps: Array.isArray(e.steps) ? (e.steps as string[]) : [], at });
        break;
      case 'usage':
        h.onEvent({ kind: 'usage', input: Number(e.input) || 0, output: Number(e.output) || 0, at });
        break;
      case 'partial':
        h.onEvent({ kind: 'partial', detail: String(e.reason ?? ''), at });
        break;
      case 'error':
        h.onEvent({ kind: 'error', detail: String(e.message ?? 'Unknown error'), at });
        break;
    }
  });
}

export async function directMotion(prompt: string, title: string, model: string, presets: unknown[]): Promise<unknown> {
  const res = await fetch(URL_BASE, { method: 'POST', headers, body: JSON.stringify({ task: 'motion', prompt, title, model, presets }) });
  let j: { spec?: unknown; message?: string } = {};
  try {
    j = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok || !j.spec) throw new Error(j.message ?? `Request failed (${res.status})`);
  return j.spec;
}

export async function draftStoryboard(brief: string, model: string): Promise<unknown> {
  const res = await fetch(URL_BASE, { method: 'POST', headers, body: JSON.stringify({ task: 'storyboard', brief, model }) });
  let j: { storyboard?: unknown; message?: string } = {};
  try {
    j = await res.json();
  } catch {
    /* non-JSON body */
  }
  if (!res.ok || !j.storyboard) throw new Error(j.message ?? `Request failed (${res.status})`);
  return j.storyboard;
}

export interface AgentStepInput {
  goal: string;
  files: { path: string; content: string }[];
  plan: { title: string; done: boolean }[];
  log: string[];
  console: string[];
  step: number;
  maxSteps: number;
  model: string;
}

export type TaskProgress = { phase: 'thinking' | 'writing'; chars: number; think?: string; narrate?: string };

/** Which model actually answered: the one asked for, or the provider's substitute, and whether it could see images. */
export interface ModelUse {
  requested: string;
  used: string;
  fallback: boolean;
  vision: boolean | null;
}

async function streamTask(payload: Record<string, unknown>, fallbackModel: string, onProgress?: (p: TaskProgress) => void, signal?: AbortSignal) {
  const res = await fetch(URL_BASE, { method: 'POST', headers, body: JSON.stringify(payload), signal });
  if (!res.ok || !res.body) {
    let msg = '';
    try {
      msg = ((await res.json()) as { message?: string }).message ?? '';
    } catch {
      /* non-JSON body */
    }
    throw new Error(msg || `Request failed (${res.status})`);
  }
  let result: unknown;
  let model = fallbackModel;
  let failure = '';
  const use: ModelUse = { requested: fallbackModel, used: fallbackModel, fallback: false, vision: null };
  await readSse(res.body, (e) => {
    if (e.type === 'progress') onProgress?.({ phase: e.phase === 'writing' ? 'writing' : 'thinking', chars: Number(e.chars) || 0 });
    else if (e.type === 'think' && typeof e.text === 'string') onProgress?.({ phase: 'thinking', chars: 0, think: e.text });
    else if (e.type === 'narrate' && typeof e.text === 'string') onProgress?.({ phase: 'writing', chars: 0, narrate: e.text });
    else if (e.type === 'model' && typeof e.id === 'string') {
      model = use.used = e.id;
      if (typeof e.requested === 'string') use.requested = e.requested;
      use.fallback = e.fallback === true;
      use.vision = typeof e.vision === 'boolean' ? e.vision : null;
    } else if (e.type === 'result') {
      result = e.result;
      const norm = (s: string) => (s.toLowerCase().split('/').pop() ?? '').replace(/:.*$/, '');
      const a = typeof e.served === 'string' ? norm(e.served) : '';
      const b = norm(use.used);
      // Providers report dated or prefixless ids for the same model, so only a different family counts as a substitute.
      if (a && !a.startsWith(b) && !b.startsWith(a)) {
        use.fallback = true;
        use.used = String(e.served);
      }
    }
    else if (e.type === 'error') failure = String(e.message ?? 'The request failed.');
  });
  if (failure) throw new Error(failure);
  if (result == null) throw new Error('The AI connection closed before the result arrived.');
  return { result, model, use };
}

export const agentStep = (input: AgentStepInput, onProgress?: (p: TaskProgress) => void, signal?: AbortSignal) =>
  streamTask({ task: 'build_agent', ...input }, input.model, onProgress, signal);

export async function workflowAi(prompt: string, input: string, model: string, signal?: AbortSignal): Promise<string> {
  const { result } = await streamTask({ task: 'workflow', prompt, input, model }, model, undefined, signal);
  if (typeof result !== 'string') throw new Error('The AI step returned an unexpected result.');
  return result;
}

export interface DirectorInput {
  conversation: { role: string; content: string }[];
  plan: { title: string; done: boolean }[];
  log: string[];
  artifacts: unknown[];
  step: number;
  maxSteps: number;
  model: string;
}

export const directorStep = (input: DirectorInput, signal?: AbortSignal, onProgress?: (p: TaskProgress) => void) => streamTask({ task: 'director', ...input }, input.model, onProgress, signal);

export async function reviewArtifact(goal: string, kind: string, content: string, model: string, signal?: AbortSignal, onProgress?: (p: TaskProgress) => void) {
  return (await streamTask({ task: 'review', goal, kind, content, model }, model, onProgress, signal)).result;
}

export interface MotionCodeInput {
  prompt: string;
  code: string;
  error?: string;
  line?: number;
  comp: { W: number; H: number; duration: number; fps: number; title: string; subtitle: string; palette: { bg: string; ink: string; accent: string } };
  audio: { name: string; bpm: number; beats: number; duration: number } | null;
  clips: number | { name: string; duration: number; width: number; height: number }[];
  images?: { name: string; kind: string; width: number; height: number }[];
  brand?: { name: string; tagline: string; headlines: string[]; url: string; fonts: { display: string | null; body: string | null } } | null;
  reference?: { brief: string; frames: { t: number; url: string }[] };
  review?: { round: number; frames: { t: number; url: string }[] };
  model: string;
}

export interface MotionCode {
  title: string;
  summary: string;
  code: string;
  duration?: number;
  palette?: { bg: string; ink: string; accent: string };
  score?: number;
  issues: string[];
  done: boolean;
  use: ModelUse;
}

const HEX = /^#[0-9a-f]{3,8}$/i;

export async function writeMotionCode(input: MotionCodeInput, onProgress?: (p: TaskProgress) => void, signal?: AbortSignal): Promise<MotionCode> {
  const { result, use } = await streamTask({ task: 'motion_code', ...input }, input.model, onProgress, signal);
  const r = (result ?? {}) as Record<string, unknown>;
  if (typeof r.code !== 'string' || !/function\s+render\s*\(/.test(r.code)) throw new Error('HINA returned a script without a render function. Try again.');
  const p = r.palette as Record<string, unknown> | undefined;
  const palette = p && [p.bg, p.ink, p.accent].every((c) => typeof c === 'string' && HEX.test(c)) ? (p as MotionCode['palette']) : undefined;
  const d = Number(r.duration);
  const score = Number(r.score);
  return {
    title: String(r.title ?? '').slice(0, 60),
    summary: String(r.summary ?? '').slice(0, 400),
    code: r.code,
    duration: Number.isFinite(d) && d >= 3 && d <= 60 ? Math.round(d * 10) / 10 : undefined,
    palette,
    score: Number.isFinite(score) && score >= 1 && score <= 10 ? Math.round(score * 10) / 10 : undefined,
    issues: Array.isArray(r.issues) ? r.issues.filter((x): x is string => typeof x === 'string').slice(0, 6).map((x) => x.slice(0, 200)) : [],
    done: r.done === true,
    use,
  };
}

export interface EditPlanInput {
  prompt: string;
  model: string;
  comp: { W: number; H: number; fps: number; duration: number };
  bpm: number;
  beats: number[];
  accents: number[];
  audio: { name: string; offset: number } | null;
  sources: { id: string; name: string; duration: number; width: number; height: number }[];
  reference?: { brief: string; frames: { t: number; url: string }[] };
  thumbs?: { source: string; t: number; url: string }[];
  current?: unknown;
}

export const planEdit = (input: EditPlanInput, onProgress?: (p: TaskProgress) => void, signal?: AbortSignal) => streamTask({ task: 'edit_plan', ...input }, input.model, onProgress, signal);

export const reviewEdit = (input: { prompt: string; model: string; timeline: string; frames: { label: string; url: string }[] }, signal?: AbortSignal) =>
  streamTask({ task: 'edit_review', ...input }, input.model, undefined, signal);

export async function editBuild(instruction: string, files: { path: string; content: string }[], model: string, onProgress?: (p: TaskProgress) => void): Promise<unknown> {
  return (await streamTask({ task: 'build', instruction, files, model }, model, onProgress)).result;
}

async function webTask<T>(body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(URL_BASE, { method: 'POST', headers, body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(45000) });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j) throw new Error(typeof j?.message === 'string' ? j.message : 'The web tool could not be reached.');
  return j as T;
}

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface WebPage {
  url: string;
  title: string;
  description: string;
  text: string;
  links: { text: string; url: string }[];
  images: string[];
  savedId: string | null;
}

export interface RecallHit {
  id: string;
  url: string;
  title: string;
  passage: string;
}

export async function webSearch(query: string, signal?: AbortSignal) {
  const j = await webTask<{ engine?: unknown; results?: unknown }>({ task: 'web_search', query }, signal);
  const results = (Array.isArray(j.results) ? j.results : []).filter((r): r is SearchHit => typeof r?.url === 'string' && typeof r?.title === 'string');
  return { engine: typeof j.engine === 'string' ? j.engine : 'web', results };
}

export async function webRead(url: string, opts: { save?: boolean; query?: string; signal?: AbortSignal } = {}): Promise<WebPage> {
  const j = await webTask<Partial<WebPage>>({ task: 'web_read', url, save: opts.save !== false, query: opts.query ?? '' }, opts.signal);
  if (typeof j.url !== 'string' || typeof j.text !== 'string') throw new Error('The page came back empty.');
  return { url: j.url, title: j.title || j.url, description: j.description ?? '', text: j.text, links: Array.isArray(j.links) ? j.links : [], images: Array.isArray(j.images) ? j.images : [], savedId: j.savedId ?? null };
}

export async function webRecall(query: string, signal?: AbortSignal): Promise<RecallHit[]> {
  const j = await webTask<{ results?: unknown }>({ task: 'web_recall', query }, signal);
  return (Array.isArray(j.results) ? j.results : []).filter((r): r is RecallHit => typeof r?.url === 'string' && typeof r?.passage === 'string');
}


export interface BrandKit {
  url: string;
  name: string;
  tagline: string;
  headlines: string[];
  colors: { hex: string; weight: number }[];
  palette: { bg: string; ink: string; accent: string };
  fonts: { display: string | null; body: string | null; all: string[]; google: string[] };
  logos: string[];
  images: string[];
  screenshot: string | null;
}

const strs = (v: unknown, n: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, n) : []);

export async function webBrand(url: string, signal?: AbortSignal): Promise<BrandKit> {
  const j = await webTask<Record<string, unknown>>({ task: 'web_brand', url }, signal ?? AbortSignal.timeout(90000));
  const p = (j.palette ?? {}) as Record<string, unknown>;
  if (typeof j.url !== 'string' || ![p.bg, p.ink, p.accent].every((c) => typeof c === 'string' && HEX.test(c))) throw new Error('That site did not return a usable brand.');
  const f = (j.fonts ?? {}) as Record<string, unknown>;
  return {
    url: j.url,
    name: String(j.name ?? '').slice(0, 80),
    tagline: String(j.tagline ?? '').slice(0, 300),
    headlines: strs(j.headlines, 8),
    colors: (Array.isArray(j.colors) ? j.colors : []).filter((c): c is { hex: string; weight: number } => typeof c?.hex === 'string' && HEX.test(c.hex)).slice(0, 8),
    palette: { bg: p.bg as string, ink: p.ink as string, accent: p.accent as string },
    fonts: { display: typeof f.display === 'string' ? f.display : null, body: typeof f.body === 'string' ? f.body : null, all: strs(f.all, 8), google: strs(f.google, 4) },
    logos: strs(j.logos, 6),
    images: strs(j.images, 6),
    screenshot: typeof j.screenshot === 'string' ? j.screenshot : null,
  };
}

/** Fetches a public image through HINA's proxy so it can be drawn inside the sandboxed preview. */
export async function webAsset(url: string, signal?: AbortSignal): Promise<Blob> {
  if (url.startsWith('data:image/')) return (await fetch(url)).blob();
  const res = await fetch(URL_BASE, { method: 'POST', headers, body: JSON.stringify({ task: 'web_asset', url }), signal: signal ?? AbortSignal.timeout(45000) });
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    throw new Error(typeof j?.message === 'string' ? j.message : 'That image could not be downloaded.');
  }
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('That address is not an image.');
  return blob;
}
