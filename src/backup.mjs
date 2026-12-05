import { closeSync, openSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const [source, destination] = process.argv.slice(2);
if (!source || !destination) {
  console.error("Укажите файл базы и новый путь для копии.");
  process.exit(2);
}
const target = resolve(destination);
const database = new DatabaseSync(resolve(source), { readOnly: true });
try {
  const lock = openSync(target, "wx", 0o600);
  closeSync(lock);
  try {
    await backup(database, target);
  } catch (error) {
    unlinkSync(target);
    throw error;
  }
  console.log("Копия SQLite сохранена.");
} finally {
  database.close();
}
