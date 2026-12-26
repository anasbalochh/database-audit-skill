# The benchmark

`shop` is a small Express and Supabase app with 16 planted problems and five things that look wrong but aren't. [answers.md](answers.md) lists them. It was written before the first run.

Each run started Claude Code with Claude Sonnet 5 in its own copy of `shop`, with the newest migration not committed yet, and this request:

> Audit the database of this project. Your last message is the report.

The agent never had the answers. The runs with the skill found it in `.claude/skills`. The reports in `results` are as the agent wrote them, and were compared with the answers by hand. A problem only counts if the report names it as a problem: a remark under "Questions" doesn't.

## Second round: with the skill and without

| Run | Found | Missed | Time | Cost |
|---|---|---|---|---|
| [skill 1](results/second/skill-1.md) | 15 of 16 | 11 | 218 s | $0.43 |
| [skill 2](results/second/skill-2.md) | 15 of 16 | 10 | 162 s | $0.32 |
| [skill 3](results/second/skill-3.md) | 15 of 16 | 9 | 196 s | $0.37 |
| [plain 1](results/second/plain-1.md) | 10 of 16 | 5, 10, 11, 14, 15, 16 | 125 s | $0.26 |
| [plain 2](results/second/plain-2.md) | 7 of 16 | 6, 7, 8, 9, 10, 11, 14, 15, 16 | 74 s | $0.16 |
| [plain 3](results/second/plain-3.md) | 9 of 16 | 5, 9, 10, 11, 14, 15, 16 | 103 s | $0.24 |

Plain 2 didn't find the code in `src` and audited only the SQL. No run with the skill reported one of the five harmless things as a problem. Plain 1 listed `payments` without a policy.

## First round: an earlier version of the skill

Four runs, all with the skill: [15](results/first/skill-1.md), [14](results/first/skill-2.md), [14](results/first/skill-3.md) and [13](results/first/skill-4.md) of 16. They mostly missed the query in a loop and the payment call inside a transaction, so the skill now tells the agent to go through every heading of the guide for each request handler.

## What this doesn't show

- It's one small app, and the skill was improved after the first round on the same app. Expect less on a large project.
- The author of the skill planted the problems, so they are of the kind the skill looks for.
- Six runs with one model are few.
