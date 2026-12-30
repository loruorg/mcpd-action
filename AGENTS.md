# mcpd-action

- `src/main.ts` runs `prepare.ts` where the workflow names the action. `src/post.ts` runs `finish.ts` after the last step of
  the job. `session.ts` is what the first leaves for the second.
- The runner starts the TypeScript in `src` with its own Node.js 24. There is no build and no runtime dependency, so what a
  user reads is what runs. Imports name the `.ts` file, and only syntax that Node.js can strip is allowed.
- Text of a run (a name, an error, a model) goes into the report through `code()` in `render.ts` and nowhere else. It never
  goes into a log line, an output or a variable. `test/render.test.ts` holds this with hostile text.
- `api-key` never reaches a job that runs the code of a fork. `job.ts` decides what a fork is, and only an artifact of a
  push to our own base branch is a baseline.
- A problem of the action does not stop the agent. A wrong setting does, and so does a job whose limits could not be
  checked.
- `artifact.ts` speaks the protocol of GitHub's own upload client. When GitHub raises `PROTOCOL` there, raise it here.
- A new input needs a row in the README, a check in `settings.ts` and a job in `.github/workflows/runners.yml` or a test in
  `test/daemon`.
- Users name `v1`, which is a branch, so an update is a normal push: `git push origin main:v1`.
