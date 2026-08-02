"""Hermes directory-plugin entry point."""

if __package__:
    from .workflow_factory import register
else:  # Pytest imports a repository-root __init__.py as a top-level module.
    from workflow_factory import register

__all__ = ["register"]
