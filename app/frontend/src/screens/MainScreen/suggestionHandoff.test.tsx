import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, useLocation, useNavigate, useNavigationType } from "react-router";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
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
  useChatService: () => ({
    setCurrentChatIndex: (index: number) => {
      localStorage.setItem("currentChatIndex", index.toString());
      useChatStore.getState().setCurrentChatIndex(index);
    },
  }),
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
    localStorage.clear();
    localStorage.setItem("chatHistories", JSON.stringify([
      { ...buildDefaultChatHistory(), description: "Original" },
    ]));
    localStorage.setItem("currentChatIndex", "0");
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

  it.each(["en", "fr"])("reports an invalid hand-off in %s without creating a conversation", async (language) => {
    await i18n.changeLanguage(language);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    setup({ suggestionHandoff: { success: true } });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original"]);
    expect(showSnackbar).toHaveBeenCalledTimes(1);
    expect(showSnackbar).toHaveBeenCalledWith(
      i18n.t("playground:suggestion.errors.validation", { lng: language }),
      expect.anything(),
    );
  });

  it("imports distinct hand-offs with the same question only once each", () => {
    const { getLocation } = setup({ suggestionHandoff: handoff("first") });
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", "Same question"]);
    fireEvent.click(screen.getByText("First"));
    expect(getLocation().state).toBeNull();
    expect(useChatStore.getState().chatHistoriesDescriptions).toHaveLength(2);
    fireEvent.click(screen.getByText("Second"));
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", "Same question", "Same question"]);
    fireEvent.click(screen.getByText("First"));
    expect(useChatStore.getState().chatHistoriesDescriptions).toHaveLength(3);
    expect(showSnackbar).toHaveBeenCalledTimes(2);
  });

  it("persists the imported conversation and selects it", () => {
    const { getLocation } = setup({ suggestionHandoff: handoff("persisted") });

    expect(JSON.parse(localStorage.getItem("chatHistories") || "[]").map(
      (history: ChatHistory) => history.description,
    )).toEqual(["Original", "Same question"]);
    expect(localStorage.getItem("currentChatIndex")).toBe("1");
    expect(getLocation().state).toBeNull();
  });

  it.each(["chatHistories", "currentChatIndex"])("warns when saving %s fails", (failedKey) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === failedKey) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      write.call(this, key, value);
    });

    const { getLocation } = setup({ suggestionHandoff: handoff("unsaved") });

    expect(getLocation().state).toBeNull();
    expect(localStorage.getItem("currentChatIndex")).toBe("0");
    expect(useChatStore.getState().currentChatIndex).toBe(1);
    expect(useChatStore.getState().getCurrentChatHistory().description).toBe("Same question");
    expect(useChatStore.getState().chatHistoriesDescriptions).toEqual(["Original", "Same question"]);
    expect(showSnackbar).toHaveBeenCalledWith(
      i18n.t("playground:suggestion.errors.save"),
      expect.anything(),
    );
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to save imported suggestion to localStorage",
      expect.any(DOMException),
    );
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

  it("renders citation titles as literal, descriptive link text", () => {
    const title = "# Guide [extra](https://other.example/)\n- **bold** `code` <b>HTML</b> \\ ! |";
    setup({
      suggestionHandoff: {
        ...handoff("citation-title"),
        context: { ...context, citations: [{ title, url: "https://example.com/source" }] },
      },
    });
    const completion = useChatStore.getState().getCurrentChatHistory().chatItems[1];
    if (!("message" in completion)) throw new Error("Expected an imported completion");
    const { container } = render(<Markdown remarkPlugins={[remarkGfm]}>{completion.message.content}</Markdown>);

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link", { name: title.replace(/\s+/g, " ") }))
      .toHaveAttribute("href", "https://example.com/source");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(container.querySelector("h1, h2, h3, h4, strong, code, b")).toBeNull();
  });

  it.each([
    ["https://example.com/a file(1).pdf", "https://example.com/a%20file(1).pdf"],
    ["https://example.com/two  spaces.pdf", "https://example.com/two%20%20spaces.pdf"],
    ["https://example.com/a>b<c.pdf", "https://example.com/a%3Eb%3Cc.pdf"],
  ])("preserves a citation destination containing Markdown delimiters: %s", (url, expectedHref) => {
    setup({
      suggestionHandoff: {
        ...handoff("citation-url"),
        context: { ...context, citations: [{ title: "Source document", url }] },
      },
    });
    const completion = useChatStore.getState().getCurrentChatHistory().chatItems[1];
    if (!("message" in completion)) throw new Error("Expected an imported completion");
    render(<Markdown remarkPlugins={[remarkGfm]}>{completion.message.content}</Markdown>);

    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "Source document" })).toHaveAttribute("href", expectedHref);
  });
});
