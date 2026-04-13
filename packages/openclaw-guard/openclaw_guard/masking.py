"""Mask sensitive fields in JSON response bodies."""
import json
import re

# Also catch sensitive values in non-JSON text
_SENSITIVE_PATTERNS = re.compile(
    r'(?i)(sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{36}|xox[bpras]-[a-zA-Z0-9\-]+)',
)


def _mask(v):
    if isinstance(v, str) and len(v) > 4:
        return v[:2] + "*" * (len(v) - 4) + v[-2:]
    if isinstance(v, str):
        return "****"
    # Also mask non-string sensitive values (ints, etc.)
    return "****"


def mask_dict(data, fields):
    if isinstance(data, dict):
        return {k: (_mask(v) if any(f in k.lower() for f in fields) else mask_dict(v, fields))
                for k, v in data.items()}
    if isinstance(data, list):
        return [mask_dict(i, fields) for i in data]
    return data


def mask_text(text):
    """Mask known secret patterns in plain text."""
    return _SENSITIVE_PATTERNS.sub(lambda m: m.group()[:4] + "****", text)


def mask_body(body, fields):
    if not fields or not body:
        return body
    try:
        data = json.loads(body)
        return json.dumps(mask_dict(data, fields)).encode()
    except (json.JSONDecodeError, UnicodeDecodeError):
        # For non-JSON, mask known secret patterns
        try:
            text = body.decode("utf-8", errors="replace")
            masked = mask_text(text)
            return masked.encode()
        except Exception:
            return body
