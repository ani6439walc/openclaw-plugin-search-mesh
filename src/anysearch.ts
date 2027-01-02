import {
  bearer,
  bodyText,
  Failure,
  json,
  post,
  record,
  redactPayload,
  rows,
  text,
  type SearchMode,
} from "./shared.js";

const MCP_ENDPOINT = "https://api.anysearch.com/mcp";
const REST_SEARCH_ENDPOINT = "https://api.anysearch.com/v1/search";

export const PAPER_LABELS = [
  "Title",
  "Authors",
  "OpenAlex ID",
  "DOI",
  "Type",
  "Venue",
  "Publication date",
  "Publication year",
  "Citation count",
  "Open access",
] as const;

export const IMAGE_LABELS = [
  "Source",
  "Domain",
  "Dimensions",
  "Creator",
  "Author",
  "License",
] as const;

type ToolResult = {
  structuredContent?: unknown;
  content?: unknown;
  _meta?: unknown;
};

function toolText(result: ToolResult): string {
  return rows(result.content)
    .map((entry) => text(record(entry).text))
    .filter(Boolean)
    .join("\n");
}

async function rpcResponse(
  response: Response,
  id: number,
): Promise<Record<string, unknown>> {
  if (!response.headers.get("content-type")?.includes("text/event-stream")) {
    return record(JSON.parse(await bodyText(response)));
  }
  const reader = response.body
    ?.pipeThrough(new TextDecoderStream())
    .getReader();
  if (!reader) throw new Failure("invalid_response");
  let pending = "";
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Failure("invalid_response");
      size += chunk.value.length;
      if (size > 2_000_000) throw new Failure("response_too_large");
      pending += chunk.value;
      const events = pending.split(/\r?\n\r?\n/);
      pending = events.pop() ?? "";
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        const payload = record(JSON.parse(data));
        if (payload.id === id) return payload;
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function openAnySearch(key: string, signal: AbortSignal) {
  const headers: Record<string, string> = {
    ...bearer(key),
    accept: "application/json, text/event-stream",
    "X-Anysearch-Client": "mcp/1.0.0",
  };
  let id = 0;
  const initialize = await post(
    MCP_ENDPOINT,
    {
      jsonrpc: "2.0",
      id: ++id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "openclaw-search-mesh", version: "2026.12.27" },
      },
    },
    signal,
    headers,
  );
  const init = await rpcResponse(initialize, id);
  const version = text(record(init.result).protocolVersion);
  if (init.id !== id || init.error || !version)
    throw new Failure("mcp_initialization_failed");
  headers["MCP-Protocol-Version"] = version;
  const sessionId = initialize.headers.get("mcp-session-id");
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  const notification = await post(
    MCP_ENDPOINT,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    signal,
    headers,
  );
  void notification.body?.cancel().catch(() => {});
  return async (
    name: string,
    args: Record<string, unknown>,
    callSignal = signal,
  ): Promise<ToolResult> => {
    const callId = ++id;
    const response = await post(
      MCP_ENDPOINT,
      {
        jsonrpc: "2.0",
        id: callId,
        method: "tools/call",
        params: { name, arguments: args },
      },
      callSignal,
      headers,
    );
    const envelope = await rpcResponse(response, callId);
    const result = record(envelope.result);
    if (envelope.id !== callId || envelope.error || result.isError)
      throw new Failure("mcp_tool_error");
    return record(redactPayload(result, key));
  };
}

type Call = Awaited<ReturnType<typeof openAnySearch>>;

export async function anySearchExtract(call: Call, url: string) {
  const result = await call("extract", { url });
  const value = record(result.structuredContent);
  return {
    text: text(value.content) || toolText(result),
    title: text(value.title),
    url: text(value.url),
  };
}

export function parseAnySearchFields(
  input: string,
  labels: readonly string[],
): Record<string, string> {
  if (!input) return {};
  const escaped = labels.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const splitter = new RegExp(`(?:^|\\s)(${escaped.join("|")}): `);
  const parts = input.split(splitter);
  const fields: Record<string, string> = {};
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const label = parts[i];
    const value = parts[i + 1]?.trim() ?? "";
    if (label && value) fields[label] = value;
  }
  return fields;
}

function parsePaperRow(row: Record<string, unknown>) {
  const url = text(row.url);
  if (!url) return undefined;
  const content = text(row.content);
  const sepIndex = content.indexOf(" Abstract: ");
  const header = sepIndex === -1 ? content : content.slice(0, sepIndex);
  const abstract =
    sepIndex === -1
      ? ""
      : content.slice(sepIndex + " Abstract: ".length).trim();
  const fields = parseAnySearchFields(header, PAPER_LABELS);
  const authors = (fields.Authors ?? "")
    .split(", ")
    .map((a) => a.trim())
    .filter(Boolean);
  const doi = (fields.DOI ?? "").replace(/^https?:\/\/doi\.org\//i, "").trim();
  const venue = fields.Venue || undefined;
  const pdfUrl = url.includes("//arxiv.org/abs/")
    ? url.replace("/abs/", "/pdf/")
    : undefined;
  const publishedAt =
    text(row.published_at) ||
    fields["Publication date"] ||
    fields["Publication year"] ||
    undefined;

  return {
    url,
    title: text(row.title) || url,
    snippet: abstract || text(row.snippet) || "",
    ...(publishedAt ? { published_at: publishedAt } : {}),
    ...(authors.length ? { authors } : {}),
    ...(venue ? { venue } : {}),
    ...(doi ? { doi } : {}),
    ...(pdfUrl ? { pdf_url: pdfUrl } : {}),
  };
}

function parseImageRow(row: Record<string, unknown>) {
  const url = text(row.url);
  if (!url) return undefined;
  const content = text(row.content);
  const spaceIdx = content.indexOf(" ");
  const imgSrc = spaceIdx === -1 ? content : content.slice(0, spaceIdx);
  const info = spaceIdx === -1 ? "" : content.slice(spaceIdx + 1);
  if (!imgSrc.startsWith("https://") && !imgSrc.startsWith("http://")) {
    return undefined;
  }
  const fields = parseAnySearchFields(info, IMAGE_LABELS);
  const resolution = fields.Dimensions
    ? fields.Dimensions.replace(/x/i, " x ")
    : undefined;
  const author = fields.Author || fields.Creator || "";
  const snippetParts = [fields.Source, resolution, author].filter(Boolean);

  return {
    url,
    img_src: imgSrc,
    title: text(row.title) || "",
    snippet: snippetParts.join(" | "),
    ...(resolution ? { resolution } : {}),
  };
}

function parseWebRow(row: Record<string, unknown>) {
  const url = text(row.url);
  if (!url) return undefined;
  const publishedAt = text(row.published_at) || undefined;
  return {
    url,
    title: text(row.title) || url,
    snippet: text(row.snippet) || text(row.content) || "",
    ...(publishedAt ? { published_at: publishedAt } : {}),
  };
}

async function postRestSearch(
  options: {
    query: string;
    maxResults: number;
    tag?: string;
    tagParams?: Record<string, unknown>;
    language?: string;
    apiKey?: string;
  },
  signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
  const body: Record<string, unknown> = {
    query: options.query,
    max_results: options.maxResults,
  };
  if (options.tag) {
    body.tag = options.tag;
    if (options.tagParams && Object.keys(options.tagParams).length > 0) {
      body.params = options.tagParams;
    }
  }
  if (options.language) {
    body.language = options.language;
  }
  const headers: Record<string, string> = options.apiKey
    ? bearer(options.apiKey)
    : {};
  const response = await json(
    await post(REST_SEARCH_ENDPOINT, body, signal, headers),
    options.apiKey ?? "",
  );
  if (response.code !== 0) {
    throw new Failure("backend_error");
  }
  const data = record(response.data);
  return rows(data.results).map(record);
}

export type AnySearchRestParams = {
  query: string;
  mode: SearchMode;
  count: number;
  language?: string;
  apiKey?: string;
};

export async function anySearchRest(
  params: AnySearchRestParams,
  signal: AbortSignal,
): Promise<Record<string, unknown>[]> {
  signal.throwIfAborted();
  const maxResults = Math.max(1, Math.min(10, params.count));

  if (params.mode === "tech") {
    const [docRes, qaRes] = await Promise.allSettled([
      postRestSearch(
        {
          query: params.query,
          maxResults,
          tag: "code.doc",
          language: params.language,
          apiKey: params.apiKey,
        },
        signal,
      ),
      postRestSearch(
        {
          query: params.query,
          maxResults,
          tag: "code.qa",
          language: params.language,
          apiKey: params.apiKey,
        },
        signal,
      ),
    ]);
    if (docRes.status === "rejected" && qaRes.status === "rejected") {
      throw docRes.reason;
    }
    const merged: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const combined = [
      ...(docRes.status === "fulfilled" ? docRes.value : []),
      ...(qaRes.status === "fulfilled" ? qaRes.value : []),
    ];
    for (const raw of combined) {
      const parsed = parseWebRow(raw);
      if (!parsed || seen.has(parsed.url)) continue;
      seen.add(parsed.url);
      merged.push(parsed);
    }
    return merged;
  }

  if (params.mode === "academic") {
    const rawRows = await postRestSearch(
      {
        query: params.query,
        maxResults,
        tag: "academic.paper",
        language: params.language,
        apiKey: params.apiKey,
      },
      signal,
    );
    return rawRows
      .map(parsePaperRow)
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
  }

  if (params.mode === "images") {
    const rawRows = await postRestSearch(
      {
        query: params.query,
        maxResults,
        tag: "resource.image",
        tagParams: { type: "discover" },
        language: params.language,
        apiKey: params.apiKey,
      },
      signal,
    );
    return rawRows
      .map(parseImageRow)
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
  }

  // general, social, news -> general web search (tag omitted)
  const rawRows = await postRestSearch(
    {
      query: params.query,
      maxResults,
      language: params.language,
      apiKey: params.apiKey,
    },
    signal,
  );
  return rawRows
    .map(parseWebRow)
    .filter((item): item is NonNullable<typeof item> => item !== undefined);
}
