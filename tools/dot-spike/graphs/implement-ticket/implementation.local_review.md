---
id: ticket.local_review_qa
reads: [goal, work, implementation_plan, implementation_summary, verify.result, evidence.items, acceptance, qa_case, qa.result]
writes:
  review_verdict:
    kind: choice
    scope: cleared
    choices: [pass, reject]
  review_findings: json cleared
  acceptance: json sticky
---
