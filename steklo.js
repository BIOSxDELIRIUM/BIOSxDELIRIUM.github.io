// Стекло, которое протирают пальцем. Сзади настоящий свет лаборатории (кольца) и слово, спереди туман и надпись чужой рукой.
(() => {
const c = document.querySelector('#steklo'); if (!c) return;
const still = matchMedia('(prefers-reduced-motion: reduce)').matches, S = JSON.parse(c.dataset.shtrihi), W = c.dataset.slovo;
const VS = `#version 300 es
in vec2 p; out vec2 v; void main(){ v = p * .5 + .5; gl_Position = vec4(p, 0., 1.); }`;
const FS = `#version 300 es
precision highp float; in vec2 v; out vec4 o; uniform sampler2D back, mask; uniform vec2 px; uniform float t, asp;
float h(vec2 p){ vec3 q = fract(vec3(p.xyx) * .1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float n(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f); return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y); }
vec3 L(vec2 u, float l){ return pow(textureLod(back, u, l).rgb, vec3(2.2)); }
void main(){
  vec2 u = vec2(v.x, 1. - v.y), q = u * vec2(asp, 1.); float m = texture(mask, u).r;
  vec2 g = vec2(texture(mask, u + vec2(px.x*3., 0)).r - texture(mask, u - vec2(px.x*3., 0)).r, texture(mask, u + vec2(0, px.y*3.)).r - texture(mask, u - vec2(0, px.y*3.)).r);
  float cl = smoothstep(.34, .62, m + .05 * (n(q * 70.) - .5)); vec3 sharp = L(u + g * .02, 0.) * 1.15, fog = vec3(0);
  for (int i = 0; i < 12; i++) { float a = float(i) * 2.4, r = sqrt(float(i) + .5) * .045; fog += L(u + vec2(cos(a) / asp, sin(a)) * r, 5.); } fog /= 12.;
  float cloud = n(q * 3.1 + t * .02) * .6 + n(q * 7.) * .4, gr = h(gl_FragCoord.xy);
  fog = fog * 1.5 + vec3(.135, .118, .225) * (.82 + .4 * cloud) * (1.1 - .35 * u.y); fog *= 1. + .10 * (gr - .5);
  float rim = clamp(length(g) * 1.4, 0., 1.) * (1. - cl); vec3 c = mix(fog * (1. + .5 * rim), sharp, cl);
  c = c * (2.51 * c + .03) / (c * (2.43 * c + .59) + .14); c = pow(clamp(c, 0., 1.), vec3(1. / 2.2));
  float e = smoothstep(0., .16, u.y) * smoothstep(0., .16, 1. - u.y); o = vec4(mix(vec3(.0275, .0235, .0353), c, e), 1.); }`;
const mk = document.createElement('canvas'), mx = mk.getContext('2d', { willReadFrequently: false }), bk = document.createElement('canvas'), bx = bk.getContext('2d'); bk.width = bk.height = 768;
let gl, U, tb, tm, img, w = 0, h = 0, dpr = 1, seen = false, raf = 0, t0 = 0, last = null, hint = 0, touched = 0;
const line = (x0, y0, x1, y1, r) => { mx.strokeStyle = '#fff'; mx.lineCap = 'round'; mx.lineJoin = 'round'; mx.lineWidth = r; mx.shadowColor = '#fff'; mx.shadowBlur = r * .25; mx.beginPath(); mx.moveTo(x0, y0); mx.lineTo(x1, y1); mx.stroke(); };
function nadpis() {   // чужая рука: штрихи из нашей азбуки
  const M = mk.width, k = M * .84, y = mk.height * .40; mx.shadowBlur = 0; mx.strokeStyle = '#fff'; mx.lineCap = mx.lineJoin = 'round'; mx.lineWidth = k * S.tol;
  for (const s of S.sh) { mx.beginPath(); s.forEach(([a, b], i) => mx[i ? 'lineTo' : 'moveTo'](M * .08 + a * k, y + (b - S.h / 2) * k)); mx.stroke(); }
}
function zad() {   // что за стеклом: кольца света и слово
  const n = 768, a = w / h, sx = a > 1 ? 1 : a, sy = a > 1 ? 1 / a : 1; bx.setTransform(1, 0, 0, 1, 0, 0); bx.fillStyle = '#070609'; bx.fillRect(0, 0, n, n); const d = n * .98;
  bx.translate(n / 2, n / 2); bx.scale(1 / sx, 1 / sy); bx.rotate((performance.now() - t0) / 1000 * .035); bx.globalCompositeOperation = 'lighter'; const q = d * Math.min(sx, sy); bx.drawImage(img, -q / 2, -q / 2, q, q); bx.globalCompositeOperation = 'source-over';
  bx.setTransform(1 / sx, 0, 0, 1 / sy, n / 2, n * .775); const g = bx.createRadialGradient(0, 0, 0, 0, 0, q * .34); g.addColorStop(0, 'rgba(7,6,9,.92)'); g.addColorStop(.7, 'rgba(7,6,9,.7)'); g.addColorStop(1, 'rgba(7,6,9,0)'); bx.fillStyle = g; bx.fillRect(-n, -n, 2 * n, 2 * n);
  bx.fillStyle = '#f1ebdf'; bx.textAlign = 'center'; bx.textBaseline = 'middle'; bx.font = `400 ${q * .12}px "New York", ui-serif, Georgia, serif`; bx.fillText(W, 0, 0);
}
let q = 1, ms = 0, k = 0, was = 0;   // ступени: тяжело, значит, меньше точек, потом кольца стоят
function size() { dpr = Math.min(1.75, devicePixelRatio || 1) * q; w = c.clientWidth; h = c.clientHeight; c.width = w * dpr; c.height = h * dpr; mk.width = Math.round(w * .75); mk.height = Math.round(h * .75); mx.fillStyle = '#000'; mx.fillRect(0, 0, mk.width, mk.height); nadpis(); }
function up(tex, src, mip) { gl.bindTexture(gl.TEXTURE_2D, tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); if (mip) gl.generateMipmap(gl.TEXTURE_2D); }
function start() {
  gl = c.getContext('webgl2', { alpha: false, antialias: false }); if (!gl) return c.remove();
  const P = gl.createProgram(); for (const [k, s] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]]) { const x = gl.createShader(k); gl.shaderSource(x, s); gl.compileShader(x); if (!gl.getShaderParameter(x, gl.COMPILE_STATUS)) { console.error(gl.getShaderInfoLog(x)); return c.remove(); } gl.attachShader(P, x); }
  gl.linkProgram(P); gl.useProgram(P); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); const a = gl.getAttribLocation(P, 'p'); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  U = n => gl.getUniformLocation(P, n); U = { back: U('back'), mask: U('mask'), px: U('px'), t: U('t'), asp: U('asp') };
  const T = (min) => { const x = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, x); for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, min], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v); return x; };
  tb = T(gl.LINEAR_MIPMAP_LINEAR); tm = T(gl.LINEAR); size(); t0 = performance.now(); c.classList.add('on'); go();
}
let fr = 0, hf = 0;
function kadr(now) {
  if (!seen) return; raf = requestAnimationFrame(kadr); if (w !== c.clientWidth) size(); fr++;
  if (was && now - was < 400) { ms += now - was; if (++k === 45) { if (ms / k > 22 && q > .45) { q *= .72; dpr = Math.min(1.75, devicePixelRatio || 1) * q; c.width = w * dpr; c.height = h * dpr; } ms = k = 0; } } was = now;
  if (hint && now > hint && !touched) {   // сам показывает, что стекло протирается
    const f = Math.min(1, (now - hint) / 1300), X = q => mk.width * (.20 + .60 * q), Y = q => mk.height * (.775 - .012 * Math.sin(q * 7)); if (hf < 1) { line(X(hf), Y(hf), X(f), Y(f), mk.width * .155); hf = f; }
  }
  if (touched && now - touched > 2600 && !(fr % 3)) { mx.shadowBlur = 0; mx.fillStyle = 'rgba(0,0,0,.022)'; mx.fillRect(0, 0, mk.width, mk.height); if (now - touched > 9000) { mx.fillStyle = 'rgba(0,0,0,.05)'; mx.fillRect(0, 0, mk.width, mk.height); } if (now - touched > 12500) { size(); touched = 0; hint = now + 700; hf = 0; } }   // туман ложится обратно, и надпись проступает снова
  if (fr % 2 && !(touched && now - touched < 400)) return;
  gl.viewport(0, 0, c.width, c.height); gl.activeTexture(gl.TEXTURE0); if (!still && q > .6 && fr % 4 < 2 || fr < 4) { zad(); up(tb, bk, true); } else gl.bindTexture(gl.TEXTURE_2D, tb); gl.activeTexture(gl.TEXTURE1); up(tm, mk);
  gl.uniform1i(U.back, 0); gl.uniform1i(U.mask, 1); gl.uniform2f(U.px, 1 / mk.width, 1 / mk.height); gl.uniform1f(U.t, (now - t0) / 1000); gl.uniform1f(U.asp, w / h); gl.drawArrays(gl.TRIANGLES, 0, 3);
}
const go = () => { cancelAnimationFrame(raf); if (gl) raf = requestAnimationFrame(kadr); };
const at = e => { const r = c.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * mk.width, (e.clientY - r.top) / r.height * mk.height]; };
c.addEventListener('pointerdown', e => { touched = performance.now(); last = at(e); line(...last, last[0] + .1, last[1], mk.width * .115); });
c.addEventListener('pointermove', e => { if (e.pointerType === 'mouse' && !last) last = at(e); if (!last) return; const p = at(e); touched = performance.now(); line(...last, ...p, mk.width * .115); last = p; });
for (const k of ['pointerup', 'pointercancel', 'pointerleave']) c.addEventListener(k, () => { last = null; });
c.addEventListener('webglcontextlost', e => { e.preventDefault(); gl = null; }); c.addEventListener('webglcontextrestored', start);
new IntersectionObserver(([e]) => { seen = e.isIntersecting; if (seen && !img) { img = new Image(); img.onload = start; img.src = c.dataset.svet; } else if (seen) { was = 0; go(); } }).observe(c);
new IntersectionObserver(([e]) => { if (e.isIntersecting && !hint && !still) setTimeout(() => { hint = performance.now(); }, 900); }, { threshold: .7 }).observe(c);
})();
