## Output
When you are done, submit the plan with `t3_submit_output`. Rules the schema can't check:
- Task keys are `T1`, `T2`, … and each is used once. Every key in `dependsOn` must be the key of another task in
  this plan, and the dependencies must not form a cycle.
- A task's `milestone` must be the exact `title` of one of this plan's milestones, or of a milestone already on
  the board.
- Put the tasks and milestones in a sensible order: milestones in the order they should be finished.
