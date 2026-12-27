import { expect, test } from "bun:test";
import { rasterDimensions } from "./raster-dimensions";

test("reads simple, lossless, and extended WebP dimensions", () => {
  const lossy = Buffer.alloc(30);
  lossy.write("RIFF", 0);
  lossy.write("WEBP", 8);
  lossy.write("VP8 ", 12);
  lossy.set([0x9d, 0x01, 0x2a], 23);
  lossy.writeUInt16LE(640, 26);
  lossy.writeUInt16LE(480, 28);
  expect(rasterDimensions(lossy)).toMatchObject({ format: "webp", width: 640, height: 480 });

  const lossless = Buffer.alloc(25);
  lossless.write("RIFF", 0);
  lossless.write("WEBP", 8);
  lossless.write("VP8L", 12);
  lossless[20] = 0x2f;
  const width = 321 - 1;
  const height = 123 - 1;
  lossless[21] = width & 0xff;
  lossless[22] = ((width >> 8) & 0x3f) | ((height & 0x03) << 6);
  lossless[23] = (height >> 2) & 0xff;
  lossless[24] = (height >> 10) & 0x0f;
  expect(rasterDimensions(lossless)).toMatchObject({ format: "webp", width: 321, height: 123 });

  const extended = Buffer.alloc(30);
  extended.write("RIFF", 0);
  extended.write("WEBP", 8);
  extended.write("VP8X", 12);
  extended.set([0xff, 0x01, 0x00], 24);
  extended.set([0x7f, 0x00, 0x00], 27);
  expect(rasterDimensions(extended)).toMatchObject({ format: "webp", width: 512, height: 128 });
});

test("reads bounded AVIF ispe dimensions and animation brand", () => {
  const bytes = Buffer.alloc(44);
  bytes.writeUInt32BE(24, 0);
  bytes.write("ftyp", 4);
  bytes.write("avis", 8);
  bytes.write("avif", 16);
  bytes.writeUInt32BE(20, 24);
  bytes.write("ispe", 28);
  bytes.writeUInt32BE(1920, 36);
  bytes.writeUInt32BE(1080, 40);
  expect(rasterDimensions(bytes)).toEqual({
    format: "avif",
    width: 1920,
    height: 1080,
    animated: true,
  });
});

test("reports JPEG dimensions on EXIF-oriented display axes", () => {
  expect(rasterDimensions(jpegWithExifOrientation(640, 480, 1))).toMatchObject({
    format: "jpeg",
    width: 640,
    height: 480,
  });
  expect(rasterDimensions(jpegWithExifOrientation(640, 480, 6))).toMatchObject({
    format: "jpeg",
    width: 480,
    height: 640,
  });
  expect(rasterDimensions(jpegWithExifOrientation(640, 480, 8))).toMatchObject({
    format: "jpeg",
    width: 480,
    height: 640,
  });
});

function jpegWithExifOrientation(width: number, height: number, orientation: number) {
  const exif = Buffer.alloc(32);
  exif.write("Exif\0\0", 0, "binary");
  exif.write("II", 6, "ascii");
  exif.writeUInt16LE(42, 8);
  exif.writeUInt32LE(8, 10);
  exif.writeUInt16LE(1, 14);
  exif.writeUInt16LE(0x0112, 16);
  exif.writeUInt16LE(3, 18);
  exif.writeUInt32LE(1, 20);
  exif.writeUInt16LE(orientation, 24);
  exif.writeUInt32LE(0, 28);
  const app1 = Buffer.alloc(4);
  app1.set([0xff, 0xe1], 0);
  app1.writeUInt16BE(exif.length + 2, 2);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0], 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, exif, sof, Buffer.from([0xff, 0xd9])]);
}
