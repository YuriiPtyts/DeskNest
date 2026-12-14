const REMINDER_MS = 60 * 60 * 1000;
const ERROR_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_QUEUED_ALERTS = 100;
const throttleNames = ["undervoltage", "CPU frequency limiting", "CPU throttling", "temperature limiting"];

function newState() {
  return { version: 1, started: false, bootId: null, seenThrottle: 0, restarts: 0,
    journalCursor: null, conditions: {}, queue: [], delivery: {}, sequence: 0,
    pendingErrors: 0, lastErrorAlertAt: null, dropped: 0 };
}

function validState(state) {
  const object = (value) => value && typeof value === "object" && !Array.isArray(value);
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  return object(state) && state.version === 1 && typeof state.started === "boolean" &&
    (state.bootId === null || typeof state.bootId === "string") && count(state.seenThrottle) &&
    count(state.restarts) && count(state.sequence) && count(state.pendingErrors) && count(state.dropped) &&
    (state.journalCursor === null || typeof state.journalCursor === "string") &&
    (state.lastErrorAlertAt === null || Number.isFinite(state.lastErrorAlertAt)) &&
    object(state.conditions) && Object.values(state.conditions).every((condition) => object(condition) &&
      typeof condition.active === "boolean" && count(condition.count) &&
      (condition.candidate === null || typeof condition.candidate === "boolean") && Number.isFinite(condition.lastNotifiedAt)) &&
    object(state.delivery) && Object.values(state.delivery).every((delivery) => object(delivery) &&
      count(delivery.attempts) && Number.isFinite(delivery.retryAt)) &&
    Array.isArray(state.queue) && state.queue.length <= MAX_QUEUED_ALERTS && state.queue.every((event) =>
      object(event) && typeof event.text === "string" && event.text.length <= 4000 &&
      Array.isArray(event.pending) && event.pending.every((id) => typeof id === "string" && /^[1-9]\d*$/.test(id)));
}

export function createPiHealthMonitor({ recipients, hostname, sample, notify, load, save, now = Date.now }) {
  const users = [...new Set(recipients.map(String))];
  if (!users.length || users.length > 100 || users.some((id) => !/^[1-9]\d*$/.test(id))) {
    throw new Error("Configure between 1 and 100 allowed Telegram users for Pi health alerts.");
  }
  const name = hostname.replace(/[\r\n\t]/g, " ").slice(0, 64);
  let state, inFlight;

  async function check() {
    if (!state) {
      const loaded = await load();
      if (loaded !== undefined && loaded !== null && !validState(loaded)) throw new Error("Invalid Pi health state; preserve it before reconfiguring monitoring.");
      state = loaded ?? newState();
    }
    const before = JSON.stringify(state);
    // Removing access also removes pending deliveries, including across restarts.
    for (const event of state.queue) event.pending = event.pending.filter((user) => users.includes(user));
    state.queue = state.queue.filter((event) => event.pending.length);
    for (const user of Object.keys(state.delivery)) if (!users.includes(user)) delete state.delivery[user];

    const snapshot = await sample({ journalCursor: state.journalCursor });
    const time = now(), changes = [];
    if (!state.started) { changes.push("Pi health monitoring started."); state.started = true; }
    if (snapshot.bootId && snapshot.bootId !== state.bootId) {
      if (state.bootId) changes.push("Pi restarted. A reboot was detected; its cause is not yet known.");
      state.bootId = snapshot.bootId;
      state.seenThrottle = 0;
      state.restarts = 0;
      state.conditions = {};
    }
    if (Number.isSafeInteger(snapshot.throttleFlags) && snapshot.throttleFlags >= 0) {
      const latched = (snapshot.throttleFlags >>> 16) & 15;
      const unseen = latched & ~state.seenThrottle & ~(snapshot.throttleFlags & 15);
      if (unseen) changes.push("Firmware recorded " + throttleNames.filter((_, bit) => unseen & (1 << bit)).join(", ") +
        " since boot. This may already have recovered between checks.");
      state.seenThrottle |= latched;
    }
    for (const [key, condition] of Object.entries(snapshot.checks)) {
      const previous = state.conditions[key] ?? { active: false, candidate: null, count: 0, lastNotifiedAt: 0 };
      state.conditions[key] = previous;
      if (condition.active === null) { previous.candidate = null; previous.count = 0; continue; }
      if (condition.active !== previous.active) {
        previous.count = previous.candidate === condition.active ? previous.count + 1 : 1;
        previous.candidate = condition.active;
        if (previous.count >= (condition.threshold ?? 1)) {
          previous.active = condition.active;
          previous.lastNotifiedAt = time;
          changes.push(condition.active ? condition.message : condition.recovery);
          previous.candidate = null; previous.count = 0;
        }
      } else {
        previous.candidate = null; previous.count = 0;
        if (previous.active && time - previous.lastNotifiedAt >= REMINDER_MS) {
          changes.push("Still active: " + condition.message);
          previous.lastNotifiedAt = time;
        }
      }
    }
    if (Number.isSafeInteger(snapshot.restarts) && snapshot.restarts >= 0) {
      if (snapshot.restarts > state.restarts) changes.push(`DeskNest automatically restarted ${snapshot.restarts - state.restarts} time(s). Check the service journal.`);
      state.restarts = snapshot.restarts;
    }
    if (Number.isSafeInteger(snapshot.errors) && snapshot.errors > 0) state.pendingErrors += snapshot.errors;
    if (state.pendingErrors && (state.lastErrorAlertAt === null || time - state.lastErrorAlertAt >= ERROR_COOLDOWN_MS)) {
      changes.push(`DeskNest logged ${state.pendingErrors} operational errors. Check journalctl -u desknest. Log contents are omitted for privacy.`);
      state.pendingErrors = 0;
      state.lastErrorAlertAt = time;
    }
    if (snapshot.journalCursor) state.journalCursor = snapshot.journalCursor;
    if (changes.length) {
      state.queue.push({ id: ++state.sequence,
        text: `DeskNest Pi health — ${name}\nObserved: ${new Date(time).toISOString()}\n\n${changes.map((change) => "• " + change).join("\n")}`.slice(0, 3700),
        pending: [...users] });
      while (state.queue.length > MAX_QUEUED_ALERTS) { state.queue.shift(); state.dropped++; }
      if (state.dropped) state.queue.at(-1).text += `\n${state.dropped} older queued notifications exceeded the offline queue limit; consult the journal for full history.`;
    }
    // Persist observations and recipients BEFORE network delivery. A crash after
    // Telegram accepts a message but before saving can still duplicate that message.
    if (JSON.stringify(state) !== before) await save(state);
    for (const user of users) {
      const delivery = state.delivery[user] ?? { attempts: 0, retryAt: 0 };
      if (delivery.retryAt > time) continue;
      const event = state.queue.find((item) => item.pending.includes(user));
      if (!event) continue;
      try {
        await notify(user, event.text);
        event.pending = event.pending.filter((recipient) => recipient !== user);
        state.delivery[user] = { attempts: 0, retryAt: 0 };
        state.queue = state.queue.filter((item) => item.pending.length);
      } catch (error) {
        const attempts = Math.min(delivery.attempts + 1, 16);
        const backoff = Math.min(15 * 60 * 1000, 30000 * 2 ** (attempts - 1));
        const requested = Number.isFinite(error.retryAfterMs) ? Math.min(60 * 60 * 1000, Math.max(0, error.retryAfterMs)) : 0;
        state.delivery[user] = { attempts, retryAt: time + Math.max(backoff, requested) };
      }
      await save(state);
    }
  }

  return { check() {
    inFlight ??= check().finally(() => { inFlight = undefined; });
    return inFlight;
  } };
}

export function createTelegramNotifier({ token, request = fetch, signal }) {
  if (typeof token !== "string" || !/^[\w:-]+$/.test(token)) throw new Error("Configure TELEGRAM_BOT_TOKEN for Pi health alerts.");
  return async (recipient, text) => {
    let response, body;
    try {
      response = await request(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: recipient, text }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      });
      body = await response.json();
    } catch {
      // Fetch errors can include the token-bearing URL. Never return them to logs.
      throw new Error("Telegram health alert delivery failed; it remains queued.");
    }
    if (!response.ok || body?.ok !== true) {
      const error = new Error(`Telegram health alert delivery failed (HTTP ${response.status}); it remains queued.`);
      if (response.status === 429 && Number.isFinite(body?.parameters?.retry_after)) error.retryAfterMs = body.parameters.retry_after * 1000;
      throw error;
    }
  };
}
