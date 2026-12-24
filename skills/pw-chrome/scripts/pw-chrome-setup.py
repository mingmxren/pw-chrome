#!/usr/bin/env python3
"""Manage pw-chrome onboarding diagnostics, local config, and command launcher."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PW_CHROME_SOURCE = SCRIPT_DIR / "pw-chrome"
PW_HELPER_SOURCE = SCRIPT_DIR / "pw-helper.mjs"
EXTENSION_ID = "mmlmfjhmonkocbjadbfplnigmagldckm"
EXTENSION_STORE_URL = (
    f"https://chromewebstore.google.com/detail/playwright-extension/{EXTENSION_ID}"
)
LAUNCHER_MARKER = "# pw-chrome-launcher-v1"

SUPPORTED_BROWSERS = (
    "chrome",
    "chrome-beta",
    "chrome-dev",
    "chrome-canary",
    "msedge",
    "msedge-beta",
    "msedge-dev",
    "msedge-canary",
)
SUPPORTED_COLORS = (
    "blue",
    "green",
    "orange",
    "purple",
    "cyan",
    "pink",
    "yellow",
    "red",
    "grey",
)
SUPPORTED_SCOPES = ("auto", "conversation", "profile")


class SetupError(RuntimeError):
    pass


def _expanded_path(value: str | Path) -> Path:
    return Path(value).expanduser().absolute()


def _default_bin_dir() -> Path:
    value = os.environ.get("PW_CHROME_BIN_DIR", "~/.local/bin")
    return _expanded_path(value)


def _default_config_dir() -> Path:
    xdg_home = os.environ.get("XDG_CONFIG_HOME")
    base = _expanded_path(xdg_home) if xdg_home else _expanded_path("~/.config")
    return base / "playwright-chrome"


def _default_local_config_path() -> Path:
    override = os.environ.get("PW_CHROME_LOCAL_CONFIG_FILE")
    if override:
        return _expanded_path(override)
    return _default_config_dir() / "config.local.json"


def _default_managed_config_path() -> Path:
    override = os.environ.get("PW_CHROME_CONFIG_FILE")
    if override:
        return _expanded_path(override)
    return _default_config_dir() / "config.json"


def _read_managed_protected_profiles() -> list[str]:
    managed = _default_managed_config_path()
    if not managed.is_file():
        return []
    try:
        parsed = json.loads(managed.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    if not isinstance(parsed, dict):
        return []
    prot = parsed.get("protected_profiles")
    if isinstance(prot, list) and all(isinstance(x, str) for x in prot):
        return list(prot)
    return []


def _local_config_path(args: argparse.Namespace) -> Path:
    if getattr(args, "config", None):
        return _expanded_path(args.config)
    return _default_local_config_path()


def _parse_bool(raw: str) -> bool:
    val = raw.strip().lower()
    if val in {"1", "true", "yes", "on"}:
        return True
    if val in {"0", "false", "no", "off"}:
        return False
    raise SetupError(f"invalid boolean value: {raw}")


def _validate_no_newlines(flag: str, value: str) -> str:
    if any(ch in value for ch in "\r\n"):
        raise SetupError(f"{flag} must not contain newlines")
    return value


def _parse_kv_pair(flag: str, raw: str) -> tuple[str, str]:
    _validate_no_newlines(flag, raw)
    if "=" not in raw:
        raise SetupError(f"{flag} must be in KEY=VALUE form: {raw}")
    key, value = raw.split("=", 1)
    key = key.strip()
    value = value.strip()
    if not key or not value:
        raise SetupError(f"{flag} requires non-empty key and value: {raw}")
    return key, value


def _launcher_text(source: Path) -> str:
    return "".join(
        (
            "#!/bin/sh\n",
            f"{LAUNCHER_MARKER}\n",
            f'exec bash {shlex.quote(str(source))} "$@"\n',
        )
    )


def _is_legacy_owned_link(target: Path, source: Path) -> bool:
    return target.is_symlink() and target.resolve(strict=False) == source.resolve(
        strict=False
    )


def _is_owned_launcher(target: Path, source: Path) -> bool:
    if _is_legacy_owned_link(target, source):
        return True
    if target.is_symlink() or not target.is_file():
        return False
    expected_prefix = f"#!/bin/sh\n{LAUNCHER_MARKER}\n".encode()
    try:
        with target.open("rb") as stream:
            prefix = stream.read(len(expected_prefix))
    except OSError as exc:
        raise SetupError(f"cannot inspect command launcher {target}: {exc}") from exc
    return prefix == expected_prefix


def _launcher_state(target: Path, source: Path) -> str:
    if not os.path.lexists(target):
        return "missing"
    if _is_legacy_owned_link(target, source):
        return "legacy"
    if not _is_owned_launcher(target, source):
        return "foreign"
    expected = _launcher_text(source)
    try:
        metadata = target.stat()
        mode = stat.S_IMODE(metadata.st_mode)
        current = (
            target.read_text(encoding="utf-8")
            if metadata.st_size == len(expected.encode())
            else ""
        )
    except (OSError, UnicodeError) as exc:
        raise SetupError(f"cannot inspect command launcher {target}: {exc}") from exc
    if current == expected and mode == 0o755:
        return "installed"
    return "stale"


def _write_file_atomic(path: Path, content: str, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.", dir=path.parent
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, path)
    finally:
        if temporary.exists():
            temporary.unlink()


def _load_local_config(path: Path) -> tuple[dict[str, Any], str | None]:
    if path.is_symlink():
        raise SetupError(f"refusing symlinked config file: {path}")
    if not path.exists():
        return {}, None
    if not path.is_file():
        raise SetupError(f"config path is not a regular file: {path}")
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise SetupError(f"cannot read config file {path}: {exc}") from exc
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise SetupError(f"invalid JSON in config file {path}: {exc}") from exc
    if not isinstance(parsed, dict):
        raise SetupError(f"config file must contain a JSON object: {path}")
    return parsed, raw


def _run_pw_chrome(
    subargs: list[str], env_overrides: dict[str, str] | None = None
) -> tuple[int, str, str]:
    if not PW_CHROME_SOURCE.is_file():
        return 127, "", f"missing bundled script: {PW_CHROME_SOURCE}"
    env = os.environ.copy()
    if env_overrides:
        env.update(env_overrides)
    try:
        proc = subprocess.run(
            ["bash", str(PW_CHROME_SOURCE), *subargs],
            env=env,
            text=True,
            capture_output=True,
            timeout=20,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", str(exc)
    return proc.returncode, proc.stdout, proc.stderr


def _file_mode_octal(path: Path) -> str | None:
    try:
        return f"{stat.S_IMODE(path.stat().st_mode):03o}"
    except OSError:
        return None


def _command_doctor(args: argparse.Namespace) -> int:
    bin_dir = _expanded_path(args.bin_dir)
    launcher_path = bin_dir / "pw-chrome"
    pw_cli_cmd = os.environ.get("PW_CHROME_BIN", "playwright-cli")

    deps = {
        "bash": shutil.which("bash"),
        "jq": shutil.which("jq"),
        "node": shutil.which("node"),
        "npm": shutil.which("npm"),
        "playwright_cli_command": pw_cli_cmd,
        "playwright_cli": shutil.which(pw_cli_cmd),
        "pw_chrome_in_path": shutil.which("pw-chrome"),
    }

    bundled = {
        "pw_chrome": str(PW_CHROME_SOURCE),
        "pw_chrome_exists": PW_CHROME_SOURCE.is_file(),
        "pw_helper": str(PW_HELPER_SOURCE),
        "pw_helper_exists": PW_HELPER_SOURCE.is_file(),
    }

    launcher_state = (
        _launcher_state(launcher_path, PW_CHROME_SOURCE)
        if PW_CHROME_SOURCE.is_file()
        else "source-missing"
    )
    launcher_info: dict[str, Any] = {
        "path": str(launcher_path),
        "state": launcher_state,
    }
    if launcher_path.is_symlink():
        try:
            launcher_info["symlink_target"] = os.readlink(launcher_path)
        except OSError:
            pass

    env_overrides: dict[str, str] = {}
    if getattr(args, "config", None):
        env_overrides["PW_CHROME_LOCAL_CONFIG_FILE"] = str(_local_config_path(args))

    common_flags: list[str] = []
    if args.browser:
        common_flags.extend(["--browser", args.browser])
    if args.user_data_dir:
        common_flags.extend(["--user-data-dir", args.user_data_dir])

    effective_config: dict[str, Any] | None = None
    config_error: str | None = None
    profiles: list[dict[str, Any]] = []
    profiles_error: str | None = None

    if deps["jq"] and bundled["pw_chrome_exists"]:
        rc, out, err = _run_pw_chrome(["config", *common_flags], env_overrides)
        if rc == 0:
            try:
                effective_config = json.loads(out)
            except json.JSONDecodeError as exc:
                config_error = f"invalid JSON from pw-chrome config: {exc}"
        else:
            config_error = err.strip() or out.strip() or f"exit {rc}"

        rc, out, err = _run_pw_chrome(
            ["profiles", *common_flags, "--json"], env_overrides
        )
        if rc == 0:
            try:
                parsed_profiles = json.loads(out)
                if isinstance(parsed_profiles, list):
                    profiles = parsed_profiles
            except json.JSONDecodeError as exc:
                profiles_error = f"invalid JSON from pw-chrome profiles: {exc}"
        else:
            profiles_error = err.strip() or out.strip() or f"exit {rc}"

    tokens_mode: str | None = None
    tokens_perms_warning: str | None = None
    if effective_config:
        tokens_path_str = effective_config.get("paths", {}).get("tokens_file")
        if tokens_path_str:
            tokens_path = Path(tokens_path_str)
            if tokens_path.is_file():
                tokens_mode = _file_mode_octal(tokens_path)
                if tokens_mode not in {"600", "400", None}:
                    tokens_perms_warning = (
                        f"{tokens_path} has mode {tokens_mode}; recommend chmod 600"
                    )

    ext_profiles = [p for p in profiles if p.get("extension_installed")]
    ready_profiles = [
        p
        for p in profiles
        if p.get("extension_installed")
        and p.get("token_set")
        and not p.get("protected")
    ]
    ready_protected_profiles = [
        p
        for p in profiles
        if p.get("extension_installed") and p.get("token_set") and p.get("protected")
    ]
    protected_profiles = [p for p in profiles if p.get("protected")]

    rd_info = (effective_config or {}).get("remote_debugging") or {}
    rd_available = bool(rd_info.get("available"))
    allow_all_tabs = bool((effective_config or {}).get("allow_all_tabs"))
    all_tabs_ready = bool(
        deps["bash"]
        and deps["jq"]
        and deps["playwright_cli"]
        and bundled["pw_chrome_exists"]
        and config_error is None
        and rd_available
    )

    ready = bool(
        deps["bash"]
        and deps["jq"]
        and deps["playwright_cli"]
        and bundled["pw_chrome_exists"]
        and config_error is None
        and profiles_error is None
        and len(ready_profiles) >= 1
    )

    next_steps: list[str] = []
    recommendations: list[str] = []

    if not deps["jq"]:
        next_steps.append("Install jq (macOS: brew install jq; Linux: apt/dnf install jq).")
    if not deps["node"] or not deps["npm"]:
        next_steps.append("Install Node.js 18+ (provides node and npm).")
    if not deps["playwright_cli"]:
        next_steps.append(
            "Install @playwright/cli globally: npm install -g @playwright/cli@latest"
        )
    if config_error:
        next_steps.append(f"Fix pw-chrome configuration error: {config_error}")
    if profiles_error:
        next_steps.append(
            f"Verify Chrome/Edge profile directory (--browser / --user-data-dir): {profiles_error}"
        )
    elif len(profiles) > 0:
        if len(ext_profiles) == 0:
            next_steps.append(
                f"Install Playwright Extension in target Chrome profile(s): {EXTENSION_STORE_URL}"
            )
        if len(ready_profiles) == 0:
            if len(ready_protected_profiles) > 0:
                next_steps.append(
                    "Only protected profile(s) are configured with Extension + Token; create/enable a dedicated non-protected profile (e.g. Work/Test) for daily automation."
                )
            elif len(ext_profiles) > 0:
                next_steps.append(
                    "Run `bash scripts/pw-chrome init` to generate ~/.config/playwright-chrome/tokens.env (0600), then paste each profile's PLAYWRIGHT_MCP_EXTENSION_TOKEN locally (never paste tokens into chat)."
                )
            else:
                next_steps.append(
                    "After installing Playwright Extension, run `bash scripts/pw-chrome init` and fill ~/.config/playwright-chrome/tokens.env locally."
                )

    if tokens_perms_warning:
        recommendations.append(tokens_perms_warning)

    if len(profiles) == 1:
        recommendations.append(
            "Only 1 Chrome profile detected: strongly recommend creating separate Chrome profiles (e.g. keep Default for personal browsing and add Work/Test or per-account profiles for automation)."
        )
    if len(profiles) >= 1 and len(protected_profiles) == 0:
        recommendations.append(
            "No protected_profiles configured yet: consider protecting your personal profile (e.g. Default) via `pw-chrome-setup.py configure --protect Default`."
        )
    if effective_config and not effective_config.get("default_profile") and len(ready_profiles) > 1:
        recommendations.append(
            "Multiple ready profiles detected without default_profile: optionally set `--default-profile <name>` for `@default` shorthand."
        )
    if not deps["pw_chrome_in_path"] and launcher_state == "missing":
        recommendations.append(
            f"Optional: install ~/.local/bin/pw-chrome launcher via `python3 {Path(__file__).name} install`."
        )

    report = {
        "ready": ready,
        "all_tabs_ready": all_tabs_ready,
        "extension_id": EXTENSION_ID,
        "extension_store_url": EXTENSION_STORE_URL,
        "dependencies": deps,
        "bundled_scripts": bundled,
        "launcher": launcher_info,
        "config": effective_config,
        "remote_debugging": rd_info,
        "config_error": config_error,
        "tokens_mode": tokens_mode,
        "profiles_error": profiles_error,
        "profile_summary": {
            "total": len(profiles),
            "extension_installed": len(ext_profiles),
            "ready_non_protected": len(ready_profiles),
            "ready_protected": len(ready_protected_profiles),
            "protected": len(protected_profiles),
            "ready_names": [p.get("name") for p in ready_profiles],
        },
        "profiles": profiles,
        "next_steps": next_steps,
        "recommendations": recommendations,
    }

    if args.json:
        print(json.dumps(report, indent=2, ensure_ascii=False))
    else:
        print(f"pw-chrome readiness: {'READY' if ready else 'NOT READY'}")
        print(
            "dependencies: "
            + ", ".join(
                f"{label}={'ok' if val else 'MISSING'}"
                for label, val in (
                    ("bash", deps["bash"]),
                    ("jq", deps["jq"]),
                    ("node", deps["node"]),
                    ("npm", deps["npm"]),
                    ("playwright-cli", deps["playwright_cli"]),
                )
            )
        )
        path_desc = deps["pw_chrome_in_path"] or "not in PATH (use bundled scripts/pw-chrome)"
        print(f"pw-chrome command: {path_desc} (launcher={launcher_state})")
        if effective_config:
            paths = effective_config.get("paths", {})
            print(
                f"browser: {effective_config.get('browser')} | user_data_dir: {effective_config.get('user_data_dir')}"
            )
            print(
                f"default_profile: {effective_config.get('default_profile') or '(unset)'} | "
                f"protected_profiles: {effective_config.get('protected_profiles') or []}"
            )
            tok_state = (
                f"present (mode={tokens_mode or 'unknown'})"
                if paths.get("tokens_file_exists")
                else "missing"
            )
            print(f"tokens.env: {tok_state} ({paths.get('tokens_file')})")
            print(
                f"config.local.json: {'present' if paths.get('local_config_file_exists') else 'missing'} "
                f"({paths.get('local_config_file')})"
            )
            browser_name = str(effective_config.get("browser") or "chrome")
            inspect_url = (
                "edge://inspect/#remote-debugging"
                if browser_name.startswith("msedge")
                else "chrome://inspect/#remote-debugging"
            )
            if rd_available:
                rd_desc = f"available ({rd_info.get('cdp_url')}, allow_all_tabs={str(allow_all_tabs).lower()})"
            else:
                rd_desc = f"disabled (enable at {inspect_url} to use @all / --all-tabs mode)"
            print(f"all-tabs (CDP): {rd_desc}")
        elif config_error:
            print(f"config error: {config_error}")

        if profiles_error:
            print(f"profiles error: {profiles_error}")
        else:
            print(
                f"profiles: total={len(profiles)}, ext={len(ext_profiles)}, "
                f"ready={len(ready_profiles)} ({', '.join(p.get('name', '?') for p in ready_profiles) or 'none'}), "
                f"protected={len(protected_profiles)}"
            )
            for p in profiles:
                flags = []
                flags.append("ext=yes" if p.get("extension_installed") else "ext=no")
                flags.append("token=set" if p.get("token_set") else "token=missing")
                if p.get("protected"):
                    flags.append("PROTECTED")
                if p.get("is_default"):
                    flags.append("DEFAULT")
                print(f"  - {p.get('dir')} ({p.get('name')}): {', '.join(flags)}")

        if next_steps:
            print("\nnext steps:")
            for idx, step in enumerate(next_steps, 1):
                print(f"  {idx}. {step}")
        if recommendations:
            print("\nrecommendations:")
            for rec in recommendations:
                print(f"  - {rec}")

    return 0 if ready else 1


def _command_configure(args: argparse.Namespace) -> int:
    path = _local_config_path(args)
    data, original = _load_local_config(path)
    updated = dict(data)
    changed_any_flag = False

    if args.browser is not None:
        browser = args.browser.strip().lower()
        if browser not in SUPPORTED_BROWSERS:
            raise SetupError(
                f"unsupported --browser '{args.browser}' (supported: {', '.join(SUPPORTED_BROWSERS)})"
            )
        updated["browser"] = browser
        changed_any_flag = True

    if args.clear_user_data_dir:
        updated.pop("user_data_dir", None)
        changed_any_flag = True
    elif args.user_data_dir is not None:
        ud = _validate_no_newlines("--user-data-dir", args.user_data_dir.strip())
        if ud:
            updated["user_data_dir"] = ud
        else:
            updated.pop("user_data_dir", None)
        changed_any_flag = True

    if args.clear_default_profile:
        updated.pop("default_profile", None)
        changed_any_flag = True
    elif args.default_profile is not None:
        dp = _validate_no_newlines("--default-profile", args.default_profile.strip())
        if not dp:
            raise SetupError("--default-profile cannot be empty (use --clear-default-profile)")
        updated["default_profile"] = dp
        changed_any_flag = True

    if args.set_protected is not None:
        _validate_no_newlines("--set-protected", args.set_protected)
        items: list[str] = []
        seen: set[str] = set()
        for raw_item in args.set_protected.split(","):
            item = raw_item.strip()
            if not item:
                continue
            low = item.lower()
            if low not in seen:
                seen.add(low)
                items.append(item)
        updated["protected_profiles"] = items
        changed_any_flag = True

    if args.protect or args.unprotect:
        if "protected_profiles" in updated:
            existing_prot = updated["protected_profiles"]
        else:
            existing_prot = _read_managed_protected_profiles()
        if not isinstance(existing_prot, list) or not all(
            isinstance(x, str) for x in existing_prot
        ):
            raise SetupError(f"existing protected_profiles in {path} is not a string list")
        prot_list = list(existing_prot)
        if args.protect:
            for item in args.protect:
                clean = _validate_no_newlines("--protect", item.strip())
                if not clean:
                    raise SetupError("--protect requires a non-empty profile name or dir")
                if not any(x.lower() == clean.lower() for x in prot_list):
                    prot_list.append(clean)
            changed_any_flag = True
        if args.unprotect:
            remove_lowers = {
                _validate_no_newlines("--unprotect", item.strip()).lower()
                for item in args.unprotect
            }
            prot_list = [x for x in prot_list if x.lower() not in remove_lowers]
            changed_any_flag = True
        updated["protected_profiles"] = prot_list

    if args.alias or args.remove_alias:
        existing_aliases = updated.get("aliases", {})
        if not isinstance(existing_aliases, dict):
            raise SetupError(f"existing aliases in {path} is not a JSON object")
        aliases = dict(existing_aliases)
        if args.alias:
            for raw_pair in args.alias:
                k, v = _parse_kv_pair("--alias", raw_pair)
                aliases[k] = v
            changed_any_flag = True
        if args.remove_alias:
            for key in args.remove_alias:
                aliases.pop(key.strip(), None)
            changed_any_flag = True
        updated["aliases"] = aliases

    if args.color or args.remove_color:
        existing_colors = updated.get("session_colors", {})
        if not isinstance(existing_colors, dict):
            raise SetupError(f"existing session_colors in {path} is not a JSON object")
        colors = dict(existing_colors)
        if args.color:
            for raw_pair in args.color:
                k, v = _parse_kv_pair("--color", raw_pair)
                v_low = v.lower()
                if v_low not in SUPPORTED_COLORS:
                    raise SetupError(
                        f"unsupported color '{v}' for '{k}' (supported: {', '.join(SUPPORTED_COLORS)})"
                    )
                colors[k] = v_low
            changed_any_flag = True
        if args.remove_color:
            for key in args.remove_color:
                colors.pop(key.strip(), None)
            changed_any_flag = True
        updated["session_colors"] = colors

    if args.background is not None:
        updated["background"] = _parse_bool(args.background)
        changed_any_flag = True

    if args.session_scope is not None:
        scope = args.session_scope.strip().lower()
        if scope not in SUPPORTED_SCOPES:
            raise SetupError(
                f"invalid --session-scope '{args.session_scope}' (supported: {', '.join(SUPPORTED_SCOPES)})"
            )
        updated["session_scope"] = scope
        changed_any_flag = True

    if args.idle_timeout is not None:
        if args.idle_timeout < 0:
            raise SetupError("--idle-timeout must be a non-negative integer (0 disables)")
        updated["idle_timeout_ms"] = args.idle_timeout
        changed_any_flag = True

    if args.allow_all_tabs is not None:
        updated["allow_all_tabs"] = _parse_bool(args.allow_all_tabs)
        changed_any_flag = True

    if not changed_any_flag:
        raise SetupError(
            "configure requires at least one setting option (e.g. --default-profile, --protect, --browser, --alias, --color)"
        )

    rendered = json.dumps(updated, indent=2, ensure_ascii=False, sort_keys=True) + "\n"
    if rendered == original:
        mode = _file_mode_octal(path)
        if mode == "600":
            print(f"unchanged: {path}")
            return 0
        if args.dry_run:
            print(f"would chmod 0600: {path}")
            return 0
        os.chmod(path, 0o600)
        print(f"secured: {path}")
        return 0

    if args.dry_run:
        action = "create" if original is None else "update"
        print(f"would {action}: {path}")
        print(rendered, end="")
        return 0

    _write_file_atomic(path, rendered, 0o600)
    action = "created" if original is None else "updated"
    print(f"{action}: {path}")
    return 0


def _command_install(args: argparse.Namespace) -> int:
    if not PW_CHROME_SOURCE.is_file():
        raise SetupError(f"bundled script is missing: {PW_CHROME_SOURCE}")
    target = _expanded_path(args.bin_dir) / "pw-chrome"
    if os.path.lexists(target) and not _is_owned_launcher(target, PW_CHROME_SOURCE):
        raise SetupError(
            f"refusing to replace command path not owned by this skill: {target} "
            "(keep existing owner, pass --bin-dir, or call bundled scripts/pw-chrome directly)"
        )
    state = _launcher_state(target, PW_CHROME_SOURCE)
    if state == "installed":
        print(f"unchanged: {target}")
        return 0
    if args.dry_run:
        action = "install" if state == "missing" else "update"
        print(f"would {action}: {target}")
        return 0
    _write_file_atomic(target, _launcher_text(PW_CHROME_SOURCE), 0o755)
    action = "installed" if state == "missing" else "updated"
    print(f"{action}: {target}")
    return 0


def _command_uninstall(args: argparse.Namespace) -> int:
    target = _expanded_path(args.bin_dir) / "pw-chrome"
    if not os.path.lexists(target):
        print(f"absent: {target}")
        return 0
    if not _is_owned_launcher(target, PW_CHROME_SOURCE):
        raise SetupError(
            f"refusing to remove command path not owned by this skill: {target}"
        )
    if args.dry_run:
        print(f"would remove: {target}")
        return 0
    target.unlink()
    print(f"removed: {target}")
    return 0


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pw-chrome-setup.py",
        description="Read-only diagnostics, local config writer, and launcher manager for pw-chrome.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    for name in ("doctor", "status"):
        p_doc = sub.add_parser(
            name, help="inspect dependencies, Chrome profiles, tokens, config, and launcher readiness"
        )
        p_doc.add_argument("--browser", help="override browser channel for check")
        p_doc.add_argument("--user-data-dir", help="override browser User Data directory for check")
        p_doc.add_argument("--bin-dir", default=str(_default_bin_dir()))
        p_doc.add_argument("--config", help="override config.local.json path")
        p_doc.add_argument("--json", action="store_true", help="output JSON report")
        p_doc.set_defaults(func=_command_doctor)

    p_cfg = sub.add_parser(
        "configure",
        help="atomically update ~/.config/playwright-chrome/config.local.json (never writes tokens)",
    )
    p_cfg.add_argument("--config", help="override config.local.json path")
    p_cfg.add_argument("--browser", help="default browser channel (e.g. chrome, msedge)")
    p_cfg.add_argument("--user-data-dir", help="custom browser User Data directory")
    p_cfg.add_argument("--clear-user-data-dir", action="store_true")
    p_cfg.add_argument("--default-profile", help="default profile for @default")
    p_cfg.add_argument("--clear-default-profile", action="store_true")
    p_cfg.add_argument(
        "--protect",
        action="append",
        help="add profile display name or directory to protected_profiles (repeatable)",
    )
    p_cfg.add_argument(
        "--unprotect",
        action="append",
        help="remove profile from protected_profiles (repeatable)",
    )
    p_cfg.add_argument(
        "--set-protected",
        help="replace protected_profiles with comma-separated list (empty clears)",
    )
    p_cfg.add_argument(
        "--alias",
        action="append",
        help="set profile alias as ALIAS=PROFILE (repeatable)",
    )
    p_cfg.add_argument(
        "--remove-alias", action="append", help="remove profile alias (repeatable)"
    )
    p_cfg.add_argument(
        "--color",
        action="append",
        help="set Tab Group color as PROFILE=COLOR (repeatable)",
    )
    p_cfg.add_argument(
        "--remove-color", action="append", help="remove Tab Group color (repeatable)"
    )
    p_cfg.add_argument("--background", help="default background mode (true/false)")
    p_cfg.add_argument("--session-scope", help="session scope (auto/conversation/profile)")
    p_cfg.add_argument("--idle-timeout", type=int, help="idle timeout in ms (0 disables)")
    p_cfg.add_argument(
        "--allow-all-tabs",
        help="allow @all / --all-tabs CDP mode even when protected_profiles are set (true/false)",
    )
    p_cfg.add_argument("--dry-run", action="store_true")
    p_cfg.set_defaults(func=_command_configure)

    p_inst = sub.add_parser(
        "install", help="install owned 0755 pw-chrome launcher into ~/.local/bin"
    )
    p_inst.add_argument("--bin-dir", default=str(_default_bin_dir()))
    p_inst.add_argument("--dry-run", action="store_true")
    p_inst.set_defaults(func=_command_install)

    p_uninst = sub.add_parser(
        "uninstall", help="remove owned pw-chrome launcher from ~/.local/bin"
    )
    p_uninst.add_argument("--bin-dir", default=str(_default_bin_dir()))
    p_uninst.add_argument("--dry-run", action="store_true")
    p_uninst.set_defaults(func=_command_uninstall)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except SetupError as exc:
        print(f"pw-chrome-setup: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
