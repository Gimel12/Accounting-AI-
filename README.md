# Nexgen_accounting

Bookkeeping for accountants and their clients. The accountant creates businesses,
reviews bank statement imports and controls each client’s access. Clients sign in
with their own username and password and can see only their assigned businesses.
The books, original statements and login records live on the host running the app.

## Open it

For a fresh checkout, install dependencies and start the app:

```bash
npm ci
python3 -c 'from getpass import getpass; print(getpass("Accountant password: "))' | node server/provision.js --data ./data accountant your-username
npm start
```

Use a password of at least 12 characters for the first accountant. Open http://localhost:4780 and sign in. On macOS, run `scripts/make-app.sh` to create
**Nexgen_accounting.app**, then double-click it (or drag it to the Dock). The launcher
starts the app if needed and opens it in your browser. Each checkout starts with
empty books; statement files, business data and API settings are kept locally and
are excluded from this repository.

Other ways:

```bash
npm start                         # run in a terminal and see the log
scripts/autostart.sh install      # optional: start at login and keep it running
```

Requires Node 22.13 or newer. The app listens only on this machine (127.0.0.1).
If the folder is moved or Node is reinstalled, rebuild the launcher with `scripts/make-app.sh`.

For a hosted installation, keep the app on loopback behind an HTTPS reverse proxy.
Set `NEXGEN_PUBLIC_ORIGIN` to the public HTTPS origin, forward the browser’s original
`Origin` header, and let the application handle sign-in. The public origin enables
secure session cookies. Keep the host’s shutdown route (`/api/quit`) private.

## Client access

1. Sign in as the accountant and create the client’s business from the business switcher.
2. Open **Client access**, create a login and select the business or businesses the client can see.
3. An assigned business starts with read access. Choose permissions for supporting file uploads, folder organization, bank statement imports, document deletion, and individual bookkeeping tasks.
4. Copy the temporary sign-in details and share them privately with the client. The client must choose a new password before opening the books. Under **Client access** you can reset a password to issue new temporary credentials, clear it to stop password sign-in, or suspend the whole account. Each action revokes the client’s existing sessions.

Backups, the accountant’s write-capable assistant, business administration and client access management are accountant-only.

### Client AI

In **Client access → AI providers**, save a practice API key for xAI, OpenAI, or Anthropic. Model discovery populates the list for the credential. You can also configure a dedicated key in an individual client’s settings. In **Edit access**, choose the provider, model, supported reasoning level and daily message allowance. A client can use **Client AI** in businesses without the Use Agents permission. In businesses with that permission, the assigned agents take its place. The accountant can review the client’s conversation history.

The daily allowance covers model requests across all businesses for one login, including scheduled reports and local models. It resets at midnight in **America/New_York**. A request counts once when the app first delivers partial text, requests a review or completes an answer. Stopping or declining afterward still counts. A failure before any of those events releases the reservation. Direct tools and remote computer tasks use no model allowance. Administrators can choose an unlimited allowance.

Client chat sends the question, recent conversation, and a read-only summary of the selected business to the assigned model. The summary includes bookkeeping totals, date coverage and review counts. Original files remain in the document library. For a hosted vLLM deployment, configure `NEXGEN_LOCAL_AI_URL`, `NEXGEN_LOCAL_AI_MODEL`, `NEXGEN_LOCAL_AI_RUNTIME`, `NEXGEN_LOCAL_AI_TEMPERATURE` and `NEXGEN_LOCAL_AI_MAX_TOKENS`, then refresh the local catalog under **AI providers**.

## Agents

### Assign agents to a customer

1. Open **Client access**. Create or edit a login, choose the business and enable **Use Agents**. Choose a daily model allowance. Leave the default model empty to start with only the agents you configure individually.
2. Click **Agents** beside the login. Verify the selected business. Configure a built-in agent or choose **New agent**. Enter its name, a short description and instructions. Avoid secrets in instructions. The selected model or computer receives them.
3. Choose **Runs on → Choose a model** to use a specific model for this agent. **Client default** follows Edit access. The four built-in agents initially follow the default and stay hidden until it is set. Disable any that should stay private. A remote assignment needs a dedicated verified computer.
4. **Read books** permits read-only lookups for this business. **Web access** enables public web tools. Turn on **Scheduling** to allow recurring tasks. Remote computers use their own tools.
5. In **Agents**, clients choose an assigned agent, chat, save replies to the Library and use **Schedule a task** where enabled. Editing an assignment pauses its schedules. Old results remain available. Review the task and create a new schedule after a change of agent or destination.

Assignments are scoped to a client login and a business. The server checks access, the assignment revision and tool permissions on every run. The client cannot select another provider or computer, add API keys or configure connectors. The administrator’s own **Agents** page includes private profiles, connectors and browser settings.

### vLLM Remote

**Agents → Agent settings → Model → vLLM Remote** shows the chat models currently served by a separate vLLM machine. Select a model and click **Save model**. The refresh button checks the server immediately. Each client default, managed agent and personal **My assistant** selection remains independent. Loading another model on the server never changes an assignment automatically.

To connect a server, put `vllm-connection.json` in the private service data directory, readable only by the service account. For example, a private service listening on loopback can use the following configuration.

```json
{"baseUrl":"http://127.0.0.1:8000/v1","maxTokens":8192,"temperature":0.6}
```

Use HTTPS or an encrypted private network for remote access. The optional `model` setting sorts a preferred served ID first. Only enable `qwenThinkingOff` for a Qwen4 template that supports `reasoning_effort: off`. This is a server setting. Leave secrets out of the JSON.

For an authenticated server, run the following as the accounting service account with the service's master key configuration. Supply the credential through standard input from your secret store.

```sh
node server/pair-vllm.js --data "$ACCOUNTING_DATA" < "$VLLM_SECRET_FILE"
```

The command checks the model list and encrypts the token in the provider store, bound to the configured address. Repeat when rotating the credential or changing the endpoint. Restart Accounting after setup. The catalog refreshes on demand, with a short cache and a manual refresh. The server only runs inference when a task uses this provider.

### Optional Ollama provider

To use a separate Ollama host alongside an existing vLLM service, the operator can install `ollama-connection.json` in the private service data directory with `baseUrl` (the workstation origin or its `/v1` URL), `model` (preferred installed model), `temperature`, `maxTokens` and `context`. Restrict this file to the service account. Keep the runtime on a trusted private network. Restart Accounting and select **Client access → AI providers → Local · Ollama → Refresh models**. This connection has no key entry. It uses the workstation’s native catalog and chat routes. Accounting does not install models or start a model runtime.

Each agent uses its assigned provider. A failed connection never silently switches a task to another model. Web searches from local providers and vLLM Remote send the public query to Exa.

### Start using chat

1. As an accountant, open **Agents → Agent settings → Model**. Expand **OpenAI** or **Anthropic / Claude**, add an API key and choose **Verify and save key**. This checks access to the provider’s model list. It does not test every model or enable billing.
2. Select a model that supports tools and web search and choose **Save model**. The model choice applies to your login for the selected business. The key is a shared practice credential. Provider usage may incur charges. A single chat request can involve multiple model and search calls.
3. For a dedicated client key, go to **Client access → Agents → Provider keys**. Only assigned agents are available to the client.

### Chat and approvals

Type a request in **Chat** and the agent chooses tools. The browser remembers the approval setting for this login, business and agent.

- **Auto** is the default. It can search, read public pages and prepare form drafts without prompting. Searches and links still require review after reading books or using a connector in that task. Sensitive queries and links can also trigger review. The app never automatically submits forms, sends messages or approves connector calls.
- **Ask first** previews each proposed web step or draft. Choose **Approve once** or **Decline**. Where offered, **Auto for this task** approves the current step and allows eligible steps for the rest of that task only.
- **Read my books** controls permitted book lookups in either mode. Connector calls always require individual approval.
- For a connected computer, **Auto** sends the task when you press Send. **Ask first** lets you preview it before sharing. The remote service controls its own actions.

Supported models stream provisional text as they work. A new tool step may replace it. The saved answer appears when complete. If the stream drops, the app polls for updates without resending the task. Hermes and Grok Bot show progress and return a final result.

### Try a task as an accountant

- Select **Bookkeeper → Show my book summary** for a direct report. With chat enabled, try “Find the recurring payments in my books for the last three months.” When **Read my books** is on, the model can query this business’s reports, transactions, payees, accounts and statement metadata. It cannot edit the books or read original files.
- Select **EIN assistant → Open the official IRS guide** or **LLC formation → Find my state filing office**. Review the address, then use the arrow to open it. Choose **View page** to read text, browse links or prepare supported fields. The [IRS guide](https://www.irs.gov/businesses/small-businesses-self-employed/get-an-employer-identification-number) and [SBA state registration directory](https://www.sba.gov/counseling/launch-your-business/state-registration-lookup/) are starting points. Check the official requirements for your situation.
- Open the **Chat** menu and choose **Search** to send a public query directly to [Exa](https://exa.ai/mcp). In chat, hosted models use their provider’s search and local models use Exa. The search request excludes chat history and book tools.
- **Browser** can read public HTTPS pages and draft answers without a key. This reader cannot run site scripts or send form entries. To use live fields, add a Browserbase key under **Agent settings → Browser**. Each address opens a fresh restricted cloud page. The agent can fill supported fields offline under the selected approval setting. **Take control** reconnects the page and ends the agent’s access. Verify every field. Complex scripts, login flows and redirects may need your own browser. Sessions and drafts expire after 15 minutes. Browserbase receives cloud page data and entries and can charge for usage.
- Under **Agent settings → Connections**, add a trusted public HTTPS MCP server using Streamable HTTP with an optional bearer token. Enable **Use connectors** for the conversation. The model receives the available tool definitions. Review the destination, tool and exact arguments each time. Use narrowly scoped tokens. Calls can change the connected service. Check the service before retrying an interrupted action. Interactive OAuth, local processes and private network services are unsupported.

### Data and review

Chat sends your request, recent context, relevant open page information and requested tool results to the selected provider. Toggling tool access or changing models separates the prior model conversation. A new chat starts fresh. Leave out passwords, personal tax identifiers, signatures and payment information. Filters cover common formats only. Review consequential answers with a professional. Complete identity verification, filing, payment and final submission yourself on the official site.

Chats, activity and saved answers remain in the host's access database, separate from the accounting backup. Delete a conversation to remove its saved answers and close its browser. Connector and browser credentials use the same encrypted credential store as AI providers. Keep that store and its master key protected separately. Interactive model runs and one-time approvals expire after ten minutes and cannot resume after a restart. Remote work can continue after leaving the app.

### Dedicated computers

To test your own connection, open **Agents → Activity → Connect a computer** or **Agent settings → Computers**. To assign one for a client, use **Client access → Edit access**, select **Use Agents** and **Hermes computer** or **Grok computer** for their business and save. Select **••• → Manage computers** beside their login and check the business before linking it. Either remote option can be used without assigning a chat model. In **Manage agents**, edit the client’s agent, choose the linked computer and save. Only accountants manage these connections.

- **Hermes** is the preferred option for monitoring tasks. Use a separate cloud host, browser profile, credentials and storage per client. Set up a cloud model and restricted tools there. Enable its [authenticated API server](https://hermesagent.com/docs/user-guide/features/api-server) with a strong, unique `API_SERVER_KEY`. Keep Hermes bound to loopback behind a trusted HTTPS reverse proxy on port 443. Restrict inbound access to the app server where possible. Allow only GET `/v1/capabilities`, POST `/v1/runs`, GET `/v1/runs/{id}` and POST `/v1/runs/{id}/stop`. Preserve the Authorization and Idempotency-Key headers. Keep the dashboard and other endpoints private. Use the public HTTPS origin and the server key in the link form. The app checks for authenticated status and stop support without creating a run. Require [human review and deny unattended approvals](https://hermesagent.com/docs/user-guide/security). The app requests a stop if Hermes reports pending approval. Check the remote computer to confirm cancellation.
- **Grok Bot** requires a dedicated Grok user per client. [Bots on one login share a computer](https://docs.grok.com/grok-bot/teams-and-enterprises). Review the [Grok Bot terms](https://cursor.com/terms/grok-bot) for internal business use and required review. Copy the instructions under **Computers → Grok Bot** to the dedicated bot. Use a [webhook-only routine](https://docs.grok.com/grok-bot/routine-triggers) with the generated `https://api2.cursor.sh/automations/webhook/…` address and bearer key. The bot must be allowed to send results back to `NEXGEN_PUBLIC_ORIGIN` at `/api/agents/grok/result`. The proxy must preserve the X-MFB-Result header. The app requires a one-use ticket and a READY reply within five minutes before enabling tasks. An accepted trigger alone cannot verify a reply. This is a custom return instruction and may require approval in Grok. Stopping in the accounting app ends the wait only. Cancel remote work in Grok.
- As an accountant, choose the connected computer from the **Chat** menu. Try “Find the current IRS EIN instructions and list what to gather. Do not apply.” When both computers are connected, **Try with** copies the original task into a draft for review. The computer receives the task text, routing and safety information. An assigned client agent also includes its accountant-defined instructions. The app excludes the conversation, books and connector credentials. Remote systems have their own memories, permissions, spending and data retention. No desktop is created by linking. Duplicate hostnames, Hermes keys, Grok logins and webhook URLs are blocked. These checks cannot prove underlying machine isolation.
- Only enable tools that are appropriate for autonomous use. Restrictions in prompts cannot enforce permissions on a remote computer. Keep filings, financial actions, sensitive data and communications under direct human control. Review results before relying on them.

### Optional private pairing for the owner

An operator on a macOS accounting host can pair one named profile on an existing Tailscale network using `scripts/link-private-hermes.mjs`. Use the service's configured `NEXGEN_PROVIDER_MASTER_KEY_FILE` and supply `--data`, `--owner` (accountant username), `--business` (numeric ID), `--name`, `--address` (Tailscale IPv4) and `--profile` (named profile ID). Pipe only that profile's API server key on standard input. Never put keys in arguments. The command rejects an existing assignment, checks the device and model alias, and saves an encrypted connection. It cannot assign a private device to a client.

This uses the existing [Hermes profile API](https://hermesagent.com/docs/user-guide/multi-profile-gateways) and [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli) on the accounting server. The owner’s Mac must be awake, online and serving the profile on its Tailscale address at port 8642. The agent uses the profile's tools and existing model access. A profile on a shared computer does not provide a separate machine. Keep access limited to the owner. Removing the connection in Agent settings stops future use. If the peer identity changes, check it before pairing again.

### Scheduled routines

Clients choose an assigned agent, select **Schedule a task** and enter a task. Accountants can also choose a book summary, public search, page read, model report or connected computer. Select a time zone and a daily, weekday, weekly or monthly schedule. Test with **Run now**, open **Latest result**, and click the routine name for its 20 most recent runs. The switch pauses future runs. Removing a routine leaves existing conversations.

Scheduled model reports start with no chat history. Book access and public research are separate choices. **Search public websites on each run** is off by default, even in Auto. When available and enabled, it allows eligible searches and public page reads. Scheduled reports cannot fill forms or use connectors. Ask for public research before book lookups. If a step requires interactive approval, the run stops.

The accounting server checks schedules every 30 seconds, including while clients are signed out. After downtime it runs at most one missed occurrence per routine. It checks the login, business, grants and destination on each run. Scheduled page reads use the public reader. Remote tasks wait up to 20 minutes for results. Repeated local failures, lost access, a failed or interrupted remote run, or a request for human review can pause a routine. Inspect previous actions before resuming. A replacement computer requires reviewing and saving the routine again. Unlinking removes the saved connection and pauses its schedules. Disable credentials and check pending work on the remote computer as well.

## Learn

Open **Learn** in the sidebar for short, narrated client walkthroughs. The lessons cover first sign-in, importing a bank statement and checking an answer from Client AI. Each video includes English captions and a written walkthrough. You can share `/#/learn` with clients or use `/#/learn?lesson=upload` to point them directly to statement imports. The same tutorials are available from the welcome screen before a business is assigned.

## Daily use

1. **Documents** — use **New folder** to organize each business’s files. Open a folder to
   create subfolders, upload receipts and other supporting files, or import bank statements.
   **Upload files** stores the originals. **Import statements** reads the PDF or CSV and
   adds its transactions to the books. Check the result of each statement import.
   Renaming or moving a document preserves the original and its accounting history.
   A folder must be empty before it can be deleted.
2. **Review** — by default every imported transaction goes through four steps: transfers
   and owner money, refunds, money in, then money out. Confirm the suggested category
   or pick another. With "Remember my answers" on, later imports suggest that category
   while still awaiting confirmation when "Review every imported transaction" is on.
   Existing automatic matches can be added with "Include automatic matches in review".
   Decisions already made by hand and closed periods are preserved.
3. **Reports** — Profit & Loss, Balance Sheet, Insights (cash flow). Print / PDF, CSV, or
   **Excel**: one workbook with both statements, every transaction, payee totals and
   the list of bank statements behind the numbers.

The **Overview** page says whether the books can be trusted today: what still needs
review, which months have no statement, whether every statement matched the bank, and
when the last backup was made.

## AI assistant

For the accountant, the round button at the bottom right opens a chat with an assistant that knows the books
of the business on screen. Ask in plain words ("how did we do this quarter?", "who did we
pay more than $600?"), or tell it what to do ("put every Uber trip under Travel, always",
"rename AMZN Mktp to Amazon", "split the loan payment into principal and interest"). It
can do nearly everything the screens can: categorize, mark as reviewed, split, add
transactions and journal entries, manage categories, rules, payees and accounts, close
the books, and open the right page next to the chat. `Cmd K` opens and closes it.

**Choose your accountant model.** Open **Settings → My assistant**. For the private
model used by NexGen Trader, choose **Local model**, select the model and save.
The choice follows your accountant login across businesses. To use Claude, select
Anthropic and connect your Anthropic API key in the same section. Client model
assignments and daily limits are managed separately in **Client access**.

**Assistant data.** The selected provider processes your chat messages, the current
bookkeeping context and the results of any tool lookups. Local chats use the configured
private inference server. Claude chats use Anthropic's API. The assistant cannot read
original statement files. The app stores the accountant's Claude key in the private
`data/assistant.json` file and excludes it from backups and “Download everything”.

**Safeguards.**

- Deletions, closing or reopening the books, and changes that sweep more than 100
  transactions stop and wait for your yes in the chat.
- Before the assistant's first change in a turn, the whole database is backed up.
  **Undo** in the chat takes that turn back with one click, as long as nothing else has
  changed the books since. Later, the same backup is in Settings → Backups ("Before the
  assistant made changes").
- Everything it changes appears in **Activity** with an "AI" tag.
- Closed periods stay closed for it, and it only ever sees the business that is open.
- It cannot upload statements, add or delete a business, restore a backup, see or change
  the API key, or quit the app.

It is a bookkeeping helper, not a tax advisor: it can be wrong, so check the numbers that
matter against the reports.

## What it does

- **Businesses**: the switcher at the top left. Each has its own accounts, categories,
  rules, payees and reports.
- **Statements**: Chase checking PDFs are read with a dedicated parser and checked to the
  cent against the statement itself (beginning + activity = ending, each section total,
  transaction count, every daily ending balance). CSV exports from any bank are verified
  when they carry a running balance column; a CSV with a `Category` column keeps those
  categories but still sends them to Review (useful when moving from another
  bookkeeping tool). Card exports that list purchases as positive amounts can be
  reversed on upload. PDFs from other banks and credit card PDFs are read on a
  best-effort basis and marked "Not verified" unless the balances tie out; rows that
  cannot be read are reported, never dropped silently. Scanned PDFs are refused: there
  is no OCR.
- **Categorization**: the business's rules first (top rule wins), then cautious built-in
  matches. Anything uncertain is flagged for review instead of being guessed silently.
  Categories you set by hand are never overwritten.
- **Splits**: one bank line can be divided between categories (loan principal and
  interest, a deposit net of fees).
- **Manual transactions and journal entries** for what the bank never shows.
- **Payees**: totals received and paid per payee (with a "$600+ paid" filter for 1099
  time), and renaming/merging so one company has one name. Renames are remembered for
  future statements.
- **Closing the books**: lock everything up to a date once it has been reported.
- **Activity**: a log of imports, category changes and other edits.

## Your data and backups

The `data` folder holds `cuadra.db` (books, document folders, and supporting file contents), `uploads/` (original bank statements),
and `access.sqlite` (users, permission grants, sessions, client conversations and message use). The folder is git-ignored on purpose.

Backups are automatic: when the app starts, every few hours while you work, before
anything is deleted, before a restore and before an app update. They are kept in
`data/backups` and can be restored from **Settings → Backups**. That protects against
accidental bookkeeping changes. A host or disk failure can also destroy these local copies.
The accountant can export the books, statements, folders, and supporting files with **Download everything (.zip)**.
A full host recovery also needs the identity database, `provider-settings.sqlite` and its separate encryption key, and the service configuration. The books ZIP excludes credentials. For a hosted installation, point `NEXGEN_PROVIDER_MASTER_KEY_FILE` at a protected file in the host’s private configuration directory and include it in the private host backup.

To restore a downloaded zip by hand: quit the app, replace `data/cuadra.db` with the one
in the zip, put its `uploads` folder next to it, and start the app again.
Client access is managed separately from accounting snapshots. If you restore books
from before version 2.0, review the businesses and reassign client access in **Client access**.

## Accounting conventions

- Cash basis. Amounts are stored as integer cents; positive means money into the account.
- Uncategorized money still appears in the P&L (as "Uncategorized Income/Expense") so
  nothing is hidden, and the Balance Sheet always shows whether
  Assets = Liabilities + Equity.
- A transfer to an account that is not in the books is not an expense. It is flagged so
  someone decides what it is: owner draw, an affiliated company, savings.
- An account's opening balance is the beginning balance of its earliest statement (the
  balance at the start of that day) and appears as "Opening Balance Equity". Activity
  dated before that day is backed out of it, so the balance always matches the bank.
- Retained Earnings = net income of prior calendar years; Net Income = the current year.
- Credit card and loan accounts are liabilities; a balance owed is negative.

## What it does not do

The app supports statement-based bookkeeping. Bank feeds, invoicing, payroll, bill pay, sales tax filing and tax return preparation are outside its scope. Reports are
working papers: have a tax professional review them before filing. The AI assistant is
optional; everything else works without it and without the internet.

## For developers

```bash
npm install       # once: pdf.js and the Anthropic SDK
npm test          # parsers + a full end-to-end run against a throwaway server and data folder
node server/index.js --port 4790 --data /tmp/some-folder   # a second, separate instance
```

- `server/` — `index.js` (HTTP API and static files), `db.js` (schema and migrations:
  never edit a shipped migration, append a new one), `import.js`, `categorize.js`,
  `reports.js`, `backup.js`, `xlsx.js`, `parsers/`, and the assistant: `assistant.js`
  (conversation loop and routes), `assistant-tools.js`, `assistant-prompt.js`,
  `assistant-config.js`.
- `public/` — the interface (Preact + htm, no build step): `app.js`, `lib.js`,
  `pages-*.js`, `reports.js`, `assistant.js`, `styles.css`.
- The assistant, in short. A tool is one entry in `TOOLS` in `server/assistant-tools.js`:
  a description, a JSON schema, and a `run` that calls the app's own API routes through
  `c.api`, so validation, closed periods and the activity log apply to it like to a
  person. Give it a `confirm` function if the user must say yes first. Three things must
  hold or Claude rejects the conversation: the instructions (`SYSTEM`) and the tool list
  are identical on every request (no dates or names in them: those go in the
  `<app_context>` block of the user's message); the saved conversation is only ever
  appended to and replayed exactly, thinking blocks included; and every tool request gets
  exactly one result. When instructions or tools change, saved conversations notice (a
  fingerprint) and continue without their old thinking blocks.
- `tests/assistant.test.js` drives all of this against `tests/mock-anthropic.js`, a
  stand-in for the Claude API: no key, no internet. `CUADRA_AI_BASE_URL` points the app
  at it and `CUADRA_AI_KEY` supplies a key without the Settings page; the app ignores the
  `ANTHROPIC_*` variables other tools use, on purpose. The answer effort (`"effort":
  "low" | "medium" | "high"`, default medium) can be set by hand in `data/assistant.json`.
- Adding a bank: write a parser like `server/parsers/chase.js` that turns positioned
  text lines (`server/pdftext.js`) into transactions plus reconciliation checks, and
  register its detector in `parseFile` in `server/import.js`. Test it with made-up
  statements like the ones in `tests/parsers.test.js`; never commit real statements.
- When `cleanDescription` learns new formats, bump `CLEANER_VERSION` in
  `server/import.js` so existing books pick up the better payee names at next start.
- Customer-specific setup scripts (`scripts/setup-*.js`) and the built `.app` are
  git-ignored: they contain real names and absolute paths.

## Handoff notes

**2026-11-17, version 1.1.0** (built with Claude Code)

- Added the AI assistant: chat bubble and panel, 38 tools over the existing API,
  confirmation step, backup and one-click undo per turn, "AI" tag in Activity, saved
  conversations (schema 4), key and model management in Settings.
- Claude API choices: official SDK (`@anthropic-ai/sdk`), `claude-fable-5-2`, adaptive
  thinking shown as a status line, effort medium, prompt caching, streaming, and
  server-side fallback (`fallbacks: "default"`) so a request a safety filter declines is
  retried by Anthropic on another model. If Anthropic rejects a request outright, it is
  tried again in plainer forms (without the beta features, then without anything
  optional) before the user sees an error; a rate limit is answered with a smaller
  `max_tokens` (16000, then 8000, then 4000), since new accounts have small output
  allowances; outages are retried twice. The server log says when any of this happens.
- Verified: `npm test` (83 tests, 39 of them for the assistant, against the stand-in
  API); the chat, confirmations, undo, history, key add/replace/remove and the docked,
  floating and phone layouts exercised in a browser on made-up books; the upgrade to
  schema 4 rehearsed on a snapshot of the real books with identical report totals.
- An independent review of the assistant found nine defects. The serious ones: tool
  input could carry fields through an object's prototype that no check looked at, and an
  id spliced into a route address could then walk to another business; filters that
  narrowed nothing ("account 0", a blank search) selected every transaction; changes
  made before an unanswered question were not recorded for undo; a restart could make
  undo restore over someone's later work. All nine are fixed and pinned by tests in
  `tests/assistant.test.js` and `tests/assistant-restart.test.js`; the tests were
  checked to fail with the fixes removed.
- Verified against the real Claude API (2026-11-17, `claude-fable-5-2`), on made-up
  books in a separate copy of the app that used the key saved in the real one: the key
  check, a question answered from a report, a follow-up in Spanish in the same
  conversation (so the saved thinking blocks replayed cleanly), a change with a
  remembered payee, its undo, a deletion that asked first and was declined, and opening
  a page. The full request was accepted as sent: no plainer form, no smaller answer
  size, nothing in the server log. Six turns took 22,330 tokens of cache writes, 173,821
  of cache reads, 32 of other input and 2,365 of output, and 6 to 7 seconds each.
- Not verified: the assistant on the real books (only the owner has used it there);
  long working sessions such as clearing a whole review queue; accounts with low rate
  limits (that path is tested against the stand-in API only).

**2026-11-16, version 1.0.0** (built with Claude Code)

- Added since the first draft: schema migrations, automatic backups and restore,
  Overview, Review queue, splits, manual transactions, payees with rename/merge,
  closing the books, activity log, Excel workbook, Mac launcher, narrow-window layouts,
  in-app dialogs, keyboard navigation, 44 automated tests.
- Verified: `npm test`; 15 real Chase statements from two accounts reconcile with the
  reader (the second set was only parsed, never imported); upgrade of the existing books
  from the unversioned schema with identical report totals before and after; every page
  at 1440, 800 and 375 px; review, split, rename, manual add, close/reopen, backup,
  restore and drag-and-drop upload exercised in the browser on a copy of the books;
  printed P&L and Balance Sheet; the Excel file opens in Quick Look and passes zip and
  XML validation.
- An independent review of the server code found nine defects (generic PDF and CSV
  readers, opening balances with earlier activity, ways around a closed period, rules
  after a payee rename, backup rotation). All nine are fixed and pinned by tests in
  `tests/parsers.test.js` and `tests/books.test.js`.
- Not verified: PDFs from banks other than Chase and credit card statements (the
  generic reader is tested with made-up statements only, no real samples), the workbook
  inside Microsoft Excel itself, `scripts/autostart.sh` (written, not installed).
