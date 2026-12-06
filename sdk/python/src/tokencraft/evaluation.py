"""Review, submit, and grade a scoped deterministic evaluation batch in CI."""

import argparse
from datetime import UTC, datetime
import json
import os
from pathlib import Path
import re
import sys
import time

from ._evaluation import (
    EvaluationInputError, JS_SPACE, Plan, REPORT_FORMAT, Suite, load_plan, load_suite, matches, model_id,
    new_plan, read_json_file, whole, write_plan,
)
from ._transport import valid_id
from .client import TokenCraftClient
from .errors import TokenCraftError

APP = "evaluation-python"
BATCH_STATES = {"submitting", "in_progress", "completed"}
ITEM_STATES = {"submitting", "queued", "running", "succeeded", "failed", "canceled", "awaiting_reconciliation"}
COST = re.compile(r"[0-9]{1,32}")
MAX_WAIT = 300
PASSED, FAILED, UNAVAILABLE, INVALID = range(4)


class _Arguments(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.exit(INVALID, "Invalid evaluation arguments. Use --help for usage.\n")


def _args(argv: list[str] | None) -> argparse.Namespace:
    parser = _Arguments(prog="python -m tokencraft.evaluation", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    offline = commands.add_parser("plan", help="validate and save a reviewable plan without network calls")
    submit = commands.add_parser("submit", help="send the approved plan using its original replay key")
    grade = commands.add_parser("grade", help="read an existing batch and enforce deterministic CI gates")
    for command in (offline, submit, grade):
        command.add_argument("--cases", required=True, type=Path)
        command.add_argument("--plan", required=True, type=Path)
    offline.add_argument("--account", required=True)
    offline.add_argument("--project", required=True)
    offline.add_argument("--client")
    offline.add_argument("--model", required=True, action="append")
    offline.add_argument("--max-tokens", type=int, default=256)
    offline.add_argument("--max-cost-nanos", type=int, required=True, help="per-row estimated USD nanos")
    offline.add_argument("--max-total-cost-nanos", type=int, required=True, help="total estimated USD nanos")
    submit.add_argument("--approve", required=True, help="copy the plan's approval_sha256")
    grade.add_argument("--batch", required=True)
    grade.add_argument("--wait-seconds", type=int, default=0)
    grade.add_argument("--baseline", type=Path)
    grade.add_argument("--reference-model", help="compare all current models against this model in the baseline")
    grade.add_argument("--require-pass", action="store_true", help="require every check to pass even with a baseline")
    grade.add_argument("--max-p90-ms", type=int, help="largest permitted gateway end-to-end p90 per model")
    grade.add_argument("--max-reported-cost-nanos", type=int, help="largest permitted total provider-reported USD nanos")
    return parser.parse_args(argv)


def _print(value: object) -> None:
    print(json.dumps(value, ensure_ascii=True, allow_nan=False, indent=2))


def _client(plan: Plan, submit: bool) -> TokenCraftClient:
    base = os.environ.get("TOKENCRAFT_GATEWAY")
    token = os.environ.get("TOKENCRAFT_API_KEY")
    if not base or not token:
        raise EvaluationInputError("Set TOKENCRAFT_GATEWAY and TOKENCRAFT_API_KEY.")
    try:
        client = TokenCraftClient(base, token, timeout=8.0)
    except ValueError:
        raise EvaluationInputError("Supply a valid gateway URL and project key through the environment.") from None
    key = client.current_key()
    scopes = key.get("scopes")
    if (key.get("account_id") != plan.account_id or key.get("project_id") != plan.project_id
            or (key.get("client_ref") is not None and key["client_ref"] != plan.client_ref)
            or not isinstance(scopes, list) or "requests:read" not in scopes or (submit and "requests:submit" not in scopes)):
        raise TokenCraftError("scope_mismatch", "The key does not match the approved scope or required permissions.")
    return client


def _check_models(client: TokenCraftClient, plan: Plan) -> None:
    for model in plan.models:
        summary = client.model_offers(model, client_ref=plan.client_ref)
        if summary["model"] != model or summary.get("resolved_model") is not None or not any(
            isinstance(offer, dict) and offer.get("fixture") is False
            and offer.get("consumer_funding_required") is not True
            and isinstance(offer.get("capabilities"), list)
            and any(isinstance(capability, dict) and capability.get("kind") == "chat"
                    and isinstance(capability.get("features"), list) and "text_output" in capability["features"]
                    for capability in offer["capabilities"])
            for offer in summary["offers"]
        ):
            raise EvaluationInputError("Choose concrete models with visible provider-backed text chat offers.")


def _batch_items(batch: dict[str, object], plan: Plan, rows: list[dict[str, object]]) -> list[dict[str, object]]:
    batch_id, items = batch.get("id"), batch.get("items")
    query = f"?account_id={plan.account_id}&project_id={plan.project_id}"
    phase = batch.get("status")
    if (not valid_id(batch_id, "batch") or batch.get("status_url") != f"/v1/chat/batches/{batch_id}{query}"
            or not isinstance(phase, str) or phase not in BATCH_STATES
            or not whole(batch.get("item_count"), len(rows), len(rows))
            or not isinstance(items, list) or len(items) != len(rows)):
        raise TokenCraftError("batch_mismatch", "The batch did not match the reviewed plan.")
    unique_ids = set()
    for ordinal, item in enumerate(items):
        if (not isinstance(item, dict) or not whole(item.get("ordinal"), ordinal, ordinal)
                or item.get("custom_id") != rows[ordinal]["custom_id"]
                or not isinstance(item.get("status"), str) or item["status"] not in ITEM_STATES
                or (phase == "completed" and item["status"] not in {"succeeded", "failed", "canceled"})):
            raise TokenCraftError("batch_mismatch", "The ordered batch rows did not match the reviewed plan.")
        receipt = item.get("request_id")
        if receipt is None:
            if item.get("status_url") is not None or item["status"] not in {"submitting", "failed"}:
                raise TokenCraftError("batch_mismatch", "A batch row did not provide a valid receipt.")
        elif not valid_id(receipt, "req") or receipt in unique_ids or item.get("status_url") != f"/v1/requests/{receipt}{query}":
            raise TokenCraftError("batch_mismatch", "A batch row did not provide a unique scoped receipt.")
        else:
            unique_ids.add(receipt)
    return items


def _wait(client: TokenCraftClient, plan: Plan, rows: list[dict[str, object]], batch_id: str,
          seconds: int) -> tuple[dict[str, object], list[dict[str, object]]]:
    deadline = time.monotonic() + seconds
    last = None
    while True:
        remaining = deadline - time.monotonic()
        if last is not None and remaining <= 0:
            return last
        timeout = min(8.0, max(0.1, remaining)) if seconds else 8.0
        try:
            batch, retry = client.chat_batch(batch_id, client_ref=plan.client_ref, timeout=timeout)
            items = _batch_items(batch, plan, rows)
            last = batch, items
            if batch["status"] == "completed" or time.monotonic() >= deadline:
                return batch, items
        except TokenCraftError as error:
            if error.status not in (429, 503) or error.retry_after is None or time.monotonic() >= deadline:
                raise
            retry = error.retry_after
        time.sleep(min(max(0, deadline - time.monotonic()), max(1, retry or 0)))


def _fresh(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        expires = datetime.fromisoformat(value)
        return expires.tzinfo is not None and expires > datetime.now(UTC)
    except ValueError:
        return False


def _grade_row(client: TokenCraftClient, plan: Plan, suite: Suite, item: dict[str, object], index: int) -> dict[str, object]:
    case, arm = divmod(index, len(plan.models))
    model, identifier = plan.models[arm], item.get("request_id")
    row = {"case": case + 1, "model": model, "request_id": identifier}

    def unknown(reason: str) -> dict[str, object]:
        return {**row, "state": "unavailable", "reason": reason}

    if identifier is None:
        return unknown("admission_failed")
    if item["status"] != "succeeded":
        return unknown("canceled" if item["status"] == "canceled" else "provider_failed")
    try:
        metadata = client.generation_metadata(identifier, client_ref=plan.client_ref)
        routing = metadata.get("route")
        if (any(metadata.get(key) != value for key, value in plan.scope.items()) or metadata.get("app_ref") != APP
                or metadata.get("status") != "succeeded" or not isinstance(routing, dict)
                or routing.get("requested_model") != model or routing.get("model") != model):
            return unknown("receipt_mismatch")
        value = client.result(identifier, client_ref=plan.client_ref)
    except TokenCraftError as error:
        if error.status in (401, 403):
            raise
        return unknown("output_unavailable" if error.status in (404, 410) else "read_error")
    result = value["result"]
    text = result.get("text")
    if (value.get("request_id", identifier) != identifier or not _fresh(value.get("expires_at"))
            or not isinstance(text, str) or not text.strip(JS_SPACE) or result.get("finish_reason") != "stop"
            or result.get("tool_calls") or result.get("images") or result.get("audio")):
        return unknown("output_unavailable")
    timing, costs = metadata.get("timing"), metadata.get("costs")
    elapsed = timing.get("end_to_end_ms") if isinstance(timing, dict) else None
    reported = costs.get("provider_reported_usd_nanos") if isinstance(costs, dict) else None
    return {
        **row, "state": "passed" if matches(text, suite.cases[case].check) else "failed",
        "elapsed_ms": elapsed if whole(elapsed, 0, 2**63 - 1) else None,
        "reported_usd_nanos": reported if isinstance(reported, str) and COST.fullmatch(reported) else None,
    }


def _baseline(path: Path | None, reference: str | None, plan: Plan, cases: int) -> dict[tuple[int, str], str]:
    if path is None:
        if reference is not None:
            raise EvaluationInputError("--reference-model requires --baseline.")
        return {}
    report = read_json_file(path, 128 * 1024)
    if (not isinstance(report, dict) or report.get("format") != REPORT_FORMAT or report.get("status") != "completed"
            or report.get("scope") != plan.scope or report.get("suite_sha256") != plan.suite_sha256
            or report.get("max_output_tokens") != plan.max_output_tokens):
        raise EvaluationInputError("The baseline must match the reviewed suite, scope, and output limit.")
    models, rows = report.get("models"), report.get("results")
    if (not isinstance(models, list) or not 2 <= len(models) <= 4 or not all(model_id(model) for model in models)
            or len(set(models)) != len(models) or (reference is not None and reference not in models)
            or (reference is None and set(models) != set(plan.models))
            or not isinstance(rows, list) or len(rows) != cases * len(models)):
        raise EvaluationInputError("The baseline does not cover the required cases or models.")
    outcomes = {}
    for row in rows:
        if (not isinstance(row, dict) or not whole(row.get("case"), 1, cases)
                or row.get("model") not in models or row.get("state") not in ("passed", "failed")):
            raise EvaluationInputError("The baseline needs a graded result for every case and model.")
        identity = (row["case"], row["model"])
        if identity in outcomes:
            raise EvaluationInputError("The baseline repeats a case and model.")
        outcomes[identity] = row["state"]
    return outcomes


def _summaries(models: list[str], results: list[dict[str, object]]) -> list[dict[str, object]]:
    summaries = []
    for model in models:
        rows = [row for row in results if row["model"] == model]
        timings = sorted(row["elapsed_ms"] for row in rows if row.get("elapsed_ms") is not None)
        costs = [int(row["reported_usd_nanos"]) for row in rows if row.get("reported_usd_nanos") is not None]
        summaries.append({
            "model": model,
            "passed": sum(row["state"] == "passed" for row in rows),
            "failed": sum(row["state"] == "failed" for row in rows),
            "unavailable": sum(row["state"] == "unavailable" for row in rows),
            "latency_samples": len(timings),
            "p90_ms": timings[(9 * len(timings) + 9) // 10 - 1] if len(timings) == len(rows) else None,
            "cost_samples": len(costs),
            "reported_usd_nanos": str(sum(costs)) if len(costs) == len(rows) else None,
        })
    return summaries


def _grade(client: TokenCraftClient, plan: Plan, suite: Suite, rows: list[dict[str, object]],
           args: argparse.Namespace, baseline: dict[tuple[int, str], str]) -> int:
    batch, items = _wait(client, plan, rows, args.batch, args.wait_seconds)
    report = {"format": REPORT_FORMAT, "suite_sha256": suite.digest, "scope": plan.scope, "models": plan.models,
              "max_output_tokens": plan.max_output_tokens, "batch_id": batch["id"], "status": batch["status"]}
    if batch["status"] != "completed":
        _print(report)
        return UNAVAILABLE
    results = [_grade_row(client, plan, suite, item, index) for index, item in enumerate(items)]
    summaries = _summaries(plan.models, results)
    complete = all(row["state"] != "unavailable" for row in results)
    regressions = [{"case": row["case"], "model": row["model"]} for row in results if row["state"] == "failed"
                   and baseline.get((row["case"], args.reference_model or row["model"])) == "passed"]
    quality_passed = not regressions if baseline and not args.require_pass else all(row["state"] == "passed" for row in results)
    gates = {"quality": ("passed" if quality_passed else "failed") if complete else "unavailable"}
    if args.max_p90_ms is not None:
        times = [row["p90_ms"] for row in summaries]
        gates["latency"] = "unavailable" if None in times else ("passed" if max(times) <= args.max_p90_ms else "failed")
    if args.max_reported_cost_nanos is not None:
        costs = [row["reported_usd_nanos"] for row in summaries]
        gates["reported_cost"] = "unavailable" if None in costs else (
            "passed" if sum(int(cost) for cost in costs) <= args.max_reported_cost_nanos else "failed")
    _print({**report, "results": results, "summary": summaries, "gates": gates, "regressions": regressions})
    return UNAVAILABLE if "unavailable" in gates.values() else (FAILED if "failed" in gates.values() else PASSED)


def main(argv: list[str] | None = None) -> int:
    args = _args(argv)
    try:
        suite = load_suite(args.cases)
        if args.command == "plan":
            plan = new_plan(suite, account=args.account, project=args.project, client=args.client,
                            models=args.model, output=args.max_tokens, row_cap=args.max_cost_nanos,
                            total_cap=args.max_total_cost_nanos)
            rows = plan.rows(suite)
            write_plan(args.plan, plan)
            _print({"scope": plan.scope, "models": plan.models, "suite_sha256": suite.digest, "requests": len(rows),
                    "max_output_tokens": plan.max_output_tokens, "max_cost_nanos": plan.max_cost_nanos,
                    "max_total_cost_nanos": plan.max_total_cost_nanos,
                    "combined_row_caps_nanos": len(rows) * plan.max_cost_nanos, "approval_sha256": plan.approval})
            return PASSED

        plan = load_plan(args.plan)
        rows = plan.rows(suite)
        if args.command == "submit":
            if args.approve != plan.approval:
                raise EvaluationInputError("The approval digest does not match this plan.")
            client = _client(plan, submit=True)
            _check_models(client, plan)
            batch = client.create_chat_batch(rows, idempotency_key=plan.idempotency_key,
                                             max_cost_nanos=plan.max_cost_nanos, client_ref=plan.client_ref, app_ref=APP)
            _batch_items(batch, plan, rows)
            _print({"batch_id": batch["id"], "status": batch["status"], "requests": len(rows)})
            return PASSED

        if (not valid_id(args.batch, "batch") or not whole(args.wait_seconds, 0, MAX_WAIT)
                or (args.max_p90_ms is not None and not whole(args.max_p90_ms, 0, 2**63 - 1))
                or (args.max_reported_cost_nanos is not None and not whole(args.max_reported_cost_nanos, 0, 10**32 - 1))):
            raise EvaluationInputError("Use a batch ID, a wait of up to 300 seconds, and bounded nonnegative performance limits.")
        baseline = _baseline(args.baseline, args.reference_model, plan, len(suite.cases))
        return _grade(_client(plan, submit=False), plan, suite, rows, args, baseline)
    except EvaluationInputError as error:
        print(error, file=sys.stderr)
        return INVALID
    except TokenCraftError as error:
        hint = f" (HTTP {error.status})" if error.status is not None else ""
        print(f"The gateway could not complete the evaluation operation{hint}. Retry the same reviewed plan after checking scope or availability.",
              file=sys.stderr)
        return UNAVAILABLE
    except KeyboardInterrupt:
        print("Evaluation interrupted. Reuse the original plan to recover the batch.", file=sys.stderr)
        return UNAVAILABLE


if __name__ == "__main__":
    sys.exit(main())
