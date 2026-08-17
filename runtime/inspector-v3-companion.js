import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ChromeAppleScriptHandoffDriver } from "./chat-handoff-browser-driver.js";
import { readInspectorV3HandoffReplacement } from "./chrome-inspector-v3-browser-driver.js";
import { ExistingBarkHumanAttentionNotifier, DurableHumanAttentionNotifier, MacOSNotificationHumanAttentionNotifier, } from "./human-attention-notifier.js";
import { INSPECTOR_V3_RECONCILE_INTERVAL_MS, InspectorV3, } from "./inspector-v3.js";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 18_767;
const MAX_BODY_BYTES = 64 * 1024;
function json(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type",
        "access-control-allow-methods": "GET,POST,OPTIONS",
    });
    res.end(body);
}
function isLoopback(address) {
    return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > MAX_BODY_BYTES)
            throw new Error("INSPECTOR_V3_BODY_TOO_LARGE");
        chunks.push(buffer);
    }
    if (chunks.length === 0)
        return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("INSPECTOR_V3_INVALID_JSON");
    return parsed;
}
function statusCodeForError(error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/ALREADY_ATTACHED|NOT_ATTACHED|USER_MESSAGE_NOT_VISIBLE/iu.test(message))
        return 409;
    if (/INVALID|MISSING|BODY_TOO_LARGE/iu.test(message))
        return 400;
    return 500;
}
export async function createInspectorV3Companion(options) {
    const host = options.host ?? DEFAULT_HOST;
    const requestedPort = options.port ?? DEFAULT_PORT;
    const intervalMs = options.reconcileIntervalMs ?? INSPECTOR_V3_RECONCILE_INTERVAL_MS;
    const log = options.log ?? (() => undefined);
    let timer;
    let closed = false;
    let scheduleSerial = Promise.resolve();
    const schedule = () => {
        scheduleSerial = scheduleSerial.then(async () => {
            if (closed)
                return;
            const status = await options.inspector.status();
            if (status.state === "idle") {
                if (timer)
                    clearTimeout(timer);
                timer = undefined;
                return;
            }
            if (timer)
                return;
            timer = setTimeout(() => {
                timer = undefined;
                void options.inspector.reconcile()
                    .catch((error) => log(`reconcile failed: ${error instanceof Error ? error.message : String(error)}`))
                    .finally(schedule);
            }, intervalMs);
            timer.unref?.();
        }).catch((error) => log(`schedule failed: ${error instanceof Error ? error.message : String(error)}`));
    };
    const server = createServer(async (req, res) => {
        try {
            if (!isLoopback(req.socket.remoteAddress)) {
                json(res, 403, { ok: false, error: "loopback_only" });
                return;
            }
            if (req.method === "OPTIONS") {
                json(res, 204, {});
                return;
            }
            const url = new URL(req.url ?? "/", `http://${host}`);
            if (req.method === "GET" && url.pathname === "/healthz") {
                json(res, 200, { ok: true, name: "inspector-v3-companion" });
                return;
            }
            if (req.method === "GET" && url.pathname === "/inspector-v3/status") {
                const conversationId = url.searchParams.get("conversationId")?.trim() || undefined;
                json(res, 200, { ok: true, inspectorV3: await options.inspector.status(conversationId) });
                return;
            }
            if (req.method === "POST" && url.pathname === "/inspector-v3/toggle") {
                const body = await readJsonBody(req);
                const conversationId = String(body.conversationId ?? "").trim();
                const enabled = body.enabled === true;
                if (!conversationId)
                    throw new Error("INSPECTOR_V3_MISSING_CONVERSATION_ID");
                if (enabled) {
                    const task = await options.inspector.attach(conversationId);
                    schedule();
                    json(res, 200, { ok: true, state: task.lifecycle, taskId: task.taskId });
                }
                else {
                    const result = await options.inspector.detach(conversationId);
                    schedule();
                    json(res, 200, { ok: true, ...result });
                }
                return;
            }
            if (req.method === "POST" && url.pathname === "/inspector-v3/event") {
                const body = await readJsonBody(req);
                const conversationId = String(body.conversationId ?? "").trim();
                const type = String(body.type ?? "");
                const text = String(body.text ?? "");
                if (!conversationId || type !== "user_message" || !text.trim())
                    throw new Error("INSPECTOR_V3_INVALID_EVENT");
                const task = await options.inspector.recordUserMessage(conversationId, text);
                schedule();
                json(res, 200, { ok: true, state: task.lifecycle, taskId: task.taskId });
                return;
            }
            json(res, 404, { ok: false, error: "not_found" });
        }
        catch (error) {
            json(res, statusCodeForError(error), {
                ok: false,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    });
    await options.inspector.initialize();
    await new Promise((resolve, reject) => {
        const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
        };
        const onListening = () => {
            server.off("error", onError);
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(requestedPort, host);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : requestedPort;
    schedule();
    return {
        server,
        host,
        port,
        async close() {
            closed = true;
            if (timer)
                clearTimeout(timer);
            timer = undefined;
            await options.inspector.close();
            await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        },
    };
}
function defaultStateDir() {
    return process.env.INSPECTOR_V3_STATE_DIR?.trim()
        || join(homedir(), "Library", "Application Support", "InspectorV3", "state");
}
function defaultHumanAttentionNotifier(stateDir) {
    const scriptPath = process.env.INSPECTOR_V3_BARK_SCRIPT?.trim()
        || join(homedir(), "Library", "Scripts", "wechat_bark_db_forwarder.py");
    const inner = existsSync(scriptPath)
        ? new ExistingBarkHumanAttentionNotifier({ scriptPath })
        : new MacOSNotificationHumanAttentionNotifier();
    return new DurableHumanAttentionNotifier(stateDir, inner);
}
export async function runInspectorV3Companion() {
    if (process.platform !== "darwin")
        throw new Error("监察官V3版 Companion 当前只支持 macOS + Google Chrome。");
    const stateDir = defaultStateDir();
    const notifier = defaultHumanAttentionNotifier(stateDir);
    if (notifier instanceof DurableHumanAttentionNotifier)
        await notifier.start();
    const inspector = new InspectorV3({
        stateDir,
        browser: new ChromeAppleScriptHandoffDriver(),
        humanAttentionNotifier: notifier,
        resolveHandoffReplacement: (conversationId) => readInspectorV3HandoffReplacement(stateDir, conversationId),
    });
    const host = process.env.INSPECTOR_V3_HOST?.trim() || DEFAULT_HOST;
    const port = Number(process.env.INSPECTOR_V3_PORT || DEFAULT_PORT);
    const companion = await createInspectorV3Companion({
        inspector,
        host,
        port,
        log: (message) => console.error(`[监察官V3版] ${message}`),
    });
    console.log(`监察官V3版 Companion listening on http://${companion.host}:${companion.port}`);
    const shutdown = async () => {
        await companion.close().catch(() => undefined);
        process.exit(0);
    };
    process.once("SIGTERM", () => void shutdown());
    process.once("SIGINT", () => void shutdown());
}
function isDirectInvocation() {
    if (!process.argv[1])
        return false;
    try {
        return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
}
if (isDirectInvocation()) {
    void runInspectorV3Companion().catch((error) => {
        console.error(error instanceof Error ? error.stack ?? error.message : String(error));
        process.exitCode = 1;
    });
}
