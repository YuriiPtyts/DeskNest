import "dotenv/config";
import { randomBytes } from "node:crypto";
import db from "./database.js";
import * as gemini from "./gemini.js";

// 1. Storage and configuration: amounts are integer minor units, never floats.

const TIME_ZONE = process.env.EXPENSE_TIME_ZONE || process.env.CALENDAR_TIME_ZONE || "Europe/Warsaw";
const DEFAULT_CURRENCY = (process.env.EXPENSE_CURRENCY || "PLN").toUpperCase();
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const sessions = new Map();
const LIFETIME = 30 * 60 * 1000;
const PAGE_SIZE = 8;

db.exec(`
  CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    expense_date TEXT NOT NULL,
    amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
    currency TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    source_index INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, chat_id, source_message_id, source_index)
  );
  CREATE INDEX IF NOT EXISTS expenses_owner_date ON expenses(user_id, chat_id, expense_date);
`);

function expenseError(message) {
  return Object.assign(new Error(message), { code: "EXPENSE_INPUT_ERROR" });
}

function currencyDigits(currency) {
  if (!CURRENCIES.has(currency)) throw expenseError("Use a supported three-letter currency, such as PLN, EUR, or USD.");
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
}

currencyDigits(DEFAULT_CURRENCY);

function amountToMinor(amount, currency) {
  if (typeof amount !== "string" || !/^\d+(?:\.\d+)?$/.test(amount)) {
    throw expenseError("The amount must be a positive decimal number without thousands separators.");
  }
  const digits = currencyDigits(currency);
  const [whole, fraction = ""] = amount.split(".");
  const decimals = fraction.replace(/0+$/, "");
  if (decimals.length > digits || whole.length > 16) throw expenseError(`The amount has too many digits for ${currency}.`);
  const minor = BigInt(whole) * 10n ** BigInt(digits) + BigInt(decimals.padEnd(digits, "0") || "0");
  if (minor <= 0n || minor > BigInt(Number.MAX_SAFE_INTEGER)) throw expenseError("Use a positive expense amount within the supported range.");
  return Number(minor);
}

function decimalAmount(minor, currency) {
  const digits = currencyDigits(currency);
  const value = BigInt(minor);
  const factor = 10n ** BigInt(digits);
  return `${value / factor}${digits ? "." + (value % factor).toString().padStart(digits, "0") : ""}`;
}

function formatMoney(minor, currency) {
  const [whole, fraction] = decimalAmount(minor, currency).split(".");
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).formatToParts(BigInt(whole))
    .map((part) => part.type === "fraction" ? fraction : part.value).join("");
}

function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + "T00:00:00Z")) ||
      new Date(value + "T00:00:00Z").toISOString().slice(0, 10) !== value) {
    throw expenseError("Use a valid date in YYYY-MM-DD format.");
  }
  return value;
}

function localExpenseDate(now = Date.now()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(now)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function shiftedDate(day, days) {
  const date = new Date(validDate(day) + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function parseExpenseRange(input = "today", now = Date.now()) {
  const text = input.trim().toLowerCase().replace(/\s+/g, " ") || "today";
  const today = localExpenseDate(now);
  let start, end;
  if (text === "today" || text === "yesterday") start = end = shiftedDate(today, text === "today" ? 0 : -1);
  else if (["week", "this week", "last week"].includes(text)) {
    const weekday = new Date(today + "T00:00:00Z").getUTCDay();
    start = shiftedDate(today, -((weekday + 6) % 7) - (text === "last week" ? 7 : 0));
    end = shiftedDate(start, 6);
  } else if (["month", "this month", "last month"].includes(text) || /^\d{4}-\d{2}$/.test(text)) {
    const date = new Date((/^\d{4}-\d{2}$/.test(text) ? validDate(text + "-01") : today.slice(0, 7) + "-01") + "T00:00:00Z");
    if (text === "last month") date.setUTCMonth(date.getUTCMonth() - 1);
    start = date.toISOString().slice(0, 10);
    date.setUTCMonth(date.getUTCMonth() + 1);
    end = shiftedDate(date.toISOString().slice(0, 10), -1);
  } else if (text === "year" || /^\d{4}$/.test(text)) {
    const year = text === "year" ? today.slice(0, 4) : text;
    start = validDate(year + "-01-01"); end = validDate(year + "-12-31");
  } else {
    const dates = text.split(/\s*\.\.\s*|\s+to\s+|\s+/);
    if (dates.length > 2) throw expenseError("Use today, week, month, YYYY-MM-DD, or two dates: YYYY-MM-DD YYYY-MM-DD.");
    start = validDate(dates[0]); end = validDate(dates[1] || dates[0]);
  }
  if (end < start) throw expenseError("The end date must be on or after the start date.");
  return { start, end };
}

function expenseContext() {
  return { localDate: localExpenseDate(), timeZone: TIME_ZONE, defaultCurrency: DEFAULT_CURRENCY };
}

function parseExpenseJson(response) {
  let data;
  try {
    data = JSON.parse(response.output_text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
  } catch { throw expenseError("I couldn't read the expense details. Send the full details again or a clearer photo."); }
  if (!data || Array.isArray(data) || typeof data !== "object") throw expenseError("The AI returned invalid expense details. Please try again.");
  if (typeof data.question === "string" && data.question.trim()) throw expenseError(data.question.slice(0, 400) + " Send the complete details again.");
  return data;
}

function validatedExpense(data) {
  if (!data || typeof data.currency !== "string" || typeof data.description !== "string" ||
      !data.description.trim() || data.description.length > 200 || typeof data.category !== "string" ||
      !data.category.trim() || data.category.length > 80) throw expenseError("The expense needs an amount, currency, date, and description.");
  const currency = data.currency.toUpperCase();
  return { expense_date: validDate(data.date), amount_minor: amountToMinor(data.amount, currency), currency,
    description: data.description.trim(), category: data.category.trim() };
}

function ownerValues(owner) {
  if (owner?.userId === undefined || owner?.chatId === undefined) throw expenseError("This expense needs a user and chat.");
  return [String(owner.userId), String(owner.chatId)];
}

function expenseLine(row) {
  return `#${row.id} · ${row.expense_date} · ${formatMoney(row.amount_minor, row.currency)} · ${row.description} [${row.category}]`;
}

export async function addExpenses(input, owner, isCurrent = () => true) {
  const [user, chat] = ownerValues(owner);
  if (!Number.isSafeInteger(input.messageId) || input.messageId <= 0) throw expenseError("The source message has no valid ID. Please resend it.");
  if (input.mediaGroupId !== undefined && (typeof input.mediaGroupId !== "string" || !/^[\w-]{1,100}$/.test(input.mediaGroupId))) {
    throw expenseError("The receipt album has no valid ID. Please resend it.");
  }
  const sourceId = input.mediaGroupId ? `album:${input.mediaGroupId}` : String(input.messageId);
  const existing = () => db.prepare("SELECT * FROM expenses WHERE user_id = ? AND chat_id = ? AND source_message_id = ? ORDER BY source_index")
    .all(user, chat, sourceId);
  let rows = existing();
  let duplicate = rows.length > 0;
  if (!duplicate) {
    const data = parseExpenseJson(await gemini.extractExpenses(input, expenseContext()));
    if (!isCurrent()) throw expenseError("Expense input was cancelled. No expenses were saved.");
    if (!Array.isArray(data.expenses) || !data.expenses.length || data.expenses.length > 50) throw expenseError("Send between 1 and 50 expenses with their amounts.");
    const entries = data.expenses.map(validatedExpense);
    rows = db.transaction(() => {
      const saved = existing();
      if (saved.length) { duplicate = true; return saved; }
      const insert = db.prepare(`INSERT INTO expenses
        (user_id, chat_id, expense_date, amount_minor, currency, description, category, source_type, source_message_id, source_index)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const [index, entry] of entries.entries()) insert.run(user, chat, entry.expense_date, entry.amount_minor,
        entry.currency, entry.description, entry.category, input.sourceType || "text", sourceId, index);
      return existing();
    })();
  }
  return { messages: [{ text: `${duplicate ? "Already saved" : "Saved"} ${rows.length} expense(s):\n${rows.map(expenseLine).join("\n")}` }] };
}

export function listExpenses(input, owner, page = 0) {
  const range = parseExpenseRange(input);
  const args = [...ownerValues(owner), range.start, range.end];
  const where = "user_id = ? AND chat_id = ? AND expense_date BETWEEN ? AND ?";
  const count = db.prepare(`SELECT count(*) AS count FROM expenses WHERE ${where}`).get(...args).count;
  const currentPage = Math.max(0, Math.min(Number.isSafeInteger(page) ? page : 0, Math.ceil(count / PAGE_SIZE) - 1));
  const items = db.prepare(`SELECT * FROM expenses WHERE ${where} ORDER BY expense_date DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, currentPage * PAGE_SIZE);
  const totals = db.prepare(`SELECT currency, SUM(amount_minor) AS amount_minor FROM expenses WHERE ${where} GROUP BY currency ORDER BY currency`)
    .safeIntegers().all(...args);
  return { range, count, items, totals, page: currentPage };
}

function findExpense(id, owner) {
  return db.prepare("SELECT * FROM expenses WHERE id = ? AND user_id = ? AND chat_id = ?").get(id, ...ownerValues(owner));
}

export function deleteExpense(id, owner, version) {
  const result = db.prepare("DELETE FROM expenses WHERE id = ? AND user_id = ? AND chat_id = ? AND version = ?")
    .run(id, ...ownerValues(owner), version);
  if (!result.changes) throw expenseError("That expense was changed or removed. Reopen /delete_expenses.");
}

export async function changeExpense(id, input, owner, version, isCurrent = () => true) {
  const current = findExpense(id, owner);
  if (!current || current.version !== version) throw expenseError("That expense was changed or removed. Reopen /change_expenses.");
  const patch = parseExpenseJson(await gemini.extractExpenseChanges(input, {
    date: current.expense_date, amount: decimalAmount(current.amount_minor, current.currency), currency: current.currency,
    description: current.description, category: current.category,
  }, expenseContext()));
  if (!isCurrent()) throw expenseError("Expense editing was cancelled. No changes were saved.");
  const merged = { date: current.expense_date, amount: decimalAmount(current.amount_minor, current.currency),
    currency: current.currency, description: current.description, category: current.category };
  let changed = false;
  for (const key of Object.keys(merged)) if (patch[key] !== undefined && patch[key] !== null) {
    merged[key] = patch[key]; changed = true;
  }
  if (!changed) throw expenseError("Describe what to change: amount, currency, date, description, or category.");
  const entry = validatedExpense(merged);
  const result = db.prepare(`UPDATE expenses SET expense_date = ?, amount_minor = ?, currency = ?, description = ?, category = ?,
    version = version + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND chat_id = ? AND version = ?`)
    .run(entry.expense_date, entry.amount_minor, entry.currency, entry.description, entry.category, id, ...ownerValues(owner), version);
  if (!result.changes) throw expenseError("That expense changed while processing. Reopen /change_expenses.");
  return { messages: [{ text: "Updated expense:\n" + expenseLine(findExpense(id, owner)) }] };
}

// 2. Guided input and owner-scoped selection menus.

function sessionKey(owner) { return ownerValues(owner).join(":"); }

function storeSession(owner, state) {
  for (const [key, value] of sessions) if (value.expiresAt <= Date.now()) sessions.delete(key);
  if (sessions.size >= 100 && !sessions.has(sessionKey(owner))) sessions.delete(sessions.keys().next().value);
  const session = { ...state, token: randomBytes(6).toString("hex"), expiresAt: Date.now() + LIFETIME, busy: false };
  sessions.set(sessionKey(owner), session);
  return session;
}

export function cancelExpenseInput(owner, token) {
  const state = sessions.get(sessionKey(owner));
  if (!state || (token && state.token !== token)) return false;
  sessions.delete(sessionKey(owner));
  return true;
}

export function pendingExpenseInput(owner) {
  const state = sessions.get(sessionKey(owner));
  return state && state.expiresAt > Date.now() && state.kind !== "list" ? state.token : null;
}

export function pendingExpenseCreation(owner) {
  const state = sessions.get(sessionKey(owner));
  return state?.kind === "add" && state.expiresAt > Date.now() ? state.token : null;
}

function backButton(state) {
  return [{ text: "‹ Back", callback_data: `expenses:${state.token}:back` }];
}

export function beginExpenseCreation(owner) {
  const state = storeSession(owner, { kind: "add" });
  return { messages: [{ text: `Send expense details as text, a voice message, a receipt photo, or an album of up to 10 receipt photos.\nExample: Coffee 12.50 ${DEFAULT_CURRENCY} today. You can include several expenses.`,
    reply_markup: { inline_keyboard: [backButton(state)] } }] };
}

function renderExpenseList(owner, state, page = 0) {
  const result = listExpenses(state.range, owner, page);
  state.page = result.page;
  const total = result.totals.map((row) => formatMoney(row.amount_minor, row.currency)).join("; ");
  const lines = [`Expenses ${result.range.start} → ${result.range.end}`, result.count ? `${result.count} expense(s) · Total: ${total}` : "No expenses in this period.",
    ...result.items.map(expenseLine)];
  const buttons = state.action === "view" ? [] : result.items.map((row) => [{
    text: `${state.action === "delete" ? "Delete" : "Change"} #${row.id} · ${Array.from(row.description).slice(0, 30).join("")}`,
    callback_data: `expenses:${state.token}:pick:${row.id}:${row.version}`,
  }]);
  const navigation = [];
  if (result.page > 0) navigation.push({ text: "‹ Previous", callback_data: `expenses:${state.token}:page:${result.page - 1}` });
  if ((result.page + 1) * PAGE_SIZE < result.count) navigation.push({ text: "Next ›", callback_data: `expenses:${state.token}:page:${result.page + 1}` });
  if (navigation.length) buttons.push(navigation);
  buttons.push(backButton(state));
  return { messages: [{ text: lines.join("\n"), reply_markup: { inline_keyboard: buttons } }] };
}

export function expensesCommand(action, input, owner) {
  if (!["view", "delete", "change"].includes(action)) throw expenseError("Unknown expense action.");
  if (input.trim()) {
    const range = parseExpenseRange(input);
    const state = storeSession(owner, { kind: "list", action, range: `${range.start} ${range.end}` });
    return renderExpenseList(owner, state);
  }
  const state = storeSession(owner, { kind: "range", action });
  return { messages: [{ text: "Which period? Send today, yesterday, week, month, YYYY-MM-DD, or two dates: YYYY-MM-DD YYYY-MM-DD. Weeks start Monday.",
    reply_markup: { inline_keyboard: [[...[["Today", "today"], ["Week", "week"], ["Month", "month"]]
      .map(([text, range]) => ({ text, callback_data: `expenses:${state.token}:range:${range}` }))], backButton(state)] } }] };
}

export async function handleExpenseInput(input, owner, token) {
  const state = sessions.get(sessionKey(owner));
  if (token && (!state || state.token !== token)) throw expenseError("That expense input was cancelled. Reopen the expense command.");
  if (!state || state.expiresAt <= Date.now()) { sessions.delete(sessionKey(owner)); return null; }
  if (state.kind === "list") return null;
  if (state.busy) return { messages: [{ text: "Still processing your previous expense message." }] };
  state.busy = true;
  try {
    let result;
    const activeToken = state.token;
    const isCurrent = () => sessions.get(sessionKey(owner)) === state && state.token === activeToken && state.expiresAt > Date.now();
    if (state.kind === "add") result = await addExpenses(input, owner, isCurrent);
    else if (state.kind === "edit") result = await changeExpense(state.id, input, owner, state.version, isCurrent);
    else {
    if (!input.text || input.attachment || input.attachments?.length) throw expenseError("Send the period as text, for example: 2026-12-01 2026-12-07.");
      return expensesCommand(state.action, input.text, owner);
    }
    if (sessions.get(sessionKey(owner)) === state) sessions.delete(sessionKey(owner));
    return result;
  } finally { state.busy = false; }
}

export async function handleExpenseCallback(data, owner) {
  const match = /^expenses:([a-f0-9]{12}):(back|range|page|pick)(?::([^:]+))?(?::(\d+))?$/.exec(data);
  const state = sessions.get(sessionKey(owner));
  if (!match || !state || state.token !== match[1] || state.expiresAt <= Date.now()) {
    return { messages: [{ text: "This expense menu expired. Reopen the expense command." }] };
  }
  if (state.busy && match[2] !== "back") return { messages: [{ text: "Still processing your previous expense action." }] };
  state.expiresAt = Date.now() + LIFETIME;
  const [, , action, value, versionText] = match;
  if (action === "back") {
    if (state.kind === "edit") {
      state.kind = "list";
      state.token = randomBytes(6).toString("hex");
      return renderExpenseList(owner, state, state.page);
    }
    cancelExpenseInput(owner, state.token);
    return { messages: [{ text: "Expense action cancelled." }] };
  }
  if (action === "range" && state.kind === "range" && ["today", "week", "month"].includes(value)) return expensesCommand(state.action, value, owner);
  if (action === "page" && state.kind === "list" && /^\d+$/.test(value)) return renderExpenseList(owner, state, Number(value));
  if (action !== "pick" || state.kind !== "list" || !["delete", "change"].includes(state.action) || !/^\d+$/.test(value) || versionText === undefined) {
    throw expenseError("Reopen the expense command and choose an entry.");
  }
  const row = findExpense(Number(value), owner);
  const range = parseExpenseRange(state.range);
  if (!row || row.version !== Number(versionText) || row.expense_date < range.start || row.expense_date > range.end) throw expenseError("That expense changed or was removed. Reopen the list.");
  if (state.action === "delete") {
    deleteExpense(row.id, owner, row.version);
    const result = renderExpenseList(owner, state, state.page);
    result.messages.unshift({ text: "Deleted expense:\n" + expenseLine(row) });
    return result;
  }
  state.kind = "edit"; state.id = row.id; state.version = row.version;
  state.token = randomBytes(6).toString("hex");
  return { messages: [{ text: expenseLine(row) + "\nSend the changes as text, voice, or a photo. Example: Change amount to 15.50 and date to yesterday.",
    reply_markup: { inline_keyboard: [backButton(state)] } }] };
}
