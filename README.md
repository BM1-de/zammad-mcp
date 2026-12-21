# Zammad MCP Server

MCP server for [Zammad](https://zammad.org) that focuses on workflows the
standard Zammad API tooling does not cover well — primarily **shared drafts**
with strict reply-HTML validation, fresh signature rendering and German-
localised quote blocks. The package/repo name is `zammad-mcp`.

Built to coexist with generic Zammad MCP servers (e.g.
[`basher83/zammad-mcp`](https://github.com/basher83/zammad-mcp)) — this one
deliberately covers only a narrow set of opinionated workflows.

## Tools

- [`zammad_create_shared_draft`](#zammad_create_shared_draft) — Reply-All shared draft with strict reply-HTML validation and signature rendering.
- [`zammad_get_ticket_thread`](#zammad_get_ticket_thread) — Ticket meta + all articles (with bodies) in one round-trip.
- [`zammad_add_internal_note`](#zammad_add_internal_note) — Append an internal note (hard-coded `type=note, internal=true`).
- [`zammad_send_shared_draft`](#sending-e-mails-opt-in) — Send a ticket's shared draft as it stands (opt-in, see below).
- [`zammad_send_reply`](#sending-e-mails-opt-in) — Send a Reply-All e-mail directly, built like a shared draft (opt-in).
- [`zammad_list_odoo_references`](#odoo-references) — Odoo records linked to a ticket (needs the Zammad package [zammad-odoo](https://github.com/BM1-de/zammad-odoo)).
- [`zammad_add_odoo_reference`](#odoo-references) / [`zammad_remove_odoo_reference`](#odoo-references) — Link or unlink an Odoo project, task, order or invoice.
- [Scheduled Send](#scheduled-send) — List, schedule, edit and cancel timed replies.

### `zammad_create_shared_draft`

Creates or overwrites the shared draft of a Zammad ticket as a Reply-All
email.

What the server does automatically:

- Finds the last incoming customer article (`sender=Customer`, `type=email`;
  falls back to the most recent article if none).
- Computes `to`, `cc`, `subject`, `in_reply_to` and `from` from that article
  plus `/users/me` and the ticket's group email-address. Like Zammad's own
  "Reply All", `to` is the article's sender and `cc` collects its other To
  and Cc recipients. Address lists are parsed per RFC 5322, so display names
  containing commas (`"Doe, Jane" <jane@example.com>`) stay intact, and are
  written as bare addresses — Zammad's recipient field splits a draft's CC at
  every comma, even inside a quoted display name.
- Marks the draft as a reply (`subtype: "reply"`) and writes the subject
  without a prefix, like Zammad's own reply form. Zammad prepends its
  configured reply prefix (setting `ticket_subject_re`, e.g. `RE`) when the
  mail is sent.
- Filters configured self-addresses out of CC (so you don't reply to
  yourself).
- Fetches the signature template fresh from Zammad and resolves all
  `#{...}` placeholders via lazy-loaded sub-objects (with caching).
  Defensively strips HTML tags that may have crept into placeholders via
  the Zammad WYSIWYG editor.
- Appends the original article as a German-localised `<blockquote>` with
  Europe/Berlin date (CET/CEST aware). By default only what the sender wrote
  in that message is quoted — the conversation history they quoted themselves
  is stripped, so replies in long threads stay short (see `quote_history`).
- Wraps the signature in `<div data-signature="true" data-signature-id="X">`
  so Zammad does not stack a second signature on top when the draft is
  opened.
- `PUT`s the assembled payload to `/tickets/<id>/shared_draft`.

What you provide:

- `ticket_id` — Zammad ticket ID (numeric, from the URL
  `/#ticket/zoom/<id>`).
- `reply_html` — the actual reply body as HTML with a nested `<div>`
  structure (see validation below).
- `signature_id` (optional) — which signature to render. Defaults to the
  signature configured on the ticket's group (fallback `1`); with a different
  one, Zammad would append the group signature again below the quote.
- `sign_as` (optional) — login or e-mail of the agent whose name goes into the
  signature and the From display name (default `ZAMMAD_SIGN_AS`, else the
  token owner). For a service account drafting on behalf of a person.
- `keep_existing` (optional, default `false`) — leave an existing shared draft
  untouched and return `DRAFT_EXISTS` instead of overwriting it (for automated
  runs).
- `extra_cc` (optional) — additional CC addresses to add on top of the
  automatic Reply-All set.
- `quote_locale` (optional, `en` or `de`) — language for the quote block's
  date format and "wrote:" lead-in. When omitted, the server default
  (`ZAMMAD_QUOTE_LOCALE`, falling back to `en`) is used.
- `quote_history` (optional, `trim` or `full`) — how much of the referenced
  article to quote. `trim` keeps only the message itself, `full` quotes it
  verbatim. When omitted, the server default (`ZAMMAD_QUOTE_HISTORY`, falling
  back to `trim`) is used.

##### Quote trimming (`quote_history`)

Mail clients quote the entire thread, so every reply carries the whole
conversation again. `trim` cuts the quoted article at the earliest of these
markers and re-balances the remaining HTML:

- Zammad's own `<span class="js-signatureMarker">` fold marker
- a nested `<blockquote>`
- client wrappers: `gmail_quote`, `moz-cite-prefix`, `yahoo_quoted`,
  `OutlookMessageHeader`, `divRplyFwdMsg`, `appendonsend`
- Outlook/Exchange header blocks (`<b>Von: </b>`, `<b>From: </b>`, …)
- `-----Ursprüngliche Nachricht-----` / `-----Original Message-----`
- attribution lines: "Am …, schrieb X:" / "On …, X wrote:"

The sender's own signature stays in the quote (it is part of their message).
A body that consists *only* of a quote is never reduced to nothing — in that
case the article is quoted verbatim and the response reports
`quote_history_trimmed: false`.

#### Reply-HTML validation

The tool refuses the call if any of these issues are found in `reply_html`:

| Code | Rule |
|---|---|
| `P_TAG` | No top-level `<p>` tags (content inside `<blockquote>` is ignored). Use nested `<div>` instead — Zammad's editor produces doubled empty lines from `<p>` blocks. |
| `DOUBLE_BR` | No `<br><br>` sequences. Use `<div><br></div>` for paragraph spacing. |
| `TYPED_LIST` | Two or more lines start with a typed list marker (`-`, `–`, `•`, `*`). Use a real `<ul><li>…</li></ul>` instead. |
| `ASCII_QUOTE` | No straight ASCII `"` in visible text. Use typographically correct quotes for your language. |
| `WRONG_CLOSING_QUOTE` | If the text uses the German opening quote `„` (U+201E), it must close with `“` (U+201C), not with `”` (U+201D, which is the English closer). |
| `ASCII_APOSTROPHE` | No ASCII `'` inside a word. Use `’` (U+2019). |
| `WRONG_DASH_LOCALE` (locale=de only) | German body uses em-dash `—` (U+2014). German typography uses en-dash `–` (U+2013) with spaces as parenthetical dash. |
| `ASCII_DASH_AS_GEDANKENSTRICH` (locale=de only) | German body uses ` - ` (ASCII hyphen with spaces) as parenthetical dash. Use ` – ` (en-dash with spaces) instead. |
| `SIGNATURE_DUPLICATE` (configurable) | The body contains a name listed in `ZAMMAD_BANNED_NAMES`. Prevents agents from typing the name that the signature already provides. |
| `MISSING_GREETING` (configurable) | The body does not contain the string configured in `ZAMMAD_REQUIRED_GREETING`. |

Universal checks (`P_TAG`, `DOUBLE_BR`, `TYPED_LIST`, `ASCII_QUOTE`, `WRONG_CLOSING_QUOTE`,
`ASCII_APOSTROPHE`) are always on. The two configurable checks are silent
when their respective env-var is empty.

#### Example `reply_html`

```html
<div>
  <div>Dear Mr Smith,</div>
  <div><br></div>
  <div>thank you for your message — we have resolved the issue.</div>
  <div><br></div>
  <div>Best regards</div>
</div>
```

Lists go into a real `<ul>`, wrapped in a `<div>` with an empty line before
and after:

```html
<div>the changes are live:</div>
<div><br></div>
<div><ul><li>Home: new header image</li><li>Contact: form shortened</li></ul></div>
<div><br></div>
```

The tool puts one empty line (`<div><br></div>`) between the end of
`reply_html` — usually the closing greeting — and the signature, unless
`reply_html` already ends with one.

#### Response

```json
{
  "ok": true,
  "ticket_url": "https://zammad.example.com/#ticket/zoom/12345",
  "to": "customer@example.com",
  "cc": "colleague@example.com",
  "from": "Jane Doe <support@example.com>",
  "subject": "Question about hosting",
  "in_reply_to": "<abc123@example.com>",
  "reference_article_id": 98765,
  "draft_id": null
}
```

(`draft_id` is `null` whenever Zammad does not return an `id` in the PUT
response — the draft is still created, only the metadata is absent.)

On validation failure:

```json
{
  "ok": false,
  "error": "INVALID_REPLY_HTML",
  "issues": [
    { "code": "P_TAG", "msg": "Top-level <p>-Tag bei Char 142 gefunden. ..." }
  ]
}
```

### `zammad_get_ticket_thread`

Fetches a ticket and all of its articles in a single call. Useful for
"give me context on ticket X before I write anything" — combines two
Zammad endpoints (`/tickets/<id>?expand=true` and
`/ticket_articles/by_ticket/<id>`) and returns a flat structure with
ticket meta plus the article list.

Parameters:

- `ticket_id` — numeric ticket ID.
- `include_internal` (default `true`) — set to `false` to hide internal
  notes from the result.
- `include_bodies` (default `true`) — set to `false` to get a cheap meta-
  only overview of long threads.
- `max_articles` (optional) — caps to the most recent N articles.

Response: `{ ok, ticket_url, ticket: {...}, article_count_returned,
article_count_total, truncated, articles: [...] }`.

### `zammad_add_internal_note`

Appends an internal note to a ticket. The tool hard-codes
`type: "note"` and `internal: true`, so it is structurally impossible
to accidentally send an email to the customer. For customer-facing
content use `zammad_create_shared_draft` and let a human send the draft
from the Zammad UI.

Parameters:

- `ticket_id` — numeric ticket ID.
- `body` — body content (HTML or plain text).
- `content_type` — `text/html` (default) or `text/plain`.
- `subject` (optional) — internal-list subject.

Response: `{ ok, ticket_url, article_id, type, internal }`.

### Scheduled Send

Requires [Scheduled Send](https://github.com/BM1-de/zammad-scheduled-send) on the Zammad instance.
Use the numeric ticket ID. Read access follows Zammad ticket visibility. The three
write tools use the same `ZAMMAD_SEND_USERS` checks as direct sending.

- `zammad_list_scheduled_replies` returns the ticket's entries with content, recipients, state, time and revision (`updated_at`).
- `zammad_schedule_reply` schedules a real e-mail. Supply the complete approved `body` including any signature and quote, `content_type` (text/plain or text/html), `subject`, `to` and optional `cc` as arrays of bare addresses, and a future `send_at` with UTC offset or Z. Set `cancel_on_customer_reply` to true to skip delivery if the customer replies first. Shared drafts stay in place. Attachments are unsupported.
- `zammad_update_scheduled_reply` changes the time, complete body or subject of a pending entry while retaining its recipients and format.
- `zammad_cancel_scheduled_reply` cancels a pending entry.

For any write, set `approved: true` only after the user explicitly approves the exact action.
For an update or cancellation, supply `scheduled_id` and `expected_updated_at` from the reviewed entry.
The API has no atomic revision check. The client checks before writing and reads back the result.
On uncertain results, list entries before taking further action. Never retry a write automatically.
The approval flag records the caller's assertion and cannot verify the chat itself.

### Odoo references

Need the Zammad package [zammad-odoo](https://github.com/BM1-de/zammad-odoo) and use its routes
under `/api/v1/integration/odoo/ticket/<id>`. They manage what the ticket's "Odoo" sidebar shows.

- `zammad_list_odoo_references` — `ticket_id`. Returns the linked records (`model`, `id`, `title`,
  `type`, `url`), the Odoo contact and company of the ticket customer, the models the Odoo
  instance offers and whether timesheet sync is on.
- `zammad_add_odoo_reference` — `ticket_id` plus `model` (`project.project`, `project.task`,
  `sale.order`, `account.move`) and `id`, or an Odoo record `url`. With timesheet sync enabled,
  Zammad then books the ticket's time entries that are not in Odoo yet.
- `zammad_remove_odoo_reference` — `ticket_id`, `model`, `id`. Removes only the link.

Add and remove return the references after the change. A 404 means the ticket does not exist,
the package is not installed, or `ZAMMAD_URL` does not end in `/api/v1` exactly once.

### Sending e-mails (opt-in)

Both send tools exist only for agents listed in `ZAMMAD_SEND_USERS`: at start-up the server checks
the token owner (`/users/me`, login or e-mail) and registers the tools only on a match, and every call
checks again. Without the variable, nobody can send and clients never see the tools.

- `zammad_send_shared_draft` sends the ticket's shared draft exactly as it stands in Zammad (body,
  recipients, subject, attachments) via `PUT /tickets/<id>` with the article and `shared_draft_id`, so
  Zammad removes the draft in the same transaction, like its own reply form. Pass the draft's
  `updated_at` as `expected_updated_at` to refuse sending when someone changed the draft after it was
  approved (`DRAFT_CHANGED`).
- `zammad_send_reply` builds the Reply-All e-mail like `zammad_create_shared_draft` (same parameters
  and reply-HTML validation) and sends it directly. It refuses while the ticket has a shared draft
  (`DRAFT_EXISTS`) unless `discard_draft: true`.

Both refuse when a recipient is one of the own addresses (`ZAMMAD_SELF_EMAILS` plus Zammad's sender
addresses), when there is no recipient, or when a pending state lacks `pending_time`. Optional `state`
(by name, e.g. `closed`) and `pending_time` change the ticket in the same request; without `state`
it stays as it is.

Response: `{ ok, ticket_url, article_id, to, cc, subject, state, draft_removed, … }`.

## Setup

```bash
git clone <repo-url> zammad-mcp
cd zammad-mcp
npm install
npm run build
npm test
```

Node 18 or higher.

## Configuration

| Env-var | Required | Description |
|---|---|---|
| `ZAMMAD_URL` | yes | REST base URL, e.g. `https://mail.example.com/api/v1/`. |
| `ZAMMAD_HTTP_TOKEN` | yes | API token (Profile → Token Access in Zammad). |
| `ZAMMAD_SIGN_AS` | no | Login or e-mail of the agent to sign drafts as (service accounts). Default: token owner. |
| `ZAMMAD_SELF_EMAILS` | no | Comma-separated list of own addresses that should never appear in CC, in addition to Zammad's own sender addresses (`/email_addresses`, at least the ticket group's address), which are always dropped. Default: empty. |
| `ZAMMAD_BANNED_NAMES` | no | Comma-separated list of name patterns the reply body must not contain (typically: your own name, because the signature already supplies it). Default: empty. |
| `ZAMMAD_REQUIRED_GREETING` | no | If set, every reply body must contain this string (case-insensitive). Default: empty. |
| `ZAMMAD_QUOTE_LOCALE` | no | Default locale for the quote-block lead-in. Either `en` (default) or `de`. Per-call overridable via the `quote_locale` tool parameter. |
| `ZAMMAD_SEND_USERS` | no | Comma-separated logins or e-mails of the agents who may send e-mails with the send tools. Default: empty (send tools disabled). |
| `ZAMMAD_QUOTE_HISTORY` | no | How much of the referenced article to quote: `trim` (default — drop the history the sender quoted themselves) or `full` (quote verbatim). Per-call overridable via the `quote_history` tool parameter. |

See `.env.example` for a starter file.

## Registration with Claude

Add this block to `mcpServers` in your Claude Desktop config
(`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS)
and / or your Claude Code config (`~/.claude.json`):

```jsonc
"zammad-mcp": {
  "command": "node",
  "args": ["/absolute/path/to/zammad-mcp/dist/index.js"],
  "env": {
    "ZAMMAD_URL": "https://mail.example.com/api/v1/",
    "ZAMMAD_HTTP_TOKEN": "...",
    "ZAMMAD_SELF_EMAILS": "support@example.com,me@example.com",
    "ZAMMAD_BANNED_NAMES": "Jane Doe,Jane",
    "ZAMMAD_REQUIRED_GREETING": "Best regards",
    "ZAMMAD_QUOTE_LOCALE": "en"
  }
}
```

Restart Claude Desktop completely (Cmd+Q + re-open) so the daemon reloads
the MCP server list. In Claude Code a new chat is enough.

## Tests

```bash
npm test
```

Unit tests use Node's built-in test runner via `--experimental-strip-types`.
The signature resolver is tested with a mock Zammad client; everything
else is pure logic and doesn't need network access.

## License

MIT

<!-- bm1-verweise:start -->

## More from BM1

| Project | Purpose |
| ------- | ------- |
| [Zammad ↔ Odoo](https://github.com/BM1-de/zammad-odoo) | Link tickets to Odoo contacts, projects, tasks and sales orders |
| [Zammad Single Tab](https://github.com/BM1-de/zammad-single-tab) | Open ticket links in an existing Zammad tab |
| [Zammad Scheduled Send](https://github.com/BM1-de/zammad-scheduled-send) | Write a ticket reply now and schedule it for later |

## About BM1

<a href="https://bm1.de"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/bm1/logo-bm1-negativ.svg"><img src="docs/bm1/logo-bm1.svg" alt="BM1" width="180"></picture></a>

Built and maintained by [BM1](https://bm1.de), Baumgärtner Marketing GmbH from
Bayreuth, Germany. Our agency specializes in [websites](https://bm1.de/websites/),
[web development](https://bm1.de/webentwicklung/), [SEO](https://bm1.de/seo/)
and [custom digital solutions](https://bm1.de/digitale-spezial-themen/).
We use Zammad every day and build the features we miss. If you need help with
Zammad, a website or a custom integration, [talk to us](https://bm1.de/kontakt/).

<!-- bm1-verweise:end -->
