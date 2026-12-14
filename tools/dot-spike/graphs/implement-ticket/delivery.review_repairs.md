---
id: delivery.review_repairs
reads: [goal, work, publication_summary, repair_summary, verify.result]
writes:
  review_verdict:
    kind: choice
    scope: cleared
    choices: [pass, reject]
  review_findings: json cleared
---
