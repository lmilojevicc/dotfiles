"""Registers LSP-speaking linters as external Serena language servers.

Minimal adapters: the SolidLanguageServer base class owns all LSP plumbing
(didOpen, publishDiagnostics aggregation, request handling); the subclass only
supplies the launch command and completes the initialize handshake.

Runs in the environment uvx builds for Serena (scripts/lean-mcp-profiles/
serena-lean.json: serena-agent with this package as an editable extra), where
solidlsp is provided by the serena-agent package. scripts/serena-lint-bootstrap
builds the same environment as a local .venv for type-checking the adapter.
"""

import os
import shutil
import threading

from solidlsp.ls import SolidLanguageServer
from solidlsp.ls_config import (
    ExternalLanguageServerId,
    FilenameMatcher,
    LanguageServerRegistry,
)
from solidlsp.lsp_protocol_handler.server import ProcessLaunchInfo

# Mason installs its binaries under the XDG data dir; a relative or unset
# XDG_DATA_HOME means the spec default, ~/.local/share.
_DATA_HOME = os.environ.get("XDG_DATA_HOME", "")
MASON_BIN = os.path.join(
    _DATA_HOME if os.path.isabs(_DATA_HOME) else os.path.expanduser("~/.local/share"),
    "nvim",
    "mason",
    "bin",
)


def _resolve(binary: str) -> str:
    return shutil.which(binary) or f"{MASON_BIN}/{binary}"


class ExternalLspServer(SolidLanguageServer):
    """Generic adapter for a stdio LSP server that publishes diagnostics."""

    CMD: tuple[str, ...] = ()
    LANGUAGE_ID = "plaintext"

    def __init__(self, config, repository_root_path: str, solidlsp_settings):
        self.server_ready = threading.Event()
        super().__init__(
            config, repository_root_path, None, self.LANGUAGE_ID, solidlsp_settings
        )

    def _create_process_launch_info(self) -> ProcessLaunchInfo:
        return ProcessLaunchInfo(cmd=list(self.CMD), cwd=self.repository_root_path)

    def _create_base_initialize_params(self) -> dict:
        # standard solidlsp client capability set (mirrors basedpyright_server)
        return {
            "capabilities": {
                "workspace": {
                    "workspaceEdit": {"documentChanges": True},
                    "didChangeConfiguration": {"dynamicRegistration": True},
                    "didChangeWatchedFiles": {"dynamicRegistration": True},
                    "symbol": {
                        "dynamicRegistration": True,
                        "symbolKind": {"valueSet": list(range(1, 27))},
                    },
                    "executeCommand": {"dynamicRegistration": True},
                },
                "textDocument": {
                    "synchronization": {
                        "dynamicRegistration": True,
                        "willSave": True,
                        "willSaveWaitUntil": True,
                        "didSave": True,
                    },
                    "hover": {
                        "dynamicRegistration": True,
                        "contentFormat": ["markdown", "plaintext"],
                    },
                    "definition": {"dynamicRegistration": True},
                    "references": {"dynamicRegistration": True},
                    "documentSymbol": {
                        "dynamicRegistration": True,
                        "hierarchicalDocumentSymbolSupport": True,
                    },
                    "publishDiagnostics": {"relatedInformation": True},
                },
            },
        }

    def _start_server(self) -> None:
        def do_nothing(_params: dict) -> None:
            return

        def on_log_message(msg: dict) -> None:
            if "start" in str(msg.get("message", "")).lower():
                self.server_ready.set()

        self.server.on_request("client/registerCapability", do_nothing)
        self.server.on_request("workspace/executeClientCommand", do_nothing)
        self.server.on_notification("$/progress", do_nothing)
        self.server.on_notification("window/logMessage", on_log_message)
        self.server.on_notification("textDocument/publishDiagnostics", do_nothing)

        self.server.start()
        self.server.send.initialize(self._create_initialize_params())
        self.server.notify.initialized({})
        self.server_ready.set()


class RuffLspServer(ExternalLspServer):
    """ruff server — lints Python (F401 unused import, F841 unused var, ...)."""

    CMD = ("ruff", "server")
    LANGUAGE_ID = "python"


class OxlintLspServer(ExternalLspServer):
    """oxlint --lsp — lints TS/JS/JSX/TSX."""

    CMD = ("oxlint", "--lsp")
    LANGUAGE_ID = "typescript"


def register() -> None:
    registry = LanguageServerRegistry.get_instance()
    registry.register(
        ExternalLanguageServerId(
            key="python_ruff",
            matcher=FilenameMatcher(".py"),
            implementation=RuffLspServer,
        ),
        allow_override=True,
    )
    registry.register(
        ExternalLanguageServerId(
            key="typescript_oxlint",
            matcher=FilenameMatcher(
                ".ts", ".tsx", ".jsx", ".js", ".mts", ".cts", ".mjs", ".cjs"
            ),
            implementation=OxlintLspServer,
        ),
        allow_override=True,
    )
