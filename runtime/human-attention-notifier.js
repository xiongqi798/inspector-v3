import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
function invokeExistingPushBark(scriptPath, text) {
    const python = "/usr/bin/python3";
    const code = [
        "import runpy, sys",
        "ns = runpy.run_path(sys.argv[1], run_name='__inspector_v3_bark__')",
        "fn = ns.get('push_bark')",
        "if not callable(fn):",
        "    raise RuntimeError('push_bark is unavailable')",
        "fn(sys.argv[2])",
    ].join("\n");
    return new Promise((resolve, reject) => {
        execFile(python, ["-c", code, scriptPath, text], { timeout: 15_000, encoding: "utf8", maxBuffer: 256 * 1024 }, (error) => {
            if (error) {
                reject(new Error(`Existing push_bark invocation failed: ${error.message}`));
                return;
            }
            resolve();
        });
    });
}
export class ExistingBarkHumanAttentionNotifier {
    scriptPath;
    invokePushBark;
    constructor(options = {}) {
        this.scriptPath = options.scriptPath
            ?? join(homedir(), "Library", "Scripts", "wechat_bark_db_forwarder.py");
        this.invokePushBark = options.invokePushBark ?? invokeExistingPushBark;
    }
    async notify(notice) {
        const text = [notice.title.trim(), notice.body.trim()]
            .filter(Boolean)
            .join("\n")
            .slice(0, 900);
        await this.invokePushBark(this.scriptPath, text);
    }
}
export class MacOSNotificationHumanAttentionNotifier {
    async notify(notice) {
        const title = notice.title.trim().slice(0, 120) || "监察官V3版";
        const body = notice.body.trim().slice(0, 700);
        await new Promise((resolve, reject) => {
            execFile("/usr/bin/osascript", [
                "-e", "on run argv",
                "-e", "display notification (item 2 of argv) with title (item 1 of argv)",
                "-e", "end run",
                "--",
                title,
                body,
            ], { timeout: 10_000, encoding: "utf8", maxBuffer: 64 * 1024 }, (error) => error ? reject(error) : resolve());
        });
    }
}
export function defaultHumanAttentionStateDir(env = process.env) {
    const configured = env.DEVSPACE_STATE_DIR?.trim();
    if (configured)
        return configured;
    if (process.platform === "darwin") {
        return join(homedir(), "Library", "Application Support", "DevSpaceChatBridge", "state");
    }
    return join(homedir(), ".devspace", "state");
}
function noticeIdentity(notice) {
    const explicit = notice.dedupeKey?.trim();
    if (explicit)
        return explicit;
    return `content:${createHash("sha256")
        .update([notice.group ?? "", notice.title.trim(), notice.body.trim()].join("\u0000"))
        .digest("hex")}`;
}
export class DurableHumanAttentionNotifier {
    inner;
    outboxPath;
    attemptedPath;
    serial = Promise.resolve();
    constructor(stateDir, inner, _legacyRetryMs = 60_000) {
        this.inner = inner;
        this.outboxPath = join(stateDir, "human-attention", "outbox.json");
        this.attemptedPath = join(stateDir, "human-attention", "attempted.json");
    }
    async start() {
        await this.enqueue(async () => {
            const pending = await this.loadPending();
            if (pending.length === 0)
                return;
            const attempted = await this.loadAttempted();
            const known = new Set(attempted.map((item) => item.key));
            for (const item of pending) {
                const key = noticeIdentity(item.notice);
                if (known.has(key))
                    continue;
                known.add(key);
                attempted.push({ key, attemptedAt: new Date().toISOString() });
            }
            await this.saveAttempted(attempted.slice(-5_000));
            await this.savePending([]);
        });
    }
    async notify(notice) {
        await this.enqueue(async () => {
            const key = noticeIdentity(notice);
            const attempted = await this.loadAttempted();
            if (attempted.some((item) => item.key === key))
                return;
            // Mark before delivery. Human-attention notifications are deliberately
            // at-most-once per incident: a transport error must never create a retry loop.
            attempted.push({ key, attemptedAt: new Date().toISOString() });
            await this.saveAttempted(attempted.slice(-5_000));
            await this.savePending([]);
            try {
                await this.inner.notify(notice);
            }
            catch {
                // Best-effort only. Do not retry the same human-attention incident.
            }
        });
    }
    async pendingCount() {
        let count = 0;
        await this.enqueue(async () => { count = (await this.loadPending()).length; });
        return count;
    }
    enqueue(operation) {
        const next = this.serial.then(operation, operation);
        this.serial = next.catch(() => undefined);
        return next;
    }
    async loadPending() {
        try {
            const parsed = JSON.parse(await readFile(this.outboxPath, "utf8"));
            return Array.isArray(parsed) ? parsed : [];
        }
        catch (error) {
            const code = error.code;
            if (code === "ENOENT" || error instanceof SyntaxError)
                return [];
            throw error;
        }
    }
    async loadAttempted() {
        try {
            const parsed = JSON.parse(await readFile(this.attemptedPath, "utf8"));
            return Array.isArray(parsed) ? parsed : [];
        }
        catch (error) {
            const code = error.code;
            if (code === "ENOENT" || error instanceof SyntaxError)
                return [];
            throw error;
        }
    }
    async savePending(pending) {
        await this.atomicSave(this.outboxPath, pending);
    }
    async saveAttempted(attempted) {
        await this.atomicSave(this.attemptedPath, attempted);
    }
    async atomicSave(path, value) {
        await mkdir(dirname(path), { recursive: true });
        const tempPath = `${path}.tmp-${process.pid}`;
        await writeFile(tempPath, JSON.stringify(value, null, 2) + "\n", "utf8");
        await rename(tempPath, path);
    }
}
