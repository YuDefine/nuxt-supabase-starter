#!/usr/bin/env bash
# PreToolUse:Bash hook — provenance gate on `git push` to origin/main
# (target = refspec destination: `origin main`, `HEAD:main`, `<branch>:main`, `refs/heads/main`, bare push on main)
#
# Blocks pushes to origin/main (or origin/master) when new commits lack
# /commit provenance (`Via: /commit` trailer) AND are substantive
# (>5 files changed, touching code files).
#
# Ad-hoc commits (≤5 files, or doc/config-only) pass without provenance.
# Fail-open on errors — avoids blocking normal push when infra breaks.
#
# TD-248: mechanical enforcement for rules/core/commit.md § 隔離 worktree
# ≠ 繞過 /commit. Ref: pitfall-isolated-worktree-raw-commit-push-bypasses-commit-gate

set -euo pipefail

if [ -n "${HOME:-}" ] && [ -z "${NODE_TEST_CONTEXT:-}" ]; then
  _gm="${CLADE_GATE_MODE:-${YUDEFINE_GATE_MODE:-}}"
  [ -z "$_gm" ] && [ -r "${XDG_CONFIG_HOME:-$HOME/.config}/clade/gate-mode" ] && _gm="$(tr -d '[:space:]' < "${XDG_CONFIG_HOME:-$HOME/.config}/clade/gate-mode" 2>/dev/null || true)"
  [ "$_gm" != "strict" ] && exit 0
fi

input=$(cat)

command=""
if command -v jq >/dev/null 2>&1; then
  command=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null || printf '')
fi


# Prefilter: no "push" substring anywhere → cannot be a push.
case "$command" in
  *push*) ;;
  *) exit 0 ;;
esac

# ── detector: prove it safe, or judge it ────────────────────────────────────────────────────────────
# The hook cannot know which refs a command will update (only git's pre-push stdin knows), so every doubt falls
# on the "judge it" side:
#   1. A strict lexer (lex_commands) reads the command the way bash would, but only the part of the shell
#      language it fully understands: words, '…', "…" without expansions, backslash escapes, comments,
#      ; & | && || newline, redirections, and heredocs / here-strings (their text is kept as stdin data of the
#      command that owns them). Anything else — $, backticks, ( ), <<-, an unbalanced quote — makes the whole
#      command UNCERTAIN. The one expansion it reads is the "$(cat <<'EOF' … EOF )" message idiom: a quoted
#      heredoc fed to cat is plain text.
#   2. Every word holding "push" must then be accounted for: the subcommand word of a parsed git push (whose
#      remote and refspecs are judged exactly), git stash push, git help, a -m/--message/-F value of
#      commit / stash / tag / merge / notes, or stdin data of a git command. Any other "push" — bash -c '…',
#      eval, an alias in -c, echo, a script name — makes the command UNCERTAIN: that text may run as a push.
#   UNCERTAIN means: in every candidate dir, judge HEAD, local main/master, every local branch the command names
#   and every commit it names (remote-tracking ref, tag, SHA) as if pushed to main and master. Exact mode judges
#   only refspecs whose destination may be main/master (HEAD, @ and heads/ are resolved; {a,b} is brace-expanded;
#   a glob source is expanded over the refs it matches, destination mapped; what cannot be read counts as main
#   or falls back to the UNCERTAIN set). A bare push judges remote.origin.push's refspecs when set.
# Candidate dirs = the hook's start dir, plus every statically resolvable target of cd / pushd / git -C /
# --git-dir / --work-tree / GIT_DIR= / GIT_WORK_TREE= anywhere in the command; each push is judged in each.
# Bash 3.2 (macOS) compatible: no associative arrays, no mapfile, no case-conversion expansion.

US=$'\037'
NL_MARK=$'\036'    # lex_commands writes a newline inside a word as this
DATA_MARK=$'\035'  # lex_commands prefixes stdin data (heredoc body, here-string) with this
TARGETS=()   # "<dir>$US<branch>$US<tip>" — every protected update to judge

# lex_commands <command>: prints UNCERTAIN, or one simple command per line, words joined by $US.
lex_commands() {
  printf '%s' "$1" | LC_ALL=C awk '
    function fail() { print "UNCERTAIN"; failed = 1; exit 0 }
    function endtok() {
      if (intok) {
        if (discard) discard = 0
        else { if (stdin_next) { tok = DM tok; stdin_next = 0 }; cmds[nc] = cmds[nc] (cmds[nc] == "" ? "" : US) tok }
      }
      tok = ""; intok = 0
    }
    function endcmd() { endtok(); if (discard || stdin_next) fail(); if (cmds[nc] != "") nc++; cmds[nc] = "" }
    # heredocs: called at an unquoted newline (s[i]); consumes each pending body and hands it to its command.
    function heredocs(   k, rest, e, body, dl) {
      for (k = 0; k < np; k++) {
        rest = substr(s, i + 1); dl = length(pd[k])
        if (substr(rest, 1, dl + 1) == pd[k] "\n" || rest == pd[k]) { body = ""; i += dl + 1 }
        else {
          e = index(rest, "\n" pd[k] "\n")
          if (e == 0) { if (substr(rest, length(rest) - dl) == "\n" pd[k]) e = length(rest) - dl; else fail() }
          body = substr(rest, 1, e - 1); i += e + dl + 1
        }
        if (!pq[k] && (index(body, "$") || index(body, BT) || index(body, "\\"))) fail()
        gsub(/\n/, NM, body)
        cmds[pc[k]] = cmds[pc[k]] (cmds[pc[k]] == "" ? "" : US) DM body
      }
      np = 0
    }
    {
      s = $0; n = length(s); nc = 0; cmds[0] = ""; np = 0
      for (i = 1; i <= n; i++) {
        c = substr(s, i, 1)
        if (c == "\\") {
          if (i == n) fail()
          d = substr(s, i + 1, 1); i++
          if (d != "\n") { tok = tok d; intok = 1 }
        } else if (c == " " || c == "\t") {
          endtok()
        } else if (c == "\n") {
          endtok(); heredocs(); endcmd()
        } else if (c == "&" && substr(s, i + 1, 1) == ">") {
          endtok(); i++; if (substr(s, i + 1, 1) == ">") i++; discard = 1
        } else if (c == ";" || c == "|" || c == "&") {
          endcmd()
        } else if (c == ">" || c == "<") {
          if (intok && tok ~ /^[0-9]+$/) { tok = ""; intok = 0 } else endtok()
          if (c == "<" && substr(s, i + 1, 2) == "<<") {
            i += 2; stdin_next = 1
          } else if (c == "<" && substr(s, i + 1, 1) == "<") {
            i++
            if (substr(s, i + 1, 1) == "-") fail()
            while (substr(s, i + 1, 1) == " " || substr(s, i + 1, 1) == "\t") i++
            q = substr(s, i + 1, 1)
            if (q == SQ || q == "\"") {
              e = index(substr(s, i + 2), q); if (e == 0) fail()
              pd[np] = substr(s, i + 2, e - 1); pq[np] = 1; i += e + 1
            } else if (match(substr(s, i + 1), /^[A-Za-z0-9_]+/)) {
              pd[np] = substr(s, i + 1, RLENGTH); pq[np] = 0; i += RLENGTH
            } else fail()
            if (pd[np] == "") fail()
            pc[np] = nc; np++
          } else {
            while (substr(s, i + 1, 1) ~ /[>|&]/) i++
            discard = 1
          }
        } else if (c == SQ) {
          e = index(substr(s, i + 1), SQ); if (e == 0) fail()
          tok = tok substr(s, i + 1, e - 1); intok = 1; i += e
        } else if (c == "\"") {
          intok = 1
          for (i++; ; i++) {
            if (i > n) fail()
            c = substr(s, i, 1)
            if (c == "\"") break
            if (c == "\\") {
              d = substr(s, i + 1, 1); i++
              if (d == "\n") continue
              if (d == "$" || d == BT || d == "\"" || d == "\\") tok = tok d; else tok = tok "\\" d
            } else if (c == "$") {
              # the one expansion read: a quoted heredoc fed to cat inside $( ) is text
              if (!match(substr(s, i), HDRE)) fail()
              hd = substr(s, i, RLENGTH); sub(/^[^\047]*\047/, "", hd); sub(/\047.*/, "", hd)
              rest = substr(s, i + RLENGTH)
              if (substr(rest, 1, length(hd) + 1) == hd "\n") { body = ""; i += RLENGTH + length(hd) + 1 }
              else { e = index(rest, "\n" hd "\n"); if (e == 0) fail(); body = substr(rest, 1, e - 1); i += RLENGTH + e + length(hd) + 1 }
              while (substr(s, i, 1) ~ /[ \t\n]/) i++
              if (substr(s, i, 1) != ")") fail()
              tok = tok body
            } else if (c == BT) {
              fail()
            } else tok = tok c
          }
        } else if (c == "$" || c == BT || c == "(" || c == ")") {
          fail()
        } else if (c == "#" && !intok) {
          while (i < n && substr(s, i + 1, 1) != "\n") i++
        } else {
          tok = tok c; intok = 1
        }
      }
      if (np > 0) fail()
      endcmd()
    }
    END {
      if (failed) exit 0
      for (k = 0; k < nc; k++) { t = cmds[k]; gsub(/\n/, NM, t); print t }
    }' RS='\001' SQ="'" BT='`' US="$US" NM="$NL_MARK" DM="$DATA_MARK" \
       HDRE='^[$][(]cat[ \t]+<<[ \t]*\047[A-Za-z_][A-Za-z0-9_]*\047[ \t]*\n'
}

# resolve_dir <base> <target>: absolute dir for <target> relative to <base>; prints nothing when it cannot be
# resolved statically (variables, command substitution, cd -, nonexistent).
resolve_dir() {
  local base=$1 t=$2 cand vname
  case "$t" in
    '$HOME'|'${HOME}') t="~" ;;
    '$HOME/'*) t="~/${t#'$HOME/'}" ;;
    '${HOME}/'*) t="~/${t#'${HOME}/'}" ;;
  esac
  # A variable the hook's own environment defines is read, so cd "$REPO" / git -C "${REPO}/x" still names a dir;
  # one it does not know (set only inside the command, or a $(…)) stays unresolved and drops out.
  if [[ "$t" =~ ^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?(/.*)?$ ]]; then
    vname=${BASH_REMATCH[1]}
    if [ -n "${!vname-}" ]; then t="${!vname}${BASH_REMATCH[2]-}"; fi
  fi
  case "$t" in
    ''|-) return 0 ;;
    '~') cand=${HOME:-} ;;
    '~/'*) cand="${HOME:-}/${t#'~/'}" ;;
    *'$'*) return 0 ;;
    /*) cand=$t ;;
    *) cand="$base/$t" ;;
  esac
  if [ -n "$cand" ] && [ -d "$cand" ]; then
    (cd "$cand" 2>/dev/null && pwd -P) || true
  fi
}

DIRS=""   # candidate dirs, one per line, each line matched whole
add_dir() {
  local d=$1
  [ -n "$d" ] || return 0
  case "$d" in */.git) d=${d%/.git} ;; esac
  case "$DIRS" in *$'\n'"$d"$'\n'*) return 0 ;; esac
  DIRS="${DIRS}${d}"$'\n'
}
# add_dir_target <target>: resolve <target> against the start dir and every candidate found so far.
add_dir_target() {
  local t=$1 base bases=$DIRS
  while IFS= read -r base; do
    [ -n "$base" ] || continue
    add_dir "$(resolve_dir "$base" "$t")"
  done <<<"$bases"
}

START_DIR=$(pwd -P 2>/dev/null || printf '%s' "$PWD")
DIRS=$'\n'"${START_DIR}"$'\n'

# Candidate dirs come from a quote-unaware word scan of the whole command, so a dir change hidden in a string,
# a heredoc or $(…) still adds its target. The start dir is always judged, so a missed dir change can only
# drop a judgement for some other dir.
CRUDE=$(printf '%s' "$command" | tr ';&|()<>`"'"'"'\\\n\t' ' ')
CW=()
read -ra CW <<<"$CRUDE" || true
cn=${#CW[@]}
i=0
while [ "$i" -lt "$cn" ]; do
  w=${CW[$i]}
  nx=${CW[$((i + 1))]-}
  case "$w" in
    cd|pushd)
      j=$((i + 1))
      while [ "$j" -lt "$cn" ]; do
        case "${CW[$j]}" in -?*) j=$((j + 1)) ;; *) break ;; esac
      done
      add_dir_target "${CW[$j]-}" ;;
    -C|--git-dir|--work-tree) add_dir_target "$nx" ;;
    --git-dir=*) add_dir_target "${w#--git-dir=}" ;;
    --work-tree=*) add_dir_target "${w#--work-tree=}" ;;
    GIT_DIR=*) add_dir_target "${w#GIT_DIR=}" ;;
    GIT_WORK_TREE=*) add_dir_target "${w#GIT_WORK_TREE=}" ;;
  esac
  i=$((i + 1))
done

UNCERTAIN=0
PUSH_SPECS=()   # per exact push: "<remote>$US<refspec>$US<refspec>…" (remote "" = none given)

# parse_command <word>…: one simple command from lex_commands. Records exact pushes; sets UNCERTAIN when a
# word holding "push" is not accounted for.
parse_command() {
  local words=("$@") n=$# i=0 w j sub remote have_remote spec_line skip_next allow_msg
  # Prefix words that run the next word as the command.
  while [ "$i" -lt "$n" ]; do
    w=${words[$i]}
    case "$w" in
      '{'|'}'|'!'|if|then|else|elif|do|while|until|time|command|exec|nohup|sudo|env) i=$((i + 1)) ;;
      -*) [ "$i" -gt 0 ] || break; i=$((i + 1)) ;;   # options of env / sudo / time
      [A-Za-z_]*=*)
        case "${w%%=*}" in *[!A-Za-z0-9_]*) break ;; esac
        i=$((i + 1)) ;;   # an assignment value is data; running it later needs $, which lex_commands rejects
      *) break ;;
    esac
  done
  [ "$i" -lt "$n" ] || return 0
  w=${words[$i]}
  case "$w" in
    git|*/git) ;;
    *)
      # Not git: a "push" anywhere in it (bash -c '…', eval, a script, a heredoc fed to a shell) may run.
      for w in "${words[@]:$i}"; do case "$w" in *push*) UNCERTAIN=1; return 0 ;; esac; done
      return 0 ;;
  esac
  # git global options
  j=$((i + 1))
  while [ "$j" -lt "$n" ]; do
    w=${words[$j]}
    case "$w" in
      -C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix)
        case "${words[$((j + 1))]-}" in *push*) UNCERTAIN=1; return 0 ;; esac   # e.g. -c alias.x='!git push …'
        j=$((j + 2)) ;;
      -*push*) UNCERTAIN=1; return 0 ;;
      -*) j=$((j + 1)) ;;
      *) break ;;
    esac
  done
  [ "$j" -lt "$n" ] || return 0
  sub=${words[$j]}
  j=$((j + 1))
  if [ "$sub" = "push" ]; then
    remote=""; have_remote=0; spec_line=""; skip_next=0
    while [ "$j" -lt "$n" ]; do
      w=${words[$j]}
      j=$((j + 1))
      if [ "$skip_next" -eq 1 ]; then skip_next=0; continue; fi
      case "$w" in
        "$DATA_MARK"*) continue ;;
        --all|--mirror|--branches) UNCERTAIN=1; return 0 ;;
        --repo=*) remote=${w#--repo=}; have_remote=1; continue ;;
        --repo) remote=${words[$j]-}; have_remote=1; skip_next=1; continue ;;
        -o|--push-option|--receive-pack|--exec) skip_next=1; continue ;;
        -*) continue ;;
      esac
      if [ "$have_remote" -eq 0 ]; then remote=$w; have_remote=1; else spec_line="${spec_line}${US}${w}"; fi
    done
    PUSH_SPECS+=("${remote}${spec_line}")
    return 0
  fi
  case "$sub" in
    *push*) UNCERTAIN=1; return 0 ;;   # an alias or unknown subcommand named like push
    help) return 0 ;;
    stash) [ "${words[$j]-}" = "push" ] && j=$((j + 1)) ;;
  esac
  case "$sub" in commit|stash|tag|merge|notes) allow_msg=1 ;; *) allow_msg=0 ;; esac
  skip_next=0
  while [ "$j" -lt "$n" ]; do
    w=${words[$j]}
    j=$((j + 1))
    if [ "$skip_next" -eq 1 ]; then skip_next=0; continue; fi
    case "$w" in
      "$DATA_MARK"*) continue ;;   # stdin of a git command is data
    esac
    if [ "$allow_msg" -eq 1 ]; then
      case "$w" in
        -m|--message|-F|--file) skip_next=1; continue ;;
        --message=*|--file=*|-m?*) continue ;;
      esac
    fi
    case "$w" in *push*) UNCERTAIN=1; return 0 ;; esac
  done
  return 0
}

LEXED=$(lex_commands "$command")
if [ "$LEXED" = "UNCERTAIN" ]; then
  UNCERTAIN=1
else
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    cw=()
    IFS="$US" read -ra cw <<<"$line" || true
    [ ${#cw[@]} -gt 0 ] || continue
    parse_command "${cw[@]}"
    [ "$UNCERTAIN" -eq 0 ] || break
  done <<<"$LEXED"
fi

[ "$UNCERTAIN" -eq 1 ] || [ ${#PUSH_SPECS[@]} -gt 0 ] || exit 0

add_target() {
  local entry="$1${US}$2${US}$3" e
  for e in ${TARGETS[@]+"${TARGETS[@]}"}; do [ "$e" = "$entry" ] && return 0; done
  TARGETS+=("$entry")
}

# dst_may_be_main <dst> <current_branch>: 0 when <dst> names main/master or a ref this hook cannot read.
dst_may_be_main() {
  local d=$1 cur=$2
  case "$d" in HEAD|@) d=$cur ;; esac
  d=${d#refs/heads/}
  d=${d#heads/}
  case "$d" in
    main|master) return 0 ;;
    ''|*[!A-Za-z0-9._/-]*) return 0 ;;   # @{…}, {a,b}, globs, anything unusual
  esac
  return 1
}

# SCAN_TEXT: the text UNCERTAIN mode reads ref names and globs from — the command, plus any refspec handle_spec
# could not read (a nested-brace remote.origin.push value never appears in the command).
SCAN_TEXT=$command

# scan_tokens: the words of SCAN_TEXT as bash hands them to git. Quote and backslash characters are deleted first, so
# adjacent pieces ('upstream/'bad) rejoin into one word instead of being cut at the quote; what is left is split only
# where the shell splits (whitespace and the metacharacters ; & | ( ) < > and a backtick), never on ref-name punctuation:
# git allows #, =, %, !, +, @, , and non-ASCII bytes in a ref, so "fix/#12:main" stays one word.
scan_tokens() {
  printf '%s' "$SCAN_TEXT" | tr -d '\\"'"'" | tr ' \t;&|()<>`' '\n' | grep -v '^$' || true
}

# NAMED: every ref-like word SCAN_TEXT names, computed on first use. Each scan token is brace-expanded (the piece split
# on "{},:+" only when the braces cannot be read), cut at ":" into refspec halves, and a half holding "@{" (@{-1}, @{u},
# main@{1}) is kept whole for rev-parse; every half is also kept whole, then split on characters outside the plain
# ref-name set (so --opt=ref and the like still yield the ref).
NAMED=""
NAMED_SET=0
named_words() {
  if [ "$NAMED_SET" -eq 0 ]; then
    local tok exp part
    NAMED=$(
      while IFS= read -r tok; do
        case "$tok" in
          *'{'*|*'}'*) exp=$(expand_braces "$tok") || exp=$(printf '%s' "$tok" | tr '{},' '\n') ;;
          *) exp=$tok ;;
        esac
        while IFS= read -r part; do
          part=${part#+}
          printf '%s\n' "$part"
          printf '%s\n' "$part" | tr -c 'A-Za-z0-9._/-' '\n'
        done < <(printf '%s\n' "$exp" | tr ':' '\n')
      done < <(scan_tokens) | sed 's#^refs/heads/##' | grep -v '^$' | sort -u || true)
    NAMED_SET=1
  fi
}

# glob_variants <src>: the full ref patterns a refspec source could mean (git DWIMs a short name under refs/{heads,tags,remotes}).
glob_variants() {
  local src=$1
  case "$src" in
    refs/*) printf '%s\n' "$src" ;;
    *) printf '%s\n' "$src" "refs/heads/$src" "refs/tags/$src" "refs/remotes/$src" ;;
  esac
}

# glob_refs <dir> <pattern>: "<refname> <sha>" for every ref a push refspec glob matches. for-each-ref patterns are
# path-anchored (its "*" stops at "/"), a refspec's "*" crosses "/": list from the literal directory the pattern starts
# with, then filter with case, whose "*" crosses "/". Returns 1 when the refs cannot be listed.
glob_refs() {
  local dir=$1 p=$2 prefix base="" all ref sha
  prefix=${p%%[*?[]*}
  case "$prefix" in */*) base=${prefix%/*} ;; esac
  if [ -n "$base" ]; then
    all=$(git -C "$dir" for-each-ref --format='%(refname) %(objectname)' "$base" 2>/dev/null) || return 1
  else
    all=$(git -C "$dir" for-each-ref --format='%(refname) %(objectname)' 2>/dev/null) || return 1
  fi
  while read -r ref sha; do
    [ -n "$ref" ] || continue
    # shellcheck disable=SC2254  # $p is meant to be a pattern
    case "$ref" in $p) printf '%s %s\n' "$ref" "$sha" ;; esac
  done <<<"$all"
  return 0
}

# glob_commits <dir>: the commits of every ref a glob in SCAN_TEXT could push. A glob piece counts when it holds a "/" or
# sits in a refspec (token with ":"), so `ls *` is not read as a refspec. Destination pieces of brace words are read too (wide).
glob_commits() {
  local dir=$1 tok piece pieces p ref sha
  while IFS= read -r tok; do
    case "$tok" in *'*'*|*'?'*|*'['*) ;; *) continue ;; esac
    case "$tok" in
      *'{'*|*'}'*)
        # the word bash hands to git: expand the braces, then each result's source half; unreadable braces → every piece
        if pieces=$(expand_braces "$tok"); then
          pieces=$(printf '%s\n' "$pieces" | sed 's/^+//; s/:.*//')
        else
          pieces=$(printf '%s' "$tok" | tr '{},:+' '\n')
        fi ;;
      *) piece=${tok#+}; pieces=${piece%%:*} ;;
    esac
    while IFS= read -r piece; do
      case "$piece" in *'*'*|*'?'*|*'['*) ;; *) continue ;; esac
      case "$piece" in */*) ;; *) case "$tok" in *:*) ;; *) continue ;; esac ;; esac
      while IFS= read -r p; do
        [ -n "$p" ] || continue
        while read -r ref sha; do
          [ -n "$sha" ] && printf '%s\n' "$sha"
        done < <(glob_refs "$dir" "$p" || true)
      done < <(glob_variants "$piece")
    done <<<"$pieces"
  done < <(scan_tokens)
  return 0
}

# add_uncertain_targets <dir>: judge as a push to main/master everything the command could be pushing from <dir>:
# HEAD, local main/master, every local branch the command names, every other commit the command names —
# remote-tracking refs, tags, SHAs (a word that resolves to a commit; pure-hex words under 7 chars are prose) —
# and every ref a glob it holds matches.
add_uncertain_targets() {
  local dir=$1 branches tips named_hits named_commits b tip
  named_words
  branches=$(git -C "$dir" for-each-ref --format='%(refname:short)' refs/heads 2>/dev/null || true)
  tips="HEAD"
  if [ -n "$branches" ]; then
    named_hits=$( { printf 'main\nmaster\n'; printf '%s\n' "$NAMED"; } | grep -xF -f <(printf '%s\n' "$branches") | sort -u || true)
    while IFS= read -r b; do
      [ -n "$b" ] && tips="$tips"$'\n'"refs/heads/$b"
    done <<<"$named_hits"
  fi
  named_commits=$(printf '%s\n' "$NAMED" \
    | awk 'length($0) > 0 && !($0 ~ /^[0-9a-f]+$/ && length($0) < 7) { print $0 "^{commit}" }' \
    | git -C "$dir" cat-file --batch-check='%(objectname) %(objecttype)' 2>/dev/null \
    | awk '$2 == "commit" { print $1 }' | sort -u || true)
  while IFS= read -r b; do
    [ -n "$b" ] && tips="$tips"$'\n'"$b"
  done <<<"$named_commits"
  named_commits=$(glob_commits "$dir" | sort -u || true)
  while IFS= read -r b; do
    [ -n "$b" ] && tips="$tips"$'\n'"$b"
  done <<<"$named_commits"
  while IFS= read -r tip; do
    [ -n "$tip" ] || continue
    add_target "$dir" main "$tip"
    add_target "$dir" master "$tip"
  done <<<"$tips"
  return 0
}

# expand_braces <word>: the bash brace expansion of <word>, one result per line (nested groups included). Returns 1 when it
# cannot be read (ranges, an unbalanced brace, more than 64 results): the caller then judges the wide set. Call it inside
# $(...) so BRACE_N starts at 0 for each word.
BRACE_N=0
expand_braces() {
  local w=$1 n i j c d depth=0 start=-1 end=-1 body pre post item cur out
  local -a items=()
  case "$w" in *'{'*|*'}'*) ;; *) printf '%s\n' "$w"; return 0 ;; esac
  n=${#w}
  for ((i = 0; i < n; i++)); do
    c=${w:i:1}
    if [ "$c" = "{" ]; then
      [ "$depth" -gt 0 ] || start=$i
      depth=$((depth + 1))
    elif [ "$c" = "}" ]; then
      [ "$depth" -gt 0 ] || return 1
      depth=$((depth - 1))
      if [ "$depth" -eq 0 ]; then end=$i; break; fi
    fi
  done
  [ "$start" -ge 0 ] && [ "$end" -ge 0 ] || return 1
  body=${w:$((start + 1)):$((end - start - 1))}
  pre=${w:0:start}
  post=${w:$((end + 1))}
  case "$body" in *'..'*) return 1 ;; esac
  # split the body on its top-level commas
  cur=""; d=0
  for ((j = 0; j < ${#body}; j++)); do
    c=${body:j:1}
    case "$c" in '{') d=$((d + 1)) ;; '}') d=$((d - 1)) ;; esac
    if [ "$c" = "," ] && [ "$d" -eq 0 ]; then items+=("$cur"); cur=""; else cur+=$c; fi
  done
  items+=("$cur")
  if [ ${#items[@]} -eq 1 ]; then
    # {x} without a comma stays literal (so does @{-1}); a group nested inside it is not read
    case "$body" in *'{'*) return 1 ;; esac
    out=$(expand_braces "$post") || return 1
    while IFS= read -r item; do printf '%s\n' "${pre}{${body}}${item}"; done <<<"$out"
    return 0
  fi
  for item in "${items[@]}"; do
    BRACE_N=$((BRACE_N + 1))
    [ "$BRACE_N" -le 64 ] || return 1
    expand_braces "${pre}${item}${post}" || return 1
  done
  return 0
}

# add_glob_targets <dir> <cur> <src> <dst>: a glob source (refs/heads/*:refs/heads/*) pushes every ref it matches;
# judge each matched ref whose destination may be main/master. Cannot list refs → judge the wide set.
add_glob_targets() {
  local dir=$1 cur=$2 src=$3 dst=$4 p variants refs ref sha d prefix suffix cap b
  variants=$(glob_variants "$src")
  while IFS= read -r p; do
    if ! refs=$(glob_refs "$dir" "$p"); then
      add_uncertain_targets "$dir"
      return 0
    fi
    while read -r ref sha; do
      [ -n "$ref" ] || continue
      d=$dst
      case "$dst" in
        *'*'*)
          case "$p" in
            *'*'*'*'*|*'?'*|*'['*) ;;   # capture not computable: d keeps the "*" and counts as main
            *)
              prefix=${p%%'*'*}; suffix=${p#*'*'}
              cap=${ref#"$prefix"}; cap=${cap%"$suffix"}
              d="${dst%%'*'*}${cap}${dst#*'*'}" ;;
          esac ;;
      esac
      dst_may_be_main "$d" "$cur" || continue
      for b in main master; do add_target "$dir" "$b" "$sha"; done
    done <<<"$refs"
  done <<<"$variants"
  return 0
}

# handle_spec <dir> <cur> <refspec>: judge one refspec as written on the command line or in remote.origin.push.
handle_spec() {
  local dir=$1 cur=$2 raw=$3 expanded spec src dst tip src_sha b
  if ! expanded=$(expand_braces "$raw"); then
    SCAN_TEXT="$SCAN_TEXT $raw"; NAMED_SET=0
    add_uncertain_targets "$dir"
    return 0
  fi
  while IFS= read -r spec; do
    [ -n "$spec" ] || continue
    spec=${spec#+}
    case "$spec" in
      :)   # bare ':' (or '+:') is "push matching branches", main included — not a deletion
        for b in main master; do add_target "$dir" "$b" "refs/heads/$b"; done
        continue ;;
      :*) continue ;;   # deletion
    esac
    case "$spec" in
      *:*) src=${spec%%:*}; dst=${spec#*:} ;;
      *) src=$spec; dst=$spec ;;
    esac
    [ -n "$dst" ] || dst=$src
    case "$src" in
      *'*'*|*'?'*|*'['*) add_glob_targets "$dir" "$cur" "$src" "$dst"; continue ;;
    esac
    dst_may_be_main "$dst" "$cur" || continue
    tip="HEAD"
    case "$src" in
      HEAD|@) ;;
      *)
        if src_sha=$(git -C "$dir" rev-parse --verify --quiet "${src}^{commit}" 2>/dev/null) && [ -n "$src_sha" ]; then
          tip=$src_sha
        fi ;;
    esac
    for b in main master; do add_target "$dir" "$b" "$tip"; done
  done <<<"$expanded"
  return 0
}

if [ "$UNCERTAIN" -eq 1 ]; then
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    add_uncertain_targets "$dir"
  done <<<"$DIRS"
else
  # Exact: every parsed push × every candidate dir → protected updates.
  for push in "${PUSH_SPECS[@]}"; do
    parts=()
    IFS="$US" read -ra parts <<<"$push" || true
    remote=${parts[0]-}
    # A named remote other than origin is not judged against origin/main; a URL or path might be origin's.
    case "$remote" in
      ''|origin|*/*|*:*) ;;
      *) continue ;;
    esac
    while IFS= read -r dir; do
      [ -n "$dir" ] || continue
      current_branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")
      if [ ${#parts[@]} -gt 1 ]; then
        for spec in "${parts[@]:1}"; do
          handle_spec "$dir" "$current_branch" "$spec"
        done
      else
        # Bare push: remote.origin.push refspecs win over push.default; else it follows push.default / branch config.
        r=$remote
        [ -n "$r" ] || r=$(git -C "$dir" config --get "branch.${current_branch}.remote" 2>/dev/null || echo "")
        [ -n "$r" ] || r=origin
        case "$r" in origin|*/*|*:*) ;; *) continue ;; esac
        push_cfg=$(git -C "$dir" config --get-all "remote.origin.push" 2>/dev/null || echo "")
        if [ -n "$push_cfg" ]; then
          while IFS= read -r cfg_spec; do
            [ -n "$cfg_spec" ] || continue
            handle_spec "$dir" "$current_branch" "$cfg_spec"
          done <<<"$push_cfg"
        else
          merge=$(git -C "$dir" config --get "branch.${current_branch}.merge" 2>/dev/null || echo "")
          push_default=$(git -C "$dir" config --get "push.default" 2>/dev/null || echo "")
          case "$current_branch|$merge" in
            main\|*|master\|*|*\|refs/heads/main|*\|refs/heads/master)
              for b in main master; do add_target "$dir" "$b" "HEAD"; done ;;
          esac
          if [ "$push_default" = "matching" ]; then
            for b in main master; do add_target "$dir" "$b" "refs/heads/$b"; done
          fi
        fi
      fi
    done <<<"$DIRS"
  done
fi

[ ${#TARGETS[@]} -gt 0 ] || exit 0  # No push targets origin main/master


# judge_push <target_branch> <push_tip>: runs inside the push's own directory (see the loop below).
judge_push() {
  local target_branch=$1 push_tip=$2
remote_ref="origin/${target_branch}"
if ! git rev-parse "${remote_ref}" >/dev/null 2>&1; then
  return 0  # No remote ref to compare — first push or missing remote
fi

# Find new commits being pushed.
#
# Default range is `origin/main..HEAD`, but that makes the gate unusable once a
# repo's remote falls far behind: every unpushed commit is re-judged on every
# push attempt, so a handful of pre-existing provenance gaps block the branch
# permanently — including commits authored before this gate existed, and commits
# from other sessions that this session must not rewrite. The gate is meant to
# stop *new* work from bypassing /commit, not to hold a branch hostage to its
# own history.
#
# `refs/clade/provenance-baseline` lets a human draw that line explicitly:
# commits at or before it are treated as accepted history, everything after is
# judged normally. Setting it is a deliberate, auditable act (a ref, visible in
# `git for-each-ref`), never something a hook or an agent does on its own.
#
# The ref is ignored unless it is an ancestor of the pushed tip (HEAD, or <src> of
# `<src>:main`) — a stale baseline left
# behind by a rebase must not silently widen what passes.
baseline_ref="refs/clade/provenance-baseline"
push_tip_label="HEAD"
[ "$push_tip" = "HEAD" ] || push_tip_label="${push_tip:0:8}"
range_start="$remote_ref"
baseline_note=""
if baseline_sha=$(git rev-parse --verify --quiet "${baseline_ref}" 2>/dev/null) \
   && [ -n "$baseline_sha" ] \
   && git merge-base --is-ancestor "$baseline_sha" "$push_tip" 2>/dev/null; then
  # Only narrow the range. If the baseline is behind the remote, the remote is
  # already the tighter bound and the baseline has nothing left to forgive.
  if git merge-base --is-ancestor "$remote_ref" "$baseline_sha" 2>/dev/null; then
    range_start="$baseline_sha"
    baseline_note="(judging ${baseline_sha:0:8}..${push_tip_label} — provenance baseline in effect)"
  fi
fi

new_commits=$(git rev-list "${range_start}..${push_tip}" 2>/dev/null || echo "")
if [ -z "$new_commits" ]; then
  return 0  # Nothing new
fi

blocked_commits=""
for sha in $new_commits; do
  # Check for Via: /commit trailer in commit body
  if git log -1 --format='%b' "$sha" 2>/dev/null | grep -qE '^Via: /commit$'; then
    continue
  fi

  # Count files changed by this commit
  file_count=$(git diff-tree --no-commit-id --name-only -r -z "$sha" 2>/dev/null | tr -cd '\0' | wc -c | tr -d ' ')

  # Small commits (≤5 files) → ad-hoc, pass without provenance
  if [ "$file_count" -le 5 ]; then
    continue
  fi

  # Check if any code files are touched (not just docs/config).
  #
  # clade-managed LOCKED projections are excluded: consumers cannot author them
  # (chmod 444, checksum-gated) and their content is reviewed in clade before
  # propagate. Counting them makes every `pnpm hub:upgrade` commit unblockable
  # in every consumer, since projection bumps always carry .ts / .sh files.
  #
  # `|| true` (not `|| echo 0`): `grep -c` prints "0" *and* exits 1 on no match,
  # so `|| echo "0"` yields "0\n0" → `[ -eq ]` errors out → the doc-only pass
  # below never fires.
  # `scripts/` is a *mixed* directory: it holds both consumer-authored scripts (which MUST
  # be reviewed here) and clade-projected ones (which MUST NOT be edited here at all).
  # A static exclusion cannot tell them apart and drifts every time clade adds a script —
  # that drift is what made `pnpm hub:upgrade` commits block pushes again: the list covered
  # one projected `scripts/` subdirectory but not `scripts/wt-helper.ts` and ~20 siblings.
  #
  # Ask clade what it projects instead of maintaining a copy of the answer. The plugin lives
  # at <clade>/capabilities/core, so vendor/scripts is two levels up. Unset/missing → the
  # filter degrades to the static prefixes below, which is the pre-existing behaviour.
  # Native delivery (`.claude/hooks/clade/hub-core/`) has no CLAUDE_PLUGIN_ROOT, so the clade
  # checkout is the second candidate — without it the filter would silently fall back to the
  # static prefixes the moment a consumer leaves the plugin install.
  clade_scripts=""
  for clade_vendor in \
    "${CLAUDE_PLUGIN_ROOT:+${CLAUDE_PLUGIN_ROOT}/../../vendor/scripts}" \
    "${CLADE_HOME:-$HOME/offline/clade}/vendor/scripts"; do
    [ -n "$clade_vendor" ] && [ -d "$clade_vendor" ] || continue
    clade_scripts=$(cd "$clade_vendor" && ls -1 2>/dev/null || true)
    break
  done

  # `-z | tr '\0' '\n'`：路徑不被 `core.quotePath` 跳脫（中文路徑否則帶引號、`^(\.claude|…)/` 前綴比對與
  # `git show "$sha:$path"` 都落空），每行一個已解碼路徑。
  has_code=$(git diff-tree --no-commit-id --name-only -r -z "$sha" 2>/dev/null \
    | tr '\0' '\n' \
    | grep -vE '^(\.claude|\.agents|\.codex|\.clade|vendor)/' \
    | while IFS= read -r path; do
        # Drop `scripts/<name>` when clade projects a `vendor/scripts/<name>` of the same name.
        # Only the first path segment under scripts/ is compared, so `scripts/lib/foo.ts` is
        # matched by clade's `vendor/scripts/lib` directory entry.
        case "$path" in
          scripts/*)
            seg=${path#scripts/}
            seg=${seg%%/*}
            if [ -n "$clade_scripts" ] && printf '%s\n' "$clade_scripts" | grep -qxF "$seg"; then
              continue
            fi
            ;;
        esac

        # LOCKED projections declare themselves in their own header. Asking the file
        # beats maintaining a list of where projections live: the static prefixes above
        # already drifted once (they covered one projected `scripts/` subdirectory but not
        # the ~20 `scripts/` siblings), and every new projection location repeats that failure —
        # `.github/actions/<name>` (from vendor/actions/) and a root `commitlint.config.ts`
        # (from vendor/commitlint/) are the two that got through on 2026-08-22.
        # Read the blob at $sha, not the worktree: the point is what this commit contains.
        # A deleted path has no blob at $sha, so ask the blob it deleted ($sha^): when clade
        # retires a projection, the upgrade commit removes it and clade no longer ships a
        # same-named vendor/scripts entry, leaving the pre-deletion header as the only owner
        # record (dispatch 9e4859f3).
        blob_rev="$sha"
        git cat-file -e "$sha:$path" 2>/dev/null || blob_rev="$sha^"
        if git show "$blob_rev:$path" 2>/dev/null | head -5 | grep -qF 'LOCKED — managed by clade'; then
          continue
        fi

        printf '%s\n' "$path"
      done \
    | grep -cE '\.(tsx?|vue|mjs|js|sh|mts)$' || true)
  if [ "${has_code:-0}" -eq 0 ]; then
    continue  # Doc/config/projection only → pass
  fi

  # Substantive commit without provenance → block candidate
  subject=$(git log -1 --format='%s' "$sha" 2>/dev/null || echo "(unknown)")
  blocked_commits="${blocked_commits}  ${sha:0:8} (${file_count} files) — ${subject}\n"
done

if [ -n "$blocked_commits" ]; then
  cat >&2 <<EOF
⛔ Push blocked: substantive commits without /commit provenance

The following commits change >5 files (including code) but lack the
\`Via: /commit\` trailer, meaning they bypassed /commit's 0-A cross-model
review gate:

$(printf '%b' "$blocked_commits")
${baseline_note}
Fix: run \`/commit\` (or hand the work to \`wt\` to open a clean worktree and run /commit inside it).
The \`Via: /commit\` trailer is added automatically by /commit Step 4/5.

Ad-hoc commits (≤5 files or doc-only) do not need /commit provenance.
See rules/core/commit.md § 隔離 worktree ≠ 繞過 /commit.

If the commits above are pre-existing history nobody is going to rewrite
(authored before this gate, or owned by another session), a line can be drawn
under them — but only on a human's explicit say-so, never on an agent's own
judgement that the gate is inconvenient:

  git update-ref refs/clade/provenance-baseline <sha>

Commits at or before <sha> are then treated as accepted history; everything
after it is still judged. Pick the newest commit you are accepting, never
HEAD itself — that would forgive the very commit you are pushing.
EOF
  return 2
fi
  return 0
}

# Judge EVERY protected update, each in the directory its push runs in; any block blocks the command.
# Each judgement is its own subshell (cd stays local). Only exit 2 blocks — anything else stays fail-open.
final_rc=0
seen=""
for entry in "${TARGETS[@]}"; do
  # Whole-line match: a substring match skips a different repo whose path is a suffix of an earlier one's.
  case "$seen" in *$'\n'"$entry"$'\n'*) continue ;; esac
  seen="${seen}"$'\n'"${entry}"$'\n'
  IFS="$US" read -r t_dir t_branch t_tip <<<"$entry"
  set +e
  ( set -e; cd "$t_dir" 2>/dev/null || exit 0; judge_push "$t_branch" "$t_tip" )
  rc=$?
  set -e
  if [ "$rc" -eq 2 ]; then final_rc=2; fi
done
exit "$final_rc"