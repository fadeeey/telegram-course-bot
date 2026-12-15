import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseMedia } from "../src/release-media.mjs";
import { openNavigation, telegramDialog } from "../src/telegram.mjs";
import { readVideoInfo } from "../src/video-info.mjs";

function fixture(rotation) {
  const box = (type, payload) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length);
    header.write(type, 4);
    return Buffer.concat([header, payload]);
  };
  const handler = Buffer.alloc(20);
  handler.write("vide", 8);
  const header = Buffer.alloc(84);
  header.writeUInt32BE((rotation ? 1280 : 720) * 65536, 76);
  header.writeUInt32BE((rotation ? 720 : 1280) * 65536, 80);
  if (rotation) {
    header.writeInt32BE(65536, 44);
    header.writeInt32BE(-65536, 52);
  }
  const time = Buffer.alloc(24);
  time.writeUInt32BE(1000, 12);
  time.writeUInt32BE(5000, 16);
  return box("moov", box("trak", Buffer.concat([box("tkhd", header),
    box("mdia", Buffer.concat([box("hdlr", handler), box("mdhd", time)]))])));
}

test("поворот вертикального MP4 учитывается в размерах Telegram", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "video-portrait-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "lesson-1.mp4");
  writeFileSync(source, fixture(true));
  assert.deepEqual(readVideoInfo(source), { width: 720, height: 1280, duration: 5 });
});

test("загрузка и повтор по file_id передают портретное соотношение сторон", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "video-portrait-"));
  const navigation = openNavigation(":memory:", 1);
  t.after(() => { navigation.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "lesson-1.mp4"), fixture(false));
  const media = releaseMedia(dir);
  navigation.set(42, 11);
  const requests = [];
  const handle = telegramDialog(async (method, fields) => {
    if (method === "editMessageMedia") requests.push(fields instanceof FormData ? JSON.parse(fields.get("media")) : fields.media);
    return { has_protected_content: true, video: { file_id: "portrait-id" } };
  }, "FixtureBot", new Blob(), navigation, { release: true, learning: true, media,
    courseFlow: () => ({ text: "Видео", clip: "lesson-1", restricted: true }) });
  const update = { callback_query: { id: "x", from: { id: 42 }, data: "video:lesson-1",
    message: { chat: { type: "private", id: 42 }, message_id: 11, video: { file_id: "old" }, has_protected_content: true } } };
  await handle(update);
  await handle(update);
  assert.equal(requests[0].media, "attach://lesson-1");
  assert.equal(requests[1].media, "portrait-id");
  for (const video of requests) assert.deepEqual([video.width, video.height, video.duration], [720, 1280, 5]);
});
