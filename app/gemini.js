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

// askAi("what is the grass");

// console.log(response.output_text);