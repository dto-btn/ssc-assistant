import i18n from "../../../i18n";
import type { AppThunk } from "..";
import { saveChatState, type ChatSaveResult } from "../persistence";
import { addToast, removeToast } from "../slices/toastSlice";

let lastResult: ChatSaveResult = "saved";
let lastToastId: string | undefined;

export const persistPlaygroundState = (source: "background" | "suggestion" = "background"): AppThunk =>
  (dispatch, getState) => {
    const result = saveChatState(getState());
    if (source === "background" && result === lastResult) return;
    lastResult = result;

    // A throttled save can run while the import is still adding messages.
    if (lastToastId) dispatch(removeToast(lastToastId));
    if (source === "background" && result === "saved") return;

    const message = {
      saved: "playground:suggestion.opened",
      shortened: "playground:persistence.shortened",
      failed: source === "suggestion" ? "playground:suggestion.errors.save" : "playground:persistence.failed",
    }[result];
    dispatch(addToast({
      message: i18n.t(message),
      severity: result === "saved" ? "info" : result === "shortened" ? "warning" : "error",
    }));
    lastToastId = getState().toast.toasts.at(-1)?.id;
  };
