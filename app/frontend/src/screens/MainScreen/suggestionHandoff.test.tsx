import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from "react-router";
import MainScreen from "./index";
import { useAppStore } from "../../stores/AppStore";
import { useChatStore } from "../../stores/ChatStore";
import { buildDefaultChatHistory } from "../../stores/modelBuilders";
import i18n from "../../i18n";

vi.mock("@azure/msal-react", () => ({
  useMsal: () => ({ instance: {} }),
}));
vi.mock("../../components", () => ({
  ChatInput: () => null,
  Disclaimer: () => null,
  DrawerMenu: () => null,
  FeedbackForm: () => null,
  TopMenuHomePage: () => null,
}));
vi.mock("../../containers/ChatMessagesContainer", () => ({ default: () => null }));
vi.mock("../../components/DeleteConversationConfirmation", () => ({
  DeleteConversationConfirmation: () => null,
}));
vi.mock("../../components/layouts/NewLayout", () => ({ default: () => null }));
vi.mock("../../components/Suggestions", () => ({ default: () => null }));
vi.mock("../../hooks/useChatService", () => ({
  useChatService: () => ({ setCurrentChatIndex: useChatStore.getState().setCurrentChatIndex }),
}));
vi.mock("./useApiRequestService", () => ({
  useApiRequestService: () => ({ isLoading: false }),
}));

const context = {
  success: true,
  language: "en",
  original_query: "Same question",
  timestamp: "2026-11-09T12:00:00.000Z",
  requester: "mysscplus",
  content: "Answer",
  citations: [{ title: "Source", url: "https://example.com/source" }],
};
const handoff = (handoffId: string) => ({ handoffId, success: true, context });

function Navigation() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate("/", { state: { suggestionHandoff: handoff("first") } })}>First</button>
      <button onClick={() => navigate("/", { state: { suggestionHandoff: handoff("second") } })}>Second</button>
    </>
  );
}

function setup(state: unknown) {
  let retainedLocation: ReturnType<typeof useLocation>;
  let historyAction: ReturnType<typeof useNavigationType>;
  function LocationObserver() {
    retainedLocation = useLocation();
    historyAction = useNavigationType();
    return null;
  }

  const result = render(
    <StrictMode>
      <MemoryRouter initialEntries={[{ pathname: "/", search: "?source=suggestion", hash: "#answer", state }]}>
        <LocationObserver />
        <Navigation />
        <MainScreen />
      </MemoryRouter>
    </StrictMode>,
  );
  return {
    ...result,
    getLocation: () => retainedLocation,
    getHistoryAction: () => historyAction,
  };
}

describe("legacy suggestion hand-off", () => {
  const showSnackbar = vi.fn();
  let originalShow: ReturnType<typeof useAppStore.getState>["snackbars"]["show"];

  beforeEach(() => {
    showSnackbar.mockClear();
    originalShow = useAppStore.getState().snackbars.show;
    act(() => {
      useAppStore.setState((state) => ({ snackbars: { ...state.snackbars, show: showSnackbar } }));
      useChatStore.getState().hydrateOnBoot({
        currentIndex: 0,
        currentHistory: buildDefaultChatHistory(),
        descriptions: ["Original"],
      });
    });
  });
  afterEach(() => {
    act(() => {
      useAppStore.setState((state) => ({ snackbars: { ...state.snackbars, show: originalShow } }));
    });
    vi.restoreAllMocks();
  });

  it("ignores unrelated navigation state", () => {
    setup({ success: true, context: null });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original"]);
    expect(showSnackbar).not.toHaveBeenCalled();
  });

  it("reports an invalid hand-off without creating a conversation", () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    setup({ suggestionHandoff: { success: true } });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original"]);
    expect(showSnackbar).toHaveBeenCalledTimes(1);
    expect(showSnackbar).toHaveBeenCalledWith(
      i18n.t("playground:suggestion.errors.validation"),
      expect.anything(),
    );
  });

  it("imports distinct hand-offs with the same question only once each", () => {
    setup({ suggestionHandoff: handoff("first") });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", "Same question"]);
    fireEvent.click(screen.getByText("First"));
    expect(useChatStore.getState().chatHistoriesDescriptions).toHaveLength(2);
    fireEvent.click(screen.getByText("Second"));
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", "Same question", "Same question"]);
    fireEvent.click(screen.getByText("First"));
    expect(useChatStore.getState().chatHistoriesDescriptions).toHaveLength(3);
    expect(showSnackbar).toHaveBeenCalledTimes(2);
  });

  it("consumes the hand-off so remounting with retained navigation state does not duplicate the conversation", () => {
    const { getLocation, getHistoryAction, unmount } = setup({ suggestionHandoff: handoff("first") });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", context.original_query]);
    expect(getHistoryAction()).toBe("REPLACE");
    expect(getLocation()).toMatchObject({
      pathname: "/",
      search: "?source=suggestion",
      hash: "#answer",
      state: null,
    });

    const retainedState = getLocation().state;
    const importedConversationId = useChatStore.getState().getCurrentChatHistory().uuid;
    unmount();
    setup(retainedState);

    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", context.original_query]);
    expect(useChatStore.getState().getCurrentChatHistory().uuid).toBe(importedConversationId);
    expect(showSnackbar).toHaveBeenCalledTimes(1);
  });

  it.each([
    { success: true },
    { handoffId: "failed", success: false, errorReason: "redirect_with_unknown_error" },
  ])("consumes an unsuccessful hand-off across remounts: %j", (suggestionHandoff) => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { getLocation, getHistoryAction, unmount } = setup({ suggestionHandoff });
    expect(getHistoryAction()).toBe("REPLACE");
    expect(getLocation().state).toBeNull();
    expect(showSnackbar).toHaveBeenCalledTimes(1);

    const retainedState = getLocation().state;
    unmount();
    setup(retainedState);

    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original"]);
    expect(showSnackbar).toHaveBeenCalledTimes(1);
  });

  it("retains the answer language on an imported completion", () => {
    setup({ suggestionHandoff: { ...handoff("french"), context: { ...context, language: "fr" } } });
    expect(useChatStore.getState().getCurrentChatHistory().chatItems[1]).toMatchObject({
      language: "fr",
      message: { content: expect.stringContaining(context.content) },
    });
    expect(showSnackbar).toHaveBeenCalledWith(
      i18n.t("playground:suggestion.opened"),
      undefined,
      "info",
    );
  });
});
