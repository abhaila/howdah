# QA case: a finished run is listed and opens

Base URL: {{base_url}}

1. Open `{{base_url}}/`. Expect the Runs list to show a run named "Rename the settings toggle".
2. Open that run. Expect its status to read "Done" and its Build tab to be selected.
3. On the same run, expect its status to read "Failed".
