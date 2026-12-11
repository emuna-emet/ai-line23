// Helper functions for the phone line, kept apart so they can be tested on their own.

const HEB = 'א-ת';

// Cleans text before Yemot reads it aloud.
// Gershayim and geresh inside or after Hebrew words are joined, not turned into spaces,
// so that רש"י is read "רשי" and not "רש י".
export function sanitize(s) {
  return String(s || '')
    .replace(new RegExp(`([${HEB}])["״“”']+([${HEB}])`, 'g'), '$1$2')
    .replace(new RegExp(`([${HEB}])['׳’](?=\\s|$|[.,:;!?])`, 'g'), '$1')
    .replace(/[\\*#_~\[\]()<>"“”‘’'׳״]/g, ' ')
    .replace(/[-–—&|]/g, ' ')
    .replace(/\.+/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

// Brings a phone number to one form: digits only, 972 turned into a leading 0.
export function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('972')) d = '0' + d.slice(3);
  return d;
}

// Reads a list of numbers from ALLOWED_PHONES (separated by commas, spaces or new lines).
export function phoneList(s) {
  return new Set(String(s || '').split(/[\s,;]+/).map(normPhone).filter(Boolean));
}

// Reads JSON from a model's answer, even when it is wrapped in ```json fences or text.
export function parseJson(raw) {
  const t = String(raw || '').replace(/```(?:json)?/gi, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(t.slice(a, b + 1)); } catch { return null; }
}
