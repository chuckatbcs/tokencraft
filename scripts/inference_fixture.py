"""Build temporary loopback test inputs from the public connector example."""

import json
from pathlib import Path


EXAMPLE = Path(__file__).resolve().parents[1] / "examples/connector/catalog.json"


def queue_offer(name, provider, binding, upstream, pricing, *, model=None, capability=None):
    offer, = json.loads(EXAMPLE.read_bytes())["offers"]
    offer.update(id=name, model=model or name, provider=provider, local_binding=binding,
                 upstream_model=upstream, pricing=pricing)
    if capability is not None:
        offer["capabilities"] = [capability]
    return offer


def image_offer(name, provider, binding, upstream, rate, ratios, output, *, inputs=None, count=1, features=None):
    capability = {"kind": "image_edit" if inputs else "text_to_image", "max_output_count": count, "output": output}
    if inputs:
        capability["inputs"] = inputs
    if features:
        capability["features"] = features
    pricing = {"kind": "image", "usd_nanos_per_image": rate, "aspect_ratios": ratios}
    offer = queue_offer(name, provider, binding, upstream, pricing, capability=capability)
    if inputs:
        offer["image_edit"] = True
    return offer


def image_input(**overrides):
    return {"media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 2 * 1024 * 1024,
            **overrides}


def inference_offer(name, provider, binding, upstream, operation, unit, rate, *, model=None, max_units=1):
    pricing = {"kind": "inference", "operation": operation, "unit": unit,
               "usd_nanos_per_unit": rate, "max_units": max_units}
    return queue_offer(name, provider, binding, upstream, pricing, model=model,
                       capability={"kind": operation, "output": {"formats": ["json"]}})
