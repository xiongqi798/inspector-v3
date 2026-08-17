const LOCAL_BRIDGE_BASES = [
  "http://127.0.0.1:18767",
  "http://127.0.0.1:18768",
];

async function fetchWithTimeout(url, timeoutMs, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, cache: "no-store", signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function requestBridge(path, options = {}) {
  const method = options.method || "GET";
  const timeoutMs = options.timeoutMs || 1800;
  const body = options.body;
  let lastTransportError = "inspector_v3_bridge_unavailable";

  for (const base of LOCAL_BRIDGE_BASES) {
    try {
      const response = await fetchWithTimeout(`${base}${path}`, timeoutMs, {
        method,
        ...(body === undefined ? {} : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      });
      const value = await response.json().catch(() => ({ ok: false, error: `http_${response.status}` }));
      if (response.ok && value?.ok !== false) return value;
      if (response.status === 400 || response.status === 409) return value;
      lastTransportError = value?.error || `http_${response.status}`;
    } catch (error) {
      lastTransportError = error?.name === "AbortError" ? "inspector_v3_bridge_timeout" : "inspector_v3_bridge_unavailable";
    }
  }
  return { ok: false, error: lastTransportError };
}

async function toggle(conversationId, enabled) {
  return requestBridge("/inspector-v3/toggle", {
    method: "POST",
    timeoutMs: 3000,
    body: { conversationId, enabled },
  });
}

async function userMessage(conversationId, text) {
  return requestBridge("/inspector-v3/event", {
    method: "POST",
    timeoutMs: 1800,
    body: { conversationId, type: "user_message", text },
  });
}

async function status(conversationId) {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : "";
  return requestBridge(`/inspector-v3/status${query}`, { timeoutMs: 1200 });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "inspector-v3-toggle") {
    void toggle(String(message.conversationId || ""), Boolean(message.enabled))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "inspector_v3_toggle_failed" }));
    return true;
  }
  if (message?.type === "inspector-v3-user-message") {
    void userMessage(String(message.conversationId || ""), String(message.text || ""))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "inspector_v3_event_failed" }));
    return true;
  }
  if (message?.type === "inspector-v3-status") {
    void status(String(message.conversationId || ""))
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "inspector_v3_status_failed" }));
    return true;
  }
  return false;
});
