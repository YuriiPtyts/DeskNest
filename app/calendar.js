import "dotenv/config";
import * as google from "googleapis/build/src/apis/calendar/index.js";
import * as gemini from "./gemini.js";

const auth = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,     // Identifies your app
  process.env.GOOGLE_CLIENT_SECRET, // Authenticates your app
);

// Supply your account's refresh token so the library can obtain access tokens.
auth.setCredentials({
  refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
});

// Create a Calendar API v3 client that uses the OAuth2 client for authentication.
const calendar = google.calendar({ version: "v3", auth });

export async function getCalendarData() {
  try {
    // Request the earliest event that has not ended, including one in progress.
    // Wait for the response and extract its data property.
    const { data } = await calendar.events.list({
      calendarId: "primary", // Use the signed-in account's primary calendar.
      timeMin: new Date().toISOString(), // Only include events ending after now.
      singleEvents: true, // Expand recurring events into individual occurrences.
      orderBy: "startTime", // Sort by start time, earliest first.
      maxResults: 1, // Return at most one event.
    });

    const dataparse = data.items[0];

    const formatTime = (timestamp) =>
      new Date(timestamp).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      });


    const now = Date.now();
    const start = new Date(dataparse.start.dateTime).getTime();
    const end = new Date(dataparse.end.dateTime).getTime();

    const shortdata = {
        "title": dataparse.summary,
        "startsAt": start,
        "endsAt": end,
        "timeLabel": `${formatTime(start)} - ${formatTime(end)}`,
        "current": now >= start && now < end
    };

    return shortdata;

  } catch (error) {
    // Print the error and mark the process as unsuccessful when it finishes.
    console.error("Calendar request failed:", error.message);
    process.exitCode = 1;
  }
}


//calendar.events.list()
// calendar.events.get()
// calendar.events.insert()
// calendar.events.patch()
// calendar.events.delete()
// 
// ask ai to add event for some topic it must check given time if its available
// then if available create event at this time. Otherwise respond with proposition
// of time gap that available
export async function addNewEvent(message) {
  try{
    const response = await gemini.createNewCalendarEvent(message);
    const startProposed = response.requestBody?.start?.dateTime;
    const endProposed = response.requestBody?.end?.dateTime;
    if (typeof startProposed !== "string" || typeof endProposed !== "string" ||
        !Number.isFinite(Date.parse(startProposed)) || !Number.isFinite(Date.parse(endProposed)) ||
        Date.parse(endProposed) <= Date.parse(startProposed)) {
      throw new Error("The generated event needs a valid start and a later end time.");
    }

    const date = startProposed.split("T")[0];
    const offset = startProposed.match(/(Z|[+-]\d{2}:\d{2})$/)?.[0];
    const endDate = endProposed.split("T")[0];
    const endOffset = endProposed.match(/(Z|[+-]\d{2}:\d{2})$/)?.[0];
    if (!offset || !endOffset) {
      throw new Error("The generated event times must include timezone offsets.");
    }
    
    const startOfDay = `${date}T00:00:00${offset}`;
    const endOfDay = `${endDate}T23:59:59.999${endOffset}`;
    
    const {free, busy} = await checkFreeBusyTime(startOfDay, endOfDay);
    
    if(!await checkGap(startProposed, endProposed, free)){
      const gaps = parseGaps(free);
      return gaps
        ? `That time is already booked. Choose another time from these gaps:\n${gaps}`
        : "That time is already booked. No free gaps were found for those dates.";
    }

    
    
    const { data: event } = await calendar.events.insert(response);
    
    return "Completed.";
  }catch(error){
    console.error("Calendar insert failed:", error.message);
    throw error;
  }
}

async function checkFreeBusyTime(timeMin, timeMax) {
  const { data } = await calendar.freebusy.query({
    requestBody: {
      timeMin,
      timeMax,
      timeZone: "Europe/Warsaw",
      items: [{ id: "primary" }],
    },
  });

  const result = data.calendars?.primary;

  if (result?.errors?.length || !Array.isArray(result?.busy)) {
    throw new Error("Could not read calendar availability.");
  }

  const busy = result.busy;
  const free = [];
  const rangeEnd = Date.parse(timeMax);
  let cursor = Date.parse(timeMin);

  const addGap = (start, end) => {
    free.push({
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      minutes: (end - start) / 60000,
    });
  };

  const sorted = [...busy].sort(
    (a, b) => Date.parse(a.start) - Date.parse(b.start),
  );

  for (const event of sorted) {
    const start = Math.min(Date.parse(event.start), rangeEnd);
    const end = Math.min(Date.parse(event.end), rangeEnd);

    if (start > cursor) addGap(cursor, start);

    // Overlapping events must not move the cursor backward.
    cursor = Math.max(cursor, end);
  }

  if (cursor < rangeEnd) addGap(cursor, rangeEnd);

  return { free, busy };
}

async function checkGap(eventStartDate, eventEndDate, free){
  // Date.parse() to turn a date string into a number of milliseconds, so we can compare times correctly
  const start = Date.parse(eventStartDate);
  const end = Date.parse(eventEndDate);
  
  const fits = end > start && free.some((gap) => {
    const gapStart = Date.parse(gap.start);
    const gapEnd = Date.parse(gap.end);
  
    return start >= gapStart && end <= gapEnd;
  });
  
  // console.log(fits); // true or false
  return fits;
}

function parseGaps(free){
  const dateFormat = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Warsaw",
  });
  
  const timeFormat = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Warsaw",
    hour: "2-digit",
    minute: "2-digit",
  });
  
  const text = free.map((gap) => {
    const start = new Date(gap.start);
    const end = new Date(gap.end);
  
    const date = dateFormat.format(start);
    const from = timeFormat.format(start);
    const to = timeFormat.format(end);
  
    return `${date} ${from} - ${to}`;
  }).join("\n");

  return text;
  }


// const { data } = await calendar.events.list({
//   calendarId: "primary", // Use the signed-in account's primary calendar.
//   timeMin: new Date().toISOString(), // Only include events ending after now.
//   singleEvents: true, // Expand recurring events into individual occurrences.
//   orderBy: "startTime", // Sort by start time, earliest first.
//   maxResults: 1, // Return at most one event.
// });
// console.log(data);

// const { free, busy } = await checkFreeBusyTime(
//   "2026-12-01T09:00:00+01:00",
//   "2026-12-01T18:00:00+01:00",
// );

// console.log(free, busy);
