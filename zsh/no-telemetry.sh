# Telemetry and usage-tracking opt-outs for the installed CLI tooling.
#
# Sourced from both .zprofile (login shells) and .zshrc (interactive non-login
# shells such as new tmux panes), because neither file alone covers every shell.
# Each variable was verified against the installed version's own source or
# binary; the tool it belongs to is named inline.
#
# GUI applications do not read these files. Docker Desktop and Zed have their
# own settings (AnalyticsEnabled=false, telemetry.metrics=false) which are
# configured separately.

# Cross-tool conventions: https://donottrack.sh and the widely-adopted
# DISABLE_TELEMETRY switch. Read by huggingface_hub, skills, gh (DO_NOT_TRACK
# only), bun and others.
export DO_NOT_TRACK=1
export DISABLE_TELEMETRY=1

# Homebrew: analytics state is already off; the variable keeps it off on new
# machines and for `brew` invocations that rebuild state.
export HOMEBREW_NO_ANALYTICS=1

# Go toolchain: Go 1.23+ counts local usage and uploads it unless set to off.
# `go telemetry off` persists the same mode on disk.
export GOTELEMETRY=off

# GitHub CLI (2.106): sends usage telemetry by default. GH_TELEMETRY takes
# precedence over DO_NOT_TRACK, so it is set explicitly.
export GH_TELEMETRY=false

# Pi coding agent: install telemetry is opt-in and already disabled in
# pi/settings.json (enableInstallTelemetry: false); the env var is the hard
# override for shells that do not load that file.
export PI_TELEMETRY=0

# huggingface_hub (used by `hf` and parakeet-mlx): sends library usage topics.
export HF_HUB_DISABLE_TELEMETRY=1

# Serena (MCP server): posts os/version/backend to oraios-software.de on start.
# The check is an exact string comparison against "false".
export SERENA_USAGE_REPORTING=false

# DevPod CLI: contributes to loft-sh's telemetry agent.
export DEVPOD_DISABLE_TELEMETRY=true
