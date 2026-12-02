import type { EffectDefinition } from './types';
import { adjust, cellAverages, createCanvas, get2d, hash2, hexToRgb, luminance } from '../utils/imageProcessing';

/**
 * Tone ramps. Every ramp is re-sorted by the ink each glyph really puts on
 * screen (measuredRamp), so the order written here only has to be roughly right
 * and any font maps correctly.
 */
const CHARSETS: Record<string, string> = {
  standard: ' .:-=+*#%@',
  magic: ' .:;-=+xX80S#@',
  detailed: " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
  ink: ' .:~+*?#%$&@',
  mixed: ' .·:-=+*o#%@▒▓█◆●',
  minimal: ' ▀▄█',
  blocks: ' ░▒▓█',
  bars: ' ▁▂▃▄▅▆▇█',
  quadrants: ' ▘▝▚▞▜▟▙▛█',
  dots: ' ·∙•●',
  braille: '⠀⠁⠃⠇⠏⠟⠿⡿⣿',
  binary: ' 01',
  numeric: ' .1723549608',
  hacker: ' .-+*xX01#@',
  alpha: ' .:rcvwQOKXAHBMW',
  lines: ' -=≡',
  shapes: ' ·◦○◐◑●■',
  geometric: ' ·.▽△◇▼▲◼◆█',
  arrows: ' ←↖↑↗→↘↓↙',
  katakana: ' ｦｧｨｩｪｫｬｭｮｯｱｲｳｴｵｶｷｸｹｺ',
  math: ' ·∘∙+×÷=≠≈∞∑∫',
};

/** Cell modes drawn from sub-pixels instead of font glyphs: sharp and identical in every browser. */
const CELL_MODES = new Set(['halfblock', 'quadrant', 'brailleDots']);

const FONTS: Record<string, string> = {
  mono: "'JetBrains Mono', 'Cascadia Mono', Consolas, 'Courier New', monospace",
  sans: "'Helvetica Neue', Arial, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  gothic: "'Yu Gothic', 'MS Gothic', 'Noto Sans JP', sans-serif",
};

/** Sort glyphs by the ink they really put on screen, so any font maps correctly. */
const rampCache = new Map<string, string[]>();
function measuredRamp(chars: string, font: string): string[] {
  const key = `${font}|${chars}`;
  const hit = rampCache.get(key);
  if (hit) return hit;
  const list = [...new Set([...chars])];
  const c = createCanvas(24, 24);
  const g = get2d(c, true);
  g.font = `20px ${FONTS[font] ?? FONTS.mono}`;
  g.textBaseline = 'top';
  const ink = list.map((ch) => {
    g.clearRect(0, 0, 24, 24);
    g.fillText(ch, 2, 1);
    const d = g.getImageData(0, 0, 24, 24).data;
    let s = 0;
    for (let i = 3; i < d.length; i += 4) s += d[i];
    return { ch, s };
  });
  const out = ink.sort((a, b) => a.s - b.s).map((x) => x.ch);
  if (rampCache.size > 40) rampCache.clear();
  rampCache.set(key, out);
  return out;
}

/** Per-cell tone memory, so characters don't flicker on video. */
let memory: { key: string; tone: Float32Array; t: number } | null = null;

/** Reused drawing layers (glyphs, glow, colour split). */
const layers: HTMLCanvasElement[] = [];
function layer(i: number, w: number, h: number) {
  const c = (layers[i] ??= createCanvas(w, h));
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const g = get2d(c);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.globalCompositeOperation = 'source-over';
  g.clearRect(0, 0, w, h);
  return { c, g };
}

/** A cheap, cross-browser blur: shrink, then scale back up with smoothing. */
function softCopy(src: CanvasImageSource, w: number, h: number, radius: number, slot: number) {
  const k = Math.max(1, radius);
  const sw = Math.max(1, Math.round(w / k)), sh = Math.max(1, Math.round(h / k));
  const small = layer(slot, sw, sh);
  small.g.imageSmoothingQuality = 'high';
  small.g.drawImage(src, 0, 0, sw, sh);
  return small.c;
}

/** The 4×2 ordered-dither thresholds used to place braille dots by tone. */
const BRAILLE_T = [0.06, 0.56, 0.81, 0.31, 0.69, 0.19, 0.44, 0.94];

/**
 * ASCII: a fixed character grid whose glyphs are picked by measured ink
 * density. The grid never moves, and tone is smoothed over time, keeping video
 * stable. Besides font glyphs it has three cell modes drawn from sub-pixels:
 * half blocks (two colours per cell), quadrant blocks (the best two-colour
 * split of four sub-pixels) and braille (2 × 4 dots, each set from its own
 * pixel). Glyphs can glow (Character Bloom) and split into RGB (Character
 * Chromatic), and the background can be a colour, the picture, a blurred
 * picture or nothing.
 */
export const ascii: EffectDefinition = {
  id: 'ascii',
  name: 'ASCII Renderer',
  category: 'type',
  description: 'Rebuild the image from characters: ASCII, Unicode, true half / quadrant blocks, braille dots or your own text, with glow and colour split.',
  supportsTransparency: true,
  audioDefaults: { size: { band: 'bass', amount: 0.15 }, brightness: { band: 'level', amount: 0.3 } },
  params: [
    {
      key: 'charset', label: 'Character Set', type: 'select', group: 'Glyphs', default: 'standard',
      options: [
        { value: 'standard', label: 'Standard ASCII' }, { value: 'magic', label: 'Classic (@#S08X)' }, { value: 'detailed', label: 'Detailed ASCII' },
        { value: 'ink', label: 'Ink' }, { value: 'mixed', label: 'Mixed Glyphs' }, { value: 'alpha', label: 'Alpha' }, { value: 'numeric', label: 'Numeric' },
        { value: 'binary', label: 'Binary' }, { value: 'hacker', label: 'Hacker' },
        { value: 'blocks', label: 'Blocks (Shades)' }, { value: 'bars', label: 'Bars' }, { value: 'quadrants', label: 'Quadrants' }, { value: 'minimal', label: 'Minimal' },
        { value: 'dots', label: 'Dots' }, { value: 'braille', label: 'Braille (Ramp)' }, { value: 'lines', label: 'Lines' },
        { value: 'shapes', label: 'Unicode Shapes' }, { value: 'geometric', label: 'Geometric' }, { value: 'arrows', label: 'Arrows' }, { value: 'katakana', label: 'Katakana' }, { value: 'math', label: 'Math' },
        { value: 'halfblock', label: 'True Half Blocks ▀' }, { value: 'quadrant', label: 'True Quadrant Blocks ▚' }, { value: 'brailleDots', label: 'True Braille Dots ⣿' },
        { value: 'custom', label: 'Custom Characters' }, { value: 'sequence', label: 'Sequence (Text)' },
      ],
    },
    {
      key: 'text', label: 'Custom Characters', type: 'text', group: 'Glyphs', default: 'AIRFX ', maxLength: 120,
      hint: 'Custom: any characters, auto-sorted by ink density. Sequence: text repeated across the image.',
      visibleWhen: (v) => v.charset === 'custom' || v.charset === 'sequence',
    },
    { key: 'font', label: 'Font Family', type: 'select', group: 'Glyphs', default: 'mono', options: [{ value: 'mono', label: 'Mono' }, { value: 'sans', label: 'Sans' }, { value: 'serif', label: 'Serif' }, { value: 'gothic', label: 'Gothic' }], visibleWhen: (v) => !CELL_MODES.has(v.charset as string) },
    { key: 'bold', label: 'Bold', type: 'toggle', group: 'Glyphs', default: true, visibleWhen: (v) => !CELL_MODES.has(v.charset as string) },
    { key: 'size', label: 'Cell Size', type: 'range', group: 'Grid', min: 3, max: 80, step: 0.5, default: 12 },
    { key: 'fontScale', label: 'Font Size', type: 'range', group: 'Grid', min: 0.4, max: 2, step: 0.01, default: 1.15, unit: '×', visibleWhen: (v) => !CELL_MODES.has(v.charset as string) },
    { key: 'spacing', label: 'Character Spacing', type: 'range', group: 'Grid', min: 0.3, max: 2, step: 0.01, default: 0.6, hint: 'Cell width as a fraction of the cell height.' },
    { key: 'density', label: 'Character Density', type: 'range', group: 'Grid', min: 0, max: 1, step: 0.01, default: 1, hint: 'Below 100% the darkest cells drop out.', visibleWhen: (v) => !CELL_MODES.has(v.charset as string) },
    { key: 'coverage', label: 'Coverage', type: 'range', group: 'Grid', min: 0, max: 1, step: 0.01, default: 1, hint: 'Thins the grid evenly by a fixed pattern, so the same cells drop on every frame and video never shimmers.' },
    { key: 'offset', label: 'Character Offset', type: 'range', group: 'Grid', min: 0, max: 1, step: 0.01, default: 0, hint: 'Shifts where in the ramp each tone lands; animate it with audio.', visibleWhen: (v) => !CELL_MODES.has(v.charset as string) },
    { key: 'contrast', label: 'Contrast', type: 'range', group: 'Brightness Mapping', min: 0.2, max: 3, step: 0.01, default: 1.2 },
    { key: 'brightness', label: 'Brightness', type: 'range', group: 'Brightness Mapping', min: -0.6, max: 0.6, step: 0.01, default: 0 },
    { key: 'gamma', label: 'Mapping Curve', type: 'range', group: 'Brightness Mapping', min: 0.3, max: 3, step: 0.01, default: 1 },
    { key: 'invert', label: 'Invert', type: 'toggle', group: 'Brightness Mapping', default: false },
    { key: 'stability', label: 'Video Stability', type: 'range', group: 'Brightness Mapping', min: 0, max: 0.95, step: 0.01, default: 0.5, hint: 'Smooths tone over time so glyphs do not flicker.' },
    {
      key: 'colorMode', label: 'Color Mode', type: 'select', group: 'Color', default: 'original',
      options: [{ value: 'original', label: 'Original' }, { value: 'mono', label: 'Mono' }, { value: 'custom', label: 'Custom' }],
    },
    { key: 'color', label: 'Text Color', type: 'color', group: 'Color', default: '#c6ff2e', visibleWhen: (v) => v.colorMode === 'custom' },
    {
      key: 'bgMode', label: 'Background', type: 'select', group: 'Background', default: 'solid',
      options: [{ value: 'solid', label: 'Solid Color' }, { value: 'blur', label: 'Blurred Picture' }, { value: 'original', label: 'Original Picture' }, { value: 'none', label: 'Transparent' }],
    },
    { key: 'background', label: 'Background Color', type: 'color', group: 'Background', default: '#0a0a0a', visibleWhen: (v) => (v.bgMode ?? 'solid') === 'solid' && !v.transparent },
    { key: 'bgBlur', label: 'Background Blur', type: 'range', group: 'Background', min: 0, max: 60, step: 0.5, default: 8, visibleWhen: (v) => v.bgMode === 'blur' },
    { key: 'bgDim', label: 'Background Dim', type: 'range', group: 'Background', min: 0, max: 1, step: 0.01, default: 0.55, hint: 'Darkens the picture behind the glyphs so they read clearly.', visibleWhen: (v) => v.bgMode === 'blur' || v.bgMode === 'original' },
    // Kept for projects saved before Background had its own setting; Background › Transparent replaces it.
    { key: 'transparent', label: 'Transparent Background', type: 'toggle', group: 'Background', default: false, visibleWhen: () => false },
    { key: 'charBloom', label: 'Character Bloom', type: 'range', group: 'Glyph Effects', min: 0, max: 1, step: 0.01, default: 0, hint: 'Each glyph glows in its own colour.' },
    { key: 'charChroma', label: 'Character Chromatic', type: 'range', group: 'Glyph Effects', min: 0, max: 20, step: 0.1, default: 0, hint: 'Each glyph splits into red, green and blue.' },
  ],
  presets: [
    { name: 'Classic Terminal', values: { charset: 'standard', colorMode: 'custom', color: '#33ff66', bgMode: 'solid', background: '#030803', charBloom: 0.35, size: 10 } },
    { name: 'Studio', values: { charset: 'shapes', size: 7, spacing: 0.9, colorMode: 'original', bgMode: 'solid', background: '#000000', contrast: 1.5, charBloom: 0.45 } },
    { name: 'Mixed Portrait', values: { charset: 'mixed', size: 9, colorMode: 'original', bgMode: 'blur', bgBlur: 14, bgDim: 0.7 } },
    { name: 'Half Block Pixels', values: { charset: 'halfblock', size: 10, spacing: 1, colorMode: 'original', bgMode: 'solid', background: '#000000' } },
    { name: 'Quadrant Detail', values: { charset: 'quadrant', size: 12, spacing: 1, colorMode: 'original', bgMode: 'solid', background: '#000000' } },
    { name: 'Braille Fine', values: { charset: 'brailleDots', size: 8, spacing: 0.5, colorMode: 'mono', bgMode: 'solid', background: '#000000', contrast: 1.4 } },
    { name: 'Hacker Rain', values: { charset: 'hacker', colorMode: 'custom', color: '#00ff8c', bgMode: 'solid', background: '#000000', charChroma: 2, charBloom: 0.3 } },
    { name: 'Chromatic Glyphs', values: { charset: 'magic', colorMode: 'original', bgMode: 'original', bgDim: 0.85, charChroma: 6 } },
  ],
  render({ srcCanvas, ctx, width, height, params, unit, time }) {
    const size = Math.max(3, (params.size as number) * unit);
    const mode = params.charset as string;
    const cellMode = CELL_MODES.has(mode);
    const cw = size * (params.spacing as number), ch = size;
    const { data, cols, rows } = cellAverages(srcCanvas, width, height, cw, ch);
    const custom = (params.text as string) || ' ';
    const font = params.font as string;
    const sequence = mode === 'sequence';
    const seqChars = [...custom];
    const contrast = params.contrast as number, brightness = params.brightness as number, gi = 1 / (params.gamma as number);
    const invert = params.invert as boolean, colorMode = params.colorMode as string;
    const density = params.density as number, offset = params.offset as number, stab = params.stability as number;
    const coverage = (params.coverage as number) ?? 1;
    const bgMode = params.transparent ? 'none' : ((params.bgMode as string) ?? 'solid');
    const bloom = (params.charBloom as number) ?? 0, chroma = ((params.charChroma as number) ?? 0) * unit;

    // Background.
    ctx.clearRect(0, 0, width, height);
    if (bgMode === 'solid') { ctx.fillStyle = params.background as string; ctx.fillRect(0, 0, width, height); }
    else if (bgMode === 'blur' || bgMode === 'original') {
      ctx.imageSmoothingQuality = 'high';
      if (bgMode === 'blur') ctx.drawImage(softCopy(srcCanvas, width, height, ((params.bgBlur as number) ?? 8) * unit, 3), 0, 0, width, height);
      else ctx.drawImage(srcCanvas, 0, 0, width, height);
      const dim = (params.bgDim as number) ?? 0.55;
      if (dim > 0) { ctx.fillStyle = `rgba(0,0,0,${dim})`; ctx.fillRect(0, 0, width, height); }
    }
    // Glyphs are bright on dark grounds; on a light solid colour the mapping flips.
    const bg = hexToRgb(params.background as string);
    const bgLight = bgMode === 'solid' && luminance(bg[0], bg[1], bg[2]) > 0.5;

    // Glyphs go on their own layer when they glow or split, so the layer can be reused.
    const fx = bloom > 0.005 || chroma > 0.3;
    const L = fx ? layer(0, width, height) : null;
    const g = L ? L.g : ctx;

    const key = `${cols}x${rows}|${mode}`;
    // A new picture, a seek or a jump back starts clean, so one render never bleeds into the next.
    if (!memory || memory.key !== key || time <= memory.t || time - memory.t > 0.5) memory = { key, tone: new Float32Array(cols * rows).fill(-1), t: time };
    memory.t = time;
    const mem = memory.tone;
    const smooth = time > 0 ? stab : 0;
    const toneOf = (r: number, gg: number, b: number) => adjust(luminance(r, gg, b), brightness, contrast) ** gi;
    const keep = (c: number, r: number) => coverage >= 1 || hash2(c, r, 9173) < coverage;
    const colourOf = (r: number, gg: number, b: number, tone: number) => {
      if (colorMode === 'original') return `rgb(${r},${gg},${b})`;
      if (colorMode === 'mono') { const v = Math.round(tone * 255); return `rgb(${v},${v},${v})`; }
      return params.color as string;
    };

    if (cellMode) {
      /* Sub-pixel cell modes. */
      const sx = mode === 'brailleDots' ? 2 : mode === 'quadrant' ? 2 : 1, sy = mode === 'brailleDots' ? 4 : 2;
      const sub = cellAverages(srcCanvas, width, height, cw / sx, ch / sy);
      const sw = sub.cols, sd = sub.data;
      const at = (c: number, r: number, i: number, j: number) => ((Math.min(sub.rows - 1, r * sy + j) * sw + Math.min(sw - 1, c * sx + i)) * 4);
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        if (!keep(c, r)) continue;
        const x0 = c * cw, y0 = r * ch;
        if (mode === 'halfblock') {
          // ▀: the top half in one colour, the bottom half in the other.
          for (let j = 0; j < 2; j++) {
            const q = at(c, r, 0, j), t = toneOf(sd[q], sd[q + 1], sd[q + 2]);
            g.fillStyle = colourOf(sd[q], sd[q + 1], sd[q + 2], invert ? 1 - t : t);
            g.fillRect(x0, y0 + (j * ch) / 2, cw + 0.5, ch / 2 + 0.5);
          }
        } else if (mode === 'quadrant') {
          // The two-colour split of the four quadrants that loses least detail (one of 16 glyphs).
          const px = [0, 1, 2, 3].map((k) => at(c, r, k & 1, k >> 1));
          let best = 0, bestErr = Infinity, fgc = [0, 0, 0], bgc = [0, 0, 0];
          for (let m = 0; m < 16; m++) {
            const a = [0, 0, 0], b = [0, 0, 0];
            let na = 0, nb = 0;
            for (let k = 0; k < 4; k++) { const q = px[k], s = m >> k & 1 ? a : b; s[0] += sd[q]; s[1] += sd[q + 1]; s[2] += sd[q + 2]; if (m >> k & 1) na++; else nb++; }
            if (na) { a[0] /= na; a[1] /= na; a[2] /= na; }
            if (nb) { b[0] /= nb; b[1] /= nb; b[2] /= nb; }
            let err = 0;
            for (let k = 0; k < 4; k++) { const q = px[k], s = m >> k & 1 ? a : b; err += (sd[q] - s[0]) ** 2 + (sd[q + 1] - s[1]) ** 2 + (sd[q + 2] - s[2]) ** 2; }
            if (err < bestErr) { bestErr = err; best = m; fgc = a; bgc = b; }
          }
          for (let k = 0; k < 4; k++) {
            const s = best >> k & 1 ? fgc : bgc, t = toneOf(s[0], s[1], s[2]);
            g.fillStyle = colourOf(s[0] | 0, s[1] | 0, s[2] | 0, invert ? 1 - t : t);
            g.fillRect(x0 + ((k & 1) * cw) / 2, y0 + ((k >> 1) * ch) / 2, cw / 2 + 0.5, ch / 2 + 0.5);
          }
        } else {
          // Braille: 2 × 4 dots, each lit when its own pixel's tone passes an ordered threshold.
          const q0 = (r * cols + c) * 4, rad = Math.min(cw / 2, ch / 4) * 0.46;
          let any = false;
          g.beginPath();
          for (let j = 0; j < 4; j++) for (let i = 0; i < 2; i++) {
            const q = at(c, r, i, j);
            let t = toneOf(sd[q], sd[q + 1], sd[q + 2]);
            if (bgLight !== invert) t = 1 - t;
            if (t <= BRAILLE_T[j * 2 + i]) continue;
            const x = x0 + ((i + 0.5) * cw) / 2, y = y0 + ((j + 0.5) * ch) / 4;
            g.moveTo(x + rad, y); g.arc(x, y, rad, 0, Math.PI * 2);
            any = true;
          }
          if (!any) continue;
          const t = toneOf(data[q0], data[q0 + 1], data[q0 + 2]);
          g.fillStyle = colourOf(data[q0], data[q0 + 1], data[q0 + 2], t);
          g.fill();
        }
      }
    } else {
      /* Font glyphs. */
      const ramp = measuredRamp(mode === 'custom' || mode === 'sequence' ? ` ${custom}` : CHARSETS[mode] ?? CHARSETS.standard, font);
      g.font = `${params.bold ? 700 : 400} ${size * (params.fontScale as number)}px ${FONTS[font] ?? FONTS.mono}`;
      g.textBaseline = 'top';
      g.fillStyle = params.color as string;
      let seq = 0;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const k = r * cols + c, i = k * 4;
          let t = toneOf(data[i], data[i + 1], data[i + 2]);
          if (mem[k] >= 0 && smooth > 0) t = mem[k] * smooth + t * (1 - smooth);
          mem[k] = t;
          const tone = t;
          if (bgLight !== invert) t = 1 - t;
          let glyph: string;
          if (sequence) {
            glyph = seqChars[seq++ % seqChars.length];
            if (t < 0.08 || glyph === ' ') continue;
            g.globalAlpha = Math.min(1, t * 1.2);
          } else {
            if (t < 1 - density) continue;
            const pos = ((t + offset) % 1.0001) * ramp.length;
            glyph = ramp[Math.min(ramp.length - 1, Math.floor(pos))];
            if (glyph === ' ' || glyph === '⠀') continue;
          }
          if (!keep(c, r)) continue;
          if (colorMode !== 'custom') g.fillStyle = colourOf(data[i], data[i + 1], data[i + 2], tone);
          g.fillText(glyph, c * cw, r * ch);
        }
      }
      g.globalAlpha = 1;
    }

    if (!L) return;
    let glyphs: HTMLCanvasElement = L.c;
    // Character Chromatic: the glyph layer split into its red, green and blue parts, offset sideways.
    if (chroma > 0.3) {
      const split = layer(1, width, height), tint = layer(2, width, height);
      split.g.globalCompositeOperation = 'lighter';
      for (const [colour, dx] of [['#ff0000', -chroma], ['#00ff00', 0], ['#0000ff', chroma]] as const) {
        tint.g.globalCompositeOperation = 'source-over';
        tint.g.clearRect(0, 0, width, height);
        tint.g.drawImage(L.c, 0, 0);
        tint.g.globalCompositeOperation = 'multiply';
        tint.g.fillStyle = colour; tint.g.fillRect(0, 0, width, height);
        tint.g.globalCompositeOperation = 'destination-in';
        tint.g.drawImage(L.c, 0, 0);
        split.g.drawImage(tint.c, dx, 0);
      }
      glyphs = split.c;
    }
    // Character Bloom: a soft copy of the glyphs added under them.
    if (bloom > 0.005) {
      const soft = softCopy(glyphs, width, height, Math.max(2, size * 0.45), 4);
      ctx.save();
      ctx.globalCompositeOperation = bgLight ? 'multiply' : 'screen';
      ctx.globalAlpha = Math.min(1, bloom * 0.85);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(soft, 0, 0, width, height);
      ctx.restore();
    }
    ctx.drawImage(glyphs, 0, 0);
  },
};
