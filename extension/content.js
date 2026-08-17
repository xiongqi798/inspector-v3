(() => {
  const VERSION = 1;
  const PENDING_ON_KEY = "inspectorV3.pendingOn";
  const EVENT_RETRY_DELAYS = [150, 300, 600, 1200, 2500];
  const STATUS_INTERVAL_MS = 15_000;
  const POSITION_GAP = 12;
  const RUNTIME_KEY = "__inspectorV3Runtime";

  const previous = globalThis[RUNTIME_KEY];
  if (previous?.cleanup) {
    try { previous.cleanup(); } catch (_) {}
  }

  const abort = new AbortController();
  const signal = abort.signal;
  let button;
  let statusTimer;
  let routeTimer;
  let positionObserver;
  let resizeTimer;
  let eventRetryTimer;
  let busy = false;
  let lastConversationId = "";
  let lastStatusState = "idle";
  let pendingSendText = "";

  function conversationId() {
    return location.pathname.match(/^\/c\/([^/?#]+)/)?.[1] || "";
  }

  function composer() {
    return document.querySelector('#prompt-textarea[contenteditable="true"]');
  }

  function composerText() {
    const node = composer();
    return String(node?.innerText || node?.textContent || "").trim();
  }

  function lastUserText() {
    const nodes = [...document.querySelectorAll('[data-message-author-role="user"]')];
    const node = nodes.at(-1);
    return String(node?.innerText || node?.textContent || "").trim();
  }

  function normalize(value) {
    return String(value || "").replace(/\s+/gu, " ").trim();
  }

  function isPendingOn() {
    return sessionStorage.getItem(PENDING_ON_KEY) === "1";
  }

  function setPendingOn(value) {
    if (value) sessionStorage.setItem(PENDING_ON_KEY, "1");
    else sessionStorage.removeItem(PENDING_ON_KEY);
  }

  function presentation(state) {
    switch (state) {
      case "armed":
        return [true, "监察官V3版｜ON · 等待需求", "已绑定当前施工 Chat。直接正常描述需求；该 Chat 负责全部项目思考与执行。"];
      case "running":
        return [true, "监察官V3版｜ON · 监管中", "当前施工 Chat 正在被监察官V3版低干扰监管。点击可硬停止本轮监管。"];
      case "needs_user":
        return [true, "监察官V3版｜ON · 需要你处理", "项目需要你的权限或业务决定。按通知直接在当前施工 Chat 处理；处理后同一监管任务继续。"];
      case "review_ready":
        return [true, "监察官V3版｜ON · 待你验收", "监管判断项目已达到人工验收阶段。请检查当前施工 Chat；满意后点击 OFF 结束监管。"];
      case "pending":
        return [true, "监察官V3版｜ON · 等待首条需求", "当前还是空白新 Chat。直接发送第一条真实需求，生成 conversationId 后自动附着。"];
      default:
        return [false, "监察官V3版｜OFF", "监察官V3版当前关闭。点击后只绑定当前施工 Chat，不会创建施工 Chat。"];
    }
  }

  function ensureButton() {
    if (button?.isConnected) return button;
    button = document.createElement("button");
    button.type = "button";
    button.dataset.inspectorV3Toggle = String(VERSION);
    button.setAttribute("aria-label", "监察官V3版");
    Object.assign(button.style, {
      position: "fixed",
      bottom: "4px",
      left: "38%",
      zIndex: "2147483646",
      border: "1px solid rgba(255,255,255,.16)",
      borderRadius: "999px",
      padding: "4px 9px",
      minHeight: "24px",
      maxWidth: "260px",
      background: "rgba(28,28,30,.96)",
      color: "rgba(255,255,255,.96)",
      boxShadow: "0 2px 10px rgba(0,0,0,.22)",
      fontFamily: "-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif",
      fontSize: "11px",
      lineHeight: "16px",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
      cursor: "pointer",
      userSelect: "none",
    });
    button.addEventListener("click", () => void toggle(), { signal });
    document.documentElement.appendChild(button);
    render(isPendingOn() && !conversationId() ? "pending" : lastStatusState);
    position();
    return button;
  }

  function render(state, titleOverride = "") {
    lastStatusState = state;
    const node = ensureButton();
    const [enabled, label, title] = presentation(state);
    node.textContent = busy ? "监察官V3版｜切换中…" : label;
    node.title = titleOverride || title;
    node.dataset.enabled = enabled ? "1" : "0";
    node.setAttribute("aria-pressed", enabled ? "true" : "false");
    node.style.background = enabled ? "rgba(22,163,74,.96)" : "rgba(28,28,30,.96)";
    node.style.borderColor = enabled ? "rgba(134,239,172,.72)" : "rgba(255,255,255,.16)";
    position();
  }

  function position() {
    if (!button?.isConnected) return;
    const context = document.querySelector('[aria-label="ChatGPT context status"]');
    const health = document.querySelector('[aria-label="ChatGPT connection health"]');
    const contextRect = context?.getBoundingClientRect?.();
    const healthRect = health?.getBoundingClientRect?.();
    const width = Math.max(90, button.getBoundingClientRect().width || 0);
    let left = Math.round(window.innerWidth * 0.38);
    if (contextRect?.width > 0) left = Math.round(contextRect.right + POSITION_GAP);
    if (healthRect?.width > 0) left = Math.min(left, Math.round(healthRect.left - width - POSITION_GAP));
    left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
    button.style.left = `${left}px`;
  }

  async function send(message) {
    if (!chrome.runtime?.id) return { ok: false, error: "extension_runtime_unavailable" };
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (_) {
      return { ok: false, error: "extension_runtime_unavailable" };
    }
  }

  async function toggle() {
    if (busy) return;
    const currentlyOn = button?.dataset.enabled === "1";
    if (currentlyOn) {
      busy = true;
      render(lastStatusState);
      try {
        const id = conversationId();
        if (!id) {
          setPendingOn(false);
          render("idle");
          return;
        }
        const response = await send({ type: "inspector-v3-toggle", conversationId: id, enabled: false });
        if (response?.ok) {
          setPendingOn(false);
          render("idle");
        } else {
          render(lastStatusState, response?.error || "监察官V3版 OFF 失败");
        }
      } finally {
        busy = false;
        render(lastStatusState);
      }
      return;
    }

    const id = conversationId();
    if (!id) {
      setPendingOn(true);
      render("pending");
      return;
    }

    busy = true;
    render("idle");
    try {
      const response = await send({ type: "inspector-v3-toggle", conversationId: id, enabled: true });
      if (response?.ok) {
        setPendingOn(false);
        render(response.state || "armed");
      } else {
        render("idle", response?.error || "监察官V3版 ON 失败");
      }
    } finally {
      busy = false;
      render(lastStatusState);
    }
  }

  async function refreshStatus() {
    const id = conversationId();
    if (!id) {
      render(isPendingOn() ? "pending" : "idle");
      return;
    }
    const response = await send({ type: "inspector-v3-status", conversationId: id });
    if (response?.ok) render(response.inspectorV3?.state || "idle");
  }

  function clearEventRetry() {
    if (eventRetryTimer) clearTimeout(eventRetryTimer);
    eventRetryTimer = undefined;
  }

  function scheduleEvent(text, attempt = 0) {
    clearEventRetry();
    const run = async () => {
      const id = conversationId();
      if (!id) {
        if (attempt < EVENT_RETRY_DELAYS.length) scheduleEvent(text, attempt + 1);
        return;
      }
      if (isPendingOn()) {
        const attached = await send({ type: "inspector-v3-toggle", conversationId: id, enabled: true });
        if (!attached?.ok) {
          if (attempt < EVENT_RETRY_DELAYS.length) scheduleEvent(text, attempt + 1);
          return;
        }
        setPendingOn(false);
        render(attached.state || "armed");
      }
      if (button?.dataset.enabled !== "1") return;
      if (normalize(lastUserText()) !== normalize(text)) {
        if (attempt < EVENT_RETRY_DELAYS.length) scheduleEvent(text, attempt + 1);
        return;
      }
      const response = await send({ type: "inspector-v3-user-message", conversationId: id, text });
      if (response?.ok) {
        pendingSendText = "";
        clearEventRetry();
        render(response.state || "running");
        return;
      }
      if (response?.retryable && attempt < EVENT_RETRY_DELAYS.length) scheduleEvent(text, attempt + 1);
    };
    const delay = attempt === 0 ? 0 : EVENT_RETRY_DELAYS[Math.min(attempt - 1, EVENT_RETRY_DELAYS.length - 1)];
    eventRetryTimer = setTimeout(() => void run(), delay);
  }

  function captureSend() {
    const text = composerText();
    if (!text) return;
    pendingSendText = text;
    if (button?.dataset.enabled === "1" || isPendingOn()) scheduleEvent(text, 0);
  }

  document.addEventListener("click", (event) => {
    const sendButton = event.target?.closest?.('button[data-testid="send-button"], button[aria-label*="发送"], button[aria-label*="Send"]');
    if (sendButton) captureSend();
  }, { capture: true, signal });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    if (event.target?.closest?.('#prompt-textarea[contenteditable="true"]')) captureSend();
  }, { capture: true, signal });

  function watchRoute() {
    const id = conversationId();
    if (id !== lastConversationId) {
      lastConversationId = id;
      void refreshStatus();
      if (pendingSendText && (isPendingOn() || button?.dataset.enabled === "1")) scheduleEvent(pendingSendText, 0);
    }
  }

  function start() {
    ensureButton();
    lastConversationId = conversationId();
    void refreshStatus();
    statusTimer = setInterval(() => void refreshStatus(), STATUS_INTERVAL_MS);
    routeTimer = setInterval(watchRoute, 500);
    positionObserver = new MutationObserver(() => position());
    positionObserver.observe(document.documentElement, { subtree: true, childList: true });
    window.addEventListener("resize", () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(position, 50);
    }, { passive: true, signal });
  }

  function cleanup() {
    abort.abort();
    clearEventRetry();
    if (statusTimer) clearInterval(statusTimer);
    if (routeTimer) clearInterval(routeTimer);
    if (resizeTimer) clearTimeout(resizeTimer);
    positionObserver?.disconnect();
    button?.remove();
    if (globalThis[RUNTIME_KEY]?.version === VERSION) delete globalThis[RUNTIME_KEY];
  }

  globalThis[RUNTIME_KEY] = { version: VERSION, cleanup };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true, signal });
  } else {
    start();
  }
  window.addEventListener("pagehide", cleanup, { once: true, signal });
})();
