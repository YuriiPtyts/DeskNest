// Load .env variables into process.env from the current working directory.
import "dotenv/config";

// Import Express for an HTTP server and Google's API client library.
import express from "express";
import * as calendar from "./calendar.js";
import * as bot from "./bot.js";

const app = express();
const PORT = process.env.PORT;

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

app.use((req, res) => {
  res.status(404).send("404 - Page not found");
});

app.listen(PORT, "192.168.1.20", () => {
  console.log(`Server: http://192.168.1.20:${PORT}`);
});


bot.runBot();
