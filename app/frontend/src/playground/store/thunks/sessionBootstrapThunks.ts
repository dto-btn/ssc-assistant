/**
 * Session bootstrap thunks
 *
 * Helpers that discover archived sessions stored in Azure Blob Storage and
 * recreate their local metadata so chat history can be rehydrated without
 * requiring an existing local session record.
 */

import { fetchFileDataUrl, listSessionFiles } from "../../api/storage";
import type { AppThunk } from "..";
import type { Session } from "../slices/sessionSlice";
import {
  addRecoveredSessions,
  renameSession,
  updateSessionActivity,
} from "../slices/sessionSlice";
import { setSessionFiles } from "../slices/sessionFilesSlice";
import { hydrateSessionMessages, type Message } from "../slices/chatSlice";
import type { FileAttachment } from "../../types";
import {
  decodeArchiveDataUrl,
  isChatArchiveAttachment,
  isChatFeedbackAttachment,
  normalizeArchiveMessage,
  pickLatestArchive,
} from "../../utils/archives"
import { applyRemoteSessionDeletion } from "./sessionManagementThunks";
import { selectHasMessagesForSession } from "../selectors/chatSelectors";
import { addToast } from "../slices/toastSlice";
import i18n from "../../../i18n";

export interface SessionRehydrationResult {
  restored: boolean;
  hasArchive: boolean;
  latestVersion: string | null;
}

export interface RehydrateSessionOptions {
  force?: boolean;
}

/**
 * Attempts to rehydrate the chat history for a session from the latest available archive in Azure Blob Storage.
 *
 * The function checks if the session already has messages in the Redux state. If so, and the `force` option is not set,
 * hydration is skipped to avoid overwriting newer or unsaved local state. Otherwise, it loads the list of files for the session,
 * finds the latest chat archive, and if the archive is newer than the local state (or if there is no local state), it decodes
 * and restores the messages into Redux.
 *
 * If the session has been deleted remotely, or if no archive is found, the function returns without restoring.
 *
 * @param sessionId - The ID of the session to rehydrate.
 * @param options - Optional settings. If `force` is true, hydration will occur even if local messages exist.
 * @returns A promise resolving to an object indicating whether restoration occurred, whether an archive was found, and the latest archive version.
 */
export const rehydrateSessionFromArchive =
  (
    sessionId: string,
    options?: RehydrateSessionOptions,
  ): AppThunk<Promise<SessionRehydrationResult>> =>
  async (dispatch, getState) => {
    if (!sessionId) {
      return { restored: false, hasArchive: false, latestVersion: null }
    }

    const state = getState()
    const accessToken = state.auth.accessToken
    if (!accessToken?.trim()) {
      return { restored: false, hasArchive: false, latestVersion: null }
    }

    const hasExistingMessages = selectHasMessagesForSession(state, sessionId)
    const shouldSkipHydration = hasExistingMessages && !options?.force
    if (shouldSkipHydration) {
      const cachedFiles = state.sessionFiles.bySessionId?.[sessionId] ?? []
      const cachedArchives = cachedFiles.filter(isChatArchiveAttachment)
      const latestCachedArchive = pickLatestArchive(cachedArchives)
      const latestVersion =
        latestCachedArchive?.lastUpdated ??
        latestCachedArchive?.uploadedAt ??
        null
      return {
        restored: false,
        hasArchive: cachedArchives.length > 0,
        latestVersion,
      }
    }

    let files = state.sessionFiles.bySessionId?.[sessionId] ?? []
    let sessionDeleted = false
    if (!files.length) {
      try {
        const result = await listSessionFiles({ accessToken, sessionId })
        files = result.files
        sessionDeleted = result.sessionDeleted
        if (result.deletedSessionIds.length) {
          result.deletedSessionIds
            .filter((id) => id && id !== sessionId)
            .forEach((id) => {
              void dispatch(applyRemoteSessionDeletion(id, { silent: true }))
            })
        }
        if (sessionDeleted) {
          void dispatch(applyRemoteSessionDeletion(sessionId, { silent: true }))
          return { restored: false, hasArchive: false, latestVersion: null }
        }
        dispatch(setSessionFiles({ sessionId, files }))
      } catch (error) {
        console.error("Failed to list files for session", { sessionId, error })
        return { restored: false, hasArchive: false, latestVersion: null }
      }
    }

    if (sessionDeleted) {
      return { restored: false, hasArchive: false, latestVersion: null }
    }

    const chatArchives = files.filter(isChatArchiveAttachment)

    if (!chatArchives.length) {
      return { restored: false, hasArchive: false, latestVersion: null }
    }

    const latestArchive = pickLatestArchive(chatArchives)
    const latestVersion: string | null =
      latestArchive?.lastUpdated ?? latestArchive?.uploadedAt ?? null
    if (!latestArchive || (!latestArchive.url && !latestArchive.blobName)) {
      return { restored: false, hasArchive: true, latestVersion }
    }

    // Find the chat feedback archive, if it exists. This depends on chat messages loading first.
    const chatFeedbackArchive = pickLatestArchive(
      files.filter(isChatFeedbackAttachment),
    )
    try {
      const [{ dataUrl }, feedbackByMessageId] = await Promise.all([
        fetchFileDataUrl({
          fileUrl: latestArchive.url ?? undefined,
          blobName: latestArchive.blobName ?? undefined,
          fileType: latestArchive.contentType ?? undefined,
          accessToken,
        }),
        loadFeedbackByMessageId(chatFeedbackArchive, accessToken, sessionId),
      ])
      if (!dataUrl) {
        return { restored: false, hasArchive: true, latestVersion }
      }

      const decoded = decodeArchiveDataUrl(dataUrl)
      const parsed = JSON.parse(decoded) as { messages?: unknown[] }
      const restoredMessages = Array.isArray(parsed.messages)
        ? parsed.messages
            .map((entry) => normalizeArchiveMessage(entry, sessionId))
            .filter((message): message is Message => message !== null)
        : []

      if (!restoredMessages.length) {
        return { restored: false, hasArchive: true, latestVersion }
      }

      dispatch(
        hydrateSessionMessages({
          sessionId,
          messages: restoredMessages.map((message) => ({
            ...message,
            feedback: feedbackByMessageId.get(message.id) ?? message.feedback,
          })),
        }),
      )
      return { restored: true, hasArchive: true, latestVersion }
    } catch (error) {
      console.error("Failed to rehydrate session archive", { sessionId, error })
      return { restored: false, hasArchive: true, latestVersion }
    }
  }
// load feedback helper function a feedback failure must not block message rehydration.
const loadFeedbackByMessageId = async (
  archive: FileAttachment | undefined,
  accessToken: string,
  sessionId: string,
): Promise<Map<string, Message["feedback"]>> => {
  const feedbackByMessageId = new Map<string, Message["feedback"]>()
  if (!archive || (!archive.url && !archive.blobName))
    return feedbackByMessageId

  try {
    const { dataUrl } = await fetchFileDataUrl({
      fileUrl: archive.url ?? undefined,
      blobName: archive.blobName ?? undefined,
      fileType: archive.contentType ?? "application/json",
      accessToken,
    })
    if (!dataUrl) return feedbackByMessageId

    const parsed = JSON.parse(decodeArchiveDataUrl(dataUrl)) as {
      feedback_responses?: unknown[]
    }
    for (const entry of parsed.feedback_responses ?? []) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue
      const record = entry as Record<string, unknown>
      if (record.type !== "reaction") continue
      if (typeof record.messageId !== "string") continue
      if (typeof record.positive !== "boolean") continue
      feedbackByMessageId.set(
        record.messageId,
        record.positive ? "liked" : "disliked",
      )
    }
  } catch (error) {
    console.error("Failed to rehydrate chat feedback archive", {
      sessionId,
      error,
    })
  }
  return feedbackByMessageId
}

/**
 * Generates a human-readable session title for a recovered chat archive.
 * If the archive provides a name, it is used. Otherwise, falls back to a label
 * based on the upload timestamp, or as a last resort, a truncated session ID.
 *
 * @param sessionId - The unique session identifier.
 * @param uploadedAtMs - The upload timestamp in milliseconds.
 * @param providedName - The name from the archive, if available.
 * @returns A human-readable session title.
 */
const buildRecoveredName = (sessionId: string, uploadedAtMs: number, providedName?: string | null) => {
  if (providedName && providedName.trim().length > 0) {
    return providedName.trim();
  }
  if (Number.isFinite(uploadedAtMs) && uploadedAtMs > 0) {
    const localeLabel = new Date(uploadedAtMs).toLocaleString();
    return `Recovered chat ${localeLabel}`;
  }
  return `Recovered chat ${sessionId.slice(0, 8)}`;
};

/**
 * Discover remote sessions during startup and queue rehydration jobs for each one.
 */
export const bootstrapSessionsFromStorage =
  (): AppThunk<Promise<void>> => async (dispatch, getState) => {
    const state = getState();
    const accessToken = state.auth.accessToken;
    if (!accessToken?.trim()) {
      return;
    }

    let files: FileAttachment[];
    try {
      const result = await listSessionFiles({ accessToken });
      files = result.files;
      if (result.deletedSessionIds.length) {
        result.deletedSessionIds.forEach((sessionId) => {
          if (sessionId) {
            void dispatch(
              applyRemoteSessionDeletion(sessionId, { silent: true }),
            );
          }
        });
      }
    } catch (error) {
      console.error("Failed to enumerate remote session files", error);
      dispatch(
        addToast({
          message: i18n.t("playground:errors.sessionFilesLoadFailed", {
            defaultValue:
              "Could not load session files. Please refresh the page.",
          }),
          isError: true,
        }),
      );
      return;
    }

    if (!files.length) {
      return;
    }

    const parseTimestamp = (value?: string | null): number => {
      const parsed = value ? Date.parse(value) : Number.NaN;
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    };

    const grouped = new Map<
      string,
      {
        files: FileAttachment[];
        earliestTimestamp: number;
        latestModifiedTimestamp: number;
        lastMessageTimestamp: number;
        latestUploadTimestamp: number;
        sessionName?: string | null;
      }
    >();
    for (const file of files) {
      const sessionId = file.sessionId ?? undefined;
      if (!sessionId) {
        continue;
      }
      const record = grouped.get(sessionId) ?? {
        files: [],
        earliestTimestamp: Infinity,
        latestModifiedTimestamp: 0,
        lastMessageTimestamp: 0,
        latestUploadTimestamp: 0,
        sessionName: file.sessionName,
      };
      record.files.push(file);
      const uploadedAtMs = parseTimestamp(file.uploadedAt);
      if (uploadedAtMs > 0) {
        record.earliestTimestamp = Math.min(record.earliestTimestamp, uploadedAtMs);
        record.latestUploadTimestamp = Math.max(record.latestUploadTimestamp, uploadedAtMs);
      }
      record.lastMessageTimestamp = Math.max(
        record.lastMessageTimestamp,
        parseTimestamp(file.lastMessageAt),
      );
      const modifiedAtMs = parseTimestamp(file.lastUpdated || file.uploadedAt);
      if (modifiedAtMs > record.latestModifiedTimestamp) {
        record.latestModifiedTimestamp = modifiedAtMs;
        if (file.sessionName) {
          record.sessionName = file.sessionName;
        }
      }
      if (!record.sessionName && file.sessionName) {
        record.sessionName = file.sessionName;
      }
      grouped.set(sessionId, record);
    }

    if (!grouped.size) {
      return;
    }

    //new session = fetched sessions from blob storage
    //existing sessions = cached from local store
    const existingSessions = new Map(
      state.sessions.sessions.map((session) => [session.id, session]),
    );
    const newSessions: Session[] = [];

    grouped.forEach((value, sessionId) => {
      if (value.files.length === 0) {
        return;
      }
      dispatch(setSessionFiles({ sessionId, files: value.files }));
      const existing = existingSessions.get(sessionId);
      const trimmedRemoteName = value.sessionName?.trim();

      const activityTimestamp =
        value.lastMessageTimestamp > 0
          ? value.lastMessageTimestamp
          : value.latestUploadTimestamp;
      if (existing) {
        if (activityTimestamp > 0) {
          dispatch(
            updateSessionActivity({
              id: sessionId,
              updatedAt: activityTimestamp,
            }),
          );
        }
        if (
          trimmedRemoteName &&
          trimmedRemoteName.length &&
          existing.name !== trimmedRemoteName
        ) {
          // Align any locally cached session titles with the latest metadata recovered from blob storage.
          dispatch(
            renameSession({
              id: sessionId,
              name: trimmedRemoteName,
            }),
          );
        }
        return;
      }

      const updatedAt = activityTimestamp > 0 ? activityTimestamp : Date.now();
      const createdAt = Number.isFinite(value.earliestTimestamp)
        ? Math.min(value.earliestTimestamp, updatedAt)
        : updatedAt;
      newSessions.push({
        id: sessionId,
        name: buildRecoveredName(
          sessionId,
          createdAt,
          trimmedRemoteName ?? value.sessionName,
        ),
        createdAt,
        updatedAt,
        isNewChat: false,
      });
    });

    if (!newSessions.length) {
      return;
    }

    newSessions.sort((a, b) => a.createdAt - b.createdAt);
    dispatch(addRecoveredSessions(newSessions));
    // Do not auto-activate the newest recovered session — the app always opens
    // a fresh empty conversation (see NewConversationOnOpen), and remote bootstrap
    // should only populate the sidebar, not override the current session.
  };
