/**
 * postfx.js — Custom post-processing passes for the render pipeline (Worker A).
 *
 * Factory functions consumed by renderer.js. They are allocation-free in the
 * hot path: the renderer pushes fresh values into the uniforms each frame /
 * on quality change instead of rebuilding.
 *
 * Pipeline context (see renderer.js):
 *   - makeGodRaysPass runs in LINEAR HDR, BEFORE tone mapping (so the bright
 *     sky/sun drive the shafts), and is gated to HIGH/ULTRA.
 *   - makeColorGradePass runs LAST, in display/sRGB space on the tone-mapped
 *     LDR image — the correct space for filmic contrast / saturation /
 *     split-tone / vignette / grain, and it keeps grain + dither crisp (after
 *     AA). It also folds in cheap heat-shimmer, optional sharpen, optional
 *     chromatic aberration and ordered dithering so we pay for only one extra
 *     full-screen pass.
 *
 * Shaders use the GLSL-ES-1 style three.js expects for a `ShaderMaterial`
 * (varying / texture2D / gl_FragColor); three rewrites them for GLSL3 on WebGL2.
 */

import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';
import { Vector2, Vector3, ShaderMaterial, WebGLRenderTarget, HalfFloatType, NearestFilter } from 'three';

/**
 * Cinematic dusty-golden-hour color grade (+ dither / sharpen / chroma / heat).
 *
 * Extra methods used by renderer.js:
 *   .updateParams(params)       push colorGrade + postFx values -> uniforms
 *   .setTime(seconds)           animate grain + heat shimmer
 *   .setResolution(w, h)        device-pixel resolution (grain / sharpen)
 *   .setAspect(a)               w/h for round heat falloff
 *   .setHeat(sources, count)    up to 3 heat sources [vec3(uvx,uvy,strength)]
 */
// Per-map grade MOODS (additive). 'kurukshetra' reproduces the EXACT current
// dusk look (these tone values equal the pass creation defaults; contrast/
// saturation multipliers are 1.0 and vignette is left to the per-tier preset).
// 'mumbai-day' neutralises the warm/teal split-tone for clean bright daylight.
const GRADE_MOODS = {
  'kurukshetra': {
    split: 0.13,
    shadowTint: [0.29, 0.52, 0.63],
    highlightTint: [0.66, 0.51, 0.31],
    warmth: 0.055,
    contrastMul: 1.0,
    saturationMul: 1.0,
    vignette: null, // keep the per-tier vignette
  },
  'mumbai-day': {
    split: 0.04,                       // near-neutral split (kills teal/saffron)
    shadowTint: [0.47, 0.49, 0.55],    // very faint cool shadows (sky fill)
    highlightTint: [0.52, 0.52, 0.50], // clean neutral highlights
    warmth: -0.012,                    // tiny cool white balance (no saffron push)
    contrastMul: 0.96,                 // gentle daylight contrast
    saturationMul: 1.02,               // natural, slightly lively
    vignette: 0.16,                    // subtle vignette
  },
  // SVNIT campus daytime: neutral-to-slightly-cool WB with a faint GREEN lean so
  // foliage/lawns read lush; a hair more saturation than Mumbai for living greens.
  'svnit-day': {
    split: 0.05,                       // gentle split
    shadowTint: [0.45, 0.53, 0.52],    // cool-green shadows (sky + canopy fill)
    highlightTint: [0.51, 0.52, 0.49], // faint warm-green sunlight on highlights
    warmth: -0.008,                    // neutral-cool white balance
    contrastMul: 0.97,                 // gentle daylight contrast
    saturationMul: 1.05,               // greener, livelier campus
    vignette: 0.15,                    // subtle vignette
  },
};

export function makeColorGradePass(params) {
  const cg = (params && params.colorGrade) || {};
  const pf = (params && params.postFx) || {};
  const lf = (params && params.lensFlare) || {};
  const heat = (params && typeof params.heatShimmer === 'number') ? params.heatShimmer : 0;

  const defines = {};
  if ((pf.sharpen || 0) > 0) defines.CG_SHARPEN = '';
  if ((pf.chroma || 0) > 0) defines.CG_CHROMA = '';
  if (heat > 0) defines.CG_HEAT = '';
  if (lf.enabled) defines.CG_FLARE = '';                 // procedural sun flare (cheap)
  if (lf.enabled && lf.ghosts) defines.CG_FLARE_HQ = ''; // ghosts + occlusion (HIGH/ULTRA)
  // HIGH/ULTRA: higher-quality grade path (crisper filmic shoulder + cleaner
  // highlight rolloff). Compile-time gated -> MEDIUM/LOW pay nothing and are unchanged.
  const hq = !!(params && (params.tier === 'high' || params.tier === 'ultra'));
  if (hq) defines.CG_HQ = '';
  // ULTRA-only anamorphic veiling streak. Compiled out below ULTRA (and never on
  // MEDIUM/LOW -> they gain ZERO cost). It's a faint horizontal lens smear of the
  // brightest highlights with a near-neutral tint, so every per-mood cast is kept.
  const ultra = !!(params && params.tier === 'ultra');
  if (ultra) defines.CG_STREAK = '';

  // The dusty shadow-LIFT term is only non-zero on HIGH/ULTRA (colorGrade.lift).
  // On MEDIUM/LOW lift === 0, so the term multiplies to EXACTLY zero (c += 0.0).
  // Compile it out there to drop a per-pixel luma + smoothstep from the grade with
  // byte-identical output. The define is re-evaluated on every composer rebuild
  // (tier changes always rebuild), and lift is constant within a tier, so it is
  // always correct; MEDIUM/LOW gain ZERO cost and are unchanged.
  if ((cg.lift || 0) > 0) defines.CG_LIFT = '';

  // HIGH/ULTRA colour-science enrichment (under CG_HQ -> MEDIUM/LOW compile it out
  // and gain ZERO cost). These are deliberately HUE-PRESERVING so the per-mood
  // colour CASTS are untouched: `uVibrance` scales chroma uniformly (more pop in
  // muted mids, protected skies), `uShadowDesat` only pulls the deepest shadows
  // toward their own luma (greyscale, never toward a hue). ULTRA gets a touch more.
  const vibrance = hq ? (params.tier === 'ultra' ? 0.16 : 0.12) : 0.0;
  const shadowDesat = hq ? (params.tier === 'ultra' ? 0.12 : 0.10) : 0.0;
  // HIGH/ULTRA local-contrast (clarity) + self-coloured highlight bleed (halation).
  // Both are hue-preserving (clarity scales luminance only; halation re-uses the
  // bright neighbour's OWN colour) so no per-mood colour cast shifts. Compiled out
  // under CG_HQ on MEDIUM/LOW -> they cost nothing and are byte-identical there.
  const clarity = hq ? (params.tier === 'ultra' ? 0.20 : 0.14) : 0.0;
  const halation = hq ? (params.tier === 'ultra' ? 0.032 : 0.022) : 0.0;
  // ULTRA anamorphic streak strength (0 = off everywhere else). Subtle by design.
  const streak = ultra ? 0.6 : 0.0;

  // MEDIUM has no real sun shadows, so give it a touch more contrast + a slightly
  // stronger vignette to restore depth/grounding — FREE (same pass, just stronger
  // grade constants; no extra per-fragment work). HIGH/ULTRA/LOW are unaffected.
  const mcC = (params && params.tier === 'medium') ? 0.04 : 0.0;
  const mcV = (params && params.tier === 'medium') ? 0.06 : 0.0;

  const shader = {
    name: 'KurukshetraColorGrade',
    defines,
    uniforms: {
      tDiffuse:       { value: null },
      uContrast:      { value: (cg.contrast ?? 1.06) + mcC },
      uSaturation:    { value: cg.saturation ?? 1.0 },
      uLift:          { value: cg.lift ?? 0.0 },
      uVignette:      { value: (cg.vignette ?? 0.3) + mcV },
      uGrain:         { value: cg.grain ?? 0.0 },
      uTime:          { value: 0 },
      uResolution:    { value: new Vector2(1, 1) },
      uAspect:        { value: 1 },
      // Phase 9 look balance: a touch more split-tone + warmer highlights for a
      // richer, cohesive golden-hour read (subtle; applies to all tiers).
      uSplit:         { value: 0.13 },
      uShadowTint:    { value: new Vector3(0.29, 0.52, 0.63) },
      uHighlightTint: { value: new Vector3(0.66, 0.51, 0.31) },
      uWarmth:        { value: 0.055 },
      uSharpen:       { value: pf.sharpen ?? 0.0 },
      uChroma:        { value: pf.chroma ?? 0.0 },
      uDither:        { value: pf.dither === false ? 0.0 : 1.0 },
      uHeatCount:     { value: 0 },
      uHeat:          { value: [new Vector3(), new Vector3(), new Vector3()] },
      uSunScreen:     { value: new Vector2(0.5, 1.2) }, // offscreen until renderer sets it
      uSunVisible:    { value: 0.0 },
      uFlare:         { value: lf.strength ?? 0.0 },
      uVibrance:      { value: vibrance },    // HIGH/ULTRA only (CG_HQ); 0 otherwise
      uShadowDesat:   { value: shadowDesat }, // HIGH/ULTRA only (CG_HQ); 0 otherwise
      uClarity:       { value: clarity },     // HIGH/ULTRA only (CG_HQ); 0 otherwise
      uHalation:      { value: halation },    // HIGH/ULTRA only (CG_HQ); 0 otherwise
      uStreak:        { value: streak },      // ULTRA only (CG_STREAK); 0 otherwise
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D tDiffuse;
      uniform float uContrast, uSaturation, uLift, uVignette, uGrain;
      uniform float uTime, uSplit, uWarmth, uSharpen, uChroma, uDither, uAspect;
      uniform vec2  uResolution;
      uniform vec3  uShadowTint, uHighlightTint;
      uniform int   uHeatCount;
      uniform vec3  uHeat[3];
      uniform vec2  uSunScreen;
      uniform float uSunVisible, uFlare;
      uniform float uVibrance, uShadowDesat;
      uniform float uClarity, uHalation, uStreak;
      varying vec2  vUv;

      float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

      // Ordered (Bayer) dithering — recursive 2x2 -> 4x4. Kills 8-bit banding
      // in the sky / fog gradients without the static look of random noise.
      float bayer2(vec2 a){ a = floor(a); return fract(a.x * 0.5 + a.y * a.y * 0.75); }
      float bayer4(vec2 a){ return bayer2(0.5 * a) * 0.25 + bayer2(a); }
      float hash21(vec2 p){ return fract(sin(dot(floor(p), vec2(127.1, 311.7))) * 43758.5453); }
      // Interleaved gradient noise (Jimenez) — a near-blue-noise screen-space hash
      // with a much flatter spectrum than a sin-hash, so dither built from it bands
      // far less in smooth HDR gradients. Used by the HIGH/ULTRA TPDF dither below.
      float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

      void main() {
        vec2 uv = vUv;

        // Heat-shimmer: localized rising UV distortion above fire pits.
        #ifdef CG_HEAT
        for (int i = 0; i < 3; i++) {
          if (i >= uHeatCount) break;
          vec3 hs = uHeat[i];
          float dy = vUv.y - hs.y;                          // >0 above source
          float band = smoothstep(0.0, 0.05, dy) * smoothstep(0.55, 0.05, dy);
          float dx = (vUv.x - hs.x) * uAspect;
          float horiz = exp(-dx * dx * 14.0);
          float amt = band * horiz * hs.z;
          uv.x += sin(vUv.y * 48.0 + uTime * 9.0) * 0.0045 * amt;
          uv.y += sin(vUv.x * 36.0 + uTime * 7.0) * 0.0030 * amt;
        }
        #endif

        // Base sample (+ optional edge chromatic aberration).
        vec3 c;
        #ifdef CG_CHROMA
          // Lateral CA: the offset grows with radius^2 so the centre stays razor
          // sharp and only the periphery fringes (matches real lens optics). Each
          // fringing channel is averaged over TWO offsets (1.0x + 0.66x) so the
          // colour fringe ramps softly instead of showing a hard 3-colour split —
          // smoother, more filmic. HIGH/ULTRA only (uChroma == 0 on MEDIUM/LOW, so
          // CG_CHROMA isn't compiled there -> zero cost / unchanged).
          vec2 cd = uv - 0.5;
          vec2 off = cd * dot(cd, cd) * uChroma;
          c.r = 0.5 * (texture2D(tDiffuse, uv + off).r + texture2D(tDiffuse, uv + off * 0.66).r);
          c.g = texture2D(tDiffuse, uv).g;
          c.b = 0.5 * (texture2D(tDiffuse, uv - off).b + texture2D(tDiffuse, uv - off * 0.66).b);
        #else
          c = texture2D(tDiffuse, uv).rgb;
        #endif

        // Contrast-Adaptive Sharpening (FidelityFX-CAS style, 5-tap cross). Adapts
        // strength to local contrast so it crisps real detail without haloing
        // already-hard edges. Runs on the post-AA image; HIGH/ULTRA only (uSharpen
        // is 0 on MEDIUM/LOW so CG_SHARPEN isn't even compiled there).
        #ifdef CG_SHARPEN
          vec2 px = 1.0 / uResolution;
          vec3 nl = texture2D(tDiffuse, uv - vec2(px.x, 0.0)).rgb;
          vec3 nr = texture2D(tDiffuse, uv + vec2(px.x, 0.0)).rgb;
          vec3 nt = texture2D(tDiffuse, uv + vec2(0.0, px.y)).rgb;
          vec3 nb = texture2D(tDiffuse, uv - vec2(0.0, px.y)).rgb;
          vec3 mn = min(c, min(min(nl, nr), min(nt, nb)));
          vec3 mx = max(c, max(max(nl, nr), max(nt, nb)));
          vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, 1e-4), 0.0, 1.0));
          float sharpAmt = clamp(uSharpen * 3.0, 0.0, 1.0);
          vec3 w = amp * (-1.0 / mix(8.0, 5.0, sharpAmt)); // negative weight -> sharpen
          c = clamp((c + (nl + nr + nt + nb) * w) / (1.0 + 4.0 * w), 0.0, 1.0);
        #endif

        // ---- HIGH/ULTRA local contrast (clarity) + self-coloured halation ----
        // A low-frequency neighbour gather drives two HUE-PRESERVING touches that add
        // the last bit of cinematic depth WITHOUT shifting any per-mood colour cast:
        //   * clarity  — a midtone-weighted luminance unsharp (LARGE-radius local
        //                contrast). It only scales each pixel's brightness against its
        //                surround, so hue / white balance are untouched. Complements
        //                the high-frequency CAS sharpen with mid-frequency "pop".
        //   * halation — a SELF-COLOURED soft bleed from bright neighbours (re-uses the
        //                neighbour's OWN colour, never a fixed tint) so highlights gain
        //                a filmic glow that reads coherently with the bloom while every
        //                mood keeps its exact cast.
        // Whole block is under CG_HQ -> MEDIUM/LOW compile it out and gain ZERO cost.
        #ifdef CG_HQ
        {
          vec2 tpx = 1.0 / uResolution;
          vec2 dxy = tpx * 1.6;                       // ~1.6px diagonal low-pass radius
          vec3 g0 = texture2D(tDiffuse, uv + vec2( dxy.x,  dxy.y)).rgb;
          vec3 g1 = texture2D(tDiffuse, uv + vec2(-dxy.x,  dxy.y)).rgb;
          vec3 g2 = texture2D(tDiffuse, uv + vec2( dxy.x, -dxy.y)).rgb;
          vec3 g3 = texture2D(tDiffuse, uv + vec2(-dxy.x, -dxy.y)).rgb;
          vec3 blur = (g0 + g1 + g2 + g3) * 0.25;
          #ifdef CG_SHARPEN
            // Re-use the axis taps CAS already fetched -> a smoother 8-tap low-pass
            // for free (no extra samples) whenever sharpen is active (HIGH/ULTRA).
            blur = (blur * 4.0 + nl + nr + nt + nb) * 0.125;
          #endif
          float lc = luma(c);
          float lb = luma(blur);
          // Midtone weight: protect the deepest shadows + brightest highlights from
          // crunch so only the mids gain local contrast (filmic, never crushed).
          float mw = smoothstep(0.05, 0.40, lc) * (1.0 - smoothstep(0.62, 0.97, lc));
          // Local-contrast ratio (denominator floored so deep shadows can't amplify
          // sensor-style noise). Kept un-clamped first so the edge guard can read it.
          float lcrRaw = (lc - lb) / max(lc, 0.06);
          // Edge guard: fade clarity OUT on the very highest-contrast edges — that is
          // exactly where an unsharp-mask ring/halo would show — so clarity only lifts
          // mid-frequency texture while the CAS pass handles real edges. De-ringing,
          // pure luminance -> no per-mood colour cast shifts. HIGH/ULTRA only (CG_HQ).
          float edgeGuard = 1.0 - smoothstep(0.34, 0.74, abs(lcrRaw));
          float lcr = clamp(lcrRaw, -0.6, 0.6);
          c *= 1.0 + uClarity * lcr * (0.45 + 0.55 * mw) * edgeGuard;
          // Self-coloured highlight bleed (uses blur's own colour -> cast-preserving).
          float hbleed = smoothstep(0.60, 1.0, lb);
          c += blur * (hbleed * uHalation);
        }
        #endif

        // ---- Phase 7 refined filmic grade (display space, post-ACES) ----
        // Per-tier contrast around mid grey.
        c = (c - 0.5) * uContrast + 0.5;
        // Soft filmic S: blend toward smootherstep so shadows ease in (toe) and
        // highlights roll off (shoulder) — cinematic, not crushed or washed.
        vec3 fc = clamp(c, 0.0, 1.0);
        vec3 film = fc * fc * fc * (fc * (fc * 6.0 - 15.0) + 10.0);
        float filmBlend = 0.33; // Phase 11: slightly richer toe/shoulder (less washed)
        #ifdef CG_HQ
          filmBlend = 0.42;     // HIGH/ULTRA: crisper filmic toe + highlight shoulder
        #endif
        // Protect the deepest shadows from the S-curve toe so the richer mid/
        // highlight contrast doesn't crush blacks (all moods; cast unchanged).
        filmBlend *= smoothstep(0.02, 0.18, luma(fc));
        c = mix(c, film, filmBlend);
        // Dusty shadow lift (tier-driven), shadows only. HIGH/ULTRA only: lift === 0
        // on MEDIUM/LOW so this whole term is a ×0 no-op and is compiled out there.
        #ifdef CG_LIFT
        float lsh = luma(clamp(c, 0.0, 1.0));
        c += uLift * (1.0 - smoothstep(0.0, 0.45, lsh));
        #endif
        // LUT-style colour cast: teal shadows, warm highlights.
        float l = luma(c);
        c += (uShadowTint - 0.5)    * uSplit * (1.0 - smoothstep(0.0, 0.55, l));
        c += (uHighlightTint - 0.5) * uSplit * smoothstep(0.45, 1.0, l);
        c += vec3(uWarmth, uWarmth * 0.4, -uWarmth * 0.5) * smoothstep(0.35, 1.0, l);
        // Controlled saturation: slightly desaturate the highlights for a filmic
        // look (avoids neon skies / blown-out saffron).
        float hlDesat = 0.18;
        #ifdef CG_HQ
          hlDesat = 0.24;       // HIGH/ULTRA: cleaner, less-neon highlights
        #endif
        float sat = uSaturation * (1.0 - hlDesat * smoothstep(0.72, 1.0, l));
        c = mix(vec3(l), c, sat);

        // ---- HIGH/ULTRA colour-science enrichment (hue-preserving) ----
        // A LUT-style chroma curve that adds the last few percent of "AAA" richness
        // WITHOUT shifting any per-mood colour cast: vibrance only amplifies the
        // distance from grey (more in muted mids, tapering off as a pixel becomes
        // saturated, so skies / saffron never go neon), and a filmic shadow
        // desaturation pulls the deepest shadows toward their own luma for cinematic
        // depth. Both are pure chroma scaling around luma -> hue/white-balance fixed.
        #ifdef CG_HQ
        {
          float lv = luma(c);
          float mx = max(c.r, max(c.g, c.b));
          float mn = min(c.r, min(c.g, c.b));
          float chroma = mx - mn;                                   // 0 = grey, 1 = pure
          float vib = uVibrance * (1.0 - smoothstep(0.18, 0.72, chroma));
          c = mix(vec3(lv), c, 1.0 + vib);                          // vibrance (chroma gain)
          float shDe = uShadowDesat * (1.0 - smoothstep(0.0, 0.30, lv));
          c = mix(c, vec3(lv), shDe);                               // filmic shadow desat
        }
        #endif

        // Atmospheric forward scattering (HIGH/ULTRA): bright sky/haze glows toward
        // the sun — a wide, soft, warm halo aligned to the SAME uSunScreen the god
        // rays use (so they read as one coherent sun). Brightness-weighted so dark
        // foreground geometry doesn't glow. Screen-space + cheap; off on MEDIUM/LOW.
        #ifdef CG_HQ
        if (uSunVisible > 0.001) {
          vec2 ssd = vUv - uSunScreen; ssd.x *= uAspect;
          float d2 = dot(ssd, ssd);
          // THREE-ZONE forward scatter: a hot near-WHITE core (a blinding sun
          // source), a warm mid lobe, and a broad warm halo -> a richer, more
          // volumetric sun glow that reads as ONE coherent sun with the god rays
          // and lens flare (shared uSunScreen + warm tint). Brightness-weighted so
          // only bright sky/haze glows, never dark foreground geometry. The core
          // whitens toward the disc but the glow stays warm outward, so no per-mood
          // colour cast shifts. HIGH/ULTRA only (compiled out on MEDIUM/LOW).
          float core = exp(-d2 * 7.5);
          float mid  = exp(-d2 * 2.4);
          float halo = exp(-d2 * 1.0);
          float scat = (core * 0.42 + mid * 0.42 + halo * 0.55) * uSunVisible;
          // Hot white-ish core easing to the shared warm sun tint along the halo.
          vec3 scatCol = mix(vec3(1.0, 0.94, 0.82), vec3(1.0, 0.84, 0.60), smoothstep(0.0, 0.09, d2));
          // Brightness-gate the glow to bright sky/haze AND give back highlight
          // headroom so it eases off as a pixel nears white -> the sun halo rolls off
          // softly instead of stacking onto already-blown bloom into a flat white
          // plateau (de-blowout). Pure luma scalars -> hue / per-mood casts preserved.
          float lc = luma(c);
          float glowW = smoothstep(0.22, 0.78, lc) * (1.0 - smoothstep(0.85, 1.0, lc));
          c += scatCol * (scat * 0.11 * glowW);
        }
        #endif

        // ---- Sun lens flare / veiling glow (procedural; sample-free on MEDIUM) ----
        #ifdef CG_FLARE
        if (uSunVisible > 0.001 && uFlare > 0.0) {
          #ifdef CG_FLARE_HQ
            // HIGH/ULTRA: 1-sample occlusion (fade flare if the sun is covered).
            float occ = smoothstep(0.45, 0.9, luma(texture2D(tDiffuse, clamp(uSunScreen, 0.0, 1.0)).rgb));
          #else
            float occ = 1.0;
          #endif
          vec2 dv = vUv - uSunScreen; dv.x *= uAspect;
          float dist = length(dv);
          float veil   = exp(-dist * dist * 5.0) * 0.45;                       // soft veiling glow
          float halo   = exp(-(dist - 0.14) * (dist - 0.14) * 220.0) * 0.30;   // halo ring
          float streak = exp(-dv.y * dv.y * 900.0) * exp(-abs(dv.x) * 3.0) * 0.5; // anamorphic streak
          float flare = (veil + halo + streak) * uSunVisible * uFlare * occ;
          vec3 flareCol = vec3(1.0, 0.82, 0.55) + vec3(0.0, 0.04, 0.12) * streak;
          #ifdef CG_FLARE_HQ
            // Lens dirt: the veiling glow reveals procedural dust smudges on the
            // lens (only where the glow is strong -> near the sun). HIGH/ULTRA only.
            float dirt = smoothstep(0.60, 1.0, sin(vUv.x * 37.0 + 0.5) * sin(vUv.y * 31.0 + 1.3) * 0.5 + 0.5)
                       + smoothstep(0.72, 1.0, sin(vUv.x * 73.0 + 2.1) * sin(vUv.y * 59.0 + 0.7) * 0.5 + 0.5);
            flare += veil * dirt * 0.9 * uSunVisible * uFlare * occ;
            // Longer, softer anamorphic sun streak.
            flare += exp(-dv.y * dv.y * 430.0) * exp(-abs(dv.x) * 1.6) * 0.40 * uSunVisible * uFlare * occ;
            vec2 toC = vec2(0.5) - uSunScreen;
            for (int gi = 1; gi <= 3; gi++) {
              vec2 gp = uSunScreen + toC * (float(gi) * 0.42);
              vec2 gd = vUv - gp; gd.x *= uAspect;
              flare += exp(-dot(gd, gd) * 90.0) * 0.12 * uSunVisible * uFlare * occ;
            }
          #endif
          c += flareCol * flare;
        }
        #endif

        // ---- ULTRA anamorphic veiling streak (CG_STREAK) ----
        // A faint, wide HORIZONTAL smear of the brightest highlights (sun, muzzle
        // flashes, the weapon gem, river glints) — the classic anamorphic/widescreen
        // lens signature. Single-axis exponential bright-pass gather; the tint is
        // near-neutral with a faint cool bias so it reads as a LENS artefact and does
        // NOT shift any per-mood colour cast. Wholly under CG_STREAK -> compiled only
        // on ULTRA (strong desktop GPUs); MEDIUM/LOW/HIGH gain ZERO cost.
        #ifdef CG_STREAK
        if (uStreak > 0.0) {
          float sstep = 1.0 / uResolution.x;
          vec3 streakSum = vec3(0.0);
          float swsum = 0.0;
          for (int i = 1; i <= 12; i++) {
            float fi = float(i);
            float w = exp(-fi * 0.33);
            float o = fi * 10.0 * sstep;             // wide horizontal reach
            vec3 sl = texture2D(tDiffuse, vUv - vec2(o, 0.0)).rgb;
            vec3 sr = texture2D(tDiffuse, vUv + vec2(o, 0.0)).rgb;
            streakSum += (sl * smoothstep(0.74, 1.0, luma(sl))
                        + sr * smoothstep(0.74, 1.0, luma(sr))) * w;
            swsum += 2.0 * w;
          }
          streakSum /= max(swsum, 1e-4);
          c += streakSum * vec3(0.90, 0.96, 1.12) * uStreak;
        }
        #endif

        // Natural vignette. (MEDIUM/LOW: darkening only — math identical to before.)
        float d = distance(vUv, vec2(0.5));
        float vig = smoothstep(0.35, 0.85, d);
        c *= 1.0 - uVignette * vig;
        #ifdef CG_HQ
          // Cinematic edge desaturation: pull the far corners gently toward their
          // OWN luma (pure hue-preserving chroma pull -> no colour-cast change) for
          // a filmic, lens-like periphery. HIGH/ULTRA only; compiled out elsewhere.
          c = mix(c, vec3(luma(c)), vig * 0.12);
        #endif

        // Animated film grain. HIGH/ULTRA: luminance-weighted so it stays gentle in
        // the highlights (film-like). MEDIUM/LOW: the existing uniform grain (unchanged).
        if (uGrain > 0.0) {
          #ifdef CG_HQ
            // Filmic grain from a TRIANGULAR-PDF pair of decorrelated interleaved-
            // gradient-noise samples (flat, near-blue-noise spectrum) scrolled over
            // time -> reads as fine film grain instead of the faint fixed diagonal
            // lattice a sin-hash can leave in smooth sky/fog. Energy-matched to the
            // previous grain (x0.7) and luminance-weighted so highlights stay clean.
            // HIGH/ULTRA only; MEDIUM/LOW keep the EXACT prior sin-hash grain below.
            vec2 gp = gl_FragCoord.xy + vec2(uTime * 53.7, uTime * 31.3);
            float gn = ign(gp) + ign(gp + 41.3) - 1.0; // ~triangular, mean 0
            c += gn * 0.7 * uGrain * (1.0 - 0.7 * smoothstep(0.5, 1.0, luma(c)));
          #else
            float n = fract(sin(dot(
              vUv * uResolution + vec2(uTime * 53.7, uTime * 31.3),
              vec2(12.9898, 78.233)
            )) * 43758.5453);
            c += (n - 0.5) * uGrain;
          #endif
        }

        // Anti-banding dither on the final output. MEDIUM/LOW: ordered Bayer
        // (~±1 LSB, stable, free). HIGH/ULTRA: triangular-PDF (two decorrelated
        // hashes -> triangular noise) — superior gradient suppression on the larger
        // HDR sky/fog. Both ~±1 LSB so the image never looks noisy.
        if (uDither > 0.0) {
          #ifdef CG_HQ
            // Triangular-PDF dither from two DECORRELATED interleaved-gradient-noise
            // samples (flatter spectrum than the old value-hash pair) -> the large
            // HDR sky/fog gradients band even less. Still ~±1 LSB so it never looks
            // noisy. HIGH/ULTRA only.
            float tpdf = ign(gl_FragCoord.xy) + ign(gl_FragCoord.xy + 41.3) - 1.0;
            c += tpdf * (uDither / 255.0) * 1.5;
          #else
            c += (bayer4(gl_FragCoord.xy) - 0.5) * (uDither / 255.0) * 1.5;
          #endif
        }

        gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
      }
    `,
  };

  const pass = new ShaderPass(shader);
  pass._moodAdj = null;    // null = no mood adjustment (default = exact Kurukshetra)
  pass._lastParams = null; // remembered so setMood() can re-derive from the base grade

  pass.updateParams = function updateParams(p) {
    const g = (p && p.colorGrade) || {};
    const x = (p && p.postFx) || {};
    const u = this.uniforms;
    const a = this._moodAdj; // null unless a non-default mood is active
    // MEDIUM depth compensation (no real sun shadows there): cheap extra punch.
    const dc = (p && p.tier === 'medium') ? 0.04 : 0.0;
    const dv = (p && p.tier === 'medium') ? 0.06 : 0.0;
    if (g.contrast !== undefined) u.uContrast.value = a ? (g.contrast + dc) * a.contrastMul : (g.contrast + dc);
    if (g.saturation !== undefined) u.uSaturation.value = a ? g.saturation * a.saturationMul : g.saturation;
    if (g.lift !== undefined) u.uLift.value = g.lift;
    if (g.vignette !== undefined) u.uVignette.value = (a && a.vignette != null) ? a.vignette : (g.vignette + dv);
    if (g.grain !== undefined) u.uGrain.value = g.grain;
    if (x.sharpen !== undefined) u.uSharpen.value = x.sharpen;
    if (x.chroma !== undefined) u.uChroma.value = x.chroma;
    if (x.dither !== undefined) u.uDither.value = x.dither ? 1.0 : 0.0;
    const f = (p && p.lensFlare) || {};
    if (f.strength !== undefined) u.uFlare.value = f.strength;
    this._lastParams = p;
  };
  // Retune the white balance / split-tone / contrast-sat-vignette for a map mood.
  // 'kurukshetra' restores the dusk defaults exactly; non-default day moods
  // (mumbai-day / svnit-day) enable the contrast/saturation/vignette multipliers.
  pass.setMood = function setMood(mood) {
    const m = GRADE_MOODS[mood] || GRADE_MOODS['kurukshetra'];
    this._mood = mood;
    // Any non-default mood (mumbai-day / svnit-day / future) enables the contrast/
    // saturation/vignette multipliers; 'kurukshetra' stays adjustment-free (exact).
    this._moodAdj = (mood === 'kurukshetra') ? null : m;
    const u = this.uniforms;
    u.uSplit.value = m.split;
    u.uShadowTint.value.set(m.shadowTint[0], m.shadowTint[1], m.shadowTint[2]);
    u.uHighlightTint.value.set(m.highlightTint[0], m.highlightTint[1], m.highlightTint[2]);
    u.uWarmth.value = m.warmth;
    if (this._lastParams) this.updateParams(this._lastParams); // re-apply with new adj
  };
  pass.setTime = function setTime(t) { this.uniforms.uTime.value = t; };
  pass.setSun = function setSun(sx, sy, vis) {
    this.uniforms.uSunScreen.value.set(sx, sy);
    this.uniforms.uSunVisible.value = vis;
  };
  pass.setResolution = function setResolution(w, h) {
    this.uniforms.uResolution.value.set(w, h);
    this.uniforms.uAspect.value = h > 0 ? w / h : 1;
  };
  pass.setAspect = function setAspect(a) { this.uniforms.uAspect.value = a; };
  pass.setHeat = function setHeat(sources, count) {
    const u = this.uniforms;
    const n = Math.min(3, count | 0);
    u.uHeatCount.value = n;
    for (let i = 0; i < n; i++) {
      const s = sources[i];
      u.uHeat.value[i].set(s.x, s.y, s.z);
    }
  };

  return pass;
}

/**
 * Volumetric light shafts (god rays) — radial occlusion blur from the sun.
 * Runs in linear HDR before tone mapping; gated to HIGH/ULTRA by renderer.js.
 * `samples` is baked as a #define so the loop is a compile-time constant.
 */
export function makeGodRaysPass(params) {
  const gr = (params && params.godRays) || {};
  const samples = Math.max(8, Math.min(64, (gr.samples | 0) || 24));

  const shader = {
    name: 'KurukshetraGodRays',
    defines: { GR_SAMPLES: samples },
    uniforms: {
      tDiffuse:   { value: null },
      uSunScreen: { value: new Vector2(0.5, 0.5) },
      uSunVisible:{ value: 0.0 },
      uStrength:  { value: gr.strength ?? 0.5 },
      uDensity:   { value: gr.density ?? 0.55 },
      uDecay:     { value: gr.decay ?? 0.96 },
      uThreshold: { value: gr.threshold ?? 1.0 },
      uColor:     { value: new Vector3(1.0, 0.82, 0.55) },
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D tDiffuse;
      uniform vec2  uSunScreen;
      uniform float uSunVisible, uStrength, uDensity, uDecay, uThreshold;
      uniform vec3  uColor;
      varying vec2  vUv;

      float bright(vec3 c) {
        float L = dot(c, vec3(0.299, 0.587, 0.114));
        // Soft-knee onset around the threshold (vs a hard clip): the shaft ROOTS
        // ease in smoothly instead of banding at a hard luminance edge, and a mild
        // super-linear lift makes the brightest sky/sun cores throw the strongest
        // shafts -> richer, more volumetric light. God rays are HIGH/ULTRA only
        // (pass not built on MEDIUM/LOW), so this adds no MEDIUM cost.
        float knee = smoothstep(uThreshold - 0.15, uThreshold + 0.20, L);
        float over = max(0.0, L - uThreshold);
        return knee * over * (1.0 + 0.35 * over);
      }

      // Interleaved gradient noise (Jimenez): near-blue-noise screen-space hash,
      // shared by the ray-start jitter and the additive de-band term below.
      float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

      void main() {
        vec3 col = texture2D(tDiffuse, vUv).rgb;

        if (uSunVisible > 0.001) {
          vec2 delta = (uSunScreen - vUv) * (uDensity / float(GR_SAMPLES));
          // Per-pixel dithered ray start breaks the radial step banding into fine
          // noise (much cleaner shafts at the same sample count). Interleaved
          // gradient noise (Jimenez) is far better distributed than a sin-hash, so
          // the shafts read smoother/more volumetric for the same GR_SAMPLES. God
          // rays are HIGH/ULTRA only (disabled on MEDIUM), so this adds no MEDIUM cost.
          float jitter = ign(gl_FragCoord.xy);
          vec2 uv = vUv + delta * jitter;
          float decay = 1.0;
          float accum = 0.0;
          for (int i = 0; i < GR_SAMPLES; i++) {
            uv += delta;
            // The composer render targets use ClampToEdge wrapping (three.js
            // default), so sampling outside [0,1] already returns the edge texel —
            // the explicit clamp() was redundant. Dropping it removes one ALU clamp
            // from every sample of this GR_SAMPLES loop. God rays are HIGH/ULTRA
            // only (never built on MEDIUM), so MEDIUM gains nothing; output is identical.
            accum += bright(texture2D(tDiffuse, uv).rgb) * decay;
            decay *= uDecay;
          }
          accum /= float(GR_SAMPLES);

          // --- Shaft shaping (HIGH/ULTRA only; this pass is never built on MEDIUM,
          // so all of the following adds ZERO cost to the A54 target) ---
          // (1) Distance tint: the shaft is warmest at the sun's core and eases to a
          //     paler, airier light along the tail -> a richer, more volumetric read
          //     while staying within the SAME warm sun colour (no new colour cast).
          float sdist = length(uSunScreen - vUv);
          vec3 shaftCol = mix(uColor, vec3(1.0, 0.93, 0.82), clamp(sdist * 1.35, 0.0, 1.0));
          // (2) Screen-edge envelope: fade the shafts smoothly before they reach the
          //     frame border so they never end in a hard rectangular cut.
          vec2 edge = smoothstep(vec2(0.0), vec2(0.13), vUv)
                    * smoothstep(vec2(0.0), vec2(0.13), 1.0 - vUv);
          float env = edge.x * edge.y;
          float shaft = accum * uStrength * uSunVisible * env;
          // (3) Interleaved-gradient dither on the additive term: breaks any residual
          //     radial step-banding in the shafts into fine, sub-LSB noise. Re-uses the
          //     ray-start IGN above so it costs one hash per fragment, not two.
          float gjit = jitter - 0.5;
          col += shaftCol * shaft * (1.0 + gjit * 0.07);
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  };

  const pass = new ShaderPass(shader);
  pass.material.toneMapped = false;

  pass.updateParams = function updateParams(p) {
    const g = (p && p.godRays) || {};
    const u = this.uniforms;
    if (g.strength !== undefined) u.uStrength.value = g.strength;
    if (g.density !== undefined) u.uDensity.value = g.density;
    if (g.decay !== undefined) u.uDecay.value = g.decay;
    if (g.threshold !== undefined) u.uThreshold.value = g.threshold;
  };
  // sun: screen-uv (Vector2) + visibility 0..1
  pass.setSun = function setSun(sx, sy, visible) {
    this.uniforms.uSunScreen.value.set(sx, sy);
    this.uniforms.uSunVisible.value = visible;
  };

  return pass;
}

/**
 * Depth-of-field (HIGH/ULTRA only). A subtle CIRCULAR (golden-angle) gather
 * blur, weighted by a SCREEN-SPACE "far" mask so the lower-centre foreground
 * (the weapon) stays sharp while the far field / periphery softens. This is a
 * cheap screen-space approximation — no depth buffer / no scene re-render — so
 * it is robust and desktop-cheap. The blur is skipped for sharp (mask≈0)
 * fragments, which are spatially coherent (the lower-centre region).
 */
export function makeDofPass(params) {
  const dof = (params && params.dof) || {};
  const shader = {
    name: 'KurukshetraDOF',
    uniforms: {
      tDiffuse:   { value: null },
      uMaxBlur:   { value: dof.maxblur ?? 0.006 },
      uStrength:  { value: dof.strength ?? 0.7 },
      uAspect:    { value: 1 },
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D tDiffuse;
      uniform float uMaxBlur, uStrength, uAspect;
      varying vec2 vUv;
      float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
      // Interleaved gradient noise (Jimenez): a near-blue-noise screen-space hash,
      // matching the god-rays / grain / dither path. Far flatter spectrum than a
      // sin-hash, so the per-pixel spiral rotation below scatters undersampling into
      // clean noise instead of a faint structured lattice.
      float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      void main() {
        // Screen-space far/periphery mask; lower-centre stays sharp.
        float vert = smoothstep(0.40, 0.92, vUv.y);
        vec2 rc = (vUv - vec2(0.5, 0.30)) * vec2(uAspect, 1.0);
        float rad = smoothstep(0.32, 0.85, length(rc));
        float mask = clamp(max(vert, rad * 0.75), 0.0, 1.0) * uStrength;
        if (mask < 0.003) { gl_FragColor = texture2D(tDiffuse, vUv); return; }
        float radius = uMaxBlur * mask;
        const float GA = 2.39996323; // golden angle
        const int   TAPS = 16;       // HIGH/ULTRA only (pass never built on MEDIUM)
        // Per-pixel rotation of the golden-angle spiral: with only 16 taps a FIXED
        // spiral leaves faint radial "spokes" in big bokeh; rotating the start angle
        // per pixel scatters that undersampling into fine noise so the bokeh reads
        // smooth and round. Interleaved-gradient noise (vs the old sin-hash) gives a
        // flatter, near-blue-noise spread of start angles across neighbours, so the
        // residual spokes dissolve better — same one cheap hash, no extra taps.
        float ang0 = ign(gl_FragCoord.xy) * 6.2831853;
        // Highlight-weighted gather: bright samples contribute MORE, so out-of-focus
        // highlights swell into rounded, photographic bokeh "balls" instead of an even
        // box-blur smear. Weighting is purely luminance-based -> no colour-cast change.
        vec3 sum = vec3(0.0);
        float wsum = 0.0;
        for (int i = 0; i < TAPS; i++) {
          float fi = float(i);
          float a = ang0 + fi * GA;
          float r = sqrt((fi + 0.5) / float(TAPS)) * radius;
          vec2 off = vec2(cos(a), sin(a)) * r;
          off.x /= uAspect; // round bokeh
          vec3 s = texture2D(tDiffuse, vUv + off).rgb;
          float bw = 1.0 + 3.0 * smoothstep(0.65, 1.0, luma(s)); // bokeh highlight gain
          sum += s * bw;
          wsum += bw;
        }
        vec3 blurred = sum / max(wsum, 1e-4);
        vec3 sharp = texture2D(tDiffuse, vUv).rgb;
        gl_FragColor = vec4(mix(sharp, blurred, mask), 1.0);
      }
    `,
  };
  const pass = new ShaderPass(shader);
  pass.material.toneMapped = false;
  pass.updateParams = function updateParams(p) {
    const d = (p && p.dof) || {};
    if (d.maxblur !== undefined) this.uniforms.uMaxBlur.value = d.maxblur;
    if (d.strength !== undefined) this.uniforms.uStrength.value = d.strength;
  };
  pass.setResolution = function setResolution(w, h) {
    this.uniforms.uAspect.value = h > 0 ? w / h : 1;
  };
  return pass;
}

/**
 * Camera motion blur (HIGH/ULTRA only). A restrained DIRECTIONAL blur whose
 * direction + magnitude come from the camera's angular velocity (set each frame
 * by renderer.js). Sign-agnostic (samples ±dir), so only the axis + magnitude
 * matter. When the player isn't turning, the uniform branch makes it a 1-sample
 * passthrough — no cost beyond the draw.
 */
export function makeMotionBlurPass() {
  const shader = {
    name: 'KurukshetraMotionBlur',
    defines: { MB_SAMPLES: 8 },
    uniforms: {
      tDiffuse: { value: null },
      uBlurDir: { value: new Vector2(0, 0) },
    },
    vertexShader: /* glsl */`
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D tDiffuse;
      uniform vec2 uBlurDir;
      varying vec2 vUv;
      // Interleaved gradient noise (Jimenez) — same near-blue-noise hash the god
      // rays / grain / dither use, so the jitter below matches the rest of the chain.
      float ign(vec2 p){ return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }
      void main() {
        if (dot(uBlurDir, uBlurDir) < 1e-8) { gl_FragColor = texture2D(tDiffuse, vUv); return; }
        vec3 sum = vec3(0.0);
        // Per-pixel jitter (one bin wide) of the sample positions: with only 8 taps
        // a fast turn would otherwise ghost in discrete steps; jittering the centred
        // bins dissolves that stepping into fine noise for a smooth, filmic streak.
        // Interleaved-gradient noise (vs the old sin-hash) spreads the jitter more
        // evenly across neighbours, so the streak reads cleaner with no extra taps.
        // Sign-symmetric so the blur stays centred (no directional bias).
        float j = (ign(gl_FragCoord.xy) - 0.5) / float(MB_SAMPLES);
        for (int i = 0; i < MB_SAMPLES; i++) {
          float t = (float(i) + 0.5) / float(MB_SAMPLES) - 0.5 + j; // jittered -0.5 .. 0.5
          sum += texture2D(tDiffuse, vUv + uBlurDir * t).rgb;
        }
        gl_FragColor = vec4(sum / float(MB_SAMPLES), 1.0);
      }
    `,
  };
  const pass = new ShaderPass(shader);
  pass.material.toneMapped = false;
  pass.setBlurDir = function setBlurDir(x, y) { this.uniforms.uBlurDir.value.set(x, y); };
  return pass;
}

// ----------------------------------------------------------------------------
// GPU metered auto-exposure (HIGH/ULTRA only).
//
// Replaces the old camera-DIRECTION heuristic with a real, image-driven meter
// that runs entirely on the GPU (no CPU readback / no stall): the linear-HDR
// scene is reduced to a single geometric-mean luminance, temporally adapted,
// then a bounded, hue-preserving exposure GAIN is multiplied back into the HDR
// before bloom + tone mapping. Three tiny 1x1 passes per frame -> negligible.
//
// BASELINE-FAITHFUL BY DESIGN: on the first composed frame the pass captures the
// adapted luminance as a per-session REFERENCE `R` and seeds the gain to exactly
// 1.0, so the carefully-tuned spawn look of every mood is reproduced unchanged.
// Thereafter the gain is `clamp(pow(R / adapted, strength), min, max)` with a
// tight clamp (~±12%) and a sub-linear `strength`, so the image only ever drifts
// a little from the tuned baseline as you look toward bright sky / into shade or
// when big muzzle/explosion flashes wash the frame — a genuine eye-adaptation,
// never a wholesale re-exposure. It is a pure luminance scale (no channel mix),
// so the per-mood colour CASTS are untouched. Constructed only on HIGH/ULTRA, so
// MEDIUM/LOW never allocate it and gain ZERO cost.
// ----------------------------------------------------------------------------
const _AE_VERT = /* glsl */`
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

class AutoExposurePass extends Pass {
  constructor(opts = {}) {
    super();
    this.needsSwap = true;

    const rtOpts = {
      type: HalfFloatType,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    };
    // 1x1 metering + a ping-pong pair for the temporally-adapted value.
    this._meterRT = new WebGLRenderTarget(1, 1, rtOpts);
    this._adapt = [new WebGLRenderTarget(1, 1, rtOpts), new WebGLRenderTarget(1, 1, rtOpts)];
    this._cur = 0;
    this._seeded = false;

    const strength = opts.strength ?? 0.55;     // sub-linear -> gentle response
    const minGain = opts.min ?? 0.85;           // tight clamp keeps us near baseline
    const maxGain = opts.max ?? 1.12;
    const comp = opts.compensation ?? 1.0;
    const speedUp = opts.speedUp ?? 2.4;        // stop down quickly (avoid blow-out)
    const speedDn = opts.speedDown ?? 1.1;      // open up slowly (filmic)
    // Highlight protection (0 = off, the prior behaviour). The renderer enables this
    // on HIGH/ULTRA so the meter ignores blown sources (sun disc, muzzle/explosion
    // flashes) and tracks the actual SCENE -> a steadier, more cohesive exposure.
    const hiProtect = opts.highlightProtect ?? 0.0;

    // (1) Meter: centre-weighted geometric mean of scene luminance -> 1x1.
    this._meterMat = new ShaderMaterial({
      name: 'AutoExposureMeter',
      uniforms: { tDiffuse: { value: null }, uHiProtect: { value: hiProtect } },
      vertexShader: _AE_VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tDiffuse;
        uniform float uHiProtect;
        varying vec2 vUv;
        void main() {
          float sum = 0.0;
          float wsum = 0.0;
          for (int y = 0; y < 8; y++) {
            for (int x = 0; x < 8; x++) {
              vec2 g = (vec2(float(x), float(y)) + 0.5) / 8.0;
              vec2 d = g - 0.5;
              float w = exp(-dot(d, d) * 2.2);          // centre-weighted metering
              vec3 c = texture2D(tDiffuse, g).rgb;
              float L = dot(c, vec3(0.2126, 0.7152, 0.0722));
              // Reject blown highlights (linear HDR L can exceed 1) so a small bright
              // source can't drag the geometric mean down and over-darken the scene.
              w *= 1.0 - uHiProtect * smoothstep(1.5, 6.0, L);
              sum += log(max(L, 1e-4)) * w;
              wsum += w;
            }
          }
          float L = exp(sum / max(wsum, 1e-4));         // geometric mean luminance
          gl_FragColor = vec4(L, L, L, 1.0);
        }
      `,
    });

    // (2) Adapt: ease the stored value toward the measured one. .x = adapted
    // luminance, .y = the per-session reference captured on the seed frame.
    this._adaptMat = new ShaderMaterial({
      name: 'AutoExposureAdapt',
      uniforms: {
        tPrev: { value: null },
        tMeter: { value: null },
        uDelta: { value: 0.0166 },
        uSpeedUp: { value: speedUp },
        uSpeedDn: { value: speedDn },
        uSeed: { value: 1.0 },
      },
      vertexShader: _AE_VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tPrev;
        uniform sampler2D tMeter;
        uniform float uDelta, uSpeedUp, uSpeedDn, uSeed;
        void main() {
          float measured = texture2D(tMeter, vec2(0.5)).r;
          vec2 prev = texture2D(tPrev, vec2(0.5)).rg;
          if (uSeed > 0.5) { gl_FragColor = vec4(measured, measured, 0.0, 1.0); return; }
          float rate = (measured > prev.x) ? uSpeedUp : uSpeedDn;
          float t = clamp(1.0 - exp(-uDelta * rate), 0.0, 1.0);
          float adapted = mix(prev.x, measured, t);
          gl_FragColor = vec4(adapted, prev.y, 0.0, 1.0);  // carry reference forward
        }
      `,
    });

    // (3) Apply: bounded, hue-preserving exposure gain over the full HDR image.
    this._applyMat = new ShaderMaterial({
      name: 'AutoExposureApply',
      uniforms: {
        tDiffuse: { value: null },
        tAdapt: { value: null },
        uStrength: { value: strength },
        uMin: { value: minGain },
        uMax: { value: maxGain },
        uComp: { value: comp },
      },
      vertexShader: _AE_VERT,
      fragmentShader: /* glsl */`
        uniform sampler2D tDiffuse;
        uniform sampler2D tAdapt;
        uniform float uStrength, uMin, uMax, uComp;
        varying vec2 vUv;
        void main() {
          vec2 ar = texture2D(tAdapt, vec2(0.5)).rg;
          float A = max(ar.x, 1e-4);
          float R = max(ar.y, 1e-4);
          float gain = clamp(pow(R / A, uStrength) * uComp, uMin, uMax);
          vec3 c = texture2D(tDiffuse, vUv).rgb * gain;
          gl_FragColor = vec4(c, 1.0);
        }
      `,
    });

    for (const m of [this._meterMat, this._adaptMat, this._applyMat]) {
      m.depthTest = false;
      m.depthWrite = false;
      m.toneMapped = false;
    }

    this._fsQuad = new FullScreenQuad(this._meterMat);
  }

  setSize() { /* metering targets are a fixed 1x1 -> resolution-independent */ }

  render(renderer, writeBuffer, readBuffer, deltaTime) {
    const q = this._fsQuad;
    const prevRT = this._adapt[this._cur ^ 1];
    const curRT = this._adapt[this._cur];

    // (1) Meter the current HDR scene luminance into the 1x1 target.
    this._meterMat.uniforms.tDiffuse.value = readBuffer.texture;
    q.material = this._meterMat;
    renderer.setRenderTarget(this._meterRT);
    q.render(renderer);

    // (2) Temporally adapt (and, on the first frame, capture the reference).
    this._adaptMat.uniforms.tPrev.value = prevRT.texture;
    this._adaptMat.uniforms.tMeter.value = this._meterRT.texture;
    this._adaptMat.uniforms.uDelta.value = (deltaTime > 0 && deltaTime < 0.5) ? deltaTime : 0.0166;
    this._adaptMat.uniforms.uSeed.value = this._seeded ? 0.0 : 1.0;
    q.material = this._adaptMat;
    renderer.setRenderTarget(curRT);
    q.render(renderer);
    this._seeded = true;

    // (3) Apply the bounded gain to the full image (-> writeBuffer for the swap).
    this._applyMat.uniforms.tDiffuse.value = readBuffer.texture;
    this._applyMat.uniforms.tAdapt.value = curRT.texture;
    q.material = this._applyMat;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    q.render(renderer);

    this._cur ^= 1; // ping-pong the adapted value for next frame
  }

  dispose() {
    this._meterRT.dispose();
    this._adapt[0].dispose();
    this._adapt[1].dispose();
    this._meterMat.dispose();
    this._adaptMat.dispose();
    this._applyMat.dispose();
    this._fsQuad.dispose();
  }
}

/** Factory mirroring the other passes. Renderer.js only builds it on HIGH/ULTRA. */
export function makeAutoExposurePass(params) {
  const ae = (params && params.autoExposure) || {};
  return new AutoExposurePass(ae);
}

/**
 * FXAA pass (cheap AA for LOW / MEDIUM tiers). renderer.js keeps the
 * `resolution` uniform (inverse device pixels) in sync on resize.
 */
export function makeFxaaPass() {
  const pass = new ShaderPass(FXAAShader);
  pass.material.toneMapped = false;
  return pass;
}

export default { makeColorGradePass, makeGodRaysPass, makeDofPass, makeMotionBlurPass, makeFxaaPass, makeAutoExposurePass };
