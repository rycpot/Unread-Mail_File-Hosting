// Reconnects Proton by itself (background service worker only).
//
// When Proton's session cookie lapses, the extension's API calls fail until
// mail.proton.me is opened again: the web app then renews the session through
// account.proton.me and a couple of redirects. So once a Proton account has
// shown "signed out" for OUTAGE_MS without a break, a pinned mail.proton.me
// tab is opened at the account's inbox and left to follow those redirects:
//
//   - it reaches /u/<n>/inbox: the session is renewed; the accounts are
//     checked again at once and, once they are connected, the tab closes;
//   - it stops on Proton's sign-in page: the session has fully expired and
//     only you can sign in, so a notification says so and nothing is retried;
//   - neither within TIMEOUT_MS: a notification says so, no retry either.
//
// There is one attempt per outage: an account is tried again only after it
// has been connected in between. Whenever the Proton accounts are connected
// again (the app's "signed out" notice is gone), by this tab or by you signing
// in, the tab closes and any notification from here is taken back, so the
// two never disagree. Right after the inbox loads, a check can still fail
// while Proton settles, so "still not connected" is only said if that lasts
// VERIFY_MS.

import { providers } from './providers/index.js';
import { getAccounts, getAllMail } from './storage.js';
import { refreshAccount, updateBadge } from './sync.js';

const OUTAGE_MS = 5 * 60e3;
const TIMEOUT_MS = 2 * 60e3;
const LOGIN_SETTLE_MS = 15e3; // a sign-in page that stays this long is not a redirect
const PICKUP_MS = 6e3; // time for the content script to pass on the renewed session
const VERIFY_MS = 4 * 60e3; // still signed out this long after the inbox loaded: say so
const KEY = 'protonReconnect'; // chrome.storage.local
const ALARM = 'proton-reconnect-timeout';
const NOTIFICATION_ID = 'proton-reconnect';

const INBOX_RE = /^https:\/\/mail\.proton\.me\/u\/\d+\/inbox(?:[/?#]|$)/;

// Proton's sign-in form. mail.proton.me/login#selector=… is not one: it is a
// step of the redirect chain that hands the renewed session to the mail app.
export function isLoginPage(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.hostname === 'account.proton.me') return /^\/(?:login|signin|mail)?(?:\/|$)/i.test(u.pathname);
  if (u.hostname === 'mail.proton.me') return /^\/login(?:\/|$)/i.test(u.pathname) && !u.hash.includes('selector=');
  return false;
}

export const isInbox = (url) => INBOX_RE.test(url ?? '');

// state: { since: { [accountId]: ms }, tried: { [accountId]: true }, tabId,
//          pending: { tabId, ids, startedAt }, cleanup: bool, verifyUntil: ms }
const load = async () => (await chrome.storage.local.get(KEY))[KEY] ?? { since: {}, tried: {} };
const save = (state) => chrome.storage.local.set({ [KEY]: state });

// Runs one step at a time: alarms, mail changes and tab events can overlap.
let queue = Promise.resolve();
const serial = (fn) => (queue = queue.then(fn).catch((e) => console.warn('[proton-reconnect]', e)));

// Called on every check and mail change: tracks how long each Proton account
// has been signed out and starts an attempt once that reaches OUTAGE_MS.
export const checkProtonReconnect = () => serial(async () => {
  const state = await load();
  const now = Date.now();
  if (state.pending && now - state.pending.startedAt > TIMEOUT_MS + 5e3) await finish(state, 'timeout');

  const accounts = Object.values(await getAccounts()).filter((a) => a.provider === 'proton');
  const mail = await getAllMail(accounts.map((a) => a.id));
  const since = {};
  const tried = {};
  for (const a of accounts) {
    if (mail[a.id]?.status !== 'auth') continue; // connected (or another kind of error): outage over
    since[a.id] = state.since?.[a.id] ?? now;
    if (state.tried?.[a.id]) tried[a.id] = true;
  }
  state.since = since;
  state.tried = tried;

  if (!state.pending) {
    if (!Object.keys(since).length) {
      await cleanUp(state); // every Proton account is connected
    } else if (state.verifyUntil && now >= state.verifyUntil) {
      state.verifyUntil = null;
      const names = accounts.filter((a) => since[a.id]).map((a) => a.email).join(', ');
      await notify('Proton Mail is still not connected', `Proton opened your inbox, but ${names} still could not be checked. Click Sign in in Unread Mail.`);
    }
  }

  const due = accounts.filter((a) => since[a.id] && now - since[a.id] >= OUTAGE_MS && !tried[a.id]);
  if (due.length && !state.pending) await start(state, due);
  await save(state);
});

// Proton is connected again: take back the notification and close the tab
// opened for it (unless you are looking at it).
async function cleanUp(state) {
  state.verifyUntil = null;
  if (state.cleanup === false) return; // unset: a tab left by 0.15.15–0.15.17
  state.cleanup = false;
  await chrome.notifications.clear(NOTIFICATION_ID);
  const tab = state.tabId != null ? await chrome.tabs.get(state.tabId).catch(() => null) : null;
  if (tab && !tab.active) {
    await chrome.tabs.remove(tab.id).catch(() => {});
    state.tabId = null;
  }
}

async function start(state, accounts) {
  const url = await providers.proton.inboxUrl(accounts[0]);
  let tab = state.tabId != null ? await chrome.tabs.get(state.tabId).catch(() => null) : null;
  try {
    if (tab) {
      tab = await chrome.tabs.update(tab.id, { url, pinned: true });
    } else {
      const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      tab = await chrome.tabs.create({ url, pinned: true, active: false, ...(win && { windowId: win.id }) });
    }
  } catch (e) {
    // No Chrome window open right now: try again at the next check.
    console.warn('[proton-reconnect] could not open mail.proton.me:', e.message);
    return;
  }
  console.info('[proton-reconnect] opened', url, 'for', accounts.map((a) => a.email).join(', '));
  for (const a of accounts) state.tried[a.id] = true;
  state.tabId = tab.id;
  state.pending = { tabId: tab.id, ids: accounts.map((a) => a.id), startedAt: Date.now() };
  state.cleanup = true;
  state.verifyUntil = null;
  chrome.alarms.create(ALARM, { when: Date.now() + TIMEOUT_MS });
}

// result: 'connected' | 'login' | 'timeout' | 'closed'
async function finish(state, result) {
  const { ids = [] } = state.pending ?? {};
  state.pending = null;
  chrome.alarms.clear(ALARM);
  console.info('[proton-reconnect] result:', result);
  if (result === 'login') {
    await notify('Proton Mail needs you to sign in', 'Your Proton session has fully expired. Sign in on the pinned Proton tab and Unread Mail reconnects by itself.');
  } else if (result === 'timeout') {
    await notify('Proton Mail did not reconnect', 'The pinned Proton tab did not reach your inbox within 2 minutes. Check that tab, then click Sign in in Unread Mail.');
  }
  return ids;
}

async function notify(title, message) {
  await chrome.notifications.clear(NOTIFICATION_ID);
  await chrome.notifications.create(NOTIFICATION_ID, {
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/providers/proton.png'),
    title,
    message,
    priority: 2,
    requireInteraction: true,
  });
}

// The tab reached the inbox: the session is renewed. Give the content script
// a moment to pass on the session entry, then check the accounts again. The
// check's result (stored mail status) is what checkProtonReconnect then acts
// on: connected closes the tab; still signed out gets VERIFY_MS more, in which
// every regular check can still clear it, before a notification says so.
async function connected(ids) {
  await serial(async () => {
    const state = await load();
    state.verifyUntil = Date.now() + VERIFY_MS;
    await save(state);
  });
  await new Promise((r) => setTimeout(r, PICKUP_MS));
  const accounts = await getAccounts();
  await Promise.all(ids.filter((id) => accounts[id]).map((id) => refreshAccount(accounts[id])));
  await updateBadge();
  await checkProtonReconnect();
}

export function onProtonTabUpdated(tabId, change, tab) {
  if (!change.url && change.status !== 'complete') return;
  serial(async () => {
    const state = await load();
    if (state.pending?.tabId !== tabId) return;
    const url = change.url ?? tab.url;
    if (isInbox(url) && tab.status === 'complete') {
      const ids = await finish(state, 'connected');
      await save(state);
      connected(ids).catch((e) => console.warn('[proton-reconnect]', e));
    } else if (isLoginPage(url) && tab.status === 'complete') {
      const startedAt = state.pending.startedAt;
      // Only if the tab stays there: a sign-in page can flash by on the way.
      setTimeout(() => serial(async () => {
        const s = await load();
        const t = await chrome.tabs.get(tabId).catch(() => null);
        if (s.pending?.tabId !== tabId || s.pending.startedAt !== startedAt || !t || !isLoginPage(t.url)) return;
        await finish(s, 'login');
        await save(s);
      }), LOGIN_SETTLE_MS);
    }
  });
}

export function onProtonTabRemoved(tabId) {
  serial(async () => {
    const state = await load();
    if (state.tabId !== tabId) return;
    state.tabId = null;
    // Closed by you before it finished: stop quietly.
    if (state.pending?.tabId === tabId) await finish(state, 'closed');
    await save(state);
  });
}

export const isProtonReconnectAlarm = (name) => name === ALARM;

export function onProtonReconnectTimeout() {
  serial(async () => {
    const state = await load();
    if (!state.pending) return;
    const t = await chrome.tabs.get(state.pending.tabId).catch(() => null);
    if (t && isInbox(t.url)) {
      const ids = await finish(state, 'connected');
      await save(state);
      connected(ids).catch((e) => console.warn('[proton-reconnect]', e));
      return;
    }
    await finish(state, t && isLoginPage(t.url) ? 'login' : 'timeout');
    await save(state);
  });
}

export const isProtonReconnectNotification = (id) => id === NOTIFICATION_ID;

// Clicking the notification shows the Proton tab (where you can sign in).
export async function showProtonTab() {
  await chrome.notifications.clear(NOTIFICATION_ID);
  const { tabId } = await load();
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : null;
  if (!tab) return false;
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  return true;
}
