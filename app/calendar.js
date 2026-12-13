import "dotenv/config";
import * as google from "googleapis/build/src/apis/calendar/index.js";
import * as gemini from "./gemini.js";
import { randomBytes } from "node:crypto";

// 1. Configuration and Google client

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

const pendingEvents = new Map();
const eventManagers = new Map();
const EVENT_PROMPT_LIFETIME = 30 * 60 * 1000;
const MAX_EVENT_PROMPTS = 100;
const CALENDAR_TIME_ZONE = process.env.CALENDAR_TIME_ZONE ?? "Europe/Warsaw";
const EVENT_FIELDS = {
  summary: "Title",
  time: "Date and time",
  description: "Description",
  location: "Location",
};

// 2. Public calendar operations

export async function getCalendarData() {
  const { data } = await calendar.events.list({
    calendarId: "primary",
    timeMin: new Date().toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 1,
  });
  const event = data.items?.[0];
  if (!event) return null;

  const { start, end } = eventInterval(event);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error("The calendar event has invalid start/end dates.");
  }
  const now = Date.now();
  return {
    title: event.summary || "Untitled event",
    startsAt: start,
    endsAt: end,
    timeLabel: event.start.date ? "All day" : `${formatTime(start)} - ${formatTime(end)}`,
    current: now >= start && now < end,
  };
}

export async function addNewEvent(message) {
  const context = getCalendarContext();
  const response = await gemini.createNewCalendarEvent(message, context);
  const event = parseGeneratedEvent(response, context);
  const range = eventDayRange(event.requestBody);
  const { free } = await checkFreeBusyTime(range.timeMin, range.timeMax);

  if (!checkGap(event.requestBody.start.dateTime, event.requestBody.end.dateTime, free)) {
    const gaps = parseGaps(free);
    return gaps
      ? `That time is already booked. Choose another time from these gaps:\n${gaps}`
      : "That time is already booked. No free gaps were found for those dates.";
  }
  await calendar.events.insert(event);
  return "Completed.";
}

// 3. Guided creation state

function eventCreationKey(owner) {
  return `${owner.chatId}:${owner.userId}`;
}

export function beginEventCreation(owner) {
  const token = randomBytes(6).toString("hex");
  storeEventPrompt(owner, { kind: "create", token, expiresAt: Date.now() + EVENT_PROMPT_LIFETIME });
  return {
    messages: [{
      text: "What event would you like to add?\nInclude the date, start time, and duration. Send text, a screenshot/photo, or a voice message, or tap Back to cancel.",
      reply_markup: { inline_keyboard: [[{
        text: "‹ Back",
        callback_data: `calendar:create:back:${token}`,
      }]] },
    }],
  };
}

export function pendingEventCreation(owner) {
  const pending = pendingEvents.get(eventCreationKey(owner));
  return pending?.kind === "create" && pending.expiresAt > Date.now() ? pending.token : null;
}

export function consumeEventCreation(owner, token) {
  const key = eventCreationKey(owner);
  const pending = pendingEvents.get(key);
  if (pending?.kind !== "create") return false;
  if (token !== undefined && pending.token !== token) return false;
  pendingEvents.delete(key);
  return Boolean(pending && pending.expiresAt > Date.now());
}

export function cancelEventCreation(owner, token) {
  const key = eventCreationKey(owner);
  const pending = pendingEvents.get(key);
  if (!pending || (token !== undefined && pending.token !== token)) return false;
  pendingEvents.delete(key);
  if (pending.kind === "manage") eventManagers.delete(pending.token);
  return pending.expiresAt > Date.now();
}

export async function handleEventCallback(data, owner) {
  if (data.startsWith("calendar:manage:")) return handleEventManagerCallback(data, owner);
  const back = /^calendar:create:back:([a-f0-9]{12})$/.exec(data);
  if (!back || !cancelEventCreation(owner, back[1])) {
    return { messages: [{ text: "This event prompt is no longer active for you. Use /add_event to start again." }] };
  }
  return {
    messages: [],
    edit: {
      text: "Event creation cancelled.\n\n/create — create a note\n/read — read a note\n/delete — delete a note\n/add_event — add a calendar event\n/delete_event — delete an event\n/change_event — change an event\n/help — all commands\n\nOr send a message to chat with AI.",
      reply_markup: { inline_keyboard: [] },
    },
  };
}

function storeEventPrompt(owner, pending) {
  for (const [key, previous] of pendingEvents) {
    if (previous.expiresAt <= Date.now()) {
      pendingEvents.delete(key);
      if (previous.kind === "manage") eventManagers.delete(previous.token);
    }
  }
  cancelEventCreation(owner);
  if (pendingEvents.size >= MAX_EVENT_PROMPTS) {
    const oldestKey = pendingEvents.keys().next().value;
    const oldest = pendingEvents.get(oldestKey);
    if (oldest.kind === "manage") eventManagers.delete(oldest.token);
    pendingEvents.delete(oldestKey);
  }
  pendingEvents.set(eventCreationKey(owner), pending);
}

// 4. Calendar parsing, dates, validation, and calculations

function calendarDataError(message = "AI did not return valid calendar data. Please include the event title, date, start time, and duration.") {
  return Object.assign(new Error(message), { code: "INVALID_CALENDAR_JSON" });
}

function parseCalendarJson(response) {
  const text = typeof response === "string" ? response : response?.output_text;
  if (typeof text !== "string" || !text.trim()) throw calendarDataError();
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    throw calendarDataError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw calendarDataError();
  if (typeof parsed.question === "string" && parsed.question.trim()) {
    throw Object.assign(new Error(parsed.question.trim().slice(0, 400)), { code: "EVENT_DETAILS_REQUIRED" });
  }
  const { question, ...data } = parsed;
  return data;
}

function parseGeneratedEvent(response, context) {
  const data = parseCalendarJson(response);
  const body = data.requestBody;
  if (data.calendarId !== "primary" || !body || Array.isArray(body) ||
      typeof body.summary !== "string" || !body.summary.trim() ||
      typeof body.start?.dateTime !== "string" || typeof body.end?.dateTime !== "string") {
    throw calendarDataError();
  }
  if ((data.timing !== undefined && !["scheduled", "now_until", "now_for"].includes(data.timing)) ||
      (data.durationMinutes !== undefined && data.durationMinutes !== null &&
       (!Number.isFinite(data.durationMinutes) || data.durationMinutes <= 0)) ||
      (data.timing === "now_for" && !Number.isFinite(data.durationMinutes))) {
    throw calendarDataError("The generated event needs a valid start-time intent and positive duration.");
  }
  let times;
  try {
    let start = body.start;
    let end = body.end;
    if (data.timing === "now_until" || data.timing === "now_for") {
      // Resolve the instant ourselves; AI must not reinterpret UTC as local wall time.
      start = { dateTime: context.now, timeZone: context.timeZone };
      if (data.timing === "now_for") {
        end = { dateTime: new Date(Date.parse(context.now) + data.durationMinutes * 60000).toISOString(),
          timeZone: context.timeZone };
      }
    }
    times = validateEventPatch("time", { start, end }, {});
  } catch {
    throw calendarDataError("The generated event needs valid start/end times with timezone offsets.");
  }
  const requestBody = { summary: body.summary, ...times };
  for (const field of ["description", "location"]) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "string") throw calendarDataError();
      requestBody[field] = body[field];
    }
  }
  return { calendarId: "primary", requestBody };
}

function getCalendarContext() {
  const now = Date.now();
  const localNow = new Intl.DateTimeFormat("en-GB", {
    timeZone: CALENDAR_TIME_ZONE, dateStyle: "full", timeStyle: "long",
  }).format(new Date(now));
  return { timeZone: CALENDAR_TIME_ZONE, now: new Date(now).toISOString(), localNow,
    localDate: localCalendarDate(now) };
}

function formatTime(timestamp, timeZone = CALENDAR_TIME_ZONE) {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit", minute: "2-digit", timeZone,
  }).format(new Date(timestamp));
}

function localCalendarDate(timestamp) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: CALENDAR_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function parseCalendarDay(input) {
  let day = input.trim().toLowerCase();
  if (day === "today" || day === "tomorrow") {
    const current = new Date(`${localCalendarDate(Date.now())}T00:00:00Z`);
    if (day === "tomorrow") current.setUTCDate(current.getUTCDate() + 1);
    day = current.toISOString().slice(0, 10);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(`${day}T00:00:00Z`)) ||
      new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
    const error = new Error("Use YYYY-MM-DD, today, or tomorrow. Example: 2026-12-01");
    error.code = "INVALID_DAY";
    throw error;
  }
  return day;
}

function validateCalendarTimestamp(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(value)) {
    throw new Error("The new times must be RFC3339 timestamps with timezone offsets.");
  }
  // Date.parse alone silently rolls dates such as February 30 into March.
  parseCalendarDay(value.slice(0, 10));
}

// Resolve local midnight without assuming a fixed +01/+02 daylight-saving offset.
function zonedDayStart(day) {
  const target = Date.parse(`${day}T00:00:00Z`);
  let guess = target;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: CALENDAR_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 4; attempt++) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess))
      .filter(({ type }) => type !== "literal").map(({ type, value }) => [type, Number(value)]));
    const shown = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const next = guess + target - shown;
    if (next === guess) return new Date(guess).toISOString();
    guess = next;
  }
  throw new Error("Could not resolve the calendar day's timezone.");
}

function calendarDayRange(input) {
  const day = parseCalendarDay(input);
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return { day, timeMin: zonedDayStart(day), timeMax: zonedDayStart(next.toISOString().slice(0, 10)) };
}

function eventDayRange(event) {
  const interval = eventInterval(event);
  const firstDay = calendarDayRange(localCalendarDate(interval.start));
  const lastDay = calendarDayRange(localCalendarDate(interval.end - 1));
  return { timeMin: firstDay.timeMin, timeMax: lastDay.timeMax };
}

function calculateFreeGaps(busy, timeMin, timeMax) {
  const rangeStart = Date.parse(timeMin);
  const rangeEnd = Date.parse(timeMax);
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
    throw new Error("The availability range must end after it starts.");
  }
  const free = [];
  let cursor = rangeStart;
  const addGap = (start, end) => free.push({
    start: new Date(start).toISOString(), end: new Date(end).toISOString(), minutes: (end - start) / 60000,
  });
  const sorted = [...busy].sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  for (const event of sorted) {
    const start = Math.max(rangeStart, Math.min(Date.parse(event.start), rangeEnd));
    const end = Math.max(rangeStart, Math.min(Date.parse(event.end), rangeEnd));
    if (start > cursor) addGap(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < rangeEnd) addGap(cursor, rangeEnd);
  return free;
}

function checkGap(eventStartDate, eventEndDate, free) {
  const start = Date.parse(eventStartDate);
  const end = Date.parse(eventEndDate);
  return end > start && free.some((gap) => start >= Date.parse(gap.start) && end <= Date.parse(gap.end));
}

function parseGaps(free) {
  const dateFormat = new Intl.DateTimeFormat("en-GB", { timeZone: CALENDAR_TIME_ZONE });
  return free.map((gap) => {
    const startDay = dateFormat.format(new Date(gap.start));
    const endDay = dateFormat.format(new Date(gap.end));
    const from = formatTime(gap.start, CALENDAR_TIME_ZONE);
    const to = formatTime(gap.end, CALENDAR_TIME_ZONE);
    return `${startDay} ${from} - ${startDay === endDay ? "" : endDay + " "}${to}`;
  }).join("\n");
}

// 5. Google reads, deletes, and validated updates

async function checkFreeBusyTime(timeMin, timeMax) {
  const { data } = await calendar.freebusy.query({
    requestBody: { timeMin, timeMax, timeZone: CALENDAR_TIME_ZONE, items: [{ id: "primary" }] },
  });
  const result = data.calendars?.primary;
  if (result?.errors?.length || !Array.isArray(result?.busy)) throw new Error("Could not read calendar availability.");
  return { busy: result.busy, free: calculateFreeGaps(result.busy, timeMin, timeMax) };
}

async function fetchCalendarEvents(timeMin, timeMax) {
  const events = [];
  let pageToken;
  do {
    const { data } = await calendar.events.list({
      calendarId: "primary", timeMin, timeMax, timeZone: CALENDAR_TIME_ZONE,
      singleEvents: true, orderBy: "startTime", showDeleted: false, maxResults: 2500, pageToken,
    });
    events.push(...(data.items ?? []).filter((event) => event.status !== "cancelled"));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return events;
}

export async function listEventsForDay(input) {
  const range = calendarDayRange(input);
  return { ...range, events: await fetchCalendarEvents(range.timeMin, range.timeMax) };
}

export async function deleteCalendarEvent(eventId) {
  await calendar.events.delete({ calendarId: "primary", eventId });
}

function eventInterval(event) {
  if (event.start?.dateTime && event.end?.dateTime) {
    return { start: Date.parse(event.start.dateTime), end: Date.parse(event.end.dateTime) };
  }
  if (event.start?.date && event.end?.date) {
    return { start: Date.parse(zonedDayStart(parseCalendarDay(event.start.date))),
      end: Date.parse(zonedDayStart(parseCalendarDay(event.end.date))) };
  }
  throw new Error("The event is missing start or end dates.");
}

function validateEventPatch(field, proposal, current) {
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    throw new Error("The AI did not return a valid event update.");
  }
  if (field !== "time") {
    if (typeof proposal[field] !== "string" || (field === "summary" && !proposal[field].trim())) {
      throw new Error("The AI did not return a valid value for the selected field.");
    }
    // Only the selected field is sent to Google, even if AI includes extra keys.
    return { [field]: proposal[field] };
  }

  const start = proposal.start;
  const end = proposal.end;
  let patch;
  if (start?.dateTime && end?.dateTime && !start.date && !end.date) {
    validateCalendarTimestamp(start.dateTime);
    validateCalendarTimestamp(end.dateTime);
    const timeZone = start.timeZone ?? current.start?.timeZone ?? CALENDAR_TIME_ZONE;
    new Intl.DateTimeFormat("en-GB", { timeZone });
    patch = { start: { dateTime: start.dateTime, timeZone },
      end: { dateTime: end.dateTime, timeZone: end.timeZone ?? timeZone } };
    new Intl.DateTimeFormat("en-GB", { timeZone: patch.end.timeZone });
  } else if (start?.date && end?.date && !start.dateTime && !end.dateTime) {
    patch = { start: { date: parseCalendarDay(start.date) }, end: { date: parseCalendarDay(end.date) } };
  } else {
    throw new Error("Provide both new start and end times, or both all-day dates.");
  }
  const interval = eventInterval(patch);
  if (!Number.isFinite(interval.start) || !Number.isFinite(interval.end) || interval.end <= interval.start) {
    throw new Error("The event must end after it starts.");
  }
  return patch;
}

export async function changeCalendarEvent(eventId, field, description) {
  if (!Object.hasOwn(EVENT_FIELDS, field)) throw new Error("Unknown event field.");
  const { data: current } = await calendar.events.get({ calendarId: "primary", eventId });
  const response = await gemini.createCalendarEventPatch(current, field, description, getCalendarContext());
  const proposal = parseCalendarJson(response);
  const patch = validateEventPatch(field, proposal, current);
  if (field === "time") {
    const interval = eventInterval(patch);
    const others = await fetchCalendarEvents(new Date(interval.start).toISOString(), new Date(interval.end).toISOString());
    const conflict = others.some((event) => {
      if (event.id === eventId || event.transparency === "transparent") return false;
      const busy = eventInterval(event);
      return busy.start < interval.end && busy.end > interval.start;
    });
    if (conflict) {
      const error = new Error("That time overlaps another event. Send a different time, or tap Back.");
      error.code = "EVENT_CONFLICT";
      throw error;
    }
    // Google merges nested objects in PATCH; null clears the old date format.
    if (patch.start.dateTime) {
      patch.start.date = null;
      patch.end.date = null;
    } else {
      patch.start.dateTime = null;
      patch.end.dateTime = null;
      patch.start.timeZone = null;
      patch.end.timeZone = null;
    }
  }
  const { data: updated } = await calendar.events.patch({ calendarId: "primary", eventId, requestBody: patch },
    current.etag ? { headers: { "If-Match": current.etag } } : undefined);
  return { ...current, ...updated };
}

// 6. Event menu presentation

function shortEventTitle(event) {
  const characters = Array.from((event.summary || "Untitled event").replace(/\s+/g, " "));
  return characters.length > 38 ? characters.slice(0, 37).join("") + "…" : characters.join("");
}

function eventButtonLabel(event, index) {
  const time = (value) => formatTime(value, CALENDAR_TIME_ZONE);
  const day = (value) => new Intl.DateTimeFormat("en-GB", {
    timeZone: CALENDAR_TIME_ZONE, day: "2-digit", month: "2-digit",
  }).format(new Date(value));
  const overnight = event.start?.dateTime &&
    localCalendarDate(Date.parse(event.start.dateTime)) !== localCalendarDate(Date.parse(event.end.dateTime));
  const range = event.start?.date ? "All day" : overnight
    ? `${day(event.start.dateTime)} ${time(event.start.dateTime)}–${day(event.end.dateTime)} ${time(event.end.dateTime)}`
    : `${time(event.start.dateTime)}–${time(event.end.dateTime)}`;
  return `${range} · ${shortEventTitle(event)} · #${index + 1}`;
}

function managerButton(session, text, operation, value = "0") {
  return { text, callback_data: `calendar:manage:${session.token}:${session.version}:${operation}:${value}` };
}

function buildEventDayPrompt(session, error = "") {
  session.stage = "day";
  session.version++;
  return { text: `${error ? error + "\n\n" : ""}Which day's events would you like to ${session.action}?\nSend YYYY-MM-DD, today, or tomorrow.`,
    reply_markup: { inline_keyboard: [[managerButton(session, "‹ Back", "cancel")]] } };
}

function buildEventList(session) {
  session.stage = "list";
  session.version++;
  const entries = session.events.map((event, index) => ({ event, index })).filter(({ event }) => event);
  const pages = Math.max(1, Math.ceil(entries.length / 8));
  session.page = Math.max(0, Math.min(session.page, pages - 1));
  const visible = entries.slice(session.page * 8, session.page * 8 + 8);
  session.visible = new Set(visible.map(({ index }) => String(index)));
  const keyboard = visible.map(({ event, index }) => [managerButton(session, eventButtonLabel(event, index), "select", String(index))]);
  const navigation = [];
  if (session.page > 0) navigation.push(managerButton(session, "‹ Previous", "page", String(session.page - 1)));
  if (session.page + 1 < pages) navigation.push(managerButton(session, "Next ›", "page", String(session.page + 1)));
  if (navigation.length) keyboard.push(navigation);
  keyboard.push([managerButton(session, "‹ Back", "back")]);
  return { text: entries.length
    ? `Choose an event to ${session.action} on ${session.day}:\nPage ${session.page + 1}/${pages} · ${entries.length} events${session.action === "delete" ? "\nTap an event to delete it." : ""}`
    : `No events on ${session.day}. Tap Back to choose another day.`,
    reply_markup: { inline_keyboard: keyboard } };
}

function buildEventFields(session) {
  session.stage = "fields";
  session.version++;
  const event = session.events[session.selected];
  return { text: `What would you like to change in “${shortEventTitle(event)}”?`,
    reply_markup: { inline_keyboard: [
      ...Object.entries(EVENT_FIELDS).map(([field, label]) => [managerButton(session, label, "field", field)]),
      [managerButton(session, "‹ Back", "back")],
    ] } };
}

function buildEventChangePrompt(session, error = "") {
  session.stage = "input";
  session.version++;
  const event = session.events[session.selected];
  return { text: `${error ? error + "\n\n" : ""}Describe the new ${EVENT_FIELDS[session.field].toLowerCase()} for “${shortEventTitle(event)}”.\nAI will format your instructions as an event update.`,
    reply_markup: { inline_keyboard: [[managerButton(session, "‹ Back", "back")]] } };
}

// 7. Command input and event menu transitions

async function openEventManager(action, input, owner) {
  const session = { kind: "manage", token: randomBytes(6).toString("hex"), action, owner,
    page: 0, version: 0, events: [], stage: "day", busy: false,
    expiresAt: Date.now() + EVENT_PROMPT_LIFETIME };
  storeEventPrompt(owner, session);
  eventManagers.set(session.token, session);
  if (!input.trim()) return { messages: [buildEventDayPrompt(session)] };
  try {
    const result = await listEventsForDay(input);
    Object.assign(session, { day: result.day, timeMin: result.timeMin, timeMax: result.timeMax, events: result.events });
    return { messages: [buildEventList(session)] };
  } catch (error) {
    if (error.code === "INVALID_DAY") return { messages: [buildEventDayPrompt(session, error.message)] };
    cancelEventCreation(owner, session.token);
    throw error;
  }
}

export async function deleteEventCommand(input, owner) {
  return openEventManager("delete", input, owner);
}

export async function changeEventCommand(input, owner) {
  return openEventManager("change", input, owner);
}

export async function handleCalendarInput(input, owner) {
  const session = pendingEvents.get(eventCreationKey(owner));
  if (session?.kind !== "manage" || !["day", "input"].includes(session.stage)) return null;
  if (session.expiresAt <= Date.now()) {
    cancelEventCreation(owner, session.token);
    return { messages: [{ text: "This calendar prompt expired. Open /delete_event or /change_event again." }] };
  }
  if (session.busy) return { messages: [{ text: "Please wait for the current calendar action." }] };
  session.busy = true;
  session.expiresAt = Date.now() + EVENT_PROMPT_LIFETIME;
  try {
    if (session.stage === "day") {
      try {
        const result = await listEventsForDay(input);
        Object.assign(session, { day: result.day, timeMin: result.timeMin, timeMax: result.timeMax, events: result.events, page: 0 });
        return { messages: [buildEventList(session)] };
      } catch (error) {
        if (error.code === "INVALID_DAY") return { messages: [buildEventDayPrompt(session, error.message)] };
        throw error;
      }
    }
    const selected = session.events[session.selected];
    try {
      const updated = await changeCalendarEvent(selected.id, session.field, input);
      const interval = eventInterval(updated);
      if (interval.end > Date.parse(session.timeMin) && interval.start < Date.parse(session.timeMax)) {
        session.events[session.selected] = updated;
        return { messages: [{ text: `Updated ${EVENT_FIELDS[session.field].toLowerCase()}: ${updated.summary || "Untitled event"}` }, buildEventFields(session)] };
      }
      session.events[session.selected] = null;
      return { messages: [{ text: "Event updated and moved outside the selected day." }, buildEventList(session)] };
    } catch (error) {
      if ([404, 410].includes(Number(error.code ?? error.status))) {
        session.events[session.selected] = null;
        return { messages: [{ text: "That event no longer exists." }, buildEventList(session)] };
      }
      const message = ["EVENT_CONFLICT", "EVENT_DETAILS_REQUIRED", "INVALID_CALENDAR_JSON", "AI_TEMPORARILY_UNAVAILABLE"].includes(error.code) ? error.message
        : Number(error.code ?? error.status) === 412
          ? "The event changed while editing. Tap Back and select it again."
          : "Could not apply that change. Send clearer instructions, or tap Back.";
      return { messages: [buildEventChangePrompt(session, message)] };
    }
  } finally {
    session.busy = false;
  }
}

async function handleEventManagerCallback(data, owner) {
  const match = /^calendar:manage:([a-f0-9]{12}):(\d+):(select|page|field|back|cancel):([\w-]+)$/.exec(data);
  const session = match ? eventManagers.get(match[1]) : undefined;
  if (!session || session.expiresAt <= Date.now()) {
    if (session) cancelEventCreation(session.owner, session.token);
    return { messages: [{ text: "This event menu expired. Open /delete_event or /change_event again." }] };
  }
  if (eventCreationKey(session.owner) !== eventCreationKey(owner) ||
      pendingEvents.get(eventCreationKey(owner)) !== session) {
    return { messages: [{ text: "Open your own current event menu with /delete_event or /change_event." }] };
  }
  if (Number(match[2]) !== session.version) return { messages: [{ text: "This menu changed. Please use its latest buttons." }] };
  if (session.busy) return { messages: [{ text: "Please wait for the current calendar action." }] };
  session.busy = true;
  session.expiresAt = Date.now() + EVENT_PROMPT_LIFETIME;
  const [, , , operation, value] = match;
  try {
    if (operation === "cancel") {
      cancelEventCreation(owner, session.token);
      return { messages: [], edit: { text: "Calendar action cancelled.\n/add_event — add an event\n/delete_event — delete an event\n/change_event — change an event\n/help — all commands", reply_markup: { inline_keyboard: [] } } };
    }
    if (operation === "back") {
      const edit = session.stage === "input" ? buildEventFields(session)
        : session.stage === "fields" ? buildEventList(session)
          : buildEventDayPrompt(session);
      return { messages: [], edit };
    }
    if (operation === "page" && session.stage === "list") {
      const page = Number(value);
      if (!Number.isSafeInteger(page) || page < 0) return { messages: [{ text: "Please choose a valid event page." }] };
      session.page = page;
      return { messages: [], edit: buildEventList(session) };
    }
    if (operation === "field" && session.stage === "fields" && Object.hasOwn(EVENT_FIELDS, value)) {
      session.field = value;
      return { messages: [], edit: buildEventChangePrompt(session) };
    }
    if (operation !== "select" || session.stage !== "list" || !session.visible.has(value)) {
      return { messages: [{ text: "Please select an event using the current menu." }] };
    }
    const index = Number(value);
    const selected = session.events[index];
    try {
      if (session.action === "delete") {
        await deleteCalendarEvent(selected.id);
        session.events[index] = null;
        return { messages: [{ text: `Deleted event: ${selected.summary || "Untitled event"}` }], edit: buildEventList(session) };
      }
      const { data: current } = await calendar.events.get({ calendarId: "primary", eventId: selected.id });
      session.events[index] = current;
      session.selected = index;
      return { messages: [], edit: buildEventFields(session) };
    } catch (error) {
      if (![404, 410].includes(Number(error.code ?? error.status))) throw error;
      session.events[index] = null;
      return { messages: [{ text: "That event no longer exists." }], edit: buildEventList(session) };
    }
  } finally {
    session.busy = false;
  }
}
