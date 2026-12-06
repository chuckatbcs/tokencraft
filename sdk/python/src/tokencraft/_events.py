from collections.abc import Generator, Iterator
import http.client
from typing import cast

from ._transport import MAX_JSON_BYTES, parse_json, responses_id, transport_error, wire_error
from .errors import TokenCraftError
from .types import ChatChunk, JsonObject, Receipt, ResponsesEvent


def frames(response: http.client.HTTPResponse, receipt: Receipt) -> Iterator[tuple[bytes, bytes]]:
    event = b""
    data: list[bytes] = []
    event_bytes = 0
    while True:
        try:
            line = response.readline(MAX_JSON_BYTES + 1)
        except (OSError, http.client.HTTPException) as error:
            raise transport_error(error, receipt) from None
        if not line:
            raise TokenCraftError(
                "stream_interrupted", "The gateway stream ended before its terminal event.", receipt=receipt
            )
        event_bytes += len(line)
        if event_bytes > MAX_JSON_BYTES:
            raise wire_error("A gateway stream event exceeded the supported size.", receipt)
        line = line.removesuffix(b"\n").removesuffix(b"\r")
        if not line:
            if data:
                yield event, b"\n".join(data)
            event, data, event_bytes = b"", [], 0
        else:
            field, _, value = line.partition(b":")
            value = value.removeprefix(b" ")
            if field == b"event":
                event = value
            elif field == b"data":
                data.append(value)


def event_json(data: bytes, receipt: Receipt) -> JsonObject:
    try:
        return parse_json(data)
    except TokenCraftError as error:
        raise wire_error(str(error), receipt) from None


def event_error(detail: object, receipt: Receipt) -> TokenCraftError:
    if isinstance(detail, dict) and isinstance(detail.get("code"), str) and isinstance(detail.get("message"), str):
        parameter = detail.get("param")
        return TokenCraftError(
            detail["code"], detail["message"], status=200, receipt=receipt,
            parameter=parameter if isinstance(parameter, str) else None,
        )
    return wire_error("The gateway returned an invalid stream error.", receipt)


def chat_chunks(
    response: http.client.HTTPResponse, receipt: Receipt
) -> Generator[ChatChunk, None, None]:
    for event, data in frames(response, receipt):
        if data == b"[DONE]" and event in (b"", b"message"):
            return
        value = event_json(data, receipt)
        if "error" in value:
            raise event_error(value["error"], receipt)
        if (
            event not in (b"", b"message") or value.get("object") != "chat.completion.chunk"
            or value.get("id") != receipt.request_id or not isinstance(value.get("choices"), list)
            or not isinstance(value.get("model"), str)
        ):
            raise wire_error("The stream did not return a Chat Completions chunk for its receipt.", receipt)
        yield cast(ChatChunk, value)


def responses_events(
    response: http.client.HTTPResponse, receipt: Receipt
) -> Generator[ResponsesEvent, None, None]:
    for sequence, (event, data) in enumerate(frames(response, receipt)):
        value = event_json(data, receipt)
        kind, number = value.get("type"), value.get("sequence_number")
        if not isinstance(kind, str) or kind.encode("utf-8", errors="replace") != event:
            raise wire_error("The Responses stream event name did not match its payload.", receipt)
        if kind == "error":
            raise event_error(value, receipt)
        if type(number) is not int or number != sequence:
            raise wire_error("The Responses stream event sequence was interrupted.", receipt)
        terminal = kind in {"response.completed", "response.incomplete"}
        if terminal or kind in {"response.created", "response.in_progress"}:
            envelope = value.get("response")
            if not isinstance(envelope, dict) or envelope.get("id") != responses_id(receipt):
                raise wire_error("The Responses stream envelope did not match its receipt.", receipt)
            if terminal and envelope.get("status") != kind.removeprefix("response."):
                raise wire_error("The Responses stream terminal status did not match its event.", receipt)
        yield cast(ResponsesEvent, value)
        if terminal:
            return
