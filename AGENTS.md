# Agent notes

## Repository and remotes

- This repo is [jessegoodier/yardmaster](https://github.com/jessegoodier/yardmaster). Push branches and open PRs
  here, against `main`.
- It started from [ApostPap/yardmaster](https://github.com/ApostPap/yardmaster) (MIT). That repo is not a git remote
  here. Never push to it or open PRs against it. To compare with it or pull in its changes, fetch it by URL, e.g.
  `git fetch https://github.com/ApostPap/yardmaster.git main`.

## Tests

- Always run the tests a change needs, including live checks against a running T3 Code (`spike`,
  `spike:providers`, `real-check`) that spend real agent turns. Don't ask first. Clean up scratch T3 projects
  and worktrees afterwards.
