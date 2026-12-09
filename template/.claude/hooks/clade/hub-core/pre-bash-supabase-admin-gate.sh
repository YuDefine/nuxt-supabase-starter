#!/usr/bin/env bash
# PreToolUse:Bash hook — agent 以 supabase_admin 連線／SET ROLE／執行 SQL 之前，先要有 Charles 答應的用途授權（block，exit 2）
#
# 約束：rules/core/prod-access.md § supabase_admin：先問再用。supabase_admin 是 Supabase 自架 DB 最高權限的
# superuser，agent 用它改的任何東西（ALTER ROLE、GRANT、擁有者變更）都繞過 prod-sql 的白名單與 plan/apply。
#
# 型別：安全型 gate。threat model：防漂移（絆索不是牆），誠實但健忘的 agent 順手寫出來的形狀；
# 不承諾完整語意——腳本檔內、變數展開後、`node -e` 裡的 supabase_admin 看不到。
#
# 判定：一條指令切成片段（`&&` `||` `;` `|` 換行），片段的命令位置（略過 env 賦值、sudo／env／timeout／rtk 之類
# 的包裝）是 DB／遠端／shell 用戶端（psql、pg_dump、pg_restore、pg_dumpall、pgbench、docker、ssh、bash、sh、zsh、
# supabase）時：
#   1. 該片段帶 -U supabase_admin、--username=supabase_admin、user=supabase_admin、PGUSER=supabase_admin、
#      supabase_admin@host、supabase_admin:密碼@host 任一 → 擋
#   2. 同一條指令另有 SET [SESSION|LOCAL] ROLE／SET SESSION AUTHORIZATION supabase_admin（常在 heredoc 或 -c 的
#      另一行）→ 擋
# 放行：命令位置不是上列用戶端的片段（git commit／gh pr 的訊息、grep、echo 裡提到 supabase_admin 不擋）、
# 餵給非用戶端指令（cat、python3 等）的 heredoc 內文、`node scripts/prod-sql.ts …`（bootstrap 走設定檔裡的
# admin_psql，授權來源另有規定）、隔離的雲端 VM（CLAUDE_CODE_REMOTE=true 或 CLADE_EPHEMERAL_DB=1，
# 沿用 supabase-local-gate 的例外）。
#
# 授權怎麼帶：Charles 在 flow 決策卡答應「一個用途」後，登記成一張用途 grant（綁用途、範圍、對象、repo，
# 始終有效到用途結案或 Charles 撤銷）：
#   node <本目錄>/prod-db-grant.ts register --id <id> --purpose '<白話一句>' --scope '<範圍>' --target <主機或DB> \
#     --until '<結案條件>' --source '<出處>'
# 之後同一用途的每條指令都前綴 CLADE_SUPABASE_ADMIN_GRANT=<id> 直接跑，不再問 Charles。前綴只放行它所在的那一個片段
# （`GRANT=… true; psql -U supabase_admin` 的 psql 照擋）；帶前綴的片段命中時交 prod-db-grant.ts use 核對：
# 沒登記、已結案、已撤銷、過了明列到期日、別的 repo、帶前綴那一段指令不含授權對象全名（purpose 外）、使用紀錄寫不進去都擋；放行時把遮過密碼的指令記進 grant 的使用紀錄。
# 不驗 id 是否真的是 Charles 答應的那張卡；偽造 id 是違規，不是這個 gate 的邊界。
#
# 繞行場景：
#   | 繞法 | 預期攔截點 |
#   | `ssh host 'docker exec db psql -U supabase_admin'` | 擋：ssh 片段含 -U supabase_admin |
#   | `bash -c "psql -U supabase_admin"` | 擋：bash 片段 |
#   | `psql postgresql://supabase_admin:pw@host/db` | 擋：supabase_admin:…@ |
#   | `psql <<EOF` 內 `SET ROLE supabase_admin;` | 擋：判定 2 |
#   | `GRANT=… true; psql -U supabase_admin` | 擋：前綴只放行自己的片段 |
#   | 同一個前綴跑同用途的第二條指令 | 放行：用途 grant 始終有效，不再問 |
#   | 同一個前綴拿去做 purpose 外的事（指令不含授權對象） | 擋：use 核對對象 |
#   | 結案或撤銷後再跑 | 擋：grant 已結案／已撤銷 |
#   | 一條指令帶兩個不同 id | 擋：一條指令只收一張授權 |
#   | 帶前綴指令含 `; & | $() 反引號 <() # 註解`或多行（引號與 heredoc 內文除外）| 擋：use 的引號感知檢查只收單一簡單指令，複合指令拆開各自帶前綴，才不會拿別條的對象湊 |
#   | 對象只出現在引號字串或變數展開後（`psql -h $H`）| 絆索不是牆：字面含對象全名就放行，不防刻意湊法 |
#   | `export PGUSER=supabase_admin; psql` | 放行（已知漏洞）：字串在 `export` 片段、`psql` 片段看不到；絆索不是牆 |
#
# 缺依賴 fail-open；命中才 fail-closed（帶前綴命中卻沒有 node 核對時也擋）。

set -uo pipefail

[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] && exit 0
[ "${CLADE_EPHEMERAL_DB:-}" = "1" ] && exit 0
command -v jq >/dev/null 2>&1 || exit 0
command -v perl >/dev/null 2>&1 || exit 0

input=$(cat) || exit 0
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""' 2>/dev/null) || exit 0
hook_cwd=$(printf '%s' "$input" | jq -r '.cwd // ""' 2>/dev/null) || hook_cwd=""
[ -n "$hook_cwd" ] && [ -d "$hook_cwd" ] || hook_cwd=$PWD
GRANT_TOOL="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prod-db-grant.ts"
[ -n "$cmd" ] || exit 0
case "$cmd" in
  *supabase_admin*) ;;
  *) exit 0 ;;
esac

spans=$(printf '%s' "$cmd" | GRANT_TOOL="$GRANT_TOOL" LC_ALL=C LANG=C LANGUAGE=C perl -e '
  use strict; use warnings;
  local $/; my $cmd = <STDIN>;
  my $GRANT = qr/^\s*CLADE_SUPABASE_ADMIN_GRANT=([0-9A-Za-z_-]{6,})\s/;
  my $CLIENT = qr/(?:psql|pg_dump|pg_dumpall|pg_restore|pgbench|docker|ssh|bash|sh|zsh|supabase)/;
  my $USE = qr/(?:(?:-U\s*|--username[=\s]\s*|\buser=|\bPGUSER=)["\x27]?supabase_admin\b|\bsupabase_admin(?::[^@\s]*)?@)/i;
  my $SETROLE = qr/\bSET\s+(?:SESSION\s+|LOCAL\s+)?(?:ROLE\s*(?:=|TO)?\s*|SESSION\s+AUTHORIZATION\s+)["\x27]?supabase_admin\b/i;

  sub is_client {
    my ($seg) = @_;
    my $s = $seg;
    $s =~ s/^[\s(`{!]+//;
    while ($s =~ s/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+//
        || $s =~ s/^sudo\s+(?:-[ugCDhpr]\s+\S+\s+|-\S+\s+)*//
        || $s =~ s/^(?:env|timeout\s+\S+|rtk(?:\s+proxy)?|nice|time|command|exec)\s+(?:-\S+\s+)*//) {}
    $s =~ s/^\S*\///;
    return $s =~ /^$CLIENT(?:\s|$)/ ? 1 : 0;
  }

  # 先剝掉餵給非用戶端指令的 heredoc 內文（cat <<EOF、python3 - <<EOF 寫檔不算用 supabase_admin）。
  # 只有「<< 那一整行沒有任何用戶端片段」且「結尾標記真的出現」才剝；<<< 不算 heredoc。
  my @lines = split /\n/, $cmd, -1;
  my @kept;
  for (my $i = 0; $i < @lines; $i++) {
    my $line = $lines[$i];
    push @kept, $line;
    next unless $line =~ /(?<!<)<<-?\s*(["\x27]?)([A-Za-z_][A-Za-z0-9_]*)\1/;
    my $tag = $2;
    next if grep { is_client($_) } split /&&|\|\||;|\|/, $line;
    my $end;
    for (my $j = $i + 1; $j < @lines; $j++) {
      my $t = $lines[$j]; $t =~ s/^\s+//; $t =~ s/\s+$//;
      if ($t eq $tag) { $end = $j; last }
    }
    next unless defined $end;
    $i = $end;
  }
  my $body = join "\n", @kept;

  # 帶前綴的片段另記：它們命中時不直接放行，交 prod-db-grant.ts use 核對那張用途 grant 並記一筆使用紀錄（記不進去就擋）。
  my ($client_seen, $use_hit, $granted_client, $granted_use) = (0, 0, 0, 0);
  my %spans;
  for my $seg (split /&&|\|\||;|\||\n/, $body) {
    if ($seg =~ $GRANT) {
      my $span = $1;
      (my $rest = $seg) =~ s/$GRANT//;
      next unless is_client($rest);
      $spans{$span} = 1;
      $granted_client = 1;
      $granted_use = 1 if $seg =~ $USE;
      next;
    }
    next unless is_client($seg);
    $client_seen = 1;
    $use_hit = 1 if $seg =~ $USE;
  }
  my $setrole = $body =~ $SETROLE ? 1 : 0;
  if ($use_hit || ($client_seen && $setrole)) {
    print STDERR "\n⛔ [clade] 以 supabase_admin 連線／SET ROLE／執行 SQL 之前，要先有 Charles 答應的用途授權\n";
    print STDERR "   做法：先 node $ENV{GRANT_TOOL} list --cwd .，同用途已有有效授權就前綴 CLADE_SUPABASE_ADMIN_GRANT=<id> 直接跑，不要再問 Charles；\n";
    print STDERR "         沒有才 flow ask（或 --complete blocked --decision-for charles）寫明用途、主機、寫入類別與範圍；\n";
    print STDERR "         Charles 答應後登記用途授權（同一用途始終有效，到結案或撤銷）：\n";
    print STDERR "         node $ENV{GRANT_TOOL} register --id <id> --purpose \x27<白話一句>\x27 --scope \x27<範圍>\x27 --target <主機或DB> --until \x27<結案條件>\x27 --source \x27<出處>\x27\n";
    print STDERR "         用途完成跑 close；purpose 外的事要另開題\n";
    print STDERR "   不要換其他高權限帳號重試；被擋就停下回報。規約：rules/core/prod-access.md § supabase_admin\n";
    exit 2;
  }
  if ($granted_use || ($granted_client && $setrole)) {
    print join(" ", sort keys %spans);
    exit 3;
  }
  exit 0;
')
rc=$?
[ "$rc" -eq 3 ] || exit "$rc"

deny() {
  printf '\n⛔ [clade] supabase_admin 授權核對沒過：%s\n' "$1" >&2
  printf '   不要改指令湊、不要換其他高權限帳號重試；被擋就停下回報。規約：rules/core/prod-access.md § supabase_admin\n' >&2
  exit 2
}
case "$spans" in
  *" "*) deny "一條指令只能帶一張授權（看到：$spans）" ;;
esac
command -v node >/dev/null 2>&1 || deny "找不到 node，無法核對 grant"
[ -f "$GRANT_TOOL" ] || deny "找不到 $GRANT_TOOL"
# 只認 use 的肯定回覆（GRANT_OK <span>）；exit 0 但沒回覆（主程式沒跑到）一樣擋。
reply=$(printf '%s' "$cmd" | node "$GRANT_TOOL" use --id "$spans" --cwd "$hook_cwd" 2>&1) || deny "$reply"
[ "$reply" = "GRANT_OK $spans" ] || deny "prod-db-grant.ts 沒有回覆核對結果${reply:+：$reply}"
exit 0
