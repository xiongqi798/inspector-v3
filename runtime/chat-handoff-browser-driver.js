import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
const CHATGPT_ORIGIN = "https://chatgpt.com";
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_POLL_MS = 1_000;
const MAX_EVIDENCE_CHARS = 12_000;
const MARKER_STABLE_MS = 750;
const RESPONSE_QUIET_MS = 1_500;
const RESPONSE_EARLY_END_QUIET_MS = 8_000;
const RESPONSE_ACTIVITY_EXTENSION_MS = 15_000;
export function conversationFetchLooksTransientlyUnavailable(status) {
    return status === 429 || (status !== undefined && status >= 500);
}
function normalizeBrowserSnapshot(snapshot) {
    if (snapshot.connectionInterrupted || conversationFetchLooksTransientlyUnavailable(snapshot.conversationFetchStatus)) {
        return { ...snapshot, connectionInterrupted: true };
    }
    return snapshot;
}
export function projectConversationActivity(payload) {
    const { recentAssistantTexts = [], recentTurnTexts = [], turnTextLengths = [], ...snapshot } = payload;
    const assistantTexts = recentAssistantTexts.filter((text) => typeof text === "string");
    const turnTexts = recentTurnTexts.filter((text) => typeof text === "string");
    const lengths = turnTextLengths.filter((length) => Number.isFinite(length) && length >= 0);
    return {
        ...snapshot,
        bodyText: (assistantTexts.length > 0 ? assistantTexts : turnTexts).join("\n"),
        renderedTurnCount: lengths.length,
        renderedChars: lengths.reduce((total, length) => total + length, 0),
    };
}
export function responseLooksConcluded(snapshot, observation, startedAt, observedAt, quietMs = RESPONSE_EARLY_END_QUIET_MS) {
    return !snapshot.generating
        && snapshot.composerReady !== false
        && snapshot.connectionInterrupted !== true
        && observedAt - startedAt >= quietMs
        && observedAt - (observation.lastActivityAt ?? startedAt) >= quietMs;
}
export function observeMarkerProgress(snapshot, marker, previous, observedAt, stableMs = MARKER_STABLE_MS) {
    const activitySignature = [
        snapshot.bodyText,
        snapshot.renderedTurnCount ?? "",
        snapshot.renderedChars ?? "",
    ].join("\u0000");
    const changed = activitySignature !== previous.activitySignature;
    const markerIndex = snapshot.bodyText.lastIndexOf(marker);
    const stableMarkerSince = markerIndex >= 0 && !snapshot.generating
        ? changed || previous.stableMarkerSince === undefined
            ? observedAt
            : previous.stableMarkerSince
        : undefined;
    const state = {
        activitySignature,
        lastActivityAt: changed ? observedAt : previous.lastActivityAt ?? observedAt,
        ...(stableMarkerSince !== undefined ? { stableMarkerSince } : {}),
    };
    return {
        state,
        markerIndex,
        complete: markerIndex >= 0
            && !snapshot.generating
            && stableMarkerSince !== undefined
            && observedAt - stableMarkerSince >= stableMs,
        changed,
    };
}
export function bridgeDraftFamily(text) {
    if (/HANDOFF_[A-Z0-9_]+:/u.test(text))
        return "handoff";
    if (/INSPECTOR_V3_(?:REVIEWER_READY|REVIEW):/u.test(text))
        return "inspector-v3-review";
    return undefined;
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function appleScriptString(value) {
    return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
async function isChromeRunning() {
    return new Promise((resolve) => {
        execFile("pgrep", ["-x", "Google Chrome"], { timeout: 2_000 }, (error) => resolve(!error));
    });
}
function isDefinitiveAppleScriptFailure(message) {
    return /-1743|未获得授权|not authorized|-1728|不能获得|no open window|has no open window/i.test(message);
}
async function runAppleScript(lines, timeoutMs = 30_000) {
    const args = lines.flatMap((line) => ["-e", line]);
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return await new Promise((resolve, reject) => {
                execFile("osascript", args, { timeout: timeoutMs, encoding: "utf8" }, (error, stdout, stderr) => {
                    if (error) {
                        reject(new Error(`Chrome AppleScript failed: ${(stderr || error.message).trim()}`));
                        return;
                    }
                    resolve(stdout.trim());
                });
            });
        }
        catch (error) {
            lastError = error;
            if (attempt > 0 || isDefinitiveAppleScriptFailure(lastError.message))
                throw lastError;
            await sleep(150);
        }
    }
    throw lastError ?? new Error("Chrome AppleScript failed.");
}
function decodeJson(value, label) {
    try {
        return JSON.parse(value);
    }
    catch {
        throw new Error(`${label} returned malformed JSON.`);
    }
}
function targetTabScript(handle, javascript) {
    return [
        'tell application "Google Chrome"',
        `tell window id ${handle.windowId}`,
        `tell tab id ${handle.tabId} to set jsResult to execute javascript ${appleScriptString(javascript)}`,
        "end tell",
        "return jsResult",
        "end tell",
    ];
}
export function parseOrdinaryChatConversationId(urlString) {
    let url;
    try {
        url = new URL(urlString);
    }
    catch {
        throw new Error("Candidate Chat returned an invalid URL.");
    }
    if (url.origin !== CHATGPT_ORIGIN) {
        throw new Error(`Candidate Chat escaped ChatGPT origin: ${url.origin}`);
    }
    const match = url.pathname.match(/^\/c\/([^/?#]+)$/);
    const conversationId = match?.[1] ?? "";
    if (!/^[A-Za-z0-9-]{1,160}$/.test(conversationId)) {
        throw new Error(`Candidate is not a durable ordinary Chat conversation URL: ${url.pathname}`);
    }
    return conversationId;
}
export class ChromeAppleScriptHandoffDriver {
    async createActiveOrdinaryChat() {
        const raw = await runAppleScript([
            'tell application "Google Chrome"',
            'if (count windows) is 0 then error "Google Chrome has no open window"',
            "set w to front window",
            `set t to make new tab at end of tabs of w with properties {URL:${appleScriptString(`${CHATGPT_ORIGIN}/`)}}`,
            "set active tab index of w to (count tabs of w)",
            "set index of w to 1",
            "activate",
            'set out to ((id of w) as text) & "|" & ((id of t) as text)',
            "return out",
            "end tell",
        ]);
        const [windowIdText, tabIdText] = raw.split("|");
        const windowId = Number.parseInt(windowIdText ?? "", 10);
        const tabId = Number.parseInt(tabIdText ?? "", 10);
        if (!Number.isInteger(windowId) || !Number.isInteger(tabId)) {
            throw new Error("Chrome did not return a stable window/tab identity for the active replacement Chat.");
        }
        const handle = { windowId, tabId, createdAt: new Date().toISOString() };
        try {
            await this.waitForComposer(handle);
            return handle;
        }
        catch (error) {
            await this.close(handle);
            throw error;
        }
    }
    async createOrdinaryChat() {
        const raw = await runAppleScript([
            'tell application "Google Chrome"',
            'if (count windows) is 0 then error "Google Chrome has no open window"',
            "set w to front window",
            "set oldActiveTabIndex to active tab index of w",
            `set t to make new tab at end of tabs of w with properties {URL:${appleScriptString(`${CHATGPT_ORIGIN}/`)}}`,
            "try",
            "set active tab index of w to oldActiveTabIndex",
            "end try",
            'set out to ((id of w) as text) & "|" & ((id of t) as text)',
            "return out",
            "end tell",
        ]);
        const [windowIdText, tabIdText] = raw.split("|");
        const windowId = Number.parseInt(windowIdText ?? "", 10);
        const tabId = Number.parseInt(tabIdText ?? "", 10);
        if (!Number.isInteger(windowId) || !Number.isInteger(tabId)) {
            throw new Error("Chrome did not return a stable window/tab identity for the candidate Chat.");
        }
        const handle = { windowId, tabId, createdAt: new Date().toISOString() };
        try {
            await this.waitForComposer(handle);
            return handle;
        }
        catch (error) {
            await this.close(handle);
            throw error;
        }
    }
    async submitPrompt(handle, prompt) {
        const encoded = Buffer.from(prompt, "utf8").toString("base64");
        const insertJavascript = `(() => {
      const decode = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
      const target = decode('${encoded}');
      const composer = document.querySelector('#prompt-textarea[contenteditable="true"]');
      if (!composer) return JSON.stringify({ok:false, reason:'composer_missing'});
      const normalizeOwnedDraft = (text) => Array.from(text).filter((char) => char.trim() !== '').join('');
      const current = (composer.innerText || composer.textContent || '').trim();
      const targetTrimmed = target.trim();
      if (normalizeOwnedDraft(current) === normalizeOwnedDraft(targetTrimmed)) {
        return JSON.stringify({ok:true, reusedDraft:true, textLength:current.length});
      }
      const family = (text) => {
        if (/HANDOFF_[A-Z0-9_]+:/.test(text)) return 'handoff';
        if (/INSPECTOR_V3_(?:REVIEWER_READY|REVIEW):/.test(text)) return 'inspector-v3-review';
        return '';
      };
      const currentFamily = family(current);
      const targetFamily = family(targetTrimmed);
      if (current && (!currentFamily || currentFamily !== targetFamily)) {
        return JSON.stringify({ok:false, reason:'foreign_draft_present', textLength:current.length});
      }
      composer.focus();
      composer.replaceChildren(document.createTextNode(target));
      composer.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:target}));
      const after = (composer.innerText || composer.textContent || '').trim();
      const matches = normalizeOwnedDraft(after) === normalizeOwnedDraft(targetTrimmed);
      return JSON.stringify({ok:matches, reason:matches ? undefined : 'draft_mismatch', textLength:after.length});
    })()`;
        const raw = await runAppleScript(targetTabScript(handle, insertJavascript), 8_000);
        const inserted = decodeJson(raw, "handoff prompt injection");
        if (!inserted.ok || !inserted.textLength) {
            if (inserted.reason === "foreign_draft_present") {
                throw new Error("Refusing to overwrite a non-handoff draft in the source Chat composer.");
            }
            throw new Error(`Could not inject handoff prompt: ${inserted.reason ?? "composer remained empty"}`);
        }
        const sendJavascript = `(() => {
      const decode = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
      const normalizeOwnedDraft = (text) => Array.from(text).filter((char) => char.trim() !== '').join('');
      const target = decode('${encoded}').trim();
      const composer = document.querySelector('#prompt-textarea[contenteditable="true"]');
      if (!composer) return 'WAIT_COMPOSER';
      const current = (composer.innerText || composer.textContent || '').trim();
      if (normalizeOwnedDraft(current) !== normalizeOwnedDraft(target)) return 'DRAFT_CHANGED';
      // A newly opened Chat can expose the editor DOM before its React/Lexical input
      // listeners are fully hydrated. Re-emitting the same input is idempotent and
      // lets the application synchronize the already-owned draft once it is ready.
      composer.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:null}));
      const send = document.querySelector('button[data-testid="send-button"]');
      if (!send || send.disabled) return 'WAIT_SEND';
      send.click();
      return 'SENT';
    })()`;
        for (let attempt = 0; attempt < 40; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, sendJavascript), 5_000);
            if (state === "SENT")
                return;
            if (state === "DRAFT_CHANGED") {
                throw new Error("Refusing to submit because the owned Chat draft changed before send readiness.");
            }
            await sleep(500);
        }
        throw new Error("Could not submit handoff prompt: send button did not become ready within the bounded 20-second submit window.");
    }
    async renameConversation(handle, title) {
        const before = await this.snapshot(handle);
        const conversationId = parseOrdinaryChatConversationId(before.url);
        const openMenu = `(() => {
      const trigger = document.querySelector('button[data-conversation-options-trigger="${conversationId}"]');
      if (!trigger) return 'MISSING_TRIGGER';
      trigger.click();
      return 'OPENED';
    })()`;
        const opened = await runAppleScript(targetTabScript(handle, openMenu));
        if (opened !== "OPENED")
            throw new Error("Could not open the candidate Chat sidebar options menu for renaming.");
        let renameClicked = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, `(() => {
        const visible = (element) => Boolean(element && element.getClientRects().length);
        const item = [...document.querySelectorAll('[role="menuitem"], [data-radix-collection-item]')]
          .filter(visible)
          .find((element) => /^(重命名|Rename)$/i.test((element.innerText || element.textContent || '').trim()));
        if (!item) return 'WAIT';
        item.click();
        return 'CLICKED';
      })()`));
            if (state === "CLICKED") {
                renameClicked = true;
                break;
            }
            await sleep(100);
        }
        if (!renameClicked)
            throw new Error("Rename action was not found in the candidate Chat sidebar menu.");
        const encoded = Buffer.from(title, "utf8").toString("base64");
        let submitted = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, `(() => {
        const input = document.querySelector('input[name="title-editor"]');
        if (!input) return 'WAIT';
        const decode = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) return 'NO_SETTER';
        setter.call(input, decode('${encoded}'));
        input.dispatchEvent(new Event('input', {bubbles:true}));
        input.dispatchEvent(new Event('change', {bubbles:true}));
        input.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', code:'Enter', keyCode:13, which:13, bubbles:true}));
        return 'SUBMITTED';
      })()`));
            if (state === "SUBMITTED") {
                submitted = true;
                break;
            }
            if (state === "NO_SETTER")
                throw new Error("Browser title editor did not expose a writable value setter.");
            await sleep(100);
        }
        if (!submitted)
            throw new Error("Candidate Chat title editor did not become ready.");
        for (let attempt = 0; attempt < 30; attempt += 1) {
            const snapshot = await this.snapshot(handle);
            const sidebarTitle = await runAppleScript(targetTabScript(handle, `(() => {
        const link = document.querySelector('a[href="/c/${conversationId}"]');
        return (link?.innerText || link?.textContent || '').trim();
      })()`));
            if (snapshot.title === title && sidebarTitle === title)
                return snapshot;
            await sleep(100);
        }
        throw new Error(`Candidate Chat rename did not persist expected title: ${title}`);
    }
    async deleteConversation(handle) {
        const before = await this.snapshot(handle);
        const conversationId = parseOrdinaryChatConversationId(before.url);
        const opened = await runAppleScript(targetTabScript(handle, `(() => {
      const button = document.querySelector('button[data-testid="conversation-options-button"]');
      if (!button) return 'MISSING_OPTIONS';
      button.click();
      return 'OPENED';
    })()`));
        if (opened !== "OPENED")
            throw new Error("Could not open the candidate Chat options menu for deletion.");
        let deleteClicked = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, `(() => {
        const visible = (element) => Boolean(element && element.getClientRects().length);
        const item = [...document.querySelectorAll('[data-testid="delete-chat-menu-item"], [role="menuitem"], [data-radix-collection-item]')]
          .filter(visible)
          .find((element) => /^(删除|Delete)$/i.test((element.innerText || element.textContent || '').trim()));
        if (!item) return 'WAIT';
        item.click();
        return 'CLICKED';
      })()`));
            if (state === "CLICKED") {
                deleteClicked = true;
                break;
            }
            await sleep(100);
        }
        if (!deleteClicked)
            throw new Error("Delete action was not found in the candidate Chat options menu.");
        let confirmed = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, `(() => {
        const button = document.querySelector('button[data-testid="delete-conversation-confirm-button"]');
        if (!button) return 'WAIT';
        button.click();
        return 'CONFIRMED';
      })()`));
            if (state === "CONFIRMED") {
                confirmed = true;
                break;
            }
            await sleep(100);
        }
        if (!confirmed)
            throw new Error("Candidate Chat delete confirmation did not appear.");
        for (let attempt = 0; attempt < 30; attempt += 1) {
            try {
                const snapshot = await this.snapshot(handle);
                if (snapshot.url !== `${CHATGPT_ORIGIN}/c/${conversationId}`)
                    return;
            }
            catch {
                return;
            }
            await sleep(100);
        }
        throw new Error("Candidate Chat delete confirmation was sent but the conversation remained open.");
    }
    async openOrdinaryChat(conversationId) {
        if (!/^[A-Za-z0-9-]+$/.test(conversationId)) {
            throw new Error("Refusing to reopen an invalid Chat conversation identity.");
        }
        const raw = await runAppleScript([
            'tell application "Google Chrome"',
            'if (count windows) is 0 then error "Google Chrome has no open window"',
            'set w to front window',
            'set oldActiveTabIndex to active tab index of w',
            `set t to make new tab at end of tabs of w with properties {URL:${appleScriptString(`${CHATGPT_ORIGIN}/c/${conversationId}`)}}`,
            'try',
            'set active tab index of w to oldActiveTabIndex',
            'end try',
            'set out to ((id of w) as text) & "|" & ((id of t) as text)',
            'return out',
            'end tell',
        ]);
        const [windowIdText, tabIdText] = raw.split("|");
        const windowId = Number.parseInt(windowIdText ?? "", 10);
        const tabId = Number.parseInt(tabIdText ?? "", 10);
        if (!Number.isInteger(windowId) || !Number.isInteger(tabId)) {
            throw new Error("Chrome did not return a stable window/tab identity while reopening the supervised Chat.");
        }
        const handle = { windowId, tabId, createdAt: new Date().toISOString() };
        try {
            await this.waitForComposer(handle);
            const snapshot = await this.monitorSnapshot(handle);
            const reopenedConversationId = parseOrdinaryChatConversationId(snapshot.url);
            if (reopenedConversationId !== conversationId) {
                throw new Error(`Reopened Chat identity mismatch: expected ${conversationId}, got ${reopenedConversationId}.`);
            }
            return { ...snapshot, handle, conversationId: reopenedConversationId };
        }
        catch (error) {
            await this.close(handle).catch(() => undefined);
            throw error;
        }
    }
    async activate(handle) {
        await runAppleScript([
            'tell application "Google Chrome"',
            `set targetWindow to first window whose id is ${handle.windowId}`,
            'set targetIndex to 0',
            'repeat with i from 1 to count tabs of targetWindow',
            'set currentId to (id of tab i of targetWindow) as integer',
            `if currentId = ${handle.tabId} then set targetIndex to i`,
            'end repeat',
            'if targetIndex is 0 then error "target tab not found"',
            'set active tab index of targetWindow to targetIndex',
            'set index of targetWindow to 1',
            'activate',
            'end tell',
        ]);
    }
    async activeOrdinaryChat() {
        if (!(await isChromeRunning()))
            return undefined;
        const raw = await runAppleScript([
            'tell application "Google Chrome"',
            'if (count windows) is 0 then return ""',
            'set w to front window',
            'set t to active tab of w',
            'set u to URL of t',
            `if u does not start with ${appleScriptString(`${CHATGPT_ORIGIN}/c/`)} then return ""`,
            'return ((id of w) as text) & "|" & ((id of t) as text)',
            'end tell',
        ]);
        if (!raw)
            return undefined;
        const [windowIdText, tabIdText] = raw.split("|");
        const windowId = Number.parseInt(windowIdText ?? "", 10);
        const tabId = Number.parseInt(tabIdText ?? "", 10);
        if (!Number.isInteger(windowId) || !Number.isInteger(tabId))
            return undefined;
        const handle = { windowId, tabId, createdAt: new Date().toISOString() };
        const snapshot = await this.monitorSnapshot(handle);
        return {
            ...snapshot,
            handle,
            conversationId: parseOrdinaryChatConversationId(snapshot.url),
        };
    }
    async listOrdinaryChats() {
        if (!(await isChromeRunning()))
            return [];
        const raw = await runAppleScript([
            'tell application "Google Chrome"',
            'if (count windows) is 0 then return ""',
            'set out to ""',
            'repeat with w in windows',
            'repeat with t in tabs of w',
            'set u to URL of t',
            `if u starts with ${appleScriptString(`${CHATGPT_ORIGIN}/c/`)} then set out to out & ((id of w) as text) & "|" & ((id of t) as text) & linefeed`,
            'end repeat',
            'end repeat',
            'return out',
            'end tell',
        ]);
        const handles = raw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
            .flatMap((line) => {
            const [windowIdText, tabIdText] = line.split("|");
            const windowId = Number.parseInt(windowIdText ?? "", 10);
            const tabId = Number.parseInt(tabIdText ?? "", 10);
            return Number.isInteger(windowId) && Number.isInteger(tabId)
                ? [{ windowId, tabId, createdAt: new Date().toISOString() }]
                : [];
        });
        const chats = [];
        for (const handle of handles) {
            try {
                const snapshot = await this.monitorSnapshot(handle);
                chats.push({
                    ...snapshot,
                    handle,
                    conversationId: parseOrdinaryChatConversationId(snapshot.url),
                });
            }
            catch {
                // A tab may close or navigate while a low-frequency scan is running.
            }
        }
        return chats;
    }
    async findOrdinaryChatsByUserMessageMarker(marker) {
        const needle = marker.trim();
        if (!needle)
            return [];
        const chats = await this.listOrdinaryChats();
        const encoded = Buffer.from(needle, "utf8").toString("base64");
        const matches = [];
        for (const chat of chats) {
            try {
                const javascript = `(() => {
          const needle = new TextDecoder().decode(Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0)));
          const userMessages = [...document.querySelectorAll('[data-message-author-role="user"]')]
            .map((node) => (node.innerText ?? node.textContent ?? '').trim());
          return userMessages.some((text) => text.includes(needle)) ? 'MATCH' : 'MISS';
        })()`;
                const result = await runAppleScript(targetTabScript(chat.handle, javascript), 5_000);
                if (result === "MATCH")
                    matches.push(chat);
            }
            catch {
                // Tabs can disappear while performing the one-time authorization scan.
            }
        }
        return matches;
    }
    async hasUserMessageMarkerInConversation(conversationId, marker) {
        const needle = marker.trim();
        const expectedConversationId = conversationId.trim();
        if (!needle || !/^[A-Za-z0-9-]{1,160}$/.test(expectedConversationId))
            return false;
        const chats = await this.listOrdinaryChats();
        if (chats.length === 0)
            return false;
        const contextChat = chats.find((chat) => chat.conversationId === expectedConversationId) ?? chats[0];
        const encodedNeedle = Buffer.from(needle, "utf8").toString("base64");
        const encodedConversationId = Buffer.from(expectedConversationId, "utf8").toString("base64");
        const javascript = `(() => {
      const decode = (value) => new TextDecoder().decode(Uint8Array.from(atob(value), c => c.charCodeAt(0)));
      const needle = decode('${encodedNeedle}');
      const expectedConversationId = decode('${encodedConversationId}');
      const contextConversationId = location.pathname.match(/^\\/c\\/([^/?#]+)$/)?.[1] ?? '';
      if (contextConversationId === expectedConversationId) {
        const visibleUserMessages = [...document.querySelectorAll('[data-message-author-role="user"]')]
          .map((node) => (node.innerText ?? node.textContent ?? '').trim());
        if (visibleUserMessages.some((text) => text.includes(needle))) return 'MATCH';
      }
      try {
        const sessionRequest = new XMLHttpRequest();
        sessionRequest.open('GET', '/api/auth/session', false);
        sessionRequest.send(null);
        if (sessionRequest.status !== 200) return 'UNAVAILABLE';
        const session = JSON.parse(sessionRequest.responseText);
        const accessToken = typeof session?.accessToken === 'string' ? session.accessToken : '';
        const accountId = typeof session?.account?.id === 'string' ? session.account.id : '';
        if (!accessToken) return 'UNAVAILABLE';
        const request = new XMLHttpRequest();
        request.open('GET', '/backend-api/conversation/' + encodeURIComponent(expectedConversationId), false);
        request.setRequestHeader('Authorization', 'Bearer ' + accessToken);
        if (accountId) request.setRequestHeader('ChatGPT-Account-Id', accountId);
        request.send(null);
        if (request.status !== 200) return 'UNAVAILABLE';
        const payload = JSON.parse(request.responseText);
        const payloadConversationId = typeof payload?.id === 'string'
          ? payload.id
          : typeof payload?.conversation_id === 'string'
            ? payload.conversation_id
            : '';
        if (payloadConversationId !== expectedConversationId) return 'MISS';
        const mapping = payload && typeof payload.mapping === 'object' ? Object.values(payload.mapping) : [];
        for (const entry of mapping) {
          const message = entry?.message;
          if (message?.author?.role !== 'user') continue;
          const parts = Array.isArray(message?.content?.parts) ? message.content.parts : [];
          const text = parts.filter((part) => typeof part === 'string').join('\\n');
          if (text.includes(needle)) return 'MATCH';
        }
        return 'MISS';
      } catch {
        return 'UNAVAILABLE';
      }
    })()`;
        try {
            const result = await runAppleScript(targetTabScript(contextChat.handle, javascript), 8_000);
            return result === "MATCH";
        }
        catch {
            return false;
        }
    }
    async waitForMarker(handle, marker, options = {}) {
        const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
        const startedAt = Date.now();
        const deadline = startedAt + timeoutMs;
        const hardDeadline = deadline + (timeoutMs >= 30_000 ? RESPONSE_ACTIVITY_EXTENSION_MS : 0);
        let lastSnapshot;
        let observation = {};
        let stopReason = "deadline";
        while (Date.now() < hardDeadline) {
            lastSnapshot = await this.markerSnapshot(handle);
            const observedAt = Date.now();
            const progress = observeMarkerProgress(lastSnapshot, marker, observation, observedAt);
            observation = progress.state;
            if (progress.complete) {
                const evidenceStart = Math.max(0, progress.markerIndex - MAX_EVIDENCE_CHARS);
                const evidence = lastSnapshot.bodyText.slice(evidenceStart, progress.markerIndex + marker.length).trim();
                const conversationId = parseOrdinaryChatConversationId(lastSnapshot.url);
                return { ...lastSnapshot, marker, evidence, conversationId };
            }
            if (responseLooksConcluded(lastSnapshot, observation, startedAt, observedAt)) {
                stopReason = "response_concluded";
                break;
            }
            if (observedAt >= deadline
                && !lastSnapshot.generating
                && observedAt - (observation.lastActivityAt ?? startedAt) >= RESPONSE_QUIET_MS) {
                stopReason = "quiet_timeout";
                break;
            }
            await sleep(pollMs);
        }
        const detail = lastSnapshot
            ? ` Last URL=${lastSnapshot.url}; generating=${lastSnapshot.generating}.`
            : " No candidate page snapshot was available.";
        throw new Error(`Timed out waiting for candidate takeover marker. reason=${stopReason}.${detail}`);
    }
    async interrupt(handle) {
        const state = await runAppleScript(targetTabScript(handle, `(() => {
      const stop = document.querySelector('button[data-testid="stop-button"]');
      if (!stop) return 'IDLE';
      stop.click();
      return 'INTERRUPTED';
    })()`), 5_000);
        if (state === "IDLE")
            return;
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            const snapshot = await this.markerSnapshot(handle);
            if (!snapshot.generating)
                return;
            await sleep(250);
        }
        throw new Error("Supervised Chat stop control was sent but generation did not stop.");
    }
    async reload(handle) {
        await runAppleScript([
            'tell application "Google Chrome"',
            `tell window id ${handle.windowId}`,
            `reload tab id ${handle.tabId}`,
            "end tell",
            "end tell",
        ], 8_000);
        await sleep(2_000);
    }
    async archive(handle) {
        const before = await this.snapshot(handle);
        const conversationId = parseOrdinaryChatConversationId(before.url);
        const openState = await runAppleScript(targetTabScript(handle, `(() => {
      const button = document.querySelector('button[data-testid="conversation-options-button"]');
      if (!button) return 'MISSING_OPTIONS';
      button.click();
      return 'OPENED';
    })()`));
        if (openState !== "OPENED") {
            throw new Error("Could not open the source Chat conversation options menu for archiving.");
        }
        let clicked = false;
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const state = await runAppleScript(targetTabScript(handle, `(() => {
        const visible = (element) => Boolean(element && element.getClientRects().length);
        const candidates = [...document.querySelectorAll('[role="menuitem"], [data-radix-collection-item], button')]
          .filter(visible);
        const item = candidates.find((element) => {
          const text = (element.innerText || element.textContent || '').trim();
          const aria = (element.getAttribute('aria-label') || '').trim();
          return /^(归档|Archive)(聊天|对话| chat| conversation)?$/i.test(text)
            || /^(归档|Archive)(聊天|对话| chat| conversation)?$/i.test(aria);
        });
        if (!item) return 'WAIT';
        item.click();
        return 'CLICKED';
      })()`));
            if (state === "CLICKED") {
                clicked = true;
                break;
            }
            await sleep(100);
        }
        if (!clicked)
            throw new Error("Archive action was not found in the source Chat options menu.");
        for (let attempt = 0; attempt < 8; attempt += 1) {
            await sleep(attempt === 0 ? 500 : 400);
            const verify = await runAppleScript(targetTabScript(handle, `(() => {
        const path = location.pathname;
        if (path !== '/c/${conversationId}') return JSON.stringify({ok:true, reason:'navigated'});
        const button = document.querySelector('button[data-testid="conversation-options-button"]');
        if (!button) return JSON.stringify({ok:true, reason:'conversation-options-gone'});
        button.click();
        return JSON.stringify({ok:false, reason:'inspect-menu'});
      })()`));
            const first = decodeJson(verify, "archive verification");
            if (first.ok)
                return;
            await sleep(150);
            const menuVerify = await runAppleScript(targetTabScript(handle, `(() => {
        const visible = (element) => Boolean(element && element.getClientRects().length);
        const candidates = [...document.querySelectorAll('[role="menuitem"], [data-radix-collection-item], button')]
          .filter(visible);
        const found = candidates.some((element) => {
          const text = (element.innerText || element.textContent || '').trim();
          const aria = (element.getAttribute('aria-label') || '').trim();
          return /^(取消归档|Unarchive)(聊天|对话| chat| conversation)?$/i.test(text)
            || /^(取消归档|Unarchive)(聊天|对话| chat| conversation)?$/i.test(aria);
        });
        document.body.click();
        return found ? 'ARCHIVED' : 'UNVERIFIED';
      })()`));
            if (menuVerify === "ARCHIVED")
                return;
        }
        throw new Error("Archive click was sent but the source Chat could not be verified as archived after bounded resync checks.");
    }
    async close(handle) {
        try {
            await runAppleScript([
                'tell application "Google Chrome"',
                `set targetWindow to first window whose id is ${handle.windowId}`,
                'set targetIndex to 0',
                'repeat with i from 1 to count tabs of targetWindow',
                'set currentId to (id of tab i of targetWindow) as integer',
                `if currentId = ${handle.tabId} then set targetIndex to i`,
                'end repeat',
                'if targetIndex is not 0 then close tab targetIndex of targetWindow',
                'end tell',
            ]);
        }
        catch {
            // Rollback/final cleanup is best-effort. Never touch another tab when the owned tab vanished.
        }
    }
    async waitForComposer(handle) {
        const deadline = Date.now() + 45_000;
        while (Date.now() < deadline) {
            const javascript = `JSON.stringify({
        ready: document.readyState,
        url: location.href,
        composer: Boolean(document.querySelector('#prompt-textarea[contenteditable="true"]'))
      })`;
            const raw = await runAppleScript(targetTabScript(handle, javascript));
            const state = decodeJson(raw, "candidate page readiness");
            if (state.url.startsWith(CHATGPT_ORIGIN) && state.ready === "complete" && state.composer)
                return;
            await sleep(500);
        }
        throw new Error("New ordinary Chat tab loaded but its composer did not become ready.");
    }
    async markerSnapshot(handle) {
        const javascript = `JSON.stringify({
      url: location.href,
      title: document.title,
      ...(() => {
        const text = (node) => node.innerText ?? node.textContent ?? '';
        const assistants = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
        const turns = [...document.querySelectorAll('[data-testid*="conversation-turn"]')];
        return {
          recentAssistantTexts: assistants.slice(-2).map(text),
          recentTurnTexts: turns.slice(-4).map(text),
          turnTextLengths: turns.map((node) => text(node).length),
        };
      })(),
      generating: Boolean(document.querySelector('button[data-testid="stop-button"]')),
      composerReady: Boolean(document.querySelector('#prompt-textarea[contenteditable="true"]')),
      connectionInterrupted: /连接已中断|正在等待完整回复|connection interrupted|waiting for (?:the )?complete response/i.test(document.body?.innerText ?? ''),
      conversationFetchStatus: (() => {
        const id = location.pathname.match(/^\\/c\\/([^/?#]+)/)?.[1];
        if (!id) return 0;
        const expectedPath = '/backend-api/conversation/' + id;
        const entries = performance.getEntriesByType('resource').filter((entry) => {
          try { return new URL(entry.name).pathname === expectedPath; } catch { return false; }
        });
        return entries.at(-1)?.responseStatus ?? 0;
      })()
    })`;
        const raw = await runAppleScript(targetTabScript(handle, javascript), 5_000);
        const payload = decodeJson(raw, "handoff marker snapshot");
        return normalizeBrowserSnapshot(projectConversationActivity(payload));
    }
    async monitorSnapshot(handle) {
        const javascript = `JSON.stringify({
      url: location.href,
      title: document.title,
      bodyText: '',
      generating: Boolean(document.querySelector('button[data-testid="stop-button"]')),
      promptRailCount: document.querySelectorAll('button[aria-label^="Prompt "]').length,
      renderedTurnCount: document.querySelectorAll('[data-testid*="conversation-turn"]').length,
      latestUserMessage: (() => {
        const nodes = [...document.querySelectorAll('[data-message-author-role="user"]')];
        const node = nodes.at(-1);
        return (node?.innerText ?? node?.textContent ?? '').trim();
      })(),
      userMessageCount: document.querySelectorAll('[data-message-author-role="user"]').length,
      latestMessageRole: (() => {
        const nodes = [...document.querySelectorAll('[data-message-author-role]')];
        const role = nodes.at(-1)?.getAttribute('data-message-author-role');
        return role === 'user' || role === 'assistant' ? role : undefined;
      })(),
      composerReady: Boolean(document.querySelector('#prompt-textarea[contenteditable="true"]')),
      connectionInterrupted: /连接已中断|正在等待完整回复|connection interrupted|waiting for (?:the )?complete response/i.test(document.body?.innerText ?? ''),
      conversationFetchStatus: (() => {
        const id = location.pathname.match(/^\\/c\\/([^/?#]+)/)?.[1];
        if (!id) return 0;
        const expectedPath = '/backend-api/conversation/' + id;
        const entries = performance.getEntriesByType('resource').filter((entry) => {
          try { return new URL(entry.name).pathname === expectedPath; } catch { return false; }
        });
        return entries.at(-1)?.responseStatus ?? 0;
      })()
    })`;
        const raw = await runAppleScript(targetTabScript(handle, javascript), 3_000);
        return normalizeBrowserSnapshot(decodeJson(raw, "Chat monitor snapshot"));
    }
    async snapshot(handle) {
        const javascript = `JSON.stringify({
      url: location.href,
      title: document.title,
      ...(() => {
        const text = (node) => node.innerText ?? node.textContent ?? '';
        const assistants = [...document.querySelectorAll('[data-message-author-role="assistant"]')];
        const turns = [...document.querySelectorAll('[data-testid*="conversation-turn"]')];
        return {
          recentAssistantTexts: assistants.slice(-2).map(text),
          recentTurnTexts: turns.slice(-4).map(text),
          turnTextLengths: turns.map((node) => text(node).length),
        };
      })(),
      generating: Boolean(document.querySelector('button[data-testid="stop-button"]')),
      promptRailCount: document.querySelectorAll('button[aria-label^="Prompt "]').length,
      latestUserMessage: (() => {
        const nodes = [...document.querySelectorAll('[data-message-author-role="user"]')];
        const node = nodes.at(-1);
        return (node?.innerText ?? node?.textContent ?? '').trim();
      })(),
      userMessageCount: document.querySelectorAll('[data-message-author-role="user"]').length,
      latestMessageRole: (() => {
        const nodes = [...document.querySelectorAll('[data-message-author-role]')];
        const role = nodes.at(-1)?.getAttribute('data-message-author-role');
        return role === 'user' || role === 'assistant' ? role : undefined;
      })(),
      composerReady: Boolean(document.querySelector('#prompt-textarea[contenteditable="true"]')),
      connectionInterrupted: /连接已中断|正在等待完整回复|connection interrupted|waiting for (?:the )?complete response/i.test(document.body?.innerText ?? ''),
      conversationFetchStatus: (() => {
        const id = location.pathname.match(/^\\/c\\/([^/?#]+)/)?.[1];
        if (!id) return 0;
        const expectedPath = '/backend-api/conversation/' + id;
        const entries = performance.getEntriesByType('resource').filter((entry) => {
          try { return new URL(entry.name).pathname === expectedPath; } catch { return false; }
        });
        return entries.at(-1)?.responseStatus ?? 0;
      })()
    })`;
        const raw = await runAppleScript(targetTabScript(handle, javascript), 8_000);
        const payload = decodeJson(raw, "candidate page snapshot");
        return normalizeBrowserSnapshot(projectConversationActivity(payload));
    }
}
export function createHandoffNonce() {
    return randomUUID().replaceAll("-", "");
}
