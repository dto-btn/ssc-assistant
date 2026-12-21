import { describe, expect, it } from "vitest";
import {
  SuggestionContextSchema,
  SuggestionHandoffSchema,
} from "./suggestionContext.models";

const context = {
  success: true,
  language: "fr",
  original_query: "Question",
  timestamp: "2026-11-09T12:00:00.000Z",
  requester: "mysscplus",
  content: "Answer",
  citations: [{ title: "Source", url: "https://example.com/source" }],
};

describe("suggestion context validation", () => {
  it("accepts successful saved API responses with additional fields", () => {
    expect(SuggestionContextSchema.parse({ ...context, id: "saved-id" }))
      .toEqual(context);
  });

  it.each([undefined, null, "not found"])(
    "accepts failure responses with reason %s",
    (reason) => {
      expect(SuggestionContextSchema.safeParse({ success: false, reason }).success)
        .toBe(true);
    },
  );

  it.each([
    { ...context, language: "de" },
    { ...context, timestamp: "not a timestamp" },
    { ...context, citations: [{ title: "Missing URL" }] },
    { success: true },
    null,
  ])("rejects malformed responses", (value) => {
    expect(SuggestionContextSchema.safeParse(value).success).toBe(false);
  });

  it.each([
    ["question", { original_query: "q".repeat(2_000) }, { original_query: "q".repeat(2_001) }],
    ["answer", { content: "a".repeat(100_000) }, { content: "a".repeat(100_001) }],
    ["title", { citations: [{ title: "t".repeat(500), url: "/source" }] }, { citations: [{ title: "t".repeat(501), url: "/source" }] }],
    ["citation count", { citations: Array.from({ length: 50 }, () => ({ title: "Source", url: "/source" })) }, { citations: Array.from({ length: 51 }, () => ({ title: "Source", url: "/source" })) }],
    ["URL", { citations: [{ title: "Source", url: `/${"a".repeat(8_191)}` }] }, { citations: [{ title: "Source", url: `/${"a".repeat(8_192)}` }] }],
  ])("enforces the %s limit on responses and hand-offs", (_field, allowed, oversized) => {
    for (const [value, valid] of [[allowed, true], [oversized, false]] as const) {
      const candidate = { ...context, ...value };
      expect(SuggestionContextSchema.safeParse(candidate).success).toBe(valid);
      expect(SuggestionHandoffSchema.safeParse({
        handoffId: "handoff",
        success: true,
        context: candidate,
      }).success).toBe(valid);
    }
  });

  it.each([
    "https://example.com/source",
    "HTTP://example.com/source",
    "/pmcoe-sept-2025/fr/Charte du projet.docx",
  ])("accepts safe citation URL %s", (url) => {
    const candidate = { ...context, citations: [{ title: "Source", url }] };
    expect(SuggestionContextSchema.safeParse(candidate).success).toBe(true);
    expect(SuggestionHandoffSchema.safeParse({
      handoffId: "handoff", success: true, context: candidate,
    }).success).toBe(true);
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    "java\tscript:alert(1)",
    "data:text/html,hello",
    "ftp://example.com",
    "//example.com/source",
    "/\\example.com/source",
    "https://",
  ])("rejects unsafe citation URL %s", (url) => {
    const unsafeContext = { ...context, citations: [{ title: "Source", url }] };
    expect(SuggestionContextSchema.safeParse(unsafeContext).success).toBe(false);
    expect(SuggestionHandoffSchema.safeParse({
      handoffId: "handoff",
      success: true,
      context: unsafeContext,
    }).success).toBe(false);
  });

  it.each([
    "/source\u0080path",
    "https://example.com/source\u009fpath",
  ])("rejects citation URLs containing C1 control characters", (url) => {
    const unsafeContext = { ...context, citations: [{ title: "Source", url }] };
    expect(SuggestionContextSchema.safeParse(unsafeContext).success).toBe(false);
    expect(SuggestionHandoffSchema.safeParse({
      handoffId: "handoff",
      success: true,
      context: unsafeContext,
    }).success).toBe(false);
  });

  it("rejects malformed navigation hand-offs", () => {
    expect(SuggestionHandoffSchema.safeParse({
      handoffId: "handoff",
      success: true,
      context: { success: false },
    }).success).toBe(false);
    expect(SuggestionHandoffSchema.safeParse({
      handoffId: "",
      success: true,
      context,
    }).success).toBe(false);
  });
});
