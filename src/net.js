// Tells "the internet is down" apart from "this one mail server failed", so a
// lost connection shows one offline notice instead of an error per account.
// Only asked after a refresh fails; one answer is shared for a few seconds so
// that every account failing together costs a single check.

const PROBE_URL = 'https://www.gstatic.com/generate_204';
const PROBE_TIMEOUT_MS = 6000;
const REUSE_MS = 10e3;

let last = null; // { at, online }
let running = null;

async function probe() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
  try {
    // Any answer at all (even an opaque one) means there is a connection.
    await fetch(PROBE_URL, { mode: 'no-cors', cache: 'no-store', signal: ctrl.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function isOnline() {
  if (last && Date.now() - last.at < REUSE_MS) return last.online;
  if (!running) {
    running = probe().then((online) => {
      last = { at: Date.now(), online };
      return online;
    }).finally(() => { running = null; });
  }
  return running;
}
