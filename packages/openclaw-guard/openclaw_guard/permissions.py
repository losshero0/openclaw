"""RBAC permission checker."""
import posixpath

# URL prefix → permission category
PATH_MAP = {
    "chat": "chat", "api": "chat", "whoami": "chat",
    "tools": "tools", "skills": "skills",
    "cron": "cron.read", "config": "config",
    "sessions": "chat", "agents": "chat",
}


def _normalize_path(path):
    """Normalize path to prevent traversal attacks like /chat/../config."""
    return posixpath.normpath(path)


def check_permission(roles, role_name, path):
    role = roles.get(role_name, {})
    perms = role.get("permissions", [])
    if "*" in perms:
        return True
    normalized = _normalize_path(path)
    parts = normalized.strip("/").split("/")
    category = parts[0] if parts else ""
    needed = PATH_MAP.get(category, category)
    return needed in perms
