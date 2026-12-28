import {
  abortable,
  bearer,
  bodyText,
  deadline,
  Failure,
  post,
  record,
  redactPayload,
  rows,
  text,
} from "./shared.js";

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

const endpoint = "https://api.anysearch.com/mcp";

export async function openAnySearch(key: string, signal: AbortSignal) {
  const headers: Record<string, string> = {
    ...bearer(key),
    accept: "application/json, text/event-stream",
    "X-Anysearch-Client": "mcp/1.0.0",
  };
  let id = 0;
  const initialize = await post(
    endpoint,
    {
      jsonrpc: "2.0",
      id: ++id,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "openclaw-search-mesh", version: "2026.12.21" },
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
    endpoint,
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
      endpoint,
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
type Parameter = {
  name: string;
  required: boolean;
  declaration: string | Record<string, unknown>;
};
type Subdomain = {
  name: string;
  descriptions: string[];
  parameters: Parameter[];
};

function markdownTables(markdown: string) {
  const tables: Record<string, string>[][] = [];
  let headers: string[] = [];
  let current: Record<string, string>[] | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (!/(?<!\\)\|/.test(line)) {
      headers = [];
      current = undefined;
      continue;
    }
    const cells = line
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim().replace(/^\*\*(.*)\*\*$/, "$1"));
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) {
      if (headers.length !== cells.length) continue;
      current = [];
      tables.push(current);
    } else if (current && cells.length === headers.length) {
      current.push(
        Object.fromEntries(headers.map((header, i) => [header, cells[i]])),
      );
    } else if (!current) {
      headers = cells.map((cell) => cell.toLowerCase().replace(/[^a-z]/g, ""));
    }
  }
  return tables.flat();
}

function unquoteMarkdown(value: string) {
  return value.replace(/`([^`]+)`/g, "$1");
}

function markdownParameter(declaration: string, required?: boolean): Parameter {
  const value = unquoteMarkdown(declaration);
  return {
    name: value.match(/^[\w-]+/)?.[0] ?? "",
    required:
      required ??
      !/^[\w-]+\?|\(\s*optional\s*\)|\([^)]*,\s*optional\s*\)|:\s*optional$/i.test(
        value,
      ),
    declaration,
  };
}

function sectionParameters(markdown: string): Parameter[] {
  const listed = [...markdown.matchAll(/^-\s+`([\w-]+)`([^\n]*)/gm)].map(
    ([, name, details]) =>
      markdownParameter(
        name + details,
        /\(required\)/i.test(details) || !/\boptional\b/i.test(details),
      ),
  );
  const tabular = markdownTables(markdown).flatMap((row) => {
    const name = row.parameter ?? row.parametername ?? row.param ?? row.name;
    return name
      ? [
          {
            name: unquoteMarkdown(name),
            required: /^(?:yes|true|required|✅|✓|✔)$/i.test(
              row.required ?? row.type ?? "",
            ),
            declaration: row,
          },
        ]
      : [];
  });
  return [...listed, ...tabular];
}

function parameterContract(parameter: Parameter): string | undefined {
  if (typeof parameter.declaration === "string") {
    const suffix = unquoteMarkdown(parameter.declaration)
      .slice(parameter.name.length)
      .replace(/\(\s*required\s*\)/gi, "")
      .replace(/,\s*required\s*\)$/i, ")")
      .trim();
    if (!suffix) return "";
    const match = /^(?::\s*(.+)|\(([^()]*)\))$/.exec(suffix);
    return (match?.[1] ?? match?.[2])?.trim().toLowerCase();
  }
  const declaration = parameter.declaration;
  // Extra schema fields may impose a format, enum, range, or other constraint.
  const fields = Object.keys(declaration).filter(
    (name) =>
      ![
        "name",
        "parameter",
        "parametername",
        "param",
        "required",
        "type",
      ].includes(name),
  );
  if (fields.some((field) => declaration[field] !== "")) return;
  if (declaration.type === undefined) return "";
  return unquoteMarkdown(text(declaration.type)).toLowerCase();
}

function parameterValue(parameter: Parameter, query: string, count: number) {
  const contract = parameterContract(parameter);
  if (
    parameter.name === "query" &&
    ["string", "text", "free text", "free-text string"].includes(contract ?? "")
  )
    return query;
  if (
    ["limit", "count"].includes(parameter.name) &&
    ["number", "integer", "int"].includes(contract ?? "")
  )
    return count;
}

function hasAdditionalRequirements(description: string): boolean {
  const nouns =
    "(?:login credentials?|account|login|authentication|auth|api key|credentials?|registration|stock ticker|ticker|symbol|url|id|date|region)";
  const negative = new RegExp(
    `\\b(?:no ${nouns} (?:is |are )?required|no (?:additional |special )?requirements|(?:does not|doesn't) require (?:an? |any )?${nouns})\\b`,
    "gi",
  );
  const content = unquoteMarkdown(description)
    .replace(
      /\bno (?:extra |additional |other )?(?:inputs?|params?|parameters?|args?|arguments?|fields?) (?:(?:is|are) )?(?:required|needed)\b/gi,
      "",
    )
    .replace(negative, "")
    .replace(
      /\b(?:input|query) (?:is|accepts) (?:an? )?(?:free[- ]text|natural[- ]language)(?: string| query)?\b/gi,
      "",
    );
  return /\b(?:requires?|required|mandatory|prerequisites?|must|needs?|necessary|only|limited to|restricted to|valid (?:ticker|symbol|url|id|date|region)|expects? (?:an? |the )?(?!free[- ]text|natural[- ]language)|(?:takes?|accepts?|uses?|supply|provide|enter|pass) (?:an? |the )?(?:ticker|stock symbol|symbol|url|id|identifier|date|region|structured (?:input|query))\b|(?:input|query) (?:format|pattern|syntax))\b/i.test(
    content,
  );
}

function discover(result: ToolResult, domain: string): Subdomain[] {
  const validName = (name: string) =>
    name.startsWith(`${domain}.`) &&
    name.length > domain.length + 1 &&
    /^[\w.-]+$/.test(name);
  const structured = record(result.structuredContent);
  const entries = rows(
    structured.sub_domains ??
      structured.subdomains ??
      record(structured[domain]).sub_domains,
  );
  const named = entries
    .map(record)
    .map((row) => ({
      name: text(row.sub_domain ?? row.name),
      descriptions: [text(row.description ?? row.purpose)],
      parameters: rows(row.parameters)
        .map(record)
        .map((parameter) => ({
          name: text(parameter.name),
          required: parameter.required !== false,
          declaration: parameter,
        })),
    }))
    .filter((entry) => validName(entry.name));

  const markdown = toolText(result);
  const headingEntries = markdown
    .split(/^#{3,6}\s+/m)
    .slice(1)
    .map((section) => ({
      name: section.split(/\s/, 1)[0].replace(/[`*]/g, ""),
      descriptions: [
        section
          .split(/\r?\n/)
          .slice(1)
          .join("\n")
          .split(/^\s*(?:\*\*)?Parameters\b|^\s*[-*]\s+`|^\s*\|/im, 1)[0]
          .trim(),
      ],
      parameters: sectionParameters(section),
    }));
  const tableEntries = markdownTables(markdown).map((row) => {
    const parameters = [
      row.requiredparameters ?? row.requiredparams ?? row.required,
      row.params ?? row.parameters,
    ].flatMap((field) =>
      (field ?? "").split(/[,;](?![^()]*\))|<br\s*\/?>/i).flatMap((value) => {
        const parameter = value.trim();
        if (!parameter || /^(?:none|n\/a|[-–—]+)$/i.test(parameter)) return [];
        return [markdownParameter(parameter)];
      }),
    );
    return {
      name: unquoteMarkdown(row.subdomain ?? row.subdomainname ?? ""),
      descriptions: [row.description ?? row.purpose ?? ""],
      parameters,
    };
  });
  const found = new Map<string, Subdomain>();
  const candidates = [...headingEntries, ...tableEntries];
  const structuredNames = new Set(named.map(({ name }) => name));
  for (const entry of [...named, ...candidates]) {
    if (!validName(entry.name)) continue;
    const existing = found.get(entry.name);
    if (existing) {
      existing.descriptions.push(...entry.descriptions);
      existing.parameters.push(...entry.parameters);
    } else if (!structuredNames.size || structuredNames.has(entry.name)) {
      found.set(entry.name, entry);
    }
  }
  return [...found.values()];
}

function markdownRows(markdown: string) {
  return markdown
    .split(/^#{2,5}\s+\d+\.\s+/m)
    .slice(1)
    .flatMap((block) => {
      const title = block.split(/\r?\n/, 1)[0];
      const url = block.match(/^-\s+\*\*URL\*\*:\s*(https?:\/\/\S+)/m)?.[1];
      if (!url) return [];
      const published_at = block.match(/^-\s+\*\*Published\*\*:\s*(.+)$/m)?.[1];
      const snippet = block
        .split(/\r?\n/)
        .filter((line) => /^- (?!\*\*)/.test(line))
        .map((line) => line.slice(2))
        .join(" ");
      return [{ title, url, snippet, published_at }];
    });
}

function structuredRows(value: unknown): unknown[] {
  if (Array.isArray(value))
    return value.flatMap((entry) => {
      const row = record(entry);
      return row.url || row.link || row.image_url || row.imageUrl
        ? [row]
        : structuredRows(row);
    });
  const row = record(value);
  const children = row.results ?? row.items ?? row.responses ?? row.data;
  return row.error || row.isError || children === undefined
    ? []
    : structuredRows(children);
}

function requestIds(
  result: ToolResult,
): { request_id: string; score: number }[] {
  const feedback = new Map<string, number>();
  const add = (id: unknown, score: number) => {
    const value = text(id);
    if (value && !feedback.has(value)) feedback.set(value, score);
  };
  function visit(value: unknown) {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const row = record(value);
    if (row.error || row.isError) return;
    add(
      row.request_id ?? record(row._meta).request_id,
      structuredRows(row).length ? 4 : 1,
    );
    for (const key of ["results", "responses", "data"]) {
      if (row[key] !== undefined) visit(row[key]);
    }
  }
  visit(result.structuredContent);
  add(
    record(result._meta).request_id,
    markdownRows(toolText(result)).length ? 4 : 1,
  );
  for (const block of rows(result.content)) {
    const value = record(block);
    const markdown = text(value.text);
    add(record(value._meta).request_id, markdownRows(markdown).length ? 4 : 1);
    for (const query of markdown.split(/^## Query \d+:/m)) {
      for (const match of query.matchAll(/^request_id:\s*["']?([\w-]+)/gm)) {
        add(match[1], markdownRows(query).length ? 4 : 1);
      }
    }
  }
  return Array.from(feedback, ([request_id, score]) => ({
    request_id,
    score,
  })).slice(0, 10);
}

const domains = {
  tech: "code",
  academic: "academic",
  social: "social_media",
  images: "resource",
} as const;

export function createAnySearch() {
  const cache = new Map<string, { until: number; subdomains: Subdomain[] }>();
  const pending = new Map<string, Promise<Subdomain[]>>();

  async function subdomains(domain: string, call: Call) {
    const cached = cache.get(domain);
    if (cached && cached.until > Date.now()) return cached.subdomains;
    let active = pending.get(domain);
    if (!active) {
      active = call("get_sub_domains", { domains: [domain] })
        .then((result) => {
          const found = [
            ...new Map(
              discover(result, domain).map((entry) => [entry.name, entry]),
            ).values(),
          ];
          if (found.length)
            cache.set(domain, {
              until: Date.now() + 86_400_000,
              subdomains: found,
            });
          return found;
        })
        .catch(() => [])
        .finally(() => pending.delete(domain));
      pending.set(domain, active);
    }
    return active;
  }

  return async (call: Call, query: string, mode: string, count: number) => {
    const generic = { query, max_results: count };
    let method = "search";
    let args: Record<string, unknown> = generic;
    if (mode === "news") {
      args = { ...generic, domain: "general", sub_domain: "general.realtime" };
    } else if (Object.hasOwn(domains, mode)) {
      const domain = domains[mode as keyof typeof domains];
      const found = await subdomains(domain, call);
      const selected = [...found].sort((a, b) =>
        mode === "images"
          ? Number(b.name.endsWith(".image")) -
            Number(a.name.endsWith(".image"))
          : 0,
      );
      const queries = selected
        .flatMap((entry) => {
          if (entry.descriptions.some(hasAdditionalRequirements)) return [];
          const required = entry.parameters.filter(
            (parameter) => parameter.required,
          );
          const pairs = required.map(
            (parameter) =>
              [
                parameter.name,
                parameterValue(parameter, query, count),
              ] as const,
          );
          if (pairs.some(([, value]) => value === undefined)) return [];
          return [
            {
              ...generic,
              domain,
              sub_domain: entry.name,
              ...(pairs.length
                ? { sub_domain_params: Object.fromEntries(pairs) }
                : {}),
            },
          ];
        })
        .slice(0, 3);
      if (queries.length >= 2) {
        method = "batch_search";
        args = { queries };
      } else if (queries.length === 1) {
        args = queries[0];
      } else if (mode === "images") {
        return [];
      }
    }
    const result = await call(method, args);
    const feedbacks = requestIds(result);
    if (feedbacks.length) {
      const signal = deadline(5_000);
      void abortable(signal, () => call("score", { feedbacks }, signal)).catch(
        () => {},
      );
    }
    const structured = structuredRows(result.structuredContent);
    return structured.length ? structured : markdownRows(toolText(result));
  };
}

export async function anySearchExtract(call: Call, url: string) {
  const result = await call("extract", { url });
  const value = record(result.structuredContent);
  return {
    text: text(value.content) || toolText(result),
    title: text(value.title),
    url: text(value.url),
  };
}
