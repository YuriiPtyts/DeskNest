import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
});

export async function askAi(message){
  
  const response = await ai.interactions.create({
    model: "gemini-3.5-flash-lite",
    input: `Reply in plain text without Markdown formatting. ${message}`,
  });

  return response;
}

export async function makeNoteWithAi(message){
  
  const response = await ai.interactions.create({
    model: "gemini-3.5-flash-lite",
    input: `Format as a Markdown note following the given requirements. ${message}`,
  });

  return response;
}

export async function createNewCalendarEvent(message){
  const response = await ai.interactions.create({
    model: "gemini-3.5-flash-lite",
    input: `For given details make a calendar event data as respond with such a body
    {
      calendarId: "primary",
    
      requestBody: {
        summary: "",
        description: "",
        location: "",
    
        start: {
          dateTime: "2026-12-01T09:00:00+02:00",
          timeZone: "Europe/Warsaw",
        },
    
        end: {
          dateTime: "2026-12-01T10:00:00+02:00",
          timeZone: "Europe/Warsaw",
        },
      },
    }
    . Here is the details to it ${message}. If needed the date today is ${Date.now()}.
    `,
  });

  const text = response.output_text;
  
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  
  const event = JSON.parse(cleaned);
  
  // console.log(event.calendarId);          // "primary"
  // console.log(event.requestBody.summary); // "Meeting with friend"}
  return event; 
}

export async function createCalendarEventPatch(event, field, message) {
  const shape = field === "time"
    ? '{"start":{"dateTime":"RFC3339 with offset","timeZone":"Europe/Warsaw"},"end":{"dateTime":"RFC3339 with offset","timeZone":"Europe/Warsaw"}}'
    : JSON.stringify({ [field]: "new text" });
  const response = await ai.interactions.create({
    model: "gemini-3.5-flash-lite",
    input: `Update the selected Google Calendar event field. Return only valid JSON matching this shape: ${shape}.
Only change the selected field: ${field}. Do not include IDs or unrelated fields.
For time changes preserve the current duration unless a new duration is requested.
For all-day events you may return start.date and end.date as YYYY-MM-DD instead; the end date is exclusive.
Timezone: Europe/Warsaw. Current time: ${new Date().toISOString()}.
Current event: ${JSON.stringify({ summary: event.summary, description: event.description, location: event.location, start: event.start, end: event.end })}
User's instructions: ${message}`,
  });
  const text = response.output_text;
  if (typeof text !== "string") throw new Error("The AI returned no event update.");
  return JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, ""));
}
// console.log(await createNewCalendarEvent("i need to go meet my friend today at around 18:00 and ill go home at 22:00"));
// askAi("what is the grass");

// console.log(response.output_text);
