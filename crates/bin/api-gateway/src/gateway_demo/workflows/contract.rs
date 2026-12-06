use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::graph::{Graph, ValueType, MAX_INPUT_BYTES};
use super::tool_execution::MAX_ARTIFACT;
use super::tool_plugins::upload_content_types;
use super::{MAX_ACTIVE_RUNS_PER_APP, MAX_ACTIVE_RUNS_PER_WORKFLOW};

pub(super) fn document(graph: &Graph, endpoint: &str, version: i32) -> Value {
    let mut fields = BTreeMap::new();
    let mut required = Vec::new();
    let mut example = BTreeMap::new();
    let mut upload_inputs = BTreeMap::new();
    let mut upload_content = BTreeMap::new();
    for (name, field) in &graph.inputs {
        let (mut schema, sample) = match field.kind {
            ValueType::Text => (
                json!({"type":"string","minLength":1,"maxLength":MAX_INPUT_BYTES}),
                json!("Example value"),
            ),
            ValueType::Boolean => (json!({"type":"boolean"}), json!(false)),
            ValueType::Integer => (json!({"type":"integer","minimum":1,"maximum":32000}), json!(1)),
            ValueType::Parameter => field.parameter.as_ref()
                .map_or_else(|| (json!(false), Value::Null), |parameter| parameter.contract()),
            kind => {
                upload_inputs.insert(name, kind);
                for content_type in upload_content_types(kind) {
                    upload_content.insert(content_type, json!({"schema":{"type":"string","format":"binary"}}));
                }
                (json!({"oneOf":[
                    {
                        "type":"object", "required":["upload_id"], "additionalProperties":false,
                        "properties":{"upload_id":{"type":"string","description":"ID returned by uploadWorkflowInput"}}
                    },
                    {"$ref":"#/components/schemas/WorkflowOutputRef"}
                ]}), json!({"upload_id":"REPLACE_WITH_UPLOAD_ID"}))
            }
        };
        if let (Some(default), Some(schema)) = (&field.default, schema.as_object_mut()) {
            schema.insert("default".into(), json!(default));
        } else {
            required.push(name);
            example.insert(name, sample);
        }
        fields.insert(name, schema);
    }
    let output_types: BTreeMap<_, _> = graph.outputs.iter()
        .filter_map(|(name, node)| graph.output_kind(node).map(|kind| (name, kind)))
        .collect();
    let run = format!("{endpoint}/runs/{{run_id}}");
    let run_id = json!({"in":"path","name":"run_id","required":true,"schema":{"type":"string"}});
    let gateway_error = json!({"$ref":"#/components/responses/GatewayError"});
    let mut accepted = json_response("Run accepted", "WorkflowReceipt");
    accepted["headers"] = json!({
        "Location": {"description":"Relative run status URL","schema":{"type":"string"}},
        "Retry-After": {"description":"Suggested polling delay in seconds","schema":{"type":"integer"}},
    });
    let mut replay = accepted.clone();
    replay["description"] = json!("Previously accepted run returned for the same key and input");
    let mut status = json_response("Run status and permitted outputs", "WorkflowRun");
    status["headers"] = json!({"ETag":{"schema":{"type":"string"}}});
    let throttled = retry_response(&format!(
        "An application can have {MAX_ACTIVE_RUNS_PER_APP} active runs. A workflow can have \
         {MAX_ACTIVE_RUNS_PER_WORKFLOW} active runs across its applications and draft tests. \
         New runs also share the organization's submission rate limit. \
         Wait for Retry-After and retry with the same idempotency key."
    ));
    let mut contract = json!({
        "openapi":"3.1.0", "info":{"title":graph.title,"version":version.to_string()},
        "components":{
            "securitySchemes":{"workflowKey":{"type":"http","scheme":"bearer"}},
            "schemas":schemas(),
            "responses":{"GatewayError":{
                "description":"The gateway could not complete the operation",
                "content":{
                    "application/json":{"schema":{"$ref":"#/components/schemas/GatewayError"}},
                    "text/plain":{"schema":{"type":"string"}}
                }
            }}
        },
        "security":[{"workflowKey":[]}],
        "paths":{
            (format!("{endpoint}/openapi.json")):{"get":{
                "operationId":"getWorkflowContract", "x-workflow-required-scope":"runs:submit",
                "responses":{"200":{"description":"Published OpenAPI document","content":{"application/json":{"schema":{"type":"object"}}}},"default":gateway_error}
            }},
            (format!("{endpoint}/runs")):{"post":{
                "operationId":"invokeWorkflow", "x-workflow-required-scope":"runs:submit",
                "parameters":[{"in":"header","name":"Idempotency-Key","required":true,"schema":{"type":"string","minLength":8,"maxLength":128}}],
                "requestBody":{"required":true,"content":{"application/json":{
                    "schema":{"type":"object","required":["inputs"],"additionalProperties":false,
                        "properties":{
                            "inputs":{"type":"object","additionalProperties":false,"properties":fields,"required":required},
                            "client_ref":{"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$",
                                "description":"Optional opaque customer reference for child requests and usage."},
                            "reuse_run_id":{"type":"string","description":"Reuse unchanged steps from a successful run with the same application, client_ref, and workflow version. Requires runs:read and outputs:read."}
                        }},
                    "example":{"inputs":example}
                }}},
                "responses":{"202":accepted,"200":replay,
                    "409":json_response("The workflow is paused, the invocation conflicts with an earlier submission, the reuse source is unavailable or has no matching steps, or the spending reservation exceeds a monthly limit.", "GatewayError"),
                    "429":throttled,
                    "503":retry_response("The cell is pausing admissions or the admission database is busy. Retry with the same idempotency key."),
                    "default":gateway_error}
            }},
            (&run):{
                "parameters":[run_id],
                "get":{
                    "operationId":"getWorkflowRun", "x-workflow-required-scope":"runs:read",
                    "description":"Read a run owned by this application. Outputs also require outputs:read.",
                    "parameters":[{"in":"header","name":"If-None-Match","schema":{"type":"string"}}],
                    "responses":{
                        "200":status,
                        "304":{"description":"Status unchanged","headers":{"ETag":{"schema":{"type":"string"}}}},
                        "503":retry_response("Workflow status reads are busy. Retry the same read."),
                        "default":gateway_error
                    }
                }
            },
            (format!("{run}/cancel")):{
                "parameters":[run_id],
                "post":{
                    "operationId":"cancelWorkflowRun", "x-workflow-required-scope":"runs:cancel",
                    "description":"Cancel the run and any child requests that still allow cancellation. Jobs past the paid dispatch boundary can continue.",
                    "responses":{
                        "204":{"description":"Run canceled or already canceled"},"409":gateway_error,
                        "503":retry_response("Cancellation is busy. Retry cancellation of the same run."),
                        "default":gateway_error
                    }
                }
            }
        },
        "x-workflow-example-inputs":example,
        "x-workflow-output-types":output_types,
    });
    let artifact_names: Vec<_> = output_types.iter()
        .filter(|(_, kind)| !matches!(**kind, ValueType::Text | ValueType::Boolean | ValueType::Integer))
        .map(|(name, _)| name)
        .collect();
    if !artifact_names.is_empty() {
        contract["paths"][format!("{run}/outputs/{{name}}")] = json!({
            "parameters":[run_id,{"in":"path","name":"name","required":true,"schema":{"type":"string","enum":artifact_names}}],
            "get":{
                "operationId":"downloadWorkflowOutput", "x-workflow-required-scope":"outputs:read",
                "description":"Fetch the download_url of a permitted output before its content expires.",
                "responses":{
                    "200":{"description":"Artifact bytes in their original media type","content":{"*/*":{"schema":{"type":"string","format":"binary"}}}},
                    "404":gateway_error,"503":retry_response("The API replica is busy serving downloads. Retry the same output."),
                    "default":gateway_error
                }
            }
        });
    }
    if !upload_content.is_empty() {
        let busy = retry_response("This API process is busy. Retry the same upload.");
        contract["paths"][format!("{endpoint}/uploads")] = json!({"post":{
            "operationId":"uploadWorkflowInput", "x-workflow-required-scope":"runs:submit",
            "description":format!("Send the raw file with its exact Content-Length, up to {MAX_ARTIFACT} bytes. Images must decode within the gateway's image upload limits. Use the returned upload_id in a run submitted with the same application credential."),
            "parameters":[{"in":"header","name":"X-TokenCraft-Content-Sha256","required":true,"schema":{"type":"string","pattern":"^[0-9a-f]{64}$"}}],
            "requestBody":{"required":true,"content":upload_content},
            "responses":{"201":json_response("Scoped upload ID and expiration", "WorkflowUpload"),"503":busy,"default":gateway_error}
        }});
        contract["x-workflow-upload-inputs"] = json!(upload_inputs);
    }
    for (name, step) in &graph.outputs {
        let wire_type = match graph.retained_output_kind(step) {
            Some(super::graph::Kind::WebSearch) => "web_search",
            Some(super::graph::Kind::WebFetch) => "web_fetch",
            Some(super::graph::Kind::Rerank) => "rerank",
            Some(super::graph::Kind::Decision) => match graph.output_kind(step) {
                Some(ValueType::Text) => "decision_choice",
                Some(ValueType::Integer) => "decision_score",
                _ => "decision",
            },
            _ => continue,
        };
        contract["x-workflow-output-types"][name] = json!(wire_type);
    }
    contract
}

fn json_response(description: &str, schema: &str) -> Value {
    json!({"description":description,"content":{"application/json":{
        "schema":{"$ref":format!("#/components/schemas/{schema}")}
    }}})
}

fn retry_response(description: &str) -> Value {
    let mut response = json_response(description, "GatewayError");
    response["headers"] = json!({
        "Retry-After": {"description":"Suggested retry delay in seconds","schema":{"type":"integer"}}
    });
    response
}

fn schemas() -> Value {
    json!({
        "WorkflowReceipt":{
            "type":"object", "required":["id","workflow_version","status_url","replayed"],
            "properties":{
                "id":{"type":"string"},"workflow_version":{"type":["integer","null"]},
                "status_url":{"type":"string"},"replayed":{"type":"boolean"}
            }
        },
        "WorkflowUpload":{
            "type":"object", "required":["upload_id","expires_at"],
            "properties":{"upload_id":{"type":"string"},"expires_at":{"type":"string","format":"date-time"}}
        },
        "WorkflowOutputRef":{
            "type":"object", "required":["type","run_id","output"], "additionalProperties":false,
            "description":"Use a compatible retained media output from a successful published run of this workflow, application, and client. Requires runs:read and outputs:read.",
            "properties":{
                "type":{"const":"workflow_output"},
                "run_id":{"type":"string","pattern":"^wfr_[0-9a-hjkmnp-tv-z]{26}$"},
                "output":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"}
            }
        },
        "WorkflowRun":{
            "type":"object", "required":["id","status","workflow_version","draft_revision","created_at","steps","error"],
            "properties":{
                "id":{"type":"string"},"workflow_version":{"type":["integer","null"]},"draft_revision":{"type":"integer"},
                "created_at":{"type":"string","format":"date-time"},"error":{"type":["string","null"]},
                "client_ref":{"type":"string","description":"The supplied customer reference, when present."},
                "status":{"enum":["queued","running","reconciling","awaiting_review","succeeded","failed","canceled","expired"]},
                "steps":{"type":"array","items":{"type":"object","required":["node","request","status"],
                    "properties":{"node":{"type":"string"},"request":{"type":"string"},"status":{"type":"string"}}}},
                "skipped_steps":{"type":"array","items":{"type":"string"},"description":"Steps bypassed by a workflow condition."},
                "reviews":{"type":"array","maxItems":20,"description":"Human review history. A project administrator decides reviews in the browser.",
                    "items":{"type":"object","required":["node_id","requested_at","deadline"],"properties":{
                        "node_id":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"},
                        "requested_at":{"type":"string","format":"date-time"},"deadline":{"type":"string","format":"date-time"},
                        "approved":{"type":"boolean"},"decided_at":{"type":"string","format":"date-time"}
                    }}},
                "tools":{"type":"object","additionalProperties":{"type":"object","required":["request_id","status","admitted_at","finished_at"],
                    "properties":{"request_id":{"type":"string"},"status":{"type":"string"},
                        "admitted_at":{"type":"string","format":"date-time"},"finished_at":{"type":["string","null"],"format":"date-time"}}}},
                "reuse":{"type":"object","required":["source_run_id","steps"],"properties":{
                    "source_run_id":{"type":"string"},"steps":{"type":"array","items":{"type":"string"}}
                }},
                "outputs":{"type":"object","additionalProperties":{"$ref":"#/components/schemas/WorkflowOutput"}}
            }
        },
        "WorkflowOutput":{"oneOf":[
            {"type":"object","required":["type","value"],"properties":{"type":{"const":"boolean"},"value":{"type":"boolean"}}},
            {"type":"object","required":["type","value"],"properties":{"type":{"const":"integer"},"value":{"type":"integer"}}},
            {"type":"object","required":["type","text"],"properties":{"type":{"const":"text"},"text":{"type":"string"}}},
            {"$ref":"#/components/schemas/WorkflowSearchOutput"},
            {"$ref":"#/components/schemas/WorkflowFetchOutput"},
            {"$ref":"#/components/schemas/WorkflowRerankOutput"},
            {"$ref":"#/components/schemas/WorkflowDecisionOutput"},
            {"$ref":"#/components/schemas/WorkflowDecisionChoiceOutput"},
            {"$ref":"#/components/schemas/WorkflowDecisionScoreOutput"},
            {"type":"object","required":["type","kind","download_url"],"properties":{"type":{"const":"media"},"kind":{"type":"string"},"download_url":{"type":"string"}}},
            {"type":"object","required":["type","kind"],"properties":{"type":{"const":"fixture"},"kind":{"type":"string"}}}
        ]},
        "WorkflowSearchOutput":{
            "type":"object","required":["type","request_id","text","results","expires_at"],
            "description":"Available while the native search result is retained. Text is a bounded, untrusted source projection.",
            "properties":{
                "type":{"const":"web_search"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "text":{"type":"string","maxLength":3800},"expires_at":{"type":"string","format":"date-time"},
                "results":{"type":"array","maxItems":10,"items":{"type":"object","required":["url","highlights"],"properties":{
                    "url":{"type":"string","format":"uri","pattern":"^https://","maxLength":2048},"title":{"type":"string","maxLength":256},
                    "highlights":{"type":"array","maxItems":3,"items":{"type":"string","maxLength":512}}
                }}}
            }
        },
        "WorkflowFetchOutput":{
            "type":"object","required":["type","request_id","text","page","expires_at"],
            "description":"Available while the native fetch result is retained. A null page denotes a cache miss. Text is a bounded, untrusted source projection.",
            "properties":{
                "type":{"const":"web_fetch"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "text":{"type":"string","maxLength":3800},"expires_at":{"type":"string","format":"date-time"},
                "page":{"oneOf":[{"type":"null"},{"type":"object","required":["url","text","truncated","source"],"properties":{
                    "url":{"type":"string","format":"uri","pattern":"^https://","maxLength":2048},"title":{"type":"string","maxLength":256},
                    "text":{"type":"string","maxLength":12288},"truncated":{"type":"boolean"},"source":{"const":"cached"}
                }}]}
            }
        },
        "WorkflowDecisionOutput":{
            "type":"object","required":["type","request_id","value","expires_at"],
            "description":"A validated Boolean decision. Available while the native decision result is retained.",
            "properties":{
                "type":{"const":"decision"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "value":{"type":"boolean"},"expires_at":{"type":"string","format":"date-time"}
            }
        },
        "WorkflowRerankOutput":{
            "type":"object","required":["type","request_id","ranking","expires_at"],
            "description":"Original zero-based candidate indices and provider ranking scores. Available while the native ranking is retained.",
            "properties":{
                "type":{"const":"rerank"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "ranking":{"type":"array","minItems":1,"maxItems":8,"items":{"type":"object","required":["index","score"],"properties":{
                    "index":{"type":"integer","minimum":0,"maximum":7},"score":{"type":"number"}
                }}},
                "expires_at":{"type":"string","format":"date-time"}
            }
        },
        "WorkflowDecisionChoiceOutput":{
            "type":"object","required":["type","request_id","value","expires_at"],
            "description":"A validated choice from the fixed answer options. Available while the native decision result is retained.",
            "properties":{
                "type":{"const":"decision_choice"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "value":{"type":"string"},"expires_at":{"type":"string","format":"date-time"}
            }
        },
        "WorkflowDecisionScoreOutput":{
            "type":"object","required":["type","request_id","value","expires_at"],
            "description":"A validated integer from the fixed score range. Available while the native decision result is retained.",
            "properties":{
                "type":{"const":"decision_score"}, "request_id":{"type":"string","pattern":"^req_[0-9a-hjkmnp-tv-z]{26}$"},
                "value":{"type":"integer","minimum":-10000,"maximum":10000},"expires_at":{"type":"string","format":"date-time"}
            }
        },
        "GatewayError":{"type":"object","required":["error"],"properties":{"error":{
            "type":"object","required":["code","message"],"properties":{"code":{"type":"string"},"message":{"type":"string"}}
        }}}
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ENDPOINT: &str = "/v1/projects/project/workflow-endpoints/workflow";

    #[test]
    fn file_workflow_documents_uploads_receipts_polling_and_outputs() {
        let graph: Graph = serde_json::from_value(json!({
            "schema": 1, "title": "Image output", "max_usd_nanos": 0,
            "inputs": { "source": { "title": "Input image", "kind": "image" } },
            "nodes": [{ "id": "resize", "title": "Resize", "kind": "tool", "model": "image.resize",
                "max_usd_nanos": 0, "settings": { "image": { "source": "request", "field": "source" } },
                "tool": { "binding_revision": "fixture", "revision": 1, "inputs": { "image": "image" },
                    "output": "image", "parameters": { "width": 12, "height": 42 } } }],
            "outputs": { "image": "resize" }
        })).unwrap();
        let doc = document(&graph, ENDPOINT, 2);
        let paths = &doc["paths"];
        let uploads = &paths[format!("{ENDPOINT}/uploads")]["post"];
        let content = uploads["requestBody"]["content"].as_object().unwrap();
        assert_eq!(content.keys().map(String::as_str).collect::<Vec<_>>(),
            ["image/gif", "image/jpeg", "image/png", "image/webp"]);
        assert_eq!(doc["x-workflow-upload-inputs"], json!({ "source": "image" }));

        let invoke = &paths[format!("{ENDPOINT}/runs")]["post"];
        let body = &invoke["requestBody"]["content"]["application/json"];
        let media = &body["schema"]["properties"]["inputs"]["properties"]["source"];
        assert_eq!(media["oneOf"][0]["required"], json!(["upload_id"]));
        assert_eq!(media["oneOf"][1]["$ref"], "#/components/schemas/WorkflowOutputRef");
        assert_eq!(body["example"]["inputs"]["source"], json!({"upload_id":"REPLACE_WITH_UPLOAD_ID"}));
        let prior = &doc["components"]["schemas"]["WorkflowOutputRef"];
        assert_eq!(prior["required"], json!(["type","run_id","output"]));
        assert_eq!(prior["properties"]["type"]["const"], "workflow_output");
        assert_eq!(prior["additionalProperties"], false);
        for code in ["200", "202"] {
            assert_eq!(invoke["responses"][code]["headers"]["Retry-After"]["schema"]["type"], "integer");
            assert_eq!(invoke["responses"][code]["content"]["application/json"]["schema"]["$ref"],
                "#/components/schemas/WorkflowReceipt");
        }
        let status = &paths[format!("{ENDPOINT}/runs/{{run_id}}")]["get"];
        assert_eq!(status["parameters"][0]["name"], "If-None-Match");
        assert!(status["responses"]["304"].get("content").is_none());
        let cancel = &paths[format!("{ENDPOINT}/runs/{{run_id}}/cancel")]["post"];
        assert_eq!(cancel["x-workflow-required-scope"], "runs:cancel");
        let output = &paths[format!("{ENDPOINT}/runs/{{run_id}}/outputs/{{name}}")];
        assert_eq!(output["parameters"][1]["schema"]["enum"], json!(["image"]));
        assert_eq!(output["get"]["x-workflow-required-scope"], "outputs:read");
    }

    #[test]
    fn text_workflow_omits_file_only_operations_and_preserves_defaults() {
        let graph: Graph = serde_json::from_value(json!({
            "schema": 1, "title": "Text output", "max_usd_nanos": 0,
            "inputs": { "prompt": { "title": "Prompt", "kind": "text", "default": "A default" } },
            "nodes": [{ "id": "chat", "title": "Chat", "kind": "text", "model": "example_text",
                "max_usd_nanos": 0, "settings": {} }],
            "outputs": { "reply": "chat" }
        })).unwrap();
        let doc = document(&graph, ENDPOINT, 1);
        let paths = doc["paths"].as_object().unwrap();
        assert!(!paths.contains_key(&format!("{ENDPOINT}/uploads")));
        assert!(!paths.contains_key(&format!("{ENDPOINT}/runs/{{run_id}}/outputs/{{name}}")));
        let invoke = &paths[&format!("{ENDPOINT}/runs")]["post"];
        let input = &invoke["requestBody"]["content"]["application/json"]["schema"]["properties"]["inputs"];
        assert_eq!(input["properties"]["prompt"]["default"], "A default");
        assert_eq!(input["required"], json!([]));
    }

    #[test]
    fn boolean_workflow_documents_false_defaults_and_excludes_downloads() {
        let graph: Graph = serde_json::from_value(json!({
            "schema": 1, "title": "Check flag", "max_usd_nanos": 0,
            "inputs": {"flag": {"title":"Flag","kind":"boolean","default":false}},
            "nodes": [{"id":"condition","title":"Flag is true","kind":"condition","model":"","max_usd_nanos":0,
                "condition":"is_true","settings":{"left":{"source":"request","field":"flag"}}}],
            "outputs":{"flag":"condition"}
        })).unwrap();
        assert!(graph.compile().is_ok());
        let doc = document(&graph, ENDPOINT, 1);
        let invoke = &doc["paths"][format!("{ENDPOINT}/runs")]["post"];
        let inputs = &invoke["requestBody"]["content"]["application/json"]["schema"]["properties"]["inputs"];
        assert_eq!(inputs["properties"]["flag"], json!({"type":"boolean","default":false}));
        assert_eq!(inputs["required"], json!([]));
        assert_eq!(doc["x-workflow-output-types"], json!({"flag":"boolean"}));
        assert!(doc["paths"].get(format!("{ENDPOINT}/runs/{{run_id}}/outputs/{{name}}")).is_none());
        assert!(doc["paths"].get(format!("{ENDPOINT}/uploads")).is_none());
    }

    #[test]
    fn tool_parameters_keep_their_reviewed_range_and_workflow_default() {
        let graph: Graph = serde_json::from_value(json!({
            "schema": 1, "title": "Parameterized trim", "max_usd_nanos": 0,
            "inputs": {
                "source": {"title":"Video","kind":"video"},
                "start": {"title":"Start","kind":"parameter","default":0,
                    "parameter":{"type":"integer","minimum":0,"maximum":600000}},
                "length": {"title":"Length","kind":"parameter",
                    "parameter":{"type":"integer","minimum":1,"maximum":600000,"multipleOf":2}}
            },
            "nodes": [{"id":"trim","title":"Trim","kind":"tool","model":"video.trim","max_usd_nanos":0,
                "settings":{"video":{"source":"request","field":"source"}},
                "tool":{"binding_revision":"a".repeat(64),"revision":1,"inputs":{"video":"video"},
                    "output":"video","parameters":{},"parameter_inputs":{"start_ms":"start","duration_ms":"length"}}}],
            "outputs": {"clip":"trim"}
        })).unwrap();
        assert!(graph.compile().is_ok());
        let doc = document(&graph, ENDPOINT, 1);
        let invoke = &doc["paths"][format!("{ENDPOINT}/runs")]["post"];
        let input = &invoke["requestBody"]["content"]["application/json"]["schema"]["properties"]["inputs"];
        assert_eq!(input["properties"]["start"], json!({
            "type":"integer","minimum":0,"maximum":600000,"default":0
        }));
        assert_eq!(input["properties"]["length"]["multipleOf"], 2);
        assert_eq!(input["required"], json!(["length","source"]));
        assert_eq!(doc["x-workflow-example-inputs"]["length"], 2);
    }
}
