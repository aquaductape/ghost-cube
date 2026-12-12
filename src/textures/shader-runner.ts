// Native WebGL2 multi-pass Shadertoy runtime (lazy-loaded on demand — 0 bytes on startup).
// Supports:
// - Single-pass & 5-pass pipelines (`Common` + `Buffer A..D` + `Image`)
// - `RGBA32F` float ping-pong framebuffers (`EXT_color_buffer_float`) with `NEAREST` sampling
// - Exact Shadertoy execution order (`A -> B -> C -> D -> Image`), swapping each buffer right
//   after its pass so earlier buffers read current-frame output and self/later read previous-frame
// - Shadertoy uniforms (`iResolution`, `iTime`, `iTimeDelta`, `iFrameRate`, `iFrame`,
//   `iChannelTime`, `iChannelResolution`, `iMouse`, `iDate`, `iSampleRate`, `iChannel0..3`)
// - Shadertoy `256x3` Keyboard texture (row 0 held, row 1 hit this frame, row 2 toggle)
// - Procedural 256x256 RGBA white-noise texture (`noise` channel)
// - Classic GLSL ES 1.00 (`void main()` + `gl_FragColor`) fallback compatibility

import {
  SHADER_BUFFER_IDS,
  SHADER_FACE_ATLAS_PAD,
  SHADER_RENDER_PASS_IDS,
  parseShaderSticker,
} from './shader-sticker';
import type {
  ParsedShaderSticker,
  ShaderBufferPassId,
  ShaderChannelSource,
  ShaderPassId,
  ShaderRenderPassId,
  ShaderStickerMapping,
} from './shader-sticker';
import { UPRIGHT_CUBE_FACES, resolveCubeFaceBasis } from './sticker-cube-api';
import type { StickerCubeState } from './sticker-cube-api';

export interface ShaderCompileError {
  readonly pass: ShaderPassId;
  readonly message: string;
}

export interface ShaderAtlasSlot {
  readonly shell: number;
  readonly viewColMajor: Float32Array;
  readonly gravityFrameColMajor: Float32Array;
  readonly gravity: Float32Array;
}

export interface ShaderRunnerStatus {
  readonly ok: boolean;
  readonly floatBuffers: boolean;
  readonly width: number;
  readonly height: number;
  readonly frame: number;
  readonly time: number;
  readonly errors: readonly ShaderCompileError[];
  readonly contextLost: boolean;
  readonly usesCubeUniforms: boolean;
  readonly usesCubeFace: boolean;
  readonly faceAtlas: boolean;
  readonly atlasCols: number;
  readonly atlasRows: number;
  readonly atlasTileW: number;
  readonly atlasTileH: number;
  readonly mapping: ShaderStickerMapping;
}

export interface ShaderRunnerOptions {
  readonly canvas?: HTMLCanvasElement;
  readonly onFrame?: () => void;
  readonly onStatus?: (status: ShaderRunnerStatus) => void;
  /** Zero-allocation getter for live or simulated Ghost Cube state uniforms. */
  readonly getCubeState?: () => Readonly<StickerCubeState> | null;
  /** Enable 3x2 6-face GPU atlas when a shader uses `iCubeFace*` uniforms (live 3D cube). */
  readonly enableFaceAtlas?: boolean;
}

const VERT_SRC = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID & 1) << 2, (gl_VertexID & 2) << 1) - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAG_PREAMBLE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec3      iResolution;
uniform float     iTime;
uniform float     iTimeDelta;
uniform float     iFrameRate;
uniform int       iFrame;
uniform float     iChannelTime[4];
uniform vec3      iChannelResolution[4];
uniform vec4      iMouse;
uniform vec4      iDate;
uniform float     iSampleRate;
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform sampler2D iChannel2;
uniform sampler2D iChannel3;
uniform mat3      iCubeView;
uniform mat3      iCubeGravityFrame;
uniform vec3      iCubeGravity;
uniform vec4      iCubeVel;
uniform vec4      iCubeTurn;
uniform vec4      iCubeState;
uniform vec4      iCubeFlags;
uniform float     iCubeStrain;
uniform vec4      iCubeProgress;
uniform vec4      iCubeCamera;
uniform vec3      iCubeSize;
uniform int       iCubeFace;
uniform vec3      iCubeFaceNormal;
uniform vec3      iCubeFaceRight;
uniform vec3      iCubeFaceUp;
uniform vec4      iCubeMapping;
uniform vec2      _ghost_tileOffset;
out vec4 _ghost_fragColor;
`;

const CUBE_HELPERS_GLSL = `vec3 ghostCubePos(vec2 fc) {
  vec2 p = (fc / max(iResolution.xy, vec2(1.0))) * 2.0 - 1.0;
  return iCubeFaceNormal + iCubeFaceRight * p.x + iCubeFaceUp * p.y;
}
vec3 ghostCubeViewPos(vec2 fc) {
  return iCubeView * ghostCubePos(fc);
}
vec3 ghostCubeRayDir(vec2 fc) {
  vec3 pos = ghostCubePos(fc);
  vec3 camCube = transpose(iCubeView) * vec3(0.0, 0.0, 9.667);
  return normalize(pos - camCube);
}
`;

const USES_CUBE_HELPERS_RE = /\bghostCube(?:Pos|ViewPos|RayDir)\s*\(/;

const PREAMBLE_LINE_COUNT = FRAG_PREAMBLE.split('\n').length - 1;

const BUFFER_SHORT_TO_ID: Record<'A' | 'B' | 'C' | 'D', ShaderBufferPassId> = {
  A: 'bufferA',
  B: 'bufferB',
  C: 'bufferC',
  D: 'bufferD',
};

const PASS_LABELS: Record<ShaderPassId, string> = {
  common: 'Common',
  bufferA: 'Buffer A',
  bufferB: 'Buffer B',
  bufferC: 'Buffer C',
  bufferD: 'Buffer D',
  image: 'Image',
};

function countLines(text: string): number {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function buildFragmentSource(
  passId: ShaderRenderPassId,
  common: string,
  passCode: string,
): { source: string; commonStartLine: number; passStartLine: number } {
  const cleanPass = passCode.replace(/^\s*#version\s+\d+(?:\s+\w+)?\s*$/gm, '');
  const cleanCommon = common.replace(/^\s*#version\s+\d+(?:\s+\w+)?\s*$/gm, '');
  const hasMainImage = /\bvoid\s+mainImage\s*\(/.test(cleanPass);

  let header = FRAG_PREAMBLE;
  if (USES_CUBE_HELPERS_RE.test(cleanCommon) || USES_CUBE_HELPERS_RE.test(cleanPass)) {
    header += CUBE_HELPERS_GLSL;
  }
  if (!hasMainImage) {
    header += '#define gl_FragColor _ghost_fragColor\n#define texture2D texture\n';
  }
  const commonStartLine = countLines(header);
  const commonBlock = cleanCommon ? `${cleanCommon}\n` : '';
  const passStartLine = commonStartLine + countLines(commonBlock) - (commonBlock ? 1 : 0);

  let footer = '';
  if (hasMainImage) {
    // Force opaque alpha on the final Image pass (matches Shadertoy's alpha:false canvas),
    // while preserving all 4 float channels (x,y,z,w) on Buffer A..D!
    footer = passId === 'image'
      ? '\nvoid main() {\n  vec4 _c = vec4(0.0);\n  vec2 _fc = clamp(gl_FragCoord.xy - _ghost_tileOffset, vec2(0.5), max(iResolution.xy - vec2(0.5), vec2(0.5)));\n  mainImage(_c, _fc);\n  _ghost_fragColor = vec4(_c.rgb, 1.0);\n}\n'
      : '\nvoid main() {\n  vec4 _c = vec4(0.0);\n  mainImage(_c, gl_FragCoord.xy - _ghost_tileOffset);\n  _ghost_fragColor = _c;\n}\n';
  }

  return {
    source: `${header}${commonBlock}${cleanPass}${footer}`,
    commonStartLine,
    passStartLine,
  };
}

function formatGlslErrors(
  log: string,
  passId: ShaderRenderPassId,
  commonStartLine: number,
  passStartLine: number,
  hasCommon: boolean,
): ShaderCompileError[] {
  const out: ShaderCompileError[] = [];
  for (const rawLine of log.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /^ERROR:\s*\d+:(\d+):\s*(.*)$/.exec(line);
    if (m) {
      const glslLine = Number(m[1]);
      const msg = m[2];
      if (hasCommon && glslLine > commonStartLine && glslLine <= passStartLine) {
        out.push({ pass: 'common', message: `Common L${glslLine - commonStartLine}: ${msg}` });
      } else {
        const localLine = Math.max(1, glslLine - passStartLine);
        out.push({ pass: passId, message: `${PASS_LABELS[passId]} L${localLine}: ${msg}` });
      }
    } else {
      out.push({ pass: passId, message: `${PASS_LABELS[passId]}: ${line}` });
    }
    if (out.length >= 8) break;
  }
  return out;
}

interface CompiledPass {
  readonly id: ShaderRenderPassId;
  readonly program: WebGLProgram;
  readonly channels: readonly [
    ShaderChannelSource,
    ShaderChannelSource,
    ShaderChannelSource,
    ShaderChannelSource,
  ];
  readonly uResolution: WebGLUniformLocation | null;
  readonly uTime: WebGLUniformLocation | null;
  readonly uTimeDelta: WebGLUniformLocation | null;
  readonly uFrameRate: WebGLUniformLocation | null;
  readonly uFrame: WebGLUniformLocation | null;
  readonly uChannelTime: WebGLUniformLocation | null;
  readonly uChannelResolution: WebGLUniformLocation | null;
  readonly uMouse: WebGLUniformLocation | null;
  readonly uDate: WebGLUniformLocation | null;
  readonly uSampleRate: WebGLUniformLocation | null;
  readonly uChannels: readonly (WebGLUniformLocation | null)[];
  readonly uCubeView: WebGLUniformLocation | null;
  readonly uCubeGravityFrame: WebGLUniformLocation | null;
  readonly uCubeGravity: WebGLUniformLocation | null;
  readonly uCubeVel: WebGLUniformLocation | null;
  readonly uCubeTurn: WebGLUniformLocation | null;
  readonly uCubeState: WebGLUniformLocation | null;
  readonly uCubeFlags: WebGLUniformLocation | null;
  readonly uCubeStrain: WebGLUniformLocation | null;
  readonly uCubeProgress: WebGLUniformLocation | null;
  readonly uCubeCamera: WebGLUniformLocation | null;
  readonly uCubeSize: WebGLUniformLocation | null;
  readonly uCubeFace: WebGLUniformLocation | null;
  readonly uCubeFaceNormal: WebGLUniformLocation | null;
  readonly uCubeFaceRight: WebGLUniformLocation | null;
  readonly uCubeFaceUp: WebGLUniformLocation | null;
  readonly uCubeMapping: WebGLUniformLocation | null;
  readonly uTileOffset: WebGLUniformLocation | null;
  readonly usesCubeState: boolean;
  readonly usesCubeFace: boolean;
}

interface PingPongBuffer {
  readonly textures: [WebGLTexture, WebGLTexture];
  readonly fbos: [WebGLFramebuffer, WebGLFramebuffer];
  readIndex: 0 | 1;
}

const IDENTITY_MAT3_COL_MAJOR = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

export class ShaderStickerRunner {
  readonly canvas: HTMLCanvasElement;
  readonly #gl: WebGL2RenderingContext | null;
  readonly #vao: WebGLVertexArrayObject | null;
  readonly #vertShader: WebGLShader | null;
  readonly #hasFloatBuffers: boolean;
  readonly #hasHalfFloatBuffers: boolean;
  readonly #onFrame?: () => void;
  readonly #onStatus?: (status: ShaderRunnerStatus) => void;
  readonly #getCubeState?: () => Readonly<StickerCubeState> | null;
  readonly #enableFaceAtlas: boolean;
  #usesCubeUniforms = false;
  #usesCubeFace = false;
  #mapping: ShaderStickerMapping = 'face';
  #gravity = false;
  #gravityMixed = false;
  #atlasSlots: readonly ShaderAtlasSlot[] | null = null;
  #atlasCols = 3;
  #atlasRows = 2;
  #atlasTileW = 720;
  #atlasTileH = 720;
  #visibleFaceMask = 0b111111;
  #faceAligned = false;
  #faceRot: readonly number[] | null = null;

  #parsed: ParsedShaderSticker | null = null;
  #compiled = new Map<ShaderRenderPassId, CompiledPass>();
  #buffers = new Map<ShaderBufferPassId, PingPongBuffer>();
  #blackTex: WebGLTexture | null = null;
  #noiseTex: WebGLTexture | null = null;
  #keyboardTex: WebGLTexture | null = null;
  #keyboardData = new Uint8Array(256 * 3 * 4);
  #keyboardDirty = true;

  #width = 720;
  #height = 720;
  #frame = 0;
  #time = 0;
  #lastTickMs = 0;
  #running = false;
  #rafId = 0;
  #contextLost = false;
  #disposed = false;
  #errors: ShaderCompileError[] = [];

  // Shadertoy iMouse state (canvas pixels, bottom-left origin)
  #mouseX = 0;
  #mouseY = 0;
  #mouseDownX = 0;
  #mouseDownY = 0;
  #mouseHeld = false;
  #mouseHasClicked = false;
  #mouseClickPulse = false;

  readonly #channelResScratch = new Float32Array(12);
  readonly #channelTimeScratch = new Float32Array(4);
  readonly #onVisibility: () => void;
  readonly #onContextLost: (e: Event) => void;
  readonly #onContextRestored: () => void;

  constructor(options: ShaderRunnerOptions = {}) {
    this.canvas = options.canvas ?? document.createElement('canvas');
    this.canvas.width = this.#width;
    this.canvas.height = this.#height;
    this.#onFrame = options.onFrame;
    this.#onStatus = options.onStatus;
    this.#getCubeState = options.getCubeState;
    this.#enableFaceAtlas = Boolean(options.enableFaceAtlas);

    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'default',
    });
    this.#gl = gl;

    if (gl) {
      this.#hasFloatBuffers = Boolean(gl.getExtension('EXT_color_buffer_float'));
      this.#hasHalfFloatBuffers = Boolean(gl.getExtension('EXT_color_buffer_half_float'));
      this.#vao = gl.createVertexArray();
      this.#vertShader = this.#compileShader(gl.VERTEX_SHADER, VERT_SRC);
      this.#initBuiltInTextures();
    } else {
      this.#hasFloatBuffers = false;
      this.#hasHalfFloatBuffers = false;
      this.#vao = null;
      this.#vertShader = null;
      this.#errors = [{ pass: 'image', message: 'WebGL2 is unavailable in this browser.' }];
    }

    this.#onVisibility = () => {
      if (document.visibilityState === 'visible' && this.#running && !this.#rafId) {
        this.#lastTickMs = performance.now();
        this.#rafId = requestAnimationFrame(this.#tick);
      }
    };
    this.#onContextLost = (e) => {
      e.preventDefault();
      this.#contextLost = true;
      this.#emitStatus();
    };
    this.#onContextRestored = () => {
      this.#contextLost = false;
      if (this.#parsed) this.loadParsed(this.#parsed);
    };

    document.addEventListener('visibilitychange', this.#onVisibility);
    this.canvas.addEventListener('webglcontextlost', this.#onContextLost);
    this.canvas.addEventListener('webglcontextrestored', this.#onContextRestored);
  }

  get status(): ShaderRunnerStatus {
    return {
      ok: Boolean(this.#gl && !this.#contextLost && this.#errors.length === 0 && this.#compiled.has('image')),
      floatBuffers: this.#hasFloatBuffers,
      width: this.#width,
      height: this.#height,
      frame: this.#frame,
      time: this.#time,
      errors: this.#errors,
      contextLost: this.#contextLost,
      usesCubeUniforms: this.#usesCubeUniforms,
      usesCubeFace: this.#usesCubeFace,
      faceAtlas: this.#isFaceAtlasActive(),
      atlasCols: this.#atlasCols,
      atlasRows: this.#atlasRows,
      atlasTileW: this.#atlasTileW,
      atlasTileH: this.#atlasTileH,
      mapping: this.#mapping,
    };
  }

  #isFaceAtlasActive(): boolean {
    return this.#enableFaceAtlas && this.#usesCubeFace && this.#mapping === 'cube';
  }

  get parsed(): ParsedShaderSticker | null {
    return this.#parsed;
  }

  #emitStatus(): void {
    this.#onStatus?.(this.status);
  }

  #compileShader(type: number, source: string): WebGLShader | null {
    const gl = this.#gl;
    if (!gl) return null;
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      return shader; // caller inspects infoLog & deletes
    }
    return shader;
  }

  #initBuiltInTextures(): void {
    const gl = this.#gl;
    if (!gl) return;

    // 1x1 black fallback texture
    const black = gl.createTexture();
    if (black) {
      gl.bindTexture(gl.TEXTURE_2D, black);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.#blackTex = black;
    }

    // 256x256 deterministic RGBA noise texture (`noise` channel)
    const noise = gl.createTexture();
    if (noise) {
      const data = new Uint8Array(256 * 256 * 4);
      let s = 0x12345678;
      for (let i = 0; i < data.length; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        data[i] = s >>> 24;
      }
      gl.bindTexture(gl.TEXTURE_2D, noise);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      this.#noiseTex = noise;
    }

    // 256x3 Shadertoy Keyboard texture (row 0: held, row 1: hit this frame, row 2: toggle)
    const kb = gl.createTexture();
    if (kb) {
      gl.bindTexture(gl.TEXTURE_2D, kb);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.#keyboardData);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.#keyboardTex = kb;
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  #destroyBuffers(): void {
    const gl = this.#gl;
    if (!gl) return;
    for (const buf of this.#buffers.values()) {
      gl.deleteFramebuffer(buf.fbos[0]);
      gl.deleteFramebuffer(buf.fbos[1]);
      gl.deleteTexture(buf.textures[0]);
      gl.deleteTexture(buf.textures[1]);
    }
    this.#buffers.clear();
  }

  #destroyPrograms(): void {
    const gl = this.#gl;
    if (!gl) return;
    for (const pass of this.#compiled.values()) {
      gl.deleteProgram(pass.program);
    }
    this.#compiled.clear();
  }

  #allocateBuffers(): void {
    const gl = this.#gl;
    if (!gl) return;
    this.#destroyBuffers();

    const internalFormat = this.#hasFloatBuffers
      ? gl.RGBA32F
      : (this.#hasHalfFloatBuffers ? gl.RGBA16F : gl.RGBA8);
    const texType = this.#hasFloatBuffers
      ? gl.FLOAT
      : (this.#hasHalfFloatBuffers ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE);

    for (const id of SHADER_BUFFER_IDS) {
      if (!this.#compiled.has(id)) continue;
      const textures: WebGLTexture[] = [];
      const fbos: WebGLFramebuffer[] = [];
      for (let i = 0; i < 2; i++) {
        const tex = gl.createTexture();
        const fbo = gl.createFramebuffer();
        if (!tex || !fbo) continue;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, this.#width, this.#height, 0, gl.RGBA, texType, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        textures.push(tex);
        fbos.push(fbo);
      }
      if (textures.length === 2 && fbos.length === 2) {
        this.#buffers.set(id, {
          textures: [textures[0], textures[1]],
          fbos: [fbos[0], fbos[1]],
          readIndex: 0,
        });
      }
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** Compile and load a raw shader string (single-pass or multi-pass). */
  loadSource(raw: string): ShaderRunnerStatus {
    return this.loadParsed(parseShaderSticker(raw));
  }

  /** Compile and load a parsed shader spec. */
  loadParsed(spec: ParsedShaderSticker): ShaderRunnerStatus {
    this.#parsed = spec;
    this.#width = spec.settings.width;
    this.#height = spec.settings.height;
    this.#mapping = spec.settings.mapping;
    this.#gravity = spec.settings.gravity;
    this.#gravityMixed = spec.settings.gravityMixed;

    const gl = this.#gl;
    if (!gl || !this.#vertShader || this.#contextLost) {
      this.#emitStatus();
      return this.status;
    }

    this.#destroyPrograms();
    const errors: ShaderCompileError[] = [];

    for (const id of SHADER_RENDER_PASS_IDS) {
      const pass = spec.passes[id];
      if (!pass.code.trim()) continue;

      const built = buildFragmentSource(id, spec.common, pass.code);
      const frag = gl.createShader(gl.FRAGMENT_SHADER);
      if (!frag) continue;
      gl.shaderSource(frag, built.source);
      gl.compileShader(frag);
      if (!gl.getShaderParameter(frag, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(frag) ?? 'Fragment shader compile error';
        errors.push(...formatGlslErrors(log, id, built.commonStartLine, built.passStartLine, Boolean(spec.common.trim())));
        gl.deleteShader(frag);
        continue;
      }

      const program = gl.createProgram();
      if (!program) {
        gl.deleteShader(frag);
        continue;
      }
      gl.attachShader(program, this.#vertShader);
      gl.attachShader(program, frag);
      gl.linkProgram(program);
      gl.deleteShader(frag);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(program) ?? 'Program link error';
        errors.push({ pass: id, message: `${PASS_LABELS[id]} link: ${log.trim()}` });
        gl.deleteProgram(program);
        continue;
      }

      const uCubeView = gl.getUniformLocation(program, 'iCubeView');
      const uCubeGravityFrame = gl.getUniformLocation(program, 'iCubeGravityFrame');
      const uCubeGravity = gl.getUniformLocation(program, 'iCubeGravity');
      const uCubeVel = gl.getUniformLocation(program, 'iCubeVel');
      const uCubeTurn = gl.getUniformLocation(program, 'iCubeTurn');
      const uCubeState = gl.getUniformLocation(program, 'iCubeState');
      const uCubeFlags = gl.getUniformLocation(program, 'iCubeFlags');
      const uCubeStrain = gl.getUniformLocation(program, 'iCubeStrain');
      const uCubeProgress = gl.getUniformLocation(program, 'iCubeProgress');
      const uCubeCamera = gl.getUniformLocation(program, 'iCubeCamera');
      const uCubeSize = gl.getUniformLocation(program, 'iCubeSize');
      const uCubeFace = gl.getUniformLocation(program, 'iCubeFace');
      const uCubeFaceNormal = gl.getUniformLocation(program, 'iCubeFaceNormal');
      const uCubeFaceRight = gl.getUniformLocation(program, 'iCubeFaceRight');
      const uCubeFaceUp = gl.getUniformLocation(program, 'iCubeFaceUp');
      const uCubeMapping = gl.getUniformLocation(program, 'iCubeMapping');
      const uTileOffset = gl.getUniformLocation(program, '_ghost_tileOffset');
      const usesCubeFace = Boolean(uCubeFace || uCubeFaceNormal || uCubeFaceRight || uCubeFaceUp);
      const usesCubeState = Boolean(
        uCubeView || uCubeGravityFrame || uCubeGravity || uCubeVel || uCubeTurn || uCubeState
        || uCubeFlags || uCubeStrain || uCubeProgress || uCubeCamera || uCubeSize
        || uCubeMapping,
      );

      this.#compiled.set(id, {
        id,
        program,
        channels: pass.channels,
        uResolution: gl.getUniformLocation(program, 'iResolution'),
        uTime: gl.getUniformLocation(program, 'iTime'),
        uTimeDelta: gl.getUniformLocation(program, 'iTimeDelta'),
        uFrameRate: gl.getUniformLocation(program, 'iFrameRate'),
        uFrame: gl.getUniformLocation(program, 'iFrame'),
        uChannelTime: gl.getUniformLocation(program, 'iChannelTime'),
        uChannelResolution: gl.getUniformLocation(program, 'iChannelResolution'),
        uMouse: gl.getUniformLocation(program, 'iMouse'),
        uDate: gl.getUniformLocation(program, 'iDate'),
        uSampleRate: gl.getUniformLocation(program, 'iSampleRate'),
        uChannels: [
          gl.getUniformLocation(program, 'iChannel0'),
          gl.getUniformLocation(program, 'iChannel1'),
          gl.getUniformLocation(program, 'iChannel2'),
          gl.getUniformLocation(program, 'iChannel3'),
        ],
        uCubeView,
        uCubeGravityFrame,
        uCubeGravity,
        uCubeVel,
        uCubeTurn,
        uCubeState,
        uCubeFlags,
        uCubeStrain,
        uCubeProgress,
        uCubeCamera,
        uCubeSize,
        uCubeFace,
        uCubeFaceNormal,
        uCubeFaceRight,
        uCubeFaceUp,
        uCubeMapping,
        uTileOffset,
        usesCubeState,
        usesCubeFace,
      });
    }

    let anyCubeUniforms = false;
    let anyCubeFace = false;
    for (const p of this.#compiled.values()) {
      if (p.usesCubeState) anyCubeUniforms = true;
      if (p.usesCubeFace) anyCubeFace = true;
    }
    this.#usesCubeUniforms = anyCubeUniforms;
    this.#usesCubeFace = anyCubeFace;
    this.#syncCanvasDimensions();

    if (!spec.passes.image.code.trim()) {
      errors.push({ pass: 'image', message: 'Image pass is empty.' });
    }

    this.#errors = errors;
    this.#frame = 0;
    this.#time = 0;
    this.#lastTickMs = performance.now();
    this.#resetInputs();

    if (errors.length === 0 && this.#compiled.has('image')) {
      this.#allocateBuffers();
      this.renderFrame(1 / 60);
    } else {
      this.#destroyBuffers();
    }

    this.#emitStatus();
    return this.status;
  }

  #syncCanvasDimensions(): void {
    const faceAtlas = this.#isFaceAtlasActive();
    if (!faceAtlas) {
      this.#atlasCols = 1;
      this.#atlasRows = 1;
      this.#atlasTileW = this.#width;
      this.#atlasTileH = this.#height;
      if (this.canvas.width !== this.#width) this.canvas.width = this.#width;
      if (this.canvas.height !== this.#height) this.canvas.height = this.#height;
      return;
    }
    const n = this.#atlasSlots?.length ?? 0;
    let cols = 3;
    let rows = 2;
    let maxTile = Math.max(this.#width, this.#height);
    if (n > 6) {
      if (n <= 12) { cols = 4; rows = 3; maxTile = 340; }
      else if (n <= 24) { cols = 6; rows = 4; maxTile = 280; }
      else if (n <= 48) { cols = 8; rows = 6; maxTile = 224; }
      else {
        cols = Math.ceil(Math.sqrt(n));
        rows = Math.ceil(n / cols);
        maxTile = Math.max(64, Math.floor(2048 / Math.max(cols, rows)));
      }
    }
    const scale = Math.min(1, maxTile / Math.max(1, Math.max(this.#width, this.#height)));
    const tileW = Math.max(32, Math.round(this.#width * scale));
    const tileH = Math.max(32, Math.round(this.#height * scale));
    this.#atlasCols = cols;
    this.#atlasRows = rows;
    this.#atlasTileW = tileW;
    this.#atlasTileH = tileH;
    const cw = cols * tileW;
    const ch = rows * tileH;
    if (this.canvas.width !== cw) this.canvas.width = cw;
    if (this.canvas.height !== ch) this.canvas.height = ch;
  }

  /** Switch between `per face` and `whole cube` mapping without recompiling GLSL. */
  setMapping(mapping: ShaderStickerMapping): void {
    if (mapping === this.#mapping) return;
    this.#mapping = mapping;
    if (mapping !== 'cube') this.#atlasSlots = null;
    this.#syncCanvasDimensions();
    if (this.#compiled.has('image') && this.#errors.length === 0) {
      this.renderFrame(1 / 60);
    }
    this.#emitStatus();
  }

  /** Toggle world-gravity orientation and mixed-piece adjustment without recompiling GLSL. */
  setGravity(enabled: boolean, mixed: boolean): void {
    if (enabled === this.#gravity && mixed === this.#gravityMixed) return;
    this.#gravity = enabled;
    this.#gravityMixed = mixed;
    if (!enabled || !mixed) {
      this.#atlasSlots = null;
      this.#syncCanvasDimensions();
    }
    if (this.#compiled.has('image') && this.#errors.length === 0) {
      this.renderFrame(0);
    }
    this.#emitStatus();
  }

  /** Supply deduplicated per-piece `(shell, U_p, G_p)` atlas slots for mixed-piece gravity adjustment. */
  setAtlasSlots(slots: readonly ShaderAtlasSlot[] | null): void {
    this.#atlasSlots = slots && slots.length > 0 ? slots : null;
    this.#syncCanvasDimensions();
  }

  /** Update which cube shell faces (`0..5` bitmask) and alignment/rotations are active for 3D atlas mode. */
  setFaceConfig(visibleMask: number, aligned = false, faceRot: readonly number[] | null = null): void {
    this.#visibleFaceMask = visibleMask & 0b111111;
    this.#faceAligned = aligned;
    this.#faceRot = faceRot;
  }

  /** Update canvas resolution (re-allocates buffers and resets frame to 0). */
  setResolution(width: number, height: number): void {
    if (width === this.#width && height === this.#height) return;
    this.#width = width;
    this.#height = height;
    this.#syncCanvasDimensions();
    if (this.#compiled.has('image') && this.#errors.length === 0) {
      this.#allocateBuffers();
      this.#frame = 0;
      this.#time = 0;
      this.renderFrame(1 / 60);
    }
    this.#emitStatus();
  }

  /** Reset playback time, frame counter, inputs, and ping-pong buffers. */
  reset(): void {
    this.#frame = 0;
    this.#time = 0;
    this.#lastTickMs = performance.now();
    this.#resetInputs();
    if (this.#gl && this.#compiled.has('image') && this.#errors.length === 0) {
      this.#allocateBuffers();
      this.renderFrame(1 / 60);
    }
    this.#emitStatus();
  }

  #resetInputs(): void {
    this.#mouseX = 0;
    this.#mouseY = 0;
    this.#mouseDownX = 0;
    this.#mouseDownY = 0;
    this.#mouseHeld = false;
    this.#mouseHasClicked = false;
    this.#mouseClickPulse = false;
    this.#keyboardData.fill(0);
    this.#keyboardDirty = true;
  }

  // ---- Interactive inputs (Shadertoy conventions: bottom-left origin) ----

  setPointerDown(x: number, y: number): void {
    const cx = Math.max(0.5, Math.min(this.#width - 0.5, x));
    const cy = Math.max(0.5, Math.min(this.#height - 0.5, y));
    this.#mouseX = cx;
    this.#mouseY = cy;
    this.#mouseDownX = cx;
    this.#mouseDownY = cy;
    this.#mouseHeld = true;
    this.#mouseHasClicked = true;
    this.#mouseClickPulse = true;
  }

  setPointerMove(x: number, y: number): void {
    if (!this.#mouseHeld) return;
    this.#mouseX = Math.max(0.5, Math.min(this.#width - 0.5, x));
    this.#mouseY = Math.max(0.5, Math.min(this.#height - 0.5, y));
  }

  setPointerUp(x?: number, y?: number): void {
    if (x !== undefined && y !== undefined) {
      this.#mouseX = Math.max(0.5, Math.min(this.#width - 0.5, x));
      this.#mouseY = Math.max(0.5, Math.min(this.#height - 0.5, y));
    }
    this.#mouseHeld = false;
  }

  onKeyDown(keyCode: number, repeat = false): void {
    const code = keyCode & 255;
    if (code < 0 || code > 255) return;
    const heldOff = code * 4;
    const wasHeld = this.#keyboardData[heldOff] > 127;
    this.#setKbTexel(code, 0, 255);
    if (!repeat && !wasHeld) {
      this.#setKbTexel(code, 1, 255);
      const togOff = (2 * 256 + code) * 4;
      this.#setKbTexel(code, 2, this.#keyboardData[togOff] > 127 ? 0 : 255);
    }
    this.#keyboardDirty = true;
  }

  onKeyUp(keyCode: number): void {
    const code = keyCode & 255;
    if (code < 0 || code > 255) return;
    this.#setKbTexel(code, 0, 0);
    this.#keyboardDirty = true;
  }

  releaseAllKeys(): void {
    let changed = false;
    for (let code = 0; code < 256; code++) {
      if (this.#keyboardData[code * 4] !== 0) {
        this.#setKbTexel(code, 0, 0);
        changed = true;
      }
    }
    if (this.#mouseHeld) this.#mouseHeld = false;
    if (changed) this.#keyboardDirty = true;
  }

  #setKbTexel(code: number, row: 0 | 1 | 2, val: 0 | 255): void {
    const idx = (row * 256 + code) * 4;
    this.#keyboardData[idx] = val;
    this.#keyboardData[idx + 1] = val;
    this.#keyboardData[idx + 2] = val;
    this.#keyboardData[idx + 3] = 255;
  }

  #clearKbHits(): void {
    let changed = false;
    const base = 256 * 4;
    for (let code = 0; code < 256; code++) {
      const idx = base + code * 4;
      if (this.#keyboardData[idx] !== 0) {
        this.#keyboardData[idx] = 0;
        this.#keyboardData[idx + 1] = 0;
        this.#keyboardData[idx + 2] = 0;
        changed = true;
      }
    }
    if (changed) this.#keyboardDirty = true;
  }

  #uploadKeyboard(): void {
    const gl = this.#gl;
    if (!gl || !this.#keyboardTex || !this.#keyboardDirty) return;
    gl.bindTexture(gl.TEXTURE_2D, this.#keyboardTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 3, gl.RGBA, gl.UNSIGNED_BYTE, this.#keyboardData);
    this.#keyboardDirty = false;
  }

  #resolveChannel(source: ShaderChannelSource): { tex: WebGLTexture | null; w: number; h: number } {
    if (source === 'keyboard') return { tex: this.#keyboardTex, w: 256, h: 3 };
    if (source === 'noise') return { tex: this.#noiseTex, w: 256, h: 256 };
    if (source === 'A' || source === 'B' || source === 'C' || source === 'D') {
      const buf = this.#buffers.get(BUFFER_SHORT_TO_ID[source]);
      if (buf) return { tex: buf.textures[buf.readIndex], w: this.#width, h: this.#height };
    }
    return { tex: this.#blackTex, w: 1, h: 1 };
  }

  /** Execute one full multi-pass frame (`Buffer A -> B -> C -> D -> Image`). */
  renderFrame(dtSeconds: number, notify = true): boolean {
    const gl = this.#gl;
    if (!gl || this.#disposed || this.#contextLost || this.#errors.length > 0 || !this.#compiled.has('image')) {
      return false;
    }

    const dt = Math.max(0.001, Math.min(0.1, dtSeconds));
    const fps = 1 / dt;
    const now = new Date();
    const secs = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds() + now.getMilliseconds() / 1000;

    const mz = this.#mouseHeld
      ? this.#mouseDownX
      : (this.#mouseHasClicked ? -this.#mouseDownX : 0);
    const mw = this.#mouseClickPulse
      ? this.#mouseDownY
      : (this.#mouseHasClicked ? -this.#mouseDownY : 0);

    const cubeState = this.#usesCubeUniforms ? (this.#getCubeState?.() ?? null) : null;

    this.#uploadKeyboard();

    gl.bindVertexArray(this.#vao);
    gl.viewport(0, 0, this.#width, this.#height);

    for (const id of SHADER_RENDER_PASS_IDS) {
      const pass = this.#compiled.get(id);
      if (!pass) continue;

      const buf = id !== 'image' ? this.#buffers.get(id) : null;
      const writeIndex: 0 | 1 = buf ? (buf.readIndex === 0 ? 1 : 0) : 0;
      gl.bindFramebuffer(gl.FRAMEBUFFER, buf ? buf.fbos[writeIndex] : null);

      const useAtlas = id === 'image' && this.#isFaceAtlasActive();
      const dynamicSlots = useAtlas && this.#gravity && this.#gravityMixed && this.#atlasSlots && this.#atlasSlots.length > 0
        ? this.#atlasSlots
        : null;
      const tileW = useAtlas ? this.#atlasTileW : this.#width;
      const tileH = useAtlas ? this.#atlasTileH : this.#height;
      const atlasPad = useAtlas
        ? Math.min(SHADER_FACE_ATLAS_PAD, Math.floor(Math.min(tileW, tileH) * 0.1))
        : 0;
      const passW = tileW - atlasPad * 2;
      const passH = tileH - atlasPad * 2;

      gl.useProgram(pass.program);

      if (pass.uResolution) gl.uniform3f(pass.uResolution, passW, passH, 1);
      if (pass.uTime) gl.uniform1f(pass.uTime, this.#time);
      if (pass.uTimeDelta) gl.uniform1f(pass.uTimeDelta, dt);
      if (pass.uFrameRate) gl.uniform1f(pass.uFrameRate, fps);
      if (pass.uFrame) gl.uniform1i(pass.uFrame, this.#frame);
      if (pass.uMouse) gl.uniform4f(pass.uMouse, this.#mouseX, this.#mouseY, mz, mw);
      if (pass.uDate) gl.uniform4f(pass.uDate, now.getFullYear(), now.getMonth(), now.getDate(), secs);
      if (pass.uSampleRate) gl.uniform1f(pass.uSampleRate, 44100);

      if (pass.usesCubeState && cubeState) {
        if (pass.uCubeView) gl.uniformMatrix3fv(pass.uCubeView, false, cubeState.viewColMajor);
        if (pass.uCubeGravityFrame) {
          gl.uniformMatrix3fv(
            pass.uCubeGravityFrame,
            false,
            this.#gravity ? cubeState.gravityFrameColMajor : IDENTITY_MAT3_COL_MAJOR,
          );
        }
        if (pass.uCubeGravity) {
          if (this.#gravity) {
            gl.uniform3f(pass.uCubeGravity, cubeState.gravity[0], cubeState.gravity[1], cubeState.gravity[2]);
          } else {
            gl.uniform3f(pass.uCubeGravity, 0, -1, 0);
          }
        }
        if (pass.uCubeVel) {
          gl.uniform4f(
            pass.uCubeVel,
            cubeState.angularVelocity[0],
            cubeState.angularVelocity[1],
            cubeState.angularVelocity[2],
            cubeState.speed,
          );
        }
        if (pass.uCubeTurn) {
          gl.uniform4f(
            pass.uCubeTurn,
            cubeState.turnAxis,
            cubeState.turnAngle,
            cubeState.turnSpeed,
            cubeState.turning ? 1 : 0,
          );
        }
        if (pass.uCubeState) {
          gl.uniform4f(
            pass.uCubeState,
            cubeState.solved ? 1 : 0,
            cubeState.aligned ? 1 : 0,
            cubeState.broken ? 1 : 0,
            cubeState.repairing ? 1 : 0,
          );
        }
        if (pass.uCubeFlags) {
          gl.uniform4f(
            pass.uCubeFlags,
            cubeState.straining ? 1 : 0,
            cubeState.celebrating ? 1 : 0,
            cubeState.resetting ? 1 : 0,
            cubeState.opening ? 1 : 0,
          );
        }
        if (pass.uCubeStrain) gl.uniform1f(pass.uCubeStrain, cubeState.strain);
        if (pass.uCubeProgress) {
          gl.uniform4f(
            pass.uCubeProgress,
            cubeState.solvedRatio,
            cubeState.moveCount,
            cubeState.shuffled ? 1 : 0,
            cubeState.scheme === 'dark' ? 1 : 0,
          );
        }
        if (pass.uCubeCamera) {
          gl.uniform4f(
            pass.uCubeCamera,
            cubeState.zoom,
            cubeState.explode,
            cubeState.focused ? 1 : 0,
            this.#width / Math.max(1, this.#height),
          );
        }
        if (pass.uCubeSize) gl.uniform3f(pass.uCubeSize, cubeState.size[0], cubeState.size[1], cubeState.size[2]);
      }

      for (let ch = 0; ch < 4; ch++) {
        const resolved = this.#resolveChannel(pass.channels[ch]);
        this.#channelResScratch[ch * 3] = resolved.w;
        this.#channelResScratch[ch * 3 + 1] = resolved.h;
        this.#channelResScratch[ch * 3 + 2] = 1;
        this.#channelTimeScratch[ch] = this.#time;
        gl.activeTexture(gl.TEXTURE0 + ch);
        gl.bindTexture(gl.TEXTURE_2D, resolved.tex);
        if (pass.uChannels[ch]) gl.uniform1i(pass.uChannels[ch], ch);
      }
      if (pass.uChannelResolution) gl.uniform3fv(pass.uChannelResolution, this.#channelResScratch);
      if (pass.uChannelTime) gl.uniform1fv(pass.uChannelTime, this.#channelTimeScratch);

      const mapWhole = this.#mapping === 'cube' ? 1 : 0;
      const onLiveCube = this.#enableFaceAtlas ? 1 : 0;
      if (useAtlas) {
        gl.enable(gl.SCISSOR_TEST);
        if (dynamicSlots) {
          const cols = this.#atlasCols;
          const rows = this.#atlasRows;
          for (let i = 0; i < dynamicSlots.length; i++) {
            const slot = dynamicSlots[i];
            const col = i % cols;
            const row = Math.floor(i / cols);
            const vx = col * tileW;
            const vy = (rows - 1 - row) * tileH;
            gl.viewport(vx, vy, tileW, tileH);
            gl.scissor(vx, vy, tileW, tileH);
            if (pass.uTileOffset) gl.uniform2f(pass.uTileOffset, vx + atlasPad, vy + atlasPad);
            if (pass.uCubeView) gl.uniformMatrix3fv(pass.uCubeView, false, slot.viewColMajor);
            if (pass.uCubeGravityFrame) gl.uniformMatrix3fv(pass.uCubeGravityFrame, false, slot.gravityFrameColMajor);
            if (pass.uCubeGravity) gl.uniform3f(pass.uCubeGravity, slot.gravity[0], slot.gravity[1], slot.gravity[2]);
            const basis = resolveCubeFaceBasis(slot.shell, this.#faceAligned, this.#faceRot?.[slot.shell] ?? 0);
            if (pass.uCubeFace) gl.uniform1i(pass.uCubeFace, slot.shell);
            if (pass.uCubeFaceNormal) gl.uniform3f(pass.uCubeFaceNormal, basis.normal[0], basis.normal[1], basis.normal[2]);
            if (pass.uCubeFaceRight) gl.uniform3f(pass.uCubeFaceRight, basis.right[0], basis.right[1], basis.right[2]);
            if (pass.uCubeFaceUp) gl.uniform3f(pass.uCubeFaceUp, basis.up[0], basis.up[1], basis.up[2]);
            if (pass.uCubeMapping) gl.uniform4f(pass.uCubeMapping, mapWhole, 1, slot.shell, onLiveCube);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
          }
        } else {
          const mask = this.#visibleFaceMask || 0b111111;
          for (let s = 0; s < 6; s++) {
            if ((mask & (1 << s)) === 0) continue;
            const col = s % 3;
            const row = s >= 3 ? 1 : 0;
            const vx = col * tileW;
            const vy = (1 - row) * tileH;
            gl.viewport(vx, vy, tileW, tileH);
            gl.scissor(vx, vy, tileW, tileH);
            if (pass.uTileOffset) gl.uniform2f(pass.uTileOffset, vx + atlasPad, vy + atlasPad);
            const basis = resolveCubeFaceBasis(s, this.#faceAligned, this.#faceRot?.[s] ?? 0);
            if (pass.uCubeFace) gl.uniform1i(pass.uCubeFace, s);
            if (pass.uCubeFaceNormal) gl.uniform3f(pass.uCubeFaceNormal, basis.normal[0], basis.normal[1], basis.normal[2]);
            if (pass.uCubeFaceRight) gl.uniform3f(pass.uCubeFaceRight, basis.right[0], basis.right[1], basis.right[2]);
            if (pass.uCubeFaceUp) gl.uniform3f(pass.uCubeFaceUp, basis.up[0], basis.up[1], basis.up[2]);
            if (pass.uCubeMapping) gl.uniform4f(pass.uCubeMapping, mapWhole, 1, s, onLiveCube);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
          }
        }
        gl.disable(gl.SCISSOR_TEST);
        gl.viewport(0, 0, this.#width, this.#height);
      } else {
        gl.viewport(0, 0, this.#width, this.#height);
        if (pass.uTileOffset) gl.uniform2f(pass.uTileOffset, 0, 0);
        if (pass.usesCubeFace) {
          const front = UPRIGHT_CUBE_FACES[2];
          if (pass.uCubeFace) gl.uniform1i(pass.uCubeFace, 2);
          if (pass.uCubeFaceNormal) gl.uniform3f(pass.uCubeFaceNormal, front.normal[0], front.normal[1], front.normal[2]);
          if (pass.uCubeFaceRight) gl.uniform3f(pass.uCubeFaceRight, front.right[0], front.right[1], front.right[2]);
          if (pass.uCubeFaceUp) gl.uniform3f(pass.uCubeFaceUp, front.up[0], front.up[1], front.up[2]);
        }
        if (pass.uCubeMapping) gl.uniform4f(pass.uCubeMapping, mapWhole, 0, 2, onLiveCube);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      }

      // Swap immediately after this pass so subsequent passes read this frame's output.
      if (buf) buf.readIndex = writeIndex;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);

    if (dt > 0 || notify) {
      this.#frame++;
      this.#time += dt;
      this.#mouseClickPulse = false;
      this.#clearKbHits();
    }

    if (notify) this.#onFrame?.();
    return true;
  }

  readonly #tick = (nowMs: number): void => {
    this.#rafId = 0;
    if (!this.#running || this.#disposed) return;
    if (document.visibilityState === 'hidden') return;
    const dt = this.#lastTickMs > 0 ? (nowMs - this.#lastTickMs) / 1000 : 1 / 60;
    this.#lastTickMs = nowMs;
    this.renderFrame(dt);
    if (this.#running && !this.#disposed) {
      this.#rafId = requestAnimationFrame(this.#tick);
    }
  };

  start(): void {
    if (this.#running || this.#disposed) return;
    this.#running = true;
    this.#lastTickMs = performance.now();
    if (document.visibilityState !== 'hidden') {
      this.#rafId = requestAnimationFrame(this.#tick);
    }
  }

  stop(): void {
    this.#running = false;
    if (this.#rafId) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = 0;
    }
  }

  get isRunning(): boolean {
    return this.#running;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stop();
    document.removeEventListener('visibilitychange', this.#onVisibility);
    this.canvas.removeEventListener('webglcontextlost', this.#onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.#onContextRestored);

    const gl = this.#gl;
    if (gl) {
      this.#destroyPrograms();
      this.#destroyBuffers();
      if (this.#blackTex) gl.deleteTexture(this.#blackTex);
      if (this.#noiseTex) gl.deleteTexture(this.#noiseTex);
      if (this.#keyboardTex) gl.deleteTexture(this.#keyboardTex);
      if (this.#vertShader) gl.deleteShader(this.#vertShader);
      if (this.#vao) gl.deleteVertexArray(this.#vao);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  }
}

export function isWebGl2Supported(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

export const SHADER_PREAMBLE_LINES = PREAMBLE_LINE_COUNT;
