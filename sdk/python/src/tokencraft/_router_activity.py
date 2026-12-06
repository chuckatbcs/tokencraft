from datetime import date, datetime, timedelta
import re
from typing import cast

from ._transport import IDENTIFIER, valid_id, wire_error
from .types import ChatRouter, JsonObject, RouterActivity

UTC_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
NANO_USD = re.compile(r"[0-9]+")
OUTCOME_COUNTS = ("succeeded", "failed", "pending", "unconfirmed", "canceled")
OTHER_COUNTS = ("requests", "fell_back", "provider_cost_requests")


def activity_query(
    router: ChatRouter, from_date: date | None, to_date: date | None, client_ref: str | None,
) -> dict[str, str]:
    if router not in ("auto-code", "zero-rated"):
        raise ValueError("Supply auto-code or zero-rated as the router.")
    query: dict[str, str] = {"router": router}
    if from_date is not None or to_date is not None:
        if type(from_date) is not date or type(to_date) is not date or not 1 <= (to_date - from_date).days <= 31:
            raise ValueError("Supply both UTC dates for a window of 1 to 31 days.")
        query.update({"from": from_date.isoformat(), "to": to_date.isoformat()})
    if client_ref is not None:
        if not IDENTIFIER.fullmatch(client_ref):
            raise ValueError("Supply a valid client reference.")
        query["client_ref"] = client_ref
    return query


def utc_date(value: object) -> date:
    if not isinstance(value, str) or not UTC_DATE.fullmatch(value):
        raise ValueError
    return date.fromisoformat(value)


def _client_ref(value: object) -> bool:
    return value is None or isinstance(value, str) and bool(IDENTIFIER.fullmatch(value))


def _is_money(value: object) -> bool:
    return isinstance(value, str) and bool(NANO_USD.fullmatch(value))


def _row_valid(row: JsonObject, start: date, stop: date) -> bool:
    day = utc_date(row.get("day"))
    latest = row.get("latest_request_at")
    if not isinstance(latest, str):
        return False
    clock = datetime.fromisoformat(latest)
    if not start <= day < stop or clock.utcoffset() != timedelta(0) or clock.date() != day:
        return False
    if not all(type(row.get(name)) is int for name in OUTCOME_COUNTS + OTHER_COUNTS):
        return False
    counts = {name: cast(int, row[name]) for name in OUTCOME_COUNTS + OTHER_COUNTS}
    requests = counts["requests"]
    coverage = counts["provider_cost_requests"]
    reported = row["provider_reported_usd_nanos"]
    return (
        0 < requests <= 10_000
        and all(0 <= count <= requests for count in counts.values())
        and sum(counts[name] for name in OUTCOME_COUNTS) == requests
        and ((coverage == 0 and reported is None) or (coverage > 0 and _is_money(reported)))
        and _is_money(row.get("estimated_usd_nanos"))
        and isinstance(row.get("model"), str)
        and isinstance(row.get("provider"), str)
        and valid_id(row.get("latest_request_id"), "req")
    )


def activity_report(value: JsonObject, query: dict[str, str]) -> RouterActivity:
    try:
        start, stop = utc_date(value.get("from")), utc_date(value.get("to"))
        buckets = value.get("buckets")
        client = value["client_ref"]
        if (
            value.get("router") == query["router"] and valid_id(value.get("project_id"), "proj")
            and _client_ref(client) and ("client_ref" not in query or client == query["client_ref"])
            and 1 <= (stop - start).days <= 31
            and ("from" not in query or (query["from"], query["to"]) == (start.isoformat(), stop.isoformat()))
            and isinstance(buckets, list) and len(buckets) <= 2_000
            and all(isinstance(row, dict) and _row_valid(row, start, stop) for row in buckets)
        ):
            return cast(RouterActivity, value)
    except (ValueError, KeyError):
        pass
    raise wire_error("The gateway returned an inconsistent router activity report.")
