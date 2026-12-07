import Database from "better-sqlite3";

const db = new Database("desknest.db");
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");

export default db;
