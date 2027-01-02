<p align="center">
  <a href="https://jolli.ai">
    <picture>
      <source srcset="packages/identity/jolli-logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="packages/identity/jolli-logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="packages/identity/jolli-logo-light.svg" alt="Jolli Code logo">
    </picture>
  </a>
</p>
<p align="center">Jolli AI 코딩 에이전트.</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@jolli.ai/jollicode"><img alt="npm" src="https://img.shields.io/npm/v/@jolli.ai/jollicode?style=flat-square" /></a>
  <a href="https://github.com/jolliai/jollicode/actions/workflows/publish.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/jolliai/jollicode/publish.yml?style=flat-square&branch=dev" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

---

### 설치

```bash
npm i -g @jolli.ai/jollicode@latest # bun/pnpm/yarn 도 가능
```

### 데스크톱 앱 (BETA)

Jolli Code 는 데스크톱 앱으로도 제공됩니다. [releases page](https://github.com/jolliai/jollicode-releases/releases) 에서 직접 다운로드하세요.

| 플랫폼                   | 다운로드                               |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `jollicode-desktop-mac-arm64.dmg`  |
| macOS (Intel)         | `jollicode-desktop-mac-x64.dmg`    |

### Agents

Jolli Code 에는 내장 에이전트 2개가 있으며 `Tab` 키로 전환할 수 있습니다.

- **build** - 기본값, 개발 작업을 위한 전체 권한 에이전트
- **plan** - 분석 및 코드 탐색을 위한 읽기 전용 에이전트
  - 기본적으로 파일 편집을 거부
  - bash 명령 실행 전에 권한을 요청
  - 낯선 코드베이스를 탐색하거나 변경을 계획할 때 적합

또한 복잡한 검색과 여러 단계 작업을 위한 **general** 서브 에이전트가 포함되어 있습니다.
내부적으로 사용되며, 메시지에서 `@general` 로 호출할 수 있습니다.

### Jolli Code 기반으로 만들기

Jolli Code 와 관련된 프로젝트를 진행하면서 이름에 "jollicode"(예: "jollicode-dashboard" 또는 "jollicode-mobile") 를 포함한다면, README 에 해당 프로젝트가 Jolli Code 팀이 만든 것이 아니며 어떤 방식으로도 우리와 제휴되어 있지 않다는 점을 명시해 주세요.

### Jolli Code

[CLI](packages/cli/README.md) · [Jolli](https://docs.jolli.ai) · [support@jolli.ai](mailto:support@jolli.ai) · [LICENSE](LICENSE) · [NOTICE](NOTICE)
