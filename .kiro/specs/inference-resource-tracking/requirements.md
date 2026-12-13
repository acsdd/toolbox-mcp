# Requirements Document

## Introduction

The Model Farm already scores models against machine specs before installation,
giving static estimates of RAM fit, VRAM demand, and disk usage. Once a model
is actually running, however, the user has no way to see what the model is
consuming or how fast it responds. This feature adds real-time inference
resource tracking: live metrics (RAM, VRAM, tokens/sec, latency) are collected
while a model is active, the results are stored per model, and the stored
actuals are surfaced alongside static estimates so the fit scoring becomes
progressively more accurate and trustworthy.

## Glossary

| Term | Definition |
|---|---|
| **Inference Session** | The period between the first token request to a running model and the model becoming idle or stopping. |
| **Inference Metrics** | Measured values collected during an Inference Session: RAM used (bytes), VRAM used (bytes), tokens per second, and time-to-first-token (ms). |
| **Static Estimate** | The pre-installation RAM/VRAM demand projected by the Model Farm fit scorer before the model has ever run. |
| **Actual Record** | A persisted snapshot of Inference Metrics captured at the end of an Inference Session. |
| **Runtime Probe** | A lightweight query sent to a running runtime (Ollama, LM Studio, etc.) to read its current resource usage for an active model. |
| **Poller** | The background service that issues Runtime Probes on a fixed interval while an Inference Session is in progress. |
| **Inference Tracker** | The domain service responsible for starting/stopping the Poller, aggregating Inference Metrics, and persisting Actual Records. |
| **Model Farm** | The existing Model Farm service (`ModelFarmService`) that catalogs, scores, and installs local models. |
| **MCP Tool Surface** | The set of MCP tools exposed by toolbox-mcp to MCP clients such as Claude Desktop or Cursor. |
| **Ops Panel** | The local web UI served at `http://127.0.0.1:3851`. |
| **Settings File** | The JSON file at `~/.toolbox-mcp/settings.json` that persists user preferences and history. |

## Requirements

### Requirement 1: Inference Session Detection

**User Story:** As a developer using the ops panel or an MCP client, I want the
server to automatically detect when a local model starts and stops serving
requests, so I do not need to manually signal the beginning or end of a
tracking session.

#### Acceptance Criteria

1.1 WHEN a Runtime Probe to a known runtime returns an active model name that was
    not active in the previous probe, THE Inference Tracker SHALL start a new
    Inference Session for that model and runtime.

1.2 WHEN an active Inference Session exists and a Runtime Probe returns no active
    model (or returns a different model), THE Inference Tracker SHALL end the
    previous Inference Session.

1.3 WHILE the server is running and at least one runtime is detected as running,
    THE Inference Tracker SHALL issue Runtime Probes at a configurable interval
    defaulting to 5 seconds.

1.4 WHEN toolbox-mcp starts, THE Inference Tracker SHALL begin probing all
    currently running runtimes within 10 seconds.

1.5 WHEN toolbox-mcp shuts down, THE Inference Tracker SHALL flush any
    in-progress Inference Session to an Actual Record before stopping.

---

### Requirement 2: Live Metric Collection

**User Story:** As a developer, I want to see the RAM, VRAM, tokens/sec, and
latency of the currently running model in real time, so I can tell whether a
model fits my machine in practice, not just in theory.

#### Acceptance Criteria

2.1 WHILE an Inference Session is in progress, THE Inference Tracker SHALL
    sample RAM usage (resident set bytes) for the runtime process at every
    probe interval.

2.2 WHERE a runtime exposes a VRAM usage API, WHILE an Inference Session is in
    progress, THE Inference Tracker SHALL sample VRAM used (bytes) at every
    probe interval.

2.3 WHERE a runtime returns per-request token counts and durations, WHILE an
    Inference Session is in progress, THE Inference Tracker SHALL compute a
    rolling tokens-per-second value updated at every probe interval.

2.4 WHERE a runtime reports time-to-first-token, WHILE an Inference Session is
    in progress, THE Inference Tracker SHALL record each time-to-first-token
    value and expose the latest and the session mean.

2.5 IF a Runtime Probe fails, THEN THE Inference Tracker SHALL retain the last
    known values and increment a consecutive-failure counter without ending
    the Inference Session.

2.6 IF the consecutive-failure counter reaches 3, THEN THE Inference Tracker
    SHALL end the Inference Session and record it as ended with an error.

---

### Requirement 3: Actual Record Persistence

**User Story:** As a developer, I want the system to remember what resources
each model actually used, so future estimates are grounded in real measurements
from my machine.

#### Acceptance Criteria

3.1 WHEN an Inference Session ends normally, THE Inference Tracker SHALL persist
    an Actual Record containing: model repo id, runtime id, session start and
    end timestamps, peak RAM bytes, peak VRAM bytes (or null), mean
    tokens/sec (or null), mean time-to-first-token ms (or null), and sample
    count.

3.2 WHEN an Inference Session ends with an error, THE Inference Tracker SHALL
    persist an Actual Record with the same fields and an error flag set to true.

3.3 THE Inference Tracker SHALL store Actual Records in the Settings File under
    a dedicated `inferenceActuals` key, keyed by `{repoId}@{runtimeId}`.

3.4 WHEN a new Actual Record is written for a key that already exists, THE
    Inference Tracker SHALL merge the new record by keeping the highest peak
    RAM and VRAM values and computing a session-count-weighted mean for
    tokens/sec and time-to-first-token.

3.5 THE Settings File MUST NOT grow beyond 500 Actual Records; IF the limit is
    reached, THEN THE Inference Tracker SHALL evict the record with the oldest
    `lastSeen` timestamp.

---

### Requirement 4: MCP Tool: Live Inference Status

**User Story:** As an MCP client user, I want an MCP tool that returns the
current inference status (which model is running, its live metrics), so my
AI assistant can reason about what is happening on my machine right now.

#### Acceptance Criteria

4.1 THE MCP Tool Surface SHALL expose a tool named `llamafarm_inference_status`
    that returns: active model repo id (or null), runtime id, session duration
    seconds, latest RAM bytes, latest VRAM bytes (or null), latest
    tokens/sec (or null), and latest time-to-first-token ms (or null).

4.2 WHEN no Inference Session is in progress, `llamafarm_inference_status` SHALL
    return a result with active model set to null and all metric fields set to
    null.

4.3 THE `llamafarm_inference_status` tool SHALL complete within 500 ms by
    reading cached values from the last probe rather than issuing a new probe.

---

### Requirement 5: MCP Tool: Actual Records

**User Story:** As an MCP client user, I want an MCP tool to read persisted
Actual Records, so my AI assistant can compare a model's real usage to its
static estimate.

#### Acceptance Criteria

5.1 THE MCP Tool Surface SHALL expose a tool named `llamafarm_inference_actuals`
    that accepts an optional `repo` parameter and returns all matching Actual
    Records (or all records when `repo` is omitted).

5.2 WHEN `repo` is provided, `llamafarm_inference_actuals` SHALL return only
    records whose repo id matches a case-insensitive prefix or exact match.

5.3 Each record returned by `llamafarm_inference_actuals` SHALL include: repo id,
    runtime id, peak RAM bytes, peak VRAM bytes (or null), mean tokens/sec
    (or null), mean time-to-first-token ms (or null), session count, last seen
    timestamp, and an error flag.

5.4 IF no matching Actual Records exist, THEN `llamafarm_inference_actuals`
    SHALL return an empty array without an error.

---

### Requirement 6: Ops Panel: Live Metrics Display

**User Story:** As a developer viewing the ops panel, I want to see a live
metrics card for the currently running model, so I can monitor inference
resource usage without leaving the browser.

#### Acceptance Criteria

6.1 WHILE an Inference Session is in progress, THE Ops Panel SHALL display a
    live metrics card showing: model name, runtime name, session duration,
    RAM usage bar, VRAM usage bar (when available), tokens/sec, and
    time-to-first-token.

6.2 THE Ops Panel SHALL refresh the live metrics card at an interval no greater
    than 5 seconds without requiring a page reload.

6.3 WHEN no Inference Session is in progress, THE Ops Panel SHALL display the
    live metrics card in an idle state showing the most recently active model
    and its final recorded metrics, or a placeholder when no session has
    ever been recorded.

6.4 WHERE an Actual Record exists for the model currently displayed in the Model
    Farm model detail view, THE Ops Panel SHALL display the peak RAM and VRAM
    actuals alongside the static estimate, labelled distinctly as "Measured" vs
    "Estimated".

---

### Requirement 7: Estimate vs Actual Comparison

**User Story:** As a developer, I want the Model Farm to show how its pre-install
estimate compared to the actual measured usage for models I have run, so I can
trust (or question) the scorer's predictions.

#### Acceptance Criteria

7.1 WHERE an Actual Record exists for a model in the catalog, THE Model Farm
    SHALL annotate that model's score entry with the measured peak RAM and
    peak VRAM, expressed both in absolute bytes and as a percentage deviation
    from the static estimate.

7.2 WHEN the measured peak RAM exceeds the static RAM estimate by more than 20%,
    THE Model Farm SHALL flag the model's score entry with an
    `overfit_warning` indicator.

7.3 WHEN the measured peak RAM is less than 80% of the static RAM estimate,
    THE Model Farm SHALL flag the model's score entry with an
    `underfit_hint` indicator, suggesting the estimate may be conservative.

7.4 THE `llamafarm_score` and `llamafarm_grade` tools SHALL include
    `measuredRamBytes`, `measuredVramBytes`, and `estimateDeviation` fields
    (nullable) in each scored model result when an Actual Record exists.
