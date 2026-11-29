// Help cards: shown after hovering a control for one second (see initHelpCards in app.js).
// Keys are element ids, or the value of a data-help attribute. HELP_ALIASES points other ids at an entry.
const HELP_TEXTS = {
  // --- Mode ---
  modeSwitch: {
    name: "Circle / Straight",
    text: "Circle arranges layers around a ring. Straight lays them along a strip that repeats seamlessly, for borders and bands. Each mode keeps its own layers.",
  },

  // --- Add layer ---
  addRingBtn: {
    name: "Ring layer",
    text: "Adds a circle or arc stroke, with an optional filled disc. Set a start and sweep angle in Placement to make an arc with gaps.",
  },
  addMotifBtn: {
    name: "Asset layer",
    text: "Repeats an uploaded bitmap motif around the ring. Raise Bend to curve it along the ring.",
  },
  addShapeBtn: {
    name: "Shape layer",
    text: "Repeats a built-in shape (circle, square, triangle, half circle, pentagon, hexagon or octagon) around the ring, with its own fill and stroke. Good for beads and teeth.",
  },
  addLineBtn: {
    name: "Line layer",
    text: "Repeats short strokes around the ring, like the ticks of a dial. Good for rays and fringes.",
  },
  addStraightBtn: {
    name: "Straight line layer",
    text: "Adds one free line with its own angle, length and offset. Count copies it around the origin. Not shown in the Straight preview.",
  },
  addTextBtn: {
    name: "Text layer",
    text: "Sets text letter by letter around the ring, straight out from the centre, or as plain straight text. Pick Direction first.",
  },
  smAddGuideBtn: {
    name: "Guide layer",
    text: "Adds a horizontal line across the whole tile at a chosen height. Position and stroke are set in the Guide panel.",
  },
  smAddLineBtn: {
    name: "Line layer",
    text: "Repeats short strokes along the strip, for ticks, stripes and fringes. Position sets the height, Count how many fit in the tile.",
  },
  smAddMotifBtn: {
    name: "Asset layer",
    text: "Repeats an uploaded bitmap motif along the strip. Count sets how many copies fit in one tile.",
  },
  smAddShapeBtn: {
    name: "Shape layer",
    text: "Repeats a built-in shape (circle, square, triangle, half circle, pentagon, hexagon or octagon) along the strip. Alternate flip turns every second copy over.",
  },
  smAddTextBtn: {
    name: "Text layer",
    text: "Repeats text along the strip. The Character settings change leading, tracking, scale and case.",
  },

  // --- Selection tools ---
  groupLayersBtn: {
    name: "Group",
    text: "Puts the selected layers into a group that moves, scales, rotates and hides as one. Groups can be nested, and each has its own origin.",
    shortcut: "Ctrl+G",
  },
  ungroupLayersBtn: {
    name: "Ungroup",
    text: "Dissolves the selected group and leaves its layers in place in the list.",
    shortcut: "Ctrl+Shift+G",
  },
  duplicateLayerBtn: {
    name: "Duplicate",
    text: "Copies the selected layer or group, placed next to the original. The copy sits exactly on top, so change its radius or colour to see it.",
  },
  renameLayerBtn: {
    name: "Rename",
    text: "Type a new name for the selected layer or group. Enter confirms, Esc cancels. Names appear in the layered SVG and Separate Layers export.",
  },
  moveUpBtn: {
    name: "Forward",
    text: "Moves the selected layer one step toward the front. Layers higher in the list are drawn on top, and a mask only cuts layers below it.",
  },
  moveDownBtn: {
    name: "Back",
    text: "Moves the selected layer one step toward the back, behind the layers above it.",
  },
  removeLayerBtn: {
    name: "Remove layer",
    text: "Deletes the selected layers or groups. Undo brings them back. To keep a layer but hide it, use its eye in the list.",
    shortcut: "Delete",
  },
  clearLayersBtn: {
    name: "Clear all layers",
    text: "Removes every layer and group from the current mode. Undo brings them back.",
  },
  undoBtn: {
    name: "Undo",
    text: "Steps back through your changes in the current mode.",
    shortcut: "Ctrl+Z",
  },
  redoBtn: {
    name: "Redo",
    text: "Brings back a change you undid. Making a new change clears it.",
    shortcut: "Ctrl+Shift+Z",
  },

  // --- Blend and Repeat ---
  blendBtn: {
    name: "Blend",
    text: "Creates smooth in-between steps from one layer to another. Select exactly two layers of the same type. Steps follow both layers live as you edit them.",
    shortcut: "Ctrl+Alt+B",
  },
  blendSteps: {
    name: "Blend steps",
    text: "How many in-between layers are generated. More steps give a smoother transition and a slower redraw.",
  },
  blendEasing: {
    name: "Distribution",
    text: "How the steps are spaced. Linear is even, Ease in bunches them near the start, Ease out near the end, Ease in-out at both ends.",
  },
  blendPath: {
    name: "Blend path",
    text: "Straight moves the steps in a line between the two layers' origins. Around a point swings them about a pink pivot, for rosettes and spirals; the end layer then contributes only its look.",
  },
  blendTotal: {
    name: "Total angle",
    text: "How far round the pivot the blend goes. 360 is a full circle; other angles make an arc with a layer at each end. Negative swings the other way.",
  },
  blendRotate: {
    name: "Rotate copies",
    text: "On, each step turns with its position about the pivot, like spokes. Off, copies keep their own orientation.",
  },
  blendClose: {
    name: "Close loop",
    text: "Morphs from the start to the end layer and back to the start. Removes the jump where a full circle closes.",
  },
  blendSwapBtn: {
    name: "Swap start/end",
    text: "Exchanges the start and end layers, reversing the transition.",
  },
  blendExpandBtn: {
    name: "Expand",
    text: "Turns the generated steps into real layers you can edit by hand. The blend is no longer live; Undo reverses it.",
  },
  blendReleaseBtn: {
    name: "Release",
    text: "Removes the blend and keeps only the start and end layers.",
  },
  repeatBtn: {
    name: "Repeat around a point",
    text: "Copies the selected layer or group around a pivot. Copies follow the original live. Drag the pink pivot away from the centre to build a ring of motifs around any point.",
  },
  repeatCopies: {
    name: "Copies",
    text: "Total number of copies, original included. At 360 degrees they are spaced evenly round a full circle. Limit: 5000 generated layers in total.",
  },
  repeatTotal: {
    name: "Total angle",
    text: "How far round the pivot the copies spread. 360 is a full circle; other angles make an arc with a copy at both ends. Negative goes the other way.",
  },
  repeatStart: {
    name: "Start angle",
    text: "Rotates every copy by this angle while the original stays put. Turns the whole rosette about the pivot.",
  },
  repeatPivot: {
    name: "Pivot",
    text: "The point the copies turn about, in units from the ring centre. Drag the pink pivot in the preview, or press Centre to reset it.",
  },
  repeatScale: {
    name: "Scale about the pivot",
    text: "Scales the whole group about the pink pivot, which stays put. Resizes a rosette without moving it.",
  },
  repeatRotate: {
    name: "Rotate copies",
    text: "On, each copy turns with its position about the pivot. Off, copies keep the original's orientation.",
  },
  repeatExpandBtn: {
    name: "Expand",
    text: "Turns the copies into real layers, one group per copy. The repeat is no longer live.",
  },
  repeatReleaseBtn: {
    name: "Release",
    text: "Removes the repeat and keeps only the original group.",
  },

  // --- Layer settings ---
  radius: {
    name: "Radius",
    text: "Distance of the layer's ring from the ring centre. Drag the radius handle in the preview to change it by eye.",
  },
  count: {
    name: "Count",
    text: "How many copies are spread evenly around the ring. Scroll over the count badge in the preview to change it by one.",
  },
  straightCount: {
    name: "Count",
    text: "How many copies of the line are made, each turned about the layer origin. Above 1 it becomes a starburst; Angle turns the whole set.",
  },
  startAngle: {
    name: "Start angle",
    text: "Turns the whole set of copies about the ring by this many degrees. Use it to line layers up or stagger them. The reset button returns it to 0.",
  },
  followRing: {
    name: "Follow ring",
    text: "On, each copy points outward from the ring centre, like spokes. Off, every copy keeps the same orientation. Rotation adds a fixed turn on top.",
  },
  bend: {
    name: "Bend",
    text: "Curves each copy to fit the ring. At 0 it stays flat; higher values wrap it round the ring.",
  },
  flipVertical: {
    name: "Flip vertically",
    text: "Mirrors every copy top to bottom about its own centre. Use Flip offset if a shape lands out of line.",
  },
  flipHorizontal: {
    name: "Flip horizontally",
    text: "Mirrors every copy left to right about its own centre.",
  },
  alternateFlip: {
    name: "Alternate flip",
    text: "Flips every second copy vertically, so neighbours face opposite ways. With Flip vertically also on, the other copies are the flipped ones. Use Flip offset to close gaps.",
  },
  flipOffset: {
    name: "Flip offset",
    text: "Shifts only the flipped copies along their own axis. Fixes shapes like triangles or half circles that land out of line with their neighbours.",
  },
  ringFillOn: {
    name: "Fill the disc",
    text: "Fills the inside of the ring with the fill colour. An arc fills as a pie slice. Not drawn in the Straight preview.",
  },
  layerOpacity: {
    name: "Opacity",
    text: "From 0 (invisible) to 100 (solid). Lower it to let the layers below show through.",
  },
  layerMask: {
    name: "Mask",
    text: "Makes the selected layer or group a mask. It is not drawn; it cuts holes in the layers below it in the same group. Good for cutting letters out of a thick ring.",
  },
  groupScale: {
    name: "Group scale",
    text: "Scales the whole group about its origin, the blue anchor. Scale line widths decides whether strokes scale too.",
  },
  scaleStrokes: {
    name: "Scale line widths",
    text: "On, a group's scale also scales stroke widths. Off, shapes resize but lines keep their thickness.",
  },
  layerAnimToggle: {
    name: "Animation",
    text: "Opens the animation settings of the selected layer. The summary shows its current speed; speed 0 stays still.",
  },
  layerAnimSpeed: {
    name: "Animation speed",
    text: "How fast the layer spins about the ring centre, in degrees per second. Negative spins the other way, 0 keeps it still. Plain rings show no visible spin.",
  },
  smLayerAnimSpeed: {
    name: "Animation speed",
    text: "How many tile widths the layer slides along the strip per loop. Whole numbers only, so the loop repeats seamlessly. Negative goes the other way, 0 keeps it still.",
  },
  randomizeSpeedsBtn: {
    name: "Randomize speeds",
    text: "Gives every layer except plain rings a random speed between -1.5 and 1.5, to preview the design in motion. Undo restores the old speeds.",
  },
  smRandomizeSpeedsBtn: {
    name: "Randomize speeds",
    text: "Gives every layer except guides a random whole-number speed between -4 and 4 tile widths per loop. Undo restores the old speeds.",
  },
  zeroSpeedsBtn: {
    name: "Zero speeds",
    text: "Sets every layer's animation speed to 0, so the design stands still. Undo restores the old speeds.",
  },
  smZeroSpeedsBtn: {
    name: "Zero speeds",
    text: "Sets the speed of every layer except guides to 0, so the strip stands still. Undo restores the old speeds.",
  },

  // --- Placement ---
  placeOrigin: {
    name: "Origin",
    text: "The point the layer is arranged around, as an offset from the ring centre. Moving it gives off-centre rings. Drag the origin handle in the preview, or press Centre to reset.",
  },
  placeMirror: {
    name: "Mirror",
    text: "Adds mirrored copies across the canvas centre lines: left-right, top-bottom, or both. Mirroring is about the artboard centre, so off-centre layers get a twin on the other side.",
  },
  placeArc: {
    name: "Arc and gaps",
    text: "Limits the layer to part of the ring. Arc start and sweep choose the part drawn, Gaps adds breaks, Gap size sets their width in degrees. For broken rings and dashed circles.",
  },
  placeGroupBtns: {
    name: "Group origin",
    text: "Moves only the group's origin, the point it scales and turns about. Members stay put. Ring centre or Contents centre sets where it goes.",
  },

  // --- Roughness and texture mask ---
  roughness: {
    name: "Roughness",
    text: "Gives outlines a hand-made, uneven look. At 0 lines are clean. Higher values make redraws and exports much slower; strokes show plain while you drag.",
  },
  textureMask: {
    name: "Texture mask",
    text: "An uploaded texture that erases parts of the whole artwork for a worn look. White keeps the artwork, black erases it, and the texture repeats across the canvas.",
  },
  maskInvert: {
    name: "Invert texture mask",
    text: "Swaps keep and erase: dark parts keep the artwork, light parts erase it.",
  },
  maskSize: {
    name: "Texture tile size",
    text: "Size of one texture repeat, in units. Smaller gives a finer grain, larger shows the texture bigger.",
  },

  // --- Text ---
  textDirection: {
    name: "Text direction",
    text: "Around the ring sets letters along the ring. Radial sets each line straight out from the centre, like spokes. Straight sets plain text at the origin, turnable with Word rotation.",
  },
  textRead: {
    name: "Read (radial text)",
    text: "Radial text only. Outward starts at the radius and reads away from the centre, Inward reads toward it.",
  },
  textAlign: {
    name: "Alignment",
    text: "Where the text sits against its start angle: Left starts there, Centre is centred on it, Right ends there.",
  },
  textFitArc: {
    name: "Fit to arc",
    text: "Spreads the letters to fill the whole arc or ring. Not for radial or straight text.",
  },
  textWordRotation: {
    name: "Word rotation",
    text: "Turns the whole straight text block about the layer origin, in degrees clockwise. Available when Direction is Straight.",
  },
  textCharacter: {
    name: "Character",
    text: "Leading sets line distance, Kerning uses the font's pair spacing or turns it off, Scale H and V stretch letters, Baseline shifts text, Rotate turns every letter. Buttons add caps, underline and strikethrough.",
  },
  textLoadFontBtn: {
    name: "Load font file",
    text: "Adds a .ttf, .otf, .woff or .woff2 font from your computer. It is saved inside the project file.",
  },
  textInstalledFontsBtn: {
    name: "Installed fonts",
    text: "Lists fonts installed on this computer. Chrome and Edge only. The chosen font is saved with the project.",
  },

  // --- Straight mode ---
  smTileWidth: {
    name: "Tile width",
    text: "Width of one repeat of the pattern. The Straight PNG export is exactly this wide and joins seamlessly at the edges.",
  },
  smPosition: {
    name: "Position",
    text: "Height of the layer on the strip, measured from the centre line. Use it to stack several rows of ornament.",
  },
  smCount: {
    name: "Count",
    text: "How many copies fit in one tile, spaced evenly. A higher Count gives a denser pattern that still joins up.",
  },
  smStartOffset: {
    name: "Start offset",
    text: "Slides the row of copies sideways along the strip, to line rows up or stagger them. The reset button returns it to 0.",
  },
  smLoopDuration: {
    name: "Animation loop",
    text: "Length of the exported animation in seconds. Speeds count tile widths per loop, so it repeats without a jump. A longer loop moves slower.",
  },
  smFps: {
    name: "Frame rate",
    text: "Frames per second of the PNG sequence. Use 24 or 30 for video editors. Total frames = loop length times this.",
  },
  straightPreviewToggle: {
    name: "Straight preview",
    text: "Shows or hides the unrolled strip above the artboard in Circle mode. Not available with Repeat, Blend and off-centre layers. Turn it off for a faster redraw.",
  },
  maskOutlineToggle: {
    name: "Mask outlines",
    text: "Shows a faint outline around each mask layer, since masks are not drawn. Never exported. Selected or hovered masks are outlined stronger.",
  },
  helpHoverToggle: {
    name: "Help on hover",
    text: "Shows a help card when you rest the pointer on a control for a second, in place of the usual tooltips. On a touch screen, press and hold a control.",
  },
  zoomFitDesignBtn: {
    name: "Fit design",
    text: "Frames all the artwork in the view, including parts outside the artboard.",
    shortcut: "F",
  },
  zoomFitArtboardBtn: {
    name: "Fit centre",
    text: "Frames the 4096 units around the ring centre. In Straight mode it frames the whole artboard.",
    shortcut: "0",
  },
  zoom100Btn: {
    name: "100%",
    text: "Zooms the view to 100%.",
    shortcut: "1",
  },

  // --- Project ---
  saveProjectBtn: {
    name: "Save Project",
    text: "Saves the full-size transparent PNG of the design, the same image as Export PNG, with the editable project hidden inside, fonts and images included. Use the file as artwork, or open it later to carry on. The optional name goes into the file name.",
    shortcut: "Ctrl+S",
  },
  openProjectBtn: {
    name: "Open Project",
    text: "Opens a saved project, a PNG from this app or an older .json file, replacing the current design. You can also drop the file onto the page. Save first to keep what is on screen.",
    shortcut: "Ctrl+F",
  },

  // --- Exports ---
  exportPngBtn: {
    name: "Export PNG (Circle)",
    text: "Saves a square PNG of the Circle editor centred on the ring centre, up to 4096 px, with no project inside: a clean copy to share. For larger sizes use the SVG export.",
    shortcut: "Ctrl+E",
  },
  exportSvgBtn: {
    name: "Export SVG (Circle)",
    text: "Saves the Circle design as one SVG vector file, scalable to any size. Use Separate Layers for one named layer per layer.",
  },
  exportStraightPngBtn: {
    name: "Export Straight preview PNG",
    text: "Saves the unrolled Straight preview as a PNG, up to 12812 px wide. Origin offsets, mirroring, straight line layers and radial text are not shown.",
  },
  exportStraightSvgBtn: {
    name: "Export Straight preview SVG",
    text: "Saves the unrolled Straight preview as an SVG. Same limits as the PNG: origin offsets, mirroring, straight line layers and radial text are not shown.",
  },
  caSize: {
    name: "Animation size",
    text: "Width and height in pixels of each square frame of the Circle animation. Larger is sharper with bigger files. It widens if the animated art would otherwise leave the frame.",
  },
  caFps: {
    name: "Animation frame rate",
    text: "Frames per second of the exported sequence; frames = loop length times this. Match your video project, for example 24 or 30.",
  },
  caLoop: {
    name: "Animation loop (s)",
    text: "Loop length in seconds, 1 to 120. A typed length snaps layer speeds to whole turns so the loop is seamless. Export only. Auto restores the automatic length.",
  },
  caLoopAuto: {
    name: "Auto loop",
    text: "Picks the loop length itself. If all speeds make whole turns within 30 seconds, that exact length is used. Otherwise it searches 4 to 30 seconds and adjusts speeds slightly so the loop closes.",
  },
  caExportBtn: {
    name: "Export Animation (Circle)",
    text: "Saves one seamless loop as numbered transparent PNG frames in a ZIP, for Resolve, Premiere or After Effects. Needs a layer with speed other than 0. Large sizes and long loops are slow.",
  },
  layersFormat: {
    name: "Separate Layers format",
    text: "PNG gives a ZIP of full-canvas images, one per layer, plain rings flattened into one and groups as folders. SVG gives one layered file with named layers and groups.",
  },
  layersIncludeHidden: {
    name: "Include hidden layers",
    text: "Also exports layers hidden with the eye in the list. Off leaves them out.",
  },
  layersFlatten: {
    name: "Flatten groups",
    text: "Exports every layer on its own level, with no folders or nested groups.",
  },
  exportLayersBtn: {
    name: "Export Layers",
    text: "Exports every layer as its own file, in stacking order, for animating or recolouring elsewhere. The format and options above decide the result.",
  },
  smExportPngBtn: {
    name: "Export tile PNG",
    text: "Saves one full-resolution tile, exactly the tile width. Shapes crossing the edge wrap, so copies join seamlessly side by side.",
  },
  smExportSvgBtn: {
    name: "Export tile SVG",
    text: "Saves one tile of the pattern as an SVG vector file, to scale or edit in a vector program.",
  },
  smExportPngSeqBtn: {
    name: "Export Straight PNG Sequence",
    text: "Saves the animated strip as numbered PNG frames in a ZIP. Loop length and frame rate above set the frame count. A new export replaces one still running.",
  },
};

// Other ids that use an entry above.
const HELP_ALIASES = {
  blendBtnWrap: "blendBtn",
  repeatBtnWrap: "repeatBtn",
  smGroupLayersBtn: "groupLayersBtn",
  smUngroupLayersBtn: "ungroupLayersBtn",
  smDuplicateLayerBtn: "duplicateLayerBtn",
  smRenameLayerBtn: "renameLayerBtn",
  smMoveUpBtn: "moveUpBtn",
  smMoveDownBtn: "moveDownBtn",
  smRemoveLayerBtn: "removeLayerBtn",
  smClearLayersBtn: "clearLayersBtn",
  smUndoBtn: "undoBtn",
  smRedoBtn: "redoBtn",
  smLayerOpacity: "layerOpacity",
  smGroupScale: "groupScale",
  smScaleStrokes: "scaleStrokes",
  smLayerAnimToggle: "layerAnimToggle",
  repeatScaleStrokes: "scaleStrokes",
  repeatScaleNum: "repeatScale",
  repeatPivotX: "repeatPivot",
  repeatPivotY: "repeatPivot",
  blendPivotX: "repeatPivot",
  blendPivotY: "repeatPivot",
  ringRadius: "radius",
  motifRadius: "radius",
  lineRadius: "radius",
  shapeRadius: "radius",
  motifCount: "count",
  lineCount: "count",
  shapeCount: "count",
  motifStartAngle: "startAngle",
  lineStartAngle: "startAngle",
  shapeStartAngle: "startAngle",
  motifFollowRing: "followRing",
  lineFollowRing: "followRing",
  shapeFollowRing: "followRing",
  motifBend: "bend",
  shapeBend: "bend",
  motifFlip: "flipVertical",
  shapeFlip: "flipVertical",
  smMotifFlip: "flipVertical",
  smShapeFlip: "flipVertical",
  motifFlipHorizontal: "flipHorizontal",
  shapeFlipHorizontal: "flipHorizontal",
  smMotifFlipHorizontal: "flipHorizontal",
  smShapeFlipHorizontal: "flipHorizontal",
  motifAlternateFlip: "alternateFlip",
  shapeAlternateFlip: "alternateFlip",
  smMotifAlternateFlip: "alternateFlip",
  smShapeAlternateFlip: "alternateFlip",
  shapeFlipOffset: "flipOffset",
  smShapeFlipOffset: "flipOffset",
  placeOriginX: "placeOrigin",
  placeOriginY: "placeOrigin",
  placeCentreBtn: "placeOrigin",
  placeGroupRingBtn: "placeGroupBtns",
  placeGroupContentsBtn: "placeGroupBtns",
  placeArcStart: "placeArc",
  placeArcSweep: "placeArc",
  placeGapCount: "placeArc",
  placeGapSize: "placeArc",
  smRoughness: "roughness",
  smMaskInvert: "maskInvert",
  smMaskSize: "maskSize",
  smTextAlign: "textAlign",
  smTextLoadFontBtn: "textLoadFontBtn",
  smTextInstalledFontsBtn: "textInstalledFontsBtn",
  smGuidePosition: "smPosition",
  smMotifPosition: "smPosition",
  smLinePosition: "smPosition",
  smShapePosition: "smPosition",
  smMotifCount: "smCount",
  smLineCount: "smCount",
  smShapeCount: "smCount",
  smMotifStartOffset: "smStartOffset",
  smLineStartOffset: "smStartOffset",
  smShapeStartOffset: "smStartOffset",
};
