"""Verify public catalog observations across API replicas, restarts, aliases, and rate reloads."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

from smoke_cell_faults import eventually
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import call, command, loopback_port, provision, ready, rehearse, service


CHANNEL = "public-catalog-fixture"
FEED = "/v1/catalog/releases"
RSS = f"{FEED}.rss"


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    original = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    chat = next(offer for offer in original["offers"] if offer["id"] == "fixture-chat")
    private_chat = next(offer for offer in original["offers"] if offer["id"] == "fixture-partner")
    mock = next(offer for offer in original["offers"] if offer["adapter"] == "mock")
    default_port = int(settings["API_GATEWAY_PORT"])

    def prepare(name, sequence, public, target, *, channel=CHANNEL, hidden="fixture-hidden-v1", price=1000):
        def offer(id_, source=chat, provider=chat["provider"]):
            return {**source, "id": id_, "model": id_, "provider": provider,
                    "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": price,
                                "usd_nanos_per_1000_output_tokens": price}}

        catalog = {
            "version": 1,
            "offers": [*(offer(id_) for id_ in public), offer(hidden, private_chat, "restricted_release"),
                       {**mock, "model": "fixture-untracked-mock"}],
            "model_aliases": {"fixture-stable": target, "fixture-hidden-pointer": hidden},
            "connection_access": {"restricted_release/openai_compatible_chat/fixture-partner": {
                "account": account, "projects": [project],
            }},
        }
        if sequence is not None:
            catalog["public_release"] = {"channel": channel, "sequence": sequence}
        path = directory / f"{name}.json"
        path.write_text(json.dumps(catalog))
        return dict(settings, TOKENCRAFT_CORE_CATALOG=str(path))

    def start(name, env, role="api", port=None, console=None):
        port = port or loopback_port()
        configured = dict(env, API_GATEWAY_PORT=str(port), APP_BASE_URL=console or f"http://localhost:{port}",
                          TOKENCRAFT_PROCESS_ROLE=role)
        return port, service(name, [gateway], directory, configured, lambda: ready(port))

    def read(port, params="", credential=None):
        body, headers = call(port, FEED + params, 200, headers=credential)
        assert headers.get_all("Cache-Control") == ["private, no-store"]
        return body

    def observed(port, sequence):
        eventually(lambda: (read(port)["latest"] or {}).get("sequence") == sequence,
                   f"catalog release {sequence}", timeout=12)
        return read(port)

    def rss(port, credential=None):
        body, headers = call(port, RSS, 200, headers=credential)
        assert headers.get_content_type() == "application/rss+xml"
        assert headers.get_all("Cache-Control") == ["private, no-store"]
        assert headers["X-Content-Type-Options"] == "nosniff"
        root = ElementTree.fromstring(body)
        assert root.tag == "rss" and root.attrib == {"version": "2.0"}
        assert root.find("channel") is not None
        return body, root.find("channel")

    def summary(row):
        return {key: value for key, value in row.items() if key != "observed_at"}

    def watch_path(target=project, organization=account):
        return f"/v1/projects/{target}/catalog-watch?account_id={organization}"

    def watch(port, expected=200, *, headers=session, path=None, before=None):
        route = path or watch_path()
        if before is not None:
            route += f"&before={before}"
        body, response = call(port, route, expected, headers=headers)
        assert response.get_all("Cache-Control") == ["private, no-store"]
        return body

    def update_watch(port, expected=200, *, revision, mark=None, additions=True, aliases=True, channel=CHANNEL):
        body = {"channel": channel, "expected_revision": revision,
                "preferences": {"added_models": additions, "alias_promotions": aliases}}
        if mark is not None:
            body["mark_read_through"] = mark
        return call(port, watch_path(), expected, method="PUT", headers=session, body=body)[0]

    disabled = {"enabled": False, "latest": None, "releases": [], "next_before": None}
    with service("example-untracked", [gateway], directory, settings, lambda: ready(default_port)):
        assert read(default_port) == disabled
        call(default_port, RSS, 404)
        assert watch(default_port)["status"] == "unconfigured"
    assert sql("SELECT count(*) FROM public.gateway_catalog_releases") == "0"
    assert sql("""
        SELECT has_table_privilege(current_user, 'public.gateway_catalog_releases', 'SELECT'),
               has_table_privilege(current_user, 'public.gateway_catalog_releases', 'INSERT'),
               has_table_privilege(current_user, 'public.gateway_catalog_releases', 'UPDATE'),
               has_table_privilege(current_user, 'public.gateway_catalog_releases', 'DELETE')
    """) == "t|t|f|f"

    baseline = prepare("catalog10", 10, ["fixture-alpha"], "fixture-alpha")
    second = prepare("catalog11", 11, ["fixture-beta"], "fixture-beta", hidden="fixture-hidden-v2")
    price_only = prepare("catalog12", 12, ["fixture-beta"], "fixture-beta", hidden="fixture-hidden-v3", price=1300)
    newest = prepare("catalog13", 13, ["fixture-beta", "fixture-gamma"], "fixture-gamma")
    untracked = prepare("untracked", None, ["fixture-other-example"], "fixture-other-example")
    with ExitStack() as apps:
        def launch(name, env, role="api", console=None):
            port, running = start(name, env, role, console=console)
            apps.enter_context(running)
            return port

        initial = launch("release-baseline", baseline)
        first = observed(initial, 10)
        assert first["enabled"] and first["releases"] == []
        assert first["rss_path"] == RSS and rss(initial)[1].findall("item") == []
        baseline_watch = watch(initial)
        assert baseline_watch["latest"]["baseline"] and baseline_watch["releases"] == []
        assert baseline_watch["settings"]["revision"] == 0
        assert update_watch(initial, revision=0, mark=10)["settings"]["revision"] == 1
        watch(initial, 401, headers={})
        nonce = launch("release-baseline-restart", baseline)
        assert observed(nonce, 10) == first
        primary = launch("release-promote", second)
        duplicate = launch("release-promote-peer", second, "combined", console=f"http://localhost:{primary}")
        published = observed(primary, 11)
        assert observed(duplicate, 11) == observed(initial, 11) == published
        assert [summary(row) for row in published["releases"]] == [{
            "sequence": 11, "previous_sequence": 10, "added_models": ["fixture-beta"],
            "retired_models": ["fixture-alpha"],
            "alias_promotions": [{"alias": "fixture-stable", "previous_model": "fixture-alpha", "model": "fixture-beta"}],
        }]
        before_price, first_xml = rss(primary)
        assert rss(duplicate, session)[0] == before_price
        assert rss(primary, {"Host": "untrusted.invalid", "X-Forwarded-Host": "untrusted.invalid"})[0] == before_price
        assert first_xml.findtext("link") == f"http://localhost:{primary}/models/releases"
        [item] = first_xml.findall("item")
        assert item.findtext("link") == f"http://localhost:{primary}/models/releases?before=12#catalog-release-11"
        assert item.find("guid").attrib == {"isPermaLink": "false"}
        assert item.findtext("guid").endswith(f"?channel={CHANNEL}&sequence=11")
        assert item.findtext("pubDate") == first_xml.findtext("lastBuildDate")
        assert "Alias fixture-stable moved from fixture-alpha to fixture-beta." in item.findtext("description")
        assert {category.text for category in item.findall("category")} == {
            "addition", "retirement", "alias-promotion", "fixture-alpha", "fixture-beta", "fixture-stable",
        }
        price_api = launch("release-price-only", price_only)
        priced = observed(price_api, 12)
        assert priced["releases"] == published["releases"]
        assert rss(primary)[0] == before_price
        current = launch("release-current", newest)
        report = observed(current, 13)
        assert report == read(current, credential=session)
        assert [row["sequence"] for row in report["releases"]] == [13, 11]
        assert summary(report["releases"][0]) == {
            "sequence": 13, "previous_sequence": 12, "added_models": ["fixture-gamma"], "retired_models": [],
            "alias_promotions": [{"alias": "fixture-stable", "previous_model": "fixture-beta", "model": "fixture-gamma"}],
        }
        public, _ = call(current, "/v1/catalog/models", 200)
        assert not any(model["id"].startswith("fixture-hidden") for model in public["models"])
        scoped, _ = call(current, f"/v1/catalog/models/scoped?account_id={account}&project_id={project}", 200, headers=session)
        assert any(model["id"] == "fixture-hidden-v1" for model in scoped["models"])
        encoded = json.dumps(report)
        assert not any(secret_marker in encoded for secret_marker in (
            "fixture-hidden", "fixture-untracked-mock", "restricted_release", account, project,
            "fixture-chat", "fixture-partner", "usd_nanos", "http:",
        ))
        rss_body, xml = rss(current)
        assert [item.findtext("title") for item in xml.findall("item")] == ["Catalog release 13", "Catalog release 11"]
        assert not any(marker.encode() in rss_body for marker in (
            "fixture-hidden", "fixture-untracked-mock", "restricted_release", account, project,
            "fixture-chat", "fixture-partner", "usd_nanos",
        ))
        page = read(current, "?limit=1")
        assert page["releases"] == report["releases"][:1] and page["next_before"] == 13
        prior = read(current, "?limit=1&before=13")
        assert prior["latest"] == report["latest"] and prior["releases"] == report["releases"][1:]
        assert prior["next_before"] is None
        call(current, FEED + "?limit=0", 400)
        call(current, FEED + "?before=-1", 400)
        call(current, FEED + "?channel=other", 400)

        assert read(launch("release-untracked-example", untracked)) == disabled
        other = prepare("catalog-other", 1, ["fixture-other-stream"], "fixture-other-stream", channel="independent")
        assert observed(launch("release-other-channel", other), 1)["releases"] == []
        assert read(current) == report
        conflict = prepare("catalog-conflict", 13, ["fixture-conflict"], "fixture-conflict")
        conflict_api = launch("release-conflict", conflict)
        assert observed(conflict_api, 13) == report
        eventually(lambda: "catalog release sequence reused" in (directory / "release-conflict.log").read_text(),
                   "conflicting publication diagnosis", timeout=8)
        assert watch(conflict_api)["status"] == "publication_mismatch" and watch(conflict_api)["releases"] == []
        assert observed(launch("release-older-restart", baseline), 13) == report
        worker = prepare("worker-only", 14, ["fixture-worker-only"], "fixture-worker-only")
        launch("worker-only", worker, "worker")
        assert observed(current, 13) == report
        assert sql("SELECT string_agg(sequence::text, ',' ORDER BY sequence) FROM public.gateway_catalog_releases WHERE channel = :'channel'",
                   channel=CHANNEL) == "10,11,12,13"

        check = json.loads(command(gateway, "catalog", "check-rate-feed", "--catalog", newest["TOKENCRAFT_CORE_CATALOG"],
                                   cwd=directory, env=newest))
        rate_path = directory / "fixture-published-rates.json"

        def rate_file(value, observed_at):
            rates = {"base_revision": check["base_revision"], "observed_at": observed_at.isoformat(),
                     "valid_until": (observed_at + timedelta(hours=1)).isoformat(), "rates": {
                         "fixture-gamma": {"source_url": "https://fixture.invalid/rates", "schedule": {
                             "kind": "text", "usd_nanos_per_1000_input_tokens": value,
                             "usd_nanos_per_1000_output_tokens": value,
                         }},
                     }}
            candidate = rate_path.with_suffix(".next")
            candidate.write_text(json.dumps(rates))
            candidate.replace(rate_path)

        now = datetime.now(timezone.utc)
        rate_file(1050, now - timedelta(seconds=2))
        rates = launch("release-with-rate-feed", dict(newest, TOKENCRAFT_DEMO_RATE_FEED=str(rate_path)))
        previous_rate = call(rates, "/v1/catalog/models", 200)[0]["revision"]
        assert observed(rates, 13) == report
        rate_file(1100, now)
        eventually(lambda: call(rates, "/v1/catalog/models", 200)[0]["revision"] != previous_rate,
                   "checked rate reload", timeout=20)
        assert observed(rates, 13) == report
        alias_only = prepare("catalog15", 15, ["fixture-beta", "fixture-gamma"], "fixture-beta")
        alias_api = launch("release-alias-only", alias_only)
        alias_report = observed(alias_api, 15)
        assert summary(alias_report["releases"][0]) == {
            "sequence": 15, "previous_sequence": 13, "added_models": [], "retired_models": [],
            "alias_promotions": [{"alias": "fixture-stable", "previous_model": "fixture-gamma", "model": "fixture-beta"}],
        }

        inbox = watch(alias_api)
        assert inbox["status"] == "ready" and inbox["latest"]["sequence"] == 15
        assert inbox["settings"]["read_through"] == 10
        assert [entry["sequence"] for entry in inbox["releases"]] == [15, 13, 11]
        recent, prior, first_visible = inbox["releases"]
        assert recent["alias_promotions"] == [{"alias": "fixture-stable", "model": "fixture-beta"}]
        assert prior["alias_promotions"] == [] and prior["added_models"] == ["fixture-gamma"]
        assert first_visible["added_models"] == ["fixture-beta"] and all(entry["unread"] for entry in inbox["releases"])
        assert not any(value in json.dumps(inbox) for value in ("fixture-alpha", "fixture-hidden", "retired_models", "previous_model"))
        assert watch(current)["latest"]["sequence"] == 13
        assert watch(initial)["latest"]["sequence"] == 10 and watch(initial)["releases"] == []
        assert [entry["sequence"] for entry in watch(alias_api, before=15)["releases"]] == [13, 11]
        update_watch(alias_api, 400, revision=1, mark=14)
        update_watch(alias_api, 400, revision=1, mark=16)
        update_watch(alias_api, 409, revision=1, channel="independent", mark=1)
        acknowledged = update_watch(alias_api, revision=1, mark=13)
        assert acknowledged["settings"]["revision"] == 2 and acknowledged["settings"]["read_through"] == 13
        assert update_watch(alias_api, revision=1, mark=13) == acknowledged
        assert [entry["unread"] for entry in watch(alias_api)["releases"]] == [True, False, False]
        updated = update_watch(alias_api, revision=2, aliases=False)
        assert updated["settings"]["read_through"] == 13 and updated["settings"]["revision"] == 3
        update_watch(alias_api, 409, revision=2, mark=15)
        assert [entry["sequence"] for entry in watch(alias_api)["releases"]] == [13, 11]
        assert watch(rates)["settings"] == updated["settings"]

        other_project, _ = call(alias_api, f"/v1/projects?account_id={account}", 201, headers=session,
                                method="POST", body={"name": "Independent catalog watch"})
        other_path = watch_path(other_project["id"])
        assert watch(alias_api, path=other_path)["settings"]["revision"] == 0
        policy = f"/v1/routing-policy?account_id={account}&project_id={other_project['id']}"
        initial_policy, _ = call(alias_api, policy, 200, headers=session)
        call(alias_api, policy, 200, headers=session, method="PUT",
             body={"expected_revision": initial_policy["revision"], "policy": {"allowed_providers": []}})
        blocked = watch(alias_api, path=other_path)
        assert blocked["latest"]["sequence"] == 15 and blocked["releases"] == []

        stranger, unrelated_account, _ = provision(alias_api)
        watch(alias_api, 404, headers=stranger)
        user = sql("SELECT user_id FROM account_members WHERE account_id = :'account' AND role = 'owner'", account=unrelated_account)
        sql("""INSERT INTO account_members (id, account_id, user_id, role)
               VALUES (:'id', :'account', :'user', 'admin')""",
            id="mem_0" + token_hex(13)[:25], account=account, user=user)
        assert watch(alias_api, headers=stranger)["settings"]["revision"] == 0

        removed = prepare("catalog16", 16, ["fixture-beta"], "fixture-beta")
        removed_api = launch("release-removed-target", removed)
        observed(removed_api, 16)
        filtered = watch(removed_api)
        assert filtered["settings"] == updated["settings"]
        assert [entry["sequence"] for entry in filtered["releases"]] == [11]
        assert "fixture-gamma" not in json.dumps(filtered)

    print("PASS catalog release and RSS baseline, scoped watch filters, persistent acknowledgements, paging, and publication fences")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-catalog-releases-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
