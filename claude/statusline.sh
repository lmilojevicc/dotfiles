#!/usr/bin/env bash
# Claude Code status line in the Zentui Minimalist style, on one row.
# Left: folder · branch, * when dirty, ⇡ahead ⇣behind its upstream.
# Right: prompt cache time left · cost · model · effort · context used/total.
# Context colors: warning 70, error 90.
# Cache: Claude Code keeps the prompt cache for CLAUDE_STATUSLINE_CACHE_TTL seconds
# (default 3600) after the last main-thread assistant message in the transcript; the
# settings' refreshInterval re-runs this script so the countdown moves while idle.
export LC_ALL=C.UTF-8
input=$(cat)

IFS=$'\x1f' read -r cwd model model_id effort used_in used_out pct_json size cost transcript < <(
  printf '%s' "$input" | jq -r '[
    (.workspace.current_dir // .cwd // ""),
    (.model.display_name // "model"),
    (.model.id // ""),
    (.effort.level // ""),
    (.context_window.total_input_tokens // 0),
    (.context_window.total_output_tokens // 0),
    ((.context_window.used_percentage // 0) | floor),
    (.context_window.context_window_size // 0),
    (.cost.total_cost_usd // 0),
    (.transcript_path // "")
  ] | map(tostring) | join("\u001f")'
)

# Auto-compact window: per-model autoCompactWindow from local, project, then user
# settings (first number wins). Unset or "auto" falls back to the full window.
compact=0
for f in "$cwd/.claude/settings.local.json" "$cwd/.claude/settings.json" "$HOME/.claude/settings.json"; do
  [[ -n $cwd && -f $f ]] || continue
  v=$(jq -r --arg m "$model_id" '(.modelSettings[$m].autoCompactWindow // .autoCompactWindow // empty) | select(type == "number")' "$f" 2>/dev/null)
  if [[ -n $v ]]; then
    compact=${v%.*}
    break
  fi
done

# Percent and total are relative to the compact window, so they match when compaction runs.
if ((compact > 0)); then
  pct=$(awk -v u="$((used_in + used_out))" -v c="$compact" 'BEGIN { printf "%d", u / c * 100 + 0.5 }')
  shown=$compact
else
  pct=$pct_json
  shown=$size
fi

# Same rules as Zentui's formatCount: 400k, 1.0M, and so on.
fmt_count() {
  awk -v v="$1" 'BEGIN {
    if (v < 1000) printf "%d", v
    else if (v < 10000) printf "%.1fk", v / 1000
    else if (v < 1000000) printf "%dk", int(v / 1000 + 0.5)
    else if (v < 10000000) printf "%.1fM", v / 1000000
    else printf "%dM", int(v / 1000000 + 0.5)
  }'
}

branch=""
dirty=""
sync=""
if [[ -n $cwd && -d $cwd ]]; then
  branch=$(git --no-optional-locks -C "$cwd" symbolic-ref --short -q HEAD 2>/dev/null ||
    git --no-optional-locks -C "$cwd" rev-parse --short HEAD 2>/dev/null)
  if [[ -n $branch ]]; then
    [[ -n $(git --no-optional-locks -C "$cwd" status --porcelain --untracked-files=no 2>/dev/null) ]] && dirty="*"
    # "behind<TAB>ahead" against the upstream; nothing when there is no upstream.
    if read -r behind ahead < <(git --no-optional-locks -C "$cwd" rev-list --left-right --count '@{upstream}...HEAD' 2>/dev/null); then
      ((ahead > 0)) && sync+="⇡${ahead}"
      ((behind > 0)) && sync+="${sync:+ }⇣${behind}"
    fi
  fi
fi
folder="${cwd##*/}"

# Prompt cache: seconds left since the last main-thread (not subagent) assistant message.
cache_left=""
if [[ -n $transcript && -f $transcript ]]; then
  reverse=(tac)
  command -v tac >/dev/null || reverse=(tail -r) # macOS has no tac
  last=$("${reverse[@]}" "$transcript" 2>/dev/null | grep '"type":"assistant"' | grep -m1 -v '"isSidechain":true' |
    jq -r '.timestamp // empty | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601' 2>/dev/null)
  if [[ -n $last ]]; then
    cache_left=$((${CLAUDE_STATUSLINE_CACHE_TTL:-3600} - ($(date +%s) - ${last%.*})))
  fi
fi

ICON_GIT=''
ICON_DIR=''

RESET=$'\033[0m'
C_BRANCH=$'\033[1;34m'
C_DIRTY=$'\033[33m'
C_PATH=$'\033[34m'
C_SEP=$'\033[90m'
C_COST=$'\033[32m'
C_MODEL=$'\033[1;35m'
C_EFFORT=$'\033[33m'
C_SYNC=$'\033[36m'

pct=${pct:-0}
if ((pct >= 90)); then
  C_CTX=$'\033[31m'
elif ((pct >= 70)); then
  C_CTX=$'\033[33m'
else C_CTX=$'\033[32m'; fi

sep="${C_SEP} · ${RESET}"

left=""
if [[ -n $folder ]]; then
  left="${C_PATH}${ICON_DIR} ${folder}${RESET}"
fi
if [[ -n $branch ]]; then
  left+="${left:+${sep}}${C_BRANCH}${ICON_GIT} ${branch}${RESET}"
  [[ -n $dirty ]] && left+=" ${C_DIRTY}${dirty}${RESET}"
  [[ -n $sync ]] && left+=" ${C_SYNC}${sync}${RESET}"
fi

ctx="${pct}%"
if ((${shown:-0} > 0)); then ctx+="/$(fmt_count "$shown")"; fi

parts=()
# Green with time to spare, yellow in the last 10 minutes, red once it has expired.
if [[ -n $cache_left ]]; then
  if ((cache_left <= 0)); then
    parts+=($'\033[31m'"cache cold${RESET}")
  elif ((cache_left <= 600)); then
    parts+=($'\033[33m'"cache $(((cache_left + 59) / 60))m${RESET}")
  else
    parts+=($'\033[32m'"cache $(((cache_left + 59) / 60))m${RESET}")
  fi
fi
parts+=("${C_COST}$(printf '$%.3f' "$cost")${RESET}" "${C_MODEL}${model}${RESET}")
[[ -n $effort ]] && parts+=("${C_EFFORT}${effort}${RESET}")
parts+=("${C_CTX}${ctx}${RESET}")

right="${parts[0]}"
for part in "${parts[@]:1}"; do right+="${sep}${part}"; done

visible() { printf '%s' "$1" | sed -E 's/\x1b\[[0-9;]*m//g'; }
width=${COLUMNS:-80}
vl=$(visible "$left")
vr=$(visible "$right")
fill=$((width - 4 - ${#vl} - ${#vr}))
# Fall back to a single space if the row is too narrow to pad.
((fill < 1)) && fill=1

printf '%s%*s%s' "$left" "$fill" "" "$right"
