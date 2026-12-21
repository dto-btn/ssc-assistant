import { StrictMode } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import MainScreen from "./index";

const mocks = vi.hoisted(() => {
  const history = { chatItems: [], model: "model", uuid: "draft", staticTools: [] };
  return {
    showSnackbar: vi.fn(),
    setCurrentChatHistory: vi.fn(),
    setChatHistoriesDescriptions: vi.fn(),
    setCurrentChatIndex: vi.fn(),
    chatState: {
      currentChatIndex: 0,
      chatHistoriesDescriptions: [],
      getCurrentChatHistory: () => history,
      getDefaultModel: () => "model",
      setDefaultChatHistory: vi.fn(),
      quotedText: "",
    },
  };
});

vi.mock("@azure/msal-react", () => ({ useMsal: () => ({ instance: {} }) }));
vi.mock("../../stores/AppStore", () => ({
  useAppStore: (selector: (state: object) => unknown) => selector({
    appDrawer: { isOpen: false, toggle: vi.fn() },
    snackbars: { show: mocks.showSnackbar },
    tools: { enabledTools: {}, setEnabledTools: vi.fn() },
  }),
}));
vi.mock("../../stores/ChatStore", () => ({
  useChatStore: (selector: (state: object) => unknown) => selector({
    ...mocks.chatState,
    setCurrentChatHistory: mocks.setCurrentChatHistory,
    setChatHistoriesDescriptions: mocks.setChatHistoriesDescriptions,
  }),
}));
vi.mock("../../hooks/useChatService", () => ({
  useChatService: () => ({ setCurrentChatIndex: mocks.setCurrentChatIndex }),
}));
vi.mock("./useApiRequestService", () => ({
  useApiRequestService: () => ({ isLoading: false }),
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

const context = {
  success: true,
  language: "en",
  original_query: "Same question",
  timestamp: "2026-11-09T12:00:00.000Z",
  requester: "mysscplus",
  content: "Answer",
  citations: [{ title: "Source", url: "https://example.com" }],
};

function Navigation() {
  const navigate = useNavigate();
  return (
    <>
      <button onClick={() => navigate("/", {
        state: { suggestionHandoff: { handoffId: "first", success: true, context } },
      })}>Same hand-off</button>
      <button onClick={() => navigate("/", {
        state: { suggestionHandoff: { handoffId: "second", success: true, context } },
      })}>New hand-off</button>
      <MainScreen />
    </>
  );
}

describe("legacy suggestion hand-off", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("reports invalid hand-offs in the current language without importing", async () => {
    await i18n.changeLanguage("fr");
    render(
      <MemoryRouter initialEntries={[{ pathname: "/", state: { suggestionHandoff: { success: true } } }]}>
        <MainScreen />
      </MemoryRouter>,
    );
    expect(mocks.showSnackbar).toHaveBeenCalledWith(
      i18n.t("playground:suggestion.errors.validation"), expect.anything(),
    );
    expect(mocks.setCurrentChatHistory).not.toHaveBeenCalled();
  });

  it("deduplicates hand-offs by ID, not by question", async () => {
    await i18n.changeLanguage("en");
    render(
      <StrictMode>
        <MemoryRouter initialEntries={[{
          pathname: "/", state: { suggestionHandoff: { handoffId: "first", success: true, context } },
        }]}>
          <Navigation />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(mocks.setCurrentChatHistory).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("Same hand-off"));
    expect(mocks.setCurrentChatHistory).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText("New hand-off"));
    await waitFor(() => expect(mocks.setCurrentChatHistory).toHaveBeenCalledTimes(2));
  });
});
