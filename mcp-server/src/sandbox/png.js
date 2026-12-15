import zlib from 'node:zlib';

/**
 * PNG from a top-down 32-bit BGRA buffer, as GetDIBits hands it back, so a
 * frame needs no image library. Alpha is dropped: a window capture has none.
 */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');

  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);

  return Buffer.concat([head, data, crc]);
}

/**
 * Box-filtered downscale so the longest side fits `maxWidth`, then RGB rows.
 * @returns {{width:number, height:number, rgb:Buffer}}
 */
export function scaleBgra(bgra, width, height, maxWidth) {
  const factor = maxWidth && width > maxWidth ? Math.ceil(width / maxWidth) : 1;
  const outW = Math.floor(width / factor);
  const outH = Math.floor(height / factor);
  const rgb = Buffer.alloc(outW * outH * 3);
  const area = factor * factor;

  for (let y = 0; y < outH; y += 1) {
    for (let x = 0; x < outW; x += 1) {
      let r = 0;
      let g = 0;
      let b = 0;

      for (let dy = 0; dy < factor; dy += 1) {
        let i = ((y * factor + dy) * width + x * factor) * 4;
        for (let dx = 0; dx < factor; dx += 1, i += 4) {
          b += bgra[i];
          g += bgra[i + 1];
          r += bgra[i + 2];
        }
      }

      const o = (y * outW + x) * 3;
      rgb[o] = r / area;
      rgb[o + 1] = g / area;
      rgb[o + 2] = b / area;
    }
  }

  return { width: outW, height: outH, rgb };
}

export function encodePng({ width, height, rgb }) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Share of pixels that are near-black: a capture of a window that drew nothing. */
export function blackShare({ rgb }) {
  let dark = 0;
  const pixels = rgb.length / 3;

  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] < 8 && rgb[i + 1] < 8 && rgb[i + 2] < 8) dark += 1;
  }

  return pixels ? dark / pixels : 1;
}
