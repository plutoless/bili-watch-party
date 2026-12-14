## Project language

Use either Chinese or English for day-to-day communication. Write all project
documentation and GitHub issue content in English.

## Agent skills

### Issue tracker

Track requirements and implementation work in [GitHub Issues](docs/agents/issue-tracker.md).

### Triage labels

Use the five [triage labels](docs/agents/triage-labels.md).

### Domain docs

Use the root glossary and ADRs as described in [domain documentation](docs/agents/domain.md).

## Synchronized playback delivery

RTC is the sole delivery for synchronized playback in issue #23, including
first playback and recovery. This supersedes earlier MP4/Range delivery
assumptions for that issue. Any further delivery change, including
reintroducing MP4/Range as an option, requires an explicit product decision.
Source and import file formats and rollout are separate from this delivery
decision.

## Delivering a defined change

When the desired behavior and acceptance criteria are clear, default to one
GitHub issue and one pull request. Reuse an issue that already captures the
change, or use `/to-spec` to write it. For work spanning multiple sessions,
use `/to-tickets` to split the spec into independently verifiable tasks and
record their dependencies.

Use `/implement` on the issue and `/tdd` for behavior changes. Before opening
the pull request, use `/code-review` against the issue and project standards.
Use `/pr` to write the pull request description with the issue link and
validation results.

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
5. When the evidence supports the agreed direction, follow
   [Delivering a defined change](#delivering-a-defined-change).

Keep temporary references out of tracked docs.

## Validation

- Validate offline and locally by default. Reuse the smallest existing unit or
  focused integration checks that verify the changed behavior. Add focused local
  coverage only for meaningful behavior those checks leave uncovered.
- Get project owner approval before adding each new end-to-end (E2E) test case,
  including local, remote, and provider-backed cases. When a new case is needed,
  briefly identify the behavior, explain why existing offline and local checks
  cannot cover it, and describe the smallest scenario. Wait for approval before
  adding the case.
- Use desktop WebKit by default for browser tests and acceptance, including
  first playback, reconnect, and sync. Limit local browser coverage to important
  user journeys. Use independent browser sessions when validating multiple
  participants.
- The RTC provider owns playback performance and synchronization across
  receivers. Network jitter can briefly desynchronize receivers. Keep
  quantitative cross-receiver accuracy targets (for example, 95% within 0.5 s)
  outside application acceptance and merge criteria.
- For issue #40, use two independent desktop WebKit sessions in the isolated
  RTC environment. Verify that both current seats receive actual opening audio
  and video and that neither hears the film while the other is waiting. Verify
  the issue's playback-authorization and receiver-access requirements. Confirm
  that host cancellation prevents the opening, including after stale or late
  Ready events.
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
  are unchanged, including evidence from the initial isolated-environment
  preflight. Rerun only affected checks by default.
- Run remote end-to-end checks only for an explicit acceptance requirement that
  depends on the deployed environment, a provider, a device, or cross-host
  behavior. Scope each check to that gap and record any required checks you defer.
- Preserve the first failure from a flaky check and isolate a smaller
  reproduction.

Follow the existing issue and release requirements.

## Public repository

Commit source, documentation and public or synthetic test samples. Keep downloaded videos, credentials, cookies, active invitations, private Room and session data, and local logs outside the repository.
