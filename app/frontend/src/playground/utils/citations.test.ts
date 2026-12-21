import { describe, expect, it } from "vitest";

import {
  extractCitationsFromPayload,
  extractCitationsFromPayloadWithOptions,
  extractResponseCitations,
  groupCitationsByUrl,
  mergeCitations,
  processTextWithCitations,
  type Citation,
} from "./citations";

describe("processTextWithCitations", () => {
  it("renumbers legacy [docN] references into sequential markdown links", () => {
    const citations: Citation[] = [
      { title: "Doc One", url: "https://example.com/doc one" },
      { title: "Doc Two", url: "https://example.com/doc-two" },
      { title: "Doc Three", url: "https://example.com/doc-three" },
    ];

    const result = processTextWithCitations(
      "First [doc1], then [doc3].",
      citations,
    );

    expect(result.processedText).toContain("[1](<https://example.com/doc%20one>)");
    expect(result.processedText).toContain("[2](<https://example.com/doc-three>)");
    expect(result.processedText).not.toContain("[doc1]");
    expect(result.citedCitations).toEqual([citations[0], citations[2]]);
    expect(result.citationNumberMapping).toEqual({ 1: 1, 3: 2 });
  });

  it("inserts numbered links for annotation citations when no [docN] markers exist", () => {
    const text = "Alpha beta gamma.";
    const citations: Citation[] = [
      {
        title: "Alpha Source",
        url: "https://example.com/source-a",
        endIndex: 5,
      },
      {
        title: "Gamma Source",
        url: "https://example.com/source-b",
        endIndex: 10,
      },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toContain("[1](<https://example.com/source-a>)");
    expect(result.processedText).toContain("[2](<https://example.com/source-b>)");
    expect(result.citedCitations).toEqual(citations);
    expect(result.citationNumberMapping).toEqual({ 1: 1, 2: 2 });
  });

  it("assigns unique numbers for annotation citations even when URLs repeat", () => {
    const text = "Alpha. Beta.";
    const citations: Citation[] = [
      {
        title: "Shared Source",
        url: "https://example.com/shared",
        endIndex: 6,
      },
      {
        title: "Shared Source",
        url: "https://example.com/shared",
        endIndex: 12,
      },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toContain("[1](<https://example.com/shared>)");
    expect(result.processedText).toContain("[2](<https://example.com/shared>)");
    expect(result.citationNumberMapping).toEqual({ 1: 1, 2: 2 });
  });

  it("uses sentence-level inline insertion when no positions can be inferred", () => {
    const text = "EPS helps project governance. It supports planning and delivery.";
    const citations: Citation[] = [
      { title: "EPS Guide.pdf", url: "/pmcoe/en/eps-guide.pdf" },
      { title: "Delivery Manual.pdf", url: "/pmcoe/en/delivery-manual.pdf" },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toContain("governance. [1](</pmcoe/en/eps-guide.pdf>)");
    expect(result.processedText).toContain("delivery. [2](</pmcoe/en/delivery-manual.pdf>)");
    expect(result.processedText).not.toContain("\n\n[1]");
  });

  it("moves annotation citations outside existing markdown links", () => {
    const text = "See [SSC portal](https://example.com/portal) for details.";
    const linkTextEnd = text.indexOf("portal") + "portal".length;
    const citations: Citation[] = [
      {
        title: "Portal Source",
        url: "https://example.com/portal",
        endIndex: linkTextEnd,
      },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toContain(
      "[SSC portal](https://example.com/portal) [1](<https://example.com/portal>)",
    );
    expect(result.processedText).not.toContain("[SSC portal [1]");
  });

  it("moves annotation citations outside bare urls that markdown later autolinks", () => {
    const text = "See https://example.com/portal for details.";
    const urlMiddle = text.indexOf("example") + "example".length;
    const citations: Citation[] = [
      {
        title: "Portal Source",
        url: "https://example.com/portal",
        endIndex: urlMiddle,
      },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toContain(
      "https://example.com/portal [1](<https://example.com/portal>) for details.",
    );
    expect(result.processedText).not.toContain("https://example [1]");
    expect(result.processedText).not.toContain("https://example.com/[1]");
  });

  it("preserves explicit numeric citation markdown links without inserting duplicate markers", () => {
    const text = "Please review [1](https://example.com/shared.pdf) and [2](https://example.com/shared.pdf).";
    const citations: Citation[] = [
      {
        title: "Shared Source.pdf",
        url: "https://example.com/shared.pdf",
        content: "First shared excerpt.",
      },
      {
        title: "Shared Source.pdf",
        url: "https://example.com/shared.pdf",
        content: "Second shared excerpt.",
      },
    ];

    const result = processTextWithCitations(text, citations);

    expect(result.processedText).toBe(text);
    expect(result.citationNumberMapping).toEqual({ 1: 1, 2: 2 });
    expect(result.citedCitations).toEqual(citations);
  });

  it("skips synthetic local citations while preserving numbering for concrete sources", () => {
    const citations: Citation[] = [
      { title: "Local reference", url: "local-citation://eps-guide-abc123" },
      { title: "EPS Guide.pdf", url: "/pmcoe/en/eps-guide.pdf" },
    ];

    const result = processTextWithCitations(
      "Please review [doc1] and [doc2].",
      citations,
    );

    expect(result.processedText).not.toContain("local-citation://");
    expect(result.processedText).toContain("[1](</pmcoe/en/eps-guide.pdf>)");
    expect(result.processedText).not.toContain("[doc1]");
    expect(result.processedText).not.toContain("[doc2]");
    expect(result.citedCitations).toEqual([citations[1]]);
    expect(result.citationNumberMapping).toEqual({ 2: 1 });
  });
});

describe("groupCitationsByUrl", () => {
  it("includes unreferenced suggestion sources without changing ordinary chat behavior", () => {
    const citations = [
      { title: "Referenced", url: "https://example.com/first" },
      { title: "Additional", url: "https://example.com/extra" },
      { title: "Duplicate", url: "https://example.com/extra" },
    ];
    const processed = processTextWithCitations("Answer [doc1].", citations);
    const groups = groupCitationsByUrl(
      processed.citedCitations, citations, processed.citationNumberMapping, true,
    );
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.displayNumber)).toEqual([1, 2]);
    expect(groups[1].citations).toHaveLength(2);
    expect(groupCitationsByUrl(
      processed.citedCitations, citations, processed.citationNumberMapping,
    )).toHaveLength(1);
  });

  it("numbers distinct unreferenced sources consecutively when duplicates occur in the middle", () => {
    const citations = [
      { title: "Referenced", url: "https://example.com/first" },
      { title: "Extra", url: "https://example.com/extra" },
      { title: "Duplicate", url: "https://example.com/extra" },
      { title: "Last", url: "https://example.com/last" },
    ];
    const processed = processTextWithCitations("Answer [doc1].", citations);
    const groups = groupCitationsByUrl(
      processed.citedCitations, citations, processed.citationNumberMapping, true,
    );

    expect(groups.map((group) => group.displayNumber)).toEqual([1, 2, 3]);
    expect(groups.map((group) => group.citations.length)).toEqual([1, 2, 1]);
  });

  it("does not reserve an unreferenced number for a source cited by a later duplicate", () => {
    const citations = [
      { title: "Early duplicate", url: "https://example.com/first" },
      { title: "Extra", url: "https://example.com/extra" },
      { title: "Referenced", url: "https://example.com/first" },
      { title: "Last", url: "https://example.com/last" },
    ];
    const processed = processTextWithCitations("Answer [doc3].", citations);
    const groups = groupCitationsByUrl(
      processed.citedCitations, citations, processed.citationNumberMapping, true,
    );

    expect(groups.map((group) => group.displayNumber)).toEqual([1, 2, 3]);
    expect(groups.map((group) => group.url)).toEqual([
      "https://example.com/first",
      "https://example.com/extra",
      "https://example.com/last",
    ]);
  });

  it("shows all sources for suggestion answers without doc markers", () => {
    const citations = [
      { title: "First", url: "https://example.com/first" },
      { title: "Second", url: "https://example.com/second" },
    ];
    const processed = processTextWithCitations("Answer without markers.", citations);
    expect(groupCitationsByUrl(
      processed.citedCitations, citations, processed.citationNumberMapping, true,
    ).map((group) => group.displayNumber)).toEqual([1, 2]);
    expect(groupCitationsByUrl([], [], {}, true)).toEqual([]);
  });

  it("groups duplicate urls and keeps the smallest display number", () => {
    const citationA1: Citation = {
      title: "Policy A",
      url: "https://example.com/policy-a",
      content: "chunk 1",
    };
    const citationA2: Citation = {
      title: "Policy A",
      url: "https://example.com/policy-a",
      content: "chunk 2",
    };
    const citationB: Citation = {
      title: "Policy B",
      url: "https://example.com/policy-b",
      content: "chunk b",
    };

    const allCitations = [citationA1, citationA2, citationB];
    const groups = groupCitationsByUrl(
      [citationA1, citationA2, citationB],
      allCitations,
      { 1: 2, 2: 3, 3: 1 },
    );

    expect(groups).toHaveLength(2);
    expect(groups[0].url).toBe("https://example.com/policy-b");
    expect(groups[0].displayNumber).toBe(1);
    expect(groups[1].url).toBe("https://example.com/policy-a");
    expect(groups[1].citations).toHaveLength(2);
    expect(groups[1].displayNumber).toBe(2);
  });
});

describe("extractResponseCitations", () => {
  it("extracts url_citation annotations from responses output", () => {
    const citations = extractResponseCitations({
      output: [
        {
          content: [
            {
              annotations: [
                {
                  type: "url_citation",
                  title: "Source A",
                  url: "https://example.com/a",
                  text: "Excerpt A",
                  start_index: 2,
                  end_index: 12,
                },
                {
                  type: "not_a_citation",
                  title: "Ignore",
                  url: "https://example.com/ignore",
                },
              ],
            },
          ],
        },
      ],
    });

    expect(citations).toEqual([
      {
        title: "Source A",
        url: "https://example.com/a",
        content: "Excerpt A",
        startIndex: 2,
        endIndex: 12,
      },
    ]);
  });
});

describe("extractCitationsFromPayload", () => {
  it("extracts citation annotations from stream-style event payloads", () => {
    const citations = extractCitationsFromPayload({
      type: "response.output_text.annotation.added",
      annotation: {
        type: "url_citation",
        title: "Stream Source",
        url: "https://example.com/stream-source",
        text: "stream excerpt",
        start_index: 4,
        end_index: 20,
      },
    });

    expect(citations).toEqual([
      {
        title: "Stream Source",
        url: "https://example.com/stream-source",
        content: "stream excerpt",
        startIndex: 4,
        endIndex: 20,
      },
    ]);
  });

  it("extracts citation-like entries from MCP payloads in citations arrays", () => {
    const citations = extractCitationsFromPayload({
      type: "response.mcp_call.completed",
      result: {
        citations: [
          {
            title: "EPS Guide",
            url: "https://example.com/eps-guide",
            content: "EPS citation excerpt",
          },
        ],
      },
    });

    expect(citations).toEqual([
      {
        title: "EPS Guide",
        url: "https://example.com/eps-guide",
        content: "EPS citation excerpt",
        startIndex: undefined,
        endIndex: undefined,
      },
    ]);
  });

  it("ignores citations when URL metadata is missing", () => {
    const citations = extractCitationsFromPayload({
      type: "response.mcp_call.completed",
      result: {
        citations: [
          {
            title: "EPS Guide.pdf",
            content: "EPS citation excerpt",
          },
        ],
      },
    });

    expect(citations).toEqual([]);
  });

  it("extracts citations from JSON-string payload fields", () => {
    const citations = extractCitationsFromPayload({
      type: "response.mcp_call.completed",
      result: JSON.stringify({
        citations: [
          {
            title: "JSON Citation",
            url: "https://example.com/json-citation",
            content: "json excerpt",
          },
        ],
      }),
    });

    expect(citations).toEqual([
      {
        title: "JSON Citation",
        url: "https://example.com/json-citation",
        content: "json excerpt",
        startIndex: undefined,
        endIndex: undefined,
      },
    ]);
  });

  it("filters out metadata noise entries like query/doc id while keeping real citations", () => {
    const citations = extractCitationsFromPayload({
      result: {
        citations: [
          { title: "query", content: "EPS guidance" },
          { title: "Doc id", content: "123456" },
          {
            title: "management-operating-guide-en-pdf",
            source_path: "/pmcoe/en/management-operating-guide-en-pdf",
            content: "Meaningful excerpt from source document.",
          },
        ],
      },
    });

    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe("management-operating-guide-en-pdf");
  });

  it.each(["pdf", "docx"])("extracts %s source_path + article/page metadata into rich citation details", (extension) => {
    const fileName = `Project Management Operating Guide EN.${extension}`;
    const citations = extractCitationsFromPayload({
      result: {
        citations: [
          {
            file_name: fileName,
            source_path: `/pmcoe-sept-2025/en/${fileName}`,
            article: "F.1 Enterprise Portfolio System (EPS) is SSC's system of record.",
            page_number: 71,
          },
        ],
      },
    });

    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe(fileName);
    expect(citations[0].url).toBe(`/pmcoe-sept-2025/en/${fileName}`);
    expect(citations[0].content).toContain("Page 71");
    expect(citations[0].content).toContain("F.1 Enterprise Portfolio System");
  });

  it.each(["pdf", "docx"])("infers PMCOE %s source_path from file name when PMCOE routing is active", (extension) => {
    const fileName = `Project Management Operating Guide EN.${extension}`;
    const citations = extractCitationsFromPayloadWithOptions(
      {
        type: "response.mcp_call.completed",
        result: {
          citations: [
            {
              file_name: fileName,
              article: "F.1 Enterprise Portfolio System (EPS) is SSC's system of record.",
              page_number: 71,
            },
          ],
        },
      },
      {
        enablePmcoePathInference: true,
        pmcoeContainer: "pmcoe-sept-2025",
      },
    );

    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe(fileName);
    expect(citations[0].url).toBe(`/pmcoe-sept-2025/en/${fileName}`);
    expect(citations[0].content).toContain("Page 71");
  });

  it("retains a DOCX slug title with a concrete source path and metadata-only content", () => {
    const citations = extractCitationsFromPayload({
      citations: [
        {
          title: "charter-en-docx",
          source_path: "/pmcoe-sept-2025/en/Charter EN.docx",
          content: "metadata",
        },
        {
          title: "metadata",
          source_path: "/pmcoe-sept-2025/en/metadata",
          content: "metadata",
        },
      ],
    });

    expect(citations).toHaveLength(1);
    expect(citations[0].title).toBe("charter-en-docx");
    expect(citations[0].url).toBe("/pmcoe-sept-2025/en/Charter EN.docx");
    const processed = processTextWithCitations("See [doc1].", citations);
    expect(processed.processedText).toBe(
      "See [1](</pmcoe-sept-2025/en/Charter%20EN.docx>).",
    );
    expect(processed.citedCitations).toEqual(citations);
    expect(processed.citationNumberMapping).toEqual({ 1: 1 });
  });

  it("infers a French DOCX path using language metadata and the configured container", () => {
    const citations = extractCitationsFromPayloadWithOptions(
      {
        citations: [
          {
            file_name: "PMCOE Réalisation.docx",
            language: "fr",
          },
        ],
      },
      {
        enablePmcoePathInference: true,
        pmcoeContainer: "pmcoe-latest",
        preferredLanguage: "en",
      },
    );

    expect(citations).toHaveLength(1);
    expect(citations[0].url).toBe("/pmcoe-latest/fr/PMCOE Réalisation.docx");
  });

  it.each(["pdf", "docx"])("does not infer PMCOE %s paths when PMCOE routing is not active", (extension) => {
    const citations = extractCitationsFromPayloadWithOptions(
      {
        type: "response.mcp_call.completed",
        result: {
          citations: [
            {
              file_name: `Project Management Operating Guide EN.${extension}`,
              article: "F.1 Enterprise Portfolio System (EPS) is SSC's system of record.",
              page_number: 71,
            },
          ],
        },
      },
      {
        enablePmcoePathInference: false,
      },
    );

    expect(citations).toEqual([]);
  });
});

describe("mergeCitations", () => {
  it("deduplicates citations across response/event extraction passes", () => {
    const merged = mergeCitations(
      [
        {
          title: "A",
          url: "https://example.com/a",
          content: "same",
          startIndex: 1,
          endIndex: 2,
        },
      ],
      [
        {
          title: "A",
          url: "https://example.com/a",
          content: "same",
          startIndex: 1,
          endIndex: 2,
        },
      ],
    );

    expect(merged).toHaveLength(1);
  });
});