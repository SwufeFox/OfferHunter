export interface SseHandlers<TResult> {
  onTrace?: (data: unknown) => void;
  onResult?: (data: TResult) => void;
  onError?: (message: string) => void;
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
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({ error: res.statusText }));
    handlers.onError?.(errBody.error || `HTTP ${res.status}`);
    return;
  }

  const reader = res.body?.getReader();
  if (!reader) {
    handlers.onError?.("浏览器不支持流式响应读取。");
    return;
  }

  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const chunks = buffer.split("\n\n");
    buffer = chunks.pop() ?? "";

    for (const chunk of chunks) {
      let eventName = "message";
      let dataStr = "";
      for (const line of chunk.split("\n")) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataStr += line.slice(5).trim();
        }
      }
      if (!dataStr) continue;
      try {
        const parsed = JSON.parse(dataStr);
        if (eventName === "trace") handlers.onTrace?.(parsed);
        else if (eventName === "result") handlers.onResult?.(parsed as TResult);
        else if (eventName === "error") handlers.onError?.(parsed.message || "执行出错");
      } catch {
        // ignore malformed partial frame
      }
    }
  }
}
