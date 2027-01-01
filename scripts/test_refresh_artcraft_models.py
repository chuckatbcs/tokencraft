"""Check private inventory handling without contacting any suppliers."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import refresh_artcraft_models as refresh


class InventoryTest(unittest.TestCase):
    def test_private_input_and_output(self):
        with TemporaryDirectory() as directory:
            source = Path(directory) / "suppliers.json"
            target = Path(directory) / "output.json"
            data = {"models": {"private-model": {"provider": "fixture"}}}
            source.write_text(json.dumps(data))
            target.write_text("previous")
            args = ["refresh", "--suppliers", str(source), "--output", str(target)]
            with (patch("sys.argv", args), patch.object(refresh, "snapshot", return_value=data) as snapshot,
                  redirect_stdout(StringIO()) as log):
                refresh.main()
            snapshot.assert_called_once_with(data)
            self.assertEqual(log.getvalue(), "")
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertEqual(json.loads(target.read_bytes()), data)

            with (patch("sys.argv", args), patch.object(refresh, "snapshot", side_effect=ValueError("private-model")),
                  redirect_stderr(StringIO()) as log, self.assertRaises(SystemExit)):
                refresh.main()
            self.assertNotIn("private-model", log.getvalue())
            self.assertEqual(json.loads(target.read_bytes()), data)

    def test_requires_distinct_paths_before_network_access(self):
        for args in ([], ["--output", "out"], ["--suppliers", "map"], ["--suppliers", "map", "--output", "map"]):
            with (patch("sys.argv", ["refresh", *args]), redirect_stderr(StringIO()),
                  patch.object(refresh, "snapshot") as snapshot, self.assertRaises(SystemExit)):
                refresh.main()
            snapshot.assert_not_called()
