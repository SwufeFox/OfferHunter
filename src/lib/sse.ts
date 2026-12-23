export interface SseHandlers<TResult> {
  onTrace?: (data: unknown) => void;
  onResult?: (data: TResult) => void;
  onError?: (message: string) => void;
}

/**
 * Returns true when an error represents an intentional AbortController cancellation.
 */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

/**
 * Consumes a POST Server-Sent Events stream cleanly in the browser.
 */
export async function streamPostSse<TResult>(
  url: string,
  payload: unknown,
  handlers: SseHandlers<TResult>,
  signal?: AbortSignal
): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (signal?.aborted) return;

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    if (signal?.aborted) return;
    handlers.onError?.(errBody.error || `HTTP ${res.status}`);
    return;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const parsed = (await res.json().catch(() => null)) as
      | (TResult & { error?: string })
      | null;
    if (signal?.aborted) return;
    if (!parsed) {
      handlers.onError?.("服务端响应解析失败。");
    } else if (typeof parsed.error === "string" && parsed.error) {
      handlers.onError?.(parsed.error);
    } else {
      handlers.onResult?.(parsed as TResult);
    }
    return;
  }

  const reader = res.body?.getReader();
  if (!reader) {
    handlers.onError?.("浏览器不支持流式响应读取。");
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let readerClosed = false;

  const dispatchChunk = (chunk: string) => {
    let eventName = "message";
    let dataStr = "";
    for (const rawLine of chunk.split("\n")) {
      const line = rawLine.trimEnd();
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataStr += line.slice(5).trim();
      }
    }
    if (!dataStr) return;
    try {
      const parsed = JSON.parse(dataStr);
      if (signal?.aborted) return;
      if (eventName === "trace") handlers.onTrace?.(parsed);
      else if (eventName === "result") handlers.onResult?.(parsed as TResult);
      else if (eventName === "error") handlers.onError?.(parsed.message || "执行出错");
    } catch {
      // ignore malformed partial frame
    }
  };

  try {
    while (true) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) {
        readerClosed = true;
        buffer += decoder.decode();
        if (buffer.trim() && !signal?.aborted) {
          dispatchChunk(buffer);
        }
        break;
      }
      if (signal?.aborted) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split("\n\n");
      buffer = chunks.pop() ?? "";

      for (const chunk of chunks) {
        if (signal?.aborted) break;
        dispatchChunk(chunk);
      }
    }
  } finally {
    if (!readerClosed) {
      await reader.cancel().catch(() => {});
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore if lock already released
    }
  }
}
