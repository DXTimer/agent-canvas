export type RasterDimensions = {
  format: "png" | "gif" | "jpeg" | "webp" | "avif";
  width: number;
  height: number;
  animated: boolean;
};

export function rasterDimensions(bytes: Uint8Array): RasterDimensions {
  if (isPng(bytes) && bytes.byteLength >= 24) {
    return {
      format: "png",
      width: u32(bytes, 16),
      height: u32(bytes, 20),
      animated: hasChunk(bytes, "acTL"),
    };
  }
  if (isGif(bytes) && bytes.byteLength >= 10) {
    return { format: "gif", width: u16le(bytes, 6), height: u16le(bytes, 8), animated: false };
  }
  if (isJpeg(bytes)) {
    return { format: "jpeg", ...jpegDimensions(bytes), animated: false };
  }
  if (isWebp(bytes)) {
    return { format: "webp", ...webpDimensions(bytes), animated: false };
  }
  if (isAvif(bytes)) {
    return { format: "avif", ...avifDimensions(bytes), animated: avifBrand(bytes) === "avis" };
  }
  throw new Error("Unsupported or malformed raster header.");
}

function isPng(bytes: Uint8Array) {
  return (
    bytes.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)
  );
}

function isGif(bytes: Uint8Array) {
  return (
    bytes.length >= 6 && String.fromCharCode(...bytes.subarray(0, 6)).match(/^GIF8[79]a$/) !== null
  );
}

function isJpeg(bytes: Uint8Array) {
  return bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function isWebp(bytes: Uint8Array) {
  return bytes.length >= 16 && text(bytes, 0, 4) === "RIFF" && text(bytes, 8, 12) === "WEBP";
}

function isAvif(bytes: Uint8Array) {
  return avifBrand(bytes) !== undefined;
}

function u16le(bytes: Uint8Array, offset: number) {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function u32(bytes: Uint8Array, offset: number) {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  );
}

function text(bytes: Uint8Array, start: number, end: number) {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function hasChunk(bytes: Uint8Array, chunk: string) {
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = u32(bytes, offset);
    if (length > bytes.length - offset - 12) return false;
    if (text(bytes, offset + 4, offset + 8) === chunk) return true;
    offset += 12 + length;
  }
  return false;
}

function jpegDimensions(bytes: Uint8Array) {
  let rawWidth: number | undefined;
  let rawHeight: number | undefined;
  let orientation = 1;
  for (let offset = 2; offset + 1 < bytes.length; ) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xda) break;
    if (offset + 2 > bytes.length) break;
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!;
    if (length < 2 || offset + length > bytes.length) break;
    if (marker === 0xe1) {
      orientation = jpegExifOrientation(bytes, offset + 2, offset + length) ?? orientation;
    }
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (length < 7) break;
      rawWidth = (bytes[offset + 5]! << 8) | bytes[offset + 6]!;
      rawHeight = (bytes[offset + 3]! << 8) | bytes[offset + 4]!;
    }
    offset += length;
  }
  if (rawWidth && rawHeight) {
    return orientation >= 5 && orientation <= 8
      ? { width: rawHeight, height: rawWidth }
      : { width: rawWidth, height: rawHeight };
  }
  throw new Error("JPEG dimensions were not found within the bounded header.");
}

function jpegExifOrientation(bytes: Uint8Array, start: number, end: number) {
  if (
    end - start < 14 ||
    text(bytes, start, start + 4) !== "Exif" ||
    bytes[start + 4] !== 0 ||
    bytes[start + 5] !== 0
  ) {
    return undefined;
  }
  const tiff = start + 6;
  const byteOrder = text(bytes, tiff, tiff + 2);
  const littleEndian = byteOrder === "II";
  if (!littleEndian && byteOrder !== "MM") return undefined;
  const read16 = (offset: number) => {
    if (offset < tiff || offset + 2 > end) return undefined;
    return littleEndian
      ? bytes[offset]! | (bytes[offset + 1]! << 8)
      : (bytes[offset]! << 8) | bytes[offset + 1]!;
  };
  const read32 = (offset: number) => {
    if (offset < tiff || offset + 4 > end) return undefined;
    return littleEndian
      ? (bytes[offset]! |
          (bytes[offset + 1]! << 8) |
          (bytes[offset + 2]! << 16) |
          (bytes[offset + 3]! << 24)) >>>
          0
      : ((bytes[offset]! << 24) |
          (bytes[offset + 1]! << 16) |
          (bytes[offset + 2]! << 8) |
          bytes[offset + 3]!) >>>
          0;
  };
  if (read16(tiff + 2) !== 42) return undefined;
  const firstIfdOffset = read32(tiff + 4);
  if (firstIfdOffset === undefined) return undefined;
  const ifd = tiff + firstIfdOffset;
  const count = read16(ifd);
  if (count === undefined || count > 4096) return undefined;
  for (let index = 0; index < count; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > end) return undefined;
    if (read16(entry) !== 0x0112 || read16(entry + 2) !== 3) continue;
    const valueCount = read32(entry + 4);
    if (!valueCount) return undefined;
    const valueOffset = valueCount <= 2 ? entry + 8 : tiff + (read32(entry + 8) ?? end);
    const value = read16(valueOffset);
    return value && value >= 1 && value <= 8 ? value : undefined;
  }
  return undefined;
}

function webpDimensions(bytes: Uint8Array) {
  const kind = text(bytes, 12, 16);
  if (kind === "VP8X" && bytes.length >= 30) {
    return {
      width: 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16),
      height: 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16),
    };
  }
  if (
    kind === "VP8 " &&
    bytes.length >= 30 &&
    bytes[23] === 0x9d &&
    bytes[24] === 0x01 &&
    bytes[25] === 0x2a
  ) {
    return {
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
    };
  }
  if (kind === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    return {
      width: 1 + bytes[21]! + ((bytes[22]! & 0x3f) << 8),
      height: 1 + (bytes[22]! >> 6) + (bytes[23]! << 2) + ((bytes[24]! & 0x0f) << 10),
    };
  }
  throw new Error("Unsupported WebP header variant.");
}

function avifBrand(bytes: Uint8Array): "avif" | "avis" | undefined {
  if (bytes.length < 16 || text(bytes, 4, 8) !== "ftyp") return undefined;
  const boxSize = u32(bytes, 0);
  if (boxSize < 16 || boxSize > bytes.length) return undefined;
  for (let offset = 8; offset + 4 <= boxSize; offset += 4) {
    const brand = text(bytes, offset, offset + 4);
    if (brand === "avif" || brand === "avis") return brand;
  }
  return undefined;
}

function avifDimensions(bytes: Uint8Array) {
  for (let offset = 4; offset + 16 <= bytes.length; offset += 1) {
    if (text(bytes, offset, offset + 4) !== "ispe") continue;
    const boxStart = offset - 4;
    const boxSize = u32(bytes, boxStart);
    if (boxSize < 20 || boxStart + boxSize > bytes.length) continue;
    const width = u32(bytes, offset + 8);
    const height = u32(bytes, offset + 12);
    if (width > 0 && height > 0) return { width, height };
  }
  throw new Error("AVIF dimensions were not found within the bounded header.");
}
