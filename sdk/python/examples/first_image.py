"""Generate and verify a PNG using the local TokenCraft fixture."""

import os
from pathlib import Path
from urllib.parse import urlsplit

from tokencraft import ArtifactRef, TokenCraftClient


def main() -> None:
    base_url = os.environ.get("TOKENCRAFT_BASE_URL", "http://localhost:4000")
    url = urlsplit(base_url)
    if url.scheme != "http" or url.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise ValueError("Use a loopback TokenCraft fixture.")
    client = TokenCraftClient(base_url, os.environ["TOKENCRAFT_API_KEY"])
    if not any(model["id"] == "example_image" for model in client.models()["models"]):
        raise ValueError("The scoped catalog is missing the example_image fixture.")

    key = os.environ["TOKENCRAFT_REQUEST_KEY"]
    quote = client.quote({
        "model": "example_image",
        "workload": {"kind": "image", "count": 1, "aspect_ratio": "1:1"},
    })
    payload = {"image_prompt": "A paper lantern under a starry sky."}
    receipt = client.submit(quote, payload, idempotency_key=key)
    replay = client.submit(quote, payload, idempotency_key=key)
    recovered = client.recover_receipt(idempotency_key=key)
    if receipt.request_id != replay.request_id or replay != recovered:
        raise RuntimeError("The fixture did not return the original receipt.")

    request = client.wait(receipt.request_id)
    if request["status"] != "succeeded":
        raise RuntimeError(f"{receipt.request_id} ended as {request['status']}.")
    result = client.result(receipt.request_id)["result"]
    images = result.get("images")
    if not isinstance(images, list) or len(images) != 1 or not isinstance(images[0], dict):
        raise RuntimeError("The fixture did not return one image.")
    artifact = images[0].get("artifact")
    if not isinstance(artifact, dict):
        raise RuntimeError("The fixture result did not contain a private artifact reference.")
    slot, length, checksum = artifact.get("slot"), artifact.get("byte_length"), artifact.get("sha256")
    if type(slot) is not int or type(length) is not int or not isinstance(checksum, str):
        raise RuntimeError("The fixture artifact reference was invalid.")
    reference: ArtifactRef = {"slot": slot, "byte_length": length, "sha256": checksum}
    png = client.download_artifact(receipt.request_id, reference)
    if png.content_type != "image/png":
        raise RuntimeError("The fixture artifact was not a PNG.")
    output = Path(os.environ.get("TOKENCRAFT_OUTPUT_DIR", ".")) / "image.png"
    with output.open("xb") as file:
        file.write(png.data)
    print(f"Request {receipt.request_id}")
    print(f"Verified PNG {output}")


if __name__ == "__main__":
    main()
