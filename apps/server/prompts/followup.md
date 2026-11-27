A message from the user about #{{num}}:

{{message}}

If this asks for changes, make them, re-run the relevant tests, and commit on `{{branch}}`.
When you finish, submit your result with `t3_submit_output`, as before; its `tldr` covers the whole task, not just
this round. If you saved screenshots and changed what they show, replace them.
{{#designDir}}
If it asks for design options, make HTML options as the design options steps describe, in this design folder (outside the repo, never commit it):
  {{designDir}}
and submit `"status": "options"` instead.
{{/designDir}}
