import http.client
from typing import cast

from ._transport import IDENTIFIER, read_json, tool_results_truncated, valid_id, wire_error
from .errors import TokenCraftError
from .types import BackgroundResponse, BackgroundResponseReceipt, Completion, JsonObject, Receipt

RESPONSE_STATES = {
    "queued": ("queued",),
    "running": ("in_progress",),
    "succeeded": ("completed", "incomplete"),
    "failed": ("failed",),
    "canceled": ("cancelled",),
    "awaiting_reconciliation": ("in_progress",),
}


def _response_identity(
    value: JsonObject, request_id: str, client_ref: str | None = None,
) -> tuple[str, str] | None:
    response_id = "resp_" + request_id.removeprefix("req_")
    project_id = value.get("project_id")
    response_url = value.get("response_url")
    if (
        not valid_id(project_id, "proj") or not isinstance(response_url, str)
        or value.get("object") != "response" or value.get("background") is not True
        or value.get("id") != response_id or value.get("request_id") != request_id
        or value.get("status_url") != f"/v1/requests/{request_id}"
    ):
        return None
    path, _, query = response_url.partition("?")
    if path != f"/v1/responses/{response_id}":
        return None
    if client_ref is not None:
        if query != f"client_ref={client_ref}":
            return None
    elif "?" in response_url and not (
        query.startswith("client_ref=") and IDENTIFIER.fullmatch(query.removeprefix("client_ref="))
    ):
        return None
    return project_id, response_url


def read_admission(response: http.client.HTTPResponse) -> Completion[BackgroundResponseReceipt]:
    request_id = response.headers.get("TokenCraft-Request-Id")
    if not valid_id(request_id, "req"):
        raise wire_error("The background response did not supply a canonical request ID.")
    receipt = Receipt(
        request_id, f"/v1/requests/{request_id}", replayed=response.status == 200,
        trace_id=response.headers.get("TokenCraft-Trace-Id"),
        tool_results_truncated=tool_results_truncated(response),
    )
    value = read_json(response, receipt)
    identity = _response_identity(value, request_id)
    if identity is None or value.get("status") != "queued" or identity[1] != response.headers.get("Location"):
        raise wire_error("The gateway returned an inconsistent background receipt.", receipt)
    return Completion(
        cast(BackgroundResponseReceipt, value),
        Receipt(request_id, receipt.location, identity[0], receipt.replayed, receipt.trace_id, receipt.tool_results_truncated),
    )


def read_view(
    response: http.client.HTTPResponse, request_id: str, client_ref: str | None, *, cancel: bool,
) -> BackgroundResponse:
    receipt = Receipt(request_id, f"/v1/requests/{request_id}")
    value = read_json(response, receipt)
    request_state, state = value.get("request_status"), value.get("status")
    if (
        response.headers.get("TokenCraft-Request-Id") != request_id
        or _response_identity(value, request_id, client_ref) is None
        or not isinstance(request_state, str) or state not in RESPONSE_STATES.get(request_state, ())
        or (cancel and state != "cancelled")
        or not isinstance(value.get("output"), list)
        or not isinstance(value.get("model"), str)
        or type(value.get("can_cancel")) is not bool
    ):
        raise TokenCraftError(
            "invalid_response", "The gateway returned an inconsistent background response.",
            status=response.status, receipt=receipt,
        )
    return cast(BackgroundResponse, value)
