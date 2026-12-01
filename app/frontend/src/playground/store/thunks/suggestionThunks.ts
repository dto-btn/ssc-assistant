import { v4 as uuidv4 } from "uuid";
import type { SuggestionContextSuccess } from "../../../api/suggestionContext.models";
import type { AppThunk } from "..";
import { addMessage } from "../slices/chatSlice";
import { addSession, setCurrentSession } from "../slices/sessionSlice";
import { requestArchive } from "../middleware/archiverMiddleware";
import { saveChatState } from "../persistence";
import { startNewSession } from "./sessionThunks";

const MAX_SESSION_NAME = 80;

export const restoreSuggestionSession = (
  sessionId: string | undefined,
): AppThunk<"en" | "fr" | undefined> => (dispatch, getState) => {
  const session = getState().sessions.sessions.find((entry) => entry.id === sessionId);
  if (session) {
    dispatch(setCurrentSession(session.id));
    return session.language;
  }
  dispatch(startNewSession());
  return undefined;
};

export const ensureCurrentSession = (): AppThunk<void> => (dispatch, getState) => {
  if (!getState().sessions.currentSessionId) {
    dispatch(startNewSession());
  }
};

export const importSuggestion = ({
  handoffId,
  context,
}: {
  handoffId: string;
  context: SuggestionContextSuccess;
}): AppThunk<{ sessionId: string; saved: boolean }> => (dispatch, getState) => {
  const existing = getState().sessions.sessions.find(
    (session) => session.suggestionHandoffId === handoffId,
  );
  if (existing) {
    dispatch(setCurrentSession(existing.id));
    return { sessionId: existing.id, saved: saveChatState(getState()) };
  }

  const sessionId = uuidv4();
  const name = context.original_query.length > MAX_SESSION_NAME
    ? `${context.original_query.slice(0, MAX_SESSION_NAME - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`
    : context.original_query;
  dispatch(addSession({
    id: sessionId,
    name,
    createdAt: Date.now(),
    isNewChat: false,
    staticTools: [],
    suggestionHandoffId: handoffId,
    language: context.language,
  }));
  dispatch(addMessage({
    sessionId,
    role: "user",
    content: context.original_query,
    preserveFullContent: true,
  }));
  dispatch(addMessage({
    sessionId,
    role: "assistant",
    content: context.content,
    language: context.language,
    citations: context.citations,
    showAllCitations: true,
    preserveFullContent: true,
  }));
  dispatch(requestArchive({ sessionId }));

  // Persist the completed transcript before its navigation payload is consumed.
  return { sessionId, saved: saveChatState(getState()) };
};
