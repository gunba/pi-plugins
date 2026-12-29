# pi-show

Agents show Jordan results, progress and files in Pi Desk's **Work** pane, beside the conversation. Desk draws everything in its own theme, on a desktop or a phone.

## Which calls appear

`edit`, `write` and `bash` take `show: true | false` next to their `description`. With `true`, the call appears in Work, titled with the description; use it for what Jordan should look at, and `false` for routine work. Both fields are removed before the call runs, so they change nothing else.

```js
await tools.edit({path: "workers.ts", edits: [{oldText: "workers = 4", newText: "workers = 8"}],
  show: true, description: "Use the faster worker pool"});
```

Other operations (agents, plans, watches, search, questions and `show` itself) have no flag: they have their own place in Desk or nothing worth showing.

## Parts

Each `show` call adds or changes a part of the pane.

- **`id`** keeps a part in place. Show the same `id` again to change it, sending only the fields that change. A call without an `id` adds a part once.
- **`spec`** describes the part as data, not HTML (see below). **`patch`** changes the previous spec with [JSON Patch](https://json-render.dev/docs/streaming) operations, all applied together or not at all. Send one or the other.
- **`pinned`** keeps a part above unpinned ones; **`before`** puts it before another part; **`collapsed`** folds it; **`remove: true`** takes it away and stops its progress source. The conversation's history keeps everything.
- **`note`** is Markdown; **`items`** shows files and links (see below).
- Changing a part never moves Jordan's selection or reopens a pane he has closed.
- The call returns a short receipt, not the part again.

```js
await tools.show({
  id: "results", title: "Batch comparison",
  spec: {root: "dashboard", elements: {
    dashboard: {type: "Column", props: {}, children: ["gain", "table"]},
    gain: {type: "Metric", props: {label: "Throughput gain", value: "+14.5%", detail: "against baseline"}},
    table: {type: "Table", props: {columns: ["Configuration", "Jobs / minute"],
      rows: [["Candidate B", 48.2], ["Baseline", 42.1]]}}
  }},
  items: [{file: "results.csv"}], description: "Show the comparison and its data"
});
await tools.show({id: "results", pinned: true,
  patch: [{op: "replace", path: "/elements/gain/props/value", value: "+16.2%"}],
  description: "Keep the updated result at the top"});
```

### Specs

A spec is [json-render](https://json-render.dev/docs)'s `{root, elements, state?}`. Each element is `{type, props, children?}`; `children` lists other elements' names, and together they form one tree from `root`. Element types:

| Type | Props |
|---|---|
| `Column`, `Row` | none (`props: {}`); `children`. A row wraps when the pane is narrow. |
| `Part` | `title`, `collapsed?`; `children` |
| `Text` | `text` (plain) |
| `Metric` | `label`, `value`, `detail?` |
| `Progress` | `done`, `total`, `label?`, `item?`, `rate?` (items a second), `eta?` (seconds) |
| `Table` | `columns` (text), `rows` (lists of plain values) |
| `List` | `items` (text) |
| `Link` | `url` (http or https, without credentials), `label?` |
| `Image` | `item` (index into `items`, from 0), `alt` |
| `File` | `item` |
| `Code` | `text`, `language?` |
| `Diff` | `before`, `after` |
| `Chart` | `spec`: a [Vega-Lite](https://vega.github.io/vega-lite/docs/) chart with its data inline. No external data, expressions, transforms, image marks or links; aggregate, bin and time-unit encodings work. Desk sets its size and colours. |

A prop can read the spec's state with `{$state: "/path"}`. Specs can't carry CSS, scripts or actions.

Limits: 64 parts, 256 elements a part, 128 patch operations a call, 16 progress sources, 500 table rows and 1,000 chart rows.

## Live progress

A job can drive a progress bar without any model calls. The agent that starts the job says which file to read and how to read it; the job only appends lines to that file, with no library.

```js
await tools.show({
  id: "files", title: "Process the archive", pinned: true,
  source: {file: "progress.txt", pattern: "{done}/{total} {item}"},
  spec: {root: "progress", elements: {progress: {type: "Progress", props: {
    done: {$state: "/done"}, total: {$state: "/total"}, item: {$state: "/item"}
  }}}}, description: "Show the archive's progress"
});
// The job's loop appends:   printf '%s/%s %s\n' "$done" "$total" "$file" >> progress.txt
// PowerShell can append the same lines.
```

For a job that already writes JSON lines, name its fields instead:

```js
source: {file: "progress.jsonl", format: "jsonl",
  fields: {done: "processed", total: "count", item: "file", rate: "filesPerSecond", eta: "secondsLeft"}}
// Each line: {"processed": 12, "count": 340, "file": "report.pdf", "filesPerSecond": 4, "secondsLeft": 82}
```

- A pattern uses the placeholders `{done}`, `{total}`, `{item}`, `{rate}` and `{eta}` with plain text between them; it is not a regular expression. `done` and `total` must be numbers of 0 or more. Desk doesn't work out a rate or time left that the job doesn't give.
- Each valid line sets `done`, `total`, `item`, `rate` and `eta` in the spec's state. A broken line leaves the last good values, and the part says the source is waiting, live, complete, invalid, stale or unavailable.
- Desk reads new lines up to twice a second while the file changes. After 2 minutes without a change it checks every 10 seconds, and after 30 minutes it stops; showing the part again, or reopening the conversation, starts it again. It stops for good once `done` reaches `total`. To rerun a finished job, show the part with its counts reset and a new or emptied file.
- The file must be a regular file, not a link. It may be truncated or replaced. Keep it until the part no longer needs it: after a restart, Desk reads it again.
- `source: null` stops reading but keeps the part.

## Files and links

`items` holds up to 12 entries: a `file`, or a `url` with an optional `label`, with an optional `focus` (a sheet range such as `Sheet1!A1:C9`, lines such as `40-80`, or text to start at) or described `changes`.

- Images show inline, Office files as their pages and text files as excerpts or diffs. The Office suite on the file's computer renders the pages: Microsoft Office on Windows, LibreOffice (`soffice`) elsewhere. HTML and SVG open in a sandbox with no network and no access to Desk; an HTML file can also be a page Jordan uses (see below).
- A file changed during the conversation is compared with its first version seen: spreadsheets cell by cell, documents paragraph by paragraph, slide decks slide by slide. Described spreadsheet changes are checked for cells they don't mention. No Office or Python is needed. First versions are kept for 30 days in `~/.pi/agent/show/<session>/`.
- Links open in their own tab and can be pinned. `show` never fetches them.

## Pages Jordan can use

An HTML file in `items` can take input: a choice on each row, sliders, sorting and filtering. For picking from a list, `ask_user` with `allowMultiple` is enough.

```html
<!doctype html><html class="desk"><table id="rows"></table>
<script>
  const senders = ["FACEIT", "Meshy", "SBS On Demand"], choices = ["Keep", "Unsubscribe", "Ask me later"];
  function draw() {
    rows.innerHTML = senders.map(name => `<tr><td>${name}<td><select data-name="${name}">${
      choices.map(choice => `<option${desk.state[name] === choice ? " selected" : ""}>${choice}`).join("")}</select>`).join("");
    const chosen = senders.filter(name => desk.state[name] === "Unsubscribe");
    desk.answer(chosen.length ? "Unsubscribe from: " + chosen.join(", ") : "");
  }
  rows.onchange = event => { desk.save({[event.target.dataset.name]: event.target.value}); draw(); };
  desk.onstate = draw;
  draw();
</script>
```

- **`desk.state`** is what the page kept, `{}` at first, and is there before the page's scripts run. **`desk.save(changes)`** replaces the keys given, removes those given as `null`, and keeps the rest; at most 256 KB in all. Each conversation keeps its own, on its computer, in the file that `show` names, which the agent can read. It outlives new versions of the page at the same path.
- **`desk.onstate`**, a function, is called with the state when it changed elsewhere: in another view, or on another device, which a page reads when Jordan comes back to it.
- **`desk.answer(text)`** offers an answer, up to 20,000 characters. Desk shows the text below the page with its own **Send** button, so a page can't answer for Jordan and he sends what he has read. It arrives as his message, after a line naming the page. An empty text takes the offer back.
- **`<html class="desk">`** gives the page Desk's font, controls and colours, light or dark. Every page can use the colours: `--bg`, `--surface`, `--border`, `--text`, `--muted`, `--accent`, `--accent-soft`, `--hover` and `--danger`.
- Links to web pages open in a new tab.
- The page works while its conversation is open; one that is closed or asleep has to be opened first.

## Reading documents

Agents read PDF and Office files with `read` (pi-output-budget's, using `extensions/document-read.ts` and
`extensions/document-text.ts`), which gives them as text that pages with `offset` and `limit` like any file:

- **Word:** paragraphs in order, headings marked with `#`, list items with `-`, and each table row as `| a | b |`.
- **Excel:** a list of the sheets, with their ranges and the line each starts on, then each sheet as a grid: column
  letters, then each row with cells, led by its number and separated by tabs. A formula follows its value as
  `value (=formula)`; shared formulas are written out for each cell, and dates are shown as dates.
- **PowerPoint:** each slide in presentation order, marked if hidden, with its speaker notes.
- **PDF:** the text of each page under `--- Page N of M ---`, read with pdf.js.
- **Older formats** (`.doc`, `.xls`, `.ppt`, `.rtf`, OpenDocument): the text of the PDF the Office suite makes of them.

`page` gives one page of a PDF or Office file as an image, drawn with pdf.js and `@napi-rs/canvas`; Office files go
through the Office suite's PDF first, the same one the file view uses. The Office suite converts one file at a time on
each computer, for Desk and every conversation together. The last document's text is kept while the file is unchanged,
so reading a long one page by page parses it once.

## Shared with Home

Home draws its canvas with the same specs, patches and components. `pi-ui/agent-ui.ts` validates specs and applies patches, `pi-ui/agent-catalog.ts` defines the components, and `pi-desk/src/client/agent-ui/index.tsx` renders them. Home adds its own canvas components to the same catalog.

The client uses json-render (core and React) with Zod. Vega-Lite loads only when a chart is shown.
