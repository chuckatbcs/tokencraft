from collections.abc import Iterator, Mapping
from contextlib import contextmanager
import http.client
import json
import math
import re
from typing import TypeGuard
from urllib.parse import unquote, urlencode, urlsplit

from .errors import TokenCraftError
from .types import JsonObject, Receipt

MAX_JSON_BYTES = 16 * 1024 * 1024
MAX_ERROR_BYTES = 64 * 1024
SHA256_HEADER = "X-TokenCraft-Content-Sha256"
IDEMPOTENCY_KEY = re.compile(r"[A-Za-z0-9._:-]{8,128}")
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")


def valid_id(value: object, prefix: str) -> TypeGuard[str]:
    return isinstance(value, str) and bool(re.fullmatch(prefix + r"_[A-Za-z0-9]{26}", value))


def seconds(value: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be a finite positive number.")
    return float(value)


def wire_error(message: str, receipt: Receipt | None = None) -> TokenCraftError:
    return TokenCraftError("invalid_response", message, receipt=receipt)


def transport_error(error: OSError | http.client.HTTPException, receipt: Receipt | None = None) -> TokenCraftError:
    if isinstance(error, TimeoutError):
        return TokenCraftError("timeout", "The gateway connection timed out.", receipt=receipt)
    return TokenCraftError("transport_error", "The gateway connection was interrupted.", receipt=receipt)


def parse_json(data: bytes) -> JsonObject:
    def reject_constant(_: str) -> None:
        raise ValueError("Invalid JSON number.")

    try:
        value = json.loads(data.decode("utf-8"), parse_constant=reject_constant)
    except (ValueError, RecursionError):
        raise wire_error("The gateway returned invalid JSON.") from None
    if not isinstance(value, dict):
        raise wire_error("The gateway response must be a JSON object.")
    return value


def media_type(response: http.client.HTTPResponse) -> str:
    return response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower()


def read_bytes(
    response: http.client.HTTPResponse, limit: int, receipt: Receipt | None = None
) -> bytes:
    try:
        data = response.read(limit + 1)
    except (OSError, http.client.HTTPException) as error:
        raise transport_error(error, receipt) from None
    if len(data) > limit:
        raise wire_error("The gateway response exceeded the supported size.", receipt)
    if response.length:
        raise TokenCraftError("transport_error", "The gateway response ended early.", receipt=receipt)
    return data


def read_json(response: http.client.HTTPResponse, receipt: Receipt | None = None) -> JsonObject:
    if media_type(response) != "application/json":
        raise wire_error("Expected a JSON response from the gateway.", receipt)
    data = read_bytes(response, MAX_JSON_BYTES, receipt)
    try:
        return parse_json(data)
    except TokenCraftError as error:
        raise wire_error(str(error), receipt) from None


def response_receipt(response: http.client.HTTPResponse) -> Receipt | None:
    request_id = response.headers.get("TokenCraft-Request-Id")
    location = response.headers.get("Location")
    if request_id is None or not valid_id(request_id, "req") or location != f"/v1/requests/{request_id}":
        return None
    return Receipt(request_id, location, trace_id=response.headers.get("TokenCraft-Trace-Id"),
                   tool_results_truncated=tool_results_truncated(response))


def tool_results_truncated(response: http.client.HTTPResponse) -> int | None:
    raw = response.headers.get("TokenCraft-Tool-Results-Truncated", "")
    return int(raw) if re.fullmatch(r"[0-9]{1,2}", raw) and int(raw) <= 16 else None


def responses_id(receipt: Receipt) -> str:
    return "resp_" + receipt.request_id.removeprefix("req_")


def retry_after(response: http.client.HTTPResponse) -> int | None:
    value = response.headers.get("Retry-After", "")
    return int(value) if re.fullmatch(r"[0-9]{1,10}", value) else None


def gateway_error(response: http.client.HTTPResponse) -> TokenCraftError:
    code, message = "http_error", f"The gateway returned HTTP {response.status}."
    parameter: str | None = None
    if media_type(response) == "application/json":
        try:
            error = parse_json(read_bytes(response, MAX_ERROR_BYTES)).get("error")
            if isinstance(error, dict):
                body_code, body_message = error.get("code"), error.get("message")
                if isinstance(body_code, str) and isinstance(body_message, str):
                    code, message = body_code, body_message
                body_parameter = error.get("param")
                if isinstance(body_parameter, str):
                    parameter = body_parameter
        except TokenCraftError:
            pass
    request_id = response.headers.get("TokenCraft-Request-Id")
    return TokenCraftError(
        code, message, status=response.status,
        request_id=request_id if valid_id(request_id, "req") else None,
        receipt=response_receipt(response),
        retry_after=retry_after(response),
        receipt_checked_at=response.headers.get("TokenCraft-Receipt-Checked-At"),
        parameter=parameter,
    )


class Transport:
    def __init__(self, base_url: str, api_key: str, timeout: float) -> None:
        if not isinstance(base_url, str) or any(not 33 <= ord(char) <= 126 for char in base_url):
            raise ValueError("Supply an HTTP or HTTPS gateway origin, optionally with a path prefix.")
        url = urlsplit(base_url)
        if (
            url.scheme not in {"http", "https"} or not url.hostname or url.username is not None
            or url.password is not None or "?" in base_url or "#" in base_url or "\\" in base_url
            or any(
                unquote(part) in {".", ".."} or not re.fullmatch(r"[A-Za-z0-9._~!$&'()*+,;=:@-]*", unquote(part))
                for part in url.path.split("/")
            )
        ):
            raise ValueError("Supply an HTTP or HTTPS gateway origin, optionally with a path prefix.")
        if not isinstance(api_key, str) or not re.fullmatch(r"tc_project_[0-9A-Fa-f]{64}", api_key):
            raise ValueError("Supply a TokenCraft project bearer key.")
        self._connect = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        self._host = url.hostname
        self._port = url.port
        self._prefix = url.path.rstrip("/")
        self._authorization = f"Bearer {api_key}"
        self.timeout = seconds(timeout, "timeout")

    @contextmanager
    def request(
        self,
        method: str,
        path: str,
        *,
        query: Mapping[str, str | int] | None = None,
        body: Mapping[str, object] | bytes | None = None,
        headers: Mapping[str, str] | None = None,
        expected: tuple[int, ...] = (200,),
        timeout: float | None = None,
    ) -> Iterator[http.client.HTTPResponse]:
        target = self._prefix + path
        if query:
            target += "?" + urlencode(query)
        outgoing = {"Authorization": self._authorization, "Accept": "application/json"}
        content: bytes | None
        if isinstance(body, Mapping):
            try:
                content = json.dumps(dict(body), allow_nan=False, separators=(",", ":")).encode("utf-8")
            except (TypeError, ValueError, RecursionError):
                raise ValueError("Request body must be JSON serializable.") from None
            outgoing["Content-Type"] = "application/json"
        else:
            content = body
        if headers:
            outgoing.update(headers)
        connection = self._connect(self._host, self._port, timeout=self.timeout if timeout is None else timeout)
        try:
            try:
                connection.request(method, target, body=content, headers=outgoing)
                response = connection.getresponse()
            except (OSError, http.client.HTTPException) as error:
                raise transport_error(error) from None
            with response:
                if response.status not in expected:
                    raise gateway_error(response)
                yield response
        finally:
            connection.close()
