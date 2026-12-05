import { statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseLessons } from "./course-release.mjs";
import { readVideoInfo } from "./video-info.mjs";

const before = "Опросник до курса";
const after = "Опросник после курса";
const parent = "Опросник для родителей";

export const questionnaires = [
  { key: "survey-before", title: before }, { key: "survey-after", title: after }, { key: "survey-parent", title: parent },
];

const demo = fileURLToPath(new URL("../assets/demo.mp4", import.meta.url));
const paid = fileURLToPath(new URL("../assets/paid.mp4", import.meta.url));

export function releaseMedia(directory, fixtures = false, localApi = false) {
  const files = new Map();
  function locate(key, extension, type, fallback) {
    const filename = key + "." + extension;
    const candidates = [directory && join(directory, filename), fixtures && fallback];
    for (const [index, path] of candidates.entries()) {
      if (!path) continue;
      const info = statSync(path, { throwIfNoEntry: false });
      const maxSize = localApi && type === "video" ? 2_000_000_000 : 50_000_000;
      if (!info?.isFile() || info.size === 0 || info.size > maxSize) continue;
      const video = type === "video" ? readVideoInfo(path) : undefined;
      const format = video ? `/video/${video.width}x${video.height}/${video.duration ?? ""}` : "";
      files.set(key, { path, filename, type, video, fingerprint: `${index}/${info.size}/${info.mtimeMs}${format}`, fixture: index > 0 });
      return;
    }
  }
  for (const [index, lesson] of releaseLessons.entries()) {
    locate(lesson.id, "mp4", "video", index === 0 ? demo : paid);
    locate("notes-" + lesson.id, "pdf", "document");
  }
  for (const { key } of questionnaires) locate(key, "pdf", "document");
  return files;
}
