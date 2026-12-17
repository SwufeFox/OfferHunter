import { getCloudflareContext } from "@opennextjs/cloudflare";

interface AgentFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface AgentRuntimeSnapshot {
  runtime: "cloudflare-agent" | "local-stateless";
  endpoint?: string;
  state?: {
    workspaceId: string;
    status: "idle" | "mentoring" | "hunting" | "tailoring";
    activeStage: string;
    lastError: string | null;
    reminders: Array<{
      id: string;
      kind: "followup" | "daily_hunt";
      label: string;
      company?: string;
      role?: string;
      createdAt: number;
      dueAt?: number;
      triggeredAt?: number;
    }>;
    unreadAlerts: Array<{ id: string; text: string; createdAt: number }>;
    updatedAt: number;
  };
  schedulesCount?: number;
}

function getServiceBinding(): AgentFetcher | null {
  try {
    const env = getCloudflareContext().env as unknown as {
      OFFERHUNT_AGENT?: AgentFetcher;
    };
    return env?.OFFERHUNT_AGENT ?? null;
  } catch {
    return null;
  }
}

function getAgentBaseUrl(): string {
  return (process.env.OFFERHUNT_AGENT_URL ?? "").trim().replace(/\/+$/, "");
}

function buildAgentHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const secret = process.env.OFFERHUNT_AGENT_SECRET?.trim();
  if (secret) {
    headers["x-offerhunt-agent-secret"] = secret;
  }
  return headers;
}

/**
 * Sends a request to the per-workspace Cloudflare Agent Durable Object
 * (`/agents/offer-hunt-agent/{workspaceId}`).
 * Uses zero-hop Service Binding when running on Cloudflare Workers,
 * or HTTP fetch when OFFERHUNT_AGENT_URL is configured (e.g. local `wrangler dev`).
 */
export async function callCloudflareAgent(
  workspaceId: string,
  init: { method?: "GET" | "POST"; body?: Record<string, unknown> } = {},
): Promise<Response | null> {
  const safeWid = workspaceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "default";
  const agentPath = `/agents/offer-hunt-agent/${safeWid}`;
  const method = init.method ?? "GET";
  const headers = buildAgentHeaders();
  const body = init.body ? JSON.stringify({ ...init.body, workspaceId: safeWid }) : undefined;

  const binding = getServiceBinding();
  if (binding) {
    try {
      return await binding.fetch(`https://offerhunt-agent.internal${agentPath}`, {
        method,
        headers,
        body,
      });
    } catch {
      return null;
    }
  }

  const baseUrl = getAgentBaseUrl();
  if (!baseUrl) return null;

  try {
    return await fetch(`${baseUrl}${agentPath}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return null;
  }
}

export async function getAgentRuntimeSnapshot(
  workspaceId: string,
): Promise<AgentRuntimeSnapshot> {
  const res = await callCloudflareAgent(workspaceId, { method: "GET" });
  if (!res || !res.ok) {
    return { runtime: "local-stateless" };
  }
  try {
    const data = (await res.json()) as AgentRuntimeSnapshot;
    return {
      runtime: "cloudflare-agent",
      state: data.state,
      schedulesCount: data.schedulesCount ?? 0,
    };
  } catch {
    return { runtime: "local-stateless" };
  }
}

/**
 * Best-effort status sync from Next.js API routes into the per-workspace Cloudflare Agent.
 * No-op in local stateless mode; never throws or blocks user requests.
 */
export async function syncAgentStatus(
  workspaceId: string,
  patch: {
    status: "idle" | "mentoring" | "hunting" | "tailoring";
    activeStage?: string;
    lastError?: string | null;
  },
): Promise<void> {
  if (!getServiceBinding() && !getAgentBaseUrl()) return;
  await callCloudflareAgent(workspaceId, {
    method: "POST",
    body: { action: "sync_status", ...patch },
  }).catch(() => undefined);
}
