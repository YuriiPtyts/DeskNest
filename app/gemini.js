import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

const MODEL = "gemini-3.5-flash-lite";
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

async function createInteraction(request) {
  try {
    return await ai.interactions.create(request);
  } catch (error) {
    if ([429, 503].includes(Number(error.status))) {
      throw Object.assign(new Error("The AI service is busy or rate-limited. Wait a moment, then try again. For notes, events, or expenses, reopen the command and resend the details."), {
        code: "AI_TEMPORARILY_UNAVAILABLE", cause: error,
      });
    }
    throw error;
  }
}

// AI requests only. Calendar response parsing and calculations live in calendar.js.

export async function askAi(message) {
  return createInteraction({
    model: MODEL,
    input: `Reply in plain text without Markdown formatting. ${message}`,
  });
}

export async function makeNoteWithAi(message) {
  return createInteraction({
    model: MODEL,
    input: messageContent("Format as a Markdown note following the given requirements. Use the user's text, spoken instructions, and readable screenshot/photo content. Do not invent unreadable details.", message),
  });
}

function messageContent(prompt, input) {
  if (typeof input === "string") return `${prompt} ${input}`;
  const text = `${prompt}\nUser's instructions/caption: ${input.text || "(none)"}`;
  if (!input.attachment) return text;
  return [{ type: "user_input", content: [{ type: "text", text }, {
    type: input.attachment.type, data: input.attachment.data, mime_type: input.attachment.mimeType,
  }] }];
}

function jsonResponseFormat(properties, required) {
  return {
    type: "text",
    mime_type: "application/json",
    schema: { type: "object", properties, required },
  };
}

function timedBoundarySchema(timeZone) {
  return {
    type: "object",
    properties: {
      dateTime: { type: "string", description: "RFC3339 timestamp including its UTC offset." },
      timeZone: { type: "string", enum: [timeZone] },
    },
    required: ["dateTime", "timeZone"],
  };
}

const questionSchema = {
  type: "string",
  description: "An empty string when details are sufficient; otherwise a short question asking for missing details.",
  maxLength: 400,
};

export async function createNewCalendarEvent(message, context) {
  const boundary = timedBoundarySchema(context.timeZone);
  return createInteraction({
    model: MODEL,
    input: messageContent(`For given details, prepare a Google Calendar event using the JSON schema.
Read the supplied screenshot/photo or listen to the voice message when present. Combine its details with the caption; do not invent unreadable or missing details.
Use only the primary calendar. Do not return explanations or Markdown.
"Now", "from now", and "starting now" provide BOTH the date and start time. Use the current instant below; they are not missing details.
Choose timing="now_until" for an immediate start with an explicit end clock time (for example "from now until 23:30"). Set durationMinutes=null and end.dateTime to that deadline.
Choose timing="now_for" for an immediate start with an explicit duration (for example "starting now for 30 minutes"). Set durationMinutes to that positive duration in minutes.
Choose timing="scheduled" for all other starts, including "one hour from now" and explicit dates/clock times.
For complete instructions, requestBody MUST be a full object with a nonempty summary, start, and end, even for now_until/now_for. Set question="". Never return requestBody=null merely because the server resolves "now".
For immediate starts copy the current UTC instant exactly into start.dateTime. Still supply end.dateTime; the server computes the authoritative end from durationMinutes only for now_for and preserves the deadline for now_until.
Only if essential details are actually missing or ambiguous, set requestBody=null and ask for them in question. Do not invent missing details.
Use the correct UTC offset for absolute event times, including daylight saving. Never copy a UTC clock reading and attach a local offset to it.
Timezone: ${context.timeZone}. Today's local date: ${context.localDate}.
Current local time in ${context.timeZone}: ${context.localNow}.
Current UTC instant (the same moment, not a local clock reading): ${context.now}.
`, message),
    response_format: jsonResponseFormat({
      calendarId: { type: "string", enum: ["primary"] },
      timing: { type: "string", enum: ["scheduled", "now_until", "now_for"], description: "scheduled: other starts; now_until: start immediately until an explicit deadline; now_for: start immediately for an explicit duration." },
      durationMinutes: { type: ["number", "null"], description: "Explicitly requested positive duration in minutes; null for an absolute end time or missing duration." },
      requestBody: { anyOf: [{
        type: "object",
        properties: {
          summary: { type: "string", minLength: 1 },
          description: { type: "string" },
          location: { type: "string" },
          start: boundary,
          end: boundary,
        },
        required: ["summary", "start", "end"],
      }, { type: "null" }] },
      question: questionSchema,
    }, ["calendarId", "timing", "durationMinutes", "requestBody", "question"]),
  });
}

export async function createCalendarEventPatch(event, field, message, context) {
  const boundary = { anyOf: [
    timedBoundarySchema(context.timeZone),
    { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD date." } }, required: ["date"] },
    { type: "null" },
  ] };
  const fields = field === "time"
    ? { start: boundary, end: boundary }
    : { [field]: { type: ["string", "null"] } };

  return createInteraction({
    model: MODEL,
    input: `Update the selected Google Calendar event field using the JSON schema.
Only change the selected field: ${field}. Do not return explanations, IDs, or unrelated fields.
For time changes preserve the current duration unless a new duration is requested.
All-day events may use start.date/end.date; the end date is exclusive.
If instructions are ambiguous, set the selected fields to null and ask a short question. Otherwise set question to an empty string.
Timezone: ${context.timeZone}. Today's local date: ${context.localDate}.
Current local time in ${context.timeZone}: ${context.localNow}.
Current UTC instant (the same moment, not a local clock reading): ${context.now}.
Current event: ${JSON.stringify({ summary: event.summary, description: event.description, location: event.location, start: event.start, end: event.end })}
User's instructions: ${message}`,
    response_format: jsonResponseFormat({ ...fields, question: questionSchema }, [...Object.keys(fields), "question"]),
  });
}

// Expense extraction accepts the same validated schema for text, voice, and photos.
const expenseFields = {
  date: { type: "string", description: "Expense date as YYYY-MM-DD." },
  amount: { type: "string", description: "Positive decimal amount, using a dot, no currency symbol or thousands separators." },
  currency: { type: "string", description: "Three-letter ISO currency code, for example PLN, EUR, USD." },
  description: { type: "string", minLength: 1, maxLength: 200 },
  category: { type: "string", minLength: 1, maxLength: 80 },
};

function expenseContent(prompt, input) {
  const content = [{ type: "text", text: prompt + "\nUser's text/caption: " + (input.text || "(none)") }];
  for (const attachment of input.attachments || (input.attachment ? [input.attachment] : [])) {
    content.push({ type: attachment.type, data: attachment.data, mime_type: attachment.mimeType });
  }
  return [{ type: "user_input", content }];
}

export async function extractExpenses(input, context) {
  return createInteraction({
    model: MODEL,
    input: expenseContent(`Extract expenses from the supplied text, spoken audio, or receipt image. Return only the JSON schema.
Today's local date: ${context.localDate}. Timezone: ${context.timeZone}. Default currency: ${context.defaultCurrency}.
Use the user's explicit date/currency when supplied. Otherwise use a readable receipt's date/currency; if absent use today's date and the default currency.
For text or voice, separate distinct purchases into separate expenses. For each receipt use ONE expense with its final paid total and merchant/purchase description; never double count items, subtotal, tax, tips, payment, and total.
An album may contain several receipts: extract each distinct receipt as a separate expense. If multiple photos show the same receipt, its continuation, or an overlapping crop, combine those details and record that purchase only once. Do not silently skip an unreadable receipt; ask a question instead of partially saving an album.
Use exact decimal strings for amounts. Do not invent amounts or unreadable details. Expenses must be positive; do not record income as spending.
Use a short sensible category, such as Food, Transport, Groceries, Shopping, Bills, Health, or Other.
If essential information is missing or unreadable, return expenses=[] and a short clarification question. Otherwise question="".`, input),
    response_format: jsonResponseFormat({
      expenses: { type: "array", items: { type: "object", properties: expenseFields, required: Object.keys(expenseFields) } },
      question: questionSchema,
    }, ["expenses", "question"]),
  });
}

export async function extractExpenseChanges(input, current, context) {
  const fields = Object.fromEntries(Object.entries(expenseFields).map(([key, schema]) => [key, { ...schema, type: ["string", "null"] }]));
  return createInteraction({
    model: MODEL,
    input: expenseContent(`Extract only the requested changes to one existing expense. Return the JSON schema, not explanations.
Today's local date: ${context.localDate}. Timezone: ${context.timeZone}.
Current expense: ${JSON.stringify(current)}.
Return null for every unchanged field. Do not change unrelated fields or invent amounts. Resolve relative dates using today's local date.
If the user provides a replacement receipt, use its paid total, not a sum of the total and its line items.
If the requested change is unclear, leave fields null and ask a short question. Otherwise question="".`, input),
    response_format: jsonResponseFormat({ ...fields, question: questionSchema }, [...Object.keys(fields), "question"]),
  });
}
