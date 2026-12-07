# Expense tracking

## Add expenses

Send `/add_expenses`, then send one of:

- Text: `Coffee 12.50 PLN today, bus ticket 4.40 PLN yesterday`.
- A Telegram voice message describing purchases and amounts.
- A receipt photo, optionally with a caption such as `This was yesterday`.
- An album of up to **10 receipt photos**, selected and sent together in Telegram.

Or add text directly: `/add_expenses Lunch 35 PLN today`.

For an album, send `/add_expenses` first, then select several photos and send
them together. Alternatively put `/add_expenses` and any instructions in an
album caption. Telegram delivers album photos as separate updates; the bot
collects them into one AI request and saves the resulting expenses in one
transaction. Image-file albums are also supported.

Different receipts become separate expenses. Photos showing the same receipt,
overlapping crops, or continuation pages should produce one expense for that
purchase, not repeated totals. If any receipt is unreadable, the bot asks for
the complete details instead of saving a partial album. Replayed updates for
an already-saved album do not add another batch.

The bot waits for a short quiet period (1.2 seconds, at most five seconds from
the first photo) before processing. If an extra photo arrives after processing
starts, it tells you to send that photo separately with `/add_expenses`; it
does not silently add an incomplete second batch. Separate albums are not
combined. Back or `/start` can cancel collection, and a replaced prompt cannot
receive a delayed album.

Gemini extracts the date, amount, currency, description, and category. A receipt
uses its paid total once, not the total plus all line items. Several purchases
in text or voice can create several rows. Missing or unreadable essential
details produce a question; resend the complete information or a clearer photo.
The prompt stays open until a successful save, Back, another workflow, or its
30-minute expiry. `/start` also cancels it.

Voice/photo attachments are downloaded from Telegram into memory and sent to
Gemini as audio/image content. They are not written to the project or database.
The attachment limit is 10 MB per image/voice message and **20 MB total per
album**. Text and captions accompany the media. Album collection is only for
adding expenses; editing an existing expense continues to accept a single image.

## Check spending

```text
/expenses today
/expenses yesterday
/expenses week
/expenses last week
/expenses month
/expenses last month
/expenses year
/expenses 2026-12
/expenses 2026
/expenses 2026-12-01
/expenses 2026-12-01 2026-12-15
```

`week` means Monday through Sunday. Ranges include both dates. `DATE..DATE`
and `DATE to DATE` also work. `/expenses` with no argument asks for a period
and provides quick buttons. Lists show eight entries per page with Previous/Next.
Totals cover the entire period, with **a separate total for each currency**.
`/check_expenses` is an alias.

## Delete or change

```text
/delete_expenses 2026-12-01
/change_expenses yesterday
```

Choose a row from the list. Delete removes that selected row. Change asks for
the new fields, for example `Set amount to 15.50 and date to yesterday`.
Changes can also be supplied as voice or a replacement receipt photo. Only
requested fields change: amount, currency, date, description, or category.
Back returns from editing to the list. Without a period, either command asks
for one. Singular aliases `/delete_expense` and `/change_expense` also work.

Menus belong to their user and chat. An old menu cannot modify an entry that
has since changed. Cancelling during AI processing prevents the pending write.

## Configuration

```dotenv
EXPENSE_CURRENCY=PLN
EXPENSE_TIME_ZONE=Europe/Warsaw
```

Choose your own three-letter ISO currency. Explicit user/receipt currencies
take precedence; the configured currency is the fallback. `EXPENSE_TIME_ZONE`
controls today/yesterday and reporting periods. If omitted, it follows
`CALENDAR_TIME_ZONE`, then defaults to Warsaw. Restart the service after changes.

## Storage and code

The `expenses` table lives alongside `notes` in `desknest.db`, relative to the
server's working directory. Entries are scoped to **both Telegram user and chat**.
Changing chats does not expose the entries recorded in another chat.

Amounts use `amount_minor` integers and an ISO `currency`, respecting each
currency's decimal precision (for example PLN: 2, JPY: 0, KWD: 3). The table
also stores `expense_date`, `description`, `category`, source message metadata,
timestamps, and a version for stale-edit detection. It does not store raw media.
Batch inserts are transactional. Reprocessing the same source message or
album does not insert duplicate rows. Albums use `album:<media_group_id>` as
their stable source identity, scoped to the sending user and chat. Syncthing's
note-folder sync does not transfer this ledger.

- `app/bot.js`: shared `readMessageInput()` downloads supported Telegram attachments;
  `addExpensesFromMessage()` routes normalized input into the expense workflow.
- `app/gemini.js`: `extractExpenses()` and `extractExpenseChanges()` request
  structured multimodal JSON.
- `app/expense.js`: parsing, exact money validation, persistence, date ranges,
  totals, edit/delete operations, and owner-scoped menus.
- `app/database.js`: the shared SQLite connection used by notes and expenses.

`listExpenses(period, owner)` returns the range, page of entries, count, and
per-currency totals. `parseExpenseRange()` resolves supported periods without AI.
The bot handlers use `beginExpenseCreation()`, `expensesCommand()`,
`handleExpenseInput()`, and `handleExpenseCallback()`.
