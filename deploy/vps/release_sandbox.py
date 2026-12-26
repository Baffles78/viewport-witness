"""Recognise the browser-sandbox hardening a release slot may carry.

Both slots must otherwise match exactly. They may differ only while the
sandbox is rolled out (or rolled back): one slot may carry the pinned Chromium
seccomp profile, with or without BROWSER_SANDBOX=required, while the other
does not. Any other seccomp profile is refused.
"""

import json
from pathlib import Path

PROFILE = Path(__file__).with_name("chromium-seccomp.json")
REQUIRED = "BROWSER_SANDBOX=required"


def pinned_profile(path=PROFILE):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def split_sandbox(env, security_opt, profile):
    """Return (env, security_opt) without the sandbox items, after checking them."""
    has_profile = False
    others = []
    for option in security_opt or []:
        if option.startswith("seccomp="):
            try:
                content = json.loads(option[len("seccomp="):])
            except ValueError:
                content = None
            if profile is None or content != profile:
                raise RuntimeError("A release slot uses an unrecognised seccomp profile.")
            has_profile = True
        else:
            others.append(option)
    required = REQUIRED in env
    if any(value.startswith("BROWSER_SANDBOX=") and value != REQUIRED for value in env):
        raise RuntimeError("A release slot sets an unrecognised BROWSER_SANDBOX value.")
    if required and not has_profile:
        raise RuntimeError("A release slot requires the browser sandbox without the profile that allows it.")
    return [value for value in env if value != REQUIRED], others
