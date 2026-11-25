# Real-time track

Practice tasks for the DevTrail Real-time & Webhooks track, written in TypeScript. Each task is a small folder in
`tasks/`. You need Node 22.15 or newer (Node 24 LTS is the one the lessons use) and Git.

Run `npm install` once after cloning; Docker only for tasks marked Needs Docker.
Those tasks say "Needs Docker: yes" in their README: start Redis with `npm run db:up` before you test them.
The task tests don't type-check. Check the TypeScript of the task you're working on with
`npm run typecheck -- <task-id>` (it looks only at `tasks/<task-id>` and the shared folders). Plain `npm run typecheck`
checks the whole repo, so it fails until every task is solved.
After you get new tasks (see below), run `npm install` again: new tasks can bring new dependencies.

<!-- devtrail:workflow:start -->
## How to do a task

1. Clone your copy of this repo and open the folder.
2. Run `npm install`. This also turns on the test check before each push.
3. Make a branch for the task: `git switch -c task/<task-id>`
4. Open `tasks/<task-id>/README.md` and read what to build.
5. Write your code in `tasks/<task-id>/`.
6. Run the tests: `npm run task -- <task-id>` (`npm test` runs every task)
7. Save your work: `git add -A` and `git commit -m "Solve <task-id>"`
8. Push it: `git push -u origin task/<task-id>`

DevTrail marks the task as done when it sees your push.

Before each push, the repo runs the tests for your task. If a test fails, the push stops.
If you still want to push, use `git push --no-verify`. This skips the check.
It is your choice.

The push also stops if the branch is `task/<task-id>` but your repo has no `tasks/<task-id>` folder yet.

## Get new tasks

New tasks are added to the template over time. To get them, run this on your `main` branch
(the task page shows it with the right owner and track):

```
git switch main
git pull --no-rebase --no-edit --allow-unrelated-histories -X theirs https://github.com/<owner>/<track> main
git push --no-verify origin main
```

The new tasks are not solved yet, so that one push of `main` skips the test check. Then start the new task branch
from `main`. Your repo was made from the template, so the first pull joins two
separate histories (`--allow-unrelated-histories`). Where a line differs, the template's version wins (`-X theirs`);
your `task/...` branches are not touched.
<!-- devtrail:workflow:end -->

## Tasks

- `rt-hello`: set up the repo and make a tiny health endpoint pass, with the clock passed in.
