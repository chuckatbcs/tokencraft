const CONDITIONS = ["request-id", "trace-id", "service", "instance", "level", "event", "min-status", "contains", "excludes"];
const BUCKETS = 20;
const HOUR = 3600000;
const clock = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", fractionalSecondDigits: 3,
});
const at = (ms) => clock.format(ms);

export function requestTimingRows(milestones) {
  const ordered = [...milestones].sort((a, b) => a.at - b.at);
  return ordered.map(({ label, at: stamp }) => {
    const elapsed = stamp - ordered[0].at;
    const duration = elapsed < 1000 ? elapsed + " ms" : (elapsed / 1000).toFixed(3) + " s";
    return [label, at(stamp), duration];
  });
}

function localInputTime(ms) {
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

export function createLogExplorer({ el, node, displayTable, scope }) {
  let visible = false;
  let currentScope;
  let pending;
  let query;
  let cursor;
  let logWindow;
  let sources = [];

  function controls() {
    const context = scope();
    const scoped = Boolean(context?.has("scope"));
    const custom = el("log-range").value === "custom";
    for (const label of document.querySelectorAll(".log-custom")) {
      label.hidden = !custom;
      label.querySelector("input").required = custom;
    }
    el("log-search").disabled = !context || Boolean(pending);
    el("log-older").disabled = Boolean(pending);
    el("log-request-id").required = scoped;
    el("log-trace-id").disabled = scoped || Boolean(el("log-request-id").value.trim());
  }

  function clearResults() {
    el("log-results").hidden = true;
    el("log-timeline-panel").hidden = true;
    el("log-timing-panel").hidden = true;
    el("log-window").hidden = true;
    el("log-coverage").hidden = true;
    el("log-older").hidden = true;
    el("log-entries").replaceChildren();
    el("log-timeline").replaceChildren();
    el("log-timing").replaceChildren();
    el("log-coverage").replaceChildren();
  }

  function suggestions() {
    const service = el("log-service").value;
    for (const key of ["service", "instance"]) {
      const values = sources.filter((source) => key === "service" || !service || source.service === service)
        .map((source) => source[key]);
      el("log-" + key + "s").replaceChildren(...[...new Set(values)].sort().map(value => new Option(value, value)));
    }
  }

  function timeline(entries, milestones) {
    const points = [...entries, ...milestones];
    const panel = el("log-timeline-panel");
    panel.hidden = !points.length;
    if (!points.length) return;
    const first = Math.min(...points.map(point => point.at));
    const last = Math.max(...points.map(point => point.at));
    const spread = Math.max(last - first, 1);
    const lanes = new Map();
    if (milestones.length) {
      lanes.set("Request lifecycle", milestones.map(item => ({ ...item, description: item.label })));
    }
    entries.forEach((item, index) => {
      const key = item.service + " / " + item.instance;
      if (!lanes.has(key)) lanes.set(key, []);
      lanes.get(key).push({ ...item, index, description: [item.level, item.event || item.message].filter(Boolean).join(" · ") });
    });
    const grid = el("log-timeline");
    grid.replaceChildren();
    el("log-timeline-range").textContent = first === last ? at(first) : at(first) + " – " + at(last);
    for (const [name, items] of lanes) {
      const row = node("div", null, "log-lane");
      row.append(node("span", name, "log-lane-name"));
      const buckets = Array.from({ length: BUCKETS }, () => []);
      for (const item of items) {
        const bin = Math.min(BUCKETS - 1, Math.floor((item.at - first) * BUCKETS / spread));
        buckets[bin].push(item);
      }
      const track = node("div", null, "log-track");
      for (const bucket of buckets) {
        const cell = node("div", null, "log-bucket");
        if (bucket.length) {
          const marker = node("button", String(bucket.length), "log-marker");
          marker.type = "button";
          marker.dataset.level = bucket.some(item => ["ERROR", "FATAL"].includes(item.level)) ? "error"
            : bucket.some(item => item.level === "WARN") ? "warn" : "info";
          const labels = bucket.slice(0, 3).map(item => at(item.at) + " · " + item.description);
          marker.title = labels.join("\n") + (bucket.length > 3 ? "\n…" : "");
          marker.setAttribute("aria-label", name + ", " + bucket.length + " events at " + at(bucket[0].at));
          marker.addEventListener("click", () => {
            el("log-point-detail").textContent = name + " · " + labels.join(" | ")
              + (bucket.length > 3 ? " | " + (bucket.length - 3) + " more" : "");
            const entry = bucket[0].index;
            if (entry !== undefined) {
              const target = el("log-entry-" + entry);
              target.scrollIntoView({ block: "nearest" });
              target.focus({ preventScroll: true });
            }
          });
          cell.append(marker);
        }
        track.append(cell);
      }
      row.append(track);
      grid.append(row);
    }
    const detail = node("p", null, "caption log-point-detail");
    detail.id = "log-point-detail";
    detail.setAttribute("role", "status");
    grid.append(detail);
  }

  function render(result) {
    const { entries, milestones, coverage, configured } = result;
    const selectedSource = query.has("service") || query.has("instance");
    if (!selectedSource) {
      sources = coverage;
      suggestions();
    }
    cursor = result.next_before;
    el("log-older").hidden = !cursor;
    el("log-results").hidden = !configured;
    el("log-status").textContent = !configured ? "No log sources are configured for this cell."
      : coverage.length === 0 ? "No configured sources match the service and instance filters."
      : result.trace_id ? "Correlated execution trace " + result.trace_id + "."
      : query.has("request_id") ? "Searching by exact request ID. Execution trace correlation is unavailable."
      : "";
    el("log-match-count").textContent = entries.length === 1 ? "1 entry on this page" : entries.length + " entries on this page";
    const notices = coverage.flatMap(source => {
      const details = [];
      if (source.state === "unavailable") details.push("source unavailable");
      if (source.state === "bounded") details.push("only the last 2 MiB searched");
      if (source.skipped) details.push(source.skipped + " unsupported or invalid records skipped");
      return details.length ? [node("li", source.service + " / " + source.instance + " · " + details.join(" · "))] : [];
    });
    el("log-coverage").replaceChildren(...notices);
    el("log-coverage").hidden = !notices.length;
    el("log-window").hidden = false;
    el("log-window").textContent = "Log window · " + at(logWindow.from) + " – " + at(logWindow.to)
      + (logWindow.limited ? " · Limited to the latest seven days of this request window" : "");
    el("log-timing-panel").hidden = !milestones.length;
    displayTable("log-timing", ["Stage", "Time", "Since admission"], requestTimingRows(milestones), "No recorded timing.");
    displayTable("log-entries", ["Time", "Service / instance", "Level", "Event", "Message", "HTTP", "Correlation"],
      entries.map((entry, index) => {
        const message = node("span", entry.message, "log-message");
        message.id = "log-entry-" + index;
        message.tabIndex = -1;
        const correlation = node("div", null, "log-correlation");
        for (const id of [entry.request_id, entry.trace_id].filter(Boolean)) correlation.append(node("code", id));
        return [at(entry.at), entry.service + " / " + entry.instance, entry.level ?? "—", entry.event ?? "—",
          message, [entry.http_status, entry.elapsed_ms == null ? null : entry.elapsed_ms + " ms"].filter(part => part != null).join(" · ") || "—", correlation];
      }), "No matching entries in the available sources and time range.");
    const visibleMilestones = milestones.filter(({ at: stamp }) => logWindow.from <= stamp && stamp <= logWindow.to);
    timeline(entries, entries.length ? visibleMilestones : milestones);
  }

  async function search(older = false) {
    if (!visible || !scope()) return;
    pending?.abort();
    pending = undefined;
    if (!older) {
      clearResults();
      cursor = null;
      if (!el("log-form").checkValidity()) {
        el("log-status").textContent = scope().has("scope") ? "Enter a request ID to search logs within this scope." : "Check the log filters.";
        controls();
        return;
      }
      query = scope();
      const range = el("log-range").value;
      if (range !== "auto") {
        const to = range === "custom" ? Date.parse(el("log-to").value) : Date.now();
        const from = range === "custom" ? Date.parse(el("log-from").value) : to - Number(range) * HOUR;
        if (!(to > from && to - from <= 168 * HOUR)) {
          el("log-status").textContent = "Choose a time range of up to seven days.";
          controls();
          return;
        }
        query.set("from", from);
        query.set("to", to);
      }
      for (const field of CONDITIONS) {
        const input = el("log-" + field);
        if (!input.disabled && input.value.trim()) query.set(field.replaceAll("-", "_"), input.value.trim());
      }
    }
    const parameters = new URLSearchParams(query);
    if (older) {
      parameters.set("before", cursor);
      parameters.set("from", logWindow.from);
      parameters.set("to", logWindow.to);
    }
    const controller = new AbortController();
    pending = controller;
    controls();
    el("log-status").textContent = "Searching logs…";
    try {
      const response = await fetch("/api/logs?" + parameters, { cache: "no-store", signal: controller.signal });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error({
          log_request_not_found: "The request was not found in this scope.",
          log_request_lookup_unavailable: "The request lookup source is unavailable.",
          log_search_busy: "Log search is busy. Try again.",
        }[error.error] ?? "Log search returned HTTP " + response.status + ".");
      }
      const result = await response.json();
      if (!controller.signal.aborted) {
        if (!older) logWindow = result.window;
        render(result);
        if (older) el("log-results-title").focus({ preventScroll: true });
      }
    } catch (error) {
      if (!controller.signal.aborted) el("log-status").textContent = error.message;
    } finally {
      if (pending === controller) {
        pending = undefined;
        controls();
      }
    }
  }

  function syncScope() {
    controls();
    const next = scope()?.toString();
    if (!visible || next === currentScope) return;
    currentScope = next;
    sources = [];
    suggestions();
    void search();
  }

  el("log-form").addEventListener("submit", event => { event.preventDefault(); void search(); });
  el("log-clear").addEventListener("click", () => {
    el("log-form").reset();
    controls();
    void search();
  });
  el("log-request-id").addEventListener("input", controls);
  el("log-range").addEventListener("change", () => {
    if (el("log-range").value === "custom" && !el("log-from").value) {
      const now = Date.now();
      el("log-from").value = localInputTime(now - HOUR);
      el("log-to").value = localInputTime(now + 60000);
    }
    controls();
  });
  el("log-service").addEventListener("input", suggestions);
  el("log-older").addEventListener("click", () => { if (cursor) void search(true); });

  return {
    syncScope,
    setVisible(active) {
      visible = active;
      if (active) syncScope();
      else {
        pending?.abort();
        pending = undefined;
        currentScope = undefined;
        clearResults();
      }
    },
    pivot(record) {
      el("log-form").reset();
      el("log-request-id").value = record.request_id;
      controls();
    },
  };
}
