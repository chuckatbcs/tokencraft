"""Bounded, deterministic evaluation plans shared by the Python CLI commands."""

from dataclasses import asdict, dataclass
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import stat
from uuid import uuid4

from ._transport import IDENTIFIER, valid_id

MAX_SUITE_BYTES = 64 * 1024
MAX_ROW_COST = 1_000_000_000_000
RESERVED_MODELS = {"auto", "auto-code", "advise", "zero-rated"}
JS_SPACE = "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
SHA256 = re.compile(r"[0-9a-f]{64}")
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
POINTER = re.compile(r"(?:/(?:[^~/]|~[01])*){0,16}")
ARRAY_INDEX = re.compile(r"0|[1-9][0-9]{0,8}")
PLAN_FORMAT = "tokencraft-evaluation-plan-v1"
REPORT_FORMAT = "tokencraft-evaluation-report-v1"


class EvaluationInputError(ValueError):
    """A preflight error whose message contains no suite or gateway content."""


def canonical(value: object) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def read_file(path: Path, limit: int) -> bytes:
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0))
        with os.fdopen(descriptor, "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
                raise EvaluationInputError("Use a bounded regular file.")
            data = stream.read(limit + 1)
    except OSError:
        raise EvaluationInputError("The evaluation file could not be read.") from None
    if len(data) > limit:
        raise EvaluationInputError("The evaluation file exceeds its size limit.")
    return data


def _reject_constant(_: str) -> None:
    raise ValueError("Invalid JSON constant.")


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("Duplicate object field.")
    return value


def read_json_file(path: Path, limit: int) -> object:
    try:
        return json.loads(read_file(path, limit).decode("utf-8"),
                          parse_constant=_reject_constant, object_pairs_hook=_unique_object)
    except EvaluationInputError:
        raise
    except (ValueError, RecursionError):
        raise EvaluationInputError("Use valid UTF-8 JSON with unique object fields.") from None


def write_plan(path: Path, plan: "Plan") -> None:
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(canonical(asdict(plan)) + b"\n")
    except FileExistsError:
        raise EvaluationInputError("Choose a new plan file. Existing plans preserve their replay key.") from None
    except OSError:
        raise EvaluationInputError("The evaluation plan could not be saved.") from None


def whole(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def model_id(value: object) -> bool:
    return isinstance(value, str) and IDENTIFIER.fullmatch(value) is not None and value not in RESERVED_MODELS


def _text(value: object, limit: int, *, nonblank: bool = True) -> bool:
    if not isinstance(value, str) or (nonblank and (not value.strip(JS_SPACE) or "\0" in value)):
        return False
    try:
        return len(value.encode("utf-8")) <= limit
    except UnicodeEncodeError:
        return False


def _number(value: object) -> bool:
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


@dataclass(frozen=True)
class Case:
    prompt: str
    check: dict[str, object]


@dataclass(frozen=True)
class Suite:
    digest: str
    cases: tuple[Case, ...]


def _valid_check(check: object) -> bool:
    if not isinstance(check, dict):
        return False
    if set(check) == {"exact"}:
        return _text(check["exact"], 2_000)
    if set(check) == {"contains"}:
        return _text(check["contains"], 2_000)
    if set(check) != {"pointer", "equals"}:
        return False
    pointer, expected = check["pointer"], check["equals"]
    if not isinstance(pointer, str) or POINTER.fullmatch(pointer) is None:
        return False
    try:
        if len(pointer.encode("utf-16-le")) > 400:
            return False
    except UnicodeEncodeError:
        return False
    return expected is None or type(expected) is bool or _number(expected) or _text(expected, 2_000, nonblank=False)


def load_suite(path: Path) -> Suite:
    data = read_file(path, MAX_SUITE_BYTES)
    try:
        values = json.loads(data.decode("utf-8"), parse_constant=_reject_constant, object_pairs_hook=_unique_object)
    except (ValueError, RecursionError):
        raise EvaluationInputError("Use a UTF-8 browser evaluation JSON suite with unique object fields.") from None
    if not isinstance(values, list) or not 1 <= len(values) <= 8:
        raise EvaluationInputError("Supply 1 to 8 evaluation cases.")
    names, cases = set(), []
    for index, value in enumerate(values, start=1):
        if (not isinstance(value, dict) or set(value) != {"name", "prompt", "check"}
                or not _text(value["name"], 80) or not _text(value["prompt"], 5_000) or not _valid_check(value["check"])):
            raise EvaluationInputError(f"Case {index} needs a bounded name, prompt, and exact, contains, or JSON Pointer check.")
        name = value["name"].strip(JS_SPACE)
        if name in names:
            raise EvaluationInputError("Use distinct case names.")
        names.add(name)
        cases.append(Case(value["prompt"], value["check"]))
    return Suite(sha256(data).hexdigest(), tuple(cases))


def matches(text: str, check: dict[str, object]) -> bool:
    if "exact" in check:
        return text.strip(JS_SPACE) == str(check["exact"]).strip(JS_SPACE)
    if "contains" in check:
        return str(check["contains"]) in text
    try:
        value = json.loads(text, parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return False
    pointer = str(check["pointer"])
    for part in pointer[1:].split("/") if pointer else ():
        part = part.replace("~1", "/").replace("~0", "~")
        if isinstance(value, list) and ARRAY_INDEX.fullmatch(part) and int(part) < len(value):
            value = value[int(part)]
        elif isinstance(value, dict) and part in value:
            value = value[part]
        else:
            return False
    expected = check["equals"]
    if _number(expected):
        return _number(value) and float(value) == float(expected)
    return type(value) is type(expected) and value == expected


@dataclass(frozen=True)
class Plan:
    format: str
    account_id: str
    project_id: str
    client_ref: str | None
    models: list[str]
    suite_sha256: str
    idempotency_key: str
    max_output_tokens: int
    max_cost_nanos: int
    max_total_cost_nanos: int

    @property
    def scope(self) -> dict[str, str | None]:
        return {"account_id": self.account_id, "project_id": self.project_id, "client_ref": self.client_ref}

    @property
    def approval(self) -> str:
        return sha256(canonical(asdict(self))).hexdigest()

    def row_id(self, case: int, model: int) -> str:
        return f"eval-{self.idempotency_key[:12]}-{case}-{model}"

    def rows(self, suite: Suite) -> list[dict[str, object]]:
        if (self.format != PLAN_FORMAT or not valid_id(self.account_id, "acct") or not valid_id(self.project_id, "proj")
                or (self.client_ref is not None and (not isinstance(self.client_ref, str)
                    or IDENTIFIER.fullmatch(self.client_ref) is None))
                or not isinstance(self.models, list) or not 2 <= len(self.models) <= 4
                or not all(model_id(model) for model in self.models) or len(set(self.models)) != len(self.models)
                or not isinstance(self.idempotency_key, str) or UUID.fullmatch(self.idempotency_key) is None
                or not whole(self.max_output_tokens, 1, 64_000) or not whole(self.max_cost_nanos, 0, MAX_ROW_COST)
                or not whole(self.max_total_cost_nanos, 0, 32 * MAX_ROW_COST)):
            raise EvaluationInputError("Use a valid reviewed scope, 2 to 4 distinct concrete model IDs, and bounded integer limits.")
        if self.suite_sha256 != suite.digest:
            raise EvaluationInputError("The case suite changed after review. Create a new plan.")
        count = len(suite.cases) * len(self.models)
        if count * self.max_cost_nanos > self.max_total_cost_nanos:
            raise EvaluationInputError("The combined row caps exceed the reviewed total estimate cap.")
        rows = [
            {"custom_id": self.row_id(case_index, model_index), "body": {
                "model": model, "messages": [{"role": "user", "content": case.prompt}],
                "max_completion_tokens": self.max_output_tokens,
            }}
            for case_index, case in enumerate(suite.cases, start=1)
            for model_index, model in enumerate(self.models, start=1)
        ]
        if len(canonical({"requests": rows})) > 256 * 1024:
            raise EvaluationInputError("The evaluation batch exceeds 256 KiB.")
        return rows


def new_plan(suite: Suite, *, account: str, project: str, client: str | None, models: list[str],
             output: int, row_cap: int, total_cap: int) -> Plan:
    return Plan(PLAN_FORMAT, account, project, client, models, suite.digest, str(uuid4()), output, row_cap, total_cap)


def load_plan(path: Path) -> Plan:
    data = read_json_file(path, 8_192)
    try:
        if isinstance(data, dict):
            return Plan(**data)
    except TypeError:
        pass
    raise EvaluationInputError("Use a reviewed TokenCraft evaluation plan.")
