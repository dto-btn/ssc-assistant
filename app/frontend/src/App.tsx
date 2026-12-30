import { InteractionStatus, PublicClientApplication } from "@azure/msal-browser";
import {
  AuthenticatedTemplate,
  UnauthenticatedTemplate,
  useIsAuthenticated,
  useMsal,
} from "@azure/msal-react";
import ConnectingScreen from "./screens/ConnectingScreen";
import { MsalProvider } from "@azure/msal-react";
import { AppErrorBoundary } from ".//AppErrorBoundary";
import { CssBaseline } from "@mui/material";
import { AppRoutes } from "./routes/AppRoutes";
import MSClarity from "./components/MSClarity";
import { AppSnackbars } from "./components/AppSnackbar";
import { useTranslation } from "react-i18next";
import { SuggestionLoadingStatus } from "./routes/SuggestionLoadingStatus";

interface AppProps {
  instance: PublicClientApplication;
}

const SuggestionAuthLoading = () => {
  const { inProgress } = useMsal();
  const isAuthenticated = useIsAuthenticated();
  const isWaiting = inProgress === InteractionStatus.Startup
    || (inProgress === InteractionStatus.HandleRedirect && !isAuthenticated);
  return window.location.pathname === "/suggest-callback" && isWaiting
    ? <SuggestionLoadingStatus />
    : null;
};

export const App = ({ instance }: AppProps) => {
  const { t } = useTranslation();
  // App renders above the router (see AppRoutes), so useLocation() isn't
  // available here. The href below is only a no-JS fallback computed at
  // mount; the onClick handler re-reads location.pathname on every click so
  // client-side route changes (no remount of App) never leave a stale target.
  const skipLinkTargetId = window.location.pathname.startsWith("/playground")
    ? "playground-ask-question"
    : "ask-question";

  return (
    <>
      {/* Skip link for keyboard users to jump to the chat ask input.
          On the playground page, #playground-ask-question is used; elsewhere #ask-question. */}
      <a
        className="skip-link"
        href={`#${skipLinkTargetId}`}
        onClick={(e) => {
          const currentTargetId = window.location.pathname.startsWith("/playground")
            ? "playground-ask-question"
            : "ask-question";
          const target = document.getElementById(currentTargetId);
          if (target) {
            e.preventDefault();
            target.focus();
          }
        }}
      >{t("skip.to.chat.input")}</a>

      <MSClarity />
      <CssBaseline />
      <AppErrorBoundary>
        <MsalProvider instance={instance}>
          <SuggestionAuthLoading />
          <UnauthenticatedTemplate>
            <ConnectingScreen />
          </UnauthenticatedTemplate>
          <AuthenticatedTemplate>
            <AppRoutes />
          </AuthenticatedTemplate>
        </MsalProvider>
      </AppErrorBoundary>
      <AppSnackbars />
    </>
  );
};
