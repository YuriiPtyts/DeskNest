// Load .env variables into process.env from the current working directory.
import "dotenv/config";

// Import Express for an HTTP server and Google's API client library.
import express from "express";
import * as calendar from "./calendar.js";
import * as bot from "./bot.js";

const app = express();
const PORT = process.env.PORT;

const data = await calendar.getCalendarData();

app.get('/next', async (req, res) => {
  res.send(data);
});

app.use((req, res) => {
  res.status(404).send("404 - Page not found");
});

app.listen(PORT, "192.168.1.13", () => {
  console.log(`Server: http://192.168.1.13:${PORT}`);
});


bot.runBot();
// console.log(data);

