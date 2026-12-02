export type Mode = 'chat' | 'motion' | 'cinema' | 'build' | 'canvas';

export type Stage = 'understanding' | 'planning' | 'executing' | 'inspecting' | 'refining' | 'completed';

export type AssetRole = 'reference' | 'footage' | 'soundtrack' | 'image' | 'logo';

export interface Attachment {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl?: string;
  text?: string;
  assetId?: string;
  role?: AssetRole;
  roleGuessed?: boolean;
  media?: { duration?: number; width?: number; height?: number; audio?: boolean };
  progress?: number;
  error?: string;
}

export interface RunEvent {
  kind: 'stage' | 'plan' | 'usage' | 'error' | 'partial' | 'cancelled';
  stage?: Stage;
  detail?: string;
  steps?: string[];
  input?: number;
  output?: number;
  at: number;
}

export type RunStatus = 'running' | 'completed' | 'error' | 'cancelled' | 'partial';

export interface Run {
  id: string;
  model: string;
  lite?: boolean;
  depth: Depth;
  startedAt: number;
  endedAt?: number;
  status: RunStatus;
  events: RunEvent[];
  chunks: number;
  thinking?: string;
  thinkStart?: number;
  thinkEnd?: number;
}

export type ToolName = 'edit_video' | 'motion_video' | 'motion_title' | 'storyboard' | 'build_page' | 'review' | 'web_search' | 'read_url' | 'recall';

export interface WebSource {
  title: string;
  url: string;
}
export type ArtifactKind = 'video' | 'motion' | 'storyboard' | 'page';

export interface ToolCall {
  id: string;
  tool: ToolName;
  label: string;
  status: 'running' | 'done' | 'error';
  summary?: string;
  artifactId?: string;
  startedAt: number;
  endedAt?: number;
  chars?: number;
  sources?: WebSource[];
  model?: string;
  log?: ToolLog[];
}

export interface ToolLog {
  label: string;
  status: 'running' | 'done' | 'error' | 'warn';
  detail?: string;
  progress?: number;
}

export interface AgentStep {
  id: string;
  thought: string;
  calls: ToolCall[];
  reasoning?: string;
  thinkMs?: number;
}

export interface Artifact {
  id: string;
  kind: ArtifactKind;
  title: string;
  version: number;
  data: unknown;
  score?: number;
  fixes?: string[];
}

export interface AgentRun {
  plan: { title: string; done: boolean }[];
  steps: AgentStep[];
  artifacts: Artifact[];
  thinking: boolean;
  live?: { reasoning: string; narration: string; startedAt: number; chars: number };
  startedAt?: number;
  endedAt?: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: Attachment[];
  run?: Run;
  agent?: AgentRun;
  createdAt: number;
}

export interface Conversation {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
  pinned?: boolean;
}

export type Depth = 'fast' | 'balanced' | 'deep';

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
