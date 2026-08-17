import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
export const INSPECTOR_V3_RECONCILE_INTERVAL_MS = 60_000;
export const INSPECTOR_V3_SEMANTIC_AUDIT_INTERVAL_MS = 5 * 60_000;
export const INSPECTOR_V3_STALL_WINDOW_MS = 2 * 60_000;
export const INSPECTOR_V3_MAX_REVIEWER_WAKES_PER_CHAT = 12;
export const INSPECTOR_V3_GENERATION = "inspector-v3";
function iso(date) {
    return date.toISOString();
}
function parseDate(value) {
    const parsed = Date.parse(value ?? "");
    return Number.isFinite(parsed) ? parsed : 0;
}
function normalizeText(value) {
    return String(value ?? "").replace(/\s+/gu, " ").trim();
}
function compactText(value, max = 6_000) {
    const text = String(value ?? "").trim();
    if (text.length <= max)
        return text;
    return `${text.slice(0, Math.floor(max / 2))}\n…[中间省略 ${text.length - max} 字]…\n${text.slice(-Math.ceil(max / 2))}`;
}
function fingerprint(snapshot) {
    return createHash("sha256")
        .update([
        snapshot.bodyText ?? "",
        snapshot.generating ? "1" : "0",
        snapshot.latestMessageRole ?? "",
        snapshot.latestUserMessage ?? "",
    ].join("\u0000"))
        .digest("hex");
}
function assistantCueRequiresReview(text) {
    const value = text.slice(-8_000)
        .replace(/(?:没有|无|不存在|未遇到|无需)\s*(?:任何)?\s*(?:阻塞|BLOCKER|blocked|权限问题|权限不足|permission required)/giu, "")
        .replace(/(?:没有|尚未|还没|未)\s*(?:全部|完全)?\s*(?:完成|达到验收)/gu, "");
    return /(?:NEEDS_REVIEW_DECISION|需要(?:你|用户|额外)?(?:授权|权限|决定|选择)|权限不足|无法继续|不能继续|阻塞|BLOCKER|blocked|permission required|已全部完成|全部完成|项目完成|完成并(?:验证|测试)|等待验收|请验收|ready for review|READY_FOR_REVIEW)/iu.test(value);
}
function lastRequirementText(record) {
    return record.requirementUpdates.at(-1)?.text ?? record.primaryGoal ?? record.attachmentBaselineUserMessage;
}
function buildReviewerBootstrapPrompt(record) {
    return [
        "【监察官V3版｜后台监管初始化】",
        "你是后台轻量监管审阅 Chat，不是施工 Chat，也不是项目架构师。真正的需求理解、规划、技术路线、工具选择、普通排错、实现和测试全部由用户当前施工 Chat 自己完成。",
        "你的职责只有：收到本机 Bridge 的稀疏监管事件时，基于提供的短证据判断施工是否明显跑偏、是否真正卡死、是否需要用户权限/业务决定、或是否已经达到让用户验收的程度。",
        "禁止重新规划整个项目；禁止自行研究项目细节；证据不足时优先 CONTINUE 或用一句极短 STEER 让施工 Chat 自己补足。",
        "每次监管只能返回四种决定：CONTINUE / STEER / NEEDS_USER / READY。",
        `当前绑定施工 Chat：${record.constructionTitle || record.constructionConversationId}`,
        record.primaryGoal ? `用户原始目标：${compactText(record.primaryGoal, 4_000)}` : "用户原始目标尚未记录；等待施工 Chat 的下一条真实用户需求。",
        "只回复：监管规则已加载。",
    ].join("\n");
}
function buildReviewerEventPrompt(record, snapshot, reason) {
    const updates = record.requirementUpdates.slice(-6).map((item, index) => `${index + 1}. ${compactText(item.text, 1_200)}`);
    return [
        "【监察官V3版｜稀疏监管事件】",
        "你只做监督判断，不做项目规划、技术研究、实现分析或普通排错。施工 Chat 才是项目主要思考者。",
        "只根据下面的用户目标、最近需求更新和施工证据判断是否需要干预；不要把缺失细节补成自己的方案。",
        `EVENT: ${reason}`,
        `CONSTRUCTION_CHAT: ${record.constructionTitle || record.constructionConversationId}`,
        `PRIMARY_GOAL:\n${compactText(record.primaryGoal, 5_000)}`,
        updates.length ? `RECENT_USER_UPDATES:\n${updates.join("\n")}` : "RECENT_USER_UPDATES: none",
        `LATEST_CONSTRUCTION_EVIDENCE:\n${compactText(snapshot.bodyText, 6_000)}`,
        `LATEST_ROLE: ${snapshot.latestMessageRole ?? "unknown"}`,
        `GENERATING: ${snapshot.generating ? "yes" : "no"}`,
        `CONNECTION_INTERRUPTED: ${snapshot.connectionInterrupted ? "yes" : "no"}`,
        "第一行必须是以下四选一：DECISION: CONTINUE / STEER / NEEDS_USER / READY",
        "第二行写 REASON: 后跟一句简短理由。",
        "只有 STEER 或 NEEDS_USER 时第三行写 ACTION: 后跟一句具体动作。STEER 必须只纠偏，不替施工 Chat规划。",
        "READY 只表示已值得让用户亲自验收，不代表自动关闭监察官V3版。",
        "不要输出任何握手 marker；监管只依赖这次真实 assistant 回复本身。",
    ].join("\n");
}
function parseReviewerDecision(evidence) {
    const decisions = [...evidence.matchAll(/DECISION:\s*(CONTINUE|STEER|NEEDS_USER|READY)\b/giu)];
    const match = decisions.at(-1);
    if (!match) {
        return { decision: "CONTINUE", reason: "监管回复未提供可解析决定；为避免误改施工方向，本轮保持观察。" };
    }
    const tail = evidence.slice(match.index ?? 0);
    const reason = tail.match(/REASON:\s*([^\n]+)/iu)?.[1]?.trim() || "监管未提供额外理由。";
    const action = tail.match(/ACTION:\s*([^\n]+)/iu)?.[1]?.trim();
    return {
        decision: match[1].toUpperCase(),
        reason,
        ...(action ? { action } : {}),
    };
}
export class InspectorV3 {
    options;
    root;
    statePath;
    now;
    initialized;
    reconciling = false;
    reviewerPreparation;
    constructor(options) {
        this.options = options;
        this.root = join(options.stateDir, "inspector-v3");
        this.statePath = join(this.root, "state.json");
        this.now = options.now ?? (() => new Date());
    }
    initialize() {
        this.initialized ??= (async () => {
            const current = await this.load();
            if (!current?.task)
                return;
            if (current.version !== 3 || current.generation !== INSPECTOR_V3_GENERATION) {
                await rm(this.root, { recursive: true, force: true });
            }
        })();
        return this.initialized;
    }
    async attach(conversationId) {
        await this.initialize();
        const id = this.validateConversationId(conversationId);
        const existing = (await this.load())?.task;
        if (existing) {
            if (existing.constructionConversationId !== id) {
                throw new Error(`INSPECTOR_V3_ALREADY_ATTACHED: 当前已有施工 Chat 正在监管（${existing.constructionTitle || existing.constructionConversationId}）。请先在原施工 Chat 关闭监察官V3版。`);
            }
            return existing;
        }
        const chat = await this.requireExactOpenChat(id);
        const now = iso(this.now());
        const task = {
            version: 3,
            generation: INSPECTOR_V3_GENERATION,
            taskId: `iv3_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
            lifecycle: "armed",
            constructionConversationId: chat.conversationId,
            constructionHandle: chat.handle,
            constructionTitle: chat.title,
            attachmentBaselineUserMessage: chat.latestUserMessage,
            requirementUpdates: [],
            attachedAt: now,
            updatedAt: now,
            lastConstructionFingerprint: fingerprint(chat),
            lastConstructionActivityAt: now,
            localRecoveryCount: 0,
            reviewerWakeCount: 0,
            humanNoticeEpoch: 0,
            handoffGeneration: 0,
            hostScopeIds: [],
            notice: "监察官V3版已附着当前施工 Chat；施工 Chat 继续负责全部项目思考与执行。",
        };
        await this.save(task);
        return task;
    }
    async recordUserMessage(conversationId, text) {
        await this.initialize();
        const id = this.validateConversationId(conversationId);
        const message = text.trim();
        if (!message || message.length > 16_000)
            throw new Error("INSPECTOR_V3_INVALID_USER_MESSAGE");
        let task = await this.requireTask();
        if (task.constructionConversationId !== id) {
            throw new Error("INSPECTOR_V3_CONVERSATION_MISMATCH: user message came from a Chat that is not the attached construction Chat.");
        }
        const chat = await this.requireExactOpenChat(id);
        if (normalizeText(chat.latestUserMessage) !== normalizeText(message)) {
            throw new Error("INSPECTOR_V3_USER_MESSAGE_NOT_VISIBLE: the exact construction Chat has not exposed this user message yet.");
        }
        task = await this.applyUserMessage(task, message, chat);
        if (task.primaryGoal)
            this.prepareReviewerInBackground();
        return task;
    }
    async status(conversationId) {
        await this.initialize();
        const task = (await this.load())?.task;
        if (!task)
            return { state: "idle" };
        if (conversationId && task.constructionConversationId !== conversationId.trim())
            return { state: "idle" };
        return {
            state: task.lifecycle,
            taskId: task.taskId,
            constructionConversationId: task.constructionConversationId,
            constructionTitle: task.constructionTitle,
            reviewerConversationId: task.reviewerConversationId,
            notice: task.notice,
            attachedAt: task.attachedAt,
            updatedAt: task.updatedAt,
        };
    }
    async detach(conversationId) {
        await this.initialize();
        const id = this.validateConversationId(conversationId);
        const task = (await this.load())?.task;
        if (!task) {
            await rm(this.root, { recursive: true, force: true });
            return { state: "idle" };
        }
        if (task.constructionConversationId !== id) {
            throw new Error("INSPECTOR_V3_CONVERSATION_MISMATCH: only the attached construction Chat may switch 监察官V3版 off.");
        }
        await this.deleteInternalReviewerChat(task);
        await rm(this.root, { recursive: true, force: true });
        return { state: "idle", stoppedTaskId: task.taskId };
    }
    async bindHostScope(scopeId) {
        await this.initialize();
        const scope = scopeId.trim();
        if (!scope)
            return undefined;
        let task = (await this.load())?.task;
        if (!task || !task.primaryGoal || task.lifecycle === "review_ready")
            return undefined;
        if (task.hostScopeIds.includes(scope))
            return task.taskId;
        const active = await this.requireBrowser().activeOrdinaryChat?.();
        if (!active || active.conversationId !== task.constructionConversationId)
            return undefined;
        task = {
            ...task,
            hostScopeIds: [...task.hostScopeIds.filter((item) => item !== scope).slice(-3), scope],
            updatedAt: iso(this.now()),
        };
        await this.save(task);
        return task.taskId;
    }
    async reconcile() {
        await this.initialize();
        if (this.reconciling)
            return;
        this.reconciling = true;
        try {
            let task = (await this.load())?.task;
            if (!task)
                return;
            task = await this.rebindAfterHandoff(task);
            const chat = await this.getConstructionChat(task);
            const now = this.now();
            const nowIso = iso(now);
            if ((task.lifecycle === "needs_user" || task.lifecycle === "review_ready") && chat.latestMessageRole === "user") {
                const latest = chat.latestUserMessage?.trim();
                if (latest && normalizeText(latest) !== normalizeText(lastRequirementText(task))) {
                    task = await this.applyUserMessage(task, latest, chat);
                }
            }
            if (!task.primaryGoal && chat.latestMessageRole === "user") {
                const latest = chat.latestUserMessage?.trim();
                if (latest && normalizeText(latest) !== normalizeText(task.attachmentBaselineUserMessage)) {
                    task = await this.applyUserMessage(task, latest, chat);
                }
            }
            if (task.lifecycle === "needs_user" || task.lifecycle === "review_ready" || !task.primaryGoal) {
                await this.save({ ...task, constructionHandle: chat.handle, constructionTitle: chat.title, lastCheckedAt: nowIso });
                return;
            }
            if (!task.reviewerConversationId)
                this.prepareReviewerInBackground();
            if (chat.connectionInterrupted) {
                if (task.localRecoveryCount < 1 && this.options.browser?.reload) {
                    await this.options.browser.reload(chat.handle);
                    await this.save({
                        ...task,
                        constructionHandle: chat.handle,
                        constructionTitle: chat.title,
                        localRecoveryCount: task.localRecoveryCount + 1,
                        lastCheckedAt: nowIso,
                        updatedAt: nowIso,
                        notice: "施工网页连接异常，已先执行一次本机恢复。",
                    });
                    return;
                }
                await this.review(task, chat, "施工 Chat 连接中断，本机恢复后仍未恢复");
                return;
            }
            const nextFingerprint = fingerprint(chat);
            const changed = nextFingerprint !== task.lastConstructionFingerprint;
            if (changed) {
                task = {
                    ...task,
                    constructionHandle: chat.handle,
                    constructionTitle: chat.title,
                    lastConstructionFingerprint: nextFingerprint,
                    lastConstructionActivityAt: nowIso,
                    localRecoveryCount: 0,
                    lastCheckedAt: nowIso,
                    updatedAt: nowIso,
                };
                await this.save(task);
            }
            else if (task.lastCheckedAt !== nowIso) {
                task = { ...task, lastCheckedAt: nowIso };
                await this.save(task);
            }
            const inactiveMs = now.getTime() - parseDate(task.lastConstructionActivityAt ?? task.attachedAt);
            if (chat.generating) {
                if (!changed && inactiveMs >= INSPECTOR_V3_STALL_WINDOW_MS) {
                    if (task.localRecoveryCount < 1 && this.options.browser?.reload) {
                        await this.options.browser.reload(chat.handle);
                        await this.save({
                            ...task,
                            localRecoveryCount: task.localRecoveryCount + 1,
                            updatedAt: nowIso,
                            notice: "施工 Chat 长时间没有可见进度，已先执行一次本机恢复。",
                        });
                        return;
                    }
                    await this.review(task, chat, "施工 Chat 长时间生成但无可见进度，本机恢复后仍停滞");
                }
                return;
            }
            if (chat.latestMessageRole === "user") {
                const latest = chat.latestUserMessage?.trim();
                if (latest && normalizeText(latest) !== normalizeText(lastRequirementText(task))) {
                    await this.applyUserMessage(task, latest, chat);
                    return;
                }
                if (inactiveMs >= INSPECTOR_V3_STALL_WINDOW_MS) {
                    if (task.localRecoveryCount < 1 && this.options.browser?.reload) {
                        await this.options.browser.reload(chat.handle);
                        await this.save({ ...task, localRecoveryCount: task.localRecoveryCount + 1, updatedAt: nowIso });
                        return;
                    }
                    await this.review(task, chat, "用户已提交需求，但施工 Chat 长时间没有形成有效回复");
                }
                return;
            }
            if (chat.latestMessageRole === "assistant") {
                const evidenceChanged = nextFingerprint !== task.lastReviewedFingerprint;
                if (evidenceChanged && assistantCueRequiresReview(chat.bodyText)) {
                    await this.review(task, chat, "施工证据出现阻塞、权限、完成或验收信号");
                    return;
                }
                const auditAnchor = Math.max(parseDate(task.lastReviewerWakeAt), parseDate(task.attachedAt));
                if (evidenceChanged && now.getTime() - auditAnchor >= INSPECTOR_V3_SEMANTIC_AUDIT_INTERVAL_MS) {
                    await this.review(task, chat, "低频方向巡检");
                    return;
                }
                if (!changed && inactiveMs >= INSPECTOR_V3_STALL_WINDOW_MS * 2) {
                    await this.review(task, chat, "施工 Chat 长时间停在同一结果且项目仍处于监管中");
                }
            }
        }
        finally {
            this.reconciling = false;
        }
    }
    async close() {
        // Bridge shutdown is not OFF. Durable attachment remains for restart recovery.
    }
    async applyUserMessage(task, text, chat) {
        const now = iso(this.now());
        const normalized = normalizeText(text);
        const resumesAfterHumanAttention = task.lifecycle === "needs_user" || task.lifecycle === "review_ready";
        const humanNoticeEpoch = (task.humanNoticeEpoch ?? 0) + (resumesAfterHumanAttention ? 1 : 0);
        let next;
        if (!task.primaryGoal) {
            next = {
                ...task,
                primaryGoal: text,
                lifecycle: "running",
                constructionHandle: chat.handle,
                constructionTitle: chat.title,
                requirementUpdates: [],
                lastConstructionFingerprint: fingerprint(chat),
                lastConstructionActivityAt: now,
                localRecoveryCount: 0,
                humanNoticeEpoch,
                notice: "监察官V3版正在监管当前施工 Chat；施工 Chat 保持项目主要思考权。",
                updatedAt: now,
            };
        }
        else if (normalizeText(task.primaryGoal) === normalized || task.requirementUpdates.some((item) => normalizeText(item.text) === normalized)) {
            next = {
                ...task,
                lifecycle: task.lifecycle === "needs_user" || task.lifecycle === "review_ready" ? "running" : task.lifecycle,
                constructionHandle: chat.handle,
                constructionTitle: chat.title,
                lastConstructionActivityAt: now,
                localRecoveryCount: 0,
                humanNoticeEpoch,
                updatedAt: now,
            };
        }
        else {
            next = {
                ...task,
                lifecycle: "running",
                constructionHandle: chat.handle,
                constructionTitle: chat.title,
                requirementUpdates: [...task.requirementUpdates, { text, at: now }].slice(-20),
                lastConstructionActivityAt: now,
                localRecoveryCount: 0,
                humanNoticeEpoch,
                notice: "已记录用户对当前项目的新要求，继续监管同一施工 Chat。",
                updatedAt: now,
            };
        }
        await this.save(next);
        return next;
    }
    prepareReviewerInBackground() {
        if (this.reviewerPreparation)
            return;
        this.reviewerPreparation = this.ensureReviewer()
            .then(() => undefined)
            .catch(async (error) => {
            const task = (await this.load())?.task;
            if (!task)
                return;
            await this.save({
                ...task,
                notice: `后台监管审阅 Chat 暂未就绪：${error instanceof Error ? error.message : String(error)}`,
                updatedAt: iso(this.now()),
            });
        })
            .finally(() => {
            this.reviewerPreparation = undefined;
        });
    }
    async ensureReviewer() {
        let task = await this.requireTask();
        if (!task.primaryGoal)
            return task;
        if (task.reviewerConversationId && task.reviewerWakeCount < INSPECTOR_V3_MAX_REVIEWER_WAKES_PER_CHAT) {
            try {
                const chat = await this.requireExactOpenOrReopenChat(task.reviewerConversationId);
                if (chat.conversationId === task.reviewerConversationId) {
                    if (chat.handle.tabId !== task.reviewerHandle?.tabId) {
                        task = { ...task, reviewerHandle: chat.handle, updatedAt: iso(this.now()) };
                        await this.save(task);
                    }
                    return task;
                }
            }
            catch {
                // Recreate only the internal reviewer Chat; the construction Chat remains untouched.
            }
        }
        if (task.reviewerHandle || task.reviewerConversationId) {
            await this.deleteInternalReviewerChat(task);
            task = {
                ...task,
                reviewerHandle: undefined,
                reviewerConversationId: undefined,
                reviewerWakeCount: 0,
                updatedAt: iso(this.now()),
            };
            await this.save(task);
        }
        const browser = this.requireBrowser();
        const handle = await browser.createOrdinaryChat();
        try {
            await browser.submitPrompt(handle, buildReviewerBootstrapPrompt(task));
            const ready = await this.waitForReviewerBootstrap(handle);
            if (browser.renameConversation)
                await browser.renameConversation(handle, "监察官V3版｜后台监管");
            task = {
                ...task,
                reviewerHandle: handle,
                reviewerConversationId: ready.conversationId,
                reviewerWakeCount: 0,
                updatedAt: iso(this.now()),
                notice: "后台监管已就绪；正常施工不会持续占用监管审阅 Chat 上下文。",
            };
            await this.save(task);
            return task;
        }
        catch (error) {
            await browser.close(handle).catch(() => undefined);
            throw error;
        }
    }
    async waitForReviewerBootstrap(handle) {
        const browser = this.requireBrowser();
        const deadline = Date.now() + 90_000;
        let lastUrl = "";
        while (Date.now() < deadline) {
            const snapshot = await browser.snapshot(handle);
            lastUrl = snapshot.url;
            const conversationId = snapshot.url.match(/^https:\/\/chatgpt\.com\/c\/([^/?#]+)/u)?.[1];
            if (conversationId && !snapshot.generating && snapshot.latestMessageRole === "assistant") {
                return { ...snapshot, handle, conversationId };
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        throw new Error(`INSPECTOR_V3_REVIEWER_BOOTSTRAP_TIMEOUT: reviewer Chat did not become ready. Last URL=${lastUrl || "unknown"}`);
    }
    async waitForReviewerResponse(handle, previousBodyText) {
        const browser = this.requireBrowser();
        const deadline = Date.now() + 90_000;
        const previous = normalizeText(previousBodyText);
        let lastUrl = "";
        while (Date.now() < deadline) {
            const snapshot = await browser.snapshot(handle);
            lastUrl = snapshot.url;
            const conversationId = snapshot.url.match(/^https:\/\/chatgpt\.com\/c\/([^/?#]+)/u)?.[1];
            const changed = normalizeText(snapshot.bodyText) !== previous;
            if (conversationId && changed && !snapshot.generating && snapshot.latestMessageRole === "assistant") {
                return { ...snapshot, handle, conversationId };
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
        throw new Error(`INSPECTOR_V3_REVIEWER_RESPONSE_TIMEOUT: reviewer Chat did not return a new assistant response. Last URL=${lastUrl || "unknown"}`);
    }
    async review(record, snapshot, reason) {
        let task = await this.ensureReviewer();
        const browser = this.requireBrowser();
        if (!task.reviewerHandle || !task.reviewerConversationId)
            return;
        const wakeNumber = task.reviewerWakeCount + 1;
        try {
            const before = await browser.snapshot(task.reviewerHandle);
            await browser.submitPrompt(task.reviewerHandle, buildReviewerEventPrompt(task, snapshot, reason));
            const result = await this.waitForReviewerResponse(task.reviewerHandle, before.bodyText);
            const decision = parseReviewerDecision(result.bodyText);
            const now = iso(this.now());
            task = {
                ...task,
                reviewerConversationId: result.conversationId,
                reviewerWakeCount: wakeNumber,
                lastReviewerWakeAt: now,
                lastReviewerSummary: `${decision.decision}: ${decision.reason}`,
                lastReviewedFingerprint: fingerprint(snapshot),
                updatedAt: now,
            };
            if (decision.decision === "STEER") {
                const action = decision.action || decision.reason;
                await browser.submitPrompt(snapshot.handle, [
                    "【监察官V3版｜后台监管纠偏】这不是用户新增需求，也不是替你规划项目。",
                    `监管只发现一个需要你自己处理的偏航/缺口：${action}`,
                    "请你作为施工 Chat 自己判断最合适的修正方式并继续；普通实现与排错不要交回监管。",
                ].join("\n"));
                task.notice = `监管已做一次最小纠偏：${decision.reason}`;
            }
            else if (decision.decision === "NEEDS_USER") {
                task.lifecycle = "needs_user";
                task.notice = decision.action || decision.reason;
                await this.notifyUser(task, "监察官V3版需要你处理", decision.action || decision.reason, "needs-user");
            }
            else if (decision.decision === "READY") {
                task.lifecycle = "review_ready";
                task.notice = decision.reason;
                await this.notifyUser(task, "监察官V3版等待你验收", "施工结果已经达到值得你亲自核验的阶段。请回到施工 Chat 检查结果；满意后点击监察官V3版 OFF 结束监管。", "review-ready");
            }
            else {
                task.notice = "低频监管确认方向正常，继续让施工 Chat 自主工作。";
            }
            await this.save(task);
        }
        catch (error) {
            const now = iso(this.now());
            const next = {
                ...task,
                reviewerWakeCount: wakeNumber,
                lastReviewerWakeAt: now,
                notice: `监管事件未能完成：${error instanceof Error ? error.message : String(error)}`,
                updatedAt: now,
            };
            await this.save(next);
            if (wakeNumber >= 2) {
                await this.notifyUser(next, "监察官V3版监管通道需要处理", next.notice ?? "后台监管连续失败。", "reviewer-failed");
            }
        }
    }
    async notifyUser(task, title, action, key) {
        const notifier = this.options.humanAttentionNotifier;
        if (!notifier)
            return;
        await notifier.notify({
            title,
            body: [
                action,
                `施工 Chat：${task.constructionTitle || task.constructionConversationId}`,
                `https://chatgpt.com/c/${task.constructionConversationId}`,
            ].join("\n"),
            group: "inspector-v3",
            dedupeKey: `${task.taskId}:${task.humanNoticeEpoch ?? 0}:${key}`,
        });
    }
    async rebindAfterHandoff(task) {
        const replacement = await this.options.resolveHandoffReplacement?.(task.constructionConversationId);
        if (!replacement || replacement.sourceConversationId !== task.constructionConversationId)
            return task;
        const candidate = await this.requireExactOpenOrReopenChat(replacement.candidateConversationId);
        const now = iso(this.now());
        const rebound = {
            ...task,
            constructionConversationId: candidate.conversationId,
            constructionHandle: candidate.handle,
            constructionTitle: candidate.title,
            attachmentBaselineUserMessage: candidate.latestUserMessage,
            lastConstructionFingerprint: fingerprint(candidate),
            lastConstructionActivityAt: now,
            handoffGeneration: task.handoffGeneration + 1,
            hostScopeIds: [],
            notice: "施工 Chat 已通过现有上下文 handoff 换代；监察官V3版保持同一项目继续监管。",
            updatedAt: now,
        };
        await this.save(rebound);
        return rebound;
    }
    async getConstructionChat(task) {
        const browser = this.requireBrowser();
        try {
            const snapshot = await browser.snapshot(task.constructionHandle);
            const id = snapshot.url.match(/^https:\/\/chatgpt\.com\/c\/([^/?#]+)/u)?.[1];
            if (id === task.constructionConversationId)
                return { ...snapshot, handle: task.constructionHandle, conversationId: id };
        }
        catch {
            // Fall through to exact conversation lookup/reopen.
        }
        return this.requireExactOpenOrReopenChat(task.constructionConversationId);
    }
    async requireExactOpenChat(conversationId) {
        const matches = (await this.requireBrowser().listOrdinaryChats()).filter((chat) => chat.conversationId === conversationId);
        if (matches.length !== 1) {
            throw new Error(`INSPECTOR_V3_CHAT_IDENTITY_UNVERIFIED: expected exactly one open Chat ${conversationId}, found ${matches.length}.`);
        }
        return matches[0];
    }
    async requireExactOpenOrReopenChat(conversationId) {
        const browser = this.requireBrowser();
        const matches = (await browser.listOrdinaryChats()).filter((chat) => chat.conversationId === conversationId);
        if (matches.length === 1)
            return matches[0];
        if (matches.length > 1)
            throw new Error(`INSPECTOR_V3_CHAT_IDENTITY_AMBIGUOUS: multiple tabs point to ${conversationId}.`);
        if (!browser.openOrdinaryChat)
            throw new Error(`INSPECTOR_V3_CHAT_UNAVAILABLE: ${conversationId} is not open and exact reopen is unavailable.`);
        const reopened = await browser.openOrdinaryChat(conversationId);
        if (reopened.conversationId !== conversationId) {
            throw new Error("INSPECTOR_V3_CHAT_IDENTITY_MISMATCH: reopened Chat did not match the expected conversation.");
        }
        return reopened;
    }
    async deleteInternalReviewerChat(task) {
        const browser = this.options.browser;
        if (!browser)
            return;
        let handle = task.reviewerHandle;
        if (!handle && task.reviewerConversationId) {
            try {
                handle = (await this.requireExactOpenOrReopenChat(task.reviewerConversationId)).handle;
            }
            catch {
                handle = undefined;
            }
        }
        if (!handle)
            return;
        if (browser.deleteConversation) {
            try {
                await browser.deleteConversation(handle);
                return;
            }
            catch {
                // Closing the owned internal tab is still required if history deletion fails.
            }
        }
        await browser.close(handle).catch(() => undefined);
    }
    requireBrowser() {
        if (!this.options.browser)
            throw new Error("INSPECTOR_V3_BROWSER_UNAVAILABLE: attached supervision requires the local Chrome browser driver.");
        return this.options.browser;
    }
    validateConversationId(value) {
        const id = value.trim();
        if (!/^[A-Za-z0-9-]{8,160}$/u.test(id))
            throw new Error("INSPECTOR_V3_INVALID_CONVERSATION_ID");
        return id;
    }
    async requireTask() {
        const task = (await this.load())?.task;
        if (!task)
            throw new Error("INSPECTOR_V3_NOT_ATTACHED: no construction Chat is currently supervised.");
        return task;
    }
    async load() {
        try {
            const parsed = JSON.parse(await readFile(this.statePath, "utf8"));
            if (parsed.version !== 3 || parsed.generation !== INSPECTOR_V3_GENERATION)
                return undefined;
            return parsed;
        }
        catch (error) {
            if (error.code === "ENOENT")
                return undefined;
            if (error instanceof SyntaxError) {
                await rm(this.root, { recursive: true, force: true });
                return undefined;
            }
            throw error;
        }
    }
    async save(task) {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        const temp = join(this.root, `.state-${process.pid}-${randomUUID()}.tmp`);
        const state = { version: 3, generation: INSPECTOR_V3_GENERATION, task };
        await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        await rename(temp, this.statePath);
    }
}
