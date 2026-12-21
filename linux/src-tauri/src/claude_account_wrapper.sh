claude() (
  unset CLAUDE_CONFIG_DIR
  local id="" arg print="" resume="" explicit=""
  if [ -f "$_birdnion_claude_root/active" ]; then
    id="$(cat "$_birdnion_claude_root/active")" || return
  fi
  case "$id" in
    ""|system) ;;
    *[!0-9a-f]*) return 1 ;;
    *)
      local profile="$_birdnion_claude_root/accounts/$id"
      [ "${#id}" -eq 32 ] && [ -d "$profile" ] && [ ! -L "$profile" ] || return 1
      export CLAUDE_CONFIG_DIR="$profile"
      ;;
  esac
  for arg in "$@"; do
    case "$arg" in
      --) break ;;
      -p|--print) print=1 ;;
      -r|-c|--resume|--resume=*|--continue) resume=1 ;;
      --allow-account-switch) explicit=1 ;;
    esac
  done
  if [ -n "$print" ] && [ -n "$resume" ] && [ -z "$explicit" ] &&
      [ "$(cat "$_birdnion_claude_root/allow-resume" 2>/dev/null)" = 1 ]; then
    set -- --allow-account-switch "$@"
  fi
  command claude "$@"
)
