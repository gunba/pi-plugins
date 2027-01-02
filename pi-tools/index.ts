import {
  createCodemodeExtension, createToolSearchExtension,
  type ExecuteToolOptions, type ExtensionAPI, type ExtensionFactory, type ExtensionToolContext, type ReadToolDetails, type ToolDefinition, type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import { RUN_PROGRAM, visibleSaved, type ProgramRun, type SavedTool } from "./saved.ts";
import { structuredParameters } from "./mode.ts";
import { isAudio } from "../pi-codex-wire/extensions/audio.ts";
import { imageSource } from "../pi-output-budget/extensions/text.ts";

const ERROR = Type.Object({ error: Type.String() });
const OBJECT = Type.Record(Type.String(), Type.Unknown());
/** Operations whose data isn't their text; the agent, plan, watch and conversation-search tools give programs their text. */
const OUTPUTS: Record<string, TSchema> = {
  agent_start: Type.Union([Type.Object({ agent: Type.String(), id: Type.String(), warning: Type.Optional(Type.String()) }),
    Type.Object({ declined: Type.Literal(true), note: Type.String() })]),
  helper_start: Type.Object({ agent: Type.String(), id: Type.String() }), agent_move: OBJECT, agent_group: OBJECT,
  ask_user: Type.Object({ response: Type.Unknown(), cancelled: Type.Boolean(), pending: Type.Optional(Type.String()), withdrawn: Type.Optional(Type.Boolean()),
    note: Type.Optional(Type.String()) }),
  show: OBJECT, dashboard: OBJECT,
  web_search: Type.Object({ pages: Type.Array(OBJECT), failures: Type.Array(OBJECT) }),
  web_fetch: Type.Object({ pages: Type.Array(OBJECT), failures: Type.Array(OBJECT) }),
  tool_search: Type.Object({ loaded: Type.Array(Type.String()) }),
};

function scriptTool<T extends { name: string; outputSchema?: TSchema }>(tool: T) {
  return external(tool.name) ? tool : {
    ...tool, outputSchema: Type.Union([tool.outputSchema ?? OUTPUTS[tool.name] ?? Type.String(), ERROR]),
  };
}
const CORE = new Set(["codemode", "tool_search", "read", "bash", "edit", "write", "ask_user", "web_search", "web_fetch", "watch"]);
/**
 * Operations left out of the list in the program tool's description, which every request carries: the Antigravity
 * provider calls its permission and question tools itself, and no MCP server here offers resources. searchTools still
 * finds them.
 */
const UNLISTED = new Set(["antigravity_acp_permission", "antigravity_acp_question", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
/**
 * The definition, naming the session's other always-available operations so a tool added in a new version is listed.
 * Tools loaded on demand are left out: loading one must not change the definition, and searchTools finds them.
 */
export const requestDescription = (others: readonly string[]) => `Run a JavaScript program (QuickJS) that calls operations and returns data. Top-level await and return work. There is no Node: no process, require, Buffer, imports, files, network or timers except through operations. Send the source raw where raw input is accepted, otherwise as {code}.
- await tools.NAME(args) returns the operation's data, or {error:string} if it failed. Check for one before a step that depends on it.
- Await side effects in order; use Promise.all only for independent steps. Calls still pending at return are cancelled; finished ones are not undone.
- Return only the fields you need: const r=await tools.bash({command:"git status --short",description:"Check changes"}); return r.error??r.output;
- Every operation takes description: a short sentence for the user on what the call does; signatures leave it out.
- Paths are relative to the working folder. Write valid JavaScript: every object field needs key:value. In template literals, escape \` and \${, or use quoted strings.
- Before repeating a change over many files, make it once and check it.
Core operations:
read({path,offset?,limit?,page?}) -> the whole text (PDF and Office too), the lines asked (from 1), or an image; page: a PDF/Office page image; audio: you hear it.
bash({command,wait?,warn?,progress?}) -> {output,exit_code,truncated,full_output_path?,wall_time_seconds,running?}. After wait s (max 60) it runs on, waking you when done; never add timeout. progress: a command printing progress; warn: s between wakes.
edit({path,edits:[{oldText,newText}]}) -> text. Each oldText must occur once in the original file; edits must not overlap.
write({path,content}) -> text. Creates folders; replaces the file: for new files or rewrites.
Common operations:
ask_user({question,options?:[text|{title,description}],pick?,allowMultiple?,context?,questions?,done_when?,wait?,withdraw?}) -> {response,cancelled}: when only Jordan can decide or provide. pick: the option you recommend; questions: several in one form, [{question,options?,pick?,allowMultiple?,context?}]; done_when: command exiting 0 when done; wait:false: the answer wakes you.
web_search({goal,queries}) -> {pages,failures}: current facts. web_fetch({urls,goal?,full?}) -> {pages,failures}: read pages and PDFs by URL.
watch({command?,program?,every?,until?,wake_when?,stop?}): end with a watch to be woken by a command, program, time or change; with every, checks run without you. Never loop to wait.
Other operations (describeTool(name) gives one's contract):
${others.join("\n")}
searchTools(query,{limit?,namespace?}) and describeNamespace(name) find others, ALL_TOOLS lists all; tools.tool_search({query,limit?}) loads matches ({loaded}). This definition stays the same.
Output: return, text(value), image(block) and console.log. exit() stops the program. store(key,value) and load(key) keep small JSON values on this branch. For models.classify and models.generateImages, read Pi's docs/codemode.md first.
Optional first line: // @options: {"max_output_tokens":10000,"timeout_ms":60000}
Chrome and MCP operations keep their own results and errors. Show images with image(), never as text.`;

/** a,b? from an object schema's fields, leaving out the description every operation takes. */
const fields = (schema: Schema) => {
  const required = new Set(schema.required ?? []);
  return Object.keys(schema.properties ?? {}).filter(key => key !== "description").map(key => required.has(key) ? key : `${key}?`).join(",");
};
/**
 * A list parameter's items when they are small objects or texts, as :[{a,b?}] or :[text|{a}]. Without it agents guess
 * the fields from the list's name (steps as {title}) and the call fails.
 */
const items = (schema: Schema | undefined) => {
  if (schema?.type !== "array" || !schema.items) return "";
  const shapes = (schema.items.anyOf ?? [schema.items]).map(item => item.type === "string" ? "text"
    : item.type === "object" && item.properties && Object.keys(item.properties).length <= 4 ? `{${fields(item)}}` : undefined);
  return shapes.every(Boolean) ? `:[${shapes.join("|")}]` : "";
};
/** name({a,b?,list?:[{c,d?}]}) from a tool's parameter schema. */
const signature = (name: string, parameters: unknown) => {
  const schema = parameters as Schema;
  const listed = fields(schema).split(",").filter(Boolean).map(field => field + items(schema.properties?.[field.replace(/\?$/, "")]));
  return `${name}({${listed.join(",")}})`;
};
/** What each operation is for, in at most 100 characters, worded so agents reach for it at the right moment. */
const INTROS: Record<string, string> = {
  show: "Show Jordan a finished result, work to review, a page he can use or a file you changed for him; not routine steps.",
  dashboard: "Any page you serve on this computer for Jordan: Desk runs it, and he opens, starts and stops it there.",
  create_plan: "Before multi-step work: state the objective and steps; a step's detail comes back when you reach it.",
  update_plan: "As you work: mark steps done or change them; pause, resume, complete or block the plan.",
  agent_start: "When Jordan asks for an agent (asked: true): a conversation of its own in Desk that he talks to.",
  helper_start: "Only when Jordan asks for helpers (subagents): one does part of your work and reports back.",
  agent_send: "Message any agent on Jordan's computers, or reply to one; its replies come back to you.",
  email: "Email Jordan, and only him: a job's results he wants by email, or what he asks for. Markdown body.",
  agent_list: "Find agents and computers by name or folder, and check on your helpers.",
  agent_stop: "Interrupt a helper's turn, or close an agent you started (keep: stays listed, watches go on).",
  agent_resume: "Reopen a closed conversation without sending it anything, e.g. when Jordan asks to resume one.",
  agent_move: "Only when Jordan asks: move this conversation to another of his computers.",
  agent_group: "Join one of the user's groups of conversations as your work fits, or leave it with an empty group; other agents or a new group only when Jordan asks (asked: true)",
  conversation_search: "Recall past conversations: an earlier decision, command, path or error.",
  conversation_read: "Read the passages around a conversation_search result.",
  home_jobs: "List the scheduled jobs, their files and next deadlines (Perth time). Arms nothing.",
  chrome_devtools_list_pages: "List the browser's open tabs and their ids.",
  chrome_devtools_select_page: "Choose the tab later browser calls act on.",
  chrome_devtools_navigate: "Open a URL in a tab, with Jordan's signed-in sessions; ask before using his own tab.",
  chrome_devtools_evaluate: "Run a JavaScript expression in the page to read or operate it; keep each call short.",
  chrome_devtools_screenshot: "Capture the page as a PNG; look at it with image().",
  home_notify: "Deliver a scheduled job's result to Home and Jordan's phone, only when worth telling.",
};
/** An operation's intro, or for one without, its first sentence cut to 100 characters at a word. */
const intro = (name: string, description: string) => {
  if (INTROS[name]) return INTROS[name];
  const first = description.replace(/\s+/g, " ").trim().split(/(?<=[.!?]) /)[0]!;
  return first.length <= 100 ? first : `${first.slice(0, 99).replace(/\s+\S*$/, "")}…`;
};

/** Chrome and MCP retain their own interfaces, including rejected calls. */
const external = (name: string) => name.startsWith("chrome_devtools_") || name.startsWith("mcp__");

/** Capture a built-in's definition without duplicating its implementation or reaching into private modules. */
function intercept(pi: ExtensionAPI, factory: ExtensionFactory, transform: (definition: ToolDefinition) => ToolDefinition,
  sections?: (sections: Record<string, string>) => void): void {
  factory(new Proxy(pi, {
    get(target, property, receiver) {
      if (property === "registerTool") return (definition: ToolDefinition) => target.registerTool(transform(definition));
      if (property === "on" && sections) return ((event: string, handler: (...args: any[]) => unknown) => target.on(event as "input",
        event !== "before_agent_start" ? handler as never : (async (started: { systemPromptOptions: { sections: Record<string, string> } }, ctx: unknown) => {
          const result = await handler(started, ctx);
          sections(started.systemPromptOptions.sections);
          return result;
        }) as never)) as ExtensionAPI["on"];
      return Reflect.get(target, property, receiver);
    },
  }));
}

/**
 * The codemode prompt section for the single-tool interface: the namespaces of the tools scripts can call, one line
 * each, or undefined when there are none. Pi's own section (mode "only") also declares in full every operation the
 * interface hides and names the rest, which the program tool's description already lists in a line each; from Pi 1.9
 * that sent the same operations twice, about 4,000 tokens on every request, some with the wrong result type. The
 * namespaces are those Pi lists: of tools reached from scripts, on demand, or active and hidden by the interface, and
 * pending ones (an MCP server's first connection, or a reconnect after a failure) with none of their tools listed yet,
 * marked as connecting with Pi's wording, since a script's call to one of their tools waits for them.
 */
export function namespaceSection(tools: readonly ToolInfo[], active: ReadonlySet<string>,
  pending: ReturnType<ExtensionAPI["getPendingNamespaces"]> = []): string | undefined {
  const listed = tools.filter(tool => tool.exposure === "codemode" || tool.exposure === "deferred" || (tool.exposure === "direct" && active.has(tool.name)));
  const named = new Map(listed.flatMap(tool => tool.namespace ? [[tool.namespace.name, tool.namespace] as const] : []));
  const connecting = new Set(pending.map(entry => entry.namespace).filter(namespace => !named.has(namespace.name)));
  const namespaces = [...named.values(), ...connecting].sort((a, b) => a.name.localeCompare(b.name));
  if (!namespaces.length) return undefined;
  return ['Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:', ...namespaces.map(namespace => {
    const summary = namespace.description?.trim().replace(/\s+/g, " ") ?? "";
    const state = connecting.has(namespace) ? " (connecting: its tools are not listed yet; a call to one by name waits for it)" : "";
    return `- ${namespace.name}${state}${summary ? `: ${summary.length <= 250 ? summary : `${summary.slice(0, 249).trimEnd()}…`}` : ""}`;
  })].join("\n");
}
const CODEMODE_SECTION = "codemode";

/**
 * The program, given tools that return data or {error}. Saved tools (saved.ts) join the operations: each compiles when
 * first called, so one with an error fails only its own calls, and ALL_TOOLS, searchTools and describeTool include them.
 * tools.tool_search loads only deferred operations, so its result also names, as saved, the saved tools that match at
 * least half of its query's words: agents look a tool up by name with it and took an empty loaded list to mean that a
 * saved tool they had been told to call was missing.
 *
 * A name that is no operation or saved tool goes to Pi's tools object, which resolves namespace members (tools.a.b for
 * a__b) and tools of servers still connecting, whose calls wait for them. Other spellings (tools.Bash) are resolved here
 * as Pi does, so that each reaches its operation as itself. grouped maps the members of namespaces with tools whose
 * names don't start with them (memory: conversation_search) to their tools, which Pi's object doesn't know. Chrome and
 * MCP operations keep their own data and rejections; context() wraps every other result with whether a handoff ended
 * the program.
 */
function script(code: string, saved: readonly SavedTool[] = [], grouped: Readonly<Record<string, Record<string, string>>> = {}): string {
  const options = code.match(/^\s*\/\/ @options:[^\r\n]*(?:\r?\n|$)/)?.[0] ?? "";
  const body = code.slice(options.length);
  const savedTools = saved.length ? `const __saved = ${JSON.stringify(Object.fromEntries(saved.map(tool => [tool.name,
    { source: tool.source, folder: tool.folder, file: tool.file, about: `${tool.name} ${tool.description}`.toLowerCase(), description: `${tool.description || "(no description)"}\n\nSaved tool (${tool.file}): tools.${tool.name}(${tool.args || "{}"}). Its program gets args, tools and folder (${tool.folder}).` }])))};
const __entries = Object.entries(__saved).map(([name, tool]) => ({name, description: tool.description}));
const __matching = (query, share = 0) => {
  const words = String(query).toLowerCase().split(/\\W+/).filter(word => word.length > 2);
  return __entries.map(entry => ({entry, score: words.filter(word => __saved[entry.name].about.includes(word)).length}))
    .filter(item => item.score > 0 && item.score >= share * words.length).sort((a, b) => b.score - a.score).map(item => item.entry);
};
const __search = async (query, options = {}) => {
  const found = await searchTools(query, options);
  if (options.namespace) return found;
  return [...__matching(query), ...found].slice(0, options.limit ?? 8);
};
const __describe = async name => Object.hasOwn(__saved, name) ? __saved[name].description : describeTool(name);
` : "";
  const run = saved.length ? `(async (tools, ALL_TOOLS, searchTools, describeTool) => {\n${body}\n})(__tools, [...ALL_TOOLS, ...__entries], __search, __describe)`
    : `(async (tools) => {\n${body}\n})(__tools)`;
  return `${options}\n${savedTools}const __call = async (operation, args) => {
  let outcome;
  try { outcome = await operation(args); } catch (e) { return {error: String(e.message ?? e)}; }
  const envelope = outcome?.__piTools;
  if (!envelope) return outcome;
  if (envelope[1]) { text(envelope[0]); exit(); }
  return envelope[0];
};
const __missing = e => async () => ({error: String(e.message ?? e)});
const __comparable = name => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const __names = ALL_TOOLS.map(tool => tool.name), __grouped = ${JSON.stringify(grouped)};
const __operation = value => typeof value !== "function" ? value : new Proxy(() => {}, {
  get(_, property) {
    if (typeof property !== "string") return Reflect.get(value, property);
    try {
      const member = value[property];
      return property in Function.prototype && member === Function.prototype[property] ? member : __operation(member);
    } catch (e) { return __missing(e); }
  },
  apply(_, self, [args]) { return __call(value, args); },
});
const __tools = new Proxy(Object.assign(Object.create(null), tools), {get(target, name) {
    if (typeof name !== "string") return tools[name];
    const same = name in target ? [name] : ${saved.length ? "Object.hasOwn(__saved, name) ? [] : " : ""}__names.filter(known => __comparable(known) === __comparable(name));
    const tool = same.length === 1 ? same[0] : undefined;
    if (tool?.startsWith("chrome_devtools_") || tool?.startsWith("mcp__")) return target[tool];
${saved.length ? `    if (tool === undefined && Object.hasOwn(__saved, name)) return async args => {
      const tool = __saved[name];
      let program;
      try { program = new (async () => {}).constructor("args", "tools", "folder", tool.source); }
      catch (e) { return {error: \`Saved tool \${name} (\${tool.file}) has an error: \${e.message ?? e}\`}; }
      try { return await program(args ?? {}, __tools, tool.folder); }
      catch (e) { return {error: \`Saved tool \${name} (\${tool.file}) failed: \${e.message ?? e}\`}; }
    };
    if (tool === "tool_search") return async args => {
      const found = await __call(target[tool], args);
      const saved = found && !found.error ? __matching(args?.query ?? "", 0.5).slice(0, args?.limit ?? 5) : [];
      return saved.length ? {...found, saved} : found;
    };
` : ""}    if (tool !== undefined) return args => __call(target[tool], args);
    const group = Object.keys(__grouped).find(key => __comparable(key) === __comparable(name));
    if (group !== undefined) {
      const members = Object.keys(__grouped[group]), listed = members.map(member => \`tools.\${name}.\${member}\`).join(", ");
      return new Proxy(() => {}, {
        get(_, member) {
          if (typeof member !== "string" || member === "then" || member === "toJSON") return undefined;
          const known = members.find(key => __comparable(key) === __comparable(member));
          return known !== undefined ? __tools[__grouped[group][known]]
            : __missing(new Error(\`tools.\${name}.\${member} does not exist. Its tools: \${listed}.\`));
        },
        apply() { return __missing(new Error(\`tools.\${name} is a namespace, not a tool: call one of its tools, \${listed}.\`))(); },
      });
    }
    if (__comparable(name.split("__")[0]) === "mcp") return tools[name];
    try { return __operation(tools[name]); } catch (e) { return __missing(e); }
  }});
return await ${run};`;
}

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[];
  anyOf?: Schema[]; const?: unknown };
/** A schema as a short TypeScript-like type: enough to correct a call, without the descriptions. */
function shape(schema: Schema | undefined, depth = 0): string {
  if (!schema) return "unknown";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join("|");
  if (schema.anyOf) return schema.anyOf.map(option => shape(option, depth)).join("|");
  if (schema.type === "array") { const item = shape(schema.items, depth); return item.includes("|") ? `(${item})[]` : `${item}[]`; }
  if (schema.properties) {
    if (depth > 2) return "{…}";
    const required = new Set(schema.required ?? []);
    return `{${Object.entries(schema.properties).filter(([key]) => key !== "description" || depth > 0)
      .map(([key, value]) => `${key}${required.has(key) ? "" : "?"}:${shape(value, depth + 1)}`).join(",")}}`;
  }
  return Array.isArray(schema.type) ? schema.type.join("|") : schema.type ?? "unknown";
}
/**
 * Arguments that don't match an operation get its current parameters back, so a call written from a stale or skipped
 * contract is corrected in one step. Pi's echo of the arguments is dropped: the program already has them.
 */
function invalidCall(text: string, tool: { name: string; parameters?: unknown } | undefined): string | undefined {
  if (!tool || !text.startsWith(`Validation failed for tool "${tool.name}"`)) return;
  return `${text.split("\n\nReceived arguments:")[0]}\nCurrent parameters: ${tool.name}(${shape(tool.parameters as Schema)})`;
}

type Outcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;
const READ_LIMIT = 16 * 1024 * 1024;
/**
 * A program reads a text file whole, or exactly the lines it asked for. Pi's read shows a long file a page at a time and
 * ends the page with a note on how to go on; a program took such a page for the whole file and wrote it back, losing
 * the rest and keeping the note. Each further page goes through Pi's read like the first, under the same guards.
 */
async function readWhole(ctx: ExtensionToolContext, params: unknown, options: Parameters<ExtensionToolContext["executeTool"]>[2]): Promise<Outcome> {
  const request = (params && typeof params === "object" ? params : {}) as { offset?: number; limit?: number };
  const pages: string[] = [];
  let offset = Math.max(1, request.offset ?? 1), wanted = request.limit, bytes = 0;
  for (let call = params; ;) {
    const outcome = await ctx.executeTool("read", call, options);
    if (outcome.isError || outcome.result.content.some(part => part.type === "image")) return outcome;
    const text = outcome.result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    const truncation = (outcome.result.details as ReadToolDetails | undefined)?.truncation;
    if (truncation?.firstLineExceedsLimit) return { ...outcome, isError: true };
    // Pi adds its continuation notice beyond the requested lines. Inside the range it is file content.
    let page = truncation?.truncated ? truncation.content : text;
    if (!truncation?.truncated && wanted !== undefined && page.split("\n").length > wanted)
      page = page.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, "");
    // totalBytes covers the remaining selection. Each further page would read the whole file again.
    const size = Buffer.byteLength(page);
    if (bytes + (truncation?.totalBytes ?? size) > READ_LIMIT) return { ...outcome, isError: true, result: { ...outcome.result, content: [{ type: "text", text: "The file is over 16 MB; read it in parts with offset and limit." }] } };
    pages.push(page); bytes += size + 1; // The newline between pages.
    if (wanted !== undefined) wanted -= truncation?.truncated ? truncation.outputLines : wanted;
    if (!truncation?.truncated || wanted !== undefined && wanted <= 0) {
      const whole = pages.join("\n");
      return { ...outcome, result: { ...outcome.result, content: [{ type: "text", text: whole }], structuredContent: whole, details: undefined } };
    }
    offset += truncation.outputLines;
    call = { ...request, offset, ...(wanted !== undefined ? { limit: wanted } : {}) };
  }
}

/**
 * How long one operation in a program may run. A stalled connector, page or service call would otherwise hold the whole
 * turn until the user stopped it. Commands have their own wait, and these can wait for the user's approval or answer;
 * a request agent_start sends after approval expires by itself (pi-agents/operations.ts).
 */
const CALL_LIMIT_MS = 5 * 60_000;
const UNLIMITED = new Set(["bash", "powershell", "watch", "ask_user", "agent_start", "helper_start"]);
/** After the limit, how long a stopped call gets to settle and report itself before the program moves on without it. */
const STOP_GRACE_MS = 5_000;

async function limited(name: string, options: ExecuteToolOptions | undefined, call: (options: ExecuteToolOptions) => Promise<Outcome>): Promise<Outcome> {
  const controller = new AbortController(), parent = options?.signal;
  const forward = () => controller.abort(parent!.reason);
  if (parent?.aborted) forward(); else parent?.addEventListener("abort", forward, { once: true });
  let timer: Parameters<typeof clearTimeout>[0];
  const wait = (ms: number) => new Promise<undefined>(resolve => { timer = setTimeout(resolve, ms); });
  try {
    const running = call({ ...options, signal: controller.signal });
    const finished = await Promise.race([running, wait(CALL_LIMIT_MS)]);
    if (finished) return finished;
    controller.abort(new Error(`No result after ${CALL_LIMIT_MS / 60_000} minutes`));
    const stopped = await Promise.race([running, wait(STOP_GRACE_MS)]);
    const text = `No result after ${CALL_LIMIT_MS / 60_000} minutes, so the call was stopped. It may have taken effect; check before repeating it.`;
    return { toolCall: stopped?.toolCall ?? { type: "toolCall", id: `${name}-stopped`, name, arguments: {} },
      result: { content: [{ type: "text", text }], details: undefined }, isError: true };
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", forward);
  }
}

/**
 * All nested operations still pass through Pi's validation, guards, approvals and Desk events. `background` hears of
 * each bash call still running when its wait ended, which returned only the output so far. `heard` gets each recording
 * an operation returns (read of an audio file): a program can show images but not audio, so the recording goes with the
 * program's result. `noticed` gets each note an operation's result carries in details.notice for the agent (such as
 * pi-web-search's search-bias check), which a program would otherwise not show.
 */
function context(ctx: ExtensionToolContext, terminate: () => void, background: (call: { watch: string; command: string }) => void,
  terse: (call: { name: string; description: string }) => void, heard: (recording: ImageContent) => void,
  noticed: (call: { name: string; description: string; notice: string }) => void, pictured: (image: ImageContent, path: string) => void): ExtensionToolContext {
  return Object.create(ctx, {
    // Pi reads the tools again once a namespace that was connecting has them.
    tools: { get: () => ctx.tools.map(scriptTool) },
    executeTool: { value: async (...args: Parameters<ExtensionToolContext["executeTool"]>) => {
      const [name, params] = args;
      const said = (params as { description?: unknown } | undefined)?.description, description = typeof said === "string" ? said.trim() : "";
      if (description.split(/\s+/).length < 2) terse({ name, description });
      const call = (options?: ExecuteToolOptions) => name === "read" ? readWhole(ctx, params, options) : ctx.executeTool(name, params, options);
      const outcome = UNLIMITED.has(name) ? await call(args[2]) : await limited(name, args[2], call);
      if (outcome.result.terminate) terminate();
      for (const part of outcome.result.content) if (isAudio(part)) heard(part);
      const { path, page } = (params ?? {}) as { path?: unknown; page?: unknown };
      if (name === "read" && typeof path === "string") for (const part of outcome.result.content)
        if (part.type === "image" && !isAudio(part)) pictured(part, imageSource(path, page));
      const notice = (outcome.result.details as { notice?: unknown } | undefined)?.notice;
      if (typeof notice === "string" && notice) noticed({ name, description, notice });
      if (external(args[0])) return outcome;
      const result = outcome.result;
      const text = result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      const value = outcome.isError ? { error: invalidCall(text, ctx.tools.find(tool => tool.name === args[0])) || text || `Operation ${args[0]} failed` }
        : result.structuredContent ?? (["ask_user", "tool_search"].includes(args[0]) ? result.details : text);
      const running = name === "bash" && value && typeof value === "object" ? (value as { running?: unknown }).running : undefined;
      if (typeof running === "string") background({ watch: running, command: String((params as { command?: unknown } | undefined)?.command ?? "") });
      // The script unwraps this private envelope; a handoff must end it before another side effect.
      return { ...outcome, result: { ...result, structuredContent: { __piTools: [value, result.terminate === true] } } };
    } },
  });
}

/**
 * Names the file each image a program read and showed came from. Pi's codemode labels a shown image only with the copy
 * it saved ("[Image saved to <temporary file> (image/png, 12 KB)]"), and a model shown several guesses which is which.
 * `pictures` maps a read image's data, by SHA-256, to what was read (imageSource): identical files are all named.
 */
function named(content: (TextContent | ImageContent)[], pictures: Map<string, Set<string>>): (TextContent | ImageContent)[] {
  if (!pictures.size) return content;
  return content.map((part, index) => {
    const next = content[index + 1];
    if (part.type !== "text" || next?.type !== "image") return part;
    const sources = pictures.get(createHash("sha256").update(next.data).digest("hex"));
    if (!sources) return part;
    const source = [...sources].join(sources.size === 2 ? " and " : ", ") + (sources.size > 1 ? ", identical" : "");
    return { ...part, text: part.text.replace(/\[Image saved to (.+) \(([^()]*)\)\]$/, (_: string, saved: string, kind: string) => `[Image ${source} (${kind}), saved to ${saved}]`) };
  });
}

/** Single model-facing tool; active underlying operations stay active for permissions and transcript replay. */
export function createStructuredToolExtension(): ExtensionFactory {
  return pi => intercept(pi, createCodemodeExtension({ mode: "only" }), definition => {
    /**
     * Runs a program: its data, native diagnostics and attachments, and notes naming the operations that failed and, in
     * the agent's turn, those it left without a description Jordan can read.
     */
    const run = async (id: string, code: string, signal: AbortSignal | undefined, update: Parameters<typeof definition.execute>[3], ctx: ExtensionToolContext, watched = false) => {
      let terminate = false;
      const callable = new Set(ctx.tools.map(tool => tool.name));
      const saved = visibleSaved(ctx.cwd, ctx.sessionManager.getBranch(), callable), running: { watch: string; command: string }[] = [];
      const terse: { name: string; description: string }[] = [], notices: { name: string; description: string; notice: string }[] = [];
      const grouped: Record<string, Record<string, string>> = {}, heard = new Map<string, ImageContent>(), pictures = new Map<string, Set<string>>();
      const namespaced = pi.getAllTools().filter(tool => tool.namespace && callable.has(tool.name));
      for (const tool of namespaced) if (!tool.name.startsWith(`${tool.namespace!.name}__`)) grouped[tool.namespace!.name] = {};
      for (const tool of namespaced) {
        const prefix = `${tool.namespace!.name}__`, members = grouped[tool.namespace!.name];
        if (members) members[tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name] = tool.name;
      }
      const result = await definition.execute(id, { code: script(code, saved, grouped) }, signal, update,
        context(ctx, () => { terminate = true; }, call => running.push(call), call => terse.push(call),
          recording => heard.set(createHash("sha256").update(recording.mimeType).update("\0").update(recording.data).digest("hex"), recording),
          call => notices.push(call), (image, source) => {
            const key = createHash("sha256").update(image.data).digest("hex");
            pictures.set(key, (pictures.get(key) ?? new Set()).add(source));
          }));
      // Keep native failure diagnostics, image attachments, spill paths and nested-call metadata.
      const content = named(result.content.slice(1), pictures);
      const value = content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;
      let data: typeof result.structuredContent = value ?? JSON.parse(JSON.stringify(content));
      if (value !== undefined) { try { data = JSON.parse(value); } catch { /* Plain text is also a data value. */ } }
      // Operations return {error} instead of throwing, so a program that doesn't check one still ends normally; the
      // agent is told which failed. A program that fails already lists its calls.
      const failed = result.isError ? [] : ((result.details as { calls?: { name: string; status: string; error?: string }[] } | undefined)
        ?.calls ?? []).filter(call => call.status === "error");
      const note = failed.length ? [{ type: "text" as const, text: `${failed.length} operation${failed.length === 1 ? "" : "s"} failed: ${failed.slice(0, 5)
        .map(call => `${call.name}: ${(call.error ?? "").replace(/\s+/g, " ").slice(0, 160)}`).join("; ")}${failed.length > 5 ? "; …" : ""}` }] : [];
      // A program usually returns a command's output, which is empty or partial for one still running: on a slow
      // computer, agents took that for a bash call that returned nothing.
      const still = running.length ? [{ type: "text" as const, text: `Still running in the background after its wait, so the program had only its output so far: ${running.slice(0, 5)
        .map(call => `${call.watch} (\`${call.command.split("\n")[0]!.slice(0, 80)}\`)`).join(", ")}${running.length > 5 ? ", …" : ""}. Each wakes you with its result when it ends.` }] : [];
      // Jordan follows a turn by its operations' descriptions. A long conversation drifted to one letter or none
      // ("v", "w"), each call copying the last, until the descriptions said nothing.
      const vague = watched || !terse.length ? [] : [{ type: "text" as const, text: `${terse.length} operation${terse.length === 1 ? "" : "s"} had no description or a one-word one: ${terse.slice(0, 5)
        .map(call => `${call.name} ${call.description ? JSON.stringify(call.description.slice(0, 40)) : "(none)"}`).join(", ")}${terse.length > 5 ? ", …" : ""}. Jordan follows your work by these: give each operation a short sentence on what it does.` }];
      // A watch compares a program's output between runs, which a judgement's note would make differ.
      const byNotice = new Map<string, typeof notices>();
      for (const call of watched ? [] : notices) byNotice.set(call.notice, [...byNotice.get(call.notice) ?? [], call]);
      const noted = [...byNotice].map(([notice, calls]) => ({ type: "text" as const, text: `${calls.slice(0, 5).map(call => `${call.name}${call.description
        ? ` ("${call.description.slice(0, 80)}")` : ""}`).join(", ")}${calls.length > 5 ? `, and ${calls.length - 5} more` : ""}: ${notice}` }));
      return { ...result, content: [...content, ...note, ...still, ...vague, ...noted, ...heard.values()], structuredContent: data, ...(terminate ? { terminate: true } : {}) };
    };
    // pi-watch's program watches run programs between turns, with the context of the agent's latest call.
    let runs = 0;
    pi.events.on(RUN_PROGRAM, request => {
      const { ctx, code, signal, claim, done } = request as ProgramRun;
      claim();
      run(`program-watch-${++runs}`, code, signal, undefined, ctx, true).then(result => {
        const text = result.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        done(result.isError ? `(failed: ${text})` : typeof result.structuredContent === "string" ? result.structuredContent : text);
      }, error => done(`(failed: ${error instanceof Error ? error.message : String(error)})`));
    });
    return {
      ...definition,
      defaultActive: true,
      parameters: structuredParameters(definition.parameters),
      description: requestDescription([]),
      promptGuidelines: ["Do everything through codemode: one program can make many calls and return only what you need.",
        "Save a program worth reusing as .pi/tools/NAME.js in its folder (~/.pi/agent/tools/ for every folder): comment lines describing it and \"// args: {…}\", then a body using args and folder. Programs call it as tools.NAME(args)."],
      outputSchema: Type.Unknown(),
      reachesTools: input => /\btool_search\b/.test(String(input.code)) ? "all" : definition.reachesTools?.(input) ?? "all",
      prepareLoadout(loadout) {
        // Every operation a program can call, so agents know them all: the declared ones, those loaded on demand (callable
        // from programs without loading) and the browser's. MCP servers' tools are listed by server in the system prompt.
        const declared = new Set(loadout.declared.map(tool => tool.name));
        // A model-only tool outside the core set is the model's to call, not a program's: Persistent mode's sleep, which
        // would hold a program worker for hours (pi-codex-wire/extensions/persistent-tools.ts).
        const direct = (name: string) => !CORE.has(name) && loadout.getExposure(name) === "model-only";
        const others = loadout.registered.filter(tool => !CORE.has(tool.name) && !UNLISTED.has(tool.name) && !tool.name.startsWith("mcp__") && !direct(tool.name)
          && (declared.has(tool.name) || ["deferred", "codemode"].includes(loadout.getExposure(tool.name))));
        // Hidden tools' rules leave the system prompt with their declarations, so the program tool carries them; the
        // file operations' rules are already in their signatures above.
        const rules = [...new Set(loadout.declared.filter(tool => !["codemode", "read", "bash", "edit", "write"].includes(tool.name) && !external(tool.name))
          .flatMap(tool => loadout.getPromptGuidelines(tool.name).map(rule => rule.trim())).filter(Boolean))];
        return {
          descriptions: { codemode: requestDescription(others.map(tool => `${signature(tool.name, tool.parameters)}: ${intro(tool.name, tool.description)}`)) + (rules.length ? `\nRules:\n${rules.map(rule => `- ${rule}`).join("\n")}` : "") },
          // Pi hides these in every system message of the conversation, earlier ones included, so a tool turned off must
          // stay listed: dropping it would show its earlier declarations and change the request's cached prefix.
          hiddenDeclarations: loadout.registered.filter(tool => tool.name !== "codemode" && !external(tool.name) && !direct(tool.name)).map(tool => tool.name),
        };
      },
      async execute(id, params, signal, update, ctx) {
        return run(id, (params as { code: string }).code, signal, update, ctx);
      },
    };
  }, sections => {
    if (sections[CODEMODE_SECTION] === undefined) return;
    const section = namespaceSection(pi.getAllTools(), new Set(pi.getActiveTools()), pi.getPendingNamespaces());
    if (section) sections[CODEMODE_SECTION] = section; else delete sections[CODEMODE_SECTION];
  });
}

/** Keep native search and activation, but allow a request to search and use the matches in the same script. */
export function createStructuredSearchExtension(): ExtensionFactory {
  return pi => intercept(pi, createToolSearchExtension(), definition => ({ ...definition, exposure: "direct", defaultActive: true }));
}

/** Install the request and discovery adapters together. */
export default function structuredTools(pi: ExtensionAPI): void {
  createStructuredToolExtension()(pi);
  createStructuredSearchExtension()(pi);
}
