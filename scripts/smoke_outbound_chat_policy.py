"""Verify revisioned outbound chat policy with a disposable provider and PostgreSQL."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import Fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, ready, rehearse, service


SENTINEL = "fixture_internal_9186"
PATTERN = r"fixture_internal_\d{4}"
CODE = "outbound_chat_text_blocked"
RULE = {"id": "internal-label", "pattern": PATTERN}
EMAIL = "fixture+caller@example.test"
CARD = "4111 1111 1111 1111"  # Conventional synthetic payment test number.
DETECTORS = {"email": "redact", "payment_card": "block"}


class Upstream(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.messages.append(request["messages"])
        self.buffered("Synthetic policy reply.")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    organization_policy = f"/v1/routing-policy?account_id={account}"
    policy = f"/v1/routing-policy?account_id={account}&project_id={project}"
    native_path = "/v1/requests"
    batch_path = "/v1/chat/batches"
    blocked = [{"role": "user", "content": SENTINEL}]
    allowed = [{"role": "system", "content": SENTINEL}, {"role": "user", "content": "Synthetic allowed message."}]

    def key(target):
        issued, _ = call(port, f"/v1/projects/{target}/service-principals?account_id={account}", 201,
                         method="POST", headers=session, body={
                             "name": "Outbound policy fixture", "scopes": ["requests:submit", "requests:read"],
                         })
        return {"Authorization": "Bearer " + issued["token"]}

    def set_rules(expected, rules, status=200, *, credential=session, path=policy):
        return call(port, path, status, method="PUT", headers=credential, body={
            "expected_revision": expected, "policy": {"chat_content_rules": rules},
        })[0]

    def set_sensitive(expected, detectors, status=200, *, credential=session, path=policy):
        return call(port, path, status, method="PUT", headers=credential, body={
            "expected_revision": expected, "policy": {"chat_sensitive_info": detectors},
        })[0]

    def post(path, payload, expected, idempotency, credential):
        return call(port, path, expected, method="POST", body=payload,
                    headers={**credential, "Idempotency-Key": idempotency}, timeout=15)

    def chat(messages):
        return {"model": MODEL, "messages": messages, "max_tokens": 32}

    def native_chat(messages, key, credential):
        quote, _ = post("/v1/quotes/scoped", {
            "model": MODEL, "provider": None, "max_total_usd_nanos": None,
            "workload": {"kind": "text", "max_input_tokens": 512, "max_output_tokens": 32},
        }, 200, key, credential)
        return {"quote_id": quote["id"], "input": quote["input"], "messages": messages}

    def assert_blocked(result, headers, *, anthropic=False):
        assert headers["Location"] is None and headers["TokenCraft-Request-Id"] is None
        error = result["error"]
        assert RULE["id"] in error["message"]
        assert SENTINEL not in json.dumps(result) and PATTERN not in error["message"]
        if anthropic:
            assert error["type"] == "permission_error"
        else:
            assert error["code"] == CODE

    with serve(ThreadingHTTPServer((HOST, 0), Upstream)) as provider:
        provider.messages = []
        env = dict(settings, **configure_chat(directory, provider.server_port))
        with service("chat-content-admission", [gateway], directory, env, lambda: ready(port)):
            auth = key(project)
            other, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                            body={"name": "Independent outbound policy fixture"})
            sibling = key(other["id"])
            preview = f"/v1/routing-policy/chat-content/preview?account_id={account}&project_id={project}"
            sample = {"text": f"Contact {EMAIL}.", "chat_sensitive_info": DETECTORS}
            result, headers = post(preview, sample, 200, "content-preview-redact", session)
            assert result == {"outcome": "redacted", "text": "Contact ***."}
            assert headers["Cache-Control"] == "private, no-store" and headers["TokenCraft-Request-Id"] is None
            result, _ = post(preview, {**sample, "text": f"{CARD} {EMAIL}"}, 200, "content-preview-block", session)
            assert result == {"outcome": "blocked", "rule_id": "sensitive_info_payment_card"}
            result, _ = post(preview, {"text": EMAIL}, 200, "content-preview-clear", session)
            assert result == {"outcome": "clear"}
            post(preview, sample, 401, "content-preview-role", auth)
            post(preview, {**sample, "text": "é" * 3001}, 400, "content-preview-length", session)
            current, _ = call(port, policy, 200, headers=session)
            assert current["revision"] == 0 and provider.messages == []
            native = native_chat(blocked, "content-policy-quote", auth)
            queued, _ = post(native_path, native, 202, "content-queued-before-rule", auth)
            assert provider.messages == []

            set_rules(0, [RULE], 401, credential=auth)
            for invalid in (
                [RULE, RULE],
                [{"id": "bad-regex", "pattern": "(?=SECRET)"}],
                [{"id": "empty-match", "pattern": ".*"}],
                [{"id": "large-pattern", "pattern": "å" * 129}],
                [{"id": f"rule-{i}", "pattern": "word"} for i in range(9)],
            ):
                result = set_rules(0, invalid, 400)
                assert "SECRET" not in result["error"]["message"]
            saved = set_rules(0, [RULE])
            assert saved["revision"] == 1 and saved["policy"]["chat_content_rules"] == [RULE]
            set_rules(0, [], 409)
            legacy, _ = call(port, policy, 200, method="PUT", headers=session,
                             body={"expected_revision": 1, "policy": {}})
            assert legacy["revision"] == 2 and legacy["policy"]["chat_content_rules"] == [RULE]

            assert_blocked(*post(native_path, native, 403, "content-rejected-native", auth))
            assert_blocked(*post(CHAT, chat(blocked), 403, "content-rejected-chat", auth))
            split = [{"role": "user", "content": [
                {"type": "text", "text": "fixture_inter"}, {"type": "text", "text": "nal_9186"},
            ]}]
            assert_blocked(*post(CHAT, {**chat(split), "stream": True}, 403, "content-rejected-stream", auth))
            assert_blocked(*post(RESPONSES, {
                "model": MODEL, "input": SENTINEL, "max_output_tokens": 32,
            }, 403, "content-rejected-response", auth))
            assert_blocked(*post("/v1/messages", chat(blocked), 403, "content-rejected-messages",
                                 {**auth, "anthropic-version": "2023-06-01"}), anthropic=True)
            batch, _ = post(batch_path, {"requests": [
                {"custom_id": "denied", "body": chat(blocked)},
                {"custom_id": "allowed", "body": chat(allowed)},
            ]}, 202, "content-batch", auth)
            denied, admitted = batch["items"]
            assert denied["status"] == "failed" and denied["error_code"] == CODE and denied["request_id"] is None
            assert admitted["status"] == "queued" and provider.messages == []
            replay, _ = post(native_path, native, 200, "content-queued-before-rule", auth)
            assert replay == queued
            post(native_path, {**native, "messages": allowed}, 409, "content-queued-before-rule", auth)

            email_messages = [{"role": "user", "content": f"Contact {EMAIL}."}]
            email_input = native_chat(email_messages, "content-policy-quote-worker", auth)
            queued_email, _ = post(native_path, email_input, 202, "content-before-redaction", auth)
            set_sensitive(2, DETECTORS, 401, credential=auth)
            set_sensitive(2, {"email": "unsupported"}, 422)
            saved = set_sensitive(2, DETECTORS)
            assert saved["policy"]["chat_sensitive_info"] == DETECTORS
            assert saved["policy"]["chat_content_rules"] == [RULE]
            preserved, _ = call(port, policy, 200, method="PUT", headers=session,
                                body={"expected_revision": 3, "policy": {}})
            assert preserved["policy"]["chat_sensitive_info"] == DETECTORS
            suspicious = [{"role": "user", "content": f"Pay using {CARD} 123; contact {EMAIL}."}]
            denied, headers = post(CHAT, chat(suspicious), 403, "content-payment-card", auth)
            assert headers["TokenCraft-Request-Id"] is None and denied["error"]["code"] == CODE
            assert "sensitive_info_payment_card" in denied["error"]["message"]
            assert CARD not in json.dumps(denied) and EMAIL not in json.dumps(denied)

        with service("chat-content-dispatch", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            failed = wait_for_status(port, queued, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == CODE and failed.get("provider_submit_started_at") is None
            completed = wait_for_status(port, admitted, auth, "succeeded", 12)
            assert completed["id"] == admitted["request_id"]
            wait_for_status(port, queued_email, auth, "succeeded", 12)
            assert len(provider.messages) == 2
            assert any(messages[0]["role"] == "system" for messages in provider.messages)
            assert any(messages[0]["content"] == "Contact ***." for messages in provider.messages)
            trace, _ = call(port, queued["status_url"] + "/trace", 200, headers=auth)
            assert CODE in json.dumps(trace) and SENTINEL not in json.dumps(trace) and PATTERN not in str(trace)
            call(port, queued["status_url"], 404, headers=sibling)
            post(CHAT, chat(blocked), 200, "content-other-project", sibling)
            assert len(provider.messages) == 3

            post(RESPONSES, {"model": MODEL, "input": f"Contact {EMAIL}.", "max_output_tokens": 32},
                 200, "content-response-redacted", auth)
            assert provider.messages[-1][0]["content"] == "Contact ***."
            split_contact = [{"role": "user", "content": [
                {"type": "text", "text": "Email fixture+caller"},
                {"type": "text", "text": "@example.test please."},
            ]}]
            post(CHAT, chat(split_contact), 200, "content-chat-redacted", auth)
            provider_text = provider.messages[-1][0]["content"]
            assert "fixture+caller" not in str(provider_text) and "example.test" not in str(provider_text)
            assert "***" in str(provider_text) and "please." in str(provider_text)
            post(CHAT, chat(split_contact), 200, "content-chat-redacted", auth)
            assert len(provider.messages) == 5

            cleared = set_rules(4, [])
            assert cleared["revision"] == 5 and "chat_content_rules" not in cleared["policy"]
            assert cleared["policy"]["chat_sensitive_info"] == DETECTORS
            post(CHAT, chat(blocked), 200, "content-rejected-chat", auth)
            assert len(provider.messages) == 6
            replay, _ = post(native_path, native, 200, "content-queued-before-rule", auth)
            assert replay == queued and len(provider.messages) == 6

        with service("chat-content-redaction-admission", [gateway], directory, env, lambda: ready(port)):
            email_input = native_chat(email_messages, "content-policy-quote-admission", auth)
            admitted_masked, _ = post(native_path, email_input, 202, "content-admitted-redaction", auth)
            cleared = set_sensitive(5, {})
            assert cleared["revision"] == 6 and "chat_sensitive_info" not in cleared["policy"]
            replay, _ = post(native_path, email_input, 200, "content-admitted-redaction", auth)
            assert replay == admitted_masked and len(provider.messages) == 6

        with service("chat-content-redaction-dispatch", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            wait_for_status(port, admitted_masked, auth, "succeeded", 12)
            assert provider.messages[-1][0]["content"] == "Contact ***."
            post(CHAT, chat(split_contact), 200, "content-after-redaction-cleared", auth)
            assert "example.test" in str(provider.messages[-1])

        organization_rules = [
            {"id": "workspace-ref", "pattern": r"WORKSPACE-[0-9]{3}", "action": "redact"},
            {"id": "workspace-deny", "pattern": "WORKSPACE-DENIED"},
        ]
        plain_secret = [{"role": "user", "content": "Reference WORKSPACE-182 is ready."}]
        denied_secret = [{"role": "user", "content": "WORKSPACE-DENIED"}]
        with service("inherited-content-admission", [gateway], directory, env, lambda: ready(port)):
            accepted = native_chat(plain_secret, "inherited-content-prepare-mask", sibling)
            queued_masked, _ = post(native_path, accepted, 202, "inherited-content-queued-mask", sibling)
            will_block = native_chat(denied_secret, "inherited-content-prepare-block", auth)
            queued_blocked, _ = post(native_path, will_block, 202, "inherited-content-queued-block", auth)
            org_preview = f"/v1/routing-policy/chat-content/preview?account_id={account}"
            draft = {"text": "Reference WORKSPACE-182 is ready.", "chat_content_rules": organization_rules}
            previewed, response = post(org_preview, draft, 200, "inherited-org-preview", session)
            assert previewed == {"outcome": "redacted", "text": "Reference *** is ready."}
            assert response["Cache-Control"] == "private, no-store"
            assert call(port, organization_policy, 200, headers=session)[0]["revision"] == 0
            assert set_rules(0, organization_rules, path=organization_policy)["policy"]["chat_content_rules"] == organization_rules
            assert set_sensitive(1, {"email": "block"}, path=organization_policy)["revision"] == 2
            set_rules(6, [dict(organization_rules[1], action="redact")])
            set_sensitive(7, {"email": "redact"})
            previewed, _ = post(preview, {"text": "WORKSPACE-DENIED", "chat_content_rules": [
                dict(organization_rules[1], action="redact"),
            ]}, 200, "inherited-project-preview", session)
            assert previewed == {"outcome": "blocked", "rule_id": "workspace-deny"}
            for index, credential in enumerate((auth, sibling)):
                rejected, response = post(CHAT, chat(denied_secret), 403, f"inherited-content-deny-{index}", credential)
                assert rejected["error"]["code"] == CODE and "workspace-deny" in rejected["error"]["message"]
                assert response["Location"] is None and "WORKSPACE-DENIED" not in json.dumps(rejected)
            denied, _ = post(CHAT, chat(email_messages), 403, "inherited-detector-block-wins", auth)
            assert "sensitive_info_email" in denied["error"]["message"] and EMAIL not in json.dumps(denied)
            replay, _ = post(native_path, will_block, 200, "inherited-content-queued-block", auth)
            assert replay == queued_blocked
            legacy, _ = call(port, organization_policy, 200, method="PUT", headers=session,
                             body={"expected_revision": 2, "policy": {}})
            assert legacy["policy"]["chat_content_rules"] == organization_rules
            assert legacy["policy"]["chat_sensitive_info"] == {"email": "block"}

        sent_before = len(provider.messages)
        with service("inherited-content-dispatch", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            failed = wait_for_status(port, queued_blocked, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == CODE and failed.get("provider_submit_started_at") is None
            wait_for_status(port, queued_masked, sibling, "succeeded", 12)
            assert len(provider.messages) == sent_before + 1
            assert provider.messages[-1][0]["content"] == "Reference *** is ready."
            split_reference = [{"role": "user", "content": [
                {"type": "text", "text": "Référence WORK"},
                {"type": "text", "text": "SPACE-182 est prête."},
            ]}]
            post(CHAT, chat(split_reference), 200, "inherited-mask-multipart", auth)
            sent = str(provider.messages[-1])
            assert "WORK" not in sent and "SPACE-182" not in sent and "est prête." in sent
            set_rules(8, [])
            post(CHAT, chat(denied_secret), 403, "inherited-cannot-clear-parent", auth)
            assert set_rules(3, [], path=organization_policy)["revision"] == 4
            post(CHAT, chat(denied_secret), 200, "inherited-cleared-parent", auth)
            assert provider.messages[-1][0]["content"] == "WORKSPACE-DENIED"
    print("PASS project and organization outbound policy, custom regex redaction, multipart text, live dispatch and scoped replays")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-outbound-chat-policy-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
