const MINUTE = 60_000;
const LIMIT = 40;
const PAUSE = 3 * MINUTE;
const KEY = "lta:gate";
const REFUSED = /\bLTA (401|403|429)\b/;
const LOCAL_PAUSE = 20_000;

function makeLtaGate({ store, now = () => Date.now(), limit = LIMIT, pause = PAUSE, log = console }) {
  let localUntil = 0;

  async function take() {
    const at = now();
    if (at < localUntil) return false;
    let allowed = false;
    let used = 0;
    await store().child(KEY).transaction((current) => {
      allowed = false;
      const state = current ?? {};
      if ((state.until ?? 0) > at) return current === null ? null : undefined;
      const bucket = Math.floor(at / MINUTE);
      used = state.b === bucket ? state.n : 0;
      if (used >= limit) return current === null ? null : undefined;
      allowed = true;
      return { ...state, b: bucket, n: used + 1, createdAt: at };
    });
    if (!allowed) {
      localUntil = at + LOCAL_PAUSE;
      log.warn?.("aiLink LTA gate closed");
    } else if ((used + 1) % 10 === 0) {
      log.info?.(`aiLink LTA reads this minute ${used + 1}`);
    }
    return allowed;
  }

  async function refused() {
    const at = now();
    localUntil = at + pause;
    await store().child(KEY).transaction((current) => ({ ...(current ?? {}), until: at + pause, createdAt: at }));
    log.warn?.("aiLink LTA refused, connector reads paused");
  }

  async function guard(read) {
    let open = false;
    try {
      open = await take();
    } catch {
      open = false;
    }
    if (!open) {
      const error = new Error("LTA busy");
      error.busy = true;
      throw error;
    }
    try {
      return await read();
    } catch (error) {
      if (REFUSED.test(String(error?.message))) await refused().catch(() => {});
      throw error;
    }
  }

  function fetcher(read = fetch) {
    return (url, init) => guard(async () => {
      const response = await read(url, init);
      if ([401, 403, 429].includes(response.status)) throw new Error(`LTA ${response.status}`);
      return response;
    });
  }

  return { take, refused, guard, fetcher };
}

module.exports = { makeLtaGate, LIMIT, PAUSE };
