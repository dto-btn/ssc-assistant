import { Box, IconButton } from "@mui/material";
import {
  ChatInput,
  Disclaimer,
  DrawerMenu,
  FeedbackForm,
  TopMenuHomePage,
} from "../../components";
import ChatMessagesContainer from "../../containers/ChatMessagesContainer";
import { useTranslation } from "react-i18next";
import { useCallback, useEffect, useRef, useState, memo, useContext } from "react";
import { useMsal } from "@azure/msal-react";
import { isAMessage } from "../../utils";
import { v4 as uuidv4 } from "uuid";
import { bookReservation } from "../../api/api";
import { UserContext } from "../../stores/UserContext";
import { DeleteConversationConfirmation } from "../../components/DeleteConversationConfirmation";
import { useLocation, useNavigate } from "react-router";
import { SuggestionHandoffSchema } from "../../api/suggestionContext.models";
import { z } from "zod";
import { useAppStore } from "../../stores/AppStore";
import Typography from "@mui/material/Typography";
import { SNACKBAR_DEBOUNCE_KEYS, LEFT_MENU_WIDTH } from "../../constants";
import VerticalSplitIcon from "@mui/icons-material/VerticalSplit";
import NewLayout from "../../components/layouts/NewLayout";
import { useChatStore } from "../../stores/ChatStore";
import { PersistenceUtils } from "../../util/persistence";
import { useChatService } from "../../hooks/useChatService";
import { useApiRequestService } from "./useApiRequestService";
import { tt } from "../../i18n/tt";
import Suggestions from "../../components/Suggestions";
import type { PlaygroundExportFormat } from "../../playground/export/sessionExport";

export const escapeMd = (value: string): string =>
  value
    .replace(/[\\`*_{}\[\]()#+\-.!|<>]/g, "\\$&")
    .replace(/\s+/g, " ");

const MainScreen = () => {
  const { t } = useTranslation();
  // Select only what this component needs from stores to minimize re-renders
  const appDrawerIsOpen = useAppStore((s) => s.appDrawer.isOpen);
  const toggleAppDrawer = useAppStore((s) => s.appDrawer.toggle);
  const showSnackbar = useAppStore((s) => s.snackbars.show);
  const enabledTools = useAppStore((s) => s.tools.enabledTools);
  const setEnabledTools = useAppStore((s) => s.tools.setEnabledTools);

  const currentChatIndex = useChatStore((s) => s.currentChatIndex);
  const chatHistoriesDescriptions = useChatStore((s) => s.chatHistoriesDescriptions);
  const getCurrentChatHistory = useChatStore((s) => s.getCurrentChatHistory);
  const setCurrentChatHistory = useChatStore((s) => s.setCurrentChatHistory);
  const setDefaultChatHistory = useChatStore((s) => s.setDefaultChatHistory);
  const getDefaultModel = useChatStore((s) => s.getDefaultModel);
  const setChatHistoriesDescriptions = useChatStore((s) => s.setChatHistoriesDescriptions);
  const quotedText = useChatStore((s) => s.quotedText);
  // Chat store now hydrates at creation
  // Avoid calling getCurrentChatHistory() repeatedly in JSX/effects; keep a stable reference per render
  const currentChatHistory = getCurrentChatHistory();
  const chatService = useChatService();
  const apiRequestService = useApiRequestService();

  // Computes tools to send to API: if conversation has staticTools, they take precedence; otherwise use current enabledTools from app store
  const getEffectiveEnabledTools = (override?: Record<string, boolean>): Record<string, boolean> => {
    const staticTools = currentChatHistory.staticTools || [];
    if (staticTools.length > 0) {
      const record: Record<string, boolean> = {};
      staticTools.forEach((tool) => {
        record[tool] = true;
      });
      return record;
    }
    return override ?? enabledTools;
  };

  const userData = useContext(UserContext);

  const location = useLocation();
  const navigate = useNavigate();
  const [chatIndexToLoadOrDelete, setChatIndexToLoadOrDelete] = useState<
    number | null
  >(null);
  const [showDeleteChatDialog, setShowDeleteChatDialog] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  const { instance } = useMsal();

  const chatRef = useRef<HTMLDivElement>(null);
  const lastCompletionRef = useRef<HTMLDivElement>(null);
  const chatMessageStreamEnd = useRef<HTMLDivElement>(null);
  const [scrollable, setScrollable] = useState(false);

  // Handle scroll events in chat container
  const handleScroll = () => {
    const container = chatRef.current;

    // Check if the chat container is scrolled to the bottom or not scrollable
    if (container) {
      // True if the content is taller than the visible area (scrollable)
      const isScrollable = container.scrollHeight > container.clientHeight + 1;
      // True if the user is NOT at the bottom (allowing for 1px rounding error)
      const notAtBottom = container.scrollTop + container.clientHeight < container.scrollHeight - 1;
      setScrollable(isScrollable && notAtBottom);
    }
  }

  // Scroll to the bottom of the chat container
  const onScrollArrowClick = () => {
    if (chatRef.current) {
      chatRef.current.scrollTo({
        top: chatRef.current.scrollHeight,
        behavior: "smooth",
      });
    }
  };

  // Update scroll state when selected chat changes
  useEffect(() => {
    // If new chat, set scrollable to false
    if (getCurrentChatHistory().chatItems.length === 0) {
      setScrollable(false);
    }

    setTimeout(() => {
      // Check if we need to show scroll arrow after chat change
      handleScroll();

      // Always scroll to top when changing chats or refreshing the page
      if (chatRef.current) {
        chatRef.current.scrollTo({
          top: 0,
          behavior: "auto",
        });
      }

    }, 100); // Slight delay to allow DOM to update
  }, [currentChatIndex, getCurrentChatHistory]);

  const sendMessage = (question: string, attachments: Attachment[]) => {
    apiRequestService.makeApiRequest(
      question,
      userData,
      attachments,
      undefined,
      getEffectiveEnabledTools()
    )
  };

  const replayChat = () => {
    const currentChatHistoryItems = currentChatHistory.chatItems;
    const lastQuestion =
      currentChatHistoryItems[currentChatHistoryItems.length - 2];

    setCurrentChatHistory((prevChatHistory) => {
      const updatedChatHistory = {
        ...prevChatHistory,
        chatItems: prevChatHistory.chatItems.slice(
          0,
          prevChatHistory.chatItems.length - 2
        ),
      };

      chatService.saveChatHistories(updatedChatHistory);
      return updatedChatHistory;
    });

    if (isAMessage(lastQuestion)) {
      apiRequestService.makeApiRequest(
        lastQuestion.content ? lastQuestion.content : "",
        userData,
        undefined,
        lastQuestion.quotedText,
        getEffectiveEnabledTools()
      );
    }
  };

  // Function to stop the chat and append a message indicating the response was stopped
  const stopChat = () => {
    apiRequestService.abortRequest(); // Abort the ongoing request to stop the response


    setCurrentChatHistory((prevChatHistory) => {
      const chatItems = [...prevChatHistory.chatItems];
      if (chatItems.length === 0) return prevChatHistory;

      // Get the last assistant message
      const lastIndex = chatItems.length - 1;
      // Should use a guard, but asserting because last chatItem is always the completion
      const lastItem = chatItems[lastIndex] as Completion;

      // If it's an assistant message (Message type), append the stop text
      if (lastItem && lastItem.message && typeof lastItem.message.content === "string") {
        chatItems[lastIndex] = {
          ...lastItem,
          message: {
            ...lastItem.message,
            content: lastItem.message.content + "\n\n" + t("responseStopped", "You've stopped this response"),
          },
        };
      }

      const updatedChatHistory = {
        ...prevChatHistory,
        chatItems,
      };

      chatService.saveChatHistories(updatedChatHistory);
      return updatedChatHistory;
    });
  };


  const loadChatHistoriesFromStorage = useCallback(() => {
    // No-op: store hydrates itself at creation
    if (!getCurrentChatHistory()) {
      setDefaultChatHistory();
    }
  }, [getCurrentChatHistory, setDefaultChatHistory]);


  const handleLogout = () => {
    instance.logoutRedirect({
      postLogoutRedirectUri: "/",
    });
  };

  const handleExport = useCallback(async (format: PlaygroundExportFormat) => {
    if (!currentChatHistory.chatItems.length) {
      showSnackbar(t("export.disabled.noSession"), undefined, "error");
      return;
    }

    setIsExporting(true);
    try {
      const [
        { downloadSessionExportJson, downloadSessionExportPdf, downloadSessionExportWord },
        { buildLegacySessionExportDocument, resolveLegacyAttachmentData },
      ] = await Promise.all([
        import("../../playground/export/sessionExport"),
        import("../../util/legacyChatExportAdapter"),
      ]);

      const { sessionName, document } = buildLegacySessionExportDocument(
        currentChatHistory,
        currentChatIndex,
      );

      if (format === "json") {
        downloadSessionExportJson(sessionName, document);
      } else if (format === "pdf") {
        await downloadSessionExportPdf(sessionName, document, resolveLegacyAttachmentData);
      } else {
        await downloadSessionExportWord(sessionName, document);
      }

      showSnackbar(t(`export.success.${format}`), undefined, "success");
    } catch (error) {
      console.error("Failed to export current conversation", error);
      showSnackbar(t("export.failed"), SNACKBAR_DEBOUNCE_KEYS.EXPORT_CHAT_ERROR, "error");
    } finally {
      setIsExporting(false);
    }
  }, [currentChatHistory, currentChatIndex, showSnackbar, t]);

  // Scrolls the last updated message (if its streaming, or once done) into view
  useEffect(() => {
    chatMessageStreamEnd.current?.scrollIntoView({ behavior: "smooth" });
  }, [currentChatHistory.uuid, currentChatHistory.chatItems]);

  // Load chat histories and persisted tools if present
  useEffect(() => {
    loadChatHistoriesFromStorage();
  }, [loadChatHistoriesFromStorage]);

  const handleRemoveToastMessage = (indexToRemove: number) => {
    setCurrentChatHistory((prevChatHistory) => {
      const updatedChatHistory = {
        ...prevChatHistory,
        chatItems: prevChatHistory.chatItems.filter(
          (_, itemIndex) => itemIndex !== indexToRemove
        ),
      };

      return updatedChatHistory;
    });
  };

  const handleUpdateEnabledTools = (name: string, forceOn?: boolean) => {
    const updatedTools: Record<string, boolean> = {
      ...enabledTools,
    };
    const toolIsTurningOn: boolean =
      forceOn == true ? true : !enabledTools[name];

    // Finally, update the specific tool's state
    updatedTools[name] = toolIsTurningOn;

    // Update the app store with the new enabled tools
    setEnabledTools(updatedTools);

    // Save the updated tools to local storage
    PersistenceUtils.setEnabledTools(updatedTools);
  };

  const hanldeUpdateModelVersion = (modelName: string) => {
    setCurrentChatHistory((prevChatHistory) => {
      const updatedChatHistory = {
        ...prevChatHistory,
        model: modelName,
      };
      chatService.saveChatHistories(updatedChatHistory);
      return updatedChatHistory;
    });
  };

  const handleDeleteSavedChat = (index: number) => {
    setChatIndexToLoadOrDelete(index);
    setShowDeleteChatDialog(true);
  };

  const deleteSavedChat = () => {
    setShowDeleteChatDialog(false);
    if (chatIndexToLoadOrDelete !== null) {
      chatService.deleteSavedChat(chatIndexToLoadOrDelete);
    }
  };

  const handleCancelDeleteSavedChat = () => {
    setShowDeleteChatDialog(false);
    setChatIndexToLoadOrDelete(null);
  };

  const handleFileUploadError = (toast: ToastMessage) => {
    setCurrentChatHistory((prevChatHistory) => {
      const updatedChatHistory = {
        ...prevChatHistory,
        chatItems: [...prevChatHistory.chatItems, toast],
      };
      chatService.saveChatHistories(updatedChatHistory);
      return updatedChatHistory;
    });
  };

  const handleBookReservation = async (bookingDetails: BookingConfirmation) => {
    let toast: ToastMessage;
    try {
      await bookReservation(bookingDetails);
      toast = {
        toastMessage: `${t("booking.success")} ${bookingDetails.startDate}`,
        isError: false,
      };
    } catch (error) {
      toast = {
        toastMessage: `${t("booking.fail")} ${error}`,
        isError: true,
      };
    }

    setCurrentChatHistory((prevChatHistory) => {
      const updatedChatHistory = {
        ...prevChatHistory,
        chatItems: [...prevChatHistory.chatItems, toast],
      };
      chatService.saveChatHistories(updatedChatHistory);
      return updatedChatHistory;
    });
  };

  // userData is now provided by App via context; no local fetch here

  const processedSuggestionRef = useRef(new Set<string>());
  const invalidSuggestionLocationsRef = useRef(new Set<string>());
  useEffect(() => {
    const stateResult = z.record(z.unknown()).safeParse(location.state);
    if (!stateResult.success || !Object.hasOwn(stateResult.data, "suggestionHandoff")) {
      return;
    }

    const parsed = SuggestionHandoffSchema.safeParse(stateResult.data.suggestionHandoff);
    if (!parsed.success) {
      if (!invalidSuggestionLocationsRef.current.has(location.key)) {
        invalidSuggestionLocationsRef.current.add(location.key);
        console.error("Suggestion hand-off failed validation", parsed.error.issues);
        showSnackbar(t("playground:suggestion.errors.validation"), SNACKBAR_DEBOUNCE_KEYS.SUGGEST_CONTEXT_ERROR);
      }
      navigate(
        { pathname: location.pathname, search: location.search, hash: location.hash },
        { replace: true, state: null },
      );
      return;
    }

    const parsedSuggestionContext = parsed.data;
    if (processedSuggestionRef.current.has(parsedSuggestionContext.handoffId)) {
      return;
    }
    processedSuggestionRef.current.add(parsedSuggestionContext.handoffId);
    if (parsedSuggestionContext.success) {
      let conversationString = "";
      conversationString += parsedSuggestionContext.context.content;
      conversationString += "\n\n";
      conversationString += parsedSuggestionContext.context.citations
        .map((citation) => {
          const url = citation.url.replace(/[<>\s]/g, (character) => encodeURIComponent(character));
          return `- [${escapeMd(citation.title)}](<${url}>)`;
        })
        .join("\n");

      // now create a new conversation with the context
      const savedChatHistories = PersistenceUtils.getChatHistories();
      const newChatIndex = savedChatHistories.length;
      const newChatHistory: ChatHistory = {
        chatItems: [
          {
            role: "user",
            content: parsedSuggestionContext.context.original_query,
          },
          {
            language: parsedSuggestionContext.context.language,
            message: {
              role: "assistant",
              content: conversationString,
            },
          },
        ],
        description: parsedSuggestionContext.context.original_query,
        uuid: uuidv4(),
        model: getDefaultModel(),
        isTopicSet: true, // Set to true since we have a topic
        staticTools: [],
      };
      let saved = true;
      try {
        PersistenceUtils.setChatHistories([...savedChatHistories, newChatHistory]);
      } catch (error) {
        saved = false;
        console.error("Failed to save imported suggestion to localStorage", error);
      }
      chatService.setCurrentChatIndex(newChatIndex);
      setCurrentChatHistory(newChatHistory);
      setChatHistoriesDescriptions([
        ...savedChatHistories.map(
          (history, index) => history.description || `Conversation ${index + 1}`,
        ),
        parsedSuggestionContext.context.original_query,
      ]);
      if (saved) {
        showSnackbar(
          t("playground:suggestion.opened"),
          undefined,
          "info",
        );
      } else {
        showSnackbar(
          t("playground:suggestion.errors.save"),
          SNACKBAR_DEBOUNCE_KEYS.SUGGEST_CONTEXT_ERROR,
        );
      }
    } else {
      const showError = (msg: string) => {
        showSnackbar(
          msg,
          SNACKBAR_DEBOUNCE_KEYS.SUGGEST_CONTEXT_ERROR
        );
        console.error("ERROR: parsedSuggestionContext", msg);
      };
      switch (parsedSuggestionContext.errorReason) {
        case "redirect_because_context_missing":
          showError(t("playground:suggestion.errors.missing"));
          break;
        case "redirect_because_context_validation_failed":
          showError(
            t("playground:suggestion.errors.validation")
          );
          break;
        case "redirect_because_server_returned_success_false":
          showError(
            t("playground:suggestion.errors.server")
          );
          break;
        case "redirect_with_unknown_error":
        default:
          showError(
            t("playground:suggestion.errors.unknown")
          );
      }
    }
    navigate(
      { pathname: location.pathname, search: location.search, hash: location.hash },
      { replace: true, state: null },
    );
  }, [
    location.state,
    location.key,
    location.pathname,
    location.search,
    location.hash,
    navigate,
    t,
    showSnackbar,
    chatHistoriesDescriptions,
    chatService,
    getDefaultModel,
    setChatHistoriesDescriptions,
    setCurrentChatHistory,
  ]);

  const onSuggestionClicked = (
    question: string,
    tool: string,
    isStatic: boolean
  ) => {
    const shouldAutoRenameFromSuggestion = () => {
      if (currentChatHistory.isTopicSet) {
        return false;
      }

      const description = (currentChatHistory.description || "").trim();
      if (!description || description === "...") {
        return true;
      }

      const defaultTitle = `Conversation ${currentChatIndex + 1}`;
      if (description === defaultTitle) {
        return true;
      }

      const normalizedDescription = description.replace(/\s+/g, " ");
      return /^New Chat \d+$/i.test(normalizedDescription);
    };

    const buildTitleFromSuggestion = (raw: string, maxWords = 6): string | null => {
      const normalized = raw.trim();
      if (!normalized) {
        return null;
      }

      let normalizedMaxWords = Number.isFinite(maxWords) ? Math.floor(maxWords) : 1;
      if (normalizedMaxWords < 1) {
        normalizedMaxWords = 1;
      }

      const words = normalized.split(/\s+/).filter(Boolean);
      if (!words.length) {
        return null;
      }

      const truncated = words.slice(0, normalizedMaxWords).join(" ");
      const title = words.length > normalizedMaxWords ? `${truncated}…` : truncated;
      return title ? `${title.charAt(0).toUpperCase()}${title.slice(1)}` : null;
    };

    if (shouldAutoRenameFromSuggestion()) {
      const derivedTitle = buildTitleFromSuggestion(question);
      if (derivedTitle) {
        chatService.renameChat(derivedTitle, currentChatIndex);
      }
    }

    const updatedTools: Record<string, boolean> = {
      ...enabledTools,
    };
    updatedTools[tool] = true;

    // if we have a tool passed as static we update the current chat to stick to that tool
    if (isStatic)
      setCurrentChatHistory((prevChatHistory) => {
        const updatedChatHistory: ChatHistory = {
          ...prevChatHistory,
          staticTools: [tool],
        };
        chatService.saveChatHistories(updatedChatHistory);
        return updatedChatHistory;
      });

  setEnabledTools(updatedTools);
    PersistenceUtils.setEnabledTools(updatedTools);
    apiRequestService.makeApiRequest(
      question,
      userData,
      undefined,
      undefined,
      getEffectiveEnabledTools(updatedTools)
    );
  };

  return (
    <UserContext.Provider value={userData}>
      <NewLayout
        appBar={
          <TopMenuHomePage
            childrenLeftOfLogo={
              <>
                <IconButton
                  id="open-drawer-button"
                  sx={{
                    color: "white",
                  }}
                  onClick={() => toggleAppDrawer()}
                  aria-label={tt("drawer.icon.title")}
                  title={tt("drawer.icon.title")}
                >
                  <VerticalSplitIcon />
                </IconButton>
              </>
            }
            enabledTools={enabledTools}
            handleUpdateEnabledTools={handleUpdateEnabledTools}
            handleSelectedModelChanged={hanldeUpdateModelVersion}
            selectedModel={currentChatHistory.model}
            logout={handleLogout}
            onExport={handleExport}
            isExportDisabled={!currentChatHistory.chatItems.length}
            isExporting={isExporting}
          />
        }
        appDrawerContents={
          <DrawerMenu
            chatDescriptions={chatHistoriesDescriptions}
            currentChatIndex={currentChatIndex}
            handleDeleteSavedChat={handleDeleteSavedChat}
            handleLoadSavedChat={chatService.handleLoadSavedChat}
            renameChat={chatService.renameChat}
            onNewChat={chatService.handleNewChat}
          />
        }
      >
        {currentChatHistory.chatItems.length === 0 ? (
          // if 0 chat history
          <Box
            sx={{
              display: "flex",
              flexFlow: "column",
              margin: "auto",
              justifyContent: "center",
              alignItems: "center",
              minHeight: "80vh",
              paddingTop: "3rem",
            }}
            maxWidth="lg"
          >
            <Box
              sx={{
                minWidth: "700px",
                zIndex: 1100,
                bgcolor: "background.default",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "2rem",
              }}
            >
              <Typography
                variant="h1"
                component="h1"
                gutterBottom
                sx={{ fontSize: "3.5rem" }}
              >
                {t("how.can.i.help")}
              </Typography>
              <Suggestions
                onSuggestionClicked={onSuggestionClicked}
                tools={Object.keys(enabledTools).filter(
                  (tool) => enabledTools[tool]
                )}
                regenerateKey={currentChatHistory.uuid}
              />
              <ChatInput
                clearOnSend
                placeholder={t("placeholder")}
                disabled={apiRequestService.isLoading}
                onSend={sendMessage}
                onStop={stopChat}
                quotedText={quotedText}
                onError={handleFileUploadError}
              />
            </Box>
          </Box>
        ) : (
          // If 1 chat history
          <Box
            sx={{
              display: "flex",
              flexFlow: "column",
              minHeight: "100vh",
              margin: "auto",
              position: "fixed",
              top: 0,
              left: appDrawerIsOpen ? LEFT_MENU_WIDTH : 0,
              right: 0,
              bottom: 0,
              paddingTop: "3rem",
            }}
          >
            <Box sx={{ flexGrow: 1 }}></Box>
            <ChatMessagesContainer
              chatHistory={currentChatHistory}
              isLoading={apiRequestService.isLoading}
              replayChat={replayChat}
              handleRemoveToastMessage={handleRemoveToastMessage}
              handleBookReservation={handleBookReservation}
              containerRef={chatRef}
              lastCompletionRef={lastCompletionRef}
              handleScroll={handleScroll}
              onScrollArrowClick={onScrollArrowClick}
              scrollable={scrollable}
            />
            <div style={{ height: "50px" }} />
            <Box
              sx={{
                position: "sticky",
                bottom: 0,
                left: 0,
                right: 0,
                zIndex: 1100,
                bgcolor: "background.default",
              }}
            >
              <ChatInput
                clearOnSend
                placeholder={t("placeholder")}
                disabled={apiRequestService.isLoading}
                onSend={sendMessage}
                onStop={stopChat}
                quotedText={quotedText}
                onError={handleFileUploadError}
              />
            </Box>
          </Box>
        )}
        <Disclaimer />
        <FeedbackForm />
        <DeleteConversationConfirmation
          open={showDeleteChatDialog}
          onClose={handleCancelDeleteSavedChat}
          onDelete={deleteSavedChat}
        />
      </NewLayout>
    </UserContext.Provider>
  );
};

export default memo(MainScreen);
