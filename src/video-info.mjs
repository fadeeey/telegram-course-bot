import { closeSync, fstatSync, openSync, readSync } from "node:fs";

function boxHeader(buffer, offset, limit) {
  const type = buffer.toString("ascii", offset + 4, offset + 8);
  const compactSize = buffer.readUInt32BE(offset);
  const headerSize = compactSize === 1 ? 16 : 8;
  if (offset + headerSize > buffer.length) return;
  const size = compactSize === 1 ? Number(buffer.readBigUInt64BE(offset + 8)) : compactSize || limit;
  if (!Number.isSafeInteger(size) || size < headerSize || size > limit) return;
  return { type, size, headerSize };
}

function* children(parent) {
  for (let offset = 0; offset + 8 <= parent.length;) {
    const box = boxHeader(parent, offset, parent.length - offset);
    if (!box) return;
    yield { type: box.type, payload: parent.subarray(offset + box.headerSize, offset + box.size) };
    offset += box.size;
  }
}

const find = (parent, name) => [...children(parent)].find(({ type }) => type === name)?.payload;

function videoTrack(movie) {
  for (const track of children(movie)) {
    if (track.type !== "trak") continue;
    const media = find(track.payload, "mdia");
    if (!media || find(media, "hdlr")?.toString("ascii", 8, 12) !== "vide") continue;
    const header = find(track.payload, "tkhd");
    if (!header) continue;
    const matrix = header[0] === 1 ? 52 : 40;
    if (header.length < matrix + 44) continue;
    let width = Math.round(header.readUInt32BE(matrix + 36) / 65536);
    let height = Math.round(header.readUInt32BE(matrix + 40) / 65536);
    if (!width || !height) continue;
    if (header.readInt32BE(matrix) === 0 && header.readInt32BE(matrix + 4) !== 0 &&
        header.readInt32BE(matrix + 12) !== 0 && header.readInt32BE(matrix + 16) === 0) {
      [width, height] = [height, width];
    }
    const info = { width, height };
    const time = find(media, "mdhd");
    const wide = time?.[0] === 1;
    if (time?.length >= (wide ? 32 : 20)) {
      const scale = time.readUInt32BE(wide ? 20 : 12);
      const ticks = wide ? Number(time.readBigUInt64BE(24)) : time.readUInt32BE(16);
      const seconds = Math.round(ticks / scale);
      if (Number.isSafeInteger(seconds) && seconds > 0 && seconds < 86_400) info.duration = seconds;
    }
    return info;
  }
}

export function readVideoInfo(path) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const header = Buffer.alloc(16);
    let offset = 0;
    while (offset + 8 <= size) {
      const count = readSync(fd, header, 0, Math.min(16, size - offset), offset);
      if (count < 8) return;
      const box = boxHeader(header.subarray(0, count), 0, size - offset);
      if (!box) return;
      if (box.type === "moov") {
        if (box.size > 16 * 1024 * 1024) return;
        const movie = Buffer.alloc(box.size - box.headerSize);
        if (readSync(fd, movie, 0, movie.length, offset + box.headerSize) !== movie.length) return;
        return videoTrack(movie);
      }
      offset += box.size;
    }
  } finally {
    closeSync(fd);
  }
}
