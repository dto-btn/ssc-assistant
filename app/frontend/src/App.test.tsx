import { InteractionStatus, PublicClientApplication } from "@azure/msal-browser";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PropsWithChildren } from "react";
import { App } from "./App";
import i18n from "./i18n";

const auth = vi.hoisted(() => ({ inProgress: "startup", authenticated: false }));
const instance = new PublicClientApplication({ auth: { clientId: "test-client" } });

vi.mock("@azure/msal-react", () => ({
  MsalProvider: ({ children }: PropsWithChildren) => children,
  useMsal: () => ({ inProgress: auth.inProgress }),
  useIsAuthenticated: () => auth.authenticated,
  AuthenticatedTemplate: ({ children }: PropsWithChildren) => auth.authenticated ? children : null,
  UnauthenticatedTemplate: () => null,
}));
vi.mock("./routes/AppRoutes", () => ({ AppRoutes: () => <div>Routes</div> }));
vi.mock("./screens/ConnectingScreen", () => ({ default: () => null }));
vi.mock("./components/MSClarity", () => ({ default: () => null }));
vi.mock("./components/AppSnackbar", () => ({ AppSnackbars: () => null }));

describe("suggestion authentication loading", () => {
  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it.each([InteractionStatus.Startup, InteractionStatus.HandleRedirect])(
    "shows status during %s when not authenticated",
    (status) => {
      window.history.replaceState(null, "", "/suggest-callback");
      auth.inProgress = status;
      auth.authenticated = false;
      render(<App instance={instance} />);
      expect(screen.getByRole("status")).toHaveTextContent(i18n.t("playground:suggestion.loading"));
    },
  );

  it("does not show the authentication status once authenticated", () => {
    window.history.replaceState(null, "", "/suggest-callback");
    auth.inProgress = InteractionStatus.None;
    auth.authenticated = true;
    render(<App instance={instance} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByText("Routes")).toBeVisible();
  });

  it("does not show the suggestion status on other routes", () => {
    auth.inProgress = InteractionStatus.Startup;
    auth.authenticated = false;
    render(<App instance={instance} />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
