#!/usr/bin/env python3
"""Render a strictly validated Secrets Manager JSON object on standard input."""
import base64
import ipaddress
import json
import re
import sys
from urllib.parse import parse_qsl
from urllib.request import ProxyHandler, Request, build_opener


def public_ipv4():
    metadata = "http://169.254.169.254/latest/"
    client = build_opener(ProxyHandler({}))
    token_request = Request(metadata + "api/token", method="PUT", headers={
        "X-aws-ec2-metadata-token-ttl-seconds": "30",
    })
    with client.open(token_request, timeout=4) as response:
        token = response.read(2048).decode("ascii")
    ip_request = Request(metadata + "meta-data/public-ipv4", headers={
        "X-aws-ec2-metadata-token": token,
    })
    with client.open(ip_request, timeout=4) as response:
        address = ipaddress.IPv4Address(response.read(64).decode("ascii").strip())
    if not address.is_global or address.is_multicast:
        raise ValueError
    return str(address)


def validate_atlas_uri(uri):
    # SRV enables TLS by default. Admit only known options with safe values.
    credential = r"(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+"
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    match = re.fullmatch(
        rf"mongodb\+srv://{credential}:{credential}@(?:{label}\.)+mongodb\.net/"
        r"(?P<database>[A-Za-z0-9_-]{1,63})(?:\?(?P<query>[^#\s]+))?", uri
    )
    if not match or match["database"].lower() in {"admin", "local", "config"}:
        raise ValueError
    query = match["query"]
    if query is None:
        return
    options = {
        "appName": r"[A-Za-z0-9._ -]{1,128}", "authSource": "admin",
        "retryWrites": "true", "w": "majority", "tls": "true",
    }
    seen = set()
    for name, value in parse_qsl(query, strict_parsing=True, keep_blank_values=True):
        if name in seen or name not in options or not re.fullmatch(options[name], value):
            raise ValueError
        seen.add(name)


def render(payload, hostname):
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if hostname and (len(hostname) > 253 or not re.fullmatch(rf"(?:{label}\.)+[a-z]{{2,63}}", hostname)):
        raise ValueError
    origin = "https://" + (hostname or public_ipv4())
    google = ("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_CALLBACK_URL")
    allowed = {"APP_JWT_KEY", "APP_ORIGIN", "MONGODB_URI", *google}
    if not isinstance(payload, dict) or payload.keys() - allowed:
        raise ValueError
    for value in payload.values():
        if not isinstance(value, str) or not re.fullmatch(r"[ -~]+", value):
            raise ValueError
        if "'" in value or "\\" in value:
            raise ValueError
    validate_atlas_uri(payload.get("MONGODB_URI", ""))
    if payload.get("APP_ORIGIN", origin) != origin:
        raise ValueError
    key = payload.get("APP_JWT_KEY", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        raise ValueError
    if base64.urlsafe_b64encode(base64.urlsafe_b64decode(key + "=")).decode() != key + "=":
        raise ValueError
    if any(field in payload for field in google):
        if not hostname or not all(payload.get(field, "").strip() for field in google):
            raise ValueError
        if payload["GOOGLE_CALLBACK_URL"] != origin + "/auth/callback":
            raise ValueError
    values = {"APP_ORIGIN": origin, **payload}
    return "".join(f"{name}='{value}'\n" for name, value in values.items())


if __name__ == "__main__":
    try:
        content = render(json.load(sys.stdin), sys.argv[1])
    except (ValueError, TypeError, OSError):
        sys.exit("Could not verify runtime secret, origin, or instance public address")
    sys.stdout.write(content)
