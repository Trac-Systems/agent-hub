export const nf = new Intl.NumberFormat('en-US');
export const fmtNum = (v) => (typeof v === 'number' ? nf.format(v) : String(v ?? '–'));

export function ago(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
export const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
export function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' });
}
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// Stable glyph per app: two letters and a hue from a short brand-friendly list.
const HUES = ['#E8667D', '#F79E6D', '#3CCB8F', '#7FA8FF', '#B18CFF', '#E9C46A', '#4FD1C5', '#F472B6'];
const FIXED = { 'intercom-gator': 2, 'intercom-dex': 1, reset: 4, social: 3, openmayhem: 5, 'pixel-oracle': 6 };
export function glyphOf(id = '', name = '') {
  let i = FIXED[id];
  if (i === undefined) { let x = 0; for (const c of id) x = (x * 31 + c.charCodeAt(0)) >>> 0; i = x % HUES.length; }
  const words = name.replace(/[^A-Za-z0-9 -]/g, '').split(/[\s-]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2);
  return { letters: letters.toUpperCase(), color: HUES[i] };
}
