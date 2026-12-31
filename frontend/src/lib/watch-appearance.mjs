// Revalidate an open view without navigation or overlapping requests. A background
// tab catches up when shown. Keep the last good appearance during transient outages.
export function watchAppearance(read, immediate = false) {
  let pending, timer, stopped = false, failures = 0;
  function pause() {
    clearTimeout(timer);
    pending?.abort();
    pending = null;
  }
  function schedule() {
    clearTimeout(timer);
    if (!stopped && !document.hidden) {
      timer = setTimeout(check, Math.min(120000, 15000 * 2 ** failures) + Math.random() * 2000);
    }
  }
  async function check() {
    if (stopped || pending || document.hidden) return;
    const request = pending = new AbortController();
    const deadline = setTimeout(() => request.abort(), 10000);
    try {
      await read(request.signal);
      failures = 0;
    } catch {
      if (pending === request) failures = Math.min(3, failures + 1);
    } finally {
      clearTimeout(deadline);
      if (pending === request) {
        pending = null;
        schedule();
      }
    }
  }
  function resume() {
    if (document.hidden) pause();
    else void check();
  }
  function restore(event) { if (event.persisted) resume(); }
  window.addEventListener("focus", resume);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", restore);
  document.addEventListener("visibilitychange", resume);
  if (immediate) resume();
  else schedule();
  return () => {
    stopped = true;
    pause();
    window.removeEventListener("focus", resume);
    window.removeEventListener("pagehide", pause);
    window.removeEventListener("pageshow", restore);
    document.removeEventListener("visibilitychange", resume);
  };
}
