"""Verify expected runtime and license metadata for a locally built wheel."""

from email import message_from_bytes
from pathlib import Path
import sys
from zipfile import ZipFile


def verify(wheel_path: Path) -> None:
    license_path = Path(__file__).resolve().parents[1] / "LICENSE"
    with ZipFile(wheel_path) as wheel:
        names = set(wheel.namelist())
        metadata_name, = (name for name in names if name.endswith(".dist-info/METADATA"))
        metadata = message_from_bytes(wheel.read(metadata_name))
        assert metadata["Name"] == "tokencraft-sdk"
        assert metadata["Requires-Python"] == ">=3.11"
        assert metadata["License-Expression"] == "AGPL-3.0-only"
        assert metadata.get_all("License-File") == ["LICENSE"]
        assert not metadata.get_all("Requires-Dist")
        assert "tokencraft/py.typed" in names
        assert {"tokencraft/evaluation.py", "tokencraft/_evaluation.py"} <= names
        assert wheel.read(metadata_name.removesuffix("METADATA") + "licenses/LICENSE") == license_path.read_bytes()


if __name__ == "__main__":
    verify(Path(sys.argv[1]))
