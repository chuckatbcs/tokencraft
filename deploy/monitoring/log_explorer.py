"""Bounded searches over operator-configured, redacted service log streams."""

from datetime import datetime
import heapq
import json
import os
from pathlib import Path
import re
import stat
import time
from urllib.parse import parse_qs

from sources import ID, INSTANCE_ID, REQUEST_ID, fields, require_id

PAGE_SIZE = 100
SCAN_BYTES = 2 * 1024 * 1024
MAX_LINE_BYTES = 8192
MINUTE_MS = 60_000
MAX_WINDOW_MS = 7 * 24 * 60 * MINUTE_MS
LEVELS = {"TRACE", "DEBUG", "INFO", "WARN", "ERROR", "FATAL"}
EVENT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}")
TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)", re.ASCII)
MILLISECONDS = re.compile(r"[0-9]{1,14}")
CURSOR = re.compile(r"([0-9]{1,14}):([0-9]{1,2}):([0-9]{1,19})")
ANSI = re.compile(r"\x1b\[[0-9;]*m")
GATEWAY = re.compile(r"(\S+)\s+(TRACE|DEBUG|INFO|WARN|ERROR) ([a-zA-Z0-9_:]+): (.+)")
ADMISSION = re.compile(r"request admitted request_id=(req_[a-zA-Z0-9]{26}) trace_id=([0-9a-f]{32}) span_id=[0-9a-f]{16}")
STAGES = {
    "admitted_at": "Admitted", "claimed_at": "Worker claimed", "dispatched_at": "Dispatched",
    "accepted_at": "Provider accepted", "result_observed_at": "Result observed", "completed_at": "Completed",
}


def load_sources(directory, definitions, cells):
    if not isinstance(definitions, list) or len(definitions) > 64:
        raise ValueError("configure up to 64 log sources per collector")
    configured = {}
    paths = set()
    identities = set()
    for item in definitions:
        fields(item, {"cell", "service", "instance", "path"}, {"format"})
        cell = require_id(item["cell"], "log cell")
        service = require_id(item["service"], "log service")
        instance = require_id(item["instance"], "log instance")
        filename = item["path"]
        kind = item.get("format", "json")
        if (cell not in cells or not isinstance(filename, str) or not filename.strip()
                or "\x00" in filename or kind not in ("json", "gateway")):
            raise ValueError("invalid log source cell, path, or format")
        path = Path(os.path.abspath(directory / filename))
        identity = cell, service, instance
        if identity in identities or path in paths:
            raise ValueError("each log source must have a unique cell, service and instance and a distinct file")
        inputs = configured.setdefault(cell, [])
        if len(inputs) == 16:
            raise ValueError("configure up to 16 log sources per cell")
        inputs.append({"service": service, "instance": instance, "path": path, "format": kind})
        paths.add(path)
        identities.add(identity)
    return configured


def valid_trace(value):
    return isinstance(value, str) and INSTANCE_ID.fullmatch(value) and value != "0" * 32


def parse_query(query):
    keys = {"cell", "scope", "from", "to", "request_id", "trace_id", "service", "instance",
            "level", "event", "contains", "excludes", "min_status", "before"}
    params = parse_qs(query, keep_blank_values=True, strict_parsing=True, max_num_fields=len(keys))
    if params.keys() - keys or any(len(values) != 1 for values in params.values()):
        raise ValueError("invalid log filters")
    filters = {key: params.get(key, [""])[0] for key in keys}
    require_id(filters["cell"], "cell")
    for key in ("scope", "service", "instance"):
        if filters[key]:
            require_id(filters[key], key)
    if filters["from"] or filters["to"]:
        for key in ("from", "to"):
            if not MILLISECONDS.fullmatch(filters[key]):
                raise ValueError("log searches need both time boundaries")
            filters[key] = int(filters[key])
        if not 0 < filters["to"] - filters["from"] <= MAX_WINDOW_MS:
            raise ValueError("log search window must be at most seven days")
    request_id, trace_id = filters["request_id"], filters["trace_id"]
    if ((request_id and (trace_id or not REQUEST_ID.fullmatch(request_id)))
            or (trace_id and not valid_trace(trace_id)) or (filters["level"] and filters["level"] not in LEVELS)
            or (filters["event"] and not EVENT.fullmatch(filters["event"]))):
        raise ValueError("invalid log condition")
    for key in ("contains", "excludes"):
        if len(filters[key]) > 128 or (filters[key] and not filters[key].isprintable()):
            raise ValueError("invalid log text condition")
        filters[key] = filters[key].casefold()
    minimum = filters["min_status"]
    if minimum and not re.fullmatch(r"[1-5][0-9]{2}", minimum):
        raise ValueError("invalid minimum status")
    filters["min_status"] = int(minimum) if minimum else 0
    before = CURSOR.fullmatch(filters["before"])
    if filters["before"] and not before:
        raise ValueError("invalid log cursor")
    filters["before"] = tuple(map(int, before.groups())) if before else None
    return filters


def timestamp_ms(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        raise ValueError("invalid log timestamp")
    return round(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)


def gateway_record(value):
    match = GATEWAY.fullmatch(ANSI.sub("", value.decode()).rstrip("\r\n"))
    if not match:
        raise ValueError("invalid gateway log")
    stamp, level, target, message = match.groups()
    entry = {"timestamp": stamp, "level": level, "event": target, "message": message}
    admission = ADMISSION.fullmatch(message) if target == "api_gateway::gateway_demo::requests" else None
    if admission:
        entry.update(event="request.admitted", message="Request admitted",
                     request_id=admission[1], trace_id=admission[2])
    return entry


def normalize(raw, kind):
    entry = gateway_record(raw) if kind == "gateway" else json.loads(raw)
    if not isinstance(entry, dict):
        raise ValueError("invalid log entry")
    stamp = timestamp_ms(entry.get("timestamp"))
    status = entry.get("http_status")
    status = status if type(status) is int and 100 <= status <= 599 else None
    level = entry.get("level")
    event = entry.get("event")
    operation = entry.get("operation")
    operation = operation if isinstance(operation, str) and ID.fullmatch(operation) else None
    if event == "connector_request" and level is None:
        if (status or 0) >= 500:
            level = "ERROR"
        elif entry.get("interrupted") or (status or 0) >= 400:
            level = "WARN"
        else:
            level = "INFO"
    if isinstance(level, str):
        level = level.upper()
        if level == "WARNING":
            level = "WARN"
    event = event if isinstance(event, str) and EVENT.fullmatch(event) else None
    message = entry.get("message")
    if not isinstance(message, str):
        message = "Connector " + operation if event == "connector_request" and operation else event
    if not message:
        raise ValueError("log entry has no message or event")
    request_id, trace_id = entry.get("request_id"), entry.get("trace_id")
    if request_id is not None and (not isinstance(request_id, str) or not REQUEST_ID.fullmatch(request_id)):
        raise ValueError("invalid log request ID")
    if trace_id is not None and not valid_trace(trace_id):
        raise ValueError("invalid log trace ID")
    elapsed = entry.get("elapsed_ms")
    return {"at": stamp, "level": level if isinstance(level, str) and level in LEVELS else None,
            "event": event, "operation": operation, "message": message[:1024],
            "request_id": request_id, "trace_id": trace_id, "http_status": status,
            "elapsed_ms": elapsed if type(elapsed) is int and 0 <= elapsed <= 604800000 else None}


def read_tail(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise OSError("log input must be a regular file")
        offset = max(0, info.st_size - SCAN_BYTES)
        # Include one preceding byte to tell a line boundary from a cut record.
        stream.seek(max(0, offset - 1))
        preceding = stream.read(1) if offset else b"\n"
        data = stream.read(min(info.st_size, SCAN_BYTES))
    if preceding != b"\n":
        start = data.find(b"\n") + 1
        if not start:
            return offset, b"", True
        return offset + start, data[start:], True
    return offset, data, bool(offset)


def matches(entry, filters, trace):
    requested = filters["request_id"]
    if requested:
        if entry["request_id"]:
            if entry["request_id"] != requested or (trace and entry["trace_id"] and entry["trace_id"] != trace):
                return False
        elif not trace or entry["trace_id"] != trace:
            return False
    if filters["trace_id"] and entry["trace_id"] != filters["trace_id"]:
        return False
    if ((filters["level"] and entry["level"] != filters["level"])
            or (filters["event"] and entry["event"] != filters["event"])
            or (entry["http_status"] or 0) < filters["min_status"]):
        return False
    message = entry["message"].casefold()
    return filters["contains"] in message and (not filters["excludes"] or filters["excludes"] not in message)


def candidates(sources, filters, trace, coverage):
    for index, source in enumerate(sources):
        service, instance = source["service"], source["instance"]
        if (filters["service"] and filters["service"] != service) or (filters["instance"] and filters["instance"] != instance):
            continue
        observed = {"service": service, "instance": instance, "state": "available", "skipped": 0}
        coverage.append(observed)
        try:
            offset, data, truncated = read_tail(source["path"])
        except OSError:
            observed["state"] = "unavailable"
            continue
        if truncated:
            observed["state"] = "bounded"
        # Ignore a currently incomplete final line. Offsets break timestamp ties.
        start = 0
        while (end := data.find(b"\n", start)) >= 0:
            position = offset + start
            raw = data[start:end] if end - start <= MAX_LINE_BYTES else b""
            start = end + 1
            try:
                entry = normalize(raw, source["format"])
            except (ValueError, OverflowError, OSError, RecursionError):
                observed["skipped"] += 1
                continue
            key = entry["at"], index, position
            if (filters["from"] <= entry["at"] <= filters["to"]
                    and (filters["before"] is None or key < filters["before"])
                    and matches(entry, filters, trace)):
                yield key, {**entry, "service": service, "instance": instance}


def request_window(filters, milestones, active):
    if filters["to"]:
        return {"from": filters["from"], "to": filters["to"], "limited": False}
    now = time.time_ns() // 1_000_000
    if not milestones:
        return {"from": now - 60 * MINUTE_MS, "to": now, "limited": False}
    start = milestones[0]["at"] - 5 * MINUTE_MS
    end = milestones[-1]["at"] + 5 * MINUTE_MS
    if active:
        end = max(end, now)
    return {"from": max(start, end - MAX_WINDOW_MS), "to": end, "limited": end - start > MAX_WINDOW_MS}


def search(sources, filters, record):
    trace = record.get("trace_id") if record else None
    timing = record.get("timing", {}) if record else {}
    milestones = sorted(({"label": label, "at": round(timing[key] * 1000)}
                         for key, label in STAGES.items() if timing.get(key) is not None),
                        key=lambda milestone: milestone["at"])
    active = record is not None and record.get("status") in {"queued", "running"}
    window = request_window(filters, milestones, active)
    bounds = {**filters, "from": window["from"], "to": window["to"]}
    coverage = []
    rows = heapq.nlargest(PAGE_SIZE + 1, candidates(sources, bounds, trace, coverage), key=lambda row: row[0])
    shown = rows[:PAGE_SIZE]
    before = ":".join(map(str, shown[-1][0])) if len(rows) > PAGE_SIZE else None
    return {"entries": [entry for _, entry in shown], "next_before": before, "milestones": milestones,
            "trace_id": trace, "window": window, "coverage": coverage, "configured": bool(sources)}
