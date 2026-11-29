import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

const MODEL = "gemini-3.5-flash-lite";
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// AI requests only. Calendar response parsing and calculations live in calendar.js.

export async function askAi(message) {
  return ai.interactions.create({
    model: MODEL,
    input: `Reply in plain text without Markdown formatting. ${message}`,
  });
}

export async function makeNoteWithAi(message) {
  return ai.interactions.create({
    model: MODEL,
    input: `Format as a Markdown note following the given requirements. ${message}`,
  });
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
  return ai.interactions.create({
    model: MODEL,
    input: `For given details, prepare a Google Calendar event using the JSON schema.
Use only the primary calendar. Do not return explanations or Markdown.
If the date, start time, or end/duration is missing or ambiguous, set requestBody to null and ask for those details in question. Do not invent them.
When sufficient, set question to an empty string. Use the correct UTC offset for the event's actual date, including daylight saving.
Timezone: ${context.timeZone}. Today's local date: ${context.localDate}. Current time: ${context.now}.
User's instructions: ${message}`,
    response_format: jsonResponseFormat({
      calendarId: { type: "string", enum: ["primary"] },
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
    }, ["calendarId", "requestBody", "question"]),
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

  return ai.interactions.create({
    model: MODEL,
    input: `Update the selected Google Calendar event field using the JSON schema.
Only change the selected field: ${field}. Do not return explanations, IDs, or unrelated fields.
For time changes preserve the current duration unless a new duration is requested.
All-day events may use start.date/end.date; the end date is exclusive.
If instructions are ambiguous, set the selected fields to null and ask a short question. Otherwise set question to an empty string.
Timezone: ${context.timeZone}. Today's local date: ${context.localDate}. Current time: ${context.now}.
Current event: ${JSON.stringify({ summary: event.summary, description: event.description, location: event.location, start: event.start, end: event.end })}
User's instructions: ${message}`,
    response_format: jsonResponseFormat({ ...fields, question: questionSchema }, [...Object.keys(fields), "question"]),
  });
}
