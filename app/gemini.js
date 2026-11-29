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
// console.log(await createNewCalendarEvent("i need to go meet my friend today at around 18:00 and ill go home at 22:00"));
// askAi("what is the grass");

// console.log(response.output_text);