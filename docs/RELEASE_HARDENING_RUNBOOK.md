# 릴리스 잠금 강화: GitHub 설정 절차

작성일 2026-12-22. 상태: **명령 초안. 아직 하나도 실행하지 않았다.** 저장소 소유자가 직접 실행한다.
배경: `docs/superpowers/specs/2026-11-26-update-signing-hardening-design.md` 의 1번 방법.

## 순서

| 순서 | 할 일 | 먼저 끝나 있어야 하는 것 |
|---|---|---|
| 1 | (a) `release` 환경을 만들고 main 으로 제한 | 없음 |
| 2 | 릴리스 1회 성공 | `fork-release.yml` 의 `environment: release` 가 main 에 머지됨 |
| 3 | (b) 서명 비밀값을 환경으로 옮기고 저장소 쪽 사본 삭제 | **2번이 성공함** |
| 언제든 | (c) main 브랜치 보호 | 없음 |

**(b) 를 2번보다 먼저 하면 안 된다.** 환경 비밀값은 `environment: release` 가 적힌 작업만 읽을 수 있다.
예전 실행을 다시 돌리면(re-run) 그 실행 당시 커밋의 워크플로가 쓰이는데, 거기에는 `environment:` 가 없다.
그래서 저장소 쪽 사본을 지운 뒤에는 예전 실행의 재실행이 "Require the fork updater signing key" 단계에서
실패한다. 이때는 재실행하지 말고 main 에서 새로 실행한다.

GitHub 은 저장된 비밀값을 다시 보여 주지 않는다. 옮기기는 "맥에 있는 원본을 다시 넣기"이므로, 원본과
백업이 있는지부터 확인한다.

아래 명령은 같은 터미널에서 이어서 실행한다.

```sh
R=bluelang1/bbarit-terminal-opensource
```

## (a) `release` 환경을 main 으로 제한

```sh
gh api -X PUT "repos/$R/environments/release" --input - <<'JSON'
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
gh api -X POST "repos/$R/environments/release/deployment-branch-policies" -f name=main -f type=branch
```

환경이 이미 있어도(릴리스를 먼저 돌리면 GitHub 이 제한 없는 환경을 자동으로 만든다) 같은 명령을 쓴다.

확인. 첫 줄은 `{"custom_branch_policies":true,"protected_branches":false}`, 둘째 줄은 `branch main` 하나만
나와야 한다.

```sh
gh api "repos/$R/environments/release" -q .deployment_branch_policy
gh api "repos/$R/environments/release/deployment-branch-policies" -q '.branch_policies[] | .type + " " + .name'
```

되돌리기: 브랜치 제한만 푼다. 환경은 지우지 않는다((b) 이후에는 비밀값도 함께 지워진다).

```sh
gh api -X PUT "repos/$R/environments/release" --input - <<'JSON'
{ "deployment_branch_policy": null }
JSON
```

## (b) 서명 비밀값을 환경으로 옮기기

### b-0. 전제 확인

릴리스 실행이 `release` 환경으로 성공했는지 본다. 첫 명령에서 그 실행이 `success` 이고, 둘째 명령에 같은
커밋이 나와야 한다.

```sh
gh run list -R "$R" --workflow fork-release.yml --limit 3 --json databaseId,headSha,conclusion,createdAt
gh api "repos/$R/deployments?environment=release&per_page=3" -q '.[] | .sha + " " + .created_at'
```

맥에 있는 원본이 맞는지 저장소 폴더에서(`npm ci` 를 한 상태) 확인한다. 비밀번호는 화면에 나오지 않는다.

```sh
printf 'Updater key password: '; IFS= read -rs KEY_PW; echo
PROBE="$(mktemp)"; echo probe > "$PROBE"
TAURI_SIGNING_PRIVATE_KEY_PASSWORD="$KEY_PW" npx tauri signer sign -f ~/.tauri/bbarit-fork.key "$PROBE" > /dev/null && echo "updater key OK"
# 비밀번호가 맞는 것만으로는 부족하다: 이 파일이 앱에 들어 있는 공개키의 짝인지 키 번호로 확인한다.
keyid() { base64 -d | sed -n 2p | base64 -d | xxd -p -s 2 -l 8; }
[ "$(keyid < "$PROBE.sig")" = "$(node -p "require('./src-tauri/tauri.fork.conf.json').plugins.updater.pubkey" | keyid)" ] \
  && echo "updater key matches the app" || echo "STOP: this is not the fork's updater key"
rm -f "$PROBE" "$PROBE.sig"

C=~/.tauri/bbarit-fork-codesign
openssl pkcs12 -in "$C/fork-codesign.p12" -passin "file:$C/fork-codesign.p12.password" -noout && echo "certificate OK"
```

`updater key OK`, `updater key matches the app`, `certificate OK` 가 모두 나오고, **두 가지 모두 맥 밖에도 백업되어 있을 때만** 계속한다.

### b-1. 환경 비밀값 넣기

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY --env release -R "$R" < ~/.tauri/bbarit-fork.key
printf '%s' "$KEY_PW" | gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release -R "$R"
unset KEY_PW
base64 < "$C/fork-codesign.p12" | gh secret set FORK_CODESIGN_P12_BASE64 --env release -R "$R"
gh secret set FORK_CODESIGN_P12_PASSWORD --env release -R "$R" < "$C/fork-codesign.p12.password"
```

확인. 이름 네 개가 모두 나와야 한다(값은 나오지 않는다).

```sh
gh secret list --env release -R "$R"
```

### b-2. 저장소 쪽 사본 지우기

네 개가 모두 보일 때만 실행한다. 이름이 같으면 환경 비밀값이 먼저 쓰이므로 사본을 남겨도 릴리스는 되지만,
사본이 남아 있으면 다른 브랜치의 워크플로도 키를 읽을 수 있어 옮긴 의미가 없다.

```sh
gh secret delete TAURI_SIGNING_PRIVATE_KEY -R "$R"
gh secret delete TAURI_SIGNING_PRIVATE_KEY_PASSWORD -R "$R"
gh secret delete FORK_CODESIGN_P12_BASE64 -R "$R"
gh secret delete FORK_CODESIGN_P12_PASSWORD -R "$R"
```

확인. 첫 명령에는 네 이름이 하나도 없고, 둘째 명령에는 네 개가 모두 있어야 한다.

```sh
gh secret list -R "$R"
gh secret list --env release -R "$R"
```

마지막 확인은 다음 릴리스다. 빌드 전에 도는 "Check the signing key and password before the long build" 와
"Import the fork code-signing certificate" 단계가 통과하고, ad-hoc 서명 경고가 없어야 한다.

되돌리기: b-0 에서 `KEY_PW` 와 `C` 를 다시 만들고, b-1 의 명령에서 `--env release` 만 빼고 실행하면 저장소
비밀값으로 돌아간다. 그다음 환경 쪽을 지운다(남겨 두면 환경 값이 계속 먼저 쓰인다).

```sh
gh secret delete TAURI_SIGNING_PRIVATE_KEY --env release -R "$R"
gh secret delete TAURI_SIGNING_PRIVATE_KEY_PASSWORD --env release -R "$R"
gh secret delete FORK_CODESIGN_P12_BASE64 --env release -R "$R"
gh secret delete FORK_CODESIGN_P12_PASSWORD --env release -R "$R"
```

`scripts/fork-codesign-cert.sh` 가 출력하는 `gh secret set` 명령은 저장소 비밀값용이다. (b) 이후에 인증서를
새로 만들면 `--env release` 를 붙여 실행한다.

## (c) main 브랜치 보호

강제 push 와 브랜치 삭제를 막고, PR 과 CI 네 개 통과를 요구한다. 혼자 관리하는 저장소라 승인 수는 0 이다
(자기 PR 은 자기가 승인할 수 없다). `enforce_admins` 가 켜져 있어 소유자도 예외가 아니다. `app_id` 15368 은
GitHub Actions 로, 다른 앱이 같은 이름의 검사를 통과시켜도 인정하지 않는다.

```sh
gh api -X PUT "repos/$R/branches/main/protection" --input - <<'JSON'
{
  "required_status_checks": {
    "strict": false,
    "checks": [
      { "context": "source", "app_id": 15368 },
      { "context": "Secret scan (gitleaks)", "app_id": 15368 },
      { "context": "Rust (agent tests, host check)", "app_id": 15368 },
      { "context": "Board store (SQLite and PostgreSQL)", "app_id": 15368 }
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": { "required_approving_review_count": 0 },
  "restrictions": null,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
```

- `Dependency advisories (cargo audit, report only)` 는 **넣지 않는다.** 알리기만 하는 검사다.
- 이름은 `opensource-ci.yml` 의 작업 이름과 글자까지 같아야 한다. 작업 이름을 바꾸면 이 목록도 바꾼다.
  안 그러면 모든 PR 이 오지 않는 검사를 기다리며 머지되지 않는다.
- `strict: false` 는 main 이 앞서 나가도 PR 브랜치를 다시 맞추지 않고 머지할 수 있다는 뜻이다.
- 이 명령은 아직 실행해 본 적이 없다. GitHub 이 `contexts` 가 없다고 422 로 거부하면 아무것도 바뀌지
  않은 것이다. 그때는 `"strict": false,` 아래에 `"contexts": [],` 한 줄을 넣어 다시 보낸다.

확인. `true false false` 와 검사 이름 네 개가 나와야 한다.

```sh
gh api "repos/$R/branches/main/protection" \
  -q '([.enforce_admins.enabled, .allow_force_pushes.enabled, .allow_deletions.enabled] | map(tostring) | join(" ")), .required_status_checks.checks[].context'
```

되돌리기: 보호 전체를 없앤다.

```sh
gh api -X DELETE "repos/$R/branches/main/protection"
```

## 릴리스 실행과 재실행

위의 (a)~(c) 와 달리 설정이 아니라, 릴리스를 낼 때마다 쓰는 절차다.

1. main 에서 실행하고 실행 번호를 확인한다.

   ```sh
   gh workflow run fork-release.yml -R "$R" --ref main -f tag=vX.Y.Z
   gh run list -R "$R" --workflow fork-release.yml --limit 1
   ```

2. 저장소 폴더에서 지켜본다. 끝날 때까지 켜 두며, `caffeinate -i` 는 그동안 맥이 잠들지 않게 한다.

   ```sh
   caffeinate -i npm run release:watch -- <실행 번호>
   ```

   - GitHub 이 macOS 러너를 배정하지 못해 끝난 시도만 `gh run rerun <실행 번호> --failed` 로 다시 요청한다
     (기본 12번까지, `--max 20` 처럼 바꾼다).
   - 그 밖의 실패면 멈추고 실패한 단계와 마지막 로그를 보여 준다. 사람이 취소한 실행도 다시 돌리지 않는다.
   - 성공하면 초안 릴리스 주소를 보여 준다. 게시는 하지 않는다.
   - `--dry-run` 은 지금까지의 시도를 한 번씩 판정해 보여 주기만 하고 다시 돌리지 않는다.

3. **실행이 성공으로 끝난 뒤에만** 초안을 게시한다. 초안은 빌드 전에 만들어지므로 그전에는 파일이 없다.
   이때 게시하면 설치된 앱이 업데이트 정보(`latest.json`)를 찾지 못한다.

같은 태그의 릴리스가 이미 있을 때:

| 있는 것 | 재실행하거나 새로 실행하면 |
|---|---|
| 같은 커밋의 초안 | 그 초안을 그대로 쓰고, 올라가 있던 파일은 새 파일로 바꾼다 |
| 다른 커밋의 초안 | 멈추고 초안의 커밋과 이번 커밋을 보여 준다. 초안을 지우고(아래) 새로 실행한다 |
| 게시된 릴리스 | 멈춘다. 버전을 올린다(빈 초안을 실수로 게시했다면 아래 복구 절차) |

빌드가 실패해도 초안은 남는다. 그 뒤 main 의 더 새로운 커밋에서 같은 태그로 실행하면 "다른 커밋의 초안" 으로
멈추므로, 먼저 지운다. 이 명령은 게시된 릴리스도 지우니, 첫 명령이 `true` 일 때만 둘째를 실행한다.

```sh
gh release view vX.Y.Z -R "$R" --json isDraft -q .isDraft
gh release delete vX.Y.Z --yes -R "$R"
```

**파일이 없는 초안을 너무 일찍 게시했을 때.** 설치된 앱의 업데이트 확인이 `latest.json` 404 로 실패하고, 업로드
단계도 게시된 릴리스라며 거부한다. 바로 초안으로 되돌린다.

```sh
gh release edit vX.Y.Z --draft=true -R "$R"
```

그러면 이전 릴리스가 다시 최신이 된다. 실행이 아직 돌고 있으면 그대로 두고, 이미 실패했으면
`gh run rerun <실행 번호> --failed -R "$R"` 로 다시 돌린다. 성공으로 끝난 뒤 게시한다.

**릴리스 실행이 대기 중이거나 도는 동안에는 `.github/workflows` 를 바꾸는 PR 을 머지하지 않는다.** 실행은 시작할
때의 커밋을 빌드하는데, 그 커밋의 워크플로 파일이 main 과 달라지면 GitHub 이 작업 토큰(`GITHUB_TOKEN`)의
릴리스 만들기를 `HTTP 403: Resource not accessible by integration` 으로 거부하는 것으로 보인다. 2026-12-22 의
v1.1.74 가 47분 빌드한 뒤 이렇게 실패했고, 그사이 워크플로를 바꾼 #120 과 #121 이 머지돼 있었다. 지금은
빌드 전 "Create the draft release before the long build" 단계에서 바로 드러난다. 그냥 재실행하면 같은 이유로 또
실패하므로 둘 중 하나를 고른다.

- **main 에서 새로 실행한다.** main 의 지금 커밋이 나가므로 그사이 머지된 변경도 모두 들어간다. 버전과 CHANGELOG
  가 그 내용과 맞는지 먼저 확인한다.
- **같은 커밋을 그대로 낸다.** 소유자 계정으로 초안을 직접 만들고 실패한 실행을 다시 돌린다. v1.1.74 가 이렇게
  나갔다. `--target` 에는 실행의 커밋을 **40자 전체**로 넣는다. 글자 그대로 비교하므로 짧은 SHA 나 브랜치
  이름은 "다른 커밋의 초안" 으로 멈춘다. 본문은 직접 만든 초안의 것이 그대로 쓰인다.

  ```sh
  SHA="$(gh run view <실행 번호> -R "$R" --json headSha -q .headSha)"
  { node scripts/changelog-section.mjs vX.Y.Z; echo; cat .github/release/notes-header.md; } > /tmp/release-notes.md
  gh release create vX.Y.Z --draft --title vX.Y.Z --notes-file /tmp/release-notes.md --generate-notes --target "$SHA" -R "$R"
  gh run rerun <실행 번호> --failed -R "$R"
  ```

## 이 설정으로 막지 못하는 것

GitHub 계정을 통째로 빼앗기면 공격자가 이 설정도 풀 수 있다. 계정 2단계 인증을 패스키나 보안키로 바꾸고,
쓰지 않는 토큰을 정리하는 일은 따로 한다.
