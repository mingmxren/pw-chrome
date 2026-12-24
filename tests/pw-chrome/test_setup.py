from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SETUP_SCRIPT = REPO_ROOT / "skills" / "pw-chrome" / "scripts" / "pw-chrome-setup.py"
PW_CHROME_SCRIPT = REPO_ROOT / "skills" / "pw-chrome" / "scripts" / "pw-chrome"
EXT_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"


class PwChromeSetupTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="pw-chrome-setup-test-")
        self.root = Path(self._tmp.name)
        self.chrome_ud = self.root / "chrome"
        self.cfg_dir = self.root / "config" / "playwright-chrome"
        self.bin_dir = self.root / "bin"
        self.fake_tools = self.root / "fake-tools"
        self.cfg_dir.mkdir(parents=True)
        self.bin_dir.mkdir(parents=True)
        self.fake_tools.mkdir(parents=True)

        self.fake_pw_cli = self.fake_tools / "playwright-cli"
        self.fake_pw_cli.write_text(
            '#!/bin/sh\nif [ "$1" = "list" ]; then printf \'{"browsers":[]}\\n\'; exit 0; fi\nexit 0\n',
            encoding="utf-8",
        )
        self.fake_pw_cli.chmod(0o755)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _base_env(self) -> dict[str, str]:
        env = os.environ.copy()
        for key in (
            "PW_CHROME_CONFIG_FILE",
            "PW_CHROME_LOCAL_CONFIG_FILE",
            "PW_CHROME_TOKENS_FILE",
            "PW_CHROME_USER_DATA_DIR",
            "PW_CHROME_BIN",
            "PW_CHROME_BIN_DIR",
            "PW_CHROME_DEFAULT_PROFILE",
            "PW_CHROME_PROTECTED_PROFILES",
        ):
            env.pop(key, None)
        env["XDG_CONFIG_HOME"] = str(self.root / "config")
        env["PW_CHROME_USER_DATA_DIR"] = str(self.chrome_ud)
        env["PW_CHROME_BIN"] = str(self.fake_pw_cli)
        env["PW_CHROME_BIN_DIR"] = str(self.bin_dir)
        env["PW_CHROME_STATE_DIR"] = str(self.root / "state")
        return env

    def _run_setup(
        self, args: list[str], env: dict[str, str] | None = None
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(SETUP_SCRIPT), *args],
            env=env or self._base_env(),
            text=True,
            capture_output=True,
            check=False,
        )

    def _write_chrome_profiles(self, profiles: dict[str, dict[str, object]]) -> None:
        self.chrome_ud.mkdir(parents=True, exist_ok=True)
        info_cache = {}
        for directory, meta in profiles.items():
            info_cache[directory] = {"name": meta["name"]}
            prof_dir = self.chrome_ud / directory
            prof_dir.mkdir(parents=True, exist_ok=True)
            if meta.get("ext"):
                (prof_dir / "Extensions" / EXT_ID).mkdir(parents=True, exist_ok=True)
        (self.chrome_ud / "Local State").write_text(
            json.dumps({"profile": {"info_cache": info_cache}}),
            encoding="utf-8",
        )

    def test_doctor_single_profile_not_ready_recommends_multi_profile(self) -> None:
        if not shutil.which("jq"):
            self.skipTest("jq required for doctor profile inspection")
        self._write_chrome_profiles({"Default": {"name": "Personal", "ext": False}})

        res = self._run_setup(["doctor", "--json"])
        self.assertEqual(res.returncode, 1)
        data = json.loads(res.stdout)
        self.assertFalse(data["ready"])
        self.assertEqual(data["profile_summary"]["total"], 1)
        self.assertEqual(data["profile_summary"]["ready_non_protected"], 0)
        self.assertTrue(
            any("chromewebstore.google.com" in step for step in data["next_steps"])
        )
        self.assertTrue(
            any("Only 1 Chrome profile detected" in rec for rec in data["recommendations"])
        )
        self.assertTrue(
            any("protected_profiles" in rec for rec in data["recommendations"])
        )

    def test_doctor_ready_multi_profile_without_token_leakage(self) -> None:
        if not shutil.which("jq"):
            self.skipTest("jq required for doctor profile inspection")
        self._write_chrome_profiles(
            {
                "Default": {"name": "Personal", "ext": False},
                "Profile 1": {"name": "Work", "ext": True},
            }
        )
        tokens_path = self.cfg_dir / "tokens.env"
        tokens_path.write_text("Work=super-secret-token-xyz\n", encoding="utf-8")
        tokens_path.chmod(0o644)

        local_cfg = self.cfg_dir / "config.local.json"
        local_cfg.write_text(
            json.dumps({"default_profile": "Work", "protected_profiles": ["Default"]}),
            encoding="utf-8",
        )

        res = self._run_setup(["doctor", "--json"])
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        self.assertNotIn("super-secret-token-xyz", res.stdout)
        data = json.loads(res.stdout)
        self.assertTrue(data["ready"])
        self.assertEqual(data["profile_summary"]["ready_non_protected"], 1)
        self.assertEqual(data["profile_summary"]["ready_names"], ["Work"])
        self.assertEqual(data["tokens_mode"], "644")
        self.assertTrue(any("chmod 600" in rec for rec in data["recommendations"]))

    def test_configure_dry_run_write_and_preserve_managed_protected(self) -> None:
        managed = self.cfg_dir / "config.json"
        managed.write_text(
            json.dumps({"protected_profiles": ["Default"]}),
            encoding="utf-8",
        )
        local_cfg = self.cfg_dir / "config.local.json"

        dry = self._run_setup(
            [
                "configure",
                "--browser",
                "msedge",
                "--default-profile",
                "Work",
                "--protect",
                "Personal",
                "--alias",
                "w=Profile 1",
                "--color",
                "Work=blue",
                "--idle-timeout",
                "1800000",
                "--dry-run",
            ]
        )
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("would create:", dry.stdout)
        self.assertFalse(local_cfg.exists())

        apply = self._run_setup(
            [
                "configure",
                "--browser",
                "msedge",
                "--default-profile",
                "Work",
                "--protect",
                "Personal",
                "--alias",
                "w=Profile 1",
                "--color",
                "Work=blue",
                "--idle-timeout",
                "1800000",
            ]
        )
        self.assertEqual(apply.returncode, 0, apply.stderr)
        self.assertTrue(local_cfg.is_file())
        self.assertEqual(stat.S_IMODE(local_cfg.stat().st_mode), 0o600)

        saved = json.loads(local_cfg.read_text(encoding="utf-8"))
        self.assertEqual(saved["browser"], "msedge")
        self.assertEqual(saved["default_profile"], "Work")
        # Seeded from managed config.json so Default is not accidentally dropped.
        self.assertEqual(saved["protected_profiles"], ["Default", "Personal"])
        self.assertEqual(saved["aliases"], {"w": "Profile 1"})
        self.assertEqual(saved["session_colors"], {"Work": "blue"})
        self.assertEqual(saved["idle_timeout_ms"], 1800000)

        # Managed config.json was never modified.
        self.assertEqual(
            json.loads(managed.read_text(encoding="utf-8")),
            {"protected_profiles": ["Default"]},
        )

        # Unprotect & clear default profile
        upd = self._run_setup(
            ["configure", "--unprotect", "personal", "--clear-default-profile"]
        )
        self.assertEqual(upd.returncode, 0, upd.stderr)
        saved2 = json.loads(local_cfg.read_text(encoding="utf-8"))
        self.assertEqual(saved2["protected_profiles"], ["Default"])
        self.assertNotIn("default_profile", saved2)

        # Configure allow_all_tabs + doctor remote debugging readiness
        allow_res = self._run_setup(["configure", "--allow-all-tabs", "true"])
        self.assertEqual(allow_res.returncode, 0, allow_res.stderr)
        saved3 = json.loads(local_cfg.read_text(encoding="utf-8"))
        self.assertIs(saved3["allow_all_tabs"], True)

    def test_doctor_reports_all_tabs_remote_debugging_status(self) -> None:
        if not shutil.which("jq"):
            self.skipTest("jq required for doctor profile inspection")
        self._write_chrome_profiles(
            {
                "Default": {"name": "Personal", "ext": False},
                "Profile 1": {"name": "Work", "ext": True},
            }
        )
        tokens_path = self.cfg_dir / "tokens.env"
        tokens_path.write_text("Work=tok-123\n", encoding="utf-8")
        tokens_path.chmod(0o600)

        res_off = self._run_setup(["doctor", "--json"])
        self.assertEqual(res_off.returncode, 0, res_off.stderr + res_off.stdout)
        data_off = json.loads(res_off.stdout)
        self.assertFalse(data_off["all_tabs_ready"])
        self.assertFalse(data_off["remote_debugging"]["available"])

        (self.chrome_ud / "DevToolsActivePort").write_text(
            "9222\n/devtools/browser/test\n", encoding="utf-8"
        )
        res_on = self._run_setup(["doctor", "--json"])
        self.assertEqual(res_on.returncode, 0, res_on.stderr + res_on.stdout)
        data_on = json.loads(res_on.stdout)
        self.assertTrue(data_on["all_tabs_ready"])
        self.assertTrue(data_on["remote_debugging"]["available"])

        human = self._run_setup(["doctor"])
        self.assertEqual(human.returncode, 0, human.stderr + human.stdout)
        self.assertIn("all-tabs (CDP): available", human.stdout)

    def test_configure_rejects_symlink_and_invalid_values(self) -> None:
        real_file = self.root / "elsewhere.json"
        real_file.write_text("{}", encoding="utf-8")
        sym_cfg = self.cfg_dir / "config.local.json"
        sym_cfg.symlink_to(real_file)

        res = self._run_setup(["configure", "--default-profile", "Work"])
        self.assertEqual(res.returncode, 1)
        self.assertIn("refusing symlinked config file", res.stderr)

        sym_cfg.unlink()
        bad_browser = self._run_setup(["configure", "--browser", "firefox"])
        self.assertEqual(bad_browser.returncode, 1)
        bad_color = self._run_setup(["configure", "--color", "Work=magenta"])
        self.assertEqual(bad_color.returncode, 1)
        no_opts = self._run_setup(["configure"])
        self.assertEqual(no_opts.returncode, 1)

    def test_install_uninstall_ownership_and_fail_closed(self) -> None:
        target = self.bin_dir / "pw-chrome"

        dry = self._run_setup(["install", "--dry-run"])
        self.assertEqual(dry.returncode, 0, dry.stderr)
        self.assertIn("would install:", dry.stdout)
        self.assertFalse(target.exists())

        inst = self._run_setup(["install"])
        self.assertEqual(inst.returncode, 0, inst.stderr)
        self.assertTrue(target.is_file())
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o755)
        text = target.read_text(encoding="utf-8")
        self.assertIn("# pw-chrome-launcher-v1", text)
        self.assertIn("exec bash ", text)
        self.assertIn(str(PW_CHROME_SCRIPT), text)

        # Idempotent reinstall
        again = self._run_setup(["install"])
        self.assertEqual(again.returncode, 0)
        self.assertIn("unchanged:", again.stdout)

        # Launcher actually invokes pw-chrome --help
        help_res = subprocess.run([str(target), "--help"], text=True, capture_output=True)
        self.assertEqual(help_res.returncode, 0, help_res.stderr)
        self.assertIn("pw-chrome profiles", help_res.stdout)

        # Uninstall owned launcher
        uninst = self._run_setup(["uninstall"])
        self.assertEqual(uninst.returncode, 0)
        self.assertFalse(target.exists())

        # Legacy symlink pointing to exact bundled script can be upgraded cleanly
        target.symlink_to(PW_CHROME_SCRIPT)
        upgrade = self._run_setup(["install"])
        self.assertEqual(upgrade.returncode, 0, upgrade.stderr)
        self.assertFalse(target.is_symlink())
        self.assertIn("# pw-chrome-launcher-v1", target.read_text(encoding="utf-8"))
        target.unlink()

        # Foreign symlink (e.g. external dotfiles) fails closed on both install and uninstall
        foreign_src = self.root / "foreign-pw-chrome"
        foreign_src.write_text("#!/bin/sh\necho foreign\n", encoding="utf-8")
        target.symlink_to(foreign_src)

        fail_inst = self._run_setup(["install"])
        self.assertEqual(fail_inst.returncode, 1)
        self.assertIn("not owned by this skill", fail_inst.stderr)
        self.assertTrue(target.is_symlink())

        fail_uninst = self._run_setup(["uninstall"])
        self.assertEqual(fail_uninst.returncode, 1)
        self.assertIn("not owned by this skill", fail_uninst.stderr)
        self.assertTrue(target.is_symlink())


if __name__ == "__main__":
    unittest.main()
