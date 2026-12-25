// Фильм: сразу без звука, по касанию сначала и со звуком. Грузится после того, как страница уже видна.
(() => {
const v = document.querySelector('video'), b = document.querySelector('#zvuk'), T = JSON.parse(b.dataset.slova), quiet = matchMedia('(prefers-reduced-motion: reduce)').matches; v.controls = false; b.hidden = false;
const say = k => { b.textContent = T[k]; b.dataset.k = k; };
const go = () => { v.muted = true; v.play().then(() => say('zvuk')).catch(() => say('smotret')); };
if (quiet) say('smotret'); else { say('zvuk'); document.readyState === 'complete' ? go() : addEventListener('load', go, { once: true }); }
const loud = () => { if (b.dataset.k === 'tiho') { v.muted = true; say('zvuk'); return; } v.currentTime = 0; v.muted = false; v.play().then(() => say('tiho')).catch(() => {}); };
b.addEventListener('click', loud); v.addEventListener('click', loud); v.addEventListener('ended', () => say('eshchyo'));
const k = document.querySelector('#kopiya'), a = document.querySelector('#abzac');
const napryamuyu = s => { const x = document.createElement('textarea'); x.value = s; x.readOnly = true; x.style.cssText = 'position:fixed;top:0;opacity:0;font-size:16px'; document.body.append(x); x.select(); x.setSelectionRange(0, s.length); let ok = false; try { ok = document.execCommand('copy'); } catch {} x.remove(); return ok; };
k.addEventListener('click', async () => {
  const s = a.textContent.trim(); let ok = napryamuyu(s); if (!ok) try { await navigator.clipboard.writeText(s); ok = true; } catch {}
  if (!ok) { document.querySelector('details').open = true; const r = document.createRange(); r.selectNodeContents(a); getSelection().removeAllRanges(); getSelection().addRange(r); }   // не вышло: абзац открыт и выделен
  const was = k.dataset.bylo ||= k.textContent; k.textContent = ok ? k.dataset.gotovo : k.dataset.sam; setTimeout(() => { k.textContent = was; }, 2600);
});
})();
