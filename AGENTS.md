## Agent skills

### Issue tracker

在 `plutoless/bili-watch-party` 的 GitHub Issues 跟踪需求和实现任务。参见 [issue tracker](docs/agents/issue-tracker.md)。

### Triage labels

使用五个默认分诊标签。参见 [triage labels](docs/agents/triage-labels.md)。

### Domain docs

采用单一领域结构，术语表位于根目录的 `GLOSSARY.md`，架构决策位于 `docs/adr/`。参见 [domain docs](docs/agents/domain.md)。

## Synchronized playback delivery

RTC is the sole delivery for synchronized playback in issue #23, including
first playback and recovery. This supersedes earlier MP4/Range delivery
assumptions for that issue. Any further delivery change, including
reintroducing MP4/Range as an option, requires an explicit product decision.
Source and import file formats and rollout are separate from this delivery
decision.

For RTC playback, Agora owns media timing and synchronization performance.
Temporary skew between participants under network jitter is expected. The app
owns approval, readiness, coordinated opening, host controls, and the shared
playback target for seek and recovery. The first opening requires both current
seats to be Ready before Release.

Refreshing either the host or visitor page preserves a healthy publisher.
The returning admitted seat rejoins the room's RTC channel and subscribes to
that publisher, including after a brief receiver disconnect. Pause, Resume
and same-video Seek keep the room's RTC channel and publisher. The publisher
owns the source position. The host can explicitly end the room.

Authenticated room activity renews a five-second presence lease. When both
leases have been continuously absent for 60 seconds, the app ends the room
and retires its publisher. Either admitted seat returning before expiry
cancels the countdown. A later absence starts a fresh countdown.

Verify those app behaviors and confirm visible video and audible audio in two
independent sessions. Cross-seat timing measurements are outside acceptance and
merge criteria. See the [packaged RTC acceptance runbook](docs/rtc-runtime-deployment.md).

## Evaluating a new capability or implementation direction

Use this workflow for meaningful new capabilities or changes in implementation
direction when feasibility or product scope is unsettled. Handle routine fixes
through the usual issue and validation process.

1. Start with `/ask-matt` to choose the workflow. Use `/grill-with-docs` to
   separate product behavior and acceptance criteria from implementation choices
   and resolve the first decision needed to proceed, such as whether the new
   approach replaces the current implementation or ships as a separate mode.
2. Use `/research` to answer factual questions. If the decision still requires
   a hands-on check, open or reuse one scoped validation issue linked to the
   existing work. Hand off an isolated `/prototype` with the hypothesis,
   inherited acceptance criteria, smallest reliable check, evidence to collect,
   and the decision the evidence will inform.
3. Have the prototype report a pass or fail with measurements against the
   criteria, or identify a concrete blocker. Record the result in the validation
   issue. Preserve prior acceptance evidence and any existing issue claim during
   evaluation. Reuse evidence where the tested behavior and relevant dependencies
   still match.
4. If the evidence rules out the proposal, record why and retain the current
   direction. If the result is inconclusive, record the missing evidence and
   either define the smallest follow-up check that could resolve the decision
   or defer the proposal.
5. When the evidence supports the agreed direction, proceed with `/implement`.
   If delivery spans multiple sessions, first use `/to-prd` to capture the
   decision and acceptance criteria, then `/to-issues` to create independently
   verifiable work with explicit dependencies. Use `/tdd` for behavior changes
   and `/code-review` to check the agreed spec and project standards.

Keep temporary references out of tracked docs.

## Validation

- Use the smallest reliable local check for the changed behavior. Prefer unit or
  focused integration checks when sufficient. Limit local browser coverage to
  important user journeys.
- Use desktop WebKit by default for browser tests and acceptance, including
  first playback, reconnect, and sync. Use independent browser sessions when
  validating multiple participants.
- Run Chromium tests only when the project owner explicitly requests Chromium
  for the current work. This includes mixed-engine checks and any script that
  launches Chromium, including the existing `npm run test:browser` command.
  Record deferred Chromium coverage when an acceptance checklist calls for it.
- Use a matching real mobile device only when an acceptance check depends on
  mobile browser behavior that requires the device. Name that behavior in the
  acceptance record. Desktop emulation can cover mobile viewport or orientation
  when it exercises the intended behavior. Record the browser, OS, and emulation
  used as relevant to the check.
- Reuse valid evidence while the tested behavior and its relevant dependencies
  are unchanged.
- Run remote end-to-end checks only for an explicit acceptance requirement that
  depends on the deployed environment, a provider, a device, or cross-host
  behavior. Scope each check to that gap and record any required checks you defer.
- Preserve the first failure from a flaky check and isolate a smaller
  reproduction.

Follow the existing issue and release requirements.

## Public repository

仅提交源码、文档和可公开的测试样本。下载的影片、含凭证的配置、Cookie、有效邀请链接、私密房间及会话数据、本地运行日志留在仓库之外。公开验收材料使用公开或合成样本。
