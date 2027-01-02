"""Verify compatible model discovery against scoped catalog and guardrail evidence."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import HOST, call, command, loopback_port, ready, rehearse, service


ALIAS = "latest-discovery-fixture"
KNOWN = "known-discovery-fixture"
UNKNOWN = "unknown-discovery-fixture"
PRIVATE = "private-discovery-fixture"
PRIVATE_BINDING = "private-chat-discovery"
AUTHOR, OTHER_AUTHOR = "studio-labs", "independent-research"
FAMILY, PRIVATE_AUTHOR, PRIVATE_FAMILY = "studio-text", "private-author", "private-family"


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    account_query = f"?account_id={account}"
    with service("model-discovery-setup", [gateway], directory, settings, lambda: ready(port)):
        sibling, _ = call(port, f"/v1/projects{account_query}", 201, method="POST", headers=session,
                          body={"name": "Private discovery project"})
    other_project = sibling["id"]

    endpoint = loopback_port()
    env = dict(settings, **configure_chat(directory, endpoint))
    path = Path(env["TOKENCRAFT_CORE_CATALOG"])
    catalog = json.loads(path.read_text())
    base, = catalog["offers"]

    def offer(name, model, provider, features, *, context=None, completion=None, input_images=False, private=False, handling=None):
        limits = {}
        if context is not None:
            limits["context_length"] = context
        if completion is not None:
            limits["max_completion_tokens"] = completion
        inputs = {"reference_image": {"media_types": ["image/png"], "min_count": 0,
                                      "max_count": 1, "max_bytes": 4096}} if input_images else {}
        result = {
            **base, "id": name, "model": model, "provider": provider,
            "local_binding": PRIVATE_BINDING if private else base["local_binding"],
            "capabilities": [{"kind": "chat", "inputs": inputs, "features": features, "output": {"formats": ["json"]}}],
            **({"chat_limits": limits} if limits else {}),
        }
        result.pop("data_handling", None)
        if handling is not None:
            result["data_handling"] = handling
        return result

    catalog["offers"] = [
        offer("compact", MODEL, "self_hosted", ["text_output", "tool_calls"], context=4096, completion=512,
              handling={"processing_regions": ["eu-west"], "retention_seconds": 0}),
        offer("extended", MODEL, "openrouter", ["text_output", "structured_output"], context=16384, completion=1024,
              input_images=True, handling={"processing_regions": ["eu-west", "us-east"], "retention_seconds": 86400}),
        offer("largest", KNOWN, "self_hosted", ["text_output"], context=32768, completion=1024,
              handling={"processing_regions": ["eu-west"], "retention_seconds": 3600}),
        offer("unmeasured", UNKNOWN, "self_hosted", ["text_output"]),
        offer("sibling-extra", MODEL, "self_hosted", ["text_output", "audio_output", "tool_calls", "structured_output"],
              context=65536, completion=8192, private=True),
        offer("sibling-only", PRIVATE, "self_hosted", ["text_output"], context=131072, completion=8192, private=True,
              handling={"processing_regions": ["eu-west"], "retention_seconds": 300}),
        offer("sibling-zero", PRIVATE, "self_hosted", ["text_output"], context=65536, completion=4096, private=True,
              handling={"processing_regions": ["us-east"], "retention_seconds": 0}),
    ]
    for row, (prompt, completion) in zip(catalog["offers"], [
        (1000, 9000), (8000, 1000), (6000, 1), (0, 0), (1000, 1), (2000, 1), (8000, 2000),
    ]):
        row["pricing"] = dict(row["pricing"], usd_nanos_per_1000_input_tokens=prompt, usd_nanos_per_1000_output_tokens=completion)
    catalog["rate_feed_offers"] = ["extended", "unmeasured"]
    catalog["model_aliases"] = {ALIAS: MODEL}
    catalog["model_metadata"] = {
        MODEL: {"author": AUTHOR, "family": FAMILY},
        KNOWN: {"author": OTHER_AUTHOR, "family": FAMILY},
        PRIVATE: {"author": PRIVATE_AUTHOR, "family": PRIVATE_FAMILY},
    }
    catalog["connection_access"] = {
        f"self_hosted/openai_compatible_chat/{PRIVATE_BINDING}": {"account": account, "projects": [other_project]},
    }
    path.write_text(json.dumps(catalog))
    bindings_path = Path(env["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
    bindings = json.loads(bindings_path.read_text())
    bindings["bindings"].append({"name": PRIVATE_BINDING, "endpoint": f"http://{HOST}:{loopback_port()}{CHAT}",
                                 "revision": "scoped-discovery-tenant", "tenant_keys": True,
                                 "key_env": "TOKENCRAFT_LOCAL_CHAT_KEY_DISCOVERY"})
    bindings_path.write_text(json.dumps(bindings))
    env.update(TOKENCRAFT_LOCAL_CHAT_KEY_DISCOVERY=token_hex(32), TOKENCRAFT_PROVIDER_CREDENTIAL_KEY=token_hex(32))
    invalid = directory / "invalid-model-metadata.json"
    for model, metadata in ((ALIAS, {"author": AUTHOR}), (MODEL, {"family": "InvalidFamily"}), (MODEL, {})):
        invalid.write_text(json.dumps({**catalog, "model_metadata": {model: metadata}}))
        rejected = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", invalid], cwd=directory,
                                  env=os.environ | env, capture_output=True, text=True, timeout=10)
        assert rejected.returncode != 0 and "model_metadata" in rejected.stderr, rejected.stderr
    binding_check = command(gateway, "catalog", "check-bindings", "--catalog", path, cwd=directory, env=env)
    assert len(json.loads(binding_check)["offers"]) == len(catalog["offers"])
    base_revision = json.loads(command(gateway, "catalog", "check-rate-feed", "--catalog", path,
                                       cwd=directory, env=env))["base_revision"]
    rate_feed = directory / "discovery-rates.json"
    now = datetime.now(timezone.utc)
    rates = {}
    for row in catalog["offers"]:
        if row["id"] not in catalog["rate_feed_offers"]:
            continue
        expired = row["id"] == "unmeasured"
        schedule = row["pricing"].copy()
        if not expired:
            schedule["usd_nanos_per_1000_input_tokens"] += 1
        rates[row["id"]] = {
            "schedule": schedule,
            "source_url": "https://rates.example.test/chat",
            "observed_at": (now - timedelta(minutes=5)).isoformat(),
            "valid_until": (now + timedelta(minutes=-1 if expired else 45)).isoformat(),
        }
    rate_feed.write_text(json.dumps({"base_revision": base_revision, "rates": rates}))
    env["TOKENCRAFT_DEMO_RATE_FEED"] = str(rate_feed)

    with service("compatible-model-discovery", [gateway], directory, env, lambda: ready(port)):
        def key(project_id, name, scopes, client_ref=None):
            grant, _ = call(port, f"/v1/projects/{project_id}/service-principals{account_query}",
                            201, method="POST", headers=session, body={"name": name, "scopes": scopes, "client_ref": client_ref})
            return grant["principal_id"], {"Authorization": "Bearer " + grant["token"]}

        principal, auth = key(project, "Discovery", ["requests:submit"])
        _, sibling_auth = key(other_project, "Private discovery", ["requests:submit"])
        _, read_only = key(project, "Read-only discovery", ["requests:read"])
        _, directory_client = key(project, "Directory client", ["requests:submit"], client_ref="directory:studio")

        def directory(headers=auth, expected=200, **scope):
            query = "?" + urlencode(scope) if scope else ""
            return call(port, "/v1/catalog/providers/scoped" + query, expected, headers=headers)

        def retrieve(filters=None, *, headers=auth, expected=200, native=False):
            route = "/v1/catalog/models/scoped" if native else "/v1/models"
            if filters:
                route += "?" + urlencode({name: str(value).lower() if isinstance(value, bool) else value
                                           for name, value in filters.items()})
            return call(port, route, expected, headers=headers)

        public, _ = call(port, "/v1/catalog/models", 200)
        assert {row["id"] for row in public["models"]} == {MODEL, ALIAS, KNOWN, UNKNOWN}
        assert PRIVATE_AUTHOR not in json.dumps(public)
        by_public_id = {row["id"]: row for row in public["models"]}
        assert by_public_id[ALIAS]["model_metadata"] == by_public_id[MODEL]["model_metadata"] == {"author": AUTHOR, "family": FAMILY}
        assert "model_metadata" not in by_public_id[UNKNOWN]
        raw, _ = call(port, "/v1/catalog/offers", 200)
        assert "model_metadata" not in raw and PRIVATE_AUTHOR not in json.dumps(raw)
        assert {row["id"] for row in raw["offers"]} == {"compact", "extended", "largest", "unmeasured"}
        assert all(row["fixture"] is False for row in raw["offers"])
        assert set(raw["rate_valid_until"]) == {"extended", "unmeasured"}
        public_input = {"model": MODEL, "workload": {"kind": "text", "max_input_tokens": 64, "max_output_tokens": 8}}
        quote, _ = call(port, "/v1/quotes", 200, method="POST", body=public_input)
        assert quote["selected_offer_id"] and quote["other_supported_offers"]
        extended = next(row for row in quote["candidates"] if row["offer_id"] == "extended")
        assert extended["rate_valid_until"] == raw["rate_valid_until"]["extended"]
        model_quote, _ = call(port, "/v1/catalog/quotes", 200, method="POST", body=public_input)
        assert quote["id"] == model_quote["id"]
        for response in (public, raw, quote, model_quote):
            serialized = json.dumps(response)
            for field in ("local_binding", "upstream_model", "adapter", "artcraft_reference",
                          "rate_evidence", "source_url", "rates.example.test", PRIVATE_BINDING):
                assert field not in serialized, field
        family_public, _ = call(port, "/v1/catalog/models?" + urlencode({"arch": FAMILY, "model_authors": OTHER_AUTHOR}), 200)
        assert [row["id"] for row in family_public["models"]] == [KNOWN]
        invisible, _ = call(port, "/v1/catalog/models?" + urlencode({"model_authors": PRIVATE_AUTHOR}), 200)
        assert not invisible["models"]
        call(port, "/v1/catalog/models?sort=pricing-low-to-high", 400)
        for authless, status in [({}, 401), (read_only, 403)]:
            retrieve(headers=authless, expected=status)

        listing, headers = retrieve()
        assert listing["object"] == "list" and "total_count" not in listing
        assert "no-store" in headers["Cache-Control"]
        ids = [row["id"] for row in listing["data"]]
        assert ids == sorted([MODEL, ALIAS, KNOWN, UNKNOWN])
        by_id = {row["id"]: row for row in listing["data"]}
        mixed = by_id[MODEL]
        assert by_id[ALIAS]["resolved_model"] == MODEL
        assert by_id[ALIAS]["model_metadata"] == mixed["model_metadata"] == {"author": AUTHOR, "family": FAMILY}
        assert by_id[KNOWN]["context_length"] == 32768
        assert by_id[KNOWN]["max_completion_tokens"] == 1024
        assert "context_length" not in by_id[UNKNOWN]
        assert mixed["architecture"] == {"input_modalities": ["text", "image"], "output_modalities": ["text"]}
        assert mixed["operations"] == ["chat"]
        assert "context_length" not in mixed and "max_completion_tokens" not in mixed
        assert set(mixed["supported_parameters"]) == {"max_tokens", "max_completion_tokens"}
        assert [offer["offer_id"] for offer in mixed["chat_offers"]] == ["compact", "extended"]
        assert mixed["chat_offers"][0]["chat_limits"] == {"context_length": 4096, "max_completion_tokens": 512}
        assert "tools" in mixed["chat_offers"][0]["supported_parameters"]
        assert "response_format" in mixed["chat_offers"][1]["supported_parameters"]
        assert not ({"upstream_model", "binding", "endpoint", "pricing"} & mixed["chat_offers"][0].keys())
        assert mixed["object"] == "model" and mixed["created"] == 0 and mixed["owned_by"] == "unknown"
        assert mixed["links"]["offers"].endswith(f"?account_id={account}&project_id={project}")
        offers, _ = call(port, mixed["links"]["offers"], 200, headers=session)
        assert {offer["id"] for offer in offers["offers"]} == {"compact", "extended"}
        alias_offers, _ = call(port, by_id[ALIAS]["links"]["offers"], 200, headers=session)
        assert alias_offers["resolved_model"] == MODEL and alias_offers["model_metadata"] == offers["model_metadata"]
        for filters in [{"model_authors": f"{AUTHOR},{AUTHOR}"}, {"model_authors": AUTHOR + ","},
                        {"model_authors": ",".join(f"author-{i}" for i in range(17))}, {"arch": "Private Family"},
                        {"arch": f"{FAMILY},{PRIVATE_FAMILY}"}]:
            retrieve(filters, expected=400)
        for filters in [{"model_authors": "unknown-author"}, {"model_authors": AUTHOR, "arch": PRIVATE_FAMILY},
                        {"model_authors": PRIVATE_AUTHOR}, {"model_authors": AUTHOR, "provider": "openrouter", "zdr": True}]:
            assert retrieve(filters)[0]["data"] == []
        matching_metadata = {"model_authors": f"{AUTHOR},{OTHER_AUTHOR}", "arch": FAMILY, "sort": "pricing-low-to-high"}
        metadata_page, _ = retrieve({**matching_metadata, "limit": 1}, native=True)
        assert metadata_page["total_count"] == 3 and [row["id"] for row in metadata_page["models"]] == [KNOWN]
        metadata_tail, _ = retrieve({**matching_metadata, "limit": 2, "offset": 1})
        assert [row["id"] for row in metadata_tail["data"]] == sorted([ALIAS, MODEL])
        same_offer, _ = retrieve({"model_authors": AUTHOR, "arch": FAMILY, "provider": "self_hosted",
                                  "region": "eu-west", "zdr": True, "sort": "pricing-high-to-low"})
        assert [row["id"] for row in same_offer["data"]] == sorted([ALIAS, MODEL])
        assert all(row["chat_price"]["offer_id"] == "compact" for row in same_offer["data"])
        private_metadata, _ = retrieve({"model_authors": PRIVATE_AUTHOR, "arch": PRIVATE_FAMILY}, headers=sibling_auth)
        assert [(row["id"], row["model_metadata"]["author"]) for row in private_metadata["data"]] == [(PRIVATE, PRIVATE_AUTHOR)]

        inventory_path = f"/v1/projects/{project}/providers{account_query}"
        inventory, _ = call(port, inventory_path, 200, headers=session)
        proposal, _ = call(port, inventory_path, 200, method="POST", headers=session, body={
            "base_revision": inventory["base_revision"], "change": {
                "kind": "update_price", "offer_id": "compact", "primary_usd_nanos": 1001, "output_usd_nanos": 9000,
            },
        })
        assert proposal["catalog_patch"] and "model_metadata" not in proposal["catalog"]
        assert PRIVATE_AUTHOR not in json.dumps(proposal)

        rollover_path = path.with_name("new-alias-catalog.json")
        next_catalog = {**catalog, "model_aliases": {ALIAS: KNOWN}}
        del next_catalog["rate_feed_offers"]
        rollover_path.write_text(json.dumps(next_catalog))
        rollover = loopback_port()
        rollover_env = {name: value for name, value in env.items() if name != "TOKENCRAFT_DEMO_RATE_FEED"}
        rollover_env.update(API_GATEWAY_PORT=str(rollover), TOKENCRAFT_CORE_CATALOG=str(rollover_path))
        with service("model-metadata-alias-rollover", [gateway], rollover_path.parent, rollover_env, lambda: ready(rollover)):
            previous_author, _ = call(rollover, "/v1/models?" + urlencode({"q": ALIAS, "model_authors": AUTHOR}), 200, headers=auth)
            assert not previous_author["data"]
            active_author, _ = call(rollover, "/v1/models?" + urlencode({"q": ALIAS, "model_authors": OTHER_AUTHOR}),
                                    200, headers=auth)
            current, = active_author["data"]
            assert current["id"] == ALIAS and current["resolved_model"] == KNOWN
            assert current["model_metadata"] == {"author": OTHER_AUTHOR, "family": FAMILY}
        scoped, cache = directory()
        assert "no-store" in cache["Cache-Control"]
        assert scoped["account_id"] == account and scoped["project_id"] == project and scoped["client_ref"] is None
        assert scoped["catalog_revision"] == offers["catalog_revision"] and scoped["data_requirements"] == {}
        assert {offer["offer_id"] for offer in scoped["offers"]} == {"compact", "extended", "largest", "unmeasured"}
        assert all(offer["data_policy"] == "no_requirements" for offer in scoped["offers"])
        assert all(not ({"upstream_model", "binding", "endpoint", "pricing", "trains_on_prompts"} & offer.keys())
                   for offer in scoped["offers"])
        directory(headers={}, expected=401)
        directory(headers=read_only, expected=403)
        directory(expected=(403, 404), account_id=account, project_id=other_project)
        assert directory(headers=directory_client)[0]["client_ref"] == "directory:studio"
        sibling_directory, _ = directory(headers=sibling_auth)
        assert {"sibling-extra", "sibling-only"} <= {offer["offer_id"] for offer in sibling_directory["offers"]}

        filtered, _ = retrieve({"q": MODEL, "context": 8192, "min_completion_tokens": 1024,
                                 "input_modalities": "text,image", "supported_parameters": "response_format"})
        one, = filtered["data"]
        assert one["id"] == MODEL and one["context_length"] == 16384
        assert [offer["offer_id"] for offer in one["chat_offers"]] == ["extended"]
        for filters in [{"supported_parameters": "tools,response_format"},
                        {"context": 8192, "supported_parameters": "tools"},
                        {"context": 32769}, {"output_modalities": "audio"}]:
            result, _ = retrieve(filters)
            assert result["data"] == []
        for filters in [{"context": 0}, {"limit": 1001}, {"limit": 0}, {"offset": -1},
                        {"supported_parameters": "tools,temperature"}, {"sort": "newest"}]:
            retrieve(filters, expected=(400, 422))

        result, _ = retrieve({"sort": "context-high-to-low", "limit": 2})
        assert result["total_count"] == 4
        assert [row["id"] for row in result["data"]] == [KNOWN, min(MODEL, ALIAS)]
        result, _ = retrieve({"sort": "context-high-to-low", "limit": 2, "offset": 2})
        assert [row["id"] for row in result["data"]] == [max(MODEL, ALIAS), UNKNOWN]
        native, _ = retrieve({"context": 8192, "limit": 1}, native=True)
        assert len(native["models"]) == 1 and native["total_count"] == 3

        lowest, _ = retrieve({"sort": "pricing-low-to-high", "limit": 2})
        assert lowest["total_count"] == 4 and lowest["price_sort_at"]
        assert [row["id"] for row in lowest["data"]] == [KNOWN, min(MODEL, ALIAS)], [
            (row["id"], row.get("chat_price")) for row in lowest["data"]
        ]
        assert lowest["data"][0]["chat_price"]["offer_id"] == "largest"
        offer_price = lowest["data"][1]["chat_price"]
        assert offer_price["offer_id"] == "extended"
        assert offer_price["usd_nanos_per_1000_input_tokens"] == 8001
        assert offer_price["usd_nanos_per_1000_output_tokens"] == 1000
        assert offer_price["rate_evidence"]["source_url"] == "https://rates.example.test/chat"
        higher, _ = retrieve({"sort": "pricing-high-to-low", "limit": 3, "offset": 1}, native=True)
        assert higher["total_count"] == 4 and higher["price_sort_at"]
        assert [row["id"] for row in higher["models"]] == [max(MODEL, ALIAS), KNOWN, UNKNOWN]
        assert "chat_price" not in higher["models"][-1]
        priced_controls, _ = retrieve({"sort": "pricing-high-to-low", "supported_parameters": "tools"})
        assert [row["id"] for row in priced_controls["data"]] == sorted([MODEL, ALIAS])
        assert all(row["chat_price"]["offer_id"] == "compact" for row in priced_controls["data"])

        eu_zero, _ = retrieve({"region": "eu-west", "zdr": True, "sort": "pricing-low-to-high", "limit": 1})
        assert eu_zero["total_count"] == 2 and [row["id"] for row in eu_zero["data"]] == [min(MODEL, ALIAS)]
        matching, = eu_zero["data"]
        assert matching["context_length"] == 4096 and matching["architecture"]["input_modalities"] == ["text"]
        chosen, = matching["chat_offers"]
        assert chosen["offer_id"] == matching["chat_price"]["offer_id"] == "compact"
        assert chosen["data_handling"] == matching["chat_price"]["data_handling"] == {
            "processing_regions": ["eu-west"], "retention_seconds": 0,
        }
        assert "tools" in matching["supported_parameters"] and "response_format" not in matching["supported_parameters"]
        european, _ = retrieve({"region": "eu-west", "sort": "pricing-high-to-low"}, native=True)
        assert [row["id"] for row in european["models"]] == [*sorted([MODEL, ALIAS]), KNOWN]
        assert [row["chat_price"]["offer_id"] for row in european["models"]] == ["compact", "compact", "largest"]
        retained, _ = retrieve({"zdr": False, "region": "eu-west"})
        assert [row["id"] for row in retained["data"]] == [KNOWN]
        retained_anywhere, _ = retrieve({"zdr": False})
        assert {row["id"] for row in retained_anywhere["data"]} == {MODEL, ALIAS, KNOWN}
        for extra in [{"input_modalities": "image"}, {"provider": "openrouter"}, {"supported_parameters": "response_format"}]:
            result, _ = retrieve({"region": "eu-west", "zdr": True, **extra})
            assert result["data"] == []
        for invalid in [{"region": "EU-west"}, {"region": "eu-west,us-east"}, {"region": "x"}, {"zdr": "unknown"}]:
            retrieve(invalid, expected=(400, 422))
        public_filtered, _ = call(port, "/v1/catalog/models?region=eu-west&zdr=true", 200)
        assert {row["id"] for row in public_filtered["models"]} == {MODEL, ALIAS}
        assert not {"providers", "price_sort_at"} & public_filtered.keys()
        assert all(not {"chat_offers", "chat_price", "data_handling"} & row.keys() for row in public_filtered["models"])

        sibling_models, _ = retrieve({"supported_parameters": "tools,response_format"}, headers=sibling_auth)
        assert {row["id"] for row in sibling_models["data"]} == {MODEL, ALIAS}
        assert all([offer["offer_id"] for offer in row["chat_offers"]] == ["sibling-extra"] for row in sibling_models["data"])
        assert all(row["architecture"]["output_modalities"] == ["text", "audio"] for row in sibling_models["data"])
        sibling_models, _ = retrieve({"q": PRIVATE}, headers=sibling_auth)
        assert [row["id"] for row in sibling_models["data"]] == [PRIVATE]
        hidden_price, _ = retrieve({"q": PRIVATE, "sort": "pricing-low-to-high"}, headers=sibling_auth)
        assert "chat_price" not in hidden_price["data"][0]
        call(port, f"/v1/provider-credentials/{PRIVATE_BINDING}{account_query}&project_id={other_project}",
             204, method="PUT", headers=session, body={"expected_version": 0, "key": token_hex(24)})
        private_price, _ = retrieve({"q": PRIVATE, "sort": "pricing-low-to-high"}, headers=sibling_auth)
        assert private_price["data"][0]["chat_price"]["offer_id"] == "sibling-only"
        private_eu, _ = retrieve({"q": PRIVATE, "region": "eu-west"}, headers=sibling_auth)
        assert [candidate["offer_id"] for candidate in private_eu["data"][0]["chat_offers"]] == ["sibling-only"]
        private_zero, _ = retrieve({"q": PRIVATE, "zdr": True}, headers=sibling_auth)
        assert [candidate["offer_id"] for candidate in private_zero["data"][0]["chat_offers"]] == ["sibling-zero"]
        split_privacy, _ = retrieve({"q": PRIVATE, "region": "eu-west", "zdr": True, "sort": "pricing-low-to-high"},
                                    headers=sibling_auth)
        assert split_privacy["data"] == []
        hidden, _ = retrieve({"q": PRIVATE, "zdr": True})
        assert hidden["data"] == []
        private_hidden, _ = retrieve({"q": PRIVATE, "sort": "pricing-low-to-high"})
        assert not private_hidden["data"]
        retrieve({"account_id": account, "project_id": other_project}, expected=(403, 404))

        guardrail = f"/v1/projects/{project}/service-principals/{principal}/guardrail{account_query}"
        call(port, guardrail, 200, method="PUT", headers=session,
             body={"expected_revision": 0, "guardrail": {"allowed_models": [MODEL], "allowed_providers": ["self_hosted"],
                                                        "data_requirements": {"max_retention_seconds": 0}}})
        guarded, _ = retrieve({"limit": 20})
        assert guarded["total_count"] == 2 and {row["id"] for row in guarded["data"]} == {MODEL, ALIAS}
        assert all(row["context_length"] == 4096 for row in guarded["data"])
        assert all(row["architecture"]["input_modalities"] == ["text"] for row in guarded["data"])
        priced_guarded, _ = retrieve({"sort": "pricing-low-to-high"})
        assert all(row["chat_price"]["offer_id"] == "compact" for row in priced_guarded["data"])
        assert retrieve({"zdr": False})[0]["data"] == []
        result, _ = retrieve({"input_modalities": "image"})
        assert result["data"] == []
        protected, _ = directory()
        assert [offer["offer_id"] for offer in protected["offers"]] == ["compact"]
        call(port, f"/v1/projects/{project}/service-principals/{principal}{account_query}",
             204, method="DELETE", headers=session)
        retrieve(expected=401)
        directory(expected=401)

        reports, _ = call(port, "/v1/routing-policy" + account_query + f"&project_id={project}", 200, headers=session)
        call(port, "/v1/routing-policy" + account_query + f"&project_id={project}", 200, method="PUT", headers=session, body={
            "expected_revision": reports["revision"],
            "policy": {"data_requirements": {"allowed_regions": ["eu-west"], "max_retention_seconds": 0}},
        })
        scoped, _ = directory(headers=session, account_id=account, project_id=project)
        rows = {row["offer_id"]: row for row in scoped["offers"]}
        assert {key: row["data_policy"] for key, row in rows.items()} == {
            "compact": "meets_requirements", "extended": "region_unmet", "largest": "retention_unmet", "unmeasured": "region_unmet",
        }
        assert rows["compact"]["data_handling"] == {"processing_regions": ["eu-west"], "retention_seconds": 0}
        assert "data_handling" not in rows["unmeasured"]
        assert rows["largest"]["adapter"] == "openai_compatible_chat"
        assert scoped["data_requirements"] == {"allowed_regions": ["eu-west"], "max_retention_seconds": 0}
        scoped_prices, _ = retrieve({"account_id": account, "project_id": project, "sort": "pricing-low-to-high"},
                                    headers=session, native=True)
        assert [row["id"] for row in scoped_prices["models"] if "chat_price" in row] == sorted([MODEL, ALIAS])
        assert all(row["chat_price"]["offer_id"] == "compact" for row in scoped_prices["models"] if "chat_price" in row)
        for filters in [{"zdr": False}, {"region": "us-east", "zdr": True}]:
            scoped_data, _ = retrieve({"account_id": account, "project_id": project, **filters}, headers=session)
            assert scoped_data["data"] == []
    print("PASS scoped model discovery, reviewed author and family filters, alias rollover, policy, and same-offer price and privacy evidence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-model-discovery-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
