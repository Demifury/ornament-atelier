const SVG_NS = "http://www.w3.org/2000/svg";
const CANVAS_SIZE = 4096;
const CENTER = CANVAS_SIZE / 2;
const INFINITE_MASK_EXTENT = 20000; // half-size of the square the global texture mask covers in the Ring editor

// One erase-style mask per mode, affecting the whole artboard rather than any single
// layer. Unlike a motif layer, rendering never touches this through a canvas — the SVG
// <image> inside the mask's <pattern> takes the data URL directly — so there's no
// parallel Image object to keep alive, and the whole thing survives a plain JSON clone
// (snapshotting for undo/redo, project save/load) with no special-casing.
function createDefaultMask() {
  return { enabled: false, imageDataUrl: null, imageName: null, size: 400, invert: false };
}

const state = {
  layers: [],
  groups: [], // layer groups (see "Groups" below); each member layer carries groupId
  activeLayerId: null,
  mask: createDefaultMask(),
  roughness: 50,
  scaleStrokes: false, // group scale also scales line widths (off: widths stay)
  brush: brushDefault(), // global art brush (replaces Roughness when its id is not "none")
};
let nextLayerId = 1;

// Which editor is showing. Declared up here rather than beside setMode() at the bottom
// because the zoom controls read it during their own init, which runs first.
let currentMode = "circle";

function nextDefaultRadius() {
  return Math.max(200, 1600 - state.layers.length * 350);
}

// Where a Circle layer sits and how much of its circle is used — shared by EVERY layer
// type (a future Text layer included) so the geometry code never branches on type.
// originX/Y offset the layer's own centre from the canvas CENTER; arcStart/arcSweep cut
// the circle down to an arc; gapCount/gapSize break that arc into pieces; mirror adds
// twins reflected about the canvas centre lines. Defaults describe an untouched layer.
function placementDefaults() {
  return { originX: 0, originY: 0, mirror: "none", arcStart: 0, arcSweep: 360, gapCount: 0, gapSize: 10 };
}
const PLACEMENT_KEYS = Object.keys(placementDefaults());

function createRingLayer(name, radius) {
  return {
    id: nextLayerId++,
    type: "ring",
    name,
    radius,
    visible: true,
    strokeWidth: 10,
    strokeColor: "#e0e0e0",
    fillOn: false,
    fillColor: "#e0e0e0",
    animSpeed: 0,
    ...placementDefaults(),
  };
}

function createMotifLayer(name, radius) {
  return {
    id: nextLayerId++,
    type: "motif",
    name,
    radius,
    visible: true,
    imageDataUrl: null,
    imageName: null,
    naturalWidth: 0,
    naturalHeight: 0,
    size: 300,
    count: 12,
    startAngle: 0,
    followRing: true,
    rotation: 0,
    bend: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    animSpeed: 0,
    ...placementDefaults(),
  };
}

function createLineLayer(name, radius) {
  return {
    id: nextLayerId++,
    type: "line",
    name,
    radius,
    visible: true,
    count: 24,
    startAngle: 0,
    followRing: true,
    rotation: 0,
    strokeWidth: 10,
    strokeColor: "#e0e0e0",
    length: 200,
    animSpeed: 0,
    ...placementDefaults(),
  };
}

function createShapeLayer(name, radius) {
  return {
    id: nextLayerId++,
    type: "shape",
    name,
    radius,
    visible: true,
    shapeKind: "circle",
    size: 200,
    sizeY: 200,
    lockRatio: true,
    fillColor: "#e0e0e0",
    fillOpacity: 0,
    strokeWidth: 10,
    strokeColor: "#e0e0e0",
    count: 12,
    startAngle: 0,
    followRing: true,
    rotation: 0,
    animSpeed: 0,
    bend: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    flipOffset: 0,
    ...placementDefaults(),
  };
}

function createTextLayer(name, radius) {
  return {
    id: nextLayerId++,
    type: "text",
    name,
    radius,
    visible: true,
    ...textDefaults(),
    // "size" is the LETTER size (font size in canvas units), so more text means a longer
    // run, never smaller letters. The run is laid out glyph by glyph along the ring
    // (ringTextLayout); bend does not apply to text.
    size: 140,
    count: 1,
    fitArc: false,
    startAngle: 0,
    followRing: true,
    rotation: 0,
    bend: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    animSpeed: 0,
    ...placementDefaults(),
  };
}

// A free straight line (Circle mode only), not tied to any ring: it has no radius and no
// arc cut, only an angle (0 = up, clockwise, like everywhere else), a length and an offset
// (where its middle sits along its own direction, measured from the layer's origin: 0 puts
// the origin at the middle, length / 2 makes a ray that starts at the origin). Copies are
// rotated about the origin; see drawStraightLine.
function createStraightLayer(name) {
  return {
    id: nextLayerId++,
    type: "straight",
    name,
    visible: true,
    angle: 0,
    length: 3000,
    offset: 0,
    strokeWidth: 10,
    strokeColor: "#e0e0e0",
    lineStyle: "solid", // solid | dashed | dotted
    dashLength: 40,
    dashGap: 30,
    count: 1,
    animSpeed: 0,
    ...placementDefaults(),
  };
}

// --- Fonts & text rasterising (Text layers, both modes) ---
// A Text layer is an asset layer whose bitmap is drawn from a string: the text is
// rasterised onto an offscreen canvas and handed to the same motif pipeline (copies,
// bend, flips, animation, exports). The bitmap is DERIVED data — it lives on the layer
// as non-enumerable properties (imageDataUrl, imageEl, naturalWidth/Height, rasterKey),
// so JSON cloning (undo snapshots, duplicates, project files) never carries it and it is
// simply rebuilt from the text parameters.
//
// Fonts live in one registry shared by both modes. A layer stores only fontId; the bytes
// (a data URL) are kept once here, embedded into a project file only when used, and
// registered with the FontFace API so the canvas can draw with them.
const BUILTIN_FONT_ID = "caudex";
const MAX_FONT_BYTES = 12 * 1024 * 1024; // a project embeds its fonts, so refuse monsters
const fontRegistry = new Map(); // id -> { id, name, dataUrl, family, status, ready }

// Whole-layer character settings (no per-letter styling). Defaults reproduce the plain look:
// leading and baseline shift are % of the letter size, scales are %, rotation degrees.
const TEXT_STYLE_DEFAULTS = {
  leading: 120, kerning: "auto", scaleX: 100, scaleY: 100, baselineShift: 0, charRotation: 0,
  allCaps: false, smallCaps: false, underline: false, strike: false,
  textDirection: "around", textRead: "outward", // Ring mode: along the ring, radial = a straight ray from the centre, straight = plain text on a baseline at the origin
  wordRotation: 0, // straight layout only: turns the whole text block (degrees, clockwise) about the layer origin
};
const SMALL_CAPS_RATIO = 0.75;

// The settings as numbers/flags with the defaults filled in (older layers lack the fields).
function textStyle(layer) {
  const n = (v, d) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
  return {
    lead: Math.max(0, n(layer.leading, 120)) / 100,
    kernNone: layer.kerning === "none",
    sx: Math.max(1, n(layer.scaleX, 100)) / 100,
    sy: Math.max(1, n(layer.scaleY, 100)) / 100,
    base: n(layer.baselineShift, 0) / 100,
    rot: n(layer.charRotation, 0),
    caps: !!layer.allCaps,
    small: !!layer.smallCaps && !layer.allCaps,
    ul: !!layer.underline,
    st: !!layer.strike,
  };
}
function textStyleKey(st) {
  return [st.lead, st.kernNone ? 1 : 0, st.sx, st.sy, st.base, st.rot, st.caps ? 1 : 0, st.small ? 1 : 0, st.ul ? 1 : 0, st.st ? 1 : 0].join(",");
}

function textDefaults() {
  // textLayout 2 = "size" is the letter size. Layers saved before that (size was the
  // width of the whole text block) have no marker and are converted on load.
  return { text: "ORNAMENT", fontId: BUILTIN_FONT_ID, textColor: "#e0e0e0", letterSpacing: 0, textAlign: "center", textLayout: 2, ...TEXT_STYLE_DEFAULTS };
}

// 53-bit string hash (cyrb53): content-addressed font ids mean the same font file is the
// same id in every session, so projects never clash with whatever is already loaded.
function hashString(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function registerFont({ id, name, dataUrl = null, url = null, lazy = false, glyphSets = null }) {
  const existing = fontRegistry.get(id);
  if (existing) return existing;
  const entry = { id, name, dataUrl, family: `oa-font-${id}`, status: lazy ? "lazy" : "loading", ready: null, glyphSets, glyphs: null, bundled: lazy };
  fontRegistry.set(id, entry);
  // Starts loading the file (once). Bundled fonts are "lazy": they show in the picker at once and their
  // file is only downloaded when a layer first draws with them (resolveFont) or the glyph picker needs it.
  entry.load = () => {
    if (entry.ready) return entry.ready;
    entry.status = "loading";
    entry.ready = (async () => {
      try {
        let source;
        if (dataUrl) source = await (await fetch(dataUrl)).arrayBuffer();
        else if (glyphSets) {
          const res = await fetch(url);
          if (!res.ok) throw new Error("font file missing");
          source = await res.arrayBuffer();
          entry.glyphs = glyphsFromFont(source, glyphSets);
        } else source = `url(${url})`;
        const face = new FontFace(entry.family, source);
        await face.load();
        document.fonts.add(face);
        entry.status = "ready";
      } catch (err) {
        entry.status = "error";
        fontRegistry.delete(id); // unusable file: never offered, never saved
      }
      fontsChanged();
      return entry;
    })();
    return entry.ready;
  };
  if (!lazy) entry.load();
  return entry;
}

// Symbol-only fonts: the characters of `sets` ([[from, to, max?], ...]) that the font's cmap really has,
// for the glyph picker under the font list (up to GLYPH_PICKER_MAX in all).
const GLYPH_PICKER_MAX = 120;
function glyphsFromFont(buffer, sets) {
  const has = fontCmapChecker(buffer);
  const out = [];
  for (const [from, to, max = Infinity] of sets) {
    let taken = 0;
    for (let cp = from; cp <= to && taken < max && out.length < GLYPH_PICKER_MAX; cp++) {
      if (has(cp) && !out.includes(cp)) {
        out.push(cp);
        taken++;
      }
    }
  }
  return out;
}

// Minimal TrueType cmap reader (format 12 or 4): returns cp => boolean. Any failure answers "no glyphs".
function fontCmapChecker(buffer) {
  try {
    const dv = new DataView(buffer);
    const numTables = dv.getUint16(4);
    let cmap = -1;
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      if (dv.getUint32(rec) === 0x636d6170) cmap = dv.getUint32(rec + 8); // 'cmap'
    }
    if (cmap < 0) return () => false;
    const subs = [];
    for (let i = 0; i < dv.getUint16(cmap + 2); i++) {
      const rec = cmap + 4 + i * 8;
      const off = cmap + dv.getUint32(rec + 4);
      subs.push({ format: dv.getUint16(off), off });
    }
    const ranges = [];
    for (const s of subs.filter((x) => x.format === 12).concat(subs.filter((x) => x.format === 4))) {
      if (s.format === 12) {
        const n = dv.getUint32(s.off + 12);
        for (let g = 0; g < n; g++) ranges.push([dv.getUint32(s.off + 16 + g * 12), dv.getUint32(s.off + 20 + g * 12)]);
      } else {
        const segX2 = dv.getUint16(s.off + 6);
        for (let g = 0; g < segX2 / 2; g++) ranges.push([dv.getUint16(s.off + 16 + segX2 + g * 2), dv.getUint16(s.off + 14 + g * 2)]);
      }
    }
    return (cp) => ranges.some(([a, b]) => cp >= a && cp <= b && a !== 0xffff);
  } catch (e) {
    return () => false;
  }
}

registerFont({ id: BUILTIN_FONT_ID, name: "Caudex", url: "fonts/Caudex-Regular.ttf" });

// Fonts bundled with the app (all SIL Open Font License 1.1, texts in fonts/licenses/). Listed in the font picker
// of text layers in both modes; each file is fetched only when first used. `glyphSets` marks a symbol-only font.
const BUNDLED_FONTS = [
  { id: "bundled-monoton", name: "Monoton", file: "Monoton-Regular.ttf" },
  { id: "bundled-cinzeldecorative", name: "Cinzel Decorative", file: "CinzelDecorative-Regular.ttf" },
  { id: "bundled-macondoswashcaps", name: "Macondo Swash Caps", file: "MacondoSwashCaps-Regular.ttf" },
  { id: "bundled-kolkerbrush", name: "Kolker Brush", file: "KolkerBrush-Regular.ttf" },
  { id: "bundled-pirataone", name: "Pirata One", file: "PirataOne-Regular.ttf" },
  { id: "bundled-almendra", name: "Almendra", file: "Almendra-Regular.ttf" },
  { id: "bundled-notosansrunic", name: "Noto Sans Runic", file: "NotoSansRunic-Regular.ttf", glyphSets: [[0x16a0, 0x16f8]] },
  { id: "bundled-notosansmayannumerals", name: "Noto Sans Mayan Numerals", file: "NotoSansMayanNumerals-Regular.ttf", glyphSets: [[0x1d2e0, 0x1d2f3]] },
  { id: "bundled-notosansegyptianhieroglyphs", name: "Noto Sans Egyptian Hieroglyphs", file: "NotoSansEgyptianHieroglyphs-Regular.ttf", glyphSets: [[0x13150, 0x1317f, 48], [0x13000, 0x1342f, 72]] },
  { id: "bundled-notosanssymbols2", name: "Noto Sans Symbols 2", file: "NotoSansSymbols2-Regular.ttf", glyphSets: [[0x1f650, 0x1f67f, 48], [0x2190, 0x219f, 8], [0x2605, 0x2606], [0x2726, 0x2735], [0x2b00, 0x2b2f, 12], [0x2600, 0x26ff, 40]] },
];
for (const f of BUNDLED_FONTS) registerFont({ id: f.id, name: f.name, url: `fonts/${f.file}`, lazy: true, glyphSets: f.glyphSets || null });

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function addFontFromBlob(name, blob) {
  if (blob.size > MAX_FONT_BYTES) throw new Error("That font file is too large (limit 12 MB).");
  const dataUrl = await blobToDataUrl(blob);
  const entry = registerFont({ id: "f" + hashString(dataUrl), name, dataUrl });
  await entry.ready;
  if (entry.status !== "ready") throw new Error("That file couldn't be used as a font.");
  return entry;
}

// The font a layer actually draws with: its own once loaded; nothing yet while it is
// still loading (the layer re-renders when it arrives); the built-in one if the id is
// unknown (a project whose embedded font failed to load).
function resolveFont(fontId) {
  const entry = fontRegistry.get(fontId);
  if (entry) {
    if (entry.status === "lazy") entry.load(); // a bundled font drawn for the first time: fetch it now (the layer redraws when it arrives)
    return entry.status === "ready" ? entry : null;
  }
  const fallback = fontRegistry.get(BUILTIN_FONT_ID);
  return fallback && fallback.status === "ready" ? fallback : null;
}

function allTextLayers() {
  return [...state.layers, ...smState.layers].filter((l) => l.type === "text");
}

function fontsChanged() {
  populateFontSelects();
  if (allTextLayers().length > 0) {
    refreshControls();
    smRefreshControls();
    render();
    smRender();
  }
}

// The hint + glyph grid under the font list: shown only while the layer's font is a symbol-only bundled font
// (one registered with glyphSets). `prefix` is "text" (Ring mode) or "smText" (Straight mode).
function updateGlyphBox(prefix, fontId) {
  const box = document.getElementById(`${prefix}GlyphBox`);
  const grid = document.getElementById(`${prefix}GlyphGrid`);
  if (!box || !grid) return;
  const entry = fontRegistry.get(fontId);
  const symbolFont = !!(entry && entry.glyphSets);
  box.hidden = !symbolFont;
  if (!symbolFont) return;
  if (entry.status === "lazy") entry.load(); // the grid needs the file's character table
  const key = entry.id + ":" + (entry.glyphs ? entry.glyphs.length : "-");
  if (grid.dataset.key === key) return;
  grid.dataset.key = key;
  grid.innerHTML = "";
  grid.style.fontFamily = `"${entry.family}"`;
  for (const cp of entry.glyphs || []) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = String.fromCodePoint(cp);
    b.title = "U+" + cp.toString(16).toUpperCase();
    grid.appendChild(b);
  }
}

// A click on a glyph inserts it into the text field at the caret and goes through the field's normal input handling.
document.querySelectorAll(".glyph-grid").forEach((grid) =>
  grid.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const ta = document.getElementById(grid.dataset.target);
    const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, start) + btn.textContent + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + btn.textContent.length;
    ta.focus();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })
);

function populateFontSelects() {
  const fonts = [...fontRegistry.values()].filter((f) => f.status === "ready" || f.status === "lazy" || (f.bundled && f.status === "loading"));
  fonts.sort((a, b) => (a.id === BUILTIN_FONT_ID ? -1 : b.id === BUILTIN_FONT_ID ? 1 : a.name.localeCompare(b.name)));
  for (const id of ["textFont", "smTextFont"]) {
    const select = document.getElementById(id);
    if (!select) continue;
    select.innerHTML = "";
    const mixed = document.createElement("option");
    mixed.value = "";
    mixed.hidden = true;
    mixed.disabled = true;
    mixed.textContent = "–";
    select.appendChild(mixed);
    for (const f of fonts) {
      const opt = document.createElement("option");
      opt.value = f.id;
      opt.textContent = f.id === BUILTIN_FONT_ID ? `${f.name} (built-in)` : f.name;
      select.appendChild(opt);
    }
  }
}

// Fonts used by a mode's text layers, minus the built-in one: what a project embeds.
function collectProjectFonts(layers) {
  const out = {};
  for (const l of layers) {
    if (l.type !== "text" || l.fontId === BUILTIN_FONT_ID) continue;
    const f = fontRegistry.get(l.fontId);
    if (f && f.dataUrl) out[f.id] = { name: f.name, dataUrl: f.dataUrl };
  }
  return out;
}

// Registers a project's embedded fonts, waits until each has loaded, and rewrites the
// layers' fontIds to the registry's canonical ids. Resolves before anything is rasterised.
async function restoreProjectFonts(fonts, layers) {
  if (!fonts || typeof fonts !== "object") return;
  const idMap = {};
  const entries = [];
  for (const [oldId, f] of Object.entries(fonts)) {
    if (!f || typeof f.dataUrl !== "string") continue;
    const entry = registerFont({ id: "f" + hashString(f.dataUrl), name: String(f.name || "Font"), dataUrl: f.dataUrl });
    idMap[oldId] = entry.id;
    entries.push(entry);
  }
  await Promise.all(entries.map((e) => e.ready));
  for (const l of layers) if (l.type === "text" && idMap[l.fontId]) l.fontId = idMap[l.fontId];
}

// --- Rasterising ---
const textRasterCache = new Map(); // key -> { key, dataUrl, canvas, w, h }  (insertion order = age)
const TEXT_RASTER_MAX_PX = 4096;
const TEXT_SIZE_MIN = 8;
const TEXT_SIZE_MAX = 600;
const TEXT_CACHE_MAX_PIXELS = 48e6;
const textRasterTimers = new WeakMap();

// The block bitmap (Straight mode, and Text -> Asset) is drawn at about 2 bitmap px per
// canvas unit of the layer's letter size, with the size rounded up to steps of 16 so
// dragging Letter size doesn't redo it every tick. Long text is scaled down to stay
// within TEXT_RASTER_MAX_PX; the layer still DISPLAYS it at the true letter size.
const TEXT_REF = 200; // block layout is measured at this font size, then scaled

function textSizeBucket(layer) {
  return Math.max(16, Math.ceil((layer.size || 1) / 16) * 16);
}

function textRasterKey(layer) {
  const font = resolveFont(layer.fontId);
  return [layer.text ?? "", font ? font.id : "", layer.textColor, layer.letterSpacing || 0, layer.textAlign || "center", textSizeBucket(layer), textStyleKey(textStyle(layer))].join("\u0001");
}

// Lays the (multi-line) text out as one block at TEXT_REF, in TEXT_REF px. Independent
// of the letter size, so it also tells how wide a legacy layer's block was.
function layoutTextBlock(layer, font) {
  const st = textStyle(layer);
  const lines = String(layer.text ?? "").split(/\r?\n/).map((l) => (st.caps ? l.toUpperCase() : l));
  if (lines.every((l) => l.trim() === "")) return null;
  const spacing = (((layer.letterSpacing || 0) / 100) * TEXT_REF);
  const align = layer.textAlign || "center";
  const fontCss = `${TEXT_REF}px "${font.family}"`;
  const probe = document.createElement("canvas").getContext("2d");
  probe.font = fontCss;
  if ("fontKerning" in probe) probe.fontKerning = st.kernNone ? "none" : "auto";
  const native = "letterSpacing" in probe;
  if (native) probe.letterSpacing = spacing + "px";
  // Small caps and turned letters are drawn one letter at a time (no pair kerning there).
  const perChar = st.small || st.rot !== 0;
  const shift = st.base * TEXT_REF; // baseline shift, up = positive
  const ruleDesc = (st.ul ? 0.16 : 0) * TEXT_REF * st.sy;

  const measure = (line) => {
    if (!line) return { adv: 0, l: 0, r: 0, asc: 0, desc: 0, items: null };
    let m;
    if (perChar) {
      let x = 0, l = 0, r = 0, asc = 0, desc = 0;
      const items = [];
      [...line].forEach((ch0, i) => {
        const low = st.small && ch0 !== ch0.toUpperCase();
        const ch = low ? ch0.toUpperCase() : ch0;
        const fpx = low ? TEXT_REF * SMALL_CAPS_RATIO : TEXT_REF;
        probe.font = `${fpx}px "${font.family}"`;
        if (native) probe.letterSpacing = "0px";
        const t = probe.measureText(ch);
        if (i === 0) l = t.actualBoundingBoxLeft;
        r = x + t.actualBoundingBoxRight;
        asc = Math.max(asc, t.actualBoundingBoxAscent);
        desc = Math.max(desc, t.actualBoundingBoxDescent);
        items.push({ ch, x, fpx, w: t.width });
        x += t.width + spacing;
      });
      probe.font = fontCss;
      if (native) probe.letterSpacing = spacing + "px";
      m = { adv: x - spacing, l, r, asc, desc, items };
    } else if (native) {
      const t = probe.measureText(line);
      m = { adv: t.width - spacing, l: t.actualBoundingBoxLeft, r: t.actualBoundingBoxRight, asc: t.actualBoundingBoxAscent, desc: t.actualBoundingBoxDescent, items: null };
    } else {
      let x = 0, l = 0, r = 0, asc = 0, desc = 0;
      [...line].forEach((ch, i) => {
        const t = probe.measureText(ch);
        if (i === 0) l = t.actualBoundingBoxLeft;
        r = x + t.actualBoundingBoxRight;
        asc = Math.max(asc, t.actualBoundingBoxAscent);
        desc = Math.max(desc, t.actualBoundingBoxDescent);
        x += t.width + spacing;
      });
      m = { adv: x - spacing, l, r, asc, desc, items: null };
    }
    // scales, baseline shift and the underline's room (default values change nothing)
    return { adv: m.adv * st.sx, l: m.l * st.sx, r: m.r * st.sx, asc: m.asc * st.sy + shift, desc: Math.max(m.desc * st.sy - shift, ruleDesc), items: m.items };
  };

  const LH = TEXT_REF * st.lead;
  const info = lines.map(measure);
  const maxAdv = Math.max(...info.map((i) => i.adv));
  const xs = info.map((i) => (align === "left" ? 0 : align === "right" ? maxAdv - i.adv : (maxAdv - i.adv) / 2));
  let minX = Infinity, maxX = -Infinity;
  info.forEach((i, k) => {
    if (!lines[k]) return;
    minX = Math.min(minX, xs[k] - i.l);
    maxX = Math.max(maxX, xs[k] + i.r);
  });
  const top = -(lines[0] ? info[0].asc : TEXT_REF * 0.7);
  const last = info.length - 1;
  const bottom = last * LH + (lines[last] ? info[last].desc : 0);
  const pad = TEXT_REF * (0.04 + (st.rot !== 0 ? 0.3 : 0));
  return {
    lines, xs, native, spacing, fontCss, LH, minX, pad, top, st, info, shift,
    boxW: Math.max(1, maxX - minX + 2 * pad),
    boxH: Math.max(1, bottom - top + 2 * pad),
  };
}

function rasterizeText(layer, key, font) {
  const lay = layoutTextBlock(layer, font);
  if (!lay) return { key, dataUrl: null, canvas: null, w: 0, h: 0, boxW: 0, boxH: 0 };
  const { lines, xs, native, spacing, LH, st, info, shift } = lay;
  // bitmap px per TEXT_REF px: 2 px per canvas unit at the bucketed letter size
  let scale = (2 * textSizeBucket(layer)) / TEXT_REF;
  scale = Math.min(scale, TEXT_RASTER_MAX_PX / lay.boxW, TEXT_RASTER_MAX_PX / lay.boxH);

  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(lay.boxW * scale));
  canvas.height = Math.max(1, Math.ceil(lay.boxH * scale));
  const ctx = canvas.getContext("2d");
  ctx.setTransform(scale, 0, 0, scale, -(lay.minX - lay.pad) * scale, -(lay.top - lay.pad) * scale);
  ctx.font = lay.fontCss;
  if ("fontKerning" in ctx) ctx.fontKerning = st.kernNone ? "none" : "auto";
  if (native) ctx.letterSpacing = spacing + "px";
  ctx.fillStyle = layer.textColor || "#e0e0e0";
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  const family = lay.fontCss.replace(/^\d+px /, "");
  const thick = Math.max(1, 0.06 * TEXT_REF * st.sy);
  lines.forEach((line, k) => {
    if (!line) return;
    const by = k * LH - shift; // baseline of this line
    ctx.save();
    ctx.translate(xs[k], by);
    ctx.scale(st.sx, st.sy);
    const items = info[k].items;
    if (items) {
      for (const it of items) {
        ctx.font = `${it.fpx}px ${family}`;
        if (native) ctx.letterSpacing = "0px";
        ctx.save();
        if (st.rot !== 0) {
          ctx.translate(it.x + it.w / 2, -it.fpx * 0.35);
          ctx.rotate((st.rot * Math.PI) / 180);
          ctx.translate(-(it.x + it.w / 2), it.fpx * 0.35);
        }
        ctx.fillText(it.ch, it.x, 0);
        ctx.restore();
      }
    } else if (native) {
      ctx.fillText(line, 0, 0);
    } else {
      let x = 0;
      for (const ch of line) {
        ctx.fillText(ch, x, 0);
        x += ctx.measureText(ch).width + spacing;
      }
    }
    ctx.restore();
    if (st.ul) ctx.fillRect(xs[k], by + 0.08 * TEXT_REF * st.sy, info[k].adv, thick);
    if (st.st) ctx.fillRect(xs[k], by - 0.3 * TEXT_REF * st.sy - thick / 2, info[k].adv, thick);
  });
  return { key, dataUrl: canvas.toDataURL("image/png"), canvas, w: canvas.width, h: canvas.height, boxW: lay.boxW, boxH: lay.boxH };
}

// How big the block bitmap is DISPLAYED, in canvas units: the layout box scaled from
// TEXT_REF to the letter size. Null until the bitmap exists.
function textBlockSize(layer) {
  if (!layer.textBoxW) return null;
  const k = (layer.size || 1) / TEXT_REF;
  return { w: layer.textBoxW * k, h: layer.textBoxH * k };
}

// Projects saved before "size" meant letter size stored the width of the whole block.
// Once the font is available, the letter size that gives the same block width is
// size = TEXT_REF * oldWidth / layoutWidth, so such a layer looks the same as before.
function convertLegacyTextSize(layer) {
  if (layer.textLayout === 2) return;
  const font = resolveFont(layer.fontId);
  if (!font) return; // retried on the next render, once the font has loaded
  const lay = layoutTextBlock(layer, font);
  if (lay) layer.size = Math.min(TEXT_SIZE_MAX, Math.max(TEXT_SIZE_MIN, Math.round((TEXT_REF * (layer.size || 1)) / lay.boxW)));
  layer.textLayout = 2;
  // the panels were filled in with the old width a moment ago
  queueMicrotask(() => {
    refreshControls();
    smRefreshControls();
  });
}

function setLayerRaster(layer, r) {
  const values = {
    imageDataUrl: r.dataUrl,
    imageEl: r.canvas,
    naturalWidth: r.w,
    naturalHeight: r.h,
    textBoxW: r.boxW,
    textBoxH: r.boxH,
    rasterKey: r.key,
  };
  for (const [k, v] of Object.entries(values)) {
    Object.defineProperty(layer, k, { value: v, writable: true, enumerable: false, configurable: true });
  }
  layer.bendCache = null;
  layer.bendCacheFlipped = null;
}

function cacheTextRaster(r) {
  textRasterCache.set(r.key, r);
  let total = 0;
  for (const v of textRasterCache.values()) total += v.w * v.h;
  for (const k of textRasterCache.keys()) {
    if (total <= TEXT_CACHE_MAX_PIXELS || textRasterCache.size <= 1) break;
    const old = textRasterCache.get(k);
    total -= old.w * old.h;
    textRasterCache.delete(k);
  }
}

function rerenderLayerMode(layer) {
  if (state.layers.includes(layer)) render();
  else if (smState.layers.includes(layer)) smRender();
}

// Brings a text layer's bitmap up to date with its parameters. The first bitmap (and
// anything already cached, e.g. after undo or on a duplicate) is applied at once; later
// edits keep showing the previous bitmap until typing pauses, then re-rasterise.
// `immediate` skips that wait — used before exports so they never capture a stale bitmap.
function ensureTextRaster(layer, immediate = false) {
  convertLegacyTextSize(layer);
  const key = textRasterKey(layer);
  if (layer.rasterKey === key) return;
  const cached = textRasterCache.get(key);
  if (cached) {
    setLayerRaster(layer, cached);
    return;
  }
  const font = resolveFont(layer.fontId);
  if (!font) return; // font still loading; fontsChanged() re-renders when it arrives
  if (!immediate && layer.rasterKey !== undefined) {
    clearTimeout(textRasterTimers.get(layer));
    textRasterTimers.set(layer, setTimeout(() => {
      ensureTextRaster(layer, true);
      rerenderLayerMode(layer);
    }, 150));
    return;
  }
  const r = rasterizeText(layer, key, font);
  cacheTextRaster(r);
  setLayerRaster(layer, r);
}

// Circle text is drawn from per-glyph bitmaps made on the spot (getGlyph), so only
// Straight mode's block bitmaps can be stale here.
function flushTextRasters() {
  for (const l of allTextLayers()) {
    if (smState.layers.includes(l)) ensureTextRaster(l, true);
    else convertLegacyTextSize(l);
  }
}

// Short text snippet shown next to a text layer's name in the layer list.
function textSnippet(layer) {
  const t = String(layer.text ?? "").replace(/\s+/g, " ").trim();
  return t.length > 24 ? t.slice(0, 23) + "…" : t;
}

// --- Text along the ring (Circle mode) ---
// Circle text is laid out letter by letter: each glyph is a small bitmap drawn at the
// layer's letter size and placed on the ring by how far along the run it sits. One
// bitmap for the whole phrase would have to span thousands of units (a sentence round a
// big ring) and either blur or hit the bitmap size cap; glyphs stay small, are shared by
// every repeat of a letter, and are cached by (font, character, size step, colour).
// The same layout also draws the unrolled Straight preview.
const GLYPH_MEASURE_SIZE = 400; // advances are measured at this size (em fractions are kept)
const GLYPH_CACHE_MAX_PIXELS = 48e6;
const glyphCache = new Map(); // key -> glyph record, or false for a blank (insertion order = age)
let glyphCachePixels = 0;
const runMeasureCache = new Map();
const capRatioCache = new Map();
let measureContext = null;
let graphemeSegmenter = null;

function getMeasureContext() {
  if (!measureContext) measureContext = document.createElement("canvas").getContext("2d");
  return measureContext;
}

// Letters as the user sees them (a base letter with its accents is one), not UTF-16 units.
function splitClusters(str) {
  if (typeof Intl !== "undefined" && Intl.Segmenter) {
    if (!graphemeSegmenter) graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    return Array.from(graphemeSegmenter.segment(str), (s) => s.segment);
  }
  return Array.from(str);
}

// Pen position and width of every letter of a line, in em, WITH kerning: a letter's pen
// position is the width of the text up to and including it minus its own width, so the
// pair adjustments with the letter before it are included. Letter spacing is added by
// the caller (i * spacing), which keeps this measure independent of it.
function measureRun(font, line, kernNone = false, small = false) {
  const key = font.id + "\u0001" + line + "\u0001" + (kernNone ? 1 : 0) + (small ? 1 : 0);
  const hit = runMeasureCache.get(key);
  if (hit) return hit;
  const ctx = getMeasureContext();
  ctx.font = `${GLYPH_MEASURE_SIZE}px "${font.family}"`;
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  if ("fontKerning" in ctx) ctx.fontKerning = kernNone ? "none" : "auto";
  let run;
  if (small) {
    // small caps: lower-case letters are drawn as capitals at SMALL_CAPS_RATIO of the size;
    // letters are measured one by one (no pair kerning)
    let pen = 0;
    const clusters = splitClusters(line).map((ch0) => {
      const low = ch0 !== ch0.toUpperCase();
      const ch = low ? ch0.toUpperCase() : ch0;
      const k = low ? SMALL_CAPS_RATIO : 1;
      const w = (ctx.measureText(ch).width / GLYPH_MEASURE_SIZE) * k;
      const c = { ch, pen, w, k };
      pen += w;
      return c;
    });
    run = { clusters, total: pen };
  } else {
    let prefix = "";
    const clusters = splitClusters(line).map((ch) => {
      prefix += ch;
      const w = ctx.measureText(ch).width;
      return { ch, pen: (ctx.measureText(prefix).width - w) / GLYPH_MEASURE_SIZE, w: w / GLYPH_MEASURE_SIZE, k: 1 };
    });
    run = { clusters, total: ctx.measureText(line).width / GLYPH_MEASURE_SIZE };
  }
  if ("fontKerning" in ctx) ctx.fontKerning = "auto";
  if (runMeasureCache.size > 200) runMeasureCache.clear();
  runMeasureCache.set(key, run);
  return run;
}

// Cap height as a fraction of the font size: letters are centred on the ring by their cap
// height, so caps sit on the layer's radius whatever the font.
function capRatioOf(font) {
  let r = capRatioCache.get(font.id);
  if (r === undefined) {
    const ctx = getMeasureContext();
    ctx.font = `200px "${font.family}"`;
    r = ctx.measureText("H").actualBoundingBoxAscent / 200;
    if (!(r > 0.2 && r < 1.5)) r = 0.7;
    capRatioCache.set(font.id, r);
  }
  return r;
}

// Where along visible-arc length `t` (degrees, 0 = start of the visible arc) a point is,
// as an angle in the app's convention. Walks the pieces so letters hop over gaps; past
// either end it simply continues, which is how text longer than the arc overlaps on.
function angleAtVisibleParam(pieces, t) {
  if (t < 0) return pieces[0][0] + t;
  let rest = t;
  for (const [a, b] of pieces) {
    if (rest <= b - a) return a + rest;
    rest -= b - a;
  }
  return pieces[pieces.length - 1][1] + rest;
}

const TEXT_LINE_HEIGHT = 1.2; // rows of multi-line circle text, in letter sizes

// Length of the text (the longest line, at the layer's own radius) against the length
// of the visible ring: what the Text panel's hint shows.
function textIsRadial(layer) {
  return layer.textDirection === "radial";
}

// Straight layout: plain text on a straight baseline at the layer's origin, turned as a whole by wordRotation.
function textIsStraight(layer) {
  return layer.type === "text" && layer.textDirection === "straight";
}

function ringTextStats(layer) {
  const font = resolveFont(layer.fontId);
  if (!font) return null;
  const S = Math.max(1, layer.size);
  const sp = ((layer.letterSpacing || 0) / 100) * S;
  const st = textStyle(layer);
  let len = 0;
  for (const line0 of String(layer.text ?? "").split(/\r?\n/)) {
    if (!line0.trim()) continue;
    const run = measureRun(font, st.caps ? line0.toUpperCase() : line0, st.kernNone, st.small);
    len = Math.max(len, run.total * S * st.sx + (run.clusters.length - 1) * sp);
  }
  const arc = visibleArc(layer);
  const deg = arc.pieces.reduce((sum, [a, b]) => sum + (b - a), 0);
  const ring = (deg * Math.PI * layer.radius) / 180;
  const count = Math.max(1, Math.floor(layer.count) || 1);
  return { len: len * count, ring, full: arc.full };
}

// "Text 4,120 of 9,425 units (44%)" under the Fit to arc checkbox, so Letter size can be
// tuned until the phrase fills the ring (or the arc) the way you want.
function updateTextFitHint(layer) {
  const el = document.getElementById("textFitHint");
  const st = ringTextStats(layer);
  if (!st) {
    el.textContent = "";
    return;
  }
  if (textIsStraight(layer)) {
    el.textContent = `Fit to arc does not apply to straight text. Text length ${Math.round(st.len / Math.max(1, Math.floor(layer.count) || 1)).toLocaleString("en-US")} units.`;
    return;
  }
  if (textIsRadial(layer)) {
    el.textContent = `Fit to arc does not apply to radial text. Text length ${Math.round(st.len / Math.max(1, Math.floor(layer.count) || 1)).toLocaleString("en-US")} units along the ray.`;
    return;
  }
  const where = st.full ? "the ring" : "the arc";
  const pct = st.ring > 0 ? Math.round((st.len / st.ring) * 100) : 0;
  const n = (v) => Math.round(v).toLocaleString("en-US");
  el.textContent = `Text length ${n(st.len)} of ${n(st.ring)} units around ${where} (${pct}%).` +
    (pct > 100 && !layer.fitArc ? " Longer than " + where + ": the letters run on and overlap." : "");
}

// The stretches of the visible arc (as [from, to] angle pairs, hopping over gaps) covered
// by the run between visible-arc parameters t0 and t1; past either end it just continues.
function visibleSpans(pieces, t0, t1) {
  const spans = [];
  if (t0 < 0) spans.push([pieces[0][0] + t0, pieces[0][0] + Math.min(0, t1)]);
  let off = 0;
  for (const [a, b] of pieces) {
    const len = b - a;
    const lo = Math.max(t0, off), hi = Math.min(t1, off + len);
    if (hi > lo) spans.push([a + lo - off, a + hi - off]);
    off += len;
  }
  if (t1 > off) {
    const lastEnd = pieces[pieces.length - 1][1];
    spans.push([lastEnd + Math.max(t0, off) - off, lastEnd + t1 - off]);
  }
  return spans;
}

// The glyph positions of a Circle text layer, before the animation spin is added.
// Each repeat (`count`) gets its own slot of the visible arc, so the repeats are even;
// within a slot the alignment decides where the run sits. On a full circle the anchor is
// the layer's start angle (the top by default): left starts there, centre is centred on
// it, right ends there. On a cut arc the slot is the arc itself: left starts at the start
// of the arc, right ends at its end, centre sits in the middle. Fit to arc spreads extra
// spacing so a slot is filled end to end (on a full circle the repeats then run on
// seamlessly). Further lines are rows one line height further inward.
function ringTextLayout(layer) {
  const font = resolveFont(layer.fontId);
  if (!font) return null;
  const S = Math.max(1, layer.size);
  const sp = ((layer.letterSpacing || 0) / 100) * S;
  const st = textStyle(layer);
  const align = layer.textAlign || "center";
  const arc = visibleArc(layer);
  const totalDeg = arc.pieces.reduce((sum, [a, b]) => sum + (b - a), 0);
  const count = Math.max(1, Math.floor(layer.count) || 1);
  const slotDeg = totalDeg / count;
  const glyphs = [];
  const rules = []; // one entry per drawn line of text (for underline / strikethrough)
  String(layer.text ?? "").split(/\r?\n/).forEach((line0, row) => {
    const rowR = layer.radius - row * S * st.lead; // leading: each line one step further in
    if (!line0.trim() || rowR <= 0) return;
    const line = st.caps ? line0.toUpperCase() : line0;
    const run = measureRun(font, line, st.kernNone, st.small);
    const n = run.clusters.length;
    const runLen = run.total * S * st.sx + (n - 1) * sp;
    const slotLen = ((slotDeg * Math.PI) / 180) * rowR;
    let extra = 0;
    if (layer.fitArc && n > 1) {
      // closed circle: n gaps per repeat (the one after the last letter included)
      extra = Math.max(-0.25 * S, (slotLen - runLen) / (arc.full ? n : n - 1));
    }
    const fitted = runLen + (n - 1) * extra;
    const from = align === "left" ? 0 : align === "right" ? -fitted : -fitted / 2;
    for (let c = 0; c < count; c++) {
      const slotStart = c * slotDeg;
      const anchor = arc.full ? slotStart : slotStart + (align === "left" ? 0 : align === "right" ? slotDeg : slotDeg / 2);
      // Flip horizontally mirrors the whole run: reflected about the anchor (full
      // circle) or the middle of the slot (cut arc), so it stays where the arc is.
      const pivot = arc.full ? anchor : slotStart + slotDeg / 2;
      run.clusters.forEach((cl, i) => {
        const centre = from + cl.pen * S * st.sx + i * (sp + extra) + (cl.w * S * st.sx) / 2; // length from the anchor
        let t = anchor + ((centre / rowR) * 180) / Math.PI;
        if (layer.flipHorizontal) t = 2 * pivot - t;
        glyphs.push({ ch: cl.ch, angle: angleAtVisibleParam(arc.pieces, t), row, rowR, copy: c, adv: cl.w * S, k: cl.k });
      });
      let t0 = anchor + ((from / rowR) * 180) / Math.PI;
      let t1 = t0 + ((fitted / rowR) * 180) / Math.PI;
      if (layer.flipHorizontal) [t0, t1] = [2 * pivot - t1, 2 * pivot - t0];
      rules.push({ row, rowR, copy: c, spans: visibleSpans(arc.pieces, t0, t1) });
    }
  });
  return { font, glyphs, rules, st, capHalf: (capRatioOf(font) * S) / 2 };
}

// Radial text: the same run laid along a straight ray from the layer's centre. `u` is the
// distance along the reading direction from the start point (at the layer Radius on the
// ray), `w` the sideways row offset (lines stack to the reader's "down" side). One copy
// per angle of layerAngles (Count, Start angle, arc cut and gaps all apply).
function radialTextLayout(layer) {
  const font = resolveFont(layer.fontId);
  if (!font) return null;
  const S = Math.max(1, layer.size);
  const sp = ((layer.letterSpacing || 0) / 100) * S;
  const st = textStyle(layer);
  const align = layer.textAlign || "center";
  const angles = layerAngles(layer);
  const glyphs = [];
  const rules = [];
  String(layer.text ?? "").split(/\r?\n/).forEach((line0, row) => {
    if (!line0.trim()) return;
    const w = row * S * st.lead;
    const line = st.caps ? line0.toUpperCase() : line0;
    const run = measureRun(font, line, st.kernNone, st.small);
    const n = run.clusters.length;
    const runLen = run.total * S * st.sx + (n - 1) * sp;
    const from = align === "left" ? 0 : align === "right" ? -runLen : -runLen / 2;
    const sgn = layer.flipHorizontal ? -1 : 1; // Flip horizontally mirrors the run about the anchor
    angles.forEach((ang, c) => {
      run.clusters.forEach((cl, i) => {
        const centre = from + cl.pen * S * st.sx + i * sp + (cl.w * S * st.sx) / 2;
        glyphs.push({ ch: cl.ch, u: sgn * centre, w, row, copy: c, adv: cl.w * S, k: cl.k });
      });
      const a = sgn * from, b = sgn * (from + runLen);
      rules.push({ row, w, copy: c, u0: Math.min(a, b), u1: Math.max(a, b) });
    });
  });
  return { font, glyphs, rules, st, capHalf: (capRatioOf(font) * S) / 2, angles };
}

// Where a radial text glyph / rule point sits: the start point on the ray at the layer radius,
// then u along the reading direction and w to the reader's down side (before the origin shift).
function radialFrame(layer, baseAngle, spin) {
  const th = ((baseAngle + spin) * Math.PI) / 180;
  const inward = layer.textRead === "inward";
  const rho = th - Math.PI / 2 + (inward ? Math.PI : 0);
  const ex = Math.cos(rho), ey = Math.sin(rho);
  const px = CENTER + layer.radius * Math.sin(th), py = CENTER - layer.radius * Math.cos(th);
  return { px, py, ex, ey, rotDeg: (rho * 180) / Math.PI, at: (u, w) => [px + ex * u - ey * w, py + ey * u + ex * w] };
}

function drawRadialText(g, layer) {
  const layout = radialTextLayout(layer);
  if (!layout) return;
  const spin = layerSpinDeg(layer);
  const frames = layout.angles.map((a) => radialFrame(layer, a, spin));
  appendTextGlyphs(g, layer, layout, "tg", (gl) => {
    const f = frames[gl.copy];
    const [x, y] = f.at(gl.u, gl.w);
    return { x, y, rotation: f.rotDeg + layer.rotation };
  });
  appendTextRules(g, layer, layout, (rule, off) => {
    const f = frames[rule.copy];
    const [x0, y0] = f.at(rule.u0, rule.w - off);
    const [x1, y1] = f.at(rule.u1, rule.w - off);
    return `M ${fmt(x0)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y1)} `;
  });
}

// Straight text: one copy of the run on a straight baseline at the layer's origin (the canvas centre
// before the layer's origin shift). `u` runs along the baseline from the origin (left / centre / right
// alignment decides where the run starts), `w` is the row offset to the reader's down side. The origin sits
// on the vertical middle of the text block: the middle of the cap height of the middle line (an even number
// of lines straddles it). Count, Start angle, arc cuts and gaps do not apply.
function straightTextLayout(layer) {
  const font = resolveFont(layer.fontId);
  if (!font) return null;
  const S = Math.max(1, layer.size);
  const sp = ((layer.letterSpacing || 0) / 100) * S;
  const st = textStyle(layer);
  const align = layer.textAlign || "center";
  const glyphs = [];
  const rules = [];
  const lines = String(layer.text ?? "").split(/\r?\n/);
  const mid = (lines.length - 1) / 2;
  lines.forEach((line0, row) => {
    if (!line0.trim()) return;
    const w = (row - mid) * S * st.lead;
    const line = st.caps ? line0.toUpperCase() : line0;
    const run = measureRun(font, line, st.kernNone, st.small);
    const n = run.clusters.length;
    const runLen = run.total * S * st.sx + (n - 1) * sp;
    const from = align === "left" ? 0 : align === "right" ? -runLen : -runLen / 2;
    const sgn = layer.flipHorizontal ? -1 : 1; // Flip horizontally mirrors the run about the origin
    run.clusters.forEach((cl, i) => {
      const centre = from + cl.pen * S * st.sx + i * sp + (cl.w * S * st.sx) / 2;
      glyphs.push({ ch: cl.ch, u: sgn * centre, w, row, copy: 0, adv: cl.w * S, k: cl.k });
    });
    const a = sgn * from, b = sgn * (from + runLen);
    rules.push({ row, w, copy: 0, u0: Math.min(a, b), u1: Math.max(a, b) });
  });
  return { font, glyphs, rules, st, capHalf: (capRatioOf(font) * S) / 2 };
}

function textWordRotation(layer) {
  const v = Number(layer.wordRotation);
  return Number.isFinite(v) ? v : 0;
}

// The turn frame of a straight text: word rotation plus the animation spin, about the origin (canvas centre).
function straightTextFrame(layer, spin) {
  const rot = textWordRotation(layer) + spin;
  const rad = (rot * Math.PI) / 180;
  const ex = Math.cos(rad), ey = Math.sin(rad);
  return { rotDeg: rot, at: (u, w) => [CENTER + ex * u - ey * w, CENTER + ey * u + ex * w] };
}

function drawStraightText(g, layer) {
  const layout = straightTextLayout(layer);
  if (!layout) return;
  const f = straightTextFrame(layer, layerSpin(layer));
  appendTextGlyphs(g, layer, layout, "tg", (gl) => {
    const [x, y] = f.at(gl.u, gl.w);
    return { x, y, rotation: f.rotDeg + layer.rotation };
  });
  appendTextRules(g, layer, layout, (rule, off) => {
    const [x0, y0] = f.at(rule.u0, rule.w - off);
    const [x1, y1] = f.at(rule.u1, rule.w - off);
    return `M ${fmt(x0)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y1)} `;
  });
}

// Where the text of a layer sits now, as the middle of its glyph positions (canvas coordinates, origin shift
// included); null without glyphs. Used to keep the text where it is when the layout is switched to Straight.
function textVisualCentre(layer) {
  const p = placementOf(layer);
  const pts = [];
  if (textIsRadial(layer)) {
    const layout = radialTextLayout(layer);
    if (!layout) return null;
    const f = radialFrame(layer, layout.angles[0], 0);
    for (const gl of layout.glyphs) if (gl.copy === 0) pts.push(f.at(gl.u, gl.w));
  } else {
    const layout = ringTextLayout(layer);
    if (!layout) return null;
    for (const gl of layout.glyphs) {
      if (gl.copy !== 0) continue;
      const a = ((gl.angle - 90) * Math.PI) / 180;
      pts.push([CENTER + gl.rowR * Math.cos(a), CENTER + gl.rowR * Math.sin(a)]);
    }
  }
  if (!pts.length) return null;
  const xs = pts.map((q) => q[0] + p.originX), ys = pts.map((q) => q[1] + p.originY);
  return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
}

// --- Glyph bitmaps ---
// Drawn at 2 bitmap px per canvas unit, with the size rounded up to steps of 20 units so
// dragging Letter size doesn't re-make every glyph on each tick.
function glyphRasterSize(S) {
  return Math.min(960, Math.max(40, Math.ceil(S / 20) * 40));
}

function rasterizeGlyph(font, ch, F, colour) {
  const ctx = getMeasureContext();
  ctx.font = `${F}px "${font.family}"`;
  const m = ctx.measureText(ch);
  const left = m.actualBoundingBoxLeft;
  const right = m.actualBoundingBoxRight;
  const asc = m.actualBoundingBoxAscent;
  const desc = m.actualBoundingBoxDescent;
  if (!(left + right > 0) || !(asc + desc > 0)) return false; // blank (a space)
  const pad = Math.ceil(F * 0.04) + 1;
  const ox = Math.ceil(left) + pad; // pen position inside the bitmap
  const oy = Math.ceil(asc) + pad; // baseline inside the bitmap
  const w = ox + Math.ceil(right) + pad;
  const h = oy + Math.ceil(desc) + pad;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const c = canvas.getContext("2d");
  c.font = `${F}px "${font.family}"`;
  c.fillStyle = colour;
  c.textBaseline = "alphabetic";
  c.fillText(ch, ox, oy);
  return { url: canvas.toDataURL("image/png"), w, h, ox, oy, F };
}

const glyphLastKey = new Map(); // font|char|colour -> the key of the glyph last drawn for it

function getGlyph(font, ch, S, colour) {
  const F = glyphRasterSize(S);
  const key = [font.id, ch, F, colour].join("\u0001");
  const base = [font.id, ch, colour].join("\u0001");
  let rec = glyphCache.get(key);
  if (rec === undefined && drafting) {
    // While a gesture runs (dragging Letter size, say) no new bitmap is made when one of another size
    // exists: it is shown scaled (appendTextGlyphs uses S / rec.F); the settle render makes the right one.
    const near = glyphCache.get(glyphLastKey.get(base));
    if (near) return near;
  }
  if (rec === undefined) {
    rec = rasterizeGlyph(font, ch, F, colour);
    if (rec) {
      rec.key = key;
      glyphCachePixels += rec.w * rec.h;
    }
    glyphCache.set(key, rec);
    glyphLastKey.set(base, key);
    for (const k of glyphCache.keys()) {
      if (glyphCachePixels <= GLYPH_CACHE_MAX_PIXELS || glyphCache.size <= 1) break;
      const old = glyphCache.get(k);
      if (old) glyphCachePixels -= old.w * old.h;
      glyphCache.delete(k);
    }
  }
  else if (rec) glyphLastKey.set(base, key);
  return rec;
}

const fmt = (n) => Math.round(n * 1000) / 1000;

// Shared by the ring editor and the unrolled preview: draws every glyph of `layout`
// into `g`. `place(glyph)` gives the glyph's position and its upright rotation; the
// flips, Rotation and the centring on the cap height are common to both.
function appendTextGlyphs(g, layer, layout, idPrefix, place) {
  const S = Math.max(1, layer.size);
  const colour = layer.textColor || "#e0e0e0";
  const st = layout.st;
  const defs = document.createElementNS(SVG_NS, "defs");
  const ids = new Map();
  const items = [];
  for (const gl of layout.glyphs) {
    const Sg = S * (gl.k || 1); // small caps draw their capitals smaller
    const rec = getGlyph(layout.font, gl.ch, Sg, colour);
    if (!rec) continue;
    const idKey = rec.key + "\u0001" + fmt(Sg);
    let id = ids.get(idKey);
    if (!id) {
      id = `${idPrefix}-${layer.id}-${ids.size}`;
      ids.set(idKey, id);
      const u = Sg / rec.F;
      const img = document.createElementNS(SVG_NS, "image");
      img.setAttribute("id", id);
      img.setAttribute("href", rec.url);
      img.setAttribute("x", fmt(-rec.ox * u));
      img.setAttribute("y", fmt(-rec.oy * u));
      img.setAttribute("width", fmt(rec.w * u));
      img.setAttribute("height", fmt(rec.h * u));
      defs.appendChild(img);
    }
    const p = place(gl);
    // Same flip rules as every motif layer: Flip vertically mirrors each letter top to
    // bottom (alternate flip does it on every other repeat), Flip horizontally mirrors
    // the run (positions are mirrored in ringTextLayout) and each letter too.
    const flippedV = layer.alternateFlip ? (gl.copy % 2 === 1) !== !!layer.flip : !!layer.flip;
    const sx = layer.flipHorizontal ? -1 : 1;
    const sy = flippedV ? -1 : 1;
    const scalePart = sx !== 1 || sy !== 1 ? ` scale(${sx},${sy})` : "";
    // baseline shift (up/outward, before the flips), the letter's own turn and its width / height scale
    const shiftPart = st.base ? ` translate(0 ${fmt(-st.base * S)})` : "";
    const turnPart = st.rot ? ` rotate(${fmt(st.rot)})` : "";
    const stretchPart = st.sx !== 1 || st.sy !== 1 ? ` scale(${fmt(st.sx)},${fmt(st.sy)})` : "";
    const itemG = document.createElementNS(SVG_NS, "g");
    itemG.setAttribute(
      "transform",
      `translate(${fmt(p.x)} ${fmt(p.y)}) rotate(${fmt(p.rotation)})${shiftPart}${scalePart}${turnPart}${stretchPart} translate(${fmt(-gl.adv / 2)} ${fmt(layout.capHalf)})`
    );
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${id}`);
    itemG.appendChild(use);
    items.push(itemG);
  }
  if (items.length === 0) return;
  g.appendChild(defs);
  for (const el of items) g.appendChild(el);
}

// Underline / strikethrough: ONE path per layer (a sub-path per line and repeat, split where
// the arc has gaps). `offsets` are measured outward from the line's centre; the stroke is the
// text colour, its width follows the letter size.
function textRuleOffsets(layer, layout) {
  const S = Math.max(1, layer.size);
  const st = layout.st;
  const baseline = st.base * S - layout.capHalf * st.sy;
  const list = [];
  if (st.ul) list.push(baseline - 0.12 * S * st.sy);
  if (st.st) list.push(baseline + 0.28 * S * st.sy);
  return { list, width: Math.max(1, 0.06 * S * st.sy) };
}

function appendTextRules(g, layer, layout, segment) {
  const { list, width } = textRuleOffsets(layer, layout);
  if (!list.length) return;
  let d = "";
  for (const rule of layout.rules) for (const off of list) d += segment(rule, off);
  if (!d) return;
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("class", "text-rule");
  path.setAttribute("d", d.trim());
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", layer.textColor || "#e0e0e0");
  path.setAttribute("stroke-width", fmt(width));
  g.appendChild(path);
}

function drawRingText(g, layer) {
  convertLegacyTextSize(layer);
  if (textIsStraight(layer)) return drawStraightText(g, layer);
  if (textIsRadial(layer)) return drawRadialText(g, layer);
  const layout = ringTextLayout(layer);
  if (!layout) return;
  // Same continuous degrees/second spin as distributeAngles: it shifts the POSITION.
  const spin = layerSpinDeg(layer);
  appendTextGlyphs(g, layer, layout, "tg", (gl) => {
    const angle = gl.angle + spin;
    const a = ((angle - 90) * Math.PI) / 180;
    return {
      x: CENTER + gl.rowR * Math.cos(a),
      y: CENTER + gl.rowR * Math.sin(a),
      rotation: (layer.followRing ? angle : 0) + layer.rotation,
    };
  });
  appendTextRules(g, layer, layout, (rule, off) => {
    const r = rule.rowR + off;
    if (!(r > 0)) return "";
    let d = "";
    const pt = (ang) => {
      const a = (((ang + spin) - 90) * Math.PI) / 180;
      return `${fmt(CENTER + r * Math.cos(a))} ${fmt(CENTER + r * Math.sin(a))}`;
    };
    for (const [a0, a1] of rule.spans) {
      const parts = Math.max(1, Math.ceil(Math.abs(a1 - a0) / 90));
      d += `M ${pt(a0)} `;
      for (let i = 1; i <= parts; i++) d += `A ${fmt(r)} ${fmt(r)} 0 0 1 ${pt(a0 + ((a1 - a0) * i) / parts)} `;
    }
    return d;
  });
}

// The same run on the unrolled strip: arc length along the glyph's own row becomes x,
// the row's radius becomes y (like distributeStraight, letters stay upright there).
function drawRingTextStrip(g, layer, maxR, padY, centerX) {
  convertLegacyTextSize(layer);
  if (textIsRadial(layer) || textIsStraight(layer)) return; // radial and straight text have no unrolled form: not shown in the preview
  const layout = ringTextLayout(layer);
  if (!layout) return;
  const spin = layerSpinDeg(layer);
  appendTextGlyphs(g, layer, layout, "tgs", (gl) => {
    let norm = (((gl.angle + spin) % 360) + 360) % 360;
    if (norm > 180) norm -= 360;
    return { x: centerX + ((norm * Math.PI) / 180) * gl.rowR, y: radiusToStraightY(gl.rowR, maxR, padY), rotation: layer.rotation };
  });
  appendTextRules(g, layer, layout, (rule, off) => {
    const y = radiusToStraightY(rule.rowR, maxR, padY) - off;
    let d = "";
    for (const [a0, a1] of rule.spans) {
      let norm = ((((a0 + spin) % 360) + 360) % 360);
      if (norm > 180) norm -= 360;
      const x0 = centerX + ((norm * Math.PI) / 180) * rule.rowR;
      d += `M ${fmt(x0)} ${fmt(y)} L ${fmt(x0 + (((a1 - a0) * Math.PI) / 180) * rule.rowR)} ${fmt(y)} `;
    }
    return d;
  });
}

function getActiveLayer() {
  return state.layers.find((l) => l.id === state.activeLayerId) || null;
}

// Shown in a number box when the selected layers don't agree on that value. Deliberately
// an EN DASH, not an ASCII "-": the number inputs accept "-" as the start of a negative
// number and as a math operator, so a plain hyphen here could be read back as real input.
// An en dash matches neither the expression whitelist nor Number(), so it can only ever
// be replaced, never accidentally applied.
const MIXED_VALUE_TEXT = "–";

// Which layer property each control edits. Used ONLY to detect "the selected layers
// disagree here, show a dash" — the actual writing is still done by each control's own
// apply function. Kept as one table rather than threaded through ~70 bindControl calls so
// the whole mapping stays visible and greppable in one place.
const CONTROL_PROPERTY = {
  layerOpacity: "opacity", layerAnimSpeed: "animSpeed", layerMask: "mask",
  ringRadius: "radius", ringStrokeWidth: "strokeWidth", ringStrokeColor: "strokeColor", ringFillOn: "fillOn", ringFillColor: "fillColor",
  motifRadius: "radius", motifSize: "size", motifCount: "count", motifStartAngle: "startAngle",
  motifRotation: "rotation", motifBend: "bend", motifFlip: "flip",
  motifFlipHorizontal: "flipHorizontal", motifAlternateFlip: "alternateFlip", motifFollowRing: "followRing",
  lineRadius: "radius", lineLength: "length", lineStrokeWidth: "strokeWidth", lineStrokeColor: "strokeColor",
  lineCount: "count", lineStartAngle: "startAngle", lineRotation: "rotation", lineFollowRing: "followRing",
  shapeKind: "shapeKind", shapeRadius: "radius", shapeSize: "size", shapeSizeY: "sizeY",
  shapeRotation: "rotation", shapeFollowRing: "followRing", shapeBend: "bend",
  shapeFillColor: "fillColor", shapeFillOpacity: "fillOpacity",
  shapeStrokeWidth: "strokeWidth", shapeStrokeColor: "strokeColor",
  shapeCount: "count", shapeStartAngle: "startAngle",
  shapeFlip: "flip", shapeFlipHorizontal: "flipHorizontal", shapeAlternateFlip: "alternateFlip", shapeFlipOffset: "flipOffset",
  textFont: "fontId", textColor: "textColor", textLetterSpacing: "letterSpacing", textAlign: "textAlign", textFitArc: "fitArc", textDirection: "textDirection", textRead: "textRead", textWordRotation: "wordRotation",
  textLeading: "leading", textKerning: "kerning", textScaleX: "scaleX", textScaleY: "scaleY", textBaseline: "baselineShift", textCharRotation: "charRotation",
  textAllCaps: "allCaps", textSmallCaps: "smallCaps", textUnderline: "underline", textStrike: "strike",
  straightAngle: "angle", straightLength: "length", straightOffset: "offset", straightStrokeWidth: "strokeWidth",
  straightStrokeColor: "strokeColor", straightStyle: "lineStyle", straightDashLength: "dashLength",
  straightDashGap: "dashGap", straightCount: "count",
  placeOriginX: "originX", placeOriginY: "originY", placeMirror: "mirror",
  placeArcStart: "arcStart", placeArcSweep: "arcSweep", placeGapCount: "gapCount", placeGapSize: "gapSize",

  smTextFont: "fontId", smTextColor: "textColor", smTextLetterSpacing: "letterSpacing", smTextAlign: "textAlign",
  smTextLeading: "leading", smTextKerning: "kerning", smTextScaleX: "scaleX", smTextScaleY: "scaleY", smTextBaseline: "baselineShift", smTextCharRotation: "charRotation",
  smTextAllCaps: "allCaps", smTextSmallCaps: "smallCaps", smTextUnderline: "underline", smTextStrike: "strike",
  smLayerOpacity: "opacity", smLayerAnimSpeed: "animSpeed",
  smGuidePosition: "position", smGuideStrokeWidth: "strokeWidth", smGuideStrokeColor: "strokeColor",
  smMotifPosition: "position", smMotifSize: "size", smMotifCount: "count", smMotifStartOffset: "startOffset",
  smMotifRotation: "rotation", smMotifFlip: "flip", smMotifFlipHorizontal: "flipHorizontal",
  smMotifAlternateFlip: "alternateFlip",
  smLinePosition: "position", smLineLength: "length", smLineStrokeWidth: "strokeWidth",
  smLineStrokeColor: "strokeColor", smLineCount: "count", smLineStartOffset: "startOffset",
  smLineRotation: "rotation",
  smShapeKind: "shapeKind", smShapePosition: "position", smShapeSize: "size", smShapeSizeY: "sizeY",
  smShapeRotation: "rotation", smShapeFillColor: "fillColor", smShapeFillOpacity: "fillOpacity",
  smShapeStrokeWidth: "strokeWidth", smShapeStrokeColor: "strokeColor",
  smShapeCount: "count", smShapeStartOffset: "startOffset",
  smShapeFlip: "flip", smShapeFlipHorizontal: "flipHorizontal", smShapeAlternateFlip: "alternateFlip", smShapeFlipOffset: "flipOffset",
};

// Every selected layer, self-healing: any code path that changed the active layer without
// touching the multi-selection (adding, removing, converting, undo, loading a project)
// collapses harmlessly back to a single selection here, so those call sites don't each
// need to remember to clear it.
function getSelectedLayersFrom(target) {
  if (target.activeLayerId == null) return [];
  const ids = Array.isArray(target.selectedLayerIds) ? target.selectedLayerIds : [];
  if (!ids.includes(target.activeLayerId)) target.selectedLayerIds = [target.activeLayerId];
  return target.selectedLayerIds.map((id) => target.layers.find((l) => l.id === id)).filter(Boolean);
}

// Resolves a click into a new selection. Ctrl/Shift-click combines layers of ANY types: a
// mixed selection edits only what every one of them has (see refreshControls), and moves,
// duplicates and removes as a whole.
function resolveSelection(target, id, opts) {
  const layer = target.layers.find((l) => l.id === id);
  if (!layer) return;
  getSelectedLayersFrom(target);
  target.selGroup = null; // a layer pick is never "the group" (see markGroupSelection)

  if (opts.toggle) {
    const ids = new Set(target.selectedLayerIds);
    if (ids.has(id) && ids.size > 1) ids.delete(id);
    else ids.add(id);
    target.selectedLayerIds = [...ids];
    target.activeLayerId = ids.has(id) ? id : target.selectedLayerIds[target.selectedLayerIds.length - 1];
    return;
  }
  if (opts.range && target.activeLayerId != null) {
    const a = target.layers.findIndex((l) => l.id === target.activeLayerId);
    const b = target.layers.findIndex((l) => l.id === id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    target.selectedLayerIds = target.layers.slice(lo, hi + 1).map((l) => l.id);
    target.activeLayerId = id;
    return;
  }
  target.selectedLayerIds = [id];
  target.activeLayerId = id;
}

// Writes a dash into any field whose value isn't shared across the whole selection, and
// puts checkboxes into the browser's native indeterminate state for the same reason.
// Runs after the normal refresh has already filled every field from the active layer.
function markMixedFields(layers) {
  const multiple = layers.length > 1;
  for (const [id, prop] of Object.entries(CONTROL_PROPERTY)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const mixed = multiple && layers.some((l) => l[prop] !== layers[0][prop]);
    if (el.type === "checkbox") {
      el.indeterminate = mixed;
      continue;
    }
    if (!mixed) continue;
    // A select has no number box to put a dash in; one with a hidden "" option (see
    // placeMirror) shows that instead of silently displaying only the active layer's value.
    if (el.tagName === "SELECT") {
      if (el.querySelector('option[value=""]')) el.value = "";
      continue;
    }
    const numEl = document.getElementById(id + "Num");
    if (numEl && document.activeElement !== numEl) numEl.value = MIXED_VALUE_TEXT;
  }
}

// Any layer can turn into any other layer type — shared by both modes (a Straight-mode
// layer is never actually type "ring", so including it here is harmless there, and vice
// versa for "guide"). Ring/Guide have none of Motif/Line/Shape's "distributed copies"
// fields (count, start angle/offset, rotation, follow-ring) — converting into or out of
// them just carries over whatever the two types both have.
const CONVERTIBLE_TYPES = ["ring", "guide", "motif", "line", "shape", "text"];

// Builds a fresh layer of newType (so every field the new type needs gets its normal
// default) and carries over only the fields the two types actually share — checking
// "does the fresh object even have this key" instead of a hardcoded field list is what
// lets Ring (missing count/startAngle/rotation/followRing) fall out of this for free,
// rather than needing its own special-cased branch.
function convertLayerType(layer, newType) {
  const factories = { ring: createRingLayer, motif: createMotifLayer, line: createLineLayer, shape: createShapeLayer, text: createTextLayer };
  const fresh = factories[newType](layer.name, layer.radius);
  fresh.id = layer.id;
  if (layer.groupId != null) fresh.groupId = layer.groupId;
  for (const key of ["count", "startAngle", "rotation", "followRing", "animSpeed", "visible", "flip", "flipHorizontal", "alternateFlip", "flipOffset", ...PLACEMENT_KEYS]) {
    if (key in fresh && key in layer) fresh[key] = layer[key];
  }
  carryMotifLook(layer, fresh);
  if (layer.opacity != null) fresh.opacity = layer.opacity;
  if (layer.mask) fresh.mask = true;
  return fresh;
}

// Asset <-> Text. Text -> Asset bakes the text into a flat bitmap of the whole block, as
// wide as the text is at its letter size but at most 1250 units (the Size slider's range),
// so a long sentence is scaled down. Asset -> Text keeps the new layer's default letter
// size: an asset's width says nothing about letter size.
function carryMotifLook(from, to) {
  if (from.type === "text" && to.type === "motif") {
    ensureTextRaster(from, true);
    if (from.imageDataUrl) {
      const block = textBlockSize(from);
      to.size = Math.min(1250, Math.max(25, Math.round(block.w)));
      to.bend = 0;
      to.imageDataUrl = from.imageDataUrl;
      to.imageName = textSnippet(from) || "text";
      to.naturalWidth = from.naturalWidth;
      to.naturalHeight = from.naturalHeight;
      to.imageEl = from.imageEl;
    }
    return;
  }
  if (from.type === "motif" && to.type === "motif") {
    to.size = from.size;
    if ("bend" in from) to.bend = from.bend;
  }
}

// --- History (undo) ---
// Snapshot-before-mutate: every layer-array/field mutation pushes the PRE-mutation
// state first. Continuous drags (sliders/color pickers) are debounced into a single
// checkpoint per gesture via the 'change' event (see bindControl), so undo reverts a
// whole drag, not every intermediate tick.

const HISTORY_LIMIT = 50;
const historyStack = [];
const redoStack = [];
let historyGestureOpen = false;

function snapshotLayers(layers) {
  return layers.map((l) => {
    const copy = JSON.parse(JSON.stringify(l));
    copy.imageEl = null; // can't survive JSON; reloaded from imageDataUrl on restore
    delete copy.bendCache; // derived cache, recomputed on demand
    delete copy.bendCacheFlipped;
    return copy;
  });
}

function pushHistory() {
  historyStack.push({
    layers: snapshotLayers(state.layers),
    groups: JSON.parse(JSON.stringify(state.groups)),
    activeLayerId: state.activeLayerId,
    mask: JSON.parse(JSON.stringify(state.mask)),
    roughness: state.roughness,
    scaleStrokes: state.scaleStrokes,
    brush: { ...state.brush },
  });
  if (historyStack.length > HISTORY_LIMIT) historyStack.shift();
  redoStack.length = 0; // a fresh change invalidates whatever redo branch existed
}

// After restoring a snapshot, motif layers need their Image element reloaded from
// imageDataUrl (the only part of an <img> that survives JSON cloning) before bend can
// re-render — flat rendering doesn't need it, so this is fire-and-forget.
function reloadMissingImages(layers, onLoaded) {
  for (const l of layers) {
    if (l.type === "motif" && l.imageDataUrl && !l.imageEl) {
      const img = new Image();
      img.onload = () => {
        l.imageEl = img;
        onLoaded();
      };
      img.src = l.imageDataUrl;
    }
  }
}

function undo() {
  if (historyStack.length === 0) return;
  redoStack.push({
    layers: snapshotLayers(state.layers),
    groups: JSON.parse(JSON.stringify(state.groups)),
    activeLayerId: state.activeLayerId,
    mask: JSON.parse(JSON.stringify(state.mask)),
    roughness: state.roughness,
    scaleStrokes: state.scaleStrokes,
    brush: { ...state.brush },
  });
  const snap = historyStack.pop();
  state.layers = snap.layers;
  state.groups = snap.groups || [];
  state.activeLayerId = snap.activeLayerId;
  state.mask = snap.mask;
  state.roughness = snap.roughness ?? state.roughness;
  state.scaleStrokes = snap.scaleStrokes ?? state.scaleStrokes;
  state.brush = snap.brush ? { ...snap.brush } : state.brush;
  setFieldValue("roughness", state.roughness);
  refreshBrushControls();
  reloadMissingImages(state.layers, render);
  renderLayerList();
  refreshControls();
  refreshMaskControls();
  render();
  // A restored snapshot can bring animation speeds back with it (undoing a Zero Speeds,
  // say), and the loop will have stopped itself while they were all zero — so it needs
  // starting again here, exactly like the controls that set a speed directly do.
  ensureAnimationRunning();
}

function redo() {
  if (redoStack.length === 0) return;
  historyStack.push({
    layers: snapshotLayers(state.layers),
    groups: JSON.parse(JSON.stringify(state.groups)),
    activeLayerId: state.activeLayerId,
    mask: JSON.parse(JSON.stringify(state.mask)),
    roughness: state.roughness,
    scaleStrokes: state.scaleStrokes,
    brush: { ...state.brush },
  });
  const snap = redoStack.pop();
  state.layers = snap.layers;
  state.groups = snap.groups || [];
  state.activeLayerId = snap.activeLayerId;
  state.mask = snap.mask;
  state.roughness = snap.roughness ?? state.roughness;
  state.scaleStrokes = snap.scaleStrokes ?? state.scaleStrokes;
  state.brush = snap.brush ? { ...snap.brush } : state.brush;
  setFieldValue("roughness", state.roughness);
  refreshBrushControls();
  reloadMissingImages(state.layers, render);
  renderLayerList();
  refreshControls();
  refreshMaskControls();
  render();
  ensureAnimationRunning(); // same reasoning as undo()
}

// --- Layer management ---

function addRingLayer() {
  pushHistory();
  const layer = createRingLayer(`Ring ${nextLayerId}`, nextDefaultRadius());
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function addMotifLayer() {
  pushHistory();
  const layer = createMotifLayer(`Asset ${nextLayerId}`, nextDefaultRadius());
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function addLineLayer() {
  pushHistory();
  const layer = createLineLayer(`Line ${nextLayerId}`, nextDefaultRadius());
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function addShapeLayer() {
  pushHistory();
  const layer = createShapeLayer(`Shape ${nextLayerId}`, nextDefaultRadius());
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function addTextLayer() {
  pushHistory();
  const layer = createTextLayer(`Text ${nextLayerId}`, nextDefaultRadius());
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function addStraightLayer() {
  pushHistory();
  const layer = createStraightLayer(`Straight ${nextLayerId}`);
  state.layers.push(layer);
  state.activeLayerId = layer.id;
  renderLayerList();
  refreshControls();
  render();
}

function duplicateLayer() {
  duplicateSelection(circleApi);
}

function removeLayer() {
  removeSelection(circleApi);
}

function clearLayers() {
  if (state.layers.length === 0) return;
  pushHistory();
  state.layers = [];
  state.groups = [];
  state.activeLayerId = null;
  renderLayerList();
  refreshControls();
  render();
}

// Rolled within a tighter -1.5..1.5 than the slider's own -5..5 range — fast random
// spins tend to look chaotic, whereas the full range stays available for anyone who
// wants to dial in a faster speed by hand. Ring excluded (see layerAnimSpeedField),
// since spinning a plain circle wouldn't be visible anyway.
function randomizeAnimSpeeds() {
  const targets = state.layers.filter((l) => l.type !== "ring");
  if (targets.length === 0) return;
  pushHistory();
  for (const l of targets) l.animSpeed = Math.round((Math.random() * 3 - 1.5) * 100) / 100;
  refreshControls();
  render();
  ensureAnimationRunning();
}

// Same target set as randomizeAnimSpeeds — a quick "stop everything" next to the
// "randomize everything" button.
function zeroAnimSpeeds() {
  const targets = state.layers.filter((l) => l.type !== "ring" || l.animSpeed);
  if (targets.length === 0) return;
  pushHistory();
  for (const l of targets) l.animSpeed = 0;
  refreshControls();
  render();
}

function moveLayer(direction) {
  moveSelection(circleApi, direction);
}

function getSelectedLayers() {
  return getSelectedLayersFrom(state);
}

function selectLayer(id, opts = {}) {
  resolveSelection(state, id, opts);
  updateLayerListSelection();
  refreshControls();
  render();
}

// --- Groups, and layer operations that act on the whole selection (both modes) ---
// A group is a named, collapsible folder of layers, one level deep. It is stored as an
// entry in target.groups ({ id, name, visible }) plus a groupId on each member layer
// (absent on loose layers, so projects without groups are byte-for-byte what they were).
// The invariant everything below keeps: a group's members are ADJACENT in the layers
// array, so the group is one block in the stacking order. Both modes share all of it;
// each passes an "api" bundling its own state, history and redraw functions (circleApi
// here, smApi in the Straight section), which is what keeps the sm* near-copies out.
let nextGroupId = 1;
const collapsedGroups = new Set(); // a view setting, like the zoom: not saved, not in undo

function groupById(target, id) {
  for (const g of target.groups) if (g.id === id) return g;
  return null;
}

// The layer's DIRECT group (layer.groupId); groups nest through group.parentId (null = top level).
function groupOf(target, layer) {
  if (layer.groupId == null) return null;
  return groupById(target, layer.groupId);
}

function parentGroupOf(target, g) {
  return g.parentId == null ? null : groupById(target, g.parentId);
}

// Groups from the outermost down to the layer's own group.
function groupChainOf(target, layer) {
  const chain = [];
  let g = groupOf(target, layer);
  while (g && chain.length < 64) {
    chain.push(g);
    g = parentGroupOf(target, g);
  }
  return chain.reverse();
}

function groupDepth(target, g) {
  let n = 0;
  for (let p = parentGroupOf(target, g); p && n < 64; p = parentGroupOf(target, p)) n++;
  return n;
}

// Ids of a group and every group below it.
function groupSubtreeIds(target, gid) {
  const ids = new Set([gid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of target.groups) {
      if (g.parentId != null && ids.has(g.parentId) && !ids.has(g.id)) {
        ids.add(g.id);
        grew = true;
      }
    }
  }
  return ids;
}

// Every layer under a group, nested groups included, in stacking order.
function subtreeLayers(target, gid) {
  const ids = groupSubtreeIds(target, gid);
  return target.layers.filter((l) => l.groupId != null && ids.has(l.groupId));
}

// The layers array as a tree: loose layers and top-level groups in stacking order (back to front),
// each group with its children (layers and sub-groups) in the same order. A group sits where its
// front-most layer is.
function buildLayerTree(target) {
  const kids = new Map();
  const add = (pid, item) => {
    if (!kids.has(pid)) kids.set(pid, []);
    kids.get(pid).push(item);
  };
  target.layers.forEach((l, i) => add(l.groupId ?? null, { layer: l, key: i }));
  for (const g of target.groups) add(g.parentId ?? null, { group: g });
  const keyOf = (item) => {
    if (item.layer) return item.key;
    if (item.key == null) item.key = Math.max(-1, ...(kids.get(item.group.id) || []).map(keyOf));
    return item.key;
  };
  const build = (pid) => {
    const items = (kids.get(pid) || []).slice().sort((a, b) => keyOf(a) - keyOf(b));
    return items.map((it) => (it.layer ? { layer: it.layer } : { group: it.group, children: build(it.group.id) }));
  };
  return build(null);
}

function flattenLayerTree(nodes) {
  const out = [];
  const walk = (list) => {
    for (const n of list) {
      if (n.layer) out.push(n.layer);
      else walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

// The selection as units: the outermost WHOLE groups it contains (every layer under them selected)
// and the selected layers that are not inside one of those.
function selectionItems(target, selected) {
  const sel = new Set(selected.map((l) => l.id));
  const whole = new Set();
  for (const g of target.groups) {
    const ls = subtreeLayers(target, g.id);
    if (ls.length && ls.every((l) => sel.has(l.id))) whole.add(g.id);
  }
  const roots = target.groups.filter((g) => {
    if (!whole.has(g.id)) return false;
    for (let p = parentGroupOf(target, g), n = 0; p && n < 64; p = parentGroupOf(target, p), n++) if (whole.has(p.id)) return false;
    return true;
  });
  const covered = new Set();
  for (const g of roots) for (const l of subtreeLayers(target, g.id)) covered.add(l.id);
  return { groups: roots, layers: selected.filter((l) => !covered.has(l.id)) };
}

// A group's own eye hides all its members without touching their own eye states, so
// showing it again brings back exactly what was visible before.
function groupHidden(target, layer) {
  if (layer.groupId == null) return false;
  for (const g of groupChainOf(target, layer)) if (g.visible === false) return true;
  return false;
}

// Set only while the layered SVG export draws hidden layers too (it marks them hidden itself).
let exportShowHidden = false;

function layerIsHidden(target, layer) {
  if (exportShowHidden) return false;
  return layer.visible === false || groupHidden(target, layer);
}

// Where a layer's <g> goes while the artwork is built: straight into `content`, or into a
// wrapper <g> for its user group (one wrapper per run of members, which the invariant above
// keeps adjacent). The wrapper carries the group's id and name so the SVG exports can name it.
// With no groups nothing is wrapped and the markup is exactly what it always was.
function layerParentFor(target, content, layer, cursor) {
  // The wrapper path: the layer's groups, outermost first ("g<id>"); a Repeat copy has "r<group>.<k>"
  // entries after its group (see repeatApply). Consecutive layers share the wrappers they have in common.
  const path = layer._path || groupChainOf(target, layer).map((g) => "g" + g.id);
  const stack = cursor.stack || (cursor.stack = []);
  let i = 0;
  while (i < stack.length && i < path.length && stack[i].key === path[i]) i++;
  stack.length = i;
  let parent = i > 0 ? stack[i - 1].el : content;
  for (; i < path.length; i++) {
    const key = path[i];
    const wrap = document.createElementNS(SVG_NS, "g");
    if (key[0] === "g") {
      const group = groupById(target, Number(key.slice(1)));
      wrap.dataset.groupId = key.slice(1);
      wrap.dataset.groupName = group ? group.name : "Group";
    } else {
      const [gid, k] = key.slice(1).split(".");
      wrap.dataset.repeatWrap = gid;
      wrap.dataset.repeatK = k;
    }
    parent.appendChild(wrap);
    stack.push({ key, el: wrap });
    parent = wrap;
  }
  return parent;
}

function isMixedSelection(layers) {
  return layers.length > 1 && layers.some((l) => l.type !== layers[0].type);
}

// Drops references to groups that don't exist, drops groups with no members, and gathers
// each group's members into one block at the position of its topmost member. Called after
// anything that could have split or emptied a group, and on load.
function normalizeGroups(target) {
  if (target.groups.length === 0 && !target.layers.some((l) => l.groupId != null)) return;
  const ids = new Set(target.groups.map((g) => g.id));
  for (const l of target.layers) if (l.groupId != null && !ids.has(l.groupId)) delete l.groupId;
  for (const g of target.groups) if (g.parentId == null || g.parentId === g.id || !ids.has(g.parentId)) g.parentId = null;
  for (const g of target.groups) {
    let n = 0;
    for (let p = parentGroupOf(target, g); p && n <= target.groups.length; p = parentGroupOf(target, p)) n++;
    if (n > target.groups.length) g.parentId = null; // a loop in the parents: cut it
  }
  // a group is used when some layer is under it, however deep
  const used = new Set();
  for (const l of target.layers) {
    for (let g = groupOf(target, l), n = 0; g && !used.has(g.id) && n < 64; g = parentGroupOf(target, g), n++) used.add(g.id);
  }
  target.groups = target.groups.filter((g) => used.has(g.id));
  for (const g of target.groups) if (g.blend && !blendMembersOk(target, g)) delete g.blend; // losing start or end releases the blend
  target.layers = flattenLayerTree(buildLayerTree(target)); // every group's subtree one block in the stacking order
  if (target === state) fillGroupOrigins(target); // (Straight groups fill theirs on first use: smGroupOriginAt)
}

// Groups from a project file, checked rather than trusted.
function sanitizeGroups(raw, allowBlend = false) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const g of raw) {
    if (!g || !Number.isFinite(g.id) || out.some((o) => o.id === g.id)) continue;
    const group = { id: g.id, name: typeof g.name === "string" && g.name ? g.name : `Group ${g.id}`, visible: g.visible !== false, parentId: Number.isFinite(g.parentId) ? g.parentId : null };
    if (Number.isFinite(g.scale) && g.scale > 0 && g.scale !== 100) group.scale = g.scale; // only groups that were scaled carry it
    if (Number.isFinite(g.originX) && Number.isFinite(g.originY)) {
      group.originX = Math.max(-GROUP_ORIGIN_LIMIT, Math.min(GROUP_ORIGIN_LIMIT, g.originX));
      group.originY = Math.max(-GROUP_ORIGIN_LIMIT, Math.min(GROUP_ORIGIN_LIMIT, g.originY));
    }
    if (allowBlend && g.blend && Number.isFinite(g.blend.startId) && Number.isFinite(g.blend.endId)) {
      group.blend = {
        startId: g.blend.startId,
        endId: g.blend.endId,
        steps: Math.min(BLEND_MAX_STEPS, Math.max(1, Math.round(Number(g.blend.steps) || 1))),
        easing: BLEND_EASINGS[g.blend.easing] ? g.blend.easing : "linear",
        ...blendAroundFields(g.blend),
      };
    }
    if (allowBlend && g.repeat && typeof g.repeat === "object") group.repeat = sanitizeRepeat(g.repeat);
    if (allowBlend && g.mask === true) group.mask = true; // the whole group is a mask (see "Layer masks")
    out.push(group);
  }
  for (const g of out) nextGroupId = Math.max(nextGroupId, g.id + 1);
  return out;
}

// Clicking a group row selects all its members; the front-most one becomes the active layer.
function resolveGroupSelection(target, gid, opts) {
  const ids = subtreeLayers(target, gid).map((l) => l.id);
  if (ids.length === 0) return;
  const top = ids[ids.length - 1];
  if (opts.toggle || opts.range) {
    const cur = new Set(getSelectedLayersFrom(target).map((l) => l.id));
    if (ids.every((id) => cur.has(id)) && cur.size > ids.length) ids.forEach((id) => cur.delete(id));
    else ids.forEach((id) => cur.add(id));
    target.selectedLayerIds = [...cur];
    target.activeLayerId = cur.has(top) ? top : target.selectedLayerIds[target.selectedLayerIds.length - 1];
    markGroupSelection(target, gid);
    return;
  }
  target.selectedLayerIds = ids;
  target.activeLayerId = top;
  markGroupSelection(target, gid);
}

// A group of ONE layer selects the same layer as that layer's own row does. A row click on the group
// remembers (target.selGroup) that the GROUP was meant, so it gets the group handle; selecting the
// layer's own row gives the layer's own handles. The note is only valid while the selection is unchanged.
function markGroupSelection(target, gid) {
  target.selGroup = { gid, key: (target.selectedLayerIds || []).join(",") };
}

function singleGroupSelected(target, g) {
  const s = target.selGroup;
  return !!s && s.gid === g.id && s.key === (target.selectedLayerIds || []).join(",");
}

// Shift+click on the canvas. `ids` = the single layers under the pointer, topmost first. The layer (one that is
// already selected wins over the front one) stands for its innermost group; if that group is already
// selected the click goes one level up, and so on to the outermost. A layer outside any group is just selected.
function shiftSelectGroup(api, ids) {
  const t = api.target;
  if (!ids.length) return;
  const sel = new Set(getSelectedLayersFrom(t).map((l) => l.id));
  const id = ids.find((i) => sel.has(i)) ?? ids[0];
  const layer = t.layers.find((l) => l.id === id);
  if (!layer) return;
  const chain = groupChainOf(t, layer).reverse(); // innermost first
  if (chain.length === 0) {
    api.select(id, {});
    return;
  }
  let pick = chain[chain.length - 1];
  for (const g of chain) {
    const ls = subtreeLayers(t, g.id);
    const selected = ls.every((l) => sel.has(l.id)) && (ls.length > 1 || singleGroupSelected(t, g));
    if (!selected) {
      pick = g;
      break;
    }
  }
  api.selectGroup(pick.id, {});
}

function selectGroupIn(api, gid, opts = {}) {
  resolveGroupSelection(api.target, gid, opts);
  api.updateSelection();
  api.refresh();
  api.redraw();
}

// If the whole selection is exactly the members of one group (a group row was clicked, in
// effect), that group; otherwise null.
function selectedWholeGroup(target) {
  const selected = getSelectedLayersFrom(target);
  if (selected.length === 0 || selected[0].groupId == null) return null;
  const sel = new Set(selected.map((l) => l.id));
  for (const g of groupChainOf(target, selected[0]).reverse()) {
    const members = subtreeLayers(target, g.id);
    if (members.length === selected.length && members.every((m) => sel.has(m.id))) {
      if (selected.length === 1 && !singleGroupSelected(target, g)) continue; // the layer's own row, not the group's
      return g;
    }
  }
  return null;
}

// One copy of a layer under a new id. The loaded Image object isn't part of the JSON
// clone, so it is carried over by hand (a text layer's bitmap is derived data and rebuilt).
function cloneLayerData(layer, newId) {
  const clone = JSON.parse(JSON.stringify(layer));
  clone.id = newId;
  clone.name = layer.name + " copy";
  clone.imageEl = layer.imageEl;
  if (layer.type === "text") {
    delete clone.imageEl;
    delete clone.bendCache;
    delete clone.bendCacheFlipped;
  }
  return clone;
}

// One whole group with everything below it (nested groups, layers), copied out of `src` ({ layers, groups }: a
// target, or a clipboard) as fresh objects under new ids. The copy of `root` gets `parentId`; blend start/end are
// re-pointed at the copies of their layers. Returns { groups, layers } (layers in block order); the new layer ids are
// also pushed on `newIds`. Placing them is the caller's job. Shared by Duplicate and Paste.
function cloneGroupTree(src, root, api, parentId, newIds) {
  const ids = groupSubtreeIds(src, root.id);
  const olds = src.groups.filter((g) => ids.has(g.id));
  const gmap = new Map();
  for (const g of olds) {
    const copy = { id: nextGroupId++, name: g.id === root.id ? g.name + " copy" : g.name, visible: g.visible !== false, parentId: null };
    if (g.scale) copy.scale = g.scale;
    if (Number.isFinite(g.originX)) {
      copy.originX = g.originX;
      copy.originY = g.originY;
    }
    if (g.repeat) copy.repeat = { ...g.repeat };
    if (g.mask) copy.mask = true;
    gmap.set(g.id, copy);
  }
  for (const g of olds) gmap.get(g.id).parentId = g.id === root.id ? parentId : gmap.get(g.parentId).id;
  const block = subtreeLayers(src, root.id);
  const idMap = new Map();
  const copies = block.map((m) => {
    const c = cloneLayerData(m, api.nextId());
    c.groupId = gmap.get(m.groupId).id;
    idMap.set(m.id, c.id);
    newIds.push(c.id);
    return c;
  });
  // a blend keeps its settings and points at the copies of its start and end
  for (const g of olds) {
    if (g.blend && idMap.has(g.blend.startId) && idMap.has(g.blend.endId)) {
      gmap.get(g.id).blend = { ...g.blend, startId: idMap.get(g.blend.startId), endId: idMap.get(g.blend.endId) };
    }
  }
  return { groups: olds.map((g) => gmap.get(g.id)), layers: copies };
}

// Copies every selected layer, each right above its original. Where the selection covers a
// whole group, the copies form a new group (new id) above the original block instead.
function duplicateSelection(api) {
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  if (selected.length === 0) return;
  api.push();
  const items = selectionItems(t, selected);
  const looseIds = new Set(items.layers.map((l) => l.id));
  const plans = new Map(); // last layer of a whole group's block -> the copies to put after it
  const newIds = [];
  for (const root of items.groups) {
    const block = subtreeLayers(t, root.id);
    const made = cloneGroupTree(t, root, api, root.parentId ?? null, newIds);
    for (const g of made.groups) t.groups.push(g);
    plans.set(block[block.length - 1], made.layers);
  }
  const out = [];
  for (const l of t.layers) {
    out.push(l);
    if (plans.has(l)) out.push(...plans.get(l));
    else if (looseIds.has(l.id)) {
      const c = cloneLayerData(l, api.nextId()); // a lone member stays in its group, next to the original
      out.push(c);
      newIds.push(c.id);
    }
  }
  t.layers = out;
  normalizeGroups(t);
  t.selectedLayerIds = newIds;
  t.activeLayerId = newIds[newIds.length - 1];
  api.renderList();
  api.refresh();
  api.redraw();
}

function removeSelection(api) {
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  if (selected.length === 0) return;
  api.push();
  const sel = new Set(selected.map((l) => l.id));
  const first = Math.min(...selected.map((l) => t.layers.indexOf(l)));
  t.layers = t.layers.filter((l) => !sel.has(l.id));
  const next = t.layers[first] || t.layers[first - 1] || null;
  t.activeLayerId = next ? next.id : null;
  t.selectedLayerIds = next ? [next.id] : [];
  normalizeGroups(t); // a group left with no members goes with them
  api.renderList();
  api.refresh();
  api.redraw();
}

// --- Clipboard: Ctrl+C / Ctrl+X / Ctrl+V (both modes) ---
// Copy keeps the selection as plain data: its layers (stacking order) and the whole groups among them with their
// subtree, blend / repeat / mask settings and assets. It is held in the page (pageClipboard) AND written as JSON
// text (marker field) to the system clipboard, so a paste also works in another tab or window. Paste puts fresh
// copies (new ids, blend start/end and group parents re-pointed: the Duplicate code, cloneGroupTree) right above
// the current selection, in its group, at the same place on the canvas, or at the top with nothing selected.
const CLIPBOARD_MARKER = "ornament-atelier-layers";
let pageClipboard = null;

function copySelection(api) {
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  if (selected.length === 0) return false;
  const items = selectionItems(t, selected);
  const ownGroups = new Set();
  for (const g of items.groups) groupSubtreeIds(t, g.id).forEach((id) => ownGroups.add(id));
  const sel = new Set(selected.map((l) => l.id));
  const layers = snapshotLayers(t.layers.filter((l) => sel.has(l.id)));
  for (const l of layers) if (l.groupId != null && !ownGroups.has(l.groupId)) delete l.groupId; // a loose member leaves its group
  const groups = JSON.parse(JSON.stringify(t.groups.filter((g) => ownGroups.has(g.id))));
  for (const g of groups) if (items.groups.some((r) => r.id === g.id)) g.parentId = null;
  const payload = { [CLIPBOARD_MARKER]: 1, mode: api === circleApi ? "circle" : "straight", layers, groups };
  const fonts = collectProjectFonts(layers);
  if (Object.keys(fonts).length) payload.fonts = fonts;
  pageClipboard = payload;
  try {
    const p = navigator.clipboard && navigator.clipboard.writeText(JSON.stringify(payload));
    if (p && p.catch) p.catch(() => {}); // denied: the page clipboard still works in this tab
  } catch (_) { /* no clipboard API */ }
  setProjectStatus(`Copied ${layers.length} layer${layers.length === 1 ? "" : "s"}${groups.length ? ` and ${groups.length} group${groups.length === 1 ? "" : "s"}` : ""}.`);
  return true;
}

function cutSelection(api) {
  if (!copySelection(api)) return;
  const n = pageClipboard.layers.length;
  removeSelection(api); // one undo step
  setProjectStatus(`Cut ${n} layer${n === 1 ? "" : "s"}. (Ctrl+Z puts them back.)`);
}

function parseClipboardPayload(text) {
  if (typeof text !== "string" || text.indexOf(CLIPBOARD_MARKER) < 0) return null;
  try {
    const data = JSON.parse(text);
    return data && data[CLIPBOARD_MARKER] === 1 && Array.isArray(data.layers) ? data : null;
  } catch (_) {
    return null;
  }
}

const CLIPBOARD_LAYER_TYPES = { circle: ["ring", "motif", "line", "shape", "text", "straight"], straight: ["line", "guide", "motif", "shape", "text"] };

// Returns true when something was pasted. A payload from the other mode (or with layer types this mode does not
// have) is refused with a message instead.
async function pasteClipboardPayload(api, payload) {
  const t = api.target;
  const circle = api === circleApi;
  const mode = circle ? "circle" : "straight";
  const okTypes = CLIPBOARD_LAYER_TYPES[mode];
  const rawLayers = Array.isArray(payload.layers) ? payload.layers : [];
  const compatible = payload.mode === mode && rawLayers.length > 0 && rawLayers.every((l) => l && Number.isFinite(l.id) && okTypes.includes(l.type));
  if (!compatible) {
    setProjectStatus(payload.mode && payload.mode !== mode ? `Can't paste ${payload.mode === "circle" ? "Circle" : "Straight"} layers into ${circle ? "Circle" : "Straight"} mode: the two layer models differ.` : "Nothing to paste: the clipboard holds no layers for this mode.", true);
    return false;
  }
  const clipLayers = circle ? withPlacementDefaults(snapshotLayers(rawLayers)) : snapshotLayers(rawLayers);
  await restoreProjectFonts(payload.fonts, clipLayers);
  const clipGroups = sanitizeGroups(payload.groups, circle);
  const gids = new Set(clipGroups.map((g) => g.id));
  for (const l of clipLayers) if (l.groupId != null && !gids.has(l.groupId)) delete l.groupId;
  const src = { layers: clipLayers, groups: clipGroups };
  // where: right above the front-most selected item, in its group (a Blend group is never pasted into)
  const selected = getSelectedLayersFrom(t);
  let afterIdx = t.layers.length - 1;
  let parentId = null;
  if (selected.length) {
    const items = selectionItems(t, selected);
    let best = -1;
    for (const g of items.groups) {
      const blk = subtreeLayers(t, g.id);
      const idx = t.layers.indexOf(blk[blk.length - 1]);
      if (idx > best) { best = idx; parentId = g.parentId ?? null; }
    }
    for (const l of items.layers) {
      const idx = t.layers.indexOf(l);
      if (idx > best) { best = idx; parentId = l.groupId ?? null; }
    }
    afterIdx = best;
    while (parentId != null) {
      const pg = groupById(t, parentId);
      if (!pg || !pg.blend) break;
      const blk = subtreeLayers(t, pg.id);
      afterIdx = Math.max(afterIdx, t.layers.indexOf(blk[blk.length - 1]));
      parentId = pg.parentId ?? null;
    }
  }
  api.push(); // one undo step for the whole paste
  const rootOf = (l) => {
    let g = groupById(src, l.groupId);
    for (let n = 0; g && g.parentId != null && gids.has(g.parentId) && n < 64; n++) g = groupById(src, g.parentId);
    return g;
  };
  const done = new Set();
  const pasted = [];
  const newIds = [];
  const newGroups = [];
  const rootCopies = [];
  for (const l of clipLayers) {
    const root = l.groupId != null ? rootOf(l) : null;
    if (root) {
      if (done.has(root.id)) continue;
      done.add(root.id);
      const made = cloneGroupTree(src, root, api, parentId, newIds);
      pasted.push(...made.layers);
      newGroups.push(...made.groups);
      rootCopies.push(made.groups[0]);
    } else {
      const c = cloneLayerData(l, api.nextId());
      if (parentId == null) delete c.groupId;
      else c.groupId = parentId;
      newIds.push(c.id);
      pasted.push(c);
    }
  }
  t.layers.splice(afterIdx + 1, 0, ...pasted);
  for (const g of newGroups) t.groups.push(g);
  normalizeGroups(t);
  t.selectedLayerIds = newIds;
  t.activeLayerId = newIds[newIds.length - 1];
  t.selGroup = null;
  if (rootCopies.length === 1 && pasted.length === 1) markGroupSelection(t, rootCopies[0].id); // a group of one stays the group
  reloadMissingImages(pasted, api.redraw);
  api.renderList();
  api.refresh();
  api.redraw();
  setProjectStatus(`Pasted ${pasted.length} layer${pasted.length === 1 ? "" : "s"}.`);
  return true;
}

// Moves the selection one step toward the front ("up") or back, keeping its internal order.
// Loose layers and whole groups move as units, hopping over a group in one step; the
// members of a group that is only partly selected move inside that group and never leave it.
function moveSelection(api, direction) {
  const t = api.target;
  const sel = new Set(getSelectedLayersFrom(t).map((l) => l.id));
  if (sel.size === 0) return;
  const step = (arr, isSel) => {
    if (direction === "up") {
      for (let i = arr.length - 2; i >= 0; i--) if (isSel(arr[i]) && !isSel(arr[i + 1])) [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
    } else {
      for (let i = 1; i < arr.length; i++) if (isSel(arr[i]) && !isSel(arr[i - 1])) [arr[i], arr[i - 1]] = [arr[i - 1], arr[i]];
    }
  };
  // Rows move among their siblings: loose layers and whole groups as units, hopping over a group
  // in one step; a group that is only partly selected is entered and its rows move inside it.
  const leaves = (n) => (n.layer ? [n.layer] : n.children.flatMap(leaves));
  const unitSelected = (n) => leaves(n).every((l) => sel.has(l.id));
  const roots = buildLayerTree(t);
  const walk = (nodes) => {
    step(nodes, unitSelected);
    for (const n of nodes) if (n.group && !unitSelected(n) && leaves(n).some((l) => sel.has(l.id))) walk(n.children);
  };
  walk(roots);
  const order = flattenLayerTree(roots);
  if (order.every((l, i) => l === t.layers[i])) return;
  api.push();
  t.layers = order;
  api.renderList();
  api.redraw();
}

// Group: the selection becomes one new group, gathered at the position of its topmost
// member (anything stacked between them keeps its order). A layer can only be in one
// group, so it leaves any group it was in.
function groupSelection(api, afterGroup) {
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  if (selected.length === 0 || selectedWholeGroup(t)) return;
  const items = selectionItems(t, selected);
  // items that share one parent keep it as the new group's parent; otherwise it is top level
  const parents = new Set([...items.groups.map((g) => g.parentId ?? null), ...items.layers.map((l) => l.groupId ?? null)]);
  api.push();
  const gid = nextGroupId++;
  const ng = { id: gid, name: `Group ${gid}`, visible: true, parentId: parents.size === 1 ? [...parents][0] : null };
  if (t === state) Object.assign(ng, { originX: 0, originY: 0 }); // Ring editor: a new group's origin is the ring centre
  t.groups.push(ng);
  for (const g of items.groups) g.parentId = gid;
  for (const l of items.layers) l.groupId = gid;
  normalizeGroups(t);
  if (t !== state) smGroupOriginAt(ng); // Straight: the origin starts at the middle of the members' first copies
  collapsedGroups.delete(gid);
  if (afterGroup) afterGroup(t.groups.find((g) => g.id === gid));
  if (selected.length === 1) markGroupSelection(t, gid); // a group of one stays selected as the group
  api.renderList();
  api.refresh();
  api.redraw();
}

// Ungroup: the selected layers leave their groups and stay where they are. Selecting a
// group's row selects all its members, so that dissolves the whole group.
function ungroupSelection(api) {
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  if (selected.length === 0) return;
  const whole = selectedWholeGroup(t);
  const items = whole ? { groups: [whole], layers: [] } : selectionItems(t, selected);
  const loose = items.layers.filter((l) => l.groupId != null);
  if (items.groups.length === 0 && loose.length === 0) return;
  api.push();
  // ONE level: a whole group is removed and its children move to its parent; a loose layer
  // steps out of its group into that group's parent.
  const up = (l, from) => {
    if (from.parentId == null) delete l.groupId;
    else l.groupId = from.parentId;
  };
  for (const l of loose) up(l, groupOf(t, l));
  for (const g of items.groups) {
    for (const l of t.layers) if (l.groupId === g.id) up(l, g);
    for (const c of t.groups) if (c.parentId === g.id) c.parentId = g.parentId ?? null;
    t.groups = t.groups.filter((x) => x !== g);
    collapsedGroups.delete(g.id);
  }
  normalizeGroups(t);
  api.renderList();
  api.refresh();
  api.redraw();
}

function toggleGroupVisibleIn(api, group) {
  api.push();
  group.visible = group.visible === false;
  api.renderList();
  api.redraw();
}

// A layer's eye: when the layer is part of a multi-selection it flips the whole selection
// to the new state, otherwise just that layer.
function toggleLayerVisibleIn(api, layer) {
  const selected = getSelectedLayersFrom(api.target);
  const targets = selected.length > 1 && selected.some((l) => l.id === layer.id) ? selected : [layer];
  const show = layer.visible === false;
  api.push();
  for (const l of targets) l.visible = show;
  api.renderList();
  api.redraw();
}

function startRenameIn(api, kind, id) {
  api.editing = { kind, id };
  api.renderList();
}

function commitRenameIn(api, kind, id, newName) {
  const item = kind === "group" ? api.target.groups.find((g) => g.id === id) : api.target.layers.find((l) => l.id === id);
  if (item && newName && newName.trim() && newName.trim() !== item.name) {
    api.push();
    item.name = newName.trim();
  }
  api.editing = null;
  api.renderList();
}

// The Rename button follows the selection: a whole selected group renames the group.
function renameSelection(api) {
  const g = selectedWholeGroup(api.target);
  if (g) startRenameIn(api, "group", g.id);
  else if (api.target.activeLayerId != null) startRenameIn(api, "layer", api.target.activeLayerId);
}

function collapseIconSvg(collapsed) {
  return `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">${collapsed ? '<polyline points="9 6 15 12 9 18"></polyline>' : '<polyline points="6 9 12 15 18 9"></polyline>'}</svg>`;
}

// The inline rename field, shared by layer and group rows. Enter or blur keeps the name,
// Escape drops it.
function buildRenameInput(api, item, kind, id, name) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "layer-name-input";
  input.value = name;
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    else if (e.key === "Escape") {
      api.editing = null;
      api.renderList();
    }
  });
  input.addEventListener("blur", () => commitRenameIn(api, kind, id, input.value));
  item.appendChild(input);
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

// ONE source of truth for layer-type and group-kind icons. The creator buttons above the layer list, the list rows,
// the group kinds and the toolbar's group buttons all draw these (inner SVG markup on a 24 x 24 grid, stroked with the
// current colour). A button names its icon with data-ico="..." (applyToolbarIcons below). The colours live in style.css
// (--col-* on :root): geometry teal, asset gold, shape orange, text violet, blend blue, repeat pink, mask pink-magenta.
const ICON_FOLDER = '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>';
const ICON_ASSET = '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 17l5-5 4 4 3-3 4 4"/>';
const ICON_SHAPE = '<path d="M12 4l8 15H4z"/>';
const ICON_TEXT = '<path d="M5 6h14M12 6v13"/>';
const LAYER_TYPE_ICONS = {
  circle: {
    ring: '<circle cx="12" cy="12" r="8"/>',
    line: '<circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/>',
    straight: '<path d="M5 19L19 5M3 17l4 4M17 3l4 4"/>',
    motif: ICON_ASSET,
    shape: ICON_SHAPE,
    text: ICON_TEXT,
  },
  straight: {
    line: '<path d="M3 12h18" stroke-dasharray="3 3"/>',
    guide: '<path d="M3 12h18M6 9v6M18 9v6"/>',
    motif: ICON_ASSET,
    shape: ICON_SHAPE,
    text: ICON_TEXT,
  },
};
const GROUP_KIND_ICONS = {
  plain: ICON_FOLDER,
  blend: '<circle cx="6" cy="12" r="4.2"/><circle cx="13.2" cy="12" r="2.8"/><circle cx="18.8" cy="12" r="1.6"/>',
  around: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="9" stroke-dasharray="3 3"/>', // blend "around a point": no toolbar button of its own
  repeat: '<circle cx="12" cy="12" r="1.8"/><circle cx="12" cy="4.6" r="2.2"/><circle cx="18.4" cy="15.7" r="2.2"/><circle cx="5.6" cy="15.7" r="2.2"/>',
  mask: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>', // the mask mark (no toolbar button: it is a checkbox)
};
const listSvg = (inner, w = 14) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

// Fills every <button data-ico="..."> (creator buttons, Group / Blend / Repeat) from the maps above.
function applyToolbarIcons() {
  document.querySelectorAll("[data-ico]").forEach((btn) => {
    const key = btn.dataset.ico;
    const set = LAYER_TYPE_ICONS[btn.closest("#straightLayersPanel") ? "straight" : "circle"];
    const inner = set[key] || GROUP_KIND_ICONS[key === "group" ? "plain" : key];
    const svg = btn.querySelector("svg");
    if (inner && svg) svg.innerHTML = inner;
  });
}
applyToolbarIcons();

// The kind (colour class t-*) of a layer row; the icon comes from the mode's own set so a row shows exactly what its
// creator button shows.
function layerListKind(layer) {
  return layer.type === "motif" ? "asset" : layer.type;
}
function layerListIcon(api, layer) {
  const set = LAYER_TYPE_ICONS[api.iconSet] || LAYER_TYPE_ICONS.circle;
  return set[layer.type] || LAYER_TYPE_ICONS.circle.ring;
}

function groupListKind(group) {
  if (group.blend) return blendIsAround(group) ? "around" : "blend";
  if (group.repeat) return "repeat";
  if (group.mask) return "mask";
  return "plain";
}

// The small right-aligned text on a group card's header: layer count, "around 10", "×8", "mask".
function groupCardMeta(target, group) {
  let t;
  if (group.blend) t = `${blendIsAround(group) ? "around" : "blend"} ${group.blend.steps}`;
  else if (group.repeat) t = `×${group.repeat.copies}`;
  else t = String(subtreeLayers(target, group.id).length);
  if (group.mask) t = group.blend || group.repeat ? `${t} · mask` : `mask · ${t}`;
  return t;
}

// Re-reads a group header's kind (colour, icon) and meta after a blend / Repeat edit, without a rebuild.
function refreshGroupHeader(target, group, root) {
  const item = root && root.querySelector(`[data-group-id="${group.id}"]`);
  if (!item) return;
  const kind = groupListKind(group);
  const card = item.closest(".layer-card");
  if (card) card.className = card.className.replace(/\bk-\w+\b/g, "").trim() + " k-" + kind;
  const ico = item.querySelector(".layer-ico");
  if (ico) ico.innerHTML = listSvg(GROUP_KIND_ICONS[kind]);
  const meta = item.querySelector(".layer-meta");
  if (meta) meta.textContent = groupCardMeta(target, group);
}

function buildLayerRow(api, layer, depth = 0) {
  const item = document.createElement("div");
  const kind = layerListKind(layer);
  const visible = layer.visible !== false;
  item.className = `layer-item layer-row t-${kind}` + (visible ? "" : " layer-hidden");
  item.dataset.layerId = layer.id;
  item.title = `${api.displayName(layer)} · ${api.typeLabel(layer)}`;
  const ed = api.editing;
  if (ed && ed.kind === "layer" && ed.id === layer.id) {
    buildRenameInput(api, item, "layer", layer.id, layer.name);
    return item;
  }
  item.innerHTML = `<span class="layer-ico">${listSvg(layerListIcon(api, layer))}</span><span class="layer-name">${escapeHtml(api.displayName(layer))}</span>${layer.mask ? `<span class="layer-mask-mark" title="Mask">${listSvg(GROUP_KIND_ICONS.mask, 12)}</span>` : ""}<button type="button" class="layer-visibility-btn" title="${visible ? "Hide layer" : "Show layer"}" aria-label="${visible ? "Hide layer" : "Show layer"}">${eyeIconSvg(visible)}</button>`;
  item.draggable = true; // drag to reorder or into a group (see attachListDnD)
  item.querySelector(".layer-visibility-btn").classList.toggle("is-hidden", !visible);
  item.querySelector(".layer-visibility-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleLayerVisibleIn(api, layer);
  });
  // Selecting must NOT rebuild this list (updateLayerListSelection only toggles a
  // class) — a full rebuild here would destroy/replace this element mid-gesture and
  // break the native dblclick sequence (click, click, dblclick all target this node).
  item.addEventListener("click", (e) => api.select(layer.id, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey }));
  item.addEventListener("dblclick", () => startRenameIn(api, "layer", layer.id));
  return item;
}

// A group is a card: this header row, tinted in the group kind colour, and (renderLayerListInto) a body below it
// holding the children. Nested groups are cards inside the card.
function buildGroupRow(api, group, depth = 0) {
  const item = document.createElement("div");
  const collapsed = collapsedGroups.has(group.id);
  const visible = group.visible !== false;
  item.className = "layer-item layer-group-item" + (visible ? "" : " layer-hidden");
  item.dataset.groupId = group.id;
  item.title = `${group.name} · ${group.blend || group.repeat ? groupMetaText(group) : `group · ${subtreeLayers(api.target, group.id).length}`}`;
  const ed = api.editing;
  if (ed && ed.kind === "group" && ed.id === group.id) {
    buildRenameInput(api, item, "group", group.id, group.name);
    return item;
  }
  const kind = groupListKind(group);
  item.innerHTML = `<button type="button" class="layer-collapse-btn" title="${collapsed ? "Expand group" : "Collapse group"}" aria-label="${collapsed ? "Expand group" : "Collapse group"}" aria-expanded="${!collapsed}">${collapseIconSvg(collapsed)}</button><span class="layer-ico">${listSvg(GROUP_KIND_ICONS[kind])}</span><span class="layer-name">${escapeHtml(group.name)}</span><span class="layer-meta">${groupCardMeta(api.target, group)}</span><button type="button" class="layer-visibility-btn" title="${visible ? "Hide group" : "Show group"}" aria-label="${visible ? "Hide group" : "Show group"}">${eyeIconSvg(visible)}</button>`;
  item.draggable = true;
  item.querySelector(".layer-visibility-btn").classList.toggle("is-hidden", !visible);
  item.querySelector(".layer-visibility-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    toggleGroupVisibleIn(api, group);
  });
  item.querySelector(".layer-collapse-btn").addEventListener("click", (e) => {
    e.stopPropagation();
    // Alt+click folds or unfolds the group's whole subtree (every group inside it) the same way
    const fold = !collapsedGroups.has(group.id);
    const ids = e.altKey ? groupSubtreeIds(api.target, group.id) : [group.id];
    for (const id of ids) {
      if (fold) collapsedGroups.add(id);
      else collapsedGroups.delete(id);
    }
    api.renderList();
  });
  item.addEventListener("click", (e) => api.selectGroup(group.id, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey }));
  item.addEventListener("dblclick", () => startRenameIn(api, "group", group.id));
  return item;
}

function renderLayerListInto(api) {
  const t = api.target;
  const list = document.getElementById(api.listId);
  list.innerHTML = "";
  // Top of the visible list = front of the stack (last in the array). A group is a card: its header row, then
  // (unless collapsed) a body holding its children.
  const emit = (nodes, parent) => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i];
      if (n.layer) {
        parent.appendChild(buildLayerRow(api, n.layer));
        continue;
      }
      const card = document.createElement("div");
      card.className = "layer-card k-" + groupListKind(n.group);
      card.appendChild(buildGroupRow(api, n.group));
      if (!collapsedGroups.has(n.group.id) && n.children.length) {
        const body = document.createElement("div");
        body.className = "layer-card-body";
        emit(n.children, body);
        card.appendChild(body);
      }
      parent.appendChild(card);
    }
  };
  emit(buildLayerTree(t), list);
  attachListDnD(api, list);
  api.updateSelection();
}

// --- Drag and drop in the layer list (both modes) ---
// Drag a layer or group row: onto a group row's middle (or just under an open group's row) to put it INSIDE
// that group, on a row's upper or lower edge to put it before or after that row (in that row's group), or
// on the strip that shows under the list while dragging to take it out to the top level, behind everything.
// The whole drop is ONE undo step. A Blend group must stay exactly 2 layers and a group can't go inside
// itself: those drops are refused with a short message (red mark while hovering).
let dragRowState = null; // { api, kind: "layer" | "group", id } while a row is being dragged

function layerTreeLocate(nodes, parentId, match) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (match(n)) return { nodes, i, parentId, node: n };
    if (n.group) {
      const r = layerTreeLocate(n.children, n.group.id, match);
      if (r) return r;
    }
  }
  return null;
}

// The result of dropping `drag` at `loc` ({ side: "above" | "below" | "into" | "end", rowKind, rowId }):
// { error } (refused, error may be "" for nothing to say), { noop: true }, or the new arrangement.
function planListDrop(api, drag, loc) {
  const t = api.target;
  const roots = buildLayerTree(t);
  const isDragged = drag.kind === "layer" ? (n) => !!n.layer && n.layer.id === drag.id : (n) => !!n.group && n.group.id === drag.id;
  const src = layerTreeLocate(roots, null, isDragged);
  if (!src) return { error: "" };
  let dst;
  if (loc.side === "end") dst = { nodes: roots, idx: 0, parentId: null };
  else {
    const ref = layerTreeLocate(roots, null, loc.rowKind === "group" ? (n) => !!n.group && n.group.id === loc.rowId : (n) => !!n.layer && n.layer.id === loc.rowId);
    if (!ref) return { error: "" };
    if (loc.side === "into") dst = { nodes: ref.node.children, idx: ref.node.children.length, parentId: ref.node.group.id };
    else dst = { nodes: ref.nodes, idx: ref.i + (loc.side === "above" ? 1 : 0), parentId: ref.parentId };
  }
  const node = src.node;
  // refusals
  if (drag.kind === "group" && dst.parentId != null && groupSubtreeIds(t, drag.id).has(dst.parentId)) return { error: "A group can't be moved into itself." };
  const into = dst.parentId != null ? groupById(t, dst.parentId) : null;
  if (into && into.blend) {
    if (drag.kind === "group") return { error: "A blend group holds exactly 2 layers, so a group can't go in it." };
    if (node.layer.groupId !== into.id) return { error: "A blend group must stay exactly 2 layers." };
  }
  if (drag.kind === "layer") {
    const from = groupOf(t, node.layer);
    if (from && from.blend && dst.parentId !== from.id) return { error: "A blend group must stay exactly 2 layers, so a layer can't leave it." };
  }
  src.nodes.splice(src.i, 1);
  if (dst.nodes === src.nodes && src.i < dst.idx) dst.idx--;
  dst.nodes.splice(dst.idx, 0, node);
  const order = flattenLayerTree(roots);
  const oldParent = (node.layer ? node.layer.groupId : node.group.parentId) ?? null;
  if (oldParent === dst.parentId && order.every((l, i) => l === t.layers[i])) return { noop: true };
  return { order, node, parentId: dst.parentId };
}

function applyListDrop(api, drag, plan) {
  const t = api.target;
  api.push(); // one undo step for the whole drop
  if (plan.node.layer) {
    if (plan.parentId == null) delete plan.node.layer.groupId;
    else plan.node.layer.groupId = plan.parentId;
  } else plan.node.group.parentId = plan.parentId;
  t.layers = plan.order;
  if (plan.parentId != null) collapsedGroups.delete(plan.parentId);
  normalizeGroups(t);
  if (drag.kind === "layer") {
    t.selectedLayerIds = [drag.id];
    t.activeLayerId = drag.id;
    t.selGroup = null;
  } else resolveGroupSelection(t, drag.id, {});
  api.renderList();
  api.refresh();
  api.redraw();
}

function listDropLoc(list, e) {
  if (e.target.closest && e.target.closest(".layer-drop-end")) return { side: "end" };
  const rows = [...list.querySelectorAll(".layer-item")];
  if (!rows.length) return { side: "end" };
  let row = null;
  let best = Infinity;
  for (const r of rows) {
    const b = r.getBoundingClientRect();
    const d = e.clientY < b.top ? b.top - e.clientY : e.clientY > b.bottom ? e.clientY - b.bottom : 0;
    if (d < best) {
      best = d;
      row = r;
    }
  }
  const b = row.getBoundingClientRect();
  const f = (e.clientY - b.top) / Math.max(1, b.height);
  if (row.dataset.groupId != null) {
    const rowId = Number(row.dataset.groupId);
    if (f < 0.25) return { side: "above", rowKind: "group", rowId };
    if (f > 0.75 && collapsedGroups.has(rowId)) return { side: "below", rowKind: "group", rowId };
    return { side: "into", rowKind: "group", rowId };
  }
  return { side: f < 0.5 ? "above" : "below", rowKind: "layer", rowId: Number(row.dataset.layerId) };
}

function clearDropMarks(list) {
  list.querySelectorAll(".drop-above,.drop-below,.drop-into,.drop-bad").forEach((el) => el.classList.remove("drop-above", "drop-below", "drop-into", "drop-bad"));
}

function showDropMark(list, loc, bad) {
  clearDropMarks(list);
  const el = loc.side === "end" ? list.querySelector(".layer-drop-end") : list.querySelector(loc.rowKind === "group" ? `[data-group-id="${loc.rowId}"]` : `[data-layer-id="${loc.rowId}"]`);
  if (!el) return;
  el.classList.add(loc.side === "above" ? "drop-above" : loc.side === "below" ? "drop-below" : "drop-into");
  if (bad) el.classList.add("drop-bad");
}

function showDropMessage(list, text) {
  let el = document.getElementById("layerDropMsg-" + list.id);
  if (!el) {
    el = document.createElement("p");
    el.id = "layerDropMsg-" + list.id;
    el.className = "layer-drop-msg";
    list.insertAdjacentElement("afterend", el);
  }
  el.textContent = text;
  el.hidden = !text;
  clearTimeout(el._t);
  if (text) el._t = setTimeout(() => (el.hidden = true), 4000);
}

function attachListDnD(api, list) {
  if (list._dnd) return;
  list._dnd = true;
  const end = () => {
    clearDropMarks(list);
    list.querySelectorAll(".layer-drop-end").forEach((el) => el.remove());
    list.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
    dragRowState = null;
  };
  list.addEventListener("dragstart", (e) => {
    const row = e.target.closest && e.target.closest(".layer-item");
    if (!row || !list.contains(row)) return;
    const isGroup = row.dataset.groupId != null;
    dragRowState = { api, kind: isGroup ? "group" : "layer", id: Number(isGroup ? row.dataset.groupId : row.dataset.layerId) };
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", `${dragRowState.kind}:${dragRowState.id}`); } catch (_) { /* some embedded browsers refuse */ }
    }
    showDropMessage(list, "");
    row.classList.add("dragging");
    const zone = document.createElement("div");
    zone.className = "layer-drop-end";
    zone.textContent = "Drop here: top level, behind everything";
    list.appendChild(zone);
  });
  list.addEventListener("dragover", (e) => {
    const drag = dragRowState;
    if (!drag || drag.api !== api) return;
    const loc = listDropLoc(list, e);
    const plan = planListDrop(api, drag, loc);
    e.preventDefault(); // a drop is allowed anywhere over the list; refused ones just say so
    if (e.dataTransfer) e.dataTransfer.dropEffect = plan.error != null ? "none" : "move";
    if (plan.noop) clearDropMarks(list);
    else showDropMark(list, loc, plan.error != null);
  });
  list.addEventListener("dragleave", (e) => {
    if (!list.contains(e.relatedTarget)) clearDropMarks(list);
  });
  list.addEventListener("drop", (e) => {
    const drag = dragRowState;
    if (!drag || drag.api !== api) return;
    e.preventDefault();
    const loc = listDropLoc(list, e);
    const plan = planListDrop(api, drag, loc);
    end();
    if (plan.error != null) {
      showDropMessage(list, plan.error);
      return;
    }
    if (plan.noop) return;
    applyListDrop(api, drag, plan);
  });
  list.addEventListener("dragend", end);
}

// The two buttons above the layer list: fold or unfold every group of the mode (a view setting, not an undo step).
function setAllGroupsCollapsed(api, collapsed) {
  for (const g of api.target.groups) {
    if (collapsed) collapsedGroups.add(g.id);
    else collapsedGroups.delete(g.id);
  }
  api.renderList();
}

function updateLayerListSelectionIn(api) {
  const t = api.target;
  const selected = new Set(getSelectedLayersFrom(t).map((l) => l.id));
  document.querySelectorAll(`#${api.listId} .layer-item`).forEach((el) => {
    if (el.dataset.groupId != null) {
      const members = subtreeLayers(t, Number(el.dataset.groupId));
      const n = members.filter((l) => selected.has(l.id)).length;
      el.classList.toggle("active", n > 0 && n === members.length);
      el.classList.toggle("multi-selected", n > 0 && n < members.length);
      // the card of a group that holds only part of the selection gets a subtle tint
      const card = el.closest(".layer-card");
      if (card) card.classList.toggle("has-selection", n > 0 && n < members.length);
      return;
    }
    const id = Number(el.dataset.layerId);
    el.classList.toggle("active", id === t.activeLayerId);
    el.classList.toggle("multi-selected", selected.has(id) && id !== t.activeLayerId);
  });
  refreshSelHeaderIn(api);
}

// The card on top of "Selected layer": icon + name of what the controls below edit. One layer: its name (as in the list)
// with its type icon and colour; a whole group: the group's name and kind icon; several layers: "N layers"; nothing: a dim
// "Nothing selected". Called from the list's selection update (every list rebuild, selection change, rename, undo) and from
// refreshControls (type change).
const SEL_HDR_MULTI_ICON = '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>';
const SEL_HDR_NONE_ICON = '<rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 3"/>';
function refreshSelHeaderIn(api) {
  const box = document.getElementById(api.headerId);
  if (!box) return;
  const t = api.target;
  const selected = getSelectedLayersFrom(t);
  let cls = "t-none", icon = SEL_HDR_NONE_ICON, name = "Nothing selected", meta = "";
  if (selected.length) {
    const g = selectedWholeGroup(t);
    if (g) {
      const kind = groupListKind(g);
      cls = "k-" + kind;
      icon = GROUP_KIND_ICONS[kind];
      name = g.name;
      meta = groupCardMeta(t, g);
    } else if (selected.length > 1) {
      cls = "t-multi";
      icon = SEL_HDR_MULTI_ICON;
      name = selected.length + " layers";
    } else {
      cls = "t-" + layerListKind(selected[0]);
      icon = layerListIcon(api, selected[0]);
      name = api.displayName(selected[0]);
      meta = api.typeLabel(selected[0]);
    }
  }
  box.className = "sel-hdr " + cls;
  box.querySelector(".sel-hdr-ico").innerHTML = listSvg(icon, 20);
  const nameEl = box.querySelector(".sel-hdr-name");
  nameEl.textContent = name;
  nameEl.title = name;
  box.querySelector(".sel-hdr-meta").textContent = meta;
}

const circleApi = {
  target: state,
  listId: "layerList",
  headerId: "layerSelHeader",
  iconSet: "circle",
  editing: null, // { kind: "layer" | "group", id } while a row's name is being edited
  push: pushHistory,
  renderList: renderLayerList,
  refresh: refreshControls,
  redraw: render,
  updateSelection: updateLayerListSelection,
  select: selectLayer,
  selectGroup: (gid, opts) => selectGroupIn(circleApi, gid, opts),
  nextId: () => nextLayerId++,
  displayName: layerDisplayName,
  typeLabel: layerMetaText,
  historyLen: () => historyStack.length,
  scale: { id: "groupScale", fieldId: "groupScaleField", mode: "circle", gesture: null, adhoc: { key: "", value: 100 } },
};

// --- Blend (Ring editor) ---
// Like Illustrator's blend: a group flagged group.blend = { startId, endId, steps, easing } whose
// two members are the start and end layer. The in-betweens are NOT stored: blendRenderLayers()
// builds them (as throw-away layer objects with negative ids) whenever the artwork is drawn or
// exported, by mixing every numeric property the two layers share at t = i/(steps+1) with the
// easing applied. Angles take the shortest way round, colours mix in RGB, count rounds; anything
// else (image, shape kind, text, flags) comes from the start layer. Because they are always
// derived, editing the start or end (sidebar, handles, badges, group transform) moves them live.
const BLEND_MAX_STEPS = 200;
const BLEND_EASINGS = {
  linear: (t) => t,
  easeIn: (t) => t * t,
  easeOut: (t) => 1 - (1 - t) * (1 - t),
  easeInOut: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
};
const BLEND_ANGLE_KEYS = new Set(["startAngle", "rotation", "arcStart", "angle", "wordRotation"]);
const BLEND_ROUND_KEYS = new Set(["count", "gapCount"]);
const BLEND_SKIP_KEYS = new Set(["id", "groupId", "naturalWidth", "naturalHeight", "textBoxW", "textBoxH"]);
const BLEND_HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
let blendExpansionOff = false; // set by the separate-layers export, which draws the in-betweens itself
const blendCache = new Map(); // "groupId:step" -> { sig, src, layer }: keeps a step's bend/rough caches between renders

// The "Around a point" settings of a blend (path "straight" carries the defaults, nothing is drawn from them).
function blendAroundFields(raw) {
  const num = (v, lo, hi, d) => (v !== null && v !== "" && v !== undefined && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  return {
    path: raw && raw.path === "around" ? "around" : "straight",
    pivotX: num(raw && raw.pivotX, -Infinity, Infinity, 0),
    pivotY: num(raw && raw.pivotY, -Infinity, Infinity, 0),
    totalAngle: num(raw && raw.totalAngle, -360, 360, 360),
    rotateCopies: !raw || raw.rotateCopies !== false,
    closeLoop: !!(raw && raw.closeLoop === true),
  };
}

function blendIsAround(g) {
  return !!(g && g.blend && g.blend.path === "around");
}

// The object holding a group's pivot (pivotX / pivotY): its Repeat, else an "Around a point" blend.
function pivotOf(g) {
  return g.repeat || (blendIsAround(g) ? g.blend : null);
}

// --- Group origin ---
// Every group stores its own origin (group.originX / originY, artboard units from the ring centre). It is the point the
// group Scale %, the rotate knob and the blue anchor work about; a Placement Origin edit or Alt+drag moves only this
// point, never the members. A gesture that moves, turns or scales a selection carries the origins of every group wholly
// inside it along (carriedOrigins), so nested groups stay attached to their members.
const GROUP_ORIGIN_LIMIT = 100000;
function groupOriginAt(g) {
  return { x: Number.isFinite(g.originX) ? g.originX : 0, y: Number.isFinite(g.originY) ? g.originY : 0 };
}

function carriedGroups(layers) {
  const sel = new Set(layers.map((l) => l.id));
  return state.groups.filter((g) => {
    const ls = subtreeLayers(state, g.id);
    return ls.length > 0 && ls.every((l) => sel.has(l.id));
  });
}

function carriedOrigins(layers) {
  return carriedGroups(layers).map((g) => ({ g, x: groupOriginAt(g).x, y: groupOriginAt(g).y }));
}

// Ring editor, on load (and after a paste of an old payload): a group without a stored origin gets the point it used to
// turn about, so nothing moves: the middle of its anchor points as selectionPoints counts them, and a Repeat group the
// pink pivot.
function fillGroupOrigins(target) {
  if (target !== state) return;
  for (const g of target.groups) {
    if (Number.isFinite(g.originX) && Number.isFinite(g.originY)) continue;
    if (g.repeat) {
      g.originX = g.repeat.pivotX;
      g.originY = g.repeat.pivotY;
      continue;
    }
    const ls = subtreeLayers(target, g.id);
    if (ls.length === 0) {
      g.originX = 0;
      g.originY = 0;
      continue;
    }
    const { pts } = selectionPoints(ls);
    const r4 = (v) => Math.round(v * 10000) / 10000 || 0;
    g.originX = r4(pts.reduce((s, q) => s + q.x, 0) / pts.length - CENTER);
    g.originY = r4(pts.reduce((s, q) => s + q.y, 0) / pts.length - CENTER);
  }
}

function blendMetaText(group) {
  const n = group.blend.steps;
  return `blend · ${n} step${n === 1 ? "" : "s"}${blendIsAround(group) ? " · around" : ""}`;
}

function blendMembersOk(target, g) {
  const b = g.blend;
  if (!b || b.startId === b.endId) return false;
  // a blend is a group of exactly its 2 layers (no nested groups)
  const direct = target.layers.filter((l) => l.groupId === g.id);
  if (direct.length !== 2 || target.groups.some((x) => x.parentId === g.id)) return false;
  return direct.some((l) => l.id === b.startId) && direct.some((l) => l.id === b.endId);
}

function blendHexRgb(h) {
  const x = h.slice(1);
  const f = x.length === 3 ? x.replace(/./g, "$&$&") : x;
  return [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16));
}

function blendMixHex(a, b, t) {
  const ca = blendHexRgb(a);
  const cb = blendHexRgb(b);
  return "#" + ca.map((v, i) => Math.round(v + (cb[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

// One in-between: the start layer with every shared number/colour mixed toward the end layer.
function blendMixLayer(start, end, t) {
  const out = { ...start };
  delete out.bendCache;
  delete out.bendCacheFlipped;
  delete out.roughCache; // own cache: steps must not share (and overwrite) the start layer's
  for (const key of new Set([...Object.keys(start), ...Object.keys(end)])) {
    if (BLEND_SKIP_KEYS.has(key) || key.startsWith("_")) continue;
    let a = start[key];
    let b = end[key];
    if (key === "opacity") {
      a = a ?? 100;
      b = b ?? 100;
    }
    if (typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b)) {
      let v;
      if (BLEND_ANGLE_KEYS.has(key)) v = a + (((((b - a) % 360) + 540) % 360) - 180) * t;
      else v = a + (b - a) * t;
      out[key] = BLEND_ROUND_KEYS.has(key) ? Math.round(v) : Math.round(v * 1e4) / 1e4;
    } else if (typeof a === "string" && typeof b === "string" && BLEND_HEX.test(a) && BLEND_HEX.test(b)) {
      out[key] = blendMixHex(a, b, t);
    }
  }
  return out;
}

// The in-between layers of one blend group, step 1 (next to the start) to step N (next to the end).
// Around a point: item q (0 = start, 1..N+1 = steps and end, the end at index e) sits at turn `ang`
// about the pivot and is mixed start -> end with weight `w`. Total |360| is a full circle of N+2
// evenly spaced layers (the end one step before the start); any other total is an arc with a layer at
// each end. Close loop: the weight goes 0 -> 1 at the end layer -> 0 back at the start, and the end
// layer takes the middle place (steps fill the other places in order); the turn is then even and the
// easing shapes the weight only.
function blendAroundPlan(g) {
  const b = g.blend;
  const N = b.steps, M = N + 2;
  const full = Math.abs(b.totalAngle) === 360;
  const ease = BLEND_EASINGS[b.easing] || BLEND_EASINGS.linear;
  const loop = b.closeLoop;
  const Q = loop ? (full ? M : M - 1) : M - 1;
  const e = loop ? Math.max(1, Math.round(Q / 2)) : M - 1;
  const at = (q) => {
    if (loop) {
      const lin = q <= e ? q / e : (Q - q) / (Q - e);
      return { w: ease(Math.max(0, lin)), ang: (q / Q) * b.totalAngle };
    }
    const s = ease(q / (M - 1));
    return { w: s, ang: s * b.totalAngle * (full ? (M - 1) / M : 1) };
  };
  const steps = [];
  for (let i = 1; i <= N; i++) steps.push(at(loop && i >= e ? i + 1 : i));
  return { steps, end: at(e) };
}

// A layer's origin turned about the pivot by `deg`, plus its own turn when rotateCopies is on.
function blendTurnLayer(layer, b, deg) {
  return repeatTurnLayer(layer, b, deg);
}

// The end layer of an "Around a point" blend, drawn where the blend puts it (same id as the real one).
function blendPlacedEnd(g, start, end) {
  const plan = blendAroundPlan(g);
  const mixed = { ...end }; // the end layer's own look; only its place (and, with Rotate copies, its turn) changes
  const sp = placementOf(start);
  mixed.originX = sp.originX;
  mixed.originY = sp.originY;
  const placed = blendTurnLayer(mixed, g.blend, plan.end.ang);
  return blendMemo(`${g.id}:end`, placed);
}

function blendMemo(key, layer) {
  const { imageEl, imageDataUrl, bendCache, bendCacheFlipped, artBrush, ...rest } = layer; // artBrush: an old per-layer field, ignored
  const sig = JSON.stringify(rest);
  const hit = blendCache.get(key);
  if (hit && hit.sig === sig && hit.src === imageDataUrl && hit.layer.imageEl === imageEl) return hit.layer;
  if (blendCache.size > 3000) blendCache.clear();
  blendCache.set(key, { sig, src: imageDataUrl, layer });
  return layer;
}

function blendSteps(g, start, end) {
  const { steps, easing } = g.blend;
  const ease = BLEND_EASINGS[easing] || BLEND_EASINGS.linear;
  const around = blendIsAround(g);
  const plan = around ? blendAroundPlan(g) : null;
  const sp = around ? placementOf(start) : null;
  const out = [];
  for (let i = 1; i <= steps; i++) {
    const wMix = around ? plan.steps[i - 1].w : ease(i / (steps + 1));
    let mixed = blendMixLayer(start, end, wMix);
    if (around) {
      mixed.originX = sp.originX;
      mixed.originY = sp.originY;
      mixed = blendTurnLayer(mixed, g.blend, plan.steps[i - 1].ang);
    }
    mixed.id = -(g.id * 1000 + i);
    mixed.groupId = g.id;
    mixed.name = `Blend step ${i}`;
    mixed.visible = true;
    mixed._blendStep = i;
    mixed._blendGroup = g.id;
    mixed._blendStart = start.id;
    mixed._blendW = wMix; // how far this step is from start (0) to end (1): the animation export blends the two layers' export speeds with it
    out.push(blendMemo(`${g.id}:${i}`, mixed));
  }
  return out;
}

// What to draw for a target: its layers, plus each active blend's in-betweens stacked between the
// start and end layer. With no blend this is the layers array itself.
function blendRenderLayers(target) {
  if (blendExpansionOff || !target.groups.some((g) => g.blend || g.repeat)) return { list: target.layers, synth: [], copies: [] };
  const plans = new Map(); // id of the lower of start/end -> in-betweens in stacking order
  const synth = [];
  const placedEnds = new Map();
  for (const g of target.groups) {
    if (!g.blend || !blendMembersOk(target, g)) continue;
    const start = target.layers.find((l) => l.id === g.blend.startId);
    const end = target.layers.find((l) => l.id === g.blend.endId);
    if (start.type !== end.type) continue;
    const steps = blendSteps(g, start, end);
    const startLower = target.layers.indexOf(start) < target.layers.indexOf(end);
    plans.set((startLower ? start : end).id, startLower ? steps : steps.slice().reverse());
    synth.push(...steps);
    if (blendIsAround(g)) placedEnds.set(end.id, blendPlacedEnd(g, start, end)); // the end layer is drawn where the blend puts it
  }
  const list = [];
  for (const l of target.layers) {
    list.push(placedEnds.get(l.id) || l);
    const p = plans.get(l.id);
    if (p) list.push(...p);
  }
  const out = { list, synth, copies: [] };
  repeatApply(target, out); // repeats come last: they copy the blend's in-betweens too
  return out;
}

// Marks a rendered <g> that belongs to an in-between, so picking and the layered export can tell.
function tagBlendEl(el, layer) {
  if (layer._repeatCopy != null) {
    el.dataset.repeatCopy = layer._repeatCopy;
    el.dataset.repeatGroup = layer._repeatGroup;
    el.dataset.repeatSrc = layer._repeatSrc;
  }
  if (layer._blendStep == null) return;
  el.dataset.blendStep = layer._blendStep;
  el.dataset.blendGroup = layer._blendGroup;
  el.dataset.blendStart = layer._blendStart;
}

function selectedBlendGroup() {
  for (const l of [getActiveLayer(), ...getSelectedLayersFrom(state)]) {
    if (!l || l.groupId == null) continue;
    const g = groupOf(state, l);
    if (g && g.blend) return g;
  }
  return null;
}

function selectedWholeBlend() {
  const g = selectedWholeGroup(state);
  return g && g.blend ? g : null;
}

// "" when the selection can be blended, else why not (shown as the button's tooltip).
function blendDisabledReason(sel) {
  if (currentMode !== "circle") return "Blend works in Circle mode";
  if (sel.length !== 2) return "Blend: select exactly 2 layers of the same type";
  if (sel[0].type !== sel[1].type) return "Blend needs 2 layers of the same type (these are " + layerTypeLabel(sel[0]) + " and " + layerTypeLabel(sel[1]) + ")";
  const g = selectedWholeGroup(state);
  if (g && g.blend) return "These 2 layers are already a blend";
  return "";
}

function createBlendFromSelection() {
  const sel = getSelectedLayersFrom(state);
  if (blendDisabledReason(sel)) return;
  const blend = { startId: sel[0].id, endId: sel[1].id, steps: 5, easing: "linear", ...blendAroundFields(null) };
  const whole = selectedWholeGroup(state);
  if (whole && state.layers.filter((l) => l.groupId === whole.id).length === 2) {
    pushHistory();
    whole.blend = blend;
    renderLayerList();
    refreshControls();
    render();
    return;
  }
  // a layer already in another group moves into the new blend group (groupSelection does that)
  groupSelection(circleApi, (g) => {
    g.blend = blend;
  });
}

function blendUpdateMeta(g) {
  refreshGroupHeader(state, g, document.getElementById("layerList"));
}

function setBlendSteps(g, v) {
  g.blend.steps = Math.min(BLEND_MAX_STEPS, Math.max(1, Math.round(v)));
  blendUpdateMeta(g);
}

function swapBlend() {
  const g = selectedBlendGroup();
  if (!g) return;
  pushHistory();
  [g.blend.startId, g.blend.endId] = [g.blend.endId, g.blend.startId];
  refreshControls();
  render();
}

function releaseBlend() {
  const g = selectedBlendGroup();
  if (!g) return;
  pushHistory();
  delete g.blend;
  renderLayerList();
  refreshControls();
  render();
}

// Turns the in-betweens into real layers (inside the group) and drops the blend flag.
function expandBlend() {
  const g = selectedBlendGroup();
  if (!g || !blendMembersOk(state, g)) return;
  const start = state.layers.find((l) => l.id === g.blend.startId);
  const end = state.layers.find((l) => l.id === g.blend.endId);
  if (start.type !== end.type) return;
  pushHistory();
  const startLower = state.layers.indexOf(start) < state.layers.indexOf(end);
  let steps = blendSteps(g, start, end);
  if (!startLower) steps = steps.slice().reverse();
  const real = steps.map((s) => {
    const c = snapshotLayers([s])[0];
    delete c._blendStep;
    delete c._blendGroup;
    delete c._blendStart;
    c.id = nextLayerId++;
    c.imageEl = start.imageEl;
    return c;
  });
  const lower = startLower ? start : end;
  state.layers.splice(state.layers.indexOf(lower) + 1, 0, ...real);
  if (blendIsAround(g)) {
    // the end layer stays where the blend drew it
    const pe = blendPlacedEnd(g, start, end);
    const rk = rotateKeyOf(end);
    end.originX = pe.originX;
    end.originY = pe.originY;
    if (pe[rk] !== undefined) end[rk] = pe[rk];
    if (pe.rotation !== undefined) end.rotation = pe.rotation;
  }
  delete g.blend;
  normalizeGroups(state);
  const ids = state.layers.filter((l) => l.groupId === g.id).map((l) => l.id);
  state.selectedLayerIds = ids;
  state.activeLayerId = ids[ids.length - 1];
  reloadMissingImages(state.layers, render);
  renderLayerList();
  refreshControls();
  render();
}

// Shows the Blend panel when a blend group (or a member) is selected, and keeps the Blend button's
// enabled state and tooltip in step with the selection.
function refreshBlendUI() {
  const btn = document.getElementById("blendBtn");
  if (!btn) return;
  const reason = blendDisabledReason(getSelectedLayersFrom(state));
  const tip = reason || "Blend (Ctrl+Alt+B)";
  btn.disabled = !!reason;
  btn.dataset.tip = tip;
  btn.setAttribute("aria-label", tip);
  document.getElementById("blendBtnWrap").dataset.tip = tip;
  const g = selectedBlendGroup();
  document.getElementById("blendPanel").style.display = g ? "" : "none";
  if (!g) return;
  setFieldValue("blendSteps", g.blend.steps);
  document.getElementById("blendEasing").value = g.blend.easing;
  document.getElementById("blendPath").value = g.blend.path || "straight";
  document.getElementById("blendAroundBox").hidden = !blendIsAround(g);
  for (const [id, f] of Object.entries(BLEND_FIELDS)) setFieldValue(id, g.blend[f.key]);
  document.getElementById("blendRotate").checked = g.blend.rotateCopies !== false;
  document.getElementById("blendClose").checked = !!g.blend.closeLoop;
}

const BLEND_FIELDS = {
  blendTotal: { key: "totalAngle", min: -360, max: 360 },
  blendPivotX: { key: "pivotX", min: -Infinity, max: Infinity },
  blendPivotY: { key: "pivotY", min: -Infinity, max: Infinity },
};
let blendFieldGestureOpen = false;
function onBlendFieldInput(id, src) {
  const g = selectedBlendGroup();
  if (!g) return;
  const f = BLEND_FIELDS[id];
  const raw = src.value.trim();
  if (raw === "" || !Number.isFinite(Number(raw))) return;
  const v = Math.round(Math.min(f.max, Math.max(f.min, Number(raw))) * 100) / 100;
  document.getElementById(id).value = v;
  if (v === g.blend[f.key]) return;
  if (!blendFieldGestureOpen) {
    blendFieldGestureOpen = true;
    pushHistory();
  }
  g.blend[f.key] = v;
  requestRender();
}
for (const id of Object.keys(BLEND_FIELDS)) {
  for (const el of [document.getElementById(id), document.getElementById(id + "Num")]) {
    el.addEventListener("input", () => onBlendFieldInput(id, el));
    el.addEventListener("change", () => {
      blendFieldGestureOpen = false;
      refreshBlendUI();
    });
  }
}
document.getElementById("blendPath").addEventListener("change", (e) => {
  const g = selectedBlendGroup();
  const v = e.target.value === "around" ? "around" : "straight";
  if (!g || (g.blend.path || "straight") === v) return;
  pushHistory();
  g.blend.path = v;
  renderLayerList();
  refreshControls();
  render();
});
for (const [id, key] of [["blendRotate", "rotateCopies"], ["blendClose", "closeLoop"]]) {
  document.getElementById(id).addEventListener("change", (e) => {
    const g = selectedBlendGroup();
    if (!g) return;
    pushHistory();
    g.blend[key] = e.target.checked;
    render();
  });
}
document.getElementById("blendCentreBtn").addEventListener("click", () => {
  const g = selectedBlendGroup();
  if (!g || (g.blend.pivotX === 0 && g.blend.pivotY === 0)) return;
  pushHistory();
  g.blend.pivotX = 0;
  g.blend.pivotY = 0;
  refreshControls();
  render();
});

let blendStepsGestureOpen = false;
function onBlendStepsInput(src) {
  const g = selectedBlendGroup();
  if (!g) return;
  const raw = src.value.trim();
  if (raw === "" || !Number.isFinite(Number(raw))) return;
  const v = Math.min(BLEND_MAX_STEPS, Math.max(1, Math.round(Number(raw))));
  document.getElementById("blendSteps").value = v;
  if (v === g.blend.steps) return;
  if (!blendStepsGestureOpen) {
    blendStepsGestureOpen = true;
    pushHistory();
  }
  setBlendSteps(g, v);
  requestRender();
}

for (const id of ["blendSteps", "blendStepsNum"]) {
  const el = document.getElementById(id);
  el.addEventListener("input", () => onBlendStepsInput(el));
  el.addEventListener("change", () => {
    blendStepsGestureOpen = false;
    refreshBlendUI();
  });
}
document.getElementById("blendEasing").addEventListener("change", (e) => {
  const g = selectedBlendGroup();
  if (!g || !BLEND_EASINGS[e.target.value] || g.blend.easing === e.target.value) return;
  pushHistory();
  g.blend.easing = e.target.value;
  render();
});
document.getElementById("blendBtn").addEventListener("click", createBlendFromSelection);
document.getElementById("blendSwapBtn").addEventListener("click", swapBlend);
document.getElementById("blendExpandBtn").addEventListener("click", expandBlend);
document.getElementById("blendReleaseBtn").addEventListener("click", releaseBlend);
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || !e.altKey || e.shiftKey || (e.key.toLowerCase() !== "b" && e.code !== "KeyB")) return;
  if (isTextEditingTarget(document.activeElement) || currentMode !== "circle") return;
  e.preventDefault();
  createBlendFromSelection();
});

// --- Repeat around a point (Ring editor) ---
// A group flagged group.repeat = { pivotX, pivotY, copies, totalAngle, startAngle, rotateCopies }.
// Pivot coordinates are layer-origin space (0,0 = artboard centre). Like Blend, the copies are
// NOT stored: repeatApply() (called at the end of blendRenderLayers, so a blend's in-betweens are
// repeated too) builds throw-away copies of every drawn member whenever the artwork is drawn or
// exported. `copies` counts the original, which stays at its real place; copy k (1..copies-1) is
// the group turned about the pivot by startAngle + k * step, step = totalAngle / copies for a
// full circle (|totalAngle| = 360, no overlap) else totalAngle / (copies - 1) (an arc, both ends
// included). Turning a layer moves its origin along the circle and, with rotateCopies, turns its
// own orientation by the same angle (same rules as the group rotate knob).
const REPEAT_MAX_COPIES = 360;
const REPEAT_COPIES_PROXY = "__repeatCopies";
const REPEAT_MAX_ITEMS = 5000; // generated copies in one drawing; beyond it the rest are left out (the panel says so)
let repeatCapped = false;
const repeatCache = new Map(); // "groupId:k:srcId" -> { sig, src, layer }: keeps a copy's bend/text caches between renders
const repeatIds = new Map(); // same key -> the copy's (negative, never reused) layer id
let repeatIdNext = 1000000;

function repeatDefaults() {
  return { pivotX: 0, pivotY: 0, copies: 6, totalAngle: 360, startAngle: 0, rotateCopies: true, pivotScale: 100 };
}

function sanitizeRepeat(raw) {
  const d = repeatDefaults();
  const num = (v, lo, hi, dflt) => (v !== null && v !== "" && Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : dflt);
  return {
    pivotX: num(raw.pivotX, -Infinity, Infinity, d.pivotX),
    pivotY: num(raw.pivotY, -Infinity, Infinity, d.pivotY),
    copies: Math.round(num(raw.copies, 1, REPEAT_MAX_COPIES, d.copies)),
    totalAngle: num(raw.totalAngle, -360, 360, d.totalAngle),
    startAngle: num(raw.startAngle, -360, 360, d.startAngle),
    rotateCopies: raw.rotateCopies !== false,
    pivotScale: num(raw.pivotScale, 1, 1000, d.pivotScale),
  };
}

function groupMetaText(group) {
  const parts = [];
  if (group.blend) parts.push(blendMetaText(group));
  if (group.repeat) parts.push(`repeat · ${group.repeat.copies}`);
  if (group.mask) parts.push("mask");
  return parts.join(" · ");
}

function repeatStepAngle(rep) {
  if (rep.copies <= 1) return 0;
  return Math.abs(rep.totalAngle) === 360 ? rep.totalAngle / rep.copies : rep.totalAngle / (rep.copies - 1);
}

function repeatCopyAngle(rep, k) {
  return rep.startAngle + k * repeatStepAngle(rep);
}

// A point turned by `deg` about the repeat pivot (the same maths as repeatTurnLayer).
function repeatTurnPoint(rep, x, y, deg) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const r3 = (v) => Math.round(v * 1000) / 1000 || 0;
  const rx = x - rep.pivotX, ry = y - rep.pivotY;
  return { originX: r3(rep.pivotX + rx * cos - ry * sin), originY: r3(rep.pivotY + rx * sin + ry * cos) };
}

// One layer turned by `deg` (clockwise, like every angle here) about the pivot.
function repeatTurnLayer(src, rep, deg) {
  const c = { ...src };
  delete c.bendCache;
  delete c.bendCacheFlipped;
  delete c.roughCache; // own cache: copies must not share (and overwrite) the source's
  const r3 = (v) => Math.round(v * 1000) / 1000 || 0;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const p = placementOf(src);
  const rx = p.originX - rep.pivotX, ry = p.originY - rep.pivotY;
  c.originX = r3(rep.pivotX + rx * cos - ry * sin);
  c.originY = r3(rep.pivotY + rx * sin + ry * cos);
  if (rep.rotateCopies) {
    const rk = rotateKeyOf(src);
    c[rk] = r3(wrapDegrees((src[rk] ?? 0) + deg));
    // an item that doesn't follow its ring keeps its own orientation unless it is turned too
    if (src.followRing === false && src.type !== "text" && typeof src.rotation === "number") c.rotation = r3(wrapDegrees(src.rotation + deg));
  }
  return c;
}

// Adds the copies of every repeat group to `res` ({ list, synth, copies }): right after the
// group's last drawn member, copy 1 first, so they stay inside the group's wrapper.
function repeatApply(target, res) {
  repeatCapped = false;
  // Innermost repeat first, so a parent repeats the child's copies too (a flower of flowers); the
  // blends were generated before this ran, so their in-betweens are repeated as well.
  const reps = target.groups
    .filter((g) => g.repeat && g.repeat.copies > 1)
    .map((g) => ({ g, d: groupDepth(target, g) }))
    .sort((a, b) => b.d - a.d);
  let budget = REPEAT_MAX_ITEMS;
  for (const { g } of reps) {
    const rep = g.repeat;
    const subIds = groupSubtreeIds(target, g.id);
    const members = [];
    let last = -1;
    res.list.forEach((l, i) => {
      if (l.groupId != null && subIds.has(l.groupId)) {
        members.push(l);
        last = i;
      }
    });
    if (!members.length) continue;
    const maxK = Math.min(rep.copies - 1, Math.floor(budget / members.length));
    if (maxK < rep.copies - 1) repeatCapped = true;
    if (maxK < 1) continue;
    const made = [];
    for (let k = 1; k <= maxK; k++) {
      const deg = repeatCopyAngle(rep, k);
      for (const src of members) {
        const c = repeatTurnLayer(src, rep, deg);
        const key = `${g.id}:${k}:${src.id}`;
        if (!repeatIds.has(key)) repeatIds.set(key, -(repeatIdNext++));
        c.id = repeatIds.get(key);
        c._repeatGroup = g.id;
        c._repeatCopy = k;
        c._repeatSrc = src._repeatSrc ?? (src._blendStep != null ? src._blendStart : src.id);
        // wrapper path: the source's groups, with this copy's wrapper right after the repeating group
        const base = src._path || groupChainOf(target, src).map((x) => "g" + x.id);
        const at = base.indexOf("g" + g.id);
        c._path = at < 0 ? base : [...base.slice(0, at + 1), `r${g.id}.${k}`, ...base.slice(at + 1)];
        const { imageEl, imageDataUrl, bendCache, bendCacheFlipped, artBrush, ...rest } = c; // artBrush: an old per-layer field, ignored
        const sig = JSON.stringify(rest);
        const hit = repeatCache.get(key);
        if (hit && hit.sig === sig && hit.src === imageDataUrl && hit.layer.imageEl === imageEl) {
          made.push(hit.layer);
          continue;
        }
        if (repeatCache.size > 12000) repeatCache.clear();
        repeatCache.set(key, { sig, src: imageDataUrl, layer: c });
        made.push(c);
      }
    }
    budget -= made.length;
    res.list.splice(last + 1, 0, ...made);
    res.copies.push(...made);
  }
  const hint = document.getElementById("repeatCapHint");
  if (hint) hint.hidden = !repeatCapped;
}

function selectedRepeatGroup() {
  const whole = selectedWholeGroup(state);
  if (whole && whole.repeat) return whole;
  for (const l of [getActiveLayer(), ...getSelectedLayersFrom(state)]) {
    if (!l || l.groupId == null) continue;
    const chain = groupChainOf(state, l).reverse(); // nearest first
    const g = chain.find((x) => x.repeat);
    if (g) return g;
  }
  return null;
}

function selectedWholeRepeat() {
  const g = selectedWholeGroup(state);
  return g && g.repeat ? g : null;
}

// Like selectedRepeatGroup / selectedWholeRepeat, but a group counts when it has any pivot
// (a Repeat, or an "Around a point" blend): what the pink pivot handle and the group ball follow.
function selectedWholePivot() {
  const g = selectedWholeGroup(state);
  return g && pivotOf(g) ? g : null;
}
function selectedPivotGroup() {
  const whole = selectedWholePivot() || handleRepeatGroup();
  if (whole) return whole;
  for (const l of [getActiveLayer(), ...getSelectedLayersFrom(state)]) {
    if (!l || l.groupId == null) continue;
    const g = groupChainOf(state, l).reverse().find((x) => pivotOf(x));
    if (g) return g;
  }
  return null;
}

function repeatCopiesProxy() {
  const g = selectedWholeRepeat();
  return g ? { id: REPEAT_COPIES_PROXY, type: REPEAT_COPIES_PROXY, copies: g.repeat.copies, group: g } : null;
}

// "" when the selection can be repeated, else why not (shown as the button's tooltip).
function repeatDisabledReason(sel) {
  if (currentMode !== "circle") return "Repeat works in Circle mode";
  if (sel.length === 0) return "Select a layer, several layers or a group to repeat them around a point";
  const g = selectedWholeGroup(state);
  if (g && g.repeat) return "This group already repeats around a point";
  const own = !g && sel.length === 1 ? groupOf(state, sel[0]) : null;
  if (own && own.repeat && subtreeLayers(state, own.id).length === 1) return "This layer's group already repeats around a point";
  return "";
}

function createRepeatFromSelection() {
  const sel = getSelectedLayersFrom(state);
  if (repeatDisabledReason(sel)) return;
  let whole = selectedWholeGroup(state);
  if (!whole && sel.length === 1) {
    // one layer that is the only member of its own plain group: that group repeats (no group inside a group)
    const own = groupOf(state, sel[0]);
    if (own && !own.blend && subtreeLayers(state, own.id).length === 1) {
      whole = own;
      markGroupSelection(state, own.id);
    }
  }
  if (whole) {
    pushHistory();
    whole.repeat = repeatDefaults();
    // the stored origin starts on the pink pivot, so only one point shows (Alt+drag separates them)
    whole.originX = whole.repeat.pivotX;
    whole.originY = whole.repeat.pivotY;
    renderLayerList();
    refreshControls();
    render();
    return;
  }
  groupSelection(circleApi, (g) => {
    g.repeat = repeatDefaults();
  });
}

function repeatUpdateMeta(g) {
  refreshGroupHeader(state, g, document.getElementById("layerList"));
}

function setRepeatCopies(g, v) {
  g.repeat.copies = Math.min(REPEAT_MAX_COPIES, Math.max(1, Math.round(v)));
  repeatUpdateMeta(g);
}

function releaseRepeat() {
  const g = selectedRepeatGroup();
  if (!g) return;
  pushHistory();
  delete g.repeat;
  renderLayerList();
  refreshControls();
  render();
}

// Turns the copies into real layers. Each
// copy becomes a SIBLING group "Copy 2" ... "Copy N" (the original group is copy 1) stacked above
// the original; a blend's in-betweens become ordinary layers inside their copy. The original keeps
// its members and any blend; the repeat flag is dropped.
function expandRepeat() {
  const g = selectedRepeatGroup();
  if (!g) return;
  const { copies } = blendRenderLayers(state);
  const byCopy = new Map();
  for (const l of copies) {
    if (l._repeatGroup !== g.id) continue;
    if (!byCopy.has(l._repeatCopy)) byCopy.set(l._repeatCopy, []);
    byCopy.get(l._repeatCopy).push(l);
  }
  pushHistory();
  const subIds = groupSubtreeIds(state, g.id);
  const subGroups = state.groups.filter((x) => subIds.has(x.id));
  const newLayers = [];
  for (const k of [...byCopy.keys()].sort((a, b) => a - b)) {
    // each copy is a sibling group "Copy N" with the same sub-groups as the original (flags dropped)
    const map = new Map();
    const copyDeg = repeatCopyAngle(g.repeat, k);
    for (const sg of subGroups) {
      const ng = { id: nextGroupId++, name: sg.id === g.id ? `Copy ${k + 1}` : sg.name, visible: sg.visible !== false, parentId: null };
      if (Number.isFinite(sg.originX)) Object.assign(ng, repeatTurnPoint(g.repeat, sg.originX, sg.originY, copyDeg)); // the copy's origin turns with its members
      map.set(sg.id, ng);
    }
    for (const sg of subGroups) {
      const ng = map.get(sg.id);
      ng.parentId = sg.id === g.id ? g.parentId ?? null : map.get(sg.parentId).id;
      state.groups.push(ng);
    }
    for (const src of byCopy.get(k)) {
      const c = snapshotLayers([src])[0];
      for (const key of Object.keys(c)) if (key.startsWith("_")) delete c[key];
      c.id = nextLayerId++;
      c.imageEl = src.imageEl;
      c.groupId = (map.get(src.groupId) || map.get(g.id)).id;
      newLayers.push(c);
    }
  }
  let lastIdx = -1;
  state.layers.forEach((l, i) => {
    if (l.groupId != null && subIds.has(l.groupId)) lastIdx = i;
  });
  state.layers.splice(lastIdx + 1, 0, ...newLayers);
  delete g.repeat;
  normalizeGroups(state);
  const ids = subtreeLayers(state, g.id).map((l) => l.id);
  state.selectedLayerIds = ids;
  state.activeLayerId = ids[ids.length - 1];
  reloadMissingImages(state.layers, render);
  renderLayerList();
  refreshControls();
  render();
}

const REPEAT_FIELDS = {
  repeatCopies: { key: "copies", min: 1, max: REPEAT_MAX_COPIES, int: true },
  repeatTotal: { key: "totalAngle", min: -360, max: 360 },
  repeatStart: { key: "startAngle", min: -360, max: 360 },
  repeatPivotX: { key: "pivotX", min: -Infinity, max: Infinity },
  repeatPivotY: { key: "pivotY", min: -Infinity, max: Infinity },
};
const REPEAT_SCALE_FIELD = "repeatScale"; // Scale (% about the pivot): its own handler, shares the badge's code

function refreshRepeatUI() {
  const btn = document.getElementById("repeatBtn");
  if (!btn) return;
  const reason = repeatDisabledReason(getSelectedLayersFrom(state));
  const tip = reason || "Repeat around a point";
  btn.disabled = !!reason;
  btn.dataset.tip = tip;
  btn.setAttribute("aria-label", tip);
  document.getElementById("repeatBtnWrap").dataset.tip = tip;
  const g = selectedRepeatGroup();
  document.getElementById("repeatPanel").style.display = g ? "" : "none";
  if (!g) return;
  for (const [id, f] of Object.entries(REPEAT_FIELDS)) setFieldValue(id, g.repeat[f.key]);
  document.getElementById("repeatRotate").checked = g.repeat.rotateCopies !== false;
  document.getElementById("repeatScaleStrokes").checked = !!state.scaleStrokes;
  setFieldValue(REPEAT_SCALE_FIELD, Math.round((g.repeat.pivotScale ?? 100) * 100) / 100);
}

let repeatGestureOpen = false;
function onRepeatInput(id, src) {
  const g = selectedRepeatGroup();
  if (!g) return;
  const f = REPEAT_FIELDS[id];
  const raw = src.value.trim();
  if (raw === "" || !Number.isFinite(Number(raw))) return;
  let v = Math.min(f.max, Math.max(f.min, Number(raw)));
  v = f.int ? Math.round(v) : Math.round(v * 100) / 100;
  document.getElementById(id).value = v;
  if (v === g.repeat[f.key]) return;
  if (!repeatGestureOpen) {
    repeatGestureOpen = true;
    pushHistory();
  }
  g.repeat[f.key] = v;
  if (f.key === "copies") repeatUpdateMeta(g);
  requestRender();
}

for (const id of Object.keys(REPEAT_FIELDS)) {
  for (const el of [document.getElementById(id), document.getElementById(id + "Num")]) {
    el.addEventListener("input", () => onRepeatInput(id, el));
    el.addEventListener("change", () => {
      repeatGestureOpen = false;
      refreshRepeatUI();
    });
  }
}
for (const el of [document.getElementById(REPEAT_SCALE_FIELD), document.getElementById(REPEAT_SCALE_FIELD + "Num")]) {
  el.addEventListener("input", () => {
    const g = selectedRepeatGroup();
    if (!g) return;
    const raw = el.value.trim();
    if (raw === "" || !Number.isFinite(Number(raw)) || !(Number(raw) > 0)) return;
    applyPivotScale(g, Number(raw), el);
  });
  el.addEventListener("change", () => {
    pivotScaleGesture = null;
    refreshRepeatUI();
  });
}
document.getElementById("repeatRotate").addEventListener("change", (e) => {
  const g = selectedRepeatGroup();
  if (!g) return;
  pushHistory();
  g.repeat.rotateCopies = e.target.checked;
  render();
});
document.getElementById("repeatCentreBtn").addEventListener("click", () => {
  const g = selectedRepeatGroup();
  if (!g || (g.repeat.pivotX === 0 && g.repeat.pivotY === 0)) return;
  pushHistory();
  g.repeat.pivotX = 0;
  g.repeat.pivotY = 0;
  refreshControls();
  render();
});
document.getElementById("repeatBtn").addEventListener("click", createRepeatFromSelection);
document.getElementById("repeatExpandBtn").addEventListener("click", expandRepeat);
document.getElementById("repeatReleaseBtn").addEventListener("click", releaseRepeat);

// --- Scale about the pivot ---
// Scales the whole repeating group about the pink pivot: the pivot stays put, every member's
// origin moves toward or away from it, and radii, sizes, lengths, dashes and a shape's outline
// scale by the same factor (SCALE_PROPS, the same rules as Group Scale; line widths only with the
// "Scale line widths" option). Applied as new/old on the values captured when the gesture began, so a drag never
// drifts and the whole gesture is one undo step. group.repeat.pivotScale only remembers the value
// shown (100 when never scaled). Repeat pivots of groups nested inside move about the same point.
const PIVOT_SCALE_PROXY = "__pivotScale";
let pivotScaleGesture = null;

function pivotScaleProxy() {
  const g = selectedRepeatGroup();
  return g ? { id: PIVOT_SCALE_PROXY, type: PIVOT_SCALE_PROXY, scale: g.repeat.pivotScale ?? 100, group: g } : null;
}

function applyPivotScale(g, raw, source) {
  const newScale = Math.min(GROUP_SCALE_MAX, Math.max(GROUP_SCALE_MIN, raw));
  let gs = pivotScaleGesture;
  if (!gs || gs.gid !== g.id || gs.historyLen !== historyStack.length) {
    const old = g.repeat.pivotScale ?? 100;
    pushHistory();
    const subIds = groupSubtreeIds(state, g.id);
    const base = new Map();
    for (const l of subtreeLayers(state, g.id)) {
      const p = placementOf(l);
      const props = {};
      for (const prop of scalePropsFor("circle", l.type)) if (typeof l[prop] === "number") props[prop] = l[prop];
      base.set(l.id, { x: p.originX, y: p.originY, props });
    }
    const reps = state.groups.filter((x) => x !== g && pivotOf(x) && subIds.has(x.id)).map((x) => ({ g: x, x: pivotOf(x).pivotX, y: pivotOf(x).pivotY }));
    gs = pivotScaleGesture = { gid: g.id, old, px: g.repeat.pivotX, py: g.repeat.pivotY, base, reps, gbase: state.groups.filter((x) => subIds.has(x.id)).map((x) => ({ g: x, x: groupOriginAt(x).x, y: groupOriginAt(x).y })), historyLen: historyStack.length };
  }
  const ratio = newScale / gs.old;
  const r4 = (v) => Math.round(v * 10000) / 10000 || 0;
  for (const l of subtreeLayers(state, g.id)) {
    const b = gs.base.get(l.id);
    if (!b) continue;
    l.originX = r4(gs.px + (b.x - gs.px) * ratio);
    l.originY = r4(gs.py + (b.y - gs.py) * ratio);
    for (const [prop, v] of Object.entries(b.props)) l[prop] = scaledValue(prop, v * ratio, l);
  }
  for (const r of gs.gbase) {
    r.g.originX = r4(gs.px + (r.x - gs.px) * ratio);
    r.g.originY = r4(gs.py + (r.y - gs.py) * ratio);
  }
  for (const r of gs.reps) {
    pivotOf(r.g).pivotX = r4(gs.px + (r.x - gs.px) * ratio);
    pivotOf(r.g).pivotY = r4(gs.py + (r.y - gs.py) * ratio);
  }
  g.repeat.pivotScale = newScale;
  if (source) {
    const id = REPEAT_SCALE_FIELD;
    const other = source.id === id ? document.getElementById(id + "Num") : document.getElementById(id);
    other.value = String(newScale);
  }
  refreshControls();
  requestRender();
}

// The two badges beside the pink pivot: purple = Repeat copies, green = Scale % about the pivot.
// They sit 40 px out like every badge, two either side of a direction chosen (every 15 degrees)
// to stay as far as possible from the group handle, its knob, the origin anchor and the other badges.
function appendPivotBadges(svg, g) {
  const unit = svgUnitsPerPx(svg);
  const px = CENTER + g.repeat.pivotX, py = CENTER + g.repeat.pivotY;
  const obstacles = [];
  svg.querySelectorAll(".value-badge").forEach((b) => obstacles.push({ x: Number(b.dataset.bx) + Number(b.dataset.bdx) * unit, y: Number(b.dataset.by) + Number(b.dataset.bdy) * unit }));
  svg.querySelectorAll(".layer-handle").forEach((h) => {
    const hx = Number(h.dataset.hx), hy = Number(h.dataset.hy);
    const k = unitVector(Number(h.dataset.hrot));
    obstacles.push({ x: hx, y: hy }, { x: hx + k.x * HANDLE_REACH_PX * unit, y: hy + k.y * HANDLE_REACH_PX * unit });
  });
  svg.querySelectorAll(".origin-handle").forEach((h) => {
    const m = /translate\(\s*([-\d.e]+)[ ,]+([-\d.e]+)\s*\)/.exec(h.getAttribute("transform") || "");
    if (m) obstacles.push({ x: Number(m[1]), y: Number(m[2]) });
  });
  const spot = (base, side) => {
    const u = unitVector(base + side * BADGE_SPREAD_DEG);
    return { x: px + u.x * BADGE_DISTANCE_PX * unit, y: py + u.y * BADGE_DISTANCE_PX * unit };
  };
  let best = 180, bestScore = -1;
  const order = [180];
  for (let d = 15; d <= 180; d += 15) order.push((180 + d) % 360, (180 - d + 360) % 360);
  for (const base of order) {
    let score = 70; // clearance beyond this is as good as any
    for (const side of [-1, 1]) {
      const p = spot(base, side);
      for (const o of obstacles) score = Math.min(score, Math.hypot(o.x - p.x, o.y - p.y) / unit);
    }
    if (score > bestScore + 1e-6) {
      bestScore = score;
      best = base;
    }
  }
  [["pcount", -1], ["pscale", 1]].forEach(([kind, side]) => {
    const disp = badgeDisplay(kind);
    if (!disp) return;
    const u = unitVector(best + side * BADGE_SPREAD_DEG);
    const el = document.createElementNS(SVG_NS, "g");
    el.setAttribute("class", "editor-only value-badge pivot-badge");
    el.dataset.badge = kind;
    el.dataset.bx = px;
    el.dataset.by = py;
    el.dataset.bdx = u.x * BADGE_DISTANCE_PX;
    el.dataset.bdy = u.y * BADGE_DISTANCE_PX;
    el.innerHTML = badgeMarkup(kind, disp.text, disp.tip);
    placeBadge(el, unit);
    svg.appendChild(el);
  });
  positionBadgeEditor();
}

// The pivot crosshair (magenta, drawn last so it is on top of every other handle).
const REPEAT_PINK = "#ff3fa4";
let repeatPivotDrag = null;

function appendRepeatPivotHandle(svg) {
  const g = selectedPivotGroup();
  if (!g) return;
  const pv = pivotOf(g);
  // Only the WHOLE group selected gets the live pivot (ball, badges). With one member (or a few) selected the
  // pivot is a plain marker that never takes a click, so the layer's own handles stay reachable.
  const live = handleRepeatGroup() === g;
  if (live && g.repeat && selectedWholePivot() === g) appendPivotBadges(svg, g);
  const h = document.createElementNS(SVG_NS, "g");
  h.setAttribute("class", "editor-only repeat-pivot-handle" + (live ? "" : " repeat-pivot-passive"));
  if (!live) h.setAttribute("pointer-events", "none");
  h.dataset.repeatPivot = g.id;
  h.setAttribute("transform", `translate(${CENTER + pv.pivotX} ${CENTER + pv.pivotY}) scale(${svgUnitsPerPx(svg)})`);
  const asBall = handleRepeatGroup() === g;
  h.dataset.repeatBall = asBall ? "1" : "0";
  const tip = asBall
    ? (selectedWholePivot() === g ? (g.repeat ? "Repeat" : "Blend") + " group handle (on the pivot)" : "Group handle (on the pivot of the " + (g.repeat ? "Repeat" : "Blend") + " inside it)") + ": drag to move the whole group with its pivot (Shift: one axis). Alt+drag moves only the pivot. The knob turns the group about the pivot."
    : (g.repeat ? "Repeat" : "Blend") + " pivot: drag to move (Shift: one axis)";
  h.innerHTML = `<title>${tip}</title>
    <circle r="16" fill="transparent" pointer-events="all" />
    <circle r="8" fill="rgba(255,63,164,0.18)" stroke="${REPEAT_PINK}" stroke-width="2.5" />
    <path d="M -14 0 H 14 M 0 -14 V 14" stroke="${REPEAT_PINK}" stroke-width="2.5" />
    <path d="M 0 -4.2 L 4.2 0 L 0 4.2 L -4.2 0 Z" fill="${REPEAT_PINK}" />`;
  svg.appendChild(h);
}

function beginRepeatPivotDrag(e, gid) {
  const g = state.groups.find((x) => x.id === gid);
  if (!g || !pivotOf(g)) return;
  const svg = document.getElementById("canvas");
  repeatPivotDrag = { pointerId: e.pointerId, gid, start: clientToSvgPoint(svg, e.clientX, e.clientY), x0: pivotOf(g).pivotX, y0: pivotOf(g).pivotY, moved: false };
  try { svg.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
}

function moveRepeatPivotDrag(e) {
  const d = repeatPivotDrag;
  const g = state.groups.find((x) => x.id === d.gid);
  if (!g || !pivotOf(g)) return;
  const svg = document.getElementById("canvas");
  const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
  let dx = pt.x - d.start.x;
  let dy = pt.y - d.start.y;
  if (e.shiftKey) {
    if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
    else dx = 0;
  }
  const snapUnits = ORIGIN_SNAP_PX / svg.getScreenCTM().a;
  if (Math.abs(d.x0 + dx) < snapUnits) dx = -d.x0; // onto the centre lines, like the origin handle
  if (Math.abs(d.y0 + dy) < snapUnits) dy = -d.y0;
  const nx = Math.round(d.x0 + dx), ny = Math.round(d.y0 + dy);
  if (!d.moved) {
    if (nx === pivotOf(g).pivotX && ny === pivotOf(g).pivotY) return;
    d.moved = true;
    pushHistory();
  }
  pivotOf(g).pivotX = nx;
  pivotOf(g).pivotY = ny;
  refreshControls();
  requestRender(true);
}

function endRepeatPivotDrag(e) {
  if (!repeatPivotDrag) return;
  const svg = document.getElementById("canvas");
  try { if (svg.hasPointerCapture(repeatPivotDrag.pointerId)) svg.releasePointerCapture(repeatPivotDrag.pointerId); } catch (_) { /* gone */ }
  repeatPivotDrag = null;
}

{
  const cv = document.getElementById("canvas");
  cv.addEventListener("pointermove", (e) => {
    if (repeatPivotDrag && e.pointerId === repeatPivotDrag.pointerId) moveRepeatPivotDrag(e);
  });
  cv.addEventListener("pointerup", endRepeatPivotDrag);
  cv.addEventListener("pointercancel", endRepeatPivotDrag);
}

// Renaming is done with an inline <input> instead of window.prompt() — prompt()'s
// native dialog is unreliable inside embedded/automated browser panes (it can be
// auto-dismissed), so it silently "did nothing" there. An inline field has no such
// dependency and works the same everywhere.
function startRename(id) {
  startRenameIn(circleApi, "layer", id);
}

function commitRename(id, newName) {
  commitRenameIn(circleApi, "layer", id, newName);
}

function renderLayerList() {
  renderLayerListInto(circleApi);
  if (typeof updateMaskOutlines === "function") updateMaskOutlines();
}

function toggleLayerVisible(layer) {
  toggleLayerVisibleIn(circleApi, layer);
}

function updateLayerListSelection() {
  updateLayerListSelectionIn(circleApi);
}

// Internal type keys stay as they are so existing saved projects keep loading; this only
// maps a key to what the user should SEE. "motif" is shown as "asset" — the rename was
// user-facing only, and changing the stored key would break every project file already
// out there.
const TYPE_DISPLAY_NAMES = { motif: "asset", straight: "straight line" };

function layerTypeLabel(layer) {
  const raw = layer.type === "shape" ? layer.shapeKind : layer.type;
  return (TYPE_DISPLAY_NAMES[raw] || raw).replace(/([A-Z])/g, " $1").toLowerCase();
}

function layerDisplayName(layer) {
  if (layer.type === "motif" && layer.imageName) {
    return `${layer.name} (${layer.imageName})`;
  }
  if (layer.type === "text" && textSnippet(layer)) {
    return `${layer.name} (${textSnippet(layer)})`;
  }
  return layer.name;
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Shared by both modes' layer lists — an open eye when visible, a slashed eye when
// hidden. `undefined` (older layers saved before per-layer visibility existed) counts
// as visible, same convention used everywhere else layer.visible is read.
function eyeIconSvg(visible) {
  return visible
    ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path></svg>`
    : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;
}

// Two overlapping rings when locked (width/height linked, like a closed chain), two
// separated rings when unlocked — shared by both modes' shape panels.
function lockRatioIconSvg(locked) {
  return locked
    ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="9" cy="12" r="5"></circle><circle cx="15" cy="12" r="5"></circle></svg>`
    : `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="12" r="5"></circle><circle cx="18" cy="12" r="5"></circle></svg>`;
}

// Shared by the full list rebuild and the lighter-weight per-edit update below, so the
// two can't drift apart.
function layerMetaText(layer) {
  return layerTypeLabel(layer) + (layer.mask ? " · mask" : "");
}

// Keeps the layer list's meta text in sync after a control edit, without rebuilding the
// list (a rebuild mid-edit is what broke double-click renaming before).
function updateLayerListMeta() {
  document.querySelectorAll("#layerList .layer-item").forEach((el) => {
    const layer = state.layers.find((l) => l.id === Number(el.dataset.layerId));
    if (layer) el.title = `${layerDisplayName(layer)} · ${layerMetaText(layer)}`;
    // A text layer's name carries its text, which changes while typing.
    const label = el.querySelector(".layer-name");
    if (layer && label && layer.type === "text") label.textContent = layerDisplayName(layer);
  });
}

// --- Controls ---

// Sets both a range input and its paired "<id>Num" typed-value input (if one exists)
// to the same value, so the two stay in sync no matter which one refreshControls is
// called after.
// Skips the number box if it's the element currently being typed into — refreshControls
// runs after every single keystroke (see bindControl), and unconditionally overwriting
// it mid-edit is what made backspacing to/through 0 feel broken: the box would get
// stamped back to "0" by the very next refresh before the user could type past it.
function setFieldValue(id, value) {
  const el = document.getElementById(id);
  if (el) el.value = value;
  const numEl = document.getElementById(id + "Num");
  if (numEl && document.activeElement !== numEl) numEl.value = value;
  syncSliderBar(id);
}

// The bar-style sliders of the Selected layer section (class sl-range): the fill behind the bar follows the range value
// (from the left edge, or from zero both ways when the range spans negative values), and the folded Animation row shows
// the speed ("<id>Summary"). Called wherever a field value is set from the model.
function syncSliderBar(id) {
  const r = document.getElementById(id);
  if (!r || !r.classList.contains("sl-range")) return;
  const min = Number(r.min), max = Number(r.max);
  const p = max > min ? (Math.min(max, Math.max(min, Number(r.value))) - min) / (max - min) : 0;
  const zero = min < 0 && max > 0 ? -min / (max - min) : 0;
  r.style.setProperty("--l", Math.min(p, zero));
  r.style.setProperty("--r", Math.max(p, zero));
  const sum = document.getElementById(id + "Summary");
  if (sum) sum.textContent = "speed " + Number(Number(r.value).toFixed(2));
}

function refreshControls() {
  const active = getActiveLayer();
  const ringPanel = document.getElementById("ringPanel");
  const motifPanel = document.getElementById("motifPanel");
  const linePanel = document.getElementById("linePanel");
  const textPanel = document.getElementById("textPanel");
  const straightPanel = document.getElementById("straightPanel");

  const shapePanel = document.getElementById("shapePanel");

  // Opacity applies uniformly to every layer type, so it lives in the Layers panel
  // itself rather than any one type panel — handled before the early return below so
  // it still reflects "no active layer" (disabled) correctly.
  refreshSelHeaderIn(circleApi);
  refreshGroupScale(circleApi);
  refreshBlendUI();
  refreshRepeatUI();
  document.getElementById("layerOpacityField").classList.toggle("disabled", !active);
  setFieldValue("layerOpacity", active ? (active.opacity != null ? active.opacity : 100) : 100);
  document.getElementById("layerMaskField").classList.toggle("disabled", !active);
  const maskGroup = active ? selectedWholeGroup(state) : null; // a whole group selected: the toggle is the group's
  document.getElementById("layerMask").checked = !!active && (maskGroup ? !!maskGroup.mask : getSelectedLayers().every((l) => l.mask));

  // Layer type: only Motif/Line/Shape can change into one another (see
  // CONVERTIBLE_TYPES) — Ring has no equivalent among them, so it's excluded here too.
  const typeField = document.getElementById("layerTypeField");
  const typeSelect = document.getElementById("layerTypeSelect");
  // A mixed selection (different layer types) shows only what all of them share, so there is
  // no single layer type to change either.
  const selection = getSelectedLayers();
  const mixedTypes = isMixedSelection(selection);
  const canChangeType = active && !mixedTypes && CONVERTIBLE_TYPES.includes(active.type);
  typeField.classList.toggle("disabled", !canChangeType);
  // A straight line has no counterpart to convert to (nothing to carry over), so its
  // selector just shows its own, disabled, entry.
  typeSelect.value = canChangeType ? active.type : active && active.type === "straight" ? "straight" : "motif";

  // Animation speed: same "lives in the Layers panel" reasoning as opacity. A full,
  // unbroken ring looks identical at every rotation, but a cut or gapped one visibly
  // turns, so Ring is no longer excluded.
  const canAnimate = !!active;
  document.getElementById("layerAnimSpeedField").classList.toggle("disabled", !canAnimate);
  setFieldValue("layerAnimSpeed", canAnimate ? active.animSpeed || 0 : 0);

  const placementPanel = document.getElementById("placementPanel");
  if (!active) {
    [ringPanel, motifPanel, linePanel, shapePanel, textPanel, straightPanel, placementPanel].forEach((p) => p.classList.add("disabled", "hidden"));
    return;
  }

  placementPanel.classList.remove("disabled", "hidden");
  const place = placementOf(active);
  setFieldValue("placeOriginX", place.originX);
  setFieldValue("placeOriginY", place.originY);
  document.getElementById("placeMirror").value = place.mirror;
  setFieldValue("placeArcStart", place.arcStart);
  setFieldValue("placeArcSweep", place.arcSweep);
  setFieldValue("placeGapCount", place.gapCount);
  setFieldValue("placeGapSize", place.gapSize);
  // A straight line has no circle to cut, so the arc and gap fields don't apply to it (nor to
  // a selection that includes one: those fields only show where every layer has them).
  document.querySelectorAll("#placementPanel [data-arc-only]").forEach((el) => (el.style.display = selection.some((l) => l.type === "straight" || textIsStraight(l)) ? "none" : ""));

  [ringPanel, motifPanel, linePanel, shapePanel, textPanel, straightPanel].forEach((p) => p.classList.remove("disabled"));
  if (mixedTypes) {
    [ringPanel, motifPanel, linePanel, shapePanel, textPanel, straightPanel].forEach((p) => p.classList.add("hidden"));
    markMixedFields(selection);
    refreshGroupOriginUI();
    updateLayerListMeta();
    return;
  }
  const isText = active.type === "text";
  ringPanel.classList.toggle("hidden", active.type !== "ring");
  // A Text layer uses the Asset panel for everything except the bitmap itself.
  motifPanel.classList.toggle("hidden", active.type !== "motif" && !isText);
  textPanel.classList.toggle("hidden", !isText);
  linePanel.classList.toggle("hidden", active.type !== "line");
  shapePanel.classList.toggle("hidden", active.type !== "shape");
  straightPanel.classList.toggle("hidden", active.type !== "straight");

  if (active.type === "straight") {
    setFieldValue("straightAngle", active.angle);
    setFieldValue("straightLength", active.length);
    setFieldValue("straightOffset", active.offset);
    setFieldValue("straightStrokeWidth", active.strokeWidth);
    document.getElementById("straightStrokeColor").value = active.strokeColor;
    document.getElementById("straightStyle").value = active.lineStyle;
    setFieldValue("straightDashLength", active.dashLength);
    setFieldValue("straightDashGap", active.dashGap);
    setFieldValue("straightCount", active.count);
    // A dot has no length of its own, only a spacing.
    document.getElementById("straightDashLengthField").style.display = active.lineStyle === "dashed" ? "" : "none";
    document.getElementById("straightDashGapField").style.display = active.lineStyle === "solid" ? "none" : "";
    document.getElementById("straightCountHint").textContent = active.offset ? "Copies spread over 360°." : "Copies spread over 180° (the line is symmetric).";
  } else if (active.type === "ring") {
    setFieldValue("ringRadius", active.radius);
    setFieldValue("ringStrokeWidth", active.strokeWidth);
    document.getElementById("ringStrokeColor").value = active.strokeColor;
    document.getElementById("ringFillOn").checked = !!active.fillOn;
    document.getElementById("ringFillColor").value = active.fillColor || "#e0e0e0";
  } else if (active.type === "motif" || isText) {
    const hasImage = !!active.imageDataUrl && !isText;
    document.getElementById("motifUploadField").style.display = isText ? "none" : "";
    document.getElementById("motifPanelTitle").textContent = isText ? "Layout" : "Asset";
    document.getElementById("motifNoImageHint").style.display = hasImage || isText ? "none" : "";
    document.getElementById("motifPreviewWrap").style.display = hasImage ? "" : "none";
    if (isText) {
      const ta = document.getElementById("textContent");
      if (ta.value !== active.text) ta.value = active.text;
      document.getElementById("textFont").value = active.fontId;
      updateGlyphBox("text", active.fontId);
      document.getElementById("textColor").value = active.textColor;
      setFieldValue("textLetterSpacing", active.letterSpacing || 0);
      document.getElementById("textAlign").value = active.textAlign || "center";
      setFieldValue("textLeading", active.leading ?? 120);
      document.getElementById("textKerning").value = active.kerning || "auto";
      setFieldValue("textScaleX", active.scaleX ?? 100);
      setFieldValue("textScaleY", active.scaleY ?? 100);
      setFieldValue("textBaseline", active.baselineShift ?? 0);
      setFieldValue("textCharRotation", active.charRotation ?? 0);
      document.getElementById("textAllCaps").checked = !!active.allCaps;
      document.getElementById("textSmallCaps").checked = !!active.smallCaps;
      document.getElementById("textUnderline").checked = !!active.underline;
      document.getElementById("textStrike").checked = !!active.strike;
      document.getElementById("textFitArc").checked = !!active.fitArc;
      {
        const radial = textIsRadial(active);
        const flat = textIsStraight(active);
        document.getElementById("textDirection").value = flat ? "straight" : radial ? "radial" : "around";
        document.getElementById("textRead").value = active.textRead === "inward" ? "inward" : "outward";
        document.getElementById("textReadField").style.display = radial ? "" : "none";
        document.getElementById("textFitRow").style.display = radial || flat ? "none" : "";
        setFieldValue("textWordRotation", Math.round(wrapDegrees(textWordRotation(active)) * 100) / 100);
        document.getElementById("textWordRotationField").style.display = flat ? "" : "none";
        const opts = document.getElementById("textAlign").options;
        const labels = flat
          ? ["Left (starts at the origin)", "Centre (centred on the origin)", "Right (ends at the origin)"]
          : radial
          ? ["Start (starts at the radius)", "Centre (centred on the radius)", "End (ends at the radius)"]
          : ["Left (starts at the start angle)", "Centre (centred on it)", "Right (ends at it)"];
        for (let i = 0; i < 3 && i < opts.length; i++) opts[i].textContent = labels[i];
        // Straight layout has no ring: Radius, Count, Start angle, Follow ring and Alternate flip (one copy) do not apply
        for (const id of ["motifRadius", "motifCount", "motifStartAngle", "motifFollowRing", "motifAlternateFlip"]) {
          const box = document.getElementById(id).closest(".sf, .sf-toggle");
          if (box) box.style.display = flat ? "none" : "";
        }
      }
      updateTextFitHint(active);
    }
    // For text the size field is the letter size (and its range is different).
    document.getElementById("motifSizeLabel").textContent = isText ? "Letter size (font size)" : "Size";
    for (const id of ["motifSize", "motifSizeNum"]) {
      document.getElementById(id).setAttribute("min", isText ? TEXT_SIZE_MIN : 25);
      document.getElementById(id).setAttribute("max", isText ? TEXT_SIZE_MAX : 1250);
    }
    // Text always follows the ring letter by letter, so there is nothing to bend.
    document.getElementById("motifBendField").style.display = isText ? "none" : "";
    if (!isText) {
      for (const id of ["motifRadius", "motifCount", "motifStartAngle", "motifFollowRing", "motifAlternateFlip"]) {
        const box = document.getElementById(id).closest(".sf, .sf-toggle");
        if (box) box.style.display = "";
      }
    }
    if (hasImage) {
      document.getElementById("motifPreviewImg").src = active.imageDataUrl;
      document.getElementById("motifFileName").textContent = active.imageName || "Image loaded";
    }
    setFieldValue("motifRadius", active.radius);
    setFieldValue("motifSize", active.size);
    setFieldValue("motifCount", active.count);
    setFieldValue("motifStartAngle", active.startAngle);
    setFieldValue("motifRotation", active.rotation);
    document.getElementById("motifFollowRing").checked = active.followRing;
    setFieldValue("motifBend", active.bend);
    document.getElementById("motifFlip").checked = active.flip;
    document.getElementById("motifFlipHorizontal").checked = active.flipHorizontal;
    document.getElementById("motifAlternateFlip").checked = active.alternateFlip;
  } else if (active.type === "line") {
    setFieldValue("lineRadius", active.radius);
    setFieldValue("lineLength", active.length);
    setFieldValue("lineStrokeWidth", active.strokeWidth);
    document.getElementById("lineStrokeColor").value = active.strokeColor;
    setFieldValue("lineCount", active.count);
    setFieldValue("lineStartAngle", active.startAngle);
    setFieldValue("lineRotation", active.rotation);
    document.getElementById("lineFollowRing").checked = active.followRing;
  } else if (active.type === "shape") {
    document.getElementById("shapeKind").value = active.shapeKind;
    setFieldValue("shapeRadius", active.radius);
    setFieldValue("shapeSize", active.size);
    setFieldValue("shapeSizeY", active.sizeY != null ? active.sizeY : active.size);
    {
      const locked = active.lockRatio !== false;
      const btn = document.getElementById("shapeLockRatio");
      btn.innerHTML = lockRatioIconSvg(locked);
      btn.classList.toggle("locked", locked);
      btn.setAttribute("aria-pressed", String(locked));
    }
    document.getElementById("shapeFillColor").value = active.fillColor;
    setFieldValue("shapeFillOpacity", active.fillOpacity);
    setFieldValue("shapeStrokeWidth", active.strokeWidth);
    document.getElementById("shapeStrokeColor").value = active.strokeColor;
    setFieldValue("shapeCount", active.count);
    setFieldValue("shapeStartAngle", active.startAngle);
    setFieldValue("shapeRotation", active.rotation);
    document.getElementById("shapeFollowRing").checked = active.followRing;
    setFieldValue("shapeBend", active.bend || 0);
    document.getElementById("shapeFlip").checked = !!active.flip;
    document.getElementById("shapeFlipHorizontal").checked = !!active.flipHorizontal;
    document.getElementById("shapeAlternateFlip").checked = !!active.alternateFlip;
    setFieldValue("shapeFlipOffset", active.flipOffset || 0);
  }

  // Every field above was filled from the ACTIVE layer; this overwrites any of them the
  // rest of the selection disagrees on with a dash.
  markMixedFields(getSelectedLayers());
  refreshGroupOriginUI();
  updateLayerListMeta();
}

// Placement panel — every layer type, so no per-type variants of these.
// A whole group selected: the fields show and edit the group's stored origin (members stay put).
function originEditGroup() {
  return currentMode === "circle" ? selectedWholeGroup(state) : null;
}
bindControl("placeOriginX", (l, el) => {
  const w = originEditGroup();
  if (w) w.originX = Number(el.value);
  else l.originX = Number(el.value);
});
bindControl("placeOriginY", (l, el) => {
  const w = originEditGroup();
  if (w) w.originY = Number(el.value);
  else l.originY = Number(el.value);
});

function refreshGroupOriginUI() {
  const w = originEditGroup();
  const show = (id, on) => (document.getElementById(id).style.display = on ? "" : "none");
  show("placeCentreBtn", !w);
  show("placeGroupRingBtn", !!w);
  show("placeGroupContentsBtn", !!w);
  show("placeGroupHint", !!w);
  if (!w) return;
  const o = groupOriginAt(w);
  setFieldValue("placeOriginX", o.x);
  setFieldValue("placeOriginY", o.y);
  for (const id of ["placeOriginXNum", "placeOriginYNum"]) {
    const el = document.getElementById(id);
    if (document.activeElement !== el) el.value = id === "placeOriginXNum" ? o.x : o.y;
  }
}

// Middle of the group's painted bounding box (the drawn wrapper, repeat copies and blend steps included), relative to
// the ring centre; null when nothing of it is drawn.
function groupContentsCentre(g) {
  const el = document.querySelector(`#canvas [data-group-id="${g.id}"]`);
  if (!el) return null;
  try {
    const b = el.getBBox();
    if (!(b.width > 0 || b.height > 0)) return null;
    return { x: Math.round((b.x + b.width / 2 - CENTER) * 100) / 100, y: Math.round((b.y + b.height / 2 - CENTER) * 100) / 100 };
  } catch (_) {
    return null;
  }
}

function setGroupOriginTo(getPoint) {
  const w = originEditGroup();
  if (!w) return;
  const p = getPoint(w);
  if (!p) return;
  const o = groupOriginAt(w);
  if (o.x === p.x && o.y === p.y) return;
  pushHistory();
  w.originX = p.x;
  w.originY = p.y;
  refreshControls();
  render();
}
document.getElementById("placeGroupRingBtn").addEventListener("click", () => setGroupOriginTo(() => ({ x: 0, y: 0 })));
document.getElementById("placeGroupContentsBtn").addEventListener("click", () => setGroupOriginTo(groupContentsCentre));
bindControl("placeMirror", (l, el) => {
  if (el.value) l.mirror = el.value;
});
bindControl("placeArcStart", (l, el) => (l.arcStart = Number(el.value)));
bindControl("placeArcSweep", (l, el) => (l.arcSweep = Math.min(360, Math.max(1, Number(el.value)))));
bindControl("placeGapCount", (l, el) => (l.gapCount = Math.max(0, Math.round(Number(el.value)))));
bindControl("placeGapSize", (l, el) => (l.gapSize = Math.max(0, Number(el.value))));
document.getElementById("placeCentreBtn").addEventListener("click", () => {
  const targets = getSelectedLayers();
  if (targets.length === 0) return;
  pushHistory();
  for (const l of targets) {
    l.originX = 0;
    l.originY = 0;
  }
  refreshControls();
  render();
});

// The width/height ratio a locked Shape should hold, captured ONCE at the start of a
// gesture (a slider drag, or a typing run up to blur) and cleared when it ends — see the
// endGesture handlers below. Re-deriving it from the CURRENT rounded integers on every
// input tick let rounding error compound instead: width/height can only be stored as
// whole numbers, so at width 11 a 0.5 ratio becomes 6/11 = 0.545, and dragging onward to
// width 300 in that same motion then applied the corrupted ratio — 200x100 came out
// 300x164 instead of 300x150. Capturing once keeps the intermediate rounding from feeding
// back in, so the shape ends the drag with the proportions it started with. Shared by
// both modes' shape panels.
let lockedRatioForGesture = null;

function shapeLockedRatio(layer) {
  if (lockedRatioForGesture === null) {
    const sizeY = layer.sizeY != null ? layer.sizeY : layer.size;
    lockedRatioForGesture = layer.size > 0 ? sizeY / layer.size : 1;
  }
  return lockedRatioForGesture;
}

// True when `layer` has no property for control `id` to edit (opacity is optional on every
// layer, so it never counts as missing).
function lacksField(id, layer) {
  const prop = CONTROL_PROPERTY[id];
  return !!prop && prop !== "opacity" && prop !== "mask" && !(prop in layer);
}

function bindControl(id, apply) {
  const el = document.getElementById(id);
  const numEl = document.getElementById(id + "Num");

  const handle = (source) => {
    if (source === el && numEl) numEl.value = el.value;
    if (source === numEl) {
      // Mid-typed math expression (e.g. "40+") or an emptied box isn't a real value yet —
      // leave the slider/model alone until it either becomes a plain number or blur
      // evaluates it (see evaluateNumericExpression), instead of feeding NaN through.
      if (numEl.value.trim() === "" || !Number.isFinite(Number(numEl.value))) return;
      el.value = numEl.value;
    }
    const active = getActiveLayer();
    if (!active) return;
    // One history checkpoint per gesture (drag/pick), not per intermediate 'input'
    // tick — 'change' (fires once, on release/commit) closes the gesture again.
    if (!historyGestureOpen) {
      historyGestureOpen = true;
      pushHistory();
    }
    // Reads from `source`, not always `el` — typing an off-step value (e.g. 273 into a
    // step=5 rotation) into the num box gets silently rounded the moment it's mirrored
    // onto the range slider (browsers snap a range input's .value to the nearest step
    // even on a plain assignment), so applying from el would apply that rounded value
    // instead of what was actually typed.
    // Applies to the whole selection, not just the active layer — that IS multi-select.
    // Each layer is passed through the same apply function individually, so per-layer
    // logic (the shape lock-ratio maths, for instance) still works correctly on each one.
    // In a mixed selection a layer without this field is skipped, so an edit never adds a
    // field to a type that doesn't have it.
    const targets = getSelectedLayers();
    const mixed = isMixedSelection(targets);
    for (const target of targets) {
      if (mixed && lacksField(id, target)) continue;
      apply(target, source);
    }
    refreshControls();
    requestRender();
  };
  const endGesture = () => {
    historyGestureOpen = false;
    lockedRatioForGesture = null; // next gesture re-reads the ratio from the committed size
  };

  el.addEventListener("input", () => handle(el));
  el.addEventListener("change", endGesture);
  if (numEl) {
    numEl.addEventListener("input", () => handle(numEl));
    numEl.addEventListener("change", endGesture);
  }
}

// Opacity — unlike every other control here, applies to whichever layer is active
// regardless of its type, since it's rendered directly on the shared <g> wrapper.
bindControl("layerOpacity", (l, el) => (l.opacity = Number(el.value)));
bindControl("layerMask", (l, el) => {
  const whole = currentMode === "circle" ? selectedWholeGroup(state) : null;
  if (whole) {
    // a whole group selected: the GROUP becomes the mask (applied once, not per member)
    if (el.checked) whole.mask = true;
    else delete whole.mask;
    blendUpdateMeta(whole);
    return;
  }
  if (el.checked) l.mask = true;
  else delete l.mask;
});
bindControl("layerAnimSpeed", (l, el) => {
  l.animSpeed = Number(el.value);
  ensureAnimationRunning();
});

bindControl("ringRadius", (l, el) => (l.radius = Math.max(0, Number(el.value))));
bindControl("ringStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
bindControl("ringStrokeColor", (l, el) => (l.strokeColor = el.value));
bindControl("ringFillOn", (l, el) => (l.fillOn = el.checked));
bindControl("ringFillColor", (l, el) => {
  l.fillColor = el.value;
  l.fillOn = true; // picking a colour turns the fill on
  document.getElementById("ringFillOn").checked = true;
});

bindControl("motifRadius", (l, el) => (l.radius = Math.max(0, Number(el.value))));
bindControl("motifSize", (l, el) => (l.size = Number(el.value)));
bindControl("motifCount", (l, el) => (l.count = Number(el.value)));
bindControl("motifStartAngle", (l, el) => (l.startAngle = Number(el.value)));
bindControl("motifRotation", (l, el) => (l.rotation = Number(el.value)));
bindControl("motifBend", (l, el) => (l.bend = Number(el.value)));
bindControl("motifFlip", (l, el) => (l.flip = el.checked));
bindControl("motifFlipHorizontal", (l, el) => (l.flipHorizontal = el.checked));
bindControl("motifAlternateFlip", (l, el) => (l.alternateFlip = el.checked));
bindControl("motifFollowRing", (l, el) => (l.followRing = el.checked));

bindControl("lineRadius", (l, el) => (l.radius = Math.max(0, Number(el.value))));
bindControl("lineLength", (l, el) => (l.length = Number(el.value)));
bindControl("lineStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
bindControl("lineStrokeColor", (l, el) => (l.strokeColor = el.value));
bindControl("lineCount", (l, el) => (l.count = Number(el.value)));
bindControl("lineStartAngle", (l, el) => (l.startAngle = Number(el.value)));
bindControl("lineRotation", (l, el) => (l.rotation = Number(el.value)));
bindControl("lineFollowRing", (l, el) => (l.followRing = el.checked));

bindControl("straightAngle", (l, el) => (l.angle = Number(el.value)));
bindControl("straightLength", (l, el) => (l.length = Math.max(1, Number(el.value))));
bindControl("straightOffset", (l, el) => (l.offset = Number(el.value)));
bindControl("straightStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
bindControl("straightStrokeColor", (l, el) => (l.strokeColor = el.value));
bindControl("straightStyle", (l, el) => {
  if (el.value) l.lineStyle = el.value;
});
bindControl("straightDashLength", (l, el) => (l.dashLength = Math.max(1, Number(el.value))));
bindControl("straightDashGap", (l, el) => (l.dashGap = Math.max(1, Number(el.value))));
bindControl("straightCount", (l, el) => (l.count = Math.max(1, Math.round(Number(el.value)))));

bindControl("shapeKind", (l, el) => {
  const kind = el.value;
  if (l.lockRatio !== false) {
    const curSizeY = l.sizeY != null ? l.sizeY : l.size;
    if (kind === "halfCircle" && l.shapeKind !== "halfCircle") {
      l.sizeY = Math.round(curSizeY / 2);
    } else if (kind !== "halfCircle" && l.shapeKind === "halfCircle") {
      l.sizeY = Math.round(curSizeY * 2);
    }
  }
  l.shapeKind = kind;
});
bindControl("shapeBend", (l, el) => (l.bend = Number(el.value)));
bindControl("shapeRadius", (l, el) => (l.radius = Math.max(0, Number(el.value))));
bindControl("shapeSize", (l, el) => {
  const newSize = Number(el.value);
  if (l.lockRatio !== false) l.sizeY = Math.round(newSize * shapeLockedRatio(l));
  l.size = newSize;
});
bindControl("shapeSizeY", (l, el) => {
  const newSizeY = Number(el.value);
  if (l.lockRatio !== false) {
    const ratio = shapeLockedRatio(l);
    if (ratio > 0) l.size = Math.round(newSizeY / ratio);
  }
  l.sizeY = newSizeY;
});
document.getElementById("shapeLockRatio").addEventListener("click", () => {
  const active = getActiveLayer();
  if (!active) return;
  pushHistory();
  active.lockRatio = active.lockRatio === false; // toggle, defaulting undefined -> true -> false
  lockedRatioForGesture = null; // re-lock to whatever proportions it has right now
  refreshControls();
});
bindControl("shapeFillColor", (l, el) => (l.fillColor = el.value));
bindControl("shapeFillOpacity", (l, el) => (l.fillOpacity = Number(el.value)));
bindControl("shapeStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
bindControl("shapeStrokeColor", (l, el) => (l.strokeColor = el.value));
bindControl("shapeCount", (l, el) => (l.count = Number(el.value)));
bindControl("shapeStartAngle", (l, el) => (l.startAngle = Number(el.value)));
bindControl("shapeRotation", (l, el) => (l.rotation = Number(el.value)));
bindControl("shapeFollowRing", (l, el) => (l.followRing = el.checked));
bindControl("shapeFlip", (l, el) => (l.flip = el.checked));
bindControl("shapeFlipHorizontal", (l, el) => (l.flipHorizontal = el.checked));
bindControl("shapeAlternateFlip", (l, el) => (l.alternateFlip = el.checked));
bindControl("shapeFlipOffset", (l, el) => (l.flipOffset = Number(el.value)));

// Text layers (the layout fields reuse the Asset panel's motif* controls above).
bindControl("textContent", (l, el) => (l.text = el.value));
bindControl("textFont", (l, el) => {
  if (el.value) l.fontId = el.value;
});
bindControl("textColor", (l, el) => (l.textColor = el.value));
bindControl("textLetterSpacing", (l, el) => (l.letterSpacing = Number(el.value)));
bindControl("textAlign", (l, el) => (l.textAlign = el.value));
bindControl("textLeading", (l, el) => (l.leading = Number(el.value)));
bindControl("textKerning", (l, el) => (l.kerning = el.value));
bindControl("textScaleX", (l, el) => (l.scaleX = Number(el.value)));
bindControl("textScaleY", (l, el) => (l.scaleY = Number(el.value)));
bindControl("textBaseline", (l, el) => (l.baselineShift = Number(el.value)));
bindControl("textCharRotation", (l, el) => (l.charRotation = Number(el.value)));
bindControl("textAllCaps", (l, el) => (l.allCaps = el.checked));
bindControl("textSmallCaps", (l, el) => (l.smallCaps = el.checked));
bindControl("textUnderline", (l, el) => (l.underline = el.checked));
bindControl("textStrike", (l, el) => (l.strike = el.checked));
bindControl("textFitArc", (l, el) => (l.fitArc = el.checked));
bindControl("textDirection", (l, el) => {
  const to = el.value === "straight" ? "straight" : el.value === "radial" ? "radial" : "around";
  if (to === "straight" && !textIsStraight(l)) {
    // Switching to Straight: the origin goes to where the text is now (its visual centre), centred, not turned.
    const c = textVisualCentre(l);
    if (c) {
      l.originX = Math.round((c.x - CENTER) * 10) / 10;
      l.originY = Math.round((c.y - CENTER) * 10) / 10;
    }
    l.textAlign = "center";
    l.wordRotation = 0;
  }
  l.textDirection = to;
});
bindControl("textWordRotation", (l, el) => (l.wordRotation = wrapDegrees(Number(el.value))));
bindControl("textRead", (l, el) => (l.textRead = el.value === "inward" ? "inward" : "outward"));
// bindControl closes an undo gesture on 'change', which for a textarea only fires on
// blur — so a whole typing session would be ONE undo step. Close it after a pause too:
// one undo entry per burst of typing.
{
  let timer = null;
  document.getElementById("textContent").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => (historyGestureOpen = false), 700);
  });
}

// Shared by file-upload and the asset-picker modal — both end up with a data URL and
// a display name, then need the identical "install it on this motif layer" steps.
function applyMotifImageToLayer(layer, dataUrl, filename, onDone) {
  const img = new Image();
  img.onload = () => {
    layer.imageDataUrl = dataUrl;
    layer.imageName = filename;
    layer.naturalWidth = img.naturalWidth;
    layer.naturalHeight = img.naturalHeight;
    layer.imageEl = img;
    layer.bendCache = null;
    layer.bendCacheFlipped = null;
    onDone();
  };
  img.src = dataUrl;
}

document.getElementById("motifUpload").addEventListener("change", (e) => {
  const active = getActiveLayer();
  const file = e.target.files[0];
  if (!active || active.type !== "motif" || !file) return;
  pushHistory();
  const reader = new FileReader();
  reader.onload = () => {
    applyMotifImageToLayer(active, reader.result, file.name, () => {
      renderLayerList();
      refreshControls();
      render();
    });
  };
  reader.readAsDataURL(file);
});

document.getElementById("addRingBtn").addEventListener("click", addRingLayer);
document.getElementById("addMotifBtn").addEventListener("click", addMotifLayer);
document.getElementById("addLineBtn").addEventListener("click", addLineLayer);
document.getElementById("addShapeBtn").addEventListener("click", addShapeLayer);
document.getElementById("addTextBtn").addEventListener("click", addTextLayer);
document.getElementById("addStraightBtn").addEventListener("click", addStraightLayer);
document.getElementById("duplicateLayerBtn").addEventListener("click", duplicateLayer);
document.getElementById("renameLayerBtn").addEventListener("click", () => renameSelection(circleApi));
document.getElementById("groupLayersBtn").addEventListener("click", () => groupSelection(circleApi));
document.getElementById("ungroupLayersBtn").addEventListener("click", () => ungroupSelection(circleApi));
document.getElementById("collapseAllGroupsBtn").addEventListener("click", () => setAllGroupsCollapsed(circleApi, true));
document.getElementById("expandAllGroupsBtn").addEventListener("click", () => setAllGroupsCollapsed(circleApi, false));
document.getElementById("removeLayerBtn").addEventListener("click", removeLayer);
document.getElementById("clearLayersBtn").addEventListener("click", clearLayers);
document.getElementById("randomizeSpeedsBtn").addEventListener("click", randomizeAnimSpeeds);
document.getElementById("zeroSpeedsBtn").addEventListener("click", zeroAnimSpeeds);
document.getElementById("moveUpBtn").addEventListener("click", () => moveLayer("up"));
document.getElementById("moveDownBtn").addEventListener("click", () => moveLayer("down"));
document.getElementById("undoBtn").addEventListener("click", () => undo());
document.getElementById("redoBtn").addEventListener("click", () => redo());

document.getElementById("layerTypeSelect").addEventListener("change", (e) => {
  const active = getActiveLayer();
  if (!active || !CONVERTIBLE_TYPES.includes(active.type) || isMixedSelection(getSelectedLayers())) return;
  const newType = e.target.value;
  if (newType === active.type) return;
  pushHistory();
  const idx = state.layers.findIndex((l) => l.id === active.id);
  state.layers[idx] = convertLayerType(active, newType);
  renderLayerList();
  refreshControls();
  render();
});

// --- Global mask ---
// A global setting (state.mask), not a per-layer one — same gesture-guarded history/apply
// shape as bindControl above, just targeting state.mask unconditionally instead of
// getActiveLayer() (there's nothing to be "no active layer" about here).
function bindMaskControl(id, apply) {
  const el = document.getElementById(id);
  const numEl = document.getElementById(id + "Num");

  const handle = (source) => {
    if (source === el && numEl) numEl.value = el.value;
    if (source === numEl) {
      if (numEl.value.trim() === "" || !Number.isFinite(Number(numEl.value))) return;
      el.value = numEl.value;
    }
    if (!historyGestureOpen) {
      historyGestureOpen = true;
      pushHistory();
    }
    // Same reasoning as bindControl — read from `source`, not always `el`, so a typed
    // off-step value isn't silently rounded away by the slider's own step-snapping.
    apply(state.mask, source);
    refreshMaskControls();
    requestRender();
  };
  const endGesture = () => (historyGestureOpen = false);

  el.addEventListener("input", () => handle(el));
  el.addEventListener("change", endGesture);
  if (numEl) {
    numEl.addEventListener("input", () => handle(numEl));
    numEl.addEventListener("change", endGesture);
  }
}

function refreshMaskControls() {
  const mask = state.mask;
  document.getElementById("maskEnabled").checked = mask.enabled;
  setFieldValue("maskSize", mask.size);
  document.getElementById("maskInvert").checked = mask.invert;
  const hasImage = !!mask.imageDataUrl;
  document.getElementById("maskNoImageHint").style.display = hasImage ? "none" : "";
  document.getElementById("maskPreviewWrap").style.display = hasImage ? "" : "none";
  if (hasImage) {
    document.getElementById("maskPreviewImg").src = mask.imageDataUrl;
    document.getElementById("maskFileName").textContent = mask.imageName || "Image loaded";
  }
}

bindMaskControl("maskEnabled", (mask, el) => (mask.enabled = el.checked));
bindMaskControl("maskSize", (mask, el) => (mask.size = Number(el.value)));
bindMaskControl("maskInvert", (mask, el) => (mask.invert = el.checked));

document.getElementById("maskUpload").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pushHistory();
  const reader = new FileReader();
  reader.onload = () => {
    state.mask.imageDataUrl = reader.result;
    state.mask.imageName = file.name;
    refreshMaskControls();
    render();
  };
  reader.readAsDataURL(file);
});

// --- Global roughness (rings, lines, shapes) ---
// A mode-wide setting like the mask above, not a per-layer field — one slider governs
// every Ring/Line/Shape's outline at once (see drawRing/drawLine/drawShape), so this
// binds directly to state.roughness instead of going through bindControl's
// getActiveLayer() gate.
function roughnessInput(e) {
  if (!historyGestureOpen) {
    historyGestureOpen = true;
    pushHistory();
  }
  state.roughness = Math.min(100, Math.max(0, Number(e.target.value)));
  setFieldValue("roughness", state.roughness);
  requestRender(false); // never a draft: the slider is about the roughness itself
}
document.getElementById("roughness").addEventListener("input", roughnessInput);
document.getElementById("roughness").addEventListener("change", () => (historyGestureOpen = false));
document.getElementById("roughnessNum").addEventListener("input", roughnessInput);
document.getElementById("roughnessNum").addEventListener("change", () => (historyGestureOpen = false));

// --- Animation clock ---
// One continuous clock shared by both modes' rotation/scroll math. `animTimeOverride`
// lets APNG export render a frame at an EXACT chosen instant instead of "whatever time
// it is right now": set it, re-render, read the SVG, then clear it back to null so the
// live preview keeps following the real clock afterward.
const animStartTime = performance.now();
let animTimeOverride = null;

function getAnimElapsedSeconds() {
  return animTimeOverride != null ? animTimeOverride : (performance.now() - animStartTime) / 1000;
}

// Circle animation export: while it renders, every layer's speed is snapped to a whole number
// of turns per loop (exportSpeedL = the loop length in seconds), so the last frame flows into the
// first. The layers' own animSpeed is never touched; every spin in Circle mode reads it through here.
let exportSpeedL = null;

function snapSpeedToLoop(speed, loopSeconds) {
  if (!speed) return 0;
  const turns = Math.max(1, Math.round((Math.abs(speed) * loopSeconds) / 360)); // never fewer than one turn: it must keep moving
  return (Math.sign(speed) * turns * 360) / loopSeconds;
}

function layerSpeedDeg(layer) {
  return exportSpeedL == null ? layer.animSpeed || 0 : snapSpeedToLoop(exportBaseSpeed(layer), exportSpeedL);
}

// Layer ids the user switched off in the Animation export panel: they stand still in the exported clip (session only,
// the project's own speeds are never touched). A drawn layer that is not a real project layer follows its source:
// a Repeat copy takes its source's switch; a Blend step takes the mix of its start and end layer's export speeds
// (a switched-off one counts as 0), so a step only stands still when both are off.
const circleAnimOff = new Set();

function exportBaseSpeed(layer) {
  const own = layer.animSpeed || 0;
  if (!circleAnimOff.size) return own;
  if (layer._blendStep != null && layer._blendW != null) {
    const g = groupById(state, layer._blendGroup);
    const start = g && g.blend ? state.layers.find((l) => l.id === g.blend.startId) : null;
    const end = g && g.blend ? state.layers.find((l) => l.id === g.blend.endId) : null;
    if (!start || !end || !(circleAnimOff.has(start.id) || circleAnimOff.has(end.id))) return own;
    const s0 = circleAnimOff.has(start.id) ? 0 : start.animSpeed || 0;
    const s1 = circleAnimOff.has(end.id) ? 0 : end.animSpeed || 0;
    return s0 + (s1 - s0) * layer._blendW;
  }
  return circleAnimOff.has(layer._repeatSrc ?? layer.id) ? 0 : own;
}

function layerSpinDeg(layer) {
  return layerSpeedDeg(layer) * getAnimElapsedSeconds();
}

// Pixels contributed by ONE tile-width shift per loop at the current instant — multiply
// by a layer's own animSpeed (a signed integer count of tile-widths per loop) to get its
// actual shift. Because that's always a whole multiple of the tile width right at the
// loop boundary, EVERY layer lands back on its exact starting position when the loop
// restarts, no matter what its own animSpeed is — that's what keeps independently-sped-up
// layers looping together seamlessly instead of drifting apart. Straight mode still
// exports animation, so it keeps this loop-seamless model; Circle mode dropped it for a
// plain continuous degrees/second speed (see distributeAngles) once it stopped exporting
// animation and became a live-preview-only visualizer.
function animPhasePx(loopDuration, tileWidth) {
  const t = getAnimElapsedSeconds() % loopDuration;
  return (t / loopDuration) * tileWidth;
}

let animationFrameActive = false;

// Only the mode actually on screen counts: the tick below renders exactly one mode, so
// letting the OTHER mode's speeds keep the loop alive just redraws the visible mode over
// and over with nothing in it changing (measured at 24 identical full rebuilds a second
// in Straight mode, caused purely by a Circle layer's speed). setMode restarts the loop
// when the visible mode changes, which is what this being mode-scoped relies on.
function currentModeAnimating() {
  const layers = currentMode === "circle" ? state.layers : smState.layers;
  return layers.some((l) => l.animSpeed);
}

// requestAnimationFrame fires at the DISPLAY's own refresh rate (60/120/144Hz...), not
// a fixed 60 — and every fire here means a full render() teardown-and-rebuild (see its
// own comment), so on a high-refresh monitor this was redoing that full-price work far
// more often than a slow ornament rotation could ever look different, for no visible
// benefit. previewFps (user-adjustable, see the preview-fps-control buttons) caps how
// often the expensive render actually happens; the rAF loop itself still runs every
// native frame regardless, since that check is cheap and it's what lets the very next
// frame past the interval render promptly instead of waiting for its own late timer.
let previewFps = 30;
let lastAnimRenderTime = 0;
let lastTickTime = 0;

function animationTick(now) {
  if (!currentModeAnimating()) {
    animationFrameActive = false;
    return;
  }
  // Half a frame of tolerance, rather than a bare ">= interval": rAF only ever fires on
  // the display's own frame grid, so a target landing a hair after a frame boundary gets
  // missed and waits a WHOLE extra frame — a 30fps cap on a 60Hz display then renders
  // every 3rd frame (~20fps) instead of every 2nd (~30fps), which measured 23.5fps
  // before this. Accepting anything within half a frame of the target snaps it to the
  // nearest frame the display can actually deliver. frameDelta is measured live, so this
  // self-calibrates to the real refresh rate instead of assuming 60Hz.
  const frameDelta = lastTickTime ? now - lastTickTime : 16.7;
  lastTickTime = now;
  if (now - lastAnimRenderTime >= 1000 / previewFps - frameDelta / 2) {
    lastAnimRenderTime = now;
    renderLiveFrame();
  }
  requestAnimationFrame(animationTick);
}

// While a long export is waiting on an await (rasterizing, zipping), the shared state is
// swapped to its capture setup (frozen clock, one layer, export box...). A live frame drawn
// then would show that setup — frozen at t=0, one layer at a time — and the preview looked
// stuck. The export registers `exportLiveView` (what the live view should look like) and
// this draws the live frame inside a temporary swap back to it. The swap is synchronous and
// the export's own capture (render then read the SVG) is synchronous too, so they never
// overlap. Cleared by the export in its `finally`, error or cancel included.
let exportLiveView = null; // { layers?, override } or null
function renderLiveFrame() {
  const v = exportLiveView;
  if (!v) {
    if (currentMode === "circle") render();
    else smRender();
    return;
  }
  const saved = { layers: state.layers, ovr: animTimeOverride, box: exportBoxOverride, hid: exportShowHidden, blend: blendExpansionOff, hires: brushHiRes, snap: exportSpeedL };
  if (v.layers) state.layers = v.layers;
  animTimeOverride = v.override;
  exportBoxOverride = null;
  exportShowHidden = false;
  blendExpansionOff = false;
  brushHiRes = false;
  exportSpeedL = null;
  try {
    if (currentMode === "circle") render();
    else smRender();
  } finally {
    state.layers = saved.layers;
    animTimeOverride = saved.ovr;
    exportBoxOverride = saved.box;
    exportShowHidden = saved.hid;
    blendExpansionOff = saved.blend;
    brushHiRes = saved.hires;
    exportSpeedL = saved.snap;
  }
}

// Starts the shared rAF loop only while something actually needs it, rather than
// redrawing 60x/second forever for the common case where nothing is animating. No-ops if
// the loop is already running, so callers can fire it unconditionally after anything
// that might have introduced a speed (a slider, an undo, a mode switch, a project load).
function ensureAnimationRunning() {
  if (!animationFrameActive && currentModeAnimating()) {
    animationFrameActive = true;
    lastTickTime = 0;
    requestAnimationFrame(animationTick);
  }
}

// A viewing preference, not a design setting — deliberately not saved with the project
// or tracked by undo, same reasoning as currentMode/animTimeOverride below.
document.querySelectorAll(".preview-fps-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    previewFps = Number(btn.dataset.fps);
    document.querySelectorAll(".preview-fps-btn").forEach((b) => b.classList.toggle("active", b === btn));
  });
});

// --- Distribution math ---
// Angle 0 = top of the circle, increasing clockwise (matches how people read a wreath).
// followRing rotation uses the same angle so the item's "up" direction faces outward;
// layer.rotation is then added on top as a fixed extra spin (e.g. to flip a motif to
// face inward, or angle a line's tick mark) — shared by both motif and line layers.

// Layers saved before Placement existed have none of these fields — read through here
// (never layer.originX directly) so they keep rendering exactly as they did.
function placementOf(layer) {
  const d = placementDefaults();
  return {
    originX: layer.originX ?? d.originX,
    originY: layer.originY ?? d.originY,
    mirror: layer.mirror || d.mirror,
    arcStart: layer.arcStart ?? d.arcStart,
    arcSweep: Math.min(360, Math.max(1, layer.arcSweep ?? d.arcSweep)),
    gapCount: Math.max(0, Math.floor(layer.gapCount ?? d.gapCount)),
    gapSize: Math.max(0, layer.gapSize ?? d.gapSize),
  };
}

// The part of the layer's circle that is actually drawn, as [startDeg, endDeg] pieces in
// the same angle convention as everything else here (0 = top, clockwise) and BEFORE the
// animation spin is added. `full` means an unbroken 360° circle, which callers must keep
// drawing the original way so such layers render byte-for-byte as they did before cuts
// existed. startAngle (item layers only) rotates the whole window, so it composes with
// arcStart instead of fighting it.
//
// Gaps are evenly spaced breaks, each gapSize wide and centred on its spacing point. On a
// full circle with N gaps there are N pieces and the first gap is centred on arcStart;
// on a cut arc the N gaps are interior, giving N+1 pieces with the arc's own ends left
// intact. gapSize is clamped so no piece collapses to nothing.
function visibleArc(layer) {
  const p = placementOf(layer);
  const base = p.arcStart + (layer.startAngle || 0);
  const wraps = p.arcSweep >= 360;
  if (wraps && p.gapCount < 1) return { full: true, pieces: [[base, base + 360]] };
  const pieces = [];
  if (wraps) {
    const period = 360 / p.gapCount;
    const gap = Math.min(p.gapSize, Math.max(0, period - 0.5));
    for (let k = 0; k < p.gapCount; k++) {
      pieces.push([base + k * period + gap / 2, base + (k + 1) * period - gap / 2]);
    }
  } else {
    const period = p.arcSweep / (p.gapCount + 1);
    const gap = Math.min(p.gapSize, Math.max(0, period - 0.5));
    for (let k = 0; k <= p.gapCount; k++) {
      const a0 = k === 0 ? base : base + k * period + gap / 2;
      const a1 = k === p.gapCount ? base + p.arcSweep : base + (k + 1) * period - gap / 2;
      pieces.push([a0, a1]);
    }
  }
  return { full: false, pieces };
}

// THE item distribution helper: where the `count` copies of an item layer (motif, line,
// shape — and any future layer built on the motif pipeline, e.g. Text) sit around its
// circle. Everything else (distributeAngles for the circle view, distributeStraight for
// the unrolled strip) just maps these angles to positions, so cuts and gaps apply to
// every layer type from this one place. Copies are spread evenly along the TOTAL visible
// length, hopping over gaps; on a closed full circle that means 360/count apart (the
// original behaviour), on anything cut both end points of the visible arc get a copy.
function layerAngles(layer) {
  const angles = [];
  const n = Math.floor(layer.count);
  if (n < 1) return angles;
  const arc = visibleArc(layer);
  if (arc.full) {
    const angleStep = 360 / n;
    for (let i = 0; i < n; i++) angles.push(arc.pieces[0][0] + i * angleStep);
    return angles;
  }
  const total = arc.pieces.reduce((sum, [a, b]) => sum + (b - a), 0);
  for (let i = 0; i < n; i++) {
    let t = n === 1 ? total / 2 : (i * total) / (n - 1);
    let angle = arc.pieces[arc.pieces.length - 1][1];
    for (const [a, b] of arc.pieces) {
      if (t <= b - a + 1e-9) {
        angle = a + Math.min(t, b - a);
        break;
      }
      t -= b - a;
    }
    angles.push(angle);
  }
  return angles;
}

function distributeAngles(layer) {
  const items = [];
  const r = layer.radius;
  // Added to the POSITION angle, not straight onto rotation — that's what makes items
  // orbit around the shared center (like the ring physically turning) instead of each
  // one spinning in place on its own axis. When followRing is on, rotation is derived
  // from this same animated angle, so it still keeps facing outward as it orbits.
  // Circle mode is a live visualizer only (no export loop to keep seamless), so speed
  // is just plain degrees/second — continuous and free-running, not quantized to whole
  // turns per shared loop the way Straight mode's exported animation still needs.
  const spin = layerSpinDeg(layer);

  layerAngles(layer).forEach((baseAngleDeg, index) => {
    const angleDeg = baseAngleDeg + spin;
    const angleRad = ((angleDeg - 90) * Math.PI) / 180;
    const x = CENTER + r * Math.cos(angleRad);
    const y = CENTER + r * Math.sin(angleRad);
    const rotation = (layer.followRing ? angleDeg : 0) + layer.rotation;
    items.push({ x, y, rotation, index });
  });
  return items;
}

// --- Straight (unrolled) preview ---
// A read-only second view: one full lap around each layer's own circle, unrolled into
// a flat strip. Distance must match the circular view at the same 1:1 scale as the ring
// editor itself on BOTH axes — X is true arc length (angle_in_radians * that layer's own
// radius, not angle normalized to a shared width) and Y is true radius difference (not
// normalized/stretched to fill a fixed height). This is exact for two items on the SAME
// ring at any angle, and exact for two items on DIFFERENT rings only right at the seam
// angle (see below) — flattening several different-radius rings into one strip can't
// preserve every cross-ring distance everywhere at once (same reason a flat map of the
// globe can't be distance-accurate everywhere), so accuracy is concentrated where it's
// looked at most instead of at the edges.
//
// angle=0 is centered in the middle of the canvas (not pinned to the left edge), so the
// most visible/least-distorted part of the strip is whatever's at the "front" of the
// ring — the two edges represent the far side of the ring split in half and won't line
// up with each other, which is expected.
//
// There's no curvature once unrolled, so followRing/bend have no straight-view
// equivalent: items just use layer.rotation directly, and motifs always render flat
// (never bent). The canvas is sized to whatever the design actually spans — it can end
// up much bigger than the ring editor in either direction; that's expected.
const STRAIGHT_PAD = 60;
let straightExportWidth = CANVAS_SIZE;
let straightExportHeight = 1000;
// Sub-pixel scroll correction left over from the last syncStraightPreviewToRing() call.
let straightSyncScrollCarry = { x: 0, y: 0 };

function radiusToStraightY(radius, maxR, padY) {
  return padY + (maxR - radius);
}

// How far a layer's own artwork can extend from its anchor point, so items sitting
// right at the angle=0 seam (or at the min/max radius) don't get clipped at the edge.
function layerHalfExtent(layer) {
  if (layer.type === "motif") return layer.size * 0.75;
  if (layer.type === "text") {
    // circle text: a letter plus the extra rows further in
    const rows = String(layer.text ?? "").split(/\r?\n/).length;
    const st = textStyle(layer);
    return layer.size * (0.75 * Math.max(1, st.sy) + Math.abs(st.base) + (rows - 1) * st.lead);
  }
  if (layer.type === "shape") {
    const sizeY = layer.sizeY != null ? layer.sizeY : layer.size;
    return Math.max(layer.size, sizeY) * 0.75;
  }
  if (layer.type === "line") return layer.length * 0.75;
  return 0;
}

function distributeStraight(layer, maxR, padY, centerX) {
  const y = radiusToStraightY(layer.radius, maxR, padY);
  // Same fix as distributeAngles: the animated term shifts POSITION (slides the item
  // along the strip, matching the item orbiting around the ring in the circular view),
  // not rotation — this view never rotated items by position anyway (no followRing
  // equivalent here), so rotation stays exactly layer.rotation, unanimated. Same
  // continuous degrees/second speed as distributeAngles, for the same reason.
  const spin = layerSpinDeg(layer);
  return layerAngles(layer).map((baseAngleDeg, index) => {
    const angleDeg = baseAngleDeg + spin;
    let norm = ((angleDeg % 360) + 360) % 360; // [0, 360)
    if (norm > 180) norm -= 360; // (-180, 180], centered on the seam angle
    const x = centerX + ((norm * Math.PI) / 180) * layer.radius;
    return { x, y, rotation: layer.rotation, index };
  });
}

// --- Motif bend ---
// A circle's curvature is the same everywhere for a given radius, so the bent shape
// only needs to be rendered once per layer (as if for a single reference copy sitting
// at the top, angleDeg=0, rotation=0) and then every copy just reuses that same bitmap
// with the ordinary rigid translate+rotate placement — identical to the flat image path,
// and Follow ring / Rotation carry over the same way since both go through item.rotation.
//
// The warp itself is done on a <canvas> by inverse mapping: every destination pixel asks
// where it came from in the source and samples that point once. See renderBentFromSource
// for why that beats the forward-drawn overlapping-slices approach it replaced.
// `flip` defaults to the layer's own Flip toggle, but callers doing alternate-flip
// cloning pass the opposite value explicitly to get the mirrored variant — cached
// separately (keyed on the actual flip value used) so both variants can coexist.
function bentImageKey(layer, flip) {
  return [layer.imageDataUrl, layer.size, layer.bend, layer.radius, layer.naturalWidth, layer.naturalHeight, flip, layer.flipHorizontal].join("|");
}

// Draft mode: is the bitmap for the layer's CURRENT parameters (both flip variants when
// Alternate flip is on) already cached? Never renders anything.
function bentImageCached(layer) {
  const ok = (flip) => {
    const c = layer[flip ? "bendCacheFlipped" : "bendCache"];
    return !!c && c.key === bentImageKey(layer, flip);
  };
  return ok(layer.flip) && (!layer.alternateFlip || ok(!layer.flip));
}

function getBentImage(layer, flip = layer.flip) {
  const key = bentImageKey(layer, flip);
  const cacheProp = flip ? "bendCacheFlipped" : "bendCache";
  if (layer[cacheProp] && layer[cacheProp].key === key) return layer[cacheProp];
  const result = renderBentImage(layer, flip);
  layer[cacheProp] = { key, ...result };
  return layer[cacheProp];
}

// Generalized warp core shared by motif bend (source = the uploaded image) and shape
// bend (source = a small offscreen canvas the flat shape was just drawn onto) — anything
// `ctx.drawImage` accepts works as `source`, so the two callers only differ in what they
// hand in, not in how the warp itself works. `flip` is the vertical flip, applied here as
// a mirrored read. A horizontal flip stays the caller's job to bake into `source` first
// (see renderBentImage), since mirroring across the bend axis is a different operation
// from mirroring the artwork and the two would fight.
function renderBentFromSource(source, sourceW, sourceH, w, h, bend, radius, flip) {
  // INVERSE MAPPING. Every destination pixel works out where in the source it came from
  // and samples that one point — as opposed to the previous approach of slicing the source
  // into a few hundred thin vertical strips and drawing each one rotated into place.
  //
  // Forward-drawing strips has to overlap them, or the slight rotation between neighbours
  // leaves wedge-shaped gaps along every seam. But overlapping means pixels in the overlap
  // get composited twice, and compositing a half-transparent pixel onto itself does not
  // give back a half-transparent pixel (0.5 over 0.5 = 0.75). Since antialiased artwork is
  // ~9% partially-transparent edge pixels, every soft edge in the image quietly darkened
  // and thickened. Measured against the untouched source at bend=0, where the warp should
  // be a no-op, the strip version came out 13% heavier in total alpha with 22% more fully
  // opaque pixels: fine linework turned blunt, which is what "bend distorts the asset"
  // actually looked like. Inverse mapping writes each destination pixel exactly once, so
  // that entire class of artifact is gone — the same measurement now comes back at 0%.
  //
  // It also lets the bounds be derived from the real warped edges instead of padding by
  // half the image height to cover the rotated strips, which shrinks the bitmap ~45%.
  const t = Math.max(0, Math.min(1, bend / 100));

  // Rendered at a higher internal resolution than it is displayed at, then scaled back
  // down by the SVG placement, so a source that out-resolves its display size keeps that
  // detail instead of being resampled away before the warp (and can still supply it to a
  // 4096px export). The returned offsets/size are divided back out, so callers place the
  // bitmap in exactly the artboard units they always did.
  const MAX_BENT_CANVAS = 4096; // keeps a huge asset from allocating an absurd canvas
  const detailScale = w > 0 ? sourceW / w : 1; // >1 when the source out-resolves the display size
  let ss = Math.min(3, Math.max(1, detailScale));
  const projected = Math.max(w, h) * 2 * ss;
  if (projected > MAX_BENT_CANVAS) ss = Math.max(1, ss * (MAX_BENT_CANVAS / projected));

  const wS = w * ss;
  const hS = h * ss;

  // Bending "half way" is the same thing as bending fully around a circle twice the size,
  // so partial bends are handled by inflating the radius rather than by interpolating
  // between a flat and a fully-bent position. That matters: the old lerp moved points
  // towards the chord, quietly compressing the asset horizontally by up to ~4% at mid
  // bend. Wrapping onto a larger circle preserves arc length at every setting, so the
  // artwork keeps its proportions and only its curvature changes.
  const R = t > 0 ? (radius * ss) / t : Infinity;
  const flat = !isFinite(R) || R === 0;

  // Source (sx, sy), measured from the image's own centre, lands here. sy runs down the
  // image and towards the circle's centre, so the radius of a point is R - sy.
  const forward = (sx, sy) => {
    if (flat) return { x: sx, y: sy };
    const a = sx / R;
    const rho = R - sy;
    return { x: rho * Math.sin(a), y: R - rho * Math.cos(a) };
  };

  // The image maps to an annular sector, whose extent is entirely determined by its four
  // edges — so walking the top, middle and bottom edges finds the true bounds. (The old
  // code could only bound the centre line and then padded by hS/2 in every direction.)
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const EDGE_SAMPLES = 128;
  for (let i = 0; i <= EDGE_SAMPLES; i++) {
    const sx = -wS / 2 + (wS * i) / EDGE_SAMPLES;
    for (const sy of [-hS / 2, 0, hS / 2]) {
      const p = forward(sx, sy);
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  const pad = 2 * ss; // room for the bilinear tap to reach past the edge
  // Snapped to whole pixels so the sampling grid keeps a fixed phase: an arbitrary
  // fractional offset would blur an unbent image that should pass through untouched.
  minX = Math.floor(minX - pad);
  minY = Math.floor(minY - pad);
  const canvasW = Math.max(1, Math.ceil(maxX + pad - minX));
  const canvasH = Math.max(1, Math.ceil(maxY + pad - minY));
  const offsetX = -minX;
  const offsetY = -minY;

  // Sampling needs the source as raw pixels. Drawing it into a scratch canvas first also
  // normalizes the two callers' inputs (an <img>, or an offscreen canvas of a flat shape).
  const scratch = document.createElement("canvas");
  scratch.width = sourceW;
  scratch.height = sourceH;
  const sctx = scratch.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(source, 0, 0, sourceW, sourceH);
  const S = sctx.getImageData(0, 0, sourceW, sourceH).data;

  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  const outImage = ctx.createImageData(canvasW, canvasH);
  const D = outImage.data;

  const halfW = wS / 2;
  const halfH = hS / 2;
  const uScale = sourceW / wS;
  const vScale = sourceH / hS;

  for (let py = 0; py < canvasH; py++) {
    const Y = py + 0.5 - offsetY;
    const dy = R - Y; // distance from this row up to the circle's centre
    for (let px = 0; px < canvasW; px++) {
      const X = px + 0.5 - offsetX;
      let sx, sy;
      if (flat) {
        sx = X;
        sy = Y;
      } else {
        sy = R - Math.sqrt(X * X + dy * dy);
        sx = R * Math.atan2(X, dy);
      }
      if (sx < -halfW || sx > halfW || sy < -halfH || sy > halfH) continue;

      const u = (sx + halfW) * uScale - 0.5;
      // Vertical flip is a mirrored read here, which is exact — unlike the strip version,
      // where the caller had to bake flips into the source beforehand.
      const v = (flip ? halfH - sy : sy + halfH) * vScale - 0.5;

      const u0 = Math.floor(u), v0 = Math.floor(v);
      const fu = u - u0, fv = v - v0;
      const cu0 = u0 < 0 ? 0 : u0 > sourceW - 1 ? sourceW - 1 : u0;
      const cv0 = v0 < 0 ? 0 : v0 > sourceH - 1 ? sourceH - 1 : v0;
      const cu1 = u0 + 1 > sourceW - 1 ? sourceW - 1 : u0 + 1 < 0 ? 0 : u0 + 1;
      const cv1 = v0 + 1 > sourceH - 1 ? sourceH - 1 : v0 + 1 < 0 ? 0 : v0 + 1;

      const i00 = (cv0 * sourceW + cu0) * 4;
      const i10 = (cv0 * sourceW + cu1) * 4;
      const i01 = (cv1 * sourceW + cu0) * 4;
      const i11 = (cv1 * sourceW + cu1) * 4;

      const w00 = (1 - fu) * (1 - fv);
      const w10 = fu * (1 - fv);
      const w01 = (1 - fu) * fv;
      const w11 = fu * fv;

      // Blended with alpha premultiplied in, then divided back out. Interpolating raw RGB
      // would pull in the colour stored under fully transparent pixels (usually black),
      // fringing every soft edge with a dark halo.
      const a00 = S[i00 + 3], a10 = S[i10 + 3], a01 = S[i01 + 3], a11 = S[i11 + 3];
      const pa00 = w00 * a00, pa10 = w10 * a10, pa01 = w01 * a01, pa11 = w11 * a11;
      const a = pa00 + pa10 + pa01 + pa11;
      const o = (py * canvasW + px) * 4;
      if (a > 0) {
        D[o] = (S[i00] * pa00 + S[i10] * pa10 + S[i01] * pa01 + S[i11] * pa11) / a;
        D[o + 1] = (S[i00 + 1] * pa00 + S[i10 + 1] * pa10 + S[i01 + 1] * pa01 + S[i11 + 1] * pa11) / a;
        D[o + 2] = (S[i00 + 2] * pa00 + S[i10 + 2] * pa10 + S[i01 + 2] * pa01 + S[i11 + 2] * pa11) / a;
        D[o + 3] = a;
      }
    }
  }
  ctx.putImageData(outImage, 0, 0);

  // Divided back out of the reported geometry: the bitmap has ss x the pixels, but it is
  // still placed at the same size in artboard units as before.
  return {
    url: canvas.toDataURL("image/png"),
    offsetX: offsetX / ss,
    offsetY: offsetY / ss,
    width: canvasW / ss,
    height: canvasH / ss,
  };
}

function renderBentImage(layer, flip) {
  const aspect = layer.naturalWidth && layer.naturalHeight ? layer.naturalHeight / layer.naturalWidth : 1;
  const w = layer.size;
  const h = layer.size * aspect;
  let source = layer.imageEl;
  if (layer.flipHorizontal) {
    const flipCanvas = document.createElement("canvas");
    flipCanvas.width = layer.naturalWidth;
    flipCanvas.height = layer.naturalHeight;
    const fctx = flipCanvas.getContext("2d");
    fctx.translate(layer.naturalWidth, 0);
    fctx.scale(-1, 1);
    fctx.drawImage(layer.imageEl, 0, 0);
    source = flipCanvas;
  }
  return renderBentFromSource(source, layer.naturalWidth, layer.naturalHeight, w, h, layer.bend, layer.radius, flip);
}

// --- Shape bend ---
// Shapes have no uploaded image to warp, so bending one means drawing it flat onto a
// small offscreen canvas first (exactly the same fill/stroke a flat <svg> shape would
// get, just rasterized) and then running that canvas through the same warp core motifs
// use — same cache-by-key pattern as getBentImage, reusing the same bendCache property
// name (a layer is never both types at once, so there's no collision).
// Vertices of a regular n-gon inscribed in the w x h box, first vertex pointing straight
// up — same "points up / faces outward by default" convention as the triangle and the
// half-circle's dome. Stretched by w/h independently rather than forced circular, so
// Width/Height behave the same here as for every other shape kind. Single source of
// truth for all three renderers below (SVG element, canvas bend path, rough outline).
const POLYGON_SIDES = { pentagon: 5, hexagon: 6, octagon: 8 };

function polygonPoints(sides, w, h) {
  const pts = [];
  for (let i = 0; i < sides; i++) {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / sides; // -90deg start = apex up
    pts.push([(w / 2) * Math.cos(a), (h / 2) * Math.sin(a)]);
  }
  return pts;
}

function traceShapePath(ctx, shapeKind, w, h) {
  ctx.beginPath();
  if (shapeKind === "circle") {
    ctx.ellipse(0, 0, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else if (shapeKind === "square") {
    ctx.rect(-w / 2, -h / 2, w, h);
  } else if (shapeKind === "halfCircle") {
    ctx.ellipse(0, h / 2, w / 2, h, 0, Math.PI, Math.PI * 2);
    ctx.closePath();
  } else if (POLYGON_SIDES[shapeKind]) {
    const pts = polygonPoints(POLYGON_SIDES[shapeKind], w, h);
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
  } else {
    ctx.moveTo(0, -h / 2);
    ctx.lineTo(-w / 2, h / 2);
    ctx.lineTo(w / 2, h / 2);
    ctx.closePath();
  }
}

function renderFlatShapeCanvas(layer) {
  const w = layer.size;
  const h = layer.sizeY != null ? layer.sizeY : layer.size;
  const pad = layer.strokeWidth || 0; // half the stroke can extend past the path on each side
  const canvasW = Math.max(1, Math.ceil(w + pad));
  const canvasH = Math.max(1, Math.ceil(h + pad));
  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  ctx.translate(canvasW / 2, canvasH / 2);
  traceShapePath(ctx, layer.shapeKind, w, h);
  ctx.fillStyle = layer.fillColor;
  ctx.globalAlpha = layer.fillOpacity / 100;
  ctx.fill();
  ctx.globalAlpha = 1;
  if (layer.strokeWidth > 0) {
    ctx.lineWidth = layer.strokeWidth;
    ctx.strokeStyle = layer.strokeColor;
    ctx.stroke();
  }
  return { canvas, width: canvasW, height: canvasH };
}

function bentShapeKey(layer) {
  return [
    layer.shapeKind, layer.size, layer.sizeY, layer.fillColor, layer.fillOpacity,
    layer.strokeWidth, layer.strokeColor, layer.bend, layer.radius,
  ].join("|");
}

function bentShapeCached(layer) {
  return !!layer.bendCache && layer.bendCache.key === bentShapeKey(layer);
}

function getBentShapeImage(layer) {
  const key = bentShapeKey(layer);
  if (layer.bendCache && layer.bendCache.key === key) return layer.bendCache;
  const flat = renderFlatShapeCanvas(layer);
  const result = renderBentFromSource(flat.canvas, flat.width, flat.height, flat.width, flat.height, layer.bend, layer.radius, false);
  layer.bendCache = { key, ...result };
  return layer.bendCache;
}

// --- Art brush ---
// One brush IMAGE stretched (or tiled) along a stroke and bent with it, like Illustrator's Art
// Brush. ONE global setting per mode, `state.brush` / `smState.brush` = { id, fit, tint, customDataUrl,
// customName } (id "none" = Roughness mode, markup unchanged; any other id REPLACES Roughness for the
// whole image; an old per-layer `artBrush` field is ignored). `curBrush` is the brush of the mode being
// drawn (set by render, renderStraight, smRenderInto). Applies to ring layers (full and cut/gapped),
// radial lines, free straight lines, and the same layers in the Straight preview (a ring becomes a
// horizontal band). Brush length = path direction, brush height = stroke width; the brush's top
// edge is on the left of the direction of travel (outside, for a ring drawn clockwise).
//
// Rings and arcs are warped into ONE bitmap per ring (per arc piece) by an inverse-mapped polar
// warp that visits only the band's own pixels (renderBrushRingRaster). Lines and bands need no
// warp: an <image> with preserveAspectRatio="none" (stretch) or a pre-tiled bitmap (tile).
// Everything derived lives in module-level Maps keyed by CONTENT (never on the layer, so Blend
// steps and Repeat copies, which are shallow copies, share entries and nothing leaks into
// history, save or the layer signature). While `drafting`, only bitmaps already in the cache are
// used; otherwise the layer is drawn as the plain vector stroke (roughness never applies to a
// brushed layer). Resolution: 1 pixel per artboard unit, i.e. 1:1 at a 4096 export, capped at
// 4096 px on a side (scaled down only beyond that).
const BRUSH_SRC_W = 2048;
const BRUSH_SRC_H = 64;
const BRUSH_MAX_PX = 4096;
// Pixel budget of one ring bitmap. Encoding the PNG costs about 20 ns per pixel whatever is in it,
// so the live view uses a 2.5 M budget (a 1900-radius ring is drawn at about 0.4 px per unit, still more
// than the screen shows); exports switch brushHiRes on and re-render, which gives 1 pixel per unit
// (up to 4096 x 4096) like the 4096 export itself.
const BRUSH_AREA_PREVIEW = 2.5e6;
const BRUSH_AREA_EXPORT = 16.8e6;
let brushHiRes = false;
const BUILTIN_BRUSHES = [
  { id: "ink", label: "Ink" },
  { id: "dry", label: "Dry brush" },
  { id: "chalk", label: "Chalk" },
  { id: "double", label: "Double" },
  { id: "ribbon", label: "Ribbon" },
];
const BRUSH_IDS = new Set(BUILTIN_BRUSHES.map((b) => b.id));
const BRUSHABLE_TYPES = new Set(["ring", "line", "straight", "guide"]);

// Small LRU keyed by content; `chars` is a rough memory weight (data URL length).
function makeLru(maxEntries, maxChars) {
  const map = new Map();
  let chars = 0;
  return {
    map,
    get(key) {
      const v = map.get(key);
      if (v !== undefined) {
        map.delete(key);
        map.set(key, v);
      }
      return v;
    },
    set(key, value, weight = 0) {
      const old = map.get(key);
      if (old !== undefined) chars -= old.__w || 0;
      value.__w = weight;
      map.delete(key);
      map.set(key, value);
      chars += weight;
      while (map.size > maxEntries || chars > maxChars) {
        const first = map.keys().next().value;
        if (first === key) break;
        chars -= map.get(first).__w || 0;
        map.delete(first);
      }
    },
    clear() {
      map.clear();
      chars = 0;
    },
    get size() {
      return map.size;
    },
    get chars() {
      return chars;
    },
  };
}

const brushRasterCache = makeLru(512, 80e6); // ring/arc bitmaps and tiled strips: { url, x, y, w, h }
const brushTintCache = makeLru(48, 1e12); // tinted brush canvases: { canvas, url }
const brushDataCache = makeLru(32, 1e12); // premultiplied float source at a working size
const customBrushes = new Map(); // customDataUrl -> { id, state, canvas, w, h, hasAlpha }
const customBrushIds = new Map();
let builtinBrushCanvases = null;

function customIdOf(dataUrl) {
  let id = customBrushIds.get(dataUrl);
  if (!id) {
    id = "c" + (customBrushIds.size + 1);
    customBrushIds.set(dataUrl, id);
  }
  return id;
}

// The art-brush UI and drawing are dormant (only Roughness is offered); set true to bring them back.
const BRUSH_UI = false;
let curBrush = null; // the global brush of the mode being drawn right now

function brushOn(ab) {
  return BRUSH_UI && !!ab && !!ab.id && ab.id !== "none" && (BRUSH_IDS.has(ab.id) || ab.id === "custom");
}

function brushActive(layer) {
  return brushOn(curBrush) && BRUSHABLE_TYPES.has(layer.type);
}

// A brush read from a project file or history: unknown ids fall back to "none".
function sanitizeBrush(b) {
  const d = brushDefault();
  if (!BRUSH_UI || !b || typeof b !== "object") return d;
  const out = { ...d, ...b };
  if (!(BRUSH_IDS.has(out.id) || out.id === "custom")) out.id = "none";
  if (out.id === "custom" && !out.customDataUrl) out.id = "none";
  out.fit = out.fit === "tile" ? "tile" : "stretch";
  out.tint = out.tint !== false;
  return out;
}

function brushDefault() {
  return { id: "none", fit: "stretch", tint: true, customDataUrl: null, customName: null };
}

// --- Procedural built-ins (white alpha masks, deterministic) ---
function brushRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 1D smooth value noise with feature size `period` px: returns a function of x in [0, 1).
function brushNoise1(rng, length, period) {
  const n = Math.ceil(length / period) + 2;
  const v = Array.from({ length: n }, () => rng());
  return (x) => {
    const f = x / period;
    const i = Math.floor(f);
    const t = f - i;
    const s = t * t * (3 - 2 * t);
    return v[i] * (1 - s) + v[i + 1] * s;
  };
}

function brushSmooth(e0, e1, x) {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

function makeBuiltinBrushes() {
  const W = BRUSH_SRC_W, H = BRUSH_SRC_H;
  const out = {};
  const blank = () => {
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    return c;
  };

  // Ink: a solid stroke thinning towards both ends, slightly wobbly edges.
  {
    const c = blank(), ctx = c.getContext("2d");
    const rng = brushRng(11);
    const wob = brushNoise1(rng, W, 90);
    const top = [], bot = [];
    for (let x = 0; x <= W; x += 4) {
      const u = x / W;
      const t = Math.min(1, Math.min(u, 1 - u) / 0.2);
      const env = 0.14 + 0.86 * (1 - (1 - t) * (1 - t));
      const h = H * 0.94 * env * (0.93 + 0.14 * wob(x));
      top.push([x, H / 2 - h / 2]);
      bot.push([x, H / 2 + h / 2]);
    }
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    top.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    for (let i = bot.length - 1; i >= 0; i--) ctx.lineTo(bot[i][0], bot[i][1]);
    ctx.closePath();
    ctx.fill();
    out.ink = c;
  }

  // Dry brush: horizontal bristle streaks that break up, more towards the edges and the ends.
  {
    const c = blank(), ctx = c.getContext("2d");
    const img = ctx.createImageData(W, H);
    const D = img.data;
    const rng = brushRng(23);
    const bristles = Math.ceil(H / 2);
    const rows = Array.from({ length: bristles }, () => {
      const lo = brushNoise1(rng, W, 140);
      const hi = brushNoise1(rng, W, 28);
      return (x) => 0.65 * lo(x) + 0.35 * hi(x);
    });
    for (let y = 0; y < H; y++) {
      const row = rows[y >> 1];
      const e = Math.abs((2 * (y + 0.5)) / H - 1);
      const thrRow = 0.12 + 0.62 * Math.pow(e, 2.4);
      for (let x = 0; x < W; x++) {
        const u = x / W;
        const endBreak = 0.75 * Math.pow(Math.max(0, 1 - Math.min(u, 1 - u) / 0.12), 2);
        const a = brushSmooth(thrRow + endBreak, thrRow + endBreak + 0.1, row(x)) * (e > 0.96 ? 0.5 : 1);
        const o = (y * W + x) * 4;
        D[o] = D[o + 1] = D[o + 2] = 255;
        D[o + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    out.dry = c;
  }

  // Chalk / charcoal: a soft band with eroded edges and per-pixel grain.
  {
    const c = blank(), ctx = c.getContext("2d");
    const img = ctx.createImageData(W, H);
    const D = img.data;
    const rng = brushRng(37);
    const edgeN = brushNoise1(rng, W, 60);
    const blobN = Array.from({ length: Math.ceil(H / 6) + 2 }, () => brushNoise1(rng, W, 14));
    for (let y = 0; y < H; y++) {
      const v = Math.abs((2 * (y + 0.5)) / H - 1);
      const by = y / 6, bi = Math.floor(by), bt = by - bi;
      for (let x = 0; x < W; x++) {
        const edge = 0.78 + 0.2 * edgeN(x);
        const inside = brushSmooth(edge, edge - 0.3, v);
        const blob = blobN[bi](x) * (1 - bt) + blobN[bi + 1](x) * bt;
        const g = 0.62 * rng() + 0.38 * blob;
        const a = inside > 0 ? Math.min(1, Math.max(0, (inside * 1.15 + g * 0.95 - 0.62) * 3.2)) : 0;
        const o = (y * W + x) * 4;
        D[o] = D[o + 1] = D[o + 2] = 255;
        D[o + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    out.chalk = c;
  }

  // Double line: two parallel strokes.
  {
    const c = blank(), ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, H * 0.08, W, H * 0.24);
    ctx.fillRect(0, H * 0.68, W, H * 0.24);
    out.double = c;
  }

  // Ribbon: a band that twists, thin where it turns edge-on, paler on its back side.
  {
    const c = blank(), ctx = c.getContext("2d");
    for (let x = 0; x < W; x += 2) {
      const u = x / W;
      const k = Math.cos(2 * Math.PI * 3 * u);
      const h = H * (0.3 + 0.68 * Math.abs(k));
      ctx.fillStyle = k >= 0 ? "rgba(255,255,255,1)" : "rgba(255,255,255,0.55)";
      ctx.fillRect(x, H / 2 - h / 2, 2.4, h);
    }
    out.ribbon = c;
  }
  return out;
}

function getBuiltinBrushCanvas(id) {
  if (!builtinBrushCanvases) builtinBrushCanvases = makeBuiltinBrushes();
  return builtinBrushCanvases[id];
}

// --- Custom image decode ---
function getCustomBrush(dataUrl) {
  let e = customBrushes.get(dataUrl);
  if (e) return e;
  e = { id: customIdOf(dataUrl), state: "loading", canvas: null, w: 0, h: 0, hasAlpha: false };
  customBrushes.set(dataUrl, e);
  const img = new Image();
  img.onload = () => {
    const k = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let hasAlpha = false;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] < 250) {
        hasAlpha = true;
        break;
      }
    }
    e.canvas = c;
    e.w = w;
    e.h = h;
    e.hasAlpha = hasAlpha;
    e.state = "ready";
    brushTintCache.clear();
    brushDataCache.clear();
    refreshBrushControlsSoon();
    requestRender(false);
    if (currentMode !== "circle") smRender();
  };
  img.onerror = () => {
    e.state = "error";
  };
  img.src = dataUrl;
  return e;
}

// The brush a layer asks for: { key, canvas, w, h, custom, hasAlpha } or null (custom image not decoded yet).
function brushSourceOf(ab) {
  if (ab.id === "custom") {
    if (!ab.customDataUrl) return null;
    const e = getCustomBrush(ab.customDataUrl);
    if (e.state !== "ready") return null;
    return { key: e.id, canvas: e.canvas, w: e.w, h: e.h, custom: true, hasAlpha: e.hasAlpha };
  }
  const c = getBuiltinBrushCanvas(ab.id);
  return c ? { key: ab.id, canvas: c, w: c.width, h: c.height, custom: false, hasAlpha: true } : null;
}

// The brush painted in the stroke colour (tint on) or in its own colours (tint off; built-ins are
// plain light grey masks). Cached; `url` is encoded on demand. cacheOnly: never build.
function brushTinted(src, tint, color, cacheOnly) {
  const key = `${src.key}|${tint ? color : "raw"}`;
  let tb = brushTintCache.get(key);
  if (tb) return tb;
  if (cacheOnly) return null;
  const canvas = document.createElement("canvas");
  canvas.width = src.w;
  canvas.height = src.h;
  const ctx = canvas.getContext("2d", { willReadFrequently: src.custom && tint });
  if (!src.custom) {
    ctx.drawImage(src.canvas, 0, 0);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = tint ? color : "#e0e0e0";
    ctx.fillRect(0, 0, src.w, src.h);
  } else if (!tint) {
    ctx.drawImage(src.canvas, 0, 0);
  } else {
    ctx.drawImage(src.canvas, 0, 0);
    const img = ctx.getImageData(0, 0, src.w, src.h);
    const d = img.data;
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color) || [];
    const r = parseInt(m[1] || "e0", 16), g = parseInt(m[2] || "e0", 16), b = parseInt(m[3] || "e0", 16);
    for (let i = 0; i < d.length; i += 4) {
      // Pictures with transparency tint by their alpha; opaque ones by how dark they are.
      const a = src.hasAlpha ? d[i + 3] : d[i + 3] * (1 - (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255);
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = a;
    }
    ctx.putImageData(img, 0, 0);
  }
  tb = { canvas, w: src.w, h: src.h, url: null };
  brushTintCache.set(key, tb, 0);
  tb.key = key;
  return tb;
}

function brushTintedUrl(tb) {
  if (!tb.url) tb.url = tb.canvas.toDataURL("image/png");
  return tb.url;
}

// Everything a draw call needs, or null when the brush cannot be drawn right now (a draft whose
// bitmaps are not cached, a custom image still decoding): the caller then draws the plain stroke.
function brushPrep(layer) {
  const ab = curBrush;
  const src = brushSourceOf(ab);
  if (!src) return null;
  const tint = ab.tint !== false;
  const color = layer.strokeColor;
  const tb = brushTinted(src, tint, color, drafting);
  if (!tb) return null;
  return { ab, src, tb, fit: ab.fit === "tile" ? "tile" : "stretch", tint, color, sw: layer.strokeWidth };
}

// --- Rasters ---
// A rectangular brush strip (line, band): stretch = the brush itself; tile = the brush repeated
// at its own aspect, the count rounded so whole tiles fit the length. Returns { url, count } or null.
function brushStripUrl(info, len) {
  if (info.fit !== "tile") {
    if (drafting && !info.tb.url) return null;
    return { url: brushTintedUrl(info.tb), count: 1 };
  }
  const tileLen = (info.sw * info.src.w) / info.src.h;
  const count = Math.max(1, Math.round(len / tileLen));
  const key = `strip|${info.tb.key}|${count}|${len.toFixed(2)}|${info.sw}`;
  let r = brushRasterCache.get(key);
  if (r) return { url: r.url, count };
  if (drafting) return null;
  const s = Math.min(1, BRUSH_MAX_PX / Math.max(len, info.sw));
  const wPx = Math.max(1, Math.round(len * s)), hPx = Math.max(1, Math.round(info.sw * s));
  const c = document.createElement("canvas");
  c.width = wPx;
  c.height = hPx;
  const ctx = c.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  for (let i = 0; i < count; i++) ctx.drawImage(info.tb.canvas, (i * wPx) / count, 0, wPx / count + 0.5, hPx);
  const url = c.toDataURL("image/png");
  brushRasterCache.set(key, { url }, url.length);
  return { url, count };
}

// Premultiplied float copy of the tinted brush at a working size close to what the output needs
// (so a 64 px brush squeezed into a 10 unit stroke is filtered, not aliased).
function brushWorkData(info, wantW, wantH) {
  const tw = Math.min(info.src.w, Math.max(16, Math.ceil(wantW / 8) * 8));
  const th = Math.min(info.src.h, Math.max(4, Math.ceil(wantH / 4) * 4));
  const key = `${info.tb.key}|${tw}x${th}`;
  let e = brushDataCache.get(key);
  if (e) return e;
  const c = document.createElement("canvas");
  c.width = tw;
  c.height = th;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(info.tb.canvas, 0, 0, tw, th);
  const d = ctx.getImageData(0, 0, tw, th).data;
  const P = new Float32Array(tw * th * 4);
  for (let i = 0; i < P.length; i += 4) {
    const a = d[i + 3]; // alpha weights the colour; the sum is divided back out after sampling
    P[i] = d[i] * a;
    P[i + 1] = d[i + 1] * a;
    P[i + 2] = d[i + 2] * a;
    P[i + 3] = a;
  }
  e = { P, w: tw, h: th };
  brushDataCache.set(key, e, 0);
  return e;
}

// One ring or arc piece (angles in degrees, 0 = top, clockwise, relative to the ring's centre) as a
// bitmap: { url, x, y, w, h } in artboard units relative to the centre. Inverse mapping: only the
// pixels inside the band are visited; each asks where it sits along the arc (u) and across the
// stroke (v, 0 = outside edge) and samples the brush once, bilinear, premultiplied.
function brushRingKey(info, R, a0, a1) {
  return `ring|${brushHiRes ? "hi" : "lo"}|${info.tb.key}|${info.fit}|${R}|${info.sw}|${a0.toFixed(3)}|${a1.toFixed(3)}`;
}

function brushRingRaster(info, R, a0, a1) {
  const key = brushRingKey(info, R, a0, a1);
  const hit = brushRasterCache.get(key);
  if (hit) return hit;
  if (drafting) return null;
  const sw = info.sw;
  const rin = Math.max(0, R - sw / 2), rout = R + sw / 2;
  const sweep = a1 - a0;
  const full = sweep >= 359.99;
  // Bounding box of the band in units (centre = 0,0).
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const steps = Math.max(2, Math.ceil(Math.min(sweep, 360) / 1));
  for (let i = 0; i <= steps; i++) {
    const th = ((a0 + (sweep * i) / steps) * Math.PI) / 180;
    for (const r of [rin, rout]) {
      const X = r * Math.sin(th), Y = -r * Math.cos(th);
      if (X < minX) minX = X;
      if (X > maxX) maxX = X;
      if (Y < minY) minY = Y;
      if (Y > maxY) maxY = Y;
    }
  }
  minX = Math.floor(minX - 2);
  minY = Math.floor(minY - 2);
  maxX = Math.ceil(maxX + 2);
  maxY = Math.ceil(maxY + 2);
  const area = (brushHiRes ? BRUSH_AREA_EXPORT : BRUSH_AREA_PREVIEW) / ((maxX - minX) * (maxY - minY));
  const s = Math.min(1, BRUSH_MAX_PX / Math.max(maxX - minX, maxY - minY), Math.sqrt(area));
  const W = Math.max(1, Math.ceil((maxX - minX) * s)), H = Math.max(1, Math.ceil((maxY - minY) * s));
  const arcLen = (sweep * Math.PI * R) / 180;
  const tileLen = (sw * info.src.w) / info.src.h;
  const count = info.fit === "tile" ? Math.max(1, Math.round(arcLen / tileLen)) : 1;
  const tile = info.fit === "tile";
  const work = brushWorkData(info, ((tile ? arcLen / count : arcLen) * s) * 1.5, sw * s * 1.5);
  const P = work.P, sW = work.w, sH = work.h;

  const out = new Uint8ClampedArray(W * H * 4);
  const arcPx = arcLen * s;
  const a0r = a0;
  const pxMargin = 1 / s;
  for (let py = 0; py < H; py++) {
    const Y = minY + (py + 0.5) / s;
    const ay = Math.abs(Y);
    if (ay > rout + pxMargin) continue;
    const xo = Math.sqrt(Math.max(0, (rout + pxMargin) * (rout + pxMargin) - Y * Y));
    const xiSq = (rin - pxMargin) * (rin - pxMargin) - Y * Y;
    const xi = xiSq > 0 ? Math.sqrt(xiSq) : 0;
    const spans = xi > 0 ? [[-xo, -xi], [xi, xo]] : [[-xo, xo]];
    for (const [xa, xb] of spans) {
      const p0 = Math.max(0, Math.floor((xa - minX) * s)), p1 = Math.min(W - 1, Math.ceil((xb - minX) * s));
      for (let px = p0; px <= p1; px++) {
        const X = minX + (px + 0.5) / s;
        const r = Math.sqrt(X * X + Y * Y);
        const cov = Math.min(1, Math.max(0, (rout - r) * s + 0.5)) * Math.min(1, Math.max(0, (r - rin) * s + 0.5));
        if (cov <= 0) continue;
        let deg = (Math.atan2(X, -Y) * 180) / Math.PI - a0r;
        deg = ((deg % 360) + 360) % 360;
        let frac = deg / sweep;
        let ucov = 1;
        if (!full) {
          if (frac > 1) {
            // Just outside the piece: keep half a pixel of antialiasing at either end, else skip.
            const over = (deg - sweep) * (Math.PI / 180) * r * s;
            const under = (360 - deg) * (Math.PI / 180) * r * s;
            if (over < 0.5) { frac = 1; ucov = 0.5 - over; }
            else if (under < 0.5) { frac = 0; ucov = 0.5 - under; }
            else continue;
          } else {
            ucov = Math.min(1, frac * arcPx + 0.5) * Math.min(1, (1 - frac) * arcPx + 0.5);
          }
        }
        if (ucov <= 0) continue;
        const v = Math.min(1, Math.max(0, (rout - r) / sw));
        let u;
        if (tile) {
          const f = frac * count;
          u = (f - Math.floor(f)) * sW - 0.5;
        } else u = frac * sW - 0.5;
        const vv = v * sH - 0.5;
        const u0 = Math.floor(u), v0 = Math.floor(vv);
        const fu = u - u0, fv = vv - v0;
        let cu0 = u0, cu1 = u0 + 1;
        if (tile) {
          cu0 = ((cu0 % sW) + sW) % sW;
          cu1 = ((cu1 % sW) + sW) % sW;
        } else {
          cu0 = cu0 < 0 ? 0 : cu0 > sW - 1 ? sW - 1 : cu0;
          cu1 = cu1 < 0 ? 0 : cu1 > sW - 1 ? sW - 1 : cu1;
        }
        const cv0 = v0 < 0 ? 0 : v0 > sH - 1 ? sH - 1 : v0;
        const cv1 = v0 + 1 < 0 ? 0 : v0 + 1 > sH - 1 ? sH - 1 : v0 + 1;
        const i00 = (cv0 * sW + cu0) * 4, i10 = (cv0 * sW + cu1) * 4;
        const i01 = (cv1 * sW + cu0) * 4, i11 = (cv1 * sW + cu1) * 4;
        const w00 = (1 - fu) * (1 - fv), w10 = fu * (1 - fv), w01 = (1 - fu) * fv, w11 = fu * fv;
        const a = P[i00 + 3] * w00 + P[i10 + 3] * w10 + P[i01 + 3] * w01 + P[i11 + 3] * w11;
        if (a <= 0) continue;
        const o = (py * W + px) * 4;
        const k = 1 / a;
        out[o] = (P[i00] * w00 + P[i10] * w10 + P[i01] * w01 + P[i11] * w11) * k;
        out[o + 1] = (P[i00 + 1] * w00 + P[i10 + 1] * w10 + P[i01 + 1] * w01 + P[i11 + 1] * w11) * k;
        out[o + 2] = (P[i00 + 2] * w00 + P[i10 + 2] * w10 + P[i01 + 2] * w01 + P[i11 + 2] * w11) * k;
        out[o + 3] = a * cov * ucov;
      }
    }
  }
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  c.getContext("2d").putImageData(new ImageData(out, W, H), 0, 0);
  const url = c.toDataURL("image/png");
  const r = { url, x: minX, y: minY, w: W / s, h: H / s, px: W * H };
  brushRasterCache.set(key, r, url.length);
  return r;
}

function brushImageEl(url, x, y, w, h, extra) {
  const img = document.createElementNS(SVG_NS, "image");
  img.setAttribute("href", url);
  img.setAttribute("x", x);
  img.setAttribute("y", y);
  img.setAttribute("width", w);
  img.setAttribute("height", h);
  img.setAttribute("preserveAspectRatio", "none");
  if (extra) for (const k in extra) img.setAttribute(k, extra[k]);
  return img;
}

// Ring (full, or the given arc pieces) into `g` as one bitmap per piece. False = not drawable now.
function drawBrushRing(g, layer, arc) {
  if (!(layer.strokeWidth > 0) || !(layer.radius > 0)) return false;
  const info = brushPrep(layer);
  if (!info) return false;
  const full = arc.full;
  const pieces = full ? [[0, 360]] : arc.pieces.filter(([a, b]) => b - a > 0.01);
  const rasters = [];
  for (const [a0, a1] of pieces) {
    const r = brushRingRaster(info, layer.radius, a0, a1);
    if (!r) return false;
    rasters.push(r);
  }
  const spin = layerSpinDeg(layer);
  const turn = document.createElementNS(SVG_NS, "g");
  const base = full ? placementOf(layer).arcStart + (layer.startAngle || 0) : 0;
  const rot = spin + base;
  if (rot) turn.setAttribute("transform", `rotate(${rot} ${CENTER} ${CENTER})`);
  rasters.forEach((r) => turn.appendChild(brushImageEl(r.url, CENTER + r.x, CENTER + r.y, r.w, r.h)));
  g.appendChild(turn);
  return true;
}

// Straight preview: horizontal bands [x0, x1] at height y.
function drawBrushBands(g, layer, spans, y) {
  if (!(layer.strokeWidth > 0)) return false;
  const info = brushPrep(layer);
  if (!info) return false;
  const imgs = [];
  for (const [x0, x1] of spans) {
    const len = x1 - x0;
    if (!(len > 0.01)) continue;
    const strip = brushStripUrl(info, len);
    if (!strip) return false;
    imgs.push(brushImageEl(strip.url, x0, y - info.sw / 2, len, info.sw));
  }
  imgs.forEach((el) => g.appendChild(el));
  return true;
}

// Line layers: one <image> in <defs>, reused by every copy through <use>. The line runs along y.
function drawBrushLineDef(g, layer, defId, len) {
  if (!(layer.strokeWidth > 0) || !(len > 0)) return false;
  const info = brushPrep(layer);
  if (!info) return false;
  const strip = brushStripUrl(info, len);
  if (!strip) return false;
  const defs = document.createElementNS(SVG_NS, "defs");
  defs.appendChild(brushImageEl(strip.url, -len / 2, -info.sw / 2, len, info.sw, { id: defId, transform: "rotate(90)" }));
  g.appendChild(defs);
  return true;
}

// --- Brush panel (one per mode, inside that mode's Roughness panel) ---
const BRUSH_UIS = [];

const BRUSH_MODES = {
  circle: {
    get: () => state.brush,
    set: (b) => (state.brush = b),
    push: () => pushHistory(),
    render: () => render(),
    layers: () => state.layers,
  },
  straight: {
    get: () => smState.brush,
    set: (b) => (smState.brush = b),
    push: () => smPushHistory(),
    render: () => {
      smRender();
      scheduleAnimSizeEstimateUpdate();
    },
    layers: () => smState.layers,
  },
};

// One undo step per change. `patch` is merged into the mode's global brush.
function applyBrushPatch(mode, patch) {
  const m = BRUSH_MODES[mode];
  m.push();
  const was = m.get();
  const next = { ...brushDefault(), ...was, ...patch };
  if (patch.id && patch.id !== was.id && patch.tint === undefined) {
    if (patch.id === "custom" || was.id === "custom" || was.id === "none") next.tint = patch.id !== "custom";
  }
  m.set(sanitizeBrush(next));
  refreshBrushControls();
  m.render();
}

function buildBrushUI(panelId, p, mode) {
  const panel = document.getElementById(panelId);
  if (!panel) return null;
  const opts = ['<option value="none">Rough</option>']
    .concat(BUILTIN_BRUSHES.map((b) => `<option value="${b.id}">${b.label}</option>`))
    .concat(['<option value="custom">Custom PNG…</option>']);
  const grp = document.createElement("div");
  grp.className = "brush-group";
  grp.innerHTML = `<div class="sf-grid">
<div class="sf sf-wide" title="Roughness, or one art brush for the whole image: the brush image is stretched (or tiled) along every ring, arc and line and bent with it, like an Illustrator art brush">
<div class="sf-head"><label for="${p}BrushId">Style</label></div>
<div class="sf-box"><select id="${p}BrushId">${opts.join("")}</select></div>
</div>
<div class="sf sf-wide brush-only" title="Stretch: the whole image over the stroke. Tile: the image repeated at its own shape.">
<div class="sf-head"><label for="${p}BrushFit">Fit</label></div>
<div class="sf-box"><select id="${p}BrushFit"><option value="stretch">Stretch</option><option value="tile">Tile</option></select></div>
</div>
</div>
<div class="sf-toggles brush-only"><label class="sf-toggle" title="Paint the brush in each stroke's own colour"><input type="checkbox" id="${p}BrushTint" /><span>Tint with stroke colour</span></label></div>
<div class="sf-btns brush-only brush-custom-btn"><button type="button" id="${p}BrushLoad" title="Choose a PNG (with transparency) to use as the brush">Choose image…</button></div>
<div class="motif-preview brush-only"><canvas class="brush-thumb" id="${p}BrushThumb" width="240" height="40"></canvas><span class="motif-preview-name" id="${p}BrushName"></span></div>
<p class="hint sf-hint brush-only">The brush replaces Roughness on every ring, arc and line, here and in the Straight preview. Shapes and text are drawn plain. While you drag, strokes show plain.</p>
<input type="file" id="${p}BrushFile" accept="image/png,image/*" hidden />`;
  const h2 = panel.querySelector("h2");
  for (const el of panel.children) if (el !== h2) el.classList.add("rough-only"); // the Roughness hints and Amount
  h2.after(grp);
  const ui = { p, mode, grp, panel, id: grp.querySelector(`#${p}BrushId`), fit: grp.querySelector(`#${p}BrushFit`), tint: grp.querySelector(`#${p}BrushTint`), file: grp.querySelector(`#${p}BrushFile`) };
  BRUSH_UIS.push(ui);

  ui.id.addEventListener("change", () => {
    const v = ui.id.value;
    if (!v) return;
    if (v === "custom" && !BRUSH_MODES[mode].get().customDataUrl) {
      ui.file.value = "";
      ui.file.click();
      refreshBrushControls(); // keep showing the old choice until an image arrives
      return;
    }
    applyBrushPatch(mode, { id: v });
  });
  ui.fit.addEventListener("change", () => applyBrushPatch(mode, { fit: ui.fit.value }));
  ui.tint.addEventListener("change", () => applyBrushPatch(mode, { tint: ui.tint.checked }));
  grp.querySelector(`#${p}BrushLoad`).addEventListener("click", () => {
    ui.file.value = "";
    ui.file.click();
  });
  ui.file.addEventListener("change", () => {
    const f = ui.file.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => applyBrushPatch(mode, { id: "custom", customDataUrl: reader.result, customName: f.name, tint: false });
    reader.readAsDataURL(f);
  });
  return ui;
}

let brushRefreshTimer = null;
function refreshBrushControlsSoon() {
  clearTimeout(brushRefreshTimer);
  brushRefreshTimer = setTimeout(() => refreshBrushControls(), 0);
}

// Puts both Roughness panels in line with their mode's brush (undo, redo, load, any change).
function refreshBrushControls() {
  for (const ui of BRUSH_UIS) {
    const m = BRUSH_MODES[ui.mode];
    const b = m.get() || brushDefault();
    const on = brushOn(b);
    ui.id.value = b.id;
    ui.fit.value = b.fit === "tile" ? "tile" : "stretch";
    ui.tint.checked = b.tint !== false;
    ui.grp.querySelectorAll(".brush-only").forEach((el) => (el.style.display = on ? "" : "none"));
    ui.panel.querySelectorAll(".rough-only").forEach((el) => (el.style.display = on ? "none" : ""));
    ui.grp.querySelector(".brush-custom-btn").style.display = on && b.id === "custom" ? "" : "none";
    const thumb = ui.grp.querySelector(".brush-thumb");
    const ctx = thumb.getContext("2d");
    ctx.clearRect(0, 0, thumb.width, thumb.height);
    ui.grp.querySelector(".motif-preview-name").textContent = b.id === "custom" ? b.customName || "Custom image" : "";
    if (on) {
      const src = brushSourceOf(b);
      if (src) {
        const sample = m.layers().find((l) => BRUSHABLE_TYPES.has(l.type));
        const tb = brushTinted(src, b.tint !== false, (sample && sample.strokeColor) || "#e0e0e0", false);
        ctx.imageSmoothingQuality = "high";
        const h = Math.min(thumb.height, ((thumb.width * src.h) / src.w) * 4);
        ctx.drawImage(tb.canvas, 0, (thumb.height - h) / 2, thumb.width, h);
      }
    }
  }
}

if (BRUSH_UI) {
  buildBrushUI("roughnessPanel", "ring", "circle");
  buildBrushUI("smRoughnessPanel", "sm", "straight");
} // first refresh: applyDefaultProject

// --- Rendering ---
// Shared per-type drawers: each takes a target <g> and a precomputed items list
// ({x, y, rotation}), so both the circular view (distributeAngles) and the straight
// view (distributeStraight) can reuse the exact same element-building code.

// Point on a layer's circle (relative to CENTER) for an angle in the app's convention
// (0 = top, clockwise).
function arcPoint(radius, angleDeg) {
  const a = ((angleDeg - 90) * Math.PI) / 180;
  return [CENTER + radius * Math.cos(a), CENTER + radius * Math.sin(a)];
}

// Rough passes for several open polylines drawn as ONE def, so a gapped ring is still a
// single <use>-able block. Each piece keeps its own cache slot keyed by its own angles,
// which means dragging the origin or spinning the layer (both just transforms) never
// invalidates the roughened geometry.
function getRoughPiecePasses(layer, slot, keyBase, pieces, samplePiece, roughness) {
  const per = pieces.map((piece, i) =>
    getRoughOutlinePasses(layer, `${slot}${i}`, `${keyBase}|${piece[0].toFixed(3)},${piece[1].toFixed(3)}`, () => samplePiece(piece), false, roughness)
  );
  return per[0].map((pass, pi) => ({
    ...pass,
    core: per.map((p) => p[pi].core).join(" "),
    ticks: per.map((p) => p[pi].ticks).join(" "),
  }));
}

// Ring fill: a clean (never rough) disc under the outline. A full-sweep ring fills the whole disc, gaps or
// not; a cut ring (arc sweep < 360) fills the pie slice of its arc (centre to the two ends of the visible
// span, inner gaps not carved out). Marked .ring-fill so picking and the marquee ignore it.
function ringFillElements(layer, pieces) {
  const mk = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    el.setAttribute("class", "ring-fill");
    return el;
  };
  const p = placementOf(layer);
  const base = { fill: layer.fillColor || "#e0e0e0", stroke: "none" };
  if (!pieces || p.arcSweep >= 360) return [mk("circle", { cx: CENTER, cy: CENTER, r: layer.radius, ...base })];
  const a0 = pieces[0][0];
  const a1 = pieces[pieces.length - 1][1];
  const [x0, y0] = arcPoint(layer.radius, a0);
  const [x1, y1] = arcPoint(layer.radius, a1);
  return [mk("path", { d: `M ${CENTER} ${CENTER} L ${x0} ${y0} A ${layer.radius} ${layer.radius} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1} Z`, ...base })];
}

function drawRing(g, layer, roughness) {
  const arc = visibleArc(layer);
  if (layer.fillOn && arc.full) for (const el of ringFillElements(layer, null)) g.appendChild(el);
  if (brushActive(layer)) {
    if (drawBrushRing(g, layer, arc)) return;
    roughness = 0; // plain stroke stands in for the brush (draft, or the custom image is still decoding)
  }
  if (!arc.full) {
    drawRingArcs(g, layer, arc.pieces, roughness);
    return;
  }
  if (roughness > 0) {
    const passes = getRoughOutlinePasses(
      layer, "ring", String(layer.radius),
      () => sampleArcPoints(CENTER, CENTER, layer.radius, layer.radius, 0, Math.PI * 2, ROUGH_SAMPLE_SPACING),
      true, roughness
    );
    const defId = `rough-ring-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, defId, passes, layer.strokeColor);
    g.appendChild(defs);
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${defId}`);
    g.appendChild(use);
    return;
  }
  const circle = document.createElementNS(SVG_NS, "circle");
  circle.setAttribute("cx", CENTER);
  circle.setAttribute("cy", CENTER);
  circle.setAttribute("r", layer.radius);
  circle.setAttribute("fill", "none");
  circle.setAttribute("stroke", layer.strokeColor);
  circle.setAttribute("stroke-width", layer.strokeWidth);
  g.appendChild(circle);
}

// A cut and/or gapped ring. The animation spin is applied as a rotation of the whole
// piece group (not baked into the angles) so the roughened points stay cached and the
// jitter doesn't shimmer while it turns.
function drawRingArcs(g, layer, pieces, roughness) {
  const spin = layerSpinDeg(layer);
  const turn = document.createElementNS(SVG_NS, "g");
  if (spin) turn.setAttribute("transform", `rotate(${spin} ${CENTER} ${CENTER})`);
  g.appendChild(turn);
  if (layer.fillOn) for (const el of ringFillElements(layer, pieces)) turn.appendChild(el);
  if (roughness > 0) {
    const passes = getRoughPiecePasses(
      layer, "ringArc", String(layer.radius), pieces,
      ([a0, a1]) => sampleArcPoints(CENTER, CENTER, layer.radius, layer.radius, ((a0 - 90) * Math.PI) / 180, ((a1 - 90) * Math.PI) / 180, ROUGH_SAMPLE_SPACING),
      roughness
    );
    const defId = `rough-ring-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, defId, passes, layer.strokeColor);
    turn.appendChild(defs);
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${defId}`);
    turn.appendChild(use);
    return;
  }
  const path = document.createElementNS(SVG_NS, "path");
  // An SVG arc whose end meets its start draws nothing, so a ~360° piece (one gap of
  // size 0) is split in two.
  const drawn = pieces.flatMap(([a0, a1]) => (a1 - a0 >= 359.99 ? [[a0, a0 + 180], [a0 + 180, a1]] : [[a0, a1]]));
  const d = drawn.map(([a0, a1]) => {
    const [x0, y0] = arcPoint(layer.radius, a0);
    const [x1, y1] = arcPoint(layer.radius, a1);
    return `M ${x0} ${y0} A ${layer.radius} ${layer.radius} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1} ${y1}`;
  });
  path.setAttribute("d", d.join(" "));
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", layer.strokeColor);
  path.setAttribute("stroke-width", layer.strokeWidth);
  turn.appendChild(path);
}

function drawMotifFlat(g, layer, items) {
  if (!layer.imageDataUrl) return;
  const aspect = layer.naturalWidth && layer.naturalHeight ? layer.naturalHeight / layer.naturalWidth : 1;
  // A text block is as wide as its text at the letter size; an asset is `size` wide.
  const block = layer.type === "text" ? textBlockSize(layer) : null;
  const w = block ? block.w : layer.size;
  const h = block ? block.h : layer.size * aspect;

  // Every copy shares the exact same image bytes — defining the <image> once in <defs>
  // and referencing it per-copy via <use> keeps that (often large) base64 payload out
  // of the serialized SVG N times over. Skipping this made a many-copy motif's exported
  // SVG string balloon into the megabytes, which is what made rasterizing each frame of
  // an APNG export take several seconds — the browser has to re-decode all of it on
  // every single frame.
  const defId = `motif-src-${layer.id}`;
  const defs = document.createElementNS(SVG_NS, "defs");
  const img = document.createElementNS(SVG_NS, "image");
  img.setAttribute("id", defId);
  img.setAttribute("href", layer.imageDataUrl);
  img.setAttribute("x", -w / 2);
  img.setAttribute("y", -h / 2);
  img.setAttribute("width", w);
  img.setAttribute("height", h);
  defs.appendChild(img);
  g.appendChild(defs);

  for (const item of items) {
    const itemG = document.createElementNS(SVG_NS, "g");
    // Alternate flip: index 0 normal, 1 flipped, 2 normal, ... — XOR'd with the base
    // Flip toggle so the two settings compose instead of fighting each other. Flip
    // horizontal is independent of both — it applies uniformly to every copy — so it
    // just composes into the same scale() rather than affecting this alternation.
    const isFlippedV = layer.alternateFlip ? (item.index % 2 === 1) !== !!layer.flip : layer.flip;
    const scaleX = layer.flipHorizontal ? -1 : 1;
    const scaleY = isFlippedV ? -1 : 1;
    const scalePart = scaleX !== 1 || scaleY !== 1 ? ` scale(${scaleX},${scaleY})` : "";
    itemG.setAttribute("transform", `translate(${item.x} ${item.y}) rotate(${item.rotation})${scalePart}`);
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${defId}`);
    itemG.appendChild(use);
    g.appendChild(itemG);
  }
}

// Deterministic per-call PRNG (mulberry32) — used so a rough outline's texture is stable
// across re-renders/animation frames (seeded from the layer's own id, not Math.random()),
// instead of re-jittering into a shimmering mess 60 times a second.
function mulberry32(seed) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Evenly-spaced points from (ax,ay) to (bx,by) inclusive of both ends, ~spacing apart —
// the straight-edge building block every outline sampler below is made of.
function sampleSegmentPoints(ax, ay, bx, by, spacing) {
  const len = Math.hypot(bx - ax, by - ay);
  const n = Math.max(1, Math.round(len / spacing));
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    pts.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
  }
  return pts;
}

// Evenly-spaced points along an elliptical arc from startAngle to endAngle (radians) —
// a full circle is just this called with a 0..2π sweep.
function sampleArcPoints(cx, cy, rx, ry, startAngle, endAngle, spacing) {
  const avgR = Math.max(1, (rx + ry) / 2);
  const arcLen = Math.abs(endAngle - startAngle) * avgR;
  const n = Math.max(8, Math.round(arcLen / spacing));
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = startAngle + (endAngle - startAngle) * (i / n);
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

// Local-coordinate outline points for a Shape layer's own kind, tracing exactly the
// same geometry its crisp path (drawShape) or traceShapePath uses, just densely sampled
// into a point chain instead of an SVG arc/polygon command — closed loop in every case.
function shapeOutlinePoints(shapeKind, w, h, spacing) {
  if (shapeKind === "circle") {
    return sampleArcPoints(0, 0, w / 2, h / 2, 0, Math.PI * 2, spacing);
  }
  if (shapeKind === "square") {
    const hw = w / 2, hh = h / 2;
    return [
      ...sampleSegmentPoints(-hw, -hh, hw, -hh, spacing),
      ...sampleSegmentPoints(hw, -hh, hw, hh, spacing),
      ...sampleSegmentPoints(hw, hh, -hw, hh, spacing),
      ...sampleSegmentPoints(-hw, hh, -hw, -hh, spacing),
    ];
  }
  if (shapeKind === "halfCircle") {
    // Matches traceShapePath's ellipse arc (PI to 2*PI, radii w/2 & h, center (0, h/2) —
    // the dome) plus a straight closing edge back along the flat base.
    return [
      ...sampleArcPoints(0, h / 2, w / 2, h, Math.PI, Math.PI * 2, spacing),
      ...sampleSegmentPoints(w / 2, h / 2, -w / 2, h / 2, spacing),
    ];
  }
  if (POLYGON_SIDES[shapeKind]) {
    const pts = polygonPoints(POLYGON_SIDES[shapeKind], w, h);
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[(i + 1) % pts.length]; // wraps the last edge back to the first
      out.push(...sampleSegmentPoints(ax, ay, bx, by, spacing));
    }
    return out;
  }
  // triangle — apex first, same winding as drawShape's <polygon points>.
  return [
    ...sampleSegmentPoints(0, -h / 2, -w / 2, h / 2, spacing),
    ...sampleSegmentPoints(-w / 2, h / 2, w / 2, h / 2, spacing),
    ...sampleSegmentPoints(w / 2, h / 2, 0, -h / 2, spacing),
  ];
}

// Walks any point chain (a straight line's two endpoints already subdivided, a circle,
// a polygon's edges — anything the samplers above produce) and roughens it: short,
// evenly-spaced steps each independently jittered perpendicular to their own local
// direction and randomly skipped (gap) to tear it into pieces with real gaps, instead of
// a smooth continuous stroke. `ticks` is a second, separate path of short strokes jutting
// off at random points, mimicking stray bristle hairs — jitter alone reads as wavy, not
// brush-like, without them. `closed` wraps the last point back to the first (rings and
// every Shape kind; a Line is the one open case). Geometry-agnostic on purpose, so one
// implementation covers a ring's circle, a line's straight run, and every shape outline.
function roughenPoints(points, closed, seed, opts) {
  const rng = mulberry32(seed);
  const pts = closed ? [...points, points[0]] : points;
  const core = [];
  const ticks = [];
  let drawing = false;
  for (let i = 0; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[i + 1];
    const dx = bx - ax, dy = by - ay;
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-6) continue;
    const nx = -dy / segLen, ny = dx / segLen; // unit normal
    if (rng() > opts.gap) {
      const j = (rng() - 0.5) * opts.jitter;
      const px = bx + nx * j, py = by + ny * j;
      if (!drawing) {
        core.push(`M ${ax.toFixed(1)} ${ay.toFixed(1)}`);
        drawing = true;
      }
      core.push(`L ${px.toFixed(1)} ${py.toFixed(1)}`);
      if (rng() < opts.tickChance) {
        const dir = rng() < 0.5 ? 1 : -1;
        const tx = px + nx * dir * opts.tickLen + (dx / segLen) * (rng() - 0.5) * opts.tickLen;
        const ty = py + ny * dir * opts.tickLen + (dy / segLen) * (rng() - 0.5) * opts.tickLen;
        ticks.push(`M ${px.toFixed(1)} ${py.toFixed(1)} L ${tx.toFixed(1)} ${ty.toFixed(1)}`);
      }
    } else {
      drawing = false;
    }
  }
  return { core: core.join(" "), ticks: ticks.join(" ") };
}

// Two overlapping passes (a fuller core stroke + a lighter, sparser "graze" pass at half
// width/opacity) read as an uneven, textured brush mark rather than one uniform scratchy
// line — real dry-brush strokes aren't a single consistent density along their length.
//
// Cached on the layer itself (layer.roughCache), same idea as getBentImage's cache: the
// walk is a deterministic function of dimensionKey/strokeWidth/strokeColor, so redoing
// it on every render — up to 60×/second while anything animates, even layers that never
// change — would just repeat the identical result. `samplePoints` is a thunk so a cache
// hit skips even building the point chain, not just the roughening.
// roughness is 0-100 (see the "Roughness" slider) — everything that defines HOW rough
// (jitter distance, gap chance, tick chance/length, the graze pass's opacity) scales
// linearly with it, so 0 is perfectly smooth and 100 is the fully torn look this was
// tuned at; spacing (sampling density) stays fixed since that's resolution, not intensity.
// cacheSlot keeps this layer's different rough uses from clobbering each other — a Ring
// layer gets roughened BOTH by drawRing (the main editor's circle) and, separately, by
// the unrolled Straight Preview's own flattened-to-a-line representation, both within
// the same render() call. Sharing one cache slot between them would mean whichever ran
// second always overwrote the first's cached path with its own differently-shaped one.
// Tuned in an isolated prototype at roughly 1 SVG unit per screen pixel — but the real
// canvases render thousands of units into a few hundred px (the Ring editor's 4096 units
// lands in ~866px, ~4.7 units/pixel). At the ORIGINAL jitter/spacing, both the sampling
// (ROUGH_SAMPLE_SPACING, in each samplePoints call below) and the jitter amplitude here
// were sub-pixel: the browser paid full cost to rasterize thousands of segments that all
// landed inside the same 1-2 screen pixels, which reads as noisy mush instead of a crisp
// torn edge — heavy AND messy for the same underlying reason. Scaling both by the same
// factor restores the look validated at prototype scale while cutting point count (and
// render cost) by the same factor.
//
// This is per-artboard, not one global number, because the three artboards show their
// coordinate spaces at very different magnifications: the Ring editor fits 4096 units into
// ~910px (4.5 units/px), while the Straight editor fits 1000 units into 640px (1.56) and is
// therefore ~3x more magnified. A brush tick is authored in SCREEN terms — a couple of
// pixels of bristle — so a single constant made the identical jitter and sampling spacing
// come out 3x longer and 3x coarser in Straight mode. That is the "very long dots" look:
// not a different texture, the same texture blown up.
const ROUGH_SCALE = 4.5; // Ring editor: 4096 units shown at ~910px. The tuned reference.
const ROUGH_SCALE_TILE = 1.5625; // Straight editor: SM_HEIGHT (1000) units shown at 640px.
const ROUGH_SAMPLE_SPACING = 2.75 * ROUGH_SCALE;
// Sampling density has to track the same factor as the jitter. Left fixed, Straight mode
// walked the outline in strides ~3x longer than the Ring editor, so each roughened segment
// covered ~24 screen px instead of ~2.6 — long straight dashes rather than a torn edge.
const roughSampleSpacing = (roughScale) => 2.75 * roughScale;

function getRoughOutlinePasses(layer, cacheSlot, dimensionKey, samplePoints, closed, roughness, roughScale = ROUGH_SCALE) {
  const key = [dimensionKey, layer.strokeWidth, layer.strokeColor, roughness, roughScale].join("|");
  if (!layer.roughCache) layer.roughCache = {};
  const cached = layer.roughCache[cacheSlot];
  if (cached && cached.key === key) return cached.passes;
  // Squaring (not a straight roughness/100 fraction) keeps the low-to-mid slider range
  // restrained — at the midpoint this lands close to what a linear mapping gave at ~20,
  // while 100 still reaches full strength (1^2 = 1). A straight linear fraction made the
  // default (50) look "very strong" well before the slider's actual midpoint.
  const f = Math.pow(roughness / 100, 2);
  const points = samplePoints();
  // tickLen is tied to jitter (not strokeWidth) — the earlier version scaled tick length
  // off strokeWidth * ROUGH_SCALE, which for a normal 10-unit stroke made ticks 4x LONGER
  // than the jitter itself: exactly what read as "hair" sticking out rather than bristle
  // texture. Must be computed before roughenPoints runs, since it reads opts.tickLen.
  const passes = [
    { seed: layer.id * 2 + 1, jitter: 2.5 * f * roughScale, gap: 0.16 * f, width: layer.strokeWidth, opacity: 1, tickChance: 0.15 * f },
    { seed: layer.id * 2 + 2, jitter: 3.5 * f * roughScale, gap: 0.4 * f, width: Math.max(1, layer.strokeWidth * 0.5), opacity: 0.4 * f, tickChance: 0.15 * f },
  ].map((p) => {
    const withTickLen = { ...p, tickLen: p.jitter * 1.5 };
    return { ...withTickLen, ...roughenPoints(points, closed, withTickLen.seed, withTickLen) };
  });
  layer.roughCache[cacheSlot] = { key, passes };
  return passes;
}

// Renders cached rough-outline passes into a <defs><g id> block, ready to be placed via
// <use> — once per layer, regardless of how many distributed copies (items) reuse it.
function appendRoughOutlineDef(defs, defId, passes, strokeColor) {
  const group = document.createElementNS(SVG_NS, "g");
  group.setAttribute("id", defId);
  for (const p of passes) {
    const corePath = document.createElementNS(SVG_NS, "path");
    corePath.setAttribute("d", p.core);
    corePath.setAttribute("stroke", strokeColor);
    corePath.setAttribute("stroke-width", p.width);
    corePath.setAttribute("stroke-linecap", "round");
    corePath.setAttribute("fill", "none");
    corePath.setAttribute("opacity", p.opacity);
    group.appendChild(corePath);
    const tickPath = document.createElementNS(SVG_NS, "path");
    tickPath.setAttribute("d", p.ticks);
    tickPath.setAttribute("stroke", strokeColor);
    tickPath.setAttribute("stroke-width", Math.max(1, p.width * 0.5));
    tickPath.setAttribute("stroke-linecap", "round");
    tickPath.setAttribute("fill", "none");
    tickPath.setAttribute("opacity", p.opacity * 0.8);
    group.appendChild(tickPath);
  }
  defs.appendChild(group);
}

// `roughScale` is the artboard's units-per-screen-pixel — drawLine/drawShape are shared by
// the Ring editor and the Straight editor, which differ by ~3x, so the caller has to say
// which one it is drawing into (see ROUGH_SCALE).
function drawLine(g, layer, items, roughness, roughScale = ROUGH_SCALE) {
  let roughDefId = null;
  let brushDefId = null;
  if (brushActive(layer)) {
    const id = `brush-line-${layer.id}`;
    if (drawBrushLineDef(g, layer, id, layer.length)) brushDefId = id;
    roughness = 0;
  }
  if (roughness > 0) {
    const passes = getRoughOutlinePasses(
      layer, "line", String(layer.length),
      () => sampleSegmentPoints(0, -layer.length / 2, 0, layer.length / 2, roughSampleSpacing(roughScale)),
      false, roughness, roughScale
    );
    roughDefId = `rough-line-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, roughDefId, passes, layer.strokeColor);
    g.appendChild(defs);
  }
  for (const item of items) {
    const itemG = document.createElementNS(SVG_NS, "g");
    itemG.setAttribute("transform", `translate(${item.x} ${item.y}) rotate(${item.rotation})`);
    if (roughDefId || brushDefId) {
      const use = document.createElementNS(SVG_NS, "use");
      use.setAttribute("href", `#${brushDefId || roughDefId}`);
      itemG.appendChild(use);
    } else {
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", 0);
      line.setAttribute("y1", -layer.length / 2);
      line.setAttribute("x2", 0);
      line.setAttribute("y2", layer.length / 2);
      line.setAttribute("stroke", layer.strokeColor);
      line.setAttribute("stroke-width", layer.strokeWidth);
      line.setAttribute("stroke-linecap", "round");
      itemG.appendChild(line);
    }
    g.appendChild(itemG);
  }
}

// Where the copies of a straight line point, in degrees (0 = up, clockwise), spin included.
// A line through the origin looks the same turned half a lap, so with offset 0 the copies
// share 180 degrees; otherwise (a ray, or any line off to one side) they share the full 360.
function straightLineAngles(layer) {
  const n = Math.max(1, Math.floor(layer.count || 1));
  const span = layer.offset ? 360 : 180;
  const spin = layerSpinDeg(layer);
  const angles = [];
  for (let i = 0; i < n; i++) angles.push(layer.angle + spin + (i * span) / n);
  return angles;
}

// A free straight line (Circle mode). Drawn in a frame centred on CENTER and pointing up,
// then turned by each copy's angle, so the roughened outline can be shared by every copy
// and the offset stays a plain translation along the line. The rough cache key therefore
// only needs the length: neither offset, angle nor dash style changes the sampled points.
// Dashes are a stroke-dasharray inherited by the paths below it (dotted = zero-length
// dashes + round caps); a roughened line keeps its own random breaks, so its dashes simply
// restart after each one.
function drawStraightLine(g, layer, roughness) {
  const half = layer.length / 2;
  const style = layer.lineStyle || "solid";
  let roughDefId = null;
  let brushDefId = null;
  if (brushActive(layer)) {
    const id = `brush-straight-${layer.id}`;
    if (drawBrushLineDef(g, layer, id, layer.length)) brushDefId = id;
    roughness = 0;
  }
  if (roughness > 0) {
    const passes = getRoughOutlinePasses(
      layer, "straight", String(layer.length),
      () => sampleSegmentPoints(0, half, 0, -half, roughSampleSpacing(ROUGH_SCALE)),
      false, roughness
    );
    roughDefId = `rough-straight-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, roughDefId, passes, layer.strokeColor);
    g.appendChild(defs);
  }
  const hitWidth = Math.max(24, layer.strokeWidth);
  for (const angle of straightLineAngles(layer)) {
    const copy = document.createElementNS(SVG_NS, "g");
    copy.setAttribute("transform", `translate(${CENTER} ${CENTER}) rotate(${angle}) translate(0 ${-layer.offset})`);
    if (style === "dashed") copy.setAttribute("stroke-dasharray", `${layer.dashLength} ${layer.dashGap}`);
    else if (style === "dotted") copy.setAttribute("stroke-dasharray", `0 ${layer.dashGap}`);
    // Dashed and dotted lines have little to click on, so give every line a generous,
    // invisible hit area (editor-only: it is not part of the artwork or any export).
    const hit = document.createElementNS(SVG_NS, "line");
    hit.setAttribute("class", "editor-only");
    hit.setAttribute("x1", 0);
    hit.setAttribute("y1", half);
    hit.setAttribute("x2", 0);
    hit.setAttribute("y2", -half);
    hit.setAttribute("stroke", "transparent");
    hit.setAttribute("stroke-width", hitWidth);
    hit.setAttribute("stroke-dasharray", "none");
    hit.setAttribute("pointer-events", "stroke");
    copy.appendChild(hit);
    if (roughDefId || brushDefId) {
      const use = document.createElementNS(SVG_NS, "use");
      use.setAttribute("href", `#${brushDefId || roughDefId}`);
      copy.appendChild(use);
    } else {
      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", 0);
      line.setAttribute("y1", half);
      line.setAttribute("x2", 0);
      line.setAttribute("y2", -half);
      line.setAttribute("stroke", layer.strokeColor);
      line.setAttribute("stroke-width", layer.strokeWidth);
      line.setAttribute("stroke-linecap", style === "dashed" ? "butt" : "round");
      copy.appendChild(line);
    }
    g.appendChild(copy);
  }
}

// A vertical flip mirrors a shape about its OWN centre, so any shape that isn't
// symmetric top-to-bottom (a triangle, a half circle) lands somewhere different from its
// un-flipped neighbours — with Alternate flip on, every other copy looks out of line
// rather than reading as one continuous ornament. flipOffset shifts only the flipped
// copies back along their own axis to close that gap.
//
// Emitted between rotate() and scale() so it happens in the item's own rotated frame:
// the shift follows wherever that copy is pointing (outward around a ring, up/down on a
// straight tile) instead of always being screen-vertical. Positioned before scale() so
// the value isn't itself mirrored — otherwise the same number would push flipped copies
// the opposite way and the control would feel inverted.
function flipOffsetPart(layer, isFlippedV) {
  const offset = isFlippedV ? layer.flipOffset || 0 : 0;
  return offset ? ` translate(0 ${offset})` : "";
}

function drawShape(g, layer, items, roughness, roughScale = ROUGH_SCALE) {
  const w = layer.size;
  // Older/loaded layers may not have sizeY yet — fall back to size so they keep
  // rendering exactly as before (uniform) until Height is touched.
  const h = layer.sizeY != null ? layer.sizeY : layer.size;

  // Fill stays crisp either way — only the OUTLINE gets the rough treatment, drawn as a
  // separate stroke-only pass on top (stroke:none on the fill element itself avoids a
  // clean outline showing through underneath the rough one). Built once per layer, reused
  // by every distributed copy via <use>, same sharing as drawLine's rough def.
  let roughDefId = null;
  if (roughness > 0) {
    const passes = getRoughOutlinePasses(
      layer, "shape", `${layer.shapeKind}|${w}|${h}`,
      () => shapeOutlinePoints(layer.shapeKind, w, h, roughSampleSpacing(roughScale)),
      true, roughness, roughScale
    );
    roughDefId = `rough-shape-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, roughDefId, passes, layer.strokeColor);
    g.appendChild(defs);
  }

  for (const item of items) {
    const itemG = document.createElementNS(SVG_NS, "g");
    // Same flip composition as drawMotifFlat: alternate flip XORs with the base Flip
    // toggle so the two settings combine instead of fighting, and horizontal flip is
    // independent (applies to every copy). Folded into the same transform as the
    // rotation, so the rough outline <use> below inherits it automatically.
    const isFlippedV = layer.alternateFlip ? (item.index % 2 === 1) !== !!layer.flip : !!layer.flip;
    const scaleX = layer.flipHorizontal ? -1 : 1;
    const scaleY = isFlippedV ? -1 : 1;
    const scalePart = scaleX !== 1 || scaleY !== 1 ? ` scale(${scaleX},${scaleY})` : "";
    itemG.setAttribute("transform", `translate(${item.x} ${item.y}) rotate(${item.rotation})${flipOffsetPart(layer, isFlippedV)}${scalePart}`);

    let shapeEl;
    if (layer.shapeKind === "circle") {
      shapeEl = document.createElementNS(SVG_NS, "ellipse");
      shapeEl.setAttribute("cx", 0);
      shapeEl.setAttribute("cy", 0);
      shapeEl.setAttribute("rx", w / 2);
      shapeEl.setAttribute("ry", h / 2);
    } else if (layer.shapeKind === "square") {
      shapeEl = document.createElementNS(SVG_NS, "rect");
      shapeEl.setAttribute("x", -w / 2);
      shapeEl.setAttribute("y", -h / 2);
      shapeEl.setAttribute("width", w);
      shapeEl.setAttribute("height", h);
    } else if (layer.shapeKind === "halfCircle") {
      // Dome up, flat edge down — same "faces outward by default" convention as the
      // triangle. Height is the full bounding-box height (flat edge to dome top), so an
      // arc radius of h (not h/2) is what actually produces a box that tall.
      shapeEl = document.createElementNS(SVG_NS, "path");
      shapeEl.setAttribute("d", `M ${-w / 2} ${h / 2} A ${w / 2} ${h} 0 0 1 ${w / 2} ${h / 2} Z`);
    } else if (POLYGON_SIDES[layer.shapeKind]) {
      shapeEl = document.createElementNS(SVG_NS, "polygon");
      shapeEl.setAttribute("points", polygonPoints(POLYGON_SIDES[layer.shapeKind], w, h).map(([x, y]) => `${x},${y}`).join(" "));
    } else {
      // Triangle points "up" (apex first) so it faces outward by default, same
      // convention as the motif/line "up" direction under followRing.
      shapeEl = document.createElementNS(SVG_NS, "polygon");
      shapeEl.setAttribute("points", `0,${-h / 2} ${-w / 2},${h / 2} ${w / 2},${h / 2}`);
    }
    shapeEl.setAttribute("fill", layer.fillColor);
    shapeEl.setAttribute("fill-opacity", layer.fillOpacity / 100);
    if (roughDefId) {
      shapeEl.setAttribute("stroke", "none");
    } else {
      shapeEl.setAttribute("stroke", layer.strokeColor);
      shapeEl.setAttribute("stroke-width", layer.strokeWidth);
    }
    itemG.appendChild(shapeEl);
    if (roughDefId) {
      const use = document.createElementNS(SVG_NS, "use");
      use.setAttribute("href", `#${roughDefId}`);
      itemG.appendChild(use);
    }
    g.appendChild(itemG);
  }
}

// Shared by both modes: an SVG <mask> whose alpha comes from a tiled texture image
// (native luminance masking — white keeps, black erases, like Krita's erase mask) rather
// than anything specific to layer content, which is why it wraps the whole rendered
// composition once instead of being a per-layer option. idPrefix keeps circle/straight's
// def ids from colliding if either ever ends up sharing a document with the other.
// Invert has no direct SVG primitive, so it's done by literally inverting the texture's
// RGB (a standard feColorMatrix) before it hits the mask, rather than inverting alpha
// arithmetic after the fact — same visual result, simpler to express.
function buildMaskDefs(mask, viewW, viewH, idPrefix, extent = 0) {
  const defs = document.createElementNS(SVG_NS, "defs");
  const patId = `${idPrefix}MaskPattern`;
  const maskId = `${idPrefix}Mask`;

  const pattern = document.createElementNS(SVG_NS, "pattern");
  pattern.setAttribute("id", patId);
  pattern.setAttribute("patternUnits", "userSpaceOnUse");
  pattern.setAttribute("width", mask.size);
  pattern.setAttribute("height", mask.size);
  const img = document.createElementNS(SVG_NS, "image");
  img.setAttribute("href", mask.imageDataUrl);
  img.setAttribute("width", mask.size);
  img.setAttribute("height", mask.size);
  img.setAttribute("preserveAspectRatio", "none");
  if (mask.invert) {
    const filterId = `${idPrefix}MaskInvert`;
    const filter = document.createElementNS(SVG_NS, "filter");
    filter.setAttribute("id", filterId);
    const cm = document.createElementNS(SVG_NS, "feColorMatrix");
    cm.setAttribute("type", "matrix");
    cm.setAttribute("values", "-1 0 0 0 1  0 -1 0 0 1  0 0 -1 0 1  0 0 0 1 0");
    filter.appendChild(cm);
    defs.appendChild(filter);
    img.setAttribute("filter", `url(#${filterId})`);
  }
  pattern.appendChild(img);
  defs.appendChild(pattern);

  const maskEl = document.createElementNS(SVG_NS, "mask");
  maskEl.setAttribute("id", maskId);
  maskEl.setAttribute("maskUnits", "userSpaceOnUse");
  // extent > 0 (the infinite Ring canvas): the texture tiles over a square of that half-size around the
  // artboard centre instead of only the artboard.
  const mx = extent ? viewW / 2 - extent : 0;
  const my = extent ? viewH / 2 - extent : 0;
  const mw = extent ? 2 * extent : viewW;
  const mh = extent ? 2 * extent : viewH;
  maskEl.setAttribute("x", mx);
  maskEl.setAttribute("y", my);
  maskEl.setAttribute("width", mw);
  maskEl.setAttribute("height", mh);
  const rect = document.createElementNS(SVG_NS, "rect");
  rect.setAttribute("x", mx);
  rect.setAttribute("y", my);
  rect.setAttribute("width", mw);
  rect.setAttribute("height", mh);
  rect.setAttribute("fill", `url(#${patId})`);
  maskEl.appendChild(rect);
  defs.appendChild(maskEl);

  return { defs, maskId };
}

// Applies (or leaves untouched) the whole-artboard mask on `content`, the <g> a render()
// puts all of a mode's actual artwork into. Skipped whenever disabled/no texture so the
// unmasked, common case doesn't pay for a <defs> it doesn't need.
function applyGlobalMask(content, mask, viewW, viewH, idPrefix, extent = 0) {
  if (!mask.enabled || !mask.imageDataUrl) return;
  const { defs, maskId } = buildMaskDefs(mask, viewW, viewH, idPrefix, extent);
  content.appendChild(defs);
  content.setAttribute("mask", `url(#${maskId})`);
}

// --- Layer masks ---
// A layer with `mask` on is not drawn. Where it would paint (fill and stroke, alpha included) it erases
// every layer BELOW it in the same parent (a user group's wrapper, a Repeat copy's wrapper, or the whole
// drawing at top level); layers above it are untouched and several masks stack. Done with an SVG <mask>
// (white = keep) on a wrapper <g> around the layers below, the mask layer's own <g> moved into the <mask>
// and turned black by a colour-matrix filter that keeps its alpha. A hidden mask layer does nothing.
// In the editor an outline of the mask layer is drawn on top (a "ghost", editor-only) so it can be seen
// and clicked.
const LAYER_MASK_EXTENT = 100000;
let layerMaskSeq = 0;
let maskMerge = true; // false = nested masks as before (kept as a switch for comparing renders)
let circleMaskSeqEnd = 0; // where the Ring editor's mask ids stopped: the unrolled strip carries on from there (see renderStraight)

function layerIsActiveMask(target, layer) {
  return !!layer.mask && layer.visible !== false && !groupHidden(target, layer);
}

// A group used as a mask: the whole painted result of its members (blend steps and Repeat copies included)
// cuts what is below the group in its parent. Hidden group, or a hidden group above it = no effect.
function groupIsActiveMask(target, g) {
  if (!g.mask) return false;
  for (let p = g, n = 0; p && n < 64; p = parentGroupOf(target, p), n++) if (p.visible === false) return false;
  return true;
}

function maskSvgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

// The <mask> for `els` (the mask layer's rendered <g>s). Returns the mask, its id and the id of the group
// holding the coloured originals (the editor ghost draws from it).
// `into` (optional) = a mask built before ({ mask, id, n }): the new layers are added to THAT mask instead of
// making another one (see applyLayerMasks: consecutive masks merge). Merging is exact: a mask is white with the mask
// layer painted over it in black at its own alpha, so one more black layer over the same white gives
// (1 - a1)(1 - a2), which is what two nested masks multiply to.
function buildLayerMaskEl(els, into) {
  const E = LAYER_MASK_EXTENT;
  const region = { x: -E, y: -E, width: 2 * E, height: 2 * E };
  let mask, id, k;
  if (into) {
    mask = into.mask;
    id = into.id;
    k = ++into.n;
  } else {
    id = `lmask-${++layerMaskSeq}`;
    k = 0;
    mask = maskSvgEl("mask", { id, maskUnits: "userSpaceOnUse", ...region });
    mask.appendChild(maskSvgEl("rect", { ...region, fill: "#fff" }));
  }
  const sfx = k ? `-${k}` : "";
  const filter = maskSvgEl("filter", { id: `${id}-k${sfx}`, filterUnits: "userSpaceOnUse", ...region, "color-interpolation-filters": "sRGB" });
  filter.appendChild(maskSvgEl("feColorMatrix", { type: "matrix", values: "0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" }));
  mask.appendChild(filter);
  const black = maskSvgEl("g", { filter: `url(#${id}-k${sfx})` });
  const src = maskSvgEl("g", { id: `${id}-src${sfx}` });
  for (const el of els) src.appendChild(el);
  black.appendChild(src);
  mask.appendChild(black);
  return { mask, id, srcId: `${id}-src${sfx}`, ctx: into || { mask, id, n: 0 } };
}

// Editor-only: a faint outline of the mask layer's painted area. data-layer-id so it picks like the layer.
const MASK_COLOR = "#a8e04a"; // the same value as --col-mask in style.css
function buildMaskGhost(layerId, srcId, filterId, key) {
  const g = maskSvgEl("g", { "class": "layer-hit editor-only mask-ghost", filter: `url(#${filterId})` });
  g.dataset.maskKey = key; // "l<layerId>" or "g<groupId>": which list row / selection lights it up
  if (layerId != null) g.dataset.layerId = layerId;
  g.appendChild(maskSvgEl("use", { href: `#${srcId}` }));
  return g;
}

function buildMaskEdgeFilter(filterId, radius) {
  const E = LAYER_MASK_EXTENT;
  const f = maskSvgEl("filter", { id: filterId, filterUnits: "userSpaceOnUse", x: -E, y: -E, width: 2 * E, height: 2 * E, "color-interpolation-filters": "sRGB" });
  f.appendChild(maskSvgEl("feMorphology", { in: "SourceAlpha", operator: "erode", radius, result: "e" }));
  f.appendChild(maskSvgEl("feComposite", { in: "SourceAlpha", in2: "e", operator: "out", result: "edge" }));
  f.appendChild(maskSvgEl("feFlood", { "flood-color": MASK_COLOR, "flood-opacity": 1, result: "c" }));
  f.appendChild(maskSvgEl("feComposite", { in: "c", in2: "edge", operator: "in" }));
  return f;
}

// Ring editor: `recs` = [{ layer, parent, els }] in drawing order. Each mask layer's elements leave `parent`;
// everything before them in `parent` is wrapped in a <g mask>. Returns the ghosts (or null with no masks).
function applyLayerMasks(recs) {
  if (recs.length === 0) return null;
  // bottom to top, so a mask higher up also cuts the wrapper an earlier one made
  recs.sort((a, b) => (a.els[0] === b.els[0] ? 0 : a.els[0].compareDocumentPosition(b.els[0]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  const ghosts = document.createElementNS(SVG_NS, "g");
  ghosts.setAttribute("class", "editor-only");
  const unit = (renderReads && renderReads.unit) || 4;
  const edgeId = `lmask-edge-${layerMaskSeq + 1}`;
  ghosts.appendChild(maskSvgEl("defs", {})).appendChild(buildMaskEdgeFilter(edgeId, Math.max(0.3, 0.55 * unit)));
  let prev = null; // the last wrapper made: { parent, wrap, ctx, label }
  for (const { layer, group, parent, els } of recs) {
    const first = els[0];
    const maskLabel = group ? group.name : layer.name;
    const below = [];
    for (const nd of Array.from(parent.childNodes)) {
      if (nd === first) break;
      below.push(nd);
    }
    // A mask that follows another one in the same parent with nothing painted in between cuts exactly the
    // wrapper the first one made: both go into ONE <mask> (a nested mask costs ~58 ms of raster each).
    let merged = null;
    if (maskMerge && prev && prev.parent === parent && below.length === 1 && below[0] === prev.wrap) {
      merged = buildLayerMaskEl(els, prev.ctx);
      prev.label += ` + ${maskLabel}`;
      prev.wrap.dataset.maskName = `Mask: ${prev.label}`;
    }
    const { mask, id, srcId, ctx } = merged || buildLayerMaskEl(els); // moves els into the mask
    if (merged) {
      // (no new wrapper: the layers below stay in the first one)
    } else if (below.length > 0) {
      const wrap = document.createElementNS(SVG_NS, "g");
      wrap.setAttribute("mask", `url(#${id})`);
      wrap.dataset.maskWrap = "1";
      wrap.dataset.maskName = `Mask: ${maskLabel}`;
      parent.insertBefore(wrap, below[0]);
      wrap.appendChild(mask);
      for (const nd of below) wrap.appendChild(nd);
      prev = { parent, wrap, ctx, label: maskLabel };
    } else {
      parent.appendChild(mask); // nothing below: kept only so the ghost has something to draw
    }
    if (!group) ghosts.appendChild(buildMaskGhost(layer.id, srcId, edgeId, "l" + layer.id));
    else {
      // a group mask: one outline of the whole painted result (not pickable) plus an invisible, pickable
      // stand-in for every member so a click still reaches the layers
      const outline = buildMaskGhost(null, srcId, edgeId, "g" + group.id);
      outline.classList.remove("layer-hit");
      outline.setAttribute("pointer-events", "none");
      ghosts.appendChild(outline);
      const own = mask.querySelector(`[id="${srcId}"]`) || mask; // (a merged mask holds several parts: only this one's)
      Array.from(own.querySelectorAll(".layer-hit[data-layer-id]")).forEach((m, k) => {
        const mid = m.getAttribute("id") || `${id}-m${k}`;
        m.setAttribute("id", mid);
        const hit = maskSvgEl("g", { "class": "layer-hit editor-only", opacity: 0 });
        for (const key in m.dataset) hit.dataset[key] = m.dataset[key];
        hit.appendChild(maskSvgEl("use", { href: `#${mid}` }));
        ghosts.appendChild(hit);
      });
    }
  }
  return ghosts;
}

// Mask outlines are quiet hairlines (CSS: low opacity); one is drawn at full colour only while its layer or group is
// selected or hovered in the list. "Show mask outlines" (toolbar) hides them all; remembered in localStorage.
let maskHoverKey = null;
function updateMaskOutlines() {
  const svg = document.getElementById("canvas");
  if (!svg) return;
  const ghosts = svg.querySelectorAll(".mask-ghost");
  if (!ghosts.length) return;
  const sel = new Set(state.selectedLayerIds || []);
  const hot = (key) => {
    if (!key) return false;
    if (key === maskHoverKey) return true;
    if (key[0] === "l") return sel.has(Number(key.slice(1)));
    return subtreeLayers(state, Number(key.slice(1))).some((m) => sel.has(m.id));
  };
  ghosts.forEach((g) => g.classList.toggle("hot", hot(g.dataset.maskKey)));
}
(function initMaskOutlineToggle() {
  const KEY = "ornamentAtelier.showMaskOutlines";
  const btn = document.getElementById("maskOutlineToggle");
  let on = true;
  try { if (localStorage.getItem(KEY) === "0") on = false; } catch (_) { /* storage blocked */ }
  const apply = () => {
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    document.getElementById("canvas").classList.toggle("no-mask-outlines", !on);
  };
  apply();
  btn.addEventListener("click", () => {
    on = !on;
    try { localStorage.setItem(KEY, on ? "1" : "0"); } catch (_) { /* storage blocked */ }
    apply();
  });
  const list = document.getElementById("layerList");
  const hover = (e) => {
    const row = e.target.closest && e.target.closest(".layer-item");
    const key = row && list.contains(row) ? (row.dataset.groupId != null ? "g" + row.dataset.groupId : row.dataset.layerId != null ? "l" + row.dataset.layerId : null) : null;
    if (key !== maskHoverKey) { maskHoverKey = key; updateMaskOutlines(); }
  };
  list.addEventListener("mouseover", hover);
  list.addEventListener("mouseleave", () => { maskHoverKey = null; updateMaskOutlines(); });
})();

// Mirror twins reference the layer's rendered group instead of re-drawing it, so a twin
// is guaranteed to be an exact reflection (flipped images, reversed spin) and the
// layer's <defs> ids stay unique. Each <use> sits in its own data-layer-id group because
// hit-testing can't see inside a <use> instance — that wrapper is what makes a twin
// clickable. Reflection is about the canvas centre lines, not the layer's own origin.
function appendMirrorTwins(content, layerG, layer, mirror) {
  const flips = { x: [[-1, 1]], y: [[1, -1]], xy: [[-1, 1], [1, -1], [-1, -1]] }[mirror];
  if (!flips) return;
  layerG.setAttribute("id", `layer-grp-${layer.id}`);
  for (const [sx, sy] of flips) {
    const wrap = document.createElementNS(SVG_NS, "g");
    wrap.dataset.layerId = layer.id;
    tagBlendEl(wrap, layer);
    wrap.classList.add("layer-hit");
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#layer-grp-${layer.id}`);
    use.setAttribute("transform", `translate(${sx < 0 ? 2 * CENTER : 0} ${sy < 0 ? 2 * CENTER : 0}) scale(${sx} ${sy})`);
    wrap.appendChild(use);
    content.appendChild(wrap);
  }
}

// True when the selection is treated as one unit: several layers, or one whole group.
function groupTransformActive(layers) {
  return layers.length > 1 || (layers.length === 1 && !!selectedWholeGroup(state));
}

// Centre of the selected layers' origins, in canvas coordinates: what a group turns about.
// Whole Repeat groups inside a multi-selection: each counts as ONE point (its pivot) for the
// selection's anchors, so the blue anchor sits where the pattern is centred. A single Repeat group
// selected on its own keeps the old behaviour (its members' own origins) so the original can still
// be moved around its pivot.
function anchorRepeatGroups(layers) {
  if (layers.length < 2) return [];
  const sel = new Set(layers.map((l) => l.id));
  const whole = new Set();
  for (const g of state.groups) {
    if (!pivotOf(g)) continue;
    const ls = subtreeLayers(state, g.id);
    if (ls.length && ls.every((l) => sel.has(l.id))) whole.add(g.id);
  }
  const roots = state.groups.filter((g) => {
    if (!whole.has(g.id)) return false;
    for (let p = parentGroupOf(state, g), n = 0; p && n < 64; p = parentGroupOf(state, p), n++) if (whole.has(p.id)) return false;
    return true;
  });
  if (roots.length === 1 && subtreeLayers(state, roots[0].id).length === layers.length) return [];
  return roots;
}

// The selection's anchor points in canvas coordinates: a repeat group's pivot, or a layer's origin.
function selectionPoints(layers) {
  const reps = anchorRepeatGroups(layers);
  const covered = new Set();
  for (const g of reps) for (const l of subtreeLayers(state, g.id)) covered.add(l.id);
  const pts = reps.map((g) => ({ x: CENTER + pivotOf(g).pivotX, y: CENTER + pivotOf(g).pivotY }));
  for (const l of layers) {
    if (covered.has(l.id)) continue;
    const p = placementOf(l);
    pts.push({ x: CENTER + p.originX, y: CENTER + p.originY });
  }
  return { pts, reps, covered };
}

// Centre of the selection's anchor points, in canvas coordinates: what a group turns about.
function selectionPivot(layers) {
  // one whole group selected: its own stored origin (not the middle of its members)
  const w = layers.length ? selectedWholeGroup(state) : null;
  if (w && subtreeLayers(state, w.id).length === layers.length) {
    const o = groupOriginAt(w);
    return { x: CENTER + o.x, y: CENTER + o.y };
  }
  const { pts } = selectionPoints(layers);
  return { x: pts.reduce((s, q) => s + q.x, 0) / pts.length, y: pts.reduce((s, q) => s + q.y, 0) / pts.length };
}

// Editor-only grab handles for the origin of every selected layer. Sized in screen px
// (via the artboard's current scale) so they stay the same size at any zoom. Any of them
// drags the whole selection - see the origin drag handlers below. When the selection is a
// group (or several layers) the per-layer handles give way to ONE handle pair (see
// appendLayerHandles / groupAnchor).
function appendOriginHandles(svg) {
  const unit = svgUnitsPerPx(svg); // SVG units per screen px
  const layers = getSelectedLayers();
  // A group has ONE origin anchor at the mean of its members' origins (same look as a single
  // layer's); dragging it moves every member by the same delta. It goes UNDER the radius ball
  // and rotate knob (inserted before them) so those win the hit-test when they overlap.
  if (groupTransformActive(layers)) {
    const pv = selectionPivot(layers);
    const h = document.createElementNS(SVG_NS, "g");
    h.setAttribute("class", "editor-only origin-handle group-origin-handle");
    h.dataset.originHandle = "pivot";
    h.setAttribute("transform", `translate(${pv.x} ${pv.y}) scale(${unit})`);
    h.innerHTML = `<circle r="14" fill="transparent" pointer-events="all" />
      <circle r="6" fill="none" stroke="${HANDLE_BLUE}" stroke-width="2" />
      <path d="M -10 0 H 10 M 0 -10 V 10" stroke="${HANDLE_BLUE}" stroke-width="2" />`;
    const firstHandle = svg.querySelector(".layer-handle");
    if (firstHandle) svg.insertBefore(h, firstHandle);
    else svg.appendChild(h);
    return;
  }
  for (const layer of layers) {
    const p = placementOf(layer);
    const h = document.createElementNS(SVG_NS, "g");
    h.setAttribute("class", "editor-only origin-handle");
    h.dataset.originHandle = layer.id;
    h.setAttribute("transform", `translate(${CENTER + p.originX} ${CENTER + p.originY}) scale(${unit})`);
    h.innerHTML = `<circle r="14" fill="transparent" pointer-events="all" />
      <circle r="6" fill="none" stroke="${HANDLE_BLUE}" stroke-width="2" />
      <path d="M -10 0 H 10 M 0 -10 V 10" stroke="${HANDLE_BLUE}" stroke-width="2" />`;
    svg.appendChild(h);
  }
}

// Editor-only handles on the selected layers, next to the origin handle:
//  - radius (rings, assets, lines, shapes, text): on the ring at the start of the visible
//    arc, drag in or out to change the radius;
//  - rotate: a little further out along the same ray, drag around the layer's origin;
//  - straight lines: a handle on each end, plus the rotate handle beyond the far end.
// Each handle group is drawn in screen px (scale(unit)) and remembers its anchor in
// data-h* so rescaleHandles() can keep it a constant size when only the zoom changes.
const HANDLE_REACH_PX = 38; // how far the rotate handle sits beyond its anchor, in screen px
const RADIUS_MIN = 10;
const RADIUS_MAX = 8192;
const HANDLE_SNAP_RADIUS = 10;
const HANDLE_SNAP_DEG = 15;
const HANDLE_BLUE = "#4f8cff";
const HANDLE_AMBER = "#ffb454";

function layerSpin(layer) {
  return layerSpinDeg(layer);
}

// While render() runs, the Ring editor's screen scale is the one read BEFORE the SVG was rebuilt
// (renderReads): asking the browser after the rebuild would force a synchronous layout of the whole
// new drawing. Anything else (events, zoom) reads it live.
let renderReads = null;

function svgUnitsPerPx(svg) {
  if (renderReads && svg.id === "canvas") return renderReads.unit;
  const ctm = svg.getScreenCTM();
  return 1 / (ctm && ctm.a > 0 ? ctm.a : 0.2);
}

function unitVector(deg) {
  const a = (deg * Math.PI) / 180;
  return { x: Math.sin(a), y: -Math.cos(a) };
}

// Ends of a straight line's first copy in canvas coordinates, with the angle it points at
// (spin included): p1 is the near end (offset - length / 2), p2 the far end.
function straightEnds(layer) {
  const p = placementOf(layer);
  const o = { x: CENTER + p.originX, y: CENTER + p.originY };
  const ang = layer.angle + layerSpin(layer);
  const d = unitVector(ang);
  const at = (t) => ({ x: o.x + d.x * t, y: o.y + d.y * t });
  return { o, ang, p1: at(layer.offset - layer.length / 2), p2: at(layer.offset + layer.length / 2) };
}

function appendHandleGroup(svg, x, y, rotDeg, unit, markup) {
  const h = document.createElementNS(SVG_NS, "g");
  h.setAttribute("class", "editor-only layer-handle");
  h.dataset.hx = x;
  h.dataset.hy = y;
  h.dataset.hrot = rotDeg;
  h.setAttribute("transform", `translate(${x} ${y}) rotate(${rotDeg}) scale(${unit})`);
  h.innerHTML = markup;
  svg.appendChild(h);
}

const ROTATE_HANDLE_MARKUP = (id, kind = "rotate") => `
  <line x1="0" y1="0" x2="0" y2="${-HANDLE_REACH_PX}" stroke="${HANDLE_AMBER}" stroke-width="1.5" stroke-opacity="0.8" pointer-events="none" />
  <g data-handle="${kind}" data-handle-layer="${id}" transform="translate(0 ${-HANDLE_REACH_PX})">
    <circle r="14" fill="transparent" pointer-events="all" />
    <circle r="8" fill="#1d2026" stroke="${HANDLE_AMBER}" stroke-width="2" />
    <path d="M -4 1 A 4 4 0 1 0 0 -4" fill="none" stroke="${HANDLE_AMBER}" stroke-width="1.8" />
    <path d="M -2 -7 L 2 -4 L -2 -1 Z" fill="${HANDLE_AMBER}" />
  </g>`;

// Where one layer's own blue handle is drawn, in canvas coordinates, plus the angle of the ray
// it sits on (null for hidden layers and ones without a handle).
function layerAnchor(layer) {
  if (layerIsHidden(state, layer)) return null;
  if (layer.type === "straight") {
    const e = straightEnds(layer);
    return { x: e.p2.x, y: e.p2.y, ang: e.ang };
  }
  if (textIsStraight(layer)) {
    // straight text has no ring: its anchor is the origin, the knob points along the block's "up"
    const p0 = placementOf(layer);
    return { x: CENTER + p0.originX, y: CENTER + p0.originY, ang: textWordRotation(layer) + layerSpin(layer) };
  }
  if (!(layer.radius > 0)) return null;
  const p = placementOf(layer);
  const ang = visibleArc(layer).pieces[0][0] + layerSpin(layer);
  const [px, py] = arcPoint(layer.radius, ang);
  return { x: px + p.originX, y: py + p.originY, ang };
}

// The group handle: the middle of its members' own handle anchors (falls back to the pivot of
// the origins when none has one), and the angle from the pivot out to it (what the knob points at).
// A whole Repeat group selected on its own: its handle (move ball, rotate knob, scale and copies
// badges) sits ON the pink pivot instead of at the members' middle. null for anything else.
function handleRepeatGroup(layers) {
  if (currentMode !== "circle") return null;
  layers = layers || getSelectedLayers();
  if (!groupTransformActive(layers)) return null;
  return selectedWholePivot() || parentPivotOwner();
}

// A plain group selected whole (the parent of a Repeat or "Around a point" blend group): when every
// outermost pivot group inside it shares ONE pivot, that pivot is the parent's anchor too (ball, knob and
// move/turn behave as for the pivot group itself, with everything in the parent). null when it has no pivot
// group or they sit at different pivots (then the usual middle-of-the-parts anchor applies). Returns the first
// of those pivot groups (the owner of the pivot the handle is on).
function parentPivotOwner() {
  const w = selectedWholeGroup(state);
  if (!w || pivotOf(w)) return null;
  const ids = groupSubtreeIds(state, w.id);
  const inside = state.groups.filter((x) => x !== w && pivotOf(x) && ids.has(x.id));
  const outer = inside.filter((x) => {
    for (let p = parentGroupOf(state, x), n = 0; p && p !== w && n < 64; p = parentGroupOf(state, p), n++) if (pivotOf(p)) return false;
    return true;
  });
  if (outer.length === 0) return null;
  const q = pivotOf(outer[0]);
  return outer.every((x) => Math.hypot(pivotOf(x).pivotX - q.pivotX, pivotOf(x).pivotY - q.pivotY) < 0.5) ? outer[0] : null;
}

// The pivot groups a handle gesture on the group handle must carry along, with their pivots now. For the pivot
// group selected itself: the groups nested in it (plus itself when it moves). For its parent: every pivot group
// inside the parent.
function handlePivotGroups(owner, includeOwner) {
  const w = selectedWholeGroup(state);
  if (!w || w === owner) return [...(includeOwner ? [{ g: owner, x: pivotOf(owner).pivotX, y: pivotOf(owner).pivotY }] : []), ...nestedRepeatPivots(owner)];
  const ids = groupSubtreeIds(state, w.id);
  return state.groups.filter((x) => x !== w && pivotOf(x) && ids.has(x.id)).map((x) => ({ g: x, x: pivotOf(x).pivotX, y: pivotOf(x).pivotY }));
}

// Groups with a pivot nested inside g (not g itself), with their pivots at the moment of the call.
function nestedRepeatPivots(g) {
  const ids = groupSubtreeIds(state, g.id);
  return state.groups.filter((x) => x !== g && pivotOf(x) && ids.has(x.id)).map((x) => ({ g: x, x: pivotOf(x).pivotX, y: pivotOf(x).pivotY }));
}

function groupAnchor(layers) {
  const rg = handleRepeatGroup(layers);
  if (rg) {
    const pv = { x: CENTER + pivotOf(rg).pivotX, y: CENTER + pivotOf(rg).pivotY };
    const pts = layers.map(layerAnchor).filter(Boolean);
    let ang = 0;
    if (pts.length) {
      const mx = pts.reduce((s, q) => s + q.x, 0) / pts.length, my = pts.reduce((s, q) => s + q.y, 0) / pts.length;
      // the knob points away from the members so it stays clear of the drawing
      if (Math.hypot(mx - pv.x, my - pv.y) > 0.5) ang = ((Math.atan2(mx - pv.x, -(my - pv.y)) * 180) / Math.PI + 180) % 360;
    }
    return { x: pv.x, y: pv.y, ang, pivot: pv };
  }
  const pv = selectionPivot(layers);
  const { reps, covered } = selectionPoints(layers);
  const pts = layers.filter((l) => !covered.has(l.id)).map(layerAnchor).filter(Boolean);
  for (const g of reps) pts.push({ x: CENTER + pivotOf(g).pivotX, y: CENTER + pivotOf(g).pivotY, ang: 0 });
  if (pts.length === 0) return { x: pv.x, y: pv.y, ang: 0, pivot: pv };
  const x = pts.reduce((s, q) => s + q.x, 0) / pts.length;
  const y = pts.reduce((s, q) => s + q.y, 0) / pts.length;
  const far = Math.hypot(x - pv.x, y - pv.y) > 0.5;
  const ang = far ? (Math.atan2(x - pv.x, -(y - pv.y)) * 180) / Math.PI : pts[0].ang;
  return { x, y, ang, pivot: pv };
}

// The ONE handle a group (or multi-selection) shows: the radius ball at the middle of the
// members' anchors, with the rotate knob beyond it. They do what the single-layer ones do, to
// every member at once (see "groupradius" / "grouprotate" in moveHandleDrag).
function appendGroupHandle(svg, unit, layers) {
  const lead = getActiveLayer();
  if (!lead) return;
  const g = groupAnchor(layers);
  if (handleRepeatGroup(layers)) {
    // the ball itself is the pink pivot (appendRepeatPivotHandle): only the knob is drawn here
    appendHandleGroup(svg, g.x, g.y, g.ang, unit, ROTATE_HANDLE_MARKUP(lead.id, "grouprotate"));
    return;
  }
  appendHandleGroup(svg, g.x, g.y, g.ang, unit, `
    <g data-handle="groupradius" data-handle-layer="${lead.id}">
      <circle r="14" fill="transparent" pointer-events="all" />
      <circle r="7" fill="#1d2026" stroke="${HANDLE_BLUE}" stroke-width="2" />
      <path d="M 0 -11 L -3.5 -7 H 3.5 Z M 0 11 L -3.5 7 H 3.5 Z" fill="${HANDLE_BLUE}" />
    </g>` + ROTATE_HANDLE_MARKUP(lead.id, "grouprotate"));
}

function appendLayerHandles(svg) {
  const unit = svgUnitsPerPx(svg);
  const selected = getSelectedLayers();
  if (groupTransformActive(selected)) {
    appendGroupHandle(svg, unit, selected);
    return;
  }
  for (const layer of selected) {
    if (layerIsHidden(state, layer)) continue;
    if (layer.type === "straight") {
      const e = straightEnds(layer);
      const end = (kind) => `<g data-handle="${kind}" data-handle-layer="${layer.id}">
        <circle r="14" fill="transparent" pointer-events="all" />
        <rect x="-6" y="-6" width="12" height="12" fill="#1d2026" stroke="${HANDLE_BLUE}" stroke-width="2" /></g>`;
      appendHandleGroup(svg, e.p1.x, e.p1.y, e.ang, unit, end("end1"));
      appendHandleGroup(svg, e.p2.x, e.p2.y, e.ang, unit, end("end2") + ROTATE_HANDLE_MARKUP(layer.id));
      continue;
    }
    if (textIsStraight(layer)) {
      // no radius ball (nothing to size): only the rotate knob, turning the whole block about the origin
      const a = layerAnchor(layer);
      appendHandleGroup(svg, a.x, a.y, a.ang, unit, ROTATE_HANDLE_MARKUP(layer.id));
      continue;
    }
    if (!(layer.radius > 0)) continue;
    const p = placementOf(layer);
    const ang = visibleArc(layer).pieces[0][0] + layerSpin(layer);
    const [px, py] = arcPoint(layer.radius, ang);
    appendHandleGroup(svg, px + p.originX, py + p.originY, ang, unit, `
      <g data-handle="radius" data-handle-layer="${layer.id}">
        <circle r="14" fill="transparent" pointer-events="all" />
        <circle r="7" fill="#1d2026" stroke="${HANDLE_BLUE}" stroke-width="2" />
        <path d="M 0 -11 L -3.5 -7 H 3.5 Z M 0 11 L -3.5 7 H 3.5 Z" fill="${HANDLE_BLUE}" />
      </g>` + ROTATE_HANDLE_MARKUP(layer.id));
  }
}

// Value badges: two small round editor-only readouts beside the active layer's origin handle,
// a constant size at any zoom. The count badge is the number of clones; the size badge (marked
// with a little width arrow) is the layer's per-clone size, which is whichever field that
// type's size slider drives: asset/shape size, text letter size, line and straight-line length,
// and for a ring its stroke width (a ring has no clones, so it shows only the size badge).
// Click one to type a value, or scroll over it: +1 per notch, +10 with Shift. The ranges are
// the sidebar sliders' own. With several layers selected an edit goes to every one that has
// the field, and a badge shows a dash when they disagree.
const BADGE_RADIUS_PX = 14;
const BADGE_DISTANCE_PX = 40; // from the origin, on the side away from the radius/rotate handles
const BADGE_SPREAD_DEG = 28; // the two badges sit this far either side of that direction
const BADGE_PURPLE = "#c792ea";
const BADGE_GREEN = "#5ad1a5";
const BADGE_BURST_MS = 400; // wheel notches closer together than this are one undo step
const COUNT_RANGE = { motif: [1, 500], line: [1, 500], shape: [1, 500], text: [1, 500], straight: [1, 72] };
const SIZE_FIELD = {
  ring: { key: "strokeWidth", min: 0, max: 100 },
  motif: { key: "size", min: 25, max: 1250 },
  shape: { key: "size", min: 10, max: 1250 },
  text: { key: "size", min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX },
  line: { key: "length", min: 10, max: 1250 },
  straight: { key: "length", min: 10, max: 6000 },
};

// Badges, their typing box and the wheel serve both artboards: the Ring editor (#canvas) and the
// Straight tile (#tileCanvas). Straight mode has no blend, repeat or pivot, so only count and size
// (or the group Scale %) exist there.
function badgeInSm() {
  return currentMode !== "circle";
}
function badgeSvgId() {
  return badgeInSm() ? "tileCanvas" : "canvas";
}
function badgeSelected() {
  return badgeInSm() ? smGetSelectedLayers() : getSelectedLayers();
}
function badgeApi() {
  return badgeInSm() ? smApi : circleApi;
}
function badgePush() {
  if (badgeInSm()) smPushHistory();
  else pushHistory();
}
function badgeRefresh() {
  if (badgeInSm()) smRefreshControls();
  else refreshControls();
}

// { key, min, max } for this badge on this layer, or null if the layer type lacks the field.
function badgeField(layer, kind) {
  if (badgeInSm()) return smBadgeField(layer, kind);
  if (layer.type === REPEAT_COPIES_PROXY) return kind === "pcount" ? { key: "copies", min: 1, max: REPEAT_MAX_COPIES } : null;
  if (layer.type === PIVOT_SCALE_PROXY) return kind === "pscale" ? { key: "scale", min: 1, max: 1000 } : null;
  if (kind === "pcount" || kind === "pscale") return null;
  if (layer.type === BLEND_STEPS_PROXY) return kind === "count" ? { key: "steps", min: 1, max: BLEND_MAX_STEPS } : null;
  if (layer.type === GROUP_SCALE_PROXY) return kind === "size" ? { key: "scale", min: 1, max: 1000 } : null;
  if (kind === "count") {
    if (textIsStraight(layer)) return null; // one copy: no Count badge
    const r = COUNT_RANGE[layer.type];
    return r ? { key: "count", min: r[0], max: r[1] } : null;
  }
  return SIZE_FIELD[layer.type] || null;
}

// With a group (or several layers) selected, the green badge is the group's Scale %, not each
// layer's own size field (for a ring that would be its stroke width, which a group resize must
// leave alone). It reads and writes through the same code as the sidebar's Scale field.
const GROUP_SCALE_PROXY = "__groupScale";

// With a blend group selected, the purple count badge is the blend's Steps (same idea).
const BLEND_STEPS_PROXY = "__blendSteps";

function blendStepsProxy() {
  const g = selectedWholeBlend();
  return g ? { id: BLEND_STEPS_PROXY, type: BLEND_STEPS_PROXY, steps: g.blend.steps, group: g } : null;
}

function groupScaleProxy() {
  const api = badgeApi();
  if (!(badgeInSm() ? smGroupActive(badgeSelected()) : groupTransformActive(getSelectedLayers()))) return null;
  const info = groupScaleInfo(api);
  if (!info) return null;
  return { id: GROUP_SCALE_PROXY, type: GROUP_SCALE_PROXY, scale: groupScaleValue(api, info) };
}

function badgeLayers(kind) {
  if (kind === "size") {
    const proxy = groupScaleProxy();
    if (proxy) return [proxy];
  }
  if (kind === "pcount") {
    const rproxy = badgeInSm() ? null : repeatCopiesProxy();
    return rproxy ? [rproxy] : [];
  }
  if (kind === "pscale") {
    const sproxy = badgeInSm() ? null : pivotScaleProxy();
    return sproxy ? [sproxy] : [];
  }
  if (kind === "count") {
    const proxy = badgeInSm() ? null : blendStepsProxy();
    if (proxy) return [proxy];
  }
  return badgeSelected().filter((l) => badgeField(l, kind));
}

// What the badge shows, or null when no selected layer has the field (the badge is hidden).
function badgeDisplay(kind) {
  const layers = badgeLayers(kind);
  if (layers.length === 0) return null;
  const values = layers.map((l) => l[badgeField(l, kind).key]);
  const mixed = values.some((v) => v !== values[0]);
  if (layers[0].type === GROUP_SCALE_PROXY) {
    const v = Math.round(values[0]);
    return { value: v, mixed: false, text: `${v}%` };
  }
  if (layers[0].type === REPEAT_COPIES_PROXY) return { value: values[0], mixed: false, text: String(values[0]), tip: "Repeat copies" };
  if (layers[0].type === PIVOT_SCALE_PROXY) {
    const v = Math.round(values[0]);
    return { value: v, mixed: false, text: `${v}%`, tip: "Scale about the pivot (%)" };
  }
  if (layers[0].type === BLEND_STEPS_PROXY) return { value: values[0], mixed: false, text: String(values[0]), tip: "Blend steps" };
  return { value: values[0], mixed, text: mixed ? MIXED_VALUE_TEXT : String(values[0]) };
}

const SIZE_GLYPH = `<path d="M -5 -8.5 H 5 M -5 -8.5 L -3 -10.5 M -5 -8.5 L -3 -6.5 M 5 -8.5 L 3 -10.5 M 5 -8.5 L 3 -6.5" fill="none" stroke="${BADGE_GREEN}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />`;

function badgeMarkup(kind, text, customTip) {
  const isCount = kind === "count" || kind === "pcount";
  const isSize = kind === "size" || kind === "pscale";
  const colour = isCount ? BADGE_PURPLE : BADGE_GREEN;
  const tip = customTip || (isCount ? "Clones" : String(text).endsWith("%") ? "Group size (%)" : "Size");
  return `<title>${tip}: click to type, drag left/right or scroll to change (Shift: coarser)</title>
    <circle r="${BADGE_RADIUS_PX}" fill="#1d2026" stroke="${colour}" stroke-width="2" />
    ${isSize ? SIZE_GLYPH : ""}
    <text y="${isSize ? 6 : 4.5}" text-anchor="middle" font-size="${isSize ? 10.5 : 11.5}" font-weight="600" fill="#e8eefc" font-family="system-ui, sans-serif" pointer-events="none">${text}</text>`;
}

function placeBadge(el, unit) {
  const x = Number(el.dataset.bx) + Number(el.dataset.bdx) * unit;
  const y = Number(el.dataset.by) + Number(el.dataset.bdy) * unit;
  el.setAttribute("transform", `translate(${x} ${y}) scale(${unit})`);
}

function appendValueBadges(svg) {
  const lead = getActiveLayer();
  if (!lead || layerIsHidden(state, lead)) return;
  const selected = getSelectedLayers();
  // A repeat group's handle sits on the pivot, where the pink Copies and Scale badges are: the
  // ball's own Scale (group anchor) and per-layer Count give way; a blend's Steps stays.
  const onPivot = !!selectedWholePivot() && !!handleRepeatGroup(selected); // (a parent group's ball keeps its own Scale badge)
  const kinds = ["count", "size"].filter((k) => badgeDisplay(k) && !(onPivot && (k === "size" || !selectedWholeBlend())));
  if (kinds.length === 0) return;
  const unit = svgUnitsPerPx(svg);
  const grouped = groupTransformActive(selected);
  // For a group the badges sit by the group ball, on the side away from its rotate knob.
  const ga = grouped ? groupAnchor(selected) : null;
  const p = ga ? { originX: ga.x - CENTER, originY: ga.y - CENTER } : placementOf(lead);
  // Away from the radius and rotate handles (which sit at the arc start, out along that
  // ray); a straight line's handles are on its ends, so its badges go to one side instead.
  const base = grouped ? ga.ang + 180 : lead.type === "straight" ? lead.angle + 90 : textIsStraight(lead) ? textWordRotation(lead) + 180 : (lead.radius > 0 ? visibleArc(lead).pieces[0][0] : 0) + 180;
  kinds.forEach((kind, i) => {
    const u = unitVector(kinds.length === 1 ? base : base + (i === 0 ? -BADGE_SPREAD_DEG : BADGE_SPREAD_DEG));
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "editor-only value-badge");
    g.dataset.badge = kind;
    g.dataset.bx = CENTER + p.originX;
    g.dataset.by = CENTER + p.originY;
    g.dataset.bdx = u.x * BADGE_DISTANCE_PX;
    g.dataset.bdy = u.y * BADGE_DISTANCE_PX;
    const disp = badgeDisplay(kind);
    g.innerHTML = badgeMarkup(kind, disp.text, disp.tip);
    placeBadge(g, unit);
    svg.appendChild(g);
  });
  positionBadgeEditor();
}

// Writes new values onto every selected layer that has the badge's field. `compute(layer, field)`
// returns the raw new value; it is clamped to the field's range and rounded. A burst of wheel
// notches is one undo step (opened by the first, closed after BADGE_BURST_MS of quiet); every
// typed edit is its own.
let badgeBurstOpen = false;
let badgeBurstTimer = null;
let badgeBurstRatios = new Map(); // locked shapes keep the proportions they had when the burst began

// `burst` is false for a typed value (its own undo step), true for wheel notches (one step per
// burst) or "drag" for a scrub (the drag pushes its one undo step itself, on its first change).
function applyBadgeValue(kind, compute, burst) {
  const proxy = kind === "size" ? groupScaleProxy() : null;
  if (proxy) {
    const field = badgeField(proxy, kind);
    const value = Math.min(field.max, Math.max(field.min, Math.round(compute(proxy, field))));
    if (value === Math.round(proxy.scale)) return;
    const api = badgeApi();
    const num = document.getElementById(api.scale.id + "Num");
    num.value = String(value);
    if (badgeInSm()) noteGesture(); // the Straight scale redraws at once: make it a draft while scrubbing
    applyGroupScale(api, num); // opens its own undo step when a new gesture starts
    if (burst === true) {
      clearTimeout(badgeBurstTimer);
      badgeBurstTimer = setTimeout(() => (api.scale.gesture = null), BADGE_BURST_MS);
    } else if (burst !== "drag") {
      api.scale.gesture = null;
    }
    return;
  }
  const pivotProxy = kind === "pscale" && !badgeInSm() ? pivotScaleProxy() : null;
  if (pivotProxy) {
    const field = badgeField(pivotProxy, kind);
    const value = Math.min(field.max, Math.max(field.min, Math.round(compute(pivotProxy, field))));
    if (value === Math.round(pivotProxy.scale)) return;
    applyPivotScale(pivotProxy.group, value, null); // opens its own undo step when a new gesture starts
    if (burst === true) {
      clearTimeout(badgeBurstTimer);
      badgeBurstTimer = setTimeout(() => (pivotScaleGesture = null), BADGE_BURST_MS);
    } else if (burst !== "drag") {
      pivotScaleGesture = null;
    }
    return;
  }
  const repeatProxy = kind === "pcount" && !badgeInSm() ? repeatCopiesProxy() : null;
  if (repeatProxy) {
    const field = badgeField(repeatProxy, kind);
    const value = Math.min(field.max, Math.max(field.min, Math.round(compute(repeatProxy, field))));
    if (value === repeatProxy.copies) return;
    if (burst === "drag") {
      if (badgeDrag && !badgeDrag.pushed) {
        badgeDrag.pushed = true;
        pushHistory();
      }
    } else if (burst) {
      if (!badgeBurstOpen) {
        badgeBurstOpen = true;
        pushHistory();
      }
      clearTimeout(badgeBurstTimer);
      badgeBurstTimer = setTimeout(() => (badgeBurstOpen = false), BADGE_BURST_MS);
    } else {
      pushHistory();
    }
    setRepeatCopies(repeatProxy.group, value);
    refreshControls();
    requestRender(!!burst);
    return;
  }
  const blendProxy = kind === "count" && !badgeInSm() ? blendStepsProxy() : null;
  if (blendProxy) {
    const field = badgeField(blendProxy, kind);
    const value = Math.min(field.max, Math.max(field.min, Math.round(compute(blendProxy, field))));
    if (value === blendProxy.steps) return;
    if (burst === "drag") {
      if (badgeDrag && !badgeDrag.pushed) {
        badgeDrag.pushed = true;
        pushHistory();
      }
    } else if (burst) {
      if (!badgeBurstOpen) {
        badgeBurstOpen = true;
        pushHistory();
      }
      clearTimeout(badgeBurstTimer);
      badgeBurstTimer = setTimeout(() => (badgeBurstOpen = false), BADGE_BURST_MS);
    } else {
      pushHistory();
    }
    setBlendSteps(blendProxy.group, value);
    refreshControls();
    requestRender(!!burst);
    return;
  }
  const changes = [];
  for (const l of badgeLayers(kind)) {
    const field = badgeField(l, kind);
    const value = Math.min(field.max, Math.max(field.min, Math.round(compute(l, field))));
    if (value !== l[field.key]) changes.push({ l, field, value });
  }
  if (changes.length === 0) return;
  if (burst === "drag") {
    if (badgeDrag && !badgeDrag.pushed) {
      badgeDrag.pushed = true;
      badgePush();
    }
  } else if (burst) {
    if (!badgeBurstOpen) {
      badgeBurstOpen = true;
      badgeBurstRatios = new Map();
      badgePush();
    }
    clearTimeout(badgeBurstTimer);
    badgeBurstTimer = setTimeout(() => (badgeBurstOpen = false), BADGE_BURST_MS);
  } else {
    badgePush();
  }
  for (const { l, field, value } of changes) {
    // A locked shape keeps its width:height ratio, like the sidebar's size slider.
    if (l.type === "shape" && field.key === "size" && l.lockRatio !== false) {
      let ratio = badgeBurstRatios.get(l.id);
      if (ratio === undefined) {
        ratio = l.size > 0 ? (l.sizeY != null ? l.sizeY : l.size) / l.size : 1;
        if (burst) badgeBurstRatios.set(l.id, ratio);
      }
      l.sizeY = Math.round(value * ratio);
    }
    l[field.key] = value;
  }
  badgeRefresh();
  requestRender(!!burst);
}

// Press and drag a badge left/right to scrub its value; a press that barely moves is a click and
// opens the typing box instead. The pointer is captured on the <svg> (render() rebuilds the badge
// on every move, so nothing can hold the badge itself) and each move is worked out from the
// values at drag start, so nothing drifts and the whole drag is one undo step.
const BADGE_SLOP_PX = 3;
const COUNT_PX_PER_STEP = 6;
let badgeDrag = null; // { kind, pointerId, x0, y0, base: Map(layer id -> value), moved, pushed }

function beginBadgeDrag(e, kind) {
  const svg = document.getElementById(badgeSvgId());
  const base = new Map();
  for (const l of badgeLayers(kind)) base.set(l.id, l[badgeField(l, kind).key]);
  badgeDrag = { kind, svg, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, base, moved: false, pushed: false };
  badgeBurstRatios = new Map();
  try { svg.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
}

function moveBadgeDrag(e) {
  const d = badgeDrag;
  const dx = e.clientX - d.x0;
  if (!d.moved) {
    if (Math.hypot(dx, e.clientY - d.y0) < BADGE_SLOP_PX) return;
    d.moved = true;
    d.svg.classList.add("badge-scrubbing");
  }
  const coarse = e.shiftKey;
  applyBadgeValue(d.kind, (l, field) => {
    const base = d.base.has(l.id) ? d.base.get(l.id) : l[field.key];
    if (d.kind === "count" || d.kind === "pcount") return base + Math.round(dx / COUNT_PX_PER_STEP) * (coarse ? 5 : 1);
    // Size moves in proportion to the value it starts from (a 300 asset changes faster than a
    // 10 px stroke); Shift is five times coarser and lands on multiples of 10.
    const v = base + dx * Math.max(1, base * 0.01) * (coarse ? 5 : 1);
    return coarse ? Math.round(v / 10) * 10 : v;
  }, "drag");
}

function endBadgeDrag(e) {
  const d = badgeDrag;
  if (!d) return;
  const svg = d.svg;
  badgeDrag = null;
  circleApi.scale.gesture = null; // a group-scale scrub ends with the drag
  smApi.scale.gesture = null;
  pivotScaleGesture = null;
  if (svg.hasPointerCapture(d.pointerId)) svg.releasePointerCapture(d.pointerId);
  svg.classList.remove("badge-scrubbing");
  if (!d.moved && e.type === "pointerup") openBadgeEditor(d.kind);
}

let badgeEditor = null; // { kind, input } while a value is being typed

function positionBadgeEditor() {
  if (!badgeEditor) return;
  const badge = document.querySelector(`#${badgeEditor.svgId} [data-badge="${badgeEditor.kind}"]`);
  if (!badge) return;
  const r = badge.getBoundingClientRect();
  badgeEditor.input.style.left = `${r.left + r.width / 2 - 30}px`;
  badgeEditor.input.style.top = `${r.top + r.height / 2 - 13}px`;
}

function closeBadgeEditor(commit) {
  const ed = badgeEditor;
  if (!ed) return;
  badgeEditor = null;
  const text = ed.input.value;
  ed.input.remove();
  if (!commit) return;
  const v = evaluateNumericExpression(text);
  if (v !== null && Number.isFinite(v)) applyBadgeValue(ed.kind, () => v, false);
}

function openBadgeEditor(kind) {
  closeBadgeEditor(true);
  const disp = badgeDisplay(kind);
  if (!disp) return;
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "numeric";
  input.className = "badge-editor";
  input.setAttribute("aria-label", kind === "count" ? "Clone count" : kind === "pcount" ? "Repeat copies" : kind === "pscale" ? "Scale about the pivot (%)" : "Size");
  input.value = disp.mixed ? "" : String(disp.value);
  document.body.appendChild(input);
  badgeEditor = { kind, input, svgId: badgeSvgId() };
  positionBadgeEditor();
  input.addEventListener("keydown", (e) => {
    e.stopPropagation(); // typing must not reach the app's shortcuts
    if (e.key === "Enter") closeBadgeEditor(true);
    else if (e.key === "Escape") closeBadgeEditor(false);
  });
  // Clicking elsewhere keeps what was typed (the guard ignores the blur that removal causes).
  input.addEventListener("blur", () => {
    if (badgeEditor && badgeEditor.input === input) closeBadgeEditor(true);
  });
  requestAnimationFrame(() => {
    input.focus();
    input.select();
  });
}

// Scroll over a badge: +1 per notch, +10 with Shift (a browser may report the shifted wheel
// as horizontal). Handled here and stopped, so it neither scrolls the preview nor zooms;
// Ctrl/Alt + scroll still zoom as everywhere.
for (const wheelSvgId of ["canvas", "tileCanvas"]) document.getElementById(wheelSvgId).addEventListener(
  "wheel",
  (e) => {
    const badge = e.target.closest && e.target.closest("[data-badge]");
    if (!badge || e.ctrlKey || e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    const dy = e.deltaY || e.deltaX;
    if (!dy) return;
    const step = (e.shiftKey ? 10 : 1) * (dy < 0 ? 1 : -1);
    applyBadgeValue(badge.dataset.badge, (l, field) => l[field.key] + step, true);
  },
  { passive: false }
);

// Zooming changes how big a screen px is in canvas units without rebuilding the SVG, so
// the handles are re-scaled in place.
function rescaleHandles() {
  const svg = document.getElementById("canvas");
  const unit = svgUnitsPerPx(svg);
  svg.querySelectorAll(".layer-handle").forEach((h) => {
    h.setAttribute("transform", `translate(${h.dataset.hx} ${h.dataset.hy}) rotate(${h.dataset.hrot}) scale(${unit})`);
  });
  svg.querySelectorAll(".origin-handle").forEach((h) => {
    const m = /translate\(([^)]*)\)/.exec(h.getAttribute("transform"));
    if (m) h.setAttribute("transform", `translate(${m[1]}) scale(${unit})`);
  });
  svg.querySelectorAll(".repeat-pivot-handle").forEach((h) => {
    const m = /translate\(([^)]*)\)/.exec(h.getAttribute("transform"));
    if (m) h.setAttribute("transform", `translate(${m[1]}) scale(${unit})`);
  });
  svg.querySelectorAll(".value-badge").forEach((b) => placeBadge(b, unit));
  if (currentMode !== "circle") {
    // the Straight tile's handles and badges follow the zoom the same way
    const tile = document.getElementById("tileCanvas");
    const tu = svgUnitsPerPx(tile);
    tile.querySelectorAll(".layer-handle").forEach((h) => {
      h.setAttribute("transform", `translate(${h.dataset.hx} ${h.dataset.hy}) rotate(${h.dataset.hrot}) scale(${tu})`);
    });
    tile.querySelectorAll(".origin-handle").forEach((h) => {
      const m = /translate\(([^)]*)\)/.exec(h.getAttribute("transform"));
      if (m) h.setAttribute("transform", `translate(${m[1]}) scale(${tu})`);
    });
    tile.querySelectorAll(".value-badge").forEach((b) => placeBadge(b, tu));
  }
  positionBadgeEditor();
}

// --- Draft mode and render coalescing ---
// While a gesture is running (a handle, badge, pivot or origin drag, a slider or scrub, a wheel
// burst) every redraw is a DRAFT: plain vector strokes (roughness counts as 0, see
// effectiveRoughness), layer masks and mask groups are not applied (the mask itself shows faint), a bent asset or shape whose bitmap is not already cached is drawn flat,
// and the Straight preview is not rebuilt. About DRAFT_END_MS after the last gesture signal, and
// only once the pointer is up, endDraft() redraws once at full quality. Anything added later that
// is expensive to draw (an art brush, say) should check `drafting` / effectiveRoughness() too.
const DRAFT_END_MS = 150;
let drafting = false;
let straightStale = false; // the Straight preview was skipped by a draft render
let straightPreviewOn = true; // the "Show Straight preview" toggle (Ring mode); remembered in localStorage, not in projects
let draftTimer = null;
let pointerIsDown = false;
let renderQueued = false;
const DRAFT_MASK_OPACITY = 0.3; // a mask layer or mask group drawn plain but faint while dragging (masks are skipped in a draft)

function effectiveRoughness() {
  return drafting || brushOn(state.brush) ? 0 : state.roughness; // an art brush replaces roughness (shapes then draw plain)
}

// Called by gesture handlers: starts (or extends) draft mode.
function noteGesture() {
  drafting = true;
  clearTimeout(draftTimer);
  draftTimer = setTimeout(draftTimerFired, DRAFT_END_MS);
}

function draftTimerFired() {
  if (pointerIsDown) {
    draftTimer = setTimeout(draftTimerFired, DRAFT_END_MS); // still holding the pointer: stay in draft
    return;
  }
  endDraft();
}

// Leave draft mode without drawing (exports call this, then render themselves).
function settleDraft() {
  drafting = false;
  clearTimeout(draftTimer);
  draftTimer = null;
  renderQueued = false;
}

function renderCurrentMode() {
  if (currentMode === "circle") render();
  else smRender();
}

function endDraft() {
  if (!drafting) return;
  settleDraft();
  renderCurrentMode();
}

// Schedules ONE render per animation frame. `gesture`: true = this is part of a gesture (draft),
// false = never draft, omitted = draft while the pointer is down. Use render() itself when the DOM
// is needed straight afterwards.
function requestRender(gesture) {
  if (gesture === undefined ? pointerIsDown : gesture) noteGesture();
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    if (renderQueued) renderCurrentMode();
  });
}

window.addEventListener("pointerdown", () => (pointerIsDown = true), true);
const pointerUpHandler = () => {
  pointerIsDown = false;
  if (drafting) {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(draftTimerFired, DRAFT_END_MS);
  }
};
window.addEventListener("pointerup", pointerUpHandler, true);
window.addEventListener("pointercancel", pointerUpHandler, true);
window.addEventListener("blur", pointerUpHandler);

function render() {
  const svg = document.getElementById("canvas");
  // Read what layout is needed BEFORE the drawing is rebuilt (cheap: layout is clean here); the
  // rebuild itself then never forces a layout. See renderReads, syncStraightPreviewToRing.
  const ctm = svg.getScreenCTM();
  renderReads = { unit: 1 / (ctm && ctm.a > 0 ? ctm.a : 0.2), ringW: svg.getBoundingClientRect().width };
  try {
    renderCircle(svg);
  } finally {
    renderReads = null;
  }
}

function renderCircle(svg) {
  renderQueued = false; // a synchronous render satisfies any queued one
  layerMaskSeq = 0; // mask ids restart every render, so the same design always makes the same SVG
  curBrush = state.brush;
  svg.innerHTML = "";
  const rough = effectiveRoughness();
  const blendRendered = blendRenderLayers(state); // built once, handed to renderStraight below

  // Everything actual-artwork goes into one wrapper so the global mask (if any) can
  // apply once to the whole composition, without touching the editor-only indicator/seam
  // guide appended after it below (masking those would just be confusing).
  const content = document.createElementNS(SVG_NS, "g");
  const groupCursor = { id: null, el: null };
  const maskRecs = []; // visible mask layers (see "Layer masks")

  for (const layer of blendRendered.list) {
    const layerG = document.createElementNS(SVG_NS, "g");
    layerG.dataset.layerId = layer.id;
    tagBlendEl(layerG, layer);
    layerG.classList.add("layer-hit");
    layerG.setAttribute("opacity", (layer.opacity != null ? layer.opacity : 100) / 100);
    const parent = layerParentFor(state, content, layer, groupCursor);

    if (layerIsHidden(state, layer)) {
      // Nothing to draw, but keep the (empty) <g> so layer order/indexing stays
      // consistent with the layers array — same reasoning as every other layer type.
      parent.appendChild(layerG);
      continue;
    }

    // Everything below is built around CENTER; a non-zero origin just shifts the whole
    // layer, so spin, arcs and copies all turn about the layer's own centre for free.
    // Skipped at 0,0 so an unmoved layer's markup is unchanged.
    const place = placementOf(layer);
    let g = layerG;
    if (place.originX || place.originY) {
      g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("transform", `translate(${place.originX} ${place.originY})`);
      layerG.appendChild(g);
    }

    if (layer.type === "ring") {
      drawRing(g, layer, rough);
    } else if (layer.type === "text") {
      drawRingText(g, layer);
    } else if (layer.type === "motif") {
      // imageEl can briefly be missing right after loading a saved project — it isn't
      // part of the file (see snapshotLayers) and gets reloaded from imageDataUrl
      // asynchronously, so bend falls back to flat for the instant before that finishes
      // rather than handing a not-yet-loaded image to canvas drawImage.
      // While drafting, a bend whose bitmap is not cached yet is drawn flat (no raster pass).
      if (!layer.bend || !layer.imageDataUrl || !layer.imageEl || (drafting && !bentImageCached(layer))) {
        drawMotifFlat(g, layer, distributeAngles(layer));
      } else {
        // Bend is pre-rendered once per layer into a single seamless bitmap (see
        // getBentImage) and then every copy places that SAME bitmap rigidly, exactly
        // like the flat case above — the curve only needs computing once. Follow
        // ring / Rotation still apply on top via item.rotation, same as the flat case.
        // Alternate flip needs a SECOND bitmap (flip changes which pixels land where
        // during the bend warp itself, not just a wrapper transform), reused the same
        // rigid way for every odd-indexed copy.
        const bent = getBentImage(layer);
        const bentAlt = layer.alternateFlip ? getBentImage(layer, !layer.flip) : null;

        // Same <defs>/<use> sharing as drawMotifFlat — each bent bitmap is defined once
        // regardless of how many copies (count) reuse it.
        const defs = document.createElementNS(SVG_NS, "defs");
        const defineBent = (b, defId) => {
          const img = document.createElementNS(SVG_NS, "image");
          img.setAttribute("id", defId);
          img.setAttribute("href", b.url);
          img.setAttribute("x", -b.offsetX);
          img.setAttribute("y", -b.offsetY);
          img.setAttribute("width", b.width);
          img.setAttribute("height", b.height);
          defs.appendChild(img);
        };
        const bentDefId = `bent-src-${layer.id}`;
        const bentAltDefId = `bent-alt-src-${layer.id}`;
        defineBent(bent, bentDefId);
        if (bentAlt) defineBent(bentAlt, bentAltDefId);
        g.appendChild(defs);

        for (const item of distributeAngles(layer)) {
          const useAlt = bentAlt && item.index % 2 === 1;
          const itemG = document.createElementNS(SVG_NS, "g");
          itemG.setAttribute("transform", `translate(${item.x} ${item.y}) rotate(${item.rotation})`);
          const use = document.createElementNS(SVG_NS, "use");
          use.setAttribute("href", `#${useAlt ? bentAltDefId : bentDefId}`);
          itemG.appendChild(use);
          g.appendChild(itemG);
        }
      }
    } else if (layer.type === "line") {
      drawLine(g, layer, distributeAngles(layer), rough);
    } else if (layer.type === "straight") {
      drawStraightLine(g, layer, rough);
    } else if (layer.type === "shape") {
      if (!layer.bend || (drafting && !bentShapeCached(layer))) {
        drawShape(g, layer, distributeAngles(layer), rough);
      } else {
        // Same <defs>/<use> sharing as the bent-motif path above: the bent bitmap is
        // rendered once per layer and every copy just places that same image rigidly.
        const bent = getBentShapeImage(layer);
        const defs = document.createElementNS(SVG_NS, "defs");
        const img = document.createElementNS(SVG_NS, "image");
        const defId = `bent-shape-src-${layer.id}`;
        img.setAttribute("id", defId);
        img.setAttribute("href", bent.url);
        img.setAttribute("x", -bent.offsetX);
        img.setAttribute("y", -bent.offsetY);
        img.setAttribute("width", bent.width);
        img.setAttribute("height", bent.height);
        defs.appendChild(img);
        g.appendChild(defs);

        for (const item of distributeAngles(layer)) {
          const itemG = document.createElementNS(SVG_NS, "g");
          // Same flip composition as the flat path in drawShape — a bent shape is still
          // placed rigidly, so flipping is just a wrapper scale here too.
          const isFlippedV = layer.alternateFlip ? (item.index % 2 === 1) !== !!layer.flip : !!layer.flip;
          const sx = layer.flipHorizontal ? -1 : 1;
          const sy = isFlippedV ? -1 : 1;
          const scalePart = sx !== 1 || sy !== 1 ? ` scale(${sx},${sy})` : "";
          itemG.setAttribute("transform", `translate(${item.x} ${item.y}) rotate(${item.rotation})${flipOffsetPart(layer, isFlippedV)}${scalePart}`);
          const use = document.createElementNS(SVG_NS, "use");
          use.setAttribute("href", `#${defId}`);
          itemG.appendChild(use);
          g.appendChild(itemG);
        }
      }
    }

    const firstIdx = parent.childNodes.length;
    parent.appendChild(layerG);
    appendMirrorTwins(parent, layerG, layer, place.mirror);
    if (layer.mask && layerIsActiveMask(state, layer)) {
      // Draft (a gesture is running): no cut at all, the mask layer is only shown faintly where it is; the
      // full masked result is drawn when the gesture ends.
      if (drafting) layerG.setAttribute("opacity", ((layer.opacity != null ? layer.opacity : 100) / 100) * DRAFT_MASK_OPACITY);
      else maskRecs.push({ layer, parent, els: Array.from(parent.childNodes).slice(firstIdx) });
    }
  }

  for (const g of state.groups) {
    if (!groupIsActiveMask(state, g)) continue;
    for (const wrap of content.querySelectorAll(`g[data-group-id="${g.id}"]`)) {
      if (drafting) wrap.setAttribute("opacity", DRAFT_MASK_OPACITY);
      else maskRecs.push({ group: g, parent: wrap.parentNode, els: [wrap] });
    }
  }
  const maskGhosts = applyLayerMasks(maskRecs);
  circleMaskSeqEnd = layerMaskSeq;
  applyGlobalMask(content, state.mask, CANVAS_SIZE, CANVAS_SIZE, "circle", INFINITE_MASK_EXTENT);
  svg.appendChild(content);
  scheduleDesignBox(content); // measured later (getBBox forces a layout of the whole drawing)
  if (maskGhosts) { svg.appendChild(maskGhosts); updateMaskOutlines(); }

  // The Straight preview is a second full rebuild; while a gesture is running it is left as it
  // was and redone with the final full render (see endDraft).
  if (!straightPreviewOn) straightStale = false; // preview hidden: not rendered at all (its export button renders on demand)
  else if (drafting) straightStale = true;
  else {
    renderStraight(blendRendered.list);
    straightStale = false;
  }

  const active = getActiveLayer();
  // (a straight line has no ring to outline; its end handles show where it is instead)
  if (active && active.type !== "straight") {
    const indicator = document.createElementNS(SVG_NS, "circle");
    const activePlace = placementOf(active);
    indicator.setAttribute("cx", CENTER + activePlace.originX);
    indicator.setAttribute("cy", CENTER + activePlace.originY);
    indicator.setAttribute("r", active.radius);
    indicator.setAttribute("fill", "none");
    indicator.setAttribute("stroke", "#4f8cff");
    indicator.setAttribute("stroke-width", 4);
    indicator.setAttribute("stroke-dasharray", "24 16");
    indicator.setAttribute("class", "editor-only");
    indicator.setAttribute("pointer-events", "none");
    svg.appendChild(indicator);
  }

  // Seam guide: angle=0 (straight up from center) is the point distributeStraight()
  // centers the unrolled strip on, so this line marks, right on the ring editor, exactly
  // which point of the ring becomes the middle of the Straight preview. Deliberately
  // overshoots way past the top edge of this SVG's own viewBox — combined with the
  // `overflow: visible` on svg#canvas, and the fact this artboard is later in the DOM
  // than the Straight preview one above it (so it paints on top), the overshoot bleeds
  // up through the gap and visually through the Straight preview panel itself.
  const seam = document.createElementNS(SVG_NS, "line");
  seam.setAttribute("x1", CENTER);
  seam.setAttribute("y1", CENTER);
  seam.setAttribute("x2", CENTER);
  seam.setAttribute("y2", -3 * CANVAS_SIZE);
  seam.setAttribute("class", "editor-only");
  seam.setAttribute("stroke", "#8a8a92");
  seam.setAttribute("stroke-width", 3);
  seam.setAttribute("stroke-dasharray", "18 12");
  seam.setAttribute("pointer-events", "none");
  svg.appendChild(seam);

  const cross = document.createElementNS(SVG_NS, "g");
  cross.setAttribute("class", "editor-only");
  cross.setAttribute("stroke", "#bbb");
  cross.setAttribute("stroke-width", 4);
  cross.innerHTML = `<line x1="${CENTER - 32}" y1="${CENTER}" x2="${CENTER + 32}" y2="${CENTER}" />
    <line x1="${CENTER}" y1="${CENTER - 32}" x2="${CENTER}" y2="${CENTER + 32}" />`;
  svg.appendChild(cross);

  // Beneath the handles, so a badge never covers one; and under the origin handle: where a
  // ray starts at the origin, that one stays grabbable.
  appendValueBadges(svg);
  appendLayerHandles(svg);
  appendOriginHandles(svg);
  appendRepeatPivotHandle(svg); // last = on top of every other handle
}

// Click-to-select: delegated once (not re-added on every render, since render() only
// clears/rebuilds the SVG's children, not the SVG element itself) so clicking any
// rendered piece of a layer selects that layer in the sidebar, same as clicking its
// row in the layer list.
//
// Listens on pointerdown, not click: a "click" only fires if the element under the
// pointer at mousedown is still there (and still in roughly the same place) at mouseup,
// and while a layer is animating, render() replaces every element with a fresh one on
// every single frame — up to 60 times a second. That made real clicks intermittently
// get silently dropped by the browser (the original mousedown target had already been
// torn down and replaced by the time mouseup happened) purely depending on animation
// timing. pointerdown resolves its target immediately on press, in the same frame, so
// there's no gap for a re-render to land in — selection is instant either way, and this
// canvas has no drag gesture that would need to distinguish press-and-release from
// press-and-drag.
//
// When several layers overlap at the click point, a single hit-test only ever finds
// the topmost one (whatever e.target resolves to) — clicking again could never reach
// anything stacked underneath. elementsFromPoint returns EVERY element at that point,
// topmost first, so walking that whole list (not just e.target) recovers the full
// stack; each factory below then remembers which stack it last resolved (by the set of
// layer ids in it, not raw pixel position, since a real click never lands on the exact
// same pixel twice) and, on a repeat click into the same stack, steps to the next layer
// down instead of re-selecting the top one — wrapping back to the top once every layer
// in the stack has had a turn. A click into a DIFFERENT stack (or empty space) always
// starts fresh from the top. Circle and Straight mode each get their own independent
// cycler via this factory, purely so a coincidental id clash between the two modes'
// otherwise-independent id counters can never make one mode's click cycling jump
// because of something clicked in the other.
function makeLayerClickCycler(getTarget) {
  let lastKey = "";
  let lastIndex = -1;
  let lastTime = -1e9;
  let lastX = 0;
  let lastY = 0;
  // The stack of single-layer ids under the pointer, topmost first (a Repeat copy or a Blend in-between
  // resolves to the layer it was made from; a mask layer picks as itself). A group is reached with Shift+click
  // (see shiftSelectGroup).
  const stack = (clientX, clientY) => {
    const target = getTarget();
    const ids = [];
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      const g = el.closest("g[data-layer-id]");
      if (!g) continue;
      const id = g.dataset.repeatSrc != null ? Number(g.dataset.repeatSrc) : g.dataset.blendStart != null ? Number(g.dataset.blendStart) : Number(g.dataset.layerId);
      if (!ids.includes(id)) ids.push(id);
    }
    return ids;
  };
  // `topOnly` (a Ctrl+click, which toggles in the selection) takes the front single layer instead of
  // stepping down the stack. A second press within 350 ms and 6 px of the last one is a DOUBLE click (the
  // browser's own dblclick event is lost because selecting rebuilds the drawing): it picks the front layer
  // again. The press time is also kept per pick, so a slower repeat click on the same spot cycles down the stack.
  const pick = (clientX, clientY, topOnly = false) => {
    const now = performance.now();
    if (!topOnly && now - lastTime < 350 && Math.hypot(clientX - lastX, clientY - lastY) < 6) {
      const one = stack(clientX, clientY);
      lastTime = -1e9;
      if (one.length) return one[0];
    }
    const ids = stack(clientX, clientY);
    if (ids.length === 0) {
      lastKey = "";
      lastIndex = -1;
      return null;
    }
    const key = ids.join(",");
    if (key === lastKey && !topOnly) lastIndex = (lastIndex + 1) % ids.length;
    else lastIndex = 0;
    lastKey = key;
    lastTime = now;
    lastX = clientX;
    lastY = clientY;
    return ids[lastIndex];
  };
  // Double click: the front single layer under the pointer (null on empty space).
  pick.drill = (clientX, clientY) => {
    const ids = stack(clientX, clientY);
    return ids.length ? ids[0] : null;
  };
  // Every single layer under the pointer, topmost first.
  pick.all = (clientX, clientY) => stack(clientX, clientY);
  return pick;
}

const pickCircleClickLayer = makeLayerClickCycler(() => state);

// --- Origin drag ---
// render() throws away and rebuilds every SVG child on each animation frame, including the
// handle being dragged, so nothing can hold on to the handle itself: the pointer is
// captured on the <svg> element (which survives) and each move re-derives everything from
// the numbers stored at drag start. One undo entry is pushed on the first real movement,
// so a plain click on the handle changes nothing and costs no history.
const ORIGIN_SNAP_PX = 6;
let originDrag = null;

function clientToSvgPoint(svg, clientX, clientY) {
  const p = new DOMPoint(clientX, clientY).matrixTransform(svg.getScreenCTM().inverse());
  return { x: p.x, y: p.y };
}

function moveOriginDrag(e) {
  const svg = document.getElementById("canvas");
  const drag = originDrag;
  const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
  let dx = pt.x - drag.start.x;
  let dy = pt.y - drag.start.y;
  if (e.shiftKey) {
    if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
    else dx = 0;
  }
  // Snap the ACTIVE layer onto the centre line, and shift the rest of the selection by
  // that same snapped delta so they stay in formation.
  const snapUnits = ORIGIN_SNAP_PX / svg.getScreenCTM().a;
  // (dragging the group pivot snaps the pivot itself instead)
  const lead = drag.pivot ? { x: drag.pivot.x - CENTER, y: drag.pivot.y - CENTER } : drag.origins.get(state.activeLayerId) || [...drag.origins.values()][0];
  if (Math.abs(lead.x + dx) < snapUnits) dx = -lead.x;
  if (Math.abs(lead.y + dy) < snapUnits) dy = -lead.y;
  dx = Math.round(dx);
  dy = Math.round(dy);
  if (!drag.moved) {
    if (dx === 0 && dy === 0) return;
    drag.moved = true;
    pushHistory();
  }
  if (drag.alt && drag.wholeG) {
    // Alt+drag: only the group's stored origin moves, the members stay
    drag.wholeG.originX = drag.alt.x + dx;
    drag.wholeG.originY = drag.alt.y + dy;
    refreshControls();
    requestRender(true);
    return;
  }
  for (const layer of getSelectedLayers()) {
    const o = drag.origins.get(layer.id);
    if (!o) continue;
    layer.originX = o.x + dx;
    layer.originY = o.y + dy;
  }
  for (const r of drag.gorig || []) {
    // groups wholly inside the selection carry their stored origins along
    r.g.originX = r.x + dx;
    r.g.originY = r.y + dy;
  }
  for (const r of drag.reps || []) {
    // a whole repeat group in the selection moves rigidly: members (above) and its pivot
    pivotOf(r.g).pivotX = r.x + dx;
    pivotOf(r.g).pivotY = r.y + dy;
  }
  refreshControls();
  requestRender(true);
}

function endOriginDrag(e) {
  if (!originDrag) return;
  const svg = document.getElementById("canvas");
  if (svg.hasPointerCapture(originDrag.pointerId)) svg.releasePointerCapture(originDrag.pointerId);
  originDrag = null;
}

// --- Radius / rotate / end-point handle drags ---
// Same shape as the origin drag: the pointer is captured on the <svg>, every move re-derives
// the result from the values stored at drag start (so rounding never accumulates), and one
// undo entry is pushed on the first real change. The sidebar fields are refreshed on every
// move, and a small readout follows the pointer (a plain DOM element, so it is never part
// of the SVG that render() rebuilds and never exported).
let handleDrag = null;

function rotateKeyOf(layer) {
  if (textIsStraight(layer)) return "wordRotation"; // straight text turns as a whole about its origin
  return layer.type === "ring" ? "arcStart" : layer.type === "straight" ? "angle" : "startAngle";
}

function wrapDegrees(deg) {
  return ((deg % 360) + 360) % 360;
}

function showDragReadout(e, text) {
  let el = document.getElementById("dragReadout");
  if (!el) {
    el = document.createElement("div");
    el.id = "dragReadout";
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.left = `${e.clientX + 16}px`;
  el.style.top = `${e.clientY + 16}px`;
  el.hidden = false;
}

function beginHandleDrag(e, kind, layerId) {
  const lead = state.layers.find((l) => l.id === layerId);
  if (!lead) return;
  const svg = document.getElementById("canvas");
  const p = placementOf(lead);
  const base = new Map();
  for (const l of getSelectedLayers()) {
    const rk = rotateKeyOf(l);
    base.set(l.id, {
      radius: l.radius,
      rot: l[rk] ?? 0,
      rotation: l.rotation,
      angle: l.angle, length: l.length, offset: l.offset,
      originX: placementOf(l).originX,
      originY: placementOf(l).originY,
    });
  }
  const origin = { x: CENTER + p.originX, y: CENTER + p.originY };
  // Several layers rotate as one rigid group about the centre of their origins; a single
  // layer (or layers sharing one origin) just turns about its own.
  const groupMode = kind === "grouprotate" || kind === "groupradius" || base.size > 1;
  let pivot = origin;
  const wholeG = groupMode ? selectedWholeGroup(state) : null; // a whole group turns/measures about its stored origin
  const swing = base.size > 1 || !!wholeG;
  if (swing) pivot = selectionPivot(getSelectedLayers());
  let reps = base.size > 1 ? anchorRepeatGroups(getSelectedLayers()).map((g) => ({ g, x: pivotOf(g).pivotX, y: pivotOf(g).pivotY })) : [];
  // A whole repeat group turns about its own pivot (which stays put); pivots nested inside swing.
  const repeatG = kind === "grouprotate" ? handleRepeatGroup() : null;
  if (repeatG) {
    pivot = { x: CENTER + pivotOf(repeatG).pivotX, y: CENTER + pivotOf(repeatG).pivotY };
    reps = handlePivotGroups(repeatG, false);
  }
  // The group radius ball measures from the pivot, like its rotate knob turns about it.
  const ringOrigin = kind === "groupradius" ? pivot : origin;
  handleDrag = {
    kind,
    groupMode,
    pointerId: e.pointerId,
    leadId: lead.id,
    repeatG: !!repeatG,
    swing,
    gorig: groupMode ? carriedOrigins(getSelectedLayers()) : [],
    start: clientToSvgPoint(svg, e.clientX, e.clientY),
    origin: ringOrigin,
    pivot,
    reps,
    base,
    moved: false,
  };
  svg.setPointerCapture(e.pointerId);
}

function moveHandleDrag(e) {
  const d = handleDrag;
  const svg = document.getElementById("canvas");
  const lead = state.layers.find((l) => l.id === d.leadId);
  if (!lead) return;
  const pt = clientToSvgPoint(svg, e.clientX, e.clientY);
  const targets = getSelectedLayers();
  let readout = "";

  if (d.kind === "radius" || d.kind === "groupradius") {
    const rings = targets.filter((l) => d.base.get(l.id) && l.radius != null && !textIsStraight(l));
    if (rings.length === 0) return;
    const dist = (q) => Math.hypot(q.x - d.origin.x, q.y - d.origin.y);
    let delta = dist(pt) - dist(d.start);
    const r0 = d.base.get(lead.id).radius;
    delta = e.shiftKey ? Math.round((r0 + delta) / HANDLE_SNAP_RADIUS) * HANDLE_SNAP_RADIUS - r0 : Math.round(delta);
    // One shared delta, held back as a whole so the smallest/largest layer stops at the limit
    // without the others drifting out of step.
    delta = Math.max(delta, RADIUS_MIN - Math.min(...rings.map((l) => d.base.get(l.id).radius)));
    delta = Math.min(delta, RADIUS_MAX - Math.max(...rings.map((l) => d.base.get(l.id).radius)));
    if (!d.moved) {
      if (delta === 0) return;
      d.moved = true;
      pushHistory();
    }
    for (const l of rings) l.radius = d.base.get(l.id).radius + delta;
    readout = `r ${lead.radius}`;
  } else if (d.kind === "rotate" || d.kind === "grouprotate") {
    const angleOf = (q) => (Math.atan2(q.x - d.pivot.x, -(q.y - d.pivot.y)) * 180) / Math.PI;
    let delta = angleOf(pt) - angleOf(d.start);
    const v0 = d.kind === "grouprotate" ? 0 : d.base.get(lead.id).rot; // the group knob snaps the turn itself
    delta = e.shiftKey ? Math.round((v0 + delta) / HANDLE_SNAP_DEG) * HANDLE_SNAP_DEG - v0 : Math.round(delta);
    if (!d.moved) {
      if (wrapDegrees(delta) === 0) return;
      d.moved = true;
      pushHistory();
    }
    // Each layer's angle turns by delta and, with several selected, its origin swings round the
    // pivot by the same amount (clockwise, like the angles). Origins go to 0.01 so turning
    // the group back and forth never drifts.
    const rad = (delta * Math.PI) / 180;
    const cos = Math.cos(rad), sin = Math.sin(rad);
    const round2 = (v) => Math.round(v * 100) / 100 || 0; // (|| 0 keeps -0 out)
    for (const l of targets) {
      const b = d.base.get(l.id);
      if (!b) continue;
      l[rotateKeyOf(l)] = wrapDegrees(b.rot + delta);
      // Items that don't follow the ring keep their own orientation when only the ring turns,
      // but a group turns as one rigid piece, so they turn with it too.
      if (d.groupMode && l.followRing === false && l.type !== "text" && typeof b.rotation === "number") {
        l.rotation = round2(wrapDegrees(b.rotation + delta));
      }
      if (d.swing || d.repeatG) {
        const rx = CENTER + b.originX - d.pivot.x, ry = CENTER + b.originY - d.pivot.y;
        l.originX = round2(d.pivot.x + rx * cos - ry * sin - CENTER);
        l.originY = round2(d.pivot.y + rx * sin + ry * cos - CENTER);
      }
    }
    for (const r of d.gorig || []) {
      // groups wholly inside the selection: their stored origins swing with their members
      const rx = CENTER + r.x - d.pivot.x, ry = CENTER + r.y - d.pivot.y;
      r.g.originX = round2(d.pivot.x + rx * cos - ry * sin - CENTER);
      r.g.originY = round2(d.pivot.y + rx * sin + ry * cos - CENTER);
    }
    for (const r of d.reps || []) {
      // a whole repeat group in the selection turns as one point: its pivot swings with the rest
      const rx = CENTER + r.x - d.pivot.x, ry = CENTER + r.y - d.pivot.y;
      pivotOf(r.g).pivotX = round2(d.pivot.x + rx * cos - ry * sin - CENTER);
      pivotOf(r.g).pivotY = round2(d.pivot.y + rx * sin + ry * cos - CENTER);
    }
    readout = d.kind === "grouprotate" ? `${delta > 0 ? "+" : ""}${delta}°` : `${lead[rotateKeyOf(lead)]}°`;
  } else {
    // end1 / end2: only the layer whose end was grabbed changes.
    const b = d.base.get(lead.id);
    const o0 = { x: CENTER + b.originX, y: CENTER + b.originY };
    // Back into the line's own, unspun frame (relative to its origin).
    const spin = (-layerSpin(lead) * Math.PI) / 180;
    const rx = pt.x - o0.x, ry = pt.y - o0.y;
    const v = { x: rx * Math.cos(spin) - ry * Math.sin(spin), y: rx * Math.sin(spin) + ry * Math.cos(spin) };
    const dir0 = unitVector(b.angle);
    const grabbed2 = d.kind === "end2";
    let p1, p2;
    if (e.altKey) {
      // symmetric about the origin
      p1 = grabbed2 ? { x: -v.x, y: -v.y } : v;
      p2 = grabbed2 ? v : { x: -v.x, y: -v.y };
    } else {
      const t = b.offset + (grabbed2 ? -1 : 1) * (b.length / 2);
      const fixed = { x: dir0.x * t, y: dir0.y * t };
      p1 = grabbed2 ? fixed : v;
      p2 = grabbed2 ? v : fixed;
    }
    let len = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
    let ang = (Math.atan2(p2.x - p1.x, -(p2.y - p1.y)) * 180) / Math.PI;
    if (e.shiftKey) {
      ang = Math.round(ang / HANDLE_SNAP_DEG) * HANDLE_SNAP_DEG;
      const dd = unitVector(ang);
      if (e.altKey) {
        p2 = { x: (dd.x * len) / 2, y: (dd.y * len) / 2 };
        p1 = { x: -p2.x, y: -p2.y };
      } else if (grabbed2) {
        p2 = { x: p1.x + dd.x * len, y: p1.y + dd.y * len };
      } else {
        p1 = { x: p2.x - dd.x * len, y: p2.y - dd.y * len };
      }
    }
    ang = Math.round(wrapDegrees(ang) * 100) / 100;
    len = Math.round(len * 10) / 10;
    const dir = unitVector(ang);
    // The origin keeps its place along the line (a ray stays a ray, a centred line stays
    // centred) and follows the line when it moves; Alt keeps it where it is.
    const offset = e.altKey ? 0 : Math.round(((b.length ? b.offset / b.length : 0) * len) * 10) / 10;
    const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
    const ox = e.altKey ? o0.x : o0.x + mid.x - dir.x * offset;
    const oy = e.altKey ? o0.y : o0.y + mid.y - dir.y * offset;
    if (!d.moved) {
      if (ang === b.angle && len === b.length && offset === b.offset && ox === o0.x && oy === o0.y) return;
      d.moved = true;
      pushHistory();
    }
    lead.angle = ang;
    lead.length = len;
    lead.offset = offset;
    lead.originX = Math.round((ox - CENTER) * 10) / 10;
    lead.originY = Math.round((oy - CENTER) * 10) / 10;
    readout = `${ang}° · ${len}`;
  }
  showDragReadout(e, readout);
  refreshControls();
  requestRender(true);
}

function endHandleDrag(e) {
  if (!handleDrag) return;
  const svg = document.getElementById("canvas");
  if (svg.hasPointerCapture(handleDrag.pointerId)) svg.releasePointerCapture(handleDrag.pointerId);
  handleDrag = null;
  const el = document.getElementById("dragReadout");
  if (el) el.hidden = true;
}

document.getElementById("canvas").addEventListener("pointermove", (e) => {
  if (badgeDrag && e.pointerId === badgeDrag.pointerId) moveBadgeDrag(e);
  else if (originDrag && e.pointerId === originDrag.pointerId) moveOriginDrag(e);
  else if (handleDrag && e.pointerId === handleDrag.pointerId) moveHandleDrag(e);
});
document.getElementById("canvas").addEventListener("pointerup", (e) => {
  endBadgeDrag(e);
  endOriginDrag(e);
  endHandleDrag(e);
});
document.getElementById("canvas").addEventListener("pointercancel", (e) => {
  endBadgeDrag(e);
  endOriginDrag(e);
  endHandleDrag(e);
});

function onCanvasPointerDown(e) {
  if (e.button !== 0) return;
  const pivotHandle = e.target.closest("[data-repeat-pivot]:not(.repeat-pivot-passive)");
  if (pivotHandle) {
    closeBadgeEditor(true);
    const rg = pivotHandle.dataset.repeatBall === "1" && !e.altKey ? handleRepeatGroup() : null;
    if (rg && rg.id === Number(pivotHandle.dataset.repeatPivot)) {
      // the ball: move every member, the pivot and nested pivots by one shared delta
      const svg = document.getElementById("canvas");
      const origins = new Map();
      for (const layer of getSelectedLayers()) {
        const p = placementOf(layer);
        origins.set(layer.id, { x: p.originX, y: p.originY });
      }
      const reps = handlePivotGroups(rg, true);
      const pivot = { x: CENTER + pivotOf(rg).pivotX, y: CENTER + pivotOf(rg).pivotY };
      originDrag = { pointerId: e.pointerId, start: clientToSvgPoint(svg, e.clientX, e.clientY), origins, pivot, reps, gorig: carriedOrigins(getSelectedLayers()), moved: false };
      try { svg.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
    } else {
      beginRepeatPivotDrag(e, Number(pivotHandle.dataset.repeatPivot));
    }
    e.preventDefault();
    return;
  }
  const badge = e.target.closest("[data-badge]");
  if (badge) {
    closeBadgeEditor(true);
    beginBadgeDrag(e, badge.dataset.badge);
    e.preventDefault();
    return;
  }
  if (e.target.closest("[data-origin-handle]")) {
    const svg = document.getElementById("canvas");
    const origins = new Map();
    for (const layer of getSelectedLayers()) {
      const p = placementOf(layer);
      origins.set(layer.id, { x: p.originX, y: p.originY });
    }
    const pivot = e.target.closest("[data-origin-handle]").dataset.originHandle === "pivot" ? selectionPivot(getSelectedLayers()) : null;
    const reps = pivot ? anchorRepeatGroups(getSelectedLayers()).map((g) => ({ g, x: pivotOf(g).pivotX, y: pivotOf(g).pivotY })) : [];
    const wholeG = pivot ? selectedWholeGroup(state) : null;
    const alt = e.altKey && wholeG ? { x: groupOriginAt(wholeG).x, y: groupOriginAt(wholeG).y } : null;
    originDrag = { pointerId: e.pointerId, start: clientToSvgPoint(svg, e.clientX, e.clientY), origins, pivot, reps, gorig: pivot ? carriedOrigins(getSelectedLayers()) : [], wholeG, alt, moved: false };
    svg.setPointerCapture(e.pointerId);
    e.preventDefault();
    return;
  }
  const handle = e.target.closest("[data-handle]");
  if (handle) {
    beginHandleDrag(e, handle.dataset.handle, Number(handle.dataset.handleLayer));
    e.preventDefault();
    return;
  }
  // A plain click selects ONLY the layer under the pointer (a repeat copy or blend in-between counts as its
  // source layer). Ctrl/Cmd+click adds or removes that layer (like the layer list). Shift+click selects its
  // group, and again one level up (see shiftSelectGroup).
  const multi = e.ctrlKey || e.metaKey;
  if (e.shiftKey && !multi) {
    const ids = pickCircleClickLayer.all(e.clientX, e.clientY);
    if (ids.length) shiftSelectGroup(circleApi, ids);
    else beginMarquee(e, "circle");
    return;
  }
  const id = pickCircleClickLayer(e.clientX, e.clientY, multi);
  if (id != null) selectLayer(id, { toggle: multi });
  else beginMarquee(e, "circle");
}
document.getElementById("canvas").addEventListener("pointerdown", onCanvasPointerDown);
// The Ring canvas is infinite, but the <svg> is only as big as the old artboard, so a press on EMPTY space
// outside that box lands on the pane around it instead of the svg (artwork that overflows the box is still
// hit-tested). The same press handling (click-select by point, deselect, marquee) runs from there too.
document.querySelector(".preview").addEventListener("pointerdown", (e) => {
  if (currentMode !== "circle" || e.target.closest("#canvas")) return;
  const t = e.target;
  if (t.id !== "circleModePreview" && !t.classList.contains("preview") && !(t.classList.contains("artboard-block") && t.id !== "straightPreviewBlock")) return; // bare space only, never a control
  onCanvasPointerDown(e);
});

document.getElementById("canvas").addEventListener("dblclick", (e) => {
  if (e.target.closest("[data-badge],[data-handle],[data-origin-handle],[data-repeat-pivot]")) return;
  const id = pickCircleClickLayer.drill(e.clientX, e.clientY);
  if (id != null) selectLayer(id);
});

// --- Rubber-band (marquee) selection, Ring editor and Straight tile ---
// Press on empty artboard and drag: a dashed rectangle (screen space, a plain DOM element so
// render() never wipes it) and, on release, every visible layer whose DRAWN geometry meets it
// is selected. Ctrl adds to the selection. Under 4 px is a plain click on empty space,
// which does nothing (as before). Escape cancels. The pointer is captured on the svg.
const MARQUEE_MIN_PX = 4;
let marquee = null;

function beginMarquee(e, mode) {
  const svg = document.getElementById(mode === "circle" ? "canvas" : "tileCanvas");
  marquee = { mode, svg, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY, add: e.ctrlKey || e.metaKey, active: false };
  try { svg.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
  e.preventDefault(); // no text selection while dragging
}

function marqueeBox() {
  let el = document.getElementById("marqueeBox");
  if (!el) {
    el = document.createElement("div");
    el.id = "marqueeBox";
    document.body.appendChild(el);
  }
  return el;
}

function endMarquee() {
  if (!marquee) return;
  const m = marquee;
  marquee = null;
  try { if (m.svg.hasPointerCapture(m.pointerId)) m.svg.releasePointerCapture(m.pointerId); } catch (_) { /* gone */ }
  const el = document.getElementById("marqueeBox");
  if (el) el.hidden = true;
}

// Does the layer's drawn geometry meet the screen rectangle r = {l, t, r, b}? Per leaf element:
// a line is a segment, a ring's stroke is a circle outline (or its sampled arc path), anything
// else (a copy of an asset, shape, text) counts by its bounds.
function layerMeetsRect(svg, layer, r) {
  const rectHit = (b) => b.right >= r.l && b.left <= r.r && b.bottom >= r.t && b.top <= r.b;
  const segHit = (x1, y1, x2, y2, tol) => {
    let t0 = 0, t1 = 1;
    const dx = x2 - x1, dy = y2 - y1;
    for (const [p, q] of [[-dx, x1 - (r.l - tol)], [dx, r.r + tol - x1], [-dy, y1 - (r.t - tol)], [dy, r.b + tol - y1]]) {
      if (p === 0) { if (q < 0) return false; continue; }
      const k = q / p;
      if (p < 0) { if (k > t1) return false; if (k > t0) t0 = k; }
      else { if (k < t0) return false; if (k < t1) t1 = k; }
    }
    return true;
  };
  const ringHit = (cx, cy, R, tol) => {
    const nx = Math.min(Math.max(cx, r.l), r.r), ny = Math.min(Math.max(cy, r.t), r.b);
    const dmin = Math.hypot(cx - nx, cy - ny);
    const dmax = Math.max(Math.hypot(cx - r.l, cy - r.t), Math.hypot(cx - r.r, cy - r.t), Math.hypot(cx - r.l, cy - r.b), Math.hypot(cx - r.r, cy - r.b));
    return dmin <= R + tol && dmax >= R - tol;
  };
  const place = placementOf(layer);
  for (const lg of svg.querySelectorAll(`g[data-layer-id="${layer.id}"]`)) {
    for (const el of lg.querySelectorAll("circle,path,line,ellipse,rect,polygon,polyline,image,use,text")) {
      if (el.closest("defs,clipPath,mask,pattern,symbol,marker,.editor-only,.ring-fill")) continue;
      const ctm = el.getScreenCTM();
      if (!ctm) continue;
      const s = Math.hypot(ctm.a, ctm.b);
      const sw = (parseFloat(el.getAttribute("stroke-width")) || 0) * s / 2;
      const tag = el.tagName.toLowerCase();
      const toScreen = (x, y) => { const p = new DOMPoint(x, y).matrixTransform(ctm); return [p.x, p.y]; };
      if (layer.type === "ring" && (tag === "circle" || tag === "use")) {
        const [cx, cy] = toScreen(CENTER, CENTER);
        if (ringHit(cx, cy, layer.radius * s, sw)) return true;
        continue;
      }
      if (layer.type === "ring" && tag === "path" && el.getTotalLength) {
        const len = el.getTotalLength();
        const step = Math.max(len / 1500, 4 / (s || 1));
        let prev = null;
        for (let d = 0; d <= len + step; d += step) {
          const q = el.getPointAtLength(Math.min(d, len));
          const [x, y] = toScreen(q.x, q.y);
          if (x >= r.l - sw && x <= r.r + sw && y >= r.t - sw && y <= r.b + sw) return true;
          if (prev && Math.hypot(q.x - prev.q.x, q.y - prev.q.y) < step * 2 && segHit(prev.x, prev.y, x, y, sw)) return true;
          prev = { q, x, y };
        }
        continue;
      }
      if (tag === "line") {
        const [ax, ay] = toScreen(+el.getAttribute("x1"), +el.getAttribute("y1"));
        const [bx, by] = toScreen(+el.getAttribute("x2"), +el.getAttribute("y2"));
        if (segHit(ax, ay, bx, by, sw)) return true;
        continue;
      }
      const b = el.getBoundingClientRect();
      if ((b.width > 0 || b.height > 0) && rectHit(b)) return true;
    }
  }
  return false;
}

// Clears the selection of one mode (the one on screen by default): no active layer, no handles, panels in
// their nothing-selected state. Not an undo step (a selection never is).
function deselectAll(mode = currentMode) {
  const circle = mode !== "straight";
  const t = circle ? state : smState;
  if (t.activeLayerId == null && !(Array.isArray(t.selectedLayerIds) && t.selectedLayerIds.length)) return;
  closeBadgeEditor(false);
  t.activeLayerId = null;
  t.selectedLayerIds = [];
  t.selGroup = null;
  if (circle) {
    updateLayerListSelection();
    refreshControls();
    render();
  } else {
    smUpdateLayerListSelection();
    smRefreshControls();
    smRender();
  }
}

// Escape and Ctrl+Shift+A deselect (not while typing in a field, and a mid-drag marquee keeps its own Esc).
document.addEventListener("keydown", (e) => {
  const esc = e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
  const csa = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.key.toLowerCase() === "a" || e.code === "KeyA");
  if (!esc && !csa) return;
  if (isTextEditingTarget(document.activeElement) || marquee || dragRowState) return;
  if (esc && (document.querySelector(".badge-editor") || (localFonts.dialog && !localFonts.dialog.hidden))) return;
  if (csa) e.preventDefault();
  deselectAll();
});

function finishMarquee(m, cancelled) {
  const moved = m.active;
  endMarquee();
  if (cancelled) return;
  if (!moved) {
    if (!m.add) deselectAll(m.mode); // a plain click on empty space deselects
    return;
  }
  const rect = { l: Math.min(m.x0, m.x1), t: Math.min(m.y0, m.y1), r: Math.max(m.x0, m.x1), b: Math.max(m.y0, m.y1) };
  const circle = m.mode === "circle";
  const t = circle ? state : smState;
  const hit = [];
  for (const layer of t.layers) {
    if (layerIsHidden(t, layer)) continue;
    if (layerMeetsRect(m.svg, layer, rect)) hit.push(layer.id);
  }
  if (circle) {
    // touching an in-between of a blend selects that blend's start and end layers
    const blends = new Set();
    const rendered = blendRenderLayers(state);
    const repeats = new Set(); // touching a repeat copy selects the whole group
    for (const layer of rendered.copies) {
      if (repeats.has(layer._repeatGroup) || layerIsHidden(state, layer)) continue;
      if (layerMeetsRect(m.svg, layer, rect)) repeats.add(layer._repeatGroup);
    }
    for (const gid of repeats) for (const l of subtreeLayers(state, gid)) if (!hit.includes(l.id)) hit.push(l.id);
    for (const layer of rendered.synth) {
      if (blends.has(layer._blendGroup) || layerIsHidden(state, layer)) continue;
      if (layerMeetsRect(m.svg, layer, rect)) blends.add(layer._blendGroup);
    }
    for (const gid of blends) {
      const g = state.groups.find((x) => x.id === gid);
      for (const id of [g.blend.startId, g.blend.endId]) if (!hit.includes(id)) hit.push(id);
    }
  }
  if (!hit.length) return;
  const ids = m.add ? [...new Set([...getSelectedLayersFrom(t).map((l) => l.id), ...hit])] : hit;
  t.selectedLayerIds = ids;
  t.activeLayerId = hit[hit.length - 1];
  t.selGroup = null;
  if (circle) { updateLayerListSelection(); refreshControls(); render(); }
  else { smUpdateLayerListSelection(); smRefreshControls(); smRender(); }
}

for (const id of ["canvas", "tileCanvas"]) {
  const svg = document.getElementById(id);
  svg.addEventListener("pointermove", (e) => {
    const m = marquee;
    if (!m || e.pointerId !== m.pointerId) return;
    m.x1 = e.clientX;
    m.y1 = e.clientY;
    if (!m.active && Math.hypot(m.x1 - m.x0, m.y1 - m.y0) >= MARQUEE_MIN_PX) m.active = true;
    if (!m.active) return;
    const el = marqueeBox();
    el.hidden = false;
    el.style.left = `${Math.min(m.x0, m.x1)}px`;
    el.style.top = `${Math.min(m.y0, m.y1)}px`;
    el.style.width = `${Math.abs(m.x1 - m.x0)}px`;
    el.style.height = `${Math.abs(m.y1 - m.y0)}px`;
  });
  svg.addEventListener("pointerup", (e) => {
    const m = marquee;
    if (!m || e.pointerId !== m.pointerId) return;
    m.x1 = e.clientX;
    m.y1 = e.clientY;
    if (Math.hypot(m.x1 - m.x0, m.y1 - m.y0) >= MARQUEE_MIN_PX) m.active = true;
    finishMarquee(m, false);
  });
  svg.addEventListener("pointercancel", (e) => {
    if (marquee && e.pointerId === marquee.pointerId) finishMarquee(marquee, true);
  });
}
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !marquee) return;
    e.stopPropagation();
    finishMarquee(marquee, true);
  },
  true
);

// --- Camera: zoom, pan, fit (Ring editor and Straight tile) ---
// A pure viewing preference, like the preview-fps buttons: not saved with the project and
// not tracked by undo. Zooming needs Ctrl (which is also what a trackpad pinch sends) or
// Alt, so an ordinary scroll still scrolls the preview pane, which is the far more common
// thing to want. Each mode keeps its own factor, since the two artboards are different
// shapes and you rarely want them at the same magnification. The camera is the zoom
// factor plus the pane's scroll offset: zooming and panning work by scrolling, and
// scrollPreviewBy makes room on demand, so the view can go anywhere.
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 8;

let ringZoom = 1;
let tileZoom = 1;

// The one Zoom box in the corner drives whichever mode is on screen, rather than each
// mode carrying its own duplicate control.
function currentZoomTarget() {
  return currentMode === "circle"
    ? { get: () => ringZoom, set: (z) => (ringZoom = z), cssVar: "--ring-zoom", svgId: "canvas", readoutId: "ringOnScreenSize" }
    : { get: () => tileZoom, set: (z) => (tileZoom = z), cssVar: "--tile-zoom", svgId: "tileCanvas", readoutId: "tileOnScreenSize" };
}

// How large an artboard actually is on screen right now — the px figure in the title is
// what it EXPORTS at, which is a different (and much larger) number, so at a glance there
// was no way to tell what size you were really looking at. Read from the rendered box
// rather than computed from the zoom factor, so it stays honest whatever CSS is doing.
function updateOnScreenSizes() {
  for (const [svgId, readoutId] of [["canvas", "ringOnScreenSize"], ["tileCanvas", "tileOnScreenSize"]]) {
    const el = document.getElementById(readoutId);
    const svg = document.getElementById(svgId);
    if (!el || !svg) continue;
    const rect = svg.getBoundingClientRect();
    // A hidden mode measures 0 — leave its last real figure alone rather than showing 0.
    if (rect.width > 0) el.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)} px`;
  }
}

function applyZoom() {
  document.documentElement.style.setProperty("--ring-zoom", String(ringZoom));
  document.documentElement.style.setProperty("--tile-zoom", String(tileZoom));
  const box = document.getElementById("ringZoomNum");
  // Skipped while it's being typed into, same guard and same reason as setFieldValue:
  // stamping the value back on every change would fight the user mid-edit.
  if (box && document.activeElement !== box) box.value = Math.round(currentZoomTarget().get() * 100);
  // The unrolled preview is pinned to the ring's scale, so it has to be resized in the same
  // breath as the ring — otherwise zooming in leaves it behind at its old size.
  syncStraightPreviewToRing();
  syncOverhang(); // the room for off-artboard artwork is in screen px, so it follows the zoom
  updateOnScreenSizes();
  rescaleHandles();
}

function setCurrentZoom(percent) {
  const clamped = Math.min(ZOOM_MAX * 100, Math.max(ZOOM_MIN * 100, percent));
  currentZoomTarget().set(clamped / 100);
  applyZoom();
}

// Kept for the Ring editor specifically — some call sites and tests address it by name.
function setRingZoom(percent) {
  ringZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, percent / 100));
  applyZoom();
}

// Scroll room made on demand. When the unrolled strip above the Ring editor changes size,
// syncStraightPreviewToRing() holds the ring still by moving the scroll offset the other
// way — but the pane can't scroll past either end, so whenever the whole composition fit
// on screen (or the view was already hard against an edge) the ring used to jump instead.
// This makes exactly as much empty room as the move needs, on the side that needs it, as
// margin around the showing mode's artboards (the --slack-* vars on .preview, see
// style.css). Room that stops being needed is removed again (trimPreviewSlack), so
// the pane never offers empty space to scroll into for no reason. An earlier version kept
// a permanent screen-height pasteboard above and below instead; that let you scroll a
// whole screen into nothing.
const previewSlack = { top: 0, right: 0, bottom: 0, left: 0 };

// A second, standing kind of margin: room around the Ring editor for artwork that lies
// outside the artboard (origin offsets, mirror twins), so the scrollbars reach all of it.
// Unlike the slack it is sized from the design (syncOverhang), and is only added to the
// slack in the CSS margin.
const previewOver = { top: 0, right: 0, bottom: 0, left: 0 };

function applyPreviewSlack() {
  const style = document.querySelector(".preview").style;
  for (const side in previewSlack) {
    style.setProperty(`--slack-${side}`, `${previewSlack[side]}px`);
    style.setProperty(`--over-${side}`, `${previewOver[side]}px`);
  }
}

// Bounding box (artboard units) of everything the Ring editor draws, mirror twins and
// off-artboard parts included. Measured at the end of each render().
let designBox = null;

// The measure is NOT done inside render(): getBBox forces a synchronous layout of the whole new
// drawing (15-30 ms), and a draft or an idle redraw has no need of the answer at once. render()
// calls scheduleDesignBox; the box is measured in the next animation frame (never while a gesture
// is running: the settle render schedules it), or straight away when something asks for it
// (flushDesignBox from syncOverhang and the fit-to-design view).
let designBoxPending = false;
let designBoxQueued = false;
let designBoxContent = null;

function scheduleDesignBox(content) {
  designBoxContent = content;
  designBoxPending = true;
  if (drafting || designBoxQueued) return;
  designBoxQueued = true;
  requestAnimationFrame(() => {
    designBoxQueued = false;
    if (!drafting) flushDesignBox();
  });
}

function sameBox(a, b) {
  if (!a || !b) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function flushDesignBox() {
  if (!designBoxPending) return;
  designBoxPending = false;
  const content = designBoxContent;
  if (!content || !content.isConnected) return;
  const svg = document.getElementById("canvas");
  const b = measureDesignBox(content, svg);
  designBox = b;
  syncOverhang();
}

function measureDesignBox(content, svg) {
  // A hidden SVG can't be measured; keep the last good box.
  if (!(svg.getBoundingClientRect().width > 0)) return designBox;
  try {
    const b = content.getBBox();
    if (!(b.width > 0 || b.height > 0)) return null;
    const m = 12; // half a typical stroke, which getBBox leaves out
    return { x: b.x - m, y: b.y - m, width: b.width + 2 * m, height: b.height + 2 * m };
  } catch (err) {
    return designBox;
  }
}

// Sizes previewOver from designBox at the current zoom: just enough room, in steps of
// 32px, growing at once and shrinking only when a lot is spare, so a design that is
// being edited or animated doesn't make the pane twitch. The Ring editor is held still
// when it changes.
function syncOverhang() {
  flushDesignBox();
  const ring = document.getElementById("canvas");
  const want = { top: 0, right: 0, bottom: 0, left: 0 };
  const inCircle = currentMode === "circle";
  const before = ring.getBoundingClientRect();
  if (inCircle) {
    if (!(before.width > 0)) return;
    if (designBox) {
      const s = before.width / CANVAS_SIZE;
      const room = (units) => (units > 0 ? Math.ceil((units * s + 24) / 32) * 32 : 0);
      want.left = room(-designBox.x);
      want.top = room(-designBox.y);
      want.right = room(designBox.x + designBox.width - CANVAS_SIZE);
      want.bottom = room(designBox.y + designBox.height - CANVAS_SIZE);
    }
  }
  let changed = false;
  for (const side in want) {
    const cur = previewOver[side];
    if (!inCircle ? cur !== 0 : want[side] > cur || want[side] < cur - 96) {
      previewOver[side] = want[side];
      changed = true;
    }
  }
  if (!changed) return;
  applyPreviewSlack();
  if (!inCircle) return; // setMode re-centres the view
  const after = ring.getBoundingClientRect();
  scrollPreviewBy(after.left - before.left, after.top - before.top);
}

// Scrolls the pane by (dx, dy) exactly, adding room first wherever the pane couldn't
// otherwise go that far.
function scrollPreviewBy(dx, dy) {
  const preview = document.querySelector(".preview");
  let x = preview.scrollLeft + dx;
  let y = preview.scrollTop + dy;
  // Past the start: adding that much room before the artboards shifts them along by
  // exactly the amount asked for, so the scroll offset itself just goes to 0.
  if (x < 0) {
    previewSlack.left += -x;
    x = 0;
  }
  if (y < 0) {
    previewSlack.top += -y;
    y = 0;
  }
  settlePreview(x, y);
}

// Drops whatever room is no longer needed to hold the current view. Nothing on screen moves;
// there's just less to scroll through.
function trimPreviewSlack() {
  const preview = document.querySelector(".preview");
  settlePreview(preview.scrollLeft, preview.scrollTop);
}

// Puts the view at scroll offset (x, y) with only as much room as that takes. Room before
// the artboards that would sit out of view is taken out along with the same amount of
// scroll offset (so what's on screen stays put). Room after them is sized from where the
// artboards actually end rather than added on: while everything fits in the pane, the
// first pixels of end room only fill unused space and don't extend the scroll range at all.
function settlePreview(x, y) {
  const preview = document.querySelector(".preview");
  const cutLeft = Math.min(previewSlack.left, x);
  const cutTop = Math.min(previewSlack.top, y);
  previewSlack.left -= cutLeft;
  previewSlack.top -= cutTop;
  x -= cutLeft;
  y -= cutTop;
  applyPreviewSlack();
  // None is needed at all at offset 0, which is always reachable.
  const end = previewContentEnd();
  previewSlack.right = x > 0 ? Math.max(0, x + preview.clientWidth - end.x) : 0;
  previewSlack.bottom = y > 0 ? Math.max(0, y + preview.clientHeight - end.y) : 0;
  applyPreviewSlack();
  // Rounded here, not left to the browser: Chrome truncates a fractional scroll offset, so
  // the error runs up to a whole pixel one way, and the sub-pixel carry in
  // syncStraightPreviewToRing() can only keep it bounded if each step is within half a pixel.
  preview.scrollLeft = Math.round(x);
  preview.scrollTop = Math.round(y);
}

// Where the showing mode's artboards end, in the pane's scroll coordinates, counting the
// pane's own end padding and the standing room for off-artboard artwork, but not the
// on-demand end room itself (a box's rect excludes its margins).
function previewContentEnd() {
  const preview = document.querySelector(".preview");
  const box = document.getElementById(currentMode === "circle" ? "circleModePreview" : "straightModePreview");
  const pane = preview.getBoundingClientRect();
  const rect = box.getBoundingClientRect();
  const style = getComputedStyle(preview);
  return {
    x: rect.right - pane.left + preview.scrollLeft + parseFloat(style.paddingRight) + previewOver.right,
    y: rect.bottom - pane.top + preview.scrollTop + parseFloat(style.paddingBottom) + previewOver.bottom,
  };
}

// Trimmed once a scroll has settled rather than on every scroll event: trimming top/left
// room changes scrollTop/scrollLeft, which would cut a smooth wheel scroll short mid-glide.
{
  const preview = document.querySelector(".preview");
  if ("onscrollend" in window) {
    preview.addEventListener("scrollend", trimPreviewSlack);
  } else {
    let timer = 0;
    preview.addEventListener(
      "scroll",
      () => {
        clearTimeout(timer);
        timer = setTimeout(trimPreviewSlack, 150);
      },
      { passive: true }
    );
  }
}

// The resting view: no extra room, top of the artboards at the top of the pane, and
// centred sideways — the artboards' box is as wide as the widest of them (see
// #circleModePreview in style.css), so centring it puts the Ring editor in the middle of
// the pane, where it always opened, with either end of a wide strip reachable by scrolling.
function resetPreviewView() {
  for (const side in previewSlack) previewSlack[side] = 0;
  straightSyncScrollCarry = { x: 0, y: 0 };
  applyPreviewSlack();
  const preview = document.querySelector(".preview");
  // The standing room around the Ring editor (previewOver) is scrolled past, so the
  // resting view is the same with or without off-artboard artwork.
  preview.scrollTop = previewOver.top;
  preview.scrollLeft = (preview.scrollWidth - preview.clientWidth) / 2 + (previewOver.left - previewOver.right) / 2;
}

// Zooms to `zoom` keeping the artwork point under (clientX, clientY) under it. The
// pointer's position is taken as a fraction of the artboard (it may lie outside 0..1, over
// off-artboard artwork) and put back after the resize with scrollPreviewBy, which makes
// scroll room where the pane has none, so the anchor holds even against an edge.
function zoomAtPoint(zoom, clientX, clientY) {
  const target = currentZoomTarget();
  const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
  if (next === target.get()) return;
  const svg = document.getElementById(target.svgId);
  const before = svg.getBoundingClientRect();
  const relX = (clientX - before.left) / before.width;
  const relY = (clientY - before.top) / before.height;
  target.set(next);
  applyZoom();
  const after = svg.getBoundingClientRect();
  scrollPreviewBy(after.left + relX * after.width - clientX, after.top + relY * after.height - clientY);
}

function previewCentre() {
  const preview = document.querySelector(".preview");
  const r = preview.getBoundingClientRect();
  // clientWidth/Height leave out the scrollbars
  return { x: r.left + preview.clientWidth / 2, y: r.top + preview.clientHeight / 2 };
}

// Ctrl + wheel (also a trackpad pinch, which browsers send as ctrl + wheel) or Alt +
// wheel, anywhere over the preview, zooms around the pointer. A mouse wheel steps 10%
// per notch; the small fractional deltas of a pinch zoom smoothly.
document.querySelector(".preview").addEventListener(
  "wheel",
  (e) => {
    if (!e.ctrlKey && !e.altKey) return;
    e.preventDefault(); // otherwise the browser zooms the whole page (Ctrl) or navigates (Alt)
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    if (dy === 0) return;
    const factor = Math.abs(dy) >= 50 ? (dy < 0 ? 1.1 : 1 / 1.1) : Math.exp(-dy * 0.01);
    zoomAtPoint(currentZoomTarget().get() * factor, e.clientX, e.clientY);
  },
  { passive: false }
);

// Frames `box` (artboard units of the showing mode's SVG, whose viewBox is vbW wide) in
// the pane with a margin: picks the zoom, then centres the box.
function fitBoxInView(box, vbW) {
  const target = currentZoomTarget();
  const svg = document.getElementById(target.svgId);
  const preview = document.querySelector(".preview");
  const rect = svg.getBoundingClientRect();
  if (!(rect.width > 0)) return;
  const margin = 0.07;
  const availW = preview.clientWidth * (1 - 2 * margin);
  const availH = preview.clientHeight * (1 - 2 * margin);
  const fit = Math.min(availW / box.width, availH / box.height); // screen px per unit
  const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, (target.get() * fit) / (rect.width / vbW)));
  target.set(zoom);
  applyZoom();
  const now = svg.getBoundingClientRect();
  const k = now.width / vbW;
  const centre = previewCentre();
  scrollPreviewBy(now.left + (box.x + box.width / 2) * k - centre.x, now.top + (box.y + box.height / 2) * k - centre.y);
}

function artboardBox() {
  if (currentMode === "circle") return { box: { x: 0, y: 0, width: CANVAS_SIZE, height: CANVAS_SIZE }, vbW: CANVAS_SIZE };
  const vb = document.getElementById("tileCanvas").viewBox.baseVal;
  return { box: { x: 0, y: 0, width: vb.width, height: vb.height }, vbW: vb.width };
}

function fitArtboardView() {
  const { box, vbW } = artboardBox();
  fitBoxInView(box, vbW);
}

// Everything visible in the Ring editor, off-artboard artwork and mirror twins included.
// Straight mode has no such artwork, so there it is the same as fitting the artboard.
function fitDesignView() {
  flushDesignBox();
  if (currentMode !== "circle" || !designBox) return fitArtboardView();
  fitBoxInView(designBox, CANVAS_SIZE);
}

function zoomToHundred() {
  const c = previewCentre();
  zoomAtPoint(1, c.x, c.y);
}

document.getElementById("zoomFitDesignBtn").addEventListener("click", fitDesignView);
document.getElementById("zoomFitArtboardBtn").addEventListener("click", fitArtboardView);
document.getElementById("zoom100Btn").addEventListener("click", zoomToHundred);

// --- Pan: Space + drag or middle-mouse drag, anywhere over the preview ---
// Handled in the capture phase and stopped there, so the layer click-select and the
// origin-handle drag never see a pan gesture.
{
  const preview = document.querySelector(".preview");
  let spaceHeld = false;
  let pointerOver = false;
  let pan = null;

  preview.addEventListener("pointerenter", () => (pointerOver = true));
  preview.addEventListener("pointerleave", () => (pointerOver = false));

  const setSpace = (held) => {
    spaceHeld = held;
    preview.classList.toggle("pan-ready", held);
  };

  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement;
    // Typing a space (or pressing it on a select) must keep working. Elsewhere Space is
    // only the pan key while the pointer is over the preview or nothing has focus, so it
    // still presses a focused button when you are working in the sidebar.
    if (isTextEditingTarget(el) || (el && el.tagName === "SELECT")) return;
    if (!pointerOver && el && el !== document.body) return;
    e.preventDefault(); // no page scroll, no button press
    setSpace(true);
  });
  document.addEventListener("keyup", (e) => {
    if (e.code === "Space") setSpace(false);
  });
  window.addEventListener("blur", () => setSpace(false));

  preview.addEventListener(
    "pointerdown",
    (e) => {
      if (!(e.button === 1 || (e.button === 0 && spaceHeld))) return;
      // the zoom box and fps buttons keep working
      if (e.target.closest && e.target.closest(".viewport-tools, .preview-fps-control")) return;
      e.preventDefault();
      e.stopPropagation();
      pan = { id: e.pointerId, x: e.clientX, y: e.clientY, doneX: 0, doneY: 0 };
      preview.setPointerCapture(e.pointerId);
      preview.classList.add("panning");
    },
    true
  );
  // keeps the browser's middle-click auto-scroll from starting
  preview.addEventListener("mousedown", (e) => {
    if (e.button === 1) e.preventDefault();
  });
  preview.addEventListener("pointermove", (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    // Scrolling is in whole pixels: steer by the total distance from where the drag
    // began, so rounding errors don't add up over a long drag.
    const wantX = Math.round(pan.x - e.clientX);
    const wantY = Math.round(pan.y - e.clientY);
    scrollPreviewBy(wantX - pan.doneX, wantY - pan.doneY);
    pan.doneX = wantX;
    pan.doneY = wantY;
  });
  const endPan = (e) => {
    if (!pan || e.pointerId !== pan.id) return;
    pan = null;
    preview.classList.remove("panning");
  };
  preview.addEventListener("pointerup", endPan);
  preview.addEventListener("pointercancel", endPan);
}

// F frames the whole design, 0 the artboard, 1 sets 100% (not while typing, and never
// with Ctrl/Cmd/Alt, which belong to the other shortcuts).
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (isTextEditingTarget(document.activeElement)) return;
  if (!document.getElementById("localFontsDialog").hidden) return;
  const key = e.key.toLowerCase();
  if (key === "f") fitDesignView();
  else if (e.code === "Digit0" || key === "0") fitArtboardView();
  else if (e.code === "Digit1" || key === "1") zoomToHundred();
  else return;
  e.preventDefault();
});

{
  const zoomBox = document.getElementById("ringZoomNum");
  // Committed on change/blur rather than on every keystroke: typing "150" would otherwise
  // momentarily apply 1% and then 15%, resizing the artboard twice on the way.
  const commitZoom = () => {
    const v = evaluateNumericExpression(zoomBox.value);
    if (v === null) applyZoom(); // garbage typed — put the real value back
    else setCurrentZoom(v);
  };
  zoomBox.addEventListener("change", commitZoom);
  zoomBox.addEventListener("blur", commitZoom);
  // The base sizes are vh/vw expressions, so the on-screen size changes with the window
  // even when the zoom factor hasn't — which also moves the scale the unrolled preview
  // has to match.
  window.addEventListener("resize", () => {
    syncStraightPreviewToRing();
    updateOnScreenSizes();
    rescaleHandles();
  });
  applyZoom();
}

// The unrolled preview is sized to match the Ring editor's CURRENT on-screen scale, rather
// than being fitted to a CSS height of its own. Fitting meant the scale was whatever the
// project happened to need: rings spread over 2000 units got squeezed to nearly 6 units/px,
// a tight set barely 1.5, so identical artwork drew at completely different apparent sizes
// from one project to the next, and the rough brush texture came out a different size again
// from the ring it was unrolled FROM.
//
// Read from the ring's live measured width, not from a constant, because the ring is
// `min(70vh, 70vw) * var(--ring-zoom)` — it moves with both the window and the zoom. A
// constant matched it at 100% zoom only, and the preview visibly fell behind as you zoomed
// in. There is no feedback loop to worry about: the ring sizes off the viewport, never off
// this element, so resizing the preview can't move the thing it is measuring.
//
// Height follows the content at that scale, uncapped on purpose — clamping it would quietly
// reintroduce the fitting this replaced.
function syncStraightPreviewToRing(makeRoom = false) {
  const svg = document.getElementById("straightCanvas");
  const ring = document.getElementById("canvas");
  if (!svg || !ring) return;
  const ringPx = renderReads && ring.id === "canvas" ? renderReads.ringW : ring.getBoundingClientRect().width;
  // 0 while Straight mode is showing (Circle mode's preview is display:none, so it has no
  // box to measure). Leave the last good size alone — setMode calls applyZoom on the way
  // back into Circle mode, which re-syncs before anything is visible.
  if (!(ringPx > 0)) return;
  if (!isFinite(straightExportWidth) || !isFinite(straightExportHeight)) return;
  const unitsPerPx = CANVAS_SIZE / ringPx;
  // Sub-pixel, not rounded: at low zoom this strip is only ~50px tall, where losing half a
  // pixel to rounding is a visible ~1% mismatch against the ring it is supposed to match.
  const w = `${(straightExportWidth / unitsPerPx).toFixed(2)}px`;
  const h = `${(straightExportHeight / unitsPerPx).toFixed(2)}px`;
  if (svg.style.width === w && svg.style.height === h) return;

  // This strip sits ABOVE the Ring artboard in the scroll pane, and its size tracks the
  // design (a bigger radius spread makes it taller). So resizing it reflows everything
  // below and the ring slides up or down under the viewport — editing a layer's size or
  // radius appeared to move the camera, even though the scroll offset never changed.
  // Anchor on the ring: note where it sits, resize, then take the shift straight back out
  // of the scroll offset so it stays put on screen. A no-op when the size didn't change,
  // and harmless during zoom — the Alt+wheel handler measures again afterwards and does
  // its own cursor-anchored correction on top.
  //
  // `makeRoom` is for design edits (renderStraight): the ring must not move, so if the pane
  // can't scroll far enough, room is made for it (scrollPreviewBy). Zoom and window resize
  // leave it off — the ring is changing size then anyway, and making room would just leave
  // empty margin behind every zoom-out, so those keep the plain best-effort correction.
  const preview = document.querySelector(".preview");
  const before = ring.getBoundingClientRect();
  svg.style.width = w;
  svg.style.height = h;
  if (!preview) return;
  const after = ring.getBoundingClientRect();
  if (!makeRoom) {
    preview.scrollLeft = Math.round(preview.scrollLeft + after.left - before.left);
    preview.scrollTop = Math.round(preview.scrollTop + after.top - before.top);
    // The ring is changing size (zoom/resize), so "where it belongs" has moved on too.
    straightSyncScrollCarry = { x: 0, y: 0 };
    return;
  }
  // The browser snaps scroll offsets to whole pixels, so each correction is off by up to
  // half a pixel — and those errors random-walk: a few dozen edits crept the ring ~1px.
  // So the carry is how far the ring still sits from where it BELONGS (not from where this
  // edit found it, which already includes the last error), and each correction aims for
  // where it belongs. A pixel or more left over means the scroll was clamped at an end,
  // which isn't rounding, so that isn't carried.
  const carry = straightSyncScrollCarry;
  scrollPreviewBy(after.left - before.left + carry.x, after.top - before.top + carry.y);
  const settled = ring.getBoundingClientRect();
  const rx = settled.left - before.left + carry.x;
  const ry = settled.top - before.top + carry.y;
  straightSyncScrollCarry = { x: Math.abs(rx) < 1 ? rx : 0, y: Math.abs(ry) < 1 ? ry : 0 };
}

// A cut/gapped ring unrolled: each visible piece becomes a straight run, split where it
// crosses the seam (angle 180 from the centred angle 0) so no run spans the whole strip.
// Drawn at the unspun angles — the strip's ring has never followed animation, and the
// roughened runs are cached by their angles.
function drawStraightRingArcs(g, layer, maxR, padY, centerX) {
  const y = radiusToStraightY(layer.radius, maxR, padY);
  const toX = (deg) => centerX + ((deg * Math.PI) / 180) * layer.radius;
  const runs = [];
  for (const [a0, a1] of visibleArc(layer).pieces) {
    let from = a0;
    while (from < a1 - 1e-9) {
      const seam = Math.floor((from + 180) / 360) * 360 + 180; // next seam at or after `from`
      const to = Math.min(a1, seam);
      // Shift the run into (-180, 180] around the centre before converting to x.
      const shift = Math.round((from + to) / 2 / 360) * 360;
      runs.push([from - shift, to - shift]);
      from = to;
    }
  }
  const brushed = brushActive(layer);
  if (brushed && drawBrushBands(g, layer, runs.map(([a, b]) => [toX(a), toX(b)]), y)) return;
  if (!brushed && effectiveRoughness() > 0) {
    const passes = getRoughPiecePasses(
      layer, "ringStraightArc", `${layer.radius}|${y}`, runs,
      ([a, b]) => sampleSegmentPoints(toX(a), y, toX(b), y, ROUGH_SAMPLE_SPACING),
      effectiveRoughness()
    );
    const defId = `rough-ringstraight-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, defId, passes, layer.strokeColor);
    g.appendChild(defs);
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${defId}`);
    g.appendChild(use);
    return;
  }
  for (const [a, b] of runs) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", toX(a));
    line.setAttribute("y1", y);
    line.setAttribute("x2", toX(b));
    line.setAttribute("y2", y);
    line.setAttribute("stroke", layer.strokeColor);
    line.setAttribute("stroke-width", layer.strokeWidth);
    g.appendChild(line);
  }
}

function renderStraight(list = blendRenderLayers(state).list) {
  curBrush = state.brush;
  layerMaskSeq = circleMaskSeqEnd; // the strip's masks number after the Ring editor's (both are in the page at once), the same every time
  const svg = document.getElementById("straightCanvas");
  svg.innerHTML = "";
  // Free straight lines belong to no ring, so there is nothing to unroll for them.
  // (straight-layout text is not shown in the preview either, so it does not size the strip)
  const stripLayers = list.filter((l) => l.type !== "straight" && !textIsStraight(l));
  if (stripLayers.length === 0) {
    straightExportWidth = CANVAS_SIZE;
    straightExportHeight = 400;
    svg.setAttribute("viewBox", `0 0 ${straightExportWidth} ${straightExportHeight}`);
    syncStraightPreviewToRing(true);
    document.getElementById("straightSizeLabel").textContent =
      `${straightExportWidth} × ${straightExportHeight} px`;
    return;
  }

  const radii = stripLayers.map((l) => l.radius);
  const minR = Math.min(...radii);
  const maxR = Math.max(...radii);

  const pad = Math.max(50, ...stripLayers.map(layerHalfExtent));
  const padX = pad;
  const padY = pad;
  const contentWidth = Math.max(1, Math.ceil(2 * Math.PI * maxR));
  const contentHeight = Math.max(1, Math.ceil(maxR - minR));
  straightExportWidth = contentWidth + padX * 2;
  straightExportHeight = contentHeight + padY * 2;
  svg.setAttribute("viewBox", `0 0 ${straightExportWidth} ${straightExportHeight}`);
  syncStraightPreviewToRing(true);
  document.getElementById("straightSizeLabel").textContent =
    `${Math.round(straightExportWidth)} × ${Math.round(straightExportHeight)} px`;
  const centerX = straightExportWidth / 2;
  const placed = []; // { g, node, path, mask } per drawn layer, for the masks (see "Layer masks")

  for (const layer of stripLayers) {
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("opacity", (layer.opacity != null ? layer.opacity : 100) / 100);

    if (layerIsHidden(state, layer)) {
      svg.appendChild(g);
      continue;
    }
    placed.push({ g, node: g, path: layer._path || groupChainOf(state, layer).map((gr) => "g" + gr.id), mask: layerIsActiveMask(state, layer) });

    if (layer.type === "ring" && !visibleArc(layer).full) {
      drawStraightRingArcs(g, layer, maxR, padY, centerX);
    } else if (layer.type === "ring") {
      const y = radiusToStraightY(layer.radius, maxR, padY);
      const half = Math.PI * layer.radius; // half this ring's own circumference
      const brushed = brushActive(layer);
      if (brushed && drawBrushBands(g, layer, [[centerX - half, centerX + half]], y)) {
        // drawn as an art brush band
      } else if (!brushed && effectiveRoughness() > 0) {
        // Own cache slot ("ringStraight") — drawRing above already roughens this SAME
        // layer for the Ring editor itself, keyed by radius; this is a differently-shaped
        // path (a flat segment, not a circle) for the same layer, so it can't share that
        // cache slot without one overwriting the other every render.
        const passes = getRoughOutlinePasses(
          layer, "ringStraight", `${half}|${y}`,
          () => sampleSegmentPoints(centerX - half, y, centerX + half, y, ROUGH_SAMPLE_SPACING),
          false, effectiveRoughness()
        );
        const defId = `rough-ringstraight-${layer.id}`;
        const defs = document.createElementNS(SVG_NS, "defs");
        appendRoughOutlineDef(defs, defId, passes, layer.strokeColor);
        g.appendChild(defs);
        const use = document.createElementNS(SVG_NS, "use");
        use.setAttribute("href", `#${defId}`);
        g.appendChild(use);
      } else {
        const line = document.createElementNS(SVG_NS, "line");
        line.setAttribute("x1", centerX - half);
        line.setAttribute("y1", y);
        line.setAttribute("x2", centerX + half);
        line.setAttribute("y2", y);
        line.setAttribute("stroke", layer.strokeColor);
        line.setAttribute("stroke-width", layer.strokeWidth);
        g.appendChild(line);
      }
    } else if (layer.type === "text") {
      drawRingTextStrip(g, layer, maxR, padY, centerX);
    } else if (layer.type === "motif") {
      // Bend has no meaning without curvature, so the straight view always shows the
      // flat artwork even for a bent layer.
      drawMotifFlat(g, layer, distributeStraight(layer, maxR, padY, centerX));
    } else if (layer.type === "line") {
      drawLine(g, layer, distributeStraight(layer, maxR, padY, centerX), effectiveRoughness());
    } else if (layer.type === "shape") {
      drawShape(g, layer, distributeStraight(layer, maxR, padY, centerX), effectiveRoughness());
    }

    svg.appendChild(g);
  }

  // A mask layer cuts the run of layers just before it that sit in its own group (or deeper); a mask GROUP
  // (all its members, copies and steps together, per occurrence) cuts the run before it that shares its parent.
  const units = [];
  placed.forEach((m, mi) => {
    if (m.mask) units.push({ idxs: [mi], parent: m.path, last: mi });
  });
  for (const gr of state.groups) {
    if (!groupIsActiveMask(state, gr)) continue;
    const key = "g" + gr.id;
    const occ = new Map();
    placed.forEach((e, i) => {
      const at = e.path.indexOf(key);
      if (at < 0) return;
      const pre = e.path.slice(0, at + 1).join("/");
      if (!occ.has(pre)) occ.set(pre, { parent: e.path.slice(0, at), idxs: [] });
      occ.get(pre).idxs.push(i);
    });
    for (const o of occ.values()) units.push({ idxs: o.idxs, parent: o.parent, last: Math.max(...o.idxs) });
  }
  units.sort((a, b) => a.last - b.last);
  for (const u of units) {
    const members = [];
    for (const i of u.idxs) if (placed[i].node && !members.includes(placed[i].node)) members.push(placed[i].node);
    const first = Math.min(...u.idxs);
    const cutIdx = [];
    const nodes = [];
    for (let i = first - 1; i >= 0; i--) {
      const e = placed[i];
      if (!u.parent.every((k, j) => e.path[j] === k)) break;
      if (!e.node) continue;
      cutIdx.push(i);
      if (!nodes.includes(e.node)) nodes.unshift(e.node);
    }
    const { mask, id } = buildLayerMaskEl(members);
    for (const i of u.idxs) placed[i].node = null; // inside the mask now
    if (nodes.length === 0) {
      svg.appendChild(mask);
      continue;
    }
    const wrap = document.createElementNS(SVG_NS, "g");
    wrap.setAttribute("mask", `url(#${id})`);
    svg.insertBefore(wrap, nodes[0]);
    wrap.appendChild(mask);
    for (const nd of nodes) wrap.appendChild(nd);
    for (const i of cutIdx) placed[i].node = wrap;
  }
}

// --- Export ---

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// A random 4-digit tag on every exported file's name — batch-exporting a lot of
// ornaments means a lot of "ornament.png"s otherwise, easy to overwrite or mix up.
function randomFileCode() {
  return String(Math.floor(Math.random() * 10000)).padStart(4, "0");
}

function withFileCode(filename) {
  const dot = filename.lastIndexOf(".");
  const code = randomFileCode();
  return dot === -1 ? `${filename}_${code}` : `${filename.slice(0, dot)}_${code}${filename.slice(dot)}`;
}

// --- Named groups and layers in exported SVG ---
// Illustrator reads a <g>'s id as its name, Inkscape reads inkscape:label (and, with
// inkscape:groupmode="layer", lists it as a layer), Affinity follows the id. Setting both on
// the wrappers makes the exported file open with the same names the layer panel shows.
const INKSCAPE_NS = "http://www.inkscape.org/namespaces/inkscape";

// A valid, unique XML id from a display name ("Group 1" -> "Group_1").
function xmlIdFromName(name, used) {
  let base = String(name || "layer").trim().replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!base) base = "layer";
  if (!/^[A-Za-z_]/.test(base)) base = "_" + base;
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
  used.add(id);
  return id;
}

function setSvgNames(el, name, used, asLayer) {
  el.setAttribute("id", xmlIdFromName(name, used));
  el.setAttributeNS(INKSCAPE_NS, "inkscape:label", name);
  if (asLayer) el.setAttributeNS(INKSCAPE_NS, "inkscape:groupmode", "layer");
}

function existingSvgIds(root) {
  const used = new Set();
  root.querySelectorAll("[id]").forEach((el) => used.add(el.getAttribute("id")));
  return used;
}

// Names the user-group wrappers (data-group-id, see layerParentFor) in an export clone.
function nameGroupWrappers(root) {
  const wraps = root.querySelectorAll("g[data-group-id], g[data-repeat-wrap]");
  if (wraps.length === 0) return;
  const used = existingSvgIds(root);
  wraps.forEach((g) => setSvgNames(g, g.dataset.groupId != null ? g.dataset.groupName : `Repeat copy ${Number(g.dataset.repeatK) + 1}`, used, false));
  root.setAttributeNS("http://www.w3.org/2000/xmlns/", "xmlns:inkscape", INKSCAPE_NS);
}

// The Ring canvas is infinite; an export is a square centred on the ring centre (0,0 = canvas CENTER), as
// large as the farthest painted extent of the design from that centre needs, and never smaller than the old
// 4096 artboard, so a design that fits it exports exactly as it always did. Rendered at 4096 px at most.
// `exportBoxOverride` pins the box while several files must share one canvas (layer exports).
let exportBoxOverride = null;

function ringExportHalf(svg) {
  const half0 = CANVAS_SIZE / 2;
  try {
    if (!(svg.getBoundingClientRect().width > 0)) return half0;
    const content = svg.firstElementChild;
    if (!content) return half0;
    const b = content.getBBox();
    if (!(b.width > 0 || b.height > 0)) return half0;
    // getBBox leaves strokes out: grow by half the widest stroke of any layer
    let pad = 0;
    for (const l of state.layers) pad = Math.max(pad, (Number(l.strokeWidth) || 0) / 2);
    const ext = Math.max(CENTER - b.x, b.x + b.width - CENTER, CENTER - b.y, b.y + b.height - CENTER) + pad;
    return Math.max(half0, Math.ceil(ext));
  } catch (err) {
    return half0;
  }
}

function applyRingExportBox(clone, half) {
  if (half === CANVAS_SIZE / 2) return;
  clone.setAttribute("viewBox", `${CENTER - half} ${CENTER - half} ${2 * half} ${2 * half}`);
}

function getExportSvgString(svgId) {
  if (drafting || renderQueued || straightStale) {
    settleDraft();
    render(); // never export a draft
  }
  const svg = document.getElementById(svgId);
  const ringHalf = svgId === "canvas" ? exportBoxOverride || ringExportHalf(svg) : 0;
  const clone = svg.cloneNode(true);
  if (ringHalf) applyRingExportBox(clone, ringHalf);
  clone.querySelectorAll(".editor-only").forEach((el) => el.remove());
  // tileExportCanvas is hidden off-screen via inline style (opacity:0 etc) so it
  // doesn't show in the UI — but that same style would come along on the clone and
  // render the exported file fully transparent, so strip it here.
  clone.removeAttribute("style");
  clone.setAttribute("xmlns", SVG_NS);
  nameGroupWrappers(clone);
  return new XMLSerializer().serializeToString(clone);
}

// A still export must not depend on WHEN you happen to click it. The animation clock
// keeps running in the live preview, so without pinning it a PNG saved mid-animation
// captures wherever the layers had drifted to — two exports of the same design wouldn't
// match, and neither would match the design with animation switched off. Freezing the
// clock at t=0 for the capture makes every still reproducible. `renderFn` is only needed
// for exports that read the LIVE DOM (the ring/straight artboards); Straight mode's tile
// export builds its own detached SVG, so it just needs the clock frozen while it does.
function withFrozenAnimation(capture, renderFn) {
  settleDraft();
  flushTextRasters();
  const previous = animTimeOverride;
  animTimeOverride = 0;
  brushHiRes = true; // art brush bitmaps at export resolution while capturing
  try {
    if (renderFn) renderFn();
    return capture();
  } finally {
    animTimeOverride = previous;
    brushHiRes = false;
    if (renderFn) renderFn(); // restore the live, still-animating view
  }
}

function exportSvg(svgId, filename) {
  const svgString = withFrozenAnimation(() => getExportSvgString(svgId), render);
  const blob = new Blob([svgString], { type: "image/svg+xml" });
  downloadBlob(blob, withFileCode(filename));
}

function exportPng(svgId, filename, width, height) {
  const svgString = withFrozenAnimation(() => getExportSvgString(svgId), render);
  const svg64 = btoa(unescape(encodeURIComponent(svgString)));
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, width, height);
    canvas.toBlob((blob) => downloadBlob(blob, withFileCode(filename)), "image/png");
  };
  img.src = "data:image/svg+xml;base64," + svg64;
}

// Byte-level helpers shared by ZIP writing below (crc32/concatBytes) — PNG Sequence is
// the only animated export left, and it's just a zip of ordinary per-frame PNGs, no
// custom binary format of its own to build.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(arrays) {
  const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

// One rasterized <canvas> per animation frame, from an SVG string snapshot.
function rasterizeSvgToCanvas(svgString, width, height) {
  return new Promise((resolve, reject) => {
    const svg64 = btoa(unescape(encodeURIComponent(svgString)));
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      resolve(canvas);
    };
    img.onerror = () => reject(new Error("Failed to rasterize a frame"));
    img.src = "data:image/svg+xml;base64," + svg64;
  });
}

function canvasToPngBuffer(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) return reject(new Error("canvas.toBlob returned null"));
      blob.arrayBuffer().then(resolve, reject);
    }, "image/png");
  });
}

// Steps animTimeOverride across exactly one loop, re-rendering and rasterizing a
// <canvas> at each instant. Hands each frame to onFrame as soon as it's ready instead
// of collecting them all first — at 4096px-wide frames, a full loop can be thousands of
// canvases, and holding every one in memory at once (rather than one at a time) was
// enough raw pixel data to exhaust a tab's memory on long/wide exports.
// `shouldContinue` is checked between frames so a long export can be abandoned partway
// (see exportPngSequence's run id). Returns false if it bailed out early, true if it
// rendered every frame.
async function collectAnimationFrames({ getSvgString, outWidth, outHeight, loopDuration, renderFn, frameCount, statusEl, statusPrefix, onFrame, shouldContinue }) {
  for (let i = 0; i < frameCount; i++) {
    if (shouldContinue && !shouldContinue()) return false;
    animTimeOverride = (i / frameCount) * loopDuration;
    renderFn();
    const canvas = await rasterizeSvgToCanvas(getSvgString(), outWidth, outHeight);
    await onFrame(canvas, i);
    if (statusEl) statusEl.textContent = `${statusPrefix} frame ${i + 1}/${frameCount}…`;
  }
  return true;
}

// --- PNG Sequence export (zipped) ---
// The bridge into professional video tools (DaVinci Resolve, Premiere, After Effects):
// they all import "an image sequence" as their native way to bring in a rendered
// animation, expecting one numbered, full-resolution PNG per frame. A browser can't
// write a folder to disk, so a .zip of that same sequence is the standard substitute —
// works identically once extracted.
function u16le(n) {
  return new Uint8Array([n & 255, (n >>> 8) & 255]);
}

function u32le(n) {
  return new Uint8Array([n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255]);
}

// STORE method only (no compression) — simplest to implement correctly, and PNG data
// is already compressed internally, so a second compression pass would barely help.
function buildZip(files) {
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0xf) << 5) | (now.getDate() & 0x1f);

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = new TextEncoder().encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;

    const localHeader = concatBytes([
      u32le(0x04034b50),
      u16le(20), u16le(0), u16le(0),
      u16le(dosTime), u16le(dosDate),
      u32le(crc), u32le(size), u32le(size),
      u16le(nameBytes.length), u16le(0),
      nameBytes,
    ]);
    localParts.push(localHeader, file.data);

    centralParts.push(
      concatBytes([
        u32le(0x02014b50),
        u16le(20), u16le(20), u16le(0), u16le(0),
        u16le(dosTime), u16le(dosDate),
        u32le(crc), u32le(size), u32le(size),
        u16le(nameBytes.length), u16le(0), u16le(0),
        u16le(0), u16le(0), u32le(0),
        u32le(offset),
        nameBytes,
      ])
    );
    offset += localHeader.length + file.data.length;
  }

  const centralDirStart = offset;
  const centralDirBytes = concatBytes(centralParts);
  const eocd = concatBytes([
    u32le(0x06054b50),
    u16le(0), u16le(0),
    u16le(files.length), u16le(files.length),
    u32le(centralDirBytes.length), u32le(centralDirStart),
    u16le(0),
  ]);

  return concatBytes([...localParts, centralDirBytes, eocd]);
}

// Full resolution, no cap — this is the "willing to wait for maximum quality" export,
// so it stays uncapped unlike GIF/APNG. fps is user-adjustable (see smFps) rather than
// fixed, since video-editing timelines and quick web-facing formats want different rates.
// Only the most recent export run matters: starting a new one supersedes whatever was
// still going, so a mis-set duration or tile width doesn't mean waiting out a long render
// before trying again. Every superseded run then has to keep its hands off ALL shared
// state — the frame clock, the status line, the download — because it's still unwinding
// asynchronously WHILE the new run is using them. Getting that wrong would be worse than
// having no cancellation at all: the old run's cleanup would reset animTimeOverride
// mid-flight and silently corrupt the new export's frames.
let pngSequenceRunId = 0;

let pngSequenceCancel = null; // set while an export runs: calls it to cancel that run

// `prepare` (optional, Circle): runs once the live view is protected and before frame 0 (it pins the speeds,
// framing and so on); `cleanup` (optional) undoes it in the finally. Straight passes neither.
async function exportPngSequence({ getSvgString, width, height, loopDuration, fps, renderFn, filenamePrefix, statusElId, buttonId, prepare, cleanup }) {
  const runId = ++pngSequenceRunId;
  let cancelled = false;
  const isCurrent = () => runId === pngSequenceRunId;
  const statusEl = statusElId ? document.getElementById(statusElId) : null;
  // While running, the export button becomes "Cancel"; clicking it stops the frame loop.
  const btn = buttonId ? document.getElementById(buttonId) : null;
  const btnLabel = btn ? btn.dataset.label || btn.textContent : "";
  if (btn) {
    btn.dataset.label = btnLabel;
    btn.textContent = "Cancel";
  }
  pngSequenceCancel = () => {
    cancelled = true;
  };
  const frameCount = Math.max(2, Math.round(loopDuration * fps));
  const digits = Math.max(4, String(frameCount).length);
  exportLiveView = { override: null }; // the preview keeps its own live clock while the frames render
  try {
    if (prepare) prepare();
    const files = [];
    // Each frame is PNG-encoded and its canvas dropped immediately (onFrame doesn't
    // keep a reference), so only one raw canvas is ever alive at a time — see
    // collectAnimationFrames' comment for why that matters at large sizes.
    const completed = await collectAnimationFrames({
      getSvgString, outWidth: width, outHeight: height, loopDuration, renderFn, frameCount, statusEl,
      statusPrefix: "Rendering",
      shouldContinue: () => isCurrent() && !cancelled,
      onFrame: async (canvas, i) => {
        const buf = await canvasToPngBuffer(canvas);
        const num = String(i + 1).padStart(digits, "0");
        files.push({ name: `${filenamePrefix}_${num}.png`, data: new Uint8Array(buf) });
      },
    });
    if (!isCurrent()) return; // superseded — drop the partial frames silently
    if (!completed || cancelled) {
      files.length = 0; // cancelled by the user: free the frames, write nothing
      if (statusEl) statusEl.textContent = "Export cancelled.";
      return;
    }
    const zipBytes = buildZip(files);
    const zipName = withFileCode(`${filenamePrefix}-frames.zip`);
    downloadBlob(new Blob([zipBytes], { type: "application/zip" }), zipName);
    if (statusEl) statusEl.textContent = `Saved ${zipName} — ${frameCount} frames at ${width}×${height}.`;
  } catch (err) {
    if (!isCurrent()) return; // a superseded run's failure is not worth reporting
    console.error(err);
    if (statusEl) statusEl.textContent = "PNG sequence export failed — see console for details.";
  } finally {
    // Only the run that still owns the clock may reset it; a superseded run doing this
    // would yank animTimeOverride out from under the export that replaced it.
    if (isCurrent()) {
      exportLiveView = null;
      if (cleanup) cleanup();
      animTimeOverride = null;
      renderFn();
      ensureAnimationRunning();
      pngSequenceCancel = null;
      if (btn) btn.textContent = btnLabel;
    }
  }
}

// --- Export layers as separate files (Ring editor only) ---
// No in-app animation export for Circle mode anymore — instead, this hands the artist
// the raw pieces to animate themselves in another program: every non-ring layer comes
// out as its own full-canvas PNG, frozen at its base rotation (animTimeOverride=0, so
// the live visualizer's current spin doesn't get baked in arbitrarily), and every ring
// is flattened into a single combined PNG since a plain circle has no visible rotation
// of its own. All files share the SAME 4096×4096 canvas, so stacking them in another
// program and rotating each around the canvas center reproduces the in-app orbit.
function sanitizeFilePart(str) {
  return str.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "layer";
}

// Options of the "Separate Layers" export, read from the panel.
function layersExportOptions() {
  return {
    format: document.getElementById("layersFormat").value === "svg" ? "svg" : "png",
    includeHidden: document.getElementById("layersIncludeHidden").checked,
    flatten: document.getElementById("layersFlatten").checked,
  };
}

// A layer is left out of the export when its own eye or its group's eye is off, unless the
// "include hidden layers" box is ticked.
function layerExportable(layer, opts) {
  return opts.includeHidden || !layerIsHidden(state, layer);
}

async function exportLayers() {
  const opts = layersExportOptions();
  if (opts.format === "svg") await exportLayersSvg(opts);
  else await exportLayersZip(opts);
}

// PNG: one full-canvas file per layer (plain rings flattened into one per bucket), zipped in
// stacking order. Without "flatten groups" each user group becomes a folder in the ZIP, with
// its own rings file; loose layers stay at the top level.
async function exportLayersZip(opts) {
  settleDraft();
  const statusEl = document.getElementById("layersExportStatus");
  const originalLayers = state.layers;
  const originalOverride = animTimeOverride;

  // A cut or gapped ring visibly turns, so it needs its own file like any other layer.
  // (a blend's start, end and in-betweens always get a file each, rings included)
  const isPlainRing = (l) => l.type === "ring" && visibleArc(l).full && !(groupOf(state, l) || {}).blend && !groupChainOf(state, l).some((g) => g.repeat);
  // a blend's in-betweens are exported as files of their own, between its start and end layer
  const exportable = blendRenderLayers(state).list.filter((l) => layerExportable(l, opts));
  const buckets = new Map(); // group id (or null) -> { folder, rings, others }, in stacking order
  for (const l of exportable) {
    if (l.mask || groupChainOf(state, l).some((g) => g.mask)) continue; // a mask (layer or whole group) is not a picture of its own: it cuts the files of the layers below it
    const chain = opts.flatten ? [] : groupChainOf(state, l); // folders follow the group tree
    const key = chain.map((g) => g.id).join("/");
    if (!buckets.has(key)) buckets.set(key, { folder: chain.map((g) => sanitizeFilePart(g.name)).join("/"), rings: [], others: [] });
    buckets.get(key)[isPlainRing(l) ? "rings" : "others"].push(l);
  }
  const totalSteps = [...buckets.values()].reduce((n, b) => n + (b.rings.length > 0 ? 1 : 0) + b.others.length, 0);

  if (totalSteps === 0) {
    if (statusEl) statusEl.textContent = "No layers to export.";
    return;
  }

  // The masks that cut a file: those above its layers in the same group (or an enclosing one).
  const pathKeys = (l) => l._path || groupChainOf(state, l).map((g) => "g" + g.id);
  // Mask units: a mask layer (path = its own groups) or the members of a mask group, one unit per occurrence
  // (path = the groups above that group). A unit is added to a file when the file's layers sit below it.
  const maskUnits = [];
  for (const l of exportable) if (layerIsActiveMask(state, l)) maskUnits.push({ layers: [l], parent: pathKeys(l), idx: exportable.indexOf(l) });
  for (const gr of state.groups) {
    if (!groupIsActiveMask(state, gr)) continue;
    const key = "g" + gr.id;
    const occ = new Map();
    for (const l of exportable) {
      const pk = pathKeys(l);
      const at = pk.indexOf(key);
      if (at < 0) continue;
      const pre = pk.slice(0, at + 1).join("/");
      if (!occ.has(pre)) occ.set(pre, { layers: [], parent: pk.slice(0, at), idx: exportable.indexOf(l) });
      occ.get(pre).layers.push(l);
    }
    maskUnits.push(...occ.values());
  }
  const withMasks = (members) => {
    const set = new Set(members);
    for (const u of maskUnits) {
      if (members.some((l) => exportable.indexOf(l) < u.idx && u.parent.every((k, i) => pathKeys(l)[i] === k))) u.layers.forEach((m) => set.add(m));
    }
    return exportable.filter((l) => set.has(l));
  };

  flushTextRasters();
  animTimeOverride = 0;
  exportShowHidden = opts.includeHidden;
  blendExpansionOff = true; // the list above already holds the in-betweens
  brushHiRes = true; // art brush bitmaps at export resolution
  exportLiveView = { layers: originalLayers, override: originalOverride }; // the preview keeps animating meanwhile
  try {
    const files = [];
    // every file shares one canvas: the square that holds the whole design (see ringExportHalf)
    state.layers = exportable;
    render();
    exportBoxOverride = ringExportHalf(document.getElementById("canvas"));
    const digits = Math.max(2, String(totalSteps).length);
    let step = 0;

    const captureCurrentLayers = async () => {
      render();
      const canvas = await rasterizeSvgToCanvas(getExportSvgString("canvas"), CANVAS_SIZE, CANVAS_SIZE);
      return canvasToPngBuffer(canvas);
    };
    const fileName = (folder, label) => `${folder ? folder + "/" : ""}${String(step).padStart(digits, "0")}_${label}.png`;

    for (const bucket of buckets.values()) {
      if (bucket.rings.length > 0) {
        step++;
        if (statusEl) statusEl.textContent = `Rendering layer ${step}/${totalSteps} (Rings)…`;
        state.layers = withMasks(bucket.rings);
        const buf = await captureCurrentLayers();
        files.push({ name: fileName(bucket.folder, "Rings"), data: new Uint8Array(buf) });
      }
      for (const layer of bucket.others) {
        step++;
        const label = layerDisplayName(layer) + (layer._repeatCopy != null ? ` (copy ${layer._repeatCopy + 1})` : "");
        if (statusEl) statusEl.textContent = `Rendering layer ${step}/${totalSteps} (${label})…`;
        state.layers = withMasks([layer]);
        const buf = await captureCurrentLayers();
        files.push({ name: fileName(bucket.folder, sanitizeFilePart(label)), data: new Uint8Array(buf) });
      }
    }

    const zipBytes = buildZip(files);
    const zipName = withFileCode("ornament-layers.zip");
    downloadBlob(new Blob([zipBytes], { type: "application/zip" }), zipName);
    if (statusEl) {
      statusEl.textContent = `Saved ${zipName} — ${files.length} layer(s) at ${CANVAS_SIZE}×${CANVAS_SIZE}, ready to rotate individually.`;
    }
  } catch (err) {
    console.error(err);
    if (statusEl) statusEl.textContent = "Layer export failed — see console for details.";
  } finally {
    exportLiveView = null;
    exportBoxOverride = null;
    exportShowHidden = false;
    blendExpansionOff = false;
    brushHiRes = false;
    state.layers = originalLayers;
    animTimeOverride = originalOverride;
    render();
    ensureAnimationRunning();
  }
}

// The layered SVG as a string: the artboard as drawn (frozen at t=0, editor extras stripped),
// re-wrapped so every layer is a named <g> (id and inkscape:label = the layer's name,
// inkscape:groupmode="layer") and every user group a named <g> around its layers, in the list's
// order. Illustrator takes the ids as layer names, Inkscape the labels, Affinity the ids. A
// layer's mirror twins stay inside its own <g>. Hidden layers and groups are left out, or kept
// with display:none (opts.includeHidden). Text is whatever the single-SVG export already makes
// of it. A global mask is applied to each layer rather than to one outer wrapper, so the layers
// stay direct children of the root (or of their group), where layer-aware apps look for them.
function buildLayersSvgString(opts) {
  settleDraft();
  flushTextRasters();
  const prevOverride = animTimeOverride;
  animTimeOverride = 0;
  exportShowHidden = opts.includeHidden;
  brushHiRes = true; // art brush bitmaps at export resolution
  let clone;
  let ringHalf = CANVAS_SIZE / 2;
  try {
    render();
    ringHalf = ringExportHalf(document.getElementById("canvas"));
    clone = document.getElementById("canvas").cloneNode(true);
  } finally {
    brushHiRes = false;
    exportShowHidden = false;
    animTimeOverride = prevOverride;
    render();
  }
  clone.querySelectorAll(".editor-only").forEach((el) => el.remove());
  clone.removeAttribute("style");
  clone.setAttribute("xmlns", SVG_NS);
  clone.setAttributeNS("http://www.w3.org/2000/xmlns/", "xmlns:inkscape", INKSCAPE_NS);
  applyRingExportBox(clone, ringHalf);

  const content = clone.firstElementChild; // the artwork wrapper render() puts first
  const mask = content.getAttribute("mask");
  const layerById = new Map(state.layers.map((l) => [l.id, l]));
  const used = existingSvgIds(clone);
  const make = (name) => {
    const el = document.createElementNS(SVG_NS, "g");
    setSvgNames(el, name, used, true);
    return el;
  };
  const hideIf = (el, hidden) => {
    if (hidden) el.setAttribute("style", "display:none");
  };

  const buildLayer = (unit) => {
    const first = unit.els[0];
    const strip = (el) => {
      for (const a of ["data-layer-id", "data-blend-step", "data-blend-group", "data-blend-start", "data-repeat-copy", "data-repeat-group", "data-repeat-src", "class"]) el.removeAttribute(a);
    };
    if (first.dataset.blendStep != null) {
      // an in-between of a blend: a named sub-group of the blend group
      const bg = state.groups.find((g) => g.id === Number(first.dataset.blendGroup));
      if (!opts.includeHidden && bg && bg.visible === false) return null;
      const wrap = make(`Blend step ${first.dataset.blendStep}`);
      for (const el of unit.els) {
        strip(el);
        wrap.appendChild(el);
      }
      if (mask) wrap.setAttribute("mask", mask);
      return wrap;
    }
    // a copy made by Repeat is named after the layer it copies
    const layer = layerById.get(first.dataset.repeatSrc != null ? Number(first.dataset.repeatSrc) : unit.id);
    if (!layer) return null;
    if (!opts.includeHidden && layerIsHidden(state, layer)) return null;
    const wrap = make(layer.name);
    for (const el of unit.els) {
      strip(el);
      wrap.appendChild(el);
    }
    if (mask) wrap.setAttribute("mask", mask);
    hideIf(wrap, layer.visible === false);
    return wrap;
  };

  // The artwork as a tree of wrappers (see layerParentFor): group wrappers (data-group-id) nest, a
  // Repeat copy has its own wrapper (data-repeat-wrap) inside the repeating group. Each becomes a named <g>.
  const groupOfEl = (el) => state.groups.find((g) => g.id === Number(el.dataset.groupId));
  const build = (parent, skipRepeat) => {
    const out = [];
    let lastUnit = null;
    for (const el of [...parent.children]) {
      if (!el.dataset) continue;
      if (el.dataset.layerId != null) {
        const id = Number(el.dataset.layerId);
        if (lastUnit && lastUnit.id === id) lastUnit.els.push(el);
        else {
          lastUnit = { id, els: [el] };
          const slot = { unit: lastUnit };
          out.push(slot);
        }
        continue;
      }
      lastUnit = null;
      if (el.dataset.maskWrap != null) out.push({ maskWrap: el });
      else if (el.dataset.groupId != null) out.push({ group: el });
      else if (el.dataset.repeatWrap != null && !skipRepeat) out.push({ flat: el }); // outside a repeating group: just its contents
    }
    const nodes = [];
    for (const it of out) {
      if (it.unit) {
        const w = buildLayer(it.unit);
        if (w) nodes.push(w);
      } else if (it.group) nodes.push(...buildGroupEl(it.group));
      else if (it.maskWrap) nodes.push(...buildMaskWrap(it.maskWrap));
      else nodes.push(...build(it.flat, false));
    }
    return nodes;
  };
  // A mask layer's cut: the <mask> element is named after the layer ("Mask: Text 5") and sits beside a named
  // <g mask="..."> that holds the layers below it.
  const buildMaskWrap = (el) => {
    const maskEl = el.querySelector(":scope > mask");
    const name = el.dataset.maskName || "Mask";
    const wrap = make(`Cut by ${name.replace(/^Mask: /, "")}`);
    if (maskEl) {
      setSvgNames(maskEl, name, used, false);
      wrap.setAttribute("mask", `url(#${maskEl.getAttribute("id")})`);
    }
    build(el, false).forEach((n) => wrap.appendChild(n));
    return maskEl ? [maskEl, wrap] : [wrap];
  };
  const buildGroupEl = (el) => {
    const group = groupOfEl(el);
    if (opts.flatten || !group) return build(el, false);
    if (!opts.includeHidden && group.visible === false) return [];
    const gEl = make(group.name);
    if (group.repeat) {
      // Repeat: one named sub-group per copy; the original is copy 1
      const sub1 = make("Repeat copy 1");
      build(el, true).forEach((n) => sub1.appendChild(n));
      gEl.appendChild(sub1);
      for (const r of [...el.children]) {
        if (!r.dataset || r.dataset.repeatWrap == null) continue;
        const sub = make(`Repeat copy ${Number(r.dataset.repeatK) + 1}`);
        build(r, false).forEach((n) => sub.appendChild(n));
        gEl.appendChild(sub);
      }
    } else build(el, false).forEach((n) => gEl.appendChild(n));
    hideIf(gEl, group.visible === false);
    return [gEl];
  };
  const out = build(content, false);
  const maskDefs = mask ? [...content.children].filter((el) => el.tagName.toLowerCase() === "defs") : [];
  clone.replaceChildren(...maskDefs, ...out);
  return new XMLSerializer().serializeToString(clone);
}

async function exportLayersSvg(opts) {
  const statusEl = document.getElementById("layersExportStatus");
  try {
    const svgString = buildLayersSvgString(opts);
    const name = withFileCode("ornament-layers.svg");
    downloadBlob(new Blob([svgString], { type: "image/svg+xml" }), name);
    const count = (svgString.match(/inkscape:groupmode="layer"/g) || []).length;
    if (statusEl) statusEl.textContent = `Saved ${name} — ${count} named layer/group element(s).`;
  } catch (err) {
    console.error(err);
    if (statusEl) statusEl.textContent = "Layer export failed — see console for details.";
  }
}

// --- Estimated export size ---
// Resolution is fixed once you know the tile size (PNG Sequence stays full resolution),
// so what the loop-duration slider and layer count actually change is frame count and
// per-frame compressibility — that's what makes a size estimate worth calculating
// instead of just quoting a vague number.
//
// Per-frame KB = a per-frame floor (detail that doesn't scale with canvas area) plus a
// rate-per-megapixel, both growing with layer count, then scaled by roughness.
//
// Recalibrated after real exports came in up to 2.3x OVER the old model's stated maximum.
// Two compounding causes, both measured rather than guessed:
//   1. The old fit predated the roughness feature entirely. Roughness adds a great deal
//      of fine edge detail, which is exactly what PNG's DEFLATE pass struggles to
//      compress — measured 1.2-1.7x more bytes at roughness 50 than at 0.
//   2. It had almost no per-frame floor (5-15 KB), so it badly undershot smaller tiles,
//      where detail dominates and area doesn't. Measured KB-per-megapixel is far higher
//      at 800px wide (122-149) than at 4000px (53-89) for the very same design, because
//      widening a tile spreads the same content over more pixels rather than adding
//      proportionally more of it.
// Coefficients below are set so the HIGH track sits above every one of those real
// measurements with headroom, since an estimate a user can exceed is worse than a loose
// one. Still a ballpark — real designs vary continuously.
function estimatePngSequenceRangeMB(fullWidth, fullHeight, loopDuration, fps, layerCount, roughness = 0) {
  const megapixels = (fullWidth * fullHeight) / 1e6;
  const frames = Math.max(2, Math.round(loopDuration * fps));
  const roughFactor = 1 + roughness / 100; // 0 -> 1x, 50 -> 1.5x, 100 -> 2x
  const lowPerFrameKB = (3 + 1.5 * layerCount + (3 + 2 * layerCount) * megapixels) * roughFactor;
  const highPerFrameKB = (10 + 6 * layerCount + (10 + 7 * layerCount) * megapixels) * roughFactor;
  return { lowMB: (lowPerFrameKB * frames) / 1024, highMB: (highPerFrameKB * frames) / 1024 };
}

function formatMB(mb) {
  if (mb < 1) return `${Math.round(mb * 1000)} KB`;
  if (mb < 10) return `${mb.toFixed(1)} MB`;
  return `${Math.round(mb)} MB`;
}

function renderSizeEstimate(elId, fullWidth, fullHeight, loopDuration, fps, layerCount, roughness) {
  const el = document.getElementById(elId);
  if (!el) return;
  const { lowMB, highMB } = estimatePngSequenceRangeMB(fullWidth, fullHeight, loopDuration, fps, layerCount, roughness);
  el.textContent = `≈ ${formatMB(lowMB)}–${formatMB(highMB)} (estimated)`;
}

function updateAllAnimSizeEstimates() {
  renderSizeEstimate("smAnimSizeEstimate", smState.tileWidth, SM_HEIGHT, smState.loopDuration, smState.fps, smState.layers.length, smState.roughness);
}

// Recalculated 1s after the user stops adjusting a loop-duration/fps control, rather
// than on every single tick of the slider — it's cheap arithmetic either way, but
// debouncing keeps it from visibly flickering mid-drag.
let animSizeEstimateTimer = null;
function scheduleAnimSizeEstimateUpdate() {
  clearTimeout(animSizeEstimateTimer);
  animSizeEstimateTimer = setTimeout(updateAllAnimSizeEstimates, 1000);
}

// smLoopDuration didn't have this wiring at all yet — the control existed but changing
// it never actually touched smState.loopDuration. Mirrors loopDurationInput above.
function smLoopDurationInput(e) {
  if (!smHistoryGestureOpen) {
    smHistoryGestureOpen = true;
    smPushHistory();
  }
  smState.loopDuration = Math.max(0.5, Number(e.target.value));
  smSetFieldValue("smLoopDuration", smState.loopDuration);
  smRender();
  scheduleAnimSizeEstimateUpdate();
}
document.getElementById("smLoopDuration").addEventListener("input", smLoopDurationInput);
document.getElementById("smLoopDuration").addEventListener("change", () => (smHistoryGestureOpen = false));
document.getElementById("smLoopDurationNum").addEventListener("input", smLoopDurationInput);
document.getElementById("smLoopDurationNum").addEventListener("change", () => (smHistoryGestureOpen = false));

// Mirrors smLoopDurationInput — fps doesn't affect the live preview (only export), so
// no smRender() call, just the size estimate (frame count scales directly with fps).
function smFpsInput(e) {
  if (!smHistoryGestureOpen) {
    smHistoryGestureOpen = true;
    smPushHistory();
  }
  smState.fps = Math.min(60, Math.max(1, Number(e.target.value)));
  smSetFieldValue("smFps", smState.fps);
  scheduleAnimSizeEstimateUpdate();
}
document.getElementById("smFps").addEventListener("input", smFpsInput);
document.getElementById("smFps").addEventListener("change", () => (smHistoryGestureOpen = false));
document.getElementById("smFpsNum").addEventListener("input", smFpsInput);
document.getElementById("smFpsNum").addEventListener("change", () => (smHistoryGestureOpen = false));

document.getElementById("exportSvgBtn").addEventListener("click", () => exportSvg("canvas", "ornament.svg"));
// The Circle editor's PNG: the 4096 px square centred on the ring centre, transparent. Save Project writes the same
// image with the project inside; plain Export PNG has no project in it. `background` (optional) fills behind the
// artwork; nothing passes one at the moment.
function paintBackground(canvas, background) {
  if (!background) return canvas;
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext("2d");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(canvas, 0, 0);
  return out;
}
async function renderCircleExportCanvas(background) {
  const svgString = withFrozenAnimation(() => getExportSvgString("canvas"), render);
  return paintBackground(await rasterizeSvgToCanvas(svgString, CANVAS_SIZE, CANVAS_SIZE), background);
}
document.getElementById("exportPngBtn").addEventListener("click", async () => {
  try {
    const canvas = await renderCircleExportCanvas();
    canvas.toBlob((blob) => downloadBlob(blob, withFileCode("ornament.png")), "image/png");
  } catch (e) {
    console.error(e);
  }
});
document.getElementById("exportStraightSvgBtn").addEventListener("click", () => {
  if (!straightPreviewOn) renderStraight(); // hidden preview: render it just for this export
  exportSvg("straightCanvas", "ornament-straight.svg");
});
// A large ring's unrolled circumference can run into five figures of pixels wide —
// capped on the longer side so the PNG stays a sane file size. SVG stays uncapped since
// it's vector; there's no pixel count to cap.
const STRAIGHT_PREVIEW_MAX_DIMENSION = 12812;
document.getElementById("exportStraightPngBtn").addEventListener("click", () => {
  if (!straightPreviewOn) renderStraight(); // hidden preview: render it just for this export
  const scale = Math.min(1, STRAIGHT_PREVIEW_MAX_DIMENSION / Math.max(straightExportWidth, straightExportHeight));
  const width = Math.max(1, Math.round(straightExportWidth * scale));
  const height = Math.max(1, Math.round(straightExportHeight * scale));
  exportPng("straightCanvas", "ornament-straight.png", width, height);
});
document.getElementById("exportLayersBtn").addEventListener("click", exportLayers);

// ============================================================
// CIRCLE ANIMATION EXPORT — a transparent PNG sequence (zipped) of one seamless loop of the Circle
// editor, exactly as the live preview draws it (masks, Repeat, Blend, groups, text). Layers spin at
// plain degrees/second, so a loop is only seamless when every animated layer has made a whole number
// of turns. Where the exact common loop is too long (random speeds usually are), the export snaps each
// speed to the nearest whole number of turns in a chosen loop length (see snapSpeedToLoop) — for the
// export only, the project's real speeds are never touched.
// ============================================================
const circleAnim = { size: 1080, fps: 30, loopOverride: null, armedKey: null };
const CIRCLE_ANIM_AUTO_MIN = 4;
const CIRCLE_ANIM_AUTO_MAX = 30;
const CIRCLE_ANIM_LOOP_MIN = 1;
const CIRCLE_ANIM_LOOP_MAX = 120;
const CIRCLE_ANIM_WARN_MB = 1500;
let circleAnimRunning = false;

function gcdInt(a, b) {
  while (b) [a, b] = [b, a % b];
  return a;
}

function fmtAnimNum(x) {
  return String(Math.round(x * 100) / 100);
}

// Every distinct export speed that shapes the picture, with the layers that have it. Uses the list the
// preview really draws (Blend in-betweens and Repeat copies included: their speeds are their own, or follow
// their source's switch, see exportBaseSpeed), and leaves out speed 0, layers switched off and anything hidden.
function circleAnimSpeeds() {
  const byKey = new Map();
  for (const l of blendRenderLayers(state).list) {
    const s = exportBaseSpeed(l);
    if (!s || !Number.isFinite(s) || layerIsHidden(state, l)) continue;
    let e = byKey.get(s);
    if (!e) byKey.set(s, (e = { speed: s, names: new Set() }));
    e.names.add(layerDisplayName(l)); // Repeat copies share their source's name, so they list once
  }
  return [...byKey.values()].map((e) => ({ speed: e.speed, names: [...e.names] }));
}

// One row per project layer that is animated and shown (the switchable ones), in stacking order.
function circleAnimRows() {
  for (const id of [...circleAnimOff]) if (!state.layers.some((l) => l.id === id)) circleAnimOff.delete(id); // deleted layers drop out
  return state.layers
    .filter((l) => Number.isFinite(l.animSpeed) && l.animSpeed && !layerIsHidden(state, l))
    .map((l) => ({ id: l.id, name: layerDisplayName(l), speed: l.animSpeed, on: !circleAnimOff.has(l.id) }));
}

// The loop to export. exactT = smallest time at which every speed has made whole turns: with v = |speed|
// in 1/10000 deg/s and g = gcd of all v, that is 360*10000/g seconds. Used as is when <= 30 s; otherwise
// (or when the user types a length) the best whole-turn snap is searched, in 0.5 s steps from 4 to 30 s,
// minimising the largest relative speed change (only lengths that hold a whole number of frames).
function planCircleAnim() {
  const entries = circleAnimSpeeds();
  const rows = circleAnimRows();
  if (!entries.length) return { nothing: true, rows };
  const g = entries.reduce((a, e) => gcdInt(a, Math.max(1, Math.round(Math.abs(e.speed) * 1e4))), 0);
  const exactT = 3.6e6 / g;
  const worst = (L) => entries.reduce((m, e) => Math.max(m, Math.abs(snapSpeedToLoop(e.speed, L) - e.speed) / Math.abs(e.speed)), 0);
  let autoL;
  if (exactT <= CIRCLE_ANIM_AUTO_MAX) {
    autoL = exactT;
    if (autoL < 1) autoL = exactT * Math.ceil(1 / exactT - 1e-9); // very fast spins: repeat the short loop until it is at least 1 s
  } else {
    let best = Infinity;
    for (let L = CIRCLE_ANIM_AUTO_MIN; L <= CIRCLE_ANIM_AUTO_MAX + 1e-9; L += 0.5) {
      const fr = L * circleAnim.fps;
      if (Math.abs(fr - Math.round(fr)) > 1e-9) continue;
      const c = worst(L);
      if (c < best - 1e-12) {
        best = c;
        autoL = L;
      }
    }
    if (autoL == null) autoL = CIRCLE_ANIM_AUTO_MAX;
  }
  const manual = circleAnim.loopOverride != null;
  const L = manual ? Math.min(CIRCLE_ANIM_LOOP_MAX, Math.max(CIRCLE_ANIM_LOOP_MIN, circleAnim.loopOverride)) : autoL;
  const maxChangePct = worst(L) * 100;
  const frames = Math.max(2, Math.round(L * circleAnim.fps));
  return {
    entries: entries.map((e) => ({ ...e, to: snapSpeedToLoop(e.speed, L) })),
    rows: rows.map((r) => ({ ...r, to: r.on ? snapSpeedToLoop(r.speed, L) : 0 })),
    exactT, autoL, L, manual, frames,
    maxChangePct,
    exact: maxChangePct < 1e-4,
  };
}

// Frames are held in memory until the ZIP is built, so the estimate's upper end is what the guard checks.
// Measured: a 7-layer design at 1080 px came to 0.41 MB per megapixel per frame (full-ring art on a transparent
// square, much bigger than the Straight tile the shared estimator was fitted on), so Circle has its own rough range.
function circleAnimEstimate(plan) {
  const megapixels = (circleAnim.size * circleAnim.size) / 1e6;
  return { lowMB: 0.2 * megapixels * plan.frames, highMB: 0.7 * megapixels * plan.frames };
}

let circleAnimRowsSig = "";

// The per-layer list: a bullet, the name, old -> new speed, and a switch "animate in export".
function renderCircleAnimRows(rows) {
  const box = document.getElementById("caDetail");
  const fmt = (r) => {
    if (!r.on) return `${fmtAnimNum(r.speed)} °/s, still`;
    const pct = ((r.to - r.speed) / r.speed) * 100;
    if (Math.abs(pct) < 0.05) return `${fmtAnimNum(r.speed)} °/s`;
    return `${fmtAnimNum(r.speed)} → ${fmtAnimNum(r.to)} °/s (${pct > 0 ? "+" : "−"}${Math.abs(pct) >= 1000 ? Math.round(Math.abs(pct)) : fmtAnimNum(Math.abs(pct))} %)`;
  };
  const sig = JSON.stringify(rows.map((r) => [r.id, r.name, r.on, fmt(r)]));
  if (sig === circleAnimRowsSig) return;
  circleAnimRowsSig = sig;
  box.textContent = "";
  for (const r of rows) {
    const row = document.createElement("label");
    row.className = "ca-row" + (r.on ? "" : " off");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = r.on;
    cb.dataset.layerId = String(r.id);
    cb.title = "Animate this layer in the export. Off: it stays still in the exported clip (the project keeps its speed).";
    const bullet = document.createElement("span");
    bullet.className = "ca-bullet";
    bullet.textContent = "•";
    const name = document.createElement("span");
    name.className = "ca-name";
    name.textContent = r.name;
    const val = document.createElement("span");
    val.className = "ca-val";
    val.textContent = fmt(r);
    row.title = `${r.name}: ${fmt(r)}`;
    row.append(bullet, name, val, cb);
    box.appendChild(row);
  }
}

function updateCircleAnimPanel() {
  const btn = document.getElementById("caExportBtn");
  if (!btn || circleAnimRunning) return;
  const info = document.getElementById("caInfo");
  const est = document.getElementById("caEstimate");
  const loopEl = document.getElementById("caLoop");
  const plan = planCircleAnim();
  btn.disabled = !!plan.nothing;
  renderCircleAnimRows(plan.rows);
  info.title = "";
  if (plan.nothing) {
    info.textContent = plan.rows.length ? "Every animated layer is switched off." : "Nothing is animated.";
    est.textContent = "";
    return;
  }
  if (document.activeElement !== loopEl) loopEl.value = fmtAnimNum(plan.L);
  document.getElementById("caLoopAuto").classList.toggle("active", !plan.manual);
  if (plan.exact) {
    info.textContent = `Loop: exact, ${fmtAnimNum(plan.L)} s`;
  } else {
    const pct = plan.maxChangePct >= 1000 ? ">1000" : plan.maxChangePct < 0.1 ? plan.maxChangePct.toFixed(3) : fmtAnimNum(plan.maxChangePct);
    info.textContent = `Loop: ${fmtAnimNum(plan.L)} s${plan.manual ? " (set by hand)" : ""} — speeds adjusted for a seamless loop: max change ${pct} %`;
    if (plan.exactT > CIRCLE_ANIM_AUTO_MAX) info.title = `(exact common loop would be ${fmtAnimNum(plan.exactT)} s)`;
  }
  const { lowMB, highMB } = circleAnimEstimate(plan);
  est.textContent = `${plan.frames} frames · ≈ ${formatMB(lowMB)}–${formatMB(highMB)} (estimated)`;
}

// The export square must hold the design at every moment of the loop, not just the instant of the
// click: a rotating, off-centre shape reaches a different distance from the centre as it turns. So
// the extent is measured at 24 instants across the loop (with the loop's own speeds) and the largest
// wins, plus 1.5 % margin when it exceeds the default 4096 box (between two samples it can reach a bit further).
function measureCircleAnimHalf(L, frames) {
  const svg = document.getElementById("canvas");
  const samples = Math.min(frames, 24);
  let half = CANVAS_SIZE / 2;
  for (let j = 0; j < samples; j++) {
    animTimeOverride = (j / samples) * L;
    render();
    half = Math.max(half, ringExportHalf(svg));
  }
  return half > CANVAS_SIZE / 2 ? Math.ceil(half * 1.015) : half;
}

function startCircleAnimExport() {
  const status = document.getElementById("caStatus");
  const plan = planCircleAnim();
  if (plan.nothing) {
    status.textContent = "Nothing is animated.";
    return;
  }
  const { highMB } = circleAnimEstimate(plan);
  const key = `${circleAnim.size}|${circleAnim.fps}|${plan.L}|${plan.frames}|${state.layers.length}`;
  if (highMB > CIRCLE_ANIM_WARN_MB && circleAnim.armedKey !== key) {
    circleAnim.armedKey = key;
    status.textContent = `Large export: up to ≈ ${formatMB(highMB)} is held in memory while it renders. Click PNG Sequence again to start.`;
    return;
  }
  circleAnim.armedKey = null;
  circleAnimRunning = true;
  const { L, frames } = plan;
  exportPngSequence({
    getSvgString: () => getExportSvgString("canvas"),
    width: circleAnim.size,
    height: circleAnim.size,
    loopDuration: L,
    fps: circleAnim.fps,
    renderFn: render,
    filenamePrefix: "ornament-circle",
    statusElId: "caStatus",
    buttonId: "caExportBtn",
    prepare: () => {
      settleDraft();
      flushTextRasters();
      exportSpeedL = L;
      brushHiRes = true; // art brush bitmaps at export resolution, like the still PNG
      exportBoxOverride = measureCircleAnimHalf(L, frames);
    },
    cleanup: () => {
      exportSpeedL = null;
      exportBoxOverride = null;
      brushHiRes = false;
    },
  }).finally(() => {
    circleAnimRunning = false;
    updateCircleAnimPanel();
  });
}

(function initCircleAnimPanel() {
  const btn = document.getElementById("caExportBtn");
  if (!btn) return;
  const sizeEl = document.getElementById("caSize");
  const fpsEl = document.getElementById("caFps");
  const loopEl = document.getElementById("caLoop");
  sizeEl.value = String(circleAnim.size);
  fpsEl.value = String(circleAnim.fps);
  const changed = () => {
    circleAnim.armedKey = null;
    document.getElementById("caStatus").textContent = "";
    updateCircleAnimPanel();
  };
  sizeEl.addEventListener("change", () => {
    circleAnim.size = Number(sizeEl.value);
    changed();
  });
  fpsEl.addEventListener("change", () => {
    circleAnim.fps = Number(fpsEl.value);
    changed();
  });
  loopEl.addEventListener("change", () => {
    const v = Number(String(loopEl.value).replace(",", "."));
    circleAnim.loopOverride = Number.isFinite(v) && v > 0 ? v : null;
    loopEl.blur();
    changed();
  });
  loopEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") loopEl.blur();
  });
  document.getElementById("caLoopAuto").addEventListener("click", () => {
    circleAnim.loopOverride = null;
    changed();
  });
  document.getElementById("caDetail").addEventListener("change", (e) => {
    const cb = e.target.closest("input[type=checkbox]");
    if (!cb) return;
    const id = Number(cb.dataset.layerId);
    if (cb.checked) circleAnimOff.delete(id);
    else circleAnimOff.add(id);
    changed();
  });
  btn.addEventListener("click", () => {
    if (circleAnimRunning) {
      if (pngSequenceCancel) pngSequenceCancel();
      return;
    }
    startCircleAnimExport();
  });
  // Speeds change from many places (sliders, randomize, undo, blend/repeat edits, project load): a light
  // poll keeps the loop readout current without wiring every one of them. Only while the panel is on screen.
  setInterval(() => {
    if (!circleAnimRunning && !document.hidden && btn.offsetParent !== null) updateCircleAnimPanel();
  }, 600);
  updateCircleAnimPanel();
})();

// "Show Straight preview" toggle (Ring mode). Off: the strip and its gap are gone and render() skips it entirely.
// Remembered in this browser (localStorage, best effort), not in projects.
(function initStraightPreviewToggle() {
  const KEY = "ornamentAtelier.showStraightPreview";
  const box = document.getElementById("straightPreviewToggle");
  const block = document.getElementById("straightPreviewBlock");
  try { if (localStorage.getItem(KEY) === "0") straightPreviewOn = false; } catch (_) { /* storage blocked */ }
  const apply = () => {
    box.setAttribute("aria-pressed", straightPreviewOn ? "true" : "false");
    block.style.display = straightPreviewOn ? "" : "none";
  };
  apply();
  box.addEventListener("click", () => {
    straightPreviewOn = !straightPreviewOn;
    try { localStorage.setItem(KEY, straightPreviewOn ? "1" : "0"); } catch (_) { /* storage blocked */ }
    apply();
    if (straightPreviewOn) render(); // rebuild the strip (it was skipped while hidden)
  });
})();

// ============================================================
// STRAIGHT MODE — a seamless repeating tile, independent of the circular ring editor
// above (different project, same workflow). Items repeat evenly across a straight,
// adjustable-width tile instead of around a circle. The preview always renders three
// copies of the tile side by side so seams are visible immediately; only the center
// copy is what actually exports. There's no analog of followRing/bend here (nothing
// curves), so items just use layer.rotation directly.
// ============================================================

const SM_HEIGHT = 1000;
const SM_CENTER_Y = SM_HEIGHT / 2;

const smState = {
  tileWidth: 800,
  layers: [],
  groups: [],
  activeLayerId: null,
  loopDuration: 6,
  fps: 24,
  mask: createDefaultMask(),
  roughness: 50,
  scaleStrokes: false,
  brush: brushDefault(), // global art brush (replaces Roughness when its id is not "none")
};
let smNextLayerId = 1;

function smCreateGuideLayer(name) {
  return { id: smNextLayerId++, type: "guide", name, position: 0, visible: true, strokeWidth: 5, strokeColor: "#e0e0e0" };
}

function smCreateMotifLayer(name) {
  return {
    id: smNextLayerId++,
    type: "motif",
    name,
    position: 0,
    visible: true,
    imageDataUrl: null,
    imageName: null,
    imageEl: null,
    naturalWidth: 0,
    naturalHeight: 0,
    size: 300,
    count: 4,
    startOffset: 0,
    rotation: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    animSpeed: 0,
  };
}

function smCreateTextLayer(name) {
  return {
    id: smNextLayerId++,
    type: "text",
    name,
    position: 0,
    visible: true,
    ...textDefaults(),
    size: 60,
    count: 2,
    startOffset: 0,
    rotation: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    animSpeed: 0,
  };
}

function smCreateLineLayer(name) {
  return {
    id: smNextLayerId++,
    type: "line",
    name,
    position: 0,
    visible: true,
    count: 6,
    startOffset: 0,
    rotation: 0,
    strokeWidth: 5,
    strokeColor: "#e0e0e0",
    length: 200,
    animSpeed: 0,
  };
}

function smCreateShapeLayer(name) {
  return {
    id: smNextLayerId++,
    type: "shape",
    name,
    position: 0,
    visible: true,
    shapeKind: "circle",
    size: 50,
    sizeY: 50,
    lockRatio: true,
    fillColor: "#e0e0e0",
    fillOpacity: 0,
    strokeWidth: 5,
    strokeColor: "#e0e0e0",
    count: 4,
    startOffset: 0,
    rotation: 0,
    animSpeed: 0,
    flip: false,
    flipHorizontal: false,
    alternateFlip: false,
    flipOffset: 0,
  };
}

function smGetActiveLayer() {
  return smState.layers.find((l) => l.id === smState.activeLayerId) || null;
}

// Same reasoning as convertLayerType (circle mode) — Guide is missing
// count/startOffset/rotation, same as Ring there, and falls out of the loop the same way.
function smConvertLayerType(layer, newType) {
  const factories = { guide: smCreateGuideLayer, motif: smCreateMotifLayer, line: smCreateLineLayer, shape: smCreateShapeLayer, text: smCreateTextLayer };
  const fresh = factories[newType](layer.name);
  fresh.id = layer.id;
  for (const key of ["position", "count", "startOffset", "rotation", "animSpeed", "visible", "flip", "flipHorizontal", "alternateFlip", "flipOffset"]) {
    if (key in fresh && key in layer) fresh[key] = layer[key];
  }
  carryMotifLook(layer, fresh);
  if (layer.opacity != null) fresh.opacity = layer.opacity;
  return fresh;
}

// --- History (undo) — mirrors the circular mode's, operating on smState ---

const smHistoryStack = [];
const smRedoStack = [];
let smHistoryGestureOpen = false;

function smPushHistory() {
  smHistoryStack.push({
    layers: snapshotLayers(smState.layers),
    groups: JSON.parse(JSON.stringify(smState.groups)),
    activeLayerId: smState.activeLayerId,
    tileWidth: smState.tileWidth,
    loopDuration: smState.loopDuration,
    fps: smState.fps,
    mask: JSON.parse(JSON.stringify(smState.mask)),
    roughness: smState.roughness,
    scaleStrokes: smState.scaleStrokes,
    brush: { ...smState.brush },
  });
  if (smHistoryStack.length > HISTORY_LIMIT) smHistoryStack.shift();
  smRedoStack.length = 0; // a fresh change invalidates whatever redo branch existed
}

function smUndo() {
  if (smHistoryStack.length === 0) return;
  smRedoStack.push({
    layers: snapshotLayers(smState.layers),
    groups: JSON.parse(JSON.stringify(smState.groups)),
    activeLayerId: smState.activeLayerId,
    tileWidth: smState.tileWidth,
    loopDuration: smState.loopDuration,
    fps: smState.fps,
    mask: JSON.parse(JSON.stringify(smState.mask)),
    roughness: smState.roughness,
    scaleStrokes: smState.scaleStrokes,
    brush: { ...smState.brush },
  });
  const snap = smHistoryStack.pop();
  smState.layers = snap.layers;
  smState.groups = snap.groups || [];
  smState.activeLayerId = snap.activeLayerId;
  smState.tileWidth = snap.tileWidth;
  smState.loopDuration = snap.loopDuration ?? smState.loopDuration;
  smState.fps = snap.fps ?? smState.fps;
  smState.mask = snap.mask;
  smState.roughness = snap.roughness ?? smState.roughness;
  smState.scaleStrokes = snap.scaleStrokes ?? smState.scaleStrokes;
  smState.brush = snap.brush ? { ...snap.brush } : smState.brush;
  refreshBrushControls();
  smSetFieldValue("smTileWidth", smState.tileWidth);
  smSetFieldValue("smLoopDuration", smState.loopDuration);
  smSetFieldValue("smFps", smState.fps);
  smSetFieldValue("smRoughness", smState.roughness);
  reloadMissingImages(smState.layers, smRender);
  smRenderLayerList();
  smRefreshControls();
  smRefreshMaskControls();
  smRender();
  ensureAnimationRunning(); // same reasoning as undo() in circle mode
}

function smRedo() {
  if (smRedoStack.length === 0) return;
  smHistoryStack.push({
    layers: snapshotLayers(smState.layers),
    groups: JSON.parse(JSON.stringify(smState.groups)),
    activeLayerId: smState.activeLayerId,
    tileWidth: smState.tileWidth,
    loopDuration: smState.loopDuration,
    fps: smState.fps,
    mask: JSON.parse(JSON.stringify(smState.mask)),
    roughness: smState.roughness,
    scaleStrokes: smState.scaleStrokes,
    brush: { ...smState.brush },
  });
  const snap = smRedoStack.pop();
  smState.layers = snap.layers;
  smState.groups = snap.groups || [];
  smState.activeLayerId = snap.activeLayerId;
  smState.tileWidth = snap.tileWidth;
  smState.loopDuration = snap.loopDuration ?? smState.loopDuration;
  smState.fps = snap.fps ?? smState.fps;
  smState.mask = snap.mask;
  smState.roughness = snap.roughness ?? smState.roughness;
  smState.scaleStrokes = snap.scaleStrokes ?? smState.scaleStrokes;
  smState.brush = snap.brush ? { ...snap.brush } : smState.brush;
  refreshBrushControls();
  smSetFieldValue("smTileWidth", smState.tileWidth);
  smSetFieldValue("smLoopDuration", smState.loopDuration);
  smSetFieldValue("smFps", smState.fps);
  smSetFieldValue("smRoughness", smState.roughness);
  reloadMissingImages(smState.layers, smRender);
  smRenderLayerList();
  smRefreshControls();
  smRefreshMaskControls();
  smRender();
  ensureAnimationRunning(); // same reasoning as undo() in circle mode
}

// --- Layer management (mirrors the circular mode's, operating on smState) ---

function smAddGuideLayer() {
  smPushHistory();
  const layer = smCreateGuideLayer(`Guide ${smNextLayerId}`);
  smState.layers.push(layer);
  smState.activeLayerId = layer.id;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

function smAddMotifLayer() {
  smPushHistory();
  const layer = smCreateMotifLayer(`Asset ${smNextLayerId}`);
  smState.layers.push(layer);
  smState.activeLayerId = layer.id;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

function smAddTextLayer() {
  smPushHistory();
  const layer = smCreateTextLayer(`Text ${smNextLayerId}`);
  smState.layers.push(layer);
  smState.activeLayerId = layer.id;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

function smAddLineLayer() {
  smPushHistory();
  const layer = smCreateLineLayer(`Line ${smNextLayerId}`);
  smState.layers.push(layer);
  smState.activeLayerId = layer.id;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

function smAddShapeLayer() {
  smPushHistory();
  const layer = smCreateShapeLayer(`Shape ${smNextLayerId}`);
  smState.layers.push(layer);
  smState.activeLayerId = layer.id;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

function smDuplicateLayer() {
  duplicateSelection(smApi);
}

function smRemoveLayer() {
  removeSelection(smApi);
}

function smClearLayers() {
  if (smState.layers.length === 0) return;
  smPushHistory();
  smState.layers = [];
  smState.groups = [];
  smState.activeLayerId = null;
  smRenderLayerList();
  smRefreshControls();
  smRender();
}

// -4..4 tile-widths per loop — Guide excluded, same reasoning as Ring in Circle mode.
function smRandomizeAnimSpeeds() {
  const targets = smState.layers.filter((l) => l.type !== "guide");
  if (targets.length === 0) return;
  smPushHistory();
  for (const l of targets) l.animSpeed = Math.floor(Math.random() * 9) - 4;
  smRefreshControls();
  smRender();
  ensureAnimationRunning();
}

// Same reasoning as zeroAnimSpeeds (circle mode).
function smZeroAnimSpeeds() {
  const targets = smState.layers.filter((l) => l.type !== "guide");
  if (targets.length === 0) return;
  smPushHistory();
  for (const l of targets) l.animSpeed = 0;
  smRefreshControls();
  smRender();
}

function smMoveLayer(direction) {
  moveSelection(smApi, direction);
}

function smGetSelectedLayers() {
  return getSelectedLayersFrom(smState);
}

function smSelectLayer(id, opts = {}) {
  resolveSelection(smState, id, opts);
  smUpdateLayerListSelection();
  smRefreshControls();
  smRender();
}

function smStartRename(id) {
  startRenameIn(smApi, "layer", id);
}

function smCommitRename(id, newName) {
  commitRenameIn(smApi, "layer", id, newName);
}

function smLayerTypeLabel(layer) {
  const raw = layer.type === "shape" ? layer.shapeKind : layer.type;
  return (TYPE_DISPLAY_NAMES[raw] || raw).replace(/([A-Z])/g, " $1").toLowerCase();
}

function smLayerDisplayName(layer) {
  if (layer.type === "motif" && layer.imageName) {
    return `${layer.name} (${layer.imageName})`;
  }
  if (layer.type === "text" && textSnippet(layer)) {
    return `${layer.name} (${textSnippet(layer)})`;
  }
  return layer.name;
}

function smRenderLayerList() {
  renderLayerListInto(smApi);
}

function smToggleLayerVisible(layer) {
  toggleLayerVisibleIn(smApi, layer);
}

function smUpdateLayerListSelection() {
  updateLayerListSelectionIn(smApi);
}

// The Straight twin of circleApi (see the Groups section).
const smApi = {
  target: smState,
  listId: "smLayerList",
  headerId: "smLayerSelHeader",
  iconSet: "straight",
  editing: null,
  push: smPushHistory,
  renderList: smRenderLayerList,
  refresh: smRefreshControls,
  redraw: smRender,
  updateSelection: smUpdateLayerListSelection,
  select: smSelectLayer,
  selectGroup: (gid, opts) => selectGroupIn(smApi, gid, opts),
  nextId: () => smNextLayerId++,
  displayName: smLayerDisplayName,
  typeLabel: smLayerTypeLabel,
  historyLen: () => smHistoryStack.length,
  scale: { id: "smGroupScale", fieldId: "smGroupScaleField", mode: "straight", gesture: null, adhoc: { key: "", value: 100 } },
};

// --- Group scale (both modes) ---
// With a whole group, or any several layers, selected, a Scale field (%) resizes them all
// about their pivot: every length-like value (radius, size, line length, dash
// and flip gaps, text size) is multiplied and each layer's offset from the pivot is stretched
// by the same factor, so the design keeps its shape. Counts, angles, opacity and letter
// spacing (a % of the font size) are not lengths and stay. A whole group remembers its scale
// (group.scale, 100 when never scaled) so the field shows it again on reselect; a loose
// multi-selection starts at 100 each time it is made.
//
// A change is applied as the ratio new/old to the values captured when the gesture began
// (a slider drag, or a typed value up to Enter/blur), never to the values the last tick left
// behind, so rounding cannot accumulate however long the drag. The whole gesture is one undo
// step. Straight mode has no origin: only a layer's position (its offset across the tile) is
// stretched about the pivot, since copies are spread evenly over the tile width.
const SCALE_PROPS = {
  circle: {
    ring: ["radius"],
    motif: ["radius", "size"],
    line: ["radius", "length"],
    shape: ["radius", "size", "sizeY", "flipOffset"],
    text: ["radius", "size"],
    straight: ["length", "offset", "dashLength", "dashGap"],
  },
  straight: {
    motif: ["size"],
    line: ["length"],
    shape: ["size", "sizeY", "flipOffset"],
    text: ["size"],
  },
};
const SCALE_ORIGIN_KEYS = { circle: ["originX", "originY"], straight: ["position"] };
const GROUP_SCALE_MIN = 1;
const GROUP_SCALE_MAX = 1000;

// Line widths (strokeWidth of ring, line, straight and shape layers) scale only when the
// "Scale line widths" option is on (state.scaleStrokes / smState.scaleStrokes, off by default,
// like Illustrator's "Scale strokes"); off, no width changes. Values are kept to 4 decimals and
// almost never clamped from below (0.01), so shrinking to 1% and back up restores the numbers.
const STROKE_SCALE_TYPES = new Set(["ring", "line", "straight", "shape"]);
function scalePropsFor(mode, type) {
  const props = SCALE_PROPS[mode][type] || [];
  const on = mode === "circle" ? state.scaleStrokes : smState.scaleStrokes;
  return on && STROKE_SCALE_TYPES.has(type) ? [...props, "strokeWidth"] : props;
}
const SCALE_MIN_LEN = 0.01;
const SCALE_MIN_TEXT = 0.5;
function scaledValue(prop, v, layer) {
  const r = Math.round(v * 10000) / 10000;
  if (prop === "flipOffset" || prop === "offset") return r;
  if (prop === "strokeWidth") return Math.max(0, r);
  if (prop === "size" && layer.type === "text") return Math.min(TEXT_SIZE_MAX, Math.max(SCALE_MIN_TEXT, r));
  if (prop === "radius") return Math.min(RADIUS_MAX, Math.max(SCALE_MIN_LEN, r));
  return Math.max(SCALE_MIN_LEN, r);
}

function groupScaleInfo(api) {
  const t = api.target;
  const layers = getSelectedLayersFrom(t);
  if (layers.length === 0) return null;
  const group = selectedWholeGroup(t);
  if (layers.length < 2 && !group) return null;
  return { layers, group, key: layers.map((l) => l.id).sort((a, b) => a - b).join(",") };
}

function groupScaleValue(api, info) {
  if (info.group) return info.group.scale || 100;
  const a = api.scale.adhoc;
  // A loose selection's scale is relative to how it looked after its last resize: any other
  // edit, undo or redo since then starts it again from 100.
  if (a.key !== info.key || (a.hist !== undefined && a.hist !== api.historyLen())) {
    a.key = info.key;
    a.value = 100;
    a.hist = undefined;
  }
  return a.value;
}

// Shows or hides the Scale field and fills it for the current selection.
function refreshGroupScale(api) {
  const field = document.getElementById(api.scale.fieldId);
  const info = groupScaleInfo(api);
  field.style.display = info ? "" : "none";
  if (!info) return;
  setFieldValue(api.scale.id, Math.round(groupScaleValue(api, info) * 100) / 100);
  syncScaleStrokes();
}

// "Scale line widths": one flag per mode, every checkbox of that mode bound to it. Toggling is
// one undo step and redraws nothing (it only changes what a later scale does).
function syncScaleStrokes() {
  for (const id of ["scaleStrokes", "repeatScaleStrokes"]) document.getElementById(id).checked = !!state.scaleStrokes;
  document.getElementById("smScaleStrokes").checked = !!smState.scaleStrokes;
}
function bindScaleStrokes(id, st, push) {
  document.getElementById(id).addEventListener("change", (e) => {
    push();
    st.scaleStrokes = e.target.checked;
    circleApi.scale.gesture = null;
    smApi.scale.gesture = null;
    pivotScaleGesture = null;
    syncScaleStrokes();
  });
}
bindScaleStrokes("scaleStrokes", state, () => pushHistory());
bindScaleStrokes("repeatScaleStrokes", state, () => pushHistory());
bindScaleStrokes("smScaleStrokes", smState, () => smPushHistory());

function originOf(mode, layer, key) {
  if (mode === "circle") return placementOf(layer)[key];
  return layer[key] || 0;
}

function applyGroupScale(api, source) {
  const sc = api.scale;
  const slider = document.getElementById(sc.id);
  const num = document.getElementById(sc.id + "Num");
  if (source === num) {
    // a half-typed or emptied box is not a value yet
    if (num.value.trim() === "" || !Number.isFinite(Number(num.value))) return;
    slider.value = num.value;
  } else {
    num.value = slider.value;
  }
  const info = groupScaleInfo(api);
  if (!info) return;
  const raw = Number(source.value);
  if (!(raw > 0)) return;
  const newScale = Math.min(GROUP_SCALE_MAX, Math.max(GROUP_SCALE_MIN, raw));

  let g = sc.gesture;
  if (!g || g.key !== info.key || g.historyLen !== api.historyLen()) {
    const old = groupScaleValue(api, info);
    api.push();
    const keys = SCALE_ORIGIN_KEYS[sc.mode];
    const pivot = {};
    for (const k of keys) pivot[k] = info.layers.reduce((sum, l) => sum + originOf(sc.mode, l, k), 0) / info.layers.length;
    if (sc.mode === "circle") {
      const sp = selectionPivot(info.layers); // a whole repeat group in a multi-selection counts as its pivot; a whole group: its stored origin
      pivot.originX = sp.x - CENTER;
      pivot.originY = sp.y - CENTER;
    } else if (info.group) {
      pivot.position = smGroupOriginAt(info.group).y;
    }
    const base = new Map();
    for (const l of info.layers) {
      const snap = { origin: {}, props: {} };
      for (const k of keys) snap.origin[k] = originOf(sc.mode, l, k);
      for (const prop of scalePropsFor(sc.mode, l.type)) if (typeof l[prop] === "number") snap.props[prop] = l[prop];
      base.set(l.id, snap);
    }
    const gbase = sc.mode === "circle" ? carriedOrigins(info.layers) : smCarriedOrigins(info.layers);
    g = sc.gesture = { key: info.key, old, pivot, base, gbase, historyLen: api.historyLen() };
  }

  const ratio = newScale / g.old;
  for (const r of g.gbase || []) {
    // stored group origins scale about the same point as their members
    if (sc.mode === "circle") {
      r.g.originX = Math.round((g.pivot.originX + (r.x - g.pivot.originX) * ratio) * 10000) / 10000 || 0;
      r.g.originY = Math.round((g.pivot.originY + (r.y - g.pivot.originY) * ratio) * 10000) / 10000 || 0;
    } else {
      r.g.originY = Math.round((g.pivot.position + (r.y - g.pivot.position) * ratio) * 10000) / 10000 || 0;
    }
  }
  for (const l of info.layers) {
    const snap = g.base.get(l.id);
    if (!snap) continue;
    for (const k of Object.keys(snap.origin)) {
      l[k] = Math.round((g.pivot[k] + (snap.origin[k] - g.pivot[k]) * ratio) * 10000) / 10000 || 0;
    }
    for (const [prop, v] of Object.entries(snap.props)) l[prop] = scaledValue(prop, v * ratio, l);
  }
  // (a Repeat pivot is an artboard point and is never scaled)
  if (info.group) info.group.scale = newScale;
  else {
    sc.adhoc.key = info.key;
    sc.adhoc.value = newScale;
    sc.adhoc.hist = api.historyLen();
  }
  api.refresh();
  api.redraw();
}

function bindGroupScale(api) {
  const slider = document.getElementById(api.scale.id);
  const num = document.getElementById(api.scale.id + "Num");
  slider.addEventListener("input", () => applyGroupScale(api, slider));
  num.addEventListener("input", () => applyGroupScale(api, num));
  for (const el of [slider, num]) el.addEventListener("change", () => (api.scale.gesture = null));
}
bindGroupScale(circleApi);
bindGroupScale(smApi);

function smUpdateLayerListMeta() {
  document.querySelectorAll("#smLayerList .layer-item").forEach((el) => {
    const layer = smState.layers.find((l) => l.id === Number(el.dataset.layerId));
    if (layer) el.title = `${smLayerDisplayName(layer)} · ${smLayerTypeLabel(layer)}`;
    const label = el.querySelector(".layer-name");
    if (layer && label && layer.type === "text") label.textContent = smLayerDisplayName(layer);
  });
}

// --- Distribution ---

function smLayerOffsets(layer) {
  const offsets = [];
  const n = Math.floor(layer.count);
  if (n < 1) return offsets;
  const step = smState.tileWidth / n;
  const spinPx = (layer.animSpeed || 0) * animPhasePx(smState.loopDuration, smState.tileWidth);
  for (let i = 0; i < n; i++) {
    let x = (layer.startOffset + i * step + spinPx) % smState.tileWidth;
    if (x < 0) x += smState.tileWidth;
    offsets.push(x);
  }
  return offsets;
}

// Items across THREE tiles (left clone, center tile, right clone) so the preview
// always shows how the pattern connects to itself.
function smDistribute(layer) {
  const y = SM_CENTER_Y + layer.position;
  const items = [];
  smLayerOffsets(layer).forEach((localX, index) => {
    for (let tileIndex = 0; tileIndex < 3; tileIndex++) {
      items.push({ x: localX + tileIndex * smState.tileWidth, y, rotation: layer.rotation, index });
    }
  });
  return items;
}

// Same idea as smDistribute, but centered on ONE tile (copies at tileIndex -1/0/+1
// instead of 0/1/2) so it can be clipped to an exactly-tileWidth-wide canvas: an item
// straddling the right edge draws its wrapped copy one tile to the left too, and the
// sliver of THAT copy that falls inside [0, tileWidth) is exactly the piece that should
// reappear at the left edge when the tile repeats. This is what the export uses instead
// of smDistribute, so the file is truly tileWidth × SM_HEIGHT — not 3 tiles wide — while
// still showing edge-straddling shapes whole (split correctly across both edges).
function smDistributeWrapped(layer) {
  const y = SM_CENTER_Y + layer.position;
  const items = [];
  smLayerOffsets(layer).forEach((localX, index) => {
    for (const tileIndex of [-1, 0, 1]) {
      items.push({ x: localX + tileIndex * smState.tileWidth, y, rotation: layer.rotation, index });
    }
  });
  return items;
}

// --- Rendering ---

function smDrawGuide(g, layer, width, roughness, roughScale = ROUGH_SCALE_TILE) {
  const y = SM_CENTER_Y + layer.position;
  if (brushActive(layer) && drawBrushBands(g, layer, [[0, width]], y)) return;
  if (roughness > 0) {
    // width varies between the live preview (3 tiles wide) and single-tile export, so
    // it's part of the cache key — same reasoning as drawRing keying on radius.
    const passes = getRoughOutlinePasses(
      layer, "guide", `${width}|${y}`,
      () => sampleSegmentPoints(0, y, width, y, roughSampleSpacing(roughScale)),
      false, roughness, roughScale
    );
    const defId = `rough-guide-${layer.id}`;
    const defs = document.createElementNS(SVG_NS, "defs");
    appendRoughOutlineDef(defs, defId, passes, layer.strokeColor);
    g.appendChild(defs);
    const use = document.createElementNS(SVG_NS, "use");
    use.setAttribute("href", `#${defId}`);
    g.appendChild(use);
    return;
  }
  const line = document.createElementNS(SVG_NS, "line");
  line.setAttribute("x1", 0);
  line.setAttribute("y1", y);
  line.setAttribute("x2", width);
  line.setAttribute("y2", y);
  line.setAttribute("stroke", layer.strokeColor);
  line.setAttribute("stroke-width", layer.strokeWidth);
  g.appendChild(line);
}

function smRenderInto(svg, width, itemsFor) {
  svg.innerHTML = "";
  curBrush = smState.brush;
  const rough = drafting || brushOn(curBrush) ? 0 : smState.roughness; // a brush replaces roughness; a draft is plain
  // Everything actual-artwork goes into one wrapper so the global mask (if any) can
  // apply once to the whole composition — callers (smRender's live preview, the
  // single-tile export path) both append their own editor-only extras (seam guides, the
  // position indicator) straight onto `svg` AFTER this call returns, so they naturally
  // land outside the masked content without this function knowing about them.
  const content = document.createElementNS(SVG_NS, "g");
  const groupCursor = { id: null, el: null };
  for (const layer of smState.layers) {
    const g = document.createElementNS(SVG_NS, "g");
    g.dataset.layerId = layer.id;
    g.classList.add("layer-hit");
    g.setAttribute("opacity", (layer.opacity != null ? layer.opacity : 100) / 100);
    const parent = layerParentFor(smState, content, layer, groupCursor);
    if (layerIsHidden(smState, layer)) {
      parent.appendChild(g);
      continue;
    }
    // ROUGH_SCALE_TILE, not the Ring editor's default: the Straight artboard shows its
    // 1000 units in 640px, ~3x more magnified than the Ring editor, so the brush texture
    // has to be authored ~3x smaller in units to land at the same size on screen.
    if (layer.type === "guide") {
      smDrawGuide(g, layer, width, rough, ROUGH_SCALE_TILE);
    } else if (layer.type === "motif" || layer.type === "text") {
      if (layer.type === "text") ensureTextRaster(layer);
      drawMotifFlat(g, layer, itemsFor(layer));
    } else if (layer.type === "line") {
      drawLine(g, layer, itemsFor(layer), rough, ROUGH_SCALE_TILE);
    } else if (layer.type === "shape") {
      drawShape(g, layer, itemsFor(layer), rough, ROUGH_SCALE_TILE);
    }
    parent.appendChild(g);
  }
  applyGlobalMask(content, smState.mask, width, SM_HEIGHT, "straight");
  svg.appendChild(content);
}

function smRender() {
  renderQueued = false; // a synchronous render satisfies any queued one
  const w = smState.tileWidth;

  const previewSvg = document.getElementById("tileCanvas");
  previewSvg.setAttribute("viewBox", `0 0 ${w * 3} ${SM_HEIGHT}`);
  const unit = currentMode === "circle" ? 0 : svgUnitsPerPx(previewSvg); // read before the rebuild (no forced layout of the new drawing)
  smRenderInto(previewSvg, w * 3, (layer) => smDistribute(layer));
  document.getElementById("tileSizeLabel").textContent = `${w} × ${SM_HEIGHT} px`;

  // Seam markers at the tile boundaries, and a position indicator for the active
  // layer — both editor-only, stripped out on export.
  const addGuideLine = (x, dash) => {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", x);
    line.setAttribute("y1", 0);
    line.setAttribute("x2", x);
    line.setAttribute("y2", SM_HEIGHT);
    line.setAttribute("class", "editor-only");
    line.setAttribute("stroke", "#4f8cff");
    line.setAttribute("stroke-width", 3);
    line.setAttribute("stroke-dasharray", dash);
    line.setAttribute("pointer-events", "none");
    previewSvg.appendChild(line);
  };
  addGuideLine(w, "18 12");
  addGuideLine(w * 2, "18 12");

  const active = smGetActiveLayer();
  if (active && active.position != null) {
    const y = SM_CENTER_Y + active.position;
    const indicator = document.createElementNS(SVG_NS, "line");
    indicator.setAttribute("x1", 0);
    indicator.setAttribute("y1", y);
    indicator.setAttribute("x2", w * 3);
    indicator.setAttribute("y2", y);
    indicator.setAttribute("class", "editor-only");
    indicator.setAttribute("stroke", "#4f8cff");
    indicator.setAttribute("stroke-width", 3);
    indicator.setAttribute("stroke-dasharray", "10 8");
    indicator.setAttribute("pointer-events", "none");
    previewSvg.appendChild(indicator);
  }
  if (currentMode !== "circle") appendSmEditorTools(previewSvg, unit);
}

// ============================================================
// Straight mode: artboard handles, value badges and the group handle
// ============================================================
// The Ring editor's direct-manipulation tools, mapped onto the horizontal strip. Straight layers have
// no origin: a layer's copies sit evenly along the tile, starting at startOffset (x), all on one
// row at position (y, from the strip's middle), each turned by rotation. So per layer type:
//   all but guide: blue crosshair at the FIRST copy in the centre tile = move: drag sideways = Start
//     offset, up/down = Position, Shift = one axis, Position snaps to 0 within 6 px;
//   motif, text, shape: blue ball on the right edge of that copy = size (text: letter size; a locked
//     shape keeps its ratio), amber knob beyond it = rotation (Shift: 15 degree steps);
//   line: ball on the line's top end = length, knob beyond it = rotation;
//   guide: a full-width line, so only a crosshair in the middle of the centre tile: drag = Position
//     (vertical only), plus the green stroke-width badge;
//   purple badge = Count (not on a guide), green badge = size / length / stroke width, same markup,
//     drag / wheel / click-to-type as the Ring editor (one undo step per gesture).
// A whole group, or several layers: ONE crosshair at the mean of their first copies (drag = every
// member moves by the same delta), a ball to its right = group Scale % about that point (the same
// code as the Scale field, so "Scale line widths" is honoured), and a knob beyond it that adds one
// shared turn to every member's own rotation (the copies stay where they are: a strip has no
// centre to swing positions about). The green badge is the group Scale %.
const SM_SNAP_PX = 6;
const SM_BALL_PX = 52; // the group scale ball sits this far (screen px) to the right of the anchor
const SM_POSITION_LIMIT = 500;
let smDrag = null;

function smGroupActive(layers) {
  return layers.length > 1 || (layers.length === 1 && !!selectedWholeGroup(smState));
}

function smBadgeField(layer, kind) {
  if (layer.type === GROUP_SCALE_PROXY) return kind === "size" ? { key: "scale", min: 1, max: 1000 } : null;
  if (kind === "count") return layer.type === "guide" ? null : { key: "count", min: 1, max: 100 };
  if (kind === "size") return layer.type === "guide" ? { key: "strokeWidth", min: 0, max: 100 } : SIZE_FIELD[layer.type] || null;
  return null;
}

// The first copy of a layer in the centre tile, in tile-canvas coordinates (a guide: the tile's middle).
function smAnchorOf(layer) {
  const w = smState.tileWidth;
  const y = SM_CENTER_Y + (layer.position || 0);
  if (layer.type === "guide") return { x: w * 1.5, y };
  const offs = smLayerOffsets(layer);
  return { x: w + (offs.length ? offs[0] : (((layer.startOffset || 0) % w) + w) % w), y };
}

// The size ball: on the right edge of the first copy (a line: on its top end), on the ray `ang`.
function smSizeBall(layer) {
  if (layer.type === "guide") return null;
  const a = smAnchorOf(layer);
  const th = layer.rotation || 0;
  const line = layer.type === "line";
  const block = layer.type === "text" ? textBlockSize(layer) : null;
  const half = (line ? layer.length : block ? block.w : layer.size) / 2;
  if (!(half > 0)) return null;
  const ang = line ? th : th + 90;
  const u = unitVector(ang);
  return { a, ang, half, u, x: a.x + u.x * half, y: a.y + u.y * half };
}

// --- Group origin (Straight) ---
// Same idea as the Ring editor's: a group stores its own origin (group.originX = x inside the centre tile, group.originY =
// Position, both from the tile's top-left / middle line) that its Scale % works about and its blue anchor sits on. A group
// without one (an old file) takes the middle of its members' first copies the first time it is used, so nothing moves.
function smMeanAnchor(layers) {
  if (layers.length === 0) return { x: 0, y: 0 };
  const pts = layers.map(smAnchorOf);
  const r4 = (v) => Math.round(v * 10000) / 10000 || 0;
  return { x: r4(pts.reduce((s, q) => s + q.x, 0) / pts.length - smState.tileWidth), y: r4(pts.reduce((s, q) => s + q.y, 0) / pts.length - SM_CENTER_Y) };
}

function smGroupOriginAt(g) {
  if (!Number.isFinite(g.originX) || !Number.isFinite(g.originY)) {
    const m = smMeanAnchor(subtreeLayers(smState, g.id));
    g.originX = m.x;
    g.originY = m.y;
  }
  return { x: g.originX, y: g.originY };
}

function smCarriedOrigins(layers) {
  const sel = new Set(layers.map((l) => l.id));
  return smState.groups
    .filter((g) => {
      const ls = subtreeLayers(smState, g.id);
      return ls.length > 0 && ls.every((l) => sel.has(l.id));
    })
    .map((g) => ({ g, x: smGroupOriginAt(g).x, y: smGroupOriginAt(g).y }));
}

function smGroupAnchor(layers) {
  const w = layers.length ? selectedWholeGroup(smState) : null;
  if (w && subtreeLayers(smState, w.id).length === layers.length) {
    const o = smGroupOriginAt(w);
    return { x: smState.tileWidth + o.x, y: SM_CENTER_Y + o.y };
  }
  const pts = layers.map(smAnchorOf);
  return { x: pts.reduce((s, q) => s + q.x, 0) / pts.length, y: pts.reduce((s, q) => s + q.y, 0) / pts.length };
}

const SM_CROSSHAIR_MARKUP = `<circle r="14" fill="transparent" pointer-events="all" />
      <circle r="6" fill="none" stroke="${HANDLE_BLUE}" stroke-width="2" />
      <path d="M -10 0 H 10 M 0 -10 V 10" stroke="${HANDLE_BLUE}" stroke-width="2" />`;
const SM_BALL_MARKUP = (kind, id) => `
    <g data-handle="${kind}" data-handle-layer="${id}">
      <circle r="14" fill="transparent" pointer-events="all" />
      <circle r="7" fill="#1d2026" stroke="${HANDLE_BLUE}" stroke-width="2" />
      <path d="M 0 -11 L -3.5 -7 H 3.5 Z M 0 11 L -3.5 7 H 3.5 Z" fill="${HANDLE_BLUE}" />
    </g>`;

function appendSmHandles(svg, unit) {
  const selected = smGetSelectedLayers();
  const lead = smGetActiveLayer();
  if (!lead || selected.length === 0) return;
  const grouped = smGroupActive(selected);
  const addCross = (x, y, id) => {
    const h = document.createElementNS(SVG_NS, "g");
    h.setAttribute("class", grouped ? "editor-only origin-handle group-origin-handle" : "editor-only origin-handle");
    h.dataset.originHandle = id;
    h.setAttribute("transform", `translate(${x} ${y}) scale(${unit})`);
    h.innerHTML = SM_CROSSHAIR_MARKUP;
    svg.appendChild(h);
    return h;
  };
  if (grouped) {
    const g = smGroupAnchor(selected);
    // the ball + knob live in one handle group turned to point right (local -y = right), so the ball
    // keeps its screen distance from the anchor at any zoom
    appendHandleGroup(svg, g.x, g.y, 90, unit, `<g transform="translate(0 ${-SM_BALL_PX})">${SM_BALL_MARKUP("gsize", lead.id)}${ROTATE_HANDLE_MARKUP(lead.id, "grotate")}</g>`);
    const h = addCross(g.x, g.y, "pivot");
    svg.insertBefore(h, svg.querySelector(".layer-handle")); // under the ball and knob
    return;
  }
  for (const layer of selected) {
    if (layerIsHidden(smState, layer)) continue;
    const ball = smSizeBall(layer);
    if (ball) appendHandleGroup(svg, ball.x, ball.y, ball.ang, unit, SM_BALL_MARKUP("size", layer.id) + ROTATE_HANDLE_MARKUP(layer.id, "rotate"));
    const a = smAnchorOf(layer);
    addCross(a.x, a.y, layer.id);
  }
}

function appendSmBadges(svg, unit) {
  const lead = smGetActiveLayer();
  if (!lead || layerIsHidden(smState, lead)) return;
  const selected = smGetSelectedLayers();
  const kinds = ["count", "size"].filter((k) => badgeDisplay(k));
  if (kinds.length === 0) return;
  const grouped = smGroupActive(selected);
  let p, base;
  if (grouped) {
    p = smGroupAnchor(selected);
    base = 270; // the group ball and knob are to the right: badges go left
  } else {
    p = smAnchorOf(lead);
    const ball = smSizeBall(lead);
    base = (ball ? ball.ang : 90) + 180;
  }
  kinds.forEach((kind, i) => {
    const u = unitVector(kinds.length === 1 ? base : base + (i === 0 ? -BADGE_SPREAD_DEG : BADGE_SPREAD_DEG));
    const g = document.createElementNS(SVG_NS, "g");
    g.setAttribute("class", "editor-only value-badge");
    g.dataset.badge = kind;
    g.dataset.bx = p.x;
    g.dataset.by = p.y;
    g.dataset.bdx = u.x * BADGE_DISTANCE_PX;
    g.dataset.bdy = u.y * BADGE_DISTANCE_PX;
    const disp = badgeDisplay(kind);
    g.innerHTML = badgeMarkup(kind, disp.text, disp.tip);
    placeBadge(g, unit);
    svg.appendChild(g);
  });
  positionBadgeEditor();
}

// Everything editor-only that smRender adds on top of the drawing.
function appendSmEditorTools(svg, unit) {
  appendSmBadges(svg, unit);
  appendSmHandles(svg, unit);
}

// --- Drags: the same shape as the Ring editor's (pointer captured on the <svg>, every move worked
// out from the values at drag start, one undo step on the first real change) ---
function smBeginDrag(e, kind, leadId) {
  const svg = document.getElementById("tileCanvas");
  const selected = smGetSelectedLayers();
  const lead = leadId != null && !Number.isNaN(leadId) ? smState.layers.find((l) => l.id === leadId) : smGetActiveLayer();
  if (!lead) return;
  const base = new Map();
  for (const l of selected) {
    base.set(l.id, { position: l.position || 0, startOffset: l.startOffset, rotation: l.rotation, size: l.size, sizeY: l.sizeY, length: l.length, ball: smSizeBall(l) });
  }
  const grouped = smGroupActive(selected);
  const pivot = grouped ? smGroupAnchor(selected) : smAnchorOf(lead);
  const start = clientToSvgPoint(svg, e.clientX, e.clientY);
  let scale0 = 100;
  if (kind === "gsize") {
    const info = groupScaleInfo(smApi);
    if (!info) return;
    scale0 = groupScaleValue(smApi, info);
  }
  const wholeG = grouped && kind === "move" ? selectedWholeGroup(smState) : null;
  const gorig = grouped && kind === "move" ? smCarriedOrigins(selected) : [];
  const alt = wholeG && e.altKey ? { ...smGroupOriginAt(wholeG) } : null;
  smDrag = { kind, pointerId: e.pointerId, svg, leadId: lead.id, start, base, pivot, gorig, wholeG, alt, scale0, dist0: Math.max(1, Math.hypot(start.x - pivot.x, start.y - pivot.y)), moved: false };
  try { svg.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
}

function smMoveDrag(e) {
  const d = smDrag;
  const lead = smState.layers.find((l) => l.id === d.leadId);
  if (!lead) return;
  const pt = clientToSvgPoint(d.svg, e.clientX, e.clientY);
  const targets = smGetSelectedLayers();
  const lb = d.base.get(lead.id);
  let readout = "";

  if (d.kind === "move") {
    let dx = pt.x - d.start.x, dy = pt.y - d.start.y;
    if (e.shiftKey) {
      if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
      else dx = 0;
    }
    const unit = svgUnitsPerPx(d.svg);
    if (d.alt && d.wholeG) {
      // Alt+drag: only the group's stored origin moves (Position snaps onto the middle line), the members stay
      let ay = d.alt.y + dy;
      if (Math.abs(ay) < SM_SNAP_PX * unit && !(e.shiftKey && dy === 0)) ay = 0;
      const ax = Math.round(d.alt.x + dx);
      ay = Math.round(ay);
      if (!d.moved) {
        if (ax === d.alt.x && ay === d.alt.y) return;
        d.moved = true;
        smPushHistory();
      }
      d.wholeG.originX = ax;
      d.wholeG.originY = ay;
      smRefreshControls();
      requestRender(true);
      return;
    }
    // Position snaps onto the strip's middle line (the whole selection keeps its formation).
    dy = Math.abs(lb.position + dy) < SM_SNAP_PX * unit && !(e.shiftKey && dy === 0) ? -lb.position : Math.round(dy);
    dx = Math.round(dx);
    // One shared delta, held back as a whole so the extreme layer stops at the limit.
    let yLo = -Infinity, yHi = Infinity, xLo = -Infinity, xHi = Infinity, anyX = false;
    for (const l of targets) {
      const b = d.base.get(l.id);
      if (!b) continue;
      if (l.type === "line" || l.type === "shape") { // Position is unbounded for Guide, Asset and Text; Line and Shape keep +-500
        yLo = Math.max(yLo, -SM_POSITION_LIMIT - b.position);
        yHi = Math.min(yHi, SM_POSITION_LIMIT - b.position);
      }
      if (b.startOffset != null) anyX = true; // Start offset is unbounded
    }
    dy = Math.min(yHi, Math.max(yLo, dy));
    dx = anyX ? Math.min(xHi, Math.max(xLo, dx)) : 0;
    if (!d.moved) {
      if (dx === 0 && dy === 0) return;
      d.moved = true;
      smPushHistory();
    }
    for (const l of targets) {
      const b = d.base.get(l.id);
      if (!b) continue;
      l.position = Math.round((b.position + dy) * 10000) / 10000;
      if (b.startOffset != null) l.startOffset = b.startOffset + dx;
    }
    for (const r of d.gorig || []) {
      r.g.originX = r.x + dx;
      r.g.originY = Math.round((r.y + dy) * 10000) / 10000;
    }
    readout = `y ${lead.position}` + (lead.startOffset != null ? ` · x ${lead.startOffset}` : "");
  } else if (d.kind === "size") {
    const ball = lb.ball;
    const field = SIZE_FIELD[lead.type];
    if (!ball || !field) return;
    const proj = (pt.x - d.start.x) * ball.u.x + (pt.y - d.start.y) * ball.u.y;
    const edge = ball.half + proj; // the edge follows the pointer, the first copy's centre stays put
    let v = lead.type === "line" ? 2 * edge : lb.size * (edge / ball.half);
    if (e.shiftKey) v = Math.round(v / 10) * 10;
    v = Math.min(field.max, Math.max(field.min, Math.round(v)));
    const v0 = lead.type === "line" ? lb.length : lb.size;
    if (!d.moved) {
      if (v === v0) return;
      d.moved = true;
      smPushHistory();
    }
    lead[field.key] = v;
    if (lead.type === "shape" && lead.lockRatio !== false) lead.sizeY = Math.round(v * (lb.size > 0 ? (lb.sizeY != null ? lb.sizeY : lb.size) / lb.size : 1));
    readout = `${field.key} ${v}`;
  } else if (d.kind === "rotate" || d.kind === "grotate") {
    const angleOf = (q) => (Math.atan2(q.x - d.pivot.x, -(q.y - d.pivot.y)) * 180) / Math.PI;
    let delta = angleOf(pt) - angleOf(d.start);
    const v0 = d.kind === "grotate" ? 0 : lb.rotation || 0;
    delta = e.shiftKey ? Math.round((v0 + delta) / HANDLE_SNAP_DEG) * HANDLE_SNAP_DEG - v0 : Math.round(delta);
    if (!d.moved) {
      if (wrapDegrees(delta) === 0) return;
      d.moved = true;
      smPushHistory();
    }
    for (const l of targets) {
      const b = d.base.get(l.id);
      if (!b || b.rotation == null) continue; // a guide has no rotation
      l.rotation = wrapDegrees(b.rotation + delta);
    }
    readout = d.kind === "grotate" ? `${delta > 0 ? "+" : ""}${delta}°` : `${lead.rotation}°`;
  } else if (d.kind === "gsize") {
    let v = d.scale0 * (Math.hypot(pt.x - d.pivot.x, pt.y - d.pivot.y) / d.dist0);
    if (e.shiftKey) v = Math.round(v / 5) * 5;
    v = Math.min(GROUP_SCALE_MAX, Math.max(GROUP_SCALE_MIN, Math.round(v)));
    if (!d.moved) {
      if (v === Math.round(d.scale0)) return;
      d.moved = true;
    }
    const num = document.getElementById(smApi.scale.id + "Num");
    num.value = String(v);
    noteGesture(); // applyGroupScale redraws at once: a draft while the pointer is down
    applyGroupScale(smApi, num); // opens its own undo step on the first call
    showDragReadout(e, `${v}%`);
    return;
  }
  showDragReadout(e, readout);
  smRefreshControls();
  requestRender(true);
}

function smEndDrag(e) {
  const d = smDrag;
  if (!d) return;
  smDrag = null;
  if (d.kind === "gsize") smApi.scale.gesture = null;
  try { if (d.svg.hasPointerCapture(d.pointerId)) d.svg.releasePointerCapture(d.pointerId); } catch (_) { /* synthetic */ }
  const el = document.getElementById("dragReadout");
  if (el) el.hidden = true;
}

{
  const tile = document.getElementById("tileCanvas");
  tile.addEventListener("pointermove", (e) => {
    if (badgeDrag && e.pointerId === badgeDrag.pointerId) moveBadgeDrag(e);
    else if (smDrag && e.pointerId === smDrag.pointerId) smMoveDrag(e);
  });
  for (const type of ["pointerup", "pointercancel"]) {
    tile.addEventListener(type, (e) => {
      endBadgeDrag(e);
      smEndDrag(e);
    });
  }
}

// Delegated once, same reasoning (pointerdown-not-click fix, and cycling through
// overlapping layers on repeat clicks) as the ring editor's canvas listener above —
// its own independent cycler, see makeLayerClickCycler.
const pickStraightClickLayer = makeLayerClickCycler(() => smState);

document.getElementById("tileCanvas").addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  const multi = e.ctrlKey || e.metaKey; // Ctrl+click toggles a layer; Shift+click selects its group (shiftSelectGroup)
  const badge = e.target.closest("[data-badge]");
  if (badge) {
    closeBadgeEditor(true);
    beginBadgeDrag(e, badge.dataset.badge);
    e.preventDefault();
    return;
  }
  if (e.target.closest("[data-origin-handle]")) {
    smBeginDrag(e, "move", null);
    e.preventDefault();
    return;
  }
  const handle = e.target.closest("[data-handle]");
  if (handle) {
    smBeginDrag(e, handle.dataset.handle, Number(handle.dataset.handleLayer));
    e.preventDefault();
    return;
  }
  if (e.shiftKey && !multi) {
    const ids = pickStraightClickLayer.all(e.clientX, e.clientY);
    if (ids.length) shiftSelectGroup(smApi, ids);
    else beginMarquee(e, "straight");
    return;
  }
  const id = pickStraightClickLayer(e.clientX, e.clientY, multi);
  if (id != null) smSelectLayer(id, { toggle: multi });
  else beginMarquee(e, "straight");
});

document.getElementById("tileCanvas").addEventListener("dblclick", (e) => {
  if (e.target.closest("[data-badge],[data-handle],[data-origin-handle]")) return;
  const id = pickStraightClickLayer.drill(e.clientX, e.clientY);
  if (id != null) smSelectLayer(id);
});

// --- Controls ---

// Same activeElement guard as setFieldValue above, and for the same reason.
function smSetFieldValue(id, value) {
  const el = document.getElementById(id);
  if (el) el.value = value;
  const numEl = document.getElementById(id + "Num");
  if (numEl && document.activeElement !== numEl) numEl.value = value;
  syncSliderBar(id);
}

function smRefreshControls() {
  const active = smGetActiveLayer();
  const guidePanel = document.getElementById("smGuidePanel");
  const motifPanel = document.getElementById("smMotifPanel");
  const linePanel = document.getElementById("smLinePanel");
  const shapePanel = document.getElementById("smShapePanel");
  const textPanel = document.getElementById("smTextPanel");
  const panels = [guidePanel, motifPanel, linePanel, shapePanel, textPanel];

  refreshSelHeaderIn(smApi);
  refreshGroupScale(smApi);
  document.getElementById("smLayerOpacityField").classList.toggle("disabled", !active);
  smSetFieldValue("smLayerOpacity", active ? (active.opacity != null ? active.opacity : 100) : 100);

  // Same reasoning as circle mode's layerTypeSelect.
  const typeField = document.getElementById("smLayerTypeField");
  const typeSelect = document.getElementById("smLayerTypeSelect");
  const selection = smGetSelectedLayers();
  const mixedTypes = isMixedSelection(selection);
  const canChangeType = active && !mixedTypes && CONVERTIBLE_TYPES.includes(active.type);
  typeField.classList.toggle("disabled", !canChangeType);
  typeSelect.value = canChangeType ? active.type : "motif";

  // (a selection that mixes in guides still animates the layers that can)
  const canAnimate = active && (active.type !== "guide" || selection.some((l) => l.type !== "guide"));
  document.getElementById("smLayerAnimSpeedField").classList.toggle("disabled", !canAnimate);
  smSetFieldValue("smLayerAnimSpeed", canAnimate ? active.animSpeed || 0 : 0);

  if (!active) {
    panels.forEach((p) => p.classList.add("disabled", "hidden"));
    return;
  }

  panels.forEach((p) => p.classList.remove("disabled"));
  if (mixedTypes) {
    // Only opacity and animation speed are shared by every type; the type panels hide.
    panels.forEach((p) => p.classList.add("hidden"));
    markMixedFields(selection);
    smUpdateLayerListMeta();
    return;
  }
  guidePanel.classList.toggle("hidden", active.type !== "guide");
  const isText = active.type === "text";
  motifPanel.classList.toggle("hidden", active.type !== "motif" && !isText);
  textPanel.classList.toggle("hidden", !isText);
  linePanel.classList.toggle("hidden", active.type !== "line");
  shapePanel.classList.toggle("hidden", active.type !== "shape");

  if (active.type === "guide") {
    smSetFieldValue("smGuidePosition", active.position);
    smSetFieldValue("smGuideStrokeWidth", active.strokeWidth);
    document.getElementById("smGuideStrokeColor").value = active.strokeColor;
  } else if (active.type === "motif" || isText) {
    const hasImage = !!active.imageDataUrl && !isText;
    document.getElementById("smMotifUploadField").style.display = isText ? "none" : "";
    document.getElementById("smMotifPanelTitle").textContent = isText ? "Layout" : "Asset";
    document.getElementById("smMotifNoImageHint").style.display = hasImage || isText ? "none" : "";
    document.getElementById("smMotifPreviewWrap").style.display = hasImage ? "" : "none";
    if (isText) {
      const ta = document.getElementById("smTextContent");
      if (ta.value !== active.text) ta.value = active.text;
      document.getElementById("smTextFont").value = active.fontId;
      updateGlyphBox("smText", active.fontId);
      document.getElementById("smTextColor").value = active.textColor;
      smSetFieldValue("smTextLetterSpacing", active.letterSpacing || 0);
      document.getElementById("smTextAlign").value = active.textAlign || "center";
      smSetFieldValue("smTextLeading", active.leading ?? 120);
      document.getElementById("smTextKerning").value = active.kerning || "auto";
      smSetFieldValue("smTextScaleX", active.scaleX ?? 100);
      smSetFieldValue("smTextScaleY", active.scaleY ?? 100);
      smSetFieldValue("smTextBaseline", active.baselineShift ?? 0);
      smSetFieldValue("smTextCharRotation", active.charRotation ?? 0);
      document.getElementById("smTextAllCaps").checked = !!active.allCaps;
      document.getElementById("smTextSmallCaps").checked = !!active.smallCaps;
      document.getElementById("smTextUnderline").checked = !!active.underline;
      document.getElementById("smTextStrike").checked = !!active.strike;
    }
    document.getElementById("smMotifSizeLabel").textContent = isText ? "Letter size (font size)" : "Size";
    for (const id of ["smMotifSize", "smMotifSizeNum"]) {
      document.getElementById(id).setAttribute("min", isText ? TEXT_SIZE_MIN : 25);
      document.getElementById(id).setAttribute("max", isText ? TEXT_SIZE_MAX : 1250);
    }
    if (hasImage) {
      document.getElementById("smMotifPreviewImg").src = active.imageDataUrl;
      document.getElementById("smMotifFileName").textContent = active.imageName || "Image loaded";
    }
    smSetFieldValue("smMotifPosition", active.position);
    smSetFieldValue("smMotifSize", active.size);
    smSetFieldValue("smMotifCount", active.count);
    smSetFieldValue("smMotifStartOffset", active.startOffset);
    smSetFieldValue("smMotifRotation", active.rotation);
    document.getElementById("smMotifFlip").checked = active.flip;
    document.getElementById("smMotifFlipHorizontal").checked = active.flipHorizontal;
    document.getElementById("smMotifAlternateFlip").checked = active.alternateFlip;
  } else if (active.type === "line") {
    smSetFieldValue("smLinePosition", active.position);
    smSetFieldValue("smLineLength", active.length);
    smSetFieldValue("smLineStrokeWidth", active.strokeWidth);
    document.getElementById("smLineStrokeColor").value = active.strokeColor;
    smSetFieldValue("smLineCount", active.count);
    smSetFieldValue("smLineStartOffset", active.startOffset);
    smSetFieldValue("smLineRotation", active.rotation);
  } else if (active.type === "shape") {
    document.getElementById("smShapeKind").value = active.shapeKind;
    smSetFieldValue("smShapePosition", active.position);
    smSetFieldValue("smShapeSize", active.size);
    smSetFieldValue("smShapeSizeY", active.sizeY != null ? active.sizeY : active.size);
    {
      const locked = active.lockRatio !== false;
      const btn = document.getElementById("smShapeLockRatio");
      btn.innerHTML = lockRatioIconSvg(locked);
      btn.classList.toggle("locked", locked);
      btn.setAttribute("aria-pressed", String(locked));
    }
    document.getElementById("smShapeFillColor").value = active.fillColor;
    smSetFieldValue("smShapeFillOpacity", active.fillOpacity);
    smSetFieldValue("smShapeStrokeWidth", active.strokeWidth);
    document.getElementById("smShapeStrokeColor").value = active.strokeColor;
    smSetFieldValue("smShapeCount", active.count);
    smSetFieldValue("smShapeStartOffset", active.startOffset);
    smSetFieldValue("smShapeRotation", active.rotation);
    document.getElementById("smShapeFlip").checked = !!active.flip;
    document.getElementById("smShapeFlipHorizontal").checked = !!active.flipHorizontal;
    document.getElementById("smShapeAlternateFlip").checked = !!active.alternateFlip;
    smSetFieldValue("smShapeFlipOffset", active.flipOffset || 0);
  }

  markMixedFields(smGetSelectedLayers()); // same reasoning as circle mode's refreshControls
  smUpdateLayerListMeta();
}

function smBindControl(id, apply) {
  const el = document.getElementById(id);
  const numEl = document.getElementById(id + "Num");

  const handle = (source) => {
    if (source === el && numEl) numEl.value = el.value;
    if (source === numEl) {
      // Same guard as bindControl (circle mode) — a mid-typed expression or an emptied
      // box isn't a real value yet.
      if (numEl.value.trim() === "" || !Number.isFinite(Number(numEl.value))) return;
      el.value = numEl.value;
    }
    const active = smGetActiveLayer();
    if (!active) return;
    if (!smHistoryGestureOpen) {
      smHistoryGestureOpen = true;
      smPushHistory();
    }
    // Same reasoning as bindControl (circle mode) — read from `source`, not always
    // `el`, so a typed off-step value doesn't get silently rounded away by the range
    // slider's own step-snapping the moment it's mirrored there.
    const targets = smGetSelectedLayers(); // same reasoning as bindControl
    const mixed = isMixedSelection(targets);
    for (const target of targets) {
      if (mixed && lacksField(id, target)) continue;
      apply(target, source);
    }
    smRefreshControls();
    requestRender(); // one render per frame; a draft (plain strokes) while the pointer is down
  };
  const endGesture = () => {
    smHistoryGestureOpen = false;
    lockedRatioForGesture = null; // same reasoning as bindControl's endGesture
  };

  el.addEventListener("input", () => handle(el));
  el.addEventListener("change", endGesture);
  if (numEl) {
    numEl.addEventListener("input", () => handle(numEl));
    numEl.addEventListener("change", endGesture);
  }
}

smBindControl("smLayerOpacity", (l, el) => (l.opacity = Number(el.value)));
smBindControl("smLayerAnimSpeed", (l, el) => {
  l.animSpeed = Number(el.value);
  ensureAnimationRunning();
});

smBindControl("smGuidePosition", (l, el) => (l.position = Number(el.value)));
smBindControl("smGuideStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
smBindControl("smGuideStrokeColor", (l, el) => (l.strokeColor = el.value));

smBindControl("smMotifPosition", (l, el) => (l.position = Number(el.value)));
smBindControl("smMotifSize", (l, el) => (l.size = Number(el.value)));
smBindControl("smMotifCount", (l, el) => (l.count = Number(el.value)));
smBindControl("smMotifStartOffset", (l, el) => (l.startOffset = Number(el.value)));
smBindControl("smMotifRotation", (l, el) => (l.rotation = Number(el.value)));
smBindControl("smMotifFlip", (l, el) => (l.flip = el.checked));
smBindControl("smMotifFlipHorizontal", (l, el) => (l.flipHorizontal = el.checked));
smBindControl("smMotifAlternateFlip", (l, el) => (l.alternateFlip = el.checked));

smBindControl("smLinePosition", (l, el) => (l.position = Number(el.value)));
smBindControl("smLineLength", (l, el) => (l.length = Number(el.value)));
smBindControl("smLineStrokeWidth", (l, el) => (l.strokeWidth = Number(el.value)));
smBindControl("smLineStrokeColor", (l, el) => (l.strokeColor = el.value));
smBindControl("smLineCount", (l, el) => (l.count = Number(el.value)));
smBindControl("smLineStartOffset", (l, el) => (l.startOffset = Number(el.value)));
smBindControl("smLineRotation", (l, el) => (l.rotation = Number(el.value)));

smBindControl("smShapeKind", (l, el) => {
  const kind = el.value;
  if (l.lockRatio !== false) {
    const curSizeY = l.sizeY != null ? l.sizeY : l.size;
    if (kind === "halfCircle" && l.shapeKind !== "halfCircle") {
      l.sizeY = Math.round(curSizeY / 2);
    } else if (kind !== "halfCircle" && l.shapeKind === "halfCircle") {
      l.sizeY = Math.round(curSizeY * 2);
    }
  }
  l.shapeKind = kind;
});
smBindControl("smShapePosition", (l, el) => (l.position = Number(el.value)));
smBindControl("smShapeSize", (l, el) => {
  const newSize = Number(el.value);
  if (l.lockRatio !== false) l.sizeY = Math.round(newSize * shapeLockedRatio(l));
  l.size = newSize;
});
smBindControl("smShapeSizeY", (l, el) => {
  const newSizeY = Number(el.value);
  if (l.lockRatio !== false) {
    const ratio = shapeLockedRatio(l);
    if (ratio > 0) l.size = Math.round(newSizeY / ratio);
  }
  l.sizeY = newSizeY;
});
document.getElementById("smShapeLockRatio").addEventListener("click", () => {
  const active = smGetActiveLayer();
  if (!active) return;
  smPushHistory();
  active.lockRatio = active.lockRatio === false;
  lockedRatioForGesture = null; // re-lock to whatever proportions it has right now
  smRefreshControls();
});
smBindControl("smShapeFillColor", (l, el) => (l.fillColor = el.value));
smBindControl("smShapeFillOpacity", (l, el) => (l.fillOpacity = Number(el.value)));
smBindControl("smShapeStrokeWidth", (l, el) => (l.strokeWidth = Math.max(0, Number(el.value))));
smBindControl("smShapeStrokeColor", (l, el) => (l.strokeColor = el.value));
smBindControl("smShapeCount", (l, el) => (l.count = Number(el.value)));
smBindControl("smShapeStartOffset", (l, el) => (l.startOffset = Number(el.value)));
smBindControl("smShapeRotation", (l, el) => (l.rotation = Number(el.value)));
smBindControl("smShapeFlip", (l, el) => (l.flip = el.checked));
smBindControl("smShapeFlipHorizontal", (l, el) => (l.flipHorizontal = el.checked));
smBindControl("smShapeAlternateFlip", (l, el) => (l.alternateFlip = el.checked));
smBindControl("smShapeFlipOffset", (l, el) => (l.flipOffset = Number(el.value)));

// Text layers (the layout fields reuse the Asset panel's smMotif* controls above).
smBindControl("smTextContent", (l, el) => (l.text = el.value));
smBindControl("smTextFont", (l, el) => {
  if (el.value) l.fontId = el.value;
});
smBindControl("smTextColor", (l, el) => (l.textColor = el.value));
smBindControl("smTextLetterSpacing", (l, el) => (l.letterSpacing = Number(el.value)));
smBindControl("smTextAlign", (l, el) => (l.textAlign = el.value));
smBindControl("smTextLeading", (l, el) => (l.leading = Number(el.value)));
smBindControl("smTextKerning", (l, el) => (l.kerning = el.value));
smBindControl("smTextScaleX", (l, el) => (l.scaleX = Number(el.value)));
smBindControl("smTextScaleY", (l, el) => (l.scaleY = Number(el.value)));
smBindControl("smTextBaseline", (l, el) => (l.baselineShift = Number(el.value)));
smBindControl("smTextCharRotation", (l, el) => (l.charRotation = Number(el.value)));
smBindControl("smTextAllCaps", (l, el) => (l.allCaps = el.checked));
smBindControl("smTextSmallCaps", (l, el) => (l.smallCaps = el.checked));
smBindControl("smTextUnderline", (l, el) => (l.underline = el.checked));
smBindControl("smTextStrike", (l, el) => (l.strike = el.checked));
{
  let timer = null;
  document.getElementById("smTextContent").addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => (smHistoryGestureOpen = false), 700);
  });
}

function smHandleTileWidthChange(value) {
  smState.tileWidth = Math.min(4096, Math.max(100, Number(value)));
  smSetFieldValue("smTileWidth", smState.tileWidth);
  smRender();
  scheduleAnimSizeEstimateUpdate();
}
function smTileWidthInput(e) {
  if (!smHistoryGestureOpen) {
    smHistoryGestureOpen = true;
    smPushHistory();
  }
  smHandleTileWidthChange(e.target.value);
}
document.getElementById("smTileWidth").addEventListener("input", smTileWidthInput);
document.getElementById("smTileWidth").addEventListener("change", () => (smHistoryGestureOpen = false));
document.getElementById("smTileWidthNum").addEventListener("input", smTileWidthInput);
document.getElementById("smTileWidthNum").addEventListener("change", () => (smHistoryGestureOpen = false));

document.getElementById("smMotifUpload").addEventListener("change", (e) => {
  const active = smGetActiveLayer();
  const file = e.target.files[0];
  if (!active || active.type !== "motif" || !file) return;
  smPushHistory();
  const reader = new FileReader();
  reader.onload = () => {
    applyMotifImageToLayer(active, reader.result, file.name, () => {
      smRenderLayerList();
      smRefreshControls();
      smRender();
    });
  };
  reader.readAsDataURL(file);
});

document.getElementById("smAddGuideBtn").addEventListener("click", smAddGuideLayer);
document.getElementById("smAddMotifBtn").addEventListener("click", smAddMotifLayer);
document.getElementById("smAddLineBtn").addEventListener("click", smAddLineLayer);
document.getElementById("smAddShapeBtn").addEventListener("click", smAddShapeLayer);
document.getElementById("smAddTextBtn").addEventListener("click", smAddTextLayer);
document.getElementById("smDuplicateLayerBtn").addEventListener("click", smDuplicateLayer);
document.getElementById("smRenameLayerBtn").addEventListener("click", () => renameSelection(smApi));
document.getElementById("smGroupLayersBtn").addEventListener("click", () => groupSelection(smApi));
document.getElementById("smUngroupLayersBtn").addEventListener("click", () => ungroupSelection(smApi));
document.getElementById("smCollapseAllGroupsBtn").addEventListener("click", () => setAllGroupsCollapsed(smApi, true));
document.getElementById("smExpandAllGroupsBtn").addEventListener("click", () => setAllGroupsCollapsed(smApi, false));
document.getElementById("smRemoveLayerBtn").addEventListener("click", smRemoveLayer);
document.getElementById("smClearLayersBtn").addEventListener("click", smClearLayers);
document.getElementById("smRandomizeSpeedsBtn").addEventListener("click", smRandomizeAnimSpeeds);
document.getElementById("smZeroSpeedsBtn").addEventListener("click", smZeroAnimSpeeds);
document.getElementById("smMoveUpBtn").addEventListener("click", () => smMoveLayer("up"));
document.getElementById("smMoveDownBtn").addEventListener("click", () => smMoveLayer("down"));
document.getElementById("smUndoBtn").addEventListener("click", () => smUndo());
document.getElementById("smRedoBtn").addEventListener("click", () => smRedo());

document.getElementById("smLayerTypeSelect").addEventListener("change", (e) => {
  const active = smGetActiveLayer();
  if (!active || !CONVERTIBLE_TYPES.includes(active.type) || isMixedSelection(smGetSelectedLayers())) return;
  const newType = e.target.value;
  if (newType === active.type) return;
  smPushHistory();
  const idx = smState.layers.findIndex((l) => l.id === active.id);
  smState.layers[idx] = smConvertLayerType(active, newType);
  smRenderLayerList();
  smRefreshControls();
  smRender();
});

// --- Global mask --- (mirrors Circle mode's, targeting smState.mask)
function smBindMaskControl(id, apply) {
  const el = document.getElementById(id);
  const numEl = document.getElementById(id + "Num");

  const handle = (source) => {
    if (source === el && numEl) numEl.value = el.value;
    if (source === numEl) {
      if (numEl.value.trim() === "" || !Number.isFinite(Number(numEl.value))) return;
      el.value = numEl.value;
    }
    if (!smHistoryGestureOpen) {
      smHistoryGestureOpen = true;
      smPushHistory();
    }
    // Same reasoning as smBindControl — read from `source`, not always `el`.
    apply(smState.mask, source);
    smRefreshMaskControls();
    requestRender();
  };
  const endGesture = () => (smHistoryGestureOpen = false);

  el.addEventListener("input", () => handle(el));
  el.addEventListener("change", endGesture);
  if (numEl) {
    numEl.addEventListener("input", () => handle(numEl));
    numEl.addEventListener("change", endGesture);
  }
}

function smRefreshMaskControls() {
  const mask = smState.mask;
  document.getElementById("smMaskEnabled").checked = mask.enabled;
  smSetFieldValue("smMaskSize", mask.size);
  document.getElementById("smMaskInvert").checked = mask.invert;
  const hasImage = !!mask.imageDataUrl;
  document.getElementById("smMaskNoImageHint").style.display = hasImage ? "none" : "";
  document.getElementById("smMaskPreviewWrap").style.display = hasImage ? "" : "none";
  if (hasImage) {
    document.getElementById("smMaskPreviewImg").src = mask.imageDataUrl;
    document.getElementById("smMaskFileName").textContent = mask.imageName || "Image loaded";
  }
}

smBindMaskControl("smMaskEnabled", (mask, el) => (mask.enabled = el.checked));
smBindMaskControl("smMaskSize", (mask, el) => (mask.size = Number(el.value)));
smBindMaskControl("smMaskInvert", (mask, el) => (mask.invert = el.checked));

document.getElementById("smMaskUpload").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  smPushHistory();
  const reader = new FileReader();
  reader.onload = () => {
    smState.mask.imageDataUrl = reader.result;
    smState.mask.imageName = file.name;
    smRefreshMaskControls();
    smRender();
  };
  reader.readAsDataURL(file);
});

// Same reasoning as roughnessInput (circle mode) — a mode-wide setting, not per-layer.
function smRoughnessInput(e) {
  if (!smHistoryGestureOpen) {
    smHistoryGestureOpen = true;
    smPushHistory();
  }
  smState.roughness = Math.min(100, Math.max(0, Number(e.target.value)));
  smSetFieldValue("smRoughness", smState.roughness);
  requestRender(false); // coalesced, never a draft: the slider is about the roughness itself
  scheduleAnimSizeEstimateUpdate(); // roughness is a real driver of exported file size
}
document.getElementById("smRoughness").addEventListener("input", smRoughnessInput);
document.getElementById("smRoughness").addEventListener("change", () => (smHistoryGestureOpen = false));
document.getElementById("smRoughnessNum").addEventListener("input", smRoughnessInput);
document.getElementById("smRoughnessNum").addEventListener("change", () => (smHistoryGestureOpen = false));

// The export is built fresh (never attached to the visible DOM, so there's no hidden-
// element style to accidentally leak into it) using smDistributeWrapped, then clipped
// to exactly one tile width via the viewBox — see smDistributeWrapped for why that
// still shows edge-straddling shapes whole instead of cut off.
function smBuildExportSvgString() {
  settleDraft(); // never export a draft
  flushTextRasters();
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${smState.tileWidth} ${SM_HEIGHT}`);
  svg.setAttribute("xmlns", SVG_NS);
  smRenderInto(svg, smState.tileWidth, (layer) => smDistributeWrapped(layer));
  nameGroupWrappers(svg);
  return new XMLSerializer().serializeToString(svg);
}

document.getElementById("smExportSvgBtn").addEventListener("click", () => {
  const svgString = withFrozenAnimation(() => smBuildExportSvgString());
  const blob = new Blob([svgString], { type: "image/svg+xml" });
  downloadBlob(blob, withFileCode("ornament-tile.svg"));
});

// Topmost/bottommost rows that contain any non-transparent pixel. Measured on the real
// rendered pixels rather than computed from layer geometry, because the true extent
// depends on stroke width, rough-outline jitter, rotation and asset aspect ratio all at
// once — measuring the result is exact where re-deriving it could only approximate.
function verticalContentBounds(ctx, width, height) {
  const data = ctx.getImageData(0, 0, width, height).data;
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (data[rowStart + x * 4 + 3] !== 0) {
        if (top === -1) top = y;
        bottom = y;
        break;
      }
    }
  }
  return top === -1 ? null : { top, bottom };
}

document.getElementById("smExportPngSeqBtn").addEventListener("click", () => {
  if (pngSequenceCancel) {
    pngSequenceCancel();
    return;
  }
  exportPngSequence({
    getSvgString: smBuildExportSvgString,
    width: smState.tileWidth,
    height: SM_HEIGHT,
    loopDuration: smState.loopDuration,
    fps: smState.fps,
    renderFn: smRender,
    filenamePrefix: "ornament-tile",
    statusElId: "smAnimExportStatus",
    buttonId: "smExportPngSeqBtn",
  });
});

// The Straight editor's PNG: one tile, trimmed top and bottom to the artwork. Also what Save Project writes.
async function renderStraightExportCanvas(background) {
  const svgString = withFrozenAnimation(() => smBuildExportSvgString());
  const full = await rasterizeSvgToCanvas(svgString, smState.tileWidth, SM_HEIGHT);
  const ctx = full.getContext("2d");
  // The tile is always SM_HEIGHT tall internally, but a design usually occupies only a
  // band of that — the empty rows above and below are dead weight in the saved file, so
  // trim to the artwork. Width is untouched: cropping horizontally would break the
  // seamless left/right repeat, whereas vertical padding carries no such meaning.
  const bounds = verticalContentBounds(ctx, full.width, full.height);
  let out = full;
  if (bounds && (bounds.top > 0 || bounds.bottom < SM_HEIGHT - 1)) {
    const cropH = bounds.bottom - bounds.top + 1;
    out = document.createElement("canvas");
    out.width = full.width;
    out.height = cropH;
    out.getContext("2d").drawImage(full, 0, bounds.top, full.width, cropH, 0, 0, full.width, cropH);
  }
  return paintBackground(out, background);
}

document.getElementById("smExportPngBtn").addEventListener("click", async () => {
  try {
    const out = await renderStraightExportCanvas();
    out.toBlob((blob) => downloadBlob(blob, withFileCode("ornament-tile.png")), "image/png");
  } catch (e) {
    console.error(e);
  }
});

// --- Project save/load ---
// One JSON file per mode (see buildProjectData) — unlike the PNG/SVG exports, this
// captures the full EDITABLE state (every layer and its settings), so it's a project
// file to resume work from, not a picture. Reuses snapshotLayers/reloadMissingImages/
// pushHistory from the undo system: a project file is really just a history snapshot
// that round-trips through a file instead of an in-memory stack.

const PROJECT_FORMAT_VERSION = 2; // v2: single-mode save (see buildProjectData); v1 saved both modes together

// The previous default design, kept as a frozen fixture for the regression check (see regressionHashes():
// its Circle and Straight exports must hash to b4a903ab7573 / 4acee3588bf0). Never edit this data.
// Embedded directly (rather than fetched) so everything still works from file:// with no server.
const REGRESSION_PROJECT = {
  "formatVersion": 1,
  "circle": {
    "layers": [
      {
        "id": 14,
        "type": "ring",
        "name": "Ring 14",
        "radius": 1900,
        "visible": true,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "imageEl": null
      },
      {
        "id": 15,
        "type": "motif",
        "name": "Asset 15",
        "radius": 1738.1,
        "imageDataUrl": "data:image/png;base64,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",
        "imageName": "mountain 1.png",
        "naturalWidth": 700,
        "naturalHeight": 700,
        "size": 363,
        "count": 40,
        "startAngle": 0,
        "followRing": true,
        "rotation": 0,
        "bend": 100,
        "flip": false,
        "alternateFlip": true,
        "imageEl": null
      },
      {
        "id": 16,
        "type": "ring",
        "name": "Ring 16",
        "radius": 1627.2,
        "visible": true,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "imageEl": null
      },
      {
        "id": 18,
        "type": "shape",
        "name": "Shape 18",
        "radius": 1567.9,
        "shapeKind": "triangle",
        "size": 89,
        "sizeY": 66,
        "fillColor": "#e0e0e0",
        "fillOpacity": 0,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "count": 94,
        "startAngle": 0,
        "followRing": true,
        "rotation": 180,
        "imageEl": null
      },
      {
        "id": 20,
        "type": "ring",
        "name": "Ring 20",
        "radius": 1852.6,
        "visible": true,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "imageEl": null
      },
      {
        "id": 21,
        "type": "ring",
        "name": "Ring 21",
        "radius": 1508.7,
        "visible": true,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "imageEl": null
      },
      {
        "id": 22,
        "type": "ring",
        "name": "Ring 22",
        "radius": 1461.2,
        "visible": true,
        "strokeWidth": 10,
        "strokeColor": "#e0e0e0",
        "imageEl": null
      }
    ],
    "activeLayerId": 22
  },
  "straight": {
      "layers":  [
                     {
                         "id":  29,
                         "type":  "motif",
                         "name":  "Asset 29",
                         "position":  6.4,
                         "visible":  true,
                         "imageDataUrl":  "data:image/png;base64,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",
                         "imageName":  "mountain 1.png",
                         "imageEl":  null,
                         "naturalWidth":  700,
                         "naturalHeight":  700,
                         "size":  308,
                         "count":  8,
                         "startOffset":  0,
                         "rotation":  0,
                         "flip":  false,
                         "flipHorizontal":  false,
                         "alternateFlip":  true,
                         "animSpeed":  0
                     },
                     {
                         "id":  31,
                         "type":  "guide",
                         "name":  "Guide 31",
                         "position":  96.2,
                         "visible":  true,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "opacity":  60,
                         "imageEl":  null
                     },
                     {
                         "id":  32,
                         "type":  "guide",
                         "name":  "Guide 32",
                         "position":  -115.4,
                         "visible":  true,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "opacity":  100,
                         "imageEl":  null
                     },
                     {
                         "id":  43,
                         "type":  "guide",
                         "name":  "Guide 32 copy",
                         "position":  -131.9,
                         "visible":  true,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "opacity":  70,
                         "imageEl":  null
                     },
                     {
                         "id":  33,
                         "type":  "shape",
                         "name":  "Shape 33",
                         "position":  131.4,
                         "visible":  true,
                         "shapeKind":  "triangle",
                         "size":  50,
                         "sizeY":  40,
                         "lockRatio":  true,
                         "fillColor":  "#e0e0e0",
                         "fillOpacity":  0,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "count":  23,
                         "startOffset":  0,
                         "rotation":  180,
                         "animSpeed":  0,
                         "opacity":  81,
                         "imageEl":  null
                     },
                     {
                         "id":  34,
                         "type":  "guide",
                         "name":  "Guide 34",
                         "position":  -83.3,
                         "visible":  true,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "opacity":  70,
                         "imageEl":  null
                     },
                     {
                         "id":  42,
                         "type":  "line",
                         "name":  "Line 42",
                         "position":  -101,
                         "visible":  true,
                         "count":  8,
                         "startOffset":  0,
                         "rotation":  0,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "length":  26,
                         "animSpeed":  0,
                         "imageEl":  null
                     },
                     {
                         "id":  44,
                         "type":  "line",
                         "name":  "Line 42 copy",
                         "position":  -100,
                         "visible":  true,
                         "count":  8,
                         "startOffset":  20,
                         "rotation":  0,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "length":  10,
                         "animSpeed":  0,
                         "imageEl":  null
                     },
                     {
                         "id":  45,
                         "type":  "line",
                         "name":  "Line 42 copy copy",
                         "position":  -100,
                         "visible":  true,
                         "count":  8,
                         "startOffset":  -20,
                         "rotation":  0,
                         "strokeWidth":  5,
                         "strokeColor":  "#e0e0e0",
                         "length":  10,
                         "animSpeed":  0,
                         "imageEl":  null
                     }
                 ],
      "activeLayerId":  29,
      "tileWidth":  2000,
      "loopDuration":  30,
      "fps":  24
  }
};

// The image of the default showcase: the same mountain motif the frozen fixture above carries (shared, not copied).
const DEFAULT_MOUNTAIN_PNG = REGRESSION_PROJECT.circle.layers[1].imageDataUrl;

// The design that loads on a fresh page load: a calm, static medallion (no animation, no background plate) in one light
// ink with a gold accent, built so the layer list teaches the features. Circle: Ring (borders), Line (ticks), Asset
// (mountains bent along the ring), Text (along the ring), Shape (beads), Straight line (rays) with a Mask that cuts a
// clean gap, a Repeat rosette and a Blend between two rings. Straight: rails (Guide), Asset, Line, Shape in one group.
// Not shown: texture mask, art brush, fills. The exact old default lives on as REGRESSION_PROJECT.
const DEFAULT_PROJECT = {
  "formatVersion": 1,
  "circle": {
    "layers": [
      {"id":1,"type":"ring","name":"Outer ring","radius":1900,"visible":true,"strokeWidth":12,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":4},
      {"id":2,"type":"ring","name":"Fine outer line","radius":1836,"visible":true,"strokeWidth":5,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":4},
      {"id":3,"type":"motif","name":"Mountains","radius":1722,"visible":true,"imageDataUrl":DEFAULT_MOUNTAIN_PNG,"imageName":"mountain 1.png","naturalWidth":700,"naturalHeight":700,"size":330,"count":36,"startAngle":0,"followRing":true,"rotation":0,"bend":100,"flip":false,"flipHorizontal":false,"alternateFlip":true,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":4},
      {"id":4,"type":"ring","name":"Band border","radius":1610,"visible":true,"strokeWidth":12,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":4},
      {"id":5,"type":"line","name":"Ticks","radius":1540,"visible":true,"count":144,"startAngle":0,"followRing":true,"rotation":0,"strokeWidth":5,"strokeColor":"#e0e0e0","length":44,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":5},
      {"id":6,"type":"ring","name":"Ticks border","radius":1470,"visible":true,"strokeWidth":5,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":5},
      {"id":7,"type":"text","name":"Text","radius":1190,"visible":true,"text":"ORNAMENT ATELIER","fontId":"bundled-cinzeldecorative","textColor":"#e0e0e0","letterSpacing":40,"textAlign":"center","textLayout":2,"leading":120,"kerning":"auto","scaleX":100,"scaleY":100,"baselineShift":0,"charRotation":0,"allCaps":false,"smallCaps":false,"underline":false,"strike":false,"textDirection":"around","textRead":"outward","wordRotation":0,"size":130,"count":1,"fitArc":false,"startAngle":0,"followRing":true,"rotation":0,"bend":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":6},
      {"id":8,"type":"ring","name":"Text border","radius":1000,"visible":true,"strokeWidth":12,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":6},
      {"id":9,"type":"shape","name":"Beads","radius":1000,"visible":true,"shapeKind":"circle","size":44,"sizeY":44,"lockRatio":true,"fillColor":"#e0e0e0","fillOpacity":0,"strokeWidth":6,"strokeColor":"#c9a45c","count":12,"startAngle":15,"followRing":true,"rotation":0,"bend":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"flipOffset":0,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":6},
      {"id":15,"type":"shape","name":"Bottom diamond","radius":1190,"visible":true,"shapeKind":"square","size":50,"sizeY":50,"lockRatio":true,"fillColor":"#c9a45c","fillOpacity":0,"strokeWidth":6,"strokeColor":"#c9a45c","count":1,"startAngle":180,"followRing":true,"rotation":45,"bend":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"flipOffset":0,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":6},
      {"id":16,"type":"shape","name":"Side dots","radius":1190,"visible":true,"shapeKind":"circle","size":32,"sizeY":32,"lockRatio":true,"fillColor":"#c9a45c","fillOpacity":100,"strokeWidth":0,"strokeColor":"#c9a45c","count":2,"startAngle":90,"followRing":true,"rotation":0,"bend":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"flipOffset":0,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":6},
      {"id":10,"type":"straight","name":"Rays","visible":true,"angle":0,"length":540,"offset":690,"strokeWidth":6,"strokeColor":"#e0e0e0","lineStyle":"solid","dashLength":70,"dashGap":40,"count":24,"groupId":1,"animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10},
      {"id":11,"type":"ring","name":"Ray mask","radius":690,"visible":true,"strokeWidth":44,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"mask":true,"groupId":1},
      {"id":12,"type":"ring","name":"Petal","radius":170,"visible":true,"strokeWidth":8,"strokeColor":"#c9a45c","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":-170,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":2},
      {"id":13,"type":"ring","name":"Blend start","radius":22,"visible":true,"strokeWidth":8,"strokeColor":"#e0e0e0","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":3},
      {"id":14,"type":"ring","name":"Blend end","radius":104,"visible":true,"strokeWidth":6,"strokeColor":"#c9a45c","fillOn":false,"fillColor":"#e0e0e0","animSpeed":0,"originX":0,"originY":0,"mirror":"none","arcStart":0,"arcSweep":360,"gapCount":0,"gapSize":10,"groupId":3}
    ],
    "groups": [
      {"id":1,"name":"Rays and cut","visible":true,"parentId":7,"originX":0,"originY":0},
      {"id":2,"name":"Rosette","visible":true,"parentId":7,"originX":0,"originY":0,"repeat":{"pivotX":0,"pivotY":0,"copies":12,"totalAngle":360,"startAngle":0,"rotateCopies":true,"pivotScale":100}},
      {"id":3,"name":"Blend","visible":true,"parentId":7,"originX":0,"originY":0,"blend":{"startId":13,"endId":14,"steps":3,"easing":"linear","path":"straight","pivotX":0,"pivotY":0,"totalAngle":170,"rotateCopies":true,"closeLoop":false}},
      {"id":4,"name":"Outer border","visible":true,"parentId":null,"originX":0,"originY":0},
      {"id":5,"name":"Dial","visible":true,"parentId":null,"originX":0,"originY":0},
      {"id":6,"name":"Lettering","visible":true,"parentId":null,"originX":0,"originY":0},
      {"id":7,"name":"Centre","visible":true,"parentId":null,"originX":0,"originY":0}
    ],
    "activeLayerId": 7,
    "roughness": 20
  },
  "straight": {
    "layers": [
      {"id":1,"type":"guide","name":"Upper rail","position":-170,"visible":true,"strokeWidth":10,"strokeColor":"#e0e0e0","groupId":4},
      {"id":2,"type":"guide","name":"Upper fine line","position":-206,"visible":true,"strokeWidth":5,"strokeColor":"#e0e0e0","groupId":4},
      {"id":3,"type":"motif","name":"Mountains","position":0,"visible":true,"imageDataUrl":DEFAULT_MOUNTAIN_PNG,"imageName":"mountain 1.png","naturalWidth":700,"naturalHeight":700,"size":290,"count":8,"startOffset":0,"rotation":0,"flip":false,"flipHorizontal":false,"alternateFlip":true,"animSpeed":0,"groupId":1},
      {"id":4,"type":"guide","name":"Lower rail","position":170,"visible":true,"strokeWidth":10,"strokeColor":"#e0e0e0","groupId":5},
      {"id":5,"type":"guide","name":"Lower fine line","position":206,"visible":true,"strokeWidth":5,"strokeColor":"#e0e0e0","groupId":5},
      {"id":6,"type":"line","name":"Ticks above","position":-262,"visible":true,"count":80,"startOffset":0,"rotation":0,"strokeWidth":5,"strokeColor":"#e0e0e0","length":30,"animSpeed":0,"groupId":2},
      {"id":7,"type":"line","name":"Ticks below","position":262,"visible":true,"count":80,"startOffset":0,"rotation":0,"strokeWidth":5,"strokeColor":"#e0e0e0","length":30,"animSpeed":0,"groupId":2},
      {"id":8,"type":"shape","name":"Beads above","position":-322,"visible":true,"shapeKind":"circle","size":34,"sizeY":34,"lockRatio":true,"fillColor":"#e0e0e0","fillOpacity":0,"strokeWidth":6,"strokeColor":"#c9a45c","count":16,"startOffset":0,"rotation":0,"animSpeed":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"flipOffset":0,"groupId":3},
      {"id":9,"type":"shape","name":"Beads below","position":322,"visible":true,"shapeKind":"circle","size":34,"sizeY":34,"lockRatio":true,"fillColor":"#e0e0e0","fillOpacity":0,"strokeWidth":6,"strokeColor":"#c9a45c","count":16,"startOffset":62.5,"rotation":0,"animSpeed":0,"flip":false,"flipHorizontal":false,"alternateFlip":false,"flipOffset":0,"groupId":3}
    ],
    "groups": [
      {"id":1,"name":"Frieze","visible":true,"parentId":null,"originX":1000,"originY":0},
      {"id":4,"name":"Upper rails","visible":true,"parentId":1,"originX":1000,"originY":0},
      {"id":5,"name":"Lower rails","visible":true,"parentId":1,"originX":1000,"originY":0},
      {"id":2,"name":"Ticks","visible":true,"parentId":null,"originX":1000,"originY":0},
      {"id":3,"name":"Beads","visible":true,"parentId":null,"originX":1000,"originY":0}
    ],
    "activeLayerId": 3,
    "tileWidth": 2000,
    "roughness": 20,
    "loopDuration": 12,
    "fps": 24
  }
};

// Saves only whichever mode is currently showing — you save the Ring or the Straight
// tile, not both bundled together (that was the old v1 format; see applyProjectData's
// fallback for opening those files).
function buildProjectData() {
  if (currentMode === "circle") {
    return {
      formatVersion: PROJECT_FORMAT_VERSION,
      mode: "circle",
      layers: snapshotLayers(state.layers),
      ...groupsField(state.groups),
      ...projectFontsField(state.layers),
      activeLayerId: state.activeLayerId,
      mask: JSON.parse(JSON.stringify(state.mask)),
      roughness: state.roughness,
      ...(state.scaleStrokes ? { scaleStrokes: true } : {}),
      brush: { ...state.brush },
    };
  }
  return {
    formatVersion: PROJECT_FORMAT_VERSION,
    mode: "straight",
    layers: snapshotLayers(smState.layers),
    ...groupsField(smState.groups),
    ...projectFontsField(smState.layers),
    activeLayerId: smState.activeLayerId,
    tileWidth: smState.tileWidth,
    loopDuration: smState.loopDuration,
    fps: smState.fps,
    mask: JSON.parse(JSON.stringify(smState.mask)),
    roughness: smState.roughness,
    ...(smState.scaleStrokes ? { scaleStrokes: true } : {}),
    brush: { ...smState.brush },
  };
}

// Groups are saved only when there are some, so a project without groups is the same file as before.
function groupsField(groups) {
  return groups.length > 0 ? { groups: JSON.parse(JSON.stringify(groups)) } : {};
}

// Only fonts this mode's text layers use are embedded (and nothing at all when there are
// none, so projects without text look exactly as before).
function projectFontsField(layers) {
  const fonts = collectProjectFonts(layers);
  return Object.keys(fonts).length > 0 ? { fonts } : {};
}

function setProjectStatus(message, isError) {
  const el = document.getElementById("projectStatus");
  el.textContent = message;
  el.style.color = isError ? "#ff8a8a" : "";
}

// Files saved before Placement existed lack its fields; filling them in on load keeps
// the mixed-value check from seeing "undefined" next to 0 as a disagreement.
function withPlacementDefaults(layers) {
  // (a ring from an older file also gets its Fill fields, off, so a mixed selection never compares undefined with false)
  return layers.map((l) => ({ ...placementDefaults(), ...(l.type === "ring" ? { fillOn: false, fillColor: "#e0e0e0" } : null), ...(l.type === "text" ? TEXT_STYLE_DEFAULTS : null), ...l }));
}

function maxLayerId(layers) {
  return layers.reduce((max, l) => Math.max(max, l.id), 0);
}

// --- Project files as PNG ---
// A save is one PNG: the full-size export image of the design (what Explorer shows as the thumbnail) with the
// full project JSON inside an iTXt chunk under PROJECT_PNG_KEYWORD. Open Project and drop read
// it back; plain .json files from before still open. The JSON also carries name / createdAt /
// savedAt / tags / note (projectMeta, one per mode); none of them changes the drawing.
const PROJECT_PNG_KEYWORD = "ornament-atelier";
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const projectMeta = { circle: null, straight: null };

function currentProjectMeta() {
  if (!projectMeta[currentMode]) projectMeta[currentMode] = { name: "", createdAt: null, tags: [], note: "" };
  return projectMeta[currentMode];
}

function syncProjectNameField() {
  const el = document.getElementById("projectName");
  if (el) el.value = currentProjectMeta().name || "";
}

// Project JSON plus its metadata. `opts.createdAt` / `opts.savedAt` / `opts.name` / `opts.note`
// override the mode's own (used when old files are converted).
function buildProjectFileData(opts = {}) {
  const meta = currentProjectMeta();
  const now = new Date().toISOString();
  const data = buildProjectData();
  return {
    formatVersion: data.formatVersion,
    app: "Ornament Atelier",
    mode: data.mode,
    name: opts.name ?? meta.name ?? "",
    createdAt: opts.createdAt || meta.createdAt || now,
    savedAt: opts.savedAt || now,
    tags: Array.isArray(meta.tags) ? meta.tags.slice() : [],
    note: opts.note ?? meta.note ?? "",
    ...data,
  };
}

const PROJECT_TYPE_WORDS = { ring: "ring", line: "line", straight: "straight", motif: "asset", shape: "shape", text: "text", guide: "guide" };

// "7rings-2assets-r1900" (Circle: max ring radius) or "3lines-1text-w2000" (Straight: tile width).
function projectFeatureSummary(data) {
  const counts = new Map();
  for (const l of data.layers || []) {
    const w = PROJECT_TYPE_WORDS[l.type] || l.type || "layer";
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  const parts = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w, n]) => `${n}${w}${n === 1 ? "" : "s"}`);
  if (parts.length === 0) parts.push("empty");
  if (data.mode === "circle") {
    const radii = (data.layers || []).filter((l) => l.type === "ring" && Number.isFinite(Number(l.radius))).map((l) => Number(l.radius));
    if (radii.length) parts.push(`r${Math.round(Math.max(...radii))}`);
  } else if (data.tileWidth) {
    parts.push(`w${Math.round(data.tileWidth)}`);
  }
  return parts.join("-");
}

function safeFileNamePart(text) {
  return String(text || "").normalize("NFC").trim().replace(/[\\/:*?"<>|\x00-\x1f]+/g, "").replace(/\s+/g, "-").replace(/^[.-]+|[.-]+$/g, "").slice(0, 60);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

// ornament-circle_2026-11-19_14-32_7rings-2assets-r1900_name.png (local time of `when`)
function projectFileName(data, when) {
  const d = when instanceof Date ? when : new Date(when);
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}_${pad2(d.getHours())}-${pad2(d.getMinutes())}`;
  const name = safeFileNamePart(data.name);
  return `ornament-${data.mode}_${stamp}_${projectFeatureSummary(data)}${name ? "_" + name : ""}.png`;
}

// The plain PNG export of the current mode at full size, transparent (the same pixels as Export PNG).
function renderProjectImage(mode) {
  return mode === "circle" ? renderCircleExportCanvas() : renderStraightExportCanvas();
}

async function zlibBytes(bytes, inflate) {
  const stream = new Blob([bytes]).stream().pipeThrough(inflate ? new DecompressionStream("deflate") : new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pngChunk(type, data) {
  const head = new Uint8Array(8);
  new DataView(head.buffer).setUint32(0, data.length);
  const typeBytes = new TextEncoder().encode(type);
  head.set(typeBytes, 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(0, crc32(concatBytes([typeBytes, data])));
  return concatBytes([head, data, crc]);
}

// iTXt, zlib-compressed: keyword \0 flag=1 method=0 language \0 translated keyword \0 text
async function projectITxtChunk(json) {
  const enc = new TextEncoder();
  const text = await zlibBytes(enc.encode(json), false);
  return pngChunk("iTXt", concatBytes([enc.encode(PROJECT_PNG_KEYWORD), new Uint8Array([0, 1, 0, 0, 0]), text]));
}

function isPngBytes(bytes) {
  return bytes.length > 8 && PNG_SIGNATURE.every((v, i) => bytes[i] === v);
}

// The chunk goes right after IHDR (byte 33), so readers find it before the pixel data.
async function buildProjectPng(data) {
  const canvas = await renderProjectImage(data.mode);
  const png = new Uint8Array(await canvasToPngBuffer(canvas));
  const chunk = await projectITxtChunk(JSON.stringify(data));
  return new Blob([png.subarray(0, 33), chunk, png.subarray(33)], { type: "image/png" });
}

// The project JSON text inside a PNG, or null when the PNG has none.
async function readProjectJsonFromPng(bytes) {
  const dec = new TextDecoder();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = dec.decode(bytes.subarray(pos + 4, pos + 8));
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IEND") break;
    if (type !== "iTXt" && type !== "zTXt" && type !== "tEXt") continue;
    const k = data.indexOf(0);
    if (k < 0 || dec.decode(data.subarray(0, k)) !== PROJECT_PNG_KEYWORD) continue;
    if (type === "tEXt") return dec.decode(data.subarray(k + 1));
    if (type === "zTXt") return dec.decode(await zlibBytes(data.subarray(k + 2), true));
    const compressed = data[k + 1] === 1;
    let p = k + 3;
    p = data.indexOf(0, p) + 1; // language tag
    p = data.indexOf(0, p) + 1; // translated keyword
    const body = data.subarray(p);
    return dec.decode(compressed ? await zlibBytes(body, true) : body);
  }
  return null;
}

let saveInFlight = false;
async function saveProject() {
  if (saveInFlight) return;
  saveInFlight = true;
  try {
    setProjectStatus("Saving…");
    await new Promise((r) => setTimeout(r, 30)); // let the status paint before the heavy render
    const data = buildProjectFileData();
    const blob = await buildProjectPng(data);
    const filename = projectFileName(data, new Date(data.savedAt));
    downloadBlob(blob, filename);
    currentProjectMeta().createdAt = data.createdAt;
    setProjectStatus(`Saved "${filename}".`);
  } catch (e) {
    console.error(e);
    setProjectStatus(`Couldn't save: ${e.message}`, true);
  } finally {
    saveInFlight = false;
  }
}

// Startup only — populates BOTH modes at once from one bundled preset, so switching
// modes right after loading the page still shows something. Clones via snapshotLayers
// rather than assigning DEFAULT_PROJECT's arrays directly, since it's a module-level
// constant reused as-is on every page load and shouldn't be mutable by later edits.
// The user-facing Open Project flow (applyProjectData, below) is single-mode instead —
// this function is deliberately not exposed to it.
function applyDefaultProject(data) {
  pushHistory();
  state.layers = withPlacementDefaults(snapshotLayers(data.circle.layers));
  state.groups = sanitizeGroups(data.circle.groups, true);
  normalizeGroups(state);
  state.activeLayerId = data.circle.activeLayerId ?? null;
  state.mask = data.circle.mask ? JSON.parse(JSON.stringify(data.circle.mask)) : createDefaultMask();
  state.roughness = data.circle.roughness ?? 50;
  state.scaleStrokes = !!data.circle.scaleStrokes;
  state.brush = sanitizeBrush(data.circle.brush);
  refreshBrushControls();
  setFieldValue("roughness", state.roughness);
  nextLayerId = maxLayerId(state.layers) + 1;
  reloadMissingImages(state.layers, render);
  renderLayerList();
  refreshControls();
  refreshMaskControls();
  render();

  smPushHistory();
  smState.layers = snapshotLayers(data.straight.layers);
  smState.groups = sanitizeGroups(data.straight.groups);
  normalizeGroups(smState);
  smState.activeLayerId = data.straight.activeLayerId ?? null;
  smState.tileWidth = data.straight.tileWidth || 800;
  smState.loopDuration = data.straight.loopDuration || 6;
  smState.fps = data.straight.fps || 24;
  smState.mask = data.straight.mask ? JSON.parse(JSON.stringify(data.straight.mask)) : createDefaultMask();
  smState.roughness = data.straight.roughness ?? 50;
  smState.scaleStrokes = !!data.straight.scaleStrokes;
  smState.brush = sanitizeBrush(data.straight.brush);
  refreshBrushControls();
  smSetFieldValue("smTileWidth", smState.tileWidth);
  smSetFieldValue("smLoopDuration", smState.loopDuration);
  smSetFieldValue("smFps", smState.fps);
  smSetFieldValue("smRoughness", smState.roughness);
  smNextLayerId = maxLayerId(smState.layers) + 1;
  reloadMissingImages(smState.layers, smRender);
  smRenderLayerList();
  smRefreshControls();
  smRefreshMaskControls();
  smRender();
  ensureAnimationRunning();
}

// --- Regression check (console) ---
// regressionHashes() / showcaseHashes(): sha-256 (first 12 hex) of the Circle and Straight SVG exports of the frozen
// REGRESSION_PROJECT (the old default) or of the current DEFAULT_PROJECT, drawn at animation time 0. The editor state is
// saved first and put back exactly afterwards (same layer objects, selection, undo history, ids), so nothing visible
// or undoable is left behind. Expected: regressionHashes() -> { circle: "b4a903ab7573", straight: "4acee3588bf0" }.
async function designHashes(project) {
  const keep = {
    state: { ...state },
    sm: { ...smState },
    hist: [historyStack.slice(), redoStack.slice(), smHistoryStack.slice(), smRedoStack.slice()],
    ids: [nextLayerId, smNextLayerId, nextGroupId],
  };
  const sha = async (text) => {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
  };
  try {
    applyDefaultProject(project);
    // wait for the asset bitmaps and the fonts, then draw once more so the export sees them
    for (let i = 0; i < 100; i++) {
      render();
      smRender();
      const imagesReady = [...state.layers, ...smState.layers].every((l) => l.type !== "motif" || !l.imageDataUrl || l.imageEl);
      const fontsReady = ![...fontRegistry.values()].some((f) => f.status === "loading");
      if (imagesReady && fontsReady && i > 1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const circle = await sha(withFrozenAnimation(() => getExportSvgString("canvas"), render));
    const straight = await sha(withFrozenAnimation(() => smBuildExportSvgString(), smRender));
    return { circle, straight };
  } finally {
    for (const k of Object.keys(state)) delete state[k];
    Object.assign(state, keep.state);
    for (const k of Object.keys(smState)) delete smState[k];
    Object.assign(smState, keep.sm);
    historyStack.splice(0, historyStack.length, ...keep.hist[0]);
    redoStack.splice(0, redoStack.length, ...keep.hist[1]);
    smHistoryStack.splice(0, smHistoryStack.length, ...keep.hist[2]);
    smRedoStack.splice(0, smRedoStack.length, ...keep.hist[3]);
    [nextLayerId, smNextLayerId, nextGroupId] = keep.ids;
    refreshBrushControls();
    setFieldValue("roughness", state.roughness);
    smSetFieldValue("smTileWidth", smState.tileWidth);
    smSetFieldValue("smLoopDuration", smState.loopDuration);
    smSetFieldValue("smFps", smState.fps);
    smSetFieldValue("smRoughness", smState.roughness);
    renderLayerList();
    refreshControls();
    refreshMaskControls();
    render();
    smRenderLayerList();
    smRefreshControls();
    smRefreshMaskControls();
    smRender();
  }
}
function regressionHashes() {
  return designHashes(REGRESSION_PROJECT);
}
function showcaseHashes() {
  return designHashes(DEFAULT_PROJECT);
}

// User-facing Open Project — loads only the one mode the file represents (see
// buildProjectData) into that mode's state, leaving whatever's currently in the OTHER
// mode untouched, then switches to show it. Falls back to the old v1 format (which
// bundled both modes into one file) by loading its Ring side, for anyone opening a
// project saved before this change.
function applyProjectData(data) {
  if (!data.mode && data.circle) {
    applyDefaultProject(data);
    setMode("circle");
    setProjectStatus("Loaded (older project format, saved both at once — showing Circle).");
    return;
  }
  if (data.mode === "circle") {
    pushHistory();
    state.layers = withPlacementDefaults(snapshotLayers(data.layers));
    state.groups = sanitizeGroups(data.groups, true);
    normalizeGroups(state);
    state.activeLayerId = data.activeLayerId ?? null;
    state.mask = data.mask ? JSON.parse(JSON.stringify(data.mask)) : createDefaultMask();
    state.roughness = data.roughness ?? 50;
    state.scaleStrokes = !!data.scaleStrokes;
    state.brush = sanitizeBrush(data.brush);
    refreshBrushControls();
    setFieldValue("roughness", state.roughness);
    nextLayerId = maxLayerId(state.layers) + 1;
    reloadMissingImages(state.layers, render);
    renderLayerList();
    refreshControls();
    refreshMaskControls();
    render();
  } else {
    smPushHistory();
    smState.layers = snapshotLayers(data.layers);
    smState.groups = sanitizeGroups(data.groups);
    normalizeGroups(smState);
    smState.activeLayerId = data.activeLayerId ?? null;
    smState.tileWidth = data.tileWidth || 800;
    smState.loopDuration = data.loopDuration || 6;
    smState.fps = data.fps || 24;
    smState.mask = data.mask ? JSON.parse(JSON.stringify(data.mask)) : createDefaultMask();
    smState.roughness = data.roughness ?? 50;
    smState.scaleStrokes = !!data.scaleStrokes;
    smState.brush = sanitizeBrush(data.brush);
    refreshBrushControls();
    smSetFieldValue("smTileWidth", smState.tileWidth);
    smSetFieldValue("smLoopDuration", smState.loopDuration);
    smSetFieldValue("smFps", smState.fps);
    smSetFieldValue("smRoughness", smState.roughness);
    smNextLayerId = maxLayerId(smState.layers) + 1;
    reloadMissingImages(smState.layers, smRender);
    smRenderLayerList();
    smRefreshControls();
    smRefreshMaskControls();
    smRender();
  }
  setMode(data.mode);
  ensureAnimationRunning();
}

// Open Project: a project .png (JSON inside, see buildProjectPng) or a plain .json. Returns
// true when a project was loaded (the converter for old saves waits on it).
async function loadProject(file) {
  let data;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text;
    if (isPngBytes(bytes)) {
      text = await readProjectJsonFromPng(bytes);
      if (text == null) {
        setProjectStatus("That PNG has no Ornament Atelier project inside.", true);
        return false;
      }
    } else {
      text = new TextDecoder().decode(bytes);
    }
    data = JSON.parse(text);
  } catch (e) {
    setProjectStatus("Couldn't read that file — not a project .png or valid JSON.", true);
    return false;
  }
  {
    const isCurrentFormat = data && (data.mode === "circle" || data.mode === "straight") && Array.isArray(data.layers);
    const isOldFormat = data && data.circle && data.straight && Array.isArray(data.circle.layers) && Array.isArray(data.straight.layers);
    if (!isCurrentFormat && !isOldFormat) {
      setProjectStatus("That file doesn't look like an Ornament Atelier project.", true);
      return false;
    }
    // Embedded fonts must have finished loading before the text layers are rasterised.
    if (isCurrentFormat) await restoreProjectFonts(data.fonts, data.layers);
    applyProjectData(data);
    const mode = isCurrentFormat ? data.mode : "circle";
    projectMeta[mode] = {
      name: typeof data.name === "string" ? data.name : "",
      createdAt: data.createdAt || null,
      tags: Array.isArray(data.tags) ? data.tags.slice() : [],
      note: typeof data.note === "string" ? data.note : "",
    };
    syncProjectNameField();
    setProjectStatus(`Loaded "${file.name}". (Ctrl+Z undoes the load.)`);
    return true;
  }
}

document.getElementById("saveProjectBtn").addEventListener("click", saveProject);
document.getElementById("projectName").addEventListener("input", (e) => {
  currentProjectMeta().name = e.target.value;
});
document.getElementById("openProjectBtn").addEventListener("click", () => {
  document.getElementById("openProjectInput").click();
});
document.getElementById("openProjectInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) loadProject(file);
  e.target.value = ""; // allow re-selecting the same file next time
});

// Drop a project .png or .json anywhere on the window: same path as Open Project (loadProject, which
// detects the mode from the file, pushes undo and reports in the project status line). A
// subtle overlay shows while a file is dragged over the window. Non-.json files are ignored.
(() => {
  const overlay = document.createElement("div");
  overlay.id = "dropOverlay";
  overlay.textContent = "Drop a project .png or .json to open it";
  overlay.hidden = true;
  document.body.appendChild(overlay);
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  const hide = () => {
    depth = 0;
    overlay.hidden = true;
  };
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    overlay.hidden = false;
  });
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) overlay.hidden = true;
  });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); // never let the browser navigate to the dropped file
    hide();
    const file = Array.from(e.dataTransfer.files).find((f) => /\.(json|png)$/i.test(f.name) || f.type === "application/json" || f.type === "image/png");
    if (file) loadProject(file);
    else setProjectStatus("Only project .png or .json files can be dropped here.", true);
  });
})();

// --- Reset buttons (Rotation / Start angle fields, both modes) ---
// Dispatching synthetic events on the target range input reuses its existing
// bindControl/smBindControl wiring, so state updates, num-input sync, and undo
// history all work exactly as if the user dragged the slider to 0.
document.querySelectorAll(".reset-btn").forEach((btn) => {
  if (!btn.dataset.resetTarget) return; // not one of these — e.g. a button only styled like one
  const el = document.getElementById(btn.dataset.resetTarget);
  btn.addEventListener("click", () => {
    el.value = 0;
    el.dispatchEvent(new Event("input"));
    el.dispatchEvent(new Event("change"));
  });
});

// --- Number input UX: select-on-focus, scroll-to-nudge, simple math (every .num-input) ---
// These are type="text" (not type="number") specifically so + - * / can be typed at all —
// a native number input silently swallows those keystrokes, which would make typing an
// expression impossible no matter what the blur handler below does with it.
//
// Evaluates a plain arithmetic expression typed into a number box — e.g. "200/2" or
// "40+15". The character whitelist is checked BEFORE handing anything to Function(), so
// there's no way to reach arbitrary code execution through it: only digits, "+-*/().",
// and spaces ever get that far, same trust boundary as a calculator.
function evaluateNumericExpression(text) {
  const trimmed = text.trim();
  if (trimmed === "" || !/^[-+*/(). \d]+$/.test(trimmed)) return null;
  try {
    const result = Function('"use strict"; return (' + trimmed + ")")();
    return typeof result === "number" && Number.isFinite(result) ? result : null;
  } catch {
    return null;
  }
}

document.querySelectorAll(".num-input").forEach((el) => {
  el.addEventListener("focus", () => el.select());
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") el.blur();
  });
  el.addEventListener("blur", () => {
    const evaluated = evaluateNumericExpression(el.value);
    if (evaluated === null) {
      // Left empty, or not a valid expression — the paired range input always holds
      // the last value that actually made it to the model (bindControl never lets
      // invalid/empty text through to it), so that's the real current value to show.
      const pairedRange = document.getElementById(el.id.replace(/Num$/, ""));
      if (pairedRange) el.value = pairedRange.value;
      return;
    }
    if (String(evaluated) === el.value) return;
    el.value = evaluated;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  // Only while focused — otherwise scrolling the sidebar past a number box would hijack
  // the page scroll and nudge whatever field happened to be under the cursor. Reads
  // min/max/step via getAttribute rather than the .min/.max/.step properties since those
  // IDL properties aren't guaranteed to reflect on a type="text" input the way they do on
  // type="number"/"range".
  el.addEventListener(
    "wheel",
    (e) => {
      if (document.activeElement !== el) return;
      e.preventDefault();
      // data-wheel-step lets a field use a finer scroll-nudge than its slider/typed step
      // (e.g. Straight mode's start offset: slider moves by 5, wheel by 1).
      const step = Number(el.getAttribute("data-wheel-step") ?? el.getAttribute("step")) || 1;
      const minAttr = el.getAttribute("min");
      const maxAttr = el.getAttribute("max");
      const min = minAttr !== null ? Number(minAttr) : -Infinity;
      const max = maxAttr !== null ? Number(maxAttr) : Infinity;
      const base = evaluateNumericExpression(el.value) ?? 0;
      const decimals = (String(step).split(".")[1] || "").length;
      const next = Math.min(max, Math.max(min, base + (e.deltaY < 0 ? step : -step)));
      el.value = Number(next.toFixed(decimals));
      if (currentMode === "circle") noteGesture(); // a wheel burst is a gesture: draft until it stops
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    { passive: false }
  );
});

// --- Text layer fonts: Load font file / Installed fonts ---
// Both buttons exist in each mode's Text panel; everything they do acts on whichever
// mode is showing.
function textModeApi() {
  return currentMode === "circle"
    ? { selected: getSelectedLayers, push: pushHistory, refresh: refreshControls, render }
    : { selected: smGetSelectedLayers, push: smPushHistory, refresh: smRefreshControls, render: smRender };
}

function setFontStatus(message) {
  document.querySelectorAll(".font-status").forEach((el) => (el.textContent = message));
}

function useFontOnSelection(fontId) {
  const api = textModeApi();
  const targets = api.selected().filter((l) => l.type === "text");
  if (targets.length === 0) return;
  api.push();
  for (const l of targets) l.fontId = fontId;
  api.refresh();
  api.render();
}

function stripExtension(name) {
  return name.replace(/\.[^.]+$/, "");
}

const fontFileInput = document.getElementById("fontFileInput");
for (const id of ["textLoadFontBtn", "smTextLoadFontBtn"]) {
  document.getElementById(id).addEventListener("click", () => fontFileInput.click());
}
fontFileInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  setFontStatus("Loading font…");
  try {
    const entry = await addFontFromBlob(stripExtension(file.name), file);
    useFontOnSelection(entry.id);
    setFontStatus(`Loaded ${entry.name}.`);
  } catch (err) {
    setFontStatus(err.message || "That file couldn't be used as a font.");
  }
});

const localFonts = { list: null, dialog: document.getElementById("localFontsDialog") };
const installedFontsButtons = ["textInstalledFontsBtn", "smTextInstalledFontsBtn"].map((id) => document.getElementById(id));
const installedFontsHint = "Installed fonts need Chrome or Edge on desktop. You can still load a font file.";

function disableInstalledFonts(message) {
  installedFontsButtons.forEach((b) => (b.disabled = true));
  setFontStatus(message);
}
if (typeof window.queryLocalFonts !== "function") disableInstalledFonts(installedFontsHint);

function renderLocalFontList() {
  const query = document.getElementById("localFontsSearch").value.trim().toLowerCase();
  const listEl = document.getElementById("localFontsList");
  listEl.innerHTML = "";
  const matches = (localFonts.list || []).filter((f) => !query || localFontLabel(f).toLowerCase().includes(query));
  for (const f of matches.slice(0, 300)) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "font-dialog-item";
    btn.textContent = localFontLabel(f);
    btn.addEventListener("click", () => pickLocalFont(f));
    listEl.appendChild(btn);
  }
  document.getElementById("localFontsCount").textContent =
    matches.length > 300 ? `Showing 300 of ${matches.length} — type to narrow the list.` : `${matches.length} font(s)`;
}

function localFontLabel(f) {
  return f.fullName || [f.family, f.style].filter(Boolean).join(" ") || f.postscriptName || "Font";
}

function closeLocalFonts() {
  localFonts.dialog.hidden = true;
}

async function pickLocalFont(f) {
  closeLocalFonts();
  setFontStatus("Loading font…");
  try {
    const entry = await addFontFromBlob(localFontLabel(f), await f.blob());
    useFontOnSelection(entry.id);
    setFontStatus(`Loaded ${entry.name}.`);
  } catch (err) {
    setFontStatus(err.message || "That font couldn't be used.");
  }
}

async function openInstalledFonts() {
  if (typeof window.queryLocalFonts !== "function") return disableInstalledFonts(installedFontsHint);
  try {
    if (!localFonts.list) {
      localFonts.list = [...(await window.queryLocalFonts())].sort((a, b) => localFontLabel(a).localeCompare(localFontLabel(b)));
    }
  } catch (err) {
    return disableInstalledFonts("Permission to read installed fonts was denied. Use Load font file…");
  }
  if (localFonts.list.length === 0) return setFontStatus("No installed fonts were found. Use Load font file…");
  document.getElementById("localFontsSearch").value = "";
  renderLocalFontList();
  localFonts.dialog.hidden = false;
  document.getElementById("localFontsSearch").focus();
}
installedFontsButtons.forEach((b) => b.addEventListener("click", openInstalledFonts));
document.getElementById("localFontsSearch").addEventListener("input", renderLocalFontList);
document.getElementById("localFontsClose").addEventListener("click", closeLocalFonts);
localFonts.dialog.addEventListener("click", (e) => {
  if (e.target === localFonts.dialog) closeLocalFonts();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !localFonts.dialog.hidden) closeLocalFonts();
});
populateFontSelects();

// --- Mode switching ---
// `currentMode` is declared near the top of the file (the zoom init needs it early).

function setMode(mode) {
  currentMode = mode;
  document.getElementById("modeCircleBtn").classList.toggle("active", mode === "circle");
  document.getElementById("modeStraightBtn").classList.toggle("active", mode === "straight");
  document.getElementById("circleModeSidebar").style.display = mode === "circle" ? "" : "none";
  document.getElementById("straightModeSidebar").style.display = mode === "straight" ? "" : "none";
  document.getElementById("circleLayersPanel").style.display = mode === "circle" ? "" : "none";
  document.getElementById("straightLayersPanel").style.display = mode === "straight" ? "" : "none";
  document.getElementById("circleModePreview").style.display = mode === "circle" ? "" : "none";
  document.getElementById("ringEditorInfo").style.display = mode === "circle" ? "" : "none";
  document.getElementById("viewToggles").style.display = mode === "circle" ? "" : "none";
  document.getElementById("straightModePreview").style.display = mode === "straight" ? "" : "none";
  if (mode === "straight") smRender();
  syncProjectNameField();
  // "Fit design" only means something for the Ring editor's off-artboard artwork.
  document.getElementById("zoomFitDesignBtn").hidden = mode !== "circle";
  {
    const fitBtn = document.getElementById("zoomFitArtboardBtn");
    fitBtn.textContent = mode === "circle" ? "Fit centre" : "Fit artboard";
    fitBtn.title = mode === "circle" ? "Frame the 4096 units around the ring centre (0)" : "Frame the whole artboard (0)";
  }
  syncOverhang();
  // The Zoom box follows whichever artboard is showing, and the on-screen readouts can
  // only be measured once the newly visible mode is laid out.
  applyZoom();
  resetPreviewView();
  // The animation loop only tracks the VISIBLE mode (see currentModeAnimating), so
  // switching into a mode whose layers are animating is exactly when it may need
  // starting again — the loop will have shut itself down while that mode was hidden.
  ensureAnimationRunning();
}

document.getElementById("modeCircleBtn").addEventListener("click", () => setMode("circle"));
document.getElementById("modeStraightBtn").addEventListener("click", () => setMode("straight"));

// True only where a keystroke is genuinely editing TEXT — the one case where the
// browser's own undo/delete must win. A range slider, colour swatch, checkbox or file
// button is an <input> too, but keystrokes mean nothing in them, so app shortcuts should
// still fire. Testing `tagName === "INPUT"` instead is what made Ctrl+Z silently dead
// after any slider drag: the slider keeps focus, and dragging sliders is how nearly every
// edit in this app is made, so undo appeared completely broken.
const TEXT_INPUT_TYPES = new Set(["text", "number", "search", "email", "url", "tel", "password"]);

function isTextEditingTarget(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName !== "INPUT") return false;
  return TEXT_INPUT_TYPES.has((el.type || "text").toLowerCase());
}

// Ctrl+Z (or Cmd+Z) undoes, Ctrl+Shift+Z (or Cmd+Shift+Z) redoes — whichever mode is
// currently showing. Skipped while focus is in a text-like field so native text-undo
// (e.g. while typing a layer rename) isn't hijacked.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z") return;
  if (isTextEditingTarget(document.activeElement)) return;
  e.preventDefault();
  if (e.shiftKey) {
    if (currentMode === "circle") redo();
    else smRedo();
  } else {
    if (currentMode === "circle") undo();
    else smUndo();
  }
});

// Ctrl+S (or Cmd+S) saves the current project as a .png file (project inside), same as the "Save
// Project" button — intercepted globally, even while a text field has focus, matching
// the universal "Save" convention, and to stop the browser's native Save Page dialog.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "s") return;
  e.preventDefault();
  saveProject();
});

// Ctrl+F (or Cmd+F) opens a project file, same as the "Open Project" button. This
// intentionally overrides the browser's native Find-in-page while the app is focused
// (a deliberate choice, not an oversight — confirmed with the user).
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
  e.preventDefault();
  document.getElementById("openProjectInput").click();
});

// Ctrl+E (or Cmd+E) exports the current mode's main artboard as a PNG, same as the
// "Ring editor" / "Tile" PNG button — clicking the real button rather than calling an
// export function directly so this works unchanged regardless of which mode is active,
// without needing its own branch on currentMode beyond picking the button id.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "e") return;
  e.preventDefault();
  const btnId = currentMode === "circle" ? "exportPngBtn" : "smExportPngBtn";
  document.getElementById(btnId).click();
});


// Delete removes the active layer, same as the "Remove" button — but only when focus
// isn't inside something text-editable (a number/text box, the layer-rename box, etc.),
// otherwise it would eat the layer out from under someone just trying to delete a
// character while typing.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Delete") return;
  if (isTextEditingTarget(document.activeElement)) return;
  e.preventDefault();
  if (currentMode === "circle") removeLayer();
  else smRemoveLayer();
});

// Ctrl+G groups the selected layers, Ctrl+Shift+G ungroups them — whichever mode is showing.
// Intercepted so the browser's own find-next doesn't run; skipped while typing in a field.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== "g") return;
  if (isTextEditingTarget(document.activeElement)) return;
  e.preventDefault();
  const api = currentMode === "circle" ? circleApi : smApi;
  if (e.shiftKey) ungroupSelection(api);
  else groupSelection(api);
});

// Ctrl+C / Ctrl+X copy or cut the selected layers (not while typing in a field, or with page text selected, where
// the keys keep their normal behaviour). Paste is the browser's own `paste` event: it hands over the system
// clipboard text without any permission, and a text field keeps its normal paste.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  const k = e.key.toLowerCase();
  if (k !== "c" && k !== "x") return;
  if (isTextEditingTarget(document.activeElement)) return;
  if (window.getSelection && String(window.getSelection()).length) return;
  const api = currentMode === "circle" ? circleApi : smApi;
  if (getSelectedLayersFrom(api.target).length === 0) return;
  e.preventDefault();
  if (k === "c") copySelection(api);
  else cutSelection(api);
});

// Safety net: if Ctrl+V gave no `paste` event within a moment (an embedded browser, a blocked clipboard), the
// page clipboard is pasted instead.
let pasteKeyPending = false;
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "v") return;
  if (isTextEditingTarget(document.activeElement) || !pageClipboard) return;
  pasteKeyPending = true;
  setTimeout(() => {
    if (!pasteKeyPending) return;
    pasteKeyPending = false;
    pasteClipboardPayload(currentMode === "circle" ? circleApi : smApi, pageClipboard);
  }, 60);
});

document.addEventListener("paste", (e) => {
  if (isTextEditingTarget(document.activeElement) || isTextEditingTarget(e.target)) return;
  pasteKeyPending = false;
  const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
  const payload = parseClipboardPayload(text) || pageClipboard;
  if (!payload) return;
  e.preventDefault();
  pasteClipboardPayload(currentMode === "circle" ? circleApi : smApi, payload);
});

// --- Init ---

applyDefaultProject(DEFAULT_PROJECT);
// the first state is the showcase itself: undo starts with nothing to undo
historyStack.length = 0;
smHistoryStack.length = 0;
updateAllAnimSizeEstimates();
resetPreviewView();

// --- Scrub fields: drag a .sf-num box left/right to change its value ---------------------------
// Generic: works on any `.sf-num` text box whose id is <rangeId>Num. min/max/step are read from the
// (hidden) range input; the change goes through the box's normal input/change events, so the
// existing bindControl/smBindControl code does state, undo (one step per drag: the first input
// opens the gesture, the final change closes it) and rendering. Shift = 5x coarser. A press that
// moves under 3 px is a click and focuses the box for typing.
(function initScrubFields() {
  const SLOP = 3;
  let drag = null;
  const attr = (el, name, dflt) => {
    const v = el.getAttribute(name);
    return v !== null && Number.isFinite(Number(v)) ? Number(v) : dflt;
  };
  document.querySelectorAll(".sf-num").forEach((box) => {
    box.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || document.activeElement === box) return; // already typing: native caret
      e.preventDefault();
      const range = document.getElementById(box.id.replace(/Num$/, ""));
      // A box with no min/max attribute is unbounded (the slider keeps its own range); the step grid and drag speed still follow the slider.
      const gridMin = attr(range, "min", 0), rmin = attr(range, "min", -Infinity), rmax = attr(range, "max", Infinity);
      const min = attr(box, "min", -Infinity);
      const max = attr(box, "max", Infinity);
      const step = attr(box, "step", 1);
      const cur = Number(box.value.trim() === "" ? range.value : box.value); // the box can hold a value beyond the slider range
      drag = { box, range, min, max, gridMin, span: rmax - rmin, step, x0: e.clientX, y0: e.clientY, base: Number.isFinite(cur) ? cur : 0, moved: false, id: e.pointerId };
      try { box.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
    });
    box.addEventListener("pointermove", (e) => {
      const d = drag;
      if (!d || d.box !== box || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x0;
      if (!d.moved) {
        if (Math.hypot(dx, e.clientY - d.y0) < SLOP) return;
        d.moved = true;
        document.body.classList.add("sf-scrubbing");
      }
      const span = Number.isFinite(d.span) ? d.span : 360;
      const perPx = Math.max(d.step / 6, span / 800) * (e.shiftKey ? 5 : 1);
      let v = d.base + dx * perPx;
      v = d.gridMin + Math.round((v - d.gridMin) / d.step) * d.step; // honour the step grid
      v = Math.min(d.max, Math.max(d.min, v));
      const decimals = (String(d.step).split(".")[1] || "").length;
      const text = String(Number(v.toFixed(decimals)));
      if (box.value === text) return;
      box.value = text;
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const finish = (e) => {
      const d = drag;
      if (!d || d.box !== box || e.pointerId !== d.id) return;
      drag = null;
      document.body.classList.remove("sf-scrubbing");
      if (box.hasPointerCapture && box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
      if (d.moved) box.dispatchEvent(new Event("change", { bubbles: true })); // closes the undo gesture
      else if (e.type === "pointerup") box.focus();
    };
    box.addEventListener("pointerup", finish);
    box.addEventListener("pointercancel", finish);
  });
})();

// --- Selected layer: the Animation row folds to one line (showing the speed); open / closed is remembered in this browser ---
(function initSelAccordions() {
  const STORE = "atelier.selAnimOpen.v1";
  let open;
  try {
    open = new Set(JSON.parse(localStorage.getItem(STORE) || "[]"));
  } catch (e) {
    open = new Set();
  }
  document.querySelectorAll(".sel-acc-head").forEach((head) => {
    const body = document.getElementById(head.getAttribute("aria-controls"));
    const apply = () => {
      const on = open.has(head.id);
      head.setAttribute("aria-expanded", String(on));
      head.parentElement.classList.toggle("is-open", on);
      body.hidden = !on;
    };
    apply();
    head.addEventListener("click", () => {
      if (open.has(head.id)) open.delete(head.id);
      else open.add(head.id);
      apply();
      try {
        localStorage.setItem(STORE, JSON.stringify([...open]));
      } catch (e) {
        /* storage blocked: the fold still works for this visit */
      }
    });
  });
})();

// --- Instant tooltips: any element with data-tip shows its text after ~150 ms (hover or focus) ---
(function initTips() {
  const bubble = document.createElement("div");
  bubble.id = "tipBubble";
  bubble.setAttribute("role", "tooltip");
  document.body.appendChild(bubble);
  let timer = null;
  let current = null;
  const hide = () => {
    clearTimeout(timer);
    current = null;
    bubble.classList.remove("show");
  };
  const show = (el) => {
    current = el;
    bubble.textContent = el.dataset.tip;
    bubble.style.left = "0px";
    bubble.style.top = "0px";
    const r = el.getBoundingClientRect();
    const w = bubble.offsetWidth;
    const h = bubble.offsetHeight;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(4, Math.min(window.innerWidth - w - 4, left));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 4) top = r.top - h - 6;
    bubble.style.left = `${left}px`;
    bubble.style.top = `${top}px`;
    bubble.classList.add("show");
  };
  const arm = (e) => {
    const el = e.target.closest && e.target.closest("[data-tip]");
    if (!el || el === current) return;
    if (e.type === "mouseover" && window.OAHelp && window.OAHelp.covers(el)) return; // its help card replaces this bubble
    hide();
    timer = setTimeout(() => show(el), 150);
  };
  document.addEventListener("mouseover", arm);
  document.addEventListener("focusin", (e) => {
    if (e.target.matches && e.target.matches(":focus-visible")) arm(e);
  });
  document.addEventListener("mouseout", (e) => {
    if (current && !(e.relatedTarget && current.contains(e.relatedTarget))) hide();
    else if (!current) clearTimeout(timer);
  });
  document.addEventListener("focusout", hide);
  document.addEventListener("pointerdown", hide);
  document.addEventListener("scroll", hide, true);
})();

// --- Help cards (texts in help-texts.js) ---
// Resting the pointer on a control that has an entry shows a progress ring next to it; after HELP_WAIT ms the card opens.
// Once a card has been shown, the next control's card opens at once for HELP_WARM ms after the pointer leaves one. The card
// closes on leave (after a short grace), press, scroll, wheel, Escape and while a gesture or drag runs. A touch long press
// opens it; the next tap closes it. The toggle "Help on hover" (remembered in localStorage) switches the whole thing off, and
// then the native titles of the covered controls are back. A control's data-tip bubble is replaced as well while it is on.
(function initHelpCards() {
  if (typeof HELP_TEXTS === "undefined") return;
  const KEY = "ornamentAtelier.helpOnHover";
  const HELP_WAIT = 1000, HELP_WARM = 1500, HELP_GRACE = 120, HELP_LONG = 600;
  const ALIAS = typeof HELP_ALIASES === "undefined" ? {} : HELP_ALIASES;
  let on = true;
  try { if (localStorage.getItem(KEY) === "0") on = false; } catch (_) { /* storage blocked */ }

  const ring = document.createElement("div");
  ring.id = "helpRing";
  ring.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle class="ring-bg" cx="10" cy="10" r="7"/><circle class="ring-fg" cx="10" cy="10" r="7"/><circle class="ring-dot" cx="10" cy="10" r="3.2" style="transform:rotate(90deg);transform-origin:10px 10px"/></svg>';
  ring.style.setProperty("--help-wait", HELP_WAIT + "ms");
  const card = document.createElement("div");
  card.id = "helpCard";
  card.setAttribute("role", "tooltip");
  document.body.append(ring, card);

  const entryKey = (id) => {
    if (!id) return null;
    let k = HELP_TEXTS[id] ? id : ALIAS[id];
    if (!k && id.endsWith("Num")) {
      const b = id.slice(0, -3);
      k = HELP_TEXTS[b] ? b : ALIAS[b];
    }
    return k && HELP_TEXTS[k] ? k : null;
  };
  // The help host for an element: the nearest ancestor (or itself) that has an entry, by data-help, by id, or, for a
  // field or toggle, by the id of a control inside it. An element with its own data-tip (a reset button) is left alone.
  function resolve(t) {
    for (let n = t; n && n !== document.body && n.nodeType === 1; n = n.parentElement) {
      const dh = n.dataset && n.dataset.help;
      if (dh && HELP_TEXTS[dh]) return { key: dh, host: n };
      let k = entryKey(n.id);
      if (k) return { key: k, host: n };
      if (n.dataset && n.dataset.tip !== undefined) return null;
      const c = n.classList;
      if (c && (c.contains("sf") || c.contains("sf-toggle"))) {
        for (const el of n.querySelectorAll("[id]")) {
          k = entryKey(el.id);
          if (k) return { key: k, host: n };
        }
      }
      if (c && (c.contains("panel") || c.contains("sidebar") || c.contains("layers-sidebar"))) return null;
    }
    return null;
  }

  // Native titles: moved into data-help-title while help is on, put back when it is off.
  // A control named only by a glyph or an icon (TT, T, U, S, an arrow...) would lose its accessible name with its title, so
  // it gets an aria-label (the help entry's name, else the old title) while help is on; restoreAll takes it away again.
  function keepAccessibleName(el, title) {
    const hit = resolve(el);
    const label = (hit && HELP_TEXTS[hit.key] && HELP_TEXTS[hit.key].name) || title;
    if (!label) return;
    const own = el.matches("button, input, select, textarea, [role=button], [role=switch], [role=checkbox], [tabindex]");
    const controls = own ? [el] : [...el.querySelectorAll("input, button, select, textarea")];
    if (controls.length !== 1) return;
    const c = controls[0];
    if (c.hasAttribute("aria-label") || c.hasAttribute("aria-labelledby")) return;
    if ((el.textContent || "").replace(/\s/g, "").length > 3) return; // real words on it already name it
    if (c.labels && [...c.labels].some((l) => l !== el && (l.textContent || "").replace(/\s/g, "").length > 3)) return;
    c.setAttribute("aria-label", label);
    c.dataset.helpAria = "1";
  }
  const strip = (el) => {
    if (el.hasAttribute("title")) {
      el.dataset.helpTitle = el.getAttribute("title");
      keepAccessibleName(el, el.dataset.helpTitle);
      el.removeAttribute("title");
    }
  };
  function stripAll() {
    document.querySelectorAll("[title]").forEach((el) => { if (resolve(el)) strip(el); });
  }
  function restoreAll() {
    document.querySelectorAll("[data-help-aria]").forEach((el) => {
      el.removeAttribute("aria-label");
      delete el.dataset.helpAria;
    });
    document.querySelectorAll("[data-help-title]").forEach((el) => {
      el.setAttribute("title", el.dataset.helpTitle);
      delete el.dataset.helpTitle;
    });
  }

  let host = null;        // the help host the pointer is on (ring running or card shown for it)
  let shown = null;       // host whose card is visible
  let waitTimer = null, graceTimer = null, longTimer = null;
  let warmUntil = 0;
  let quiet = null;       // host that was dismissed by a press: no new ring until the pointer leaves it
  let touchStamp = -1e9, longFired = false, touchStart = null;
  let mx = 0, my = 0;

  const gesture = () => (typeof pointerIsDown !== "undefined" && pointerIsDown) || (typeof drafting !== "undefined" && drafting);

  function hideRing() {
    clearTimeout(waitTimer);
    waitTimer = null;
    ring.classList.remove("show", "run");
  }
  function hideCard() {
    clearTimeout(graceTimer);
    graceTimer = null;
    if (shown) warmUntil = performance.now() + HELP_WARM;
    shown = null;
    card.classList.remove("show");
  }
  function hideAll() {
    hideRing();
    hideCard();
    host = null;
  }

  function fillCard(key, h) {
    const e = HELP_TEXTS[key];
    card.textContent = "";
    const name = document.createElement("b");
    name.className = "help-name";
    name.textContent = e.name || "";
    const text = document.createElement("p");
    text.className = "help-text";
    text.textContent = e.text || h.dataset.helpTitle || "";
    card.append(name, text);
    if (e.shortcut) {
      const keys = document.createElement("div");
      keys.className = "help-keys";
      keys.append("Shortcut: ");
      e.shortcut.split("+").forEach((k, i) => {
        if (i) keys.append(" + ");
        const kb = document.createElement("kbd");
        kb.textContent = k;
        keys.append(kb);
      });
      card.append(keys);
    }
    // A button that is disabled right now says why (the app keeps the reason in its data-tip).
    const tip = h.dataset.tip;
    const off = h.disabled || h.querySelector("button:disabled");
    if (tip && off) {
      const now = document.createElement("p");
      now.className = "help-now";
      now.textContent = tip;
      card.append(now);
    }
  }
  function placeCard(h) {
    card.style.left = "0px";
    card.style.top = "0px";
    const r = h.getBoundingClientRect();
    const w = card.offsetWidth, ht = card.offsetHeight;
    const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
    let left = r.left + r.width / 2 - w / 2;
    left = Math.max(4, Math.min(vw - w - 4, left));
    let top = r.bottom + 8;
    if (top + ht > vh - 4) top = r.top - ht - 8;
    top = Math.max(4, Math.min(vh - ht - 4, top));
    card.style.left = left + "px";
    card.style.top = top + "px";
  }
  function showCard(key, h) {
    hideRing();
    clearTimeout(graceTimer);
    graceTimer = null;
    fillCard(key, h);
    placeCard(h);
    shown = h;
    host = h;
    card.classList.add("show");
  }

  function startRing(key, h) {
    hideRing();
    ring.style.left = mx + 14 + "px";
    ring.style.top = my + 16 + "px";
    ring.classList.add("show");
    void ring.getBoundingClientRect();
    ring.classList.add("run");
    waitTimer = setTimeout(() => {
      waitTimer = null;
      if (!on || host !== h || !document.contains(h) || gesture()) { hideRing(); return; }
      showCard(key, h);
    }, HELP_WAIT);
  }

  function enter(e) {
    if (!on) return;
    if (e.sourceCapabilities && e.sourceCapabilities.firesTouchEvents) return;
    if (performance.now() - touchStamp < 1000) return;
    const t = e.target;
    if (!t || t.nodeType !== 1) return;
    mx = e.clientX;
    my = e.clientY;
    const r = resolve(t);
    if (!r) {
      if (host) leave();
      return;
    }
    // the native title of what is under the pointer must not pop up (titles added later by the app, for instance)
    for (let n = t; n && n !== r.host.parentElement; n = n.parentElement) strip(n);
    if (r.host === host) return;
    clearTimeout(graceTimer);
    graceTimer = null;
    if (quiet !== r.host) quiet = null;
    if (e.buttons || gesture()) { hideAll(); return; }
    hideRing();
    host = r.host;
    if (quiet === host) return;
    if (shown || performance.now() < warmUntil) showCard(r.key, host);
    else startRing(r.key, host);
  }
  function leave() {
    hideRing();
    host = null;
    quiet = null;
    if (shown) {
      clearTimeout(graceTimer);
      graceTimer = setTimeout(hideCard, HELP_GRACE);
    }
  }

  document.addEventListener("mouseover", enter);
  document.addEventListener("mousemove", (e) => {
    mx = e.clientX;
    my = e.clientY;
    if (ring.classList.contains("show")) {
      ring.style.left = mx + 14 + "px";
      ring.style.top = my + 16 + "px";
    }
  }, true);
  document.addEventListener("mouseout", (e) => {
    if (!e.relatedTarget) leave();
  });
  window.addEventListener("blur", hideAll);

  // press, scroll, wheel, Escape: the card goes (a mouse press also keeps it away until the pointer leaves the control)
  window.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") {
      touchStamp = performance.now();
      const had = !!shown;
      hideAll();
      longFired = false;
      clearTimeout(longTimer);
      if (!on || had) return;
      const r = resolve(e.target);
      if (!r) return;
      touchStart = { x: e.clientX, y: e.clientY };
      longTimer = setTimeout(() => {
        longTimer = null;
        longFired = true;
        showCard(r.key, r.host);
      }, HELP_LONG);
      return;
    }
    const was = host;
    hideAll();
    quiet = was;
    host = was;
  }, true);
  const cancelLong = () => { clearTimeout(longTimer); longTimer = null; touchStart = null; };
  window.addEventListener("pointermove", (e) => {
    if (touchStart && Math.hypot(e.clientX - touchStart.x, e.clientY - touchStart.y) > 10) cancelLong();
  }, true);
  window.addEventListener("pointerup", cancelLong, true);
  window.addEventListener("pointercancel", cancelLong, true);
  // a long press that opened a card must not also click the control it was held on
  window.addEventListener("click", (e) => {
    if (!longFired) return;
    longFired = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  window.addEventListener("contextmenu", (e) => {
    if (on && (longTimer || shown) && performance.now() - touchStamp < 2000) e.preventDefault();
  }, true);
  document.addEventListener("scroll", hideAll, true);
  window.addEventListener("wheel", hideAll, { capture: true, passive: true });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape") hideAll(); }, true);

  // the toggle
  const btn = document.getElementById("helpHoverToggle");
  const apply = () => {
    if (btn) btn.setAttribute("aria-pressed", on ? "true" : "false");
    if (on) stripAll();
    else {
      hideAll();
      restoreAll();
    }
  };
  if (btn) {
    btn.addEventListener("click", () => {
      on = !on;
      try { localStorage.setItem(KEY, on ? "1" : "0"); } catch (_) { /* storage blocked */ }
      apply();
    });
  }
  apply();
  // The data-tip bubble (initTips) asks here: a control with a help card does not also get that bubble.
  window.OAHelp = { covers: (el) => on && !!resolve(el), resolve };
})();

// Select -> button group. The real <select> stays in the DOM (hidden) as the source of truth;
// this builds an even grid of option buttons next to it. Clicking one sets select.value and fires
// 'input' then 'change' (as a native pick does). Sync: the select's value/selectedIndex setters are
// wrapped per element (app code assigns .value on refresh, undo, layer switch, mixed selection),
// and a MutationObserver rebuilds when options are added, removed, hidden or disabled.
// Button text is the option text up to " (" ; the full text goes to the #tipBubble tooltip.
(function initSelectButtons() {
  const SKIP = new Set(["textFont", "smTextFont"]);
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  const indexDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "selectedIndex");

  function enhance(select) {
    const group = document.createElement("div");
    group.className = "sf-opts";
    group.setAttribute("role", "group");
    const lab = select.id && document.querySelector(`label[for="${select.id}"]`);
    if (lab) group.setAttribute("aria-label", lab.textContent.trim());
    select.after(group);
    select.classList.add("sf-opts-source");

    const sync = () => {
      const cur = valueDesc.get.call(select);
      // A disabled field (no layer, mixed selection, straight line) shows no active button.
      const has = select.selectedIndex >= 0 && !select.closest(".sf.disabled");
      for (const b of group.children) {
        const on = has && b.dataset.value === cur;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", on ? "true" : "false");
      }
    };

    const rebuild = () => {
      const opts = [...select.options].filter((o) => !o.hidden && o.value !== "");
      group.textContent = "";
      const n = opts.length;
      const longest = Math.max(0, ...opts.map((o) => o.textContent.split(" (")[0].trim().length));
      const cols = n <= 2 ? 2 : n === 3 ? 3 : n === 4 ? 2 : longest <= 11 ? 3 : 2;
      const tiles = select.id === "layerTypeSelect" || select.id === "smLayerTypeSelect"; // one row of equal tiles
      group.classList.toggle("sf-opts-tiles", tiles);
      group.style.gridTemplateColumns = tiles ? `repeat(${n}, minmax(0, 1fr))` : "repeat(6, minmax(0, 1fr))";
      const span = 6 / cols;
      const rem = n % cols;
      opts.forEach((o, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.dataset.value = o.value;
        const full = o.textContent.trim();
        const short = full.split(" (")[0].trim();
        const iconSet = select.id === "smLayerTypeSelect" ? LAYER_TYPE_ICONS.straight : select.id === "layerTypeSelect" ? LAYER_TYPE_ICONS.circle : null;
        if (iconSet && iconSet[o.value]) b.innerHTML = `${listSvg(iconSet[o.value], 16)}${escapeHtml(short)}`; // same icon and colour as the creator button
        else b.textContent = short;
        if (short !== full) b.dataset.tip = full;
        b.setAttribute("aria-label", full);
        b.disabled = o.disabled;
        const inLast = rem && i >= n - rem;
        if (!tiles) b.style.gridColumn = `span ${inLast ? 6 / rem : span}`;
        group.appendChild(b);
      });
      sync();
    };

    group.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b || b.disabled) return;
      valueDesc.set.call(select, b.dataset.value);
      sync();
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    Object.defineProperty(select, "value", {
      configurable: true,
      get() { return valueDesc.get.call(this); },
      set(v) { valueDesc.set.call(this, v); sync(); },
    });
    Object.defineProperty(select, "selectedIndex", {
      configurable: true,
      get() { return indexDesc.get.call(this); },
      set(v) { indexDesc.set.call(this, v); sync(); },
    });
    select.addEventListener("change", sync);
    new MutationObserver(rebuild).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "disabled", "label"] });
    rebuild();
  }

  document.querySelectorAll("select").forEach((s) => {
    if (!SKIP.has(s.id) && !s.multiple) enhance(s);
  });
})();

// Fold any settings panel or sub-section by clicking its heading. Each one folds on its own,
// and the folded set is remembered in this browser (localStorage, best effort).
(function initFoldableSections() {
  const STORE = "atelier.folded.v1";
  let folded;
  try {
    folded = new Set(JSON.parse(localStorage.getItem(STORE) || "[]"));
  } catch (e) {
    folded = new Set();
  }
  const save = () => {
    try {
      localStorage.setItem(STORE, JSON.stringify([...folded]));
    } catch (e) {
      /* storage blocked: folding still works for this visit */
    }
  };
  const panels = [...document.querySelectorAll(".sidebar .panel, .layers-sidebar .panel")];
  const panelKey = (p) => p.id || `${(p.closest("[id]") || {}).id || "panel"}#${panels.indexOf(p)}`;
  // Loose controls that follow a sub-section (e.g. the Centre button after Origin) belong to it,
  // so they fold with it.
  panels.forEach((p) => {
    let last = null;
    [...p.children].forEach((c) => {
      if (c.classList.contains("sf-group")) last = c;
      else if (last && c.tagName !== "H2" && !c.classList.contains("ornament-divider")) last.appendChild(c);
    });
  });
  const targets = [];
  panels.forEach((p) => {
    const h = p.querySelector(":scope > h2");
    if (h) targets.push({ el: p, head: h, key: panelKey(p), cls: "is-folded" });
    // A panel whose content is exactly one sub-section needs no sub-heading or fold toggle of its
    // own: the group's label is hidden and the panel heading folds the whole panel.
    const content = [...p.children].filter((c) => c.tagName !== "H2" && !c.classList.contains("ornament-divider"));
    const solo = content.length === 1 && content[0].classList.contains("sf-group") ? content[0] : null;
    if (solo) solo.classList.add("sf-solo");
    p.querySelectorAll(".sf-group").forEach((g, i) => {
      if (g === solo) return; // no head to fold (the index i still counts it, so other keys keep their place)
      const lab = g.querySelector(":scope > .sf-group-label");
      if (lab) targets.push({ el: g, head: lab, key: `${panelKey(p)}/${i}`, cls: "is-folded" });
    });
  });
  targets.forEach((t) => {
    t.head.classList.add("fold-head");
    t.head.setAttribute("role", "button");
    t.head.setAttribute("tabindex", "0");
    const apply = () => {
      const on = folded.has(t.key);
      t.el.classList.toggle(t.cls, on);
      t.head.setAttribute("aria-expanded", String(!on));
    };
    apply();
    const toggle = () => {
      if (folded.has(t.key)) folded.delete(t.key);
      else folded.add(t.key);
      apply();
      save();
    };
    // Buttons inside a heading (Undo / Redo in the Layers title) are not part of the fold toggle.
    t.head.addEventListener("click", (e) => {
      if (!e.target.closest("button")) toggle();
    });
    t.head.addEventListener("keydown", (e) => {
      if (e.target.closest("button")) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        toggle();
      }
    });
  });
})();

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {});
  });
}

// --- Layer list height: drag the grip under the list (double-click resets); remembered per mode in this browser
// (localStorage, best effort), not in projects. The list keeps scrolling inside when its content is taller. ---
(function initLayerListGrips() {
  const MIN_H = 120;
  const DEFAULT_MAX = 280; // the stylesheet's max-height
  const maxH = () => Math.max(MIN_H, window.innerHeight - 160);
  const setup = (listId, key) => {
    const list = document.getElementById(listId);
    const grip = list && list.nextElementSibling;
    if (!grip || !grip.classList.contains("layer-list-grip")) return;
    const KEY = "ornamentAtelier.layerListHeight." + key;
    const apply = (h) => { list.style.maxHeight = h ? Math.round(Math.min(maxH(), Math.max(MIN_H, h))) + "px" : ""; };
    try { const v = Number(localStorage.getItem(KEY)); if (v > 0) apply(v); } catch (_) { /* storage blocked */ }
    let drag = null;
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = { y0: e.clientY, h0: parseFloat(getComputedStyle(list).maxHeight) || DEFAULT_MAX };
      grip.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    grip.addEventListener("pointermove", (e) => { if (drag) apply(drag.h0 + e.clientY - drag.y0); });
    const end = () => {
      if (!drag) return;
      drag = null;
      try { localStorage.setItem(KEY, String(parseFloat(list.style.maxHeight) || DEFAULT_MAX)); } catch (_) { /* storage blocked */ }
    };
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
    grip.addEventListener("dblclick", () => {
      drag = null;
      apply(0);
      try { localStorage.removeItem(KEY); } catch (_) { /* storage blocked */ }
    });
  };
  setup("layerList", "circle");
  setup("smLayerList", "straight");
})();

(() => {
  // Column dividers are one device pixel wide: --dpx = 1 / devicePixelRatio rounded UP to the 1/64 px layout grid (rounding down collapses the box to 0 px at some scales) (also re-armed when the ratio changes without a resize).
  const setDpx = () => {
    document.documentElement.style.setProperty("--dpx", (Math.ceil(64 / (window.devicePixelRatio || 1)) / 64) + "px");
    const mq = window.matchMedia("(resolution: " + (window.devicePixelRatio || 1) + "dppx)");
    mq.addEventListener("change", setDpx, { once: true });
  };
  setDpx();
  window.addEventListener("resize", setDpx);
})();
