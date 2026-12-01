// Load .env variables into process.env from the current working directory.
import "dotenv/config";

// Import Express for an HTTP server and Google's API client library.
import express from "express";
import * as calendar from "./calendar.js";
import * as bot from "./bot.js";
import * as audio from "./audio.js";

const app = express();
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";

app.get('/next', async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const data = await calendar.getCalendarData();
    res.json(data);
  } catch (error) {
    console.error("Calendar request failed:", error.message);
    res.status(502).json({ error: "Could not fetch calendar data" });
  }
});

// ESP8266 polls this cheap in-memory endpoint; no AI or database calls occur.
app.get("/audio-level", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(audio.getAudioLevel());
});

app.post("/audio-level", (req, res, next) => {
  if (!process.env.AUDIO_INGEST_TOKEN) {
    res.status(503).json({ error: "Audio ingestion is not configured" });
    return;
  }
  if (!audio.isAudioAuthorized(req.headers.authorization)) {
    res.status(401).json({ error: "Unauthorized audio source" });
    return;
  }
  next();
}, express.json({ limit: "2kb" }), (req, res) => {
  try {
    audio.recordAudioLevel(req.body);
    res.status(204).end();
  } catch (error) {
    res.status(error.status ?? 400).json({ error: error.message });
  }
});

app.use("/audio-level", (error, req, res, next) => {
  res.status(error.status ?? 400).json({ error: error.status === 413 ? "Audio payload too large" : "Invalid audio JSON" });
});

app.use((req, res) => {
  res.status(404).send("404 - Page not found");
});

const server = app.listen(PORT, HOST, () => {
  console.log(`Server: http://${HOST}:${PORT}`);
});


let stopping = false;

function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeIdleConnections();
  bot.stopBot();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

bot.runBot().catch((error) => {
  if (stopping) return;
  console.error("Bot startup failed:", error.message);
  process.exitCode = 1;
  shutdown();
});
