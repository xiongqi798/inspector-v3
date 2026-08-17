import { readFile } from "node:fs/promises";
import { join } from "node:path";
/**
 * 监察官V3版 does not own Chat handoff. It only follows an already-completed
 * handoff created by the existing context-migration system. This reader is
 * intentionally read-only and never creates, archives, activates, or deletes
 * a construction Chat.
 */
export async function readInspectorV3HandoffReplacement(stateDir, constructionConversationId) {
    const path = join(stateDir, "chat-handoff", "browser", "current.json");
    let state;
    try {
        state = JSON.parse(await readFile(path, "utf8"));
    }
    catch (error) {
        if (error.code === "ENOENT" || error instanceof SyntaxError)
            return undefined;
        throw error;
    }
    if (state.sourceConversationId !== constructionConversationId)
        return undefined;
    const candidate = state.candidateSessionId?.trim();
    if (!candidate || !/^[A-Za-z0-9-]{8,160}$/u.test(candidate))
        return undefined;
    return {
        sourceConversationId: constructionConversationId,
        candidateConversationId: candidate,
    };
}
