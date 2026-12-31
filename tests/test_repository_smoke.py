from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]


class RepositorySmoke(unittest.TestCase):
    def test_signaling_service(self):
        import json
        import subprocess

        manifest = json.loads((ROOT / "package.json").read_text())
        self.assertIn("ws", manifest["dependencies"])
        self.assertEqual(manifest["scripts"]["start"], "node server.js")
        subprocess.run(["node", "--check", "server.js"], cwd=ROOT, check=True)

    def test_package_json_scripts(self):
        import json

        manifest = json.loads((ROOT / "package.json").read_text())
        self.assertTrue(manifest["scripts"]["start"].strip())
        self.assertTrue(manifest.get("dependencies") or manifest.get("devDependencies"))


if __name__ == "__main__":
    unittest.main()
