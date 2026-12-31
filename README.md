# mcpd action

A GitHub Action that records what your AI agents do in a job. At the end of the job you see each run with its outcome,
model calls, tool calls, tokens, cost and time. Failed runs come first, with the step that failed and its error.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="store/report-dark.png" />
  <img alt="The report of a job on a pull request: 9 of 24 runs failed at lookup_order, and exact_match regressed against main" src="store/report-light.png" width="816" />
</picture>

The [example pull request](https://github.com/loruorg/mcpd-action/pull/1) has this report as a comment.

The action starts [mcpd](https://mcpd.sh) in the job, so you need no account and no server. mcpd is open source and
records prompts, answers and tool calls. The database stays with the workflow run as an artifact, and you can open it on
your machine.

## Use it

Put the action before the step that runs your agent:

```yaml
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: loruorg/mcpd-action@v1
      - run: pip install -r requirements.txt
      - run: pytest tests/agent
```

The agent has to send its runs. Two ways work without a setting, because the action sets their variables for the steps
after it:

- the [mcpd SDK](https://mcpd.sh/docs/integrating) for TypeScript, Python, Go, Rust, Kotlin or Elixir
- an OpenTelemetry exporter, which most agent frameworks have
  ([guides](https://mcpd.sh/docs/guides))

It runs on GitHub's Linux and macOS runners and in job containers. On Windows, set `endpoint` to an mcpd outside the job.

## Fail the job

```yaml
- uses: loruorg/mcpd-action@v1
  with:
    max-cost: 0.50
    max-failed-runs: 0
    max-duration: 2m
```

`max-cost` holds all runs together, in US dollars. `max-duration` holds each run. mcpd counts a run as failed when one of
its steps failed, also when the agent went on. A job with limits fails too when no run was recorded.

## Compare a pull request

On a pull request, the action takes the database that the same workflow kept on the base branch and shows both side by
side: failed runs, cost and tokens of a run, and the slowest run. The workflow has to run on pushes to that branch, and the
job may read artifacts:

```yaml
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  actions: read
  pull-requests: write # only for comment: true

jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: loruorg/mcpd-action@v1
        with:
          comment: true
      - run: pip install -r requirements.txt
      - run: python eval/run_experiment.py
```

When the job runs an [experiment](https://mcpd.sh/docs/experiments), the action compares it with the newest one of the base
branch on the same dataset, through `mcpd eval`. The job fails when a scorer regressed: both sides have at least 20 scored
runs, and the whole 95% confidence interval is on the worse side. Set `fail-on-regression: false` to only report it.

`mcpd` is on the `PATH` of the later steps, so `mcpd eval --experiment <id> --min exact_match=0.8` works in a step of your own.

## Settings

| Input                | Default                       |                                                                                                        |
| -------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `max-cost`           |                               | Fail when all runs together cost more, in US dollars                                                   |
| `max-failed-runs`    |                               | Fail when more runs failed                                                                             |
| `max-duration`       |                               | Fail when a run takes longer, such as `90s` or `5m`                                                    |
| `comment`            | `false`                       | Write the report on the pull request too. The next push updates the same comment                       |
| `baseline`           | the newest on the base branch | The id of the experiment to compare with                                                               |
| `fail-on-regression` | `true`                        | Fail when a scorer regressed                                                                           |
| `artifact`           | `true`                        | Keep the database as an artifact                                                                       |
| `artifact-name`      | `mcpd-<job>`                  | In a matrix, the number of the job is added                                                            |
| `endpoint`           |                               | An mcpd outside the job                                                                                |
| `api-key`            |                               | The key that the steps of the job send with. Alone, it is for the hosted mcpd at `https://api.mcpd.sh` |
| `read-key`           | `api-key`                     | The key that the action reads the report with                                                          |
| `write-key`          |                               | The key that an experiment writes with. The steps of the job then get `read-key` too                   |
| `project`            |                               | The project on that mcpd                                                                               |
| `version`            | `latest`                      | The mcpd release to install                                                                            |
| `github-token`       | `github.token`                | Reads the artifact of the base branch and writes the comment                                           |

The output `endpoint` is the address of the mcpd that records the job.

## Your own mcpd, or the hosted one

```yaml
- uses: loruorg/mcpd-action@v1
  with:
    api-key: ${{ secrets.MCPD_API_KEY }}
    read-key: ${{ secrets.MCPD_READ_KEY }}
    endpoint: https://mcpd.example.com # not for the hosted one
```

The runs stay in that mcpd with your other runs, and the report links each one. There is no artifact. The steps of the job
get `api-key`, a key with the scope `ingest`. The action reads the report with `read-key`, a key with the scope `read`, and
keeps it to itself. The hosted mcpd gives each key one scope. On your own, one key can have both, and `read-key` is not
necessary.

The action finds the runs of the job by their service version, which it sets to a value of its own in
`MCPD_SERVICE_VERSION`. An agent that sets another one in its code is not in the report.

An experiment also reads its dataset and writes its scores. Give `write-key` a key with the scope `write`, and the steps of
the job get it and `read-key`, in the variables that the mcpd SDKs read from version 0.5.0 on. Give `baseline` the id of the
experiment to compare with.

## Pull requests from forks

- For `pull_request`, GitHub gives a fork no secrets. The action then starts an mcpd in the job, and the summary is as usual.
- For `pull_request_target` and `workflow_run`, GitHub does give secrets. When the code comes from a fork, the action does
  not hand your keys to the job and writes no comment. Your other secrets are still there: do not run the code of a fork in
  such a workflow.
- The token of a fork's pull request may not write comments, so the report is in the summary only.

Names and errors in the report come from the runs. They are shown as plain text, so they cannot add links, mentions,
pictures or workflow commands.

## Privacy

Without `endpoint` and `api-key`, nothing leaves GitHub. The action downloads the mcpd release for the runner, checks it
against the release's `SHA256SUMS`, and starts it on `127.0.0.1`. It has no telemetry.

The artifact holds the prompts and answers of the job. On a public repository, everybody who is signed in to GitHub can
download it. mcpd removes the secrets that its [redaction rules](https://mcpd.sh/docs/privacy) know. To store less:

- `MCPD_CAPTURE_PAYLOADS: false` in the `env` of the job leaves prompts, answers and tool data out in the mcpd SDKs. An
  OpenTelemetry instrumentation has its own setting for that.
- `artifact: false` keeps no database. A pull request then has nothing to compare with.

The summary and the comment show names, numbers and the error of a failed step.

## When the summary has no runs

| What you see                         | What to do                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------ |
| "No agent run reached mcpd"          | Put the action before the step of the agent, and let the agent flush before it exits |
| "mcpd is not running" as a warning   | The release could not be downloaded or started. The reason is in the log of the step |
| "The job may not read the artifacts" | Add `actions: read` to the permissions of the job                                    |
| "The job may not write a comment"    | Add `pull-requests: write` to the permissions of the job                             |
| "unpriced"                           | mcpd has no price for the model, so `max-cost` does not count that run               |

A container action or a service container has a network of its own and does not reach `127.0.0.1` of the job.

## Develop

The runner starts the TypeScript in `src` as it is. There is no build and no dependency.

```sh
npm ci
npm run lint
npm run check
npm test
npm run test:daemon
```

`npm run test:daemon` runs both parts of the action against a real mcpd, with a stand-in for GitHub's services. The workflow
[Runners](.github/workflows/runners.yml) uses the action on real runners.

The [integration page](https://mcpd.sh/integrations/github-actions) has more examples. Questions go to the
[issues](https://github.com/loruorg/mcpd-action/issues) or to hi@mcpd.sh.

## Star History

<a href="https://gitdebt.com/loruorg/mcpd-action?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-action/chart.svg?theme=dark&animate=1" />
    <img alt="Cumulative GitHub stars for loruorg/mcpd-action over time" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-action/chart.svg?theme=light&animate=1" />
  </picture>
</a>

## Contributors

<a href="https://gitdebt.com/loruorg/mcpd-action?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-action/stats/contributors.svg?theme=dark&animate=1" />
    <img alt="Everyone who has landed commits in loruorg/mcpd-action, ranked by commit count" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-action/stats/contributors.svg?theme=light&animate=1" />
  </picture>
</a>

## License

[Apache-2.0](LICENSE)
