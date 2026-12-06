"""Verify reviewed benchmark validation, scope filtering, and exact alias resolution."""

import argparse
from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_workflow_contract import call, command, ready, rehearse, service


PUBLIC = "/v1/catalog/benchmarks"
SCOPED = PUBLIC + "/scoped"
BLUE = "fixture-evaluation-blue-v1"
GREEN = "fixture-evaluation-green-v1"
PRIVATE = "fixture-evaluation-private"
ALIAS = "fixture-evaluation-current"
PRIVATE_ALIAS = "fixture-private-pointer"


def response(port, models, headers=None, *, scoped=False, status=200, **filters):
    path = SCOPED if scoped else PUBLIC
    result, response_headers = call(port, f"{path}?{urlencode(dict(models=','.join(models), **filters))}", status,
                                    headers=headers)
    assert response_headers["Cache-Control"] == "private, no-store"
    return result


def verify(gateway, directory, settings, session, account, project):
    original = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    chat = next(offer for offer in original["offers"] if offer["id"] == "fixture-chat")
    private = next(offer for offer in original["offers"] if offer["id"] == "fixture-partner")
    accuracy = {
        "id": "fixture-answer-accuracy", "source": "Synthetic evaluation publisher", "task": "Schema field extraction",
        "metric": "Pass rate", "unit": "percent", "direction": "higher_is_better", "as_of": "2025-07-18",
        "minimum": 0, "maximum": 100, "citation_url": "https://benchmarks.example.test/extraction",
        "scores": [{"model": BLUE, "value": 71.25}, {"model": GREEN, "value": 80}, {"model": PRIVATE, "value": 42}],
    }
    latency = {
        "id": "fixture-average-time", "source": "Synthetic separate publisher", "task": "Short response test",
        "metric": "Mean duration", "unit": "milliseconds", "direction": "lower_is_better", "as_of": "2025-07-19",
        "minimum": 0, "maximum": 2000,
        "scores": [{"model": GREEN, "value": 921.5}],
    }
    private_series = {
        **accuracy, "id": "fixture-private-benchmark", "source": "Synthetic confidential benchmark",
        "scores": [{"model": PRIVATE, "value": 55}],
    }
    catalog = {
        "version": 1,
        "offers": [
            {**chat, "id": BLUE, "model": BLUE},
            {**chat, "id": GREEN, "model": GREEN},
            {**private, "id": PRIVATE, "model": PRIVATE, "provider": "restricted_bench"},
        ],
        "model_aliases": {ALIAS: BLUE, PRIVATE_ALIAS: PRIVATE},
        "connection_access": {"restricted_bench/openai_compatible_chat/fixture-partner": {
            "account": account, "projects": [project],
        }},
        "benchmark_snapshot": {"version": 1, "series": [accuracy, latency, private_series]},
    }

    def write(name, value):
        path = directory / f"{name}.json"
        path.write_text(json.dumps(value), encoding="utf-8")
        return path

    base = write("fixture-benchmarks", catalog)
    invalid = (
        ("unsupported version", lambda pack: pack.update(version=9)),
        ("duplicate series", lambda pack: pack["series"].append(pack["series"][0])),
        ("alias instead of model", lambda pack: pack["series"][0]["scores"][0].update(model=ALIAS)),
        ("missing model", lambda pack: pack["series"][0]["scores"][0].update(model="nonexistent")),
        ("duplicate model", lambda pack: pack["series"][0]["scores"].append(pack["series"][0]["scores"][0])),
        ("unsafe source link", lambda pack: pack["series"][0].update(citation_url="https://name:secret@example.test/")),
        ("future as-of", lambda pack: pack["series"][0].update(as_of="9999-01-01")),
        ("invalid percent bounds", lambda pack: pack["series"][0].update(maximum=101)),
        ("out-of-range score", lambda pack: pack["series"][0]["scores"][0].update(value=140)),
        ("too many rows", lambda pack: pack["series"][0].update(scores=[{"model": BLUE, "value": 1}] * 513)),
    )
    for description, mutate in invalid:
        candidate = deepcopy(catalog)
        mutate(candidate["benchmark_snapshot"])
        rejected = write("invalid-benchmarks", candidate)
        try:
            command(gateway, "catalog", "review", "--base", base, "--candidate", rejected, cwd=directory, env=settings)
        except RuntimeError as failure:
            assert "benchmark" in str(failure) and "load the candidate catalog" in str(failure), (description, failure)
        else:
            raise AssertionError(f"Accepted {description}")

    port = int(settings["API_GATEWAY_PORT"])
    env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(base))
    mix = [ALIAS, GREEN, PRIVATE_ALIAS, "hidden-nonexistent", "auto"]
    with service("benchmark-reviewed", [gateway], directory, env, lambda: ready(port)):
        public = response(port, mix)
        assert public["version"] == 1
        assert public["models"] == [
            {"requested_model": ALIAS, "resolved_model": BLUE},
            {"requested_model": GREEN, "resolved_model": GREEN},
        ]
        first, second = public["series"]
        assert first == {**accuracy, "scores": accuracy["scores"][:2]}
        assert second == latency
        assert PRIVATE not in json.dumps(public) and private_series["source"] not in json.dumps(public)
        assert response(port, [PRIVATE]) == response(port, ["hidden-nonexistent"]) == {"version": 1, "models": [], "series": []}
        assert response(port, [ALIAS], series=latency["id"])["series"] == []
        response(port, [BLUE, BLUE], status=400)
        response(port, [f"model-{i}" for i in range(9)], status=400)
        response(port, [BLUE], scoped=True, status=401)

        account_scope = f"?account_id={account}"
        sibling, _ = call(port, f"/v1/projects{account_scope}", 201, method="POST", headers=session,
                          body={"name": "Independent benchmark project"})

        def issue(project_id, name, scopes=None):
            issued, _ = call(port, f"/v1/projects/{project_id}/service-principals{account_scope}", 201,
                             method="POST", headers=session, body={
                                 "name": name, "scopes": scopes or ["requests:submit", "requests:read"],
                             })
            return {"Authorization": f"Bearer {issued['token']}"}, issued["principal_id"]

        auth, principal = issue(project, "Benchmark project fixture")
        unauthorized, _ = issue(project, "Benchmark read-only fixture", ["requests:read"])
        sibling_auth, _ = issue(sibling["id"], "Benchmark sibling project fixture")
        response(port, mix, unauthorized, scoped=True, status=403)
        scoped = response(port, mix, auth, scoped=True)
        assert scoped["models"][-1] == {"requested_model": PRIVATE_ALIAS, "resolved_model": PRIVATE}
        assert scoped["series"][-1] == private_series
        assert response(port, mix, sibling_auth, scoped=True) == public
        call(port, f"/v1/projects/{project}/service-principals/{principal}/guardrail{account_scope}", 200,
             method="PUT", headers=session, body={"expected_revision": 0, "guardrail": {"allowed_models": [BLUE]}})
        narrowed = response(port, mix, auth, scoped=True)
        assert narrowed["models"] == public["models"][:1]
        assert narrowed["series"] == [{**accuracy, "scores": accuracy["scores"][:1]}]

        management = f"/v1/projects/{project}/providers{account_scope}"
        inventory, _ = call(port, management, 200, headers=session)
        patch, _ = call(port, management, 200, method="POST", headers=session, body={
            "base_revision": inventory["base_revision"], "change": {
                "kind": "update_price", "offer_id": BLUE, "primary_usd_nanos": 12_345, "output_usd_nanos": 23_456,
            },
        })
        assert patch["catalog_patch"] and "benchmark_snapshot" not in patch["catalog"]
        assert private_series["source"] not in json.dumps(patch)
        patched = json.loads(command(gateway, "catalog", "apply-provider-patch", "--base", base,
                                     "--bundle", write("tenant-offer-patch", patch), cwd=directory, env=settings))
        assert patched["benchmark_snapshot"] == catalog["benchmark_snapshot"]

    promoted = write("fixture-benchmarks-promoted", {
        **catalog, "model_aliases": {**catalog["model_aliases"], ALIAS: GREEN},
    })
    with service("benchmark-promoted", [gateway], directory, dict(env, TOKENCRAFT_CORE_CATALOG=str(promoted)),
                 lambda: ready(port)):
        current = response(port, [ALIAS, BLUE])
        assert current["models"] == [
            {"requested_model": ALIAS, "resolved_model": GREEN},
            {"requested_model": BLUE, "resolved_model": BLUE},
        ]
        assert response(port, [ALIAS], series=accuracy["id"])["series"] == [{**accuracy, "scores": accuracy["scores"][1:2]}]

    unconfigured = deepcopy(catalog)
    del unconfigured["benchmark_snapshot"]
    with service("benchmark-unconfigured", [gateway], directory,
                 dict(env, TOKENCRAFT_CORE_CATALOG=str(write("fixture-without-benchmark", unconfigured))), lambda: ready(port)):
        empty = {
            "version": 1, "models": [{"requested_model": BLUE, "resolved_model": BLUE}], "series": [],
        }
        assert response(port, [BLUE]) == response(port, [BLUE], auth, scoped=True) == empty
    print("PASS reviewed benchmark validation, exact model provenance, scope and private onboarding patches")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-benchmarks-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
