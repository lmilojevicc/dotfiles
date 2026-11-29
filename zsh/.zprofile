# Machine-local login exports must be present before mise initializes shims.
[[ -f "$HOME/.zprofile.local" ]] && source "$HOME/.zprofile.local"

# Telemetry opt-outs for the installed CLI tooling (see the file for provenance).
# Login shells include non-interactive ones, so this must come before mise.
[[ -f "$HOME/.config/zsh/no-telemetry.sh" ]] && source "$HOME/.config/zsh/no-telemetry.sh"

# Must precede shim activation: shims resolve config via MISE_ENV.
export MISE_ENV="${MISE_ENV:-macos}"

# Login shells (including noninteractive ones) need runtime/tool shims on PATH.
if mise_bin=$(command -v mise); then
    :
elif [[ -x /opt/homebrew/bin/mise ]]; then
    mise_bin=/opt/homebrew/bin/mise
elif [[ -x /usr/local/bin/mise ]]; then
    mise_bin=/usr/local/bin/mise
else
    mise_bin=""
fi

if [[ -n "$mise_bin" ]]; then
    eval "$("$mise_bin" activate zsh --shims)"
fi
unset mise_bin

# Neovim LSP binaries installed by Mason. Claude Code plugins (cc-lens) start
# language servers from the PATH of the shell `claude` is launched from; Mason
# only puts them on nvim's internal PATH.
path=("$HOME/.local/share/nvim/mason/bin" $path)
