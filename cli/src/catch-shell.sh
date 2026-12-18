# Sourced by the temporary BASH_ENV installed for the trigger command.
__idectl_shell_catch() {
  local __idectl_src=$1 __idectl_line=$2 __idectl_cmd=$3 __idectl_status=$4
  shift 4
  local __idectl_i __idectl_name __idectl_value __idectl_text __idectl_part __idectl_raw
  for __idectl_i in "${!__idectl_files[@]}"; do
    [[ $__idectl_line == "${__idectl_lines[__idectl_i]}" && $__idectl_src -ef ${__idectl_files[__idectl_i]} ]] || continue
    [[ ! -e $__idectl_dir/$__idectl_i ]] || continue
    __idectl_raw=$__idectl_cmd
    printf -v __idectl_text '  BASH_COMMAND = %.240q\n' "$__idectl_cmd"
    for __idectl_name in "${__idectl_exprs[@]}"; do
      if [[ ${__idectl_name,,} =~ (token|password|passwd|credential|cookie|secret|api_?key|session_?id|authorization|bearer) ]]; then
        __idectl_value='<redacted>'
      elif [[ $__idectl_name == '?' ]]; then
        __idectl_value=$__idectl_status
      elif [[ -v $__idectl_name ]]; then
        __idectl_value=${!__idectl_name}
      else
        __idectl_value='<unset>'
      fi
      printf -v __idectl_part '  %s = %.240q\n' "$__idectl_name" "$__idectl_value"
      __idectl_text+=$__idectl_part
      __idectl_raw+=$'\n'$__idectl_value
    done
    [[ -z $__idectl_match || $__idectl_raw == *"$__idectl_match"* ]] || continue
    # More than one shell can reach a line. Keep the first matching stop.
    (set -o noclobber; printf '%s' "$__idectl_text" > "$__idectl_dir/$__idectl_i") 2>/dev/null || :
  done
  return 0
}

set -o functrace
trap '__idectl_shell_catch "${BASH_SOURCE[0]-}" "$LINENO" "$BASH_COMMAND" "$?" "$@"' DEBUG
