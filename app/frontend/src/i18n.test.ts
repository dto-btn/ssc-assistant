import { afterEach, describe, expect, it, vi } from "vitest";

describe("language preference", () => {
  afterEach(() => {
    vi.doUnmock("js-cookie");
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function initialize(savedLanguage: string | undefined, protocol = "http:") {
    vi.resetModules();
    const set = vi.fn();
    vi.doMock("js-cookie", () => ({
      default: { get: vi.fn(() => savedLanguage), set },
    }));
    vi.stubGlobal("location", { protocol });
    const { default: i18n } = await import("./i18n");
    return { i18n, set };
  }

  it.each([
    [undefined, "en"],
    ["de", "en"],
    ["en", "en"],
    ["fr", "fr"],
    ["fr-CA", "fr"],
    ["en-US", "en"],
  ])("initializes cookie %s as supported language %s", async (cookie, expected) => {
    const { i18n, set } = await initialize(cookie);
    expect(i18n.language).toBe(expected);
    expect(set).toHaveBeenLastCalledWith("lang_setting", expected, {
      expires: 30, path: "/", sameSite: "lax", secure: false,
    });
  });

  it("writes secure cookies on HTTPS when the language changes", async () => {
    const { i18n, set } = await initialize("en", "https:");
    await i18n.changeLanguage("fr");
    expect(set).toHaveBeenLastCalledWith("lang_setting", "fr", {
      expires: 30, path: "/", sameSite: "lax", secure: true,
    });
  });

  it("does not persist unsupported language change events", async () => {
    const { i18n, set } = await initialize("en");
    set.mockClear();
    await i18n.changeLanguage("de");
    expect(set).not.toHaveBeenCalled();
  });
});
