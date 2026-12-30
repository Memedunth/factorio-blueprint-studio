import sharp from 'sharp';

/** The background colour under transparent pixels, so that scaling leaves no light edge. */
const BLEED = { r: 28, g: 26, b: 24 };

/** Number of set mask pixels in the (2r+1)² window around every pixel, from a summed-area table. */
function countNeighbors(mask, width, height, radius) {
  const stride = width + 1;
  const table = new Uint32Array(stride * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += mask[y * width + x];
      table[(y + 1) * stride + x + 1] = table[y * stride + x + 1] + row;
    }
  }
  const counts = new Uint32Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - radius) * stride;
    const y1 = Math.min(height, y + radius + 1) * stride;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      counts[y * width + x] = table[y1 + x1] - table[y0 + x1] - table[y1 + x0] + table[y0 + x0];
    }
  }
  return counts;
}

/** Removes stray render pixels and puts the bleed colour under transparent ones. */
function cleanEdges(pixels, width, height) {
  const total = width * height;
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) mask[i] = pixels[i * 4 + 3] > 20 ? 1 : 0;
  const neighbors = countNeighbors(mask, width, height, 4);
  for (let i = 0; i < total; i++) {
    const at = i * 4;
    if (pixels[at + 3] > 0 && neighbors[i] < 12) pixels[at + 3] = 0;
    if (pixels[at + 3] <= 4) pixels.set([BLEED.r, BLEED.g, BLEED.b, 0], at);
  }
}

function getAlphaBounds(buf, width, height, threshold = 28) {
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  let visible = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (buf[(y * width + x) * 4 + 3] > threshold) {
        visible++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0 || visible < 16) {
    throw new Error('Image is empty after background removal');
  }
  return {
    x0,
    y0,
    bw: x1 - x0 + 1,
    bh: y1 - y0 + 1,
    clipped: x0 <= 1 || y0 <= 1 || x1 >= width - 2 || y1 >= height - 2,
    fillPct: +(100 * visible / (width * height)).toFixed(1),
  };
}

/**
 * Painterly pass over opaque pixels: a Kuwahara filter blended with the render, darker creases and a soft inner
 * contour, then a little more local contrast.
 */
export async function applyPainterlyPass(pngOrBuf, strength = 0.55, { radius = 2 } = {}) {
  if (strength <= 0) return Buffer.isBuffer(pngOrBuf) ? pngOrBuf : await sharp(pngOrBuf).png().toBuffer();
  const { data, info } = await sharp(pngOrBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const total = width * height;

  const src = new Uint8Array(data);
  const lum = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    lum[i] = 0.299 * src[idx] + 0.587 * src[idx + 1] + 0.114 * src[idx + 2];
  }

  // 1. Quadrant Kuwahara over opaque neighbors only (zero alpha bleed!)
  const kuw = new Float32Array(total * 3);
  const qBounds = [
    [-radius, 0, -radius, 0],
    [0, radius, -radius, 0],
    [-radius, 0, 0, radius],
    [0, radius, 0, radius],
  ];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const a = src[p * 4 + 3];
      if (a <= 20) continue;

      let bestVar = Infinity;
      let br = src[p * 4], bg = src[p * 4 + 1], bb = src[p * 4 + 2];
      for (let q = 0; q < 4; q++) {
        const [x0, x1, y0, y1] = qBounds[q];
        let sr = 0, sg = 0, sb = 0, sl = 0, sl2 = 0, cnt = 0;
        for (let dy = y0; dy <= y1; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          for (let dx = x0; dx <= x1; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= width) continue;
            const np = ny * width + nx;
            if (src[np * 4 + 3] <= 20) continue;
            const ni = np * 4;
            const r = src[ni], g = src[ni + 1], b = src[ni + 2];
            const l = lum[np];
            sr += r; sg += g; sb += b;
            sl += l; sl2 += l * l;
            cnt++;
          }
        }
        if (cnt < 2) continue;
        const meanL = sl / cnt;
        const variance = Math.max(0, sl2 / cnt - meanL * meanL);
        if (variance < bestVar) {
          bestVar = variance;
          br = sr / cnt; bg = sg / cnt; bb = sb / cnt;
        }
      }
      kuw[p * 3] = br;
      kuw[p * 3 + 1] = bg;
      kuw[p * 3 + 2] = bb;
    }
  }

  // 2. Blend Kuwahara + luminance Sobel crease ink + inner silhouette contour + clarity
  const kuwMix = Math.min(0.72, strength * 0.65);
  const inkR = 26, inkG = 21, inkB = 18; // warm charcoal-umber #1a1512
  const out = Buffer.from(src);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const idx = p * 4;
      const a = src[idx + 3];
      if (a <= 20) continue;

      let r = src[idx] * (1 - kuwMix) + kuw[p * 3] * kuwMix;
      let g = src[idx + 1] * (1 - kuwMix) + kuw[p * 3 + 1] * kuwMix;
      let b = src[idx + 2] * (1 - kuwMix) + kuw[p * 3 + 2] * kuwMix;

      // Local average luminance for clarity boost
      let sumL = 0, cntL = 0;
      let touchesEmpty = false;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height || src[(ny * width + nx) * 4 + 3] <= 24) {
            if (Math.abs(dx) + Math.abs(dy) === 1) touchesEmpty = true;
            continue;
          }
          sumL += lum[ny * width + nx];
          cntL++;
        }
      }
      const centerL = lum[p];
      const avgL = cntL > 0 ? sumL / cntL : centerL;
      const clarity = (centerL - avgL) * (0.45 * strength);
      r += clarity; g += clarity; b += clarity;

      // Sobel gradient magnitude for internal crease darkening
      if (x > 0 && y > 0 && x < width - 1 && y < height - 1) {
        const aOk =
          src[((y - 1) * width + (x - 1)) * 4 + 3] > 24 &&
          src[((y - 1) * width + (x + 1)) * 4 + 3] > 24 &&
          src[((y + 1) * width + (x - 1)) * 4 + 3] > 24 &&
          src[((y + 1) * width + (x + 1)) * 4 + 3] > 24;
        if (aOk) {
          const gx =
            -lum[(y - 1) * width + (x - 1)] + lum[(y - 1) * width + (x + 1)]
            - 2 * lum[y * width + (x - 1)] + 2 * lum[y * width + (x + 1)]
            - lum[(y + 1) * width + (x - 1)] + lum[(y + 1) * width + (x + 1)];
          const gy =
            -lum[(y - 1) * width + (x - 1)] - 2 * lum[(y - 1) * width + x] - lum[(y - 1) * width + (x + 1)]
            + lum[(y + 1) * width + (x - 1)] + 2 * lum[(y + 1) * width + x] + lum[(y + 1) * width + (x + 1)];
          const grad = Math.sqrt(gx * gx + gy * gy) / 4.0;
          if (grad > 14) {
            const edgeFac = Math.min(1, (grad - 14) / 72);
            // Darken the darker side of each seam/crevice in warm charcoal-umber, brighten sunlit ridge slightly
            if (centerL < avgL + 4) {
              const darkMix = edgeFac * (0.34 * strength);
              r = r * (1 - darkMix) + inkR * darkMix;
              g = g * (1 - darkMix) + inkG * darkMix;
              b = b * (1 - darkMix) + inkB * darkMix;
            } else {
              const hi = edgeFac * (8 * strength);
              r += hi; g += hi * 0.96; b += hi * 0.88;
            }
          }
        }
      }

      // Subtle 1px inner warm-dark contour against alpha silhouette (NO thick comic border!)
      if (touchesEmpty) {
        const contourMix = Math.min(0.42, 0.36 * strength);
        r = r * (1 - contourMix) + inkR * contourMix;
        g = g * (1 - contourMix) + inkG * contourMix;
        b = b * (1 - contourMix) + inkB * contourMix;
      }

      out[idx] = Math.max(0, Math.min(255, Math.round(r)));
      out[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      out[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }

  return sharp(out, { raw: { width, height, channels: 4 } })
    .modulate({ saturation: 1 + 0.14 * strength })
    .png()
    .toBuffer();
}

/** A raw icon render as a 128 px icon: cleaned, cropped, painted and centred. */
export async function finishIcon(file, strength = 0.58) {
  const { data, info: { width, height } } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  cleanEdges(data, width, height);
  const { x0, y0, bw, bh } = getAlphaBounds(data, width, height);
  const cropped = await sharp(data, { raw: { width, height, channels: 4 } }).extract({ left: x0, top: y0, width: bw, height: bh }).png().toBuffer();
  const painted = await applyPainterlyPass(cropped, strength, { radius: 2 });
  const inner = Math.round(128 * 0.86);
  const scale = Math.min(inner / bw, inner / bh);
  const [w, h] = [bw, bh].map((side) => Math.max(1, Math.round(side * scale)));
  const icon = await sharp({ create: { width: 128, height: 128, channels: 4, background: { ...BLEED, alpha: 0 } } })
    .composite([{ input: await sharp(painted).resize(w, h, { kernel: 'lanczos3' }).png().toBuffer(), left: Math.round((128 - w) / 2), top: Math.round((128 - h) / 2) }])
    .png().toBuffer();
  return sharp(icon).sharpen({ sigma: 0.65 }).png().toBuffer();
}
