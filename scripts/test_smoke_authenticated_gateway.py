"""Verify the release smoke check withholds the project key until readiness passes."""

from contextlib import redirect_stderr, redirect_stdout
from http.client import HTTPMessage
from io import StringIO
import os
import sys
import unittest
from unittest.mock import Mock, call, patch

import smoke_authenticated_gateway as smoke


REVISION = "a" * 40


def readiness(*, revision=REVISION, cache_control="no-store", age=None):
    headers = HTTPMessage()
    headers["TokenCraft-Source-Revision"] = revision
    if cache_control is not None:
        headers["Cache-Control"] = cache_control
    if age is not None:
        headers["Age"] = age
    return {"ready": True}, headers


class RevisionPreflightTest(unittest.TestCase):
    def test_fal_pilot_requires_a_revision_before_using_a_key(self):
        args = ["smoke_authenticated_gateway.py", "--api", "https://api.example.test", "--fal-pilot"]
        with (patch.object(sys, "argv", args), patch.object(smoke, "Gateway") as gateway,
              redirect_stderr(StringIO()) as stderr):
            with self.assertRaises(SystemExit) as failure:
                smoke.main()
            self.assertEqual(failure.exception.code, 2)
            self.assertIn("requires HTTPS origins and an expected gateway --revision", stderr.getvalue())
            gateway.assert_not_called()

    def test_an_unverified_peer_stops_the_check_before_a_key_is_used(self):
        peers = (readiness(revision="b" * 40), readiness(age="19"), readiness(cache_control=None))
        args = ["smoke_authenticated_gateway.py", "--api", "https://api.example.test",
                "--peer", "https://console.example.test", "--revision", REVISION, "--request-id", "req_Fixture"]
        with (
            patch.object(sys, "argv", args),
            patch.dict(os.environ, TOKENCRAFT_SMOKE_API_KEY="synthetic-fixture-token"),
            patch.object(smoke.ssl, "create_default_context"),
            patch.object(smoke, "Gateway") as gateway,
            patch.object(smoke, "verify_saved_receipt") as verify_receipt,
            redirect_stderr(StringIO()),
        ):
            for peer in peers:
                with self.subTest(headers=peer[1].items()):
                    gateway.reset_mock()
                    gateway.return_value.json.side_effect = [readiness(), peer]
                    with self.assertRaises(SystemExit) as failure:
                        smoke.main()
                    self.assertEqual(failure.exception.code, 1)
                    self.assertEqual([call.args[1] for call in gateway.call_args_list], [None, None])
                    verify_receipt.assert_not_called()

    def test_a_fresh_revision_can_be_served_without_an_age_or_at_age_zero(self):
        with patch.object(smoke, "Gateway") as gateway:
            gateway.return_value.json.side_effect = [readiness(), readiness(age="0")]
            address = smoke.origin("https://api.example.test")
            smoke.verify_revision(address, None, REVISION)
            smoke.verify_revision(address, None, REVISION)
            self.assertEqual([call.args[1] for call in gateway.call_args_list], [None, None])


class ScopedResponseFreshnessTest(unittest.TestCase):
    def test_versioned_check_rejects_mismatched_and_ambiguous_gateway_responses(self):
        gateway = smoke.Gateway(smoke.origin("http://localhost:4000"), "synthetic-fixture-token", None,
                                private_api=True, revision=REVISION)
        for status in (200, 401):
            for revisions in ((), ("b" * 40,), (REVISION, REVISION)):
                with self.subTest(status=status, revisions=revisions):
                    headers = HTTPMessage()
                    headers["Cache-Control"] = "private, no-store"
                    for revision in revisions:
                        headers["TokenCraft-Source-Revision"] = revision
                    response = Mock(status=status, headers=headers)
                    with patch.object(smoke, "HTTPConnection") as connection:
                        connection.return_value.getresponse.return_value = response
                        with self.assertRaisesRegex(RuntimeError, "expected gateway source revision"):
                            gateway.request("/v1/usage", status)
                        response.read.assert_not_called()
                        connection.return_value.close.assert_called_once()

    def test_rejects_aged_or_ambiguous_scoped_responses_before_reading_the_body(self):
        path = "/v1/requests/req_Fixture"
        gateway = smoke.Gateway(smoke.origin("http://localhost:4000"), "synthetic-fixture-token", None,
                                private_api=True)
        for status in (200, 401):
            for ages in (("19",), ("-1",), ("0", "0")):
                with self.subTest(status=status, ages=ages):
                    headers = HTTPMessage()
                    headers["Cache-Control"] = "private, no-store"
                    for age in ages:
                        headers["Age"] = age
                    response = Mock(status=status, headers=headers)
                    response.read.return_value = b"{}"
                    with patch.object(smoke, "HTTPConnection") as connection:
                        connection.return_value.getresponse.return_value = response
                        with self.assertRaisesRegex(RuntimeError, "fresh, private, non-storable"):
                            gateway.request(path, status)
                        response.read.assert_not_called()
                        connection.return_value.close.assert_called_once()

    def test_accepts_private_responses_with_age_zero_or_no_age(self):
        gateway = smoke.Gateway(smoke.origin("http://localhost:4000"), None, None, private_api=True)
        for age in (None, "0"):
            with self.subTest(age=age):
                headers = HTTPMessage()
                headers["Cache-Control"] = "private, no-store"
                if age is not None:
                    headers["Age"] = age
                response = Mock(status=200, headers=headers)
                response.read.return_value = b"{}"
                with patch.object(smoke, "HTTPConnection") as connection:
                    connection.return_value.getresponse.return_value = response
                    self.assertEqual(gateway.request("/v1/usage"), (b"{}", headers))


class FalPilotSubmissionTest(unittest.TestCase):
    image = {"id": "managed_fixture", "provider": "fal", "adapter": "connector_queue", "local_binding": "fal",
             "upstream_model": "example/image", "model": "example",
             "pricing": {"kind": "image", "aspect_ratios": ["1:1"], "usd_nanos_per_image": 3_000_000}}

    def test_pilot_rejects_ambiguous_and_unapproved_private_offers(self):
        for offers in ([], [self.image, self.image], [dict(self.image, local_binding="fal-artcraft")],
                       [dict(self.image, pricing=dict(self.image["pricing"], usd_nanos_per_image=4_000_000))]):
            with self.assertRaises(ValueError):
                smoke.fal_pilot_offer({"version": 1, "offers": offers})

    def test_paid_smoke_pins_cost_and_submits_one_request(self):
        offer = smoke.fal_pilot_offer({"version": 1, "offers": [self.image]})
        run = "release-smoke-fixture"
        usage = {"totals": {"requests": 0}}
        catalog = {"offers": [{"id": offer.id, "provider": offer.provider,
                              "fixture": False, "model": offer.model, "pricing": self.image["pricing"]}]}
        quoted_input = {"model": offer.model, "provider": offer.provider,
                        "max_total_usd_nanos": offer.estimated_usd_nanos,
                        "workload": {"kind": "image", "count": 1, "aspect_ratio": offer.aspect_ratio}}
        quote = {"id": "quote_fixture", "selected_offer_id": offer.id, "pinned_offer_id": offer.id,
                 "input": quoted_input, "candidates": [{"offer_id": offer.id, "provider": offer.provider,
                                                        "estimated_usd_nanos": offer.estimated_usd_nanos}]}
        receipt = {"id": "req_Fixture", "status_url": "/v1/requests/req_Fixture"}
        trace = {"TokenCraft-Trace-Id": "test-trace"}
        gateway = Mock()
        gateway.json.side_effect = [(usage, {}), (catalog, {}), (quote, {}), (receipt, trace)]
        with redirect_stdout(StringIO()):
            smoke.admit(gateway, gateway, run, offer, replay=False)
        self.assertEqual(gateway.json.call_args_list[-2:], [
            call(f"/v1/quotes/scoped?pinned_offer_id={offer.id}", body=quoted_input),
            call("/v1/requests", 202, body={
                "quote_id": quote["id"], "pinned_offer_id": offer.id, "input": quoted_input,
                "app_ref": run, "image_prompt": "Synthetic TokenCraft release check",
            }, idempotency_key=run),
        ])
        self.assertEqual(gateway.json.call_count, 4)

        for extra in ({"local_binding": "private"}, {"upstream_model": "private/model"}, {"fixture": True}):
            gateway.reset_mock()
            leaked = {"offers": [dict(catalog["offers"][0], **extra)]}
            gateway.json.side_effect = [(usage, {}), (leaked, {})]
            with self.assertRaises(RuntimeError):
                smoke.admit(gateway, gateway, run, offer, replay=False)
            self.assertEqual(gateway.json.call_count, 2)

        gateway.reset_mock()
        quote["candidates"][0]["estimated_usd_nanos"] += 1
        gateway.json.side_effect = [(usage, {}), (catalog, {}), (quote, {})]
        with self.assertRaisesRegex(RuntimeError, "expected cost"):
            smoke.admit(gateway, gateway, run, offer, replay=False)
        self.assertEqual(gateway.json.call_count, 3)


if __name__ == "__main__":
    unittest.main()
